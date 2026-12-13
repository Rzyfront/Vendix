import { ConflictException } from '@nestjs/common';
import { RequestContextService } from '../../../../common/context/request-context.service';
import { VendixHttpException } from '../../../../common/errors';
import { FiscalPeriodLifecycleService } from './fiscal-period-lifecycle.service';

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
      fiscal_periods: {
        findUnique: jest.fn().mockResolvedValue(row),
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
          .mockResolvedValue(overrides.yearLocked ? { id: 1 } : null),
      },
      fiscal_operation_events: { create: jest.fn().mockResolvedValue({}) },
    };
    const prisma: any = {
      $transaction: jest.fn((cb: any) => cb(tx)),
      fiscal_close_sessions: tx.fiscal_close_sessions,
    };
    return { tx, prisma, service: new FiscalPeriodLifecycleService(prisma) };
  };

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

    it('draft entries block the close', async () => {
      const { service, tx } = build({ drafts: 2 });
      await expect(
        run(manager, () => service.closePeriod(6, { source: 'accounting' })),
      ).rejects.toBeInstanceOf(ConflictException);
      expect(tx.fiscal_periods.updateMany).not.toHaveBeenCalled();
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
      expect(tx.fiscal_periods.updateMany).not.toHaveBeenCalled();
    });

    it('short reason -> 400 FISCAL_PERIOD_REOPEN_REASON_REQUIRED', async () => {
      const { service } = build({ period: closedPeriod });
      const error: any = await run(admin, () =>
        service.reopenPeriod(6, { source: 'accounting', reason: 'muy corto' }),
      ).catch((e) => e);
      expect(error.getStatus()).toBe(400);
    });

    it('a reason padded with spaces does not count', async () => {
      const { service } = build({ period: closedPeriod });
      const error: any = await run(admin, () =>
        service.reopenPeriod(6, { source: 'accounting', reason: `   ${'a'.repeat(5)}   ` }),
      ).catch((e) => e);
      expect(error.getStatus()).toBe(400);
    });

    it('locked year -> 409 FISCAL_PERIOD_YEAR_LOCKED with the art. 57 message', async () => {
      const { service, tx } = build({ period: closedPeriod, yearLocked: true });
      const error: any = await run(admin, () =>
        service.reopenPeriod(6, { source: 'accounting', reason: REASON }),
      ).catch((e) => e);
      expect(error.getStatus()).toBe(409);
      expect(JSON.stringify(error.getResponse())).toContain('art. 57');
      expect(tx.fiscal_close_sessions.findFirst).toHaveBeenCalledWith({
        where: {
          accounting_entity_id: 77,
          close_type: 'annual',
          status: 'closed',
          period_year: 2026,
        },
        select: { id: true },
      });
      expect(tx.fiscal_periods.updateMany).not.toHaveBeenCalled();
    });

    it.each([
      ['admin', { ...admin, roles: ['admin'] }],
      ['owner', { ...admin, roles: [], is_owner: true }],
      ['ORG_ADMIN', { ...admin, roles: ['ORG_ADMIN'] }],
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
          metadata: { reason: REASON, source: 'organization' },
        }),
      });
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
      ).rejects.toBeInstanceOf(VendixHttpException);
      expect(tx.fiscal_operation_events.create).not.toHaveBeenCalled();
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
