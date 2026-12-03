/**
 * Read-only TEST adapter; intentionally no create/refund/transfer/endpoint API.
 * Dedicated secrets are read by application code, never returned or logged.
 */
export interface StripeReadTransport { get(path: string): Promise<any> }
export function isolatedStripeReadTransport(): StripeReadTransport {
  const key = process.env.NABYA_ISOLATED_STRIPE_TEST_SECRET_KEY;
  if (process.env.NODE_ENV === "production" || !key?.startsWith("sk_test_") ||
      key === process.env.STRIPE_SECRET_KEY) throw new Error("Dedicated isolated TEST credential required");
  return {
    async get(path) {
      if (!/^\/v1\/(account|balance|webhook_endpoints|payment_intents\/pi_[A-Za-z0-9_]+|refunds\/re_[A-Za-z0-9_]+)(\?.*)?$/.test(path))
        throw new Error("Read-only Stripe path not allowed");
      const response = await fetch(`https://api.stripe.com${path}`, { method: "GET",
        headers: { Authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(15000) });
      if (!response.ok) throw new Error(`Isolated Stripe read failed (${response.status})`);
      return response.json();
    },
  };
}
export class IsolatedStripeAccountingAdapter {
  private ready = false;
  constructor(private transport: StripeReadTransport,
    private identity?: { isolatedAccountId: string; sharedAccountId: string }) {}
  async verifyIsolation() {
    this.ready = false;
    // A rotated key for the shared sandbox is NOT a separate sandbox.
    if (!this.identity || !/^acct_[A-Za-z0-9]+$/.test(this.identity.isolatedAccountId) ||
        !/^acct_[A-Za-z0-9]+$/.test(this.identity.sharedAccountId) ||
        this.identity.isolatedAccountId === this.identity.sharedAccountId)
      throw new Error("Explicit separate sandbox account identities required");
    const account = await this.transport.get("/v1/account");
    if (account.id !== this.identity.isolatedAccountId || account.id === this.identity.sharedAccountId)
      throw new Error("Isolated sandbox account mismatch");
    const balance = await this.transport.get("/v1/balance");
    if (balance.livemode !== false) throw new Error("Explicit Stripe TEST balance required");
    const endpoints = await this.transport.get("/v1/webhook_endpoints?limit=100");
    if (!Array.isArray(endpoints.data) || endpoints.has_more !== false) throw new Error("Complete webhook evidence required");
    for (const endpoint of endpoints.data.filter((e: any) => e.status === "enabled")) {
      const url = new URL(endpoint.url);
      if (url.protocol !== "https:" || !url.hostname.endsWith(".replit.dev") ||
          url.pathname !== "/stripe-test-webhook" || url.username || url.password)
        throw new Error("Webhook destination is not isolated development");
    }
    // An empty endpoint list is safe for read-only monitoring, not delivery proof.
    this.ready = true;
    return { mode: "test", readOnly: true, webhookDeliveryConfigured: endpoints.data.some((e: any) => e.status === "enabled"),
      accountIdentityVerified: true, externalLifecycleReady: false,
      lifecycleBlocker: "Signed receiver delivery and complete v1/v2 destination coverage not proven",
      financialExecution: false };
  }
  async payment(id: string, expected: { subjectId: string; accountId: string; amount: number; applicationFee: number }) {
    if (!this.ready || !/^pi_[A-Za-z0-9_]+$/.test(id)) throw new Error("Verified isolated reader required");
    const p = await this.transport.get(`/v1/payment_intents/${id}`);
    const destination = typeof p.transfer_data?.destination === "string" ? p.transfer_data.destination : p.transfer_data?.destination?.id;
    if (p.id !== id || p.livemode !== false || p.currency !== "aud" || p.status !== "succeeded" ||
        p.amount_received !== expected.amount || p.application_fee_amount !== expected.applicationFee ||
        p.metadata?.nabya_subject_id !== expected.subjectId || destination !== expected.accountId)
      throw new Error("TEST payment ownership/allocation mismatch");
    return { reference: p.id, mode: "test" as const, livemode: false as const, status: "succeeded",
      amountCents: p.amount_received, applicationFeeCents: p.application_fee_amount,
      destinationCents: p.amount_received - p.application_fee_amount, subjectId: expected.subjectId,
      provenance: "stripe_read_only" as const };
  }
  async refund(id: string, expected: { paymentReference: string; amount: number }) {
    if (!this.ready || !/^re_[A-Za-z0-9_]+$/.test(id) || !/^pi_[A-Za-z0-9_]+$/.test(expected.paymentReference))
      throw new Error("Verified isolated reader required");
    const r = await this.transport.get(`/v1/refunds/${id}`);
    // Refund objects may omit livemode; prove mode through the retrieved parent,
    // never infer TEST from an identifier or from an absent flag.
    const parent = await this.transport.get(`/v1/payment_intents/${expected.paymentReference}`);
    if (parent.id !== expected.paymentReference || parent.livemode !== false || parent.currency !== "aud" ||
        (r.livemode !== undefined && r.livemode !== false) ||
        r.id !== id || r.currency !== "aud" || r.status !== "succeeded" ||
        r.payment_intent !== expected.paymentReference || r.amount !== expected.amount)
      throw new Error("TEST refund ownership/amount mismatch");
    return { reference: r.id, mode: "test" as const, livemode: false as const, status: "succeeded",
      amountCents: r.amount, originalPaymentReference: r.payment_intent,
      applicationFeeRecoveryVerified: false, transferReversalVerified: false,
      modeEvidence: "verified_test_parent_and_balance", provenance: "stripe_read_only" as const };
  }
}
