-- Vendix Platform · el onboarding de la organización plataforma queda hecho.
--
-- Incidente del 18/19-nov-2026: la migración
-- 20261206090000_platform_store_owner_ventas creó la cuenta OWNER
-- ventas@vendix.online en la organización plataforma sin marcar su
-- onboarding. El guard del frontend (`organizations.onboarding`) mandó a esa
-- cuenta al asistente de bienvenida, que eligió «una tienda» y reescribió la
-- plataforma a STORE/STORE/SINGLE_STORE: la entidad fiscal 95 dejó de
-- derivarse y una venta de suscripción quedó sin factura electrónica.
--
-- En `organizations`, `onboarding = TRUE` significa «onboarding terminado»
-- (lo escribe `completeWizard`; el guard del frontend deja pasar con TRUE).
-- Desde este cambio el backend además rechaza cualquier paso del onboarding
-- sobre una org `is_platform` (ONBOARDING_PLATFORM_ORG_FORBIDDEN).
--
-- ⚠️ MIGRACIÓN / DATA IMPACT:
--   Tables affected: organizations (solo la fila is_platform = TRUE).
--   Expected row changes: 0 o 1 UPDATE. En producción, 0: la org 1 ya quedó
--     con onboarding = TRUE al corregir el incidente (3-dic-2026). En
--     entornos donde la plataforma nunca terminó el wizard, 1 fila.
--   Columns written: onboarding (FALSE -> TRUE) y updated_at. NO toca
--     fiscal_scope, operating_scope, account_type ni ninguna otra columna.
--   Destructive operations: ninguna. Sin DROP, DELETE ni TRUNCATE; el
--     UPDATE va con WHERE is_platform = TRUE AND onboarding IS DISTINCT FROM TRUE.
--   Schema: sin cambios.
--   FK/cascade risk: ninguno (UPDATE de una columna booleana sin FKs).
--   Idempotency: el WHERE excluye las filas ya marcadas; aplicarla dos veces
--     no cambia nada la segunda vez.
--   Approval: pedido explícito de Rafael (encargo «blindaje resoluciones
--     plataforma», 3-dic-2026, punto 2).

UPDATE organizations
   SET onboarding = TRUE,
       updated_at = CURRENT_TIMESTAMP
 WHERE is_platform = TRUE
   AND onboarding IS DISTINCT FROM TRUE;
