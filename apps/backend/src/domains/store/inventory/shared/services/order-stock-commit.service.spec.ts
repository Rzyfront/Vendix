import { unitsWithoutNote } from '../../../dispatch-notes/utils/pending-order-lines.util';
import { linesFreedByVoid, partiallyDispatchedLines, unitsNeverOut, withReturnedUnits } from '../helpers/partially-dispatched-lines.helper';
import { OrderStockCommitService } from './order-stock-commit.service';
import { StorePrismaService } from '../../../../../prisma/services/store-prisma.service';
import { StockLevelManager } from './stock-level-manager.service';
import { SellableStockAllocator } from './sellable-stock-allocator.service';
import { SerialNumberEnforcementService } from '../../serial-numbers/serial-number-enforcement.service';
import { InventorySerialNumbersService } from '../../serial-numbers/inventory-serial-numbers.service';
import { StockValidatorService } from './stock-validator.service';

/**
 * Regresión del claim atómico de {@link OrderStockCommitService.processLine}.
 *
 * Regla dura: prohibido el DOBLE DESCUENTO de stock. La idempotencia por
 * `order_items.inventory_committed` ya no es un read-then-write (frágil bajo
 * READ COMMITTED ante un doble-submit concurrente): la deducción ahora la
 * SERIALIZA un UPDATE condicional
 *   `UPDATE order_items SET inventory_committed=true WHERE id=? AND inventory_committed=false`.
 * El ganador de la carrera obtiene `count=1` (deduce); el perdedor obtiene
 * `count=0` y debe SALIR sin tocar `StockLevelManager.updateStock`.
 *
 * Estas pruebas reducen esa carrera a una aserción determinista mockeando el
 * resultado del `updateMany` — sin BD ni concurrencia real.
 */
