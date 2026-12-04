-- =====================================================================
-- F8 · M1b — Asigna cada resolución en uso a las tiendas que hoy facturan
-- con ella (organizaciones con fiscal_scope = ORGANIZATION).
--
-- ⚠️ MIGRATION ALERT — DATA MIGRATION (insert-only). Requires Rafael's explicit
-- approval and a production snapshot before deploy (CLAUDE.md §6.3).
--
-- DATA IMPACT:
--   Tables affected: invoice_resolution_establishments (INSERT only,
--     source = 'migration_f8')
--   Tables preserved: invoice_resolutions (prefix, range, current_number,
--     store_id untouched), invoices, stores (no UPDATE, no DELETE)
--   Expected row changes: one row per (resolution R, store S) where
--     - R.organization has fiscal_scope = 'ORGANIZATION',
--     - R belongs to the organization-level accounting entity (store_id NULL),
--     - R.document_type IN (sales_invoice, support_document,
--       pos_equivalent_document), R.is_active, R.archived_at IS NULL,
--       R.valid_to >= now(),
--     - S issued at least one invoice whose resolution has the same entity
--       and document type as R (covers range renewals: a store that billed
--       with an expired range keeps billing with its renewal).
--     Expected count = result of query Q2 below, run read-only in production
--     right before deploy.
--   Destructive operations: none
--   FK/cascade risk: none (insert-only; new FKs are ON DELETE RESTRICT)
--   Idempotency: ON CONFLICT (invoice_resolution_id, store_id) DO NOTHING
--   Rollback: DELETE FROM invoice_resolution_establishments
--               WHERE source = 'migration_f8';
--     (only rows inserted here; manual assignments are never touched)
--   Approval: pending — documented in the PR.
--
-- Why (Rafael, Q11): «la numeración la configura la org pero cada tienda debe
-- tener seteada su resolución; si no tiene, no factura». Without this backfill
-- every ORGANIZATION store would stop billing the day F8 ships.
--
-- Read-only pre-deploy queries (attach results to the PR):
--
-- Q1 · stores that bill today in ORGANIZATION orgs, per document type, and
--      whether they will keep a resolution after M1b (0 = cut):
--   WITH billing AS (
--     SELECT DISTINCT o.id AS organization_id, ru.accounting_entity_id,
--            ru.document_type, i.store_id
--     FROM invoices i
--     JOIN invoice_resolutions ru ON ru.id = i.resolution_id
--     JOIN accounting_entities ae ON ae.id = ru.accounting_entity_id
--                                AND ae.store_id IS NULL
--     JOIN organizations o ON o.id = ru.organization_id
--                         AND o.fiscal_scope = 'ORGANIZATION'
--     WHERE ru.document_type IN ('sales_invoice','support_document',
--                                'pos_equivalent_document')
--   )
--   SELECT b.document_type,
--          count(*) AS stores_billing,
--          count(*) FILTER (WHERE EXISTS (
--            SELECT 1 FROM invoice_resolutions r
--            WHERE r.accounting_entity_id = b.accounting_entity_id
--              AND r.document_type = b.document_type
--              AND r.is_active AND r.archived_at IS NULL
--              AND r.valid_to >= now())) AS stores_with_resolution_after_m1b,
--          count(*) FILTER (WHERE NOT EXISTS (
--            SELECT 1 FROM invoice_resolutions r
--            WHERE r.accounting_entity_id = b.accounting_entity_id
--              AND r.document_type = b.document_type
--              AND r.is_active AND r.archived_at IS NULL
--              AND r.valid_to >= now())) AS stores_without_any_valid_resolution
--   FROM billing b GROUP BY b.document_type;
--   (stores_without_any_valid_resolution cannot bill today either: their
--    organization has no valid range for that type.)
--
-- Q3 · active stores of ORGANIZATION orgs that never issued an invoice with an
--      organization resolution. They get no assignment (they do not bill
--      today); after F8 they cannot bill until the organization assigns one:
--   SELECT count(*) FROM stores s
--   JOIN organizations o ON o.id = s.organization_id
--                       AND o.fiscal_scope = 'ORGANIZATION'
--   WHERE s.is_active AND NOT EXISTS (
--     SELECT 1 FROM invoices i
--     JOIN invoice_resolutions ru ON ru.id = i.resolution_id
--     JOIN accounting_entities ae ON ae.id = ru.accounting_entity_id
--                                AND ae.store_id IS NULL
--     WHERE i.store_id = s.id);
--
-- Dry-run (PGlite, representative fixture: renewed shared range used by two
-- stores, POS range, unused support-document range, archived range, internal
-- note series, a STORE-mode org and a leftover store-entity range): billing
-- (store, type) pairs able to bill = 3 before F8, 0 with M1 only, 3 after
-- M1b; re-running M1b inserts nothing.
--
-- Q2 · rows this migration will insert = the SELECT below wrapped in
--      SELECT count(*) FROM (...) x.
-- =====================================================================

INSERT INTO "invoice_resolution_establishments"
  ("invoice_resolution_id", "store_id", "source", "created_at")
SELECT DISTINCT r.id, i.store_id, 'migration_f8', CURRENT_TIMESTAMP
FROM "invoice_resolutions" r
JOIN "organizations" o
  ON o.id = r.organization_id
 AND o.fiscal_scope = 'ORGANIZATION'
JOIN "accounting_entities" ae
  ON ae.id = r.accounting_entity_id
 AND ae.store_id IS NULL
JOIN "invoice_resolutions" ru
  ON ru.accounting_entity_id = r.accounting_entity_id
 AND ru.document_type = r.document_type
JOIN "invoices" i
  ON i.resolution_id = ru.id
JOIN "stores" s
  ON s.id = i.store_id
 AND s.organization_id = r.organization_id
WHERE r.document_type IN ('sales_invoice', 'support_document', 'pos_equivalent_document')
  AND r.is_active = true
  AND r.archived_at IS NULL
  AND r.valid_to >= CURRENT_TIMESTAMP
ON CONFLICT ("invoice_resolution_id", "store_id") DO NOTHING;
