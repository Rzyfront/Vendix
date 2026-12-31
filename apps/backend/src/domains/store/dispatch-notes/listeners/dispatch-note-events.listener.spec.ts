import { Logger } from '@nestjs/common';
import { DispatchNoteEventsListener } from './dispatch-note-events.listener';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { StockLevelManager } from '../../inventory/shared/services/stock-level-manager.service';
import { OrderStockCommitService } from '../../inventory/shared/services/order-stock-commit.service';
import { VendixHttpException } from 'src/common/errors';
// Solo TIPO: `import type` garantiza que el grafo de módulos real de
// PurchaseOrdersService (pesado) nunca se cargue en este spec.
import type { PurchaseOrdersService } from '../../orders/purchase-orders/purchase-orders.service';

/**
 * Tests for {@link DispatchNoteEventsListener.handleDelivered} after the
 * stock-commit unification.
 *
 * Regla dura: prohibido doble consumo de stock. Toda la deducción de una
 * entrega por remisión ahora se enruta por el servicio canónico
 * {@link OrderStockCommitService.commitDispatchDelivery} — el MISMO camino que
 * order-flow / POS. El listener ya NO deduce stock directamente
 * (`updateStock`/`releaseReservationsByReference` salieron de aquí); su único
 * trabajo extra es:
 *   1. un guard anti re-deducción para remisiones STANDALONE (sin orden ni SO),
 *      cuya idempotencia no se puede marcar por `order_items` y se infiere del
 *      estado de sus `stock_reservations` (active=0 && consumed>0 ⇒ re-disparo),
 *   2. sincronizar el estado del documento padre (`checkAndUpdate*Status`),
 *   3. transicionar seriales a `sold` (`markDispatchSerialsSold`).
 *
 * Estas pruebas verifican la DELEGACIÓN al canónico y el guard standalone.
 */
describe('DispatchNoteEventsListener — handleDelivered → OrderStockCommitService delegation', () => {
  let listener: DispatchNoteEventsListener;
  let prismaMock: any;
  let stockLevelManagerMock: any;
  let orderStockCommitMock: any;

  const DISPATCHED_QTY = 5;

  /** dispatch_note ligada a orden (order_id set, sales_order_id null). */
  const buildOrderLinkedDispatchNote = () => ({
    id: 900,
    dispatch_number: 'REM-1',
    store_id: 100,
    sales_order_id: null,
    order_id: 7777,
    dispatch_location_id: 10,
    dispatch_note_items: [
      {
        id: 1,
        product_id: 1,
        product_variant_id: null,
        location_id: 10,
        dispatched_quantity: DISPATCHED_QTY,
      },
    ],
  });

  /** dispatch_note ligada a sales order (sales_order_id set, order_id null). */
  const buildSalesOrderLinkedDispatchNote = () => ({
    ...buildOrderLinkedDispatchNote(),
    sales_order_id: 5000,
    order_id: null,
  });

  /** dispatch_note STANDALONE (ni orden ni sales order). */
  const buildStandaloneDispatchNote = () => ({
    ...buildOrderLinkedDispatchNote(),
    sales_order_id: null,
    order_id: null,
  });

  beforeEach(() => {
    prismaMock = {
      dispatch_notes: {
        findFirst: jest.fn(),
      },
      // withoutScope() debe devolver el mismo mock para que
      // `this.prisma.withoutScope().stock_reservations.count(...)` resuelva.
      withoutScope: jest.fn(() => prismaMock),
      stock_reservations: {
        count: jest.fn().mockResolvedValue(0),
      },
      // checkAndUpdateOrderStatus lee orders.findFirst — null ⇒ no-op.
      orders: {
        findFirst: jest.fn().mockResolvedValue(null),
        update: jest.fn().mockResolvedValue({}),
      },
      // checkAndUpdateSalesOrderStatus lee sales_orders.findFirst — null ⇒ no-op.
      sales_orders: {
        findFirst: jest.fn().mockResolvedValue(null),
        update: jest.fn().mockResolvedValue({}),
      },
    };

    stockLevelManagerMock = {
      updateStock: jest.fn().mockResolvedValue({}),
      releaseReservationsByReference: jest.fn().mockResolvedValue(undefined),
      reserveStock: jest.fn().mockResolvedValue(undefined),
    };

    orderStockCommitMock = {
      commitDispatchDelivery: jest
        .fn()
        .mockResolvedValue({ totalCost: 0, committedItemCount: 1 }),
    };

    // Construcción de 3 args: el 4º (InventorySerialNumbersService) es opcional
    // → markDispatchSerialsSold hace no-op cuando `serials` es undefined.
    listener = new DispatchNoteEventsListener(
      prismaMock as unknown as StorePrismaService,
      stockLevelManagerMock as unknown as StockLevelManager,
      orderStockCommitMock as unknown as OrderStockCommitService,
    );
  });

  it('(a) order-linked: delega en commitDispatchDelivery con opts stock_out no-bloqueante y NO deduce stock directamente', async () => {
    const note = buildOrderLinkedDispatchNote();
    prismaMock.dispatch_notes.findFirst.mockResolvedValue(note);

    await listener.handleDelivered({
      dispatch_note_id: 900,
      dispatch_number: 'REM-1',
      store_id: 100,
      order_id: 7777,
      sales_order_id: null,
    });

    // Toda la deducción va por el canónico, una sola vez, con el contrato fijo.
    expect(orderStockCommitMock.commitDispatchDelivery).toHaveBeenCalledTimes(1);
    expect(orderStockCommitMock.commitDispatchDelivery).toHaveBeenCalledWith(
      note,
      expect.objectContaining({
        movementType: 'stock_out',
        blockOnInsufficient: false,
        consumeSerials: false,
      }),
    );
    const alert = jest.spyOn((listener as any).logger, 'error').mockImplementation();
    const opts = orderStockCommitMock.commitDispatchDelivery.mock.calls[0][1];
    opts.onShortfall({
      product_id: 1, product_variant_id: null, product_name: 'MODELO',
      requested: 5, available: 2,
    });
    expect(alert).toHaveBeenCalledWith(expect.stringContaining('MODELO'));
    expect(alert).toHaveBeenCalledWith(expect.stringContaining('requerido 5, disponible 2'));
    // El listener ya NO toca el stock manager directamente.
    expect(stockLevelManagerMock.updateStock).not.toHaveBeenCalled();
    expect(
      stockLevelManagerMock.releaseReservationsByReference,
    ).not.toHaveBeenCalled();
    // El guard standalone NO aplica cuando hay order_id → sin conteo de reservas.
    expect(prismaMock.stock_reservations.count).not.toHaveBeenCalled();
  });

  it('order-linked sobrevendida conserva stock negativo al entregar la remisión', async () => {
    const stockValidator = {
      resolveInventoryPolicy: jest.fn().mockResolvedValue({ allowOversell: true }),
    };
    listener = new DispatchNoteEventsListener(
      prismaMock as StorePrismaService,
      stockLevelManagerMock as StockLevelManager,
      orderStockCommitMock as OrderStockCommitService,
      undefined, undefined, undefined, undefined, undefined,
      stockValidator as any,
    );
    prismaMock.dispatch_notes.findFirst.mockResolvedValue(buildOrderLinkedDispatchNote());

    await listener.handleDelivered({
      dispatch_note_id: 900, dispatch_number: 'REM-1', store_id: 100,
      order_id: 7777, sales_order_id: null,
    });

    expect(stockValidator.resolveInventoryPolicy).toHaveBeenCalledWith(100);
    expect(orderStockCommitMock.commitDispatchDelivery).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ allowNegativeOnShortfall: true }),
    );
  });

  it('(b) sales-order-linked: delega en commitDispatchDelivery (sin guard standalone)', async () => {
    const note = buildSalesOrderLinkedDispatchNote();
    prismaMock.dispatch_notes.findFirst.mockResolvedValue(note);

    await listener.handleDelivered({
      dispatch_note_id: 900,
      dispatch_number: 'REM-1',
      store_id: 100,
      order_id: null,
      sales_order_id: 5000,
    });

    expect(orderStockCommitMock.commitDispatchDelivery).toHaveBeenCalledTimes(1);
    expect(orderStockCommitMock.commitDispatchDelivery).toHaveBeenCalledWith(
      note,
      expect.objectContaining({
        movementType: 'stock_out',
        blockOnInsufficient: false,
        consumeSerials: false,
      }),
    );
    // sales_order_id presente → guard standalone NO aplica.
    expect(prismaMock.stock_reservations.count).not.toHaveBeenCalled();
  });

  it('(c) standalone re-disparo: reservas ya consumidas (active=0, consumed>0) ⇒ NO vuelve a deducir', async () => {
    prismaMock.dispatch_notes.findFirst.mockResolvedValue(
      buildStandaloneDispatchNote(),
    );
    // active=0 && consumed>0 → marcador de re-disparo del caso standalone.
    prismaMock.stock_reservations.count.mockImplementation((args: any) =>
      Promise.resolve(args?.where?.status === 'active' ? 0 : 3),
    );

    await listener.handleDelivered({
      dispatch_note_id: 900,
      dispatch_number: 'REM-1',
      store_id: 100,
      order_id: null,
      sales_order_id: null,
    });

    // Guard evaluado contra el PAR ('dispatch_note', dispatch_note.id) — el id
    // sale de `dispatch_notes`, así que el tipo tiene que decir eso.
    expect(prismaMock.stock_reservations.count).toHaveBeenCalledWith({
      where: {
        reserved_for_type: 'dispatch_note',
        reserved_for_id: 900,
        status: 'active',
      },
    });
    // Early-return: NO se delega la deducción → sin doble descuento.
    expect(orderStockCommitMock.commitDispatchDelivery).not.toHaveBeenCalled();
  });

  it('(c2) COLISIÓN DE ESPACIO DE NOMBRES: el guard de la remisión #900 no consulta jamás las reservas de la ORDEN #900', async () => {
    // Escenario del defecto: existe una orden #900 con reservas ya consumidas y
    // una remisión standalone que casualmente también es la #900. Con
    // `reserved_for_type:'order'` el guard leía las filas de la ORDEN, veía
    // active=0/consumed>0 y omitía una deducción que nunca había ocurrido: la
    // mercancía salía físicamente y el stock quedaba intacto.
    prismaMock.dispatch_notes.findFirst.mockResolvedValue(
      buildStandaloneDispatchNote(),
    );
    // El mock responde SOLO al espacio de nombres de la remisión; cualquier
    // consulta bajo 'order' devuelve las cifras de la orden ajena.
    prismaMock.stock_reservations.count.mockImplementation((args: any) => {
      const where = args?.where ?? {};
      if (where.reserved_for_type === 'order') {
        // Reservas de la ORDEN #900: active=0, consumed=3 (ya entregada).
        return Promise.resolve(where.status === 'active' ? 0 : 3);
      }
      // Reservas de la REMISIÓN #900: activas, primer disparo.
      return Promise.resolve(where.status === 'active' ? 2 : 0);
    });

    await listener.handleDelivered({
      dispatch_note_id: 900,
      dispatch_number: 'REM-1',
      store_id: 100,
      order_id: null,
      sales_order_id: null,
    });

    // Ninguna de las dos consultas del guard usa el espacio 'order'.
    for (const call of prismaMock.stock_reservations.count.mock.calls) {
      expect(call[0].where.reserved_for_type).toBe('dispatch_note');
    }
    // Y por eso la entrega SÍ deduce: la remisión tiene sus reservas activas.
    expect(orderStockCommitMock.commitDispatchDelivery).toHaveBeenCalledTimes(1);
  });

  it('(d) standalone primer disparo: hay reservas activas (active>0) ⇒ delega en commitDispatchDelivery', async () => {
    const note = buildStandaloneDispatchNote();
    prismaMock.dispatch_notes.findFirst.mockResolvedValue(note);
    prismaMock.stock_reservations.count.mockImplementation((args: any) =>
      Promise.resolve(args?.where?.status === 'active' ? 2 : 0),
    );

    await listener.handleDelivered({
      dispatch_note_id: 900,
      dispatch_number: 'REM-1',
      store_id: 100,
      order_id: null,
      sales_order_id: null,
    });

    // No es re-disparo (active>0) → deduce vía canónico exactamente una vez.
    expect(orderStockCommitMock.commitDispatchDelivery).toHaveBeenCalledTimes(1);
    expect(orderStockCommitMock.commitDispatchDelivery).toHaveBeenCalledWith(
      note,
      expect.objectContaining({
        movementType: 'stock_out',
        blockOnInsufficient: false,
        consumeSerials: false,
      }),
    );
  });

  it('(e) remisión inexistente: no delega ni toca stock', async () => {
    prismaMock.dispatch_notes.findFirst.mockResolvedValue(null);

    await listener.handleDelivered({
      dispatch_note_id: 900,
      dispatch_number: 'REM-1',
      store_id: 100,
      order_id: 7777,
      sales_order_id: null,
    });

    expect(orderStockCommitMock.commitDispatchDelivery).not.toHaveBeenCalled();
    expect(stockLevelManagerMock.updateStock).not.toHaveBeenCalled();
  });

  // ─── El PAR completo: writer y release, no sólo el guard ──────────────────
  //
  // El guard, el writer (`handleConfirmed`) y el release al anular
  // (`handleVoided`) tienen que usar el MISMO espacio de nombres. Si uno solo
  // vuelve a 'order' el defecto reaparece por el otro extremo: con el writer en
  // 'order' el guard no encuentra sus propias filas y el re-disparo deduce dos
  // veces; con el release en 'order' anular la remisión #900 cancela las
  // reservas de la ORDEN #900. Por eso los tres se fijan aquí.

  it('(f) handleConfirmed standalone: reserva bajo ("dispatch_note", note.id), nunca bajo "order"', async () => {
    prismaMock.dispatch_notes.findFirst.mockResolvedValue(
      buildStandaloneDispatchNote(),
    );

    await listener.handleConfirmed({
      dispatch_note_id: 900,
      dispatch_number: 'REM-1',
      store_id: 100,
      order_id: null,
      sales_order_id: null,
    });

    expect(stockLevelManagerMock.reserveStock).toHaveBeenCalledTimes(1);
    // Firma posicional: (product, variant, location, qty, refType, refId, ...)
    const args = stockLevelManagerMock.reserveStock.mock.calls[0];
    expect(args[4]).toBe('dispatch_note');
    expect(args[5]).toBe(900);
  });

  it('(g) handleVoided de una remisión standalone confirmada: cancela SUS reservas, no las de la orden del mismo número', async () => {
    prismaMock.dispatch_notes.findFirst.mockResolvedValue({
      ...buildStandaloneDispatchNote(),
      // Confirmada pero NO entregada → rama que sólo libera reservas.
      confirmed_at: new Date('2026-08-11T12:00:00Z'),
      delivered_at: null,
      direction: 'outbound',
    });

    await listener.handleVoided({
      dispatch_note_id: 900,
      dispatch_number: 'REM-1',
      store_id: 100,
      order_id: null,
      sales_order_id: null,
      void_reason: 'prueba',
    });

    expect(
      stockLevelManagerMock.releaseReservationsByReference,
    ).toHaveBeenCalledWith('dispatch_note', 900, 'cancelled');
  });
});

