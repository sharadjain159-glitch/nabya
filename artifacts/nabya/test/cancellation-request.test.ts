import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { canRequestCancellation } from '../src/lib/cancellation-request';

test('a paid order or ride that has not finished can request cancellation', () => {
  assert.equal(canRequestCancellation({ status: 'pending', paymentStatus: 'paid' }), true);
  assert.equal(canRequestCancellation({ status: 'preparing', paymentStatus: 'paid' }), true);
  assert.equal(canRequestCancellation({ status: 'Driver Assigned', paymentStatus: 'paid' }), true);
  assert.equal(canRequestCancellation({ status: 'in_transit', paymentStatus: 'paid' }), true);
});

test('unpaid, finished, cancelled or already-refunded items cannot', () => {
  assert.equal(canRequestCancellation({ status: 'awaiting_payment', paymentStatus: 'processing' }), false);
  assert.equal(canRequestCancellation({ status: 'pending', paymentStatus: 'failed' }), false);
  assert.equal(canRequestCancellation({ status: 'delivered', paymentStatus: 'paid' }), false);
  assert.equal(canRequestCancellation({ status: 'completed', paymentStatus: 'paid' }), false);
  assert.equal(canRequestCancellation({ status: 'Trip Completed', paymentStatus: 'paid' }), false);
  assert.equal(canRequestCancellation({ status: 'cancelled', paymentStatus: 'paid' }), false);
  assert.equal(canRequestCancellation({ status: 'pending', paymentStatus: 'refunded' }), false);
  assert.equal(canRequestCancellation({ status: 'pending' }), false);
});

test('the request opens the existing refund/cancellation support case, never a client-priced refund', () => {
  const orders = readFileSync(new URL('../src/pages/orders.tsx', import.meta.url), 'utf8');
  const panel = readFileSync(new URL('../src/components/phase5-trust.tsx', import.meta.url), 'utf8');
  assert.match(orders, /canRequestCancellation\(order\)/);
  assert.match(orders, /canRequestCancellation\(ride\)/);
  assert.match(orders, /Request cancellation/);
  assert.match(panel, /preselect/);
  assert.match(panel, /refund_cancellation_dispute/);
  assert.doesNotMatch(orders, /\/api\/[a-z/]*refund/);
});

test('cancellation intake requires the customer reason rather than a prefilled valid-length template',()=>{
 assert.doesNotMatch(readFileSync(new URL('../src/components/phase5-trust.tsx', import.meta.url), 'utf8'),/setSummary\([^;]*'Cancellation request: '/);
});
