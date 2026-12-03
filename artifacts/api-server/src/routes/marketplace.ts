import supportContact from "../../../../lib/shared/support-contact.json";
import { listAdminPaymentDisputes, getAdminPaymentDispute } from "../lib/admin-disputes";
import { newOrderLimitError, publicOrderPolicy } from "../lib/order-limits";
import { parcelInputError, parcelOfferingSize } from "../lib/parcel-contract";
import { cancelUnpaidDraft } from "../lib/stripe-connect";
import { randomUUID } from "node:crypto";
import { listOpenReviewFlags, resolveReviewFlag, scanForOrphanedPaidAttempts, raiseReviewFlag } from "../lib/orphaned-payments";
import { sweepStaleCheckoutAttempts } from "../lib/stale-checkout-attempts";
import { isCompletionStatus, recordProviderCompletion } from "../lib/completion-confirmation";
import { serviceAcceptsBookings, serviceReadinessEnforced } from "../lib/service-readiness-gate";
import { createPricingSnapshot, commissionInCents, quotedCustomerFee, INITIAL_COMMISSION_PERCENT } from "../lib/pricing-policy";
import { pricingReport } from "../lib/pricing-reporting";
import { Router, type IRouter, type Request, type Response } from "express";
import { clerkClient, getAuth } from "@clerk/express";
import { and, desc, eq, inArray, isNull, ne, or, sql } from "drizzle-orm";
import {
  db,
  marketplaceCredentialAuditEvents,
  marketplaceCredentialRecords,
  marketplaceAcquisitionLeadActivities,
  marketplaceAcquisitionLeads,
  marketplaceDriverAccounts,
  marketplaceDriverProfiles,
  marketplaceDeliveryEngagements,
  marketplaceOrders,
  marketplaceTransactionLocations,
  marketplaceCurrentLiveTracking,
  marketplaceRideVehicleEligibility,
  isMarketplaceTrackingStale,
  MARKETPLACE_TRACKING_STALE_AFTER_MS,
  marketplaceOnboardingReviews,
  marketplacePaymentAttempts,
  marketplaceConversions,
  marketplacePaymentDisputes,
  marketplacePayouts,
  marketplaceProviderAccounts,
  marketplaceProviderProfiles,
  marketplaceRefunds,
  marketplaceRides,
  marketplaceServiceReadiness,
  marketplaceSettings,
  marketplaceWorkerComplianceProfiles,
  marketplaceWorkerComplianceRecords,
  marketplaceWorkerInsuranceAuditEvents,
  marketplaceWorkerInsuranceEvidence,
} from "@workspace/db";
import { z } from "@workspace/api-zod";
import {
  assertAustralianCoordinate,
  calculateRoute,
  geocodeAustralianAddress,
  reverseGeocodeAustralianPoint,
  searchAustralianPlaces,
  type AustralianJurisdiction,
  type GeoPoint,
} from "../lib/location-providers";
import { buildNavigationPlan, type NavigationLocation } from "../lib/navigation";
import { evaluateRideEligibility } from "../lib/ride-eligibility";
import { isDriverEligibleForRideClaim, isDriverEligibleForRideTierAtJurisdiction } from "../lib/ride-recipient-eligibility";
import { isMarketplacePayoutReadyForCurrentMode as isMarketplacePayoutReady, providerOwnershipIssues } from "../lib/marketplace-readiness";
import { providerReviewState } from '../lib/admin-provider-state';
import {
  AcknowledgeWorkerComplianceNoticeParams,
  ClaimDriverAccountBody,
  ClaimProviderAccountBody,
  CreateAdminWorkerComplianceRecordBody,
  CreateAdminWorkerComplianceRecordParams,
  CreateDriverProfileBody,
  CreateProviderProfileBody,
  CreateOrderBody,
  CreateRideBody,
  CalculateAustralianRouteBody,
  GeocodeAustralianAddressBody,
  GetTransactionTrackingParams,
  GetWorkerNavigationParams,
  ReverseGeocodeAustralianPointBody,
  UpdateWorkerLocationBody,
  UpdateWorkerLocationParams,
  SubmitRideVehicleEligibilityBody,
  ReviewRideVehicleEligibilityBody,
  ReviewRideVehicleEligibilityParams,
  CreateWorkerComplianceDisputeBody,
  CreateWorkerFeedbackBody,
  DecideRequestBody,
  GetAdminWorkerComplianceParams,
  GetAdminWorkerInsuranceParams,
  RecordAdminWorkerInsuranceReminderBody,
  RecordAdminWorkerInsuranceReminderParams,
  ReviewAdminWorkerInsuranceEvidenceBody,
  ReviewAdminWorkerInsuranceEvidenceParams,
  ApproveTestDemoProviderBody,
  ApproveSandboxTestDriverBody,
  ReviewProviderProfileBody,
  ReviewDriverProfileBody,
  RequestWorkerInsuranceUploadUrlBody,
  UpdateCommissionBody,
  UpdateDriverAvailabilityBody,
  UpdateOrderStatusBody,
  UpdateRideStatusBody,
  UpdateWorkerComplianceProfileBody,
  SubmitWorkerInsuranceEvidenceBody,
} from "@workspace/api-zod";
import {
  calculateOrderAccounting,
  NABYA_COURIER_COMMISSION_LABEL,
  NABYA_COURIER_COMMISSION_RATE_PERCENT,
  PLATFORM_COURIER_SETTLEMENT_POLICY,
  PARCEL_COMPLETION_SETTLEMENT_POLICY,
} from "../lib/marketplace-payments";
import { createAdminOrderStripeRefund, createAdminResourceStripeRefund, reconcileOrderStripeRefunds } from "../lib/stripe-refunds";
import { getActiveStripeMode, isLiveFinancialModeEnabled } from "../lib/stripe-connect";
import { StripeConnectError } from "../lib/stripe-connect";
import { processOrderCourierSettlement } from "../lib/order-courier-settlement";
import { logger } from "../lib/logger";
import {
  validateLaundryPilotLocations,
  laundryCoverageEnforced,
  approvedLaundryCoverage,
  PilotCoverageError,
} from "../lib/pilot-coverage";
import { trackConversionEvent, requestAttribution, registrationEvent, conversionDebug } from "../lib/conversions";
import { WORKER_COVERAGE_SCOPE } from "../lib/worker-coverage-scope";
import {
  requestPrivateInsuranceUpload,
  validatePrivateInsuranceObject,
} from "../lib/private-insurance-storage";
import {
  isSubjectServiceRestricted,
} from "../lib/marketplace-phase5";
import {
  historicalDriverProfiles,
  historicalProviderProfiles,
  isHistoricalDriverProfileId,
  isHistoricalProviderProfileId,
  planStage2Backfill,
  STAGE_2_CONFIRMATION,
} from "../lib/marketplace-stage2-backfill";
import {
  adminCredentialProjection,
  credentialRetentionDate,
  effectiveCredentialLifecycle,
  phase6RequirementsSatisfied,
  isCredentialServiceEligible,
  processMarketplaceCredentialExpiryAndReminders,
  publicCredentialProjection,
  reopenCredentialsForServices,
} from "../lib/marketplace-credentials";
import {
  isAustralianJurisdictionCode,
  normalizeTradeCategory,
  phase6RequirementsFor,
} from "../lib/marketplace-phase6-policy";

const router: IRouter = Router();

async function captureFirstProviderApproval(
  profile: { providerId: string; kind: string },
  environment?: "demo",
) {
  try {
    const approvals = await db.select().from(marketplaceOnboardingReviews).where(and(
      eq(marketplaceOnboardingReviews.subjectType, "provider"),
      eq(marketplaceOnboardingReviews.subjectId, profile.providerId),
      eq(marketplaceOnboardingReviews.decision, "approve"),
    ));
    // Excludes historical approvals and re-review after edits, even if the
    // earlier tracking call failed. This is not a historical backfill.
    if (approvals.length !== 1) return;
    const [owner] = await db.select().from(marketplaceProviderAccounts)
      .where(eq(marketplaceProviderAccounts.providerId, profile.providerId));
    if (!owner) return;
    const [registration] = await db.select().from(marketplaceConversions).where(and(
      eq(marketplaceConversions.name, "ProviderRegistrationCompleted"),
      eq(marketplaceConversions.subjectId, profile.providerId),
      eq(marketplaceConversions.userId, owner.clerkUserId),
    ));
    await trackConversionEvent({
      name: "ProviderApproved", identity: profile.providerId,
      subjectId: profile.providerId, userId: owner.clerkUserId,
      service: profile.kind as typeof MARKETPLACE_SERVICES[number],
      origin: "admin_approval", environment, attribution: registration?.attribution,
    });
  } catch { conversionDebug("ProviderApproved", "tracking_unavailable"); }
}

const TEST_DEMO_PROVIDER = {
  id: "provider-1d09f0e6-0c36-4b11-9e55-a76a5a8b6770",
  name: "Nabya Test Kitchen",
  kind: "food",
} as const;
const TEST_DEMO_APPROVAL_CHECK = "test_demo_provider_only";
const TEST_DEMO_APPROVAL_PREFIX =
  "[TEST/DEMO APPROVAL — NO EXTERNAL COMPLIANCE EVIDENCE CLAIMED]";
const SANDBOX_TEST_DRIVER_NAME = "NABYA Test Courier";
const SANDBOX_TEST_DRIVER_APPROVAL_CHECK = "sandbox_test_courier_only";
const SANDBOX_TEST_DRIVER_APPROVAL_REASON =
  "[TEST/SANDBOX APPROVAL — NO EXTERNAL COMPLIANCE EVIDENCE CLAIMED] Sandbox functional testing — no real-world compliance approval";

const MARKETPLACE_SERVICES = [
  "food",
  "rides",
  "pharmacy",
  "grocery",
  "parcel",
  "laundry",
  "trades",
  "shopping",
] as const;
const SERVICE_READINESS_STATUSES = [
  "draft",
  "compliance_review",
  "ready",
  "live",
] as const;
type MarketplaceService = (typeof MARKETPLACE_SERVICES)[number];
type ServiceReadinessStatus = (typeof SERVICE_READINESS_STATUSES)[number];

const credentialSubmissionBody = z.object({
  service: z.enum(MARKETPLACE_SERVICES),
  credentialType: z.string().trim().min(1).max(120),
  frameworkVersion: z.enum(["phase3", "phase6"]).optional(),
  jurisdiction: z.string().trim().min(1).max(120).optional(),
  issuingAuthority: z.string().trim().min(1).max(240).optional(),
  credentialNumber: z.string().trim().min(1).max(240).optional(),
  issueDate: z.string().date(),
  expiryDate: z.string().date(),
  insuranceProviderName: z.string().trim().max(240).optional(),
  insurancePolicyReference: z.string().trim().max(240).optional(),
  insuranceCoverageType: z.string().trim().max(120).optional(),
  insuranceCoverageLimit: z.string().trim().max(120).optional(),
  insuranceMetadata: z.record(z.string(), z.unknown()).optional(),
  privateMetadata: z.record(z.string(), z.unknown()).optional(),
  reviewReminderDate: z.string().date().optional(),
  supersedesCredentialId: z.string().trim().min(1).optional(),
});
const credentialReviewBody = z.object({
  lifecycle: z.enum([
    "under_review",
    "verified",
    "more_information_required",
    "rejected",
    "expired",
  ]),
  privateReviewNotes: z.string().max(5000).optional(),
});

type CredentialRecord = typeof marketplaceCredentialRecords.$inferSelect;

function validatePhase6Submission(
  input: z.infer<typeof credentialSubmissionBody>,
  subjectType: "provider" | "courier",
  profileTradeCategory?: string,
) {
  if (input.frameworkVersion !== "phase6") return null;
  const requirement = phase6RequirementsFor(input.service, subjectType).find(
    ({ id, aliases }) =>
      id === input.credentialType || aliases?.includes(input.credentialType),
  );
  if (!requirement) {
    return `Credential type ${input.credentialType} is not a Phase 6 requirement for ${subjectType}/${input.service}`;
  }
  if (requirement.jurisdictionRequired && !input.jurisdiction) {
    return `${input.credentialType} requires a jurisdiction`;
  }
  if (
    requirement.jurisdictionRequired &&
    !isAustralianJurisdictionCode(input.jurisdiction)
  ) {
    return `${input.credentialType} requires an Australian state or territory jurisdiction code`;
  }
  if (input.service === "trades" && requirement.id === "trade_licence") {
    const category = input.privateMetadata?.tradeCategory;
    if (typeof category !== "string" || !category.trim()) {
      return "Trade licence submissions require privateMetadata.tradeCategory";
    }
    if (
      profileTradeCategory &&
      normalizeTradeCategory(category) !== normalizeTradeCategory(profileTradeCategory)
    ) {
      return "Trade licence category must match the owned trade profile";
    }
  }
  return null;
}

function credentialAuditSnapshot(row: CredentialRecord) {
  return {
    id: row.id,
    subjectType: row.subjectType,
    subjectId: row.subjectId,
    service: row.service,
    credentialType: row.credentialType,
    frameworkVersion: row.frameworkVersion,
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
    privateMetadata: row.privateMetadata,
    reviewReminderDate: row.reviewReminderDate,
    lifecycle: row.lifecycle,
    version: row.version,
  };
}

function isMarketplaceService(value: unknown): value is MarketplaceService {
  return (
    typeof value === "string" &&
    MARKETPLACE_SERVICES.includes(value as MarketplaceService)
  );
}

function isServiceReadinessStatus(
  value: unknown,
): value is ServiceReadinessStatus {
  return (
    typeof value === "string" &&
    SERVICE_READINESS_STATUSES.includes(value as ServiceReadinessStatus)
  );
}

async function getServiceReadiness() {
  const stored = await db.select().from(marketplaceServiceReadiness);
  const byService = new Map(stored.map((row) => [row.service, row]));
  return MARKETPLACE_SERVICES.map((service) => {
    const row = byService.get(service);
    return {
      service,
      status: isServiceReadinessStatus(row?.status) ? row.status : "draft",
      reviewNotes: row?.reviewNotes ?? null,
      updatedAt: row?.updatedAt?.toISOString() ?? null,
    };
  });
}

/** Rejects a new booking for a service an admin has not marked ready/live (only when enforcement is on). */
async function rejectIfServiceNotReady(service: unknown, res: Response) {
  if (!serviceReadinessEnforced() || !isMarketplaceService(service)) return false;
  const readiness = (await getServiceReadiness()).find((entry) => entry.service === service);
  if (readiness && serviceAcceptsBookings(readiness.status)) return false;
  res.status(409).json({
    error: "This service is not accepting bookings yet",
    code: "service_not_ready",
  });
  return true;
}

function isAllowlistedTestDemoProvider(profile: {
  providerId: string;
  name: string;
  kind: string;
}) {
  return (
    profile.providerId === TEST_DEMO_PROVIDER.id &&
    profile.name === TEST_DEMO_PROVIDER.name &&
    profile.kind === TEST_DEMO_PROVIDER.kind
  );
}

function isEligibleSandboxTestDriver(profile: {
  name: string;
  services: string[];
}) {
  return (
    isNonProductionTestMode() &&
    profile.name === SANDBOX_TEST_DRIVER_NAME &&
    profile.services.length > 0 &&
    profile.services.every((service) => driverAcquisitionCategories.has(service))
  );
}

function hasAllowlistedTestDemoApproval(
  profile: { providerId: string; name: string; kind: string },
  reviews: Array<{ checklist: string[] }>,
) {
  return (
    isAllowlistedTestDemoProvider(profile) &&
    reviews.some(({ checklist }) =>
      checklist.includes(TEST_DEMO_APPROVAL_CHECK),
    )
  );
}

const providerComplianceChecks = {
  common: [
    "business_identity_verified",
    "contact_verified",
    "service_area_verified",
    "offerings_verified",
  ],
  food: ["food_business_registration_verified", "food_safety_verified"],
  pharmacy: [
    "pharmacy_licence_verified",
    "pharmacist_registration_verified",
    "pharmacy_otc_scope_verified",
    "pharmacy_insurance_verified",
  ],
  grocery: ["food_business_registration_verified", "food_safety_verified"],
  parcel: ["parcel_prohibited_goods_controls_verified", "parcel_insurance_verified"],
  laundry: ["laundry_premises_safety_verified", "laundry_custody_policy_verified"],
  trades: ["trade_licence_verified", "trade_insurance_verified"],
  shopping: ["shopping_restricted_goods_controls_verified", "shopping_returns_policy_verified"],
} as const;

const courierComplianceChecks = {
  common: [
    "identity_verified",
    "driver_licence_verified",
    "vehicle_registration_verified",
    "transport_requirements_verified",
    "courier_insurance_verified",
  ],
  food: ["safe_goods_handling_verified"],
  pharmacy: ["safe_goods_handling_verified", "pharmacy_delivery_protocol_verified"],
  grocery: ["safe_goods_handling_verified"],
  parcel: ["dangerous_goods_controls_verified"],
  laundry: ["laundry_custody_controls_verified"],
  shopping: ["shopping_restricted_goods_controls_verified"],
  rides: [
    "rideshare_accreditation_verified",
    "rides_vehicle_inspection_verified",
    "rides_ctp_verified",
    "rideshare_insurance_verified",
  ],
} as const;

const allComplianceChecks = new Set<string>([
  ...providerComplianceChecks.common,
  ...Object.values(providerComplianceChecks).flat(),
  ...courierComplianceChecks.common,
  ...Object.values(courierComplianceChecks).flat(),
]);

function uniqueChecks(checks: readonly string[]) {
  return [...new Set(checks)];
}

export function requiredProviderChecks(kind: string) {
  const scoped =
    providerComplianceChecks[kind as keyof typeof providerComplianceChecks] ?? [];
  return uniqueChecks([...providerComplianceChecks.common, ...scoped]);
}

function requiredCourierChecks(services: string[]) {
  return uniqueChecks([
    ...courierComplianceChecks.common,
    ...services.flatMap(
      (service) =>
        courierComplianceChecks[
          service as keyof typeof courierComplianceChecks
        ] ?? [],
    ),
  ]);
}

const driverAcquisitionCategories = new Set([
  "food",
  "pharmacy",
  "grocery",
  "parcel",
  "laundry",
  "shopping",
  "rides",
]);

function resolveDriverAcquisitionCategory(
  existingCategory: string | undefined,
  services: string[],
) {
  if (
    existingCategory &&
    driverAcquisitionCategories.has(existingCategory) &&
    services.includes(existingCategory)
  ) {
    return existingCategory;
  }
  if (services.length === 1 && driverAcquisitionCategories.has(services[0])) {
    return services[0];
  }
  // Preserve the established multi-capability rides-driver path. Delivery-only
  // applicants need an existing category or one unambiguous selected service.
  if (services.includes("rides")) return "rides";
  return null;
}

function driverCategoryMatchesServices(category: string, services: string[]) {
  return (
    driverAcquisitionCategories.has(category) &&
    services.includes(category)
  );
}

function validateComplianceReview(
  decision: "approve" | "reject",
  checklist: string[] | undefined,
  evidenceReferences:
    | Array<{
        check: string;
        reference: string;
        jurisdiction?: string;
        expiresAt?: string;
      }>
    | undefined,
  required: string[],
) {
  const submitted = uniqueChecks(checklist ?? []);
  const unknown = submitted.filter((check) => !allComplianceChecks.has(check));
  if (unknown.length) {
    return `Unknown compliance checks: ${unknown.join(", ")}`;
  }
  const evidence = evidenceReferences ?? [];
  if (
    evidence.some(
      ({ check }) =>
        !allComplianceChecks.has(check) || !submitted.includes(check),
    )
  ) {
    return "Every evidence reference must belong to a submitted compliance check";
  }
  const today = new Date().toISOString().slice(0, 10);
  const expired = evidence.find(
    ({ expiresAt }) => expiresAt !== undefined && expiresAt < today,
  );
  if (expired) {
    return `Expired compliance evidence cannot be approved: ${expired.check}`;
  }
  if (decision !== "approve") return null;
  const missingChecks = required.filter((check) => !submitted.includes(check));
  if (missingChecks.length) {
    return `Required compliance checks are incomplete: ${missingChecks.join(", ")}`;
  }
  const evidenced = new Set(evidence.map(({ check }) => check));
  const missingEvidence = required.filter((check) => !evidenced.has(check));
  if (missingEvidence.length) {
    return `Evidence references are required for: ${missingEvidence.join(", ")}`;
  }
  return null;
}

const orderStatusAliases: Record<string, string> = {
  "order placed": "pending",
  "request sent": "pending",
  "restaurant accepted": "accepted",
  approved: "accepted",
  "pharmacist review required": "review",
  rejected: "rejected",
  accepted: "accepted",
  pending: "pending",
  preparing: "preparing",
  ready: "ready",
  "pickup ready": "pickup_ready",
  pickup_ready: "pickup_ready",
  "picked up": "picked_up",
  picked_up: "picked_up",
  "at provider": "at_provider",
  at_provider: "at_provider",
  "return picked up": "return_picked_up",
  return_picked_up: "return_picked_up",
  returning: "returning",
  delivered: "delivered",
  "in transit": "in_transit",
  in_transit: "in_transit",
  completed: "completed",
  cancelled: "cancelled",
};

function normalizeOrderStatus(status: string) {
  return (
    orderStatusAliases[status.trim().toLowerCase()] ??
    status.trim().toLowerCase()
  );
}

const DELIVERY_CATEGORIES = new Set([
  "food",
  "pharmacy",
  "grocery",
  "parcel",
  "laundry",
  "shopping",
]);
const SEVEN_YEARS_MS = 7 * 365.25 * 24 * 60 * 60 * 1000;

function complianceRetentionDate(from = new Date()) {
  return new Date(from.getTime() + SEVEN_YEARS_MS);
}

function iso(value: Date | null) {
  return value?.toISOString() ?? null;
}

