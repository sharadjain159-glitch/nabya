import test from "node:test";
import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { SyntheticTaxStore } from "../src/lib/synthetic-tax-store";
import { createIsolatedTestReceiver } from "../src/lib/isolated-test-webhook";

test("isolated TEST receiver: signatures, expiry, replay, LIVE denial, PII minimisation and missing secret", async () => {
  const store = new SyntheticTaxStore();
  const secret = `whsec_synthetic_${randomUUID()}`;
  const now = 1792800000000;
  const server = createIsolatedTestReceiver(store, secret, () => now).listen(0, "127.0.0.1");
  await new Promise<void>(r => server.once("listening", r));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const url = `http://127.0.0.1:${address.port}/stripe-test-webhook`;
  const event = { id: "evt_synthetic_isolated", type: "payment_intent.succeeded", livemode: false,
    data: { object: { id: "pi_synthetic_only", livemode: false, customer_email: "synthetic-private@example.invalid" } } };
  async function post(value: any, time = Math.floor(now / 1000), key = secret) {
    const body = JSON.stringify(value);
    const signature = createHmac("sha256", key).update(`${time}.${body}`).digest("hex");
    return fetch(url, { method: "POST", headers: { "Content-Type": "application/json",
      "Stripe-Signature": `t=${time},v1=${signature}` }, body });
  }
  try {
    assert.equal((await post(event)).status, 200);
    assert.equal((await post(event)).status, 200);
    assert.equal(store.list("isolated-webhook").length, 1);
    assert.equal((await post({ ...event, type: "charge.failed" })).status, 409);
    assert.equal((await post(event, Math.floor(now / 1000) - 301)).status, 400);
    assert.equal((await post(event, undefined, "whsec_wrong")).status, 400);
    assert.equal((await post({ ...event, id: "evt_synthetic_live", livemode: true })).status, 400);
    assert.equal((await post({ ...event, data: { object: { livemode: true } } })).status, 400);
    const receipts = JSON.stringify(store.list("isolated-webhook"));
    assert.equal(receipts.includes("customer_email"), false);
    assert.equal(receipts.includes("synthetic-private"), false);
    assert.equal(receipts.includes(secret), false);
    const readiness = await (await fetch(url.replace("/stripe-test-webhook", "/healthz"))).json() as any;
    assert.equal(readiness.financialExecutors, false);
    assert.equal(readiness.publicDeliveryConfigured, false);
    const disabled = createIsolatedTestReceiver(store).listen(0, "127.0.0.1");
    await new Promise<void>(r => disabled.once("listening", r));
    try {
      const a = disabled.address(); assert.ok(a && typeof a !== "string");
      const response = await fetch(`http://127.0.0.1:${a.port}/stripe-test-webhook`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
      assert.equal(response.status, 503);
    } finally { await new Promise<void>(r => disabled.close(() => r())); }
  } finally {
    await new Promise<void>(r => server.close(() => r()));
    store.close(); rmSync(store.directory, { recursive: true, force: true });
  }
});
