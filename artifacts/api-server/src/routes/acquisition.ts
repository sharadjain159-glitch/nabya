import acquisitionStages from '../../../../lib/shared/acquisition-stages.json';
import { randomUUID } from "node:crypto";
import { clerkClient, getAuth } from "@clerk/express";
import { Router, type IRouter, type Request, type Response } from "express";
import { and, desc, eq, isNull, or, sql } from "drizzle-orm";
import {
  db, marketplaceAcquisitionLeadActivities, marketplaceAcquisitionLeads,
  marketplaceAcquisitionSupportCases, marketplaceAcquisitionSupportMessages,
  marketplaceDriverAccounts, marketplaceDriverProfiles, marketplaceProviderAccounts,
  marketplaceProviderProfiles,
} from "@workspace/db";
import {
  CreateAcquisitionInterestBody, CreateAcquisitionLeadBody,
  CreateMyAcquisitionSupportCaseBody, LinkAcquisitionLeadBody,
  TransitionAcquisitionLeadBody, UpdateAcquisitionLeadBody,
  UpdateAcquisitionSupportCaseBody,
} from "@workspace/api-zod";
import { requireAdminIdentity, requireMarketplaceIdentity } from "./marketplace";

const router: IRouter = Router();
const categories = ["food", "pharmacy", "grocery", "parcel", "laundry", "trades", "shopping", "rides"] as const;
const stages = new Set(["new_lead", "ready_to_contact", "contacted", "replied", "interested", "application_started", "information_submitted", "under_review", "more_information_required", "approved", "active", "declined", "not_interested", "rejected", "suspended", "deactivated"]);
const transitions: Record<string, string[]> = acquisitionStages;
const norm = (value?: string) => value?.trim().toLowerCase() || null;
const phoneNorm = (value?: string) => value?.replace(/\D/g, "") || null;
const websiteNorm = (value?: string) => value?.trim().toLowerCase().replace(/^https?:\/\//, "").replace(/\/+$/, "") || null;
const id = (value: string | string[] | undefined) => Array.isArray(value) ? value[0] : value;
const date = (value: Date | null) => value?.toISOString() ?? null;

function leadResponse(lead: typeof marketplaceAcquisitionLeads.$inferSelect) {
  return { id: lead.id, category: lead.category, stage: lead.stage, source: lead.source,
    businessName: lead.businessName, contactName: lead.contactName, email: lead.email,
    phone: lead.phone, website: lead.website, abn: lead.abn, suburb: lead.suburb,
    city: lead.city, state: lead.state, description: lead.description, notes: lead.notes,
    lastContactAt: date(lead.lastContactAt), nextContactAt: date(lead.nextContactAt),
    linkedClerkUserId: lead.linkedClerkUserId, linkedProviderId: lead.linkedProviderId,
    linkedDriverId: lead.linkedDriverId, driverEligibilityApproved: Boolean(lead.driverEligibilityApprovedAt), requestedInformation: lead.requestedInformation, nextStep: lead.nextStep, pendingLegalConfirmation: lead.pendingLegalConfirmation,
    accountCreated: Boolean(lead.linkedClerkUserId), ownershipLinked: Boolean(lead.linkedProviderId || lead.linkedDriverId), complianceReviewStatus: null, stripeSandboxStatus: null, activationStatus: null, createdAt: lead.createdAt.toISOString(), updatedAt: lead.updatedAt.toISOString() };
}
async function progressResponse(lead: typeof marketplaceAcquisitionLeads.$inferSelect, userId: string) {
  const [providerAccount, driverAccount] = await Promise.all([
    db.select().from(marketplaceProviderAccounts).where(eq(marketplaceProviderAccounts.clerkUserId, userId)).then(([account]) => account),
    db.select().from(marketplaceDriverAccounts).where(eq(marketplaceDriverAccounts.clerkUserId, userId)).then(([account]) => account),
  ]);
  const isDriverApplication =
    Boolean(lead.linkedDriverId) ||
    Boolean(lead.driverEligibilityApprovedAt) ||
    (lead.category === "rides" && !lead.linkedProviderId);
  const hasMatchingOperationalProfile = isDriverApplication
    ? Boolean(lead.linkedDriverId && driverAccount?.driverId === lead.linkedDriverId)
    : Boolean(lead.linkedProviderId && providerAccount?.providerId === lead.linkedProviderId);
  const hasUnrelatedOperationalOwnership = isDriverApplication
    ? Boolean(providerAccount || (driverAccount && !hasMatchingOperationalProfile))
    : Boolean(driverAccount || (providerAccount && !hasMatchingOperationalProfile));
  const canBeginOperationalOnboarding =
    lead.stage === "application_started" ||
    lead.stage === "more_information_required";
  const stageAllowsOperationalAccess = [
    "application_started",
    "information_submitted",
    "under_review",
    "more_information_required",
    "approved",
    "active",
  ].includes(lead.stage);
  const operationalOnboardingAllowed =
    stageAllowsOperationalAccess &&
    (
      hasMatchingOperationalProfile ||
      (canBeginOperationalOnboarding && !providerAccount && !driverAccount &&
        (!isDriverApplication || Boolean(lead.driverEligibilityApprovedAt)))
    );
  const operationalOnboardingState =
    lead.stage === "interested"
      ? "awaiting_review"
      : hasUnrelatedOperationalOwnership
        ? "ownership_conflict"
        : hasMatchingOperationalProfile
          ? "linked"
          : operationalOnboardingAllowed
            ? "ready"
            : "review_in_progress";
  return {
    id: lead.id,
    category: lead.category,
    stage: lead.stage,
    requestedInformation: lead.requestedInformation,
    nextStep: lead.nextStep,
    pendingLegalConfirmation: lead.pendingLegalConfirmation,
    operationalOnboardingAllowed,
    operationalOnboardingPath: operationalOnboardingAllowed
      ? (isDriverApplication ? "/driver" : "/provider")
      : null,
    operationalOnboardingState,
  };
}
async function adminLeadResponse(lead: typeof marketplaceAcquisitionLeads.$inferSelect) {
  const value = leadResponse(lead);
  if (lead.linkedProviderId) {
    const [profile] = await db.select().from(marketplaceProviderProfiles).where(eq(marketplaceProviderProfiles.providerId, lead.linkedProviderId));
    const [account] = lead.linkedClerkUserId ? await db.select().from(marketplaceProviderAccounts).where(eq(marketplaceProviderAccounts.clerkUserId, lead.linkedClerkUserId)) : [];
    return { ...value, accountCreated: Boolean(account), ownershipLinked: Boolean(account && account.providerId === lead.linkedProviderId), complianceReviewStatus: profile?.status ?? null, stripeSandboxStatus: account?.stripeAccountStatus ?? null, activationStatus: profile?.status ?? null };
  }
  if (lead.linkedDriverId) {
    const [profile] = await db.select().from(marketplaceDriverProfiles).where(eq(marketplaceDriverProfiles.driverId, lead.linkedDriverId));
    const [account] = lead.linkedClerkUserId ? await db.select().from(marketplaceDriverAccounts).where(eq(marketplaceDriverAccounts.clerkUserId, lead.linkedClerkUserId)) : [];
    return { ...value, accountCreated: Boolean(account), ownershipLinked: Boolean(account && account.driverId === lead.linkedDriverId), complianceReviewStatus: profile?.status ?? null, stripeSandboxStatus: account?.stripeAccountStatus ?? null, activationStatus: profile?.status ?? null };
  }
  return value;
}
async function audit(leadId: string, actorType: string, actorId: string | null, activityType: string, previousStage?: string, stage?: string, details?: Record<string, unknown>) {
  await db.insert(marketplaceAcquisitionLeadActivities).values({ id: randomUUID(), leadId, actorType, actorClerkUserId: actorId, activityType, previousStage: previousStage ?? null, stage: stage ?? null, details: details ?? null });
}
async function findLeadForUser(userId: string) {
  const [lead] = await db.select().from(marketplaceAcquisitionLeads).where(eq(marketplaceAcquisitionLeads.linkedClerkUserId, userId));
  return lead;
}
async function getVerifiedPrimaryEmail(req: Request, userId: string) {
  if (process.env.NODE_ENV === "test") {
    return norm(req.header("x-test-user-email") ?? undefined);
  }
  try {
    const user = await clerkClient.users.getUser(userId);
    const primaryEmail = user.emailAddresses.find(
      (email) =>
        email.id === user.primaryEmailAddressId &&
        email.verification?.status === "verified",
    );
    return norm(primaryEmail?.emailAddress);
  } catch {
    return null;
  }
}
function getOptionalAuthenticatedUserId(req: Request) {
  const userId = getAuth(req).userId;
  if (userId) return userId;
  return process.env.NODE_ENV === "test"
    ? req.header("x-test-user-id") ?? undefined
    : undefined;
}
async function createOrClaimAuthenticatedInterest(
  req: Request,
  userId: string,
  input: any,
) {
  const submittedEmail = norm(input.email);
  const verifiedEmail = await getVerifiedPrimaryEmail(req, userId);
  if (!verifiedEmail || submittedEmail !== verifiedEmail) {
    return { error: "verified-email-mismatch" as const };
  }

  return db.transaction(async (tx) => {
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtext(${`acquisition-interest:${userId}`}))`,
    );
    const [alreadyLinked] = await tx
      .select()
      .from(marketplaceAcquisitionLeads)
      .where(eq(marketplaceAcquisitionLeads.linkedClerkUserId, userId));
    if (alreadyLinked) {
      return { lead: alreadyLinked, created: false };
    }

    const [candidate] = await tx
      .select()
      .from(marketplaceAcquisitionLeads)
      .where(
        and(
          eq(marketplaceAcquisitionLeads.normalizedEmail, verifiedEmail),
          isNull(marketplaceAcquisitionLeads.linkedClerkUserId),
        ),
      )
      .orderBy(desc(marketplaceAcquisitionLeads.createdAt));
    const now = new Date();
    if (candidate) {
      const [claimed] = await tx
        .update(marketplaceAcquisitionLeads)
        .set({ linkedClerkUserId: userId, updatedAt: now })
        .where(
          and(
            eq(marketplaceAcquisitionLeads.id, candidate.id),
            isNull(marketplaceAcquisitionLeads.linkedClerkUserId),
          ),
        )
        .returning();
      if (!claimed) throw new Error("acquisition-claim-conflict");
      await tx.insert(marketplaceAcquisitionLeadActivities).values({
        id: randomUUID(),
        leadId: claimed.id,
        actorType: "applicant",
        actorClerkUserId: userId,
        activityType: "applicant_account_linked",
        details: { source: "authenticated_join_submission" },
        occurredAt: now,
      });
      return { lead: claimed, created: false };
    }

    const phone = phoneNorm(input.phone);
    const website = websiteNorm(input.website);
    const duplicateConditions = [
      phone && eq(marketplaceAcquisitionLeads.normalizedPhone, phone),
      website && eq(marketplaceAcquisitionLeads.normalizedWebsite, website),
    ].filter(Boolean);
    if (duplicateConditions.length) {
      const [existingDuplicate] = await tx
        .select({ id: marketplaceAcquisitionLeads.id })
        .from(marketplaceAcquisitionLeads)
        .where(or(...duplicateConditions as any));
      if (existingDuplicate) return { duplicate: true as const };
    }

    const [lead] = await tx
      .insert(marketplaceAcquisitionLeads)
      .values({
        id: randomUUID(),
        category: input.category,
        stage: "interested",
        source: "public_join_form",
        businessName: input.businessName.trim(),
        contactName: input.contactName?.trim() || null,
        email: input.email.trim(),
        phone: input.phone?.trim() || null,
        website: input.website?.trim() || null,
        abn: input.abn?.trim() || null,
        suburb: input.suburb?.trim() || null,
        city: input.city?.trim() || null,
        state: input.state?.trim() || null,
        description: input.description?.trim() || null,
        independentProviderAcknowledged:
          input.independentProviderAcknowledged === true,
        normalizedName: norm(input.businessName)!,
        normalizedEmail: verifiedEmail,
        normalizedPhone: phone,
        normalizedWebsite: website,
        linkedClerkUserId: userId,
        createdAt: now,
        updatedAt: now,
      })
      .returning();
    await tx.insert(marketplaceAcquisitionLeadActivities).values({
      id: randomUUID(),
      leadId: lead.id,
      actorType: "applicant",
      actorClerkUserId: userId,
      activityType: "lead_created",
      stage: "interested",
      details: { source: "authenticated_join_submission" },
      occurredAt: now,
    });
    return { lead, created: true };
  });
}
async function findOrClaimLeadForUser(req: Request, userId: string) {
  const linkedLead = await findLeadForUser(userId);
  if (linkedLead) return linkedLead;

  const verifiedEmail = await getVerifiedPrimaryEmail(req, userId);
  if (!verifiedEmail) return undefined;

  const [candidate] = await db
    .select()
    .from(marketplaceAcquisitionLeads)
    .where(
      and(
        eq(marketplaceAcquisitionLeads.normalizedEmail, verifiedEmail),
        isNull(marketplaceAcquisitionLeads.linkedClerkUserId),
      ),
    );
  if (!candidate) return undefined;

  const [claimed] = await db
    .update(marketplaceAcquisitionLeads)
    .set({ linkedClerkUserId: userId, updatedAt: new Date() })
    .where(
      and(
        eq(marketplaceAcquisitionLeads.id, candidate.id),
        isNull(marketplaceAcquisitionLeads.linkedClerkUserId),
      ),
    )
    .returning();
  if (!claimed) return findLeadForUser(userId);

  await audit(claimed.id, "applicant", userId, "applicant_account_linked");
  return claimed;
}
async function caseResponse(item: typeof marketplaceAcquisitionSupportCases.$inferSelect) {
  const messages = await db.select().from(marketplaceAcquisitionSupportMessages).where(eq(marketplaceAcquisitionSupportMessages.caseId, item.id)).orderBy(marketplaceAcquisitionSupportMessages.createdAt);
  return { id: item.id, leadId: item.leadId, status: item.status, subject: item.subject,
    messages: messages.map((message) => ({ id: message.id, body: message.body, authorType: message.authorType, createdAt: message.createdAt.toISOString() })),
    createdAt: item.createdAt.toISOString(), updatedAt: item.updatedAt.toISOString() };
}
async function duplicate(email: string | null, phone: string | null, website: string | null) {
  const conditions = [email && eq(marketplaceAcquisitionLeads.normalizedEmail, email), phone && eq(marketplaceAcquisitionLeads.normalizedPhone, phone), website && eq(marketplaceAcquisitionLeads.normalizedWebsite, website)].filter(Boolean);
  if (!conditions.length) return undefined;
  const [existing] = await db.select({ id: marketplaceAcquisitionLeads.id }).from(marketplaceAcquisitionLeads).where(or(...conditions as any));
  return existing;
}
async function createLead(input: any, source: string, stage: string, actorType: string, actorId: string | null) {
  const email = norm(input.email), phone = phoneNorm(input.phone), website = websiteNorm(input.website);
  if (await duplicate(email, phone, website)) return null;
  const now = new Date();
  try {
    const [lead] = await db.insert(marketplaceAcquisitionLeads).values({ id: randomUUID(), category: input.category, stage, source,
      businessName: input.businessName.trim(), contactName: input.contactName?.trim() || null, email: input.email?.trim() || null, phone: input.phone?.trim() || null, website: input.website?.trim() || null, abn: input.abn?.trim() || null, suburb: input.suburb?.trim() || null, city: input.city?.trim() || null, state: input.state?.trim() || null, description: input.description?.trim() || null, independentProviderAcknowledged: input.independentProviderAcknowledged === true, notes: input.notes?.trim() || null, normalizedName: norm(input.businessName)!, normalizedEmail: email, normalizedPhone: phone, normalizedWebsite: website, createdAt: now, updatedAt: now }).returning();
    await audit(lead.id, actorType, actorId, "lead_created", undefined, stage);
    return lead;
  } catch (error: any) { if (error?.code === "23505") return null; throw error; }
}

router.post("/acquisition/interest", async (req: Request, res: Response): Promise<void> => {
  const parsed = CreateAcquisitionInterestBody.safeParse(req.body);
  if (!parsed.success) { res.status(400).json({ error: parsed.error.message }); return; }
  const userId = getOptionalAuthenticatedUserId(req);
  if (userId) {
    const result = await createOrClaimAuthenticatedInterest(
      req,
      userId,
      parsed.data,
    );
    if ("error" in result) {
      res.status(409).json({
        error:
          "Use the verified primary email address on your signed-in account.",
      });
      return;
    }
    if ("duplicate" in result) {
      res.status(409).json({ error: "An interest record already exists." });
      return;
    }
    res
      .status(result.created ? 201 : 200)
      .json({ id: result.lead.id, stage: result.lead.stage });
    return;
  }
  const lead = await createLead(parsed.data, "public_join_form", "interested", "public", null);
  if (!lead) { res.status(409).json({ error: "An interest record already exists." }); return; }
  res.status(201).json({ id: lead.id, stage: "interested" });
});
router.get("/acquisition/me", async (req, res): Promise<void> => {
  const identity = await requireMarketplaceIdentity(req, res); if (!identity) return;
  const lead = await findOrClaimLeadForUser(req, identity.userId);
  if (!lead) { res.status(404).json({ error: "No linked acquisition lead" }); return; }
  res.json(await progressResponse(lead, identity.userId));
});
router.post("/acquisition/support", async (req, res): Promise<void> => {
  const identity = await requireMarketplaceIdentity(req, res); if (!identity) return;
  const parsed = CreateMyAcquisitionSupportCaseBody.safeParse(req.body); if (!parsed.success) { res.status(400).json({ error: parsed.error.message }); return; }
  const lead = await findLeadForUser(identity.userId); if (!lead) { res.status(404).json({ error: "No linked acquisition lead" }); return; }
  const now = new Date(), caseId = randomUUID();
  const [item] = await db.insert(marketplaceAcquisitionSupportCases).values({ id: caseId, leadId: lead.id, status: "open", subject: parsed.data.subject, createdByClerkUserId: identity.userId, createdAt: now, updatedAt: now }).returning();
  await db.insert(marketplaceAcquisitionSupportMessages).values({ id: randomUUID(), caseId, body: parsed.data.message, authorType: "applicant", authorClerkUserId: identity.userId, createdAt: now });
  res.status(201).json(await caseResponse(item));
});
router.get("/acquisition/support", async (req, res): Promise<void> => {
  const identity = await requireMarketplaceIdentity(req, res); if (!identity) return;
  const lead = await findLeadForUser(identity.userId); if (!lead) { res.json([]); return; }
  const items = await db.select().from(marketplaceAcquisitionSupportCases).where(eq(marketplaceAcquisitionSupportCases.leadId, lead.id)).orderBy(desc(marketplaceAcquisitionSupportCases.createdAt));
  res.json(await Promise.all(items.map(caseResponse)));
});

router.get("/admin/acquisition/leads", async (req, res): Promise<void> => { if (!(await requireAdminIdentity(req, res))) return; const leads = await db.select().from(marketplaceAcquisitionLeads).orderBy(desc(marketplaceAcquisitionLeads.createdAt)); res.json(await Promise.all(leads.map(adminLeadResponse))); });
router.post("/admin/acquisition/leads", async (req, res): Promise<void> => { const admin = await requireAdminIdentity(req, res); if (!admin) return; const parsed = CreateAcquisitionLeadBody.safeParse(req.body); if (!parsed.success) { res.status(400).json({ error: parsed.error.message }); return; } const lead = await createLead(parsed.data, parsed.data.source, "new_lead", "admin", admin.userId); if (!lead) { res.status(409).json({ error: "A lead with that contact identifier already exists." }); return; } res.status(201).json(await adminLeadResponse(lead)); });
router.patch("/admin/acquisition/leads/:leadId", async (req, res): Promise<void> => {
  const admin = await requireAdminIdentity(req, res); if (!admin) return; const parsed = UpdateAcquisitionLeadBody.safeParse(req.body); if (!parsed.success) { res.status(400).json({ error: parsed.error.message }); return; }
  const leadId = id(req.params.leadId); if (!leadId) { res.status(400).json({ error: "Invalid lead id" }); return; } const [existing] = await db.select().from(marketplaceAcquisitionLeads).where(eq(marketplaceAcquisitionLeads.id, leadId)); if (!existing) { res.status(404).json({ error: "Lead not found" }); return; }
  const patch: Record<string, unknown> = { ...parsed.data, updatedAt: new Date() };
  for (const field of ["contactName", "email", "phone", "website", "notes", "nextStep"] as const) if (field in parsed.data && !parsed.data[field]?.trim()) patch[field] = null;
  if ("businessName" in parsed.data) patch.normalizedName = norm(parsed.data.businessName);
  if ("email" in parsed.data) patch.normalizedEmail = norm(parsed.data.email);
  if ("phone" in parsed.data) patch.normalizedPhone = phoneNorm(parsed.data.phone);
  if ("website" in parsed.data) patch.normalizedWebsite = websiteNorm(parsed.data.website);
  try {
    const [lead] = await db.update(marketplaceAcquisitionLeads).set(patch as any).where(eq(marketplaceAcquisitionLeads.id, existing.id)).returning();
    await audit(lead.id, "admin", admin.userId, "lead_updated"); res.json(await adminLeadResponse(lead));
  } catch (error: any) { if (error?.code === "23505") { res.status(409).json({ error: "A lead with that normalized business and location already exists." }); return; } throw error; }
});
router.patch("/admin/acquisition/leads/:leadId/link", async (req, res): Promise<void> => {
  const admin = await requireAdminIdentity(req, res); if (!admin) return; const parsed = LinkAcquisitionLeadBody.safeParse(req.body); if (!parsed.success) { res.status(400).json({ error: parsed.error.message }); return; }
  if (!!parsed.data.providerId === !!parsed.data.driverId) { res.status(400).json({ error: "Link exactly one existing provider or driver profile." }); return; }
  const leadId = id(req.params.leadId); if (!leadId) { res.status(400).json({ error: "Invalid lead id" }); return; } const [lead] = await db.select().from(marketplaceAcquisitionLeads).where(eq(marketplaceAcquisitionLeads.id, leadId)); if (!lead) { res.status(404).json({ error: "Lead not found" }); return; }
  if (parsed.data.providerId) { const [profile] = await db.select().from(marketplaceProviderProfiles).where(eq(marketplaceProviderProfiles.providerId, parsed.data.providerId)); const [account] = await db.select().from(marketplaceProviderAccounts).where(eq(marketplaceProviderAccounts.clerkUserId, parsed.data.clerkUserId)); if (!profile || !account || account.providerId !== profile.providerId) { res.status(404).json({ error: "Existing authenticated provider profile not found" }); return; } }
  if (parsed.data.driverId) { const [profile] = await db.select().from(marketplaceDriverProfiles).where(eq(marketplaceDriverProfiles.driverId, parsed.data.driverId)); const [account] = await db.select().from(marketplaceDriverAccounts).where(eq(marketplaceDriverAccounts.clerkUserId, parsed.data.clerkUserId)); if (!profile || !account || account.driverId !== profile.driverId) { res.status(404).json({ error: "Existing authenticated driver profile not found" }); return; } }
  const [updated] = await db.update(marketplaceAcquisitionLeads).set({ linkedClerkUserId: parsed.data.clerkUserId, linkedProviderId: parsed.data.providerId ?? null, linkedDriverId: parsed.data.driverId ?? null, updatedAt: new Date() }).where(eq(marketplaceAcquisitionLeads.id, lead.id)).returning();
  await audit(lead.id, "admin", admin.userId, "lead_linked", undefined, undefined, { profileType: parsed.data.providerId ? "provider" : "driver" }); res.json(await adminLeadResponse(updated));
});
router.patch("/admin/acquisition/leads/:leadId/stage", async (req, res): Promise<void> => {
  const admin = await requireAdminIdentity(req, res); if (!admin) return; const parsed = TransitionAcquisitionLeadBody.safeParse(req.body); if (!parsed.success) { res.status(400).json({ error: parsed.error.message }); return; }
  const leadId = id(req.params.leadId); if (!leadId) { res.status(400).json({ error: "Invalid lead id" }); return; } const [lead] = await db.select().from(marketplaceAcquisitionLeads).where(eq(marketplaceAcquisitionLeads.id, leadId)); if (!lead) { res.status(404).json({ error: "Lead not found" }); return; }
  if (!stages.has(parsed.data.stage) || !transitions[lead.stage]?.includes(parsed.data.stage)) { res.status(409).json({ error: "This acquisition stage transition is not allowed." }); return; }
  if (parsed.data.stage === "approved" || parsed.data.stage === "active") {
    let operational = false;
    if (lead.linkedProviderId && lead.linkedClerkUserId) { const [profile] = await db.select().from(marketplaceProviderProfiles).where(eq(marketplaceProviderProfiles.providerId, lead.linkedProviderId)); const [account] = await db.select().from(marketplaceProviderAccounts).where(eq(marketplaceProviderAccounts.clerkUserId, lead.linkedClerkUserId)); operational = profile?.status === "active" && account?.providerId === lead.linkedProviderId && account.status === "active"; }
    if (lead.linkedDriverId && lead.linkedClerkUserId) { const [profile] = await db.select().from(marketplaceDriverProfiles).where(eq(marketplaceDriverProfiles.driverId, lead.linkedDriverId)); const [account] = await db.select().from(marketplaceDriverAccounts).where(eq(marketplaceDriverAccounts.clerkUserId, lead.linkedClerkUserId)); operational ||= profile?.status === "active" && account?.driverId === lead.linkedDriverId && account.status === "active"; }
    if (!operational) { res.status(409).json({ error: "Approved or active acquisition stages require an already active linked operational profile; this endpoint does not approve or activate profiles." }); return; }
  }
  const [updated] = await db.update(marketplaceAcquisitionLeads).set({ stage: parsed.data.stage, updatedAt: new Date() }).where(eq(marketplaceAcquisitionLeads.id, lead.id)).returning();
  await audit(lead.id, "admin", admin.userId, "stage_changed", lead.stage, updated.stage, parsed.data.note ? { note: parsed.data.note } : undefined); res.json(await adminLeadResponse(updated));
});
router.patch("/admin/acquisition/leads/:leadId/driver-eligibility", async (req, res): Promise<void> => {
  const admin = await requireAdminIdentity(req, res); if (!admin) return;
  if (typeof req.body?.approved !== "boolean" || Object.keys(req.body).some((key) => key !== "approved")) {
    res.status(400).json({ error: "Provide an approved boolean." }); return;
  }
  const leadId = id(req.params.leadId);
  if (!leadId) { res.status(400).json({ error: "Invalid lead id" }); return; }
  const result = await db.transaction(async (tx) => {
    const [lead] = await tx.select().from(marketplaceAcquisitionLeads)
      .where(eq(marketplaceAcquisitionLeads.id, leadId)).for("update");
    if (!lead) return { status: 404 as const };
    if (!["application_started", "more_information_required"].includes(lead.stage) ||
        lead.linkedProviderId || lead.linkedDriverId ||
        (req.body.approved && lead.category === "trades")) {
      return { status: 409 as const };
    }
    if (Boolean(lead.driverEligibilityApprovedAt) === req.body.approved) {
      return { status: 200 as const, lead };
    }
    const [updated] = await tx.update(marketplaceAcquisitionLeads)
      .set({ driverEligibilityApprovedAt: req.body.approved ? new Date() : null, updatedAt: new Date() })
      .where(eq(marketplaceAcquisitionLeads.id, lead.id)).returning();
    await tx.insert(marketplaceAcquisitionLeadActivities).values({
      id: randomUUID(), leadId: lead.id, actorType: "admin", actorClerkUserId: admin.userId,
      activityType: req.body.approved ? "driver_eligibility_approved" : "driver_eligibility_revoked",
      stage: lead.stage, occurredAt: new Date(),
    });
    return { status: 200 as const, lead: updated };
  });
  if (result.status === 404) { res.status(404).json({ error: "Lead not found" }); return; }
  if (result.status === 409) { res.status(409).json({ error: "Driver eligibility requires an invited, unlinked driver-capable application" }); return; }
  res.json(await adminLeadResponse(result.lead));
});
router.get("/admin/acquisition/support", async (req, res): Promise<void> => { if (!(await requireAdminIdentity(req, res))) return; const items = await db.select().from(marketplaceAcquisitionSupportCases).orderBy(desc(marketplaceAcquisitionSupportCases.createdAt)); res.json(await Promise.all(items.map(caseResponse))); });
router.patch("/admin/acquisition/support/:caseId", async (req, res): Promise<void> => {
  const admin = await requireAdminIdentity(req, res); if (!admin) return; const parsed = UpdateAcquisitionSupportCaseBody.safeParse(req.body); if (!parsed.success || (!parsed.data.status && !parsed.data.message)) { res.status(400).json({ error: parsed.success ? "Provide a status or message" : parsed.error.message }); return; }
  const caseId = id(req.params.caseId); if (!caseId) { res.status(400).json({ error: "Invalid case id" }); return; } const [item] = await db.select().from(marketplaceAcquisitionSupportCases).where(eq(marketplaceAcquisitionSupportCases.id, caseId)); if (!item) { res.status(404).json({ error: "Support case not found" }); return; }
  const now = new Date(); const [updated] = await db.update(marketplaceAcquisitionSupportCases).set({ status: parsed.data.status ?? item.status, resolvedAt: parsed.data.status === "resolved" ? now : null, updatedAt: now }).where(eq(marketplaceAcquisitionSupportCases.id, item.id)).returning();
  if (parsed.data.message) await db.insert(marketplaceAcquisitionSupportMessages).values({ id: randomUUID(), caseId: item.id, body: parsed.data.message, authorType: "admin", authorClerkUserId: admin.userId, createdAt: now });
  res.json(await caseResponse(updated));
});
router.get("/admin/acquisition/templates", async (req, res): Promise<void> => {
  if (!(await requireAdminIdentity(req, res))) return;
  const templates = categories.flatMap((category) => ([
    ["intro", `Join NABYA: ${category}`, `NABYA is an Australian technology marketplace connecting customers with independent ${category} providers. There is no monthly subscription initially; NABYA earns a transaction commission where applicable. Joining is subject to review and does not guarantee approval.`],
    ["follow_up", `Following up: ${category}`, `Following up on your NABYA interest. Independent provider onboarding remains subject to review; no customers, income, orders, or approval are guaranteed.`],
    ["final_follow_up", `Final draft follow-up: ${category}`, `This is a draft-only NABYA follow-up for independent ${category} providers. No outreach is sent from this system.`],
    ["interested_response", `Next steps: ${category}`, `Thank you for your interest. Please use NABYA's existing account and onboarding process. Information and evidence requirements remain subject to the applicable review process and Pending Legal Confirmation where unresolved.`],
  ].map(([kind, subject, body]) => ({ category, kind, subject, body, draftOnly: true }))));
  res.json(templates);
});
export default router;