-- Numeración independiente por EMISOR FISCAL (decisión de Rafael, 11-dic-2026):
-- «No importa que diferentes tiendas tengan el mismo prefijo siempre que la
-- numeración sea independiente.»
--
-- La reserva de prefijo+número pasa de la ORGANIZACIÓN a la ENTIDAD CONTABLE
-- (emisor, un NIT). Con el único por organización, dos tiendas con NIT distinto
-- y el mismo prefijo se saltaban los números de la otra. Dentro de un mismo NIT
-- el cruce de rangos lo rechaza la aplicación al crear/editar la resolución
-- (`assertNoSameIssuerRangeOverlap`).
--
-- DATA IMPACT:
-- Tables affected: invoice_number_reservations (solo índices),
--   invoice_number_recycles (solo un índice nuevo, no único)
-- Expected row changes: 0 (no se lee ni se escribe ninguna fila; prod tiene 0
--   reservas). Ningún cursor (`invoice_resolutions.current_number`) se toca.
-- Destructive operations: DROP INDEX del único por organización (no borra datos).
--   El único nuevo `(accounting_entity_id, prefix, number)` es MÁS débil que el
--   anterior (cada entidad pertenece a una sola organización), así que no puede
--   fallar con las filas existentes.
-- FK/cascade risk: ninguna.
-- Locks: tablas pequeñas (no calientes); `lock_timeout` acotado por si acaso.
-- Idempotency: DROP INDEX IF EXISTS / CREATE INDEX IF NOT EXISTS.

SET LOCAL lock_timeout = '5s';

CREATE UNIQUE INDEX IF NOT EXISTS "invoice_number_reservations_entity_prefix_number_key"
  ON "invoice_number_reservations"("accounting_entity_id", "prefix", "number");

DROP INDEX IF EXISTS "invoice_number_reservations_org_prefix_number_key";

-- Lectura por (emisor, prefijo, número) del reciclaje y los números quemados.
CREATE INDEX IF NOT EXISTS "idx_invoice_number_recycles_entity_prefix_number"
  ON "invoice_number_recycles"("accounting_entity_id", "prefix", "number");