/**
 * Tests for {@link DispatchNoteEventsListener.handleReceived} — recepción de una
 * ORDEN DE COMPRA a través de una remisión (`inbound` / `purchase_receipt` con
 * `purchase_order_id`).
 *
 * Este camino respondía HTTP 200 dejando la orden de compra en `approved` — sin
 * recibir nada — por cuatro causas independientes, y la suite pasaba verde con
 * todas vivas porque `handleReceived` no tenía NINGUNA prueba:
 *
 *  1. la línea de OC se re-derivaba por producto+variante, así que dos líneas del
 *     mismo producto colapsaban en la primera y un id fijado se ignoraba;
 *  2. `receiveItems.length === 0` hacía `return` en vez de lanzar;
 *  3. los tres guards de idempotencia usaban `contains: 'remisión #N'` sin
 *     frontera, de modo que `remisión #1` casaba dentro de `remisión #12` y el
 *     guard cortaba en falso;
 *  4. el `catch` del handler se tragaba el error, así que el emisor comprometía
 *     `status = 'received'` igual.
 *
 * Contrato que fijan estas pruebas:
 *  - la línea de OC se resuelve por `purchase_order_item_id` FIJADO (verdad), y
 *    un id que no pertenece a la OC ABORTA con `DISPATCH_NOTE_PO_LINE_UNRESOLVED`;
 *  - cero líneas resolubles ABORTA con `DISPATCH_NOTE_NOTHING_RECEIVABLE`;
 *  - los guards distinguen `#1` de `#12` (token delimitado `[DN-RCP#N]` +
 *    confirmación con frontera en JS) SIN perder la idempotencia real;
 *  - el fallo de una recepción ligada a OC RE-LANZA (para que el emisor no
 *    comprometa el estado), mientras `transfer_in` / `customer_return` conservan
 *    el swallow-and-log histórico.
 */
