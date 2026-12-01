-- QUI-576 — Retención sufrida saldada por cada pago y reversada por cada reembolso.
--
-- Un cobro POS de contado a un cliente agente retenedor cobra el NETO
-- (`payments.amount`) y la retención que el cliente practicó salda el resto de
-- la orden. Hasta ahora esa retención sólo vivía en
-- `payments.gateway_response.metadata.withholding_amount`; esta columna la
-- vuelve un dato tipado para que "monto saldado = amount + withheld_amount" se
-- pueda leer sin parsear JSON (validación de cobro, saldo pendiente, analítica).
--
-- DATA IMPACT:
--   - payments: columna nueva `withheld_amount DECIMAL(12,2) NOT NULL DEFAULT 0`.
--     Todas las filas existentes quedan en 0 (= comportamiento actual).
--   - Backfill aditivo: SOLO las filas cuyo
--     `gateway_response->'metadata'->>'withholding_amount'` es un número > 0
--     reciben ese valor en `withheld_amount`. Esperado: únicamente los cobros
--     POS de contado con retención sufrida creados por QUI-576 (pocas filas o
--     ninguna en prod). No se toca `amount`, `gateway_response` ni otra
--     columna; no se borra nada. Valores no numéricos o fuera de rango se
--     ignoran (quedan en 0).
--   - refunds: columna nueva `withholding_reversed DECIMAL(12,2) NOT NULL
--     DEFAULT 0` (retención sufrida que el reembolso reversó; el dinero que
--     salió es `amount - withholding_reversed`). Sin backfill: todas las filas
--     existentes quedan en 0 y el cálculo de devoluciones cae a la fórmula
--     proporcional para ellas. No se toca ninguna otra columna.
--   - Sin FKs nuevas ni entrantes. Sin CASCADE / TRUNCATE / DROP.
-- Idempotente: ADD COLUMN IF NOT EXISTS y el UPDATE sólo toca filas en 0.

ALTER TABLE "payments"
  ADD COLUMN IF NOT EXISTS "withheld_amount" DECIMAL(12, 2) NOT NULL DEFAULT 0;

UPDATE "payments"
SET "withheld_amount" = ROUND(
  CASE
    WHEN ("gateway_response"->'metadata'->>'withholding_amount') ~ '^[0-9]{1,10}(\.[0-9]+)?$'
    THEN ("gateway_response"->'metadata'->>'withholding_amount')::numeric
  END, 2)
WHERE "withheld_amount" = 0
  AND jsonb_typeof("gateway_response"::jsonb -> 'metadata' -> 'withholding_amount') IN ('number', 'string')
  -- El CASE garantiza que el cast a numeric sólo corre si el regex pasa:
  -- Postgres no asegura el orden de evaluación de los AND del WHERE.
  AND CASE
        WHEN ("gateway_response"->'metadata'->>'withholding_amount') ~ '^[0-9]{1,10}(\.[0-9]+)?$'
        THEN ("gateway_response"->'metadata'->>'withholding_amount')::numeric
      END > 0;

ALTER TABLE "refunds"
  ADD COLUMN IF NOT EXISTS "withholding_reversed" DECIMAL(12, 2) NOT NULL DEFAULT 0;
