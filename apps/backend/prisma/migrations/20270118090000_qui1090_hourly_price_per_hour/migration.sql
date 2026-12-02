-- QUI-1090 (S2, T3) — Servicios por hora: los precios guardados pasan a ser
-- tarifa por hora.
--
-- Por qué: desde QUI-1090 (B8) el resolver de precios cobra un servicio
-- `per_hour` como `precio × horas` (horas = service_duration_minutes / 60, la
-- duración de la variante si la tiene) en POS, ecommerce y reservas. Hasta hoy
-- esos servicios guardaban el TOTAL y se cobraba sin multiplicar. Sin esta
-- migración un servicio de 3 h guardado con 150.000 pasaría a cobrar 450.000.
-- Esta migración divide los precios guardados entre las horas para que el
-- total que se cobra hoy NO cambie (regla F del ticket, aprobada por Rafael:
-- «los datos actuales se migran o toman valores por defecto que mantengan el
-- comportamiento de hoy»).
--
-- Antes / después (ejemplos):
--   180 min, base 150.000            → 50.000/h      → 50.000 × 3   = 150.000
--   180 min, oferta 120.000          → 40.000/h      → 40.000 × 3   = 120.000
--    30 min, base  40.000            → 80.000/h      → 80.000 × 0,5 =  40.000
--    90 min, base 100.000            → 66.666/h      → 66.666 × 1,5 =  99.999
--      (P2-4: un precio sin centavos —COP— nunca queda con centavos: si la
--      división no es exacta, la tarifa se redondea al múltiplo más cercano que
--      da un total en unidades enteras. Diferencia máxima: media unidad de ese
--      múltiplo × horas, p. ej. 1 peso en 90 min. Con 66.666,67/h el total
--      sería 100.000,01 y la factura DIAN mostraría un centavo.)
--    precio con centavos (USD) 10,50 en 90 min → 7,00/h → 10,50 (2 decimales)
--   variante de 60 min sin precio propio en un servicio de 180 min a 150.000
--                                    → variante 150.000/h → 150.000 × 1 = 150.000
--
-- Alcance (todo lo demás queda intacto; cost_price nunca se toca):
--   Producto "migrado": product_type = 'service', service_pricing_type =
--     'per_hour', service_duration_minutes > 0.
--   1. product_variants.price_override y .sale_price (> 0) cuyo tipo de cobro
--      y duración EFECTIVOS (los de la variante o, si no los tiene, los del
--      producto) son 'per_hour' y > 0, en un producto tipo servicio: ÷ horas
--      de la variante. Misma regla con la que el resolver multiplica la
--      variante (`resolveServicePriceFactor`).
--   2. Variantes SIN precio propio (price_override NULL o <= 0) que hoy cobran
--      el base_price del producto y cuyo factor efectivo difiere del factor
--      del producto (duración propia distinta, o tipo de cobro propio
--      distinto): se materializa price_override = base_price ANTERIOR del
--      producto ÷ horas efectivas de la variante (1 si la variante no cobra
--      por hora). Corre ANTES de dividir el producto, así lee el valor previo.
--      Si la variante hereda tipo y duración del producto no se toca: hereda
--      el base_price ya dividido y su total coincide.
--      Oferta (r2-P2-3): si el producto está en oferta y hoy esa oferta aplica
--      (is_on_sale, 0 < sale_price < base_price) y la variante no tiene oferta
--      propia activa (is_on_sale AND sale_price > 0), la variante cobra hoy
--      products.sale_price. Como el price_override materializado le gana a la
--      oferta del producto, se materializa también la oferta en la variante:
--      sale_price = sale_price ANTERIOR del producto ÷ horas efectivas (misma
--      función, sin centavos en precios enteros) e is_on_sale = true. Así el
--      total cobrado no cambia. Una oferta guardada pero inactiva en la
--      variante (is_on_sale = false) se sobrescribe con la del producto.
--      Nota: el override y la oferta materializados quedan fijos; cambios
--      futuros del producto ya no llegan a esas variantes.
--   3. products.base_price y products.sale_price (> 0) de los productos
--      migrados: ÷ horas.
--
-- DATA IMPACT:
--   Tables affected: products (base_price, sale_price, updated_at),
--     product_variants (price_override, sale_price, updated_at); tabla nueva
--     _qui1090_hourly_price_migration (marcador de una sola fila con conteos).
--   Expected row changes: servicios por hora con duración > 0 y precio u
--     oferta > 0, sus variantes con precio u oferta propia, y las variantes
--     sin precio propio con factor distinto al del producto (con su oferta si
--     el producto está en oferta, r2-P2-3). Conteo previo
--     (solo lectura, correr antes del deploy; no se ejecutó contra prod):
--       SELECT count(*) FROM products
--        WHERE product_type = 'service' AND service_pricing_type = 'per_hour'
--          AND service_duration_minutes > 0 AND (base_price > 0 OR sale_price > 0);
--     Variantes que heredan la oferta del producto (r2-P2-3):
--       SELECT count(*) FROM product_variants v JOIN products p ON p.id = v.product_id
--        WHERE p.product_type = 'service' AND p.base_price > 0
--          AND COALESCE(v.price_override, 0) <= 0
--          AND p.is_on_sale AND p.sale_price > 0 AND p.sale_price < p.base_price
--          AND NOT (v.is_on_sale AND COALESCE(v.sale_price, 0) > 0)
--          AND (COALESCE(v.service_pricing_type, p.service_pricing_type) = 'per_hour'
--               OR p.service_pricing_type = 'per_hour');
--   Despliegue: aplicar con el código nuevo en la misma ventana (tráfico
--     pausado): el código anterior cobraría la tarifa por hora como total.
--   Tramos de precio (`override_price`) de servicios por hora: no se dividen y
--     el resolver no los multiplica; siguen siendo el total, como hoy.
--   Destructive operations: none (no DELETE/TRUNCATE/DROP; todo UPDATE con WHERE).
--   FK/cascade risk: none (solo columnas de precio).
--   Idempotency: los UPDATE corren solo si esta ejecución inserta la fila 1 del
--     marcador (INSERT ... ON CONFLICT DO NOTHING). Una segunda ejecución no
--     vuelve a dividir ni a materializar.
--   Approval: Rafael (QUI-1090, supuesto Q2 «duración > 0» aprobado el 2-dic;
--     brief fase 2 S2 y fase 3 T3).