describe('DispatchNoteEventsListener — handleReceived → recepción de OC por remisión', () => {
  let listener: DispatchNoteEventsListener;
  let prismaMock: any;
  let stockLevelManagerMock: any;
  let orderStockCommitMock: any;
  let purchaseOrdersMock: any;

  const STORE_ID = 100;
  const PO_ID = 4242;
  /**
   * id 1 A PROPÓSITO: es el id cuyo marcador legado (`remisión #1`) queda
   * contenido por substring dentro del de la remisión 12 (`remisión #12`). Toda
   * la clase de bugs de frontera se reproduce con este id.
   */
  const NOTE_ID = 1;

  /**
   * Reproduce la semántica de filtrado de Prisma que los guards usan como
   * PREFILTRO: `contains` (substring, sin frontera de palabra), `OR`/`AND` e
   * igualdad simple. Sin esto el mock devolvería lo que se le diga y la prueba de
   * colisión de substring no probaría nada: es justamente el `contains` sin
   * frontera lo que producía el falso positivo.
   */
  const matchesWhere = (row: any, where: any = {}): boolean =>
    Object.entries(where ?? {}).every(([key, cond]: [string, any]) => {
      if (key === 'OR') {
        return (cond as any[]).some((c) => matchesWhere(row, c));
      }
      if (key === 'AND') {
        return (cond as any[]).every((c) => matchesWhere(row, c));
      }
      if (cond && typeof cond === 'object' && 'contains' in cond) {
        return (
          typeof row[key] === 'string' && row[key].includes(cond.contains)
        );
      }
      if (cond && typeof cond === 'object' && 'gte' in cond) {
        return row[key] != null && row[key] >= cond.gte;
      }
      return row[key] === cond;
    });

  /**
   * Tabla en memoria con `findMany`/`findFirst` reales sobre `rows`. Se exponen
   * las dos porque el guard consulta con `findMany` (prefiltro + confirmación en
   * JS) y el resto del listener usa `findFirst`.
   */
  const makeTable = (rows: any[]) => ({
    rows,
    findMany: jest.fn(async ({ where }: any = {}) =>
      rows.filter((r) => matchesWhere(r, where)),
    ),
    findFirst: jest.fn(
      async ({ where }: any = {}) =>
        rows.find((r) => matchesWhere(r, where)) ?? null,
    ),
  });

  /**
   * Línea de la ORDEN DE COMPRA. Lleva `purchase_order_id` porque la delegación
   * consulta `purchase_order_items.findMany({ where: { purchase_order_id } })` y
   * la tabla en memoria aplica ese filtro de verdad.
   */
  const poLine = (
    id: number,
    product_id: number,
    product_variant_id: number | null = null,
  ) => ({ id, purchase_order_id: PO_ID, product_id, product_variant_id });

  /** Línea de remisión tal como la devuelve Prisma (todas las columnas leídas). */
  const buildItem = (over: Record<string, any> = {}) => ({
    id: 1,
    product_id: 1,
    product_variant_id: null,
    location_id: 10,
    dispatched_quantity: 1,
    unit_price: 1000,
    purchase_order_item_id: null,
    new_base_price: null,
    new_profit_margin: null,
    ...over,
  });

  /** Remisión inbound `purchase_receipt` ligada a la OC `PO_ID`. */
  const buildPoReceiptNote = (items: any[], over: Record<string, any> = {}) => ({
    id: NOTE_ID,
    dispatch_number: `REM-${NOTE_ID}`,
    store_id: STORE_ID,
    direction: 'inbound',
    subtype: 'purchase_receipt',
    purchase_order_id: PO_ID,
    supplier_id: 55,
    sales_order_id: null,
    order_id: null,
    from_location_id: null,
    to_location_id: 10,
    dispatch_location_id: 10,
    dispatch_note_items: items,
    ...over,
  });

  const receivedEvent = (note: any) => ({
    dispatch_note_id: note.id,
    dispatch_number: note.dispatch_number,
    store_id: note.store_id,
    direction: note.direction,
    subtype: note.subtype,
    supplier_id: note.supplier_id,
    related_dispatch_id: null,
    from_location_id: note.from_location_id,
    to_location_id: note.to_location_id,
  });

  /** Glosa + token que la delegación estampa en la recepción de la OC. */
  const RECEIPT_NOTES = `Recepción por remisión #${NOTE_ID} [DN-RCP#${NOTE_ID}]`;

  beforeEach(() => {
    // Varios casos ejercitan a propósito ramas que loguean error; silenciarlas
    // mantiene legible el resumen de jest sin alterar el comportamiento probado.
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);

    prismaMock = {
      dispatch_notes: {
        findFirst: jest.fn(),
      },
      // Mismo contrato que el describe de handleDelivered: withoutScope()
      // devuelve el propio mock para que
      // `this.prisma.withoutScope().<model>.<op>()` resuelva.
      withoutScope: jest.fn(() => prismaMock),
      inventory_movements: makeTable([]),
      purchase_order_receptions: makeTable([]),
      purchase_order_items: makeTable([]),
      // resolveOrgId / snapshot de proveedor: sólo se alcanzan cuando
      // receivedCost > 0 (nunca en el camino ligado a OC), pero se mockean para
      // que ninguna rama quede colgada de un undefined.
      stores: {
        findUnique: jest.fn().mockResolvedValue({ organization_id: 1 }),
      },
      suppliers: { findUnique: jest.fn().mockResolvedValue(null) },
      stock_reservations: { count: jest.fn().mockResolvedValue(0) },
    };

    stockLevelManagerMock = {
      updateStock: jest.fn().mockResolvedValue({ cost_snapshot: null }),
      releaseReservationsByReference: jest.fn().mockResolvedValue(undefined),
      reserveStock: jest.fn().mockResolvedValue(undefined),
    };

    orderStockCommitMock = {
      commitDispatchDelivery: jest
        .fn()
        .mockResolvedValue({ totalCost: 0, committedItemCount: 1 }),
    };

    purchaseOrdersMock = {
      receive: jest.fn().mockResolvedValue({ id: PO_ID, status: 'received' }),
    };

    // 6 args: serials y eventEmitter quedan undefined (no-op) y
    // purchaseOrdersService SÍ se inyecta — sin él la delegación es un no-op
    // logueado y ninguno de estos casos probaría nada.
    listener = new DispatchNoteEventsListener(
      prismaMock as unknown as StorePrismaService,
      stockLevelManagerMock as unknown as StockLevelManager,
      orderStockCommitMock as unknown as OrderStockCommitService,
      undefined,
      undefined,
      purchaseOrdersMock as unknown as PurchaseOrdersService,
    );
  });

  afterEach(() => jest.restoreAllMocks());

  it('(f) resuelve la línea de OC por el purchase_order_item_id FIJADO, no por el adivinado desde producto/variante', async () => {
    // La OC tiene DOS líneas del mismo producto (501 y 502). La remisión fija la
    // SEGUNDA: el emparejamiento por producto habría devuelto 501.
    prismaMock.purchase_order_items.rows.push(
      poLine(501, 1),
      poLine(502, 1),
      poLine(503, 5, 77),
    );
    const note = buildPoReceiptNote([
      buildItem({
        id: 11,
        product_id: 1,
        purchase_order_item_id: 502,
        dispatched_quantity: 4,
      }),
      buildItem({
        id: 12,
        product_id: 5,
        product_variant_id: 77,
        purchase_order_item_id: 503,
        dispatched_quantity: 6,
      }),
    ]);
    prismaMock.dispatch_notes.findFirst.mockResolvedValue(note);

    await listener.handleReceived(receivedEvent(note));

    // Ids EXACTOS de la remisión + cantidades despachadas, y la glosa con el
    // token delimitado que después leen los guards de idempotencia.
    expect(purchaseOrdersMock.receive).toHaveBeenCalledTimes(1);
    expect(purchaseOrdersMock.receive).toHaveBeenCalledWith(PO_ID, {
      items: [
        { id: 502, quantity_received: 4 },
        { id: 503, quantity_received: 6 },
      ],
      notes: RECEIPT_NOTES,
    });
    // ORDER-FIRST: el stock-in lo hace receive(), nunca este listener.
    expect(stockLevelManagerMock.updateStock).not.toHaveBeenCalled();
  });

  it('(r1) 100 líneas => receive() síncrono, sin job ni po_receive_job_id; 101 => encola y devuelve po_receive_job_id sin llamar receive()', async () => {
    const poQueue = {
      enqueueReceive: jest
        .fn()
        .mockResolvedValue({ job_id: 'J1', total_lines: 101, batches_total: 2 }),
    };
    listener = new DispatchNoteEventsListener(
      prismaMock as unknown as StorePrismaService,
      stockLevelManagerMock as unknown as StockLevelManager,
      orderStockCommitMock as unknown as OrderStockCommitService,
      undefined,
      undefined,
      purchaseOrdersMock as unknown as PurchaseOrdersService,
      undefined,
      undefined,
      undefined,
      poQueue as any,
    );
    const mkNote = (n: number) => {
      for (let i = 1; i <= n; i++) prismaMock.purchase_order_items.rows.push(poLine(1000 + i, i));
      return buildPoReceiptNote(
        Array.from({ length: n }, (_, i) =>
          buildItem({
            id: 5000 + i,
            product_id: i + 1,
            purchase_order_item_id: 1001 + i,
            dispatched_quantity: 1,
          }),
        ),
      );
    };

    const note100 = mkNote(100);
    prismaMock.dispatch_notes.findFirst.mockResolvedValue(note100);
    const r100 = await listener.handleReceived(receivedEvent(note100));
    expect(r100).toBeUndefined();
    expect(purchaseOrdersMock.receive).toHaveBeenCalledTimes(1);
    expect(poQueue.enqueueReceive).not.toHaveBeenCalled();

    prismaMock.purchase_order_items.rows.length = 0;
    purchaseOrdersMock.receive.mockClear();
    const note101 = mkNote(101);
    prismaMock.dispatch_notes.findFirst.mockResolvedValue(note101);
    const r101 = await listener.handleReceived(receivedEvent(note101));
    expect(r101).toEqual({ po_receive_job_id: 'J1' });
    expect(purchaseOrdersMock.receive).not.toHaveBeenCalled();
    expect(poQueue.enqueueReceive).toHaveBeenCalledTimes(1);
    const [poId, input] = poQueue.enqueueReceive.mock.calls[0];
    expect(poId).toBe(PO_ID);
    expect(input.items).toHaveLength(101);
    expect(input.notes).toBe(RECEIPT_NOTES);
  });

  it('(g) dos líneas de OC del MISMO producto/variante se reciben independientes (no colapsan en la primera)', async () => {
    prismaMock.purchase_order_items.rows.push(
      poLine(601, 9, 3),
      poLine(602, 9, 3),
    );
    const note = buildPoReceiptNote([
      buildItem({
        id: 21,
        product_id: 9,
        product_variant_id: 3,
        purchase_order_item_id: 601,
        dispatched_quantity: 4,
      }),
      buildItem({
        id: 22,
        product_id: 9,
        product_variant_id: 3,
        purchase_order_item_id: 602,
        dispatched_quantity: 6,
      }),
    ]);
    prismaMock.dispatch_notes.findFirst.mockResolvedValue(note);

    await listener.handleReceived(receivedEvent(note));

    const [, payload] = purchaseOrdersMock.receive.mock.calls[0];
    expect(payload.items).toEqual([
      { id: 601, quantity_received: 4 },
      { id: 602, quantity_received: 6 },
    ]);
    // Dos líneas distintas: el colapso sobre la primera dejaba la segunda línea
    // de la OC pendiente para siempre (y duplicaba la recepción de la primera).
    expect(new Set(payload.items.map((i: any) => i.id)).size).toBe(2);
  });

  it('(h) purchase_order_item_id que NO pertenece a la OC ⇒ lanza DISPATCH_NOTE_PO_LINE_UNRESOLVED y no recibe nada', async () => {
    // El producto SÍ está en la OC: el emparejamiento legado habría resuelto 501
    // y recibido "lo que se parezca", descuadrando cantidades, costeo e IVA.
    prismaMock.purchase_order_items.rows.push(poLine(501, 1));
    const note = buildPoReceiptNote([
      buildItem({
        id: 31,
        product_id: 1,
        purchase_order_item_id: 999,
        dispatched_quantity: 3,
      }),
    ]);
    prismaMock.dispatch_notes.findFirst.mockResolvedValue(note);

    const err = await listener
      .handleReceived(receivedEvent(note))
      .then(() => null, (e) => e);

    expect(err).toBeInstanceOf(VendixHttpException);
    expect((err as VendixHttpException).errorCode).toBe(
      'DISPATCH_NOTE_PO_LINE_UNRESOLVED',
    );
    expect((err as VendixHttpException).getResponse()).toMatchObject({
      error_code: 'DISPATCH_NOTE_PO_LINE_UNRESOLVED',
    });
    expect(purchaseOrdersMock.receive).not.toHaveBeenCalled();
  });

  it('(i) ninguna línea resoluble ⇒ lanza DISPATCH_NOTE_NOTHING_RECEIVABLE en vez de resolver en silencio', async () => {
    // Remisión LEGADA (sin purchase_order_item_id) cuyo producto no está en la OC:
    // la rama legada loguea y hace `continue`, así que receiveItems queda vacío.
    prismaMock.purchase_order_items.rows.push(poLine(501, 1));
    const note = buildPoReceiptNote([
      buildItem({
        id: 41,
        product_id: 777,
        purchase_order_item_id: null,
        dispatched_quantity: 2,
      }),
    ]);
    prismaMock.dispatch_notes.findFirst.mockResolvedValue(note);

    const err = await listener
      .handleReceived(receivedEvent(note))
      .then(() => null, (e) => e);

    expect(err).toBeInstanceOf(VendixHttpException);
    expect((err as VendixHttpException).errorCode).toBe(
      'DISPATCH_NOTE_NOTHING_RECEIVABLE',
    );
    expect(purchaseOrdersMock.receive).not.toHaveBeenCalled();
  });

  it('(j) colisión de substring en inventory_movements (`remisión #12`) NO salta la recepción de la remisión #1', async () => {
    // Movimiento de OTRA remisión (#12). `contains: 'remisión #1'` lo trae como
    // candidato; la confirmación con frontera debe descartarlo. Nótese que
    // `[DN-RCP#12]` tampoco contiene `[DN-RCP#1]`: el delimitador de cierre es
    // parte del contrato.
    prismaMock.inventory_movements.rows.push({
      id: 77,
      organization_id: 1,
      notes: 'Purchase receipt remisión #12 [DN-RCP#12]',
    });
    prismaMock.purchase_order_items.rows.push(poLine(501, 1));
    const note = buildPoReceiptNote([
      buildItem({
        id: 51,
        product_id: 1,
        purchase_order_item_id: 501,
        dispatched_quantity: 3,
      }),
    ]);
    prismaMock.dispatch_notes.findFirst.mockResolvedValue(note);

    await listener.handleReceived(receivedEvent(note));

    // El prefiltro SÍ devolvió la fila colisionante (si no, la prueba no estaría
    // ejercitando la confirmación con frontera).
    const candidates = await prismaMock.inventory_movements.findMany.mock
      .results[0].value;
    expect(candidates).toHaveLength(1);
    // …y la recepción se ejecutó igual.
    expect(purchaseOrdersMock.receive).toHaveBeenCalledTimes(1);
    expect(purchaseOrdersMock.receive).toHaveBeenCalledWith(PO_ID, {
      items: [{ id: 501, quantity_received: 3 }],
      notes: RECEIPT_NOTES,
    });
  });

  it.each([
    ['del mismo día', new Date('2026-12-20T15:00:00Z')],
    ['sin fecha', null],
  ])('(j2) QUI-1396: re-disparo con un movimiento propio %s ⇒ no vuelve a mover stock', async (_label, created_at) => {
    prismaMock.inventory_movements.rows.push({
      id: 78,
      organization_id: 1,
      created_at,
      notes: `Purchase receipt remisión #${NOTE_ID} [DN-RCP#${NOTE_ID}]`,
    });
    const note = buildPoReceiptNote([buildItem()], {
      purchase_order_id: null,
      created_at: new Date('2026-12-20T14:00:00Z'),
    });
    prismaMock.dispatch_notes.findFirst.mockResolvedValue(note);

    await listener.handleReceived(receivedEvent(note));

    expect(stockLevelManagerMock.updateStock).not.toHaveBeenCalled();
  });

  it('(k) colisión de substring en purchase_order_receptions (`remisión #12`) NO salta la delegación de la remisión #1', async () => {
    prismaMock.purchase_order_receptions.rows.push({
      id: 88,
      purchase_order_id: PO_ID,
      notes: 'Recepción por remisión #12 [DN-RCP#12]',
    });
    prismaMock.purchase_order_items.rows.push(poLine(501, 1));
    const note = buildPoReceiptNote([
      buildItem({
        id: 52,
        product_id: 1,
        purchase_order_item_id: 501,
        dispatched_quantity: 5,
      }),
    ]);
    prismaMock.dispatch_notes.findFirst.mockResolvedValue(note);

    await listener.handleReceived(receivedEvent(note));

    const candidates = await prismaMock.purchase_order_receptions.findMany.mock
      .results[0].value;
    expect(candidates).toHaveLength(1);
    expect(purchaseOrdersMock.receive).toHaveBeenCalledTimes(1);
    expect(purchaseOrdersMock.receive).toHaveBeenCalledWith(PO_ID, {
      items: [{ id: 501, quantity_received: 5 }],
      notes: RECEIPT_NOTES,
    });
  });

  it('(l) re-disparo REAL: una recepción con el token `[DN-RCP#1]` sí salta la delegación (idempotencia intacta)', async () => {
    // Sólo el token delimitado, sin la glosa legada: es exactamente lo que el
    // guard debe reconocer, y es lo que un `contains: 'remisión #1'` no veía.
    prismaMock.purchase_order_receptions.rows.push({
      id: 89,
      purchase_order_id: PO_ID,
      notes: `Recepción [DN-RCP#${NOTE_ID}]`,
    });
    prismaMock.purchase_order_items.rows.push(poLine(501, 1));
    const note = buildPoReceiptNote([
      buildItem({
        id: 53,
        product_id: 1,
        purchase_order_item_id: 501,
        dispatched_quantity: 3,
      }),
    ]);
    prismaMock.dispatch_notes.findFirst.mockResolvedValue(note);

    await listener.handleReceived(receivedEvent(note));

    // Sin doble recepción de la misma OC.
    expect(purchaseOrdersMock.receive).not.toHaveBeenCalled();
  });

  it('(m) recepción ligada a OC: si PurchaseOrdersService.receive falla, handleReceived RECHAZA (el emisor no compromete el estado)', async () => {
    prismaMock.purchase_order_items.rows.push(poLine(501, 1));
    const boom = new Error('receive falló');
    purchaseOrdersMock.receive.mockRejectedValue(boom);
    const note = buildPoReceiptNote([
      buildItem({
        id: 54,
        product_id: 1,
        purchase_order_item_id: 501,
        dispatched_quantity: 3,
      }),
    ]);
    prismaMock.dispatch_notes.findFirst.mockResolvedValue(note);

    // `DispatchNoteFlowService.receive` emite con emitAsync ANTES de escribir
    // `status = 'received'`: sólo si esto rechaza la remisión queda `confirmed`
    // y reintentable en vez de responder 200 con la OC sin recibir.
    await expect(listener.handleReceived(receivedEvent(note))).rejects.toBe(
      boom,
    );
    expect(purchaseOrdersMock.receive).toHaveBeenCalledTimes(1);
  });

  it('(n) transfer_in cuyo movimiento de stock falla NO rechaza (el radio del re-throw sigue acotado a la OC)', async () => {
    const note = buildPoReceiptNote(
      [buildItem({ id: 61, product_id: 1, dispatched_quantity: 2 })],
      { subtype: 'transfer_in', purchase_order_id: null, from_location_id: 20 },
    );
    prismaMock.dispatch_notes.findFirst.mockResolvedValue(note);
    stockLevelManagerMock.updateStock.mockRejectedValue(
      new Error('sin stock en destino'),
    );

    await expect(
      listener.handleReceived(receivedEvent(note)),
    ).resolves.toBeUndefined();
    expect(stockLevelManagerMock.updateStock).toHaveBeenCalledTimes(1);
    expect(purchaseOrdersMock.receive).not.toHaveBeenCalled();
  });

  it('(o) transfer_in cuyo guard de idempotencia explota tampoco rechaza: el re-throw del catch está gateado por la recepción de OC', async () => {
    const note = buildPoReceiptNote(
      [buildItem({ id: 62, product_id: 1, dispatched_quantity: 2 })],
      { subtype: 'transfer_in', purchase_order_id: null, from_location_id: 20 },
    );
    prismaMock.dispatch_notes.findFirst.mockResolvedValue(note);
    // Falla ANTES de ramificar por subtype ⇒ entra al catch EXTERNO, el único
    // sitio donde vive el re-throw.
    prismaMock.inventory_movements.findMany = jest
      .fn()
      .mockRejectedValue(new Error('db caída'));

    await expect(
      listener.handleReceived(receivedEvent(note)),
    ).resolves.toBeUndefined();
    expect(stockLevelManagerMock.updateStock).not.toHaveBeenCalled();
  });

  // (p) El caso (m) prueba que handleReceived RECHAZA, pero eso por sí solo no
  // hace fallar la recepción HTTP: el wrapper de @nestjs/event-emitter envuelve
  // cada @OnEvent en un try/catch cuyo default es
  // `options?.suppressErrors ?? true` (ver
  // node_modules/@nestjs/event-emitter/dist/event-subscribers.loader.js), y con
  // ese default el rechazo se loguea como `ERROR [Event]` y se DESCARTA, así que
  // el emitAsync resuelve igual y la remisión se marca `received` con la OC en
  // `approved`. Eso fue exactamente lo que se observó en runtime antes del
  // arreglo. Esta prueba fija la opción del decorador, porque es la pieza que
  // convierte el rechazo del handler en una recepción realmente fallida y nada
  // en el cuerpo del método la delata.
  it('(p) @OnEvent declara suppressErrors:false — sin eso el rechazo de (m) se descartaría y el emisor resolvería igual', () => {
    const metadata = Reflect.getMetadata(
      'EVENT_LISTENER_METADATA',
      DispatchNoteEventsListener.prototype.handleReceived,
    ) as Array<{ event: string; options?: { suppressErrors?: boolean } }>;

    expect(metadata).toBeDefined();
    const entry = metadata.find((m) => m.event === 'dispatch_note.received');
    expect(entry).toBeDefined();
    // Explícitamente false: `undefined` haría que el wrapper aplique su default
    // `?? true` y volvería a tragarse el error.
    expect(entry!.options?.suppressErrors).toBe(false);
  });
});

