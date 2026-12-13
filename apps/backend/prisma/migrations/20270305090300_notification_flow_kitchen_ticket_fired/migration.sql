-- QUI-1196 · Notificaciones por flujo: tipo de aviso «Nueva comanda en cocina»
-- (kitchen.fired), del catálogo mínimo del ticket (§3). Su flujo nace apagado
-- en todas las tiendas, también en las nuevas (decisión del 8-dic-2026).
-- En su propia migración porque ADD VALUE no se usa en la misma transacción.
-- DATA IMPACT:
-- Tables affected: none (enum values only)
-- Expected row changes: none
-- Destructive operations: none
-- FK/cascade risk: none
-- Idempotency: ADD VALUE IF NOT EXISTS

ALTER TYPE "notification_type_enum" ADD VALUE IF NOT EXISTS 'kitchen_ticket_fired';
