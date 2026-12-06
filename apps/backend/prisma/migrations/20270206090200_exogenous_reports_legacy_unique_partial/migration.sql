-- FF1 · M9 — Varias generaciones de la misma exógena conviven (R3 · Q17 · DT-50).
--
-- La llave vieja (organization_id, fiscal_year, format_code) rechazaba con P2002
-- una segunda generación del mismo formato y año, y la misma generación para
-- dos NIT de una organización. Se acota a los reportes del motor anterior
-- (generation_number IS NULL); los nuevos quedan cubiertos por
-- exogenous_reports_entity_year_format_generation_key (M8).
--
-- DATA IMPACT:
-- Tables affected: exogenous_reports (unique index only)
-- Expected row changes: none
-- Destructive operations: none on data. The full unique index is replaced by a
--                  partial one on the same columns. Production check is built in:
--                  every existing row already satisfies the full key, so the
--                  partial index (a subset of those rows) always builds.
-- FK/cascade risk: none
-- Idempotency: CREATE UNIQUE INDEX IF NOT EXISTS + DROP INDEX IF EXISTS, in that
--                  order, so legacy reports are never left without a unique key.
-- Approval: requested in the FF1 review fix (P2-1)

CREATE UNIQUE INDEX IF NOT EXISTS "exogenous_reports_legacy_org_year_format_key"
  ON "exogenous_reports"("organization_id", "fiscal_year", "format_code")
  WHERE "generation_number" IS NULL;

DROP INDEX IF EXISTS "exogenous_reports_organization_id_fiscal_year_format_code_key";
