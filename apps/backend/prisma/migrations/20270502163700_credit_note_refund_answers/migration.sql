-- QUI-1370: al crear una nota crédito a mano, la persona dice cuáles de los
-- reembolsos ya hechos incluye. Una fila por reembolso mostrado.
--
-- DATA IMPACT:
--   Tables affected: credit_note_refund_answers (tabla nueva y vacía).
--   Expected row changes: 0. Sin DML: las notas anteriores quedan sin respuesta y
--   la contabilidad las trata igual que hoy.
--   Destructive operations: ninguna.
--   FK/cascade risk: ninguno. Las dos FK son ON DELETE RESTRICT.
--   Idempotency: IF NOT EXISTS y FK protegidas con pg_constraint.

SET LOCAL lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS "credit_note_refund_answers" (
    "id" SERIAL NOT NULL,
    "credit_note_id" INTEGER NOT NULL,
    "refund_id" INTEGER NOT NULL,
    "is_included" BOOLEAN NOT NULL,
    "created_at" TIMESTAMP(6) DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "credit_note_refund_answers_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "credit_note_refund_answers_credit_note_id_refund_id_key" ON "credit_note_refund_answers"("credit_note_id", "refund_id");
CREATE INDEX IF NOT EXISTS "credit_note_refund_answers_refund_id_idx" ON "credit_note_refund_answers"("refund_id");

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'credit_note_refund_answers_credit_note_id_fkey') THEN
    ALTER TABLE "credit_note_refund_answers" ADD CONSTRAINT "credit_note_refund_answers_credit_note_id_fkey"
      FOREIGN KEY ("credit_note_id") REFERENCES "invoices"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'credit_note_refund_answers_refund_id_fkey') THEN
    ALTER TABLE "credit_note_refund_answers" ADD CONSTRAINT "credit_note_refund_answers_refund_id_fkey"
      FOREIGN KEY ("refund_id") REFERENCES "refunds"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
END $$;
