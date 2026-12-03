import { and, eq, isNull, lt, sql } from "drizzle-orm";
import { db, marketplaceOrders, marketplacePaymentAttempts, marketplaceRides } from "@workspace/db";

/**
 * Stripe Checkout Sessions live at most 24h. An attempt with no stored Session
 * and no PaymentIntent that is older than this can no longer have a payable
 * Session behind it, even if the original POST succeeded and its response was
 * lost. The margin covers clock skew. Below this age the attempt stays
 * unconfirmed and checkout keeps refusing to guess.
 */
export const UNCONFIRMED_ATTEMPT_SAFE_AGE_MS = 25 * 60 * 60 * 1000;
/** Failure code set only by this module; marks an attempt proven unpayable. */
export const NEVER_CREATED_FAILURE_CODE = "checkout_session_never_created";

export function isProvablyUnpayableAttempt(
  attempt: {
    status: string;
    failureCode: string | null;
    createdAt: Date;
    stripeCheckoutSessionId: string | null;
    stripePaymentIntentId: string | null;
  },
  now = Date.now(),
): boolean {
  if (attempt.stripeCheckoutSessionId || attempt.stripePaymentIntentId) return false;
  if (now - attempt.createdAt.getTime() < UNCONFIRMED_ATTEMPT_SAFE_AGE_MS) return false;
  return (
    attempt.status === "processing" ||
    (attempt.status === "failed" && attempt.failureCode === NEVER_CREATED_FAILURE_CODE)
  );
}

export type StaleAttemptSweepResult = { swept: string[] };

/**
 * Closes `processing` attempts that never got a Session, so the order or ride
 * shows a failed payment and the customer can retry. Re-checks every condition
 * inside the UPDATE, so a Session stored concurrently is never overwritten.
 */
export async function sweepStaleCheckoutAttempts(
  options: { now?: number; limit?: number } = {},
): Promise<StaleAttemptSweepResult> {
  const now = options.now ?? Date.now();
  const cutoff = new Date(now - UNCONFIRMED_ATTEMPT_SAFE_AGE_MS);
  const candidates = await db
    .select({ id: marketplacePaymentAttempts.id })
    .from(marketplacePaymentAttempts)
    .where(and(
      eq(marketplacePaymentAttempts.status, "processing"),
      isNull(marketplacePaymentAttempts.stripeCheckoutSessionId),
      isNull(marketplacePaymentAttempts.stripePaymentIntentId),
      lt(marketplacePaymentAttempts.createdAt, cutoff),
    ))
    .limit(options.limit ?? 100);

  const swept: string[] = [];
  for (const { id } of candidates) {
    const didSweep = await db.transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`payment:${id}`}))`);
      const [closed] = await tx
        .update(marketplacePaymentAttempts)
        .set({
          status: "failed",
          authorizationStatus: "failed",
          captureStatus: "failed",
          failureCode: NEVER_CREATED_FAILURE_CODE,
          updatedAt: new Date(now),
        })
        .where(and(
          eq(marketplacePaymentAttempts.id, id),
          eq(marketplacePaymentAttempts.status, "processing"),
          isNull(marketplacePaymentAttempts.stripeCheckoutSessionId),
          isNull(marketplacePaymentAttempts.stripePaymentIntentId),
          lt(marketplacePaymentAttempts.createdAt, cutoff),
        ))
        .returning({
          resourceType: marketplacePaymentAttempts.resourceType,
          resourceId: marketplacePaymentAttempts.resourceId,
        });
      if (!closed) return false;
      const table = closed.resourceType === "ride" ? marketplaceRides : marketplaceOrders;
      // Only an unpaid draft still pointing at this attempt is touched.
      await tx
        .update(table)
        .set({ paymentStatus: "failed" })
        .where(and(
          eq(table.id, closed.resourceId),
          eq(table.paymentId, id),
          eq(table.status, "awaiting_payment"),
          eq(table.paymentStatus, "processing"),
        ));
      return true;
    });
    if (didSweep) swept.push(id);
  }
  return { swept };
}
