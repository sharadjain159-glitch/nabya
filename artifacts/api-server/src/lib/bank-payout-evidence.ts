import { and, eq, desc, sql } from "drizzle-orm";
import { db, marketplaceBankPayoutEvidence, marketplaceProviderAccounts, marketplaceDriverAccounts } from "@workspace/db";
import type { StripeObject, StripeMode } from "./stripe-connect";
import { stripeModeMarkerMatches } from "./stripe-live-eligibility";

export function validateBankPayout(payout: StripeObject, id: string, mode: StripeMode) {
  if (!/^po_[A-Za-z0-9]+$/.test(id) || payout.id !== id ||
      !stripeModeMarkerMatches(payout.livemode, mode) ||
      !Number.isSafeInteger(payout.amount) || Number(payout.amount) <= 0 ||
      payout.currency !== "aud" || payout.type !== "bank_account" ||
      !["pending", "in_transit", "paid", "failed", "canceled"].includes(String(payout.status)) ||
      !Number.isSafeInteger(payout.arrival_date) || Number(payout.arrival_date) <= 0) {
    throw new Error("Bank payout evidence could not be verified");
  }
  return {
    amountCents: Number(payout.amount), currency: "aud", status: String(payout.status),
    arrivalDate: new Date(Number(payout.arrival_date) * 1000),
    failureCode: typeof payout.failure_code === "string" ? payout.failure_code.slice(0, 100) : null,
  };
}

/** Called only AFTER endpoint signature and event-mode verification. GET-only Stripe reconciliation. */
export async function recordConnectedBankPayout(
  event: StripeObject, mode: StripeMode,
  retrieve: (path: string, options: {mode: StripeMode; connectedAccountId: string}) => Promise<StripeObject>,
) {
  const accountId = typeof event.account === "string" ? event.account : "";
  const object = (event.data as StripeObject | undefined)?.object as StripeObject | undefined;
  const payoutId = typeof object?.id === "string" ? object.id : "";
  if (!stripeModeMarkerMatches(event.livemode, mode) || typeof event.id !== "string" || !event.id) {
    throw new Error("Bank payout event identity or mode mismatch");
  }
  if (!/^acct_[A-Za-z0-9]+$/.test(accountId)) return { received: true, ignored: "platform_or_unbound_bank_payout" };
  if (!stripeModeMarkerMatches(object?.livemode, mode)) throw new Error("Bank payout event mode mismatch");
  const [provider] = await db.select().from(marketplaceProviderAccounts).where(eq(
    mode === "live" ? marketplaceProviderAccounts.stripeLiveAccountId : marketplaceProviderAccounts.stripeAccountId, accountId,
  )).limit(1);
  const [courier] = await db.select().from(marketplaceDriverAccounts).where(eq(
    mode === "live" ? marketplaceDriverAccounts.stripeLiveAccountId : marketplaceDriverAccounts.stripeAccountId, accountId,
  )).limit(1);
  if ((!provider && !courier) || (provider && courier && provider.clerkUserId !== courier.clerkUserId)) {
    return { received: true, ignored: "unknown_or_ambiguous_bank_payout_owner" };
  }
  if ((provider ?? courier)?.stripeCountry !== "AU") throw new Error("Australian connected account required");
  if (object?.type !== "bank_account") return { received: true, ignored: "not_a_bank_account_payout" };
  if (!/^po_[A-Za-z0-9]+$/.test(payoutId)) throw new Error("Bank payout ID required; transfer IDs are not bank payouts");
  const fresh = await retrieve(`/v1/payouts/${encodeURIComponent(payoutId)}`, { mode, connectedAccountId: accountId });
  const values = validateBankPayout(fresh, payoutId, mode);
  if (values.amountCents !== object?.amount || values.currency !== object?.currency) throw new Error("Bank payout event amount mismatch");
  const id = `${mode}:${accountId}:${payoutId}`;
  await db.transaction(async tx => {
    await tx.execute(sqlLock(id));
    const [existing] = await tx.select().from(marketplaceBankPayoutEvidence)
      .where(eq(marketplaceBankPayoutEvidence.id, id)).limit(1);
    // Replayed/stale pending observations must not undo a terminal observation.
    if (existing && ["paid","failed","canceled"].includes(existing.status) &&
        ["pending","in_transit"].includes(values.status)) return;
    await tx.insert(marketplaceBankPayoutEvidence).values({
      id, ...values, stripeMode: mode, stripeAccountId: accountId, stripePayoutId: payoutId,
      ownerUserId: (provider ?? courier)!.clerkUserId,
      recipientType: provider && courier ? "provider_and_courier" : provider ? "provider" : "courier",
      lastEventId: String(event.id), observedAt: new Date(),
    }).onConflictDoUpdate({ target: marketplaceBankPayoutEvidence.id,
      set: {...values, lastEventId: String(event.id), observedAt: new Date()} });
  });
  return { received: true, bankPayoutObserved: true, bankArrivalVerified: false };
}
function sqlLock(id: string) { return sql`select pg_advisory_xact_lock(hashtext(${`bank-payout:${id}`}))`; }

export async function ownedBankPayoutEvidence(userId: string) {
  const rows = await db.select().from(marketplaceBankPayoutEvidence)
    .where(and(eq(marketplaceBankPayoutEvidence.ownerUserId, userId)))
    .orderBy(desc(marketplaceBankPayoutEvidence.observedAt)).limit(20);
  return rows.map(row => ({
    payoutReference: row.stripePayoutId,
    mode: row.stripeMode, status: row.status, amountCents: row.amountCents, currency: row.currency,
    observedAt: row.observedAt.toISOString(), arrivalDate: row.arrivalDate?.toISOString() ?? null,
    failureCode: row.failureCode, bankArrivalVerified: false as const,
  }));
}