function toComplianceProfile(
  row: typeof marketplaceWorkerComplianceProfiles.$inferSelect,
) {
  return {
    driverId: row.driverId,
    vehicleClass: row.vehicleClass,
    carryingCapacityTonnes:
      row.carryingCapacityTonnes === null
        ? null
        : Number(row.carryingCapacityTonnes),
    vehicleClassVerificationStatus: row.vehicleClassVerificationStatus,
    ctpVerificationStatus: row.ctpVerificationStatus,
    ctpVerifiedAt: iso(row.ctpVerifiedAt),
    personalAccidentCoverageStatus: row.personalAccidentCoverageStatus,
    retainedUntil: row.retainedUntil.toISOString(),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function toEngagement(
  row: typeof marketplaceDeliveryEngagements.$inferSelect,
) {
  return {
    ...row,
    offeredAt: row.offeredAt.toISOString(),
    acceptedAt: row.acceptedAt.toISOString(),
    startedAt: iso(row.startedAt),
    completedAt: iso(row.completedAt),
    estimatedMinimumFee:
      row.estimatedMinimumFee === null
        ? null
        : Number(row.estimatedMinimumFee),
    retainedUntil: row.retainedUntil.toISOString(),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function toComplianceRecord(
  row: typeof marketplaceWorkerComplianceRecords.$inferSelect,
) {
  return {
    id: row.id,
    driverId: row.driverId,
    recordType: row.recordType,
    status: row.status,
    title: row.title,
    details: row.details,
    source: row.source,
    deliveredByEmailAt: iso(row.deliveredByEmailAt),
    deliveredInAppAt: iso(row.deliveredInAppAt),
    acknowledgedAt: iso(row.acknowledgedAt),
    resolvedAt: iso(row.resolvedAt),
    retainedUntil: row.retainedUntil.toISOString(),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

const INSURANCE_EVIDENCE_STATUSES = new Set([
  "submitted",
  "under_review",
  "verified",
  "rejected",
  "expired",
  "superseded",
  "unable_to_verify",
]);

function insuranceSnapshot(
  row: typeof marketplaceWorkerInsuranceEvidence.$inferSelect,
) {
  return {
    evidenceId: row.id,
    coverageType: row.coverageType,
    providerName: row.providerName,
    policyReference: row.policyReference,
    coverageStartDate: row.coverageStartDate,
    coverageExpiryDate: row.coverageExpiryDate,
    documentName: row.documentName,
    documentContentType: row.documentContentType,
    documentSizeBytes: row.documentSizeBytes,
    documentChecksum: row.documentChecksum,
  };
}

function getEffectiveInsuranceStatus(
  row: typeof marketplaceWorkerInsuranceEvidence.$inferSelect,
) {
  if (
    row.status === "verified" &&
    row.coverageExpiryDate < new Date().toISOString().slice(0, 10)
  ) {
    return "expired";
  }
  return INSURANCE_EVIDENCE_STATUSES.has(row.status)
    ? row.status
    : "unable_to_verify";
}

function toInsuranceEvidence(
  row: typeof marketplaceWorkerInsuranceEvidence.$inferSelect,
) {
  return {
    id: row.id,
    driverId: row.driverId,
    coverageType: row.coverageType,
    providerName: row.providerName,
    policyReference: row.policyReference,
    coverageStartDate: row.coverageStartDate,
    coverageExpiryDate: row.coverageExpiryDate,
    documentReference: row.documentReference,
    documentName: row.documentName,
    documentContentType: row.documentContentType,
    documentSizeBytes: row.documentSizeBytes,
    documentChecksum: row.documentChecksum,
    status: row.status,
    effectiveStatus: getEffectiveInsuranceStatus(row),
    submittedAt: row.submittedAt.toISOString(),
    verifiedAt: iso(row.verifiedAt),
    verifiedByUserId: row.verifiedByUserId,
    verificationNotes: row.verificationNotes,
    rejectionReason: row.rejectionReason,
    supersedesEvidenceId: row.supersedesEvidenceId,
    supersededAt: iso(row.supersededAt),
    expiryReminder30DueAt: iso(row.expiryReminder30DueAt),
    expiryReminder30SentAt: iso(row.expiryReminder30SentAt),
    expiryReminder7DueAt: iso(row.expiryReminder7DueAt),
    expiryReminder7SentAt: iso(row.expiryReminder7SentAt),
    retainedUntil: row.retainedUntil.toISOString(),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function toInsuranceAuditEvent(
  row: typeof marketplaceWorkerInsuranceAuditEvents.$inferSelect,
) {
  return {
    ...row,
    occurredAt: row.occurredAt.toISOString(),
    retainedUntil: row.retainedUntil.toISOString(),
  };
}

function getInsuranceCategoryReadiness(
  evidence: Array<typeof marketplaceWorkerInsuranceEvidence.$inferSelect>,
) {
  const current = evidence.find((item) => item.status !== "superseded") ?? null;
  const effectiveStatus = current
    ? getEffectiveInsuranceStatus(current)
    : "missing";
  const readiness =
    effectiveStatus === "verified"
      ? "ready_on_evidence"
      : effectiveStatus === "submitted" || effectiveStatus === "under_review"
        ? "pending_review"
        : effectiveStatus;
  const coveredReason =
    readiness === "ready_on_evidence"
      ? "Current evidence has an authorised verified record and is within its recorded coverage dates. This is informational only."
      : `Personal accident evidence is ${String(readiness).replaceAll("_", " ")}. No work restriction is enabled.`;
  return [
    ...(["food", "grocery"] as const).map((category) => ({
      category,
      treatment: "potentially_covered" as const,
      readiness,
      enforcementEnabled: false as const,
      reason: coveredReason,
      evidenceId: current?.id ?? null,
    })),
    ...(["pharmacy", "parcel", "laundry", "shopping"] as const).map(
      (category) => ({
        category,
        treatment: "conditional_or_mixed" as const,
        readiness: "not_assessed" as const,
        enforcementEnabled: false as const,
        reason:
          "No insurance requirement is imposed for this category pending external legal and insurance confirmation.",
        evidenceId: null,
      }),
    ),
  ];
}

async function getWorkerInsuranceBundle(driverId: string) {
  const [evidence, auditEvents] = await Promise.all([
    db
      .select()
      .from(marketplaceWorkerInsuranceEvidence)
      .where(eq(marketplaceWorkerInsuranceEvidence.driverId, driverId))
      .orderBy(desc(marketplaceWorkerInsuranceEvidence.createdAt)),
    db
      .select()
      .from(marketplaceWorkerInsuranceAuditEvents)
      .where(eq(marketplaceWorkerInsuranceAuditEvents.driverId, driverId))
      .orderBy(desc(marketplaceWorkerInsuranceAuditEvents.occurredAt)),
  ]);
  return {
    driverId,
    evidence: evidence.map(toInsuranceEvidence),
    auditEvents: auditEvents.map(toInsuranceAuditEvent),
    categoryReadiness: getInsuranceCategoryReadiness(evidence),
    enforcementEnabled: false as const,
    generatedAt: new Date().toISOString(),
  };
}

async function getWorkerComplianceBundle(driverId: string) {
  const [profiles, engagements, records] = await Promise.all([
    db
      .select()
      .from(marketplaceWorkerComplianceProfiles)
      .where(eq(marketplaceWorkerComplianceProfiles.driverId, driverId)),
    db
      .select()
      .from(marketplaceDeliveryEngagements)
      .where(eq(marketplaceDeliveryEngagements.driverId, driverId))
      .orderBy(desc(marketplaceDeliveryEngagements.acceptedAt)),
    db
      .select()
      .from(marketplaceWorkerComplianceRecords)
      .where(eq(marketplaceWorkerComplianceRecords.driverId, driverId))
      .orderBy(desc(marketplaceWorkerComplianceRecords.createdAt)),
  ]);
  return {
    driverId,
    profile: profiles[0] ? toComplianceProfile(profiles[0]) : null,
    engagements: engagements.map(toEngagement),
    earningsPeriods: [],
    records: records.map(toComplianceRecord),
    generatedAt: new Date().toISOString(),
  };
}

async function recordDeliveryAcceptance(
  order: typeof marketplaceOrders.$inferSelect,
  driverId: string,
) {
  if (!DELIVERY_CATEGORIES.has(order.kind)) return;
  const metadata = unpackOrderItems(order.items).metadata;
  const [profile] = await db
    .select()
    .from(marketplaceWorkerComplianceProfiles)
    .where(eq(marketplaceWorkerComplianceProfiles.driverId, driverId));
  const now = new Date();
  await db
    .insert(marketplaceDeliveryEngagements)
    .values({
      id: `ENG-${randomUUID()}`,
      driverId,
      orderId: order.id,
      category: order.kind,
      status: "accepted",
      offeredAt: order.createdAt,
      acceptedAt: now,
      estimatedMinimumFee: order.driverEarnings,
      estimatedDurationMinutes: null,
      offerSnapshot: {
        providerName: order.providerName,
        pickupLocation: metadata?.pickupAddress ?? order.providerName,
        approximateDeliveryLocation:
          metadata?.deliveryAddress ?? order.address,
        bulkyItems: order.kind === "parcel",
        alcohol: false,
      },
      vehicleClassSnapshot: profile?.vehicleClass ?? "not_recorded",
      retainedUntil: complianceRetentionDate(now),
    })
    .onConflictDoNothing({ target: marketplaceDeliveryEngagements.orderId });
}

async function recordDeliveryLifecycle(
  orderId: string,
  status: string,
) {
  const [engagement] = await db
    .select()
    .from(marketplaceDeliveryEngagements)
    .where(eq(marketplaceDeliveryEngagements.orderId, orderId));
  if (!engagement) return;
  const now = new Date();
  const startStatuses = new Set([
    "picked_up",
    "at_provider",
    "return_picked_up",
    "in_transit",
    "returning",
  ]);
  const completeStatuses = new Set(["delivered", "completed", "cancelled"]);
  const startedAt =
    engagement.startedAt ?? (startStatuses.has(status) ? now : null);
  const completedAt = completeStatuses.has(status) ? now : engagement.completedAt;
  const engagedMinutes = completedAt
    ? Math.max(
        0,
        Math.ceil(
          (completedAt.getTime() - engagement.acceptedAt.getTime()) / 60000,
        ) - engagement.nonEngagedMinutes,
      )
    : engagement.engagedMinutes;
  await db
    .update(marketplaceDeliveryEngagements)
    .set({
      status,
      startedAt,
      completedAt,
      engagedMinutes,
      updatedAt: now,
    })
    .where(eq(marketplaceDeliveryEngagements.id, engagement.id));
}

const drivers = [
  {
    id: "driver-maya",
    firstName: "Maya",
    name: "Maya Chen",
    rating: 4.94,
    vehicle: "Toyota Corolla Hybrid",
    registration: "NBY-204",
    services: [
      "food",
      "pharmacy",
      "grocery",
      "parcel",
      "laundry",
      "shopping",
      "rides",
    ],
    available: true,
    eta: "4 min",
    lat: -33.872,
    lng: 151.207,
  },
  {
    id: "driver-liam",
    firstName: "Liam",
    name: "Liam Osei",
    rating: 4.89,
    vehicle: "Kia Niro",
    registration: "NBY-817",
    services: ["food", "pharmacy", "grocery", "parcel", "laundry", "shopping"],
    available: true,
    eta: "7 min",
    lat: -33.881,
    lng: 151.198,
  },
  {
    id: "driver-ava",
    firstName: "Ava",
    name: "Ava Williams",
    rating: 4.97,
    vehicle: "Tesla Model 3",
    registration: "EV-529",
    services: ["parcel", "shopping", "rides"],
    available: true,
    eta: "6 min",
    lat: -33.861,
    lng: 151.214,
  },
];

const bootstrap = {
  services: [
    {
      id: "food",
      name: "Food",
      description: "NABYA connects you with nearby independent restaurants.",
      accent: "coral",
    },
    {
      id: "pharmacy",
      name: "Pharmacy",
      description: "NABYA connects you with local pharmacy partners.",
      accent: "teal",
    },
    {
      id: "grocery",
      name: "Grocery",
      description:
        "NABYA connects you with independent grocers for everyday essentials.",
      accent: "green",
    },
    {
      id: "parcel",
      name: "Parcel",
      description:
        "NABYA coordinates local parcel delivery with independent couriers.",
      accent: "blue",
    },
    {
      id: "laundry",
      name: "Laundry",
      description: "NABYA connects you with independent laundry specialists.",
      accent: "sky",
    },
    {
      id: "trades",
      name: "Trades",
      description: "NABYA connects you with independent trade professionals.",
      accent: "amber",
    },
    {
      id: "shopping",
      name: "Shopping",
      description:
        "NABYA connects you with independent local shopping partners.",
      accent: "pink",
    },
    {
      id: "rides",
      name: "Ride",
      description: "NABYA connects passengers with independent ride providers.",
      accent: "violet",
    },
  ],
  restaurants: [
    {
      id: "rest-harbour",
      name: "Harbour Kitchen",
      rating: 4.8,
      deliveryTime: "20–30 min",
      deliveryFee: 4.9,
      categories: ["Australian", "Grill", "Salads"],
      image: "harbour-kitchen",
      open: true,
    },
    {
      id: "rest-spice",
      name: "Spice Lane",
      rating: 4.7,
      deliveryTime: "25–35 min",
      deliveryFee: 3.5,
      categories: ["Indian", "Vegetarian"],
      image: "spice-lane",
      open: true,
    },
    {
      id: "rest-pasta",
      name: "Pasta Social",
      rating: 4.9,
      deliveryTime: "30–40 min",
      deliveryFee: 2.9,
      categories: ["Italian", "Pasta"],
      image: "pasta-social",
      open: true,
    },
  ],
  menu: [
    {
      id: "meal-1",
      restaurantId: "rest-harbour",
      name: "Harbour Chicken Bowl",
      description: "Charred chicken, brown rice, avocado and herb dressing.",
      category: "Popular",
      price: 19.9,
      image: "chicken-bowl",
    },
    {
      id: "meal-2",
      restaurantId: "rest-harbour",
      name: "Crispy Barramundi",
      description: "Australian barramundi, chips and lemon myrtle slaw.",
      category: "Mains",
      price: 24.5,
      image: "barramundi",
    },
    {
      id: "meal-3",
      restaurantId: "rest-spice",
      name: "Butter Chicken",
      description: "Slow-cooked chicken, tomato cream sauce and basmati rice.",
      category: "Curries",
      price: 18.9,
      image: "butter-chicken",
    },
    {
      id: "meal-4",
      restaurantId: "rest-spice",
      name: "Paneer Tikka Bowl",
      description: "Tandoori paneer, lentils, greens and mint yoghurt.",
      category: "Vegetarian",
      price: 17.5,
      image: "paneer-bowl",
    },
    {
      id: "meal-5",
      restaurantId: "rest-pasta",
      name: "Rigatoni Rosé",
      description: "Rigatoni, slow tomato cream, basil and parmesan.",
      category: "Pasta",
      price: 21.9,
      image: "rigatoni",
    },
    {
      id: "meal-6",
      restaurantId: "rest-pasta",
      name: "Wild Mushroom Gnocchi",
      description: "Potato gnocchi, mushrooms, thyme and pecorino.",
      category: "Pasta",
      price: 23,
      image: "gnocchi",
    },
  ],
  pharmacies: [
    {
      id: "pharm-green",
      name: "Green Cross Pharmacy",
      rating: 4.9,
      deliveryTime: "25–40 min",
      deliveryFee: 5.5,
      categories: ["Pain relief", "First aid", "Wellness"],
      open: true,
    },
    {
      id: "pharm-city",
      name: "CityCare Pharmacy",
      rating: 4.7,
      deliveryTime: "30–45 min",
      deliveryFee: 4.5,
      categories: ["Cold & flu", "Personal care", "Allergy"],
      open: true,
    },
  ],
  products: [
    {
      id: "otc-1",
      pharmacyId: "pharm-green",
      name: "Paracetamol 500mg",
      description: "General pain and fever relief, 20 tablets.",
      category: "Pain relief",
      price: 6.5,
      otc: true,
    },
    {
      id: "otc-2",
      pharmacyId: "pharm-green",
      name: "Fabric Bandages",
      description: "Flexible assorted bandages, 30 pack.",
      category: "First aid",
      price: 7.9,
      otc: true,
    },
    {
      id: "otc-3",
      pharmacyId: "pharm-green",
      name: "Vitamin C",
      description: "Daily general wellness tablets, 60 pack.",
      category: "Vitamins/general wellness",
      price: 14.5,
      otc: true,
    },
    {
      id: "otc-4",
      pharmacyId: "pharm-city",
      name: "Saline Nasal Spray",
      description: "Drug-free saline mist for everyday use.",
      category: "Cold & flu",
      price: 9.9,
      otc: true,
    },
    {
      id: "otc-5",
      pharmacyId: "pharm-city",
      name: "Antiseptic Liquid",
      description: "First aid antiseptic for minor cuts and grazes.",
      category: "First aid",
      price: 8.4,
      otc: true,
    },
    {
      id: "otc-6",
      pharmacyId: "pharm-city",
      name: "Ibuprofen 200mg",
      description: "Temporary relief of pain and inflammation, 24 tablets.",
      category: "Pain relief",
      price: 8.9,
      otc: true,
    },
  ],
  marketplaceProviders: [
    {
      id: "parcel-local",
      name: "Local Link Couriers",
      kind: "parcel",
      rating: 4.8,
      eta: "30–45 min",
      deliveryFee: 8.5,
      categories: ["Documents", "Small parcels", "Same-day delivery"],
      services: ["Parcel pickup", "Tracked local delivery"],
      open: true,
      independent: true,
    },
    {
      id: "grocery-market",
      name: "Market Corner Grocer",
      kind: "grocery",
      rating: 4.8,
      eta: "25–35 min",
      deliveryFee: 5.5,
      categories: ["Fresh produce", "Pantry", "Dairy"],
      services: ["Grocery delivery"],
      open: true,
      independent: true,
    },
    {
      id: "grocery-green",
      name: "Green Basket Foods",
      kind: "grocery",
      rating: 4.7,
      eta: "30–40 min",
      deliveryFee: 4.9,
      categories: ["Organic", "Fruit & veg", "Household"],
      services: ["Grocery delivery"],
      open: true,
      independent: true,
    },
    {
      id: "laundry-fresh",
      name: "Fresh Fold Laundry",
      kind: "laundry",
      rating: 4.9,
      eta: "Same day",
      deliveryFee: 6,
      categories: ["Wash & fold", "Dry cleaning"],
      services: ["Pickup", "Delivery", "Express wash"],
      open: true,
      independent: true,
    },
    {
      id: "laundry-press",
      name: "City Press Cleaners",
      kind: "laundry",
      rating: 4.6,
      eta: "24 hours",
      deliveryFee: 5,
      categories: ["Dry cleaning", "Ironing"],
      services: ["Pickup", "Delivery", "Ironing"],
      open: true,
      independent: true,
    },
    {
      id: "trades-spark",
      name: "Spark & Flow Electrical",
      kind: "trades",
      rating: 4.9,
      eta: "Today",
      deliveryFee: 0,
      categories: ["Electrician"],
      services: ["Safety checks", "Light fittings", "Repairs"],
      open: true,
      independent: true,
    },
    {
      id: "trades-home",
      name: "Neighbourhood Home Services",
      kind: "trades",
      rating: 4.8,
      eta: "Tomorrow",
      deliveryFee: 0,
      categories: ["Plumber", "Handyman"],
      services: ["Tap repairs", "Assembly", "Maintenance"],
      open: true,
      independent: true,
    },
    {
      id: "shopping-boutique",
      name: "Harbour Boutique",
      kind: "shopping",
      rating: 4.8,
      eta: "45–60 min",
      deliveryFee: 7,
      categories: ["Gifts", "Home"],
      services: ["Personal shopping", "Gift wrapping"],
      open: true,
      independent: true,
    },
    {
      id: "shopping-tech",
      name: "Quick Tech Local",
      kind: "shopping",
      rating: 4.7,
      eta: "35–50 min",
      deliveryFee: 6.5,
      categories: ["Tech", "Accessories"],
      services: ["Store pickup", "Local delivery"],
      open: true,
      independent: true,
    },
  ],
  marketplaceItems: [
    {
      id: "parcel-small",
      providerId: "parcel-local",
      kind: "parcel",
      name: "Small Parcel Delivery",
      description: "Tracked local delivery for a small parcel.",
      category: "Small parcels",
      price: 9.99,
    },
    {
      id: "parcel-medium",
      providerId: "parcel-local",
      kind: "parcel",
      name: "Medium Parcel Delivery",
      description: "Tracked local delivery for a medium parcel.",
      category: "Medium parcels",
      price: 14.99,
    },
    {
      id: "parcel-large",
      providerId: "parcel-local",
      kind: "parcel",
      name: "Large Parcel Delivery",
      description: "Tracked local delivery for a large parcel.",
      category: "Large parcels",
      price: 24.99,
    },
    {
      id: "parcel-1",
      providerId: "parcel-local",
      kind: "parcel",
      name: "Same-day Parcel Delivery",
      description: "Tracked local delivery for a standard parcel.",
      category: "Small parcels",
      price: 12,
    },
    {
      id: "grocery-1",
      providerId: "grocery-market",
      kind: "grocery",
      name: "Weekly Fruit Box",
      description: "Seasonal fruit selected by an independent local grocer.",
      category: "Fresh produce",
      price: 24,
    },
    {
      id: "grocery-2",
      providerId: "grocery-green",
      kind: "grocery",
      name: "Organic Pantry Pack",
      description: "Staple organic pantry essentials.",
      category: "Organic",
      price: 32,
    },
    {
      id: "laundry-1",
      providerId: "laundry-fresh",
      kind: "laundry",
      name: "Wash & Fold Bag",
      description: "One standard bag washed, dried and folded.",
      category: "Wash & fold",
      price: 28,
    },
    {
      id: "laundry-2",
      providerId: "laundry-press",
      kind: "laundry",
      name: "Dry Clean Two Pieces",
      description: "Professional dry cleaning for two garments.",
      category: "Dry cleaning",
      price: 22,
    },
    {
      id: "trades-1",
      providerId: "trades-spark",
      kind: "trades",
      name: "Electrical Safety Check",
      description: "Independent electrician attendance and safety check.",
      category: "Electrician",
      price: 145,
    },
    {
      id: "trades-plumbing",
      providerId: "trades-home",
      kind: "trades",
      name: "Plumbing Assessment",
      description: "Independent plumber assessment with labour and parts quoted on-site.",
      category: "Plumber",
      price: 0,
    },
    {
      id: "trades-2",
      providerId: "trades-home",
      kind: "trades",
      name: "Handyman First Hour",
      description: "Independent handyman service, first hour.",
      category: "Handyman",
      price: 110,
    },
    {
      id: "shopping-1",
      providerId: "shopping-boutique",
      kind: "shopping",
      name: "Curated Gift Box",
      description: "Locally sourced gift box with wrapping.",
      category: "Gifts",
      price: 48,
    },
    {
      id: "shopping-2",
      providerId: "shopping-tech",
      kind: "shopping",
      name: "USB-C Fast Charger",
      description: "30W local store pickup and delivery.",
      category: "Accessories",
      price: 29,
    },
  ],
  drivers,
};

const nonProductionTestProviders = [
  {
    id: "test-provider-grocery",
    name: "TEST ONLY · Grocery",
    kind: "grocery",
    rating: 5,
    eta: "Test window",
    deliveryFee: 0,
    categories: ["Test pantry"],
    services: ["Test store fulfillment"],
    open: true,
    independent: true,
  },
  {
    id: "test-provider-laundry",
    name: "TEST ONLY · Laundry",
    kind: "laundry",
    rating: 5,
    eta: "Test window",
    deliveryFee: 0,
    categories: ["Test wash and fold"],
    services: ["Test pickup and return"],
    open: true,
    independent: true,
  },
  {
    id: "test-provider-shopping",
    name: "TEST ONLY · Shopping",
    kind: "shopping",
    rating: 5,
    eta: "Test window",
    deliveryFee: 0,
    categories: ["Test goods"],
    services: ["Test store fulfillment"],
    open: true,
    independent: true,
  },
] as const;

const nonProductionTestItems = [
  {
    id: "test-item-grocery",
    providerId: "test-provider-grocery",
    kind: "grocery",
    name: "TEST ONLY · Grocery item",
    description: "Non-production store fulfillment fixture.",
    category: "Test pantry",
    price: 1,
  },
  {
    id: "test-item-laundry",
    providerId: "test-provider-laundry",
    kind: "laundry",
    name: "TEST ONLY · Laundry bag",
    description: "Non-production pickup and return fixture.",
    category: "Test wash and fold",
    price: 1,
  },
  {
    id: "test-item-shopping",
    providerId: "test-provider-shopping",
    kind: "shopping",
    name: "TEST ONLY · Shopping item",
    description: "Non-production store fulfillment fixture.",
    category: "Test goods",
    price: 1,
  },
] as const;

const nonProductionTestPharmacies = [
  {
    id: "test-provider-pharmacy",
    name: "TEST ONLY · Pharmacy",
    rating: 5,
    deliveryTime: "Test window",
    deliveryFee: 0,
    categories: ["Synthetic boundary test", "Test OTC"],
    image: "test-only-pharmacy",
    open: true,
  },
] as const;

const nonProductionTestProducts = [
  {
    id: "test-item-pharmacy",
    pharmacyId: "test-provider-pharmacy",
    name: "TEST ONLY · Pharmacy item",
    description: "Non-production pharmacist review fixture.",
    category: "Test OTC",
    price: 1,
    otc: true,
  },
  {
    id: "test-item-pharmacy-ineligible",
    pharmacyId: "test-provider-pharmacy",
    name: "TEST ONLY · Ineligible non-OTC item",
    description: "Synthetic boundary fixture with no medicine or patient data.",
    category: "Synthetic boundary test",
    price: 1,
    otc: false,
  },
] as const;

function isNonProductionTestMode() {
  if (
    process.env.NODE_ENV === "test" &&
    process.env.MARKETPLACE_TEST_PRODUCTION_ISOLATION === "true"
  ) {
    return false;
  }
  return process.env.NODE_ENV === "development" || process.env.NODE_ENV === "test";
}

function isProductionHistoricalProviderProfile(providerId: string) {
  return !isNonProductionTestMode() && isHistoricalProviderProfileId(providerId);
}

function isProductionHistoricalDriverProfile(driverId: string) {
  return !isNonProductionTestMode() && isHistoricalDriverProfileId(driverId);
}

export function canUseSeededProviderProfiles() {
  return isNonProductionTestMode();
}

function getSeededDrivers() {
  return isNonProductionTestMode() ? drivers : [];
}

async function ensureSeededDriverProfile(
  tx: Parameters<Parameters<typeof db.transaction>[0]>[0],
  driverId: string,
) {
  const seeded = getSeededDrivers().find((driver) => driver.id === driverId);
  if (!seeded) return false;
  await tx
    .insert(marketplaceDriverProfiles)
    .values({
      driverId: seeded.id,
      name: seeded.name,
      serviceArea: "Sydney",
      contactEmail: `${seeded.id}@seeded.nabya.invalid`,
      contactPhone: "Not recorded",
      vehicle: seeded.vehicle,
      registration: seeded.registration,
      services: seeded.services,
      available: seeded.available,
      transportRequirementsAcknowledged: true,
      status: "active",
    })
    .onConflictDoNothing();
  return true;
}

function getRestaurants() {
  return isNonProductionTestMode() ? bootstrap.restaurants : [];
}

function getMenu() {
  return isNonProductionTestMode() ? bootstrap.menu : [];
}

function getMarketplaceProviders() {
  return isNonProductionTestMode()
    ? [...bootstrap.marketplaceProviders, ...nonProductionTestProviders]
    : [];
}

function getMarketplaceItems() {
  return isNonProductionTestMode()
    ? [...bootstrap.marketplaceItems, ...nonProductionTestItems]
    : [];
}

function getPharmacies() {
  return isNonProductionTestMode()
    ? [...bootstrap.pharmacies, ...nonProductionTestPharmacies]
    : [];
}

function getPharmacyProducts() {
  return isNonProductionTestMode()
    ? [...bootstrap.products, ...nonProductionTestProducts]
    : [];
}

const seededProviderIds = new Set([
  ...bootstrap.restaurants.map((provider) => provider.id),
  ...bootstrap.pharmacies.map((provider) => provider.id),
  ...bootstrap.marketplaceProviders.map((provider) => provider.id),
  ...nonProductionTestProviders.map((provider) => provider.id),
  ...nonProductionTestPharmacies.map((provider) => provider.id),
]);

const seededDriverIds = new Set(drivers.map((driver) => driver.id));

export function isProductionVisibleOrder(
  order: typeof marketplaceOrders.$inferSelect,
) {
  return (
    isNonProductionTestMode() ||
    (order.customerId !== "legacy" &&
      !order.id.startsWith("NBY-DEMO") &&
      !seededProviderIds.has(order.providerId))
  );
}

export function isProductionVisibleRide(
  ride: typeof marketplaceRides.$inferSelect,
) {
  const assignedDriverId = getAssignedDriverId(ride);
  return (
    isNonProductionTestMode() ||
    (ride.customerId !== "legacy" &&
      !ride.id.startsWith("RIDE-DEMO") &&
      (!assignedDriverId || !seededDriverIds.has(assignedDriverId)))
  );
}

function providerOfferingId(providerId: string, index: number) {
  return `${providerId}-offering-${index + 1}`;
}

type CatalogProvider = {
  id: string;
  name: string;
  kind: string;
  deliveryFee: number;
  categories: string[];
};

async function getApprovedProviderCatalog() {
  const ownedAccounts = await db
    .select()
    .from(marketplaceProviderAccounts)
    .where(eq(marketplaceProviderAccounts.status, "active"));
  if (!ownedAccounts.length) {
    return { restaurants: [], menu: [], pharmacies: [], products: [], marketplaceProviders: [], marketplaceItems: [] };
  }
  const ownedProviderIds = ownedAccounts.map((account) => account.providerId);
  const [activeLeads, profiles, approvalReviews, courierOwners] = await Promise.all([
    db
      .select({
        providerId: marketplaceAcquisitionLeads.linkedProviderId,
        clerkUserId: marketplaceAcquisitionLeads.linkedClerkUserId,
      })
      .from(marketplaceAcquisitionLeads)
      .where(eq(marketplaceAcquisitionLeads.stage, "active")),
    db
      .select()
      .from(marketplaceProviderProfiles)
      .where(
        and(
          eq(marketplaceProviderProfiles.status, "active"),
          inArray(marketplaceProviderProfiles.providerId, ownedProviderIds),
        ),
      ),
    db
      .select({
        subjectId: marketplaceOnboardingReviews.subjectId,
        checklist: marketplaceOnboardingReviews.checklist,
      })
      .from(marketplaceOnboardingReviews)
      .where(
        and(
          eq(marketplaceOnboardingReviews.subjectType, "provider"),
          eq(marketplaceOnboardingReviews.decision, "approve"),
          inArray(marketplaceOnboardingReviews.subjectId, ownedProviderIds),
        ),
      ),
    db.select({ clerkUserId: marketplaceDriverAccounts.clerkUserId })
      .from(marketplaceDriverAccounts)
      .where(inArray(marketplaceDriverAccounts.clerkUserId, ownedAccounts.map(a => a.clerkUserId))),
  ]);
  const profileById = new Map(
    profiles.map((profile) => [profile.providerId, profile]),
  );
  const reviewsByProviderId = new Map<string, Array<{ checklist: string[] }>>();
  for (const review of approvalReviews) {
    const reviews = reviewsByProviderId.get(review.subjectId) ?? [];
    reviews.push({ checklist: review.checklist });
    reviewsByProviderId.set(review.subjectId, reviews);
  }
  const activeLeadOwners = new Map<string, Array<string | null>>();
  for (const lead of activeLeads) {
    if (!lead.providerId) continue;
    const owners = activeLeadOwners.get(lead.providerId) ?? [];
    owners.push(lead.clerkUserId);
    activeLeadOwners.set(lead.providerId, owners);
  }
  const conflictingCourierOwners = new Set(courierOwners.map(a => a.clerkUserId));
  const operationalProviderIds = new Set(
    ownedAccounts
      .filter((account) => {
        const profile = profileById.get(account.providerId);
        if (!profile) return false;
        const hasOwnerLinkedActiveLead = providerOwnershipIssues(
          account, activeLeadOwners.get(account.providerId) ?? [],
          conflictingCourierOwners.has(account.clerkUserId),
        ).length === 0;
        const hasTestDemoApproval = hasAllowlistedTestDemoApproval(
          profile,
          reviewsByProviderId.get(account.providerId) ?? [],
        );
        return (
          hasOwnerLinkedActiveLead &&
          (isMarketplacePayoutReady(account) || hasTestDemoApproval)
        );
      })
      .map((account) => account.providerId),
  );

  const approvedCandidates = profiles.filter((profile) =>
    operationalProviderIds.has(profile.providerId) &&
    !isAllowlistedTestDemoProvider(profile) &&
    ["food", "pharmacy", "grocery", "parcel", "laundry", "trades", "shopping"].includes(
      profile.kind,
    ),
  );
  // Phase 3 gates only the affected provider service. Providers with no
  // Phase 3 rows retain legacy eligibility, preserving existing catalog flows.
  const approved = (
    await Promise.all(
      approvedCandidates.map(async (profile) =>
        !(await isSubjectServiceRestricted("provider", profile.providerId, profile.kind)) &&
        (await isCredentialServiceEligible(
          "provider",
          profile.providerId,
          profile.kind,
          profile.kind === "trades"
            ? { tradeCategory: profile.professionalCategory ?? undefined }
            : undefined,
        ))
          ? profile
          : null,
      ),
    )
  ).filter((profile): profile is (typeof approvedCandidates)[number] => Boolean(profile));
  const marketplaceProviders = await Promise.all(approved
    .filter((profile) => !["food", "pharmacy"].includes(profile.kind))
    .map(async (profile) => ({
      id: profile.providerId,
      name: profile.name,
      kind: profile.kind as Exclude<ProviderProfile["kind"], "food" | "pharmacy">,
      rating: 0,
      eta: "Provider managed",
      deliveryFee: 0,
      categories: Array.from(
        new Set([
          ...(profile.kind === "trades" && profile.professionalCategory
            ? [profile.professionalCategory]
            : []),
          ...profile.offerings
            .map((offering) => offering.category)
            .filter((category): category is string => Boolean(category)),
        ]),
      ),
      services: profile.services,
      open: profile.isOpen,
      ...(profile.kind === "laundry" ? {
        bookingAvailable: !laundryCoverageEnforced() ||
          Boolean(await approvedLaundryCoverage(profile.providerId).catch(() => null)),
      } : {}),
      independent: true,
    })));
  const marketplaceItems = approved
    .filter((profile) => !["food", "pharmacy"].includes(profile.kind))
    .flatMap((profile) =>
      profile.offerings.map((offering, index) => ({
        id: providerOfferingId(profile.providerId, index),
        providerId: profile.providerId,
        kind: profile.kind as Exclude<ProviderProfile["kind"], "food" | "pharmacy">,
        name: offering.name,
        description: offering.description ?? "",
        category:
          offering.category ??
          (profile.kind === "trades"
            ? profile.professionalCategory ?? "Professional services"
            : profile.services[0] ?? "Services"),
        price: offering.price,
      })),
    );
  const restaurants = approved
    .filter((profile) => profile.kind === "food")
    .map((profile) => ({
      id: profile.providerId,
      name: profile.name,
      kind: "food",
      rating: 0,
      deliveryTime: "Provider managed",
      deliveryFee: 0,
      categories: profile.services,
      image: "provider-business",
      open: profile.isOpen,
    }));
  const menu = approved
    .filter((profile) => profile.kind === "food")
    .flatMap((profile) =>
      profile.offerings.map((offering, index) => ({
        id: providerOfferingId(profile.providerId, index),
        restaurantId: profile.providerId,
        name: offering.name,
        description: offering.description ?? "",
        category: offering.category ?? profile.services[0] ?? "Services",
        price: offering.price,
        image: "provider-offering",
      })),
    );
  const pharmacies = approved
    .filter((profile) => profile.kind === "pharmacy")
    .map((profile) => ({
      id: profile.providerId,
      name: profile.name,
      kind: "pharmacy",
      rating: 0,
      deliveryTime: "Provider managed",
      deliveryFee: 0,
      categories: profile.services,
      open: profile.isOpen,
    }));
  const products = approved
    .filter((profile) => profile.kind === "pharmacy")
    .flatMap((profile) =>
      profile.offerings.map((offering, index) => ({
        id: providerOfferingId(profile.providerId, index),
        pharmacyId: profile.providerId,
        name: offering.name,
        description: offering.description ?? "",
        category: offering.category ?? profile.services[0] ?? "Essentials",
        price: offering.price,
        otc: true,
      })),
    );

  return { marketplaceProviders, marketplaceItems, restaurants, menu, pharmacies, products };
}

function money(value: number) {
  return Math.round(value * 100) / 100;
}

export function calculateRideFare(distance: number) {
  return money(5.9 + distance * 3);
}

export const DEFAULT_PREMIUM_RIDE_MULTIPLIER = 1.5;

export function getPremiumRideMultiplier() {
  const configured = process.env.NABYA_PREMIUM_RIDE_MULTIPLIER;
  if (configured) {
    const value = Number(configured);
    return Number.isFinite(value) && value >= 1 ? value : null;
  }
  return process.env.NODE_ENV === "production"
    ? null
    : DEFAULT_PREMIUM_RIDE_MULTIPLIER;
}

export function calculateRideTierFares(distanceKilometres: number) {
  const standardFare = calculateRideFare(distanceKilometres);
  const premiumMultiplier = getPremiumRideMultiplier();
  return {
    standardFare,
    premiumFare:
      premiumMultiplier == null
        ? null
        : Math.round(
            Math.round(standardFare * 100) * premiumMultiplier,
          ) / 100,
    premiumMultiplier,
  };
}

function isNonNegativeMoney(value: number) {
  return Number.isFinite(value) && value >= 0;
}

async function getCatalogProvider(
  kind: string,
  providerId: string,
): Promise<CatalogProvider | undefined> {
  if (kind === "food") {
    const provider = getRestaurants().find(({ id }) => id === providerId);
    if (provider) {
      return {
        id: provider.id,
        name: provider.name,
        kind,
        deliveryFee: provider.deliveryFee,
        categories: [...provider.categories],
      };
    }
  }
  if (kind === "pharmacy") {
    const provider = getPharmacies().find(({ id }) => id === providerId);
    if (provider) {
      return {
        id: provider.id,
        name: provider.name,
        kind,
        deliveryFee: provider.deliveryFee,
        categories: [...provider.categories],
      };
    }
  }
  const provider = getMarketplaceProviders().find(
    (candidate) => candidate.id === providerId && candidate.kind === kind,
  );
  if (provider) {
    return {
      id: provider.id,
      name: provider.name,
      kind,
      deliveryFee: provider.deliveryFee,
      categories: [...provider.categories],
    };
  }
  const approved = await getApprovedProviderCatalog();
  return (
    approved.marketplaceProviders.find(
      (candidate) => candidate.id === providerId && candidate.kind === kind && candidate.open !== false,
    ) ??
    approved.restaurants.find(
      (candidate) => candidate.id === providerId && kind === "food" && candidate.open !== false,
    ) ??
    approved.pharmacies.find(
      (candidate) => candidate.id === providerId && kind === "pharmacy" && candidate.open !== false,
    )
  ) as CatalogProvider | undefined;
}

async function getCatalogItem(kind: string, providerId: string, itemId: string) {
  if (kind === "food") {
    const item = getMenu().find(
      (candidate) => candidate.id === itemId && candidate.restaurantId === providerId,
    );
    if (item) {
      return {
        id: item.id,
        name: item.name,
        price: item.price,
        category: item.category,
      };
    }
  }
  if (kind === "pharmacy") {
    const item = getPharmacyProducts().find(
      (candidate) => candidate.id === itemId && candidate.pharmacyId === providerId,
    );
    if (item) {
      return {
        id: item.id,
        name: item.name,
        price: item.price,
        category: item.category,
        otc: item.otc,
      };
    }
  }
  const item = getMarketplaceItems().find(
    (candidate) =>
      candidate.id === itemId &&
      candidate.providerId === providerId &&
      candidate.kind === kind,
  );
  if (item) {
    return {
      id: item.id,
      name: item.name,
      price: item.price,
      category: item.category,
    };
  }
  const approved = await getApprovedProviderCatalog();
  if (kind === "pharmacy") {
    const approvedProduct = approved.products.find(
      (candidate) =>
        candidate.id === itemId && candidate.pharmacyId === providerId,
    );
    return approvedProduct && {
      id: approvedProduct.id,
      name: approvedProduct.name,
      price: approvedProduct.price,
      category: approvedProduct.category,
      otc: approvedProduct.otc,
    };
  }
  const approvedItem =
    kind === "food"
      ? approved.menu.find(
          (candidate) =>
            candidate.id === itemId && candidate.restaurantId === providerId,
        )
      : approved.marketplaceItems.find(
          (candidate) =>
            candidate.id === itemId &&
            candidate.providerId === providerId &&
            candidate.kind === kind,
        );
  return approvedItem && {
    id: approvedItem.id,
    name: approvedItem.name,
    price: approvedItem.price,
    category: approvedItem.category,
  };
}

type OperationalDriver = {
  id: string;
  firstName: string;
  name: string;
  rating: number;
  vehicle: string;
  registration: string;
  services: string[];
  available: boolean;
  eta: string;
  lat: number;
  lng: number;
};
const allowTestDriverFixtures = process.env.NODE_ENV === "test";

function isRideCapableAvailableDriver(driver?: OperationalDriver | null) {
  return Boolean(driver?.available && driver.services.includes("rides"));
}

async function getAvailableDriver(driverId?: string): Promise<OperationalDriver | undefined> {
  if (!driverId) return undefined;
  const profile = await findDriverProfile(driverId);
  if (profile?.status === "active" && profile.available) {
    return toOperationalDriver(profile);
  }
  const fixtureDrivers = allowTestDriverFixtures ? drivers : getSeededDrivers();
  return fixtureDrivers.find(
    (driver) => driver.id === driverId && driver.available,
  );
}

async function isCourierClaimableOrder(
  order: typeof marketplaceOrders.$inferSelect,
  driver?: OperationalDriver,
  reserved = false,
) {
  if (!order.paymentId || order.paymentStatus !== "paid" || order.status === "cancelled") return false;
  if (!isProductionVisibleOrder(order)) return false;
  if (!driver || (getAssignedDriverId(order) && !(reserved && order.driverId === driver.id && !order.driver)) || order.kind === "trades") return false;
  if (!driver.services.includes(order.kind)) return false;
  if (await isSubjectServiceRestricted("driver", driver.id, order.kind)) {
    return false;
  }
  if (!(await isCredentialServiceEligible("courier", driver.id, order.kind))) {
    return false;
  }
  const status = normalizeOrderStatus(order.status);
  if (order.kind === "parcel") return status === "pending";
  if (order.kind === "laundry") return status === "pickup_ready";
  return status === "ready";
}

type StoredOrderItems = {
  items: Array<{ id: string; name: string; quantity: number; price: number }>;
  metadata?: {
    pickupAddress?: string;
    deliveryAddress?: string;
    description?: string;
    parcelSize?: string;
    tradeCategory?: string;
    courierCommissionCents?: number;
    courierCommissionLabel?: string;
  };
};

type MarketplaceRole = "customer" | "provider" | "driver" | "admin";
type MarketplaceAudience = MarketplaceRole;

type MarketplaceIdentity = {
  userId: string;
  role: MarketplaceRole;
  hasCustomerAccess: boolean;
  isAdmin: boolean;
  providerId?: string;
  driverId?: string;
};

type ProviderProfile = {
  id: string;
  name: string;
  kind:
    | "food"
    | "pharmacy"
    | "grocery"
    | "parcel"
    | "laundry"
    | "trades"
    | "shopping";
};

function asClaimsRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object"
    ? (value as Record<string, unknown>)
    : {};
}

function hasDatabaseErrorCode(error: unknown, code: string) {
  let current = error;
  for (let depth = 0; depth < 4; depth += 1) {
    if (!current || typeof current !== "object") return false;
    if ("code" in current && current.code === code) return true;
    current = "cause" in current ? current.cause : undefined;
  }
  return false;
}

function readMarketplaceRole(value: unknown): MarketplaceRole | undefined {
  const role = asClaimsRecord(value).role;
  return role === "customer" ||
    role === "provider" ||
    role === "driver" ||
    role === "admin"
    ? role
    : undefined;
}

function readMarketplaceAdminFlag(value: unknown) {
  return asClaimsRecord(value).nabyaAdmin === true;
}

async function getServerMarketplaceAccess(userId: string) {
  try {
    const user = await clerkClient.users.getUser(userId);
    const metadata = [
      asClaimsRecord(user.publicMetadata),
      asClaimsRecord(user.privateMetadata),
    ];
    const role = metadata.map(readMarketplaceRole).find(Boolean);
    return {
      role,
      isAdmin:
        role === "admin" ||
        metadata.some((value) => readMarketplaceAdminFlag(value)),
    };
  } catch {
    // A missing Clerk API configuration must not grant any role. The claims
    // path remains the source of truth when available.
    return { role: undefined, isAdmin: false };
  }
}

async function getAuthenticationContext(req: Request) {
  const auth = getAuth(req);
  const claims = asClaimsRecord(auth.sessionClaims);
  const metadata = asClaimsRecord(
    claims.metadata ?? claims.publicMetadata ?? claims.public_metadata,
  );
  const userId =
    auth.userId ??
    (typeof claims.userId === "string" ? claims.userId : undefined) ??
    (typeof claims.sub === "string" ? claims.sub : undefined);

  // The test-only headers let the integration suite exercise account boundaries
  // without minting Clerk tokens. They are never accepted outside test runs.
  const testUserId =
    process.env.NODE_ENV === "test" ? req.header("x-test-user-id") : undefined;
  const resolvedUserId = userId ?? testUserId;
  if (!resolvedUserId) return null;

  const roleValue =
    claims.role ??
    metadata.role ??
    (process.env.NODE_ENV === "test" ? req.header("x-test-role") : undefined);
  let claimedRole: MarketplaceRole =
    roleValue === "admin"
      ? "admin"
      : roleValue === "driver"
        ? "driver"
        : roleValue === "provider"
          ? "provider"
          : "customer";
  let isAdmin = roleValue === "admin" || readMarketplaceAdminFlag(claims);
  if (process.env.NODE_ENV !== "test") {
    const serverAccess = await getServerMarketplaceAccess(resolvedUserId);
    if (roleValue === undefined && serverAccess.role) {
      claimedRole = serverAccess.role;
    }
    isAdmin ||= serverAccess.isAdmin;
  }

  return {
    userId: resolvedUserId,
    claimedRole,
    isAdmin,
    hasCustomerAccess:
      claimedRole === "customer" || claimedRole === "admin",
  };
}

function getProviderProfiles(): ProviderProfile[] {
  return [
    ...getRestaurants().map(({ id, name }) => ({
      id,
      name,
      kind: "food" as const,
    })),
    ...getPharmacies().map(({ id, name }) => ({
      id,
      name,
      kind: "pharmacy" as const,
    })),
    ...getMarketplaceProviders().map(({ id, name, kind }) => ({
      id,
      name,
      kind: kind as ProviderProfile["kind"],
    })),
  ];
}

async function findProviderAccount(userId: string) {
  const [account] = await db
    .select()
    .from(marketplaceProviderAccounts)
    .where(eq(marketplaceProviderAccounts.clerkUserId, userId));
  return account;
}

async function findAcquisitionLead(userId: string) {
  const [lead] = await db
    .select()
    .from(marketplaceAcquisitionLeads)
    .where(eq(marketplaceAcquisitionLeads.linkedClerkUserId, userId));
  return lead;
}

async function recordAcquisitionStage(
  tx: Parameters<Parameters<typeof db.transaction>[0]>[0],
  lead: typeof marketplaceAcquisitionLeads.$inferSelect,
  stage: string,
  actorType: "applicant" | "admin" | "system",
  actorClerkUserId: string,
  activityType = "stage_changed",
) {
  if (lead.stage === stage) return lead;
  const now = new Date();
  const [updated] = await tx
    .update(marketplaceAcquisitionLeads)
    .set({ stage, updatedAt: now })
    .where(eq(marketplaceAcquisitionLeads.id, lead.id))
    .returning();
  if (!updated) throw new Error("acquisition-conflict");
  await tx.insert(marketplaceAcquisitionLeadActivities).values({
    id: `ACQ-ACT-${randomUUID()}`,
    leadId: lead.id,
    activityType,
    previousStage: lead.stage,
    stage,
    actorType,
    actorClerkUserId,
    details: {},
    occurredAt: now,
  });
  return updated;
}

async function submitAcquisitionLead(
  tx: Parameters<Parameters<typeof db.transaction>[0]>[0],
  userId: string,
  category: string,
  profileId: string,
  profileField: "linkedProviderId" | "linkedDriverId",
  name: string,
  email: string,
) {
  const [existing] = await tx
    .select()
    .from(marketplaceAcquisitionLeads)
    .where(eq(marketplaceAcquisitionLeads.linkedClerkUserId, userId))
    .for("update");
  const now = new Date();
  if (existing) {
    if (
      (profileField === "linkedProviderId" && existing.driverEligibilityApprovedAt) ||
      (profileField === "linkedProviderId" && existing.linkedDriverId) ||
      (profileField === "linkedDriverId" && existing.linkedProviderId) ||
      (existing[profileField] && existing[profileField] !== profileId) ||
      (profileField === "linkedProviderId" && existing.category !== category)
    ) throw new Error("acquisition-conflict");
    const categoryChanged = existing.category !== category;
    const [linked] = await tx
      .update(marketplaceAcquisitionLeads)
      .set({
        category,
        [profileField]: profileId,
        stage: "information_submitted",
        updatedAt: now,
      })
      .where(eq(marketplaceAcquisitionLeads.id, existing.id))
      .returning();
    if (!linked) throw new Error("acquisition-conflict");
    if (categoryChanged) {
      await tx.insert(marketplaceAcquisitionLeadActivities).values({
        id: `ACQ-ACT-${randomUUID()}`,
        leadId: existing.id,
        activityType: "category_reconciled",
        previousStage: existing.stage,
        stage: "information_submitted",
        actorType: "applicant",
        actorClerkUserId: userId,
        details: {
          previousCategory: existing.category,
          category,
          profileId,
          source: "verified_owner_profile_submission",
        },
        occurredAt: now,
      });
    }
    await tx.insert(marketplaceAcquisitionLeadActivities).values({
      id: `ACQ-ACT-${randomUUID()}`,
      leadId: existing.id,
      activityType: "profile_submitted",
      previousStage: existing.stage,
      stage: "information_submitted",
      actorType: "applicant",
      actorClerkUserId: userId,
      details: { profileId },
      occurredAt: now,
    });
    return linked;
  }
  const id = `ACQ-${randomUUID()}`;
  const [created] = await tx.insert(marketplaceAcquisitionLeads).values({
    id,
    category,
    stage: "information_submitted",
    source: "profile_submission",
    businessName: name,
    contactName: name,
    email,
    normalizedName: name.trim().toLowerCase(),
    normalizedEmail: email.trim().toLowerCase(),
    linkedClerkUserId: userId,
    [profileField]: profileId,
  }).returning();
  await tx.insert(marketplaceAcquisitionLeadActivities).values({
    id: `ACQ-ACT-${randomUUID()}`,
    leadId: id,
    activityType: "profile_submitted",
    previousStage: null,
    stage: "information_submitted",
    actorType: "applicant",
    actorClerkUserId: userId,
    details: { profileId },
    occurredAt: now,
  });
  return created;
}

const acquisitionOnboardingStages = [
  "application_started",
  "more_information_required",
] as const;

function canCreateAcquisitionProfile(
  lead: typeof marketplaceAcquisitionLeads.$inferSelect,
) {
  return acquisitionOnboardingStages.includes(
    lead.stage as (typeof acquisitionOnboardingStages)[number],
  );
}

function hasProviderAcquisitionConflict(
  lead: typeof marketplaceAcquisitionLeads.$inferSelect | undefined,
  providerId?: string,
) {
  if (!lead) return false;
  return (
    lead.category === "rides" ||
    Boolean(lead.driverEligibilityApprovedAt) ||
    Boolean(providerId && lead.linkedProviderId !== providerId) ||
    Boolean(lead.linkedDriverId)
  );
}

function hasDriverAcquisitionConflict(
  lead: typeof marketplaceAcquisitionLeads.$inferSelect | undefined,
  driverId?: string,
) {
  if (!lead) return false;
  return (
    Boolean(driverId && lead.linkedDriverId !== driverId) ||
    Boolean(lead.linkedProviderId)
  );
}

async function reconcileMissingAcquisitionProfileLink(
  userId: string,
  lead: typeof marketplaceAcquisitionLeads.$inferSelect | undefined,
  profileId: string,
  profileField: "linkedProviderId" | "linkedDriverId",
  isCompatible: boolean,
) {
  if (
    !lead ||
    !isCompatible ||
    lead.linkedClerkUserId !== userId ||
    lead.linkedProviderId ||
    lead.linkedDriverId
  ) {
    return lead;
  }

  return db.transaction(async (tx) => {
    const now = new Date();
    const [linked] = await tx
      .update(marketplaceAcquisitionLeads)
      .set({
        [profileField]: profileId,
        updatedAt: now,
      })
      .where(
        and(
          eq(marketplaceAcquisitionLeads.id, lead.id),
          eq(marketplaceAcquisitionLeads.linkedClerkUserId, userId),
          isNull(marketplaceAcquisitionLeads.linkedProviderId),
          isNull(marketplaceAcquisitionLeads.linkedDriverId),
        ),
      )
      .returning();

    if (!linked) {
      const [current] = await tx
        .select()
        .from(marketplaceAcquisitionLeads)
        .where(eq(marketplaceAcquisitionLeads.id, lead.id));
      return current;
    }

    await tx.insert(marketplaceAcquisitionLeadActivities).values({
      id: `ACQ-ACT-${randomUUID()}`,
      leadId: linked.id,
      activityType: "ownership_link_reconciled",
      previousStage: linked.stage,
      stage: linked.stage,
      actorType: "system",
      actorClerkUserId: userId,
      details: {
        profileId,
        source: "existing_authenticated_ownership",
      },
      occurredAt: now,
    });
    return linked;
  });
}

async function findProviderOwnershipContext(userId: string) {
  const [account, initialLead] = await Promise.all([
    findProviderAccount(userId),
    findAcquisitionLead(userId),
  ]);
  if (!account || !initialLead) return { account, lead: initialLead };

  const profile = await findProviderProfile(account.providerId);
  const lead = await reconcileMissingAcquisitionProfileLink(
    userId,
    initialLead,
    account.providerId,
    "linkedProviderId",
    Boolean(profile && profile.kind === initialLead.category),
  );
  return { account, lead };
}

async function findDriverOwnershipContext(userId: string) {
  const [account, initialLead] = await Promise.all([
    findDriverAccount(userId),
    findAcquisitionLead(userId),
  ]);
  if (!account || !initialLead) return { account, lead: initialLead };

  const profile = await findDriverProfile(account.driverId);
  const lead = await reconcileMissingAcquisitionProfileLink(
    userId,
    initialLead,
    account.driverId,
    "linkedDriverId",
    Boolean(
      profile &&
        initialLead.category === "rides" &&
        profile.services.includes("rides"),
    ),
  );
  return { account, lead };
}

async function findProviderProfile(providerId: string) {
  const [profile] = await db
    .select()
    .from(marketplaceProviderProfiles)
    .where(eq(marketplaceProviderProfiles.providerId, providerId));
  return profile;
}

export function toProviderProfileResponse(
  profile: typeof marketplaceProviderProfiles.$inferSelect,
) {
  return {
    providerId: profile.providerId,
    name: profile.name,
    kind: profile.kind,
    serviceArea: profile.serviceArea,
    contactEmail: profile.contactEmail,
    contactPhone: profile.contactPhone,
    isOpen: profile.isOpen,
    services: profile.services,
    offerings: profile.offerings,
    pharmacyComplianceAcknowledged:
      profile.pharmacyComplianceAcknowledged || undefined,
    professionalCategory: profile.professionalCategory ?? undefined,
    status: profile.status,
    pharmacyComplianceRequired: profile.kind === "pharmacy",
    createdAt: profile.createdAt.toISOString(),
    updatedAt: profile.updatedAt.toISOString(),
  };
}

function validateProviderProfileInput(input: unknown) {
  const raw =
    input && typeof input === "object" && !Array.isArray(input)
      ? (input as Record<string, unknown>)
      : {};
  const trimmed = (value: unknown) =>
    typeof value === "string" ? value.trim() : value;
  const parsed = CreateProviderProfileBody.safeParse({
    ...raw,
    name: trimmed(raw.name),
    serviceArea: trimmed(raw.serviceArea),
    contactEmail: trimmed(raw.contactEmail),
    contactPhone: trimmed(raw.contactPhone),
    services: Array.isArray(raw.services)
      ? raw.services.map((service) => trimmed(service))
      : raw.services,
    offerings: Array.isArray(raw.offerings)
      ? raw.offerings.map((offering) => {
          if (!offering || typeof offering !== "object" || Array.isArray(offering)) {
            return offering;
          }
          const item = offering as Record<string, unknown>;
          return {
            ...item,
            name: trimmed(item.name),
            description: trimmed(item.description) || undefined,
            category: trimmed(item.category) || undefined,
          };
        })
      : raw.offerings,
  });
  if (!parsed.success) return parsed;
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(parsed.data.contactEmail)) {
    return {
      success: false as const,
      error: { flatten: () => ({ fieldErrors: { contactEmail: ["Invalid email address"] } }) },
    };
  }
  if (
    parsed.data.kind === "pharmacy" &&
    parsed.data.pharmacyComplianceAcknowledged !== true
  ) {
    return {
      success: false as const,
      error: {
        flatten: () => ({
          fieldErrors: {
            pharmacyComplianceAcknowledged: [
              "Pharmacy compliance acknowledgement is required",
            ],
          },
        }),
      },
    };
  }
  if (parsed.data.kind === "trades" && !parsed.data.professionalCategory) {
    return {
      success: false as const,
      error: {
        flatten: () => ({
          fieldErrors: {
            professionalCategory: [
              "Professional category is required for trades providers",
            ],
          },
        }),
      },
    };
  }
  if (parsed.data.kind !== "trades" && parsed.data.professionalCategory) {
    return {
      success: false as const,
      error: {
        flatten: () => ({
          fieldErrors: {
            professionalCategory: [
              "Professional category is only valid for trades providers",
            ],
          },
        }),
      },
    };
  }
  return parsed;
}

async function findDriverAccount(userId: string) {
  const [account] = await db
    .select()
    .from(marketplaceDriverAccounts)
    .where(eq(marketplaceDriverAccounts.clerkUserId, userId));
  return account;
}

function isDormantHistoricalDriverLink(
  authentication: { claimedRole: MarketplaceRole },
  account: typeof marketplaceDriverAccounts.$inferSelect,
  profile: typeof marketplaceDriverProfiles.$inferSelect | undefined,
  hasAcquisitionLead: boolean,
) {
  return (
    authentication.claimedRole === "customer" &&
    account.status === "active" &&
    account.stripeAccountId === null &&
    account.stripeAccountStatus === "not_started" &&
    !account.stripeChargesEnabled &&
    !account.stripePayoutsEnabled &&
    !account.stripeDetailsSubmitted &&
    profile?.status === "pending_review" &&
    !profile.available &&
    profile.contactEmail.toLowerCase().endsWith("@historical.nabya.invalid") &&
    !hasAcquisitionLead
  );
}

/**
 * A small number of pre-onboarding courier records are retained for historical
 * continuity.  They are deliberately non-operational (no payout setup,
 * pending review, unavailable, and explicitly allowlisted as historical).
 * A later acquisition lead must not make a read-only account/profile lookup
 * fail for those records.  This helper is only used by the two GET routes;
 * writes and operational authorization continue to use the strict conflict
 * checks below.
 */
function isReadCompatibleHistoricalDriverAccount(
  account: typeof marketplaceDriverAccounts.$inferSelect | undefined,
  profile: typeof marketplaceDriverProfiles.$inferSelect | undefined,
) {
  if (!account || !profile) return false;
  return (
    (
      account.status === "active" &&
      account.stripeAccountId === null &&
      account.stripeAccountStatus === "not_started" &&
      !account.stripeChargesEnabled &&
      !account.stripePayoutsEnabled &&
      !account.stripeDetailsSubmitted &&
      profile.status === "pending_review" &&
      !profile.available &&
      isHistoricalDriverProfileId(account.driverId)
    )
  );
}

async function findBlockingDriverAccount(
  authentication: { userId: string; claimedRole: MarketplaceRole },
) {
  const account = await findDriverAccount(authentication.userId);
  if (!account) return undefined;
  const [profile, acquisitionLead] = await Promise.all([
    findDriverProfile(account.driverId),
    db
      .select({ id: marketplaceAcquisitionLeads.id })
      .from(marketplaceAcquisitionLeads)
      .where(
        or(
          eq(
            marketplaceAcquisitionLeads.linkedClerkUserId,
            authentication.userId,
          ),
          eq(marketplaceAcquisitionLeads.linkedDriverId, account.driverId),
        ),
      )
      .limit(1)
      .then(([lead]) => lead),
  ]);
  return isDormantHistoricalDriverLink(
    authentication,
    account,
    profile,
    Boolean(acquisitionLead),
  )
    ? undefined
    : account;
}

async function isDormantHistoricalDriverAccountForProviderAccess(
  userId: string,
  claimedRole: MarketplaceRole,
) {
  const account = await findDriverAccount(userId);
  if (!account) return false;
  const [profile, driverLead] = await Promise.all([
    findDriverProfile(account.driverId),
    db
      .select({ id: marketplaceAcquisitionLeads.id })
      .from(marketplaceAcquisitionLeads)
      .where(eq(marketplaceAcquisitionLeads.linkedDriverId, account.driverId))
      .limit(1)
      .then(([lead]) => lead),
  ]);
  return isDormantHistoricalDriverLink(
    { claimedRole },
    account,
    profile,
    Boolean(driverLead),
  );
}

async function findDriverProfile(driverId: string) {
  const [profile] = await db
    .select()
    .from(marketplaceDriverProfiles)
    .where(eq(marketplaceDriverProfiles.driverId, driverId));
  return profile;
}

function toDriverProfileResponse(
  profile: typeof marketplaceDriverProfiles.$inferSelect,
) {
  return {
    driverId: profile.driverId,
    name: profile.name,
    serviceArea: profile.serviceArea,
    contactEmail: profile.contactEmail,
    contactPhone: profile.contactPhone,
    vehicle: profile.vehicle,
    registration: profile.registration,
    services: profile.services,
    available: profile.available,
    transportRequirementsAcknowledged:
      profile.transportRequirementsAcknowledged,
    status: profile.status,
    createdAt: profile.createdAt.toISOString(),
    updatedAt: profile.updatedAt.toISOString(),
  };
}

function toOperationalDriver(
  profile: typeof marketplaceDriverProfiles.$inferSelect,
): OperationalDriver {
  return {
    id: profile.driverId,
    firstName: profile.name.trim().split(/\s+/)[0] || "Driver",
    name: profile.name,
    rating: 5,
    vehicle: profile.vehicle,
    registration: profile.registration,
    services: profile.services,
    available: profile.available,
    eta: "Driver managed",
    lat: 0,
    lng: 0,
  };
}

function validateDriverProfileInput(input: unknown) {
  const raw =
    input && typeof input === "object" && !Array.isArray(input)
      ? (input as Record<string, unknown>)
      : {};
  const trimmed = (value: unknown) =>
    typeof value === "string" ? value.trim() : value;
  const parsed = CreateDriverProfileBody.safeParse({
    ...raw,
    name: trimmed(raw.name),
    serviceArea: trimmed(raw.serviceArea),
    contactEmail: trimmed(raw.contactEmail),
    contactPhone: trimmed(raw.contactPhone),
    vehicle: trimmed(raw.vehicle),
    registration: trimmed(raw.registration),
  });
  if (!parsed.success) return parsed;
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(parsed.data.contactEmail)) {
    return {
      success: false as const,
      error: { flatten: () => ({ fieldErrors: { contactEmail: ["Invalid email address"] } }) },
    };
  }
  if (parsed.data.transportRequirementsAcknowledged !== true) {
    return {
      success: false as const,
      error: {
        flatten: () => ({
          fieldErrors: {
            transportRequirementsAcknowledged: [
              "Transport and delivery requirements acknowledgement is required",
            ],
          },
        }),
      },
    };
  }
  return parsed;
}

async function hasOperationalDriverAccess(account: {
  driverId: string;
  status: string;
}) {
  if (account.status !== "active") return false;
  const profile = await findDriverProfile(account.driverId);
  if (!profile || profile.status !== "active" || !profile.available) return false;
  const [lead, payoutAccount, providerRole] = await Promise.all([
    db.select().from(marketplaceAcquisitionLeads).where(
      and(eq(marketplaceAcquisitionLeads.linkedDriverId, account.driverId), eq(marketplaceAcquisitionLeads.stage, "active")),
    ),
    db.select().from(marketplaceDriverAccounts).where(eq(marketplaceDriverAccounts.driverId, account.driverId)),
    db.select().from(marketplaceProviderAccounts).where(eq(marketplaceProviderAccounts.clerkUserId, (await findDriverAccountUser(account.driverId)) ?? "")),
  ]);
  return lead.length === 1 && lead[0].linkedClerkUserId === payoutAccount[0]?.clerkUserId &&
    payoutAccount.length === 1 && providerRole.length === 0 &&
    isMarketplacePayoutReady(payoutAccount[0]);
}

async function findDriverAccountUser(driverId: string) {
  const [account] = await db.select({ clerkUserId: marketplaceDriverAccounts.clerkUserId })
    .from(marketplaceDriverAccounts)
    .where(eq(marketplaceDriverAccounts.driverId, driverId));
  return account?.clerkUserId;
}

async function getMarketplaceIdentity(
  req: Request,
): Promise<MarketplaceIdentity | null> {
  const authentication = await getAuthenticationContext(req);
  if (!authentication) return null;
  const hasCustomerAccess = authentication.hasCustomerAccess;
  if (authentication.claimedRole === "admin") {
    return {
      userId: authentication.userId,
      role: "admin",
      hasCustomerAccess,
      isAdmin: true,
    };
  }
  const driverAccount = await findDriverAccount(authentication.userId);
  if (driverAccount && (await hasOperationalDriverAccess(driverAccount))) {
    return {
      userId: authentication.userId,
      role: "driver",
      hasCustomerAccess,
      isAdmin: authentication.isAdmin,
      driverId: driverAccount.driverId,
    };
  }
  const providerAccount = await findProviderAccount(authentication.userId);
  if (
    providerAccount &&
    (await hasOperationalProviderAccess(
      providerAccount,
      authentication.claimedRole,
    ))
  ) {
    return {
      userId: authentication.userId,
      role: "provider",
      hasCustomerAccess,
      isAdmin: authentication.isAdmin,
      providerId: providerAccount.providerId,
    };
  }
  return {
    userId: authentication.userId,
    role: authentication.claimedRole,
    hasCustomerAccess,
    isAdmin: authentication.isAdmin,
  };
}

export async function requireMarketplaceIdentity(req: Request, res: Response) {
  const identity = await getMarketplaceIdentity(req);
  if (!identity) {
    res.status(401).json({ error: "Unauthorized" });
    return null;
  }
  return identity;
}

export async function requireAdminIdentity(req: Request, res: Response) {
  const identity = await requireMarketplaceIdentity(req, res);
  if (!identity) return null;
  if (!identity.isAdmin) {
    res.status(404).json({ error: "Not found" });
    return null;
  }
  return identity;
}

function unpackOrderItems(value: unknown): StoredOrderItems {
  if (Array.isArray(value)) {
    return { items: value as StoredOrderItems["items"] };
  }
  return value as StoredOrderItems;
}

function toPublicDriver(value: unknown) {
  const driver = value as OperationalDriver | null;
  if (!driver) return null;
  return {
    id: driver.id,
    firstName: driver.firstName,
    rating: driver.rating,
    vehicle: driver.vehicle,
    eta: driver.eta,
  };
}

function getAssignedDriverId(row: {
  driverId: string | null;
  driver: unknown;
}) {
  return row.driverId ?? (row.driver as { id?: string } | null)?.id;
}

function toOrder(
  row: typeof marketplaceOrders.$inferSelect,
  audience: MarketplaceAudience,
  locations: Array<typeof marketplaceTransactionLocations.$inferSelect> = [],
) {
  const stored = unpackOrderItems(row.items);
  const unassignedDriverOffer =
    audience === "driver" && !getAssignedDriverId(row);
  const order = {
    id: row.id,
    kind: row.kind,
    providerId: row.providerId,
    providerName: row.providerName,
    items: stored.items,
    ...(unassignedDriverOffer
      ? {}
      : {
          address: stored.metadata?.deliveryAddress ?? row.address,
          pickupAddress: stored.metadata?.pickupAddress,
          deliveryAddress: stored.metadata?.deliveryAddress,
          description: stored.metadata?.description,
          locations: locations.map(toTransactionLocation),
        }),
    parcelSize: stored.metadata?.parcelSize,
    tradeCategory: stored.metadata?.tradeCategory,
    subtotal: Number(row.subtotal),
    deliveryFee: Number(row.deliveryFee),
    total: Number(row.total),
    customerPlatformFee: quotedCustomerFee(row.pricingSnapshot) / 100,
    pricingVersion: row.pricingSnapshot?.version ?? "legacy_quote",
    paymentStatus: row.paymentStatus,
    status: normalizeOrderStatus(row.status),
    createdAt: row.createdAt.toISOString(),
    driver: audience === "admin" ? row.driver : toPublicDriver(row.driver),
  };
  return {
    ...order,
    ...(audience === "provider" || audience === "admin"
      ? {
          providerEarnings: Number(row.providerEarnings),
          providerCommission: Number(row.commission),
          providerCommissionBase: row.pricingSnapshot
            ? "Item/service subtotal (excludes delivery and customer fee)"
            : "Historical quoted basis retained; no repricing",
        }
      : {}),
    ...(audience === "driver" || audience === "admin"
      ? {
          driverEarnings: Number(row.driverEarnings),
          ...(stored.metadata?.courierCommissionCents !== undefined
            ? {
                courierCommission: stored.metadata.courierCommissionCents / 100,
                courierCommissionLabel: NABYA_COURIER_COMMISSION_LABEL,
              }
            : {}),
        }
      : {}),
    ...(audience === "admin"
      ? {
          customerId: row.customerId,
          commission: Number(row.commission),
        }
      : {}),
  };
}

function toRide(
  row: typeof marketplaceRides.$inferSelect,
  audience: MarketplaceAudience,
  locations: Array<typeof marketplaceTransactionLocations.$inferSelect> = [],
) {
  const unassignedDriverOffer =
    audience === "driver" && !getAssignedDriverId(row);
  return {
    id: row.id,
    ...(unassignedDriverOffer
      ? {}
      : {
          pickup: row.pickup,
          destination: row.destination,
          pickupLocation: locations.find(
            (location) => location.locationType === "passenger_pickup",
          )
            ? toTransactionLocation(
                locations.find(
                  (location) => location.locationType === "passenger_pickup",
                )!,
              )
            : undefined,
          destinationLocation: locations.find(
            (location) => location.locationType === "ride_destination",
          )
            ? toTransactionLocation(
                locations.find(
                  (location) => location.locationType === "ride_destination",
                )!,
              )
            : undefined,
        }),
    distance: Number(row.distance),
    duration: row.duration,
    fare: Number(row.fare),
    customerPlatformFee: quotedCustomerFee(row.pricingSnapshot) / 100,
    pricingVersion: row.pricingSnapshot?.version ?? "legacy_quote",
    paymentStatus: row.paymentStatus,
    ...(audience === "driver" || audience === "admin"
      ? { driverEarnings: Number(row.driverEarnings), rideCommission: Number(row.commission) }
      : {}),
    ...(audience === "admin"
      ? {
          customerId: row.customerId,
          commission: Number(row.commission),
        }
      : {}),
    status: row.status,
    rideTier: row.rideTier,
    driver: audience === "admin" ? row.driver : toPublicDriver(row.driver),
  };
}

type PersistedLocationInput = {
  locationType: string;
  address: string;
  latitude?: number | null;
  longitude?: number | null;
  jurisdictionCode?: string | null;
  source?: "manual" | "device" | "geocoded";
};

const persistedLocationInputSchema = z.object({
  locationType: z.string().min(1).max(80),
  address: z.string().trim().min(1).max(500),
  latitude: z.number().min(-90).max(90).nullable().optional(),
  longitude: z.number().min(-180).max(180).nullable().optional(),
  jurisdictionCode: z
    .enum(["NSW", "VIC", "QLD", "WA", "SA", "TAS", "ACT", "NT"])
    .nullable()
    .optional(),
  source: z.enum(["manual", "device", "geocoded"]).optional().default("manual"),
});

async function persistTransactionLocations(
  resourceType: "order" | "ride",
  resourceId: string,
  values: unknown,
) {
  if (!Array.isArray(values)) return [];
  const parsed = z.array(persistedLocationInputSchema).safeParse(values);
  if (!parsed.success) {
    throw new Error("Invalid transaction location");
  }
  const rows = parsed.data.map((location) => {
    const hasLatitude = location.latitude != null;
    const hasLongitude = location.longitude != null;
    if (hasLatitude !== hasLongitude) {
      throw new Error("Latitude and longitude must be supplied together");
    }
    let jurisdictionCode = location.jurisdictionCode ?? null;
    if (hasLatitude && hasLongitude) {
      const authoritativePoint = assertAustralianCoordinate(
        location.latitude!,
        location.longitude!,
      );
      if (
        jurisdictionCode &&
        jurisdictionCode !== authoritativePoint.jurisdictionCode
      ) {
        throw new Error("Location jurisdiction does not match its coordinates");
      }
      jurisdictionCode = authoritativePoint.jurisdictionCode;
    }
    return {
      id: `LOC-${randomUUID()}`,
      resourceType,
      resourceId,
      locationType: location.locationType,
      address: location.address,
      jurisdictionCode,
      latitude: hasLatitude ? String(location.latitude) : null,
      longitude: hasLongitude ? String(location.longitude) : null,
      source: location.source ?? "manual",
    };
  });
  for (const row of rows) {
    await db
      .insert(marketplaceTransactionLocations)
      .values(row)
      .onConflictDoUpdate({
        target: [
          marketplaceTransactionLocations.resourceType,
          marketplaceTransactionLocations.resourceId,
          marketplaceTransactionLocations.locationType,
        ],
        set: {
          address: row.address,
          jurisdictionCode: row.jurisdictionCode,
          latitude: row.latitude,
          longitude: row.longitude,
          source: row.source,
          updatedAt: new Date(),
        },
      });
  }
  return rows;
}

function validateSuppliedTransactionLocations(values: unknown) {
  if (!Array.isArray(values)) return;
  const parsed = z.array(persistedLocationInputSchema).safeParse(values);
  if (!parsed.success) throw new Error("Invalid transaction location");
  for (const location of parsed.data) {
    const hasLatitude = location.latitude != null;
    const hasLongitude = location.longitude != null;
    if (hasLatitude !== hasLongitude) {
      throw new Error("Latitude and longitude must be supplied together");
    }
    if (hasLatitude && hasLongitude) {
      assertAustralianCoordinate(
        location.latitude!,
        location.longitude!,
      );
    }
  }
}

function deriveOrderLocations(input: {
  kind: string;
  address: string;
  pickupAddress?: string;
  deliveryAddress?: string;
  locations?: unknown;
}) {
  if (Array.isArray(input.locations)) return input.locations;
  const deliveryAddress = input.deliveryAddress ?? input.address;
  const locations: PersistedLocationInput[] = [];
  if (input.kind === "trades") {
    locations.push({ locationType: "service_location", address: deliveryAddress });
  } else {
    const pickupType =
      input.kind === "parcel" ? "sender_pickup" :
        input.kind === "laundry" ? "customer_pickup" : "provider_pickup";
    const destinationType =
      input.kind === "parcel" ? "recipient_delivery" :
        input.kind === "laundry" ? "provider_return" : "customer_delivery";
    if (input.pickupAddress) {
      locations.push({
        locationType: pickupType,
        address: input.pickupAddress,
      });
    }
    locations.push({ locationType: destinationType, address: deliveryAddress });
  }
  return locations;
}

async function getTransactionLocations(
  resourceType: "order" | "ride",
  resourceIds: string[],
) {
  if (!resourceIds.length) return [];
  return db
    .select()
    .from(marketplaceTransactionLocations)
    .where(
      and(
        eq(marketplaceTransactionLocations.resourceType, resourceType),
        inArray(marketplaceTransactionLocations.resourceId, resourceIds),
      ),
    );
}

function toTransactionLocation(row: typeof marketplaceTransactionLocations.$inferSelect) {
  return {
    locationType: row.locationType,
    address: row.address,
    latitude: row.latitude == null ? null : Number(row.latitude),
    longitude: row.longitude == null ? null : Number(row.longitude),
    jurisdictionCode: row.jurisdictionCode,
    source: row.source,
  };
}

async function stopLiveTracking(
  resourceType: "order" | "ride",
  resourceId: string,
  state: "completed" | "cancelled",
) {
  await db
    .update(marketplaceCurrentLiveTracking)
    .set({
      state,
      latitude: null,
      longitude: null,
      accuracyMeters: null,
      recordedAt: null,
      expiresAt: null,
      stoppedAt: new Date(),
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(marketplaceCurrentLiveTracking.resourceType, resourceType),
        eq(marketplaceCurrentLiveTracking.resourceId, resourceId),
      ),
    );
}

const RECEIPT_INTERMEDIARY = {
  name: "NABYA PTY LTD",
  role: "Marketplace Intermediary",
  abn: "21 702 890 784",
  email: supportContact.email,
} as const;
const RECEIPT_SUCCESSFUL_PAYMENT_STATUSES = new Set([
  "paid",
  "partially_refunded",
  "refunded",
  "disputed",
]);

type ReceiptPayment = {
  attempt: typeof marketplacePaymentAttempts.$inferSelect;
  refundedCents: number;
  dispute: typeof marketplacePaymentDisputes.$inferSelect | undefined;
};

async function findReceiptPayment(
  resourceType: "order" | "ride",
  resourceId: string,
  paymentId: string | null,
  customerId: string,
): Promise<ReceiptPayment | undefined> {
  if (!paymentId) return undefined;
  const [attempt] = await db
    .select()
    .from(marketplacePaymentAttempts)
    .where(
      and(
        eq(marketplacePaymentAttempts.id, paymentId),
        eq(marketplacePaymentAttempts.resourceType, resourceType),
        eq(marketplacePaymentAttempts.resourceId, resourceId),
        eq(marketplacePaymentAttempts.customerId, customerId),
      ),
    );
  if (!attempt || !RECEIPT_SUCCESSFUL_PAYMENT_STATUSES.has(attempt.status)) {
    return undefined;
  }
  const [{ refundedCents }] = await db
    .select({
      refundedCents: sql<number>`coalesce(sum(${marketplaceRefunds.amountCents}), 0)`,
    })
    .from(marketplaceRefunds)
    .where(
      and(
        eq(marketplaceRefunds.paymentId, attempt.id),
        eq(marketplaceRefunds.status, "succeeded"),
      ),
    );
  const [dispute] = await db
    .select()
    .from(marketplacePaymentDisputes)
    .where(eq(marketplacePaymentDisputes.paymentId, attempt.id))
    .orderBy(desc(marketplacePaymentDisputes.createdAt))
    .limit(1);
  return {
    attempt,
    refundedCents: Number(refundedCents),
    dispute,
  };
}

function receiptCurrency(payment: ReceiptPayment) {
  return payment.attempt.currency.trim().toUpperCase();
}

function receiptMoney(cents: number) {
  return Math.round(cents) / 100;
}

function receiptDriverDisplayName(value: unknown) {
  if (!value || typeof value !== "object") return undefined;
  const driver = value as { name?: unknown; firstName?: unknown };
  if (typeof driver.name === "string" && driver.name.trim()) {
    return driver.name.trim();
  }
  if (typeof driver.firstName === "string" && driver.firstName.trim()) {
    return driver.firstName.trim();
  }
  return undefined;
}

/**
 * Customer receipt projection.  Keep this separate from operational
 * projections so commissions, earnings, addresses, and private onboarding
 * data can never leak into a customer document.
 */
async function toOrderReceipt(
  row: typeof marketplaceOrders.$inferSelect,
  payment: ReceiptPayment,
) {
  let supplierName = row.providerName;
  if (row.kind === "parcel" && row.deliverySettlementPolicy === PARCEL_COMPLETION_SETTLEMENT_POLICY) {
    const assignment = row.driver as { id?: string; name?: string } | null;
    const [courier] = row.driverId ? await db.select({ name: marketplaceDriverProfiles.name })
      .from(marketplaceDriverProfiles).where(eq(marketplaceDriverProfiles.driverId, row.driverId)).limit(1) : [];
    supplierName = ((assignment?.id === row.driverId ? receiptDriverDisplayName(assignment) : undefined) ??
      courier?.name.trim()) || "Independent courier — supplier details unavailable";
  }
  const stored = unpackOrderItems(row.items);
  const items = stored.items
    .map((item) => `${item.quantity}x ${item.name}`)
    .join(", ");
  const serviceTotalCents = Math.round(Number(row.total) * 100);
  const originalTotalPaidCents = payment.attempt.amountCents;
  const customerFeeCents = Math.max(
    0,
    originalTotalPaidCents - serviceTotalCents,
  );
  const netPaidCents = Math.max(
    0,
    originalTotalPaidCents - payment.refundedCents,
  );
  return {
    documentType: "Customer receipt",
    intermediary: RECEIPT_INTERMEDIARY,
    suppliedBy: {
      name: supplierName,
    },
    ...(receiptDriverDisplayName(row.driver)
      ? { deliveryDriver: { name: receiptDriverDisplayName(row.driver) } }
      : {}),
    transaction: {
      reference: row.id,
      date: payment.attempt.updatedAt.toISOString(),
      service: row.kind,
      description: items || `${row.kind} service`,
    },
    pricing: {
      currency: receiptCurrency(payment),
      subtotal: Number(row.subtotal),
      deliveryFee: Number(row.deliveryFee),
      serviceTotal: Number(row.total),
      customerFee: receiptMoney(customerFeeCents),
      total: receiptMoney(originalTotalPaidCents),
      originalTotalPaid: receiptMoney(originalTotalPaidCents),
      ...(payment.refundedCents > 0
        ? {
            refundedAmount: receiptMoney(payment.refundedCents),
            netPaid: receiptMoney(netPaidCents),
          }
        : {}),
    },
    payment: {
      status: payment.attempt.status,
      ...(payment.dispute
        ? {
            disputedAmount: receiptMoney(payment.dispute.amountCents),
            disputeStatus: payment.dispute.status,
          }
        : {}),
    },
  };
}

async function toRideReceipt(
  row: typeof marketplaceRides.$inferSelect,
  payment: ReceiptPayment,
) {
  const serviceTotalCents = Math.round(Number(row.fare) * 100);
  const originalTotalPaidCents = payment.attempt.amountCents;
  const customerFeeCents = Math.max(
    0,
    originalTotalPaidCents - serviceTotalCents,
  );
  const netPaidCents = Math.max(
    0,
    originalTotalPaidCents - payment.refundedCents,
  );
  return {
    documentType: "Customer receipt",
    intermediary: RECEIPT_INTERMEDIARY,
    suppliedBy: {
      name: receiptDriverDisplayName(row.driver) ?? "Independent driver",
    },
    transaction: {
      reference: row.id,
      date: payment.attempt.updatedAt.toISOString(),
      service: "rides",
      description: `Ride — ${Number(row.distance)} km, ${row.duration}`,
    },
    pricing: {
      currency: receiptCurrency(payment),
      fare: Number(row.fare),
      serviceTotal: Number(row.fare),
      customerFee: receiptMoney(customerFeeCents),
      total: receiptMoney(originalTotalPaidCents),
      originalTotalPaid: receiptMoney(originalTotalPaidCents),
      ...(payment.refundedCents > 0
        ? {
            refundedAmount: receiptMoney(payment.refundedCents),
            netPaid: receiptMoney(netPaidCents),
          }
        : {}),
    },
    payment: {
      status: payment.attempt.status,
      ...(payment.dispute
        ? {
            disputedAmount: receiptMoney(payment.dispute.amountCents),
            disputeStatus: payment.dispute.status,
          }
        : {}),
    },
  };
}

function canManageOrder(
  identity: MarketplaceIdentity,
  order: typeof marketplaceOrders.$inferSelect,
) {
  if (!isProductionVisibleOrder(order)) return false;
  if (identity.role === "admin") return true;
  if (identity.role === "driver") {
    return (
      typeof identity.driverId === "string" &&
      getAssignedDriverId(order) === identity.driverId
    );
  }
  if (identity.role === "provider") {
    return identity.providerId === order.providerId;
  }
  return order.customerId === identity.userId;
}

function canManageRide(
  identity: MarketplaceIdentity,
  ride: typeof marketplaceRides.$inferSelect,
) {
  if (!isProductionVisibleRide(ride)) return false;
  if (identity.role === "admin") return true;
  if (identity.role === "driver") {
    return (
      typeof identity.driverId === "string" &&
      getAssignedDriverId(ride) === identity.driverId
    );
  }
  return ride.customerId === identity.userId;
}

async function toProviderAccountState(
  providerId?: string,
  claimedRole: MarketplaceRole = "customer",
) {
  const profiles = getProviderProfiles();
  const seededProfilesAvailable = canUseSeededProviderProfiles();
  const claimed = await db
    .select({ providerId: marketplaceProviderAccounts.providerId })
    .from(marketplaceProviderAccounts)
    .where(eq(marketplaceProviderAccounts.status, "active"));
  const claimedIds = new Set(claimed.map((account) => account.providerId));
  const visibleProviderId =
    providerId && !isProductionHistoricalProviderProfile(providerId)
      ? providerId
      : undefined;
  const ownedProfile = visibleProviderId
    ? await findProviderProfile(visibleProviderId)
    : undefined;
  const ownerAccount = visibleProviderId
    ? (await db.select().from(marketplaceProviderAccounts)
        .where(eq(marketplaceProviderAccounts.providerId, visibleProviderId)))[0]
    : undefined;
  const operationalProfile = ownerAccount && ownedProfile &&
    await hasOperationalProviderAccess(ownerAccount, claimedRole)
    ? ownedProfile
    : undefined;
  return {
    provider:
      (operationalProfile
        ? {
            id: operationalProfile.providerId,
            name: operationalProfile.name,
            kind: operationalProfile.kind as ProviderProfile["kind"],
          }
        : seededProfilesAvailable && providerId
          ? profiles.find((profile) => profile.id === providerId)
          : undefined) ?? null,
    availableProviders: seededProfilesAvailable
      ? profiles.filter(
          (profile) => !claimedIds.has(profile.id) || profile.id === providerId,
        )
      : [],
  };
}

async function hasOperationalProviderAccess(account: {
  clerkUserId: string;
  providerId: string;
  status: string;
}, claimedRole: MarketplaceRole = "customer") {
  if (account.status !== "active") return false;
  const profile = await findProviderProfile(account.providerId);
  if (!profile) return canUseSeededProviderProfiles();
  const [lead, payoutAccount, driverRole, reviews] = await Promise.all([
    db.select().from(marketplaceAcquisitionLeads).where(
      and(eq(marketplaceAcquisitionLeads.linkedProviderId, account.providerId), eq(marketplaceAcquisitionLeads.stage, "active")),
    ),
    db.select().from(marketplaceProviderAccounts).where(eq(marketplaceProviderAccounts.providerId, account.providerId)),
    db.select({ clerkUserId: marketplaceDriverAccounts.clerkUserId })
      .from(marketplaceDriverAccounts)
      .where(eq(marketplaceDriverAccounts.clerkUserId, account.clerkUserId)),
    db
      .select({
        checklist: marketplaceOnboardingReviews.checklist,
      })
      .from(marketplaceOnboardingReviews)
      .where(
        and(
          eq(marketplaceOnboardingReviews.subjectType, "provider"),
          eq(marketplaceOnboardingReviews.subjectId, account.providerId),
          eq(marketplaceOnboardingReviews.decision, "approve"),
        ),
      ),
  ]);
  const hasTestDemoApproval = hasAllowlistedTestDemoApproval(profile, reviews);
  const blockingDriverAccount =
    hasTestDemoApproval && driverRole.length > 0
      ? !(await isDormantHistoricalDriverAccountForProviderAccess(
          account.clerkUserId,
          claimedRole,
        ))
        ? driverRole[0]
        : undefined
      : driverRole[0];
  return (
    profile.status === "active" &&
    providerOwnershipIssues(account, lead.map(l => l.linkedClerkUserId), Boolean(blockingDriverAccount)).length === 0 &&
    payoutAccount.length === 1 &&
    !blockingDriverAccount &&
    (isMarketplacePayoutReady(payoutAccount[0]) || hasTestDemoApproval)
  );
}

function trackingStateFor(
  resourceType: "order" | "ride",
  status: string,
): "not_tracking" | "approaching_pickup" | "at_pickup" | "in_transit" | "approaching_destination" | "completed" | "cancelled" {
  const normalized = status.trim().toLowerCase();
  if (["cancelled"].includes(normalized)) return "cancelled";
  if (["completed", "delivered", "trip completed"].includes(normalized)) {
    return "completed";
  }
  if (
    resourceType === "ride" &&
    ["trip started", "ride in progress", "in_transit"].includes(normalized)
  ) {
    return "in_transit";
  }
  if (
    resourceType === "order" &&
    ["in_transit", "returning", "picked_up", "return_picked_up"].includes(
      normalized,
    )
  ) {
    return normalized === "in_transit" || normalized === "returning"
      ? "in_transit"
      : "approaching_destination";
  }
  if (["at_provider", "at_pickup"].includes(normalized)) return "at_pickup";
  if (["accepted", "driver assigned", "preparing", "ready", "pickup_ready"].includes(normalized)) {
    return "approaching_pickup";
  }
  return "not_tracking";
}

async function findTrackedResource(
  resourceType: "order" | "ride",
  resourceId: string,
) {
  if (resourceType === "order") {
    const [row] = await db
      .select()
      .from(marketplaceOrders)
      .where(eq(marketplaceOrders.id, resourceId));
    return row;
  }
  const [row] = await db
    .select()
    .from(marketplaceRides)
    .where(eq(marketplaceRides.id, resourceId));
  return row;
}

function canReadTracking(
  identity: MarketplaceIdentity,
  resourceType: "order" | "ride",
  row: typeof marketplaceOrders.$inferSelect | typeof marketplaceRides.$inferSelect,
) {
  if (identity.isAdmin) return true;
  if (row.customerId === identity.userId && identity.hasCustomerAccess) return true;
  if (resourceType === "order") {
    const order = row as typeof marketplaceOrders.$inferSelect;
    const assigned = getAssignedDriverId(order);
    if (identity.role === "driver" && assigned === identity.driverId) return true;
    return (
      order.kind === "trades" &&
      identity.role === "provider" &&
      identity.providerId === order.providerId
    );
  }
  const ride = row as typeof marketplaceRides.$inferSelect;
  return identity.role === "driver" && getAssignedDriverId(ride) === identity.driverId;
}

function canUpdateTracking(
  identity: MarketplaceIdentity,
  resourceType: "order" | "ride",
  row: typeof marketplaceOrders.$inferSelect | typeof marketplaceRides.$inferSelect,
) {
  if (resourceType === "order") {
    const order = row as typeof marketplaceOrders.$inferSelect;
    if (
      identity.role === "provider" &&
      order.kind === "trades" &&
      identity.providerId === order.providerId
    ) {
      return true;
    }
    return identity.role === "driver" && getAssignedDriverId(order) === identity.driverId;
  }
  return (
    identity.role === "driver" &&
    getAssignedDriverId(row) === identity.driverId
  );
}

function toTrackingSnapshot(
  resourceType: "order" | "ride",
  resourceId: string,
  row: typeof marketplaceCurrentLiveTracking.$inferSelect | undefined,
  fallbackState: ReturnType<typeof trackingStateFor>,
) {
  const stale = !row || isMarketplaceTrackingStale(row.recordedAt);
  const current =
    !stale &&
    row?.latitude != null &&
    row.longitude != null &&
    !row.stoppedAt &&
    !["completed", "cancelled", "not_tracking"].includes(row.state);
  return {
    resourceType,
    resourceId,
    state: row?.state ?? fallbackState,
    availability: current ? "current" : row ? (stale ? "stale" : "unavailable") : "unavailable",
    position: current
      ? {
          latitude: Number(row!.latitude),
          longitude: Number(row!.longitude),
          jurisdictionCode: assertAustralianCoordinate(
            Number(row!.latitude),
            Number(row!.longitude),
          ).jurisdictionCode,
        }
      : null,
    accuracyMeters: current && row?.accuracyMeters != null
      ? Number(row.accuracyMeters)
      : null,
    recordedAt: current ? row?.recordedAt?.toISOString() ?? null : row?.recordedAt?.toISOString() ?? null,
    expiresAt: row?.expiresAt?.toISOString() ?? null,
    stoppedAt: row?.stoppedAt?.toISOString() ?? null,
  };
}

function toRideEligibilityResponse(
  row: typeof marketplaceRideVehicleEligibility.$inferSelect,
) {
  const evaluation = evaluateRideEligibility({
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
    premiumExcellentPresentation: row.premiumExcellentPresentation === true,
    premiumInterior: row.premiumInterior === true,
    premiumClimateControl: row.premiumClimateControl === true,
  });
  return {
    driverId: row.driverId,
    jurisdictionCode: row.jurisdictionCode,
    standard: {
      ...evaluation.standard,
      reviewStatus: row.standardReviewStatus,
    },
    premium: {
      ...evaluation.premium,
      reviewStatus: row.premiumReviewStatus,
    },
    submittedAt: row.submittedAt?.toISOString() ?? null,
    reviewedAt: row.reviewedAt?.toISOString() ?? null,
  };
}

async function hasAvailablePremiumDriver(jurisdiction: string) {
  if (getPremiumRideMultiplier() == null) return false;
  const rows = await db
    .select({ driverId: marketplaceRideVehicleEligibility.driverId })
    .from(marketplaceRideVehicleEligibility)
    .where(
      and(
        eq(marketplaceRideVehicleEligibility.jurisdictionCode, jurisdiction),
        eq(marketplaceRideVehicleEligibility.premiumReviewStatus, "approved"),
      ),
    );
  for (const { driverId } of rows) {
    const driver = await getAvailableDriver(driverId);
    if (!isRideCapableAvailableDriver(driver)) continue;
    const [account] = await db
      .select({ status: marketplaceDriverAccounts.status })
      .from(marketplaceDriverAccounts)
      .where(
        and(
          eq(marketplaceDriverAccounts.driverId, driverId),
          eq(marketplaceDriverAccounts.status, "active"),
        ),
      );
    if (
      account &&
      (await isDriverEligibleForRideTierAtJurisdiction(
        driverId,
        "premium",
        jurisdiction,
      ))
    ) {
      return true;
    }
  }
  return false;
}

async function toDriverAccountState(driverId?: string) {
  const claimed = await db
    .select({ driverId: marketplaceDriverAccounts.driverId })
    .from(marketplaceDriverAccounts)
    .where(eq(marketplaceDriverAccounts.status, "active"));
  const claimedIds = new Set(claimed.map((account) => account.driverId));
  const availableProfiles = getSeededDrivers();
  const visibleDriverId =
    driverId && !isProductionHistoricalDriverProfile(driverId)
      ? driverId
      : undefined;
  const ownedProfile = visibleDriverId
    ? await findDriverProfile(visibleDriverId)
    : undefined;
  const operationalProfile =
    ownedProfile && visibleDriverId
      && (await db.select().from(marketplaceDriverAccounts)
        .where(eq(marketplaceDriverAccounts.driverId, visibleDriverId)))[0]
      && await hasOperationalDriverAccess((await db.select().from(marketplaceDriverAccounts)
        .where(eq(marketplaceDriverAccounts.driverId, visibleDriverId)))[0])
      ? toOperationalDriver(ownedProfile)
      : undefined;
  return {
    driver:
      operationalProfile ??
      (visibleDriverId
        ? availableProfiles.find((driver) => driver.id === visibleDriverId)
        : undefined) ??
      null,
    profile: ownedProfile ? toDriverProfileResponse(ownedProfile) : null,
    availableDrivers: availableProfiles.filter(
      (driver) => !claimedIds.has(driver.id) || driver.id === visibleDriverId,
    ),
  };
}

async function getCommission() {
  const [settings] = await db
    .select()
    .from(marketplaceSettings)
    .where(eq(marketplaceSettings.id, "default"));
  return Number(settings?.commission ?? INITIAL_COMMISSION_PERCENT);
}

function credentialReminderDue(expiryDate: string, days: number) {
  const expiry = new Date(`${expiryDate}T00:00:00.000Z`);
  return new Date(expiry.getTime() - days * 24 * 60 * 60 * 1000);
}

async function ownedCredentialScope(
  subjectType: "provider" | "courier",
  account:
    | typeof marketplaceProviderAccounts.$inferSelect
    | typeof marketplaceDriverAccounts.$inferSelect,
) {
  if (subjectType === "provider") {
    const providerId = (account as typeof marketplaceProviderAccounts.$inferSelect)
      .providerId;
    const profile = await findProviderProfile(providerId);
    const service = profile && isMarketplaceService(profile.kind)
      ? profile.kind
      : undefined;
    return {
      services: service ? new Set<MarketplaceService>([service]) : new Set<MarketplaceService>(),
      tradeCategory:
        profile?.kind === "trades"
          ? normalizeTradeCategory(profile.professionalCategory ?? undefined)
          : undefined,
    };
  }
  const driverId = (account as typeof marketplaceDriverAccounts.$inferSelect)
    .driverId;
  const profile = await findDriverProfile(driverId);
  const services = new Set<MarketplaceService>(
    (profile?.services ?? []).filter(isMarketplaceService),
  );
  return { services, tradeCategory: undefined };
}

async function submitMarketplaceCredential(
  req: Request,
  res: Response,
  subjectType: "provider" | "courier",
) {
  const authentication = await getAuthenticationContext(req);
  if (!authentication) {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }
  const account =
    subjectType === "provider"
      ? await findProviderAccount(authentication.userId)
      : await findDriverAccount(authentication.userId);
  if (!account) {
    res.status(404).json({ error: "Owned marketplace profile not found" });
    return;
  }
  const scope = await ownedCredentialScope(subjectType, account);
  const parsed = credentialSubmissionBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.flatten() });
    return;
  }
  if (!scope.services.has(parsed.data.service)) {
    res.status(403).json({
      error: `This ${subjectType} profile is not enrolled for ${parsed.data.service}`,
    });
    return;
  }
  if (parsed.data.expiryDate < parsed.data.issueDate) {
    res.status(400).json({ error: "Expiry date must be on or after issue date" });
    return;
  }
  const phase6Error = validatePhase6Submission(
    parsed.data,
    subjectType,
    scope.tradeCategory,
  );
  if (phase6Error) {
    res.status(400).json({ error: phase6Error });
    return;
  }
  const subjectId =
    subjectType === "provider"
      ? (account as typeof marketplaceProviderAccounts.$inferSelect).providerId
      : (account as typeof marketplaceDriverAccounts.$inferSelect).driverId;
  const now = new Date();
  const result = await db.transaction(async (tx) => {
    const previous = await tx
      .select()
      .from(marketplaceCredentialRecords)
      .where(
        and(
          eq(marketplaceCredentialRecords.subjectType, subjectType),
          eq(marketplaceCredentialRecords.subjectId, subjectId),
          eq(marketplaceCredentialRecords.service, parsed.data.service),
          eq(marketplaceCredentialRecords.credentialType, parsed.data.credentialType),
          ne(marketplaceCredentialRecords.lifecycle, "superseded"),
        ),
      )
      .orderBy(desc(marketplaceCredentialRecords.createdAt));
    const ownedPrevious = previous.filter(
      (row) => row.accountUserId === authentication.userId,
    );
    const requestedPrevious = parsed.data.supersedesCredentialId
      ? previous.find((row) => row.id === parsed.data.supersedesCredentialId)
      : ownedPrevious[0];
    if (
      parsed.data.supersedesCredentialId &&
      (!requestedPrevious || requestedPrevious.accountUserId !== authentication.userId)
    ) {
      return { kind: "replacement-not-owned" as const };
    }
    if (
      requestedPrevious?.frameworkVersion === "phase6" &&
      parsed.data.frameworkVersion === "phase3"
    ) {
      return { kind: "phase6-downgrade" as const };
    }
    const lifecycle =
      requestedPrevious && requestedPrevious.lifecycle === "verified"
        ? "under_review"
        : "submitted";
    const version = (requestedPrevious?.version ?? 0) + 1;
    const id = `CRED-${randomUUID()}`;
    const [created] = await tx
      .insert(marketplaceCredentialRecords)
      .values({
        id,
        subjectType,
        subjectId,
        accountUserId: authentication.userId,
        service: parsed.data.service,
        credentialType: parsed.data.credentialType,
        frameworkVersion:
          parsed.data.frameworkVersion ?? requestedPrevious?.frameworkVersion ?? null,
        jurisdiction:
          parsed.data.frameworkVersion === "phase6" ||
          requestedPrevious?.frameworkVersion === "phase6"
            ? parsed.data.jurisdiction?.trim().toUpperCase()
            : parsed.data.jurisdiction,
        issuingAuthority: parsed.data.issuingAuthority,
        credentialNumber: parsed.data.credentialNumber,
        insuranceProviderName: parsed.data.insuranceProviderName,
        insurancePolicyReference: parsed.data.insurancePolicyReference,
        insuranceCoverageType: parsed.data.insuranceCoverageType,
        insuranceCoverageLimit: parsed.data.insuranceCoverageLimit,
        insuranceMetadata: parsed.data.insuranceMetadata,
        privateMetadata: parsed.data.privateMetadata,
        issueDate: parsed.data.issueDate,
        expiryDate: parsed.data.expiryDate,
        reviewReminderDate: parsed.data.reviewReminderDate,
        // Generic credentials store metadata only until a subject-specific
        // private upload has been validated by the existing storage flow.
        documentReference: null,
        lifecycle,
        submittedAt: now,
        supersedesCredentialId: requestedPrevious?.id ?? null,
        version,
        reminder30DueAt: credentialReminderDue(parsed.data.expiryDate, 30),
        reminder7DueAt: credentialReminderDue(parsed.data.expiryDate, 7),
        retainedUntil: credentialRetentionDate(now),
        createdAt: now,
        updatedAt: now,
      })
      .returning();
    if (!created) throw new Error("credential-create-failed");
    if (requestedPrevious) {
      await tx
        .update(marketplaceCredentialRecords)
        .set({ lifecycle: "superseded", updatedAt: now })
        .where(eq(marketplaceCredentialRecords.id, requestedPrevious.id));
      await tx.insert(marketplaceCredentialAuditEvents).values({
        id: `CRED-AUD-${randomUUID()}`,
        credentialId: requestedPrevious.id,
        subjectType,
        subjectId,
        service: requestedPrevious.service,
        eventType: "superseded",
        fromLifecycle: requestedPrevious.lifecycle,
        toLifecycle: "superseded",
        actorUserId: authentication.userId,
        snapshot: credentialAuditSnapshot(requestedPrevious),
        occurredAt: now,
        retainedUntil: credentialRetentionDate(now),
      });
    }
    await tx.insert(marketplaceCredentialAuditEvents).values({
      id: `CRED-AUD-${randomUUID()}`,
      credentialId: created.id,
      subjectType,
      subjectId,
      service: created.service,
      eventType: "submitted",
      fromLifecycle: null,
      toLifecycle: lifecycle,
      actorUserId: authentication.userId,
      snapshot: credentialAuditSnapshot(created),
      occurredAt: now,
      retainedUntil: credentialRetentionDate(now),
    });
    return { kind: "created" as const, created };
  });
  if (result.kind === "replacement-not-owned") {
    res.status(403).json({ error: "Replacement credential is not owned by this account" });
    return;
  }
  if (result.kind === "phase6-downgrade") {
    res.status(409).json({
      error: "A Phase 6 credential replacement cannot downgrade to Phase 3",
    });
    return;
  }
  res.status(201).json(publicCredentialProjection(result.created));
}

async function listOwnedMarketplaceCredentials(
  req: Request,
  res: Response,
  subjectType: "provider" | "courier",
) {
  const authentication = await getAuthenticationContext(req);
  if (!authentication) {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }
  const account =
    subjectType === "provider"
      ? await findProviderAccount(authentication.userId)
      : await findDriverAccount(authentication.userId);
  if (!account) {
    res.status(404).json({ error: "Owned marketplace profile not found" });
    return;
  }
  const scope = await ownedCredentialScope(subjectType, account);
  const subjectId =
    subjectType === "provider"
      ? (account as typeof marketplaceProviderAccounts.$inferSelect).providerId
      : (account as typeof marketplaceDriverAccounts.$inferSelect).driverId;
  const rows = await db
    .select()
    .from(marketplaceCredentialRecords)
    .where(
      and(
        eq(marketplaceCredentialRecords.subjectType, subjectType),
        eq(marketplaceCredentialRecords.subjectId, subjectId),
        eq(marketplaceCredentialRecords.accountUserId, authentication.userId),
      ),
    )
    .orderBy(desc(marketplaceCredentialRecords.createdAt));
  res.json(
    rows
      .filter((row) => scope.services.has(row.service as MarketplaceService))
      .map(publicCredentialProjection),
  );
}

async function getOwnedPhase6Status(
  req: Request,
  res: Response,
  subjectType: "provider" | "courier",
) {
  const authentication = await getAuthenticationContext(req);
  if (!authentication) {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }
  const account =
    subjectType === "provider"
      ? await findProviderAccount(authentication.userId)
      : await findDriverAccount(authentication.userId);
  if (!account) {
    res.status(404).json({ error: "Owned marketplace profile not found" });
    return;
  }
  const scope = await ownedCredentialScope(subjectType, account);
  const subjectId =
    subjectType === "provider"
      ? (account as typeof marketplaceProviderAccounts.$inferSelect).providerId
      : (account as typeof marketplaceDriverAccounts.$inferSelect).driverId;
  if (
    req.query.service !== undefined &&
    (typeof req.query.service !== "string" ||
      !isMarketplaceService(req.query.service))
  ) {
    res.status(400).json({ error: "Unknown marketplace service" });
    return;
  }
  const requestedService =
    typeof req.query.service === "string" ? req.query.service : undefined;
  if (requestedService && !scope.services.has(requestedService)) {
    res.status(403).json({
      error: `This ${subjectType} profile is not enrolled for ${requestedService}`,
    });
    return;
  }
  if (
    req.query.jurisdiction !== undefined &&
    (typeof req.query.jurisdiction !== "string" ||
      !isAustralianJurisdictionCode(req.query.jurisdiction))
  ) {
    res.status(400).json({
      error: "jurisdiction must be an Australian state or territory code",
    });
    return;
  }
  const requestedJurisdiction =
    typeof req.query.jurisdiction === "string"
      ? req.query.jurisdiction.toUpperCase()
      : undefined;
  const rows = await db
    .select()
    .from(marketplaceCredentialRecords)
    .where(
      and(
        eq(marketplaceCredentialRecords.subjectType, subjectType),
        eq(marketplaceCredentialRecords.subjectId, subjectId),
        eq(marketplaceCredentialRecords.accountUserId, authentication.userId),
        ...(requestedService
          ? [eq(marketplaceCredentialRecords.service, requestedService)]
          : []),
      ),
    )
    .orderBy(desc(marketplaceCredentialRecords.createdAt));
  const services = requestedService
    ? [requestedService]
    : [...scope.services];
  const status = services.map((service) => {
    const serviceRows = rows.filter(
      (row) => row.service === service && row.lifecycle !== "superseded",
    );
    const phase6Rows = serviceRows.filter(
      (row) => row.frameworkVersion === "phase6",
    );
    const enrolled = phase6Rows.length > 0;
    const rowJurisdictions = new Set(
      phase6Rows
        .map((row) => row.jurisdiction?.trim().toUpperCase())
        .filter((jurisdiction): jurisdiction is string =>
          Boolean(jurisdiction && isAustralianJurisdictionCode(jurisdiction)),
        ),
    );
    const jurisdictionCode =
      requestedJurisdiction ??
      (rowJurisdictions.size === 1 ? [...rowJurisdictions][0] : undefined);
    const policyOptions = {
      jurisdictionCode,
      tradeCategory: scope.tradeCategory,
    };
    const policyRequirements = phase6RequirementsFor(
      service,
      subjectType,
      policyOptions,
    );
    const requirementStatuses = policyRequirements.map((requirement) => {
      const match = phase6Rows.find(
        (row) =>
          row.credentialType === requirement.id ||
          requirement.aliases?.includes(row.credentialType),
      );
      return {
        id: requirement.id,
        label: requirement.label,
        status: match ? effectiveCredentialLifecycle(match) : "missing",
        expiryDate: match?.expiryDate ?? null,
        reviewReminderDate: match?.reviewReminderDate ?? null,
      };
    });
    return {
      service,
      enrolled,
      eligible:
        !enrolled ||
        phase6RequirementsSatisfied(
          phase6Rows,
          subjectType,
          service,
          policyOptions,
        ),
      requirements: requirementStatuses,
    };
  });
  res.json({ subjectType, subjectId, services: status });
}

router.get(["/provider/credentials", "/provider/compliance/credentials"], async (req, res) =>
  listOwnedMarketplaceCredentials(req, res, "provider"),
);
router.post(["/provider/credentials", "/provider/compliance/credentials"], async (req, res) =>
  submitMarketplaceCredential(req, res, "provider"),
);
router.get(["/driver/credentials", "/driver/compliance/credentials"], async (req, res) =>
  listOwnedMarketplaceCredentials(req, res, "courier"),
);
router.post(["/driver/credentials", "/driver/compliance/credentials"], async (req, res) =>
  submitMarketplaceCredential(req, res, "courier"),
);
router.get(
  ["/provider/compliance/status", "/provider/credentials/status"],
  async (req, res) => getOwnedPhase6Status(req, res, "provider"),
);
router.get(
  ["/driver/compliance/status", "/driver/credentials/status"],
  async (req, res) => getOwnedPhase6Status(req, res, "courier"),
);

router.get(
  [
    "/admin/credentials",
    "/admin/marketplace-credentials",
    "/admin/compliance/credentials",
  ],
  async (req, res) => {
  if (!(await requireAdminIdentity(req, res))) return;
  const service =
    req.query.service === undefined
      ? undefined
      : typeof req.query.service === "string" && isMarketplaceService(req.query.service)
        ? req.query.service
        : null;
  const subjectType =
    req.query.subjectType === undefined
      ? undefined
      : req.query.subjectType === "provider" || req.query.subjectType === "courier"
        ? req.query.subjectType
        : null;
  if (service === null || subjectType === null) {
    res.status(400).json({ error: "Unknown credential service or subject type" });
    return;
  }
  const rows = await db
    .select()
    .from(marketplaceCredentialRecords)
    .where(
      and(
        ...(service ? [eq(marketplaceCredentialRecords.service, service)] : []),
        ...(subjectType
          ? [eq(marketplaceCredentialRecords.subjectType, subjectType)]
          : []),
      ),
    )
    .orderBy(desc(marketplaceCredentialRecords.createdAt));
  res.json(rows.map(adminCredentialProjection));
  },
);

router.get(
  ["/admin/credentials/:id", "/admin/compliance/credentials/:id"],
  async (req, res) => {
  if (!(await requireAdminIdentity(req, res))) return;
  const credentialId = String(req.params.id);
  const [row] = await db
    .select()
    .from(marketplaceCredentialRecords)
    .where(eq(marketplaceCredentialRecords.id, credentialId));
  if (!row) {
    res.status(404).json({ error: "Credential not found" });
    return;
  }
  const audit = await db
    .select()
    .from(marketplaceCredentialAuditEvents)
    .where(eq(marketplaceCredentialAuditEvents.credentialId, row.id))
    .orderBy(desc(marketplaceCredentialAuditEvents.occurredAt));
  res.json({ credential: adminCredentialProjection(row), audit });
  },
);

router.patch(
  [
    "/admin/credentials/:id/review",
    "/admin/compliance/credentials/:id/review",
  ],
  async (req, res) => {
  const identity = await requireAdminIdentity(req, res);
  if (!identity) return;
  const credentialId = String(req.params.id);
  const parsed = credentialReviewBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.flatten() });
    return;
  }
  const [existing] = await db
    .select()
    .from(marketplaceCredentialRecords)
    .where(eq(marketplaceCredentialRecords.id, credentialId));
  if (!existing) {
    res.status(404).json({ error: "Credential not found" });
    return;
  }
  if (existing.lifecycle === "superseded") {
    res.status(409).json({ error: "Superseded credential cannot be reviewed" });
    return;
  }
  if (
    parsed.data.lifecycle === "verified" &&
    existing.expiryDate < new Date().toISOString().slice(0, 10)
  ) {
    res.status(409).json({ error: "Expired evidence cannot be verified" });
    return;
  }
  const now = new Date();
  const [updated] = await db.transaction(async (tx) => {
    const [next] = await tx
      .update(marketplaceCredentialRecords)
      .set({
        lifecycle: parsed.data.lifecycle,
        decidedAt: now,
        decidedByUserId: identity.userId,
        privateReviewNotes: parsed.data.privateReviewNotes ?? null,
        updatedAt: now,
      })
      .where(eq(marketplaceCredentialRecords.id, existing.id))
      .returning();
    await tx.insert(marketplaceCredentialAuditEvents).values({
      id: `CRED-AUD-${randomUUID()}`,
      credentialId: existing.id,
      subjectType: existing.subjectType,
      subjectId: existing.subjectId,
      service: existing.service,
      eventType: "reviewed",
      fromLifecycle: existing.lifecycle,
      toLifecycle: parsed.data.lifecycle,
      actorUserId: identity.userId,
      snapshot: {
        ...credentialAuditSnapshot(existing),
        privateReviewNotes: parsed.data.privateReviewNotes ?? null,
      },
      occurredAt: now,
      retainedUntil: credentialRetentionDate(now),
    });
    return [next];
  });
  res.json(adminCredentialProjection(updated));
  },
);

