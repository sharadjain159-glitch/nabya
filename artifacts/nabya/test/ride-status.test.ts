import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  isDriverActiveRide,
  isDriverIncomingRide,
  normalizeRideStatus,
  rideNextDriverStatus,
} from '../src/lib/ride-status';

const me = 'driver-1';
const ride = (status: string, driverId?: string) => ({ status, driver: driverId ? { id: driverId } : null });

test('status comparison ignores case and surrounding whitespace', () => {
  assert.equal(normalizeRideStatus('  Driver Assigned '), 'driver assigned');
  assert.equal(normalizeRideStatus('Searching for Driver'), 'searching for driver');
});

test('a ride assigned to this driver is active, not an incoming request', () => {
  const assigned = ride('Driver Assigned', me);
  assert.equal(isDriverActiveRide(assigned, me), true);
  assert.equal(isDriverIncomingRide(assigned, me), false);
});

test('a ride assigned to a different driver is neither active nor incoming for this driver', () => {
  const other = ride('Driver Assigned', 'driver-2');
  assert.equal(isDriverActiveRide(other, me), false);
  assert.equal(isDriverIncomingRide(other, me), false);
});

test('searching rides are incoming when unclaimed or offered to this driver only', () => {
  assert.equal(isDriverIncomingRide(ride('Searching for Driver'), me), true);
  assert.equal(isDriverIncomingRide(ride('searching for driver', me), me), true);
  assert.equal(isDriverIncomingRide(ride('Searching for Driver', 'driver-2'), me), false);
  assert.equal(isDriverActiveRide(ride('Searching for Driver'), me), false);
});

test('accepted and trip started rides are active for this driver, in any casing', () => {
  assert.equal(isDriverActiveRide(ride('accepted', me), me), true);
  assert.equal(isDriverActiveRide(ride('Trip Started', me), me), true);
  assert.equal(isDriverActiveRide(ride('trip completed', me), me), false);
  assert.equal(isDriverActiveRide(ride('cancelled', me), me), false);
});

test('the next driver action matches what the API allows from each status', () => {
  assert.equal(rideNextDriverStatus('accepted'), 'trip started');
  assert.equal(rideNextDriverStatus('Driver Assigned'), 'trip started');
  assert.equal(rideNextDriverStatus('trip started'), 'trip completed');
  assert.equal(rideNextDriverStatus('trip completed'), null);
  assert.equal(rideNextDriverStatus('searching for driver'), null);
});
