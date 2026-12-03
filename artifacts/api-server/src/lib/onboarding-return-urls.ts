const CANONICAL_HOST = "nabya.com.au";
const WWW_HOST = `www.${CANONICAL_HOST}`;
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1"]);

export type OnboardingUrlEnv = {
  nodeEnv: string | undefined;
  /** Comma-separated hosts, as in REPLIT_DOMAINS. */
  replitDomains: string | undefined;
};

/**
 * Returns the URL to hand to Stripe for onboarding return/refresh, or null when
 * it is not trusted. Trusted: the canonical host (www is rewritten to it),
 * configured REPLIT_DOMAINS hosts, and loopback outside production. Everything
 * except loopback must be https; credentials in the URL are never accepted.
 */
export function trustedOnboardingReturnUrl(value: unknown, env: OnboardingUrlEnv): string | null {
  if (typeof value !== "string" || value.length === 0 || value.length > 2048) return null;
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return null;
  }
  if (parsed.username || parsed.password) return null;
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;

  const host = parsed.hostname.toLowerCase();
  const configured = new Set(
    (env.replitDomains ?? "").split(",").map((entry) => entry.trim().toLowerCase()).filter(Boolean),
  );

  if (LOOPBACK_HOSTS.has(host)) {
    return env.nodeEnv === "production" ? null : parsed.toString();
  }
  if (parsed.protocol !== "https:") return null;
  if (host === CANONICAL_HOST || host === WWW_HOST) {
    parsed.hostname = CANONICAL_HOST;
    return parsed.toString();
  }
  return configured.has(host) ? parsed.toString() : null;
}
