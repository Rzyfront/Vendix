-- Vendix Print · Fase 1: equipos vinculados, impresoras, reglas de destino y
-- cola de impresión. Cuatro tablas nuevas y vacías: sin filas, todo se imprime
-- como hoy (con el cuadro del navegador).
--
-- DATA IMPACT:
--   Tables affected: print_agents, print_printers, print_routes, print_jobs (nuevas).
--   Expected row changes: ninguna fila existente cambia.
--   Destructive operations: ninguna.
--   FK/cascade risk: FKs salientes a stores con RESTRICT; ninguna CASCADE. Las
--     tablas están vacías: crear las FKs no recorre datos.
--   Idempotency: IF NOT EXISTS y guardas por pg_type / pg_constraint.

SET LOCAL lock_timeout = '5s';

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'print_job_status_enum') THEN
    CREATE TYPE "print_job_status_enum" AS ENUM ('pending', 'sent', 'printed', 'failed', 'cancelled', 'needs_review');
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS "print_agents" (
    "id" SERIAL NOT NULL,
    "store_id" INTEGER NOT NULL,
    "name" VARCHAR(100) NOT NULL,
    "installation_id" VARCHAR(64) NOT NULL,
    "token_hash" VARCHAR(64),
    "app_version" VARCHAR(40),
    "os_version" VARCHAR(80),
    "last_seen_at" TIMESTAMP(6),
    "revoked_at" TIMESTAMP(6),
    "linked_by" INTEGER,
    "created_at" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "print_agents_pkey" PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "print_printers" (
    "id" SERIAL NOT NULL,
    "store_id" INTEGER NOT NULL,
    "agent_id" INTEGER NOT NULL,
    "printer_key" VARCHAR(200) NOT NULL,
    "name" VARCHAR(120) NOT NULL,
    "connection" VARCHAR(20) NOT NULL DEFAULT 'windows',
    "paper_width_mm" INTEGER NOT NULL DEFAULT 80,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "is_available" BOOLEAN NOT NULL DEFAULT true,
    "status_message" VARCHAR(255),
    "created_at" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "print_printers_pkey" PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "print_routes" (
    "id" SERIAL NOT NULL,
    "store_id" INTEGER NOT NULL,
    "format_type" "print_format_type_enum" NOT NULL,
    "kds_id" INTEGER,
    "cash_register_id" INTEGER,
    "printer_id" INTEGER NOT NULL,
    "copies" INTEGER NOT NULL DEFAULT 1,
    "created_at" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "print_routes_pkey" PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "print_jobs" (
    "id" SERIAL NOT NULL,
    "store_id" INTEGER NOT NULL,
    "agent_id" INTEGER NOT NULL,
    "printer_id" INTEGER NOT NULL,
    "format_type" "print_format_type_enum",
    "document_id" VARCHAR(120) NOT NULL,
    "source_id" INTEGER,
    "kds_id" INTEGER,
    "cash_register_id" INTEGER,
    "title" VARCHAR(160) NOT NULL,
    "copies" INTEGER NOT NULL DEFAULT 1,
    "status" "print_job_status_enum" NOT NULL DEFAULT 'pending',
    "dedupe_key" VARCHAR(200) NOT NULL,
    "content_html" TEXT,
    "content_meta" JSONB,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "claim_id" VARCHAR(36),
    "lease_expires_at" TIMESTAMP(6),
    "printing_started_at" TIMESTAMP(6),
    "printed_at" TIMESTAMP(6),
    "expires_at" TIMESTAMP(6) NOT NULL,
    "error_code" VARCHAR(40),
    "error_message" VARCHAR(500),
    "created_by" INTEGER,
    "created_at" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "print_jobs_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "print_agents_token_hash_key" ON "print_agents"("token_hash");

CREATE UNIQUE INDEX IF NOT EXISTS "print_agents_store_id_installation_id_key" ON "print_agents"("store_id", "installation_id");

CREATE UNIQUE INDEX IF NOT EXISTS "print_agents_id_store_id_key" ON "print_agents"("id", "store_id");

CREATE INDEX IF NOT EXISTS "print_printers_store_id_idx" ON "print_printers"("store_id");

CREATE UNIQUE INDEX IF NOT EXISTS "print_printers_agent_id_printer_key_key" ON "print_printers"("agent_id", "printer_key");

CREATE UNIQUE INDEX IF NOT EXISTS "print_printers_id_store_id_key" ON "print_printers"("id", "store_id");

CREATE INDEX IF NOT EXISTS "print_routes_store_id_format_type_idx" ON "print_routes"("store_id", "format_type");

CREATE INDEX IF NOT EXISTS "print_routes_printer_id_idx" ON "print_routes"("printer_id");

CREATE INDEX IF NOT EXISTS "print_jobs_agent_id_status_id_idx" ON "print_jobs"("agent_id", "status", "id");

CREATE INDEX IF NOT EXISTS "print_jobs_store_id_status_id_idx" ON "print_jobs"("store_id", "status", "id");

CREATE INDEX IF NOT EXISTS "print_jobs_store_id_format_type_source_id_idx" ON "print_jobs"("store_id", "format_type", "source_id");

CREATE INDEX IF NOT EXISTS "print_jobs_status_updated_at_idx" ON "print_jobs"("status", "updated_at");

CREATE UNIQUE INDEX IF NOT EXISTS "print_jobs_store_id_dedupe_key_key" ON "print_jobs"("store_id", "dedupe_key");

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'print_agents_store_id_fkey' AND conrelid = '"print_agents"'::regclass) THEN
    ALTER TABLE "print_agents" ADD CONSTRAINT "print_agents_store_id_fkey" FOREIGN KEY ("store_id") REFERENCES "stores"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
END $$;

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'print_printers_store_id_fkey' AND conrelid = '"print_printers"'::regclass) THEN
    ALTER TABLE "print_printers" ADD CONSTRAINT "print_printers_store_id_fkey" FOREIGN KEY ("store_id") REFERENCES "stores"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
END $$;

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'print_printers_agent_id_store_id_fkey' AND conrelid = '"print_printers"'::regclass) THEN
    ALTER TABLE "print_printers" ADD CONSTRAINT "print_printers_agent_id_store_id_fkey" FOREIGN KEY ("agent_id", "store_id") REFERENCES "print_agents"("id", "store_id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
END $$;

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'print_routes_store_id_fkey' AND conrelid = '"print_routes"'::regclass) THEN
    ALTER TABLE "print_routes" ADD CONSTRAINT "print_routes_store_id_fkey" FOREIGN KEY ("store_id") REFERENCES "stores"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
END $$;

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'print_routes_printer_id_store_id_fkey' AND conrelid = '"print_routes"'::regclass) THEN
    ALTER TABLE "print_routes" ADD CONSTRAINT "print_routes_printer_id_store_id_fkey" FOREIGN KEY ("printer_id", "store_id") REFERENCES "print_printers"("id", "store_id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
END $$;

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'print_jobs_store_id_fkey' AND conrelid = '"print_jobs"'::regclass) THEN
    ALTER TABLE "print_jobs" ADD CONSTRAINT "print_jobs_store_id_fkey" FOREIGN KEY ("store_id") REFERENCES "stores"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
END $$;

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'print_jobs_agent_id_store_id_fkey' AND conrelid = '"print_jobs"'::regclass) THEN
    ALTER TABLE "print_jobs" ADD CONSTRAINT "print_jobs_agent_id_store_id_fkey" FOREIGN KEY ("agent_id", "store_id") REFERENCES "print_agents"("id", "store_id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
END $$;

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'print_jobs_printer_id_store_id_fkey' AND conrelid = '"print_jobs"'::regclass) THEN
    ALTER TABLE "print_jobs" ADD CONSTRAINT "print_jobs_printer_id_store_id_fkey" FOREIGN KEY ("printer_id", "store_id") REFERENCES "print_printers"("id", "store_id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
END $$;

-- Una sola regla por documento y destino. COALESCE porque en Postgres dos NULL
-- son distintos y se podrían duplicar las reglas generales. Prisma no modela
-- índices por expresión: vive solo aquí.
CREATE UNIQUE INDEX IF NOT EXISTS "print_routes_scope_uq"
  ON "print_routes" ("store_id", "format_type", COALESCE("kds_id", 0), COALESCE("cash_register_id", 0));
