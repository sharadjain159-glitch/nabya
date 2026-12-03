import type { AustralianJurisdiction } from "./location-providers";

export type RideEligibilityInput = {
  jurisdictionCode: AustralianJurisdiction;
  vehicleYear: number;
  doors: number;
  seats: number;
  registrationStatus: string;
  ctpStatus: string;
  roadworthinessStatus: string;
  rideshareInsuranceStatus: string;
  seatbeltsWorking: boolean;
  windowsWorking: boolean;
  climateControlWorking: boolean;
  safeConditionAttested: boolean;
  cleanInteriorAttested: boolean;
  bodySuitableAttested: boolean;
  premiumApprovedVehicle: boolean;
  premiumExcellentPresentation: boolean;
  premiumInterior: boolean;
  premiumClimateControl: boolean;
  /**
   * Phase 3 credentials are service and jurisdiction scoped. If a rides
   * credential is enrolled, it must be current, verified, and jurisdiction
   * matching; no location or vehicle claim can bypass that gate.
   */
  ridesCredential?: {
    enrolled: boolean;
    lifecycle: string;
    jurisdictionCode: string;
    expiresAt: string;
  };
};

export type RideEligibilityResult = {
  eligible: boolean;
  reasons: string[];
  maxVehicleAgeYears: number;
  evaluatedAt: string;
};

function commonReasons(
  input: RideEligibilityInput,
  currentYear: number,
  today: string,
) {
  const reasons: string[] = [];
  if (currentYear - input.vehicleYear > 15) {
    reasons.push("Vehicle is older than the Standard rolling age limit");
  }
  if (input.doors < 4) reasons.push("Vehicle must have at least four doors");
  if (input.seats < 4) reasons.push("Vehicle must have suitable passenger seating");
  if (input.registrationStatus !== "verified") reasons.push("Registration is not verified");
  if (input.ctpStatus !== "verified") reasons.push("CTP status is not verified");
  if (input.roadworthinessStatus !== "verified") {
    reasons.push("Roadworthiness is not verified");
  }
  if (input.rideshareInsuranceStatus !== "verified") {
    reasons.push("Rideshare insurance is not verified");
  }
  if (!input.seatbeltsWorking) reasons.push("Working seatbelts are required");
  if (!input.windowsWorking) reasons.push("Working windows are required");
  if (!input.climateControlWorking) reasons.push("Working air-conditioning or climate control is required");
  if (!input.safeConditionAttested) reasons.push("Safe mechanical condition has not been attested");
  if (!input.cleanInteriorAttested) reasons.push("Clean interior has not been attested");
  if (!input.bodySuitableAttested) reasons.push("Suitable body condition has not been attested");
  if (
    input.ridesCredential?.enrolled &&
    (input.ridesCredential.lifecycle !== "verified" ||
      input.ridesCredential.jurisdictionCode !== input.jurisdictionCode ||
      input.ridesCredential.expiresAt < today)
  ) {
    reasons.push("Current rides credentials are not verified for this jurisdiction");
  }
  return reasons;
}

export function evaluateRideEligibility(
  input: RideEligibilityInput,
  now = new Date(),
) {
  const currentYear = now.getUTCFullYear();
  const common = commonReasons(
    input,
    currentYear,
    now.toISOString().slice(0, 10),
  );
  const standardReasons = [...common];
  const premiumReasons = common.filter(
    (reason) => reason !== "Vehicle is older than the Standard rolling age limit",
  );
  if (currentYear - input.vehicleYear > 7) {
    premiumReasons.push("Vehicle is older than the Premium rolling age limit");
  }
  if (!input.premiumApprovedVehicle) {
    premiumReasons.push("Vehicle is not approved for Premium service");
  }
  if (!input.premiumExcellentPresentation) {
    premiumReasons.push("Premium presentation has not been attested");
  }
  if (!input.premiumInterior) premiumReasons.push("Premium interior has not been attested");
  if (!input.premiumClimateControl) {
    premiumReasons.push("Premium climate control has not been attested");
  }
  const evaluatedAt = now.toISOString();
  const result = (reasons: string[], maxVehicleAgeYears: number): RideEligibilityResult => ({
    eligible: reasons.length === 0,
    reasons,
    maxVehicleAgeYears,
    evaluatedAt,
  });
  return {
    standard: result(standardReasons, 15),
    premium: result(premiumReasons, 7),
  };
}