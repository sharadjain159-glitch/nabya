import { readFile } from "node:fs/promises";
import { pool, financialLockPool } from "@workspace/db";
import { assertSafeTestDatabaseUrl } from "@workspace/db/test-database-guard";
import { inspectAdminSchema } from "../lib/admin-schema";

async function main() {
  const args = process.argv.slice(2);
  if (
    args.length > 1 ||
    (args.length === 1 && !["--check", "--apply-local"].includes(args[0]))
  ) {
    throw new Error("Usage: schema:admin [--check | --apply-local]");
  }
  if (args[0] !== "--apply-local") {
    const status = await inspectAdminSchema();
    console.log(JSON.stringify(status, null, 2));
    process.exitCode = status.ready ? 0 : 2;
    return;
  }
  if (
    process.env.NODE_ENV !== "development" ||
    /^([sr]k_live_)/.test(process.env.STRIPE_SECRET_KEY ?? "")
  ) {
    throw new Error(
      "Local schema repair requires NODE_ENV=development, a local database and no LIVE Stripe key.",
    );
  }
  // Includes node-postgres host/hostaddr query overrides, not just the URL host.
  assertSafeTestDatabaseUrl(process.env.DATABASE_URL, "test");
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL lock_timeout = '3s'");
    await client.query("SET LOCAL statement_timeout = '30s'");
    const sql = await readFile(
      new URL(
        "../../../../docs/migrations/admin-schema-repair.sql",
        import.meta.url,
      ),
      "utf8",
    );
    await client.query(sql);
    const status = await inspectAdminSchema(client);
    if (!status.ready)
      throw new Error(
        "The existing schema needs additional reviewed changes. Repair rolled back.",
      );
    await client.query("COMMIT");
    console.log(
      JSON.stringify(
        {
          ...status,
          applied:
            "Additive local Admin schema repair; existing records retained.",
        },
        null,
        2,
      ),
    );
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

try {
  await main();
} catch {
  console.error(
    "Admin schema check/repair failed. Check the database configuration and reviewed migration requirements.",
  );
  process.exitCode = 1;
} finally {
  await financialLockPool.end();
  await pool.end();
}
