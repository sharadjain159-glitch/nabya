import { and, eq, gt, asc, inArray, sql } from "drizzle-orm";
import { db, marketplaceRides, marketplacePaymentAttempts } from "@workspace/db";
import { runDueOrderCourierSettlements } from "./order-courier-settlement";
import { isLiveFinancialModeEnabled } from "./stripe-connect";
import { logger } from "./logger";
import { startDrainingInterval } from "./shutdown";

export function recoveryAllowed(environment: string | undefined, optedIn: boolean, liveValidated: boolean) {
  return optedIn && (environment === "development" || (environment === "production" && liveValidated));
}
const MAX_RECOVERY_PER_RUN = 100;

export type RecoveryControls = { paused: boolean; dryRun: boolean; maxPerRun: number };

/** Operator controls, read on every tick so they are never cached past a restart. */
export function readRecoveryControls(env: NodeJS.ProcessEnv = process.env): RecoveryControls {
  const raw = env.NABYA_FINANCIAL_RECOVERY_MAX_PER_RUN;
  const parsed = raw !== undefined && /^\d+$/.test(raw) ? Number(raw) : NaN;
  return {
    paused: env.NABYA_FINANCIAL_RECOVERY_PAUSED === "true",
    dryRun: env.NABYA_FINANCIAL_RECOVERY_DRY_RUN === "true",
    maxPerRun: parsed >= 1 && parsed <= MAX_RECOVERY_PER_RUN ? parsed : MAX_RECOVERY_PER_RUN,
  };
}

/** A log-safe error code: only short snake_case codes pass; messages never do. */
export function safeErrorCode(err: unknown): string {
  const code = typeof err === "object" && err !== null ? (err as { code?: unknown }).code : undefined;
  return typeof code === "string" && /^[a-z0-9_]{1,64}$/.test(code) ? code : "unknown_error";
}

export async function runRecoveryBatch<T>(
  records: T[],
  operation: (record: T) => Promise<unknown>,
  onError?: (record: T, err: unknown) => void,
) {
  let failed = 0;
  for (const record of records) {
    try {
      await operation(record);
    } catch (err) {
      failed++;
      try { onError?.(record, err); } catch { /* a failing logger must not abort the batch */ }
    }
  }
  return { attempted: records.length, failed };
}

export function startFinancialRecovery() {
  if (!recoveryAllowed(process.env.NODE_ENV, process.env.NABYA_FINANCIAL_RECOVERY_ENABLED === "true",
    isLiveFinancialModeEnabled())) return () => {};
  let running = false;
  let cursor = "";
  let pausedLogged = false;
  const reconcile = async () => {
    if (running) return;
    const controls = readRecoveryControls();
    if (controls.paused) {
      if (!pausedLogged) logger.warn({ code: "financial_recovery_paused" }, "Financial recovery kill switch is on");
      pausedLogged = true;
      return;
    }
    pausedLogged = false;
    running = true;
    try {
      // Courier settlement has no dry-run path, so dry-run skips it entirely.
      if (!controls.dryRun) {
        try { await runDueOrderCourierSettlements(); }
        catch { logger.error({code: "courier_recovery_needs_review"}, "Courier obligations remain held"); }
      }
      // Individual settlement functions retain payment proof, locks and frozen idempotency.
      const mode = process.env.NODE_ENV === "production" ? "live" : "test";
      const rides = await db.select({ id: marketplaceRides.id, customerId: marketplaceRides.customerId }).from(marketplaceRides)
        .innerJoin(marketplacePaymentAttempts, eq(marketplaceRides.paymentId, marketplacePaymentAttempts.id))
        .where(and(inArray(marketplaceRides.status, ["completed", "Trip completed", "trip completed"]), eq(marketplaceRides.paymentStatus, "paid"),
          eq(marketplacePaymentAttempts.stripeMode, mode), gt(marketplaceRides.id, cursor),
          sql`not exists (select 1 from marketplace_completion_confirmations c where c.resource_type = 'ride' and c.resource_id = ${marketplaceRides.id} and c.state not in ('confirmed', 'released'))`))
        .orderBy(asc(marketplaceRides.id)).limit(controls.maxPerRun);
      if (controls.dryRun) {
        logger.info({ code: "financial_recovery_dry_run", wouldSettle: rides.length, rideIds: rides.map(r => r.id) }, "Dry run: no settlement attempted");
        cursor = rides.at(-1)?.id ?? "";
        return;
      }
      const { settleRideDriver } = await import("./ride-driver-settlement");
      const result = await runRecoveryBatch(
        rides,
        ride => settleRideDriver(ride.id, ride.customerId),
        (ride, err) => logger.warn({ rideId: ride.id, errorCode: safeErrorCode(err), code: "ride_recovery_record_held" }, "Ride obligation held"),
      );
      if (result.failed) logger.warn({ ...result, code: "ride_recovery_needs_review" }, "Some ride obligations remain held");
      cursor = rides.at(-1)?.id ?? "";
    } catch {
      // Do not log addresses, payment details, credentials or raw provider errors.
      logger.error({ code: "financial_recovery_failed" }, "Financial recovery needs operator review");
    } finally { running = false; }
  };
  return startDrainingInterval(reconcile, 60_000, () => {
    logger.error({ code: "financial_recovery_failed" }, "Financial recovery requires review");
  });
}
