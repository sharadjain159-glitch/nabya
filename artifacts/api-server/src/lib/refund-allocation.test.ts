import assert from "node:assert/strict";
import { test } from "node:test";
import { courierReversalTarget } from "./refund-allocation";

test("full refund reverses the full courier transfer", () => {
  assert.equal(courierReversalTarget(400, 2590, 2590), 400);
});

test("partial refunds target the cumulative proportional transfer amount", () => {
  assert.equal(courierReversalTarget(400, 1295, 2590), 200);
  assert.equal(courierReversalTarget(400, 1943, 2590), 300);
  assert.equal(courierReversalTarget(400, 2590, 2590), 400);
});

test("a tiny partial refund never reverses more than its proportional allocation", () => {
  assert.equal(courierReversalTarget(400, 1, 2590), 0);
});

test("invalid totals cannot enter the reversal calculation", () => {
  assert.throws(() => courierReversalTarget(400, 2591, 2590));
  assert.throws(() => courierReversalTarget(400, 1, 0));
  assert.throws(() => courierReversalTarget(-1, 1, 100));
  assert.throws(() => courierReversalTarget(400.5, 1, 100));
});