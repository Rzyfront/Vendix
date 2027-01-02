import * as fs from 'fs';
import * as path from 'path';
import { CREATE_PERIOD } from '../adapters/accounting/accounting-table-reader';
import { IMPORT_TARGET_PERMISSIONS } from '../contracts/imports-contract';
import { VOID_ENTRIES, mayInBooks, organizationPairs, sharedLoadPermissions, storesSharingBooks } from './shared-books';

/**
 * Como dueño de varias tiendas con una sola contabilidad, quiero que solo quien
 * tiene permiso en la contabilidad de la organización pueda importar o deshacer
 * asientos en ella (odd/tasks/importador-universal.md §5.5, §6.6).
 */
const ENTRIES = ['organization:accounting:journal_entries:create', 'organization:accounting:journal_entries:post'];
const CHART = ['organization:accounting:chart_of_accounts:create', 'organization:accounting:chart_of_accounts:update'];
const scopeOf = (scope: 'STORE' | 'ORGANIZATION') => ({ getFiscalScope: jest.fn(async () => scope) }) as never;
const db = { stores: { count: jest.fn(async () => 4) } } as never;

describe('contabilidad de la organización: una sola regla de permisos', () => {
  it('cada permiso contable de tienda pide su par, y todos existen en el seed', () => {
    const { journal_entries, opening_balances, receivables_opening, payables_opening, chart_of_accounts } = IMPORT_TARGET_PERMISSIONS;
    const pairs = organizationPairs([
      ...[journal_entries, opening_balances, receivables_opening, payables_opening, chart_of_accounts].flatMap((p) => [...Object.values(p.load).flat(), ...(p.revert ?? [])]),
      CREATE_PERIOD,
      'store:imports:revert',
    ]);
    expect([...pairs].sort()).toEqual([...ENTRIES, ...CHART, 'organization:accounting:journal_entries:void', 'organization:accounting:fiscal_periods:create'].sort());
    const seed = fs.readFileSync(path.resolve(__dirname, '../../../../../prisma/seeds/permissions-roles.seed.ts'), 'utf8');
    for (const name of pairs) expect(seed).toContain(`name: '${name}'`);
  });

  it('libros compartidos: hacen falta los dos permisos; libros por tienda: basta el de la tienda', () => {
    const pair = 'organization:accounting:journal_entries:void';
    expect(mayInBooks([VOID_ENTRIES], VOID_ENTRIES, null)).toBe(true);
    expect(mayInBooks([VOID_ENTRIES], VOID_ENTRIES, 2)).toBe(false);
    expect(mayInBooks([pair], VOID_ENTRIES, 2)).toBe(false);
    expect(mayInBooks([VOID_ENTRIES, pair], VOID_ENTRIES, 2)).toBe(true);
    expect(mayInBooks('all', VOID_ENTRIES, 2)).toBe(true);
  });

  it('cargar asientos o saldos pide los pares solo cuando la contabilidad es de la organización', async () => {
    for (const target of ['journal_entries', 'opening_balances', 'receivables_opening', 'payables_opening'] as const) {
      expect((await sharedLoadPermissions(db, scopeOf('ORGANIZATION'), target, 1)).sort()).toEqual(ENTRIES);
      expect(await sharedLoadPermissions(db, scopeOf('STORE'), target, 1)).toEqual([]);
    }
    expect((await sharedLoadPermissions(db, scopeOf('ORGANIZATION'), 'chart_of_accounts', 1)).sort()).toEqual(CHART);
    expect(await sharedLoadPermissions(db, scopeOf('STORE'), 'chart_of_accounts', 1)).toEqual([]);
    expect([await storesSharingBooks(db, scopeOf('ORGANIZATION'), 1), await storesSharingBooks(db, scopeOf('STORE'), 1)]).toEqual([4, null]);
  });

  it('«afecta la contabilidad de N tiendas» no cuenta las inactivas, y el permiso se pide igual (u5-32)', async () => {
    const stores = [{ is_active: true }, { is_active: false }, { is_active: true }];
    const own = { stores: { count: jest.fn(async ({ where }: { where: { is_active?: boolean } }) => stores.filter((s) => where.is_active === undefined || s.is_active === where.is_active).length) } } as never;
    expect(await storesSharingBooks(own, scopeOf('ORGANIZATION'), 1)).toBe(2);
    expect((await sharedLoadPermissions(own, scopeOf('ORGANIZATION'), 'journal_entries', 1)).sort()).toEqual(ENTRIES);
  });
});
