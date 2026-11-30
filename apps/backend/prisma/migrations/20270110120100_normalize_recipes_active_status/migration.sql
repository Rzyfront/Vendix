-- DATA IMPACT:
-- Tables affected: recipes
-- Expected row changes: normalize incoherent (is_active, status) pairs:
--   1) is_active = false AND status = 'active' -> status = 'archived'
--   2) is_active = true AND status <> 'active' -> is_active = false
-- Destructive operations: none (no rows deleted, no columns dropped)
-- FK/cascade risk: none
-- Idempotency: guarded by explicit WHERE clauses; re-running updates 0 rows
-- Approval: requested in task 3 (recipe coherence between is_active and status)

UPDATE "recipes"
SET "status" = 'archived',
    "updated_at" = NOW()
WHERE "is_active" = false
  AND "status" = 'active';

UPDATE "recipes"
SET "is_active" = false,
    "updated_at" = NOW()
WHERE "is_active" = true
  AND "status" <> 'active';
