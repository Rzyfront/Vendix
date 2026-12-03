import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

/**
 * Static contract of the #1510 P3-2 data migration: exact-days packages stored in
 * hours/minutes move to the «day» unit. One scoped, re-runnable UPDATE on products.
 */
const sql = readFileSync(
  resolve(
    __dirname,
    '../../../../prisma/migrations/20270120090000_package_exact_days_to_day_unit/migration.sql',
  ),
  'utf8',
);
const executable = sql.replace(/--[^\n]*/g, '');

describe('migration 20270120090000_package_exact_days_to_day_unit', () => {
  it('declares its data impact and never drops, truncates, deletes, inserts or cascades', () => {
    expect(sql).toContain('-- DATA IMPACT:');
    expect(executable).not.toMatch(/\b(?:DROP|TRUNCATE|DELETE|INSERT|ALTER)\b/i);
    expect(executable).not.toMatch(/CASCADE/i);
  });

  it('is a single UPDATE on products, scoped to packages of exact days not yet in days', () => {
    const updates = executable.match(/UPDATE\s+"?\w+"?/gi) ?? [];
    expect(updates).toEqual(['UPDATE "products"']);
    expect(executable).not.toMatch(/product_variants/);
    expect(executable).toContain(`"service_pricing_type" = 'package'`);
    expect(executable).toContain('"service_duration_minutes" >= 1440');
    expect(executable).toContain('"service_duration_minutes" % 1440 = 0');
    // Idempotent: rows already in days are excluded (NULL counts as minutes).
    expect(executable).toContain(`COALESCE("service_duration_unit"::text, 'minute') <> 'day'`);
  });

  it('moves the unit to day, keeps stored plan days and never rewrites the minutes', () => {
    expect(executable).toContain(`"service_duration_unit" = 'day'`);
    expect(executable).toContain('"plan_duration_days" = COALESCE("plan_duration_days", "service_duration_minutes" / 1440)');
    expect(executable).not.toMatch(/"service_duration_minutes"\s*=(?!=)\s*[^ ]/);
  });
});
