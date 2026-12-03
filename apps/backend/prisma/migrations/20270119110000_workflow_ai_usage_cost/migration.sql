-- Cuotas de IA · T5 (S7, R21, R27): costo real por llamada de IA de los flujos.
--
-- Por qué: el reporte de costos de Súper Admin (AI Engine) muestra el costo
-- por flujo. Los pasos de IA de un flujo ya quedan en `ai_engine_logs` con su
-- costo, pero ese log no sabe a qué flujo pertenecen; `workflow_ai_usage` sí.
-- Esta columna guarda el costo interno (USD) junto a los tokens del mismo
-- paso. Nunca se muestra a la tienda.
--
-- DATA IMPACT: ninguno. Columna nueva con DEFAULT 0; las filas existentes
-- quedan en 0 (costo desconocido). No se actualizan ni borran filas.
-- Idempotente: ADD COLUMN IF NOT EXISTS.

ALTER TABLE "workflow_ai_usage"
  ADD COLUMN IF NOT EXISTS "cost_usd" DECIMAL(12, 8) NOT NULL DEFAULT 0;