describe('OrderStockCommitService — claim atómico anti doble-descuento', () => {
  let service: OrderStockCommitService;
  let prismaMock: any;
  let txMock: any;
  let stockLevelManagerMock: any;
  let allocatorMock: any;
  let serialEnforcementMock: any;
  let serialNumbersMock: any;

  /** Orden con UNA línea tracked, no-service, sin consumir aún. */
  const buildOrder = (quantity = 1) => ({
    id: 1,
    store_id: 7,
    stores: { organization_id: 1, industries: [] },
    order_items: [
      {
        id: 10,
        product_id: 100,
        product_variant_id: null,
        quantity,
        stock_units_consumed: null,
        products: { id: 100, track_inventory: true, product_type: 'simple' },
        product_variants: null,
        inventory_committed: false,
        inventory_consumed_at_fire: false,
        skip_kds: false,
      },
    ],
  });

  const OPTS = {
    movementType: 'sale' as const,
    blockOnInsufficient: true,
    consumeSerials: false,
    reason: 'test',
  };

  beforeEach(() => {
    txMock = {
      orders: { findUnique: jest.fn().mockResolvedValue(buildOrder()), findFirst: jest.fn().mockResolvedValue(buildOrder()) },
      $queryRaw: jest.fn().mockResolvedValue([{ id: 1, state: 'processing' }]),
      order_items: { updateMany: jest.fn() },
      production_orders: { findMany: jest.fn().mockResolvedValue([]) },
      order_events: { findMany: jest.fn().mockResolvedValue([]) },
      dispatch_notes: { findMany: jest.fn().mockResolvedValue([]) },
      inventory_transactions: { findMany: jest.fn().mockResolvedValue([]) },
      order_return_decisions: { findMany: jest.fn().mockResolvedValue([]) },
      // reservationReader = tx (tx presente) → sin reserva activa.
      stock_reservations: { findMany: jest.fn().mockResolvedValue([]) },
    };

    prismaMock = {
      withoutScope: jest.fn(() => prismaMock),
    };

    stockLevelManagerMock = {
      getDefaultLocationForProduct: jest.fn().mockResolvedValue(3),
      releaseReservation: jest.fn().mockResolvedValue(undefined),
      releaseReservationsByReference: jest.fn().mockResolvedValue(undefined),
      releaseReservationQuantity: jest.fn().mockResolvedValue(0),
      updateStock: jest
        .fn()
        .mockResolvedValue({ cost_snapshot: { total_cost: 0 } }),
    };

    // El allocator real es puro salvo la lectura; se mockea SOLO la lectura y
    // se conserva `allocate`/`absorbShortfall` reales para que estas pruebas
    // ejerciten el reparto de verdad.
    const realAllocator = new SellableStockAllocator({} as any);
    allocatorMock = {
      getSellableLevels: jest
        .fn()
        .mockResolvedValue([{ location_id: 3, quantity_available: 10 }]),
      allocate: realAllocator.allocate.bind(realAllocator),
      absorbShortfall: realAllocator.absorbShortfall.bind(realAllocator),
      allocateForLine: jest.fn(async (_s, _p, _v, qty, preferred = []) =>
        realAllocator.allocate(
          qty,
          await allocatorMock.getSellableLevels(),
          preferred,
        ),
      ),
    };

    serialEnforcementMock = { isSerialized: jest.fn().mockResolvedValue(false) };
    serialNumbersMock = {};

    service = new OrderStockCommitService(
      prismaMock as unknown as StorePrismaService,
      stockLevelManagerMock as unknown as StockLevelManager,
      allocatorMock as unknown as SellableStockAllocator,
      serialEnforcementMock as unknown as SerialNumberEnforcementService,
      serialNumbersMock as unknown as InventorySerialNumbersService,
    );
  });

  it('QUI-1458 — al cobrar, el costo incluye lo que ya se entregó línea por línea', async () => {
    const [soda] = buildOrder().order_items;
    const line = { ...soda, inventory_committed: true, delivered_at: new Date(), cancelled_at: null };
    const order = {
      ...buildOrder(),
      order_items: [
        line,
        { ...line, id: 11, cancelled_at: new Date() },
        { ...line, id: 12, inventory_consumed_at_fire: true },
        { ...soda, id: 13 },
        // Su entrega se deshizo: ya salió, así que su costo sigue siendo de esta venta.
        { ...line, id: 14, delivered_at: null },
      ],
    };
    txMock.orders.findUnique.mockResolvedValue(order);
    txMock.order_items.updateMany.mockResolvedValue({ count: 1 });
    txMock.order_events = {
      findMany: jest.fn().mockResolvedValue([
        { order_item_id: 10, payload: { automatic: true, stock_cost: 1200 } },
        { order_item_id: 10, payload: null },
        { order_item_id: 14, payload: { stock_cost: 400 } },
        // Se canceló una parte después de deshacer: su costo se resta.
        { order_item_id: 14, payload: { quantity_cancelled: 1, stock_cost: -300 } },
      ]),
    };
    stockLevelManagerMock.updateStock.mockResolvedValue({ cost_snapshot: { total_cost: 500 } });

    // La cancelada no cuenta y el plato ya asentó su costo al enviarse a cocina.
    const result = await service.commitOrderDelivery(1, OPTS, txMock);
    expect(result.totalCost).toBe(1800);
    expect(txMock.order_events.findMany.mock.calls[0][0].where.order_item_id).toEqual({ in: [10, 14] });

    // Entregar otra línea no arrastra el costo de las demás.
    txMock.order_events.findMany.mockClear();
    await service.commitOrderLines(1, [13], { ...OPTS, tx: txMock });
    expect(txMock.order_events.findMany).not.toHaveBeenCalled();
  });

  it('QUI-1458 — lo que ya volvió por reembolso o devolución antes de cerrar no se asienta con la venta', async () => {
    const [soda] = buildOrder().order_items;
    const line = { ...soda, inventory_committed: true, delivered_at: new Date(), cancelled_at: null };
    txMock.orders.findUnique.mockResolvedValue({ ...buildOrder(), order_items: [line, { ...line, id: 15 }] });
    txMock.order_events.findMany.mockResolvedValue([
      { order_item_id: 10, payload: { stock_cost: 1200 } },
      // Salió antes de guardar su costo: ni suma ni se le resta lo que volvió.
      { order_item_id: 15, payload: null },
    ]);
    txMock.inventory_transactions.findMany.mockResolvedValue([{ total_cost: 300 }]);
    txMock.order_return_decisions.findMany.mockResolvedValue([{ returned_cost: 200 }]);

    const result = await service.commitOrderDelivery(1, OPTS, txMock);
    expect(result.totalCost).toBe(700);
    expect(txMock.inventory_transactions.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { quantity_change: { gt: 0 }, OR: [{ order_item_id: { in: [10] } }] },
      }),
    );
  });

  it('D — entregar, anular el pago y volver a cobrar descuenta el stock UNA sola vez (claim con estado real)', async () => {
    // Fila en memoria: el `updateMany` condicional se comporta como Postgres
    // (sólo reclama si `inventory_committed` sigue en false) y cada lectura
    // de la orden ve el flag actual — sin forzar el count a mano.
    const row = buildOrder();
    txMock.orders.findUnique.mockImplementation(async () => row);
    txMock.orders.findFirst.mockImplementation(async () => row);
    txMock.order_items.updateMany.mockImplementation(async ({ where, data }: any) => {
      const item = row.order_items.find((i) => i.id === where.id);
      if (!item || item.inventory_committed !== where.inventory_committed) return { count: 0 };
      item.inventory_committed = data.inventory_committed;
      return { count: 1 };
    });

    // 1) Entrega (deliverOrderItem / cobro inicial): descuenta.
    await service.commitOrderLines(1, [10], { ...OPTS, tx: txMock });
    expect(stockLevelManagerMock.updateStock).toHaveBeenCalledTimes(1);

    // 2) `cancelPayment` no toca `order_items` → el flag sigue en true.
    // 3) Re-cobro directo → `updateOrderState('finished')` → commitOrderDelivery.
    const again = await service.commitOrderDelivery(1, { ...OPTS, reason: 'Order completed' }, txMock);
    expect(stockLevelManagerMock.updateStock).toHaveBeenCalledTimes(1);
    expect(again.committedItemCount).toBe(0);
  });

  it('QUI-1458 — si el cobro ya descontó la venta directa, la entrega automática no descuenta otra vez', async () => {
    const row = buildOrder();
    txMock.orders.findUnique.mockImplementation(async () => row);
    txMock.orders.findFirst.mockImplementation(async () => row);
    txMock.order_items.updateMany.mockImplementation(async ({ where, data }: any) => {
      const item = row.order_items.find((i) => i.id === where.id);
      if (!item || item.inventory_committed !== where.inventory_committed) return { count: 0 };
      item.inventory_committed = data.inventory_committed;
      return { count: 1 };
    });
    await service.commitOrderDelivery(1, OPTS, txMock);
    await service.commitOrderLines(1, [10], { ...OPTS, tx: txMock });
    await service.commitOrderLines(1, [10], { ...OPTS, tx: txMock });
    expect(stockLevelManagerMock.updateStock).toHaveBeenCalledTimes(1);
  });

  it('QUI-1012: venta de contado reabierta al programarla: al finalizarla en la entrega no vuelve a descontar inventario ni a registrar costo', async () => {
    // La venta se cobró y cerró en caja (línea ya descontada) y luego se
    // reabrió a `processing` al programar su entrega. «Finalizar» pasa por
    // `updateOrderState('finished')` → commitOrderDelivery.
    const reopened = buildOrder();
    reopened.order_items[0].inventory_committed = true;
    txMock.orders.findUnique.mockResolvedValue(reopened);
    txMock.orders.findFirst.mockResolvedValue(reopened);

    const result = await service.commitOrderDelivery(1, { ...OPTS, reason: 'Order completed' }, txMock);

    expect(stockLevelManagerMock.updateStock).not.toHaveBeenCalled();
    expect(txMock.order_items.updateMany).not.toHaveBeenCalled();
    expect(result.committedItemCount).toBe(0);
    // Sin costo, `emitDeliveryCogs` no emite `order.completed` (costo de ventas).
    expect(result.totalCost).toBe(0);
  });

  it('perdedor de la carrera (updateMany count=0) NO deduce stock ni marca committed', async () => {
    txMock.order_items.updateMany.mockResolvedValue({ count: 0 });

    const result = await service.commitOrderDelivery(1, OPTS, txMock);

    // El claim lo ganó otra tx → esta línea sale ANTES de tocar el stock.
    expect(txMock.order_items.updateMany).toHaveBeenCalledWith({
      where: { id: 10, inventory_committed: false },
      data: expect.objectContaining({ inventory_committed: true }),
    });
    expect(stockLevelManagerMock.updateStock).not.toHaveBeenCalled();
    expect(stockLevelManagerMock.releaseReservation).not.toHaveBeenCalled();
    expect(result.committedItemCount).toBe(0);
  });

  it('ganador de la carrera (updateMany count=1) deduce exactamente una vez', async () => {
    txMock.order_items.updateMany.mockResolvedValue({ count: 1 });

    const result = await service.commitOrderDelivery(1, OPTS, txMock);

    expect(stockLevelManagerMock.updateStock).toHaveBeenCalledTimes(1);
    expect(stockLevelManagerMock.updateStock).toHaveBeenCalledWith(
      expect.objectContaining({
        product_id: 100,
        quantity_change: -1,
        movement_type: 'sale',
      }),
      txMock,
    );
    expect(result.committedItemCount).toBe(1);
  });

  it.each([undefined, [{ product_id: 100, product_variant_id: null, serial_ids: [], serial_numbers: [] }]])(
    'direct_delivery serial exige selección explícita aun si flow/pay omite flags FE (%s)',
    async (posSelection) => {
      const direct = buildOrder();
      direct.order_items[0].products = {
        ...direct.order_items[0].products,
        product_type: 'physical',
        requires_serial_numbers: true,
      } as any;
      txMock.orders.findUnique.mockResolvedValue({ ...direct, delivery_type: 'direct_delivery' });
      serialEnforcementMock.isSerialized.mockResolvedValue(true);
      await expect(service.commitOrderDelivery(1, {
        ...OPTS, consumeSerials: true, posSelection,
      }, txMock)).rejects.toMatchObject({ errorCode: 'SERIAL_REQUIRED_001' });
      expect(txMock.order_items.updateMany).not.toHaveBeenCalled();
      expect(stockLevelManagerMock.updateStock).not.toHaveBeenCalled();
    },
  );

  it('direct_delivery serial rejects a selection for a different product', async () => {
    const direct = buildOrder();
    direct.order_items[0].products = {
      ...direct.order_items[0].products, product_type: 'physical',
      requires_serial_numbers: true,
    } as any;
    txMock.orders.findUnique.mockResolvedValue({ ...direct, delivery_type: 'direct_delivery' });
    await expect(service.commitOrderDelivery(1, {
      ...OPTS, consumeSerials: true,
      posSelection: [{ product_id: 999, serial_ids: [1] }],
    }, txMock)).rejects.toMatchObject({ errorCode: 'SERIAL_REQUIRED_001' });
    expect(txMock.order_items.updateMany).not.toHaveBeenCalled();
  });

  it('direct_delivery serial with confirmed selection still commits and links the line', async () => {
    const direct = buildOrder();
    direct.order_items[0].products = {
      ...direct.order_items[0].products, product_type: 'physical',
      requires_serial_numbers: true,
    } as any;
    txMock.orders.findUnique.mockResolvedValue({ ...direct, delivery_type: 'direct_delivery' });
    txMock.order_items.updateMany.mockResolvedValue({ count: 1 });
    serialEnforcementMock.isSerialized.mockResolvedValue(true);
    serialEnforcementMock.resolveOrCreateFromFreeText = jest.fn().mockResolvedValue([]);
    serialEnforcementMock.requireConfirmedSerials = jest.fn().mockResolvedValue(undefined);
    serialNumbersMock.transition = jest.fn().mockResolvedValue({ serial_number: 'IMEI-1' });
    serialNumbersMock.linkToDocument = jest.fn().mockResolvedValue(undefined);

    const result = await service.commitOrderDelivery(1, {
      ...OPTS, consumeSerials: true,
      posSelection: [{ product_id: 100, product_variant_id: null, serial_ids: [1] }],
    }, txMock);

    expect(result.committedItemCount).toBe(1);
    expect(serialNumbersMock.linkToDocument).toHaveBeenCalledWith(1, 'order_item', 10, txMock);
    expect(stockLevelManagerMock.updateStock).toHaveBeenCalledTimes(1);
  });

  it('no vuelve a consumir un plato cuyo BOM ya se descontó al disparar a cocina', async () => {
    const firedOrder: any = buildOrder();
    firedOrder.stores.industries = ['restaurant'];
    firedOrder.order_items[0].products.product_type = 'prepared';
    firedOrder.order_items[0].inventory_consumed_at_fire = true;
    txMock.orders.findFirst.mockResolvedValue(firedOrder);
    txMock.orders.findUnique.mockResolvedValue(firedOrder);

    const result = await service.commitOrderDelivery(1, OPTS, txMock);

    expect(txMock.order_items.updateMany).not.toHaveBeenCalled();
    expect(stockLevelManagerMock.updateStock).not.toHaveBeenCalled();
    expect(stockLevelManagerMock.releaseReservation).not.toHaveBeenCalled();
    expect(result.committedItemCount).toBe(0);
  });

  it('no descuenta el plato preparado pendiente de fire al cobrar la orden restaurante', async () => {
    const pendingOrder: any = buildOrder();
    pendingOrder.stores.industries = ['restaurant'];
    pendingOrder.order_items[0].products.product_type = 'prepared';
    txMock.orders.findFirst.mockResolvedValue(pendingOrder);
    txMock.orders.findUnique.mockResolvedValue(pendingOrder);

    const result = await service.commitOrderDelivery(1, OPTS, txMock);

    expect(txMock.order_items.updateMany).not.toHaveBeenCalled();
    expect(stockLevelManagerMock.updateStock).not.toHaveBeenCalled();
    expect(result.committedItemCount).toBe(0);
  });

  it('QUI-999: una línea de producción nunca descuenta ni reclama su stock propio', async () => {
    const productionOrder: any = buildOrder();
    productionOrder.stores.industries = ['restaurant'];
    productionOrder.order_items[0].products.product_type = 'prepared';
    productionOrder.order_items[0].skip_kds = true;
    productionOrder.order_items[0].fulfillment_destination = 'production';
    txMock.orders.findFirst.mockResolvedValue(productionOrder);
    txMock.orders.findUnique.mockResolvedValue(productionOrder);

    const result = await service.commitOrderDelivery(1, OPTS, txMock);

    expect(txMock.order_items.updateMany).not.toHaveBeenCalled();
    expect(stockLevelManagerMock.updateStock).not.toHaveBeenCalled();
    expect(result.committedItemCount).toBe(0);
  });

  it('QUI-995: una línea de producción con orden completada consume la reserva y descuenta una vez', async () => {
    const o: any = buildOrder();
    o.stores.industries = ['restaurant'];
    o.order_items[0].products.product_type = 'prepared';
    o.order_items[0].skip_kds = true;
    o.order_items[0].fulfillment_destination = 'production';
    txMock.orders.findFirst.mockResolvedValue(o);
    txMock.orders.findUnique.mockResolvedValue(o);
    txMock.order_items.updateMany.mockResolvedValue({ count: 1 });
    txMock.production_orders.findMany.mockResolvedValue([{ product_id: 100, product_variant_id: null, status: 'completed' }]);

    const result = await service.commitOrderDelivery(1, OPTS, txMock);

    expect(txMock.production_orders.findMany).toHaveBeenCalledWith({
      where: { order_id: 1, status: { not: 'cancelled' } },
      select: { id: true, product_id: true, product_variant_id: true, status: true },
    });
    expect(stockLevelManagerMock.releaseReservationQuantity).toHaveBeenCalledTimes(1);
    expect(stockLevelManagerMock.updateStock).toHaveBeenCalledTimes(1);
    expect(result.committedItemCount).toBe(1);
  });

  it('S22: el costo de una línea de producción entregada se devuelve por orden de producción', async () => {
    const o: any = buildOrder();
    o.stores.industries = ['restaurant'];
    o.order_items[0].products.product_type = 'prepared';
    o.order_items[0].skip_kds = true;
    o.order_items[0].fulfillment_destination = 'production';
    txMock.orders.findFirst.mockResolvedValue(o);
    txMock.orders.findUnique.mockResolvedValue(o);
    txMock.order_items.updateMany.mockResolvedValue({ count: 1 });
    txMock.production_orders.findMany.mockResolvedValue([
      { id: 77, product_id: 100, product_variant_id: null, status: 'completed' },
    ]);
    stockLevelManagerMock.updateStock.mockResolvedValue({ cost_snapshot: { total_cost: 3000 } });

    const result = await service.commitOrderDelivery(1, OPTS, txMock);

    expect(result.totalCost).toBe(3000);
    expect(result.productionCogs).toEqual([{ production_order_id: 77, total_cost: 3000 }]);
  });

  it('S22: una venta sin líneas de producción no devuelve costo de producción', async () => {
    txMock.order_items.updateMany.mockResolvedValue({ count: 1 });
    stockLevelManagerMock.updateStock.mockResolvedValue({ cost_snapshot: { total_cost: 5000 } });

    const result = await service.commitOrderDelivery(1, OPTS, txMock);

    expect(result.totalCost).toBe(5000);
    expect(result.productionCogs).toBeUndefined();
  });

  it('QUI-995 F4: la orden completada de OTRA variante no libera la línea de la variante vendida', async () => {
    const o: any = buildOrder();
    o.stores.industries = ['restaurant'];
    o.order_items[0].products.product_type = 'prepared';
    o.order_items[0].skip_kds = true;
    o.order_items[0].fulfillment_destination = 'production';
    o.order_items[0].product_variant_id = 6;
    txMock.orders.findFirst.mockResolvedValue(o);
    txMock.orders.findUnique.mockResolvedValue(o);
    txMock.production_orders.findMany.mockResolvedValue([
      { product_id: 100, product_variant_id: 5, status: 'completed' },
    ]);

    const result = await service.commitOrderDelivery(1, OPTS, txMock);

    expect(stockLevelManagerMock.updateStock).not.toHaveBeenCalled();
    expect(result.committedItemCount).toBe(0);
  });

  it('QUI-995 R3: una orden legada (variante NULL, completada) libera la línea de variante que servía', async () => {
    const o: any = buildOrder();
    o.stores.industries = ['restaurant'];
    o.order_items[0].products.product_type = 'prepared';
    o.order_items[0].skip_kds = true;
    o.order_items[0].fulfillment_destination = 'production';
    o.order_items[0].product_variant_id = 6;
    txMock.orders.findFirst.mockResolvedValue(o);
    txMock.orders.findUnique.mockResolvedValue(o);
    txMock.order_items.updateMany.mockResolvedValue({ count: 1 });
    txMock.production_orders.findMany.mockResolvedValue([
      { product_id: 100, product_variant_id: null, status: 'completed' },
    ]);

    const result = await service.commitOrderDelivery(1, OPTS, txMock);

    expect(stockLevelManagerMock.updateStock).toHaveBeenCalledTimes(1);
    expect(result.committedItemCount).toBe(1);
  });

  it('QUI-995 R3: una orden NO completada no libera la línea aunque exista', async () => {
    const o: any = buildOrder();
    o.stores.industries = ['restaurant'];
    o.order_items[0].products.product_type = 'prepared';
    o.order_items[0].skip_kds = true;
    o.order_items[0].fulfillment_destination = 'production';
    txMock.orders.findFirst.mockResolvedValue(o);
    txMock.orders.findUnique.mockResolvedValue(o);
    txMock.production_orders.findMany.mockResolvedValue([
      { product_id: 100, product_variant_id: null, status: 'in_progress' },
    ]);
    const result = await service.commitOrderDelivery(1, OPTS, txMock);
    expect(stockLevelManagerMock.updateStock).not.toHaveBeenCalled();
    expect(result.committedItemCount).toBe(0);
  });

  it('QUI-995: una línea de producción sin orden completada se omite y no se marca committed', async () => {
    const o: any = buildOrder();
    o.stores.industries = ['restaurant'];
    o.order_items[0].products.product_type = 'prepared';
    o.order_items[0].skip_kds = true;
    o.order_items[0].fulfillment_destination = 'production';
    txMock.orders.findFirst.mockResolvedValue(o);
    txMock.orders.findUnique.mockResolvedValue(o);
    txMock.production_orders.findMany.mockResolvedValue([]);

    const result = await service.commitOrderDelivery(1, OPTS, txMock);

    expect(txMock.order_items.updateMany).not.toHaveBeenCalled();
    expect(stockLevelManagerMock.updateStock).not.toHaveBeenCalled();
    expect(result.committedItemCount).toBe(0);
  });

  it('QUI-999: una línea "stock" de restaurante se descuenta como retail (sin regresión)', async () => {
    const stockOrder: any = buildOrder();
    stockOrder.stores.industries = ['restaurant'];
    stockOrder.order_items[0].products.product_type = 'prepared';
    stockOrder.order_items[0].skip_kds = true;
    stockOrder.order_items[0].fulfillment_destination = 'stock';
    txMock.orders.findFirst.mockResolvedValue(stockOrder);
    txMock.orders.findUnique.mockResolvedValue(stockOrder);
    txMock.order_items.updateMany.mockResolvedValue({ count: 1 });

    const result = await service.commitOrderDelivery(1, OPTS, txMock);

    expect(stockLevelManagerMock.updateStock).toHaveBeenCalledTimes(1);
    expect(result.committedItemCount).toBe(1);
  });

  it('QUI-999: una línea anterior (destino NULL, skip_kds) se descuenta igual que hoy', async () => {
    const legacyOrder: any = buildOrder();
    legacyOrder.stores.industries = ['restaurant'];
    legacyOrder.order_items[0].products.product_type = 'prepared';
    legacyOrder.order_items[0].skip_kds = true;
    legacyOrder.order_items[0].fulfillment_destination = null;
    txMock.orders.findFirst.mockResolvedValue(legacyOrder);
    txMock.orders.findUnique.mockResolvedValue(legacyOrder);
    txMock.order_items.updateMany.mockResolvedValue({ count: 1 });

    const result = await service.commitOrderDelivery(1, OPTS, txMock);

    expect(stockLevelManagerMock.updateStock).toHaveBeenCalledTimes(1);
    expect(result.committedItemCount).toBe(1);
  });

  it('no consume una orden cancelada aunque el callback llegue tarde', async () => {
    txMock.$queryRaw.mockResolvedValue([{ id: 1, state: 'cancelled' }]);
    await expect(service.commitOrderDelivery(1, OPTS, txMock)).rejects
      .toMatchObject({ errorCode: 'ORD_STOCK_COMMIT_STATE_001' });
    expect(txMock.order_items.updateMany).not.toHaveBeenCalled();
    expect(stockLevelManagerMock.updateStock).not.toHaveBeenCalled();
  });

  it('sin tx abre una transacción que incluye claim y stock', async () => {
    prismaMock.$transaction = jest.fn(async (callback) => callback(txMock));
    txMock.order_items.updateMany.mockResolvedValue({ count: 1 });
    await service.commitOrderDelivery(1, OPTS);
    expect(prismaMock.$transaction).toHaveBeenCalledTimes(1);
    expect(stockLevelManagerMock.updateStock).toHaveBeenCalledWith(expect.anything(), txMock);
  });

  it('notifica solo después de que la transacción propietaria hizo commit', async () => {
    let committed = false;
    const publish = jest.fn(() => expect(committed).toBe(true));
    prismaMock.$transaction = jest.fn(async (cb) => {
      const result = await cb(txMock); committed = true; return result;
    });
    txMock.order_items.updateMany.mockResolvedValue({count:1});
    stockLevelManagerMock.updateStock.mockImplementation(async (params) => {
      params.afterCommit.push(publish);
      return {cost_snapshot:{total_cost:0}};
    });
    await service.commitOrderDelivery(1, OPTS);
    expect(publish).toHaveBeenCalledTimes(1);
  });

  it('rollback descarta notificaciones que se prepararon antes del fallo', async () => {
    const publish = jest.fn();
    prismaMock.$transaction = jest.fn(async (cb) => cb(txMock));
    txMock.order_items.updateMany.mockResolvedValue({count:1});
    stockLevelManagerMock.updateStock.mockImplementation(async (params) => {
      params.afterCommit.push(publish);
      throw new Error('fallo de escritura');
    });
    await expect(service.commitOrderDelivery(1, OPTS)).rejects.toThrow('fallo de escritura');
    expect(publish).not.toHaveBeenCalled();
  });

});

