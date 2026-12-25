-- QUI-1385: una IA externa propone un cambio y la persona lo aprueba en Vendix.
-- `store_mcp_settings.changes_enabled`: interruptor de cada tienda, apagado.
-- `mcp_change_requests`: qué se propuso, con qué datos y qué pasó.
--
-- DATA IMPACT:
--   Tables affected: store_mcp_settings (columna nueva con valor por defecto) y
--   mcp_change_requests (nueva).
--   Expected row changes: ninguna. Sin DML; los cambios nacen apagados.
--   Destructive operations: ninguna.
--   FK/cascade risk: ninguno (RESTRICT hacia stores, users y store_api_keys).
--   Idempotency: IF NOT EXISTS.

SET LOCAL lock_timeout = '5s';

ALTER TABLE "store_mcp_settings"
  ADD COLUMN IF NOT EXISTS "changes_enabled" BOOLEAN NOT NULL DEFAULT FALSE;

CREATE TABLE IF NOT EXISTS "mcp_change_requests" (
  "id" SERIAL NOT NULL,
  "api_key_id" INTEGER NOT NULL,
  "user_id" INTEGER NOT NULL,
  "store_id" INTEGER NOT NULL,
  "action" VARCHAR(80) NOT NULL,
  "arguments" JSON NOT NULL,
  "summary" TEXT NOT NULL,
  "preview_hash" CHAR(64) NOT NULL,
  "request_hash" CHAR(64) NOT NULL,
  "status" "platform_whatsapp_approval_status_enum" NOT NULL DEFAULT 'pending',
  "result" VARCHAR(500),
  "expires_at" TIMESTAMP(6) NOT NULL,
  "approved_at" TIMESTAMP(6),
  "approved_via" VARCHAR(20),
  "finished_at" TIMESTAMP(6),
  "created_at" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "mcp_change_requests_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "mcp_change_requests_api_key_id_fkey" FOREIGN KEY ("api_key_id")
    REFERENCES "store_api_keys"("id") ON DELETE RESTRICT ON UPDATE NO ACTION,
  CONSTRAINT "mcp_change_requests_user_id_fkey" FOREIGN KEY ("user_id")
    REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE NO ACTION,
  CONSTRAINT "mcp_change_requests_store_id_fkey" FOREIGN KEY ("store_id")
    REFERENCES "stores"("id") ON DELETE RESTRICT ON UPDATE NO ACTION
);

CREATE INDEX IF NOT EXISTS "mcp_change_requests_api_key_id_status_idx"
  ON "mcp_change_requests" ("api_key_id", "status");
CREATE INDEX IF NOT EXISTS "mcp_change_requests_user_id_store_id_created_at_idx"
  ON "mcp_change_requests" ("user_id", "store_id", "created_at" DESC);
CREATE INDEX IF NOT EXISTS "mcp_change_requests_store_id_idx"
  ON "mcp_change_requests" ("store_id");
