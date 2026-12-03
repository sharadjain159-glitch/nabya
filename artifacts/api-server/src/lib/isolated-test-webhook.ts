import express from "express";
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { SyntheticTaxStore } from "./synthetic-tax-store";

/** Standalone receiver: never mounted on the marketplace router; no Stripe/DB imports. */
export function createIsolatedTestReceiver(store: SyntheticTaxStore, secret?: string,
  now = () => Date.now()) {
  if (process.env.NODE_ENV === "production") throw new Error("Isolated receiver prohibited in production");
  const app = express();
  app.get("/healthz", (_req, res) => res.json({ testOnly: true, financialExecutors: false,
    secretConfigured: Boolean(secret?.startsWith("whsec_")), publicDeliveryConfigured: false }));
  app.post("/stripe-test-webhook", express.raw({ type: "application/json", limit: "128kb" }), (req, res) => {
    if (!secret?.startsWith("whsec_")) { res.status(503).json({ code: "isolated_secret_missing" }); return; }
    const signature = req.get("stripe-signature") ?? "";
    const pairs = signature.split(",").map(s => s.split("="));
    const timestamp = pairs.find(([k]) => k === "t")?.[1] ?? "";
    const signatures = pairs.filter(([k]) => k === "v1").map(([, v]) => v);
    if (!Buffer.isBuffer(req.body) || !/^\d{1,12}$/.test(timestamp) ||
        Math.abs(now() / 1000 - Number(timestamp)) > 300) {
      res.status(400).json({ code: "invalid_or_expired_signature" }); return;
    }
    const expected = createHmac("sha256", secret).update(`${timestamp}.`).update(req.body).digest();
    if (!signatures.some(s => /^[a-f0-9]{64}$/.test(s ?? "") &&
        timingSafeEqual(expected, Buffer.from(s, "hex")))) {
      res.status(400).json({ code: "invalid_signature" }); return;
    }
    let event: any;
    try { event = JSON.parse(req.body.toString("utf8")); }
    catch { res.status(400).json({ code: "invalid_event" }); return; }
    if (event?.livemode !== false || event?.data?.object?.livemode === true ||
        typeof event?.id !== "string" || !/^evt_[a-zA-Z0-9_]{1,180}$/.test(event.id) ||
        typeof event.type !== "string" || event.type.length > 150) {
      res.status(400).json({ code: "test_event_required" }); return;
    }
    const payloadDigest = createHash("sha256").update(req.body).digest("hex");
    try {
      const result = store.atomic(`synthetic-webhook:${event.id}`, { payloadDigest }, () => {
        const receipt = { eventId: event.id, type: event.type, payloadDigest, livemode: false,
          receivedAt: new Date(now()).toISOString(), status: "captured_no_actions" };
        store.append("isolated-webhook", event.id, receipt);
        return receipt;
      });
      res.json({ received: true, status: result.status, financialExecution: false });
    } catch { res.status(409).json({ code: "event_replay_conflict" }); }
  });
  return app;
}
