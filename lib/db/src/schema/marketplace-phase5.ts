import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  integer,
  index,
  jsonb,
  numeric,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
} from "drizzle-orm/pg-core";
import { createInsertSchema } from "drizzle-zod";
import { z } from "zod/v4";

export const MARKETPLACE_PHASE5_SERVICES = [
  "food",
  "rides",
  "pharmacy",
  "grocery",
  "parcel",
  "laundry",
  "trades",
  "shopping",
] as const;
export const MARKETPLACE_REVIEW_SUBJECT_TYPES = ["provider", "driver"] as const;
export const MARKETPLACE_CASE_STATUSES = [
  "open",
  "under_review",
  "waiting_for_customer",
  "waiting_for_provider",
  "resolved",
  "closed",
] as const;
export const MARKETPLACE_CASE_SEVERITIES = ["routine", "serious", "emergency"] as const;
export const MARKETPLACE_CASE_CATEGORIES = [
  "service_quality",
  "missing_incorrect_item",
  "late_delivery_service",
  "refund_cancellation_dispute",
  "provider_driver_conduct",
  "safety_concern",
  "payment_issue",
  "fraud_suspicious_activity",
  "other",
] as const;

const serviceCheck = (column: any, name: string) =>
  check(name, sql`${column} in ('food','rides','pharmacy','grocery','parcel','laundry','trades','shopping')`);

export const marketplaceReviews = pgTable(
  "marketplace_reviews",
  {
    id: text("id").primaryKey(),
    serviceType: text("service_type").notNull(),
    transactionType: text("transaction_type").notNull(),
    transactionId: text("transaction_id").notNull(),
    customerId: text("customer_id").notNull(),
    subjectType: text("subject_type").notNull(),
    subjectId: text("subject_id").notNull(),
    rating: integer("rating").notNull(),
    reviewText: text("review_text"),
    hidden: boolean("hidden").notNull().default(false),
    hiddenAt: timestamp("hidden_at", { withTimezone: true }),
    hiddenBy: text("hidden_by"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    transactionUnique: uniqueIndex("marketplace_reviews_transaction_unique").on(
      table.transactionType,
      table.transactionId,
    ),
    subjectIdx: index("marketplace_reviews_subject_idx").on(
      table.subjectType,
      table.subjectId,
      table.serviceType,
    ),
    serviceCheck: serviceCheck(table.serviceType, "marketplace_reviews_service_check"),
    transactionTypeCheck: check(
      "marketplace_reviews_transaction_type_check",
      sql`${table.transactionType} in ('order','ride')`,
    ),
    subjectTypeCheck: check(
      "marketplace_reviews_subject_type_check",
      sql`${table.subjectType} in ('provider','driver')`,
    ),
    ratingCheck: check(
      "marketplace_reviews_rating_check",
      sql`${table.rating} between 1 and 5`,
    ),
  }),
);

export const marketplaceReviewModerationEvents = pgTable(
  "marketplace_review_moderation_events",
  {
    id: text("id").primaryKey(),
    reviewId: text("review_id").notNull(),
    adminId: text("admin_id").notNull(),
    action: text("action").notNull(),
    note: text("note"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    reviewIdx: index("marketplace_review_moderation_events_review_idx").on(table.reviewId),
    actionCheck: check(
      "marketplace_review_moderation_events_action_check",
      sql`${table.action} in ('hidden','unhidden')`,
    ),
  }),
);

