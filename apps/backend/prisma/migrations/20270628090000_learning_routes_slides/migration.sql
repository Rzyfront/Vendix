-- QUI-1503 — Rutas de aprendizaje por diapositivas (odd/tasks/rutas-aprendizaje.md).
--
-- DATA IMPACT:
--   Tables affected: video_series (columnas nuevas con valor fijo o vacías) y nueve
--     tablas nuevas y vacías: learning_route_slides, learning_route_versions,
--     learning_route_media, learning_learners, learning_route_progress,
--     learning_route_exam_results, learning_route_ratings, learning_route_comments,
--     learning_route_questions.
--   Expected row changes: ninguna. Las series que ya existen quedan con
--     kind = 'videos' y siguen igual; user_learning_progress no se toca.
--   Destructive operations: ninguna.
--   FK/cascade risk: ningún ON DELETE CASCADE. learning_learners apunta a users y
--     stores con SET NULL: borrar una persona o una tienda se puede como hoy, y sus
--     comentarios quedan solo con el alias. Entre tablas de rutas, RESTRICT.
--   Hot tables: ninguna. Las FKs a users, stores y videos nacen en tablas vacías;
--     aun así piden un bloqueo breve de esas tablas, por eso el lock_timeout.
--   Idempotency: IF NOT EXISTS en todo; FKs y CHECKs con guarda en pg_constraint.
--   DOWN (manual): ninguno necesario; sin el código nuevo nadie lee estos datos.

SET LOCAL lock_timeout = '5s';

-- ── Ruta: vive en video_series con kind = 'slides' ──────────────────────────
ALTER TABLE "video_series" ADD COLUMN IF NOT EXISTS "kind" VARCHAR(10) NOT NULL DEFAULT 'videos';
ALTER TABLE "video_series" ADD COLUMN IF NOT EXISTS "industries" "industry_enum"[] NOT NULL DEFAULT ARRAY[]::"industry_enum"[];
ALTER TABLE "video_series" ADD COLUMN IF NOT EXISTS "roles" VARCHAR(40)[] NOT NULL DEFAULT ARRAY[]::VARCHAR(40)[];
ALTER TABLE "video_series" ADD COLUMN IF NOT EXISTS "exam" JSONB;
ALTER TABLE "video_series" ADD COLUMN IF NOT EXISTS "draft_revision" INTEGER NOT NULL DEFAULT 1;
ALTER TABLE "video_series" ADD COLUMN IF NOT EXISTS "has_unpublished_changes" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "video_series" ADD COLUMN IF NOT EXISTS "published_version_id" INTEGER;
CREATE INDEX IF NOT EXISTS "video_series_kind_idx" ON "video_series" ("kind");
CREATE UNIQUE INDEX IF NOT EXISTS "video_series_published_version_id_key" ON "video_series" ("published_version_id");

