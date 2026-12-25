-- QUI-1397: al devolver dinero sin que vuelva el producto, la persona elige si el
-- pedido lo sigue debiendo o si queda como descuento. Aquí queda qué eligió, cuánto
-- bajó el total del pedido, quién, cuándo y por qué.
--
-- DATA IMPACT:
--   Tables affected: refunds (5 columnas nuevas, todas opcionales).
--   Expected row changes: 0. Sin DML: las devoluciones anteriores quedan en NULL y
--   se leen igual que hoy.
--   Destructive operations: ninguna.
--   FK/cascade risk: ninguno. La FK a users es ON DELETE SET NULL y nace NOT VALID.
--   Idempotency: IF NOT EXISTS y FK protegida con pg_constraint.

SET LOCAL lock_timeout = '5s';

ALTER TABLE "refunds" ADD COLUMN IF NOT EXISTS "order_effect" VARCHAR(10);
ALTER TABLE "refunds" ADD COLUMN IF NOT EXISTS "order_discount_amount" DECIMAL(12,2);
ALTER TABLE "refunds" ADD COLUMN IF NOT EXISTS "order_effect_reason" TEXT;
ALTER TABLE "refunds" ADD COLUMN IF NOT EXISTS "order_effect_by_user_id" INTEGER;
ALTER TABLE "refunds" ADD COLUMN IF NOT EXISTS "order_effect_at" TIMESTAMP(6);

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'refunds_order_effect_by_user_id_fkey') THEN
    ALTER TABLE "refunds" ADD CONSTRAINT "refunds_order_effect_by_user_id_fkey"
      FOREIGN KEY ("order_effect_by_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE NO ACTION NOT VALID;
  END IF;
END $$;
