import { randomUUID } from "node:crypto";
import { and, count, desc, eq, isNull, or } from "drizzle-orm";
import { Router, type IRouter } from "express";
import {
  db,
  marketplaceNewsletterEvents,
  marketplaceNewsletterSubscribers,
} from "@workspace/db";
import {
  ConfirmNewsletterSubscriptionBody,
  ConfirmNewsletterSubscriptionResponse,
  CreateNewsletterSubscriptionBody,
  CreateNewsletterSubscriptionResponse,
  ListAdminNewsletterSubscriberEventsParams,
  ListAdminNewsletterSubscriberEventsResponse,
  ListAdminNewsletterSubscribersQueryParams,
  ListAdminNewsletterSubscribersResponse,
  SuppressAdminNewsletterSubscriberBody,
  SuppressAdminNewsletterSubscriberParams,
  SuppressAdminNewsletterSubscriberResponse,
  UnsubscribeNewsletterBody,
  UnsubscribeNewsletterResponse,
} from "@workspace/api-zod";
import {
  createNewsletterToken,
  hashNewsletterToken,
  NEWSLETTER_CONFIRMATION_TTL_MS,
  NEWSLETTER_CONSENT_SOURCE,
  NEWSLETTER_CONSENT_TEXT,
  NEWSLETTER_CONSENT_VERSION,
  normalizeNewsletterEmail,
  sanitizeNewsletterAttribution,
} from "../lib/newsletter-consent";
import { requireAdminIdentity } from "./marketplace";

const router: IRouter = Router();

function publicAcknowledgement(
  status: "request_received" | "confirmed" | "unsubscribed" | "invalid_or_expired",
  message: string,
) {
  return { status, confirmationEmailSent: false as const, message };
}

