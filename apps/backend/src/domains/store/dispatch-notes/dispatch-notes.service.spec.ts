import { plainToInstance } from 'class-transformer';
import { validate, ValidationError } from 'class-validator';
import { DispatchNotesService } from './dispatch-notes.service';
import { RequestContextService } from '@common/context/request-context.service';
import { CreatePurchaseReceiptDispatchDto } from './dto/create-purchase-receipt-dispatch.dto';

/**
 * Bug de dinero — flete perdido en la remisión.
 *
 * Cuando se crea una `dispatch_note` a partir de una orden de cliente el flete
 * (`orders.shipping_cost`) debe persistirse en la remisión y sumarse a
 * `grand_total`. La ruta de despacho recauda `dispatch_notes.grand_total` para
 * el COD; sin el flete el repartidor recaudaba `orden - flete`.
 *
 * Estas pruebas fijan el contrato monetario:
 *   - `createFromOrder`: grand_total = subtotal - discount + tax + order.shipping_cost
 *     y persiste `shipping_cost`.
 *   - `update` (borrador con items): PRESERVA el flete ya persistido en la
 *     remisión (no lo recalcula ni lo bota).
 */
describe('DispatchNotesService — flete (shipping_cost) en la remisión', () => {
  let service: DispatchNotesService;
  let prismaMock: any;
  let dispatchNumberGeneratorMock: any;
  let dispatchFulfillmentMock: any;
  let eventEmitterMock: any;

  const STORE_ID = 100;
  const USER_ID = 1;

  beforeEach(() => {
    jest
      .spyOn(RequestContextService, 'getContext')
      .mockReturnValue({ store_id: STORE_ID, user_id: USER_ID } as any);

    prismaMock = {
      orders: { findFirst: jest.fn() },
      // `create` lo usa createPurchaseReceipt, que escribe la remisión FUERA de
      // $transaction (a diferencia de createFromOrder / update).
      dispatch_notes: {
        findMany: jest.fn(),
        findFirst: jest.fn(),
        create: jest.fn(),
      },
      // createPurchaseReceipt (order-first) valida la OC y sus líneas antes de crear.
      purchase_orders: { findFirst: jest.fn() },
      // QUI-557 — createFromOrder resuelve la bodega POR LÍNEA vía
      // `resolveItemDispatchLocation`, que consulta estos dos modelos. Se agregó
      // después de escribir este spec y nunca se mockearon: los dos casos de flete
      // estallaban con "Cannot read properties of undefined (reading 'findFirst')"
      // (invisible mientras el archivo no compilaba). `null` en ambos ⇒ cae a la
      // bodega por defecto de la orden, que es lo que esos casos ya asumían.
      stock_reservations: { findFirst: jest.fn().mockResolvedValue(null) },
      stock_levels: { findFirst: jest.fn().mockResolvedValue(null) },
      // $transaction ejecuta el callback con un `tx` que captura los datos.
      $transaction: jest.fn(),
    };

    dispatchNumberGeneratorMock = {
      generateNextNumber: jest.fn().mockResolvedValue('REM-1'),
    };
    dispatchFulfillmentMock = {
      recomputeOrderFulfillment: jest.fn().mockResolvedValue(undefined),
    };
    eventEmitterMock = { emit: jest.fn() };

    service = new DispatchNotesService(
      prismaMock,
      dispatchNumberGeneratorMock,
      {} as any, // routeNumberGenerator
      eventEmitterMock,
      {} as any, // stockValidator
      {} as any, // aiEngine
      // receiptScanQueue (BullMQ, @InjectQueue('receipt-scan')). Se agregó al
      // constructor en 6a037a09c y este spec no se actualizó: sin este argumento
      // `dispatchFulfillmentMock` caía en la cola y `undefined` en el parámetro
      // REQUERIDO `dispatchFulfillment`, así que el archivo no compilaba
      // (TS2345) y la suite entera fallaba con "Test suite failed to run".
      // Ningún caso de este spec toca la cola.
      {} as any,
      dispatchFulfillmentMock,
      undefined, // purchaseOrdersService (optional)
    );
  });

  afterEach(() => jest.restoreAllMocks());

  describe('matchReceiptItem — productos archivados', () => {
    it('la búsqueda por SKU (variante y producto) excluye archivados', async () => {
      prismaMock.product_variants = { findFirst: jest.fn().mockResolvedValue(null) };
      prismaMock.products = { findFirst: jest.fn().mockResolvedValue({ id: 7 }) };

      const item = await (service as any).matchReceiptItem(
        { description: 'Café', sku: 'ABC-1', quantity: 1 },
        [],
      );

      expect(prismaMock.product_variants.findFirst.mock.calls[0][0].where).toEqual({
        sku: { equals: 'ABC-1', mode: 'insensitive' },
        products: { state: { not: 'archived' } },
      });
      expect(prismaMock.products.findFirst.mock.calls[0][0].where).toEqual({
        sku: { equals: 'ABC-1', mode: 'insensitive' },
        state: { not: 'archived' },
      });
      expect(item.matched_product_id).toBe(7);
    });
  });

  describe('createReturn — data mapping unchanged after the builder extraction (QUI-1127)', () => {
    it('creates a DRAFT inbound customer_return with totals, restock location and per-line mapping', async () => {
      prismaMock.dispatch_notes.findFirst.mockResolvedValue({
        id: 900,
        dispatch_location_id: 3,
        dispatch_note_items: [{ location_id: 3 }],
        customer: { first_name: 'Ana', last_name: 'Pérez', document_number: '123' },
      });
      prismaMock.dispatch_notes.create.mockResolvedValue({ id: 1 });

      await service.createReturn({
        direction: 'inbound',
        subtype: 'customer_return',
        reason: 'defective',
        customer_id: 42,
        related_dispatch_id: 900,
        notes: 'n',
        items: [
          { product_id: 7, dispatched_quantity: 2, unit_price: 50, discount_amount: 10, tax_amount: 5 },
        ],
      } as any);

      const data = prismaMock.dispatch_notes.create.mock.calls[0][0].data;
      expect(data).toMatchObject({
        store_id: STORE_ID,
        dispatch_number: 'REM-1',
        status: 'draft',
        direction: 'inbound',
        subtype: 'customer_return',
        reason: 'defective',
        customer_id: 42,
        customer_tax_id: '123',
        related_dispatch_id: 900,
        to_location_id: 3,
        dispatch_location_id: 3,
        subtotal_amount: 100,
        discount_amount: 10,
        tax_amount: 5,
        grand_total: 95,
        currency: 'COP',
        notes: 'n',
        created_by_user_id: USER_ID,
      });
      expect(data.dispatch_note_items.create).toEqual([
        expect.objectContaining({
          product_id: 7,
          location_id: 3,
          dispatched_quantity: 2,
          unit_price: 50,
          discount_amount: 10,
          tax_amount: 5,
          total_price: 95,
        }),
      ]);
    });
  });

  it('I17 — la devolución a mano vale lo que valen esas unidades en la remisión original', async () => {
    const line = (product_id: number, over: object) => ({
      product_id, product_variant_id: null, discount_amount: 0, tax_amount: 0, location_id: 3, ...over,
    });
    const run = async (egg_total: number) => {
      prismaMock.dispatch_notes.findFirst.mockResolvedValue({
        id: 900,
        dispatch_location_id: 3,
        dispatch_note_items: [
          line(2, { dispatched_quantity: 20, unit_price: 6000, total_price: egg_total }),
          line(4, { dispatched_quantity: 3, unit_price: 5000, total_price: 15000 }),
        ],
        customer: null,
      });
      prismaMock.dispatch_notes.create.mockResolvedValue({ id: 1 });
      await service.createReturn({
        direction: 'inbound', subtype: 'customer_return', reason: 'defective', customer_id: 42, related_dispatch_id: 900,
        items: [
          { product_id: 2, dispatched_quantity: 10, unit_price: 6000 },
          { product_id: 4, dispatched_quantity: 1, unit_price: 5000 },
        ],
      } as any);
      const data = prismaMock.dispatch_notes.create.mock.calls.at(-1)[0].data;
      expect(data.dispatch_note_items.create[0]).not.toHaveProperty('line_base');
      return [data.dispatch_note_items.create.map((l: any) => l.total_price), data.grand_total];
    };
    expect(await run(10000)).toEqual([[5000, 5000], 10000]);
    // Remisión vieja inflada: la devolución queda como hoy.
    expect(await run(120000)).toEqual([[60000, 5000], 65000]);
  });

  describe('createFromOrder', () => {
    it('suma el flete de la orden al grand_total y persiste shipping_cost', async () => {
      const SHIPPING = 500;
      const order = {
        id: 7777,
        customer_id: 42,
        state: 'processing',
        delivery_type: 'home_delivery',
        currency: 'COP',
        shipping_cost: SHIPPING,
        remaining_balance: 2690,
        shipping_address_snapshot: { address_line1: 'Calle 1' },
        users: {
          id: 42,
          first_name: 'Ada',
          last_name: 'Lovelace',
          document_number: '123',
        },
        order_items: [
          {
            id: 10,
            product_id: 1,
            product_variant_id: null,
            quantity: 2,
            unit_price: 1000,
            tax_amount_item: 190,
          },
        ],
      };
      prismaMock.orders.findFirst.mockResolvedValue(order);

      // Stub de helpers internos: aislamos el contrato monetario.
      jest
        .spyOn(service as any, 'buildCustomerAddressSnapshot')
        .mockReturnValue({ address_line1: 'Calle 1' });
      jest.spyOn(service as any, 'snapshotHasAddress').mockReturnValue(true);
      jest
        .spyOn(service as any, 'resolveDefaultDispatchLocation')
        .mockResolvedValue(10);
      jest
        .spyOn(service as any, 'validateDispatchItemsStock')
        .mockResolvedValue(undefined);

      let capturedCreateData: any;
      const txMock = {
        $queryRaw: jest.fn().mockResolvedValue([{ state: order.state }]),
        dispatch_notes: {
          findFirst: jest.fn().mockResolvedValue(null),
          findMany: jest.fn().mockResolvedValue([]),
          create: jest.fn(async ({ data }: any) => {
            capturedCreateData = data;
            return { id: 900, ...data };
          }),
        },
      };
      prismaMock.$transaction.mockImplementation(async (cb: any) => cb(txMock));

      const result = await service.createFromOrder(order.id, {
        target_status: 'draft',
        items: [{ order_item_id: 10, dispatched_quantity: 2 }],
      } as any);

      // subtotal = 1000 * 2 = 2000 ; discount = 0 ; tax = 190 × 2 = 380
      // (impuesto TOTAL de línea, hallazgo 1a) ; flete = 500
      // grand_total = 2000 - 0 + 380 + 500 = 2880
      expect(capturedCreateData.subtotal_amount).toBe(2000);
      expect(capturedCreateData.tax_amount).toBe(380);
      expect(capturedCreateData.shipping_cost).toBe(SHIPPING);
      expect(capturedCreateData.grand_total).toBe(2880);

      // grand_total devuelto también incluye el flete.
      expect(result.grand_total).toBe(2880);
      expect(result.shipping_cost).toBe(SHIPPING);
    });

    it('con flete 0 no altera el grand_total (subtotal - discount + tax)', async () => {
      const order = {
        id: 7778,
        customer_id: 42,
        state: 'processing',
        delivery_type: 'home_delivery',
        currency: 'COP',
        shipping_cost: 0,
        remaining_balance: 0,
        shipping_address_snapshot: { address_line1: 'Calle 1' },
        users: { id: 42, first_name: 'Ada', last_name: 'L', document_number: '1' },
        order_items: [
          {
            id: 11,
            product_id: 1,
            product_variant_id: null,
            quantity: 1,
            unit_price: 1000,
            tax_amount_item: 0,
          },
        ],
      };
      prismaMock.orders.findFirst.mockResolvedValue(order);
      jest
        .spyOn(service as any, 'buildCustomerAddressSnapshot')
        .mockReturnValue({ address_line1: 'Calle 1' });
      jest.spyOn(service as any, 'snapshotHasAddress').mockReturnValue(true);
      jest
        .spyOn(service as any, 'resolveDefaultDispatchLocation')
        .mockResolvedValue(10);
      jest
        .spyOn(service as any, 'validateDispatchItemsStock')
        .mockResolvedValue(undefined);

      let capturedCreateData: any;
      const txMock = {
        $queryRaw: jest.fn().mockResolvedValue([{ state: order.state }]),
        dispatch_notes: {
          findFirst: jest.fn().mockResolvedValue(null),
          findMany: jest.fn().mockResolvedValue([]),
          create: jest.fn(async ({ data }: any) => {
            capturedCreateData = data;
            return { id: 901, ...data };
          }),
        },
      };
      prismaMock.$transaction.mockImplementation(async (cb: any) => cb(txMock));

      await service.createFromOrder(order.id, {
        target_status: 'draft',
        items: [{ order_item_id: 11, dispatched_quantity: 1 }],
      } as any);

      expect(capturedCreateData.shipping_cost).toBe(0);
      expect(capturedCreateData.grand_total).toBe(1000);
    });
  });

  describe('update', () => {
    it('preserva el flete ya persistido al recomponer un borrador con items', async () => {
      const PERSISTED_SHIPPING = 500;
      const persistedNote = {
        id: 900,
        status: 'draft',
        customer_id: 42,
        sales_order_id: null,
        dispatch_location_id: 10,
        emission_date: new Date('2026-07-20T00:00:00Z'),
        agreed_delivery_date: null,
        notes: null,
        internal_notes: null,
        currency: 'COP',
        shipping_cost: PERSISTED_SHIPPING,
      };
      // findOne() se resuelve con la remisión persistida (trae shipping_cost).
      jest.spyOn(service, 'findOne').mockResolvedValue(persistedNote as any);

      let capturedUpdateData: any;
      const txMock = {
        dispatch_note_items: { deleteMany: jest.fn().mockResolvedValue({}) },
        dispatch_notes: {
          update: jest.fn(async ({ data }: any) => {
            capturedUpdateData = data;
            return { id: 900, ...data };
          }),
        },
      };
      prismaMock.$transaction.mockImplementation(async (cb: any) => cb(txMock));

      await service.update(900, {
        items: [
          {
            product_id: 1,
            product_variant_id: null,
            location_id: 10,
            ordered_quantity: 1,
            dispatched_quantity: 1,
            unit_price: 2000,
            discount_amount: 0,
            tax_amount: 380,
          },
        ],
      } as any);

      // subtotal = 2000 ; discount = 0 ; tax = 380 ; flete preservado = 500
      // grand_total = 2000 - 0 + 380 + 500 = 2880
      expect(capturedUpdateData.subtotal_amount).toBe(2000);
      expect(capturedUpdateData.tax_amount).toBe(380);
      expect(capturedUpdateData.shipping_cost).toBe(PERSISTED_SHIPPING);
      expect(capturedUpdateData.grand_total).toBe(2880);
    });

    // QUI-1127 fase 2 — la reposición de una devolución va en $0.
    const replacementDraft = {
      id: 901,
      status: 'draft',
      reason: 'replacement_shipment',
      related_dispatch_id: 77,
      customer_id: 42,
      shipping_cost: 0,
    };
    const pricedLine = {
      product_id: 1,
      location_id: 10,
      ordered_quantity: 1,
      dispatched_quantity: 1,
      unit_price: 2000,
    };

    it('rechaza cobrar en el borrador de reposición de una devolución (400, sin escribir)', async () => {
      jest.spyOn(service, 'findOne').mockResolvedValue(replacementDraft as any);
      prismaMock.dispatch_notes.findFirst.mockResolvedValue({
        subtype: 'customer_return',
      });

      await expect(
        service.update(901, { items: [pricedLine] } as any),
      ).rejects.toMatchObject({
        response: { error_code: 'DISPATCH_NOTE_REPLACEMENT_NOT_ALLOWED' },
      });
      expect(prismaMock.$transaction).not.toHaveBeenCalled();
    });

    it('permite editar la reposición si sus líneas siguen en $0', async () => {
      jest.spyOn(service, 'findOne').mockResolvedValue(replacementDraft as any);
      prismaMock.dispatch_notes.findFirst.mockResolvedValue({ subtype: 'customer_return' });
      const txMock = {
        dispatch_note_items: { deleteMany: jest.fn().mockResolvedValue({}) },
        dispatch_notes: { update: jest.fn(async ({ data }: any) => data) },
      };
      prismaMock.$transaction.mockImplementation(async (cb: any) => cb(txMock));

      const out: any = await service.update(901, {
        items: [{ ...pricedLine, unit_price: 0, dispatched_quantity: 2 }],
      } as any);

      expect(out.grand_total).toBe(0);
    });

    it.each([
      ['reason', { reason: 'other' }],
      ['subtype', { subtype: 'sample' }],
      ['related_dispatch_id', { related_dispatch_id: 5 }],
      ['order_id', { order_id: 9 }],
    ])(
      'rechaza cambiar %s de la reposición de una devolución (P2-1: no se evade el $0 ni la unicidad)',
      async (_field, patch) => {
        jest.spyOn(service, 'findOne').mockResolvedValue(replacementDraft as any);
        prismaMock.dispatch_notes.findFirst.mockResolvedValue({ subtype: 'customer_return' });
        prismaMock.dispatch_notes.update = jest.fn();

        await expect(service.update(901, patch as any)).rejects.toMatchObject({
          response: { error_code: 'DISPATCH_NOTE_REPLACEMENT_NOT_ALLOWED' },
        });
        expect(prismaMock.dispatch_notes.update).not.toHaveBeenCalled();
        expect(prismaMock.$transaction).not.toHaveBeenCalled();
      },
    );

    describe('I17 — borrador de una orden por docena', () => {
      const eggs = {
        id: 22, quantity: 12, unit_price: 5555.55, total_price: 5555.55, weight: null,
        price_unit_quantity: 12, products: { price_unit_quantity: 12 },
      };
      const rice = { id: 24, quantity: 3, unit_price: 5000, total_price: 15000, weight: null, price_unit_quantity: null, products: null };
      const edit = async (items: object[], sent: object[] = []) => {
        jest.spyOn(service, 'findOne').mockResolvedValue({
          id: 902, status: 'draft', customer_id: 42, order_id: 5, shipping_cost: 2000,
          dispatch_note_items: [
            { product_id: 2, product_variant_id: null, sales_order_item_id: 22 },
            { product_id: 4, product_variant_id: null, sales_order_item_id: 24 },
          ],
        } as any);
        prismaMock.order_items = { findMany: jest.fn().mockResolvedValue([eggs, rice]) };
        prismaMock.dispatch_notes.findMany = jest.fn().mockResolvedValue(sent);
        const txMock = {
          dispatch_note_items: { deleteMany: jest.fn().mockResolvedValue({}) },
          dispatch_notes: { update: jest.fn(async ({ data }: any) => data) },
        };
        prismaMock.$transaction.mockImplementation(async (cb: any) => cb(txMock));
        const out: any = await service.update(902, { items } as any);
        return {
          lines: out.dispatch_note_items.create.map((l: any) => l.total_price),
          subtotal: out.subtotal_amount,
          total: out.grand_total,
        };
      };
      const egg_line = { product_id: 2, ordered_quantity: 12, dispatched_quantity: 5, unit_price: 5555.55 };

      it('cambiar la cantidad conserva el precio por docena; lo que va por unidad, igual', async () => {
        const out = await edit([
          egg_line,
          { product_id: 4, sales_order_item_id: 24, ordered_quantity: 3, dispatched_quantity: 2, unit_price: 5000 },
        ]);
        expect(out).toEqual({ lines: [2314.81, 10000], subtotal: 12314.81, total: 14314.81 });
      });

      it('la que completa la línea toma los centavos y no se cuenta a sí misma', async () => {
        const out = await edit([{ ...egg_line, dispatched_quantity: 7 }], [
          { dispatch_note_items: [{ sales_order_item_id: 22, dispatched_quantity: 5, total_price: 2314.81 }] },
        ]);
        expect(out.lines).toEqual([3240.74]);
        expect(prismaMock.dispatch_notes.findMany.mock.calls[0][0].where).toMatchObject({ id: { not: 902 } });
      });

      it('un precio nuevo sigue siendo por docena', async () => {
        expect((await edit([{ ...egg_line, dispatched_quantity: 6, unit_price: 6000 }])).lines).toEqual([3000]);
      });
    });

    it('una remisión de venta normal con precio se sigue editando igual', async () => {
      jest.spyOn(service, 'findOne').mockResolvedValue({
        ...replacementDraft,
        reason: 'sale',
        related_dispatch_id: null,
      } as any);
      const txMock = {
        dispatch_note_items: { deleteMany: jest.fn().mockResolvedValue({}) },
        dispatch_notes: { update: jest.fn(async ({ data }: any) => data) },
      };
      prismaMock.$transaction.mockImplementation(async (cb: any) => cb(txMock));

      const out: any = await service.update(901, { items: [pricedLine] } as any);

      expect(out.grand_total).toBe(2000);
    });
  });

  /**
   * Recepción de OC por remisión — BORDE DE PERSISTENCIA.
   *
   * `purchase_order_items.unit_cost` es `Decimal(12,4)` y guarda el neto sin
   * redondear (`gross / (1 + rate)`): una línea de 1000 con IVA 19% incluido vale
   * 840.3361. Las columnas destino de la remisión son `Decimal(12,2)`, así que el
   * redondeo pasa AQUÍ, en el servicio, no en el DTO de entrada.
   *
   * Las pruebas de flete de arriba usaban precios de 2 decimales (1000, 2000), así
   * que ni el desajuste de precisión ni la deriva de la cabecera podían aparecer.
   */
  describe('createPurchaseReceipt — precisión monetaria y línea de OC fijada', () => {
    const PO_ID = 4242;
    const SUPPLIER_ID = 55;
    /** 1000 con IVA 19% incluido ⇒ neto 840.3361 + IVA 159.6639. */
    const NET_4DEC = 840.3361;
    const TAX_4DEC = 159.6639;

    const poItem = (id: number, product_id: number) => ({
      id,
      product_id,
      product_variant_id: null,
    });

    const buildItem = (over: Record<string, any> = {}) => ({
      product_id: 1,
      product_variant_id: null,
      location_id: 10,
      ordered_quantity: 1,
      dispatched_quantity: 1,
      unit_price: NET_4DEC,
      discount_amount: 0,
      tax_amount: TAX_4DEC,
      purchase_order_item_id: 501,
      ...over,
    });

    const buildDto = (items: any[], over: Record<string, any> = {}) =>
      ({
        direction: 'inbound',
        subtype: 'purchase_receipt',
        reason: 'normal_purchase',
        supplier_id: SUPPLIER_ID,
        purchase_order_id: PO_ID,
        to_location_id: 10,
        currency: 'COP',
        items,
        ...over,
      }) as any;

    /** Captura el argumento REAL con el que se llamó a dispatch_notes.create. */
    const captureCreate = () => {
      let captured: any;
      prismaMock.dispatch_notes.create.mockImplementation(
        async ({ data }: any) => {
          captured = data;
          return { id: 900, ...data };
        },
      );
      return () => captured;
    };

    beforeEach(() => {
      prismaMock.purchase_orders.findFirst.mockResolvedValue({
        id: PO_ID,
        supplier_id: SUPPLIER_ID,
        location_id: 10,
        purchase_order_items: [poItem(501, 1), poItem(502, 1)],
      });
    });

    it('acepta un unit_price de 4 decimales y lo persiste REDONDEADO a 2 (columna Decimal(12,2))', async () => {
      const read = captureCreate();

      await service.createPurchaseReceipt(buildDto([buildItem()]));

      const [line] = read().dispatch_note_items.create;
      expect(line.unit_price).toBe(840.34);
      expect(line.tax_amount).toBe(159.66);
      expect(line.discount_amount).toBe(0);
      // total_price se deriva del unit_price YA redondeado (840.34 - 0 + 159.66),
      // no del crudo de 4 decimales: así el total de la línea coincide con lo que
      // realmente queda almacenado.
      expect(line.total_price).toBe(1000);
    });

    it('persiste purchase_order_item_id en la línea creada (y null cuando la remisión no lo fija)', async () => {
      const read = captureCreate();

      await service.createPurchaseReceipt(
        buildDto([
          buildItem({ purchase_order_item_id: 502 }),
          // Sin id fijado: la validación cae al emparejamiento por producto y la
          // columna queda null (camino legado del listener).
          buildItem({ purchase_order_item_id: undefined }),
        ]),
      );

      const lines = read().dispatch_note_items.create;
      // Es la ÚNICA forma de desambiguar dos líneas de OC del mismo producto en
      // la recepción: sin esta columna el listener colapsa ambas en la primera.
      expect(lines[0].purchase_order_item_id).toBe(502);
      expect(lines[1].purchase_order_item_id).toBeNull();
    });

    it('redondea los agregados de cabecera para que no se despeguen de la suma de las líneas redondeadas', async () => {
      const read = captureCreate();

      await service.createPurchaseReceipt(
        buildDto([
          buildItem({ purchase_order_item_id: 501 }),
          buildItem({ purchase_order_item_id: 502 }),
        ]),
      );

      const data = read();
      const lines: any[] = data.dispatch_note_items.create;

      // 840.34 × 2 = 1680.68 (NO 1680.6722) y 159.66 × 2 = 319.32 (NO 319.3278).
      expect(data.subtotal_amount).toBe(1680.68);
      expect(data.tax_amount).toBe(319.32);
      expect(data.discount_amount).toBe(0);
      expect(data.grand_total).toBe(2000);

      // Invariante duro: la cabecera ES la suma de sus propias líneas redondeadas.
      const sumSubtotal = lines.reduce(
        (s: number, l: any) => s + l.unit_price * l.dispatched_quantity,
        0,
      );
      const sumTotals = lines.reduce((s: number, l: any) => s + l.total_price, 0);
      expect(data.subtotal_amount).toBe(Math.round(sumSubtotal * 100) / 100);
      expect(data.grand_total).toBe(Math.round(sumTotals * 100) / 100);
    });
  });
});

