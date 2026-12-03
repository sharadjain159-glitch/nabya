// Provisional operating schedule; independent of each provider's service hours.
export const SUPPORT_HOURS_LABEL = 'Monday–Friday, 9 am–5 pm, Australia/Sydney time';

type ResponseWindow = {
  internalDueAt: string | null;
  state: 'not_required' | 'unknown' | 'scheduled' | 'urgent' | 'overdue';
};

/** Planning aid for a verified Stripe deadline, never a response or an extension. */
export function disputeResponseWindow(deadline: string | null, needsResponse: boolean | null, now = Date.now()): ResponseWindow {
  if (needsResponse === false) return { internalDueAt: null, state: 'not_required' };
  const due = deadline ? Date.parse(deadline) : NaN;
  if (needsResponse !== true || !Number.isFinite(due) || !Number.isFinite(now)) return { internalDueAt: null, state: 'unknown' };
  const cutoff = due - 48 * 60 * 60 * 1000;
  return {
    internalDueAt: new Date(cutoff).toISOString(),
    state: now >= due ? 'overdue' : now >= cutoff ? 'urgent' : 'scheduled',
  };
}