function subscriberResponse(
  row: typeof marketplaceNewsletterSubscribers.$inferSelect,
) {
  return {
    id: row.id,
    email: row.email,
    firstName: row.firstName,
    segment: row.segment,
    status: row.status,
    consentVersion: row.consentVersion,
    consentText: row.consentText,
    source: row.source,
    consentedAt: row.consentedAt,
    confirmedAt: row.confirmedAt,
    unsubscribedAt: row.unsubscribedAt,
    suppressedAt: row.suppressedAt,
    suppressionReason: row.suppressionReason,
    utmSource: row.utmSource,
    utmCampaign: row.utmCampaign,
    utmMedium: row.utmMedium,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

async function recordEvent(
  tx: Parameters<Parameters<typeof db.transaction>[0]>[0],
  input: {
    subscriberId: string;
    eventType:
      | "consent_submitted"
      | "consent_renewed"
      | "confirmed"
      | "unsubscribed"
      | "suppressed";
    actorType: "public" | "subscriber" | "admin" | "system";
    actorId?: string | null;
    previousStatus?: string | null;
    status?: string | null;
    source: string;
    details?: Record<string, unknown>;
  },
) {
  await tx.insert(marketplaceNewsletterEvents).values({
    id: randomUUID(),
    subscriberId: input.subscriberId,
    eventType: input.eventType,
    actorType: input.actorType,
    actorId: input.actorId ?? null,
    previousStatus: input.previousStatus ?? null,
    status: input.status ?? null,
    source: input.source,
    details: input.details ?? null,
  });
}

router.post("/newsletter/subscriptions", async (req, res): Promise<void> => {
  const parsed = CreateNewsletterSubscriptionBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Please provide a valid address, audience and consent." });
    return;
  }

  // Honeypot submissions get the same generic response but never create a record.
  if (parsed.data.website?.trim()) {
    res.status(202).json(
      CreateNewsletterSubscriptionResponse.parse(
        publicAcknowledgement(
          "request_received",
          "No email was sent. A new subscription is not active until confirmed.",
        ),
      ),
    );
    return;
  }

  const now = new Date();
  const normalizedEmail = normalizeNewsletterEmail(parsed.data.email);
  const confirmationToken = createNewsletterToken();
  const unsubscribeToken = createNewsletterToken();
  const confirmationTokenHash = hashNewsletterToken(confirmationToken);
  const unsubscribeTokenHash = hashNewsletterToken(unsubscribeToken);
  const utmSource = sanitizeNewsletterAttribution(parsed.data.utmSource, 120);
  const utmCampaign = sanitizeNewsletterAttribution(parsed.data.utmCampaign, 160);
  const utmMedium = sanitizeNewsletterAttribution(parsed.data.utmMedium, 120);

  try {
    await db.transaction(async (tx) => {
      const [existing] = await tx
        .select()
        .from(marketplaceNewsletterSubscribers)
        .where(eq(marketplaceNewsletterSubscribers.normalizedEmail, normalizedEmail))
        .for("update");

      if (existing) {
        const canRenew =
          existing.status === "unsubscribed" ||
          (existing.status === "pending_confirmation" &&
            existing.confirmationTokenExpiresAt !== null &&
            existing.confirmationTokenExpiresAt <= now);
        if (!canRenew) return;

        const [renewed] = await tx
          .update(marketplaceNewsletterSubscribers)
          .set({
            email: parsed.data.email.trim(),
            firstName: parsed.data.firstName?.trim() || null,
            segment: parsed.data.segment,
            status: "pending_confirmation",
            consentVersion: NEWSLETTER_CONSENT_VERSION,
            consentText: NEWSLETTER_CONSENT_TEXT,
            source: NEWSLETTER_CONSENT_SOURCE,
            utmSource,
            utmCampaign,
            utmMedium,
            consentedAt: now,
            confirmedAt: null,
            unsubscribedAt: null,
            suppressionReason: null,
            suppressedAt: null,
            suppressedBy: null,
            confirmationTokenHash,
            confirmationTokenExpiresAt: new Date(
              now.getTime() + NEWSLETTER_CONFIRMATION_TTL_MS,
            ),
            unsubscribeTokenHash,
            updatedAt: now,
          })
          .where(eq(marketplaceNewsletterSubscribers.id, existing.id))
          .returning();
        if (!renewed) return;
        await recordEvent(tx, {
          subscriberId: renewed.id,
          eventType: "consent_renewed",
          actorType: "public",
          previousStatus: existing.status,
          status: "pending_confirmation",
          source: NEWSLETTER_CONSENT_SOURCE,
          details: {
            consentVersion: NEWSLETTER_CONSENT_VERSION,
            segment: parsed.data.segment,
            utmSource,
            utmCampaign,
            utmMedium,
          },
        });
        return;
      }

      const [subscriber] = await tx
        .insert(marketplaceNewsletterSubscribers)
        .values({
          id: randomUUID(),
          email: parsed.data.email.trim(),
          normalizedEmail,
          firstName: parsed.data.firstName?.trim() || null,
          segment: parsed.data.segment,
          status: "pending_confirmation",
          consentVersion: NEWSLETTER_CONSENT_VERSION,
          consentText: NEWSLETTER_CONSENT_TEXT,
          source: NEWSLETTER_CONSENT_SOURCE,
          utmSource,
          utmCampaign,
          utmMedium,
          consentedAt: now,
          confirmationTokenHash,
          confirmationTokenExpiresAt: new Date(
            now.getTime() + NEWSLETTER_CONFIRMATION_TTL_MS,
          ),
          unsubscribeTokenHash,
          createdAt: now,
          updatedAt: now,
        })
        .onConflictDoNothing({
          target: marketplaceNewsletterSubscribers.normalizedEmail,
        })
        .returning();
      if (!subscriber) return;
      await recordEvent(tx, {
        subscriberId: subscriber.id,
        eventType: "consent_submitted",
        actorType: "public",
        status: "pending_confirmation",
        source: NEWSLETTER_CONSENT_SOURCE,
        details: {
          consentVersion: NEWSLETTER_CONSENT_VERSION,
          segment: parsed.data.segment,
          utmSource,
          utmCampaign,
          utmMedium,
        },
      });
    });
  } catch (error) {
    req.log.error({ err: error }, "Newsletter subscription request could not be stored");
    res.status(503).json({ error: "Newsletter signup is temporarily unavailable." });
    return;
  }

  res.status(202).json(
    CreateNewsletterSubscriptionResponse.parse(
      publicAcknowledgement(
        "request_received",
        "Your request was received. No email was sent; a new subscription remains pending until your address is confirmed.",
      ),
    ),
  );
});

router.post("/newsletter/confirm", async (req, res): Promise<void> => {
  const parsed = ConfirmNewsletterSubscriptionBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid confirmation token." });
    return;
  }
  const tokenHash = hashNewsletterToken(parsed.data.token);
  const now = new Date();
  let confirmed = false;
  await db.transaction(async (tx) => {
    const [subscriber] = await tx
      .select()
      .from(marketplaceNewsletterSubscribers)
      .where(eq(marketplaceNewsletterSubscribers.confirmationTokenHash, tokenHash))
      .for("update");
    if (
      !subscriber ||
      subscriber.status !== "pending_confirmation" ||
      !subscriber.confirmationTokenExpiresAt ||
      subscriber.confirmationTokenExpiresAt <= now
    ) {
      return;
    }
    const [updated] = await tx
      .update(marketplaceNewsletterSubscribers)
      .set({
        status: "active",
        confirmedAt: now,
        confirmationTokenHash: null,
        confirmationTokenExpiresAt: null,
        updatedAt: now,
      })
      .where(
        and(
          eq(marketplaceNewsletterSubscribers.id, subscriber.id),
          eq(marketplaceNewsletterSubscribers.status, "pending_confirmation"),
          eq(marketplaceNewsletterSubscribers.confirmationTokenHash, tokenHash),
        ),
      )
      .returning();
    if (!updated) return;
    await recordEvent(tx, {
      subscriberId: updated.id,
      eventType: "confirmed",
      actorType: "subscriber",
      previousStatus: "pending_confirmation",
      status: "active",
      source: NEWSLETTER_CONSENT_SOURCE,
      details: { consentVersion: updated.consentVersion },
    });
    confirmed = true;
  });

  res.json(
    ConfirmNewsletterSubscriptionResponse.parse(
      publicAcknowledgement(
        confirmed ? "confirmed" : "invalid_or_expired",
        confirmed ? "Your address has been confirmed." : "This confirmation link is invalid, expired or already used.",
      ),
    ),
  );
});

