import { escalateOverdueCompletions } from "./completion-confirmation";
import { logger } from "./logger";

const SCAN_INTERVAL_MS = 10 * 60_000;

/**
 * Moves overdue, unconfirmed jobs to admin review. It only changes rows in the
 * completion table: no money moves and nothing is auto-paid, so it does not
 * depend on the financial recovery worker or the LIVE lock.
 */
export function startCompletionScanWorker() {
  if (process.env.NABYA_COMPLETION_SCAN_DISABLED === "true") return () => {};
  let running = false;
  const scan = async () => {
    if (running) return;
    running = true;
    try {
      const escalated = await escalateOverdueCompletions();
      if (escalated > 0) logger.info({ escalated, code: "completions_escalated" }, "Overdue completions moved to admin review");
    } catch (error) {
      logger.error({ err: error, code: "completion_scan_failed" }, "Completion timeout scan failed");
    } finally {
      running = false;
    }
  };
  void scan();
  const timer = setInterval(() => void scan(), SCAN_INTERVAL_MS);
  timer.unref();
  return () => clearInterval(timer);
}
