-- DATA IMPACT:
-- Decision: F1-Q3 = A (DT-89), approved by Rafael in chat: "Los que el historial
--   permita atribuir a una tienda se asignan a esa tienda. Los demás quedan en solo
--   lectura desde la tienda y solo se editan desde la organización. No inventes dueños."
-- Tables affected:
--   budgets.store_id       NULL -> owning store, only with evidence (below).
--   fixed_assets.store_id  NULL -> owning store, only with evidence (below).
--   audit_logs             one INSERT per row assigned (action UPDATE, old/new store_id,
--                          metadata.migration + metadata.evidence), so every change is traceable.
-- Rows that already have store_id are never read for update nor changed (WHERE store_id IS NULL).
-- Evidence accepted (any other row stays NULL = read-only from the store):
--   E1 (fixed_assets only) its posted accounting entries (source_type 'depreciation.monthly'
--      or 'disposal.fixed_asset', source_id = asset id) carry exactly ONE store of the same
--      organization.
--   E2 (both) the organization has exactly ONE store row (any state) and that store existed
--      when the row was created (stores.created_at <= row.created_at). Before F1 these rows
--      could only be created from a store panel (DomainScopeGuard blocks ORG_ADMIN tokens on
--      /api/store/* and there is no organization endpoint for budgets or fixed assets), so the
--      only store of the organization is the only possible creator.
--   Not evidence: audit_logs (the HTTP audit interceptor never mapped budgets/fixed-assets
--      routes, so it holds no rows for them), created_by_user_id (users may belong to several
--      stores) and fiscal_scope.
--   Budgets: E2 is skipped when another budget with the same organization, fiscal period and
--      name is NULL or already in that store (unique (organization_id, store_id,
--      fiscal_period_id, name)); those duplicates stay NULL instead of failing the deploy.
-- Expected row changes: at most the NULL-store rows matching E1/E2. Count before deploy:
--   SELECT count(*) FROM budgets b WHERE b.store_id IS NULL
--     AND (SELECT count(*) FROM stores s WHERE s.organization_id = b.organization_id) = 1;
--   SELECT count(*) FROM fixed_assets f WHERE f.store_id IS NULL
--     AND (SELECT count(*) FROM stores s WHERE s.organization_id = f.organization_id) = 1;
--   (E1 adds assets of multi-store organizations whose entries name one store; expected 0,
--   since those entries copied the asset's NULL store_id.)
-- Destructive operations: none. No DELETE, no DROP, no TRUNCATE, no schema change.
-- FK/cascade risk: none. budgets.store_id / fixed_assets.store_id -> stores(id) ON DELETE
--   RESTRICT; values assigned are existing stores of the same organization.
-- Idempotency: every UPDATE filters store_id IS NULL and the audit INSERT only reads rows the
--   same statement updated; a second run assigns nothing and inserts nothing.
-- Rollback: rows listed in audit_logs WHERE metadata->>'migration' =
--   '20270126100000_backfill_budgets_fixed_assets_store_owner' (resource_id, old store_id NULL).
-- Approval: chat (F1-Q3 = A). Take a prod snapshot before deploy.

-- E1: fixed assets whose accounting entries name exactly one store of their organization.
WITH evidence AS (
  SELECT fa.id, MIN(ae.store_id) AS store_id
  FROM fixed_assets fa
  JOIN accounting_entries ae
    ON ae.organization_id = fa.organization_id
   AND ae.source_id = fa.id
   AND ae.source_type IN ('depreciation.monthly', 'disposal.fixed_asset')
   AND ae.store_id IS NOT NULL
  JOIN stores s ON s.id = ae.store_id AND s.organization_id = fa.organization_id
  WHERE fa.store_id IS NULL
  GROUP BY fa.id
  HAVING COUNT(DISTINCT ae.store_id) = 1
),
assigned AS (
  UPDATE fixed_assets fa
     SET store_id = e.store_id
    FROM evidence e
   WHERE fa.id = e.id
     AND fa.store_id IS NULL
  RETURNING fa.id, fa.organization_id, fa.store_id
)
INSERT INTO audit_logs (user_id, action, resource, resource_id, old_values, new_values, metadata, organization_id, store_id)
SELECT NULL, 'UPDATE', 'fixed_assets', a.id,
       jsonb_build_object('store_id', NULL),
       jsonb_build_object('store_id', a.store_id),
       jsonb_build_object('migration', '20270126100000_backfill_budgets_fixed_assets_store_owner',
                          'decision', 'F1-Q3=A', 'evidence', 'E1_accounting_entries_single_store'),
       a.organization_id, a.store_id
FROM assigned a;

-- E2: fixed assets of an organization with exactly one store that existed at creation.
WITH evidence AS (
  SELECT fa.id, s.id AS store_id
  FROM fixed_assets fa
  JOIN stores s ON s.organization_id = fa.organization_id
  WHERE fa.store_id IS NULL
    AND fa.created_at IS NOT NULL
    AND s.created_at IS NOT NULL
    AND s.created_at <= fa.created_at
    AND (SELECT COUNT(*) FROM stores s2 WHERE s2.organization_id = fa.organization_id) = 1
),
assigned AS (
  UPDATE fixed_assets fa
     SET store_id = e.store_id
    FROM evidence e
   WHERE fa.id = e.id
     AND fa.store_id IS NULL
  RETURNING fa.id, fa.organization_id, fa.store_id
)
INSERT INTO audit_logs (user_id, action, resource, resource_id, old_values, new_values, metadata, organization_id, store_id)
SELECT NULL, 'UPDATE', 'fixed_assets', a.id,
       jsonb_build_object('store_id', NULL),
       jsonb_build_object('store_id', a.store_id),
       jsonb_build_object('migration', '20270126100000_backfill_budgets_fixed_assets_store_owner',
                          'decision', 'F1-Q3=A', 'evidence', 'E2_single_store_organization'),
       a.organization_id, a.store_id
FROM assigned a;

-- E2: budgets of an organization with exactly one store that existed at creation,
-- skipping duplicates that would break the (organization, store, period, name) key.
WITH evidence AS (
  SELECT b.id, s.id AS store_id
  FROM budgets b
  JOIN stores s ON s.organization_id = b.organization_id
  WHERE b.store_id IS NULL
    AND b.created_at IS NOT NULL
    AND s.created_at IS NOT NULL
    AND s.created_at <= b.created_at
    AND (SELECT COUNT(*) FROM stores s2 WHERE s2.organization_id = b.organization_id) = 1
    AND NOT EXISTS (
      SELECT 1 FROM budgets o
      WHERE o.id <> b.id
        AND o.organization_id = b.organization_id
        AND o.fiscal_period_id = b.fiscal_period_id
        AND o.name = b.name
        AND (o.store_id IS NULL OR o.store_id = s.id)
    )
),
assigned AS (
  UPDATE budgets b
     SET store_id = e.store_id
    FROM evidence e
   WHERE b.id = e.id
     AND b.store_id IS NULL
  RETURNING b.id, b.organization_id, b.store_id
)
INSERT INTO audit_logs (user_id, action, resource, resource_id, old_values, new_values, metadata, organization_id, store_id)
SELECT NULL, 'UPDATE', 'budgets', a.id,
       jsonb_build_object('store_id', NULL),
       jsonb_build_object('store_id', a.store_id),
       jsonb_build_object('migration', '20270126100000_backfill_budgets_fixed_assets_store_owner',
                          'decision', 'F1-Q3=A', 'evidence', 'E2_single_store_organization'),
       a.organization_id, a.store_id
FROM assigned a;
