import { readFileSync } from 'fs';
import { join } from 'path';
import { getColombiaPucAccounts } from './colombia-puc.data';
import { DEFAULT_ACCOUNT_MAPPINGS } from './default-account-mappings.data';
import {
  COST_OF_SALES_KEYS,
  INDUSTRY_ACCOUNT_PRESETS,
  SALES_REVENUE_KEYS,
} from './industry-account-presets.data';
import { SUSPENSE_ACCOUNT, SYSTEM_ACCOUNT_MEANINGS } from './system-account-meanings.data';

/**
 * S5/S11/S15 — the SQL of the migrations is pinned to the code: the origin
 * backfill uses exactly the system codes (defaults + presets), every
 * auxiliary the defaults migration creates carries the Vendix PUC meaning,
 * and the suspense account is the catalog one.
 */
const MIGRATIONS = join(__dirname, '../../../../prisma/migrations');
const read = (name: string) => readFileSync(join(MIGRATIONS, name, 'migration.sql'), 'utf8');

describe('migrations pinned to the meaning catalog', () => {
  const puc = new Map(getColombiaPucAccounts().map((a) => [a.code, a]));

  it('S5: origin backfill marks as system exactly the defaults and presets of each key', () => {
    const sql = read('20270312090000_account_mapping_origin');
    const block = sql.slice(sql.indexOf('system_codes(mapping_key, code)'), sql.indexOf('UPDATE accounting_account_mappings'));
    const pairs = [...block.matchAll(/\('([a-z_][a-z_.0-9]*)', '(\d+)'\)/g)].map((m) => `${m[1]}=${m[2]}`).sort();
    const expected = new Set<string>();
    for (const [key, def] of Object.entries(DEFAULT_ACCOUNT_MAPPINGS)) {
      expected.add(`${key}=${def.code}`);
      if ((SALES_REVENUE_KEYS as readonly string[]).includes(key)) {
        Object.values(INDUSTRY_ACCOUNT_PRESETS).forEach((p) => expected.add(`${key}=${p.revenue}`));
      }
      if ((COST_OF_SALES_KEYS as readonly string[]).includes(key)) {
        Object.values(INDUSTRY_ACCOUNT_PRESETS).forEach((p) => expected.add(`${key}=${p.cost_of_sales}`));
      }
    }
    expect(pairs).toEqual([...expected].sort());
    // One-time backfill: only when the column is added.
    expect(sql).toMatch(/IF NOT EXISTS \([\s\S]*column_name = 'origin'[\s\S]*\) THEN[\s\S]*ADD COLUMN origin[\s\S]*SET origin = 'system'[\s\S]*END IF;/);
    const statements = sql
      .split('\n')
      .filter((line) => !line.trim().startsWith('--'))
      .join('\n');
    expect(statements).not.toMatch(/\b(DELETE|TRUNCATE|DROP)\b/i);
    expect(statements).not.toMatch(/accounting_entr(y|ies)/i);
  });

  it('S15: the migration creates the catalog suspense account under 2895 Diversos', () => {
    const sql = read('20270312090000_account_mapping_origin');
    expect(sql).toContain(`'${SUSPENSE_ACCOUNT.code}', '${SUSPENSE_ACCOUNT.name}'`);
    expect(sql).toContain(`WHERE p.code = '${SUSPENSE_ACCOUNT.parent_code}'`);
    expect(SYSTEM_ACCOUNT_MEANINGS[SUSPENSE_ACCOUNT.code].names[0]).toBe(SUSPENSE_ACCOUNT.name);
  });

  it('S11: every auxiliary the defaults migration creates has the Vendix PUC name, type, nature and parent', () => {
    const sql = read('20270310090000_account_mapping_defaults_to_auxiliaries');
    const rows = [...sql.matchAll(/\('(\d{2,6})', '([^']+)', '(\w+)', '(\w+)', '(\d+)'\)/g)];
    expect(rows.length).toBeGreaterThan(70);
    for (const [, code, name, type, nature, parent] of rows) {
      const account = puc.get(code);
      expect({ code, name, type, nature, parent }).toEqual({
        code,
        name: account?.name,
        type: account?.account_type,
        nature: account?.nature,
        parent: account?.parent_code,
      });
    }
  });
});
