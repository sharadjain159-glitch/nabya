import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import manifest from "./legal-manifest.json";

export const LEGAL_VERSION = manifest.version;
export const LEGAL_DIGEST = createHash("sha256")
  .update(manifest.documents.map((d) => d.sourceSha256).join(":")).digest("hex");
export const LEGAL_COOKIE = "nabya_legal_acceptance";
export const LEGAL_ROLES = ["customer", "provider", "courier_driver"] as const;
export type LegalRole = typeof LEGAL_ROLES[number];
export const CONSENT_SECONDS = 180 * 24 * 60 * 60;
type Receipt = { subject: string; version: string; digest: string; accepted: Partial<Record<LegalRole, number>> };

export function legalSubject(userId: string, secret: string) {
  return createHmac("sha256", secret).update(`legal-subject:${userId}`).digest("hex");
}

export function readLegalReceipt(token: string | undefined, userId: string, secret: string, now = Date.now()): Receipt | null {
  if (!secret || !token || token.length > 3000) return null;
  try {
    const [payload, signature, extra] = token.split(".");
    if (!payload || !signature || extra) return null;
    const expected = createHmac("sha256", secret).update(payload).digest();
    const received = Buffer.from(signature, "base64url");
    if (received.length !== expected.length || !timingSafeEqual(received, expected)) return null;
    const receipt = JSON.parse(Buffer.from(payload, "base64url").toString()) as Receipt;
    if (receipt.subject !== legalSubject(userId, secret) || receipt.version !== LEGAL_VERSION ||
        receipt.digest !== LEGAL_DIGEST || !receipt.accepted || typeof receipt.accepted !== "object") return null;
    const accepted: Receipt["accepted"] = {};
    for (const role of LEGAL_ROLES) {
      const at = receipt.accepted[role];
      if (typeof at === "number" && Number.isFinite(at) && at <= now && at > now - CONSENT_SECONDS * 1000) accepted[role] = at;
    }
    return { ...receipt, accepted };
  } catch { return null; }
}

export function issueLegalReceipt(userId: string, role: LegalRole, secret: string, previous?: string, now = Date.now()) {
  if (!secret) throw new Error("Legal acceptance signing unavailable");
  const receipt: Receipt = readLegalReceipt(previous, userId, secret, now) ?? {
    subject: legalSubject(userId, secret), version: LEGAL_VERSION, digest: LEGAL_DIGEST, accepted: {},
  };
  // An idempotent repeat preserves the original acceptance time.
  receipt.accepted[role] ??= now;
  const payload = Buffer.from(JSON.stringify(receipt)).toString("base64url");
  return { receipt, token: `${payload}.${createHmac("sha256", secret).update(payload).digest("base64url")}` };
}

/** Only new intake; existing reads, fulfilment, reconciliation and webhooks stay untouched. */
export function requiredLegalRole(method: string, path: string): LegalRole | null {
  if (method !== "POST") return null;
  // Express routes accept trailing slashes and case-insensitive matches.
  path = path.replace(/\/+$/, "").toLowerCase();
  if (["/orders", "/rides", "/stripe/checkout"].includes(path)) return "customer";
  if (["/provider/profile", "/provider/account"].includes(path)) return "provider";
  if (["/driver/profile", "/driver/account"].includes(path)) return "courier_driver";
  return null;
}
