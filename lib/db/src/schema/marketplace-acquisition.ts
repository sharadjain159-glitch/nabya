import { sql } from "drizzle-orm";
import { boolean, check, index, jsonb, pgTable, text, timestamp, uniqueIndex } from "drizzle-orm/pg-core";
import { createInsertSchema } from "drizzle-zod";
import { z } from "zod/v4";

/**
 * This is deliberately separate from operational provider/courier records.
 * A lead is only a pre-onboarding acquisition record and never grants ownership
 * or changes an existing account's review, activation, or Stripe state.
 */
export const marketplaceAcquisitionLeads = pgTable(
  "marketplace_acquisition_leads",
  {
    id: text("id").primaryKey(),
    category: text("category").notNull(),
    stage: text("stage").notNull().default("new_lead"),
    source: text("source").notNull(),
    businessName: text("business_name").notNull(),
    contactName: text("contact_name"),
    email: text("email"),
    phone: text("phone"),
    website: text("website"),
    abn: text("abn"),
    suburb: text("suburb"),
    city: text("city"),
    state: text("state"),
    description: text("description"),
    independentProviderAcknowledged: boolean("independent_provider_acknowledged").notNull().default(false),
    requestedInformation: jsonb("requested_information").$type<string[]>().notNull().default([]),
    nextStep: text("next_step"),
    pendingLegalConfirmation: boolean("pending_legal_confirmation").notNull().default(true),
    normalizedName: text("normalized_name").notNull(),
    normalizedEmail: text("normalized_email"),
    normalizedPhone: text("normalized_phone"),
    normalizedWebsite: text("normalized_website"),
    notes: text("notes"),
    lastContactAt: timestamp("last_contact_at", { withTimezone: true }),
    nextContactAt: timestamp("next_contact_at", { withTimezone: true }),
    linkedClerkUserId: text("linked_clerk_user_id"),
    linkedProviderId: text("linked_provider_id"),
    linkedDriverId: text("linked_driver_id"),
    // Only an admin can approve the separate courier/driver onboarding track.
    driverEligibilityApprovedAt: timestamp("driver_eligibility_approved_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    // Contact identifiers are indexed rather than globally unique: franchises
    // and legitimate multi-location businesses can share them. Creation uses an
    // advisory transaction lock plus an OR lookup for race-safe deduplication.
    contactIndex: index("marketplace_acquisition_leads_contact_idx").on(table.normalizedEmail, table.normalizedPhone, table.normalizedWebsite),
    nameLocationUnique: uniqueIndex("marketplace_acquisition_leads_name_location_uq").on(table.normalizedName, table.city, table.state),
    clerkUserUnique: uniqueIndex("marketplace_acquisition_leads_clerk_user_uq")
      .on(table.linkedClerkUserId),
    stageIndex: index("marketplace_acquisition_leads_stage_created_idx").on(
      table.stage,
      table.createdAt,
    ),
    categoryCheck: check("marketplace_acquisition_leads_category_check", sql`${table.category} in ('food','pharmacy','grocery','parcel','laundry','trades','shopping','rides')`),
    stageCheck: check("marketplace_acquisition_leads_stage_check", sql`${table.stage} in ('new_lead','ready_to_contact','contacted','replied','interested','application_started','information_submitted','under_review','more_information_required','approved','active','declined','not_interested','rejected','suspended','deactivated')`),
  }),
);

export const marketplaceAcquisitionLeadActivities = pgTable(
  "marketplace_acquisition_lead_activities",
  {
    id: text("id").primaryKey(),
    leadId: text("lead_id").notNull().references(() => marketplaceAcquisitionLeads.id, { onDelete: "cascade" }),
    activityType: text("activity_type").notNull(),
    previousStage: text("previous_stage"),
    stage: text("stage"),
    actorType: text("actor_type").notNull(),
    actorClerkUserId: text("actor_clerk_user_id"),
    details: jsonb("details").$type<Record<string, unknown>>(),
    occurredAt: timestamp("occurred_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    leadOccurredIndex: index("marketplace_acquisition_activity_lead_occurred_idx").on(
      table.leadId,
      table.occurredAt,
    ),
    actorCheck: check("marketplace_acquisition_activity_actor_check", sql`${table.actorType} in ('public','applicant','admin','system')`),
  }),
);

export const marketplaceAcquisitionSupportCases = pgTable(
  "marketplace_acquisition_support_cases",
  {
    id: text("id").primaryKey(),
    leadId: text("lead_id").notNull().references(() => marketplaceAcquisitionLeads.id, { onDelete: "cascade" }),
    status: text("status").notNull().default("open"),
    subject: text("subject").notNull(),
    createdByClerkUserId: text("created_by_clerk_user_id").notNull(),
    resolvedAt: timestamp("resolved_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    leadStatusIndex: index("marketplace_acquisition_cases_lead_status_idx").on(
      table.leadId,
      table.status,
    ),
    statusCheck: check("marketplace_acquisition_cases_status_check", sql`${table.status} in ('open','in_progress','resolved')`),
  }),
);

export const marketplaceAcquisitionSupportMessages = pgTable(
  "marketplace_acquisition_support_messages",
  {
    id: text("id").primaryKey(),
    caseId: text("case_id").notNull().references(() => marketplaceAcquisitionSupportCases.id, { onDelete: "cascade" }),
    body: text("body").notNull(),
    authorType: text("author_type").notNull(),
    authorClerkUserId: text("author_clerk_user_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    caseCreatedIndex: index("marketplace_acquisition_messages_case_created_idx").on(
      table.caseId,
      table.createdAt,
    ),
    authorCheck: check("marketplace_acquisition_messages_author_check", sql`${table.authorType} in ('applicant','admin','system')`),
  }),
);

export const insertMarketplaceAcquisitionLeadSchema = createInsertSchema(
  marketplaceAcquisitionLeads,
).omit({ createdAt: true, updatedAt: true });
export const insertMarketplaceAcquisitionLeadActivitySchema = createInsertSchema(
  marketplaceAcquisitionLeadActivities,
).omit({ occurredAt: true });
export const insertMarketplaceAcquisitionSupportCaseSchema = createInsertSchema(
  marketplaceAcquisitionSupportCases,
).omit({ createdAt: true, updatedAt: true });
export const insertMarketplaceAcquisitionSupportMessageSchema = createInsertSchema(
  marketplaceAcquisitionSupportMessages,
).omit({ createdAt: true });

export type MarketplaceAcquisitionLead =
  typeof marketplaceAcquisitionLeads.$inferSelect;
export type MarketplaceAcquisitionLeadActivity =
  typeof marketplaceAcquisitionLeadActivities.$inferSelect;
export type MarketplaceAcquisitionSupportCase =
  typeof marketplaceAcquisitionSupportCases.$inferSelect;
export type MarketplaceAcquisitionSupportMessage =
  typeof marketplaceAcquisitionSupportMessages.$inferSelect;
export type InsertMarketplaceAcquisitionLead = z.infer<
  typeof insertMarketplaceAcquisitionLeadSchema
>;