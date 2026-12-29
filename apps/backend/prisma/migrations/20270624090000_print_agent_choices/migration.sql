-- QUI-1494: elegir qué imprime cada equipo de la tienda. Agrega a cada equipo «Todo»,
-- «Respaldo», de quién recibe y con cuál impresora; a cada regla, sus copias a
-- propósito; y las reglas de cuentas y reservas, que hasta hoy seguían a los tickets.
--
-- DATA IMPACT:
--   Tables affected: print_agents, print_routes (columnas nuevas con valor por
--     defecto: nada cambia para quien ya tiene reglas), print_sheet_routes (nueva y
--     vacía). Cada equipo marcado para comandas (kitchen_print_devices) se copia como
--     un equipo más: filas nuevas en print_agents, print_printers y print_routes.
--   Expected row changes: ninguna fila existente cambia ni se borra. A lo sumo un
--     equipo, dos impresoras y una regla nuevos por tienda con equipo marcado.
--   Destructive operations: ninguna.
--   FK/cascade risk: FKs salientes con RESTRICT; ninguna CASCADE.
--   Idempotency: IF NOT EXISTS, ON CONFLICT DO NOTHING y guarda por pg_constraint.

SET LOCAL lock_timeout = '5s';

ALTER TABLE "print_agents" ADD COLUMN IF NOT EXISTS "kind" VARCHAR(10) NOT NULL DEFAULT 'app';
ALTER TABLE "print_agents" ADD COLUMN IF NOT EXISTS "prints_all" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "print_agents" ADD COLUMN IF NOT EXISTS "is_backup" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "print_agents" ADD COLUMN IF NOT EXISTS "roll_printer_id" INTEGER;
ALTER TABLE "print_agents" ADD COLUMN IF NOT EXISTS "sheet_printer_id" INTEGER;
ALTER TABLE "print_agents" ADD COLUMN IF NOT EXISTS "only_cash_register_ids" INTEGER[] NOT NULL DEFAULT ARRAY[]::INTEGER[];
ALTER TABLE "print_agents" ADD COLUMN IF NOT EXISTS "only_kds_ids" INTEGER[] NOT NULL DEFAULT ARRAY[]::INTEGER[];
ALTER TABLE "print_agents" ADD COLUMN IF NOT EXISTS "only_user_ids" INTEGER[] NOT NULL DEFAULT ARRAY[]::INTEGER[];

ALTER TABLE "print_routes" ADD COLUMN IF NOT EXISTS "copy_printer_ids" INTEGER[] NOT NULL DEFAULT ARRAY[]::INTEGER[];

CREATE TABLE IF NOT EXISTS "print_sheet_routes" (
    "id" SERIAL NOT NULL,
    "store_id" INTEGER NOT NULL,
    "format_type" VARCHAR(20) NOT NULL,
    "cash_register_id" INTEGER,
    "printer_id" INTEGER NOT NULL,
    "copy_printer_ids" INTEGER[] NOT NULL DEFAULT ARRAY[]::INTEGER[],
    "copies" INTEGER,
    "created_at" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "print_sheet_routes_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "print_sheet_routes_printer_id_idx" ON "print_sheet_routes" ("printer_id");
-- Como `print_routes_scope_uq`: Prisma no modela índices por expresión.
CREATE UNIQUE INDEX IF NOT EXISTS "print_sheet_routes_scope_uq"
  ON "print_sheet_routes" ("store_id", "format_type", COALESCE("cash_register_id", 0));

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'print_sheet_routes_store_id_fkey') THEN
    ALTER TABLE "print_sheet_routes" ADD CONSTRAINT "print_sheet_routes_store_id_fkey"
      FOREIGN KEY ("store_id") REFERENCES "stores"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'print_sheet_routes_printer_id_store_id_fkey') THEN
    ALTER TABLE "print_sheet_routes" ADD CONSTRAINT "print_sheet_routes_printer_id_store_id_fkey"
      FOREIGN KEY ("printer_id", "store_id") REFERENCES "print_printers"("id", "store_id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
END $$;

-- El equipo que alguien marcó con «Este equipo imprime las comandas» pasa a ser un
-- equipo más, con la misma clave de su navegador.
INSERT INTO "print_agents" ("store_id", "name", "installation_id", "kind", "last_seen_at", "linked_by")
SELECT d."store_id", d."name", d."device_key", 'browser', d."last_seen_at", d."marked_by"
FROM "kitchen_print_devices" d
ON CONFLICT DO NOTHING;

INSERT INTO "print_printers" ("store_id", "agent_id", "printer_key", "name", "connection", "paper_width_mm")
SELECT a."store_id", a."id", p."printer_key", p."name", 'browser', p."paper_width_mm"
FROM "print_agents" a
JOIN "kitchen_print_devices" d ON d."store_id" = a."store_id" AND d."device_key" = a."installation_id"
CROSS JOIN (VALUES ('rollo', 'Tickets', 80), ('hojas', 'Hojas', 216)) AS p("printer_key", "name", "paper_width_mm")
WHERE a."kind" = 'browser'
ON CONFLICT DO NOTHING;

-- Imprimía lo que no tenía impresora: con una general de comandas o de tickets, la
-- comanda seguía saliendo por esa, y así se queda.
INSERT INTO "print_routes" ("store_id", "format_type", "printer_id")
SELECT p."store_id", 'kitchen_ticket', p."id"
FROM "print_printers" p
JOIN "print_agents" a ON a."id" = p."agent_id" AND a."kind" = 'browser'
JOIN "kitchen_print_devices" d ON d."store_id" = a."store_id" AND d."device_key" = a."installation_id"
WHERE p."printer_key" = 'rollo'
  AND NOT EXISTS (
    SELECT 1 FROM "print_routes" r
    JOIN "print_printers" rp ON rp."id" = r."printer_id" AND rp."is_active"
    JOIN "print_agents" ra ON ra."id" = rp."agent_id" AND ra."revoked_at" IS NULL
    WHERE r."store_id" = p."store_id" AND r."format_type" = 'pos_sale_ticket'
  )
ON CONFLICT DO NOTHING;
