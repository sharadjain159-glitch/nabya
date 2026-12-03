import { after, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  db,
  marketplaceCompletionConfirmations,
  marketplaceDriverAccounts,
  marketplaceDriverProfiles,
  marketplaceOrders,
  marketplacePaymentAttempts,
  marketplacePaymentDisputes,
  marketplacePayouts,
  marketplaceProviderAccounts,
  marketplaceRefunds,
  pool,
} from "@workspace/db";
import { and, eq } from "drizzle-orm";
import { reconcileOrderStripeRefunds } from "../src/lib/stripe-refunds";
import {
  processOrderCourierSettlement,
  runDueOrderCourierSettlements,
  PLATFORM_COURIER_SETTLEMENT_POLICY,
} from "../src/lib/order-courier-settlement";
import {
  calculateOrderAccounting,
  calculateStripeCheckoutAmounts,
} from "../src/lib/marketplace-payments";

const previousFetch = globalThis.fetch;
const previousStripeSecret = process.env.STRIPE_SECRET_KEY;
const previousNodeEnv = process.env.NODE_ENV;
process.env.NODE_ENV = "test";
process.env.STRIPE_SECRET_KEY = "sk_test_order_courier_settlement_tests";

type Fixture = {
  suffix: string;
  orderId: string;
  paymentId: string;
  paymentIntentId: string;
  chargeId: string;
  balanceTransactionId: string;
  transferGroup: string;
  customerId: string;
  providerId: string;
  providerUserId: string;
  providerAccountId: string;
  driverId: string;
  driverUserId: string;
  driverOwnerId: string;
  driverAccountId: string;
  amountCents: number;
  courierEarningsCents: number;
};

async function fixture(options: {
  kind?: string;
  policy?: string | null;
  lifecycle?: string;
  paymentStatus?: string;
  courierAccount?: "ready" | "missing" | "unready";
  sharedOwner?: boolean;
  customerPaymentFeeCents?: number;
  legacyCourierSplit?: boolean;
  historical86Split?: boolean;
} = {}): Promise<Fixture> {
  const suffix = randomUUID();
  const row: Fixture = {
    suffix,
    orderId: `NBY-COURIER-TEST-${suffix}`,
    paymentId: `stripe-courier-test-${suffix}`,
    paymentIntentId: `pi_test_courier_${suffix}`,
    chargeId: `ch_test_courier_${suffix}`,
    balanceTransactionId: `txn_test_courier_${suffix}`,
    transferGroup: `nabya_order_NBY-COURIER-TEST-${suffix}`,
    customerId: `customer-courier-test-${suffix}`,
    providerId: `provider-courier-test-${suffix}`,
    providerUserId: `provider-user-courier-test-${suffix}`,
    providerAccountId: `acct_test_provider_${suffix}`,
    driverId: `driver-courier-test-${suffix}`,
    driverUserId: `driver-user-courier-test-${suffix}`,
    driverOwnerId: options.sharedOwner
      ? `provider-user-courier-test-${suffix}`
      : `driver-user-courier-test-${suffix}`,
    driverAccountId: `acct_test_driver_${suffix}`,
    amountCents: 2480 + (options.customerPaymentFeeCents ?? 110),
    courierEarningsCents: options.historical86Split ? 421 : 392,
  };
  const driverAccountState = options.courierAccount ?? "ready";

  await db.insert(marketplaceProviderAccounts).values({
    clerkUserId: row.providerUserId,
    providerId: row.providerId,
    status: "active",
    stripeAccountId: row.providerAccountId,
    stripeAccountStatus: "active",
    stripeChargesEnabled: true,
    stripePayoutsEnabled: true,
    stripeDetailsSubmitted: true,
  });
  await db.insert(marketplaceDriverProfiles).values({
    driverId: row.driverId,
    name: "Test courier",
    serviceArea: "Sydney",
    contactEmail: `${suffix}@courier.test`,
    contactPhone: "+61000000000",
    vehicle: "bicycle",
    registration: "TEST",
    services: ["food", "grocery", "laundry"],
    // Payout eligibility must not depend on a courier being online after work.
    available: false,
    status: "active",
  });
  if (driverAccountState !== "missing") {
    await db.insert(marketplaceDriverAccounts).values({
      clerkUserId: row.driverOwnerId,
      driverId: row.driverId,
      status: "active",
      stripeAccountId: row.driverAccountId,
      stripeAccountStatus:
        driverAccountState === "ready" ? "active" : "pending",
      stripeChargesEnabled: driverAccountState === "ready",
      stripePayoutsEnabled: driverAccountState === "ready",
      stripeDetailsSubmitted: driverAccountState === "ready",
    });
  }
  await db.insert(marketplaceOrders).values({
    id: row.orderId,
    kind: options.kind ?? "food",
    customerId: row.customerId,
    providerId: row.providerId,
    providerName: "Settlement test provider",
    items: {
      items: [],
      ...(!options.legacyCourierSplit
        ? { metadata: { courierCommissionCents: options.historical86Split ? 69 : 98 } }
        : {}),
    },
    address: "Sydney NSW",
    subtotal: "19.90",
    deliveryFee: "4.90",
    total: "24.80",
    commission: "1.39",
    providerEarnings: "18.51",
    driverEarnings: String(row.courierEarningsCents / 100),
    deliverySettlementPolicy:
      options.policy === undefined
        ? PLATFORM_COURIER_SETTLEMENT_POLICY
        : options.policy,
    status: options.lifecycle ?? "delivered",
    driverId: row.driverId,
    paymentStatus: options.paymentStatus ?? "paid",
    paymentId: row.paymentId,
  });
  await db.insert(marketplacePaymentAttempts).values({
    id: row.paymentId,
    resourceType: "order",
    resourceId: row.orderId,
    customerId: row.customerId,
    amountCents: row.amountCents,
    currency: "aud",
    idempotencyKey: `stripe:courier-test-${suffix}`,
    stripeMode: "test",
    status: "paid",
    authorizationStatus: "succeeded",
    captureStatus: "succeeded",
    settlementStatus: "pending",
    stripePaymentIntentId: row.paymentIntentId,
    stripeDestinationAccountId: row.providerAccountId,
    stripeTransferGroup: row.transferGroup,
  });
  return row;
}

