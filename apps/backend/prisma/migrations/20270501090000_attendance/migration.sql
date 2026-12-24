-- QUI-1375: Asistencia (entradas y salidas del personal con ubicación).
-- Modelo y reglas en odd/tasks/asistencia.md.
--
-- DATA IMPACT:
--   Tables affected: stores (columna nueva `attendance_enabled`, default constante
--   FALSE: solo metadatos, sin reescribir filas) y 6 tablas nuevas y vacías.
--   Destructive operations: ninguna.
--   FK/cascade risk: ninguno. Todas las FK son ON DELETE RESTRICT: el historial
--   no se borra al borrar una tienda o un usuario.
--   Idempotency: IF NOT EXISTS y guardas por pg_type / pg_constraint.

SET LOCAL lock_timeout = '5s';

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'attendance_mark_kind_enum') THEN
    CREATE TYPE "attendance_mark_kind_enum" AS ENUM ('check_in', 'check_out');
  END IF;
END $$;

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'attendance_mark_source_enum') THEN
    CREATE TYPE "attendance_mark_source_enum" AS ENUM ('person', 'auto_hours', 'auto_renewal', 'correction');
  END IF;
END $$;

ALTER TABLE "stores" ADD COLUMN IF NOT EXISTS "attendance_enabled" BOOLEAN NOT NULL DEFAULT false;

CREATE TABLE IF NOT EXISTS "attendance_settings" (
    "id" SERIAL NOT NULL,
    "store_id" INTEGER NOT NULL,
    "enabled_at" TIMESTAMPTZ(6),
    "place_label" VARCHAR(255),
    "latitude" DECIMAL(10,8),
    "longitude" DECIMAL(11,8),
    "radius_m" INTEGER NOT NULL DEFAULT 100,
    "renewal_time" VARCHAR(5) NOT NULL DEFAULT '04:00',
    "auto_close_hours" INTEGER NOT NULL DEFAULT 16,
    "schedule" JSONB NOT NULL,
    "role_ids" INTEGER[] DEFAULT ARRAY[]::INTEGER[],
    "user_ids" INTEGER[] DEFAULT ARRAY[]::INTEGER[],
    "updated_by" INTEGER,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "attendance_settings_pkey" PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "attendance_exclusions" (
    "id" SERIAL NOT NULL,
    "store_id" INTEGER NOT NULL,
    "user_id" INTEGER NOT NULL,
    "starts_on" DATE,
    "ends_on" DATE,
    "reason" VARCHAR(300),
    "created_by" INTEGER,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "removed_by" INTEGER,
    "removed_at" TIMESTAMPTZ(6),

    CONSTRAINT "attendance_exclusions_pkey" PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "attendance_workdays" (
    "id" SERIAL NOT NULL,
    "store_id" INTEGER NOT NULL,
    "work_date" DATE NOT NULL,
    "starts_at" TIMESTAMPTZ(6) NOT NULL,
    "ends_at" TIMESTAMPTZ(6) NOT NULL,
    "is_workday" BOOLEAN NOT NULL,
    "expected_start_at" TIMESTAMPTZ(6),
    "tolerance_minutes" INTEGER NOT NULL DEFAULT 0,
    "mark_from_at" TIMESTAMPTZ(6),
    "mark_until_at" TIMESTAMPTZ(6),
    "auto_close_hours" INTEGER NOT NULL,
    "is_partial" BOOLEAN NOT NULL DEFAULT false,
    "roster_at" TIMESTAMPTZ(6),
    "roster_user_ids" INTEGER[] DEFAULT ARRAY[]::INTEGER[],
    "finalized_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "attendance_workdays_pkey" PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "attendance_records" (
    "id" SERIAL NOT NULL,
    "store_id" INTEGER NOT NULL,
    "workday_id" INTEGER NOT NULL,
    "user_id" INTEGER NOT NULL,
    "work_date" DATE NOT NULL,
    "check_in_at" TIMESTAMPTZ(6),
    "check_out_at" TIMESTAMPTZ(6),
    "check_out_source" "attendance_mark_source_enum",
    "expected_start_at" TIMESTAMPTZ(6),
    "tolerance_minutes" INTEGER NOT NULL DEFAULT 0,
    "late_minutes" INTEGER NOT NULL DEFAULT 0,
    "worked_minutes" INTEGER,
    "auto_close_at" TIMESTAMPTZ(6),
    "is_corrected" BOOLEAN NOT NULL DEFAULT false,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "attendance_records_pkey" PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "attendance_marks" (
    "id" SERIAL NOT NULL,
    "store_id" INTEGER NOT NULL,
    "record_id" INTEGER NOT NULL,
    "kind" "attendance_mark_kind_enum" NOT NULL,
    "source" "attendance_mark_source_enum" NOT NULL,
    "at" TIMESTAMPTZ(6) NOT NULL,
    "previous_at" TIMESTAMPTZ(6),
    "distance_m" INTEGER,
    "accuracy_m" INTEGER,
    "risk_flags" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "actor_user_id" INTEGER,
    "reason" VARCHAR(300),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "attendance_marks_pkey" PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "attendance_consents" (
    "id" SERIAL NOT NULL,
    "store_id" INTEGER NOT NULL,
    "user_id" INTEGER NOT NULL,
    "version" VARCHAR(20) NOT NULL,
    "accepted_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "ip_address" VARCHAR(64),
    "user_agent" VARCHAR(500),

    CONSTRAINT "attendance_consents_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "attendance_settings_store_id_key" ON "attendance_settings"("store_id");

CREATE INDEX IF NOT EXISTS "attendance_exclusions_store_id_user_id_idx" ON "attendance_exclusions"("store_id", "user_id");

CREATE INDEX IF NOT EXISTS "attendance_exclusions_user_id_idx" ON "attendance_exclusions"("user_id");

CREATE UNIQUE INDEX IF NOT EXISTS "attendance_workdays_store_id_work_date_key" ON "attendance_workdays"("store_id", "work_date");

CREATE INDEX IF NOT EXISTS "attendance_records_store_id_work_date_idx" ON "attendance_records"("store_id", "work_date");

CREATE INDEX IF NOT EXISTS "attendance_records_user_id_idx" ON "attendance_records"("user_id");

CREATE INDEX IF NOT EXISTS "attendance_records_check_out_at_auto_close_at_idx" ON "attendance_records"("check_out_at", "auto_close_at");

CREATE UNIQUE INDEX IF NOT EXISTS "attendance_records_workday_id_user_id_key" ON "attendance_records"("workday_id", "user_id");

CREATE INDEX IF NOT EXISTS "attendance_marks_record_id_idx" ON "attendance_marks"("record_id");

CREATE INDEX IF NOT EXISTS "attendance_marks_store_id_idx" ON "attendance_marks"("store_id");

CREATE INDEX IF NOT EXISTS "attendance_marks_actor_user_id_idx" ON "attendance_marks"("actor_user_id");

CREATE INDEX IF NOT EXISTS "attendance_consents_user_id_idx" ON "attendance_consents"("user_id");

CREATE UNIQUE INDEX IF NOT EXISTS "attendance_consents_store_id_user_id_version_key" ON "attendance_consents"("store_id", "user_id", "version");

DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'attendance_settings_store_id_fkey' AND conrelid = '"attendance_settings"'::regclass
  ) THEN
    ALTER TABLE "attendance_settings" ADD CONSTRAINT "attendance_settings_store_id_fkey"
      FOREIGN KEY ("store_id") REFERENCES "stores"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
END $$;

DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'attendance_exclusions_store_id_fkey' AND conrelid = '"attendance_exclusions"'::regclass
  ) THEN
    ALTER TABLE "attendance_exclusions" ADD CONSTRAINT "attendance_exclusions_store_id_fkey"
      FOREIGN KEY ("store_id") REFERENCES "stores"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
END $$;

DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'attendance_exclusions_user_id_fkey' AND conrelid = '"attendance_exclusions"'::regclass
  ) THEN
    ALTER TABLE "attendance_exclusions" ADD CONSTRAINT "attendance_exclusions_user_id_fkey"
      FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
END $$;

DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'attendance_workdays_store_id_fkey' AND conrelid = '"attendance_workdays"'::regclass
  ) THEN
    ALTER TABLE "attendance_workdays" ADD CONSTRAINT "attendance_workdays_store_id_fkey"
      FOREIGN KEY ("store_id") REFERENCES "stores"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
END $$;

DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'attendance_records_store_id_fkey' AND conrelid = '"attendance_records"'::regclass
  ) THEN
    ALTER TABLE "attendance_records" ADD CONSTRAINT "attendance_records_store_id_fkey"
      FOREIGN KEY ("store_id") REFERENCES "stores"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
