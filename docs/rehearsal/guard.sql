-- Run ONLY with reviewed nonproduction service profiles and explicit variables.
-- No schema/data changes. An absent guard or wrong database identity stops.
\set ON_ERROR_STOP on
SELECT set_config('nabya.rehearsal.expected_database', :'expected_database', false) AS expected_database \gset
SELECT set_config('nabya.rehearsal.expected_resource', :'resource_id', false) AS expected_resource \gset
DO $guard$
BEGIN
  IF current_database() !~ '^nabya_rehearsal_[a-z0-9_]+$'
     OR current_database() <> current_setting('nabya.rehearsal.expected_database') THEN
    RAISE EXCEPTION 'Not the explicitly approved rehearsal database';
  END IF;
  IF to_regclass('public.nabya_rehearsal_guard') IS NULL THEN
    RAISE EXCEPTION 'Nonproduction resource attestation missing';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.nabya_rehearsal_guard
    WHERE resource_id = current_setting('nabya.rehearsal.expected_resource')::uuid
      AND dedicated_nonproduction AND no_sensitive_data AND outbound_financial_paths_blocked
      AND approved_until > now()
  ) THEN
    RAISE EXCEPTION 'Resource identity/isolation approval absent or expired';
  END IF;
END $guard$;
