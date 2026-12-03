import { test } from "node:test";
import assert from "node:assert/strict";
import { assertCoveredLocations, laundryPilot, type ProviderCoverage } from "../src/lib/pilot-coverage";

// Synthetic boundary/identity for pure tests ONLY. Not operational configuration.
const area: ProviderCoverage = {
  providerId: "test-fixture-only", approvedProfileUpdatedAt: "2026-01-01T00:00:00Z",
  approvalReviewId: "fixture-review", approvedServiceArea: "test-only",
  expiresAt: "2099-01-01T00:00:00Z", postcodes: ["2000"],
  polygon: [[151, -34], [152, -34], [152, -33], [151, -33], [151, -34]],
};
const point = { address: "server-resolved test address", latitude: -33.5,
  longitude: 151.5, jurisdictionCode: "NSW" as const, source: "geocoded" as const, postcode: "2000" };
test("laundry pilot has no assumed providers, postcodes or activated coverage", () => {
  assert.equal(laundryPilot.active, false); assert.deepEqual(laundryPilot.providers, []);
  assert.throws(() => assertCoveredLocations(laundryPilot, area, [point, point]), /pilot not activated/);
});
test("pickup AND return require verified postcode, NSW and provider polygon", () => {
  const pilot = { ...laundryPilot, jurisdiction: "NSW", active: true, regionBoundary: area.polygon, regionEvidenceReference: "test-only" };
  assert.doesNotThrow(() => assertCoveredLocations(pilot, area, [point, point]));
  for (const bad of [{...point, postcode: undefined}, {...point, postcode: "9999"},
    {...point, longitude: 153}, {...point, jurisdictionCode: "VIC" as const}]) {
    assert.throws(() => assertCoveredLocations(pilot, area, [point, bad]));
    assert.throws(() => assertCoveredLocations(pilot, area, [bad, point]));
  }
  assert.throws(() => assertCoveredLocations(pilot, undefined, [point, point]));
  assert.throws(() => assertCoveredLocations(pilot, {...area, expiresAt: "invalid"}, [point, point]));
  assert.throws(() => assertCoveredLocations(pilot, {...area, polygon: []}, [point, point]));
});

test("national Laundry accepts verified Victorian pickup and return without an NSW regional boundary", () => {
  const national = { ...laundryPilot, active: true, jurisdiction: "AU", regionBoundary: [], regionEvidenceReference: "" };
  const melbourne = { ...point, latitude: -37.8, longitude: 144.95, jurisdictionCode: "VIC" as const, postcode: "3000" };
  const victoria = { ...area, jurisdictions: ["VIC" as const], postcodes: ["3000"], polygon: [[144,-39],[146,-39],[146,-37],[144,-37],[144,-39]] as Array<[number,number]> };
  assert.doesNotThrow(() => assertCoveredLocations(national, victoria, [melbourne, melbourne]));
  assert.throws(() => assertCoveredLocations(national, { ...victoria, jurisdictions: [] }, [melbourne, melbourne]));
  assert.throws(() => assertCoveredLocations(national, victoria, [melbourne, { ...melbourne, jurisdictionCode: "NSW" }]));
  assert.throws(() => assertCoveredLocations(national, victoria, [melbourne, point]));
  assert.throws(() => assertCoveredLocations(national, { ...victoria, polygon: [] }, [melbourne, melbourne]));
  assert.throws(() => assertCoveredLocations(national, { ...victoria, expiresAt: "2020-01-01" }, [melbourne, melbourne]));
});
