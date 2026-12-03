import {
  boolean,
  check,
  index,
  jsonb,
  pgTable,
  text,
  timestamp,
} from "drizzle-orm/pg-core";
import { desc, sql } from "drizzle-orm";

export const marketplaceDriverProfiles = pgTable(
  "marketplace_driver_profiles",
  {
    driverId: text("driver_id").primaryKey(),
    name: text("name").notNull(),
    serviceArea: text("service_area").notNull(),
    contactEmail: text("contact_email").notNull(),
    contactPhone: text("contact_phone").notNull(),
    vehicle: text("vehicle").notNull(),
    registration: text("registration").notNull(),
    services: jsonb("services").$type<string[]>().notNull(),
    available: boolean("available").notNull().default(false),
    transportRequirementsAcknowledged: boolean(
      "transport_requirements_acknowledged",
    )
      .notNull()
      .default(false),
    status: text("status").notNull().default("pending_review"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => ({
    statusCreatedAtIdx: index("marketplace_driver_profiles_status_created_at_idx").on(
      table.status,
      desc(table.createdAt),
    ),
    statusCheck: check(
      "marketplace_driver_profiles_status_check",
      sql`${table.status} in ('pending_review', 'active', 'rejected')`,
    ),
  }),
);

export type MarketplaceDriverProfile =
  typeof marketplaceDriverProfiles.$inferSelect;