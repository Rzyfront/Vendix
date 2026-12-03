-- DATA IMPACT: none. Additive enum value. No backfill, no row lock.
-- Adds 'API_PARTNER' to organization_account_type_enum for the Vendix Factura
-- API partner account (an organization whose stores are merchants that issue
-- DIAN documents through the public API). Idempotent so re-applies after
-- partial drift are safe. Per `vendix-prisma-migrations` Rule 5, the value is
-- only added here; code that USES it ships separately and no row changes.

ALTER TYPE "organization_account_type_enum" ADD VALUE IF NOT EXISTS 'API_PARTNER';
