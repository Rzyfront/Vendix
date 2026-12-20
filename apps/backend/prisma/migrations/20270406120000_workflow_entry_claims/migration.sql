-- QUI-1258: regla «no repetir en X horas» de los flujos. Una fila por flujo y
-- cliente o registro con la última vez que entró. El índice único y la
-- actualización condicionada del motor garantizan que dos eventos simultáneos
-- del mismo cliente o registro inicien una sola solicitud.
--
-- DATA IMPACT:
--   Tables affected: 1 tabla NUEVA (workflow_entry_claims, 0 filas; la llena el
--     motor al iniciar solicitudes de flujos con la regla encendida).
--   Expected row changes: 0. No DML. Sin backfill: los flujos guardados antes
--     no tienen la regla y siguen iniciando igual.
--   Destructive operations: ninguna. Sin DROP, UPDATE, DELETE ni TRUNCATE.
--   FK/cascade risk: ninguna FK con CASCADE. store_id -> stores RESTRICT;
--     definition_id -> workflow_definitions RESTRICT.
--   Locks: las FKs se crean sobre una tabla nueva y vacía, bajo lock_timeout.
--   Idempotency: IF NOT EXISTS en tabla e índices; FKs protegidas con pg_constraint.

SET LOCAL lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS "workflow_entry_claims" (
  "id" SERIAL NOT NULL,
  "store_id" INTEGER NOT NULL,
  "definition_id" INTEGER NOT NULL,
  "entity" VARCHAR(40) NOT NULL,
  "entity_key" VARCHAR(80) NOT NULL,
  "entered_at" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "workflow_entry_claims_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "workflow_entry_claims_store_id_definition_id_entity_entity_key" ON "workflow_entry_claims"("store_id", "definition_id", "entity", "entity_key");

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'workflow_entry_claims_store_id_fkey') THEN
    ALTER TABLE "workflow_entry_claims" ADD CONSTRAINT "workflow_entry_claims_store_id_fkey" FOREIGN KEY ("store_id") REFERENCES "stores"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'workflow_entry_claims_definition_id_fkey') THEN
    ALTER TABLE "workflow_entry_claims" ADD CONSTRAINT "workflow_entry_claims_definition_id_fkey" FOREIGN KEY ("definition_id") REFERENCES "workflow_definitions"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
END $$;
