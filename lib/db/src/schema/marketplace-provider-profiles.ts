import {
  boolean,
  jsonb,
  pgTable,
  text,
  timestamp,
} from "drizzle-orm/pg-core";
import { z } from "zod/v4";

export const marketplaceProviderProfiles = pgTable(
  "marketplace_provider_profiles",
  {
    providerId: text("provider_id").primaryKey(),
    name: text("name").notNull(),
    kind: text("kind").notNull(),
    serviceArea: text("service_area").notNull(),
    contactEmail: text("contact_email").notNull(),
    contactPhone: text("contact_phone").notNull(),
    isOpen: boolean("is_open").notNull().default(true),
    services: jsonb("services").$type<string[]>().notNull(),
    offerings: jsonb("offerings")
      .$type<
        Array<{
          name: string;
          description?: string;
          category?: string;
          price: number;
        }>
      >()
      .notNull(),
    pharmacyComplianceAcknowledged: boolean(
      "pharmacy_compliance_acknowledged",
    )
      .notNull()
      .default(false),
    professionalCategory: text("professional_category"),
    status: text("status").notNull().default("pending_review"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
);

export const providerProfileOfferingSchema = z.object({
  name: z.string().min(2).max(100),
  description: z.string().max(500).optional(),
  category: z.string().max(80).optional(),
  price: z.number().min(0).max(100000),
});

export type MarketplaceProviderProfile =
  typeof marketplaceProviderProfiles.$inferSelect;