async function cleanup(row: Fixture) {
  await db.delete(marketplaceCompletionConfirmations).where(eq(marketplaceCompletionConfirmations.resourceId, row.orderId));
  await db.delete(marketplacePayouts).where(
    and(
      eq(marketplacePayouts.resourceType, "order"),
      eq(marketplacePayouts.resourceId, row.orderId),
    ),
  );
  await db.delete(marketplaceRefunds).where(
    eq(marketplaceRefunds.paymentId, row.paymentId),
  );
  await db.delete(marketplacePaymentDisputes).where(
    eq(marketplacePaymentDisputes.paymentId, row.paymentId),
  );
  await db.delete(marketplacePaymentAttempts).where(
    eq(marketplacePaymentAttempts.id, row.paymentId),
  );
  await db.delete(marketplaceOrders).where(
    eq(marketplaceOrders.id, row.orderId),
  );
  await db.delete(marketplaceDriverAccounts).where(
    eq(marketplaceDriverAccounts.driverId, row.driverId),
  );
  await db.delete(marketplaceDriverProfiles).where(
    eq(marketplaceDriverProfiles.driverId, row.driverId),
  );
  await db.delete(marketplaceProviderAccounts).where(
    eq(marketplaceProviderAccounts.providerId, row.providerId),
  );
}

function stripeResponse(payload: Record<string, unknown>, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function transferFromRequest(row: Fixture, init: RequestInit) {
  const body = new URLSearchParams(String(init.body));
  const metadata = Object.fromEntries(
    [...body.entries()]
      .filter(([key]) => key.startsWith("metadata["))
      .map(([key, value]) => [key.slice("metadata[".length, -1), value]),
  );
  return {
    id: `tr_test_courier_${row.suffix}`,
    livemode: false,
    amount: Number(body.get("amount")),
    currency: body.get("currency"),
    destination: body.get("destination"),
    transfer_group: body.get("transfer_group"),
    source_transaction: body.get("source_transaction"),
    reversed: false,
    amount_reversed: 0,
    metadata,
  };
}

function installStripeMock(
  row: Fixture,
  options: {
    transferInitiallyKnown?: boolean;
    ambiguousPost?: boolean;
    idempotencyKeyInUse?: boolean;
    balanceInsufficientFirstPost?: boolean;
    providerTransferOverrides?: Record<string, unknown>;
    platformParcel?: boolean;
    unexpectedDestination?: boolean;
    beforeTransferList?: () => Promise<void>;
    refundedCents?: number;
    reversals?: number[];
    requests?: string[];
    posts?: Array<{ body: URLSearchParams; idempotencyKey: string | null }>;
    transfers?: Record<string, unknown>[];
  } = {},
) {
  const requests = options.requests ?? [];
  const posts = options.posts ?? [];
  const transfers = options.transfers ?? [];
  if (options.transferInitiallyKnown) {
    transfers.push({
      id: `tr_test_courier_${row.suffix}`,
      livemode: false,
      amount: row.courierEarningsCents,
      currency: "aud",
      destination: row.driverAccountId,
      transfer_group: row.transferGroup,
      reversed: false,
      amount_reversed: 0,
      metadata: {
        payout_id: `order-courier-${row.suffix}`,
        order_id: row.orderId,
        payment_id: row.paymentId,
        settlement_policy: PLATFORM_COURIER_SETTLEMENT_POLICY,
      },
    });
  }
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    requests.push(`${method} ${url.pathname}${url.search}`);

    if (
      method === "GET" &&
      url.pathname === `/v1/payment_intents/${row.paymentIntentId}`
    ) {
      return stripeResponse({
        id: row.paymentIntentId,
        livemode: false,
        status: "succeeded",
        amount: row.amountCents,
        currency: "aud",
        latest_charge: row.chargeId,
        metadata: {
          payment_id: row.paymentId,
          resource_type: "order",
          resource_id: row.orderId,
          ...(options.platformParcel ? { settlement_policy: "parcel_completion_v1" } : {}),
        },
      });
    }
    if (
      method === "GET" &&
      url.pathname === `/v1/charges/${row.chargeId}`
    ) {
      return stripeResponse({
        id: row.chargeId,
        livemode: false,
        status: "succeeded",
        paid: true,
        refunded: false,
        amount_refunded: 0,
        amount: row.amountCents,
        currency: "aud",
        payment_intent: row.paymentIntentId,
        balance_transaction: row.balanceTransactionId,
        application_fee_amount: options.platformParcel ? null : row.amountCents - 1851,
        transfer: options.platformParcel && !options.unexpectedDestination ? null : `tr_test_destination_${row.suffix}`,
        transfer_data: options.platformParcel && !options.unexpectedDestination ? null : { destination: row.providerAccountId },
        transfer_group: row.transferGroup,
        metadata: {
          payment_id: row.paymentId,
          resource_type: "order",
          resource_id: row.orderId,
          ...(options.platformParcel ? { settlement_policy: "parcel_completion_v1" } : {}),
        },
      });
    }
    if (
      method === "GET" &&
      url.pathname === `/v1/balance_transactions/${row.balanceTransactionId}`
    ) {
      return stripeResponse({
        id: row.balanceTransactionId,
        source: row.chargeId,
        amount: row.amountCents,
        currency: "aud",
        fee: 47,
      });
    }
    if (
      method === "GET" &&
      url.pathname === `/v1/transfers/tr_test_destination_${row.suffix}`
    ) {
      return stripeResponse({
        id: `tr_test_destination_${row.suffix}`,
        livemode: false,
        amount: row.amountCents,
        currency: "aud",
        destination: row.providerAccountId,
        transfer_group: row.transferGroup,
        reversed: false,
        amount_reversed: 0,
        ...options.providerTransferOverrides,
      });
    }
    if (url.pathname === "/v1/refunds" && method === "GET" && options.refundedCents) {
      return stripeResponse({ data: [{ id: `re_${row.suffix}`, amount: options.refundedCents, currency: "aud", status: "succeeded", payment_intent: row.paymentIntentId }], has_more: false });
    }
    const courierTransfer = transfers.find(transfer => url.pathname === `/v1/transfers/${transfer.id}` || url.pathname === `/v1/transfers/${transfer.id}/reversals`);
    if (courierTransfer && method === "GET") return stripeResponse(courierTransfer);
    if (courierTransfer && method === "POST" && url.pathname.endsWith("/reversals")) {
      const amount = Number(new URLSearchParams(String(init?.body)).get("amount"));
      options.reversals?.push(amount);
      courierTransfer.amount_reversed = Number(courierTransfer.amount_reversed) + amount;
      return stripeResponse({ id: `trr_${row.suffix}`, transfer: courierTransfer.id, amount });
    }
    if (url.pathname === "/v1/transfers" && method === "GET") {
      if (options.beforeTransferList) await options.beforeTransferList();
      assert.equal(url.searchParams.get("transfer_group"), row.transferGroup);
      assert.equal(url.searchParams.get("limit"), "100");
      return stripeResponse({ data: [...transfers], has_more: false });
    }
    if (url.pathname === "/v1/transfers" && method === "POST") {
      const body = new URLSearchParams(String(init?.body));
      const idempotencyKey = new Headers(init?.headers).get("Idempotency-Key");
      posts.push({ body, idempotencyKey });
      const transfer = transferFromRequest(row, init ?? {});
      if (options.idempotencyKeyInUse) {
        return stripeResponse(
          {
            error: {
              code: "idempotency_key_in_use",
              message: "Another request is using this idempotency key.",
            },
          },
          409,
        );
      }
      if (options.balanceInsufficientFirstPost && posts.length === 1) {
        return stripeResponse(
          {
            error: {
              code: "balance_insufficient",
              message: "The platform account has insufficient funds.",
            },
          },
          400,
        );
      }
      if (options.ambiguousPost) {
        transfers.push(transfer);
        throw new TypeError("simulated connection timeout after Stripe accepted transfer");
      }
      transfers.push(transfer);
      return stripeResponse(transfer);
    }
    throw new Error(`Unexpected mocked Stripe request: ${method} ${url.pathname}${url.search}`);
  }) as typeof fetch;
  return { requests, posts, transfers };
}

