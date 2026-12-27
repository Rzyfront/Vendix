-- Importador universal u3-10 (ODD §18.6.1): una sola cuenta de apertura.
--
-- `opening_balance.equity` («Apertura: patrimonio») manda sobre
-- `inventory.initial_load.equity`: desde esta versión el motor ignora la fila
-- propia de la segunda. Quien eligió otra cuenta para su carga inicial de
-- inventario la perdería, así que su elección se copia a la llave que manda, en
-- el mismo ámbito (organización y tienda) y con el mismo origen.
--
-- DATA IMPACT:
-- Tables affected: accounting_account_mappings
-- Expected row changes: una fila nueva por cada organización o tienda con una
--   elección activa de una persona (origin = 'user') en
--   inventory.initial_load.equity y sin fila de opening_balance.equity.
--   Conteo real de producción: se toma en solo lectura antes de publicar en
--   main y queda en el PR de release
-- Destructive operations: ninguna; la fila original queda como está
-- FK/cascade risk: ninguno; reutiliza los ids de una fila que ya los cumple
-- Idempotency: NOT EXISTS por ámbito; la segunda pasada inserta 0 filas
-- Approval: Perla, 2026-12-26, PERLA-MAPEOS sobre 231d0418aa (diseño aprobado
--   el 2026-12-23, ODD §18.6.1)
-- Snapshot: obligatorio antes del despliegue; queda en el PR de release

INSERT INTO "accounting_account_mappings"
  ("organization_id", "store_id", "accounting_entity_id", "mapping_key", "account_id", "is_active", "origin")
SELECT DISTINCT ON (d."organization_id", d."store_id")
  d."organization_id", d."store_id", d."accounting_entity_id", 'opening_balance.equity', d."account_id", true, d."origin"
FROM "accounting_account_mappings" d
WHERE d."mapping_key" = 'inventory.initial_load.equity'
  AND d."origin" = 'user'
  AND d."is_active" = true
  AND NOT EXISTS (
    SELECT 1 FROM "accounting_account_mappings" c
    WHERE c."organization_id" = d."organization_id"
      AND c."store_id" IS NOT DISTINCT FROM d."store_id"
      AND c."mapping_key" = 'opening_balance.equity'
  )
-- Sin tienda, la unicidad admite repetidas: vale la más reciente.
ORDER BY d."organization_id", d."store_id", d."updated_at" DESC NULLS LAST, d."id" DESC;