router.post(
  [
    "/admin/credentials/process-expiry",
    "/admin/credentials/process",
    "/admin/compliance/credentials/process-expiry",
  ],
  async (req, res) => {
    const identity = await requireAdminIdentity(req, res);
    if (!identity) return;
    const requestedAt =
      process.env.NODE_ENV === "test" &&
      req.body &&
      typeof req.body.at === "string"
        ? new Date(req.body.at)
        : new Date();
    if (Number.isNaN(requestedAt.getTime())) {
      res.status(400).json({ error: "Invalid processing timestamp" });
      return;
    }
    res.json(
      await processMarketplaceCredentialExpiryAndReminders(
        identity.userId,
        requestedAt,
      ),
    );
  },
);

router.get("/bootstrap", async (_req, res) => {
  const approved = await getApprovedProviderCatalog();
  // Mark unconfigured preview stores so customer screens cannot offer Checkout.
  // Internal fixture lookup remains available for validation and old records.
  const demoIds = [...getRestaurants(), ...getPharmacies(), ...getMarketplaceProviders()].map(provider => provider.id);
  const demoAccounts = demoIds.length ? await db.select().from(marketplaceProviderAccounts)
    .where(inArray(marketplaceProviderAccounts.providerId, demoIds)) : [];
  const readyDemoIds = new Set(demoAccounts.filter(isMarketplacePayoutReady).map(account => account.providerId));
  res.json({
    services: bootstrap.services,
    restaurants: [...getRestaurants().map(provider => ({ ...provider, paymentSetupReady: readyDemoIds.has(provider.id) })), ...approved.restaurants.map(provider => ({ ...provider, paymentSetupReady: true }))],
    menu: [...getMenu(), ...approved.menu],
    pharmacies: [...getPharmacies().map(provider => ({ ...provider, paymentSetupReady: readyDemoIds.has(provider.id) })), ...approved.pharmacies.map(provider => ({ ...provider, paymentSetupReady: true }))],
    products: [...getPharmacyProducts(), ...approved.products],
    marketplaceProviders: [
      ...getMarketplaceProviders().map(provider => ({ ...provider, paymentSetupReady: readyDemoIds.has(provider.id) })),
      ...approved.marketplaceProviders.map(provider => ({ ...provider, paymentSetupReady: true })),
    ],
    marketplaceItems: [
      ...getMarketplaceItems(),
      ...approved.marketplaceItems,
    ],
    commission: await getCommission(),
    orderLimits: publicOrderPolicy,
  });
});

