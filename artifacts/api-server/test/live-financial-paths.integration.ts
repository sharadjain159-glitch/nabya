/** Only run via test:live-paths. ALL Stripe responses below are synthetic. */
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID, createHmac } from "node:crypto";
import { and, eq, like } from "drizzle-orm";
import { db, pool, financialLockPool, marketplaceProviderAccounts as providers, marketplaceProviderProfiles as profiles,
  marketplaceDriverAccounts as drivers, marketplaceDriverProfiles as driverProfiles, marketplaceAcquisitionLeads as leads,
  marketplaceOnboardingReviews as reviews, marketplaceCredentialRecords as credentials, marketplaceServiceReadiness as readiness,
  marketplaceOrders as orders, marketplaceRides as rides, marketplacePaymentAttempts as attempts, marketplacePaymentEvents as events,
  marketplaceCheckoutAllocations as allocations, marketplaceTransactionLocations as locations, marketplaceRideVehicleEligibility as vehicles,
  marketplaceRefunds as refunds, marketplacePaymentReviewFlags as flags, marketplacePayouts as payouts,
  marketplaceCompletionConfirmations as completions } from "@workspace/db";
import { createStripeCheckout, processStripeWebhook, getActiveStripeMode } from "../src/lib/stripe-connect";
import { createAdminOrderStripeRefund, createAdminResourceStripeRefund } from "../src/lib/stripe-refunds";
import { createPricingSnapshot } from "../src/lib/pricing-policy";
import { phase6RequirementsFor } from "../src/lib/marketplace-phase6-policy";
import { PARCEL_COMPLETION_SETTLEMENT_POLICY, PLATFORM_COURIER_SETTLEMENT_POLICY } from "../src/lib/marketplace-payments";
import { processOrderCourierSettlement, runDueOrderCourierSettlements } from "../src/lib/order-courier-settlement";
import { settleRideDriver } from "../src/lib/ride-driver-settlement";
import { recordProviderCompletion, confirmCompletion } from "../src/lib/completion-confirmation";

const run = `livepaths-${randomUUID()}`, customer = `${run}-customer`, savedEnv = { ...process.env }, savedFetch = globalThis.fetch;
const state = { posts: 0, transfers: 0, sessions: new Map<string, any>(), intents: new Map<string, any>(), charges: new Map<string, any>(),
  transfersById: new Map<string, any>(), reversals: new Map<string, any>(), refunds: [] as any[] };
const fresh = (prefix: string) => `${prefix}_${randomUUID().replaceAll("-", "")}`;
const metadata = (form: URLSearchParams, prefix: string) => Object.fromEntries([...form].filter(([k]) => k.startsWith(prefix)).map(([k,v]) => [k.slice(prefix.length, -1),v]));
const respond = (value: unknown) => new Response(JSON.stringify(value), { status: 200 });
const account = (id: string) => ({ id, object: "v2.core.account", livemode: true, identity: { country: "AU" },
  applied_configurations: ["recipient"], configuration: { recipient: { applied: true, capabilities: {
    stripe_balance: { stripe_transfers: { status: "active" }, payouts: { status: "active" } } } } }, requirements: { entries: [], summary: {} } });

