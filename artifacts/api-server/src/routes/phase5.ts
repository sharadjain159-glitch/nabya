import { randomUUID } from "node:crypto";
import { Router, type IRouter } from "express";
import { and, desc, eq, inArray, isNull, ne, or, sql } from "drizzle-orm";
import { z } from "@workspace/api-zod";
import {
  db,
  MARKETPLACE_CASE_CATEGORIES,
  MARKETPLACE_CASE_SEVERITIES,
  MARKETPLACE_CASE_STATUSES,
  MARKETPLACE_PHASE5_SERVICES,
  marketplaceDriverAccounts,
  marketplaceFraudSignals,
  marketplaceOrders,
  marketplacePaymentAttempts,
  marketplaceProviderAccounts,
  marketplaceQualityHistory,
  marketplaceReviewModerationEvents,
  marketplaceReviewReports,
  marketplaceReviews,
  marketplaceRides,
  marketplaceServiceRestrictions,
  marketplaceSupportCaseEvents,
  marketplaceSupportCaseNotes,
  marketplaceSupportCases,
} from "@workspace/db";
import {
  getPremiumQualityPolicy,
  recordCaseRiskSignals,
  recordFraudSignal,
  refreshQualityHistory,
} from "../lib/marketplace-phase5";
import {
  requireAdminIdentity,
  requireMarketplaceIdentity,
} from "./marketplace";

const router: IRouter = Router();
const serviceSchema = z.enum(MARKETPLACE_PHASE5_SERVICES);
const transactionTypeSchema = z.enum(["order", "ride"]);
const subjectTypeSchema = z.enum(["provider", "driver"]);
const reviewBody = z.object({
  transactionType: transactionTypeSchema,
  transactionId: z.string().trim().min(1).max(200),
  subjectType: subjectTypeSchema,
  rating: z.number().int().min(1).max(5),
  reviewText: z.string().trim().max(2_000).optional(),
});
const reportBody = z.object({
  reason: z.string().trim().min(3).max(200),
  details: z.string().trim().max(2_000).optional(),
});
const createCaseBody = z
  .object({
    serviceType: serviceSchema,
    transactionType: transactionTypeSchema.optional(),
    transactionId: z.string().trim().min(1).max(200).optional(),
    category: z.enum(MARKETPLACE_CASE_CATEGORIES),
    severity: z.enum(MARKETPLACE_CASE_SEVERITIES),
    summary: z.string().trim().min(10).max(4_000),
    emergencyGuidanceAcknowledged: z.boolean().optional(),
    evidenceReferences: z.array(z.string().trim().min(1).max(500)).max(10).optional(),
    refundOnly: z.boolean().optional().default(false),
  })
  .refine(
    (value) => Boolean(value.transactionType) === Boolean(value.transactionId),
    "transactionType and transactionId must be supplied together",
  ).refine(value => !value.refundOnly || (value.category === "refund_cancellation_dispute" &&
      value.severity === "routine" && Boolean(value.transactionId)),
    "Refund-only closure requires a routine refund case linked to your transaction")
  .refine(value => value.category !== "refund_cancellation_dispute" ||
      value.summary.replace(/^cancellation request(?:\s*:\s*|\s*$)/i, "").trim().length >= 10,
    "Explain the reason for the cancellation request in at least 10 characters");
const moderateReviewBody = z.object({
  hidden: z.boolean(),
  note: z.string().trim().min(3).max(2_000),
});
const caseUpdateBody = z.object({
  status: z.enum(MARKETPLACE_CASE_STATUSES),
  customerVisibleNote: z.string().trim().max(2_000).optional(),
  internalNote: z.string().trim().max(4_000).optional(),
});
const responseBody = z.object({
  response: z.string().trim().min(3).max(2_000),
});
const signalUpdateBody = z.object({
  status: z.enum(["reviewed", "dismissed", "actioned"]),
  decisionNote: z.string().trim().min(3).max(4_000),
});
const restrictionBody = z.object({
  subjectType: subjectTypeSchema,
  subjectId: z.string().trim().min(1).max(200),
  serviceType: serviceSchema,
  reason: z.string().trim().min(5).max(2_000),
  effectiveAt: z.coerce.date().optional(),
  endsAt: z.coerce.date().optional(),
  reviewAt: z.coerce.date().optional(),
});
const liftRestrictionBody = z.object({
  reason: z.string().trim().min(5).max(2_000),
});

