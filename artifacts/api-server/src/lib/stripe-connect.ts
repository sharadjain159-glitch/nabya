import { logger } from "./logger";
import { financialFailureCode } from "./financial-diagnostics";
import { randomUUID } from "node:crypto";
import { provisionStripeAccount, AccountProvisioningError } from "./stripe-account-provisioning";
import { freezeCheckoutAllocation, FINANCIAL_ALLOCATION_POLICY } from "./checkout-allocation";
import { reserveCheckoutRecipient, CheckoutRecipientError } from "./checkout-recipient-reservation";
import { reconcileStripeTaxWebhook, requireGenuineCheckoutAccounting } from "./stripe-tax-webhook";
import { isProvablyUnpayableAttempt, NEVER_CREATED_FAILURE_CODE } from "./stale-checkout-attempts";
import { paymentStripeMode, paymentEventFamily, paymentEventMatches, verifiedWebhookSignature } from "./stripe-verification";
import { and, desc, eq, inArray, isNull, ne, or, sql } from "drizzle-orm";
import {
  db,
  pool,
  marketplaceAcquisitionLeads,
  marketplaceDriverAccounts,
  marketplaceDriverProfiles,
  marketplaceOnboardingReviews,
  marketplaceOrders,
  marketplacePaymentAttempts,
  marketplacePaymentDisputes,
  marketplacePaymentEvents,
  marketplacePayouts,
  marketplaceProviderAccounts,
  marketplaceProviderProfiles,
  marketplaceRefunds,
  marketplaceRides,
  marketplaceServiceReadiness,
} from "@workspace/db";
import type { PaymentResource, PaymentResourceType } from "./marketplace-payments";
import {
  calculateStripeCheckoutAmounts,
  findPaymentResource,
  NABYA_COURIER_COMMISSION_LABEL,
  PLATFORM_COURIER_SETTLEMENT_POLICY,
  PARCEL_COMPLETION_SETTLEMENT_POLICY,
} from "./marketplace-payments";
import { isMarketplacePayoutReady } from "./marketplace-readiness";
import { isSubjectServiceRestricted } from "./marketplace-phase5";
import {
  credentialRowsForSubject,
  isCredentialServiceEligible,
  phase6RequirementsSatisfied,
} from "./marketplace-credentials";
import {
  isHistoricalDriverProfileId,
  isHistoricalProviderProfileId,
} from "./marketplace-stage2-backfill";
import { flagIfOrphanedAfterPayment } from "./orphaned-payments";
import { checkoutReturnUrls } from "./checkout-return-urls";
import { trustedOnboardingReturnUrl } from "./onboarding-return-urls";
import { capturePurchase } from "./conversions";
import { recordConnectedBankPayout } from "./bank-payout-evidence";
import {
  stripeAttemptModeMatches,
  stripeDestinationMatches,
  isLiveStripeRecipientReady,
  liveRecipientIneligibility,
  stripeModeMarkerMatches,
} from "./stripe-live-eligibility";

export type StripeObject = Record<string, unknown>;
type ConnectedOwner =
  | { type: "provider"; ownerId: string; resourceId: string; accountId: string | null; row: typeof marketplaceProviderAccounts.$inferSelect }
  | { type: "courier"; ownerId: string; resourceId: string; accountId: string | null; row: typeof marketplaceDriverAccounts.$inferSelect };
export type StripeMode = "test" | "live";
export { stripeModeMarkerMatches } from "./stripe-live-eligibility";
// Validated implementation capability; new LIVE checkout still requires the
// explicit production flag and current service/recipient/Stripe eligibility.
const LIVE_FINANCIAL_PATHS_VALIDATED = true;
export function isLiveFinancialModeEnabled(): boolean {
  return LIVE_FINANCIAL_PATHS_VALIDATED &&
    process.env.NODE_ENV === "production" && process.env.NABYA_LIVE_PAYMENTS_ENABLED === "true";
}

/** Call before reserving or changing financial records, not only before POST. */
export function assertStripeFinancialMode(mode: StripeMode) {
  if (mode === "live") getStripeSecret(mode);
}

const STRIPE_API_BASE_URL = "https://api.stripe.com";
// Stripe can prune idempotency keys after 24 hours. Leave a margin so an
// ambiguous Session POST is never repeated under a potentially new key.
const CHECKOUT_RETRY_WINDOW_MS = 23 * 60 * 60 * 1000;
const STRIPE_ACCOUNT_RETRIEVE_INCLUDES = [
  "configuration.recipient",
  "identity",
  "requirements",
] as const;
export class StripeConnectError extends Error {
  statusCode: number;
  code: string;
  // Set only after receiving an actual Stripe HTTP error response.
  stripeResponseStatus?: number;
  stripeErrorType?: string;
  stripeRequestId?: string;

  constructor(message: string, statusCode = 400, code = "stripe_connect_error") {
    super(message);
    this.name = "StripeConnectError";
    this.statusCode = statusCode;
    this.code = code;
  }
}

export function getActiveStripeMode(): StripeMode {
  if (process.env.NABYA_LIVE_PAYMENTS_ENABLED !== "true") return "test";
  if (process.env.NODE_ENV !== "production") {
    throw new StripeConnectError("Live payments can only be enabled in production", 503, "live_mode_environment_invalid");
  }
  if (!LIVE_FINANCIAL_PATHS_VALIDATED) {
    throw new StripeConnectError("Live payment preparation is incomplete", 503, "live_payment_readiness_required");
  }
  return "live";
}

function connectStripeMode(): StripeMode {
  if (process.env.NABYA_LIVE_ONBOARDING_ENABLED !== "true") return getActiveStripeMode();
  if (process.env.NODE_ENV !== "production") throw new StripeConnectError("LIVE onboarding requires production", 503, "live_mode_environment_invalid");
  return "live";
}

function getStripeSecret(mode: StripeMode, purpose: "financial" | "onboarding" = "financial") {
  const onboardingOnly = purpose === "onboarding" && process.env.NODE_ENV === "production" &&
    process.env.NABYA_LIVE_ONBOARDING_ENABLED === "true";
  if (mode === "live" && !onboardingOnly && !LIVE_FINANCIAL_PATHS_VALIDATED) {
    throw new StripeConnectError("Live payment preparation is incomplete", 503, "live_payment_readiness_required");
  }
  if (mode === "live" && !onboardingOnly && process.env.NODE_ENV !== "production") {
    throw new StripeConnectError("Live Stripe operations are disabled", 503, "live_payments_disabled");
  }
  const secret = mode === "live"
    ? process.env.STRIPE_LIVE_SECRET_KEY
    : process.env.STRIPE_SECRET_KEY;
  if (!secret) {
    throw new StripeConnectError(
      `Stripe ${mode} secret key is not configured`,
      503,
      "stripe_secret_key_missing",
    );
  }
  const expectedPrefix = mode === "live" ? "sk_live_" : "sk_test_";
  if (!secret.startsWith(expectedPrefix)) {
    throw new StripeConnectError(
      `Only Stripe ${mode} secret keys are allowed`,
      503,
      "stripe_secret_key_invalid",
    );
  }
  return secret;
}

export async function stripeRequest(
  path: string,
  options: { method?: string; body?: Record<string, unknown>; idempotencyKey?: string; mode?: StripeMode; connectedAccountId?: string } = {},
) {
  const mode = options.mode ?? "test";
  const secret = getStripeSecret(mode);
  return performStripeRequest(path, options, secret);
}

