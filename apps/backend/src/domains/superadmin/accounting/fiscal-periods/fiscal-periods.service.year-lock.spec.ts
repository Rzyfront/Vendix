import { FiscalPeriodsService } from './fiscal-periods.service';
import { FiscalPeriodLifecycleService } from '../../../store/accounting/fiscal-periods/fiscal-period-lifecycle.service';

/**
 * C1 (Parte C, r4 H4) — superadmin manual create / move runs in one
 * transaction: entity+year lock first, then the closed-year check, then write.
 */
describe('Superadmin FiscalPeriodsService · r4 H4 (lock del año)', () => {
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

  const build = () => {
    const calls: string[] = [];
    let inTx = false;
    const db: any = {
      $transaction: jest.fn(async (cb: any) => {
        inTx = true;
        try {
          return await cb(db);
        } finally {
          inTx = false;
        }
      }),
      $executeRaw: jest.fn(async () => {
        calls.push(inTx ? 'lock' : 'lock-outside-tx');
        return 1;
      }),
      fiscal_periods: {
        findFirst: jest.fn(async ({ where }: any) => (where.id === 6 ? month : null)),
        create: jest.fn(async () => {
          calls.push(inTx ? 'write' : 'write-outside-tx');
          return { id: 8 };
        }),
        updateMany: jest.fn(async () => {
          calls.push(inTx ? 'write' : 'write-outside-tx');
          return { count: 1 };
        }),
      },
      fiscal_close_sessions: {
        findFirst: jest.fn(async () => {
          calls.push(inTx ? 'check' : 'check-outside-tx');
          return null;
        }),
      },
    };
    const prisma: any = { withoutScope: () => db, ...db };
    const platformOrg: any = { requirePlatformContext: jest.fn().mockResolvedValue(ctx) };
    const lifecycle = new FiscalPeriodLifecycleService(prisma);
    return { calls, service: new FiscalPeriodsService(prisma, platformOrg, lifecycle) };
  };

  const expectLockedThenChecked = (calls: string[]) => {
    expect(calls).not.toContain('lock-outside-tx');
    expect(calls).not.toContain('check-outside-tx');
    expect(calls).not.toContain('write-outside-tx');
    expect(calls.indexOf('lock')).toBeGreaterThan(-1);
    expect(calls.indexOf('lock')).toBeLessThan(calls.indexOf('check'));
    expect(calls.lastIndexOf('check')).toBeLessThan(calls.indexOf('write'));
  };

  it('create: lock, check, write inside one transaction', async () => {
    const { calls, service } = build();
    await service.create({ name: '2026-08', start_date: '2026-08-01', end_date: '2026-08-31' } as any);
    expectLockedThenChecked(calls);
  });

  it('update with dates: lock, check, write inside one transaction', async () => {
    const { calls, service } = build();
    await service.update(6, { start_date: '2027-01-01', end_date: '2027-01-31' } as any);
    expectLockedThenChecked(calls);
  });
});
