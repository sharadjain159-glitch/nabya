/**
 * Phase 6 is an evidence policy, not a service launch switch.  A subject is
 * only evaluated against this map after a Phase 6 credential row has been
 * explicitly submitted for that subject/service.  Rows from the legacy
 * credential framework therefore keep the Phase 3 "no rows means eligible"
 * behaviour.
 *
 * The map intentionally contains policy names and not legal conclusions.  The
 * jurisdiction configuration is the place to add a state/territory variation
 * after it has been independently confirmed.
 */
import type { MARKETPLACE_CREDENTIAL_SERVICES } from "@workspace/db";

export type Phase6SubjectType = "provider" | "courier";
export type Phase6Service = (typeof MARKETPLACE_CREDENTIAL_SERVICES)[number];

export type Phase6Requirement = {
  id: string;
  label: string;
  /** Compatibility names for existing Phase 3 checklist vocabulary. */
  aliases?: readonly string[];
  subjectTypes: readonly Phase6SubjectType[];
  /** When true a current row must carry the applicable jurisdiction code. */
  jurisdictionRequired?: boolean;
  /** A requirement can be enabled/disabled per Australian jurisdiction. */
  applicableJurisdictions?: readonly string[];
  /** Used by trades to avoid treating one licence as covering every trade. */
  tradeCategories?: readonly string[];
};

export type Phase6ServicePolicy = {
  service: Phase6Service;
  requirements: readonly Phase6Requirement[];
};

const provider = ["provider"] as const;
const courier = ["courier"] as const;

export const AUSTRALIAN_JURISDICTION_CODES = [
  "NSW",
  "VIC",
  "QLD",
  "WA",
  "SA",
  "TAS",
  "ACT",
  "NT",
] as const;
const jurisdictional = AUSTRALIAN_JURISDICTION_CODES;
export type AustralianJurisdictionCode =
  (typeof AUSTRALIAN_JURISDICTION_CODES)[number];

export function isAustralianJurisdictionCode(value: string | undefined): value is AustralianJurisdictionCode {
  return Boolean(
    value &&
      AUSTRALIAN_JURISDICTION_CODES.includes(
        value.trim().toUpperCase() as AustralianJurisdictionCode,
      ),
  );
}

const foodRequirements = [
  { id: "food_business_registration", aliases: ["food_business_registration_verified"], label: "Food business registration or licence", subjectTypes: provider, jurisdictionRequired: true, applicableJurisdictions: jurisdictional },
  { id: "food_safety_supervision", aliases: ["food_safety_verified"], label: "Food safety supervision or certification", subjectTypes: provider, jurisdictionRequired: true, applicableJurisdictions: jurisdictional },
  { id: "allergen_information_acknowledgement", label: "Allergen information acknowledgement", subjectTypes: provider },
  { id: "temperature_control_acknowledgement", label: "Temperature control and safe handling acknowledgement", subjectTypes: provider },
  { id: "hygiene_safe_handling_acknowledgement", label: "Hygiene and safe food handling acknowledgement", subjectTypes: provider },
  { id: "safe_goods_handling", label: "Safe goods handling", subjectTypes: courier },
] as const;

const pharmacyRequirements = [
  { id: "pharmacy_business_legitimacy", aliases: ["pharmacy_licence_verified"], label: "Pharmacy or business legitimacy", subjectTypes: provider, jurisdictionRequired: true, applicableJurisdictions: jurisdictional },
  { id: "authorised_pharmacy_relationship", aliases: ["pharmacist_registration_verified"], label: "Authorised pharmacy/provider relationship", subjectTypes: provider, jurisdictionRequired: true, applicableJurisdictions: jurisdictional },
  { id: "otc_only_acknowledgement", aliases: ["pharmacy_otc_scope_verified"], label: "OTC-only acknowledgement", subjectTypes: provider },
  { id: "prohibited_prescription_workflow", label: "Prohibited prescription workflow acknowledgement", subjectTypes: provider },
  { id: "age_restricted_product_handling", label: "Age-restricted product handling", subjectTypes: provider },
  { id: "storage_handling_acknowledgement", aliases: ["pharmacy_insurance_verified"], label: "Storage and handling acknowledgement", subjectTypes: provider },
  { id: "pharmacy_delivery_protocol", label: "Pharmacy delivery protocol", subjectTypes: courier },
] as const;

