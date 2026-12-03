import { randomUUID } from "node:crypto";
import { and, desc, eq, gt, isNull, lte, or, sql } from "drizzle-orm";
import {
  db,
  marketplaceFraudSignals,
  marketplacePaymentAttempts,
  marketplacePaymentDisputes,
  marketplaceQualityHistory,
  marketplaceReviews,
  marketplaceServiceRestrictions,
  marketplaceSupportCases,
} from "@workspace/db";

export const PREMIUM_QUALITY_RATING_THRESHOLD = 4.8;
export const DEVELOPMENT_PREMIUM_MIN_COMPLETED_REVIEWS = 20;

export function getPremiumQualityPolicy() {
  const configured = process.env.NABYA_PREMIUM_MIN_COMPLETED_REVIEWS;
  const parsed = configured == null ? null : Number(configured);
  const minimumCompletedReviews =
    Number.isInteger(parsed) && parsed! > 0
      ? parsed!
      : process.env.NODE_ENV === "production"
        ? null
        : DEVELOPMENT_PREMIUM_MIN_COMPLETED_REVIEWS;
  return {
    ratingThreshold: PREMIUM_QUALITY_RATING_THRESHOLD,
    minimumCompletedReviews,
    enforced: minimumCompletedReviews != null,
  };
}

export async function meetsPremiumQualityThreshold(driverId: string) {
  const policy = getPremiumQualityPolicy();
  if (!policy.enforced || policy.minimumCompletedReviews == null) return true;
  const [history] = await db
    .select()
    .from(marketplaceQualityHistory)
    .where(
      and(
        eq(marketplaceQualityHistory.subjectType, "driver"),
        eq(marketplaceQualityHistory.subjectId, driverId),
        eq(marketplaceQualityHistory.serviceType, "rides"),
      ),
    );
  if (!history || history.completedReviewCount < policy.minimumCompletedReviews) {
    return true;
  }
  return (
    history.rollingAverageRating != null &&
    Number(history.rollingAverageRating) >= policy.ratingThreshold
  );
}

export async function isSubjectServiceRestricted(
  subjectType: "provider" | "driver",
  subjectId: string,
  serviceType: string,
  now = new Date(),
) {
  const [restriction] = await db
    .select({ id: marketplaceServiceRestrictions.id })
    .from(marketplaceServiceRestrictions)
    .where(
      and(
        eq(marketplaceServiceRestrictions.subjectType, subjectType),
        eq(marketplaceServiceRestrictions.subjectId, subjectId),
        eq(marketplaceServiceRestrictions.serviceType, serviceType),
        isNull(marketplaceServiceRestrictions.liftedAt),
        lte(marketplaceServiceRestrictions.effectiveAt, now),
        or(
          isNull(marketplaceServiceRestrictions.endsAt),
          gt(marketplaceServiceRestrictions.endsAt, now),
        ),
      ),
    )
    .limit(1);
  return Boolean(restriction);
}

export async function refreshQualityHistory(
  subjectType: "provider" | "driver",
  subjectId: string,
  serviceType: string,
) {
  const eligibleReviews = await db
    .select({
      rating: marketplaceReviews.rating,
      createdAt: marketplaceReviews.createdAt,
    })
    .from(marketplaceReviews)
    .where(
      and(
        eq(marketplaceReviews.subjectType, subjectType),
        eq(marketplaceReviews.subjectId, subjectId),
        eq(marketplaceReviews.serviceType, serviceType),
        eq(marketplaceReviews.hidden, false),
      ),
    )
    .orderBy(desc(marketplaceReviews.createdAt));
  const [complaints] = await db
    .select({
      count: sql<number>`count(*)::int`,
      serious: sql<number>`count(*) filter (where ${marketplaceSupportCases.severity} in ('serious','emergency'))::int`,
    })
    .from(marketplaceSupportCases)
    .where(
      and(
        eq(marketplaceSupportCases.serviceType, serviceType),
        subjectType === "provider"
          ? eq(marketplaceSupportCases.providerId, subjectId)
          : eq(marketplaceSupportCases.driverId, subjectId),
      ),
    );
  const average =
    eligibleReviews.length === 0
      ? null
      : eligibleReviews.reduce((sum, review) => sum + review.rating, 0) /
        eligibleReviews.length;
  const recentTrend = eligibleReviews.slice(0, 10).map((review) => ({
    rating: review.rating,
    createdAt: review.createdAt.toISOString(),
  }));
  await db
    .insert(marketplaceQualityHistory)
    .values({
      id: `QH-${randomUUID()}`,
      subjectType,
      subjectId,
      serviceType,
      rollingAverageRating: average == null ? null : average.toFixed(2),
      completedReviewCount: eligibleReviews.length,
      recentTrend,
      complaintCount: complaints?.count ?? 0,
      seriousComplaintCount: complaints?.serious ?? 0,
      updatedAt: new Date(),
    })
    .onConflictDoUpdate({
      target: [
        marketplaceQualityHistory.subjectType,
        marketplaceQualityHistory.subjectId,
        marketplaceQualityHistory.serviceType,
      ],
      set: {
        rollingAverageRating: average == null ? null : average.toFixed(2),
        completedReviewCount: eligibleReviews.length,
        recentTrend,
        complaintCount: complaints?.count ?? 0,
        seriousComplaintCount: complaints?.serious ?? 0,
        updatedAt: new Date(),
      },
    });
}

