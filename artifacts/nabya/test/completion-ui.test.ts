import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { completionBanner, completionKey, indexCompletions, type OwnCompletion } from '../src/lib/completion-ui';

const base: OwnCompletion = {
  id: 'c1',
  resourceType: 'order',
  resourceId: 'o1',
  serviceType: 'food',
  state: 'awaiting_confirmation',
  dueAt: '2026-11-04T10:00:00.000Z',
  disputeReason: null,
};

test('completions are indexed by resource type and id', () => {
  const map = indexCompletions([base, { ...base, id: 'c2', resourceType: 'ride', resourceId: 'r1' }]);
  assert.equal(map.get(completionKey('order', 'o1'))?.id, 'c1');
  assert.equal(map.get(completionKey('ride', 'r1'))?.id, 'c2');
  assert.equal(map.get(completionKey('order', 'r1')), undefined);
});

test('awaiting confirmation lets the customer confirm or report', () => {
  const banner = completionBanner(base);
  assert.equal(banner.canConfirm, true);
  assert.equal(banner.canReport, true);
  assert.match(banner.title, /confirm/i);
});

test('after the window the job is under review, but the customer can still act', () => {
  const banner = completionBanner({ ...base, state: 'needs_review' });
  assert.equal(banner.canConfirm, true);
  assert.equal(banner.canReport, true);
  assert.match(banner.detail, /review/i);
});

test('a reported problem shows the hold and offers no further action', () => {
  const banner = completionBanner({ ...base, state: 'disputed', disputeReason: 'Items missing' });
  assert.equal(banner.canConfirm, false);
  assert.equal(banner.canReport, false);
  assert.match(banner.detail, /on hold/i);
});

test('the orders page wires confirm and report-problem to the completion endpoints', () => {
  const page = readFileSync(new URL('../src/pages/orders.tsx', import.meta.url), 'utf8');
  assert.match(page, /\/api\/completions\/mine/);
  assert.match(page, /confirm-completion/);
  assert.match(page, /report-problem/);
  assert.match(page, /renderCompletion\('order', order\.id\)/);
  assert.match(page, /renderCompletion\('ride', ride\.id\)/);
});

test('the admin page mounts the completion review queue', () => {
  const admin = readFileSync(new URL('../src/pages/admin.tsx', import.meta.url), 'utf8');
  const panel = readFileSync(new URL('../src/components/admin-completions.tsx', import.meta.url), 'utf8');
  assert.match(admin, /AdminCompletions/);
  assert.match(panel, /\/api\/admin\/completions/);
  assert.match(panel, /completions\/release/);
  assert.match(panel, /closed_refunded/);
});