router.get("/provider/profile", async (req, res) => {
  const authentication = await getAuthenticationContext(req);
  if (!authentication) {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }
  const { account, lead } = await findProviderOwnershipContext(
    authentication.userId,
  );
  if (hasProviderAcquisitionConflict(lead, account?.providerId)) {
    res.status(409).json({ error: "This acquisition application is not linked to the existing provider profile" });
    return;
  }
  if (
    !account ||
    isProductionHistoricalProviderProfile(account.providerId)
  ) {
    res.json(null);
    return;
  }
  const profile = await findProviderProfile(account.providerId);
  res.json(profile ? toProviderProfileResponse(profile) : null);
});

router.post("/provider/profile", async (req, res) => {
  const authentication = await getAuthenticationContext(req);
  if (!authentication) {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }
  if (authentication.isAdmin) {
    res.status(403).json({ error: "This account cannot become a provider" });
    return;
  }
  if (await findProviderAccount(authentication.userId)) {
    res
      .status(409)
      .json({ error: "This account already owns a provider profile" });
    return;
  }
  if (await findBlockingDriverAccount(authentication)) {
    res.status(403).json({ error: "Courier accounts cannot own providers" });
    return;
  }
  const parsed = validateProviderProfileInput(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.flatten() });
    return;
  }
  const acquisitionLead = await findAcquisitionLead(authentication.userId);
  if (
    acquisitionLead &&
    (
      acquisitionLead.category === "rides" ||
      acquisitionLead.driverEligibilityApprovedAt ||
      acquisitionLead.category !== parsed.data.kind ||
      acquisitionLead.linkedDriverId
    )
  ) {
    res.status(409).json({ error: "This provider profile does not match the invited acquisition application" });
    return;
  }

  const providerId = `provider-${randomUUID()}`;
  const status =
    parsed.data.kind === "pharmacy" ? "pending_compliance" : "pending_review";
  try {
    await db.transaction(async (tx) => {
      await tx.execute(
        sql`select pg_advisory_xact_lock(hashtext(${`marketplace-account:${authentication.userId}`}))`,
      );
      const [driverAccount] = await tx
        .select()
        .from(marketplaceDriverAccounts)
        .where(eq(marketplaceDriverAccounts.clerkUserId, authentication.userId));
      if (driverAccount) {
        const [[driverProfile], [driverLead]] = await Promise.all([
          tx
            .select()
            .from(marketplaceDriverProfiles)
            .where(eq(marketplaceDriverProfiles.driverId, driverAccount.driverId)),
          tx
            .select({ id: marketplaceAcquisitionLeads.id })
            .from(marketplaceAcquisitionLeads)
            .where(
              or(
                eq(
                  marketplaceAcquisitionLeads.linkedClerkUserId,
                  authentication.userId,
                ),
                eq(
                  marketplaceAcquisitionLeads.linkedDriverId,
                  driverAccount.driverId,
                ),
              ),
            )
            .limit(1),
        ]);
        if (
          !isDormantHistoricalDriverLink(
            authentication,
            driverAccount,
            driverProfile,
            Boolean(driverLead),
          )
        ) {
          throw new Error("cross-role");
        }
      }
      const [providerAccount] = await tx
        .select()
        .from(marketplaceProviderAccounts)
        .where(eq(marketplaceProviderAccounts.clerkUserId, authentication.userId));
      if (providerAccount) throw new Error("existing");
      await tx.insert(marketplaceProviderProfiles).values({
        providerId,
        name: parsed.data.name,
        kind: parsed.data.kind,
        serviceArea: parsed.data.serviceArea,
        contactEmail: parsed.data.contactEmail,
        contactPhone: parsed.data.contactPhone,
        isOpen: parsed.data.isOpen,
        services: parsed.data.services,
        offerings: parsed.data.offerings,
        pharmacyComplianceAcknowledged:
          parsed.data.pharmacyComplianceAcknowledged === true,
        professionalCategory: parsed.data.professionalCategory,
        status,
      });
      await tx.insert(marketplaceProviderAccounts).values({
        clerkUserId: authentication.userId,
        providerId,
        status: "active",
      });
       await submitAcquisitionLead(
         tx, authentication.userId, parsed.data.kind, providerId,
         "linkedProviderId", parsed.data.name, parsed.data.contactEmail,
       );
    });
  } catch (error) {
    if (error instanceof Error && error.message === "cross-role") {
      res.status(403).json({ error: "Courier accounts cannot own providers" });
      return;
    }
    if (error instanceof Error && error.message === "existing") {
      res
        .status(409)
        .json({ error: "This account already owns a provider profile" });
      return;
    }
    if (error instanceof Error && error.message === "acquisition-conflict") {
      res.status(409).json({ error: "This provider profile could not be linked to the acquisition application" });
      return;
    }
    if (hasDatabaseErrorCode(error, "23505")) {
      res
        .status(409)
        .json({ error: "This account already owns a provider profile" });
      return;
    }
    throw error;
  }
  const profile = await findProviderProfile(providerId);
  if (!profile) {
    res.status(500).json({ error: "Provider profile could not be created" });
    return;
  }
  res.status(201).json(toProviderProfileResponse(profile));
  await trackConversionEvent({
    name: "ProviderRegistrationCompleted", identity: authentication.userId,
    userId: authentication.userId, subjectId: providerId, service: parsed.data.kind,
    origin: "onboarding", attribution: requestAttribution(req),
  });
});

