-- Execute in a second approved rehearsal session while lock-holder sleeps.
\set ON_ERROR_STOP on
\ir guard.sql
BEGIN;
SET LOCAL lock_timeout = '1s';
SELECT current_setting('nabya.rehearsal.expected_database') AS guarded_session;
SELECT count(*) FROM public.marketplace_orders;
ROLLBACK;