/**
 * QUI-559 — el bloqueo por stock depende del TOTAL vendible de la tienda, nunca
 * de cómo ese total esté repartido entre ubicaciones.
 */
describe('OrderStockCommitService — descuento multi-ubicación', () => {
  let service: OrderStockCommitService;
  let txMock: any;
  let stockLevelManagerMock: any;
  let allocatorMock: any;

  /** 8 unidades en la ubicación 1 + 4 en la 2: el fixture del ticket. */
  const SPLIT_LEVELS = [
    { location_id: 1, quantity_available: 8 },
    { location_id: 2, quantity_available: 4 },
  ];

  const OPTS = {
    movementType: 'sale' as const,
    blockOnInsufficient: true,
    consumeSerials: false,
    reason: 'test',
  };

  const buildOrder = (quantity: number) => ({
    id: 1,
    store_id: 7,
    stores: { organization_id: 1, industries: [] },
    order_items: [
      {
        id: 10,
        product_id: 100,
        product_variant_id: null,
        quantity,
        stock_units_consumed: null,
        products: { id: 100, track_inventory: true, product_type: 'simple' },
        product_variants: null,
        inventory_committed: false,
        inventory_consumed_at_fire: false,
        skip_kds: false,
      },
    ],
  });

  /** Arma el servicio con un allocator real sobre `levels` en memoria. */
  const setup = (quantity: number, levels = SPLIT_LEVELS, reservations: any[] = []) => {
    txMock = {
      orders: { findUnique: jest.fn().mockResolvedValue(buildOrder(quantity)), findFirst: jest.fn().mockResolvedValue(buildOrder(quantity)) },
      $queryRaw: jest.fn().mockResolvedValue([{ id: 1, state: 'processing' }]),
      order_items: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
      stock_reservations: { findMany: jest.fn().mockResolvedValue(reservations) },
    };

    stockLevelManagerMock = {
      getDefaultLocationForProduct: jest.fn().mockResolvedValue(1),
      releaseReservation: jest.fn().mockResolvedValue(undefined),
      releaseReservationsByReference: jest.fn().mockResolvedValue(undefined),
      releaseReservationQuantity: jest.fn().mockResolvedValue(0),
      updateStock: jest
        .fn()
        .mockResolvedValue({ cost_snapshot: { total_cost: 0 } }),
    };

    const realAllocator = new SellableStockAllocator({} as any);
    allocatorMock = {
      allocate: realAllocator.allocate.bind(realAllocator),
      absorbShortfall: realAllocator.absorbShortfall.bind(realAllocator),
      getSellableLevels: jest.fn().mockResolvedValue(levels),
      allocateForLine: jest.fn(async (_s, _p, _v, qty, preferred = []) =>
        realAllocator.allocate(qty, levels, preferred),
      ),
    };

    service = new OrderStockCommitService(
      { withoutScope: jest.fn() } as unknown as StorePrismaService,
      stockLevelManagerMock as unknown as StockLevelManager,
      allocatorMock as unknown as SellableStockAllocator,
      { isSerialized: jest.fn().mockResolvedValue(false) } as any,
      {} as unknown as InventorySerialNumbersService,
    );
  };

  it('8+4 → venta de 10 descuenta en DOS ubicaciones (antes: INV_STOCK_002)', async () => {
    setup(10);

    const result = await service.commitOrderDelivery(1, OPTS, txMock);

    expect(stockLevelManagerMock.updateStock).toHaveBeenCalledTimes(2);
    expect(stockLevelManagerMock.updateStock).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ location_id: 1, quantity_change: -8 }),
      txMock,
    );
    expect(stockLevelManagerMock.updateStock).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ location_id: 2, quantity_change: -2 }),
      txMock,
    );
    expect(result.committedItemCount).toBe(1);
  });

  it('QUI-575: culminar una orden cuya reserva se liberó (sin reservas activas) descuenta el stock igual', async () => {
    // reservations = [] → la reserva de la orden fue liberada desde el producto.
    setup(3, [{ location_id: 1, quantity_available: 10 }], []);

    const result = await service.commitOrderDelivery(1, OPTS, txMock);

    expect(stockLevelManagerMock.updateStock).toHaveBeenCalledTimes(1);
    expect(stockLevelManagerMock.updateStock).toHaveBeenCalledWith(
      expect.objectContaining({ product_id: 100, location_id: 1, quantity_change: -3 }),
      txMock,
    );
    expect(result.committedItemCount).toBe(1);
  });

  it('8+4 → venta de 13 sigue bloqueando con INV_STOCK_002 y `available: 12`', async () => {
    setup(13);

    await expect(service.commitOrderDelivery(1, OPTS, txMock)).rejects.toMatchObject({
      errorCode: 'INV_STOCK_002',
    });
    expect(stockLevelManagerMock.updateStock).not.toHaveBeenCalled();
  });

  it('no bloqueante reporta producto y faltante al caller para conciliación', async () => {
    setup(13);
    const onShortfall = jest.fn();

    await service.commitOrderDelivery(1, {
      ...OPTS, blockOnInsufficient: false, onShortfall,
    }, txMock);

    expect(onShortfall).toHaveBeenCalledWith(expect.objectContaining({
      product_id: 100, product_name: 'producto 100',
      requested: 13, available: 12,
    }));
  });

  // docs/plans/no-overselling-stock-guard-plan.md step 9 — "Permitir
  // sobreventa". Paired ALWAYS with `blockOnInsufficient: false`: the caller
  // (order-flow `deliverOrderItem`) only sets this after resolving
  // `StockValidatorService.resolveInventoryPolicy(...).allowOversell === true`.
  it('sobreventa sin bodega con stock: la bodega por defecto se resuelve con la tx de la entrega', async () => {
    setup(3, []);

    await service.commitOrderDelivery(1, {
      ...OPTS, blockOnInsufficient: false,
    }, txMock);

    // Sin `tx` la consulta pide otra conexión del pool con la transacción
    // abierta: bajo carga el pool se agota y la entrega vence.
    expect(stockLevelManagerMock.getDefaultLocationForProduct).toHaveBeenCalledWith(
      100, undefined, txMock,
    );
    // El descuento sigue cayendo en esa bodega, igual que antes.
    expect(stockLevelManagerMock.updateStock).toHaveBeenCalledWith(
      expect.objectContaining({ location_id: 1, quantity_change: -3 }),
      txMock,
    );
  });

  it('allowNegativeOnShortfall=true: el updateStock del faltante recibe allow_negative=true', async () => {
    setup(13);

    await service.commitOrderDelivery(1, {
      ...OPTS, blockOnInsufficient: false, allowNegativeOnShortfall: true,
    }, txMock);

    // Location 2 sólo tenía 4 disponibles; absorbShortfall cubre el resto
    // (1 unidad) igual en esa ubicación — la escritura debe decir
    // allow_negative:true para que StockLevelManager NO recorte a 0.
    expect(stockLevelManagerMock.updateStock).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ location_id: 2, allow_negative: true }),
      txMock,
    );
  });

  it('allowNegativeOnShortfall ausente (default): el updateStock del faltante NO pide allow_negative', async () => {
    setup(13);

    await service.commitOrderDelivery(1, {
      ...OPTS, blockOnInsufficient: false,
    }, txMock);

    expect(stockLevelManagerMock.updateStock).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ location_id: 2, allow_negative: undefined }),
      txMock,
    );
  });

  it('línea que cabe en una ubicación mantiene UN solo updateStock (no regresión)', async () => {
    setup(5);

    await service.commitOrderDelivery(1, OPTS, txMock);

    expect(stockLevelManagerMock.updateStock).toHaveBeenCalledTimes(1);
    expect(stockLevelManagerMock.updateStock).toHaveBeenCalledWith(
      expect.objectContaining({ location_id: 1, quantity_change: -5 }),
      txMock,
    );
  });

  it('libera la reserva completa de la línea (bounded a su propia cantidad) repartida en dos ubicaciones, no solo la primera', async () => {
    setup(10, SPLIT_LEVELS, [
      { location_id: 1, quantity: 8 },
      { location_id: 2, quantity: 2 },
    ]);

    await service.commitOrderDelivery(1, OPTS, txMock);

    // Release/consume es UNA llamada acotada a la cantidad TOTAL de la línea
    // (10) — no una por ubicación — y StockLevelManager es quien reparte
    // internamente oldest-first entre las reservas.
    expect(stockLevelManagerMock.releaseReservationQuantity).toHaveBeenCalledWith(
      'order',
      1,
      100,
      null,
      10,
      'consumed',
      txMock,
      { decrementOnHand: false },
    );
    // La previsualización (para preferir ubicaciones en el allocator) sigue
    // viendo AMBAS ubicaciones de la reserva, no solo la primera.
    expect(allocatorMock.allocateForLine).toHaveBeenCalledWith(
      7,
      100,
      undefined,
      10,
      [1, 2],
      txMock,
      // Venta de una orden: hereda la restricción "Bodega de la caja" de la
      // orden (el allocator la resuelve; null ⇒ comportamiento previo).
      { orderId: 1 },
    );
  });
});

