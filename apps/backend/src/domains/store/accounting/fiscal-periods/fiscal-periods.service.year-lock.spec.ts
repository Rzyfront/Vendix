import { RequestContextService } from '../../../../common/context/request-context.service';
import { FiscalPeriodsService } from './fiscal-periods.service';
import { FiscalPeriodLifecycleService } from './fiscal-period-lifecycle.service';

/**
 * C1 (Parte C, r4 H4) — manual create / move / delete of a month runs inside
 * one transaction that takes the entity+year lock BEFORE checking the closed
 * annual close (same order as closePeriod), so a concurrent annual close
 * serializes with it.
 */
describe('FiscalPeriodsService · r4 H4 (lock del año en el CRUD manual)', () => {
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

  const build = () => {
    const calls: string[] = [];
    let inTx = false;
    const prisma: any = {
      $transaction: jest.fn(async (cb: any) => {
        inTx = true;
        calls.push('begin');
        try {
          return await cb(prisma);
        } finally {
          inTx = false;
          calls.push('end');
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
        deleteMany: jest.fn(async () => {
          calls.push(inTx ? 'write' : 'write-outside-tx');
          return { count: 1 };
        }),
      },
      accounting_entries: { count: jest.fn().mockResolvedValue(0) },
      fiscal_close_sessions: {
        findFirst: jest.fn(async () => {
          calls.push(inTx ? 'check' : 'check-outside-tx');
          return null;
        }),
      },
    };
    const scope: any = { resolveAccountingEntityForFiscal: jest.fn().mockResolvedValue({ id: 77 }) };
    const lifecycle = new FiscalPeriodLifecycleService(prisma);
    return { calls, service: new FiscalPeriodsService(prisma, scope, lifecycle) };
  };
  const run = <T>(fn: () => Promise<T>) => RequestContextService.run(ctx, fn);

  const expectLockedThenChecked = (calls: string[]) => {
    expect(calls).not.toContain('lock-outside-tx');
    // `findOne` reads year_locked for display before the write (outside the
    // transaction); the guard that matters is the in-transaction check.
    expect(calls).not.toContain('write-outside-tx');
    expect(calls.indexOf('lock')).toBeGreaterThan(-1);
    expect(calls.indexOf('lock')).toBeLessThan(calls.indexOf('check'));
    expect(calls.lastIndexOf('check')).toBeLessThan(calls.indexOf('write'));
  };

  it('create: lock, then check, then write, all inside one transaction', async () => {
    const { calls, service } = build();
    await run(() =>
      service.create({ name: '2026-08', start_date: '2026-08-01', end_date: '2026-08-31' } as any),
    );
    expectLockedThenChecked(calls);
  });

  it('update with dates: locks both the old and the new range before checking', async () => {
    const { calls, service } = build();
    await run(() =>
      service.update(6, { start_date: '2027-01-01', end_date: '2027-01-31' } as any),
    );
    expectLockedThenChecked(calls);
    expect(calls.filter((c) => c === 'lock')).toHaveLength(2); // 2026 and 2027
  });

  it('remove: lock, then check, then delete, all inside one transaction', async () => {
    const { calls, service } = build();
    await run(() => service.remove(6));
    expectLockedThenChecked(calls);
  });
});
