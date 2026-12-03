import assert from "node:assert/strict";
import test from "node:test";
import { calculateOrderAccounting } from "../src/lib/marketplace-payments";
import {
  commissionInCents,
  COURIER_COMMISSION_PERCENT,
  createPricingSnapshot,
  CUSTOMER_PLATFORM_FEE_CENTS,
  INITIAL_COMMISSION_PERCENT,
} from "../src/lib/pricing-policy";

// Golden values from the launch-readiness plan, section 10 / D7. If one of these
// changes, pricing changed: that needs an owner decision, not a test edit.
const GOLDEN = [
  { name: "A$50.00 + A$8.00 delivery", subtotal: 5000, delivery: 800, commission: 700, providerNet: 4300, courierCommission: 160, courierNet: 640, customerPays: 6020 },
  { name: "A$12.34, no delivery", subtotal: 1234, delivery: 0, commission: 173, providerNet: 1061, courierCommission: 0, courierNet: 0, customerPays: 1454 },
  { name: "A$99.99 + A$5.99 delivery", subtotal: 9999, delivery: 599, commission: 1400, providerNet: 8599, courierCommission: 120, courierNet: 479, customerPays: 10818 },
  { name: "A$0.01", subtotal: 1, delivery: 0, commission: 0, providerNet: 1, courierCommission: 0, courierNet: 0, customerPays: 221 },
] as const;

test("14% is the authoritative default commission, with a 20% courier share and A$2.20 customer fee", () => {
  assert.equal(INITIAL_COMMISSION_PERCENT, 14);
  assert.equal(COURIER_COMMISSION_PERCENT, 20);
  assert.equal(CUSTOMER_PLATFORM_FEE_CENTS, 220);
  const snapshot = createPricingSnapshot(INITIAL_COMMISSION_PERCENT);
  assert.equal(snapshot.providerCommissionPercent, 14);
  assert.equal(snapshot.rideCommissionPercent, 14);
  assert.equal(snapshot.courierCommissionPercent, 20);
  assert.equal(snapshot.customerPlatformFeeCents, 220);
});

for (const row of GOLDEN) {
  test(`golden: ${row.name}`, () => {
    const hasCourier = row.delivery > 0;
    const accounting = calculateOrderAccounting(row.subtotal, row.delivery, INITIAL_COMMISSION_PERCENT, hasCourier);
    assert.equal(accounting.commissionCents, row.commission, "provider commission");
    assert.equal(accounting.providerEarningsCents, row.providerNet, "provider net");
    assert.equal(accounting.courierCommissionCents, row.courierCommission, "courier commission");
    assert.equal(accounting.courierEarningsCents, row.courierNet, "courier net");
    assert.equal(accounting.serviceTotalCents + CUSTOMER_PLATFORM_FEE_CENTS, row.customerPays, "customer pays");
    // Cents balance exactly: nothing is created or lost by rounding.
    assert.equal(accounting.providerEarningsCents + accounting.commissionCents, row.subtotal);
    assert.equal(accounting.courierEarningsCents + accounting.courierCommissionCents, row.delivery);
  });
}

test("commission rounds half-up at the cent", () => {
  assert.equal(commissionInCents(25, 14), 4); // 3.5 -> 4
  assert.equal(commissionInCents(5, 10), 1); // 0.5 -> 1
  assert.equal(commissionInCents(4, 10), 0); // 0.4 -> 0
});

test("a historical 6% quote keeps its own rate; the 14% default never reprices it", () => {
  const historical = createPricingSnapshot(6);
  assert.equal(historical.providerCommissionPercent, 6);
  assert.equal(commissionInCents(5000, historical.providerCommissionPercent), 300);
  assert.equal(commissionInCents(5000, INITIAL_COMMISSION_PERCENT), 700);
});
