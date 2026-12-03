import { test } from "node:test";
import assert from "node:assert/strict";
import { pricingReport, type ReportPayment, type ReportResource } from "../src/lib/pricing-reporting";

// B6: gross captured figures are reported per Stripe mode; TEST, LIVE and
// NULL-mode payments are never summed together.
const resource = (id: string, commissionCents: number): ReportResource => ({
  id, type: "order", customerId: "c", paymentId: `p-${id}`,
  serviceCents: 10000, commissionCents, courierCommissionCents: 0,
});
const payment = (id: string, stripeMode: string | null, extra: Partial<ReportPayment> = {}): ReportPayment => ({
  id: `p-${id}`, resourceId: id, resourceType: "order", customerId: "c", currency: "aud",
  amountCents: 10220, status: "paid", captureStatus: "succeeded",
  stripePaymentIntentId: `pi_${id}`, stripeMode, ...extra,
});

const resources = [resource("t", 1400), resource("l", 1400), resource("n", 600), resource("t2", 1400)];
const payments = [
  payment("t", "test"),
  payment("t2", "test", { status: "disputed" }),
  payment("l", "live"),
  payment("n", null),
];
const refunds = [
  { paymentId: "p-t", amountCents: 1000, status: "succeeded", stripeRefundId: "re_t" },
  { paymentId: "p-l", amountCents: 500, status: "succeeded", stripeRefundId: "re_l" },
  { paymentId: "p-n", amountCents: 700, status: "succeeded", stripeRefundId: "re_n" },
  { paymentId: "p-l", amountCents: 0, status: "reconciliation_required", stripeRefundId: null },
];

test("each mode reports only its own captured figures", () => {
  const report = pricingReport(resources, payments, refunds);
  assert.deepEqual(report.test, {
    capturedCount: 2,
    capturedServiceGrossCents: 20000,
    capturedCourierCommissionGrossCents: 0,
    serviceByPeriod: [],
    capturedCommissionGrossCents: 2800,
    customerFeeGrossCents: 440,
    customerRefundedCents: 1000,
    refundReconciliationPendingCount: 0,
    disputedGrossCents: 10220,
  });
  assert.deepEqual(report.live, {
    capturedCount: 1,
    capturedServiceGrossCents: 10000,
    capturedCourierCommissionGrossCents: 0,
    serviceByPeriod: [],
    capturedCommissionGrossCents: 1400,
    customerFeeGrossCents: 220,
    customerRefundedCents: 500,
    refundReconciliationPendingCount: 1,
    disputedGrossCents: 0,
  });
});

test("NULL and unrecognised modes are excluded from every figure and counted separately", () => {
  const report = pricingReport(resources, [...payments, payment("x", "sandbox")], refunds);
  assert.equal(report.excludedUnclassifiedPaymentCount, 1 + 0, "only the NULL-mode payment qualifies; 'sandbox' has no resource");
  const all = [report.test, report.live];
  assert.equal(all.reduce((sum, m) => sum + m.capturedCommissionGrossCents, 0), 4200);
  assert.equal(all.reduce((sum, m) => sum + m.customerRefundedCents, 0), 1500, "the NULL-mode refund is not counted");
});

test("an unrecognised mode string is excluded like NULL", () => {
  const report = pricingReport([resource("s", 1400)], [payment("s", "sandbox")], []);
  assert.equal(report.excludedUnclassifiedPaymentCount, 1);
  assert.equal(report.test.capturedCount + report.live.capturedCount, 0);
});

test("quoted commission still covers every resource, independent of payment mode", () => {
  assert.equal(pricingReport(resources, payments, refunds).quotedCommissionCents, 1400 + 1400 + 600 + 1400);
});

test("the mixed-mode sum is not exposed under the old flat names", () => {
  const report = pricingReport(resources, payments, refunds) as Record<string, unknown>;
  for (const name of ["capturedCommissionGrossCents", "customerFeeGrossCents", "customerRefundedCents", "disputedGrossCents"]) {
    assert.equal(name in report, false, name);
  }
});

test("gross service value and period charts use only qualified captures in their own mode before refunds", () => {
  const dated = resources.map(row => ({...row, createdAt:new Date('2026-10-01T00:00:00Z')}));
  const report = pricingReport([...dated, {...resource('draft',1400), createdAt:new Date()}], payments, refunds);
  assert.equal(report.test.capturedServiceGrossCents,20000);
  assert.equal(report.live.capturedServiceGrossCents,10000);
  assert.equal(report.test.capturedCourierCommissionGrossCents,0);
  assert.deepEqual(report.test.serviceByPeriod,[{label:'2026-10',value:200}]);
});
