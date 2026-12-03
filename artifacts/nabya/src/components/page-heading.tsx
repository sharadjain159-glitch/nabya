import React, { type ReactNode } from 'react';

export function PageHeading({ title, description, action }: { title: string; description?: string; action?: ReactNode }) {
  return <header className="page-heading">
    <div><h1>{title}</h1>{description && <p>{description}</p>}</div>
    {action && <div className="page-heading-action">{action}</div>}
  </header>;
}

export function PageLoading({ label = 'Loading…' }: { label?: string }) {
  return <div className="product-surface container mx-auto max-w-6xl px-4 py-8" role="status" aria-label={label}>
    <p className="mb-6 text-sm text-muted-foreground">{label}</p>
    <div aria-hidden="true" className="grid gap-6 sm:grid-cols-2 lg:grid-cols-3">{[0,1,2].map(item => <div key={item} className="space-y-4"><div className="aspect-[16/10] rounded-xl bg-muted" /><div className="h-4 w-2/3 rounded bg-muted" /><div className="h-3 w-1/2 rounded bg-muted" /></div>)}</div>
  </div>;
}
