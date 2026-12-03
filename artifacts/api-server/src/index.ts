import app from "./app";
import { pool, financialLockPool } from "@workspace/db";
import { createServerShutdown } from "./lib/shutdown";
import { logger } from "./lib/logger";
import { startFinancialRecovery } from "./lib/financial-recovery";
import { inspectReleaseSchema } from "./lib/release-schema";

const rawPort = process.env["PORT"];

if (!rawPort) {
  throw new Error(
    "PORT environment variable is required but was not provided.",
  );
}

const port = Number(rawPort);

if (Number.isNaN(port) || port <= 0) {
  throw new Error(`Invalid PORT value: "${rawPort}"`);
}

// Replit applies the reviewed migration before startup. Fail the new version's
// startup check rather than serving an application against missing structures.
if (process.env.NODE_ENV === "production") {
  const client = await pool.connect();
  try {
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    await client.query("SET LOCAL statement_timeout = '15s'");
    const schema = await inspectReleaseSchema(client);
    await client.query("COMMIT");
    if (!schema.requiredStructuresPresent) {
      logger.error({ code: "release_schema_incompatible", issues: schema.issues }, "Apply the reviewed database migration before starting this version");
      throw new Error("Production database schema is incompatible with this release");
    }
  } catch {
    await client.query("ROLLBACK").catch(() => {});
    throw new Error("Production schema readiness could not be verified; server startup stopped");
  } finally { client.release(); }
}

const server = app.listen(port, (err) => {
  if (err) {
    logger.error({ err }, "Error listening on port");
    process.exit(1);
  }

  logger.info({ port }, "Server listening");

  const stopRecovery = startFinancialRecovery();
  const drain = createServerShutdown(server, stopRecovery, () =>
    Promise.all([pool.end(), financialLockPool.end()]));
  let shuttingDown = false;
  const shutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ code: "shutdown_started" }, "Draining requests and financial recovery");
    const deadline = setTimeout(() => {
      logger.error({ code: "shutdown_timeout" }, "Shutdown exceeded its drain window; financial reservations remain for review");
      process.exit(1);
    }, 30_000);
    deadline.unref();
    void drain().then(() => {
      clearTimeout(deadline);
      process.exit(0);
    }, () => {
      clearTimeout(deadline);
      logger.error({ code: "shutdown_failed" }, "Shutdown could not finish cleanly");
      process.exit(1);
    });
  };
  process.once("SIGTERM", shutdown);
  process.once("SIGINT", shutdown);
});
