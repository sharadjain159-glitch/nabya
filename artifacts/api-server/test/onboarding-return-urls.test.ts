import { test } from "node:test";
import assert from "node:assert/strict";
import { trustedOnboardingReturnUrl } from "../src/lib/onboarding-return-urls";

const prod = { nodeEnv: "production", replitDomains: "published.example, other.replit.app" };
const dev = { nodeEnv: "development", replitDomains: "preview.example.replit.dev" };

test("production accepts the canonical apex over https", () => {
  assert.equal(
    trustedOnboardingReturnUrl("https://nabya.com.au/account?stripe=complete", prod),
    "https://nabya.com.au/account?stripe=complete",
  );
});

test("www is canonicalised to the apex so Stripe returns to one origin", () => {
  assert.equal(
    trustedOnboardingReturnUrl("https://www.nabya.com.au/account?stripe=refresh", prod),
    "https://nabya.com.au/account?stripe=refresh",
  );
  assert.equal(
    trustedOnboardingReturnUrl("https://www.nabya.com.au/account", dev),
    "https://nabya.com.au/account",
  );
});

test("configured REPLIT_DOMAINS hosts are accepted over https only", () => {
  assert.equal(
    trustedOnboardingReturnUrl("https://published.example/account", prod),
    "https://published.example/account",
  );
  assert.equal(trustedOnboardingReturnUrl("http://published.example/account", prod), null);
  assert.equal(trustedOnboardingReturnUrl("http://nabya.com.au/account", prod), null);
  assert.equal(trustedOnboardingReturnUrl("http://www.nabya.com.au/account", prod), null);
});

test("lookalike, credentialed and non-http(s) URLs are rejected", () => {
  for (const url of [
    "https://nabya.com.au.evil.example/account",
    "https://evilnabya.com.au/account",
    "https://nabya.com.au@evil.example/account",
    "https://user:pass@nabya.com.au/account",
    "https://sub.nabya.com.au/account",
    "https://evil.example/account",
    "javascript:alert(1)",
    "ftp://nabya.com.au/account",
    "//nabya.com.au/account",
    "not a url",
    "",
  ]) {
    assert.equal(trustedOnboardingReturnUrl(url, prod), null, url);
  }
  assert.equal(trustedOnboardingReturnUrl(undefined, prod), null);
  assert.equal(trustedOnboardingReturnUrl(`https://nabya.com.au/${"a".repeat(2100)}`, prod), null);
});

test("loopback is allowed over http outside production only", () => {
  assert.equal(
    trustedOnboardingReturnUrl("http://localhost:5173/account", dev),
    "http://localhost:5173/account",
  );
  assert.equal(
    trustedOnboardingReturnUrl("http://127.0.0.1:8080/account", { nodeEnv: "test", replitDomains: "" }),
    "http://127.0.0.1:8080/account",
  );
  assert.equal(trustedOnboardingReturnUrl("http://localhost:5173/account", prod), null);
  assert.equal(trustedOnboardingReturnUrl("https://localhost/account", prod), null);
});

test("an empty REPLIT_DOMAINS still accepts the canonical host", () => {
  assert.equal(
    trustedOnboardingReturnUrl("https://nabya.com.au/account", { nodeEnv: "production", replitDomains: undefined }),
    "https://nabya.com.au/account",
  );
});
