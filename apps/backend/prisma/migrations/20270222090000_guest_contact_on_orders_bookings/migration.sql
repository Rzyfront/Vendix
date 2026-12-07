-- ============================================================================
-- Contacto escrito en la compra/reserva sin sesión (orders y bookings)
-- ============================================================================
-- DATA IMPACT:
-- Tables affected: orders, bookings (solo esquema: 3 columnas nullable cada una).
-- Expected row changes: +0 (las filas existentes quedan con NULL).
-- Destructive operations: none
-- FK/cascade risk: none
-- Idempotency: ADD COLUMN IF NOT EXISTS.
-- Skill: vendix-prisma-migrations.
--
-- Una compra o reserva sin sesión ya no reescribe la ficha de un cliente
-- existente: el nombre, teléfono y correo que escribió la persona se guardan
-- en la orden y en la cita para que la tienda los vea en la agenda.

ALTER TABLE "orders" ADD COLUMN IF NOT EXISTS "contact_name" VARCHAR(200);
ALTER TABLE "orders" ADD COLUMN IF NOT EXISTS "contact_phone" VARCHAR(40);
ALTER TABLE "orders" ADD COLUMN IF NOT EXISTS "contact_email" VARCHAR(255);

ALTER TABLE "bookings" ADD COLUMN IF NOT EXISTS "contact_name" VARCHAR(200);
ALTER TABLE "bookings" ADD COLUMN IF NOT EXISTS "contact_phone" VARCHAR(40);
ALTER TABLE "bookings" ADD COLUMN IF NOT EXISTS "contact_email" VARCHAR(255);
