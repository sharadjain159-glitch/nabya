type LiveRecipientReview = {
  decision: string;
  serviceScopes: string[];
  checklist: string[];
  reason: string;
};

export type LiveRecipientEligibilityFacts = {
  recipientType: "provider" | "courier";
  resourceService: string;
  owner: {
    status: string;
    subjectId: string;
    clerkUserId: string;
    stripeLiveAccountId: string | null;
    stripeAccountId: string | null;
  };
  profile: {
    status: string;
    kind?: string;
    services?: string[];
    isOpen?: boolean;
    available?: boolean;
  } | null;
  acquisitionLead: {
    stage: string;
    category: string;
    linkedClerkUserId: string | null;
    linkedProviderId: string | null;
    linkedDriverId: string | null;
    driverEligibilityApprovedAt?: Date | null;
  } | null;
  latestReview: LiveRecipientReview | null;
  serviceLaunchStatus: string | null;
  isServiceRestricted: boolean;
  hasCurrentRequiredCredentials: boolean;
  isHistoricalRecipient: boolean;
};

const TEST_OR_DEMO_CHECKLIST_MARKER = /test_demo|sandbox_test|test\/demo|test\/sandbox/i;
const TEST_OR_DEMO_REASON_MARKER = /^\s*\[(?:TEST\/DEMO|TEST\/SANDBOX)/i;

export function liveRecipientIneligibility(
  facts: LiveRecipientEligibilityFacts,
): string | null {
  const { owner, profile, acquisitionLead, latestReview } = facts;
  const liveAccountId = owner.stripeLiveAccountId?.trim();
  if (
    owner.status !== "active" ||
    !owner.subjectId ||
    !owner.clerkUserId ||
    !liveAccountId ||
    !liveAccountId.startsWith("acct_") ||
    liveAccountId === owner.stripeAccountId
  ) {
    return "live_recipient_not_eligible";
  }
  if (
    !profile ||
    profile.status !== "active" ||
    (facts.recipientType === "provider"
      ? profile.kind !== facts.resourceService || profile.isOpen !== true
      : !profile.services?.includes(facts.resourceService) ||
        profile.available !== true)
  ) {
    return "live_recipient_not_eligible";
  }
  if (
    !acquisitionLead ||
    acquisitionLead.stage !== "active" ||
    (facts.recipientType === "provider" && acquisitionLead.category !== facts.resourceService) ||
    acquisitionLead.linkedClerkUserId !== owner.clerkUserId ||
    (facts.recipientType === "provider"
      ? acquisitionLead.linkedProviderId !== owner.subjectId
      : acquisitionLead.linkedDriverId !== owner.subjectId ||
        !acquisitionLead.driverEligibilityApprovedAt)
  ) {
    return "live_recipient_not_eligible";
  }
  if (
    !latestReview ||
    latestReview.decision !== "approve" ||
    !latestReview.serviceScopes.includes(facts.resourceService) ||
    latestReview.checklist.some((item) => TEST_OR_DEMO_CHECKLIST_MARKER.test(item)) ||
    TEST_OR_DEMO_REASON_MARKER.test(latestReview.reason)
  ) {
    return "live_recipient_not_eligible";
  }
  if (
    facts.serviceLaunchStatus !== "active" ||
    facts.isServiceRestricted ||
    !facts.hasCurrentRequiredCredentials ||
    facts.isHistoricalRecipient
  ) {
    return "live_recipient_not_eligible";
  }
  return null;
}

function objectAt(value: unknown, key: string): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const child = (value as Record<string, unknown>)[key];
  return child && typeof child === "object" && !Array.isArray(child)
    ? child as Record<string, unknown>
    : undefined;
}

function capabilityStatus(account: Record<string, unknown>, path: string[]) {
  let current: unknown = account;
  for (const key of path) {
    if (!current || typeof current !== "object" || Array.isArray(current)) return null;
    current = (current as Record<string, unknown>)[key];
  }
  return current && typeof current === "object" && !Array.isArray(current)
    ? (current as Record<string, unknown>).status
    : null;
}

function hasNoOutstandingRequirements(account: Record<string, unknown>) {
  const requirements = objectAt(account, "requirements");
  if (!requirements || requirements.disabled_reason) return false;
  if ("entries" in requirements) {
    if (!Array.isArray(requirements.entries)) return false;
    const summary = objectAt(requirements, "summary");
    if (!summary) return false;
    const deadline = objectAt(summary, "minimum_deadline");
    if (summary.minimum_deadline != null && !deadline) return false;
    if (deadline && deadline.status !== "eventually_due") return false;
    if (deadline?.time !== undefined && (typeof deadline.time !== "string" ||
        !Number.isFinite(Date.parse(deadline.time)) || Date.parse(deadline.time) <= Date.now())) return false;
    return requirements.entries.every(entry => {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) return false;
      const row = entry as Record<string, unknown>;
      return deadline?.status === "eventually_due" &&
        objectAt(row, "minimum_deadline")?.status === "eventually_due" &&
        Array.isArray(row.errors) && row.errors.length === 0 && row.awaiting_action_from === "user";
    });
  }
  for (const key of ["currently_due", "past_due", "pending_verification"]) {
    const value = requirements[key];
    if (value !== undefined && (!Array.isArray(value) || value.length > 0)) {
      return false;
    }
  }
  return Array.isArray(requirements.currently_due) &&
    Array.isArray(requirements.past_due);
}

/**
 * LIVE recipient capability is verified from a just-retrieved Stripe object,
 * never from the sandbox account ID or cached readiness columns.
 */
export function isLiveStripeRecipientReady(
  account: Record<string, unknown>,
  expectedAccountId: string,
) {
  const identity = objectAt(account, "identity");
  const appliedConfigurations = account.applied_configurations;
  return (
    account.id === expectedAccountId &&
    (account.closed == null || account.closed === false) &&
    account.livemode === true &&
    typeof identity?.country === "string" &&
    identity.country.toUpperCase() === "AU" &&
    Array.isArray(appliedConfigurations) &&
    appliedConfigurations.includes("recipient") &&
    capabilityStatus(account, [
      "configuration",
      "recipient",
      "capabilities",
      "stripe_balance",
      "stripe_transfers",
    ]) === "active" &&
    capabilityStatus(account, [
      "configuration",
      "recipient",
      "capabilities",
      "stripe_balance",
      "payouts",
    ]) === "active" &&
    hasNoOutstandingRequirements(account)
  );
}

export function stripeModeMarkerMatches(
  livemode: unknown,
  mode: "test" | "live",
) {
  return typeof livemode === "boolean" && livemode === (mode === "live");
}

export function stripeAttemptModeMatches(
  attemptMode: string | null | undefined,
  webhookMode: "test" | "live",
  objectLivemode?: unknown,
) {
  return (
    (attemptMode === "test" || attemptMode === "live") &&
    attemptMode === webhookMode &&
    (attemptMode === "live"
      ? stripeModeMarkerMatches(objectLivemode, "live")
      : objectLivemode === undefined ||
        stripeModeMarkerMatches(objectLivemode, "test"))
  );
}

export function stripeDestinationMatches(
  expectedAccountId: string,
  actualAccountId: unknown,
) {
  return Boolean(
    expectedAccountId &&
      typeof actualAccountId === "string" &&
      actualAccountId === expectedAccountId,
  );
}