type MarketplaceIdentity = NonNullable<
  Awaited<ReturnType<typeof requireMarketplaceIdentity>>
>;

function hasDatabaseErrorCode(error: unknown, code: string) {
  let current = error;
  for (let depth = 0; depth < 4; depth += 1) {
    if (!current || typeof current !== "object") return false;
    if ("code" in current && current.code === code) return true;
    current = "cause" in current ? current.cause : undefined;
  }
  return false;
}

function isCompletedPaid(status: string, paymentStatus: string) {
  return (
    ["completed", "delivered", "trip completed"].includes(
      status.trim().toLowerCase(),
    ) &&
    ["paid", "partially_refunded", "refunded", "disputed"].includes(
      paymentStatus.trim().toLowerCase(),
    )
  );
}

async function resolveOwnedTransaction(
  identity: MarketplaceIdentity,
  transactionType: "order" | "ride",
  transactionId: string,
) {
  if (transactionType === "order") {
    const [order] = await db
      .select()
      .from(marketplaceOrders)
      .where(
        and(
          eq(marketplaceOrders.id, transactionId),
          eq(marketplaceOrders.customerId, identity.userId),
        ),
      );
    if (!order) return null;
    return {
      transactionType,
      transactionId: order.id,
      serviceType: serviceSchema.safeParse(order.kind).success
        ? (order.kind as (typeof MARKETPLACE_PHASE5_SERVICES)[number])
        : null,
      status: order.status,
      paymentStatus: order.paymentStatus,
      paymentId: order.paymentId,
      providerId: order.providerId,
      driverId:
        order.driverId ??
        ((order.driver as { id?: string } | null)?.id ?? null),
    };
  }
  const [ride] = await db
    .select()
    .from(marketplaceRides)
    .where(
      and(
        eq(marketplaceRides.id, transactionId),
        eq(marketplaceRides.customerId, identity.userId),
      ),
    );
  if (!ride) return null;
  return {
    transactionType,
    transactionId: ride.id,
    serviceType: "rides" as const,
    status: ride.status,
    paymentStatus: ride.paymentStatus,
    paymentId: ride.paymentId,
    providerId: null,
    driverId:
      ride.driverId ?? ((ride.driver as { id?: string } | null)?.id ?? null),
  };
}

async function isSelfReview(
  userId: string,
  subjectType: "provider" | "driver",
  subjectId: string,
) {
  if (userId === subjectId) return true;
  if (subjectType === "provider") {
    const [ownership] = await db
      .select({ providerId: marketplaceProviderAccounts.providerId })
      .from(marketplaceProviderAccounts)
      .where(
        and(
          eq(marketplaceProviderAccounts.clerkUserId, userId),
          eq(marketplaceProviderAccounts.providerId, subjectId),
        ),
      );
    return Boolean(ownership);
  }
  const [ownership] = await db
    .select({ driverId: marketplaceDriverAccounts.driverId })
    .from(marketplaceDriverAccounts)
    .where(
      and(
        eq(marketplaceDriverAccounts.clerkUserId, userId),
        eq(marketplaceDriverAccounts.driverId, subjectId),
      ),
    );
  return Boolean(ownership);
}

function ownReviewProjection(review: typeof marketplaceReviews.$inferSelect) {
  return {
    id: review.id,
    serviceType: review.serviceType,
    transactionType: review.transactionType,
    transactionId: review.transactionId,
    subjectType: review.subjectType,
    subjectId: review.subjectId,
    rating: review.rating,
    reviewText: review.reviewText,
    hidden: review.hidden,
    createdAt: review.createdAt,
    updatedAt: review.updatedAt,
  };
}

