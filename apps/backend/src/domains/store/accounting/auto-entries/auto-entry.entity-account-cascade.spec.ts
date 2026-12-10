import { AutoEntryService } from './auto-entry.service';
import { DEFAULT_ACCOUNT_MAPPINGS } from '../account-mappings/account-mapping.service';

/**
 * C5/C6 — one cascade for every entity with its own account:
 *   entity account (active auxiliary of the right class) > mapping
 *   (store → organization → system default).
 *
 * Covered here:
 *   - fixed-asset category → depreciation and disposal entries;
 *   - product category → invoiced revenue, after variant and product
 *     (line snapshot > variant > product > category > mapping).
 */
describe('AutoEntryService · cascada de cuentas por entidad (C5/C6)', () => {
  const POSTABLE: Record<string, string> = {
    '159220': '1',
    '516020': '5',
    '413505': '4',
    '413510': '4',
    '413515': '4',
  };

  const build = (opts: {
    asset_category?: { depreciation_account_code: string | null; expense_account_code: string | null } | null;
    invoice_items?: any[];
  }) => {
    const chart_of_accounts = {
      findFirst: jest.fn(async ({ where }: any) =>
        POSTABLE[where.code]
          ? { id: 1, code: where.code, name: where.code, is_active: true, accepts_entries: true }
          : null,
      ),
    };
    const db = {
      chart_of_accounts,
      fixed_assets: {
        findFirst: jest.fn().mockResolvedValue(
          opts.asset_category === undefined ? null : { category: opts.asset_category },
        ),
      },
      invoice_items: { findMany: jest.fn().mockResolvedValue(opts.invoice_items ?? []) },
    };
    const prisma = { withoutScope: () => db, chart_of_accounts };
    const mapping = {
      getMapping: jest.fn(async (_o: number, key: string) => {
        const code = DEFAULT_ACCOUNT_MAPPINGS[key]?.code;
        return code ? { account_code: code, source: 'default' } : null;
      }),
    };
    const service = new AutoEntryService(
      prisma as any,
      mapping as any,
      { resolveAccountingEntityForFiscal: jest.fn() } as any,
      {
        isAreaEnabled: jest.fn().mockResolvedValue(true),
        isSubflowEnabled: jest.fn().mockResolvedValue(true),
      } as any,
      { recordFailure: jest.fn(), recordSkip: jest.fn() } as any,
    );
    const create = jest
      .spyOn(service, 'createAutoEntry')
      .mockResolvedValue({ id: 1 } as any);
    return { service, create, db };
  };

  const sum = (lines: any[], side: 'debit_amount' | 'credit_amount') =>
    lines.filter(Boolean).reduce((s, l) => s + l[side], 0);

  describe('categoría de activo fijo', () => {
    const dep = { asset_id: 9, asset_number: 'AF-9', organization_id: 1, store_id: 2, amount: 50000, period_date: new Date('2026-11-30') };

    it('la depreciación usa las cuentas de la categoría', async () => {
      const { service, create } = build({
        asset_category: { depreciation_account_code: '159220', expense_account_code: '516020' },
      });
      await service.onDepreciationPosted(dep);
      const { lines } = create.mock.calls[0][0] as any;
      expect(lines.map((l: any) => l.account_code)).toEqual(['516020', '159220']);
      expect(sum(lines, 'debit_amount')).toBe(sum(lines, 'credit_amount'));
    });

    it('sin cuentas en la categoría (o sin categoría) usa el mapeo: 516010 / 159210', async () => {
      for (const asset_category of [
        { depreciation_account_code: null, expense_account_code: null },
        null,
      ]) {
        const { service, create } = build({ asset_category });
        await service.onDepreciationPosted(dep);
        const { lines } = create.mock.calls[0][0] as any;
        expect(lines.map((l: any) => l.account_code)).toEqual(['516010', '159210']);
      }
    });

    it('una cuenta de categoría de agrupación cae al mapeo y el asiento no se pierde', async () => {
      const { service, create } = build({
        asset_category: { depreciation_account_code: '1592', expense_account_code: '5160' },
      });
      await service.onDepreciationPosted(dep);
      const { lines } = create.mock.calls[0][0] as any;
      expect(lines.map((l: any) => l.account_code)).toEqual(['516010', '159210']);
    });

    it('la baja reversa la depreciación acumulada en la cuenta de la categoría', async () => {
      const { service, create } = build({
        asset_category: { depreciation_account_code: '159220', expense_account_code: '516020' },
      });
      await service.onFixedAssetDisposed({
        asset_id: 9,
        asset_number: 'AF-9',
        organization_id: 1,
        store_id: 2,
        acquisition_cost: 1000000,
        accumulated_depreciation: 400000,
        disposal_amount: 0,
        book_value: 600000,
        gain_loss: -600000,
      });
      const { lines } = create.mock.calls[0][0] as any;
      const reversal = lines.find((l: any) => l?.description?.startsWith('Dep. acumulada baja'));
      expect(reversal).toMatchObject({ account_code: '159220', debit_amount: 400000 });
      expect(sum(lines, 'debit_amount')).toBe(sum(lines, 'credit_amount'));
    });
  });

  describe('categoría de producto en el ingreso facturado', () => {
    const item = (id: number, total: number, accounts: {
      line?: string | null; variant?: string | null; product?: string | null; categories?: (string | null)[];
    }) => ({
      id,
      total_amount: total,
      tax_amount: 0,
      account_code: accounts.line ?? null,
      product_variant: accounts.variant !== undefined ? { account_code: accounts.variant } : null,
      product: {
        account_code: accounts.product ?? null,
        product_categories: (accounts.categories ?? []).map((account_code) => ({
          categories: { account_code },
        })),
      },
    });

    const revenue = async (items: any[]) => {
      const { service } = build({ invoice_items: items });
      return (service as any).resolveInvoiceRevenueLines({
        organization_id: 1,
        store_id: 2,
        invoice_id: 77,
        revenue_total: items.reduce((s, i) => s + i.total_amount, 0),
        default_mapping_key: 'invoice.validated.revenue',
        label: 'Ingresos',
      });
    };

    it('variante > producto > categoría > mapeo', async () => {
      const lines = (await revenue([
        item(1, 100, { categories: ['413510'] }),
        item(2, 200, { product: '413515', categories: ['413510'] }),
        item(3, 300, { variant: '413505', product: '413515', categories: ['413510'] }),
        item(4, 400, {}),
      ])).filter(Boolean);
      const by_code = Object.fromEntries(lines.map((l: any) => [l.account_code, l.credit_amount]));
      // 413505 is also the default mapping: the variant line and the plain line share it.
      expect(by_code).toEqual({ '413510': 100, '413515': 200, '413505': 700 });
    });

    it('con varias categorías gana la primera que declara cuenta', async () => {
      const lines = (await revenue([item(1, 100, { categories: [null, '413510', '413515'] })])).filter(Boolean);
      expect(lines).toEqual([expect.objectContaining({ account_code: '413510', credit_amount: 100 })]);
    });

    it('una cuenta de categoría no contabilizable cae al ingreso por defecto', async () => {
      const lines = (await revenue([item(1, 100, { categories: ['4135'] })])).filter(Boolean);
      expect(lines).toEqual([expect.objectContaining({ account_code: '413505', credit_amount: 100 })]);
    });
  });
});
