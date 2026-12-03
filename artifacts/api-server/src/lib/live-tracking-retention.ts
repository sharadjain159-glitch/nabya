import { and, isNotNull, isNull, lt } from "drizzle-orm";
import { db, marketplaceCurrentLiveTracking } from "@workspace/db";

export async function clearExpiredLiveTrackingPositions(now = new Date()) {
  return db
    .update(marketplaceCurrentLiveTracking)
    .set({
      latitude: null,
      longitude: null,
      accuracyMeters: null,
      expiresAt: null,
      stoppedAt: now,
      updatedAt: now,
    })
    .where(
      and(
        lt(marketplaceCurrentLiveTracking.expiresAt, now),
        isNull(marketplaceCurrentLiveTracking.stoppedAt),
        isNotNull(marketplaceCurrentLiveTracking.latitude),
      ),
    )
    .returning({ id: marketplaceCurrentLiveTracking.id });
}

export function startLiveTrackingRetentionWorker() {
  const timer = setInterval(() => {
    void clearExpiredLiveTrackingPositions().catch((error) => {
      console.error("Unable to clear expired marketplace tracking positions", error);
    });
  }, 30_000);
  timer.unref();
  return timer;
}