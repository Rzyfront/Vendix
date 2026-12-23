-- ORDER NOTE (L25): this folder shares its timestamp with 20270311090000_invoice_number_reservations_by_issuer
-- (develop). Prisma orders migrations by full folder name, so the alphabetical
-- order is the one applied. Reviewed: that one only touches the indexes of invoice_number_reservations / invoice_number_recycles; this one only touches withholding_concepts, chart_of_accounts and accounting_account_mappings.
-- Neither migration reads or changes what the other creates, so either order
-- gives the same result. Folders are not renamed.
-- =====================================================
-- Retención en la fuente: cada concepto sembrado en su auxiliar de 2365
-- =====================================================
-- DATA IMPACT:
-- Tables affected:
--   withholding_concepts  ADD COLUMN account_origin (default 'user')
--                         and UPDATE account_code + account_origin of the
--                         rows below (no INSERT, no DELETE).
--   accounting_entries / accounting_entry_lines / withholding_calculations:
--   NOT touched (posted history stays exactly as it is).
-- Expected row changes:
--   Seeded retefuente concepts (RTE_COMPRAS, RTE_SERV_GEN, RTE_SERV_DEC,
--   RTE_HONOR, RTE_HONOR_PN, RTE_ARREND, RTE_OTROS) that still have NO
--   account (account_code IS NULL) get the 2365 auxiliary of their
--   `applies_to`, the same map as RETEFUENTE_ACCOUNT_BY_APPLIES_TO
--   (default-account-mappings.data.ts):
--     purchase -> 236525 Compras, service -> 236520 Servicios,
--     fees -> 236515 Honorarios, rent -> 236530 Arrendamientos,
--     other -> 236570 Otras Retenciones.
--   At most 7 rows per organization (and per accounting entity when the
--   organization has entity-level copies of the seeded concepts).
--   Concepts with an account set by the merchant, RTE_SALARIOS (already on
--   236505), concepts created by the merchant with other codes, and ReteIVA /
--   ReteICA concepts are never touched.
-- Name guard: the auxiliary must exist, active and accepting movements, in
--   the chart the concept posts against (its own accounting entity or the
--   legacy rows without entity; for a concept without entity, any chart of
--   its organization), and EVERY account with that code in that scope must
--   carry the expected name (accent and case insensitive). Charts imported
--   from Decreto 2650 (236520 Comisiones, 236525 Servicios...) therefore keep
--   the concept without account, so it still falls to the editable mapping
--   withholding.practiced.retefuente_payable.
-- Merchant mapping guard: a concept is NOT touched when the merchant chose
--   their own account for withholding.practiced.retefuente_payable
--   (accounting_account_mappings.origin = 'user', is_active) in the scope the
--   engine reads for that concept: organization-wide rows (store_id IS NULL)
--   when the organization's fiscal_scope is ORGANIZATION; the row of the
--   concept's store when it is STORE (any row of the organization when the
--   concept has no store to tell). Those concepts keep posting through the
--   merchant's mapping exactly as before the migration; if that mapping
--   later stops being usable the engine sends the line to the suspense
--   account with a notice.
-- Destructive operations: none.
-- FK/cascade risk: none (account_code is a plain VARCHAR, no FK).
-- Idempotency: only rows with account_code IS NULL are updated; a second run
--   finds them already set and changes nothing.
-- Origin (review r9 H1 of the reopening): the rows this migration fills are
--   the only retefuente concepts whose 2365 auxiliary the SYSTEM wrote in
--   production (the published seed left them without account and published
--   «crear concepto» only stored the merchant's account), so they are marked
--   account_origin = 'system' here, under the same name guard. Every other
--   concept keeps the default 'user' (respected as chosen).
--   20270312110000 only adds the CHECK constraint.
-- Production dry-run, 2026-12-13 (read-only copy restored locally, see
--   20270310085000): withholding_concepts has 0 rows in production, so this
--   migration changes 0 rows there (ADD COLUMN only). Second run: 0 changes.
-- Approval: decision of Rafael for review r9 H1 (PR #1836).
-- Snapshot: data copy for the dry-run taken 2026-12-13 04:58 -05; an RDS
--   snapshot of production is mandatory right before the deploy.

-- Lock: ADD COLUMN takes a brief ACCESS EXCLUSIVE lock on withholding_concepts,
-- which the engine reads when it calculates withholdings. Give up after 5s
-- instead of queueing readers behind a long transaction: the migration then
-- fails and rolls back cleanly (no partial change) and can be re-run.
SET LOCAL lock_timeout = '5s';

ALTER TABLE withholding_concepts
  ADD COLUMN IF NOT EXISTS account_origin VARCHAR(10) NOT NULL DEFAULT 'user';


WITH expected(applies_to, code, name) AS (
  VALUES
    ('purchase', '236525', 'Compras'),
    ('service', '236520', 'Servicios'),
    ('fees', '236515', 'Honorarios'),
    ('rent', '236530', 'Arrendamientos'),
    ('other', '236570', 'Otras Retenciones')
), targets AS (
  SELECT c.id, e.code
  FROM withholding_concepts c
  JOIN expected e ON e.applies_to = c.applies_to::text
  WHERE c.account_code IS NULL
    AND c.withholding_type = 'retefuente'
    AND c.code IN (
      'RTE_COMPRAS', 'RTE_SERV_GEN', 'RTE_SERV_DEC', 'RTE_HONOR',
      'RTE_HONOR_PN', 'RTE_ARREND', 'RTE_OTROS'
    )
    -- The auxiliary exists and is postable in the concept's chart.
    AND EXISTS (
      SELECT 1 FROM chart_of_accounts a
      WHERE a.organization_id = c.organization_id
        AND a.code = e.code
        AND a.is_active = TRUE
        AND a.accepts_entries = TRUE
        AND (
          c.accounting_entity_id IS NULL
          OR a.accounting_entity_id = c.accounting_entity_id
          OR a.accounting_entity_id IS NULL
        )
    )
    -- The merchant's own retefuente mapping keeps governing the concept.
    AND NOT EXISTS (
      SELECT 1
      FROM accounting_account_mappings m
      JOIN organizations o ON o.id = c.organization_id
      LEFT JOIN accounting_entities ce ON ce.id = c.accounting_entity_id
      WHERE m.organization_id = c.organization_id
        AND m.mapping_key = 'withholding.practiced.retefuente_payable'
        AND m.is_active = TRUE
        AND m.origin = 'user'
        AND CASE
          WHEN o.fiscal_scope::text = 'ORGANIZATION' THEN m.store_id IS NULL
          WHEN ce.store_id IS NOT NULL THEN m.store_id = ce.store_id
          ELSE TRUE
        END
    )
    -- No account with that code in the same scope means something else.
    AND NOT EXISTS (
      SELECT 1 FROM chart_of_accounts a
      WHERE a.organization_id = c.organization_id
        AND a.code = e.code
        AND (
          c.accounting_entity_id IS NULL
          OR a.accounting_entity_id = c.accounting_entity_id
          OR a.accounting_entity_id IS NULL
        )
        AND lower(translate(btrim(a.name), 'ÁÉÍÓÚÜÑáéíóúüñ', 'AEIOUUNaeiouun'))
            <> lower(translate(btrim(e.name), 'ÁÉÍÓÚÜÑáéíóúüñ', 'AEIOUUNaeiouun'))
    )
)
UPDATE withholding_concepts w
SET account_code = t.code, account_origin = 'system',
    updated_at = CURRENT_TIMESTAMP
FROM targets t
WHERE w.id = t.id
  AND w.account_code IS NULL;
