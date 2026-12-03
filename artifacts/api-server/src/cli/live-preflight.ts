import { pool } from "@workspace/db";
import { buildLivePreflight, loadPreflightFacts } from "../lib/live-preflight";

// Read-only. Issues SELECTs against DATABASE_URL and reports environment variable
// names as present/missing; it never prints a secret value and calls no Stripe API.
async function main() {
  const report = buildLivePreflight(await loadPreflightFacts());
  console.log(JSON.stringify(report, null, 2));
  process.exitCode = report.readyForLive ? 0 : 2;
}

try {
  await main();
} catch (error) {
  console.error(error instanceof Error ? error.message : "Preflight failed");
  process.exitCode = 1;
} finally {
  await pool.end();
}
