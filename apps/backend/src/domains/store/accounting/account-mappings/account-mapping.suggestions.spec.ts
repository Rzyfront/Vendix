import { matchesWhere } from '../../../../testing/prisma-where-matcher';
import { AccountMappingService } from './account-mapping.service';
import {
  DEFAULT_ACCOUNT_MAPPINGS,
  mappingKeysForOrganization,
} from '../../../../common/services/data/default-account-mappings.data';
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

  function build(
    industries: string[],
    fiscal_scope: 'STORE' | 'ORGANIZATION' = 'STORE',
    is_platform = false,
  ) {
    const stored: any[] = [];
    const chart: any[] = puc
      .filter((a) => a.accepts_entries)
      .map((a, i) => ({
        id: i + 1,
        organization_id: 1,
        accounting_entity_id: 25,
        code: a.code,
        name: a.name,
        account_type: a.account_type,
        nature: a.nature,
        is_active: true,
        accepts_entries: true,
      }));
    const base = {
      platform_settings: { findUnique: jest.fn().mockResolvedValue(null) },
      organizations: {
        findUnique: jest.fn().mockResolvedValue({ is_platform }),
      },
      stores: {
        findFirst: jest.fn().mockResolvedValue({ id: 3, industries }),
        findMany: jest.fn().mockResolvedValue([{ id: 3 }]),
      },
      chart_of_accounts: {
        findMany: jest.fn(async ({ where }: any) =>
          chart.filter((a) => matchesWhere(a, where)),
        ),
      },
      accounting_account_mappings: {
        create: jest.fn(),
        update: jest.fn(),
        findMany: jest.fn(async () => stored),
      },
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
    return { service, base, chart, stored };
  }

  it('r11 H1/H8: plan importado con 414010 «Campamentos»: no se propone y queda «requiere tu elección»', async () => {
    const { service, chart, stored } = build(['restaurant']);
    chart.find((a) => a.code === '414010').name = 'Campamentos';
    // The row the wizard saved earlier now points to an account that means
    // something else in this plan: the engine cannot post there.
    stored.push({ mapping_key: 'invoice.validated.revenue', origin: 'system', account: { code: '414010' } });
    const result = await service.getIndustrySuggestions(1, 3);
    expect(result.items.find((i) => i.mapping_key === 'invoice.validated.revenue')).toBeUndefined();
    expect(result.requires_choice).toContainEqual({
      mapping_key: 'invoice.validated.revenue',
      proposed_code: '414010',
      reason_text: 'en tu plan, 414010 es «Campamentos»: no corresponde a este concepto',
    });
  });

  it('una cuenta heredada sin entidad que el guardado acepta se propone igual', async () => {
    const { service, chart } = build(['retail']);
    chart.find((a) => a.code === '519595').accounting_entity_id = null;
    const result = await service.getIndustrySuggestions(1, 3);
    expect(result.items.find((i) => i.mapping_key === 'expense.approved.expense')).toMatchObject({
      account_code: '519595',
    });
    expect(result.requires_choice.find((c) => c.mapping_key === 'expense.approved.expense')).toBeUndefined();
  });

  it('sin fila guardada, el default que sí sirve tampoco queda en «requiere tu elección»', async () => {
    const { service, chart } = build(['restaurant']);
    chart.find((a) => a.code === '414010').name = 'Campamentos';
    const result = await service.getIndustrySuggestions(1, 3);
    expect(result.requires_choice.find((c) => c.mapping_key === 'invoice.validated.revenue')).toBeUndefined();
  });

  it('una fila del comercio en estado ok no queda en «requiere tu elección» aunque la propuesta no encaje', async () => {
    const { service, chart, stored } = build(['restaurant']);
    chart.find((a) => a.code === '414010').name = 'Campamentos';
    chart.push({ ...chart[0], id: 9001, code: '414599', name: 'Otros ingresos del restaurante', account_type: 'revenue', nature: 'credit' });
    stored.push({
      mapping_key: 'invoice.validated.revenue',
      origin: 'user',
      account: { code: '414599' },
    });
    const result = await service.getIndustrySuggestions(1, 3);
    expect(result.requires_choice.find((c) => c.mapping_key === 'invoice.validated.revenue')).toBeUndefined();
  });

  it('S6: con una única equivalente del concepto en el plan, se propone la equivalente', async () => {
    const { service, chart } = build(['retail']);
    chart.find((a) => a.code === '510568').name = 'Aportes ARP';
    chart.push({ ...chart[0], id: 9999, code: '510590', name: 'Aportes EPS empleador', account_type: 'expense', nature: 'debit' });
    const result = await service.getIndustrySuggestions(1, 3);
    expect(result.items.find((i) => i.mapping_key === 'payroll.approved.health_employer')).toMatchObject({
      account_code: '510590',
      equivalent_of: '510568',
    });
  });

  it('r1 H1: plan 2650 — lo que propone el asistente es lo que contabiliza el motor tras guardarlo', async () => {
    const { service, chart } = build(['retail']);
    const rename: Record<string, string> = {
      '510568': 'Aportes a administradoras de riesgos profesionales, ARP',
      '510569': 'Aportes a entidades promotoras de salud, EPS',
      '510570': 'Aportes a fondos de pensiones y/o cesantías',
    };
    for (const a of chart) if (rename[a.code]) a.name = rename[a.code];
    const result = await service.getIndustrySuggestions(1, 3);
    const expected: Record<string, string> = {
      'payroll.approved.health_employer': '510569',
      'payroll.approved.pension_employer': '510570',
      'payroll.approved.arl_expense': '510568',
    };
    for (const [key, code] of Object.entries(expected)) {
      const item = result.items.find((i) => i.mapping_key === key);
      expect(item).toMatchObject({ account_code: code, differs_from_default: true });
      // «Continuar» lo guarda con origen sistema; la siguiente decisión del
      // motor (y de Mapeos) debe quedarse en la misma cuenta.
      const decision = await service.decideInPlan(1, 25, key, code, 'system');
      expect(decision.status).toBe('ok');
      expect(decision.account?.code).toBe(code);
    }
  });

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
    expect(result.items).toHaveLength(mappingKeysForOrganization(false).length);
    // The plan of the store's accounting entity is read (the resolver then
    // keeps only active auxiliaries with the expected meaning).
    expect(base.chart_of_accounts.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          OR: [{ accounting_entity_id: 25 }, { accounting_entity_id: null }],
        }),
      }),
    );
    expect(result.requires_choice).toEqual([]);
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
    base.chart_of_accounts.findMany.mockResolvedValue([]);
    const result = await service.getIndustrySuggestions(1, 3);
    expect(result.items).toEqual([]);
    expect(result.requires_choice.length).toBeGreaterThan(0);
  });

  it('r8 H4: sin ninguna cuenta propuesta en el PUC de la contabilidad, avisa en vez de ocultar la propuesta', async () => {
    const { service, base } = build(['retail']);
    base.chart_of_accounts.findMany.mockResolvedValue([]);
    const result = await service.getIndustrySuggestions(1, 3);
    expect(result.items).toEqual([]);
    expect(result.notice).toContain('no tiene las subcuentas auxiliares que se proponen');
    // Only accounts of the entity the save path accepts are proposed.
    expect(base.chart_of_accounts.findMany.mock.calls[0][0].where.OR).toContainEqual({
      accounting_entity_id: 25,
    });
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
  describe('L11/L12: the wizard proposes the same keys Mapeos and the coverage list', () => {
    it('plan 2650 de una organización normal: no propone saas_* ni autorretención de IVA', async () => {
      const { service, chart } = build(['retail']);
      // A 2650-type plan: the Vendix auxiliary names do not match.
      for (const a of chart) if (a.code.startsWith('4')) a.name = `Ingreso ${a.code}`;
      const result = await service.getIndustrySuggestions(1, 3);
      const keys = [
        ...result.items.map((i) => i.mapping_key),
        ...result.requires_choice.map((c) => c.mapping_key),
      ];
      expect(keys.filter((k) => k.startsWith('saas_'))).toEqual([]);
      expect(keys).not.toContain('withholding.self.reteiva_payable');
      expect(keys).not.toContain('withholding.self.reteiva_advance');
      expect(keys).toContain('invoice.validated.revenue');
    });

    it('la organización de plataforma sí recibe saas_*, y nunca la autorretención de IVA', async () => {
      const { service } = build(['retail'], 'STORE', true);
      const result = await service.getIndustrySuggestions(1, 3);
      const keys = [
        ...result.items.map((i) => i.mapping_key),
        ...result.requires_choice.map((c) => c.mapping_key),
      ];
      expect(keys.some((k) => k.startsWith('saas_'))).toBe(true);
      expect(keys).not.toContain('withholding.self.reteiva_payable');
    });

    it('/keys: el catálogo excluye saas_* y las llaves ocultas fuera de la plataforma', async () => {
      const { service } = build(['retail']);
      const normal = (await service.getMappingKeyCatalog(1)).map((e) => e.key);
      expect(normal.filter((k) => k.startsWith('saas_'))).toEqual([]);
      expect(normal).not.toContain('withholding.self.reteiva_payable');
      expect(normal).toContain('invoice.validated.revenue');
      const platform = build(['retail'], 'STORE', true);
      const keys = (await platform.service.getMappingKeyCatalog(1)).map((e) => e.key);
      expect(keys.some((k) => k.startsWith('saas_'))).toBe(true);
      expect(keys).not.toContain('withholding.self.reteiva_advance');
    });

    // QUI-1492: la cuenta del premio en saldo a favor solo aparece donde Vendix ofrece la tarjeta.
    it.each([
      ['apagada', { enabled: false, all_stores: true }, 1, false],
      ['para todas las tiendas', { enabled: true, all_stores: true }, 0, true],
      ['para una tienda de esta organización', { enabled: true, stores: [3] }, 1, true],
      ['para una tienda de otra organización', { enabled: true, stores: [9] }, 0, false],
    ])('/keys con la tarjeta de fidelidad %s', async (_name, value, own_stores, listed) => {
      const { service, base } = build(['retail']);
      base.platform_settings.findUnique.mockResolvedValue({ value });
      Object.assign(base.stores, { count: jest.fn().mockResolvedValue(own_stores) });
      const keys = (await service.getMappingKeyCatalog(1)).map((e) => e.key);
      expect(keys.includes('loyalty.credit_granted.expense')).toBe(listed);
      // Nunca cuenta para completar la configuración fiscal.
      expect(mappingKeysForOrganization(false)).not.toContain('loyalty.credit_granted.expense');
    });
  });
});
