-- Execute only after guard.sql in the same approved rehearsal session.
\set ON_ERROR_STOP on
\ir guard.sql
BEGIN;
SELECT current_setting('nabya.rehearsal.expected_database') AS guarded_session;
LOCK TABLE public.marketplace_orders IN ACCESS EXCLUSIVE MODE;
SELECT pg_sleep(10);
ROLLBACK;
