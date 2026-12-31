import { RequestContextService } from '@common/context/request-context.service';
import { DispatchTicketQueueService } from './services/dispatch-ticket-queue.service';
import { unprintedTicketsNotice } from './utils/unprinted-tickets.util';

/** Las reglas de tienda, formato y falla se prueban con Repartos (`carrier-delivery`). */
describe('DispatchTicketQueueService — remisiones recién creadas', () => {
  const setup = (created: Array<{ id: number; order_id: number | null }>) => {
    const prisma: any = {
      dispatch_notes: { findMany: jest.fn().mockResolvedValue(created) },
      store_settings: {
        findFirst: jest.fn().mockResolvedValue({ settings: { dispatch: { ticket_print: 'both' } } }),
      },
      orders: { findMany: jest.fn().mockResolvedValue([{ id: 55, order_number: 'ORD-55' }]) },
    };
    const jobs = { enqueue: jest.fn().mockResolvedValue({ jobs: [{}], browser_documents: [] }) };
    const formats = { getStoreFormatDetail: jest.fn().mockResolvedValue({ is_active: true }) };
    return {
      prisma,
      jobs,
      service: new DispatchTicketQueueService(prisma, jobs as any, formats as any),
    };
  };

  beforeEach(() => {
    jest.spyOn(RequestContextService, 'getContext').mockReturnValue({ store_id: 10 } as any);
  });
  afterEach(() => jest.restoreAllMocks());

  it('solo pide las confirmadas de entrega al cliente, de esta tienda', async () => {
    const { service, prisma, jobs } = setup([{ id: 91, order_id: 55 }]);
    expect(await service.printCreated([91, 92])).toEqual({});
    expect(prisma.dispatch_notes.findMany.mock.calls[0][0].where).toMatchObject({
      id: { in: [91, 92] },
      store_id: 10,
      status: 'confirmed',
      direction: 'outbound',
      subtype: 'customer_delivery',
    });
    expect(jobs.enqueue.mock.calls.map(([job]) => job.document_id)).toEqual(['55:note:91']);
  });

  it('un borrador no imprime ni avisa', async () => {
    const { service, jobs } = setup([]);
    expect(await service.printCreated([91])).toEqual({});
    expect(await service.printCreated([])).toEqual({});
    expect(jobs.enqueue).not.toHaveBeenCalled();
  });

  it('si no se puede leer la remisión, no lanza y avisa', async () => {
    const { service, prisma } = setup([]);
    prisma.dispatch_notes.findMany.mockRejectedValue(new Error('sin red'));
    expect(await service.printCreated([91])).toEqual({ unprinted_ticket_orders: [] });
  });

  it('una orden enviada sin remisión encola el tiquete de la orden, o dice que falta', async () => {
    const { service, prisma, jobs } = setup([]);
    expect(await service.printShipped(55)).toEqual({});
    expect(jobs.enqueue.mock.calls).toEqual([
      [{ format_type: 'dispatch_ticket', document_id: '55', trigger: 'auto' }],
    ]);
    expect(prisma.orders.findMany.mock.calls[0][0].where).toMatchObject({
      store_id: 10,
      delivery_type: 'home_delivery',
    });
    jobs.enqueue.mockResolvedValueOnce({ jobs: [], browser_documents: ['55'] });
    expect(await service.printShipped(55)).toEqual({ unprinted_ticket_orders: ['ORD-55'] });
  });

  it('una orden enviada con «Al vender» no saca tiquete al despachar', async () => {
    const { service, prisma, jobs } = setup([]);
    prisma.store_settings.findFirst.mockResolvedValue({
      settings: { dispatch: { ticket_print: 'on_sale' } },
    });
    expect(await service.printShipped(55)).toEqual({});
    expect(jobs.enqueue).not.toHaveBeenCalled();
  });

  it('el aviso nombra las órdenes, y calla si no falta nada', () => {
    expect(unprintedTicketsNotice({})).toEqual({});
    expect(unprintedTicketsNotice({ unprinted_ticket_orders: ['ORD-55'] }).tiquete_despacho).toContain(
      'falta imprimir el tiquete de despacho de ORD-55.',
    );
    expect(unprintedTicketsNotice({ unprinted_ticket_orders: [] }).tiquete_despacho).toContain(
      'falta imprimir el tiquete de despacho.',
    );
  });
});