// The independent onboarding switch can access only account creation, account
// retrieval and hosted account links. It cannot reach any financial endpoint.
export async function stripeOnboardingRequest(path: string, options: Parameters<typeof stripeRequest>[1] = {}) {
  const method = options.method ?? "GET";
  const allowed = method === "POST" && ["/v2/core/accounts", "/v1/account_links"].includes(path) ||
    method === "GET" && /^\/v2\/core\/accounts\/acct_[A-Za-z0-9_]+(?:\?[^#]*)?$/.test(path);
  if (!allowed) throw new StripeConnectError("Unsupported onboarding operation", 403, "onboarding_operation_forbidden");
  return performStripeRequest(path, options, getStripeSecret(options.mode ?? "test", "onboarding"));
}

async function performStripeRequest(path: string, options: NonNullable<Parameters<typeof stripeRequest>[1]>, secret: string) {
  const mode = options.mode ?? "test";
  const useJson = path.startsWith("/v2/");
  const body = options.body
    ? useJson
      ? JSON.stringify(options.body)
      : new URLSearchParams(
          Object.entries(options.body).flatMap(([key, value]) => {
            if (value === undefined || value === null) return [];
            return [[key, String(value)]];
          }),
        ).toString()
    : undefined;
  const response = await fetch(`${STRIPE_API_BASE_URL}${path}`, {
    method: options.method ?? "GET",
    headers: {
      Authorization: `Bearer ${secret}`,
      ...(options.connectedAccountId ? { "Stripe-Account": options.connectedAccountId } : {}),
      "Content-Type": useJson
        ? "application/json"
        : "application/x-www-form-urlencoded",
      ...(useJson ? { "Stripe-Version": "2026-08-26.preview" } : {}),
      ...(options.idempotencyKey
        ? { "Idempotency-Key": options.idempotencyKey }
        : {}),
    },
    body,
  });
  const raw = await response.text();
  let payload: StripeObject = {};
  try {
    payload = raw ? (JSON.parse(raw) as StripeObject) : {};
  } catch {
    payload = { raw };
  }
  if (!response.ok) {
    const error = payload.error as StripeObject | undefined;
    const failure = new StripeConnectError(
      `Stripe request failed with HTTP ${response.status}`,
      response.status >= 500 ? 502 : response.status,
      typeof error?.code === "string" && /^[a-z0-9_]{1,80}$/.test(error.code)
        ? error.code : "stripe_request_failed",
    );
    failure.stripeResponseStatus = response.status;
    failure.stripeErrorType = typeof error?.type === "string" ? error.type : undefined;
    const requestId = response.headers.get("request-id");
    failure.stripeRequestId = requestId && /^req_[A-Za-z0-9]{1,100}$/.test(requestId) ? requestId : undefined;
    throw failure;
  }
  if (
    (typeof payload.livemode === "boolean" &&
      !stripeModeMarkerMatches(payload.livemode, mode)) ||
    (mode === "live" && payload.livemode === undefined &&
      !["list", "balance_transaction", "transfer_reversal", "refund", "account_link"].includes(String(payload.object)))
  ) {
    throw new StripeConnectError(
      `Stripe returned an object for the wrong ${mode} environment`,
      503,
      mode === "test" ? "stripe_live_mode_disabled" : "stripe_mode_mismatch",
    );
  }
  return payload;
}

function stripeAccountRetrievePath(accountId: string) {
  const query = new URLSearchParams();
  STRIPE_ACCOUNT_RETRIEVE_INCLUDES.forEach((include, index) => {
    query.set(`include[${index}]`, include);
  });
  return `/v2/core/accounts/${encodeURIComponent(accountId)}?${query.toString()}`;
}

function nestedObject(parent: StripeObject | undefined, key: string) {
  const value = parent?.[key];
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as StripeObject)
    : undefined;
}

function capabilityIsActive(capability: StripeObject | undefined) {
  return capability?.status === "active";
}

function accountReadiness(account: StripeObject) {
  const requirements = (account.requirements as StripeObject | undefined) ?? {};
  const currentlyDue = Array.isArray(requirements.currently_due)
    ? requirements.currently_due
    : [];
  const disabledReason = requirements.disabled_reason;
  const configuration = nestedObject(account, "configuration");
  const recipient = nestedObject(configuration, "recipient");
  const recipientCapabilities = nestedObject(recipient, "capabilities");
  const recipientBalance = nestedObject(recipientCapabilities, "stripe_balance");
  const recipientTransfersActive = capabilityIsActive(
    nestedObject(recipientBalance, "stripe_transfers"),
  );
  const recipientPayoutsActive = capabilityIsActive(
    nestedObject(recipientBalance, "payouts"),
  );
  const merchant = nestedObject(configuration, "merchant");
  const merchantCapabilities = nestedObject(merchant, "capabilities");
  const merchantBalance = nestedObject(merchantCapabilities, "stripe_balance");
  const merchantPaymentsActive = capabilityIsActive(
    nestedObject(merchantCapabilities, "card_payments"),
  );
  const merchantPayoutsActive = capabilityIsActive(
    nestedObject(merchantBalance, "payouts"),
  );
  const appliedConfigurations = Array.isArray(account.applied_configurations)
    ? account.applied_configurations
    : [];
  const recipientReady =
    appliedConfigurations.includes("recipient") && recipientTransfersActive;
  const chargesEnabled =
    account.charges_enabled === true ||
    merchantPaymentsActive ||
    recipientReady;
  const payoutsEnabled =
    account.payouts_enabled === true ||
    merchantPayoutsActive ||
    recipientPayoutsActive ||
    recipientReady;
  const detailsSubmitted =
    account.details_submitted === true || recipientReady;
  const restricted = Boolean(disabledReason ||
    (Array.isArray(requirements.past_due) && requirements.past_due.length > 0));
  const active = account.livemode === true
    ? isLiveStripeRecipientReady(account, String(account.id))
    : !restricted &&
    ((chargesEnabled && payoutsEnabled && currentlyDue.length === 0) ||
      recipientReady);

  return {
    status: restricted ? "restricted" : active ? "active" : "pending",
    chargesEnabled,
    payoutsEnabled,
    detailsSubmitted,
  };
}

function requirementsSnapshot(account: StripeObject) {
  const requirements = account.requirements;
  return requirements && typeof requirements === "object" ? requirements : null;
}

async function persistOwnerStripeState(owner: ConnectedOwner, account: StripeObject, mode: StripeMode = "test") {
  if (!stripeModeMarkerMatches(account.livemode, mode) ||
      (owner.accountId && account.id !== owner.accountId)) {
    throw new StripeConnectError("Connected account mode or ownership mismatch", 409, "stripe_mode_mismatch");
  }
  const readiness = accountReadiness(account);
  const values = {
    stripeAccountId: typeof account.id === "string" ? account.id : owner.accountId,
    stripeCountry:
      typeof (account.identity as StripeObject | undefined)?.country === "string"
        ? ((account.identity as StripeObject).country as string).toUpperCase()
        : owner.row.stripeCountry,
    stripeAccountStatus: readiness.status,
    stripeChargesEnabled: readiness.chargesEnabled,
    stripePayoutsEnabled: readiness.payoutsEnabled,
    stripeDetailsSubmitted: readiness.detailsSubmitted,
    stripeRequirements: requirementsSnapshot(account),
    updatedAt: new Date(),
  };
  if (mode === "live") {
    const liveValues = {
      stripeLiveAccountId: values.stripeAccountId,
      stripeLiveAccountStatus: values.stripeAccountStatus,
      stripeLiveChargesEnabled: values.stripeChargesEnabled,
      stripeLivePayoutsEnabled: isLiveStripeRecipientReady(account, String(account.id)),
      stripeLiveDetailsSubmitted: values.stripeDetailsSubmitted,
      stripeLiveRequirements: values.stripeRequirements,
      updatedAt: new Date(),
    };
    const table = owner.type === "provider" ? marketplaceProviderAccounts : marketplaceDriverAccounts;
    await db.update(table).set(liveValues).where(eq(table.clerkUserId, owner.ownerId));
    return { ...values, stripePayoutsEnabled: liveValues.stripeLivePayoutsEnabled };
  }
  if (owner.type === "provider") {
    await db
      .update(marketplaceProviderAccounts)
      .set(values)
      .where(eq(marketplaceProviderAccounts.clerkUserId, owner.ownerId));
  } else {
    await db
      .update(marketplaceDriverAccounts)
      .set(values)
      .where(eq(marketplaceDriverAccounts.clerkUserId, owner.ownerId));
  }
  return values;
}

async function findOwnerForUser(userId: string): Promise<ConnectedOwner | null> {
  const [provider] = await db
    .select()
    .from(marketplaceProviderAccounts)
    .where(eq(marketplaceProviderAccounts.clerkUserId, userId));
  if (provider) {
    return {
      type: "provider",
      ownerId: userId,
      resourceId: provider.providerId,
      accountId: provider.stripeAccountId,
      row: provider,
    };
  }
  const [courier] = await db
    .select()
    .from(marketplaceDriverAccounts)
    .where(eq(marketplaceDriverAccounts.clerkUserId, userId));
  if (courier) {
    return {
      type: "courier",
      ownerId: userId,
      resourceId: courier.driverId,
      accountId: courier.stripeAccountId,
      row: courier,
    };
  }
  return null;
}

export async function getStripeOwnerForUser(userId: string) {
  return findOwnerForUser(userId);
}

export async function getStripeOwnerStatus(userId: string) {
  const mode = connectStripeMode();
  const storedOwner = await findOwnerForUser(userId);
  const owner = storedOwner && mode === "live"
    ? { ...storedOwner, accountId: storedOwner.row.stripeLiveAccountId }
    : storedOwner;
  if (!owner) return null;
  if (!owner.accountId) {
    return {
      type: owner.type,
      resourceId: owner.resourceId,
      stripeAccountId: null,
      status: "not_started",
      chargesEnabled: false,
      payoutsEnabled: false,
      detailsSubmitted: false,
      requirements: null,
    };
  }
  const account = await stripeOnboardingRequest(stripeAccountRetrievePath(owner.accountId), { mode });
  const persisted = await persistOwnerStripeState(owner, account, mode);
  return {
    type: owner.type,
    resourceId: owner.resourceId,
    stripeAccountId: persisted.stripeAccountId,
    status: persisted.stripeAccountStatus,
    chargesEnabled: persisted.stripeChargesEnabled,
    payoutsEnabled: persisted.stripePayoutsEnabled,
    detailsSubmitted: persisted.stripeDetailsSubmitted,
    requirements: persisted.stripeRequirements,
  };
}

function validUrl(value: unknown) {
  return trustedOnboardingReturnUrl(value, {
    nodeEnv: process.env.NODE_ENV,
    replitDomains: process.env.REPLIT_DOMAINS,
  });
}

async function createOrGetConnectedAccount(owner: ConnectedOwner, mode: StripeMode = "test") {
  if (owner.accountId) {
    return stripeOnboardingRequest(stripeAccountRetrievePath(owner.accountId), { mode });
  }
  if (mode === "live") {
    if (owner.row.status !== "active") throw new StripeConnectError("Active ownership is required", 403, "ownership_required");
    const profile = owner.type === "provider"
      ? (await db.select().from(marketplaceProviderProfiles).where(eq(marketplaceProviderProfiles.providerId, owner.resourceId)))[0]
      : (await db.select().from(marketplaceDriverProfiles).where(eq(marketplaceDriverProfiles.driverId, owner.resourceId)))[0];
    if (!profile || profile.status === "rejected" || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(profile.contactEmail))
      throw new StripeConnectError("Complete your provider or courier application before Stripe setup", 409, "onboarding_profile_required");
    try {
      const account = await provisionStripeAccount({ ownerType: owner.type, ownerId: owner.ownerId,
        resourceId: owner.resourceId, mode, body: {
          contact_email: profile.contactEmail, display_name: profile.name,
          dashboard: "express", defaults: { responsibilities: { fees_collector: "application", losses_collector: "application" } },
          identity: { country: "AU" },
          configuration: { recipient: { capabilities: { stripe_balance: { stripe_transfers: { requested: true } } } } },
          include: ["configuration.recipient", "identity", "requirements"],
        } }, stripeOnboardingRequest);
      await persistOwnerStripeState(owner, account, mode);
      return account;
    } catch (error) {
      if (error instanceof AccountProvisioningError) throw new StripeConnectError(error.message, error.statusCode, error.code);
      throw error;
    }
  }
  const body: Record<string, unknown> = {
    contact_email: "nabya-accounts-v2-test@example.com",
    display_name: owner.type === "provider" ? `NABYA provider ${owner.resourceId}` : `NABYA courier ${owner.resourceId}`,
    dashboard: "express",
    defaults: {
      responsibilities: {
        fees_collector: "application",
        losses_collector: "application",
      },
    },
    identity: {
      country: "AU",
      entity_type: owner.type === "provider" ? "company" : "individual",
    },
    configuration: {
      recipient: {
        capabilities: {
          stripe_balance: { stripe_transfers: { requested: true } },
        },
      },
    },
    include: ["configuration.recipient", "identity", "requirements"],
  };
  const account = await stripeRequest("/v2/core/accounts", {
    method: "POST",
    body,
    idempotencyKey: `nabya-connect-account-${owner.type}-${owner.resourceId}`,
  });
  await persistOwnerStripeState(owner, account);
  return account;
}

export async function createStripeOnboardingLink(
  userId: string,
  returnUrlInput: unknown,
  refreshUrlInput: unknown,
) {
  const mode = connectStripeMode();
  const storedOwner = await findOwnerForUser(userId);
  const owner = storedOwner && mode === "live"
    ? { ...storedOwner, accountId: storedOwner.row.stripeLiveAccountId }
    : storedOwner;
  if (!owner) throw new StripeConnectError("No provider or courier ownership is registered for this account", 403, "ownership_required");
  if (owner.row.status !== "active") throw new StripeConnectError("Active ownership is required", 403, "ownership_required");
  const returnUrl = validUrl(returnUrlInput);
  const refreshUrl = validUrl(refreshUrlInput);
  if (!returnUrl || !refreshUrl) {
    throw new StripeConnectError("Secure, trusted return and refresh URLs are required", 400, "invalid_redirect_url");
  }
  const account = await createOrGetConnectedAccount(owner, mode);
  const accountId = typeof account.id === "string" ? account.id : owner.accountId;
  if (!accountId) throw new StripeConnectError("Stripe did not return a connected account ID", 502);
  const link = await stripeOnboardingRequest("/v1/account_links", {
    mode,
    method: "POST",
    body: {
      account: accountId,
      type: "account_onboarding",
      return_url: returnUrl,
      refresh_url: refreshUrl,
    },
    idempotencyKey: `nabya-connect-link-${owner.type}-${owner.resourceId}-${randomUUID()}`,
  });
  if (typeof link.url !== "string") {
    throw new StripeConnectError("Stripe did not return an onboarding link", 502);
  }
  const onboardingUrl = new URL(link.url);
  if (onboardingUrl.protocol !== "https:" || onboardingUrl.hostname !== "connect.stripe.com") {
    throw new StripeConnectError("Stripe returned an invalid onboarding destination", 502, "invalid_redirect_url");
  }
  return {
    type: owner.type,
    resourceId: owner.resourceId,
    stripeAccountId: accountId,
    url: onboardingUrl.toString(),
    status: accountReadiness(account).status,
  };
}

function transferGroup(resource: PaymentResource) {
  return `nabya_${resource.type}_${resource.id}`;
}

async function eligibleParcelCourier(driverId?: string, mode: StripeMode = "test", resource?: PaymentResource) {
  const candidates = await db
    .select({
      profile: marketplaceDriverProfiles,
      account: marketplaceDriverAccounts,
    })
    .from(marketplaceDriverProfiles)
    .innerJoin(
      marketplaceDriverAccounts,
      eq(marketplaceDriverAccounts.driverId, marketplaceDriverProfiles.driverId),
    )
    .where(
      and(
        driverId
          ? eq(marketplaceDriverProfiles.driverId, driverId)
          : undefined,
        eq(marketplaceDriverProfiles.status, "active"),
        eq(marketplaceDriverProfiles.available, true),
        eq(marketplaceDriverAccounts.status, "active"),
      ),
    )
    .orderBy(desc(marketplaceDriverProfiles.createdAt));

  if (!candidates.length) return undefined;
  const [activeLeads, providerRoles] = await Promise.all([
    db.select({ driverId: marketplaceAcquisitionLeads.linkedDriverId, ownerId: marketplaceAcquisitionLeads.linkedClerkUserId })
      .from(marketplaceAcquisitionLeads).where(and(
        inArray(marketplaceAcquisitionLeads.linkedDriverId, candidates.map(c => c.profile.driverId)),
        eq(marketplaceAcquisitionLeads.stage, "active"),
      )),
    db.select({ ownerId: marketplaceProviderAccounts.clerkUserId }).from(marketplaceProviderAccounts)
      .where(inArray(marketplaceProviderAccounts.clerkUserId, candidates.map(c => c.account.clerkUserId))),
  ]);
  const leadOwners = new Map<string, Array<string | null>>();
  for (const lead of activeLeads) {
    if (!lead.driverId) continue;
    const owners = leadOwners.get(lead.driverId) ?? [];
    owners.push(lead.ownerId);
    leadOwners.set(lead.driverId, owners);
  }
  const conflictingOwners = new Set(providerRoles.map(p => p.ownerId));
  for (const candidate of candidates) {
    const owners = leadOwners.get(candidate.profile.driverId) ?? [];
    if (
      owners.length !== 1 || owners[0] !== candidate.account.clerkUserId ||
      conflictingOwners.has(candidate.account.clerkUserId) ||
      isHistoricalDriverProfileId(candidate.profile.driverId) ||
      !candidate.profile.services.includes("parcel") ||
      (mode === "test" && !isMarketplacePayoutReady(candidate.account)) ||
      (await isSubjectServiceRestricted(
        "driver",
        candidate.profile.driverId,
        "parcel",
      )) ||
      !(await isCredentialServiceEligible(
        "courier",
        candidate.profile.driverId,
        "parcel",
      ))
    ) {
      continue;
    }
    if (mode === "live") {
      if (!resource) throw new StripeConnectError("LIVE courier selection requires its owned quote", 500, "live_courier_quote_required");
      try {
        await liveDestinationAccountFor(resource, candidate.profile.driverId);
      } catch (error) {
        if (error instanceof StripeConnectError && error.statusCode >= 400 && error.statusCode < 500) continue;
        throw error;
      }
    }
    return candidate;
  }
  return undefined;
}

async function reserveParcelCourier(resource: PaymentResource, mode: StripeMode = "test") {
  if (resource.assignedDriverId) {
    return eligibleParcelCourier(resource.assignedDriverId, mode, resource);
  }
  const candidate = await eligibleParcelCourier(undefined, mode, resource);
  if (!candidate) return undefined;

  const [reserved] = await db
    .update(marketplaceOrders)
    .set({ driverId: candidate.profile.driverId })
    .where(
      and(
        eq(marketplaceOrders.id, resource.id),
        eq(marketplaceOrders.kind, "parcel"),
        eq(marketplaceOrders.status, "awaiting_payment"),
        isNull(marketplaceOrders.driverId),
        isNull(marketplaceOrders.driver),
      ),
    )
    .returning({ driverId: marketplaceOrders.driverId });
  if (reserved?.driverId === candidate.profile.driverId) {
    resource.assignedDriverId = candidate.profile.driverId;
    return candidate;
  }

  const refreshed = await findPaymentResource("order", resource.id);
  if (!refreshed?.assignedDriverId) return undefined;
  resource.assignedDriverId = refreshed.assignedDriverId;
  return eligibleParcelCourier(refreshed.assignedDriverId, mode, refreshed);
}

async function destinationAccountFor(resource: PaymentResource, mode: StripeMode = "test") {
  if (resource.type === "ride") return null;
  if (resource.serviceKind === "parcel") {
    const courier = await reserveParcelCourier(resource, mode);
    if (!courier) {
      throw new StripeConnectError(
        mode === "test"
          ? "No eligible Parcel courier has completed Stripe sandbox onboarding"
          : "No eligible Parcel courier has completed verified Stripe LIVE onboarding",
        409,
        "recipient_not_ready",
      );
    }
    return mode === "live"
      ? liveDestinationAccountFor(resource, courier.profile.driverId)
      : courier.account.stripeAccountId;
  }
  if (mode === "live") return liveDestinationAccountFor(resource);
  const account =
    resource.type === "order"
      ? (
          await db
            .select()
            .from(marketplaceProviderAccounts)
            .where(eq(marketplaceProviderAccounts.providerId, resource.providerId!))
        )[0]
      : (
          await db
            .select()
            .from(marketplaceDriverAccounts)
            .where(eq(marketplaceDriverAccounts.driverId, resource.assignedDriverId!))
        )[0];
  if (!account || !isMarketplacePayoutReady(account)) {
    throw new StripeConnectError(
      `The ${resource.type === "order" ? "provider" : "driver"} has not completed Stripe sandbox onboarding`,
      409,
      "recipient_not_ready",
    );
  }
  return account.stripeAccountId;
}

async function hasCurrentLiveCredentials(
  subjectType: "provider" | "courier",
  subjectId: string,
  service: string,
  tradeCategory?: string,
) {
  const rows = await credentialRowsForSubject(subjectType, subjectId);
  const currentServiceRows = rows.filter(
    (row) =>
      row.service === service &&
      row.frameworkVersion === "phase6" &&
      row.lifecycle !== "superseded",
  );
  return (
    currentServiceRows.length > 0 &&
    phase6RequirementsSatisfied(currentServiceRows, subjectType, service, {
      tradeCategory,
    })
  );
}

export async function liveDestinationAccountFor(
  resource: PaymentResource,
  courierSubjectId?: string,
  purpose: "checkout" | "settlement" = "checkout",
) {
  const completedPayout = purpose === "settlement" && resource.paymentId && resource.paymentStatus === "paid" &&
    ["delivered", "completed", "trip completed"].includes(resource.lifecycleStatus.trim().toLowerCase());
  if (purpose === "settlement" && !completedPayout) throw new StripeConnectError("A completed paid booking is required", 409, "settlement_review_required");
  if ((!resource.serviceKind && resource.type !== "ride")) {
    throw new StripeConnectError(
      "LIVE checkout is not enabled for this payment resource",
      503,
      "live_checkout_resource_unsupported",
    );
  }

  const serviceKind = resource.type === "ride" ? "rides" : resource.serviceKind!;
  const isCourierRecipient = resource.type === "ride" || resource.serviceKind === "parcel" || !!courierSubjectId;
  const subjectId = isCourierRecipient
    ? courierSubjectId ?? resource.assignedDriverId
    : resource.providerId;
  if (!subjectId) {
    throw new StripeConnectError(
      "A currently eligible LIVE recipient is required",
      409,
      "live_recipient_not_eligible",
    );
  }

  let ownerRow:
    | typeof marketplaceDriverAccounts.$inferSelect
    | typeof marketplaceProviderAccounts.$inferSelect
    | undefined;
  let profileRow:
    | typeof marketplaceDriverProfiles.$inferSelect
    | typeof marketplaceProviderProfiles.$inferSelect
    | undefined;
  let leads: (typeof marketplaceAcquisitionLeads.$inferSelect)[] = [];
  let reviews: (typeof marketplaceOnboardingReviews.$inferSelect)[] = [];
  let serviceLaunchStatus: string | null = null;
  if (isCourierRecipient) {
    const [owners, profiles, leadRows, reviewRows, readinessRows] =
      await Promise.all([
        db
          .select()
          .from(marketplaceDriverAccounts)
          .where(eq(marketplaceDriverAccounts.driverId, subjectId))
          .limit(1),
        db
          .select()
          .from(marketplaceDriverProfiles)
          .where(eq(marketplaceDriverProfiles.driverId, subjectId))
          .limit(1),
        db
          .select()
          .from(marketplaceAcquisitionLeads)
          .where(
            and(
              eq(marketplaceAcquisitionLeads.linkedDriverId, subjectId),
              eq(marketplaceAcquisitionLeads.stage, "active"),
            ),
          )
          .limit(2),
        db
          .select()
          .from(marketplaceOnboardingReviews)
          .where(
            and(
              eq(marketplaceOnboardingReviews.subjectType, "courier"),
              eq(marketplaceOnboardingReviews.subjectId, subjectId),
            ),
          )
          .orderBy(
            desc(marketplaceOnboardingReviews.createdAt),
            desc(marketplaceOnboardingReviews.id),
          )
          .limit(1),
        db
          .select({ status: marketplaceServiceReadiness.status })
          .from(marketplaceServiceReadiness)
          .where(eq(marketplaceServiceReadiness.service, serviceKind))
          .limit(1),
      ]);
    ownerRow = owners[0];
    profileRow = profiles[0];
    leads = leadRows;
    reviews = reviewRows;
    serviceLaunchStatus = readinessRows[0]?.status ?? null;
  } else {
    const [owners, profiles, leadRows, reviewRows, readinessRows] =
      await Promise.all([
        db
          .select()
          .from(marketplaceProviderAccounts)
          .where(eq(marketplaceProviderAccounts.providerId, subjectId))
          .limit(1),
        db
          .select()
          .from(marketplaceProviderProfiles)
          .where(eq(marketplaceProviderProfiles.providerId, subjectId))
          .limit(1),
        db
          .select()
          .from(marketplaceAcquisitionLeads)
          .where(
            and(
              eq(marketplaceAcquisitionLeads.linkedProviderId, subjectId),
              eq(marketplaceAcquisitionLeads.stage, "active"),
            ),
          )
          .limit(2),
        db
          .select()
          .from(marketplaceOnboardingReviews)
          .where(
            and(
              eq(marketplaceOnboardingReviews.subjectType, "provider"),
              eq(marketplaceOnboardingReviews.subjectId, subjectId),
            ),
          )
          .orderBy(
            desc(marketplaceOnboardingReviews.createdAt),
            desc(marketplaceOnboardingReviews.id),
          )
          .limit(1),
        db
          .select({ status: marketplaceServiceReadiness.status })
          .from(marketplaceServiceReadiness)
          .where(eq(marketplaceServiceReadiness.service, serviceKind))
          .limit(1),
      ]);
    ownerRow = owners[0];
    profileRow = profiles[0];
    leads = leadRows;
    reviews = reviewRows;
    serviceLaunchStatus = readinessRows[0]?.status ?? null;
  }
  const lead = leads.length === 1 ? leads[0] : null;
  const reviewRow = reviews[0];
  const serviceSubjectType = isCourierRecipient ? "courier" : "provider";
  const providerProfile =
    !isCourierRecipient && profileRow
      ? (profileRow as typeof marketplaceProviderProfiles.$inferSelect)
      : null;
  const courierProfile =
    isCourierRecipient && profileRow
      ? (profileRow as typeof marketplaceDriverProfiles.$inferSelect)
      : null;
  const hasCurrentRequiredCredentials = await hasCurrentLiveCredentials(
    serviceSubjectType,
    subjectId,
    serviceKind,
    providerProfile?.kind === "trades"
      ? providerProfile.professionalCategory ?? undefined
      : undefined,
  );
  const isServiceRestricted = await isSubjectServiceRestricted(
    isCourierRecipient ? "driver" : "provider",
    subjectId,
    serviceKind,
  );
  const ineligibility = liveRecipientIneligibility({
    recipientType: isCourierRecipient ? "courier" : "provider",
    resourceService: serviceKind,
    owner: {
      status: ownerRow?.status ?? "",
      subjectId: isCourierRecipient
        ? (ownerRow as typeof marketplaceDriverAccounts.$inferSelect | undefined)?.driverId ?? ""
        : (ownerRow as typeof marketplaceProviderAccounts.$inferSelect | undefined)?.providerId ?? "",
      clerkUserId: ownerRow?.clerkUserId ?? "",
      stripeLiveAccountId: ownerRow?.stripeLiveAccountId ?? null,
      stripeAccountId: ownerRow?.stripeAccountId ?? null,
    },
    profile: profileRow
      ? isCourierRecipient
        ? {
            status: courierProfile!.status,
            services: courierProfile!.services,
            available: completedPayout ? true : courierProfile!.available,
          }
        : {
            status: providerProfile!.status,
            kind: providerProfile!.kind,
            isOpen: completedPayout ? true : providerProfile!.isOpen,
          }
      : null,
    acquisitionLead: lead
      ? {
          stage: lead.stage,
          category: lead.category,
          linkedClerkUserId: lead.linkedClerkUserId,
          linkedProviderId: lead.linkedProviderId,
          linkedDriverId: lead.linkedDriverId,
          driverEligibilityApprovedAt: lead.driverEligibilityApprovedAt,
        }
      : null,
    latestReview: reviewRow
      ? {
          decision: reviewRow.decision,
          serviceScopes: reviewRow.serviceScopes,
          checklist: reviewRow.checklist,
          reason: reviewRow.reason,
        }
      : null,
    serviceLaunchStatus,
    isServiceRestricted,
    hasCurrentRequiredCredentials,
    isHistoricalRecipient: isCourierRecipient
      ? isHistoricalDriverProfileId(subjectId)
      : isHistoricalProviderProfileId(subjectId),
  });
  if (ineligibility || !ownerRow?.stripeLiveAccountId) {
    throw new StripeConnectError(
      "A currently approved, service-eligible LIVE recipient is required",
      409,
      "live_recipient_not_eligible",
    );
  }

  // This is deliberately a fresh LIVE API read for each checkout request.
  // Cached TEST readiness and persisted LIVE snapshots are never sufficient.
  const account = await stripeRequest(
    stripeAccountRetrievePath(ownerRow.stripeLiveAccountId),
    { mode: "live" },
  );
  if (!isLiveStripeRecipientReady(account, ownerRow.stripeLiveAccountId)) {
    throw new StripeConnectError(
      "The LIVE Stripe recipient is not currently eligible for Australian transfers and payouts",
      409,
      "live_recipient_not_ready",
    );
  }
  const readiness = accountReadiness(account);
  const liveState = {
    stripeLiveAccountStatus: "active" as const,
    stripeLiveChargesEnabled: readiness.chargesEnabled,
    stripeLivePayoutsEnabled: true,
    stripeLiveDetailsSubmitted: true,
    stripeLiveRequirements: requirementsSnapshot(account),
    updatedAt: new Date(),
  };
  if (isCourierRecipient) {
    await db
      .update(marketplaceDriverAccounts)
      .set(liveState)
      .where(eq(marketplaceDriverAccounts.driverId, subjectId));
  } else {
    await db
      .update(marketplaceProviderAccounts)
      .set(liveState)
      .where(eq(marketplaceProviderAccounts.providerId, subjectId));
  }
  return ownerRow.stripeLiveAccountId;
}

/** Cancel only when every known attempt is provably unpayable. Checkout reserves
 * under the resource lock; webhook/reconciliation changes use the payment lock.
 * Stripe uncertainty deliberately leaves both the draft and financial history intact.
 */
export async function cancelUnpaidDraft(type: PaymentResourceType, id: string, customerId: string) {
  return db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`${type}:${id}`}))`);
    const table = type === "order" ? marketplaceOrders : marketplaceRides;
    const [resource] = await tx.select().from(table).where(and(eq(table.id, id), eq(table.customerId, customerId)));
    if (!resource) throw new StripeConnectError("Draft not found", 404, "resource_not_found");
    const review = () => new StripeConnectError(
      "Payment outcome requires admin review. The draft has not been cancelled and no refund has been issued.",
      409, "cancellation_review_required",
    );
    if (["paid", "refunded", "partially_refunded", "disputed"].includes(resource.paymentStatus)) throw review();
    if (resource.status === "cancelled") return resource;
    if (resource.status !== "awaiting_payment") throw review();
    const attempts = await tx.select().from(marketplacePaymentAttempts).where(and(
      eq(marketplacePaymentAttempts.resourceType, type), eq(marketplacePaymentAttempts.resourceId, id),
    )).orderBy(marketplacePaymentAttempts.id);
    if (resource.paymentId && !attempts.some(a => a.id === resource.paymentId)) throw review();
    for (const initial of attempts) {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`payment:${initial.id}`}))`);
      const [attempt] = await tx.select().from(marketplacePaymentAttempts).where(eq(marketplacePaymentAttempts.id, initial.id));
      if (!attempt || attempt.customerId !== customerId ||
          ["paid", "refunded", "partially_refunded", "disputed"].includes(attempt.status) ||
          ["succeeded", "captured"].includes(attempt.captureStatus)) throw review();
      if (!attempt.stripeCheckoutSessionId) {
        if (isProvablyUnpayableAttempt(attempt)) continue;
        throw review();
      }
      if (attempt.stripeMode !== "test" && attempt.stripeMode !== "live") throw review();
      const mode = attempt.stripeMode;
      try {
        const path = `/v1/checkout/sessions/${encodeURIComponent(attempt.stripeCheckoutSessionId)}`;
        let session = await stripeRequest(path, { mode });
        const matches = (value: StripeObject) => value.id === attempt.stripeCheckoutSessionId &&
          stripeModeMarkerMatches(value.livemode, mode) && value.payment_status === "unpaid";
        if (!matches(session)) throw review();
        if (session.status === "open") {
          session = await stripeRequest(`${path}/expire`, { mode, method: "POST",
            idempotencyKey: `cancel-draft:${attempt.id}` });
        }
        if (!matches(session) || session.status !== "expired") throw review();
        const intentId = stripeObjectId(session.payment_intent) ?? attempt.stripePaymentIntentId;
        if (intentId) {
          const intent = await stripeRequest(`/v1/payment_intents/${encodeURIComponent(intentId)}`, { mode });
          if (intent.id !== intentId || !stripeModeMarkerMatches(intent.livemode, mode) || intent.status !== "canceled") throw review();
        }
      } catch {
        throw review();
      }
    }
    const [updated] = await tx.update(table).set({ status: "cancelled" }).where(and(
      eq(table.id, id), eq(table.status, "awaiting_payment"),
      eq(table.paymentStatus, resource.paymentStatus),
    )).returning();
    if (!updated) throw review();
    return updated;
  });
}

