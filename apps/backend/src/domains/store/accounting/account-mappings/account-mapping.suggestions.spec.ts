import { AccountMappingService } from './account-mapping.service';
import { DEFAULT_ACCOUNT_MAPPINGS } from '../../../../common/services/data/default-account-mappings.data';
import { getColombiaPucAccounts } from '../../../../common/services/data/colombia-puc.data';
import {
  COST_OF_SALES_KEYS,
  INDUSTRY_ACCOUNT_PRESETS,
  SALES_REVENUE_KEYS,
  pickPresetIndustry,
} from '../../../../common/services/data/industry-account-presets.data';

/**
 * C3 — the setup wizard proposes the accounts that fit the store's type of
 * business: system defaults plus revenue / cost of sales of its activity.
 * Only active auxiliaries of the store's PUC are proposed; nothing is saved.
 */
describe('AccountMappingService.getIndustrySuggestions (C3)', () => {
  const puc = getColombiaPucAccounts();

  function build(industries: string[], fiscal_scope: 'STORE' | 'ORGANIZATION' = 'STORE') {
    const chart = puc
      .filter((a) => a.accepts_entries)
      .map((a, i) => ({ id: i + 1, code: a.code, name: a.name }));
    const base = {
      stores: {
        findFirst: jest.fn().mockResolvedValue({ id: 3, industries }),
        findMany: jest.fn().mockResolvedValue([{ id: 3 }]),
      },
      chart_of_accounts: {
        findMany: jest.fn(async ({ where }: any) =>
          chart.filter((a) => where.code.in.includes(a.code)),
        ),
      },
      accounting_account_mappings: { create: jest.fn(), update: jest.fn() },
      $transaction: jest.fn(),
    };
    const prisma: any = { withoutScope: () => base };
    const fiscalScope: any = {
      requireFiscalScope: jest.fn().mockResolvedValue(fiscal_scope),
      resolveAccountingEntityForFiscal: jest.fn().mockResolvedValue({ id: 25 }),
    };
    const service = new AccountMappingService(
      prisma,
      {} as any,
      { keys: jest.fn(), del: jest.fn() } as any,
      fiscalScope,
    );
    return { service, base };
  }

  it('restaurante: ingreso 414010 y costo 614010, el resto con los defaults', async () => {
    const { service, base } = build(['retail', 'restaurant']);
    const result = await service.getIndustrySuggestions(1, 3);
    const by_key = new Map(result.items.map((i) => [i.mapping_key, i]));

    expect(result.industry).toBe('restaurant');
    expect(result.industry_label).toBe('Restaurante');
    for (const key of SALES_REVENUE_KEYS) {
      expect(by_key.get(key)).toMatchObject({ account_code: '414010', differs_from_default: true });
    }
    for (const key of COST_OF_SALES_KEYS) {
      expect(by_key.get(key)).toMatchObject({ account_code: '614010', differs_from_default: true });
    }
    expect(by_key.get('expense.approved.expense')).toMatchObject({
      account_code: '519595',
      differs_from_default: false,
    });
    expect(result.items).toHaveLength(Object.keys(DEFAULT_ACCOUNT_MAPPINGS).length);
    // Only active auxiliaries of the store's accounting entity are proposed.
    expect(base.chart_of_accounts.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          accounting_entity_id: 25,
          is_active: true,
          accepts_entries: true,
        }),
      }),
    );
    // Read-only: nothing is written.
    expect(base.accounting_account_mappings.create).not.toHaveBeenCalled();
    expect(base.$transaction).not.toHaveBeenCalled();
  });

  it('r4 H5: manufactura propone las auxiliares genéricas de 4120 y 6120, no las de comercio', async () => {
    const { service } = build(['manufacturing']);
    const result = await service.getIndustrySuggestions(1, 3);
    const by_key = new Map(result.items.map((i) => [i.mapping_key, i]));

    expect(result.industry).toBe('manufacturing');
    for (const key of SALES_REVENUE_KEYS) {
      expect(by_key.get(key)).toMatchObject({ account_code: '412095', differs_from_default: true });
    }
    for (const key of COST_OF_SALES_KEYS) {
      expect(by_key.get(key)).toMatchObject({ account_code: '612095', differs_from_default: true });
    }
    const byCode = new Map(puc.map((a) => [a.code, a]));
    expect(byCode.get('412095')).toMatchObject({ parent_code: '4120', accepts_entries: true });
    expect(byCode.get('612095')).toMatchObject({ parent_code: '6120', accepts_entries: true });
  });

  it('comercio puro: la propuesta es igual a los defaults', async () => {
    const { service } = build(['retail']);
    const result = await service.getIndustrySuggestions(1, 3);
    expect(result.industry).toBe('retail');
    expect(result.items.every((i) => !i.differs_from_default)).toBe(true);
  });

  it('una cuenta propuesta que no existe en el PUC de la tienda no se propone', async () => {
    const { service, base } = build(['hospitality']);
    base.chart_of_accounts.findMany.mockResolvedValueOnce([]);
    const result = await service.getIndustrySuggestions(1, 3);
    expect(result.items).toEqual([]);
  });

  it('r8 H4: sin ninguna cuenta propuesta en el PUC de la contabilidad, avisa en vez de ocultar la propuesta', async () => {
    const { service, base } = build(['retail']);
    base.chart_of_accounts.findMany.mockResolvedValueOnce([]);
    const result = await service.getIndustrySuggestions(1, 3);
    expect(result.items).toEqual([]);
    expect(result.notice).toContain('no tiene las subcuentas auxiliares que se proponen');
    // Only accounts of the entity the save path accepts are proposed.
    expect(base.chart_of_accounts.findMany.mock.calls[0][0].where.accounting_entity_id).toBe(25);
  });

  it('r8 H4: con cuentas propuestas no agrega el aviso', async () => {
    const { service } = build(['retail']);
    const result = await service.getIndustrySuggestions(1, 3);
    expect(result.items.length).toBeGreaterThan(0);
    expect(result.notice).toBeUndefined();
  });

  it('cada propuesta por industria es una auxiliar del PUC estándar', () => {
    const postable = new Set(puc.filter((a) => a.accepts_entries).map((a) => a.code));
    for (const preset of Object.values(INDUSTRY_ACCOUNT_PRESETS)) {
      expect(postable.has(preset.revenue)).toBe(true);
      expect(postable.has(preset.cost_of_sales)).toBe(true);
    }
    for (const key of [...SALES_REVENUE_KEYS, ...COST_OF_SALES_KEYS]) {
      expect(DEFAULT_ACCOUNT_MAPPINGS[key]).toBeDefined();
    }
  });

  it('H10: contabilidad consolidada con tiendas de distinto tipo propone las cuentas generales y avisa', async () => {
    const { service, base } = build([], 'ORGANIZATION');
    base.stores.findMany.mockResolvedValue([
      { industries: ['restaurant'] },
      { industries: ['retail'] },
    ]);
    const result = await service.getIndustrySuggestions(1);
    expect(result.industry).toBe('retail');
    expect(result.notice).toContain('tipos de negocio distintos');
    expect(result.items.every((i) => !i.differs_from_default)).toBe(true);
    expect(base.stores.findFirst).not.toHaveBeenCalled();
  });

  it('H10: contabilidad consolidada con todas las tiendas del mismo tipo propone ese tipo', async () => {
    const { service, base } = build([], 'ORGANIZATION');
    base.stores.findMany.mockResolvedValue([
      { industries: ['restaurant'] },
      { industries: ['retail', 'restaurant'] },
    ]);
    const result = await service.getIndustrySuggestions(1, 3);
    expect(result.industry).toBe('restaurant');
    expect(result.notice).toBeUndefined();
  });

  it('elige la primera industria que cambia las cuentas', () => {
    expect(pickPresetIndustry(['retail', 'hospitality', 'restaurant'])).toBe('hospitality');
    expect(pickPresetIndustry(['retail'])).toBe('retail');
    expect(pickPresetIndustry([])).toBe('retail');
    expect(pickPresetIndustry(undefined)).toBe('retail');
  });
});
