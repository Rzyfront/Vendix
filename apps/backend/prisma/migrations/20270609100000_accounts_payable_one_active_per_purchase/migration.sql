-- DATA IMPACT:
-- Tables affected: accounts_payable (solo cambia un INDICE UNICO PARCIAL; no toca filas).
-- Expected row changes: none (sin INSERT, UPDATE ni DELETE).
-- Destructive operations: none sobre datos. Se quita el indice "accounts_payable_po_source_unique"
--   (20260720200100) DESPUES de crear el que lo reemplaza: nunca queda la tabla sin proteccion.
-- FK/cascade risk: none (ninguna FK usa ese indice).
-- Idempotency: CREATE UNIQUE INDEX IF NOT EXISTS / DROP INDEX IF EXISTS.
-- Approval: requiere alerta de migracion en el commit y en el PR (QUI-1421).
--
-- POR QUE
-- El indice anterior permitia una sola cuenta por pagar por compra, contando las castigadas. Si se
-- castiga la cuenta de lo recibido y despues llega mas mercancia, lo nuevo se debe en otra cuenta:
-- el indice la rechazaba y esa deuda se perdia. Ahora la regla es "una sola cuenta NO castigada por
-- compra"; las castigadas pueden ser varias.
--
-- NO PUEDE FALLAR POR DATOS: el indice nuevo es un subconjunto del anterior. Lo que cumplia "una por
-- compra" cumple "una no castigada por compra".
--
-- SI UNA CASTIGADA SE REABRIERA existiendo otra cuenta activa de la misma compra, el UPDATE de su
-- estado falla con 23505 (P2002) y la cuenta sigue castigada: no se duplica la deuda. Hoy nada en la
-- aplicacion reabre una castigada; si se agrega, debe pasar el saldo a la cuenta activa. Sin otra
-- activa, reabrirla si es valido.
--
-- PARA VOLVER ATRAS: el indice anterior solo se puede crear de nuevo mientras ninguna compra tenga
-- dos cuentas (una castigada y otra posterior).
--
-- BLOQUEO: la tabla es pequena (una fila por compra a credito, gasto o liquidacion). El limite de 5 s
-- evita que un reporte largo deje en fila las escrituras; si se cumple, no queda nada a medias.
SET LOCAL lock_timeout = '5s';

CREATE UNIQUE INDEX IF NOT EXISTS "accounts_payable_po_active_source_unique"
    ON "accounts_payable"("source_id")
    WHERE "source_type" = 'purchase_order' AND "source_id" IS NOT NULL AND "status" <> 'written_off';

DROP INDEX IF EXISTS "accounts_payable_po_source_unique";
