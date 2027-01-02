-- Importador universal (QUI-1471, r20 m2): cerrar el mes de cualquier tienda
-- busca los ítems de inventario inicial de la organización. Sin este índice
-- recorre los ítems de todos los negocios que hayan importado.
--
-- DATA IMPACT:
-- Tables affected: import_run_items (1 índice nuevo)
-- Expected row changes: ninguna
-- Destructive operations: ninguna
-- FK/cascade risk: ninguno
-- Idempotency: IF NOT EXISTS

SET LOCAL lock_timeout = '5s';

CREATE INDEX IF NOT EXISTS "import_run_items_organization_id_entity_entity_id_idx"
  ON "import_run_items" ("organization_id", "entity", "entity_id");
