import { DefaultChartOfAccountsSeederService } from './default-chart-of-accounts-seeder.service';
import { getColombiaPucAccounts } from './data/colombia-puc.data';
import { DECRETO_2650_CLASH_CODES, forcedSeedSkips } from './data/puc-2650-clashes.data';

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
    const { service, chart_of_accounts } = build(['1', '11', '1105', '110505']);
    await service.seed({ organization_id: 1, force: true });

    expect(chart_of_accounts.update).not.toHaveBeenCalled();
    const created = chart_of_accounts.create.mock.calls.map((c: any) => c[0].data.code);
    expect(created).not.toContain('110505');
    expect(created).not.toContain('1105');
    expect(created).toContain('289590');
    // r3 H4: a plan without evidence of Vendix numbering gets none of the
    // codes that mean another concept in the 2650.
    expect(created).toHaveLength(getColombiaPucAccounts().length - 4 - DECRETO_2650_CLASH_CODES.length);
    expect(created).not.toContain('237025');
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