router.patch("/provider/profile", async (req, res) => {
  const authentication = await getAuthenticationContext(req);
  if (!authentication) {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }
  const { account, lead } = await findProviderOwnershipContext(
    authentication.userId,
  );
  if (
    !account ||
    isProductionHistoricalProviderProfile(account.providerId)
  ) {
    res.status(404).json({ error: "Provider profile not found" });
    return;
  }
  if (hasProviderAcquisitionConflict(lead, account.providerId)) {
    res.status(409).json({ error: "This acquisition application cannot edit the existing provider profile" });
    return;
  }
  const existingProfile = await findProviderProfile(account.providerId);
  if (!existingProfile) {
    res.status(404).json({ error: "Provider profile is managed elsewhere" });
    return;
  }
  const parsed = validateProviderProfileInput(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.flatten() });
    return;
  }
  if (parsed.data.kind !== existingProfile.kind) {
    res.status(409).json({ error: "Provider category cannot be changed" });
    return;
  }
  const profile = await db.transaction(async (tx) => {
    const [updated] = await tx
    .update(marketplaceProviderProfiles)
    .set({
      name: parsed.data.name,
      serviceArea: parsed.data.serviceArea,
      contactEmail: parsed.data.contactEmail,
      contactPhone: parsed.data.contactPhone,
      isOpen: parsed.data.isOpen,
      services: parsed.data.services,
      offerings: parsed.data.offerings,
      pharmacyComplianceAcknowledged:
        parsed.data.pharmacyComplianceAcknowledged === true,
      professionalCategory: parsed.data.professionalCategory,
      status:
        parsed.data.kind === "pharmacy"
          ? "pending_compliance"
          : "pending_review",
      updatedAt: new Date(),
    })
    .where(eq(marketplaceProviderProfiles.providerId, account.providerId))
    .returning();
    if (!updated) throw new Error("profile-not-found");
    await submitAcquisitionLead(
      tx, authentication.userId, updated.kind, updated.providerId,
      "linkedProviderId", updated.name, updated.contactEmail,
    );
    return updated;
  });
  const providerProfileChanged =
    existingProfile.name !== profile.name ||
    existingProfile.serviceArea !== profile.serviceArea ||
    existingProfile.contactEmail !== profile.contactEmail ||
    existingProfile.contactPhone !== profile.contactPhone ||
    JSON.stringify(existingProfile.services) !== JSON.stringify(profile.services) ||
    JSON.stringify(existingProfile.offerings) !== JSON.stringify(profile.offerings) ||
    existingProfile.professionalCategory !== profile.professionalCategory ||
    existingProfile.pharmacyComplianceAcknowledged !==
      profile.pharmacyComplianceAcknowledged;
  if (providerProfileChanged) {
    await reopenCredentialsForServices(
      "provider",
      profile.providerId,
      [profile.kind],
      authentication.userId,
    );
  }
  res.json(toProviderProfileResponse(profile));
});

router.get("/admin/provider-profiles", async (req, res) => {
  if (!(await requireAdminIdentity(req, res))) return;
  const profiles = await db
    .select()
    .from(marketplaceProviderProfiles)
    .where(
      or(
        eq(marketplaceProviderProfiles.status, "pending_review"),
        eq(marketplaceProviderProfiles.status, "pending_compliance"),
      ),
    )
    .orderBy(desc(marketplaceProviderProfiles.createdAt));
  res.json(profiles.map(toProviderProfileResponse));
});

router.patch(
  "/admin/provider-profiles/:providerId/decision",
  async (req, res) => {
    const adminIdentity = await requireAdminIdentity(req, res);
    if (!adminIdentity) return;
    const parsed = ReviewProviderProfileBody.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.flatten() });
      return;
    }
    const existing = await findProviderProfile(req.params.providerId);
    if (!existing) {
      res.status(404).json({ error: "Provider profile not found" });
      return;
    }
    if (
      parsed.data.decision === "approve" &&
      isHistoricalProviderProfileId(existing.providerId)
    ) {
      res.status(409).json({
        error:
          "Historical provider profiles cannot be activated; use a real onboarding profile",
      });
      return;
    }
    const requiredChecks = requiredProviderChecks(existing.kind);
    const complianceError = validateComplianceReview(
      parsed.data.decision,
      parsed.data.checklist,
      parsed.data.evidenceReferences,
      requiredChecks,
    );
    if (complianceError) {
      res.status(409).json({ error: complianceError });
      return;
    }
    let updated;
    try {
      updated = await db.transaction(async (tx) => {
      const [owner] = await tx.select().from(marketplaceProviderAccounts)
        .where(eq(marketplaceProviderAccounts.providerId, req.params.providerId));
      const linkedLeads = await tx.select().from(marketplaceAcquisitionLeads)
        .where(eq(marketplaceAcquisitionLeads.linkedProviderId, req.params.providerId));
      const [lead] = linkedLeads;
      const conflicts = owner ? await tx.select({ id: marketplaceDriverAccounts.clerkUserId }).from(marketplaceDriverAccounts)
        .where(eq(marketplaceDriverAccounts.clerkUserId, owner.clerkUserId)) : [];
      const readiness = providerReviewState(existing, owner, linkedLeads, conflicts.length > 0, getActiveStripeMode());
      if (parsed.data.decision === 'approve' ? !readiness.approvalReady : !readiness.rejectionReady) {
        throw Object.assign(new Error('activation-not-ready'), { blockers: readiness.blockers });
      }
      const [profile] = await tx
        .update(marketplaceProviderProfiles)
        .set({
          status: parsed.data.decision === "approve" ? "active" : "rejected",
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(marketplaceProviderProfiles.providerId, req.params.providerId),
            or(
              eq(marketplaceProviderProfiles.status, "pending_review"),
              eq(marketplaceProviderProfiles.status, "pending_compliance"),
            ),
          ),
        )
        .returning();
      if (!profile) return undefined;
      const targetStage = parsed.data.decision === "approve" ? "approved" : "rejected";
      await tx.update(marketplaceAcquisitionLeads).set({ stage: targetStage, updatedAt: new Date() })
        .where(eq(marketplaceAcquisitionLeads.id, lead.id));
      await tx.insert(marketplaceAcquisitionLeadActivities).values({
        id: `ACQ-ACT-${randomUUID()}`, leadId: lead.id, activityType: "stage_changed",
        previousStage: "under_review", stage: targetStage, actorType: "admin",
        actorClerkUserId: adminIdentity.userId, details: {}, occurredAt: new Date(),
      });
      if (parsed.data.decision === "approve") {
        await tx.update(marketplaceAcquisitionLeads).set({ stage: "active", updatedAt: new Date() })
          .where(eq(marketplaceAcquisitionLeads.id, lead.id));
        await tx.insert(marketplaceAcquisitionLeadActivities).values({
          id: `ACQ-ACT-${randomUUID()}`, leadId: lead.id, activityType: "stage_changed",
          previousStage: "approved", stage: "active", actorType: "admin",
          actorClerkUserId: adminIdentity.userId, details: {}, occurredAt: new Date(),
        });
      }
      await tx.insert(marketplaceOnboardingReviews).values({
        subjectType: "provider",
        subjectId: profile.providerId,
        reviewerClerkUserId: adminIdentity.userId,
        decision: parsed.data.decision,
        reason: parsed.data.reason,
        serviceScopes: [profile.kind],
        checklist: parsed.data.checklist ?? [],
        evidenceReferences: parsed.data.evidenceReferences ?? [],
      });
      return profile;
      });
    } catch (error) {
      if (error instanceof Error && error.message === "activation-not-ready") {
        const blockers = (error as Error & { blockers: string[] }).blockers;
        res.status(409).json({ error: blockers[0] ?? 'This profile is not awaiting a review decision.', code: 'provider_activation_incomplete', blockers });
        return;
      }
      throw error;
    }
    if (!updated) {
      res.status(409).json({ error: "Provider profile has already been decided" });
      return;
    }
    res.json(toProviderProfileResponse(updated));
    if (parsed.data.decision === "approve") await captureFirstProviderApproval(updated);
  },
);

router.patch(
  "/admin/test-demo/provider-profiles/:providerId/approve",
  async (req, res) => {
    if (!isNonProductionTestMode()) {
      res.status(404).json({ error: "Not found" });
      return;
    }
    const adminIdentity = await requireAdminIdentity(req, res);
    if (!adminIdentity) return;
    const parsed = ApproveTestDemoProviderBody.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.flatten() });
      return;
    }
    const existing = await findProviderProfile(req.params.providerId);
    if (!existing) {
      res.status(404).json({ error: "Provider profile not found" });
      return;
    }
    if (!isAllowlistedTestDemoProvider(existing)) {
      res.status(409).json({
        error:
          "TEST/DEMO approval is restricted to the allowlisted Nabya Test Kitchen profile",
      });
      return;
    }

    let updated;
    try {
      updated = await db.transaction(async (tx) => {
        const [owner] = await tx
          .select()
          .from(marketplaceProviderAccounts)
          .where(
            eq(
              marketplaceProviderAccounts.providerId,
              req.params.providerId,
            ),
          );
        const [lead] = await tx
          .select()
          .from(marketplaceAcquisitionLeads)
          .where(
            eq(
              marketplaceAcquisitionLeads.linkedProviderId,
              req.params.providerId,
            ),
          );
        if (
          !owner ||
          !lead ||
          lead.linkedClerkUserId !== owner.clerkUserId
        ) {
          throw new Error("demo-ownership-not-ready");
        }
        const [profile] = await tx
          .update(marketplaceProviderProfiles)
          .set({ status: "active", updatedAt: new Date() })
          .where(
            and(
              eq(
                marketplaceProviderProfiles.providerId,
                req.params.providerId,
              ),
              eq(marketplaceProviderProfiles.status, "pending_review"),
            ),
          )
          .returning();
        if (!profile) return undefined;

        const now = new Date();
        await tx
          .update(marketplaceAcquisitionLeads)
          .set({ stage: "active", updatedAt: now })
          .where(eq(marketplaceAcquisitionLeads.id, lead.id));
        await tx.insert(marketplaceAcquisitionLeadActivities).values({
          id: `ACQ-ACT-${randomUUID()}`,
          leadId: lead.id,
          activityType: "stage_changed",
          previousStage: lead.stage,
          stage: "active",
          actorType: "admin",
          actorClerkUserId: adminIdentity.userId,
          details: {
            testDemoApproval: true,
            externalComplianceEvidenceClaimed: false,
          },
          occurredAt: now,
        });
        await tx.insert(marketplaceOnboardingReviews).values({
          subjectType: "provider",
          subjectId: profile.providerId,
          reviewerClerkUserId: adminIdentity.userId,
          decision: "approve",
          reason: `${TEST_DEMO_APPROVAL_PREFIX} ${parsed.data.reason}`,
          serviceScopes: [profile.kind],
          checklist: [TEST_DEMO_APPROVAL_CHECK],
          evidenceReferences: [],
        });
        return profile;
      });
    } catch (error) {
      if (
        error instanceof Error &&
        error.message === "demo-ownership-not-ready"
      ) {
        res.status(409).json({
          error:
            "TEST/DEMO profile ownership and linked application are incomplete",
        });
        return;
      }
      throw error;
    }
    if (!updated) {
      res
        .status(409)
        .json({ error: "TEST/DEMO provider profile has already been decided" });
      return;
    }
    res.json(toProviderProfileResponse(updated));
    await captureFirstProviderApproval(updated, "demo");
  },
);

router.get("/provider/account", async (req, res) => {
  const authentication = await getAuthenticationContext(req);
  if (!authentication) {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }
  const { account, lead } = await findProviderOwnershipContext(
    authentication.userId,
  );
  if (hasProviderAcquisitionConflict(lead, account?.providerId)) {
    res.status(409).json({ error: "This acquisition application is not linked to the existing provider account" });
    return;
  }
  res.json(
    await toProviderAccountState(
      account?.providerId,
      authentication.claimedRole,
    ),
  );
});

router.post("/provider/account", async (req, res) => {
  const authentication = await getAuthenticationContext(req);
  if (!authentication) {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }
  if (authentication.claimedRole !== "customer") {
    res.status(403).json({ error: "This account cannot become a provider" });
    return;
  }
  if (!canUseSeededProviderProfiles()) {
    res.status(403).json({
      error: "Seeded provider profiles are available only in development and tests",
    });
    return;
  }
  if (await findAcquisitionLead(authentication.userId)) {
    res.status(409).json({ error: "Acquisition applicants must complete their invited onboarding application" });
    return;
  }
  if (await findDriverAccount(authentication.userId)) {
    res.status(403).json({ error: "Courier accounts cannot own providers" });
    return;
  }
  const parsed = ClaimProviderAccountBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.flatten() });
    return;
  }
  if (
    !getProviderProfiles().some(
      (profile) => profile.id === parsed.data.providerId,
    )
  ) {
    res.status(400).json({ error: "Provider profile not found" });
    return;
  }
  const existing = await findProviderAccount(authentication.userId);
  if (existing) {
    if (
      existing.status === "active" &&
      existing.providerId === parsed.data.providerId
    ) {
      res.json(
        await toProviderAccountState(
          existing.providerId,
          authentication.claimedRole,
        ),
      );
      return;
    }
    res
      .status(409)
      .json({ error: "This account already owns a provider profile" });
    return;
  }
  try {
    const result = await db.transaction(async (tx) => {
      // Serializes the cross-table provider/courier ownership check without a
      // schema migration. Profile uniqueness remains enforced by the database.
      await tx.execute(
        sql`select pg_advisory_xact_lock(hashtext(${`marketplace-account:${authentication.userId}`}))`,
      );
      const [driverAccount] = await tx
        .select()
        .from(marketplaceDriverAccounts)
        .where(eq(marketplaceDriverAccounts.clerkUserId, authentication.userId));
      if (driverAccount) return "cross-role";
      const [providerAccount] = await tx
        .select()
        .from(marketplaceProviderAccounts)
        .where(eq(marketplaceProviderAccounts.clerkUserId, authentication.userId));
      if (providerAccount) return "existing";
      await tx.insert(marketplaceProviderAccounts).values({
        clerkUserId: authentication.userId,
        providerId: parsed.data.providerId,
        status: "active",
      });
      return "claimed";
    });
    if (result === "cross-role") {
      res.status(403).json({ error: "Courier accounts cannot own providers" });
      return;
    }
    if (result === "existing") {
      res.status(409).json({ error: "This account already owns a provider profile" });
      return;
    }
  } catch (error) {
    if (hasDatabaseErrorCode(error, "23505")) {
      res.status(409).json({ error: "Provider profile is already claimed" });
      return;
    }
    throw error;
  }
  res.json(
    await toProviderAccountState(
      parsed.data.providerId,
      authentication.claimedRole,
    ),
  );
});

router.get("/driver/account", async (req, res) => {
  const authentication = await getAuthenticationContext(req);
  if (!authentication) {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }
  const { account, lead } = await findDriverOwnershipContext(
    authentication.userId,
  );
  const profile = account ? await findDriverProfile(account.driverId) : undefined;
  if (
    hasDriverAcquisitionConflict(lead, account?.driverId) &&
    !isReadCompatibleHistoricalDriverAccount(account, profile)
  ) {
    res.status(409).json({ error: "This acquisition application is not linked to the existing courier account" });
    return;
  }
  res.json(await toDriverAccountState(account?.driverId));
});

router.get("/driver/profile", async (req, res) => {
  const authentication = await getAuthenticationContext(req);
  if (!authentication) {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }
  const { account, lead } = await findDriverOwnershipContext(
    authentication.userId,
  );
  const profile = account ? await findDriverProfile(account.driverId) : undefined;
  if (
    hasDriverAcquisitionConflict(lead, account?.driverId) &&
    !isReadCompatibleHistoricalDriverAccount(account, profile)
  ) {
    res.status(409).json({ error: "This acquisition application is not linked to the existing courier profile" });
    return;
  }
  if (
    !account ||
    isProductionHistoricalDriverProfile(account.driverId)
  ) {
    res.json(null);
    return;
  }
  res.json(profile ? toDriverProfileResponse(profile) : null);
});

router.post("/driver/profile", async (req, res) => {
  const authentication = await getAuthenticationContext(req);
  if (!authentication) {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }
  if (
    authentication.isAdmin ||
    authentication.claimedRole !== "customer" &&
    authentication.claimedRole !== "driver"
  ) {
    res.status(403).json({ error: "This account cannot become a courier or driver" });
    return;
  }
  if (await findProviderAccount(authentication.userId)) {
    res.status(403).json({ error: "Provider accounts cannot become couriers" });
    return;
  }
  const parsed = validateDriverProfileInput(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.flatten() });
    return;
  }
  if (await findDriverAccount(authentication.userId)) {
    res.status(409).json({ error: "This account already owns a courier profile" });
    return;
  }
  const acquisitionLead = await findAcquisitionLead(authentication.userId);
  if (
    !acquisitionLead?.driverEligibilityApprovedAt ||
    !canCreateAcquisitionProfile(acquisitionLead) ||
    acquisitionLead.linkedProviderId ||
    acquisitionLead.linkedDriverId
  ) {
    res.status(403).json({ error: "A verified, admin-approved driver application is required before courier registration" });
    return;
  }
  const acquisitionCategory = resolveDriverAcquisitionCategory(
    acquisitionLead?.category,
    parsed.data.services,
  );
  if (!acquisitionCategory) {
    res.status(409).json({
      error:
        "A multi-service delivery profile must retain its existing acquisition category or begin with one intended service.",
    });
    return;
  }
  if (acquisitionLead?.linkedProviderId) {
    res.status(409).json({ error: "This acquisition application is linked to a provider profile" });
    return;
  }

  const driverId = `driver-${randomUUID()}`;
  try {
    await db.transaction(async (tx) => {
      await tx.execute(
        sql`select pg_advisory_xact_lock(hashtext(${`marketplace-account:${authentication.userId}`}))`,
      );
      const [providerAccount] = await tx
        .select()
        .from(marketplaceProviderAccounts)
        .where(eq(marketplaceProviderAccounts.clerkUserId, authentication.userId));
      if (providerAccount) throw new Error("cross-role");
      const [driverAccount] = await tx
        .select()
        .from(marketplaceDriverAccounts)
        .where(eq(marketplaceDriverAccounts.clerkUserId, authentication.userId));
      if (driverAccount) throw new Error("existing");
      // Serialize with admin approval/revocation and recheck before creating ownership.
      const [eligibleLead] = await tx.select().from(marketplaceAcquisitionLeads)
        .where(eq(marketplaceAcquisitionLeads.linkedClerkUserId, authentication.userId))
        .for("update");
      if (
        !eligibleLead?.driverEligibilityApprovedAt ||
        !canCreateAcquisitionProfile(eligibleLead) ||
        eligibleLead.linkedProviderId ||
        eligibleLead.linkedDriverId
      ) throw new Error("driver-eligibility");
      await tx.insert(marketplaceDriverProfiles).values({
        driverId,
        name: parsed.data.name,
        serviceArea: parsed.data.serviceArea,
        contactEmail: parsed.data.contactEmail,
        contactPhone: parsed.data.contactPhone,
        vehicle: parsed.data.vehicle,
        registration: parsed.data.registration,
        services: parsed.data.services,
        available: parsed.data.available,
        transportRequirementsAcknowledged:
          parsed.data.transportRequirementsAcknowledged,
        status: "pending_review",
      });
      await tx.insert(marketplaceDriverAccounts).values({
        clerkUserId: authentication.userId,
        driverId,
        status: "active",
      });
       await submitAcquisitionLead(
         tx, authentication.userId, acquisitionCategory, driverId,
         "linkedDriverId", parsed.data.name, parsed.data.contactEmail,
       );
    });
  } catch (error) {
    if (error instanceof Error && error.message === "driver-eligibility") {
      res.status(403).json({ error: "A verified, admin-approved driver application is required before courier registration" });
      return;
    }
    if (error instanceof Error && error.message === "cross-role") {
      res.status(403).json({ error: "Provider accounts cannot become couriers" });
      return;
    }
    if (error instanceof Error && error.message === "existing") {
      res.status(409).json({ error: "This account already owns a courier profile" });
      return;
    }
    if (error instanceof Error && error.message === "acquisition-conflict") {
      res.status(409).json({ error: "This courier profile could not be linked to the acquisition application" });
      return;
    }
    if (hasDatabaseErrorCode(error, "23505")) {
      res.status(409).json({ error: "This account already owns a courier profile" });
      return;
    }
    throw error;
  }
  const profile = await findDriverProfile(driverId);
  if (!profile) {
    res.status(500).json({ error: "Courier profile could not be created" });
    return;
  }
  res.status(201).json(toDriverProfileResponse(profile));
  // Read the committed intended category, not the shared page/table name.
  try {
    const lead = await findAcquisitionLead(authentication.userId);
    const name = lead ? registrationEvent(lead.category, profile.services) : null;
    if (name) await trackConversionEvent({
      name, identity: authentication.userId, userId: authentication.userId,
      subjectId: driverId, service: lead!.category as typeof MARKETPLACE_SERVICES[number],
      origin: "onboarding", attribution: requestAttribution(req),
    });
  } catch { conversionDebug("CourierRegistrationCompleted", "tracking_unavailable"); }
});

router.patch("/driver/profile", async (req, res) => {
  const authentication = await getAuthenticationContext(req);
  if (!authentication) {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }
  const { account, lead } = await findDriverOwnershipContext(
    authentication.userId,
  );
  if (
    !account ||
    isProductionHistoricalDriverProfile(account.driverId)
  ) {
    res.status(404).json({ error: "Courier profile not found" });
    return;
  }
  if (hasDriverAcquisitionConflict(lead, account.driverId)) {
    res.status(409).json({ error: "This acquisition application cannot edit the existing courier profile" });
    return;
  }
  const existingProfile = await findDriverProfile(account.driverId);
  if (!existingProfile) {
    res.status(404).json({ error: "Courier profile is managed elsewhere" });
    return;
  }
  const parsed = validateDriverProfileInput(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.flatten() });
    return;
  }
  const acquisitionCategory = resolveDriverAcquisitionCategory(
    lead?.category,
    parsed.data.services,
  );
  if (!acquisitionCategory) {
    res.status(409).json({
      error:
        "A multi-service delivery profile must retain its existing acquisition category or begin with one intended service.",
    });
    return;
  }
  const profile = await db.transaction(async (tx) => {
    const [updated] = await tx
    .update(marketplaceDriverProfiles)
    .set({
      name: parsed.data.name,
      serviceArea: parsed.data.serviceArea,
      contactEmail: parsed.data.contactEmail,
      contactPhone: parsed.data.contactPhone,
      vehicle: parsed.data.vehicle,
      registration: parsed.data.registration,
      services: parsed.data.services,
      available: parsed.data.available,
      transportRequirementsAcknowledged:
        parsed.data.transportRequirementsAcknowledged,
      status: "pending_review",
      updatedAt: new Date(),
    })
    .where(eq(marketplaceDriverProfiles.driverId, account.driverId))
    .returning();
    if (!updated) throw new Error("profile-not-found");
    await submitAcquisitionLead(
      tx, authentication.userId, acquisitionCategory, updated.driverId,
      "linkedDriverId", updated.name, updated.contactEmail,
    );
    return updated;
  });
  const driverProfileChanged =
    existingProfile.vehicle !== profile.vehicle ||
    existingProfile.registration !== profile.registration ||
    existingProfile.serviceArea !== profile.serviceArea ||
    JSON.stringify(existingProfile.services) !== JSON.stringify(profile.services);
  if (driverProfileChanged) {
    await reopenCredentialsForServices(
      "courier",
      profile.driverId,
      [...new Set([...existingProfile.services, ...profile.services])],
      authentication.userId,
    );
  }
  res.json(toDriverProfileResponse(profile));
});

router.patch("/driver/availability", async (req, res) => {
  const authentication = await getAuthenticationContext(req);
  if (!authentication) {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }
  const parsed = UpdateDriverAvailabilityBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.flatten() });
    return;
  }
  const account = await findDriverAccount(authentication.userId);
  if (!account) {
    res.status(404).json({ error: "Approved courier profile not found" });
    return;
  }
  const [profile] = await db
    .update(marketplaceDriverProfiles)
    .set({
      available: parsed.data.available,
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(marketplaceDriverProfiles.driverId, account.driverId),
        eq(marketplaceDriverProfiles.status, "active"),
      ),
    )
    .returning();
  if (!profile) {
    res.status(404).json({ error: "Approved courier profile not found" });
    return;
  }
  res.json(toDriverProfileResponse(profile));
});

router.get("/driver/compliance", async (req, res): Promise<void> => {
  const authentication = await getAuthenticationContext(req);
  if (!authentication) {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }
  const account = await findDriverAccount(authentication.userId);
  if (!account) {
    res.status(404).json({ error: "Courier profile not found" });
    return;
  }
  res.json(await getWorkerComplianceBundle(account.driverId));
});

router.put("/driver/compliance/profile", async (req, res): Promise<void> => {
  const authentication = await getAuthenticationContext(req);
  if (!authentication) {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }
  const account = await findDriverAccount(authentication.userId);
  if (!account) {
    res.status(404).json({ error: "Courier profile not found" });
    return;
  }
  const parsed = UpdateWorkerComplianceProfileBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.flatten() });
    return;
  }
  const now = new Date();
  const [profile] = await db
    .insert(marketplaceWorkerComplianceProfiles)
    .values({
      driverId: account.driverId,
      vehicleClass: parsed.data.vehicleClass,
      carryingCapacityTonnes:
        parsed.data.carryingCapacityTonnes === null ||
        parsed.data.carryingCapacityTonnes === undefined
          ? null
          : String(parsed.data.carryingCapacityTonnes),
      vehicleClassVerificationStatus: "pending_review",
      retainedUntil: complianceRetentionDate(now),
    })
    .onConflictDoUpdate({
      target: marketplaceWorkerComplianceProfiles.driverId,
      set: {
        vehicleClass: parsed.data.vehicleClass,
        carryingCapacityTonnes:
          parsed.data.carryingCapacityTonnes === null ||
          parsed.data.carryingCapacityTonnes === undefined
            ? null
            : String(parsed.data.carryingCapacityTonnes),
        vehicleClassVerificationStatus: "pending_review",
        updatedAt: now,
      },
    })
    .returning();
  res.json(toComplianceProfile(profile));
});

router.get("/driver/compliance/insurance", async (req, res): Promise<void> => {
  const authentication = await getAuthenticationContext(req);
  if (!authentication) {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }
  const account = await findDriverAccount(authentication.userId);
  if (!account) {
    res.status(404).json({ error: "Courier profile not found" });
    return;
  }
  res.json(await getWorkerInsuranceBundle(account.driverId));
});

router.post("/driver/compliance/insurance/upload-url", async (req, res): Promise<void> => {
  const authentication = await getAuthenticationContext(req);
  if (!authentication) {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }
  const account = await findDriverAccount(authentication.userId);
  if (!account) {
    res.status(404).json({ error: "Courier profile not found" });
    return;
  }
  const parsed = RequestWorkerInsuranceUploadUrlBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.flatten() });
    return;
  }
  try {
    res.json({
      ...(await requestPrivateInsuranceUpload(authentication.userId)),
      documentName: parsed.data.documentName.trim(),
      documentContentType: parsed.data.documentContentType.trim(),
      documentSizeBytes: parsed.data.documentSizeBytes,
    });
  } catch (error) {
    req.log.error(error, "Could not issue private insurance upload URL");
    res.status(503).json({ error: "Private document uploads are unavailable" });
  }
});

router.post("/driver/compliance/insurance", async (req, res): Promise<void> => {
  const authentication = await getAuthenticationContext(req);
  if (!authentication) {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }
  const account = await findDriverAccount(authentication.userId);
  const parsed = SubmitWorkerInsuranceEvidenceBody.safeParse(req.body);
  if (!account) {
    res.status(404).json({ error: "Courier profile not found" });
    return;
  }
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.flatten() });
    return;
  }
  if (parsed.data.documentSizeBytes === undefined) {
    res.status(400).json({ error: "Document size is required for uploaded evidence" });
    return;
  }
  try {
    const document = await validatePrivateInsuranceObject(
      authentication.userId,
      parsed.data.documentReference,
      {
        contentType: parsed.data.documentContentType,
        sizeBytes: parsed.data.documentSizeBytes,
      },
    );
    if (!document.ok) {
      res.status(400).json({ error: document.error });
      return;
    }
  } catch (error) {
    req.log.error(error, "Could not validate private insurance document");
    res.status(503).json({ error: "Private document validation is unavailable" });
    return;
  }
  const coverageStartDate = parsed.data.coverageStartDate
    .toISOString()
    .slice(0, 10);
  const coverageExpiryDate = parsed.data.coverageExpiryDate
    .toISOString()
    .slice(0, 10);
  if (coverageStartDate > coverageExpiryDate) {
    res.status(400).json({
      error: "Coverage expiry date must not precede coverage start date",
    });
    return;
  }
  const now = new Date();
  const expiry = new Date(`${coverageExpiryDate}T00:00:00.000Z`);
  const reminder30 = new Date(expiry.getTime() - 30 * 24 * 60 * 60 * 1000);
  const reminder7 = new Date(expiry.getTime() - 7 * 24 * 60 * 60 * 1000);
  const evidence = await db.transaction(async (tx) => {
    let replacement:
      | typeof marketplaceWorkerInsuranceEvidence.$inferSelect
      | undefined;
    if (parsed.data.replacesEvidenceId) {
      const [ownedReplacement] = await tx
        .select()
        .from(marketplaceWorkerInsuranceEvidence)
        .where(
          and(
            eq(
              marketplaceWorkerInsuranceEvidence.id,
              parsed.data.replacesEvidenceId,
            ),
            eq(marketplaceWorkerInsuranceEvidence.driverId, account.driverId),
          ),
        );
      if (!ownedReplacement || ownedReplacement.status === "superseded") {
        return null;
      }
      replacement = ownedReplacement;
    }
    const evidenceValues = {
        id: `INS-${randomUUID()}`,
        driverId: account.driverId,
        coverageType: "personal_accident",
        providerName: parsed.data.providerName,
        policyReference: parsed.data.policyReference,
        coverageStartDate,
        coverageExpiryDate,
        documentReference: parsed.data.documentReference,
        documentName: parsed.data.documentName,
        documentContentType: parsed.data.documentContentType,
        documentSizeBytes: parsed.data.documentSizeBytes ?? null,
        documentChecksum: parsed.data.documentChecksum ?? null,
        status: "submitted",
        submittedByUserId: authentication.userId,
        submittedAt: now,
        supersedesEvidenceId: replacement?.id ?? null,
        expiryReminder30DueAt: reminder30,
        expiryReminder7DueAt: reminder7,
        retainedUntil: complianceRetentionDate(now),
      } satisfies typeof marketplaceWorkerInsuranceEvidence.$inferInsert;
    const [created] = await tx
      .insert(marketplaceWorkerInsuranceEvidence)
      .values(evidenceValues)
      .returning();
    await tx.insert(marketplaceWorkerInsuranceAuditEvents).values({
      id: `INSAUD-${randomUUID()}`,
      evidenceId: created.id,
      driverId: account.driverId,
      eventType: "submitted",
      fromStatus: null,
      toStatus: "submitted",
      actorUserId: authentication.userId,
      notes: replacement ? "Replacement evidence submitted" : "Evidence submitted",
      snapshot: insuranceSnapshot(created),
      occurredAt: now,
      retainedUntil: complianceRetentionDate(now),
    });
    if (replacement) {
      await tx
        .update(marketplaceWorkerInsuranceEvidence)
        .set({ status: "superseded", supersededAt: now, updatedAt: now })
        .where(eq(marketplaceWorkerInsuranceEvidence.id, replacement.id));
      await tx.insert(marketplaceWorkerInsuranceAuditEvents).values({
        id: `INSAUD-${randomUUID()}`,
        evidenceId: replacement.id,
        driverId: account.driverId,
        eventType: "superseded",
        fromStatus: replacement.status,
        toStatus: "superseded",
        actorUserId: authentication.userId,
        notes: `Replaced by ${created.id}`,
        snapshot: insuranceSnapshot(replacement),
        occurredAt: now,
        retainedUntil: complianceRetentionDate(now),
      });
    }
    return created;
  });
  if (!evidence) {
    res.status(404).json({ error: "Replacement evidence not found" });
    return;
  }
  res.status(201).json(toInsuranceEvidence(evidence));
});

