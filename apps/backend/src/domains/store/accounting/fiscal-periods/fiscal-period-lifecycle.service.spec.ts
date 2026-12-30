import { RequestContextService } from '../../../../common/context/request-context.service';
import { VendixHttpException } from '../../../../common/errors';
import {
  FiscalPeriodLifecycleService,
  ensureFiscalMonthPeriodInTx,
} from './fiscal-period-lifecycle.service';

const record = jest.fn();
jest.mock('../../workflows/engine/workflow-trigger.outbox', () => ({
  recordTriggerEvent: (...args: unknown[]) => record(...args),
}));

/**
 * C1 (Parte C) — el único cierre/reapertura de `fiscal_periods`.
 */
describe('FiscalPeriodLifecycleService · C1', () => {
  const admin = {
    user_id: 9,
    organization_id: 1,
    store_id: 2,
    roles: ['admin'],
    is_owner: false,
    is_super_admin: false,
  };
  const manager = { ...admin, roles: ['manager'] };
  const period = {
    id: 6,
    organization_id: 1,
    accounting_entity_id: 77,
    name: '2026-10',
    status: 'open',
    start_date: new Date('2026-10-01T00:00:00.000Z'),
    end_date: new Date('2026-10-31T00:00:00.000Z'),
  };
  const REASON = 'Ajuste de una factura que llegó tarde';

  const build = (overrides: {
    period?: any;
    updateCount?: number;
    drafts?: number;
    yearLocked?: boolean;
  } = {}) => {
    const row = overrides.period ?? period;
    const tx: any = {
      $executeRaw: jest.fn().mockResolvedValue(1),
      $queryRaw: jest.fn().mockResolvedValue([]),
      fiscal_periods: {
        findUnique: jest.fn().mockResolvedValue(row),
        // r2 H13: the lifecycle reads the period by id with findFirst (tenant
        // filter); the month creator looks up by coverage/name (no id).
        findFirst: jest.fn(async ({ where }: any) =>
          where?.id !== undefined ? row : null,
        ),
        create: jest.fn(async ({ data }: any) => ({
          id: 40,
          status: data.status,
          start_date: data.start_date,
          end_date: data.end_date,
        })),
        updateMany: jest
          .fn()
          .mockResolvedValue({ count: overrides.updateCount ?? 1 }),
        findUniqueOrThrow: jest.fn().mockResolvedValue({
          ...row,
          status: row.status === 'open' ? 'closed' : 'open',
        }),
      },
      accounting_entries: {
        count: jest.fn().mockResolvedValue(overrides.drafts ?? 0),
      },
      fiscal_close_sessions: {
        findFirst: jest
          .fn()
          .mockResolvedValue(overrides.yearLocked ? { id: 1, period_year: 2026 } : null),
        // r5 H1: la reapertura pasa a `reopened` las sesiones que cubren el mes.
        findMany: jest.fn().mockResolvedValue([]),
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
      fiscal_operation_events: { create: jest.fn().mockResolvedValue({}) },
    };
    const prisma: any = {
      $transaction: jest.fn((cb: any) => cb(tx)),
      fiscal_close_sessions: tx.fiscal_close_sessions,
    };
    return { tx, prisma, service: new FiscalPeriodLifecycleService(prisma) };
  };

  /** SQL del bloqueo por entidad y año (lo comparte el cierre anual). */
  const lockSql = (tx: any) =>
    tx.$executeRaw.mock.calls.map(([strings, ...values]: any[]) => ({
      sql: (strings as string[]).join('?'),
      values,
    }));
  const LOCK_SQL =
    "SELECT pg_advisory_xact_lock(hashtext('fiscal_year_lock'), hashtext(?::text || ':' || ?::text))";

  const run = <T>(ctx: any, fn: () => T) => RequestContextService.run(ctx, fn);
  const code = async (promise: Promise<unknown>) => {
    try {
      await promise;
    } catch (error: any) {
      expect(error).toBeInstanceOf(VendixHttpException);
      return error.getResponse().error_code ?? error.getResponse().code;
    }
    throw new Error('expected a rejection');
  };

  beforeEach(() => record.mockReset());

  describe('closePeriod', () => {
    it.each([
      'accounting',
      'fiscal_close',
      'organization',
      'superadmin',
      'vex',
    ] as const)('closes from the %s door and emits fiscal_period.closed', async (source) => {
      const { service, tx } = build();

      const closed = await run(manager, () =>
        service.closePeriod(6, { source }),
      );

      expect(closed.status).toBe('closed');
      expect(tx.fiscal_periods.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 6, status: { in: ['open', 'closing'] } },
          data: expect.objectContaining({
            status: 'closed',
            closed_by_user_id: 9,
          }),
        }),
      );
      expect(record).toHaveBeenCalledWith(tx, 'fiscal_period.closed', {
        store_id: 2,
        fiscal_period_id: 6,
        name: '2026-10',
        end_date: period.end_date,
      });
      expect(tx.fiscal_operation_events.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          event_type: 'fiscal_period_closed',
          resource_type: 'fiscal_period',
          resource_id: 6,
          accounting_entity_id: 77,
          metadata: { source },
        }),
      });
    });

    it('uses the transaction of the caller when it passes one', async () => {
      const { service, tx, prisma } = build();
      await run(manager, () =>
        service.closePeriod(6, { source: 'fiscal_close', tx }),
      );
      expect(prisma.$transaction).not.toHaveBeenCalled();
      expect(record).toHaveBeenCalledWith(tx, 'fiscal_period.closed', expect.anything());
    });

    it('race: when another close won, 0 rows updated -> FISCAL_PERIOD_NOT_OPEN and no event', async () => {
      const { service, tx } = build({ updateCount: 0 });
      expect(
        await code(run(manager, () => service.closePeriod(6, { source: 'accounting' }))),
      ).toBe('FISCAL_PERIOD_NOT_OPEN');
      expect(record).not.toHaveBeenCalled();
      expect(tx.fiscal_operation_events.create).not.toHaveBeenCalled();
    });

    it('an already closed period -> FISCAL_PERIOD_NOT_OPEN', async () => {
      const { service, tx } = build({ period: { ...period, status: 'closed' } });
      expect(
        await code(run(manager, () => service.closePeriod(6, { source: 'accounting' }))),
      ).toBe('FISCAL_PERIOD_NOT_OPEN');
      expect(tx.fiscal_periods.updateMany).not.toHaveBeenCalled();
    });

    it('draft entries block the close with FISCAL_PERIOD_HAS_DRAFT_ENTRIES', async () => {
      const { service, tx } = build({ drafts: 2 });
      const error: any = await run(manager, () =>
        service.closePeriod(6, { source: 'accounting' }),
      ).catch((e) => e);
      expect(error).toBeInstanceOf(VendixHttpException);
      expect(error.getStatus()).toBe(409);
      expect(error.errorCode).toBe('FISCAL_PERIOD_HAS_DRAFT_ENTRIES');
      expect(tx.fiscal_periods.updateMany).not.toHaveBeenCalled();
    });

    it('an import took its initial stock out and has not published the entries -> ACC_CONFLICT_001 (importer §6.5.1)', async () => {
      const { service, tx } = build();
      tx.$queryRaw.mockResolvedValueOnce([{ run_id: 3, status: 'applying', prefix: '1435', entry_id: 5, entity_id: 77 }]);
      // The load is out: voided, and its reversal counts.
      tx.accounting_entries.findMany = jest.fn()
        .mockResolvedValueOnce([{ id: 5, status: 'voided', reversal_of_entry_id: null }])
        .mockResolvedValueOnce([{ id: 6, status: 'posted', reversal_of_entry_id: 5 }]);
      const error: any = await run(manager, () =>
        service.closePeriod(6, { source: 'accounting' }),
      ).catch((e) => e);
      expect(error).toBeInstanceOf(VendixHttpException);
      expect(error.errorCode).toBe('ACC_CONFLICT_001');
      expect(error.message).toContain('Inventario inicial revertido, falta publicar los asientos');
      // The way out when somebody voided the entries by hand.
      expect(error.message).toContain('deshaz la importación en el Importador');
      expect(tx.fiscal_periods.updateMany).not.toHaveBeenCalled();
    });

    it.each([
      ['it failed', { in_time: true, waiting: false }, /«Corregir ahora»/, /Continuar|7 días/],
      ['the load was cut before it', { in_time: true, waiting: true }, /«Continuar»/, /Reintentar|7 días/],
      ['the 7 days are over', { in_time: false, waiting: false }, /7 días.*anula la reversión de la carga inicial/, /«/],
    ])('a sheet of the import did not load (%s) -> says which import, how much inventory is missing and what can still be done (importer, PERLA-U311 Q2)', async (_why, ways, said, never) => {
      const { service, tx } = build();
      tx.$queryRaw
        .mockResolvedValueOnce([{ run_id: 3, number: 12, status: 'partial', prefix: '1435', entry_id: 5, entity_id: 77 }])
        // An entry of the import counts; it said 1.000 and brought 700.
        .mockResolvedValueOnce([{ item_id: 1n, entry_id: 9, table_id: 1n, entity_id: 77 }])
        .mockResolvedValueOnce([{ prefix: '1435', entry_id: 5, entity_id: 77, amount: '1000.00', expected: '1000.00', accepted: null, stock_undone: false, period_id: 6, month: 'Octubre 2026', starts: new Date('2026-10-01') }])
        .mockResolvedValueOnce([{ code: '143505', net: '700.00', undone_at: null }])
        .mockResolvedValueOnce([{ id: 3 }])
        .mockResolvedValueOnce([ways]);
      // The chain of the load is read for the gap, and again to know that it is still out.
      tx.accounting_entries.findMany = jest.fn()
        .mockResolvedValueOnce([{ id: 5, status: 'voided', reversal_of_entry_id: null }])
        .mockResolvedValueOnce([{ id: 6, status: 'posted', reversal_of_entry_id: 5 }])
        .mockResolvedValueOnce([{ id: 5, status: 'voided', reversal_of_entry_id: null }])
        .mockResolvedValueOnce([{ id: 6, status: 'posted', reversal_of_entry_id: 5 }]);
      const error: any = await run(manager, () => service.closePeriod(6, { source: 'accounting' })).catch((e) => e);
      expect(error.errorCode).toBe('ACC_CONFLICT_001');
      expect(error.message).toContain('a la importación #12 le faltan $300');
      expect(error.message).toMatch(said);
      expect(error.message).not.toMatch(never);
      expect(tx.fiscal_periods.updateMany).not.toHaveBeenCalled();
    });

    it('takes the entity+year advisory lock inside the transaction (H17)', async () => {
      const { service, tx } = build();
      await run(manager, () => service.closePeriod(6, { source: 'accounting' }));
      expect(lockSql(tx)).toEqual([{ sql: LOCK_SQL, values: [77, 2026] }]);
    });
  });

  describe('reopenPeriod', () => {
    const closedPeriod = { ...period, status: 'closed' };

    it('without admin -> 403 FISCAL_PERIOD_REOPEN_FORBIDDEN', async () => {
      const { service, tx } = build({ period: closedPeriod });
      const error: any = await run(manager, () =>
        service.reopenPeriod(6, { source: 'accounting', reason: REASON }),
      ).catch((e) => e);
      expect(error).toBeInstanceOf(VendixHttpException);
      expect(error.getStatus()).toBe(403);
      expect(error.errorCode).toBe('FISCAL_PERIOD_REOPEN_FORBIDDEN');
      expect(tx.fiscal_periods.updateMany).not.toHaveBeenCalled();
    });

    it('short reason -> 400 FISCAL_PERIOD_REOPEN_REASON_REQUIRED', async () => {
      const { service } = build({ period: closedPeriod });
      const error: any = await run(admin, () =>
        service.reopenPeriod(6, { source: 'accounting', reason: 'muy corto' }),
      ).catch((e) => e);
      expect(error.getStatus()).toBe(400);
      expect(error.errorCode).toBe('FISCAL_PERIOD_REOPEN_REASON_REQUIRED');
    });

    it('a reason padded with spaces does not count', async () => {
      const { service } = build({ period: closedPeriod });
      const error: any = await run(admin, () =>
        service.reopenPeriod(6, { source: 'accounting', reason: `   ${'a'.repeat(5)}   ` }),
      ).catch((e) => e);
      expect(error.getStatus()).toBe(400);
      expect(error.errorCode).toBe('FISCAL_PERIOD_REOPEN_REASON_REQUIRED');
    });

    it('locked year -> 409 FISCAL_PERIOD_YEAR_LOCKED with the art. 57 message', async () => {
      const { service, tx } = build({ period: closedPeriod, yearLocked: true });
      const error: any = await run(admin, () =>
        service.reopenPeriod(6, { source: 'accounting', reason: REASON }),
      ).catch((e) => e);
      expect(error.getStatus()).toBe(409);
      expect(error.errorCode).toBe('FISCAL_PERIOD_YEAR_LOCKED');
      expect(JSON.stringify(error.getResponse())).toContain('art. 57');
      // H17: el bloqueo se toma antes de comprobar el año.
      expect(lockSql(tx)).toEqual([{ sql: LOCK_SQL, values: [77, 2026] }]);
      expect(tx.$executeRaw.mock.invocationCallOrder[0]).toBeLessThan(
        tx.fiscal_close_sessions.findFirst.mock.invocationCallOrder[0],
      );
      expect(tx.fiscal_close_sessions.findFirst).toHaveBeenCalledWith({
        where: {
          accounting_entity_id: 77,
          close_type: 'annual',
          status: 'closed',
          period_year: 2026,
        },
        select: { id: true, period_year: true },
      });
      expect(tx.fiscal_periods.updateMany).not.toHaveBeenCalled();
    });

    it.each([
      ['admin', { ...admin, roles: ['admin'] }],
      ['owner', { ...admin, roles: [], is_owner: true }],
    ])('%s reopens, clears the closer and audits reason + source', async (_l, ctx) => {
      const { service, tx } = build({ period: closedPeriod });

      const reopened = await run(ctx, () =>
        service.reopenPeriod(6, { source: 'organization', reason: REASON }),
      );

      expect(reopened.status).toBe('open');
      expect(tx.fiscal_periods.updateMany).toHaveBeenCalledWith({
        where: { id: 6, status: 'closed' },
        data: { status: 'open', closed_by_user_id: null, closed_at: null },
      });
      expect(tx.fiscal_operation_events.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          event_type: 'fiscal_period_reopened',
          resource_type: 'fiscal_period',
          resource_id: 6,
          actor_user_id: 9,
          metadata: {
            reason: REASON,
            source: 'organization',
            reopened_close_session_ids: [],
          },
        }),
      });
    });

    it.each([['Admin'], ['ADMIN'], ['ORG_ADMIN'], ['org_admin']])(
      'a custom role named %s cannot reopen (H17)',
      async (role) => {
        const { service, tx } = build({ period: closedPeriod });
        const error: any = await run({ ...admin, roles: [role] }, () =>
          service.reopenPeriod(6, { source: 'accounting', reason: REASON }),
        ).catch((e) => e);
        expect(error.errorCode).toBe('FISCAL_PERIOD_REOPEN_FORBIDDEN');
        expect(tx.fiscal_periods.updateMany).not.toHaveBeenCalled();
      },
    );

    it('a period that is not closed -> SYS_CONFLICT_001', async () => {
      const { service, tx } = build({ period });
      const error: any = await run(admin, () =>
        service.reopenPeriod(6, { source: 'accounting', reason: REASON }),
      ).catch((e) => e);
      expect(error.errorCode).toBe('SYS_CONFLICT_001');
      expect(tx.fiscal_periods.updateMany).not.toHaveBeenCalled();
    });

    it('the superadmin source is exempt from the owner/admin rule but not from the reason', async () => {
      const { service } = build({ period: closedPeriod });
      const ok = await run(manager, () =>
        service.reopenPeriod(6, { source: 'superadmin', reason: REASON }),
      );
      expect(ok.status).toBe('open');
      const error: any = await run(manager, () =>
        service.reopenPeriod(6, { source: 'superadmin', reason: 'corto' }),
      ).catch((e) => e);
      expect(error.getStatus()).toBe(400);
    });

    it('race: 0 rows updated rejects without auditing', async () => {
      const { service, tx } = build({ period: closedPeriod, updateCount: 0 });
      await expect(
        run(admin, () =>
          service.reopenPeriod(6, { source: 'accounting', reason: REASON }),
        ),
      ).rejects.toMatchObject({ errorCode: 'SYS_CONFLICT_001' });
      expect(tx.fiscal_operation_events.create).not.toHaveBeenCalled();
    });
  });

  describe('cross-year period (r2 H1)', () => {
    // A manual period from 1-Dec-2026 to 31-Jan-2027; 2026 is annually closed.
    const crossYear = {
      ...period,
      name: 'Dic 2026 - Ene 2027',
      start_date: new Date('2026-12-01T00:00:00.000Z'),
      end_date: new Date('2027-01-31T23:59:59.999Z'),
    };
    const locked2026 = (tx: any) =>
      tx.fiscal_close_sessions.findFirst.mockImplementation(async ({ where }: any) => {
        const years: number[] =
          typeof where.period_year === 'number' ? [where.period_year] : where.period_year.in;
        return years.includes(2026) ? { id: 1, period_year: 2026 } : null;
      });

    it('reopen rejects with FISCAL_PERIOD_YEAR_LOCKED when the start year is closed', async () => {
      const { service, tx } = build({ period: { ...crossYear, status: 'closed' } });
      locked2026(tx);
      const error: any = await run(admin, () =>
        service.reopenPeriod(6, { source: 'accounting', reason: REASON }),
      ).catch((e) => e);
      expect(error).toBeInstanceOf(VendixHttpException);
      expect(error.errorCode).toBe('FISCAL_PERIOD_YEAR_LOCKED');
      expect(JSON.stringify(error.getResponse())).toContain('2026');
      expect(tx.fiscal_periods.updateMany).not.toHaveBeenCalled();
      expect(tx.fiscal_operation_events.create).not.toHaveBeenCalled();
    });

    it('close rejects with FISCAL_PERIOD_YEAR_LOCKED when the start year is closed', async () => {
      const { service, tx } = build({ period: crossYear });
      locked2026(tx);
      const error: any = await run(manager, () =>
        service.closePeriod(6, { source: 'accounting' }),
      ).catch((e) => e);
      expect(error).toBeInstanceOf(VendixHttpException);
      expect(error.errorCode).toBe('FISCAL_PERIOD_YEAR_LOCKED');
      expect(tx.fiscal_periods.updateMany).not.toHaveBeenCalled();
      expect(record).not.toHaveBeenCalled();
    });

    it('reopen locks both years (ascending) before checking them', async () => {
      const { service, tx } = build({ period: { ...crossYear, status: 'closed' } });
      await run(admin, () =>
        service.reopenPeriod(6, { source: 'accounting', reason: REASON }),
      );
      expect(lockSql(tx)).toEqual([
        { sql: LOCK_SQL, values: [77, 2026] },
        { sql: LOCK_SQL, values: [77, 2027] },
      ]);
      expect(tx.$executeRaw.mock.invocationCallOrder[1]).toBeLessThan(
        tx.fiscal_close_sessions.findFirst.mock.invocationCallOrder[0],
      );
      expect(tx.fiscal_close_sessions.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ period_year: { in: [2026, 2027] } }),
        }),
      );
    });

    it('close locks both years before checking them', async () => {
      const { service, tx } = build({ period: crossYear });
      await run(manager, () => service.closePeriod(6, { source: 'accounting' }));
      expect(lockSql(tx)).toEqual([
        { sql: LOCK_SQL, values: [77, 2026] },
        { sql: LOCK_SQL, values: [77, 2027] },
      ]);
      expect(tx.fiscal_close_sessions.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ period_year: { in: [2026, 2027] } }),
        }),
      );
    });

    it('assertCanReopen checks every year when the start of the range is given', async () => {
      const { service, tx } = build();
      locked2026(tx);
      await expect(
        run(admin, () =>
          service.assertCanReopen({
            reason: REASON,
            source: 'fiscal_close',
            accountingEntityId: 77,
            periodStart: crossYear.start_date,
            periodEnd: crossYear.end_date,
          }),
        ),
      ).rejects.toMatchObject({ errorCode: 'FISCAL_PERIOD_YEAR_LOCKED' });
    });

    it('isRangeLocked is true when any year of the range is closed', async () => {
      const { service, tx } = build();
      locked2026(tx);
      expect(await service.isRangeLocked(77, crossYear.start_date, crossYear.end_date)).toBe(true);
      expect(await service.isRangeLocked(null, crossYear.start_date, crossYear.end_date)).toBe(false);
    });
  });

  describe('tenant scoping (r2 H13)', () => {
    const closedPeriod = { ...period, status: 'closed' };

    it('close reads the period with the tenant filter (entity + context organization)', async () => {
      const { service, tx } = build();
      await run(manager, () =>
        service.closePeriod(6, { source: 'accounting', accountingEntityId: 77 }),
      );
      expect(tx.fiscal_periods.findUnique).not.toHaveBeenCalled();
      expect(tx.fiscal_periods.findFirst).toHaveBeenCalledWith({
        where: { id: 6, accounting_entity_id: 77, organization_id: 1 },
      });
    });

    it('reopen reads the period with the tenant filter', async () => {
      const { service, tx } = build({ period: closedPeriod });
      await run(admin, () =>
        service.reopenPeriod(6, {
          source: 'accounting',
          reason: REASON,
          accountingEntityId: 77,
        }),
      );
      expect(tx.fiscal_periods.findUnique).not.toHaveBeenCalled();
      expect(tx.fiscal_periods.findFirst).toHaveBeenCalledWith({
        where: { id: 6, accounting_entity_id: 77, organization_id: 1 },
      });
    });

    it('a period of another tenant is not found -> ACC_FIND_003', async () => {
      const { service, tx } = build();
      // Real tenant semantics: the row only matches when the query carries
      // the owner organization, so removing the filter makes this test fail.
      tx.fiscal_periods.findFirst.mockImplementation(async ({ where }: any) =>
        where?.id === 6 && where?.organization_id === 1 ? period : null,
      );
      const otherTenant = { ...manager, organization_id: 999 };
      expect(
        await code(
          run(otherTenant, () => service.closePeriod(6, { source: 'accounting' })),
        ),
      ).toBe('ACC_FIND_003');
      expect(tx.fiscal_periods.findFirst).toHaveBeenCalledWith({
        where: { id: 6, organization_id: 999 },
      });
      expect(tx.fiscal_periods.updateMany).not.toHaveBeenCalled();
      // Control: the owner organization does find it.
      const closed = await run(manager, () =>
        service.closePeriod(6, { source: 'accounting' }),
      );
      expect(closed.status).toBe('closed');
    });

    it('close without an accounting entity is rejected like reopen (r3 H11)', async () => {
      const { service, tx } = build({
        period: { ...period, accounting_entity_id: null },
      });
      expect(
        await code(run(manager, () => service.closePeriod(6, { source: 'accounting' }))),
      ).toBe('MISSING_ACCOUNTING_ENTITY');
      expect(tx.fiscal_periods.updateMany).not.toHaveBeenCalled();
      expect(record).not.toHaveBeenCalled();
    });

    it('the superadmin door does not filter by the context organization', async () => {
      const { service, tx } = build({ period: closedPeriod });
      await run(manager, () =>
        service.reopenPeriod(6, { source: 'superadmin', reason: REASON }),
      );
      expect(tx.fiscal_periods.findFirst).toHaveBeenCalledWith({ where: { id: 6 } });
    });

    it('a super admin context does not filter by its own organization', async () => {
      const { service, tx } = build();
      await run({ ...manager, is_super_admin: true }, () =>
        service.closePeriod(6, { source: 'fiscal_close' }),
      );
      expect(tx.fiscal_periods.findFirst).toHaveBeenCalledWith({ where: { id: 6 } });
    });

    it('reopen without an accounting entity throws instead of skipping the audit', async () => {
      const { service, tx } = build({
        period: { ...closedPeriod, accounting_entity_id: null },
      });
      const error: any = await run(admin, () =>
        service.reopenPeriod(6, { source: 'accounting', reason: REASON }),
      ).catch((e) => e);
      expect(error).toBeInstanceOf(VendixHttpException);
      expect(error.errorCode).toBe('MISSING_ACCOUNTING_ENTITY');
      expect(tx.fiscal_periods.updateMany).not.toHaveBeenCalled();
      expect(tx.fiscal_operation_events.create).not.toHaveBeenCalled();
    });
  });

  describe('ensureMonthPeriod (H2)', () => {
    const params = { organization_id: 1, accounting_entity_id: 77, year: 2026, month: 2 };

    it('creates the month open with UTC edges and YYYY-MM name, inside the year lock', async () => {
      const { service, tx, prisma } = build();

      const result = await service.ensureMonthPeriod(params);

      expect(result).toEqual({
        id: 40,
        status: 'open',
        start_date: new Date('2026-02-01T00:00:00.000Z'),
        end_date: new Date('2026-02-28T23:59:59.999Z'),
      });
      expect(prisma.$transaction).toHaveBeenCalled();
      expect(lockSql(tx)).toEqual([{ sql: LOCK_SQL, values: [77, 2026] }]);
      expect(tx.$executeRaw.mock.invocationCallOrder[0]).toBeLessThan(
        tx.fiscal_periods.findFirst.mock.invocationCallOrder[0],
      );
      expect(tx.fiscal_periods.create).toHaveBeenCalledWith({
        data: {
          organization_id: 1,
          accounting_entity_id: 77,
          name: '2026-02',
          start_date: new Date('2026-02-01T00:00:00.000Z'),
          end_date: new Date('2026-02-28T23:59:59.999Z'),
          status: 'open',
        },
        select: { id: true, status: true, start_date: true, end_date: true },
      });
      // Cobertura por día: un mes creado a mano que termina a las 00:00 del
      // último día también cuenta.
      expect(tx.fiscal_periods.findFirst).toHaveBeenNthCalledWith(1, {
        where: {
          accounting_entity_id: 77,
          start_date: { lte: new Date('2026-02-01T00:00:00.000Z') },
          end_date: { gte: new Date('2026-02-28T00:00:00.000Z') },
        },
        orderBy: { start_date: 'desc' },
        select: { id: true, status: true, start_date: true, end_date: true },
      });
    });

    it('December ends on the 31st at 23:59:59.999 UTC', async () => {
      const { tx } = build();
      await ensureFiscalMonthPeriodInTx(tx, { ...params, month: 12 });
      expect(tx.fiscal_periods.create.mock.calls[0][0].data).toMatchObject({
        name: '2026-12',
        start_date: new Date('2026-12-01T00:00:00.000Z'),
        end_date: new Date('2026-12-31T23:59:59.999Z'),
      });
    });

    it('reuses the period that already covers the month (even closed) without creating', async () => {
      const { service, tx } = build({ yearLocked: true });
      const covering = {
        id: 5,
        status: 'closed',
        start_date: new Date('2026-02-01T00:00:00.000Z'),
        end_date: new Date('2026-02-28T00:00:00.000Z'),
      };
      tx.fiscal_periods.findFirst.mockResolvedValueOnce(covering);
      expect(await service.ensureMonthPeriod({ ...params, tx })).toEqual(covering);
      expect(tx.fiscal_periods.create).not.toHaveBeenCalled();
    });

    it('uses the caller transaction when it passes one', async () => {
      const { service, tx, prisma } = build();
      tx.fiscal_periods.findFirst.mockResolvedValueOnce({ id: 5, status: 'open' });
      await service.ensureMonthPeriod({ ...params, tx });
      expect(prisma.$transaction).not.toHaveBeenCalled();
    });

    it('a locked year rejects the creation with FISCAL_PERIOD_YEAR_LOCKED', async () => {
      const { service, tx } = build({ yearLocked: true });
      const error: any = await service
        .ensureMonthPeriod({ ...params, month: 7 })
        .catch((e) => e);
      expect(error).toBeInstanceOf(VendixHttpException);
      expect(error.errorCode).toBe('FISCAL_PERIOD_YEAR_LOCKED');
      expect(tx.fiscal_periods.create).not.toHaveBeenCalled();
    });

    it('a same-name period that does not cover the month -> SYS_CONFLICT_001 without INSERT', async () => {
      const { tx } = build();
      tx.fiscal_periods.findFirst
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce({ id: 3, status: 'closed' });
      await expect(ensureFiscalMonthPeriodInTx(tx, params)).rejects.toMatchObject({
        errorCode: 'SYS_CONFLICT_001',
      });
      expect(tx.fiscal_periods.create).not.toHaveBeenCalled();
    });

    it('rejects an invalid month', async () => {
      const { tx } = build();
      await expect(
        ensureFiscalMonthPeriodInTx(tx, { ...params, month: 13 }),
      ).rejects.toMatchObject({ errorCode: 'ACC_VALIDATE_002' });
    });
  });

  describe('assertRangeYearsOpen', () => {
    it('checks every year of the range', async () => {
      const { service, tx } = build({ yearLocked: true });
      tx.fiscal_close_sessions.findFirst.mockResolvedValueOnce({ id: 1, period_year: 2027 });
      await expect(
        service.assertRangeYearsOpen(
          77,
          new Date('2026-07-01T00:00:00.000Z'),
          new Date('2027-06-30T00:00:00.000Z'),
        ),
      ).rejects.toMatchObject({ errorCode: 'FISCAL_PERIOD_YEAR_LOCKED' });
      expect(tx.fiscal_close_sessions.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ period_year: { in: [2026, 2027] } }),
        }),
      );
    });
  });

  describe('isYearLocked', () => {
    it('is false without an accounting entity and true with a closed annual session', async () => {
      const { service } = build({ yearLocked: true });
      expect(await service.isYearLocked(null, 2026)).toBe(false);
      expect(await service.isYearLocked(77, 2026)).toBe(true);
    });
  });
});
