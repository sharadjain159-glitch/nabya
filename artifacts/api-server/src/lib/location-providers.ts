import supportContact from "../../../../lib/shared/support-contact.json";
/**
 * Development-safe, keyless location providers used by Phase 4.
 *
 * Nominatim and OSRM are public services with fair-use limits. Callers must
 * cache results at the transaction boundary and must not use these helpers as
 * a continuous location stream.
 */

export type AustralianJurisdiction =
  | "NSW"
  | "VIC"
  | "QLD"
  | "WA"
  | "SA"
  | "TAS"
  | "ACT"
  | "NT";

export type GeoPoint = {
  latitude: number;
  longitude: number;
  jurisdictionCode: AustralianJurisdiction;
};

export type StoredLocation = GeoPoint & {
  address: string;
  source: "manual" | "device" | "geocoded";
};

export type AustralianPlaceSuggestion = StoredLocation & {
  provider: "arcgis" | "photon" | "nominatim";
  confidence: "high" | "medium" | "low";
  matchType:
    | "building"
    | "street_address"
    | "interpolation"
    | "venue"
    | "street"
    | "locality";
};

export type RouteEstimate = {
  provider: "osrm";
  distanceMeters: number;
  durationSeconds: number;
  geometry: {
    type: "LineString";
    coordinates: Array<[number, number]>;
  } | null;
};

export class LocationProviderUnavailableError extends Error {
  readonly provider: "arcgis" | "photon" | "nominatim" | "osrm";

  constructor(
    provider: "arcgis" | "photon" | "nominatim" | "osrm",
    cause?: unknown,
  ) {
    super(`${provider} location service is unavailable`);
    this.name = "LocationProviderUnavailableError";
    this.provider = provider;
    this.cause = cause;
  }
}

const REQUEST_TIMEOUT_MS = 8_000;
const USER_AGENT =
  process.env.NABYA_GEO_USER_AGENT ??
  `NABYA/Phase-4 (${supportContact.email})`;

/**
 * These are deliberately conservative land-area envelopes. They reject
 * overseas points and all non-Australian hemispheres without claiming that a
 * point inside an envelope is a street-level address. Nominatim validation
 * remains authoritative for geocoded addresses.
 */
const JURISDICTION_ENVELOPES: Record<
  AustralianJurisdiction,
  { minLatitude: number; maxLatitude: number; minLongitude: number; maxLongitude: number }
> = {
  NSW: { minLatitude: -37.6, maxLatitude: -28.0, minLongitude: 140.8, maxLongitude: 153.7 },
  VIC: { minLatitude: -39.3, maxLatitude: -33.8, minLongitude: 140.8, maxLongitude: 150.1 },
  QLD: { minLatitude: -29.3, maxLatitude: -9.8, minLongitude: 137.8, maxLongitude: 154.5 },
  WA: { minLatitude: -35.3, maxLatitude: -13.0, minLongitude: 112.5, maxLongitude: 129.1 },
  SA: { minLatitude: -38.2, maxLatitude: -25.8, minLongitude: 128.8, maxLongitude: 141.1 },
  TAS: { minLatitude: -44.2, maxLatitude: -39.2, minLongitude: 143.7, maxLongitude: 148.6 },
  ACT: { minLatitude: -35.95, maxLatitude: -35.05, minLongitude: 148.7, maxLongitude: 149.4 },
  NT: { minLatitude: -26.2, maxLatitude: -9.8, minLongitude: 129.0, maxLongitude: 138.1 },
};

const JURISDICTION_NAMES: Record<string, AustralianJurisdiction> = {
  nsw: "NSW",
  "new south wales": "NSW",
  vic: "VIC",
  victoria: "VIC",
  qld: "QLD",
  queensland: "QLD",
  wa: "WA",
  "western australia": "WA",
  sa: "SA",
  "south australia": "SA",
  tas: "TAS",
  tasmania: "TAS",
  act: "ACT",
  "australian capital territory": "ACT",
  nt: "NT",
  "northern territory": "NT",
};

