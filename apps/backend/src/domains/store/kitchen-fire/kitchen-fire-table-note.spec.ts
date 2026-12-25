import { KitchenFireService } from './kitchen-fire.service';
import { RequestContextService } from '../../../common/context/request-context.service';

jest.mock('../orders/order-flow/order-flow.service', () => ({
  OrderFlowService: class OrderFlowService {},
}));

/**
 * QUI-898 + decisión 2026-12-04 (opción A): la nota informal de la mesa llega
 * al KDS como las demás notas. Todas las lecturas de ticket comparten el mismo
 * include y pasan por `signTicketPayload`, que la aplana a `order.table_note`.
 */
describe('KitchenFireService — nota informal de la mesa en el KDS (QUI-898)', () => {
  function build(tickets: unknown[]) {
    const prisma = {
      kitchen_tickets: {
        findMany: jest.fn().mockResolvedValue(tickets),
        count: jest.fn().mockResolvedValue(tickets.length),
      },
    };
    const service = new KitchenFireService(
      prisma as any,
      {} as any,
      {} as any,
      {} as any,
      { emit: jest.fn() } as any,
      { pushToStore: jest.fn() } as any,
      {} as any,
    );
    return { service, prisma };
  }

  beforeEach(() => {
    jest.spyOn(RequestContextService, 'getContext').mockReturnValue({ store_id: 1 } as any);
  });
  afterEach(() => jest.restoreAllMocks());

  it('el ticket trae la nota de la mesa en order.table_note, junto a la nota de la orden', async () => {
    const { service, prisma } = build([
      {
        id: 10,
        items: [],
        order: {
          order_number: 'ORD-10',
          notes: 'Alergia a nueces',
          table_sessions: [{ informal_notes: '  Cumpleaños: vela en el postre ', closed_at: null }],
        },
      },
      { id: 11, items: [], order: { order_number: 'ORD-11', notes: null, table_sessions: [] } },
    ]);

    const { data } = await service.findTickets({} as any);

    const include = prisma.kitchen_tickets.findMany.mock.calls[0][0].include;
    expect(include.order.select.notes).toBe(true);
    expect(include.order.select.table_sessions).toEqual({
      select: { informal_notes: true, closed_at: true },
      orderBy: { opened_at: 'desc' },
      take: 1,
    });
    expect((data[0] as any).order).toEqual({
      order_number: 'ORD-10',
      notes: 'Alergia a nueces',
      table_note: 'Cumpleaños: vela en el postre',
      served_in_place: true,
    });
    expect((data[1] as any).order).toEqual({ order_number: 'ORD-11', notes: null, table_note: null, served_in_place: false });
  });
});
