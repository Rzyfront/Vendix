import { InventoryAdjustmentsService } from './inventory-adjustments.service';
import { StockLevelManager } from '../shared/services/stock-level-manager.service';
jest.mock('../../workflows/engine/workflow-trigger.outbox', () => ({
  recordTriggerEvent: jest.fn().mockResolvedValue(false),
}));

/**
 * QUI-575 (decisión 12C) — «Liberar todas» del producto
 * (`POST reservations/release-by-product`) libera SOLO las reservas de ventas
 * (`reserved_for_type = 'order'`). Separados, traslados y remisiones descuentan
 * stock DESDE su reserva al entregarse: liberarlas aquí inflaría el inventario,
 * así que quedan activas y sus unidades siguen reservadas.
 */
describe('InventoryAdjustmentsService.releaseReservationsByProduct (QUI-575)', () => {
  let reservations: any[];
  let stockLevel: any;
  let prismaMock: any;
  let service: InventoryAdjustmentsService;

  const matches = (r: any, where: any) =>
    Object.entries(where).every(([key, value]) => r[key] === value);

  beforeEach(() => {
    reservations = [
      // Venta (orden) #501: 2 + 3 unidades.
      { id: 1, product_id: 100, product_variant_id: null, location_id: 5, quantity: 2, status: 'active', reserved_for_type: 'order', reserved_for_id: 501 },
      { id: 2, product_id: 100, product_variant_id: null, location_id: 5, quantity: 3, status: 'active', reserved_for_type: 'order', reserved_for_id: 502 },
      // Separado #40: 4 unidades.
      { id: 3, product_id: 100, product_variant_id: null, location_id: 5, quantity: 4, status: 'active', reserved_for_type: 'layaway', reserved_for_id: 40 },
      // Traslado #7 y remisión #9.
      { id: 4, product_id: 100, product_variant_id: null, location_id: 5, quantity: 1, status: 'active', reserved_for_type: 'transfer', reserved_for_id: 7 },
      { id: 5, product_id: 100, product_variant_id: null, location_id: 5, quantity: 1, status: 'active', reserved_for_type: 'dispatch_note', reserved_for_id: 9 },
    ];
    stockLevel = {
      id: 77,
      product_id: 100,
      product_variant_id: null,
      location_id: 5,
      quantity_on_hand: 20,
      quantity_reserved: 11,
      quantity_available: 9,
    };

    prismaMock = {
      stock_reservations: {
        findMany: jest.fn(async ({ where }) =>
          reservations.filter((r) => matches(r, where)).map((r) => ({ ...r })),
        ),
        updateMany: jest.fn(async ({ where, data }) => {
          const hit = reservations.filter((r) => matches(r, where));
          hit.forEach((r) => Object.assign(r, data));
          return { count: hit.length };
        }),
      },
      $queryRaw: jest.fn().mockResolvedValue([]),
      stock_levels: {
        findFirst: jest.fn(async () => ({ ...stockLevel })),
        update: jest.fn(async ({ data }) => Object.assign(stockLevel, data)),
      },
      $transaction: jest.fn((cb: any) => cb(prismaMock)),
    };

    const stockLevelManager = new StockLevelManager(
      prismaMock,
      {} as any,
      { emit: jest.fn() } as any,
      {} as any,
      {} as any,
      {} as any,
    );
    jest
      .spyOn(stockLevelManager as any, 'syncProductStock')
      .mockResolvedValue(undefined as any);

    service = new InventoryAdjustmentsService(
      prismaMock,
      stockLevelManager,
      { emit: jest.fn() } as any,
      {} as any,
      {} as any,
      {} as any,
    );
  });

  afterEach(() => jest.restoreAllMocks());

  it('libera solo las reservas de ventas y deja intactas separado, traslado y remisión', async () => {
    const result = await service.releaseReservationsByProduct(100);

    expect(result).toEqual({ released_count: 2, total_quantity: 5 });

    const statusById = Object.fromEntries(
      reservations.map((r) => [r.id, r.status]),
    );
    expect(statusById).toEqual({
      1: 'cancelled',
      2: 'cancelled',
      3: 'active',
      4: 'active',
      5: 'active',
    });

    // Solo las 5 unidades de ventas vuelven a disponible; las 6 de separado,
    // traslado y remisión siguen reservadas. On-hand no cambia.
    expect(stockLevel.quantity_available).toBe(14);
    expect(stockLevel.quantity_reserved).toBe(6);
    expect(stockLevel.quantity_on_hand).toBe(20);
  });

  it('un producto con solo reservas que no son de ventas no libera nada ni toca el stock', async () => {
    reservations = reservations.filter((r) => r.reserved_for_type !== 'order');

    const result = await service.releaseReservationsByProduct(100);

    expect(result).toEqual({ released_count: 0, total_quantity: 0 });
    expect(reservations.every((r) => r.status === 'active')).toBe(true);
    expect(prismaMock.stock_reservations.updateMany).not.toHaveBeenCalled();
    expect(prismaMock.stock_levels.update).not.toHaveBeenCalled();
  });
});
