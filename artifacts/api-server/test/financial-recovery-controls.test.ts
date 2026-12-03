import assert from "node:assert/strict";
import test from "node:test";
import {
  readRecoveryControls,
  runRecoveryBatch,
  safeErrorCode,
} from "../src/lib/financial-recovery";

test("controls default to running, not dry-run, capped at 100", () => {
  assert.deepEqual(readRecoveryControls({}), { paused: false, dryRun: false, maxPerRun: 100 });
});

test("kill switch and dry-run only trip on the exact string true", () => {
  const on = readRecoveryControls({
    NABYA_FINANCIAL_RECOVERY_PAUSED: "true",
    NABYA_FINANCIAL_RECOVERY_DRY_RUN: "true",
  });
  assert.equal(on.paused, true);
  assert.equal(on.dryRun, true);
  const off = readRecoveryControls({
    NABYA_FINANCIAL_RECOVERY_PAUSED: "1",
    NABYA_FINANCIAL_RECOVERY_DRY_RUN: "yes",
  });
  assert.equal(off.paused, false);
  assert.equal(off.dryRun, false);
});

test("per-run cap is clamped to 1..100 and falls back on junk", () => {
  const cap = (v: string) => readRecoveryControls({ NABYA_FINANCIAL_RECOVERY_MAX_PER_RUN: v }).maxPerRun;
  assert.equal(cap("5"), 5);
  assert.equal(cap("0"), 100);
  assert.equal(cap("-3"), 100);
  assert.equal(cap("500"), 100);
  assert.equal(cap("abc"), 100);
  assert.equal(cap("2.5"), 100);
});

test("failed records are reported by id with a safe code, never the message", async () => {
  const failures: Array<{ record: string; code: string }> = [];
  const result = await runRecoveryBatch(
    ["a", "b", "c"],
    async (r) => {
      if (r === "b") throw Object.assign(new Error("card 4242 secret detail"), { code: "payment_not_verified" });
    },
    (record, err) => failures.push({ record, code: safeErrorCode(err) }),
  );
  assert.deepEqual(result, { attempted: 3, failed: 1 });
  assert.deepEqual(failures, [{ record: "b", code: "payment_not_verified" }]);
  assert.equal(JSON.stringify(failures).includes("4242"), false);
});

test("safeErrorCode falls back for errors without a string code", () => {
  assert.equal(safeErrorCode(new Error("x")), "unknown_error");
  assert.equal(safeErrorCode("boom"), "unknown_error");
  assert.equal(safeErrorCode({ code: 42 }), "unknown_error");
  assert.equal(safeErrorCode({ code: "Has Spaces And Secrets 123" }), "unknown_error");
});

test("a throwing onError callback cannot abort the batch", async () => {
  const seen: number[] = [];
  const result = await runRecoveryBatch(
    [1, 2],
    async (n) => { seen.push(n); throw new Error("x"); },
    () => { throw new Error("logger down"); },
  );
  assert.deepEqual(seen, [1, 2]);
  assert.deepEqual(result, { attempted: 2, failed: 2 });
});