/**
 * Entrega de la remisión ⇒ entrega de las LÍNEAS de la orden.
 *
 * Antes, el despacho movía el ESTADO de la orden (reconciliador) pero dejaba
 * `order_items.delivered_at` en NULL: una orden "Entregada" cuyos items
 * figuraban como no entregados. El listener ahora sella el hecho por línea
 * antes de reconciliar, y lo hace igual para la remisión suelta y para la
 * parada de planilla de ruta (ambas emiten `dispatch_note.delivered`).
 */
describe('DispatchNoteEventsListener — handleDelivered → sello de order_items.delivered_at', () => {
  let listener: DispatchNoteEventsListener;
  let prismaMock: any;
  let orderFlowMock: any;
  let storeContextRunnerMock: any;

  const note = {
    id: 900,
    dispatch_number: 'REM-1',
    store_id: 100,
    sales_order_id: null,
    order_id: 7777,
    dispatch_location_id: 10,
    dispatch_note_items: [
      {
        id: 1,
        product_id: 1,
        product_variant_id: null,
        location_id: 10,
        dispatched_quantity: 5,
      },
    ],
  };

  /**
   * @param pending  líneas de la orden sin entregar (delivered_at null)
   * @param notes    remisiones activas de la orden (para decidir completa/parcial)
   */
  const arrange = (pending: any[], notes: any[]) => {
    prismaMock = {
      dispatch_notes: {
        findFirst: jest.fn().mockResolvedValue(note),
        findMany: jest.fn().mockResolvedValue(notes),
      },
      withoutScope: jest.fn(() => prismaMock),
      stock_reservations: { count: jest.fn().mockResolvedValue(0) },
      orders: {
        findFirst: jest.fn().mockResolvedValue(null),
        update: jest.fn().mockResolvedValue({}),
      },
      sales_orders: {
        findFirst: jest.fn().mockResolvedValue(null),
        update: jest.fn().mockResolvedValue({}),
      },
      order_items: {
        findMany: jest.fn().mockImplementation(async ({ where }: any) =>
          where.delivered_at instanceof Date
            ? pending.filter((item) => where.id.in.includes(item.id))
            : pending,
        ),
        updateMany: jest.fn().mockResolvedValue({ count: pending.length }),
      },
      kitchen_ticket_items: { findMany: jest.fn().mockResolvedValue([]) },
      inventory_transactions: { findMany: jest.fn().mockResolvedValue([]) },
    };
    orderFlowMock = {
      reconcileKitchenAfterDispatch: jest.fn().mockResolvedValue(undefined),
      reconcileOrderFromDispatch: jest.fn().mockResolvedValue(undefined),
    };
    storeContextRunnerMock = {
      runInStoreContext: jest.fn(async (_storeId: number, callback: () => Promise<void>) => callback()),
    };

    listener = new DispatchNoteEventsListener(
      prismaMock as unknown as StorePrismaService,
      {
        updateStock: jest.fn().mockResolvedValue({}),
        releaseReservationsByReference: jest.fn().mockResolvedValue(undefined),
        reserveStock: jest.fn().mockResolvedValue(undefined),
      } as unknown as StockLevelManager,
      {
        commitDispatchDelivery: jest
          .fn()
          .mockResolvedValue({ totalCost: 0, committedItemCount: 1 }),
      } as unknown as OrderStockCommitService,
      undefined,
      undefined,
      undefined,
      orderFlowMock,
      storeContextRunnerMock,
    );
  };

  const fire = () =>
    listener.handleDelivered({
      dispatch_note_id: 900,
      dispatch_number: 'REM-1',
      store_id: 100,
      sales_order_id: null,
      order_id: 7777,
    } as any);

  it('(despacho rápido) la remisión parcial entregada no marca el plato que sigue en cocina', async () => {
    const line = (id: number, product_id: number) => ({
      id, product_id, product_variant_id: null, quantity: 1,
      refunded_qty: null, cancelled_at: null, delivered_at: null,
    });
    const soda = {
      status: 'delivered',
      dispatch_note_items: [
        { sales_order_item_id: 11, product_id: 1, product_variant_id: null, dispatched_quantity: 1 },
      ],
    };
    const order = { delivery_type: 'home_delivery', order_items: [line(11, 1), line(12, 99)] };
    arrange(order.order_items, [soda]);
    prismaMock.refund_items = { findMany: jest.fn().mockResolvedValue([]) };
    prismaMock.orders.findFirst.mockImplementation(async ({ where }: any) =>
      where.state ? order : null,
    );

    await fire();

    expect(prismaMock.order_items.updateMany.mock.calls[0][0].where.id.in).toEqual([11]);
  });

  it('(despacho rápido) al anular libera la línea que llevaba la remisión, no la del mismo producto', async () => {
    arrange([], []);
    const line = (id: number) => ({
      id, product_id: 1, product_variant_id: null, inventory_committed: true,
    });
    prismaMock.orders.findFirst.mockResolvedValue({ order_items: [line(11), line(12), line(13)] });

    await (listener as any).releaseCommittedOrderItems({
      ...note,
      dispatch_note_items: [{ ...note.dispatch_note_items[0], sales_order_item_id: 12 }],
    });
    expect(prismaMock.order_items.updateMany.mock.calls[0][0].where.id.in).toEqual([12]);

    // Remisión antigua sin vínculo: por producto, como antes.
    await (listener as any).releaseCommittedOrderItems(note);
    expect(prismaMock.order_items.updateMany.mock.calls[1][0].where.id.in).toEqual([11]);

    // Línea partida: otra remisión entregada todavía tiene unidades de la 12 afuera.
    prismaMock.dispatch_notes.findMany.mockResolvedValue([
      { id: 9, dispatch_note_items: [{ sales_order_item_id: 12, dispatched_quantity: 4 }] },
    ]);
    prismaMock.inventory_transactions = {
      findMany: jest.fn().mockResolvedValue([
        { order_item_id: 12, notes: 'Despacho remisión #9' },
      ]),
    };
    await (listener as any).releaseCommittedOrderItems({
      ...note,
      dispatch_note_items: [{ ...note.dispatch_note_items[0], sales_order_item_id: 12 }],
    });
    expect(prismaMock.order_items.updateMany).toHaveBeenCalledTimes(2);

    // La que se anula no cuenta como salida, aunque aún figure entregada.
    const own = (notes: string, quantity_change: number) => ({
      order_item_id: 12, product_id: 1, notes, quantity_change,
    });
    prismaMock.dispatch_notes.findMany.mockResolvedValue([
      { id: note.id, status: 'delivered', dispatch_note_items: [{ sales_order_item_id: 12, dispatched_quantity: 4 }] },
    ]);
    const voidLine = () =>
      (listener as any).releaseCommittedOrderItems({
        ...note,
        dispatch_note_items: [{ ...note.dispatch_note_items[0], sales_order_item_id: 12 }],
      });
    prismaMock.inventory_transactions.findMany.mockResolvedValue([own(`Despacho remisión #${note.id}`, -4)]);
    await voidLine();
    expect(prismaMock.order_items.updateMany).toHaveBeenCalledTimes(3);

    // El cierre sacó las otras 6: la línea conserva su marca.
    prismaMock.inventory_transactions.findMany.mockResolvedValue([
      own(`Despacho remisión #${note.id}`, -4),
      own('Order completed', -6),
    ]);
    await voidLine();
    expect(prismaMock.order_items.updateMany).toHaveBeenCalledTimes(3);
  });

  it('(q) orden sin nada por remitir: sella TODA línea sin entregar, incluida la que nunca viajó en la remisión', async () => {
    arrange(
      [
        { id: 11, product_id: 1, product_variant_id: null },
        // No va en la remisión, pero la orden ya estaba enviada (el doble no la
        // devuelve en preparación): el cliente lo recibió igual.
        { id: 12, product_id: 99, product_variant_id: null },
      ],
      [{ status: 'delivered' }],
    );

    await fire();

    expect(prismaMock.order_items.updateMany).toHaveBeenCalledTimes(1);
    const arg = prismaMock.order_items.updateMany.mock.calls[0][0];
    expect(arg.where.id.in.sort()).toEqual([11, 12]);
    // Idempotencia: sólo sella donde está NULL — un re-disparo no mueve la fecha.
    expect(arg.where.delivered_at).toBeNull();
    expect(arg.data.delivered_at).toBeInstanceOf(Date);
    expect(storeContextRunnerMock.runInStoreContext).toHaveBeenCalledWith(100, expect.any(Function));
    expect(orderFlowMock.reconcileKitchenAfterDispatch).toHaveBeenCalledWith(7777, 100);
  });

  it.each(['dispatch_note_flow', 'route_settle'] as const)(
    '(QUI-750) origin %s: ambos emisores sellan y reconcilian igual',
    async (origin) => {
      arrange([{ id: 11, product_id: 1, product_variant_id: null }], [{ status: 'delivered' }]);

      await listener.handleDelivered({
        dispatch_note_id: 900,
        dispatch_number: 'REM-1',
        store_id: 100,
        sales_order_id: null,
        order_id: 7777,
        origin,
      } as any);

      expect(prismaMock.order_items.updateMany).toHaveBeenCalledTimes(1);
      expect(prismaMock.order_items.updateMany.mock.calls[0][0].where.id.in).toEqual([11]);
      expect(orderFlowMock.reconcileKitchenAfterDispatch).toHaveBeenCalledWith(7777, 100);
      expect(orderFlowMock.reconcileOrderFromDispatch).toHaveBeenCalled();
    },
  );

  it('(dispatch KDS) projects the stamped delivery before order-state reconciliation', async () => {
    arrange([{ id: 11, product_id: 1, product_variant_id: null }], [{ status: 'delivered' }]);
    const calls: string[] = [];
    prismaMock.order_items.updateMany.mockImplementation(async () => {
      calls.push('stamp');
      return { count: 1 };
    });
    orderFlowMock.reconcileKitchenAfterDispatch.mockImplementation(async () => {
      calls.push('kitchen');
    });
    orderFlowMock.reconcileOrderFromDispatch.mockImplementation(async () => {
      calls.push('order');
    });

    await fire();

    expect(calls).toEqual(['stamp', 'kitchen', 'order']);
  });

  it('(r) despacho parcial: sólo sella las líneas que viajan en ESTA remisión', async () => {
    arrange(
      [
        { id: 11, product_id: 1, product_variant_id: null },
        { id: 12, product_id: 99, product_variant_id: null },
      ],
      // Queda una remisión confirmada sin entregar ⇒ la orden NO salió completa.
      [{ status: 'delivered' }, { status: 'confirmed' }],
    );

    await fire();

    const arg = prismaMock.order_items.updateMany.mock.calls[0][0];
    expect(arg.where.id.in).toEqual([11]);
  });

  it('(despacho rápido) parcial con el mismo plato repetido: la línea ya entregada no marca a la otra', async () => {
    // La 11 ya quedó sellada al despachar; sigue pendiente la 12, del mismo producto.
    arrange(
      [{ id: 12, product_id: 1, product_variant_id: null }],
      [{ status: 'delivered' }, { status: 'confirmed' }],
    );
    prismaMock.dispatch_notes.findFirst.mockResolvedValue({
      ...note,
      dispatch_note_items: [{ ...note.dispatch_note_items[0], sales_order_item_id: 11 }],
    });

    await fire();

    expect(prismaMock.order_items.updateMany).not.toHaveBeenCalled();
  });

  it('(C.2) logs only stamped lines without a kitchen ticket, not linked lines', async () => {
    arrange(
      [
        { id: 11, product_id: 1, product_variant_id: null },
        { id: 12, product_id: 99, product_variant_id: null },
      ],
      [{ status: 'delivered' }],
    );
    prismaMock.kitchen_ticket_items.findMany.mockResolvedValue([
      { order_item_id: 12 },
    ]);
    const warn = jest.spyOn((listener as any).logger, 'warn').mockImplementation(() => undefined);

    await fire();

    expect(prismaMock.order_items.findMany).toHaveBeenCalledWith({
      where: { id: { in: [11, 12] }, delivered_at: expect.any(Date) },
      select: { id: true },
    });
    expect(prismaMock.kitchen_ticket_items.findMany).toHaveBeenCalledWith({
      where: { order_item_id: { in: [11, 12] } },
      select: { order_item_id: true },
    });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('line(s) without kitchen ticket: 11'));
    expect(warn).not.toHaveBeenCalledWith(expect.stringContaining('without kitchen ticket: 11, 12'));
  });

  it('(C.2) does not log a no-ticket exception when no line won the stamp race', async () => {
    arrange([{ id: 11, product_id: 1, product_variant_id: null }], [{ status: 'delivered' }]);
    prismaMock.order_items.updateMany.mockResolvedValue({ count: 0 });
    const warn = jest.spyOn((listener as any).logger, 'warn').mockImplementation(() => undefined);

    await fire();

    expect(prismaMock.kitchen_ticket_items.findMany).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
  });

  it('(C.2) keeps the committed stamp and order reconciliation when audit lookup fails', async () => {
    arrange([{ id: 11, product_id: 1, product_variant_id: null }], [{ status: 'delivered' }]);
    prismaMock.kitchen_ticket_items.findMany.mockRejectedValue(new Error('audit lookup unavailable'));
    const warn = jest.spyOn((listener as any).logger, 'warn').mockImplementation(() => undefined);

    await fire();

    expect(prismaMock.order_items.updateMany).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('could not audit stamped lines'));
    expect(orderFlowMock.reconcileOrderFromDispatch).toHaveBeenCalledWith(7777, 100);
  });

  it('(s) nada pendiente: no escribe (idempotente ante re-disparo del evento)', async () => {
    arrange([], [{ status: 'delivered' }]);

    await fire();

    expect(prismaMock.order_items.updateMany).not.toHaveBeenCalled();
    // A replay still reconciles a previously stamped item if KDS failed.
    expect(orderFlowMock.reconcileKitchenAfterDispatch).toHaveBeenCalledWith(7777, 100);
    // El reconciliador sí corre igual: el estado de la orden no depende del sello.
    expect(orderFlowMock.reconcileOrderFromDispatch).toHaveBeenCalledWith(7777, 100);
  });

  it('(t) un fallo al sellar NO impide reconciliar el estado de la orden', async () => {
    arrange([{ id: 11, product_id: 1, product_variant_id: null }], [{ status: 'delivered' }]);
    prismaMock.order_items.updateMany.mockRejectedValue(new Error('db caída'));

    await expect(fire()).resolves.toBeUndefined();
    expect(orderFlowMock.reconcileOrderFromDispatch).toHaveBeenCalledWith(7777, 100);
  });
});

