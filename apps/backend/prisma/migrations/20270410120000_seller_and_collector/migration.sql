-- QUI-1284: separar quién vendió de quién cobró.
--
--   store_users.seller_code         código de vendedor (mayúsculas). Único por
--                                   tienda (índice en 20270410120200).
--   orders.seller_user_id           vendedor, cuando no es quien registró la
--                                   orden. NULL = el vendedor es created_by_user_id.
--   payments.collected_by_user_id   persona que recibió el pago. NULL = sin persona
--                                   (en línea) o pago anterior a la columna.
--
-- DATA IMPACT:
--   Tables affected: store_users, orders, payments (1 columna NUEVA nula en cada una).
--   Expected row changes: 0. No DML. Sin backfill: en las ventas anteriores el
--     vendedor se deduce de quien creó la orden y el cobrador del movimiento de caja.
--   Destructive operations: ninguna. Sin DROP, UPDATE, DELETE ni TRUNCATE.
--   FK/cascade risk: 2 FKs a users con ON DELETE SET NULL (igual que
--     orders.created_by_user_id); ninguna CASCADE.
--   Locks: ADD COLUMN nula (solo metadatos) y FKs NOT VALID bajo lock_timeout; se
--     validan en 20270410120100 sin frenar escrituras.
--   Idempotency: IF NOT EXISTS y guardas sobre pg_constraint.

SET LOCAL lock_timeout = '5s';

ALTER TABLE "store_users" ADD COLUMN IF NOT EXISTS "seller_code" VARCHAR(20);
ALTER TABLE "orders" ADD COLUMN IF NOT EXISTS "seller_user_id" INTEGER;
ALTER TABLE "payments" ADD COLUMN IF NOT EXISTS "collected_by_user_id" INTEGER;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'orders_seller_user_id_fkey') THEN
    ALTER TABLE "orders" ADD CONSTRAINT "orders_seller_user_id_fkey"
      FOREIGN KEY ("seller_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE NO ACTION NOT VALID;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'payments_collected_by_user_id_fkey') THEN
    ALTER TABLE "payments" ADD CONSTRAINT "payments_collected_by_user_id_fkey"
      FOREIGN KEY ("collected_by_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE NO ACTION NOT VALID;
  END IF;
END $$;
