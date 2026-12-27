import { RequestContextService } from '@common/context/request-context.service';
import { UNDO_ADDED_WINDOW_MS, UndoAddedItemsService } from './undo-added-items.service';

jest.mock('../order-flow.service', () => ({ OrderFlowService: class OrderFlowService {} }));

/** QUI-1458 — «Deshacer» lo recién agregado. */
describe('UndoAddedItemsService', () => {
  function build(over: Record<string, unknown> = {}, { on = true, automatic = true } = {}) {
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
      order_events: { findFirst: jest.fn().mockResolvedValue(automatic ? { id: 1 } : null) },
    };
    const flow = {
      cancelOrderItem: jest.fn().mockResolvedValue(null),
      cancelDeliveredOrderItem: jest.fn().mockResolvedValue(null),
    };
    const service = new UndoAddedItemsService(prisma as never, flow as never);
    return { line, flow, undo: () => service.undo(80, [1]) };
  }

  beforeEach(() => {
    jest.spyOn(RequestContextService, 'getStoreId').mockReturnValue(5);
    jest.spyOn(RequestContextService, 'getUserId').mockReturnValue(9);
  });
  afterEach(() => jest.restoreAllMocks());

  it('ya entregado solo: lo cancela y vuelve a existencias', async () => {
    const t = build({ delivered_at: new Date() });
    await expect(t.undo()).resolves.toEqual({ undone: [1] });
    expect(t.flow.cancelDeliveredOrderItem).toHaveBeenCalledWith(80, 1, expect.any(String), 'restock');
    expect(t.flow.cancelOrderItem).not.toHaveBeenCalled();
  });

  it('todavía sin entregar: una cancelación normal, sin mover existencias', async () => {
    const t = build();
    await t.undo();
    expect(t.flow.cancelOrderItem).toHaveBeenCalledTimes(1);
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

  it.each([
    ['pasó el tiempo', { created_at: new Date(Date.now() - UNDO_ADDED_WINDOW_MS - 1000) }, {}],
    ['ya fue a cocina', { kitchen_ticket_items: [{ id: 3 }] }, {}],
    ['ya se canceló', { cancelled_at: new Date() }, {}],
    ['lo agregó otra persona', { delivered_at: new Date(), delivered_by_user_id: 10 }, {}],
    ['alguien lo entregó a mano', { delivered_at: new Date() }, { automatic: false }],
    ['la opción está apagada', {}, { on: false }],
  ])('no se puede si %s', async (_label, over, options) => {
    const t = build(over, options);
    await expect(t.undo()).rejects.toMatchObject({ errorCode: 'ORDER_ITEM_UNDO_UNAVAILABLE' });
    expect(t.flow.cancelOrderItem).not.toHaveBeenCalled();
    expect(t.flow.cancelDeliveredOrderItem).not.toHaveBeenCalled();
  });
});
