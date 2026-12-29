import { OrderFlowService } from './order-flow.service';
import { OrderFlowController } from './order-flow.controller';
import { TableSessionsController } from '../../tables/table-sessions.controller';
import { PERMISSIONS_KEY } from '../../../auth/decorators/permissions.decorator';
import {
  PARTIAL_DISPOSITION_ACTION,
  disposedLeavesFromAudits,
  netConsumedOfPartialDispositions,
} from '../../kitchen-fire/partial-disposition.util';

/**
 * QUI-1333 — cancelar solo N de las Q unidades de un ítem.
 *
 * Arnés en memoria: un `tx` que guarda la línea, la fila de cocina, los audits
 * y la cabecera de la orden, y el recálculo REAL de totales
 * (`recalcOrderTotalsFromActiveLinesInTx`), así lo que se verifica es el
 * total que vería el cajero, no llamadas sueltas.
 */
describe('OrderFlowService — cancelación parcial de unidades (QUI-1333)', () => {
  const ORDER_ID = 100;
  const ITEM_ID = 200;
  const OTHER_ID = 201;
  const STORE_ID = 4;
  const TICKET_ID = 70;
  const KTI_ID = 900;

  type Opts = {
    productType?: string;
    consumedAtFire?: boolean;
    kti?: { status: string; ticketStatus: string } | null;
    kitchenMode?: 'virtual' | 'physical' | 'hybrid';
    autoPrinted?: boolean;
    manualPrinted?: boolean;
    centralComanda?: { status: string; error_code: string | null; claim_id: string | null };
    deliveryOnly?: boolean;
    options?: Array<{ scope: string }>;
    weight?: number | null;
    stockUnits?: number | null;
    payments?: Array<{ state: string; amount: number }>;
    quantity?: number;
    /** QUI-1458 — costo guardado al entregarla; la entrega se deshizo. */
    reopenedCost?: number;
    /** QUI-892 — fila anterior de un reenvío `remake_dish`, viva en el KDS. */
    superseded?: { status: string } | null;
    /** r3 MAJOR-1 — descuentos que dependen de la cantidad. */
    lineDiscount?: number | null;
    orderDiscount?: number;
    couponId?: number | null;
    /** Montos de las filas `order_promotions` de la orden. */
    promotions?: number[];
  };

  const build = (o: Opts = {}) => {
    const quantity = o.quantity ?? 4;
    // Bandeja ×4: $25.000 c/u + IVA 19 % ($4.750 c/u). Otra línea: $10.000 + $1.900.
    const line: any = {
      id: ITEM_ID,
      order_id: ORDER_ID,
      product_id: 11,
      product_variant_id: null,
      product_name: 'Bandeja paisa',
      quantity,
      unit_price: 25000,
      price_unit_quantity: null,
      total_price: 25000 * quantity,
      discount_amount: o.lineDiscount ?? null,
      tax_amount_item: 4750,
      stock_units_consumed: o.stockUnits ?? null,
      weight: o.weight ?? null,
      refunded_qty: null,
      inventory_consumed_at_fire: o.consumedAtFire ?? false,
      inventory_committed: o.reopenedCost != null,
      products: { product_type: o.productType ?? 'physical' },
      cancelled_at: null,
      delivered_at: null,
      order_item_taxes: [{ id: 1, tax_amount: 4750 * quantity, tax_rate: 0.19 }],
      order_item_options: o.options ?? [{ scope: 'per_unit' }],
    };
    const other: any = {
      id: OTHER_ID,
      quantity: 1,
      total_price: 10000,
      tax_amount_item: 1900,
      cancelled_at: null,
      order_item_taxes: [{ id: 2, tax_amount: 1900 }],
    };
    const kti: any =
      o.kti === null || o.kti === undefined
        ? null
        : {
            id: KTI_ID,
            status: o.kti.status,
            quantity,
            cancelled_quantity: 0,
            kitchen_ticket_id: TICKET_ID,
            kitchen_ticket: { id: TICKET_ID, status: o.kti.ticketStatus },
          };
    const superseded: any = o.superseded
      ? {
          id: KTI_ID - 50,
          status: o.superseded.status,
          quantity,
          cancelled_quantity: 0,
          kitchen_ticket_id: TICKET_ID - 10,
        }
      : null;
    const audits: any[] = [];
    const header: any = { grand_total: 25000 * quantity + 4750 * quantity + 11900 };
    const payments = (o.payments ?? []).map((p) => ({ ...p, withheld_amount: 0 }));

    const tx: any = {
      $executeRaw: jest.fn().mockResolvedValue(1),
      refunds: { findMany: jest.fn().mockResolvedValue([]) },
      order_items: {
        findFirst: jest.fn(async ({ where }: any) => {
          if (where.id !== ITEM_ID) return null;
          return { ...line, kitchen_ticket_items: kti ? [kti] : [] };
        }),
        findMany: jest.fn(async () =>
          [line, other]
            .filter((l) => l.cancelled_at == null)
            .map((l) => ({
              total_price: l.total_price,
              tax_amount_item: l.tax_amount_item,
              quantity: l.quantity,
              weight: null,
              price_unit_quantity: null,
              order_item_taxes: l.order_item_taxes,
            })),
        ),
        update: jest.fn(async ({ data }: any) => {
          for (const [k, v] of Object.entries(data)) {
            if (k === 'updated_at') continue;
            line[k] = v != null && typeof v === 'object' && !(v instanceof Date) ? Number(v) : v;
          }
          return line;
        }),
      },
      order_item_taxes: {
        update: jest.fn(async ({ where, data }: any) => {
          const row = line.order_item_taxes.find((r: any) => r.id === where.id);
          row.tax_amount = Number(data.tax_amount);
          return row;
        }),
      },
      kitchen_ticket_items: {
        findFirst: jest.fn(async ({ where }: any = {}) => {
          const row = superseded && where?.id === superseded.id ? superseded : kti;
          return row
            ? { status: row.status, quantity: row.quantity, is_delivery_only: o.deliveryOnly ?? false }
            : null;
        }),
        findMany: jest.fn(async () =>
          superseded ? [{ id: superseded.id, kitchen_ticket_id: superseded.kitchen_ticket_id }] : [],
        ),
        update: jest.fn(async ({ where, data }: any) => {
          const row = superseded && where.id === superseded.id ? superseded : kti;
          row.quantity = data.quantity;
          row.cancelled_quantity += data.cancelled_quantity.increment;
          return row;
        }),
      },
      kitchen_tickets: {
        findFirst: jest.fn(async () => ({
          auto_printed_at: o.autoPrinted ? new Date() : null,
          manual_printed_at: o.manualPrinted ? new Date() : null,
        })),
      },
      // QUI-1484: `comanda` = la imprimió el servidor; sin ella, la pantalla.
      kitchen_print_tasks: {
        findFirst: jest.fn(async () => o.centralComanda ?? null),
        createMany: jest.fn(async () => ({ count: 1 })),
      },
      store_settings: {
        findFirst: jest.fn(async () => ({
          settings: { restaurant: { kitchen_mode: o.kitchenMode ?? 'virtual' } },
        })),
      },
      audit_logs: {
        create: jest.fn(async ({ data }: any) => {
          audits.push(data);
          return { id: 5500 + audits.length };
        }),
      },
      orders: {
        update: jest.fn(async ({ data }: any) => {
          header.grand_total = Number(data.grand_total);
          header.subtotal = Number(data.subtotal_amount);
          header.tax = Number(data.tax_amount);
          return header;
        }),
        findFirst: jest.fn(async () => ({
          grand_total: header.grand_total,
          payments,
          refunds: [],
          discount_amount: o.orderDiscount ?? 0,
          coupon_id: o.couponId ?? null,
          // Emula el `where: { discount_amount: { gt: 0 } }` del select.
          order_promotions: (o.promotions ?? [])
            .filter((amount) => amount > 0)
            .map((amount) => ({ discount_amount: amount })),
        })),
      },
      invoices: { findFirst: jest.fn().mockResolvedValue(null) },
      order_events: {
        findMany: jest.fn(async () =>
          o.reopenedCost != null
            ? [{ event_type: 'item_delivered', payload: { stock_cost: o.reopenedCost } }]
            : [],
        ),
      },
      // La sacó su propia entrega: la venta, sin cerrar, todavía no asentó su costo.
      inventory_transactions: {
        findMany: jest.fn(async () =>
          o.reopenedCost != null
            ? [{ id: 1, notes: 'Entrega de item de orden', quantity_change: -quantity, total_cost: o.reopenedCost }]
            : [],
        ),
      },
    };

    // Consumo del ticket: 400 g de arroz ($4.000) y 4 presas ($20.000), neto de
    // las disposiciones parciales ya registradas (mismo util que cocina).
    const consumedRows = [
      { organization_id: 1, product_id: 501, product_variant_id: null, quantity_change: -400, unit_cost: 10, total_cost: 4000 },
      { organization_id: 1, product_id: 502, product_variant_id: null, quantity_change: -4, unit_cost: 5000, total_cost: 20000 },
    ];
    const kds = {
      cancelTicketItemInTx: jest.fn().mockResolvedValue('updated'),
      emitTicketCancelledEvent: jest.fn(),
      emitTicketUpdatedEvent: jest.fn().mockResolvedValue(undefined),
      findTicketConsumedLeaves: jest.fn(async () =>
        netConsumedOfPartialDispositions(
          consumedRows,
          disposedLeavesFromAudits(
            audits.filter((a) => a.action === PARTIAL_DISPOSITION_ACTION),
          ),
        ),
      ),
    };
    const stock = {
      releaseReservationQuantity: jest.fn().mockResolvedValue(0),
      getDefaultLocationForProduct: jest.fn().mockResolvedValue(9),
      updateStock: jest.fn().mockResolvedValue(undefined),
    };
    tx.inventory_cost_layers = { create: jest.fn().mockResolvedValue({}) };
    const history = { record: jest.fn().mockResolvedValue({ id: 1 }) };
    const prisma: any = {
      ...tx,
      $transaction: jest.fn(async (fn: any) => fn(tx)),
    };
    const service = new OrderFlowService(
      prisma, {} as any, {} as any, {} as any, {} as any,
      stock as any, {} as any, {} as any, {} as any,
      kds as any,
      undefined, undefined, undefined, undefined, undefined,
      history as any,
    );
    const order = {
      id: ORDER_ID,
      store_id: STORE_ID,
      state: 'processing',
      payments,
      shipping_cost: 0,
      discount_amount: 0,
      tip_amount: 0,
      stores: { organization_id: 1 },
    };
    jest.spyOn(service as any, 'getOrder').mockImplementation(async () => ({
      ...order,
      grand_total: header.grand_total,
    }));
    jest.spyOn(service, 'assertOrderItemsCancellableInTx').mockResolvedValue(undefined);
    jest.spyOn(service, 'assertNoCreditAbono').mockResolvedValue(undefined);
    jest.spyOn(service as any, 'syncPendingCodAmountInTx').mockResolvedValue(undefined);
    jest.spyOn(service as any, 'syncOrderDeliveryAfterItemChange').mockResolvedValue(undefined);
    return { service, tx, line, kti, superseded, audits, header, kds, stock, history };
  };

  const cancel = (
    ctx: ReturnType<typeof build>,
    quantity: number | undefined,
    expected: number | undefined,
    extra: { type?: any; allowPartialPayment?: boolean } = {},
  ) =>
    ctx.service.cancelOrderItem(ORDER_ID, ITEM_ID, 'Error al tomar el pedido', extra.type, {
      allowPartialPayment: extra.allowPartialPayment ?? true,
      quantity,
      expectedQuantity: expected,
    });

  it('4 → cancelo 2: la línea queda en 2 y el total baja exactamente 2 unidades con su impuesto', async () => {
    const ctx = build();
    const before = ctx.header.grand_total; // 100.000 + 19.000 + 11.900
    const result: any = await cancel(ctx, 2, 4);

    expect(ctx.line.quantity).toBe(2);
    expect(ctx.line.total_price).toBe(50000);
    expect(ctx.line.order_item_taxes[0].tax_amount).toBe(9500);
    expect(ctx.line.cancelled_at).toBeNull();
    expect(before - ctx.header.grand_total).toBe(2 * (25000 + 4750));
    expect(ctx.header.grand_total).toBe(50000 + 9500 + 11900);
    expect(ctx.header.tax).toBe(9500 + 1900);
    // Sin cocina no hay comanda de corrección.
    expect(result.kitchen_correction_document_ids).toBeUndefined();
  });

  it('r3 MAJOR-1 · con promoción, cupón o descuento la parcial se rechaza sin tocar nada', async () => {
    const cases: Opts[] = [
      { lineDiscount: 4000 }, // promo de producto / descuento de línea
      { orderDiscount: 5000 }, // descuento de cabecera
      { couponId: 7, orderDiscount: 3000 }, // cupón con dinero (cae en la cabecera)
      { promotions: [2500] }, // promoción automática registrada en order_promotions
    ];
    for (const opts of cases) {
      const ctx = build(opts);
      await expect(cancel(ctx, 2, 4)).rejects.toMatchObject({
        errorCode: 'ORD_ITEM_PARTIAL_CANCEL_001',
        message: expect.stringMatching(/promoción o descuento; la cancelación parcial no está disponible/),
      });
      expect(ctx.line.quantity).toBe(4);
      expect(ctx.tx.order_items.update).not.toHaveBeenCalled();
      expect(ctx.tx.kitchen_ticket_items.update).not.toHaveBeenCalled();
      expect(ctx.stock.releaseReservationQuantity).not.toHaveBeenCalled();
    }
  });

  it('r3 MAJOR-1 · con promoción «Cancelar todas» sigue disponible (flujo de siempre)', async () => {
    const ctx = build({ lineDiscount: 4000, promotions: [2500] });
    await cancel(ctx, 4, 4);
    expect(ctx.line.cancelled_at).toBeInstanceOf(Date);
  });

  it('r4 MINOR-1 · un cupón o una promoción de $0 no bloquea la parcial (mismo criterio que el front)', async () => {
    const ctx = build({ couponId: 7, orderDiscount: 0, promotions: [0] });
    await cancel(ctx, 2, 4);
    expect(ctx.line.quantity).toBe(2);
    expect(ctx.tx.order_items.update).toHaveBeenCalled();
    expect(ctx.line.cancelled_at).toBeNull();
  });

  it('libera la reserva solo de las unidades canceladas (línea sin disparar)', async () => {
    const ctx = build();
    await cancel(ctx, 2, 4);
    expect(ctx.stock.releaseReservationQuantity).toHaveBeenCalledTimes(1);
    expect(ctx.stock.releaseReservationQuantity).toHaveBeenCalledWith(
      'order', ORDER_ID, 11, undefined, 2, 'cancelled', ctx.tx,
    );
  });

  it('QUI-1458 — entrega deshecha: vuelven solo las unidades canceladas y su costo sale de la venta', async () => {
    const ctx = build({ reopenedCost: 2400 });
    await cancel(ctx, 1, 4);
    expect(ctx.line.quantity).toBe(3);
    expect(ctx.stock.updateStock).toHaveBeenCalledTimes(1);
    expect(ctx.stock.updateStock).toHaveBeenCalledWith(
      expect.objectContaining({ product_id: 11, quantity_change: 1, movement_type: 'return' }),
      ctx.tx,
    );
    expect(ctx.stock.releaseReservationQuantity).not.toHaveBeenCalled();
    const cancelled = ctx.history.record.mock.calls
      .map((args: any[]) => args[1])
      .find((event: any) => event.type === 'item_cancelled');
    expect(cancelled.payload.stock_cost).toBe(-600);
  });

  it('respeta stock_units_consumed (paquetes): libera la parte proporcional', async () => {
    const ctx = build({ stockUnits: 24 }); // 4 sixpacks = 24 unidades de stock
    await cancel(ctx, 1, 4);
    expect(ctx.line.stock_units_consumed).toBe(18);
    expect(ctx.stock.releaseReservationQuantity.mock.calls[0][4]).toBe(6);
  });

  it('las adiciones por unidad siguen a la cantidad (no se tocan sus filas)', async () => {
    const ctx = build({ options: [{ scope: 'per_unit' }] });
    await cancel(ctx, 2, 4);
    expect(ctx.line.quantity).toBe(2);
    // El reparto del importe de línea ya incluye las adiciones por unidad.
    expect(ctx.line.total_price).toBe(50000);
  });

  it('plato en cocina (ticket pendiente): la comanda queda en 2 con «−2», se devuelven solo 2/4 de los insumos y avisa al KDS', async () => {
    const ctx = build({
      productType: 'prepared',
      consumedAtFire: true,
      kti: { status: 'pending', ticketStatus: 'pending' },
    });
    await cancel(ctx, 2, 4);

    expect(ctx.kti.quantity).toBe(2);
    expect(ctx.kti.cancelled_quantity).toBe(2);
    // Reuso automático (ticket pendiente) de la mitad de lo consumido.
    const returned = ctx.stock.updateStock.mock.calls.map((c: any[]) => [c[0].product_id, c[0].quantity_change]);
    expect(returned).toEqual([[501, 200], [502, 2]]);
    // Lo consumido al disparar no tiene reserva que liberar.
    expect(ctx.stock.releaseReservationQuantity).not.toHaveBeenCalled();
    const audit = ctx.audits.find((a) => a.action === PARTIAL_DISPOSITION_ACTION);
    expect(audit.metadata).toMatchObject({
      order_item_id: ITEM_ID, ticket_id: TICKET_ID, destination: 'reuse',
      units_cancelled: 2, units_before: 4,
    });
    expect(ctx.kds.emitTicketUpdatedEvent).toHaveBeenCalledWith(TICKET_ID);
  });

  it('reclasificación contable post-commit con el audit parcial como origen propio', async () => {
    const ctx = build({
      productType: 'prepared',
      consumedAtFire: true,
      kti: { status: 'pending', ticketStatus: 'pending' },
    });
    const accounting = { onPreparedDishDisposition: jest.fn().mockResolvedValue({ id: 1 }) };
    (ctx.service as any).autoEntryService = accounting;
    await cancel(ctx, 2, 4);
    expect(accounting.onPreparedDishDisposition).toHaveBeenCalledWith(expect.objectContaining({
      order_item_id: ITEM_ID,
      disposition: 'reuse',
      total_cost: 2000 + 10000,
      partial_disposition_id: 5501,
    }));
  });

  it('una segunda parcial y la cancelación final nunca devuelven más de lo consumido', async () => {
    const ctx = build({
      productType: 'prepared',
      consumedAtFire: true,
      kti: { status: 'pending', ticketStatus: 'pending' },
    });
    await cancel(ctx, 2, 4); // 200 g + 2 presas
    await cancel(ctx, 1, 2); // 100 g + 1 presa (sobre lo que queda)
    const rest = await ctx.kds.findTicketConsumedLeaves();
    expect(rest.map((r: any) => [r.product_id, r.quantity_change])).toEqual([[501, -100], [502, -1]]);
    const total = ctx.stock.updateStock.mock.calls.reduce(
      (acc: Record<number, number>, c: any[]) => ({ ...acc, [c[0].product_id]: (acc[c[0].product_id] ?? 0) + c[0].quantity_change }),
      {},
    );
    expect(total).toEqual({ 501: 300, 502: 3 });
    expect(ctx.kti.cancelled_quantity).toBe(3);
    expect(ctx.line.quantity).toBe(1);
  });

  it('plato en preparación: exige elegir reuso/merma, y con merma no devuelve insumos', async () => {
    const ctx = build({
      productType: 'prepared',
      consumedAtFire: true,
      kti: { status: 'in_preparation', ticketStatus: 'in_preparation' },
    });
    await expect(cancel(ctx, 2, 4)).rejects.toMatchObject({ errorCode: 'TABLE_SESSION_ADD_ITEMS_INVALID' });
    expect(ctx.line.quantity).toBe(4);

    await cancel(ctx, 2, 4, { type: 'after_fire_waste' });
    expect(ctx.line.quantity).toBe(2);
    expect(ctx.stock.updateStock).not.toHaveBeenCalled();
    expect(ctx.audits[0].metadata.destination).toBe('waste');
    expect(ctx.audits[0].metadata.leaves).toHaveLength(2);
  });

  it('cocina cambió de estado entre la lectura y la escritura → no cancela nada', async () => {
    const ctx = build({
      productType: 'prepared',
      consumedAtFire: true,
      kti: { status: 'pending', ticketStatus: 'pending' },
    });
    ctx.tx.kitchen_ticket_items.findFirst.mockResolvedValueOnce({ status: 'in_preparation', quantity: 4 });
    await expect(cancel(ctx, 2, 4)).rejects.toMatchObject({ errorCode: 'TABLE_SESSION_ADD_ITEMS_INVALID' });
    expect(ctx.tx.order_items.update).not.toHaveBeenCalled();
  });

  it('comanda de corrección: híbrida ya impresa o física sí; virtual o híbrida sin imprimir no', async () => {
    const kti = { status: 'pending', ticketStatus: 'pending' };
    const hybridPrinted = build({ kti, kitchenMode: 'hybrid', autoPrinted: true });
    expect(((await cancel(hybridPrinted, 1, 4)) as any).kitchen_correction_document_ids).toEqual([`${TICKET_ID}:correction:${KTI_ID}:1:4`]);

    const physical = build({ kti, kitchenMode: 'physical' });
    expect(((await cancel(physical, 1, 4)) as any).kitchen_correction_document_ids).toEqual([`${TICKET_ID}:correction:${KTI_ID}:1:4`]);

    const virtual = build({ kti, kitchenMode: 'virtual' });
    expect(((await cancel(virtual, 1, 4)) as any).kitchen_correction_document_ids).toBeUndefined();

    const hybridNotPrinted = build({ kti, kitchenMode: 'hybrid', autoPrinted: false });
    expect(((await cancel(hybridNotPrinted, 1, 4)) as any).kitchen_correction_document_ids).toBeUndefined();
  });

  it('QUI-1484 · si la comanda la imprimió el servidor, la corrección también: la pantalla no imprime', async () => {
    const ctx = build({
      kti: { status: 'pending', ticketStatus: 'pending' },
      kitchenMode: 'physical',
      centralComanda: { status: 'printed', error_code: null, claim_id: null },
    });
    expect(((await cancel(ctx, 1, 4)) as any).kitchen_correction_document_ids).toBeUndefined();
    expect(ctx.tx.kitchen_print_tasks.createMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: [expect.objectContaining({ kind: 'correction', document_id: `${TICKET_ID}:correction:${KTI_ID}:1:4` })],
      }),
    );
  });

  it('MINOR-4 · híbrida con la comanda impresa a mano («Imprimir comanda») también recibe la corrección', async () => {
    const kti = { status: 'pending', ticketStatus: 'pending' };
    const manual = build({ kti, kitchenMode: 'hybrid', autoPrinted: false, manualPrinted: true });
    expect(((await cancel(manual, 1, 4)) as any).kitchen_correction_document_ids).toEqual([
      `${TICKET_ID}:correction:${KTI_ID}:1:4`,
    ]);
    expect(manual.tx.kitchen_tickets.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ select: { auto_printed_at: true, manual_printed_at: true } }),
    );
  });

  it('NIT · una fila «Por entregar» (is_delivery_only) no genera comanda de corrección, ni en física', async () => {
    const ctx = build({ kti: { status: 'pending', ticketStatus: 'pending' }, kitchenMode: 'physical', deliveryOnly: true });
    const view: any = await cancel(ctx, 1, 4);
    expect(view.kitchen_correction_document_ids).toBeUndefined();
    // El KDS igual baja la fila.
    expect(ctx.kti.quantity).toBe(3);
  });

  it('M1 · la segunda corrección lleva solo lo cancelado esa vez, no el acumulado del KDS', async () => {
    const ctx = build({ kti: { status: 'pending', ticketStatus: 'pending' }, kitchenMode: 'physical' });
    expect(((await cancel(ctx, 1, 4)) as any).kitchen_correction_document_ids).toEqual([
      `${TICKET_ID}:correction:${KTI_ID}:1:4`,
    ]);
    expect(((await cancel(ctx, 2, 3)) as any).kitchen_correction_document_ids).toEqual([
      `${TICKET_ID}:correction:${KTI_ID}:2:3`,
    ]);
    // El KDS sigue mostrando el acumulado «−3 canceladas».
    expect(ctx.kti.cancelled_quantity).toBe(3);
    expect(ctx.kti.quantity).toBe(1);
  });

  it('N1 · el aviso a la atención lleva las unidades canceladas en una parcial', async () => {
    const ctx = build();
    const emit = jest.fn();
    (ctx.service as any).eventEmitter = { emit };
    await cancel(ctx, 2, 4);
    expect(emit).toHaveBeenCalledWith(
      'order.item_cancelled',
      expect.objectContaining({ order_id: ORDER_ID, order_item_id: ITEM_ID, units_cancelled: 2 }),
    );
  });

  it('M2 · tras 4 → 3 → 1 la línea cuadra con unit_price × unidades y su IVA con round2(base × 19 %)', async () => {
    const ctx = build();
    await cancel(ctx, 1, 4);
    await cancel(ctx, 2, 3);
    expect(ctx.line.quantity).toBe(1);
    expect(ctx.line.total_price).toBe(25000);
    expect(ctx.line.order_item_taxes[0].tax_amount).toBe(4750);
  });

  it('QUI-892 · la fila superada por un remake que sigue viva en el KDS también baja, sin tocar más insumos', async () => {
    const ctx = build({
      productType: 'prepared',
      consumedAtFire: true,
      kti: { status: 'pending', ticketStatus: 'pending' },
      superseded: { status: 'ready' },
    });
    await cancel(ctx, 1, 4);
    expect(ctx.kti.quantity).toBe(3);
    expect(ctx.superseded.quantity).toBe(3);
    expect(ctx.superseded.cancelled_quantity).toBe(1);
    // Los insumos se disponen una sola vez, sobre el ticket vigente.
    const readTickets = ctx.kds.findTicketConsumedLeaves.mock.calls.map((c: any[]) => c[1]);
    expect(readTickets.length).toBeGreaterThan(0);
    expect(readTickets.every((id: number) => id === TICKET_ID)).toBe(true);
    expect(ctx.audits.filter((a) => a.action === PARTIAL_DISPOSITION_ACTION)).toHaveLength(1);
    expect(ctx.kds.emitTicketUpdatedEvent).toHaveBeenCalledWith(TICKET_ID);
    expect(ctx.kds.emitTicketUpdatedEvent).toHaveBeenCalledWith(TICKET_ID - 10);
  });

  it('historial: quién y cuándo los pone el evento; registra parcial, cantidades y motivo', async () => {
    const ctx = build();
    await cancel(ctx, 2, 4);
    expect(ctx.history.record).toHaveBeenCalledWith(ctx.tx, expect.objectContaining({
      orderId: ORDER_ID,
      type: 'item_cancelled',
      orderItemId: ITEM_ID,
      payload: expect.objectContaining({
        reason: 'Error al tomar el pedido',
        partial: true,
        quantity_before: 4,
        quantity_cancelled: 2,
        quantity_after: 2,
      }),
    }));
    // QUI-1311 — lo que salió de la línea (2 de 4 a $25.000 + 19 %).
    const [, event] = ctx.history.record.mock.calls[0];
    expect(event.payload).toMatchObject({ total_price_cancelled: 50000, tax_cancelled: 9500 });
  });

  it('«Cancelar todas» (cantidad = total) usa el flujo de siempre: ítem cancelado', async () => {
    const ctx = build();
    const full = jest.spyOn(ctx.service, 'cancelOrderItemInTx');
    const partial = jest.spyOn(ctx.service, 'cancelOrderItemUnitsInTx');
    await cancel(ctx, 4, 4);
    expect(partial).not.toHaveBeenCalled();
    expect(full).toHaveBeenCalledTimes(1);
    expect(ctx.line.cancelled_at).toBeInstanceOf(Date);
    expect(ctx.line.quantity).toBe(4);
  });

  it('ítem de 1 unidad o sin cantidad: flujo de siempre, sin pasos extra', async () => {
    const one = build({ quantity: 1 });
    const partial = jest.spyOn(one.service, 'cancelOrderItemUnitsInTx');
    await cancel(one, undefined, undefined);
    expect(partial).not.toHaveBeenCalled();
    expect(one.line.cancelled_at).toBeInstanceOf(Date);
  });

  it('idempotencia: doble clic con la misma cantidad vista cancela una sola vez', async () => {
    const ctx = build();
    const first: any = await cancel(ctx, 2, 4);
    const second: any = await cancel(ctx, 2, 4); // la línea ya tiene 2, no 4
    expect(first.item_cancel_stale).toBeUndefined();
    // La segunda no hizo nada: el cliente lo sabe y no anuncia otro éxito.
    expect(second.item_cancel_stale).toBe(true);
    expect(ctx.line.quantity).toBe(2);
    expect(ctx.tx.order_items.update).toHaveBeenCalledTimes(1);
    expect(ctx.history.record).toHaveBeenCalledTimes(1);
  });

  it('idempotencia bajo el lock: si la línea cambió dentro de la tx no escribe nada', async () => {
    const ctx = build();
    const effects = await ctx.service.cancelOrderItemUnitsInTx(ctx.tx, {
      order: { id: ORDER_ID, store_id: STORE_ID, payments: [], stores: { organization_id: 1 } },
      orderItemId: ITEM_ID,
      units: 1,
      expectedQuantity: 3,
      reason: 'motivo',
    });
    expect(effects.alreadyCancelled).toBe(true);
    expect(effects.stale).toBe(true);
    expect(ctx.tx.order_items.update).not.toHaveBeenCalled();
  });

  it('«Cancelar todas» con una cantidad vista que ya cambió no cancela la línea', async () => {
    const ctx = build();
    ctx.line.quantity = 2; // otro equipo ya canceló 2
    const view: any = await cancel(ctx, 4, 4);
    expect(ctx.line.cancelled_at).toBeNull();
    expect(view.item_cancel_stale).toBe(true);
  });

  it('parcial sin la cantidad vista se rechaza (un reintento cancelaría de más)', async () => {
    const ctx = build();
    await expect(cancel(ctx, 2, undefined)).rejects.toMatchObject({
      errorCode: 'ORD_ITEM_PARTIAL_CANCEL_QTY_001',
    });
  });

  it('ítem pagado: aplica la regla actual solo por lo cancelado (cabe → sigue; sobrepagado → reembolso)', async () => {
    // Pagado 60.000 de 130.900: tras cancelar 2 quedan 71.400 → cabe.
    const fits = build({ payments: [{ state: 'succeeded', amount: 60000 }] });
    await cancel(fits, 2, 4);
    expect(fits.header.grand_total).toBe(71400);

    // Pagado 100.000: tras cancelar 2 quedarían 71.400 → se rechaza (reembolso).
    const over = build({ payments: [{ state: 'succeeded', amount: 100000 }] });
    await expect(cancel(over, 2, 4)).rejects.toMatchObject({ errorCode: 'ORD_ITEM_CANCEL_PAID_001' });
    // N2: el mensaje habla de las unidades, no del ítem entero.
    const again = build({ payments: [{ state: 'succeeded', amount: 100000 }] });
    await expect(cancel(again, 2, 4)).rejects.toThrow(/sin estas unidades/);
  });

  it('bloqueos del parcial: producto por peso o adición por línea', async () => {
    const perLine = build({ options: [{ scope: 'per_line' }] });
    await expect(cancel(perLine, 2, 4)).rejects.toMatchObject({ errorCode: 'ORD_ITEM_PARTIAL_CANCEL_001' });
    const weighed = build({ weight: 1.5 });
    await expect(cancel(weighed, 2, 4)).rejects.toMatchObject({ errorCode: 'ORD_ITEM_PARTIAL_CANCEL_001' });
    expect(weighed.tx.order_items.update).not.toHaveBeenCalled();
  });

  it('motivo obligatorio, igual que hoy', async () => {
    const ctx = build();
    await expect(
      ctx.service.cancelOrderItem(ORDER_ID, ITEM_ID, 'x', undefined, { quantity: 2, expectedQuantity: 4 }),
    ).rejects.toMatchObject({ errorCode: 'TABLE_SESSION_ADD_ITEMS_INVALID' });
    expect(ctx.line.quantity).toBe(4);
  });

  it('permisos: los mismos endpoints y permisos de cancelar un ítem hoy', () => {
    expect(Reflect.getMetadata(PERMISSIONS_KEY, OrderFlowController.prototype.cancelOrderItem)).toEqual([
      'store:orders:order_flow:create',
    ]);
    expect(Reflect.getMetadata(PERMISSIONS_KEY, TableSessionsController.prototype.cancelOrderItem)).toEqual([
      'store:table_sessions:update',
    ]);
  });

  it('el controlador de la orden pasa cantidad y cantidad vista al seam', async () => {
    const orderFlowService = { cancelOrderItem: jest.fn().mockResolvedValue({ id: ORDER_ID }) };
    const responseService = { success: jest.fn((d: any) => d) };
    const controller = new OrderFlowController(
      orderFlowService as any, {} as any, {} as any, {} as any, responseService as any, {} as any, {} as any,
    );
    await controller.cancelOrderItem(ORDER_ID, ITEM_ID, {
      reason: 'motivo', quantity: 2, expected_quantity: 4,
    } as any);
    expect(orderFlowService.cancelOrderItem).toHaveBeenCalledWith(ORDER_ID, ITEM_ID, 'motivo', undefined, {
      allowPartialPayment: true, quantity: 2, expectedQuantity: 4,
    });
  });
});