after(async () => {
  globalThis.fetch = previousFetch;
  if (previousStripeSecret === undefined) delete process.env.STRIPE_SECRET_KEY;
  else process.env.STRIPE_SECRET_KEY = previousStripeSecret;
  if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
  else process.env.NODE_ENV = previousNodeEnv;
  await pool.end();
});

test("versioned platform-funded quote keeps provider, courier, NABYA courier commission, and Stripe fees separate", () => {
  const quote = calculateOrderAccounting(
    1990,
    490,
    14,
    true,
    PLATFORM_COURIER_SETTLEMENT_POLICY,
  );
  const checkout = calculateStripeCheckoutAmounts({
    amountCents: quote.serviceTotalCents,
    commissionCents: quote.commissionCents,
    subtotalCents: quote.subtotalCents,
    deliveryFeeCents: quote.deliveryFeeCents,
    courierCommissionCents: quote.courierCommissionCents,
    serviceKind: "food",
    deliverySettlementPolicy: PLATFORM_COURIER_SETTLEMENT_POLICY,
  });
  assert.equal(quote.commissionCents, 279);
  assert.equal(quote.providerEarningsCents, 1711);
  assert.equal(quote.courierEarningsCents, 392);
  assert.equal(quote.courierCommissionCents, 98);
  assert.equal(quote.courierCommissionLabel, "NABYA courier commission");
  assert.equal(quote.connectedAccountNetCents, 1711);
  assert.equal(checkout.customerTotalCents, 2700);
  assert.equal(checkout.applicationFeeCents, 989);
  assert.equal(checkout.platformDeliveryFeeCents, 490);
  assert.equal(checkout.providerAmountCents, 1711);
});

test("captured A$2.20 customer fee preserves the stored commission and courier entitlement", async () => {
  const row = await fixture({ customerPaymentFeeCents: 220 });
  installStripeMock(row);
  try {
    const result = await processOrderCourierSettlement(row.orderId);
    assert.equal(result.status, "transferred");
    if (result.status === "transferred") assert.equal(result.payout.amountCents, 392);
  } finally {
    globalThis.fetch = previousFetch;
    await cleanup(row);
  }
});

