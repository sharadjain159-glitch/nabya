import { pool, financialLockPool } from "@workspace/db";
import { inspectReleaseSchema } from "../lib/release-schema";

async function main() {
  if (process.argv.length !== 2) throw new Error("This command is read-only and accepts no arguments");
  const client = await pool.connect();
  try {
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    await client.query("SET LOCAL statement_timeout = '15s'");
    const report = await inspectReleaseSchema(client);
    await client.query("COMMIT");
    console.log(JSON.stringify({
      context: process.env.REPLIT_DEPLOYMENT === "1" ? "replit-deployment" : "workspace-or-other",
      target: "The database selected by this process's DATABASE_URL; workspace and deployment values can differ.",
      ...report,
    }, null, 2));
    process.exitCode = report.requiredStructuresPresent ? 0 : 2;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally { client.release(); }
}

try { await main(); }
catch {
  console.error("Read-only release schema check failed. Check database access and connectivity; no migrations were applied.");
  process.exitCode = 1;
} finally {
  await financialLockPool.end();
  await pool.end();
}