function finiteCoordinate(value: number) {
  return Number.isFinite(value);
}

export function isAustralianCoordinate(latitude: number, longitude: number) {
  if (
    !finiteCoordinate(latitude) ||
    !finiteCoordinate(longitude) ||
    latitude < -44.5 ||
    latitude > -9 ||
    longitude < 112 ||
    longitude > 155
  ) {
    return false;
  }
  return Object.values(JURISDICTION_ENVELOPES).some(
    (envelope) =>
      latitude >= envelope.minLatitude &&
      latitude <= envelope.maxLatitude &&
      longitude >= envelope.minLongitude &&
      longitude <= envelope.maxLongitude,
  );
}

export function jurisdictionFromState(value: unknown): AustralianJurisdiction | null {
  if (typeof value !== "string") return null;
  const normalized = value.trim().toLowerCase().replace(/\s+/g, " ");
  return JURISDICTION_NAMES[normalized] ?? null;
}

export function assertAustralianCoordinate(
  latitude: number,
  longitude: number,
): GeoPoint {
  if (!isAustralianCoordinate(latitude, longitude)) {
    throw new Error("Coordinates must be within an Australian state or territory");
  }
  // Supplied/device points do not have enough information to select a state
  // reliably at borders. The caller should use a geocoded jurisdiction when
  // it needs a state-scoped compliance decision.
  const jurisdictionCode =
    (Object.entries(JURISDICTION_ENVELOPES).find(([, envelope]) =>
      latitude >= envelope.minLatitude &&
      latitude <= envelope.maxLatitude &&
      longitude >= envelope.minLongitude &&
      longitude <= envelope.maxLongitude,
    )?.[0] as AustralianJurisdiction | undefined) ?? "NSW";
  return { latitude, longitude, jurisdictionCode };
}

type RankedPlace = AustralianPlaceSuggestion & { score: number };

