import { randomUUID } from "node:crypto";
import { and, asc, eq, inArray, lte } from "drizzle-orm";
import {
  db,
  marketplaceCompletionConfirmations,
  marketplaceOrders,
  marketplacePaymentAttempts,
  marketplaceRides,
  marketplaceSupportCaseEvents,
  marketplaceSupportCases,
  type MarketplaceCompletionConfirmation,
} from "@workspace/db";

export type CompletionResourceType = "order" | "ride";
export type CompletionDecision = "release" | "closed_refunded";

type Executor = Pick<typeof db, "insert">;

const DEFAULT_WINDOW_HOURS: Record<string, number> = {
  food: 24,
  grocery: 24,
  pharmacy: 24,
  shopping: 24,
  parcel: 24,
  rides: 24,
  laundry: 48,
  trades: 72,
};
const FALLBACK_WINDOW_HOURS = 24;
const MAX_WINDOW_HOURS = 720;
const MAX_BATCH_RELEASE = 100;

/** States in which the provider/driver payout may proceed. */
const PAYABLE_STATES = ["confirmed", "released"] as const;

export class CompletionError extends Error {
  constructor(
    message: string,
    readonly statusCode: number,
    readonly code: string,
  ) {
    super(message);
    this.name = "CompletionError";
  }
}

/** Hours the customer has to confirm or report a problem. Override per service with NABYA_COMPLETION_WINDOW_HOURS_<SERVICE>. */
export function completionWindowHours(service: string, env: NodeJS.ProcessEnv = process.env): number {
  const raw = env[`NABYA_COMPLETION_WINDOW_HOURS_${service.toUpperCase()}`];
  if (raw !== undefined && /^\d+$/.test(raw)) {
    const hours = Number(raw);
    if (hours >= 1 && hours <= MAX_WINDOW_HOURS) return hours;
  }
  return DEFAULT_WINDOW_HOURS[service] ?? FALLBACK_WINDOW_HOURS;
}

/** The provider/driver has finished: orders reach `delivered` (or `completed` for trades), rides `trip completed`. */
export function isCompletionStatus(resourceType: CompletionResourceType, status: string): boolean {
  const normalized = status.trim().toLowerCase();
  return resourceType === "order"
    ? normalized === "delivered" || normalized === "completed"
    : normalized === "trip completed" || normalized === "completed";
}

export async function recordProviderCompletion(
  executor: Executor,
  input: {
    resourceType: CompletionResourceType;
    resourceId: string;
    serviceType: string;
    customerId: string;
    now?: Date;
  },
): Promise<void> {
  const now = input.now ?? new Date();
  const dueAt = new Date(now.getTime() + completionWindowHours(input.serviceType) * 3_600_000);
  await executor
    .insert(marketplaceCompletionConfirmations)
    .values({
      id: `completion-${randomUUID()}`,
      resourceType: input.resourceType,
      resourceId: input.resourceId,
      serviceType: input.serviceType,
      customerId: input.customerId,
      state: "awaiting_confirmation",
      completedAt: now,
      dueAt,
    })
    .onConflictDoNothing({
      target: [marketplaceCompletionConfirmations.resourceType, marketplaceCompletionConfirmations.resourceId],
    });
}

async function findCompletion(resourceType: CompletionResourceType, resourceId: string) {
  const [row] = await db
    .select()
    .from(marketplaceCompletionConfirmations)
    .where(
      and(
        eq(marketplaceCompletionConfirmations.resourceType, resourceType),
        eq(marketplaceCompletionConfirmations.resourceId, resourceId),
      ),
    );
  return row;
}

/** True when a payout for this job must wait. A job with no row (completed before B18) is never held. */
export async function completionHoldsPayout(
  resourceType: CompletionResourceType,
  resourceId: string,
  requireRecord = false,
): Promise<boolean> {
  const row = await findCompletion(resourceType, resourceId);
  if (!row) return requireRecord;
  return Boolean(row) && !(PAYABLE_STATES as readonly string[]).includes(row!.state);
}

