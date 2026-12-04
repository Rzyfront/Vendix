-- ============================================================================
-- F8 · Continuity check for M1 + M1b on a REAL PostgreSQL (P1-3)
-- ============================================================================
--
-- What it proves: after M1 (table) + M1b (backfill) every store that bills
-- today keeps billing with the same resolution it would pick today, nothing
-- outside `invoice_resolution_establishments` changes, M1b is idempotent and
-- its rollback only removes its own rows.
--
-- Where to run it: ONLY on a throwaway database that already has the schema
-- right before F8 and NO data (the guard below aborts otherwise). Never on
-- production or on the shared dev database.
--
--   createdb f8_m1b
--   npx prisma migrate diff --from-empty \
--     --to-schema <schema.prisma at ec4357d63^> --script | psql f8_m1b
--   psql -v ON_ERROR_STOP=1 -d f8_m1b -f scripts/verify-f8-m1b-continuity.sql
--
-- Expected: the NOTICE «F8 M1b continuity: OK …» and exit code 0. Any broken
-- invariant raises an EXCEPTION naming it. Everything runs in one transaction
-- that ends in ROLLBACK: the database is left exactly as it was.
--
-- Synthetic data (organization «Andina», fiscal_scope ORGANIZATION):
--   Norte  issued sales invoices with FE               -> gets FE, FE2, DS, POS
--   Sur    only issued support documents (DS)           -> gets FE, FE2, DS, POS
--   Oeste  only a NUMBERED draft                       -> gets FE, FE2, DS, POS
--   Centro active, never issued                         -> nothing (Q3)
--   Este   active, only an unnumbered draft             -> nothing (Q3)
--   Resolutions of the organization entity: FE (in use), FE2 (range renewal,
--   newest), DS, POS -> assigned; NC (note), OLD (expired), ARCH (archived),
--   INACT (inactive) -> never assigned. NORTE-OWN belongs to Norte's own store
--   entity -> never assigned.
--   Organization «Tienda» (fiscal_scope STORE) with issued invoices and
--   organization «Vacía» (ORGANIZATION, no resolutions) -> nothing.
--   A manual assignment Norte-FE already exists before M1b (re-run after
--   deploy): it must stay `manual` and survive the rollback.
-- ============================================================================

BEGIN;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM organizations) THEN
    RAISE EXCEPTION 'verify-f8-m1b-continuity: the database has data; run it only on an empty throwaway database';
  END IF;
END $$;

-- ---------------------------------------------------------------- seed --
INSERT INTO organizations (id, name, slug, email, fiscal_scope, operating_scope, account_type) VALUES
  (1, 'Andina', 'andina', 'a@example.test', 'ORGANIZATION', 'ORGANIZATION', 'MULTI_STORE_ORG'),
  (2, 'Tienda', 'tienda', 't@example.test', 'STORE', 'STORE', 'SINGLE_STORE'),
  (3, 'Vacia',  'vacia',  'v@example.test', 'ORGANIZATION', 'ORGANIZATION', 'MULTI_STORE_ORG');

INSERT INTO stores (id, name, slug, organization_id, is_active) VALUES
  (11, 'Norte',  'norte',  1, true),
  (12, 'Sur',    'sur',    1, true),
  (13, 'Oeste',  'oeste',  1, true),
  (14, 'Centro', 'centro', 1, true),
  (15, 'Este',   'este',   1, true),
  (21, 'Unica',  'unica',  2, true),
  (31, 'Sola',   'sola',   3, true);

INSERT INTO accounting_entities (id, organization_id, store_id, scope, name) VALUES
  (101, 1, NULL, 'ORGANIZATION', 'Andina (org)'),
  (102, 1, 11,   'STORE',        'Norte (propia)'),
  (201, 2, 21,   'STORE',        'Unica'),
  (301, 3, NULL, 'ORGANIZATION', 'Vacia (org)');

INSERT INTO invoice_resolutions
  (id, organization_id, accounting_entity_id, resolution_number, resolution_date, prefix,
   range_from, range_to, current_number, valid_from, valid_to, document_type, is_active,
   archived_at, created_at)
