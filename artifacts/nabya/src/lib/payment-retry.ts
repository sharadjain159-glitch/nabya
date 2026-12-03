/** True while an order or ride is an unpaid draft that the customer can send back to Stripe Checkout. */
export function canContinueCheckout(resource: { status: string; paymentStatus?: string | null }): boolean {
  return resource.status.trim().toLowerCase() === 'awaiting_payment' && resource.paymentStatus !== 'paid';
}