export const marketplaceReviewReports = pgTable(
  "marketplace_review_reports",
  {
    id: text("id").primaryKey(),
    reviewId: text("review_id").notNull(),
    reporterId: text("reporter_id").notNull(),
    reason: text("reason").notNull(),
    details: text("details"),
    status: text("status").notNull().default("open"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    resolvedAt: timestamp("resolved_at", { withTimezone: true }),
    resolvedBy: text("resolved_by"),
  },
  (table) => ({
    reporterUnique: uniqueIndex("marketplace_review_reports_reporter_unique").on(
      table.reviewId,
      table.reporterId,
    ),
    reviewIdx: index("marketplace_review_reports_review_idx").on(table.reviewId),
    statusCheck: check(
      "marketplace_review_reports_status_check",
      sql`${table.status} in ('open','reviewed','dismissed')`,
    ),
  }),
);

export const marketplaceQualityHistory = pgTable(
  "marketplace_quality_history",
  {
    id: text("id").primaryKey(),
    subjectType: text("subject_type").notNull(),
    subjectId: text("subject_id").notNull(),
    serviceType: text("service_type").notNull(),
    rollingAverageRating: numeric("rolling_average_rating", { precision: 4, scale: 2 }),
    completedReviewCount: integer("completed_review_count").notNull().default(0),
    recentTrend: jsonb("recent_trend"),
    complaintCount: integer("complaint_count").notNull().default(0),
    seriousComplaintCount: integer("serious_complaint_count").notNull().default(0),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    subjectUnique: uniqueIndex("marketplace_quality_history_subject_unique").on(
      table.subjectType,
      table.subjectId,
      table.serviceType,
    ),
    subjectTypeCheck: check(
      "marketplace_quality_history_subject_type_check",
      sql`${table.subjectType} in ('provider','driver')`,
    ),
    serviceCheck: serviceCheck(table.serviceType, "marketplace_quality_history_service_check"),
  }),
);

export const marketplaceSupportCases = pgTable(
  "marketplace_support_cases",
  {
    id: text("id").primaryKey(),
    customerId: text("customer_id").notNull(),
    serviceType: text("service_type").notNull(),
    transactionType: text("transaction_type"),
    transactionId: text("transaction_id"),
    // Explicit opt-in for a refund-only case, frozen to its original payment.
    // NULL preserves manual handling of all historical and general complaints.
    refundPaymentId: text("refund_payment_id"),
    providerId: text("provider_id"),
    driverId: text("driver_id"),
    category: text("category").notNull(),
    severity: text("severity").notNull().default("routine"),
    status: text("status").notNull().default("open"),
    customerSummary: text("customer_summary").notNull(),
    emergencyGuidanceAcknowledged: boolean("emergency_guidance_acknowledged").notNull().default(false),
    evidenceReferences: jsonb("evidence_references"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    resolvedAt: timestamp("resolved_at", { withTimezone: true }),
    closedAt: timestamp("closed_at", { withTimezone: true }),
  },
  (table) => ({
    customerIdx: index("marketplace_support_cases_customer_idx").on(table.customerId, table.createdAt),
    transactionIdx: index("marketplace_support_cases_transaction_idx").on(
      table.transactionType,
      table.transactionId,
    ),
    serviceCheck: serviceCheck(table.serviceType, "marketplace_support_cases_service_check"),
    transactionTypeCheck: check(
      "marketplace_support_cases_transaction_type_check",
      sql`${table.transactionType} is null or ${table.transactionType} in ('order','ride')`,
    ),
    categoryCheck: check(
      "marketplace_support_cases_category_check",
      sql`${table.category} in ('service_quality','missing_incorrect_item','late_delivery_service','refund_cancellation_dispute','provider_driver_conduct','safety_concern','payment_issue','fraud_suspicious_activity','other')`,
    ),
    severityCheck: check(
      "marketplace_support_cases_severity_check",
      sql`${table.severity} in ('routine','serious','emergency')`,
    ),
    statusCheck: check(
      "marketplace_support_cases_status_check",
      sql`${table.status} in ('open','under_review','waiting_for_customer','waiting_for_provider','resolved','closed')`,
    ),
  }),
);

export const marketplaceSupportCaseEvents = pgTable(
  "marketplace_support_case_events",
  {
    id: text("id").primaryKey(),
    caseId: text("case_id").notNull(),
    actorId: text("actor_id").notNull(),
    actorRole: text("actor_role").notNull(),
    fromStatus: text("from_status"),
    toStatus: text("to_status"),
    customerVisibleNote: text("customer_visible_note"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    caseIdx: index("marketplace_support_case_events_case_idx").on(table.caseId, table.createdAt),
  }),
);

export const marketplaceSupportCaseNotes = pgTable(
  "marketplace_support_case_notes",
  {
    id: text("id").primaryKey(),
    caseId: text("case_id").notNull(),
    authorId: text("author_id").notNull(),
    visibility: text("visibility").notNull().default("internal"),
    note: text("note").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    caseIdx: index("marketplace_support_case_notes_case_idx").on(table.caseId, table.createdAt),
    visibilityCheck: check(
      "marketplace_support_case_notes_visibility_check",
      sql`${table.visibility} in ('internal','customer','provider')`,
    ),
  }),
);

