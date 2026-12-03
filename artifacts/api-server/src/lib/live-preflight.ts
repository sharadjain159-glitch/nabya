import { eq, sql } from "drizzle-orm";
import { db, marketplaceSettings } from "@workspace/db";
import { getActiveStripeMode } from "./stripe-connect";

/**
 * Read-only LIVE switch-over preflight. It reports environment variable NAMES
 * as present/missing and never returns, logs or serialises a value. It issues
 * SELECTs only and calls no Stripe API.
 */
export const SECRET_NAMES = [
  "STRIPE_SECRET_KEY",
  "STRIPE_WEBHOOK_SECRET",
  "STRIPE_LIVE_SECRET_KEY",
  "STRIPE_LIVE_WEBHOOK_SECRET",
  "STRIPE_LIVE_RECEIPT_WEBHOOK_SECRET",
  "CLERK_SECRET_KEY",
] as const;

const CANONICAL_HOST = "nabya.com.au";
const EXPECTED_COMMISSION_PERCENT = 14;

export type PreflightFacts = {
  activeMode: "test" | "live" | "unavailable";
  liveFlagSet: boolean;
  receiptWebhookEnabled?: boolean;
  newPaymentsPaused?: boolean;
  liveOnboardingEnabled?: boolean;
  secretsPresent: Record<string, boolean>;
  replitDomains: string[];
  corsOriginsSet: boolean;
  commissionPercent: number | null;
  attemptsByMode: { test: number; live: number; unclassified: number };
  recoveryWorkerOptedIn: boolean;
};

export type PreflightCheck = {
  id: string;
  status: "ok" | "warn" | "fail" | "missing" | "info";
  detail: string;
};

const isPresent = (name: string) => Boolean(process.env[name]?.trim());

export async function loadPreflightFacts(): Promise<PreflightFacts> {
  let activeMode: PreflightFacts["activeMode"] = "unavailable";
  try {
    activeMode = getActiveStripeMode();
  } catch {
    // Mode resolution failed; the report must fail its active-mode check rather
    // than certifying LIVE from secret presence. Checkout itself fails closed.
  }
  const [settings] = await db
    .select({ commission: marketplaceSettings.commission })
    .from(marketplaceSettings)
    .where(eq(marketplaceSettings.id, "default"));
  const counts = await db.execute(sql`
    select coalesce(stripe_mode, '') as mode, count(*)::int as n
    from marketplace_payment_attempts group by 1`);
  const attemptsByMode = { test: 0, live: 0, unclassified: 0 };
  for (const row of counts.rows as { mode: string; n: number }[]) {
    if (row.mode === "test") attemptsByMode.test += row.n;
    else if (row.mode === "live") attemptsByMode.live += row.n;
    else attemptsByMode.unclassified += row.n;
  }
  return {
    activeMode,
    liveFlagSet: process.env.NABYA_LIVE_PAYMENTS_ENABLED === "true",
    receiptWebhookEnabled: process.env.NABYA_LIVE_WEBHOOK_RECEIPTS_ENABLED === "true",
    newPaymentsPaused: process.env.NABYA_NEW_PAYMENTS_PAUSED === "true",
    liveOnboardingEnabled: process.env.NABYA_LIVE_ONBOARDING_ENABLED === "true",
    secretsPresent: Object.fromEntries(SECRET_NAMES.map((name) => [name, isPresent(name)])),
    replitDomains: (process.env.REPLIT_DOMAINS ?? "").split(",").map((h) => h.trim()).filter(Boolean),
    corsOriginsSet: isPresent("CORS_ORIGINS"),
    commissionPercent: settings ? Number(settings.commission) : null,
    attemptsByMode,
    recoveryWorkerOptedIn: process.env.NABYA_FINANCIAL_RECOVERY_ENABLED === "true",
  };
}