export async function createStripeCheckout(
  resourceType: PaymentResourceType,
  resourceId: string,
  customerId: string,
  idempotencyKey: string,
  successUrlInput: unknown,
  cancelUrlInput: unknown,
) {
  if (process.env.NABYA_NEW_PAYMENTS_PAUSED === "true") throw new StripeConnectError("New payments are temporarily unavailable", 503, "new_payments_paused");
  const mode = getActiveStripeMode();
  if (!idempotencyKey || idempotencyKey.length > 255) {
    throw new StripeConnectError("A bounded idempotency key is required", 400, "invalid_idempotency_key");
  }
  const resource = await findPaymentResource(resourceType, resourceId);
  if (!resource) throw new StripeConnectError("Payment resource not found", 404, "resource_not_found");
  if (resource.customerId !== customerId) throw new StripeConnectError("Payment ownership does not match the signed-in customer", 403, "ownership_required");
  if (resource.lifecycleStatus !== "awaiting_payment") throw new StripeConnectError("Checkout is only available for an active unpaid draft", 409, "checkout_draft_required");
  if (resource.paymentStatus === "paid") throw new StripeConnectError("This resource has already been paid", 409, "already_paid");
  if (resource.type === "order" && resource.serviceKind === "trades" && resource.amountCents <= 0) {
    throw new StripeConnectError("A published positive booking or call-out fee is required. Send a quote enquiry instead.", 409, "trade_booking_fee_required");
  }
  let liveDestinationAccountId: string | null = null;
  let liveRideRecipientAccountId: string | null = null;
  let liveCourierRecipientAccountId: string | null = null;
  const parcelHeld = resource.type === "order" && resource.serviceKind === "parcel" &&
    resource.deliverySettlementPolicy === PARCEL_COMPLETION_SETTLEMENT_POLICY;
  const nominateCourier = async () => {
    try { return await reserveCheckoutRecipient(resource, liveDestinationAccountFor); }
    catch (error) {
      if (error instanceof CheckoutRecipientError) throw new StripeConnectError(error.message, error.statusCode, error.code);
      throw error;
    }
  };
  if (mode === "live" && resource.type === "ride") {
    // Keep platform-charged rides separate from provider destination charges.
    // A real nominated driver must pass fresh LIVE eligibility before collection.
    liveRideRecipientAccountId = await nominateCourier();
  }
  if (mode === "live" && resource.type === "order" && resource.serviceKind !== "parcel") {
    const deliveryFeeCents = resource.deliveryFeeCents;
    if (typeof deliveryFeeCents !== "number" || !Number.isSafeInteger(deliveryFeeCents) || deliveryFeeCents < 0) {
      throw new StripeConnectError("The stored delivery allocation is unavailable", 409, "delivery_snapshot_required");
    }
    if (deliveryFeeCents > 0) {
      liveCourierRecipientAccountId = await nominateCourier();
    }
  }
  const [priorQuoteAttempt] = await db.select().from(marketplacePaymentAttempts)
    .where(and(
      eq(marketplacePaymentAttempts.resourceType, resourceType),
      eq(marketplacePaymentAttempts.resourceId, resourceId),
      eq(marketplacePaymentAttempts.customerId, customerId),
    )).orderBy(marketplacePaymentAttempts.createdAt).limit(1);
  if (priorQuoteAttempt && (paymentStripeMode(priorQuoteAttempt) !== mode ||
      priorQuoteAttempt.currency !== "aud" || priorQuoteAttempt.amountCents < resource.amountCents)) {
    throw new StripeConnectError("Existing quote payment mode or amount requires review; create a new quote instead of mixing modes", 409, "quote_payment_conflict");
  }
  const originalCustomerFee = priorQuoteAttempt
    ? priorQuoteAttempt.amountCents - resource.amountCents : undefined;
  if (resource.pricingSnapshot && originalCustomerFee !== undefined &&
      originalCustomerFee !== resource.pricingSnapshot.customerPlatformFeeCents) {
    throw new StripeConnectError("Existing payment does not match its quoted fee", 409, "quote_payment_conflict");
  }
  const amounts = calculateStripeCheckoutAmounts(resource, originalCustomerFee);
  const orderAllocation = (() => {
    if (resource.type !== "order") return null;
    const providerEarned = resource.providerEarningsCents;
    const courierEarned = resource.driverEarningsCents;
    if (parcelHeld) {
      const retained = resource.courierCommissionCents;
      if (providerEarned !== 0 || resource.commissionCents !== 0 || !Number.isSafeInteger(courierEarned) ||
          courierEarned < 0 || !Number.isSafeInteger(retained) || retained! + courierEarned !== resource.amountCents) {
        throw new StripeConnectError("Parcel courier entitlement does not match its transport quote", 409, "order_accounting_invalid");
      }
      return { providerEarned, courierEarned, nabyaCourierCommissionCents: retained,
        legacyUnallocatedDeliveryCents: undefined };
    }
    if (
      typeof providerEarned !== "number" ||
      !Number.isSafeInteger(providerEarned) ||
      !Number.isSafeInteger(courierEarned) ||
      providerEarned < 0 ||
      courierEarned < 0
    ) {
      throw new StripeConnectError(
        "Order earnings must be valid integer cents",
        409,
        "order_accounting_invalid",
      );
    }
    const platformFundsCourier =
      resource.deliverySettlementPolicy === PLATFORM_COURIER_SETTLEMENT_POLICY;
    const quotedCourierCommission = resource.courierCommissionCents;
    const deliveryFee = resource.deliveryFeeCents ?? -1;
    // Historical direct-destination leftovers were not retained by NABYA.
    const legacyUnallocatedDeliveryCents =
      amounts.providerAmountCents - providerEarned - courierEarned;
    const nabyaCourierCommissionCents = quotedCourierCommission ??
      (platformFundsCourier ? deliveryFee - courierEarned : undefined);
    if (
      (platformFundsCourier
        ? (nabyaCourierCommissionCents ?? -1)
        : legacyUnallocatedDeliveryCents) < 0 ||
      (quotedCourierCommission !== undefined &&
        (!Number.isSafeInteger(quotedCourierCommission) ||
          quotedCourierCommission + courierEarned !== deliveryFee)) ||
      (platformFundsCourier &&
        (resource.serviceKind === "parcel" ||
          providerEarned !== amounts.providerAmountCents ||
          (quotedCourierCommission === undefined &&
            courierEarned !== Math.round(deliveryFee * 0.8)) ||
          amounts.platformDeliveryFeeCents !== resource.deliveryFeeCents))
    ) {
      throw new StripeConnectError(
        "Order allocations do not match the stored settlement policy",
        409,
        "order_accounting_invalid",
      );
    }
    return {
      providerEarned,
      courierEarned,
      nabyaCourierCommissionCents,
      legacyUnallocatedDeliveryCents:
        quotedCourierCommission === undefined && !platformFundsCourier
          ? legacyUnallocatedDeliveryCents
          : undefined,
    };
  })();
  if (mode === "live" && resource.type === "order") {
    const recipient = await destinationAccountFor(resource, mode);
    if (parcelHeld) liveCourierRecipientAccountId = recipient;
    else liveDestinationAccountId = recipient;
  }
  // The return destination belongs to the database that owns this order.
  // Legacy caller-supplied URLs remain ignored to prevent open redirects.
  void successUrlInput;
  void cancelUrlInput;
  const returnUrls = checkoutReturnUrls(
    process.env.NODE_ENV,
    process.env.REPLIT_DEV_DOMAIN,
    process.env.CHECKOUT_APP_ORIGIN,
  );
  if (!returnUrls) {
    throw new StripeConnectError(
      "A trusted development Checkout return domain is not configured",
      503,
      "checkout_return_domain_unavailable",
    );
  }
  const { successUrl, cancelUrl } = returnUrls;
  const localKey = `stripe:${idempotencyKey}`;
  const resourceTable =
    resourceType === "order" ? marketplaceOrders : marketplaceRides;
  const assertSameOwner = (attempt: typeof marketplacePaymentAttempts.$inferSelect) => {
    if (attempt.stripeMode !== mode) {
      throw new StripeConnectError("Payment attempt belongs to another Stripe environment", 409, "stripe_mode_mismatch");
    }
    if (
      attempt.customerId !== customerId ||
      attempt.resourceType !== resourceType ||
      attempt.resourceId !== resourceId
    ) {
      throw new StripeConnectError(
        "Idempotency key belongs to another payment",
        409,
        "idempotency_key_conflict",
      );
    }
  };

  const createSession = async (
    attempt: typeof marketplacePaymentAttempts.$inferSelect,
    duplicate: boolean,
  ) => {
    // Persist this policy before the first POST. Legacy uncertain requests must
    // retain their original parameters when reusing a Stripe idempotency key.
    const [audPolicy] = await db.select({ id: marketplacePaymentEvents.id })
      .from(marketplacePaymentEvents).where(and(
        eq(marketplacePaymentEvents.paymentId, attempt.id),
        eq(marketplacePaymentEvents.eventType, "checkout.policy.aud_only.v1"),
      )).limit(1);
    const destinationAccountId =
      mode === "live"
        ? liveDestinationAccountId
        : await destinationAccountFor(resource);
    if (resource.type === "order" && !parcelHeld && !destinationAccountId) {
      throw new StripeConnectError(
        "A connected destination is required for an order checkout",
        409,
        "recipient_not_ready",
      );
    }
    const stripeIdempotencyKey = attempt.idempotencyKey.startsWith("stripe:")
      ? attempt.idempotencyKey.slice("stripe:".length)
      : attempt.idempotencyKey;
    let taxAccountingRequired = false;
    if (mode === "live") {
      try {
        const [policy] = await db.select({ id: marketplacePaymentEvents.id }).from(marketplacePaymentEvents)
          .where(and(eq(marketplacePaymentEvents.paymentId, attempt.id), eq(marketplacePaymentEvents.eventType, FINANCIAL_ALLOCATION_POLICY))).limit(1);
        if (policy) await freezeCheckoutAllocation({ paymentId: attempt.id, mode, resource,
          destination: destinationAccountId, courierDestination: liveRideRecipientAccountId ?? liveCourierRecipientAccountId });
        // Previously bound tax-accounting flows retain their original evidence
        // requirements. New ordinary receipts do not fabricate GST documents.
        const bindings = await pool.query(`SELECT 1 FROM marketplace_tax_documents
          WHERE (source_id=$1 OR payload->'paymentBinding'->>'attemptId'=$1)
          AND kind='invoice_draft' AND environment='live' AND payload->>'environment'='stripe' LIMIT 1`, [attempt.id]);
        taxAccountingRequired = !policy || bindings.rows.length > 0;
        if (taxAccountingRequired) await requireGenuineCheckoutAccounting(pool, {
          attemptId: attempt.id, customerId, resourceId, resourceType,
          destination: destinationAccountId,
          amountCents: resource.amountCents + amounts.customerPaymentFeeCents,
          applicationFeeCents: amounts.applicationFeeCents,
          supplierNetCents: amounts.providerAmountCents,
          customerFeeCents: amounts.customerPaymentFeeCents,
          deferredDelivery: resource.deliverySettlementPolicy === PLATFORM_COURIER_SETTLEMENT_POLICY,
          recipientDestination: liveRideRecipientAccountId,
          providerNetCents: resource.providerEarningsCents,
          courierNetCents: resource.driverEarningsCents,
        });
      } catch {
        throw new StripeConnectError("The frozen payment allocation or existing tax binding requires review",
          409, "live_checkout_accounting_required");
      }
    }
    try {
      const session = await stripeRequest("/v1/checkout/sessions", {
        method: "POST",
        idempotencyKey: stripeIdempotencyKey,
        mode,
        body: {
          mode: "payment",
          // Keep the accepted AUD quote in AUD even if account-level Adaptive Pricing is enabled.
          ...(audPolicy ? { "adaptive_pricing[enabled]": false } : {}),
          success_url: successUrl,
          cancel_url: cancelUrl,
          client_reference_id: resourceId,
          "line_items[0][quantity]": 1,
          "line_items[0][price_data][currency]": "aud",
          "line_items[0][price_data][unit_amount]": resource.amountCents,
          "line_items[0][price_data][product_data][name]": `NABYA ${resource.type} ${resource.id}`,
          "line_items[1][quantity]": 1,
          "line_items[1][price_data][currency]": "aud",
          "line_items[1][price_data][unit_amount]": amounts.customerPaymentFeeCents,
          "line_items[1][price_data][product_data][name]": "NABYA platform fee",
          ...(resource.type === "order" && !parcelHeld
            ? {
                "payment_intent_data[application_fee_amount]": amounts.applicationFeeCents,
                "payment_intent_data[transfer_data][destination]": destinationAccountId,
              }
            : {}),
          "payment_intent_data[transfer_group]": transferGroup(resource),
          "payment_intent_data[metadata][payment_id]": attempt.id,
          ...(taxAccountingRequired ? {
            "payment_intent_data[metadata][tax_accounting_required]": "true",
            "metadata[tax_accounting_required]": "true",
          } : {}),
          ...(mode === "live" && !taxAccountingRequired ? {
            "metadata[accounting_policy]": "financial_allocation_v1",
            "payment_intent_data[metadata][accounting_policy]": "financial_allocation_v1",
          } : {}),
          "payment_intent_data[metadata][resource_type]": resourceType,
          "payment_intent_data[metadata][resource_id]": resourceId,
          ...(resource.type === "order" && !parcelHeld
            ? {
                "metadata[destination_account_id]": destinationAccountId,
                "payment_intent_data[metadata][destination_account_id]":
                  destinationAccountId,
              }
            : {}),
          ...(resource.deliverySettlementPolicy === PLATFORM_COURIER_SETTLEMENT_POLICY || parcelHeld
            ? {
                "payment_intent_data[metadata][settlement_policy]":
                  resource.deliverySettlementPolicy,
              }
            : {}),
          "metadata[resource_type]": resourceType,
          "metadata[resource_id]": resourceId,
          "metadata[payment_id]": attempt.id,
          ...(resource.deliverySettlementPolicy === PLATFORM_COURIER_SETTLEMENT_POLICY || parcelHeld
            ? { "metadata[settlement_policy]": resource.deliverySettlementPolicy }
            : {}),
          "metadata[service_amount_cents]": amounts.serviceAmountCents,
          "metadata[provider_commission_cents]": amounts.commissionCents,
          "metadata[customer_payment_fee_cents]": amounts.customerPaymentFeeCents,
          // Legacy provider_amount_cents is connected-account NET after the
          // application fee, not earned income or a bank payout. For parcel orders the
          // destination is a courier, so never use that provider label.
          ...(resource.type === "order" && resource.serviceKind === "parcel"
            ? {}
            : { "metadata[provider_amount_cents]": amounts.providerAmountCents }),
          ...(orderAllocation
            ? {
                "metadata[destination_recipient_type]":
                  resource.serviceKind === "parcel" ? "courier" : "provider",
                "metadata[charge_gross_cents]": amounts.customerTotalCents,
                "metadata[application_fee_cents]": amounts.applicationFeeCents,
                "metadata[destination_net_after_app_fee_cents]":
                  amounts.providerAmountCents,
                "metadata[recorded_provider_earnings_cents]": orderAllocation.providerEarned,
                "metadata[recorded_courier_earnings_cents]": orderAllocation.courierEarned,
                 ...(orderAllocation.nabyaCourierCommissionCents !== undefined
                   ? {
                       "metadata[courier_commission_cents]": orderAllocation.nabyaCourierCommissionCents,
                       "payment_intent_data[metadata][courier_commission_cents]":
                         orderAllocation.nabyaCourierCommissionCents,
                       "metadata[courier_commission_label]": NABYA_COURIER_COMMISSION_LABEL,
                       "payment_intent_data[metadata][courier_commission_label]":
                         NABYA_COURIER_COMMISSION_LABEL,
                     }
                   : {}),
                ...(resource.deliverySettlementPolicy === PLATFORM_COURIER_SETTLEMENT_POLICY || parcelHeld
                  ? {
                      "metadata[platform_courier_funding_cents]": orderAllocation.courierEarned,
                    }
                  : orderAllocation.legacyUnallocatedDeliveryCents !== undefined ? {
                      "metadata[delivery_remainder_unallocated_cents]":
                        orderAllocation.legacyUnallocatedDeliveryCents,
                    } : {}),
              }
            : {}),
        },
      });
      const sessionId = typeof session.id === "string" ? session.id : null;
      const checkoutUrl =
        typeof session.url === "string" && session.url.trim() ? session.url : null;
      if (
        mode === "live" &&
        !stripeModeMarkerMatches(session.livemode, mode)
      ) {
        throw new StripeConnectError(
          "Stripe Checkout returned a Session for the wrong environment",
          409,
          "stripe_mode_mismatch",
        );
      }
      if (!sessionId || !checkoutUrl || session.payment_status === "paid" ||
          (session.status !== undefined && session.status !== "open")) {
        throw new StripeConnectError(
          "Stripe did not return an open Checkout Session with a URL",
          502,
          "checkout_url_unavailable",
        );
      }
      const paymentIntentId =
        typeof session.payment_intent === "string" ? session.payment_intent : null;
      const saved = await db.transaction(async (tx) => {
        const [saved] = await tx
          .update(marketplacePaymentAttempts)
          .set({
            status: "processing",
            failureCode: null,
            stripeCheckoutSessionId: sessionId,
            stripePaymentIntentId: paymentIntentId,
            stripeDestinationAccountId:
              resource.type === "order" && !parcelHeld ? destinationAccountId : null,
            providerReference: sessionId,
            updatedAt: new Date(),
          })
          .where(and(
            eq(marketplacePaymentAttempts.id, attempt.id),
            isNull(marketplacePaymentAttempts.stripeCheckoutSessionId),
            or(
              eq(marketplacePaymentAttempts.status, "processing"),
              eq(marketplacePaymentAttempts.status, "failed"),
            ),
          ))
          .returning({ id: marketplacePaymentAttempts.id });
        if (!saved) {
          return false;
        }
        if (attempt.status === "failed") {
          const [savedResource] = await tx
            .update(resourceTable)
            .set({ paymentStatus: "processing", paymentId: attempt.id })
            .where(and(
              eq(resourceTable.id, resourceId),
              eq(resourceTable.status, "awaiting_payment"),
              ne(resourceTable.paymentStatus, "paid"),
              or(eq(resourceTable.paymentId, attempt.id), isNull(resourceTable.paymentId)),
            ))
            .returning({ id: resourceTable.id });
          if (!savedResource) {
            throw new StripeConnectError(
              "This order has another active payment",
              409,
              "checkout_attempt_changed",
            );
          }
        }
        return true;
      });
      if (!saved) {
        const [currentAttempt] = await db.select().from(marketplacePaymentAttempts)
          .where(eq(marketplacePaymentAttempts.id, attempt.id));
        if (currentAttempt?.stripeCheckoutSessionId) {
          return getOrCreateCheckoutUrl(currentAttempt, true);
        }
        throw new StripeConnectError(
          "This Checkout attempt has already changed",
          409,
          "checkout_attempt_changed",
        );
      }
      return {
        duplicate,
        paymentId: attempt.id,
        status: "processing",
        checkoutUrl,
        stripeCheckoutSessionId: sessionId,
        amounts,
      };
    } catch (error) {
      const [failed] = await db
        .update(marketplacePaymentAttempts)
        .set({
          status: "failed",
          failureCode:
            error instanceof StripeConnectError
              ? error.code
              : "stripe_request_failed",
          updatedAt: new Date(),
        })
        .where(and(
          eq(marketplacePaymentAttempts.id, attempt.id),
          isNull(marketplacePaymentAttempts.stripeCheckoutSessionId),
          ne(marketplacePaymentAttempts.status, "paid"),
        ))
        .returning({ id: marketplacePaymentAttempts.id });
      if (failed) {
        await db
          .update(resourceTable)
          .set({ paymentStatus: "failed", paymentId: null })
          .where(and(
            eq(resourceTable.id, resourceId),
            eq(resourceTable.paymentId, attempt.id),
            ne(resourceTable.paymentStatus, "paid"),
          ));
      }
      throw error;
    }
  };

  const replaceExpiredAttempt = async (
    expiredAttempt: typeof marketplacePaymentAttempts.$inferSelect,
    failureCode = "checkout_session_expired",
  ) => {
    const retryStripeKey = `nabya-checkout-retry-${randomUUID()}`;
    const retryLocalKey = `stripe:${retryStripeKey}`;
    const retryPaymentId = `stripe-pay-${randomUUID()}`;
    const replacement = await db.transaction(async (tx) => {
      await tx.execute(
        sql`select pg_advisory_xact_lock(hashtext(${`checkout-key:${localKey}`}))`,
      );
      await tx.execute(
        sql`select pg_advisory_xact_lock(hashtext(${`${resourceType}:${resourceId}`}))`,
      );
      const [currentResource] = await tx
        .select()
        .from(resourceTable)
        .where(eq(resourceTable.id, resourceId));
      if (!currentResource || currentResource.customerId !== customerId) {
        throw new StripeConnectError(
          "Payment ownership does not match the signed-in customer",
          403,
          "ownership_required",
        );
      }
      if (currentResource.status !== "awaiting_payment" || currentResource.paymentStatus === "paid") {
        throw new StripeConnectError(
          "This resource is no longer an active unpaid draft",
          409,
          "checkout_draft_required",
        );
      }
      const [currentAttempt] = await tx
        .select()
        .from(marketplacePaymentAttempts)
        .where(eq(marketplacePaymentAttempts.id, expiredAttempt.id));
      if (!currentAttempt) {
        throw new StripeConnectError(
          "The expired Checkout attempt could not be found",
          409,
          "checkout_attempt_missing",
        );
      }
      assertSameOwner(currentAttempt);
      if (
        ["paid", "partially_refunded", "refunded", "disputed"].includes(
          currentAttempt.status,
        )
      ) {
        throw new StripeConnectError(
          "This payment can no longer be retried",
          409,
          "payment_not_retryable",
        );
      }
      // Re-prove inside the lock that no Session can exist behind this attempt.
      if (
        failureCode === NEVER_CREATED_FAILURE_CODE &&
        !isProvablyUnpayableAttempt(currentAttempt)
      ) {
        throw new StripeConnectError(
          "Checkout cannot be safely resumed without a confirmed Stripe Session",
          409,
          "checkout_retry_unconfirmed",
        );
      }
      const [otherActiveAttempt] = await tx
        .select()
        .from(marketplacePaymentAttempts)
        .where(
          and(
            eq(marketplacePaymentAttempts.resourceType, resourceType),
            eq(marketplacePaymentAttempts.resourceId, resourceId),
            eq(marketplacePaymentAttempts.status, "processing"),
            ne(marketplacePaymentAttempts.id, currentAttempt.id),
          ),
        )
        .orderBy(desc(marketplacePaymentAttempts.createdAt))
        .limit(1);
      if (otherActiveAttempt) {
        assertSameOwner(otherActiveAttempt);
        return { attempt: otherActiveAttempt, created: false };
      }

      await tx
        .update(marketplacePaymentAttempts)
        .set({
          status: "failed",
          authorizationStatus: "failed",
          captureStatus: "failed",
          failureCode,
          updatedAt: new Date(),
        })
        .where(eq(marketplacePaymentAttempts.id, currentAttempt.id));
      const [created] = await tx
        .insert(marketplacePaymentAttempts)
        .values({
          id: retryPaymentId,
          resourceType,
          resourceId,
          customerId,
          amountCents: amounts.customerTotalCents,
          currency: "aud",
          idempotencyKey: retryLocalKey,
          stripeMode: mode,
          status: "processing",
          authorizationStatus: "pending",
          captureStatus: "pending",
          settlementStatus: "pending",
          stripeTransferGroup: transferGroup(resource),
        })
        .returning();
      const [updatedResource] = await tx
        .update(resourceTable)
        .set({ paymentStatus: "processing", paymentId: retryPaymentId })
        .where(and(
          eq(resourceTable.id, resourceId),
          eq(resourceTable.status, "awaiting_payment"),
          ne(resourceTable.paymentStatus, "paid"),
        ))
        .returning({ id: resourceTable.id });
      if (!updatedResource) {
        throw new StripeConnectError("Checkout draft changed before retry", 409, "checkout_draft_required");
      }
      if (mode === "live") await tx.insert(marketplacePaymentEvents).values({
        id: `allocation-policy-${randomUUID()}`, eventId: `allocation-policy:${retryPaymentId}`,
        paymentId: retryPaymentId, eventType: FINANCIAL_ALLOCATION_POLICY,
        signature: "local-policy", signatureValid: "not_applicable",
      });
      await tx.insert(marketplacePaymentEvents).values({
        id: `checkout-policy-${randomUUID()}`, eventId: `checkout-policy:${retryPaymentId}`,
        paymentId: retryPaymentId, eventType: "checkout.policy.aud_only.v1",
        signature: "local-policy", signatureValid: "not_applicable",
      });
      return { attempt: created, created: true };
    });
    return replacement;
  };

  const getOrCreateCheckoutUrl = async (
    attempt: typeof marketplacePaymentAttempts.$inferSelect,
    duplicate: boolean,
  ): Promise<{
    duplicate: boolean;
    checkoutUrl: string | null;
    paymentId: string;
    status: string;
    stripeCheckoutSessionId: string | null;
    amounts: typeof amounts;
  }> => {
    assertSameOwner(attempt);
    if (mode === "live" && attempt.stripeCheckoutSessionId) {
      const [policy] = await db.select({ id: marketplacePaymentEvents.id }).from(marketplacePaymentEvents).where(and(
        eq(marketplacePaymentEvents.paymentId, attempt.id), eq(marketplacePaymentEvents.eventType, FINANCIAL_ALLOCATION_POLICY)));
      if (policy) {
        try { await freezeCheckoutAllocation({ paymentId: attempt.id, mode, resource,
          destination: liveDestinationAccountId, courierDestination: liveRideRecipientAccountId ?? liveCourierRecipientAccountId }); }
        catch { throw new StripeConnectError("The existing Checkout allocation changed. Cancel the unpaid draft or request admin review.", 409, "quote_payment_conflict"); }
      }
    }
    if (!attempt.stripeCheckoutSessionId) {
      if ((attempt.status === "processing" || attempt.status === "failed") &&
          Date.now() - attempt.createdAt.getTime() < CHECKOUT_RETRY_WINDOW_MS) {
        // Reuse the same Stripe idempotency key: a previous 400 can succeed
        // after correction, while an uncertain POST cannot create a second Session.
        return createSession(attempt, duplicate);
      }
      if (isProvablyUnpayableAttempt(attempt)) {
        // Older than any Session's 24h lifetime and no Session or PaymentIntent
        // was ever stored: nothing can still be paid, so replace it.
        const replacement = await replaceExpiredAttempt(attempt, NEVER_CREATED_FAILURE_CODE);
        return getOrCreateCheckoutUrl(replacement.attempt, !replacement.created);
      }
      throw new StripeConnectError(
        "Checkout cannot be safely resumed without a confirmed Stripe Session",
        409,
        "checkout_retry_unconfirmed",
      );
    }
    const session = await stripeRequest(
      `/v1/checkout/sessions/${encodeURIComponent(attempt.stripeCheckoutSessionId)}`,
      { mode },
    );
    if (
      session.status === "open" &&
      (session.success_url !== successUrl || session.cancel_url !== cancelUrl)
    ) {
      throw new StripeConnectError(
        "This existing Checkout session returns to a different environment",
        409,
        "checkout_return_environment_mismatch",
      );
    }
    if (session.status === "expired" && session.payment_status !== "paid") {
      const replacement = await replaceExpiredAttempt(attempt);
      if (replacement.attempt.id === attempt.id) {
        throw new StripeConnectError(
          "The expired Checkout session could not be replaced",
          409,
          "checkout_retry_conflict",
        );
      }
      return getOrCreateCheckoutUrl(
        replacement.attempt,
        !replacement.created,
      );
    }
    if (session.status !== "open" || typeof session.url !== "string" || !session.url.trim()) {
      throw new StripeConnectError(
        "Stripe Checkout is not open or has no URL",
        409,
        "checkout_url_unavailable",
      );
    }
    return {
      duplicate,
      checkoutUrl: session.url,
      paymentId: attempt.id,
      status: attempt.status,
      stripeCheckoutSessionId: attempt.stripeCheckoutSessionId,
      amounts,
    };
  };

  const [keyAttempt] = await db
    .select()
    .from(marketplacePaymentAttempts)
    .where(eq(marketplacePaymentAttempts.idempotencyKey, localKey));
  if (keyAttempt) {
    assertSameOwner(keyAttempt);
    return getOrCreateCheckoutUrl(keyAttempt, true);
  }

  const [activeAttempt] = await db
    .select()
    .from(marketplacePaymentAttempts)
    .where(
      and(
        eq(marketplacePaymentAttempts.resourceType, resourceType),
        eq(marketplacePaymentAttempts.resourceId, resourceId),
        eq(marketplacePaymentAttempts.status, "processing"),
      ),
    )
    .orderBy(desc(marketplacePaymentAttempts.createdAt))
    .limit(1);
  if (activeAttempt) {
    assertSameOwner(activeAttempt);
    return getOrCreateCheckoutUrl(activeAttempt, true);
  }

  const paymentId = `stripe-pay-${randomUUID()}`;
  const reservedAttempt = await db.transaction(async (tx) => {
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtext(${`checkout-key:${localKey}`}))`,
    );
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtext(${`${resourceType}:${resourceId}`}))`,
    );
    const [keyAttemptInsideLock] = await tx
      .select()
      .from(marketplacePaymentAttempts)
      .where(eq(marketplacePaymentAttempts.idempotencyKey, localKey));
    if (keyAttemptInsideLock) {
      assertSameOwner(keyAttemptInsideLock);
      return keyAttemptInsideLock;
    }
    const [currentResource] = await tx
      .select()
      .from(resourceTable)
      .where(eq(resourceTable.id, resourceId));
    if (currentResource?.status !== "awaiting_payment" ||
        currentResource.paymentStatus === "paid") {
      throw new StripeConnectError("Checkout draft is no longer payable", 409, "checkout_draft_required");
    }
    const [resourceAttempt] = await tx
      .select()
      .from(marketplacePaymentAttempts)
      .where(
        and(
          eq(marketplacePaymentAttempts.resourceType, resourceType),
          eq(marketplacePaymentAttempts.resourceId, resourceId),
          eq(marketplacePaymentAttempts.status, "processing"),
        ),
      )
      .orderBy(desc(marketplacePaymentAttempts.createdAt))
      .limit(1);
    if (resourceAttempt) {
      assertSameOwner(resourceAttempt);
      return resourceAttempt;
    }
    const [created] = await tx
      .insert(marketplacePaymentAttempts)
      .values({
        id: paymentId,
        resourceType,
        resourceId,
        customerId,
        amountCents: amounts.customerTotalCents,
        currency: "aud",
        idempotencyKey: localKey,
        stripeMode: mode,
        status: "processing",
        authorizationStatus: "pending",
        captureStatus: "pending",
        settlementStatus: "pending",
        stripeTransferGroup: transferGroup(resource),
      })
      .returning();
    const [reservedResource] = await tx
      .update(resourceTable)
      .set({ paymentStatus: "processing", paymentId })
      .where(and(
        eq(resourceTable.id, resourceId),
        eq(resourceTable.status, "awaiting_payment"),
        ne(resourceTable.paymentStatus, "paid"),
      ))
      .returning({ id: resourceTable.id });
    if (!reservedResource) {
      throw new StripeConnectError("Checkout draft changed before payment reservation", 409, "checkout_draft_required");
    }
    if (mode === "live") await tx.insert(marketplacePaymentEvents).values({
      id: `allocation-policy-${randomUUID()}`, eventId: `allocation-policy:${paymentId}`,
      paymentId, eventType: FINANCIAL_ALLOCATION_POLICY,
      signature: "local-policy", signatureValid: "not_applicable",
    });
    await tx.insert(marketplacePaymentEvents).values({
      id: `checkout-policy-${randomUUID()}`, eventId: `checkout-policy:${paymentId}`,
      paymentId, eventType: "checkout.policy.aud_only.v1",
      signature: "local-policy", signatureValid: "not_applicable",
    });
    return created;
  });
  return getOrCreateCheckoutUrl(
    reservedAttempt,
    reservedAttempt.id !== paymentId,
  );
}

