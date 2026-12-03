import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync, mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { assessRehearsal } from "./preflight.mjs";
import { invariantSql } from "./emit-invariants.mjs";

function fixture() {
  return {
    approval: { approved: true, reference: "SYNTHETIC-ONLY", ownerRole: "test", expiresAt: "2099-01-01" },
    isolation: { dedicatedNonproductionCluster: true, noSensitiveData: true, outboundMoneyAndNotificationsBlocked: true,
      databaseName: "nabya_rehearsal_synthetic", resourceId: "11111111-1111-4111-8111-111111111111",
      sourceService: "nabya_rehearsal_source", restoreService: "nabya_rehearsal_restore", serviceConfigurationReviewed: true },
    baseline: { kind: "synthetic", reviewReference: "fixture", schemaMatchesReviewedProductionBaseline: true, legacyFixturesVerified: true, artifactPath: "fixture", sha256: "0".repeat(64) },
    historicalModes: { evidencePath: "fixture", sha256: "0".repeat(64), allAttemptsClassified: true, allHistoricalAttemptsVerifiedTest: true, independentlyReviewed: true },
    backup: { method: "physical-pg-basebackup", capabilityVerified: true, replicationService: "nabya_rehearsal_replication",
      restoreOwnerRole: "test", postgresMajor: 16, clusterContainsOnlyApprovedNonSensitiveDatabases: true, userTablespacesAbsent: true, restoreProcedureReviewed: true },
    previousRelease: { artifactPath: "fixture", sha256: "0".repeat(64), reviewReference: "fixture", startupAndRollbackCommandsReviewed: true },
  };
}

test("empty and unapproved template fail closed without database access", () => {
  assert.equal(assessRehearsal({}).readyForRuntimePreflight, false);
  const template = JSON.parse(readFileSync(new URL("../../docs/rehearsal/authorization.template.json", import.meta.url)));
  const result = assessRehearsal(template);
  assert.equal(result.readyForRuntimePreflight, false);
  assert.equal(result.executed, false);
});

test("offline approval readiness is not rehearsal execution or launch approval", () => {
  const result = assessRehearsal(fixture(), Date.parse("2026-10-11"), false);
  assert.equal(result.readyForRuntimePreflight, true);
  assert.equal(result.executed, false);
});

test("expiry, production target, missing capabilities and mixed modes each block", () => {
  for (const alter of [
    (m) => { m.approval.expiresAt = "2000-01-01"; },
    (m) => { m.isolation.databaseName = "production"; },
    (m) => { m.isolation.sourceService = "production"; },
    (m) => { m.isolation.outboundMoneyAndNotificationsBlocked = false; },
    (m) => { m.historicalModes.allHistoricalAttemptsVerifiedTest = false; },
    (m) => { m.backup.capabilityVerified = false; },
    (m) => { m.backup.method = "pg_dump"; },
    (m) => { m.previousRelease.startupAndRollbackCommandsReviewed = false; },
  ]) {
    const m = fixture();
    alter(m);
    assert.equal(assessRehearsal(m, Date.parse("2026-10-11"), false).readyForRuntimePreflight, false);
  }
});

test("artifact integrity mismatch blocks with no sensitive file content in result", () => {
  const dir = mkdtempSync(join(tmpdir(), "nabya-offline-"));
  try {
    const path = join(dir, "synthetic.txt");
    writeFileSync(path, "synthetic-nonsensitive-only");
    const sha256 = createHash("sha256").update(readFileSync(path)).digest("hex");
    const m = fixture();
    m.baseline = { ...m.baseline, artifactPath: path, sha256 };
    m.historicalModes = { ...m.historicalModes, evidencePath: path, sha256 };
    m.previousRelease = { ...m.previousRelease, artifactPath: path, sha256 };
    assert.equal(assessRehearsal(m).readyForRuntimePreflight, true);
    writeFileSync(path, "modified-synthetic");
    const result = assessRehearsal(m);
    assert.equal(result.readyForRuntimePreflight, false);
    assert.doesNotMatch(JSON.stringify(result), /modified-synthetic/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("preservation SQL excludes new columns/tables and requires an approved session", () => {
  const sql = invariantSql();
  assert.match(sql, /nabya\.rehearsal\.expected_database/);
  assert.match(sql, /nabya_rehearsal_guard/);
  assert.match(sql, /content_digest/);
  assert.match(sql, /marketplace_orders', 'pricing_snapshot'/);
  assert.match(sql, /marketplace_payment_attempts', 'stripe_mode'/);
  assert.match(sql, /ROLLBACK/);
  // Session-local temp-table cleanup is not a destructive baseline operation.
  assert.doesNotMatch(sql.replace(/ON COMMIT DROP/g, ""), /\b(?:DROP|TRUNCATE|DELETE|UPDATE)\b/i);
  assert.doesNotMatch(sql, /SELECT\s+\*\s+FROM\s+public\./i);
});
