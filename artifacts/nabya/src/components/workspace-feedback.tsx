import React, { useEffect, useState } from 'react';
import { Link } from 'wouter';

export function WorkspaceFailure({ title, error, retry, label = 'Retry', busy = false }: { title: string; error?: unknown; retry: () => void; label?: string; busy?: boolean }) {
  return <div role="alert" className="my-5 rounded-xl border border-destructive/30 bg-card p-5">
    <h2 className="font-semibold">{title}</h2>
    <p className="mt-2 break-words text-sm text-muted-foreground">{error instanceof Error ? error.message : 'Please retry. Your other account tools remain available.'}</p>
    <button type="button" disabled={busy} onClick={retry} className="mt-4 min-h-11 rounded-lg border border-border px-4 py-2 font-semibold hover:bg-muted disabled:opacity-50">{busy ? 'Retrying…' : label}</button>
    <Link href="/account" className="ml-4 inline-block py-3 text-sm font-semibold text-primary underline underline-offset-4">Account setup</Link>
  </div>;
}

export function useWorkspaceSection(ids: string[], initial: string) {
  const read = () => { const hash = typeof window !== 'undefined' ? window.location.hash.slice(1) : ''; return ids.includes(hash) ? hash : initial; };
  const [active, setActive] = useState(read);
  const identity = ids.join(',');
  useEffect(() => { const change = () => setActive(read()); window.addEventListener('hashchange', change); return () => window.removeEventListener('hashchange', change); }, [identity, initial]);
  const select = (id: string) => { if (!ids.includes(id)) return; setActive(id); window.location.hash = id; };
  return [active, select] as const;
}

export function WorkspaceLinks({ sections, active, onSelect }: { sections: Array<{ id: string; label: string }>; active?: string; onSelect?: (id: string) => void }) {
  return <nav aria-label="Workspace sections" className="workspace-navigation">
    {sections.map(section => onSelect ? <button key={section.id} type="button" aria-current={active === section.id ? 'page' : undefined} aria-controls={section.id} onClick={() => onSelect(section.id)}>{section.label}</button> : <a key={section.id} href={`#${section.id}`}>{section.label}</a>)}
    <Link href="/account" className="workspace-account-link">Account setup</Link>
  </nav>;
}
