import { desc, sql } from "drizzle-orm";
import {
  check,
  index,
  numeric,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
} from "drizzle-orm/pg-core";
import { createInsertSchema } from "drizzle-zod";
import { z } from "zod/v4";

/**
 * A location belongs to a transaction, not to a customer or worker profile.
 * Coordinates are optional because providers and customers may only have
 * supplied an address, and a failed geocode must never be replaced with a
 * guessed point.
 */
export const MARKETPLACE_LOCATION_RESOURCE_TYPES = ["order", "ride"] as const;
export const MARKETPLACE_LOCATION_SOURCES = [
  "manual",
  "device",
  "geocoded",
] as const;
export const MARKETPLACE_TRACKING_STATES = [
  "not_tracking",
  "approaching_pickup",
  "at_pickup",
  "in_transit",
  "approaching_destination",
  "completed",
  "cancelled",
] as const;
export const MARKETPLACE_TRACKING_STALE_AFTER_MS = 2 * 60 * 1000;

export function isMarketplaceTrackingStale(
  recordedAt: Date | null | undefined,
  now = new Date(),
) {
  return (
    !recordedAt ||
    now.getTime() - recordedAt.getTime() > MARKETPLACE_TRACKING_STALE_AFTER_MS
  );
}

export const marketplaceTransactionLocations = pgTable(
  "marketplace_transaction_locations",
  {
    id: text("id").primaryKey(),
    resourceType: text("resource_type").notNull(),
    resourceId: text("resource_id").notNull(),
    locationType: text("location_type").notNull(),
    address: text("address").notNull(),
    jurisdictionCode: text("jurisdiction_code"),
    latitude: numeric("latitude", { precision: 9, scale: 6 }),
    longitude: numeric("longitude", { precision: 9, scale: 6 }),
    source: text("source").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => ({
    resourceLocationUnique: uniqueIndex(
      "marketplace_transaction_locations_resource_type_id_location_type_key",
    ).on(table.resourceType, table.resourceId, table.locationType),
    resourceIdx: index("marketplace_transaction_locations_resource_idx").on(
      table.resourceType,
      table.resourceId,
    ),
    resourceTypeCheck: check(
      "marketplace_transaction_locations_resource_type_check",
      sql`${table.resourceType} in ('order', 'ride')`,
    ),
    sourceCheck: check(
      "marketplace_transaction_locations_source_check",
      sql`${table.source} in ('manual', 'device', 'geocoded')`,
    ),
    coordinatePairCheck: check(
      "marketplace_transaction_locations_coordinate_pair_check",
      sql`(${table.latitude} is null and ${table.longitude} is null) or (${table.latitude} is not null and ${table.longitude} is not null)`,
    ),
    latitudeCheck: check(
      "marketplace_transaction_locations_latitude_check",
      sql`${table.latitude} is null or (${table.latitude} >= -90 and ${table.latitude} <= 90)`,
    ),
    longitudeCheck: check(
      "marketplace_transaction_locations_longitude_check",
      sql`${table.longitude} is null or (${table.longitude} >= -180 and ${table.longitude} <= 180)`,
    ),
  }),
);

/**
 * One row per active transaction. This is intentionally a current snapshot,
 * not an append-only location trail. On completion/cancellation the precise
 * coordinates must be nulled and stoppedAt recorded by the lifecycle route.
 */
export const marketplaceCurrentLiveTracking = pgTable(
  "marketplace_current_live_tracking",
  {
    id: text("id").primaryKey(),
    resourceType: text("resource_type").notNull(),
    resourceId: text("resource_id").notNull(),
    workerType: text("worker_type").notNull(),
    workerId: text("worker_id").notNull(),
    state: text("state").notNull().default("not_tracking"),
    latitude: numeric("latitude", { precision: 9, scale: 6 }),
    longitude: numeric("longitude", { precision: 9, scale: 6 }),
    accuracyMeters: numeric("accuracy_meters", { precision: 8, scale: 2 }),
    recordedAt: timestamp("recorded_at", { withTimezone: true }),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    stoppedAt: timestamp("stopped_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => ({
    resourceUnique: uniqueIndex(
      "marketplace_current_live_tracking_resource_key",
    ).on(table.resourceType, table.resourceId),
    workerIdx: index("marketplace_current_live_tracking_worker_idx").on(
      table.workerType,
      table.workerId,
      desc(table.updatedAt),
    ),
    resourceTypeCheck: check(
      "marketplace_current_live_tracking_resource_type_check",
      sql`${table.resourceType} in ('order', 'ride')`,
    ),
    stateCheck: check(
      "marketplace_current_live_tracking_state_check",
      sql`${table.state} in ('not_tracking', 'approaching_pickup', 'at_pickup', 'in_transit', 'approaching_destination', 'completed', 'cancelled')`,
    ),
    coordinatePairCheck: check(
      "marketplace_current_live_tracking_coordinate_pair_check",
      sql`(${table.latitude} is null and ${table.longitude} is null) or (${table.latitude} is not null and ${table.longitude} is not null)`,
    ),
    accuracyCheck: check(
      "marketplace_current_live_tracking_accuracy_check",
      sql`${table.accuracyMeters} is null or ${table.accuracyMeters} >= 0`,
    ),
  }),
);

export const insertMarketplaceTransactionLocationSchema = createInsertSchema(
  marketplaceTransactionLocations,
).omit({ createdAt: true, updatedAt: true });
export const insertMarketplaceCurrentLiveTrackingSchema = createInsertSchema(
  marketplaceCurrentLiveTracking,
).omit({ createdAt: true, updatedAt: true });

export type InsertMarketplaceTransactionLocation = z.infer<
  typeof insertMarketplaceTransactionLocationSchema
>;
export type InsertMarketplaceCurrentLiveTracking = z.infer<
  typeof insertMarketplaceCurrentLiveTrackingSchema
>;
export type MarketplaceTransactionLocation =
  typeof marketplaceTransactionLocations.$inferSelect;
export type MarketplaceCurrentLiveTracking =
  typeof marketplaceCurrentLiveTracking.$inferSelect;