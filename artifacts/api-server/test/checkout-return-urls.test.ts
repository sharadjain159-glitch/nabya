import { test } from "node:test";
import assert from "node:assert/strict";
import { checkoutReturnUrls } from "../src/lib/checkout-return-urls";

test("published Checkout returns to the published account, not the development host", () => {
  assert.deepEqual(
    checkoutReturnUrls("production", "preview.example.replit.dev"),
    {
      successUrl:
        "https://nabya.com.au/account?payment=success&session_id={CHECKOUT_SESSION_ID}",
      cancelUrl: "https://nabya.com.au/account?payment=cancelled",
    },
  );
});

test("development Checkout returns to the same Replit development app", () => {
  assert.deepEqual(
    checkoutReturnUrls("development", "preview.example.replit.dev"),
    {
      successUrl:
        "https://preview.example.replit.dev/account?payment=success&session_id={CHECKOUT_SESSION_ID}",
      cancelUrl: "https://preview.example.replit.dev/account?payment=cancelled",
    },
  );
});

test("development Checkout fails closed without a trusted Replit domain", () => {
  assert.equal(checkoutReturnUrls("development", undefined), null);
  assert.equal(checkoutReturnUrls("development", "nabya.com.au"), null);
  assert.equal(checkoutReturnUrls("development", "preview.replit.dev.evil.test"), null);
  assert.equal(checkoutReturnUrls("development", "preview.replit.dev/path"), null);
});
test('explicit local TEST origin keeps Checkout return in its owning local database environment',()=>{
 assert.deepEqual(checkoutReturnUrls('development','preview.example.replit.dev','http://localhost:3000'),{successUrl:'http://localhost:3000/account?payment=success&session_id={CHECKOUT_SESSION_ID}',cancelUrl:'http://localhost:3000/account?payment=cancelled'});
 for(const origin of ['https://evil.test','http://localhost.evil.test:3000','http://user@localhost:3000','http://localhost:3000/wrong','http://localhost:3000?redirect=evil','http://localhost:3000/#oops'])assert.equal(checkoutReturnUrls('development','preview.example.replit.dev',origin),null);
 assert.equal(checkoutReturnUrls('production',undefined,'http://localhost:3000')!.successUrl,'https://nabya.com.au/account?payment=success&session_id={CHECKOUT_SESSION_ID}');
});
