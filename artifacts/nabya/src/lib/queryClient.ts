import { QueryClient } from '@tanstack/react-query';

export type MarketplaceQueryScope = 'customer' | 'provider' | 'courier' | 'worker-compliance' | 'admin';

/**
 * Adds the authenticated Clerk identity and marketplace scope to a generated
 * API query key. The generated key remains the prefix so existing broad
 * invalidations continue to refresh all variants of that endpoint.
 */
export function getUserScopedQueryKey(
  queryKey: readonly unknown[],
  userId: string | null | undefined,
  scope: MarketplaceQueryScope,
) {
  return [...queryKey, 'user', userId ?? 'signed-out', 'scope', scope] as const;
}

export const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      retry: 1,
      refetchOnWindowFocus: false,
    },
  },
});
