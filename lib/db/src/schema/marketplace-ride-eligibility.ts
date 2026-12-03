import { sql } from "drizzle-orm";
import {
  check,
  boolean,
  index,
  integer,
  pgTable,
  text,
  timestamp,
} from "drizzle-orm/pg-core";
import { createInsertSchema } from "drizzle-zod";
import { z } from "zod/v4";
import { marketplaceDriverProfiles } from "./marketplace-driver-profiles";

export const MARKETPLACE_RIDE_ELIGIBILITY_REVIEW_STATUSES = [
  "not_submitted",
  "pending_review",
  "approved",
  "rejected",
] as const;

/**
 * A separate eligibility submission keeps Standard and Premium decisions
 * independent and does not use customer ratings as a proxy for vehicle
 * compliance or presentation.
 */
export const marketplaceRideVehicleEligibility = pgTable(
  "marketplace_ride_vehicle_eligibility",
  {
    driverId: text("driver_id")
      .primaryKey()
      .references(() => marketplaceDriverProfiles.driverId, {
        onDelete: "restrict",
      }),
    jurisdictionCode: text("jurisdiction_code").notNull(),
    vehicleYear: integer("vehicle_year").notNull(),
    doors: integer("doors").notNull(),
    seats: integer("seats").notNull(),
    registrationStatus: text("registration_status").notNull(),
    ctpStatus: text("ctp_status").notNull(),
    roadworthinessStatus: text("roadworthiness_status").notNull(),
    rideshareInsuranceStatus: text("rideshare_insurance_status").notNull(),
    seatbeltsWorking: boolean("seatbelts_working"),
    windowsWorking: boolean("windows_working"),
    climateControlWorking: boolean("climate_control_working"),
    safeConditionAttested: boolean("safe_condition_attested"),
    cleanInteriorAttested: boolean("clean_interior_attested"),
    bodySuitableAttested: boolean("body_suitable_attested"),
    premiumApprovedVehicle: boolean("premium_approved_vehicle"),
    premiumExcellentPresentation: boolean("premium_excellent_presentation"),
    premiumInterior: boolean("premium_interior"),
    premiumClimateControl: boolean("premium_climate_control"),
    standardReviewStatus: text("standard_review_status")
      .notNull()
      .default("not_submitted"),
    premiumReviewStatus: text("premium_review_status")
      .notNull()
      .default("not_submitted"),
    submittedAt: timestamp("submitted_at", { withTimezone: true }),
    reviewedAt: timestamp("reviewed_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => ({
    jurisdictionIdx: index(
      "marketplace_ride_vehicle_eligibility_jurisdiction_idx",
    ).on(table.jurisdictionCode),
    vehicleYearCheck: check(
      "marketplace_ride_vehicle_eligibility_vehicle_year_check",
      sql`${table.vehicleYear} >= 1900 and ${table.vehicleYear} <= 2200`,
    ),
    dimensionsCheck: check(
      "marketplace_ride_vehicle_eligibility_dimensions_check",
      sql`${table.doors} >= 0 and ${table.seats} >= 1`,
    ),
    standardStatusCheck: check(
      "marketplace_ride_vehicle_eligibility_standard_status_check",
      sql`${table.standardReviewStatus} in ('not_submitted', 'pending_review', 'approved', 'rejected')`,
    ),
    premiumStatusCheck: check(
      "marketplace_ride_vehicle_eligibility_premium_status_check",
      sql`${table.premiumReviewStatus} in ('not_submitted', 'pending_review', 'approved', 'rejected')`,
    ),
  }),
);

export const insertMarketplaceRideVehicleEligibilitySchema =
  createInsertSchema(marketplaceRideVehicleEligibility).omit({
    createdAt: true,
    updatedAt: true,
  });
export type InsertMarketplaceRideVehicleEligibility = z.infer<
  typeof insertMarketplaceRideVehicleEligibilitySchema
>;
export type MarketplaceRideVehicleEligibility =
  typeof marketplaceRideVehicleEligibility.$inferSelect;