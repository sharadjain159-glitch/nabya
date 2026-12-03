import { Router, type IRouter, type Request, type Response } from "express";
import { z } from "@workspace/api-zod";
import {
  CompletionError,
  confirmCompletion,
  disputeCompletion,
  escalateOverdueCompletions,
  listCompletionsForAdmin,
  listOwnCompletions,
  releaseOverdueCompletions,
  resolveCompletion,
  type CompletionResourceType,
} from "../lib/completion-confirmation";
import { logger } from "../lib/logger";
import { requireAdminIdentity, requireMarketplaceIdentity } from "./marketplace";

const router: IRouter = Router();

const reportBody = z.object({ reason: z.string().trim().min(1).max(500) });
const resolveBody = z.object({
  decision: z.enum(["release", "closed_refunded"]),
  note: z.string().trim().min(1).max(500),
});
const releaseBody = z.object({
  ids: z.array(z.string().min(1).max(200)).min(1).max(100),
  note: z.string().trim().min(1).max(500),
});

function handleError(error: unknown, res: Response) {
  if (error instanceof CompletionError) {
    res.status(error.statusCode).json({ error: error.message, code: error.code });
    return;
  }
  logger.error({ err: error }, "Completion confirmation operation failed");
  res.status(503).json({ error: "Completion confirmation is unavailable", code: "completion_unavailable" });
}

async function customerIdentity(req: Request, res: Response) {
  const identity = await requireMarketplaceIdentity(req, res);
  if (!identity) return null;
  if (!identity.hasCustomerAccess) {
    res.status(403).json({ error: "Customer access is required" });
    return null;
  }
  return identity;
}

function view(row: Awaited<ReturnType<typeof listOwnCompletions>>[number]) {
  return {
    id: row.id,
    resourceType: row.resourceType,
    resourceId: row.resourceId,
    serviceType: row.serviceType,
    state: row.state,
    completedAt: row.completedAt.toISOString(),
    dueAt: row.dueAt.toISOString(),
    confirmedAt: row.confirmedAt?.toISOString() ?? null,
    disputedAt: row.disputedAt?.toISOString() ?? null,
    disputeReason: row.disputeReason,
    supportCaseId: row.supportCaseId,
    escalatedAt: row.escalatedAt?.toISOString() ?? null,
    resolvedAt: row.resolvedAt?.toISOString() ?? null,
    resolvedBy: row.resolvedBy,
    resolutionNote: row.resolutionNote,
  };
}

for (const [segment, resourceType] of [["orders", "order"], ["rides", "ride"]] as const) {
  const type: CompletionResourceType = resourceType;

  router.post(`/${segment}/:id/confirm-completion`, async (req, res) => {
    const identity = await customerIdentity(req, res);
    if (!identity) return;
    try {
      const row = await confirmCompletion(type, req.params.id, identity.userId);
      if (!row) {
        res.status(404).json({ error: "Nothing to confirm for this job" });
        return;
      }
      res.json(view(row));
    } catch (error) {
      handleError(error, res);
    }
  });

  router.post(`/${segment}/:id/report-problem`, async (req, res) => {
    const identity = await customerIdentity(req, res);
    if (!identity) return;
    const parsed = reportBody.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.flatten() });
      return;
    }
    try {
      const row = await disputeCompletion(type, req.params.id, identity.userId, parsed.data.reason);
      if (!row) {
        res.status(404).json({ error: "Nothing to report for this job" });
        return;
      }
      res.json(view(row));
    } catch (error) {
      handleError(error, res);
    }
  });
}

router.get("/completions/mine", async (req, res) => {
  const identity = await requireMarketplaceIdentity(req, res);
  if (!identity) return;
  try {
    res.json({ completions: (await listOwnCompletions(identity.userId)).map(view) });
  } catch (error) {
    handleError(error, res);
  }
});

router.get("/admin/completions", async (req, res) => {
  if (!(await requireAdminIdentity(req, res))) return;
  try {
    res.json({ completions: (await listCompletionsForAdmin()).map(view) });
  } catch (error) {
    handleError(error, res);
  }
});

router.post("/admin/completions/scan", async (req, res) => {
  if (!(await requireAdminIdentity(req, res))) return;
  try {
    res.json({ escalated: await escalateOverdueCompletions() });
  } catch (error) {
    handleError(error, res);
  }
});

router.post("/admin/completions/release", async (req, res) => {
  const admin = await requireAdminIdentity(req, res);
  if (!admin) return;
  const parsed = releaseBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.flatten() });
    return;
  }
  try {
    res.json(await releaseOverdueCompletions(parsed.data.ids, admin.userId, parsed.data.note));
  } catch (error) {
    handleError(error, res);
  }
});

router.post("/admin/completions/:completionId/resolve", async (req, res) => {
  const admin = await requireAdminIdentity(req, res);
  if (!admin) return;
  const parsed = resolveBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.flatten() });
    return;
  }
  try {
    const row = await resolveCompletion(req.params.completionId, admin.userId, parsed.data.decision, parsed.data.note);
    res.json({ completion: view(row) });
  } catch (error) {
    handleError(error, res);
  }
});

export default router;
