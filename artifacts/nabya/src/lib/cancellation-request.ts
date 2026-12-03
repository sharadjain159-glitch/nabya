const FINISHED_STATUSES = new Set(['delivered', 'completed', 'trip completed', 'cancelled', 'rejected']);

/**
 * A paid order or ride that has not finished can ask for cancellation. The
 * request becomes an admin-reviewed support case; nothing is refunded here.
 */
export function canRequestCancellation(item: { status: string; paymentStatus?: string | null }): boolean {
  return item.paymentStatus === 'paid' && !FINISHED_STATUSES.has(item.status.trim().toLowerCase());
}
