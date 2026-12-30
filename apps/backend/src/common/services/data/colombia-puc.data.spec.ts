import { readFileSync } from 'fs';
import { join } from 'path';

import { DEFAULT_ACCOUNT_MAPPINGS } from './default-account-mappings.data';
import { getColombiaPucAccounts, PucAccountInput } from './colombia-puc.data';

/**
 * QUI-565: payroll mappings for the operational/sales cost centers rendered an
 * empty account selector because their default PUC codes did not exist in
 * charts seeded with the original template. These specs pin both halves of
 * the fix: new charts contain every default code, and the backfill migration
 * creates exactly the PUC accounts the payroll cost-center defaults need.
 */
const MIGRATION_PATH = join(
  __dirname,
  '../../../../prisma/migrations/20261201090000_seed_puc_payroll_cost_center_accounts/migration.sql',
);

interface MigrationAccount {
  code: string;
  name: string;
  parent_code: string | null;
  level: number;
  accepts_entries: boolean;
}

function parseMigrationAccounts(sql: string): MigrationAccount[] {
  const accounts: MigrationAccount[] = [];
  const root = sql.match(
    /SELECT anchor\.organization_id, anchor\.accounting_entity_id, '(\d+)',\s*'([^']+)'[\s\S]*?NULL, (\d), TRUE, (TRUE|FALSE)/,
  );
  if (root) {
    accounts.push({
      code: root[1],
      name: root[2],
      parent_code: null,
      level: Number(root[3]),
      accepts_entries: root[4] === 'TRUE',
    });
  }
  const tuple = /\('(\d+)', '([^']+)', '(\d+)', (\d), (TRUE|FALSE)\)/g;
  for (const m of sql.matchAll(tuple)) {
    accounts.push({
      code: m[1],
      name: m[2],
      parent_code: m[3],
      level: Number(m[4]),
      accepts_entries: m[5] === 'TRUE',
    });
  }
  return accounts;
}

describe('Colombian PUC data vs default account mappings', () => {
  const puc = new Map<string, PucAccountInput>(
    getColombiaPucAccounts().map((a) => [a.code, a]),
  );

  it('contains every PUC code referenced by a default account mapping', () => {
    const missing = Object.entries(DEFAULT_ACCOUNT_MAPPINGS)
      .filter(([, def]) => !puc.has(def.code))
      .map(([key, def]) => `${key} -> ${def.code}`);

    expect(missing).toEqual([]);
  });
});

describe('QUI-565 payroll cost-center PUC backfill migration', () => {
  const puc = new Map<string, PucAccountInput>(
    getColombiaPucAccounts().map((a) => [a.code, a]),
  );
  const sql = readFileSync(MIGRATION_PATH, 'utf8');
  const migrated = parseMigrationAccounts(sql);
  const migratedCodes = new Set(migrated.map((a) => a.code));

  it('creates every account a payroll operational/sales default mapping points to', () => {
    const costCenterCodes = Object.entries(DEFAULT_ACCOUNT_MAPPINGS)
      .filter(
        ([key]) =>
          key.startsWith('payroll.approved.') &&
          (key.endsWith('.operational') || key.endsWith('.sales')),
      )
      .map(([, def]) => def.code);

    expect(costCenterCodes.length).toBeGreaterThan(0);
    // Cost-center defaults that moved off grouping accounts later (7205 ->
    // 720505, 5205 -> 520506…) are created by the auxiliaries migration.
    const auxiliariesSql = readFileSync(
      join(
        __dirname,
        '../../../../prisma/migrations/20270310085000_account_mapping_defaults_to_auxiliaries/migration.sql',
      ),
      'utf8',
    );
    const notCovered = [...new Set(costCenterCodes)].filter(
      (code) => !migratedCodes.has(code) && !auxiliariesSql.includes(`('${code}', '`),
    );
    expect(notCovered).toEqual([]);
  });

  it('mirrors colombia-puc.data.ts for every account it creates', () => {
    expect(migrated.length).toBe(19);
    for (const account of migrated) {
      const source = puc.get(account.code);
      expect(source).toBeDefined();
      expect({
        code: account.code,
        name: account.name,
        parent_code: account.parent_code,
        level: account.level,
        accepts_entries: account.accepts_entries,
      }).toEqual({
        code: source!.code,
        name: source!.name,
        parent_code: source!.parent_code,
        level: source!.level,
        accepts_entries: source!.accepts_entries,
      });
      expect(source!.account_type).toBe('expense');
      expect(source!.nature).toBe('debit');
    }
  });

  it('creates parents before children so every parent exists or is created earlier', () => {
    const seen = new Set<string>();
    for (const account of migrated) {
      if (account.parent_code && !migratedCodes.has(account.parent_code)) {
        // Parent must be an account the original 198-account template already had.
        expect(['52']).toContain(account.parent_code);
      } else if (account.parent_code) {
        expect(seen.has(account.parent_code)).toBe(true);
      }
      seen.add(account.code);
    }
  });

  it('is additive only (no UPDATE / DELETE / TRUNCATE / DROP)', () => {
    const statements = sql
      .split('\n')
      .filter((line) => !line.trim().startsWith('--'))
      .join('\n');
    expect(statements).not.toMatch(/\b(UPDATE|DELETE|TRUNCATE|DROP)\b/i);
  });
});

