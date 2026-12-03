import { and, desc, eq } from "drizzle-orm";
import {
  db,
  marketplaceProviderProfiles,
  marketplaceOnboardingReviews,
  marketplaceProviderCoverage,
} from "@workspace/db";
import {
  searchAustralianPlaces,
  type StoredLocation,
  type AustralianJurisdiction,
} from "./location-providers";

export type ProviderCoverage = {
  providerId: string;
  approvedProfileUpdatedAt: string;
  approvalReviewId: string;
  approvedServiceArea: string;
  expiresAt: string;
  postcodes: string[];
  /** Explicit provider-approved jurisdictions for national coverage. */
  jurisdictions?: AustralianJurisdiction[];
  /** Verified provider boundary, longitude/latitude pairs. Never an invented LGA rectangle. */
  polygon: Array<[number, number]>;
};
export type PilotCoverage = {
  service: string;
  jurisdiction: string;
  region: string;
  active: boolean;
  regionBoundary: Array<[number, number]>;
  regionEvidenceReference: string;
  providers: ProviderCoverage[];
};
// Activation is a reviewed configuration change, independent of the LIVE lock.
// No postcode, boundary, provider or approval is assumed.
export const laundryPilot: PilotCoverage = {
  service: "laundry",
  jurisdiction: "AU",
  region: "Australia — verified provider service areas",
  active: false,
  providers: [],
  regionBoundary: [],
  regionEvidenceReference: "",
};

export class PilotCoverageError extends Error {
  constructor(public readonly code: string) {
    super(code.replaceAll("_", " "));
  }
}

export function pointInCoverage(
  point: StoredLocation,
  polygon: ProviderCoverage["polygon"],
) {
  if (
    polygon.length < 4 ||
    polygon.some(([x, y]) => !Number.isFinite(x) || !Number.isFinite(y)) ||
    polygon[0][0] !== polygon.at(-1)![0] ||
    polygon[0][1] !== polygon.at(-1)![1]
  )
    return false;
  const x = point.longitude,
    y = point.latitude;
  let inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const [xi, yi] = polygon[i],
      [xj, yj] = polygon[j];
    // Include exact boundary points; postcode and approved-area checks still apply.
    const cross = (x - xi) * (yj - yi) - (y - yi) * (xj - xi);
    if (
      Math.abs(cross) < 1e-10 &&
      x >= Math.min(xi, xj) &&
      x <= Math.max(xi, xj) &&
      y >= Math.min(yi, yj) &&
      y <= Math.max(yi, yj) &&
      (xi !== xj || yi !== yj)
    )
      return true;
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi)
      inside = !inside;
  }
  return inside;
}

export function assertCoveredLocations(
  pilot: PilotCoverage,
  coverage: ProviderCoverage | undefined,
  points: Array<StoredLocation & { postcode?: string }>,
  now = new Date(),
) {
  if (!pilot.active) throw new PilotCoverageError("pilot_not_activated");
  const national = pilot.jurisdiction === "AU";
  if (
    (!national &&
      (!pilot.regionEvidenceReference || pilot.regionBoundary.length < 4)) ||
    !coverage ||
    !Number.isFinite(Date.parse(coverage.expiresAt)) ||
    Date.parse(coverage.expiresAt) <= now.getTime() ||
    !coverage.postcodes.length ||
    (national && !coverage.jurisdictions?.length) ||
    coverage.postcodes.some((p) => !/^\d{4}$/.test(p))
  )
    throw new PilotCoverageError("verified_provider_coverage_required");
  if (
    points.length !== 2 ||
    points.some(
      (p) =>
        (national
          ? !coverage.jurisdictions!.includes(p.jurisdictionCode)
          : p.jurisdictionCode !== pilot.jurisdiction) ||
        !p.postcode ||
        !coverage.postcodes.includes(p.postcode) ||
        (!national && !pointInCoverage(p, pilot.regionBoundary)) ||
        !pointInCoverage(p, coverage.polygon),
    )
  ) {
    throw new PilotCoverageError("pickup_or_return_outside_verified_coverage");
  }
}

export function laundryCoverageEnforced() {
  return (
    process.env.NODE_ENV === "production" ||
    process.env.NABYA_PILOT_COVERAGE_ENFORCED === "true"
  );
}

