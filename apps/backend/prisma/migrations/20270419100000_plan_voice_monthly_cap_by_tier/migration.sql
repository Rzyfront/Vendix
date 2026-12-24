-- QUI-1297: tope mensual de voz compartido por nivel de IA del plan
-- (esencial = 1800 s, potenciada = 9000 s, turbo = 18000 s), el mismo en las
-- filas vex y vexi de plan_ai_entitlements y en el JSON legado.
--
-- DATA IMPACT:
-- Tables affected: plan_ai_entitlements (cap_value), subscription_plans
--   (ai_feature_flags.realtime_voice.monthly_voice_seconds_cap),
--   store_subscriptions (resolved_features.realtime_voice.monthly_voice_seconds_cap).
--   Solo planes con IA (is_api_plan = false).
-- Expected row changes: se lleva al tope del nivel SOLO un tope de voz que
--   esté vacío o que sea EXACTAMENTE un valor heredado, nunca uno elegido a mano:
--     - NULL o clave ausente (= sin límite).
--     - 7200 en cualquier plan: el backfill 20260806160000 lo dejó en
--       trial-default y dev-annual, y el editor de planes del superadmin lo
--       proponía por defecto.
--     - 1800 en el plan de código 'pro' y 36000 en el de código 'enterprise'
--       (backfill 20260806160000, copiado a plan_ai_entitlements por
--       20261223100000).
--   Cualquier otro valor se conserva y aparece en la consulta de después.
--   Conteo esperado: las filas que lista la consulta de antes cuyo tope sea
--   NULL o uno de esos valores heredados.
-- Consulta antes/después (planes y topes que no son los del nivel; debe
--   correrse antes y después del despliegue; después solo pueden quedar topes
--   elegidos a mano, que el responsable revisa uno por uno):
--     SELECT sp.code, sp.state, sp.ai_tier, pae.agent_key, pae.cap_value,
--            COUNT(DISTINCT ss.id) AS suscripciones_vigentes
--     FROM plan_ai_entitlements pae
--     JOIN subscription_plans sp ON sp.id = pae.plan_id
--     LEFT JOIN store_subscriptions ss
--       ON sp.id = CASE WHEN ss.state = 'trial' THEN ss.plan_id ELSE ss.paid_plan_id END
--      AND ss.state IN ('trial', 'active', 'grace_soft', 'grace_hard')
--     WHERE COALESCE(sp.is_api_plan, false) = false
--       AND pae.capability_key = 'voice_readout'
--       AND pae.agent_key IN ('vex', 'vexi')
--       AND pae.cap_value IS DISTINCT FROM CASE sp.ai_tier
--             WHEN 'turbo' THEN 18000 WHEN 'potenciada' THEN 9000 ELSE 1800 END
--     GROUP BY 1, 2, 3, 4, 5
--     ORDER BY 1, 4;
-- Destructive operations: none (sin DELETE, DROP, TRUNCATE ni CASCADE; cada
--   UPDATE tiene WHERE). Sin UPDATE por id.
-- FK/cascade risk: none (no toca claves ni relaciones).
-- Idempotency: cada UPDATE exige que el valor actual sea distinto del tope del
--   nivel; reejecutar actualiza 0 filas.
-- Reversa: los valores previos salen de la consulta de antes; volver a ellos
--   requiere una migración nueva con su propio DATA IMPACT.
-- Dry-run: base local desechable con planes de los tres niveles y topes NULL,
--   ausentes, heredados (7200, 1800 en pro, 36000 en enterprise), elegidos a
--   mano, de voz apagada y de API; dos corridas seguidas (la segunda, 0 filas).
--   Sin dry-run sobre datos de producción.
-- Approval: QUI-1297 pide «Todos los planes activos quedan con el tope de la
--   tabla». La normalización de los valores heredados la indicó la revisión
--   del PR; requiere el GO explícito de Rafael y un snapshot de la base de
--   producción antes del despliegue.

-- 1) plan_ai_entitlements: mismo tope en vex y vexi.
UPDATE "plan_ai_entitlements" AS pae
SET
  "cap_value" = CASE sp."ai_tier"
    WHEN 'turbo' THEN 18000
    WHEN 'potenciada' THEN 9000
    ELSE 1800
  END,
  "updated_at" = NOW()
FROM "subscription_plans" AS sp
WHERE pae."plan_id" = sp."id"
  AND COALESCE(sp."is_api_plan", false) = false
  AND pae."capability_key" = 'voice_readout'
  AND pae."agent_key" IN ('vex', 'vexi')
  AND (
    pae."cap_value" IS NULL
    OR pae."cap_value" = 7200
    OR (sp."code" = 'pro' AND pae."cap_value" = 1800)
    OR (sp."code" = 'enterprise' AND pae."cap_value" = 36000)
  )
  AND pae."cap_value" IS DISTINCT FROM CASE sp."ai_tier"
    WHEN 'turbo' THEN 18000
    WHEN 'potenciada' THEN 9000
    ELSE 1800
  END;