/**
 * Cuentas contables (C1): every default of an automatic-entry concept must be
 * an AUXILIARY account that accepts movements. Grouping accounts (1105, 4135,
 * 5195…) cannot carry journal lines; they were the cause of the «cuenta
 * inválida» rows in Mapeos. The migration moves existing stores onto the
 * same auxiliaries without touching posted entries.
 */
describe('Default mappings point to auxiliary accounts (C1)', () => {
  const puc = new Map<string, PucAccountInput>(
    getColombiaPucAccounts().map((a) => [a.code, a]),
  );
  const sql = readFileSync(
    join(
      __dirname,
      '../../../../prisma/migrations/20270310085000_account_mapping_defaults_to_auxiliaries/migration.sql',
    ),
    'utf8',
  );
  const moves = [
    ...sql.matchAll(/\('([a-z_.0-9]+)', '(\d+)', '(\d+)'\)/g),
  ].map((m) => ({ key: m[1], old_code: m[2], new_code: m[3] }));

  it('no default mapping uses a grouping account', () => {
    const grouping = Object.entries(DEFAULT_ACCOUNT_MAPPINGS)
      .filter(([, def]) => !puc.get(def.code)?.accepts_entries)
      .map(([key, def]) => `${key} -> ${def.code}`);
    expect(grouping).toEqual([]);
  });

  it('every new auxiliary hangs from an existing PUC parent with the same type and nature', () => {
    for (const account of puc.values()) {
      if (!account.parent_code) continue;
      const parent = puc.get(account.parent_code);
      expect(parent).toBeDefined();
      expect(account.code.startsWith(parent!.code)).toBe(true);
    }
    for (const code of ['132005', '136595', '233520', '238030', '510560', '510595', '520575', '520578', '720572', '720575', '720578']) {
      const account = puc.get(code)!;
      const parent = puc.get(account.parent_code!)!;
      expect(account.accepts_entries).toBe(true);
      expect(account.level).toBe(4);
      expect([account.account_type, account.nature]).toEqual([
        parent.account_type,
        parent.nature,
      ]);
    }
  });

  it('gateway commissions default to a financial expense, not a payroll account', () => {
    // commission.calculated comes from payment.received (card terminal /
    // gateway fee): PUC 530515 Gastos financieros - Comisiones. 5205xx is
    // personnel expense (sales staff commissions) and must not be used.
    expect(DEFAULT_ACCOUNT_MAPPINGS['commission.calculated.expense'].code).toBe('530515');
    expect(moves).toContainEqual({
      key: 'commission.calculated.expense',
      old_code: '5295',
      new_code: '530515',
    });
  });

  it('the migration moves each old grouping default to the current default of its key', () => {
    // r11 H7: 4 unused settlement.paid.* keys left out. r1 H2: +15 former
    // system defaults on another grouping (FORMER_SYSTEM_DEFAULTS).
    // r3 H11: -4 removed payroll.approved.social_security[.cost_center] keys.
    // r7 H1/H2: -4 removed payroll.paid.* and settlement.paid.social_deductions keys.
    // -8: settlement.approved.{severance,severance_interest,bonus,vacation}
    // removed; the settlement drains the payroll.approved.*_payable keys.
    expect(moves.length).toBe(191);
    for (const move of moves) {
      expect(puc.get(move.old_code)?.accepts_entries).toBe(false);
      expect(DEFAULT_ACCOUNT_MAPPINGS[move.key]?.code).toBe(move.new_code);
    }
  });

  // r7 H18: no default uses the 26xx provisions (payroll provisions live in
  // 2510-2525), so the migration does not create them as postable auxiliaries.
  it('r7 H18: step 1b creates no 26xx auxiliary', () => {
    const created = [
      ...sql.matchAll(
        /\('(\d{4,})', '[^']+', '(?:asset|liability|equity|revenue|expense)', '(?:debit|credit)', '\d+'\)/g,
      ),
    ].map((m) => m[1]);
    expect(created.filter((code) => code.startsWith('26'))).toEqual([]);
  });

  it('the migration creates every auxiliary it moves mappings to, mirroring the PUC', () => {
    const created = new Map(
      [
        ...sql.matchAll(
          /\('(\d{4,})', '([^']+)', '(asset|liability|equity|revenue|expense)', '(debit|credit)', '(\d+)'\)/g,
        ),
      ].map((m) => [m[1], { name: m[2], type: m[3], nature: m[4], parent: m[5] }]),
    );
    for (const move of moves) expect(created.has(move.new_code)).toBe(true);
    for (const [code, account] of created) {
      const source = puc.get(code)!;
      expect(account).toEqual({
        name: source.name.replace(/'/g, "''"),
        type: source.account_type,
        nature: source.nature,
        parent: source.parent_code,
      });
    }
  });

  // Review r8 (2026-12-11) H6 — Vendix sells software as a service: the
  // SaaS revenue is a service income (4170), never «Venta de mercancías».
  it('r8-2026 H6: el ingreso SaaS va a 417005 «Otras Actividades de Servicios»', () => {
    const def = DEFAULT_ACCOUNT_MAPPINGS['saas_revenue.revenue'];
    expect(def.code).toBe('417005');
    expect(def.code.startsWith('4135')).toBe(false);
    expect(puc.get('417005')).toMatchObject({ parent_code: '4170', account_type: 'revenue', accepts_entries: true });
    expect(moves).toContainEqual({ key: 'saas_revenue.revenue', old_code: '4135', new_code: '417005' });
  });

  // Review r8 (2026-12-11) H1 — other payroll deductions are third-party
  // liabilities (2370), never withholding at source (2365).
  it('r8-2026 H1: las otras deducciones de nómina van a 237095, fuera de 2365', () => {
    const def = DEFAULT_ACCOUNT_MAPPINGS['payroll.approved.withholdings'];
    expect(def.code).toBe('237095');
    expect(puc.get('237095')).toMatchObject({ parent_code: '2370', account_type: 'liability', accepts_entries: true });
    expect(moves).toContainEqual({ key: 'payroll.approved.withholdings', old_code: '2365', new_code: '237095' });
  });

  it('r4 H6: the initial inventory load describes the equity account it credits', () => {
    const def = DEFAULT_ACCOUNT_MAPPINGS['inventory.initial_load.equity'];
    expect(def.description).toContain(puc.get(def.code)!.name);
    expect(def.description).not.toContain('suscrito y pagado');
  });

  it('r8 H1: manual cash movements use a neutral clearing account, never customer advances', () => {
    // A manual cash in/out (bank deposit, petty expense pending receipt…) has
    // no customer behind it: debiting 2805 would create advances nobody gave.
    const def = DEFAULT_ACCOUNT_MAPPINGS['cash_register.movement.other'];
    expect(def.code).toBe('138095');
    expect(def.code.startsWith('28')).toBe(false);
    const account = puc.get('138095')!;
    expect([account.parent_code, account.account_type, account.nature, account.level, account.accepts_entries])
      .toEqual(['1380', 'asset', 'debit', 4, true]);
    expect(moves).toContainEqual({
      key: 'cash_register.movement.other',
      old_code: '2805',
      new_code: '138095',
    });
  });

  it('r8 H1: the initial inventory load credits an opening balance (3705), not share capital (3105)', () => {
    const def = DEFAULT_ACCOUNT_MAPPINGS['inventory.initial_load.equity'];
    expect(def.code).toBe('370505');
    expect(puc.get('370505')?.parent_code).toBe('3705');
    expect(moves).toContainEqual({
      key: 'inventory.initial_load.equity',
      old_code: '3105',
      new_code: '370505',
    });
    expect(sql).toMatch(/\('370505', 'Utilidades Acumuladas', 'equity', 'credit', '3705'\)/);
  });

  it('r4 H5: existing stores get the manufacturing auxiliaries the setup wizard proposes', () => {
    for (const [code, parent] of [
      ['412095', '4120'],
      ['612095', '6120'],
    ]) {
      const row = sql.match(
        new RegExp(`\\('${code}', '([^']+)', '(\\w+)', '(\\w+)', '(\\d+)'\\)`),
      );
      expect(row).not.toBeNull();
      expect(row![4]).toBe(parent);
      expect(puc.get(code)?.parent_code).toBe(parent);
    }
  });

  it('step 3 prefers the current default of the key (same grouping) and mirrors the defaults', () => {
    const block = sql.slice(
      sql.indexOf('WITH key_default'),
      sql.indexOf('name_guard(code, name, account_type, nature)', sql.indexOf('WITH key_default')),
    );
    const key_default = Object.fromEntries(
      [...block.matchAll(/\('([a-z_][a-z_.0-9]*)', '(\d+)'\)/g)].map((m) => [m[1], m[2]]),
    );
    // The self-withholding keys were born after this migration with the code
    // that creates their rows, so no row can carry them when it runs: they
    // are defaults step 3 does not need to mirror. Same for the opening equity
    // key (u3-10), whose rows start with its own migration, and for the
    // expenses paid by other means (QUI-1423).
    const bornLater = (key: string) =>
      key.startsWith('withholding.self.') ||
      key === 'opening_balance.equity' ||
      key === 'expense.paid.other' ||
      key === 'credit_sale.created.interest_income' ||
      // QUI-1492: nace con la migración de 523560.
      key === 'loyalty.credit_granted.expense';
    expect(key_default).toEqual(
      Object.fromEntries(
        Object.entries(DEFAULT_ACCOUNT_MAPPINGS)
          .filter(([key]) => !bornLater(key))
          .map(([key, def]) => [key, def.code]),
      ),
    );
    // e.g. ReteICA sufrida customised to grouping 1355 -> 135517, not 135510.
    expect(key_default['withholding.suffered.reteica_receivable']).toBe('135517');
    expect(sql).toMatch(/AND leaf\.code = kd\.code\s+WHERE cur\.accepts_entries = FALSE/);
  });

  it('r3 H1: receivables and advances never default to group 14 (Inventarios)', () => {
    const inInventory = Object.entries(DEFAULT_ACCOUNT_MAPPINGS)
      .filter(([key]) => /advance|receivable/.test(key))
      .filter(([, def]) => def.code.startsWith('14'))
      .map(([key, def]) => `${key} -> ${def.code}`);
    expect(inInventory).toEqual([]);
    // An advance to an employee is a receivable of group 13 (1330 Anticipos y
    // Avances -> 133015 A Trabajadores), not inventory.
    expect(DEFAULT_ACCOUNT_MAPPINGS['payroll.approved.advance_deduction'].code).toBe('133015');
    expect(puc.get('133015')?.parent_code).toBe('1330');
    expect(moves).toContainEqual({
      key: 'payroll.approved.advance_deduction',
      old_code: '1450',
      new_code: '133015',
    });
    expect(sql).not.toMatch(/'145005'/);
  });

  it('r1 H2 (sustituye a r3 H7): step 3 never picks «XX95», a canonical leaf or «XX05» by number', () => {
    expect(sql).not.toMatch(/parent_leaf/);
    expect(sql).not.toMatch(/cur\.code \|\| '\d{2}'/);
  });

  it('r8 H2: steps 2 and 3 never move a mapping to a code the chart names differently (Decreto 2650)', () => {
    // An imported 2650 chart already has 237025 as «Embargos judiciales»: the
    // compensation-fund mapping must stay on 2370 (flagged in Mapeos), not
    // silently move to it.
    const guards = [
      ...sql.matchAll(/name_guard\(code, name, account_type, nature\) AS \(\s*VALUES([\s\S]*?)\n\)/g),
    ].map((m) =>
      Object.fromEntries([...m[1].matchAll(/\('(\d+)', '([^']+)', '\w+', '\w+'\)/g)].map((t) => [t[1], t[2]])),
    );
    expect(guards).toHaveLength(2);
    // r3 H5: each step guards ALL its destinations (pinned one by one in
    // system-account-meanings.migration.spec.ts), so the two lists differ;
    // the known 2650 clashes are guarded wherever they are a destination.
    for (const guard of guards) {
      for (const [code, name] of Object.entries(guard)) expect(name).toBe(puc.get(code)!.name);
    }
    expect(Object.keys(guards[0])).toEqual(expect.arrayContaining(['237025', '510569', '510570', '251005']));

    const norm = (col: string) =>
      `lower(translate(btrim(${col}), 'ÁÉÍÓÚÜÑáéíóúüñ', 'AEIOUUNaeiouun'))`;
    const step2 = sql.slice(sql.indexOf('-- 2b. Mappings still on'), sql.indexOf('-- 3. Mappings customised'));
    const step3 = sql.slice(sql.indexOf('-- 3. Mappings customised'));
    for (const step of [step2, step3]) {
      expect(step).toContain(`${norm('leaf.name')}\n            <> ${norm('g.name')}`);
    }
    // Step 3 leaves the row when the key's own default under that grouping
    // carries a foreign name (it does not fall back to XX95 / XX05).
    expect(step3).toMatch(/own\.code = kd\.code/);
    expect(step3).toContain(`${norm('own.name')}\n            <> ${norm('g.name')}`);
  });

  it('never touches posted entries nor deletes data', () => {
    const statements = sql
      .split('\n')
      .filter((line) => !line.trim().startsWith('--'))
      .join('\n');
    expect(statements).not.toMatch(/\b(DELETE|TRUNCATE|DROP)\b/i);
    expect(statements).not.toMatch(/accounting_entr(y|ies)/i);
    expect(statements.match(/^UPDATE\s+(\w+)/gim)).toEqual([
      'UPDATE accounting_account_mappings',
      'UPDATE accounting_account_mappings',
    ]);
  });

  it('r2 H6: also covers rows without entity and inherits is_active from the parent', () => {
    const inserts = sql
      .split(/^INSERT INTO chart_of_accounts/m)
      .slice(1)
      .map((chunk) => chunk.split('ON CONFLICT DO NOTHING;')[0]);
    // 1a (37), 1a (1320, 3705) and 1b.
    expect(inserts).toHaveLength(3);
    for (const insert of inserts) {
      expect(insert).not.toMatch(/accounting_entity_id IS NOT NULL/);
      // r11 H5: level = parent level + 1, only under a grouping parent of the same type.
      expect(insert).toMatch(/p\.id, p\.level \+ 1, p\.is_active,/);
      expect(insert).toMatch(/p\.accepts_entries = FALSE/);
      expect(insert).toMatch(/p\.account_type = a\.account_type::account_type_enum/);
      expect(insert).toMatch(
        /c\.organization_id = p\.organization_id\s+AND c\.accounting_entity_id IS NOT DISTINCT FROM p\.accounting_entity_id/,
      );
    }
  });

  it('L17: conserva 237010 y 238030, y los defaults de pensión usan 238030', () => {
    expect(puc.get('237010')?.name).toBe('Aportes Pensión');
    expect(puc.get('238030')?.name).toBe('Fondos de Cesantías y/o Pensiones');
    expect(DEFAULT_ACCOUNT_MAPPINGS['payroll.approved.pension_payable'].code).toBe('238030');
    expect(DEFAULT_ACCOUNT_MAPPINGS['settlement.paid.pension_deduction'].code).toBe('238030');
    const pointingTo237010 = Object.entries(DEFAULT_ACCOUNT_MAPPINGS).filter(
      ([, def]) => def.code === '237010',
    );
    expect(pointingTo237010).toEqual([]);
  });
});

/** QUI-1492 — la cuenta de fábrica del premio en saldo a favor, en las tiendas que ya existen. */
describe('Migración de 523560 «Propaganda y Publicidad»', () => {
  const sql = readFileSync(
    join(
      __dirname,
      '../../../../prisma/migrations/20270704090000_seed_puc_523560_propaganda_y_publicidad/migration.sql',
    ),
    'utf8',
  );
  const statements = sql.replace(/--.*$/gm, '');

  it('crea la misma cuenta del catálogo, bajo el mismo padre', () => {
    const account = getColombiaPucAccounts().find((a) => a.code === '523560')!;
    expect(account).toMatchObject({ account_type: 'expense', nature: 'debit', level: 4, accepts_entries: true });
    expect(DEFAULT_ACCOUNT_MAPPINGS['loyalty.credit_granted.expense'].code).toBe(account.code);
    expect(statements).toContain(`'${account.code}',\n  '${account.name}',\n  'expense',\n  4,`);
    expect(statements).toContain(`p.code = '${account.parent_code}'`);
  });

  it('solo inserta y se puede repetir', () => {
    expect(statements).not.toMatch(/\b(UPDATE|DELETE|DROP|TRUNCATE|ALTER|CASCADE)\b/i);
    expect(statements).toContain('NOT EXISTS');
    expect(statements).toContain('ON CONFLICT DO NOTHING');
  });
});
