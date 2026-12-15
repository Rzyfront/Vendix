-- S12: asset cost account per fixed-asset category, credited on disposal
-- (category > mapping). Nullable: existing categories keep using the mapping.
--
-- DATA IMPACT: none. Schema only (one nullable column); no rows are read,
-- updated or deleted, and no accounting entry is touched. Idempotent.

-- r3 H12: never queue the POS/sales behind this ALTER (ACCESS EXCLUSIVE).
SET LOCAL lock_timeout = '5s';
ALTER TABLE "fixed_asset_categories"
  ADD COLUMN IF NOT EXISTS "asset_account_code" VARCHAR(20);
