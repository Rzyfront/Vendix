-- Recompensas de suscripción: aviso visto en el panel y días propios en pausa.
--
-- DATA IMPACT:
--   Tables affected: store_subscription_rewards gana dos columnas opcionales (NULL).
--   Expected row changes: ninguna.
--   Destructive operations: none.
--   FK/cascade risk: none.
--   Hot tables: ninguna (una fila por recompensa dada).
--   Idempotency: IF NOT EXISTS en todo.
--   DOWN (manual): ninguno necesario; sin el código nuevo nadie lee esto.

SET LOCAL lock_timeout = '5s';

-- seen_at: cuándo el dueño cerró el aviso en su panel.
-- period_end: dónde dejó el final del periodo propio un plan superior de regalo.
ALTER TABLE "store_subscription_rewards"
  ADD COLUMN IF NOT EXISTS "seen_at" TIMESTAMP(6),
  ADD COLUMN IF NOT EXISTS "period_end" TIMESTAMP(6);
