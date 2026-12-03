import { createHash, randomBytes } from "node:crypto";

export const NEWSLETTER_CONSENT_VERSION = "nabya-newsletter-2026-11-23-v1";
export const NEWSLETTER_CONSENT_TEXT =
  "I agree to receive up to three newsletter emails per week for the audience I selected. I can withdraw consent at any time. This is optional and separate from marketplace registration.";
export const NEWSLETTER_CONSENT_SOURCE = "newsletter_landing";
export const NEWSLETTER_CONFIRMATION_TTL_MS = 48 * 60 * 60 * 1000;

export function normalizeNewsletterEmail(email: string): string {
  return email.trim().toLowerCase();
}

export function createNewsletterToken(): string {
  return randomBytes(32).toString("base64url");
}

export function hashNewsletterToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

export function sanitizeNewsletterAttribution(
  value: unknown,
  maxLength: number,
): string | null {
  if (typeof value !== "string") return null;
  const sanitized = value
    .replace(/[^a-zA-Z0-9._ -]/g, "")
    .trim()
    .slice(0, maxLength);
  return sanitized || null;
}