test("paid delivered non-parcel order transfers its stored 80% once; replay is transfer-evidence-only", async () => {
  const row = await fixture();
  const mock = installStripeMock(row);
  try {
    const first = await processOrderCourierSettlement(row.orderId);
    assert.equal(first.status, "transferred");
    if (first.status !== "transferred") return;
    assert.equal(first.payout.amountCents, 392);
    assert.equal(first.payout.recipientType, "courier");
    assert.equal(first.payout.recipientId, row.driverId);
    assert.equal(first.payout.recipientOwnerId, row.driverOwnerId);
    assert.equal(first.payout.status, "succeeded");
    assert.equal(first.payout.settlementStatus, "pending");
    assert.equal(first.payout.stripeDestinationAccountId, row.driverAccountId);
    assert.equal(first.payout.stripeChargeId, row.chargeId);
    assert.equal(first.payout.stripeTransferGroup, row.transferGroup);
    assert.equal(mock.posts.length, 1);
    assert.equal(
      mock.requests.includes(
        `GET /v1/transfers/tr_test_destination_${row.suffix}`,
      ),
      true,
    );

    const [{ body, idempotencyKey }] = mock.posts;
    assert.equal(body.get("amount"), "392");
    assert.equal(body.get("currency"), "aud");
    assert.equal(body.get("destination"), row.driverAccountId);
    assert.equal(body.get("transfer_group"), row.transferGroup);
    assert.equal(
      body.get("metadata[settlement_policy]"),
      PLATFORM_COURIER_SETTLEMENT_POLICY,
    );
    assert.equal(body.get("metadata[order_id]"), row.orderId);
    assert.equal(body.get("metadata[payment_id]"), row.paymentId);
    assert.equal(body.get("metadata[courier_commission_cents]"), "98");
    assert.equal(body.get("metadata[courier_commission_label]"), "NABYA courier commission");
    assert.equal(body.get("source_transaction"), null);
    assert.equal(
      idempotencyKey,
      `nabya-order-courier-${row.orderId}-${PLATFORM_COURIER_SETTLEMENT_POLICY}`,
    );
    assert.equal(
      mock.requests.some((request) => request.includes("/v1/payouts")),
      false,
    );

    const replay = await processOrderCourierSettlement(row.orderId);
    assert.equal(replay.status, "transferred");
    assert.equal(mock.posts.length, 1);
    assert.equal(
      mock.requests.filter((request) =>
        request.startsWith("GET /v1/transfers?"),
      ).length,
      2,
    );
    const [attempt] = await db
      .select()
      .from(marketplacePaymentAttempts)
      .where(eq(marketplacePaymentAttempts.id, row.paymentId));
    assert.equal(attempt.stripeProcessingFeeCents, 47);
    assert.equal(attempt.settlementStatus, "pending");
  } finally {
    globalThis.fetch = previousFetch;
    await cleanup(row);
  }
});

test("historical 80% courier snapshots remain payable without repricing", async () => {
  const row = await fixture({ legacyCourierSplit: true });
  installStripeMock(row);
  try {
    const result = await processOrderCourierSettlement(row.orderId);
    assert.equal(result.status, "transferred");
    if (result.status === "transferred") assert.equal(result.payout.amountCents, 392);
  } finally {
    globalThis.fetch = previousFetch;
    await cleanup(row);
  }
});

test("historical 86% courier snapshots remain payable without repricing", async () => {
  const row = await fixture({ historical86Split: true });
  installStripeMock(row);
  try {
    const result = await processOrderCourierSettlement(row.orderId);
    assert.equal(result.status, "transferred");
    if (result.status === "transferred") assert.equal(result.payout.amountCents, 421);
  } finally {
    globalThis.fetch = previousFetch;
    await cleanup(row);
  }
});

test("invalid or reversed original provider transfers hold without courier transfer", async () => {
  const invalidTransfers = [
    { name: "reversed", overrides: { reversed: true } },
    { name: "partially reversed", overrides: { amount_reversed: 1 } },
  ];
  for (const invalid of invalidTransfers) {
    const row = await fixture();
    const mock = installStripeMock(row, {
      providerTransferOverrides: invalid.overrides,
    });
    try {
      const result = await processOrderCourierSettlement(row.orderId);
      assert.equal(result.status, "held", invalid.name);
      assert.equal(mock.posts.length, 0, invalid.name);
      assert.equal(
        mock.requests.includes(
          `GET /v1/transfers/tr_test_destination_${row.suffix}`,
        ),
        true,
        invalid.name,
      );
      const payouts = await db
        .select()
        .from(marketplacePayouts)
        .where(eq(marketplacePayouts.resourceId, row.orderId));
      assert.equal(payouts.length, 0, invalid.name);
    } finally {
      globalThis.fetch = previousFetch;
      await cleanup(row);
    }
  }
});

test("a courier owner change cannot redirect a frozen payout obligation", async () => {
  const row = await fixture();
  const mock = installStripeMock(row);
  try {
    const initial = await processOrderCourierSettlement(row.orderId);
    assert.equal(initial.status, "transferred");
    if (initial.status !== "transferred") return;
    assert.equal(initial.payout.recipientOwnerId, row.driverOwnerId);

    await db
      .update(marketplaceDriverAccounts)
      .set({ clerkUserId: `${row.driverUserId}-replacement-owner` })
      .where(eq(marketplaceDriverAccounts.driverId, row.driverId));
    const changedOwner = await processOrderCourierSettlement(row.orderId);
    assert.equal(changedOwner.status, "held");
    if (changedOwner.status !== "held") return;
    assert.equal(
      changedOwner.reason,
      "courier_owner_changed_manual_reconciliation",
    );
    const [payout] = await db
      .select()
      .from(marketplacePayouts)
      .where(eq(marketplacePayouts.resourceId, row.orderId));
    assert.equal(payout.recipientOwnerId, row.driverOwnerId);
    assert.equal(payout.status, "reconciliation_required");
    assert.equal(mock.posts.length, 1);
  } finally {
    globalThis.fetch = previousFetch;
    await cleanup(row);
  }
});

