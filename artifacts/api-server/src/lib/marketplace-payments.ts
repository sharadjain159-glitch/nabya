import { createHash, randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import {
  commissionInCents, quotedCustomerFee, CUSTOMER_PLATFORM_FEE_CENTS,
  COURIER_COMMISSION_PERCENT, type PricingSnapshot,
} from "./pricing-policy";
import {
  db,
  marketplaceOrders,
  marketplacePaymentAttempts,
  marketplacePaymentEvents,
  marketplacePaymentDisputes,
  marketplacePaymentRetries,
  marketplacePaymentRepairs,
  marketplacePayoutRecipients,
  marketplacePayouts,
  marketplacePaymentReconciliations,
  marketplaceRefunds,
  marketplaceRides,
} from "@workspace/db";

export const PAYMENT_STATUSES = [
  "not_started",
  "processing",
  "paid",
  "failed",
  "partially_refunded",
  "refunded",
  "disputed",
] as const;

export type PaymentStatus = (typeof PAYMENT_STATUSES)[number];
export type PaymentResourceType = "order" | "ride";
export const PLATFORM_COURIER_SETTLEMENT_POLICY = "platform_courier_v1";
// Prospective transport-only Parcel supply. Historical destination charges stay unchanged.
export const PARCEL_COMPLETION_SETTLEMENT_POLICY = "parcel_completion_v1";
export type PaymentResource = {
  type: PaymentResourceType;
  id: string;
  serviceKind?: string;
  customerId: string;
  amountCents: number;
  commissionCents: number;
  subtotalCents?: number;
  deliveryFeeCents?: number;
  courierCommissionCents?: number;
  deliverySettlementPolicy?: string | null;
  paymentStatus: string;
  paymentId: string | null;
  lifecycleStatus: string;
  providerId?: string;
  providerEarningsCents?: number;
  driverEarningsCents: number;
  assignedDriverId?: string;
  pricingSnapshot?: PricingSnapshot | null;
};

export const STRIPE_CUSTOMER_PLATFORM_FEE_CENTS = CUSTOMER_PLATFORM_FEE_CENTS;
export const NABYA_COURIER_COMMISSION_RATE_PERCENT = COURIER_COMMISSION_PERCENT;
export const NABYA_COURIER_COMMISSION_LABEL = "NABYA courier commission";

/**
 * The order's stored amounts are an immutable quote for that order, not a
 * reconstruction using today's commission setting. Delivery is excluded from
 * the provider commission base. NABYA courier commission is separately retained;
 * integer-cent rounding keeps the delivery split balanced.
 */
export function calculateOrderAccounting(
  subtotalCents: number,
  deliveryFeeCents: number,
  commissionRatePercent: number,
  hasCourier: boolean,
  settlementPolicy: string | null = null,
) {
  if (
    !Number.isSafeInteger(subtotalCents) ||
    !Number.isSafeInteger(deliveryFeeCents) ||
    subtotalCents < 0 ||
    deliveryFeeCents < 0 ||
    !Number.isFinite(commissionRatePercent) ||
    commissionRatePercent < 0 ||
    commissionRatePercent > 100 ||
    (settlementPolicy !== null &&
      settlementPolicy !== PLATFORM_COURIER_SETTLEMENT_POLICY &&
      settlementPolicy !== PARCEL_COMPLETION_SETTLEMENT_POLICY) ||
    (settlementPolicy !== null && !hasCourier)
  ) {
    throw new Error(
      "Order accounting inputs must be valid nonnegative cents and a percentage",
    );
  }
  if (settlementPolicy === PARCEL_COMPLETION_SETTLEMENT_POLICY) {
    const transportCents = subtotalCents + deliveryFeeCents;
    if (!Number.isSafeInteger(transportCents) || transportCents <= 0) throw new Error("A positive safe Parcel transport quote is required");
    // Version 1 fixes its retained share at 20%; the courier receives the cent remainder.
    const courierCommissionCents = commissionInCents(transportCents, 20);
    return {
      subtotalCents, deliveryFeeCents, serviceTotalCents: transportCents,
      commissionCents: 0, providerEarningsCents: 0,
      courierEarningsCents: transportCents - courierCommissionCents,
      courierCommissionCents, courierCommissionLabel: NABYA_COURIER_COMMISSION_LABEL,
      connectedAccountNetCents: 0,
    };
  }
  const commissionCents = commissionInCents(subtotalCents, commissionRatePercent);
  const courierCommissionCents = hasCourier
    ? commissionInCents(deliveryFeeCents, NABYA_COURIER_COMMISSION_RATE_PERCENT)
    : 0;
  const courierEarningsCents = hasCourier
    ? deliveryFeeCents - courierCommissionCents
    : 0;
  const providerEarningsCents = subtotalCents - commissionCents;
  const serviceTotalCents = subtotalCents + deliveryFeeCents;
  return {
    subtotalCents,
    deliveryFeeCents,
    serviceTotalCents,
    commissionCents,
    providerEarningsCents,
    courierEarningsCents,
    courierCommissionCents,
    courierCommissionLabel: NABYA_COURIER_COMMISSION_LABEL,
    // This is the connected account's NET after the application fee, not
    // the gross Stripe transfer or a bank payout. New platform-funded
    // deliveries leave their full delivery fee with NABYA for courier
    // settlement; direct destinations retain only NABYA courier commission.
    connectedAccountNetCents:
      settlementPolicy === PLATFORM_COURIER_SETTLEMENT_POLICY
        ? providerEarningsCents
        : serviceTotalCents - commissionCents - courierCommissionCents,
  };
}

export function calculateStripeCheckoutAmounts(
  resource: Pick<PaymentResource, "amountCents" | "commissionCents"> &
    Partial<
      Pick<
        PaymentResource,
        | "serviceKind"
        | "subtotalCents"
        | "deliveryFeeCents"
        | "courierCommissionCents"
        | "deliverySettlementPolicy"
        | "pricingSnapshot"
      >
    >,
  frozenCustomerFeeCents?: number,
) {
  const policy = resource.deliverySettlementPolicy ?? null;
  if (policy === PARCEL_COMPLETION_SETTLEMENT_POLICY) {
    const customerFeeCents = frozenCustomerFeeCents ?? quotedCustomerFee(resource.pricingSnapshot);
    if (resource.serviceKind !== "parcel" || !Number.isSafeInteger(resource.amountCents) || resource.amountCents <= 0 ||
        resource.commissionCents !== 0 || !Number.isSafeInteger(resource.subtotalCents) ||
        !Number.isSafeInteger(resource.deliveryFeeCents) || (resource.subtotalCents ?? -1) < 0 ||
        (resource.deliveryFeeCents ?? -1) < 0 || resource.subtotalCents! + resource.deliveryFeeCents! !== resource.amountCents ||
        resource.courierCommissionCents !== commissionInCents(resource.amountCents, 20) ||
        !Number.isSafeInteger(customerFeeCents) || customerFeeCents < 0 ||
        !Number.isSafeInteger(resource.amountCents + customerFeeCents)) throw new Error("Invalid completion-held Parcel quote");
    return {
      serviceAmountCents: resource.amountCents, commissionCents: 0,
      customerPaymentFeeCents: customerFeeCents, customerTotalCents: resource.amountCents + customerFeeCents,
      applicationFeeCents: 0, platformDeliveryFeeCents: resource.amountCents,
      courierCommissionCents: resource.courierCommissionCents, providerAmountCents: 0,
    };
  }
  if (policy !== null && policy !== PLATFORM_COURIER_SETTLEMENT_POLICY) {
    throw new Error("Unknown delivery settlement policy");
  }
  const platformDeliveryFeeCents =
    policy === PLATFORM_COURIER_SETTLEMENT_POLICY
      ? resource.deliveryFeeCents
      : 0;
  // Absent on historical snapshots: retain their original charge allocation.
  const courierCommissionCents = resource.courierCommissionCents ?? 0;
  if (
    !Number.isInteger(resource.amountCents) ||
    !Number.isInteger(resource.commissionCents) ||
    resource.amountCents <= 0 ||
    resource.commissionCents < 0 ||
    resource.commissionCents > resource.amountCents ||
    !Number.isSafeInteger(courierCommissionCents) ||
    courierCommissionCents < 0 ||
    resource.commissionCents + courierCommissionCents > resource.amountCents ||
    (resource.courierCommissionCents !== undefined &&
      (!Number.isSafeInteger(resource.deliveryFeeCents) ||
        courierCommissionCents > (resource.deliveryFeeCents ?? -1))) ||
    (policy === PLATFORM_COURIER_SETTLEMENT_POLICY &&
      (resource.serviceKind === "parcel" ||
        resource.serviceKind === "trades" ||
        !Number.isSafeInteger(resource.subtotalCents) ||
        !Number.isSafeInteger(platformDeliveryFeeCents) ||
        (platformDeliveryFeeCents ?? -1) < 0 ||
        (resource.subtotalCents ?? -1) < 0 ||
        (resource.subtotalCents ?? 0) + (platformDeliveryFeeCents ?? 0) !==
          resource.amountCents ||
        resource.commissionCents > (resource.subtotalCents ?? -1)))
  ) {
    throw new Error("Stripe Checkout amounts must be valid integer cents");
  }
  const heldDeliveryCents = platformDeliveryFeeCents ?? 0;
  const customerFeeCents = frozenCustomerFeeCents ?? quotedCustomerFee(resource.pricingSnapshot);
  if (!Number.isSafeInteger(customerFeeCents) || customerFeeCents < 0) {
    throw new Error("Quoted customer fee must be non-negative integer cents");
  }
  const deliveryAllocationCents =
    policy === PLATFORM_COURIER_SETTLEMENT_POLICY
      ? heldDeliveryCents
      : courierCommissionCents;
  return {
    serviceAmountCents: resource.amountCents,
    commissionCents: resource.commissionCents,
    customerPaymentFeeCents: customerFeeCents,
    customerTotalCents:
      resource.amountCents + customerFeeCents,
    applicationFeeCents:
      resource.commissionCents +
      customerFeeCents +
      deliveryAllocationCents,
    platformDeliveryFeeCents: heldDeliveryCents,
    courierCommissionCents,
    // NET connected-account credit after Stripe's application fee; the gross
    // destination transfer is customerTotalCents. Parcels route to a courier.
    // Neither amount is provider earnings or a confirmed bank payout.
    providerAmountCents:
      resource.amountCents - resource.commissionCents - deliveryAllocationCents,
  };
}

export type FakeCheckoutOutcome = "success" | "failure" | "processing";
export type FakeStageOutcome = "success" | "failure";
export type FakePaymentEventType =
  | "payment_authorized"
  | "payment_captured"
  | "payment_settled"
  | "payment_succeeded"
  | "payment_failed"
  | "payment_processing"
  | "payment_disputed";

function cents(value: string | number) {
  return Math.round(Number(value) * 100);
}

function dollars(value: number) {
  return Math.round(value * 100) / 100;
}

export function calculateTaxScaffold(amountCents: number, taxRateBps: number) {
  if (!Number.isInteger(amountCents) || amountCents < 0) {
    throw new Error("Tax basis must be a non-negative integer amount");
  }
  if (!Number.isInteger(taxRateBps) || taxRateBps < 0 || taxRateBps > 10000) {
    throw new Error("Tax rate must be between 0 and 10000 basis points");
  }
  return Math.round((amountCents * taxRateBps) / 10000);
}

export function fakeWebhookSignature(
  paymentId: string,
  eventId: string,
  eventType: FakePaymentEventType,
  sequence = 0,
) {
  return createHash("sha256")
    .update(
      `NABYA_TEST_WEBHOOK|${paymentId}|${eventId}|${eventType}|${sequence}`,
    )
    .digest("hex");
}

function isUniqueViolation(error: unknown) {
  return (
    error &&
    typeof error === "object" &&
    "code" in error &&
    (error as { code?: string }).code === "23505"
  );
}

export function paymentTestModeEnabled() {
  return process.env.NODE_ENV === "test";
}

export async function findPaymentResource(
  type: PaymentResourceType,
  id: string,
): Promise<PaymentResource | undefined> {
  if (type === "order") {
    const [row] = await db
      .select()
      .from(marketplaceOrders)
      .where(eq(marketplaceOrders.id, id));
    if (!row) return undefined;
    return {
      type,
      id: row.id,
      serviceKind: row.kind,
      customerId: row.customerId,
      amountCents: cents(row.total),
      commissionCents: cents(row.commission),
      subtotalCents: cents(row.subtotal),
      deliveryFeeCents: cents(row.deliveryFee),
      courierCommissionCents: (row.items as {
        metadata?: { courierCommissionCents?: number };
      })?.metadata?.courierCommissionCents,
      deliverySettlementPolicy: row.deliverySettlementPolicy,
      pricingSnapshot: row.pricingSnapshot,
      paymentStatus: row.paymentStatus,
      paymentId: row.paymentId,
      lifecycleStatus: row.status,
      providerId: row.providerId,
      providerEarningsCents: cents(row.providerEarnings),
      driverEarningsCents: cents(row.driverEarnings),
      assignedDriverId:
        row.driverId ?? (row.driver as { id?: string } | null)?.id,
    };
  }

  const [row] = await db
    .select()
    .from(marketplaceRides)
    .where(eq(marketplaceRides.id, id));
  if (!row) return undefined;
  return {
    type,
    id: row.id,
    customerId: row.customerId,
    amountCents: cents(row.fare),
    pricingSnapshot: row.pricingSnapshot,
    commissionCents: cents(row.commission),
    paymentStatus: row.paymentStatus,
    paymentId: row.paymentId,
    lifecycleStatus: row.status,
    driverEarningsCents: cents(row.driverEarnings),
    assignedDriverId:
      row.driverId ?? (row.driver as { id?: string } | null)?.id,
  };
}

async function setResourcePaymentState(
  resource: PaymentResource,
  status: PaymentStatus,
  paymentId: string | null,
) {
  if (resource.type === "order") {
    await db
      .update(marketplaceOrders)
      .set({ paymentStatus: status, paymentId })
      .where(eq(marketplaceOrders.id, resource.id));
    if (status === "paid" && resource.lifecycleStatus === "awaiting_payment") {
      await db
        .update(marketplaceOrders)
        .set({ status: "pending" })
        .where(
          and(
            eq(marketplaceOrders.id, resource.id),
            eq(marketplaceOrders.status, "awaiting_payment"),
          ),
        );
    }
    return;
  }
  await db
    .update(marketplaceRides)
    .set({ paymentStatus: status, paymentId })
    .where(eq(marketplaceRides.id, resource.id));
  if (status === "paid" && resource.lifecycleStatus === "awaiting_payment") {
    await db
      .update(marketplaceRides)
      .set({ status: "Searching for Driver" })
      .where(
        and(
          eq(marketplaceRides.id, resource.id),
          eq(marketplaceRides.status, "awaiting_payment"),
        ),
      );
  }
}

function paymentResponse(
  attempt: typeof marketplacePaymentAttempts.$inferSelect,
) {
  return {
    id: attempt.id,
    resourceType: attempt.resourceType,
    resourceId: attempt.resourceId,
    amountCents: attempt.amountCents,
    currency: attempt.currency,
    status: attempt.status,
    failureCode: attempt.failureCode,
    providerReference: attempt.providerReference,
    idempotencyKey: attempt.idempotencyKey,
    authorizationStatus: attempt.authorizationStatus,
    captureStatus: attempt.captureStatus,
    settlementStatus: attempt.settlementStatus,
    retryCount: attempt.retryCount,
    nextRetryAt: attempt.nextRetryAt,
    taxRateBps: attempt.taxRateBps,
    taxCents: attempt.taxCents,
  };
}

type FakeCheckoutInput = {
  resource: PaymentResource;
  customerId: string;
  idempotencyKey: string;
  outcome: FakeCheckoutOutcome;
  authorizationOutcome?: FakeStageOutcome;
  captureOutcome?: FakeStageOutcome;
  settlementOutcome?: FakeStageOutcome;
};

const fakeCheckoutLocks = new Map<string, Promise<void>>();

export async function createFakeCheckout(input: FakeCheckoutInput) {
  const lockKey = `${input.resource.type}:${input.resource.id}`;
  const previous = fakeCheckoutLocks.get(lockKey) ?? Promise.resolve();
  let release = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const queued = previous.then(() => gate);
  fakeCheckoutLocks.set(lockKey, queued);
  await previous;
  try {
    return await createFakeCheckoutUnlocked(input);
  } finally {
    release();
    if (fakeCheckoutLocks.get(lockKey) === queued) {
      fakeCheckoutLocks.delete(lockKey);
    }
  }
}

async function createFakeCheckoutUnlocked(input: FakeCheckoutInput) {
  const resource = await findPaymentResource(
    input.resource.type,
    input.resource.id,
  );
  if (!resource || resource.customerId !== input.customerId) {
    throw new Error("Payment resource not found");
  }
  const [existing] = await db
    .select()
    .from(marketplacePaymentAttempts)
    .where(eq(marketplacePaymentAttempts.idempotencyKey, input.idempotencyKey));
  if (existing) {
    if (
      existing.resourceId !== resource.id ||
      existing.customerId !== input.customerId
    ) {
      throw new Error("Idempotency key belongs to another payment");
    }
    return { attempt: paymentResponse(existing), duplicate: true };
  }

  if (
    ["cancelled", "rejected", "completed", "delivered"].includes(
      resource.lifecycleStatus.trim().toLowerCase(),
    )
  ) {
    throw new Error("This service can no longer be paid");
  }
  if (["paid", "processing"].includes(resource.paymentStatus)) {
    const [racedAttempt] = await db
      .select()
      .from(marketplacePaymentAttempts)
      .where(
        eq(marketplacePaymentAttempts.idempotencyKey, input.idempotencyKey),
      );
    if (
      racedAttempt &&
      racedAttempt.resourceId === resource.id &&
      racedAttempt.customerId === input.customerId
    ) {
      return { attempt: paymentResponse(racedAttempt), duplicate: true };
    }
    throw new Error("This service already has an active payment");
  }
  if (resource.amountCents <= 0) {
    throw new Error("Payment amount must be positive");
  }

  const authorizationOutcome =
    input.authorizationOutcome ??
    (input.outcome === "failure" ? "failure" : "success");
  const captureOutcome = input.captureOutcome ?? "success";
  const settlementOutcome = input.settlementOutcome ?? "success";
  const authorizationStatus =
    authorizationOutcome === "failure" ? "declined" : "authorized";
  const captureStatus =
    authorizationOutcome === "failure"
      ? "not_started"
      : captureOutcome === "failure"
        ? "failed"
        : "captured";
  const settlementStatus =
    authorizationOutcome === "failure" || captureOutcome === "failure"
      ? "not_started"
      : settlementOutcome === "failure"
        ? "failed"
        : input.outcome === "processing"
          ? "pending"
          : "settled";
  const status =
    authorizationOutcome === "failure" ||
    captureOutcome === "failure" ||
    settlementOutcome === "failure"
      ? "failed"
      : input.outcome === "processing"
        ? "processing"
        : "paid";
  const failureCode =
    authorizationOutcome === "failure"
      ? "authorization_declined"
      : captureOutcome === "failure"
        ? "capture_failed"
        : settlementOutcome === "failure"
          ? "settlement_failed"
          : null;
  const attemptValues = {
    id: `FAKE-PI-${randomUUID().slice(0, 12).toUpperCase()}`,
    stripeMode: "test",
    resourceType: resource.type,
    resourceId: resource.id,
    customerId: input.customerId,
    amountCents: resource.amountCents,
    currency: "aud",
    idempotencyKey: input.idempotencyKey,
    status,
    authorizationStatus,
    captureStatus,
    settlementStatus,
    failureCode,
    providerReference: `fake_${randomUUID().replaceAll("-", "")}`,
    settlementReference:
      settlementStatus === "settled"
        ? `fake_settlement_${randomUUID().replaceAll("-", "")}`
        : null,
    taxRateBps: 0,
    taxCents: 0,
  } as const;

  let attempt: typeof marketplacePaymentAttempts.$inferSelect | undefined;
  let duplicate = false;
  try {
    [attempt] = await db
      .insert(marketplacePaymentAttempts)
      .values(attemptValues)
      .returning();
  } catch (error) {
    if (!isUniqueViolation(error)) throw error;
    duplicate = true;
    [attempt] = await db
      .select()
      .from(marketplacePaymentAttempts)
      .where(
        eq(marketplacePaymentAttempts.idempotencyKey, input.idempotencyKey),
      );
  }
  if (!attempt) throw new Error("Could not create payment attempt");

  await setResourcePaymentState(resource, status, attempt.id);
  return { attempt: paymentResponse(attempt), duplicate };
}

export async function deliverFakePaymentEvent(input: {
  paymentId: string;
  eventId: string;
  eventType: FakePaymentEventType;
  signature: string;
  sequence?: number;
}) {
  const [attempt] = await db
    .select()
    .from(marketplacePaymentAttempts)
    .where(eq(marketplacePaymentAttempts.id, input.paymentId));
  if (!attempt) throw new Error("Payment not found");
  const sequence = input.sequence ?? 0;
  if (
    input.signature !==
    fakeWebhookSignature(
      input.paymentId,
      input.eventId,
      input.eventType,
      sequence,
    )
  ) {
    throw new Error("Invalid webhook signature");
  }

  const [alreadyDelivered] = await db
    .select()
    .from(marketplacePaymentEvents)
    .where(eq(marketplacePaymentEvents.eventId, input.eventId));
  if (alreadyDelivered) {
    return { duplicate: true, payment: paymentResponse(attempt) };
  }

  try {
    await db.insert(marketplacePaymentEvents).values({
      id: `FAKE-EVENT-${randomUUID().slice(0, 12).toUpperCase()}`,
      eventId: input.eventId,
      paymentId: input.paymentId,
      eventType: input.eventType,
      sequence,
      signature: input.signature,
      signatureValid: "verified",
    });
  } catch (error) {
    if (!isUniqueViolation(error)) throw error;
    return { duplicate: true, payment: paymentResponse(attempt) };
  }

  const stagePatch =
    input.eventType === "payment_authorized"
      ? {
          authorizationStatus: "authorized",
          failureCode: null,
        }
      : input.eventType === "payment_captured"
        ? {
            authorizationStatus: "authorized",
            captureStatus: "captured",
            failureCode: null,
          }
        : input.eventType === "payment_settled" ||
            input.eventType === "payment_succeeded"
          ? {
              authorizationStatus: "authorized",
              captureStatus: "captured",
              settlementStatus: "settled",
              settlementReference:
                attempt.settlementReference ??
                `fake_settlement_${randomUUID().replaceAll("-", "")}`,
              failureCode: null,
            }
          : input.eventType === "payment_failed"
            ? {
                status: "failed" as const,
                failureCode: "provider_declined",
                settlementStatus: "failed",
              }
            : input.eventType === "payment_disputed"
              ? { status: "disputed" as const }
              : { status: "processing" as const };
  const status: PaymentStatus =
    input.eventType === "payment_failed"
      ? "failed"
      : input.eventType === "payment_disputed"
        ? "disputed"
        : input.eventType === "payment_settled" ||
            input.eventType === "payment_succeeded"
          ? "paid"
          : attempt.status === "paid" || attempt.status === "refunded"
            ? (attempt.status as PaymentStatus)
            : "processing";
  const [updated] = await db
    .update(marketplacePaymentAttempts)
    .set({
      status,
      ...stagePatch,
      updatedAt: new Date(),
    })
    .where(eq(marketplacePaymentAttempts.id, input.paymentId))
    .returning();
  const resource = await findPaymentResource(
    attempt.resourceType as PaymentResourceType,
    attempt.resourceId,
  );
  if (resource && updated) {
    await setResourcePaymentState(resource, status, attempt.id);
  }
  if (input.eventType === "payment_disputed") {
    await db.insert(marketplacePaymentDisputes).values({
      id: `FAKE-DISPUTE-${randomUUID().slice(0, 12).toUpperCase()}`,
      paymentId: input.paymentId,
      resourceType: attempt.resourceType,
      resourceId: attempt.resourceId,
      status: "open",
      reason: "simulated_chargeback",
      amountCents: attempt.amountCents,
    });
  }
  return {
    duplicate: false,
    payment: updated ? paymentResponse(updated) : null,
  };
}

export async function createFakeRefund(input: {
  paymentId: string;
  idempotencyKey: string;
  amountCents?: number;
  reason: string;
}) {
  const [existing] = await db
    .select()
    .from(marketplaceRefunds)
    .where(eq(marketplaceRefunds.idempotencyKey, input.idempotencyKey));
  if (existing) return { refund: existing, duplicate: true };

  const [attempt] = await db
    .select()
    .from(marketplacePaymentAttempts)
    .where(eq(marketplacePaymentAttempts.id, input.paymentId));
  if (!attempt) throw new Error("Payment not found");
  if (!["paid", "partially_refunded", "disputed"].includes(attempt.status)) {
    throw new Error("Only captured or disputed payments can be refunded");
  }

  const [{ refundedCents }] = await db
    .select({
      refundedCents: sql<number>`coalesce(sum(${marketplaceRefunds.amountCents}), 0)`,
    })
    .from(marketplaceRefunds)
    .where(
      and(
        eq(marketplaceRefunds.paymentId, input.paymentId),
        eq(marketplaceRefunds.status, "succeeded"),
      ),
    );
  const remainingCents = attempt.amountCents - Number(refundedCents);
  const amountCents = input.amountCents ?? remainingCents;
  if (
    !Number.isInteger(amountCents) ||
    amountCents <= 0 ||
    amountCents > remainingCents
  ) {
    throw new Error("Refund amount exceeds the captured amount");
  }

  const [refund] = await db
    .insert(marketplaceRefunds)
    .values({
      id: `FAKE-REFUND-${randomUUID().slice(0, 12).toUpperCase()}`,
      paymentId: input.paymentId,
      resourceType: attempt.resourceType,
      resourceId: attempt.resourceId,
      amountCents,
      reason: input.reason,
      idempotencyKey: input.idempotencyKey,
      status: "succeeded",
      providerReference: `fake_refund_${randomUUID().replaceAll("-", "")}`,
    })
    .returning();
  if (!refund) throw new Error("Could not create refund");

  const paymentStatus: PaymentStatus =
    amountCents === remainingCents ? "refunded" : "partially_refunded";
  await db
    .update(marketplacePaymentAttempts)
    .set({ status: paymentStatus, updatedAt: new Date() })
    .where(eq(marketplacePaymentAttempts.id, input.paymentId));
  const resource = await findPaymentResource(
    attempt.resourceType as PaymentResourceType,
    attempt.resourceId,
  );
  if (resource)
    await setResourcePaymentState(resource, paymentStatus, attempt.id);
  return { refund, duplicate: false };
}

async function refundedCentsForPayment(paymentId: string) {
  const [{ refundedCents }] = await db
    .select({
      refundedCents: sql<number>`coalesce(sum(${marketplaceRefunds.amountCents}), 0)`,
    })
    .from(marketplaceRefunds)
    .where(
      and(
        eq(marketplaceRefunds.paymentId, paymentId),
        eq(marketplaceRefunds.status, "succeeded"),
      ),
    );
  return Number(refundedCents);
}

export async function resolveFakeDispute(input: {
  paymentId: string;
  resolution: "won" | "lost";
  idempotencyKey: string;
}) {
  const [existing] = await db
    .select()
    .from(marketplacePaymentRepairs)
    .where(eq(marketplacePaymentRepairs.idempotencyKey, input.idempotencyKey));
  if (existing) return { duplicate: true, repair: existing };

  const [dispute] = await db
    .select()
    .from(marketplacePaymentDisputes)
    .where(
      and(
        eq(marketplacePaymentDisputes.paymentId, input.paymentId),
        eq(marketplacePaymentDisputes.status, "open"),
      ),
    );
  if (!dispute) throw new Error("Open dispute not found");

  let refundId: string | null = null;
  if (input.resolution === "lost") {
    const refund = await createFakeRefund({
      paymentId: input.paymentId,
      idempotencyKey: `${input.idempotencyKey}:refund`,
      reason: "chargeback_lost",
    });
    refundId = refund.refund.id;
  } else {
    const [attempt] = await db
      .select()
      .from(marketplacePaymentAttempts)
      .where(eq(marketplacePaymentAttempts.id, input.paymentId));
    if (attempt) {
      await db
        .update(marketplacePaymentAttempts)
        .set({ status: "paid", updatedAt: new Date() })
        .where(eq(marketplacePaymentAttempts.id, input.paymentId));
      const resource = await findPaymentResource(
        attempt.resourceType as PaymentResourceType,
        attempt.resourceId,
      );
      if (resource) await setResourcePaymentState(resource, "paid", attempt.id);
    }
  }
  await db
    .update(marketplacePaymentDisputes)
    .set({
      status: "resolved",
      resolution: input.resolution,
      resolutionReference: `fake_resolution_${randomUUID().replaceAll("-", "")}`,
      resolvedAt: new Date(),
    })
    .where(eq(marketplacePaymentDisputes.id, dispute.id));
  const [repair] = await db
    .insert(marketplacePaymentRepairs)
    .values({
      id: `FAKE-DISPUTE-RESOLUTION-${randomUUID().slice(0, 12).toUpperCase()}`,
      reconciliationId: "dispute-resolution",
      issueCode: "dispute_resolution",
      resourceType: dispute.resourceType,
      resourceId: dispute.resourceId,
      action: input.resolution,
      status: "succeeded",
      idempotencyKey: input.idempotencyKey,
      details: { refundId },
    })
    .returning();
  return { duplicate: false, dispute, refundId, repair };
}

export async function createFakePaymentRetry(input: {
  paymentId: string;
  idempotencyKey: string;
  outcome: "transient_failure" | "success" | "permanent_failure";
}) {
  const [existing] = await db
    .select()
    .from(marketplacePaymentRetries)
    .where(eq(marketplacePaymentRetries.idempotencyKey, input.idempotencyKey));
  if (existing) return { retry: existing, duplicate: true };
  const [attempt] = await db
    .select()
    .from(marketplacePaymentAttempts)
    .where(eq(marketplacePaymentAttempts.id, input.paymentId));
  if (!attempt) throw new Error("Payment not found");
  if (["paid", "refunded"].includes(attempt.status)) {
    throw new Error("Payment does not need a retry");
  }
  const attemptNumber = attempt.retryCount + 1;
  const backoffSeconds = 2 ** (attemptNumber - 1);
  const nextRetryAt = new Date(Date.now() + backoffSeconds * 1000);
  const status =
    input.outcome === "success"
      ? "recovered"
      : input.outcome === "transient_failure"
        ? "transient_failed"
        : "permanent_failed";
  const [retry] = await db
    .insert(marketplacePaymentRetries)
    .values({
      id: `FAKE-RETRY-${randomUUID().slice(0, 12).toUpperCase()}`,
      paymentId: input.paymentId,
      attemptNumber,
      amountCents: attempt.amountCents,
      idempotencyKey: input.idempotencyKey,
      status,
      failureCode:
        status === "transient_failed"
          ? "provider_timeout"
          : status === "permanent_failed"
            ? "payment_declined"
            : null,
      backoffSeconds,
      nextRetryAt,
      executedAt: new Date(),
    })
    .returning();
  if (!retry) throw new Error("Could not create payment retry");

  const recovered = input.outcome === "success";
  const nextStatus: PaymentStatus = recovered
    ? "paid"
    : input.outcome === "transient_failure"
      ? "processing"
      : "failed";
  await db
    .update(marketplacePaymentAttempts)
    .set({
      status: nextStatus,
      authorizationStatus: recovered
        ? "authorized"
        : attempt.authorizationStatus,
      captureStatus: recovered ? "captured" : attempt.captureStatus,
      settlementStatus: recovered ? "settled" : attempt.settlementStatus,
      settlementReference: recovered
        ? `fake_settlement_${randomUUID().replaceAll("-", "")}`
        : attempt.settlementReference,
      failureCode: recovered ? null : retry.failureCode,
      retryCount: attemptNumber,
      nextRetryAt,
      updatedAt: new Date(),
    })
    .where(eq(marketplacePaymentAttempts.id, input.paymentId));
  const resource = await findPaymentResource(
    attempt.resourceType as PaymentResourceType,
    attempt.resourceId,
  );
  if (resource) await setResourcePaymentState(resource, nextStatus, attempt.id);
  return { retry, duplicate: false };
}

export async function cancelPaymentForResource(
  type: PaymentResourceType,
  resourceId: string,
) {
  const resource = await findPaymentResource(type, resourceId);
  if (!resource?.paymentId) return null;
  if (
    !["paid", "partially_refunded", "disputed"].includes(resource.paymentStatus)
  ) {
    return null;
  }
  return createFakeRefund({
    paymentId: resource.paymentId,
    idempotencyKey: `cancel:${type}:${resourceId}`,
    reason: "customer_cancelled",
  });
}

export async function upsertFakePayoutRecipient(input: {
  recipientType: "provider" | "courier";
  recipientId: string;
  ownerId: string;
  status: "active" | "suspended";
}) {
  const [recipient] = await db
    .insert(marketplacePayoutRecipients)
    .values({
      id: `FAKE-RECIPIENT-${input.recipientType}-${input.recipientId}`,
      recipientType: input.recipientType,
      recipientId: input.recipientId,
      ownerId: input.ownerId,
      status: input.status,
    })
    .onConflictDoUpdate({
      target: [
        marketplacePayoutRecipients.recipientType,
        marketplacePayoutRecipients.recipientId,
      ],
      set: { ownerId: input.ownerId, status: input.status },
    })
    .returning();
  return recipient;
}

export async function createFakePayout(input: {
  paymentId: string;
  idempotencyKey: string;
  recipientType: "provider" | "courier";
  outcome: "success" | "failure";
}) {
  const [existing] = await db
    .select()
    .from(marketplacePayouts)
    .where(eq(marketplacePayouts.idempotencyKey, input.idempotencyKey));
  if (existing) return { payout: existing, duplicate: true };

  const [attempt] = await db
    .select()
    .from(marketplacePaymentAttempts)
    .where(eq(marketplacePaymentAttempts.id, input.paymentId));
  if (!attempt) throw new Error("Payment not found");
  if (!["paid", "partially_refunded"].includes(attempt.status)) {
    throw new Error("Only paid transactions can be paid out");
  }

  const resource = await findPaymentResource(
    attempt.resourceType as PaymentResourceType,
    attempt.resourceId,
  );
  if (!resource) throw new Error("Payment resource not found");
  const lifecycle = resource.lifecycleStatus.trim().toLowerCase();
  if (!["delivered", "completed", "trip completed"].includes(lifecycle)) {
    throw new Error("Payout requires a completed service");
  }

  const recipientId =
    input.recipientType === "provider"
      ? resource.providerId
      : resource.assignedDriverId;
  if (!recipientId) throw new Error("No eligible payout recipient is assigned");
  if (input.recipientType === "provider" && resource.type === "ride") {
    throw new Error("Rides do not have provider payouts");
  }
  const [recipient] = await db
    .select()
    .from(marketplacePayoutRecipients)
    .where(
      and(
        eq(marketplacePayoutRecipients.recipientType, input.recipientType),
        eq(marketplacePayoutRecipients.recipientId, recipientId),
      ),
    );
  const grossEarningsCents =
    input.recipientType === "provider"
      ? (resource.providerEarningsCents ?? 0)
      : resource.driverEarningsCents;
  const refundedCents = await refundedCentsForPayment(input.paymentId);
  const remainingCents = Math.max(0, attempt.amountCents - refundedCents);
  const amountCents = Math.round(
    grossEarningsCents * (remainingCents / attempt.amountCents),
  );
  const failureCode = !recipient
    ? "recipient_not_ready"
    : recipient.status === "suspended"
      ? "recipient_suspended"
      : input.outcome === "failure"
        ? "payout_provider_failed"
        : null;
  const status = failureCode ? "failed" : "succeeded";
  const priorPayouts = await db
    .select()
    .from(marketplacePayouts)
    .where(
      and(
        eq(marketplacePayouts.resourceType, attempt.resourceType),
        eq(marketplacePayouts.resourceId, attempt.resourceId),
        eq(marketplacePayouts.recipientType, input.recipientType),
        eq(marketplacePayouts.recipientId, recipientId),
      ),
    );
  const settledPayouts = priorPayouts.filter(
    (payout) => payout.status === "succeeded",
  );
  if (
    settledPayouts.reduce((sum, payout) => sum + payout.amountCents, 0) +
      amountCents >
    amountCents
  ) {
    throw new Error("Payout exceeds the server-owned earnings snapshot");
  }
  const attemptNumber = priorPayouts.length + 1;
  const [payout] = await db
    .insert(marketplacePayouts)
    .values({
      id: `FAKE-PAYOUT-${randomUUID().slice(0, 12).toUpperCase()}`,
      paymentId: input.paymentId,
      resourceType: attempt.resourceType,
      resourceId: attempt.resourceId,
      recipientType: input.recipientType,
      recipientId,
      amountCents,
      idempotencyKey: input.idempotencyKey,
      status,
      failureCode,
      providerReference: failureCode
        ? null
        : `fake_transfer_${randomUUID().replaceAll("-", "")}`,
      attemptNumber,
      settlementStatus: failureCode ? "failed" : "settled",
      reconciledAt: failureCode ? null : new Date(),
    })
    .returning();
  if (!payout) throw new Error("Could not create payout");
  return { payout, duplicate: false };
}

export async function reconcileFakePayments() {
  const [attempts, orders, rides, payouts, refunds, disputes] =
    await Promise.all([
      db.select().from(marketplacePaymentAttempts),
      db.select().from(marketplaceOrders),
      db.select().from(marketplaceRides),
      db.select().from(marketplacePayouts),
      db.select().from(marketplaceRefunds),
      db.select().from(marketplacePaymentDisputes),
    ]);
  const resources = new Map<string, PaymentResource>();
  for (const row of orders) {
    const resource = await findPaymentResource("order", row.id);
    if (resource) resources.set(`order:${row.id}`, resource);
  }
  for (const row of rides) {
    const resource = await findPaymentResource("ride", row.id);
    if (resource) resources.set(`ride:${row.id}`, resource);
  }
  const refundedByPayment = new Map<string, number>();
  for (const refund of refunds) {
    if (refund.status !== "succeeded") continue;
    refundedByPayment.set(
      refund.paymentId,
      (refundedByPayment.get(refund.paymentId) ?? 0) + refund.amountCents,
    );
  }
  const attemptsById = new Map(
    attempts.map((attempt) => [attempt.id, attempt]),
  );
  const discrepancies: Array<{
    code: string;
    resourceId: string;
    detail: string;
    paymentId?: string;
    payoutId?: string;
  }> = [];
  for (const attempt of attempts) {
    const resource = resources.get(
      `${attempt.resourceType}:${attempt.resourceId}`,
    );
    if (!resource) {
      discrepancies.push({
        code: "orphan_payment",
        resourceId: attempt.resourceId,
        detail: "Payment references a missing service",
        paymentId: attempt.id,
      });
      continue;
    }
    const expectedAmountCents = attempt.idempotencyKey.startsWith("stripe:")
      ? calculateStripeCheckoutAmounts(resource).customerTotalCents
      : resource.amountCents;
    if (attempt.amountCents !== expectedAmountCents) {
      discrepancies.push({
        code: "payment_amount_mismatch",
        resourceId: resource.id,
        paymentId: attempt.id,
        detail: "Payment amount differs from the server-owned service total",
      });
    }
    if (
      attempt.taxCents !==
      calculateTaxScaffold(attempt.amountCents, attempt.taxRateBps)
    ) {
      discrepancies.push({
        code: "tax_reconciliation_mismatch",
        resourceId: resource.id,
        paymentId: attempt.id,
        detail: "Tax scaffold does not match its recorded basis-point rate",
      });
    }
    if (attempt.status === "paid" && attempt.settlementStatus !== "settled") {
      discrepancies.push({
        code: "payment_settlement_mismatch",
        resourceId: resource.id,
        paymentId: attempt.id,
        detail: "Paid payment has not reached simulated settlement",
      });
    }
    if (
      resource.paymentId !== attempt.id &&
      attempt.status === resource.paymentStatus
    ) {
      discrepancies.push({
        code: "payment_pointer_mismatch",
        resourceId: resource.id,
        detail: "Resource payment pointer does not match the payment state",
        paymentId: attempt.id,
      });
    }
    if (attempt.status === "paid" && resource.paymentStatus !== "paid") {
      discrepancies.push({
        code: "paid_state_mismatch",
        resourceId: resource.id,
        detail: "Captured payment is not reflected on the service",
        paymentId: attempt.id,
      });
    }
  }
  const checkedPayoutGroups = new Set<string>();
  for (const payout of payouts) {
    const resource = resources.get(
      `${payout.resourceType}:${payout.resourceId}`,
    );
    if (!resource) {
      discrepancies.push({
        code: "orphan_payout",
        resourceId: payout.resourceId,
        detail: "Payout references a missing service",
        payoutId: payout.id,
      });
      continue;
    }
    if (
      payout.status === "succeeded" &&
      payout.settlementStatus !== "settled"
    ) {
      discrepancies.push({
        code: "payout_settlement_mismatch",
        resourceId: resource.id,
        payoutId: payout.id,
        detail: "Successful payout has not reached simulated settlement",
      });
    }
    const attempt = attemptsById.get(payout.paymentId);
    const grossMax =
      payout.recipientType === "provider"
        ? (resource.providerEarningsCents ?? 0)
        : resource.driverEarningsCents;
    const refundedCents = refundedByPayment.get(payout.paymentId) ?? 0;
    const max = attempt
      ? Math.round(
          grossMax *
            (Math.max(0, attempt.amountCents - refundedCents) /
              attempt.amountCents),
        )
      : grossMax;
    const payoutGroup = [
      payout.resourceType,
      payout.resourceId,
      payout.recipientType,
      payout.recipientId,
    ].join(":");
    if (checkedPayoutGroups.has(payoutGroup)) continue;
    checkedPayoutGroups.add(payoutGroup);
    const settled = payouts
      .filter(
        (candidate) =>
          candidate.resourceType === payout.resourceType &&
          candidate.resourceId === payout.resourceId &&
          candidate.recipientType === payout.recipientType &&
          candidate.recipientId === payout.recipientId &&
          candidate.status === "succeeded",
      )
      .reduce((sum, candidate) => sum + candidate.amountCents, 0);
    if (settled > max) {
      discrepancies.push({
        code: "payout_exceeds_earnings",
        resourceId: resource.id,
        detail: "Settled payouts exceed the server-owned earnings snapshot",
        payoutId: payout.id,
      });
    }
  }
  for (const dispute of disputes) {
    const attempt = attemptsById.get(dispute.paymentId);
    const refundedCents = refundedByPayment.get(dispute.paymentId) ?? 0;
    if (dispute.status === "open" && attempt?.status !== "disputed") {
      discrepancies.push({
        code: "dispute_state_mismatch",
        resourceId: dispute.resourceId,
        paymentId: dispute.paymentId,
        detail: "Open dispute is not reflected on the payment",
      });
    }
    if (
      dispute.status === "resolved" &&
      dispute.resolution === "lost" &&
      refundedCents < dispute.amountCents
    ) {
      discrepancies.push({
        code: "chargeback_refund_mismatch",
        resourceId: dispute.resourceId,
        paymentId: dispute.paymentId,
        detail: "Lost chargeback has not been fully refunded",
      });
    }
  }
  return {
    status: discrepancies.length ? "attention_required" : "balanced",
    paymentCount: attempts.length,
    payoutCount: payouts.length,
    discrepancies,
  };
}

export async function repairFakePaymentIssue(input: {
  reconciliationId: string;
  issueCode: string;
  action:
    | "repair_payment_pointer"
    | "repair_payment_amount"
    | "repair_payment_settlement"
    | "repair_payout_settlement"
    | "remove_orphan_payout";
  idempotencyKey: string;
  resourceType?: PaymentResourceType;
  resourceId: string;
  paymentId?: string;
  payoutId?: string;
}) {
  const [existing] = await db
    .select()
    .from(marketplacePaymentRepairs)
    .where(eq(marketplacePaymentRepairs.idempotencyKey, input.idempotencyKey));
  if (existing) return { repair: existing, duplicate: true };

  let details: Record<string, unknown> = {};
  if (
    [
      "repair_payment_pointer",
      "repair_payment_amount",
      "repair_payment_settlement",
    ].includes(input.action)
  ) {
    if (!input.paymentId || !input.resourceType) {
      throw new Error("Payment and resource type are required for this repair");
    }
    const [attempt] = await db
      .select()
      .from(marketplacePaymentAttempts)
      .where(eq(marketplacePaymentAttempts.id, input.paymentId));
    const resource = await findPaymentResource(
      input.resourceType,
      input.resourceId,
    );
    if (
      !attempt ||
      !resource ||
      attempt.resourceType !== input.resourceType ||
      attempt.resourceId !== input.resourceId
    ) {
      throw new Error("Repair target does not match a payment resource");
    }
    if (input.action === "repair_payment_pointer") {
      await setResourcePaymentState(
        resource,
        attempt.status as PaymentStatus,
        attempt.id,
      );
      details = { paymentId: attempt.id };
    } else if (input.action === "repair_payment_amount") {
      await db
        .update(marketplacePaymentAttempts)
        .set({
          amountCents: attempt.idempotencyKey.startsWith("stripe:")
            ? calculateStripeCheckoutAmounts(resource).customerTotalCents
            : resource.amountCents,
          taxCents: calculateTaxScaffold(
            attempt.idempotencyKey.startsWith("stripe:")
              ? calculateStripeCheckoutAmounts(resource).customerTotalCents
              : resource.amountCents,
            attempt.taxRateBps,
          ),
          updatedAt: new Date(),
        })
        .where(eq(marketplacePaymentAttempts.id, attempt.id));
      details = {
        amountCents: attempt.idempotencyKey.startsWith("stripe:")
          ? calculateStripeCheckoutAmounts(resource).customerTotalCents
          : resource.amountCents,
      };
    } else {
      await db
        .update(marketplacePaymentAttempts)
        .set({
          status: "paid",
          authorizationStatus: "authorized",
          captureStatus: "captured",
          settlementStatus: "settled",
          settlementReference:
            attempt.settlementReference ??
            `fake_settlement_${randomUUID().replaceAll("-", "")}`,
          failureCode: null,
          updatedAt: new Date(),
        })
        .where(eq(marketplacePaymentAttempts.id, attempt.id));
      await setResourcePaymentState(resource, "paid", attempt.id);
      details = { settlementStatus: "settled" };
    }
  } else {
    if (!input.payoutId) throw new Error("Payout is required for this repair");
    const [payout] = await db
      .select()
      .from(marketplacePayouts)
      .where(eq(marketplacePayouts.id, input.payoutId));
    if (!payout || payout.resourceId !== input.resourceId) {
      throw new Error("Repair target does not match a payout");
    }
    if (input.action === "remove_orphan_payout") {
      await db
        .delete(marketplacePayouts)
        .where(eq(marketplacePayouts.id, input.payoutId));
      details = { removedPayoutId: input.payoutId };
    } else {
      await db
        .update(marketplacePayouts)
        .set({ settlementStatus: "settled", reconciledAt: new Date() })
        .where(eq(marketplacePayouts.id, input.payoutId));
      details = { settlementStatus: "settled" };
    }
  }
  const [repair] = await db
    .insert(marketplacePaymentRepairs)
    .values({
      id: `FAKE-REPAIR-${randomUUID().slice(0, 12).toUpperCase()}`,
      reconciliationId: input.reconciliationId,
      issueCode: input.issueCode,
      resourceType: input.resourceType,
      resourceId: input.resourceId,
      action: input.action,
      status: "succeeded",
      idempotencyKey: input.idempotencyKey,
      details,
    })
    .returning();
  return { repair, duplicate: false };
}

export async function recordFakePaymentReconciliation() {
  const result = await reconcileFakePayments();
  const [record] = await db
    .insert(marketplacePaymentReconciliations)
    .values({
      id: `FAKE-RECON-${randomUUID().slice(0, 12).toUpperCase()}`,
      status: result.status,
      paymentCount: result.paymentCount,
      payoutCount: result.payoutCount,
      discrepancyCount: result.discrepancies.length,
      discrepancies: result.discrepancies,
    })
    .returning();
  return { ...result, recordId: record?.id ?? null };
}

export async function getLatestFakePaymentReconciliation() {
  const [record] = await db
    .select()
    .from(marketplacePaymentReconciliations)
    .orderBy(sql`${marketplacePaymentReconciliations.createdAt} desc`)
    .limit(1);
  return record ?? null;
}

export function paymentAmountDollars(amountCents: number) {
  return dollars(amountCents / 100);
}
