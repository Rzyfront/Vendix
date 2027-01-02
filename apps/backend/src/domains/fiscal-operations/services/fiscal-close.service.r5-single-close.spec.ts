import { FiscalCloseService } from './fiscal-close.service';
import { FiscalPeriodLifecycleService } from '../../store/accounting/fiscal-periods/fiscal-period-lifecycle.service';
import { RequestContextService } from '../../../common/context/request-context.service';

jest.mock('../../store/workflows/engine/workflow-trigger.outbox', () => ({
  recordTriggerEvent: jest.fn(),
}));

// Reloj fijo: el cierre anual solo se permite con el año terminado (P1-2).
beforeAll(() => {
  jest.useFakeTimers({
    now: new Date('2027-01-15T15:00:00.000Z'),
    doNotFake: ['nextTick', 'queueMicrotask', 'setImmediate', 'setTimeout'],
  });
});
afterAll(() => jest.useRealTimers());

/**
 * r5 H1/H2 — con el ciclo de vida REAL: reabrir una sesión sigue funcionando
 * (la sesión propia queda excluida de la cascada) y el cierre anual es solo
 * del dueño o un administrador.
 */
describe('FiscalCloseService · r5 (reabrir sin chocar, cierre anual)', () => {
  const ctxFor = (roles: string[]) =>
    ({
      user_id: 9,
      organization_id: 1,
      store_id: 2,
      roles,
      is_owner: false,
      is_super_admin: false,
    }) as any;
  const context = { organization_id: 1, store_id: 2, accounting_entity_id: 77 } as any;
  const passedCheck = {
    id: 1,
    check_key: 'journal_entries_posted',
    title: 'Asientos contabilizados',
    blocking: true,
    status: 'passed',
    metadata: { count: 0 },
  };
  const statusMatches = (filter: any, status: string) =>
    filter === undefined ||
    (typeof filter === 'object' && filter !== null && 'in' in filter
      ? filter.in.includes(status)
      : filter === status);

  const build = (opts: {
    sessionStatus: string;
    closeType?: string;
    periodStatus?: string;
  }) => {
    const session: any = {
      id: 10,
      organization_id: 1,
      store_id: 2,
      accounting_entity_id: 77,
      fiscal_period_id: null,
      close_type: opts.closeType ?? 'monthly',
      status: opts.sessionStatus,
      period_year: 2026,
      period_month: opts.closeType === 'annual' ? null : 11,
      period_start: new Date(Date.UTC(2026, opts.closeType === 'annual' ? 0 : 10, 1)),
      period_end: new Date(Date.UTC(2026, opts.closeType === 'annual' ? 11 : 10, opts.closeType === 'annual' ? 31 : 30)),
    };
    const period: any = {
      id: 33,
      organization_id: 1,
      accounting_entity_id: 77,
      name: '2026-11',
      status: opts.periodStatus ?? 'open',
      start_date: new Date(Date.UTC(2026, 10, 1)),
      end_date: new Date(Date.UTC(2026, 11, 0, 23, 59, 59, 999)),
    };
    const tx: any = {
      $executeRaw: jest.fn().mockResolvedValue(1),
      $queryRaw: jest.fn().mockResolvedValue([]),
      fiscal_close_sessions: {
        findFirst: jest.fn(async ({ where }: any) => {
          if (where?.close_type === 'annual') return null;
          return where?.id === session.id
            ? { ...session, checks: [{ ...passedCheck }] }
            : null;
        }),
        // Cascada del ciclo de vida: sesiones no anuales cerradas que cubren el mes.
        findMany: jest.fn(async ({ where }: any) =>
          session.status === 'closed' &&
          session.close_type !== 'annual' &&
          where.status === 'closed' &&
          !(where.id?.not === session.id)
            ? [{ id: session.id }]
            : [],
        ),
        updateMany: jest.fn(async ({ where, data }: any) => {
          const ids = where.id?.in ?? [where.id];
          if (!ids.includes(session.id) || !statusMatches(where.status, session.status)) {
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
          { id: period.id, status: period.status, start_date: period.start_date, end_date: period.end_date },
        ]),
        findFirst: jest.fn(async ({ where }: any) =>
          where?.id === period.id ? { ...period } : null,
        ),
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
    const prisma: any = { ...tx, $transaction: jest.fn((cb: any) => cb(tx)) };
    const lifecycle = new FiscalPeriodLifecycleService(prisma);
    const service = new FiscalCloseService(
      prisma,
      { emit: jest.fn() } as any,
      { logForResource: jest.fn() } as any,
      lifecycle,
    );
    (service as any).evaluateChecks = jest.fn().mockResolvedValue([
      { ...passedCheck, description: 'x', result_summary: 'ok' },
    ]);
    (service as any).assertYearMonthsClosed = jest.fn().mockResolvedValue(undefined);
    return { service, tx, session, period, lifecycle };
  };

  const REASON = 'Ajuste de una factura que llegó tarde';

  it('H1/d: reabrir la sesión reabre el mes y la sesión sola, sin FISCAL_CLOSE_SESSION_STATE_CHANGED', async () => {
    const { service, session, period, lifecycle } = build({
      sessionStatus: 'closed',
      periodStatus: 'closed',
    });
    const spy = jest.spyOn(lifecycle, 'reopenPeriod');
    const result = await RequestContextService.run(ctxFor(['admin']), () =>
      service.reopen([context], 10, { reason: REASON } as any),
    );
    expect(result.status).toBe('reopened');
    expect(session.status).toBe('reopened');
    expect(period.status).toBe('open');
    expect(spy).toHaveBeenCalledWith(
      33,
      expect.objectContaining({ exceptSessionId: 10 }),
    );
  });

  it('H2: el contador (no admin) no cierra el año: 403 FISCAL_ANNUAL_CLOSE_FORBIDDEN antes de evaluar controles', async () => {
    const { service, session } = build({ sessionStatus: 'ready', closeType: 'annual' });
    const runChecks = jest.spyOn(service, 'runChecks');
    const error: any = await RequestContextService.run(ctxFor(['accountant']), () =>
      service.close([context], 10),
    ).catch((e) => e);
    expect(error.errorCode).toBe('FISCAL_ANNUAL_CLOSE_FORBIDDEN');
    expect(error.getStatus()).toBe(403);
    expect(error.getResponse().message).toContain('El cierre anual es irreversible');
    expect(runChecks).not.toHaveBeenCalled();
    expect(session.status).toBe('ready');
  });

  it('H2: un administrador sí cierra el año', async () => {
    const { service, session } = build({ sessionStatus: 'ready', closeType: 'annual' });
    const result = await RequestContextService.run(ctxFor(['admin']), () =>
      service.close([context], 10),
    );
    expect(result.status).toBe('closed');
    expect(session.status).toBe('closed');
  });

  it('H2: el contador sigue cerrando el mes', async () => {
    const { service, period } = build({ sessionStatus: 'approved' });
    const result = await RequestContextService.run(ctxFor(['accountant']), () =>
      service.close([context], 10),
    );
    expect(result.status).toBe('closed');
    expect(period.status).toBe('closed');
  });

  describe('P1-2: el año tiene que haber terminado en Colombia', () => {
    afterEach(() => jest.setSystemTime(new Date('2027-01-15T15:00:00.000Z')));

    it.each([
      ['el 15 de diciembre', '2026-12-15T15:00:00.000Z', ctxFor(['admin'])],
      // Ya es 1 de enero en UTC, pero en Colombia son las 23:59 del 31.
      ['el 31 de diciembre a las 23:59', '2027-01-01T04:59:00.000Z', ctxFor(['admin'])],
      ['como superadmin', '2026-12-15T15:00:00.000Z', { ...ctxFor([]), is_super_admin: true }],
    ])('rechaza cerrar 2026 %s, sin evaluar ni escribir', async (_when, now, ctx) => {
      jest.setSystemTime(new Date(now));
      const { service, session, tx } = build({ sessionStatus: 'ready', closeType: 'annual' });
      const runChecks = jest.spyOn(service, 'runChecks');
      const error: any = await RequestContextService.run(ctx, () =>
        service.close([context], 10),
      ).catch((e) => e);
      expect(error.errorCode).toBe('FISCAL_ANNUAL_CLOSE_YEAR_NOT_ENDED');
      expect(error.getStatus()).toBe(409);
      expect(error.getResponse().message).toBe(
        'El año 2026 todavía no ha terminado. El cierre anual es irreversible: podrás hacerlo desde el 1 de enero de 2027 (hora de Colombia).',
      );
      expect(runChecks).not.toHaveBeenCalled();
      expect(tx.fiscal_close_sessions.updateMany).not.toHaveBeenCalled();
      expect(session.status).toBe('ready');
    });

    it('lo permite desde el 1 de enero a las 00:00 de Colombia', async () => {
      jest.setSystemTime(new Date('2027-01-01T05:00:00.000Z'));
      const { service } = build({ sessionStatus: 'ready', closeType: 'annual' });
      const result = await RequestContextService.run(ctxFor(['admin']), () =>
        service.close([context], 10),
      );
      expect(result.status).toBe('closed');
    });

    it('el cierre mensual queda igual: el mes en curso se puede cerrar', async () => {
      jest.setSystemTime(new Date('2026-11-15T15:00:00.000Z'));
      const { service, period } = build({ sessionStatus: 'approved' });
      const result = await RequestContextService.run(ctxFor(['admin']), () =>
        service.close([context], 10),
      );
      expect(result.status).toBe('closed');
      expect(period.status).toBe('closed');
    });
  });
});