before(async () => {
  assert.equal(process.env.NODE_ENV, "test", "runner validates local database before production-mode simulation");
  globalThis.fetch = async (input, init) => {
    const url = new URL(String(input)), path = url.pathname, form = new URLSearchParams(String(init?.body ?? ""));
    assert.equal(url.origin, "https://api.stripe.com");
    assert.equal(new Headers(init?.headers).get("authorization"), "Bearer sk_live_synthetic_validation_only");
    if (path.startsWith("/v2/core/accounts/")) return respond(account(path.split("/").at(-1)!));
    if (path === "/v1/checkout/sessions" && init?.method === "POST") {
      state.posts++;
      const id = fresh("cs_live"), pi = fresh("pi"), ch = fresh("ch"), tr = fresh("tr"), fee = Number(form.get("payment_intent_data[application_fee_amount]") ?? 0);
      const total = Number(form.get("line_items[0][price_data][unit_amount]")) + Number(form.get("line_items[1][price_data][unit_amount]"));
      const destination = form.get("payment_intent_data[transfer_data][destination]");
      const m = metadata(form, "payment_intent_data[metadata]["), group = form.get("payment_intent_data[transfer_group]");
      const session = { id, object: "checkout.session", livemode: true, mode: "payment", status: "open", payment_status: "unpaid",
        amount_total: total, currency: "aud", client_reference_id: form.get("client_reference_id"), payment_intent: pi,
        success_url: form.get("success_url"), cancel_url: form.get("cancel_url"), url: `https://checkout.stripe.com/c/pay/${id}`, metadata: metadata(form, "metadata[") };
      state.sessions.set(id, session);
      state.intents.set(pi, { id: pi, object: "payment_intent", livemode: true, status: "requires_payment_method", amount: total,
        amount_received: 0, currency: "aud", latest_charge: ch, metadata: m, transfer_group: group,
        application_fee_amount: fee, transfer_data: destination ? { destination } : null });
      state.charges.set(ch, { id: ch, object: "charge", livemode: true, status: "succeeded", paid: true, amount: total,
        currency: "aud", payment_intent: pi, metadata: m, transfer_group: group, amount_refunded: 0, refunded: false, disputed: false,
        balance_transaction: `txn_${ch}`, transfer: destination ? tr : null, transfer_data: destination ? { destination } : null,
        application_fee_amount: fee });
      if (destination) state.transfersById.set(tr, { id: tr, object: "transfer", livemode: true, amount: total,
        currency: "aud", destination, transfer_group: group, amount_reversed: 0 });
      return respond(session);
    }
    if (path.startsWith("/v1/checkout/sessions/")) return respond(state.sessions.get(path.split("/").at(-1)!));
    if (path.startsWith("/v1/payment_intents/")) return respond(state.intents.get(path.split("/").at(-1)!));
    if (path.startsWith("/v1/charges/")) return respond(state.charges.get(path.split("/").at(-1)!));
    if (path.startsWith("/v1/balance_transactions/")) {
      const charge = [...state.charges.values()].find(c => c.balance_transaction === path.split("/").at(-1));
      assert.ok(charge);
      return respond({ id: charge.balance_transaction, object: "balance_transaction", livemode: true,
        amount: charge.amount, currency: "aud", source: charge.id, fee: 50, net: charge.amount - 50 });
    }
    if (path === "/v1/refunds" && init?.method === "POST") {
      const pi = state.intents.get(form.get("payment_intent")!), charge = state.charges.get(pi.latest_charge);
      const refund = { id: fresh("re"), object: "refund", livemode: true, payment_intent: pi.id, charge: charge.id,
        amount: Number(form.get("amount")), currency: "aud", status: "succeeded", metadata: metadata(form, "metadata[") } as any;
      charge.amount_refunded += refund.amount; charge.refunded = charge.amount_refunded === charge.amount;
      if (form.get("reverse_transfer") === "true") {
        const transfer = state.transfersById.get(charge.transfer); transfer.amount_reversed += refund.amount;
        refund.transfer_reversal = fresh("trr"); state.reversals.set(refund.transfer_reversal, { id: refund.transfer_reversal,
          object: "transfer_reversal", transfer: transfer.id, amount: refund.amount });
      }
      state.refunds.push(refund); return respond(refund);
    }
    if (path === "/v1/refunds") return respond({ object: "list", data: state.refunds.filter(r => r.payment_intent === url.searchParams.get("payment_intent")), has_more: false });
    if (path === "/v1/balance") return respond({ object: "balance", livemode: true, available: [{ currency: "aud", amount: 100000 }] });
    if (path === "/v1/transfers" && (init?.method ?? "GET") === "GET") return respond({ object: "list", has_more: false,
      data: [...state.transfersById.values()].filter(t => (!url.searchParams.has("destination") || t.destination === url.searchParams.get("destination")) &&
        (!url.searchParams.has("transfer_group") || t.transfer_group === url.searchParams.get("transfer_group"))) });
    if (path === "/v1/transfers" && init?.method === "POST") {
      state.transfers++;
      const transfer = { id: fresh("tr"), object: "transfer", livemode: true, amount: Number(form.get("amount")), currency: form.get("currency"),
        destination: form.get("destination"), source_transaction: form.get("source_transaction"), transfer_group: form.get("transfer_group"),
        metadata: metadata(form, "metadata["), amount_reversed: 0, reversed: false };
      state.transfersById.set(transfer.id, transfer); return respond(transfer);
    }
    if (path.endsWith("/reversals") && init?.method === "POST") {
      const transfer = state.transfersById.get(path.split("/").at(-2)!);
      transfer.amount_reversed += Number(form.get("amount")); transfer.reversed = transfer.amount_reversed === transfer.amount;
      const reversal = { id: fresh("trr"), object: "transfer_reversal", transfer: transfer.id, amount: Number(form.get("amount")) };
      state.reversals.set(reversal.id, reversal); return respond(reversal);
    }
    if (path.includes("/reversals/")) return respond(state.reversals.get(path.split("/").at(-1)!));
    if (path.startsWith("/v1/transfers/") && (init?.method ?? "GET") === "GET") return respond(state.transfersById.get(path.split("/").at(-1)!));
    if (path === "/v1/transfers" && init?.method === "POST") state.transfers++;
    throw new Error(`Unmocked Stripe operation: ${init?.method ?? "GET"} ${path}`);
  };
  Object.assign(process.env, { NODE_ENV: "production", NABYA_LIVE_PAYMENTS_ENABLED: "true", STRIPE_LIVE_SECRET_KEY: "sk_live_synthetic_validation_only",
    STRIPE_LIVE_WEBHOOK_SECRET: "whsec_synthetic_validation_only", NABYA_NEW_PAYMENTS_PAUSED: "false" });
  assert.equal(getActiveStripeMode(), "live");
});

