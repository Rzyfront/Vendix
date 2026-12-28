import { RequestContextService } from '@common/context/request-context.service';
import { UNDO_ADDED_WINDOW_MS, UndoAddedItemsService } from './undo-added-items.service';

jest.mock('../order-flow.service', () => ({ OrderFlowService: class OrderFlowService {} }));

/** QUI-1458 — «Deshacer» lo recién agregado. */
describe('UndoAddedItemsService', () => {
  function build(over: Record<string, unknown> = {}, { on = true, automatic = true, addedBy = 9 as number | null } = {}) {
    const line = {
      created_at: new Date(),
      cancelled_at: null,
      delivered_at: null as Date | null,
      delivered_by_user_id: 9,
      kitchen_ticket_items: [],
      ...over,
    };
    const prisma = {
      store_settings: {
        findFirst: jest
          .fn()
          .mockResolvedValue({ settings: { restaurant: { auto_delivery: on } } }),
      },
      stores: { findFirst: jest.fn().mockResolvedValue({ industries: ['restaurant'] }) },
      order_items: { findFirst: jest.fn(async () => ({ ...line })) },
      order_events: {
        findFirst: jest.fn(async ({ where }: { where: { event_type: string; actor_user_id?: number } }) => {
          const found =
            where.event_type === 'item_added' ? where.actor_user_id === addedBy : automatic;
          return found ? { id: 1 } : null;
        }),
      },
    };
    const flow = {
      cancelOrderItem: jest.fn().mockResolvedValue(null),
      cancelDeliveredOrderItem: jest.fn().mockResolvedValue(null),
    };
    const emitter = { emitAsync: jest.fn().mockResolvedValue([]) };
    const service = new UndoAddedItemsService(prisma as never, flow as never, emitter as never);
    return { line, flow, emitter, undo: (ids = [1]) => service.undo(80, ids) };
  }

  beforeEach(() => {
    jest.spyOn(RequestContextService, 'getStoreId').mockReturnValue(5);
    jest.spyOn(RequestContextService, 'getUserId').mockReturnValue(9);
  });
  afterEach(() => jest.restoreAllMocks());

  it('ya entregado solo: lo cancela y vuelve a existencias', async () => {
    const t = build({ delivered_at: new Date() });
    await expect(t.undo()).resolves.toEqual({ undone: [1], failed: [] });
    expect(t.flow.cancelDeliveredOrderItem).toHaveBeenCalledWith(80, 1, expect.any(String), 'restock');
    expect(t.flow.cancelOrderItem).not.toHaveBeenCalled();
    // Esa cancelación ya recotizó la mesa y conservó su cupón: no se repite sin él (QUI-1440).
    expect(t.emitter.emitAsync).toHaveBeenCalledWith('order.items_undone', {
      store_id: 5, order_id: 80, repriced: true,
    });
  });

  it('todavía sin entregar: una cancelación normal, sin mover existencias', async () => {
    const t = build();
    await t.undo();
    expect(t.flow.cancelOrderItem).toHaveBeenCalledTimes(1);
    // El servicio vuelve a mirar la entrega bajo el candado de la orden.
    expect(t.flow.cancelOrderItem).toHaveBeenCalledWith(80, 1, expect.any(String), undefined, {
      rejectSentOrDeliveredMessage: expect.any(String),
    });
    // La mesa recotiza sus promociones.
    expect(t.emitter.emitAsync).toHaveBeenCalledWith('order.items_undone', { store_id: 5, order_id: 80 });
    expect(t.flow.cancelDeliveredOrderItem).not.toHaveBeenCalled();
  });

  it('si la entrega automática gana la carrera, se deshace como entregado', async () => {
    const t = build();
    t.flow.cancelOrderItem.mockImplementationOnce(async () => {
      t.line.delivered_at = new Date();
      throw new Error('ITEM_ALREADY_DELIVERED');
    });
    await t.undo();
    expect(t.flow.cancelDeliveredOrderItem).toHaveBeenCalledTimes(1);
  });

  it('si una línea falla, dice cuál quedó y no da por perdidas las demás', async () => {
    const t = build();
    t.flow.cancelOrderItem.mockResolvedValueOnce(null).mockRejectedValueOnce(new Error('falla'));
    await expect(t.undo([1, 2])).resolves.toEqual({ undone: [1], failed: [2] });
    expect(t.emitter.emitAsync).toHaveBeenCalledTimes(1);
  });

  it('si no se pudo quitar ninguna, responde el error', async () => {
    const t = build();
    t.flow.cancelOrderItem.mockRejectedValue(new Error('falla'));
    await expect(t.undo([1, 2])).rejects.toThrow('falla');
    expect(t.emitter.emitAsync).not.toHaveBeenCalled();
  });

  it.each([
    ['pasó el tiempo', { created_at: new Date(Date.now() - UNDO_ADDED_WINDOW_MS - 1000) }, {}],
    ['ya fue a cocina', { kitchen_ticket_items: [{ id: 3 }] }, {}],
    ['ya se canceló', { cancelled_at: new Date() }, {}],
    ['lo agregó otra persona', { delivered_at: new Date(), delivered_by_user_id: 10 }, { addedBy: 10 }],
    ['lo agregó otra persona y sigue sin entregar', {}, { addedBy: 10 }],
    ['lo pidió el comensal', {}, { addedBy: null }],
    ['alguien lo entregó a mano', { delivered_at: new Date() }, { automatic: false }],
    ['la opción está apagada', {}, { on: false }],
  ])('no se puede si %s', async (_label, over, options) => {
    const t = build(over, options);
    await expect(t.undo()).rejects.toMatchObject({ errorCode: 'ORDER_ITEM_UNDO_UNAVAILABLE' });
    expect(t.flow.cancelOrderItem).not.toHaveBeenCalled();
    expect(t.flow.cancelDeliveredOrderItem).not.toHaveBeenCalled();
  });
});
