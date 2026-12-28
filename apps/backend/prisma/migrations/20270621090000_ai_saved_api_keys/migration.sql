-- QUI-1479: claves guardadas del motor de IA. Una clave se guarda una vez y los
-- modelos la señalan; al cambiarla, cambian todos los que la usan.
--
-- DATA IMPACT:
--   Tables affected: ai_api_keys (nueva), ai_engine_configs (1 columna nueva, opcional).
--   Expected row changes:
--     * ai_api_keys: +1 fila, «OpenRouter principal», VACÍA (sin valor).
--     * ai_engine_configs: api_key_id pasa de NULL a esa fila en los modelos cuya
--       dirección es la de OpenRouter, activos e inactivos. Ninguna otra columna cambia.
--   Destructive operations: ninguna. No se lee, copia ni modifica ninguna clave existente.
--   Behavior: una clave guardada vacía no se usa; cada modelo sigue con la que ya tiene.
--   FK/cascade risk: ninguno. La FK nueva es ON DELETE RESTRICT.
--   Idempotency: IF NOT EXISTS y pg_constraint. Los modelos se conectan solo en la
--     misma sentencia que crea la fila: repetirla no vuelve a conectar nada.
--   Approval: pedido explícito de Rafael (QUI-1479, 2026-12-28).

SET LOCAL lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS "ai_api_keys" (
  "id"               SERIAL PRIMARY KEY,
  "name"             VARCHAR(100) NOT NULL,
  "provider"         VARCHAR(100) NOT NULL,
  "value_encrypted"  TEXT,
  "last4"            VARCHAR(4),
  "is_default"       BOOLEAN NOT NULL DEFAULT false,
  "expires_at"       DATE,
  "last_tested_at"   TIMESTAMP(6),
  "last_test_ok"     BOOLEAN,
  "value_updated_at" TIMESTAMP(6),
  "created_at"       TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at"       TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE UNIQUE INDEX IF NOT EXISTS "ai_api_keys_name_key" ON "ai_api_keys" ("name");

-- Una sola clave por defecto por proveedor.
CREATE UNIQUE INDEX IF NOT EXISTS "ai_api_keys_default_provider_key"
  ON "ai_api_keys" ("provider") WHERE "is_default";

ALTER TABLE "ai_engine_configs" ADD COLUMN IF NOT EXISTS "api_key_id" INTEGER;

CREATE INDEX IF NOT EXISTS "ai_engine_configs_api_key_id_idx"
  ON "ai_engine_configs" ("api_key_id");

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ai_engine_configs_api_key_id_fkey') THEN
    ALTER TABLE "ai_engine_configs" ADD CONSTRAINT "ai_engine_configs_api_key_id_fkey"
      FOREIGN KEY ("api_key_id") REFERENCES "ai_api_keys"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
END $$;

-- La clave por defecto, vacía, y sus modelos. Se decide por la dirección a la que
-- llama el modelo, no por la etiqueta del proveedor. Los modelos «typesafe/» sin
-- dirección escrita también llaman a OpenRouter.
WITH "created" AS (
  INSERT INTO "ai_api_keys" ("name", "provider", "is_default")
  VALUES ('OpenRouter principal', 'openrouter', true)
  ON CONFLICT DO NOTHING
  RETURNING "id"
)
UPDATE "ai_engine_configs" AS c
SET "api_key_id" = "created"."id"
FROM "created"
WHERE c."api_key_id" IS NULL
  AND (
    lower(btrim(c."base_url")) ~ '^https://openrouter\.ai\.?(:443)?([/?#]|$)'
    OR (btrim(COALESCE(c."base_url", '')) = '' AND c."model_id" LIKE 'typesafe/%')
  );