function normalizeSearchText(value: string) {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function classifyPlace(
  type: string | undefined,
  hasHouseNumber: boolean,
  isVenue: boolean,
): AustralianPlaceSuggestion["matchType"] {
  const normalized = type?.toLowerCase() ?? "";
  if (normalized.includes("interpolation")) return "interpolation";
  if (hasHouseNumber && (normalized === "house" || normalized === "building")) {
    return "building";
  }
  if (hasHouseNumber) return "street_address";
  if (isVenue) return "venue";
  if (["road", "street", "residential"].includes(normalized)) return "street";
  return "locality";
}

function placeScore(
  query: string,
  candidate: {
    address: string;
    houseNumber?: string;
    postcode?: string;
    street?: string;
    name?: string;
    matchType: AustralianPlaceSuggestion["matchType"];
  },
) {
  const normalizedQuery = normalizeSearchText(query);
  const normalizedAddress = normalizeSearchText(candidate.address);
  const queryHouse = query.match(/^\s*(\d+[a-z]?)/i)?.[1]?.toLowerCase();
  const queryPostcode = query.match(/\b(\d{4})\b/)?.[1];
  const queryTokens = normalizedQuery.split(" ").filter(Boolean);
  const matchedTokens = queryTokens.filter((token) =>
    normalizedAddress.split(" ").includes(token),
  ).length;
  let score = queryTokens.length
    ? (matchedTokens / queryTokens.length) * 45
    : 0;
  if (normalizedAddress === normalizedQuery) score += 40;
  if (queryHouse) {
    score += candidate.houseNumber?.toLowerCase() === queryHouse ? 45 : -35;
  }
  if (queryPostcode) {
    score += candidate.postcode === queryPostcode ? 30 : -25;
  }
  if (
    candidate.street &&
    normalizedQuery.includes(normalizeSearchText(candidate.street))
  ) {
    score += 20;
  }
  if (
    candidate.name &&
    normalizedQuery.includes(normalizeSearchText(candidate.name))
  ) {
    score += 25;
  }
  score += {
    building: 30,
    street_address: 25,
    interpolation: 12,
    venue: 20,
    street: -5,
    locality: -35,
  }[candidate.matchType];
  return score;
}

function confidenceForScore(score: number): AustralianPlaceSuggestion["confidence"] {
  if (score >= 90) return "high";
  if (score >= 45) return "medium";
  return "low";
}

function parseNominatimResult(value: unknown, query = ""): RankedPlace {
  if (!value || typeof value !== "object") {
    throw new Error("Nominatim returned an invalid result");
  }
  const result = value as {
    lat?: string;
    lon?: string;
    display_name?: string;
    type?: string;
    addresstype?: string;
    class?: string;
    category?: string;
    address?: {
      country_code?: string;
      state?: string;
      state_code?: string;
      house_number?: string;
      road?: string;
      postcode?: string;
      amenity?: string;
      tourism?: string;
      shop?: string;
      leisure?: string;
      healthcare?: string;
    };
  };
  const latitude = Number(result.lat);
  const longitude = Number(result.lon);
  const countryCode = result.address?.country_code?.toLowerCase();
  const jurisdictionCode = jurisdictionFromState(result.address?.state_code) ??
    jurisdictionFromState(result.address?.state);
  if (
    countryCode !== "au" ||
    !jurisdictionCode ||
    !result.display_name ||
    !isAustralianCoordinate(latitude, longitude)
  ) {
    throw new Error("Nominatim result is not a valid Australian location");
  }
  const isVenue =
    [result.class, result.category].some((value) =>
      ["amenity", "tourism", "shop", "leisure", "healthcare"].includes(
        value ?? "",
      ),
    ) ||
    ["hospital", "clinic", "doctors", "pharmacy"].includes(result.type ?? "");
  const venueName =
    result.address?.amenity ??
    result.address?.healthcare ??
    result.address?.tourism ??
    result.address?.shop ??
    result.address?.leisure;
  const matchType = classifyPlace(
    result.addresstype ?? result.type,
    Boolean(result.address?.house_number),
    isVenue,
  );
  const score = placeScore(query, {
    address: result.display_name,
    houseNumber: result.address?.house_number,
    postcode: result.address?.postcode,
    street: result.address?.road,
    name: isVenue ? venueName ?? result.display_name.split(",")[0] : undefined,
    matchType,
  });
  return {
    address: result.display_name,
    latitude,
    longitude,
    jurisdictionCode,
    source: "geocoded",
    provider: "nominatim",
    confidence: confidenceForScore(score),
    matchType,
    score,
  };
}

function parsePhotonFeature(value: unknown, query: string): RankedPlace {
  if (!value || typeof value !== "object") {
    throw new Error("Photon returned an invalid result");
  }
  const feature = value as {
    geometry?: { coordinates?: unknown[] };
    properties?: Record<string, unknown>;
  };
  const coordinates = feature.geometry?.coordinates;
  const properties = feature.properties ?? {};
  const longitude = Number(coordinates?.[0]);
  const latitude = Number(coordinates?.[1]);
  const countryCode = String(properties.countrycode ?? "").toLowerCase();
  const jurisdictionCode = jurisdictionFromState(properties.state);
  if (
    countryCode !== "au" ||
    !jurisdictionCode ||
    !isAustralianCoordinate(latitude, longitude)
  ) {
    throw new Error("Photon result is not a valid Australian location");
  }
  const name = typeof properties.name === "string" ? properties.name : undefined;
  const houseNumber =
    typeof properties.housenumber === "string"
      ? properties.housenumber
      : undefined;
  const street =
    typeof properties.street === "string" ? properties.street : undefined;
  const postcode =
    typeof properties.postcode === "string" ? properties.postcode : undefined;
  const locality = [
    properties.district,
    properties.city,
    properties.county,
    properties.state,
    postcode,
    properties.country,
  ].filter((part): part is string => typeof part === "string" && part.length > 0);
  const firstLine = [houseNumber, street].filter(Boolean).join(" ") || name;
  const address = [firstLine, ...locality]
    .filter((part, index, values) => part && values.indexOf(part) === index)
    .join(", ");
  if (!address) throw new Error("Photon result has no canonical address");
  const osmKey =
    typeof properties.osm_key === "string" ? properties.osm_key : undefined;
  const osmValue =
    typeof properties.osm_value === "string" ? properties.osm_value : undefined;
  const isVenue =
    Boolean(name) &&
    ["amenity", "tourism", "shop", "leisure", "healthcare"].includes(
      osmKey ?? "",
    );
  const matchType = classifyPlace(
    osmValue,
    Boolean(houseNumber),
    isVenue,
  );
  const score = placeScore(query, {
    address,
    houseNumber,
    postcode,
    street,
    name,
    matchType,
  });
  return {
    address,
    latitude,
    longitude,
    jurisdictionCode,
    source: "geocoded",
    provider: "photon",
    confidence: confidenceForScore(score),
    matchType,
    score,
  };
}

function parseArcgisCandidate(value: unknown, query: string): RankedPlace {
  if (!value || typeof value !== "object") {
    throw new Error("ArcGIS returned an invalid result");
  }
  const candidate = value as {
    address?: string;
    score?: number;
    location?: { x?: number; y?: number };
    attributes?: Record<string, unknown>;
  };
  const attributes = candidate.attributes ?? {};
  const longitude = Number(candidate.location?.x);
  const latitude = Number(candidate.location?.y);
  const jurisdictionCode = jurisdictionFromState(attributes.RegionAbbr);
  if (
    !candidate.address ||
    !jurisdictionCode ||
    !isAustralianCoordinate(latitude, longitude)
  ) {
    throw new Error("ArcGIS result is not a valid Australian location");
  }
  const addressType = String(attributes.Addr_type ?? "");
  const canonicalAddress =
    addressType === "POI" && !candidate.address.includes(",")
      ? [
          candidate.address,
          attributes.StAddr,
          attributes.Nbrhd,
          attributes.City,
          attributes.RegionAbbr,
          attributes.Postal,
          "Australia",
        ]
          .filter(
            (part, index, values) =>
              typeof part === "string" &&
              part.length > 0 &&
              values.indexOf(part) === index,
          )
          .join(", ")
      : candidate.address;
  const houseNumber = String(attributes.StAddr ?? "").match(
    /^\s*(\d+[a-z]?)/i,
  )?.[1];
  const street = String(attributes.StAddr ?? "").replace(
    /^\s*\d+[a-z]?\s+/i,
    "",
  );
  const postcode =
    typeof attributes.Postal === "string" ? attributes.Postal : undefined;
  const name =
    typeof attributes.PlaceName === "string" && attributes.PlaceName
      ? attributes.PlaceName
      : undefined;
  const matchType: AustralianPlaceSuggestion["matchType"] =
    addressType === "PointAddress"
      ? "street_address"
      : addressType === "StreetAddress"
        ? "interpolation"
        : ["POI", "Locality"].includes(addressType) && name
          ? "venue"
          : addressType === "StreetName"
            ? "street"
            : "locality";
  const score =
    placeScore(query, {
      address: canonicalAddress,
      houseNumber,
      postcode,
      street,
      name,
      matchType,
    }) + (Number(candidate.score) >= 95 ? 25 : 0);
  return {
    address: canonicalAddress,
    latitude,
    longitude,
    jurisdictionCode,
    source: "geocoded",
    provider: "arcgis",
    confidence: confidenceForScore(score),
    matchType,
    score,
  };
}

async function fetchJson(
  url: string,
  provider: "arcgis" | "photon" | "nominatim" | "osrm",
) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const response = await fetch(url, {
      headers: { Accept: "application/json", "User-Agent": USER_AGENT },
      signal: controller.signal,
    });
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`);
    }
    return await response.json() as unknown;
  } catch (error) {
    throw new LocationProviderUnavailableError(provider, error);
  } finally {
    clearTimeout(timeout);
  }
}

export async function geocodeAustralianAddress(address: string): Promise<StoredLocation> {
  const [best] = await searchAustralianPlaces(address, 1);
  if (!best) {
    throw new LocationProviderUnavailableError("nominatim", "No Australian result");
  }
  return best;
}

async function searchPhoton(query: string, limit: number) {
  const params = new URLSearchParams({
    q: query,
    limit: String(Math.min(limit * 2, 20)),
    lang: "en",
    bbox: "112,-44.5,155,-9",
  });
  const response = await fetchJson(
    `https://photon.komoot.io/api/?${params.toString()}`,
    "photon",
  );
  const features =
    response && typeof response === "object"
      ? (response as { features?: unknown[] }).features
      : undefined;
  if (!Array.isArray(features)) {
    throw new LocationProviderUnavailableError("photon", "Invalid search response");
  }
  return features.flatMap((feature) => {
    try {
      return [parsePhotonFeature(feature, query)];
    } catch {
      return [];
    }
  });
}

