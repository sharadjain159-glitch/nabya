import assert from 'node:assert/strict';
import {test} from 'node:test';
import {isPixelExcludedPath} from '../src/lib/meta-pixel';

test('meta pixel excludes private, account, payment and auth routes', () => {
  for (const path of ['/admin', '/admin/', '/provider', '/driver', '/orders', '/account', '/account?payment=success',
    '/payment-methods', '/preferences', '/privacy-security', '/application', '/sign-in/factor-one', '/sign-up', '/legal-acceptance']) {
    assert.equal(isPixelExcludedPath(path), true, path);
  }
});

test('meta pixel still covers public marketing, service and legal routes', () => {
  for (const path of ['/', '/join', '/food', '/rides', '/ride', '/parcel', '/cookies', '/privacy', '/provider-terms', '/privacy-policy']) {
    assert.equal(isPixelExcludedPath(path), false, path);
  }
});
