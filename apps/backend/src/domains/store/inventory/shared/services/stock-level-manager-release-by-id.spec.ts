import { StockLevelManager } from './stock-level-manager.service';
jest.mock('../../../workflows/engine/workflow-trigger.outbox', () => ({
  recordTriggerEvent: jest.fn().mockResolvedValue(false),
}));

/**
 * QUI-575 — `releaseReservationById` libera UNA reserva: solo esa fila pasa a
 * `cancelled` y solo su cantidad vuelve a `quantity_available`. Las reservas de
 * las otras órdenes (B, C) del mismo producto/bodega quedan intactas.
 *
 * El fake en memoria imita el cliente scoped: `findFirst` solo ve las filas de
 * la tienda del contexto (las reservas de otra tienda no existen para él).
 */
describe('StockLevelManager.releaseReservationById (QUI-575)', () => {
  let service: StockLevelManager;
  let reservations: any[];
  let stockLevel: any;
  let prismaMock: any;

  const matches = (row: any, where: any) =>
    Object.entries(where).every(([k, v]) => row[k] === v);

  beforeEach(() => {
    reservations = [
      // Orden A, B y C reservan el mismo producto en la misma bodega.
      { id: 1, product_id: 100, product_variant_id: null, location_id: 5, quantity: 2, reserved_for_type: 'order', reserved_for_id: 11, status: 'active', store: 7 },
      { id: 2, product_id: 100, product_variant_id: null, location_id: 5, quantity: 3, reserved_for_type: 'order', reserved_for_id: 12, status: 'active', store: 7 },
      { id: 3, product_id: 100, product_variant_id: null, location_id: 5, quantity: 4, reserved_for_type: 'order', reserved_for_id: 13, status: 'active', store: 7 },
      // Otra tienda: invisible para el cliente scoped.
      { id: 9, product_id: 900, product_variant_id: null, location_id: 50, quantity: 1, reserved_for_type: 'order', reserved_for_id: 99, status: 'active', store: 8 },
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

    const visible = () => reservations.filter((r) => r.store === 7);
    prismaMock = {
      stock_reservations: {
        findFirst: jest.fn(async ({ where }) =>
          visible().find((r) => matches(r, where)) ?? null,
        ),
        updateMany: jest.fn(async ({ where, data }) => {
          const hit = visible().filter(
            (r) => r.id === where.id && r.status === where.status,
          );
          hit.forEach((r) => Object.assign(r, data));
          return { count: hit.length };
        }),
      },
      stock_levels: {
        findFirst: jest.fn(async () => stockLevel),
        update: jest.fn(async ({ data }) => Object.assign(stockLevel, data)),
      },
      $queryRaw: jest.fn().mockResolvedValue([]),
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

  it('libera solo la reserva de la orden A; B y C siguen activas', async () => {
    const released = await service.releaseReservationById(1);

    expect(released).toEqual(
      expect.objectContaining({ id: 1, quantity: 2, location_id: 5 }),
    );
    expect(reservations.find((r) => r.id === 1).status).toBe('cancelled');
    expect(reservations.find((r) => r.id === 2).status).toBe('active');
    expect(reservations.find((r) => r.id === 3).status).toBe('active');
  });

  it('el reservado baja solo lo de A y el disponible sube esa cantidad', async () => {
    await service.releaseReservationById(1);

    expect(stockLevel.quantity_reserved).toBe(7); // 9 - 2
    expect(stockLevel.quantity_available).toBe(13); // 11 + 2
    // Liberar no es entregar: el físico no cambia.
    expect(stockLevel.quantity_on_hand).toBe(20);
  });

  it('una reserva de otra tienda no se encuentra ni se libera', async () => {
    const released = await service.releaseReservationById(9);

    expect(released).toBeNull();
    expect(reservations.find((r) => r.id === 9).status).toBe('active');
    // The scope check runs before the (unscoped) transaction is opened.
    expect(prismaMock.$transaction).not.toHaveBeenCalled();
    expect(prismaMock.stock_levels.update).not.toHaveBeenCalled();
  });

  it('una reserva ya liberada devuelve null y no vuelve a sumar disponible', async () => {
    await service.releaseReservationById(1);
    const again = await service.releaseReservationById(1);

    expect(again).toBeNull();
    expect(stockLevel.quantity_available).toBe(13);
  });
});
