import { sql } from "drizzle-orm";
import {
  check,
  index,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
} from "drizzle-orm/pg-core";

export const marketplaceNewsletterSubscribers = pgTable(
  "marketplace_newsletter_subscribers",
  {
    id: text("id").primaryKey(),
    email: text("email").notNull(),
    normalizedEmail: text("normalized_email").notNull(),
    firstName: text("first_name"),
    segment: text("segment").notNull(),
    status: text("status").notNull().default("pending_confirmation"),
    consentVersion: text("consent_version").notNull(),
    consentText: text("consent_text").notNull(),
    source: text("source").notNull().default("newsletter_landing"),
    utmSource: text("utm_source"),
    utmCampaign: text("utm_campaign"),
    utmMedium: text("utm_medium"),
    consentedAt: timestamp("consented_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    confirmedAt: timestamp("confirmed_at", { withTimezone: true }),
    unsubscribedAt: timestamp("unsubscribed_at", { withTimezone: true }),
    suppressedAt: timestamp("suppressed_at", { withTimezone: true }),
    suppressionReason: text("suppression_reason"),
    suppressedBy: text("suppressed_by"),
    confirmationTokenHash: text("confirmation_token_hash"),
    confirmationTokenExpiresAt: timestamp(
      "confirmation_token_expires_at",
      { withTimezone: true },
    ),
    unsubscribeTokenHash: text("unsubscribe_token_hash"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => ({
    normalizedEmailUnique: uniqueIndex(
      "marketplace_newsletter_subscribers_email_uq",
    ).on(table.normalizedEmail),
    confirmationTokenUnique: uniqueIndex(
      "marketplace_newsletter_subscribers_confirm_token_uq",
    ).on(table.confirmationTokenHash),
    unsubscribeTokenUnique: uniqueIndex(
      "marketplace_newsletter_subscribers_unsubscribe_token_uq",
    ).on(table.unsubscribeTokenHash),
    statusCreatedIndex: index(
      "marketplace_newsletter_subscribers_status_created_idx",
    ).on(table.status, table.createdAt),
    segmentStatusIndex: index(
      "marketplace_newsletter_subscribers_segment_status_idx",
    ).on(table.segment, table.status),
    segmentCheck: check(
      "marketplace_newsletter_subscribers_segment_check",
      sql`${table.segment} in ('customer_updates','provider_updates','both')`,
    ),
    statusCheck: check(
      "marketplace_newsletter_subscribers_status_check",
      sql`${table.status} in ('pending_confirmation','active','unsubscribed','suppressed')`,
    ),
  }),
);

export const marketplaceNewsletterEvents = pgTable(
  "marketplace_newsletter_events",
  {
    id: text("id").primaryKey(),
    subscriberId: text("subscriber_id")
      .notNull()
      .references(() => marketplaceNewsletterSubscribers.id, {
        onDelete: "restrict",
      }),
    eventType: text("event_type").notNull(),
    actorType: text("actor_type").notNull(),
    actorId: text("actor_id"),
    previousStatus: text("previous_status"),
    status: text("status"),
    source: text("source").notNull(),
    details: jsonb("details").$type<Record<string, unknown>>(),
    occurredAt: timestamp("occurred_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => ({
    subscriberOccurredIndex: index(
      "marketplace_newsletter_events_subscriber_occurred_idx",
    ).on(table.subscriberId, table.occurredAt),
    eventTypeOccurredIndex: index(
      "marketplace_newsletter_events_type_occurred_idx",
    ).on(table.eventType, table.occurredAt),
    eventTypeCheck: check(
      "marketplace_newsletter_events_type_check",
      sql`${table.eventType} in ('consent_submitted','consent_renewed','confirmed','unsubscribed','suppressed')`,
    ),
    actorTypeCheck: check(
      "marketplace_newsletter_events_actor_check",
      sql`${table.actorType} in ('public','subscriber','admin','system')`,
    ),
  }),
);

export type MarketplaceNewsletterSubscriber =
  typeof marketplaceNewsletterSubscribers.$inferSelect;
export type MarketplaceNewsletterEvent =
  typeof marketplaceNewsletterEvents.$inferSelect;
