-- Importador universal (ODD importador-universal §4.2 regla 7, unidad u1-01): tipos de
-- notificación de la campana para quien inició el run. En su propia migración: el valor
-- nuevo no se usa en la misma transacción.
--
-- DATA IMPACT: none.
-- Tables affected: ninguna fila; solo amplía el tipo notification_type_enum
--   (columna notifications.type) con 3 etiquetas nuevas.
-- Expected row changes: 0.
-- Destructive operations: none.
-- FK/cascade risk: none.
-- Idempotency: ALTER TYPE … ADD VALUE IF NOT EXISTS (vendix-prisma-migrations Rule 1).

ALTER TYPE "notification_type_enum" ADD VALUE IF NOT EXISTS 'import_needs_review';
ALTER TYPE "notification_type_enum" ADD VALUE IF NOT EXISTS 'import_completed';
ALTER TYPE "notification_type_enum" ADD VALUE IF NOT EXISTS 'import_undo_expiring';