function customerCaseProjection(
  supportCase: typeof marketplaceSupportCases.$inferSelect,
  events: Array<typeof marketplaceSupportCaseEvents.$inferSelect> = [],
) {
  return {
    id: supportCase.id,
    serviceType: supportCase.serviceType,
    transactionType: supportCase.transactionType,
    transactionId: supportCase.transactionId,
    category: supportCase.category,
    severity: supportCase.severity,
    status: supportCase.status,
    summary: supportCase.customerSummary,
    refundOnly: Boolean(supportCase.refundPaymentId),
    emergencyGuidance:
      supportCase.severity === "emergency"
        ? "Call 000 first for police, ambulance or fire. NABYA support does not replace emergency services."
        : null,
    createdAt: supportCase.createdAt,
    updatedAt: supportCase.updatedAt,
    events: events.map((event) => ({
      fromStatus: event.fromStatus,
      toStatus: event.toStatus,
      note: event.customerVisibleNote,
      createdAt: event.createdAt,
    })),
  };
}

async function eventsByCaseIds(caseIds: string[]) {
  if (caseIds.length === 0) return new Map<string, Array<typeof marketplaceSupportCaseEvents.$inferSelect>>();
  const events = await db
    .select()
    .from(marketplaceSupportCaseEvents)
    .where(inArray(marketplaceSupportCaseEvents.caseId, caseIds))
    .orderBy(marketplaceSupportCaseEvents.createdAt);
  const grouped = new Map<string, Array<typeof marketplaceSupportCaseEvents.$inferSelect>>();
  for (const event of events) {
    grouped.set(event.caseId, [...(grouped.get(event.caseId) ?? []), event]);
  }
  return grouped;
}

router.get(
  ["/ratings/:subjectType/:subjectId", "/ratings/:subjectType/:subjectId/:serviceType"],
  async (req, res) => {
  const subjectType = subjectTypeSchema.safeParse(req.params.subjectType);
  const subjectId = String(req.params.subjectId);
  const serviceType = serviceSchema.safeParse(
    req.params.serviceType ?? req.query.serviceType,
  );
  if (!subjectType.success || !serviceType.success) {
    res.status(400).json({ error: "Valid subject type and serviceType are required" });
    return;
  }
  const reviews = await db
    .select({
      id: marketplaceReviews.id,
      rating: marketplaceReviews.rating,
      reviewText: marketplaceReviews.reviewText,
      createdAt: marketplaceReviews.createdAt,
    })
    .from(marketplaceReviews)
    .where(
      and(
        eq(marketplaceReviews.subjectType, subjectType.data),
        eq(marketplaceReviews.subjectId, subjectId),
        eq(marketplaceReviews.serviceType, serviceType.data),
        eq(marketplaceReviews.hidden, false),
      ),
    )
    .orderBy(desc(marketplaceReviews.createdAt));
  const count = reviews.length;
  res.json({
    subjectType: subjectType.data,
    subjectId,
    serviceType: serviceType.data,
    averageRating:
      count === 0
        ? null
        : Math.round(
            (reviews.reduce((sum, review) => sum + review.rating, 0) / count) *
              100,
          ) / 100,
    reviewCount: count,
    recentReviews: reviews.slice(0, 10),
    premiumQualityPolicy: getPremiumQualityPolicy(),
  });
  },
);

router.get("/reviews/mine", async (req, res) => {
  const identity = await requireMarketplaceIdentity(req, res);
  if (!identity) return;
  const reviews = await db
    .select()
    .from(marketplaceReviews)
    .where(eq(marketplaceReviews.customerId, identity.userId))
    .orderBy(desc(marketplaceReviews.createdAt));
  res.json(reviews.map(ownReviewProjection));
});

