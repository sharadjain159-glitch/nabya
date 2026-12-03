import { useCallback, useEffect, useMemo, useState } from 'react';
import { customFetch } from '@workspace/api-client-react';
import { AlertTriangle, MessageSquareWarning, ShieldAlert, Star } from 'lucide-react';
import { SUPPORT_HOURS_LABEL } from '@/lib/support-operations';

const services = ['food', 'rides', 'pharmacy', 'grocery', 'parcel', 'laundry', 'trades', 'shopping'] as const;
const categories = [
  ['service_quality', 'Service quality'],
  ['missing_incorrect_item', 'Missing or incorrect item'],
  ['late_delivery_service', 'Late delivery or service'],
  ['refund_cancellation_dispute', 'Refund or cancellation dispute'],
  ['provider_driver_conduct', 'Provider or driver conduct'],
  ['safety_concern', 'Safety concern'],
  ['payment_issue', 'Payment issue'],
  ['fraud_suspicious_activity', 'Fraud or suspicious activity'],
  ['other', 'Other'],
] as const;
const statuses = ['open', 'under_review', 'waiting_for_customer', 'waiting_for_provider', 'resolved', 'closed'] as const;

type TransactionOption = {
  id: string;
  transactionType: 'order' | 'ride';
  serviceType: string;
  label: string;
  status: string;
  paymentStatus: string;
  reviewSubjectType: 'provider' | 'driver';
};

type OwnReview = {
  id: string;
  transactionId: string;
  rating: number;
  reviewText: string | null;
  hidden: boolean;
};

type SupportCase = {
  id: string;
  serviceType: string;
  transactionId: string | null;
  category: string;
  severity: string;
  status: string;
  summary?: string;
  emergencyGuidance?: string | null;
  createdAt: string;
};

type RatingSummary = {
  averageRating: number | null;
  reviewCount: number;
  recentReviews: Array<{ id: string; rating: number; reviewText: string | null; createdAt: string }>;
  premiumQualityPolicy: {
    ratingThreshold: number;
    minimumCompletedReviews: number | null;
    enforced: boolean;
  };
};

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : 'Please try again.';
}

