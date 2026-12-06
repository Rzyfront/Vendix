-- ============================================================================
-- QUI-1124 — tipo de notificación: `dispatch_route_overdue`
-- ============================================================================
-- DATA IMPACT:
-- Tables affected: none (solo catálogo de enums).
-- Expected row changes: +0.
-- Destructive operations: none
-- FK/cascade risk: none
-- Idempotency: ALTER TYPE ... ADD VALUE IF NOT EXISTS.
-- Nota: Postgres 12+ permite ADD VALUE en transacción mientras el valor no se
-- USE dentro de la misma migración (patrón 20261106100400).
-- Skill: vendix-prisma-migrations.
--
-- Recordatorio diario en la campana del panel para las rutas de despacho que
-- siguen abiertas (Borrador, Despachada, En ruta) después de su fecha planeada.
-- ============================================================================

ALTER TYPE "notification_type_enum" ADD VALUE IF NOT EXISTS 'dispatch_route_overdue';