-- ── Borrador: diapositivas ──────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS "learning_route_slides" (
  "id" SERIAL NOT NULL,
  "route_id" INTEGER NOT NULL,
  "key" UUID NOT NULL,
  "position" INTEGER NOT NULL,
  "kind" VARCHAR(10) NOT NULL,
  "title" VARCHAR(160) NOT NULL DEFAULT '',
  "content_version" INTEGER NOT NULL DEFAULT 1,
  "content" JSONB NOT NULL,
  "layout" VARCHAR(20) NOT NULL,
  "effect" VARCHAR(20) NOT NULL,
  "advance" VARCHAR(10) NOT NULL DEFAULT 'auto',
  "image_key" TEXT,
  "alt_text" VARCHAR(240) NOT NULL DEFAULT '',
  "video_id" INTEGER,
  "script" TEXT NOT NULL DEFAULT '',
  "audio_key" TEXT,
  "audio_script_hash" CHAR(64),
  "audio_seconds" INTEGER,
  "audio_voice" VARCHAR(80),
  "removed_at" TIMESTAMP(6),
  "created_at" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "learning_route_slides_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "learning_route_slides_route_id_key_key" ON "learning_route_slides" ("route_id", "key");
CREATE INDEX IF NOT EXISTS "learning_route_slides_route_id_position_idx" ON "learning_route_slides" ("route_id", "position");
CREATE INDEX IF NOT EXISTS "learning_route_slides_video_id_idx" ON "learning_route_slides" ("video_id");

-- ── Versiones publicadas: congeladas, nunca se editan ───────────────────────
CREATE TABLE IF NOT EXISTS "learning_route_versions" (
  "id" SERIAL NOT NULL,
  "route_id" INTEGER NOT NULL,
  "version" INTEGER NOT NULL,
  "title" VARCHAR(255) NOT NULL,
  "summary" VARCHAR(500),
  "description" TEXT,
  "thumbnail_url" TEXT,
  "industries" "industry_enum"[] NOT NULL DEFAULT ARRAY[]::"industry_enum"[],
  "roles" VARCHAR(40)[] NOT NULL DEFAULT ARRAY[]::VARCHAR(40)[],
  "content_version" INTEGER NOT NULL DEFAULT 1,
  "content" JSONB NOT NULL,
  "outline" JSONB NOT NULL,
  "has_exam" BOOLEAN NOT NULL DEFAULT false,
  "duration_seconds" INTEGER NOT NULL DEFAULT 0,
  "note" VARCHAR(160),
  "created_by_id" INTEGER,
  "created_at" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "learning_route_versions_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "learning_route_versions_route_id_version_key" ON "learning_route_versions" ("route_id", "version");
CREATE INDEX IF NOT EXISTS "learning_route_versions_created_by_id_idx" ON "learning_route_versions" ("created_by_id");

-- ── Voces e imágenes ya pagadas: la huella única evita pagar dos veces ──────
CREATE TABLE IF NOT EXISTS "learning_route_media" (
  "id" SERIAL NOT NULL,
  "kind" VARCHAR(10) NOT NULL,
  "fingerprint" CHAR(64) NOT NULL,
  "status" VARCHAR(10) NOT NULL DEFAULT 'pending',
  "s3_key" TEXT,
  "seconds" INTEGER,
  "voice" VARCHAR(80),
  "error" VARCHAR(500),
  "attempts" INTEGER NOT NULL DEFAULT 0,
  "locked_until" TIMESTAMP(6),
  "created_at" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "learning_route_media_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "learning_route_media_kind_fingerprint_key" ON "learning_route_media" ("kind", "fingerprint");

-- ── Persona EN una tienda: único lugar con user_id y store_id ───────────────
CREATE TABLE IF NOT EXISTS "learning_learners" (
  "id" SERIAL NOT NULL,
  "user_id" INTEGER,
  "store_id" INTEGER,
  "alias" VARCHAR(60) NOT NULL,
  "created_at" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "learning_learners_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "learning_learners_alias_key" ON "learning_learners" ("alias");
CREATE UNIQUE INDEX IF NOT EXISTS "learning_learners_user_id_store_id_key" ON "learning_learners" ("user_id", "store_id");
CREATE INDEX IF NOT EXISTS "learning_learners_store_id_idx" ON "learning_learners" ("store_id");

CREATE TABLE IF NOT EXISTS "learning_route_progress" (
  "id" SERIAL NOT NULL,
  "route_id" INTEGER NOT NULL,
  "learner_id" INTEGER NOT NULL,
  "slide_key" UUID NOT NULL,
  "position" INTEGER NOT NULL,
  "seconds" INTEGER NOT NULL DEFAULT 0,
  "finished_at" TIMESTAMP(6),
  "created_at" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "learning_route_progress_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "learning_route_progress_route_id_learner_id_key" ON "learning_route_progress" ("route_id", "learner_id");
CREATE INDEX IF NOT EXISTS "learning_route_progress_learner_id_idx" ON "learning_route_progress" ("learner_id");

-- ── Examen: el último completo por ruta y aprendiz; no toca el avance ───────
CREATE TABLE IF NOT EXISTS "learning_route_exam_results" (
  "id" SERIAL NOT NULL,
  "route_id" INTEGER NOT NULL,
  "learner_id" INTEGER NOT NULL,
  "version_id" INTEGER NOT NULL,
  "correct" SMALLINT NOT NULL,
  "total" SMALLINT NOT NULL,
  "completed_at" TIMESTAMP(6) NOT NULL,
  "created_at" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "learning_route_exam_results_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "learning_route_exam_results_route_id_learner_id_key" ON "learning_route_exam_results" ("route_id", "learner_id");
CREATE INDEX IF NOT EXISTS "learning_route_exam_results_learner_id_idx" ON "learning_route_exam_results" ("learner_id");
CREATE INDEX IF NOT EXISTS "learning_route_exam_results_version_id_idx" ON "learning_route_exam_results" ("version_id");

-- ── Comunidad ───────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS "learning_route_ratings" (
  "id" SERIAL NOT NULL,
  "route_id" INTEGER NOT NULL,
  "learner_id" INTEGER NOT NULL,
  "stars" SMALLINT NOT NULL,
  "created_at" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "learning_route_ratings_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "learning_route_ratings_route_id_learner_id_key" ON "learning_route_ratings" ("route_id", "learner_id");
CREATE INDEX IF NOT EXISTS "learning_route_ratings_learner_id_idx" ON "learning_route_ratings" ("learner_id");

CREATE TABLE IF NOT EXISTS "learning_route_comments" (
  "id" SERIAL NOT NULL,
  "public_id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "route_id" INTEGER NOT NULL,
  "learner_id" INTEGER NOT NULL,
  "body" VARCHAR(600) NOT NULL,
  "status" VARCHAR(10) NOT NULL DEFAULT 'visible',
  "hidden_by_id" INTEGER,
  "hidden_at" TIMESTAMP(6),
  "created_at" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "learning_route_comments_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "learning_route_comments_public_id_key" ON "learning_route_comments" ("public_id");
CREATE INDEX IF NOT EXISTS "learning_route_comments_route_id_status_created_at_idx" ON "learning_route_comments" ("route_id", "status", "created_at");
CREATE INDEX IF NOT EXISTS "learning_route_comments_learner_id_created_at_idx" ON "learning_route_comments" ("learner_id", "created_at");
CREATE INDEX IF NOT EXISTS "learning_route_comments_hidden_by_id_idx" ON "learning_route_comments" ("hidden_by_id");

CREATE TABLE IF NOT EXISTS "learning_route_questions" (
  "id" SERIAL NOT NULL,
  "public_id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "route_id" INTEGER NOT NULL,
  "learner_id" INTEGER NOT NULL,
  "slide_key" UUID,
  "slide_title" VARCHAR(160),
  "body" VARCHAR(600) NOT NULL,
  "status" VARCHAR(10) NOT NULL DEFAULT 'pending',
  "industries" "industry_enum"[] NOT NULL DEFAULT ARRAY[]::"industry_enum"[],
  "roles" VARCHAR(40)[] NOT NULL DEFAULT ARRAY[]::VARCHAR(40)[],
  "answer" TEXT,
  "answered_by_id" INTEGER,
  "answered_at" TIMESTAMP(6),
  "created_at" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "learning_route_questions_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "learning_route_questions_public_id_key" ON "learning_route_questions" ("public_id");
CREATE INDEX IF NOT EXISTS "learning_route_questions_route_id_status_created_at_idx" ON "learning_route_questions" ("route_id", "status", "created_at");
CREATE INDEX IF NOT EXISTS "learning_route_questions_status_created_at_idx" ON "learning_route_questions" ("status", "created_at");
CREATE INDEX IF NOT EXISTS "learning_route_questions_learner_id_created_at_idx" ON "learning_route_questions" ("learner_id", "created_at");
CREATE INDEX IF NOT EXISTS "learning_route_questions_answered_by_id_idx" ON "learning_route_questions" ("answered_by_id");

-- ── Reglas y llaves foráneas ────────────────────────────────────────────────
DO $$
DECLARE
  item RECORD;
BEGIN
  FOR item IN
    SELECT * FROM (VALUES
      ('video_series', 'video_series_kind_check', 'CHECK ("kind" IN (''videos'', ''slides''))'),
      ('learning_route_slides', 'learning_route_slides_kind_check', 'CHECK ("kind" IN (''text'', ''video''))'),
      ('learning_route_media', 'learning_route_media_kind_check', 'CHECK ("kind" IN (''audio'', ''image''))'),
      ('learning_route_media', 'learning_route_media_status_check', 'CHECK ("status" IN (''pending'', ''ready'', ''failed''))'),
      ('learning_route_exam_results', 'learning_route_exam_results_score_check', 'CHECK ("total" > 0 AND "correct" BETWEEN 0 AND "total")'),
      ('learning_route_ratings', 'learning_route_ratings_stars_check', 'CHECK ("stars" BETWEEN 1 AND 5)'),
      ('learning_route_comments', 'learning_route_comments_status_check', 'CHECK ("status" IN (''visible'', ''hidden'', ''deleted''))'),
      ('learning_route_questions', 'learning_route_questions_status_check', 'CHECK ("status" IN (''pending'', ''answered'', ''hidden''))'),
      ('learning_route_slides', 'learning_route_slides_route_id_fkey', 'FOREIGN KEY ("route_id") REFERENCES "video_series"("id") ON DELETE RESTRICT ON UPDATE NO ACTION'),
      ('learning_route_slides', 'learning_route_slides_video_id_fkey', 'FOREIGN KEY ("video_id") REFERENCES "videos"("id") ON DELETE RESTRICT ON UPDATE NO ACTION'),
      ('learning_route_versions', 'learning_route_versions_route_id_fkey', 'FOREIGN KEY ("route_id") REFERENCES "video_series"("id") ON DELETE RESTRICT ON UPDATE NO ACTION'),
      ('learning_route_versions', 'learning_route_versions_created_by_id_fkey', 'FOREIGN KEY ("created_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE NO ACTION'),
      ('video_series', 'video_series_published_version_id_fkey', 'FOREIGN KEY ("published_version_id") REFERENCES "learning_route_versions"("id") ON DELETE RESTRICT ON UPDATE NO ACTION'),
      ('learning_learners', 'learning_learners_user_id_fkey', 'FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE NO ACTION'),
      ('learning_learners', 'learning_learners_store_id_fkey', 'FOREIGN KEY ("store_id") REFERENCES "stores"("id") ON DELETE SET NULL ON UPDATE NO ACTION'),
      ('learning_route_progress', 'learning_route_progress_route_id_fkey', 'FOREIGN KEY ("route_id") REFERENCES "video_series"("id") ON DELETE RESTRICT ON UPDATE NO ACTION'),
      ('learning_route_progress', 'learning_route_progress_learner_id_fkey', 'FOREIGN KEY ("learner_id") REFERENCES "learning_learners"("id") ON DELETE RESTRICT ON UPDATE NO ACTION'),
      ('learning_route_exam_results', 'learning_route_exam_results_route_id_fkey', 'FOREIGN KEY ("route_id") REFERENCES "video_series"("id") ON DELETE RESTRICT ON UPDATE NO ACTION'),
      ('learning_route_exam_results', 'learning_route_exam_results_learner_id_fkey', 'FOREIGN KEY ("learner_id") REFERENCES "learning_learners"("id") ON DELETE RESTRICT ON UPDATE NO ACTION'),
      ('learning_route_exam_results', 'learning_route_exam_results_version_id_fkey', 'FOREIGN KEY ("version_id") REFERENCES "learning_route_versions"("id") ON DELETE RESTRICT ON UPDATE NO ACTION'),
      ('learning_route_ratings', 'learning_route_ratings_route_id_fkey', 'FOREIGN KEY ("route_id") REFERENCES "video_series"("id") ON DELETE RESTRICT ON UPDATE NO ACTION'),
      ('learning_route_ratings', 'learning_route_ratings_learner_id_fkey', 'FOREIGN KEY ("learner_id") REFERENCES "learning_learners"("id") ON DELETE RESTRICT ON UPDATE NO ACTION'),
      ('learning_route_comments', 'learning_route_comments_route_id_fkey', 'FOREIGN KEY ("route_id") REFERENCES "video_series"("id") ON DELETE RESTRICT ON UPDATE NO ACTION'),
      ('learning_route_comments', 'learning_route_comments_learner_id_fkey', 'FOREIGN KEY ("learner_id") REFERENCES "learning_learners"("id") ON DELETE RESTRICT ON UPDATE NO ACTION'),
      ('learning_route_comments', 'learning_route_comments_hidden_by_id_fkey', 'FOREIGN KEY ("hidden_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE NO ACTION'),
      ('learning_route_questions', 'learning_route_questions_route_id_fkey', 'FOREIGN KEY ("route_id") REFERENCES "video_series"("id") ON DELETE RESTRICT ON UPDATE NO ACTION'),
      ('learning_route_questions', 'learning_route_questions_learner_id_fkey', 'FOREIGN KEY ("learner_id") REFERENCES "learning_learners"("id") ON DELETE RESTRICT ON UPDATE NO ACTION'),
      ('learning_route_questions', 'learning_route_questions_answered_by_id_fkey', 'FOREIGN KEY ("answered_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE NO ACTION')
    ) AS t ("tbl", "name", "def")
  LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_constraint
      WHERE conname = item."name" AND conrelid = to_regclass(quote_ident(item."tbl"))
    ) THEN
      EXECUTE format('ALTER TABLE %I ADD CONSTRAINT %I %s', item."tbl", item."name", item."def");
    END IF;
  END LOOP;
END $$;
