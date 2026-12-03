import assert from "node:assert/strict";
import test from "node:test";
import {
  isProductionVisibleOrder,
  isProductionVisibleRide,
} from "../src/routes/marketplace";
import { marketplaceOrders, marketplaceRides } from "@workspace/db";

test("isolates seeded marketplace activity only in production", () => {
  const originalNodeEnv = process.env.NODE_ENV;
  process.env.NODE_ENV = "production";

  try {
    assert.equal(
      isProductionVisibleOrder({
        id: "NBY-DEMO01",
        customerId: "legacy",
        providerId: "rest-harbour",
      } as typeof marketplaceOrders.$inferSelect),
      false,
    );
    assert.equal(
      isProductionVisibleOrder({
        id: "NBY-AUTHENTICATED-DEMO",
        customerId: "user_authenticated",
        providerId: "grocery-market",
      } as typeof marketplaceOrders.$inferSelect),
      false,
    );
    assert.equal(
      isProductionVisibleOrder({
        id: "NBY-AUTHENTICATED-PARCEL",
        customerId: "user_authenticated",
        providerId: "parcel-local",
      } as typeof marketplaceOrders.$inferSelect),
      false,
    );
    assert.equal(
      isProductionVisibleOrder({
        id: "NBY-PERSISTED",
        customerId: "user_authenticated",
        providerId: "approved-provider",
      } as typeof marketplaceOrders.$inferSelect),
      true,
    );

    assert.equal(
      isProductionVisibleRide({
        id: "RIDE-DEMO01",
        customerId: "legacy",
        driver: null,
      } as typeof marketplaceRides.$inferSelect),
      false,
    );
    assert.equal(
      isProductionVisibleRide({
        id: "RIDE-AUTHENTICATED-DEMO",
        customerId: "user_authenticated",
        driver: { id: "driver-maya" },
      } as typeof marketplaceRides.$inferSelect),
      false,
    );
    assert.equal(
      isProductionVisibleRide({
        id: "RIDE-PERSISTED",
        customerId: "user_authenticated",
        driver: { id: "approved-driver" },
      } as typeof marketplaceRides.$inferSelect),
      true,
    );
  } finally {
    process.env.NODE_ENV = originalNodeEnv;
  }
});

test("keeps seeded marketplace activity available to development tests", () => {
  const originalNodeEnv = process.env.NODE_ENV;
  process.env.NODE_ENV = "test";

  try {
    assert.equal(
      isProductionVisibleOrder({
        id: "NBY-DEMO01",
        customerId: "legacy",
        providerId: "rest-harbour",
      } as typeof marketplaceOrders.$inferSelect),
      true,
    );
    assert.equal(
      isProductionVisibleRide({
        id: "RIDE-DEMO01",
        customerId: "legacy",
        driver: { id: "driver-maya" },
      } as typeof marketplaceRides.$inferSelect),
      true,
    );
  } finally {
    process.env.NODE_ENV = originalNodeEnv;
  }
});