VALUES
  (1, 1, 101, 'R-FE',    now() - interval '400 days', 'FE',    1,    1000, 37,  now() - interval '400 days', now() + interval '300 days', 'sales_invoice',           true,  NULL,  now() - interval '400 days'),
  (2, 1, 101, 'R-FE2',   now() - interval '10 days',  'FE2',   1001, 2000, 1000, now() - interval '10 days', now() + interval '700 days', 'sales_invoice',           true,  NULL,  now() - interval '10 days'),
  (3, 1, 101, 'R-DS',    now() - interval '200 days', 'DS',    1,    500,  4,   now() - interval '200 days', now() + interval '100 days', 'support_document',        true,  NULL,  now() - interval '200 days'),
  (4, 1, 101, 'R-POS',   now() - interval '200 days', 'POS',   1,    9000, 120, now() - interval '200 days', now() + interval '100 days', 'pos_equivalent_document', true,  NULL,  now() - interval '200 days'),
  (5, 1, 101, 'R-NC',    now() - interval '200 days', 'NC',    1,    9000, 3,   now() - interval '200 days', now() + interval '900 days', 'credit_note',             true,  NULL,  now() - interval '200 days'),
  (6, 1, 101, 'R-OLD',   now() - interval '800 days', 'OLD',   1,    100,  100, now() - interval '800 days', now() - interval '30 days',  'sales_invoice',           true,  NULL,  now() - interval '800 days'),
  (7, 1, 101, 'R-ARCH',  now() - interval '300 days', 'ARCH',  1,    100,  9,   now() - interval '300 days', now() + interval '100 days', 'sales_invoice',           false, now(), now() - interval '300 days'),
  (8, 1, 101, 'R-INACT', now() - interval '300 days', 'INACT', 1,    100,  0,   now() - interval '300 days', now() + interval '100 days', 'sales_invoice',           false, NULL,  now() - interval '300 days'),
  (9, 1, 102, 'R-NOWN',  now() - interval '500 days', 'NOWN',  1,    100,  50,  now() - interval '500 days', now() + interval '100 days', 'sales_invoice',           true,  NULL,  now() - interval '500 days'),
  (10, 2, 201, 'R-UNI',  now() - interval '100 days', 'UNI',   1,    100,  5,   now() - interval '100 days', now() + interval '100 days', 'sales_invoice',           true,  NULL,  now() - interval '100 days');

INSERT INTO invoices (organization_id, store_id, accounting_entity_id, invoice_type, issue_date, status, invoice_number, resolution_id) VALUES
  (1, 11, 101, 'sales_invoice',    now() - interval '3 days', 'accepted', 'FE37', 1),
  (1, 11, 102, 'sales_invoice',    now() - interval '500 days', 'accepted', 'NOWN50', 9),
  (1, 12, 101, 'support_document', now() - interval '2 days', 'sent',     'DS4',  3),
  (1, 13, 101, 'sales_invoice',    now() - interval '1 days', 'draft',    'FE36', 1),
  (1, 15, 101, 'sales_invoice',    now() - interval '1 days', 'draft',    NULL,   NULL),
  (2, 21, 201, 'sales_invoice',    now() - interval '1 days', 'accepted', 'UNI5', 10),
  (3, 31, 301, 'sales_invoice',    now() - interval '1 days', 'accepted', 'X1',   NULL);

-- Fingerprint of everything M1b must not touch.
CREATE TEMP TABLE f8_before AS
SELECT
  (SELECT md5(string_agg(r::text, '|' ORDER BY r.id)) FROM invoice_resolutions r) AS resolutions,
  (SELECT md5(string_agg(i::text, '|' ORDER BY i.id)) FROM invoices i)            AS invoices,
  (SELECT md5(string_agg(s::text, '|' ORDER BY s.id)) FROM stores s)              AS stores;

-- Today's selection (before F8): newest valid org resolution per org and type.
CREATE TEMP TABLE f8_today AS
SELECT DISTINCT ON (r.organization_id, r.document_type)
       r.organization_id, r.document_type, r.id AS resolution_id
