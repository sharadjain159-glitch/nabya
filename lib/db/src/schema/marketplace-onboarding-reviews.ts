import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import {
  check,
  index,
  jsonb,
  pgTable,
  text,
  timestamp,
} from "drizzle-orm/pg-core";

export type MarketplaceComplianceEvidenceReference = {
  check: string;
  reference: string;
  jurisdiction?: string;
  expiresAt?: string;
};

export const marketplaceOnboardingReviews = pgTable(
  "marketplace_onboarding_reviews",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => `onboarding-review-${randomUUID()}`),
    subjectType: text("subject_type").notNull(),
    subjectId: text("subject_id").notNull(),
    reviewerClerkUserId: text("reviewer_clerk_user_id").notNull(),
    decision: text("decision").notNull(),
    reason: text("reason").notNull(),
    serviceScopes: jsonb("service_scopes").$type<string[]>().notNull(),
    checklist: jsonb("checklist").$type<string[]>().notNull(),
    evidenceReferences: jsonb("evidence_references")
      .$type<MarketplaceComplianceEvidenceReference[]>()
      .notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => ({
    subjectCreatedAtIdx: index(
      "marketplace_onboarding_reviews_subject_created_at_idx",
    ).on(table.subjectType, table.subjectId, table.createdAt),
    subjectTypeCheck: check(
      "marketplace_onboarding_reviews_subject_type_check",
      sql`${table.subjectType} in ('provider', 'courier')`,
    ),
    decisionCheck: check(
      "marketplace_onboarding_reviews_decision_check",
      sql`${table.decision} in ('approve', 'reject')`,
    ),
  }),
);

export type MarketplaceOnboardingReview =
  typeof marketplaceOnboardingReviews.$inferSelect;