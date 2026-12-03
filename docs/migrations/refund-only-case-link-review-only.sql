-- Review-only additive migration. Not applied to shared or production databases.
-- Existing cases remain manual: no backfill, default, financial mutation or FK.
BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '30s';
ALTER TABLE marketplace_support_cases ADD COLUMN refund_payment_id text;
COMMIT;
