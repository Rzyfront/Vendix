-- QUI-1516 · La lectura de los mensajes de la Bandeja también reconoce reservas.
--
-- DATA IMPACT:
-- Tables affected: ai_engine_applications (solo system_prompt, description no cambia)
-- Expected row changes: 0 o 1 UPDATE (key = 'crm_chat_order_draft')
-- Change: AGREGA un bloque al final de la instrucción; no reemplaza ni borra
--   nada, así que se conserva lo que se haya editado desde el panel.
-- Destructive operations: none
-- FK/cascade risk: none (columna de texto de una tabla de configuración)
-- Idempotency: la guarda por '## Reservations and dates' deja la fila igual al repetirla
-- Approval: se alerta en el PR de QUI-1516; requiere snapshot de prod antes del deploy
--
-- Verificación (solo lectura): debe devolver 1 antes y 0 después.
--   SELECT count(*) FROM ai_engine_applications
--   WHERE "key" = 'crm_chat_order_draft'
--     AND position('## Reservations and dates' IN system_prompt) = 0;
--
-- Reversión (no se ejecuta):
--   UPDATE ai_engine_applications
--   SET system_prompt = left(system_prompt, position(E'\n\n## Reservations and dates' IN system_prompt) - 1)
--   WHERE "key" = 'crm_chat_order_draft'
--     AND position(E'\n\n## Reservations and dates' IN system_prompt) > 0;

UPDATE "ai_engine_applications"
SET "system_prompt" = "system_prompt" || $prompt$

## Reservations and dates
The input also brings "today" and, in each message, "sent_on": days of the store. Add one more key to the same JSON: "reservation":{"service","date","time","people","place","note","phrase"}, or "reservation":null when nothing is reserved.
- reservation: the customer asks to reserve a table, room, appointment, class or service. What is reserved is not a line; food or products they also ask for stay in lines. A time to send or collect an order is not a reservation: it goes in order_note. The latest message wins here too.
- phrase: the literal fragment that asks for it, copied exactly from one message.
- service: what they reserve as they named it ("mesa", "corte de cabello"), without date, time or people.
- date: YYYY-MM-DD. Count "hoy", "mañana" or "el viernes" from the sent_on of the message that says it; a weekday is the next one on or after that day. Not stated = null.
- time: HH:mm in 24 hours ("8:00 p. m." = "20:00"). Without a. m. or p. m. use the usual one for what is reserved (a dinner table at 8 = "20:00"). Not stated = null.
- people: a number, adding adults and children. Not stated = null.
- place: the table, room or zone if they name one ("mesa 5", "la terraza"), or null.
- note: a remark about the reservation ("es un cumpleaños"), or null.
- customer.phone is also a number they give to be called ("llámame al ...").$prompt$,
    "updated_at" = CURRENT_TIMESTAMP
WHERE "key" = 'crm_chat_order_draft'
  AND "system_prompt" IS NOT NULL
  AND position('## Reservations and dates' IN "system_prompt") = 0;
