import { test } from "node:test";
import assert from "node:assert/strict";
import { WORKER_COVERAGE_SCOPE } from "../src/lib/worker-coverage-scope";

test("records the 2026 delivery order coverage without enabling calculations", () => {
  assert.equal(
    WORKER_COVERAGE_SCOPE.status,
    "approved_for_operational_classification",
  );
  assert.equal(
    WORKER_COVERAGE_SCOPE.operatorFinding.isDigitalLabourPlatformOperator,
    true,
  );
  assert.equal(
    WORKER_COVERAGE_SCOPE.employeeLikeWorkerTest.minimumQualifyingFactors,
    2,
  );
  assert.equal(
    WORKER_COVERAGE_SCOPE.employeeLikeWorkerTest.gatewayRequirements.length,
    5,
  );
  assert.equal(
    WORKER_COVERAGE_SCOPE.employeeLikeWorkerTest.qualifyingFactors.length,
    3,
  );
  assert.deepEqual(
    WORKER_COVERAGE_SCOPE.categoryTreatment.map(({ category, status }) => [
      category,
      status,
    ]),
    [
      ["food", "covered_when_order_conditions_met"],
      ["grocery", "covered_when_order_conditions_met"],
      ["pharmacy", "excluded_by_default"],
      ["parcel", "excluded"],
      ["laundry", "excluded"],
      ["shopping", "conditional_by_item"],
    ],
  );
  assert.match(
    WORKER_COVERAGE_SCOPE.mixedEarningsPeriodPolicy.rule,
    /each earnings period/i,
  );
  assert.match(
    WORKER_COVERAGE_SCOPE.mixedEarningsPeriodPolicy.ambiguity,
    /numeric mainly threshold/i,
  );
  assert.equal(
    WORKER_COVERAGE_SCOPE.calculationGate.statutoryCalculationsEnabled,
    false,
  );
});