router.post("/reviews", async (req, res) => {
  const identity = await requireMarketplaceIdentity(req, res);
  if (!identity) return;
  if (!identity.hasCustomerAccess) {
    res.status(403).json({ error: "Customer review access is required" });
    return;
  }
  const parsed = reviewBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.flatten() });
    return;
  }
  const transaction = await resolveOwnedTransaction(
    identity,
    parsed.data.transactionType,
    parsed.data.transactionId,
  );
  if (!transaction) {
    res.status(404).json({ error: "Completed transaction not found" });
    return;
  }
  if (!transaction.serviceType || !isCompletedPaid(transaction.status, transaction.paymentStatus)) {
    res.status(409).json({ error: "Only a completed paid transaction can be reviewed" });
    return;
  }
  const expectedSubjectId =
    parsed.data.subjectType === "provider"
      ? transaction.providerId
      : transaction.driverId;
  if (
    !expectedSubjectId ||
    (transaction.transactionType === "ride" &&
      parsed.data.subjectType !== "driver")
  ) {
    res.status(409).json({ error: "The selected subject did not fulfil this transaction" });
    return;
  }
  if (
    await isSelfReview(
      identity.userId,
      parsed.data.subjectType,
      expectedSubjectId,
    )
  ) {
    res.status(403).json({ error: "Self-reviews are not permitted" });
    return;
  }
  try {
    const [review] = await db
      .insert(marketplaceReviews)
      .values({
        id: `REV-${randomUUID()}`,
        serviceType: transaction.serviceType,
        transactionType: transaction.transactionType,
        transactionId: transaction.transactionId,
        customerId: identity.userId,
        subjectType: parsed.data.subjectType,
        subjectId: expectedSubjectId,
        rating: parsed.data.rating,
        reviewText: parsed.data.reviewText || null,
      })
      .returning();
    await refreshQualityHistory(
      parsed.data.subjectType,
      expectedSubjectId,
      transaction.serviceType,
    );
    res.status(201).json(ownReviewProjection(review));
  } catch (error) {
    if (hasDatabaseErrorCode(error, "23505")) {
      await recordFraudSignal({
        subjectType: "customer",
        subjectId: identity.userId,
        serviceType: transaction.serviceType,
        signalType: "duplicate_review_attempt",
        privateDetails:
          "Advisory duplicate-review attempt. No automatic restriction or account action was applied.",
      });
      res.status(409).json({ error: "This transaction has already been reviewed" });
      return;
    }
    throw error;
  }
});

router.post("/reviews/:reviewId/report", async (req, res) => {
  const identity = await requireMarketplaceIdentity(req, res);
  if (!identity) return;
  const parsed = reportBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.flatten() });
    return;
  }
  const [review] = await db
    .select({ id: marketplaceReviews.id })
    .from(marketplaceReviews)
    .where(
      and(
        eq(marketplaceReviews.id, req.params.reviewId),
        eq(marketplaceReviews.hidden, false),
      ),
    );
  if (!review) {
    res.status(404).json({ error: "Review not found" });
    return;
  }
  try {
    const [report] = await db
      .insert(marketplaceReviewReports)
      .values({
        id: `RPT-${randomUUID()}`,
        reviewId: review.id,
        reporterId: identity.userId,
        reason: parsed.data.reason,
        details: parsed.data.details || null,
      })
      .returning();
    res.status(201).json({
      id: report.id,
      reviewId: report.reviewId,
      reason: report.reason,
      status: report.status,
      createdAt: report.createdAt,
    });
  } catch (error) {
    if (hasDatabaseErrorCode(error, "23505")) {
      res.status(409).json({ error: "You have already reported this review" });
      return;
    }
    throw error;
  }
});

router.get("/cases/mine", async (req, res) => {
  const identity = await requireMarketplaceIdentity(req, res);
  if (!identity) return;
  const cases = await db
    .select()
    .from(marketplaceSupportCases)
    .where(eq(marketplaceSupportCases.customerId, identity.userId))
    .orderBy(desc(marketplaceSupportCases.createdAt));
  const events = await eventsByCaseIds(cases.map((item) => item.id));
  res.json(cases.map((item) => customerCaseProjection(item, events.get(item.id))));
});