async function subject(service: string, courier = false) {
  const id = `${run}-${service}-${courier ? "driver" : "provider"}`, ownerId = `${id}-owner`, stripe = `acct_${id.replaceAll("-", "_")}`;
  if (courier) {
    await db.insert(driverProfiles).values({ driverId: id, name: "Synthetic driver", contactEmail: "driver@example.invalid", contactPhone: "0000",
      serviceArea: "NSW", vehicle: "Car", registration: "SYNTHETIC", services: [service], status: "active", available: true });
    await db.insert(drivers).values({ clerkUserId: ownerId, driverId: id, stripeLiveAccountId: stripe, stripeLiveAccountStatus: "active",
      stripeLiveChargesEnabled: true, stripeLivePayoutsEnabled: true, stripeLiveDetailsSubmitted: true });
  } else {
    await db.insert(profiles).values({ providerId: id, kind: service, name: "Synthetic provider", contactEmail: "provider@example.invalid", contactPhone: "0000",
      serviceArea: "NSW", services: [service], offerings: [{ name: "Synthetic service", price: 10 }], status: "active", professionalCategory: service === "trades" ? "plumbing" : null });
    await db.insert(providers).values({ clerkUserId: ownerId, providerId: id, stripeLiveAccountId: stripe, stripeLiveAccountStatus: "active",
      stripeLiveChargesEnabled: true, stripeLivePayoutsEnabled: true, stripeLiveDetailsSubmitted: true });
  }
  await db.insert(leads).values({ id: `${id}-lead`, category: service, stage: "active", source: "isolated_unit_fixture", businessName: id, normalizedName: id,
    linkedClerkUserId: ownerId, linkedProviderId: courier ? null : id, linkedDriverId: courier ? id : null,
    driverEligibilityApprovedAt: courier ? new Date() : null });
  await db.insert(reviews).values({ subjectType: courier ? "courier" : "provider", subjectId: id, reviewerClerkUserId: `${run}-admin`, decision: "approve",
    reason: "Isolated synthetic regression fixture; no real partner approval", serviceScopes: [service], checklist: ["fixture_requirements"], evidenceReferences: [] });
  const required = phase6RequirementsFor(service, courier ? "courier" : "provider", { jurisdictionCode: "NSW", tradeCategory: service === "trades" ? "plumbing" : undefined });
  await db.insert(credentials).values(required.map((r, i) => ({ id: `${id}-credential-${i}`, subjectType: courier ? "courier" : "provider", subjectId: id,
    accountUserId: ownerId, service, credentialType: r.id, frameworkVersion: "phase6", jurisdiction: "NSW", issueDate: "2026-01-01", expiryDate: "2099-01-01",
    lifecycle: "verified", retainedUntil: new Date("2099-01-01"), privateMetadata: service === "trades" ? { tradeCategory: "plumbing" } : {} })));
  if (service === "rides") await db.insert(vehicles).values({ driverId: id, jurisdictionCode: "NSW", vehicleYear: new Date().getFullYear(), doors: 4, seats: 5,
    registrationStatus: "verified", ctpStatus: "verified", roadworthinessStatus: "verified", rideshareInsuranceStatus: "verified",
    seatbeltsWorking: true, windowsWorking: true, climateControlWorking: true, safeConditionAttested: true, cleanInteriorAttested: true,
    bodySuitableAttested: true, standardReviewStatus: "approved" });
  return { id, ownerId, stripe };
}

