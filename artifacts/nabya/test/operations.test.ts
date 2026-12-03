import { test } from 'node:test';
import assert from 'node:assert/strict';
import { deriveOperations, createOperationsDraft, type OperationsSnapshot } from '../src/lib/operations';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { AdminOperations } from '../src/components/admin-operations';
import { readFileSync } from 'node:fs';

const ready: OperationsSnapshot = {
  summaryState: 'available', providerState: 'available', courierState: 'available', supportState: 'available',
  activeRequests: 0, pendingProviders: 0, pendingCouriers: 0, openSupport: 0, refundExceptions: 0,
};
test('missing/error data never claims an empty or healthy queue', () => {
  const result = deriveOperations({ ...ready, providerState: 'error', pendingProviders: 99, openSupport: undefined });
  assert(result.items.some(i => i.id === 'data-providers' && i.priority === 'P1'));
  assert(!result.items.some(i => i.id === 'queue-providers'));
  assert(result.items.some(i => i.id === 'unknown-support'));
});
test('roles stay separate and financial exceptions remain advisory', () => {
  const result = deriveOperations({ ...ready, pendingProviders: 2, pendingCouriers: 3, refundExceptions: 1 });
  assert(result.items.find(i => i.id === 'queue-providers')?.title.endsWith(': 2'));
  assert(result.items.find(i => i.id === 'queue-couriers')?.title.endsWith(': 3'));
  assert.match(result.items.find(i => i.id === 'refund-observation')!.recommendation, /No refund/);
  assert(result.items.some(i => i.id === 'release-review'));
  assert(result.items.every(i => !('execute' in i)));
});
test('invalid counts are unknown, not real operational metrics', () => {
  const result = deriveOperations({ ...ready, activeRequests: NaN, pendingProviders: -1 });
  assert(result.items.some(i => i.id === 'unknown-requests'));
  assert(!JSON.stringify(result).includes('NaN'));
});
test('all draft types require review and contain no customer-specific data', () => {
  for (const kind of ['customer-support', 'provider-reminder', 'courier-reminder', 'marketing'] as const)
    assert.match(createOperationsDraft(kind), /^DRAFT/);
  assert.match(createOperationsDraft('marketing'), /not for publication/);
  assert.match(createOperationsDraft('courier-reminder'), /does not grant/);
  assert.match(createOperationsDraft('provider-reminder'), /do not.*imply approval/i);
});

test('panel renders data errors and recommendations without unfinished financial controls', () => {
  const html = renderToStaticMarkup(createElement(AdminOperations, {
    snapshot: { ...ready, summaryState: 'error', pendingCouriers: 2 },
    refreshing: false, onRefresh: () => { throw new Error('render must not fetch'); },
  }));
  assert.doesNotMatch(html, /Release status: NO-GO/);
  assert.match(html, /Unavailable \(error\)/);
  assert.match(html, /Couriers\/drivers awaiting review: 2/);
  assert.doesNotMatch(html, /Not implemented|Future financial approval design/);
  assert.doesNotMatch(html, /href=|<form/);
});

test('new panel/model have no network, storage, polling or mutation hooks', () => {
  for (const name of ['components/admin-operations.tsx', 'lib/operations.ts']) {
    const source = readFileSync(new URL(`../src/${name}`, import.meta.url), 'utf8');
    assert.doesNotMatch(source, /\b(?:fetch|setInterval|setTimeout|localStorage|sessionStorage|sendBeacon)\s*[.(]/);
    assert.doesNotMatch(source, /use[A-Z]\w*(?:Mutation|Refund|Transfer|Commission)\b|navigator\.clipboard/);
  }
  const page = readFileSync(new URL('../src/pages/admin.tsx', import.meta.url), 'utf8');
  const guard = page.indexOf('if (!isSignedIn || !canAccessAdmin)');
  assert(guard >= 0 && guard < page.indexOf('<AdminOperations'));
  assert.match(page, /Promise\.allSettled\(\[refetch\(\), refreshProviders\(\), refreshDrivers\(\), refreshSupport\(\)\]\)/);
});
