import { Router, type IRouter, type Request, type Response } from "express";
import {
  calculateTaxScaffold,
  cancelPaymentForResource,
  createFakeCheckout,
  createFakePaymentRetry,
  createFakePayout,
  createFakeRefund,
  deliverFakePaymentEvent,
  findPaymentResource,
  getLatestFakePaymentReconciliation,
  paymentTestModeEnabled,
  repairFakePaymentIssue,
  recordFakePaymentReconciliation,
  reconcileFakePayments,
  resolveFakeDispute,
  upsertFakePayoutRecipient,
} from "../lib/marketplace-payments";

const router: IRouter = Router();

type Body = Record<string, unknown>;
type CheckoutInput = {
  resourceType: "order" | "ride";
  resourceId: string;
  idempotencyKey: string;
  outcome: "success" | "failure" | "processing";
  authorizationOutcome?: "success" | "failure";
  captureOutcome?: "success" | "failure";
  settlementOutcome?: "success" | "failure";
};
type WebhookInput = {
  eventId: string;
  eventType:
    | "payment_succeeded"
    | "payment_authorized"
    | "payment_captured"
    | "payment_settled"
    | "payment_failed"
    | "payment_processing"
    | "payment_disputed";
  sequence: number;
};
type RefundInput = {
  idempotencyKey: string;
  amountCents?: number;
  reason: string;
};
type RecipientInput = {
  recipientType: "provider" | "courier";
  recipientId: string;
  ownerId: string;
  status: "active" | "suspended";
};
type PayoutInput = {
  idempotencyKey: string;
  recipientType: "provider" | "courier";
  outcome: "success" | "failure";
};
type RetryInput = {
  idempotencyKey: string;
  outcome: "transient_failure" | "success" | "permanent_failure";
};
type DisputeResolutionInput = {
  idempotencyKey: string;
  resolution: "won" | "lost";
};
type RepairInput = {
  issueCode: string;
  action:
    | "repair_payment_pointer"
    | "repair_payment_amount"
    | "repair_payment_settlement"
    | "repair_payout_settlement"
    | "remove_orphan_payout";
  idempotencyKey: string;
  resourceType?: "order" | "ride";
  resourceId: string;
  paymentId?: string;
  payoutId?: string;
};

function asBody(value: unknown): Body | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Body)
    : null;
}

function hasOnlyKeys(body: Body, keys: string[]) {
  return Object.keys(body).every((key) => keys.includes(key));
}

function boundedString(value: unknown, max = 200) {
  return typeof value === "string" && value.length > 0 && value.length <= max
    ? value
    : null;
}

function parseCheckout(value: unknown): CheckoutInput | null {
  const body = asBody(value);
  const outcome = body?.outcome ?? "success";
  if (
    !body ||
    !hasOnlyKeys(body, [
      "resourceType",
      "resourceId",
      "idempotencyKey",
      "outcome",
      "authorizationOutcome",
      "captureOutcome",
      "settlementOutcome",
    ]) ||
    (body.resourceType !== "order" && body.resourceType !== "ride") ||
    !boundedString(body.resourceId) ||
    !boundedString(body.idempotencyKey) ||
    !["success", "failure", "processing"].includes(String(outcome)) ||
    [body.authorizationOutcome, body.captureOutcome, body.settlementOutcome].some(
      (stage) =>
        stage !== undefined && !["success", "failure"].includes(String(stage)),
    )
  ) {
    return null;
  }
  return {
    resourceType: body.resourceType,
    resourceId: body.resourceId as string,
    idempotencyKey: body.idempotencyKey as string,
    outcome: outcome as CheckoutInput["outcome"],
    authorizationOutcome: body.authorizationOutcome as
      | CheckoutInput["authorizationOutcome"]
      | undefined,
    captureOutcome: body.captureOutcome as
      | CheckoutInput["captureOutcome"]
      | undefined,
    settlementOutcome: body.settlementOutcome as
      | CheckoutInput["settlementOutcome"]
      | undefined,
  };
}

function parseWebhook(value: unknown): WebhookInput | null {
  const body = asBody(value);
  const types = [
    "payment_succeeded",
    "payment_authorized",
    "payment_captured",
    "payment_settled",
    "payment_failed",
    "payment_processing",
    "payment_disputed",
  ];
  if (
    !body ||
    !hasOnlyKeys(body, ["eventId", "eventType", "sequence"]) ||
    !boundedString(body.eventId) ||
    !types.includes(String(body.eventType)) ||
    (body.sequence !== undefined &&
      (!Number.isInteger(body.sequence) || Number(body.sequence) < 0))
  ) {
    return null;
  }
  return {
    eventId: body.eventId as string,
    eventType: body.eventType as WebhookInput["eventType"],
    sequence: Number(body.sequence ?? 0),
  };
}

