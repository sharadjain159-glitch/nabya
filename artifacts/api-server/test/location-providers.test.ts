import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import {
  searchAustralianPlaces,
} from "../src/lib/location-providers";

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

function jsonResponse(value: unknown) {
  return new Response(JSON.stringify(value), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

test("ranks exact Australian point addresses above broader streets and localities", async () => {
  globalThis.fetch = async () =>
    jsonResponse({
      candidates: [
        {
          address:
            "Collett Parade, Parramatta, Sydney, New South Wales, 2150",
          score: 100,
          location: { x: 151.0228133, y: -33.8057677 },
          attributes: {
            Addr_type: "StreetName",
            StAddr: "Collett Parade",
            City: "Sydney",
            RegionAbbr: "NSW",
            Postal: "2150",
          },
        },
        {
          address:
            "12 Collett Parade, Parramatta, Sydney, New South Wales, 2150",
          score: 100,
          location: { x: 151.02336643777, y: -33.805638041257 },
          attributes: {
            Addr_type: "PointAddress",
            StAddr: "12 Collett Parade",
            City: "Sydney",
            RegionAbbr: "NSW",
            Postal: "2150",
          },
        },
      ],
    });

  const results = await searchAustralianPlaces(
    "12 Collett Parade, Parramatta NSW 2150",
  );
  assert.equal(results[0]?.matchType, "street_address");
  assert.equal(results[0]?.confidence, "high");
  assert.equal(
    results[0]?.address,
    "12 Collett Parade, Parramatta, Sydney, New South Wales, 2150",
  );
  assert.deepEqual(
    {
      latitude: results[0]?.latitude,
      longitude: results[0]?.longitude,
      jurisdictionCode: results[0]?.jurisdictionCode,
    },
    {
      latitude: -33.805638041257,
      longitude: 151.02336643777,
      jurisdictionCode: "NSW",
    },
  );
});

test("falls back without inventing precision when the primary provider is unavailable", async () => {
  let request = 0;
  globalThis.fetch = async () => {
    request += 1;
    if (request === 1) throw new Error("ArcGIS unavailable");
    if (request === 2) {
      return jsonResponse({
        features: [
          {
            geometry: { coordinates: [151.6903208, -32.981652] },
            properties: {
              countrycode: "AU",
              state: "New South Wales",
              postcode: "2290",
              city: "Newcastle",
              name: "Sydney Street",
              osm_key: "highway",
              osm_value: "tertiary",
            },
          },
        ],
      });
    }
    return jsonResponse([]);
  };

  const [result] = await searchAustralianPlaces(
    "3 Sydney St, Gateshead NSW 2290",
  );
  assert.ok(result);
  assert.equal(result.provider, "photon");
  assert.equal(result.matchType, "locality");
  assert.notEqual(result.confidence, "high");
  assert.equal(result.address.includes("3 Sydney"), false);
});

test("classifies named Australian destinations as venues", async () => {
  globalThis.fetch = async () =>
    jsonResponse({
      candidates: [
        {
          address: "Lake Macquarie Private Hospital",
          score: 100,
          location: { x: 151.691731, y: -32.981257 },
          attributes: {
            Addr_type: "POI",
            PlaceName: "Lake Macquarie Private Hospital",
            StAddr: "3 Sydney Street",
            Nbrhd: "Gateshead",
            City: "Newcastle",
            RegionAbbr: "NSW",
            Postal: "2290",
          },
        },
      ],
    });
  const [result] = await searchAustralianPlaces(
    "Lake Macquarie Private Hospital, Gateshead NSW",
  );
  assert.equal(result.matchType, "venue");
  assert.equal(result.confidence, "high");
  assert.equal(
    result.address,
    "Lake Macquarie Private Hospital, 3 Sydney Street, Gateshead, Newcastle, NSW, 2290, Australia",
  );
});