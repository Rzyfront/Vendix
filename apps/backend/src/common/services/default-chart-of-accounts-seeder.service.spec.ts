import { DefaultChartOfAccountsSeederService } from './default-chart-of-accounts-seeder.service';
import { getColombiaPucAccounts } from './data/colombia-puc.data';
import {
  DECRETO_2650_CLASH_CODES,
  foreignPlanSeedableCodes,
  forcedSeedSkips,
} from './data/puc-2650-clashes.data';

type PlanRow = { code: string; name?: string; accepts_entries?: boolean; account_type?: string };
const puc = new Map(getColombiaPucAccounts().map((a) => [a.code, a]));
/** A plan row with the Vendix name/type of the code unless overridden. */
const acc = (code: string, over: Partial<PlanRow> = {}) => ({
  code,
  name: puc.get(code)?.name ?? code,
  accepts_entries: puc.get(code)?.accepts_entries ?? false,
  account_type: puc.get(code)?.account_type ?? 'asset',
  ...over,
});

/**
 * S13 — Como contador con un plan propio (importado o editado), quiero que
 * «Sembrar PUC» con force solo cree las cuentas que me faltan, para que no me
 * cambie el nombre, el tipo ni la naturaleza de las que ya tengo.
 */
describe('DefaultChartOfAccountsSeederService · force solo crea faltantes (S13)', () => {
  const build = (existing: Array<string | PlanRow>) => {
    const rows = existing.map((e) => (typeof e === 'string' ? acc(e) : acc(e.code, e)));
    const existing_codes = rows.map((r) => r.code);
    const chart_of_accounts = {
      findMany: jest.fn().mockResolvedValue(rows),
      count: jest.fn().mockResolvedValue(existing_codes.length),
      findFirst: jest.fn(async ({ where }: any) =>
        existing_codes.includes(where.code) ? { id: Number(where.code) } : null,
      ),
      create: jest.fn(async () => ({})),
      update: jest.fn(async () => ({})),
    };
    const tx = { chart_of_accounts };
    const prisma = {
      withoutScope: () => ({
        chart_of_accounts,
        $transaction: async (fn: any) => fn(tx),
      }),
    };
    const service = new DefaultChartOfAccountsSeederService(
      prisma as any,
      { resolveAccountingEntityForFiscal: jest.fn().mockResolvedValue({ id: 5 }) } as any,
    );
    return { service, chart_of_accounts };
  };

  it('con force no actualiza ninguna cuenta existente y crea solo las que faltan', async () => {
    // A plan seeded by Vendix (237025 carries its Vendix name).
    const { service, chart_of_accounts } = build(['1', '11', '1105', '110505', '237025']);
    await service.seed({ organization_id: 1, force: true });

    expect(chart_of_accounts.update).not.toHaveBeenCalled();
    const created = chart_of_accounts.create.mock.calls.map((c: any) => c[0].data.code);
    expect(created).not.toContain('110505');
    expect(created).not.toContain('1105');
    expect(created).toContain('289590');
    expect(created).toHaveLength(getColombiaPucAccounts().length - 5);
  });

  it('r3 H4: un plan sin evidencia de numeración Vendix no recibe códigos con choque', async () => {
    const { service, chart_of_accounts } = build(['1', '11', '1105', '110505']);
    await service.seed({ organization_id: 1, force: true });
    const created = chart_of_accounts.create.mock.calls.map((c: any) => c[0].data.code);
    for (const code of DECRETO_2650_CLASH_CODES) expect(created).not.toContain(code);
  });

  /**
   * r8 H5 — Como contador con un plan del Decreto 2650, quiero que «Sembrar
   * PUC» con force no cree 243605 «Impuesto al Consumo» bajo mi 2436 «De
   * vehículos automotores» ni 424505 bajo 4245 «Utilidad en venta de PPE»,
   * ni códigos de Vendix que en mi plan significan otra cosa (417005,
   * 614010, 236540…), para que el INC no se contabilice como impuesto de
   * vehículos.
   */
  it('r8 H5: en un plan 2650 solo crea auxiliares del sistema bajo un padre que significa lo mismo', async () => {
    const { service, chart_of_accounts } = build([
      '2',
      '24',
      acc('2408', { name: 'Impuesto sobre las ventas por pagar' }),
      acc('2436', { name: 'De vehículos automotores', account_type: 'liability' }),
      acc('2365', { name: 'Retención en la fuente', account_type: 'liability' }),
      '4',
      '42',
      acc('4245', { name: 'Utilidad en venta de propiedades, planta y equipo', account_type: 'revenue' }),
      '41',
      acc('4170', { name: 'Otras actividades de servicios comunitarios, sociales y personales', account_type: 'revenue' }),
      '6',
      '61',
      acc('6140', { name: 'Hoteles y restaurantes', account_type: 'expense' }),
    ]);
    await service.seed({ organization_id: 1, force: true });
    const created: string[] = chart_of_accounts.create.mock.calls.map((c: any) => c[0].data.code);
    for (const code of ['243605', '424505', '417005', '614010', '236540', '237010', '2895', '289590']) {
      expect({ code, created: created.includes(code) }).toEqual({ code, created: false });
    }
    // Auxiliaries of the defaults under a parent that means the same: yes.
    expect(created).toEqual(expect.arrayContaining(['240802', '236515']));
    // Nothing outside the system's own auxiliaries.
    const allowed = foreignPlanSeedableCodes();
    for (const code of created) expect({ code, ok: allowed.has(code) }).toEqual({ code, ok: true });
  });

  /**
   * r3 H4 — Como contador con un plan del Decreto 2650, «Sembrar PUC» no me
   * crea 237025 «Aportes Caja de Compensación» (en el 2650, embargos) ni
   * cuentas bajo una auxiliar; en un plan sembrado por Vendix sí completa.
   */
  it('r3 H4: en un plan 2650 no crea códigos con choque; en uno de Vendix sí', async () => {
    const foreign = build([
      '2',
      '23',
      acc('2370', { name: 'Retenciones y aportes de nómina' }),
      acc('510568', { name: 'Aportes a administradoras de riesgos profesionales ARP' }),
    ]);
    await foreign.service.seed({ organization_id: 1, force: true });
    const created = foreign.chart_of_accounts.create.mock.calls.map((c: any) => c[0].data.code);
    expect(created).toContain('237005');
    for (const code of ['237025', '237030', '237035', '510569', '510570', '135510']) {
      expect(created).not.toContain(code);
    }

    const vendix = build(['2', '23', '2370', '237025', '510568']);
    await vendix.service.seed({ organization_id: 1, force: true });
    const completed = vendix.chart_of_accounts.create.mock.calls.map((c: any) => c[0].data.code);
    expect(completed).toEqual(expect.arrayContaining(['237030', '237035', '510569', '510570', '135510']));
  });

  it('r3 H4: no cuelga cuentas de una auxiliar ni de un padre de otro tipo, ni sus descendientes', () => {
    const skips = forcedSeedSkips(getColombiaPucAccounts(), [
      acc('237025'), // Vendix-numbered plan.
      acc('1105', { accepts_entries: true }),
      acc('2205', { account_type: 'asset' }),
    ]);
    expect(skips.has('110505')).toBe(true);
    expect(skips.has('220505')).toBe(true);
    expect(skips.has('1110')).toBe(false);
    expect(forcedSeedSkips(getColombiaPucAccounts(), []).size).toBe(0);
  });

  it('sin force sigue respondiendo CHART_ALREADY_SEEDED cuando hay cuentas', async () => {
    const { service } = build(['1']);
    const error: any = await service.seed({ organization_id: 1 }).catch((e) => e);
    expect(error.errorCode).toBe('CHART_ALREADY_SEEDED');
  });
});

