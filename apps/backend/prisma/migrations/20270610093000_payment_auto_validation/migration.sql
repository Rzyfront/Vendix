-- QUI-1449 — Validación automática de pagos (en pruebas).
--
-- DATA IMPACT:
--   Tables affected: payment_assistant_settings (+2 columnas opcionales, sin
--     valor); notification_type_enum (+ 'payment_auto_validated').
--   Expected row changes: ninguna. Ninguna tienda queda con la validación
--     automática encendida: la columna `mode` no se toca.
--   Destructive operations: none.
--   FK/cascade risk: none (sin FKs nuevas).
--   Hot tables: ninguna. payment_assistant_settings tiene una fila por tienda.
--   Enum: ADD VALUE IF NOT EXISTS, no se usa en esta misma migración.
--   Idempotency: IF NOT EXISTS en todo.
--   DOWN (manual): ninguno necesario; las columnas vacías no afectan nada.

ALTER TYPE "notification_type_enum" ADD VALUE IF NOT EXISTS 'payment_auto_validated';

-- Desde cuándo valida solo: los pagos registrados antes nunca se tocan.
ALTER TABLE "payment_assistant_settings"
  ADD COLUMN IF NOT EXISTS "auto_enabled_at" TIMESTAMPTZ(6),
  ADD COLUMN IF NOT EXISTS "auto_enabled_by_user_id" INTEGER;
