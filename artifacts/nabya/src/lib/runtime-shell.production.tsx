import type { ReactNode } from 'react';

export function RuntimeProvider({ children }: { children: ReactNode }) {
  return children;
}

export function RuntimeRouter({ routes }: { routes: ReactNode }) {
  return routes;
}

export function RuntimeOverlay() {
  return null;
}