export function buildLivePreflight(facts: PreflightFacts) {
  const checks: PreflightCheck[] = [];
  const add = (id: string, status: PreflightCheck["status"], detail: string) =>
    checks.push({ id, status, detail });

  add("active-mode", facts.activeMode === "live" ? "ok" : "fail",
    facts.activeMode === "live"
      ? "Checkout resolves to LIVE mode."
      : "Checkout does not resolve to LIVE mode. Resolve the environment and financial source gates before cutover; secret presence alone is insufficient.");
  add("live-flag", "info", `NABYA_LIVE_PAYMENTS_ENABLED is ${facts.liveFlagSet ? "set to true" : "not set to true"}.`);
  add("new-payments-paused", facts.newPaymentsPaused ? "fail" : "ok",
    facts.newPaymentsPaused ? "New checkout is paused by NABYA_NEW_PAYMENTS_PAUSED; existing payment reconciliation remains enabled." : "New checkout is not paused.");
  add("live-onboarding", "info", `Separate LIVE partner onboarding is ${facts.liveOnboardingEnabled ? "enabled" : "not enabled"}; eligible existing accounts can still resume in active LIVE mode.`);

  for (const name of ["STRIPE_SECRET_KEY", "STRIPE_WEBHOOK_SECRET", "CLERK_SECRET_KEY"]) {
    add(`test-secret-${name}`, facts.secretsPresent[name] ? "ok" : "fail",
      `${name} is ${facts.secretsPresent[name] ? "present" : "missing"} (value never read).`);
  }
  for (const name of ["STRIPE_LIVE_SECRET_KEY", "STRIPE_LIVE_WEBHOOK_SECRET", "STRIPE_LIVE_RECEIPT_WEBHOOK_SECRET"]) {
    if (name === "STRIPE_LIVE_RECEIPT_WEBHOOK_SECRET" && !facts.receiptWebhookEnabled) {
      add(`live-secret-${name}`, "info", "Receipt-only diagnostics are disabled; their dedicated secret is optional and does not process payments.");
      continue;
    }
    add(`live-secret-${name}`, facts.secretsPresent[name] ? "ok" : "missing",
      `${name} is ${facts.secretsPresent[name] ? "present" : "missing"} (value never read).`);
  }
  add("live-flag-set", facts.liveFlagSet ? "ok" : "missing",
    "NABYA_LIVE_PAYMENTS_ENABLED must be true at cutover (and only after the source lock is reviewed).");

  const hasCanonical = facts.replitDomains.some((host) => host.toLowerCase() === CANONICAL_HOST);
  add("replit-domains", hasCanonical ? "ok" : "warn",
    hasCanonical
      ? `REPLIT_DOMAINS includes ${CANONICAL_HOST}.`
      : `REPLIT_DOMAINS does not list ${CANONICAL_HOST} (onboarding return URLs no longer depend on it, but confirm the production domain setup).`);
  add("cors-origins", facts.corsOriginsSet ? "ok" : "warn",
    facts.corsOriginsSet ? "CORS_ORIGINS is set." : "CORS_ORIGINS is not set.");

  const commissionOk = facts.commissionPercent === EXPECTED_COMMISSION_PERCENT;
  add("commission", commissionOk ? "ok" : "fail",
    facts.commissionPercent === null
      ? "No marketplace_settings row found; expected commission 14."
      : `marketplace_settings.commission reads ${facts.commissionPercent}; expected ${EXPECTED_COMMISSION_PERCENT}. ${commissionOk ? "" : "Change it only via the existing compare-and-set admin path; never reprice historical orders."}`.trim());

  const { test, live, unclassified } = facts.attemptsByMode;
  add("history-modes", "info", `Stored payment attempts: ${test} TEST, ${live} LIVE, ${unclassified} unclassified. The LIVE flag never changes stored rows.`);
  add("history-unclassified", unclassified > 0 ? "warn" : "ok",
    unclassified > 0
      ? `${unclassified} legacy attempt(s) have no recorded mode. They are rejected by strict mode checks and must be left alone.`
      : "No attempts without a recorded mode.");
  add("recovery-worker", "info",
    `NABYA_FINANCIAL_RECOVERY_ENABLED is ${facts.recoveryWorkerOptedIn ? "true" : "not true"}; enable only after written owner approval (see B7).`);

  const blockers = checks
    .filter((check) => check.status === "fail" || check.status === "missing")
    .map((check) => check.id);
  return {
    generatedAt: new Date().toISOString(),
    activeMode: facts.activeMode,
    readyForLive: blockers.length === 0,
    blockers,
    checks,
  };
}