/** Shared by catalogue visibility, admin readiness and booking validation. */
export async function approvedLaundryCoverage(providerId: string) {
  const [configured] = await db
    .select()
    .from(marketplaceProviderCoverage)
    .where(eq(marketplaceProviderCoverage.providerId, providerId))
    .orderBy(
      desc(marketplaceProviderCoverage.createdAt),
      desc(marketplaceProviderCoverage.id),
    )
    .limit(1);
  const effective = configured
    ? { ...laundryPilot, active: Boolean(configured.coverage) }
    : laundryPilot;
  if (!effective.active)
    throw new PilotCoverageError("provider_booking_area_not_configured");
  const coverage =
    configured?.coverage ??
    laundryPilot.providers.find((p) => p.providerId === providerId);
  if (!coverage)
    throw new PilotCoverageError("verified_provider_coverage_required");
  const [profile] = await db
    .select()
    .from(marketplaceProviderProfiles)
    .where(eq(marketplaceProviderProfiles.providerId, providerId))
    .limit(1);
  const [review] = await db
    .select()
    .from(marketplaceOnboardingReviews)
    .where(
      and(
        eq(marketplaceOnboardingReviews.subjectType, "provider"),
        eq(marketplaceOnboardingReviews.subjectId, providerId),
      ),
    )
    .orderBy(
      desc(marketplaceOnboardingReviews.createdAt),
      desc(marketplaceOnboardingReviews.id),
    )
    .limit(1);
  if (
    !profile ||
    profile.kind !== "laundry" ||
    profile.status !== "active" ||
    !profile.isOpen ||
    !review ||
    review.id !== coverage.approvalReviewId ||
    review.decision !== "approve" ||
    !review.serviceScopes.includes("laundry") ||
    review.evidenceReferences.some(
      (e) =>
        e.expiresAt &&
        Date.parse(`${e.expiresAt.slice(0, 10)}T23:59:59.999Z`) < Date.now(),
    ) ||
    profile.serviceArea !== coverage.approvedServiceArea ||
    profile.updatedAt.toISOString() !== coverage.approvedProfileUpdatedAt
  ) {
    throw new PilotCoverageError("current_approved_provider_area_required");
  }
  // Validate configuration independently of a customer's addresses.
  if (
    !Number.isFinite(Date.parse(coverage.expiresAt)) ||
    Date.parse(coverage.expiresAt) <= Date.now()
  ) {
    throw new PilotCoverageError("verified_provider_coverage_required");
  }
  return { effective, coverage };
}

/** Both addresses are resolved by the server, never by caller coordinates/postcodes. */
export async function validateLaundryPilotLocations(
  providerId: string,
  locations: unknown,
) {
  if (!laundryCoverageEnforced()) return locations;
  const { effective, coverage } = await approvedLaundryCoverage(providerId);
  const supplied = Array.isArray(locations)
    ? (locations as Array<{ locationType?: string; address?: string }>)
    : [];
  const verified = [];
  for (const locationType of ["customer_pickup", "provider_return"]) {
    const matches = supplied.filter((p) => p.locationType === locationType);
    if (matches.length !== 1 || !matches[0].address?.trim())
      throw new PilotCoverageError("pickup_and_return_addresses_required");
    const candidates = await searchAustralianPlaces(matches[0].address.trim());
    const point = candidates.find(
      (p) =>
        p.confidence === "high" &&
        ["building", "street_address", "interpolation"].includes(p.matchType),
    );
    if (!point)
      throw new PilotCoverageError("verified_street_address_required");
    // Extract only from the server geocoder's canonical address, not user input.
    const postcode = point.address.match(
      /\b(?:NSW|VIC|QLD|WA|SA|TAS|ACT|NT|New South Wales|Victoria|Queensland|Western Australia|South Australia|Tasmania|Australian Capital Territory|Northern Territory)[,\s]+(\d{4})\b/i,
    )?.[1];
    verified.push({ ...point, postcode, locationType });
  }
  assertCoveredLocations(effective, coverage, verified);
  return verified.map(({ postcode: _postcode, ...location }) => location);
}
