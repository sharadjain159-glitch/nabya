import { pgTable, text, jsonb, integer, bigint, timestamp, primaryKey, uniqueIndex, check } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { marketplaceTaxDocuments } from "./marketplace-tax-documents";

/** Immutable accounting observations; no payment/refund/transfer execution semantics. */
export const marketplaceTaxIssuances = pgTable("marketplace_tax_issuances", {
  id: text("id").primaryKey(),
  sourceDocumentId: text("source_document_id").notNull().references(() => marketplaceTaxDocuments.id),
  subjectId: text("subject_id").notNull(),
  ownerId: text("owner_id").notNull(),
  kind: text("kind").notNull(),
  mode: text("mode").notNull(),
  reference: text("reference").notNull(),
  idempotencyKey: text("idempotency_key").notNull(),
  inputDigest: text("input_digest").notNull(),
  bodyDigest: text("body_digest").notNull(),
  body: jsonb("body").$type<Record<string, unknown>>().notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, t => [
  uniqueIndex("tax_issuance_idempotency_unique").on(t.idempotencyKey),
  uniqueIndex("tax_issuance_reference_unique").on(t.kind, t.reference),
  uniqueIndex("tax_issuance_document_kind_unique").on(t.sourceDocumentId, t.kind)
    .where(sql`${t.kind} in ('invoice','credit_note','payment','refund')`),
  check("tax_issuance_mode_check", sql`${t.mode} in ('test','live')`),
  check("tax_issuance_kind_check", sql`${t.kind} in ('invoice','credit_note','payment','refund','settlement')`),
  check("tax_issuance_digest_check", sql`${t.inputDigest} ~ '^[a-f0-9]{64}$' and ${t.bodyDigest} ~ '^[a-f0-9]{64}$'`),
]);
export const marketplaceTaxIssuanceLines = pgTable("marketplace_tax_issuance_lines", {
  issuanceId: text("issuance_id").notNull().references(() => marketplaceTaxIssuances.id),
  lineNumber: integer("line_number").notNull(),
  account: text("account").notNull(),
  debitCents: bigint("debit_cents", { mode: "number" }).notNull(),
  creditCents: bigint("credit_cents", { mode: "number" }).notNull(),
}, t => [
  primaryKey({ columns: [t.issuanceId, t.lineNumber] }),
  check("tax_issuance_line_check", sql`${t.lineNumber}>=0 and ${t.debitCents}>=0 and ${t.creditCents}>=0
    and ${t.debitCents}<=9007199254740991 and ${t.creditCents}<=9007199254740991
    and (${t.debitCents}=0 or ${t.creditCents}=0)`),
]);
