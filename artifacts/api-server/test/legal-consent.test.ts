import test from "node:test";
import assert from "node:assert/strict";
import {
  issueLegalReceipt, readLegalReceipt, requiredLegalRole, CONSENT_SECONDS, LEGAL_VERSION,
} from "../src/lib/legal-consent";

const secret = "synthetic-local-test-signing-material-only";
const now = 1792800000000;
test("acceptance is explicit, versioned, user-bound and role-separated", () => {
  assert.equal(readLegalReceipt(undefined, "customer-a", secret, now), null);
  const { token } = issueLegalReceipt("customer-a", "customer", secret, undefined, now);
  const receipt = readLegalReceipt(token, "customer-a", secret, now)!;
  assert.equal(receipt.version, LEGAL_VERSION);
  assert.equal(receipt.accepted.customer, now);
  assert.equal(receipt.accepted.provider, undefined);
  assert.equal(receipt.accepted.courier_driver, undefined);
  assert.equal(readLegalReceipt(token, "customer-b", secret, now), null);
});
test("tampered and expired acceptance and missing signing material fail closed", () => {
  const { token } = issueLegalReceipt("a", "provider", secret, undefined, now);
  assert.equal(readLegalReceipt(token.slice(0, -3) + "xxx", "a", secret, now), null);
  assert.deepEqual(readLegalReceipt(token, "a", secret, now + CONSENT_SECONDS * 1000 + 1)?.accepted, {});
  assert.equal(readLegalReceipt(token, "a", "", now), null);
  assert.throws(() => issueLegalReceipt("a", "provider", ""));
  assert.equal(readLegalReceipt(token, "a", "different-key", now), null);
});
test("repeat acceptance is idempotent and another role requires a separate action", () => {
  const first = issueLegalReceipt("a", "customer", secret, undefined, now);
  const repeat = issueLegalReceipt("a", "customer", secret, first.token, now + 1000);
  assert.equal(first.token, repeat.token);
  const provider = issueLegalReceipt("a", "provider", secret, repeat.token, now + 2000);
  assert.deepEqual(provider.receipt.accepted, { customer: now, provider: now + 2000 });
});
test("new customer/provider/courier intake requires the appropriate role", () => {
  assert.equal(requiredLegalRole("POST", "/orders"), "customer");
  assert.equal(requiredLegalRole("POST", "/rides"), "customer");
  assert.equal(requiredLegalRole("POST", "/stripe/checkout"), "customer");
  assert.equal(requiredLegalRole("POST", "/provider/profile"), "provider");
  assert.equal(requiredLegalRole("POST", "/provider/account"), "provider");
  assert.equal(requiredLegalRole("POST", "/driver/profile"), "courier_driver");
  assert.equal(requiredLegalRole("POST", "/driver/account"), "courier_driver");
  assert.equal(requiredLegalRole("POST", "/Orders/"), "customer");
  assert.equal(requiredLegalRole("POST", "/STRIPE/checkout/"), "customer");
  assert.equal(requiredLegalRole("POST", "/Provider/Profile/"), "provider");
});
test("historical reads, receipts, health, reconciliation, fulfilment and financial locks remain separate", () => {
  for (const path of ["/orders", "/rides", "/orders/old/receipt", "/healthz", "/legal/documents"]) {
    assert.equal(requiredLegalRole("GET", path), null);
  }
  for (const path of ["/stripe/webhook", "/stripe/webhook/live", "/stripe/checkout/reconcile"]) {
    assert.equal(requiredLegalRole("POST", path), null);
  }
  assert.equal(requiredLegalRole("PATCH", "/orders/old/status"), null);
});
