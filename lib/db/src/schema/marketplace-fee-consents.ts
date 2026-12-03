import { pgTable, text, jsonb, timestamp, uniqueIndex, check } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";

/** Supplementary fee decisions, not replacements for CLEAN legal documents. */
export const marketplaceFeeConsents = pgTable("marketplace_fee_consents", {
  id: text("id").primaryKey(),
  userId: text("user_id").notNull(),
  subjectId: text("subject_id").notNull(),
  role: text("role").notNull(),
  scope: text("scope").notNull(),
  version: text("version").notNull(),
  disclosureHash: text("disclosure_hash").notNull(),
  legalPackageDigest: text("legal_package_digest").notNull(),
  disclosure: jsonb("disclosure").$type<Record<string, unknown>>().notNull(),
  decision: text("decision").notNull(),
  requestId: text("request_id").notNull(),
  channel: text("channel").notNull(),
  decidedAt: timestamp("decided_at", { withTimezone: true }).defaultNow().notNull(),
}, t => [
  uniqueIndex("fee_consent_identity_decision_unique")
    .on(t.userId, t.subjectId, t.scope, t.version, t.disclosureHash, t.decision),
  check("fee_consent_role_scope_check", sql`(${t.role}='provider' and ${t.scope}='merchant')
    or (${t.role}='courier_driver' and ${t.scope} in ('ride','courier'))`),
  check("fee_consent_decision_check", sql`${t.decision} in ('accept','decline')`),
  check("fee_consent_channel_check", sql`${t.channel}='authenticated_web_explicit'`),
  check("fee_consent_hash_check", sql`${t.disclosureHash} ~ '^[a-f0-9]{64}$'
    and ${t.legalPackageDigest} ~ '^[a-f0-9]{64}$'`),
]);
