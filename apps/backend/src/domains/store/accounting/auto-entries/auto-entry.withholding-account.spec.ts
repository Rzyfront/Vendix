import { AutoEntryService } from './auto-entry.service';
import { DEFAULT_ACCOUNT_MAPPINGS } from '../account-mappings/account-mapping.service';

/**
 * C2/C6 — a practiced withholding no longer posts to a code fixed in source
 * ('2365', a grouping account). Cascade: the withholding concept's own
 * account when it is an active auxiliary, otherwise the editable mapping
 * `withholding.practiced.<tipo>_payable`. The entry always balances.
 */
describe('AutoEntryService.onWithholdingApplied · cuenta de la retención (C2)', () => {
  const POSTABLE = new Set(['236515', '519595', '220505', '236525']);

  const build = () => {
    const chart_of_accounts = {
      findFirst: jest.fn(async ({ where }: any) => {
        if (where.accepts_entries && !POSTABLE.has(where.code)) return null;
        return where.code === '2365' || POSTABLE.has(where.code)
          ? { id: 1 }
          : null;
      }),
    };
    const mapping = {
      getMapping: jest.fn(async (_o: number, key: string) => {
        const code = DEFAULT_ACCOUNT_MAPPINGS[key]?.code;
        return code ? { account_code: code, source: 'default' } : null;
      }),
    };
    const service = new AutoEntryService(
      { chart_of_accounts } as any,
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
    return { service, create };
  };

  const event = (account_code?: string) => ({
    organization_id: 1,
    store_id: 2,
    invoice_id: 50,
    base_amount: 1000000,
    withholding_amount: 25000,
    net_amount: 975000,
    concept_name: 'Compras',
    supplier_name: 'Proveedor SAS',
    withholding_breakdown: [
      {
        withholding_type: 'retefuente',
        concept_code: 'RTE_COMPRAS',
        rate: 0.025,
        base: 1000000,
        amount: 25000,
        role: 'practiced',
        account_role: 'withholding.practiced.retefuente_payable',
        ...(account_code !== undefined && { account_code }),
      },
    ] as any,
  });

  const lines = (create: jest.SpyInstance) =>
    (create.mock.calls[0][0] as any).lines.filter(Boolean);

  it('usa la cuenta auxiliar del concepto de retención', async () => {
    const { service, create } = build();
    await service.onWithholdingApplied(event('236515'));
    expect(lines(create)[1]).toMatchObject({ account_code: '236515', credit_amount: 25000 });
  });

  it('una cuenta de agrupación en el concepto (el viejo 2365) cae al mapeo editable', async () => {
    const { service, create } = build();
    await service.onWithholdingApplied(event('2365'));
    expect(lines(create)[1]).toMatchObject({ account_code: '236525', credit_amount: 25000 });
  });

  it('sin cuenta en el concepto usa el mapeo; el asiento cuadra', async () => {
    const { service, create } = build();
    await service.onWithholdingApplied(event());
    const l = lines(create);
    expect(l.map((x: any) => x.account_code)).toEqual(['519595', '236525', '220505']);
    const debit = l.reduce((s: number, x: any) => s + x.debit_amount, 0);
    const credit = l.reduce((s: number, x: any) => s + x.credit_amount, 0);
    expect(debit).toBe(credit);
  });
});

describe('AutoEntryService.onWithholdingApplied · cuenta del concepto por entidad (r3 H3)', () => {
  it('una cuenta del concepto que solo existe en la entidad de otra tienda cae al mapeo', async () => {
    const findFirst = jest.fn(async ({ where }: any) => {
      // 236515 is an active auxiliary only in sibling entity 20.
      if (where.code === '236515') {
        return !('accounting_entity_id' in where) || where.accounting_entity_id === 20
          ? { id: 9, code: '236515', name: 'Honorarios', is_active: true, accepts_entries: true }
          : null;
      }
      return { id: 1, code: where.code, name: where.code, is_active: true, accepts_entries: true };
    });
    const chart_of_accounts = { findFirst };
    const service = new AutoEntryService(
      { chart_of_accounts, withoutScope: () => ({ chart_of_accounts }) } as any,
      {
        getMapping: jest.fn(async (_o: number, key: string) => {
          const code = DEFAULT_ACCOUNT_MAPPINGS[key]?.code;
          return code ? { account_code: code, source: 'default' } : null;
        }),
      } as any,
      { resolveAccountingEntityForFiscal: jest.fn().mockResolvedValue({ id: 10 }) } as any,
      {
        isAreaEnabled: jest.fn().mockResolvedValue(true),
        isSubflowEnabled: jest.fn().mockResolvedValue(true),
      } as any,
      { recordFailure: jest.fn(), recordSkip: jest.fn() } as any,
    );
    const create = jest.spyOn(service, 'createAutoEntry').mockResolvedValue({ id: 1 } as any);
    await service.onWithholdingApplied({
      organization_id: 1,
      store_id: 2,
      invoice_id: 50,
      base_amount: 1000000,
      withholding_amount: 25000,
      net_amount: 975000,
      concept_name: 'Compras',
      supplier_name: 'Proveedor SAS',
      withholding_breakdown: [
        {
          withholding_type: 'retefuente',
          concept_code: 'RTE_COMPRAS',
          rate: 0.025,
          base: 1000000,
          amount: 25000,
          role: 'practiced',
          account_role: 'withholding.practiced.retefuente_payable',
          account_code: '236515',
        },
      ] as any,
    });
    const lines = (create.mock.calls[0][0] as any).lines.filter(Boolean);
    expect(lines[1]).toMatchObject({ account_code: '236525', credit_amount: 25000 });
  });
});

describe('AutoEntryService.onWithholdingApplied · la cuenta del concepto respeta su tipo (r7 H2)', () => {
  const build = () => {
    // Every code is an active auxiliary of entity 10: only the type rule can
    // reject the concept account.
    const findFirst = jest.fn(async ({ where }: any) => ({
      id: 1,
      code: where.code,
      name: where.code,
      is_active: true,
      accepts_entries: true,
    }));
    const chart_of_accounts = { findFirst };
    const recordSkip = jest.fn();
    const service = new AutoEntryService(
      { chart_of_accounts, withoutScope: () => ({ chart_of_accounts }) } as any,
      {
        getMapping: jest.fn(async (_o: number, key: string) => {
          const code = DEFAULT_ACCOUNT_MAPPINGS[key]?.code;
          return code ? { account_code: code, source: 'default' } : null;
        }),
      } as any,
      { resolveAccountingEntityForFiscal: jest.fn().mockResolvedValue({ id: 10 }) } as any,
      {
        isAreaEnabled: jest.fn().mockResolvedValue(true),
        isSubflowEnabled: jest.fn().mockResolvedValue(true),
      } as any,
      { recordFailure: jest.fn(), recordSkip } as any,
    );
    const create = jest.spyOn(service, 'createAutoEntry').mockResolvedValue({ id: 1 } as any);
    return { service, create, recordSkip };
  };

  const event = (withholding_type: string, account_code: string) => ({
    organization_id: 1,
    store_id: 2,
    invoice_id: 50,
    base_amount: 1000000,
    withholding_amount: 10000,
    net_amount: 990000,
    concept_name: 'ICA',
    supplier_name: 'Proveedor SAS',
    withholding_breakdown: [
      {
        withholding_type,
        concept_code: 'RTE_X',
        rate: 0.01,
        base: 1000000,
        amount: 10000,
        role: 'practiced',
        account_role: `withholding.practiced.${withholding_type}_payable`,
        account_code,
      },
    ] as any,
  });

  const credit = (create: jest.SpyInstance) =>
    (create.mock.calls[0][0] as any).lines
      .filter(Boolean)
      .find((l: any) => l.credit_amount === 10000);

  it('un concepto ReteICA con 236525 (retefuente) cae al mapeo 236805 y deja aviso en la bandeja', async () => {
    const { service, create, recordSkip } = build();
    await service.onWithholdingApplied(event('reteica', '236525'));
    expect(credit(create)).toMatchObject({ account_code: '236805' });
    expect(recordSkip).toHaveBeenCalledWith(
      expect.objectContaining({
        cause: 'DETECTED_ENTITY_ACCOUNT_FALLBACK',
        source_id: 50,
        source_type: 'withholding.practiced.reteica_payable.fallback',
      }),
    );
  });

  it('un concepto con una cuenta de gasto (519595) cae al mapeo de su tipo', async () => {
    const { service, create } = build();
    await service.onWithholdingApplied(event('retefuente', '519595'));
    expect(credit(create)).toMatchObject({ account_code: '236525' });
  });

  it('un concepto ReteICA con 236810 de su rama sí se usa, sin aviso', async () => {
    const { service, create, recordSkip } = build();
    await service.onWithholdingApplied(event('reteica', '236810'));
    expect(credit(create)).toMatchObject({ account_code: '236810' });
    expect(recordSkip).not.toHaveBeenCalled();
  });
});
