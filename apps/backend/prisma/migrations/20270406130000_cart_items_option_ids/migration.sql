-- QUI-1277 · El carrito de la tienda en línea recuerda las ADICIONES de cada
-- línea, para que el mismo producto con adiciones distintas sean dos líneas.
--
-- DATA IMPACT:
--   Tabla afectada: cart_items (ADD COLUMN con default constante y cambio del
--     índice único de identidad de línea por uno más ancho).
--   Filas esperadas: 0 INSERT / 0 UPDATE / 0 DELETE. Las líneas existentes
--     quedan con `{}` = "sin adiciones", que es lo que son hoy.
--   Destructivo: NO. El único DROP es el del índice que se reemplaza.
--   Idempotente: SÍ. IF NOT EXISTS / IF EXISTS en cada sentencia.
--   Riesgo de FK/cascade: ninguno. `option_ids` no lleva FK: es la elección del
--     comprador y el checkout la valida otra vez contra la tienda y el producto.
--   Precondición: PostgreSQL 15+ por NULLS NOT DISTINCT (igual que el índice
--     que reemplaza, 20260818140000_cart_items_sale_unit).

SET LOCAL lock_timeout = '5s';

ALTER TABLE "cart_items"
  ADD COLUMN IF NOT EXISTS "option_ids" INTEGER[] NOT NULL DEFAULT '{}';

-- Con líneas repetidas de antes, crear el índice abortaría el despliegue: se
-- conserva el anterior y queda el aviso (mismo criterio de 20260818140000).
DO $$
DECLARE
  dup_count INTEGER;
BEGIN
  SELECT count(*) INTO dup_count
  FROM (
    SELECT 1
    FROM "cart_items"
    GROUP BY cart_id, product_id, product_variant_id, applied_price_tier_id, option_ids
    HAVING count(*) > 1
  ) d;

  IF dup_count > 0 THEN
    RAISE WARNING 'cart_items: % grupos de líneas repetidas. Se conserva el índice único anterior.', dup_count;
  ELSE
    CREATE UNIQUE INDEX IF NOT EXISTS "cart_items_line_options_identity_key"
      ON "cart_items"("cart_id", "product_id", "product_variant_id", "applied_price_tier_id", "option_ids")
      NULLS NOT DISTINCT;

    DROP INDEX IF EXISTS "cart_items_line_identity_key";
  END IF;
END $$;
