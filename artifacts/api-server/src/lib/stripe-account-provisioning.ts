import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { db, withFinancialOrderLock, marketplaceStripeProvisions } from "@workspace/db";

type Input = { ownerType: "provider" | "courier"; ownerId: string; resourceId: string;
  mode: "test" | "live"; body: Record<string, unknown> };
type Request = (path: string, options: { mode: "test" | "live"; method?: string;
  idempotencyKey?: string; body?: Record<string, unknown> }) => Promise<Record<string, unknown>>;

export class AccountProvisioningError extends Error {
  readonly code = "stripe_account_creation_review_required";
  readonly statusCode = 409;
}

/** Serializes account creation, freezes its original body and never rotates an
 * ambiguous request's key after Stripe's conservative retention window. */
export async function provisionStripeAccount(input: Input, request: Request) {
  return withFinancialOrderLock(`connect:${input.mode}:${input.ownerType}:${input.ownerId}`, async () => {
    const where = and(eq(marketplaceStripeProvisions.ownerType, input.ownerType),
      eq(marketplaceStripeProvisions.ownerId, input.ownerId), eq(marketplaceStripeProvisions.stripeMode, input.mode));
    let [provision] = await db.select().from(marketplaceStripeProvisions).where(where);
    if (!provision) {
      const id = `connect-${randomUUID()}`;
      [provision] = await db.insert(marketplaceStripeProvisions).values({ id,
        ownerType: input.ownerType, ownerId: input.ownerId, resourceId: input.resourceId,
        stripeMode: input.mode, requestBody: { ...input.body, metadata: {
          nabya_provision_id: id, nabya_owner_id: input.ownerId,
          nabya_owner_type: input.ownerType, nabya_resource_id: input.resourceId,
        } },
      }).returning();
    }
    if (provision.resourceId !== input.resourceId) throw new AccountProvisioningError("The existing Stripe account request needs ownership review");
    const account = provision.stripeAccountId
      ? await request(`/v2/core/accounts/${encodeURIComponent(provision.stripeAccountId)}?include[0]=configuration.recipient&include[1]=identity&include[2]=requirements`, { mode: input.mode })
      : await (async () => {
        if (Date.now() - provision.createdAt.getTime() >= 23 * 60 * 60 * 1000)
          throw new AccountProvisioningError("The previous Stripe account request needs reconciliation before retrying");
        return request("/v2/core/accounts", { mode: input.mode, method: "POST",
          idempotencyKey: `nabya-connect:${provision.id}`, body: provision.requestBody });
      })();
    if (typeof account.id !== "string" || !/^acct_[A-Za-z0-9_]+$/.test(account.id) ||
        account.livemode !== (input.mode === "live") ||
        (provision.stripeAccountId && account.id !== provision.stripeAccountId))
      throw new AccountProvisioningError("Stripe account evidence does not match the request");
    if (!provision.stripeAccountId) {
      const metadata = account.metadata as Record<string, unknown> | undefined;
      if (metadata?.nabya_provision_id !== provision.id || metadata.nabya_owner_id !== input.ownerId ||
          metadata.nabya_resource_id !== input.resourceId || metadata.nabya_owner_type !== input.ownerType)
        throw new AccountProvisioningError("Stripe account ownership evidence needs review");
      await db.update(marketplaceStripeProvisions).set({ stripeAccountId: account.id }).where(eq(marketplaceStripeProvisions.id, provision.id));
    }
    return account;
  });
}
