import { Router } from "express";
import { requireAdminIdentity } from "./marketplace";
import { inspectAdminSchema } from "../lib/admin-schema";
import {
  getActiveStripeMode,
  isLiveFinancialModeEnabled,
} from "../lib/stripe-connect";

const router = Router();
router.get("/admin/system-status", async (req, res) => {
  if (!(await requireAdminIdentity(req, res))) return;
  let paymentMode: "test" | "live" | "unavailable" = "unavailable";
  try {
    paymentMode = getActiveStripeMode();
  } catch {
    /* Display unknown rather than guessing. */
  }
  res.json({
    database: await inspectAdminSchema(),
    paymentMode,
    liveFinancialActionsEnabled: isLiveFinancialModeEnabled(),
    environment:
      process.env.NODE_ENV === "production" ? "production" : "development",
  });
});
export default router;