test("legacy, parcel, unpaid, undelivered, refunded, disputed, and ineligible courier orders never transfer", async () => {
  const scenarios: Array<{
    name: string;
    options?: Parameters<typeof fixture>[0];
    record?: "refund" | "dispute";
  }> = [
    { name: "legacy null policy", options: { policy: null } },
    { name: "parcel", options: { kind: "parcel" } },
    { name: "unpaid", options: { paymentStatus: "processing" } },
    { name: "not delivered", options: { lifecycle: "in_transit" } },
    { name: "refunded", record: "refund" },
    { name: "disputed", record: "dispute" },
    { name: "unowned courier", options: { courierAccount: "missing" } },
    { name: "unready courier", options: { courierAccount: "unready" } },
    { name: "shared provider/courier owner", options: { sharedOwner: true } },
  ];

  for (const scenario of scenarios) {
    const row = await fixture(scenario.options);
    if (scenario.record === "refund") {
      await db.insert(marketplaceRefunds).values({
        id: `refund-settlement-${row.suffix}`,
        paymentId: row.paymentId,
        resourceType: "order",
        resourceId: row.orderId,
        amountCents: 100,
        reason: "test",
        idempotencyKey: `refund-settlement-${row.suffix}`,
        status: "succeeded",
      });
    }
    if (scenario.record === "dispute") {
      await db.insert(marketplacePaymentDisputes).values({
        id: `dispute-settlement-${row.suffix}`,
        paymentId: row.paymentId,
        resourceType: "order",
        resourceId: row.orderId,
        status: "open",
        reason: "test",
        amountCents: 2590,
      });
    }
    const requests: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      requests.push(`${init?.method ?? "GET"} ${String(input)}`);
      throw new Error(`No Stripe request is allowed for ${scenario.name}`);
    }) as typeof fetch;
    try {
      const result = await processOrderCourierSettlement(row.orderId);
      assert.equal(result.status, "held", scenario.name);
      assert.equal(requests.length, 0, scenario.name);
      const payouts = await db
        .select()
        .from(marketplacePayouts)
        .where(
          and(
            eq(marketplacePayouts.resourceType, "order"),
            eq(marketplacePayouts.resourceId, row.orderId),
          ),
        );
      assert.equal(payouts.length, 0, scenario.name);
    } finally {
      globalThis.fetch = previousFetch;
      await cleanup(row);
    }
  }
});

test("ambiguous transfer timeout retries by GET evidence before another POST", async () => {
  const row = await fixture();
  const mock = installStripeMock(row, { ambiguousPost: true });
  try {
    const first = await processOrderCourierSettlement(row.orderId);
    assert.equal(first.status, "pending");
    assert.equal(mock.posts.length, 1);

    const [payout] = await db
      .select()
      .from(marketplacePayouts)
      .where(eq(marketplacePayouts.resourceId, row.orderId));
    assert.equal(payout.status, "pending");
    assert.equal(payout.failureCode, "transfer_outcome_unknown");
    assert.equal(payout.settlementStatus, "pending");

    const old = new Date(Date.now() - 3 * 60 * 1000);
    await db
      .update(marketplacePayouts)
      .set({ nextRetryAt: old, lastAttemptAt: old })
      .where(eq(marketplacePayouts.id, payout.id));
    const retry = await processOrderCourierSettlement(row.orderId);
    assert.equal(retry.status, "transferred");
    assert.equal(mock.posts.length, 1);
    assert.equal(
      mock.requests.filter((request) =>
        request.startsWith("GET /v1/transfers?"),
      ).length,
      2,
    );
    const [reconciled] = await db
      .select()
      .from(marketplacePayouts)
      .where(eq(marketplacePayouts.id, payout.id));
    assert.equal(reconciled.status, "succeeded");
    assert.ok(reconciled.stripeTransferId);
    assert.equal(reconciled.settlementStatus, "pending");
  } finally {
    globalThis.fetch = previousFetch;
    await cleanup(row);
  }
});

test("partial reversal and missing amount_reversed transfer evidence are held", async () => {
  const cases = [
    {
      name: "partial reversal",
      corrupt(transfer: Record<string, unknown>) {
        transfer.amount_reversed = 1;
      },
    },
    {
      name: "missing amount_reversed",
      corrupt(transfer: Record<string, unknown>) {
        delete transfer.amount_reversed;
      },
    },
  ];
  for (const reversalCase of cases) {
    const row = await fixture();
    const mock = installStripeMock(row);
    try {
      const initial = await processOrderCourierSettlement(row.orderId);
      assert.equal(initial.status, "transferred", reversalCase.name);
      if (initial.status !== "transferred") continue;
      assert.equal(mock.transfers.length, 1);
      reversalCase.corrupt(mock.transfers[0]);

      const reconciliation = await processOrderCourierSettlement(row.orderId);
      assert.equal(reconciliation.status, "held", reversalCase.name);
      if (reconciliation.status !== "held") continue;
      assert.equal(
        reconciliation.reason,
        "order_courier_transfer_mismatch",
        reversalCase.name,
      );
      const [payout] = await db
        .select()
        .from(marketplacePayouts)
        .where(eq(marketplacePayouts.resourceId, row.orderId));
      assert.equal(payout.status, "reconciliation_required", reversalCase.name);
      assert.equal(payout.failureCode, "order_courier_transfer_mismatch");
      assert.equal(payout.settlementStatus, "pending");
      assert.equal(mock.posts.length, 1);
    } finally {
      globalThis.fetch = previousFetch;
      await cleanup(row);
    }
  }
});

