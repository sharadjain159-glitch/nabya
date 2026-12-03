import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createInterface } from "node:readline";
import { once } from "node:events";
import test from "node:test";

test("independent packaging: no marketplace startup, production guard closed, local default disabled", async () => {
  const result = JSON.parse(execFileSync(process.execPath, ["scripts/receipt-verifier/build.mjs"], {
    encoding: "utf8", timeout: 30000,
  }));
  assert.equal(result.evidence.productionReleaseReviewed, false);
  assert.equal(result.evidence.firstPartyInputs.length, 3);
  assert.equal(createHash("sha256").update(await readFile(result.bundle)).digest("hex"),
    result.evidence.bundleSha256);
  const env = { PATH: process.env.PATH, NODE_ENV: "test", PORT: "0" };
  for (const extra of [
    { NODE_ENV: "production", NABYA_RECEIPT_RELEASE_APPROVED: "true" },
    { STRIPE_LIVE_SECRET_KEY: "synthetic-forbidden-no-actual-key" },
    { DATABASE_URL: "synthetic-forbidden-no-actual-database" },
    { NABYA_RECEIPT_BIND_HOST: "0.0.0.0" },
  ]) {
    assert.throws(() => execFileSync(process.execPath, [result.bundle], {
      env: { ...env, ...extra }, stdio: "pipe", timeout: 5000,
    }), "unsafe startup must fail before listening");
  }
  const child = spawn(process.execPath, [result.bundle], {
    env, stdio: ["ignore", "pipe", "pipe"],
  });
  const lines = createInterface({ input: child.stdout });
  let timer;
  try {
    const listening = await Promise.race([
      once(lines, "line").then(([line]) => JSON.parse(line)),
      once(child, "exit").then(() => { throw new Error("Receiver exited before listening"); }),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("Local startup timeout")), 5000); }),
    ]);
    assert.equal(listening.listening, true);
    assert.equal(listening.financialExecution, false);
    const origin = `http://127.0.0.1:${listening.port}`;
    const health = await fetch(`${origin}/healthz`);
    assert.equal(health.status, 200);
    assert.equal(health.headers.get("cache-control"), "no-store");
    assert.deepEqual(await health.json(), {
      service: "nabya-independent-receipt-verifier", receiptOnly: true,
      receiptVerificationEnabled: false, productionReleaseReviewed: false, financialExecution: false,
    });
    assert.equal((await fetch(`${origin}/api/stripe/webhook/live/receipt`, {
      method: "POST", headers: { "content-type": "application/json" }, body: "{}",
    })).status, 503);
    for (const path of ["/api/stripe/webhook/live", "/api/stripe/webhook", "/api/admin", "/api/checkout"]) {
      assert.equal((await fetch(`${origin}${path}`, { method: "POST" })).status, 404);
    }
    console.log(JSON.stringify({ packageEvidence: result }));
  } finally {
    clearTimeout(timer);
    lines.close();
    const exited = once(child, "exit");
    child.kill("SIGTERM");
    await exited;
  }
});
