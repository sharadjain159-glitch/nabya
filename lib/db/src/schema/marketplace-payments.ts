import {
  integer,
  index,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
} from "drizzle-orm/pg-core";
import { createInsertSchema } from "drizzle-zod";
import { z } from "zod/v4";

export const marketplacePaymentAttempts = pgTable(
  "marketplace_payment_attempts",
  {
    id: text("id").primaryKey(),
    resourceType: text("resource_type").notNull(),
    resourceId: text("resource_id").notNull(),
    customerId: text("customer_id").notNull(),
    amountCents: integer("amount_cents").notNull(),
    currency: text("currency").notNull().default("aud"),
    idempotencyKey: text("idempotency_key").notNull(),
    status: text("status").notNull(),
    // NULL means unclassified historical evidence, never implicitly TEST.
    // New attempts must explicitly set their verified mode in application code.
    stripeMode: text("stripe_mode"),
    authorizationStatus: text("authorization_status").notNull().default("not_started"),
    captureStatus: text("capture_status").notNull().default("not_started"),
    settlementStatus: text("settlement_status").notNull().default("not_started"),
    failureCode: text("failure_code"),
    providerReference: text("provider_reference"),
    settlementReference: text("settlement_reference"),
    stripeCheckoutSessionId: text("stripe_checkout_session_id"),
    stripePaymentIntentId: text("stripe_payment_intent_id"),
    stripeDestinationAccountId: text("stripe_destination_account_id"),
    stripeChargeId: text("stripe_charge_id"),
    stripeBalanceTransactionId: text("stripe_balance_transaction_id"),
    stripeProcessingFeeCents: integer("stripe_processing_fee_cents"),
    stripeTransferGroup: text("stripe_transfer_group"),
    retryCount: integer("retry_count").notNull().default(0),
    nextRetryAt: timestamp("next_retry_at", { withTimezone: true }),
    taxRateBps: integer("tax_rate_bps").notNull().default(0),
    taxCents: integer("tax_cents").notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    resourceIdx: index("marketplace_payment_attempts_resource_idx").on(
      table.resourceType,
      table.resourceId,
    ),
    idempotencyIdx: uniqueIndex("marketplace_payment_attempts_idempotency_idx").on(
      table.idempotencyKey,
    ),
  }),
);

export const marketplacePaymentEvents = pgTable(
  "marketplace_payment_events",
  {
    id: text("id").primaryKey(),
    eventId: text("event_id").notNull(),
    paymentId: text("payment_id").notNull(),
    eventType: text("event_type").notNull(),
    sequence: integer("sequence").notNull().default(0),
    signature: text("signature").notNull(),
    signatureValid: text("signature_valid").notNull().default("verified"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    eventIdx: uniqueIndex("marketplace_payment_events_event_idx").on(table.eventId),
    paymentIdx: index("marketplace_payment_events_payment_idx").on(table.paymentId),
  }),
);

export const marketplaceRefunds = pgTable(
  "marketplace_refunds",
  {
    id: text("id").primaryKey(),
    paymentId: text("payment_id").notNull(),
    resourceType: text("resource_type").notNull(),
    resourceId: text("resource_id").notNull(),
    amountCents: integer("amount_cents").notNull(),
    reason: text("reason").notNull(),
    idempotencyKey: text("idempotency_key").notNull(),
    status: text("status").notNull(),
    providerReference: text("provider_reference"),
    stripeRefundId: text("stripe_refund_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    paymentIdx: index("marketplace_refunds_payment_idx").on(table.paymentId),
    idempotencyIdx: uniqueIndex("marketplace_refunds_idempotency_idx").on(
      table.idempotencyKey,
    ),
    stripeRefundIdIdx: uniqueIndex("marketplace_refunds_stripe_refund_id_uidx").on(
      table.stripeRefundId,
    ),
  }),
);

