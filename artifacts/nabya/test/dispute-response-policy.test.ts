import assert from 'node:assert/strict';
import { test } from 'node:test';
import { disputeResponseWindow, SUPPORT_HOURS_LABEL } from '../src/lib/support-operations';

test('support hours identify the Australian timezone and weekdays explicitly', () => {
  assert.match(SUPPORT_HOURS_LABEL, /Monday.*Friday/);
  assert.match(SUPPORT_HOURS_LABEL, /Australia\/Sydney/);
});
test('verified open disputes have a cutoff exactly 48 calendar hours before Stripe', () => {
  const window = disputeResponseWindow('2026-11-16T23:59:59Z', true, Date.parse('2026-11-10T00:00:00Z'));
  assert.equal(window.internalDueAt, '2026-11-14T23:59:59.000Z');
  assert.equal(window.state, 'scheduled');
});
test('the internal cutoff and the actual Stripe deadline have distinct urgency', () => {
  assert.equal(disputeResponseWindow('2026-11-16T00:00:00Z', true, Date.parse('2026-11-14T00:00:00Z')).state, 'urgent');
  assert.equal(disputeResponseWindow('2026-11-16T00:00:00Z', true, Date.parse('2026-11-16T00:00:00Z')).state, 'overdue');
});
test('closed disputes and unknown response requirements do not produce invented urgent work', () => {
  assert.deepEqual(disputeResponseWindow('2020-01-01', false), { internalDueAt: null, state: 'not_required' });
  assert.deepEqual(disputeResponseWindow('2020-01-01', null), { internalDueAt: null, state: 'unknown' });
});
test('missing or invalid deadlines stay unknown without NaN or fabricated dates', () => {
  for (const date of [null, '', 'invalid']) assert.deepEqual(disputeResponseWindow(date, true), { internalDueAt: null, state: 'unknown' });
});
test('offset dates retain the same absolute cutoff across Sydney daylight saving', () => {
  assert.equal(disputeResponseWindow('2026-10-05T09:00:00+11:00', true, Date.parse('2026-10-01')).internalDueAt, '2026-10-02T22:00:00.000Z');
});
