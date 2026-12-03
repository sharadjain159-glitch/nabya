import React from 'react';
import { Store } from 'lucide-react';

type CatalogEmptyStateProps = {
  title: string;
  description: string;
};

export function CatalogEmptyState({ title, description }: CatalogEmptyStateProps) {
  return (
    <div
      role="status"
      className="empty-state col-span-full flex flex-col items-center justify-center rounded-3xl border border-dashed border-border bg-card px-6 py-16 text-center"
    >
      <div className="mb-4 flex h-14 w-14 items-center justify-center rounded-2xl bg-muted text-muted-foreground">
        <Store className="h-7 w-7" />
      </div>
      <h2 className="font-display text-xl font-bold">{title}</h2>
      <p className="mt-2 max-w-xl font-medium text-muted-foreground">{description}</p>
    </div>
  );
}