CREATE TABLE IF NOT EXISTS "_qui1090_hourly_price_migration" (
  "id" INTEGER NOT NULL,
  "applied_at" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "products_updated" INTEGER NOT NULL DEFAULT 0,
  "variants_updated" INTEGER NOT NULL DEFAULT 0,
  "variants_materialized" INTEGER NOT NULL DEFAULT 0,
  CONSTRAINT "_qui1090_hourly_price_migration_pkey" PRIMARY KEY ("id")
);

-- Tarifa por hora para un precio guardado como total (P2-4). Función de sesión
-- (pg_temp): desaparece al terminar la migración y no deja objetos.
--  - total con centavos → ROUND(total ÷ horas, 2);
--  - total en unidades enteras → la división exacta si su total vuelve a ser el
--    mismo; si no, el múltiplo de `paso` más cercano, donde `paso` es la menor
--    tarifa (en centavos) cuyo total por `minutes` es entero:
--    6000 / mcd(minutes, 6000) centavos.
CREATE OR REPLACE FUNCTION pg_temp.qui1090_hourly_rate(total NUMERIC, minutes INTEGER)
RETURNS NUMERIC LANGUAGE plpgsql IMMUTABLE AS $f$
DECLARE
  exact NUMERIC := ROUND(total * 60 / minutes, 2);
  step NUMERIC;
BEGIN
  IF total IS NULL OR total <= 0 OR minutes IS NULL OR minutes <= 0 THEN
    RETURN total;
  END IF;
  IF total <> TRUNC(total) OR ROUND(exact * minutes / 60, 2) = total THEN
    RETURN exact;
  END IF;
  step := (6000 / GCD(minutes, 6000))::NUMERIC / 100;
  RETURN GREATEST(step, ROUND(total * 60 / minutes / step) * step);
END
$f$;

DO $$
DECLARE
  claimed INTEGER;
  n_products INTEGER := 0;
  n_variants INTEGER := 0;
  n_materialized INTEGER := 0;
