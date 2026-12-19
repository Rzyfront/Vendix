-- DATA IMPACT:
-- Tables affected: plan_ai_entitlements, subscription_plans, store_subscriptions
-- Expected row changes: fills NULL voice_readout monthly caps (seconds) by plan ai_tier (esencial=1800, potenciada=9000, turbo=18000) on both vex and vexi rows for non-API plans, fills missing/NULL realtime_voice.monthly_voice_seconds_cap in subscription_plans.ai_feature_flags, and syncs store_subscriptions.resolved_features snapshots where monthly_voice_seconds_cap is missing/NULL
-- Destructive operations: none
-- FK/cascade risk: none
-- Idempotency: every UPDATE is guarded by IS NULL checks (re-running updates 0 rows)
-- Approval: QUI-1297

-- 1) plan_ai_entitlements: poner el tope mensual compartido (mismo valor en
--    vex y vexi) SOLO donde cap_value está en NULL para planes con IA.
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
  AND pae."cap_value" IS NULL;

-- 2) subscription_plans.ai_feature_flags: rellenar realtime_voice.monthly_voice_seconds_cap
--    SOLO donde falta o está en NULL en planes con IA, y actualizar updated_at
--    para que SubscriptionResolverService refresque los snapshots cacheados.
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
  );

-- 3) store_subscriptions.resolved_features: reflejar el tope nuevo en
--    suscripciones que ya tenían un snapshot con realtime_voice sin tope.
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
  );
