import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { eq } from "drizzle-orm";
import {
  db, marketplaceDriverProfiles, marketplaceDriverAccounts, marketplaceRides,
  marketplacePaymentAttempts, marketplacePayouts, marketplaceRefunds, marketplacePaymentEvents,
} from "@workspace/db";
import { settleRideDriver } from "../src/lib/ride-driver-settlement";
import { createPricingSnapshot, commissionInCents } from "../src/lib/pricing-policy";
import { isLiveFinancialModeEnabled } from "../src/lib/stripe-connect";
import { createAdminResourceStripeRefund } from "../src/lib/stripe-refunds";

for (const pricing of [{ rate: 14, fee: 220 }, { rate: 6, fee: 110 }]) {
  test(`ride settlement freezes ${pricing.rate}% quote earnings before POST and pays only once`, async () => {
    const suffix = randomUUID();
    const rideId = `ride-settlement-${suffix}`;
    const driverId = `driver-settlement-${suffix}`;
    const ownerId = `test-owner-${suffix}`;
    const customerId = `test-customer-${suffix}`;
    const paymentId = `test-payment-${suffix}`;
    const intentId = `pi_fixture_${suffix}`;
    const chargeId = `ch_fixture_${suffix}`;
    const destination = `acct_fixture_${suffix}`;
    const group = `nabya_ride_${rideId}`;
    const fare = 2222;
    const commission = commissionInCents(fare, pricing.rate);
    const earnings = fare - commission;
    const paid = fare + pricing.fee;
    const originalFetch = globalThis.fetch;
    const originalKey = process.env.STRIPE_SECRET_KEY;
    let posts = 0;
    let reservedBeforePost = false;
    let transfer: Record<string, unknown>;
    const refunds: Record<string, unknown>[] = [];
    let reversed = 0;
    try {
      await db.insert(marketplaceDriverProfiles).values({
        driverId, name: "Temporary TEST fixture", serviceArea: "Sydney",
        contactEmail: "fixture@example.invalid", contactPhone: "TEST ONLY",
        vehicle: "TEST", registration: "TEST", services: ["rides"],
        available: true, status: "active",
      });
      await db.insert(marketplaceDriverAccounts).values({
        clerkUserId: ownerId, driverId, stripeAccountId: destination,
        stripeAccountStatus: "active", stripeChargesEnabled: true,
        stripePayoutsEnabled: true, stripeDetailsSubmitted: true,
      });
      await db.insert(marketplaceRides).values({
        id: rideId, customerId, pickup: "TEST pickup", destination: "TEST destination",
        distance: "2", duration: "5 min", fare: "22.22",
        commission: (commission / 100).toFixed(2), driverEarnings: (earnings / 100).toFixed(2),
        pricingSnapshot: pricing.rate === 14 ? createPricingSnapshot(14) : null,
        status: "completed", driverId, paymentId, paymentStatus: "paid",
      });
      await db.insert(marketplacePaymentAttempts).values({
        id: paymentId, resourceType: "ride", resourceId: rideId, customerId,
        amountCents: paid, idempotencyKey: `fixture-${suffix}`, status: "paid",
        captureStatus: "succeeded", stripeMode: "test", currency: "aud",
        stripePaymentIntentId: intentId, stripeTransferGroup: group,
      });
      process.env.STRIPE_SECRET_KEY = "sk_test_settlement_fixture";
      globalThis.fetch = async (input, init) => {
        const url = new URL(String(input));
        const reply = (body: object) => new Response(JSON.stringify(body), {
          status: 200, headers: { "content-type": "application/json" },
        });
        if (url.pathname === `/v1/payment_intents/${intentId}`) return reply({
          id: intentId, object: "payment_intent", livemode: false, status: "succeeded",
          amount: paid, currency: "aud", latest_charge: chargeId, metadata: { payment_id: paymentId },
        });
        if (url.pathname === `/v1/charges/${chargeId}`) return reply({
          id: chargeId, object: "charge", livemode: false, paid: true,
          amount: paid, currency: "aud", payment_intent: intentId,
          refunded: false, disputed: false, amount_refunded: 0, transfer_data: null,
        });
        if (url.pathname === "/v1/transfers" && init?.method === "POST") {
          posts++;
          const body = new URLSearchParams(String(init.body));
          const [reservation] = await db.select().from(marketplacePayouts)
            .where(eq(marketplacePayouts.id, body.get("metadata[payout_id]")!));
          assert.ok(reservation, "The obligation must be durable before Stripe receives POST");
          reservedBeforePost = true;
          assert.equal(reservation.amountCents, earnings);
          assert.equal(Number(body.get("amount")), earnings);
          assert.equal(body.get("destination"), destination);
          assert.equal(body.get("source_transaction"), chargeId);
          transfer = {
            id: `tr_fixture_${suffix}`, object: "transfer", livemode: false,
            amount: earnings, currency: "aud", destination, source_transaction: chargeId,
            transfer_group: group, reversed: false, amount_reversed: 0,
            metadata: { payout_id: reservation.id, payment_id: paymentId, ride_id: rideId },
          };
          return reply(transfer);
        }
        if (url.pathname === `/v1/transfers/tr_fixture_${suffix}`) {
          return reply({ ...transfer, amount_reversed: reversed, reversed: reversed === earnings });
        }
        if (url.pathname === `/v1/transfers/tr_fixture_${suffix}/reversals` && init?.method === "POST") {
          const body = new URLSearchParams(String(init.body));
          const amount = Number(body.get("amount"));
          reversed += amount;
          assert.ok(reversed <= earnings, "Cumulative reversal cannot exceed the frozen driver entitlement");
          return reply({
            id: `trr_fixture_${suffix}_${reversed}`, object: "transfer_reversal",
            amount, currency: "aud", transfer: transfer.id,
          });
        }
        if (url.pathname === "/v1/refunds" && init?.method === "POST") {
          const body = new URLSearchParams(String(init.body));
          assert.equal(body.has("reverse_transfer"), false, "Ride refunds are platform-charge refunds");
          assert.equal(body.has("refund_application_fee"), false);
          const metadata = Object.fromEntries([...body].filter(([key]) => key.startsWith("metadata["))
            .map(([key, value]) => [key.slice(9, -1), value]));
          const refund = {
            id: `re_fixture_${suffix}_${refunds.length}`, object: "refund", livemode: false,
            amount: Number(body.get("amount")), currency: "aud", payment_intent: intentId,
            charge: chargeId, status: "succeeded", metadata,
          };
          refunds.push(refund);
          return reply(refund);
        }
        if (url.pathname === "/v1/refunds" && init?.method !== "POST") {
          return reply({ object: "list", data: refunds, has_more: false });
        }
        if (url.pathname.startsWith("/v1/refunds/")) {
          const refund = refunds.find((row) => row.id === url.pathname.split("/").at(-1));
          assert.ok(refund);
          return reply(refund);
        }
        throw new Error(`Unexpected mock request: ${url.pathname}`);
      };
      const first = await settleRideDriver(rideId, customerId);
      const second = await settleRideDriver(rideId, customerId);
      assert.equal(posts, 1);
      assert.equal(reservedBeforePost, true);
      assert.equal(first.transfers[0].stripeTransferId, second.transfers[0].stripeTransferId);
      assert.equal(second.transfers[0].amountCents, earnings);
      const half = Math.floor(paid / 2);
      const firstRefundKey = `partial-${suffix}`;
      await createAdminResourceStripeRefund("ride", rideId, half, "requested_by_customer", firstRefundKey);
      const partialReversed = reversed;
      assert.equal(partialReversed, Math.round(earnings * half / paid));
      await createAdminResourceStripeRefund("ride", rideId, half, "requested_by_customer", firstRefundKey);
      assert.equal(refunds.length, 1, "Repeating the refund nonce must not refund twice");
      assert.equal(reversed, partialReversed);
      await createAdminResourceStripeRefund("ride", rideId, paid - half, "requested_by_customer", `remaining-${suffix}`);
      assert.equal(reversed, earnings, "Full reversal must exactly balance, including fractional cents");
      assert.equal(refunds.reduce((sum, row) => sum + Number(row.amount), 0), paid);
      assert.equal(isLiveFinancialModeEnabled(), false);
      const [ride] = await db.select().from(marketplaceRides).where(eq(marketplaceRides.id, rideId));
      assert.equal(ride.commission, (commission / 100).toFixed(2));
      assert.equal(ride.driverEarnings, (earnings / 100).toFixed(2));
      const [attempt] = await db.select().from(marketplacePaymentAttempts)
        .where(eq(marketplacePaymentAttempts.id, paymentId));
      assert.equal(attempt.amountCents, paid, "The legacy customer fee must not be repriced");
    } finally {
      globalThis.fetch = originalFetch;
      if (originalKey === undefined) delete process.env.STRIPE_SECRET_KEY;
      else process.env.STRIPE_SECRET_KEY = originalKey;
      await db.delete(marketplacePaymentEvents).where(eq(marketplacePaymentEvents.paymentId, paymentId));
      await db.delete(marketplaceRefunds).where(eq(marketplaceRefunds.paymentId, paymentId));
      await db.delete(marketplacePayouts).where(eq(marketplacePayouts.paymentId, paymentId));
      await db.delete(marketplaceRides).where(eq(marketplaceRides.id, rideId));
      await db.delete(marketplacePaymentAttempts).where(eq(marketplacePaymentAttempts.id, paymentId));
      await db.delete(marketplaceDriverAccounts).where(eq(marketplaceDriverAccounts.driverId, driverId));
      await db.delete(marketplaceDriverProfiles).where(eq(marketplaceDriverProfiles.driverId, driverId));
    }
  });
}