test("idempotency_key_in_use remains ambiguous and retries only after GET reconciliation", async () => {
  const row = await fixture();
  const mock = installStripeMock(row, { idempotencyKeyInUse: true });
  try {
    const first = await processOrderCourierSettlement(row.orderId);
    assert.equal(first.status, "pending");
    assert.equal(mock.posts.length, 1);
    const [payout] = await db
      .select()
      .from(marketplacePayouts)
      .where(eq(marketplacePayouts.resourceId, row.orderId));
    assert.equal(payout.status, "pending");
    assert.equal(
      payout.failureCode,
      "transfer_outcome_unknown:idempotency_key_in_use",
    );
    assert.equal(payout.settlementStatus, "pending");

    const immediateRetry = await processOrderCourierSettlement(row.orderId);
    assert.equal(immediateRetry.status, "pending");
    assert.equal(mock.posts.length, 1);
    assert.equal(
      mock.requests.filter((request) =>
        request.startsWith("GET /v1/transfers?"),
      ).length,
      1,
    );

    const old = new Date(Date.now() - 3 * 60 * 1000);
    await db
      .update(marketplacePayouts)
      .set({ nextRetryAt: old, lastAttemptAt: old })
      .where(eq(marketplacePayouts.id, payout.id));
    const dueRetry = await processOrderCourierSettlement(row.orderId);
    assert.equal(dueRetry.status, "pending");
    assert.equal(mock.posts.length, 2);
    assert.equal(
      mock.requests.filter((request) =>
        request.startsWith("GET /v1/transfers?"),
      ).length,
      2,
    );
    assert.equal(mock.posts[0].idempotencyKey, payout.idempotencyKey);
    assert.equal(mock.posts[1].idempotencyKey, payout.idempotencyKey);
    const [stillPending] = await db
      .select()
      .from(marketplacePayouts)
      .where(eq(marketplacePayouts.id, payout.id));
    assert.equal(stillPending.status, "pending");
    assert.equal(
      stillPending.failureCode,
      "transfer_outcome_unknown:idempotency_key_in_use",
    );
    assert.notEqual(stillPending.status, "failed");
    assert.notEqual(stillPending.status, "reconciliation_required");
  } finally {
    globalThis.fetch = previousFetch;
    await cleanup(row);
  }
});

test("balance insufficiency rotates the durable transfer-attempt key only after an empty GET", async () => {
  const row = await fixture();
  const mock = installStripeMock(row, { balanceInsufficientFirstPost: true });
  try {
    const first = await processOrderCourierSettlement(row.orderId);
    assert.equal(first.status, "pending");
    assert.equal(mock.posts.length, 1);
    const [afterInsufficientBalance] = await db
      .select()
      .from(marketplacePayouts)
      .where(eq(marketplacePayouts.resourceId, row.orderId));
    assert.equal(afterInsufficientBalance.status, "pending");
    assert.equal(
      afterInsufficientBalance.failureCode,
      "insufficient_platform_balance",
    );
    const firstAttemptKey = afterInsufficientBalance.stripeTransferAttemptKey;
    assert.equal(firstAttemptKey, afterInsufficientBalance.idempotencyKey);
    assert.equal(mock.transfers.length, 0);

    const old = new Date(Date.now() - 3 * 60 * 1000);
    await db
      .update(marketplacePayouts)
      .set({ nextRetryAt: old, lastAttemptAt: old })
      .where(eq(marketplacePayouts.id, afterInsufficientBalance.id));
    const retry = await processOrderCourierSettlement(row.orderId);
    assert.equal(retry.status, "transferred");
    assert.equal(mock.posts.length, 2);
    assert.equal(
      mock.requests.filter((request) =>
        request.startsWith("GET /v1/transfers?"),
      ).length,
      2,
    );
    const rotatedAttemptKey = mock.posts[1].idempotencyKey;
    assert.ok(rotatedAttemptKey);
    assert.notEqual(rotatedAttemptKey, firstAttemptKey);
    const [succeeded] = await db
      .select()
      .from(marketplacePayouts)
      .where(eq(marketplacePayouts.id, afterInsufficientBalance.id));
    assert.equal(succeeded.status, "succeeded");
    assert.equal(succeeded.idempotencyKey, afterInsufficientBalance.idempotencyKey);
    assert.equal(succeeded.stripeTransferAttemptKey, rotatedAttemptKey);

    const replay = await processOrderCourierSettlement(row.orderId);
    assert.equal(replay.status, "transferred");
    assert.equal(mock.posts.length, 2);
    assert.equal(
      mock.requests.filter((request) =>
        request.startsWith("GET /v1/transfers?"),
      ).length,
      3,
    );
  } finally {
    globalThis.fetch = previousFetch;
    await cleanup(row);
  }
});