describe('DispatchNoteEventsListener — handleInvoiced → no fake payment on credit orders (B2)', () => {
  const build = (order: { remaining_balance: number; payment_form: string | null }) => {
    const prismaMock: any = {
      dispatch_notes: {
        findFirst: jest.fn().mockResolvedValue({
          id: 900, sales_order_id: null, order_id: 7777, dispatch_number: 'REM-1',
        }),
      },
      orders: { findFirst: jest.fn().mockResolvedValue(order) },
    };
    const orderFlowMock: any = {
      applyDispatchCodPayment: jest.fn().mockResolvedValue(undefined),
      reconcileOrderFromDispatch: jest.fn().mockResolvedValue(undefined),
    };
    const listener = new DispatchNoteEventsListener(
      prismaMock as unknown as StorePrismaService,
      {} as any, {} as any, undefined, undefined, undefined,
      orderFlowMock, { runInStoreContext: jest.fn() } as any,
    );
    return { listener, orderFlowMock };
  };
  const event: any = { dispatch_note_id: 900, dispatch_number: 'REM-1', store_id: 100 };

  it('credit order (payment_form 2): the shared helper decides (pure credit stays in cartera, COD invoiced on credit settles the AR — cod-auto-invoicing S6), order still reconciled', async () => {
    const { listener, orderFlowMock } = build({ remaining_balance: 500, payment_form: '2' });
    await listener.handleInvoiced(event);
    // Sin stopId: el helper sólo abona la cartera de una venta contra entrega
    // (ver order-flow.history.spec «B2» y «S6»); nunca finge un pago de contado.
    expect(orderFlowMock.applyDispatchCodPayment).toHaveBeenCalledWith(
      expect.not.objectContaining({ stopId: expect.anything() }),
    );
    expect(orderFlowMock.reconcileOrderFromDispatch).toHaveBeenCalledWith(7777, 100);
  });

  it('COD order with balance: unchanged, clears it with the dispatch_note key', async () => {
    const { listener, orderFlowMock } = build({ remaining_balance: 500, payment_form: '1' });
    await listener.handleInvoiced(event);
    expect(orderFlowMock.applyDispatchCodPayment).toHaveBeenCalledWith(
      expect.objectContaining({ amount: 500, correlationKey: 'dispatch_note:900' }),
    );
  });

  it('QUI-893 B3 — off-route invoice: the collection goes to the invoicer drawer (user from the event payload)', async () => {
    const { listener, orderFlowMock } = build({ remaining_balance: 500, payment_form: '1' });
    await listener.handleInvoiced({ ...event, user_id: 9, cod_cash_collection: true });
    expect(orderFlowMock.applyDispatchCodPayment).toHaveBeenCalledWith(
      expect.objectContaining({ amount: 500, cashUserId: 9, collectedByUserId: 9 }),
    );
  });

  it('QUI-893 B3 — without the off-route flag no drawer is named (route flow unchanged)', async () => {
    const { listener, orderFlowMock } = build({ remaining_balance: 500, payment_form: '1' });
    await listener.handleInvoiced({ ...event, user_id: 9, cod_cash_collection: false });
    expect(orderFlowMock.applyDispatchCodPayment).toHaveBeenCalledWith(
      expect.not.objectContaining({ cashUserId: expect.anything() }),
    );
  });
});

