-- QUI-1385: conectar una IA iniciando sesión con Vendix.
-- La conexión es una fila más de `store_api_keys`: `auth_method` dice cómo se
-- creó y `oauth_grant_id` la une con sus accesos.
-- `mcp_oauth_clients`: programas registrados. No dan acceso a nada.
-- `mcp_oauth_records`: solicitudes, códigos, accesos y renovaciones; solo huellas.
--
-- DATA IMPACT:
--   Tables affected: store_api_keys (3 columnas), mcp_oauth_clients (nueva),
--     mcp_oauth_records (nueva).
--   Expected row changes: ninguna escritura. Las llaves que ya existen leen
--     auth_method = 'key' por el valor por defecto de la columna.
--   Destructive operations: ninguna.
--   FK/cascade risk: ninguno (sin llaves foráneas nuevas).
--   Idempotency: IF NOT EXISTS.

SET LOCAL lock_timeout = '5s';

ALTER TABLE "store_api_keys"
  ADD COLUMN IF NOT EXISTS "auth_method" VARCHAR(10) NOT NULL DEFAULT 'key',
  ADD COLUMN IF NOT EXISTS "client_name" VARCHAR(120),
  ADD COLUMN IF NOT EXISTS "oauth_grant_id" VARCHAR(64);

CREATE UNIQUE INDEX IF NOT EXISTS "store_api_keys_oauth_grant_id_key"
  ON "store_api_keys" ("oauth_grant_id");

CREATE TABLE IF NOT EXISTS "mcp_oauth_clients" (
  "client_id" VARCHAR(64) NOT NULL,
  "metadata" JSONB NOT NULL,
  "last_used_at" TIMESTAMP(6),
  "created_at" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "mcp_oauth_clients_pkey" PRIMARY KEY ("client_id")
);

CREATE INDEX IF NOT EXISTS "mcp_oauth_clients_created_at_idx"
  ON "mcp_oauth_clients" ("created_at");

CREATE TABLE IF NOT EXISTS "mcp_oauth_records" (
  "kind" VARCHAR(40) NOT NULL,
  "id_hash" CHAR(64) NOT NULL,
  "grant_id" VARCHAR(64),
  "payload" JSONB NOT NULL,
  "consumed_at" TIMESTAMP(6),
  "expires_at" TIMESTAMP(6) NOT NULL,
  "created_at" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "mcp_oauth_records_pkey" PRIMARY KEY ("kind", "id_hash")
);

CREATE INDEX IF NOT EXISTS "mcp_oauth_records_grant_id_idx"
  ON "mcp_oauth_records" ("grant_id");
CREATE INDEX IF NOT EXISTS "mcp_oauth_records_expires_at_idx"
  ON "mcp_oauth_records" ("expires_at");
