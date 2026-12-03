import test from "node:test";
import assert from "node:assert/strict";
import { buildReview } from "./review.mjs";

const markers = {
  release: "export const APPLICATION_RELEASE_VALIDATED = true;",
  live: "const LIVE_FINANCIAL_PATHS_VALIDATED = true;",
  courier: 'if (payment?.mode !== "live") return held(); assertStripeFinancialMode("live");',
};
const fixture = (override = {}) => key => ({
  text: override[key] ?? markers[key] ?? "sensitive-input-must-not-be-emitted cs_test_PRIVATE",
  evidence: { key, status: "available", sha256: "fixture" },
});

test("expected markers remain advisory, with no executable queue actions", () => {
  const report = buildReview(fixture(), new Date("2026-10-14T00:00:00Z"));
  assert.equal(report.controls.every(c => c.status === "expected_marker_present"), true);
  assert.match(report.releaseDecision, /REVIEW REQUIRED/);
  assert.equal(report.productionHealth, "NOT CHECKED");
  assert.match(report.financialApprovalEnforcement, /NOT IMPLEMENTED/);
  assert.equal(report.queue.every(q => !q.executable && q.status === "needs_owner_review"), true);
  assert.doesNotMatch(JSON.stringify(report), /cs_test_PRIVATE|sensitive-input-must-not-be-emitted/);
});

test("changed financial locks produce highest-priority review, never approval", () => {
  const report = buildReview(fixture({ live: "const LIVE_FINANCIAL_PATHS_VALIDATED = false;" }));
  assert.equal(report.queue[0].id, "control-live");
  assert.equal(report.queue[0].priority, "P0");
  assert.match(report.releaseDecision, /REVIEW REQUIRED/);
});

test("missing evidence and controls fail closed", () => {
  const report = buildReview(key => ({ text: "", evidence: { key, status: "unavailable" } }));
  assert.equal(report.controls.every(c => c.status === "unknown_or_changed"), true);
  assert.equal(report.queue.filter(q => q.priority === "P0").length, 3);
  assert.equal(report.queue.find(q => q.id === "missing-evidence").evidence.length, 8);
});

test("stable review ids and output for identical evidence/time", () => {
  const now = new Date("2026-10-14T00:00:00Z");
  assert.deepEqual(buildReview(fixture(), now), buildReview(fixture(), now));
  const ids = buildReview(fixture(), now).queue.map(q => q.id);
  assert.equal(new Set(ids).size, ids.length);
});
