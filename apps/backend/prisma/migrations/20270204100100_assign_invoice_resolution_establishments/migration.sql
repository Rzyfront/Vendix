-- =====================================================================
-- F8 · M1b — Asigna las resoluciones en uso a las tiendas que hoy facturan
-- (organizaciones con fiscal_scope = ORGANIZATION).
--
-- ⚠️ MIGRATION ALERT — DATA MIGRATION (insert-only). Requires Rafael's explicit
-- approval and a production snapshot before deploy (CLAUDE.md §6.3).
--
-- Rule (Rafael, Q11): «la numeración la configura la org pero cada tienda debe
-- tener seteada su resolución; si no tiene, no factura» + «asignar
-- explícitamente a cada tienda que hoy factura con una numeración compartida,
-- para no cortarle la facturación».
--
-- Today, in ORGANIZATION mode, ANY store of the organization numbers with the
-- newest valid organization resolution of each type. To keep exactly that
-- capability for every store that bills, each billing store gets EVERY
-- organization resolution that is usable now or later:
--   R: organization-level entity (accounting_entities.store_id IS NULL) of an
--      organization with fiscal_scope = 'ORGANIZATION'; document_type IN
--      (sales_invoice, support_document, pos_equivalent_document);
--      is_active; archived_at IS NULL; valid_to >= now().
--   S: store of the same organization with at least one issued document
--      (invoices.status <> 'draft' or a numbered draft), of ANY type and ANY
--      resolution — covers range renewals, stores that billed with their own
--      store resolution before the switch, and types the store has not used yet
--      (e.g. its first support document).
-- Selection after M1b is the same as today for those stores (newest valid
-- assigned resolution = newest valid organization resolution).
--
-- DATA IMPACT:
--   Tables affected: invoice_resolution_establishments (INSERT only,
--     source = 'migration_f8')
--   Tables preserved: invoice_resolutions (prefix, range, current_number,
--     store_id untouched), invoices, stores (no UPDATE, no DELETE)
--   Expected row changes: (#R per organization) × (#S per organization);
--     exact count = query Q2 below, run read-only in production right before
--     deploy.
--   Destructive operations: none
--   FK/cascade risk: none (insert-only; the new FKs are ON DELETE RESTRICT)
--   Idempotency: ON CONFLICT (invoice_resolution_id, store_id) DO NOTHING
--   Rollback: DELETE FROM invoice_resolution_establishments
--               WHERE source = 'migration_f8';
--     (only rows inserted here; manual assignments are never touched)
--   Approval: pending — documented in the PR.
--
-- Read-only pre-deploy queries (attach results to the PR):
--
-- Q1 · (store, type) pairs that can bill today and would be cut by F8,
--      before and after M1b (after must be 0):
--   WITH org_res AS (
--     SELECT r.* FROM invoice_resolutions r
--     JOIN organizations o ON o.id = r.organization_id
--                         AND o.fiscal_scope = 'ORGANIZATION'
--     JOIN accounting_entities ae ON ae.id = r.accounting_entity_id
--                                AND ae.store_id IS NULL
--     WHERE r.document_type IN ('sales_invoice','support_document',
--                               'pos_equivalent_document')
--       AND r.is_active AND r.archived_at IS NULL
--       AND r.valid_from <= now() AND r.valid_to >= now()),
--   billing AS (
--     SELECT DISTINCT s.id AS store_id, s.organization_id FROM stores s
--     WHERE EXISTS (SELECT 1 FROM invoices i WHERE i.store_id = s.id
--                     AND i.organization_id = s.organization_id
--                     AND (i.status <> 'draft' OR i.invoice_number IS NOT NULL))),
--   pairs AS (
--     SELECT DISTINCT b.store_id, r.document_type
--     FROM billing b JOIN org_res r ON r.organization_id = b.organization_id)
--   SELECT count(*) AS pairs_billing_today,
--          count(*) FILTER (WHERE NOT EXISTS (
--            SELECT 1 FROM org_res r
--            JOIN invoice_resolution_establishments e
--              ON e.invoice_resolution_id = r.id AND e.store_id = p.store_id
--            WHERE r.document_type = p.document_type)) AS pairs_cut
--   FROM pairs p;
--
-- Q2 · rows this migration will insert: wrap the SELECT below in
--      SELECT count(*) FROM (...) x.
--
-- Q3 · active stores of ORGANIZATION organizations that never issued a
--      document (they get no assignment and, after F8, cannot bill until the
--      organization assigns them a resolution):
--   SELECT count(*) FROM stores s
--   JOIN organizations o ON o.id = s.organization_id
--                       AND o.fiscal_scope = 'ORGANIZATION'
--   WHERE s.is_active AND NOT EXISTS (
--     SELECT 1 FROM invoices i WHERE i.store_id = s.id
--       AND i.organization_id = s.organization_id
--       AND (i.status <> 'draft' OR i.invoice_number IS NOT NULL));
-- =====================================================================

INSERT INTO "invoice_resolution_establishments"
  ("invoice_resolution_id", "store_id", "source", "created_at")
SELECT r.id, s.id, 'migration_f8', CURRENT_TIMESTAMP
FROM "invoice_resolutions" r
JOIN "organizations" o
  ON o.id = r.organization_id
 AND o.fiscal_scope = 'ORGANIZATION'
JOIN "accounting_entities" ae
  ON ae.id = r.accounting_entity_id
 AND ae.store_id IS NULL
JOIN "stores" s
  ON s.organization_id = r.organization_id
WHERE r.document_type IN ('sales_invoice', 'support_document', 'pos_equivalent_document')
  AND r.is_active = true
  AND r.archived_at IS NULL
  AND r.valid_to >= CURRENT_TIMESTAMP
  AND EXISTS (
    SELECT 1 FROM "invoices" i
    WHERE i.store_id = s.id
      AND i.organization_id = s.organization_id
      AND (i.status <> 'draft' OR i.invoice_number IS NOT NULL)
  )
ON CONFLICT ("invoice_resolution_id", "store_id") DO NOTHING;
