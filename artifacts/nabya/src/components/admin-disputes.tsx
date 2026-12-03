import { useState, type FormEvent } from 'react';
import { useUser } from '@clerk/react';
import { useQuery } from '@tanstack/react-query';
import { customFetch, type AdminPaymentDispute as Dispute, type AdminPaymentDisputeDetail as Detail } from '@workspace/api-client-react';
import { disputeResponseWindow, SUPPORT_HOURS_LABEL } from '@/lib/support-operations';

const PAGE_SIZE = 25;
const button = 'rounded-lg border border-border px-3 py-2 text-sm font-semibold disabled:opacity-50';
function utc(value: string | null) {
  if (!value || !Number.isFinite(Date.parse(value))) return 'Not supplied';
  return new Date(value).toISOString().replace('T', ' ').replace(/\.\d{3}Z$/, ' UTC');
}
function money(amount: number, currency: string) {
  if (!Number.isSafeInteger(amount) || amount < 0) return 'Amount requires review';
  try { return new Intl.NumberFormat('en-AU', { style: 'currency', currency: currency.toUpperCase() }).format(amount / 100); }
  catch { return `${currency.toUpperCase()} ${(amount / 100).toFixed(2)}`; }
}

export function AdminDisputes({ activeMode }: { activeMode?: string }) {
  const { user } = useUser();
  const [draft, setDraft] = useState('');
  const [resourceId, setResourceId] = useState('');
  const [offset, setOffset] = useState(0);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const list = useQuery({
    queryKey: ['/api/admin/payments/disputes', user?.id, activeMode, resourceId, offset],
    enabled: Boolean(user?.id), retry: false,
    queryFn: ({ signal }) => customFetch<Dispute[]>(`/api/admin/payments/disputes?limit=${PAGE_SIZE}&offset=${offset}${resourceId ? `&resourceId=${encodeURIComponent(resourceId)}` : ''}`, { signal }),
  });
  const detail = useQuery({
    queryKey: ['/api/admin/payments/disputes/detail', user?.id, activeMode, selectedId],
    enabled: Boolean(user?.id && selectedId), retry: false, staleTime: 0,
    queryFn: ({ signal }) => customFetch<Detail>(`/api/admin/payments/disputes/${encodeURIComponent(selectedId!)}`, { signal }),
  });
  const search = (event: FormEvent) => {
    event.preventDefault();
    if (resourceId === draft.trim() && offset === 0) void list.refetch();
    setResourceId(draft.trim()); setOffset(0); setSelectedId(null);
  };
  const mode = list.data?.[0]?.stripeMode ?? activeMode;
  const modeLabel = mode === 'test' ? 'TEST' : mode === 'live' ? 'LIVE' : 'Unavailable';
  const checked = detail.data;
  const responseWindow = checked?.verification === 'verified' ? disputeResponseWindow(checked.dueAt, checked.needsResponse) : null;
  const dashboard = checked?.stripeMode === 'test' ? 'https://dashboard.stripe.com/test/disputes'
    : checked?.stripeMode === 'live' ? 'https://dashboard.stripe.com/disputes' : null;
  return <section className="mb-8 rounded-2xl border border-border bg-card p-4 sm:p-6" aria-labelledby="payment-disputes-heading">
    <div className="flex flex-wrap items-start justify-between gap-3">
      <div className="min-w-0">
        <h2 id="payment-disputes-heading" className="text-xl font-bold">Payment disputes</h2>
        <p className="mt-1 text-sm text-muted-foreground">{modeLabel} mode · recorded payment disputes. Unclassified payments are excluded.</p>
      </div>
      <button type="button" className={button} disabled={list.isFetching} onClick={() => void list.refetch()}>{list.isFetching ? 'Refreshing…' : 'Refresh dispute queue'}</button>
    </div>
    <p className="mt-3 max-w-3xl text-sm text-muted-foreground">Check Stripe for the current status and response deadline. Responses are handled in Stripe Dashboard; confirm the matching account and payment mode before acting.</p>
    <p className="mt-2 max-w-3xl text-sm text-muted-foreground">Support review hours: {SUPPORT_HOURS_LABEL}. Review upcoming deadlines before closing; Stripe deadlines can fall outside these hours.</p>
    <form onSubmit={search} className="mt-4 flex flex-wrap items-end gap-2">
      <div className="min-w-0 flex-1 basis-56">
        <label htmlFor="dispute-resource-search" className="block text-sm font-semibold">Exact order or ride reference</label>
        <input id="dispute-resource-search" className="mt-1 w-full rounded-lg border border-border bg-background px-3 py-2" maxLength={120} value={draft} onChange={event => setDraft(event.target.value)} placeholder="NBY-… or RIDE-…" />
      </div>
      <button type="submit" className={button}>Search disputes</button>
      {resourceId && <button type="button" className={button} onClick={() => { setDraft(''); setResourceId(''); setOffset(0); setSelectedId(null); }}>Clear dispute search</button>}
    </form>
    {list.isPending && <p role="status" className="mt-4 text-sm">Loading recorded disputes…</p>}
    {list.isError && <p role="alert" className="mt-4 text-sm text-destructive">{list.error instanceof Error ? list.error.message : 'The dispute queue is unavailable. Retry with Refresh dispute queue.'}</p>}
    {list.data && !list.isError && <>
      {list.data.length === 0 ? <p className="mt-4 text-sm text-muted-foreground">No recorded disputes match this search in the active mode.</p> : <ul className="mt-4 divide-y divide-border">
        {list.data.map(row => <li key={row.id} data-testid={`payment-dispute-${row.id}`} className="flex flex-wrap items-start justify-between gap-3 py-4">
          <div className="min-w-0 flex-1 basis-60">
            <h3 className="break-all font-semibold">{row.resourceId}</h3>
            <p className="mt-1 text-sm">{money(row.amountCents, row.currency)} disputed · {row.stripeMode.toUpperCase()} · {row.resourceType}</p>
            <p className="mt-1 text-sm text-muted-foreground">Recorded status: {row.status.replaceAll('_', ' ')} · {row.reason.replaceAll('_', ' ')}</p>
            <p className="mt-1 break-all text-xs text-muted-foreground">Stripe reference: {row.stripeDisputeId ?? 'Not recorded; payment-link review required'}</p>
          </div>
          <button type="button" className={button} disabled={!row.stripeDisputeId || (detail.isFetching && selectedId === row.id)} aria-label={`Check Stripe dispute ${row.id}`}
            onClick={() => { if (selectedId === row.id) void detail.refetch(); else setSelectedId(row.id); }}>Check Stripe status</button>
        </li>)}
      </ul>}
      <div className="mt-3 flex flex-wrap items-center justify-between gap-3 text-sm">
        <p>{list.data.length ? `Showing ${offset + 1}–${offset + list.data.length}` : 'No matching records'}</p>
        <div className="flex gap-2">
          <button type="button" className={button} disabled={offset === 0 || list.isFetching} onClick={() => { setOffset(value => Math.max(0, value - PAGE_SIZE)); setSelectedId(null); }}>Previous disputes</button>
          <button type="button" className={button} disabled={list.data.length < PAGE_SIZE || list.isFetching || offset + PAGE_SIZE > 1000000} onClick={() => { setOffset(value => value + PAGE_SIZE); setSelectedId(null); }}>Next disputes</button>
        </div>
      </div>
    </>}
    {selectedId && <div className="mt-5 border-t border-border pt-4" aria-live="polite">
      <h3 className="font-semibold">Stripe dispute check</h3>
      {detail.isFetching && <p role="status" className="mt-2 text-sm">Checking current Stripe status and deadline…</p>}
      {detail.isError && <p role="alert" className="mt-2 text-sm text-destructive">{detail.error instanceof Error ? detail.error.message : 'Stripe details are unavailable. Check Stripe Dashboard.'}</p>}
      {checked && !detail.isError && !detail.isFetching && <>
        <p className="mt-2 break-all text-sm">{checked.resourceId} · {checked.verification === 'verified' ? 'Verified with Stripe' : 'Local record; Stripe link unavailable'}</p>
        <dl className="mt-3 grid gap-3 text-sm sm:grid-cols-2">
          <div><dt className="text-muted-foreground">Current Stripe status</dt><dd className="mt-1 font-medium">{checked.stripeStatus?.replaceAll('_', ' ') ?? 'Unavailable'}</dd></div>
          <div><dt className="text-muted-foreground">Response deadline</dt><dd className="mt-1 font-medium">{utc(checked.dueAt)}</dd></div>
          {responseWindow?.internalDueAt && <div><dt className="text-muted-foreground">Internal evidence cutoff · 48 calendar hours earlier</dt><dd className="mt-1 font-medium">{utc(responseWindow.internalDueAt)}</dd></div>}
          <div><dt className="text-muted-foreground">Evidence present in Stripe</dt><dd className="mt-1">{checked.hasEvidence === null ? 'Unknown' : checked.hasEvidence ? 'Yes' : 'No'}</dd></div>
          <div><dt className="text-muted-foreground">Last verified</dt><dd className="mt-1">{utc(checked.checkedAt)}</dd></div>
        </dl>
        {checked.needsResponse && <p className={`mt-3 text-sm font-semibold ${checked.overdue ? 'text-destructive' : ''}`}>{checked.overdue ? 'Response overdue — review in Stripe Dashboard.' : 'Response required — review the deadline in Stripe Dashboard.'}</p>}
        {responseWindow?.state === 'urgent' && <p role="alert" className="mt-2 text-sm font-semibold text-destructive">Internal evidence cutoff reached. Prioritize this response before Stripe’s deadline.</p>}
        {dashboard && <a className="mt-3 inline-block text-sm font-semibold underline underline-offset-4" href={dashboard} target="_blank" rel="noopener noreferrer">Open Stripe {checked.stripeMode.toUpperCase()} disputes</a>}
      </>}
    </div>}
  </section>;
}
