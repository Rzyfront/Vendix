-- QUI-1426: la numeración de pruebas de un set de la DIAN queda marcada como tal y
-- la base impide activarla, así ningún documento real puede tomarla.
--
-- DATA IMPACT:
--   Tables affected: invoice_resolutions (columna nueva con valor constante).
--   Expected row changes: 0. Sin DML; toda numeración existente queda como no de pruebas.
--   Destructive operations: ninguna.
--   FK/cascade risk: ninguno.
--   Idempotency: IF NOT EXISTS y CHECK protegido con pg_constraint. El CHECK va NOT VALID
--   (no recorre la tabla): las filas previas ya lo cumplen por el valor por defecto.

SET LOCAL lock_timeout = '5s';

ALTER TABLE "invoice_resolutions"
  ADD COLUMN IF NOT EXISTS "is_test_numbering" BOOLEAN NOT NULL DEFAULT false;

DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'invoice_resolutions_test_numbering_inactive_chk'
      AND conrelid = '"invoice_resolutions"'::regclass
  ) THEN
    ALTER TABLE "invoice_resolutions"
      ADD CONSTRAINT "invoice_resolutions_test_numbering_inactive_chk"
      CHECK (NOT ("is_test_numbering" AND "is_active")) NOT VALID;
  END IF;
END $$;