export function CustomerExperiencePanel({ transactions, preselect }: {
  transactions: TransactionOption[];
  /** Set by the order list's "Request cancellation" action; a new nonce re-applies it. */
  preselect?: { id: string; nonce: number };
}) {
  const [selectedId, setSelectedId] = useState(transactions[0]?.id ?? '');
  const [rating, setRating] = useState(5);
  const [reviewText, setReviewText] = useState('');
  const [category, setCategory] = useState<(typeof categories)[number][0]>('service_quality');
  const [severity, setSeverity] = useState<'routine' | 'serious' | 'emergency'>('routine');
  const [summary, setSummary] = useState('');
  const [refundOnly, setRefundOnly] = useState(false);
  const [reviews, setReviews] = useState<OwnReview[]>([]);
  const [cases, setCases] = useState<SupportCase[]>([]);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!preselect) return;
    setSelectedId(preselect.id);
    setCategory('refund_cancellation_dispute');
    setSummary('');
    document.getElementById('customer-support-panel')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }, [preselect?.id, preselect?.nonce]);
  const selected = transactions.find((item) => item.id === selectedId) ?? transactions[0];
  const cancellationIntake = Boolean(preselect && selected?.id === preselect.id && category === 'refund_cancellation_dispute');
  const completed = selected && ['completed', 'delivered', 'trip completed'].includes(selected.status.toLowerCase());
  const paid = selected && ['paid', 'partially_refunded', 'refunded', 'disputed'].includes(selected.paymentStatus.toLowerCase());
  const existingReview = selected && reviews.some((review) => review.transactionId === selected.id);
  const canCloseAfterRefund = Boolean(selected && paid && category === 'refund_cancellation_dispute' && severity === 'routine');
  useEffect(() => { setRefundOnly(false); }, [selectedId, category, severity, preselect?.nonce]);

  const refresh = useCallback(async () => {
    const [nextReviews, nextCases] = await Promise.all([
      customFetch<OwnReview[]>('/api/reviews/mine'),
      customFetch<SupportCase[]>('/api/cases/mine'),
    ]);
    setReviews(nextReviews);
    setCases(nextCases);
  }, []);

  useEffect(() => {
    void refresh().catch((error) => setNotice(`Unable to load reviews and cases. ${errorMessage(error)}`));
  }, [refresh]);
  useEffect(() => {
    if (!transactions.some((item) => item.id === selectedId)) {
      setSelectedId(transactions[0]?.id ?? '');
    }
  }, [selectedId, transactions]);

  const submitReview = async () => {
    if (!selected) return;
    setBusy(true);
    setNotice(null);
    try {
      await customFetch('/api/reviews', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          transactionType: selected.transactionType,
          transactionId: selected.id,
          subjectType: selected.reviewSubjectType,
          rating,
          reviewText: reviewText.trim() || undefined,
        }),
      });
      setReviewText('');
      setNotice('Your review has been saved.');
      await refresh();
    } catch (error) {
      setNotice(errorMessage(error));
    } finally {
      setBusy(false);
    }
  };

  const submitCase = async () => {
    if (!selected || summary.trim().length < 10) return;
    setBusy(true);
    setNotice(null);
    try {
      await customFetch('/api/cases', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          serviceType: selected.serviceType,
          transactionType: selected.transactionType,
          transactionId: selected.id,
          category,
          severity,
          summary: cancellationIntake ? `Cancellation request: ${summary.trim()}` : summary.trim(),
          refundOnly: canCloseAfterRefund && refundOnly,
          emergencyGuidanceAcknowledged: severity === 'emergency',
        }),
      });
      setSummary('');
      setRefundOnly(false);
      setNotice('Your case has been sent to NABYA support.');
      await refresh();
    } catch (error) {
      setNotice(errorMessage(error));
    } finally {
      setBusy(false);
    }
  };

  if (transactions.length === 0) return null;
  return (
    <section id="customer-support-panel" className="mt-10 rounded-3xl border border-border bg-card p-6 shadow-sm" aria-label="Ratings and support">
      <div className="flex items-start gap-3">
        <MessageSquareWarning className="mt-1 h-6 w-6 text-primary" />
        <div>
          <h2 className="font-display text-2xl font-black">Rate your experience or get help</h2>
          <p className="text-sm text-muted-foreground">Reviews require a completed paid transaction. Support cases can be opened from any transaction you own.</p>
          <p className="mt-2 text-sm text-muted-foreground">NABYA support review hours: {SUPPORT_HOURS_LABEL}. You can submit a case at any time.</p>
        </div>
      </div>
      <label className="mt-6 block text-sm font-bold">
        Transaction
        <select className="mt-2 w-full rounded-xl border border-border bg-background p-3" value={selected?.id ?? ''} onChange={(event) => setSelectedId(event.target.value)}>
          {transactions.map((item) => <option key={`${item.transactionType}:${item.id}`} value={item.id}>{item.label}</option>)}
        </select>
      </label>
      <div className="mt-6 grid gap-6 lg:grid-cols-2">
        <div className="rounded-2xl border border-border p-5">
          <h3 className="flex items-center gap-2 font-display text-lg font-black"><Star className="h-5 w-5 text-amber-500" /> Rate your experience</h3>
          {!completed || !paid ? (
            <p className="mt-3 text-sm text-muted-foreground">Available after this transaction is completed and payment is confirmed.</p>
          ) : existingReview ? (
            <p className="mt-3 text-sm font-bold text-primary">You have already reviewed this transaction.</p>
          ) : (
            <>
              <div className="mt-4 flex gap-2" aria-label="Star rating">
                {[1, 2, 3, 4, 5].map((value) => (
                  <button key={value} type="button" aria-label={`${value} star${value === 1 ? '' : 's'}`} onClick={() => setRating(value)} className="p-1">
                    <Star className={`h-7 w-7 ${value <= rating ? 'fill-amber-400 text-amber-500' : 'text-muted-foreground'}`} />
                  </button>
                ))}
              </div>
              <textarea className="mt-3 min-h-24 w-full rounded-xl border border-border bg-background p-3" placeholder="Optional written review" value={reviewText} onChange={(event) => setReviewText(event.target.value)} maxLength={2000} />
              <button type="button" className="mt-3 rounded-xl bg-primary px-4 py-2 font-bold text-primary-foreground disabled:opacity-50" disabled={busy} onClick={() => void submitReview()}>Submit review</button>
            </>
          )}
        </div>
        <div className="rounded-2xl border border-border p-5">
          <h3 className="flex items-center gap-2 font-display text-lg font-black"><ShieldAlert className="h-5 w-5 text-primary" /> Get help / Report an issue</h3>
          <select aria-label="Complaint category" className="mt-4 w-full rounded-xl border border-border bg-background p-3" value={category} onChange={(event) => setCategory(event.target.value as typeof category)}>
            {categories.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </select>
          <select aria-label="Incident severity" className="mt-3 w-full rounded-xl border border-border bg-background p-3" value={severity} onChange={(event) => setSeverity(event.target.value as typeof severity)}>
            <option value="routine">Routine</option>
            <option value="serious">Serious</option>
            <option value="emergency">Emergency</option>
          </select>
          {severity === 'emergency' && (
            <div role="alert" className="mt-3 rounded-xl border border-red-300 bg-red-50 p-3 text-sm font-bold text-red-800">
              Call 000 first for police, ambulance or fire. NABYA support does not replace emergency services.
            </div>
          )}
          <textarea className="mt-3 min-h-24 w-full rounded-xl border border-border bg-background p-3" aria-label={cancellationIntake ? "Reason for cancellation" : "Support case details"} placeholder={cancellationIntake ? "Explain why you want to cancel (at least 10 characters)" : "Tell us what happened"} value={summary} onChange={(event) => setSummary(event.target.value)} maxLength={4000} />
          {canCloseAfterRefund && <label className="mt-3 flex items-start gap-2 text-sm">
            <input type="checkbox" className="mt-1" checked={refundOnly} onChange={event => setRefundOnly(event.target.checked)} />
            <span>This case only requests a refund. Close it when the full refund and payment reconciliation are verified.</span>
          </label>}
          <button type="button" className="mt-3 rounded-xl border border-primary px-4 py-2 font-bold text-primary disabled:opacity-50" disabled={busy || summary.trim().length < 10} onClick={() => void submitCase()}>Submit support case</button>
        </div>
      </div>
      {notice && <p role="status" className="mt-4 rounded-xl bg-muted p-3 text-sm font-bold">{notice}</p>}
      {cases.length > 0 && (
        <div className="mt-6">
          <h3 className="font-bold">Your support cases</h3>
          <div className="mt-2 grid gap-2 md:grid-cols-2">
            {cases.map((item) => (
              <div key={item.id} className="rounded-xl bg-muted p-3 text-sm">
                <div className="flex justify-between gap-2"><span className="font-bold">{item.id}</span><span className="capitalize">{item.status.replaceAll('_', ' ')}</span></div>
                <p className="mt-1 capitalize">{item.severity} · {item.category.replaceAll('_', ' ')}</p>
                {item.emergencyGuidance && <p className="mt-2 font-bold text-red-700">{item.emergencyGuidance}</p>}
              </div>
            ))}
          </div>
        </div>
      )}
    </section>
  );
}