/**
 * Como contador cuyo plan importado del 2650 vive como filas heredadas de la
 * organización (sin entidad), quiero que «Usar plantilla» no cree en mi
 * entidad códigos con el nombre de Vendix que en el 2650 significan otra cosa
 * (237025, 510568, 135510, 132005), para que no tapen mi plan importado.
 */
describe('DefaultChartOfAccountsSeederService · plan heredado sin entidad', () => {
  type Row = PlanRow & { accounting_entity_id: number | null };
  const build = (rows: Row[]) => {
    const full = rows.map((r) => ({ ...acc(r.code, r), accounting_entity_id: r.accounting_entity_id }));
    const visible = (where: any) =>
      full.filter(
        (r) =>
          (where.OR ?? []).some((c: any) => {
            const cond = c.accounting_entity_id;
            return cond !== null && typeof cond === 'object'
              ? cond.in.includes(r.accounting_entity_id)
              : cond === r.accounting_entity_id;
          }),
      );
    const chart_of_accounts = {
      findMany: jest.fn(async ({ where }: any) => visible(where)),
      count: jest.fn(async ({ where }: any) => visible(where).length),
      findFirst: jest.fn(async ({ where }: any) => {
        const matches = full.filter(
          (r) =>
            r.code === where.code &&
            (where.OR
              ? where.OR.some((c: any) => c.accounting_entity_id === r.accounting_entity_id)
              : r.accounting_entity_id === where.accounting_entity_id),
        );
        // Prefer the row of the entity over the inherited one.
        const hit = matches.find((r) => r.accounting_entity_id !== null) ?? matches[0];
        return hit ? { id: Number(hit.code) } : null;
      }),
      create: jest.fn(async () => ({})),
      update: jest.fn(async () => ({})),
    };
    const tx = { chart_of_accounts };
    const prisma = {
      withoutScope: () => ({ chart_of_accounts, $transaction: async (fn: any) => fn(tx) }),
    };
    const service = new DefaultChartOfAccountsSeederService(
      prisma as any,
      { resolveAccountingEntityForFiscal: jest.fn().mockResolvedValue({ id: 5 }) } as any,
    );
    return { service, chart_of_accounts };
  };
  const created = (c: any) => c.create.mock.calls.map((x: any) => x[0].data.code);
  const inherited2650: Row[] = [
    { code: '2', accounting_entity_id: null },
    { code: '23', accounting_entity_id: null },
    { code: '2370', name: 'Retenciones y aportes de nómina', accounting_entity_id: null },
    { code: '510568', name: 'Aportes a administradoras de riesgos profesionales ARP', accounting_entity_id: null },
    { code: '132005', name: 'Filiales', accounting_entity_id: null },
  ];

  it('con force y plan heredado 2650 no crea códigos con choque', async () => {
    const { service, chart_of_accounts } = build(inherited2650);
    await service.seed({ organization_id: 1, force: true });
    const codes = created(chart_of_accounts);
    for (const code of DECRETO_2650_CLASH_CODES) expect(codes).not.toContain(code);
    expect(codes).not.toContain('2370');
  });

  it('con force y plan 2650 repartido entre entidad y filas heredadas tampoco', async () => {
    const mixed = inherited2650.map((r, i) => ({ ...r, accounting_entity_id: i % 2 ? 5 : null }));
    const { service, chart_of_accounts } = build(mixed);
    await service.seed({ organization_id: 1, force: true });
    const codes = created(chart_of_accounts);
    for (const code of DECRETO_2650_CLASH_CODES) expect(codes).not.toContain(code);
  });

  it('r15 H2: el auxiliar creado en la entidad cuelga del padre heredado (parent_id)', async () => {
    const { service, chart_of_accounts } = build(inherited2650);
    await service.seed({ organization_id: 1, force: true });
    const data = chart_of_accounts.create.mock.calls.map((x: any) => x[0].data);
    const under2370 = data.filter((d: any) => d.code.length === 6 && d.code.startsWith('2370'));
    expect(under2370.length).toBeGreaterThan(0);
    for (const d of under2370) expect(d.parent_id).toBe(2370);
  });

  it('sin force responde CHART_ALREADY_SEEDED cuando solo hay filas heredadas', async () => {
    const { service } = build(inherited2650);
    const error: any = await service.seed({ organization_id: 1 }).catch((e) => e);
    expect(error.errorCode).toBe('CHART_ALREADY_SEEDED');
  });

  it('cuenta con otra entidad no cuenta como plan existente', async () => {
    const { service } = build([{ code: '1', accounting_entity_id: 9 }]);
    await expect(service.seed({ organization_id: 1 })).resolves.toMatchObject({ forced: false });
  });
});

describe('DECRETO_2650_CLASH_CODES · 132005', () => {
  it('incluye 132005 (Filiales en el 2650, Vinculados Económicos Nacionales en Vendix)', () => {
    expect(DECRETO_2650_CLASH_CODES).toContain('132005');
    expect(foreignPlanSeedableCodes().has('132005')).toBe(false);
  });
});

describe('DECRETO_2650_CLASH_CODES · 231505', () => {
  it('incluye 231505 (Matriz en el 2650, A Compañías Vinculadas en Vendix)', () => {
    expect(DECRETO_2650_CLASH_CODES).toContain('231505');
    expect(foreignPlanSeedableCodes().has('231505')).toBe(false);
  });
});