export const marketplacePaymentDisputes = pgTable(
  "marketplace_payment_disputes",
  {
    id: text("id").primaryKey(),
    paymentId: text("payment_id").notNull(),
    resourceType: text("resource_type").notNull(),
    resourceId: text("resource_id").notNull(),
    status: text("status").notNull(),
    reason: text("reason").notNull(),
    amountCents: integer("amount_cents").notNull(),
    stripeDisputeId: text("stripe_dispute_id"),
    resolution: text("resolution"),
    resolutionReference: text("resolution_reference"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    resolvedAt: timestamp("resolved_at", { withTimezone: true }),
  },
  (table) => ({
    paymentIdx: index("marketplace_payment_disputes_payment_idx").on(table.paymentId),
    stripeDisputeIdIdx: uniqueIndex("marketplace_payment_disputes_stripe_dispute_id_uidx").on(
      table.stripeDisputeId,
    ),
  }),
);

export const marketplacePaymentRetries = pgTable(
  "marketplace_payment_retries",
  {
    id: text("id").primaryKey(),
    paymentId: text("payment_id").notNull(),
    attemptNumber: integer("attempt_number").notNull(),
    amountCents: integer("amount_cents").notNull(),
    idempotencyKey: text("idempotency_key").notNull(),
    status: text("status").notNull(),
    failureCode: text("failure_code"),
    backoffSeconds: integer("backoff_seconds").notNull(),
    nextRetryAt: timestamp("next_retry_at", { withTimezone: true }).notNull(),
    executedAt: timestamp("executed_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    paymentIdx: index("marketplace_payment_retries_payment_idx").on(table.paymentId),
    idempotencyIdx: uniqueIndex("marketplace_payment_retries_idempotency_idx").on(
      table.idempotencyKey,
    ),
  }),
);

export const marketplacePayoutRecipients = pgTable(
  "marketplace_payout_recipients",
  {
    id: text("id").primaryKey(),
    recipientType: text("recipient_type").notNull(),
    recipientId: text("recipient_id").notNull(),
    ownerId: text("owner_id").notNull(),
    status: text("status").notNull().default("active"),
    stripeAccountId: text("stripe_account_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    recipientIdx: uniqueIndex("marketplace_payout_recipients_recipient_idx").on(
      table.recipientType,
      table.recipientId,
    ),
  }),
);

export const marketplacePayouts = pgTable(
  "marketplace_payouts",
  {
    id: text("id").primaryKey(),
    paymentId: text("payment_id").notNull(),
    resourceType: text("resource_type").notNull(),
    resourceId: text("resource_id").notNull(),
    recipientType: text("recipient_type").notNull(),
    recipientId: text("recipient_id").notNull(),
    policyVersion: text("policy_version"),
    recipientOwnerId: text("recipient_owner_id"),
    amountCents: integer("amount_cents").notNull(),
    idempotencyKey: text("idempotency_key").notNull(),
    stripeTransferAttemptKey: text("stripe_transfer_attempt_key"),
    status: text("status").notNull(),
    failureCode: text("failure_code"),
    providerReference: text("provider_reference"),
    stripeTransferId: text("stripe_transfer_id"),
    stripeTransferReversalId: text("stripe_transfer_reversal_id"),
    stripeDestinationAccountId: text("stripe_destination_account_id"),
    stripeChargeId: text("stripe_charge_id"),
    stripeTransferGroup: text("stripe_transfer_group"),
    attemptNumber: integer("attempt_number").notNull().default(1),
    nextRetryAt: timestamp("next_retry_at", { withTimezone: true }),
    firstAttemptAt: timestamp("first_attempt_at", { withTimezone: true }),
    lastAttemptAt: timestamp("last_attempt_at", { withTimezone: true }),
    settlementStatus: text("settlement_status").notNull().default("pending"),
    reconciledAt: timestamp("reconciled_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    resourceIdx: index("marketplace_payouts_resource_idx").on(
      table.resourceType,
      table.resourceId,
    ),
    idempotencyIdx: uniqueIndex("marketplace_payouts_idempotency_idx").on(
      table.idempotencyKey,
    ),
    transferIdIdx: uniqueIndex("marketplace_payouts_transfer_id_uidx").on(
      table.stripeTransferId,
    ),
    transferAttemptKeyIdx: uniqueIndex("marketplace_payouts_transfer_attempt_key_uidx").on(
      table.stripeTransferAttemptKey,
    ),
  }),
);

