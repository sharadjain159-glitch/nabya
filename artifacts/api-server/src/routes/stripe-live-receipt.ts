import { createHash } from "node:crypto";
import express from "express";
import { verifiedWebhookSignature } from "../lib/stripe-verification";

export interface LiveReceiptAudit {
  kind: "stripe_live_receipt_verified";
  receiptId: string;
  eventType: "account.updated";
  verifiedAt: string;
  duplicateInThisProcess: boolean;
  receiptOnly: true;
  financialActionsExecuted: false;
}

interface ReceiptOptions {
  enabled: () => boolean;
  signingSecret: () => string | undefined;
  testSigningSecret: () => string | undefined;
  financialSigningSecret: () => string | undefined;
  audit: (record: LiveReceiptAudit) => void;
  now?: () => number;
}

/**
 * Transport verification ONLY. No Stripe API, database, queue or financial
 * service imports. Never acknowledges payment/refund/transfer/payout events.
 * Duplicate tracking is bounded, process-local diagnostics, not a durable inbox.
 */
export function createLiveStripeReceiptRouter(options: ReceiptOptions) {
  const router = express.Router();
  const seen = new Map<string, number>();
  const now = options.now ?? Date.now;
  router.post("/", express.raw({ type: "application/json", limit: "128kb" }), (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    if (!options.enabled()) {
      res.status(503).json({ error: "live_receipt_verification_disabled" });
      return;
    }
    const secret = options.signingSecret();
    if (!secret?.startsWith("whsec_") || secret === options.testSigningSecret() ||
        secret === options.financialSigningSecret()) {
      res.status(503).json({ error: "live_receipt_signing_secret_unavailable_or_not_dedicated" });
      return;
    }
    if (!Buffer.isBuffer(req.body)) {
      res.status(415).json({ error: "raw_application_json_required" });
      return;
    }
    const at = now();
    try {
      const signature = req.header("stripe-signature");
      if (signature && signature.length > 4096) throw new Error("Signature too long");
      verifiedWebhookSignature(req.body, signature, secret, at);
    } catch {
      res.status(400).json({ error: "invalid_or_expired_stripe_signature" });
      return;
    }
    let event;
    try { event = JSON.parse(req.body.toString("utf8")); }
    catch {
      res.status(400).json({ error: "invalid_stripe_event" });
      return;
    }
    if (!event || event.object !== "event" || typeof event.id !== "string" ||
        !/^evt_[A-Za-z0-9]+$/.test(event.id) || event.livemode !== true) {
      res.status(400).json({ error: "explicit_live_event_required" });
      return;
    }
    if (event.type !== "account.updated") {
      res.status(422).json({ error: "receipt_only_account_updated_supported", financialActionsExecuted: false });
      return;
    }
    const account = event.data?.object;
    if (!account || account.object !== "account" || typeof account.id !== "string" ||
        !/^acct_[A-Za-z0-9]+$/.test(account.id) ||
        (account.livemode !== undefined && account.livemode !== true)) {
      res.status(400).json({ error: "invalid_account_snapshot" });
      return;
    }
    const receiptId = createHash("sha256").update(event.id).digest("hex");
    for (const [id, expires] of seen) if (expires <= at) seen.delete(id);
    const record: LiveReceiptAudit = {
      kind: "stripe_live_receipt_verified", receiptId, eventType: "account.updated",
      verifiedAt: new Date(at).toISOString(), duplicateInThisProcess: seen.has(receiptId),
      receiptOnly: true, financialActionsExecuted: false,
    };
    try { options.audit(record); }
    catch {
      res.status(503).json({ error: "receipt_audit_unavailable" });
      return;
    }
    if (!seen.has(receiptId) && seen.size >= 1000) seen.delete(seen.keys().next().value!);
    seen.set(receiptId, at + 24 * 60 * 60 * 1000);
    res.json({ received: true, ...record, reconciled: false });
  });
  return router;
}
