import { pgTable, text, integer, timestamp, check, index, uniqueIndex } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";

/** Stripe-observed bank payout evidence. Never a transfer ledger or proof of bank arrival. */
export const marketplaceBankPayoutEvidence = pgTable("marketplace_bank_payout_evidence", {
  id: text("id").primaryKey(),
  stripeMode: text("stripe_mode").notNull(),
  stripeAccountId: text("stripe_account_id").notNull(),
  stripePayoutId: text("stripe_payout_id").notNull(),
  ownerUserId: text("owner_user_id").notNull(),
  recipientType: text("recipient_type").notNull(),
  status: text("status").notNull(),
  amountCents: integer("amount_cents").notNull(),
  currency: text("currency").notNull(),
  arrivalDate: timestamp("arrival_date", { withTimezone: true }),
  failureCode: text("failure_code"),
  lastEventId: text("last_event_id").notNull(),
  observedAt: timestamp("observed_at", { withTimezone: true }).notNull().defaultNow(),
}, table => ({
  ownerIdx: index("marketplace_bank_payout_evidence_owner_idx").on(table.ownerUserId),
  payoutIdx: uniqueIndex("marketplace_bank_payout_evidence_payout_uidx").on(table.stripeMode, table.stripeAccountId, table.stripePayoutId),
  modeCheck: check("marketplace_bank_payout_evidence_mode_check", sql`${table.stripeMode} in ('test','live')`),
  statusCheck: check("marketplace_bank_payout_evidence_status_check", sql`${table.status} in ('pending','in_transit','paid','failed','canceled')`),
  amountCheck: check("marketplace_bank_payout_evidence_amount_check", sql`${table.amountCents} > 0 and ${table.currency} = 'aud'`),
}));
