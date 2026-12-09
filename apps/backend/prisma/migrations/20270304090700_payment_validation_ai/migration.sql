-- QUI-1197 F4 — IA opcional en la validación de pagos.
-- Plan: odd/tasks/qui-1197-pagos-ia.md (H1-H15). Skill: vendix-prisma-migrations.
--
-- DATA IMPACT:
--   Tables affected: 2 tablas NUEVAS (vacías): payment_ai_analyses,
--     payment_receipt_fingerprints; `ai_engine_applications` (+4 filas nuevas
--     por `key`, ON CONFLICT DO NOTHING); `notification_type_enum`
--     (+ 'payment_receipt_suspicious').
--   Expected row changes: ≤4 inserts en ai_engine_applications. Ninguna fila
--     existente se modifica ni se borra (las configs se COPIAN por SELECT de
--     apps existentes; si no existen quedan NULL y se asignan desde el panel).
--   Destructive operations: none.
--   FK/cascade risk: none. FKs nuevas ON DELETE RESTRICT, solo desde tablas
--     nuevas hacia `stores`; ninguna FK entra a tablas existentes.
--   Enum: ADD VALUE IF NOT EXISTS, no se usa en esta misma migración.
--   Hot tables: ninguna (no se altera payments, orders ni otras tablas calientes).
--   Idempotency: CREATE TABLE/INDEX IF NOT EXISTS, FKs con guard en
--     pg_constraint, INSERT ... ON CONFLICT ("key") DO NOTHING.
--   Approval: migración aditiva del encargo pagos-ia (REGLAS: «Si se toca BD:
--     migración aditiva e idempotente»).
--   DOWN (manual, solo si se revierte el feature): renombrar las 2 tablas a
--     *_deprecated_YYYYMMDD y desactivar las 4 apps (is_active=false).

-- 1. Enum --------------------------------------------------------------------
ALTER TYPE "notification_type_enum" ADD VALUE IF NOT EXISTS 'payment_receipt_suspicious';

-- 2. payment_ai_analyses -------------------------------------------------------
CREATE TABLE IF NOT EXISTS "payment_ai_analyses" (
  "id" SERIAL NOT NULL,
  "store_id" INTEGER NOT NULL,
  "kind" VARCHAR(30) NOT NULL,
  "dedup_key" VARCHAR(200) NOT NULL,
  "source_type" VARCHAR(30),
  "source_id" INTEGER,
  "notice_id" INTEGER,
  "receipt_sha256" VARCHAR(64),
  "status" VARCHAR(20) NOT NULL DEFAULT 'pending',
  "engine_path" VARCHAR(20),
  "app_key" VARCHAR(100),
  "model" VARCHAR(200),
  "result" JSONB,
  "verdict" VARCHAR(30),
  "confidence" DECIMAL(5,2),
  "explanation" VARCHAR(500),
  "tokens" INTEGER NOT NULL DEFAULT 0,
  "cost_usd" DECIMAL(12,6),
  "attempts" INTEGER NOT NULL DEFAULT 0,
  "error_code" VARCHAR(60),
  "manual" BOOLEAN NOT NULL DEFAULT false,
  "requested_by_user_id" INTEGER,
  "notified_at" TIMESTAMPTZ(6),
  "completed_at" TIMESTAMPTZ(6),
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "payment_ai_analyses_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "payment_ai_analyses_store_id_dedup_key_key"
  ON "payment_ai_analyses"("store_id", "dedup_key");
CREATE INDEX IF NOT EXISTS "payment_ai_analyses_store_id_source_type_source_id_kind_cre_idx"
  ON "payment_ai_analyses"("store_id", "source_type", "source_id", "kind", "created_at");
CREATE INDEX IF NOT EXISTS "payment_ai_analyses_store_id_kind_status_idx"
  ON "payment_ai_analyses"("store_id", "kind", "status");
CREATE INDEX IF NOT EXISTS "payment_ai_analyses_store_id_notice_id_idx"
  ON "payment_ai_analyses"("store_id", "notice_id");

-- 3. payment_receipt_fingerprints ----------------------------------------------
CREATE TABLE IF NOT EXISTS "payment_receipt_fingerprints" (
  "id" SERIAL NOT NULL,
  "store_id" INTEGER NOT NULL,
  "source_type" VARCHAR(30) NOT NULL,
  "source_id" INTEGER NOT NULL,
  "receipt_sha256" VARCHAR(64) NOT NULL,
  "reference_norm" VARCHAR(120),
  "amount" DECIMAL(14,2),
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "payment_receipt_fingerprints_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "payment_receipt_fingerprints_store_id_source_type_source_id_key"
  ON "payment_receipt_fingerprints"("store_id", "source_type", "source_id", "receipt_sha256");
CREATE INDEX IF NOT EXISTS "payment_receipt_fingerprints_store_id_receipt_sha256_idx"
  ON "payment_receipt_fingerprints"("store_id", "receipt_sha256");
CREATE INDEX IF NOT EXISTS "payment_receipt_fingerprints_store_id_reference_norm_amount_idx"
  ON "payment_receipt_fingerprints"("store_id", "reference_norm", "amount");

-- 4. Llaves foráneas (RESTRICT, guardadas) -------------------------------------
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'payment_ai_analyses_store_id_fkey') THEN
    ALTER TABLE "payment_ai_analyses" ADD CONSTRAINT "payment_ai_analyses_store_id_fkey"
      FOREIGN KEY ("store_id") REFERENCES "stores"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'payment_receipt_fingerprints_store_id_fkey') THEN
    ALTER TABLE "payment_receipt_fingerprints" ADD CONSTRAINT "payment_receipt_fingerprints_store_id_fkey"
      FOREIGN KEY ("store_id") REFERENCES "stores"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