export const marketplacePaymentReconciliations = pgTable(
  "marketplace_payment_reconciliations",
  {
    id: text("id").primaryKey(),
    status: text("status").notNull(),
    paymentCount: integer("payment_count").notNull(),
    payoutCount: integer("payout_count").notNull(),
    discrepancyCount: integer("discrepancy_count").notNull(),
    discrepancies: jsonb("discrepancies").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    createdAtIdx: index("marketplace_payment_reconciliations_created_at_idx").on(
      table.createdAt,
    ),
  }),
);

export const marketplacePaymentRepairs = pgTable(
  "marketplace_payment_repairs",
  {
    id: text("id").primaryKey(),
    reconciliationId: text("reconciliation_id").notNull(),
    issueCode: text("issue_code").notNull(),
    resourceType: text("resource_type"),
    resourceId: text("resource_id").notNull(),
    action: text("action").notNull(),
    status: text("status").notNull(),
    idempotencyKey: text("idempotency_key").notNull(),
    details: jsonb("details"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    idempotencyIdx: uniqueIndex("marketplace_payment_repairs_idempotency_idx").on(
      table.idempotencyKey,
    ),
  }),
);

export const insertMarketplacePaymentAttemptSchema = createInsertSchema(
  marketplacePaymentAttempts,
).omit({ createdAt: true, updatedAt: true });
export const insertMarketplacePaymentEventSchema = createInsertSchema(
  marketplacePaymentEvents,
).omit({ createdAt: true });
export const insertMarketplaceRefundSchema = createInsertSchema(marketplaceRefunds).omit({
  createdAt: true,
});
export const insertMarketplacePayoutRecipientSchema = createInsertSchema(
  marketplacePayoutRecipients,
).omit({ createdAt: true });
export const insertMarketplacePayoutSchema = createInsertSchema(marketplacePayouts).omit({
  createdAt: true,
});
export const insertMarketplacePaymentReconciliationSchema = createInsertSchema(
  marketplacePaymentReconciliations,
).omit({ createdAt: true });
export const insertMarketplacePaymentDisputeSchema = createInsertSchema(
  marketplacePaymentDisputes,
).omit({ createdAt: true });
export const insertMarketplacePaymentRetrySchema = createInsertSchema(
  marketplacePaymentRetries,
).omit({ createdAt: true });
export const insertMarketplacePaymentRepairSchema = createInsertSchema(
  marketplacePaymentRepairs,
).omit({ createdAt: true });

export type InsertMarketplacePaymentAttempt = z.infer<
  typeof insertMarketplacePaymentAttemptSchema
>;
export type MarketplacePaymentAttempt = typeof marketplacePaymentAttempts.$inferSelect;
export type MarketplacePaymentEvent = typeof marketplacePaymentEvents.$inferSelect;
export type MarketplaceRefund = typeof marketplaceRefunds.$inferSelect;
export type MarketplacePayoutRecipient = typeof marketplacePayoutRecipients.$inferSelect;
export type MarketplacePayout = typeof marketplacePayouts.$inferSelect;
export type MarketplacePaymentReconciliation =
  typeof marketplacePaymentReconciliations.$inferSelect;
export type MarketplacePaymentDispute = typeof marketplacePaymentDisputes.$inferSelect;
export type MarketplacePaymentRetry = typeof marketplacePaymentRetries.$inferSelect;
export type MarketplacePaymentRepair = typeof marketplacePaymentRepairs.$inferSelect;
/**
 * Admin review queue for payments that need a human decision, e.g. money was
 * captured but no live order or ride is linked to the attempt. One flag per
 * (payment, reason); replays and rescans never duplicate it.
 */
export const marketplacePaymentReviewFlags = pgTable(
  "marketplace_payment_review_flags",
  {
    id: text("id").primaryKey(),
    paymentId: text("payment_id").notNull(),
    resourceType: text("resource_type").notNull(),
    resourceId: text("resource_id").notNull(),
    reason: text("reason").notNull(),
    status: text("status").notNull().default("open"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    resolvedAt: timestamp("resolved_at", { withTimezone: true }),
    resolvedBy: text("resolved_by"),
    resolutionNote: text("resolution_note"),
  },
  (table) => ({
    paymentReasonIdx: uniqueIndex("marketplace_payment_review_flags_payment_reason_uidx").on(
      table.paymentId,
      table.reason,
    ),
    statusIdx: index("marketplace_payment_review_flags_status_idx").on(table.status),
  }),
);
