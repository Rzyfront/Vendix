-- QUI-1220 — tipo de notificación `crm_opportunity_assigned`: te asignan una
-- oportunidad del CRM como responsable principal o auxiliar.
--
-- DATA IMPACT:
-- Tables affected: none (solo agrega un valor al enum).
-- Expected row changes: 0.
-- Destructive operations: none.
-- FK/cascade risk: none.
-- Idempotency: ADD VALUE IF NOT EXISTS. Un valor por migración (patrón del repo);
-- ninguna migración usa el valor en la misma transacción.
-- Skill: vendix-prisma-migrations (Rule 1).

ALTER TYPE "notification_type_enum" ADD VALUE IF NOT EXISTS 'crm_opportunity_assigned';
