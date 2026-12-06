jest.mock('./sessions.service', () => ({ SessionsService: class {} }));
jest.mock('../movements/movements.service', () => ({ MovementsService: class {} }));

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
    };
    const controller = new SessionsController(
      sessions as any,
      {} as any,
      new ResponseService(),
    );
    return { controller, sessions };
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
});