router.post("/cases", async (req, res) => {
  const identity = await requireMarketplaceIdentity(req, res);
  if (!identity) return;
  if (!identity.hasCustomerAccess) {
    res.status(403).json({ error: "Customer support access is required" });
    return;
  }
  const parsed = createCaseBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.flatten() });
    return;
  }
  if (
    parsed.data.severity === "emergency" &&
    parsed.data.emergencyGuidanceAcknowledged !== true
  ) {
    res.status(400).json({
      error:
        "Call 000 first for police, ambulance or fire. NABYA support does not replace emergency services. Confirm this guidance before submitting the case.",
    });
    return;
  }
  const transaction =
    parsed.data.transactionType && parsed.data.transactionId
      ? await resolveOwnedTransaction(
          identity,
          parsed.data.transactionType,
          parsed.data.transactionId,
        )
      : null;
  if (
    parsed.data.transactionId &&
    (!transaction || transaction.serviceType !== parsed.data.serviceType)
  ) {
    res.status(404).json({ error: "Owned transaction not found for this service" });
    return;
  }
  const caseId = `CASE-${randomUUID()}`;
  const [supportCase] = await db.transaction(async (tx) => {
    let refundPaymentId: string | null = null;
    if (parsed.data.refundOnly) {
      const [payment] = transaction?.paymentId ? await tx.select().from(marketplacePaymentAttempts).where(and(
        eq(marketplacePaymentAttempts.id, transaction.paymentId),
        eq(marketplacePaymentAttempts.customerId, identity.userId),
        eq(marketplacePaymentAttempts.resourceType, transaction.transactionType),
        eq(marketplacePaymentAttempts.resourceId, transaction.transactionId),
      )).limit(1) : [];
      if (!payment || payment.captureStatus !== "succeeded" || !payment.stripePaymentIntentId ||
          !["test", "live"].includes(payment.stripeMode ?? "") ||
          !["paid", "partially_refunded", "refunded", "disputed"].includes(payment.status)) return [];
      refundPaymentId = payment.id;
    }
    const [created] = await tx
      .insert(marketplaceSupportCases)
      .values({
        id: caseId,
        customerId: identity.userId,
        serviceType: parsed.data.serviceType,
        transactionType: transaction?.transactionType ?? null,
        transactionId: transaction?.transactionId ?? null,
        refundPaymentId,
        providerId: transaction?.providerId ?? null,
        driverId: transaction?.driverId ?? null,
        category: parsed.data.category,
        severity: parsed.data.severity,
        status: "open",
        customerSummary: parsed.data.summary,
        emergencyGuidanceAcknowledged:
          parsed.data.severity === "emergency"
            ? parsed.data.emergencyGuidanceAcknowledged === true
            : false,
        evidenceReferences: parsed.data.evidenceReferences ?? [],
      })
      .returning();
    await tx.insert(marketplaceSupportCaseEvents).values({
      id: `CASE-EVT-${randomUUID()}`,
      caseId,
      actorId: identity.userId,
      actorRole: "customer",
      fromStatus: null,
      toStatus: "open",
      customerVisibleNote: "Case submitted to NABYA support.",
    });
    return [created];
  });
  if (!supportCase) {
    res.status(409).json({ error: "A captured payment is required for a refund-only case. Submit a general support case instead." });
    return;
  }
  if (supportCase.providerId) {
    await refreshQualityHistory("provider", supportCase.providerId, supportCase.serviceType);
  }
  if (supportCase.driverId) {
    await refreshQualityHistory("driver", supportCase.driverId, supportCase.serviceType);
  }
  await recordCaseRiskSignals({
    caseId,
    customerId: identity.userId,
    serviceType: supportCase.serviceType,
    category: supportCase.category,
    severity: supportCase.severity,
    providerId: supportCase.providerId,
    driverId: supportCase.driverId,
  });
  const events = await eventsByCaseIds([caseId]);
  res.status(201).json(customerCaseProjection(supportCase, events.get(caseId)));
});

router.get("/operations/cases", async (req, res) => {
  const identity = await requireMarketplaceIdentity(req, res);
  if (!identity) return;
  if (!identity.providerId && !identity.driverId) {
    res.status(403).json({ error: "Provider or driver ownership is required" });
    return;
  }
  const cases = await db
    .select()
    .from(marketplaceSupportCases)
    .where(
      identity.providerId
        ? eq(marketplaceSupportCases.providerId, identity.providerId)
        : eq(marketplaceSupportCases.driverId, identity.driverId!),
    )
    .orderBy(desc(marketplaceSupportCases.createdAt));
  res.json(
    cases.map((item) => ({
      id: item.id,
      serviceType: item.serviceType,
      transactionType: item.transactionType,
      transactionId: item.transactionId,
      category: item.category,
      severity: item.severity,
      status: item.status,
      createdAt: item.createdAt,
      updatedAt: item.updatedAt,
    })),
  );
});

