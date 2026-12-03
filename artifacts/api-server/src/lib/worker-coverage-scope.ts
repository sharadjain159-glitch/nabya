/**
 * Operational record of the Australian 2026 on-demand delivery order.
 *
 * This is intentionally read-only and does not enable any statutory payment
 * calculation. The later calculation workflow must consume this record and
 * obtain the required workplace-relations sign-off before changing that gate.
 */
export const WORKER_COVERAGE_SCOPE = {
  scopeId: "nabya-2026-on-demand-delivery",
  status: "approved_for_operational_classification",
  orderName:
    "Interim On-Demand Delivery Employee-Like Worker Minimum Standards Order",
  effectiveFrom: "2026-08-17T00:00:00.000Z",
  recordedAt: "2026-09-04T00:00:00.000Z",
  operatorFinding: {
    isDigitalLabourPlatformOperator: true,
    rationale:
      "NABYA is an online application that arranges or facilitates work between customers and contractors and processes marketplace payments.",
    operationalConsequence:
      "NABYA is treated as the platform operator for work that falls within the order; service providers remain independent businesses.",
  },
  employeeLikeWorkerTest: {
    description:
      "A contractor is in scope only when every gateway requirement is met and at least two of the listed employee-like factors apply.",
    gatewayRequirements: [
      "Party to a services contract as an individual or an eligible individual behind a body corporate, trust or partnership.",
      "Performs all or most of the work under that services contract.",
      "Performs work using, or arranged or facilitated using, a digital labour platform.",
      "Does not perform that work as an employee.",
      "The services contract has the required constitutional connection.",
    ],
    qualifyingFactors: [
      "Low bargaining power in negotiations about the services contract.",
      "Pay that is the same as or less than an employee would receive.",
      "Little authority over how the work is performed.",
    ],
    minimumQualifyingFactors: 2,
  },
  categoryTreatment: [
    {
      category: "food",
      status: "covered_when_order_conditions_met",
      rule:
        "Food ordered through the app, collected from the selling business, and delivered immediately or as soon as possible after acceptance.",
    },
    {
      category: "grocery",
      status: "covered_when_order_conditions_met",
      rule:
        "Grocery items purchased from a supermarket through the app, collected or selected as required, and delivered immediately or as soon as possible after acceptance.",
    },
    {
      category: "pharmacy",
      status: "excluded_by_default",
      rule:
        "NABYA pharmacy work is OTC/general pharmacy goods, not food, drinks, alcohol or grocery items purchased from a supermarket. Reclassify only if the actual item and delivery facts satisfy the order.",
    },
    {
      category: "parcel",
      status: "excluded",
      rule:
        "Parcel transport is not delivery of the order's consumables or supermarket grocery items.",
    },
    {
      category: "laundry",
      status: "excluded",
      rule:
        "Laundry collection and return is not delivery of the order's consumables or supermarket grocery items.",
    },
    {
      category: "shopping",
      status: "conditional_by_item",
      rule:
        "Shopping is covered only when the actual items are order-defined consumables or supermarket groceries and the immediate-delivery conditions are met; NABYA's non-grocery shopping catalog is excluded.",
    },
  ],
  mixedEarningsPeriodPolicy: {
    rule:
      "Apply the coverage test across each earnings period, not to a worker or category for all time. A period is potentially covered only when the worker mainly performs covered food, drink, alcohol or supermarket-grocery delivery work.",
    recording:
      "Tag each engagement by its actual item and delivery facts, retain covered and non-covered earnings and engaged time separately, and do not infer coverage from the worker's selected services.",
    ambiguity:
      "The public guidance does not prescribe a numeric mainly threshold. Mixed periods that cannot be resolved from the approved evidence remain pending review and are not used for statutory calculations.",
  },
  calculationGate: {
    statutoryCalculationsEnabled: false,
    reason:
      "This scope record establishes classification only. Rate, floor and top-up calculations remain record-only until a separate workplace-relations and operational approval confirms the period test, item-level evidence, and all applicable obligations.",
  },
  sources: [
    {
      title: "Fair Work Commission — Minimum standards order and decision made",
      url: "https://www.fwc.gov.au/about-us/news-and-media/news/minimum-standards-order-and-decision-made",
      accessedOn: "2026-09-04",
    },
    {
      title: "Fair Work Ombudsman — Minimum standards for on-demand delivery workers",
      url: "https://www.fairwork.gov.au/find-help-for/regulated-workers/minimum-standards-for-on-demand-delivery-workers",
      accessedOn: "2026-09-04",
    },
    {
      title: "Fair Work Ombudsman — Employee-like workers",
      url: "https://www.fairwork.gov.au/find-help-for/regulated-workers/employee-like-workers",
      accessedOn: "2026-09-04",
    },
    {
      title: "Fair Work Commission — Interim order text",
      url: "https://www.fwc.gov.au/documents/sites/ms2024-1/ms2024-3-order-mso-11-08-2026.pdf",
      accessedOn: "2026-09-04",
    },
  ],
} as const;

export type WorkerCoverageScope = typeof WORKER_COVERAGE_SCOPE;