async function searchArcgis(query: string, limit: number) {
  const params = new URLSearchParams({
    SingleLine: query,
    sourceCountry: "AUS",
    maxLocations: String(Math.min(limit * 2, 20)),
    outFields:
      "Match_addr,Addr_type,StAddr,Nbrhd,City,RegionAbbr,Postal,PlaceName",
    f: "json",
  });
  const response = await fetchJson(
    `https://geocode.arcgis.com/arcgis/rest/services/World/GeocodeServer/findAddressCandidates?${params.toString()}`,
    "arcgis",
  );
  const candidates =
    response && typeof response === "object"
      ? (response as {
          candidates?: unknown[];
          error?: { message?: string };
        }).candidates
      : undefined;
  if (!Array.isArray(candidates)) {
    throw new LocationProviderUnavailableError(
      "arcgis",
      "Invalid search response",
    );
  }
  return candidates.flatMap((candidate) => {
    try {
      return [parseArcgisCandidate(candidate, query)];
    } catch {
      return [];
    }
  });
}

async function searchNominatim(query: string, limit: number) {
  const params = new URLSearchParams({
    q: query,
    format: "jsonv2",
    addressdetails: "1",
    limit: String(Math.min(limit * 2, 20)),
    countrycodes: "au",
    dedupe: "1",
  });
  const response = await fetchJson(
    `https://nominatim.openstreetmap.org/search?${params.toString()}`,
    "nominatim",
  );
  if (!Array.isArray(response)) {
    throw new LocationProviderUnavailableError("nominatim", "Invalid search response");
  }
  return response.flatMap((result) => {
    try {
      return [parseNominatimResult(result, query)];
    } catch {
      return [];
    }
  });
}

