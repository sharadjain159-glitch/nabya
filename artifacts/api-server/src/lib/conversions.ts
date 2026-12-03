import { createHash } from "node:crypto";
import type { Request } from "express";
import { and, eq, sql } from "drizzle-orm";
import { z } from "@workspace/api-zod";
import {
  db, marketplaceConversions, marketplaceConversionContexts,
  marketplacePaymentAttempts, marketplaceOrders, marketplaceRides,
  marketplaceRefunds, marketplacePaymentDisputes,
} from "@workspace/db";
import { logger } from "./logger";

export const CONVERSION_NAMES = [
  "ProviderRegistrationStarted", "ProviderRegistrationCompleted",
  "CourierRegistrationCompleted", "DriverRegistrationCompleted", "ProviderApproved",
  "CustomerSignup", "ServiceViewed", "CheckoutStarted", "OrderCompleted",
] as const;
export const SERVICES = ["food", "pharmacy", "grocery", "parcel", "laundry", "trades", "shopping", "rides"] as const;
export type ConversionName = typeof CONVERSION_NAMES[number];
export type ConversionEnvironment = "live" | "development" | "test" | "sandbox" | "demo";
export const ATTRIBUTION_KEYS = [
  "utm_source", "utm_medium", "utm_campaign", "utm_content", "utm_term",
  "fbclid", "gclid", "dclid", "gbraid", "wbraid", "ttclid",
] as const;
export const ATTRIBUTION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const token = z.string().max(200).regex(/^[a-zA-Z0-9_.~ -]+$/);
export const attributionSchema = z.object({
  capturedAt: z.number().int().positive(),
  ...Object.fromEntries(ATTRIBUTION_KEYS.map((key) => [key, token.optional()])),
  landing: z.enum(["home", "join", "provider", "driver", "food", "pharmacy", "grocery", "parcel", "laundry", "trades", "shopping", "ride", "other"]).optional(),
  referrerHost: z.string().max(253).regex(/^[a-zA-Z0-9.-]+$/).optional(),
}).strict();

export function sanitizeAttribution(value: unknown, now = Date.now()) {
  const result = attributionSchema.safeParse(value);
  if (!result.success || result.data.capturedAt > now + 60_000 ||
      now - result.data.capturedAt > ATTRIBUTION_TTL_MS) return null;
  return result.data;
}
export function requestAttribution(req: Request) {
  try {
    const raw = req.header("x-nabya-attribution");
    if (!raw || raw.length > 4096) return null;
    return sanitizeAttribution(JSON.parse(raw));
  } catch { return null; }
}
export function conversionEnvironment(): ConversionEnvironment {
  return process.env.NODE_ENV === "production" ? "live" :
    process.env.NODE_ENV === "test" ? "test" : "development";
}
export function conversionDebug(name: ConversionName, reason: string, details: Record<string, unknown> = {}) {
  if (process.env.NODE_ENV !== "production" && process.env.NABYA_CONVERSION_DEBUG === "1") {
    // Callers supply only fixed reasons and IDs, never errors/request bodies.
    try { logger.info({ conversion: { name, reason, ...details } }, "NABYA conversion diagnostic"); } catch { /* Optional. */ }
  }
}
const eventSchema = z.object({
  name: z.enum(CONVERSION_NAMES),
  identity: z.string().min(1).max(600),
  origin: z.enum(["client_intent", "onboarding", "admin_approval", "clerk_signup", "checkout", "stripe_webhook", "stripe_reconciliation"]),
  environment: z.enum(["live", "development", "test", "sandbox", "demo"]).optional(),
  occurredAt: z.date().optional(),
  userId: z.string().max(200).optional(),
  subjectId: z.string().max(200).optional(),
  service: z.enum(SERVICES).optional(),
  resourceType: z.enum(["order", "ride"]).optional(),
  orderId: z.string().max(200).optional(),
  rideId: z.string().max(200).optional(),
  paymentId: z.string().max(200).optional(),
  sessionId: z.string().max(255).optional(),
  valueCents: z.number().int().positive().optional(),
  currency: z.literal("AUD").optional(),
  attribution: z.unknown().optional(),
}).strict();
export type ConversionInput = z.infer<typeof eventSchema>;

