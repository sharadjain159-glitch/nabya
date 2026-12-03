import type { GeoPoint } from "./location-providers";

export type NavigationService =
  | "food"
  | "pharmacy"
  | "grocery"
  | "parcel"
  | "laundry"
  | "trades"
  | "shopping"
  | "rides";

export type NavigationLocation = {
  locationType:
    | "provider_pickup"
    | "customer_delivery"
    | "sender_pickup"
    | "recipient_delivery"
    | "customer_pickup"
    | "provider_return"
    | "service_location"
    | "passenger_pickup"
    | "ride_destination";
  address: string;
  point?: GeoPoint | null;
};

export type NavigationLeg = Omit<NavigationLocation, "point"> & {
  position?: GeoPoint | null;
  googleMapsUrl: string;
  appleMapsUrl: string;
};

export type NavigationPlan = {
  resourceType: "order" | "ride";
  resourceId: string;
  legs: NavigationLeg[];
};

const DELIVERY_MAPPINGS: Record<
  Exclude<NavigationService, "trades" | "rides">,
  NavigationLocation["locationType"][]
> = {
  food: ["provider_pickup", "customer_delivery"],
  pharmacy: ["provider_pickup", "customer_delivery"],
  grocery: ["provider_pickup", "customer_delivery"],
  parcel: ["sender_pickup", "recipient_delivery"],
  laundry: ["customer_pickup", "provider_return"],
  shopping: ["provider_pickup", "customer_delivery"],
};

function mapsLinks(address: string) {
  const encoded = encodeURIComponent(address);
  return {
    googleMapsUrl: `https://www.google.com/maps/dir/?api=1&destination=${encoded}`,
    appleMapsUrl: `https://maps.apple.com/?address=${encoded}`,
  };
}

/**
 * Builds external navigation only. It is intentionally not a turn-by-turn
 * engine. The caller must apply assignment/ownership authorization before
 * calling this function or returning its result.
 */
export function buildNavigationPlan(input: {
  resourceType: "order" | "ride";
  resourceId: string;
  service: NavigationService;
  status: string;
  locations: NavigationLocation[];
}): NavigationPlan {
  const orderedTypes =
    input.service === "rides"
      ? ["passenger_pickup", "ride_destination"] as const
      : input.service === "trades"
        ? ["service_location"] as const
        : DELIVERY_MAPPINGS[input.service];
  const byType = new Map(input.locations.map((location) => [location.locationType, location]));
  const allLegs = orderedTypes
    .map((locationType) => byType.get(locationType))
    .filter((location): location is NavigationLocation => Boolean(location))
    .map(({ point, ...location }) => ({
      ...location,
      position: point,
      ...mapsLinks(location.address),
    }));

  // Once the pickup leg starts, do not send a worker backwards to pickup.
  const normalizedStatus = input.status.trim().toLowerCase();
  const hasStartedTransit = [
    "picked_up",
    "return_picked_up",
    "returning",
    "in_transit",
    "trip started",
    "ride_in_progress",
  ].includes(normalizedStatus);
  const legs =
    hasStartedTransit && allLegs.length > 1 ? allLegs.slice(-1) : allLegs;
  return {
    resourceType: input.resourceType,
    resourceId: input.resourceId,
    legs,
  };
}