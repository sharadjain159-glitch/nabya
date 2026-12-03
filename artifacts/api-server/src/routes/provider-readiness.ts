import { randomUUID } from "node:crypto";
import { Router } from "express";
import { and, desc, eq, sql } from "drizzle-orm";
import { z } from "@workspace/api-zod";
import {
  db,
  marketplaceProviderProfiles as profiles,
  marketplaceProviderCoverage as coverage,
  marketplaceOnboardingReviews as reviews,
} from "@workspace/db";
import { requireAdminIdentity } from "./marketplace";
import {
  pointInCoverage,
  approvedLaundryCoverage,
} from "../lib/pilot-coverage";
const router = Router();
const areaBody = z.object({
  postcodes: z
    .array(z.string().regex(/^\d{4}$/))
    .min(1)
    .max(1000),
  jurisdictions: z
    .array(z.enum(["NSW", "VIC", "QLD", "WA", "SA", "TAS", "ACT", "NT"]))
    .min(1)
    .max(8),
  polygon: z
    .array(
      z.tuple([z.number().min(112).max(154), z.number().min(-44).max(-10)]),
    )
    .min(4)
    .max(1000),
  expiresAt: z.string().datetime({ offset: true }),
});
router.get("/admin/provider-readiness", async (req, res) => {
  if (!(await requireAdminIdentity(req, res))) return;
  const rows = await db
    .select()
    .from(profiles)
    .where(eq(profiles.kind, "laundry"));
  const result = [];
  for (const profile of rows) {
    const [latest] = await db
      .select()
      .from(coverage)
      .where(eq(coverage.providerId, profile.providerId))
      .orderBy(desc(coverage.createdAt), desc(coverage.id))
      .limit(1);
    const saved = latest?.coverage;
    result.push({
      providerId: profile.providerId,
      name: profile.name,
      status: profile.status,
      serviceArea: profile.serviceArea,
      coverage: saved ?? null,
      bookingReady: Boolean(
        await approvedLaundryCoverage(profile.providerId).catch(() => null),
      ),
    });
  }
  res.json(result);
});
router.put(
  "/admin/provider-profiles/:providerId/coverage",
  async (req, res) => {
    const admin = await requireAdminIdentity(req, res);
    if (!admin) return;
    const disabled = req.body?.enabled === false;
    const parsed = disabled ? null : areaBody.safeParse(req.body);
    if (parsed && !parsed.success) {
      res.status(400).json({ error: parsed.error.flatten() });
      return;
    }
    const area = parsed?.success ? parsed.data : null;
    if (area) {
      const origin = area.polygon[0];
      const validRing = pointInCoverage(
        {
          longitude: origin[0],
          latitude: origin[1],
          address: "",
          source: "manual",
          jurisdictionCode: area.jurisdictions[0],
        },
        area.polygon,
      );
      const signedArea = area.polygon
        .slice(1)
        .reduce(
          (sum, p, i) =>
            sum + area.polygon[i][0] * p[1] - p[0] * area.polygon[i][1],
          0,
        );
      if (
        !validRing ||
        Math.abs(signedArea) < 1e-10 ||
        Date.parse(area.expiresAt) <= Date.now()
      ) {
        res
          .status(400)
          .json({
            error: "Provide a closed, nonempty boundary and future expiry.",
          });
        return;
      }
    }
    const result = await db.transaction(async (tx) => {
      const [profile] = await tx
        .select()
        .from(profiles)
        .where(eq(profiles.providerId, req.params.providerId))
        .for("update");
      if (!profile || profile.kind !== "laundry") return null;
      const [review] = await tx
        .select()
        .from(reviews)
        .where(
          and(
            eq(reviews.subjectType, "provider"),
            eq(reviews.subjectId, profile.providerId),
          ),
        )
        .orderBy(desc(reviews.createdAt), desc(reviews.id))
        .limit(1);
      if (
        area &&
        (profile.status !== "active" ||
          !review ||
          review.decision !== "approve" ||
          !review.serviceScopes.includes("laundry"))
      )
        return false;
      const [saved] = await tx
        .insert(coverage)
        .values({
          id: `coverage-${randomUUID()}`,
          providerId: profile.providerId,
          updatedBy: admin.userId,
          // Use insertion time after the profile lock, rather than transaction start.
          createdAt: sql`clock_timestamp()`,
          coverage: area
            ? {
                ...area,
                providerId: profile.providerId,
                approvedProfileUpdatedAt: profile.updatedAt.toISOString(),
                approvedServiceArea: profile.serviceArea,
                approvalReviewId: review!.id,
              }
            : null,
        })
        .returning();
      return saved;
    });
    if (result === null) {
      res.status(404).json({ error: "Laundry provider not found" });
      return;
    }
    if (result === false) {
      res
        .status(409)
        .json({
          error:
            "Approve the provider profile before enabling its booking area.",
        });
      return;
    }
    res.json(result);
  },
);
export default router;
