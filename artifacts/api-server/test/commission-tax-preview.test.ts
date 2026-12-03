import test from "node:test";
import assert from "node:assert/strict";
import { previewCommissionTax, previewCommissionCredit, draftCommissionInvoice,
  requireZeroPaymentMethodSurcharge, TAX_PREVIEW_VERSION, type CommissionTaxInput } from "../src/lib/commission-tax-preview";
import { calculateStripeCheckoutAmounts, calculateOrderAccounting } from "../src/lib/marketplace-payments";
import { createPricingSnapshot } from "../src/lib/pricing-policy";
import { readFileSync } from "node:fs";

const input = (kind: CommissionTaxInput["kind"] = "merchant"): CommissionTaxInput => ({
  kind, supplier: { registration: "registered", evidenceRef: "synthetic-tax-evidence",
    verifiedAt: "2026-10-23T00:00:00Z" }, nabyaGstRegistrationVerified: true,
  lines: [{ id: "synthetic-line", grossCents: 11000, underlyingGstCents: 1000, treatment: "taxable" }],
});
const balanced = (rows: { debitCents: number; creditCents: number }[]) =>
  assert.equal(rows.reduce((n, l) => n + l.debitCents - l.creditCents, 0), 0);
test("merchant and ride: verified 100 ex GST gives 14 plus 1.40, never executable", () => {
  for (const kind of ["merchant", "ride"] as const) {
    const p = previewCommissionTax(input(kind));
    assert.equal(p.commissionExclusiveCents, 1400); assert.equal(p.commissionGstCents, 140);
    assert.equal(p.deductionCents, 1540); assert.equal(p.supplierNetCents, 9460);
    assert.equal(p.customerPlatformFee.inclusiveCents, 220);
    assert.equal(p.customerPlatformFee.chargedHere, false); assert.equal(p.executable, false);
    balanced(p.ledger); balanced(p.customerFeeLedgerDraft);
  }
});
test("courier retains 80 percent exclusive entitlement; NABYA GST is inside its 20 percent", () => {
  const p = previewCommissionTax(input("courier"));
  assert.equal(p.ratePercent, 20); assert.equal(p.deductionCents, 2000);
  assert.equal(p.commissionExclusiveCents, 1818); assert.equal(p.commissionGstCents, 182);
  assert.equal(p.courierExclusiveEntitlementCents, 8000);
  assert.equal(p.courierUnderlyingGstPassThroughCents, 1000);
  assert.equal(p.supplierNetCents, 9000); balanced(p.ledger);
});
test("nonregistered prices contain no presumed GST; NABYA supply still modeled separately", () => {
  const i = input(); i.supplier.registration = "not_registered";
  i.lines = [{ id: "a", grossCents: 10000, underlyingGstCents: 0, treatment: "not_registered" }];
  const p = previewCommissionTax(i);
  assert.equal(p.exclusiveBaseCents, 10000); assert.equal(p.deductionCents, 1540);
  assert.equal(p.supplierNetCents, 8460);
  i.lines[0].underlyingGstCents = 1;
  assert.throws(() => previewCommissionTax(i), /Nonregistered/);
});
test("GST-free, mixed and input-taxed line facts are respected", () => {
  const i = input();
  i.lines.push({ id: "b", grossCents: 10000, underlyingGstCents: 0, treatment: "gst_free" });
  i.lines.push({ id: "c", grossCents: 10000, underlyingGstCents: 0, treatment: "input_taxed" });
  const p = previewCommissionTax(i);
  assert.equal(p.exclusiveBaseCents, 30000); assert.equal(p.deductionCents, 4620);
  i.lines[1].underlyingGstCents = 2; assert.throws(() => previewCommissionTax(i));
});
test("unknown evidence, invalid tax facts and unsafe money fail closed", () => {
  for (const mutate of [
    (i: CommissionTaxInput) => { i.supplier.registration = "unknown"; },
    (i: CommissionTaxInput) => { i.nabyaGstRegistrationVerified = false; },
    (i: CommissionTaxInput) => { i.supplier.evidenceRef = ""; },
    (i: CommissionTaxInput) => { i.lines[0].grossCents = 1.1; },
    (i: CommissionTaxInput) => { i.lines[0].underlyingGstCents = 9000; },
    (i: CommissionTaxInput) => { i.lines.push({ ...i.lines[0] }); },
  ]) { const i = input(); mutate(i); assert.throws(() => previewCommissionTax(i)); }
});
test("integer rounding, frozen evidence, tiny values and credit conservation", () => {
  const i = input(); i.lines[0] = { id: "tiny", grossCents: 55, underlyingGstCents: 5, treatment: "taxable" };
  const p = previewCommissionTax(i);
  assert.equal(p.commissionExclusiveCents, 7); assert.equal(p.commissionGstCents, 1);
  i.lines[0].grossCents = 999; assert.equal(p.lines[0].grossCents, 55);
  let ex = 0, gst = 0;
  for (let n = 1; n <= p.grossCents; n++) {
    const c = previewCommissionCredit(p, n - 1, n, `synthetic-${n}`);
    balanced(c.ledger); ex += c.exclusiveCents; gst += c.gstCents;
    assert.equal(c.executable, false); assert.equal(c.customerFeeRefundedHere, false);
  }
  assert.equal(ex, p.commissionExclusiveCents); assert.equal(gst, p.commissionGstCents);
  assert.equal(previewCommissionCredit(p, 55, 55, "repeat").totalCents, 0);
  assert.throws(() => previewCommissionCredit(p, 0, 56, "over"));
  assert.throws(() => previewCommissionCredit(p, 20, 10, "reverse"));
});
test("invoice is a complete unissued commission-only draft, not an RCTI", () => {
  const p = previewCommissionTax(input());
  const d = { invoiceNumber: "SYNTHETIC-1", issueDate: "2026-10-23",
    supplierName: "NABYA Pty Ltd", supplierAbn: "21702890784", recipientIdentity: "Synthetic recipient" };
  const invoice = draftCommissionInvoice(p, d);
  assert.equal(invoice.status, "DRAFT_NOT_ISSUED"); assert.equal(invoice.totalCents, 1540);
  assert.equal(invoice.gstCents, 140); assert.equal(invoice.executable, false);
  assert.throws(() => draftCommissionInvoice(p, { ...d, recipientIdentity: "" }));
});
test("current gross-base accounting is unchanged; nonregistered plus-GST delta stays draft", () => {
  const i = input(); i.supplier.registration = "not_registered";
  i.lines = [{ id: "nonregistered", grossCents: 10000, underlyingGstCents: 0, treatment: "not_registered" }];
  assert.equal(calculateOrderAccounting(10000, 0, 14, false).commissionCents, 1400);
  assert.equal(previewCommissionTax(i).deductionCents, 1540);
  const old = calculateStripeCheckoutAmounts({ amountCents: 10000, commissionCents: 600,
    pricingSnapshot: { ...createPricingSnapshot(6), customerPlatformFeeCents: 110 } });
  assert.equal(old.commissionCents, 600); assert.equal(old.customerPaymentFeeCents, 110);
  assert.equal(old.customerTotalCents, 10110);
});
test("all listed payment-method surcharges are zero; unrelated flat fee remains 220 once", () => {
  for (const method of ["Visa", "Mastercard", "eftpos", "Amex", "PayPal", "UnionPay"]) {
    assert.equal(requireZeroPaymentMethodSurcharge(0), 0, method);
    assert.throws(() => requireZeroPaymentMethodSurcharge(1), undefined, method);
  }
  assert.throws(() => requireZeroPaymentMethodSurcharge(NaN));
  const p = calculateStripeCheckoutAmounts({ amountCents: 11000, commissionCents: 1540,
    pricingSnapshot: createPricingSnapshot(14) });
  assert.equal(p.customerTotalCents, 11220); assert.equal(p.customerPaymentFeeCents, 220);
  // The executed allocation helper depends on amounts, not card brand/method.
  const source = readFileSync(new URL("../src/lib/marketplace-payments.ts", import.meta.url), "utf8");
  const helper = source.slice(source.indexOf("export function calculateStripeCheckoutAmounts("),
    source.indexOf("export function calculateStripeCheckoutAmounts(") + 4000);
  assert.doesNotMatch(helper, /cardBrand|paymentMethod|surcharge/i);
});
test("legacy courier plus-GST frozen amounts are credited, never repriced using new policy", () => {
  const old = { ...previewCommissionTax(input("courier")), version: TAX_PREVIEW_VERSION,
    commissionExclusiveCents: 2000, commissionGstCents: 200, deductionCents: 2200, supplierNetCents: 8800 };
  const credit = previewCommissionCredit(old, 0, 11000, "synthetic-legacy-credit");
  assert.equal(credit.exclusiveCents, 2000); assert.equal(credit.gstCents, 200);
  assert.equal(credit.totalCents, 2200);
  assert.equal(draftCommissionInvoice(old, { invoiceNumber: "SYNTHETIC-LEGACY",
    issueDate: "2026-10-23", supplierName: "NABYA Pty Ltd", supplierAbn: "21702890784",
    recipientIdentity: "Synthetic legacy courier" }).totalCents, 2200);
});
