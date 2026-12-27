import { RequestContextService } from '../../../../common/context/request-context.service';
import { matchesWhere } from '../../../../testing/prisma-where-matcher';
import {
  applyMigration,
  readMigrationSql,
  UniqueKey,
  uniqueViolation,
} from '../../../../testing/migration-unique-keys';
import { FixedAssetsService } from './fixed-assets.service';

/**
 * Como dueño de una organización con varias tiendas, quiero que el número de
 * mis activos fijos (FA-AAAA-NNNNNN) siga mi modo fiscal: en modo POR TIENDA
 * cada tienda lleva su propio consecutivo; en modo ORGANIZACIÓN (una sola
 * contabilidad) todas las tiendas comparten un único consecutivo sin repetir.
 *
 * The fake applies the unique keys left by the real migrations (legacy
 * organization key, then the per-store keys of 20270306090100), and the
 * scoped client sees what store-visibility gives a store for fixed_assets:
 * its own assets plus the organization's (store_id NULL).
 */
const LEGACY_KEYS: UniqueKey[] = applyMigration(
  [],
  readMigrationSql('20260323050104_add_advanced_accounting_modules'),
);
const KEYS_AFTER_FIX = applyMigration(
  LEGACY_KEYS,
  readMigrationSql('20270306090100_drop_legacy_org_unique_indexes'),
);

const ORG = 33;
const YEAR = new Date().getFullYear();
const fa = (n: number) => `FA-${YEAR}-${String(n).padStart(6, '0')}`;

type Row = Record<string, any>;

function build(fiscal_scope: 'STORE' | 'ORGANIZATION', keys = KEYS_AFTER_FIX) {
  const rows: Row[] = [];
  let seq = 0;
  const findFirst = (visible: (r: Row) => boolean) =>
    async ({ where }: Row) =>
      rows
        .filter((r) => visible(r) && matchesWhere(r, where))
        .sort((a, b) => (a.asset_number < b.asset_number ? 1 : -1))[0] ?? null;
  const storeVisible = (r: Row) => {
    const store_id = RequestContextService.getContext()?.store_id;
    return r.organization_id === ORG && (r.store_id === store_id || r.store_id === null);
  };
  const unscoped = { fixed_assets: { findFirst: findFirst(() => true) } };
  const prisma: any = {
    withoutScope: () => unscoped,
    fixed_assets: {
      findFirst: findFirst(storeVisible),
      create: async ({ data }: Row) => {
        const row = { id: ++seq, ...data };
        const violated = uniqueViolation(keys, 'fixed_assets', rows, row);
        if (violated) {
          throw Object.assign(
            new Error(`Unique constraint failed on the constraint: \`${violated.name}\``),
            { code: 'P2002' },
          );
        }
        rows.push(row);
        return row;
      },
    },
  };
  const fiscal = { getFiscalScope: jest.fn().mockResolvedValue(fiscal_scope) };
  const service = new FixedAssetsService(prisma, {} as any, { emit: jest.fn() } as any, fiscal as any, {} as any);
  const createIn = (store_id: number) =>
    RequestContextService.run(
      { organization_id: ORG, store_id, user_id: 9, app_type: 'STORE_ADMIN' } as any,
      () =>
        service.create({
          name: 'Equipo',
          acquisition_date: `${YEAR}-01-10`,
          acquisition_cost: 1000,
          salvage_value: 0,
          useful_life_months: 12,
          depreciation_method: 'straight_line',
        } as any),
    );
  return { rows, createIn, fiscal };
}

describe('FixedAssetsService.create — asset number per fiscal mode', () => {
  describe('fiscal STORE (each store keeps its own books)', () => {
    it('two stores of the same organization each get FA-YYYY-000001', async () => {
      const { createIn } = build('STORE');
      const a = await createIn(67);
      const b = await createIn(63);
      expect(a.asset_number).toBe(fa(1));
      expect(b.asset_number).toBe(fa(1));
      expect(a.store_id).toBe(67);
      expect(b.store_id).toBe(63);
    });

    it('the same store continues its own sequence', async () => {
      const { createIn } = build('STORE');
      await createIn(67);
      await createIn(63);
      const next = await createIn(67);
      expect(next.asset_number).toBe(fa(2));
    });

    it('with the legacy organization key (before the fix) the second store fails', async () => {
      const { createIn, rows } = build('STORE', LEGACY_KEYS);
      await createIn(67);
      await expect(createIn(63)).rejects.toThrow(
        'fixed_assets_organization_id_asset_number_key',
      );
      expect(rows).toHaveLength(1);
    });
  });

  describe('fiscal ORGANIZATION (one set of books for the whole organization)', () => {
    it('two stores share one continuous sequence: 000001, 000002, 000003', async () => {
      const { createIn, rows, fiscal } = build('ORGANIZATION');
      const a = await createIn(67);
      const b = await createIn(63);
      const c = await createIn(67);
      expect([a, b, c].map((r) => r.asset_number)).toEqual([fa(1), fa(2), fa(3)]);
      expect(new Set(rows.map((r) => r.asset_number)).size).toBe(3);
      expect(fiscal.getFiscalScope).toHaveBeenCalledWith(ORG);
    });

    it('never reads another organization’s numbers', async () => {
      const { createIn, rows } = build('ORGANIZATION');
      rows.push({ id: 999, organization_id: 34, store_id: 5, asset_number: fa(7) });
      const a = await createIn(67);
      expect(a.asset_number).toBe(fa(1));
    });
  });
});
