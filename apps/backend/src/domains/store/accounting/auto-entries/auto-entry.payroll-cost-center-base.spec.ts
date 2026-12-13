import { AutoEntryService } from './auto-entry.service';
import { DEFAULT_ACCOUNT_MAPPINGS } from '../account-mappings/account-mapping.service';

/**
 * The payroll expense is resolved per cost center (`<base>.<cost_center>`),
 * but every variant has a system default, so the base key («Gastos de
 * Personal») edited in Mapeos or in the wizard was never read. The variant
 * wins only when it has its own row (store or organization); otherwise a
 * merchant row on the base key is used; with no row at all, the variant
 * default stays. A row the merchant chose (origin user) beats a system
 * proposal row (the published wizard saved one per key and store).
 */
describe('AutoEntryService · nómina por centro de costo respeta la clave base remapeada', () => {
  const BASE = 'payroll.approved.payroll_expense';

  type Row = string | { code: string; origin: 'user' | 'system' };
  const build = (rows: Record<string, Row>) => {
    const resolveForPosting = jest.fn(async (_org: number, key: string) => {
      const row = rows[key];
      if (row) {
        return typeof row === 'string'
          ? { account_code: row, source: 'store', origin: 'user' }
          : { account_code: row.code, source: 'store', origin: row.origin };
      }
      const def = DEFAULT_ACCOUNT_MAPPINGS[key];
      return def
        ? { account_code: def.code, source: 'default', origin: 'system' }
        : null;
    });
    const service = new AutoEntryService(
      {} as any,
      { resolveForPosting, configuredMapping: resolveForPosting } as any,
      {} as any,
      {} as any,
      { recordFailure: jest.fn() } as any,
    );
    const line = (cost_center: string) =>
      (service as any).resolvePayrollCostCenterLine(
        1,
        BASE,
        cost_center,
        'Devengado nómina',
        100_000,
        0,
        2,
      );
    return { line };
  };

  it('base remapped to an administration account: administrative follows it, sales and operational keep their own class', async () => {
    const { line } = build({ [BASE]: '510503' });
    expect(await line('administrative')).toEqual(
      expect.objectContaining({
        account_code: '510503',
        debit_amount: 100_000,
        mapping: { key: BASE, origin: 'user' },
      }),
    );
    for (const cc of ['sales', 'operational']) {
      expect(await line(cc)).toEqual(
        expect.objectContaining({
          account_code: DEFAULT_ACCOUNT_MAPPINGS[`${BASE}.${cc}`].code,
          mapping: { key: `${BASE}.${cc}`, origin: 'system' },
        }),
      );
    }
  });

  it('base remapped within the cost center class (52xx / 72xx) is followed there', async () => {
    const sales = build({ [BASE]: '520510' });
    expect(await sales.line('sales')).toEqual(
      expect.objectContaining({ account_code: '520510', mapping: { key: BASE, origin: 'user' } }),
    );
    const ops = build({ [BASE]: '720510' });
    expect(await ops.line('operational')).toEqual(
      expect.objectContaining({ account_code: '720510', mapping: { key: BASE, origin: 'user' } }),
    );
    expect((await ops.line('sales')).account_code).toBe(
      DEFAULT_ACCOUNT_MAPPINGS[`${BASE}.sales`].code,
    );
  });

  it('variant with its own row wins over the remapped base', async () => {
    const { line } = build({
      [BASE]: '510503',
      [`${BASE}.sales`]: '520503',
    });
    expect(await line('sales')).toEqual(
      expect.objectContaining({
        account_code: '520503',
        mapping: { key: `${BASE}.sales`, origin: 'user' },
      }),
    );
    expect((await line('administrative')).account_code).toBe('510503');
  });

  it('a merchant base row of the same class beats a system proposal row on the variant', async () => {
    const { line } = build({
      [BASE]: '520510',
      [`${BASE}.sales`]: { code: '520506', origin: 'system' },
    });
    expect(await line('sales')).toEqual(
      expect.objectContaining({
        account_code: '520510',
        mapping: { key: BASE, origin: 'user' },
      }),
    );
  });

  it('with system rows on both keys the variant still wins', async () => {
    const { line } = build({
      [BASE]: { code: '510506', origin: 'system' },
      [`${BASE}.sales`]: { code: '520506', origin: 'system' },
    });
    expect((await line('sales')).account_code).toBe('520506');
  });

  it('no row on either key: keeps the cost center default', async () => {
    const { line } = build({});
    expect((await line('sales')).account_code).toBe(
      DEFAULT_ACCOUNT_MAPPINGS[`${BASE}.sales`].code,
    );
    expect((await line('operational')).account_code).toBe(
      DEFAULT_ACCOUNT_MAPPINGS[`${BASE}.operational`].code,
    );
    expect((await line('')).mapping.key).toBe(`${BASE}.administrative`);
  });
});