const groceryRequirements = [
  { id: "restricted_prohibited_goods_acknowledgement", aliases: ["shopping_restricted_goods_controls_verified"], label: "Restricted and prohibited goods acknowledgement", subjectTypes: provider },
  { id: "age_restricted_product_handling", label: "Age-restricted product handling", subjectTypes: provider },
  { id: "substitutions_policy_acknowledgement", label: "Substitutions policy acknowledgement", subjectTypes: provider },
  { id: "food_handling_storage", label: "Food handling and storage", subjectTypes: provider },
  { id: "receipt_item_accuracy", label: "Receipt and item accuracy expectations", subjectTypes: provider },
  { id: "safe_goods_handling", label: "Safe goods handling", subjectTypes: courier },
] as const;

const parcelRequirements = [
  { id: "dangerous_prohibited_goods_declaration", aliases: ["parcel_prohibited_goods_controls_verified"], label: "Dangerous and prohibited goods declaration", subjectTypes: provider },
  { id: "restricted_item_acknowledgement", label: "Restricted item acknowledgement", subjectTypes: provider },
  { id: "proof_of_delivery_capability", label: "Proof-of-delivery capability", subjectTypes: provider },
  { id: "damaged_lost_parcel_incident_handling", label: "Damaged or lost parcel incident handling", subjectTypes: provider },
  { id: "chain_of_custody", label: "Chain-of-custody status where relevant", subjectTypes: provider },
  { id: "dangerous_goods_controls", label: "Dangerous goods controls", subjectTypes: courier },
] as const;

const laundryRequirements = [
  { id: "garment_handling_hygiene", aliases: ["laundry_premises_safety_verified"], label: "Garment handling and hygiene acknowledgement", subjectTypes: provider },
  { id: "loss_damage_process", label: "Loss and damage process acknowledgement", subjectTypes: provider },
  { id: "cleaning_method_disclosure", label: "Cleaning method disclosure", subjectTypes: provider },
  { id: "customer_special_instruction_handling", label: "Customer special-instruction handling", subjectTypes: provider },
  { id: "laundry_custody_controls", label: "Laundry custody controls", subjectTypes: courier },
] as const;

const tradeLicensedCategories = [
  "electrical",
  "plumbing",
  "gasfitting",
  "building",
  "refrigeration",
  "asbestos",
] as const;

const tradesRequirements = [
  {
    id: "trade_licence",
    aliases: ["trade_licence_verified"],
    label: "Trade-specific licence or registration",
    subjectTypes: provider,
    jurisdictionRequired: true,
    applicableJurisdictions: jurisdictional,
    tradeCategories: tradeLicensedCategories,
  },
  { id: "trade_insurance", aliases: ["trade_insurance_verified"], label: "Trade insurance", subjectTypes: provider, jurisdictionRequired: true, applicableJurisdictions: jurisdictional },
] as const;

const shoppingRequirements = [
  { id: "restricted_prohibited_goods_acknowledgement", aliases: ["shopping_restricted_goods_controls_verified"], label: "Restricted and prohibited goods acknowledgement", subjectTypes: provider },
  { id: "substitution_approval_expectations", label: "Substitution approval expectations", subjectTypes: provider },
  { id: "receipts_purchase_evidence", label: "Receipts and purchase evidence", subjectTypes: provider },
  { id: "age_restricted_product_handling", label: "Age-restricted goods handling", subjectTypes: provider },
  { id: "return_refund_evidence", label: "Return and refund evidence linkage", subjectTypes: provider },
  { id: "shopping_restricted_goods_controls", label: "Restricted goods controls", subjectTypes: courier },
] as const;

