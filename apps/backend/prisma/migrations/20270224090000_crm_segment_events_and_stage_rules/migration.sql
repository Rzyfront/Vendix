-- CRM · QUI-1135: segmentar clientes desde el pipeline y al terminar tareas.
--   1. Historial de entradas/salidas de segmento (quién, desde dónde, cuándo).
--   2. Regla opcional por etapa: al entrar, agregar a un segmento y/o quitar
--      de otro. Apagada por defecto (columnas en NULL).
--
-- DATA IMPACT:
--   Tables affected: 1 tabla NUEVA (crm_segment_member_events) y 2 columnas
--   NUEVAS nullable en crm_pipeline_stages.
--   Expected row changes: 0. No DML.
--   Destructive operations: ninguna. Sin DROP, UPDATE, DELETE ni TRUNCATE.
--   FK/cascade risk: sin CASCADE. store_id -> stores y customer_id -> users
--   son RESTRICT; segment_id, created_by_user_id y las dos columnas de etapa
--   son SET NULL (borrar un segmento apaga la regla y conserva el historial
--   con el nombre guardado en segment_name).
--   Idempotency: CREATE TABLE/INDEX IF NOT EXISTS, ADD COLUMN IF NOT EXISTS y
--   FKs protegidas con pg_constraint.

CREATE TABLE IF NOT EXISTS "crm_segment_member_events" (
    "id" SERIAL NOT NULL,
    "store_id" INTEGER NOT NULL,
    "segment_id" INTEGER,
    "segment_name" VARCHAR(120) NOT NULL,
    "customer_id" INTEGER NOT NULL,
    "action" VARCHAR(10) NOT NULL,
    "source" VARCHAR(20) NOT NULL,
    "source_label" VARCHAR(200),
    "opportunity_id" INTEGER,
    "task_id" INTEGER,
    "stage_id" INTEGER,
    "created_by_user_id" INTEGER,
    "created_at" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "crm_segment_member_events_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "crm_segment_member_events_store_id_customer_id_created_at_idx"
    ON "crm_segment_member_events"("store_id", "customer_id", "created_at");

ALTER TABLE "crm_pipeline_stages" ADD COLUMN IF NOT EXISTS "on_enter_add_segment_id" INTEGER;
ALTER TABLE "crm_pipeline_stages" ADD COLUMN IF NOT EXISTS "on_enter_remove_segment_id" INTEGER;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'crm_segment_member_events_store_id_fkey') THEN
    ALTER TABLE "crm_segment_member_events" ADD CONSTRAINT "crm_segment_member_events_store_id_fkey"
      FOREIGN KEY ("store_id") REFERENCES "stores"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'crm_segment_member_events_segment_id_fkey') THEN
    ALTER TABLE "crm_segment_member_events" ADD CONSTRAINT "crm_segment_member_events_segment_id_fkey"
      FOREIGN KEY ("segment_id") REFERENCES "crm_segments"("id") ON DELETE SET NULL ON UPDATE NO ACTION;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'crm_segment_member_events_customer_id_fkey') THEN
    ALTER TABLE "crm_segment_member_events" ADD CONSTRAINT "crm_segment_member_events_customer_id_fkey"
      FOREIGN KEY ("customer_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'crm_segment_member_events_created_by_user_id_fkey') THEN
    ALTER TABLE "crm_segment_member_events" ADD CONSTRAINT "crm_segment_member_events_created_by_user_id_fkey"
      FOREIGN KEY ("created_by_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE NO ACTION;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'crm_pipeline_stages_on_enter_add_segment_id_fkey') THEN
    ALTER TABLE "crm_pipeline_stages" ADD CONSTRAINT "crm_pipeline_stages_on_enter_add_segment_id_fkey"
      FOREIGN KEY ("on_enter_add_segment_id") REFERENCES "crm_segments"("id") ON DELETE SET NULL ON UPDATE NO ACTION;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'crm_pipeline_stages_on_enter_remove_segment_id_fkey') THEN
    ALTER TABLE "crm_pipeline_stages" ADD CONSTRAINT "crm_pipeline_stages_on_enter_remove_segment_id_fkey"
      FOREIGN KEY ("on_enter_remove_segment_id") REFERENCES "crm_segments"("id") ON DELETE SET NULL ON UPDATE NO ACTION;
  END IF;
END $$;
