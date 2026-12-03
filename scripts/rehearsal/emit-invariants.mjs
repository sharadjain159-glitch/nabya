import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

export function invariantSql() {
  const diff = JSON.parse(readFileSync(new URL("../../docs/migrations/nabya-pilot-schema-diff.json", import.meta.url)));
  const columns = diff.columns.added.map(({ table_name, column_name }) => {
    if (!/^marketplace_[a-z_]+$/.test(table_name) || !/^[a-z_]+$/.test(column_name)) throw new Error("Invalid metadata identifier");
    return `('${table_name}', '${column_name}')`;
  }).join(",\n");
  return `\\set ON_ERROR_STOP on
-- Invoke guard.sql first in the SAME psql invocation/session.
DO $guard$ BEGIN
  IF current_database() !~ '^nabya_rehearsal_[a-z0-9_]+$'
    OR current_database() <> current_setting('nabya.rehearsal.expected_database')
    OR NOT EXISTS (
      SELECT 1 FROM public.nabya_rehearsal_guard
      WHERE resource_id = current_setting('nabya.rehearsal.expected_resource')::uuid
        AND dedicated_nonproduction AND no_sensitive_data AND outbound_financial_paths_blocked
        AND approved_until > now()
    ) THEN RAISE EXCEPTION 'Approved rehearsal session required'; END IF;
END $guard$;
BEGIN ISOLATION LEVEL REPEATABLE READ;
CREATE TEMP TABLE nabya_added_columns (table_name text, column_name text) ON COMMIT DROP;
INSERT INTO nabya_added_columns VALUES ${columns};
CREATE TEMP TABLE nabya_invariant_results (table_name text, row_count bigint, content_digest text) ON COMMIT DROP;
DO $capture$
DECLARE t record; added text[];
BEGIN
  FOR t IN
    SELECT tablename FROM pg_tables WHERE schemaname = 'public'
      AND tablename LIKE 'marketplace_%'
      AND tablename NOT IN ('marketplace_conversions', 'marketplace_conversion_contexts', 'marketplace_bank_payout_evidence')
    ORDER BY tablename
  LOOP
    SELECT coalesce(array_agg(column_name ORDER BY column_name), ARRAY[]::text[]) INTO added
      FROM nabya_added_columns WHERE table_name = t.tablename;
    EXECUTE format(
      'INSERT INTO nabya_invariant_results SELECT %L, count(*), md5(coalesce(string_agg((to_jsonb(r) - %L::text[])::text, ''|'' ORDER BY (to_jsonb(r) - %L::text[])::text), '''')) FROM public.%I AS r',
      t.tablename, added, added, t.tablename
    );
  END LOOP;
END $capture$;
COPY (SELECT * FROM nabya_invariant_results ORDER BY table_name) TO STDOUT WITH CSV HEADER;
ROLLBACK;
`;
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.stdout.write(invariantSql());
}
