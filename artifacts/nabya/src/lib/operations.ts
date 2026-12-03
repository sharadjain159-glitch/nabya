/** Pure local recommendations: no actions, network, persistence or customer data. */
export type DataState = 'loading' | 'error' | 'available';
export type DraftKind = 'customer-support' | 'provider-reminder' | 'courier-reminder' | 'marketing';
export interface OperationsSnapshot {
  activeRequests?: number;
  completedTransactions?: number;
  pendingProviders?: number;
  pendingCouriers?: number;
  openSupport?: number;
  refundExceptions?: number;
  summaryState: DataState;
  providerState: DataState;
  courierState: DataState;
  supportState: DataState;
  observedAt?: number;
}
export interface OperationsItem {
  id: string;
  priority: 'P1' | 'P2';
  title: string;
  recommendation: string;
  basis: string;
}

const count = (value: number | undefined) =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;

export function deriveOperations(snapshot: OperationsSnapshot) {
  const items: OperationsItem[] = [];
  const add = (id: string, priority: 'P1' | 'P2', title: string, recommendation: string, basis: string) =>
    items.push({ id, priority, title, recommendation, basis });
  const states = [
    ['summary', snapshot.summaryState],
    ['providers', snapshot.providerState],
    ['couriers', snapshot.courierState],
    ['support', snapshot.supportState],
  ] as const;
  for (const [key, state] of states) {
    if (state !== 'available') add(`data-${key}`, state === 'error' ? 'P1' : 'P2',
      `${key}: ${state === 'error' ? 'data request failed' : 'not yet available'}`,
      'Use manual refresh once. If failure persists, request a scoped diagnostic; do not assume the service is healthy or the queue is empty.',
      'Existing admin query state; not a production uptime probe.');
  }
  const metrics = [
    ['support', snapshot.supportState, snapshot.openSupport, 'Open applicant support cases', 'Review the existing support inbox and prepare a draft; verify case facts before any separately authorized reply.'],
    ['providers', snapshot.providerState, snapshot.pendingProviders, 'Providers awaiting review', 'Check the existing provider review queue; draft a reminder without changing approval or compliance requirements.'],
    ['couriers', snapshot.courierState, snapshot.pendingCouriers, 'Couriers/drivers awaiting review', 'Check the separate driver/courier review queue; do not treat provider approval as courier eligibility.'],
    ['requests', snapshot.summaryState, snapshot.activeRequests, 'Active requests', 'Inspect existing order queues for exceptions. Active does not mean overdue; do not automatically reassign, cancel or settle.'],
  ] as const;
  for (const [key, state, value, title, recommendation] of metrics) {
    const valid = count(value);
    if (state === 'available' && valid !== undefined && valid > 0)
      add(`queue-${key}`, 'P2', `${title}: ${valid}`, recommendation,
        'Aggregate from existing admin data; may include TEST/demo and historical activity. No SLA breach inferred.');
    if (state === 'available' && valid === undefined)
      add(`unknown-${key}`, 'P2', `${title}: unknown`, 'Review missing aggregate data; do not interpret missing values as zero.', 'Expected count unavailable.');
  }
  const refunds = count(snapshot.refundExceptions);
  if (snapshot.summaryState === 'available' && refunds !== undefined && refunds > 0)
    add('refund-observation', 'P1', `Recorded refund reconciliation exceptions: ${refunds}`,
      'Owner/qualified operator review only. No refund, reversal, transfer or retry can be initiated here.',
      'Existing aggregate only; not a new Stripe lookup or financial approval.');
  add('release-review', 'P1', 'Release and financial authorization pending',
    'Use existing release evidence and Hasnaat review. Keep NO-GO, LIVE locks and courier holds; this panel cannot verify deployed locks or authorize checkout.',
    'Standing governance restriction, not a freshly executed security audit.');
  items.sort((a, b) => a.priority.localeCompare(b.priority) || a.id.localeCompare(b.id));
  return {
    items,
    insights: [
      'Growth recommendation: validate real laundry coverage and listing availability before promoting availability in any Australian service area.',
      'Conversion evidence is not loaded here. Do not infer LIVE sales or conversion rates from TEST/demo transaction totals.',
      'Cost recommendation: reuse these existing admin queries; refresh on demand. No background AI, new monitoring loop or external content service.',
      'Reliability scope: data-request status only. Latency, server errors, uptime and overdue fulfillment require separately scoped evidence.',
    ],
  };
}

const drafts: Record<DraftKind, string> = {
  'customer-support': 'DRAFT — human review required\n\nHello,\nThank you for contacting NABYA. We are reviewing your request. Please use the existing support channel and avoid sending passwords, payment-card details or identity documents in this message.\n\n[Reviewer: verify the issue, recipient and current order facts. Add an accurate next step; do not promise a refund, availability or resolution date.]\n\nNABYA Support',
  'provider-reminder': 'DRAFT — provider onboarding only\n\nHello,\nPlease review your NABYA provider application for any outstanding information shown in your account. Service area, listings and required compliance evidence must be reviewed before operational access.\n\n[Reviewer: confirm the specific missing requirement and approved secure submission channel. Do not request sensitive documents by email or imply approval.]\n\nNABYA Support',
  'courier-reminder': 'DRAFT — courier/driver onboarding only\n\nHello,\nPlease review the outstanding requirements in your NABYA courier/driver application for your selected services. Identity, eligibility, compliance and account readiness remain subject to review.\n\n[Reviewer: verify the exact requirements. Provider approval does not grant courier or ride-driver access. Do not imply activation.]\n\nNABYA Support',
  marketing: 'DRAFT — not for publication\n\nNABYA connects customers with independent providers across Australia, subject to verified local service coverage.\n\n[Reviewer: replace this note only after verified provider coverage, launch authorization and approved availability wording. No claim that bookings are open. Confirm privacy/consent and advertising requirements before distribution.]\n\nInterested providers can use the existing NABYA application pathway. Participation and service availability remain subject to approval.',
};
export function createOperationsDraft(kind: DraftKind): string {
  return drafts[kind] ?? 'Draft unavailable. Choose a supported draft type.';
}
