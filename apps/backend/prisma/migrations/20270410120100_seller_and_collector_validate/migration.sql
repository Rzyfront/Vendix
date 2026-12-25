-- QUI-1284: valida las FKs creadas NOT VALID en 20270410120000. VALIDATE toma
-- SHARE UPDATE EXCLUSIVE: las ventas y los cobros siguen escribiendo.
--
-- DATA IMPACT: ninguna fila cambia (las columnas acaban de crearse, todas nulas).
--   Idempotency: validar una FK ya validada no hace nada.

SET LOCAL lock_timeout = '5s';

ALTER TABLE "orders" VALIDATE CONSTRAINT "orders_seller_user_id_fkey";
ALTER TABLE "payments" VALIDATE CONSTRAINT "payments_collected_by_user_id_fkey";
