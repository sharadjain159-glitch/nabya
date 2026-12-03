import {
  check,
  index,
  integer,
  jsonb,
  numeric,
  pgTable,
  text,
  timestamp,
} from "drizzle-orm/pg-core";
import { desc, sql } from "drizzle-orm";
import { createInsertSchema } from "drizzle-zod";
import { z } from "zod/v4";
import { marketplaceDriverProfiles } from "./marketplace-driver-profiles";
import { marketplaceOrders } from "./marketplace";

export const marketplaceWorkerComplianceProfiles = pgTable(
  "marketplace_worker_compliance_profiles",
  {
    driverId: text("driver_id")
      .primaryKey()
      .references(() => marketplaceDriverProfiles.driverId, {
        onDelete: "restrict",
      }),
    vehicleClass: text("vehicle_class").notNull().default("not_recorded"),
    carryingCapacityTonnes: numeric("carrying_capacity_tonnes", {
      precision: 5,
      scale: 2,
    }),
    vehicleClassVerificationStatus: text(
      "vehicle_class_verification_status",
    )
      .notNull()
      .default("not_verified"),
    ctpVerificationStatus: text("ctp_verification_status")
      .notNull()
      .default("not_verified"),
    ctpVerifiedAt: timestamp("ctp_verified_at", { withTimezone: true }),
    personalAccidentCoverageStatus: text(
      "personal_accident_coverage_status",
    )
      .notNull()
      .default("not_confirmed"),
    notes: text("notes"),
    retainedUntil: timestamp("retained_until", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => ({
    carryingCapacityTonnesCheck: check(
      "marketplace_worker_compliance_profiles_capacity_check",
      sql`${table.carryingCapacityTonnes} is null or ${table.carryingCapacityTonnes} >= 0`,
    ),
    vehicleClassCheck: check(
      "marketplace_worker_compliance_profiles_vehicle_class_check",
      sql`${table.vehicleClass} in ('not_recorded', 'no_vehicle_or_pedal_bicycle', 'electric_bicycle_or_scooter', 'combustion_motorcycle_or_scooter', 'motor_vehicle_up_to_one_tonne', 'over_one_tonne_or_other')`,
    ),
    vehicleClassVerificationStatusCheck: check(
      "marketplace_worker_compliance_profiles_vehicle_verification_status_check",
      sql`${table.vehicleClassVerificationStatus} in ('not_verified', 'pending_review', 'verified', 'rejected')`,
    ),
    ctpVerificationStatusCheck: check(
      "marketplace_worker_compliance_profiles_ctp_verification_status_check",
      sql`${table.ctpVerificationStatus} in ('not_verified', 'pending_review', 'verified', 'rejected', 'expired')`,
    ),
    personalAccidentCoverageStatusCheck: check(
      "marketplace_worker_compliance_profiles_accident_coverage_status_check",
      sql`${table.personalAccidentCoverageStatus} in ('not_confirmed', 'pending_review', 'confirmed', 'not_applicable')`,
    ),
  }),
);

export const marketplaceDeliveryEngagements = pgTable(
  "marketplace_delivery_engagements",
  {
    id: text("id").primaryKey(),
    driverId: text("driver_id")
      .notNull()
      .references(() => marketplaceDriverProfiles.driverId, {
        onDelete: "restrict",
      }),
    orderId: text("order_id")
      .notNull()
      .unique()
      .references(() => marketplaceOrders.id, { onDelete: "restrict" }),
    category: text("category").notNull(),
    status: text("status").notNull().default("accepted"),
    offeredAt: timestamp("offered_at", { withTimezone: true }).notNull(),
    acceptedAt: timestamp("accepted_at", { withTimezone: true }).notNull(),
    startedAt: timestamp("started_at", { withTimezone: true }),
    completedAt: timestamp("completed_at", { withTimezone: true }),
    engagedMinutes: integer("engaged_minutes"),
    nonEngagedMinutes: integer("non_engaged_minutes").notNull().default(0),
    estimatedMinimumFee: numeric("estimated_minimum_fee", {
      precision: 10,
      scale: 2,
    }),
    estimatedDurationMinutes: integer("estimated_duration_minutes"),
    offerSnapshot: jsonb("offer_snapshot")
      .$type<Record<string, unknown>>()
      .notNull(),
    vehicleClassSnapshot: text("vehicle_class_snapshot").notNull(),
    retainedUntil: timestamp("retained_until", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => ({
    driverAcceptedAtIdx: index(
      "marketplace_delivery_engagements_driver_accepted_at_idx",
    ).on(
      table.driverId,
      desc(table.acceptedAt),
    ),
    categoryCheck: check(
      "marketplace_delivery_engagements_category_check",
      sql`${table.category} in ('food', 'pharmacy', 'grocery', 'parcel', 'laundry', 'shopping')`,
    ),
    statusCheck: check(
      "marketplace_delivery_engagements_status_check",
      sql`${table.status} in ('pending', 'accepted', 'review', 'rejected', 'preparing', 'ready', 'pickup_ready', 'picked_up', 'at_provider', 'return_picked_up', 'returning', 'delivered', 'in_transit', 'completed', 'cancelled')`,
    ),
    nonnegativeCheck: check(
      "marketplace_delivery_engagements_nonnegative_check",
      sql`(${table.engagedMinutes} is null or ${table.engagedMinutes} >= 0) and ${table.nonEngagedMinutes} >= 0 and (${table.estimatedMinimumFee} is null or ${table.estimatedMinimumFee} >= 0) and (${table.estimatedDurationMinutes} is null or ${table.estimatedDurationMinutes} >= 0)`,
    ),
    chronologyCheck: check(
      "marketplace_delivery_engagements_chronology_check",
      sql`${table.acceptedAt} >= ${table.offeredAt} and (${table.startedAt} is null or ${table.startedAt} >= ${table.acceptedAt}) and (${table.completedAt} is null or ${table.completedAt} >= coalesce(${table.startedAt}, ${table.acceptedAt}))`,
    ),
  }),
);

export const marketplaceWorkerComplianceRecords = pgTable(
  "marketplace_worker_compliance_records",
  {
    id: text("id").primaryKey(),
    driverId: text("driver_id")
      .notNull()
      .references(() => marketplaceDriverProfiles.driverId, {
        onDelete: "restrict",
      }),
    recordType: text("record_type").notNull(),
    status: text("status").notNull().default("open"),
    title: text("title").notNull(),
    details: jsonb("details").$type<Record<string, unknown>>().notNull(),
    source: text("source").notNull(),
    createdByUserId: text("created_by_user_id").notNull(),
    deliveredByEmailAt: timestamp("delivered_by_email_at", {
      withTimezone: true,
    }),
    deliveredInAppAt: timestamp("delivered_in_app_at", {
      withTimezone: true,
    }),
    acknowledgedAt: timestamp("acknowledged_at", { withTimezone: true }),
    resolvedAt: timestamp("resolved_at", { withTimezone: true }),
    retainedUntil: timestamp("retained_until", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => ({
    driverCreatedAtIdx: index(
      "marketplace_worker_compliance_records_driver_created_at_idx",
    ).on(
      table.driverId,
      desc(table.createdAt),
    ),
    recordTypeCheck: check(
      "marketplace_worker_compliance_records_type_check",
      sql`${table.recordType} in ('information_statement', 'insurance_verification', 'significant_change', 'consultation', 'feedback', 'dispute', 'export_request')`,
    ),
    sourceCheck: check(
      "marketplace_worker_compliance_records_source_check",
      sql`${table.source} in ('worker', 'admin', 'system')`,
    ),
    chronologyCheck: check(
      "marketplace_worker_compliance_records_chronology_check",
      sql`(${table.acknowledgedAt} is null or ${table.acknowledgedAt} >= ${table.createdAt}) and (${table.resolvedAt} is null or ${table.resolvedAt} >= ${table.createdAt})`,
    ),
  }),
);

export const insertMarketplaceWorkerComplianceProfileSchema =
  createInsertSchema(marketplaceWorkerComplianceProfiles).omit({
    createdAt: true,
    updatedAt: true,
  });
export const insertMarketplaceDeliveryEngagementSchema = createInsertSchema(
  marketplaceDeliveryEngagements,
).omit({ createdAt: true, updatedAt: true });
export const insertMarketplaceWorkerComplianceRecordSchema = createInsertSchema(
  marketplaceWorkerComplianceRecords,
).omit({ createdAt: true, updatedAt: true });

export type InsertMarketplaceWorkerComplianceProfile = z.infer<
  typeof insertMarketplaceWorkerComplianceProfileSchema
>;
export type InsertMarketplaceDeliveryEngagement = z.infer<
  typeof insertMarketplaceDeliveryEngagementSchema
>;
export type InsertMarketplaceWorkerComplianceRecord = z.infer<
  typeof insertMarketplaceWorkerComplianceRecordSchema
>;

export type MarketplaceWorkerComplianceProfile =
  typeof marketplaceWorkerComplianceProfiles.$inferSelect;
export type MarketplaceDeliveryEngagement =
  typeof marketplaceDeliveryEngagements.$inferSelect;
export type MarketplaceWorkerComplianceRecord =
  typeof marketplaceWorkerComplianceRecords.$inferSelect;