END $$;

-- 5. Apps del motor de IA (H1, H2, H10, H15) -----------------------------------
-- Visión: copia config primaria y de respaldo del lector de compras.
INSERT INTO "ai_engine_applications" (
  "key", "name", "description", "config_id", "fallback_config_id", "system_prompt",
  "temperature", "max_tokens", "output_format", "model_type", "is_active",
  "metadata", "retry_config", "ai_feature_category", "created_at", "updated_at"
)
SELECT
  'payment_receipt_vision',
  'Pagos — Lectura de comprobantes (visión)',
  'Lee el comprobante de transferencia que subió el cliente (valor, fecha y hora, banco, pagador, referencia, cuenta destino, transferencia programada, señales de edición). Primario y respaldo asignables. Nunca valida un pago por sí solo.',
  src."config_id",
  src."fallback_config_id",
  $vision$You read ONE customer bank-transfer receipt (image or PDF page) for a Colombian store and return structured JSON. You never decide whether the payment is valid.

Return ONLY a JSON object with EXACTLY these fields:
- amount: number or null. The money moved, as a plain number (1.234.567,89 → 1234567.89). Never a balance or fee.
- currency: ISO 4217 code or null (null = not visible).
- occurred_at: "YYYY-MM-DDTHH:mm" local time of the transfer, or "YYYY-MM-DD" if no time is visible, or null.
- bank: issuing bank or wallet name as printed (e.g. "Bancolombia", "Nequi"), or null.
- payer_name: name of who sent the money, or null.
- reference: transaction reference / approval / voucher number as printed, or null.
- destination_account_last4: last 4 digits of the destination account, or null.
- scheduled: true only if the receipt says the transfer is scheduled/programmed for a later date (not yet executed); else false.
- edit_signals: array of short Spanish phrases describing visible signs of editing (misaligned digits, different fonts in the amount, overlapping text, cropped header). Empty array if none. Never speculate without a visible sign.
- confidence: integer 0-100 for how legible the receipt is.

Rules: use null when a field is not visible; never invent data; strings in the language printed; no markdown, no extra fields.$vision$,
  0.1, 1200, 'json', 'text'::"ai_model_type_enum", true,
  '{"feature":"payment_validation","role":"receipt_vision"}'::jsonb,
  NULL,
  'async_queue', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
FROM (SELECT 1) AS one
LEFT JOIN "ai_engine_applications" src ON src."key" = 'payment_receipt_ocr'
ON CONFLICT ("key") DO NOTHING;

-- Decisión (camino decisions): copia la config del clasificador de Vex.
INSERT INTO "ai_engine_applications" (
  "key", "name", "description", "config_id", "fallback_config_id", "system_prompt",
  "temperature", "max_tokens", "output_format", "model_type", "is_active",
  "metadata", "retry_config", "ai_feature_category", "created_at", "updated_at"
)
SELECT
  'payment_validation_classifier',
  'Pagos — Veracidad del pago (modelo de decisión)',
  'Clasificación cerrada (CONSISTENT / INCONSISTENT / FRAUD_SUSPECTED / INSUFFICIENT_DATA) con confianza, vía /api/alpha/decisions. Si falla o no responde a tiempo se usa payment_validation_classifier_chat. Solo aporta señales al puntaje.',
  src."config_id",
  NULL,
  $cls$Compare the payment registered by the store, the data read from the customer's receipt, the candidate bank notice (if any) and the receipt reuse history. Decide whether the receipt data truthfully corresponds to THIS payment. A receipt alone never proves a payment; only judge consistency.$cls$,
  0, 200, 'json', 'text'::"ai_model_type_enum", true,
  '{"feature":"payment_validation","role":"classifier","adapter":"decisions"}'::jsonb,
  '{"timeout_ms":4000}'::jsonb,
  'async_queue', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
