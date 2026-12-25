import { RequestContextService } from '../../../../common/context/request-context.service';
import {
  FiscalPeriodLifecycleService,
  assertFiscalDateOpenForInvoicing,
  findClosedPeriodCovering,
} from './fiscal-period-lifecycle.service';

jest.mock('../../workflows/engine/workflow-trigger.outbox', () => ({
  recordTriggerEvent: jest.fn(),
}));

/**
 * C1 (r5 H1) — un solo cierre: la facturación lee `fiscal_periods` (y el año
 * cerrado) y reabrir en Contabilidad deja las sesiones `reopened`.
 */
describe('Cierre único · r5 H1', () => {
  const clientWith = (period: any, yearSession: any = null) => ({
    fiscal_periods: { findFirst: jest.fn().mockResolvedValue(period) },
    fiscal_close_sessions: { findFirst: jest.fn().mockResolvedValue(yearSession) },
  });
  const params = {
    organization_id: 1,
    accounting_entity_id: 77,
    issue_date: new Date('2026-11-15T23:30:00.000-05:00'),
    action: 'create',
  };

  it('mes cerrado solo en Contabilidad (sin sesión) rechaza con FISCAL_ACCOUNTING_BLOCKED', async () => {
    const client = clientWith({ id: 9, name: '2026-11' });
    const error = await assertFiscalDateOpenForInvoicing(
      client as any,
      params,
    ).catch((e) => e);
    expect(error.errorCode).toBe('FISCAL_ACCOUNTING_BLOCKED');
    expect(error.getResponse().details).toMatchObject({
      fiscal_period_id: 9,
      fiscal_period_name: '2026-11',
      issue_date: '2026-11-16',
    });
    expect(client.fiscal_periods.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          organization_id: 1,
          status: 'closed',
          OR: [{ accounting_entity_id: 77 }, { accounting_entity_id: null }],
          start_date: { lte: new Date('2026-11-16T00:00:00.000Z') },
          end_date: { gte: new Date('2026-11-16T00:00:00.000Z') },
        }),
        orderBy: { accounting_entity_id: 'desc' },
      }),
    );
  });

  it('año con cierre anual rechaza aunque no haya mes cerrado', async () => {
    const client = clientWith(null, { id: 5, period_year: 2026 });
    const error = await assertFiscalDateOpenForInvoicing(
      client as any,
      params,
    ).catch((e) => e);
    expect(error.errorCode).toBe('FISCAL_ACCOUNTING_BLOCKED');
    expect(error.getResponse().details).toMatchObject({ locked_year: 2026 });
  });

  it('mes abierto y año abierto deja pasar (aunque una sesión vieja diga closed)', async () => {
    const client = clientWith(null, null);
    await expect(
      assertFiscalDateOpenForInvoicing(client as any, params),
    ).resolves.toBeUndefined();
    expect(
      await findClosedPeriodCovering(client as any, {
        organization_id: 1,
        accounting_entity_id: 77,
        date: params.issue_date,
      }),
    ).toBeNull();
  });

  describe('reabrir en Contabilidad', () => {
    const admin = { user_id: 9, organization_id: 1, store_id: 2, roles: ['admin'], is_owner: false, is_super_admin: false };
    const period = {
      id: 6,
      organization_id: 1,
      accounting_entity_id: 77,
      name: '2026-11',
      status: 'closed',
      start_date: new Date('2026-11-01T00:00:00.000Z'),
      end_date: new Date('2026-11-30T23:59:59.999Z'),
    };
    const build = (sessions: Array<{ id: number }>) => {
      const tx: any = {
        $executeRaw: jest.fn().mockResolvedValue(1),
        fiscal_periods: {
          findFirst: jest.fn().mockResolvedValue(period),
          updateMany: jest.fn().mockResolvedValue({ count: 1 }),
          findUniqueOrThrow: jest.fn().mockResolvedValue({ ...period, status: 'open' }),
        },
        fiscal_close_sessions: {
          findFirst: jest.fn().mockResolvedValue(null),
          findMany: jest.fn().mockResolvedValue(sessions),
          updateMany: jest.fn().mockResolvedValue({ count: sessions.length }),
        },
        fiscal_operation_events: { create: jest.fn().mockResolvedValue({}) },
      };
      const prisma: any = { $transaction: jest.fn((cb: any) => cb(tx)) };
      return { tx, service: new FiscalPeriodLifecycleService(prisma) };
    };
    const REASON = 'Ajuste de una factura que llegó tarde';

    it('las sesiones mensuales cerradas que cubren el mes quedan reopened y se audita', async () => {
      const { tx, service } = build([{ id: 31 }]);
      await RequestContextService.run(admin as any, () =>
        service.reopenPeriod(6, { source: 'accounting', reason: REASON }),
      );
      expect(tx.fiscal_close_sessions.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            accounting_entity_id: 77,
            status: 'closed',
            close_type: { not: 'annual' },
            period_start: { lte: period.end_date },
            period_end: { gte: period.start_date },
          }),
        }),
      );
      expect(tx.fiscal_close_sessions.updateMany).toHaveBeenCalledWith({
        where: { id: { in: [31] }, status: 'closed' },
        data: expect.objectContaining({ status: 'reopened', reopen_reason: REASON }),
      });
      expect(tx.fiscal_operation_events.create.mock.calls[0][0].data.metadata)
        .toMatchObject({ reopened_close_session_ids: [31] });
    });

    it('exceptSessionId excluye la sesión que reabre el llamador', async () => {
      const { tx, service } = build([]);
      await RequestContextService.run(admin as any, () =>
        service.reopenPeriod(6, { source: 'fiscal_close', reason: REASON, exceptSessionId: 40 }),
      );
      expect(tx.fiscal_close_sessions.findMany.mock.calls[0][0].where.id).toEqual({ not: 40 });
      expect(tx.fiscal_close_sessions.updateMany).not.toHaveBeenCalled();
    });
  });
});
