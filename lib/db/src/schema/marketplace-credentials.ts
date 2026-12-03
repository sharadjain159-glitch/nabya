import { sql, desc } from "drizzle-orm";
import {
  check,
  date,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
} from "drizzle-orm/pg-core";
import { createInsertSchema } from "drizzle-zod";
import { z } from "zod/v4";

/**
 * Phase 3 credential evidence is deliberately independent of a provider or
 * courier table.  A subject can be a migrated/legacy account, so the
 * subjectId is polymorphic and must not have an FK to either profile table.
 *
 * The number, document reference and review notes are private fields.  API
 * projections must explicitly omit them rather than serialising this row.
 */
export const MARKETPLACE_CREDENTIAL_SERVICES = [
  "food",
  "rides",
  "pharmacy",
  "grocery",
  "parcel",
  "laundry",
  "trades",
  "shopping",
] as const;

export const MARKETPLACE_CREDENTIAL_SUBJECT_TYPES = ["provider", "courier"] as const;
export const MARKETPLACE_CREDENTIAL_LIFECYCLES = [
  "submitted",
  "under_review",
  "verified",
  "more_information_required",
  "rejected",
  "expired",
  "superseded",
] as const;

export const marketplaceCredentialRecords = pgTable(
  "marketplace_credential_records",
  {
    id: text("id").primaryKey(),
    subjectType: text("subject_type").notNull(),
    subjectId: text("subject_id").notNull(),
    accountUserId: text("account_user_id").notNull(),
    service: text("service").notNull(),
    credentialType: text("credential_type").notNull(),
    /**
     * NULL is the legacy Phase 3 framework.  A subject/service only enters
     * Phase 6 when a new row explicitly carries "phase6"; this preserves
     * historical rows and their existing eligibility semantics.
     */
    frameworkVersion: text("framework_version"),
    jurisdiction: text("jurisdiction"),
    issuingAuthority: text("issuing_authority"),
    // Private by policy: never include in owner/public projections.
    credentialNumber: text("credential_number"),
    insuranceProviderName: text("insurance_provider_name"),
    insurancePolicyReference: text("insurance_policy_reference"),
    insuranceCoverageType: text("insurance_coverage_type"),
    insuranceCoverageLimit: text("insurance_coverage_limit"),
    insuranceMetadata: jsonb("insurance_metadata").$type<
      Record<string, unknown>
    >(),
    issueDate: date("issue_date", { mode: "string" }).notNull(),
    expiryDate: date("expiry_date", { mode: "string" }).notNull(),
    // Private object-storage reference, if this credential has an upload.
    documentReference: text("document_reference"),
    lifecycle: text("lifecycle").notNull().default("submitted"),
    submittedAt: timestamp("submitted_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    decidedAt: timestamp("decided_at", { withTimezone: true }),
    decidedByUserId: text("decided_by_user_id"),
    privateReviewNotes: text("private_review_notes"),
    // Structured, private evidence attributes (for example trade category).
    privateMetadata: jsonb("private_metadata").$type<Record<string, unknown>>(),
    reviewReminderDate: date("review_reminder_date", { mode: "string" }),
    supersedesCredentialId: text("supersedes_credential_id"),
    version: integer("version").notNull().default(1),
    reminder30DueAt: timestamp("reminder_30_due_at", { withTimezone: true }),
    reminder30RecordedAt: timestamp("reminder_30_recorded_at", {
      withTimezone: true,
    }),
    reminder7DueAt: timestamp("reminder_7_due_at", { withTimezone: true }),
    reminder7RecordedAt: timestamp("reminder_7_recorded_at", {
      withTimezone: true,
    }),
    retainedUntil: timestamp("retained_until", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => ({
    subjectServiceIdx: index("marketplace_credential_subject_service_idx").on(
      table.subjectType,
      table.subjectId,
      table.service,
      desc(table.createdAt),
    ),
    frameworkSubjectServiceIdx: index(
      "marketplace_credential_framework_subject_service_idx",
    ).on(
      table.frameworkVersion,
      table.subjectType,
      table.subjectId,
      table.service,
      desc(table.createdAt),
    ),
    ownerIdx: index("marketplace_credential_account_user_idx").on(
      table.accountUserId,
      desc(table.createdAt),
    ),
    expiryIdx: index("marketplace_credential_expiry_idx").on(table.expiryDate),
    reviewReminderIdx: index("marketplace_credential_review_reminder_idx").on(
      table.reviewReminderDate,
    ),
    lifecycleIdx: index("marketplace_credential_lifecycle_idx").on(
      table.lifecycle,
      table.expiryDate,
    ),
    supersedesFk: foreignKey({
      name: "marketplace_credential_supersedes_fk",
      columns: [table.supersedesCredentialId],
      foreignColumns: [table.id],
    }).onDelete("restrict"),
    subjectTypeCheck: check(
      "marketplace_credential_subject_type_check",
      sql`${table.subjectType} in ('provider', 'courier')`,
    ),
    serviceCheck: check(
      "marketplace_credential_service_check",
      sql`${table.service} in ('food', 'rides', 'pharmacy', 'grocery', 'parcel', 'laundry', 'trades', 'shopping')`,
    ),
    lifecycleCheck: check(
      "marketplace_credential_lifecycle_check",
      sql`${table.lifecycle} in ('submitted', 'under_review', 'verified', 'more_information_required', 'rejected', 'expired', 'superseded')`,
    ),
    datesCheck: check(
      "marketplace_credential_dates_check",
      sql`${table.expiryDate} >= ${table.issueDate}`,
    ),
    versionCheck: check(
      "marketplace_credential_version_check",
      sql`${table.version} >= 1`,
    ),
    frameworkVersionCheck: check(
      "marketplace_credential_framework_version_check",
      sql`${table.frameworkVersion} is null or ${table.frameworkVersion} in ('phase3', 'phase6')`,
    ),
    decisionChronologyCheck: check(
      "marketplace_credential_decision_chronology_check",
      sql`${table.decidedAt} is null or ${table.decidedAt} >= ${table.submittedAt}`,
    ),
    reminderChronologyCheck: check(
      "marketplace_credential_reminder_chronology_check",
      sql`(${table.reminder30RecordedAt} is null or ${table.reminder30DueAt} is null or ${table.reminder30RecordedAt} >= ${table.reminder30DueAt}) and (${table.reminder7RecordedAt} is null or ${table.reminder7DueAt} is null or ${table.reminder7RecordedAt} >= ${table.reminder7DueAt})`,
    ),
  }),
);

export const marketplaceCredentialAuditEvents = pgTable(
  "marketplace_credential_audit_events",
  {
    id: text("id").primaryKey(),
    credentialId: text("credential_id").notNull(),
    subjectType: text("subject_type").notNull(),
    subjectId: text("subject_id").notNull(),
    service: text("service").notNull(),
    eventType: text("event_type").notNull(),
    fromLifecycle: text("from_lifecycle"),
    toLifecycle: text("to_lifecycle").notNull(),
    actorUserId: text("actor_user_id").notNull(),
    // Snapshots are retained for audit and are not an API response object.
    snapshot: jsonb("snapshot").$type<Record<string, unknown>>().notNull(),
    occurredAt: timestamp("occurred_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    retainedUntil: timestamp("retained_until", { withTimezone: true }).notNull(),
  },
  (table) => ({
    credentialOccurredAtIdx: index(
      "marketplace_credential_audit_credential_occurred_at_idx",
    ).on(table.credentialId, desc(table.occurredAt)),
    subjectOccurredAtIdx: index(
      "marketplace_credential_audit_subject_occurred_at_idx",
    ).on(table.subjectType, table.subjectId, desc(table.occurredAt)),
    // A credential receives at most one event for each reminder window.  This
    // makes retries safe without claiming that a notification was delivered.
    reminder30EventOnceIdx: uniqueIndex(
      "marketplace_credential_audit_reminder_30_once_idx",
    )
      .on(table.credentialId)
      .where(sql`${table.eventType} = 'reminder_30_day'`),
    reminder7EventOnceIdx: uniqueIndex(
      "marketplace_credential_audit_reminder_7_once_idx",
    )
      .on(table.credentialId)
      .where(sql`${table.eventType} = 'reminder_7_day'`),
    expiryEventOnceIdx: uniqueIndex(
      "marketplace_credential_audit_expiry_once_idx",
    )
      .on(table.credentialId)
      .where(sql`${table.eventType} = 'expired'`),
    credentialFk: foreignKey({
      name: "marketplace_credential_audit_credential_fk",
      columns: [table.credentialId],
      foreignColumns: [marketplaceCredentialRecords.id],
    }).onDelete("restrict"),
    subjectTypeCheck: check(
      "marketplace_credential_audit_subject_type_check",
      sql`${table.subjectType} in ('provider', 'courier')`,
    ),
    serviceCheck: check(
      "marketplace_credential_audit_service_check",
      sql`${table.service} in ('food', 'rides', 'pharmacy', 'grocery', 'parcel', 'laundry', 'trades', 'shopping')`,
    ),
    eventTypeCheck: check(
      "marketplace_credential_audit_event_type_check",
      sql`${table.eventType} in ('submitted', 'reviewed', 'superseded', 'reopened', 'expired', 'reminder_30_day', 'reminder_7_day')`,
    ),
    lifecycleCheck: check(
      "marketplace_credential_audit_lifecycle_check",
      sql`(${table.fromLifecycle} is null or ${table.fromLifecycle} in ('submitted', 'under_review', 'verified', 'more_information_required', 'rejected', 'expired', 'superseded')) and ${table.toLifecycle} in ('submitted', 'under_review', 'verified', 'more_information_required', 'rejected', 'expired', 'superseded')`,
    ),
  }),
);

export const insertMarketplaceCredentialRecordSchema =
  createInsertSchema(marketplaceCredentialRecords).omit({
    createdAt: true,
    updatedAt: true,
  });
export const insertMarketplaceCredentialAuditEventSchema =
  createInsertSchema(marketplaceCredentialAuditEvents);

export type InsertMarketplaceCredentialRecord = z.infer<
  typeof insertMarketplaceCredentialRecordSchema
>;
export type MarketplaceCredentialRecord =
  typeof marketplaceCredentialRecords.$inferSelect;
export type InsertMarketplaceCredentialAuditEvent = z.infer<
  typeof insertMarketplaceCredentialAuditEventSchema
>;
export type MarketplaceCredentialAuditEvent =
  typeof marketplaceCredentialAuditEvents.$inferSelect;