import { and, eq } from "drizzle-orm";
import { db, marketplaceRideVehicleEligibility, marketplaceRides, marketplaceTransactionLocations, marketplacePaymentAttempts } from "@workspace/db";
import { evaluateRideEligibility } from "./ride-eligibility";
import type { AustralianJurisdiction } from "./location-providers";
import { isSubjectServiceRestricted, meetsPremiumQualityThreshold } from "./marketplace-phase5";
import { isCredentialServiceEligible, isCredentialServiceEligibleForJurisdiction } from "./marketplace-credentials";

function evaluateStoredRideEligibility(
  row: typeof marketplaceRideVehicleEligibility.$inferSelect,
) {
  return evaluateRideEligibility({
    jurisdictionCode: row.jurisdictionCode as AustralianJurisdiction,
    vehicleYear: row.vehicleYear,
    doors: row.doors,
    seats: row.seats,
    registrationStatus: row.registrationStatus,
    ctpStatus: row.ctpStatus,
    roadworthinessStatus: row.roadworthinessStatus,
    rideshareInsuranceStatus: row.rideshareInsuranceStatus,
    seatbeltsWorking: row.seatbeltsWorking === true,
    windowsWorking: row.windowsWorking === true,
    climateControlWorking: row.climateControlWorking === true,
    safeConditionAttested: row.safeConditionAttested === true,
    cleanInteriorAttested: row.cleanInteriorAttested === true,
    bodySuitableAttested: row.bodySuitableAttested === true,
    premiumApprovedVehicle: row.premiumApprovedVehicle === true,
    premiumExcellentPresentation:
      row.premiumExcellentPresentation === true,
    premiumInterior: row.premiumInterior === true,
    premiumClimateControl: row.premiumClimateControl === true,
  });
}

export async function isDriverEligibleForRideTierAtJurisdiction(
  driverId: string,
  tier: "standard" | "premium",
  jurisdiction: string,
  requireVehicleApproval = false,
) {
  if (await isSubjectServiceRestricted("driver", driverId, "rides")) {
    return false;
  }
  if (!(await isCredentialServiceEligible("courier", driverId, "rides"))) {
    return false;
  }
  const [eligibility] = await db
    .select()
    .from(marketplaceRideVehicleEligibility)
    .where(eq(marketplaceRideVehicleEligibility.driverId, driverId));
  if (!eligibility) return !requireVehicleApproval && tier === "standard";
  if (
    eligibility.jurisdictionCode.trim().toUpperCase() !==
    jurisdiction.trim().toUpperCase()
  ) {
    return false;
  }
  const evaluation = evaluateStoredRideEligibility(eligibility);
  const reviewStatus =
    tier === "premium"
      ? eligibility.premiumReviewStatus
      : eligibility.standardReviewStatus;
  if (reviewStatus !== "approved" || !evaluation[tier].eligible) return false;
  if (tier === "premium" && !(await meetsPremiumQualityThreshold(driverId))) {
    return false;
  }
  return isCredentialServiceEligibleForJurisdiction(
    "courier",
    driverId,
    "rides",
    jurisdiction,
  );
}

export async function isDriverEligibleForRideClaim(
  driverId: string,
  ride: typeof marketplaceRides.$inferSelect,
  requireVehicleApproval = false,
) {
  if (ride.paymentId) {
    const [payment] = await db.select({ mode: marketplacePaymentAttempts.stripeMode }).from(marketplacePaymentAttempts)
      .where(eq(marketplacePaymentAttempts.id, ride.paymentId));
    requireVehicleApproval ||= payment?.mode === "live";
  }
  const locations = await db.select().from(marketplaceTransactionLocations).where(and(eq(marketplaceTransactionLocations.resourceType, "ride"), eq(marketplaceTransactionLocations.resourceId, ride.id)));
  const pickup = locations.find(
    (location) => location.locationType === "passenger_pickup",
  );
  const jurisdiction =
    pickup?.jurisdictionCode?.trim().toUpperCase() ??
    "UNKNOWN";
  if (jurisdiction === "UNKNOWN") {
    if (requireVehicleApproval || ride.rideTier === "premium") return false;
    const [eligibility] = await db
      .select({ driverId: marketplaceRideVehicleEligibility.driverId })
      .from(marketplaceRideVehicleEligibility)
      .where(eq(marketplaceRideVehicleEligibility.driverId, driverId));
    return (
      !eligibility &&
      (await isCredentialServiceEligible("courier", driverId, "rides"))
    );
  }
  return isDriverEligibleForRideTierAtJurisdiction(
    driverId,
    ride.rideTier === "premium" ? "premium" : "standard",
    jurisdiction,
    requireVehicleApproval,
  );
}
