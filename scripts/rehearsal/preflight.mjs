import { readFileSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

// Offline only: never reads credentials, connects to a database, restores a
// backup or grants approval. A passing manifest still needs runtime checks.
export function assessRehearsal(m, now = Date.now(), verifyFiles = true) {
  const blockers = [];
  const need = (condition, message) => { if (!condition) blockers.push(message); };
  need(m?.approval?.approved === true, "Explicit human rehearsal approval is missing");
  need(Boolean(m?.approval?.reference && m?.approval?.ownerRole), "Approval reference and accountable role are missing");
  const expiry = Date.parse(m?.approval?.expiresAt ?? "");
  need(Number.isFinite(expiry) && expiry > now, "Approval is missing an unexpired deadline");
  for (const key of ["dedicatedNonproductionCluster", "noSensitiveData", "outboundMoneyAndNotificationsBlocked", "serviceConfigurationReviewed"]) {
    need(m?.isolation?.[key] === true, `Isolation attestation missing: ${key}`);
  }
  need(/^nabya_rehearsal_[a-z0-9_]+$/.test(m?.isolation?.databaseName ?? ""), "Database name must be an explicitly isolated nabya_rehearsal_* name");
  need(/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(m?.isolation?.resourceId ?? ""), "Nonproduction resource identity is missing");
  need(m?.isolation?.sourceService === "nabya_rehearsal_source", "Only the approved rehearsal source service is permitted");
  need(m?.isolation?.restoreService === "nabya_rehearsal_restore", "Only the separate rehearsal restore service is permitted");
  need(["synthetic", "sanitized"].includes(m?.baseline?.kind), "Baseline must be synthetic or sanitized");
  need(Boolean(m?.baseline?.reviewReference), "Baseline review reference is missing");
  need(m?.baseline?.schemaMatchesReviewedProductionBaseline === true, "Production-shaped schema baseline is not verified");
  need(m?.baseline?.legacyFixturesVerified === true, "Historical pricing/ownership/payment fixtures are not verified");
  for (const key of ["allAttemptsClassified", "allHistoricalAttemptsVerifiedTest", "independentlyReviewed"]) {
    need(m?.historicalModes?.[key] === true, `Mode evidence missing: ${key}; mixed/unknown history needs a separate migration`);
  }
  need(m?.backup?.method === "physical-pg-basebackup", "This script supports reviewed physical basebackup only; provider recovery needs a separately approved procedure");
  for (const key of ["capabilityVerified", "clusterContainsOnlyApprovedNonSensitiveDatabases", "userTablespacesAbsent", "restoreProcedureReviewed"]) {
    need(m?.backup?.[key] === true, `Physical recovery prerequisite missing: ${key}`);
  }
  need(m?.backup?.replicationService === "nabya_rehearsal_replication", "Only the approved rehearsal replication service is permitted");
  need(Boolean(m?.backup?.restoreOwnerRole), "Restore owner is missing");
  need(Number.isInteger(m?.backup?.postgresMajor) && m.backup.postgresMajor >= 16, "Approved compatible PostgreSQL major is missing");
  need(Boolean(m?.previousRelease?.reviewReference), "Previous deployable artifact review is missing");
  need(m?.previousRelease?.startupAndRollbackCommandsReviewed === true, "Previous-release startup and rollback commands are not reviewed");
  for (const [label, path, hash] of [
    ["baseline", m?.baseline?.artifactPath, m?.baseline?.sha256],
    ["historical-mode evidence", m?.historicalModes?.evidencePath, m?.historicalModes?.sha256],
    ["previous release", m?.previousRelease?.artifactPath, m?.previousRelease?.sha256],
  ]) {
    need(typeof path === "string" && path.length > 0, `${label} artifact is missing`);
    need(/^[a-f0-9]{64}$/.test(hash ?? ""), `${label} SHA256 is missing`);
    if (verifyFiles && path && /^[a-f0-9]{64}$/.test(hash ?? "")) {
      try {
        const stat = statSync(path);
        if (!stat.isFile() || stat.size > 100_000_000) throw new Error("invalid artifact");
        need(createHash("sha256").update(readFileSync(path)).digest("hex") === hash, `${label} SHA256 does not match`);
      } catch { blockers.push(`${label} artifact is unavailable or exceeds offline verifier limit`); }
    }
  }
  return { readyForRuntimePreflight: blockers.length === 0, executed: false, blockers };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    if (process.argv.length !== 3) throw new Error("One manifest path is required");
    const result = assessRehearsal(JSON.parse(readFileSync(process.argv[2], "utf8")));
    console.log(JSON.stringify(result, null, 2));
    process.exitCode = result.readyForRuntimePreflight ? 0 : 2;
  } catch {
    console.error("Rehearsal blocked: missing or invalid authorization manifest");
    process.exitCode = 2;
  }
}
