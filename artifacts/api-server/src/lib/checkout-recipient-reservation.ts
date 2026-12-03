import { and, asc, eq, isNull, or, sql } from "drizzle-orm";
import { db, marketplaceDriverProfiles, marketplaceDriverAccounts, marketplaceProviderAccounts,
  marketplaceOrders, marketplaceRides, marketplacePaymentAttempts, marketplaceTransactionLocations } from "@workspace/db";
import { isDriverEligibleForRideClaim } from "./ride-recipient-eligibility";
import type { PaymentResource } from "./marketplace-payments";

type Verify = (resource: PaymentResource, courierId?: string) => Promise<string>;
export class CheckoutRecipientError extends Error {
  constructor(message: string, readonly code = "live_courier_reservation_required", readonly statusCode = 409) { super(message); }
}

/** Nominate the actual recipient before collection, while retaining the existing
 * courier acceptance journey. No service/Stripe approval is granted here. */
export async function reserveCheckoutRecipient(resource: PaymentResource, verify: Verify) {
  const table = resource.type === "ride" ? marketplaceRides : marketplaceOrders;
  const service = resource.type === "ride" ? "rides" : resource.serviceKind!;
  const [current] = await db.select().from(table).where(eq(table.id, resource.id));
  if (!current || current.customerId !== resource.customerId || current.status !== "awaiting_payment" || current.paymentStatus === "paid")
    throw new CheckoutRecipientError("The unpaid booking changed", "checkout_draft_required");
  if (resource.type === "ride") {
    const [pickup] = await db.select().from(marketplaceTransactionLocations).where(and(
      eq(marketplaceTransactionLocations.resourceType, "ride"), eq(marketplaceTransactionLocations.resourceId, resource.id),
      eq(marketplaceTransactionLocations.locationType, "passenger_pickup"),
    ));
    if (!pickup || !["ACT", "NSW", "NT", "QLD", "SA", "TAS", "VIC", "WA"].includes(pickup.jurisdictionCode ?? ""))
      throw new CheckoutRecipientError("A verified pickup jurisdiction is required", "ride_pickup_jurisdiction_required");
  }
  const assigned = current.driverId ?? (current.driver as { id?: string } | null)?.id;
  const candidates = await db.select({ profile: marketplaceDriverProfiles, account: marketplaceDriverAccounts })
    .from(marketplaceDriverProfiles).innerJoin(marketplaceDriverAccounts,
      eq(marketplaceDriverAccounts.driverId, marketplaceDriverProfiles.driverId))
    .where(and(eq(marketplaceDriverProfiles.status, "active"), eq(marketplaceDriverProfiles.available, true),
      eq(marketplaceDriverAccounts.status, "active"), assigned ? eq(marketplaceDriverProfiles.driverId, assigned) : undefined))
    .orderBy(asc(marketplaceDriverProfiles.createdAt), asc(marketplaceDriverProfiles.driverId)).limit(100);
  for (const { profile, account } of candidates) {
    if (!profile.services.includes(service)) continue;
    const [conflict] = await db.select({ id: marketplaceProviderAccounts.clerkUserId }).from(marketplaceProviderAccounts)
      .where(eq(marketplaceProviderAccounts.clerkUserId, account.clerkUserId));
    if (conflict) continue;
    if (resource.type === "ride" && !await isDriverEligibleForRideClaim(profile.driverId, current as typeof marketplaceRides.$inferSelect, true)) continue;
    let destination: string;
    try { destination = await verify({ ...resource, assignedDriverId: profile.driverId }, profile.driverId); }
    catch (error) {
      const status = (error as { statusCode?: number }).statusCode;
      if (typeof status === "number" && status >= 400 && status < 500) continue;
      throw error; // Provider/Stripe outage is never an excuse to choose an unverified recipient.
    }
    return db.transaction(async tx => {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`${resource.type}:${resource.id}`}))`);
      const [fresh] = await tx.select().from(table).where(eq(table.id, resource.id));
      const existing = fresh?.driverId ?? (fresh?.driver as { id?: string } | null)?.id;
      if (!fresh || fresh.customerId !== resource.customerId || fresh.status !== "awaiting_payment" || fresh.paymentStatus === "paid")
        throw new CheckoutRecipientError("The unpaid booking changed", "checkout_draft_required");
      if (existing && existing !== profile.driverId) throw new CheckoutRecipientError("This booking already has another nominated courier");
      if (!existing) {
        const [attempt] = await tx.select({ id: marketplacePaymentAttempts.id }).from(marketplacePaymentAttempts).where(and(
          eq(marketplacePaymentAttempts.resourceId, resource.id), eq(marketplacePaymentAttempts.resourceType, resource.type)));
        if (attempt) throw new CheckoutRecipientError("An existing payment needs recipient reconciliation", "quote_payment_conflict");
      }
      const [updated] = await tx.update(table).set({ driverId: profile.driverId }).where(and(eq(table.id, resource.id), eq(table.status, "awaiting_payment"),
        or(isNull(table.driverId), eq(table.driverId, profile.driverId)))).returning({ id: table.id });
      if (!updated) throw new CheckoutRecipientError("The booking's courier reservation changed");
      resource.assignedDriverId = profile.driverId;
      return destination;
    });
  }
  throw new CheckoutRecipientError("No approved payment-ready courier is available for this booking");
}
