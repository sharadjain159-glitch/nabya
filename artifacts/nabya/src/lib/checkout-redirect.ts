import { customFetch } from '@workspace/api-client-react';

type CheckoutResource = 'order' | 'ride';

export async function redirectToCheckout(
  resourceType: CheckoutResource,
  resourceId: string,
  checkoutWindow: Window | null = window.open('about:blank', '_blank'),
): Promise<string | null> {
  // Callers creating a draft asynchronously can open this during the click and pass it in.
  const idempotencyKey = `nabya-checkout-${resourceType}-${resourceId}`.slice(0, 255);
  try {
    const result = await customFetch<{ checkoutUrl?: string }>('/api/stripe/checkout', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ resourceType, resourceId, idempotencyKey }),
      responseType: 'json',
    });
    if (!result?.checkoutUrl) {
      throw new Error('Checkout could not be started: the backend did not return a Checkout URL.');
    }
    if (checkoutWindow && !checkoutWindow.closed) {
      checkoutWindow.location.replace(result.checkoutUrl);
      checkoutWindow.opener = null;
      return null;
    }
    return result.checkoutUrl;
  } catch (error) {
    checkoutWindow?.close();
    throw error;
  }
}
/** Call synchronously from the final submit event, before creating the draft. */
export function openCheckoutWindow(): Window | null {
  try { return window.open('about:blank', '_blank'); }
  catch { return null; }
}

/** Browsers that block popups can still continue Checkout in the current tab. */
export async function checkoutWithSameTabFallback(
  resourceType: CheckoutResource, resourceId: string, checkoutWindow: Window | null,
): Promise<void> {
  const fallback = await redirectToCheckout(resourceType, resourceId, checkoutWindow);
  if (fallback) window.location.assign(fallback);
}
