import { test, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { db, pool, marketplaceProviderAccounts, marketplaceBankPayoutEvidence } from "@workspace/db";
import { validateBankPayout, recordConnectedBankPayout, ownedBankPayoutEvidence } from "../src/lib/bank-payout-evidence";
import { recoveryAllowed, runRecoveryBatch } from "../src/lib/financial-recovery";
after(async () => { await pool.end(); });

const base = { id: "po_Fixture", amount: 22000, currency: "aud", type: "bank_account",
  status: "paid", livemode: false, arrival_date: 1800000000 };
test("bank payout proof rejects transfers, mode mixing, non-AUD and invalid amounts", () => {
  assert.equal(validateBankPayout(base, base.id, "test").status, "paid");
  for (const bad of [{...base, id: "tr_Fixture"}, {...base, livemode: true}, {...base, amount: -1},
    {...base, amount: 1.1}, {...base, currency: "usd"}, {...base, type: "card"}]) {
    assert.throws(() => validateBankPayout(bad, base.id, "test"));
  }
});
test("bank payout observation is owned, GET-reconciled, replay-safe and never bank-arrival proof", async () => {
  const suffix = randomUUID().replaceAll("-", "");
  const owner = `bank-fixture-${suffix}`, account = `acct_Fixture${suffix}`, payoutId = `po_Fixture${suffix}`;
  const providerId = `bank-provider-fixture-${suffix}`;
  await db.insert(marketplaceProviderAccounts).values({clerkUserId: owner, providerId, stripeAccountId: account, stripeCountry: "AU"});
  let status = "paid";
  const event = { id: `evt_fixture_${suffix}`, type: "payout.paid", account, livemode: false,
    data: { object: {...base, id: payoutId} } };
  const retrieve = async (path: string, options: {mode: "test" | "live"; connectedAccountId: string}) => {
    assert.equal(path, `/v1/payouts/${payoutId}`); assert.equal(options.mode, "test");
    assert.equal(options.connectedAccountId, account);
    return {...base, id: payoutId, status};
  };
  try {
    await recordConnectedBankPayout(event, "test", retrieve);
    await recordConnectedBankPayout(event, "test", retrieve);
    status = "pending"; await recordConnectedBankPayout(event, "test", retrieve);
    const rows = await ownedBankPayoutEvidence(owner);
    assert.equal(rows.length, 1); assert.equal(rows[0].status, "paid"); assert.equal(rows[0].bankArrivalVerified, false);
    assert.deepEqual(await ownedBankPayoutEvidence("unowned-fixture"), []);
    status = "failed"; await recordConnectedBankPayout({...event, id: `evt_failed_${suffix}`}, "test", retrieve);
    assert.equal((await ownedBankPayoutEvidence(owner))[0].status, "failed");
    await assert.rejects(() => recordConnectedBankPayout({...event, livemode: true}, "test", retrieve));
    const unknown = await recordConnectedBankPayout({...event, account: "acct_UnknownFixture"}, "test", retrieve);
    assert.equal(unknown.received, true);
  } finally {
    await db.delete(marketplaceBankPayoutEvidence).where(eq(marketplaceBankPayoutEvidence.ownerUserId, owner));
    await db.delete(marketplaceProviderAccounts).where(eq(marketplaceProviderAccounts.clerkUserId, owner));
  }
});
test("recovery never starts in production with the LIVE lock false, or without opt-in", () => {
  assert.equal(recoveryAllowed("production", true, false), false);
  assert.equal(recoveryAllowed("production", false, true), false);
  assert.equal(recoveryAllowed("development", false, false), false);
  assert.equal(recoveryAllowed("development", true, false), true);
  assert.equal(recoveryAllowed("production", true, true), true);
});
test("one held recovery item cannot starve subsequent obligations", async () => {
  const seen: number[] = [];
  const result = await runRecoveryBatch([1, 2, 3], async n => {
    seen.push(n); if (n === 1) throw new Error("fixture hold");
  });
  assert.deepEqual(seen, [1,2,3]); assert.deepEqual(result, {attempted: 3, failed: 1});
});
