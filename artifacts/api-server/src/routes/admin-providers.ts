import { randomUUID } from "node:crypto";
import { Router } from "express";
import { and, asc, desc, eq, ilike, inArray, or, sql } from "drizzle-orm";
import { z } from "@workspace/api-zod";
import {
  db,
  marketplaceProviderProfiles as profiles,
  marketplaceProviderAccounts as accounts,
  marketplaceAcquisitionLeads as leads,
  marketplaceAcquisitionLeadActivities as activities,
  marketplaceDriverAccounts as couriers,
} from "@workspace/db";
import {
  requireAdminIdentity,
  requiredProviderChecks,
  toProviderProfileResponse,
} from "./marketplace";
import {
  getActiveStripeMode,
  getStripeOwnerStatus,
} from "../lib/stripe-connect";
import { providerReviewState } from "../lib/admin-provider-state";

const router = Router();
const filterSchema = z.object({
  q: z.string().trim().max(120).optional(),
  kind: z
    .enum([
      "food",
      "pharmacy",
      "grocery",
      "parcel",
      "laundry",
      "trades",
      "shopping",
    ])
    .optional(),
  status: z
    .enum([
      "pending_review",
      "pending_compliance",
      "active",
      "rejected",
      "suspended",
    ])
    .optional(),
  limit: z.coerce.number().int().min(1).max(100).default(25),
  offset: z.coerce.number().int().min(0).max(100000).default(0),
});

router.get("/admin/providers", async (req, res) => {
  if (!(await requireAdminIdentity(req, res))) return;
  const parsed = filterSchema.safeParse(req.query);
  if (!parsed.success) {
    res
      .status(400)
      .json({
        error:
          "Use a valid service/status, limit 1–100 and nonnegative offset.",
      });
    return;
  }
  const { q, kind, status, limit, offset } = parsed.data;
  const pattern = q ? `%${q.replace(/[\\%_]/g, "\\$&")}%` : undefined;
  const filter = and(
    kind ? eq(profiles.kind, kind) : undefined,
    status ? eq(profiles.status, status) : undefined,
    pattern
      ? or(
          ilike(profiles.name, pattern),
          ilike(profiles.providerId, pattern),
          ilike(profiles.contactEmail, pattern),
        )
      : undefined,
  );
  const [rows, [count]] = await Promise.all([
    db
      .select()
      .from(profiles)
      .where(filter)
      .orderBy(desc(profiles.updatedAt), asc(profiles.providerId))
      .limit(limit)
      .offset(offset),
    db
      .select({ total: sql<number>`count(*)::int` })
      .from(profiles)
      .where(filter),
  ]);
  const ids = rows.map((row) => row.providerId);
  const [owners, applications] = ids.length
    ? await Promise.all([
        db.select().from(accounts).where(inArray(accounts.providerId, ids)),
        db.select().from(leads).where(inArray(leads.linkedProviderId, ids)),
      ])
    : [[], []];
  const ownerIds = owners.map((owner) => owner.clerkUserId);
  const conflicts = ownerIds.length
    ? await db
        .select({ id: couriers.clerkUserId })
        .from(couriers)
        .where(inArray(couriers.clerkUserId, ownerIds))
    : [];
  const mode = getActiveStripeMode();
  res.json({
    mode,
    total: count.total,
    limit,
    offset,
    items: rows.map((profile) => {
      const owner = owners.find(
        (item) => item.providerId === profile.providerId,
      );
      return {
        ...toProviderProfileResponse(profile),
        requiredChecks: requiredProviderChecks(profile.kind),
        ...providerReviewState(
          profile,
          owner,
          applications.filter(
            (item) => item.linkedProviderId === profile.providerId,
          ),
          conflicts.some((item) => item.id === owner?.clerkUserId),
          mode,
        ),
      };
    }),
  });
});

router.patch("/admin/providers/:providerId/status", async (req, res) => {
  const admin = await requireAdminIdentity(req, res);
  if (!admin) return;
  const parsed = z
    .object({
      action: z.enum(["request_review", "suspend"]),
      reason: z.string().trim().min(10).max(1000),
    })
    .strict()
    .safeParse(req.body);
  if (!parsed.success) {
    res
      .status(400)
      .json({
        error:
          "Choose start review or suspend, and provide a reason of at least 10 characters. Activation requires the approval review.",
      });
    return;
  }
  const id = String(req.params.providerId);
  const result = await db.transaction(async (tx) => {
    const [profile] = await tx
      .select()
      .from(profiles)
      .where(eq(profiles.providerId, id))
      .for("update");
    if (!profile) return { status: 404, error: "Provider not found." };
    const [owner] = await tx
      .select()
      .from(accounts)
      .where(eq(accounts.providerId, id));
    const linked = await tx
      .select()
      .from(leads)
      .where(eq(leads.linkedProviderId, id))
      .for("update");
    const conflict = owner
      ? await tx
          .select({ id: couriers.clerkUserId })
          .from(couriers)
          .where(eq(couriers.clerkUserId, owner.clerkUserId))
      : [];
    const state = providerReviewState(
      profile,
      owner,
      linked,
      conflict.length > 0,
      getActiveStripeMode(),
    );
    if (!state.canStartReview) return { status: 409, error: state.blockers[0] };
    const suspend = parsed.data.action === "suspend";
    if (suspend && !["active", "suspended"].includes(profile.status))
      return {
        status: 409,
        error: "Only an active provider can be suspended.",
      };
    const nextStatus = suspend
      ? "suspended"
      : profile.kind === "pharmacy"
        ? "pending_compliance"
        : "pending_review";
    const stage = suspend ? "suspended" : "under_review";
    if (profile.status === nextStatus && linked[0].stage === stage)
      return { status: 200, profile };
    const [updated] = await tx
      .update(profiles)
      .set({ status: nextStatus, updatedAt: new Date() })
      .where(eq(profiles.providerId, id))
      .returning();
    await tx
      .update(leads)
      .set({ stage, updatedAt: new Date() })
      .where(eq(leads.id, linked[0].id));
    await tx
      .insert(activities)
      .values({
        id: `ACQ-ACT-${randomUUID()}`,
        leadId: linked[0].id,
        activityType: "profile_status_changed",
        actorType: "admin",
        actorClerkUserId: admin.userId,
        previousStage: linked[0].stage,
        stage,
        details: {
          providerId: id,
          previousStatus: profile.status,
          status: nextStatus,
          reason: parsed.data.reason,
        },
        occurredAt: new Date(),
      });
    return { status: 200, profile: updated };
  });
  if ("error" in result) {
    res.status(result.status).json({ error: result.error });
    return;
  }
  res.json(toProviderProfileResponse(result.profile));
});

router.post(
  "/admin/providers/:providerId/refresh-payment-setup",
  async (req, res) => {
    if (!(await requireAdminIdentity(req, res))) return;
    const [owner] = await db
      .select()
      .from(accounts)
      .where(eq(accounts.providerId, String(req.params.providerId)));
    if (!owner) {
      res.status(404).json({ error: "Provider ownership account not found." });
      return;
    }
    const status = await getStripeOwnerStatus(owner.clerkUserId);
    res.json({
      status: status?.status ?? "not_started",
      ready: Boolean(
        status?.chargesEnabled &&
        status?.payoutsEnabled &&
        status?.detailsSubmitted,
      ),
    });
  },
);
export default router;
