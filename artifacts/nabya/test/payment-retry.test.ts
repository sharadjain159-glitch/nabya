import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { canContinueCheckout } from '../src/lib/payment-retry';

test('an unpaid awaiting_payment order or ride can continue to Checkout', () => {
  assert.equal(canContinueCheckout({ status: 'awaiting_payment', paymentStatus: 'failed' }), true);
  assert.equal(canContinueCheckout({ status: 'awaiting_payment', paymentStatus: 'processing' }), true);
  assert.equal(canContinueCheckout({ status: 'awaiting_payment', paymentStatus: 'not_started' }), true);
  assert.equal(canContinueCheckout({ status: 'awaiting_payment' }), true);
  assert.equal(canContinueCheckout({ status: 'Awaiting_Payment ', paymentStatus: 'failed' }), true);
});

test('a paid, cancelled or in-progress resource never offers Checkout', () => {
  assert.equal(canContinueCheckout({ status: 'awaiting_payment', paymentStatus: 'paid' }), false);
  assert.equal(canContinueCheckout({ status: 'cancelled', paymentStatus: 'failed' }), false);
  assert.equal(canContinueCheckout({ status: 'Searching for Driver', paymentStatus: 'paid' }), false);
  assert.equal(canContinueCheckout({ status: 'completed', paymentStatus: 'paid' }), false);
});

test('the Rides tab offers the same Continue to Secure Checkout action as orders', () => {
  const page = readFileSync(new URL('../src/pages/orders.tsx', import.meta.url), 'utf8');
  assert.match(page, /redirectToCheckout\(kind, id\)/);
  assert.match(page, /renderContinueCheckout\('ride', ride\.id\)/);
  assert.match(page, /canContinueCheckout\(ride\)/);
  assert.match(page, /canContinueCheckout\(order\)/);
  assert.match(page, /renderContinueCheckout\('order', order\.id\)/);
});