async function createWorkerAuthoredRecord(
  req: Request,
  res: Response,
  recordType: "feedback" | "dispute",
  input: { title: string; message: string; relatedId?: string },
) {
  const authentication = await getAuthenticationContext(req);
  if (!authentication) {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }
  const account = await findDriverAccount(authentication.userId);
  if (!account) {
    res.status(404).json({ error: "Courier profile not found" });
    return;
  }
  const now = new Date();
  const [record] = await db
    .insert(marketplaceWorkerComplianceRecords)
    .values({
      id: `CMP-${randomUUID()}`,
      driverId: account.driverId,
      recordType,
      status: "open",
      title: input.title,
      details: {
        message: input.message,
        ...(input.relatedId ? { relatedId: input.relatedId } : {}),
      },
      source: "worker",
      createdByUserId: authentication.userId,
      retainedUntil: complianceRetentionDate(now),
    })
    .returning();
  res.status(201).json(toComplianceRecord(record));
}

router.post("/driver/compliance/feedback", async (req, res): Promise<void> => {
  const parsed = CreateWorkerFeedbackBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.flatten() });
    return;
  }
  await createWorkerAuthoredRecord(req, res, "feedback", {
    title: parsed.data.title,
    message: parsed.data.message,
    relatedId: parsed.data.consultationRecordId,
  });
});

router.post("/driver/compliance/disputes", async (req, res): Promise<void> => {
  const parsed = CreateWorkerComplianceDisputeBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.flatten() });
    return;
  }
  await createWorkerAuthoredRecord(req, res, "dispute", {
    title: parsed.data.title,
    message: parsed.data.message,
    relatedId: parsed.data.relatedOrderId,
  });
});

router.post(
  "/driver/compliance/notices/:recordId/acknowledge",
  async (req, res): Promise<void> => {
    const authentication = await getAuthenticationContext(req);
    if (!authentication) {
      res.status(401).json({ error: "Unauthorized" });
      return;
    }
    const account = await findDriverAccount(authentication.userId);
    const params = AcknowledgeWorkerComplianceNoticeParams.safeParse(req.params);
    if (!account || !params.success) {
      res.status(404).json({ error: "Notice not found" });
      return;
    }
    const [record] = await db
      .update(marketplaceWorkerComplianceRecords)
      .set({ acknowledgedAt: new Date(), updatedAt: new Date() })
      .where(
        and(
          eq(marketplaceWorkerComplianceRecords.id, params.data.recordId),
          eq(marketplaceWorkerComplianceRecords.driverId, account.driverId),
          or(
            eq(
              marketplaceWorkerComplianceRecords.recordType,
              "information_statement",
            ),
            eq(
              marketplaceWorkerComplianceRecords.recordType,
              "significant_change",
            ),
            eq(marketplaceWorkerComplianceRecords.recordType, "consultation"),
          ),
        ),
      )
      .returning();
    if (!record) {
      res.status(404).json({ error: "Notice not found" });
      return;
    }
    res.json(toComplianceRecord(record));
  },
);

router.get(
  "/admin/driver-compliance/:driverId",
  async (req, res): Promise<void> => {
    const identity = await requireAdminIdentity(req, res);
    if (!identity) return;
    const params = GetAdminWorkerComplianceParams.safeParse(req.params);
    if (!params.success) {
      res.status(404).json({ error: "Worker not found" });
      return;
    }
    const profile = await findDriverProfile(params.data.driverId);
    if (!profile) {
      res.status(404).json({ error: "Worker not found" });
      return;
    }
    res.json(await getWorkerComplianceBundle(params.data.driverId));
  },
);

router.get(
  "/admin/driver-compliance/:driverId/insurance",
  async (req, res): Promise<void> => {
    if (!(await requireAdminIdentity(req, res))) return;
    const params = GetAdminWorkerInsuranceParams.safeParse(req.params);
    if (!params.success || !(await findDriverProfile(params.data.driverId))) {
      res.status(404).json({ error: "Worker not found" });
      return;
    }
    res.json(await getWorkerInsuranceBundle(params.data.driverId));
  },
);

router.post(
  "/admin/driver-compliance/:driverId/insurance/:evidenceId/reviews",
  async (req, res): Promise<void> => {
    const identity = await requireAdminIdentity(req, res);
    if (!identity) return;
    const params = ReviewAdminWorkerInsuranceEvidenceParams.safeParse(req.params);
    const parsed = ReviewAdminWorkerInsuranceEvidenceBody.safeParse(req.body);
    if (!params.success || !parsed.success) {
      res.status(400).json({ error: "Invalid insurance review" });
      return;
    }
    const reviewed = await db.transaction(async (tx) => {
      const [existing] = await tx
        .select()
        .from(marketplaceWorkerInsuranceEvidence)
        .where(
          and(
            eq(marketplaceWorkerInsuranceEvidence.id, params.data.evidenceId),
            eq(marketplaceWorkerInsuranceEvidence.driverId, params.data.driverId),
          ),
        );
      if (!existing) return { kind: "missing" as const };
      if (existing.status === "superseded") {
        return { kind: "superseded" as const };
      }
      const now = new Date();
      const isVerified = parsed.data.status === "verified";
      const [updated] = await tx
        .update(marketplaceWorkerInsuranceEvidence)
        .set({
          status: parsed.data.status,
          verifiedAt: isVerified ? now : null,
          verifiedByUserId: isVerified ? identity.userId : null,
          verificationNotes: parsed.data.notes,
          rejectionReason:
            parsed.data.status === "rejected"
              ? parsed.data.rejectionReason ?? parsed.data.notes
              : null,
          updatedAt: now,
        })
        .where(eq(marketplaceWorkerInsuranceEvidence.id, existing.id))
        .returning();
      await tx.insert(marketplaceWorkerInsuranceAuditEvents).values({
        id: `INSAUD-${randomUUID()}`,
        evidenceId: existing.id,
        driverId: existing.driverId,
        eventType: "reviewed",
        fromStatus: existing.status,
        toStatus: parsed.data.status,
        actorUserId: identity.userId,
        notes: parsed.data.notes,
        snapshot: insuranceSnapshot(existing),
        occurredAt: now,
        retainedUntil: complianceRetentionDate(now),
      });
      return { kind: "updated" as const, evidence: updated };
    });
    if (reviewed.kind === "missing") {
      res.status(404).json({ error: "Evidence not found" });
      return;
    }
    if (reviewed.kind === "superseded") {
      res.status(409).json({ error: "Superseded evidence cannot be reviewed" });
      return;
    }
    res.json(toInsuranceEvidence(reviewed.evidence));
  },
);

router.post(
  "/admin/driver-compliance/:driverId/insurance/:evidenceId/reminders",
  async (req, res): Promise<void> => {
    const identity = await requireAdminIdentity(req, res);
    if (!identity) return;
    const params = RecordAdminWorkerInsuranceReminderParams.safeParse(req.params);
    const parsed = RecordAdminWorkerInsuranceReminderBody.safeParse(req.body);
    if (!params.success || !parsed.success) {
      res.status(400).json({ error: "Invalid insurance reminder" });
      return;
    }
    const now = new Date();
    const [existing] = await db
      .select()
      .from(marketplaceWorkerInsuranceEvidence)
      .where(
        and(
          eq(marketplaceWorkerInsuranceEvidence.id, params.data.evidenceId),
          eq(marketplaceWorkerInsuranceEvidence.driverId, params.data.driverId),
        ),
      );
    if (!existing) {
      res.status(404).json({ error: "Evidence not found" });
      return;
    }
    const [updated] = await db
      .update(marketplaceWorkerInsuranceEvidence)
      .set({
        ...(parsed.data.reminderType === "expiry_30_day"
          ? { expiryReminder30SentAt: now }
          : { expiryReminder7SentAt: now }),
        updatedAt: now,
      })
      .where(eq(marketplaceWorkerInsuranceEvidence.id, existing.id))
      .returning();
    await db.insert(marketplaceWorkerInsuranceAuditEvents).values({
      id: `INSAUD-${randomUUID()}`,
      evidenceId: existing.id,
      driverId: existing.driverId,
      eventType: "reminder_sent",
      fromStatus: existing.status,
      toStatus: existing.status,
      actorUserId: identity.userId,
      notes: parsed.data.notes,
      snapshot: {
        ...insuranceSnapshot(existing),
        reminderType: parsed.data.reminderType,
      },
      occurredAt: now,
      retainedUntil: complianceRetentionDate(now),
    });
    res.json(toInsuranceEvidence(updated));
  },
);

router.get("/admin/worker-coverage-scope", async (req, res): Promise<void> => {
  if (!(await requireAdminIdentity(req, res))) return;
  res.json(WORKER_COVERAGE_SCOPE);
});

router.post(
  "/admin/driver-compliance/:driverId/records",
  async (req, res): Promise<void> => {
    const identity = await requireAdminIdentity(req, res);
    if (!identity) return;
    const params = CreateAdminWorkerComplianceRecordParams.safeParse(req.params);
    const parsed = CreateAdminWorkerComplianceRecordBody.safeParse(req.body);
    if (!params.success || !parsed.success) {
      res.status(400).json({ error: "Invalid compliance record" });
      return;
    }
    const profile = await findDriverProfile(params.data.driverId);
    if (!profile) {
      res.status(404).json({ error: "Worker not found" });
      return;
    }
    const now = new Date();
    const [record] = await db
      .insert(marketplaceWorkerComplianceRecords)
      .values({
        id: `CMP-${randomUUID()}`,
        driverId: params.data.driverId,
        recordType: parsed.data.recordType,
        status: parsed.data.status,
        title: parsed.data.title,
        details: parsed.data.details,
        source: "admin",
        createdByUserId: identity.userId,
        deliveredByEmailAt: parsed.data.deliveredByEmail ? now : null,
        deliveredInAppAt: parsed.data.deliveredInApp ? now : null,
        retainedUntil: complianceRetentionDate(now),
      })
      .returning();
    res.status(201).json(toComplianceRecord(record));
  },
);

router.get("/admin/driver-profiles", async (req, res) => {
  if (!(await requireAdminIdentity(req, res))) return;
  const profiles = await db
    .select()
    .from(marketplaceDriverProfiles)
    .where(eq(marketplaceDriverProfiles.status, "pending_review"))
    .orderBy(desc(marketplaceDriverProfiles.createdAt));
  const reviews = await Promise.all(
    profiles.map(async (profile) => {
      const [[owner], [lead]] = await Promise.all([
        db
          .select()
          .from(marketplaceDriverAccounts)
          .where(eq(marketplaceDriverAccounts.driverId, profile.driverId)),
        db
          .select()
          .from(marketplaceAcquisitionLeads)
          .where(eq(marketplaceAcquisitionLeads.linkedDriverId, profile.driverId)),
      ]);
      const approvalBlockers: Array<
        | "ownership_missing"
        | "ownership_suspended"
        | "acquisition_link_missing"
        | "acquisition_owner_mismatch"
        | "acquisition_category_service_mismatch"
        | "acquisition_stage_not_under_review"
        | "payout_not_ready"
      > = [];
      if (!owner) approvalBlockers.push("ownership_missing");
      if (owner?.status !== undefined && owner.status !== "active") {
        approvalBlockers.push("ownership_suspended");
      }
      if (!lead) approvalBlockers.push("acquisition_link_missing");
      if (
        owner &&
        lead &&
        lead.linkedClerkUserId !== owner.clerkUserId
      ) {
        approvalBlockers.push("acquisition_owner_mismatch");
      }
      if (lead && !driverCategoryMatchesServices(lead.category, profile.services)) {
        approvalBlockers.push("acquisition_category_service_mismatch");
      }
      if (lead && lead.stage !== "under_review") {
        approvalBlockers.push("acquisition_stage_not_under_review");
      }
      if (owner && !isMarketplacePayoutReady(owner)) {
        approvalBlockers.push("payout_not_ready");
      }
      const rejectionReady = !approvalBlockers.some(
        (blocker) =>
          blocker !== "payout_not_ready" &&
          blocker !== "acquisition_category_service_mismatch",
      );
      return {
        ...toDriverProfileResponse(profile),
        approvalReady: approvalBlockers.length === 0,
        rejectionReady,
        sandboxTestApprovalEligible: isEligibleSandboxTestDriver(profile),
        approvalBlockers,
      };
    }),
  );
  res.json(reviews);
});

router.patch(
  "/admin/test-demo/driver-profiles/:driverId/approve",
  async (req, res) => {
    if (!isNonProductionTestMode()) {
      res.status(404).json({ error: "Not found" });
      return;
    }
    const adminIdentity = await requireAdminIdentity(req, res);
    if (!adminIdentity) return;
    const parsed = ApproveSandboxTestDriverBody.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.flatten() });
      return;
    }
    const existing = await findDriverProfile(req.params.driverId);
    if (!existing) {
      res.status(404).json({ error: "Courier profile not found" });
      return;
    }
    if (
      !isEligibleSandboxTestDriver(existing) ||
      isHistoricalDriverProfileId(existing.driverId)
    ) {
      res.status(409).json({
        error:
          "TEST/SANDBOX approval is restricted to an eligible NABYA Test Courier profile",
      });
      return;
    }
    if (existing.status !== "pending_review") {
      res.status(409).json({
        error: "TEST/SANDBOX courier profile has already been decided",
      });
      return;
    }

    let updated;
    try {
      updated = await db.transaction(async (tx) => {
        const [owner] = await tx
          .select()
          .from(marketplaceDriverAccounts)
          .where(eq(marketplaceDriverAccounts.driverId, req.params.driverId));
        const [lead] = await tx
          .select()
          .from(marketplaceAcquisitionLeads)
          .where(eq(marketplaceAcquisitionLeads.linkedDriverId, req.params.driverId));
        if (
          !owner ||
          owner.status !== "active" ||
          !lead ||
          lead.linkedClerkUserId !== owner.clerkUserId ||
          lead.stage !== "under_review" ||
          !driverCategoryMatchesServices(lead.category, existing.services) ||
          !isMarketplacePayoutReady(owner)
        ) {
          throw new Error("sandbox-driver-activation-not-ready");
        }
        const [profile] = await tx
          .update(marketplaceDriverProfiles)
          .set({ status: "active", updatedAt: new Date() })
          .where(
            and(
              eq(marketplaceDriverProfiles.driverId, req.params.driverId),
              eq(marketplaceDriverProfiles.status, "pending_review"),
            ),
          )
          .returning();
        if (!profile) return undefined;

        const now = new Date();
        await tx
          .update(marketplaceAcquisitionLeads)
          .set({ stage: "active", updatedAt: now })
          .where(eq(marketplaceAcquisitionLeads.id, lead.id));
        await tx.insert(marketplaceAcquisitionLeadActivities).values({
          id: `ACQ-ACT-${randomUUID()}`,
          leadId: lead.id,
          activityType: "stage_changed",
          previousStage: "under_review",
          stage: "active",
          actorType: "admin",
          actorClerkUserId: adminIdentity.userId,
          details: {
            sandboxTestApproval: true,
            externalComplianceEvidenceClaimed: false,
            realWorldComplianceApproval: false,
          },
          occurredAt: now,
        });
        await tx.insert(marketplaceOnboardingReviews).values({
          subjectType: "courier",
          subjectId: profile.driverId,
          reviewerClerkUserId: adminIdentity.userId,
          decision: "approve",
          reason: SANDBOX_TEST_DRIVER_APPROVAL_REASON,
          serviceScopes: profile.services,
          checklist: [SANDBOX_TEST_DRIVER_APPROVAL_CHECK],
          evidenceReferences: [],
        });
        return profile;
      });
    } catch (error) {
      if (
        error instanceof Error &&
        error.message === "sandbox-driver-activation-not-ready"
      ) {
        res.status(409).json({
          error:
            "TEST/SANDBOX ownership, acquisition, category, review stage, or Stripe TEST payout readiness is incomplete",
        });
        return;
      }
      throw error;
    }
    if (!updated) {
      res.status(409).json({
        error: "TEST/SANDBOX courier profile has already been decided",
      });
      return;
    }
    res.json(toDriverProfileResponse(updated));
  },
);

router.patch(
  "/admin/driver-profiles/:driverId/decision",
  async (req, res) => {
    const adminIdentity = await requireAdminIdentity(req, res);
    if (!adminIdentity) return;
    const parsed = ReviewDriverProfileBody.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.flatten() });
      return;
    }
    const existing = await findDriverProfile(req.params.driverId);
    if (!existing) {
      res.status(404).json({ error: "Courier profile not found" });
      return;
    }
    if (
      parsed.data.decision === "approve" &&
      isHistoricalDriverProfileId(existing.driverId)
    ) {
      res.status(409).json({
        error:
          "Historical courier profiles cannot be activated; use a real onboarding profile",
      });
      return;
    }
    const requiredChecks = requiredCourierChecks(existing.services);
    const complianceError = validateComplianceReview(
      parsed.data.decision,
      parsed.data.checklist,
      parsed.data.evidenceReferences,
      requiredChecks,
    );
    if (complianceError) {
      res.status(409).json({ error: complianceError });
      return;
    }
    let updated;
    try {
      updated = await db.transaction(async (tx) => {
      const [owner] = await tx.select().from(marketplaceDriverAccounts)
        .where(eq(marketplaceDriverAccounts.driverId, req.params.driverId));
      const [lead] = await tx.select().from(marketplaceAcquisitionLeads)
        .where(eq(marketplaceAcquisitionLeads.linkedDriverId, req.params.driverId));
      if (!owner || !lead || lead.linkedClerkUserId !== owner.clerkUserId ||
        lead.stage !== "under_review" ||
        parsed.data.decision === "approve" &&
          !driverCategoryMatchesServices(lead.category, existing.services) ||
        parsed.data.decision === "approve" && !isMarketplacePayoutReady(owner)) {
        throw new Error("activation-not-ready");
      }
      const [profile] = await tx
        .update(marketplaceDriverProfiles)
        .set({
          status: parsed.data.decision === "approve" ? "active" : "rejected",
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(marketplaceDriverProfiles.driverId, req.params.driverId),
            eq(marketplaceDriverProfiles.status, "pending_review"),
          ),
        )
        .returning();
      if (!profile) return undefined;
      const targetStage = parsed.data.decision === "approve" ? "approved" : "rejected";
      await tx.update(marketplaceAcquisitionLeads).set({ stage: targetStage, updatedAt: new Date() })
        .where(eq(marketplaceAcquisitionLeads.id, lead.id));
      await tx.insert(marketplaceAcquisitionLeadActivities).values({
        id: `ACQ-ACT-${randomUUID()}`, leadId: lead.id, activityType: "stage_changed",
        previousStage: "under_review", stage: targetStage, actorType: "admin",
        actorClerkUserId: adminIdentity.userId, details: {}, occurredAt: new Date(),
      });
      if (parsed.data.decision === "approve") {
        await tx.update(marketplaceAcquisitionLeads).set({ stage: "active", updatedAt: new Date() })
          .where(eq(marketplaceAcquisitionLeads.id, lead.id));
        await tx.insert(marketplaceAcquisitionLeadActivities).values({
          id: `ACQ-ACT-${randomUUID()}`, leadId: lead.id, activityType: "stage_changed",
          previousStage: "approved", stage: "active", actorType: "admin",
          actorClerkUserId: adminIdentity.userId, details: {}, occurredAt: new Date(),
        });
      }
      await tx.insert(marketplaceOnboardingReviews).values({
        subjectType: "courier",
        subjectId: profile.driverId,
        reviewerClerkUserId: adminIdentity.userId,
        decision: parsed.data.decision,
        reason: parsed.data.reason,
        serviceScopes: profile.services,
        checklist: parsed.data.checklist ?? [],
        evidenceReferences: parsed.data.evidenceReferences ?? [],
      });
      return profile;
      });
    } catch (error) {
      if (error instanceof Error && error.message === "activation-not-ready") {
        res.status(409).json({ error: "Profile ownership, review stage, or payout readiness is incomplete" });
        return;
      }
      throw error;
    }
    if (!updated) {
      res.status(409).json({ error: "Courier profile has already been decided" });
      return;
    }
    res.json(toDriverProfileResponse(updated));
  },
);

router.post("/driver/account", async (req, res) => {
  const authentication = await getAuthenticationContext(req);
  if (!authentication) {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }
  if (authentication.claimedRole === "admin") {
    res.status(403).json({ error: "This account cannot become a courier" });
    return;
  }
  if (!isNonProductionTestMode()) {
    res.status(403).json({
      error: "Seeded courier profiles are available only in development and tests",
    });
    return;
  }
  if (await findAcquisitionLead(authentication.userId)) {
    res.status(409).json({ error: "Acquisition applicants must complete their invited onboarding application" });
    return;
  }
  if (await findProviderAccount(authentication.userId)) {
    res.status(403).json({ error: "Provider accounts cannot become couriers" });
    return;
  }
  const parsed = ClaimDriverAccountBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.flatten() });
    return;
  }
  if (!getSeededDrivers().some((driver) => driver.id === parsed.data.driverId)) {
    res.status(400).json({ error: "Courier profile not found" });
    return;
  }
  const existing = await findDriverAccount(authentication.userId);
  if (existing) {
    if (
      existing.status === "active" &&
      existing.driverId === parsed.data.driverId
    ) {
      res.json(await toDriverAccountState(existing.driverId));
      return;
    }
    res
      .status(409)
      .json({ error: "This account already owns a courier profile" });
    return;
  }
  try {
    const result = await db.transaction(async (tx) => {
      await tx.execute(
        sql`select pg_advisory_xact_lock(hashtext(${`marketplace-account:${authentication.userId}`}))`,
      );
      const [providerAccount] = await tx
        .select()
        .from(marketplaceProviderAccounts)
        .where(eq(marketplaceProviderAccounts.clerkUserId, authentication.userId));
      if (providerAccount) return "cross-role";
      const [driverAccount] = await tx
        .select()
        .from(marketplaceDriverAccounts)
        .where(eq(marketplaceDriverAccounts.clerkUserId, authentication.userId));
      if (driverAccount) return "existing";
      if (!(await ensureSeededDriverProfile(tx, parsed.data.driverId))) {
        return "profile-missing";
      }
      await tx.insert(marketplaceDriverAccounts).values({
        clerkUserId: authentication.userId,
        driverId: parsed.data.driverId,
        status: "active",
      });
      return "claimed";
    });
    if (result === "cross-role") {
      res.status(403).json({ error: "Provider accounts cannot become couriers" });
      return;
    }
    if (result === "existing") {
      res.status(409).json({ error: "This account already owns a courier profile" });
      return;
    }
    if (result === "profile-missing") {
      res.status(400).json({ error: "Courier profile not found" });
      return;
    }
  } catch (error) {
    if (hasDatabaseErrorCode(error, "23505")) {
      res.status(409).json({ error: "Courier profile is already claimed" });
      return;
    }
    throw error;
  }
  res.json(await toDriverAccountState(parsed.data.driverId));
});

router.get("/orders", async (req, res) => {
  const identity = await requireMarketplaceIdentity(req, res);
  if (!identity) return;
  const kind = typeof req.query.kind === "string" ? req.query.kind : undefined;
  const providerId =
    typeof req.query.providerId === "string" ? req.query.providerId : undefined;
  const status =
    typeof req.query.status === "string" ? req.query.status : undefined;
  const scope =
    req.query.scope === "customer" ||
    req.query.scope === "provider" ||
    req.query.scope === "driver"
      ? req.query.scope
      : undefined;
  if (req.query.scope !== undefined && !scope) {
    res.status(400).json({ error: "Invalid order scope" });
    return;
  }
  if (scope === "customer" && !identity.hasCustomerAccess) {
    res.status(403).json({ error: "Customer order access is not available" });
    return;
  }
  if (scope === "provider" && !identity.providerId) {
    res.status(403).json({ error: "Provider account is not configured" });
    return;
  }
  if (scope === "driver" && !identity.driverId) {
    res.status(403).json({ error: "Courier account is not configured" });
    return;
  }
  const filters = [
    kind ? eq(marketplaceOrders.kind, kind) : undefined,
    scope === "customer"
      ? and(
          eq(marketplaceOrders.customerId, identity.userId),
          providerId
            ? eq(marketplaceOrders.providerId, providerId)
            : undefined,
        )
      : identity.role === "admin"
        ? providerId
          ? eq(marketplaceOrders.providerId, providerId)
          : undefined
        : identity.role === "provider" || scope === "provider"
          ? identity.providerId
            ? eq(marketplaceOrders.providerId, identity.providerId)
            : undefined
          : identity.role === "driver" || scope === "driver"
            ? identity.driverId
              ? or(
                  eq(marketplaceOrders.driverId, identity.driverId),
                  and(
                    isNull(marketplaceOrders.driverId),
                    or(
                      sql`${marketplaceOrders.driver}->>'id' = ${identity.driverId}`,
                      isNull(marketplaceOrders.driver),
                    ),
                  ),
                )
              : undefined
            : and(
                eq(marketplaceOrders.customerId, identity.userId),
                providerId
                  ? eq(marketplaceOrders.providerId, providerId)
                  : undefined,
              ),
  ].filter(Boolean);
  if (identity.role === "provider" && !identity.providerId) {
    res.status(403).json({ error: "Provider identity is not configured" });
    return;
  }
  if (identity.role === "driver" && !identity.driverId) {
    res.status(403).json({ error: "Courier identity is not configured" });
    return;
  }
  const rows = await db
    .select()
    .from(marketplaceOrders)
    .where(filters.length ? and(...filters) : undefined)
    .orderBy(desc(marketplaceOrders.createdAt));
  const audience: MarketplaceAudience = scope ?? identity.role;
  const operationalDriver =
    audience === "driver" ? await getAvailableDriver(identity.driverId) : undefined;
  const scopedRows =
    audience === "driver"
      ? (
          await Promise.all(
            rows.map(async (row) => {
              const assignedDriverId = getAssignedDriverId(row);
              return assignedDriverId === identity.driverId ||
                (await isCourierClaimableOrder(row, operationalDriver))
                ? row
                : null;
            }),
          )
        ).filter((row): row is (typeof rows)[number] => Boolean(row))
      : rows;
  const locationRows = await getTransactionLocations(
    "order",
    scopedRows.map((row) => row.id),
  );
  const locationsByResource = new Map<string, typeof locationRows>();
  for (const location of locationRows) {
    const current = locationsByResource.get(location.resourceId) ?? [];
    current.push(location);
    locationsByResource.set(location.resourceId, current);
  }
  const visibleRows = scopedRows
    .filter(isProductionVisibleOrder)
    .filter((row) => audience === "customer" || audience === "admin" ||
      (Boolean(row.paymentId) && row.paymentStatus === "paid" && row.status !== "cancelled"));
  const orders = visibleRows.map((row) =>
    toOrder(row, audience, locationsByResource.get(row.id) ?? []),
  );
  res.json(
    status
      ? orders.filter((order) => order.status === normalizeOrderStatus(status))
      : orders,
  );
});

router.post("/orders", async (req, res) => {
  const identity = await requireMarketplaceIdentity(req, res);
  if (!identity) return;
  if (!identity.hasCustomerAccess) {
    res.status(403).json({ error: "Only customer accounts can place orders" });
    return;
  }
  const parsed = CreateOrderBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.flatten() });
    return;
  }
  if (await rejectIfServiceNotReady(parsed.data.kind, res)) return;
  const quantityError = newOrderLimitError(parsed.data.kind, parsed.data.items);
  if (quantityError) { res.status(400).json(quantityError); return; }
  if (parsed.data.kind === "parcel") {
    const error = parcelInputError(parsed.data);
    if (error) { res.status(400).json({ error }); return; }
  }
  if (
    !parsed.data.items.length ||
    !isNonNegativeMoney(parsed.data.deliveryFee) ||
    parsed.data.items.some(
      (item) =>
        !Number.isInteger(item.quantity) ||
        item.quantity <= 0 ||
        !isNonNegativeMoney(item.price),
    )
  ) {
    res.status(400).json({ error: "Order items and monetary values are invalid" });
    return;
  }
  let transactionLocations = deriveOrderLocations(parsed.data);
  try {
    validateSuppliedTransactionLocations(transactionLocations);
  } catch (error) {
    res.status(400).json({
      error:
        error instanceof Error ? error.message : "Invalid transaction location",
    });
    return;
  }
  const provider = await getCatalogProvider(
    parsed.data.kind,
    parsed.data.providerId,
  );
  if (!provider) {
    res.status(400).json({ error: "Provider does not match the requested service" });
    return;
  }
  if (parsed.data.kind === "laundry") {
    try {
      if (process.env.NODE_ENV === "production" || process.env.NABYA_PILOT_COVERAGE_ENFORCED === "true") {
        const supplied = transactionLocations as Array<{locationType: string; address: string}>;
        const normalize = (address: string) => address.trim().toLowerCase().replace(/\s+/g, " ");
        if (normalize(supplied.find(p => p.locationType === "customer_pickup")?.address ?? "") !==
            normalize(parsed.data.pickupAddress ?? parsed.data.address) ||
            normalize(supplied.find(p => p.locationType === "provider_return")?.address ?? "") !==
            normalize(parsed.data.deliveryAddress ?? parsed.data.address)) throw new Error("Pickup and return address fields must agree");
      }
      transactionLocations = await validateLaundryPilotLocations(provider.id, transactionLocations) as typeof transactionLocations;
      if (process.env.NODE_ENV === "production" || process.env.NABYA_PILOT_COVERAGE_ENFORCED === "true") {
        const verified = transactionLocations as Array<{locationType: string; address: string}>;
        parsed.data.address = parsed.data.pickupAddress = verified.find(p => p.locationType === "customer_pickup")!.address;
        parsed.data.deliveryAddress = verified.find(p => p.locationType === "provider_return")!.address;
      }
    } catch (error) {
      res.status(409).json({ error: error instanceof Error ? error.message : "Pilot address verification unavailable" });
      return;
    }
  }
  if (
    await isSubjectServiceRestricted(
      "provider",
      provider.id,
      parsed.data.kind,
    )
  ) {
    res.status(409).json({
      error: "This provider is currently unavailable for the selected service",
    });
    return;
  }
  const items = await Promise.all(parsed.data.items.map(async (item) => {
    const catalogItem = await getCatalogItem(
      parsed.data.kind,
      provider.id,
      item.id,
    );
    return catalogItem && { ...catalogItem, quantity: item.quantity };
  }));
  if (items.some((item) => !item)) {
    res.status(400).json({ error: "Order item does not match the selected provider" });
    return;
  }
  if (
    parsed.data.kind === "pharmacy" &&
    items.some((item) => item?.otc !== true)
  ) {
    res.status(400).json({
      error: "Only eligible OTC and non-prescription products can use pharmacy checkout",
    });
    return;
  }
  if (parsed.data.kind === "trades") {
    const tradeProvider =
      provider.kind === "trades" &&
      provider.categories?.includes(parsed.data.tradeCategory ?? "");
    const categoryMatchesItems = (items as Array<{ category?: string }>)
      .every((item) => item.category === parsed.data.tradeCategory);
    if (!parsed.data.tradeCategory || !tradeProvider || !categoryMatchesItems) {
      res.status(400).json({
        error: "Trade category does not match the selected provider and service",
      });
      return;
    }
  } else if (parsed.data.tradeCategory) {
    res.status(400).json({ error: "Trade category is only valid for trade requests" });
    return;
  }
  if (parsed.data.kind === "parcel" && items.some(item => item && parcelOfferingSize(item) !== parsed.data.parcelSize)) {
    res.status(400).json({ error: "Parcel size does not match the selected catalogue offering" }); return;
  }
  const catalogItems = items as Array<{ id: string; name: string; price: number; quantity: number }>;
  const commissionRate = await getCommission();
  const pricingSnapshot = createPricingSnapshot(commissionRate);
  const settlementPolicy =
    parsed.data.kind === "parcel" ? PARCEL_COMPLETION_SETTLEMENT_POLICY :
    parsed.data.kind !== "trades"
      ? PLATFORM_COURIER_SETTLEMENT_POLICY
      : null;
  const accounting = calculateOrderAccounting(
    catalogItems.reduce(
      (sum, item) => sum + Math.round(item.price * 100) * item.quantity,
      0,
    ),
    Math.round(provider.deliveryFee * 100),
    commissionRate,
    parsed.data.kind !== "trades",
    settlementPolicy,
  );
  const valueError = newOrderLimitError(parsed.data.kind, catalogItems, accounting.serviceTotalCents);
  if (valueError) { res.status(valueError.code === "trade_booking_fee_required" ? 409 : 400).json(valueError); return; }
  const [row] = await db
    .insert(marketplaceOrders)
    .values({
      id: `NBY-${randomUUID().slice(0, 8).toUpperCase()}`,
      kind: parsed.data.kind,
      customerId: identity.userId,
      providerId: provider.id,
      providerName: provider.name,
      items: {
        items: catalogItems,
        metadata: {
          pickupAddress: parsed.data.pickupAddress,
          deliveryAddress: parsed.data.deliveryAddress,
          description: parsed.data.description,
          parcelSize: parsed.data.parcelSize,
          tradeCategory: parsed.data.tradeCategory,
          courierCommissionCents: accounting.courierCommissionCents,
          courierCommissionLabel: accounting.courierCommissionLabel,
        },
      },
      address: parsed.data.deliveryAddress ?? parsed.data.address,
      subtotal: String(accounting.subtotalCents / 100),
      deliveryFee: String(accounting.deliveryFeeCents / 100),
      total: String(accounting.serviceTotalCents / 100),
      commission: String(accounting.commissionCents / 100),
      providerEarnings: String(accounting.providerEarningsCents / 100),
      driverEarnings: String(accounting.courierEarningsCents / 100),
      deliverySettlementPolicy: settlementPolicy,
      pricingSnapshot,
      status: "awaiting_payment",
      paymentStatus: "not_started",
    })
    .returning();
  await persistTransactionLocations("order", row.id, transactionLocations);
  const savedLocations = await getTransactionLocations("order", [row.id]);
  res.status(201).json(toOrder(row, "customer", savedLocations));
});

