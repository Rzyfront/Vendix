import { FiscalPeriodsService } from './fiscal-periods.service';
import { FiscalPeriodLifecycleService } from '../../../store/accounting/fiscal-periods/fiscal-period-lifecycle.service';

/**
 * C1 (Parte C, r1 H2/H16) — superadmin cierra y reabre por el único ciclo de
 * vida y no crea ni mueve meses dentro de un año cerrado.
 */
describe('Superadmin FiscalPeriodsService · C1', () => {
  const ctx = { organization_id: 1, accounting_entity_id: 77 };
  const month = {
    id: 6,
    name: '2026-07',
    status: 'open',
    organization_id: 1,
    accounting_entity_id: 77,
    start_date: new Date('2026-07-01T00:00:00.000Z'),
    end_date: new Date('2026-07-31T23:59:59.999Z'),
  };
  const REASON = 'Ajuste de una factura que llegó tarde';

  const build = (lockedYears: number[] = []) => {
    const db: any = {
      fiscal_periods: {
        findFirst: jest.fn(async ({ where }: any) => (where.id === 6 ? month : null)),
        create: jest.fn().mockResolvedValue({ id: 8 }),
        update: jest.fn().mockResolvedValue({ id: 6 }),
      },
      fiscal_close_sessions: {
        findFirst: jest.fn(async ({ where }: any) => {
          const years: number[] =
            typeof where.period_year === 'number' ? [where.period_year] : where.period_year.in;
          const hit = years.find((y) => lockedYears.includes(y));
          return hit === undefined ? null : { id: 1, period_year: hit };
        }),
      },
    };
    // r4 H4: manual writes run in a transaction that takes the year lock.
    db.$executeRaw = jest.fn().mockResolvedValue(1);
    db.$queryRaw = jest.fn().mockResolvedValue([]);
    db.$transaction = jest.fn((cb: any) => cb(db));
    const prisma: any = { withoutScope: () => db, ...db };
    const platformOrg: any = { requirePlatformContext: jest.fn().mockResolvedValue(ctx) };
    const lifecycle = new FiscalPeriodLifecycleService(prisma);
    jest.spyOn(lifecycle, 'closePeriod').mockResolvedValue({ id: 6, status: 'closed' } as any);
    jest.spyOn(lifecycle, 'reopenPeriod').mockResolvedValue({ id: 6, status: 'open' } as any);
    return { db, lifecycle, service: new FiscalPeriodsService(prisma, platformOrg, lifecycle) };
  };

  it('close delegates to the lifecycle with the superadmin door and the actor', async () => {
    const { service, lifecycle } = build();
    expect(await service.close(6, 3)).toEqual({ id: 6, status: 'closed' });
    expect(lifecycle.closePeriod).toHaveBeenCalledWith(6, {
      source: 'superadmin',
      actorUserId: 3,
    });
  });

  it('reopen delegates to the lifecycle with the reason', async () => {
    const { service, lifecycle } = build();
    expect(await service.reopen(6, REASON, 3)).toEqual({ id: 6, status: 'open' });
    expect(lifecycle.reopenPeriod).toHaveBeenCalledWith(6, {
      source: 'superadmin',
      reason: REASON,
      actorUserId: 3,
    });
  });

  it('close/reopen of a period outside the platform entity -> ACC_FIND_003 without delegating', async () => {
    const { service, lifecycle } = build();
    await expect(service.close(99, 3)).rejects.toMatchObject({ errorCode: 'ACC_FIND_003' });
    await expect(service.reopen(99, REASON, 3)).rejects.toMatchObject({ errorCode: 'ACC_FIND_003' });
    expect(lifecycle.closePeriod).not.toHaveBeenCalled();
    expect(lifecycle.reopenPeriod).not.toHaveBeenCalled();
  });

  it('create in a locked year -> FISCAL_PERIOD_YEAR_LOCKED and nothing is created', async () => {
    const { service, db } = build([2026]);
    await expect(
      service.create({ name: '2026-08', start_date: '2026-08-01', end_date: '2026-08-31' } as any),
    ).rejects.toMatchObject({ errorCode: 'FISCAL_PERIOD_YEAR_LOCKED' });
    expect(db.fiscal_periods.create).not.toHaveBeenCalled();
  });

  it('create in an open year creates the month', async () => {
    const { service, db } = build([2025]);
    await service.create({ name: '2026-08', start_date: '2026-08-01', end_date: '2026-08-31' } as any);
    expect(db.fiscal_periods.create).toHaveBeenCalled();
  });

  it('moving the dates into a locked year -> FISCAL_PERIOD_YEAR_LOCKED', async () => {
    const { service, db } = build([2025]);
    await expect(
      service.update(6, { start_date: '2025-12-01', end_date: '2025-12-31' } as any),
    ).rejects.toMatchObject({ errorCode: 'FISCAL_PERIOD_YEAR_LOCKED' });
    expect(db.fiscal_periods.update).not.toHaveBeenCalled();
  });
});
