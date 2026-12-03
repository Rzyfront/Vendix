import { ProductReservationsService } from './product-reservations.service';
import { VendixHttpException } from 'src/common/errors';
import { RequestContextService } from '@common/context/request-context.service';
jest.mock('../../workflows/engine/workflow-trigger.outbox', () => ({
  recordTriggerEvent: jest.fn().mockResolvedValue(false),
}));

/**
 * QUI-575 — Read model de reservas activas por producto y liberación de UNA
 * reserva. Las referencias polimórficas se resuelven con una consulta agrupada
 * por tipo (sin N+1) a través del cliente scoped por tienda.
 */
describe('ProductReservationsService (QUI-575)', () => {
  let prisma: any;
  let stockLevelManager: any;
  let auditService: any;
  let service: ProductReservationsService;

  const reservation = (over: Record<string, any>) => ({
    id: 1,
    product_id: 100,
    product_variant_id: null,
    location_id: 5,
    quantity: 1,
    created_at: new Date('2026-12-01T15:00:00Z'),
    expires_at: null,
    reserved_for_type: 'order',
    reserved_for_id: 11,
    inventory_locations: { name: 'Bodega principal' },
    product_variants: null,
    ...over,
  });

  beforeEach(() => {
    prisma = {
      products: { findFirst: jest.fn().mockResolvedValue({ id: 100 }) },
      stock_reservations: { findMany: jest.fn().mockResolvedValue([]) },
      orders: { findMany: jest.fn().mockResolvedValue([]) },
      layaway_plans: { findMany: jest.fn().mockResolvedValue([]) },
      stock_transfers: { findMany: jest.fn().mockResolvedValue([]) },
      dispatch_notes: { findMany: jest.fn().mockResolvedValue([]) },
    };
    stockLevelManager = { releaseReservationById: jest.fn() };
    auditService = { log: jest.fn().mockResolvedValue(undefined) };
    service = new ProductReservationsService(prisma, stockLevelManager, auditService);
  });

  afterEach(() => jest.restoreAllMocks());

  it('sin reservas activas devuelve cero filas y totales en cero', async () => {
    const result = await service.getActiveReservationsByProduct(100);

    expect(result.rows).toEqual([]);
    expect(result.summary).toEqual({
      total_quantity: 0,
      reservation_count: 0,
      reference_count: 0,
      order_count: 0,
    });
    expect(prisma.orders.findMany).not.toHaveBeenCalled();
  });

  it('reservas en 3 órdenes → 3 filas con orden, cliente y cantidad (una sola consulta de órdenes)', async () => {
    prisma.stock_reservations.findMany.mockResolvedValue([
      reservation({ id: 1, reserved_for_id: 11, quantity: 2 }),
      reservation({ id: 2, reserved_for_id: 12, quantity: 3 }),
      reservation({ id: 3, reserved_for_id: 13, quantity: 4 }),
    ]);
    prisma.orders.findMany.mockResolvedValue([
      { id: 11, order_number: 'ORD-11', customer_alias: null, users: { first_name: 'Ana', last_name: 'Pérez' } },
      { id: 12, order_number: 'ORD-12', customer_alias: 'Mesa 4', users: null },
      // Venta anónima: sin cliente ni alias.
      { id: 13, order_number: 'ORD-13', customer_alias: null, users: null },
    ]);

    const result = await service.getActiveReservationsByProduct(100);

    expect(prisma.orders.findMany).toHaveBeenCalledTimes(1);
    expect(prisma.orders.findMany.mock.calls[0][0].where).toEqual({
      id: { in: [11, 12, 13] },
    });
    expect(
      result.rows.map((r) => [r.reference_number, r.customer_name, r.quantity]),
    ).toEqual([
      ['ORD-11', 'Ana Pérez', 2],
      ['ORD-12', 'Mesa 4', 3],
      ['ORD-13', null, 4],
    ]);
    expect(result.rows[0].location_name).toBe('Bodega principal');
    expect(result.summary).toEqual({
      total_quantity: 9,
      reservation_count: 3,
      reference_count: 3,
      order_count: 3,
    });
  });

  it('filas transfer/layaway/adjustment se devuelven con su tipo, sin cliente', async () => {
    prisma.stock_reservations.findMany.mockResolvedValue([
      reservation({ id: 1, reserved_for_type: 'transfer', reserved_for_id: 31 }),
      reservation({ id: 2, reserved_for_type: 'layaway', reserved_for_id: 41 }),
      reservation({ id: 3, reserved_for_type: 'adjustment', reserved_for_id: 51 }),
    ]);
    prisma.stock_transfers.findMany.mockResolvedValue([
      { id: 31, transfer_number: 'TR-31' },
    ]);
    prisma.layaway_plans.findMany.mockResolvedValue([
      { id: 41, plan_number: 'SEP-41' },
    ]);

    const result = await service.getActiveReservationsByProduct(100);

    expect(
      result.rows.map((r) => [r.reserved_for_type, r.reference_number, r.customer_name]),
    ).toEqual([
      ['transfer', 'TR-31', null],
      ['layaway', 'SEP-41', null],
      ['adjustment', null, null],
    ]);
    expect(prisma.orders.findMany).not.toHaveBeenCalled();
    expect(result.summary.order_count).toBe(0);
    expect(result.summary.reference_count).toBe(3);
  });

  it('producto con variantes: filtra por variante y expone su nombre', async () => {
    prisma.stock_reservations.findMany.mockResolvedValue([
      reservation({ product_variant_id: 7, product_variants: { name: 'Talla M', sku: 'CAM-M' } }),
    ]);
    prisma.orders.findMany.mockResolvedValue([
      { id: 11, order_number: 'ORD-11', customer_alias: null, users: null },
    ]);

    const result = await service.getActiveReservationsByProduct(100, 7);

    expect(prisma.stock_reservations.findMany.mock.calls[0][0].where).toEqual({
      product_id: 100,
      status: 'active',
      product_variant_id: 7,
    });
    expect(result.rows[0].variant_name).toBe('Talla M');
  });

  it('producto de otra tienda (no visible en el scope) → 404 sin leer reservas', async () => {
    prisma.products.findFirst.mockResolvedValue(null);

    await expect(service.getActiveReservationsByProduct(999)).rejects.toBeInstanceOf(
      VendixHttpException,
    );
    expect(prisma.stock_reservations.findMany).not.toHaveBeenCalled();
  });

  it('liberar una reserva delega en la primitiva por id', async () => {
    prisma.stock_reservations.findFirst = jest
      .fn()
      .mockResolvedValue({ reserved_for_type: 'order' });
    stockLevelManager.releaseReservationById.mockResolvedValue({
      id: 1, product_id: 100, product_variant_id: null, location_id: 5, quantity: 2,
    });

    await expect(service.releaseReservation(1)).resolves.toEqual(
      expect.objectContaining({ id: 1, quantity: 2 }),
    );
    expect(stockLevelManager.releaseReservationById).toHaveBeenCalledWith(1);
  });

  it('liberar una reserva deja auditoría de quién, qué orden y cuánto', async () => {
    prisma.stock_reservations.findFirst = jest
      .fn()
      .mockResolvedValue({ reserved_for_type: 'order', reserved_for_id: 11 });
    stockLevelManager.releaseReservationById.mockResolvedValue({
      id: 1, product_id: 100, product_variant_id: null, location_id: 5, quantity: 2,
    });
    jest
      .spyOn(RequestContextService, 'getContext')
      .mockReturnValue({ user_id: 42, store_id: 7 } as any);

    await service.releaseReservation(1);

    expect(auditService.log).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 42,
        storeId: 7,
        action: 'inventory.reservation.released',
        resource: 'stock_reservations',
        resourceId: 1,
        oldValues: { status: 'active' },
        newValues: { status: 'cancelled' },
        metadata: expect.objectContaining({
          reserved_for_type: 'order',
          reserved_for_id: 11,
          quantity: 2,
          location_id: 5,
        }),
      }),
    );
  });

  it('liberar una reserva de otra tienda o ya inactiva → 404 INV_RESERVATION_FIND_001', async () => {
    // El cliente scoped no ve la fila de otra tienda.
    prisma.stock_reservations.findFirst = jest.fn().mockResolvedValue(null);

    await expect(service.releaseReservation(9)).rejects.toMatchObject({
      errorCode: 'INV_RESERVATION_FIND_001',
    });
    expect(stockLevelManager.releaseReservationById).not.toHaveBeenCalled();
  });

  it('si la reserva desaparece entre la lectura y la liberación → 404', async () => {
    prisma.stock_reservations.findFirst = jest
      .fn()
      .mockResolvedValue({ reserved_for_type: 'order' });
    stockLevelManager.releaseReservationById.mockResolvedValue(null);

    await expect(service.releaseReservation(1)).rejects.toMatchObject({
      errorCode: 'INV_RESERVATION_FIND_001',
    });
    expect(auditService.log).not.toHaveBeenCalled();
  });

  it.each(['layaway', 'transfer', 'dispatch_note', 'adjustment'])(
    'una reserva %s no se libera individualmente → 409 INV_RESERVATION_RELEASE_001',
    async (type) => {
      prisma.stock_reservations.findFirst = jest
        .fn()
        .mockResolvedValue({ reserved_for_type: type });

      await expect(service.releaseReservation(5)).rejects.toMatchObject({
        errorCode: 'INV_RESERVATION_RELEASE_001',
      });
      expect(stockLevelManager.releaseReservationById).not.toHaveBeenCalled();
    },
  );
});
