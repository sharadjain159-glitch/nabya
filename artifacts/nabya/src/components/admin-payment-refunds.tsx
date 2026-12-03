import { useEffect, useRef, useState } from 'react';
import {
  getListAdminOrderPaymentsQueryKey,
  useReconcileAdminOrderPayment,
  useRefundAdminOrderPayment,
  type AdminOrderPayment,
  customFetch,
} from '@workspace/api-client-react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useToast } from '@/hooks/use-toast';

function money(cents: number, currency: string) {
  return new Intl.NumberFormat('en-AU', {
    style: 'currency',
    currency: currency.toUpperCase(),
  }).format(cents / 100);
}

function amountFromDollars(value: string) {
  if (!/^\d+(?:\.\d{1,2})?$/.test(value)) return null;
  const [dollars, fraction = ''] = value.split('.');
  const cents = Number(dollars) * 100 + Number(fraction.padEnd(2, '0'));
  return Number.isSafeInteger(cents) && cents > 0 ? cents : null;
}

export function AdminPaymentRefunds() {
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const [search, setSearch] = useState('');
  const [resourceId, setResourceId] = useState('');
  const [offset, setOffset] = useState(0);
  const limit = 25;
  const { data: payments = [], isLoading, isError, refetch } = useQuery({
    queryKey: [...getListAdminOrderPaymentsQueryKey(), {resourceId, offset, limit}],
    queryFn: ({signal}) => customFetch<AdminOrderPayment[]>(`/api/admin/payments/orders?${new URLSearchParams({limit:String(limit),offset:String(offset), ...(resourceId ? {resourceId} : {})})}`, {signal,responseType:'json'}),
    refetchOnMount:'always', refetchInterval:30_000,
  });
  const reviewFlags = useQuery({
    queryKey: ['/api/admin/payments/review-flags'],
    queryFn: ({signal}) => customFetch<{flags:Array<{id:string;resourceId:string;resourceType:string;paymentId:string;reason:string;paymentStatus:string|null;stripeMode:string|null;amountCents:number|null;currency:string|null}>}>('/api/admin/payments/review-flags',{signal,responseType:'json'}),
    refetchInterval:30_000,
  });
  const refund = useRefundAdminOrderPayment();
  const reconcile = useReconcileAdminOrderPayment();
  const [rideActionPending, setRideActionPending] = useState(false);
  const [selected, setSelected] = useState<AdminOrderPayment | null>(null);
  const [refundKind, setRefundKind] = useState<'full' | 'partial'>('full');
  const [dollars, setDollars] = useState('');
  const [reason, setReason] = useState('');
  const [requestKey, setRequestKey] = useState(() => crypto.randomUUID());
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const refundReasonRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    if (selected) refundReasonRef.current?.focus();
  }, [selected]);

  const refreshPayments = async () => {
    setNotice('Refreshing payment records…');
    const result = await refetch();
    if (result.isError) {
      setNotice('');
      setError('Payment records could not be refreshed.');
    } else {
      setError('');
      setNotice('Payment records refreshed.');
    }
  };

  const openRefund = (payment: AdminOrderPayment) => {
    setSelected(payment);
    setRefundKind('full');
    setDollars('');
    setReason('');
    setRequestKey(crypto.randomUUID());
    setError('');
    setNotice('');
  };

  const checkStripe = async (payment: AdminOrderPayment) => {
    setError('');
    setNotice('');
    try {
      setRideActionPending(payment.resourceType === 'ride');
      const result = payment.resourceType === 'ride'
        ? await customFetch<Awaited<ReturnType<typeof reconcile.mutateAsync>>>(`/api/admin/payments/rides/${encodeURIComponent(payment.orderId)}/reconcile`, {
            method: 'POST', responseType: 'json',
          })
        : await reconcile.mutateAsync({ orderId: payment.orderId });
      await queryClient.invalidateQueries({ queryKey: getListAdminOrderPaymentsQueryKey() });
      setNotice(`Stripe check complete for ${payment.orderId}: ${result.status.replaceAll('_', ' ')}; ${money(result.refundedCents, payment.currency)} refunded.`);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Stripe and NABYA records could not be reconciled.');
      await queryClient.invalidateQueries({ queryKey: getListAdminOrderPaymentsQueryKey() });
    } finally {
      setRideActionPending(false);
    }
  };

  const submitRefund = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!selected || refund.isPending || rideActionPending || selected.financialActionsAllowed === false) return;
    const amount = refundKind === 'full' ? selected.remainingCents : amountFromDollars(dollars);
    if (!amount || amount > selected.remainingCents) {
      setError('Enter a positive amount no greater than the remaining paid balance.');
      return;
    }
    if (!reason.trim()) {
      setError('A reason is required for the Admin record.');
      return;
    }
    if (!window.confirm(`Request a ${refundKind} ${selected.stripeMode ?? 'TEST'} Stripe refund of ${money(amount, selected.currency)} for ${selected.resourceType ?? 'order'} ${selected.orderId}? This may reverse provider and courier/driver funds.`)) return;
    setError('');
    setNotice('');
    try {
      const request = {
        orderId: selected.orderId,
        data: {
          amountCents: amount,
          reason: reason.trim(),
          idempotencyKey: requestKey,
        },
      };
      setRideActionPending(selected.resourceType === 'ride');
      const result = selected.resourceType === 'ride'
        ? await customFetch<Awaited<ReturnType<typeof refund.mutateAsync>>>(`/api/admin/payments/rides/${encodeURIComponent(selected.orderId)}/refund`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(request.data), responseType: 'json',
          })
        : await refund.mutateAsync(request);
      await queryClient.invalidateQueries({ queryKey: getListAdminOrderPaymentsQueryKey() });
      if (result.status === 'succeeded') {
        setSelected(null);
        setNotice(`Stripe refund ${result.stripeRefundId ?? result.refundId} recorded. Review the transfer status below.`);
        toast({ title: 'Refund recorded', description: 'The payment record has been refreshed.' });
      } else {
        setError(`Stripe refund is ${result.status.replaceAll('_', ' ')}. Keep this request open and reconcile before making another request.`);
      }
    } catch (cause) {
      // Keep the same idempotency key and form input for a safe retry.
      setError(cause instanceof Error ? cause.message : 'The refund outcome is uncertain. Check the payment record before retrying.');
      await queryClient.invalidateQueries({ queryKey: getListAdminOrderPaymentsQueryKey() });
    } finally {
      setRideActionPending(false);
    }
  };

  return (
    <section className="mb-8 rounded-3xl border border-border bg-card p-6" aria-labelledby="admin-refunds-heading">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <p className="text-xs font-black uppercase tracking-wider text-primary">Admin-only · Stored payment mode · {payments.some((payment) => payment.stripeMode === 'live' && payment.financialActionsAllowed) ? 'LIVE actions separately authorized' : 'LIVE actions locked'}</p>
          <h2 id="admin-refunds-heading" className="mt-1 font-display text-2xl font-bold">Order and ride payments and refunds</h2>
          <p className="mt-2 text-sm text-muted-foreground">Review full or partial refunds and provider/courier/driver settlement before taking action. Search an exact order or ride reference, or page through payment records. LIVE actions require separate validation and authorization.</p>
        </div>
        <button type="button" onClick={() => void refreshPayments()} className="rounded-xl border border-border px-3 py-2 text-sm font-semibold hover:bg-muted">Refresh</button>
      </div>
      <form className="mt-4 flex flex-wrap items-end gap-2" onSubmit={event => {event.preventDefault(); setResourceId(search.trim()); setOffset(0); setSelected(null);}}>
        <label className="min-w-0 flex-1 text-sm font-semibold">Order or ride reference
          <input value={search} onChange={event => setSearch(event.target.value)} maxLength={120} placeholder="Exact reference" className="mt-1 block w-full rounded-xl border border-border bg-background px-3 py-2" />
        </label>
        <button type="submit" className="rounded-xl border border-border px-4 py-2 font-semibold">Search</button>
        <button type="button" onClick={() => {setSearch('');setResourceId('');setOffset(0);setSelected(null);}} className="rounded-xl border border-border px-4 py-2 font-semibold">Clear</button>
      </form>
      <div className="mt-5 border-t border-border pt-4">
        <h3 className="font-bold">Payment review</h3>
        <p className="mt-1 text-sm text-muted-foreground">Paid rejections require an admin decision. A review flag does not issue a refund.</p>
        <button type="button" className="mt-2 rounded-xl border border-border px-3 py-2 text-sm font-semibold" onClick={async () => {
          try {await customFetch('/api/admin/payments/review-flags/scan',{method:'POST',responseType:'json'});await reviewFlags.refetch();}
          catch(cause) {setError(cause instanceof Error ? cause.message : 'Payment review scan failed.');}
        }}>Scan for missed payment reviews</button>
        {reviewFlags.isError && <p role="alert" className="mt-2 text-sm text-destructive">Payment reviews could not be loaded.</p>}
        {reviewFlags.data?.flags.length === 0 && <p className="mt-2 text-sm text-muted-foreground">No open payment reviews.</p>}
        {reviewFlags.data?.flags.map(flag => <article key={flag.id} className="mt-3 border-t border-border pt-3 text-sm">
          <p className="font-semibold">{flag.reason === 'provider_rejected_paid_order' ? 'Provider rejected a paid order' : flag.reason.replaceAll('_',' ')}</p>
          <p className="break-all">{flag.resourceType} {flag.resourceId} · Payment {flag.paymentId}</p>
          <p>{flag.paymentStatus ?? 'Payment state unavailable'} · {flag.stripeMode ?? 'Unclassified mode'}{flag.amountCents != null && flag.currency ? ` · ${money(flag.amountCents,flag.currency)}` : ''}</p>
          <button type="button" className="mt-2 rounded-xl border border-border px-3 py-2 font-semibold" onClick={() => {setSearch(flag.resourceId);setResourceId(flag.resourceId);setOffset(0);setSelected(null);}}>Review transaction and refund</button>
        </article>)}
      </div>
      {notice && <p role="status" className="mt-4 rounded-xl bg-emerald-50 p-3 text-sm text-emerald-900">{notice}</p>}
      {error && !selected && <p role="alert" className="mt-4 rounded-xl bg-amber-50 p-3 text-sm text-amber-900">{error}</p>}
      {isLoading && <p className="mt-5 text-sm text-muted-foreground">Loading payment records…</p>}
      {isError && <p role="alert" className="mt-5 text-sm text-destructive">Payment records could not be loaded. Try refreshing.</p>}
      {!isLoading && !isError && payments.length === 0 && <p className="mt-5 text-sm text-muted-foreground">No payment-linked orders yet.</p>}
      <div className="mt-5 max-h-[36rem] space-y-3 overflow-y-auto">
        {payments.map((payment) => {
          const needsReview = payment.refunds.some((item) => item.status === 'reconciliation_required' || item.status === 'processing') ||
            ['pending', 'reconciliation_required'].includes(payment.courierTransferStatus ?? '');
          const canRefund = Boolean(payment.paymentIntentId) &&
            ['paid', 'partially_refunded'].includes(payment.paymentStatus) &&
            payment.remainingCents > 0 && !needsReview && payment.financialActionsAllowed !== false;
          return (
            <article key={payment.orderId} className="rounded-2xl border border-border bg-background p-4">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="min-w-0">
                  <p className="font-semibold">{payment.providerName} · {payment.kind}</p>
                   <p className="mt-1 break-all text-xs text-muted-foreground">{payment.resourceType ?? 'Order'} {payment.orderId} · {payment.stripeMode ?? 'Unverified mode'}</p>
                  <p className="break-all text-xs text-muted-foreground">Payment {payment.paymentId} · Stripe {payment.paymentIntentId ?? 'not assigned'}</p>
                </div>
                <span className="rounded-full bg-muted px-3 py-1 text-xs font-bold">{payment.paymentStatus.replaceAll('_', ' ')}</span>
              </div>
              <p className="mt-3 text-sm">
                Paid amount {money(payment.amountCents, payment.currency)} · refunded {money(payment.refundedCents, payment.currency)} · remaining {money(payment.remainingCents, payment.currency)}
              </p>
              <p className="mt-1 text-xs text-muted-foreground">Order: {payment.orderStatus} · Courier transfer: {payment.courierTransferStatus ?? 'none'}{payment.courierTransferReversalId ? ` · reversal ${payment.courierTransferReversalId}` : ''}</p>
              {needsReview && <p role="alert" className="mt-2 text-sm font-semibold text-amber-700">Settlement needs review. Do not issue another refund until Stripe and NABYA records agree.</p>}
              {payment.refunds.length > 0 && (
                <ul className="mt-3 space-y-1 border-t border-border pt-3 text-xs text-muted-foreground">
                  {payment.refunds.map((item) => (
                    <li key={item.id}>
                      {item.kind} refund · {money(item.amountCents, payment.currency)} · {item.status.replaceAll('_', ' ')} · {item.stripeRefundId ?? 'Stripe reference pending'} · {item.reason} · {new Date(item.createdAt).toLocaleString('en-AU')}
                    </li>
                  ))}
                </ul>
              )}
              <div className="mt-3 flex flex-wrap gap-2">
                <button type="button" disabled={!canRefund || refund.isPending || rideActionPending} onClick={() => openRefund(payment)}
                  className="rounded-xl bg-primary px-4 py-2 text-sm font-bold text-primary-foreground disabled:cursor-not-allowed disabled:opacity-50">
                  Review refund
                </button>
                <button type="button" disabled={!payment.paymentIntentId || reconcile.isPending || rideActionPending || payment.financialActionsAllowed === false} onClick={() => void checkStripe(payment)}
                  className="rounded-xl border border-border px-4 py-2 text-sm font-semibold disabled:opacity-50">
                  {reconcile.isPending || rideActionPending ? 'Checking Stripe…' : 'Reconcile from Stripe'}
                </button>
              </div>
            </article>
          );
        })}
      </div>
      <nav aria-label="Payment pages" className="mt-4 flex flex-wrap items-center gap-3">
        <button type="button" disabled={offset === 0 || isLoading} onClick={() => {setOffset(Math.max(0,offset-limit));setSelected(null);}} className="rounded-xl border border-border px-3 py-2 font-semibold disabled:opacity-50">Previous</button>
        <span className="text-sm">Page {Math.floor(offset/limit)+1}</span>
        <button type="button" disabled={payments.length < limit || isLoading || isError} onClick={() => {setOffset(offset+limit);setSelected(null);}} className="rounded-xl border border-border px-3 py-2 font-semibold disabled:opacity-50">Next</button>
      </nav>
      {selected && (
        <form onSubmit={(event) => void submitRefund(event)} className="mt-5 space-y-3 rounded-2xl border border-primary/30 bg-background p-4">
          <div className="flex items-center justify-between gap-3">
            <h3 className="font-bold">Refund {selected.resourceType ?? 'order'} {selected.orderId}</h3>
            <button type="button" onClick={() => setSelected(null)} className="text-sm underline">Close</button>
          </div>
          <p className="text-sm">Remaining paid balance: {money(selected.remainingCents, selected.currency)}. This request uses the stored Stripe {selected.stripeMode ?? 'unverified'} mode.</p>
          <fieldset className="flex gap-4 text-sm">
            <legend className="font-semibold">Refund amount</legend>
            <label className="flex items-center gap-2"><input type="radio" checked={refundKind === 'full'} onChange={() => setRefundKind('full')} /> Full remaining balance</label>
            <label className="flex items-center gap-2"><input type="radio" checked={refundKind === 'partial'} onChange={() => setRefundKind('partial')} /> Partial</label>
          </fieldset>
          {refundKind === 'partial' && <label className="block text-sm font-semibold">Amount (A$)
            <input inputMode="decimal" value={dollars} onChange={(event) => setDollars(event.target.value)} placeholder="0.00" required
              className="mt-1 block w-full max-w-xs rounded-xl border border-border bg-card px-3 py-2 font-normal" />
          </label>}
          <label className="block text-sm font-semibold">Reason for refund
            <textarea ref={refundReasonRef} value={reason} onChange={(event) => setReason(event.target.value)} maxLength={200} required
              className="mt-1 block w-full rounded-xl border border-border bg-card px-3 py-2 font-normal" />
          </label>
          {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
          <button disabled={refund.isPending} type="submit"
            className="rounded-xl bg-primary px-4 py-2 text-sm font-bold text-primary-foreground disabled:opacity-50">
            {refund.isPending ? 'Requesting refund…' : 'Confirm Stripe refund'}
          </button>
        </form>
      )}
    </section>
  );
}