import assert from "node:assert/strict";
import { test } from "node:test";
import { calculateOrderAccounting, calculateStripeCheckoutAmounts } from "../src/lib/marketplace-payments";

const policy = "parcel_completion_v1";
test("new Parcel transport quote funds its courier at 80/20 without a merchant entitlement", () => {
  const quote = calculateOrderAccounting(999, 0, 14, true, policy);
  assert.equal(quote.serviceTotalCents, 999);
  assert.equal(quote.commissionCents, 0);
  assert.equal(quote.providerEarningsCents, 0);
  assert.equal(quote.courierEarningsCents, 799);
  assert.equal(quote.courierCommissionCents, 200);
  assert.equal(quote.connectedAccountNetCents, 0);
  assert.equal(quote.courierEarningsCents + quote.courierCommissionCents, quote.serviceTotalCents);
  const checkout = calculateStripeCheckoutAmounts({
    serviceKind: "parcel", deliverySettlementPolicy: policy,
    amountCents: 999, commissionCents: 0, subtotalCents: 999, deliveryFeeCents: 0,
    courierCommissionCents: 200,
  });
  assert.equal(checkout.customerTotalCents, 1219);
  assert.equal(checkout.customerPaymentFeeCents, 220);
  assert.equal(checkout.applicationFeeCents, 0);
  assert.equal(checkout.providerAmountCents, 0);
  assert.equal(checkout.platformDeliveryFeeCents, 999);
});
test("Parcel transport amounts conserve every cent and include the full frozen route value", () => {
  for (const base of [1, 2, 3, 5, 99, 100, 1650]) {
    const quote = calculateOrderAccounting(base, 650, 14, true, policy);
    assert.equal(quote.courierEarningsCents + quote.courierCommissionCents, base + 650);
    assert.equal(quote.providerEarningsCents, 0);
  }
});
test("historical direct Parcel accounting remains unchanged", () => {
  const quote = calculateOrderAccounting(1000, 650, 6, true, null);
  assert.equal(quote.commissionCents, 60);
  assert.equal(quote.providerEarningsCents, 940);
  assert.equal(quote.courierEarningsCents, 520);
  assert.equal(quote.courierCommissionCents, 130);
});