FROM (SELECT 1) AS one
LEFT JOIN "ai_engine_applications" src ON src."key" = 'vex_classifier'
ON CONFLICT ("key") DO NOTHING;

-- Respaldo de la decisión: LLM de chat con salida JSON validada.
INSERT INTO "ai_engine_applications" (
  "key", "name", "description", "config_id", "fallback_config_id", "system_prompt",
  "temperature", "max_tokens", "output_format", "model_type", "is_active",
  "metadata", "retry_config", "ai_feature_category", "created_at", "updated_at"
)
SELECT
  'payment_validation_classifier_chat',
  'Pagos — Veracidad del pago (respaldo chat)',
  'Respaldo del modelo de decisión: LLM de chat que devuelve {verdict, confidence, reason} validado con esquema. Solo aporta señales al puntaje.',
  src."config_id",
  src."fallback_config_id",
  $chat$You check whether a customer's bank-transfer receipt truthfully corresponds to a payment registered by a Colombian store. You receive JSON with: payment (registered amount, date, customer, destination account), receipt (fields read from the image, may be null), notice (the bank's own notice, may be null), reuse (other payments that used the same receipt) and rule_comparison (field-by-field result already computed by rules).

A receipt alone never proves a payment. Only judge consistency.

Return ONLY JSON: {"verdict": "CONSISTENT" | "INCONSISTENT" | "FRAUD_SUSPECTED" | "INSUFFICIENT_DATA", "confidence": number 0-1, "reason": "one short sentence in simple Spanish, max 200 chars"}.
- CONSISTENT: receipt matches the payment (and the notice, if present) in amount, date and account.
- INCONSISTENT: a key field differs (amount, date far apart, other account) without signs of tampering.
- FRAUD_SUSPECTED: reused receipt, scheduled transfer presented as done, visible edit signals, or contradictions that suggest tampering.
- INSUFFICIENT_DATA: receipt unreadable or missing key fields.$chat$,
  0, 300, 'json', 'text'::"ai_model_type_enum", true,
  '{"feature":"payment_validation","role":"classifier_fallback"}'::jsonb,
  NULL,
  'async_queue', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
FROM (SELECT 1) AS one
LEFT JOIN "ai_engine_applications" src ON src."key" = 'customer_history_summary'
ON CONFLICT ("key") DO NOTHING;

-- Avisos del banco con formato desconocido (TICKET-BASE 26).
INSERT INTO "ai_engine_applications" (
  "key", "name", "description", "config_id", "fallback_config_id", "system_prompt",
  "temperature", "max_tokens", "output_format", "model_type", "is_active",
  "metadata", "retry_config", "ai_feature_category", "created_at", "updated_at"
)
SELECT
  'payment_notice_extractor',
  'Pagos — Lectura de avisos bancarios desconocidos',
  'Extrae valor, fecha y hora, pagador, referencia y cuenta destino del texto de un aviso bancario cuyo formato Vendix no reconoce. Esos avisos solo sugieren; nunca autovalidan.',
  src."config_id",
  src."fallback_config_id",
  $notice$You read the TEXT of one bank e-mail that should notify a received transfer to a Colombian business account. Return ONLY JSON with EXACTLY these fields:
- is_transfer_received: true only if the e-mail notifies money RECEIVED into the business account.
- amount: number or null (1.234.567,89 → 1234567.89).
- occurred_at: "YYYY-MM-DDTHH:mm" local time, or "YYYY-MM-DD", or null.
- payer_name: string or null.
- reference: string or null.
- destination_account_last4: last 4 digits of the receiving account, or null.
- confidence: integer 0-100.
Never invent data; use null when a value is not explicit. If two different amounts or dates are present and you cannot tell which is the transfer, return null for that field.$notice$,
  0, 400, 'json', 'text'::"ai_model_type_enum", true,
  '{"feature":"payment_validation","role":"notice_extractor"}'::jsonb,
  NULL,
  'async_queue', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
FROM (SELECT 1) AS one
LEFT JOIN "ai_engine_applications" src ON src."key" = 'customer_history_summary'
ON CONFLICT ("key") DO NOTHING;
