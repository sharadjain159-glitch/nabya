import { pgTable, text, integer, bigint, jsonb, timestamp, uniqueIndex, primaryKey, check } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";

/** Draft-only review ledger. No money movement or legal invoice issuance. */
export const marketplaceTaxDocuments = pgTable("marketplace_tax_documents", {
  id: text("id").primaryKey(),
  environment: text("environment").notNull(),
  kind: text("kind").notNull(),
  status: text("status").notNull(),
  sourceId: text("source_id").notNull(),
  subjectId: text("subject_id").notNull(),
  idempotencyKey: text("idempotency_key").notNull(),
  payloadDigest: text("payload_digest").notNull(),
  parentDocumentId: text("parent_document_id"),
  payload: jsonb("payload").$type<Record<string, unknown>>().notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
}, t => [
  uniqueIndex("tax_document_request_unique").on(t.environment, t.idempotencyKey),
  uniqueIndex("tax_document_source_unique").on(t.environment, t.kind, t.sourceId),
  check("tax_document_environment_check", sql`${t.environment} in ('development','test','live')`),
  check("tax_document_kind_check", sql`${t.kind} in ('invoice_draft','credit_note_draft')`),
  check("tax_document_status_check", sql`${t.status} = 'draft_not_issued'`),
  check("tax_document_digest_check", sql`${t.payloadDigest} ~ '^[a-f0-9]{64}$'`),
]);
export const marketplaceTaxJournalLines = pgTable("marketplace_tax_journal_lines", {
  documentId: text("document_id").notNull().references(() => marketplaceTaxDocuments.id),
  lineNumber: integer("line_number").notNull(),
  account: text("account").notNull(),
  debitCents: bigint("debit_cents", { mode: "number" }).notNull(),
  creditCents: bigint("credit_cents", { mode: "number" }).notNull(),
}, t => [
  primaryKey({ columns: [t.documentId, t.lineNumber] }),
  check("tax_journal_line_check", sql`${t.lineNumber} >= 0 and ${t.debitCents} >= 0 and ${t.creditCents} >= 0
    and ${t.debitCents} <= 9007199254740991 and ${t.creditCents} <= 9007199254740991
    and (${t.debitCents} = 0 or ${t.creditCents} = 0)`),
]);
