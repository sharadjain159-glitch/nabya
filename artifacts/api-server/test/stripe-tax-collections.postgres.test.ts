/**
 * Explicit isolated PostgreSQL evaluation of ONLY the two new adapters.
 * Stripe reads/events and provider approvals are SYNTHETIC, never external proof.
 * No @workspace/db pool, app server, workers, real credentials or TCP database.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdirSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { is } from "../../../lib/db/node_modules/drizzle-orm/index.js";
import { PgTable, PgDialect, getTableConfig } from "../../../lib/db/node_modules/drizzle-orm/pg-core/index.js";
import * as schema from "../../../lib/db/src/schema";
import { ride, delivery, transfer } from "./stripe-tax-collections.test";
import { StripeTaxAccounting } from "../src/lib/stripe-tax-accounting";
import { createFeeConsentLedger, futureFeeDisclosure } from "../src/lib/fee-consent-ledger";
const pg = createRequire(import.meta.url)("../../../lib/db/node_modules/pg");
const socket = process.env.NABYA_RECONSTRUCTED_SOCKET_ROOT;
const database = "nabya_adapter_evaluation", user = "nabya_adapter_fixture";
const names = new Set(["marketplace_provider_accounts", "marketplace_driver_accounts", "marketplace_fee_consents",
  "marketplace_orders", "marketplace_rides", "marketplace_payment_attempts", "marketplace_payouts",
  "marketplace_tax_documents", "marketplace_tax_journal_lines", "marketplace_tax_issuances", "marketplace_tax_issuance_lines"]);
const tables = new Map<string, any>();
for (const value of Object.values(schema)) if (is(value, PgTable)) {
  const c = getTableConfig(value); if (names.has(c.name)) tables.set(c.name, c);
}
const q = (s: string) => `"${s.replaceAll('"', '""')}"`;
const literal = (v: any): string => v === null ? "NULL" : typeof v === "boolean" || typeof v === "number" || typeof v === "bigint"
  ? String(v) : `'${(typeof v === "string" ? v : JSON.stringify(v)).replaceAll("'", "''")}'`;
function expression(value: any) {
  const sql = new PgDialect().sqlToQuery(value);
  return sql.sql.replace(/\$(\d+)/g, (_: string, n: string) => literal(sql.params[Number(n) - 1]));
}
async function createFixtureSchema(pool: any) {
  assert.equal(tables.size, names.size);
  let omittedExternalForeignKeys = 0;
  for (const [name, c] of tables) {
    const columns = c.columns.map((col: any) => {
      let d = col.default;
      const defaultSql = d === undefined ? "" : ` DEFAULT ${d?.getSQL ? expression(d.getSQL()) : literal(d)}`;
      return `${q(col.name)} ${col.getSQLType()}${col.notNull ? " NOT NULL" : ""}${defaultSql}` +
        (col.primary ? " PRIMARY KEY" : "") + (col.isUnique ? " UNIQUE" : "");
    });
    for (const p of c.primaryKeys) columns.push(`PRIMARY KEY (${p.columns.map((x: any) => q(x.name)).join(",")})`);
    for (const u of c.uniqueConstraints) columns.push(`CONSTRAINT ${q(u.name)} UNIQUE (${u.columns.map((x: any) => q(x.name)).join(",")})`);
    for (const check of c.checks) columns.push(`CONSTRAINT ${q(check.name)} CHECK (${expression(check.value)})`);
    await pool.query(`CREATE TABLE ${q(name)} (${columns.join(",")})`);
  }
  for (const [name, c] of tables) {
    for (const i of c.indexes) {
      const x = i.config;
      const cols = x.columns.map((col: any) => {
        if (col.name) return q(col.name);
        if (col.getSQL) {
          const raw = expression(col.getSQL()).replaceAll(`${q(name)}.`, "");
          const order = raw.match(/\s+(?:asc|desc)(?:\s+nulls\s+(?:first|last))?$/i)?.[0] ?? "";
          return `(${order ? raw.slice(0, -order.length) : raw})${order}`;
        }
        throw new Error("Unsupported fixture index expression");
      }).join(",");
      await pool.query(`CREATE ${x.unique ? "UNIQUE " : ""}INDEX ${q(x.name)} ON ${q(name)}
        USING ${x.method ?? "btree"} (${cols})${x.where ? ` WHERE ${expression(x.where)}` : ""}`);
    }
    for (const fk of c.foreignKeys) {
      const r = fk.reference(), foreign = getTableConfig(r.foreignTable).name;
      if (!names.has(foreign)) { omittedExternalForeignKeys++; continue; }
      await pool.query(`ALTER TABLE ${q(name)} ADD CONSTRAINT ${q(fk.getName())} FOREIGN KEY
        (${r.columns.map((x: any) => q(x.name)).join(",")}) REFERENCES ${q(foreign)}
        (${r.foreignColumns.map((x: any) => q(x.name)).join(",")})`);
    }
  }
  return omittedExternalForeignKeys;
}
async function insert(pool: any, table: string, values: Record<string, any>) {
  const c = tables.get(table);
  if (!c) throw new Error("Non-fixture table refused");
  const data = { ...values };
  for (const col of c.columns) {
    if (data[col.name] !== undefined || !col.notNull || col.hasDefault) continue;
    const t = col.getSQLType();
    data[col.name] = /^(integer|bigint|numeric|smallint|real|double)/.test(t) ? 0 :
      t === "boolean" ? false : t.startsWith("timestamp") ? "2026-10-24T00:00:00Z" :
      t.startsWith("json") ? {} : t === "uuid" ? randomUUID() : "fixture";
  }
  const entries = Object.entries(data).filter(([key]) => c.columns.some((col: any) => col.name === key));
  await pool.query(`INSERT INTO ${q(table)} (${entries.map(([key]) => q(key)).join(",")})
    VALUES (${entries.map((_, i) => `$${i + 1}`).join(",")})`, entries.map(([key, value]) =>
    c.columns.find((col: any) => col.name === key).getSQLType().startsWith("json") && value !== null
      ? JSON.stringify(value) : value));
}
test("postgres-adapter: real SQL persistence and reconciliation, synthetic Stripe only", {
  skip: !socket, timeout: 60000,
}, async () => {
  if (!socket?.startsWith("/tmp/nabya-reconstructed-adapter-")) throw new Error("Private fixture socket required");
  await import("../../../scripts/rehearsal/reconstructed-network-guard.mjs");
  const root: any = new pg.Pool({ host: socket, database, user, port: 46129, ssl: false, max: 2 });
  const report: any = { result: "RUNNING", stripe: "SYNTHETIC event/GET fixtures; ZERO external Stripe calls",
    productionAccessed: false, realTransactions: 0, scenarios: [] };
  let phase = "isolated identity", checks = 0;
  const eq = (actual: any, expected: any) => { assert.deepEqual(actual, expected); checks++; };
  try {
    const identity = (await root.query(`SELECT current_database() AS db,current_user AS usr,
      inet_server_addr() AS addr,current_setting('server_version') AS version`)).rows[0];
    eq(identity.db, database); eq(identity.usr, user); eq(identity.addr, null);
    assert.match(identity.version, /^16\./); checks++; report.postgresql = identity.version;
    for (const kind of ["ride", "delivery"] as const) {
      phase = `${kind}:catalog-derived isolated schema`;
      await root.query(`CREATE SCHEMA ${q(`${kind}_adapter`)}`);
      const pool: any = new pg.Pool({ host: socket, database, user, port: 46129, ssl: false, max: 4,
        options: `-c search_path=${kind}_adapter` });
      try {
        const omitted = await createFixtureSchema(pool);
        const f = kind === "ride" ? ride("test") : delivery("test").f;
        const courier = kind === "delivery" ? f.docs.find(d => d.payload.collection.kind === "deferred_courier")!.payload : null;
        const legs = courier ? [f.s, courier] : [f.s];
        const affinity = (await pool.query(`SELECT md5(current_database()||':'||current_user||':'||
          coalesce(inet_server_addr()::text,'local')||':'||coalesce(inet_server_port()::text,'local')) AS value`)).rows[0].value;
        const service = new StripeTaxAccounting({ pool, affinity,
          authorise: async id => id === "fixture-operator", recipientEligible: async s => s.id.startsWith("fixture-"),
          now: () => new Date().toISOString() });
        // Recipient callback receives accounting facts, not an activation of any live recipient.
        const consent = createFeeConsentLedger(pool);
        for (const s of legs) {
          const subject = s.subjectId === f.s.subjectId ? f.subject : { ...f.subject,
            id: s.subjectId, ownerId: s.ownerId, scope: "courier", role: "courier_driver" };
          await insert(pool, s.proposal.scope === "merchant" ? "marketplace_provider_accounts" : "marketplace_driver_accounts",
            { clerk_user_id: s.ownerId, [s.proposal.scope === "merchant" ? "provider_id" : "driver_id"]: s.subjectId,
              status: "active", stripe_account_id: s.paymentBinding!.destinationAccountId });
          const disclosure = futureFeeDisclosure({ ...subject, cohort: "existing" } as any);
          await consent.decide(s.ownerId, { subjectId: s.subjectId, scope: s.proposal.scope,
            version: disclosure.version, hash: disclosure.hash, decision: "accept", explicit: true }, "fixture-consent");
        }
        const resource = kind === "ride" ? { id: "resource", customer_id: "fixture-customer", driver_id: f.s.subjectId,
          fare: "110.00", commission: "15.40", driver_earnings: "94.60",
          pricing_snapshot: { customerPlatformFeeCents: 220 } } :
          { id: "resource", kind: "laundry", customer_id: "fixture-customer", provider_id: f.s.subjectId,
            driver_id: courier.subjectId, subtotal: "110.00", delivery_fee: "110.00", total: "220.00",
            commission: "15.40", provider_earnings: "94.60", driver_earnings: "90.00",
            delivery_settlement_policy: "platform_courier_v1", pricing_snapshot: { customerPlatformFeeCents: 220 } };
        await insert(pool, kind === "ride" ? "marketplace_rides" : "marketplace_orders", resource);
        await insert(pool, "marketplace_payment_attempts", { ...f.pending, id: "attempt", stripe_mode: "test",
          resource_id: "resource", resource_type: kind === "ride" ? "ride" : "order", customer_id: "fixture-customer",
          amount_cents: f.s.collection!.rootAmountCents, stripe_payment_intent_id: null, stripe_session_id: null,
          stripe_destination_account_id: null, stripe_transfer_group: f.s.collection!.transferGroup });
        phase = `${kind}:freeze owned invoices with actual SQL`;
        for (const s of legs) {
          const subject = s.subjectId === f.s.subjectId ? f.subject : { ...f.subject,
            id: s.subjectId, ownerId: s.ownerId, scope: "courier", role: "courier_driver" };
          // Consent uses PostgreSQL's current timestamp, so keep synthetic evidence in the
          // same evaluation window instead of allowing the October fixture to expire.
          const facts = { subject: subject as any, proposal: s.proposal,
            authority: s.authority, taxEvidence: { ...s.taxEvidence,
              validFrom: new Date(Date.now() - 86_400_000).toISOString(),
              validUntil: new Date(Date.now() + 86_400_000).toISOString() },
            noticeHash: null, platformAccountId: "acct_platform",
            recipientIdentity: "fixture-recipient-NOT-real-provider", collection: s.collection!.kind,
            lines: s.calculation.lines.map(l => ({ ...l, component: s.proposal.scope === "ride" ? "ride_fare" :
              s.proposal.scope === "merchant" ? "provider_item" : "separate_delivery" })) };
          await assert.rejects(service.freezeInvoice("fixture-operator", "attempt", {
            ...facts, taxEvidence: { ...facts.taxEvidence, validFrom: "2000-01-01T00:00:00Z",
              validUntil: "2000-01-02T00:00:00Z" },
          }), /Current genuine contractual and tax evidence required/);
          checks++;
          await service.freezeInvoice("fixture-operator", "attempt", facts);
        }
        await pool.query(`UPDATE marketplace_payment_attempts SET stripe_payment_intent_id='pi_fixture',
          stripe_destination_account_id=$1 WHERE id='attempt'`, [f.s.collection!.chargeDestination]);
        const run = async (type = "payment_intent.succeeded", eventId = "evt_pg") => {
          const e = f.event(type, eventId);
          return service.recordEvent("fixture-operator", e.raw, e.signature, "test",
            "whsec_local_fixture_not_a_credential", f.read);
        };
        const count = async () => Number((await pool.query("SELECT count(*) AS n FROM marketplace_tax_issuances")).rows[0].n);
        phase = `${kind}:capture/invoice/idempotency`;
        await run(); const captured = await count(); eq(captured, legs.length * 2);
        await run("payment_intent.succeeded", "evt_duplicate_capture"); eq(await count(), captured);
        eq(Number((await pool.query(`SELECT sum((body->'details'->>'amountCents')::bigint) AS n
          FROM marketplace_tax_issuances WHERE kind='payment'`)).rows[0].n), f.s.collection!.rootAmountCents);
        phase = `${kind}:separate transfer and settlement`;
        const obligation = transfer(f, courier ?? f.s);
        await insert(pool, "marketplace_payouts", { ...obligation, idempotency_key: "fixture-obligation",
          status: "succeeded", provider_reference: "tr_separate" });
        await run("transfer.created", "evt_transfer"); const settled = await count();
        eq(settled, legs.length * 3);
        await run("transfer.updated", "evt_transfer_duplicate"); eq(await count(), settled);
        phase = `${kind}:parent-scoped credits`;
        const originals = (await pool.query("SELECT id,payload FROM marketplace_tax_documents WHERE kind='invoice_draft'")).rows;
        for (const doc of originals) {
          const s = doc.payload;
          const generator = kind === "ride" ? ride("test") : delivery("test");
          const leg = kind === "ride" ? generator : s.collection.kind === "deferred_courier" ? (generator as any).courier : (generator as any).f;
          const payload: any = leg.credit(), source = `re_fixture:${doc.id}`;
          Object.assign(payload, { id: source, snapshotId: s.id, invoiceReference: s.invoice.invoiceNumber,
            status: "DRAFT_NOT_ISSUED", approvalRef: "fixture-approval-NOT-real-consent",
            cumulativeCommissionCents: s.calculation.commissionExclusiveCents,
            cumulativeGstCents: s.calculation.commissionGstCents,
            cumulativeCustomerFeeCents: s.collection.kind === "deferred_courier" ? 0 : 220,
            cumulativeLines: s.calculation.lines.map((l: any) => ({ id: l.id, grossCents: l.grossCents,
              underlyingGstCents: l.underlyingGstCents })) });
          payload.stripeRefundProposal.execution = "FORBIDDEN";
          await service.freezeCredit("fixture-operator", { environment: "test", kind: "credit_note_draft", sourceId: source,
            subjectId: s.subjectId, parentDocumentId: doc.id, idempotencyKey: source, payload, journal: payload.journal });
        }
        eq(Number((await pool.query(`SELECT count(DISTINCT source_id) AS n FROM marketplace_tax_documents
          WHERE kind='credit_note_draft'`)).rows[0].n), legs.length);
        phase = `${kind}:refund/reversal/journal reconciliation`;
        f.objects.refund.amount = f.s.collection!.rootAmountCents;
        f.objects.charge.amount_refunded = f.s.collection!.rootAmountCents;
        f.objects.separateTransfer.amount_reversed = obligation.amount_cents;
        f.objects.reversalList = { has_more: false, data: [{ id: "trr_pg", transfer: "tr_separate",
          source_refund: "re_fixture", amount: obligation.amount_cents, currency: "aud" }] };
        if (kind === "delivery") {
          f.objects.charge.application_fee.amount_refunded = 12760;
          f.objects.charge.transfer.amount_reversed = 22220;
          f.objects.feeRefunds.data[0].amount = 12760; f.objects.reversal.amount = 22220;
        } else f.objects.refund.transfer_reversal = null;
        await run("refund.updated", "evt_refund"); const refunded = await count();
        eq(refunded, legs.length * 6);
        await run("refund.updated", "evt_refund_duplicate"); eq(await count(), refunded);
        eq(Number((await pool.query(`SELECT sum(debit_cents-credit_cents) AS n FROM marketplace_tax_issuance_lines`)).rows[0].n), 0);
        eq(Number((await pool.query(`SELECT count(*) AS n FROM marketplace_tax_issuances WHERE mode<>'test'`)).rows[0].n), 0);
        eq(Number((await pool.query(`SELECT count(*) AS n FROM marketplace_tax_issuances WHERE kind='settlement'
          AND body->'details'->>'bankPayoutVerified'='true'`)).rows[0].n), 0);
        eq(Number((await pool.query(`SELECT sum((body->'details'->>'amountCents')::bigint) AS n
          FROM marketplace_tax_issuances WHERE kind='refund'`)).rows[0].n), f.s.collection!.rootAmountCents);
        report.scenarios.push({ adapter: kind, result: "PASS", invoiceLegs: legs.length, issuedRecords: refunded,
          omittedExternalProfileForeignKeys: omitted });
      } finally { await pool.end(); }
    }
    report.result = "PASS";
  } catch (error: any) {
    report.result = "FAIL"; report.phase = phase; report.error = String(error.message);
    throw error;
  } finally {
    report.completedAssertions = checks;
    report.scope = "Actual private PostgreSQL; catalog-derived table subset, not production parity or external Stripe evidence";
    await root.end();
    mkdirSync(".local/nabya-adapter-postgres-20261024", { recursive: true });
    writeFileSync(".local/nabya-adapter-postgres-20261024/results.json", JSON.stringify(report, null, 2));
    console.log(JSON.stringify(report));
  }
});
