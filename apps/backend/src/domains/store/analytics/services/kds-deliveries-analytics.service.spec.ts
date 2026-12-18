import { KdsDeliveriesAnalyticsService } from './kds-deliveries-analytics.service';
import { RequestContextService } from '@common/context/request-context.service';

/**
 * QUI-1278 — reporte de entregas por KDS: persona, estación y producto en un
 * rango de fechas, con alcance de tienda explícito.
 */
describe('KdsDeliveriesAnalyticsService (QUI-1278)', () => {
  const item = (over: {
    at: string;
    qty: number;
    kds: string;
    product: string;
    variant?: string | null;
    user?: { first_name: string; last_name: string } | null;
  }) => ({
    quantity: over.qty,
    variant_label: over.variant ?? null,
    kitchen_ticket: { kds: { name: over.kds } },
    order_item: {
      product_name: over.product,
      delivered_at: new Date(over.at),
      delivered_by_user: over.user === undefined ? { first_name: 'Ana', last_name: 'Ruiz' } : over.user,
      orders: { order_number: 'ORD-1' },
    },
  });

  function build(items: unknown[]) {
    const prisma = {
      store_settings: {
        findFirst: jest.fn().mockResolvedValue({
          settings: {},
          stores: { timezone: 'America/Bogota' },
        }),
      },
      kitchen_ticket_items: { findMany: jest.fn().mockResolvedValue(items) },
    };
    return { service: new KdsDeliveriesAnalyticsService(prisma as any), prisma };
  }

  beforeEach(() => {
    jest.spyOn(RequestContextService, 'getContext').mockReturnValue({ store_id: 3 } as any);
  });
  afterEach(() => jest.restoreAllMocks());

  it('filtra por tienda, solo líneas de entrega entregadas y por fecha de entrega en la zona de la tienda', async () => {
    const { service, prisma } = build([]);
    await service.getDeliveries({ date_from: '2026-12-01', date_to: '2026-12-15' } as any);
    const where = prisma.kitchen_ticket_items.findMany.mock.calls[0][0].where;
    expect(where).toMatchObject({
      is_delivery_only: true,
      status: 'delivered',
      kitchen_ticket: { store_id: 3 },
    });
    // 2026-12-01 00:00 en Bogotá = 05:00 UTC.
    expect(where.order_item.delivered_at.gte.toISOString()).toBe('2026-12-01T05:00:00.000Z');
  });

  it('devuelve persona, estación y producto, del más reciente al más antiguo, con totales', async () => {
    const { service } = build([
      item({ at: '2026-12-02T15:00:00Z', qty: 2, kds: 'Barra', product: 'Agua', variant: '600 ml' }),
      item({ at: '2026-12-03T15:00:00Z', qty: 1, kds: 'Barra', product: 'Cerveza', user: null }),
    ]);
    const res = await service.getDeliveries({ date_from: '2026-12-01', date_to: '2026-12-15' } as any);
    expect(res.rows.map((r) => [r.product_name, r.kds_name, r.delivered_by_name, r.quantity])).toEqual([
      ['Cerveza', 'Barra', '', 1],
      ['Agua · 600 ml', 'Barra', 'Ana Ruiz', 2],
    ]);
    expect(res.summary).toEqual({ delivery_count: 2, units: 3 });
  });

  it('sin tienda en el contexto falla', async () => {
    jest.spyOn(RequestContextService, 'getContext').mockReturnValue({} as any);
    const { service } = build([]);
    await expect(service.getDeliveries({} as any)).rejects.toBeDefined();
  });
});
