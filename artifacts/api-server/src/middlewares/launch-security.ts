import type { RequestHandler } from "express";
import { getAuth } from "@clerk/express";

export const launchSecurityHeaders: RequestHandler = (req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  // JSON API endpoints have no embedding use. Preserve the app preview and Clerk proxy.
  const path = req.path ?? "";
  const jsonApi = (path === "/api" || path.startsWith("/api/")) &&
    !/^\/api\/__clerk(?:\/|$)/.test(path);
  if (jsonApi) res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Content-Security-Policy", "base-uri 'self'; object-src 'none'" +
    (jsonApi ? "; frame-ancestors 'none'" : ""));
  // req.secure uses Express's configured trust boundary; never parse forwarded headers here.
  if (process.env.NODE_ENV === "production" && req.secure) {
    res.setHeader("Strict-Transport-Security", "max-age=31536000");
  }
  next();
};

/** Bounded process-local protection; distributed abuse controls remain an infrastructure prerequisite. */
export function createWriteLimiter(limit = 120, windowMs = 60_000, now = Date.now,
  identity = (req: Parameters<RequestHandler>[0]) => getAuth(req).userId ?? req.socket.remoteAddress ?? "unknown-peer",
): RequestHandler {
  const buckets = new Map<string, { started: number; count: number }>();
  return (req, res, next) => {
    if (["GET", "HEAD", "OPTIONS"].includes(req.method)) { next(); return; }
    // Never key by attacker-controlled forwarded headers. Authentication comes first.
    const key = identity(req);
    const time = now();
    for (const [id, bucket] of buckets) if (time - bucket.started >= windowMs) buckets.delete(id);
    const bucket = buckets.get(key) ?? { started: time, count: 0 };
    if (bucket.count >= limit || (buckets.size >= 10_000 && !buckets.has(key))) {
      res.setHeader("Retry-After", String(Math.max(1, Math.ceil((windowMs - (time - bucket.started)) / 1000))));
      res.status(429).json({ error: "Too many requests; retry after the indicated interval" });
      return;
    }
    bucket.count++;
    buckets.set(key, bucket);
    next();
  };
}