router.post("/operations/cases/:caseId/respond", async (req, res) => {
  const identity = await requireMarketplaceIdentity(req, res);
  if (!identity) return;
  const parsed = responseBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.flatten() });
    return;
  }
  const [supportCase] = await db
    .select()
    .from(marketplaceSupportCases)
    .where(
      and(
        eq(marketplaceSupportCases.id, req.params.caseId),
        identity.providerId
          ? eq(marketplaceSupportCases.providerId, identity.providerId)
          : identity.driverId
            ? eq(marketplaceSupportCases.driverId, identity.driverId)
            : sql`false`,
      ),
    );
  if (!supportCase) {
    res.status(404).json({ error: "Case not found" });
    return;
  }
  const [note] = await db
    .insert(marketplaceSupportCaseNotes)
    .values({
      id: `CASE-NOTE-${randomUUID()}`,
      caseId: supportCase.id,
      authorId: identity.userId,
      visibility: "customer",
      note: parsed.data.response,
    })
    .returning();
  res.status(201).json({
    id: note.id,
    caseId: note.caseId,
    response: note.note,
    createdAt: note.createdAt,
  });
});

router.get("/admin/reviews", async (req, res) => {
  if (!(await requireAdminIdentity(req, res))) return;
  const reviews = await db
    .select()
    .from(marketplaceReviews)
    .orderBy(desc(marketplaceReviews.createdAt));
  const reports = await db
    .select()
    .from(marketplaceReviewReports)
    .orderBy(desc(marketplaceReviewReports.createdAt));
  const moderation = await db
    .select()
    .from(marketplaceReviewModerationEvents)
    .orderBy(desc(marketplaceReviewModerationEvents.createdAt));
  res.json(
    reviews.map((review) => ({
      ...ownReviewProjection(review),
      customerId: review.customerId,
      reports: reports.filter((report) => report.reviewId === review.id),
      moderationHistory: moderation.filter((event) => event.reviewId === review.id),
    })),
  );
});

router.patch("/admin/reviews/:reviewId/moderation", async (req, res) => {
  const admin = await requireAdminIdentity(req, res);
  if (!admin) return;
  const parsed = moderateReviewBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.flatten() });
    return;
  }
  const result = await db.transaction(async (tx) => {
    const [review] = await tx
      .update(marketplaceReviews)
      .set({
        hidden: parsed.data.hidden,
        hiddenAt: parsed.data.hidden ? new Date() : null,
        hiddenBy: parsed.data.hidden ? admin.userId : null,
        updatedAt: new Date(),
      })
      .where(eq(marketplaceReviews.id, req.params.reviewId))
      .returning();
    if (!review) return null;
    const [event] = await tx
      .insert(marketplaceReviewModerationEvents)
      .values({
        id: `MOD-${randomUUID()}`,
        reviewId: review.id,
        adminId: admin.userId,
        action: parsed.data.hidden ? "hidden" : "unhidden",
        note: parsed.data.note,
      })
      .returning();
    return { review, event };
  });
  if (!result) {
    res.status(404).json({ error: "Review not found" });
    return;
  }
  await refreshQualityHistory(
    result.review.subjectType as "provider" | "driver",
    result.review.subjectId,
    result.review.serviceType,
  );
  res.json({
    review: ownReviewProjection(result.review),
    moderationEvent: result.event,
  });
});

router.get("/admin/cases", async (req, res) => {
  if (!(await requireAdminIdentity(req, res))) return;
  const cases = await db
    .select()
    .from(marketplaceSupportCases)
    .orderBy(desc(marketplaceSupportCases.createdAt));
  const events = await db
    .select()
    .from(marketplaceSupportCaseEvents)
    .orderBy(marketplaceSupportCaseEvents.createdAt);
  const notes = await db
    .select()
    .from(marketplaceSupportCaseNotes)
    .orderBy(marketplaceSupportCaseNotes.createdAt);
  res.json(
    cases.map((item) => ({
      ...item,
      events: events.filter((event) => event.caseId === item.id),
      notes: notes.filter((note) => note.caseId === item.id),
    })),
  );
});

