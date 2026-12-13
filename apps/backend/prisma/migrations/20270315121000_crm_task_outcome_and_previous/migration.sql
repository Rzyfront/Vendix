-- QUI-1221 · CRM tasks: outcome note written when completing a task, who
-- completed it, and the link from a follow-up task to the task it came from.
-- DATA IMPACT:
-- Tables affected: crm_tasks (schema only, three nullable columns)
-- Expected row changes: none
-- Destructive operations: none
-- FK/cascade risk: previous_task_id and completed_by_user_id ON DELETE SET NULL
--   (deleting a task never deletes its follow-ups; deleting a user keeps the task)
-- Idempotency: IF NOT EXISTS / pg_constraint guards

SET LOCAL lock_timeout = '5s';

ALTER TABLE "crm_tasks" ADD COLUMN IF NOT EXISTS "outcome_note" TEXT;
ALTER TABLE "crm_tasks" ADD COLUMN IF NOT EXISTS "previous_task_id" INTEGER;
ALTER TABLE "crm_tasks" ADD COLUMN IF NOT EXISTS "completed_by_user_id" INTEGER;

-- lock-audit-ok: crm_tasks is a small, cold table and the column is new (all NULL).
CREATE INDEX IF NOT EXISTS "crm_tasks_previous_task_id_idx" ON "crm_tasks"("previous_task_id");

DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'crm_tasks_previous_task_id_fkey'
  ) THEN
    -- lock-audit-ok: the column was just added, every row is NULL, nothing to scan.
    ALTER TABLE "crm_tasks"
      ADD CONSTRAINT "crm_tasks_previous_task_id_fkey"
      FOREIGN KEY ("previous_task_id") REFERENCES "crm_tasks"("id")
      ON DELETE SET NULL ON UPDATE NO ACTION;
  END IF;
END $$;

DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'crm_tasks_completed_by_user_id_fkey'
  ) THEN
    -- lock-audit-ok: the column was just added, every row is NULL, nothing to scan.
    ALTER TABLE "crm_tasks"
      ADD CONSTRAINT "crm_tasks_completed_by_user_id_fkey"
      FOREIGN KEY ("completed_by_user_id") REFERENCES "users"("id")
      ON DELETE SET NULL ON UPDATE NO ACTION;
  END IF;
END $$;
