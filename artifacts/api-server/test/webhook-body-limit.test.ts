import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { after, before, test } from "node:test";
import app from "../src/app";
import { STRIPE_WEBHOOK_BODY_LIMIT_BYTES } from "../src/lib/webhook-limits";
import { pool } from "@workspace/db";

let server: Server;
let baseUrl = "";

before(async () => {
  server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  baseUrl = `http://127.0.0.1:${address.port}`;
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await pool.end();
});

function eventOfSize(bytes: number) {
  const filler = "x".repeat(Math.max(0, bytes - 200));
  return JSON.stringify({ id: "evt_large", type: "charge.succeeded", livemode: false, data: { object: { filler } } });
}

async function post(path: string, body: string) {
  const res = await fetch(`${baseUrl}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", "stripe-signature": `t=${Math.floor(Date.now() / 1000)},v1=invalid` },
    body,
  });
  let json: Record<string, unknown> = {};
  try { json = (await res.json()) as Record<string, unknown>; } catch { /* non-JSON error body */ }
  return { status: res.status, body: json };
}

test("the cap is explicit and larger than Express's 100kb default", () => {
  assert.equal(STRIPE_WEBHOOK_BODY_LIMIT_BYTES, 1024 * 1024);
});

for (const path of ["/api/stripe/webhook", "/api/stripe/webhook/live"]) {
  test(`${path}: a 300kb event reaches signature verification instead of being rejected as too large`, async () => {
    const result = await post(path, eventOfSize(300 * 1024));
    assert.notEqual(result.status, 413);
    assert.ok([400, 401, 403, 503].includes(result.status), `status ${result.status}`);
  });

  test(`${path}: a body over the cap is rejected with 413`, async () => {
    const result = await post(path, eventOfSize(STRIPE_WEBHOOK_BODY_LIMIT_BYTES + 4096));
    assert.equal(result.status, 413);
  });
}