/**
 * No-overselling guard (docs/plans/no-overselling-stock-guard-plan.md).
 *
 * Dos reglas nuevas sobre `processLine`:
 *  - El release de reserva está acotado a la cantidad PROPIA de la línea, así
 *    que dos líneas de la orden que reservan el MISMO producto/variante no se
 *    pisan: comitear una nunca debe liberar la reserva de la otra.
 *  - Una línea con `cancelled_at` no nulo nunca deduce stock, sin importar si
 *    trackea inventario.
 */
describe('OrderStockCommitService — no-overselling guard (commitOrderLines / cancelled_at)', () => {
  let service: OrderStockCommitService;
  let txMock: any;
  let stockLevelManagerMock: any;
  let allocatorMock: any;
  let reservationsStore: Array<{
    id: number;
    location_id: number;
    quantity: number;
    status: string;
  }>;

  const OPTS = { blockOnInsufficient: true };

  /** Una orden con UNA sola línea (id 10) — la línea hermana (id 11, misma
   * identidad de producto) nunca se carga en este `findUnique` porque
   * `commitOrderLines([10])` la filtraría en la query real; su reserva
   * (id 1002 en `reservationsStore`) solo debe sobrevivir intacta. */
  const buildOrder = (cancelled = false) => ({
    id: 1,
    store_id: 7,
    delivery_type: null,
    stores: { organization_id: 1, industries: [] },
    order_items: [
      {
        id: 10,
        product_id: 100,
        product_variant_id: null,
        quantity: 1,
        stock_units_consumed: null,
        products: {
          id: 100,
          track_inventory: true,
          product_type: 'simple',
          name: 'Camiseta',
        },
        product_variants: null,
        inventory_committed: false,
        inventory_consumed_at_fire: false,
        skip_kds: false,
        cancelled_at: cancelled ? new Date() : null,
      },
    ],
  });

  beforeEach(() => {
    reservationsStore = [
      { id: 1001, location_id: 3, quantity: 1, status: 'active' }, // línea 10 (más antigua)
      { id: 1002, location_id: 3, quantity: 1, status: 'active' }, // línea 11 hermana — NO se toca
    ];

    txMock = {
      orders: {
        findUnique: jest.fn().mockResolvedValue(buildOrder()),
        findFirst: jest.fn().mockResolvedValue(buildOrder()),
      },
      $queryRaw: jest.fn().mockResolvedValue([{ id: 1, state: 'processing' }]),
      order_items: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
      stock_reservations: {
        findMany: jest.fn(async () =>
          reservationsStore.filter((r) => r.status === 'active'),
        ),
      },
    };

    stockLevelManagerMock = {
      getDefaultLocationForProduct: jest.fn().mockResolvedValue(3),
      releaseReservation: jest.fn().mockResolvedValue(undefined),
      releaseReservationsByReference: jest.fn().mockResolvedValue(undefined),
      // Fake fiel a la semántica real (oldest-first, acotado a `quantity`)
      // para poder aserir el estado de `reservationsStore` después.
      releaseReservationQuantity: jest.fn(
        async (
          _refType: string,
          _refId: number,
          _productId: number,
          _variantId: number | null,
          quantity: number,
          status: string,
        ) => {
          let remaining = quantity;
          let released = 0;
          for (const r of reservationsStore) {
            if (remaining <= 0) break;
            if (r.status !== 'active') continue;
            const take = Math.min(r.quantity, remaining);
            if (take <= 0) continue;
            if (take >= r.quantity) {
              r.status = status;
            } else {
              r.quantity -= take;
            }
            released += take;
            remaining -= take;
          }
          return released;
        },
      ),
      updateStock: jest
        .fn()
        .mockResolvedValue({ cost_snapshot: { total_cost: 0 } }),
    };

    const realAllocator = new SellableStockAllocator({} as any);
    allocatorMock = {
      getSellableLevels: jest
        .fn()
        .mockResolvedValue([{ location_id: 3, quantity_available: 10 }]),
      allocate: realAllocator.allocate.bind(realAllocator),
      absorbShortfall: realAllocator.absorbShortfall.bind(realAllocator),
      allocateForLine: jest.fn(async (_s, _p, _v, qty, preferred = []) =>
        realAllocator.allocate(
          qty,
          [{ location_id: 3, quantity_available: 10 }],
          preferred,
        ),
      ),
    };

    service = new OrderStockCommitService(
      { withoutScope: jest.fn(() => txMock) } as unknown as StorePrismaService,
      stockLevelManagerMock as unknown as StockLevelManager,
      allocatorMock as unknown as SellableStockAllocator,
      { isSerialized: jest.fn().mockResolvedValue(false) } as any,
      {} as unknown as InventorySerialNumbersService,
    );
  });

  it('commitOrderLines libera solo la cantidad propia de la línea; la reserva hermana sigue activa', async () => {
    await service.commitOrderLines(1, [10], { ...OPTS, tx: txMock });

    expect(stockLevelManagerMock.releaseReservationQuantity).toHaveBeenCalledWith(
      'order',
      1,
      100,
      null,
      1,
      'consumed',
      txMock,
      { decrementOnHand: false },
    );

    // Reserva de la línea propia (más antigua): liberada completa.
    expect(reservationsStore.find((r) => r.id === 1001)?.status).toBe(
      'consumed',
    );
    // Reserva de la línea HERMANA: intacta, con su propia cantidad.
    const sibling = reservationsStore.find((r) => r.id === 1002);
    expect(sibling?.status).toBe('active');
    expect(sibling?.quantity).toBe(1);
  });

  it('no descuenta ni marca committed una línea cancelada (order_items.cancelled_at)', async () => {
    txMock.orders.findUnique.mockResolvedValue(buildOrder(true));
    txMock.orders.findFirst.mockResolvedValue(buildOrder(true));

    const result = await service.commitOrderLines(1, [10], {
      ...OPTS,
      tx: txMock,
    });

    expect(txMock.order_items.updateMany).not.toHaveBeenCalled();
    expect(stockLevelManagerMock.updateStock).not.toHaveBeenCalled();
    expect(stockLevelManagerMock.releaseReservationQuantity).not.toHaveBeenCalled();
    expect(result.committedItemCount).toBe(0);

    // Ninguna reserva se tocó — ni la propia ni la hermana.
    expect(reservationsStore.every((r) => r.status === 'active')).toBe(true);
  });
});

/**
 * QUI-999 B1 — a restaurant sale with add-ons no longer needs a schedule, so a
 * `stock` line must consume its add-ons with its own commit (claimed once with
 * `order_items.addons_consumed_at`). `kds` lines consume them at the kitchen
 * fire, `production` lines at production completion and legacy (NULL) lines at
 * the scheduled start, so the commit must leave all of those alone.
 */
