import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const root = new URL("../../../../", import.meta.url);
const sql = readFileSync(new URL("docs/migrations/nabya-pilot-additive-review-only.sql", root), "utf8");
const diff = JSON.parse(readFileSync(new URL("docs/migrations/nabya-pilot-schema-diff.json", root), "utf8"));
export const SYNTHETIC_SCHEMA = "nabya_synthetic_rehearsal";

export function validateSavedMigration() {
  for (const key of ["columns", "constraints", "indexes", "extras"]) {
    assert.equal(diff[key].removed.length, 0, `${key} removals must be reviewed`);
    assert.equal(diff[key].changed.length, 0, `${key} changes must be reviewed`);
  }
  assert.equal(diff.columns.added.length, 64);
  assert.equal(diff.constraints.added.length, 8);
  assert.equal(diff.indexes.added.length, 7);
  const executable = sql.replace(/--[^\n]*/g, "");
  assert.doesNotMatch(executable, /\b(?:DROP|TRUNCATE|DELETE|UPDATE)\b/i);
  assert.match(executable, /pg_temp\.nabya_historical_mode_verification/);
  assert.match(executable, /IS DISTINCT FROM 'test'/);
  for (const column of diff.columns.added as { table_name: string; column_name: string }[]) {
    assert.match(column.table_name, /^marketplace_[a-z_]+$/);
    assert.match(column.column_name, /^[a-z_]+$/);
    assert.ok(sql.includes(`"${column.column_name}"`), `missing DDL column ${column.column_name}`);
  }
  return { columns: 64, constraints: 8, indexes: 7 };
}

// This exercises additive DDL only, on minimal SYNTHETIC tables. It is not a
// restored production copy, does not test every old constraint, and never commits.
export function syntheticRehearsalSql(mode: "test" | "live" | "unknown" | "missing" = "test") {
  validateSavedMigration();
  assert.ok(["test", "live", "unknown", "missing"].includes(mode));
  const schema = SYNTHETIC_SCHEMA;
  const tables = [...new Set<string>([...sql.matchAll(/ALTER TABLE public\."([a-z_]+)" ADD COLUMN/g)].map((m) => m[1]))];
  const baseline = tables.map((table) => {
    assert.match(table, /^marketplace_[a-z_]+$/);
    const fields = table === "marketplace_orders" || table === "marketplace_rides"
      ? ", amount_cents integer, commission_cents integer"
      : "";
    return `CREATE TABLE ${schema}.${table} (id text PRIMARY KEY${fields});`;
  }).join("\n");
  const manifest = mode === "missing" ? "" : `
CREATE TEMP TABLE nabya_historical_mode_verification
  (payment_id text PRIMARY KEY, verified_mode text, evidence_reference text) ON COMMIT DROP;
INSERT INTO nabya_historical_mode_verification VALUES
  ('synthetic_attempt', '${mode === "unknown" ? "unknown" : mode}', 'synthetic-only-no-stripe-object');`;
  // Remove only the outer transaction; every public reference is redirected to
  // this transaction-created schema, including regclass strings and DO blocks.
  const ddl = sql.replace(/^BEGIN;\s*$/m, "").replace(/^COMMIT;\s*$/m, "").replace(/\bpublic\./g, `${schema}.`);
  assert.doesNotMatch(ddl.replace(/--[^\n]*/g, ""), /\bpublic\./);
  return `BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';
CREATE SCHEMA ${schema};
${baseline}
INSERT INTO ${schema}.marketplace_orders VALUES ('synthetic_old_6', 10000, 600), ('synthetic_null_snapshot', 2500, 150);
INSERT INTO ${schema}.marketplace_rides VALUES ('synthetic_ride_6', 10000, 600);
INSERT INTO ${schema}.marketplace_payment_attempts VALUES ('synthetic_attempt');
${manifest}
${ddl}
DO $verify$
BEGIN
  IF (SELECT count(*) FROM ${schema}.marketplace_orders WHERE pricing_snapshot IS NULL AND commission_cents = amount_cents * 6 / 100) <> 2 THEN
    RAISE EXCEPTION 'Historical order snapshot preservation failed';
  END IF;
  IF (SELECT count(*) FROM ${schema}.marketplace_rides WHERE pricing_snapshot IS NULL AND commission_cents = 600) <> 1 THEN
    RAISE EXCEPTION 'Historical ride preservation failed';
  END IF;
  IF (SELECT stripe_mode FROM ${schema}.marketplace_payment_attempts WHERE id = 'synthetic_attempt') <> 'test' THEN
    RAISE EXCEPTION 'Verified TEST classification failed';
  END IF;
  IF EXISTS (SELECT 1 FROM ${schema}.marketplace_provider_accounts WHERE stripe_live_account_id IS NOT NULL) THEN
    RAISE EXCEPTION 'Unexpected LIVE account';
  END IF;
END $verify$;
SELECT 'synthetic-only: historical 6%/NULL and TEST classification preserved; no production backup tested' AS result;
ROLLBACK;
SELECT to_regnamespace('${schema}') IS NULL AS rollback_removed_synthetic_schema;`;
}
