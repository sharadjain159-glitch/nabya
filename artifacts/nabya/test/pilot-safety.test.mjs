import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
const source = path => readFile(new URL(`../${path}`, import.meta.url), 'utf8');
test('customer, provider and courier queues have independent freshness paths', async () => {
  for (const page of ['orders', 'provider', 'driver']) {
    assert.match(await source(`src/pages/${page}.tsx`), /refetchInterval: 15_000/);
  }
  // Admin is deliberately manual-refresh (docs/nabya-ai-operations-governance.md: no continuous polling).
  const admin = await source('src/pages/admin.tsx');
  assert.match(admin, /refetchInterval: false/);
  assert.doesNotMatch(admin, /refetchInterval: \d/);
  assert.match(admin, /refetch\b/);
});
test('bank payout evidence UI distinguishes observed Stripe status from bank arrival', async () => {
  const page = await source('src/pages/account.tsx');
  assert.match(page, /Bank arrival is not verified/);
  assert.match(page, /payout\.mode\.toUpperCase/);
  assert.match(page, /payout\.payoutReference/);
});
test('laundry quantity controls and page zoom remain accessible', async () => {
  assert.match(await source('src/pages/laundry.tsx'), /aria-label=\{`Add one/);
  assert.doesNotMatch(await source('index.html'), /maximum-scale|user-scalable=no/);
});
