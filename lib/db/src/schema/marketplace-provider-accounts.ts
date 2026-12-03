import { sql } from "drizzle-orm";
import { boolean, check, jsonb, pgTable, text, timestamp, uniqueIndex } from "drizzle-orm/pg-core";
import { createInsertSchema } from "drizzle-zod";
import { z } from "zod/v4";

export const marketplaceProviderAccounts = pgTable(
  "marketplace_provider_accounts",
  {
    clerkUserId: text("clerk_user_id").primaryKey(),
    providerId: text("provider_id").notNull().unique(),
    status: text("status").notNull().default("active"),
    stripeAccountId: text("stripe_account_id").unique(),
    stripeCountry: text("stripe_country").notNull().default("AU"),
    stripeAccountStatus: text("stripe_account_status").notNull().default("not_started"),
    stripeChargesEnabled: boolean("stripe_charges_enabled").notNull().default(false),
    stripePayoutsEnabled: boolean("stripe_payouts_enabled").notNull().default(false),
    stripeDetailsSubmitted: boolean("stripe_details_submitted").notNull().default(false),
    stripeRequirements: jsonb("stripe_requirements"),
    stripeLiveAccountId: text("stripe_live_account_id"),
    stripeLiveAccountStatus: text("stripe_live_account_status").notNull().default("not_started"),
    stripeLiveChargesEnabled: boolean("stripe_live_charges_enabled").notNull().default(false),
    stripeLivePayoutsEnabled: boolean("stripe_live_payouts_enabled").notNull().default(false),
    stripeLiveDetailsSubmitted: boolean("stripe_live_details_submitted").notNull().default(false),
    stripeLiveRequirements: jsonb("stripe_live_requirements"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => ({
    stripeLiveAccountIdx: uniqueIndex("marketplace_provider_accounts_stripe_live_account_idx").on(table.stripeLiveAccountId),
    statusCheck: check(
      "marketplace_provider_accounts_status_check",
      sql`${table.status} in ('active', 'suspended')`,
    ),
    stripeAccountStatusCheck: check(
      "marketplace_provider_accounts_stripe_status_check",
      sql`${table.stripeAccountStatus} in ('not_started', 'pending', 'active', 'restricted')`,
    ),
    stripeLiveAccountStatusCheck: check(
      "marketplace_provider_accounts_stripe_live_status_check",
      sql`${table.stripeLiveAccountStatus} in ('not_started', 'pending', 'active', 'restricted')`,
    ),
  }),
);

export const insertMarketplaceProviderAccountSchema = createInsertSchema(
  marketplaceProviderAccounts,
).omit({ createdAt: true, updatedAt: true });

export type InsertMarketplaceProviderAccount = z.infer<
  typeof insertMarketplaceProviderAccountSchema
>;
export type MarketplaceProviderAccount =
  typeof marketplaceProviderAccounts.$inferSelect;