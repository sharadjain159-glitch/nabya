import { ConversionServiceView } from '@/lib/conversions';
import React, { useEffect, useMemo, useState } from "react";
import { getListRidesQueryKey, useCreateRide, customFetch } from "@workspace/api-client-react";
import { Bike, ChevronRight, Clock, MapPin } from "lucide-react";
import { useToast } from "@/hooks/use-toast";
import { useQueryClient } from "@tanstack/react-query";
import { ContextualDisclosure } from "@/pages/legal";
import { openCheckoutWindow, checkoutWithSameTabFallback } from "@/lib/checkout-redirect";
import { LocationInput, emptyLocation, type LocationValue } from "@/components/location-input";

type RouteEstimate = {
  provider: "osrm";
  distanceMeters: number;
  durationSeconds: number;
  geometry: {
    type: "LineString";
    coordinates: Array<[number, number]>;
  } | null;
  standardFare: number;
  premiumFare: number | null;
  premiumMultiplier: number | null;
  premiumAvailable: boolean;
  premiumUnavailableReason: string | null;
};

export default function RidePage() {
  const [pickup, setPickup] = useState<LocationValue>(() => emptyLocation());
  const [destination, setDestination] = useState<LocationValue>(() => emptyLocation());
  const [rideTier, setRideTier] = useState<"standard" | "premium">("standard");
  const [route, setRoute] = useState<RouteEstimate | null>(null);
  const [routeError, setRouteError] = useState<string | null>(null);
  const { toast } = useToast();
  const createRide = useCreateRide();
  const queryClient = useQueryClient();

  useEffect(() => {
    if (
      pickup.latitude == null ||
      pickup.longitude == null ||
      !pickup.jurisdictionCode ||
      destination.latitude == null ||
      destination.longitude == null ||
      !destination.jurisdictionCode
    ) {
      setRoute(null);
      setRouteError(null);
      return;
    }
    let cancelled = false;
    setRouteError(null);
    void customFetch<RouteEstimate>("/api/location/route", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        from: {
          latitude: pickup.latitude,
          longitude: pickup.longitude,
          jurisdictionCode: pickup.jurisdictionCode,
        },
        to: {
          latitude: destination.latitude,
          longitude: destination.longitude,
          jurisdictionCode: destination.jurisdictionCode,
        },
      }),
    })
      .then((value) => {
        if (!cancelled) setRoute(value);
      })
      .catch((error) => {
        if (!cancelled) {
          setRoute(null);
          setRouteError(
            error instanceof Error
              ? `${error.message}. Routing is required before checkout.`
              : "Routing is unavailable. Routing is required before checkout.",
          );
        }
      });
    return () => {
      cancelled = true;
    };
  }, [
    pickup.latitude,
    pickup.longitude,
    pickup.jurisdictionCode,
    destination.latitude,
    destination.longitude,
    destination.jurisdictionCode,
  ]);

  const distance = route ? route.distanceMeters / 1000 : null;
  const duration = route
    ? `${Math.max(1, Math.round(route.durationSeconds / 60))} mins`
    : null;
  const fare =
    route == null
      ? null
      : rideTier === "premium"
        ? route.premiumFare
        : route.standardFare;
  const mapUrl = useMemo(() => {
    if (
      pickup.latitude == null ||
      pickup.longitude == null ||
      destination.latitude == null ||
      destination.longitude == null
    ) {
      return null;
    }
    const minLon = Math.min(pickup.longitude, destination.longitude) - 0.01;
    const maxLon = Math.max(pickup.longitude, destination.longitude) + 0.01;
    const minLat = Math.min(pickup.latitude, destination.latitude) - 0.01;
    const maxLat = Math.max(pickup.latitude, destination.latitude) + 0.01;
    return `https://www.openstreetmap.org/export/embed.html?bbox=${encodeURIComponent(`${minLon},${minLat},${maxLon},${maxLat}`)}&layer=mapnik&marker=${pickup.latitude},${pickup.longitude}`;
  }, [pickup, destination]);
  const routeLine = useMemo(() => {
    const coordinates = route?.geometry?.coordinates ?? [];
    if (coordinates.length < 2) return null;
    const longitudes = coordinates.map(([longitude]) => longitude);
    const latitudes = coordinates.map(([, latitude]) => latitude);
    const minLongitude = Math.min(...longitudes);
    const maxLongitude = Math.max(...longitudes);
    const minLatitude = Math.min(...latitudes);
    const maxLatitude = Math.max(...latitudes);
    const longitudeRange = Math.max(maxLongitude - minLongitude, 0.000001);
    const latitudeRange = Math.max(maxLatitude - minLatitude, 0.000001);
    return coordinates
      .map(
        ([longitude, latitude]) =>
          `${((longitude - minLongitude) / longitudeRange) * 100},${
            100 - ((latitude - minLatitude) / latitudeRange) * 100
          }`,
      )
      .join(" ");
  }, [route]);

  const handleRequest = () => {
    if (!route || distance == null || duration == null) {
      toast({
        title: "Route required",
        description: "Map both Australian endpoints and wait for a real OSRM route before checkout.",
        variant: "destructive",
      });
      return;
    }
    const checkoutWindow = openCheckoutWindow();
    createRide.mutate(
      {
        data: {
          pickup: pickup.address,
          destination: destination.address,
          distance,
          duration,
          rideTier,
          pickupLocation: { locationType: "passenger_pickup", ...pickup },
          destinationLocation: { locationType: "ride_destination", ...destination },
        },
      },
      {
        onSuccess: async (ride) => {
          try {
            await checkoutWithSameTabFallback("ride", ride.id, checkoutWindow);
            await queryClient.invalidateQueries({ queryKey: getListRidesQueryKey() });
            toast({ title: "Continue to secure Checkout", description: "Your ride request draft is ready for payment." });
          } catch (error) {
            toast({
              title: "Checkout failed",
              description: error instanceof Error ? error.message : String(error),
              variant: "destructive",
            });
          }
        },
        onError: (error) => { checkoutWindow?.close();
          toast({ title: "Failed to request ride", description: String(error), variant: "destructive" }); },
      },
    );
  };

  return (
    <div className="product-surface flex min-h-[calc(100vh-72px)] flex-col md:flex-row">
      <ConversionServiceView service="rides" />
      <div className="order-1 z-10 flex w-full flex-col md:order-2 bg-background shadow-[-10px_0_30px_-15px_rgba(0,0,0,0.1)] md:w-[450px] md:border-l md:border-border">
        <div className="flex flex-1 flex-col p-6 md:p-8">
          <h1 className="mb-6 text-3xl font-display font-black tracking-tight">Where to?</h1>
          <div className="mb-6 flex flex-col gap-4">
            <LocationInput label="Pickup" value={pickup} onChange={setPickup} placeholder="Pickup address" />
            <LocationInput label="Destination" value={destination} onChange={setDestination} placeholder="Destination address" />
          </div>
          {routeError && <p role="alert" className="mb-4 rounded-xl bg-destructive/10 p-3 text-sm font-medium text-destructive">{routeError}</p>}
          {distance != null && duration && (
            <div className="mb-4 flex items-center justify-between rounded-xl bg-muted px-4 py-3 text-sm font-bold">
              <span>{distance.toFixed(1)} km</span>
              <span>{duration}</span>
              <span>Live OSRM route</span>
            </div>
          )}
          <div className="mb-6 space-y-3">
            <label className={`block rounded-2xl border bg-card p-4 ${rideTier === "standard" ? "border-primary ring-1 ring-primary" : "border-border"}`}>
            <div className="flex items-center justify-between gap-3">
              <div className="flex items-center gap-3">
                <Bike className="h-8 w-8 text-primary" />
                <div>
                  <div className="font-display text-xl font-bold">NABYA Standard</div>
                  <div className="text-sm font-medium text-muted-foreground">Current standard pricing</div>
                </div>
              </div>
              <div className="text-right">
                <div className="font-bold text-xl">{route == null ? "—" : `$${route.standardFare.toFixed(2)}`}</div>
                <div className="text-xs font-medium text-muted-foreground">{duration ?? "Route unavailable"}</div>
              </div>
            </div>
            <span className="mt-4 flex items-center gap-2 text-sm font-bold">
              <input type="radio" checked={rideTier === "standard"} onChange={() => setRideTier("standard")} />
              Standard
            </span>
            </label>
            <label className={`block rounded-2xl border bg-card p-4 ${rideTier === "premium" ? "border-primary ring-1 ring-primary" : "border-border"} ${!route?.premiumAvailable ? "text-muted-foreground" : ""}`}>
              <div className="flex items-center justify-between gap-3">
                <div>
                  <div className="font-display text-xl font-bold">NABYA Premium</div>
                  <div className="text-sm font-medium">Higher-tier vehicle and presentation standards</div>
                </div>
                <div className="text-right">
                  <div className="font-bold text-xl">
                    {route?.premiumFare == null ? "—" : `$${route.premiumFare.toFixed(2)}`}
                  </div>
                  <div className="text-xs font-medium">
                    {route == null
                      ? "Map route for price"
                      : route.premiumMultiplier == null
                        ? "Not configured"
                        : `${route.premiumMultiplier.toFixed(2)}× service fare`}
                  </div>
                </div>
              </div>
              <span className="mt-4 flex items-center gap-2 text-sm font-bold">
                <input
                  type="radio"
                  checked={rideTier === "premium"}
                  onChange={() => setRideTier("premium")}
                  disabled={!route?.premiumAvailable}
                />
                {route?.premiumAvailable
                  ? "Premium"
                  : route?.premiumUnavailableReason ?? "Premium unavailable"}
              </span>
            </label>
          </div>
          {fare != null && <ContextualDisclosure kind="ride" serviceTotal={fare} />}
          <button
            onClick={handleRequest}
            disabled={createRide.isPending || !route}
            className="mt-auto flex h-16 items-center justify-center gap-2 rounded-2xl bg-primary text-lg font-bold text-primary-foreground shadow-lg transition-all hover:bg-primary/90 disabled:pointer-events-none disabled:opacity-50"
          >
            {createRide.isPending ? "Requesting..." : "Request Ride"} <ChevronRight className="h-5 w-5" />
          </button>
        </div>
      </div>
      <div className="order-2 relative min-h-[240px] flex-1 bg-muted md:order-1 md:min-h-full">
        {mapUrl ? (
          <>
            <iframe
              title="OpenStreetMap route preview"
              src={mapUrl}
              className="absolute inset-0 h-full w-full border-0"
              loading="lazy"
            />
            {routeLine && (
              <svg
                aria-label="OSRM route line"
                viewBox="0 0 100 100"
                preserveAspectRatio="none"
                className="pointer-events-none absolute inset-0 h-full w-full p-4"
              >
                <polyline
                  points={routeLine}
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.2"
                  vectorEffect="non-scaling-stroke"
                  className="text-primary"
                />
              </svg>
            )}
          </>
        ) : (
          <div className="flex h-full items-center justify-center p-8 text-center text-sm font-medium text-muted-foreground">
            Map preview becomes available after both endpoints are mapped.
          </div>
        )}
      </div>

    </div>
  );
}