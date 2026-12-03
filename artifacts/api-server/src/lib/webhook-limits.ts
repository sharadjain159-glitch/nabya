/**
 * Raw-body cap for the signed Stripe webhook routes. Express's default is
 * 100kb, which a large event (many line items, expanded objects) can exceed and
 * which would then be dropped before signature verification. Keep an explicit
 * cap: the body is buffered before the signature is checked.
 */
export const STRIPE_WEBHOOK_BODY_LIMIT_BYTES = 1024 * 1024;
