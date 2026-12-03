/** Statuses an admin can set per service (`/admin/service-readiness`). */
const BOOKABLE_STATUSES = new Set(["ready", "live"]);

export function serviceAcceptsBookings(status: string): boolean {
  return BOOKABLE_STATUSES.has(status);
}

/**
 * Production requires reviewed statuses. Missing status remains Draft.
 * Local TEST/development rehearsals can opt in without activating any service.
 */
export function serviceReadinessEnforced(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.NODE_ENV === "production" || env.NABYA_SERVICE_READINESS_ENFORCED === "true";
}