export async function searchAustralianPlaces(
  address: string,
  limit = 6,
): Promise<AustralianPlaceSuggestion[]> {
  const query = address.trim();
  if (query.length < 3) return [];
  let candidates: RankedPlace[] = [];
  try {
    candidates = await searchArcgis(query, limit);
  } catch {
    candidates = [];
  }
  if (candidates.length === 0) {
    try {
      candidates = await searchPhoton(query, limit);
    } catch {
      candidates = [];
    }
  }
  if (
    candidates.length === 0 ||
    !candidates.some(({ confidence }) => confidence === "high")
  ) {
    try {
      candidates.push(...(await searchNominatim(query, limit)));
    } catch (error) {
      if (candidates.length === 0) {
        throw new LocationProviderUnavailableError("nominatim", error);
      }
    }
  }
  const unique = new Map<string, RankedPlace>();
  for (const candidate of candidates) {
    const key = `${normalizeSearchText(candidate.address)}:${candidate.latitude.toFixed(5)}:${candidate.longitude.toFixed(5)}`;
    const current = unique.get(key);
    if (!current || candidate.score > current.score) unique.set(key, candidate);
  }
  return [...unique.values()]
    .sort((a, b) => b.score - a.score)
    .slice(0, Math.max(1, Math.min(limit, 10)))
    .map(({ score: _score, ...candidate }) => candidate);
}

