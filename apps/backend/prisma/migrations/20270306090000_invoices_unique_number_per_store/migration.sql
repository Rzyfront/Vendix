-- Numeración POR TIENDA (regla de Rafael, 2026-12-09):
--   «Aunque sean por org, la debe usar por tienda» y «cuando es modo fiscal por
--   tienda, cada tienda tiene sus numeraciones por separado».
--
-- 1. Se borra el índice único viejo (organization_id, invoice_type, invoice_number).
--    Lo creó 20260310055218 con CREATE UNIQUE INDEX y 20260517170000 intentó
--    quitarlo con DROP CONSTRAINT IF EXISTS, que sobre un índice no hace nada:
--    sigue vivo en prod por drift (no está en schema.prisma). Valida una tienda
--    contra otra, así que en modo STORE rechaza el NCVS5 legítimo de una
--    segunda tienda (otro NIT) y cada rechazo quema un consecutivo (Kava 11,
--    Gorrero Licores). Se borra con DROP INDEX, no DROP CONSTRAINT.
-- 2. Se crea el único POR TIENDA (store_id, invoice_type, invoice_number),
--    declarado en schema.prisma.
-- 3. Se queda el único por entidad (accounting_entity_id, invoice_type,
--    invoice_number): en ORGANIZATION es la barrera de que dos tiendas no saquen
--    el mismo consecutivo.
--
-- DATA IMPACT:
-- Tables affected: invoices (solo índices)
-- Expected row changes: 0 filas
-- Destructive operations: DROP INDEX de un índice único (no borra datos)
-- FK/cascade risk: ninguno (ninguna FK depende de ese índice)
-- Pre-check prod 2026-12-09 (solo lectura): invoices.store_id NULL = 0;
--   duplicados (store_id, invoice_type, invoice_number) solo con invoice_number
--   NULL (181 filas: tiendas 105, 114, 115), que no chocan en un índice único.
-- Idempotency: DROP INDEX IF EXISTS / CREATE UNIQUE INDEX IF NOT EXISTS
-- Not touched (siguen vivos por el mismo drift, ver reporte):
--   accounting_entries_organization_id_entry_number_key,
--   fiscal_periods_organization_id_name_key, suppliers_organization_id_code_key.

DROP INDEX IF EXISTS "invoices_organization_id_invoice_type_invoice_number_key";

CREATE UNIQUE INDEX IF NOT EXISTS "invoices_store_id_invoice_type_invoice_number_key"
  ON "invoices"("store_id", "invoice_type", "invoice_number");
