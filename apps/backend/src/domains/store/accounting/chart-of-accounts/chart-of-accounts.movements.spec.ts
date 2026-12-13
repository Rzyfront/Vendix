import { RequestContextService } from '../../../../common/context/request-context.service';
import { ChartOfAccountsService } from './chart-of-accounts.service';

/**
 * Plan de cuentas › filtro por movimientos: `?with_movements=true` agrega
 * `has_movements` a cada fila; sin el parámetro la respuesta no cambia y no se
 * consulta ninguna línea de asiento (los selectores de cuenta siguen igual).
 */
const CTX = { organization_id: 1, store_id: 70, app_type: 'STORE_ADMIN' } as any;
const run = <T>(fn: () => Promise<T>) => RequestContextService.run(CTX, fn);

function build() {
  const rows = [
    { id: 1, code: '1105', name: 'Caja', children: [] },
    { id: 2, code: '110505', name: 'Caja general', children: [] },
  ];
  const prisma: any = {
    chart_of_accounts: {
      findMany: jest.fn().mockResolvedValue(rows),
      count: jest.fn().mockResolvedValue(rows.length),
    },
    accounting_entry_lines: {
      findMany: jest.fn().mockResolvedValue([{ account_id: 2 }]),
    },
  };
  const fiscalScope: any = {
    resolveAccountingEntityForFiscal: jest.fn().mockResolvedValue({ id: 25 }),
  };
  return { service: new ChartOfAccountsService(prisma, fiscalScope, { getMappings: jest.fn().mockResolvedValue([]) } as any), prisma };
}

describe('ChartOfAccountsService.findAllPaginated · with_movements', () => {
  it('con with_movements marca cada cuenta', async () => {
    const { service } = build();
    const res = await run(() =>
      service.findAllPaginated({ limit: 1000, with_movements: true } as any),
    );
    expect(res.data.map((r: any) => [r.code, r.has_movements])).toEqual([
      ['1105', false],
      ['110505', true],
    ]);
    expect(res.meta.total).toBe(2);
  });

  it('sin with_movements la respuesta es la de siempre', async () => {
    const { service, prisma } = build();
    const res = await run(() => service.findAllPaginated({ limit: 1000 } as any));
    expect(res.data[0]).not.toHaveProperty('has_movements');
    expect(prisma.accounting_entry_lines.findMany).not.toHaveBeenCalled();
  });
});