export async function reverseGeocodeAustralianPoint(
  latitude: number,
  longitude: number,
): Promise<StoredLocation> {
  assertAustralianCoordinate(latitude, longitude);
  const params = new URLSearchParams({
    lat: String(latitude),
    lon: String(longitude),
    format: "jsonv2",
    addressdetails: "1",
    zoom: "18",
  });
  const response = await fetchJson(
    `https://nominatim.openstreetmap.org/reverse?${params.toString()}`,
    "nominatim",
  );
  const { score: _score, provider: _provider, confidence: _confidence, matchType: _matchType, ...location } =
    parseNominatimResult(response);
  return location;
}

export async function calculateRoute(
  from: GeoPoint,
  to: GeoPoint,
): Promise<RouteEstimate> {
  assertAustralianCoordinate(from.latitude, from.longitude);
  assertAustralianCoordinate(to.latitude, to.longitude);
  const response = await fetchJson(
    `https://router.project-osrm.org/route/v1/driving/${from.longitude},${from.latitude};${to.longitude},${to.latitude}?overview=full&geometries=geojson`,
    "osrm",
  );
  if (
    !response ||
    typeof response !== "object" ||
    (response as { code?: unknown }).code !== "Ok"
  ) {
    throw new LocationProviderUnavailableError("osrm", "No route");
  }
  const route = (response as {
    routes?: Array<{
      distance?: number;
      duration?: number;
      geometry?: { type?: unknown; coordinates?: unknown };
    }>;
  }).routes?.[0];
  const distanceMeters = route?.distance;
  const durationSeconds = route?.duration;
  if (
    distanceMeters === undefined ||
    durationSeconds === undefined ||
    !Number.isFinite(distanceMeters) ||
    !Number.isFinite(durationSeconds) ||
    distanceMeters < 0 ||
    durationSeconds < 0
  ) {
    throw new LocationProviderUnavailableError("osrm", "Invalid route response");
  }
  return {
    provider: "osrm",
    distanceMeters,
    durationSeconds,
    geometry:
      route?.geometry?.type === "LineString" &&
      Array.isArray(route.geometry.coordinates)
        ? {
            type: "LineString",
            coordinates: route.geometry.coordinates.flatMap((coordinate) =>
              Array.isArray(coordinate) &&
              coordinate.length >= 2 &&
              Number.isFinite(coordinate[0]) &&
              Number.isFinite(coordinate[1])
                ? [[Number(coordinate[0]), Number(coordinate[1])] as [number, number]]
                : [],
            ),
          }
        : null,
  };
}

export function straightLineDistanceMeters(from: GeoPoint, to: GeoPoint) {
  const earthRadiusMeters = 6_371_000;
  const toRadians = (degrees: number) => (degrees * Math.PI) / 180;
  const dLatitude = toRadians(to.latitude - from.latitude);
  const dLongitude = toRadians(to.longitude - from.longitude);
  const latitude1 = toRadians(from.latitude);
  const latitude2 = toRadians(to.latitude);
  const a =
    Math.sin(dLatitude / 2) ** 2 +
    Math.sin(dLongitude / 2) ** 2 * Math.cos(latitude1) * Math.cos(latitude2);
  return 2 * earthRadiusMeters * Math.asin(Math.sqrt(a));
}