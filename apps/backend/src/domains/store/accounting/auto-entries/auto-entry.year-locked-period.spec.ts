import { VendixHttpException } from '../../../../common/errors';
import { AutoEntryService } from './auto-entry.service';

/**
 * C1 (Parte C, r3 H16) — a closed fiscal year is irreversible. Creating the
 * month for an auto-entry inside it surfaces as FISCAL_PERIOD_CLOSED, the code
 * the failure service treats as NOT retryable (no retry loop), instead of the
 * lifecycle's FISCAL_PERIOD_YEAR_LOCKED.
 */
describe('AutoEntryService.ensureMonthlyFiscalPeriod · closed year', () => {
  const build = (opts: { yearLocked: boolean }) => {
    const tx: any = {
      $executeRaw: jest.fn().mockResolvedValue(1),
      fiscal_periods: {
        // No month covers the date and the name is free: it would be created.
        findFirst: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockResolvedValue({
          id: 40,
          status: 'open',
          start_date: new Date('2026-03-01T00:00:00.000Z'),
          end_date: new Date('2026-03-31T23:59:59.999Z'),
        }),
      },
      fiscal_close_sessions: {
        findFirst: jest
          .fn()
          .mockResolvedValue(opts.yearLocked ? { id: 1, period_year: 2026 } : null),
      },
    };
    const prisma: any = {
      withoutScope: jest.fn().mockReturnValue({
        $transaction: jest.fn((cb: any) => cb(tx)),
      }),
    };
    const service = new AutoEntryService(
      prisma,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
    );
    return { service, tx };
  };

  const ensure = (service: AutoEntryService) =>
    (service as any).ensureMonthlyFiscalPeriod(
      1,
      77,
      new Date('2026-03-15T00:00:00.000Z'),
    );

  it('translates FISCAL_PERIOD_YEAR_LOCKED to FISCAL_PERIOD_CLOSED and creates nothing', async () => {
    const { service, tx } = build({ yearLocked: true });

    const error: any = await ensure(service).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(VendixHttpException);
    expect(error.errorCode).toBe('FISCAL_PERIOD_CLOSED');
    expect(error.errorCode).not.toBe('FISCAL_PERIOD_YEAR_LOCKED');
    expect(error.message).toContain('FISCAL_PERIOD_YEAR_LOCKED');
    expect(tx.fiscal_periods.create).not.toHaveBeenCalled();
  });

  it('control: with the year open the month is created normally', async () => {
    const { service, tx } = build({ yearLocked: false });

    const period = await ensure(service);

    expect(tx.fiscal_periods.create).toHaveBeenCalledTimes(1);
    expect(period.id).toBe(40);
  });
});
