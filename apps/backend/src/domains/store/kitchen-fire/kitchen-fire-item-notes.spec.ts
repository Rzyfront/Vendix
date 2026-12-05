import { KitchenFireService } from './kitchen-fire.service';
import { RequestContextService } from '../../../common/context/request-context.service';

jest.mock('../orders/order-flow/order-flow.service', () => ({
  OrderFlowService: class OrderFlowService {},
}));

/**
 * QUI-1152 — una comanda enviada antes del arreglo guardó la nota del ítem con
 * el `[BOOKING:{...}]` de un servicio agendado. Toda lectura de ticket pasa por
 * `signTicketPayload`, que la limpia: el KDS nunca muestra ese JSON.
 */
describe('KitchenFireService — comandas viejas sin el JSON de la reserva (QUI-1152)', () => {
  function build(tickets: unknown[]) {
    const prisma = {
      kitchen_tickets: {
        findMany: jest.fn().mockResolvedValue(tickets),
        count: jest.fn().mockResolvedValue(tickets.length),
      },
    };
    return new KitchenFireService(
      prisma as any,
      {} as any,
      {} as any,
      {} as any,
      { emit: jest.fn() } as any,
      { pushToStore: jest.fn() } as any,
      {} as any,
    );
  }

  beforeEach(() => {
    jest.spyOn(RequestContextService, 'getContext').mockReturnValue({ store_id: 1 } as any);
  });
  afterEach(() => jest.restoreAllMocks());

  it('la lista de tickets trae la nota del ítem sin el marcador y las demás notas intactas', async () => {
    const marker = '[BOOKING:{"date":"2026-12-12","start_time":"09:00","provider_name":"Ana Gómez"}]';
    const service = build([
      {
        id: 10,
        order: { order_number: 'ORD-10', notes: 'Alergia a nueces', table_sessions: [] },
        items: [
          { id: 100, notes: `Sin cebolla ${marker}` },
          { id: 101, notes: marker },
          { id: 102, notes: 'Bien cocido' },
        ],
      },
    ]);

    const { data } = await service.findTickets({} as any);

    const ticket = data[0] as any;
    expect(ticket.items.map((i: any) => i.notes)).toEqual(['Sin cebolla', null, 'Bien cocido']);
    expect(ticket.order.notes).toBe('Alergia a nueces');
  });
});
