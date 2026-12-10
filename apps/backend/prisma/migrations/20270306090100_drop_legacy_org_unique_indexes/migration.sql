-- Fiscal scope STORE: every store keeps its own books (entries, numbering,
-- periods). Nothing in its accounting or operation may be unique at the
-- organization level; uniqueness lives in the ACCOUNTING ENTITY (STORE mode:
-- one entity per store; ORGANIZATION mode: one entity for the whole org, so
-- per-entity uniqueness is still per-organization there).
--
-- Root cause: 20260310055218 / 20251102055555 / 20260323* created these
-- organization-wide keys as plain UNIQUE INDEXES. 20260503020000 tried to drop
-- three of them via pg_constraint + DROP CONSTRAINT; a unique index is not a
-- constraint, the IF was false and they are still alive in production
-- (20260511170000 had to fix chart_of_accounts the same way with DROP INDEX).
-- The second store of an organization then collides with the first one on
-- AE-YYYY-000001 and on its monthly period YYYY-MM.
--
-- DATA IMPACT:
-- Tables affected: accounting_entries, fiscal_periods, suppliers,
--                  payroll_settlements, fixed_assets (unique indexes only)
-- Expected row changes: none (no INSERT/UPDATE/DELETE)
-- Destructive operations: none on data. Five organization-wide unique indexes
--                  are dropped AFTER their per-entity / per-store replacements
--                  are guaranteed in the same transaction, so no table is ever
--                  left without a duplicate guard.
-- Build safety: every replacement key is a subset of the legacy key it
--                  replaces (an entity or a store belongs to one organization),
--                  so every existing row already satisfies it and the
--                  CREATE UNIQUE INDEX cannot fail on data.
-- FK/cascade risk: none (no FKs touched)
-- Idempotency: CREATE UNIQUE INDEX IF NOT EXISTS, guarded DROP CONSTRAINT and
--                  DROP INDEX IF EXISTS; a re-run is a no-op.
-- Approval: Rafael, 2026-12-09 (fiscal STORE mode: "Nada puede ser único a
--                  nivel de organización en ese modo").
--
-- lock-audit-ok: Rafael requires the replacement uniques to be created BEFORE
-- the legacy ones are dropped, in the same transaction (CONCURRENTLY cannot run
-- inside one). In production the per-entity keys already exist (no-op); the new
-- partial keys only index rows without entity/store (0 in production). Every
-- statement waits at most lock_timeout; on timeout the whole file rolls back.

BEGIN;

SET LOCAL lock_timeout = '5s';

-- 0. Fail fast with a clear message if a NEW key could not be built. The keys
--    are subsets of the legacy organization keys, but nothing in the database
--    forces payroll_settlements.organization_id to match its entity's
--    organization, so check the two keys that are new in production.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM "payroll_settlements"
    WHERE "accounting_entity_id" IS NOT NULL
    GROUP BY "accounting_entity_id", "settlement_number"
    HAVING COUNT(*) > 1
  ) THEN
    RAISE EXCEPTION 'payroll_settlements has duplicate (accounting_entity_id, settlement_number); resolve them before 20270306090100';
  END IF;
  IF EXISTS (
    SELECT 1 FROM "fixed_assets"
    WHERE "store_id" IS NOT NULL
    GROUP BY "organization_id", "store_id", "asset_number"
    HAVING COUNT(*) > 1
  ) THEN
    RAISE EXCEPTION 'fixed_assets has duplicate (organization_id, store_id, asset_number); resolve them before 20270306090100';
  END IF;
END $$;

-- 1. Guarantee the per-entity / per-store keys FIRST.

-- accounting_entries: number unique per accounting entity; rows without entity
-- (legacy, none in production) keep the organization-wide guard.
CREATE UNIQUE INDEX IF NOT EXISTS "accounting_entries_entity_number_uidx"
  ON "accounting_entries" ("accounting_entity_id", "entry_number")
  WHERE "accounting_entity_id" IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS "accounting_entries_org_number_no_entity_uidx"
  ON "accounting_entries" ("organization_id", "entry_number")
  WHERE "accounting_entity_id" IS NULL;