FROM invoice_resolutions r
JOIN accounting_entities ae ON ae.id = r.accounting_entity_id AND ae.store_id IS NULL
WHERE r.document_type IN ('sales_invoice', 'support_document', 'pos_equivalent_document')
  AND r.is_active AND r.archived_at IS NULL
  AND r.valid_from <= now() AND r.valid_to >= now()
ORDER BY r.organization_id, r.document_type, r.created_at DESC;

-- ------------------------------------------------------------------ M1 --
\ir ../prisma/migrations/20270204100000_invoice_resolution_establishments/migration.sql

-- A manual assignment made before M1b runs (e.g. a re-run after deploy).
INSERT INTO invoice_resolution_establishments (invoice_resolution_id, store_id, source)
VALUES (1, 11, 'manual');

-- ----------------------------------------------------------------- M1b --
\ir ../prisma/migrations/20270204100100_assign_invoice_resolution_establishments/migration.sql

CREATE TEMP TABLE f8_after_first AS
SELECT invoice_resolution_id, store_id, source FROM invoice_resolution_establishments;

-- Idempotency: a second run inserts nothing.
\ir ../prisma/migrations/20270204100100_assign_invoice_resolution_establishments/migration.sql

-- ---------------------------------------------------------- assertions --
DO $$
DECLARE
  expected text := '1:11:manual,1:12:migration_f8,1:13:migration_f8,'
                || '2:11:migration_f8,2:12:migration_f8,2:13:migration_f8,'
                || '3:11:migration_f8,3:12:migration_f8,3:13:migration_f8,'
                || '4:11:migration_f8,4:12:migration_f8,4:13:migration_f8';
  actual text;
  n int;
