import React, { useCallback, useEffect, useState } from 'react';
import { customFetch } from '@workspace/api-client-react';

type QueueItem = {
  id: string;
  resourceType: 'order' | 'ride';
  resourceId: string;
  serviceType: string;
  state: 'disputed' | 'needs_review' | string;
  dueAt: string;
  disputeReason: string | null;
  supportCaseId: string | null;
};

function errorText(error: unknown) {
  return error instanceof Error ? error.message : 'Request failed.';
}

/** Admin queue for completed jobs the customer disputed or never confirmed. Payouts stay held until resolved here. */
export function AdminCompletions() {
  const [items, setItems] = useState<QueueItem[] | null>(null);
  const [note, setNote] = useState('');
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      const result = await customFetch<{ completions: QueueItem[] }>('/api/admin/completions');
      setItems(result.completions);
    } catch (error) {
      setMessage(`Unable to load the completion queue. ${errorText(error)}`);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const run = async (action: () => Promise<unknown>, done: string) => {
    if (!note.trim()) {
      setMessage('Add a note first: it is stored with the decision.');
      return;
    }
    setBusy(true);
    setMessage(null);
    try {
      await action();
      setMessage(done);
      setSelected(new Set());
      await load();
    } catch (error) {
      setMessage(errorText(error));
    } finally {
      setBusy(false);
    }
  };

  const post = (path: string, body: unknown) =>
    customFetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

  const scan = async () => {
    setBusy(true);
    try {
      const result = await customFetch<{ escalated: number }>('/api/admin/completions/scan', { method: 'POST' });
      setMessage(`${result.escalated} overdue job(s) moved to review.`);
      await load();
    } catch (error) {
      setMessage(errorText(error));
    } finally {
      setBusy(false);
    }
  };

  const needsReview = (items ?? []).filter((item) => item.state === 'needs_review');

  return (
    <section className="mt-8 rounded-2xl border border-border bg-card p-6" aria-label="Completion review queue">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-xl font-bold font-display">Completion review</h2>
          <p className="text-sm text-muted-foreground">
            Jobs the customer disputed or never confirmed. Payouts stay on hold until you resolve them.
          </p>
        </div>
        <div className="flex gap-2">
          <button type="button" className="rounded-lg border border-border px-3 py-2 text-sm font-bold" onClick={() => void load()} disabled={busy}>Refresh</button>
          <button type="button" className="rounded-lg border border-border px-3 py-2 text-sm font-bold" onClick={() => void scan()} disabled={busy}>Scan for overdue</button>
        </div>
      </div>
      <label className="mt-4 block text-sm font-bold" htmlFor="completion-note">Decision note (required)</label>
      <input
        id="completion-note"
        className="mt-1 w-full rounded-lg border border-border bg-background px-3 py-2 text-sm"
        maxLength={500}
        value={note}
        onChange={(event) => setNote(event.target.value)}
      />
      {message && <p role="status" className="mt-3 text-sm font-medium">{message}</p>}
      {items === null ? (
        <p className="mt-4 text-sm text-muted-foreground">Loading…</p>
      ) : items.length === 0 ? (
        <p className="mt-4 text-sm text-muted-foreground">Nothing waiting for review.</p>
      ) : (
        <>
          {needsReview.length > 0 && (
            <button
              type="button"
              className="mt-4 rounded-lg bg-primary px-4 py-2 text-sm font-bold text-primary-foreground disabled:opacity-50"
              disabled={busy || selected.size === 0}
              onClick={() =>
                void run(
                  () => post('/api/admin/completions/release', { ids: [...selected], note: note.trim() }),
                  `Released ${selected.size} selected job(s) with no complaint.`,
                )
              }
            >
              Release selected ({selected.size})
            </button>
          )}
          <ul className="mt-4 divide-y divide-border">
            {items.map((item) => (
              <li key={item.id} className="flex flex-wrap items-start gap-3 py-3">
                {item.state === 'needs_review' && (
                  <input
                    type="checkbox"
                    aria-label={`Select ${item.resourceId}`}
                    checked={selected.has(item.id)}
                    onChange={(event) => {
                      const next = new Set(selected);
                      if (event.target.checked) next.add(item.id); else next.delete(item.id);
                      setSelected(next);
                    }}
                  />
                )}
                <div className="min-w-0 flex-1 text-sm">
                  <div className="font-bold">
                    {item.serviceType} {item.resourceType} · {item.resourceId}{' '}
                    <span className="ml-2 rounded-full bg-muted px-2 py-0.5 text-xs uppercase">
                      {item.state === 'disputed' ? 'Disputed' : 'Customer did not confirm'}
                    </span>
                  </div>
                  <div className="text-muted-foreground">Due {new Date(item.dueAt).toLocaleString()}</div>
                  {item.disputeReason && <div>Customer says: {item.disputeReason}</div>}
                  {item.supportCaseId && <div className="text-xs text-muted-foreground">Support case {item.supportCaseId}</div>}
                </div>
                <div className="flex gap-2">
                  <button
                    type="button"
                    className="rounded-lg border border-border px-3 py-1.5 text-xs font-bold disabled:opacity-50"
                    disabled={busy}
                    onClick={() => void run(() => post(`/api/admin/completions/${encodeURIComponent(item.id)}/resolve`, { decision: 'release', note: note.trim() }), 'Payout released.')}
                  >
                    Release payout
                  </button>
                  <button
                    type="button"
                    className="rounded-lg border border-border px-3 py-1.5 text-xs font-bold disabled:opacity-50"
                    disabled={busy}
                    onClick={() => void run(() => post(`/api/admin/completions/${encodeURIComponent(item.id)}/resolve`, { decision: 'closed_refunded', note: note.trim() }), 'Closed as refunded.')}
                  >
                    Close as refunded
                  </button>
                </div>
              </li>
            ))}
          </ul>
          <p className="mt-3 text-xs text-muted-foreground">
            "Close as refunded" only works after the payment has been fully refunded through the refund tool.
          </p>
        </>
      )}
    </section>
  );
}
