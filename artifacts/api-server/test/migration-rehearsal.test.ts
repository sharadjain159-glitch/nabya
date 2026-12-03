import assert from "node:assert/strict";
import test from "node:test";
import { syntheticRehearsalSql, validateSavedMigration } from "./helpers/synthetic-schema-rehearsal";

test("saved schema delta is additive and migration refuses unverified historic modes", () => {
  assert.deepEqual(validateSavedMigration(), { columns: 64, constraints: 8, indexes: 7 });
  const sql = syntheticRehearsalSql();
  assert.match(sql, /ROLLBACK;/);
  assert.doesNotMatch(sql.replace(/--[^\n]*/g, ""), /\bpublic\./);
  assert.match(sql, /commission_cents = amount_cents \* 6 \/ 100/);
  assert.match(sql, /pricing_snapshot IS NULL/);
  // The guard text is embedded in the generated SQL; a missing manifest and an
  // unverified/LIVE manifest row are stopped by different RAISE EXCEPTIONs.
  assert.match(syntheticRehearsalSql("missing"), /evidence manifest required; migration stopped/);
  for (const mode of ["live", "unknown"] as const) {
    assert.match(syntheticRehearsalSql(mode), /Unverified or LIVE historical attempt; guarded rehearsal stopped/);
  }
});
