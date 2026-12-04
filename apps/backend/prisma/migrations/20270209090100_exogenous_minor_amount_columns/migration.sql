-- Migration (EXO-T0 fix): columnas que cuentan para el tope de cuantías menores
--
-- El tope sobre el total del tercero suma solo lo pagado o abonado. La plantilla
-- declara qué columnas son pagos o abonos con la clave aditiva
-- "counts_for_minor_amount": true dentro de cada columna de "columns" (JSONB).
-- IVA, retenciones y devoluciones no se marcan y no cuentan para el tope.
--
-- DATA IMPACT:
--   Tablas:        exogenous_format_templates (solo la columna JSONB "columns").
--   Filas:         4 plantillas oficiales del año gravable 2026, versión 1
--                  (is_system = true): 1001, 1007, 1008 y 1009. Ninguna otra.
--   Cambio:        se agrega la clave "counts_for_minor_amount": true a
--                  1001 pago_deducible y pago_no_deducible; 1007 ingresos;
--                  1008 saldo; 1009 saldo. Códigos, nombres y orden de las
--                  columnas no cambian. No toca configuraciones de empresas,
--                  reglas ni reportes generados.
--   Sentencias:    UPDATE con WHERE por año, formato, versión e is_system.
--                  Sin DELETE, sin DROP, sin TRUNCATE.
--   Idempotente:   SÍ. Solo actualiza si alguna columna objetivo aún no tiene
--                  la clave; una segunda corrida no cambia filas.
--   Reversible:    SÍ. La clave es aditiva; quitarla devuelve el
--                  comportamiento de sumar todas las columnas.
--   FK/cascade:    ninguna.
--   Approval:      encargo de Rafael del 2026-12-04 (PR #1647): declarar en la
--                  plantilla, con un campo aditivo, qué columnas son pagos.

WITH targets ("format_code", "codes") AS (
  VALUES
    ('1001', ARRAY['pago_deducible', 'pago_no_deducible']),
    ('1007', ARRAY['ingresos']),
    ('1008', ARRAY['saldo']),
    ('1009', ARRAY['saldo'])
)
UPDATE "exogenous_format_templates" AS t
SET "columns" = (
  SELECT jsonb_agg(
    CASE
      WHEN e.col->>'code' = ANY (targets."codes")
        THEN e.col || '{"counts_for_minor_amount": true}'::jsonb
      ELSE e.col
    END
    ORDER BY e.ord
  )
  FROM jsonb_array_elements(t."columns") WITH ORDINALITY AS e(col, ord)
)
FROM targets
WHERE t."format_code" = targets."format_code"
  AND t."fiscal_year" = 2026
  AND t."version" = 1
  AND t."is_system" = true
  AND jsonb_typeof(t."columns") = 'array'
  AND EXISTS (
    SELECT 1
    FROM jsonb_array_elements(t."columns") AS c(col)
    WHERE c.col->>'code' = ANY (targets."codes")
      AND (c.col->'counts_for_minor_amount') IS DISTINCT FROM 'true'::jsonb
  );