BEGIN
  INSERT INTO "_qui1090_hourly_price_migration" ("id") VALUES (1)
  ON CONFLICT ("id") DO NOTHING;
  GET DIAGNOSTICS claimed = ROW_COUNT;

  IF claimed = 0 THEN
    RAISE NOTICE 'QUI-1090: los precios por hora ya se migraron; no se vuelven a dividir.';
    RETURN;
  END IF;

  -- 1. Variantes con precio u oferta propios: ÷ horas efectivas de la variante.
  --    Va antes del paso 2 para no dividir otra vez lo que el paso 2 materializa.
  UPDATE "product_variants" AS v
     SET "price_override" = CASE
           WHEN v."price_override" > 0 THEN pg_temp.qui1090_hourly_rate(
             v."price_override", COALESCE(v."service_duration_minutes", p."service_duration_minutes"))
           ELSE v."price_override" END,
         "sale_price" = CASE
           WHEN v."sale_price" > 0 THEN pg_temp.qui1090_hourly_rate(
             v."sale_price", COALESCE(v."service_duration_minutes", p."service_duration_minutes"))
           ELSE v."sale_price" END,
         "updated_at" = CURRENT_TIMESTAMP
    FROM "products" AS p
   WHERE p."id" = v."product_id"
     AND p."product_type" = 'service'
     AND COALESCE(v."service_pricing_type", p."service_pricing_type") = 'per_hour'
     AND COALESCE(v."service_duration_minutes", p."service_duration_minutes") > 0
     AND (v."price_override" > 0 OR v."sale_price" > 0);
  GET DIAGNOSTICS n_variants = ROW_COUNT;

  -- 2. Variantes sin precio propio cuyo factor difiere del del producto: se fija
  --    el precio que cobran hoy (base_price ANTERIOR del producto) ÷ su factor.
  WITH eff AS (
    SELECT v."id",
           p."base_price" AS old_base,
           -- r2-P2-3: oferta del producto que la variante cobra hoy (rule 3 del resolver).
           CASE WHEN p."is_on_sale" AND p."sale_price" > 0 AND p."sale_price" < p."base_price"
                     AND NOT (v."is_on_sale" AND COALESCE(v."sale_price", 0) > 0)
                THEN p."sale_price" END AS old_sale,
           (COALESCE(v."service_pricing_type", p."service_pricing_type") = 'per_hour'
             AND COALESCE(v."service_duration_minutes", p."service_duration_minutes") > 0) AS v_hourly,
           COALESCE(v."service_duration_minutes", p."service_duration_minutes") AS v_minutes,
           (p."service_pricing_type" = 'per_hour' AND p."service_duration_minutes" > 0) AS p_migrated,
           p."service_duration_minutes" AS p_minutes
      FROM "product_variants" AS v
      JOIN "products" AS p ON p."id" = v."product_id"
     WHERE p."product_type" = 'service'
       AND p."base_price" > 0
       AND COALESCE(v."price_override", 0) <= 0
  )
  UPDATE "product_variants" AS v
     SET "price_override" = CASE
           WHEN eff.v_hourly THEN pg_temp.qui1090_hourly_rate(eff.old_base, eff.v_minutes)
           ELSE eff.old_base END,
         "sale_price" = CASE
           WHEN eff.old_sale IS NULL THEN v."sale_price"
           WHEN eff.v_hourly THEN pg_temp.qui1090_hourly_rate(eff.old_sale, eff.v_minutes)
           ELSE eff.old_sale END,
         "is_on_sale" = (eff.old_sale IS NOT NULL) OR v."is_on_sale",
         "updated_at" = CURRENT_TIMESTAMP
    FROM eff
   WHERE v."id" = eff."id"
     AND (eff.v_hourly OR eff.p_migrated)
     AND NOT (eff.v_hourly AND eff.p_migrated AND eff.v_minutes = eff.p_minutes);
  GET DIAGNOSTICS n_materialized = ROW_COUNT;

  -- 3. Productos: base y oferta ÷ horas.
  UPDATE "products"
     SET "base_price" = CASE
           WHEN "base_price" > 0 THEN pg_temp.qui1090_hourly_rate("base_price", "service_duration_minutes")
           ELSE "base_price" END,
         "sale_price" = CASE
           WHEN "sale_price" > 0 THEN pg_temp.qui1090_hourly_rate("sale_price", "service_duration_minutes")
           ELSE "sale_price" END,
         "updated_at" = CURRENT_TIMESTAMP
   WHERE "product_type" = 'service'
     AND "service_pricing_type" = 'per_hour'
     AND "service_duration_minutes" > 0
     AND ("base_price" > 0 OR "sale_price" > 0);
  GET DIAGNOSTICS n_products = ROW_COUNT;

  UPDATE "_qui1090_hourly_price_migration"
     SET "products_updated" = n_products,
         "variants_updated" = n_variants,
         "variants_materialized" = n_materialized
   WHERE "id" = 1;

  RAISE NOTICE 'QUI-1090: % servicios, % variantes con precio propio y % variantes materializadas pasaron a tarifa por hora.',
    n_products, n_variants, n_materialized;
END $$;
