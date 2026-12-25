jest.mock('./sessions.service', () => ({ SessionsService: class {} }));
jest.mock('../movements/movements.service', () => ({ MovementsService: class {} }));
jest.mock('./session-reversals.service', () => ({ SessionReversalsService: class {} }));

import { PERMISSIONS_KEY } from '../../../auth/decorators/permissions.decorator';
import { SessionsController } from './sessions.controller';
import { ResponseService } from '../../../../common/responses/response.service';

/**
 * QUI-1171 — «Cierre de caja ciego»: lo que recibe el navegador. Con el flag
 * activo, ni el resumen de la caja ni la respuesta del cierre llevan montos.
 * Apagado: el cierre devuelve la sesión completa, como hoy.
 */
describe('SessionsController — Cierre de caja ciego (QUI-1171)', () => {
  const CLOSED = {
    id: 77,
    status: 'closed',
    cash_register_id: 3,
    closed_at: new Date('2026-12-06T23:30:00Z'),
    register: { id: 3, name: 'Caja Principal' },
    expected_closing_amount: 910000,
    actual_closing_amount: 905000,
    difference: -5000,
    summary: { consolidated: {} },
  };

  const build = (blind: boolean) => {
    const sessions = {
      isBlindClose: jest.fn().mockResolvedValue(blind),
      closeSession: jest.fn().mockResolvedValue(CLOSED),
      toBlindCloseResult: jest.fn((s: typeof CLOSED) => ({
        id: s.id,
        status: s.status,
        cash_register_id: s.cash_register_id,
        closed_at: s.closed_at,
        register: s.register,
        blind_close: true,
      })),
      assertCashSummaryAvailable: jest.fn(),
      getCashSummary: jest.fn().mockResolvedValue({ expected_cash_total: 910000 }),
      findOne: jest.fn(),
      getSessionStatus: jest.fn(),
      assertCloseReportAvailable: jest.fn().mockResolvedValue(undefined),
      visibleMovements: jest.fn(
        async (status: string, movements: { type: string }[]) =>
          blind && status !== 'closed'
            ? movements.filter((m) => ['cash_in', 'cash_out'].includes(m.type))
            : movements,
      ),
    };
    const movementsService = { findBySession: jest.fn() };
    const reversals = {
      list: jest.fn().mockResolvedValue({ data: [{ amount: 910000 }] }),
      explain: jest.fn().mockResolvedValue(undefined),
    };
    const controller = new SessionsController(
      sessions as any,
      movementsService as any,
      new ResponseService(),
      reversals as any,
    );
    return { controller, sessions, movementsService, reversals };
  };

  it('flag activo: el cierre responde sin esperado, contado, diferencia ni resumen', async () => {
    const { controller, sessions } = build(true);
    const res: any = await controller.closeSession('77', {
      actual_closing_amount: 905000,
    } as any);

    expect(sessions.closeSession).toHaveBeenCalledWith(77, expect.anything(), {
      blind_close: true,
    });
    const body = JSON.stringify(res.data);
    expect(res.data).toMatchObject({ id: 77, status: 'closed', blind_close: true });
    expect(body).not.toContain('910000');
    expect(body).not.toContain('905000');
    expect(body).not.toContain('5000');
    expect(res.data.summary).toBeUndefined();
  });

  it('flag apagado: el cierre devuelve la sesión completa, como hoy', async () => {
    const { controller, sessions } = build(false);
    const res: any = await controller.closeSession('77', {
      actual_closing_amount: 905000,
    } as any);
    expect(sessions.toBlindCloseResult).not.toHaveBeenCalled();
    expect(res.data).toMatchObject({
      expected_closing_amount: 910000,
      difference: -5000,
    });
  });

  it('flag activo: el resumen de la caja no se entrega al navegador', async () => {
    const { controller, sessions } = build(true);
    const denied = new Error('CASH_SESSION_BLIND_CLOSE_001');
    sessions.assertCashSummaryAvailable.mockRejectedValue(denied);
    await expect(controller.getCashSummary('77')).rejects.toBe(denied);
    expect(sessions.getCashSummary).not.toHaveBeenCalled();
  });

  const MOVEMENTS = [
    { id: 1, type: 'opening_balance', amount: 100000 },
    { id: 2, type: 'sale', amount: 850000 },
    { id: 3, type: 'cash_in', amount: 20000 },
    { id: 4, type: 'refund', amount: 10000 },
    { id: 5, type: 'cash_out', amount: 50000 },
  ];

  it('GET :id de una caja abierta con el flag: solo los ingresos/egresos manuales', async () => {
    const { controller, sessions } = build(true);
    sessions.findOne.mockResolvedValue({ id: 80, status: 'open', movements: MOVEMENTS });
    const res: any = await controller.findOne('80');
    expect(sessions.visibleMovements).toHaveBeenCalledWith('open', MOVEMENTS);
    expect(res.data.movements.map((m: any) => m.type)).toEqual(['cash_in', 'cash_out']);
    expect(JSON.stringify(res.data)).not.toContain('850000');
  });

  it('GET :id de una caja cerrada con el flag: todos los movimientos', async () => {
    const { controller, sessions } = build(true);
    sessions.findOne.mockResolvedValue({ id: 77, status: 'closed', movements: MOVEMENTS });
    const res: any = await controller.findOne('77');
    expect(res.data.movements).toHaveLength(5);
  });

  it('GET :sessionId/movements de una caja abierta con el flag: solo manuales', async () => {
    const { controller, sessions, movementsService } = build(true);
    sessions.getSessionStatus.mockResolvedValue('open');
    movementsService.findBySession.mockResolvedValue(MOVEMENTS);
    const res: any = await controller.getMovements('80');
    expect(sessions.getSessionStatus).toHaveBeenCalledWith(80);
    expect(res.data.map((m: any) => m.type)).toEqual(['cash_in', 'cash_out']);
  });

  it('GET :sessionId/movements con el flag apagado: todos, como hoy', async () => {
    const { controller, sessions, movementsService } = build(false);
    sessions.getSessionStatus.mockResolvedValue('open');
    movementsService.findBySession.mockResolvedValue(MOVEMENTS);
    const res: any = await controller.getMovements('80');
    expect(res.data).toEqual(MOVEMENTS);
  });

  it('canceladas y devueltas: con la caja abierta y el flag, ni se leen ni se aclaran (QUI-1378)', async () => {
    const { controller, sessions, reversals } = build(true);
    const denied = new Error('CASH_SESSION_BLIND_CLOSE_001');
    sessions.getSessionStatus.mockResolvedValue('open');
    sessions.assertCloseReportAvailable.mockRejectedValue(denied);
    await expect(controller.getReversals('80', { kind: 'refund' })).rejects.toBe(denied);
    await expect(
      controller.explainReversal('80', 'item:1', { outcome: 'lost' }),
    ).rejects.toBe(denied);
    expect(sessions.assertCloseReportAvailable).toHaveBeenCalledWith('open');
    expect(reversals.list).not.toHaveBeenCalled();
    expect(reversals.explain).not.toHaveBeenCalled();
  });

  it('aclarar pide el mismo permiso que cancelar un producto entregado (QUI-1378)', () => {
    const permissions = (name: 'getReversals' | 'explainReversal') =>
      Reflect.getMetadata(PERMISSIONS_KEY, SessionsController.prototype[name]);
    expect(permissions('getReversals')).toEqual(['store:cash_registers:read']);
    expect(permissions('explainReversal')).toEqual(['store:orders:order_flow:cancel_delivered']);
  });
});
