import { logger } from "../lib/logger";
import { financialFailureCode } from "../lib/financial-diagnostics";
import { Router, type IRouter, type Request, type Response } from "express";
import { getAuth } from "@clerk/express";
import type { PaymentResourceType } from "../lib/marketplace-payments";
import { captureCheckout, requestAttribution } from "../lib/conversions";
import { ownedBankPayoutEvidence } from "../lib/bank-payout-evidence";
import {
  StripeConnectError,
  createStripeCheckout,
  createStripeOnboardingLink,
  createStripeTransfers,
  getStripeOwnerStatus,
  type StripeMode,
  processStripeWebhook,
  reconcileStripeCheckoutSession,
} from "../lib/stripe-connect";

const router: IRouter = Router();

function userIdFromRequest(req: Request) {
  const auth = getAuth(req);
  return auth.userId ?? (process.env.NODE_ENV === "test" ? req.header("x-test-user-id") : undefined);
}

function stringValue(value: unknown, max = 2048) {
  return typeof value === "string" && value.trim().length > 0 && value.length <= max
    ? value.trim()
    : null;
}

function resourceType(value: unknown): PaymentResourceType | null {
  return value === "order" || value === "ride" ? value : null;
}

function handleError(error: unknown, res: Response) {
  if (error instanceof StripeConnectError) {
    res.status(error.statusCode).json({ error: error.message, code: error.code });
    return;
  }
  res.status(500).json({ error: "Stripe sandbox operation failed", code: "stripe_operation_failed" });
}

router.get("/stripe/connect/status", async (req, res) => {
  const userId = userIdFromRequest(req);
  if (!userId) {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }
  try {
    const status = await getStripeOwnerStatus(userId);
    if (!status) {
      res.status(403).json({ error: "No provider or courier ownership is registered for this account", code: "ownership_required" });
      return;
    }
    res.json({ ...status, bankPayoutEvidence: await ownedBankPayoutEvidence(userId) });
  } catch (error) {
    handleError(error, res);
  }
});

router.post("/stripe/connect/account-link", async (req, res) => {
  const userId = userIdFromRequest(req);
  if (!userId) {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }
  try {
    const protocol = req.header("x-forwarded-proto")?.split(",")[0]?.trim() ?? req.protocol;
    const host = req.header("x-forwarded-host")?.split(",")[0]?.trim() ?? req.get("host");
    const accountUrl = `${protocol}://${host}/account`;
    const result = await createStripeOnboardingLink(
      userId,
      `${accountUrl}?stripe=complete`,
      `${accountUrl}?stripe=refresh`,
    );
    res.json(result);
  } catch (error) {
    handleError(error, res);
  }
});

router.post("/stripe/checkout", async (req, res) => {
  const userId = userIdFromRequest(req);
  if (!userId) {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }
  const type = resourceType(req.body?.resourceType);
  const id = stringValue(req.body?.resourceId, 200);
  const idempotencyKey = stringValue(req.body?.idempotencyKey, 255);
  if (!type || !id || !idempotencyKey) {
    res.status(400).json({ error: "resourceType, resourceId, and idempotencyKey are required" });
    return;
  }
  try {
    const result = await createStripeCheckout(
      type,
      id,
      userId,
      idempotencyKey,
      req.body?.successUrl,
      req.body?.cancelUrl,
    );
    await captureCheckout(type, id, userId, result, requestAttribution(req));
    res.json(result);
  } catch (error) {
    handleError(error, res);
  }
});

router.post("/stripe/checkout/reconcile", async (req, res) => {
  const userId = userIdFromRequest(req);
  if (!userId) {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }
  const sessionId = stringValue(req.body?.sessionId, 255);
  if (!sessionId) {
    res.status(400).json({
      error: "sessionId is required",
      code: "checkout_session_invalid",
    });
    return;
  }
  try {
    res.json(await reconcileStripeCheckoutSession(userId, sessionId));
  } catch (error) {
    handleError(error, res);
  }
});

router.post("/stripe/transfers", async (req, res) => {
  const userId = userIdFromRequest(req);
  if (!userId) {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }
  const type = resourceType(req.body?.resourceType);
  const id = stringValue(req.body?.resourceId, 200);
  if (!type || !id) {
    res.status(400).json({ error: "resourceType and resourceId are required" });
    return;
  }
  try {
    res.json(await createStripeTransfers(userId, type, id));
  } catch (error) {
    handleError(error, res);
  }
});

async function handleStripeWebhook(req: Request, res: Response, mode: StripeMode) {
  if (!Buffer.isBuffer(req.body)) {
    res.status(503).json({ error: "Stripe webhook raw-body handling is unavailable", code: "webhook_raw_body_unavailable" });
    return;
  }
  try {
    res.json(
      await processStripeWebhook(
        req.body,
        req.header("stripe-signature") ?? undefined,
        mode,
      ),
    );
  } catch (error) {
    if (!(error instanceof StripeConnectError && error.code === "stripe_accounting_pending")) {
      logger.warn({ code: financialFailureCode(error), mode,
        stage: error instanceof StripeConnectError && error.code === "processing_fee_pending"
          ? "processing_fee_reconciliation" : "stripe_webhook",
        retryable: !(error instanceof StripeConnectError) || error.statusCode >= 500,
      }, "Stripe webhook did not complete");
    }
    handleError(error, res);
  }
}

export async function stripeWebhookHandler(req: Request, res: Response) {
  return handleStripeWebhook(req, res, "test");
}

export async function liveStripeWebhookHandler(req: Request, res: Response) {
  return handleStripeWebhook(req, res, "live");
}

export default router;