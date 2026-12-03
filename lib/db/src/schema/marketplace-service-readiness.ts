import { pgTable, text, timestamp } from "drizzle-orm/pg-core";

export const marketplaceServiceReadiness = pgTable(
  "marketplace_service_readiness",
  {
    service: text("service").primaryKey(),
    status: text("status").notNull().default("draft"),
    reviewNotes: text("review_notes"),
    updatedByUserId: text("updated_by_user_id"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
);
