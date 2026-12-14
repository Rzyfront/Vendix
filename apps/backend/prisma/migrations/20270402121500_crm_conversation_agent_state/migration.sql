-- QUI-1215: estado de la IA de los flujos por chat de WhatsApp (activa,
-- pausada, pasó a humano, silencio y tope de respuestas) y prioridad de los
-- flujos cuando dos coinciden con el mismo mensaje (P4 A).
--
-- DATA IMPACT:
--   Tables affected: 1 tabla NUEVA (crm_conversation_agent_state, 0 filas, se
--     llena sola cuando la IA o una persona cambian el estado de un chat);
--     columna nueva nula workflow_definitions.trigger_priority.
--   Expected row changes: 0. No DML. Sin backfill.
--   Destructive operations: ninguna. Sin DROP, UPDATE, DELETE ni TRUNCATE.
--   FK/cascade risk: ninguna FK con CASCADE. store_id -> stores RESTRICT;
--     conversation_id -> crm_conversations RESTRICT.
--   Locks: ADD COLUMN nula (solo metadatos) bajo lock_timeout. Índices solo
--     sobre la tabla nueva y vacía.
--   Idempotency: IF NOT EXISTS en tabla, columna e índices; FKs protegidas con pg_constraint.

SET LOCAL lock_timeout = '5s';

ALTER TABLE "workflow_definitions" ADD COLUMN IF NOT EXISTS "trigger_priority" INTEGER;

CREATE TABLE IF NOT EXISTS "crm_conversation_agent_state" (
  "id" SERIAL NOT NULL,
  "store_id" INTEGER NOT NULL,
  "conversation_id" INTEGER NOT NULL,
  "status" VARCHAR(20) NOT NULL DEFAULT 'active',
  "pause_reason" VARCHAR(30),
  "paused_by_user_id" INTEGER,
  "paused_at" TIMESTAMP(6),
  "silenced_until" TIMESTAMP(6),
  "human_replied_at" TIMESTAMP(6),
  "resumed_at" TIMESTAMP(6),
  "replies_count" INTEGER NOT NULL DEFAULT 0,
  "replies_cap" INTEGER,
  "definition_id" INTEGER,
  "last_instance_id" INTEGER,
  "handoff_summary" TEXT,
  "handoff_to_user_id" INTEGER,
  "handed_off_at" TIMESTAMP(6),
  "row_version" INTEGER NOT NULL DEFAULT 0,
  "created_at" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "crm_conversation_agent_state_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "crm_conversation_agent_state_conversation_id_key" ON "crm_conversation_agent_state"("conversation_id");
CREATE INDEX IF NOT EXISTS "crm_conversation_agent_state_store_id_status_idx" ON "crm_conversation_agent_state"("store_id", "status");

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'crm_conversation_agent_state_store_id_fkey') THEN
    ALTER TABLE "crm_conversation_agent_state" ADD CONSTRAINT "crm_conversation_agent_state_store_id_fkey" FOREIGN KEY ("store_id") REFERENCES "stores"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'crm_conversation_agent_state_conversation_id_fkey') THEN
    ALTER TABLE "crm_conversation_agent_state" ADD CONSTRAINT "crm_conversation_agent_state_conversation_id_fkey" FOREIGN KEY ("conversation_id") REFERENCES "crm_conversations"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
END $$;
