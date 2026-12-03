import { desc, sql } from "drizzle-orm";
import {
  boolean,
  check,
  jsonb,
  numeric,
  index,
  pgTable,
  text,
  timestamp,
} from "drizzle-orm/pg-core";
import { marketplaceDriverProfiles } from "./marketplace-driver-profiles";
export type MarketplacePricingSnapshot = {
  version: string;
  currency: "aud";
  providerCommissionPercent: number;
  rideCommissionPercent: number;
  courierCommissionPercent: number;
  customerPlatformFeeCents: number;
  providerCommissionBase: "subtotal_excluding_delivery_and_customer_fee";
  rideCommissionBase: "fare_excluding_customer_fee";
};

export const marketplaceOrders = pgTable(
  "marketplace_orders",
  {
    id: text("id").primaryKey(),
    kind: text("kind").notNull(),
    customerId: text("customer_id").notNull().default("legacy"),
    providerId: text("provider_id").notNull(),
    providerName: text("provider_name").notNull(),
    items: jsonb("items").notNull(),
    address: text("address").notNull(),
    subtotal: numeric("subtotal", { precision: 10, scale: 2 }).notNull(),
    deliveryFee: numeric("delivery_fee", { precision: 10, scale: 2 }).notNull(),
    total: numeric("total", { precision: 10, scale: 2 }).notNull(),
    commission: numeric("commission", { precision: 10, scale: 2 }).notNull(),
    providerEarnings: numeric("provider_earnings", {
      precision: 10,
      scale: 2,
    }).notNull(),
    driverEarnings: numeric("driver_earnings", {
      precision: 10,
      scale: 2,
    }).notNull(),
    deliverySettlementPolicy: text("delivery_settlement_policy"),
    pricingSnapshot: jsonb("pricing_snapshot").$type<MarketplacePricingSnapshot>(),
    status: text("status").notNull(),
    driverId: text("driver_id").references(
      () => marketplaceDriverProfiles.driverId,
      { onDelete: "restrict" },
    ),
    driver: jsonb("driver"),
    paymentStatus: text("payment_status").notNull().default("not_started"),
    paymentId: text("payment_id"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => ({
    customerIdIdx: index("marketplace_orders_customer_id_idx").on(
      table.customerId,
    ),
    providerIdIdx: index("marketplace_orders_provider_id_idx").on(
      table.providerId,
    ),
    driverStatusCreatedAtIdx: index(
      "marketplace_orders_driver_status_created_at_idx",
    ).on(table.driverId, table.status, desc(table.createdAt)),
  }),
);

export const marketplaceRides = pgTable(
  "marketplace_rides",
  {
    id: text("id").primaryKey(),
    customerId: text("customer_id").notNull().default("legacy"),
    pickup: text("pickup").notNull(),
    destination: text("destination").notNull(),
    rideTier: text("ride_tier").notNull().default("standard"),
    distance: numeric("distance", { precision: 8, scale: 2 }).notNull(),
    duration: text("duration").notNull(),
    fare: numeric("fare", { precision: 10, scale: 2 }).notNull(),
    pricingSnapshot: jsonb("pricing_snapshot").$type<MarketplacePricingSnapshot>(),
    commission: numeric("commission", { precision: 10, scale: 2 }).notNull(),
    driverEarnings: numeric("driver_earnings", {
      precision: 10,
      scale: 2,
    }).notNull(),
    status: text("status").notNull(),
    driverId: text("driver_id").references(
      () => marketplaceDriverProfiles.driverId,
      { onDelete: "restrict" },
    ),
    driver: jsonb("driver"),
    paymentStatus: text("payment_status").notNull().default("not_started"),
    paymentId: text("payment_id"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => ({
    customerIdIdx: index("marketplace_rides_customer_id_idx").on(
      table.customerId,
    ),
    driverStatusCreatedAtIdx: index(
      "marketplace_rides_driver_status_created_at_idx",
    ).on(table.driverId, table.status, desc(table.createdAt)),
    rideTierCheck: check(
      "marketplace_rides_ride_tier_check",
      sql`${table.rideTier} in ('standard', 'premium')`,
    ),
  }),
);

export const marketplaceSettings = pgTable("marketplace_settings", {
  id: text("id").primaryKey(),
  commission: numeric("commission", { precision: 5, scale: 2 }).notNull(),
  demoMode: boolean("demo_mode").default(true).notNull(),
});