test("a null existing transfer-attempt key is held for manual reconciliation", async () => {
  const row = await fixture();
  const mock = installStripeMock(row);
  try {
    const initial = await processOrderCourierSettlement(row.orderId);
    assert.equal(initial.status, "transferred");
    if (initial.status !== "transferred") return;
    assert.equal(mock.posts.length, 1);
    await db
      .update(marketplacePayouts)
      .set({ stripeTransferAttemptKey: null })
      .where(eq(marketplacePayouts.id, initial.payout.id));

    const replay = await processOrderCourierSettlement(row.orderId);
    assert.equal(replay.status, "held");
    if (replay.status !== "held") return;
    assert.equal(
      replay.reason,
      "stripe_transfer_attempt_key_missing_manual_reconciliation",
    );
    const [heldPayout] = await db
      .select()
      .from(marketplacePayouts)
      .where(eq(marketplacePayouts.id, initial.payout.id));
    assert.equal(heldPayout.status, "reconciliation_required");
    assert.equal(heldPayout.stripeTransferAttemptKey, null);
    assert.equal(mock.posts.length, 1);
  } finally {
    globalThis.fetch = previousFetch;
    await cleanup(row);
  }
});

test("due settlement scan rotates through batches so later eligible orders are reached", async () => {
  const suffix = randomUUID();
  const driverId = `driver-due-scan-${suffix}`;
  const orderIds = Array.from(
    { length: 101 },
    (_, index) => `NBY-DUE-SCAN-${suffix}-${String(index).padStart(3, "0")}`,
  );
  await db.insert(marketplaceDriverProfiles).values({
    driverId,
    name: "Due scan test courier",
    serviceArea: "Sydney",
    contactEmail: `${suffix}@due-scan.test`,
    contactPhone: "+61000000000",
    vehicle: "bicycle",
    registration: "SCAN",
    services: ["food"],
    available: false,
    status: "active",
  });
  await db.insert(marketplaceOrders).values(
    orderIds.map((orderId, index) => ({
      id: orderId,
      kind: "food",
      customerId: `customer-due-scan-${suffix}-${index}`,
      providerId: `provider-due-scan-${suffix}-${index}`,
      providerName: "Due scan test provider",
      items: { items: [] },
      address: "Sydney NSW",
      subtotal: "19.90",
      deliveryFee: "4.90",
      total: "24.80",
      commission: "1.39",
      providerEarnings: "18.51",
      driverEarnings: "3.92",
      deliverySettlementPolicy: PLATFORM_COURIER_SETTLEMENT_POLICY,
      status: "delivered",
      driverId,
      paymentStatus: "paid",
      paymentId: `missing-due-scan-payment-${suffix}-${index}`,
    })),
  );

  const RealDate = globalThis.Date;
  let fakeNow = Math.floor(RealDate.now() / 60_000) * 60_000;
  class FixedDate extends RealDate {
    constructor(value?: string | number) {
      super(value ?? fakeNow);
    }
    static now() {
      return fakeNow;
    }
  }
  globalThis.Date = FixedDate as DateConstructor;
  const requests: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    requests.push(`${init?.method ?? "GET"} ${String(input)}`);
    throw new Error("Due scan fixtures have no payment attempts or Stripe requests");
  }) as typeof fetch;
  try {
    const firstBatch = await runDueOrderCourierSettlements();
    fakeNow += 60_000;
    const secondBatch = await runDueOrderCourierSettlements();
    const reached = new Set(
      [...firstBatch, ...secondBatch].flatMap((result) =>
        result.status === "held" ? [result.orderId] : [],
      ),
    );
    assert.equal(firstBatch.length + secondBatch.length, 101);
    assert.deepEqual([...reached].sort(), [...orderIds].sort());
    assert.equal(requests.length, 0);
  } finally {
    globalThis.Date = RealDate;
    globalThis.fetch = previousFetch;
    await db.delete(marketplaceOrders).where(
      eq(marketplaceOrders.driverId, driverId),
    );
    await db.delete(marketplaceDriverProfiles).where(
      eq(marketplaceDriverProfiles.driverId, driverId),
    );
  }
});

test("unknown transfer outcome beyond Stripe's idempotency window is held, not reposted", async () => {
  const row = await fixture();
  const mock = installStripeMock(row, { ambiguousPost: true });
  try {
    const first = await processOrderCourierSettlement(row.orderId);
    assert.equal(first.status, "pending");
    assert.equal(mock.posts.length, 1);
    mock.transfers.length = 0;

    const [payout] = await db
      .select()
      .from(marketplacePayouts)
      .where(eq(marketplacePayouts.resourceId, row.orderId));
    const old = new Date(Date.now() - 25 * 60 * 60 * 1000);
    await db
      .update(marketplacePayouts)
      .set({ firstAttemptAt: old, nextRetryAt: old, lastAttemptAt: old })
      .where(eq(marketplacePayouts.id, payout.id));

    const retry = await processOrderCourierSettlement(row.orderId);
    assert.equal(retry.status, "held");
    assert.equal(mock.posts.length, 1);
    const [heldPayout] = await db
      .select()
      .from(marketplacePayouts)
      .where(eq(marketplacePayouts.id, payout.id));
    assert.equal(heldPayout.status, "reconciliation_required");
    assert.equal(heldPayout.failureCode, "transfer_outcome_unknown_after_idempotency_window");
  } finally {
    globalThis.fetch = previousFetch;
    await cleanup(row);
  }
});

