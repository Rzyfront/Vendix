-- QUI-1217: permiso de comunicación y de publicidad inteligente por cliente,
-- con historial completo, y «respondió» en los mensajes de campaña.
--
-- DATA IMPACT:
--   Tables affected: 1 tabla NUEVA (crm_consent_events); columnas nuevas en
--     store_users (ai_ads_consent con default constante 'unknown',
--     consent_source nula) y crm_messages (replied_at nula).
--   Expected row changes: 0. No DML. Los clientes sin dato siguen en 'unknown';
--     la decisión 7C (sin dato = aceptado) vive en código
--     (UNKNOWN_CONSENT_COUNTS_AS), no reescribe filas.
--   Destructive operations: ninguna. Sin DROP, UPDATE, DELETE ni TRUNCATE.
--   FK/cascade risk: ninguna FK con CASCADE. crm_consent_events.store_id ->
--     stores RESTRICT; customer_id y actor_user_id -> users SET NULL.
--   Locks: ADD COLUMN con default constante o nula (solo metadatos en PG >= 11)
--     bajo lock_timeout. Sin índices nuevos en tablas existentes.
--   Idempotency: IF NOT EXISTS en tabla, columnas e índices; FKs protegidas con pg_constraint.

SET LOCAL lock_timeout = '5s';

ALTER TABLE "store_users" ADD COLUMN IF NOT EXISTS "ai_ads_consent" "crm_contact_consent_enum" NOT NULL DEFAULT 'unknown';
ALTER TABLE "store_users" ADD COLUMN IF NOT EXISTS "consent_source" VARCHAR(30);
ALTER TABLE "crm_messages" ADD COLUMN IF NOT EXISTS "replied_at" TIMESTAMP(6);

CREATE TABLE IF NOT EXISTS "crm_consent_events" (
  "id" SERIAL NOT NULL,
  "store_id" INTEGER NOT NULL,
  "customer_id" INTEGER,
  "consent" VARCHAR(20) NOT NULL,
  "previous_value" "crm_contact_consent_enum",
  "new_value" "crm_contact_consent_enum" NOT NULL,
  "source" VARCHAR(30) NOT NULL,
  "actor_user_id" INTEGER,
  "note" VARCHAR(200),
  "created_at" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "crm_consent_events_pkey" PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS "crm_consent_events_store_id_customer_id_created_at_idx" ON "crm_consent_events"("store_id", "customer_id", "created_at");
CREATE INDEX IF NOT EXISTS "crm_consent_events_store_id_created_at_idx" ON "crm_consent_events"("store_id", "created_at");

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'crm_consent_events_store_id_fkey') THEN
    ALTER TABLE "crm_consent_events" ADD CONSTRAINT "crm_consent_events_store_id_fkey" FOREIGN KEY ("store_id") REFERENCES "stores"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'crm_consent_events_customer_id_fkey') THEN
    ALTER TABLE "crm_consent_events" ADD CONSTRAINT "crm_consent_events_customer_id_fkey" FOREIGN KEY ("customer_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE NO ACTION;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'crm_consent_events_actor_user_id_fkey') THEN
    ALTER TABLE "crm_consent_events" ADD CONSTRAINT "crm_consent_events_actor_user_id_fkey" FOREIGN KEY ("actor_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE NO ACTION;
  END IF;
END $$;