const ridesRequirements = [
  { id: "driver_licence", aliases: ["driver_licence_verified"], label: "Valid driver licence", subjectTypes: courier, jurisdictionRequired: true, applicableJurisdictions: jurisdictional },
  { id: "passenger_transport_accreditation", aliases: ["rideshare_accreditation_verified"], label: "Passenger transport or rideshare accreditation", subjectTypes: courier, jurisdictionRequired: true, applicableJurisdictions: jurisdictional },
  { id: "registration_ctp", aliases: ["rides_ctp_verified"], label: "Current registration and CTP", subjectTypes: courier, jurisdictionRequired: true, applicableJurisdictions: jurisdictional },
  { id: "rideshare_insurance", aliases: ["rideshare_insurance_verified"], label: "Appropriate rideshare insurance", subjectTypes: courier, jurisdictionRequired: true, applicableJurisdictions: jurisdictional },
  { id: "roadworthiness_inspection", aliases: ["rides_vehicle_inspection_verified"], label: "Roadworthiness or vehicle inspection", subjectTypes: courier, jurisdictionRequired: true, applicableJurisdictions: jurisdictional },
] as const;

export const MARKETPLACE_PHASE6_POLICY: Readonly<
  Record<Phase6Service, Phase6ServicePolicy>
> = {
  food: { service: "food", requirements: foodRequirements },
  rides: { service: "rides", requirements: ridesRequirements },
  pharmacy: { service: "pharmacy", requirements: pharmacyRequirements },
  grocery: { service: "grocery", requirements: groceryRequirements },
  parcel: { service: "parcel", requirements: parcelRequirements },
  laundry: { service: "laundry", requirements: laundryRequirements },
  trades: { service: "trades", requirements: tradesRequirements },
  shopping: { service: "shopping", requirements: shoppingRequirements },
};

/** Explicitly exported so legal/product configuration can alter applicability. */
export const PHASE6_JURISDICTION_APPLICABILITY = {
  food: jurisdictional,
  pharmacy: jurisdictional,
  trades: jurisdictional,
  rides: jurisdictional,
} as const;

function normalize(value: string | undefined) {
  return value?.trim().toLowerCase().replaceAll("-", "_").replaceAll(" ", "_") ?? "";
}

const TRADE_CATEGORY_ALIASES: Record<string, string> = {
  electrician: "electrical",
  electrical: "electrical",
  plumber: "plumbing",
  plumbing: "plumbing",
  gasfitter: "gasfitting",
  gas_fitter: "gasfitting",
  gasfitting: "gasfitting",
  builder: "building",
  building: "building",
  refrigeration: "refrigeration",
  refrigerant: "refrigeration",
  asbestos: "asbestos",
  cleaner: "cleaner",
  cleaning: "cleaner",
  gardener: "gardener",
  gardening: "gardener",
  painter: "painter",
  painting: "painter",
  handyman: "handyman",
};

/** Normalises legacy/display labels without treating unlicensed work as licensed. */
export function normalizeTradeCategory(value: string | undefined) {
  const normalized = normalize(value);
  return TRADE_CATEGORY_ALIASES[normalized] ?? (normalized || undefined);
}

export function phase6PolicyForService(service: string) {
  return MARKETPLACE_PHASE6_POLICY[service as Phase6Service] ?? null;
}

export function phase6RequirementsFor(
  service: string,
  subjectType: Phase6SubjectType,
  options: { jurisdictionCode?: string; tradeCategory?: string } = {},
) {
  const policy = phase6PolicyForService(service);
  if (!policy) return [];
  const jurisdiction = options.jurisdictionCode?.trim().toUpperCase();
  const tradeCategory = normalizeTradeCategory(options.tradeCategory);
  return policy.requirements.filter((requirement) => {
    if (!requirement.subjectTypes.includes(subjectType)) return false;
    if (
      jurisdiction &&
      requirement.applicableJurisdictions &&
      !requirement.applicableJurisdictions.includes(jurisdiction)
    ) {
      return false;
    }
    if (requirement.tradeCategories) {
      // An unknown trade category fails closed.  Once supplied, only the
      // explicitly configured licensed categories require this credential.
      return !tradeCategory || requirement.tradeCategories.some(
        (category) => normalize(category) === tradeCategory,
      );
    }
    return true;
  });
}

export function isPhase6Requirement(service: string, subjectType: Phase6SubjectType, requirementType: string) {
  return phase6RequirementsFor(service, subjectType).some(
    (requirement) =>
      requirement.id === requirementType ||
      requirement.aliases?.includes(requirementType),
  );
}