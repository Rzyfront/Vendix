-- ============================================================================
-- Documento escrito en la compra sin sesión (orders)
-- ============================================================================
-- DATA IMPACT:
-- Tables affected: orders (solo esquema: 2 columnas nullable).
-- Expected row changes: +0 (las filas existentes quedan con NULL).
-- Destructive operations: none
-- FK/cascade risk: none
-- Idempotency: ADD COLUMN IF NOT EXISTS.
-- Skill: vendix-prisma-migrations.
--
-- Sigue a 20270222090000_guest_contact_on_orders_bookings: el tipo y número de
-- documento que escribe un comprador sin sesión se guardan en la orden y nunca
-- en la ficha de un cliente existente. Al facturar, si la ficha no tiene
-- documento, se usa el de la orden como adquiriente.

ALTER TABLE "orders" ADD COLUMN IF NOT EXISTS "contact_document_type" VARCHAR(10);
ALTER TABLE "orders" ADD COLUMN IF NOT EXISTS "contact_document_number" VARCHAR(50);
