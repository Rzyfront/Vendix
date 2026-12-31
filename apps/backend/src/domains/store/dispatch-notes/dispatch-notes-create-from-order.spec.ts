import { DispatchNotesService } from './dispatch-notes.service';
import { RequestContextService } from '@common/context/request-context.service';
import { OrdersBulkService } from '../orders/orders-bulk.service';

/**
 * Hallazgo 1a (CP-post-QUI-832) — `createFromOrder` persistía el impuesto POR
 * UNIDAD (`order_item.tax_amount_item`, ADR-10) como si fuera el impuesto de
 * la línea, y el `total_price` solo sumaba esa unidad. Con qty 5, base 50.000
 * e IVA 19 % persistía 9.500 / 259.500 en vez de 47.500 / 297.500.
 *
 * Estas pruebas fijan el contrato nuevo: el impuesto de la línea COMPLETA se
 * lee con `resolveOrderLineTaxTotal` y se prorratea por lo despachado frente
 * a lo ordenado (`roundMoney2(lineTax × dispatched / orderQty)`). El
 * descuento sigue en 0 y el encabezado (`Σ tax_amount`) hereda la coherencia
 * automáticamente.
 */
describe('DispatchNotesService — createFromOrder prorratea el impuesto de línea (hallazgo 1a)', () => {
  let service: DispatchNotesService;
  let prismaMock: any;
  let txCreate: jest.Mock;
  let txMock: any;
  let dispatchFulfillmentMock: any;

  const STORE_ID = 100;
  const USER_ID = 1;
  const ORDER_ID = 590;
  const ORDER_ITEM_ID = 11;
  const PRODUCT_ID = 352;
  const LOCATION_ID = 50;

  const orderItem = (overrides: Record<string, unknown> = {}) => ({
    id: ORDER_ITEM_ID,
    product_id: PRODUCT_ID,
    product_variant_id: null,
    quantity: 5,
    unit_price: 50000,
    // Impuesto POR UNIDAD de precio (ADR-10): 50.000 × 19 % = 9.500.
    tax_amount_item: 9500,
    ...overrides,
  });

  const orderWith = (items: unknown[]) => ({
    id: ORDER_ID,
    state: 'processing',
    // Recogida en tienda: sin dirección de entrega obligatoria.
    delivery_type: 'pickup',
    shipping_address_snapshot: null,
    addresses_orders_shipping_address_idToaddresses: null,
    customer_id: 9,
    currency: 'COP',
    shipping_cost: 0,
    remaining_balance: 0,
    users: { first_name: 'Ana', last_name: 'Ríos', document_number: '123' },
    order_items: items,
  });

  /** Ejecuta `createFromOrder` con ítems explícitos y devuelve lo persistido. */
  const runCreate = async (items: unknown[], dispatched_quantity: number) => {
    prismaMock.orders.findFirst.mockResolvedValue(orderWith(items));
    const created = await service.createFromOrder(ORDER_ID, {
      items: [
        {
          order_item_id: ORDER_ITEM_ID,
          dispatched_quantity,
          location_id: LOCATION_ID,
        },
      ],
    } as any);
    const persisted = txCreate.mock.calls[0][0].data;
    return { created, persisted };
  };

  beforeEach(() => {
    jest
      .spyOn(RequestContextService, 'getContext')
      .mockReturnValue({ store_id: STORE_ID, user_id: USER_ID } as any);

    txCreate = jest.fn().mockImplementation(async ({ data }: any) => ({
      id: 7,
      dispatch_number: 'REM-1',
      store_id: data.store_id,
      order_id: data.order_id,
      sales_order_id: null,
    }));
    txMock = {
      $queryRaw: jest.fn().mockResolvedValue([{ state: 'processing' }]),
      refund_items: { findMany: jest.fn().mockResolvedValue([]) },
      dispatch_notes: {
        create: txCreate,
        findFirst: jest.fn().mockResolvedValue(null),
        // Dentro de la transacción se ven las mismas remisiones que afuera.
        findMany: jest.fn((args: any) => prismaMock.dispatch_notes.findMany(args)),
      },
    };
    prismaMock = {
      orders: { findFirst: jest.fn() },
      dispatch_notes: {
        findMany: jest.fn().mockResolvedValue([]),
        findFirst: jest.fn().mockResolvedValue({ id: 5 }),
      },
      stock_reservations: {
        findFirst: jest.fn().mockResolvedValue({ location_id: LOCATION_ID }),
      },
      $transaction: jest.fn().mockImplementation((cb: any) => cb(txMock)),
    };
    dispatchFulfillmentMock = { recomputeOrderFulfillment: jest.fn() };

    service = new DispatchNotesService(
      prismaMock,
      { generateNextNumber: jest.fn().mockResolvedValue('REM-1') } as any,
      {} as any, // routeNumberGenerator
      { emit: jest.fn() } as any,
      {} as any, // stockValidator (el gate se espía abajo)
      {} as any, // aiEngine
      {} as any, // receiptScanQueue
      dispatchFulfillmentMock, // dispatchFulfillment
      undefined as any, // purchaseOrdersService (optional)
    );
    jest
      .spyOn(service as any, 'validateDispatchItemsStock')
      .mockResolvedValue(undefined);
  });

  afterEach(() => jest.restoreAllMocks());

  describe('QUI-1460 — dos personas despachan la misma orden a la vez', () => {
    it('bloquea la orden y busca una remisión más nueva antes de crear la suya', async () => {
      await runCreate([orderItem()], 5);

      expect(txMock.$queryRaw.mock.calls[0][0].join('?')).toContain('FOR UPDATE');
      expect(txMock.dispatch_notes.findFirst.mock.calls[0][0].where).toEqual({
        order_id: ORDER_ID,
        id: { gt: 5 },
        status: { not: 'voided' },
      });
      expect(txMock.dispatch_notes.findFirst.mock.invocationCallOrder[0]).toBeGreaterThan(
        txMock.$queryRaw.mock.invocationCallOrder[0],
      );
      expect(txCreate).toHaveBeenCalledTimes(1);
    });

    it('si la otra persona ya creó la remisión, no crea una segunda', async () => {
      prismaMock.orders.findFirst.mockResolvedValue(orderWith([orderItem()]));
      txMock.dispatch_notes.findFirst.mockResolvedValue({ id: 6 });

      await expect(service.createFromOrder(ORDER_ID, { items: [] } as any)).rejects.toMatchObject({
        errorCode: 'DSP_ORDER_CONCURRENT_001',
      });
      expect(txCreate).not.toHaveBeenCalled();
    });

    it('si la orden ya salió de «En proceso», tampoco', async () => {
      prismaMock.orders.findFirst.mockResolvedValue(orderWith([orderItem()]));
      txMock.$queryRaw.mockResolvedValue([{ state: 'shipped' }]);

      await expect(service.createFromOrder(ORDER_ID, { items: [] } as any)).rejects.toMatchObject({
        errorCode: 'DSP_ORDER_CONCURRENT_001',
      });
      expect(txCreate).not.toHaveBeenCalled();
    });
  });

  describe('QUI-1460 — la ventana quedó abierta y otra persona ya despachó', () => {
    const sentNote = (dispatched_quantity: number) => ({
      dispatch_note_items: [{ sales_order_item_id: ORDER_ITEM_ID, dispatched_quantity }],
    });

    it('con la orden ya remitida completa, las cantidades viejas no crean otra remisión', async () => {
      prismaMock.dispatch_notes.findMany.mockResolvedValue([sentNote(5)]);

      await expect(runCreate([orderItem({ product_name: 'Silla' })], 5)).rejects.toMatchObject({
        errorCode: 'DSP_VALIDATE_005',
        message: expect.stringContaining('«Silla» ya está completo en otra remisión'),
      });
      expect(txCreate).not.toHaveBeenCalled();
      // Se cuenta lo remitido con la orden ya bloqueada.
      expect(txMock.dispatch_notes.findMany.mock.invocationCallOrder[0]).toBeGreaterThan(
        txMock.$queryRaw.mock.invocationCallOrder[0],
      );
    });

    it('con una remisión parcial, deja salir lo que falta y nada más', async () => {
      prismaMock.dispatch_notes.findMany.mockResolvedValue([sentNote(3)]);

      await expect(runCreate([orderItem()], 3)).rejects.toMatchObject({
        errorCode: 'DSP_VALIDATE_005',
      });
      expect(txCreate).not.toHaveBeenCalled();

      await runCreate([orderItem()], 2);
      expect(txCreate).toHaveBeenCalledTimes(1);
    });

    it('suma la misma línea repartida en dos bodegas', async () => {
      prismaMock.orders.findFirst.mockResolvedValue(orderWith([orderItem()]));
      await expect(
        service.createFromOrder(ORDER_ID, {
          items: [
            { order_item_id: ORDER_ITEM_ID, dispatched_quantity: 3, location_id: LOCATION_ID },
            { order_item_id: ORDER_ITEM_ID, dispatched_quantity: 3, location_id: 51 },
          ],
        } as any),
      ).rejects.toMatchObject({ errorCode: 'DSP_VALIDATE_005' });
      expect(txCreate).not.toHaveBeenCalled();
    });
  });

  describe('QUI-1412 — lo previsto en la edición masiva es lo que se crea', () => {
    const OTHER_PRODUCT = 354;
    const cancelledLine = (overrides: Record<string, unknown> = {}) =>
      orderItem({
        id: 12,
        product_id: OTHER_PRODUCT,
        product_name: 'Mesa',
        quantity: 3,
        unit_price: 20000,
        tax_amount_item: 0,
        cancelled_at: new Date('2026-12-20T15:00:00.000Z'),
        ...overrides,
      });

    /** `OTHER_PRODUCT` no tiene existencias, ni en la vista previa ni al crear. */
    const setup = (items: unknown[], notes: unknown[] = []) => {
      const order = { ...orderWith(items), order_number: 'O-590' };
      prismaMock.orders.findFirst.mockResolvedValue(order);
      prismaMock.orders.findMany = jest.fn().mockResolvedValue([order]);
      prismaMock.dispatch_notes.findMany.mockResolvedValue(notes);
      const findStockBlockers = jest
        .spyOn(service, 'findStockBlockers')
        .mockImplementation(async (orders) => {
          const short = orders.filter((row) =>
            row.lines.some((line) => line.product_id === OTHER_PRODUCT),
          );
          return new Map(short.map((row) => [row.id, 'No alcanza'] as const));
        });
      (service as any).validateDispatchItemsStock.mockImplementation(
        async (_store: number, _order: number, lines: any[]) => {
          if (lines.some((line) => line.product_id === OTHER_PRODUCT)) {
            throw new Error('No alcanza');
          }
        },
      );
      const bulk = new OrdersBulkService(
        prismaMock,
        {} as any,
        {} as any,
        service,
        {} as any,
        {} as any,
        {} as any,
      );
      const preview = async () =>
        (await bulk.previewAssignRoute({ ids: [ORDER_ID], route_id: 0 }))
          .items[0];
      const create = () =>
        service.createFromOrder(ORDER_ID, { items: [] } as any);
      return { preview, create, findStockBlockers };
    };

    it('una línea cancelada sin existencias no frena, no viaja y no suma', async () => {
      const t = setup([orderItem(), cancelledLine()]);

      const item = await t.preview();
      expect(item.status).toBe('ok');
      expect(item.message).toContain('5 unidades');
      expect(t.findStockBlockers.mock.calls[0][0][0].lines).toEqual([
        { product_id: PRODUCT_ID, product_variant_id: null, quantity: 5 },
      ]);

      await t.create();
      const persisted = txCreate.mock.calls[0][0].data;
      expect(
        persisted.dispatch_note_items.create.map((line: any) => [
          line.sales_order_item_id,
          line.dispatched_quantity,
        ]),
      ).toEqual([[ORDER_ITEM_ID, 5]]);
      expect(persisted.subtotal_amount).toBe(250000);
      expect(persisted.grand_total).toBe(297500);
    });

    it('la misma línea sin cancelar sí frena, en la vista previa y al crear', async () => {
      const t = setup([orderItem(), cancelledLine({ cancelled_at: null })]);
      expect((await t.preview()).status).toBe('error');
      await expect(t.create()).rejects.toThrow('No alcanza');
      expect(txCreate).not.toHaveBeenCalled();
    });

    it('con todas canceladas dice por qué y no crea una remisión vacía', async () => {
      const t = setup([cancelledLine(), cancelledLine({ id: 13 })]);
      expect(await t.preview()).toMatchObject({
        status: 'error',
        code: 'ORD_BULK_ALL_LINES_CANCELLED',
        message: expect.stringContaining('están cancelados'),
      });
      await expect(t.create()).rejects.toMatchObject({
        errorCode: 'DSP_ORDER_STATE_001',
        message: expect.stringContaining('están cancelados'),
      });
      expect(txCreate).not.toHaveBeenCalled();
    });

    it('con lo vivo ya remitido, la cancelada no cuenta como pendiente', async () => {
      const t = setup(
        [orderItem(), cancelledLine()],
        [
          {
            order_id: ORDER_ID,
            dispatch_note_items: [
              { sales_order_item_id: ORDER_ITEM_ID, dispatched_quantity: 5 },
            ],
          },
        ],
      );
      expect((await t.preview()).status).toBe('skipped');
      await expect(t.create()).rejects.toMatchObject({
        errorCode: 'DSP_ORDER_STATE_001',
      });
      expect(txCreate).not.toHaveBeenCalled();
    });

    it('con líneas explícitas no cambia: sale lo que se pidió', async () => {
      setup([orderItem(), cancelledLine({ product_id: 355 })]);
      await service.createFromOrder(ORDER_ID, {
        items: [
          { order_item_id: 12, dispatched_quantity: 1, location_id: LOCATION_ID },
        ],
      } as any);
      expect(
        txCreate.mock.calls[0][0].data.dispatch_note_items.create,
      ).toHaveLength(1);
    });
  });

  it('blocks whole-order remisión while a prepared line still waits for kitchen, even alongside a direct product', async () => {
    prismaMock.orders.findFirst.mockResolvedValue(orderWith([
      orderItem({ products: { product_type: 'prepared' }, kitchen_ticket_items: [{ status: 'pending' }] }),
      orderItem({ id: 12, product_id: 353, products: { product_type: 'physical' }, kitchen_ticket_items: [] }),
    ]));
    await expect(service.createFromOrder(ORDER_ID, { items: [] } as any)).rejects.toMatchObject({
      errorCode: 'ORDER_HAS_PENDING_KITCHEN_ITEMS',
    });
    expect(txCreate).not.toHaveBeenCalled();
  });

  it('rechaza remisionar una orden con envío por asignar (other sin método) con ORD_SHIP_REQUIRED_001', async () => {
    prismaMock.orders.findFirst.mockResolvedValue({
      ...orderWith([orderItem({ products: { product_type: 'physical' }, kitchen_ticket_items: [] })]),
      state: 'pending_payment',
      delivery_type: 'other',
      shipping_method_id: null,
    });
    await expect(service.createFromOrder(ORDER_ID, { items: [] } as any)).rejects.toMatchObject({
      errorCode: 'ORD_SHIP_REQUIRED_001',
    });
    expect(txCreate).not.toHaveBeenCalled();
  });

  it('still permits an explicit direct-product line while a different dish waits in KDS', async () => {
    prismaMock.orders.findFirst.mockResolvedValue(orderWith([
      orderItem({ id: 12, product_id: 353, products: { product_type: 'prepared' }, kitchen_ticket_items: [{ status: 'pending' }] }),
      orderItem({ products: { product_type: 'physical' }, kitchen_ticket_items: [] }),
    ]));
    await service.createFromOrder(ORDER_ID, {
      items: [{ order_item_id: ORDER_ITEM_ID, dispatched_quantity: 1, location_id: LOCATION_ID }],
    } as any);
    expect(txCreate).toHaveBeenCalledTimes(1);
  });

  it('does not recheck stock already committed on a delivered direct line or consumed at kitchen fire', async () => {
    prismaMock.orders.findFirst.mockResolvedValue(orderWith([
      orderItem({
        inventory_committed: true,
        products: { product_type: 'physical' },
        kitchen_ticket_items: [],
      }),
      orderItem({
        id: 12,
        product_id: 353,
        inventory_consumed_at_fire: true,
        products: { product_type: 'prepared' },
        kitchen_ticket_items: [{ status: 'delivered' }],
      }),
    ]));
    prismaMock.dispatch_notes = {
      findFirst: jest.fn().mockResolvedValue(null),
      findMany: jest.fn().mockResolvedValue([]),
    };
    prismaMock.withoutScope = () => prismaMock;

    await service.createFromOrder(ORDER_ID, { items: [] } as any);

    expect((service as any).validateDispatchItemsStock).toHaveBeenCalledWith(
      STORE_ID, ORDER_ID, [],
    );
    expect(txCreate).toHaveBeenCalledTimes(1);
    expect(txCreate.mock.calls[0][0].data.dispatch_note_items.create).toHaveLength(2);
  });

  it('remite otra vez la línea que salió en parte al cerrar la orden, y revisa su inventario', async () => {
    prismaMock.orders.findFirst.mockResolvedValue(orderWith([
      orderItem({ inventory_committed: true, products: { product_type: 'physical' } }),
    ]));
    const line_id = orderItem().id;
    const exit = (notes: string, units: number) => ({
      order_item_id: line_id, product_id: 1, quantity_change: -units, notes, transaction_date: new Date(1),
    });
    // Como el servicio real: `refund_items` solo existe sin alcance de tienda.
    prismaMock.withoutScope = () => ({
      dispatch_notes: {
        findMany: jest.fn().mockResolvedValue([{
          id: 1, status: 'voided', delivered_at: new Date(0),
          dispatch_note_items: [{ sales_order_item_id: line_id, dispatched_quantity: 2 }],
        }]),
      },
      inventory_transactions: {
        findMany: jest.fn().mockResolvedValue([exit('Despacho remisión #1', 2), exit('Order completed', 3)]),
      },
      refund_items: { findMany: jest.fn().mockResolvedValue([]) },
      order_items: {
        findMany: jest.fn().mockResolvedValue([{ id: line_id, quantity: 5, refunded_qty: 0 }]),
      },
    });

    await service.createFromOrder(ORDER_ID, { items: [] } as any);

    expect((service as any).validateDispatchItemsStock).toHaveBeenCalledWith(
      STORE_ID, ORDER_ID, [expect.objectContaining({ sales_order_item_id: line_id })],
    );
    expect(txCreate).toHaveBeenCalledTimes(1);
  });

  it('despacho completo qty 5 base 50.000 IVA 19 % persiste tax 47.500 y total 297.500', async () => {
    const { persisted } = await runCreate([orderItem()], 5);

    const [line] = persisted.dispatch_note_items.create;
    expect(line.tax_amount).toBe(47500);
    expect(line.total_price).toBe(297500);
    expect(line.discount_amount).toBe(0);
    // El encabezado hereda la coherencia: Σ tax_amount y grand_total.
    expect(persisted.tax_amount).toBe(47500);
    expect(persisted.grand_total).toBe(297500);
  });

  it('copia alias y dirección de entrega sin crear cliente para una venta con nombre de referencia', async () => {
    const address = {
      address_line1: 'Cra 7 # 1-3',
      city: 'Bogotá',
      latitude: 4.61,
      longitude: -74.08,
    };
    prismaMock.orders.findFirst.mockResolvedValue({
      ...orderWith([orderItem()]),
      delivery_type: 'home_delivery',
      customer_id: null,
      customer_alias: 'Portería Torre Norte',
      users: null,
      shipping_address_snapshot: address,
    });

    await service.createFromOrder(ORDER_ID, {
      items: [{ order_item_id: ORDER_ITEM_ID, dispatched_quantity: 5, location_id: LOCATION_ID }],
    } as any);

    const persisted = txCreate.mock.calls[0][0].data;
    expect(persisted.customer_id).toBeNull();
    expect(persisted.customer_name).toBe('Portería Torre Norte');
    expect(persisted.customer_address).toEqual(address);
    expect(persisted.customer_tax_id).toBeNull();
  });

  it('conserva el gate de dirección para una venta con alias sin destino', async () => {
    prismaMock.orders.findFirst.mockResolvedValue({
      ...orderWith([orderItem()]),
      delivery_type: 'home_delivery',
      customer_id: null,
      customer_alias: 'Portería Torre Norte',
      users: null,
    });

    await expect(service.createFromOrder(ORDER_ID, { items: [] } as any)).rejects.toThrow();
    expect(txCreate).not.toHaveBeenCalled();
  });

  it('re-snapshotear la dirección no modifica el nombre copiado', async () => {
    jest.spyOn(service, 'findOne').mockResolvedValue({ id: 7, customer_name: 'Portería Torre Norte' } as any);
    const update = jest.fn().mockResolvedValue({ id: 7, customer_name: 'Portería Torre Norte' });
    prismaMock.dispatch_notes = { update };

    await expect(service.updateCustomerAddressSnapshot(7, {
      address_line_1: 'Cra 7 # 1-3',
      city: 'Bogotá',
    } as any)).resolves.toMatchObject({ customer_name: 'Portería Torre Norte' });
    expect(update).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        customer_address: expect.objectContaining({ address_line1: 'Cra 7 # 1-3' }),
      }),
    }));
    expect(update.mock.calls[0][0].data).not.toHaveProperty('customer_name');
  });

  it('despacho parcial qty 10 → 4 persiste tax = lineTax × 0.4', async () => {
    // Impuesto de línea completa: 9.500 × 10 = 95.000; × 0.4 = 38.000.
    const { persisted } = await runCreate(
      [orderItem({ quantity: 10 })],
      4,
    );

    const [line] = persisted.dispatch_note_items.create;
    expect(line.tax_amount).toBe(38000);
    expect(line.total_price).toBe(200000 + 38000);
    expect(persisted.tax_amount).toBe(38000);
  });

  it('con cantidad ordenada 0 toma el impuesto de línea completo sin dividir por cero', async () => {
    // El snapshot por filas YA es el total de línea (47.500) aunque la
    // cantidad sea 0: la guarda debe persistirlo completo, no NaN/Infinity.
    const { persisted } = await runCreate(
      [
        orderItem({
          quantity: 0,
          order_item_taxes: [{ tax_amount: 47500 }],
        }),
      ],
      3,
    );

    const [line] = persisted.dispatch_note_items.create;
    expect(line.tax_amount).toBe(47500);
    expect(line.total_price).toBe(150000 + 47500);
  });

  /**
   * QUI-660 r4 — una remisión que se añade a una planilla EXISTENTE es la
   * segunda puerta de «agrega paradas»: el repartidor asignado recibe el mismo
   * aviso `dispatch_route.carrier_route_updated` (`stops_added`) que con
   * `DispatchRoutesService.addStops`, y solo después del commit.
   */
  it('QUI-1376: la última remisión de la línea toma los centavos del descuento', async () => {
    const line = {
      quantity: 3,
      unit_price: 100,
      total_price: 300,
      tax_amount_item: 0,
      order_item_taxes: [],
    };
    const order = {
      ...orderWith([orderItem(line)]),
      discount_amount: 2,
      subtotal_amount: 300,
      grand_total: 298,
    };
    const sent: any[] = [];
    let total = 0;
    for (let n = 0; n < 3; n++) {
      prismaMock.orders.findFirst.mockResolvedValue(order);
      prismaMock.dispatch_notes.findMany.mockResolvedValue([...sent]);
      txCreate.mockClear();
      await service.createFromOrder(ORDER_ID, {
        items: [
          { order_item_id: ORDER_ITEM_ID, dispatched_quantity: 1, location_id: LOCATION_ID },
        ],
      } as any);
      const persisted = txCreate.mock.calls[0][0].data;
      const [item] = persisted.dispatch_note_items.create;
      total += Math.round(Number(persisted.grand_total) * 100);
      sent.push({
        dispatch_note_items: [{ ...item, sales_order_item_id: ORDER_ITEM_ID }],
      });
    }
    expect(total).toBe(29800);
  });

  it('QUI-1376: el descuento de la orden viaja en la remisión, prorrateado a lo despachado', async () => {
    const discounted = {
      ...orderWith([
        orderItem({
          unit_price: 100,
          total_price: 500,
          tax_amount_item: 19,
          order_item_taxes: [{ tax_rate: 0.19, tax_amount: 95, is_inclusive: false }],
        }),
      ]),
      discount_amount: 95,
    };
    const total_of = async (dispatched_quantity: number) => {
      prismaMock.orders.findFirst.mockResolvedValue(discounted);
      txCreate.mockClear();
      await service.createFromOrder(ORDER_ID, {
        items: [
          { order_item_id: ORDER_ITEM_ID, dispatched_quantity, location_id: LOCATION_ID },
        ],
      } as any);
      return Number(txCreate.mock.calls[0][0].data.grand_total);
    };
    expect(await total_of(5)).toBe(500);
    expect(await total_of(2)).toBe(200);
  });

  /**
   * I17 — como encargado de despacho de una tienda que vende por peso o por
   * docena, quiero que la remisión valga lo mismo que la orden. La cantidad va
   * en gramos o piezas y el precio por kilo o docena.
   */
  describe('productos por peso, volumen, docena o par (I17)', () => {
    const cheese = { id: 21, product_id: 1, quantity: 500, unit_price: 20000, total_price: 10000, price_unit_quantity: 1000 };
    const eggs = { id: 22, product_id: 2, quantity: 24, unit_price: 6000, total_price: 12000, price_unit_quantity: 12 };
    const boxes = { id: 23, product_id: 3, quantity: 2, unit_price: 15000, total_price: 30000, stock_units_consumed: 12 };
    const rice = { id: 24, product_id: 4, quantity: 1, unit_price: 5000, total_price: 5000 };
    const shirt = {
      id: 25, product_id: 5, product_variant_id: 9, quantity: 1, unit_price: 5982.35, total_price: 5982.35,
      order_item_taxes: [{ tax_name: 'IVA', tax_rate: 0.19, tax_amount: 1136.65, is_inclusive: true }],
    };
    const cents = (value: unknown) => Math.round(Number(value) * 100);

    /** Remisiones seguidas de la misma orden: cada una ve las anteriores. */
    const dispatch = async (
      order: Record<string, unknown>,
      splits: Array<Array<[id: number, units: number]>>,
      before: any[] = [],
    ) => {
      const sent = [...before];
      const notes: any[] = [];
      for (const split of splits) {
        prismaMock.orders.findFirst.mockResolvedValue({ ...orderWith([]), ...order });
        prismaMock.dispatch_notes.findMany.mockResolvedValue([...sent]);
        txCreate.mockClear();
        await service.createFromOrder(ORDER_ID, {
          items: split.map(([order_item_id, dispatched_quantity]) => ({
            order_item_id, dispatched_quantity, location_id: LOCATION_ID,
          })),
        } as any);
        const data = txCreate.mock.calls[0][0].data;
        notes.push(data);
        sent.push({ dispatch_note_items: data.dispatch_note_items.create });
      }
      return notes;
    };

    it('orden de $64.119: la remisión con 20 huevos vale $62.119 y la de los otros 4, $2.000', async () => {
      const order = { order_items: [cheese, eggs, boxes, rice, shirt] };
      const [first, second] = await dispatch(order, [
        [[21, 500], [22, 20], [23, 2], [24, 1], [25, 1]],
        [[22, 4]],
      ]);
      expect(
        first.dispatch_note_items.create.map((l: any) => [l.dispatched_quantity, l.unit_price, l.total_price]),
      ).toEqual([
        [500, 20000, 10000],
        [20, 6000, 10000],
        [2, 15000, 30000],
        [1, 5000, 5000],
        [1, 5982.35, 7119],
      ]);
      expect(first).toMatchObject({ subtotal_amount: 60982.35, tax_amount: 1136.65, grand_total: 62119 });
      expect(second.grand_total).toBe(2000);
    });

    it('sin elegir cantidades despacha toda la línea por su valor en la orden', async () => {
      prismaMock.orders.findFirst.mockResolvedValue(orderWith([cheese, eggs]));
      await service.createFromOrder(ORDER_ID, { items: [] } as any);
      expect(txCreate.mock.calls[0][0].data.grand_total).toBe(22000);
    });

    // [caso, línea, impuesto de la línea, descuento de la orden, partes]
    it.each([
      ['docena con precio que no divide', { quantity: 12, unit_price: 5555.55, total_price: 5555.55, price_unit_quantity: 12 }, 0, 0, [5, 5, 2]],
      ['docena con IVA adicional', { quantity: 12, unit_price: 5555.55, total_price: 5555.55, price_unit_quantity: 12 }, 1055.55, 0, [1, 4, 7]],
      ['docena con IVA y cupón', { quantity: 12, unit_price: 5555.55, total_price: 5555.55, price_unit_quantity: 12 }, 1055.55, 1000, [5, 5, 2]],
      ['peso con IVA incluido y descuento', { quantity: 750, unit_price: 16806.72, total_price: 12605.04, price_unit_quantity: 1000 }, 2394.96, 333.33, [250, 251, 249]],
      ['volumen en mililitros', { quantity: 1000, unit_price: 9999.99, total_price: 9999.99, price_unit_quantity: 1000 }, 0, 0, [333, 333, 334]],
      ['par', { quantity: 7, unit_price: 3333.33, total_price: 11666.66, price_unit_quantity: 2 }, 0, 0.01, [3, 3, 1]],
    ])('%s: las remisiones parciales suman exactamente la orden', async (_name, line, tax, discount, parts) => {
      const order_items = [
        {
          id: 31, product_id: 1, ...line,
          order_item_taxes: tax ? [{ tax_name: 'IVA', tax_rate: 0.19, tax_amount: tax }] : [],
        },
      ];
      const notes = await dispatch(
        { order_items, discount_amount: discount },
        parts.map((units) => [[31, units]] as Array<[number, number]>),
      );
      const total = notes.reduce((sum, note) => sum + cents(note.grand_total), 0);
      expect(total).toBe(cents(line.total_price) + cents(tax) - cents(discount));
      for (const note of notes) {
        const [saved] = note.dispatch_note_items.create;
        expect(cents(saved.total_price)).toBe(cents(note.grand_total));
      }
    });

    it('producto pesado al vender: vale el peso, no una unidad', async () => {
      const weighed = { id: 41, product_id: 1, quantity: 1, unit_price: 22000, total_price: 29700, weight: 1.35, weight_unit: 'kg' };
      const [note] = await dispatch({ order_items: [weighed] }, [[[41, 1]]]);
      expect(note.grand_total).toBe(29700);
    });

    it('orden vieja sin la unidad guardada: usa la del producto, también en el impuesto por unidad', async () => {
      const old = {
        ...cheese, price_unit_quantity: null, tax_amount_item: 3800,
        products: { product_type: 'physical', price_unit_quantity: 1000 },
      };
      const [note] = await dispatch({ order_items: [old] }, [[[21, 250]]]);
      // 250 g = la mitad de $10.000 + $1.900 de IVA.
      expect(note).toMatchObject({ subtotal_amount: 5000, tax_amount: 950, grand_total: 5950 });
    });

    it('se vendió por unidad o por caja y hoy el producto tiene otra unidad: queda como siempre', async () => {
      const products = { product_type: 'physical', price_unit_quantity: 1000 };
      const [note] = await dispatch(
        {
          order_items: [
            { ...rice, quantity: 3, total_price: 15000, products },
            // Total guardado con el impuesto adentro (órdenes editadas de antes).
            { ...boxes, total_price: 35700, products },
          ],
        },
        [[[24, 3], [23, 1]]],
      );
      expect(note.dispatch_note_items.create.map((l: any) => l.total_price)).toEqual([15000, 15000]);
    });

    it('después de una remisión vieja inflada, la siguiente vale su parte y no compensa', async () => {
      const inflated = {
        dispatch_note_items: [
          { sales_order_item_id: 22, dispatched_quantity: 12, total_price: 72000, discount_amount: 0, tax_amount: 0 },
        ],
      };
      const [note] = await dispatch({ order_items: [eggs] }, [[[22, 12]]], [inflated]);
      expect(note.grand_total).toBe(6000);
    });

    it('línea cancelada en parte después de una remisión: la última toma lo que queda', async () => {
      const [first] = await dispatch({ order_items: [{ ...cheese, quantity: 750, total_price: 15000 }] }, [[[21, 250]]]);
      const [last] = await dispatch({ order_items: [cheese] }, [[[21, 250]]], [
        { dispatch_note_items: first.dispatch_note_items.create },
      ]);
      expect([first.grand_total, last.grand_total]).toEqual([5000, 5000]);
    });
  });

  describe('route_assignment existing — aviso al repartidor (QUI-660 r4)', () => {
    const ROUTE_ID = 44;
    const DRIVER_ID = 77;
    const EVENT = 'dispatch_route.carrier_route_updated';

    let routeRow: Record<string, unknown>;
    let txRoutesUpdate: jest.Mock;
    let emit: jest.Mock;

    const carrierNotices = () =>
      emit.mock.calls.filter(([name]: [string]) => name === EVENT);

    const createOnExistingRoute = () =>
      service.createFromOrder(ORDER_ID, {
        items: [
          { order_item_id: ORDER_ITEM_ID, dispatched_quantity: 5, location_id: LOCATION_ID },
        ],
        route_assignment: { mode: 'existing', route_id: ROUTE_ID },
      } as any);

    beforeEach(() => {
      routeRow = {
        id: ROUTE_ID,
        route_number: 'PL-0044',
        status: 'dispatched',
        is_carrier_route: false,
        driver_user_id: DRIVER_ID,
        is_primary_driver_external: false,
        stops: [],
      };
      txRoutesUpdate = jest.fn().mockImplementation(async () => {
        const { stops: _stops, ...row } = routeRow as any;
        return row;
      });
      const txMock = {
        $queryRaw: jest.fn().mockResolvedValue([{ state: 'processing' }]),
        dispatch_notes: {
          create: txCreate,
          // La búsqueda de una remisión simultánea (`id > última`) no halla nada.
          findFirst: jest.fn().mockImplementation(async ({ where }: any) =>
            where.id?.gt !== undefined
              ? null
              : {
                  id: 7,
                  order_id: ORDER_ID,
                  grand_total: 297500,
                  needs_collection: true,
                  invoice: null,
                  order: { remaining_balance: 297500 },
                },
          ),
          findMany: jest.fn().mockResolvedValue([]),
          count: jest.fn().mockResolvedValue(0),
        },
        dispatch_routes: {
          findFirst: jest.fn().mockImplementation(async () => routeRow),
          update: txRoutesUpdate,
        },
        dispatch_route_stops: {
          findFirst: jest.fn().mockResolvedValue(null),
          create: jest.fn().mockResolvedValue({ id: 1 }),
        },
        orders: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
      };
      prismaMock.$transaction = jest
        .fn()
        .mockImplementation((cb: any) => cb(txMock));
      prismaMock.orders.findFirst.mockResolvedValue(orderWith([orderItem()]));
      emit = (service as any).eventEmitter.emit;
    });

    it.each([
      ['dispatched', 1],
      ['in_transit', 1],
      ['draft', 0],
    ])('ruta %s: la orden que toma un repartidor se pone al día %i vez', async (status, times) => {
      Object.assign(routeRow, { status, is_carrier_route: true });
      const noteFlow = { shipOrderSentInFull: jest.fn() };
      Object.assign(service, { noteFlow });
      await service.createFromOrder(
        ORDER_ID,
        {
          target_status: 'confirmed',
          items: [{ order_item_id: ORDER_ITEM_ID, dispatched_quantity: 5, location_id: LOCATION_ID }],
          route_assignment: { mode: 'existing', route_id: ROUTE_ID },
        } as any,
        { awaiting_carrier: true },
      );
      expect(noteFlow.shipOrderSentInFull).toHaveBeenCalledTimes(times);
    });

    it('planilla asignada a un repartidor → un aviso stops_added con route_id, store_id y driver_user_id', async () => {
      await createOnExistingRoute();

      expect(txRoutesUpdate).toHaveBeenCalledTimes(1);
      expect(carrierNotices()).toEqual([
        [
          EVENT,
          {
            store_id: STORE_ID,
            route_id: ROUTE_ID,
            route_number: 'PL-0044',
            driver_user_id: DRIVER_ID,
            change: 'stops_added',
          },
        ],
      ]);
    });

    it('planilla sin conductor interno → no avisa', async () => {
      routeRow.driver_user_id = null;
      await createOnExistingRoute();
      expect(txRoutesUpdate).toHaveBeenCalledTimes(1);
      expect(carrierNotices()).toHaveLength(0);
    });

    it('ruta del pool (is_carrier_route) → no avisa', async () => {
      routeRow.is_carrier_route = true;
      await createOnExistingRoute();
      expect(txRoutesUpdate).toHaveBeenCalledTimes(1);
      expect(carrierNotices()).toHaveLength(0);
    });

    it('el actor es el propio conductor → no avisa', async () => {
      (RequestContextService.getContext as jest.Mock).mockReturnValue({
        store_id: STORE_ID,
        user_id: DRIVER_ID,
      } as any);
      await createOnExistingRoute();
      expect(txRoutesUpdate).toHaveBeenCalledTimes(1);
      expect(carrierNotices()).toHaveLength(0);
    });

    it('si la transacción falla (planilla no editable) → no avisa', async () => {
      routeRow.status = 'closed';
      await expect(createOnExistingRoute()).rejects.toMatchObject({
        errorCode: 'DSP_ROUTE_NOT_EDITABLE_001',
      });
      expect(txRoutesUpdate).not.toHaveBeenCalled();
      expect(carrierNotices()).toHaveLength(0);
    });
  });
});