for (const service of ["food", "pharmacy", "grocery", "shopping", "laundry", "trades", "parcel", "rides"]) {
  test(`${service}: LIVE-mode checkout, capture replay and full refund use isolated mode-bound allocation`, async () => {
    await db.insert(readiness).values({ service, status: "active" }).onConflictDoUpdate({ target: readiness.service, set: { status: "active" } });
    const held = service === "parcel" || service === "rides", owner = await subject(service, held), id = `${run}-${service}-booking`;
    const fundedDelivery = service === "food", deliveryFee = fundedDelivery ? 500 : 0, totalCents = 1220 + deliveryFee;
    if (fundedDelivery) await subject(service, true);
    const pricingSnapshot = createPricingSnapshot(14);
    if (service === "rides") {
      await db.insert(rides).values({ id, customerId: customer, pickup: "Synthetic NSW pickup", destination: "Synthetic NSW destination", fare: "10", commission: "1.4",
        driverEarnings: "8.6", distance: "5", duration: "10 minutes", pricingSnapshot, status: "awaiting_payment" });
      await db.insert(locations).values({ id: `${id}-pickup`, resourceType: "ride", resourceId: id, locationType: "passenger_pickup",
        address: "Synthetic NSW pickup", jurisdictionCode: "NSW", source: "geocoded" });
    } else await db.insert(orders).values({ id, customerId: customer, kind: service, providerId: held ? `${run}-parcel-platform` : owner.id,
      providerName: "Synthetic supplier", items: { items: [], metadata: { courierCommissionCents: held ? 200 : fundedDelivery ? 100 : 0 } }, address: "Synthetic NSW address",
      subtotal: "10", deliveryFee: String(deliveryFee/100), total: String((1000+deliveryFee)/100), commission: held ? "0" : "1.4", providerEarnings: held ? "0" : "8.6", driverEarnings: held ? "8" : fundedDelivery ? "4" : "0",
      deliverySettlementPolicy: held ? PARCEL_COMPLETION_SETTLEMENT_POLICY : service === "trades" ? null : PLATFORM_COURIER_SETTLEMENT_POLICY,
      pricingSnapshot, status: "awaiting_payment" });
    const type = service === "rides" ? "ride" : "order", key = `${id}-checkout`;
    const transfersBefore = state.transfers;
    const previousPosts = state.posts;
    await assert.rejects(createStripeCheckout(type, id, "foreign-customer", key, null, null), { code: "ownership_required" });
    process.env.NABYA_NEW_PAYMENTS_PAUSED = "true";
    try { await assert.rejects(createStripeCheckout(type, id, customer, key, null, null), { code: "new_payments_paused" }); }
    finally { process.env.NABYA_NEW_PAYMENTS_PAUSED = "false"; }
    assert.equal(state.posts, previousPosts);
    const checkout = await createStripeCheckout(type, id, customer, key, null, null);
    const session = state.sessions.get(checkout.stripeCheckoutSessionId!);
    const [allocation] = await db.select().from(allocations).where(eq(allocations.paymentId, checkout.paymentId));
    assert.equal(allocation.stripeMode, "live"); assert.equal(allocation.snapshot.captureDestination, held ? null : owner.stripe);
    assert.equal(session.metadata.tax_accounting_required, undefined);
    assert.equal(session.metadata.accounting_policy, "financial_allocation_v1");
    assert.equal(state.transfers, transfersBefore, "Separate courier transfers cannot execute at collection");
    const before = state.posts;
    assert.equal((await createStripeCheckout(type, id, customer, key, null, null)).paymentId, checkout.paymentId);
    assert.equal(state.posts, before);
    const ownerTable = held ? drivers : providers;
    await db.update(ownerTable).set({ stripeLiveAccountId: "acct_changed_destination" }).where(eq(ownerTable.clerkUserId, owner.ownerId));
    await assert.rejects(createStripeCheckout(type, id, customer, key, null, null), { code: "quote_payment_conflict" });
    await db.update(ownerTable).set({ stripeLiveAccountId: owner.stripe }).where(eq(ownerTable.clerkUserId, owner.ownerId));
    assert.equal(state.posts, before, "changed recipients cannot create or resume a different allocation");
    session.livemode = false;
    await assert.rejects(createStripeCheckout(type, id, customer, key, null, null), { code: "stripe_mode_mismatch" });
    session.livemode = true;
    session.status = "complete"; session.payment_status = "paid";
    const intent = state.intents.get(session.payment_intent); intent.status = "succeeded"; intent.amount_received = intent.amount;
    const raw = Buffer.from(JSON.stringify({ id: fresh("evt"), object: "event", type: "checkout.session.completed", livemode: true, data: { object: session } }));
    const timestamp = Math.floor(Date.now()/1000), signature = `t=${timestamp},v1=${createHmac("sha256", "whsec_synthetic_validation_only").update(`${timestamp}.${raw}`).digest("hex")}`;
    await processStripeWebhook(raw, signature, "live"); await processStripeWebhook(raw, signature, "live");
    const chargeEvent = Buffer.from(JSON.stringify({ id: fresh("evt"), object: "event", type: "charge.succeeded", livemode: true,
      data: { object: state.charges.get(intent.latest_charge) } }));
    const chargeSignature = `t=${timestamp},v1=${createHmac("sha256", "whsec_synthetic_validation_only").update(`${timestamp}.${chargeEvent}`).digest("hex")}`;
    await processStripeWebhook(chargeEvent, chargeSignature, "live");
    const [paid] = await db.select().from(attempts).where(eq(attempts.id, checkout.paymentId));
    assert.equal(paid.status, "paid"); assert.equal(paid.stripeProcessingFeeCents, 50);
    if (held || fundedDelivery) {
      if (type === "ride") await db.update(rides).set({ status: "trip completed" }).where(eq(rides.id, id));
      else await db.update(orders).set({ status: "delivered" }).where(eq(orders.id, id));
      await recordProviderCompletion(db, { resourceType: type, resourceId: id, serviceType: service, customerId: customer });
      if (type === "ride") await assert.rejects(settleRideDriver(id, customer), { code: "completion_not_confirmed" });
      else assert.equal((await processOrderCourierSettlement(id)).status, "held");
      assert.equal(state.transfers, transfersBefore);
      await confirmCompletion(type, id, customer);
      const courierId = fundedDelivery ? `${run}-${service}-driver` : owner.id;
      await db.update(driverProfiles).set({ available: false }).where(eq(driverProfiles.driverId, courierId));
      if (fundedDelivery) await db.update(profiles).set({ isOpen: false }).where(eq(profiles.providerId, owner.id));
      const settle = () => type === "ride" ? settleRideDriver(id, customer) : processOrderCourierSettlement(id);
      const result = await settle();
      assert.equal(state.transfers, transfersBefore + 1, JSON.stringify(result));
      await settle();
      assert.equal(state.transfers, transfersBefore + 1, "Settlement replay must not create another transfer");
    }
    // Pausing new LIVE checkout must not prevent reconciliation/refund of an
    // already captured payment in its persisted LIVE mode.
    process.env.NABYA_LIVE_PAYMENTS_ENABLED = "false";
    try {
      for (const [index, amount] of [400, totalCents - 400].entries()) {
        const refund = type === "ride"
          ? await createAdminResourceStripeRefund("ride", id, amount, "Synthetic regression refund", `${id}-refund-${index}`)
          : await createAdminOrderStripeRefund(id, amount, "Synthetic regression refund", `${id}-refund-${index}`);
        assert.ok(refund);
      }
    } finally { process.env.NABYA_LIVE_PAYMENTS_ENABLED = "true"; }
    assert.equal((await db.select().from(attempts).where(eq(attempts.id, checkout.paymentId)))[0].status, "refunded");
  });
}