async function stripeAttemptForEvent(event: StripeObject) {
  const data = (event.data as StripeObject | undefined)?.object as StripeObject | undefined;
  const metadata = (data?.metadata as StripeObject | undefined) ?? {};
  const paymentId =
    typeof metadata.payment_id === "string"
      ? metadata.payment_id
      : stripeObjectId(data?.payment_intent)
        ? stripeObjectId(data?.payment_intent)
        : typeof data?.id === "string"
          ? data.id
          : null;
  if (!paymentId) return null;
  const [attempt] = await db
    .select()
    .from(marketplacePaymentAttempts)
    .where(
      or(
        eq(marketplacePaymentAttempts.id, paymentId),
        eq(marketplacePaymentAttempts.stripePaymentIntentId, paymentId),
        eq(marketplacePaymentAttempts.stripeCheckoutSessionId, paymentId),
      ),
    );
  return attempt ?? null;
}

async function stripeAttemptForPaymentIntent(paymentIntentId: string) {
  const [attempt] = await db
    .select()
    .from(marketplacePaymentAttempts)
    .where(eq(marketplacePaymentAttempts.stripePaymentIntentId, paymentIntentId))
    .limit(1);
  return attempt ?? null;
}

function stripeObjectId(value: unknown) {
  if (typeof value === "string" && value.trim()) return value;
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const id = (value as StripeObject).id;
    return typeof id === "string" && id.trim() ? id : null;
  }
  return null;
}

