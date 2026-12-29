-- QUI-1492 · Fidelidad: enlaces con el catálogo, solos en su archivo.
--
-- DATA IMPACT:
--   Tables affected: tablas loyalty_* nuevas y vacías; products, product_variants y categories solo son referidas.
--   Expected row changes: ninguna.
--   Destructive operations: ninguna.
--   FK/cascade risk: RESTRICT; en loyalty_rewards, SET NULL porque el premio guarda copia del producto.
--   Idempotency: IF NOT EXISTS y guardas por catálogo; se puede correr dos veces.
-- lock-audit-ok: las tablas que apuntan nacen vacías; validar no recorre filas y el candado dura un instante.

SET LOCAL lock_timeout = '5s';

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'loyalty_program_versions_reward_product_id_fkey') THEN
    ALTER TABLE "loyalty_program_versions"
      ADD CONSTRAINT "loyalty_program_versions_reward_product_id_fkey"
      FOREIGN KEY ("reward_product_id") REFERENCES "products"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'loyalty_program_versions_reward_variant_id_fkey') THEN
    ALTER TABLE "loyalty_program_versions"
      ADD CONSTRAINT "loyalty_program_versions_reward_variant_id_fkey"
      FOREIGN KEY ("reward_variant_id") REFERENCES "product_variants"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'loyalty_program_items_product_id_fkey') THEN
    ALTER TABLE "loyalty_program_items"
      ADD CONSTRAINT "loyalty_program_items_product_id_fkey"
      FOREIGN KEY ("product_id") REFERENCES "products"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'loyalty_program_items_category_id_fkey') THEN
    ALTER TABLE "loyalty_program_items"
      ADD CONSTRAINT "loyalty_program_items_category_id_fkey"
      FOREIGN KEY ("category_id") REFERENCES "categories"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'loyalty_program_store_items_product_id_fkey') THEN
    ALTER TABLE "loyalty_program_store_items"
      ADD CONSTRAINT "loyalty_program_store_items_product_id_fkey"
      FOREIGN KEY ("product_id") REFERENCES "products"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'loyalty_program_store_items_variant_id_fkey') THEN
    ALTER TABLE "loyalty_program_store_items"
      ADD CONSTRAINT "loyalty_program_store_items_variant_id_fkey"
      FOREIGN KEY ("variant_id") REFERENCES "product_variants"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'loyalty_rewards_product_id_fkey') THEN
    ALTER TABLE "loyalty_rewards"
      ADD CONSTRAINT "loyalty_rewards_product_id_fkey"
      FOREIGN KEY ("product_id") REFERENCES "products"("id") ON DELETE SET NULL ON UPDATE NO ACTION;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'loyalty_rewards_variant_id_fkey') THEN
    ALTER TABLE "loyalty_rewards"
      ADD CONSTRAINT "loyalty_rewards_variant_id_fkey"
      FOREIGN KEY ("variant_id") REFERENCES "product_variants"("id") ON DELETE SET NULL ON UPDATE NO ACTION;
  END IF;
END $$;
