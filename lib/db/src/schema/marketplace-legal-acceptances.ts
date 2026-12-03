import { pgTable, text, timestamp, jsonb, uniqueIndex, check } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";

/** Append-only through the application. No automatic deletion or backfill. */
export const marketplaceLegalAcceptances = pgTable("marketplace_legal_acceptances", {
  id: text("id").primaryKey(),
  userId: text("user_id").notNull(),
  role: text("role").notNull(),
  legalVersion: text("legal_version").notNull(),
  packageDigest: text("package_digest").notNull(),
  documentHashes: jsonb("document_hashes").$type<Record<string, string>>().notNull(),
  consent: jsonb("consent").$type<Record<string, boolean>>().notNull(),
  channel: text("channel").notNull(),
  requestId: text("request_id").notNull(),
  acceptedAt: timestamp("accepted_at", { withTimezone: true }).defaultNow().notNull(),
}, (t) => [
  uniqueIndex("legal_acceptance_identity_package_unique").on(t.userId, t.role, t.legalVersion, t.packageDigest),
  check("legal_acceptance_role_check", sql`${t.role} in ('customer', 'provider', 'courier_driver')`),
  check("legal_acceptance_channel_check", sql`${t.channel} = 'authenticated_web_explicit'`),
  check("legal_acceptance_digest_check", sql`${t.packageDigest} ~ '^[a-f0-9]{64}$'`),
]);
