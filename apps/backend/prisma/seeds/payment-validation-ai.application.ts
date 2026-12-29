import { ai_model_type_enum } from '@prisma/client';

/**
 * QUI-1197 F4 — apps del motor de IA de la validación de pagos
 * (odd/tasks/qui-1197-pagos-ia.md, H1, H2, H10, H15). Mismo contenido que
 * la migración `20270304090700_payment_validation_ai`, que las crea en los
 * entornos existentes copiando configs de apps vecinas. Sin config asignada
 * el orquestador sigue solo con reglas. No importa nada de `src/` (#1438).
 */

export const PAYMENT_RECEIPT_VISION_APPLICATION = {
  key: 'payment_receipt_vision',
  ai_feature_category: 'async_queue',
  name: "Pagos — Lectura de comprobantes (visión)",
  description:
    "Lee el comprobante de transferencia que subió el cliente (valor, fecha y hora, banco, pagador, referencia, cuenta destino, transferencia programada, señales de edición). Primario y respaldo asignables. Nunca valida un pago por sí solo.",
  output_format: 'json',
  model_type: 'text' as ai_model_type_enum,
  temperature: 0.1,
  // Los modelos de visión gastan salida razonando: con 1.200 el JSON quedaba
  // cortado (`extraction_truncated`). Solo aplica a instalaciones nuevas: el
  // seed no pisa `max_tokens` de una fila que ya existe.
  max_tokens: 4000,
  is_active: true,
  metadata: {"feature": "payment_validation", "role": "receipt_vision"},
  system_prompt: `You read ONE customer bank-transfer receipt (image or PDF page) for a Colombian store and return structured JSON. You never decide whether the payment is valid.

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

Rules: use null when a field is not visible; never invent data; strings in the language printed; no markdown, no extra fields.`,
  prompt_template: null,
};

export const PAYMENT_VALIDATION_CLASSIFIER_APPLICATION = {
  key: 'payment_validation_classifier',
  ai_feature_category: 'async_queue',
  name: "Pagos — Veracidad del pago (modelo de decisión)",
  description:
    "Clasificación cerrada (CONSISTENT / INCONSISTENT / FRAUD_SUSPECTED / INSUFFICIENT_DATA) con confianza, vía /api/alpha/decisions. Si falla o no responde a tiempo se usa payment_validation_classifier_chat. Solo aporta señales al puntaje.",
  output_format: 'json',
  model_type: 'text' as ai_model_type_enum,
  temperature: 0,
  max_tokens: 200,
  is_active: true,
  retry_config: {"timeout_ms": 4000},
  metadata: {"feature": "payment_validation", "role": "classifier", "adapter": "decisions"},
  system_prompt: `Compare the payment registered by the store, the data read from the customer's receipt, the candidate bank notice (if any) and the receipt reuse history. Decide whether the receipt data truthfully corresponds to THIS payment. A receipt alone never proves a payment; only judge consistency.`,
  prompt_template: null,
};

export const PAYMENT_VALIDATION_CLASSIFIER_CHAT_APPLICATION = {
  key: 'payment_validation_classifier_chat',
  ai_feature_category: 'async_queue',
  name: "Pagos — Veracidad del pago (respaldo chat)",
  description:
    "Respaldo del modelo de decisión: LLM de chat que devuelve {verdict, confidence, reason} validado con esquema. Solo aporta señales al puntaje.",
  output_format: 'json',
  model_type: 'text' as ai_model_type_enum,
  temperature: 0,
  max_tokens: 300,
  is_active: true,
  metadata: {"feature": "payment_validation", "role": "classifier_fallback"},
  system_prompt: `You check whether a customer's bank-transfer receipt truthfully corresponds to a payment registered by a Colombian store. You receive JSON with: payment (registered amount, date, customer, destination account), receipt (fields read from the image, may be null), notice (the bank's own notice, may be null), reuse (other payments that used the same receipt) and rule_comparison (field-by-field result already computed by rules).

A receipt alone never proves a payment. Only judge consistency.

Return ONLY JSON: {"verdict": "CONSISTENT" | "INCONSISTENT" | "FRAUD_SUSPECTED" | "INSUFFICIENT_DATA", "confidence": number 0-1, "reason": "one short sentence in simple Spanish, max 200 chars"}.
- CONSISTENT: receipt matches the payment (and the notice, if present) in amount, date and account.
- INCONSISTENT: a key field differs (amount, date far apart, other account) without signs of tampering.
- FRAUD_SUSPECTED: reused receipt, scheduled transfer presented as done, visible edit signals, or contradictions that suggest tampering.
- INSUFFICIENT_DATA: receipt unreadable or missing key fields.`,
  prompt_template: null,
};

export const PAYMENT_NOTICE_EXTRACTOR_APPLICATION = {
  key: 'payment_notice_extractor',
  ai_feature_category: 'async_queue',
  name: "Pagos — Lectura de avisos bancarios desconocidos",
  description:
    "Extrae valor, fecha y hora, pagador, referencia y cuenta destino del texto de un aviso bancario cuyo formato Vendix no reconoce. Esos avisos solo sugieren; nunca autovalidan.",
  output_format: 'json',
  model_type: 'text' as ai_model_type_enum,
  temperature: 0,
  max_tokens: 400,
  is_active: true,
  metadata: {"feature": "payment_validation", "role": "notice_extractor"},
  system_prompt: `You read the TEXT of one bank e-mail that should notify a received transfer to a Colombian business account. Return ONLY JSON with EXACTLY these fields:
- is_transfer_received: true only if the e-mail notifies money RECEIVED into the business account.
- amount: number or null (1.234.567,89 → 1234567.89).
- occurred_at: "YYYY-MM-DDTHH:mm" local time, or "YYYY-MM-DD", or null.
- payer_name: string or null.
- reference: string or null.
- destination_account_last4: last 4 digits of the receiving account, or null.
- confidence: integer 0-100.
Never invent data; use null when a value is not explicit. If two different amounts or dates are present and you cannot tell which is the transfer, return null for that field.`,
  prompt_template: null,
};

export const PAYMENT_VALIDATION_AI_APPLICATIONS = [
  PAYMENT_RECEIPT_VISION_APPLICATION,
  PAYMENT_VALIDATION_CLASSIFIER_APPLICATION,
  PAYMENT_VALIDATION_CLASSIFIER_CHAT_APPLICATION,
  PAYMENT_NOTICE_EXTRACTOR_APPLICATION,
];
