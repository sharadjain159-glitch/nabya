import React, { useMemo, useState } from 'react';
import {
  createOperationsDraft,
  deriveOperations,
  type OperationsSnapshot,
} from '@/lib/operations';

type Kind = 'customer-support' | 'provider-reminder' | 'courier-reminder' | 'marketing';
type DataState = 'loading' | 'error' | 'available';

const kinds: Array<{ value: Kind; label: string }> = [
  { value: 'customer-support', label: 'Customer support reply' },
  { value: 'provider-reminder', label: 'Provider reminder' },
  { value: 'courier-reminder', label: 'Courier reminder' },
  { value: 'marketing', label: 'Marketing note' },
];

function metric(value: number | undefined, state: DataState) {
  if (state === 'loading') return 'Loading';
  if (state === 'error') return 'Unavailable (error)';
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? String(value) : 'Unknown';
}

export function AdminOperations({
  snapshot,
  onRefresh,
  refreshing,
}: {
  snapshot: OperationsSnapshot;
  onRefresh: () => void;
  refreshing: boolean;
}) {
  const derived = useMemo(() => deriveOperations(snapshot), [snapshot]);
  const [kind, setKind] = useState<Kind>('customer-support');
  const [draft, setDraft] = useState('');

  const cards: Array<{ label: string; value: string }> = [
    { label: 'Active requests', value: metric(snapshot.activeRequests, snapshot.summaryState) },
    { label: 'Completed transactions', value: metric(snapshot.completedTransactions, snapshot.summaryState) },
    { label: 'Pending providers', value: metric(snapshot.pendingProviders, snapshot.providerState) },
    { label: 'Pending couriers', value: metric(snapshot.pendingCouriers, snapshot.courierState) },
    { label: 'Open support', value: metric(snapshot.openSupport, snapshot.supportState) },
    { label: 'Refund exceptions', value: metric(snapshot.refundExceptions, snapshot.summaryState) },
  ];

  const states: Array<[string, DataState]> = [
    ['Summary', snapshot.summaryState],
    ['Providers', snapshot.providerState],
    ['Couriers', snapshot.courierState],
    ['Support', snapshot.supportState],
  ];
  const stateLabel = (s: DataState) => (s === 'available' ? 'Data available' : s === 'loading' ? 'Loading' : 'Error / unknown');

  return (
    <section className="mb-8 rounded-3xl border border-border bg-card p-6" aria-labelledby="admin-ops-heading">


      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>

          <h2 id="admin-ops-heading" className="mt-1 font-display text-2xl font-bold">Operations queue</h2>
          <p className="mt-2 text-sm text-muted-foreground">
            Health below describes admin data availability, not production uptime. Missing values are shown as loading, error or unknown, never zero.
          </p>
        </div>
        <button type="button" onClick={onRefresh} disabled={refreshing} aria-busy={refreshing}
          className="rounded-xl border border-border px-3 py-2 text-sm font-semibold hover:bg-muted disabled:opacity-50">
          {refreshing ? 'Refreshing…' : 'Refresh admin data'}
        </button>
      </div>
      <p role="status" className="mt-3 text-xs text-muted-foreground">
        {refreshing
          ? 'Refreshing existing admin queries…'
          : snapshot.observedAt
            ? `Oldest successful data observation ${new Date(snapshot.observedAt).toLocaleString('en-AU')}`
            : 'Last observation time unknown'}
      </p>

      <ul className="mt-4 flex flex-wrap gap-2" aria-label="Admin data availability">
        {states.map(([name, s]) => (
          <li key={name} className="rounded-full bg-muted px-3 py-1 text-xs font-bold">{name}: {stateLabel(s)}</li>
        ))}
      </ul>

      <dl className="mt-4 grid grid-cols-2 gap-3 md:grid-cols-3">
        {cards.map((c) => (
          <div key={c.label} className="rounded-2xl border border-border bg-background p-3">
            <dt className="text-xs font-bold uppercase tracking-wider text-muted-foreground">{c.label}</dt>
            <dd className="mt-1 text-lg font-black">{c.value}</dd>
          </div>
        ))}
      </dl>

      <h3 className="mt-6 font-bold">Exception queue</h3>
      {derived.items.filter(item => item.id !== 'release-review').length === 0 ? (
        <p className="mt-2 text-sm text-muted-foreground">No aggregate exceptions derived from the data currently available. This is not confirmation that nothing needs attention.</p>
      ) : (
        <ol className="mt-2 space-y-2">
          {derived.items.filter(item => item.id !== 'release-review').map((item) => (
            <li key={item.id} className="rounded-2xl border border-border bg-background p-4">
              <p className="font-semibold">
                <span className={`mr-2 rounded-full px-2 py-0.5 text-xs font-black ${item.priority === 'P1' ? 'bg-destructive/15 text-destructive' : 'bg-amber-100 text-amber-900'}`}>{item.priority}</span>
                {item.title}
              </p>
              <p className="mt-1 text-sm">{item.recommendation}</p>
              <p className="mt-1 text-xs text-muted-foreground">Basis: {item.basis}</p>
            </li>
          ))}
        </ol>
      )}
      {derived.insights.length > 0 && (
        <ul className="mt-3 list-disc space-y-1 pl-5 text-sm text-muted-foreground">
          {derived.insights.map((i) => <li key={i}>{i}</li>)}
        </ul>
      )}

      <details className="mt-6 rounded-xl border border-border p-4"><summary className="cursor-pointer text-sm font-semibold">Draft templates</summary><div className="mt-4">
        <h3 className="font-bold">Template draft assistant</h3>
        <p className="mt-1 text-sm text-muted-foreground">
          Template-based only; no external AI service is used. Drafts are local and unsaved, and are lost on navigation or reload. Nothing is sent, exported or stored. Do not paste personal information. A human must review any text before use elsewhere.
        </p>
        <div className="mt-3 flex flex-wrap items-end gap-3">
          <label className="text-sm font-semibold">Draft type
            <select value={kind} onChange={(e) => setKind(e.target.value as Kind)}
              className="mt-1 block rounded-xl border border-border bg-card px-3 py-2 font-normal">
              {kinds.map((k) => <option key={k.value} value={k.value}>{k.label}</option>)}
            </select>
          </label>
          <button type="button" onClick={() => setDraft(createOperationsDraft(kind))}
            className="rounded-xl bg-primary px-4 py-2 text-sm font-bold text-primary-foreground">
            {draft ? 'Regenerate from template' : 'Generate template'}
          </button>
          <button type="button" onClick={() => setDraft('')} disabled={!draft}
            className="rounded-xl border border-border px-4 py-2 text-sm font-semibold disabled:opacity-50">
            Reset draft
          </button>
        </div>
        <label className="mt-3 block text-sm font-semibold">Editable draft (unsaved)
          <textarea value={draft} onChange={(e) => setDraft(e.target.value)} rows={7}
            className="mt-1 block w-full rounded-xl border border-border bg-card px-3 py-2 font-normal" />
        </label>
      </div></details>

    </section>
  );
}
