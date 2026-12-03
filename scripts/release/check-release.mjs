import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { verifyReleaseManifest } from "./source-manifest.mjs";

// Engineering validation only. No environment/CLI override. Exact production
// schema review and approval remain in Replit Publishing before migration.
export const APPLICATION_RELEASE_VALIDATED = true;

/** Independently derived catalog delta, NOT Replit's pending Publish SQL. */
export function assessCatalogDiff(development, production) {
  const blockers = [];
  const operations = [];
  const key = (row, kind) => `${row.table}.${kind === "columns" ? row.column : row.name}`;
  for (const kind of ["columns", "constraints", "indexes"]) {
    const desired = new Map((development[kind] ?? []).map(r => [key(r, kind), r]));
    const existing = new Map((production[kind] ?? []).map(r => [key(r, kind), r]));
    for (const [name, row] of existing) {
      if (!desired.has(name)) {
        operations.push({ kind, action: "remove", name, before: row });
        blockers.push(`Removal/rename requires explicit review: ${name}`);
      }
    }
    for (const [name, row] of desired) {
      const before = existing.get(name);
      if (!before) operations.push({ kind, action: "add", name, after: row });
      else if (JSON.stringify(before) !== JSON.stringify(row)) {
        operations.push({ kind, action: "change", name, before, after: row });
        blockers.push(`Existing definition change requires explicit review: ${name}`);
      }
      if (kind === "columns" && name === "marketplace_payment_attempts.stripe_mode" &&
          (row.default !== null || row.nullable !== true)) {
        blockers.push("Historical Stripe mode must be nullable with no inferred default");
      }
    }
  }
  return { operations, blockers, safeAdditiveShape: blockers.length === 0,
    exactPublishSQLVerified: false, releaseAuthorized: false };
}

export function sourceSafety(root = process.cwd()) {
  const read = path => readFileSync(resolve(root, path), "utf8");
  const schema = read("lib/db/src/schema/marketplace-payments.ts");
  const stripe = read("artifacts/api-server/src/lib/stripe-connect.ts");
  const fake = read("artifacts/api-server/src/lib/marketplace-payments.ts");
  const sql = read("docs/migrations/nabya-pilot-additive-review-only.sql")
    .replace(/--[^\n]*/g, "");
  const blockers = [];
  if (!/stripeMode:\s*text\("stripe_mode"\),/.test(schema))
    blockers.push("Mode schema is not nullable/no-default");
  if (!/const LIVE_FINANCIAL_PATHS_VALIDATED = true;/.test(stripe))
    blockers.push("LIVE financial implementation has not passed source validation");
  if (!/const attemptValues = \{[\s\S]*?stripeMode: "test"/.test(fake))
    blockers.push("New fake payment must explicitly identify TEST");
  if (/\b(?:DROP|TRUNCATE|DELETE|UPDATE)\b/i.test(sql))
    blockers.push("Review-only DDL contains destructive/reclassification statements");
  if (!/ADD COLUMN IF NOT EXISTS "stripe_mode" text;/.test(sql))
    blockers.push("Review-only DDL still infers historical mode");
  return blockers;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const blockers = sourceSafety();
  if (process.argv.includes("--publish")) {
    if (!APPLICATION_RELEASE_VALIDATED) blockers.push("PRODUCTION RELEASE BLOCKED: application validation is incomplete");
    blockers.push(...verifyReleaseManifest());
  }
  console.log(JSON.stringify({ ready: blockers.length === 0,
    applicationReleaseValidated: APPLICATION_RELEASE_VALIDATED,
    productionMigrationApproval: "Required in Replit Publishing; never granted by this source check", blockers }, null, 2));
  process.exitCode = blockers.length ? 2 : 0;
}
