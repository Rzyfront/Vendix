import { StockLevelManager } from './stock-level-manager.service';
jest.mock('../../../workflows/engine/workflow-trigger.outbox', () => ({
  recordTriggerEvent: jest.fn().mockResolvedValue(false),
}));

/**
 * QUI-575 — «Liberar todas» reclama cada fila con `status: 'active'`. Si una
 * liberación individual gana una fila en paralelo, «Liberar todas» no vuelve
 * a sumar esa cantidad a `quantity_available`: solo suma lo que reclamó.
 */
describe('StockLevelManager.releaseAllReservationsForProduct claim (QUI-575)', () => {
  let service: StockLevelManager;
  let reservations: any[];
  let stockLevel: any;
  let prismaMock: any;

  beforeEach(() => {
    reservations = [
      { id: 1, product_id: 100, product_variant_id: null, location_id: 5, quantity: 2, status: 'active' },
      { id: 2, product_id: 100, product_variant_id: null, location_id: 5, quantity: 3, status: 'active' },
      { id: 3, product_id: 100, product_variant_id: null, location_id: 5, quantity: 4, status: 'active' },
    ];
    stockLevel = {
      id: 77,
      product_id: 100,
      product_variant_id: null,
      location_id: 5,
      quantity_on_hand: 20,
      quantity_reserved: 9,
      quantity_available: 11,
    };

    prismaMock = {
      stock_reservations: {
        findMany: jest.fn(async () =>
          reservations.filter((r) => r.status === 'active').map((r) => ({ ...r })),
        ),
        updateMany: jest.fn(async ({ where, data }) => {
          const hit = reservations.filter(
            (r) => r.id === where.id && r.status === where.status,
          );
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

    service = new StockLevelManager(
      prismaMock,
      {} as any,
      { emit: jest.fn() } as any,
      {} as any,
      {} as any,
      {} as any,
    );
    jest
      .spyOn(service as any, 'syncProductStock')
      .mockResolvedValue(undefined as any);
  });

  afterEach(() => jest.restoreAllMocks());

  it('cada fila se reclama con status active', async () => {
    const result = await service.releaseAllReservationsForProduct(100);

    expect(result).toEqual({ released_count: 3, total_quantity: 9 });
    for (const call of prismaMock.stock_reservations.updateMany.mock.calls) {
      expect(call[0].where.status).toBe('active');
    }
    expect(reservations.every((r) => r.status === 'cancelled')).toBe(true);
    expect(stockLevel.quantity_available).toBe(20); // 11 + 9
    expect(stockLevel.quantity_reserved).toBe(0);
  });

  it('una fila liberada en paralelo por la liberación individual no se suma dos veces', async () => {
    // La liberación individual gana la fila 1 entre la lectura y el claim:
    // ya devolvió sus 2 unidades a disponible.
    const realUpdateMany = prismaMock.stock_reservations.updateMany;
    let raced = false;
    prismaMock.stock_reservations.updateMany = jest.fn(async (args: any) => {
      if (!raced) {
        raced = true;
        reservations[0].status = 'cancelled';
        stockLevel.quantity_available += 2;
        stockLevel.quantity_reserved -= 2;
      }
      return realUpdateMany(args);
    });

    const result = await service.releaseAllReservationsForProduct(100);

    expect(result).toEqual({ released_count: 2, total_quantity: 7 });
    // 11 + 2 (individual) + 7 (todas) = 20, no 22.
    expect(stockLevel.quantity_available).toBe(20);
    expect(stockLevel.quantity_reserved).toBe(0);
    expect(stockLevel.quantity_on_hand).toBe(20);
  });

  it('si otra liberación ya reclamó todas las filas no toca stock_levels', async () => {
    prismaMock.stock_reservations.updateMany = jest.fn(async () => ({ count: 0 }));

    const result = await service.releaseAllReservationsForProduct(100);

    expect(result).toEqual({ released_count: 0, total_quantity: 0 });
    expect(prismaMock.stock_levels.update).not.toHaveBeenCalled();
  });
});