/** Central first-party interface. Delivery adapters are deliberately absent. */
export async function trackConversionEvent(input: ConversionInput) {
  try {
    const { identity, attribution, ...event } = eventSchema.parse(input);
    const eventKey = `${event.name}:${identity}`;
    const id = createHash("sha256").update(eventKey).digest("hex");
    const [saved] = await db.insert(marketplaceConversions).values({
      ...event, id, eventKey, environment: event.environment ?? conversionEnvironment(),
      attribution: sanitizeAttribution(attribution),
    }).onConflictDoNothing({ target: marketplaceConversions.eventKey }).returning();
    conversionDebug(event.name, saved ? "recorded" : "duplicate", saved ?? { eventKey });
    return saved ?? null;
  } catch {
    conversionDebug(input.name, "tracking_unavailable");
    return null;
  }
}

export function registrationEvent(category: string, services: string[]): "CourierRegistrationCompleted" | "DriverRegistrationCompleted" | null {
  if (!SERVICES.includes(category as typeof SERVICES[number]) || category === "trades" ||
      !services.includes(category)) return null;
  return category === "rides" ? "DriverRegistrationCompleted" : "CourierRegistrationCompleted";
}

export type PurchaseEvidence = {
  paymentId: string;
  origin: "stripe_webhook" | "stripe_reconciliation";
  verified: boolean;
  livemode: boolean | undefined;
  paid: boolean;
  amountCents: unknown;
  currency: unknown;
};
export function purchaseSuppression(
  resource: { type: string; id: string; customerId: string; paymentId: string | null; paymentStatus: string; lifecycleStatus: string },
  attempt: { id: string; customerId: string; resourceType: string; resourceId: string; status: string; amountCents: number; currency: string; stripePaymentIntentId: string | null },
  evidence: PurchaseEvidence,
  hasRefundOrDispute: boolean,
) {
  if (!evidence.verified || !evidence.paid) return "unverified_or_unpaid";
  if (evidence.livemode !== true) return evidence.livemode === false ? "sandbox_payment" : "unknown_payment_mode";
  if (!attempt.stripePaymentIntentId?.startsWith("pi_")) return "fake_or_unknown_payment";
  if (attempt.id !== evidence.paymentId || resource.paymentId !== attempt.id ||
      attempt.resourceType !== resource.type || attempt.resourceId !== resource.id ||
      attempt.customerId !== resource.customerId) return "ownership_or_binding_mismatch";
  if (hasRefundOrDispute || attempt.status !== "paid" || resource.paymentStatus !== "paid" ||
      ["cancelled", "canceled", "rejected", "awaiting_payment"].includes(resource.lifecycleStatus.toLowerCase())) return "excluded_payment_state";
  if (!Number.isSafeInteger(attempt.amountCents) || attempt.amountCents <= 0 ||
      attempt.currency.toUpperCase() !== "AUD" || evidence.amountCents !== attempt.amountCents ||
      typeof evidence.currency !== "string" || evidence.currency.toUpperCase() !== "AUD") return "amount_or_currency_mismatch";
  return null;
}

/** Only called after the existing verified financial transaction commits.
 * Its own durable resource lock + unique key deduplicate webhook types/returns.
 * No writes to financial tables and no network/advertising calls.
 */