router.post("/newsletter/unsubscribe", async (req, res): Promise<void> => {
  const parsed = UnsubscribeNewsletterBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid unsubscribe token." });
    return;
  }
  const tokenHash = hashNewsletterToken(parsed.data.token);
  let unsubscribed = false;
  await db.transaction(async (tx) => {
    const [subscriber] = await tx
      .select()
      .from(marketplaceNewsletterSubscribers)
      .where(eq(marketplaceNewsletterSubscribers.unsubscribeTokenHash, tokenHash))
      .for("update");
    if (
      !subscriber ||
      !["pending_confirmation", "active"].includes(subscriber.status)
    ) {
      return;
    }
    const previousStatus = subscriber.status;
    const [updated] = await tx
      .update(marketplaceNewsletterSubscribers)
      .set({
        status: "unsubscribed",
        unsubscribedAt: new Date(),
        confirmationTokenHash: null,
        confirmationTokenExpiresAt: null,
        unsubscribeTokenHash: null,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(marketplaceNewsletterSubscribers.id, subscriber.id),
          or(
            eq(marketplaceNewsletterSubscribers.status, "pending_confirmation"),
            eq(marketplaceNewsletterSubscribers.status, "active"),
          ),
          eq(marketplaceNewsletterSubscribers.unsubscribeTokenHash, tokenHash),
        ),
      )
      .returning();
    if (!updated) return;
    await recordEvent(tx, {
      subscriberId: updated.id,
      eventType: "unsubscribed",
      actorType: "subscriber",
      previousStatus,
      status: "unsubscribed",
      source: NEWSLETTER_CONSENT_SOURCE,
    });
    unsubscribed = true;
  });

  res.json(
    UnsubscribeNewsletterResponse.parse(
      publicAcknowledgement(
        unsubscribed ? "unsubscribed" : "invalid_or_expired",
        unsubscribed ? "Your address has been unsubscribed." : "This unsubscribe link is invalid or already used.",
      ),
    ),
  );
});