function processingFeePendingError() {
  return new StripeConnectError(
    "Stripe has not made the charge balance transaction available yet; the processing fee remains unknown and can be reconciled later",
    503,
    "processing_fee_pending",
  );
}

function assertPaymentIntentMatchesAttempt(
  attempt: typeof marketplacePaymentAttempts.$inferSelect,
  paymentIntent: StripeObject,
  paymentIntentId: string,
) {
  if (
    paymentIntent.id !== paymentIntentId ||
    !stripeModeMarkerMatches(paymentIntent.livemode, paymentStripeMode(attempt)) ||
    paymentIntent.status !== "succeeded" ||
    paymentIntent.amount !== attempt.amountCents ||
    typeof paymentIntent.currency !== "string" ||
    paymentIntent.currency.toLowerCase() !==
      attempt.currency.trim().toLowerCase()
  ) {
    throw new StripeConnectError(
      "Stripe PaymentIntent does not match the paid payment attempt",
      409,
      "processing_fee_payment_intent_mismatch",
    );
  }
  const metadata =
    (paymentIntent.metadata as StripeObject | undefined) ?? {};
  if (
    metadata.payment_id !== attempt.id ||
    metadata.resource_type !== attempt.resourceType ||
    metadata.resource_id !== attempt.resourceId
  ) {
    throw new StripeConnectError(
      "Stripe PaymentIntent metadata does not match the stored payment owner",
      403,
      "processing_fee_ownership_mismatch",
    );
  }
}