describe('OrderStockCommitService — add-ons of a stock line (QUI-999 B1)', () => {
  const OPTS = {
    movementType: 'sale' as const,
    blockOnInsufficient: true,
    consumeSerials: false,
    reason: 'test',
  };
  const ADDON_PRODUCT = 300;

  let service: OrderStockCommitService;
  let txMock: any;
  let stockLevelManagerMock: any;
  let row: any;

  const buildRow = (destination: string | null, over: Record<string, unknown> = {}) => ({
    id: 1,
    store_id: 7,
    stores: { organization_id: 1, industries: ['restaurant'] },
    order_items: [
      {
        id: 10,
        product_id: 100,
        product_variant_id: null,
        quantity: 2,
        stock_units_consumed: null,
        products: { id: 100, track_inventory: true, product_type: 'physical' },
        product_variants: null,
        inventory_committed: false,
        inventory_consumed_at_fire: false,
        addons_consumed_at: null,
        skip_kds: destination !== 'kds',
        fulfillment_destination: destination,
        order_item_options: [
          {
            scope: 'per_unit',
            component_type: 'ingredient',
            component_product_id: ADDON_PRODUCT,
            component_variant_id: null,
            quantity: 50,
          },
        ],
        ...over,
      },
    ],
  });

  const addonStockCalls = () =>
    stockLevelManagerMock.updateStock.mock.calls.filter(
      ([args]: any[]) => args.product_id === ADDON_PRODUCT,
    );

  const setup = (destination: string | null, over: Record<string, unknown> = {}, stockValidator?: any) => {
    row = buildRow(destination, over);
    txMock = {
      orders: {
        findUnique: jest.fn(async () => row),
        findFirst: jest.fn(async () => row),
      },
      $queryRaw: jest.fn().mockResolvedValue([{ id: 1, state: 'processing' }]),
      order_items: {
        // Stateful claims, like Postgres: each marker flips once.
        updateMany: jest.fn(async ({ where, data }: any) => {
          const item = row.order_items.find((i: any) => i.id === where.id);
          if (!item) return { count: 0 };
          if ('addons_consumed_at' in where) {
            if (item.addons_consumed_at !== null) return { count: 0 };
            item.addons_consumed_at = data.addons_consumed_at;
            return { count: 1 };
          }
          if (item.inventory_committed !== where.inventory_committed) return { count: 0 };
          item.inventory_committed = data.inventory_committed;
          return { count: 1 };
        }),
      },
      production_orders: { findMany: jest.fn().mockResolvedValue([]) },
      order_events: { findMany: jest.fn().mockResolvedValue([]) },
      dispatch_notes: { findMany: jest.fn().mockResolvedValue([]) },
      inventory_transactions: { findMany: jest.fn().mockResolvedValue([]) },
      order_return_decisions: { findMany: jest.fn().mockResolvedValue([]) },
      stock_reservations: { findMany: jest.fn().mockResolvedValue([]) },
      recipes: { findMany: jest.fn().mockResolvedValue([]) },
      products: { findFirst: jest.fn().mockResolvedValue({ is_batch_produced: false }) },
    };
    stockLevelManagerMock = {
      getDefaultLocationForProduct: jest.fn().mockResolvedValue(3),
      releaseReservation: jest.fn().mockResolvedValue(undefined),
      releaseReservationsByReference: jest.fn().mockResolvedValue(undefined),
      releaseReservationQuantity: jest.fn().mockResolvedValue(0),
      updateStock: jest.fn().mockResolvedValue({ cost_snapshot: { total_cost: 5 } }),
    };
    const realAllocator = new SellableStockAllocator({} as any);
    const allocatorMock: any = {
      getSellableLevels: jest.fn().mockResolvedValue([{ location_id: 3, quantity_available: 10 }]),
      allocate: realAllocator.allocate.bind(realAllocator),
      absorbShortfall: realAllocator.absorbShortfall.bind(realAllocator),
      allocateForLine: jest.fn(async (_s, _p, _v, qty, preferred = []) =>
        realAllocator.allocate(qty, [{ location_id: 3, quantity_available: 10 }], preferred),
      ),
    };
    service = new OrderStockCommitService(
      { withoutScope: jest.fn(() => txMock) } as unknown as StorePrismaService,
      stockLevelManagerMock as unknown as StockLevelManager,
      allocatorMock as unknown as SellableStockAllocator,
      { isSerialized: jest.fn().mockResolvedValue(false) } as any,
      {} as unknown as InventorySerialNumbersService,
      { explodeBom: jest.fn().mockResolvedValue([]) } as any,
      (stockValidator ?? {
        resolveInventoryPolicy: jest.fn().mockResolvedValue({ allowIngredientOveruse: true, allowOversell: true }),
      }) as any,
    );
  };

  /** Real validator over a catalog where the add-on product has `available` units sellable. */
  const strictValidator = (available: number, allowOversell = false) => {
    const real = new StockValidatorService(
      {} as any,
      {} as any,
      {
        getSellableLevelsByIdentity: jest.fn(async (_store: number, ids: number[]) =>
          new Map(ids.map((id) => [`${id}-null`, [{ location_id: 3, quantity_available: available }]])),
        ),
      } as any,
    );
    // QUI-1000 R4: ingredient overuse ON must not matter — the add-on follows the oversell policy.
    jest.spyOn(real, 'resolveInventoryPolicy').mockResolvedValue({ allowOversell, allowIngredientOveruse: true } as any);
    return real;
  };
  const withCatalog = () => {
    txMock.products.findMany = jest.fn().mockResolvedValue([
      { id: ADDON_PRODUCT, store_id: 7, track_inventory: true, product_type: 'physical', name: 'Salsa picante' },
    ]);
    txMock.product_variants = { findMany: jest.fn().mockResolvedValue([]) };
  };

  it('QUI-1000 R4: with oversell OFF, an add-on without stock blocks the commit with the product guard («Sin stock suficiente»)', async () => {
    setup('stock', {}, strictValidator(10));
    withCatalog();
    const failure = await service
      .commitOrderLines(1, [10], { ...OPTS, tx: txMock })
      .then(() => null, (error) => error);
    expect(failure).toMatchObject({ errorCode: 'INV_STOCK_INSUFFICIENT_LINES' });
    expect(failure.message).toContain('Sin stock suficiente: Salsa picante (pedido 100, disponible 10)');
    expect(failure.message).not.toContain('Insufficient stock available');
    expect(addonStockCalls()).toHaveLength(0);
  });

  it('QUI-1000 R4: with oversell ON, an add-on without stock is used anyway (negative stock)', async () => {
    setup('stock', {}, strictValidator(10, true));
    withCatalog();
    await service.commitOrderLines(1, [10], { ...OPTS, tx: txMock });
    const calls = addonStockCalls();
    expect(calls).toHaveLength(1);
    expect(calls[0][0]).toMatchObject({ quantity_change: -100, validate_availability: false, allow_negative: true });
  });

  it('QUI-1000 R4: an add-on whose component has a recipe consumes the component itself, never its recipe', async () => {
    setup('stock', {
      order_item_options: [
        { scope: 'per_unit', component_type: 'recipe', component_product_id: ADDON_PRODUCT, component_variant_id: null, quantity: 50 },
      ],
    });
    txMock.recipes.findMany.mockResolvedValue([{ id: 30, product_variant_id: null }]);
    await service.commitOrderLines(1, [10], { ...OPTS, tx: txMock });
    expect(addonStockCalls().map(([a]: any[]) => a.quantity_change)).toEqual([-100]);
    // Only the line itself and the add-on component move: no recipe ingredient.
    expect(
      stockLevelManagerMock.updateStock.mock.calls.every(([a]: any[]) => [100, ADDON_PRODUCT].includes(a.product_id)),
    ).toBe(true);
  });

  it('S3: with oversell OFF and enough add-on stock the line still consumes its add-ons as before', async () => {
    setup('stock', {}, strictValidator(500));
    withCatalog();
    await service.commitOrderLines(1, [10], { ...OPTS, tx: txMock });
    const calls = addonStockCalls();
    expect(calls).toHaveLength(1);
    expect(calls[0][0]).toMatchObject({ quantity_change: -100, validate_availability: true, allow_negative: false });
  });

  it('a stock line consumes its add-ons (per_unit x quantity) at commit, claimed once', async () => {
    setup('stock');
    await service.commitOrderLines(1, [10], { ...OPTS, tx: txMock });

    const calls = addonStockCalls();
    expect(calls).toHaveLength(1);
    expect(calls[0][0]).toMatchObject({
      product_id: ADDON_PRODUCT,
      quantity_change: -100,
      movement_type: 'consumption',
      location_id: 3,
    });
    expect(txMock.order_items.updateMany).toHaveBeenCalledWith({
      where: { id: 10, addons_consumed_at: null },
      data: { addons_consumed_at: expect.any(Date) },
    });
  });

  it('a second commit of the same line never consumes the add-ons twice', async () => {
    setup('stock');
    await service.commitOrderLines(1, [10], { ...OPTS, tx: txMock });
    await service.commitOrderDelivery(1, { ...OPTS, reason: 'Order completed' }, txMock);
    expect(addonStockCalls()).toHaveLength(1);
  });

  it('QUI-1458 — al cobrar suma una sola vez el costo de la adición ya entregada, aunque el producto no controle inventario', async () => {
    setup('stock', { products: { id: 100, track_inventory: false, product_type: 'physical' } });
    // Entrega de la línea: solo sale la adición y su costo queda en el historial.
    const delivery = await service.commitOrderLines(1, [10], { ...OPTS, tx: txMock });
    expect(delivery.totalCost).toBe(5);
    expect(row.order_items[0].inventory_committed).toBe(false);
    txMock.order_events.findMany.mockImplementation(async ({ where }: any) =>
      where.order_item_id.in.includes(10) ? [{ order_item_id: 10, payload: { stock_cost: delivery.totalCost } }] : [],
    );

    const charge = await service.commitOrderDelivery(1, OPTS, txMock);
    expect(charge.totalCost).toBe(5);
    expect(addonStockCalls()).toHaveLength(1);
  });

  it('losing the add-ons claim (already taken by another path) consumes nothing', async () => {
    setup('stock', { addons_consumed_at: null });
    txMock.order_items.updateMany.mockImplementation(async ({ where }: any) =>
      'addons_consumed_at' in where ? { count: 0 } : { count: 1 },
    );
    await service.commitOrderLines(1, [10], { ...OPTS, tx: txMock });
    expect(addonStockCalls()).toHaveLength(0);
  });

  it.each<[string | null, string]>([
    ['kds', 'fire consumes them'],
    ['production', 'production completion consumes them'],
    [null, 'scheduled start consumes them'],
  ])('destination %s leaves the add-ons alone (%s)', async (destination) => {
    setup(destination);
    await service.commitOrderLines(1, [10], { ...OPTS, tx: txMock });
    expect(addonStockCalls()).toHaveLength(0);
    expect(txMock.order_items.updateMany).not.toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ addons_consumed_at: null }) }),
    );
  });
});

