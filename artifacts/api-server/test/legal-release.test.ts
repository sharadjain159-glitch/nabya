import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { readFileSync } from "node:fs";
import { createLegalLedger } from "../src/lib/legal-ledger";
import { LEGAL_DIGEST, LEGAL_VERSION } from "../src/lib/legal-consent";
import { createLegalRouter } from "../src/routes/legal";
import { reconcileCommissionGst, CUSTOMER_FEE_GST_DISCLOSURE } from "../src/lib/gst-reconciliation";
import { EMAIL_DISCLAIMER, withApprovedEmailDisclaimer } from "../src/lib/transactional-email-content";
import { calculateOrderAccounting, calculateStripeCheckoutAmounts } from "../src/lib/marketplace-payments";
import { createPricingSnapshot } from "../src/lib/pricing-policy";

function syntheticStore() {
  const rows: any[] = [];
  return { rows, async query(text: string, p: unknown[]) {
    if (text.startsWith("INSERT")) {
      if (!rows.some((r) => r.user_id === p[1] && r.role === p[2] && r.legal_version === p[3] && r.package_digest === p[4])) {
        rows.push({ id: p[0], user_id: p[1], role: p[2], legal_version: p[3], package_digest: p[4],
          document_hashes: JSON.parse(p[5] as string), consent: JSON.parse(p[6] as string),
          channel: "authenticated_web_explicit", request_id: p[7], accepted_at: new Date("2026-10-23T00:00:00Z") });
      }
      return { rows: [] };
    }
    return { rows: rows.filter((r) => r.user_id === p[0] &&
      (p.length === 1 || (r.legal_version === p[1] && r.package_digest === p[2]))) };
  } };
}
test("ledger survives service/browser replacement; roles and identities remain separate", async () => {
  const store = syntheticStore(), deviceA = createLegalLedger(store);
  await deviceA.accept("synthetic-a", "customer", "synthetic-request");
  const deviceB = createLegalLedger(store);
  assert.ok((await deviceB.current("synthetic-a")).accepted.customer);
  assert.equal((await deviceB.current("synthetic-a")).accepted.provider, undefined);
  assert.deepEqual((await deviceB.current("synthetic-b")).accepted, {});
  assert.equal((await deviceB.history("synthetic-b")).length, 0);
  await deviceB.accept("synthetic-a", "provider", "second-request");
  await deviceB.accept("synthetic-a", "courier_driver", "third-request");
  assert.equal(Object.keys((await deviceB.current("synthetic-a")).accepted).length, 3);
});
test("replay and concurrent repeats preserve first timestamp with complete minimized evidence", async () => {
  const store = syntheticStore(), ledger = createLegalLedger(store);
  await Promise.all(Array.from({ length: 8 }, (_, i) => ledger.accept("a", "customer", `r${i}`)));
  assert.equal(store.rows.length, 1);
  assert.equal(Object.keys(store.rows[0].document_hashes).length, 5);
  assert.equal(store.rows[0].consent.optionalCookiesAuthorizedByThisRecord, false);
  const before = JSON.stringify(store.rows[0]);
  await createLegalLedger(store).accept("a", "customer", "retry");
  assert.equal(JSON.stringify(store.rows[0]), before);
  assert.equal("ip" in store.rows[0], false);
});
test("stale version/hash is retained as history but never satisfies current acceptance", async () => {
  const store = syntheticStore(), ledger = createLegalLedger(store);
  await ledger.accept("a", "customer", "r");
  store.rows[0].package_digest = "historical-digest";
  assert.deepEqual((await ledger.current("a")).accepted, {});
  assert.equal((await ledger.history("a")).length, 1);
});
test("isolated HTTP: auth, explicit consent, cross-site denial, cross-device intake and fail-closed storage", async () => {
  const store = syntheticStore(), ledger = createLegalLedger(store);
  let storageFailed = false;
  const adapter = {
    ...ledger,
    async current(id: string) { if (storageFailed) throw Error("synthetic outage"); return ledger.current(id); },
    async accept(...p: Parameters<typeof ledger.accept>) { if (storageFailed) throw Error("synthetic outage"); return ledger.accept(...p); },
  };
  const app = express(); app.use(express.json());
  app.use("/api", createLegalRouter(adapter, ((req: any) => req.headers["x-synthetic-user"] ?? null) as any));
  // Synthetic downstream only: no marketplace router, worker, Stripe or order creation.
  app.post("/api/orders", (_req, res) => res.sendStatus(204));
  app.get("/api/orders/old/receipt", (_req, res) => res.json({ historical: true }));
  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", resolve));
  const port = (server.address() as { port: number }).port, base = `http://127.0.0.1:${port}/api`;
  const headers = { "Content-Type": "application/json", "x-synthetic-user": "a" };
  const payload = { role: "customer", version: LEGAL_VERSION, digest: LEGAL_DIGEST, accepted: true };
  try {
    assert.equal((await fetch(`${base}/legal/acceptance`)).status, 401);
    assert.equal((await fetch(`${base}/legal/acceptance/history`)).status, 401);
    assert.equal((await fetch(`${base}/legal/acceptance`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) })).status, 401);
    assert.equal((await fetch(`${base}/orders`, { method: "POST", headers })).status, 428);
    assert.equal((await fetch(`${base}/orders/old/receipt`, { headers })).status, 200);
    assert.equal((await fetch(`${base}/legal/acceptance`, { method: "POST", headers, body: JSON.stringify({ ...payload, accepted: false }) })).status, 400);
    assert.equal((await fetch(`${base}/legal/acceptance`, { method: "POST", headers: { ...headers, "sec-fetch-site": "cross-site" }, body: JSON.stringify(payload) })).status, 403);
    assert.equal((await fetch(`${base}/legal/acceptance`, { method: "POST", headers, body: JSON.stringify(payload) })).status, 200);
    // New request has no legal cookie; server evidence alone works.
    assert.equal((await fetch(`${base}/Orders/`, { method: "POST", headers })).status, 204);
    assert.equal((await fetch(`${base}/orders`, { method: "POST", headers: { ...headers, "x-synthetic-user": "b" } })).status, 428);
    const history = await (await fetch(`${base}/legal/acceptance/history`, { headers })).json();
    assert.equal(history.records.length, 1);
    storageFailed = true;
    assert.equal((await fetch(`${base}/orders`, { method: "POST", headers: { ...headers, cookie: "nabya_legal_acceptance=legacy-cookie" } })).status, 503);
    assert.equal((await fetch(`${base}/legal/acceptance`, { method: "POST", headers, body: JSON.stringify(payload) })).status, 503);
    assert.equal((await fetch(`${base}/orders/old/receipt`, { headers })).status, 200);
  } finally { await new Promise<void>((resolve) => server.close(() => resolve())); }
});
test("GST comparison uses verified line GST, not a blanket gross / 1.1 assumption", () => {
  const provider = reconcileCommissionGst({ grossBaseCents: 11000, verifiedUnderlyingGstCents: 1000, ratePercent: 14, storedCommissionCents: 1540 });
  assert.equal(provider.status, "company_service_fee_gst_treatment_requires_review");
  if ("serviceFeeOnExclusiveBaseCents" in provider) {
    assert.equal(provider.serviceFeeOnExclusiveBaseCents, 1400);
    assert.equal(provider.illustrativeServiceFeeIfTenPercentGstAddedCents, 1540);
  }
  const courier = reconcileCommissionGst({ grossBaseCents: 2200, verifiedUnderlyingGstCents: 200, ratePercent: 20, storedCommissionCents: 440 });
  assert.equal(courier.currentGrossBaseCalculationCents, 440);
  assert.equal(courier.financialReadiness, false);
  const unknown = reconcileCommissionGst({ grossBaseCents: 11000, verifiedUnderlyingGstCents: null, ratePercent: 14, storedCommissionCents: 1540 });
  assert.equal(unknown.status, "underlying_gst_unverified");
  assert.throws(() => reconcileCommissionGst({ grossBaseCents: 100, verifiedUnderlyingGstCents: 101, ratePercent: 14, storedCommissionCents: 14 }));
  assert.equal(CUSTOMER_FEE_GST_DISCLOSURE.exclusiveCents + CUSTOMER_FEE_GST_DISCLOSURE.gstCents, 220);
});
test("non-GST and mixed supplies retain explicit tax evidence and rates, without readiness claims", () => {
  for (const gst of [0, 500]) {
    const result = reconcileCommissionGst({ grossBaseCents: 11000, verifiedUnderlyingGstCents: gst, ratePercent: 14, storedCommissionCents: 1540 });
    assert.equal(result.financialReadiness, false);
    if ("gstExclusiveBaseCents" in result) assert.equal(result.gstExclusiveBaseCents, 11000 - gst);
  }
});
test("actual accounting/Stripe amount helpers retain 14%, 20/80 and one separate A$2.20 fee", () => {
  const accounting = calculateOrderAccounting(11000, 2200, 14, true);
  assert.equal(accounting.commissionCents, 1540);
  assert.equal(accounting.courierCommissionCents, 440);
  const checkout = calculateStripeCheckoutAmounts({
    amountCents: 13200, commissionCents: accounting.commissionCents,
    subtotalCents: 11000, deliveryFeeCents: 2200,
    courierCommissionCents: accounting.courierCommissionCents,
    pricingSnapshot: createPricingSnapshot(14),
  });
  assert.equal(checkout.customerPaymentFeeCents, 220);
  assert.equal(checkout.customerTotalCents, 13420);
  assert.equal(checkout.applicationFeeCents, 1540 + 440 + 220);
  const historical = calculateStripeCheckoutAmounts({
    amountCents: 10000, commissionCents: 600,
    pricingSnapshot: { ...createPricingSnapshot(6), customerPlatformFeeCents: 110 },
  });
  assert.equal(historical.commissionCents, 600);
  assert.equal(historical.customerPaymentFeeCents, 110);
});
test("email disclaimer exactly matches approved DOCX extraction and appends once", () => {
  const original = JSON.parse(readFileSync(new URL("../../nabya/src/legal/content/email.json", import.meta.url), "utf8"));
  const text = original.blocks.filter((b: any) => b.type === "paragraph").map((b: any) => b.runs.map((r: any) => r.text).join("")).join("\n\n");
  assert.equal(EMAIL_DISCLAIMER, text);
  const message = withApprovedEmailDisclaimer({ text: "Synthetic receipt", html: "<p>Synthetic receipt</p>" });
  assert.ok(message.text.endsWith(text));
  assert.deepEqual(withApprovedEmailDisclaimer(message), message);
  assert.ok(message.html?.includes("limited in accordance"));
  assert.equal(withApprovedEmailDisclaimer({ text: "Plain only" }).html, undefined);
});