function parseRefund(value: unknown): RefundInput | null {
  const body = asBody(value);
  if (
    !body ||
    !hasOnlyKeys(body, ["idempotencyKey", "amountCents", "reason"]) ||
    !boundedString(body.idempotencyKey) ||
    !boundedString(body.reason, 120) ||
    (body.amountCents !== undefined &&
      (!Number.isInteger(body.amountCents) || Number(body.amountCents) <= 0))
  ) {
    return null;
  }
  return {
    idempotencyKey: body.idempotencyKey as string,
    amountCents: body.amountCents as number | undefined,
    reason: body.reason as string,
  };
}

function parseRecipient(value: unknown): RecipientInput | null {
  const body = asBody(value);
  if (
    !body ||
    !hasOnlyKeys(body, ["recipientType", "recipientId", "ownerId", "status"]) ||
    !["provider", "courier"].includes(String(body.recipientType)) ||
    !boundedString(body.recipientId) ||
    !boundedString(body.ownerId) ||
    !["active", "suspended"].includes(String(body.status))
  ) {
    return null;
  }
  return {
    recipientType: body.recipientType as RecipientInput["recipientType"],
    recipientId: body.recipientId as string,
    ownerId: body.ownerId as string,
    status: body.status as RecipientInput["status"],
  };
}

function parsePayout(value: unknown): PayoutInput | null {
  const body = asBody(value);
  const outcome = body?.outcome ?? "success";
  if (
    !body ||
    !hasOnlyKeys(body, ["idempotencyKey", "recipientType", "outcome"]) ||
    !boundedString(body.idempotencyKey) ||
    !["provider", "courier"].includes(String(body.recipientType)) ||
    !["success", "failure"].includes(String(outcome))
  ) {
    return null;
  }
  return {
    idempotencyKey: body.idempotencyKey as string,
    recipientType: body.recipientType as PayoutInput["recipientType"],
    outcome: outcome as PayoutInput["outcome"],
  };
}

function parseRetry(value: unknown): RetryInput | null {
  const body = asBody(value);
  if (
    !body ||
    !hasOnlyKeys(body, ["idempotencyKey", "outcome"]) ||
    !boundedString(body.idempotencyKey) ||
    !["transient_failure", "success", "permanent_failure"].includes(
      String(body.outcome),
    )
  ) {
    return null;
  }
  return {
    idempotencyKey: body.idempotencyKey as string,
    outcome: body.outcome as RetryInput["outcome"],
  };
}

function parseDisputeResolution(value: unknown): DisputeResolutionInput | null {
  const body = asBody(value);
  if (
    !body ||
    !hasOnlyKeys(body, ["idempotencyKey", "resolution"]) ||
    !boundedString(body.idempotencyKey) ||
    !["won", "lost"].includes(String(body.resolution))
  ) {
    return null;
  }
  return {
    idempotencyKey: body.idempotencyKey as string,
    resolution: body.resolution as DisputeResolutionInput["resolution"],
  };
}

function parseRepair(value: unknown): RepairInput | null {
  const body = asBody(value);
  const actions = [
    "repair_payment_pointer",
    "repair_payment_amount",
    "repair_payment_settlement",
    "repair_payout_settlement",
    "remove_orphan_payout",
  ];
  if (
    !body ||
    !hasOnlyKeys(body, [
      "issueCode",
      "action",
      "idempotencyKey",
      "resourceType",
      "resourceId",
      "paymentId",
      "payoutId",
    ]) ||
    !boundedString(body.issueCode) ||
    !actions.includes(String(body.action)) ||
    !boundedString(body.idempotencyKey) ||
    !boundedString(body.resourceId) ||
    (body.resourceType !== undefined &&
      body.resourceType !== "order" &&
      body.resourceType !== "ride") ||
    (body.paymentId !== undefined && !boundedString(body.paymentId)) ||
    (body.payoutId !== undefined && !boundedString(body.payoutId))
  ) {
    return null;
  }
  return {
    issueCode: body.issueCode as string,
    action: body.action as RepairInput["action"],
    idempotencyKey: body.idempotencyKey as string,
    resourceType: body.resourceType as RepairInput["resourceType"],
    resourceId: body.resourceId as string,
    paymentId: body.paymentId as string | undefined,
    payoutId: body.payoutId as string | undefined,
  };
}

