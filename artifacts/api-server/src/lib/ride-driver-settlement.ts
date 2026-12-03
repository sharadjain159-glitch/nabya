import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import {
  db, withFinancialOrderLock, marketplacePaymentAttempts, marketplaceDriverAccounts,
  marketplaceDriverProfiles, marketplacePaymentDisputes, marketplaceRefunds, marketplacePayouts,
  marketplaceProviderAccounts,
} from "@workspace/db";
import { findPaymentResource } from "./marketplace-payments";
import {
  assertStripeFinancialMode, liveDestinationAccountFor, stripeModeMarkerMatches,
  stripeRequest, StripeConnectError, type StripeObject,
} from "./stripe-connect";
import { paymentStripeMode } from "./stripe-verification";
import { completionHoldsPayout } from "./completion-confirmation";
import { isMarketplacePayoutReady } from "./marketplace-readiness";
import { isHistoricalDriverProfileId } from "./marketplace-stage2-backfill";
import { assertFrozenCheckoutRecipient } from "./checkout-allocation";

function objectId(value: unknown): string | null {
  if (typeof value === "string") return value;
  return value && typeof value === "object" && "id" in value &&
    typeof value.id === "string" ? value.id : null;
}

/** Reserve the immutable obligation BEFORE POST; ambiguous outcomes are never blindly reposted. */
export async function settleRideDriver(rideId: string, customerId: string) {
  return withFinancialOrderLock(rideId, async () => {
    const resource = await findPaymentResource("ride", rideId);
    if (!resource || resource.customerId !== customerId || !resource.paymentId ||
        !resource.assignedDriverId || resource.driverEarningsCents <= 0 ||
        resource.paymentStatus !== "paid" ||
        !["trip completed", "completed"].includes(resource.lifecycleStatus.toLowerCase())) {
      throw new StripeConnectError("Completed paid owned ride with an assigned driver is required", 409, "ride_not_payable");
    }
    if (await completionHoldsPayout("ride", rideId)) {
      throw new StripeConnectError(
        "Customer confirmation or an admin release is required before the driver is paid",
        409,
        "completion_not_confirmed",
      );
    }
    const [attempt] = await db.select().from(marketplacePaymentAttempts)
      .where(eq(marketplacePaymentAttempts.id, resource.paymentId));
    if (!attempt || attempt.resourceType !== "ride" || attempt.resourceId !== rideId ||
        attempt.customerId !== customerId || attempt.status !== "paid" ||
        attempt.captureStatus !== "succeeded" || !attempt.stripePaymentIntentId ||
        !attempt.stripeTransferGroup || attempt.currency !== "aud") {
      throw new StripeConnectError("Verified captured ride payment is required", 409, "payment_not_ready");
    }
    const mode = paymentStripeMode(attempt);
    assertStripeFinancialMode(mode);
    const [owner] = await db.select().from(marketplaceDriverAccounts)
      .where(eq(marketplaceDriverAccounts.driverId, resource.assignedDriverId));
    const [profile] = await db.select().from(marketplaceDriverProfiles)
      .where(eq(marketplaceDriverProfiles.driverId, resource.assignedDriverId));
    if (!owner || !profile || profile.status !== "active" || !profile.services.includes("rides") ||
        isHistoricalDriverProfileId(owner.driverId) || owner.status !== "active" ||
        (mode === "test" && !isMarketplacePayoutReady(owner))) {
      throw new StripeConnectError("Ride driver is not an eligible connected recipient", 409, "recipient_not_ready");
    }
    const [conflict] = await db.select({ id: marketplaceProviderAccounts.providerId })
      .from(marketplaceProviderAccounts).where(eq(marketplaceProviderAccounts.clerkUserId, owner.clerkUserId));
    if (conflict) throw new StripeConnectError("Driver ownership is ambiguous", 409, "recipient_ownership_conflict");
    const destination = mode === "live" ? await liveDestinationAccountFor(resource, undefined, "settlement") : owner.stripeAccountId;
    if (!destination) throw new StripeConnectError("Driver destination missing", 409, "recipient_not_ready");
    await assertFrozenCheckoutRecipient(attempt.id, "courier", owner.driverId, destination, resource.driverEarningsCents);
    const [refund] = await db.select().from(marketplaceRefunds)
      .where(eq(marketplaceRefunds.paymentId, attempt.id)).limit(1);
    const [dispute] = await db.select().from(marketplacePaymentDisputes)
      .where(eq(marketplacePaymentDisputes.paymentId, attempt.id)).limit(1);
    if (refund || dispute) throw new StripeConnectError("Refund or dispute requires reviewed settlement", 409, "settlement_review_required");
    const intent = await stripeRequest(`/v1/payment_intents/${encodeURIComponent(attempt.stripePaymentIntentId)}`, { mode });
    const chargeId = objectId(intent.latest_charge);
    if (!stripeModeMarkerMatches(intent.livemode, mode) || intent.status !== "succeeded" ||
        intent.amount !== attempt.amountCents || intent.currency !== "aud" || !chargeId ||
        (intent.metadata as StripeObject | undefined)?.payment_id !== attempt.id) {
      throw new StripeConnectError("Ride payment evidence mismatch", 409, "ride_payment_mismatch");
    }
    const charge = await stripeRequest(`/v1/charges/${encodeURIComponent(chargeId)}`, { mode });
    if (!stripeModeMarkerMatches(charge.livemode, mode) || charge.paid !== true ||
        charge.amount !== attempt.amountCents || charge.currency !== "aud" ||
        objectId(charge.payment_intent) !== attempt.stripePaymentIntentId ||
        charge.refunded === true || charge.disputed === true ||
        (typeof charge.amount_refunded === "number" && charge.amount_refunded > 0) ||
        objectId((charge.transfer_data as StripeObject | undefined)?.destination)) {
      throw new StripeConnectError("Ride charge is not an unreversed platform charge", 409, "ride_charge_mismatch");
    }
    const key = `nabya-transfer-${attempt.id}-courier-${owner.driverId}`;
    let [payout] = await db.select().from(marketplacePayouts)
      .where(eq(marketplacePayouts.idempotencyKey, key));
    if (payout && (payout.paymentId !== attempt.id || payout.amountCents !== resource.driverEarningsCents ||
        payout.recipientId !== owner.driverId ||
        (payout.stripeDestinationAccountId && payout.stripeDestinationAccountId !== destination) ||
        (payout.recipientOwnerId && payout.recipientOwnerId !== owner.clerkUserId))) {
      throw new StripeConnectError("Frozen ride obligation changed", 409, "ride_obligation_conflict");
    }
    if (payout?.stripeTransferId && payout.status === "succeeded") {
      return { transferGroup: attempt.stripeTransferGroup, transfers: [payout] };
    }
    if (!payout) {
      [payout] = await db.insert(marketplacePayouts).values({
        id: `stripe-payout-${randomUUID()}`, paymentId: attempt.id,
        resourceType: "ride", resourceId: rideId, recipientType: "courier", recipientId: owner.driverId,
        recipientOwnerId: owner.clerkUserId, amountCents: resource.driverEarningsCents,
        idempotencyKey: key, stripeTransferAttemptKey: key, status: "pending",
        stripeDestinationAccountId: destination, stripeChargeId: chargeId,
        stripeTransferGroup: attempt.stripeTransferGroup, policyVersion: "ride_driver_v1",
      }).returning();
    }
    if (!payout) throw new Error("Ride settlement reservation failed");
    const matches = (transfer: StripeObject) => {
      const metadata = (transfer.metadata ?? {}) as StripeObject;
      return stripeModeMarkerMatches(transfer.livemode, mode) &&
        typeof transfer.id === "string" && transfer.amount === payout!.amountCents &&
        transfer.currency === "aud" && objectId(transfer.destination) === destination &&
        objectId(transfer.source_transaction) === chargeId &&
        transfer.transfer_group === attempt.stripeTransferGroup &&
        metadata.payout_id === payout!.id && metadata.payment_id === attempt.id &&
        metadata.ride_id === rideId && transfer.reversed !== true && transfer.amount_reversed === 0;
    };
    let transfer: StripeObject | undefined;
    if (payout.firstAttemptAt) {
      const list = await stripeRequest(`/v1/transfers?${new URLSearchParams({
        transfer_group: attempt.stripeTransferGroup, limit: "100",
      })}`, { mode });
      if (!Array.isArray(list.data) || list.has_more !== false) {
        throw new StripeConnectError("Incomplete ride transfer evidence", 503, "transfer_reconciliation_required");
      }
      const found = (list.data as StripeObject[]).filter((row) =>
        (row.metadata as StripeObject | undefined)?.payout_id === payout!.id);
      if (found.length > 1 || (found[0] && !matches(found[0]))) {
        throw new StripeConnectError("Conflicting ride transfer evidence", 409, "transfer_reconciliation_required");
      }
      transfer = found[0];
      if (!transfer && Date.now() - payout.firstAttemptAt.getTime() >= 23 * 60 * 60 * 1000) {
        throw new StripeConnectError("Ride transfer outcome is outside safe retry window", 409, "transfer_reconciliation_required");
      }
    }
    if (!transfer) {
      await db.update(marketplacePayouts).set({
        firstAttemptAt: sql`coalesce(${marketplacePayouts.firstAttemptAt}, now())`, lastAttemptAt: new Date(),
      }).where(eq(marketplacePayouts.id, payout.id));
      try {
        transfer = await stripeRequest("/v1/transfers", {
          mode, method: "POST", idempotencyKey: key,
          body: {
            amount: payout.amountCents, currency: "aud", destination,
            source_transaction: chargeId, transfer_group: attempt.stripeTransferGroup,
            "metadata[payout_id]": payout.id, "metadata[payment_id]": attempt.id, "metadata[ride_id]": rideId,
            "metadata[recipient_type]": "courier", "metadata[recipient_id]": owner.driverId,
          },
        });
      } catch {
        await db.update(marketplacePayouts).set({
          failureCode: "transfer_outcome_unknown", settlementStatus: "pending",
        }).where(eq(marketplacePayouts.id, payout.id));
        throw new StripeConnectError("Ride transfer outcome needs reconciliation", 503, "transfer_reconciliation_required");
      }
    }
    if (!matches(transfer)) throw new StripeConnectError("Ride transfer response mismatch", 502, "transfer_reconciliation_required");
    const [updated] = await db.update(marketplacePayouts).set({
      status: "succeeded", stripeTransferId: transfer.id as string,
      providerReference: transfer.id as string, failureCode: null,
      settlementStatus: "transferred", reconciledAt: new Date(),
    }).where(and(eq(marketplacePayouts.id, payout.id), eq(marketplacePayouts.paymentId, attempt.id))).returning();
    return { transferGroup: attempt.stripeTransferGroup, transfers: [updated] };
  });
}
