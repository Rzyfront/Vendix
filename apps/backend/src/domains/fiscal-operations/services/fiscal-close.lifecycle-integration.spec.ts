import { FiscalCloseService } from './fiscal-close.service';
import { FiscalPeriodLifecycleService } from '../../store/accounting/fiscal-periods/fiscal-period-lifecycle.service';
import { RequestContextService } from '../../../common/context/request-context.service';

// Only the outbox is mocked: the close session goes through the REAL
// lifecycle service, which records `fiscal_period.closed` in the same tx.
const record = jest.fn();
jest.mock('../../store/workflows/engine/workflow-trigger.outbox', () => ({
  recordTriggerEvent: (...args: unknown[]) => record(...args),
}));

/**
 * C1 (r3 H16) — a fiscal close session closes its month through the single
 * accounting lifecycle: exactly one `fiscal_period.closed` per month.
 */
describe('FiscalCloseService.close + FiscalPeriodLifecycleService (integración)', () => {
  const ctx = {
    user_id: 9,
    organization_id: 1,
    store_id: 2,
    roles: ['admin'],
    is_owner: false,
    is_super_admin: false,
  } as any;
  const context = {
    organization_id: 1,
    store_id: 2,
    accounting_entity_id: 77,
  } as any;

  const passedCheck = {
    id: 1,
    check_key: 'journal_entries_posted',
    title: 'Asientos contabilizados',
    blocking: true,
    status: 'passed',
    metadata: { count: 0 },
  };

  /** Prisma-like status filter: a plain value or `{ in: [...] }`. */
  const statusMatches = (filter: any, status: string) =>
    filter === undefined ||
    (typeof filter === 'object' ? filter.in.includes(status) : filter === status);

  /**
   * Stateful in-memory mock shared by prisma and tx: one approved monthly
   * session (2026-05) and its engine-created month with `periodStatus`.
   */
  const build = (periodStatus: 'open' | 'closed') => {
    const session: any = {
      id: 10,
      organization_id: 1,
      store_id: 2,
      accounting_entity_id: 77,
      fiscal_period_id: null,
      close_type: 'monthly',
      status: 'approved',
      period_year: 2026,
      period_month: 5,
      period_start: new Date('2026-05-01T00:00:00.000Z'),
      period_end: new Date('2026-05-31T00:00:00.000Z'),
    };
    const period: any = {
      id: 33,
      organization_id: 1,
      accounting_entity_id: 77,
      name: '2026-05',
      status: periodStatus,
      start_date: new Date(Date.UTC(2026, 4, 1)),
      end_date: new Date(Date.UTC(2026, 5, 0, 23, 59, 59, 999)),
    };

    const tx: any = {
      $executeRaw: jest.fn().mockResolvedValue(1),
      $queryRaw: jest.fn().mockResolvedValue([]),
      fiscal_close_sessions: {
        findFirst: jest.fn(async ({ where }: any) => {
          // Annual-close lock lookup: no closed year.
          if (where?.close_type === 'annual') return null;
          return where?.id === session.id
            ? { ...session, checks: [{ ...passedCheck }] }
            : null;
        }),
        updateMany: jest.fn(async ({ where, data }: any) => {
          if (where.id !== session.id || !statusMatches(where.status, session.status)) {
            return { count: 0 };
          }
          Object.assign(session, data);
          return { count: 1 };
        }),
        update: jest.fn(async ({ data }: any) => Object.assign(session, data)),
        findUniqueOrThrow: jest.fn(async () => ({ ...session })),
      },
      fiscal_close_checks: {
        findMany: jest.fn().mockResolvedValue([
          { check_key: 'journal_entries_posted', status: 'passed', metadata: null },
        ]),
        upsert: jest.fn(),
      },
      fiscal_periods: {
        findMany: jest.fn(async () => [
          {
            id: period.id,
            status: period.status,
            start_date: period.start_date,
            end_date: period.end_date,
          },
        ]),
        findFirst: jest.fn(async ({ where }: any) => {
          if (where?.id !== period.id) return null;
          if (where.organization_id !== undefined && where.organization_id !== period.organization_id) {
            return null;
          }
          return { ...period };
        }),
        updateMany: jest.fn(async ({ where, data }: any) => {
          if (where.id !== period.id || !statusMatches(where.status, period.status)) {
            return { count: 0 };
          }
          Object.assign(period, data);
          return { count: 1 };
        }),
        findUniqueOrThrow: jest.fn(async () => ({ ...period })),
        create: jest.fn(),
      },
      accounting_entries: { count: jest.fn().mockResolvedValue(0) },
      fiscal_operation_events: { create: jest.fn().mockResolvedValue({}) },
    };
    const prisma: any = {
      ...tx,
      $transaction: jest.fn((callback: any) => callback(tx)),
    };

    const lifecycle = new FiscalPeriodLifecycleService(prisma);
    const eventEmitter = { emit: jest.fn() };
    const service = new FiscalCloseService(
      prisma,
      eventEmitter as any,
      { logForResource: jest.fn() } as any,
      lifecycle,
    );
    // The checks hit many unrelated tables; they all pass here.
    (service as any).evaluateChecks = jest.fn().mockResolvedValue([
      {
        check_key: 'journal_entries_posted',
        title: 'Asientos contabilizados',
        description: 'Sin borradores en el período',
        blocking: true,
        status: 'passed',
        result_summary: 'Sin hallazgos bloqueantes',
        metadata: { count: 0 },
      },
    ]);
    const closePeriodSpy = jest.spyOn(lifecycle, 'closePeriod');

    return { service, tx, prisma, session, period, eventEmitter, closePeriodSpy };
  };

  const closedEvents = () =>
    record.mock.calls.filter(([, event]) => event === 'fiscal_period.closed');

  beforeEach(() => record.mockReset());

  it('cierra la sesión con el mes abierto y emite exactamente un fiscal_period.closed en la misma tx', async () => {
    const { service, tx, session, period, eventEmitter, closePeriodSpy } = build('open');

    const result = await RequestContextService.run(ctx, () =>
      service.close([context], 10),
    );

    // Observable outcome: the session and its month are closed.
    expect(result.status).toBe('closed');
    expect(session.status).toBe('closed');
    expect(period.status).toBe('closed');
    expect(session.fiscal_period_id).toBe(33);

    // The month was closed by the real lifecycle with a conditional update.
    expect(closePeriodSpy).toHaveBeenCalledTimes(1);
    expect(closePeriodSpy).toHaveBeenCalledWith(
      33,
      expect.objectContaining({ tx, source: 'fiscal_close', storeId: 2 }),
    );
    expect(tx.fiscal_periods.updateMany).toHaveBeenCalledTimes(1);
    expect(tx.fiscal_periods.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 33, status: { in: ['open', 'closing'] } },
        data: expect.objectContaining({ status: 'closed', closed_by_user_id: 9 }),
      }),
    );

    // Exactly one outbox event, recorded with the same transaction client.
    expect(record).toHaveBeenCalledTimes(1);
    expect(closedEvents()).toHaveLength(1);
    expect(record).toHaveBeenCalledWith(tx, 'fiscal_period.closed', {
      store_id: 2,
      fiscal_period_id: 33,
      name: '2026-05',
      end_date: period.end_date,
    });

    // Audit of the month close, atomic with it.
    expect(tx.fiscal_operation_events.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          event_type: 'fiscal_period_closed',
          resource_id: 33,
          metadata: expect.objectContaining({ source: 'fiscal_close' }),
        }),
      }),
    );
    expect(eventEmitter.emit).toHaveBeenCalledWith(
      'fiscal.close.closed',
      expect.objectContaining({ id: 10 }),
    );
  });

  it('con el mes ya cerrado desde Contabilidad, la sesión cierra sin emitir otro fiscal_period.closed', async () => {
    const { service, tx, session, period, closePeriodSpy } = build('closed');

    const result = await RequestContextService.run(ctx, () =>
      service.close([context], 10),
    );

    expect(result.status).toBe('closed');
    expect(session.status).toBe('closed');
    expect(period.status).toBe('closed');
    expect(session.fiscal_period_id).toBe(33);

    // The already-closed month is not closed again: no lifecycle call, no
    // period update, no outbox event.
    expect(closePeriodSpy).not.toHaveBeenCalled();
    expect(tx.fiscal_periods.updateMany).not.toHaveBeenCalled();
    expect(record).not.toHaveBeenCalled();
    expect(closedEvents()).toHaveLength(0);
  });
});
