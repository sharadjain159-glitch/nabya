import { StripeTaxAccounting, type AccountingPool } from "./stripe-tax-accounting";
import type { StripeAccountingReader } from "./stripe-tax-evidence";
import type { FinancialStripeMode } from "./stripe-verification";
import { createFeeConsentLedger } from "./fee-consent-ledger";
import { assertCollectionBundle } from "./stripe-tax-collections";

/** No amount override. A genuine frozen quote must already match checkout.
 * Unsupported collection topologies fail BEFORE a Checkout Session is created.
 */
export async function requireGenuineCheckoutAccounting(pool: AccountingPool,
  expected: { attemptId: string; customerId: string; resourceId: string; resourceType: string;
    destination: string | null; amountCents: number; applicationFeeCents: number;
    supplierNetCents: number; customerFeeCents: number; deferredDelivery?: boolean;
    recipientDestination?: string | null; providerNetCents?: number; courierNetCents?: number },
  clock: () => number = Date.now) {
  const c = await pool.connect();
  try {
    const rows = (await c.query(`SELECT payload FROM marketplace_tax_documents
      WHERE (source_id=$1 OR payload->'paymentBinding'->>'attemptId'=$1) AND kind='invoice_draft' AND environment='live'
      AND payload->>'environment'='stripe'`, [expected.attemptId])).rows;
    if (!rows.length) throw new Error("Genuine frozen GST invoice binding required");
    assertCollectionBundle(rows.map(r => r.payload));
    const first = rows[0].payload;
    if (expected.customerFeeCents !== 220 || (expected.deferredDelivery && !first.collection))
      throw new Error("Complete deferred collection binding required");
    if (first.collection) {
      const root = first.collection;
      if (root.rootAmountCents !== expected.amountCents || root.chargeDestination !== expected.destination ||
          root.rootApplicationFeeCents !== (expected.resourceType === "ride" ? 0 : expected.applicationFeeCents) ||
          (root.kind !== "platform_ride") !== !!expected.deferredDelivery)
        throw new Error("Checkout differs from actual frozen collection");
      for (const { payload: s } of rows) {
        const net = s.collection.kind === "platform_ride" || s.collection.kind === "deferred_courier"
          ? expected.courierNetCents : expected.providerNetCents;
        if (s.calculation.supplierNetCents !== net ||
            s.collection.kind === "platform_ride" && s.paymentBinding.destinationAccountId !== expected.recipientDestination)
          throw new Error("Frozen recipient entitlement differs from checkout");
      }
    }
    const now = clock();
    for (const { payload: s } of rows) {
    const b = s.paymentBinding;
    if (!Number.isFinite(Date.parse(s.taxEvidence?.validFrom)) ||
        !Number.isFinite(Date.parse(s.taxEvidence?.validUntil)) ||
        Date.parse(s.taxEvidence.validFrom) > now || Date.parse(s.taxEvidence.validUntil) < now)
      throw new Error("Current tax evidence required for new Checkout");
    if (!b || b.mode !== "live" || !s.stripeDraft.livemode || b.attemptId !== expected.attemptId ||
        b.customerId !== expected.customerId || b.resourceId !== expected.resourceId ||
        b.resourceType !== expected.resourceType ||
        (!s.collection && (!expected.destination || b.destinationAccountId !== expected.destination ||
        s.stripeDraft.amount !== expected.amountCents ||
        s.stripeDraft.applicationFeeAmount !== expected.applicationFeeCents ||
        s.stripeDraft.destinationNetCents !== expected.supplierNetCents)))
      throw new Error("Checkout differs from genuine accepted tax allocation");
    const affinity = (await c.query(`SELECT md5(current_database()||':'||current_user||':'||
      coalesce(inet_server_addr()::text,'local')||':'||coalesce(inet_server_port()::text,'local')) AS affinity`)).rows[0]?.affinity;
    if (affinity !== b.databaseAffinity) throw new Error("Accounting database affinity mismatch");
    await createFeeConsentLedger(c).requireAccepted(s.ownerId, s.subjectId, s.proposal.scope, b.disclosureHash);
    }
  } finally { c.release(); }
}

/** Called by the existing guarded financial webhook, never the receipt-only route.
 * No worker, secret lookup, default pool or external mutation lives here.
 */
export async function reconcileStripeTaxWebhook(pool: AccountingPool, raw: Buffer,
  signature: string | undefined, mode: FinancialStripeMode, secret: string, read: StripeAccountingReader,
  clock?: () => string) {
  // Routing inspection only. The existing caller has already verified the
  // signature; recordEvent independently verifies again before any tax write.
  // Unsupported connected-account/payout events must retain their old handler.
  const event = JSON.parse(raw.toString("utf8"));
  if (!["payment_intent.succeeded", "checkout.session.completed", "checkout.session.async_payment_succeeded",
    "charge.succeeded", "charge.updated", "refund.created", "refund.updated",
    "transfer.created", "transfer.updated", "transfer.reversed"].includes(event.type)) return;
  const o = event.data.object;
  const pi = event.type.startsWith("payment_intent.") ? o.id :
    typeof o.payment_intent === "string" ? o.payment_intent : o.payment_intent?.id;
  const c = await pool.connect();
  let affinity: string | undefined;
  try {
    const table = (await c.query("SELECT to_regclass('public.marketplace_tax_documents') AS documents")).rows[0];
    if (!table?.documents) {
      if (o.metadata?.tax_accounting_required === "true") throw new Error("Required tax schema unavailable");
      return; // Old installations/transactions are not silently repriced.
    }
    const bindings = (await c.query(`SELECT d.payload FROM marketplace_tax_documents d
      JOIN marketplace_payment_attempts p ON (p.id=d.source_id OR d.payload->'paymentBinding'->>'attemptId'=p.id)
      WHERE d.kind='invoice_draft' AND d.payload->>'environment'='stripe'
      AND (p.stripe_payment_intent_id=$1 OR p.id=$2)`, [pi ?? null, o.metadata?.payment_id ?? null])).rows;
    if (!bindings.length) {
      if (o.metadata?.tax_accounting_required === "true") throw new Error("Required frozen tax binding unavailable");
      return;
    }
    assertCollectionBundle(bindings.map(r => r.payload));
    affinity = bindings[0].payload.paymentBinding?.databaseAffinity;
    if (!/^[a-f0-9]{32}$/.test(affinity ?? "")) throw new Error("Verified accounting DB affinity required");
  } finally { c.release(); }
  // One event may corroborate invoice + payment. Reuse GET evidence within this
  // invocation, never across modes/events or as proof of current bank payout.
  const cache = new Map<string, ReturnType<StripeAccountingReader>>();
  const cachedRead: StripeAccountingReader = path => {
    if (!cache.has(path)) cache.set(path, read(path));
    return cache.get(path)!;
  };
  const actor = "internal:signed-stripe-accounting";
  return new StripeTaxAccounting({ pool, affinity: affinity!,
    authorise: async candidate => candidate === actor, now: clock }).recordEvent(actor, raw, signature, mode, secret, cachedRead);
}
