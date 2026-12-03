import type {
  marketplaceProviderProfiles,
  marketplaceProviderAccounts,
  marketplaceAcquisitionLeads,
} from "@workspace/db";
import { isMarketplacePayoutReady } from "./marketplace-readiness";
import { isHistoricalProviderProfileId } from "./marketplace-stage2-backfill";

type Profile = typeof marketplaceProviderProfiles.$inferSelect;
type Account = typeof marketplaceProviderAccounts.$inferSelect;
type Lead = typeof marketplaceAcquisitionLeads.$inferSelect;

export function providerReviewState(
  profile: Profile,
  owner: Account | undefined,
  leads: Lead[],
  conflictingCourier: boolean,
  mode: "test" | "live",
) {
  const lead = leads.length === 1 ? leads[0] : undefined;
  const ownershipIssues: string[] = [];
  if (isHistoricalProviderProfileId(profile.providerId))
    ownershipIssues.push(
      "Historical demo profiles cannot be activated. Create an owned provider application.",
    );
  if (!owner)
    ownershipIssues.push("Link this profile to its provider account.");
  if (owner && owner.status !== "active")
    ownershipIssues.push("The provider ownership account is suspended.");
  if (!lead)
    ownershipIssues.push(
      "Exactly one onboarding application must be linked to this provider.",
    );
  if (lead && owner && lead.linkedClerkUserId !== owner.clerkUserId)
    ownershipIssues.push(
      "The application and provider account have different owners.",
    );
  if (lead && lead.category !== profile.kind)
    ownershipIssues.push(
      "The application service does not match this provider.",
    );
  if (conflictingCourier)
    ownershipIssues.push(
      "This account also owns a courier profile. Resolve the ownership conflict first.",
    );
  const ready = isMarketplacePayoutReady(
    mode === "test"
      ? owner
      : owner
        ? {
            ...owner,
            stripeAccountId: owner.stripeLiveAccountId,
            stripeAccountStatus: owner.stripeLiveAccountStatus,
            stripeChargesEnabled: owner.stripeLiveChargesEnabled,
            stripePayoutsEnabled: owner.stripeLivePayoutsEnabled,
            stripeDetailsSubmitted: owner.stripeLiveDetailsSubmitted,
          }
        : undefined,
  );
  const pending = ["pending_review", "pending_compliance"].includes(
    profile.status,
  );
  const blockers = [...ownershipIssues];
  if (pending && lead?.stage !== "under_review")
    blockers.push("Start an admin review before approving this application.");
  if (profile.status === "active" && lead?.stage !== "active")
    blockers.push(
      "The application is not active. Return this provider to review and approve it to restore the linked activation.",
    );
  if (!ready)
    blockers.push(
      `The provider must complete Stripe ${mode === "test" ? "sandbox" : "LIVE"} onboarding in Account → payment setup.`,
    );
  return {
    stage: lead?.stage ?? null,
    blockers,
    approvalReady: pending && blockers.length === 0,
    rejectionReady:
      pending && ownershipIssues.length === 0 && lead?.stage === "under_review",
    canStartReview: ownershipIssues.length === 0,
    canSuspend: profile.status === "active" && ownershipIssues.length === 0,
    paymentSetup: {
      mode,
      ready,
      connected: Boolean(
        mode === "test" ? owner?.stripeAccountId : owner?.stripeLiveAccountId,
      ),
      status:
        (mode === "test"
          ? owner?.stripeAccountStatus
          : owner?.stripeLiveAccountStatus) ?? "not_started",
    },
  };
}
