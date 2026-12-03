import { Router, type IRouter } from "express";
import providerReadinessRouter from "./provider-readiness";
import adminSystemRouter from './admin-system';
import adminProvidersRouter from './admin-providers';
import healthRouter from "./health";
import conversionsRouter from "./conversions";
import marketplaceRouter from "./marketplace";
import testPaymentsRouter from "./test-payments";
import stripeRouter from "./stripe";
import acquisitionRouter from "./acquisition";
import phase5Router from "./phase5";
import completionsRouter from "./completions";
import legalRouter from "./legal";
import feeConsentRouter from "./fee-consents";
import newsletterRouter from "./newsletter";
import { startLiveTrackingRetentionWorker } from "../lib/live-tracking-retention";
import { startCompletionScanWorker } from "../lib/completion-scan-worker";

const router: IRouter = Router();

if (process.env.NODE_ENV !== "test") {
  startLiveTrackingRetentionWorker();
  startCompletionScanWorker();
}

router.use(healthRouter);
router.use(legalRouter);
router.use(feeConsentRouter);
router.use(newsletterRouter);
router.use(conversionsRouter);
router.use(marketplaceRouter);
router.use(providerReadinessRouter);
router.use(adminSystemRouter);
router.use(adminProvidersRouter);
router.use(testPaymentsRouter);
router.use(stripeRouter);
router.use(acquisitionRouter);
router.use(phase5Router);
router.use(completionsRouter);

export default router;