BEGIN
  -- 1. Exact assignment set.
  SELECT string_agg(invoice_resolution_id || ':' || store_id || ':' || source, ','
                    ORDER BY invoice_resolution_id, store_id)
    INTO actual FROM invoice_resolution_establishments;
  IF actual IS DISTINCT FROM expected THEN
    RAISE EXCEPTION 'assignment set: expected %, got %', expected, actual;
  END IF;

  -- 2. Idempotent: second run changed nothing.
  SELECT count(*) INTO n FROM (
    (SELECT invoice_resolution_id, store_id, source FROM invoice_resolution_establishments
     EXCEPT SELECT * FROM f8_after_first)
    UNION ALL
    (SELECT * FROM f8_after_first
     EXCEPT SELECT invoice_resolution_id, store_id, source FROM invoice_resolution_establishments)
  ) d;
  IF n <> 0 THEN RAISE EXCEPTION 'idempotency: second run changed % rows', n; END IF;

  -- 3. Nothing else changed.
  IF (SELECT resolutions FROM f8_before) IS DISTINCT FROM
     (SELECT md5(string_agg(r::text, '|' ORDER BY r.id)) FROM invoice_resolutions r) THEN
    RAISE EXCEPTION 'invoice_resolutions changed';
  END IF;
  IF (SELECT invoices FROM f8_before) IS DISTINCT FROM
     (SELECT md5(string_agg(i::text, '|' ORDER BY i.id)) FROM invoices i) THEN
    RAISE EXCEPTION 'invoices changed';
  END IF;
  IF (SELECT stores FROM f8_before) IS DISTINCT FROM
     (SELECT md5(string_agg(s::text, '|' ORDER BY s.id)) FROM stores s) THEN
    RAISE EXCEPTION 'stores changed';
  END IF;

  -- 4. Continuity: for every store that bills today and every type with an
  --    org resolution, F8's selection (newest valid ASSIGNED resolution) is
  --    exactly today's selection.
  SELECT count(*) INTO n
  FROM stores s
  JOIN f8_today t ON t.organization_id = s.organization_id
  JOIN organizations o ON o.id = s.organization_id AND o.fiscal_scope = 'ORGANIZATION'
  WHERE EXISTS (SELECT 1 FROM invoices i WHERE i.store_id = s.id
                  AND i.organization_id = s.organization_id
                  AND (i.status <> 'draft' OR i.invoice_number IS NOT NULL))
    AND t.resolution_id IS DISTINCT FROM (
      SELECT r.id FROM invoice_resolutions r
      JOIN invoice_resolution_establishments e
        ON e.invoice_resolution_id = r.id AND e.store_id = s.id
      WHERE r.document_type = t.document_type
        AND r.is_active AND r.archived_at IS NULL
        AND r.valid_from <= now() AND r.valid_to >= now()
      ORDER BY r.created_at DESC LIMIT 1);
  IF n <> 0 THEN RAISE EXCEPTION 'continuity: % (store, type) pairs select a different resolution', n; END IF;

  -- 5. Q1 of the migration header: pairs cut after M1b must be 0.
  WITH org_res AS (
    SELECT r.* FROM invoice_resolutions r
    JOIN organizations o ON o.id = r.organization_id AND o.fiscal_scope = 'ORGANIZATION'
    JOIN accounting_entities ae ON ae.id = r.accounting_entity_id AND ae.store_id IS NULL
    WHERE r.document_type IN ('sales_invoice','support_document','pos_equivalent_document')
      AND r.is_active AND r.archived_at IS NULL
      AND r.valid_from <= now() AND r.valid_to >= now()),
  billing AS (
    SELECT DISTINCT s.id AS store_id, s.organization_id FROM stores s
    WHERE EXISTS (SELECT 1 FROM invoices i WHERE i.store_id = s.id
                    AND i.organization_id = s.organization_id
                    AND (i.status <> 'draft' OR i.invoice_number IS NOT NULL))),
  pairs AS (
    SELECT DISTINCT b.store_id, r.document_type
    FROM billing b JOIN org_res r ON r.organization_id = b.organization_id)
  SELECT count(*) INTO n FROM pairs p
  WHERE NOT EXISTS (
    SELECT 1 FROM org_res r
    JOIN invoice_resolution_establishments e
      ON e.invoice_resolution_id = r.id AND e.store_id = p.store_id
    WHERE r.document_type = p.document_type);
  IF n <> 0 THEN RAISE EXCEPTION 'Q1: % pairs billing today are cut', n; END IF;

  -- 6. Q3 of the migration header: active stores that never issued (Centro,
  --    Este) get nothing; they are the stores of P1-2.
  SELECT count(*) INTO n FROM stores s
  JOIN organizations o ON o.id = s.organization_id AND o.fiscal_scope = 'ORGANIZATION'
  WHERE s.is_active AND NOT EXISTS (
    SELECT 1 FROM invoices i WHERE i.store_id = s.id
      AND i.organization_id = s.organization_id
      AND (i.status <> 'draft' OR i.invoice_number IS NOT NULL));
  IF n <> 2 THEN RAISE EXCEPTION 'Q3: expected 2 never-issued stores, got %', n; END IF;
  IF EXISTS (SELECT 1 FROM invoice_resolution_establishments WHERE store_id IN (14, 15)) THEN
    RAISE EXCEPTION 'Q3 stores received an assignment';
  END IF;

  -- 7. FK RESTRICT from M1: a store with an assignment cannot be deleted.
  BEGIN
    DELETE FROM stores WHERE id = 12;
    RAISE EXCEPTION 'FK: deleting an assigned store did not fail';
  EXCEPTION WHEN foreign_key_violation THEN NULL;
  END;

  -- 8. Documented rollback removes only M1b rows.
  DELETE FROM invoice_resolution_establishments WHERE source = 'migration_f8';
  SELECT string_agg(invoice_resolution_id || ':' || store_id || ':' || source, ',')
    INTO actual FROM invoice_resolution_establishments;
  IF actual IS DISTINCT FROM '1:11:manual' THEN
    RAISE EXCEPTION 'rollback: expected only 1:11:manual, got %', actual;
  END IF;

  RAISE NOTICE 'F8 M1b continuity: OK (12 assignments, idempotent, continuity 0 diffs, Q1 cut 0, Q3 2, FK restrict, rollback keeps manual)';
END $$;

ROLLBACK;