export async function confirmCompletion(
  resourceType: CompletionResourceType,
  resourceId: string,
  customerId: string,
  now = new Date(),
): Promise<MarketplaceCompletionConfirmation | null> {
  const row = await findCompletion(resourceType, resourceId);
  if (!row || row.customerId !== customerId) return null;
  if (row.state === "confirmed") return row;
  if (row.state !== "awaiting_confirmation" && row.state !== "needs_review") {
    throw new CompletionError("This job can no longer be confirmed", 409, "completion_not_confirmable");
  }
  const [updated] = await db
    .update(marketplaceCompletionConfirmations)
    .set({ state: "confirmed", confirmedAt: now })
    .where(
      and(
        eq(marketplaceCompletionConfirmations.id, row.id),
        inArray(marketplaceCompletionConfirmations.state, ["awaiting_confirmation", "needs_review"]),
      ),
    )
    .returning();
  if (!updated) {
    const current = await findCompletion(resourceType, resourceId);
    if (current?.state === "confirmed") return current;
    throw new CompletionError("This job can no longer be confirmed", 409, "completion_not_confirmable");
  }
  if (resourceType === "order") {
    // Delivery orders stop at `delivered`; the customer's confirmation completes them.
    await db
      .update(marketplaceOrders)
      .set({ status: "completed" })
      .where(and(eq(marketplaceOrders.id, resourceId), eq(marketplaceOrders.status, "delivered")));
  }
  return updated;
}

export async function disputeCompletion(
  resourceType: CompletionResourceType,
  resourceId: string,
  customerId: string,
  reason: string,
  now = new Date(),
): Promise<MarketplaceCompletionConfirmation | null> {
  const row = await findCompletion(resourceType, resourceId);
  if (!row || row.customerId !== customerId) return null;
  if (row.state === "disputed") return row;
  if (row.state !== "awaiting_confirmation" && row.state !== "needs_review") {
    throw new CompletionError("This job can no longer be disputed", 409, "completion_not_disputable");
  }
  const parties =
    resourceType === "order"
      ? (await db.select({ providerId: marketplaceOrders.providerId, driverId: marketplaceOrders.driverId })
          .from(marketplaceOrders).where(eq(marketplaceOrders.id, resourceId)))[0]
      : (await db.select({ driverId: marketplaceRides.driverId })
          .from(marketplaceRides).where(eq(marketplaceRides.id, resourceId)))[0];
  const providerId = resourceType === "order" ? (parties as { providerId?: string } | undefined)?.providerId ?? null : null;
  const driverId = (parties as { driverId?: string | null } | undefined)?.driverId ?? null;

  return db.transaction(async (tx) => {
    const [updated] = await tx
      .update(marketplaceCompletionConfirmations)
      .set({ state: "disputed", disputedAt: now, disputeReason: reason })
      .where(
        and(
          eq(marketplaceCompletionConfirmations.id, row.id),
          inArray(marketplaceCompletionConfirmations.state, ["awaiting_confirmation", "needs_review"]),
        ),
      )
      .returning();
    if (!updated) {
      throw new CompletionError("This job can no longer be disputed", 409, "completion_not_disputable");
    }
    const caseId = `CASE-${randomUUID()}`;
    await tx.insert(marketplaceSupportCases).values({
      id: caseId,
      customerId,
      serviceType: row.serviceType,
      transactionType: resourceType,
      transactionId: resourceId,
      providerId,
      driverId,
      category: "service_quality",
      severity: "routine",
      status: "open",
      customerSummary: reason,
      emergencyGuidanceAcknowledged: false,
      evidenceReferences: [],
    });
    await tx.insert(marketplaceSupportCaseEvents).values({
      id: `CASE-EVT-${randomUUID()}`,
      caseId,
      actorId: customerId,
      actorRole: "customer",
      fromStatus: null,
      toStatus: "open",
      customerVisibleNote: "Problem reported on a completed job. The payout is on hold while NABYA reviews it.",
    });
    const [linked] = await tx
      .update(marketplaceCompletionConfirmations)
      .set({ supportCaseId: caseId })
      .where(eq(marketplaceCompletionConfirmations.id, row.id))
      .returning();
    return linked;
  });
}

/** Customer silence never pays out: overdue rows move to admin review and stay held. Returns how many moved. */
export async function escalateOverdueCompletions(now = new Date()): Promise<number> {
  const moved = await db
    .update(marketplaceCompletionConfirmations)
    .set({ state: "needs_review", escalatedAt: now })
    .where(
      and(
        eq(marketplaceCompletionConfirmations.state, "awaiting_confirmation"),
        lte(marketplaceCompletionConfirmations.dueAt, now),
      ),
    )
    .returning({ id: marketplaceCompletionConfirmations.id });
  return moved.length;
}

