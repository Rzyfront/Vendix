-- QUI-1383: qué se decidió con lo que volvió de una entrega parcial cuya orden
-- ya estaba facturada (nota crédito u orden de devolución). Una fila por
-- devolución; sin fila, la decisión sigue pendiente.
--
-- DATA IMPACT:
--   Tables affected: dispatch_return_resolutions (tabla nueva y vacía).
--   Expected row changes: 0. Sin DML.
--   Destructive operations: ninguna.
--   FK/cascade risk: ninguno. RESTRICT hacia la devolución; SET NULL hacia la
--   nota y el usuario (borrar una nota en borrador devuelve la decisión a pendiente).
--   Idempotency: IF NOT EXISTS y FK protegidas con pg_constraint.

SET LOCAL lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS "dispatch_return_resolutions" (
    "id" SERIAL NOT NULL,
    "return_dispatch_note_id" INTEGER NOT NULL,
    "decision" VARCHAR(20) NOT NULL,
    "credit_note_id" INTEGER,
    "debt_applied_amount" DECIMAL(12,2),
    "decided_by_user_id" INTEGER,
    "created_at" TIMESTAMP(6) DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(6) DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "dispatch_return_resolutions_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "dispatch_return_resolutions_return_dispatch_note_id_key" ON "dispatch_return_resolutions"("return_dispatch_note_id");
CREATE UNIQUE INDEX IF NOT EXISTS "dispatch_return_resolutions_credit_note_id_key" ON "dispatch_return_resolutions"("credit_note_id");

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'dispatch_return_resolutions_return_dispatch_note_id_fkey') THEN
    ALTER TABLE "dispatch_return_resolutions" ADD CONSTRAINT "dispatch_return_resolutions_return_dispatch_note_id_fkey"
      FOREIGN KEY ("return_dispatch_note_id") REFERENCES "dispatch_notes"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'dispatch_return_resolutions_credit_note_id_fkey') THEN
    ALTER TABLE "dispatch_return_resolutions" ADD CONSTRAINT "dispatch_return_resolutions_credit_note_id_fkey"
      FOREIGN KEY ("credit_note_id") REFERENCES "invoices"("id") ON DELETE SET NULL ON UPDATE NO ACTION;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'dispatch_return_resolutions_decided_by_user_id_fkey') THEN
    ALTER TABLE "dispatch_return_resolutions" ADD CONSTRAINT "dispatch_return_resolutions_decided_by_user_id_fkey"
      FOREIGN KEY ("decided_by_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE NO ACTION;
  END IF;
END $$;
