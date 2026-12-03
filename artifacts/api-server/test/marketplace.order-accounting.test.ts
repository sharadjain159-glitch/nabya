import assert from "node:assert/strict";
import test from "node:test";
import {
  calculateOrderAccounting,
  calculateStripeCheckoutAmounts,
  PLATFORM_COURIER_SETTLEMENT_POLICY,
  STRIPE_CUSTOMER_PLATFORM_FEE_CENTS,
} from "../src/lib/marketplace-payments";

test("new non-parcel orders fund couriers from NABYA's retained delivery fee", () => {
  const order = calculateOrderAccounting(
    1990, 490, 14, true, PLATFORM_COURIER_SETTLEMENT_POLICY,
  );
  assert.deepEqual(order, {
    subtotalCents: 1990,
    deliveryFeeCents: 490,
    serviceTotalCents: 2480,
    commissionCents: 279,
    providerEarningsCents: 1711,
    courierEarningsCents: 392,
    courierCommissionCents: 98,
    courierCommissionLabel: "NABYA courier commission",
    connectedAccountNetCents: 1711,
  });
  const checkout = calculateStripeCheckoutAmounts({
    amountCents: order.serviceTotalCents,
    commissionCents: order.commissionCents,
    subtotalCents: order.subtotalCents,
    deliveryFeeCents: order.deliveryFeeCents,
    courierCommissionCents: order.courierCommissionCents,
    serviceKind: "food",
    deliverySettlementPolicy: PLATFORM_COURIER_SETTLEMENT_POLICY,
  });
  assert.equal(STRIPE_CUSTOMER_PLATFORM_FEE_CENTS, 220);
  assert.equal(checkout.customerTotalCents, 2700);
  assert.equal(checkout.applicationFeeCents, 989);
  assert.equal(checkout.platformDeliveryFeeCents, 490);
  assert.equal(checkout.providerAmountCents, order.providerEarningsCents);
  assert.equal(
    checkout.applicationFeeCents,
    order.commissionCents + STRIPE_CUSTOMER_PLATFORM_FEE_CENTS +
      order.courierEarningsCents + order.courierCommissionCents,
  );
});

test("legacy and parcel allocations are not silently converted to the new policy", () => {
  const order = calculateOrderAccounting(1990, 490, 7, true);
  assert.equal(order.connectedAccountNetCents, 2243);
  const checkout = calculateStripeCheckoutAmounts({
    amountCents: order.serviceTotalCents,
    commissionCents: order.commissionCents,
  });
  assert.equal(checkout.applicationFeeCents, 359);
  assert.equal(checkout.providerAmountCents, 2341);
  assert.throws(() => calculateStripeCheckoutAmounts({
    amountCents: 2480,
    commissionCents: 139,
    subtotalCents: 1990,
    deliveryFeeCents: 490,
    serviceKind: "parcel",
    deliverySettlementPolicy: PLATFORM_COURIER_SETTLEMENT_POLICY,
  }));
});

test("non-courier orders do not create an invented courier entitlement", () => {
  const order = calculateOrderAccounting(2940, 0, 14, false);
  assert.equal(order.commissionCents, 412);
  assert.equal(order.providerEarningsCents, 2528);
  assert.equal(order.courierEarningsCents, 0);
  assert.equal(order.courierCommissionCents, 0);
  assert.equal(order.courierCommissionLabel, "NABYA courier commission");
  const checkout = calculateStripeCheckoutAmounts({
    amountCents: order.serviceTotalCents,
    commissionCents: order.commissionCents,
  });
  assert.equal(checkout.customerPaymentFeeCents, 220);
  assert.equal(checkout.customerTotalCents, 3160);
  assert.equal(checkout.applicationFeeCents, 632);
  assert.equal(checkout.providerAmountCents, 2528);
});

test("invalid monetary inputs cannot enter the authoritative quote", () => {
  assert.throws(() => calculateOrderAccounting(1990.5, 490, 7, true));
  assert.throws(() => calculateOrderAccounting(1990, -1, 7, true));
  assert.throws(() => calculateOrderAccounting(1990, 490, 101, true));
});

test("A$10 delivery pays A$8 courier and retains A$2 explicit commission", () => {
  for (const deliveryFeeCents of [0, 1, 25, 490, 1000]) {
    const order = calculateOrderAccounting(1990, deliveryFeeCents, 14, true);
    assert.equal(order.courierCommissionCents, Math.round(deliveryFeeCents * 0.20));
    assert.equal(order.courierEarningsCents + order.courierCommissionCents, deliveryFeeCents);
    if (deliveryFeeCents === 1000) {
      assert.equal(order.courierEarningsCents, 800);
      assert.equal(order.courierCommissionCents, 200);
    }
  }
});

test("new direct-destination delivery commission is retained in Stripe's application fee", () => {
  const order = calculateOrderAccounting(1990, 1000, 14, true);
  for (const serviceKind of ["food", "parcel"]) {
    const checkout = calculateStripeCheckoutAmounts({
      ...order,
      amountCents: order.serviceTotalCents,
      serviceKind,
    });
    assert.equal(checkout.customerTotalCents, 3210);
    assert.equal(checkout.applicationFeeCents, 279 + 220 + 200);
    assert.equal(checkout.courierCommissionCents, 200);
    assert.equal(checkout.platformDeliveryFeeCents, 0);
    assert.equal(checkout.providerAmountCents, order.providerEarningsCents + 800);
    assert.equal(checkout.providerAmountCents, order.connectedAccountNetCents);
  }
});