-- 2) subscription_plans.ai_feature_flags (planes con voz encendida). Cambia
--    updated_at para que SubscriptionResolverService refresque sus snapshots.
UPDATE "subscription_plans" AS sp
SET
  "ai_feature_flags" = jsonb_set(
    sp."ai_feature_flags",
    '{realtime_voice,monthly_voice_seconds_cap}',
    to_jsonb(
      CASE sp."ai_tier"
        WHEN 'turbo' THEN 18000
        WHEN 'potenciada' THEN 9000
        ELSE 1800
      END
    ),
    true
  ),
  "updated_at" = NOW()
WHERE COALESCE(sp."is_api_plan", false) = false
  AND sp."ai_feature_flags" IS NOT NULL
  AND jsonb_typeof(sp."ai_feature_flags") = 'object'
  AND (sp."ai_feature_flags" ? 'realtime_voice')
  AND jsonb_typeof(sp."ai_feature_flags" -> 'realtime_voice') = 'object'
  AND COALESCE((sp."ai_feature_flags" -> 'realtime_voice' ->> 'enabled')::boolean, true) = true
  AND (
    NOT ((sp."ai_feature_flags" -> 'realtime_voice') ? 'monthly_voice_seconds_cap')
    OR (sp."ai_feature_flags" -> 'realtime_voice' -> 'monthly_voice_seconds_cap') = 'null'::jsonb
    OR (sp."ai_feature_flags" -> 'realtime_voice' -> 'monthly_voice_seconds_cap') = '7200'::jsonb
    OR (sp."code" = 'pro'
        AND (sp."ai_feature_flags" -> 'realtime_voice' -> 'monthly_voice_seconds_cap') = '1800'::jsonb)
    OR (sp."code" = 'enterprise'
        AND (sp."ai_feature_flags" -> 'realtime_voice' -> 'monthly_voice_seconds_cap') = '36000'::jsonb)
  )
  AND (sp."ai_feature_flags" -> 'realtime_voice' -> 'monthly_voice_seconds_cap')
    IS DISTINCT FROM to_jsonb(
      CASE sp."ai_tier"
        WHEN 'turbo' THEN 18000
        WHEN 'potenciada' THEN 9000
        ELSE 1800
      END
    );

-- 3) store_subscriptions.resolved_features: el snapshot de cada suscripción
--    con la misma regla, según el plan que la gobierna.
UPDATE "store_subscriptions" AS ss
SET
  "resolved_features" = jsonb_set(
    ss."resolved_features",
    '{realtime_voice,monthly_voice_seconds_cap}',
    to_jsonb(
      CASE sp."ai_tier"
        WHEN 'turbo' THEN 18000
        WHEN 'potenciada' THEN 9000
        ELSE 1800
      END
    ),
    true
  ),
  "resolved_at" = NOW()
FROM "subscription_plans" AS sp
WHERE sp."id" = CASE WHEN ss."state" = 'trial' THEN ss."plan_id" ELSE ss."paid_plan_id" END
  AND COALESCE(sp."is_api_plan", false) = false
  AND ss."resolved_features" IS NOT NULL
  AND jsonb_typeof(ss."resolved_features") = 'object'
  AND (ss."resolved_features" ? 'realtime_voice')
  AND jsonb_typeof(ss."resolved_features" -> 'realtime_voice') = 'object'
  AND COALESCE((ss."resolved_features" -> 'realtime_voice' ->> 'enabled')::boolean, true) = true
  AND (
    NOT ((ss."resolved_features" -> 'realtime_voice') ? 'monthly_voice_seconds_cap')
    OR (ss."resolved_features" -> 'realtime_voice' -> 'monthly_voice_seconds_cap') = 'null'::jsonb
    OR (ss."resolved_features" -> 'realtime_voice' -> 'monthly_voice_seconds_cap') = '7200'::jsonb
    OR (sp."code" = 'pro'
        AND (ss."resolved_features" -> 'realtime_voice' -> 'monthly_voice_seconds_cap') = '1800'::jsonb)
    OR (sp."code" = 'enterprise'
        AND (ss."resolved_features" -> 'realtime_voice' -> 'monthly_voice_seconds_cap') = '36000'::jsonb)
  )
  AND (ss."resolved_features" -> 'realtime_voice' -> 'monthly_voice_seconds_cap')
    IS DISTINCT FROM to_jsonb(
      CASE sp."ai_tier"
        WHEN 'turbo' THEN 18000
        WHEN 'potenciada' THEN 9000
        ELSE 1800
      END
    );
