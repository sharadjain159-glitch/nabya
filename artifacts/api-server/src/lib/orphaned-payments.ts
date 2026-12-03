import { randomUUID } from "node:crypto";
import { and, eq, getTableColumns, sql } from "drizzle-orm";
import {
  db,
  marketplaceOrders,
  marketplacePaymentAttempts,
  marketplacePaymentReviewFlags,
  marketplaceRides,
} from "@workspace/db";

export type OrphanReason = "resource_missing" | "payment_superseded" | "resource_not_awaiting_payment" | "provider_rejected_paid_order";

type Executor = Pick<typeof db, "select" | "insert">;
type AttemptRef = { id: string; resourceType: string; resourceId: string };

// Fully refunded money has already been returned, so it needs no review.
const PAID_FAMILY = ["paid", "partially_refunded", "disputed"];

const tableFor = (resourceType: string) => (resourceType === "ride" ? marketplaceRides : marketplaceOrders);

/** Why a captured payment has no live order/ride behind it, or null when it is linked. */
export async function orphanReason(
  executor: Executor,
  attempt: AttemptRef,
  options: { requirePaidStatus: boolean },
): Promise<OrphanReason | null> {
  const table = tableFor(attempt.resourceType);
  const [resource] = await executor
    .select({ paymentId: table.paymentId, paymentStatus: table.paymentStatus, status: table.status })
    .from(table)
    .where(eq(table.id, attempt.resourceId));
  if (!resource) return "resource_missing";
  if (resource.paymentId !== attempt.id) return "payment_superseded";
  if (attempt.resourceType === "order" && resource.status === "rejected" && PAID_FAMILY.includes(resource.paymentStatus)) return "provider_rejected_paid_order";
  if (options.requirePaidStatus && resource.paymentStatus !== "paid") return "resource_not_awaiting_payment";
  return null;
}

/** Idempotent: an existing flag (open or resolved) for the same reason is left untouched. */
export async function raiseReviewFlag(executor: Executor, attempt: AttemptRef, reason: OrphanReason) {
  const [created] = await executor
    .insert(marketplacePaymentReviewFlags)
    .values({
      id: `payment-flag-${randomUUID()}`,
      paymentId: attempt.id,
      resourceType: attempt.resourceType,
      resourceId: attempt.resourceId,
      reason,
    })
    .onConflictDoNothing({
      target: [marketplacePaymentReviewFlags.paymentId, marketplacePaymentReviewFlags.reason],
    })
    .returning({ id: marketplacePaymentReviewFlags.id });
  return Boolean(created);
}

/**
 * Called inside the transaction that marks an attempt paid, so the flag commits
 * with the capture. The order is expected to be paid and linked right now.
 */
export async function flagIfOrphanedAfterPayment(executor: Executor, attempt: AttemptRef) {
  const reason = await orphanReason(executor, attempt, { requirePaidStatus: true });
  if (reason) await raiseReviewFlag(executor, attempt, reason);
  return reason;
}

/**
 * Finds captured attempts (including historical ones) that are unlinked or
 * belong to a rejected paid order. Later refunds and normal completion do not
 * turn a linked resource into an orphan.
 */
export async function scanForOrphanedPaidAttempts(options: { limit?: number } = {}) {
  // Filter anomalies before the bound, so healthy captured payments cannot
  // permanently hide an older rejected payment from the scan.
  const candidates = await db.execute(sql`
    with candidates as (
      select p.id, p.resource_type as "resourceType", p.resource_id as "resourceId",
        case
          when coalesce(o.id, r.id) is null then 'resource_missing'
          when coalesce(o.payment_id, r.payment_id, '') <> p.id then 'payment_superseded'
          when p.resource_type = 'order' and o.status = 'rejected'
            and o.payment_status in ('paid','partially_refunded','disputed') then 'provider_rejected_paid_order'
        end as reason
      from marketplace_payment_attempts p
      left join marketplace_orders o on p.resource_type = 'order' and o.id = p.resource_id
      left join marketplace_rides r on p.resource_type = 'ride' and r.id = p.resource_id
      where p.status in ('paid','partially_refunded','disputed') and p.resource_type in ('order','ride')
    )
    select id, "resourceType", "resourceId" from candidates c
    where reason is not null and not exists (
      select 1 from marketplace_payment_review_flags f where f.payment_id = c.id and f.reason = c.reason
    ) order by id limit ${options.limit ?? 500}
  `);
  const paid = candidates.rows as AttemptRef[];
  const flagged: string[] = [];
  for (const attempt of paid) {
    const reason = await orphanReason(db, attempt, { requirePaidStatus: false });
    if (reason && (await raiseReviewFlag(db, attempt, reason))) flagged.push(attempt.id);
  }
  return { scanned: paid.length, flagged };
}

export function listOpenReviewFlags() {
  return db.select({
    ...getTableColumns(marketplacePaymentReviewFlags),
    paymentStatus: marketplacePaymentAttempts.status,
    stripeMode: marketplacePaymentAttempts.stripeMode,
    amountCents: marketplacePaymentAttempts.amountCents,
    currency: marketplacePaymentAttempts.currency,
  }).from(marketplacePaymentReviewFlags)
    .leftJoin(marketplacePaymentAttempts, eq(marketplacePaymentReviewFlags.paymentId, marketplacePaymentAttempts.id))
    .where(eq(marketplacePaymentReviewFlags.status, "open"))
    .orderBy(marketplacePaymentReviewFlags.createdAt, marketplacePaymentReviewFlags.id);
}

export async function resolveReviewFlag(id: string, adminUserId: string, note: string) {
  const [updated] = await db
    .update(marketplacePaymentReviewFlags)
    .set({ status: "resolved", resolvedAt: new Date(), resolvedBy: adminUserId, resolutionNote: note })
    .where(and(eq(marketplacePaymentReviewFlags.id, id), eq(marketplacePaymentReviewFlags.status, "open")))
    .returning();
  return updated ?? null;
}