router.get("/orders/:id/receipt", async (req, res) => {
  const identity = await requireMarketplaceIdentity(req, res);
  if (!identity) return;
  if (!identity.hasCustomerAccess) {
    res.status(403).json({ error: "Customer receipt access is not available" });
    return;
  }
  const [order] = await db
    .select()
    .from(marketplaceOrders)
    .where(
      and(
        eq(marketplaceOrders.id, req.params.id),
        eq(marketplaceOrders.customerId, identity.userId),
      ),
    );
  if (!order || !isProductionVisibleOrder(order)) {
    res.status(404).json({ error: "Order receipt not found" });
    return;
  }
  const payment = await findReceiptPayment(
    "order",
    order.id,
    order.paymentId,
    order.customerId,
  );
  if (!payment) {
    res.status(409).json({
      error:
        "A customer receipt requires a linked successful payment attempt",
    });
    return;
  }
  res.json(await toOrderReceipt(order, payment));
});

router.patch("/orders/:id/status", async (req, res) => {
  const identity = await requireMarketplaceIdentity(req, res);
  if (!identity) return;
  const parsed = UpdateOrderStatusBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.flatten() });
    return;
  }
  const status = normalizeOrderStatus(parsed.data.status);
  const allowedStatuses = new Set([
    "pending",
    "accepted",
    "review",
    "rejected",
    "preparing",
    "ready",
    "pickup_ready",
    "picked_up",
    "at_provider",
    "in_transit",
    "return_picked_up",
    "returning",
    "delivered",
    "completed",
    "cancelled",
  ]);
  if (!allowedStatuses.has(status)) {
    res.status(400).json({ error: "Invalid order status" });
    return;
  }
  const [existing] = await db
    .select()
    .from(marketplaceOrders)
    .where(eq(marketplaceOrders.id, req.params.id));
  if (!existing || !canManageOrder(identity, existing)) {
    res.status(404).json({ error: "Order not found" });
    return;
  }
  if (status === "cancelled") {
    if (identity.role !== "customer" || existing.customerId !== identity.userId) {
      res.status(403).json({ error: "Only the customer can cancel an unpaid draft" }); return;
    }
    try {
      const row = await cancelUnpaidDraft("order", existing.id, identity.userId);
      await stopLiveTracking("order", row.id, "cancelled");
      res.json(toOrder(row as typeof marketplaceOrders.$inferSelect, identity.role));
    } catch (error) {
      if (error instanceof StripeConnectError) res.status(error.statusCode).json({ error: error.message, code: error.code });
      else { logger.error({ err: error }, "Draft cancellation failed"); res.status(503).json({ error: "Cancellation could not be confirmed. Refresh and request admin review if it remains unresolved." }); }
    }
    return;
  }
  if (status !== "cancelled" && (!existing.paymentId || existing.paymentStatus !== "paid")) {
    res.status(409).json({ error: "A verified paid order is required before fulfilment" });
    return;
  }
  if (
    identity.role === "provider" &&
    identity.providerId &&
    (await isSubjectServiceRestricted(
      "provider",
      identity.providerId,
      existing.kind,
    ))
  ) {
    res.status(403).json({ error: "This service is currently restricted" });
    return;
  }
  if (
    identity.role === "driver" &&
    identity.driverId &&
    (await isSubjectServiceRestricted(
      "driver",
      identity.driverId,
      existing.kind,
    ))
  ) {
    res.status(403).json({ error: "This service is currently restricted" });
    return;
  }
  const current = normalizeOrderStatus(existing.status);
  const transitions: Record<string, string[]> =
    existing.kind === "laundry"
      ? {
          awaiting_payment: ["cancelled"],
          pending: ["accepted", "review", "rejected", "cancelled"],
          review: ["accepted", "rejected", "cancelled"],
          accepted: ["pickup_ready"],
          pickup_ready: ["picked_up"],
          picked_up: ["at_provider"],
          at_provider: ["preparing"],
          preparing: ["ready"],
          ready: ["return_picked_up"],
          return_picked_up: ["returning"],
          returning: ["delivered"],
          delivered: ["completed"],
        }
      : existing.kind === "parcel"
        ? {
            awaiting_payment: ["cancelled"],
            pending: ["picked_up", "cancelled"],
            picked_up: ["in_transit"],
            in_transit: ["delivered"],
            delivered: ["completed"],
          }
        : {
          awaiting_payment: ["cancelled"],
    pending: ["accepted", "review", "rejected", "cancelled"],
    review: ["accepted", "rejected", "cancelled"],
    accepted: existing.kind === "trades" ? ["in_transit"] : ["preparing"],
    preparing: ["ready"],
    ready: ["picked_up"],
    picked_up: ["in_transit", "delivered"],
    in_transit: existing.kind === "trades" ? ["completed"] : ["delivered"],
    delivered: ["completed"],
          };
  if (!transitions[current]?.includes(status)) {
    res.status(409).json({ error: "Invalid order lifecycle transition" });
    return;
  }
  if (
    existing.paymentId &&
    status !== "cancelled" &&
    existing.paymentStatus !== "paid"
  ) {
    res.status(409).json({ error: "Payment must succeed before this order progresses" });
    return;
  }
  const providerStatuses = [
    "accepted",
    "review",
    "rejected",
    "preparing",
    "ready",
    "pickup_ready",
  ];
  const driverStatuses = [
    "picked_up",
    "at_provider",
    "in_transit",
    "return_picked_up",
    "returning",
    "delivered",
  ];
  const providerCompletesTrade =
    identity.role === "provider" &&
    existing.kind === "trades" &&
    ["in_transit", "completed"].includes(status);
  const permitted =
    identity.role === "admin" ||
    (identity.role === "provider" && providerStatuses.includes(status)) ||
    providerCompletesTrade ||
    (identity.role === "driver" && driverStatuses.includes(status)) ||
    (identity.role === "customer" && status === "cancelled");
  if (!permitted) {
    res.status(403).json({ error: "This role cannot make that order transition" });
    return;
  }
  // The confirmation window opens in the same transaction as the status change,
  // so a completed job can never exist without its payout hold.
  const row = await db.transaction(async (tx) => {
    const [updated] = await tx
      .update(marketplaceOrders)
      .set({ status })
      .where(
        and(
          eq(marketplaceOrders.id, req.params.id),
          eq(marketplaceOrders.status, existing.status),
          status === "cancelled"
            ? isNull(marketplaceOrders.paymentId)
            : and(
                eq(marketplaceOrders.paymentId, existing.paymentId!),
                eq(marketplaceOrders.paymentStatus, "paid"),
              ),
        ),
      )
      .returning();
    if (updated && status === "rejected" && updated.paymentId) {
      await raiseReviewFlag(tx, { id: updated.paymentId, resourceType: "order", resourceId: updated.id }, "provider_rejected_paid_order");
    }
    if (updated && isCompletionStatus("order", status)) {
      await recordProviderCompletion(tx, {
        resourceType: "order",
        resourceId: updated.id,
        serviceType: updated.kind,
        customerId: updated.customerId,
      });
    }
    return updated;
  });
  if (!row) {
    res.status(409).json({ error: "Order status changed before this update" });
    return;
  }
  await recordDeliveryLifecycle(row.id, status);
  if (status === "completed" || status === "delivered") {
    await stopLiveTracking("order", row.id, "completed");
  } else if (status === "cancelled") {
    await stopLiveTracking("order", row.id, "cancelled");
  }
  res.json(toOrder(row, identity.role));
  if (
    process.env.NODE_ENV === "development" &&
    status === "delivered" &&
    (row.deliverySettlementPolicy === PLATFORM_COURIER_SETTLEMENT_POLICY || row.deliverySettlementPolicy === PARCEL_COMPLETION_SETTLEMENT_POLICY)
  ) {
    // Delivery is already committed. Do not make a courier's completion
    // response depend on Stripe availability; the periodic worker retries.
    void processOrderCourierSettlement(row.id).catch((error) => {
      logger.error({ err: error, orderId: row.id }, "Courier settlement deferred");
    });
  }
});

router.get("/rides", async (req, res) => {
  const identity = await requireMarketplaceIdentity(req, res);
  if (!identity) return;
  const scope =
    req.query.scope === "customer" || req.query.scope === "driver"
      ? req.query.scope
      : undefined;
  if (req.query.scope !== undefined && !scope) {
    res.status(400).json({ error: "Invalid ride scope" });
    return;
  }
  if (scope === "customer" && !identity.hasCustomerAccess) {
    res.status(403).json({ error: "Customer ride access is not available" });
    return;
  }
  if (scope === "driver" && !identity.driverId) {
    res.status(403).json({ error: "Courier account is not configured" });
    return;
  }
  const audience: MarketplaceAudience =
    scope ??
    (identity.role === "admin"
      ? "admin"
      : identity.hasCustomerAccess
        ? "customer"
        : identity.role);
  const driverScope = audience === "driver";
  const operationalDriver = driverScope
    ? await getAvailableDriver(identity.driverId)
    : undefined;
  const rows = await db
    .select()
    .from(marketplaceRides)
    .where(
      driverScope
        ? identity.driverId
          ? isRideCapableAvailableDriver(operationalDriver)
            ? or(
                  eq(marketplaceRides.driverId, identity.driverId),
                  and(
                    isNull(marketplaceRides.driverId),
                    or(
                      sql`${marketplaceRides.driver}->>'id' = ${identity.driverId}`,
                      isNull(marketplaceRides.driver),
                    ),
                  ),
                )
              : or(
                  eq(marketplaceRides.driverId, identity.driverId),
                  and(
                    isNull(marketplaceRides.driverId),
                    sql`${marketplaceRides.driver}->>'id' = ${identity.driverId}`,
                  ),
                )
          : sql`false`
        : audience !== "admin"
          ? eq(marketplaceRides.customerId, identity.userId)
          : undefined,
    )
    .orderBy(desc(marketplaceRides.createdAt));
  const locationRows = await getTransactionLocations(
    "ride",
    rows.map((row) => row.id),
  );
  const locationsByResource = new Map<string, typeof locationRows>();
  for (const location of locationRows) {
    const current = locationsByResource.get(location.resourceId) ?? [];
    current.push(location);
    locationsByResource.set(location.resourceId, current);
  }
  res.json(
    rows
      .filter(isProductionVisibleRide)
      .filter((row) => audience === "customer" || audience === "admin" ||
        (Boolean(row.paymentId) && row.paymentStatus === "paid" && row.status !== "cancelled"))
      .map((row) => toRide(row, audience, locationsByResource.get(row.id) ?? [])),
  );
});

router.post("/rides", async (req, res) => {
  const identity = await requireMarketplaceIdentity(req, res);
  if (!identity) return;
  if (!identity.hasCustomerAccess) {
    res.status(403).json({ error: "Only customer accounts can request rides" });
    return;
  }
  const parsed = CreateRideBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.flatten() });
    return;
  }
  if (await rejectIfServiceNotReady("rides", res)) return;
  const rideTier = parsed.data.rideTier ?? "standard";
  const rideLocations = [
    parsed.data.pickupLocation
      ? { ...parsed.data.pickupLocation, locationType: "passenger_pickup" }
      : null,
    parsed.data.destinationLocation
      ? { ...parsed.data.destinationLocation, locationType: "ride_destination" }
      : null,
  ].filter(Boolean);
  try {
    validateSuppliedTransactionLocations(rideLocations);
  } catch (error) {
    res.status(400).json({
      error:
        error instanceof Error ? error.message : "Invalid ride location",
    });
    return;
  }
  const pickupPoint = parsed.data.pickupLocation;
  const destinationPoint = parsed.data.destinationLocation;
  const allowLegacyTestRoute =
    process.env.NODE_ENV === "test" &&
    pickupPoint?.latitude == null &&
    destinationPoint?.latitude == null &&
    Number.isFinite(parsed.data.distance) &&
    parsed.data.distance > 0;
  if (
    !allowLegacyTestRoute &&
    pickupPoint?.latitude == null ||
    (!allowLegacyTestRoute && pickupPoint?.longitude == null) ||
    (!allowLegacyTestRoute && destinationPoint?.latitude == null) ||
    (!allowLegacyTestRoute && destinationPoint?.longitude == null)
  ) {
    res.status(400).json({
      error: "Mapped Australian pickup and destination locations are required",
    });
    return;
  }
  let distanceKilometres: number;
  let durationMinutes: number;
  let durationLabel: string;
  if (allowLegacyTestRoute) {
    distanceKilometres = parsed.data.distance;
    durationMinutes = Math.max(1, Number.parseInt(parsed.data.duration, 10) || 1);
    durationLabel = parsed.data.duration;
  } else {
    let authoritativeRoute: Awaited<ReturnType<typeof calculateRoute>>;
    try {
      authoritativeRoute = await calculateRoute(
        assertAustralianCoordinate(
          pickupPoint!.latitude!,
          pickupPoint!.longitude!,
        ),
        assertAustralianCoordinate(
          destinationPoint!.latitude!,
          destinationPoint!.longitude!,
        ),
      );
    } catch (error) {
      res.status(503).json({
        error:
          error instanceof Error
            ? error.message
            : "Route estimation is unavailable",
      });
      return;
    }
    distanceKilometres = authoritativeRoute.distanceMeters / 1000;
    durationMinutes = Math.max(
      1,
      Math.ceil(authoritativeRoute.durationSeconds / 60),
    );
    durationLabel = `${durationMinutes} min`;
  }
  const fares = calculateRideTierFares(distanceKilometres);
  const pickupJurisdiction =
    pickupPoint?.latitude != null && pickupPoint.longitude != null
      ? assertAustralianCoordinate(
          pickupPoint.latitude,
          pickupPoint.longitude,
        ).jurisdictionCode
      : pickupPoint?.jurisdictionCode ?? null;
  if (
    rideTier === "premium" &&
    (fares.premiumFare == null ||
      pickupJurisdiction == null ||
      !(await hasAvailablePremiumDriver(
        pickupJurisdiction,
      )))
  ) {
    res.status(409).json({
      error: "No eligible Premium driver is currently available for this pickup",
    });
    return;
  }
  const fare =
    rideTier === "premium" ? fares.premiumFare! : fares.standardFare;
  const commissionRate = await getCommission();
  const pricingSnapshot = createPricingSnapshot(commissionRate);
  const fareCents = Math.round(fare * 100);
  const commissionCents = commissionInCents(fareCents, pricingSnapshot.rideCommissionPercent);
  const commission = commissionCents / 100;
  const [row] = await db
    .insert(marketplaceRides)
    .values({
      id: `RIDE-${randomUUID().slice(0, 8).toUpperCase()}`,
      customerId: identity.userId,
      pickup: parsed.data.pickup,
      destination: parsed.data.destination,
       rideTier,
      distance: String(distanceKilometres),
      duration: durationLabel,
       fare: String(fare),
      pricingSnapshot,
      commission: String(commission),
       driverEarnings: String((fareCents - commissionCents) / 100),
      status: "awaiting_payment",
      paymentStatus: "not_started",
      driver: null,
    })
    .returning();
  await persistTransactionLocations("ride", row.id, rideLocations);
  const savedLocations = await getTransactionLocations("ride", [row.id]);
  res.status(201).json(toRide(row, "customer", savedLocations));
});

router.get("/rides/:id/receipt", async (req, res) => {
  const identity = await requireMarketplaceIdentity(req, res);
  if (!identity) return;
  if (!identity.hasCustomerAccess) {
    res.status(403).json({ error: "Customer receipt access is not available" });
    return;
  }
  const [ride] = await db
    .select()
    .from(marketplaceRides)
    .where(
      and(
        eq(marketplaceRides.id, req.params.id),
        eq(marketplaceRides.customerId, identity.userId),
      ),
    );
  if (!ride || !isProductionVisibleRide(ride)) {
    res.status(404).json({ error: "Ride receipt not found" });
    return;
  }
  const payment = await findReceiptPayment(
    "ride",
    ride.id,
    ride.paymentId,
    ride.customerId,
  );
  if (!payment) {
    res.status(409).json({
      error:
        "A customer receipt requires a linked successful payment attempt",
    });
    return;
  }
  res.json(await toRideReceipt(ride, payment));
});

router.patch("/rides/:id/status", async (req, res) => {
  const identity = await requireMarketplaceIdentity(req, res);
  if (!identity) return;
  const parsed = UpdateRideStatusBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.flatten() });
    return;
  }
  const [existing] = await db
    .select()
    .from(marketplaceRides)
    .where(eq(marketplaceRides.id, req.params.id));
  const status = parsed.data.status.trim().toLowerCase();
  const existingDriverId = existing ? getAssignedDriverId(existing) : undefined;
  const operationalDriver =
    identity.role === "driver"
      ? await getAvailableDriver(identity.driverId)
      : undefined;
  const driverClaim =
    existing &&
    identity.role === "driver" &&
    identity.driverId &&
    !(await isSubjectServiceRestricted("driver", identity.driverId, "rides")) &&
    isRideCapableAvailableDriver(operationalDriver) &&
    (await isDriverEligibleForRideClaim(identity.driverId, existing)) &&
    (!existingDriverId || existingDriverId === identity.driverId) &&
    status === "accepted" &&
    existing.status.trim().toLowerCase() === "searching for driver" &&
    existing.paymentStatus === "paid";
  if (!existing || (!driverClaim && !canManageRide(identity, existing))) {
    res.status(404).json({ error: "Ride not found" });
    return;
  }
  if (status === "cancelled") {
    if (identity.role !== "customer" || existing.customerId !== identity.userId) {
      res.status(403).json({ error: "Only the customer can cancel an unpaid draft" }); return;
    }
    try {
      const row = await cancelUnpaidDraft("ride", existing.id, identity.userId);
      await stopLiveTracking("ride", row.id, "cancelled");
      res.json(toRide(row as typeof marketplaceRides.$inferSelect, identity.role));
    } catch (error) {
      if (error instanceof StripeConnectError) res.status(error.statusCode).json({ error: error.message, code: error.code });
      else { logger.error({ err: error }, "Draft cancellation failed"); res.status(503).json({ error: "Cancellation could not be confirmed. Refresh and request admin review if it remains unresolved." }); }
    }
    return;
  }
  const customerCancel =
    identity.role === "customer" &&
    existing.customerId === identity.userId &&
    status === "cancelled";
  const allowedDriverStatuses = ["accepted", "driver assigned", "trip started", "trip completed"];
  if (
    identity.role !== "admin" &&
    !customerCancel &&
    (identity.role !== "driver" || !allowedDriverStatuses.includes(status))
  ) {
    res.status(403).json({ error: "This role cannot make that ride transition" });
    return;
  }
  if (status !== "cancelled" && (!existing.paymentId || existing.paymentStatus !== "paid")) {
    res.status(409).json({ error: "Payment must succeed before the ride progresses" });
    return;
  }
  const rideTransitions: Record<string, string[]> = {
    "searching for driver": ["accepted", "driver assigned"],
    accepted: ["trip started", "trip completed"],
    "driver assigned": ["trip started", "trip completed"],
    "trip started": ["trip completed"],
  };
  if (
    identity.role !== "admin" &&
    !driverClaim &&
    !customerCancel &&
    !rideTransitions[existing.status.trim().toLowerCase()]?.includes(status)
  ) {
    res.status(409).json({ error: "Invalid ride lifecycle transition" });
    return;
  }
  const row = await db.transaction(async (tx) => {
    const [updated] = await tx
      .update(marketplaceRides)
      .set({
        status,
        driverId: driverClaim ? identity.driverId : existing.driverId,
        driver: driverClaim
          ? operationalDriver ?? null
          : existing.driver,
      })
      .where(
        driverClaim
          ? and(
              eq(marketplaceRides.id, req.params.id),
              eq(marketplaceRides.status, "Searching for Driver"),
              eq(marketplaceRides.paymentStatus, "paid"),
              eq(marketplaceRides.paymentId, existing.paymentId!),
              or(
                and(isNull(marketplaceRides.driverId), isNull(marketplaceRides.driver)),
                eq(marketplaceRides.driverId, identity.driverId!),
              ),
            )
          : and(
              eq(marketplaceRides.id, req.params.id),
              eq(marketplaceRides.status, existing.status),
              status === "cancelled"
                ? isNull(marketplaceRides.paymentId)
                : and(
                    eq(marketplaceRides.paymentId, existing.paymentId!),
                    eq(marketplaceRides.paymentStatus, "paid"),
                  ),
            ),
      )
      .returning();
    if (updated && isCompletionStatus("ride", status)) {
      await recordProviderCompletion(tx, {
        resourceType: "ride",
        resourceId: updated.id,
        serviceType: "rides",
        customerId: updated.customerId,
      });
    }
    return updated;
  });
  if (!row) {
    res.status(409).json({ error: "Ride was claimed by another courier" });
    return;
  }
  if (status === "completed" || status === "trip completed") {
    await stopLiveTracking("ride", row.id, "completed");
  } else if (status === "cancelled") {
    await stopLiveTracking("ride", row.id, "cancelled");
  }
  res.json(toRide(row, identity.role));
});

router.post("/location/geocode", async (req, res) => {
  const identity = await requireMarketplaceIdentity(req, res);
  if (!identity) return;
  const parsed = GeocodeAustralianAddressBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.flatten() });
    return;
  }
  try {
    res.json(await geocodeAustralianAddress(parsed.data.address));
  } catch (error) {
    if (error instanceof Error && error.name === "LocationProviderUnavailableError") {
      res.status(503).json({ error: error.message });
      return;
    }
    res.status(400).json({ error: error instanceof Error ? error.message : "Unable to geocode address" });
  }
});

router.get("/location/search", async (req, res) => {
  const parsed = z
    .object({
      q: z.string().trim().min(3).max(240),
      limit: z.coerce.number().int().min(1).max(10).default(6),
    })
    .safeParse(req.query);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.flatten() });
    return;
  }
  try {
    res.json({
      query: parsed.data.q,
      suggestions: await searchAustralianPlaces(
        parsed.data.q,
        parsed.data.limit,
      ),
    });
  } catch (error) {
    if (
      error instanceof Error &&
      error.name === "LocationProviderUnavailableError"
    ) {
      res.status(503).json({ error: error.message });
      return;
    }
    res.status(400).json({
      error: error instanceof Error ? error.message : "Unable to search places",
    });
  }
});

router.get("/driver/rides/eligibility", async (req, res) => {
  const identity = await requireMarketplaceIdentity(req, res);
  if (!identity) return;
  if (identity.role !== "driver" || !identity.driverId) {
    res.status(404).json({ error: "Driver profile not found" });
    return;
  }
  const [row] = await db
    .select()
    .from(marketplaceRideVehicleEligibility)
    .where(eq(marketplaceRideVehicleEligibility.driverId, identity.driverId));
  if (!row) {
    res.status(404).json({ error: "Ride vehicle eligibility not found" });
    return;
  }
  res.json(toRideEligibilityResponse(row));
});

router.put("/driver/rides/eligibility", async (req, res) => {
  const identity = await requireMarketplaceIdentity(req, res);
  if (!identity) return;
  if (identity.role !== "driver" || !identity.driverId) {
    res.status(404).json({ error: "Driver profile not found" });
    return;
  }
  const parsed = SubmitRideVehicleEligibilityBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.flatten() });
    return;
  }
  const now = new Date();
  const [row] = await db
    .insert(marketplaceRideVehicleEligibility)
    .values({
      driverId: identity.driverId,
      ...parsed.data,
      standardReviewStatus: "pending_review",
      premiumReviewStatus: "pending_review",
      submittedAt: now,
      reviewedAt: null,
    })
    .onConflictDoUpdate({
      target: marketplaceRideVehicleEligibility.driverId,
      set: {
        ...parsed.data,
        standardReviewStatus: "pending_review",
        premiumReviewStatus: "pending_review",
        submittedAt: now,
        reviewedAt: null,
        updatedAt: now,
      },
    })
    .returning();
  res.json(toRideEligibilityResponse(row));
});

router.patch("/admin/driver-rides/:driverId/eligibility", async (req, res) => {
  const admin = await requireAdminIdentity(req, res);
  if (!admin) return;
  const params = ReviewRideVehicleEligibilityParams.safeParse(req.params);
  const parsed = ReviewRideVehicleEligibilityBody.safeParse(req.body);
  if (!params.success || !parsed.success) {
    const error = params.success
      ? parsed.success
        ? { message: "Invalid request" }
        : parsed.error.flatten()
      : params.error.flatten();
    res.status(400).json({
      error,
    });
    return;
  }
  const [existing] = await db
    .select()
    .from(marketplaceRideVehicleEligibility)
    .where(eq(marketplaceRideVehicleEligibility.driverId, params.data.driverId));
  if (!existing) {
    res.status(404).json({ error: "Ride vehicle eligibility not found" });
    return;
  }
  const [row] = await db
    .update(marketplaceRideVehicleEligibility)
    .set({
      ...(parsed.data.tier === "standard"
        ? { standardReviewStatus: parsed.data.decision }
        : { premiumReviewStatus: parsed.data.decision }),
      reviewedAt: new Date(),
      updatedAt: new Date(),
    })
    .where(eq(marketplaceRideVehicleEligibility.driverId, params.data.driverId))
    .returning();
  res.json(toRideEligibilityResponse(row));
});

router.post("/location/reverse-geocode", async (req, res) => {
  const identity = await requireMarketplaceIdentity(req, res);
  if (!identity) return;
  const parsed = ReverseGeocodeAustralianPointBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.flatten() });
    return;
  }
  try {
    res.json(
      await reverseGeocodeAustralianPoint(
        parsed.data.latitude,
        parsed.data.longitude,
      ),
    );
  } catch (error) {
    if (error instanceof Error && error.name === "LocationProviderUnavailableError") {
      res.status(503).json({ error: error.message });
      return;
    }
    res.status(400).json({ error: error instanceof Error ? error.message : "Unable to reverse geocode point" });
  }
});

router.post("/location/route", async (req, res) => {
  const parsed = CalculateAustralianRouteBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.flatten() });
    return;
  }
  try {
    const route = await calculateRoute(parsed.data.from, parsed.data.to);
    const fares = calculateRideTierFares(route.distanceMeters / 1000);
    const premiumAvailable =
      fares.premiumFare != null &&
      (await hasAvailablePremiumDriver(parsed.data.from.jurisdictionCode));
    res.json({
      ...route,
      ...fares,
      premiumAvailable,
      premiumUnavailableReason:
        premiumAvailable
          ? null
          : fares.premiumFare == null
            ? "Premium pricing is not configured"
            : "No eligible Premium driver is currently available for this pickup",
    });
  } catch (error) {
    if (error instanceof Error && error.name === "LocationProviderUnavailableError") {
      res.status(503).json({ error: error.message });
      return;
    }
    res.status(400).json({ error: error instanceof Error ? error.message : "Unable to calculate route" });
  }
});

router.get("/tracking/:resourceType/:resourceId", async (req, res) => {
  const identity = await requireMarketplaceIdentity(req, res);
  if (!identity) return;
  const parsed = GetTransactionTrackingParams.safeParse(req.params);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.flatten() });
    return;
  }
  const { resourceType, resourceId } = parsed.data;
  const resource = await findTrackedResource(resourceType, resourceId);
  if (!resource || !canReadTracking(identity, resourceType, resource)) {
    res.status(404).json({ error: "Tracking resource not found" });
    return;
  }
  const [tracking] = await db
    .select()
    .from(marketplaceCurrentLiveTracking)
    .where(
      and(
        eq(marketplaceCurrentLiveTracking.resourceType, resourceType),
        eq(marketplaceCurrentLiveTracking.resourceId, resourceId),
      ),
    );
  res.json(
    toTrackingSnapshot(
      resourceType,
      resourceId,
      tracking,
      trackingStateFor(resourceType, resource.status),
    ),
  );
});

router.post("/tracking/:resourceType/:resourceId/location", async (req, res) => {
  const identity = await requireMarketplaceIdentity(req, res);
  if (!identity) return;
  const params = UpdateWorkerLocationParams.safeParse(req.params);
  const parsed = UpdateWorkerLocationBody.safeParse(req.body);
  if (!params.success || !parsed.success) {
    const error = params.success
      ? parsed.success
        ? { message: "Invalid request" }
        : parsed.error.flatten()
      : params.error.flatten();
    res.status(400).json({
      error,
    });
    return;
  }
  const { resourceType, resourceId } = params.data;
  const resource = await findTrackedResource(resourceType, resourceId);
  if (!resource || !canUpdateTracking(identity, resourceType, resource)) {
    res.status(404).json({ error: "Tracking resource not found" });
    return;
  }
  const lifecycleState = trackingStateFor(resourceType, resource.status);
  if (
    ["completed", "cancelled", "not_tracking"].includes(lifecycleState) ||
    (resourceType === "order" &&
      (resource as typeof marketplaceOrders.$inferSelect).kind === "trades" &&
      identity.role === "provider" &&
      !["accepted", "in_transit"].includes(resource.status.trim().toLowerCase()))
  ) {
    res.status(409).json({ error: "Tracking is not active for this transaction" });
    return;
  }
  let point: GeoPoint;
  try {
    point = assertAustralianCoordinate(parsed.data.latitude, parsed.data.longitude);
  } catch (error) {
    res.status(400).json({ error: error instanceof Error ? error.message : "Invalid Australian coordinate" });
    return;
  }
  const now = new Date();
  const workerId = identity.role === "provider" ? identity.providerId : identity.driverId;
  if (!workerId) {
    res.status(403).json({ error: "Worker identity is not configured" });
    return;
  }
  await db
    .insert(marketplaceCurrentLiveTracking)
    .values({
      id: `TRK-${resourceType}-${resourceId}`,
      resourceType,
      resourceId,
      workerType: identity.role,
      workerId,
      state: parsed.data.state,
      latitude: String(point.latitude),
      longitude: String(point.longitude),
      accuracyMeters:
        parsed.data.accuracyMeters == null
          ? null
          : String(parsed.data.accuracyMeters),
      recordedAt: now,
      expiresAt: new Date(now.getTime() + MARKETPLACE_TRACKING_STALE_AFTER_MS),
      stoppedAt: null,
    })
    .onConflictDoUpdate({
      target: [
        marketplaceCurrentLiveTracking.resourceType,
        marketplaceCurrentLiveTracking.resourceId,
      ],
      set: {
        workerType: identity.role,
        workerId,
        state: parsed.data.state,
        latitude: String(point.latitude),
        longitude: String(point.longitude),
        accuracyMeters:
          parsed.data.accuracyMeters == null
            ? null
            : String(parsed.data.accuracyMeters),
        recordedAt: now,
        expiresAt: new Date(now.getTime() + MARKETPLACE_TRACKING_STALE_AFTER_MS),
        stoppedAt: null,
        updatedAt: now,
      },
    });
  const [tracking] = await db
    .select()
    .from(marketplaceCurrentLiveTracking)
    .where(
      and(
        eq(marketplaceCurrentLiveTracking.resourceType, resourceType),
        eq(marketplaceCurrentLiveTracking.resourceId, resourceId),
      ),
    );
  res.json(toTrackingSnapshot(resourceType, resourceId, tracking, parsed.data.state));
});

router.delete("/tracking/:resourceType/:resourceId/location", async (req, res) => {
  const identity = await requireMarketplaceIdentity(req, res);
  if (!identity) return;
  const params = UpdateWorkerLocationParams.safeParse(req.params);
  if (!params.success) {
    res.status(400).json({ error: params.error.flatten() });
    return;
  }
  const { resourceType, resourceId } = params.data;
  const resource = await findTrackedResource(resourceType, resourceId);
  if (!resource || !canUpdateTracking(identity, resourceType, resource)) {
    res.status(404).json({ error: "Tracking resource not found" });
    return;
  }
  await db
    .update(marketplaceCurrentLiveTracking)
    .set({
      state: "not_tracking",
      latitude: null,
      longitude: null,
      accuracyMeters: null,
      recordedAt: null,
      expiresAt: null,
      stoppedAt: new Date(),
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(marketplaceCurrentLiveTracking.resourceType, resourceType),
        eq(marketplaceCurrentLiveTracking.resourceId, resourceId),
      ),
    );
  res.status(204).end();
});

router.get("/tracking/:resourceType/:resourceId/navigation", async (req, res) => {
  const identity = await requireMarketplaceIdentity(req, res);
  if (!identity) return;
  const params = GetWorkerNavigationParams.safeParse(req.params);
  if (!params.success) {
    res.status(400).json({ error: params.error.flatten() });
    return;
  }
  const { resourceType, resourceId } = params.data;
  const resource = await findTrackedResource(resourceType, resourceId);
  if (!resource || !canUpdateTracking(identity, resourceType, resource)) {
    res.status(404).json({ error: "Navigation resource not found" });
    return;
  }
  const locations = await getTransactionLocations(resourceType, [resourceId]);
  const navigationLocations = locations.map((location) => ({
    locationType: location.locationType as NavigationLocation["locationType"],
    address: location.address,
    point:
      location.latitude != null && location.longitude != null
        ? {
            ...assertAustralianCoordinate(
              Number(location.latitude),
              Number(location.longitude),
            ),
          }
        : null,
  }));
  const service =
    resourceType === "ride"
      ? "rides"
      : (resource as typeof marketplaceOrders.$inferSelect).kind;
  res.json(
    buildNavigationPlan({
      resourceType,
      resourceId,
      service: service as Parameters<typeof buildNavigationPlan>[0]["service"],
      status: resource.status,
      locations: navigationLocations,
    }),
  );
});

