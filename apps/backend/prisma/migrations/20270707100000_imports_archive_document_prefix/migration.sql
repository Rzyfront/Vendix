-- Importador universal (QUI-1471): una venta cuyo archivo trae el prefijo en otra
-- columna («FV» | «120») se encuentra con «120», con «FV-120» y con «FV120», sin
-- confundirla con la 120 de otro prefijo. Con el número ya unido no se hallaba
-- con «120» y las compras de un cliente podían mostrar productos de otro.
--
-- DATA IMPACT:
-- Tables affected: import_archive_entries (1 columna nueva, sin DEFAULT)
-- Expected row changes: ninguna. El archivo histórico aún no se ha entregado: la
--   tabla llega vacía con las migraciones 20270707080200 a 20270707090000
-- Destructive operations: ninguna
-- FK/cascade risk: ninguno
-- Idempotency: IF NOT EXISTS

SET LOCAL lock_timeout = '5s';

ALTER TABLE "import_archive_entries" ADD COLUMN IF NOT EXISTS "document_prefix" VARCHAR(16);
