-- =============================================================================
-- Velocidad · E2 — public_image_sizes: copias livianas de las imágenes públicas
-- -----------------------------------------------------------------------------
-- DATA IMPACT: none. Schema-only, additive.
--   * CREATE TABLE public_image_sizes (nueva, vacía). Sin FK: guarda rutas de S3.
--   * No row updates / deletes / truncates. Las imágenes actuales no cambian.
--   * Idempotente: IF NOT EXISTS en tabla e índices.
--
-- Rollback: apagar PUBLIC_IMAGES_BASE_URL; la tabla puede quedar sin uso.
-- =============================================================================

CREATE TABLE IF NOT EXISTS "public_image_sizes" (
  "id" SERIAL NOT NULL,
  "source_key" TEXT NOT NULL,
  "store_id" INTEGER,
  "recipe" VARCHAR(16) NOT NULL,
  "hash" VARCHAR(32) NOT NULL,
  "width" INTEGER NOT NULL,
  "height" INTEGER NOT NULL,
  "widths" INTEGER[],
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "public_image_sizes_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "public_image_sizes_source_key_key"
  ON "public_image_sizes" ("source_key");
CREATE INDEX IF NOT EXISTS "public_image_sizes_store_id_idx"
  ON "public_image_sizes" ("store_id");
