/** Opt-in real DEVELOPMENT PG + local HTTP evaluation; never imported by app. */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import express from "express";
import { pool, financialLockPool } from "@workspace/db";
import { createFeeConsentLedger } from "../src/lib/fee-consent-ledger";
import { createFeeConsentRouter } from "../src/routes/fee-consents";

const affinity = process.argv.find(a => a.startsWith("--dev-affinity="))?.split("=")[1];
if (!affinity || process.env.NODE_ENV !== "test") throw new Error("Explicit DEVELOPMENT affinity and test runtime required");
const connection = await pool.connect();
const id = `synthetic-fee-${randomUUID()}`;
let passed = 0;
let server: ReturnType<express.Express["listen"]> | undefined;
try {
  const actual = await connection.query(`SELECT md5(current_database() || ':' || current_user || ':' ||
    coalesce(inet_server_addr()::text,'local') || ':' || coalesce(inet_server_port()::text,'local')) AS affinity`);
  assert.equal(actual.rows[0].affinity, affinity);
  await connection.query("BEGIN");
  await connection.query(`INSERT INTO marketplace_provider_accounts(clerk_user_id,provider_id) VALUES ($1,$2)`,
    [`${id}-provider-owner`, `${id}-provider`]);
  await connection.query(`INSERT INTO marketplace_driver_accounts(clerk_user_id,driver_id) VALUES ($1,$2)`,
    [`${id}-driver-owner`, `${id}-driver`]);
  const ledger = createFeeConsentLedger(connection);
  const app = express(); app.use(express.json());
  // Synthetic identity injection ONLY in this local harness. App route uses Clerk.
  app.use(createFeeConsentRouter(ledger, req => req.get("x-synthetic-owner") ?? null));
  server = app.listen(0, "127.0.0.1");
  await new Promise<void>(resolve => server!.once("listening", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Local fixture listener required");
  async function request(owner?: string, body?: any, crossSite = false) {
    const res = await fetch(`http://127.0.0.1:${address && typeof address !== "string" ? address.port : 0}/legal/fee-consents`,
      { method: body ? "POST" : "GET", headers: { ...(owner ? { "x-synthetic-owner": owner } : {}),
        ...(body ? { "Content-Type": "application/json" } : {}), ...(crossSite ? { "sec-fetch-site": "cross-site" } : {}) },
      body: body ? JSON.stringify(body) : undefined });
    return { status: res.status, data: await res.json() as any };
  }
  assert.equal((await request()).status, 401); passed++;
  assert.equal((await request(`${id}-customer`)).data.offers.length, 0); passed++;
  const provider = await request(`${id}-provider-owner`);
  assert.equal(provider.status, 200); assert.equal(provider.data.offers.length, 1);
  assert.equal(provider.data.offers[0].scope, "merchant"); passed++;
  const driver = await request(`${id}-driver-owner`);
  assert.deepEqual(driver.data.offers.map((o: any) => o.scope).sort(), ["courier", "ride"]); passed++;
  const offer = provider.data.offers[0];
  const body = { subjectId: offer.subjectId, scope: offer.scope, version: offer.version, hash: offer.hash,
    decision: "accept", explicit: true };
  assert.equal((await request(`${id}-other`, body)).status, 409); passed++;
  assert.equal((await request(`${id}-provider-owner`, body, true)).status, 403); passed++;
  assert.equal((await request(`${id}-provider-owner`, { ...body, hash: "stale" })).status, 409); passed++;
  assert.equal((await request(`${id}-provider-owner`, { ...body, explicit: false })).status, 400); passed++;
  const accepted = await request(`${id}-provider-owner`, { ...body, role: "courier_driver", userId: "forged" });
  assert.equal(accepted.status, 200); assert.equal(accepted.data.activationEligible, false); passed++;
  const repeated = await request(`${id}-provider-owner`, body);
  assert.equal(repeated.data.id, accepted.data.id); assert.equal(repeated.data.replayed, true);
  assert.equal(repeated.data.decided_at, accepted.data.decided_at); passed++;
  assert.equal((await request(`${id}-provider-owner`, { ...body, scope: "courier" })).status, 409); passed++;
  const nextDevice = await createFeeConsentLedger(connection).current(`${id}-provider-owner`);
  assert.equal(nextDevice.records.length, 1); assert.equal(nextDevice.records[0].role, "provider"); passed++;
  const declined = await request(`${id}-provider-owner`, { ...body, decision: "decline" });
  assert.equal(declined.status, 200); assert.notEqual(declined.data.id, accepted.data.id); passed++;
  const privateView = await request(`${id}-other`);
  assert.equal(privateView.data.records.length, 0); passed++;
} catch {
  process.exitCode = 1;
  console.log(JSON.stringify({ result: "FAIL", completedAssertions: passed, evaluation: "fee-consent", sensitiveDetailsOmitted: true }));
} finally {
  if (server) await new Promise<void>(resolve => server!.close(() => resolve()));
  await connection.query("ROLLBACK");
  const cleaned = await connection.query("SELECT count(*)::int AS n FROM marketplace_fee_consents WHERE user_id LIKE $1", [`${id}%`]);
  assert.equal(cleaned.rows[0].n, 0); passed++;
  connection.release(); await pool.end(); await financialLockPool.end();
  if (!process.exitCode) console.log(JSON.stringify({ result: "PASS", assertions: passed,
    syntheticRowsRemaining: 0, authentication: "local injected identities; not Clerk browser E2E" }));
}