function testIdentity(req: Request) {
  if (!paymentTestModeEnabled()) return null;
  const userId = req.header("x-test-user-id");
  if (!userId) return null;
  const role = req.header("x-test-role") === "admin" ? "admin" : "customer";
  return { userId, role };
}

function requireTestMode(req: Request, res: Response) {
  if (!paymentTestModeEnabled()) {
    res.status(404).json({ error: "Not found" });
    return false;
  }
  return true;
}

function requireAdmin(req: Request, res: Response) {
  const identity = testIdentity(req);
  if (!identity || identity.role !== "admin") {
    res.status(404).json({ error: "Not found" });
    return null;
  }
  return identity;
}

function errorStatus(message: string) {
  return message.includes("Idempotency") || message.includes("already") ? 409 : 400;
}

router.post("/test/payments/checkout", async (req, res): Promise<void> => {
  if (!requireTestMode(req, res)) return;
  const identity = testIdentity(req);
  if (!identity) {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }
  const parsed = parseCheckout(req.body);
  if (!parsed) {
    res.status(400).json({ error: "Invalid checkout input" });
    return;
  }
  const resource = await findPaymentResource(
    parsed.resourceType,
    parsed.resourceId,
  );
  if (!resource || (identity.role !== "admin" && resource.customerId !== identity.userId)) {
    res.status(404).json({ error: "Payment resource not found" });
    return;
  }
  try {
    res.status(201).json(
      await createFakeCheckout({
        resource,
        customerId: resource.customerId,
        idempotencyKey: parsed.idempotencyKey,
        outcome: parsed.outcome,
        authorizationOutcome: parsed.authorizationOutcome,
        captureOutcome: parsed.captureOutcome,
        settlementOutcome: parsed.settlementOutcome,
      }),
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : "Checkout failed";
    res.status(errorStatus(message)).json({ error: message });
  }
});

router.post("/test/payments/:paymentId/webhook", async (req, res): Promise<void> => {
  if (!requireTestMode(req, res)) return;
  if (!requireAdmin(req, res)) return;
  const parsed = parseWebhook(req.body);
  if (!parsed) {
    res.status(400).json({ error: "Invalid webhook input" });
    return;
  }
  const signature = req.header("x-fake-webhook-signature");
  if (!signature) {
    res.status(400).json({ error: "Webhook signature is required" });
    return;
  }
  try {
    res.json(
      await deliverFakePaymentEvent({
        paymentId: req.params.paymentId,
        eventId: parsed.eventId,
        eventType: parsed.eventType,
        signature,
        sequence: parsed.sequence,
      }),
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : "Webhook failed";
    res.status(errorStatus(message)).json({ error: message });
  }
});

router.post("/test/payments/:paymentId/refund", async (req, res): Promise<void> => {
  if (!requireTestMode(req, res)) return;
  if (!requireAdmin(req, res)) return;
  const parsed = parseRefund(req.body);
  if (!parsed) {
    res.status(400).json({ error: "Invalid refund input" });
    return;
  }
  try {
    res.status(201).json(
      await createFakeRefund({
        paymentId: req.params.paymentId,
        idempotencyKey: parsed.idempotencyKey,
        amountCents: parsed.amountCents,
        reason: parsed.reason,
      }),
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : "Refund failed";
    res.status(errorStatus(message)).json({ error: message });
  }
});

router.post("/test/payments/:paymentId/retry", async (req, res): Promise<void> => {
  if (!requireTestMode(req, res)) return;
  if (!requireAdmin(req, res)) return;
  const parsed = parseRetry(req.body);
  if (!parsed) {
    res.status(400).json({ error: "Invalid payment retry input" });
    return;
  }
  try {
    res.status(201).json(
      await createFakePaymentRetry({
        paymentId: req.params.paymentId,
        ...parsed,
      }),
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : "Payment retry failed";
    res.status(errorStatus(message)).json({ error: message });
  }
});

router.post("/test/payments/:paymentId/dispute", async (req, res): Promise<void> => {
  if (!requireTestMode(req, res)) return;
  if (!requireAdmin(req, res)) return;
  const eventId = typeof req.body?.eventId === "string" ? req.body.eventId : "";
  const signature = req.header("x-fake-webhook-signature");
  if (!eventId) {
    res.status(400).json({ error: "eventId is required" });
    return;
  }
  if (!signature) {
    res.status(400).json({ error: "Webhook signature is required" });
    return;
  }
  try {
    res.json(
      await deliverFakePaymentEvent({
        paymentId: req.params.paymentId,
        eventId,
        eventType: "payment_disputed",
        signature,
      }),
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : "Dispute failed";
    res.status(errorStatus(message)).json({ error: message });
  }
});

router.post(
  "/test/payments/:paymentId/dispute/resolve",
  async (req, res): Promise<void> => {
    if (!requireTestMode(req, res)) return;
    if (!requireAdmin(req, res)) return;
    const parsed = parseDisputeResolution(req.body);
    if (!parsed) {
      res.status(400).json({ error: "Invalid dispute resolution input" });
      return;
    }
    try {
      res.json(
        await resolveFakeDispute({
          paymentId: req.params.paymentId,
          ...parsed,
        }),
      );
    } catch (error) {
      const message =
        error instanceof Error ? error.message : "Dispute resolution failed";
      res.status(errorStatus(message)).json({ error: message });
    }
  },
);

router.post("/test/payment-recipients", async (req, res): Promise<void> => {
  if (!requireTestMode(req, res)) return;
  if (!requireAdmin(req, res)) return;
  const parsed = parseRecipient(req.body);
  if (!parsed) {
    res.status(400).json({ error: "Invalid payout recipient input" });
    return;
  }
  res.json(await upsertFakePayoutRecipient(parsed));
});

router.post("/test/payments/:paymentId/payout", async (req, res): Promise<void> => {
  if (!requireTestMode(req, res)) return;
  if (!requireAdmin(req, res)) return;
  const parsed = parsePayout(req.body);
  if (!parsed) {
    res.status(400).json({ error: "Invalid payout input" });
    return;
  }
  try {
    res.status(201).json(
      await createFakePayout({
        paymentId: req.params.paymentId,
        idempotencyKey: parsed.idempotencyKey,
        recipientType: parsed.recipientType,
        outcome: parsed.outcome,
      }),
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : "Payout failed";
    res.status(errorStatus(message)).json({ error: message });
  }
});

router.get("/test/payments/reconciliation", async (req, res): Promise<void> => {
  if (!requireTestMode(req, res)) return;
  if (!requireAdmin(req, res)) return;
  res.json(await getLatestFakePaymentReconciliation());
});

router.post("/test/payments/reconciliation", async (req, res): Promise<void> => {
  if (!requireTestMode(req, res)) return;
  if (!requireAdmin(req, res)) return;
  res.status(201).json(await recordFakePaymentReconciliation());
});

router.post(
  "/test/payments/reconciliation/:reconciliationId/repair",
  async (req, res): Promise<void> => {
    if (!requireTestMode(req, res)) return;
    if (!requireAdmin(req, res)) return;
    const parsed = parseRepair(req.body);
    if (!parsed) {
      res.status(400).json({ error: "Invalid reconciliation repair input" });
      return;
    }
    try {
      res.status(201).json(
        await repairFakePaymentIssue({
          reconciliationId: req.params.reconciliationId,
          ...parsed,
        }),
      );
    } catch (error) {
      const message =
        error instanceof Error ? error.message : "Reconciliation repair failed";
      res.status(errorStatus(message)).json({ error: message });
    }
  },
);

router.post("/test/payments/tax-scaffold", async (req, res): Promise<void> => {
  if (!requireTestMode(req, res)) return;
  if (!requireAdmin(req, res)) return;
  const body = asBody(req.body);
  if (
    !body ||
    !hasOnlyKeys(body, ["amountCents", "taxRateBps"]) ||
    !Number.isInteger(body.amountCents) ||
    !Number.isInteger(body.taxRateBps)
  ) {
    res.status(400).json({ error: "Invalid tax scaffold input" });
    return;
  }
  try {
    res.json({
      mode: "scaffold_only",
      amountCents: body.amountCents,
      taxRateBps: body.taxRateBps,
      taxCents: calculateTaxScaffold(
        Number(body.amountCents),
        Number(body.taxRateBps),
      ),
      affectsCharge: false,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Tax scaffold failed";
    res.status(400).json({ error: message });
  }
});

router.post("/test/payments/cancel/:resourceType/:resourceId", async (req, res): Promise<void> => {
  if (!requireTestMode(req, res)) return;
  if (!requireAdmin(req, res)) return;
  if (req.params.resourceType !== "order" && req.params.resourceType !== "ride") {
    res.status(400).json({ error: "Invalid payment resource type" });
    return;
  }
  try {
    res.json(
      await cancelPaymentForResource(
        req.params.resourceType,
        req.params.resourceId,
      ),
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : "Cancellation refund failed";
    res.status(errorStatus(message)).json({ error: message });
  }
});

export default router;