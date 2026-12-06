-- DATA IMPACT: ninguno sobre filas existentes (solo funciones y triggers).
-- Tables affected: order_events (dos triggers nuevos), orders (un trigger AFTER INSERT nuevo).
-- Existing row changes: ninguno; sin backfill. Las órdenes anteriores conservan solo los
--   eventos que ya tengan (no se inventan datos).
-- Destructive operations: ninguna; no hay DROP, DELETE, UPDATE, TRUNCATE ni CASCADE.
-- FK/cascade risk: ninguno nuevo. Efecto buscado: cada orden nueva nace con su evento
--   'order_created', y la FK existente order_events.order_id -> orders (RESTRICT) hace que
--   una orden con historial no pueda borrarse físicamente (OrdersService.remove ya traduce
--   ese P2003 a un 400 "cancélala en su lugar").
-- Idempotency: CREATE OR REPLACE FUNCTION; triggers guardados con pg_trigger.
-- Approval: Rafael 6-dic, ticket "Historial de auditoría inmutable de cada orden"
--   (sin Linear), punto 3: protección a nivel de base opcional si es segura.

-- 1) Append-only: ninguna sesión puede editar ni borrar un evento de orden.
--    Única excepción: el ON DELETE SET NULL de actor_user_id cuando se borra un
--    usuario (lo ejecuta la propia FK; el resto de la fila debe quedar idéntico).
CREATE OR REPLACE FUNCTION "order_events_block_mutation"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  -- IF anidado a propósito: PL/pgSQL no garantiza cortocircuito y en el
  -- trigger de TRUNCATE (nivel sentencia) OLD/NEW no existen.
  IF TG_OP = 'UPDATE' THEN
    IF OLD.actor_user_id IS NOT NULL
       AND NEW.actor_user_id IS NULL
       AND (to_jsonb(NEW) - 'actor_user_id') = (to_jsonb(OLD) - 'actor_user_id') THEN
      RETURN NEW;
    END IF;
  END IF;
  RAISE EXCEPTION 'order_events is append-only: % is not allowed', TG_OP
    USING ERRCODE = 'P0001';
END;
$$;

DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger
    WHERE tgname = 'order_events_append_only' AND tgrelid = '"order_events"'::regclass
  ) THEN
    CREATE TRIGGER "order_events_append_only"
      BEFORE UPDATE OR DELETE ON "order_events"
      FOR EACH ROW EXECUTE FUNCTION "order_events_block_mutation"();
  END IF;
END $$;

DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger
    WHERE tgname = 'order_events_no_truncate' AND tgrelid = '"order_events"'::regclass
  ) THEN
    CREATE TRIGGER "order_events_no_truncate"
      BEFORE TRUNCATE ON "order_events"
      FOR EACH STATEMENT EXECUTE FUNCTION "order_events_block_mutation"();
  END IF;
END $$;

-- 2) 'order_created': se escribe en la MISMA transacción del INSERT de la orden,
--    sea cual sea el camino que la cree (POS, ecommerce, mesas, reservas, servicios,
--    Vex...). Actor = orders.created_by_user_id; canal, número y total inicial en payload.
CREATE OR REPLACE FUNCTION "orders_record_created_event"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO "order_events" (
    "store_id", "organization_id", "order_id", "event_type", "to_state",
    "actor_user_id", "actor_source", "payload", "created_at"
  )
  VALUES (
    NEW.store_id,
    (SELECT s.organization_id FROM "stores" s WHERE s.id = NEW.store_id),
    NEW.id,
    'order_created',
    NEW.state,
    NEW.created_by_user_id,
    CASE WHEN NEW.created_by_user_id IS NULL THEN 'system' ELSE 'http' END,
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

DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger
    WHERE tgname = 'orders_order_created_event' AND tgrelid = '"orders"'::regclass
  ) THEN
    CREATE TRIGGER "orders_order_created_event"
      AFTER INSERT ON "orders"
      FOR EACH ROW EXECUTE FUNCTION "orders_record_created_event"();
  END IF;
END $$;