router.patch("/requests/:id/decision", async (req, res) => {
  const identity = await requireMarketplaceIdentity(req, res);
  if (!identity) return;
  const parsed = DecideRequestBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.flatten() });
    return;
  }
  const [order] = await db
    .select()
    .from(marketplaceOrders)
    .where(eq(marketplaceOrders.id, req.params.id));
  if (order) {
    if (!order.paymentId || order.paymentStatus !== "paid" || order.status === "cancelled") {
      res.status(404).json({ error: "Request not found" });
      return;
    }
    const operationalDriver =
      identity.role === "driver"
        ? await getAvailableDriver(identity.driverId)
        : undefined;
    const canClaimOrder =
      identity.role === "driver" &&
      identity.driverId &&
      parsed.data.decision === "accept" &&
      await isCourierClaimableOrder(order, operationalDriver);
    if (identity.role === "driver") {
      if (!identity.driverId) {
        res.status(404).json({ error: "Request not found" });
        return;
      }
      const assignedDriverId = getAssignedDriverId(order);
      if (
        parsed.data.decision === "accept" &&
        assignedDriverId &&
        assignedDriverId !== identity.driverId
      ) {
        res.status(409).json({ error: "Delivery was claimed by another courier" });
        return;
      }
      if (
        parsed.data.decision === "accept" &&
        assignedDriverId === identity.driverId
      ) {
        if (
          ["delivered", "completed", "cancelled", "rejected"].includes(
            normalizeOrderStatus(order.status),
          )
        ) {
          res.status(409).json({ error: "Delivery is no longer active" });
          return;
        }
        if (!order.driver) {
          if (!(await isCourierClaimableOrder(order, operationalDriver, true))) {
            res.status(409).json({ error: "Reserved courier is not eligible to accept this delivery" }); return;
          }
          const [assigned] = await db.update(marketplaceOrders).set({ driver: operationalDriver }).where(and(
            eq(marketplaceOrders.id, order.id), eq(marketplaceOrders.driverId, identity.driverId!),
            isNull(marketplaceOrders.driver), eq(marketplaceOrders.status, order.status),
            eq(marketplaceOrders.paymentId, order.paymentId), eq(marketplaceOrders.paymentStatus, "paid"),
          )).returning();
          if (!assigned) { res.status(409).json({ error: "Delivery assignment changed. Refresh and try again." }); return; }
          await recordDeliveryAcceptance(assigned, identity.driverId!);
          res.json(toOrder(assigned, "driver")); return;
        }
        await recordDeliveryAcceptance(order, identity.driverId!);
        res.json(toOrder(order, "driver"));
        return;
      }
      if (!canClaimOrder) {
        res.status(404).json({ error: "Request not found" });
        return;
      }
      const [claimed] = await db
        .update(marketplaceOrders)
        .set({ driverId: identity.driverId, driver: operationalDriver })
        .where(
          and(
            eq(marketplaceOrders.id, order.id),
            eq(marketplaceOrders.status, order.status),
            eq(marketplaceOrders.paymentId, order.paymentId),
            eq(marketplaceOrders.paymentStatus, "paid"),
            isNull(marketplaceOrders.driverId),
            isNull(marketplaceOrders.driver),
          ),
        )
        .returning();
      if (!claimed) {
        res.status(409).json({ error: "Delivery was claimed by another courier" });
        return;
      }
      await recordDeliveryAcceptance(claimed, identity.driverId!);
      res.json(toOrder(claimed, "driver"));
      return;
    }
    if (
      !canManageOrder(identity, order) ||
      !["provider", "admin"].includes(identity.role)
    ) {
      res.status(404).json({ error: "Request not found" });
      return;
    }
    const currentStatus = normalizeOrderStatus(order.status);
    if (!["pending", "review"].includes(currentStatus)) {
      res.status(409).json({ error: "This request has already been decided" });
      return;
    }
    if (order.kind === "parcel") {
      res.status(409).json({ error: "Parcel requests are dispatched directly to couriers" });
      return;
    }
    if (
      parsed.data.decision === "review" &&
      order.kind !== "pharmacy"
    ) {
      res.status(409).json({ error: "Only pharmacy requests use provider review" });
      return;
    }
    if (
      order.kind === "pharmacy" &&
      currentStatus === "pending" &&
      parsed.data.decision === "accept"
    ) {
      res.status(409).json({ error: "Pharmacy requests must be reviewed before approval" });
      return;
    }
    const status =
      parsed.data.decision === "reject"
        ? "rejected"
        : parsed.data.decision === "review"
          ? "review"
          : "accepted";
    const updated = await db.transaction(async (tx) => {
      const [updated] = await tx
        .update(marketplaceOrders)
        .set({
          status,
          driverId: null,
          driver: null,
        })
        .where(
          and(
            eq(marketplaceOrders.id, order.id),
            eq(marketplaceOrders.status, order.status),
            eq(marketplaceOrders.paymentId, order.paymentId!),
            eq(marketplaceOrders.paymentStatus, "paid"),
          ),
        )
        .returning();
      if (updated && status === "rejected") {
        await raiseReviewFlag(tx, { id: order.paymentId!, resourceType: "order", resourceId: order.id }, "provider_rejected_paid_order");
      }
      return updated;
    });
    if (!updated) {
      res.status(409).json({ error: "This request has already been decided" });
      return;
    }
    res.json(toOrder(updated, identity.role));
    return;
  }
  const [ride] = await db
    .select()
    .from(marketplaceRides)
    .where(eq(marketplaceRides.id, req.params.id));
  if (ride) {
    if (!ride.paymentId || ride.status === "awaiting_payment" ||
        ride.status.toLowerCase() === "cancelled" || ride.paymentStatus !== "paid") {
      res.status(404).json({ error: "Request not found" });
      return;
    }
    const rideDriverId = getAssignedDriverId(ride);
    const operationalDriver =
      identity.role === "driver"
        ? await getAvailableDriver(identity.driverId)
        : undefined;
    const canClaimRide =
      identity.role === "driver" &&
      identity.driverId &&
      !(await isSubjectServiceRestricted("driver", identity.driverId, "rides")) &&
      isRideCapableAvailableDriver(operationalDriver) &&
      (await isDriverEligibleForRideClaim(identity.driverId, ride)) &&
      (!rideDriverId || rideDriverId === identity.driverId) &&
      ride.status === "Searching for Driver" &&
      ride.paymentStatus === "paid" &&
      parsed.data.decision === "accept";
    if (
      (!canManageRide(identity, ride) && !canClaimRide) ||
      (identity.role !== "admin" && identity.role !== "driver")
    ) {
      res.status(404).json({ error: "Request not found" });
      return;
    }
    if (parsed.data.decision !== "accept") {
      res.status(403).json({ error: "Couriers may only accept rides" });
      return;
    }
    const [updated] = await db
      .update(marketplaceRides)
      .set({
        status: "Driver Assigned",
        driverId: canClaimRide ? identity.driverId : ride.driverId,
        driver: canClaimRide
          ? operationalDriver ?? null
          : ride.driver,
      })
      .where(
        canClaimRide
          ? and(
              eq(marketplaceRides.id, ride.id),
              eq(marketplaceRides.status, "Searching for Driver"),
              eq(marketplaceRides.paymentId, ride.paymentId),
              eq(marketplaceRides.paymentStatus, "paid"),
              or(
                and(isNull(marketplaceRides.driverId), isNull(marketplaceRides.driver)),
                eq(marketplaceRides.driverId, identity.driverId!),
              ),
            )
          : and(
              eq(marketplaceRides.id, ride.id),
              eq(marketplaceRides.status, "Searching for Driver"),
              eq(marketplaceRides.paymentId, ride.paymentId),
              eq(marketplaceRides.paymentStatus, "paid"),
            ),
      )
      .returning();
    if (!updated) {
      res.status(409).json({ error: "Ride was claimed by another courier" });
      return;
    }
    res.json(toRide(updated, identity.role));
    return;
  }
  res.status(404).json({ error: "Request not found" });
});

router.get("/admin/payments/disputes", async (req, res) => {
  if (!(await requireAdminIdentity(req, res))) return;
  const pagination = z.object({
    limit: z.coerce.number().int().min(1).max(100).default(25),
    offset: z.coerce.number().int().min(0).max(1000000).default(0),
    resourceId: z.string().trim().min(1).max(120).optional(),
  }).safeParse(req.query);
  if (!pagination.success) { res.status(400).json({ error: "Invalid dispute search or pagination" }); return; }
  try {
    res.json(await listAdminPaymentDisputes({ ...pagination.data, mode: getActiveStripeMode() }));
  } catch (error) {
    if (error instanceof StripeConnectError) res.status(error.statusCode).json({ error: error.message, code: error.code });
    else res.status(503).json({ error: "The payment dispute queue is unavailable", code: "dispute_queue_unavailable" });
  }
});

router.get("/admin/payments/disputes/:disputeId", async (req, res) => {
  if (!(await requireAdminIdentity(req, res))) return;
  const id = z.string().min(1).max(200).safeParse(req.params.disputeId);
  if (!id.success) { res.status(400).json({ error: "Invalid dispute reference" }); return; }
  try {
    const result = await getAdminPaymentDispute(id.data, getActiveStripeMode());
    if (!result) { res.status(404).json({ error: "Dispute not found in the active payment mode" }); return; }
    res.json(result);
  } catch (error) {
    if (error instanceof StripeConnectError) res.status(error.statusCode).json({ error: error.message, code: error.code });
    else res.status(503).json({ error: "Current Stripe dispute details are unavailable", code: "dispute_details_unavailable" });
  }
});

router.get("/admin/payments/orders", async (req, res) => {
  if (!(await requireAdminIdentity(req, res))) return;
  const pagination = z.object({
    limit: z.coerce.number().int().min(1).max(100).default(50),
    offset: z.coerce.number().int().min(0).max(1000000).default(0),
    resourceId: z.string().trim().min(1).max(120).optional(),
  }).safeParse(req.query);
  if (!pagination.success) { res.status(400).json({ error: "Invalid payment search or pagination" }); return; }
  const { limit, offset, resourceId } = pagination.data;
  // Apply the same visibility rules before pagination. The shared UNION gives
  // orders and rides one deterministic chronology and an exact lookup path.
  const visibleOrder = !isNonProductionTestMode()
    ? sql`o.customer_id <> 'legacy' and o.id not like 'NBY-DEMO%'
      and o.provider_id not in (${sql.join([...seededProviderIds].map(id => sql`${id}`), sql`, `)})`
    : sql`true`;
  const visibleRide = !isNonProductionTestMode()
    ? sql`r.customer_id <> 'legacy' and r.id not like 'RIDE-DEMO%'
      and coalesce(r.driver_id, r.driver->>'id', r.driver->>'driverId', '') not in (${sql.join([...seededDriverIds].map(id => sql`${id}`), sql`, `)})`
    : sql`true`;
  const page = await db.execute(sql`
    select * from (
      select o.id, o.kind, o.provider_name as "providerName", o.status, o.payment_id as "paymentId",
        o.payment_status as "paymentStatus", o.created_at as "createdAt", 'order' as "resourceType"
      from marketplace_orders o join marketplace_payment_attempts p on p.id = o.payment_id
        and p.resource_id = o.id and p.resource_type = 'order' and p.customer_id = o.customer_id
      where ${visibleOrder} and ${resourceId ? sql`o.id = ${resourceId}` : sql`true`}
      union all
      select r.id, 'rides', 'Independent ride driver', r.status, r.payment_id,
        r.payment_status, r.created_at, 'ride'
      from marketplace_rides r join marketplace_payment_attempts p on p.id = r.payment_id
        and p.resource_id = r.id and p.resource_type = 'ride' and p.customer_id = r.customer_id
      where ${visibleRide} and ${resourceId ? sql`r.id = ${resourceId}` : sql`true`}
    ) payments order by "createdAt" desc, id asc, "resourceType" asc limit ${limit} offset ${offset}
  `);
  const resources = page.rows as Array<{ id: string; kind: string; providerName: string; status: string;
    paymentId: string; paymentStatus: string; resourceType: "order" | "ride" }>;
  const payments = await Promise.all(resources.map(async (order) => {
    const [attempt] = await db.select().from(marketplacePaymentAttempts)
      .where(eq(marketplacePaymentAttempts.id, order.paymentId!));
    if (!attempt || attempt.resourceId !== order.id || attempt.resourceType !== order.resourceType) return null;
    const [refunds, payouts] = await Promise.all([
      db.select().from(marketplaceRefunds)
        .where(eq(marketplaceRefunds.paymentId, attempt.id))
        .orderBy(desc(marketplaceRefunds.createdAt)),
      db.select().from(marketplacePayouts)
        .where(and(eq(marketplacePayouts.paymentId, attempt.id), eq(marketplacePayouts.recipientType, "courier"))),
    ]);
    const refundedCents = refunds.filter((refund) =>
      refund.status === "succeeded" || refund.status === "reconciliation_required")
      .reduce((sum, refund) => sum + refund.amountCents, 0);
    return {
      orderId: order.id,
      resourceType: order.resourceType,
      stripeMode: attempt.stripeMode,
      financialActionsAllowed: attempt.stripeMode === "test" ||
        (attempt.stripeMode === "live" && isLiveFinancialModeEnabled()),
      kind: order.kind,
      providerName: order.providerName,
      orderStatus: order.status,
      paymentId: attempt.id,
      paymentIntentId: attempt.stripePaymentIntentId,
      paymentStatus: order.paymentStatus,
      amountCents: attempt.amountCents,
      currency: attempt.currency,
      refundedCents,
      remainingCents: Math.max(0, attempt.amountCents - refundedCents),
      courierTransferStatus: payouts[0]?.status ?? null,
      courierTransferReversalId: payouts[0]?.stripeTransferReversalId ?? null,
      refunds: refunds.map((refund) => ({
        id: refund.id,
        stripeRefundId: refund.stripeRefundId,
        amountCents: refund.amountCents,
        kind: refund.amountCents === attempt.amountCents ? "full" : "partial",
        status: refund.status,
        reason: refund.reason,
        createdAt: refund.createdAt.toISOString(),
      })),
    };
  }));
  res.json(payments.filter((payment) => payment !== null));
});

router.post("/admin/payments/:resourceKind/:orderId/refund", async (req, res) => {
  if (!(await requireAdminIdentity(req, res))) return;
  if (!["orders", "rides"].includes(req.params.resourceKind)) {
    res.status(404).json({ error: "Resource not found" }); return;
  }
  const orderId = req.params.orderId;
  const reason = req.body?.reason;
  const idempotencyKey = req.body?.idempotencyKey;
  const amountCents = req.body?.amountCents;
  if (!orderId || orderId.length > 120 || typeof reason !== "string" || !reason.trim() || reason.length > 200 ||
      typeof idempotencyKey !== "string" || !idempotencyKey.trim() || idempotencyKey.length > 80 ||
      (amountCents !== undefined && (!Number.isSafeInteger(amountCents) || amountCents <= 0))) {
    res.status(400).json({ error: "Valid reason, idempotency key and optional positive refund amount are required" });
    return;
  }
  try {
    res.json(req.params.resourceKind === "rides"
      ? await createAdminResourceStripeRefund("ride", orderId, amountCents, reason.trim(), idempotencyKey.trim())
      : await createAdminOrderStripeRefund(orderId, amountCents, reason.trim(), idempotencyKey.trim()));
  } catch (error) {
    if (error instanceof StripeConnectError) {
      res.status(error.statusCode).json({ error: error.message, code: error.code });
      return;
    }
    logger.error({ err: error, orderId }, "Admin order refund reconciliation failed");
    res.status(503).json({ error: "Refund outcome is uncertain; review Stripe and the Admin payment record before retrying", code: "refund_reconciliation_required" });
  }
});

router.post("/admin/payments/:resourceKind/:orderId/reconcile", async (req, res) => {
  if (!(await requireAdminIdentity(req, res))) return;
  if (!["orders", "rides"].includes(req.params.resourceKind)) {
    res.status(404).json({ error: "Resource not found" }); return;
  }
  const table = req.params.resourceKind === "rides" ? marketplaceRides : marketplaceOrders;
  const [order] = await db.select({ paymentId: table.paymentId })
    .from(table).where(eq(table.id, req.params.orderId));
  if (!order?.paymentId) {
    res.status(404).json({ error: "Payment-linked order not found" });
    return;
  }
  try {
    res.json(await reconcileOrderStripeRefunds(order.paymentId));
  } catch (error) {
    if (error instanceof StripeConnectError) {
      res.status(error.statusCode).json({ error: error.message, code: error.code });
      return;
    }
    logger.error({ err: error, orderId: req.params.orderId }, "Order payment reconciliation failed");
    res.status(503).json({ error: "Stripe refund or transfer outcome requires manual reconciliation", code: "refund_reconciliation_required" });
  }
});

router.get("/admin/payments/review-flags", async (req, res) => {
  if (!(await requireAdminIdentity(req, res))) return;
  try {
    res.json({ flags: await listOpenReviewFlags() });
  } catch (error) {
    logger.error({ err: error }, "Listing payment review flags failed");
    res.status(503).json({ error: "Payment review flags are unavailable", code: "review_flags_unavailable" });
  }
});

router.post("/admin/payments/review-flags/scan", async (req, res) => {
  if (!(await requireAdminIdentity(req, res))) return;
  try {
    res.json(await scanForOrphanedPaidAttempts());
  } catch (error) {
    logger.error({ err: error }, "Orphaned payment scan failed");
    res.status(503).json({ error: "Orphaned payment scan failed", code: "orphan_scan_failed" });
  }
});

router.post("/admin/payments/review-flags/:flagId/resolve", async (req, res) => {
  const admin = await requireAdminIdentity(req, res);
  if (!admin) return;
  const note = req.body?.note;
  if (typeof note !== "string" || !note.trim() || note.length > 500) {
    res.status(400).json({ error: "A resolution note of up to 500 characters is required" });
    return;
  }
  try {
    const resolved = await resolveReviewFlag(req.params.flagId, admin.userId, note.trim());
    if (!resolved) {
      res.status(404).json({ error: "Open review flag not found" });
      return;
    }
    res.json({ flag: resolved });
  } catch (error) {
    logger.error({ err: error, flagId: req.params.flagId }, "Resolving payment review flag failed");
    res.status(503).json({ error: "Could not resolve the review flag", code: "review_flag_resolve_failed" });
  }
});

router.post("/admin/payments/sweep-stale-attempts", async (req, res) => {
  if (!(await requireAdminIdentity(req, res))) return;
  try {
    res.json(await sweepStaleCheckoutAttempts());
  } catch (error) {
    logger.error({ err: error }, "Stale checkout attempt sweep failed");
    res.status(503).json({ error: "Stale checkout attempt sweep failed", code: "stale_attempt_sweep_failed" });
  }
});

router.get("/dashboard/summary", async (req, res) => {
  if (!(await requireAdminIdentity(req, res))) return;
  const [storedOrders, storedRides, commission, approvedProviders, driverAccounts, driverProfiles] = await Promise.all([
    db.select().from(marketplaceOrders),
    db.select().from(marketplaceRides),
    getCommission(),
    getApprovedProviderCatalog(),
    db
      .select({
        driverId: marketplaceDriverAccounts.driverId,
        status: marketplaceDriverAccounts.status,
      })
      .from(marketplaceDriverAccounts),
    db
      .select({ driverId: marketplaceDriverProfiles.driverId })
      .from(marketplaceDriverProfiles)
      .where(eq(marketplaceDriverProfiles.status, "active")),
  ]);
  const orders = storedOrders.filter(isProductionVisibleOrder);
  const rides = storedRides.filter(isProductionVisibleRide);
  const [reportPayments, reportRefunds] = await Promise.all([
    db.select().from(marketplacePaymentAttempts),
    db.select().from(marketplaceRefunds),
  ]);
  const financialReport = pricingReport([
    ...orders.map((order) => ({
      id: order.id, createdAt: order.createdAt, type: "order" as const, customerId: order.customerId, paymentId: order.paymentId,
      serviceCents: Math.round(Number(order.total) * 100),
      commissionCents: Math.round(Number(order.commission) * 100),
      courierCommissionCents: unpackOrderItems(order.items).metadata?.courierCommissionCents ?? 0,
    })),
    ...rides.map((ride) => ({
      id: ride.id, createdAt: ride.createdAt, type: "ride" as const, customerId: ride.customerId, paymentId: ride.paymentId,
      serviceCents: Math.round(Number(ride.fare) * 100),
      commissionCents: Math.round(Number(ride.commission) * 100), courierCommissionCents: 0,
    })),
  ], reportPayments, reportRefunds);
  let reportMode: "test" | "live" = "test";
  try {
    reportMode = getActiveStripeMode();
  } catch {
    // A misconfigured LIVE flag must not hide the dashboard; fall back to TEST figures.
  }
  const modeFigures = financialReport[reportMode];
  const approvedDriverIds = new Set(driverProfiles.map(profile => profile.driverId));
  const productionDrivers = driverAccounts.filter(
    (account) =>
      account.status === "active" &&
      approvedDriverIds.has(account.driverId) &&
      !seededDriverIds.has(account.driverId),
  );
  const values = [
    ...orders.map((order) => ({
      total: Number(order.total),
      commission: Number(order.commission) +
        (unpackOrderItems(order.items).metadata?.courierCommissionCents ?? 0) / 100,
      createdAt: order.createdAt,
      active: Boolean(order.paymentId) && order.paymentStatus === "paid" &&
        !["awaiting_payment", "cancelled", "rejected", "delivered", "completed"].includes(normalizeOrderStatus(order.status)),
      complete: ["delivered", "completed"].includes(
        normalizeOrderStatus(order.status),
      ),
    })),
    ...rides.map((ride) => ({
      total: Number(ride.fare),
      commission: Number(ride.commission),
      createdAt: ride.createdAt,
      active: Boolean(ride.paymentId) && ride.paymentStatus === "paid" &&
        !["awaiting_payment", "cancelled", "rejected", "trip completed", "completed"].includes(ride.status.toLowerCase()),
      complete: ["trip completed", "completed"].includes(
        ride.status.trim().toLowerCase(),
      ),
    })),
  ];
  const categoryCounts = {
    food: orders.filter((order) => order.kind === "food").length,
    pharmacy: orders.filter((order) => order.kind === "pharmacy").length,
    grocery: orders.filter((order) => order.kind === "grocery").length,
    parcel: orders.filter((order) => order.kind === "parcel").length,
    laundry: orders.filter((order) => order.kind === "laundry").length,
    trades: orders.filter((order) => order.kind === "trades").length,
    shopping: orders.filter((order) => order.kind === "shopping").length,
    rides: rides.length,
  };
  const grossMarketplaceValue = modeFigures.capturedServiceGrossCents / 100;
  const customerIds = new Set([
    ...orders.map((order) => order.customerId),
    ...rides.map((ride) => ride.customerId),
  ]);
  res.json({
    customers: customerIds.size,
    restaurants: approvedProviders.restaurants.length,
    pharmacies: approvedProviders.pharmacies.length,
    drivers: productionDrivers.length,
    foodOrders: categoryCounts.food,
    pharmacyOrders: categoryCounts.pharmacy,
    rides: rides.length,
    transactionValue: grossMarketplaceValue,
    categoryCounts,
    totalProviders:
      approvedProviders.restaurants.length +
      approvedProviders.pharmacies.length +
      approvedProviders.marketplaceProviders.length,
    totalTransactions: orders.length + rides.length,
    grossMarketplaceValue,
    commission,
    pricingVersion: createPricingSnapshot(commission).version,
    customerPlatformFee: quotedCustomerFee(null) / 100,
    // Flat figures cover the active Stripe mode only; TEST and LIVE are never summed.
    reportMode,
    capturedCommissionGross: modeFigures.capturedCommissionGrossCents / 100,
    customerFeeGross: modeFigures.customerFeeGrossCents / 100,
    customerRefunded: modeFigures.customerRefundedCents / 100,
    disputedGross: modeFigures.disputedGrossCents / 100,
    capturedTestCount: financialReport.test.capturedCount,
    capturedLiveCount: financialReport.live.capturedCount,
    excludedUnclassifiedPaymentCount: financialReport.excludedUnclassifiedPaymentCount,
    refundReconciliationPendingCount: modeFigures.refundReconciliationPendingCount,
    commissionEarned: modeFigures.capturedCommissionGrossCents / 100,
    courierCommissionEarned: modeFigures.capturedCourierCommissionGrossCents / 100,
    courierCommissionLabel: NABYA_COURIER_COMMISSION_LABEL,
    courierCommissionRatePercent: NABYA_COURIER_COMMISSION_RATE_PERCENT,
    activeRequests: values.filter((row) => row.active).length,
    completedTransactions: values.filter((row) => row.complete).length,
    revenue: modeFigures.serviceByPeriod,
  });
});

router.post("/admin/backfills/stage-2", async (req, res): Promise<void> => {
  const identity = await requireAdminIdentity(req, res);
  if (!identity) return;
  const apply = req.body?.apply === true;
  if (apply && req.body?.confirmation !== STAGE_2_CONFIRMATION) {
    res.status(400).json({
      error: `Explicit confirmation is required: ${STAGE_2_CONFIRMATION}`,
    });
    return;
  }

  const result = await db.transaction(async (tx) => {
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtextextended('nabya-marketplace-stage-2', 0))`,
    );
    const [driverProfiles, providerProfiles, driverAccounts, providerAccounts, orders, rides] =
      await Promise.all([
        tx.select({ id: marketplaceDriverProfiles.driverId }).from(marketplaceDriverProfiles),
        tx.select({ id: marketplaceProviderProfiles.providerId }).from(marketplaceProviderProfiles),
        tx.select({ id: marketplaceDriverAccounts.driverId }).from(marketplaceDriverAccounts),
        tx.select({ id: marketplaceProviderAccounts.providerId }).from(marketplaceProviderAccounts),
        tx
          .select({
            id: marketplaceOrders.id,
            canonicalId: marketplaceOrders.driverId,
            driver: marketplaceOrders.driver,
            providerId: marketplaceOrders.providerId,
          })
          .from(marketplaceOrders),
        tx
          .select({
            id: marketplaceRides.id,
            canonicalId: marketplaceRides.driverId,
            driver: marketplaceRides.driver,
          })
          .from(marketplaceRides),
      ]);
    const legacyId = (driver: unknown) => {
      const value = driver as { id?: unknown; driverId?: unknown } | null;
      const id = value?.id ?? value?.driverId;
      return typeof id === "string" ? id : null;
    };
    const plan = planStage2Backfill({
      existingDriverProfileIds: driverProfiles.map((row) => row.id),
      existingProviderProfileIds: providerProfiles.map((row) => row.id),
      driverAccountIds: driverAccounts.map((row) => row.id),
      providerAccountIds: providerAccounts.map((row) => row.id),
      orders: orders.map((row) => ({
        id: row.id,
        canonicalId: row.canonicalId,
        legacyId: legacyId(row.driver),
      })),
      rides: rides.map((row) => ({
        id: row.id,
        canonicalId: row.canonicalId,
        legacyId: legacyId(row.driver),
      })),
      orderProviderIds: orders.map((row) => row.providerId),
    });
    if (plan.blockers.length || !apply) {
      return { mode: "dry-run" as const, applied: false, plan };
    }

    for (const profile of historicalDriverProfiles) {
      await tx
        .insert(marketplaceDriverProfiles)
        .values({
          ...profile,
          serviceArea: "Sydney",
          contactEmail: `${profile.driverId}@historical.nabya.invalid`,
          contactPhone: "Not recorded",
          services: [...profile.services],
          available: false,
          transportRequirementsAcknowledged: false,
          status: "pending_review",
        })
        .onConflictDoNothing();
    }
    for (const profile of historicalProviderProfiles) {
      await tx
        .insert(marketplaceProviderProfiles)
        .values({
          ...profile,
          serviceArea: "Sydney",
          contactEmail: `${profile.providerId}@historical.nabya.invalid`,
          contactPhone: "Not recorded",
          isOpen: false,
          services: [...profile.services],
          offerings: [],
          pharmacyComplianceAcknowledged: false,
          professionalCategory: null,
          status: "pending_review",
        })
        .onConflictDoNothing();
    }
    for (const driver of historicalDriverProfiles) {
      await tx
        .update(marketplaceOrders)
        .set({ driverId: driver.driverId })
        .where(
          and(
            isNull(marketplaceOrders.driverId),
            sql`coalesce(${marketplaceOrders.driver}->>'id', ${marketplaceOrders.driver}->>'driverId') = ${driver.driverId}`,
          ),
        );
      await tx
        .update(marketplaceRides)
        .set({ driverId: driver.driverId })
        .where(
          and(
            isNull(marketplaceRides.driverId),
            sql`coalesce(${marketplaceRides.driver}->>'id', ${marketplaceRides.driver}->>'driverId') = ${driver.driverId}`,
          ),
        );
    }
    return { mode: "apply" as const, applied: true, plan };
  });

  if (result.plan.blockers.length) {
    res.status(409).json(result);
    return;
  }
  res.json(result);
});

router.patch("/settings/commission", async (req, res) => {
  if (!(await requireAdminIdentity(req, res))) return;
  const parsed = UpdateCommissionBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.flatten() });
    return;
  }
  if (process.env.NODE_ENV === "production" &&
      (parsed.data.confirmedProspective !== true || parsed.data.expectedCommission == null)) {
    res.status(409).json({ error: "Review and confirm the existing rate and prospective provider/ride change first" });
    return;
  }
  const settings = await db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext('settings:commission'))`);
    const [current] = await tx.select().from(marketplaceSettings)
      .where(eq(marketplaceSettings.id, "default"));
    if (parsed.data.expectedCommission != null &&
        Number(current?.commission ?? INITIAL_COMMISSION_PERCENT) !== parsed.data.expectedCommission) return null;
    const [updated] = await tx.insert(marketplaceSettings)
      .values({ id: "default", commission: String(parsed.data.commission) })
      .onConflictDoUpdate({
        target: marketplaceSettings.id,
        set: { commission: String(parsed.data.commission) },
      }).returning();
    return updated;
  });
  if (!settings) {
    res.status(409).json({ error: "Commission changed since review; refresh and review again" });
    return;
  }
  res.json({ commission: Number(settings.commission) });
});

router.get("/admin/service-readiness-audit", async (req, res) => {
  if (!(await requireAdminIdentity(req, res))) return;
  const mode = getActiveStripeMode();
  const [profiles, accounts, drivers, driverAccounts, activeLeads, readiness, catalog] = await Promise.all([
    db.select().from(marketplaceProviderProfiles),
    db.select().from(marketplaceProviderAccounts),
    db.select().from(marketplaceDriverProfiles),
    db.select().from(marketplaceDriverAccounts),
    db.select().from(marketplaceAcquisitionLeads).where(eq(marketplaceAcquisitionLeads.stage, "active")),
    getServiceReadiness(), getApprovedProviderCatalog(),
  ]);
  const accountByProvider = new Map(accounts.map(a => [a.providerId, a]));
  const courierByDriver = new Map(driverAccounts.map(a => [a.driverId, a]));
  const courierOwners = new Set(driverAccounts.map(a => a.clerkUserId));
  const providerOwners = new Set(accounts.map(a => a.clerkUserId));
  const listed = new Set([...catalog.restaurants, ...catalog.pharmacies, ...catalog.marketplaceProviders].map(p => p.id));
  const modeReady = (account: (typeof accounts)[number] | (typeof driverAccounts)[number] | undefined) =>
    mode === "test" ? isMarketplacePayoutReady(account) : Boolean(account && isMarketplacePayoutReady({
      ...account, stripeAccountId: account.stripeLiveAccountId,
      stripeAccountStatus: account.stripeLiveAccountStatus, stripeChargesEnabled: account.stripeLiveChargesEnabled,
      stripePayoutsEnabled: account.stripeLivePayoutsEnabled, stripeDetailsSubmitted: account.stripeLiveDetailsSubmitted,
    }));
  const operationalCouriers = drivers.filter(profile => {
    const account = courierByDriver.get(profile.driverId);
    const leads = activeLeads.filter(l => l.linkedDriverId === profile.driverId);
    return profile.status === "active" && profile.available && account && modeReady(account) &&
      leads.length === 1 && leads[0].linkedClerkUserId === account.clerkUserId && !providerOwners.has(account.clerkUserId);
  });
  const providerResults = await Promise.all(profiles.filter(p => !isAllowlistedTestDemoProvider(p) && !isHistoricalProviderProfileId(p.providerId)).map(async profile => {
    const account = accountByProvider.get(profile.providerId);
    const issues = providerOwnershipIssues(account, activeLeads.filter(l => l.linkedProviderId === profile.providerId).map(l => l.linkedClerkUserId), Boolean(account && courierOwners.has(account.clerkUserId)));
    if (profile.status !== "active") issues.push("Provider profile needs approval.");
    if (!profile.isOpen) issues.push("Provider is currently closed.");
    if (!modeReady(account)) issues.push(`Complete the provider's ${mode.toUpperCase()} payment-account setup.`);
    if (!profile.offerings.length) issues.push("Publish at least one offering.");
    if (profile.kind === "trades" && !profile.offerings.some(o => o.price > 0)) issues.push("Only quote enquiries are available; publish a positive booking fee for paid jobs.");
    if (profile.kind === "parcel" && !profile.offerings.some(o => parcelOfferingSize(o))) issues.push("Publish an unambiguous small, medium or large parcel offering.");
    if (profile.kind === "laundry") {
      try { await approvedLaundryCoverage(profile.providerId); }
      catch (error) {
        if (!(error instanceof PilotCoverageError)) throw error;
        issues.push("Save a current approved pickup and return area.");
      }
    }
    if (!listed.has(profile.providerId) && !issues.length) issues.push("Resolve the service's current eligibility or restriction before publishing.");
    return {service: profile.kind, id: profile.providerId, name: profile.name, status: profile.status,
      listedOfferings: profile.offerings.length, payoutSetupReady: modeReady(account), bookable: issues.length === 0, issues};
  }));
  const services = await Promise.all(MARKETPLACE_SERVICES.map(async service => {
    const configuredStatus = readiness.find(r => r.service === service)!.status;
    const providerRows = providerResults.filter(p => p.service === service).map(({service: _service, ...provider}) => provider);
    const courierChecks = service === "trades" ? [] : await Promise.all(operationalCouriers.filter(d => d.services.includes(service)).map(async driver =>
      !(await isSubjectServiceRestricted("driver", driver.driverId, service)) && await isCredentialServiceEligible("courier", driver.driverId, service)));
    const availableCouriers = courierChecks.filter(Boolean).length;
    const availableProviders = providerRows.filter(p => p.bookable).length;
    const issues: string[] = [];
    if (!serviceAcceptsBookings(configuredStatus)) issues.push("Service has not been enabled by an admin.");
    if (service !== "rides" && !availableProviders) issues.push("No provider has completed the booking setup.");
    if (service !== "trades" && !availableCouriers) issues.push("No available courier has completed the account and service setup.");
    return {service, configuredStatus, deliveryFee: service === "rides" ? null : 0,
      availableProviders, availableCouriers, providers: providerRows, issues};
  }));
  res.json({generatedAt: new Date().toISOString(), mode, productionVerified: false, services});
});

router.get("/admin/service-readiness", async (req, res) => {
  if (!(await requireAdminIdentity(req, res))) return;
  res.json({
    services: await getServiceReadiness(),
    statuses: SERVICE_READINESS_STATUSES,
  });
});

router.patch("/admin/service-readiness/:service", async (req, res) => {
  const identity = await requireAdminIdentity(req, res);
  if (!identity) return;
  const service = req.params.service;
  const status = req.body?.status;
  const reviewNotes =
    req.body?.reviewNotes === undefined || req.body?.reviewNotes === null
      ? null
      : typeof req.body.reviewNotes === "string" &&
          req.body.reviewNotes.length <= 2000
        ? req.body.reviewNotes
      : undefined;
  if (
    !isMarketplaceService(service) ||
    !isServiceReadinessStatus(status) ||
    reviewNotes === undefined
  ) {
    res.status(400).json({
      error:
        "A valid NABYA service, readiness status, and optional review notes are required",
    });
    return;
  }
  const [readiness] = await db
    .insert(marketplaceServiceReadiness)
    .values({
      service,
      status,
      reviewNotes,
      updatedByUserId: identity.userId,
      updatedAt: new Date(),
    })
    .onConflictDoUpdate({
      target: marketplaceServiceReadiness.service,
      set: {
        status,
        reviewNotes,
        updatedByUserId: identity.userId,
        updatedAt: new Date(),
      },
    })
    .returning();
  res.json({
    service: readiness.service,
    status: readiness.status,
    reviewNotes: readiness.reviewNotes,
    updatedAt: readiness.updatedAt.toISOString(),
  });
});

export default router;