test("production settlement scanning excludes TEST and unclassified history", async () => {
  const expected: string[] = [];
  for (const mode of ["test", null, "live"] as const) {
    const id = `${run}-scanner-${mode ?? "unknown"}`, paymentId = `${id}-payment`;
    await db.insert(attempts).values({ id: paymentId, resourceType: "order", resourceId: id,
      customerId: customer, amountCents: 1720, currency: "aud", status: "paid", stripeMode: mode, idempotencyKey: paymentId });
    await db.insert(orders).values({ id, customerId: customer, kind: "food", providerId: `${run}-missing-provider`,
      providerName: "Synthetic scan probe", items: { items: [] }, address: "Synthetic address", subtotal: "10",
      deliveryFee: "5", total: "15", commission: "1.4", providerEarnings: "8.6", driverEarnings: "4",
      deliverySettlementPolicy: PLATFORM_COURIER_SETTLEMENT_POLICY, driverId: `${run}-food-driver`,
      paymentId, paymentStatus: "paid", status: "delivered" });
    if (mode === "live") expected.push(id);
  }
  const transfers = state.transfers;
  const results = await runDueOrderCourierSettlements();
  assert.deepEqual(results.map(r => r.orderId).sort(), expected);
  assert.ok(results.every(r => r.status === "held"), "ineligible recipients stay held");
  assert.equal(state.transfers, transfers);
});

