import { check, jsonb, pgTable, text, timestamp } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { marketplacePaymentAttempts } from "./marketplace-payments";

/** Immutable pre-collection allocation. No tax registration or invoice claims. */
export const marketplaceCheckoutAllocations = pgTable("marketplace_checkout_allocations", {
  paymentId: text("payment_id").primaryKey().references(() => marketplacePaymentAttempts.id, { onDelete: "restrict" }),
  stripeMode: text("stripe_mode").notNull(),
  snapshot: jsonb("snapshot").$type<Record<string, unknown>>().notNull(),
  snapshotHash: text("snapshot_hash").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
}, t => [
  check("marketplace_checkout_allocations_mode_check", sql`${t.stripeMode} in ('test','live')`),
  check("marketplace_checkout_allocations_hash_check", sql`${t.snapshotHash} ~ '^[a-f0-9]{64}$'`),
]);
