import {
  check,
  date,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
} from "drizzle-orm/pg-core";
import { desc, sql } from "drizzle-orm";
import { createInsertSchema } from "drizzle-zod";
import { z } from "zod/v4";
import { marketplaceDriverProfiles } from "./marketplace-driver-profiles";

export const marketplaceWorkerInsuranceEvidence = pgTable(
  "marketplace_worker_insurance_evidence",
  {
    id: text("id").notNull().unique(),
    driverId: text("driver_id")
      .notNull()
      .references(() => marketplaceDriverProfiles.driverId, {
        onDelete: "restrict",
      }),
    coverageType: text("coverage_type").notNull().default("personal_accident"),
    providerName: text("provider_name").notNull(),
    policyReference: text("policy_reference").notNull(),
    coverageStartDate: date("coverage_start_date", { mode: "string" }).notNull(),
    coverageExpiryDate: date("coverage_expiry_date", { mode: "string" }).notNull(),
    documentReference: text("document_reference").notNull(),
    documentName: text("document_name").notNull(),
    documentContentType: text("document_content_type").notNull(),
    documentSizeBytes: integer("document_size_bytes"),
    documentChecksum: text("document_checksum"),
    status: text("status").notNull().default("submitted"),
    submittedByUserId: text("submitted_by_user_id").notNull(),
    submittedAt: timestamp("submitted_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    verifiedAt: timestamp("verified_at", { withTimezone: true }),
    verifiedByUserId: text("verified_by_user_id"),
    verificationNotes: text("verification_notes"),
    rejectionReason: text("rejection_reason"),
    supersedesEvidenceId: text("supersedes_evidence_id"),
    supersededAt: timestamp("superseded_at", { withTimezone: true }),
    expiryReminder30DueAt: timestamp("expiry_reminder_30_due_at", {
      withTimezone: true,
    }),
    expiryReminder30SentAt: timestamp("expiry_reminder_30_sent_at", {
      withTimezone: true,
    }),
    expiryReminder7DueAt: timestamp("expiry_reminder_7_due_at", {
      withTimezone: true,
    }),
    expiryReminder7SentAt: timestamp("expiry_reminder_7_sent_at", {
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
    driverCreatedAtIdx: index(
      "marketplace_worker_insurance_driver_created_at_idx",
    ).on(
      table.driverId,
      desc(table.createdAt),
    ),
    expiryIdx: index("marketplace_worker_insurance_expiry_idx").on(
      table.coverageExpiryDate,
    ),
    evidenceDriverIdPrimaryKey: primaryKey({
      name: "marketplace_worker_insurance_evidence_pkey",
      columns: [table.id, table.driverId],
    }),
    supersedesSameWorkerFk: foreignKey({
      name: "marketplace_worker_insurance_supersedes_same_worker_fk",
      columns: [table.supersedesEvidenceId, table.driverId],
      foreignColumns: [table.id, table.driverId],
    }).onDelete("restrict"),
    coverageTypeCheck: check(
      "marketplace_worker_insurance_coverage_type_check",
      sql`${table.coverageType} = 'personal_accident'`,
    ),
    statusCheck: check(
      "marketplace_worker_insurance_status_check",
      sql`${table.status} in ('submitted', 'under_review', 'verified', 'rejected', 'expired', 'superseded', 'unable_to_verify')`,
    ),
    documentSizeCheck: check(
      "marketplace_worker_insurance_document_size_check",
      sql`${table.documentSizeBytes} is null or ${table.documentSizeBytes} >= 0`,
    ),
    coverageDatesCheck: check(
      "marketplace_worker_insurance_coverage_dates_check",
      sql`${table.coverageExpiryDate} >= ${table.coverageStartDate}`,
    ),
    eventChronologyCheck: check(
      "marketplace_worker_insurance_event_chronology_check",
      sql`(${table.verifiedAt} is null or ${table.verifiedAt} >= ${table.submittedAt}) and (${table.supersededAt} is null or ${table.supersededAt} >= ${table.submittedAt})`,
    ),
  }),
);

export const marketplaceWorkerInsuranceAuditEvents = pgTable(
  "marketplace_worker_insurance_audit_events",
  {
    id: text("id").primaryKey(),
    evidenceId: text("evidence_id").notNull(),
    driverId: text("driver_id")
      .notNull()
      .references(() => marketplaceDriverProfiles.driverId, {
        onDelete: "restrict",
      }),
    eventType: text("event_type").notNull(),
    fromStatus: text("from_status"),
    toStatus: text("to_status").notNull(),
    actorUserId: text("actor_user_id").notNull(),
    notes: text("notes"),
    snapshot: jsonb("snapshot").$type<Record<string, unknown>>().notNull(),
    occurredAt: timestamp("occurred_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    retainedUntil: timestamp("retained_until", { withTimezone: true }).notNull(),
  },
  (table) => ({
    evidenceIdOccurredAtIdx: index(
      "marketplace_worker_insurance_audit_evidence_occurred_at_idx",
    ).on(
      table.evidenceId,
      desc(table.occurredAt),
    ),
    driverOccurredAtIdx: index(
      "marketplace_worker_insurance_audit_driver_occurred_at_idx",
    ).on(
      table.driverId,
      desc(table.occurredAt),
    ),
    evidenceSameWorkerFk: foreignKey({
      name: "marketplace_worker_insurance_audit_evidence_same_worker_fk",
      columns: [table.evidenceId, table.driverId],
      foreignColumns: [
        marketplaceWorkerInsuranceEvidence.id,
        marketplaceWorkerInsuranceEvidence.driverId,
      ],
    }).onDelete("restrict"),
    eventTypeCheck: check(
      "marketplace_worker_insurance_audit_event_type_check",
      sql`${table.eventType} in ('submitted', 'reviewed', 'superseded', 'reminder_sent')`,
    ),
    statusCheck: check(
      "marketplace_worker_insurance_audit_status_check",
      sql`(${table.fromStatus} is null or ${table.fromStatus} in ('submitted', 'under_review', 'verified', 'rejected', 'expired', 'superseded', 'unable_to_verify')) and ${table.toStatus} in ('submitted', 'under_review', 'verified', 'rejected', 'expired', 'superseded', 'unable_to_verify')`,
    ),
  }),
);

export const insertMarketplaceWorkerInsuranceEvidenceSchema =
  createInsertSchema(marketplaceWorkerInsuranceEvidence).omit({
    createdAt: true,
    updatedAt: true,
  });

export const insertMarketplaceWorkerInsuranceAuditEventSchema =
  createInsertSchema(marketplaceWorkerInsuranceAuditEvents);

export type InsertMarketplaceWorkerInsuranceEvidence = z.infer<
  typeof insertMarketplaceWorkerInsuranceEvidenceSchema
>;
export type MarketplaceWorkerInsuranceEvidence =
  typeof marketplaceWorkerInsuranceEvidence.$inferSelect;
export type InsertMarketplaceWorkerInsuranceAuditEvent = z.infer<
  typeof insertMarketplaceWorkerInsuranceAuditEventSchema
>;
export type MarketplaceWorkerInsuranceAuditEvent =
  typeof marketplaceWorkerInsuranceAuditEvents.$inferSelect;