/**
 * QUI-1127 — customer_return lines marked `discard` (damaged goods written off
 * after a partial delivery) must NOT be restocked; the rest restock as before.
 */
describe('DispatchNoteEventsListener — handleReceived customer_return (QUI-1127 discard)', () => {
  let listener: DispatchNoteEventsListener;
  let prismaMock: any;
  let stockLevelManagerMock: any;

  const buildReturnNote = (items: any[], over: Record<string, any> = {}) => ({
    id: 901,
    dispatch_number: 'REM-901',
    store_id: 100,
    direction: 'inbound',
    subtype: 'customer_return',
    purchase_order_id: null,
    supplier_id: null,
    sales_order_id: null,
    order_id: null,
    from_location_id: null,
    to_location_id: 3,
    dispatch_location_id: 3,
    dispatch_note_items: items,
    ...over,
  });
  const item = (over: Record<string, any>) => ({
    id: 1,
    product_id: 71,
    product_variant_id: null,
    location_id: 3,
    dispatched_quantity: 1,
    unit_price: 50,
    return_disposition: null,
    disposition_reason: null,
    ...over,
  });
  const event = (note: any) => ({
    dispatch_note_id: note.id,
    dispatch_number: note.dispatch_number,
    store_id: note.store_id,
    direction: note.direction,
    subtype: note.subtype,
    supplier_id: null,
    related_dispatch_id: 900,
    from_location_id: null,
    to_location_id: note.to_location_id,
  });

  beforeEach(() => {
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    prismaMock = {
      dispatch_notes: { findFirst: jest.fn(), findMany: jest.fn().mockResolvedValue([]) },
      withoutScope: jest.fn(() => prismaMock),
      inventory_movements: { findMany: jest.fn().mockResolvedValue([]) },
      inventory_transactions: { findMany: jest.fn().mockResolvedValue([]) },
      stores: { findFirst: jest.fn().mockResolvedValue({ industries: ['retail'] }) },
      products: { findMany: jest.fn().mockResolvedValue([]) },
      recipes: { findMany: jest.fn().mockResolvedValue([]) },
      order_items: { findMany: jest.fn().mockResolvedValue([]) },
      orders: { findFirst: jest.fn().mockResolvedValue(null) },
      refund_items: { findMany: jest.fn().mockResolvedValue([]) },
      $transaction: jest.fn(async (cb: any) => cb(prismaMock)),
    };
    stockLevelManagerMock = {
      updateStock: jest.fn().mockResolvedValue({ cost_snapshot: null }),
    };
    listener = new DispatchNoteEventsListener(
      prismaMock as unknown as StorePrismaService,
      stockLevelManagerMock as unknown as StockLevelManager,
      {} as unknown as OrderStockCommitService,
    );
  });

  afterEach(() => jest.restoreAllMocks());

  it('restocks restock/legacy lines and skips discard lines', async () => {
    const note = buildReturnNote([
      item({ id: 1, product_id: 71, return_disposition: 'discard', disposition_reason: 'roto' }),
      item({ id: 2, product_id: 72, return_disposition: 'restock', dispatched_quantity: 2 }),
      item({ id: 3, product_id: 73, return_disposition: null }),
    ]);
    prismaMock.dispatch_notes.findFirst.mockResolvedValue(note);

    await listener.handleReceived(event(note));

    const restocked = stockLevelManagerMock.updateStock.mock.calls.map(
      (c: any[]) => [c[0].product_id, c[0].quantity_change, c[0].movement_type],
    );
    expect(restocked).toEqual([
      [72, 2, 'return'],
      [73, 1, 'return'],
    ]);
  });

  it('QUI-1376: un paquete devuelto vuelve en sus unidades', async () => {
    const note = buildReturnNote([item({ return_disposition: 'restock' })], {
      related_dispatch_id: 900,
    });
    prismaMock.dispatch_notes.findFirst
      .mockResolvedValueOnce(note)
      .mockResolvedValue({ order_id: 3000 });
    prismaMock.order_items.findMany.mockResolvedValue([
      { id: 1, product_id: 71, product_variant_id: null, quantity: 2, stock_units_consumed: 100 },
    ]);

    await listener.handleReceived(event(note));

    expect(stockLevelManagerMock.updateStock.mock.calls[0][0]).toMatchObject({
      product_id: 71,
      quantity_change: 50,
    });
  });

  it.each<[string, number | null, object]>([
    ['con pedido', 3000, { order_item_id: 1 }],
    ['sin pedido', null, {
      OR: [
        { notes: 'Despacho remisión #900' },
        { notes: { startsWith: 'Despacho remisión #900 ' } },
      ],
    }],
  ])('QUI-1419: vuelve al costo con el que salió, no al de hoy (%s)', async (_, order_id, sold) => {
    const note = buildReturnNote([item({ return_disposition: 'restock' })], {
      related_dispatch_id: 900,
    });
    prismaMock.dispatch_notes.findFirst
      .mockResolvedValueOnce(note)
      .mockResolvedValue({ order_id });
    prismaMock.order_items.findMany.mockResolvedValue([
      { id: 1, product_id: 71, product_variant_id: null, quantity: 1, stock_units_consumed: null },
    ]);
    prismaMock.inventory_transactions.findMany.mockResolvedValue([
      { quantity_change: -2, total_cost: 6000 },
    ]);

    await listener.handleReceived(event(note));

    expect(prismaMock.inventory_transactions.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ ...sold, product_id: 71 }) }),
    );
    expect(stockLevelManagerMock.updateStock.mock.calls[0][0]).toMatchObject({
      movement_unit_cost: 3000, restores_cost: true, quantity_change: 1,
    });
  });

  it.each([
    ['la sacó su remisión', 'Despacho remisión #900', [[{ dispatch_note_id: 900, cost: 3000 }]]],
    ['la sacó otra remisión del pedido', 'Despacho remisión #905', [[{ dispatch_note_id: 905, cost: 3000 }]]],
    ['se entregó sola, sin asiento de costo', 'Entrega de item de orden', []],
  ])('QUI-1419: si %s, avisa el costo de esa salida', async (_, notes, exits) => {
    const events = { emitAsync: jest.fn().mockResolvedValue([]) };
    listener = new DispatchNoteEventsListener(
      prismaMock as unknown as StorePrismaService,
      stockLevelManagerMock as unknown as StockLevelManager,
      {} as unknown as OrderStockCommitService,
      undefined,
      events as any,
    );
    stockLevelManagerMock.updateStock.mockResolvedValue({ cost_snapshot: { total_cost: 3000 } });
    prismaMock.stores.findUnique = jest.fn().mockResolvedValue({ organization_id: 1 });
    const note = buildReturnNote([item({ sales_order_item_id: 1 })], { related_dispatch_id: 900 });
    prismaMock.dispatch_notes.findFirst
      .mockResolvedValueOnce(note)
      .mockResolvedValue({ order_id: 3000 });
    prismaMock.order_items.findMany.mockResolvedValue([
      { id: 1, product_id: 71, product_variant_id: null, quantity: 1, stock_units_consumed: null, addons_consumed_at: null },
    ]);
    const out = {
      notes, product_id: 71, product_variant_id: null, order_item_id: 1,
      quantity_change: -1, total_cost: 3000,
    };
    prismaMock.inventory_transactions.findMany.mockImplementation(async ({ where }: any) =>
      where.OR && where.OR[0].notes !== notes ? [] : [out],
    );

    await listener.handleReceived(event(note));

    expect(stockLevelManagerMock.updateStock).toHaveBeenCalledTimes(1);
    const told = events.emitAsync.mock.calls.map(([, payload]: any[]) => payload);
    expect(told.map((payload) => payload.cost_exits)).toEqual(exits);
    expect(told.map((payload) => payload.total_cost)).toEqual(exits.map(() => 3000));
    // La nota no tiene índice: se busca solo en la organización de la tienda.
    const by_note = prismaMock.inventory_transactions.findMany.mock.calls
      .map(([query]: any[]) => query.where)
      .filter((where: any) => where.OR);
    expect(by_note.length).toBeGreaterThan(0);
    for (const where of by_note) expect(where).toMatchObject({ organization_id: 1 });
  });

  it('QUI-1376: un combo devuelto repone sus componentes, no el combo', async () => {
    const note = buildReturnNote([item({ return_disposition: 'restock' })]);
    prismaMock.dispatch_notes.findFirst.mockResolvedValue(note);
    prismaMock.products.findMany.mockResolvedValue([{ id: 71 }]);
    prismaMock.recipes.findMany.mockImplementation(async ({ where }: any) =>
      where.product_id.in.includes(71)
        ? [
            {
              product_id: 71,
              yield_quantity: 1,
              waste_percent: 0,
              items: [
                {
                  component_product_id: 80,
                  quantity: 6,
                  waste_percent: 0,
                  waste_mode: 'percent',
                  waste_absolute: 0,
                  component_product: {
                    id: 80,
                    name: 'Componente',
                    product_type: 'physical',
                    track_inventory: true,
                    is_combo: false,
                  },
                },
              ],
            },
          ]
        : [],
    );

    await listener.handleReceived(event(note));

    expect(
      stockLevelManagerMock.updateStock.mock.calls.map((c: any[]) => [
        c[0].product_id,
        c[0].quantity_change,
      ]),
    ).toEqual([[80, 6]]);
  });

  it('QUI-1376: si no se puede reponer, la recepción falla y se puede reintentar', async () => {
    const note = buildReturnNote([item({ return_disposition: 'restock' })]);
    prismaMock.dispatch_notes.findFirst.mockResolvedValue(note);
    stockLevelManagerMock.updateStock.mockRejectedValue(new Error('sin bodega'));

    await expect(listener.handleReceived(event(note))).rejects.toThrow('sin bodega');
  });

  it('a return whose lines are all discarded moves no stock', async () => {
    const note = buildReturnNote([
      item({ id: 1, return_disposition: 'discard', disposition_reason: 'roto' }),
    ]);
    prismaMock.dispatch_notes.findFirst.mockResolvedValue(note);

    await listener.handleReceived(event(note));

    expect(stockLevelManagerMock.updateStock).not.toHaveBeenCalled();
  });

  it('voiding a received partial return reverses only the restocked lines, never the discarded ones', async () => {
    const note = buildReturnNote(
      [
        item({ id: 1, product_id: 71, return_disposition: 'discard', disposition_reason: 'roto' }),
        item({ id: 2, product_id: 72, return_disposition: 'restock', dispatched_quantity: 2 }),
      ],
      {
        confirmed_at: new Date('2026-12-06T10:00:00Z'),
        // receive() stamps delivered_at on inbound notes → full reversal branch.
        delivered_at: new Date('2026-12-06T11:00:00Z'),
      },
    );
    prismaMock.dispatch_notes.findFirst.mockResolvedValue(note);
    // No previous VOID-REV, but the original return movement exists.
    prismaMock.inventory_movements.findFirst = jest.fn().mockResolvedValue(null);
    // QUI-1376 — a return received before the presentation fix put back 2 units
    // for 2 boxes: voiding takes out what that movement says.
    prismaMock.inventory_movements.findMany.mockResolvedValue([
      {
        id: 5,
        notes: `Customer return remisión #${note.id}`,
        product_id: 72,
        product_variant_id: null,
        to_location_id: 10,
        quantity: 2,
      },
    ]);
    prismaMock.dispatch_notes.findFirst.mockResolvedValue({ ...note, order_id: 7777 });
    prismaMock.order_items = {
      findMany: jest.fn().mockResolvedValue([
        { id: 1, product_id: 72, product_variant_id: null, quantity: 2, stock_units_consumed: 100 },
      ]),
    };
    const reconcileOrderFromDispatch = jest.fn();
    Object.assign(listener, { orderFlowService: { reconcileOrderFromDispatch } });

    await listener.handleVoided({
      dispatch_note_id: note.id,
      dispatch_number: note.dispatch_number,
      store_id: note.store_id,
      order_id: null,
      sales_order_id: null,
      void_reason: 'prueba',
    });

    const reversed = stockLevelManagerMock.updateStock.mock.calls.map(
      (c: any[]) => [c[0].product_id, c[0].quantity_change, c[0].movement_type],
    );
    expect(reversed).toEqual([[72, -2, 'stock_out']]);
    // Solo al anular puede volver la orden a preparación.
    expect(reconcileOrderFromDispatch).toHaveBeenCalledWith(7777, note.store_id, { note_voided: true });
  });

  /** QUI-1419 — el asiento lleva el día del hecho aunque se contabilice después. */
  describe('fecha del costo que se avisa a Contabilidad', () => {
    let events: { emit: jest.Mock };
    beforeEach(() => {
      events = { emit: jest.fn() };
      prismaMock.stores.findUnique = jest.fn().mockResolvedValue({ organization_id: 1 });
      stockLevelManagerMock.updateStock.mockResolvedValue({ cost_snapshot: { total_cost: 40 } });
      listener = new DispatchNoteEventsListener(
        prismaMock as unknown as StorePrismaService,
        stockLevelManagerMock as unknown as StockLevelManager,
        {} as unknown as OrderStockCommitService,
        undefined,
        events as any,
      );
    });
    const announced = (name: string) => events.emit.mock.calls.find(([event]) => event === name)?.[1];

    it('recibir: el momento en que entró', async () => {
      const note = buildReturnNote([item({ return_disposition: 'restock' })]);
      prismaMock.dispatch_notes.findFirst.mockResolvedValue(note);
      const before = Date.now();
      await listener.handleReceived(event(note));
      const { occurred_at } = announced('dispatch_note.accounting.received');
      expect(occurred_at.getTime()).toBeGreaterThanOrEqual(before);
      expect(occurred_at.getTime()).toBeLessThanOrEqual(Date.now());
    });

    it('recibir a medias y completar después: el día en que entró la mercancía', async () => {
      const note = buildReturnNote([item({ return_disposition: 'restock' })]);
      const created_at = new Date('2026-11-30T15:00:00Z');
      prismaMock.dispatch_notes.findFirst.mockResolvedValue(note);
      prismaMock.inventory_movements.findMany.mockResolvedValue([
        { id: 5, notes: `Customer return remisión #${note.id}`, created_at },
      ]);
      prismaMock.inventory_transactions.findMany.mockResolvedValue([
        { product_id: 71, product_variant_id: null, total_cost: 40 },
      ]);
      await listener.handleReceived(event(note));
      expect(announced('dispatch_note.accounting.received')).toMatchObject({ occurred_at: created_at });
    });

    it('anular: el momento en que se anuló', async () => {
      const voided_at = new Date('2026-11-30T15:00:00Z');
      const note = buildReturnNote([item({ return_disposition: 'restock' })], {
        delivered_at: new Date('2026-11-20T15:00:00Z'),
        voided_at,
      });
      prismaMock.dispatch_notes.findFirst.mockResolvedValue(note);
      prismaMock.inventory_movements.findFirst = jest.fn().mockResolvedValue(null);
      prismaMock.inventory_movements.findMany.mockResolvedValue([
        {
          id: 5, notes: `Customer return remisión #${note.id}`,
          product_id: 71, product_variant_id: null, to_location_id: 3, quantity: 1,
        },
      ]);
      await listener.handleVoided({
        dispatch_note_id: note.id, dispatch_number: note.dispatch_number, store_id: note.store_id,
        order_id: null, sales_order_id: null, void_reason: 'prueba',
      });
      expect(announced('dispatch_note.accounting.void')).toMatchObject({ occurred_at: voided_at });
      expect(announced('dispatch_note.accounting.void')).not.toHaveProperty('received_cost');
    });

    it('anular: avisa con qué costo había entrado, para deshacer solo lo que se cargó', async () => {
      const note = buildReturnNote([item({ return_disposition: 'restock' })], {
        delivered_at: new Date('2026-11-20T15:00:00Z'),
        voided_at: new Date('2026-11-30T15:00:00Z'),
      });
      prismaMock.dispatch_notes.findFirst.mockResolvedValue(note);
      prismaMock.inventory_movements.findFirst = jest.fn().mockResolvedValue(null);
      prismaMock.inventory_movements.findMany.mockResolvedValue([
        {
          id: 5, notes: `Customer return remisión #${note.id}`,
          product_id: 71, product_variant_id: null, to_location_id: 3, quantity: 1,
        },
      ]);
      prismaMock.inventory_transactions.findMany.mockResolvedValue([
        { product_id: 71, product_variant_id: null, total_cost: 30 },
      ]);
      await listener.handleVoided({
        dispatch_note_id: note.id, dispatch_number: note.dispatch_number, store_id: note.store_id,
        order_id: null, sales_order_id: null, void_reason: 'prueba',
      });
      expect(announced('dispatch_note.accounting.void')).toMatchObject({ total_cost: 40, received_cost: 30 });
    });
  });
});

