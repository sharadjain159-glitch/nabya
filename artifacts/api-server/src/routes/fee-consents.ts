import { Router } from "express";
import { getAuth } from "@clerk/express";
import { pool } from "@workspace/db";
import { createFeeConsentLedger } from "../lib/fee-consent-ledger";

export function createFeeConsentRouter(ledger = createFeeConsentLedger(pool),
  identify = (req: Parameters<typeof getAuth>[0]) => getAuth(req).userId,
  taxRecords = async (ownerId: string) => (await pool.query(`SELECT id,kind,created_at,
    ((body->'details')-'customerPlatformFeeInvoice'-'customerFeeAdjustmentNote') AS document
    FROM marketplace_tax_issuances WHERE owner_id=$1 AND kind IN ('invoice','credit_note')
    ORDER BY created_at DESC,id DESC LIMIT 100`, [ownerId])).rows) {
  const router = Router();
  router.use("/legal/fee-consents", (_req, res, next) => { res.setHeader("Cache-Control", "no-store"); next(); });
  router.get("/legal/fee-consents", async (req, res) => {
    const id = identify(req);
    if (!id) { res.status(401).json({ error: "Sign in to review your provider fee disclosure" }); return; }
    try { res.json(await ledger.current(id)); }
    catch { res.status(503).json({ error: "Fee records unavailable", code: "fee_ledger_unavailable" }); }
  });
  router.get("/legal/fee-consents/tax-records", async (req, res) => {
    const id = identify(req);
    if (!id) { res.status(401).json({ error: "Sign in to view your own tax records" }); return; }
    try { res.json({ mode: "test", records: await taxRecords(id), financialExecution: false }); }
    catch { res.status(503).json({ error: "Tax records unavailable; no issuance assumed" }); }
  });
  router.post("/legal/fee-consents", async (req, res) => {
    const id = identify(req);
    if (!id) { res.status(401).json({ error: "Sign in to record your decision" }); return; }
    if (!req.is("application/json") || req.get("sec-fetch-site") === "cross-site") {
      res.status(403).json({ error: "Same-site JSON request required" }); return;
    }
    const { subjectId, scope, version, hash, decision, explicit } = req.body ?? {};
    if (![subjectId, scope, version, hash].every(v => typeof v === "string" && v.length > 0 && v.length <= 200) ||
        !["accept", "decline"].includes(decision) || explicit !== true) {
      res.status(400).json({ error: "Explicit current fee decision required" }); return;
    }
    try { res.json(await ledger.decide(id, { subjectId, scope, version, hash, decision, explicit })); }
    catch (error) {
      const known = error instanceof Error && /required|changed/.test(error.message);
      res.status(known ? 409 : 503).json({ error: known ? error.message : "Decision not confirmed; retry safely" });
    }
  });
  return router;
}
export default createFeeConsentRouter();
