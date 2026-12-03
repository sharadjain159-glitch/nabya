import { is } from "drizzle-orm";
import { getTableConfig, PgTable } from "drizzle-orm/pg-core";
import * as schemaExports from "@workspace/db/schema";

type Requirement = {
  name: string;
  columns: { name: string; type: string; notNull: boolean }[];
  constraints: { name: string; type: string }[];
  indexes: { name: string; unique: boolean }[];
};
type Reader = { query(text: string, values: unknown[]): Promise<{ rows: Record<string, unknown>[] }> };
type Issue = { kind: string; table: string; object?: string; expected?: string | boolean; actual?: string | boolean };

// PostgreSQL truncates identifiers to 63 bytes, including Drizzle-generated FK names.
function pgIdentifier(name: string | undefined) {
  if (!name) throw new Error("Expected a named schema object");
  while (Buffer.byteLength(name, "utf8") > 63) name = Array.from(name).slice(0, -1).join("");
  return name;
}

export function releaseSchemaRequirements(
  tables = Object.values(schemaExports).filter(value => is(value, PgTable)),
): Requirement[] {
  return tables.map(table => {
    const config = getTableConfig(table);
    return {
      name: config.name,
      columns: config.columns.map(c => ({ name: c.name, type: c.getSQLType(), notNull: c.notNull })),
      indexes: config.indexes.map(i => ({ name: pgIdentifier(i.config.name), unique: i.config.unique })),
      constraints: [
        ...config.checks.map(c => ({ name: c.name, type: "c" })),
        ...config.primaryKeys.map(c => ({ name: c.getName(), type: "p" })),
        ...config.uniqueConstraints.map(c => ({ name: c.getName(), type: "u" })),
        ...config.foreignKeys.map(c => ({ name: c.getName(), type: "f" })),
        ...config.columns.filter(c => c.isUnique).map(c => ({ name: c.uniqueName!, type: "u" })),
        ...(config.columns.some(c => c.primary) ? [{ name: `${config.name}_pkey`, type: "p" }] : []),
      ].map(c => ({ ...c, name: pgIdentifier(c.name) })),
    };
  }).sort((a, b) => a.name.localeCompare(b.name));
}

const normalizedType = (type: string) => type.toLowerCase().replaceAll(/\s+/g, "")
  .replace(/^charactervarying/, "varchar").replace(/^timestampwithtimezone$/, "timestamptz")
  .replace(/^timestampwithouttimezone$/, "timestamp");

/** Catalog SELECTs only. Object presence is not approval of a migration's SQL.
 * Does not inspect rows, infer payment modes, apply DDL, or compare constraint
 * expressions/index keys/defaults. Replit's exact Publish diff still needs review.
 */
export async function inspectReleaseSchema(
  reader: Reader,
  requirements = releaseSchemaRequirements(),
  schema = "public",
) {
  const values = [schema, requirements.map(t => t.name)];
  const columns = (await reader.query(`SELECT t.relname AS table_name, a.attname AS column_name,
    format_type(a.atttypid, a.atttypmod) AS sql_type, a.attnotnull AS not_null,
    d.oid IS NOT NULL AS has_default FROM pg_class t JOIN pg_namespace n ON n.oid=t.relnamespace
    JOIN pg_attribute a ON a.attrelid=t.oid AND a.attnum>0 AND NOT a.attisdropped
    LEFT JOIN pg_attrdef d ON d.adrelid=t.oid AND d.adnum=a.attnum
    WHERE n.nspname=$1 AND t.relname=ANY($2::text[]) AND t.relkind IN ('r','p')`, values)).rows;
  const indexes = (await reader.query(`SELECT t.relname AS table_name, i.relname AS index_name,
    x.indisunique AS is_unique, x.indisvalid AS is_valid, x.indisready AS is_ready
    FROM pg_class t JOIN pg_namespace n ON n.oid=t.relnamespace
    JOIN pg_index x ON x.indrelid=t.oid JOIN pg_class i ON i.oid=x.indexrelid
    WHERE n.nspname=$1 AND t.relname=ANY($2::text[])`, values)).rows;
  const constraints = (await reader.query(`SELECT t.relname AS table_name, c.conname AS constraint_name,
    c.contype AS constraint_type, c.convalidated AS is_valid
    FROM pg_class t JOIN pg_namespace n ON n.oid=t.relnamespace
    JOIN pg_constraint c ON c.conrelid=t.oid
    WHERE n.nspname=$1 AND t.relname=ANY($2::text[])`, values)).rows;
  const columnMap = new Map(columns.map(c => [`${c.table_name}.${c.column_name}`, c]));
  const indexMap = new Map(indexes.map(i => [`${i.table_name}.${i.index_name}`, i]));
  const constraintMap = new Map(constraints.map(c => [`${c.table_name}.${c.constraint_name}`, c]));
  const presentTables = new Set(columns.map(c => c.table_name));
  const issues: Issue[] = [];
  for (const table of requirements) {
    if (!presentTables.has(table.name)) {
      issues.push({ kind: "missing_table", table: table.name });
      continue;
    }
    const add = (kind: string, object: string, expected?: string | boolean, actual?: string | boolean) =>
      issues.push({ kind, table: table.name, object, ...(expected === undefined ? {} : { expected, actual }) });
    for (const column of table.columns) {
      const actual = columnMap.get(`${table.name}.${column.name}`);
      if (!actual) { add("missing_column", column.name); continue; }
      if (normalizedType(String(actual.sql_type)) !== normalizedType(column.type))
        add("column_type", column.name, column.type, String(actual.sql_type));
      if (actual.not_null !== column.notNull)
        add("column_nullability", column.name, column.notNull, Boolean(actual.not_null));
      if (table.name === "marketplace_payment_attempts" && column.name === "stripe_mode" && actual.has_default)
        add("payment_mode_default", column.name, false, true);
    }
    for (const index of table.indexes) {
      const actual = indexMap.get(`${table.name}.${index.name}`);
      if (!actual) { add("missing_index", index.name); continue; }
      if (!actual.is_valid || !actual.is_ready) add("invalid_index", index.name);
      if (actual.is_unique !== index.unique) add("index_uniqueness", index.name, index.unique, Boolean(actual.is_unique));
    }
    for (const constraint of table.constraints) {
      const actual = constraintMap.get(`${table.name}.${constraint.name}`);
      if (!actual) { add("missing_constraint", constraint.name); continue; }
      if (actual.constraint_type !== constraint.type || !actual.is_valid) add("invalid_constraint", constraint.name);
    }
  }
  return {
    requiredStructuresPresent: issues.length === 0,
    releaseAuthorized: false,
    tablesChecked: requirements.length,
    scope: "Required tables, column types/nullability, named constraints and index validity/uniqueness only. Review full definitions, defaults and additional objects in Replit's generated Publish SQL; this report never authorizes migration or LIVE payments.",
    issues,
  };
}
