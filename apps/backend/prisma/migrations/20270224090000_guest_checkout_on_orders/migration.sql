-- ============================================================================
-- Compra sin sesión: marca de invitado y documento escrito (orders)
-- ============================================================================
-- DATA IMPACT:
-- Tables affected: orders (solo esquema: 1 boolean NOT NULL DEFAULT false y
--   2 columnas nullable).
-- Expected row changes: +0 (las filas existentes quedan con false / NULL; el
--   DEFAULT constante no reescribe la tabla en PostgreSQL 11+).
-- Destructive operations: none
-- FK/cascade risk: none
-- Idempotency: ADD COLUMN IF NOT EXISTS.
-- Skill: vendix-prisma-migrations.
--
-- Sigue a 20270222090000_guest_contact_on_orders_bookings.
-- Regla de negocio (6-dic): toda orden creada por el checkout sin sesión de la
-- tienda en línea se factura SIEMPRE a Consumidor Final, aunque quede
-- vinculada a un cliente existente. `is_guest_checkout` es la marca explícita
-- que respetan la facturación individual, masiva, POS y automática. El
-- documento escrito por el invitado queda solo como dato de contacto visible
-- en el detalle de la orden: nunca se usa para facturar ni se copia a la ficha.

ALTER TABLE "orders" ADD COLUMN IF NOT EXISTS "is_guest_checkout" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "orders" ADD COLUMN IF NOT EXISTS "contact_document_type" VARCHAR(10);
ALTER TABLE "orders" ADD COLUMN IF NOT EXISTS "contact_document_number" VARCHAR(50);
