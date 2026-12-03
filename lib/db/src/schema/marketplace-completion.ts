import { index, pgTable, text, timestamp, uniqueIndex } from "drizzle-orm/pg-core";

/**
 * One row per order or ride once the provider/driver has marked it done (B18).
 * `state` is free text on purpose, like the other lifecycle columns:
 *   awaiting_confirmation -> confirmed | disputed | needs_review
 *   needs_review          -> confirmed | disputed | released | closed_refunded
 *   disputed              -> released | closed_refunded
 * Payouts are held in every state except `confirmed` and `released`. A job with
 * no row (created before B18) is not held.
 */
export const marketplaceCompletionConfirmations = pgTable(
  "marketplace_completion_confirmations",
  {
    id: text("id").primaryKey(),
    resourceType: text("resource_type").notNull(),
    resourceId: text("resource_id").notNull(),
    serviceType: text("service_type").notNull(),
    customerId: text("customer_id").notNull(),
    state: text("state").notNull().default("awaiting_confirmation"),
    completedAt: timestamp("completed_at", { withTimezone: true }).notNull().defaultNow(),
    dueAt: timestamp("due_at", { withTimezone: true }).notNull(),
    confirmedAt: timestamp("confirmed_at", { withTimezone: true }),
    disputedAt: timestamp("disputed_at", { withTimezone: true }),
    disputeReason: text("dispute_reason"),
    supportCaseId: text("support_case_id"),
    escalatedAt: timestamp("escalated_at", { withTimezone: true }),
    resolvedAt: timestamp("resolved_at", { withTimezone: true }),
    resolvedBy: text("resolved_by"),
    resolutionNote: text("resolution_note"),
  },
  (table) => ({
    resourceIdx: uniqueIndex("marketplace_completion_confirmations_resource_uidx").on(
      table.resourceType,
      table.resourceId,
    ),
    stateDueIdx: index("marketplace_completion_confirmations_state_due_idx").on(
      table.state,
      table.dueAt,
    ),
    customerIdx: index("marketplace_completion_confirmations_customer_idx").on(table.customerId),
  }),
);

export type MarketplaceCompletionConfirmation =
  typeof marketplaceCompletionConfirmations.$inferSelect;