function assertChargeMatchesAttempt(
  attempt: typeof marketplacePaymentAttempts.$inferSelect,
  charge: StripeObject,
  paymentIntentId: string,
) {
  const chargeId = stripeObjectId(charge.id);
  const chargePaymentIntentId = stripeObjectId(charge.payment_intent);
  const metadata = (charge.metadata as StripeObject | undefined) ?? {};
  if (
    !chargeId ||
    !stripeModeMarkerMatches(charge.livemode, paymentStripeMode(attempt)) ||
    charge.status !== "succeeded" ||
    chargePaymentIntentId !== paymentIntentId
  ) {
    throw new StripeConnectError(
      "Stripe charge does not match the verified sandbox PaymentIntent",
      409,
      "processing_fee_charge_mismatch",
    );
  }
  if (
    !Number.isInteger(charge.amount) ||
    charge.amount !== attempt.amountCents ||
    typeof charge.currency !== "string" ||
    charge.currency.toLowerCase() !== attempt.currency.trim().toLowerCase()
  ) {
    throw new StripeConnectError(
      "Stripe charge amount or currency does not match the stored payment",
      409,
      "processing_fee_amount_mismatch",
    );
  }
  if (
    (typeof metadata.payment_id === "string" &&
      metadata.payment_id !== attempt.id) ||
    (typeof metadata.resource_type === "string" &&
      metadata.resource_type !== attempt.resourceType) ||
    (typeof metadata.resource_id === "string" &&
      metadata.resource_id !== attempt.resourceId)
  ) {
    throw new StripeConnectError(
      "Stripe charge metadata does not match the stored payment owner",
      403,
      "processing_fee_ownership_mismatch",
    );
  }
  return chargeId;
}

async function fetchVerifiedStripeProcessingFee(
  attempt: typeof marketplacePaymentAttempts.$inferSelect,
  charge: StripeObject,
  paymentIntentId: string,
) {
  const chargeId = assertChargeMatchesAttempt(attempt, charge, paymentIntentId);
  const balanceTransactionId = stripeObjectId(charge.balance_transaction);
  if (!balanceTransactionId) throw processingFeePendingError();

  let balanceTransaction: StripeObject;
  try {
    balanceTransaction = await stripeRequest(
      `/v1/balance_transactions/${encodeURIComponent(balanceTransactionId)}`,
      { mode: paymentStripeMode(attempt) },
    );
  } catch (error) {
    if (
      error instanceof StripeConnectError &&
      error.code === "stripe_live_mode_disabled"
    ) {
      throw error;
    }
    throw processingFeePendingError();
  }

  const sourceId = stripeObjectId(balanceTransaction.source);
  if (
    balanceTransaction.id !== balanceTransactionId ||
    // BalanceTransaction responses may omit livemode. stripeRequest already
    // rejects true, and the charge and PaymentIntent must both be test-mode.
    (typeof balanceTransaction.livemode === "boolean" &&
      !stripeModeMarkerMatches(balanceTransaction.livemode, paymentStripeMode(attempt))) ||
    !Number.isInteger(balanceTransaction.amount) ||
    balanceTransaction.amount !== charge.amount ||
    typeof balanceTransaction.currency !== "string" ||
    balanceTransaction.currency.toLowerCase() !==
      attempt.currency.trim().toLowerCase() ||
    (sourceId !== null && sourceId !== chargeId)
  ) {
    throw new StripeConnectError(
      "Stripe balance transaction does not match the verified charge",
      409,
      "processing_fee_balance_transaction_mismatch",
    );
  }
  if (
    !Number.isInteger(balanceTransaction.fee) ||
    (balanceTransaction.fee as number) < 0
  ) {
    throw processingFeePendingError();
  }
  return {
    chargeId,
    balanceTransactionId,
    processingFeeCents: balanceTransaction.fee as number,
  };
}

async function persistStripeProcessingFee(
  attemptId: string,
  paymentIntentId: string,
  details: {
    chargeId: string;
    balanceTransactionId: string;
    processingFeeCents: number;
  },
  event?: {
    eventId: string;
    eventType: string;
    signature: string;
  },
) {
  return db.transaction(async (tx) => {
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtext(${`payment:${attemptId}`}))`,
    );
    const [attempt] = await tx
      .select()
      .from(marketplacePaymentAttempts)
      .where(eq(marketplacePaymentAttempts.id, attemptId));
    if (!attempt) {
      throw new StripeConnectError(
        "Stripe payment attempt was not found",
        404,
        "payment_not_found",
      );
    }
    if (
      attempt.stripePaymentIntentId &&
      attempt.stripePaymentIntentId !== paymentIntentId
    ) {
      throw new StripeConnectError(
        "Stripe PaymentIntent does not match the stored payment owner",
        403,
        "processing_fee_ownership_mismatch",
      );
    }
    if (
      (attempt.stripeChargeId && attempt.stripeChargeId !== details.chargeId) ||
      (attempt.stripeBalanceTransactionId &&
        attempt.stripeBalanceTransactionId !== details.balanceTransactionId) ||
      (attempt.stripeProcessingFeeCents !== null &&
        attempt.stripeProcessingFeeCents !== details.processingFeeCents)
    ) {
      throw new StripeConnectError(
        "A different Stripe fee source is already recorded for this payment",
        409,
        "processing_fee_source_conflict",
      );
    }

    let duplicateEvent = false;
    if (event) {
      const [existingEvent] = await tx
        .select()
        .from(marketplacePaymentEvents)
        .where(eq(marketplacePaymentEvents.eventId, event.eventId));
      if (existingEvent) {
        if (
          existingEvent.paymentId !== attempt.id ||
          existingEvent.eventType !== event.eventType
        ) {
          throw new StripeConnectError(
            "Stripe event ID is already associated with another payment",
            409,
            "webhook_event_conflict",
          );
        }
        duplicateEvent = true;
      } else {
        await tx.insert(marketplacePaymentEvents).values({
          id: `stripe-event-${randomUUID()}`,
          eventId: event.eventId,
          paymentId: attempt.id,
          eventType: event.eventType,
          signature: event.signature,
          signatureValid: "verified",
        });
      }
    }

    const alreadyRecorded = attempt.stripeProcessingFeeCents !== null;
    if (
      !alreadyRecorded ||
      !attempt.stripePaymentIntentId ||
      !attempt.stripeChargeId ||
      !attempt.stripeBalanceTransactionId
    ) {
      await tx
        .update(marketplacePaymentAttempts)
        .set({
          stripePaymentIntentId: paymentIntentId,
          stripeChargeId: details.chargeId,
          stripeBalanceTransactionId: details.balanceTransactionId,
          stripeProcessingFeeCents: details.processingFeeCents,
          updatedAt: new Date(),
        })
        .where(eq(marketplacePaymentAttempts.id, attempt.id));
    }
    return {
      received: true,
      ...(event && duplicateEvent ? { duplicate: true } : {}),
      processingFeeRecorded: true,
      alreadyRecorded,
      paymentId: attempt.id,
      stripeChargeId: details.chargeId,
      stripeBalanceTransactionId: details.balanceTransactionId,
      stripeProcessingFeeCents: details.processingFeeCents,
    };
  });
}

async function processStripeChargeFeeWebhook(
  eventId: string,
  signature: string,
  charge: StripeObject | undefined,
  mode: StripeMode,
  eventType: "charge.succeeded" | "charge.updated",
) {
  const chargeId = stripeObjectId(charge?.id);
  const paymentIntentId = stripeObjectId(charge?.payment_intent);
  if (!chargeId || !paymentIntentId) {
    throw new StripeConnectError(
      "Stripe charge event is missing its charge or PaymentIntent ID",
      400,
      "webhook_event_invalid",
    );
  }
  let attempt = await stripeAttemptForPaymentIntent(paymentIntentId);
  const paymentIntent = await stripeRequest(
    `/v1/payment_intents/${encodeURIComponent(paymentIntentId)}`,
    { mode },
  );
  if (!attempt) {
    const metadata =
      (paymentIntent.metadata as StripeObject | undefined) ?? {};
    const metadataPaymentId =
      typeof metadata.payment_id === "string" ? metadata.payment_id : null;
    if (!metadataPaymentId) {
      return { received: true, ignored: true, reason: "not_a_marketplace_payment" };
    }
    const [metadataAttempt] = await db
      .select()
      .from(marketplacePaymentAttempts)
      .where(eq(marketplacePaymentAttempts.id, metadataPaymentId));
    if (!metadataAttempt) {
      return { received: true, ignored: true, reason: "payment_not_in_this_environment" };
    }
    assertPaymentIntentMatchesAttempt(
      metadataAttempt,
      paymentIntent,
      paymentIntentId,
    );
    if (
      metadataAttempt.stripePaymentIntentId &&
      metadataAttempt.stripePaymentIntentId !== paymentIntentId
    ) {
      throw new StripeConnectError(
        "Stripe PaymentIntent does not match the stored payment owner",
        403,
        "processing_fee_ownership_mismatch",
      );
    }
    attempt = metadataAttempt;
  }
  if (paymentStripeMode(attempt) !== mode) {
    throw new StripeConnectError("Charge webhook mode does not match its payment", 409, "stripe_mode_mismatch");
  }
  assertPaymentIntentMatchesAttempt(attempt, paymentIntent, paymentIntentId);
  const verifiedChargeId = assertChargeMatchesAttempt(
    attempt,
    charge ?? {},
    paymentIntentId,
  );
  const balanceTransactionId = stripeObjectId(charge?.balance_transaction);

  if (
    attempt.stripeProcessingFeeCents !== null &&
    attempt.stripeChargeId === verifiedChargeId &&
    attempt.stripeBalanceTransactionId &&
    (!balanceTransactionId ||
      attempt.stripeBalanceTransactionId === balanceTransactionId)
  ) {
    return persistStripeProcessingFee(
      attempt.id,
      paymentIntentId,
      {
        chargeId: verifiedChargeId,
        balanceTransactionId: attempt.stripeBalanceTransactionId,
        processingFeeCents: attempt.stripeProcessingFeeCents,
      },
      {
        eventId,
        eventType,
        signature,
      },
    );
  }

  // Webhook snapshots can predate Stripe assigning a balance transaction.
  // Re-read the current test-mode charge on each retry.
  let currentCharge: StripeObject;
  try {
    currentCharge = await stripeRequest(
      `/v1/charges/${encodeURIComponent(verifiedChargeId)}`,
      { mode },
    );
  } catch (error) {
    if (
      error instanceof StripeConnectError &&
      error.code === "stripe_live_mode_disabled"
    ) {
      throw error;
    }
    throw processingFeePendingError();
  }
  assertChargeMatchesAttempt(attempt, currentCharge, paymentIntentId);
  const details = await fetchVerifiedStripeProcessingFee(
    attempt,
    currentCharge,
    paymentIntentId,
  );
  return persistStripeProcessingFee(attempt.id, paymentIntentId, details, {
    eventId,
    eventType,
    signature,
  });
}

export async function reconcileStripeCheckoutSession(
  userId: string,
  sessionId: string,
) {
  if (!/^cs_(test|live)_[A-Za-z0-9_]+$/.test(sessionId) || sessionId.length > 255) {
    throw new StripeConnectError(
      "A valid Stripe Checkout Session is required",
      400,
      "checkout_session_invalid",
    );
  }
  // Resolve locally and authorize BEFORE contacting either Stripe environment.
  const [ownedAttempt] = await db.select().from(marketplacePaymentAttempts)
    .where(eq(marketplacePaymentAttempts.stripeCheckoutSessionId, sessionId));
  if (!ownedAttempt || ownedAttempt.customerId !== userId) {
    throw new StripeConnectError("Payment is not owned by this customer", 403, "ownership_required");
  }
  const mode = paymentStripeMode(ownedAttempt);
  assertStripeFinancialMode(mode);
  if (!sessionId.startsWith(`cs_${mode}_`)) {
    throw new StripeConnectError("Checkout Session mode does not match its payment", 409, "stripe_mode_mismatch");
  }
  const session = await stripeRequest(
    `/v1/checkout/sessions/${encodeURIComponent(sessionId)}`,
    { mode },
  );
  if (
    session.id !== sessionId ||
    !stripeModeMarkerMatches(session.livemode, mode) ||
    session.mode !== "payment" ||
    session.status !== "complete" ||
    session.payment_status !== "paid"
  ) {
    throw new StripeConnectError(
      "Checkout is not completed and paid",
      409,
      "checkout_not_paid",
    );
  }
  const [attempt] = await db
    .select()
    .from(marketplacePaymentAttempts)
    .where(eq(marketplacePaymentAttempts.stripeCheckoutSessionId, sessionId));
  if (!attempt) {
    throw new StripeConnectError(
      "Stripe Checkout payment was not found",
      404,
      "payment_not_found",
    );
  }
  const metadata = (session.metadata as StripeObject | undefined) ?? {};
  if (
    attempt.customerId !== userId ||
    session.client_reference_id !== attempt.resourceId ||
    session.amount_total !== attempt.amountCents ||
    session.currency !== attempt.currency.toLowerCase() ||
    metadata.payment_id !== attempt.id ||
    metadata.resource_type !== attempt.resourceType ||
    metadata.resource_id !== attempt.resourceId
  ) {
    throw new StripeConnectError(
      "Payment ownership does not match the signed-in customer",
      403,
      "ownership_required",
    );
  }
  const paymentIntentId =
    typeof session.payment_intent === "string" ? session.payment_intent : null;
  if (!paymentIntentId) {
    throw new StripeConnectError(
      "Paid Checkout is missing its Stripe PaymentIntent",
      409,
      "payment_intent_missing",
    );
  }

  const result = await db.transaction(async (tx) => {
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtext(${`payment:${attempt.id}`}))`,
    );
    const [currentAttempt] = await tx
      .select()
      .from(marketplacePaymentAttempts)
      .where(eq(marketplacePaymentAttempts.id, attempt.id));
    if (!currentAttempt) {
      throw new StripeConnectError(
        "Stripe Checkout payment was not found",
        404,
        "payment_not_found",
      );
    }
    const duplicate = currentAttempt.status === "paid";
    await tx
      .insert(marketplacePaymentEvents)
      .values({
        id: `stripe-event-${randomUUID()}`,
        eventId: `stripe-api-checkout-session:${sessionId}`,
        paymentId: currentAttempt.id,
        eventType: "checkout.session.reconciled",
        signature: "stripe_api_retrieval",
        signatureValid: "verified_api",
      })
      .onConflictDoNothing({ target: marketplacePaymentEvents.eventId });
    if (
      !["refunded", "partially_refunded", "disputed"].includes(
        currentAttempt.status,
      )
    ) {
      await tx
        .update(marketplacePaymentAttempts)
        .set({
          status: "paid",
          authorizationStatus: "succeeded",
          captureStatus: "succeeded",
          settlementStatus: "pending",
          stripePaymentIntentId: paymentIntentId,
          updatedAt: new Date(),
        })
        .where(eq(marketplacePaymentAttempts.id, currentAttempt.id));
      const table =
        currentAttempt.resourceType === "order"
          ? marketplaceOrders
          : marketplaceRides;
      await tx
        .update(table)
        .set({ paymentStatus: "paid", paymentId: currentAttempt.id })
        .where(and(
          eq(table.id, currentAttempt.resourceId),
          eq(table.paymentId, currentAttempt.id),
          eq(table.status, "awaiting_payment"),
        ));
      await tx
        .update(table)
        .set({
          status:
            currentAttempt.resourceType === "order"
              ? "pending"
              : "Searching for Driver",
        })
        .where(
          and(
            eq(table.id, currentAttempt.resourceId),
            eq(table.status, "awaiting_payment"),
            eq(table.paymentStatus, "paid"),
          ),
        );
      // Money is captured; if no live order/ride is linked to it, queue it for review.
      await flagIfOrphanedAfterPayment(tx, currentAttempt);
    }
    return {
      reconciled: true,
      duplicate,
      paymentId: currentAttempt.id,
      resourceType: currentAttempt.resourceType,
      resourceId: currentAttempt.resourceId,
      status: ["refunded", "partially_refunded", "disputed"].includes(currentAttempt.status)
        ? currentAttempt.status : "paid",
    };
  });
  await capturePurchase({
    paymentId: attempt.id, origin: "stripe_reconciliation", verified: true,
    livemode: session.livemode as boolean | undefined, paid: session.payment_status === "paid",
    amountCents: session.amount_total, currency: session.currency,
  });
  return result;
}

