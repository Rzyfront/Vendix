import { Prisma } from '@prisma/client';
import { ProductionOrdersService } from './production-orders.service';
import { RequestContextService } from '../../../common/context/request-context.service';

/**
 * QUI-898 + decisión 2026-12-04 (opción A): la nota informal de la mesa
 * (`table_sessions.informal_notes`) llega a la tarjeta del día de Producción
 * igual que a KDS y a la comanda impresa. Se lee de la última sesión de la
 * venta; una venta sin mesa no trae nota.
 */
describe('ProductionOrdersService.findDay — nota informal de la mesa (QUI-898)', () => {
  let prisma: any;
  let service: ProductionOrdersService;

  const row = (id: number, order_id: number | null, sale_order: unknown) => ({
    id,
    order_number: `OP-${id}`,
    status: 'draft',
    source: order_id ? 'order' : 'manual',
    product_id: 50,
    planned_qty: new Prisma.Decimal(1),
    produced_qty: null,
    started_at: null,
    produced_at: null,
    due_date: new Date('2026-11-10T17:00:00Z'),
    created_at: new Date('2026-11-09T20:00:00Z'),
    order_id,
    product: { name: 'Torta' },
    sale_order,
  });

  beforeEach(() => {
    prisma = {
      // Hotfix G — findDay reads the sale lines' kitchen notes.
      order_items: { findMany: jest.fn().mockResolvedValue([]) },
      production_orders: {
        findMany: jest.fn().mockResolvedValue([]),
        groupBy: jest.fn().mockResolvedValue([]),
      },
      store_settings: {
        findFirst: jest.fn().mockResolvedValue({
          settings: {},
          stores: { timezone: 'America/Bogota' },
        }),
      },
    };
    jest
      .spyOn(RequestContextService, 'getContext')
      .mockReturnValue({ store_id: 1, organization_id: 9 } as any);
    service = new ProductionOrdersService(prisma, {} as any, {} as any, { emit: jest.fn() } as any);
  });

  afterEach(() => jest.restoreAllMocks());

  it('lee la nota de la última sesión de la venta y la expone en la tarjeta', async () => {
    prisma.production_orders.findMany.mockResolvedValue([
      row(1, 77, {
        order_number: 'POS-0077',
        customer_alias: 'Mesa 4',
        users: null,
        table_sessions: [{ informal_notes: '  Sin afán, sobremesa larga  ' }],
      }),
      row(2, 78, {
        order_number: 'POS-0078',
        customer_alias: null,
        users: { first_name: 'Ana', last_name: 'Ruiz' },
        table_sessions: [],
      }),
      row(3, null, null),
    ]);

    const day: any = await service.findDay({ date: '2026-11-10' });

    expect(
      prisma.production_orders.findMany.mock.calls[0][0].select.sale_order.select.table_sessions,
    ).toEqual({ select: { informal_notes: true }, orderBy: { opened_at: 'desc' }, take: 1 });
    const byOrder = new Map(day.cards.map((c: any) => [c.order_id, c]));
    expect((byOrder.get(77) as any).table_note).toBe('Sin afán, sobremesa larga');
    expect((byOrder.get(78) as any).table_note).toBeNull();
    expect((byOrder.get(null) as any).table_note).toBeNull();
  });
});
