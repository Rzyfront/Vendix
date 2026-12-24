-- =============================================================================
-- Velocidad · E3 — unsaved_image_uploads: fotos subidas que aún no se guardan
-- -----------------------------------------------------------------------------
-- DATA IMPACT: none. Schema-only, additive.
--   * CREATE TABLE unsaved_image_uploads (nueva, vacía). Sin FK: guarda rutas de S3.
--   * No row updates / deletes / truncates. Las fotos actuales no entran aquí.
--   * Idempotente: IF NOT EXISTS en tabla e índices.
--
-- Rollback: UNSAVED_IMAGES_CLEANUP=off; la tabla puede quedar sin uso.
-- =============================================================================

CREATE TABLE IF NOT EXISTS "unsaved_image_uploads" (
  "id" SERIAL NOT NULL,
  "source_key" TEXT NOT NULL,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "unsaved_image_uploads_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "unsaved_image_uploads_source_key_key"
  ON "unsaved_image_uploads" ("source_key");
CREATE INDEX IF NOT EXISTS "unsaved_image_uploads_created_at_idx"
  ON "unsaved_image_uploads" ("created_at");
