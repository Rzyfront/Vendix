-- =============================================================================
-- Velocidad · E4 — catalog_changes: avisa que cambió el catálogo de una tienda
-- -----------------------------------------------------------------------------
-- DATA IMPACT: none. Schema-only, additive.
--   * CREATE TABLE catalog_changes (nueva, vacía, sin FK).
--   * CREATE FUNCTION + un trigger AFTER en cada tabla que alimenta la copia del
--     catálogo público. No leen ni cambian filas existentes al instalarse.
--   * No row updates / deletes / truncates.
--   * Idempotente: IF NOT EXISTS, CREATE OR REPLACE y triggers guardados con
--     pg_trigger.
--
-- Por qué en la base: es el único punto por el que pasan el panel, la API, Vex,
-- los importadores, los procesos automáticos y el SQL directo, y el aviso se
-- confirma (o se deshace) junto con el cambio.
--
-- No crea esperas entre ventas o ediciones: cada transacción escribe su propia
-- fila (store_id, txid). Existencias, usos de promociones y `updated_at` no
-- avisan: no se guardan en la copia.
--
-- Rollback: CATALOG_COPY=off en el backend apaga la copia. Para quitar además
-- los triggers: DROP FUNCTION "catalog_copy_touch"() CASCADE (solo borra los
-- triggers de esta migración).
-- =============================================================================

-- Bloquea la escritura de las 22 tablas, una por una, y las suelta todas al
-- terminar. Si alguna sigue ocupada tras 5 s, la migración falla entera, no
-- queda nada a medias y la publicación SE DETIENE: no se reintenta sola.
-- Publicar en hora de poco uso. Si falla, comprobar que no quedó nada aplicado,
-- correr esto y volver a publicar:
--   npx prisma migrate resolve --rolled-back 20270429090000_catalog_copy_versions
SET LOCAL lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS "catalog_changes" (
  "store_id" INTEGER NOT NULL,
  "txid" BIGINT NOT NULL,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "catalog_changes_pkey" PRIMARY KEY ("store_id", "txid")
);

-- TG_ARGV[0] dice cómo llegar a la tienda desde la fila.
CREATE OR REPLACE FUNCTION "catalog_copy_touch"() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  ignored CONSTANT text[] := ARRAY['updated_at', 'stock_quantity', 'usage_count'];
  old_row jsonb;
  new_row jsonb;
  item jsonb;
BEGIN
  IF TG_OP <> 'INSERT' THEN old_row := to_jsonb(OLD) - ignored; END IF;
  IF TG_OP <> 'DELETE' THEN new_row := to_jsonb(NEW) - ignored; END IF;
  IF TG_OP = 'UPDATE' AND old_row = new_row THEN RETURN NULL; END IF;

  -- Si la fila cambia de dueño, avisa a los dos.
  FOR item IN SELECT DISTINCT r FROM unnest(ARRAY[old_row, new_row]) AS r WHERE r IS NOT NULL LOOP
    CASE TG_ARGV[0]
      WHEN 'store' THEN
        INSERT INTO "catalog_changes" ("store_id", "txid")
        SELECT (item->>'store_id')::int, txid_current()
        WHERE item->>'store_id' IS NOT NULL
        ON CONFLICT DO NOTHING;
      WHEN 'product' THEN
        INSERT INTO "catalog_changes" ("store_id", "txid")
        SELECT p."store_id", txid_current() FROM "products" p
        WHERE p."id" = (item->>'product_id')::int
        ON CONFLICT DO NOTHING;
      WHEN 'menu_section' THEN
        INSERT INTO "catalog_changes" ("store_id", "txid")
        SELECT s."store_id", txid_current() FROM "menu_sections" s
        WHERE s."id" = (item->>'menu_section_id')::int
        ON CONFLICT DO NOTHING;
      WHEN 'promotion' THEN
        INSERT INTO "catalog_changes" ("store_id", "txid")
        SELECT p."store_id", txid_current() FROM "promotions" p
        WHERE p."id" = (item->>'promotion_id')::int
        ON CONFLICT DO NOTHING;
      -- Un impuesto o una categoría puede ser de la organización: avisa a todas
      -- las tiendas con productos que lo usan.
      WHEN 'tax' THEN
        INSERT INTO "catalog_changes" ("store_id", "txid")
        SELECT DISTINCT p."store_id", txid_current()
        FROM "product_tax_assignments" a JOIN "products" p ON p."id" = a."product_id"
        WHERE a."tax_category_id" = COALESCE(item->>'tax_category_id', item->>'id')::int
        ON CONFLICT DO NOTHING;
      WHEN 'category' THEN
        INSERT INTO "catalog_changes" ("store_id", "txid")
        SELECT DISTINCT p."store_id", txid_current()
        FROM "product_categories" c JOIN "products" p ON p."id" = c."product_id"
        WHERE c."category_id" = (item->>'id')::int
        ON CONFLICT DO NOTHING;
    END CASE;
  END LOOP;
  RETURN NULL;
EXCEPTION WHEN OTHERS THEN
  -- Guardar un producto nunca falla por la copia: vence sola en minutos.
  RAISE WARNING 'catalog_copy_touch(%): %', TG_TABLE_NAME, SQLERRM;
  RETURN NULL;
END;
$$;

DO $$
DECLARE
  target text[];
BEGIN
  FOREACH target SLICE 1 IN ARRAY ARRAY[
    ['products', 'store'],
    ['product_images', 'product'],
    ['product_variants', 'product'],
    ['product_categories', 'product'],
    ['product_tax_assignments', 'product'],
    ['product_price_tier_assignments', 'product'],
    ['product_price_tier_overrides', 'product'],
    ['price_tiers', 'store'],
    ['categories', 'category'],
    ['brands', 'store'],
    ['tax_categories', 'tax'],
    ['tax_rates', 'tax'],
    ['store_settings', 'store'],
    ['menus', 'store'],
    ['menu_sections', 'store'],
    ['menu_section_items', 'menu_section'],
    ['menu_availability_windows', 'store'],
    ['lodging_unit_types', 'product'],
    ['promotions', 'store'],
    ['promotion_products', 'promotion'],
    ['promotion_categories', 'promotion'],
    ['promotion_quantity_tiers', 'promotion']
  ] LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_trigger
      WHERE tgname = 'catalog_copy_touch' AND tgrelid = to_regclass(quote_ident(target[1]))
    ) THEN
      EXECUTE format(
        'CREATE TRIGGER "catalog_copy_touch" AFTER INSERT OR UPDATE OR DELETE ON %I
           FOR EACH ROW EXECUTE FUNCTION "catalog_copy_touch"(%L)',
        target[1], target[2]
      );
    END IF;
  END LOOP;
END $$;