/**
 * Contrato de VALIDACIÓN (borde de ENTRADA) de la remisión de compra.
 *
 * Se valida con el mismo par de opciones que el `ValidationPipe` global de
 * `main.ts` (`transform` + `whitelist` + `forbidNonWhitelisted` +
 * `enableImplicitConversion`), porque el bug vivía justo en esa combinación: el
 * transform corría ANTES de `@IsOptional()`, así que un `null` explícito se
 * volvía `NaN` — que no es null ni undefined — y `@IsNumber` lo rechazaba con un
 * 400 duro. Y el tope de 2 decimales rechazaba exactamente las líneas cuyo neto
 * no cae en 2 decimales (`840.3361`), produciendo un 400 intermitente por índice
 * de item.
 */
describe('CreatePurchaseReceiptDispatchDto — contrato de validación de entrada', () => {
  /** Aplana constraints de errores anidados (items.N.campo). */
  const flatten = (errors: ValidationError[]): string[] =>
    errors.flatMap((e) => [
      ...Object.values(e.constraints ?? {}),
      ...flatten(e.children ?? []),
    ]);

  const buildAndValidate = async (payload: any) => {
    const dto = plainToInstance(CreatePurchaseReceiptDispatchDto, payload, {
      enableImplicitConversion: true,
    });
    const messages = flatten(
      await validate(dto, { whitelist: true, forbidNonWhitelisted: true }),
    );
    return { dto, messages };
  };

  const baseItem = (over: Record<string, unknown> = {}) => ({
    product_id: 1,
    ordered_quantity: 1,
    dispatched_quantity: 1,
    purchase_order_item_id: 501,
    ...over,
  });

  const basePayload = (items: any[]) => ({
    direction: 'inbound',
    subtype: 'purchase_receipt',
    reason: 'normal_purchase',
    supplier_id: 55,
    purchase_order_id: 4242,
    items,
  });

  it('acepta los campos monetarios con 4 decimales (el neto de una OC con IVA incluido)', async () => {
    const { messages } = await buildAndValidate(
      basePayload([
        baseItem({
          unit_price: 840.3361,
          discount_amount: 0,
          tax_amount: 159.6639,
          new_base_price: 1234.5678,
          new_profit_margin: 33.3333,
        }),
      ]),
    );

    expect(messages).toEqual([]);
  });

  it('un null explícito en un campo monetario opcional NO produce error de validación', async () => {
    const { dto, messages } = await buildAndValidate(
      basePayload([
        baseItem({
          unit_price: null,
          discount_amount: null,
          tax_amount: null,
          new_base_price: null,
          new_profit_margin: null,
        }),
      ]),
    );

    expect(messages).toEqual([]);
    // El transform devuelve `undefined` (jamás NaN) para que @IsOptional salte
    // el campo; el servicio decide después qué significa "ausente".
    expect(dto.items[0].unit_price).toBeUndefined();
    expect(dto.items[0].new_base_price).toBeUndefined();
  });

  it('rechaza una remisión de compra sin líneas', async () => {
    const { messages } = await buildAndValidate(basePayload([]));

    // Con items vacío la remisión llegaba a la delegación, resolvía cero líneas
    // y devolvía éxito con la orden de compra intacta.
    expect(messages).toContain('items should not be empty');
  });

  it('GUARDA DE BORDE: el tope subió a 4 decimales, no a "sin tope" — 5 decimales siguen rechazados', async () => {
    const { messages } = await buildAndValidate(
      basePayload([baseItem({ unit_price: 840.33612 })]),
    );

    expect(messages.length).toBeGreaterThan(0);
  });

  it('GUARDA DE BORDE: un valor no numérico sigue rechazado (el transform no debilitó la validación)', async () => {
    const { messages } = await buildAndValidate(
      basePayload([baseItem({ unit_price: 'no-es-un-numero' })]),
    );

    expect(messages.length).toBeGreaterThan(0);
  });
});
