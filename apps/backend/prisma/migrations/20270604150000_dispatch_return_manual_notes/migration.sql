-- Entregas parciales facturadas: unidades devueltas que lleva una nota crédito
-- hecha a mano desde la factura cuando no es justo la nota de esa devolución.
-- Con esto la deuda de una venta a crédito baja una sola vez por esas unidades.
--
-- DATA IMPACT:
--   Tables affected: dispatch_return_manual_notes (tabla nueva y vacía).
--   Expected row changes: 0. Sin DML: las notas ya existentes no se tocan.
--   Destructive operations: ninguna.
--   FK/cascade risk: ninguno. RESTRICT hacia la devolución; SET NULL hacia la nota
--   (borrar una nota en borrador deja la fila sin efecto).
--   Idempotency: IF NOT EXISTS y FK protegidas con pg_constraint.

SET LOCAL lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS "dispatch_return_manual_notes" (
    "id" SERIAL NOT NULL,
    "return_dispatch_note_id" INTEGER NOT NULL,
    "credit_note_id" INTEGER,
    "items" JSONB NOT NULL,
    "amount" DECIMAL(12,2) NOT NULL,
    "debt_applied_amount" DECIMAL(12,2),
    "created_at" TIMESTAMP(6) DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(6) DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "dispatch_return_manual_notes_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "dispatch_return_manual_notes_credit_note_id_return_dispatch_key" ON "dispatch_return_manual_notes"("credit_note_id", "return_dispatch_note_id");
CREATE INDEX IF NOT EXISTS "dispatch_return_manual_notes_return_dispatch_note_id_idx" ON "dispatch_return_manual_notes"("return_dispatch_note_id");

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'dispatch_return_manual_notes_return_dispatch_note_id_fkey') THEN
    ALTER TABLE "dispatch_return_manual_notes" ADD CONSTRAINT "dispatch_return_manual_notes_return_dispatch_note_id_fkey"
      FOREIGN KEY ("return_dispatch_note_id") REFERENCES "dispatch_notes"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'dispatch_return_manual_notes_credit_note_id_fkey') THEN
    ALTER TABLE "dispatch_return_manual_notes" ADD CONSTRAINT "dispatch_return_manual_notes_credit_note_id_fkey"
      FOREIGN KEY ("credit_note_id") REFERENCES "invoices"("id") ON DELETE SET NULL ON UPDATE NO ACTION;
  END IF;
END $$;
