-- QUI-1518 · «Incluir en la comanda» de un producto que no se prepara: elección
-- propia de la comanda física, separada de la entrega por KDS (`kds_delivery`).
--
-- DATA IMPACT:
--   Tablas afectadas: products (ADD COLUMN nullable, sin default).
--   Filas esperadas: 0 INSERT / 0 UPDATE / 0 DELETE. Los productos quedan en
--     NULL = «según la tienda», y la opción de la tienda nace apagada.
--   Destructivo: NO. Sin DROP, UPDATE, DELETE ni TRUNCATE.
--   Riesgo de FK/cascade: ninguno (sin FKs nuevas).
--   Locks: ADD COLUMN nullable es solo de catálogo (sin reescritura de tabla);
--     bajo lock_timeout.
--   Idempotente: SÍ (IF NOT EXISTS).

SET LOCAL lock_timeout = '5s';

ALTER TABLE "products"
  ADD COLUMN IF NOT EXISTS "paper_delivery" BOOLEAN;