export function OperationsQualityPanel({ subjectType, subjectId, serviceType }: { subjectType: 'provider' | 'driver'; subjectId: string; serviceType: string }) {
  const [quality, setQuality] = useState<RatingSummary | null>(null);
  const [cases, setCases] = useState<SupportCase[]>([]);
  const [notice, setNotice] = useState<string | null>(null);
  useEffect(() => {
    void Promise.all([
      customFetch<RatingSummary>(`/api/ratings/${subjectType}/${encodeURIComponent(subjectId)}/${encodeURIComponent(serviceType)}`),
      customFetch<SupportCase[]>('/api/operations/cases'),
    ]).then(([nextQuality, nextCases]) => {
      setQuality(nextQuality);
      setCases(nextCases);
    }).catch((error) => setNotice(errorMessage(error)));
  }, [serviceType, subjectId, subjectType]);
  return (
    <section className="mt-8 rounded-3xl border border-border bg-card p-6 shadow-sm" aria-label="Quality and support history">
      <h2 className="font-display text-2xl font-black">Quality & support</h2>
      <div className="mt-4 grid gap-4 md:grid-cols-3">
        <div className="rounded-xl bg-muted p-4"><div className="text-2xl font-black">{quality?.averageRating?.toFixed(2) ?? '—'}</div><div className="text-sm text-muted-foreground">Eligible public rating</div></div>
        <div className="rounded-xl bg-muted p-4"><div className="text-2xl font-black">{quality?.reviewCount ?? 0}</div><div className="text-sm text-muted-foreground">Completed reviews</div></div>
        <div className="rounded-xl bg-muted p-4"><div className="text-2xl font-black">{cases.length}</div><div className="text-sm text-muted-foreground">Authorized case references</div></div>
      </div>
      {subjectType === 'driver' && quality?.premiumQualityPolicy && (
        <p className="mt-3 text-xs text-muted-foreground">Premium quality review begins after {quality.premiumQualityPolicy.minimumCompletedReviews ?? 'a configured number of'} eligible reviews; the rating threshold is {quality.premiumQualityPolicy.ratingThreshold.toFixed(1)}. New drivers are not penalized before sufficient history.</p>
      )}
      {quality?.recentReviews.length ? (
        <div className="mt-5 space-y-2">
          <h3 className="font-bold">Recent public reviews</h3>
          {quality.recentReviews.map((review) => <div key={review.id} className="rounded-xl border border-border p-3 text-sm"><span className="font-bold">{review.rating}/5</span>{review.reviewText && <p className="mt-1">{review.reviewText}</p>}</div>)}
        </div>
      ) : <p className="mt-4 text-sm text-muted-foreground">No eligible public reviews yet.</p>}
      {cases.length > 0 && <div className="mt-5"><h3 className="font-bold">Cases concerning your fulfilled work</h3>{cases.map((item) => <div key={item.id} className="mt-2 rounded-xl bg-muted p-3 text-sm"><span className="font-bold">{item.id}</span> · <span className="capitalize">{item.severity} · {item.status.replaceAll('_', ' ')}</span></div>)}</div>}
      {notice && <p role="alert" className="mt-4 text-sm text-destructive">{notice}</p>}
    </section>
  );
}

