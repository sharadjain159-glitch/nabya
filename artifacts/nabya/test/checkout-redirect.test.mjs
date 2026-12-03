import { readFile } from 'node:fs/promises';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { transformWithEsbuild } from 'vite';

const source = await readFile(new URL('../src/lib/checkout-redirect.ts', import.meta.url), 'utf8');
const importLine = "import { customFetch } from '@workspace/api-client-react';";
assert.ok(source.includes(importLine));
const { code } = await transformWithEsbuild(
  source.replace(importLine, 'const customFetch = (...args) => globalThis.__checkoutFetch(...args);'),
  'checkout-redirect.ts',
  { loader: 'ts' },
);
const { redirectToCheckout, openCheckoutWindow, checkoutWithSameTabFallback } = await import(
  `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
);

test('Food order and unpaid draft Checkout responses redirect to Stripe-hosted URLs', async () => {
  const oldWindow = globalThis.window;
  const oldFetch = globalThis.__checkoutFetch;
  const urls = [
    'https://checkout.stripe.com/c/pay/cs_test_new_food_order',
    'https://checkout.stripe.com/c/pay/cs_test_unpaid_draft',
    'https://checkout.stripe.com/c/pay/cs_test_popup_blocked',
  ];
  const popups = [];
  const requests = [];
  try {
    globalThis.window = {
      open(url, target) {
        assert.equal(url, 'about:blank');
        assert.equal(target, '_blank');
        const popup = {
          closed: false,
          opener: globalThis.window,
          location: { replace(value) { popup.redirectedTo = value; } },
          close() { popup.closed = true; },
        };
        popups.push(popup);
        return popup;
      },
    };
    globalThis.__checkoutFetch = async (path, options) => {
      const body = JSON.parse(options.body);
      requests.push({ path, method: options.method, ...body });
      return { checkoutUrl: urls[requests.length - 1] };
    };
    for (const id of ['NBY-new-food-order', 'NBY-unpaid-draft']) {
      const preopened = id === 'NBY-new-food-order'
        ? globalThis.window.open('about:blank', '_blank')
        : undefined;
      const pending = redirectToCheckout('order', id, preopened);
      assert.equal(popups.length, requests.length, 'popup opens before the async response');
      assert.equal(await pending, null);
    }
    assert.equal(await redirectToCheckout('order', 'NBY-popup-blocked', null), urls[2]);
    assert.deepEqual(requests, [
      {
        path: '/api/stripe/checkout',
        method: 'POST',
        resourceType: 'order',
        resourceId: 'NBY-new-food-order',
        idempotencyKey: 'nabya-checkout-order-NBY-new-food-order',
      },
      {
        path: '/api/stripe/checkout',
        method: 'POST',
        resourceType: 'order',
        resourceId: 'NBY-unpaid-draft',
        idempotencyKey: 'nabya-checkout-order-NBY-unpaid-draft',
      },
      {
        path: '/api/stripe/checkout',
        method: 'POST',
        resourceType: 'order',
        resourceId: 'NBY-popup-blocked',
        idempotencyKey: 'nabya-checkout-order-NBY-popup-blocked',
      },
    ]);
    assert.deepEqual(popups.map((popup) => popup.redirectedTo), urls.slice(0, 2));
    assert.ok(popups.every((popup) => popup.opener === null && !popup.closed));
  } finally {
    if (oldWindow === undefined) delete globalThis.window;
    else globalThis.window = oldWindow;
    if (oldFetch === undefined) delete globalThis.__checkoutFetch;
    else globalThis.__checkoutFetch = oldFetch;
  }
});

test('blocked checkout popups continue in the current tab and failed requests close blank windows', async()=>{
 const priorWindow=globalThis.window,priorFetch=globalThis.__checkoutFetch;
 const assigned=[];
 try{
  globalThis.window={open(){return null;},location:{assign:url=>assigned.push(url)}};
  globalThis.__checkoutFetch=async()=>({checkoutUrl:'https://checkout.stripe.com/c/pay/cs_test_fallback'});
  assert.equal(openCheckoutWindow(),null);
  await checkoutWithSameTabFallback('order','NBY-fallback',null);
  assert.deepEqual(assigned,['https://checkout.stripe.com/c/pay/cs_test_fallback']);
  let closed=false;
  globalThis.__checkoutFetch=async()=>{throw Error('TEST checkout failure');};
  await assert.rejects(checkoutWithSameTabFallback('order','NBY-failure',{close(){closed=true;}}),/TEST checkout failure/);
  assert.equal(closed,true);
 }finally{globalThis.window=priorWindow;globalThis.__checkoutFetch=priorFetch;}
});
