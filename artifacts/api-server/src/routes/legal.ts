import { Router } from "express";
import { getAuth } from "@clerk/express";
import { pool } from "@workspace/db";
import { randomUUID } from "node:crypto";
import { createLegalLedger } from "../lib/legal-ledger";
import manifest from "../lib/legal-manifest.json";
import {
  LEGAL_COOKIE, LEGAL_DIGEST, LEGAL_ROLES, LEGAL_VERSION,
  requiredLegalRole, type LegalRole,
} from "../lib/legal-consent";

function userId(req: Parameters<typeof getAuth>[0]) {
  return getAuth(req).userId;
}

/** Dependency injection is for isolated tests; production always uses Clerk + PG. */
export function createLegalRouter(ledger = createLegalLedger(pool), identify = userId) {
const router = Router();
router.get("/legal/documents", (_req, res) => {
  res.setHeader("Cache-Control", "no-store");
  res.json({ ...manifest, digest: LEGAL_DIGEST, legalDocumentDelivery: "received_owner_approved",
    launchOrFinancialApproval: false });
});
router.get("/legal/acceptance", async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  const id = identify(req);
  if (!id) { res.status(401).json({ error: "Sign in to review acceptance" }); return; }
  try { res.json(await ledger.current(id)); }
  catch { res.status(503).json({ error: "Legal acceptance records unavailable; please retry", code: "legal_ledger_unavailable" }); }
});
router.get("/legal/acceptance/history", async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  const id = identify(req);
  if (!id) { res.status(401).json({ error: "Sign in to review acceptance history" }); return; }
  try { res.json({ records: await ledger.history(id) }); }
  catch { res.status(503).json({ error: "Legal acceptance history unavailable" }); }
});
router.post("/legal/acceptance", async (req, res) => {
  const id = identify(req);
  if (!id) { res.status(401).json({ error: "Sign in to accept" }); return; }
  // JSON + same-site cookie; do not accept cross-site form submissions.
  if (!req.is("application/json") || req.get("sec-fetch-site") === "cross-site") {
    res.status(403).json({ error: "Same-site JSON request required" }); return;
  }
  const { role, version, digest, accepted } = req.body ?? {};
  if (!LEGAL_ROLES.includes(role) || version !== LEGAL_VERSION || digest !== LEGAL_DIGEST || accepted !== true) {
    res.status(400).json({ error: "Explicit acceptance of the current document package is required" }); return;
  }
  try {
    const result = await ledger.accept(id, role, randomUUID());
    res.clearCookie(LEGAL_COOKIE, { path: "/api" });
    res.setHeader("Cache-Control", "no-store");
    res.json(result);
  } catch { res.status(503).json({ error: "Acceptance was not confirmed; please retry", code: "legal_ledger_unavailable" }); }
});

router.use(async (req, res, next) => {
  const role = requiredLegalRole(req.method, req.path);
  if (!role) { next(); return; }
  const id = identify(req);
  // Existing identity/ownership handlers retain authority over anonymous denial.
  if (!id) { next(); return; }
  try {
    const status = await ledger.current(id);
    if (status.accepted[role]) { next(); return; }
  } catch {
    res.status(503).json({ error: "Legal acceptance verification unavailable", code: "legal_ledger_unavailable" }); return;
  }
  res.status(428).json({ code: "legal_acceptance_required", error: "Please review and accept the current terms before continuing",
    role, version: LEGAL_VERSION, digest: LEGAL_DIGEST });
});
return router;
}
export default createLegalRouter();
