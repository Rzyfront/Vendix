-- QUI-1402: en cada devolución la persona decide qué se hace con cada producto
-- (devolver el dinero, reponer, saldo a favor o lo asume el cliente). Aquí queda qué
-- decidió, por qué, quién y cuándo, y lo que costó reponer. El dinero sigue en `refunds`.
--
-- DATA IMPACT:
--   Tables affected: order_return_decisions (tabla nueva, nace vacía).
--   Expected row changes: 0. Sin DML.
--   Destructive operations: ninguna.
--   FK/cascade risk: ninguno. El pedido y su línea son RESTRICT; lo demás SET NULL.
--   Idempotency: IF NOT EXISTS y FK protegidas con pg_constraint.

SET LOCAL lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS "order_return_decisions" (
  "id" SERIAL PRIMARY KEY,
  "store_id" INTEGER NOT NULL,
  "order_id" INTEGER NOT NULL,
  "order_item_id" INTEGER NOT NULL,
  "refund_id" INTEGER,
  "request_key" VARCHAR(64) NOT NULL,
  "decision" VARCHAR(20) NOT NULL,
  "quantity" INTEGER NOT NULL,
  "reason" TEXT NOT NULL,
  "notes" TEXT,
  "inventory_action" VARCHAR(20) NOT NULL,
  "location_id" INTEGER,
  "returned_cost" DECIMAL(18,4) NOT NULL DEFAULT 0,
  "returned_serials" TEXT,
  "replacement_status" VARCHAR(12),
  "replacement_cost" DECIMAL(18,4) NOT NULL DEFAULT 0,
  "replacement_serials" TEXT,
  "replacement_at" TIMESTAMP(6),
  "replacement_by_user_id" INTEGER,
  "decided_by_user_id" INTEGER,
  "created_at" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE UNIQUE INDEX IF NOT EXISTS "order_return_decisions_request_line_key"
  ON "order_return_decisions" ("order_id", "request_key", "order_item_id");
CREATE INDEX IF NOT EXISTS "order_return_decisions_order_item_id_idx"
  ON "order_return_decisions" ("order_item_id");
CREATE INDEX IF NOT EXISTS "order_return_decisions_refund_id_idx"
  ON "order_return_decisions" ("refund_id");
CREATE INDEX IF NOT EXISTS "order_return_decisions_store_created_idx"
  ON "order_return_decisions" ("store_id", "created_at");

DO $$
DECLARE
  fk RECORD;
BEGIN
  FOR fk IN
    SELECT * FROM (VALUES
      ('store_id', 'stores', 'RESTRICT'),
      ('order_id', 'orders', 'RESTRICT'),
      ('order_item_id', 'order_items', 'RESTRICT'),
      ('refund_id', 'refunds', 'SET NULL'),
      ('location_id', 'inventory_locations', 'SET NULL'),
      ('replacement_by_user_id', 'users', 'SET NULL'),
      ('decided_by_user_id', 'users', 'SET NULL')
    ) AS t(col, parent, on_delete)
  LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_constraint
      WHERE conname = 'order_return_decisions_' || fk.col || '_fkey'
    ) THEN
      EXECUTE format(
        'ALTER TABLE "order_return_decisions" ADD CONSTRAINT %I FOREIGN KEY (%I) REFERENCES %I("id") ON DELETE %s ON UPDATE NO ACTION',
        'order_return_decisions_' || fk.col || '_fkey', fk.col, fk.parent, fk.on_delete
      );
    END IF;
  END LOOP;
END $$;