/**
 * QUI-1127 fase 2 (Rafael, 7-dic) — a $0 replacement annexed to the ORIGINAL
 * order carries `order_id` only for traceability: the order must not react.
 */
describe('DispatchNoteEventsListener — reposición anexada a la orden original', () => {
  const REPLACEMENT = {
    id: 950,
    dispatch_number: 'REM-950',
    store_id: 100,
    status: 'delivered',
    subtype: 'customer_delivery',
    reason: 'replacement_shipment',
    related_dispatch_id: 920,
    sales_order_id: null,
    order_id: 7777,
    direction: 'outbound',
    dispatch_location_id: 10,
    dispatch_note_items: [
      { id: 1, product_id: 1, product_variant_id: null, location_id: 10, dispatched_quantity: 2, sales_order_item_id: null },
    ],
  };

  const build = (annexed: boolean) => {
    const prismaMock: any = {
      dispatch_notes: {
        findFirst: jest.fn().mockResolvedValue(REPLACEMENT),
        count: jest.fn().mockResolvedValue(annexed ? 1 : 0),
      },
      withoutScope: jest.fn(() => prismaMock),
      stock_reservations: { count: jest.fn().mockResolvedValue(0) },
      orders: { findFirst: jest.fn().mockResolvedValue({ remaining_balance: 500, payment_form: '1' }) },
      stores: { findUnique: jest.fn().mockResolvedValue({ organization_id: 1 }) },
    };
    const stockLevelManagerMock: any = { reserveStock: jest.fn().mockResolvedValue(undefined) };
    const orderStockCommitMock: any = {
      commitDispatchDelivery: jest.fn().mockResolvedValue({ totalCost: 3000, committedItemCount: 1 }),
    };
    const eventEmitter: any = { emit: jest.fn() };
    const orderFlowMock: any = {
      applyDispatchCodPayment: jest.fn().mockResolvedValue(undefined),
      reconcileOrderFromDispatch: jest.fn().mockResolvedValue(undefined),
      reconcileKitchenAfterDispatch: jest.fn().mockResolvedValue(undefined),
    };
    const runner: any = { runInStoreContext: jest.fn((_s: number, fn: () => unknown) => fn()) };
    const listener = new DispatchNoteEventsListener(
      prismaMock as unknown as StorePrismaService,
      stockLevelManagerMock,
      orderStockCommitMock,
      undefined,
      eventEmitter,
      undefined,
      orderFlowMock,
      runner,
    );
    return { listener, prismaMock, stockLevelManagerMock, orderStockCommitMock, eventEmitter, orderFlowMock };
  };
  const event: any = {
    dispatch_note_id: 950, dispatch_number: 'REM-950', store_id: 100,
    order_id: 7777, sales_order_id: null,
  };

  it('al confirmar reserva su propio stock como remisión suelta', async () => {
    const { listener, stockLevelManagerMock, prismaMock } = build(true);
    await listener.handleConfirmed(event);

    expect(prismaMock.dispatch_notes.count).toHaveBeenCalledWith({
      where: expect.objectContaining({ id: 950, reason: 'replacement_shipment' }),
    });
    expect(stockLevelManagerMock.reserveStock).toHaveBeenCalledWith(
      1, undefined, 10, 2, 'dispatch_note', 950, undefined, false, undefined, null,
    );
  });

  it('al entregar descuenta su stock y su costo sin tocar la orden', async () => {
    const { listener, orderStockCommitMock, orderFlowMock, eventEmitter } = build(true);
    await listener.handleDelivered(event);

    // stock commit on the standalone path: no order matcher, so it deducts
    // its own lines and returns the real cost for COGS.
    expect(orderStockCommitMock.commitDispatchDelivery).toHaveBeenCalledWith(
      expect.objectContaining({ id: 950, order_id: null }),
      expect.anything(),
    );
    expect(eventEmitter.emit).toHaveBeenCalledWith(
      'dispatch_note.accounting.cogs',
      expect.objectContaining({ dispatch_note_id: 950, total_cost: 3000 }),
    );
    expect(orderFlowMock.reconcileOrderFromDispatch).not.toHaveBeenCalled();
    expect(orderFlowMock.reconcileKitchenAfterDispatch).not.toHaveBeenCalled();
  });

  it('al facturar no cobra el saldo de la orden ni la reconcilia', async () => {
    const { listener, orderFlowMock } = build(true);
    await listener.handleInvoiced(event);

    expect(orderFlowMock.applyDispatchCodPayment).not.toHaveBeenCalled();
    expect(orderFlowMock.reconcileOrderFromDispatch).not.toHaveBeenCalled();
  });

  it('una remisión de reposición creada desde la orden (líneas de la orden) conserva sus efectos', async () => {
    const { listener, orderStockCommitMock, orderFlowMock } = build(false);
    await listener.handleDelivered(event);

    expect(orderStockCommitMock.commitDispatchDelivery).toHaveBeenCalledWith(
      expect.objectContaining({ id: 950, order_id: 7777 }),
      expect.anything(),
    );
    expect(orderFlowMock.reconcileOrderFromDispatch).toHaveBeenCalledWith(7777, 100);
  });

  it('una remisión de venta no consulta nada extra', async () => {
    const { listener, prismaMock } = build(true);
    prismaMock.dispatch_notes.findFirst.mockResolvedValue({ ...REPLACEMENT, reason: 'sale', related_dispatch_id: null });
    await listener.handleDelivered(event);
    expect(prismaMock.dispatch_notes.count).not.toHaveBeenCalled();
  });
});
