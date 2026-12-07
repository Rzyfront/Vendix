-- DATA IMPACT:
-- Tables affected: none.
-- Enum changes: notification_type_enum += 'certificate_expiry_fiscal',
--   'resolution_range_low_fiscal', 'onboarding_stale_fiscal' (QUI-1083).
-- Expected row changes: none. Existing rows written by the retired
--   CertificateExpiryAlertJob keep their `low_stock` type (history untouched).
-- Destructive operations: none.
-- FK/cascade risk: none.
-- Idempotency: each value guarded by a pg_enum lookup — safe to re-run.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_enum e
    JOIN pg_type t ON e.enumtypid = t.oid
    WHERE t.typname = 'notification_type_enum' AND e.enumlabel = 'certificate_expiry_fiscal') THEN
    ALTER TYPE "notification_type_enum" ADD VALUE 'certificate_expiry_fiscal';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_enum e
    JOIN pg_type t ON e.enumtypid = t.oid
    WHERE t.typname = 'notification_type_enum' AND e.enumlabel = 'resolution_range_low_fiscal') THEN
    ALTER TYPE "notification_type_enum" ADD VALUE 'resolution_range_low_fiscal';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_enum e
    JOIN pg_type t ON e.enumtypid = t.oid
    WHERE t.typname = 'notification_type_enum' AND e.enumlabel = 'onboarding_stale_fiscal') THEN
    ALTER TYPE "notification_type_enum" ADD VALUE 'onboarding_stale_fiscal';
  END IF;
END
$$;
