import React, { useEffect, useId, useRef, useState } from "react";
import { LocateFixed, MapPin, Search } from "lucide-react";
import { customFetch } from "@workspace/api-client-react";

export type LocationValue = {
  address: string;
  latitude: number | null;
  longitude: number | null;
  jurisdictionCode: "NSW" | "VIC" | "QLD" | "WA" | "SA" | "TAS" | "ACT" | "NT" | null;
  source: "manual" | "device" | "geocoded";
  provider?: "arcgis" | "photon" | "nominatim";
  confidence?: "high" | "medium" | "low";
  matchType?: "building" | "street_address" | "interpolation" | "venue" | "street" | "locality";
};

type LocationInputProps = {
  label: string;
  value: LocationValue;
  onChange: (value: LocationValue) => void;
  placeholder?: string;
  required?: boolean;
};

type ProviderLocation = {
  address: string;
  latitude: number;
  longitude: number;
  jurisdictionCode: NonNullable<LocationValue["jurisdictionCode"]>;
  source: "geocoded" | "device" | "manual";
  provider?: "photon" | "nominatim";
  confidence?: "high" | "medium" | "low";
  matchType?: LocationValue["matchType"];
};

type PlaceSearchResponse = {
  query: string;
  suggestions: Array<Required<Pick<LocationValue, "address" | "latitude" | "longitude" | "jurisdictionCode">> & {
    provider: "arcgis" | "photon" | "nominatim";
    confidence: "high" | "medium" | "low";
    matchType: NonNullable<LocationValue["matchType"]>;
    source: "geocoded";
  }>;
};

export function emptyLocation(address = ""): LocationValue {
  return {
    address,
    latitude: null,
    longitude: null,
    jurisdictionCode: null,
    source: "manual",
  };
}