type AdminReview = OwnReview & { customerId: string; moderationHistory: unknown[]; reports: unknown[] };
type FraudSignal = { id: string; signalType: string; subjectType: string; subjectId: string; severity: string; status: string; privateDetails: string };
type Restriction = { id: string; subjectType: string; subjectId: string; serviceType: string; reason: string; liftedAt: string | null };

export function AdminTrustPanel() {
  const [reviews, setReviews] = useState<AdminReview[]>([]);
  const [cases, setCases] = useState<SupportCase[]>([]);
  const [signals, setSignals] = useState<FraudSignal[]>([]);
  const [restrictions, setRestrictions] = useState<Restriction[]>([]);
  const [subjectType, setSubjectType] = useState<'provider' | 'driver'>('provider');
  const [subjectId, setSubjectId] = useState('');
  const [serviceType, setServiceType] = useState<(typeof services)[number]>('food');
  const [reason, setReason] = useState('');
  const [notice, setNotice] = useState<string | null>(null);
  const refresh = useCallback(async () => {
    const [nextReviews, nextCases, nextSignals, nextRestrictions] = await Promise.all([
      customFetch<AdminReview[]>('/api/admin/reviews'),
      customFetch<SupportCase[]>('/api/admin/cases'),
      customFetch<FraudSignal[]>('/api/admin/fraud-signals'),
      customFetch<Restriction[]>('/api/admin/restrictions'),
    ]);
    setReviews(nextReviews);
    setCases(nextCases);
    setSignals(nextSignals);
    setRestrictions(nextRestrictions);
  }, []);
  useEffect(() => { void refresh().catch((error) => setNotice(errorMessage(error))); }, [refresh]);
  const update = async (path: string, method: 'POST' | 'PATCH', body: unknown) => {
    setNotice(null);
    try {
      await customFetch(path, { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      await refresh();
    } catch (error) {
      setNotice(errorMessage(error));
    }
  };
  const openCases = useMemo(() => cases.filter((item) => !['resolved', 'closed'].includes(item.status)), [cases]);
  return (
    <section className="mb-10 rounded-3xl border border-border bg-card p-6 shadow-sm" aria-label="Trust and safety administration">
      <div className="flex items-start gap-3"><AlertTriangle className="mt-1 h-6 w-6 text-amber-600" /><div><h2 className="font-display text-2xl font-black">Ratings, cases & risk controls</h2><p className="text-sm text-muted-foreground">Signals are advisory. Restrictions require an explicit admin decision and remain service-specific.</p></div></div>
      <div className="mt-5 grid gap-4 md:grid-cols-4">
        <div className="rounded-xl bg-muted p-4"><strong className="text-2xl">{reviews.length}</strong><p className="text-sm">Reviews</p></div>
        <div className="rounded-xl bg-muted p-4"><strong className="text-2xl">{openCases.length}</strong><p className="text-sm">Open cases</p></div>
        <div className="rounded-xl bg-muted p-4"><strong className="text-2xl">{signals.filter((item) => item.status === 'open').length}</strong><p className="text-sm">Open advisory signals</p></div>
        <div className="rounded-xl bg-muted p-4"><strong className="text-2xl">{restrictions.filter((item) => !item.liftedAt).length}</strong><p className="text-sm">Active restrictions</p></div>
      </div>
      <div className="mt-6 grid gap-6 lg:grid-cols-2">
        <div><h3 className="font-bold">Review moderation</h3>{reviews.slice(0, 8).map((review) => <div key={review.id} className="mt-2 rounded-xl border border-border p-3 text-sm"><div className="flex justify-between"><span className="font-bold">{review.rating}/5 · {review.id}</span><button className="font-bold text-primary" type="button" onClick={() => void update(`/api/admin/reviews/${review.id}/moderation`, 'PATCH', { hidden: !review.hidden, note: review.hidden ? 'Restored after admin review.' : 'Hidden pending moderation review.' })}>{review.hidden ? 'Unhide' : 'Hide'}</button></div><p className="mt-1">{review.reviewText || 'No written review'}</p><p className="mt-1 text-xs text-muted-foreground">{review.moderationHistory.length} moderation events · {review.reports.length} reports</p></div>)}</div>
        <div><h3 className="font-bold">Complaints & incidents</h3>{cases.slice(0, 8).map((item) => <div key={item.id} className={`mt-2 rounded-xl border p-3 text-sm ${item.severity === 'emergency' ? 'border-red-400 bg-red-50' : item.severity === 'serious' ? 'border-amber-400 bg-amber-50' : 'border-border'}`}><div className="flex justify-between gap-2"><span className="font-bold">{item.id}</span><span className="capitalize">{item.severity}</span></div><select aria-label={`Status for ${item.id}`} className="mt-2 w-full rounded-lg border border-border bg-background p-2" value={item.status} onChange={(event) => void update(`/api/admin/cases/${item.id}`, 'PATCH', { status: event.target.value, customerVisibleNote: `Case status updated to ${event.target.value.replaceAll('_', ' ')}.` })}>{statuses.map((status) => <option key={status} value={status}>{status.replaceAll('_', ' ')}</option>)}</select></div>)}</div>
      </div>
      <div className="mt-6"><h3 className="font-bold">Advisory fraud signals</h3>{signals.slice(0, 8).map((signal) => <div key={signal.id} className="mt-2 rounded-xl bg-muted p-3 text-sm"><div className="flex justify-between gap-2"><span className="font-bold">{signal.signalType.replaceAll('_', ' ')}</span><span className="capitalize">{signal.status}</span></div><p className="mt-1">{signal.privateDetails}</p>{signal.status === 'open' && <button type="button" className="mt-2 font-bold text-primary" onClick={() => void update(`/api/admin/fraud-signals/${signal.id}`, 'PATCH', { status: 'reviewed', decisionNote: 'Reviewed by admin; no automatic account action.' })}>Mark reviewed</button>}</div>)}</div>
      <form className="mt-6 rounded-2xl border border-border p-4" onSubmit={(event) => { event.preventDefault(); void update('/api/admin/restrictions', 'POST', { subjectType, subjectId, serviceType, reason }).then(() => { setSubjectId(''); setReason(''); }); }}>
        <h3 className="font-bold">Apply service-scoped restriction</h3>
        <div className="mt-3 grid gap-3 md:grid-cols-4">
          <select className="rounded-xl border border-border bg-background p-3" value={subjectType} onChange={(event) => setSubjectType(event.target.value as typeof subjectType)}><option value="provider">Provider</option><option value="driver">Driver</option></select>
          <input className="rounded-xl border border-border bg-background p-3" placeholder="Subject ID" value={subjectId} onChange={(event) => setSubjectId(event.target.value)} required />
          <select className="rounded-xl border border-border bg-background p-3" value={serviceType} onChange={(event) => setServiceType(event.target.value as typeof serviceType)}>{services.map((service) => <option key={service} value={service}>{service}</option>)}</select>
          <input className="rounded-xl border border-border bg-background p-3" placeholder="Required reason" value={reason} onChange={(event) => setReason(event.target.value)} required minLength={5} />
        </div>
        <button type="submit" className="mt-3 rounded-xl bg-primary px-4 py-2 font-bold text-primary-foreground">Apply restriction</button>
      </form>
      {restrictions.filter((item) => !item.liftedAt).map((restriction) => <div key={restriction.id} className="mt-2 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border p-3 text-sm"><span><strong>{restriction.subjectType} {restriction.subjectId}</strong> · {restriction.serviceType} · {restriction.reason}</span><button type="button" className="font-bold text-primary" onClick={() => void update(`/api/admin/restrictions/${restriction.id}/lift`, 'PATCH', { reason: 'Restriction lifted after admin review.' })}>Lift</button></div>)}
      {notice && <p role="alert" className="mt-4 text-sm text-destructive">{notice}</p>}
    </section>
  );
}
