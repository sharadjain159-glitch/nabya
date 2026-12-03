import { randomUUID } from "node:crypto";
import { and, asc, desc, eq, inArray, ne } from "drizzle-orm";
import {
  db,
  marketplaceCredentialAuditEvents,
  marketplaceCredentialRecords,
  type MarketplaceCredentialRecord,
} from "@workspace/db";
import {
  isAustralianJurisdictionCode,
  normalizeTradeCategory,
  phase6RequirementsFor,
  type Phase6SubjectType,
} from "./marketplace-phase6-policy";

const RETENTION_MS = 7 * 365.25 * 24 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

export type CredentialSubjectType = "provider" | "courier";

/** Deliberately excludes credential number, document and insurance references. */
export function publicCredentialProjection(row: MarketplaceCredentialRecord) {
  return {
    id: row.id,
    subjectType: row.subjectType,
    subjectId: row.subjectId,
    service: row.service,
    credentialType: row.credentialType,
    frameworkVersion: row.frameworkVersion,
    jurisdiction: row.jurisdiction,
    issuingAuthority: row.issuingAuthority,
    issueDate: row.issueDate,
    expiryDate: row.expiryDate,
    lifecycle: effectiveCredentialLifecycle(row),
    submittedAt: row.submittedAt.toISOString(),
    decidedAt: row.decidedAt?.toISOString() ?? null,
    supersedesCredentialId: row.supersedesCredentialId,
    version: row.version,
    reminder30DueAt: row.reminder30DueAt?.toISOString() ?? null,
    reminder7DueAt: row.reminder7DueAt?.toISOString() ?? null,
    reviewReminderDate: row.reviewReminderDate,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export function adminCredentialProjection(row: MarketplaceCredentialRecord) {
  return {
    ...publicCredentialProjection(row),
    accountUserId: row.accountUserId,
    credentialNumber: row.credentialNumber,
    insuranceProviderName: row.insuranceProviderName,
    insurancePolicyReference: row.insurancePolicyReference,
    insuranceCoverageType: row.insuranceCoverageType,
    insuranceCoverageLimit: row.insuranceCoverageLimit,
    insuranceMetadata: row.insuranceMetadata,
    documentReference: row.documentReference,
    privateMetadata: row.privateMetadata,
    reviewReminderDate: row.reviewReminderDate,
    decidedByUserId: row.decidedByUserId,
    privateReviewNotes: row.privateReviewNotes,
    reminder30RecordedAt: row.reminder30RecordedAt?.toISOString() ?? null,
    reminder7RecordedAt: row.reminder7RecordedAt?.toISOString() ?? null,
    retainedUntil: row.retainedUntil.toISOString(),
  };
}

function todayUtc(at = new Date()) {
  return at.toISOString().slice(0, 10);
}

export function effectiveCredentialLifecycle(row: Pick<
  MarketplaceCredentialRecord,
  "lifecycle" | "expiryDate"
>) {
  if (
    row.lifecycle === "verified" &&
    row.expiryDate < todayUtc()
  ) {
    return "expired" as const;
  }
  return row.lifecycle;
}

/**
 * Legacy subjects have no Phase 3 rows and remain eligible. Legacy rows retain
 * the Phase 3 all-current-row rule. A Phase 6 marker explicitly enrolls a
 * subject/service in the policy map, which then fails closed until every
 * applicable requirement has a current verified row.
 */
export async function isCredentialServiceEligible(
  subjectType: CredentialSubjectType,
  subjectId: string,
  service: string,
  options: {
    jurisdictionCode?: string;
    tradeCategory?: string;
    enforceJurisdictionForLegacy?: boolean;
  } = {},
) {
  const rows = await db
    .select()
    .from(marketplaceCredentialRecords)
    .where(
      and(
        eq(marketplaceCredentialRecords.subjectType, subjectType),
        eq(marketplaceCredentialRecords.subjectId, subjectId),
        eq(marketplaceCredentialRecords.service, service),
        ne(marketplaceCredentialRecords.lifecycle, "superseded"),
      ),
    );
  // Kept explicit to make the legacy exception obvious in code review.
  if (rows.length === 0) return true;
  const phase6Rows = rows.filter((row) => row.frameworkVersion === "phase6");
  if (!phase6Rows.length) {
    return rows.every(
      (row) =>
        effectiveCredentialLifecycle(row) === "verified" &&
        (!options.enforceJurisdictionForLegacy ||
          row.jurisdiction?.trim().toUpperCase() ===
            options.jurisdictionCode?.trim().toUpperCase()),
    );
  }
  return phase6RequirementsSatisfied(
    phase6Rows,
    subjectType,
    service,
    options,
  );
}

export async function isCredentialServiceEligibleForJurisdiction(
  subjectType: CredentialSubjectType,
  subjectId: string,
  service: string,
  jurisdictionCode: string,
  options: { tradeCategory?: string } = {},
) {
  return isCredentialServiceEligible(subjectType, subjectId, service, {
    jurisdictionCode,
    tradeCategory: options.tradeCategory,
    enforceJurisdictionForLegacy: true,
  });
}

export function phase6RequirementsSatisfied(
  rows: Array<Pick<
    MarketplaceCredentialRecord,
    "credentialType" | "jurisdiction" | "privateMetadata" | "lifecycle" | "expiryDate"
  >>,
  subjectType: Phase6SubjectType,
  service: string,
  options: { jurisdictionCode?: string; tradeCategory?: string } = {},
) {
  const privateTradeCategory = rows.find((row) => {
    const metadata = row.privateMetadata;
    return metadata && typeof metadata === "object" && "tradeCategory" in metadata;
  })?.privateMetadata as Record<string, unknown> | null | undefined;
  const tradeCategory =
    options.tradeCategory ??
    (typeof privateTradeCategory?.tradeCategory === "string"
      ? privateTradeCategory.tradeCategory
      : undefined);
  const required = phase6RequirementsFor(service, subjectType, {
    jurisdictionCode: options.jurisdictionCode,
    tradeCategory,
  });
  if (!required.length) return false;
  if (
    options.jurisdictionCode &&
    !isAustralianJurisdictionCode(options.jurisdictionCode)
  ) {
    return false;
  }
  const expectedJurisdiction = options.jurisdictionCode?.trim().toUpperCase();
  return required.every((requirement) =>
    rows.some((row) => {
      if (
        row.credentialType !== requirement.id &&
        !requirement.aliases?.includes(row.credentialType)
      ) {
        return false;
      }
      if (effectiveCredentialLifecycle(row) !== "verified") return false;
      if (
        requirement.jurisdictionRequired &&
        (!row.jurisdiction ||
          !isAustralianJurisdictionCode(row.jurisdiction) ||
          (expectedJurisdiction &&
            row.jurisdiction.trim().toUpperCase() !== expectedJurisdiction))
      ) {
        return false;
      }
      if (service === "trades" && requirement.id === "trade_licence") {
        const metadata = row.privateMetadata;
        if (!metadata || typeof metadata !== "object") return false;
        const category = (metadata as Record<string, unknown>).tradeCategory;
        if (typeof category !== "string" || !category.trim()) return false;
        if (
          tradeCategory &&
          normalizeTradeCategory(category) !== normalizeTradeCategory(tradeCategory)
        ) {
          return false;
        }
      }
      return true;
    }),
  );
}

export async function credentialRowsForSubject(
  subjectType: CredentialSubjectType,
  subjectId: string,
) {
  return db
    .select()
    .from(marketplaceCredentialRecords)
    .where(
      and(
        eq(marketplaceCredentialRecords.subjectType, subjectType),
        eq(marketplaceCredentialRecords.subjectId, subjectId),
      ),
    )
    .orderBy(
      asc(marketplaceCredentialRecords.service),
      desc(marketplaceCredentialRecords.createdAt),
    );
}

function auditSnapshot(row: MarketplaceCredentialRecord) {
  return {
    id: row.id,
    subjectType: row.subjectType,
    subjectId: row.subjectId,
    service: row.service,
    credentialType: row.credentialType,
    jurisdiction: row.jurisdiction,
    issuingAuthority: row.issuingAuthority,
    credentialNumber: row.credentialNumber,
    insuranceProviderName: row.insuranceProviderName,
    insurancePolicyReference: row.insurancePolicyReference,
    insuranceCoverageType: row.insuranceCoverageType,
    insuranceCoverageLimit: row.insuranceCoverageLimit,
    insuranceMetadata: row.insuranceMetadata,
    issueDate: row.issueDate,
    expiryDate: row.expiryDate,
    documentReference: row.documentReference,
    lifecycle: row.lifecycle,
    version: row.version,
  };
}

export function credentialRetentionDate(from = new Date()) {
  return new Date(from.getTime() + RETENTION_MS);
}

/**
 * Re-opens evidence after a material profile change. No approval is inherited
 * by a replacement profile or by an unrelated service.
 */
export async function reopenCredentialsForServices(
  subjectType: CredentialSubjectType,
  subjectId: string,
  services: string[],
  actorUserId: string,
) {
  if (!services.length) return 0;
  const now = new Date();
  const rows = await db
    .select()
    .from(marketplaceCredentialRecords)
    .where(
      and(
        eq(marketplaceCredentialRecords.subjectType, subjectType),
        eq(marketplaceCredentialRecords.subjectId, subjectId),
        inArray(marketplaceCredentialRecords.service, services),
        ne(marketplaceCredentialRecords.lifecycle, "superseded"),
        ne(marketplaceCredentialRecords.lifecycle, "under_review"),
      ),
    );
  for (const row of rows) {
    await db.transaction(async (tx) => {
      await tx
        .update(marketplaceCredentialRecords)
        .set({
          lifecycle: "under_review",
          decidedAt: null,
          decidedByUserId: null,
          privateReviewNotes: null,
          updatedAt: now,
        })
      .where(eq(marketplaceCredentialRecords.id, row.id));
      await tx.insert(marketplaceCredentialAuditEvents).values({
        id: `CRED-AUD-${randomUUID()}`,
        credentialId: row.id,
        subjectType: row.subjectType,
        subjectId: row.subjectId,
        service: row.service,
        eventType: "reopened",
        fromLifecycle: row.lifecycle,
        toLifecycle: "under_review",
        actorUserId,
        snapshot: auditSnapshot(row),
        occurredAt: now,
        retainedUntil: credentialRetentionDate(now),
      });
    });
  }
  return rows.length;
}

export type CredentialProcessingResult = {
  reminders30Recorded: number;
  reminders7Recorded: number;
  expired: number;
};

/**
 * Deterministic system/admin processing. It only records due events; it does
 * not send or imply delivery of email, push, or any other notification.
 */
export async function processMarketplaceCredentialExpiryAndReminders(
  actorUserId = "system",
  at = new Date(),
): Promise<CredentialProcessingResult> {
  const result: CredentialProcessingResult = {
    reminders30Recorded: 0,
    reminders7Recorded: 0,
    expired: 0,
  };
  const rows = await db
    .select()
    .from(marketplaceCredentialRecords)
    .where(ne(marketplaceCredentialRecords.lifecycle, "superseded"));
  for (const row of rows) {
    await db.transaction(async (tx) => {
      const patch: Partial<typeof marketplaceCredentialRecords.$inferInsert> = {
        updatedAt: at,
      };
      const events: Array<{
        eventType: "reminder_30_day" | "reminder_7_day" | "expired";
        fromLifecycle: string;
        toLifecycle: string;
        snapshot: Record<string, unknown>;
      }> = [];
      const thirtyDue =
        row.lifecycle === "verified" &&
        row.reminder30DueAt &&
        row.reminder30DueAt.getTime() <= at.getTime() &&
        !row.reminder30RecordedAt;
      const sevenDue =
        row.lifecycle === "verified" &&
        row.reminder7DueAt &&
        row.reminder7DueAt.getTime() <= at.getTime() &&
        !row.reminder7RecordedAt;
      if (thirtyDue) {
        patch.reminder30RecordedAt = at;
        events.push({
          eventType: "reminder_30_day",
          fromLifecycle: row.lifecycle,
          toLifecycle: row.lifecycle,
          snapshot: { ...auditSnapshot(row), reminder: "30_day" },
        });
      }
      if (sevenDue) {
        patch.reminder7RecordedAt = at;
        events.push({
          eventType: "reminder_7_day",
          fromLifecycle: row.lifecycle,
          toLifecycle: row.lifecycle,
          snapshot: { ...auditSnapshot(row), reminder: "7_day" },
        });
      }
      const shouldExpire =
        row.lifecycle === "verified" && row.expiryDate < todayUtc(at);
      if (shouldExpire) {
        patch.lifecycle = "expired";
        events.push({
          eventType: "expired",
          fromLifecycle: row.lifecycle,
          toLifecycle: "expired",
          snapshot: auditSnapshot(row),
        });
      }
      if (!events.length) return;
      await tx
        .update(marketplaceCredentialRecords)
        .set(patch)
        .where(eq(marketplaceCredentialRecords.id, row.id));
      for (const event of events) {
        const inserted = await tx
          .insert(marketplaceCredentialAuditEvents)
          .values({
            id: `CRED-AUD-${randomUUID()}`,
            credentialId: row.id,
            subjectType: row.subjectType,
            subjectId: row.subjectId,
            service: row.service,
            eventType: event.eventType,
            fromLifecycle: event.fromLifecycle,
            toLifecycle: event.toLifecycle,
            actorUserId,
            snapshot: event.snapshot,
            occurredAt: at,
            retainedUntil: credentialRetentionDate(at),
          })
          .onConflictDoNothing()
          .returning({ id: marketplaceCredentialAuditEvents.id });
        if (!inserted.length) continue;
        if (event.eventType === "reminder_30_day") result.reminders30Recorded++;
        if (event.eventType === "reminder_7_day") result.reminders7Recorded++;
        if (event.eventType === "expired") result.expired++;
      }
    });
  }
  return result;
}