-- ORDER NOTE (L25): this folder shares its timestamp with 20270312090000_cashier_cash_flow_permissions
-- (develop). Prisma orders migrations by full folder name, so the alphabetical
-- order is the one applied. Reviewed: that one only inserts role_permissions of the cashier role; this one only touches accounting_account_mappings and chart_of_accounts.
-- Neither migration reads or changes what the other creates, so either order
-- gives the same result. Folders are not renamed.
-- =====================================================
-- Cuentas contables de raíz: origen de cada mapeo y cuenta transitoria
-- (odd/tasks/cuentas-contables-raiz.md, D4 y D7; Rafael P1 = B, 11-dic)
-- =====================================================
-- DATA IMPACT:
-- Tables affected:
--   accounting_account_mappings  ADD COLUMN IF NOT EXISTS origin (no-op: the
--                                column and its one-time backfill live in
--                                20270310085000, step 2a, r9 H1) and a CHECK
--                                constraint (no row change).
--   chart_of_accounts            INSERT only: 2895 «Diversos» (when missing
--                                under an existing grouping 28) and 289590
--                                «Partidas por Clasificar» per chart.
--   accounting_entries / accounting_entry_lines: NOT touched (posted history
--   stays exactly as it is).
-- Expected row changes:
--   1. None on accounting_account_mappings (r9 H1: the origin backfill moved
--      to 20270310085000 so it runs before the rows are moved and only marks
--      'system' the codes the system wrote in a published version).
--   2. One 289590 per chart (accounting entity, or legacy organization chart
--      without entity) that has 2895 as a grouping account named «Diversos»
--      (created under 28 when missing) and has no «Partidas por Clasificar»
--      account yet. A chart whose 289590 already means something else is left
--      alone (the engine picks 289580/289570 on demand).
--   3. CHECK origin IN ('user', 'system') added NOT VALID (validated by
--      20270312100100_account_mapping_origin_check_validate); no row change.
-- Lock (r5 H11): the ADD COLUMN + backfill lock now lives in 20270310085000
--   (step 2a); before the deploy run `SELECT count(*) FROM
--   accounting_account_mappings;` on prod (read-only); above ~100k rows
--   deploy off-peak. lock_timeout only bounds the wait to take the lock.
-- Production dry-run, 2026-12-13 (read-only copy restored locally, see
--   20270310085000): chart_of_accounts +44 rows (289590 «Partidas por
--   Clasificar», one per chart, 39 organizations; no 2895 had to be created);
--   0 accounting_account_mappings rows changed (11881 before and after).
--   Second run: 0 changes.
-- Approval: Rafael, decision P1 = B (2026-12-11) on the suspense account and
--   the origin of each mapping.
-- Snapshot: data copy for the dry-run taken 2026-12-13 04:58 -05; an RDS
--   snapshot of production is mandatory right before the deploy.
-- Destructive operations: none. FK/cascade risk: none.
-- Idempotency: ADD COLUMN IF NOT EXISTS; INSERTs guarded by
--   NOT EXISTS on (organization, entity IS NOT DISTINCT FROM, code) and by
--   name + ON CONFLICT DO NOTHING.
-- Source of truth: src/common/services/data/system-account-meanings.data.ts
--   (pinned by system-account-meanings.migration.spec.ts).
-- =====================================================

-- r3 H12: accounting_account_mappings is read on every sale: the ALTER below
-- gives up instead of queueing the POS behind a long reader.
SET LOCAL lock_timeout = '5s';

-- 1. origin column: added, backfilled and set on the rows it moves by
--    20270310085000_account_mapping_defaults_to_auxiliaries (step 2a, r9 H1),
--    BEFORE that migration moves rows, so the backfill sees the code the
--    system or the merchant wrote in production. Kept here only as a guard
--    for a database where it is missing (no backfill: the default 'user'
--    respects every row).
ALTER TABLE accounting_account_mappings
  ADD COLUMN IF NOT EXISTS origin VARCHAR(10) NOT NULL DEFAULT 'user';

-- 1b. r3 H12: origin only takes 'user' or 'system'. NOT VALID (no scan under
-- the ACCESS EXCLUSIVE lock); 20270312100100 validates it.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'accounting_account_mappings_origin_check'
  ) THEN
    ALTER TABLE accounting_account_mappings
      ADD CONSTRAINT accounting_account_mappings_origin_check
      CHECK (origin IN ('user', 'system')) NOT VALID;
  END IF;
END $$;

-- 2a. 2895 «Diversos» under an existing grouping 28 when the chart lacks it.
INSERT INTO chart_of_accounts
  (organization_id, accounting_entity_id, code, name, account_type, nature,
   parent_id, level, is_active, accepts_entries, created_at, updated_at)
SELECT p.organization_id, p.accounting_entity_id, '2895', 'Diversos',
       'liability'::account_type_enum, 'credit'::account_nature_enum,
       -- r5 H11: inherits is_active from 28, as 20270310085000 does.
       p.id, p.level + 1, p.is_active, FALSE, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
FROM chart_of_accounts p
WHERE p.code = '28'
  AND p.accepts_entries = FALSE
  AND p.account_type = 'liability'::account_type_enum
  -- r3 H13: only under the real «Otros pasivos» grouping.
  AND lower(translate(p.name, 'ÁÉÍÓÚÜÑáéíóúüñ', 'AEIOUUNaeiouun')) LIKE '%otros pasivos%'
  AND NOT EXISTS (
    SELECT 1 FROM chart_of_accounts c
    WHERE c.organization_id = p.organization_id
      AND c.accounting_entity_id IS NOT DISTINCT FROM p.accounting_entity_id
      AND c.code = '2895'
  )
ON CONFLICT DO NOTHING;

-- 2b. 289590 «Partidas por Clasificar» under 2895 «Diversos» (grouping), when
--     the chart has no suspense account yet and the code is free.
INSERT INTO chart_of_accounts
  (organization_id, accounting_entity_id, code, name, account_type, nature,
   parent_id, level, is_active, accepts_entries, created_at, updated_at)
SELECT p.organization_id, p.accounting_entity_id, '289590', 'Partidas por Clasificar',
       'liability'::account_type_enum, 'credit'::account_nature_enum,
       -- r5 H11: inherits is_active from 2895 (no active leaf under an
       -- inactive parent); the engine then creates it on demand if needed.
       p.id, p.level + 1, p.is_active, TRUE, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
FROM chart_of_accounts p
WHERE p.code = '2895'
  AND p.accepts_entries = FALSE
  AND p.account_type = 'liability'::account_type_enum
  AND lower(translate(btrim(p.name), 'ÁÉÍÓÚÜÑáéíóúüñ', 'AEIOUUNaeiouun')) LIKE '%diversos%'
  AND NOT EXISTS (
    SELECT 1 FROM chart_of_accounts c
    WHERE c.organization_id = p.organization_id
      AND c.accounting_entity_id IS NOT DISTINCT FROM p.accounting_entity_id
      AND (
        c.code = '289590'
        OR lower(translate(btrim(c.name), 'ÁÉÍÓÚÜÑáéíóúüñ', 'AEIOUUNaeiouun')) LIKE '%partidas por clasificar%'
      )
  )
ON CONFLICT DO NOTHING;
