-- QUI-1503: avisos de las preguntas en las rutas de aprendizaje. En su propia migración
-- porque ADD VALUE no puede usarse en la transacción que lo crea.
--
-- DATA IMPACT:
--   Tables affected: ninguna (solo dos valores de enum).
--   Expected row changes: ninguna.
--   Destructive operations: ninguna.
--   FK/cascade risk: ninguno.
--   Idempotency: ADD VALUE IF NOT EXISTS.

ALTER TYPE "notification_type_enum" ADD VALUE IF NOT EXISTS 'learning_question_new';
ALTER TYPE "notification_type_enum" ADD VALUE IF NOT EXISTS 'learning_question_answered';