async function heldParcelFixture(state?: string) {
  const row = await fixture({ kind: "parcel", policy: "parcel_completion_v1", customerPaymentFeeCents: 220 });
  row.courierEarningsCents = 1984;
  await db.update(marketplaceOrders).set({ subtotal: "24.80", deliveryFee: "0", commission: "0", providerEarnings: "0", driverEarnings: "19.84",
    items: { items: [], metadata: { courierCommissionCents: 496 } } }).where(eq(marketplaceOrders.id, row.orderId));
  await db.update(marketplacePaymentAttempts).set({ stripeDestinationAccountId: null }).where(eq(marketplacePaymentAttempts.id, row.paymentId));
  if (state) await db.insert(marketplaceCompletionConfirmations).values({ id: `completion-${row.suffix}`, resourceType: "order", resourceId: row.orderId,
    serviceType: "parcel", customerId: row.customerId, state, completedAt: new Date(), dueAt: new Date(Date.now() + 86400000) });
  return row;
}
for (const state of [undefined, "awaiting_confirmation", "needs_review", "disputed"]) test(`completion-held Parcel stays unpaid to courier in ${state ?? "missing confirmation"} state`, async () => {
  const row = await heldParcelFixture(state), mock = installStripeMock(row, { platformParcel: true });
  try {
    assert.equal((await processOrderCourierSettlement(row.orderId)).status, "held");
    assert.equal(mock.posts.length, 0);
    assert.equal((await db.select().from(marketplacePayouts).where(eq(marketplacePayouts.resourceId, row.orderId))).length, 0);
  } finally { globalThis.fetch = previousFetch; await cleanup(row); }
});
for (const state of ["confirmed", "released"]) test(`completion-held Parcel transfers its transport entitlement once after ${state}`, async () => {
  const row = await heldParcelFixture(state), mock = installStripeMock(row, { platformParcel: true });
  try {
    // There is no merchant destination in this transport-only supply.
    await db.delete(marketplaceProviderAccounts).where(eq(marketplaceProviderAccounts.providerId, row.providerId));
    const result = await processOrderCourierSettlement(row.orderId);
    assert.equal(result.status, "transferred");
    if (result.status === "transferred") {
      assert.equal(result.payout.policyVersion, "parcel_completion_v1");
      assert.equal(result.payout.amountCents, 1984);
      assert.equal(result.payout.stripeDestinationAccountId, row.driverAccountId);
    }
    assert.equal((await processOrderCourierSettlement(row.orderId)).status, "transferred");
    assert.equal(mock.posts.length, 1);
    assert.equal(mock.posts[0].body.get("source_transaction"), row.chargeId);
  } finally { globalThis.fetch = previousFetch; await cleanup(row); }
});
test("completion-held Parcel rejects an unexpected capture-time destination transfer", async () => {
  const row = await heldParcelFixture("confirmed"), mock = installStripeMock(row, { platformParcel: true, unexpectedDestination: true });
  try {
    assert.equal((await processOrderCourierSettlement(row.orderId)).status, "held");
    assert.equal(mock.posts.length, 0);
  } finally { globalThis.fetch = previousFetch; await cleanup(row); }
});
test("a completion dispute arriving during transfer reconciliation prevents the Parcel POST", async () => {
  const row = await heldParcelFixture("confirmed");
  const mock = installStripeMock(row, { platformParcel: true, beforeTransferList: async () => {
    await db.update(marketplaceCompletionConfirmations).set({ state: "disputed" }).where(eq(marketplaceCompletionConfirmations.resourceId, row.orderId));
  } });
  try {
    await processOrderCourierSettlement(row.orderId);
    assert.equal(mock.posts.length, 0);
  } finally { globalThis.fetch = previousFetch; await cleanup(row); }
});
test("the due-settlement scanner includes confirmed completion-held Parcels", async () => {
  const row = await heldParcelFixture("confirmed"), mock = installStripeMock(row, { platformParcel: true });
  try {
    const results = await runDueOrderCourierSettlements();
    assert.ok(results.some(result => result.status === "transferred" && result.payout.resourceId === row.orderId));
    assert.equal(mock.posts.length, 1);
  } finally { globalThis.fetch = previousFetch; await cleanup(row); }
});
test("a full held-Parcel refund reconciles the completed courier transfer reversal once", async () => {
  const row = await heldParcelFixture("confirmed");
  const options = { platformParcel: true, refundedCents: 0, reversals: [] as number[] };
  const mock = installStripeMock(row, options);
  try {
    assert.equal((await processOrderCourierSettlement(row.orderId)).status, "transferred");
    options.refundedCents = row.amountCents;
    assert.equal((await reconcileOrderStripeRefunds(row.paymentId)).status, "refunded");
    await reconcileOrderStripeRefunds(row.paymentId);
    const [payout] = await db.select().from(marketplacePayouts).where(eq(marketplacePayouts.resourceId, row.orderId));
    assert.equal(payout.status, "reversed");
    assert.deepEqual(options.reversals, [1984]);
    assert.equal(mock.posts.length, 1);
  } finally { globalThis.fetch = previousFetch; await cleanup(row); }
});
test("an ambiguous held-Parcel transfer is recovered from evidence without a second POST", async () => {
  const row = await heldParcelFixture("confirmed"), mock = installStripeMock(row, { platformParcel: true, ambiguousPost: true });
  try {
    assert.equal((await processOrderCourierSettlement(row.orderId)).status, "pending");
    await db.update(marketplacePayouts).set({ lastAttemptAt: new Date(0), nextRetryAt: new Date(0) }).where(eq(marketplacePayouts.resourceId, row.orderId));
    assert.equal((await processOrderCourierSettlement(row.orderId)).status, "transferred");
    assert.equal(mock.posts.length, 1);
  } finally { globalThis.fetch = previousFetch; await cleanup(row); }
});