/**
 * Backfills the actual Stripe processing fee for an already-paid sandbox
 * payment. This helper performs Stripe GET requests only: it never creates a
 * PaymentIntent, Checkout Session, transfer, or payout.
 */
export async function reconcileStripeProcessingFee(paymentId: string) {
  if (!paymentId || paymentId.length > 255) {
    throw new StripeConnectError(
      "A bounded payment attempt ID is required",
      400,
      "payment_id_invalid",
    );
  }
  const [attempt] = await db
    .select()
    .from(marketplacePaymentAttempts)
    .where(eq(marketplacePaymentAttempts.id, paymentId));
  if (!attempt) {
    throw new StripeConnectError(
      "Stripe payment attempt was not found",
      404,
      "payment_not_found",
    );
  }
  const mode = paymentStripeMode(attempt);
  assertStripeFinancialMode(mode);
  if (
    !["paid", "partially_refunded", "refunded", "disputed"].includes(
      attempt.status,
    )
  ) {
    throw new StripeConnectError(
      "Processing fees can only be reconciled for an already-paid payment",
      409,
      "payment_not_paid",
    );
  }
  if (
    attempt.stripeProcessingFeeCents !== null &&
    attempt.stripeChargeId &&
    attempt.stripeBalanceTransactionId
  ) {
    return {
      paymentId: attempt.id,
      recorded: true,
      alreadyRecorded: true,
      stripeChargeId: attempt.stripeChargeId,
      stripeBalanceTransactionId: attempt.stripeBalanceTransactionId,
      stripeProcessingFeeCents: attempt.stripeProcessingFeeCents,
    };
  }

  let paymentIntentId = attempt.stripePaymentIntentId;
  if (!paymentIntentId) {
    if (!attempt.stripeCheckoutSessionId) {
      throw new StripeConnectError(
        "Paid payment has no linked Stripe PaymentIntent or Checkout Session",
        409,
        "payment_intent_missing",
      );
    }
    const session = await stripeRequest(
      `/v1/checkout/sessions/${encodeURIComponent(attempt.stripeCheckoutSessionId)}`,
      { mode },
    );
    const metadata = (session.metadata as StripeObject | undefined) ?? {};
    if (
      session.id !== attempt.stripeCheckoutSessionId ||
      !stripeModeMarkerMatches(session.livemode, mode) ||
      session.mode !== "payment" ||
      session.status !== "complete" ||
      session.payment_status !== "paid" ||
      session.amount_total !== attempt.amountCents ||
      typeof session.currency !== "string" ||
      session.currency.toLowerCase() !== attempt.currency.trim().toLowerCase() ||
      session.client_reference_id !== attempt.resourceId ||
      metadata.payment_id !== attempt.id ||
      metadata.resource_type !== attempt.resourceType ||
      metadata.resource_id !== attempt.resourceId
    ) {
      throw new StripeConnectError(
        "Paid Checkout Session does not match the stored payment owner",
        403,
        "processing_fee_ownership_mismatch",
      );
    }
    paymentIntentId = stripeObjectId(session.payment_intent);
  }
  if (!paymentIntentId) throw processingFeePendingError();

  const paymentIntent = await stripeRequest(
    `/v1/payment_intents/${encodeURIComponent(paymentIntentId)}`,
    { mode },
  );
  assertPaymentIntentMatchesAttempt(attempt, paymentIntent, paymentIntentId);

  const chargeId = stripeObjectId(paymentIntent.latest_charge);
  if (!chargeId) throw processingFeePendingError();
  const charge = await stripeRequest(
    `/v1/charges/${encodeURIComponent(chargeId)}`,
    { mode },
  );
  const details = await fetchVerifiedStripeProcessingFee(
    attempt,
    charge,
    paymentIntentId,
  );
  return {
    ...(await persistStripeProcessingFee(
      attempt.id,
      paymentIntentId,
      details,
    )),
  };
}

function statusForStripeEvent(type: string) {
  if (
    type === "payment_intent.payment_failed" ||
    type === "payment_intent.canceled" ||
    type === "checkout.session.async_payment_failed" ||
    type === "checkout.session.expired"
  ) {
    return { status: "failed", authorizationStatus: "failed", captureStatus: "failed" };
  }
  if (type === "payment_intent.processing") return { status: "processing" };
  if (type === "payment_intent.succeeded" || type === "checkout.session.completed" ||
      type === "checkout.session.async_payment_succeeded") {
    return { status: "paid", authorizationStatus: "succeeded", captureStatus: "succeeded", settlementStatus: "pending" };
  }
  return null;
}

