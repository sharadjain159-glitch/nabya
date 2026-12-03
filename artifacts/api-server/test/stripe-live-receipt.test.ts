import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { once } from "node:events";
import { test } from "node:test";
import express from "express";
import { createLiveStripeReceiptRouter, type LiveReceiptAudit } from "../src/routes/stripe-live-receipt";

test("isolated LIVE receipt route: signatures, scope, duplicates and financial isolation", async () => {
  const secret = "whsec_synthetic_live_receipt_only";
  const testSecret = "whsec_synthetic_test_receipt_only";
  const at = Date.UTC(2026, 9, 24);
  let enabled = false;
  let configured: string | undefined = secret;
  let auditFails = false;
  const records: LiveReceiptAudit[] = [];
  const app = express();
  app.use("/receipt", createLiveStripeReceiptRouter({
    enabled: () => enabled, signingSecret: () => configured,
    testSigningSecret: () => testSecret, now: () => at,
    financialSigningSecret: () => "whsec_synthetic_financial_only",
    audit: (record) => { if (auditFails) throw new Error("Synthetic unavailable"); records.push(record); },
  }));
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const url = `http://127.0.0.1:${address.port}/receipt`;
  const event = {
    object: "event", id: "evt_syntheticReceipt", type: "account.updated", livemode: true,
    data: { object: { object: "account", id: "acct_syntheticOnly",
      email: "synthetic-private@example.invalid", metadata: { privateValue: "never-log-this" } } },
  };
  const raw = JSON.stringify(event);
  const signed = (body: string, key = secret, seconds = at / 1000) =>
    `t=${seconds},v1=${createHmac("sha256", key).update(`${seconds}.${body}`).digest("hex")}`;
  const send = (body = raw, signature: string | undefined = signed(body), type = "application/json") =>
    fetch(url, { method: "POST", headers: { "content-type": type,
      ...(signature === undefined ? {} : { "stripe-signature": signature }) }, body });
  try {
    assert.equal((await send()).status, 503); // Disabled by default, even with valid signature.
    enabled = true;
    configured = undefined;
    assert.equal((await send()).status, 503);
    configured = testSecret;
    assert.equal((await send(raw, signed(raw, testSecret))).status, 503);
    configured = secret;
    assert.equal((await send(raw, "")).status, 400);
    assert.equal((await send(raw, signed(raw, testSecret))).status, 400);
    assert.equal((await send(raw, signed(raw, secret, at / 1000 - 301))).status, 400);
    assert.equal((await send(raw + " ", signed(raw))).status, 400);
    assert.equal((await send("{}", signed("{}"))).status, 400);
    assert.equal((await send("{", signed("{"))).status, 400);
    assert.equal((await send(raw, signed(raw), "text/plain")).status, 415);
    assert.equal((await send(JSON.stringify({ ...event, livemode: false }))).status, 400);
    assert.equal((await send(JSON.stringify({ ...event, livemode: undefined }))).status, 400);
    assert.equal((await send(JSON.stringify({ ...event, data: { object: { object: "charge", id: "ch_test" } } }))).status, 400);
    for (const type of ["checkout.session.completed", "payment_intent.succeeded", "refund.created",
      "transfer.created", "transfer.reversed", "payout.paid", "charge.dispute.created"]) {
      assert.equal((await send(JSON.stringify({ ...event, type }))).status, 422, type);
    }
    assert.equal(records.length, 0);
    const first = await send();
    assert.equal(first.status, 200);
    assert.equal(first.headers.get("cache-control"), "no-store");
    const body = await first.json();
    assert.equal(body.receiptOnly, true);
    assert.equal(body.financialActionsExecuted, false);
    assert.equal(body.reconciled, false);
    assert.equal(body.duplicateInThisProcess, false);
    const duplicate = await (await send()).json();
    assert.equal(duplicate.duplicateInThisProcess, true);
    assert.equal(duplicate.receiptId, body.receiptId);
    assert.equal(records.length, 2);
    const output = JSON.stringify({ records, body, duplicate });
    for (const privateValue of [secret, testSecret, event.id, event.data.object.id,
      event.data.object.email, "never-log-this"]) assert.ok(!output.includes(privateValue));
    auditFails = true;
    assert.equal((await send()).status, 503);
    assert.equal(records.length, 2);
    const source = readFileSync(new URL("../src/routes/stripe-live-receipt.ts", import.meta.url), "utf8");
    assert.doesNotMatch(source, /from ["'].*(?:stripe-connect|@workspace\/db|tax-issuance|settlement)/);
    const financial = readFileSync(new URL("../src/lib/stripe-connect.ts", import.meta.url), "utf8");
    assert.match(financial, /const LIVE_FINANCIAL_PATHS_VALIDATED = true;/);
    const release = readFileSync(new URL("../../../scripts/release/check-release.mjs", import.meta.url), "utf8");
    assert.match(release, /APPLICATION_RELEASE_VALIDATED = (?:false|true);/);
    const appSource = readFileSync(new URL("../src/app.ts", import.meta.url), "utf8");
    assert.ok(appSource.indexOf('app.use("/api/stripe/webhook/live/receipt"') <
      appSource.indexOf('app.use(express.json('));
  } finally {
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
});

test("dedicated receipt signing secret rejects sharing and never falls back", async () => {
  const dedicated = "whsec_synthetic_dedicated_receipt";
  const financial = "whsec_synthetic_financial";
  const testSecret = "whsec_synthetic_test";
  let configured: string | undefined;
  let enabled = false;
  let audits = 0;
  const app = express();
  app.use("/receipt", createLiveStripeReceiptRouter({
    enabled: () => enabled, signingSecret: () => configured,
    financialSigningSecret: () => financial, testSigningSecret: () => testSecret,
    audit: () => { audits++; },
  }));
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const url = `http://127.0.0.1:${address.port}/receipt`;
  const raw = JSON.stringify({ object: "event", id: "evt_isolationOnly", type: "account.updated",
    livemode: true, data: { object: { object: "account", id: "acct_isolationOnly" } } });
  const send = (key: string) => {
    const timestamp = Math.floor(Date.now() / 1000);
    const signature = createHmac("sha256", key).update(`${timestamp}.${raw}`).digest("hex");
    return fetch(url, { method: "POST", headers: { "content-type": "application/json",
      "stripe-signature": `t=${timestamp},v1=${signature}` }, body: raw });
  };
  try {
    configured = dedicated;
    assert.equal((await send(dedicated)).status, 503);
    enabled = true;
    configured = undefined;
    assert.equal((await send(financial)).status, 503);
    assert.equal((await send(testSecret)).status, 503);
    configured = financial;
    assert.equal((await send(financial)).status, 503);
    configured = testSecret;
    assert.equal((await send(testSecret)).status, 503);
    configured = dedicated;
    assert.equal((await send(financial)).status, 400);
    assert.equal((await send(testSecret)).status, 400);
    assert.equal(audits, 0);
    const accepted = await send(dedicated);
    assert.equal(accepted.status, 200);
    assert.equal((await accepted.json()).financialActionsExecuted, false);
    assert.equal(audits, 1);
    enabled = false;
    assert.equal((await send(dedicated)).status, 503);
    const source = readFileSync(new URL("../src/app.ts", import.meta.url), "utf8");
    assert.match(source, /signingSecret: \(\) => process\.env\.STRIPE_LIVE_RECEIPT_WEBHOOK_SECRET,/);
    assert.match(source, /financialSigningSecret: \(\) => process\.env\.STRIPE_LIVE_WEBHOOK_SECRET,/);
    assert.match(source, /enabled: \(\) => process\.env\.NABYA_LIVE_WEBHOOK_RECEIPTS_ENABLED === "true"/);
  } finally {
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
});