describe('OrderStockCommitService — combos outside restaurants (QUI-432)', () => {
  const OPTS = {
    movementType: 'sale' as const,
    blockOnInsufficient: true,
    consumeSerials: false,
    reason: 'test',
  };
  const COMBO = 100;
  const BURGER = 201;
  const SODA = 202;

  let service: OrderStockCommitService;
  let txMock: any;
  let stockLevelManagerMock: any;
  let recipesMock: any;
  let levels: Record<number, number>;
  let row: any;

  const buildRow = (industries: string[], over: Record<string, unknown> = {}) => ({
    id: 1,
    store_id: 7,
    stores: { organization_id: 1, industries },
    order_items: [
      {
        id: 10,
        product_id: COMBO,
        product_variant_id: null,
        quantity: 2,
        stock_units_consumed: null,
        products: {
          id: COMBO,
          track_inventory: false,
          product_type: 'physical',
          name: 'Combo desayuno',
          is_combo: true,
        },
        product_variants: null,
        inventory_committed: false,
        inventory_consumed_at_fire: false,
        addons_consumed_at: null,
        skip_kds: true,
        fulfillment_destination: 'stock',
        order_item_options: [],
        ...over,
      },
    ],
  });

  const setup = (industries: string[] = ['retail'], over: Record<string, unknown> = {}) => {
    row = buildRow(industries, over);
    levels = { [COMBO]: 0, [BURGER]: 50, [SODA]: 50 };
    txMock = {
      orders: {
        findUnique: jest.fn(async () => row),
        findFirst: jest.fn(async () => row),
      },
      $queryRaw: jest.fn().mockResolvedValue([{ id: 1, state: 'processing' }]),
      order_items: {
        updateMany: jest.fn(async ({ where, data }: any) => {
          const item = row.order_items.find((i: any) => i.id === where.id);
          if (!item) return { count: 0 };
          if ('addons_consumed_at' in where) return { count: 0 };
          if (item.inventory_committed !== where.inventory_committed) return { count: 0 };
          item.inventory_committed = data.inventory_committed;
          return { count: 1 };
        }),
      },
      production_orders: { findMany: jest.fn().mockResolvedValue([]) },
      order_events: { findMany: jest.fn().mockResolvedValue([]) },
      dispatch_notes: { findMany: jest.fn().mockResolvedValue([]) },
      stock_reservations: { findMany: jest.fn().mockResolvedValue([]) },
      recipes: {
        findMany: jest.fn().mockResolvedValue([{ id: 40, product_variant_id: null }]),
      },
      products: {
        findFirst: jest.fn().mockResolvedValue({ is_batch_produced: false }),
        findMany: jest.fn().mockResolvedValue([
          { id: BURGER, name: 'Hamburguesa', track_inventory: true, product_type: 'physical' },
          { id: SODA, name: 'Gaseosa', track_inventory: true, product_type: 'physical' },
        ]),
      },
    };
    stockLevelManagerMock = {
      getDefaultLocationForProduct: jest.fn().mockResolvedValue(3),
      releaseReservationsByReference: jest.fn().mockResolvedValue(undefined),
      releaseReservationQuantity: jest.fn().mockResolvedValue(0),
      updateStock: jest.fn().mockResolvedValue({ cost_snapshot: { total_cost: 5 } }),
    };
    const realAllocator = new SellableStockAllocator({} as any);
    const allocatorMock: any = {
      allocate: realAllocator.allocate.bind(realAllocator),
      absorbShortfall: realAllocator.absorbShortfall.bind(realAllocator),
      allocateForLine: jest.fn(async (_s, productId, _v, qty, preferred = []) =>
        realAllocator.allocate(
          qty,
          [{ location_id: 3, quantity_available: levels[productId] ?? 0 }],
          preferred,
        ),
      ),
    };
    // One combo = 1 burger + 2 sodas; explodeBom receives the units sold.
    recipesMock = {
      explodeBom: jest.fn(async (recipeId: number, units: Record<number, number>) => [
        { component_product_id: BURGER, quantity: 1 * units[recipeId], batch_recipe_id: null },
        { component_product_id: SODA, quantity: 2 * units[recipeId], batch_recipe_id: null },
      ]),
    };
    service = new OrderStockCommitService(
      { withoutScope: jest.fn(() => txMock) } as unknown as StorePrismaService,
      stockLevelManagerMock as unknown as StockLevelManager,
      allocatorMock as unknown as SellableStockAllocator,
      { isSerialized: jest.fn().mockResolvedValue(false) } as any,
      {} as unknown as InventorySerialNumbersService,
      recipesMock,
      { resolveInventoryPolicy: jest.fn() } as any,
    );
  };

  const deductions = () =>
    stockLevelManagerMock.updateStock.mock.calls.map(([a]: any[]) => [a.product_id, a.quantity_change]);

  it('selling 2 combos in a retail store deducts each included product (qty x units), never the combo', async () => {
    setup();
    const result = await service.commitOrderDelivery(1, OPTS, txMock);

    expect(deductions()).toEqual([
      [BURGER, -2],
      [SODA, -4],
    ]);
    expect(stockLevelManagerMock.updateStock.mock.calls[0][0]).toMatchObject({
      movement_type: 'sale',
      order_item_id: 10,
      location_id: 3,
    });
    expect(result).toEqual({ totalCost: 10, committedItemCount: 1 });
    expect(row.order_items[0].inventory_committed).toBe(true);
  });

  it('an online combo whose components were reserved at checkout is delivered consuming those reservations (no stall)', async () => {
    setup();
    // Checkout reserved 2 burgers + 4 sodas under ('order', 1): the available
    // stock is 0 for both, but the reservation belongs to this very order.
    levels = { [COMBO]: 0, [BURGER]: 0, [SODA]: 0 };
    txMock.stock_reservations.findMany.mockImplementation(async ({ where }: any) =>
      where.product_id === BURGER
        ? [{ location_id: 3, quantity: 2 }]
        : where.product_id === SODA
          ? [{ location_id: 3, quantity: 4 }]
          : [],
    );
    stockLevelManagerMock.releaseReservationQuantity.mockImplementation(
      async (_t: string, _id: number, productId: number, _v: unknown, qty: number) => {
        // Consuming the reservation frees the units for this commit.
        if (productId === BURGER || productId === SODA) levels[productId] += qty;
        return qty;
      },
    );

    await expect(service.commitOrderDelivery(1, OPTS, txMock)).resolves.toMatchObject({
      committedItemCount: 1,
    });
    expect(stockLevelManagerMock.releaseReservationQuantity).toHaveBeenCalledWith(
      'order', 1, BURGER, null, 2, 'consumed', txMock, expect.anything(),
    );
    expect(stockLevelManagerMock.releaseReservationQuantity).toHaveBeenCalledWith(
      'order', 1, SODA, null, 4, 'consumed', txMock, expect.anything(),
    );
    expect(deductions()).toEqual([
      [BURGER, -2],
      [SODA, -4],
    ]);
  });

  describe('remisión (dispatch note)', () => {
    const leafItem = (id: number, name: string, quantity: number) => ({
      component_product_id: id, quantity, waste_percent: 0, waste_mode: 'percent', waste_absolute: 0,
      component_product: {
        id, name, track_inventory: true, product_type: 'physical', is_batch_produced: false,
      },
    });
    const setupDispatch = (industries: string[]) => {
      setup(industries);
      txMock.stores = {
        findUnique: jest.fn().mockResolvedValue({ industries }),
        findFirst: jest.fn().mockResolvedValue({ industries }),
      };
      txMock.products.findMany = jest.fn(async ({ where }: any) => {
        if (where.is_combo === true) return [{ id: COMBO }];
        if (where.id.in.includes(COMBO)) {
          return [{ id: COMBO, name: 'Combo desayuno', track_inventory: false, product_type: 'physical', is_combo: true }];
        }
        return [];
      });
      txMock.recipes.findMany = jest.fn(async ({ where }: any) =>
        where.product_id.in.includes(COMBO)
          ? [{
              product_id: COMBO, yield_quantity: 1, waste_percent: 0,
              items: [leafItem(BURGER, 'Hamburguesa', 1), leafItem(SODA, 'Gaseosa', 2)],
            }]
          : [],
      );
      txMock.product_variants = { findMany: jest.fn().mockResolvedValue([]) };
    };
    const note = {
      id: 77, store_id: 7, order_id: 1, sales_order_id: null, dispatch_location_id: 3,
      dispatch_note_items: [
        { product_id: COMBO, product_variant_id: null, dispatched_quantity: 2, location_id: null },
      ],
    };

    it('delivering a combo by remisión deducts its included products and claims the order line once', async () => {
      setupDispatch(['retail']);

      const result = await service.commitDispatchDelivery(note, OPTS, txMock);

      expect(deductions()).toEqual([
        [BURGER, -2],
        [SODA, -4],
      ]);
      expect(result).toEqual({ totalCost: 10, committedItemCount: 1 });
      expect(row.order_items[0].inventory_committed).toBe(true);

      stockLevelManagerMock.updateStock.mockClear();
      await service.commitDispatchDelivery(note, OPTS, txMock);
      expect(stockLevelManagerMock.updateStock).not.toHaveBeenCalled();
    });

    it('same product on two order lines: the remisión claims its own line, and each leaves once', async () => {
      setupDispatch(['restaurant']);
      const BEER = 900;
      const [base] = row.order_items;
      const beer = (id: number, quantity: number) => ({
        ...base, id, product_id: BEER, quantity, inventory_committed: false, inventory_consumed_at_fire: false,
      });
      row.order_items = [beer(10, 1), beer(11, 3)];
      txMock.products.findMany = jest.fn(async () => [
        { id: BEER, name: 'Cerveza', track_inventory: true, product_type: 'physical', is_combo: false },
      ]);
      levels[BEER] = 50;
      const send = (sales_order_item_id: number, dispatched_quantity: number) =>
        service.commitDispatchDelivery(
          {
            ...note,
            dispatch_note_items: [
              { product_id: BEER, product_variant_id: null, sales_order_item_id, dispatched_quantity, location_id: 3 },
            ],
          },
          OPTS,
          txMock,
        );

      await send(11, 3);
      expect(row.order_items.map((line: any) => line.inventory_committed)).toEqual([false, true]);
      await send(10, 1);
      await send(11, 3);
      expect(deductions()).toEqual([
        [BEER, -3],
        [BEER, -1],
      ]);
    });

    it('restaurants keep today’s remisión behavior (the combo line is not exploded)', async () => {
      setupDispatch(['restaurant']);

      await service.commitDispatchDelivery(note, OPTS, txMock);

      expect(txMock.recipes.findMany).not.toHaveBeenCalled();
      expect(deductions()).toEqual([]);
    });
  });

  it('a second commit of the same combo never deducts the components twice', async () => {
    setup();
    await service.commitOrderLines(1, [10], { ...OPTS, tx: txMock });
    const again = await service.commitOrderDelivery(1, { ...OPTS, reason: 'Order completed' }, txMock);
    expect(stockLevelManagerMock.updateStock).toHaveBeenCalledTimes(2);
    expect(again.committedItemCount).toBe(0);
  });

  it('a missing component blocks the sale naming that product when oversell is off', async () => {
    setup();
    levels[SODA] = 1;
    const failure = await service
      .commitOrderDelivery(1, OPTS, txMock)
      .then(() => null, (error) => error);
    expect(failure).toMatchObject({ errorCode: 'INV_STOCK_002' });
    expect(failure.message).toContain('Gaseosa');
  });

  it('an untracked component is not deducted', async () => {
    setup();
    txMock.products.findMany.mockResolvedValue([
      { id: BURGER, name: 'Hamburguesa', track_inventory: true, product_type: 'physical' },
      { id: SODA, name: 'Gaseosa', track_inventory: false, product_type: 'physical' },
    ]);
    await service.commitOrderDelivery(1, OPTS, txMock);
    expect(deductions()).toEqual([[BURGER, -2]]);
  });

  it('a combo without an active recipe keeps today behavior (its own stock)', async () => {
    setup(['retail'], {
      products: { id: COMBO, track_inventory: true, product_type: 'physical', name: 'Combo', is_combo: true },
    });
    levels[COMBO] = 10;
    txMock.recipes.findMany.mockResolvedValue([]);
    await service.commitOrderDelivery(1, OPTS, txMock);
    expect(deductions()).toEqual([[COMBO, -2]]);
    expect(recipesMock.explodeBom).not.toHaveBeenCalled();
  });

  it('an active recipe without components keeps today behavior instead of committing at cost 0', async () => {
    setup(['retail'], {
      products: { id: COMBO, track_inventory: true, product_type: 'physical', name: 'Combo', is_combo: true },
    });
    levels[COMBO] = 10;
    recipesMock.explodeBom.mockResolvedValue([]);
    await service.commitOrderDelivery(1, OPTS, txMock);
    expect(deductions()).toEqual([[COMBO, -2]]);
  });

  it('restaurants keep their kitchen flow: a prepared combo is not exploded here', async () => {
    setup(['restaurant'], {
      products: { id: COMBO, track_inventory: true, product_type: 'prepared', name: 'Combo', is_combo: true },
      skip_kds: false,
      fulfillment_destination: 'kds',
    });
    await service.commitOrderDelivery(1, OPTS, txMock);
    expect(stockLevelManagerMock.updateStock).not.toHaveBeenCalled();
    expect(recipesMock.explodeBom).not.toHaveBeenCalled();
  });
});

/**
 * Despacho parcial: la primera remisión de una línea marca `inventory_committed`,
 * pero solo saca sus unidades. Lo que falta sale con la siguiente remisión, o con
 * el cierre de la orden, y nunca dos veces.
 */
