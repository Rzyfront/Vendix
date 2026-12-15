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
    '152805': '1',
    '516020': '5',
    '413505': '4',
    '413510': '4',
    '413515': '4',
  };

  const build = (opts: {
    asset_category?: {
      depreciation_account_code: string | null;
      expense_account_code: string | null;
      asset_account_code?: string | null;
    } | null;
    invoice_items?: any[];
    /** Credit lines of the asset's depreciation entries (account → amount). */
    depreciation_ledger?: Record<string, number>;
    /** r9 H2: names of a code in the organization's charts (default: one). */
    org_names?: Record<string, string[]>;
  }) => {
    const chart_of_accounts = {
      findMany: jest.fn(async ({ where }: any) =>
        (opts.org_names?.[where.code] ?? (POSTABLE[where.code] ? [where.code] : [])).map((name, i) => ({
          name,
          accounting_entity: { name: `Tienda ${i + 1}` },
        })),
      ),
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
      depreciation_entries: { findMany: jest.fn().mockResolvedValue([{ id: 31 }, { id: 32 }]) },
      accounting_entry_lines: {
        findMany: jest.fn(async () =>
          Object.entries(opts.depreciation_ledger ?? {}).map(([code, amount]) => ({
            debit_amount: 0,
            credit_amount: amount,
            account: { code },
          })),
        ),
      },
    };
    const prisma = { withoutScope: () => db, chart_of_accounts };
    const mapping = {
      resolveForPosting: jest.fn(async (_o: number, key: string) => {
        const code = DEFAULT_ACCOUNT_MAPPINGS[key]?.code;
        return code ? { account_code: code, source: 'default' } : null;
      }),
    };
    const service = new AutoEntryService(
      prisma as any,
      mapping as any,
      { resolveAccountingEntityForFiscal: jest.fn().mockResolvedValue({ id: 10 }) } as any,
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

    /**
     * r9 H2 — Como contador, quiero que la depreciación de una categoría de
     * activo fijo (compartida por la organización) no vaya a la 159220 de un
     * plan que, después de guardar la categoría, la nombró distinto: va al
     * mapeo y la otra cuenta de la categoría se conserva.
     */
    it('r9 H2: una cuenta de la categoría con otro nombre en otro plan cae al mapeo', async () => {
      const { service, create } = build({
        asset_category: { depreciation_account_code: '159220', expense_account_code: '516020' },
        org_names: { '159220': ['Depreciación acumulada de equipo', 'Agotamiento acumulado'] },
      });
      await service.onDepreciationPosted(dep);
      const { lines } = create.mock.calls[0][0] as any;
      expect(lines.map((l: any) => l.account_code)).toEqual(['516020', '159210']);
      expect(sum(lines, 'debit_amount')).toBe(sum(lines, 'credit_amount'));
    });

    it('r8 H3: el activo se lee dentro de la organización del evento', async () => {
      const { service, db } = build({
        asset_category: { depreciation_account_code: '159220', expense_account_code: null },
      });
      await service.onDepreciationPosted(dep);
      expect(db.fixed_assets.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: 9, organization_id: 1 } }),
      );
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

    /**
     * S12 — Como contador, quiero que la baja de un activo acredite el costo
     * en la cuenta del activo de su categoría (p. ej. 152805 equipo de
     * transporte) y no siempre en la del mapeo, para que el saldo de 15xx
     * quede en cero en la cuenta donde se registró la compra.
     */
    const disposeAf9 = (service: AutoEntryService) =>
      service.onFixedAssetDisposed({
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

    it('S12: la baja acredita el costo en la cuenta del activo de la categoría', async () => {
      const { service, create } = build({
        asset_category: {
          depreciation_account_code: '159220',
          expense_account_code: '516020',
          asset_account_code: '152805',
        },
      });
      await disposeAf9(service);
      const { lines } = create.mock.calls[0][0] as any;
      const cost = lines.find((l: any) => l?.description === 'Baja activo AF-9');
      expect(cost).toMatchObject({ account_code: '152805', debit_amount: 0, credit_amount: 1000000 });
      expect(sum(lines, 'debit_amount')).toBe(sum(lines, 'credit_amount'));
    });

    it('S12: sin cuenta del activo en la categoría (o fuera de 15xx) la baja usa el mapeo', async () => {
      for (const asset_account_code of [null, '159220']) {
        const { service, create } = build({
          asset_category: {
            depreciation_account_code: '159220',
            expense_account_code: '516020',
            asset_account_code,
          },
        });
        await disposeAf9(service);
        const { lines } = create.mock.calls[0][0] as any;
        const cost = lines.find((l: any) => l?.description === 'Baja activo AF-9');
        expect(cost).toMatchObject({
          account_code: DEFAULT_ACCOUNT_MAPPINGS['disposal.fixed_asset.asset_cost'].code,
          credit_amount: 1000000,
        });
      }
    });

    it('H2: la baja reversa la depreciación por cuenta según el mayor del activo, aunque la categoría cambió', async () => {
      // 3 años depreciados contra el mapeo (159210) y luego la categoría pasó a 159220.
      const { service, create, db } = build({
        asset_category: { depreciation_account_code: '159220', expense_account_code: '516020' },
        depreciation_ledger: { '159210': 300000, '159220': 100000 },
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
      const reversal = lines.filter((l: any) => l?.description?.startsWith('Dep. acumulada baja'));
      expect(reversal).toEqual([
        expect.objectContaining({ account_code: '159210', debit_amount: 300000, credit_amount: 0 }),
        expect.objectContaining({ account_code: '159220', debit_amount: 100000, credit_amount: 0 }),
      ]);
      expect(sum(lines, 'debit_amount')).toBe(sum(lines, 'credit_amount'));
      expect(db.accounting_entry_lines.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            credit_amount: { gt: 0 },
            entry: expect.objectContaining({
              OR: [
                { source_type: 'depreciation.monthly', source_id: 9 },
                { source_type: 'depreciation.period', source_id: { in: [31, 32] } },
              ],
            }),
          }),
        }),
      );
    });

    it('H2: lo que el mayor no cubre (historia previa) sigue la cascada y el asiento cuadra', async () => {
      const { service, create } = build({
        asset_category: { depreciation_account_code: '159220', expense_account_code: '516020' },
        depreciation_ledger: { '159210': 150000 },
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
      const reversal = lines.filter((l: any) => l?.description?.startsWith('Dep. acumulada baja'));
      expect(reversal.map((l: any) => [l.account_code, l.debit_amount])).toEqual([
        ['159210', 150000],
        ['159220', 250000],
      ]);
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
      const by_code: Record<string, number> = {};
      for (const l of lines as any[]) by_code[l.account_code] = (by_code[l.account_code] ?? 0) + l.credit_amount;
      expect(by_code).toEqual({ '413510': 100, '413515': 200, '413505': 700 });
      // r2 H4: 413505 is also the default mapping, but the variant chose it:
      // its own line (no mapping meta, never re-judged by the system meaning);
      // the plain line is the mapping default.
      const on_default = (lines as any[]).filter((l) => l.account_code === '413505');
      expect(on_default).toEqual([
        expect.objectContaining({ credit_amount: 400, mapping: expect.objectContaining({ key: 'invoice.validated.revenue' }) }),
        expect.objectContaining({ credit_amount: 300, description: 'Ingresos (413505)' }),
      ]);
      expect(on_default[1].mapping).toBeUndefined();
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
