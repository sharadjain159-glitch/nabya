import { pool } from "@workspace/db";

type SchemaReader = {
  query: (
    sql: string,
    values: string[],
  ) => Promise<{ rows: Array<{ table_name: string; column_name: string }> }>;
};

export async function inspectAdminSchema(
  reader: SchemaReader = pool,
  schema = "public",
) {
  const { rows } = await reader.query(
    `SELECT table_name, column_name FROM information_schema.columns
     WHERE table_schema = $1 AND table_name = ANY($2::text[])`,
    [schema, "{marketplace_provider_coverage,marketplace_support_cases}"],
  );
  const columns = new Set(
    rows.map((row) => `${row.table_name}.${row.column_name}`),
  );
  const requirements = [
    {
      id: "provider-booking-areas",
      title: "Provider booking areas",
      migration: "docs/migrations/provider-coverage-review-only.sql",
      columns: [
        "id",
        "provider_id",
        "coverage",
        "updated_by",
        "created_at",
      ].map((name) => `marketplace_provider_coverage.${name}`),
    },
    {
      id: "support-refund-link",
      title: "Support case refund links",
      migration: "docs/migrations/refund-only-case-link-review-only.sql",
      columns: ["marketplace_support_cases.refund_payment_id"],
    },
  ];
  const missing = requirements
    .filter((item) => item.columns.some((column) => !columns.has(column)))
    .map(({ columns: _columns, ...item }) => item);
  return { ready: missing.length === 0, missing };
}
