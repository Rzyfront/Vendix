jest.mock('../../../../prisma/services/store-prisma.service', () => ({ StorePrismaService: class {} }));

import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { RequestContextService } from '@common/context/request-context.service';
import { ExplainReversalDto, SessionReversalsQueryDto } from '../dto/session-reversals.dto';
import { SessionReversalsService } from './session-reversals.service';

const at = new Date('2026-12-10T17:40:00Z');
const row = (partial: object = {}) => ({
  key: 'item:1', kind: 'cancellation', scope: 'item', whole_order: false, order_id: 1,
  order_item_id: 11, product_name: 'Hamburguesa', quantity: 1, amount: 10800, tax: 800, at,
  reason: null, reason_category: 'none', person: { id: 7, name: 'Ana' }, tags: [],
  stage: 'delivered', delivered_at: at, station: 'Cocina', food: null, unexplained: true,
  explanation: null, items: [], ...partial,
});
const SESSION = {
  id: 77, store_id: 1, status: 'closed', opened_by: 7, closed_by: 7, opened_at: at, closed_at: at,
};

describe('QUI-1378 · canceladas y devueltas de una sesión de caja', () => {
  const setup = (rows: object[] = [row()], refunds_counted = 0, extra: object = {}) => {
    const tx = {
      $queryRaw: jest.fn(),
      order_events: { findFirst: jest.fn().mockResolvedValue(null) },
    };
    const prisma = {
      cash_register_sessions: { findFirst: jest.fn().mockResolvedValue(SESSION) },
      cash_register_movements: { findMany: jest.fn().mockResolvedValue([]) },
      store_settings: { findUnique: jest.fn().mockResolvedValue(null) },
      $transaction: jest.fn(async (run: (t: typeof tx) => unknown) => run(tx)),
    };
    const analytics = {
      forCashSession: jest.fn().mockResolvedValue({
        rows, sales: new Map(), truncated: false, unassigned: 0, to_return: 0, cash_due: 0, refunds_counted,
        refunds_elsewhere: 0, ...extra,
      }),
      hasUndatedCancellation: jest.fn().mockResolvedValue(false),
    };
    const history = { record: jest.fn() };
    const service = new SessionReversalsService(prisma as never, analytics as never, history as never);
    return { service, prisma, analytics, history, tx };
  };

  beforeEach(() => {
    jest.spyOn(RequestContextService, 'getContext').mockReturnValue({ store_id: 1, organization_id: 9 } as never);
  });
  afterEach(() => jest.restoreAllMocks());

  it('pagina por orden y la cantidad es la de toda la sesión', async () => {
    const rows = Array.from({ length: 45 }, (_, i) => row({ key: `item:${i}`, order_id: i + 1 }));
    const res = await setup(rows).service.list(77, { kind: 'cancellation', page: 3, limit: 20 });
    expect(res).toMatchObject({ total: 45, count: 45, page: 3 });
    expect(res.data).toHaveLength(5);
  });

  it('filtra lo entregado sin explicación', async () => {
    const { service } = setup([row(), row({ key: 'item:2', order_id: 2, unexplained: false })]);
    const res = await service.list(77, { kind: 'cancellation', unexplained: true });
    expect(res.data.map((g) => g.order_id)).toEqual([1]);
    expect(res.count).toBe(2);
  });

  it('una sesión de otra tienda no existe', async () => {
    const { service, prisma, analytics } = setup();
    prisma.cash_register_sessions.findFirst.mockResolvedValue(null);
    await expect(service.list(88, { kind: 'refund' })).rejects.toMatchObject({ status: 404 });
    expect(prisma.cash_register_sessions.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 88, store_id: 1 } }),
    );
    expect(analytics.forCashSession).not.toHaveBeenCalled();
  });

  it('aclarar solo deja la explicación en la historia de la orden', async () => {
    const { service, history, tx } = setup();
    await service.explain(77, 'item:1', { outcome: 'lost', note: 'Se cayó' });
    expect(history.record).toHaveBeenCalledTimes(1);
    expect(history.record).toHaveBeenCalledWith(tx, expect.objectContaining({
      orderId: 1, storeId: 1, organizationId: 9, orderItemId: 11, type: 'item_outcome_explained',
      payload: expect.objectContaining({ row_key: 'item:1', outcome: 'lost', note: 'Se cayó', cash_session_id: 77 }),
    }));
    // Nothing else is written: `tx` has no other table and stock is out of reach.
    expect(Object.keys(tx)).toEqual(['$queryRaw', 'order_events']);
  });

  it('dos personas a la vez dejan una sola explicación', async () => {
    const { service, history, tx } = setup();
    tx.order_events.findFirst.mockResolvedValue({ id: 5 });
    await expect(service.explain(77, 'item:1', { outcome: 'lost' })).rejects.toMatchObject({
      errorCode: 'CASH_SESSION_REVERSAL_EXPLAINED_001',
    });
    expect(history.record).not.toHaveBeenCalled();
  });

  it('no se aclara lo que ya tiene explicación ni lo que no está pendiente', async () => {
    const explained = setup([row({ unexplained: false, explanation: { outcome: 'lost' } })]);
    await expect(explained.service.explain(77, 'item:1', { outcome: 'lost' })).rejects.toMatchObject({
      errorCode: 'CASH_SESSION_REVERSAL_EXPLAINED_001',
    });
    const fine = setup([row({ unexplained: false })]);
    await expect(fine.service.explain(77, 'item:1', { outcome: 'lost' })).rejects.toMatchObject({ status: 404 });
    await expect(fine.service.explain(77, 'otra', { outcome: 'lost' })).rejects.toMatchObject({ status: 404 });
  });

  it('si el bloque falla, el cierre se entrega y lo dice, sin ningún 0', async () => {
    const { service, analytics } = setup();
    jest.spyOn((service as any).logger, 'error').mockImplementation(() => undefined);
    analytics.forCashSession.mockRejectedValue(new Error('timeout'));
    await expect(service.closeBlock(SESSION, [])).resolves.toEqual({ reversals_failed: true });
  });

  it('si solo falla la comprobación del 0, lo que sí se leyó se conserva', async () => {
    const late = (rows: object[], refunds_counted = 0) => {
      const { service, analytics } = setup(rows, refunds_counted);
      jest.spyOn((service as any).logger, 'error').mockImplementation(() => undefined);
      analytics.hasUndatedCancellation.mockRejectedValue(new Error('timeout'));
      return service.closeBlock(SESSION, []);
    };
    const refund = row({ key: 'refund:9', kind: 'refund', refund_id: 9, refund_paid_by: [] });
    expect((await late([refund])).reversals).toMatchObject({
      refunds: { count: 1 }, cancellations: { count: 0 }, uncertain: ['cancellation'],
    });
    expect((await late([])).reversals).toMatchObject({ refunds: { count: 0 }, uncertain: ['cancellation'] });
    // Nothing certain left: both doubts are said.
    expect((await late([], 1)).reversals).toMatchObject({ uncertain: ['cancellation', 'refund'] });
  });

  it('sin canceladas ni devueltas el cierre dice 0', async () => {
    const { reversals } = await setup([]).service.closeBlock(SESSION, []);
    expect(reversals).toMatchObject({
      cancellations: { count: 0, total: 0 }, refunds: { count: 0, total: 0 }, rows: [], more: 0,
    });
    expect(reversals).not.toHaveProperty('uncertain');
  });

  it('anular un pago de una venta que sigue viva no es una cancelación: dice 0', async () => {
    const voided = { order_id: 1, reference: 'payment_cancelled', amount: 5000, is_cash: true };
    const { reversals } = await setup([]).service.closeBlock(SESSION, [voided]);
    expect(reversals).toMatchObject({ cancellations: { count: 0 }, money: { cash_out: 0 } });
  });

  it('el 0 que otro dato contradice no se inventa, y el otro grupo sí se muestra', async () => {
    const move = (reference: string) => ({ order_id: null, reference, amount: 5000, is_cash: true });
    const doubt = async (s: ReturnType<typeof setup>, ...movements: ReturnType<typeof move>[]) =>
      (await s.service.closeBlock(SESSION, movements)).reversals?.uncertain;
    expect(await doubt(setup([]), move('Cancelación orden #12'))).toEqual(['cancellation']);
    expect(await doubt(setup([]), move('order_cancelled'))).toEqual(['cancellation']);
    expect(await doubt(setup([]), move('refund:9'))).toEqual(['refund']);
    // The closing counts it here although its money went out of another register.
    expect(await doubt(setup([], 1))).toEqual(['refund']);
    const undated = setup([]);
    undated.analytics.hasUndatedCancellation.mockResolvedValue(true);
    expect(await doubt(undated)).toEqual(['cancellation']);
    // Neither is certain: the section still says so.
    expect(await doubt(setup([], 1), move('order_cancelled'))).toEqual(['cancellation', 'refund']);
    const mixed = setup([row()], 1);
    expect((await mixed.service.closeBlock(SESSION, [])).reversals).toMatchObject({
      cancellations: { count: 1 }, uncertain: ['refund'],
    });
    expect(mixed.analytics.hasUndatedCancellation).not.toHaveBeenCalled();
  });

  it('lo pendiente por devolver no tapa otro reembolso que el cierre cuenta', async () => {
    const block = async (counted: number) =>
      (await setup([row()], counted, { to_return: 5000 }).service.closeBlock(SESSION, [])).reversals;
    expect(await block(0)).not.toHaveProperty('uncertain');
    expect(await block(1)).toMatchObject({ uncertain: ['refund'], money: { to_return: 5000 } });
  });

  it('si se sabe que los reembolsos salieron de otra caja, lo dice; si falta alguno, queda en duda', async () => {
    const block = async (extra: object, ...movements: string[]) =>
      (
        await setup([], 2, extra).service.closeBlock(
          SESSION,
          movements.map((reference) => ({ order_id: null, reference, amount: 5000, is_cash: true })),
        )
      ).reversals;
    expect(await block({ refunds_elsewhere: 2 })).toMatchObject({ uncertain: ['refund'], refunds_elsewhere: 2 });
    expect(await block({ refunds_elsewhere: 1 })).not.toHaveProperty('refunds_elsewhere');
    expect(await block({ refunds_elsewhere: 2, truncated: true })).not.toHaveProperty('refunds_elsewhere');
    expect(await block({ refunds_elsewhere: 2 }, 'refund:9')).not.toHaveProperty('refunds_elsewhere');
  });

  it('la opción de la tienda decide si se imprime el listado; sin elegir, se imprime', async () => {
    const { service, prisma } = setup();
    expect((await service.closeBlock(SESSION, [])).reversals!.show_detail).toBe(true);
    prisma.store_settings.findUnique.mockResolvedValue({
      settings: { pos: { cash_register: { reversals_detail_in_close: false } } },
    });
    expect((await service.closeBlock(SESSION, [])).reversals!.show_detail).toBe(false);
  });

  it('«Otra explicación» exige decir cuál; las demás no', () => {
    const errors = (body: object) => validateSync(plainToInstance(ExplainReversalDto, body)).length;
    expect(errors({ outcome: 'other' })).toBe(1);
    expect(errors({ outcome: 'other', note: '   ' })).toBe(1);
    expect(errors({ outcome: 'other', note: 'Se lo llevó' })).toBe(0);
    expect(errors({ outcome: 'returned' })).toBe(0);
    expect(errors({ outcome: 'inventado' })).toBe(1);
  });

  it('unexplained=false en la dirección no filtra', () => {
    const query = plainToInstance(
      SessionReversalsQueryDto,
      { kind: 'refund', unexplained: 'false' },
      { enableImplicitConversion: true },
    );
    expect(validateSync(query)).toHaveLength(0);
    expect(query.unexplained).toBe(false);
  });
});