after(async () => {
  globalThis.fetch = savedFetch;
  for (const key of Object.keys(process.env)) if (!(key in savedEnv)) delete process.env[key];
  Object.assign(process.env, savedEnv);
  const paymentRows = await db.select({ id: attempts.id }).from(attempts).where(like(attempts.resourceId, `${run}%`));
  for (const p of paymentRows) {
    for (const t of [allocations, events, refunds, flags, payouts]) await db.delete(t).where(eq(t.paymentId, p.id));
    await db.delete(attempts).where(eq(attempts.id, p.id));
  }
  for (const t of [orders, rides]) await db.delete(t).where(like(t.id, `${run}%`));
  await db.delete(completions).where(like(completions.resourceId, `${run}%`));
  await db.delete(locations).where(like(locations.resourceId, `${run}%`));
  await db.delete(vehicles).where(like(vehicles.driverId, `${run}%`));
  await db.delete(credentials).where(like(credentials.subjectId, `${run}%`));
  await db.delete(reviews).where(like(reviews.subjectId, `${run}%`));
  await db.delete(leads).where(like(leads.id, `${run}%`));
  await db.delete(providers).where(like(providers.providerId, `${run}%`));
  await db.delete(drivers).where(like(drivers.driverId, `${run}%`));
  await db.delete(profiles).where(like(profiles.providerId, `${run}%`));
  await db.delete(driverProfiles).where(like(driverProfiles.driverId, `${run}%`));
  await financialLockPool.end(); await pool.end();
});
