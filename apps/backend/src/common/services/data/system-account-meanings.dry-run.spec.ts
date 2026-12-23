import { readFileSync } from 'fs';
import { join } from 'path';
import {
  Chart,
  parseMigration,
  parseWithholdingMigration,
  replaySuspense,
  replayWithholding,
  type Acc,
  type Map_,
} from '../../../../scripts/accounting-system-meaning-dry-run';

const acc = (id: number, code: string, name: string, over: Partial<Acc> = {}): Acc => ({
  id,
  org: 1,
  ent: 10,
  code,
  name,
  type: 'liability',
  nature: 'credit',
  parent_id: null,
  level: 1,
  active: true,
  accepts: true,
  ...over,
});

const sql = readFileSync(
  join(
    __dirname,
    '../../../../prisma/migrations/20270311090000_withholding_concepts_retefuente_auxiliaries/migration.sql',
  ),
  'utf8',
);

describe('accounting-system-meaning-dry-run: later migrations', () => {
  it('parses the expected auxiliaries and seeded concept codes from the SQL', () => {
    const parsed = parseWithholdingMigration(sql);
    expect(parsed.expected).toHaveLength(5);
    expect(parsed.expected).toContainEqual(['purchase', '236525', 'Compras']);
    expect(parsed.concept_codes).toEqual([
      'RTE_COMPRAS', 'RTE_SERV_GEN', 'RTE_SERV_DEC', 'RTE_HONOR',
      'RTE_HONOR_PN', 'RTE_ARREND', 'RTE_OTROS',
    ]);
  });

  it('counts concepts that get their auxiliary and those left out', () => {
    const parsed = parseWithholdingMigration(sql);
    const chart = new Chart();
    chart.add(acc(1, '236525', 'Compras'));
    chart.add(acc(2, '236520', 'Comisiones')); // 2650 clash: other meaning
    const concept = (id: number, code: string, applies_to: string) => ({
      id, org: 1, ent: 10, code, applies_to, type: 'retefuente', account_code: null as string | null,
    });
    const concepts = [
      concept(1, 'RTE_COMPRAS', 'purchase'),
      concept(2, 'RTE_SERV_GEN', 'service'),
      concept(3, 'RTE_HONOR', 'fees'), // auxiliary missing
    ];
    const r = replayWithholding(parsed, chart, concepts, [], new Map([[1, 'ORGANIZATION']]), new Map());
    expect([...r.filled.entries()]).toEqual([['236525', 1]]);
    expect(r.skipped.get('code_means_something_else')).toBe(1);
    expect(r.skipped.get('auxiliary_missing_or_not_postable')).toBe(1);
  });

  it('skips a concept when the merchant chose its own retefuente mapping', () => {
    const parsed = parseWithholdingMigration(sql);
    const chart = new Chart();
    chart.add(acc(1, '236525', 'Compras'));
    const mapping: Map_ = {
      id: 1, org: 1, store: null, key: 'withholding.practiced.retefuente_payable',
      account_id: 1, active: true, origin: 'user', created_at: null, updated_at: null,
    };
    const concepts = [{ id: 1, org: 1, ent: 10, code: 'RTE_COMPRAS', applies_to: 'purchase', type: 'retefuente', account_code: null as string | null }];
    const r = replayWithholding(parsed, chart, concepts, [mapping], new Map([[1, 'ORGANIZATION']]), new Map());
    expect(r.filled.size).toBe(0);
    expect(r.skipped.get('merchant_mapping_governs')).toBe(1);
  });

  it('creates 2895 then 289590 once per chart that lacks them', () => {
    const chart = new Chart();
    chart.add(acc(1, '28', 'Otros Pasivos', { accepts: false }));
    chart.add(acc(2, '28', 'Otros Pasivos', { ent: 11, accepts: false }));
    chart.add(acc(3, '2895', 'Diversos', { ent: 11, accepts: false, parent_id: 2 }));
    chart.add(acc(4, '289590', 'Partidas por Clasificar', { ent: 11, parent_id: 3 }));
    expect(replaySuspense(chart)).toEqual({ created2895: 1, created289590: 1 });
    // Second run is a no-op (idempotent).
    expect(replaySuspense(chart)).toEqual({ created2895: 0, created289590: 0 });
  });
});

const migrationSql = (name: string) =>
  readFileSync(join(__dirname, '../../../../prisma/migrations', name, 'migration.sql'), 'utf8');
const withoutComments = (text: string) =>
  text
    .split('\n')
    .filter((line) => !line.trim().startsWith('--'))
    .join('\n');

describe('accounting-system-meaning-dry-run: 20270310085000 (defaults to auxiliaries)', () => {
  const parsed = parseMigration(migrationSql('20270310085000_account_mapping_defaults_to_auxiliaries'));

  it('parses the step 1b table: 80 auxiliary codes (the header figure) and the 27 clash codes', () => {
    const codes = parsed.aux.map((t) => t[0]);
    expect(codes).toHaveLength(80);
    expect(new Set(codes).size).toBe(80);
    expect(parsed.clash).toHaveLength(27);
    expect(parsed.clash.map((t) => t[0])).toContain('231505');
  });

  it('231505 is created by step 1b (protected by the clash table) and the parents are 1320, 37 and 3705', () => {
    const codes = new Set(parsed.aux.map((t) => t[0]));
    expect(codes.has('231505')).toBe(true);
    expect(parsed.parents.flatMap((p) => p.accounts.map((a) => a[0])).sort()).toEqual(['1320', '37', '3705']);
  });
});

describe('accounting-system-meaning-dry-run: 20270312110000 (withholding concept account origin)', () => {
  const sql = migrationSql('20270312110000_withholding_concept_account_origin');

  it('changes no row: the dry-run has nothing to replay for it (schema and CHECK only)', () => {
    const body = withoutComments(sql);
    expect(body).not.toMatch(/\b(INSERT|UPDATE|DELETE|TRUNCATE|DROP)\b/i);
    expect(body).toContain('ADD COLUMN IF NOT EXISTS account_origin');
    expect(body).toContain("CHECK (account_origin IN ('user', 'system'))");
  });
});