export async function listCompletionsForAdmin(): Promise<MarketplaceCompletionConfirmation[]> {
  return db
    .select()
    .from(marketplaceCompletionConfirmations)
    .where(inArray(marketplaceCompletionConfirmations.state, ["disputed", "needs_review"]))
    .orderBy(asc(marketplaceCompletionConfirmations.dueAt))
    .limit(200);
}

/** The jobs a customer still has to act on, or that are under review. */
export async function listOwnCompletions(customerId: string): Promise<MarketplaceCompletionConfirmation[]> {
  return db
    .select()
    .from(marketplaceCompletionConfirmations)
    .where(
      and(
        eq(marketplaceCompletionConfirmations.customerId, customerId),
        inArray(marketplaceCompletionConfirmations.state, ["awaiting_confirmation", "needs_review", "disputed"]),
      ),
    )
    .orderBy(asc(marketplaceCompletionConfirmations.dueAt))
    .limit(200);
}

export async function resolveCompletion(
  completionId: string,
  adminId: string,
  decision: CompletionDecision,
  note: string,
  now = new Date(),
): Promise<MarketplaceCompletionConfirmation> {
  const [row] = await db
    .select()
    .from(marketplaceCompletionConfirmations)
    .where(eq(marketplaceCompletionConfirmations.id, completionId));
  if (!row) throw new CompletionError("Completion record not found", 404, "completion_not_found");
  if (row.state !== "disputed" && row.state !== "needs_review") {
    throw new CompletionError("Only disputed or under-review jobs can be resolved", 409, "completion_not_resolvable");
  }
  if (decision === "closed_refunded") {
    // Never close a job as refunded unless the money actually went back.
    const [resource] =
      row.resourceType === "order"
        ? await db.select({ paymentId: marketplaceOrders.paymentId }).from(marketplaceOrders).where(eq(marketplaceOrders.id, row.resourceId))
        : await db.select({ paymentId: marketplaceRides.paymentId }).from(marketplaceRides).where(eq(marketplaceRides.id, row.resourceId));
    const [attempt] = resource?.paymentId
      ? await db.select({ status: marketplacePaymentAttempts.status }).from(marketplacePaymentAttempts).where(eq(marketplacePaymentAttempts.id, resource.paymentId))
      : [];
    if (attempt?.status !== "refunded") {
      throw new CompletionError(
        "Refund the payment through the refund engine first, then close this job",
        409,
        "completion_refund_required",
      );
    }
  }
  const [updated] = await db
    .update(marketplaceCompletionConfirmations)
    .set({
      state: decision === "release" ? "released" : "closed_refunded",
      resolvedAt: now,
      resolvedBy: adminId,
      resolutionNote: note,
    })
    .where(
      and(
        eq(marketplaceCompletionConfirmations.id, row.id),
        inArray(marketplaceCompletionConfirmations.state, ["disputed", "needs_review"]),
      ),
    )
    .returning();
  if (!updated) {
    throw new CompletionError("This job was resolved by someone else", 409, "completion_not_resolvable");
  }
  return updated;
}

/** Batch release for silent customers. Only `needs_review` rows move; disputed rows are skipped. */
export async function releaseOverdueCompletions(
  ids: string[],
  adminId: string,
  note: string,
  now = new Date(),
): Promise<{ released: string[]; skipped: string[] }> {
  if (ids.length > MAX_BATCH_RELEASE) {
    throw new CompletionError(`Release at most ${MAX_BATCH_RELEASE} jobs at a time`, 400, "completion_batch_too_large");
  }
  const moved = await db
    .update(marketplaceCompletionConfirmations)
    .set({ state: "released", resolvedAt: now, resolvedBy: adminId, resolutionNote: note })
    .where(
      and(
        inArray(marketplaceCompletionConfirmations.id, ids),
        eq(marketplaceCompletionConfirmations.state, "needs_review"),
      ),
    )
    .returning({ id: marketplaceCompletionConfirmations.id });
  const releasedIds = new Set(moved.map((row) => row.id));
  return {
    released: ids.filter((id) => releasedIds.has(id)),
    skipped: ids.filter((id) => !releasedIds.has(id)),
  };
}