export async function processStripeWebhook(
  rawBody: Buffer,
  signature: string | undefined,
  mode: StripeMode = "test",
) {
  if (mode === "live") getStripeSecret("live");
  const secret =
    mode === "live"
      ? process.env.STRIPE_LIVE_WEBHOOK_SECRET
      : process.env.STRIPE_WEBHOOK_SECRET;
  if (!secret) throw new StripeConnectError("Stripe webhook signing secret is not configured", 503, "webhook_secret_missing");
  if (!signature) throw new StripeConnectError("Stripe-Signature header is required", 400, "webhook_signature_missing");
  let signaturePart: string;
  try { signaturePart = verifiedWebhookSignature(rawBody, signature, secret); }
  catch (error) {
    const expired = error instanceof Error && error.message.includes("Expired");
    throw new StripeConnectError("Invalid or expired Stripe webhook signature", 400,
      expired ? "webhook_signature_expired" : "webhook_signature_invalid");
  }
  let event: StripeObject;
  try { event = JSON.parse(rawBody.toString("utf8")) as StripeObject; }
  catch { throw new StripeConnectError("Stripe webhook event is malformed", 400, "webhook_event_invalid"); }
  if (!event || typeof event !== "object" || Array.isArray(event)) {
    throw new StripeConnectError("Stripe webhook event is malformed", 400, "webhook_event_invalid");
  }
  const eventId = typeof event.id === "string"
    ? mode === "live" ? `stripe:live:${event.id}` : event.id : null;
  const eventType = typeof event.type === "string" ? event.type : null;
  if (!eventId || !eventType) throw new StripeConnectError("Stripe webhook event is malformed", 400, "webhook_event_invalid");
  if (mode === "test" && event.livemode === true) {
    throw new StripeConnectError(
      "Live-mode Stripe webhook events are disabled",
      503,
      "stripe_live_mode_disabled",
    );
  }
  if (!stripeModeMarkerMatches(event.livemode, mode)) {
    throw new StripeConnectError(
      "Stripe webhook event does not match the configured Stripe environment",
      400,
      "stripe_mode_mismatch",
    );
  }
  const eventObject = (event.data as StripeObject | undefined)?.object as StripeObject | undefined;
  if (!eventObject || typeof eventObject !== "object" || Array.isArray(eventObject)) {
    throw new StripeConnectError("Stripe webhook object is malformed", 400, "webhook_event_invalid");
  }
  // Accounting failure must remain retryable, including after a partially
  // recorded invoice. Existing event deduplication must not skip reconciliation.
  // LIVE getStripeSecret/financial validation and signature/mode checks above
  // are deliberately unchanged; the receipt-only endpoint never calls this.
  try {
    await reconcileStripeTaxWebhook(pool, rawBody, signature, mode, secret,
      path => stripeRequest(path, { mode }));
  } catch (error) {
    logger.warn({ code: "stripe_accounting_pending", stage: "tax_reconciliation",
      causeCode: financialFailureCode(error), mode,
      eventId: /^((stripe:live:)?evt_[A-Za-z0-9_-]{1,180})$/.test(eventId) ? eventId : "unclassified",
      eventType: /^[a-z0-9_.]{1,100}$/.test(eventType) ? eventType : "unclassified",
    }, "Stripe accounting requires retry; financial history was not bypassed");
    throw new StripeConnectError("Stripe accounting reconciliation is pending", 503, "stripe_accounting_pending");
  }
  if (eventType.startsWith("payout.")) {
    return recordConnectedBankPayout(event, mode, stripeRequest);
  }

  if (eventType === "account.updated" && typeof eventObject?.id === "string") {
    if (!stripeModeMarkerMatches(eventObject.livemode, mode)) {
      throw new StripeConnectError("Account event mode mismatch", 409, "stripe_mode_mismatch");
    }
    const accountObject = await stripeRequest(stripeAccountRetrievePath(eventObject.id), { mode });
    const [provider] = await db
      .select()
      .from(marketplaceProviderAccounts)
      .where(eq(mode === "live" ? marketplaceProviderAccounts.stripeLiveAccountId :
        marketplaceProviderAccounts.stripeAccountId, eventObject.id));
    if (provider) {
      await persistOwnerStripeState(
        {
          type: "provider",
          ownerId: provider.clerkUserId,
          resourceId: provider.providerId,
          accountId: mode === "live" ? provider.stripeLiveAccountId : provider.stripeAccountId,
          row: provider,
        },
        accountObject, mode,
      );
    } else {
      const [courier] = await db
        .select()
        .from(marketplaceDriverAccounts)
        .where(eq(mode === "live" ? marketplaceDriverAccounts.stripeLiveAccountId :
          marketplaceDriverAccounts.stripeAccountId, eventObject.id));
      if (courier) {
        await persistOwnerStripeState(
          {
            type: "courier",
            ownerId: courier.clerkUserId,
            resourceId: courier.driverId,
            accountId: mode === "live" ? courier.stripeLiveAccountId : courier.stripeAccountId,
            row: courier,
          },
          accountObject, mode,
        );
      }
    }
    return { received: true, accountUpdated: true };
  }
  if (eventType === "charge.succeeded" || eventType === "charge.updated") {
    if (eventType === "charge.updated" && eventObject?.status !== "succeeded") {
      return { received: true, ignored: true, reason: "charge_not_succeeded" };
    }
    return processStripeChargeFeeWebhook(
      eventId,
      signaturePart,
      eventObject,
      mode,
      eventType,
    );
  }
  const attempt = await stripeAttemptForEvent(event);
  const eventObjectId = typeof eventObject?.id === "string" ? eventObject.id : null;
  if (
    (eventType === "transfer.failed" || eventType === "transfer.reversed") &&
    eventObjectId
  ) {
    const [payout] = await db
      .select()
      .from(marketplacePayouts)
      .where(eq(marketplacePayouts.stripeTransferId, eventObjectId));
    if (payout) {
      const [payoutAttempt] = await db.select().from(marketplacePaymentAttempts)
        .where(eq(marketplacePaymentAttempts.id, payout.paymentId));
      if (!payoutAttempt || paymentStripeMode(payoutAttempt) !== mode ||
          !stripeModeMarkerMatches(eventObject?.livemode, mode)) {
        throw new StripeConnectError("Transfer event mode does not match its payment", 409, "stripe_mode_mismatch");
      }
      const currentTransfer = eventType === "transfer.reversed"
        ? await stripeRequest(`/v1/transfers/${encodeURIComponent(eventObjectId)}`, { mode })
        : null;
      if (currentTransfer && (
        currentTransfer.id !== eventObjectId ||
        currentTransfer.amount !== payout.amountCents ||
        stripeObjectId(currentTransfer.destination) !== payout.stripeDestinationAccountId ||
        currentTransfer.transfer_group !== payout.stripeTransferGroup ||
        !stripeModeMarkerMatches(currentTransfer.livemode, mode) ||
        !Number.isSafeInteger(currentTransfer.amount_reversed)
      )) {
        throw new StripeConnectError("Stripe courier transfer reversal could not be verified", 409, "courier_reversal_unverified");
      }
      return db.transaction(async (tx) => {
        const [storedEvent] = await tx
          .insert(marketplacePaymentEvents)
          .values({
            id: `stripe-event-${randomUUID()}`,
            eventId,
            paymentId: payout.paymentId,
            eventType,
            signature: signaturePart,
            signatureValid: "verified",
          })
          .onConflictDoNothing({ target: marketplacePaymentEvents.eventId })
          .returning({ id: marketplacePaymentEvents.id });
        if (!storedEvent) return { received: true, duplicate: true };
        await tx.execute(
          sql`select pg_advisory_xact_lock(hashtext(${`payout:${payout.id}`}))`,
        );
        const failureCode =
          typeof eventObject?.failure_code === "string"
            ? eventObject.failure_code
            : null;
        const reversalId =
          typeof eventObject?.reversal === "string"
            ? eventObject.reversal
            : payout.stripeTransferReversalId;
        const fullyReversed = currentTransfer?.amount_reversed === payout.amountCents;
        await tx
          .update(marketplacePayouts)
          .set({
            status: eventType === "transfer.reversed"
              ? fullyReversed ? "reversed" : "partially_reversed"
              : "failed",
            settlementStatus: eventType === "transfer.reversed"
              ? fullyReversed ? "reversed" : "partially_reversed"
              : "failed",
            failureCode,
            stripeTransferReversalId: reversalId,
          })
          .where(eq(marketplacePayouts.id, payout.id));
        return { received: true, payoutUpdated: true };
      });
    }
  }
  if (!attempt) return { received: true, ignored: true };
  if (
    !stripeAttemptModeMatches(
      attempt.stripeMode,
      mode,
      // Refund objects do not carry livemode. Use their verified signed event
      // mode, then reconcile against the original mode-bound intent and charge.
      eventObject?.livemode ??
        (eventType.startsWith("refund.") && eventObject?.object === "refund" ? mode === "live" : undefined),
    )
  ) {
    throw new StripeConnectError(
      "Stripe webhook mode does not match the stored payment attempt",
      409,
      "stripe_mode_mismatch",
    );
  }
  if (eventType.startsWith("charge.dispute.") && typeof eventObject?.id === "string") {
    // Re-read Stripe to avoid reopening a closed dispute on an older delivery.
    const dispute = await stripeRequest(`/v1/disputes/${encodeURIComponent(eventObject.id)}`, { mode });
    if (dispute.id !== eventObject.id || !stripeModeMarkerMatches(dispute.livemode, mode) ||
        stripeObjectId(dispute.payment_intent) !== attempt.stripePaymentIntentId ||
        typeof dispute.currency !== "string" || dispute.currency.toLowerCase() !== attempt.currency.toLowerCase() ||
        !Number.isSafeInteger(dispute.amount) || (dispute.amount as number) <= 0 ||
        (dispute.amount as number) > attempt.amountCents) {
      throw new StripeConnectError("Dispute evidence does not match its payment", 409, "dispute_payment_mismatch");
    }
    return db.transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`payment:${attempt.id}`}))`);
      const [stored] = await tx.insert(marketplacePaymentEvents).values({
        id: `stripe-event-${randomUUID()}`, eventId, paymentId: attempt.id, eventType,
        signature: signaturePart, signatureValid: "verified",
      }).onConflictDoNothing({ target: marketplacePaymentEvents.eventId }).returning();
      if (!stored) return { received: true, duplicate: true };
      const closed = ["won", "lost", "warning_closed"].includes(String(dispute.status));
      const [existing] = await tx.select().from(marketplacePaymentDisputes)
        .where(and(eq(marketplacePaymentDisputes.paymentId, attempt.id),
          eq(marketplacePaymentDisputes.stripeDisputeId, eventObject.id as string)));
      const values = {
        status: closed ? "closed" : "open", reason: String(dispute.reason ?? "stripe_dispute"),
        amountCents: dispute.amount as number, resolution: closed ? String(dispute.status) : null,
        resolvedAt: closed ? new Date() : null,
      };
      if (existing) await tx.update(marketplacePaymentDisputes).set(values)
        .where(eq(marketplacePaymentDisputes.id, existing.id));
      else await tx.insert(marketplacePaymentDisputes).values({
        ...values, id: `stripe-dispute-${randomUUID()}`, paymentId: attempt.id,
        resourceType: attempt.resourceType, resourceId: attempt.resourceId,
        stripeDisputeId: eventObject.id as string,
      });
      const refunds = await tx.select().from(marketplaceRefunds)
        .where(eq(marketplaceRefunds.paymentId, attempt.id));
      const refunded = refunds.filter((row) => ["succeeded", "reconciliation_required"].includes(row.status))
        .reduce((sum, row) => sum + row.amountCents, 0);
      // Lost disputes remain financially held; they are not labelled refunded.
      const otherDisputes = await tx.select().from(marketplacePaymentDisputes)
        .where(eq(marketplacePaymentDisputes.paymentId, attempt.id));
      const otherHold = otherDisputes.some((row) => row.stripeDisputeId !== dispute.id &&
        (row.status === "open" || row.resolution === "lost"));
      const status = !closed || dispute.status === "lost" || otherHold ? "disputed" :
        refunded >= attempt.amountCents ? "refunded" : refunded > 0 ? "partially_refunded" : "paid";
      await tx.update(marketplacePaymentAttempts).set({ status, updatedAt: new Date() })
        .where(eq(marketplacePaymentAttempts.id, attempt.id));
      const table = attempt.resourceType === "order" ? marketplaceOrders : marketplaceRides;
      await tx.update(table).set({ paymentStatus: status })
        .where(and(eq(table.id, attempt.resourceId), eq(table.paymentId, attempt.id)));
      // No automatic dispute debit/recovery transfer: require reviewed ledger evidence.
      await tx.update(marketplacePayouts).set({ failureCode: "dispute_review_required" })
        .where(eq(marketplacePayouts.paymentId, attempt.id));
      return { received: true, disputeUpdated: true, status };
    });
  }
  if (
    attempt.stripeMode === "live" &&
    attempt.resourceType === "order" &&
    attempt.stripeDestinationAccountId &&
    (eventType.startsWith("payment_intent.") ||
      eventType.startsWith("checkout.session.")) &&
    !stripeDestinationMatches(
      attempt.stripeDestinationAccountId,
      (eventObject?.metadata as StripeObject | undefined)
        ?.destination_account_id,
    )
  ) {
    throw new StripeConnectError(
      "Stripe event destination does not match the stored payment recipient",
      409,
      "stripe_destination_mismatch",
    );
  }
  if (
    (eventType === "checkout.session.completed" || eventType === "checkout.session.async_payment_succeeded") &&
    eventObject?.payment_status !== "paid"
  ) {
    return { received: true, ignored: true, reason: "checkout_not_paid" };
  }
  // Only explicit families act on a payment; everything else is acknowledged and ignored.
  if (paymentEventFamily(eventType) === "unhandled") return { received: true, ignored: true };
  const next = statusForStripeEvent(eventType);
  if (!paymentEventMatches(attempt, eventType, eventObject ?? {})) {
    throw new StripeConnectError("Stripe event amount, currency or ownership does not match the quote",
      409, "stripe_payment_evidence_mismatch");
  }
  if (
    (eventType === "charge.refunded" ||
      eventType === "refund.created" ||
      eventType === "refund.updated" ||
      eventType === "refund.failed")
  ) {
    const { reconcileOrderStripeRefunds } = await import("./stripe-refunds");
    return reconcileOrderStripeRefunds(attempt.id, {
      id: eventId,
      type: eventType,
      signature: signaturePart,
      amountRefunded: eventType === "charge.refunded" && typeof eventObject?.amount_refunded === "number"
        ? eventObject.amount_refunded
        : undefined,
    });
  }
  if (!next) return { received: true, ignored: true };
  const result = await db.transaction(async (tx) => {
    const [storedEvent] = await tx
      .insert(marketplacePaymentEvents)
      .values({
        id: `stripe-event-${randomUUID()}`,
        eventId,
        paymentId: attempt.id,
        eventType,
        signature: signaturePart,
        signatureValid: "verified",
      })
      .onConflictDoNothing({ target: marketplacePaymentEvents.eventId })
      .returning({ id: marketplacePaymentEvents.id });
    if (!storedEvent) return { received: true, duplicate: true };

    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtext(${`payment:${attempt.id}`}))`,
    );
    const [currentAttempt] = await tx
      .select()
      .from(marketplacePaymentAttempts)
      .where(eq(marketplacePaymentAttempts.id, attempt.id));
    if (!currentAttempt) return { received: true, ignored: true };

    const protectedAfterPayment = new Set([
      "paid",
      "refunded",
      "partially_refunded",
      "disputed",
    ]);
    const nextWouldRegress =
      (["failed", "processing"].includes(next.status) &&
        protectedAfterPayment.has(currentAttempt.status)) ||
      (next.status === "paid" &&
        ["refunded", "partially_refunded", "disputed"].includes(currentAttempt.status));

    if (!nextWouldRegress) {
      const metadata = (eventObject?.metadata as StripeObject | undefined) ?? {};
      const eventPaymentIntentId =
        metadata.payment_id === currentAttempt.id &&
        metadata.resource_type === currentAttempt.resourceType &&
        metadata.resource_id === currentAttempt.resourceId
          ? eventType.startsWith("payment_intent.")
            ? stripeObjectId(eventObject?.id)
            : eventType.startsWith("checkout.session.")
              ? stripeObjectId(eventObject?.payment_intent)
              : null
          : null;
      if (
        eventPaymentIntentId &&
        currentAttempt.stripePaymentIntentId &&
        currentAttempt.stripePaymentIntentId !== eventPaymentIntentId
      ) {
        throw new StripeConnectError(
          "Stripe PaymentIntent does not match the stored payment owner",
          403,
          "payment_intent_ownership_mismatch",
        );
      }
      await tx
        .update(marketplacePaymentAttempts)
        .set({
          ...next,
          ...(eventPaymentIntentId
            ? { stripePaymentIntentId: eventPaymentIntentId }
            : {}),
          updatedAt: new Date(),
        })
        .where(eq(marketplacePaymentAttempts.id, currentAttempt.id));
    }
    if (!nextWouldRegress) {
      const table =
        currentAttempt.resourceType === "order"
          ? marketplaceOrders
          : marketplaceRides;
      const status = next.status as "paid" | "failed" | "processing" | "disputed";
      await tx
        .update(table)
        .set({ paymentStatus: status, paymentId: currentAttempt.id })
        .where(
          status === "paid"
            ? and(
                eq(table.id, currentAttempt.resourceId),
                eq(table.paymentId, currentAttempt.id),
                eq(table.status, "awaiting_payment"),
              )
            : and(
                eq(table.id, currentAttempt.resourceId),
                eq(table.paymentId, currentAttempt.id),
                ...(status === "disputed" ? [] : [ne(table.paymentStatus, "paid")]),
              ),
        );
      if (status === "paid") {
        await tx
          .update(table)
          .set({
            status:
              currentAttempt.resourceType === "order"
                ? "pending"
                : "Searching for Driver",
          })
          .where(
            and(
              eq(table.id, currentAttempt.resourceId),
              eq(table.status, "awaiting_payment"),
              eq(table.paymentStatus, "paid"),
            ),
          );
        // Money is captured; if no live order/ride is linked to it, queue it for review.
        await flagIfOrphanedAfterPayment(tx, currentAttempt);
      }
    }
    return { received: true };
  });
  if (eventType === "payment_intent.succeeded") {
    // The payment is committed before this GET-only fee reconciliation. If
    // Stripe has not assigned a balance transaction yet, return 503 so it
    // retries the same event; duplicate deliveries retry this step too.
    // A later successful charge.updated can also fill the verified fee.
    await reconcileStripeProcessingFee(attempt.id);
  }
  if (next.status === "paid") await capturePurchase({
    paymentId: attempt.id, origin: "stripe_webhook", verified: true,
    livemode: event.livemode as boolean | undefined, paid: true,
    amountCents: eventType.startsWith("checkout.session.") ? eventObject?.amount_total : eventObject?.amount_received,
    currency: eventObject?.currency,
  });
  return result;
}

export async function createStripeTransfers(
  userId: string,
  resourceType: PaymentResourceType,
  resourceId: string,
) {
  const resource = await findPaymentResource(resourceType, resourceId);
  if (!resource) throw new StripeConnectError("Payment resource not found", 404, "resource_not_found");
  if (resource.customerId !== userId) throw new StripeConnectError("Payment ownership does not match the signed-in customer", 403, "ownership_required");
  if (!resource.paymentId) throw new StripeConnectError("No payment exists for this resource", 409, "payment_required");
  const [attempt] = await db.select().from(marketplacePaymentAttempts).where(eq(marketplacePaymentAttempts.id, resource.paymentId));
  if (!attempt || attempt.status !== "paid" || !attempt.stripePaymentIntentId || !attempt.stripeTransferGroup) throw new StripeConnectError("Payment is not ready for transfers", 409, "payment_not_ready");
  if (resource.type !== "ride") {
    throw new StripeConnectError(
      "Destination-charged orders are paid out through the original Stripe charge",
      409,
      "separate_transfer_not_allowed",
    );
  }
  if (!["trip completed", "completed"].includes(resource.lifecycleStatus.trim().toLowerCase())) {
    throw new StripeConnectError("Ride transfers require a completed trip", 409, "service_not_completed");
  }
  const { settleRideDriver } = await import("./ride-driver-settlement");
  return settleRideDriver(resourceId, userId);
}
