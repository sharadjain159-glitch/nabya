import { check, jsonb, pgTable, text, timestamp, uniqueIndex } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";

/** Durable, frozen account-creation requests; no customer money movement. */
export const marketplaceStripeProvisions = pgTable("marketplace_stripe_provisions", {
  id: text("id").primaryKey(),
  ownerType: text("owner_type").notNull(),
  ownerId: text("owner_id").notNull(),
  resourceId: text("resource_id").notNull(),
  stripeMode: text("stripe_mode").notNull(),
  requestBody: jsonb("request_body").$type<Record<string, unknown>>().notNull(),
  stripeAccountId: text("stripe_account_id"),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
}, t => [
  uniqueIndex("marketplace_stripe_provisions_owner_mode_uidx").on(t.ownerType, t.ownerId, t.stripeMode),
  uniqueIndex("marketplace_stripe_provisions_account_uidx").on(t.stripeMode, t.stripeAccountId),
  check("marketplace_stripe_provisions_owner_check", sql`${t.ownerType} in ('provider','courier')`),
  check("marketplace_stripe_provisions_mode_check", sql`${t.stripeMode} in ('test','live')`),
]);
