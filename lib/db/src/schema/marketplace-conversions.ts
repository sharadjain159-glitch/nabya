import { integer, jsonb, pgTable, text, timestamp, uniqueIndex } from "drizzle-orm/pg-core";
import { createInsertSchema } from "drizzle-zod";

// Separate from the financial evidence ledger. No advertising delivery exists.
export const marketplaceConversions = pgTable("marketplace_conversions", {
  id: text("id").primaryKey(),
  eventKey: text("event_key").notNull(),
  name: text("name").notNull(),
  occurredAt: timestamp("occurred_at", { withTimezone: true }).notNull().defaultNow(),
  origin: text("origin").notNull(),
  environment: text("environment").notNull(),
  userId: text("user_id"),
  subjectId: text("subject_id"),
  service: text("service"),
  resourceType: text("resource_type"),
  orderId: text("order_id"),
  rideId: text("ride_id"),
  paymentId: text("payment_id"),
  sessionId: text("session_id"),
  valueCents: integer("value_cents"),
  currency: text("currency"),
  attribution: jsonb("attribution"),
}, (table) => [uniqueIndex("marketplace_conversions_event_key_idx").on(table.eventKey)]);

// Snapshot before leaving the browser; retained independently of payment data.
export const marketplaceConversionContexts = pgTable("marketplace_conversion_contexts", {
  paymentId: text("payment_id").primaryKey(),
  userId: text("user_id").notNull(),
  attribution: jsonb("attribution"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});
export const insertMarketplaceConversionSchema = createInsertSchema(marketplaceConversions);
export type MarketplaceConversion = typeof marketplaceConversions.$inferSelect;