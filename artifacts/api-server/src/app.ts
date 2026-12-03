import express, { type Express } from "express";
import path from "node:path";
import cors from "cors";
import pinoHttp from "pino-http";
import { clerkMiddleware } from "@clerk/express";
import { publishableKeyFromHost } from "@clerk/shared/keys";
import router from "./routes";
import { liveStripeWebhookHandler, stripeWebhookHandler } from "./routes/stripe";
import { createLiveStripeReceiptRouter } from "./routes/stripe-live-receipt";
import { logger } from "./lib/logger";
import { STRIPE_WEBHOOK_BODY_LIMIT_BYTES } from "./lib/webhook-limits";
import { apiErrorHandler } from './middlewares/api-errors';
import { launchSecurityHeaders, createWriteLimiter } from "./middlewares/launch-security";
import {
  CLERK_PROXY_PATH,
  clerkProxyMiddleware,
  getClerkProxyHost,
} from "./middlewares/clerkProxyMiddleware";

const app: Express = express();
app.disable("x-powered-by");
app.use(launchSecurityHeaders);
const clerkPublishableKey = process.env.CLERK_PUBLISHABLE_KEY;

if (process.env.NODE_ENV === "production" && !clerkPublishableKey) {
  throw new Error("Missing CLERK_PUBLISHABLE_KEY in production");
}
const configuredOrigins = new Set(
  (process.env.CORS_ORIGINS ?? "")
    .split(",")
    .map((origin) => origin.trim())
    .filter(Boolean),
);
for (const domain of (process.env.REPLIT_DOMAINS ?? "").split(",")) {
  const host = domain.trim();
  if (host) configuredOrigins.add(`https://${host}`);
}

function isTrustedOrigin(origin: string) {
  if (configuredOrigins.has(origin)) return true;
  try {
    const url = new URL(origin);
    // Local development is intentionally limited to loopback hosts; deployed
    // preview and production hosts must be supplied by REPLIT_DOMAINS/CORS_ORIGINS.
    return (
      (url.hostname === "localhost" || url.hostname === "127.0.0.1") &&
      (url.protocol === "http:" || url.protocol === "https:")
    );
  } catch {
    return false;
  }
}

app.use(
  pinoHttp({
    logger,
    serializers: {
      req(req) {
        return {
          id: req.id,
          method: req.method,
          url: req.url?.split("?")[0],
        };
      },
      res(res) {
        return {
          statusCode: res.statusCode,
        };
      },
    },
  }),
);

app.use(CLERK_PROXY_PATH, clerkProxyMiddleware());
app.use(
  cors({
    credentials: true,
    origin(origin, callback) {
      // Non-browser and same-origin requests do not send Origin.
      callback(null, !origin || isTrustedOrigin(origin));
    },
  }),
);
// Keep the exact raw bytes available for Stripe's HMAC signature check. This
// route must be registered before the global JSON parser.
app.use("/api/stripe/webhook/live/receipt", createLiveStripeReceiptRouter({
  enabled: () => process.env.NABYA_LIVE_WEBHOOK_RECEIPTS_ENABLED === "true",
  signingSecret: () => process.env.STRIPE_LIVE_RECEIPT_WEBHOOK_SECRET,
  testSigningSecret: () => process.env.STRIPE_WEBHOOK_SECRET,
  financialSigningSecret: () => process.env.STRIPE_LIVE_WEBHOOK_SECRET,
  audit: (record) => logger.info(record, "Stripe LIVE receipt-only verification"),
}));
app.post(
  "/api/stripe/webhook",
  express.raw({ type: "application/json", limit: STRIPE_WEBHOOK_BODY_LIMIT_BYTES }),
  stripeWebhookHandler,
);
app.post(
  "/api/stripe/webhook/live",
  express.raw({ type: "application/json", limit: STRIPE_WEBHOOK_BODY_LIMIT_BYTES }),
  liveStripeWebhookHandler,
);
app.use(express.json({ limit: "100kb" }));
app.use(express.urlencoded({ extended: true, limit: "100kb" }));
app.use(
  clerkMiddleware((req) => ({
    publishableKey: publishableKeyFromHost(
      getClerkProxyHost(req) ?? "",
      clerkPublishableKey,
    ),
  })),
);

// Signed raw webhook routes above are not throttled by this user-write limiter.
if (process.env.NODE_ENV !== "test") app.use("/api", createWriteLimiter());
app.use("/api", router);
app.use('/api', (_req, res) => res.status(404).json({ error: 'API endpoint not found', code: 'not_found' }));
const webRoot = process.env.NABYA_WEB_ROOT;
if (webRoot) {
  const staticDirectory = path.resolve(webRoot);
  app.use((_req, res, next) => {
    res.setHeader('X-Robots-Tag', 'noindex, nofollow');
    next();
  });
  app.use(express.static(staticDirectory));
  app.get('/{*path}', (req, res, next) => {
    if (path.extname(req.path)) return next();
    res.sendFile(path.join(staticDirectory, 'index.html'));
  });
}
app.use(apiErrorHandler);

export default app;
