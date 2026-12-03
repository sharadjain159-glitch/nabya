import { after, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { db, pool, financialLockPool, marketplaceProviderAccounts, marketplaceProviderProfiles, marketplaceStripeProvisions,
  marketplaceDriverAccounts, marketplaceDriverProfiles } from "@workspace/db";
import { createStripeOnboardingLink, getStripeOwnerStatus, stripeOnboardingRequest, getActiveStripeMode } from "../src/lib/stripe-connect";
import { provisionStripeAccount } from "../src/lib/stripe-account-provisioning";

after(async () => { await financialLockPool.end(); await pool.end(); });

for (const role of ["provider", "courier"] as const) test(`${role}: owned LIVE onboarding is independent of new LIVE charges`, async () => {
  const id = `onboard-${randomUUID()}`, ownerId = `${id}-owner`;
  const saved = { ...process.env }, originalFetch = globalThis.fetch;
  const calls: { path: string; key: string | null }[] = [];
  let creates = 0;
  const account = { id: `acct_live_${randomUUID().replaceAll("-", "")}`, object: "v2.core.account", livemode: true,
    identity: { country: "AU" }, requirements: { currently_due: ["identity"], past_due: [] } };
  const ownerTable = role === "provider" ? marketplaceProviderAccounts : marketplaceDriverAccounts;
  await db.insert(ownerTable).values({ clerkUserId: ownerId, ...(role === "provider" ? { providerId: id } : { driverId: id }),
    stripeAccountId: `acct_test_${id}`, stripeAccountStatus: "active" });
  if (role === "provider") await db.insert(marketplaceProviderProfiles).values({ providerId: id, name: "Provider application", kind: "food",
    contactEmail: "owner@example.org", contactPhone: "0400000000", serviceArea: "Sydney", services: ["food"], offerings: [], status: "pending_review" });
  else await db.insert(marketplaceDriverProfiles).values({ driverId: id, name: "Provider application", contactEmail: "owner@example.org",
    contactPhone: "0400000000", serviceArea: "Sydney", services: ["parcel"], vehicle: "Car", registration: "FIXTURE", status: "pending_review" });
  Object.assign(process.env, { NODE_ENV: "production", NABYA_LIVE_ONBOARDING_ENABLED: "true",
    NABYA_LIVE_PAYMENTS_ENABLED: "false", STRIPE_LIVE_SECRET_KEY: "sk_live_synthetic_onboarding", REPLIT_DOMAINS: "nabya.com.au" });
  globalThis.fetch = async (input, init) => {
    const path = new URL(String(input)).pathname;
    const headers = new Headers(init?.headers);
    assert.equal(headers.get("authorization"), "Bearer sk_live_synthetic_onboarding");
    calls.push({ path, key: headers.get("idempotency-key") });
    if (path === "/v2/core/accounts" && init?.method === "POST") {
      creates++;
      const body = JSON.parse(String(init.body));
      assert.equal(body.contact_email, "owner@example.org");
      assert.equal(body.display_name, "Provider application");
      assert.deepEqual(body.identity, { country: "AU" }, "hosted onboarding collects legal entity type");
      return new Response(JSON.stringify({ ...account, metadata: body.metadata }), { status: 200 });
    }
    if (path === `/v2/core/accounts/${account.id}`) return new Response(JSON.stringify(account));
    if (path === "/v1/account_links") {
      assert.equal(new URLSearchParams(String(init?.body)).get("account"), account.id);
      return new Response(JSON.stringify({ object: "account_link", url: "https://connect.stripe.com/setup/fixture" }));
    }
    throw new Error(`Unexpected path ${path}`);
  };
  try {
    const link = () => createStripeOnboardingLink(ownerId, "https://nabya.com.au/account", "https://nabya.com.au/account");
    const links = await Promise.all([link(), link()]);
    assert.equal(creates, 1);
    assert.ok(links.every(l => l.stripeAccountId === account.id));
    assert.equal((await getStripeOwnerStatus(ownerId))?.status, "pending");
    const [stored] = await db.select().from(ownerTable).where(eq(ownerTable.clerkUserId, ownerId));
    assert.equal(stored.stripeAccountId, `acct_test_${id}`);
    assert.equal(stored.stripeLiveAccountId, account.id);
    const before = calls.length;
    assert.equal(getActiveStripeMode(), "test", "onboarding does not switch new checkouts into LIVE");
    await assert.rejects(stripeOnboardingRequest("/v1/refunds", { mode: "live", method: "POST" }), { code: "onboarding_operation_forbidden" });
    assert.equal(calls.length, before);
    await db.update(ownerTable).set({ status: "suspended" }).where(eq(ownerTable.clerkUserId, ownerId));
    await assert.rejects(link(), { code: "ownership_required" });
    assert.equal(calls.length, before);
  } finally {
    globalThis.fetch = originalFetch;
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
    await db.delete(marketplaceStripeProvisions).where(eq(marketplaceStripeProvisions.ownerId, ownerId));
    if (role === "provider") {
      await db.delete(marketplaceProviderProfiles).where(eq(marketplaceProviderProfiles.providerId, id));
      await db.delete(marketplaceProviderAccounts).where(eq(marketplaceProviderAccounts.clerkUserId, ownerId));
    } else {
      await db.delete(marketplaceDriverProfiles).where(eq(marketplaceDriverProfiles.driverId, id));
      await db.delete(marketplaceDriverAccounts).where(eq(marketplaceDriverAccounts.clerkUserId, ownerId));
    }
  }
});

test("ambiguous creation retries keep their key/body and expire into review without a second account", async () => {
  const ownerId = `ambiguous-${randomUUID()}`;
  const input = { ownerType: "provider" as const, ownerId, resourceId: ownerId, mode: "live" as const, body: { contact_email: "original@example.org" } };
  const requests: any[] = [];
  let fail = true;
  const request = async (_path: string, options: any) => {
    requests.push(options);
    if (fail) throw new Error("Synthetic lost response");
    return { id: `acct_${ownerId.replaceAll("-", "_")}`, livemode: true, metadata: options.body.metadata };
  };
  try {
    await assert.rejects(provisionStripeAccount(input, request), /lost response/);
    fail = false;
    await provisionStripeAccount({ ...input, body: { contact_email: "changed@example.org" } }, request);
    assert.equal(requests[0].idempotencyKey, requests[1].idempotencyKey);
    assert.deepEqual(requests[0].body, requests[1].body);
    await db.update(marketplaceStripeProvisions).set({ stripeAccountId: null, createdAt: new Date(Date.now() - 25 * 3600000) })
      .where(eq(marketplaceStripeProvisions.ownerId, ownerId));
    await assert.rejects(provisionStripeAccount(input, request), { code: "stripe_account_creation_review_required" });
    assert.equal(requests.length, 2);
  } finally { await db.delete(marketplaceStripeProvisions).where(eq(marketplaceStripeProvisions.ownerId, ownerId)); }
});
