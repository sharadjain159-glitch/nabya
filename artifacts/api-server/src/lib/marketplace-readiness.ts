export type MarketplacePayoutAccount = {
  status: string;
  stripeAccountId: string | null;
  stripeAccountStatus: string;
  stripeChargesEnabled: boolean;
  stripePayoutsEnabled: boolean;
  stripeDetailsSubmitted: boolean;
  stripeLiveAccountId?: string | null;
  stripeLiveAccountStatus?: string;
  stripeLiveChargesEnabled?: boolean;
  stripeLivePayoutsEnabled?: boolean;
  stripeLiveDetailsSubmitted?: boolean;
};

export function isMarketplacePayoutReadyForMode(account: MarketplacePayoutAccount | null | undefined, mode: "test" | "live") {
  if (!account || mode === "test") return isMarketplacePayoutReady(account);
  return isMarketplacePayoutReady({ ...account, stripeAccountId: account.stripeLiveAccountId ?? null,
    stripeAccountStatus: account.stripeLiveAccountStatus ?? "not_started",
    stripeChargesEnabled: account.stripeLiveChargesEnabled === true,
    stripePayoutsEnabled: account.stripeLivePayoutsEnabled === true,
    stripeDetailsSubmitted: account.stripeLiveDetailsSubmitted === true });
}

/** Discovery/fulfilment use the configured checkout mode; stored financial
 * attempts retain their explicit mode independently of this setting. */
export function isMarketplacePayoutReadyForCurrentMode(account: MarketplacePayoutAccount | null | undefined) {
  return isMarketplacePayoutReadyForMode(account, process.env.NODE_ENV === "production" &&
    process.env.NABYA_LIVE_PAYMENTS_ENABLED === "true" ? "live" : "test");
}

export function isMarketplacePayoutReady(
  account: MarketplacePayoutAccount | null | undefined,
) {
  return Boolean(
    account &&
    account.status === "active" &&
    account.stripeAccountId &&
    account.stripeAccountStatus === "active" &&
    account.stripeChargesEnabled &&
    account.stripePayoutsEnabled &&
    account.stripeDetailsSubmitted,
  );
}

/** Ownership rules shared by customer discovery, operator access and admin setup checks. */
export function providerOwnershipIssues(
  account: { clerkUserId: string; status: string } | undefined,
  activeLeadOwners: Array<string | null>,
  conflictingCourierAccount: boolean,
): string[] {
  if (!account) return ["Provider account is not linked."];
  const issues: string[] = [];
  if (account.status !== "active")
    issues.push("Provider account is suspended.");
  if (
    activeLeadOwners.length !== 1 ||
    activeLeadOwners[0] !== account.clerkUserId
  ) {
    issues.push(
      "One active onboarding lead must match the provider account owner.",
    );
  }
  if (conflictingCourierAccount)
    issues.push(
      "Resolve the conflicting courier account before accepting provider work.",
    );
  return issues;
}