export const marketplaceFraudSignals = pgTable(
  "marketplace_fraud_signals",
  {
    id: text("id").primaryKey(),
    subjectType: text("subject_type").notNull(),
    subjectId: text("subject_id").notNull(),
    serviceType: text("service_type"),
    signalType: text("signal_type").notNull(),
    severity: text("severity").notNull().default("routine"),
    relatedCaseId: text("related_case_id"),
    privateDetails: text("private_details").notNull(),
    status: text("status").notNull().default("open"),
    decisionNote: text("decision_note"),
    reviewedBy: text("reviewed_by"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    reviewedAt: timestamp("reviewed_at", { withTimezone: true }),
  },
  (table) => ({
    subjectIdx: index("marketplace_fraud_signals_subject_idx").on(table.subjectType, table.subjectId),
    subjectTypeCheck: check(
      "marketplace_fraud_signals_subject_type_check",
      sql`${table.subjectType} in ('customer','provider','driver')`,
    ),
    serviceCheck: check(
      "marketplace_fraud_signals_service_check",
      sql`${table.serviceType} is null or ${table.serviceType} in ('food','rides','pharmacy','grocery','parcel','laundry','trades','shopping')`,
    ),
    severityCheck: check(
      "marketplace_fraud_signals_severity_check",
      sql`${table.severity} in ('routine','serious','emergency')`,
    ),
    statusCheck: check(
      "marketplace_fraud_signals_status_check",
      sql`${table.status} in ('open','reviewed','dismissed','actioned')`,
    ),
  }),
);

export const marketplaceServiceRestrictions = pgTable(
  "marketplace_service_restrictions",
  {
    id: text("id").primaryKey(),
    subjectType: text("subject_type").notNull(),
    subjectId: text("subject_id").notNull(),
    serviceType: text("service_type").notNull(),
    reason: text("reason").notNull(),
    actorId: text("actor_id").notNull(),
    effectiveAt: timestamp("effective_at", { withTimezone: true }).notNull().defaultNow(),
    endsAt: timestamp("ends_at", { withTimezone: true }),
    reviewAt: timestamp("review_at", { withTimezone: true }),
    liftedAt: timestamp("lifted_at", { withTimezone: true }),
    liftedBy: text("lifted_by"),
    liftReason: text("lift_reason"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    activeSubjectIdx: index("marketplace_service_restrictions_active_idx").on(
      table.subjectType,
      table.subjectId,
      table.serviceType,
      table.effectiveAt,
    ),
    subjectTypeCheck: check(
      "marketplace_service_restrictions_subject_type_check",
      sql`${table.subjectType} in ('provider','driver')`,
    ),
    serviceCheck: serviceCheck(table.serviceType, "marketplace_service_restrictions_service_check"),
  }),
);

export const insertMarketplaceReviewSchema = createInsertSchema(marketplaceReviews).omit({
  createdAt: true,
  updatedAt: true,
});
export type InsertMarketplaceReview = z.infer<typeof insertMarketplaceReviewSchema>;