describe('línea repartida en varias remisiones', () => {
  const SODA = 500;
  const CHAIR = 501;

  const setup = (over: Record<string, unknown> = {}) => {
    const line = (id: number, product_id: number, quantity: number, extra = {}) => ({
      id, product_id, product_variant_id: null, quantity, stock_units_consumed: null,
      refunded_qty: 0, inventory_committed: false, inventory_consumed_at_fire: false,
      cancelled_at: null, delivered_at: null, skip_kds: false, fulfillment_destination: null,
      product_variants: null, order_item_options: [],
      products: {
        id: product_id, name: 'Producto', track_inventory: true, product_type: 'physical', is_combo: false,
      },
      ...extra,
    });
    const order = {
      id: 1, store_id: 7, state: 'processing', delivery_type: 'home_delivery',
      stores: { organization_id: 1, industries: ['retail'] },
      order_items: [line(10, SODA, 10, over), line(11, CHAIR, 1)],
    };
    const notes: any[] = [];
    const exits: any[] = [];
    const refund_items: any[] = [];
    const events: any[] = [];
    let clock = 0;
    const exitOf = (order_item_id: number, reason: string, product: number, units: number) => ({
      order_item_id, notes: reason, product, units, product_id: product, quantity_change: units,
      transaction_date: new Date(++clock),
    });
    const tx: any = {
      orders: { findUnique: jest.fn(async () => order), findFirst: jest.fn(async () => order) },
      $queryRaw: jest.fn().mockResolvedValue([{ id: 1, state: 'processing' }]),
      stores: { findUnique: jest.fn().mockResolvedValue({ industries: ['retail'] }) },
      products: { findMany: jest.fn(async () => order.order_items.map((item) => item.products)) },
      product_variants: { findMany: jest.fn().mockResolvedValue([]) },
      production_orders: { findMany: jest.fn().mockResolvedValue([]) },
      order_events: { findMany: jest.fn(async () => events) },
      stock_reservations: { findMany: jest.fn().mockResolvedValue([]) },
      order_items: {
        findMany: jest.fn(async ({ where }: any) =>
          order.order_items.filter((row) => where.id.in.includes(row.id)),
        ),
        updateMany: jest.fn(async ({ where, data }: any) => {
          const item = order.order_items.find((row) => row.id === where.id);
          if (!item || item.inventory_committed !== where.inventory_committed) return { count: 0 };
          Object.assign(item, data);
          return { count: 1 };
        }),
      },
      dispatch_notes: {
        findMany: jest.fn(async ({ where }: any) =>
          notes.filter((note) => !where.status?.in || where.status.in.includes(note.status)),
        ),
      },
      inventory_transactions: {
        findMany: jest.fn(async ({ where }: any) =>
          exits.filter((row) => where.quantity_change === undefined || row.units < 0),
        ),
      },
      refund_items: { findMany: jest.fn(async () => refund_items) },
    };
    const stock: any = {
      getDefaultLocationForProduct: jest.fn().mockResolvedValue(3),
      releaseReservationsByReference: jest.fn().mockResolvedValue(undefined),
      releaseReservationQuantity: jest.fn().mockResolvedValue(0),
      updateStock: jest.fn(async (p: any) => {
        exits.push(exitOf(p.order_item_id, p.reason, p.product_id, p.quantity_change));
        return { cost_snapshot: { total_cost: -p.quantity_change * 100 } };
      }),
    };
    const real = new SellableStockAllocator({} as any);
    const allocator: any = {
      absorbShortfall: real.absorbShortfall.bind(real),
      allocateForLine: jest.fn(async (_s, _p, _v, qty, preferred = []) =>
        real.allocate(qty, [{ location_id: 3, quantity_available: 100 }], preferred),
      ),
    };
    const service = new OrderStockCommitService(
      { withoutScope: jest.fn(() => tx) } as unknown as StorePrismaService,
      stock as StockLevelManager,
      allocator as SellableStockAllocator,
      { isSerialized: jest.fn().mockResolvedValue(false) } as any,
      {} as InventorySerialNumbersService,
    );
    const note = (id: number, order_item_id: number, units: number) => ({
      id, store_id: 7, order_id: 1, sales_order_id: null, dispatch_location_id: 3,
      status: 'delivered', direction: 'outbound', delivered_at: null as Date | null,
      created_at: new Date(++clock), voided_at: null as Date | null,
      dispatch_note_items: [
        {
          product_id: order.order_items.find((item) => item.id === order_item_id)!.product_id,
          product_variant_id: null, sales_order_item_id: order_item_id,
          dispatched_quantity: units, location_id: 3,
        },
      ],
    });
    const deliver = async (row: ReturnType<typeof note>) => {
      if (!notes.some((other) => other.id === row.id)) notes.push(row);
      row.delivered_at = new Date(++clock);
      return service.commitDispatchDelivery(
        row,
        { movementType: 'stock_out', blockOnInsufficient: false, consumeSerials: false, reason: `Despacho remisión #${row.id}` },
        tx,
      );
    };
    const finish = () =>
      service.commitOrderDelivery(
        1,
        { movementType: 'sale', blockOnInsufficient: true, consumeSerials: false, reason: 'Order completed' },
        tx,
      );
    const out = (product: number) =>
      exits.filter((exit) => exit.product === product).map((exit) => -exit.units);
    /** Anular, como `releaseCommittedOrderItems`: lo suyo vuelve y la marca se apaga si no queda nada afuera. */
    const voidNote = async (row: ReturnType<typeof note>) => {
      const line_id = row.dispatch_note_items[0].sales_order_item_id;
      const freed = await linesFreedByVoid(tx, {
        order_id: 1, line_ids: [line_id], voided_note_id: row.id,
      });
      row.status = 'voided';
      if (freed.includes(line_id)) {
        order.order_items.find((item) => item.id === line_id)!.inventory_committed = false;
      }
    };
    /** Reembolso parcial de la línea 10: lo devuelto deja de deberse. */
    const refund = (units: number, inventory_action = 'restock') => {
      refund_items.push({
        order_item_id: 10, quantity: units, inventory_action, created_at: new Date(++clock),
      });
      const item = order.order_items[0];
      item.refunded_qty = Number(item.refunded_qty ?? 0) + units;
    };
    /** Cancelar unidades entregadas: la línea baja y queda el evento. */
    const cancel = (units: number, units_never_out?: number) => {
      events.push({
        order_item_id: 10, created_at: new Date(++clock),
        payload: { partial: true, delivered: true, quantity_cancelled: units, units_never_out },
      });
      const item = order.order_items[0] as { quantity: number; delivered_at: Date | null };
      item.quantity -= units;
      item.delivered_at = new Date(clock);
    };
    return {
      tx, deliver, finish, voidNote, refund, cancel, note, notes, out, stock, exits, exitOf, order, refund_items,
    };
  };

  it('6 y luego 4: salen 10 con su costo, y repetir la entrega no descuenta más', async () => {
    const t = setup();
    expect((await t.deliver(t.note(1, 10, 6))).totalCost).toBe(600);
    const second = t.note(2, 10, 4);
    expect((await t.deliver(second)).totalCost).toBe(400);
    expect(t.out(SODA)).toEqual([6, 4]);

    expect((await t.deliver(second)).totalCost).toBe(0);
    expect(t.out(SODA)).toEqual([6, 4]);
  });

  it('la primera entrega suelta solo su apartado; el barrido espera a que salga todo', async () => {
    const t = setup();
    await t.deliver(t.note(1, 10, 6));
    expect(t.stock.releaseReservationQuantity).toHaveBeenCalledWith(
      'order', 1, SODA, null, 6, 'consumed', expect.anything(), { decrementOnHand: false },
    );
    expect(t.stock.releaseReservationsByReference).not.toHaveBeenCalled();

    await t.deliver(t.note(2, 10, 4));
    await t.deliver(t.note(3, 11, 1));
    expect(t.stock.releaseReservationsByReference).toHaveBeenCalledTimes(1);
  });

  it('vendida por empaque, las partes suman lo mismo que la línea', async () => {
    const t = setup({ quantity: 3, stock_units_consumed: 10 });
    await t.deliver(t.note(1, 10, 1));
    await t.deliver(t.note(2, 10, 1));
    await t.deliver(t.note(3, 10, 1));
    expect(t.out(SODA)).toEqual([3, 4, 3]);
  });

  it('si el resto se entrega al cerrar la orden, el cierre descuenta solo lo que falta', async () => {
    const t = setup();
    await t.deliver(t.note(1, 10, 6));
    await t.finish();
    expect(t.out(SODA)).toEqual([6, 4]);
    expect(t.out(CHAIR)).toEqual([1]);

    await t.finish();
    expect(t.out(SODA)).toEqual([6, 4]);
  });

  it('una remisión entregada que aún no descuenta: el cierre le deja lo suyo', async () => {
    const t = setup();
    await t.deliver(t.note(1, 10, 6));
    const late = t.note(2, 10, 4);
    t.notes.push(late);
    await t.finish();
    expect(t.out(SODA)).toEqual([6]);

    await t.deliver(late);
    expect(t.out(SODA)).toEqual([6, 4]);
  });

  it('con otra entrega pendiente y algo sin remitir, entre el cierre y ella salen 10', async () => {
    const t = setup();
    await t.deliver(t.note(1, 10, 6));
    const late = t.note(2, 10, 2);
    t.notes.push(late);
    await t.finish();
    await t.deliver(late);
    expect(t.out(SODA)).toEqual([6, 4]);
  });

  it('lo reembolsado antes de salir no se descuenta al cerrar', async () => {
    const t = setup({ refunded_qty: 4 });
    await t.deliver(t.note(1, 10, 6));
    await t.finish();
    expect(t.out(SODA)).toEqual([6]);
  });

  it('una línea que ya salió completa al cobrar no se descuenta con sus remisiones', async () => {
    const t = setup({ inventory_committed: true });
    t.exits.push(t.exitOf(10, 'POS Sale', SODA, -10));
    await t.deliver(t.note(1, 10, 6));
    await t.deliver(t.note(2, 10, 4));
    expect(t.out(SODA)).toEqual([10]);
  });

  it('anular la parcial tras cerrar la orden: el siguiente cierre saca solo lo que volvió', async () => {
    const t = setup();
    const first = t.note(1, 10, 4);
    await t.deliver(first);
    await t.finish();
    expect(t.out(SODA)).toEqual([4, 6]);

    await t.voidNote(first); // Vuelven 4: siguen afuera las 6 del cierre.
    await t.finish();
    expect(t.out(SODA)).toEqual([4, 6, 4]); // Neto: 10.
    await t.finish();
    expect(t.out(SODA)).toEqual([4, 6, 4]);
  });

  it('anular la parcial tras cerrar y remitir otra vez: sale solo lo que volvió', async () => {
    const t = setup();
    const first = t.note(1, 10, 4);
    await t.deliver(first);
    await t.finish();
    await t.voidNote(first);
    await t.deliver(t.note(2, 10, 4));
    expect(t.out(SODA)).toEqual([4, 6, 4]);
    await t.finish();
    expect(t.out(SODA)).toEqual([4, 6, 4]);
  });

  it('lo mismo con una línea vendida por empaque', async () => {
    const t = setup({ quantity: 3, stock_units_consumed: 30 });
    const first = t.note(1, 10, 1);
    await t.deliver(first);
    await t.finish();
    await t.voidNote(first);
    await t.finish();
    expect(t.out(SODA)).toEqual([10, 20, 10]);
  });

  it('anular una remisión que no movió nada no repone: la línea sigue afuera completa', async () => {
    const t = setup();
    const first = t.note(1, 10, 4);
    await t.deliver(first);
    await t.finish();
    const extra = t.note(2, 10, 6);
    await t.deliver(extra);
    await t.voidNote(extra);
    await t.finish();
    expect(t.out(SODA)).toEqual([4, 6]);

    await t.voidNote(first); // Vuelven 4: las 6 del cierre siguen afuera.
    await t.deliver(t.note(3, 10, 10));
    expect(t.out(SODA)).toEqual([4, 6, 4]); // Neto: 10.
  });

  it('cerrar, reembolsar 6 y anular la parcial: remitir las 4 que quedan las descuenta', async () => {
    const t = setup();
    const first = t.note(1, 10, 4);
    await t.deliver(first);
    await t.finish();
    t.refund(6);
    await t.voidNote(first);
    await t.deliver(t.note(2, 10, 4));
    expect(t.out(SODA)).toEqual([4, 6, 4]);
    await t.finish();
    expect(t.out(SODA)).toEqual([4, 6, 4]);
  });

  it('cerrar, anular la parcial y luego reembolsar 6: remitir las 4 que quedan las descuenta', async () => {
    const t = setup();
    const first = t.note(1, 10, 4);
    await t.deliver(first);
    await t.finish();
    await t.voidNote(first);
    expect(t.order.order_items[0].inventory_committed).toBe(true); // Por las 6 del cierre.
    t.refund(6);
    const second = t.note(2, 10, 4);
    await t.deliver(second);
    expect(t.out(SODA)).toEqual([4, 6, 4]);
    await t.deliver(second);
    await t.finish();
    expect(t.out(SODA)).toEqual([4, 6, 4]);
  });

  it('lo mismo, pero se finaliza sin otra remisión: el cierre descuenta solo las 4', async () => {
    const t = setup();
    const first = t.note(1, 10, 4);
    await t.deliver(first);
    await t.finish();
    await t.voidNote(first);
    t.refund(6);
    await t.finish();
    await t.finish();
    expect(t.out(SODA)).toEqual([4, 6, 4]);
  });

  it('anular una remisión que no movió nada deja la marca de lo que salió al cobrar', async () => {
    const t = setup({ inventory_committed: true });
    t.exits.push(t.exitOf(10, 'POS Sale', SODA, -10));
    const first = t.note(1, 10, 6);
    await t.deliver(first);
    await t.voidNote(first);
    expect(t.order.order_items[0].inventory_committed).toBe(true);
    await t.deliver(t.note(2, 10, 6));
    expect(t.out(SODA)).toEqual([10]);
  });

  it('una salida de una remisión antigua sin vínculo cuenta como completa', async () => {
    const t = setup({ inventory_committed: true });
    t.exits.push(t.exitOf(10, 'Despacho remisión #90', SODA, -10));
    await t.deliver(t.note(1, 10, 4));
    expect(t.out(SODA)).toEqual([10]);
  });

  it('un reembolso anterior al cierre no se resta de lo que sacó el cierre', async () => {
    const t = setup();
    const first = t.note(1, 10, 4);
    await t.deliver(first);
    t.refund(2);
    await t.finish();
    expect(t.out(SODA)).toEqual([4, 4]);
    await t.voidNote(first);
    await t.finish();
    expect(t.out(SODA)).toEqual([4, 4, 4]); // Neto: las 8 que conserva el cliente.
  });

  it('una remisión anulada sin entregar no repuso nada: no cambia lo que falta', async () => {
    const t = setup();
    const first = t.note(1, 10, 4);
    await t.deliver(first);
    await t.finish();
    t.notes.push({ ...t.note(9, 10, 6), status: 'voided' });
    await t.voidNote(first);
    await t.finish();
    expect(t.out(SODA)).toEqual([4, 6, 4]);
  });

  describe('remisión anulada y unidades reembolsadas: el cierre sin otra remisión', () => {
    const stockUnits = { quantity: 5, stock_units_consumed: null as number | null };

    it.each(['restock', 'no_return'])('reembolsar 1 (%s) que nunca salió y anular: salen 4', async (action) => {
      const t = setup(stockUnits);
      const first = t.note(1, 10, 2);
      await t.deliver(first);
      t.refund(1, action);
      await t.voidNote(first);
      expect(t.order.order_items[0].inventory_committed).toBe(false);
      await t.finish();
      expect(t.out(SODA)).toEqual([2, 4]);
      await t.finish();
      expect(t.out(SODA)).toEqual([2, 4]);
    });

    it('anular y luego reembolsar 1: salen 4', async () => {
      const t = setup(stockUnits);
      const first = t.note(1, 10, 2);
      await t.deliver(first);
      await t.voidNote(first);
      t.refund(1);
      await t.finish();
      expect(t.out(SODA)).toEqual([2, 4]);
    });

    it('vendida por empaque: sale el inventario de las 4', async () => {
      const t = setup({ quantity: 5, stock_units_consumed: 50 });
      const first = t.note(1, 10, 2);
      await t.deliver(first);
      t.refund(1);
      await t.voidNote(first);
      await t.finish();
      expect(t.out(SODA)).toEqual([20, 40]);
    });

    it('dañada sin salir: ya se dio de baja, salen 4', async () => {
      const t = setup(stockUnits);
      const first = t.note(1, 10, 2);
      await t.deliver(first);
      t.exits.push(t.exitOf(10, 'Refund write-off #1: rota', SODA, -1));
      t.refund(1, 'write_off');
      await t.voidNote(first);
      await t.finish();
      expect(t.out(SODA)).toEqual([2, 1, 4]);
    });

    it.each(['restock', 'write_off'])(
      'la reembolsada (%s) sí había salido: anular repone las 5 y el cierre saca 5',
      async (action) => {
        const t = setup(stockUnits);
        const first = t.note(1, 10, 5);
        await t.deliver(first);
        if (action === 'restock') t.exits.push(t.exitOf(10, 'Refund #1: no la quiso', SODA, 1));
        t.refund(1, action);
        await t.voidNote(first);
        await t.finish();
        expect(t.out(SODA).filter((units) => units > 0)).toEqual([5, 5]);
      },
    );

    it('las del cierre se reembolsaron con reingreso y luego se anuló: salen solo las 4', async () => {
      const t = setup();
      const first = t.note(1, 10, 4);
      await t.deliver(first);
      await t.finish();
      t.exits.push(t.exitOf(10, 'Refund #1: no las quiso', SODA, 6));
      t.refund(6);
      await t.voidNote(first);
      await t.finish();
      expect(t.out(SODA).filter((units) => units > 0)).toEqual([4, 6, 4]);
    });
  });

  it('cancelar 1 tras el cierre, anular la remisión y remitir 4: salen las 2 que faltan', async () => {
    const t = setup({ quantity: 5 });
    const first = t.note(1, 10, 2);
    await t.deliver(first);
    await t.finish();
    t.cancel(1);
    await t.voidNote(first);
    await t.deliver(t.note(2, 10, 4));
    // 5 salieron, volvieron 1 y 2: con 2 más el cliente queda con sus 4.
    expect(t.out(SODA)).toEqual([2, 3, 2]);
  });

  describe('devolver algo de la entregada y anular la que llevaba el resto', () => {
    /** Lo que se puede volver a remitir de la línea 10, como lo cuenta el despacho. */
    const left = async (t: ReturnType<typeof setup>) => {
      const live = t.notes.filter((row) => row.status !== 'voided');
      return (
        unitsWithoutNote(t.order.order_items, await withReturnedUnits(t.tx, 1, live), 'home_delivery')
          .find(({ line }) => line.id === 10)?.units ?? 0
      );
    };
    const arrange = async (units: number, how: string, over: Record<string, unknown> = {}) => {
      const t = setup();
      await t.deliver(t.note(1, 10, 6));
      Object.assign(t.order.order_items[0].products, over);
      const second = { ...t.note(2, 10, 4), status: 'confirmed' };
      t.notes.push(second);
      if (how === 'cancelar') {
        t.cancel(units);
      } else {
        if (how === 'restock') t.exits.push(t.exitOf(10, 'Refund #1: no las quiso', SODA, units));
        t.refund(units, how);
      }
      return { t, second };
    };

    it.each([
      [2, 'restock'], [2, 'write_off'], [2, 'cancelar'], [2, 'no_return'], [6, 'restock'],
    ])('vuelven %i (%s): se remiten las 4 que faltan y no queda nada', async (units, how) => {
      const { t, second } = await arrange(units, how);
      expect(await left(t)).toBe(0);
      await t.voidNote(second);
      expect(await left(t)).toBe(4);
      await t.deliver(t.note(3, 10, 4));
      expect(await left(t)).toBe(0);
      await t.finish();
      expect(t.out(SODA).filter((out) => out > 0)).toEqual([6, 4]);
    });

    it('un combo, sin movimiento que diga cuánto volvió, también', async () => {
      const { t, second } = await arrange(2, 'write_off', { is_combo: true });
      await t.voidNote(second);
      expect(await left(t)).toBe(4);
    });

    it('sin otra remisión, lo reembolsado sale de lo que sigue en la tienda', async () => {
      const t = setup();
      await t.deliver(t.note(1, 10, 6));
      t.refund(2, 'no_return');
      expect(await left(t)).toBe(2);
    });

    it('lo que volvió de una remisión ya anulada no resta de la que salió después', async () => {
      const t = setup();
      const first = t.note(1, 10, 6);
      await t.deliver(first);
      t.notes.push({ ...t.note(2, 10, 4), status: 'confirmed' });
      t.exits.push(t.exitOf(10, 'Refund #1: no las quiso', SODA, 2));
      t.refund(2);
      await t.voidNote(first);
      t.notes[1].status = 'delivered';
      await t.deliver(t.notes[1]);
      expect(await left(t)).toBe(4);
    });

    it('las que volvieron con la ruta, aunque se registren antes de cerrar la entrega', async () => {
      const t = setup();
      const first = t.note(1, 10, 10);
      t.notes.push(first);
      t.refund(2, 'restock');
      Object.assign(t.refund_items[0], { route_returned_quantity: 2 });
      await t.deliver(first);
      expect(await left(t)).toBe(0);
      const [row] = await withReturnedUnits(t.tx, 1, t.notes);
      expect(row.dispatch_note_items[0].returned_quantity).toBe(2);
    });

    it('sin nada devuelto no lee más que las devoluciones', async () => {
      const t = setup();
      await t.deliver(t.note(1, 10, 6));
      t.tx.dispatch_notes.findMany.mockClear();
      expect(await left(t)).toBe(4);
      expect(t.tx.dispatch_notes.findMany).not.toHaveBeenCalled();
    });
  });

  describe('unidades que nunca salieron, al reembolsar o cancelar', () => {
    const neverOut = async (t: ReturnType<typeof setup>, returning: number) =>
      (
        await unitsNeverOut(t.tx, {
          order_id: 1,
          lines: [{ id: 10, quantity: t.order.order_items[0].quantity, returning }],
        })
      ).get(10) ?? 0;

    it('de 10 salieron 6: primero se toman las 4 que siguen en la tienda', async () => {
      const t = setup();
      await t.deliver(t.note(1, 10, 6));
      expect(await neverOut(t, 3)).toBe(3);
      expect(await neverOut(t, 7)).toBe(4);
      t.refund(3);
      expect(await neverOut(t, 3)).toBe(1);
    });

    it('salió todo, con remisiones o al cerrar la orden: todo vuelve', async () => {
      const t = setup();
      await t.deliver(t.note(1, 10, 6));
      await t.finish();
      expect(await neverOut(t, 10)).toBe(0);
    });

    it('cerrada y con la remisión de 4 anulada: vuelven las 6 del cierre y las 4 no', async () => {
      const t = setup();
      const first = t.note(1, 10, 4);
      await t.deliver(first);
      await t.finish();
      await t.voidNote(first);
      expect(await neverOut(t, 6)).toBe(0);
      expect(await neverOut(t, 10)).toBe(4);
      t.refund(6);
      expect(await neverOut(t, 4)).toBe(4);
    });

    it('entregada la de 4 y la de 6 en camino: las 3 devueltas sí vuelven, y quedan afuera 7', async () => {
      const t = setup();
      await t.deliver(t.note(1, 10, 4));
      const second = t.note(2, 10, 6);
      for (const status of ['draft', 'confirmed']) {
        second.status = status;
        if (!t.notes.includes(second)) t.notes.push(second);
        expect(await neverOut(t, 3)).toBe(0);
      }
      t.exits.push(t.exitOf(10, 'Refund #1: no las quiso', SODA, 3));
      t.refund(3);
      // Afuera queda 1: lo demás sigue en la tienda, con la otra remisión.
      expect(await neverOut(t, 1)).toBe(0);
      expect(await neverOut(t, 3)).toBe(2);
      second.status = 'delivered';
      await t.deliver(second);
      expect(t.out(SODA)).toEqual([4, -3, 6]);
      expect(await neverOut(t, 7)).toBe(0);
    });

    describe('devueltas 3 de la entregada (4) y anulada la que iba en camino (6)', () => {
      const arrange = async (how: string) => {
        const t = setup();
        await t.deliver(t.note(1, 10, 4));
        const second = { ...t.note(2, 10, 6), status: 'confirmed' };
        t.notes.push(second);
        if (how === 'cancelar') {
          t.cancel(3);
        } else {
          if (how === 'restock') t.exits.push(t.exitOf(10, 'Refund #1: no las quiso', SODA, 3));
          t.refund(3, how);
        }
        await t.voidNote(second);
        return t;
      };

      it.each(['restock', 'write_off', 'cancelar'])(
        '%s: de las 7 que quedan, solo 1 está afuera',
        async (how) => {
          expect(await neverOut(await arrange(how), 7)).toBe(6);
        },
      );

      it.each(['restock', 'write_off', 'cancelar'])('%s: el cierre saca las 6', async (how) => {
        const t = await arrange(how);
        await t.finish();
        expect(t.out(SODA).filter((units) => units > 0)).toEqual([4, 6]);
        await t.finish();
        expect(t.out(SODA).filter((units) => units > 0)).toEqual([4, 6]);
      });
    });

    it('cancelar 3 con la remisión ya anulada: salen solo las 7 que quedan', async () => {
      const t = setup();
      const first = t.note(1, 10, 10);
      await t.deliver(first);
      await t.voidNote(first);
      t.cancel(3, 3);
      await t.deliver(t.note(2, 10, 7));
      await t.finish();
      expect(t.out(SODA)).toEqual([10, 7]);
    });

    it('cancelar 1 que ya había salido y anular: el cierre repone la que volvió dos veces', async () => {
      const t = setup();
      const first = t.note(1, 10, 7);
      await t.deliver(first);
      t.notes.push({ ...t.note(2, 10, 3), status: 'draft' });
      t.cancel(1); // +1
      await t.voidNote(first); // +7
      await t.finish();
      // Volvieron 8 de 7: con 10 más, el cliente queda con sus 9.
      expect(t.out(SODA)).toEqual([7, 10]);
    });

    it('empaque ×6: cancelar 5 de las 6 que salieron y anular: el cliente queda con sus 5', async () => {
      const t = setup({ stock_units_consumed: 60 });
      const first = t.note(1, 10, 6);
      await t.deliver(first); // −36
      t.notes.push({ ...t.note(2, 10, 4), status: 'draft' });
      t.cancel(5); // +30
      Object.assign(t.order.order_items[0], { stock_units_consumed: 30 });
      await t.voidNote(first); // +30: la línea ya es de 5.
      await t.finish();
      // −36 + 30 + 30 − 54 = −30
      expect(t.out(SODA)).toEqual([36, 54]);
    });

    it.each(['restock', 'write_off'])('combo remitido en parte y %s del resto: el cierre no saca más', async (how) => {
      const t = setup();
      await t.deliver(t.note(1, 10, 7));
      t.order.order_items[0].products.is_combo = true;
      t.refund(3, how);
      expect(await neverOut(t, 7)).toBe(0);
      const partial = await partiallyDispatchedLines(t.tx, { order_id: 1, line_ids: [10] });
      expect(partial.get(10)).toEqual({ out: 7, sent: 7 });
    });

    it('cancelar 3 que nunca salieron no resta de lo entregado', async () => {
      const t = setup();
      await t.deliver(t.note(1, 10, 4));
      t.cancel(3, 3);
      expect(await neverOut(t, 7)).toBe(3);
      await t.finish();
      expect(t.out(SODA)).toEqual([4, 3]);
    });

    it('la otra ya se entregó pero aún no descuenta: tampoco cuenta como sin salir', async () => {
      const t = setup();
      await t.deliver(t.note(1, 10, 4));
      t.notes.push(t.note(2, 10, 6));
      expect(await neverOut(t, 3)).toBe(0);
    });

    it('con 2 sin remitir y 4 en camino, primero se toman las 2', async () => {
      const t = setup();
      await t.deliver(t.note(1, 10, 4));
      t.notes.push({ ...t.note(2, 10, 4), status: 'confirmed' });
      expect(await neverOut(t, 3)).toBe(2);
      expect(await neverOut(t, 6)).toBe(2);
      expect(await neverOut(t, 8)).toBe(4);
    });

    it('una línea sin remisiones no se toca', async () => {
      const t = setup();
      await t.finish();
      expect(await neverOut(t, 10)).toBe(0);
    });
  });

  it('anular dos veces tras cerrar: la siguiente entrega descuenta la línea completa', async () => {
    const t = setup();
    const first = t.note(1, 10, 4);
    await t.deliver(first);
    await t.finish();
    await t.voidNote(first); // +4
    const second = t.note(2, 10, 10);
    await t.deliver(second);
    expect(t.out(SODA)).toEqual([4, 6, 4]);
    await t.voidNote(second); // +10: ya no queda nada afuera.
    await t.deliver(t.note(3, 10, 10));
    expect(t.out(SODA)).toEqual([4, 6, 4, 10]);
  });
});
