import { AutoEntryService } from './auto-entry.service';
import { DEFAULT_ACCOUNT_MAPPINGS } from '../account-mappings/account-mapping.service';
import { RETEFUENTE_ACCOUNT_BY_APPLIES_TO } from '../../../../common/services/data/default-account-mappings.data';
import { decideMappingAccount } from '../account-mappings/account-mapping-resolver';

/**
 * C2/C6 — a practiced withholding no longer posts to a code fixed in source
 * ('2365', a grouping account). Cascade: the withholding concept's own
 * account when it is an active auxiliary, otherwise the editable mapping
 * `withholding.practiced.<tipo>_payable`. The entry always balances.
 */
describe('AutoEntryService.onWithholdingApplied · cuenta de la retención (C2)', () => {
  const POSTABLE = new Set(['236515', '236520', '236530', '519595', '220505', '236525']);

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
      resolveForPosting: jest.fn(async (_o: number, key: string) => {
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

  // r9 H1: the seeded concepts carry the 2365 auxiliary of their applies_to
  // (seed, migration 20270311090000 and createConcept share the same map),
  // so honorarios / servicios / arrendamientos no longer land in 236525.
  it.each([
    ['RTE_HONOR', 'fees', '236515'],
    ['RTE_SERV_GEN', 'service', '236520'],
    ['RTE_ARREND', 'rent', '236530'],
    ['RTE_COMPRAS', 'purchase', '236525'],
  ] as const)('%s (%s) acredita %s', async (concept_code, applies_to, expected) => {
    const { service, create } = build();
    const e = event(RETEFUENTE_ACCOUNT_BY_APPLIES_TO[applies_to]);
    (e.withholding_breakdown[0] as any).concept_code = concept_code;
    await service.onWithholdingApplied(e);
    const l = lines(create);
    expect(l[1]).toMatchObject({ account_code: expected, credit_amount: 25000 });
    expect(l.map((x: any) => x.account_code)).not.toContain(
      expected === '236525' ? '2365' : '236525',
    );
  });

  it('un concepto de honorarios con cuenta personalizada (236520) se respeta', async () => {
    const { service, create } = build();
    const e = event('236520');
    (e.withholding_breakdown[0] as any).concept_code = 'RTE_HONOR';
    await service.onWithholdingApplied(e);
    expect(lines(create)[1]).toMatchObject({ account_code: '236520', credit_amount: 25000 });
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

/**
 * r6 H2 — Como contador, quiero que una retención de un concepto de
 * honorarios creado sin cuenta propia se contabilice en la auxiliar de su
 * tipo (236515), validada por significado al contabilizar, y no en «Compras».
 */
describe('AutoEntryService.onWithholdingApplied · concepto sin cuenta usa su applies_to (r6 H2)', () => {
  const build = (opts: { origin: 'system' | 'user'; code?: string; applies_to?: string | null }) => {
    const chart_of_accounts = {
      findFirst: jest.fn(async ({ where }: any) => ({ id: 1, code: where.code })),
    };
    const withholding_concepts = {
      findFirst: jest.fn(async () =>
        opts.applies_to === undefined ? { applies_to: 'fees' } : opts.applies_to === null ? null : { applies_to: opts.applies_to },
      ),
    };
    const db = { chart_of_accounts, withholding_concepts };
    const service = new AutoEntryService(
      { ...db, withoutScope: () => db } as any,
      {
        resolveForPosting: jest.fn(async (_o: number, key: string) => {
          const code = opts.code ?? DEFAULT_ACCOUNT_MAPPINGS[key]?.code;
          return code ? { account_code: code, source: 'default', origin: opts.origin } : null;
        }),
      } as any,
      { resolveAccountingEntityForFiscal: jest.fn() } as any,
      {
        isAreaEnabled: jest.fn().mockResolvedValue(true),
        isSubflowEnabled: jest.fn().mockResolvedValue(true),
      } as any,
      { recordFailure: jest.fn(), recordSkip: jest.fn() } as any,
    );
    const create = jest.spyOn(service, 'createAutoEntry').mockResolvedValue({ id: 1 } as any);
    return { service, create, withholding_concepts };
  };
  const event = (role = 'practiced', withholding_type = 'retefuente') => ({
    organization_id: 1,
    store_id: 2,
    invoice_id: 50,
    base_amount: 1000000,
    withholding_amount: 100000,
    net_amount: 900000,
    concept_name: 'Honorarios',
    supplier_name: 'Contadora',
    withholding_breakdown: [
      {
        withholding_type,
        concept_code: 'RF-HON-OLD',
        concept_id: 77,
        rate: 0.1,
        base: 1000000,
        amount: 100000,
        role,
        account_role: `withholding.${role}.${withholding_type}_payable`,
        account_code: null,
      },
    ] as any,
  });
  const credit = (create: jest.SpyInstance) =>
    (create.mock.calls[0][0] as any).lines
      .filter(Boolean)
      .find((l: any) => l.account_role === undefined && l.credit_amount === 100000);

  it('honorarios sin cuenta: 236515 con la clave del mapeo (el motor la valida por significado)', async () => {
    const { service, create, withholding_concepts } = build({ origin: 'system' });
    await service.onWithholdingApplied(event());
    expect(credit(create)).toMatchObject({
      account_code: '236515',
      mapping: { key: 'withholding.practiced.retefuente_payable', origin: 'system' },
    });
    expect(withholding_concepts.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 77, organization_id: 1 } }),
    );
  });

  it.each([
    ['service', '236520'],
    ['rent', '236530'],
    ['other', '236570'],
    ['purchase', '236525'],
  ])('applies_to %s sin cuenta: %s', async (applies_to, expected) => {
    const { service, create } = build({ origin: 'system', applies_to });
    await service.onWithholdingApplied(event());
    expect(credit(create)).toMatchObject({ account_code: expected });
  });

  it('un mapeo de retefuente elegido por el comercio se respeta', async () => {
    const { service, create } = build({ origin: 'user', code: '236540' });
    await service.onWithholdingApplied(event());
    expect(credit(create)).toMatchObject({ account_code: '236540' });
  });

  it('sin concepto en la base sigue el mapeo de la clave', async () => {
    const { service, create } = build({ origin: 'system', applies_to: null });
    await service.onWithholdingApplied(event());
    expect(credit(create)).toMatchObject({ account_code: '236525' });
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
        resolveForPosting: jest.fn(async (_o: number, key: string) => {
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
        resolveForPosting: jest.fn(async (_o: number, key: string) => {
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

/**
 * r7 H4 — Como contador de una entidad nueva con plan del Decreto 2650 (donde
 * 236520 es «Comisiones»), quiero que la retención de un concepto de
 * servicios cuya cuenta puso el SISTEMA (semilla, migración o «crear concepto»
 * sin cuenta) no se contabilice en «Comisiones» en silencio: el motor la juzga
 * por significado en el plan del asiento, igual que un mapeo de origen
 * sistema. La cuenta que eligió el comercio se respeta.
 */
describe('AutoEntryService.onWithholdingApplied · cuenta del concepto puesta por el sistema (r7 H4)', () => {
  const build = (
    account_origin: 'system' | 'user',
    /** r9 H2: legacy concept without entity and the names of its code per chart. */
    shared?: { names: string[] },
    /** What the effective retefuente mapping row of the merchant says. */
    mapping?: { code: string; origin: 'system' | 'user' },
  ) => {
    const chart_of_accounts = {
      findFirst: jest.fn(async ({ where }: any) => ({ id: 1, code: where.code })),
      findMany: jest.fn(async () =>
        (shared?.names ?? []).map((name, i) => ({ name, accounting_entity: { name: `Tienda ${i + 1}` } })),
      ),
    };
    const withholding_concepts = {
      findFirst: jest.fn(async () => ({
        applies_to: 'service',
        account_origin,
        accounting_entity_id: shared ? null : 10,
      })),
    };
    const db = { chart_of_accounts, withholding_concepts };
    const resolveForPosting = jest.fn(async (_o: number, key: string) => {
      if (mapping) return { account_code: mapping.code, source: 'store', origin: mapping.origin };
      const code = DEFAULT_ACCOUNT_MAPPINGS[key]?.code;
      return code ? { account_code: code, source: 'default', origin: 'system' } : null;
    });
    const service = new AutoEntryService(
      { ...db, withoutScope: () => db } as any,
      {
        resolveForPosting,
      } as any,
      { resolveAccountingEntityForFiscal: jest.fn() } as any,
      {
        isAreaEnabled: jest.fn().mockResolvedValue(true),
        isSubflowEnabled: jest.fn().mockResolvedValue(true),
      } as any,
      { recordFailure: jest.fn(), recordSkip: jest.fn() } as any,
    );
    jest.spyOn(service as any, 'entryAccountingEntityId').mockResolvedValue(10);
    jest.spyOn(service as any, 'isPostableForEntry').mockResolvedValue(true);
    const create = jest.spyOn(service, 'createAutoEntry').mockResolvedValue({ id: 1 } as any);
    return { service, create, resolveForPosting, recordSkip: (service as any).entry_failure_service.recordSkip as jest.Mock, chart_of_accounts };
  };
  const event = {
    organization_id: 1,
    store_id: 2,
    invoice_id: 50,
    base_amount: 1000000,
    withholding_amount: 40000,
    net_amount: 960000,
    concept_name: 'Servicios',
    supplier_name: 'Proveedor SAS',
    withholding_breakdown: [
      {
        withholding_type: 'retefuente',
        concept_code: 'RTE_SERV_GEN',
        concept_id: 88,
        rate: 0.04,
        base: 1000000,
        amount: 40000,
        role: 'practiced',
        account_role: 'withholding.practiced.retefuente_payable',
        account_code: '236520',
      },
    ] as any,
  };
  const credit = (create: jest.SpyInstance) =>
    (create.mock.calls[0][0] as any).lines
      .filter(Boolean)
      .find((l: any) => l.credit_amount === 40000);

  it('origen sistema: la línea va con la clave de retefuente para que el motor la juzgue por significado', async () => {
    const { service, create } = build('system');
    await service.onWithholdingApplied(event);
    expect(credit(create)).toMatchObject({
      account_code: '236520',
      mapping: { key: 'withholding.practiced.retefuente_payable', origin: 'system' },
    });
  });

  /**
   * Como contador que apuntó la retefuente a su 236540 en Mapeos, quiero que
   * un concepto sembrado al que el sistema le puso la 236520 siga
   * contabilizando en MI 236540, y que si esa cuenta deja de servir el
   * asiento vaya a Partidas por Clasificar con aviso, nunca a otra cuenta.
   */
  it('concepto con cuenta del sistema y mapeo elegido por el comercio: gana el mapeo de la tienda', async () => {
    const { service, create, resolveForPosting } = build('system', undefined, { code: '236540', origin: 'user' });
    await service.onWithholdingApplied(event);
    expect(credit(create)).toMatchObject({
      account_code: '236540',
      credit_amount: 40000,
      mapping: { key: 'withholding.practiced.retefuente_payable', origin: 'user' },
    });
    expect(resolveForPosting).toHaveBeenCalledWith(1, 'withholding.practiced.retefuente_payable', 2);
  });

  it('un mapeo elegido que ya no sirve (agrupación) se juzga por la misma decisión y va a la transitoria', () => {
    const decision = decideMappingAccount({
      mapping_key: 'withholding.practiced.retefuente_payable',
      code: '2365',
      origin: 'user',
      account: {
        code: '2365',
        name: 'Retención en la fuente',
        account_type: 'liability',
        nature: 'credit',
        is_active: true,
        accepts_entries: false,
      },
    });
    expect(decision.status).toBe('meaning_mismatch');
    expect(decision.account).toBeNull();
  });

  it('en un plan 2650 la decisión del motor no usa «Comisiones»: usa la equivalente de Servicios', () => {
    const parent_name = 'Retención en la fuente';
    const account = (code: string, name: string) => ({
      code,
      name,
      parent_name,
      account_type: 'liability',
      nature: 'credit',
      is_active: true,
      accepts_entries: true,
    });
    const decision = decideMappingAccount({
      mapping_key: 'withholding.practiced.retefuente_payable',
      code: '236520',
      origin: 'system',
      account: account('236520', 'Comisiones'),
      candidates: [account('236520', 'Comisiones'), account('236525', 'Servicios')],
    });
    expect(decision.status).toBe('equivalent');
    expect(decision.account?.code).toBe('236525');
  });

  it('origen usuario: la cuenta elegida por el comercio se usa tal cual (chequeo estructural)', async () => {
    const { service, create } = build('user');
    await service.onWithholdingApplied(event);
    const line = credit(create);
    expect(line).toMatchObject({ account_code: '236520' });
    expect(line.mapping).toBeUndefined();
  });

  /**
   * r9 H2 — Como contador, quiero que un concepto heredado sin entidad (lo
   * comparten todos los planes de mi organización) con 236520 no contabilice
   * en la 236520 de un plan que la nombra distinto: va al mapeo con aviso.
   */
  it('r9 H2: concepto sin entidad cuya cuenta cambia de nombre entre planes cae al mapeo con aviso', async () => {
    const { service, create, recordSkip } = build('user', { names: ['Servicios', 'Comisiones'] });
    await service.onWithholdingApplied(event);
    // The line leaves the concept account and goes through the mapping of
    // its role: the system auxiliary of its applies_to, judged by meaning in
    // the plan of the entry by `postAutoEntry` (never by number).
    const line = credit(create);
    expect(line.mapping).toMatchObject({ key: 'withholding.practiced.retefuente_payable', origin: 'system' });
    expect(recordSkip).toHaveBeenCalledWith(
      expect.objectContaining({
        cause: 'DETECTED_ENTITY_ACCOUNT_FALLBACK',
        detail: expect.stringContaining('significa cosas distintas en los planes de tu organización'),
      }),
    );
  });

  it('r9 H2: concepto sin entidad con el mismo nombre en todos los planes conserva su cuenta', async () => {
    const { service, create, recordSkip, chart_of_accounts } = build('user', { names: ['Servicios', 'SERVICIOS'] });
    await service.onWithholdingApplied(event);
    expect(credit(create)).toMatchObject({ account_code: '236520' });
    expect(chart_of_accounts.findMany).toHaveBeenCalled();
    expect(recordSkip).not.toHaveBeenCalled();
  });

  it('r9 H2: un concepto con entidad no consulta los demás planes', async () => {
    const { service, create, chart_of_accounts } = build('user');
    await service.onWithholdingApplied(event);
    expect(credit(create)).toMatchObject({ account_code: '236520' });
    expect(chart_of_accounts.findMany).not.toHaveBeenCalled();
  });
});
