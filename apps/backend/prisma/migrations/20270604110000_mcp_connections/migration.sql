-- QUI-1385: conectar una IA externa a una tienda (solo consultas).
-- `store_mcp_settings`: interruptor de cada tienda; sin fila = apagado.
-- `mcp_activity`: qué consultó cada conexión. Se borra a los 12 meses.
-- Las llaves usan la tabla `store_api_keys`, sin cambios.
--
-- DATA IMPACT:
--   Tables affected: store_mcp_settings (nueva), mcp_activity (nueva).
--   Expected row changes: ninguna. Las dos tablas nacen vacías.
--   Destructive operations: ninguna.
--   FK/cascade risk: ninguno (RESTRICT hacia stores, users y store_api_keys).
--   Idempotency: IF NOT EXISTS.

SET LOCAL lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS "store_mcp_settings" (
  "store_id" INTEGER NOT NULL,
  "enabled" BOOLEAN NOT NULL DEFAULT FALSE,
  "blocked" BOOLEAN NOT NULL DEFAULT FALSE,
  "updated_by" INTEGER,
  "created_at" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "store_mcp_settings_pkey" PRIMARY KEY ("store_id"),
  CONSTRAINT "store_mcp_settings_store_id_fkey" FOREIGN KEY ("store_id")
    REFERENCES "stores"("id") ON DELETE RESTRICT ON UPDATE NO ACTION
);

CREATE TABLE IF NOT EXISTS "mcp_activity" (
  "id" BIGSERIAL NOT NULL,
  "store_id" INTEGER NOT NULL,
  "user_id" INTEGER NOT NULL,
  "api_key_id" INTEGER NOT NULL,
  "action" VARCHAR(80) NOT NULL,
  "outcome" VARCHAR(20) NOT NULL,
  "error_code" VARCHAR(60),
  "duration_ms" INTEGER NOT NULL DEFAULT 0,
  "params" JSONB NOT NULL DEFAULT '{}',
  "created_at" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "mcp_activity_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "mcp_activity_store_id_fkey" FOREIGN KEY ("store_id")
    REFERENCES "stores"("id") ON DELETE RESTRICT ON UPDATE NO ACTION,
  CONSTRAINT "mcp_activity_user_id_fkey" FOREIGN KEY ("user_id")
    REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE NO ACTION,
  CONSTRAINT "mcp_activity_api_key_id_fkey" FOREIGN KEY ("api_key_id")
    REFERENCES "store_api_keys"("id") ON DELETE RESTRICT ON UPDATE NO ACTION
);

CREATE INDEX IF NOT EXISTS "mcp_activity_store_id_created_at_idx"
  ON "mcp_activity" ("store_id", "created_at" DESC);
CREATE INDEX IF NOT EXISTS "mcp_activity_api_key_id_created_at_idx"
  ON "mcp_activity" ("api_key_id", "created_at" DESC);
CREATE INDEX IF NOT EXISTS "mcp_activity_user_id_idx"
  ON "mcp_activity" ("user_id");
CREATE INDEX IF NOT EXISTS "mcp_activity_created_at_idx"
  ON "mcp_activity" ("created_at");