router.patch("/admin/cases/:caseId", async (req, res) => {
  const admin = await requireAdminIdentity(req, res);
  if (!admin) return;
  const parsed = caseUpdateBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.flatten() });
    return;
  }
  const result = await db.transaction(async (tx) => {
    const [existing] = await tx
      .select()
      .from(marketplaceSupportCases)
      .where(eq(marketplaceSupportCases.id, req.params.caseId));
    if (!existing) return null;
    const now = new Date();
    const [updated] = await tx
      .update(marketplaceSupportCases)
      .set({
        status: parsed.data.status,
        updatedAt: now,
        resolvedAt: parsed.data.status === "resolved" ? now : existing.resolvedAt,
        closedAt: parsed.data.status === "closed" ? now : existing.closedAt,
      })
      .where(eq(marketplaceSupportCases.id, existing.id))
      .returning();
    await tx.insert(marketplaceSupportCaseEvents).values({
      id: `CASE-EVT-${randomUUID()}`,
      caseId: existing.id,
      actorId: admin.userId,
      actorRole: "admin",
      fromStatus: existing.status,
      toStatus: updated.status,
      customerVisibleNote: parsed.data.customerVisibleNote || null,
    });
    if (parsed.data.internalNote) {
      await tx.insert(marketplaceSupportCaseNotes).values({
        id: `CASE-NOTE-${randomUUID()}`,
        caseId: existing.id,
        authorId: admin.userId,
        visibility: "internal",
        note: parsed.data.internalNote,
      });
    }
    return updated;
  });
  if (!result) {
    res.status(404).json({ error: "Case not found" });
    return;
  }
  res.json(result);
});

router.get("/admin/fraud-signals", async (req, res) => {
  if (!(await requireAdminIdentity(req, res))) return;
  res.json(
    await db
      .select()
      .from(marketplaceFraudSignals)
      .orderBy(desc(marketplaceFraudSignals.createdAt)),
  );
});

router.patch("/admin/fraud-signals/:signalId", async (req, res) => {
  const admin = await requireAdminIdentity(req, res);
  if (!admin) return;
  const parsed = signalUpdateBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.flatten() });
    return;
  }
  const [signal] = await db
    .update(marketplaceFraudSignals)
    .set({
      status: parsed.data.status,
      decisionNote: parsed.data.decisionNote,
      reviewedBy: admin.userId,
      reviewedAt: new Date(),
    })
    .where(eq(marketplaceFraudSignals.id, req.params.signalId))
    .returning();
  if (!signal) {
    res.status(404).json({ error: "Fraud signal not found" });
    return;
  }
  res.json(signal);
});

router.get("/admin/restrictions", async (req, res) => {
  if (!(await requireAdminIdentity(req, res))) return;
  res.json(
    await db
      .select()
      .from(marketplaceServiceRestrictions)
      .orderBy(desc(marketplaceServiceRestrictions.createdAt)),
  );
});

router.post("/admin/restrictions", async (req, res) => {
  const admin = await requireAdminIdentity(req, res);
  if (!admin) return;
  const parsed = restrictionBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.flatten() });
    return;
  }
  if (parsed.data.endsAt && parsed.data.endsAt <= (parsed.data.effectiveAt ?? new Date())) {
    res.status(400).json({ error: "Restriction end must follow its effective date" });
    return;
  }
  const [restriction] = await db
    .insert(marketplaceServiceRestrictions)
    .values({
      id: `REST-${randomUUID()}`,
      subjectType: parsed.data.subjectType,
      subjectId: parsed.data.subjectId,
      serviceType: parsed.data.serviceType,
      reason: parsed.data.reason,
      actorId: admin.userId,
      effectiveAt: parsed.data.effectiveAt ?? new Date(),
      endsAt: parsed.data.endsAt ?? null,
      reviewAt: parsed.data.reviewAt ?? null,
    })
    .returning();
  res.status(201).json(restriction);
});

router.patch("/admin/restrictions/:restrictionId/lift", async (req, res) => {
  const admin = await requireAdminIdentity(req, res);
  if (!admin) return;
  const parsed = liftRestrictionBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.flatten() });
    return;
  }
  const [restriction] = await db
    .update(marketplaceServiceRestrictions)
    .set({
      liftedAt: new Date(),
      liftedBy: admin.userId,
      liftReason: parsed.data.reason,
    })
    .where(
      and(
        eq(marketplaceServiceRestrictions.id, req.params.restrictionId),
        isNull(marketplaceServiceRestrictions.liftedAt),
      ),
    )
    .returning();
  if (!restriction) {
    res.status(404).json({ error: "Active restriction not found" });
    return;
  }
  res.json(restriction);
});

export default router;
