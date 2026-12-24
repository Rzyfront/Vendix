import { RequestContextService } from '../../../../common/context/request-context.service';
import { FiscalPeriodsService } from './fiscal-periods.service';
import { FiscalPeriodLifecycleService } from './fiscal-period-lifecycle.service';

/**
 * C1 (Parte C, r5 H4) — editar o borrar un mes decide con el estado de la
 * escritura, no con el leído antes de la transacción: si el mes se cerró entre
 * `findOne` y la escritura (count 0) hay error y no se escribe nada más.
 */
describe('FiscalPeriodsService · r5 H4 (escritura condicional al estado)', () => {
  const ctx = { user_id: 9, organization_id: 1, store_id: 2, is_owner: true, is_super_admin: false };
  const month = {
    id: 6,
    name: '2026-07',
    status: 'open',
    organization_id: 1,
    accounting_entity_id: 77,
    start_date: new Date('2026-07-01T00:00:00.000Z'),
    end_date: new Date('2026-07-31T23:59:59.999Z'),
  };

  const build = (count: number) => {
    const prisma: any = {
      $transaction: jest.fn((cb: any) => cb(prisma)),
      $executeRaw: jest.fn().mockResolvedValue(1),
      fiscal_periods: {
        findFirst: jest.fn(async ({ where }: any) => (where.id === 6 ? month : null)),
        updateMany: jest.fn().mockResolvedValue({ count }),
        deleteMany: jest.fn().mockResolvedValue({ count }),
        update: jest.fn(),
        delete: jest.fn(),
      },
      accounting_entries: { count: jest.fn().mockResolvedValue(0) },
      fiscal_close_sessions: { findFirst: jest.fn().mockResolvedValue(null) },
    };
    const scope: any = { resolveAccountingEntityForFiscal: jest.fn().mockResolvedValue({ id: 77 }) };
    const lifecycle = new FiscalPeriodLifecycleService(prisma);
    return { prisma, service: new FiscalPeriodsService(prisma, scope, lifecycle) };
  };
  const run = <T>(fn: () => Promise<T>) => RequestContextService.run(ctx, fn);

  it('update: el mes se cerró durante la edición (count 0) -> error, sin releer ni escribir más', async () => {
    const { prisma, service } = build(0);
    await expect(run(() => service.update(6, { name: 'Julio' } as any))).rejects.toThrow(
      /ya no está abierto/,
    );
    expect(prisma.fiscal_periods.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 6, status: 'open' } }),
    );
    expect(prisma.fiscal_periods.update).not.toHaveBeenCalled();
  });

  it('update: mes abierto -> escribe condicional y devuelve la fila releída', async () => {
    const { prisma, service } = build(1);
    const res = await run(() => service.update(6, { name: 'Julio' } as any));
    expect(res).toMatchObject({ id: 6 });
    expect(prisma.fiscal_periods.updateMany).toHaveBeenCalledWith({
      where: { id: 6, status: 'open' },
      data: { name: 'Julio' },
    });
  });

  it('remove: el mes se cerró durante el borrado (count 0) -> FISCAL_PERIOD_DELETE_NOT_OPEN', async () => {
    const { prisma, service } = build(0);
    await expect(run(() => service.remove(6))).rejects.toMatchObject({
      response: expect.objectContaining({ error_code: 'FISCAL_PERIOD_DELETE_NOT_OPEN' }),
    });
    expect(prisma.fiscal_periods.deleteMany).toHaveBeenCalledWith({
      where: { id: 6, status: 'open' },
    });
    expect(prisma.fiscal_periods.delete).not.toHaveBeenCalled();
  });
});
