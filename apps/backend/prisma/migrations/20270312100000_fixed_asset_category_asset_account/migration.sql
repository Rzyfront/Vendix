-- S12: asset cost account per fixed-asset category, credited on disposal
-- (category > mapping). Nullable: existing categories keep using the mapping.
--
-- DATA IMPACT: none. Schema only (one nullable column); no rows are read,
-- updated or deleted, and no accounting entry is touched. Idempotent.

ALTER TABLE "fixed_asset_categories"
  ADD COLUMN IF NOT EXISTS "asset_account_code" VARCHAR(20);
