const PUBLISHED_ACCOUNT_URL = "https://nabya.com.au/account";
const DEV_DOMAIN_PATTERN =
  /^[a-z0-9-]+(?:\.[a-z0-9-]+)*\.replit\.dev$/i;

export function checkoutReturnUrls(
  nodeEnv: string | undefined,
  devDomain: string | undefined,
  localOrigin?: string,
): { successUrl: string; cancelUrl: string } | null {
  let localAccountUrl: string | undefined;
  if (nodeEnv !== 'production' && localOrigin) {
    if (!['development', 'test'].includes(nodeEnv ?? '')) return null;
    try {
      const url = new URL(localOrigin);
      if (!['http:', 'https:'].includes(url.protocol) ||
          !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) ||
          url.username || url.password || url.pathname !== '/' || url.search || url.hash) return null;
      localAccountUrl = `${url.origin}/account`;
    } catch { return null; }
  }
  const accountUrl =
    nodeEnv === "production"
      ? PUBLISHED_ACCOUNT_URL
      : localAccountUrl ?? (devDomain && DEV_DOMAIN_PATTERN.test(devDomain)
        ? `https://${devDomain}/account`
        : null);

  if (!accountUrl) return null;
  return {
    successUrl: `${accountUrl}?payment=success&session_id={CHECKOUT_SESSION_ID}`,
    cancelUrl: `${accountUrl}?payment=cancelled`,
  };
}