export async function capturePurchase(evidence: PurchaseEvidence) {
  try {
    // Current Stripe operations accept TEST only. Do not query or reinterpret
    // those as live just because the app happens to run in production.
    if (evidence.livemode !== true) {
      conversionDebug("OrderCompleted", evidence.livemode === false ? "sandbox_payment" : "unknown_payment_mode", { paymentId: evidence.paymentId, origin: evidence.origin });
      return;
    }
    await db.transaction(async (tx) => {
      // Share the existing payment lock without changing financial behavior;
      // a refund/dispute committing first must be visible to this decision.
      await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`payment:${evidence.paymentId}`}))`);
      const [attempt] = await tx.select().from(marketplacePaymentAttempts).where(eq(marketplacePaymentAttempts.id, evidence.paymentId));
      if (!attempt || !["order", "ride"].includes(attempt.resourceType)) return;
      await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`conversion-purchase:${attempt.resourceType}:${attempt.resourceId}`}))`);
      const table = attempt.resourceType === "order" ? marketplaceOrders : marketplaceRides;
      const [row] = await tx.select().from(table).where(eq(table.id, attempt.resourceId));
      if (!row) return;
      const refunds = await tx.select({ id: marketplaceRefunds.id }).from(marketplaceRefunds)
        .where(and(eq(marketplaceRefunds.paymentId, attempt.id), eq(marketplaceRefunds.status, "succeeded")));
      const disputes = await tx.select({ id: marketplacePaymentDisputes.id }).from(marketplacePaymentDisputes).where(eq(marketplacePaymentDisputes.paymentId, attempt.id));
      const resource = { type: attempt.resourceType, id: row.id, customerId: row.customerId,
        paymentId: row.paymentId, paymentStatus: row.paymentStatus, lifecycleStatus: row.status };
      const reason = purchaseSuppression(resource, attempt, evidence, Boolean(refunds.length || disputes.length));
      if (reason) { conversionDebug("OrderCompleted", reason, { paymentId: attempt.id }); return; }
      const [context] = await tx.select().from(marketplaceConversionContexts).where(eq(marketplaceConversionContexts.paymentId, attempt.id));
      const eventKey = `OrderCompleted:${attempt.resourceType}:${row.id}`;
      const [saved] = await tx.insert(marketplaceConversions).values({
        id: createHash("sha256").update(eventKey).digest("hex"), eventKey, name: "OrderCompleted",
        origin: evidence.origin, environment: "live", userId: attempt.customerId,
        resourceType: attempt.resourceType,
        orderId: attempt.resourceType === "order" ? row.id : null,
        rideId: attempt.resourceType === "ride" ? row.id : null,
        service: attempt.resourceType === "ride" ? "rides" : (row as { kind: string }).kind,
        paymentId: attempt.id, sessionId: attempt.stripeCheckoutSessionId,
        valueCents: attempt.amountCents, currency: "AUD",
        attribution: context?.userId === attempt.customerId ? sanitizeAttribution(context.attribution) : null,
      }).onConflictDoNothing({ target: marketplaceConversions.eventKey }).returning();
      conversionDebug("OrderCompleted", saved ? "recorded" : "duplicate", saved ?? { eventKey });
    });
  } catch { conversionDebug("OrderCompleted", "tracking_unavailable"); }
}

export async function captureCheckout(
  type: "order" | "ride", resourceId: string, userId: string,
  result: { paymentId: string; stripeCheckoutSessionId: string | null; checkoutUrl: string | null },
  attribution: unknown,
) {
  try {
    if (!result.stripeCheckoutSessionId || !result.checkoutUrl) return;
    const [attempt] = await db.select().from(marketplacePaymentAttempts).where(eq(marketplacePaymentAttempts.id, result.paymentId));
    const table = type === "order" ? marketplaceOrders : marketplaceRides;
    const [resource] = await db.select().from(table).where(eq(table.id, resourceId));
    if (!attempt || !resource || attempt.customerId !== userId || resource.customerId !== userId ||
        attempt.resourceType !== type || attempt.resourceId !== resourceId ||
        attempt.stripeCheckoutSessionId !== result.stripeCheckoutSessionId || !result.checkoutUrl) return;
    const snapshot = sanitizeAttribution(attribution);
    await db.insert(marketplaceConversionContexts).values({
      paymentId: attempt.id, userId, attribution: snapshot,
    }).onConflictDoNothing();
    await trackConversionEvent({
      name: "CheckoutStarted", identity: result.stripeCheckoutSessionId, origin: "checkout",
      environment: "sandbox", userId, resourceType: type,
      orderId: type === "order" ? resourceId : undefined,
      rideId: type === "ride" ? resourceId : undefined,
      service: type === "ride" ? "rides" : (resource as { kind: typeof SERVICES[number] }).kind,
      paymentId: attempt.id, sessionId: result.stripeCheckoutSessionId, attribution: snapshot,
    });
  } catch { conversionDebug("CheckoutStarted", "tracking_unavailable"); }
}