router.get("/admin/newsletter/subscribers", async (req, res): Promise<void> => {
  if (!(await requireAdminIdentity(req, res))) return;
  const parsed = ListAdminNewsletterSubscribersQueryParams.safeParse(req.query);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid subscriber filters." });
    return;
  }
  const filters = [
    parsed.data.status
      ? eq(marketplaceNewsletterSubscribers.status, parsed.data.status)
      : undefined,
    parsed.data.segment
      ? eq(marketplaceNewsletterSubscribers.segment, parsed.data.segment)
      : undefined,
  ].filter(Boolean);
  const where = filters.length ? and(...(filters as any[])) : undefined;
  const [totalRow] = await db
    .select({ total: count() })
    .from(marketplaceNewsletterSubscribers)
    .where(where);
  const subscribers = await db
    .select()
    .from(marketplaceNewsletterSubscribers)
    .where(where)
    .orderBy(desc(marketplaceNewsletterSubscribers.createdAt))
    .limit(parsed.data.limit)
    .offset(parsed.data.offset);
  res.json(
    ListAdminNewsletterSubscribersResponse.parse({
      subscribers: subscribers.map(subscriberResponse),
      total: Number(totalRow?.total ?? 0),
      limit: parsed.data.limit,
      offset: parsed.data.offset,
    }),
  );
});

router.get(
  "/admin/newsletter/subscribers/:subscriberId/events",
  async (req, res): Promise<void> => {
    if (!(await requireAdminIdentity(req, res))) return;
    const params = ListAdminNewsletterSubscriberEventsParams.safeParse(req.params);
    if (!params.success) {
      res.status(400).json({ error: "Invalid subscriber." });
      return;
    }
    const [subscriber] = await db
      .select({ id: marketplaceNewsletterSubscribers.id })
      .from(marketplaceNewsletterSubscribers)
      .where(eq(marketplaceNewsletterSubscribers.id, params.data.subscriberId));
    if (!subscriber) {
      res.status(404).json({ error: "Subscriber not found." });
      return;
    }
    const events = await db
      .select()
      .from(marketplaceNewsletterEvents)
      .where(eq(marketplaceNewsletterEvents.subscriberId, subscriber.id))
      .orderBy(desc(marketplaceNewsletterEvents.occurredAt));
    res.json(ListAdminNewsletterSubscriberEventsResponse.parse(events));
  },
);

router.post(
  "/admin/newsletter/subscribers/:subscriberId/suppress",
  async (req, res): Promise<void> => {
    const admin = await requireAdminIdentity(req, res);
    if (!admin) return;
    const params = SuppressAdminNewsletterSubscriberParams.safeParse(req.params);
    const parsed = SuppressAdminNewsletterSubscriberBody.safeParse(req.body);
    if (!params.success || !parsed.success) {
      res.status(400).json({ error: "Invalid subscriber or suppression reason." });
      return;
    }
    const result = await db.transaction(async (tx) => {
      const [subscriber] = await tx
        .select()
        .from(marketplaceNewsletterSubscribers)
        .where(eq(marketplaceNewsletterSubscribers.id, params.data.subscriberId))
        .for("update");
      if (!subscriber) return null;
      if (subscriber.status === "suppressed") return subscriber;
      const now = new Date();
      const [updated] = await tx
        .update(marketplaceNewsletterSubscribers)
        .set({
          status: "suppressed",
          suppressedAt: now,
          suppressionReason: parsed.data.reason.trim(),
          suppressedBy: admin.userId,
          confirmationTokenHash: null,
          confirmationTokenExpiresAt: null,
          unsubscribeTokenHash: null,
          updatedAt: now,
        })
        .where(eq(marketplaceNewsletterSubscribers.id, subscriber.id))
        .returning();
      if (!updated) return null;
      await recordEvent(tx, {
        subscriberId: updated.id,
        eventType: "suppressed",
        actorType: "admin",
        actorId: admin.userId,
        previousStatus: subscriber.status,
        status: "suppressed",
        source: "admin_console",
        details: { reasonRecorded: true },
      });
      return updated;
    });
    if (!result) {
      res.status(404).json({ error: "Subscriber not found." });
      return;
    }
    res.json(SuppressAdminNewsletterSubscriberResponse.parse(subscriberResponse(result)));
  },
);

export default router;
