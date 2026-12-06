-- DATA IMPACT:
-- Tables affected: order_events (2 columnas nulas nuevas + relleno único de esas 2 columnas),
--   orders (se reemplaza la función del trigger AFTER INSERT existente).
-- Expected row changes: cada fila de order_events con actor_label y actor_type en NULL
--   (todas las existentes, una sola vez) recibe:
--     · con actor_user_id → actor_label = nombre ACTUAL del usuario (nombre y apellido;
--       si están vacíos, email; si tampoco, 'Usuario #id') y actor_type = 'customer'
--       (solo rol customer) o 'user';
--     · sin actor_user_id → actor_type = 'system' (actor_label queda NULL).
--   Ninguna otra columna se toca; no se re-atribuye ningún evento viejo a otra persona.
--   Conteo esperado: SELECT count(*) FROM order_events WHERE actor_type IS NULL (antes).
-- Destructive operations: none. Sin DROP, DELETE, TRUNCATE ni CASCADE. El UPDATE lleva WHERE.
-- FK/cascade risk: none. No se crea ni se toca ninguna FK.
-- Append-only: el trigger order_events_append_only se desactiva SOLO dentro de esta
--   transacción para el relleno y se reactiva antes del COMMIT (DISABLE/ENABLE TRIGGER es
--   transaccional: si algo falla, el ROLLBACK lo deja como estaba). Desde ahí, actor_label
--   y actor_type quedan protegidos por el mismo trigger (cualquier UPDATE que cambie algo
--   distinto de anular actor_user_id por el SET NULL de la FK es rechazado).
-- Lock: ACCESS EXCLUSIVE sobre order_events mientras dura el relleno (segundos); las ventas
--   que registren eventos en ese lapso esperan, no fallan.
-- Idempotency: ADD COLUMN IF NOT EXISTS; relleno con WHERE actor_type IS NULL (una segunda
--   corrida no cambia nada); CREATE OR REPLACE FUNCTION.
-- Atomicity: BEGIN/COMMIT EXPLÍCITOS (Prisma no envuelve el archivo en transacción).
-- Approval: Rafael 6-dic 17:21, corrección del PR #1719, punto 3 («etiqueta inmutable del
--   actor; los eventos viejos se rellenan una sola vez dentro de la migración con el nombre
--   actual si existe, antes de activar la protección, sin tocar nada más»).

BEGIN;

ALTER TABLE "order_events" ADD COLUMN IF NOT EXISTS "actor_label" VARCHAR(255);
ALTER TABLE "order_events" ADD COLUMN IF NOT EXISTS "actor_type" VARCHAR(20);

-- 1) Relleno único de los eventos existentes (con la protección apagada solo aquí).
DO $$ BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_trigger
    WHERE tgname = 'order_events_append_only' AND tgrelid = '"order_events"'::regclass
  ) THEN
    ALTER TABLE "order_events" DISABLE TRIGGER "order_events_append_only";
  END IF;
END $$;

UPDATE "order_events" e
SET
  "actor_label" = COALESCE(
    NULLIF(btrim(COALESCE(u.first_name, '') || ' ' || COALESCE(u.last_name, '')), ''),
    NULLIF(btrim(u.email), ''),
    'Usuario #' || u.id
  ),
  "actor_type" = CASE
    WHEN EXISTS (
      SELECT 1 FROM "user_roles" ur JOIN "roles" r ON r.id = ur.role_id
      WHERE ur.user_id = u.id AND r.name = 'customer'
    ) AND NOT EXISTS (
      SELECT 1 FROM "user_roles" ur JOIN "roles" r ON r.id = ur.role_id
      WHERE ur.user_id = u.id AND r.name <> 'customer'
    ) THEN 'customer'
    ELSE 'user'
  END
FROM "users" u
WHERE u.id = e.actor_user_id
  AND e.actor_type IS NULL;

UPDATE "order_events"
SET "actor_type" = 'system'
WHERE "actor_user_id" IS NULL
  AND "actor_type" IS NULL;

DO $$ BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_trigger
    WHERE tgname = 'order_events_append_only' AND tgrelid = '"order_events"'::regclass
  ) THEN
    ALTER TABLE "order_events" ENABLE TRIGGER "order_events_append_only";
  END IF;
END $$;

-- 2) 'order_created' con el actor congelado. Quien originó la orden:
--    · created_by_user_id (usuario del panel/POS, o quien la creó);
--    · si no hay, y la orden entró por la tienda en línea o WhatsApp, el CLIENTE que la
--      hizo (customer_id, o su alias si compró como invitado sin cuenta);
--    · solo si no hay persona, 'system'.
CREATE OR REPLACE FUNCTION "orders_record_created_event"() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  v_actor_id INTEGER := NEW.created_by_user_id;
  v_label VARCHAR(255);
  v_type VARCHAR(20);
BEGIN
  IF v_actor_id IS NULL AND NEW.channel IN ('ecommerce', 'whatsapp') THEN
    v_actor_id := NEW.customer_id;
    v_type := 'customer';
  END IF;

  IF v_actor_id IS NOT NULL THEN
    SELECT COALESCE(
             NULLIF(btrim(COALESCE(u.first_name, '') || ' ' || COALESCE(u.last_name, '')), ''),
             NULLIF(btrim(u.email), ''),
             'Usuario #' || u.id
           )
      INTO v_label
      FROM "users" u
     WHERE u.id = v_actor_id;
    v_label := COALESCE(v_label, 'Usuario #' || v_actor_id);
    IF v_type IS NULL THEN
      v_type := CASE
        WHEN EXISTS (
          SELECT 1 FROM "user_roles" ur JOIN "roles" r ON r.id = ur.role_id
          WHERE ur.user_id = v_actor_id AND r.name = 'customer'
        ) AND NOT EXISTS (
          SELECT 1 FROM "user_roles" ur JOIN "roles" r ON r.id = ur.role_id
          WHERE ur.user_id = v_actor_id AND r.name <> 'customer'
        ) THEN 'customer'
        ELSE 'user'
      END;
    END IF;
  ELSIF NEW.channel IN ('ecommerce', 'whatsapp') AND NULLIF(btrim(NEW.customer_alias), '') IS NOT NULL THEN
    v_label := btrim(NEW.customer_alias);
    v_type := 'customer';
  ELSE
    v_type := 'system';
  END IF;

  INSERT INTO "order_events" (
    "store_id", "organization_id", "order_id", "event_type", "to_state",
    "actor_user_id", "actor_source", "actor_label", "actor_type", "payload", "created_at"
  )
  VALUES (
    NEW.store_id,
    (SELECT s.organization_id FROM "stores" s WHERE s.id = NEW.store_id),
    NEW.id,
    'order_created',
    NEW.state,
    v_actor_id,
    CASE WHEN v_type = 'system' THEN 'system' ELSE 'http' END,
    v_label,
    v_type,
    jsonb_build_object(
      'channel', NEW.channel,
      'order_number', NEW.order_number,
      'customer_id', NEW.customer_id,
      -- Total al momento del INSERT: algunos caminos crean la orden y luego
      -- le agregan ítems, por eso no se escribe en "amount".
      'initial_grand_total', NEW.grand_total
    ),
    CURRENT_TIMESTAMP
  );
  RETURN NEW;
END;
$$;

COMMIT;