export async function recordFraudSignal(input: {
  subjectType: "customer" | "provider" | "driver";
  subjectId: string;
  serviceType?: string | null;
  signalType: string;
  severity?: "routine" | "serious" | "emergency";
  relatedCaseId?: string | null;
  privateDetails: string;
}) {
  await db.insert(marketplaceFraudSignals).values({
    id: `RISK-${randomUUID()}`,
    subjectType: input.subjectType,
    subjectId: input.subjectId,
    serviceType: input.serviceType ?? null,
    signalType: input.signalType,
    severity: input.severity ?? "routine",
    relatedCaseId: input.relatedCaseId ?? null,
    privateDetails: input.privateDetails,
    status: "open",
  });
}

export async function recordCaseRiskSignals(input: {
  caseId: string;
  customerId: string;
  serviceType: string;
  category: string;
  severity: string;
  providerId?: string | null;
  driverId?: string | null;
}) {
  const [counts] = await db
    .select({
      refundCases: sql<number>`count(*) filter (where ${marketplaceSupportCases.category} = 'refund_cancellation_dispute')::int`,
      seriousCases: sql<number>`count(*) filter (where ${marketplaceSupportCases.severity} in ('serious','emergency'))::int`,
    })
    .from(marketplaceSupportCases)
    .where(eq(marketplaceSupportCases.customerId, input.customerId));
  if ((counts?.refundCases ?? 0) >= 3) {
    await recordFraudSignal({
      subjectType: "customer",
      subjectId: input.customerId,
      serviceType: input.serviceType,
      signalType: "repeated_refund_chargeback_complaints",
      relatedCaseId: input.caseId,
      privateDetails:
        "Advisory signal: three or more refund/cancellation complaints. Admin review is required; this is not proof of fraud.",
    });
  }
  if ((counts?.seriousCases ?? 0) >= 2) {
    await recordFraudSignal({
      subjectType: input.providerId ? "provider" : input.driverId ? "driver" : "customer",
      subjectId: input.providerId ?? input.driverId ?? input.customerId,
      serviceType: input.serviceType,
      signalType: "multiple_serious_complaints",
      severity: "serious",
      relatedCaseId: input.caseId,
      privateDetails:
        "Advisory signal: multiple serious or emergency complaints over time. No automatic restriction was applied.",
    });
  }
  const [paymentPattern] = await db
    .select({
      failed: sql<number>`count(*) filter (where ${marketplacePaymentAttempts.status} in ('failed','cancelled'))::int`,
    })
    .from(marketplacePaymentAttempts)
    .where(eq(marketplacePaymentAttempts.customerId, input.customerId));
  const [disputed] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(marketplacePaymentDisputes)
    .innerJoin(
      marketplacePaymentAttempts,
      eq(marketplacePaymentAttempts.id, marketplacePaymentDisputes.paymentId),
    )
    .where(eq(marketplacePaymentAttempts.customerId, input.customerId));
  if ((paymentPattern?.failed ?? 0) + (disputed?.count ?? 0) >= 3) {
    await recordFraudSignal({
      subjectType: "customer",
      subjectId: input.customerId,
      serviceType: input.serviceType,
      signalType: "repeated_failed_or_disputed_payments",
      relatedCaseId: input.caseId,
      privateDetails:
        "Advisory signal derived from authoritative failed/cancelled payment attempts and disputes. No automatic account action was taken.",
    });
  }
}