type RideLike = { status: string; driver?: { id?: string } | null };

/** Ride statuses are stored in mixed case ("Driver Assigned", "accepted"); compare only normalised. */
export function normalizeRideStatus(status: string): string {
  return status.trim().toLowerCase();
}

/** A request this courier can still accept: unclaimed, or offered to this courier. */
export function isDriverIncomingRide(ride: RideLike, driverId: string): boolean {
  return (
    normalizeRideStatus(ride.status) === 'searching for driver' &&
    (!ride.driver || ride.driver.id === driverId)
  );
}

/** A ride this courier owns and is working: includes "Driver Assigned" from the request-accept route. */
export function isDriverActiveRide(ride: RideLike, driverId: string): boolean {
  const status = normalizeRideStatus(ride.status);
  if (status === 'accepted' || status === 'trip started') return true;
  return status === 'driver assigned' && ride.driver?.id === driverId;
}

/** The only forward step the API accepts from the courier for each status. */
export function rideNextDriverStatus(status: string): 'trip started' | 'trip completed' | null {
  switch (normalizeRideStatus(status)) {
    case 'accepted':
    case 'driver assigned':
      return 'trip started';
    case 'trip started':
      return 'trip completed';
    default:
      return null;
  }
}
