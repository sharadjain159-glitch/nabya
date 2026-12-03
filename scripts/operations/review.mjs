/**
 * Offline advisory only. No application imports, environment reads, network,
 * database access, subprocesses, timers, writes, or action execution.
 */
import { readFileSync, lstatSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createHash } from "node:crypto";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const sources = {
  release: "scripts/release/check-release.mjs",
  live: "artifacts/api-server/src/lib/stripe-connect.ts",
  courier: "artifacts/api-server/src/lib/order-courier-settlement.ts",
  security: "docs/nabya-braces-residual-risk-assessment.md",
  stripeEvidence: "docs/rehearsal/historical-stripe-mode-evidence.md",
  rehearsal: "docs/nabya-local-synthetic-rehearsal-results.md",
  reconstructed: "docs/nabya-reconstructed-release-results.md",
  migration: "docs/migrations/nabya-pilot-additive-review-only.sql",
};

// Fixed allowlist; do not follow symlinks or print source content/error messages.
function readEvidence(key) {
  const path = sources[key];
  try {
    let current = root;
    for (const part of path.split("/")) {
      current = resolve(current, part);
      if (lstatSync(current).isSymbolicLink()) throw new Error("symlink");
    }
    const stat = lstatSync(current);
    if (!stat.isFile() || stat.size > 1024 * 1024) throw new Error("size");
    const bytes = readFileSync(current);
    return { text: bytes.toString("utf8"), evidence: {
      key, path, status: "available",
      sha256: createHash("sha256").update(bytes).digest("hex"),
      fileModifiedAt: stat.mtime.toISOString(),
    } };
  } catch {
    return { text: "", evidence: { key, path, status: "unavailable" } };
  }
}

export function buildReview(read = readEvidence, now = new Date()) {
  const records = Object.fromEntries(Object.keys(sources).map(key => [key, read(key)]));
  const controls = [
    ["release", "Application source validation", /export const APPLICATION_RELEASE_VALIDATED = true;/],
    ["live", "LIVE financial capability", /const LIVE_FINANCIAL_PATHS_VALIDATED = true;/],
    ["courier", "Production courier mode isolation",
      /payment\?\.mode !== "live"[\s\S]*?assertStripeFinancialMode\("live"\)/],
  ].map(([key, label, pattern]) => ({
    label, source: key,
    status: records[key].evidence.status === "available" && pattern.test(records[key].text)
      ? "expected_marker_present" : "unknown_or_changed",
  }));
  const queue = [];
  const add = (id, priority, area, recommendation, evidence = [], owner = "NABYA owner") =>
    queue.push({ id, priority, area, status: "needs_owner_review", owner,
      recommendation, evidence, executable: false });
  for (const control of controls) {
    if (control.status !== "expected_marker_present")
      add(`control-${control.source}`, "P0", "control drift",
        "Inspect the changed or unreadable source and its validation manifest before release. This marker check cannot authorize launch.",
        [control.source]);
  }
  const unavailable = Object.entries(records).filter(([, r]) => r.evidence.status !== "available").map(([key]) => key);
  if (unavailable.length) add("missing-evidence", "P1", "evidence",
    "Locate the missing existing records; do not replace unknown evidence with an assumed pass.", unavailable);
  add("security-disposition", "P1", "security",
    "Review the recorded HIGH braces risk, scoped mitigation and unsigned disposition with Hasnaat. No fresh vulnerability scan was run; do not infer remediation or acceptance from this summary.",
    ["security"], "Owner + independent security reviewer");
  add("release-recovery", "P1", "reliability / database",
    "Review exact Publish SQL, backup/recovery point, rollback and compatibility approvals. Synthetic rehearsal and reconstructed-release results are not production recovery proof.",
    ["release", "migration", "rehearsal", "reconstructed"], "Owner + qualified technical operator");
  add("stripe-review", "P1", "payment evidence",
    "Review original user-supplied TEST evidence and internal attempt linkage; capture accountable signoff. Saved evidence is not independent verification or LIVE authorization.",
    ["stripeEvidence"], "Owner + independent reviewer");
  add("financial-governance", "P1", "future financial approval",
    "Keep AI-initiated financial actions disabled. Normal authenticated checkout and completion-confirmed settlement follow the reviewed application policy. This advisory tool cannot authorize money movement or change Stripe bank payout settings.",
    [], "Owner + Hasnaat");
  add("health-support", "P2", "customer / provider / courier support",
    "At the next owner-requested check or existing incident signal, review health errors and stuck order/support queues using authorized minimal data. Draft recommendations only; do not message users, reassign work or retry financial operations.");
  add("performance-cost", "P2", "performance / cost",
    "Use existing request-error/latency and usage signals to identify repeated failures or costly requests before proposing changes. No polling, LLM calls, automatic builds or paid services; request a scoped diagnostic only when evidence justifies it.");
  add("pilot-conversion", "P2", "growth / marketing conversion",
    "Prioritize truthful verified laundry availability and onboarding friction before marketing spend. Use aggregate first-party conversions only through an approved review; do not export identifiers, activate ads or send campaigns.");
  queue.sort((a, b) => a.priority.localeCompare(b.priority) || a.id.localeCompare(b.id));
  return {
    schemaVersion: 1, generatedAt: now.toISOString(),
    scope: "Offline workspace evidence and advisory recommendations only",
    releaseDecision: "REVIEW REQUIRED; this tool cannot approve release or financial operations",
    productionHealth: "NOT CHECKED", operationalExceptions: "NOT QUERIED",
    financialApprovalEnforcement: "AI financial-agent approval system NOT IMPLEMENTED; ordinary authenticated application flows are separate",
    ordinaryLiveCheckout: "NOT AUTHORIZED by this tool",
    controls,
    evidence: Object.values(records).map(r => r.evidence),
    queue,
    limitations: [
      "Source markers are not runtime enforcement, deployment verification or an exact Publish migration lock.",
      "File modification times are not evidence observation dates or reviewer signatures.",
      "Queue items are recommendations, not newly detected incidents or proof that every risk remains unresolved.",
      "No raw evidence, Stripe identifiers, customer records or environment values are emitted.",
      "No persistent queue, approval recording, action execution or automated monitoring is provided.",
    ],
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  if (process.argv.length > 2) {
    console.error("Usage: node scripts/operations/review.mjs (offline advisory only)");
    process.exitCode = 2;
  } else {
    console.log(JSON.stringify(buildReview(), null, 2));
  }
}
