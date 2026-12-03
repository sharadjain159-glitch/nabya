import { createHmac, timingSafeEqual } from "node:crypto";

export type FinancialStripeMode = "test" | "live";

export function paymentStripeMode(attempt: { stripeMode?: string | null }): FinancialStripeMode {
  if (attempt.stripeMode !== "test" && attempt.stripeMode !== "live") {
    throw new Error("Payment has an invalid Stripe environment");
  }
  return attempt.stripeMode;
}

/** Supports Stripe signing-secret rotation (multiple v1 signatures). */
export function verifiedWebhookSignature(
  body: Buffer, signature: string | undefined, secret: string, now = Date.now(),
) {
  if (!signature) throw new Error("Missing Stripe signature");
  const parts = signature.split(",").map((part) => part.trim());
  const timestamps = parts.filter((part) => part.startsWith("t="));
  if (timestamps.length !== 1 || !/^t=\d+$/.test(timestamps[0]!)) {
    throw new Error("Invalid Stripe signature timestamp");
  }
  const timestamp = timestamps[0]!.slice(2);
  if (Math.abs(now / 1000 - Number(timestamp)) > 300) {
    throw new Error("Expired Stripe signature");
  }
  const expected = createHmac("sha256", secret)
    .update(`${timestamp}.${body.toString("utf8")}`).digest();
  const valid = parts.filter((part) => /^v1=[a-f0-9]{64}$/i.test(part))
    .map((part) => part.slice(3))
    .find((value) => timingSafeEqual(expected, Buffer.from(value, "hex")));
  if (!valid) throw new Error("Invalid Stripe signature");
  return valid;
}

export type PaymentEventFamily = "checkout" | "intent" | "refund" | "unhandled";

const REFUND_EVENT_TYPES = new Set(["charge.refunded", "refund.created", "refund.updated", "refund.failed"]);

/**
 * Explicit allowlist of event families that may act on a payment attempt.
 * Dispute, transfer, payout and account events are routed (and verified) by
 * their own branches before this check, so they are "unhandled" here.
 */
export function paymentEventFamily(type: string): PaymentEventFamily {
  if (type.startsWith("checkout.session.")) return "checkout";
  if (type.startsWith("payment_intent.")) return "intent";
  if (REFUND_EVENT_TYPES.has(type)) return "refund";
  return "unhandled";
}

/**
 * Linkage policy per family:
 * - checkout / intent: metadata, object id, amount and currency must match the attempt.
 * - refund: the event only triggers reconcileOrderStripeRefunds, which re-fetches the
 *   refunds from Stripe and verifies each against the attempt's PaymentIntent, so the
 *   event body itself is never trusted.
 * - anything else: rejected.
 */
export function paymentEventMatches(
  attempt: { id: string; resourceType: string; resourceId: string; amountCents: number;
    currency: string; stripeMode?: string | null; stripeCheckoutSessionId: string | null;
    stripePaymentIntentId: string | null; stripeDestinationAccountId: string | null },
  type: string, object: Record<string, unknown>,
) {
  if (attempt.stripeMode !== "test" && attempt.stripeMode !== "live") return false;
  const family = paymentEventFamily(type);
  if (family === "unhandled") return false;
  if (family === "refund") return true;
  const metadata = (object.metadata ?? {}) as Record<string, unknown>;
  const isCheckout = family === "checkout";
  const isIntent = family === "intent";
  if (metadata.payment_id !== attempt.id || metadata.resource_type !== attempt.resourceType ||
      metadata.resource_id !== attempt.resourceId) return false;
  if (isCheckout && attempt.stripeCheckoutSessionId &&
      object.id !== attempt.stripeCheckoutSessionId) return false;
  if (isIntent && attempt.stripePaymentIntentId &&
      object.id !== attempt.stripePaymentIntentId) return false;
  const amount = isCheckout ? object.amount_total : object.amount;
  if (amount !== attempt.amountCents ||
      typeof object.currency !== "string" ||
      object.currency.toLowerCase() !== attempt.currency.toLowerCase()) return false;
  if (type === "payment_intent.succeeded" &&
      object.amount_received !== attempt.amountCents) return false;
  if (attempt.stripeMode === "live" && attempt.stripeDestinationAccountId &&
      metadata.destination_account_id !== attempt.stripeDestinationAccountId) return false;
  return true;
}
