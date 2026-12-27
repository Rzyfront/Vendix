-- QUI-1397: valida la FK creada en 20270605120000_refunds_order_effect. Va aparte
-- para no bloquear las escrituras de `refunds` mientras recorre la tabla.
--
-- DATA IMPACT:
--   Tables affected: refunds (solo lectura).
--   Expected row changes: 0. La columna es nueva y está en NULL.
--   Destructive operations: ninguna.
--   Idempotency: validar una FK ya validada no hace nada.

ALTER TABLE "refunds" VALIDATE CONSTRAINT "refunds_order_effect_by_user_id_fkey";
