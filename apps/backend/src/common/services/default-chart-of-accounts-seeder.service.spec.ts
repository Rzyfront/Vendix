import { DefaultChartOfAccountsSeederService } from './default-chart-of-accounts-seeder.service';
import { getColombiaPucAccounts } from './data/colombia-puc.data';

/**
 * S13 — Como contador con un plan propio (importado o editado), quiero que
 * «Sembrar PUC» con force solo cree las cuentas que me faltan, para que no me
 * cambie el nombre, el tipo ni la naturaleza de las que ya tengo.
 */
describe('DefaultChartOfAccountsSeederService · force solo crea faltantes (S13)', () => {
  const build = (existing_codes: string[]) => {
    const chart_of_accounts = {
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
    expect(created).toHaveLength(getColombiaPucAccounts().length - 4);
  });

  it('sin force sigue respondiendo CHART_ALREADY_SEEDED cuando hay cuentas', async () => {
    const { service } = build(['1']);
    const error: any = await service.seed({ organization_id: 1 }).catch((e) => e);
    expect(error.errorCode).toBe('CHART_ALREADY_SEEDED');
  });
});
