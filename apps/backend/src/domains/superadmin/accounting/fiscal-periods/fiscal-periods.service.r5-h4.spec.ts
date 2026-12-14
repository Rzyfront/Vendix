import { FiscalPeriodsService } from './fiscal-periods.service';
import { FiscalPeriodLifecycleService } from '../../../store/accounting/fiscal-periods/fiscal-period-lifecycle.service';

/** C1 (Parte C, r5 H4) — superadmin: la edición decide con el estado de la escritura. */
describe('Superadmin FiscalPeriodsService · r5 H4', () => {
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
    const db: any = {
      $transaction: jest.fn((cb: any) => cb(db)),
      $executeRaw: jest.fn().mockResolvedValue(1),
      fiscal_periods: {
        findFirst: jest.fn(async ({ where }: any) => (where.id === 6 ? month : null)),
        updateMany: jest.fn().mockResolvedValue({ count }),
        update: jest.fn(),
      },
      fiscal_close_sessions: { findFirst: jest.fn().mockResolvedValue(null) },
    };
    const prisma: any = { withoutScope: () => db, ...db };
    const platformOrg: any = {
      requirePlatformContext: jest.fn().mockResolvedValue({ organization_id: 1, accounting_entity_id: 77 }),
    };
    return { db, service: new FiscalPeriodsService(prisma, platformOrg, new FiscalPeriodLifecycleService(prisma)) };
  };

  it('el mes se cerró durante la edición (count 0) -> error y sin escritura', async () => {
    const { db, service } = build(0);
    await expect(service.update(6, { name: 'Julio' } as any)).rejects.toMatchObject({
      response: expect.objectContaining({ error_code: 'SYS_CONFLICT_001' }),
    });
    expect(db.fiscal_periods.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 6, status: 'open' } }),
    );
    expect(db.fiscal_periods.update).not.toHaveBeenCalled();
  });

  it('mes abierto -> escribe condicional', async () => {
    const { db, service } = build(1);
    await service.update(6, { name: 'Julio' } as any);
    expect(db.fiscal_periods.updateMany).toHaveBeenCalledTimes(1);
  });
});
