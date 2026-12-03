import { index, jsonb, pgTable, text, timestamp } from "drizzle-orm/pg-core";

// Append-only admin configuration; profile edits invalidate the bound approval.
export const marketplaceProviderCoverage = pgTable(
  "marketplace_provider_coverage",
  {
    id: text("id").primaryKey(),
    providerId: text("provider_id").notNull(),
    coverage: jsonb("coverage").$type<{
      providerId: string;
      approvedProfileUpdatedAt: string;
      approvalReviewId: string;
      approvedServiceArea: string;
      expiresAt: string;
      postcodes: string[];
      jurisdictions: Array<
        "NSW" | "VIC" | "QLD" | "WA" | "SA" | "TAS" | "ACT" | "NT"
      >;
      polygon: Array<[number, number]>;
    } | null>(),
    updatedBy: text("updated_by").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => ({
    providerHistory: index("marketplace_provider_coverage_history_idx").on(
      table.providerId,
      table.createdAt,
    ),
  }),
);
