import { readFile } from 'node:fs/promises';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { transformWithEsbuild } from 'vite';

const source = await readFile(new URL('../src/lib/conversion-attribution.ts', import.meta.url), 'utf8');
const preferenceSource = await readFile(new URL('../src/legal/cookie-preferences.ts', import.meta.url), 'utf8');
async function attributionModule() {
  const { code } = await transformWithEsbuild(preferenceSource + source.replace(/^import .*;\r?\n/gm, ''), 'conversion-attribution.ts', { loader: 'ts' });
  return import(`data:text/javascript;base64,${Buffer.from(`${code}\n//${Math.random()}`).toString('base64')}`);
}
function storage() {
  const data = new Map();
  return { getItem: (key) => data.get(key) ?? null, setItem: (key, value) => data.set(key, value), removeItem: (key) => data.delete(key) };
}
test('allowlisted landing attribution strips sensitive URL, referrer and query contents', async () => {
  const { captureLanding } = await attributionModule();
  const result = captureLanding('?utm_source=meta&gclid=abc_123&password=secret&email=someone@example.test&address=private&fbclid=https://bad.test', '/ride', 'https://search.example/query?private=secret#fragment', 1000);
  assert.deepEqual(result, { capturedAt: 1000, utm_source: 'meta', gclid: 'abc_123', landing: 'ride', referrerHost: 'search.example' });
  assert.equal(captureLanding('?utm_source=' + 'a'.repeat(201), '/customer/private-id', '', 1000).utm_source, undefined);
  assert.equal(captureLanding('', '/customer/private-id', '', 1000).landing, 'other');
});
test('first touch survives Clerk/Checkout redirects and reload; attribution never crosses signed-in account changes', async () => {
  const original = { localStorage: globalThis.localStorage, sessionStorage: globalThis.sessionStorage, window: globalThis.window, document: globalThis.document };
  try {
    globalThis.localStorage = storage();
    globalThis.localStorage.setItem('nabya:cookie-preferences', JSON.stringify({ version: '2026-10-22', at: Date.now(), preferences: { advertising: true } }));
    globalThis.sessionStorage = storage();
    globalThis.window = { location: { search: '?utm_source=meta&ttclid=click_1', pathname: '/' } };
    globalThis.document = { referrer: 'https://social.example/path?private=1' };
    let module = await attributionModule();
    module.initializeAttribution();
    assert.deepEqual(module.attributionHeaders(), {}, 'wait for Clerk identity before attaching metadata');
    module.setAttributionIdentity(null);
    module.setAttributionIdentity('account-a');
    const first = module.attributionHeaders();
    assert.equal(JSON.parse(first['x-nabya-attribution']).utm_source, 'meta');
    globalThis.window.location = { search: '?utm_source=not_first_touch&session_id=private', pathname: '/orders' };
    module = await attributionModule();
    module.initializeAttribution();
    module.setAttributionIdentity('account-a');
    assert.equal(module.attributionHeaders()['x-nabya-attribution'], first['x-nabya-attribution']);
    module.setAttributionIdentity('account-b');
    assert.deepEqual(module.attributionHeaders(), {});
    module.setAttributionIdentity(null);
    module.setAttributionIdentity('account-c');
    assert.deepEqual(module.attributionHeaders(), {});
  } finally { Object.assign(globalThis, original); }
});
test('stored attribution expires and storage failures do not break any caller', async () => {
  const original = { localStorage: globalThis.localStorage, sessionStorage: globalThis.sessionStorage, window: globalThis.window, document: globalThis.document };
  try {
    globalThis.localStorage = storage();
    globalThis.localStorage.setItem('nabya:cookie-preferences', JSON.stringify({ version: '2026-10-22', at: Date.now(), preferences: { advertising: true } }));
    globalThis.window = { location: { search: '', pathname: '/' } };
    globalThis.document = { referrer: '' };
    globalThis.sessionStorage = storage();
    globalThis.sessionStorage.setItem('nabya:first-party-attribution', JSON.stringify({
      owner: 'account-a', snapshot: { capturedAt: Date.now() - 31 * 86_400_000, utm_source: 'expired' },
    }));
    const module = await attributionModule();
    module.initializeAttribution();
    module.setAttributionIdentity('account-a');
    assert.equal(JSON.parse(module.attributionHeaders()['x-nabya-attribution']).utm_source, undefined);
    globalThis.sessionStorage = { getItem() { throw new Error('denied'); }, setItem() { throw new Error('denied'); } };
    assert.doesNotThrow(() => module.initializeAttribution());
    assert.doesNotThrow(() => module.setAttributionIdentity('account-b'));
  } finally { Object.assign(globalThis, original); }
});

async function lifecycleHarness(optionalConsent = true) {
  let callback;
  let path = '/';
  const requests = [];
  const storageState = storage();
  const source = await readFile(new URL('../src/lib/conversions.tsx', import.meta.url), 'utf8');
  const replaced = source
    .replace(/^import .*;\r?\n/gm, '')
    .replace('import.meta.env.DEV', 'true');
  const prelude = `
const useEffect = (callback) => callback();
const useClerk = () => ({ addListener(callback) { globalThis.__conversionHarness.listen(callback); return () => {}; } });
const useLocation = () => [globalThis.__conversionHarness.path()];
const customFetch = (...args) => globalThis.__conversionHarness.fetch(...args);
const setFirstPartyHeaders = () => {};
const attributionHeaders = () => ({});
const initializeAttribution = () => {};
const setAttributionIdentity = () => {};
const allowsOptional = () => ${optionalConsent};
const trackPixelEvent = () => {};
const COOKIE_CHANGED = "synthetic-cookie-change";
const window = { addEventListener() {}, removeEventListener() {} };
const sessionStorage = globalThis.__conversionHarness.storage;
`;
  globalThis.__conversionHarness = {
    listen: (next) => { callback = next; }, path: () => path, storage: storageState,
    fetch: async (url, options) => { requests.push({ url, ...JSON.parse(options.body) }); },
  };
  const { code } = await transformWithEsbuild(prelude + replaced, 'conversions.tsx', { loader: 'tsx' });
  const module = await import(`data:text/javascript;base64,${Buffer.from(`${code}\n//${Math.random()}`).toString('base64')}`);
  return { module, requests, setPath: (value) => { path = value; }, emit: (value) => callback(value) };
}
test('ServiceViewed emits once per navigation, not rerender/refetch/StrictMode; singular ride maps to rides', async () => {
  const harness = await lifecycleHarness();
  harness.setPath('/ride');
  harness.module.ConversionLifecycle();
  harness.module.ConversionServiceView({ service: 'rides' });
  harness.module.ConversionServiceView({ service: 'rides' });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(harness.requests.length, 1);
  assert.equal(harness.requests[0].name, 'ServiceViewed');
  assert.equal(harness.requests[0].service, 'rides');
  harness.setPath('/orders'); harness.module.ConversionLifecycle();
  harness.setPath('/ride'); harness.module.ConversionLifecycle();
  harness.module.ConversionServiceView({ service: 'rides' });
  assert.equal(harness.requests.length, 2);
  assert.notEqual(harness.requests[0].attemptId, harness.requests[1].attemptId);
  for (const page of ['food', 'pharmacy', 'parcel', 'laundry', 'trades']) {
    const pageSource = await readFile(new URL(`../src/pages/${page}.tsx`, import.meta.url), 'utf8');
    assert.ok(pageSource.indexOf('if (isLoading)') < pageSource.indexOf('<ConversionServiceView'), `${page} loading is not a view`);
    assert.ok(pageSource.indexOf('if (isError)') < pageSource.indexOf('<ConversionServiceView'), `${page} error is not a view`);
  }
});
test('signup lifecycle requires Clerk complete status plus matching created user/session; sign-in/restoration/role changes do not emit', async () => {
  const harness = await lifecycleHarness();
  harness.module.ConversionLifecycle();
  const signup = { id: 'su_fixture', status: 'missing_requirements', createdUserId: null, createdSessionId: null };
  const signIn = { client: { signUp: signup }, user: { id: 'existing' }, session: { id: 'session-existing' } };
  harness.emit(signIn);
  harness.emit(signIn);
  assert.equal(harness.requests.length, 0);
  harness.emit({ client: { signUp: { ...signup, status: 'complete', createdUserId: 'new-user', createdSessionId: 'new-session' } }, user: null, session: null });
  assert.equal(harness.requests.length, 0, 'wait for authenticated signup session');
  const completed = { client: { signUp: { id: 'su_fixture', status: 'complete', createdUserId: 'new-user', createdSessionId: 'new-session' } }, user: { id: 'new-user' }, session: { id: 'new-session' } };
  harness.emit(completed); harness.emit(completed);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(harness.requests.length, 1);
  assert.deepEqual(harness.requests[0], { url: '/api/conversions/signup', signUpId: 'su_fixture' });
  harness.emit({ ...completed, user: { id: 'other-user' } });
  assert.equal(harness.requests.length, 1);
});
test('no optional consent means no browser conversion intents or signup signals', async () => {
  const harness = await lifecycleHarness(false);
  harness.module.ConversionLifecycle();
  harness.module.ConversionServiceView({ service: 'rides' });
  harness.emit({ client: { signUp: { id: 'synthetic', status: 'complete', createdUserId: 'a', createdSessionId: 's' } }, user: { id: 'a' }, session: { id: 's' } });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(harness.requests.length, 0);
});
test('attribution defaults off and withdrawal removes stored optional attribution', async () => {
  const original = { localStorage: globalThis.localStorage, sessionStorage: globalThis.sessionStorage, window: globalThis.window, document: globalThis.document };
  try {
    globalThis.localStorage = storage();
    globalThis.sessionStorage = storage();
    globalThis.window = { location: { search: '?utm_source=synthetic', pathname: '/' } };
    globalThis.document = { referrer: '' };
    const module = await attributionModule();
    module.initializeAttribution();
    module.setAttributionIdentity('a');
    assert.deepEqual(module.attributionHeaders(), {});
    assert.equal(globalThis.sessionStorage.getItem('nabya:first-party-attribution'), null);
    globalThis.localStorage.setItem('nabya:cookie-preferences', JSON.stringify({ version: '2026-10-22', at: Date.now(), preferences: { advertising: true } }));
    module.initializeAttribution();
    assert.ok(module.attributionHeaders()['x-nabya-attribution']);
    globalThis.localStorage.setItem('nabya:cookie-preferences', JSON.stringify({ version: '2026-10-22', at: Date.now(), preferences: { advertising: false } }));
    module.initializeAttribution();
    assert.deepEqual(module.attributionHeaders(), {});
    assert.equal(globalThis.sessionStorage.getItem('nabya:first-party-attribution'), null);
  } finally { Object.assign(globalThis, original); }
});
test('provider start is attached to meaningful new-form changes, not form render or profile editor', async () => {
  const source = await readFile(new URL('../src/pages/provider.tsx', import.meta.url), 'utf8');
  const update = source.slice(source.indexOf('const updateProfileField'), source.indexOf('const handleProfileSubmit'));
  assert.match(update, /!providerProfile && user\?\.id/);
  assert.match(update, /registrationAttempt\.current\?\.userId !== user\.id/);
  assert.match(update, /trackConversionIntent\('ProviderRegistrationStarted'/);
  assert.equal((source.match(/trackConversionIntent\('ProviderRegistrationStarted'/g) || []).length, 1);
});