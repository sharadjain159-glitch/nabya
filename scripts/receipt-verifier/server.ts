import express from "express";
import { createLiveStripeReceiptRouter } from "../../artifacts/api-server/src/routes/stripe-live-receipt";

// Independent receiver only. No environment variable grants release approval.
export const INDEPENDENT_RECEIPT_RELEASE_REVIEWED = false;

if (process.env.NODE_ENV === "production" && !INDEPENDENT_RECEIPT_RELEASE_REVIEWED) {
  throw new Error("Independent receipt verifier production release is not approved");
}
const forbidden = ["DATABASE_URL", "PGHOST", "STRIPE_SECRET_KEY", "STRIPE_LIVE_SECRET_KEY",
  "STRIPE_WEBHOOK_SECRET", "STRIPE_LIVE_WEBHOOK_SECRET", "NABYA_LIVE_PAYMENTS_ENABLED"];
if (forbidden.some(key => process.env[key] !== undefined)) {
  throw new Error("Independent receipt verifier refuses financial/database configuration");
}
const host = process.env.NABYA_RECEIPT_BIND_HOST ?? "127.0.0.1";
if (process.env.NODE_ENV !== "production" && !["127.0.0.1", "::1", "localhost"].includes(host)) {
  throw new Error("Unapproved receipt verifier is restricted to loopback");
}
const port = Number(process.env.PORT ?? "4088");
if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error("Invalid receiver port");
const app = express();
app.disable("x-powered-by");
app.use((_req, res, next) => {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Content-Type-Options", "nosniff");
  next();
});
app.get("/healthz", (_req, res) => res.json({
  service: "nabya-independent-receipt-verifier", receiptOnly: true,
  receiptVerificationEnabled: process.env.NABYA_LIVE_WEBHOOK_RECEIPTS_ENABLED === "true",
  productionReleaseReviewed: INDEPENDENT_RECEIPT_RELEASE_REVIEWED,
  financialExecution: false,
}));
app.use("/api/stripe/webhook/live/receipt", createLiveStripeReceiptRouter({
  enabled: () => process.env.NABYA_LIVE_WEBHOOK_RECEIPTS_ENABLED === "true",
  signingSecret: () => process.env.STRIPE_LIVE_RECEIPT_WEBHOOK_SECRET,
  // This independent service must NOT receive the financial/TEST secrets.
  testSigningSecret: () => undefined,
  financialSigningSecret: () => undefined,
  audit: record => process.stdout.write(`${JSON.stringify(record)}\n`),
}));
app.use((_req, res) => res.status(404).json({ error: "not_found" }));
const server = app.listen(port, host, () => {
  const address = server.address();
  process.stdout.write(`${JSON.stringify({
    service: "nabya-independent-receipt-verifier", listening: true,
    port: typeof address === "object" && address ? address.port : port, financialExecution: false,
  })}\n`);
});
server.on("error", () => {
  process.stderr.write("Independent receipt verifier failed to listen\n");
  process.exitCode = 1;
});
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => server.close(() => { process.exitCode = 0; }));
}