END $$;

DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'attendance_records_workday_id_fkey' AND conrelid = '"attendance_records"'::regclass
  ) THEN
    ALTER TABLE "attendance_records" ADD CONSTRAINT "attendance_records_workday_id_fkey"
      FOREIGN KEY ("workday_id") REFERENCES "attendance_workdays"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
END $$;

DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'attendance_records_user_id_fkey' AND conrelid = '"attendance_records"'::regclass
  ) THEN
    ALTER TABLE "attendance_records" ADD CONSTRAINT "attendance_records_user_id_fkey"
      FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
END $$;

DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'attendance_marks_store_id_fkey' AND conrelid = '"attendance_marks"'::regclass
  ) THEN
    ALTER TABLE "attendance_marks" ADD CONSTRAINT "attendance_marks_store_id_fkey"
      FOREIGN KEY ("store_id") REFERENCES "stores"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
END $$;

DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'attendance_marks_record_id_fkey' AND conrelid = '"attendance_marks"'::regclass
  ) THEN
    ALTER TABLE "attendance_marks" ADD CONSTRAINT "attendance_marks_record_id_fkey"
      FOREIGN KEY ("record_id") REFERENCES "attendance_records"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
END $$;

DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'attendance_marks_actor_user_id_fkey' AND conrelid = '"attendance_marks"'::regclass
  ) THEN
    ALTER TABLE "attendance_marks" ADD CONSTRAINT "attendance_marks_actor_user_id_fkey"
      FOREIGN KEY ("actor_user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
END $$;

DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'attendance_consents_store_id_fkey' AND conrelid = '"attendance_consents"'::regclass
  ) THEN
    ALTER TABLE "attendance_consents" ADD CONSTRAINT "attendance_consents_store_id_fkey"
      FOREIGN KEY ("store_id") REFERENCES "stores"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
END $$;

DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'attendance_consents_user_id_fkey' AND conrelid = '"attendance_consents"'::regclass
  ) THEN
    ALTER TABLE "attendance_consents" ADD CONSTRAINT "attendance_consents_user_id_fkey"
      FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
END $$;
