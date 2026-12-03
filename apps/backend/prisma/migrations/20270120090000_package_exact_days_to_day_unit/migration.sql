-- #1510 (P3-2, decided by Rafael on 2026-12-02): a package whose duration is an
-- exact number of days (1440, 2880, 4320… minutes) is stored in days.
--
-- Why: since #1510 the panel, POS, ecommerce and Vex save such a package with
-- `service_duration_unit = 'day'` (shared `packageDurationUnit`). Packages saved
-- before that in hours/minutes (or with a NULL unit) showed «2880 minutos» or
-- «48 horas» instead of «2 días». Their duration in minutes does NOT change.
--
-- DATA IMPACT:
-- Tables affected: products (only service_duration_unit, plan_duration_days, updated_at).
-- Rows: service_pricing_type = 'package', service_duration_minutes >= 1440 and an
--   exact multiple of 1440, unit not 'day' (minute, hour or NULL).
-- Expected row changes: ~19 in prod (read-only query on 2026-12-02: 9 customer
--   products + 10 demo, 2 to 5 days, all with unit minute/NULL and
--   plan_duration_days NULL).
--   service_duration_unit -> 'day'; plan_duration_days -> minutes / 1440 only when
--   it was NULL (a stored value is kept).
-- Untouched: product_variants (0 in prod with a duration in days), any duration
--   that is not an exact number of days (e.g. 36 h), service_duration_minutes.
-- Destructive operations: none.
-- FK/cascade risk: none (column updates on products only, no deletes).
-- Idempotency: the WHERE excludes rows already in 'day'; a re-run changes 0 rows.
-- Approval: Rafael, chat 2026-12-02 (P3-2 of PR #1510).
--
-- Verification (before and after; after must return 0):
--   SELECT id, store_id, name, service_duration_minutes, service_duration_unit, plan_duration_days
--   FROM products
--   WHERE service_pricing_type = 'package'
--     AND service_duration_minutes >= 1440
--     AND service_duration_minutes % 1440 = 0
--     AND COALESCE(service_duration_unit::text, 'minute') <> 'day';

UPDATE "products"
SET "service_duration_unit" = 'day',
    "plan_duration_days" = COALESCE("plan_duration_days", "service_duration_minutes" / 1440),
    "updated_at" = now()
WHERE "service_pricing_type" = 'package'
  AND "service_duration_minutes" >= 1440
  AND "service_duration_minutes" % 1440 = 0
  AND COALESCE("service_duration_unit"::text, 'minute') <> 'day';