export function LocationInput({
  label,
  value,
  onChange,
  placeholder = "Enter an Australian address",
  required = true,
}: LocationInputProps) {
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [suggestions, setSuggestions] = useState<PlaceSearchResponse["suggestions"]>([]);
  const [open, setOpen] = useState(false);
  const requestSequence = useRef(0);
  const listId = useId();
  const container = useRef<HTMLDivElement>(null);
  const searchTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const dismissSuggestions = () => {
    if (searchTimer.current) clearTimeout(searchTimer.current);
    requestSequence.current += 1;
    setOpen(false);
    setBusy(false);
  };

  const searchPlaces = async (query: string) => {
    const trimmed = query.trim();
    if (trimmed.length < 3) {
      setSuggestions([]);
      setOpen(false);
      return;
    }
    const sequence = ++requestSequence.current;
    setBusy(true);
    setMessage(null);
    try {
      const result = await customFetch<PlaceSearchResponse>(
        `/api/location/search?q=${encodeURIComponent(trimmed)}&limit=6`,
      );
      if (sequence !== requestSequence.current) return;
      setSuggestions(result.suggestions);
      setOpen(result.suggestions.length > 0 && Boolean(container.current?.contains(document.activeElement)));
      if (result.suggestions.length === 0) {
        setMessage("No exact Australian address or place was found. Keep editing or enter it manually.");
      }
    } catch (error) {
      if (sequence !== requestSequence.current) return;
      setSuggestions([]);
      setOpen(false);
      setMessage(
        error instanceof Error
          ? `${error.message}. Keep editing the address manually.`
          : "Address search is unavailable. Keep editing the address manually.",
      );
    } finally {
      if (sequence === requestSequence.current) setBusy(false);
    }
  };

  useEffect(() => {
    if (
      value.source !== "manual" ||
      value.latitude != null ||
      value.address.trim().length < 3
    ) {
      return;
    }
    searchTimer.current = setTimeout(() => {
      void searchPlaces(value.address);
    }, 350);
    return () => { if (searchTimer.current) clearTimeout(searchTimer.current); };
  }, [value.address, value.latitude, value.source]);

  const chooseSuggestion = (suggestion: PlaceSearchResponse["suggestions"][number]) => {
    requestSequence.current += 1;
    onChange(suggestion);
    setSuggestions([]);
    setOpen(false);
    setMessage(
      suggestion.confidence === "low"
        ? "This is a broader match. Confirm the canonical address or edit it before continuing."
        : null,
    );
  };

  const useDeviceLocation = () => {
    if (!navigator.geolocation) {
      setMessage("Device location is unavailable. Enter an address manually.");
      return;
    }
    setBusy(true);
    setMessage(null);
    navigator.geolocation.getCurrentPosition(
      async ({ coords }) => {
        try {
          const result = await customFetch<ProviderLocation>(
            "/api/location/reverse-geocode",
            {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                latitude: coords.latitude,
                longitude: coords.longitude,
              }),
            },
          );
          onChange({
            ...value,
            ...result,
            latitude: coords.latitude,
            longitude: coords.longitude,
            source: "device",
          });
        } catch {
          setMessage(
            "We could not resolve that device position. Enter an address manually.",
          );
        } finally {
          setBusy(false);
        }
      },
      (error) => {
        setBusy(false);
        setMessage(
          error.code === error.PERMISSION_DENIED
            ? "Location permission was denied. Your manual address remains editable."
            : "Device location is unavailable. Enter an address manually.",
        );
      },
      { enableHighAccuracy: true, maximumAge: 0, timeout: 10_000 },
    );
  };

  return (
    <div ref={container} className="block min-w-0 flex-1 text-sm font-bold"
      onBlur={(event) => { if (!event.currentTarget.contains(event.relatedTarget)) dismissSuggestions(); }}
      onKeyDown={(event) => { if (event.key === "Escape") { event.preventDefault(); dismissSuggestions(); } }}
    >
      <label htmlFor={`${listId}-input`}>{label}</label>
      <div className="relative mt-2">
        <div className="flex gap-2">
        <input
          id={`${listId}-input`}
          required={required}
          value={value.address}
          role="combobox"
          aria-autocomplete="list"
          aria-controls={listId}
          aria-expanded={open}
          autoComplete="off"
          onFocus={() => suggestions.length > 0 && setOpen(true)}
          onChange={(event) => {
            setMessage(null);
            onChange({
              ...value,
              address: event.target.value,
              latitude: null,
              longitude: null,
              jurisdictionCode: null,
              source: "manual",
              provider: undefined,
              confidence: undefined,
              matchType: undefined,
            });
          }}
          placeholder={placeholder}
          className="min-w-0 flex-1 rounded-xl border border-border bg-background px-4 py-3 font-medium"
        />
        <button
          type="button"
          title="Look up this Australian address"
          onClick={() => void searchPlaces(value.address)}
          disabled={busy}
          className="rounded-xl border border-border px-3 text-primary hover:bg-muted disabled:opacity-50"
        >
          <Search className="h-5 w-5" />
        </button>
        <button
          type="button"
          title="Use device location once"
          onClick={useDeviceLocation}
          disabled={busy}
          className="rounded-xl border border-border px-3 text-primary hover:bg-muted disabled:opacity-50"
        >
          <LocateFixed className="h-5 w-5" />
        </button>
        </div>
        {open && (
          <ul
            id={listId}
            role="listbox"
            className="absolute z-30 mt-2 max-h-80 w-full overflow-y-auto rounded-xl border border-border bg-background p-1 shadow-xl"
          >
            {suggestions.map((suggestion, index) => (
              <li key={`${suggestion.provider}-${suggestion.latitude}-${suggestion.longitude}-${index}`}>
                <button
                  type="button"
                  role="option"
                  aria-selected="false"
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => chooseSuggestion(suggestion)}
                  className="flex w-full gap-3 rounded-lg px-3 py-3 text-left hover:bg-muted focus:bg-muted"
                >
                  <MapPin className="mt-0.5 h-4 w-4 shrink-0 text-primary" />
                  <span className="min-w-0">
                    <span className="block text-sm font-bold">{suggestion.address}</span>
                    <span className="mt-1 block text-xs font-medium text-muted-foreground">
                      {suggestion.matchType.replaceAll("_", " ")}
                      {" · "}
                      {suggestion.confidence} confidence
                    </span>
                  </span>
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
      {message && (
        <span role="status" className="mt-2 block text-xs font-medium text-amber-700">
          {message}
        </span>
      )}
      {value.latitude != null && value.longitude != null && (
        <div className="mt-2 rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-2 text-xs font-medium text-emerald-900">
          <span className="block font-bold">Selected canonical location</span>
          <span className="mt-1 block">{value.address}</span>
          <span className="mt-1 block text-emerald-800">
            {value.jurisdictionCode ?? "Australia"}
            {value.matchType ? ` · ${value.matchType.replaceAll("_", " ")}` : ""}
            {value.confidence ? ` · ${value.confidence} confidence` : ""}
          </span>
          <span className="mt-1 block text-emerald-800">
            Edit the address to choose a different entrance or location.
          </span>
        </div>
      )}
    </div>
  );
}