-- fiscal_periods: period name (YYYY-MM) unique per accounting entity.
CREATE UNIQUE INDEX IF NOT EXISTS "fiscal_periods_entity_name_uidx"
  ON "fiscal_periods" ("accounting_entity_id", "name")
  WHERE "accounting_entity_id" IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS "fiscal_periods_org_name_no_entity_uidx"
  ON "fiscal_periods" ("organization_id", "name")
  WHERE "accounting_entity_id" IS NULL;

-- suppliers: code unique per store; organization-owned suppliers (store_id
-- NULL) unique per organization. Same definitions as 20260503020000.
CREATE UNIQUE INDEX IF NOT EXISTS "suppliers_store_code_uidx"
  ON "suppliers" ("organization_id", "store_id", "code")
  WHERE "store_id" IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS "suppliers_org_code_uidx"
  ON "suppliers" ("organization_id", "code")
  WHERE "store_id" IS NULL;

-- payroll_settlements: LIQ-YYYY-NNNN is generated per accounting entity
-- (settlements.service.ts generateSettlementNumber, entity-scoped client).
CREATE UNIQUE INDEX IF NOT EXISTS "payroll_settlements_entity_number_uidx"
  ON "payroll_settlements" ("accounting_entity_id", "settlement_number")
  WHERE "accounting_entity_id" IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS "payroll_settlements_org_number_no_entity_uidx"
  ON "payroll_settlements" ("organization_id", "settlement_number")
  WHERE "accounting_entity_id" IS NULL;

-- fixed_assets: FA-YYYY-NNNNNN is generated per store under fiscal STORE
-- (store-filtered client) and as ONE organization-wide sequence under fiscal
-- ORGANIZATION (fixed-assets.service.ts nextAssetNumber), so the per-store key
-- never sees a cross-store duplicate in either mode; organization-owned assets
-- (store_id NULL) stay unique per organization.
CREATE UNIQUE INDEX IF NOT EXISTS "fixed_assets_store_number_uidx"
  ON "fixed_assets" ("organization_id", "store_id", "asset_number")
  WHERE "store_id" IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS "fixed_assets_org_number_no_store_uidx"
  ON "fixed_assets" ("organization_id", "asset_number")
  WHERE "store_id" IS NULL;

-- 2. Drop the legacy organization-wide keys, whether they were created as a
--    constraint or as a plain unique index.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'accounting_entries_organization_id_entry_number_key') THEN
    ALTER TABLE "accounting_entries" DROP CONSTRAINT "accounting_entries_organization_id_entry_number_key";
  END IF;
  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fiscal_periods_organization_id_name_key') THEN
    ALTER TABLE "fiscal_periods" DROP CONSTRAINT "fiscal_periods_organization_id_name_key";
  END IF;
  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'suppliers_organization_id_code_key') THEN
    ALTER TABLE "suppliers" DROP CONSTRAINT "suppliers_organization_id_code_key";
  END IF;
  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'payroll_settlements_organization_id_settlement_number_key') THEN
    ALTER TABLE "payroll_settlements" DROP CONSTRAINT "payroll_settlements_organization_id_settlement_number_key";
  END IF;
  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fixed_assets_organization_id_asset_number_key') THEN
    ALTER TABLE "fixed_assets" DROP CONSTRAINT "fixed_assets_organization_id_asset_number_key";
  END IF;
END $$;

DROP INDEX IF EXISTS "accounting_entries_organization_id_entry_number_key";
DROP INDEX IF EXISTS "fiscal_periods_organization_id_name_key";
DROP INDEX IF EXISTS "suppliers_organization_id_code_key";
DROP INDEX IF EXISTS "payroll_settlements_organization_id_settlement_number_key";
DROP INDEX IF EXISTS "fixed_assets_organization_id_asset_number_key";

COMMIT;
