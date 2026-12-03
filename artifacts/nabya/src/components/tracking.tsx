import React, { useEffect, useState } from "react";
import { customFetch } from "@workspace/api-client-react";
import { LocateFixed, Navigation, Square } from "lucide-react";

export type TrackingSnapshot = {
  resourceType: "order" | "ride";
  resourceId: string;
  state: string;
  availability: "current" | "stale" | "unavailable";
  position: { latitude: number; longitude: number; jurisdictionCode: string } | null;
  accuracyMeters: number | null;
  recordedAt: string | null;
  expiresAt: string | null;
  stoppedAt: string | null;
};

export function useTransactionTracking(
  resourceType: "order" | "ride",
  resourceId: string,
  enabled = true,
) {
  const [snapshot, setSnapshot] = useState<TrackingSnapshot | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (!enabled) return;
    let mounted = true;
    const refresh = () =>
      void customFetch<TrackingSnapshot>(
        `/api/tracking/${resourceType}/${encodeURIComponent(resourceId)}`,
      )
        .then((value) => {
          if (mounted) {
            setSnapshot(value);
            setError(null);
          }
        })
        .catch((reason) => {
          if (mounted) setError(reason instanceof Error ? reason.message : "Tracking unavailable");
        });
    refresh();
    const timer = window.setInterval(refresh, 15_000);
    return () => {
      mounted = false;
      window.clearInterval(timer);
    };
  }, [enabled, resourceId, resourceType]);
  return { snapshot, error };
}

export function TrackingCard({
  resourceType,
  resourceId,
  enabled = true,
}: {
  resourceType: "order" | "ride";
  resourceId: string;
  enabled?: boolean;
}) {
  const { snapshot, error } = useTransactionTracking(resourceType, resourceId, enabled);
  const position = snapshot?.availability === "current" ? snapshot.position : null;
  const mapUrl = position
    ? `https://www.openstreetmap.org/export/embed.html?bbox=${position.longitude - 0.02},${position.latitude - 0.02},${position.longitude + 0.02},${position.latitude + 0.02}&layer=mapnik&marker=${position.latitude},${position.longitude}`
    : null;
  return (
    <div className="mt-4 rounded-xl border border-border bg-muted/50 p-3">
      <div className="flex items-center gap-2 text-sm font-bold">
        <LocateFixed className="h-4 w-4 text-primary" />
        Tracking: {snapshot?.availability ?? (error ? "unavailable" : "loading")}
      </div>
      <p className="mt-1 text-xs font-medium capitalize text-muted-foreground">
        {snapshot?.state?.replaceAll("_", " ") ?? "No current worker position"}
      </p>
      {mapUrl ? (
        <iframe title="Current worker location" src={mapUrl} className="mt-3 h-32 w-full rounded-lg border-0" loading="lazy" />
      ) : (
        <p className="mt-2 text-xs font-medium text-muted-foreground">
          {snapshot?.availability === "stale"
            ? "The last position is stale and is not shown as current."
            : "Live position is not available yet."}
        </p>
      )}
    </div>
  );
}

export function WorkerTrackingControls({
  resourceType,
  resourceId,
  state = "in_transit",
}: {
  resourceType: "order" | "ride";
  resourceId: string;
  state?: "approaching_pickup" | "at_pickup" | "in_transit" | "approaching_destination";
}) {
  const [watchId, setWatchId] = useState<number | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  useEffect(() => () => {
    if (watchId != null) navigator.geolocation.clearWatch(watchId);
  }, [watchId]);
  const update = (position: GeolocationPosition) =>
    void customFetch(`/api/tracking/${resourceType}/${encodeURIComponent(resourceId)}/location`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        latitude: position.coords.latitude,
        longitude: position.coords.longitude,
        accuracyMeters: position.coords.accuracy,
        state,
      }),
    }).catch((error) => setMessage(error instanceof Error ? error.message : "Location update failed"));
  const start = () => {
    if (!navigator.geolocation) {
      setMessage("Device location is unavailable; tracking remains stopped.");
      return;
    }
    setMessage(null);
    const id = navigator.geolocation.watchPosition(
      update,
      (error) => setMessage(error.code === error.PERMISSION_DENIED ? "Location permission was denied." : "Device location is unavailable."),
      { enableHighAccuracy: true, maximumAge: 10_000, timeout: 15_000 },
    );
    setWatchId(id);
  };
  const stop = () => {
    if (watchId != null) navigator.geolocation.clearWatch(watchId);
    setWatchId(null);
    void customFetch(
      `/api/tracking/${resourceType}/${encodeURIComponent(resourceId)}/location`,
      { method: "DELETE" },
    )
      .then(() => setMessage("Tracking stopped and the precise position was cleared."))
      .catch((error) =>
        setMessage(error instanceof Error ? error.message : "Unable to stop tracking"),
      );
  };
  return (
    <div className="mt-3 flex flex-wrap items-center gap-2">
      {watchId == null ? (
        <button type="button" onClick={start} className="inline-flex items-center gap-2 rounded-lg border border-primary px-3 py-2 text-sm font-bold text-primary">
          <LocateFixed className="h-4 w-4" /> Start tracking
        </button>
      ) : (
        <button type="button" onClick={stop} className="inline-flex items-center gap-2 rounded-lg border border-destructive px-3 py-2 text-sm font-bold text-destructive">
          <Square className="h-4 w-4" /> Stop tracking
        </button>
      )}
      {message && <span className="text-xs font-medium text-muted-foreground">{message}</span>}
    </div>
  );
}

export function NavigationLinks({
  resourceType,
  resourceId,
}: {
  resourceType: "order" | "ride";
  resourceId: string;
}) {
  const [links, setLinks] = useState<Array<{ address: string; googleMapsUrl: string; appleMapsUrl: string }> | null>(null);
  const load = () =>
    void customFetch<{ legs: Array<{ address: string; googleMapsUrl: string; appleMapsUrl: string }> }>(
      `/api/tracking/${resourceType}/${encodeURIComponent(resourceId)}/navigation`,
    )
      .then((result) => setLinks(result.legs))
      .catch(() => setLinks([]));
  return (
    <div className="mt-3">
      <button type="button" onClick={load} className="inline-flex items-center gap-2 rounded-lg border border-border px-3 py-2 text-sm font-bold">
        <Navigation className="h-4 w-4" /> Navigate
      </button>
      {links?.map((leg) => (
        <div key={`${leg.address}-${leg.googleMapsUrl}`} className="mt-2 text-xs font-medium">
          <span className="mr-2">{leg.address}</span>
          <a className="mr-2 text-primary underline" href={leg.googleMapsUrl} target="_blank" rel="noreferrer">Google</a>
          <a className="text-primary underline" href={leg.appleMapsUrl} target="_blank" rel="noreferrer">Apple</a>
        </div>
      ))}
      {links?.length === 0 && <p className="mt-2 text-xs text-muted-foreground">Navigation unavailable until this job is assigned and mapped.</p>}
    </div>
  );
}