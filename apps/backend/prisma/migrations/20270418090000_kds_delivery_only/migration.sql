-- QUI-1278 · Entrega por KDS de productos que no se preparan (agua, gaseosa,
-- cerveza): llegan a la pantalla de su estación como «Por entregar».
--
-- DATA IMPACT:
--   Tablas afectadas: products (ADD COLUMN nullable, sin default) y
--     kitchen_ticket_items (ADD COLUMN con default constante false).
--   Filas esperadas: 0 INSERT / 0 UPDATE / 0 DELETE. Los productos quedan en
--     NULL = «según la tienda», y la tienda está en «No» por defecto: nada
--     cambia. Las filas de cocina existentes quedan en false = plato, que es lo
--     que son hoy.
--   Destructivo: NO. Sin DROP, UPDATE, DELETE ni TRUNCATE.
--   Riesgo de FK/cascade: ninguno (sin FKs nuevas).
--   Locks: ADD COLUMN nullable o con default constante es solo de catálogo
--     (sin reescritura de tabla) en PostgreSQL 11+; bajo lock_timeout.
--   Idempotente: SÍ (IF NOT EXISTS).

SET LOCAL lock_timeout = '5s';

ALTER TABLE "products"
  ADD COLUMN IF NOT EXISTS "kds_delivery" BOOLEAN;

ALTER TABLE "kitchen_ticket_items"
  ADD COLUMN IF NOT EXISTS "is_delivery_only" BOOLEAN NOT NULL DEFAULT false;
