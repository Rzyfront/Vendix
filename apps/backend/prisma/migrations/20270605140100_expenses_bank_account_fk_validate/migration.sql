-- QUI-1423: valida la FK creada en 20270605140000_expenses_payment_source. Va aparte
-- para no bloquear las escrituras de `expenses` mientras recorre la tabla.
--
-- DATA IMPACT:
--   Tables affected: expenses (solo lectura).
--   Expected row changes: 0. La columna es nueva y está en NULL.
--   Destructive operations: ninguna.
--   Idempotency: validar una FK ya validada no hace nada.

ALTER TABLE "expenses" VALIDATE CONSTRAINT "expenses_bank_account_id_fkey";
