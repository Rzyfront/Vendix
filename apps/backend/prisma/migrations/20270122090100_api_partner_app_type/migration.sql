-- DATA IMPACT: none. Additive enum value. No backfill, no row lock.
-- Adds 'API_PARTNER_ADMIN' to app_type_enum: the partner panel app of Vendix
-- Factura API. Idempotent so re-applies after partial drift are safe. Per
-- `vendix-prisma-migrations` Rule 5, the value is only added here; no user,
-- domain or setting row is changed by this migration.

ALTER TYPE "app_type_enum" ADD VALUE IF NOT EXISTS 'API_PARTNER_ADMIN';
