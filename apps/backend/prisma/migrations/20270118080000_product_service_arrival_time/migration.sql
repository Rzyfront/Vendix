-- QUI-1090 (B1) — Hora de llegada de un servicio de varios días.
--
-- Un servicio que dura días no pide hora al reservar: la tienda configura una
-- hora de llegada (HH:mm) que se le informa al cliente y se usa como hora de
-- inicio de la reserva cuando existe.
--
-- DATA IMPACT:
--   - products: columna nueva `service_arrival_time VARCHAR(5) NULL`.
--     Todas las filas existentes quedan en NULL (= comportamiento actual).
--   - Sin backfill, sin UPDATE/DELETE, sin cambios de FK.
-- Destructive operations: none
-- Idempotency: ADD COLUMN IF NOT EXISTS

ALTER TABLE "products" ADD COLUMN IF NOT EXISTS "service_arrival_time" VARCHAR(5);
