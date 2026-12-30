import { VendixHttpException, ErrorCodes } from '@common/errors';
import { RequestContextService } from '@common/context/request-context.service';
import { OrderItemChangesService } from './order-item-changes.service';
import { OrdersService } from '../orders.service';
import { PriceResolverService } from '../../products/services/price-resolver.service';
import { PRODUCT_COUPON_CASES, burger, productCouponValidation } from '../../../../testing/product-coupon.fixture';
import { splitLineForPartialCancel } from '../order-flow/utils/partial-cancel.util';
import { claimLoyaltyRewardInTx } from '../../loyalty/rewards/loyalty-reward-claim.util';

jest.mock('../../loyalty/rewards/loyalty-reward-claim.util', () => ({
  ...jest.requireActual('../../loyalty/rewards/loyalty-reward-claim.util'),
  claimLoyaltyRewardInTx: jest.fn().mockResolvedValue(true),
}));

const ORDER_ID = 100;
const VERSION = '2026-10-25T10:00:00.000Z';

const mkLine = (id: number, over: Record<string, any> = {}) => ({
  id,
  order_id: ORDER_ID,
  product_id: 10 + id,
  product_variant_id: null,
  product_name: `Producto ${id}`,
  variant_sku: null,
  quantity: 2,
  unit_price: 10,
  final_unit_price: 11,
  price_unit_quantity: null,
  applied_price_tier_id: null,
  total_price: 20,
  discount_amount: null,
  weight: null,
  stock_units_consumed: null,
  inventory_consumed_at_fire: false,
  delivered_at: null,
  cancelled_at: null,
  notes: 'sin sal',
  skip_kds: true,
  cost_price: 3,
  products: { id: 10 + id, name: `Producto ${id}`, product_type: 'physical', track_inventory: false },
  product_variants: null,
  order_item_taxes: [
    { id: id * 100, tax_rate_id: 1, tax_name: 'IVA', tax_rate: 0.1, tax_amount: 2, tax_type: 'iva', is_compound: false, is_inclusive: false },
  ],
  kitchen_ticket_items: [],
  ...over,
});

const build = (lines: any[], orderOver: Record<string, any> = {}, emitter?: any) => {
  const order = {
    id: ORDER_ID,
    store_id: 4,
    state: 'created',
    order_number: 'ORD-1',
    updated_at: new Date(VERSION),
    created_at: new Date('2026-10-20T10:00:00.000Z'),
    subtotal_amount: lines.reduce((s, l) => s + Number(l.total_price), 0),
    discount_amount: 0,
    tax_amount: lines.length * 2,
    tip_amount: 5,
    tip_type: 'fixed',
    tip_value: 5,
    shipping_cost: 0,
    grand_total: 100,
    coupon_code: null,
    active_financial_split_id: null,
    stores: { id: 4, organization_id: 1, industries: ['restaurant'] },
    payments: [],
    table_sessions: [],
    order_promotions: [],
    coupon_id: null,
    customer_id: 7,
    ...orderOver,
  };
  const db: any = {
    orders: { findFirst: jest.fn().mockResolvedValue(order), update: jest.fn() },
    order_events: { findMany: jest.fn().mockResolvedValue([]) },
    store_settings: { findFirst: jest.fn().mockResolvedValue(null) },
    workflow_definitions: { findFirst: jest.fn().mockResolvedValue(null) },
    order_items: {
      findMany: jest.fn().mockResolvedValue(lines),
      update: jest.fn().mockResolvedValue({}),
      create: jest.fn().mockResolvedValue({ id: 900 }),
      delete: jest.fn(),
      deleteMany: jest.fn(),
    },
    order_item_taxes: { update: jest.fn().mockResolvedValue({}), deleteMany: jest.fn() },
    products: {
      findMany: jest.fn().mockResolvedValue([]),
      findUnique: jest.fn().mockImplementation(async ({ where }: any) => ({
        id: where.id, name: 'P', product_type: 'prepared', product_variants: [],
      })),
    },
    product_variants: { findMany: jest.fn().mockResolvedValue([]) },
    product_tax_assignments: { findMany: jest.fn().mockResolvedValue([]) },
    stock_reservations: { count: jest.fn().mockResolvedValue(0) },
    stores: { findUnique: jest.fn().mockResolvedValue({ industries: order.stores.industries }) },
    stock_levels: { findMany: jest.fn().mockResolvedValue([]) },
    inventory_transactions: { findMany: jest.fn().mockResolvedValue([]) },
    product_categories: { findMany: jest.fn().mockResolvedValue([]) },
    coupon_uses: { findFirst: jest.fn().mockResolvedValue(null), update: jest.fn().mockResolvedValue({}) },
    promotions: { findMany: jest.fn().mockResolvedValue([{ id: 1, name: 'Promo X' }, { id: 2, name: 'Promo Y' }]) },
    price_tiers: { findMany: jest.fn().mockResolvedValue([]) },
    product_price_tier_assignments: { findMany: jest.fn().mockResolvedValue([]) },
    product_price_tier_overrides: { findMany: jest.fn().mockResolvedValue([]) },
    order_promotions: {
      deleteMany: jest.fn().mockResolvedValue({}),
      updateMany: jest.fn().mockResolvedValue({}),
      createMany: jest.fn().mockResolvedValue({}),
    },
  };
  db.$transaction = jest.fn(async (fn: any) => fn(db));

  const callOrder: string[] = [];
  const orderFlow = {
    getOrderItemCancelBlock: jest.fn().mockReturnValue(null),
    assertOrderItemsCancellableInTx: jest.fn().mockResolvedValue(undefined),
    classifyOrderItemCancellation: jest.fn().mockResolvedValue({
      blocked: null,
      requiresCancellationType: false,
      wasFired: false,
      preparedFired: false,
      resolvedType: 'before_fire',
    }),
    cancelOrderItemInTx: jest.fn().mockImplementation(async (_tx: any, p: any) => {
      callOrder.push('cancel');
      return { orderItemId: p.orderItemId, alreadyCancelled: false };
    }),
    runOrderItemCancelEffectsAfterCommit: jest.fn().mockImplementation(async () => {
      callOrder.push('effects');
    }),
    getOrder: jest.fn().mockResolvedValue(order),
    recalcOrderTotalsFromActiveLinesInTx: jest.fn().mockResolvedValue(undefined),
    syncOrderDeliveryAfterItemChange: jest.fn().mockResolvedValue(undefined),
  };
  // Kernel REAL del editor (helpers puros del prototipo, sin dependencias).
  const realOrders: any = Object.create(OrdersService.prototype);
  const ordersService = {
    preservePersistedOrderLine: realOrders.preservePersistedOrderLine.bind(realOrders),
    applyGrossDiscountToPlannedLines: realOrders.applyGrossDiscountToPlannedLines.bind(realOrders),
    grossOfPlannedLines: realOrders.grossOfPlannedLines.bind(realOrders),
    toOrderItemTaxesCreate: realOrders.toOrderItemTaxesCreate.bind(realOrders),
    assertSaleVatAllowed: jest.fn().mockResolvedValue(undefined),
    assertTableOrderEditable: jest.fn().mockResolvedValue(undefined),
    findOne: jest.fn().mockResolvedValue({ id: ORDER_ID }),
  };
  const kitchen = {
    prepareFireContext: jest.fn().mockResolvedValue({ firedItemIds: [900] }),
    fireOrderItemsInTx: jest.fn().mockResolvedValue({ ticketId: 1, ticketIds: [1], firedItemSnapshots: [], cogsTotal: 0, consumedLineCount: 0 }),
    emitKitchenFiredAfterCommit: jest.fn().mockResolvedValue({ kitchen_ticket_id: 1, kitchen_ticket_ids: [1] }),
    previewIngredientShortfall: jest.fn().mockResolvedValue({ allowIngredientOveruse: true, shortages: [] }),
    // QUI-1278: con la entrega por KDS en «No» no se envía nada.
    sendDeliveryLinesInTx: jest.fn().mockResolvedValue({ createdTicketIds: [], joinedTicketIds: [], orderItemIds: [] }),
    emitDeliveryTicketsAfterCommit: jest.fn().mockResolvedValue(undefined),
  };
  const promotionEngine = { quoteDiscounts: jest.fn().mockResolvedValue({ total_discount: 0, order_promotions_snapshot: [] }) };
  const coupons = { validate: jest.fn().mockResolvedValue({ coupon_id: 1, discount_amount: 10 }) };
  const stockLevel = {
    releaseReservationQuantity: jest.fn().mockResolvedValue(0),
    reserveStock: jest.fn(),
    getDefaultLocationForProduct: jest.fn(),
  };
  const validator = {
    resolveEffectiveTracking: jest.fn((p: any, v?: any) => v?.track_inventory_override ?? p.track_inventory),
    resolveInventoryPolicy: jest.fn().mockResolvedValue({ allowOversell: false }),
    findInsufficientLines: jest.fn().mockResolvedValue([]),
    assertLinesAvailable: jest.fn().mockResolvedValue([]),
  };
  const allocator = {
    allocateForLine: jest.fn().mockResolvedValue({ slices: [{ location_id: 1, quantity: 1 }], shortfall: 0, available: 99 }),
    absorbShortfall: jest.fn(),
  };
  const sse = { pushOrderEvent: jest.fn() };
  const audit = { logCustom: jest.fn().mockResolvedValue(undefined) };

  const service = new OrderItemChangesService(
    db, orderFlow as any, ordersService as any, kitchen as any,
    stockLevel as any, validator as any, allocator as any, sse as any, audit as any,
    promotionEngine as any, coupons as any, new PriceResolverService(), emitter,
  );
  return { service, db, orderFlow, kitchen, stockLevel, sse, validator, callOrder, order, promotionEngine, coupons, allocator, ordersService };
};

// apply exige la version del preview (`updated_at|huella`): se obtiene del propio preview.
const applyV = async (ctx: any, dto: any) =>
  ctx.service.apply(ORDER_ID, {
    ...dto,
    expected_version: (await ctx.service.preview(ORDER_ID, dto)).version,
  });

describe('OrderItemChangesService (QUI-650)', () => {
  beforeEach(() => {
    jest.spyOn(RequestContextService, 'getContext').mockReturnValue({ store_id: 4, user_id: 9 } as any);
  });
  afterEach(() => jest.restoreAllMocks());

  describe('QUI-1311 — orden sin ítems activos', () => {
    const NEW_ID = 901;
    const UNPAID = { state: 'shipped', payments: [] };
    const emptied = (over: Record<string, any> = {}, refunds?: any[], invoice: any = null) => {
      const ctx = build(
        [
          mkLine(1, { cancelled_at: new Date() }),
          mkLine(2, { refunded_qty: 2, delivered_at: new Date() }),
        ],
        {
          state: 'refunded',
          tip_amount: 0,
          discount_amount: 5,
          payments: [{ id: 70, state: 'refunded', amount: 100, withheld_amount: 0, transaction_id: null }],
          ...over,
        },
      );
      ctx.db.refunds = {
        findMany: jest.fn().mockResolvedValue(refunds ?? [{ state: 'completed', amount: 100, payment_id: 70 }]),
      };
      ctx.db.lodging_folios = { findFirst: jest.fn().mockResolvedValue(null) };
      ctx.db.invoices = { findMany: jest.fn().mockResolvedValue(invoice ? [invoice] : []) };
      ctx.db.dispatch_notes = { findFirst: jest.fn().mockResolvedValue(null) };
      ctx.db.service_sessions = { findFirst: jest.fn().mockResolvedValue(null) };
      ctx.db.table_sessions = { findFirst: jest.fn().mockResolvedValue(null) };
      // Base mínima con dos órdenes: la nueva existe desde que se crea.
      const links: any[] = [];
      ctx.db.order_events = { findMany: jest.fn(async () => [...links]) };
      const fresh = { ...ctx.order, id: NEW_ID, state: 'created', payments: [], discount_amount: 0, order_number: 'POS-9' };
      ctx.db.orders.findFirst.mockImplementation(async ({ where }: any) => (where.id === NEW_ID ? fresh : ctx.order));
      const lines = ctx.db.order_items.findMany.getMockImplementation();
      ctx.db.order_items.findMany.mockImplementation(async (args: any) =>
        args.where?.order_id === NEW_ID ? [] : lines(args),
      );
      ctx.ordersService.findOne.mockImplementation(async (id: number) => ({ id }));
      (ctx.orderFlow as any).announceTableOrder = jest.fn().mockResolvedValue(undefined);
      (ctx.orderFlow as any).createContinuationOrderInTx = jest.fn(async () => {
        links.push({ payload: { to_order_id: NEW_ID, to_order_number: 'POS-9' } });
        return { id: NEW_ID, order_number: 'POS-9' };
      });
      ctx.db.products.findMany.mockResolvedValue([
        {
          id: 50, name: 'Limonada', product_type: 'physical', is_sellable: true, state: 'active',
          base_price: 40, track_inventory: false, product_variants: [], price_unit_quantity: null,
        },
      ]);
      (ctx.orderFlow as any).reopenEmptiedOrderInTx = jest.fn().mockResolvedValue(undefined);
      // El estado y el pago la rechazarían: así llega una orden ya reembolsada.
      ctx.orderFlow.assertOrderItemsCancellableInTx.mockRejectedValue(
        new VendixHttpException(ErrorCodes.TABLE_SESSION_ITEM_NOT_REMOVABLE, 'x', {
          reason: 'terminal_state', state: 'refunded',
        }),
      );
      return ctx;
    };
    const dto = { add: [{ product_id: 50, quantity: 1 }] };

    it('sin dinero: agrega el producto a la misma orden y la reabre una vez, antes de crear la línea', async () => {
      const ctx = emptied(UNPAID, []);
      const preview = await ctx.service.preview(ORDER_ID, dto);
      expect(preview.can_apply).toBe(true);
      expect(preview.totals.before).toMatchObject({ subtotal: 0, discount: 0 });
      expect(preview.totals.after.subtotal).toBe(40);

      const result: any = await applyV(ctx, dto);
      const reopen = (ctx.orderFlow as any).reopenEmptiedOrderInTx;
      expect(reopen).toHaveBeenCalledTimes(1);
      expect(ctx.db.order_items.create).toHaveBeenCalledTimes(1);
      expect(ctx.db.order_items.create.mock.calls[0][0].data.order_id).toBe(ORDER_ID);
      expect(reopen.mock.invocationCallOrder[0]).toBeLessThan(
        ctx.db.order_items.create.mock.invocationCallOrder[0],
      );
      expect((ctx.orderFlow as any).createContinuationOrderInTx).not.toHaveBeenCalled();
      expect(result.new_order).toBeUndefined();
    });

    it('con dinero: ver el resumen no crea nada; guardar agrega los productos a una orden nueva', async () => {
      const ctx = emptied({ shipping_cost: 12 });
      const create = (ctx.orderFlow as any).createContinuationOrderInTx;
      const preview = await ctx.service.preview(ORDER_ID, dto);
      expect(create).not.toHaveBeenCalled();
      expect(preview.totals.after).toMatchObject({ subtotal: 40, discount: 0, shipping: 0, grand_total: 40 });
      expect(preview.warnings.join(' ')).toContain('orden nueva');

      const result: any = await ctx.service.apply(ORDER_ID, { ...dto, expected_version: preview.version });
      expect(result).toMatchObject({ order: { id: NEW_ID }, new_order: { id: NEW_ID, order_number: 'POS-9' } });
      expect(ctx.db.order_items.create.mock.calls[0][0].data.order_id).toBe(NEW_ID);
      expect((ctx.orderFlow as any).recalcOrderTotalsFromActiveLinesInTx.mock.calls.map((c: any) => c[2])).toEqual([NEW_ID]);
      expect((ctx.orderFlow as any).reopenEmptiedOrderInTx).not.toHaveBeenCalled();
      expect(ctx.db.orders.update).not.toHaveBeenCalled();
    });

    it.each([['pending_payment', 'pending'], ['created', 'cancelled']])(
      'orden en %s con un cobro en línea %s: sigue en una orden nueva y no toca ese cobro',
      async (state, paymentState) => {
        const ctx = emptied({
          state,
          payments: [{
            id: 70, state: paymentState, amount: 100, withheld_amount: 0, transaction_id: null,
            store_payment_method: { system_payment_method: { type: 'wompi', processing_mode: 'ONLINE' } },
          }],
        }, []);
        const result: any = await applyV(ctx, dto);
        expect(result.new_order).toMatchObject({ id: NEW_ID });
        expect((ctx.orderFlow as any).reopenEmptiedOrderInTx).not.toHaveBeenCalled();
        expect(ctx.db.order_items.create.mock.calls[0][0].data.order_id).toBe(NEW_ID);
        expect(ctx.db.orders.update).not.toHaveBeenCalled();
      },
    );

    it('doble clic o reintento: una sola orden nueva, sin repetir productos', async () => {
      const ctx = emptied();
      const { version } = await ctx.service.preview(ORDER_ID, dto);
      const save = () => ctx.service.apply(ORDER_ID, { ...dto, expected_version: version });
      // El bloqueo de la orden anterior pone los dos guardados en fila.
      let lock: Promise<unknown> = Promise.resolve();
      ctx.db.$transaction.mockImplementation((fn: any) => {
        const turn = lock.then(() => fn(ctx.db));
        lock = turn.catch(() => undefined);
        return turn;
      });
      const [first, second]: any[] = await Promise.all([save(), save()]);
      expect((ctx.orderFlow as any).createContinuationOrderInTx).toHaveBeenCalledTimes(1);
      expect(ctx.db.order_items.create).toHaveBeenCalledTimes(1);
      expect(first.new_order.id).toBe(NEW_ID);
      expect(second).toEqual({ order: { id: NEW_ID }, already_continued: true });
    });

    it('con dinero sin devolver o devolución en curso no agrega nada', async () => {
      await expect(
        emptied({}, [{ state: 'completed', amount: 90, payment_id: 70 }]).service.preview(ORDER_ID, dto),
      ).rejects.toMatchObject({ errorCode: 'ORD_EMPTIED_MONEY_RETAINED_001' });
      await expect(
        emptied({}, [{ state: 'pending_approval', amount: 100, payment_id: 70 }]).service.preview(ORDER_ID, dto),
      ).rejects.toMatchObject({ errorCode: 'ORD_EMPTIED_REFUND_PENDING_001' });
    });

    it.each(['pending_payment', 'created', 'draft'])('una venta a crédito vaciada en «%s» no se reabre: su deuda no seguiría al total nuevo', async (state) => {
      const ctx = emptied({ state, payment_form: '2', total_paid: 0, payments: [] }, []);
      const blocked = { errorCode: 'ORD_EMPTIED_CREDIT_001' };
      await expect(ctx.service.preview(ORDER_ID, dto)).rejects.toMatchObject(blocked);
      await expect(
        ctx.service.apply(ORDER_ID, { ...dto, expected_version: VERSION }),
      ).rejects.toMatchObject(blocked);
      expect((ctx.orderFlow as any).reopenEmptiedOrderInTx).not.toHaveBeenCalled();
      expect((ctx.orderFlow as any).createContinuationOrderInTx).not.toHaveBeenCalled();
    });

    it('una orden facturada conserva su bloqueo', async () => {
      await expect(
        emptied(UNPAID, [], { id: 1, status: 'accepted' }).service.preview(ORDER_ID, dto),
      ).rejects.toMatchObject({ errorCode: 'ORD_INVOICED_LOCKED_001' });
    });

    it('con una factura en borrador el guardado rechaza con ese motivo, no con uno genérico', async () => {
      await expect(
        emptied(UNPAID, [], { status: 'draft' }).service.preview(ORDER_ID, dto),
      ).rejects.toMatchObject({ errorCode: 'ORD_EMPTIED_DRAFT_INVOICE_001' });
    });

    it('con una remisión sin entregar no se vuelve a abrir', async () => {
      const ctx = emptied(UNPAID, []);
      ctx.db.dispatch_notes.findFirst.mockResolvedValue({ id: 5 });
      await expect(ctx.service.preview(ORDER_ID, dto)).rejects.toMatchObject({
        errorCode: 'ORD_EMPTIED_DISPATCH_PENDING_001',
      });
    });

    it('con una atención de estación abierta no se crea la orden nueva', async () => {
      const ctx = emptied();
      ctx.db.service_sessions.findFirst.mockResolvedValue({ id: 5 });
      await expect(
        ctx.service.apply(ORDER_ID, { ...dto, expected_version: VERSION }),
      ).rejects.toMatchObject({ errorCode: 'ORD_EMPTIED_SERVICE_SESSION_001' });
      expect((ctx.orderFlow as any).createContinuationOrderInTx).not.toHaveBeenCalled();
    });

    it('una orden terminal con ítems vigentes sigue sin poder modificarse', async () => {
      const ctx = emptied();
      ctx.db.order_items.findMany.mockResolvedValue([mkLine(1)]);
      await expect(
        ctx.service.apply(ORDER_ID, { ...dto, expected_version: VERSION }),
      ).rejects.toMatchObject({ errorCode: ErrorCodes.TABLE_SESSION_ITEM_NOT_REMOVABLE.code });
      await expect(ctx.service.preview(ORDER_ID, dto)).rejects.toMatchObject({
        errorCode: 'ORD_EDIT_NOT_ALLOWED_001',
      });
    });
  });

  it('QUI-1397: con dinero devuelto que quedó como descuento no se recalcula el pedido', async () => {
    const { service, db } = build([mkLine(1)], { refunds: [{ id: 900 }] });
    await expect(
      service.preview(ORDER_ID, { update: [{ order_item_id: 1, quantity: 2 }] }),
    ).rejects.toMatchObject({ errorCode: ErrorCodes.ORD_EDIT_NOT_ALLOWED_001.code });
    expect(db.order_items.update).not.toHaveBeenCalled();
  });

  it('QUI-995) tras aplicar re-sincroniza las órdenes de producción de la venta (post-commit)', async () => {
    const emitter = { emitAsync: jest.fn().mockResolvedValue([]) };
    const { service } = build([mkLine(1)], {}, emitter);
    await applyV({ service }, { update: [{ order_item_id: 1, quantity: 3 }] });
    expect(emitter.emitAsync).toHaveBeenCalledWith('production.sale_sync', { order_id: ORDER_ID });
  });

  it('a/b) update toca solo la línea editada y solo sus campos permitidos', async () => {
    const lines = [mkLine(1), mkLine(2), mkLine(3)];
    const { service, db, orderFlow } = build(lines);
    await applyV({ service }, { update: [{ order_item_id: 1, quantity: 3 }] });

    expect(db.order_items.update).toHaveBeenCalledTimes(1);
    const arg = db.order_items.update.mock.calls[0][0];
    expect(arg.where).toEqual({ id: 1 });
    const allowed = ['quantity', 'total_price', 'tax_amount_item', 'discount_amount', 'stock_units_consumed', 'updated_at'];
    expect(Object.keys(arg.data).every((k) => allowed.includes(k))).toBe(true);
    expect(arg.data.quantity).toBe(3);
    expect(Number(arg.data.total_price)).toBe(30);
    for (const forbidden of ['skip_kds', 'cost_price', 'notes', 'tip_amount', 'product_name', 'unit_price']) {
      expect(arg.data).not.toHaveProperty(forbidden);
    }
    // impuesto de la línea escalado, y solo el suyo
    expect(db.order_item_taxes.update).toHaveBeenCalledTimes(1);
    expect(db.order_item_taxes.update.mock.calls[0][0].where).toEqual({ id: 100 });
    expect(Number(db.order_item_taxes.update.mock.calls[0][0].data.tax_amount)).toBe(3);
    expect(db.order_items.create).not.toHaveBeenCalled();
    expect(db.order_items.delete).not.toHaveBeenCalled();
    expect(db.order_items.deleteMany).not.toHaveBeenCalled();
    expect(db.orders.update).not.toHaveBeenCalled(); // propina fija: la cabecera la toca solo el recalc
    expect(orderFlow.recalcOrderTotalsFromActiveLinesInTx).toHaveBeenCalledTimes(1);
  });

  it('c) remove de una línea en cocina: skipTotalsRecalc + efectos post-commit; preview con comanda', async () => {
    const fired = mkLine(1, {
      inventory_consumed_at_fire: true,
      products: { id: 11, name: 'Pizza', product_type: 'prepared', track_inventory: false },
      kitchen_ticket_items: [{ id: 5, status: 'pending', kitchen_ticket_id: 7, kitchen_ticket: { id: 7, status: 'pending', daily_number: 12 } }],
    });
    const ctx = build([fired, mkLine(2)]);
    ctx.orderFlow.classifyOrderItemCancellation.mockResolvedValue({
      blocked: null, requiresCancellationType: false, wasFired: true, preparedFired: true, resolvedType: 'after_fire_reused',
    });
    const preview = await ctx.service.preview(ORDER_ID, { remove: [{ order_item_id: 1 }] });
    const line = preview.lines[0];
    expect(line.kitchen_effect).toBe('cancel_ticket_item');
    expect(line.messages.join(' ')).toContain('comanda #12');
    expect(line.stock_effect).toBe('ingredients_reused');
    expect(preview.can_apply).toBe(true);

    await applyV(ctx, { remove: [{ order_item_id: 1 }], reason: 'cliente se arrepintió'});
    expect(ctx.orderFlow.cancelOrderItemInTx).toHaveBeenCalledWith(
      ctx.db,
      expect.objectContaining({ orderItemId: 1, reason: 'cliente se arrepintió', skipTotalsRecalc: true }),
    );
    expect(ctx.orderFlow.runOrderItemCancelEffectsAfterCommit).toHaveBeenCalledTimes(1);
    expect(ctx.callOrder).toEqual(['cancel', 'effects']);
    expect(ctx.db.order_items.deleteMany).not.toHaveBeenCalled();
  });

  it('QUI-761) remove de una línea con comanda vencida: kitchen_status=expired (no none) y misma comanda', async () => {
    const expired = mkLine(1, {
      inventory_consumed_at_fire: true,
      products: { id: 11, name: 'Pizza', product_type: 'prepared', track_inventory: false },
      kitchen_ticket_items: [{ id: 5, status: 'expired', kitchen_ticket_id: 7, kitchen_ticket: { id: 7, status: 'expired', daily_number: 12 } }],
    });
    const ctx = build([expired, mkLine(2)]);
    ctx.orderFlow.classifyOrderItemCancellation.mockResolvedValue({
      blocked: null, requiresCancellationType: true, wasFired: true, preparedFired: true, resolvedType: null,
    });
    const preview = await ctx.service.preview(ORDER_ID, { remove: [{ order_item_id: 1 }] });
    const line = preview.lines[0];
    expect(line.kitchen_status).toBe('expired');
    expect(line.kitchen_ticket_number).toBe(12);
  });

  it('d) reducir una línea disparada: blocked en preview y lanza en apply sin escribir', async () => {
    const fired = mkLine(1, { inventory_consumed_at_fire: true });
    const ctx = build([fired]);
    const preview = await ctx.service.preview(ORDER_ID, { update: [{ order_item_id: 1, quantity: 1 }] });
    expect(preview.lines[0].blocked).toBe(true);
    expect(preview.lines[0].blocked_reason).toContain('Ya está en cocina: no se puede reducir');
    expect(preview.can_apply).toBe(false);

    await expect(
      applyV(ctx, { update: [{ order_item_id: 1, quantity: 1 }]}),
    ).rejects.toBeInstanceOf(VendixHttpException);
    expect(ctx.db.order_items.update).not.toHaveBeenCalled();
    expect(ctx.sse.pushOrderEvent).not.toHaveBeenCalled();
  });

  it('e) versión distinta -> ORD_EDIT_INVALID_STATE_001 sin escrituras', async () => {
    const ctx = build([mkLine(1)]);
    await expect(
      ctx.service.apply(ORDER_ID, { update: [{ order_item_id: 1, quantity: 5 }], expected_version: '2020-01-01T00:00:00.000Z' }),
    ).rejects.toMatchObject({ errorCode: ErrorCodes.ORD_EDIT_INVALID_STATE_001.code });
    expect(ctx.db.order_items.update).not.toHaveBeenCalled();
    expect(ctx.db.order_items.create).not.toHaveBeenCalled();
    expect(ctx.orderFlow.cancelOrderItemInTx).not.toHaveBeenCalled();
    expect(ctx.orderFlow.recalcOrderTotalsFromActiveLinesInTx).not.toHaveBeenCalled();
  });

  it('f) add de un producto prepared en restaurante dispara a cocina dentro de la tx', async () => {
    const ctx = build([mkLine(1)]);
    ctx.db.products.findMany.mockResolvedValue([
      {
        id: 50, name: 'Pizza', base_price: 10000, is_on_sale: false, sale_price: null,
        is_sellable: true, state: 'active', product_type: 'prepared', track_inventory: false,
        price_unit_quantity: null, product_variants: [],
      },
    ]);
    const preview = await ctx.service.preview(ORDER_ID, { add: [{ product_id: 50, quantity: 1 }] });
    expect(preview.lines[0].kitchen_effect).toBe('fire');
    expect(preview.lines[0].messages).toContain('Irá a cocina al guardar');

    await applyV(ctx, { add: [{ product_id: 50, quantity: 1 }]});
    expect(ctx.db.order_items.create).toHaveBeenCalledTimes(1);
    expect(ctx.kitchen.prepareFireContext).toHaveBeenCalledWith(ORDER_ID, [900], ctx.db);
    expect(ctx.kitchen.fireOrderItemsInTx).toHaveBeenCalledWith(ctx.db, 4, expect.anything());
    expect(ctx.kitchen.emitKitchenFiredAfterCommit).toHaveBeenCalledTimes(1);
  });

  const producibleRow = {
    id: 51, name: 'Torta', base_price: 10000, is_on_sale: false, sale_price: null,
    is_sellable: true, state: 'active', product_type: 'prepared', track_inventory: true,
    is_batch_produced: true, _count: { recipes: 1 },
    price_unit_quantity: null, product_variants: [],
  };

  it('QUI-999: add de un producible sin stock va a Producción: sin fire, skip_kds=true y destino persistido', async () => {
    const ctx = build([mkLine(1)]);
    ctx.db.products.findMany.mockResolvedValue([producibleRow]);
    await applyV(ctx, { add: [{ product_id: 51, quantity: 1 }] });
    expect(ctx.db.order_items.create).toHaveBeenCalledTimes(1);
    expect(ctx.db.order_items.create.mock.calls[0][0].data).toEqual(
      expect.objectContaining({ skip_kds: true, fulfillment_destination: 'production' }),
    );
    expect(ctx.kitchen.fireOrderItemsInTx).not.toHaveBeenCalled();
    expect(ctx.stockLevel.reserveStock).not.toHaveBeenCalled();
  });

  it('QUI-999: add de un producible con stock sale del stock (defecto) y no va a cocina', async () => {
    const ctx = build([mkLine(1)]);
    ctx.db.products.findMany.mockResolvedValue([producibleRow]);
    ctx.db.stock_levels.findMany.mockResolvedValue([
      { product_id: 51, product_variant_id: null, quantity_available: 5 },
    ]);
    await applyV(ctx, { add: [{ product_id: 51, quantity: 1 }] });
    expect(ctx.db.order_items.create.mock.calls[0][0].data).toEqual(
      expect.objectContaining({ skip_kds: true, fulfillment_destination: 'stock' }),
    );
    expect(ctx.kitchen.fireOrderItemsInTx).not.toHaveBeenCalled();
  });

  it('B4: add with the cashier choice "production" on a producible with stock persists production and skips reserve', async () => {
    const ctx = build([mkLine(1)]);
    ctx.db.products.findMany.mockResolvedValue([producibleRow]);
    ctx.db.stock_levels.findMany.mockResolvedValue([
      { product_id: 51, product_variant_id: null, quantity_available: 5 },
    ]);
    await applyV(ctx, {
      add: [{ product_id: 51, quantity: 1, fulfillment_destination: 'production' }],
    });
    expect(ctx.db.order_items.create.mock.calls[0][0].data).toEqual(
      expect.objectContaining({ skip_kds: true, fulfillment_destination: 'production' }),
    );
    expect(ctx.stockLevel.reserveStock).not.toHaveBeenCalled();
  });

  it('QUI-999: tienda no restaurante conserva la línea de hoy (sin destino, skip_kds=false)', async () => {
    const ctx = build([mkLine(1)], { stores: { id: 4, organization_id: 1, industries: ['retail'] } });
    ctx.db.products.findMany.mockResolvedValue([{ ...producibleRow, product_type: 'physical' }]);
    await applyV(ctx, { add: [{ product_id: 51, quantity: 1 }] });
    const data = ctx.db.order_items.create.mock.calls[0][0].data;
    expect(data.skip_kds).toBe(false);
    expect(data).not.toHaveProperty('fulfillment_destination');
    expect(ctx.db.stock_levels.findMany).not.toHaveBeenCalled();
  });

  describe('QUI-1507 — bajar una bebida que ya salió en la comanda física', () => {
    const soda = (over: Record<string, any> = {}) =>
      mkLine(1, {
        quantity: 3, total_price: 30, skip_kds: false,
        products: { id: 11, name: 'Gaseosa', product_type: 'physical', track_inventory: false, paper_delivery: true },
        ...over,
      });
    const lower = async (o: { mode?: string; task?: any; printed?: boolean } = {}) => {
      const emitter = { emit: jest.fn() };
      const ctx = build([soda()], {}, emitter);
      ctx.db.store_settings.findFirst.mockResolvedValue({
        settings: { restaurant: { kitchen_mode: 'physical', paper_delivery_mode: o.mode ?? 'selected' } },
      });
      ctx.db.stores.findFirst = jest.fn().mockResolvedValue({ industries: ['restaurant'] });
      ctx.db.order_events.findMany.mockImplementation(async ({ where }: any) =>
        o.printed !== false && where?.event_type?.in?.includes('kitchen_fired')
          ? [{
              event_type: 'kitchen_fired', order_item_id: null,
              payload: {
                ticket_ids: [90],
                paper_items: [{ order_item_id: 1, product_id: 11, product_variant_id: null, quantity: 3 }],
              },
            }]
          : [],
      );
      ctx.db.kitchen_print_tasks = {
        findMany: jest.fn().mockResolvedValue(o.task ? [{ kitchen_ticket_id: 90, ...o.task }] : []),
        findFirst: jest.fn().mockResolvedValue(o.task ?? null),
        createMany: jest.fn().mockResolvedValue({ count: 1 }),
      };
      const result: any = await applyV(ctx, { update: [{ order_item_id: 1, quantity: 1 }] });
      const asked = emitter.emit.mock.calls.filter(([name]) => name === 'kitchen.print_requested').length;
      return { ctx, result, asked };
    };

    it('de 3 a 1: la pantalla que guardó imprime la corrección', async () => {
      const { result, asked } = await lower();
      expect(result.kitchen.correction_document_ids).toEqual(['90:correction:-1:2:3']);
      expect(asked).toBe(0);
    });

    it('si la comanda la sacó el servidor, la corrección sale por la misma impresora', async () => {
      const { ctx, result, asked } = await lower({
        task: { status: 'printed', error_code: null, claim_id: null },
      });
      expect(result.kitchen.correction_document_ids).toBeUndefined();
      expect(ctx.db.kitchen_print_tasks.createMany.mock.calls[0][0].data[0]).toMatchObject({
        kind: 'correction', kitchen_ticket_id: 90, document_id: '90:correction:-1:2:3',
      });
      expect(asked).toBe(1);
    });

    it('con «No», o si aún no había salido, no imprime nada', async () => {
      expect((await lower({ mode: 'off' })).result.kitchen.correction_document_ids).toBeUndefined();
      expect((await lower({ printed: false })).result.kitchen.correction_document_ids).toBeUndefined();
    });
  });

  describe('QUI-1512 — nota y «Para llevar»', () => {
    const setup = (lines: any[] = [mkLine(1), mkLine(2)], printed = false) => {
      const emitter = { emit: jest.fn() };
      const ctx: any = build(lines, { notes: null }, emitter);
      ctx.db.order_items.updateMany = jest.fn().mockResolvedValue({ count: 1 });
      ctx.db.kitchen_ticket_items = { findMany: jest.fn().mockResolvedValue([]), updateMany: jest.fn() };
      ctx.kitchen.emitTicketUpdatedEvent = jest.fn().mockResolvedValue(undefined);
      ctx.kitchen.activeTicketIdsOfOrder = jest.fn().mockResolvedValue([90, 91]);
      ctx.history = {
        snapshot: jest.fn().mockResolvedValue(null),
        recordChanges: jest.fn().mockResolvedValue(undefined),
        record: jest.fn().mockResolvedValue({ id: 7 }),
      };
      ctx.service.orderHistoryService = ctx.history;
      if (printed) {
        const task = { kitchen_ticket_id: 90, status: 'printed', error_code: null, claim_id: null };
        ctx.db.store_settings.findFirst.mockResolvedValue({
          settings: { restaurant: { kitchen_mode: 'physical', kitchen_auto_fire: { enabled: true } } },
        });
        ctx.db.stores.findFirst = jest.fn().mockResolvedValue({ industries: ['restaurant'] });
        ctx.db.kitchen_tickets = {
          findMany: jest.fn().mockResolvedValue([
            { id: 90, table_id: null, items: [{ order_item_id: 1, status: 'in_preparation' }] },
          ]),
        };
        ctx.db.kitchen_print_tasks = {
          findMany: jest.fn().mockResolvedValue([task]),
          findFirst: jest.fn().mockResolvedValue(task),
          createMany: jest.fn().mockResolvedValue({ count: 1 }),
        };
      }
      return { ctx, emitter };
    };
    const dto = { details: [{ order_item_id: 1, notes: 'bien asado', is_takeaway: true }] };

    it('solo guarda la nota y la marca: ni precios, ni totales, ni inventario, ni entrega', async () => {
      const { ctx } = setup();
      const preview = await ctx.service.preview(ORDER_ID, dto);
      expect(preview).toMatchObject({ can_apply: true, lines: [] });
      expect(preview.totals.after).toEqual(preview.totals.before);

      await applyV(ctx, dto);
      expect(ctx.db.order_items.updateMany.mock.calls.map(([a]: any) => [a.where.id, a.data])).toEqual([
        [1, { notes: 'bien asado', updated_at: expect.any(Date) }],
        [1, { is_takeaway: true, updated_at: expect.any(Date) }],
      ]);
      expect(ctx.db.order_items.update).not.toHaveBeenCalled();
      expect(ctx.orderFlow.recalcOrderTotalsFromActiveLinesInTx).not.toHaveBeenCalled();
      expect(ctx.promotionEngine.quoteDiscounts).not.toHaveBeenCalled();
      expect(ctx.stockLevel.reserveStock).not.toHaveBeenCalled();
      expect(ctx.kitchen.fireOrderItemsInTx).not.toHaveBeenCalled();
    });

    it('si ya estaba impresa, sale la hoja de corrección con el antes y el ahora', async () => {
      const { ctx, emitter } = setup(undefined, true);
      await applyV(ctx, dto);
      expect(ctx.history.record.mock.calls[0][1]).toMatchObject({
        type: 'kitchen_corrected',
        payload: {
          lines: [{
            order_item_id: 1,
            note: { before: 'sin sal', after: 'bien asado' },
            takeaway: { before: false, after: true },
          }],
        },
      });
      expect(ctx.db.kitchen_print_tasks.createMany.mock.calls[0][0].data[0]).toMatchObject({
        kind: 'correction', document_id: '90:correction:details:7',
      });
      expect(emitter.emit).toHaveBeenCalledWith('kitchen.print_requested', expect.anything());
    });

    it('la nota de la orden se guarda y se puede borrar', async () => {
      const { ctx } = setup();
      await applyV(ctx, { order_notes: 'todo sin sal' });
      expect(ctx.db.orders.update.mock.calls[0][0].data).toMatchObject({ notes: 'todo sin sal' });
    });

    it('la nota de la orden llega a las pantallas de cocina abiertas; una de línea no las recorre', async () => {
      const { ctx } = setup();
      await applyV(ctx, { order_notes: 'alergia al maní' });
      expect(ctx.kitchen.activeTicketIdsOfOrder).toHaveBeenCalledWith(ORDER_ID);
      expect(ctx.kitchen.emitTicketUpdatedEvent.mock.calls).toEqual([[90], [91]]);

      const line = setup().ctx;
      await applyV(line, dto);
      expect(line.kitchen.activeTicketIdsOfOrder).not.toHaveBeenCalled();
    });

    it('un producto nuevo nace con su nota y «Para llevar»', async () => {
      const { ctx } = setup([mkLine(1)]);
      ctx.db.products.findMany.mockResolvedValue([{
        id: 50, name: 'Limonada', product_type: 'physical', is_sellable: true, state: 'active',
        base_price: 40, track_inventory: false, product_variants: [], price_unit_quantity: null,
      }]);
      await applyV(ctx, { add: [{ product_id: 50, quantity: 1, notes: 'sin hielo', is_takeaway: true }] });
      expect(ctx.db.order_items.create.mock.calls[0][0].data).toMatchObject({
        notes: 'sin hielo', is_takeaway: true,
      });
    });

    it('rechaza lo que no cambia nada, la línea que se quita y la que no existe', async () => {
      const { ctx } = setup();
      const errorCode = ErrorCodes.ORD_ITEM_CHANGES_INVALID_001.code;
      for (const bad of [
        { details: [{ order_item_id: 1, notes: 'sin sal', is_takeaway: false }] },
        { details: [{ order_item_id: 1, notes: 'x' }], remove: [{ order_item_id: 1 }] },
        { details: [{ order_item_id: 99, notes: 'x' }] },
      ]) {
        await expect(ctx.service.preview(ORDER_ID, bad)).rejects.toMatchObject({ errorCode });
      }
    });
  });

  it('g) descuento line-driven: quitar una línea con descuento lo baja en ese monto', async () => {
    const lines = [mkLine(1, { discount_amount: 10 }), mkLine(2, { discount_amount: 20 })];
    const ctx = build(lines, { discount_amount: 30 });
    const preview = await ctx.service.preview(ORDER_ID, { remove: [{ order_item_id: 1 }] });
    expect(preview.totals.before.discount).toBe(30);
    expect(preview.totals.after.discount).toBe(20);

    await applyV(ctx, { remove: [{ order_item_id: 1 }], reason: 'motivo ok'});
    expect(ctx.orderFlow.recalcOrderTotalsFromActiveLinesInTx).toHaveBeenCalledWith(
      ctx.db, expect.anything(), ORDER_ID, { discountOverride: 20 },
    );
  });

  it('QUI-1488: quitar una línea revisa lo que la mesa espera del banco; agregar, no', async () => {
    const payments = [{
      state: 'pending', amount: 100, gateway_response: { table_session_id: 7, metadata: { awaiting_bank: true } },
    }];
    const removing = build([mkLine(1), mkLine(2)], { payments });
    const error = new VendixHttpException(ErrorCodes.POS_TABLE_AWAITING_TRANSFER_001);
    const refuses = jest.fn().mockRejectedValue(error);
    (removing.orderFlow as any).assertAwaitedTransfersStillFitInTx = refuses;
    await expect(applyV(removing, { remove: [{ order_item_id: 1 }], reason: 'motivo ok' })).rejects.toBe(error);
    expect(refuses).toHaveBeenCalledWith(removing.db, ORDER_ID);

    // Dos líneas de 20 con impuesto de 2 cada una, más propina de 5.
    const adding = build([mkLine(1), mkLine(2)], { payments, grand_total: 49 });
    const untouched = jest.fn();
    (adding.orderFlow as any).assertAwaitedTransfersStillFitInTx = untouched;
    await applyV(adding, { update: [{ order_item_id: 1, quantity: 3 }] });
    expect(untouched).not.toHaveBeenCalled();
  });

  it('h) si cancelOrderItemInTx lanza, el error se propaga sin éxito falso', async () => {
    const ctx = build([mkLine(1), mkLine(2)]);
    const boom = new VendixHttpException(ErrorCodes.TABLE_SESSION_ITEM_NOT_REMOVABLE, 'boom');
    ctx.orderFlow.cancelOrderItemInTx.mockRejectedValue(boom);
    await expect(
      applyV(ctx, { remove: [{ order_item_id: 1 }], reason: 'motivo ok'}),
    ).rejects.toBe(boom);
    expect(ctx.orderFlow.runOrderItemCancelEffectsAfterCommit).not.toHaveBeenCalled();
    expect(ctx.orderFlow.recalcOrderTotalsFromActiveLinesInTx).not.toHaveBeenCalled();
    expect(ctx.sse.pushOrderEvent).not.toHaveBeenCalled();
  });

  it('valida el change-set: vacío, ids repetidos y remove sin motivo', async () => {
    const ctx = build([mkLine(1)]);
    await expect(ctx.service.preview(ORDER_ID, {})).rejects.toMatchObject({ errorCode: ErrorCodes.ORD_ITEM_CHANGES_INVALID_001.code });
    await expect(
      ctx.service.preview(ORDER_ID, { update: [{ order_item_id: 1, quantity: 2 }], remove: [{ order_item_id: 1 }] }),
    ).rejects.toMatchObject({ errorCode: ErrorCodes.ORD_ITEM_CHANGES_INVALID_001.code });
    await expect(
      applyV(ctx, { remove: [{ order_item_id: 1 }]}),
    ).rejects.toMatchObject({ errorCode: ErrorCodes.ORD_ITEM_CHANGES_INVALID_001.code });
  });

  const mkTracked = (id: number, over: Record<string, any> = {}) =>
    mkLine(id, {
      product_id: 11,
      products: { id: 11, name: 'Camisa', product_type: 'physical', track_inventory: true },
      ...over,
    });
  const sellable = (over: Record<string, any> = {}) => ({
    id: 11, name: 'Camisa', base_price: 10, is_on_sale: false, sale_price: null,
    is_sellable: true, state: 'active', product_type: 'physical', track_inventory: true,
    price_unit_quantity: null, product_variants: [], ...over,
  });

  it('a) cupón fijo $10 en qty 1 -> 3: el descuento se conserva y los impuestos siguen la convención del kernel', async () => {
    const line = mkLine(1, {
      quantity: 1, unit_price: 100, total_price: 100, discount_amount: 10,
      order_item_taxes: [{ id: 100, tax_rate_id: 1, tax_name: 'IVA', tax_rate: 0.1, tax_amount: 9, tax_type: 'iva', is_compound: false, is_inclusive: false }],
    });
    const ctx = build([line], { discount_amount: 10 });
    await applyV(ctx, { update: [{ order_item_id: 1, quantity: 3 }]});
    const data = ctx.db.order_items.update.mock.calls[0][0].data;
    expect(Number(data.total_price)).toBe(300);
    expect(Number(data.discount_amount)).toBe(10);
    // (300 - 10) × 0.10
    expect(Number(ctx.db.order_item_taxes.update.mock.calls[0][0].data.tax_amount)).toBe(29);
    // el descuento total no cambió: la cabecera no se toca
    expect(ctx.orderFlow.recalcOrderTotalsFromActiveLinesInTx).toHaveBeenCalledWith(
      ctx.db, expect.anything(), ORDER_ID, undefined,
    );
  });

  it('b) ida y vuelta 3 -> 1 -> 3 no deriva por redondeo', async () => {
    const line = mkLine(1, {
      quantity: 3, unit_price: 33.33, total_price: 99.99, discount_amount: null,
      order_item_taxes: [],
    });
    const down = build([line]);
    await applyV(down, { update: [{ order_item_id: 1, quantity: 1 }]});
    const d1 = down.db.order_items.update.mock.calls[0][0].data;
    expect(Number(d1.total_price)).toBe(33.33);
    const up = build([{ ...line, quantity: 1, total_price: Number(d1.total_price) }]);
    await applyV(up, { update: [{ order_item_id: 1, quantity: 3 }]});
    expect(Number(up.db.order_items.update.mock.calls[0][0].data.total_price)).toBe(99.99);
  });

  it('c) con cupón, quitar una línea re-cotiza y redistribuye: las otras pasan a reprice (solo discount_amount/taxes)', async () => {
    const mk = (id: number) => mkLine(id, {
      quantity: 1, unit_price: 100, total_price: 100, discount_amount: 5,
      order_item_taxes: [{ id: id * 100, tax_rate_id: 1, tax_name: 'IVA', tax_rate: 0.1, tax_amount: 9.5, tax_type: 'iva', is_compound: false, is_inclusive: false }],
    });
    const ctx = build([mk(1), mk(2)], { discount_amount: 10, coupon_code: 'FIJO10', coupon_id: 1 });
    const preview = await ctx.service.preview(ORDER_ID, { remove: [{ order_item_id: 1 }] });
    expect(preview.can_apply).toBe(true);
    const reprice = preview.lines.find((l) => l.action === 'reprice')!;
    expect(reprice.order_item_id).toBe(2);
    expect(reprice.quantity_before).toBe(reprice.quantity_after);
    expect(reprice.messages.join(' ')).toContain('Descuento $5');
    expect(preview.warnings.join(' ')).toContain('El descuento de la promoción/cupón se recalcula: $10 →');
    expect(preview.warnings.join(' ')).not.toContain('no se recalculan automáticamente');

    await applyV(ctx, { remove: [{ order_item_id: 1 }], reason: 'motivo ok'});
    const upd = ctx.db.order_items.update.mock.calls.find((c: any) => c[0].where.id === 2)!;
    expect(Object.keys(upd[0].data).sort()).toEqual(['discount_amount', 'updated_at']);
    expect(Number(upd[0].data.discount_amount)).toBeCloseTo(9.09, 2);
    expect(ctx.db.order_item_taxes.update).toHaveBeenCalledTimes(1);
    expect(ctx.db.orders.update).not.toHaveBeenCalled(); // el cupón sigue válido
    expect(ctx.orderFlow.recalcOrderTotalsFromActiveLinesInTx).toHaveBeenCalledWith(
      ctx.db, expect.anything(), ORDER_ID, { discountOverride: expect.closeTo(9.09, 2) },
    );
  });

  it('c2) si D\' ≈ Σ descuentos de línea no se redistribuye y las líneas no tocadas quedan intactas', async () => {
    const mk = (id: number) => mkLine(id, {
      quantity: 1, unit_price: 100, total_price: 100, discount_amount: 5, order_item_taxes: [],
    });
    const ctx = build([mk(1), mk(2)], { discount_amount: 10, coupon_code: 'X', coupon_id: 1 });
    ctx.coupons.validate.mockResolvedValue({ coupon_id: 1, discount_amount: 10 });
    ctx.db.products.findMany.mockResolvedValue([sellable({ track_inventory: false })]);
    const p2 = await ctx.service.preview(ORDER_ID, { add: [{ product_id: 11, quantity: 1 }] });
    // el cupón ahora cubre 3 líneas (110 de bruto): 10 fijo siguen siendo 10 -> mismo Σ
    expect(p2.lines.some((l) => l.action === 'reprice')).toBe(false);
    expect(p2.warnings.join(' ')).not.toContain('se recalcula');
    await applyV(ctx, { add: [{ product_id: 11, quantity: 1 }]});
    expect(ctx.db.order_items.update).not.toHaveBeenCalled();
    expect(ctx.orderFlow.recalcOrderTotalsFromActiveLinesInTx).toHaveBeenCalledWith(ctx.db, expect.anything(), ORDER_ID, undefined);
  });

  it('d) un cupón que deja de ser válido bloquea el plan (no se descarta solo)', async () => {
    const mk = (id: number) => mkLine(id, {
      quantity: 1, unit_price: 100, total_price: 100, discount_amount: 5, order_item_taxes: [],
    });
    const ctx = build([mk(1), mk(2)], { discount_amount: 10, coupon_code: 'VENCE', coupon_id: 1 });
    ctx.coupons.validate.mockRejectedValue(new VendixHttpException(ErrorCodes.CPN_EXPIRED_001));
    const preview = await ctx.service.preview(ORDER_ID, { remove: [{ order_item_id: 1 }] });
    expect(preview.can_apply).toBe(false);
    // la re-cotización excluye los usos de ESTA orden (promociones con límite por cliente)
    expect(ctx.promotionEngine.quoteDiscounts).toHaveBeenCalledWith(expect.objectContaining({ exclude_order_id: ORDER_ID }));
    expect(preview.warnings.join(' ')).toContain('Con este cambio el cupón VENCE deja de aplicar (');
    expect(preview.warnings.join(' ')).toContain('Ajusta los productos para mantenerlo.');
    // se revalida excluyendo los usos de ESTA orden
    expect(ctx.coupons.validate).toHaveBeenCalledWith(expect.objectContaining({ code: 'VENCE' }), expect.objectContaining({ excludeOrderId: ORDER_ID }));
    await expect(
      applyV(ctx, { remove: [{ order_item_id: 1 }], reason: 'motivo ok' }),
    ).rejects.toMatchObject({ errorCode: ErrorCodes.ORD_EDIT_PROMOTION_INVALID_001.code });
    expect(ctx.db.orders.update).not.toHaveBeenCalled();
    expect(ctx.db.order_items.update).not.toHaveBeenCalled();
  });

  it('d2) si falla la re-cotización por error técnico: can_apply=false', async () => {
    const ctx = build([mkLine(1, { discount_amount: 2 }), mkLine(2)], { coupon_code: 'X', coupon_id: 1, discount_amount: 2 });
    ctx.promotionEngine.quoteDiscounts.mockRejectedValue(new Error('db down'));
    const preview = await ctx.service.preview(ORDER_ID, { remove: [{ order_item_id: 2 }] });
    expect(preview.can_apply).toBe(false);
    expect(preview.warnings).toContain('No se pudo recalcular la promoción; intenta de nuevo');
    await expect(
      applyV(ctx, { remove: [{ order_item_id: 2 }], reason: 'motivo ok'}),
    ).rejects.toBeInstanceOf(VendixHttpException);
  });

  it('orden entregada: agregar una línea pide reabrir la entrega (regla única, post-commit); editar sin agregar no', async () => {
    const ctx = build([mkLine(1)]);
    ctx.db.products.findMany.mockResolvedValue([sellable({ track_inventory: false })]);
    await applyV(ctx, { add: [{ product_id: 11, quantity: 1 }] });
    expect(ctx.orderFlow.syncOrderDeliveryAfterItemChange).toHaveBeenCalledWith(
      ORDER_ID,
      'reopen',
    );

    const onlyUpdate = build([mkLine(1)]);
    await applyV(onlyUpdate, { update: [{ order_item_id: 1, quantity: 3 }] });
    expect(onlyUpdate.orderFlow.syncOrderDeliveryAfterItemChange).not.toHaveBeenCalled();
  });

  it('e) sin cupón ni promoción, agregar un producto no envía discountOverride', async () => {
    const ctx = build([mkLine(1, { discount_amount: 10 })], { discount_amount: 10.004 });
    ctx.db.products.findMany.mockResolvedValue([sellable({ track_inventory: false })]);
    await applyV(ctx, { add: [{ product_id: 11, quantity: 1 }]});
    expect(ctx.orderFlow.recalcOrderTotalsFromActiveLinesInTx).toHaveBeenCalledWith(
      ctx.db, expect.anything(), ORDER_ID, undefined,
    );
  });

  it('f) apply devuelve kitchen.kitchen_ticket_ids cuando hubo fire (y stock_warnings vacío)', async () => {
    const ctx = build([mkLine(1)]);
    ctx.db.products.findMany.mockResolvedValue([
      sellable({ id: 50, name: 'Pizza', base_price: 10000, product_type: 'prepared', track_inventory: false }),
    ]);
    const res = await applyV(ctx, { add: [{ product_id: 50, quantity: 1 }]});
    expect(res.kitchen).toEqual({ kitchen_ticket_ids: [1], stock_warnings: [] });
    const none = build([mkLine(1)]);
    const r2 = await applyV(none, { update: [{ order_item_id: 1, quantity: 3 }]});
    expect(r2.kitchen).toEqual({ kitchen_ticket_ids: [], stock_warnings: [] });
  });

  it('f2) la sobreventa absorbida al reservar viaja en kitchen.stock_warnings', async () => {
    const ctx = build([mkTracked(1, { quantity: 1 })]);
    ctx.validator.resolveInventoryPolicy.mockResolvedValue({ allowOversell: true });
    ctx.allocator.allocateForLine.mockResolvedValue({ slices: [], shortfall: 2, available: 1 });
    (ctx.allocator as any).absorbShortfall.mockReturnValue([{ location_id: 1, quantity: 3 }]);
    ctx.stockLevel.getDefaultLocationForProduct.mockResolvedValue(1);
    const res = await applyV(ctx, { update: [{ order_item_id: 1, quantity: 4 }]});
    expect(res.kitchen.stock_warnings).toEqual([
      expect.objectContaining({ product_id: 11, kind: 'product', requested: 3, available: 1 }),
    ]);
  });

  it('g) liberación neta: bajar X y agregar X del mismo producto sin stock libre no bloquea', async () => {
    const ctx = build([mkTracked(1, { quantity: 5 })]);
    ctx.db.products.findMany.mockResolvedValue([sellable()]);
    ctx.validator.findInsufficientLines.mockImplementation(async (lines: any[]) =>
      lines.some((l) => l.quantity > 0)
        ? [{ product_id: 11, product_variant_id: null, product_name: 'Camisa', kind: 'product', requested: 3, available: 0 }]
        : [],
    );
    const preview = await ctx.service.preview(ORDER_ID, {
      update: [{ order_item_id: 1, quantity: 2 }],
      add: [{ product_id: 11, quantity: 3 }],
    });
    expect(preview.can_apply).toBe(true);
    expect(ctx.validator.findInsufficientLines).not.toHaveBeenCalled();
    // y si agrega más de lo liberado, la demanda neta bloquea
    const more = await ctx.service.preview(ORDER_ID, {
      update: [{ order_item_id: 1, quantity: 2 }],
      add: [{ product_id: 11, quantity: 5 }],
    });
    expect(more.can_apply).toBe(false);
    expect(ctx.validator.findInsufficientLines.mock.calls[0][0][0].quantity).toBe(2);
  });

  it('h) un draft sin mesa con reserva activa libera al bajar cantidad', async () => {
    const ctx = build([mkTracked(1, { quantity: 4 })], { state: 'draft' });
    ctx.db.stock_reservations.count.mockResolvedValue(1);
    const preview = await ctx.service.preview(ORDER_ID, { update: [{ order_item_id: 1, quantity: 2 }] });
    expect(preview.lines[0].stock_effect).toBe('release');
    await applyV(ctx, { update: [{ order_item_id: 1, quantity: 2 }]});
    expect(ctx.stockLevel.releaseReservationQuantity).toHaveBeenCalledWith('order', ORDER_ID, 11, undefined, 2, 'cancelled', ctx.db);
    // sin reserva ni mesa ni estado created: no libera
    const none = build([mkTracked(1, { quantity: 4 })], { state: 'draft' });
    const p2 = await none.service.preview(ORDER_ID, { update: [{ order_item_id: 1, quantity: 2 }] });
    expect(p2.lines[0].stock_effect).toBe('none');
  });

  // QUI-1365 — el combo no maneja inventario propio: lo apartado son sus productos.
  it('bajar un combo suelta sus productos antes de reescribir la línea; subirlo o un restaurante no', async () => {
    const combo = (over = {}) =>
      mkLine(1, {
        quantity: 5,
        products: { id: 11, name: 'Combo', product_type: 'physical', track_inventory: false, is_combo: true },
        ...over,
      });
    const run = async (industries: string[], quantity: number) => {
      const ctx: any = build([combo()], { stores: { id: 4, organization_id: 1, industries } });
      ctx.orderFlow.releaseComboLineReservationsInTx = jest.fn(async () => {
        expect(ctx.db.order_items.update).not.toHaveBeenCalled();
      });
      const dto = { update: [{ order_item_id: 1, quantity }] };
      const preview = await ctx.service.preview(ORDER_ID, dto);
      await applyV(ctx, dto);
      return { release: ctx.orderFlow.releaseComboLineReservationsInTx, effect: preview.lines[0].stock_effect };
    };

    const lowered = await run(['retail'], 2);
    expect(lowered.effect).toBe('release');
    expect(lowered.release).toHaveBeenCalledTimes(1);
    expect(lowered.release.mock.calls[0][1]).toEqual({
      storeId: 4, orderId: ORDER_ID, orderItemId: 1, comboProductId: 11, unitsBefore: 5, unitsAfter: 2,
    });
    expect((await run(['retail'], 6)).release).not.toHaveBeenCalled();
    expect((await run(['restaurant'], 2)).release).not.toHaveBeenCalled();

    // Quitarlo entero también lo avisa en la vista previa.
    const removed = async (industries: string[]) => {
      const ctx: any = build([combo(), mkLine(2)], { stores: { id: 4, organization_id: 1, industries } });
      return (await ctx.service.preview(ORDER_ID, { remove: [{ order_item_id: 1 }] })).lines[0];
    };
    expect(await removed(['retail'])).toMatchObject({
      stock_effect: 'release', messages: ['Se liberará la reserva de stock'],
    });
    expect((await removed(['restaurant'])).stock_effect).toBe('none');
  });

  it('L5) insumos faltantes de un plato nuevo: bloquea con OFF y avisa con ON', async () => {
    const ctx = build([mkLine(1)]);
    ctx.db.products.findMany.mockResolvedValue([
      sellable({ id: 50, name: 'Pizza', base_price: 10000, product_type: 'prepared', track_inventory: false }),
    ]);
    const shortage = { product_id: 900, product_variant_id: null, product_name: 'Queso', kind: 'ingredient', requested: 200, available: 50, used_by: ['Pizza'] };
    ctx.kitchen.previewIngredientShortfall.mockResolvedValue({ allowIngredientOveruse: false, shortages: [shortage] });
    const off = await ctx.service.preview(ORDER_ID, { add: [{ product_id: 50, quantity: 2 }] });
    expect(off.can_apply).toBe(false);
    expect(off.lines[0].blocked_reason).toContain('Faltan insumos para Pizza: Queso');
    ctx.kitchen.previewIngredientShortfall.mockResolvedValue({ allowIngredientOveruse: true, shortages: [shortage] });
    const on = await ctx.service.preview(ORDER_ID, { add: [{ product_id: 50, quantity: 2 }] });
    expect(on.can_apply).toBe(true);
    expect(on.warnings.join(' ')).toContain('Faltan insumos para Pizza');
  });

  it('P1) al redistribuir, order_promotions se reconcilia con la re-cotización (update/delete/create)', async () => {
    const mk = (id: number) => mkLine(id, {
      quantity: 1, unit_price: 100, total_price: 100, discount_amount: 5, order_item_taxes: [],
    });
    const ctx = build([mk(1), mk(2)], {
      discount_amount: 10, coupon_code: null, coupon_id: null,
      order_promotions: [{ id: 71, promotion_id: 1, discount_amount: 3 }, { id: 72, promotion_id: 2, discount_amount: 1 }],
    });
    ctx.promotionEngine.quoteDiscounts.mockResolvedValue({
      total_discount: 4,
      order_promotions_snapshot: [
        { promotion_id: 1, discount_amount: 3 },
        { promotion_id: 3, discount_amount: 1 },
      ],
    });
    await applyV(ctx, { remove: [{ order_item_id: 1 }], reason: 'motivo ok'});
    expect(ctx.promotionEngine.quoteDiscounts).toHaveBeenCalledWith(
      expect.objectContaining({ manual_promotion_ids: [1, 2] }),
    );
    // la que dejó de aplicar NO se borra: queda en 0
    expect(ctx.db.order_promotions.deleteMany).not.toHaveBeenCalled();
    expect(ctx.db.order_promotions.updateMany).toHaveBeenCalledTimes(2);
    const zero = ctx.db.order_promotions.updateMany.mock.calls.find((c: any) => c[0].where.promotion_id === 2)!;
    expect(Number(zero[0].data.discount_amount)).toBe(0);
    const kept1 = ctx.db.order_promotions.updateMany.mock.calls.find((c: any) => c[0].where.promotion_id === 1)!;
    expect(Number(kept1[0].data.discount_amount)).toBe(3);
    const created = ctx.db.order_promotions.createMany.mock.calls[0][0].data;
    expect(created).toHaveLength(1);
    expect(created[0]).toMatchObject({ order_id: ORDER_ID, promotion_id: 3 });
  });

  it('P2) sin cupón ni promociones (y sin promoción automática que aplique) no se toca order_promotions', async () => {
    const ctx = build([mkLine(1, { discount_amount: 2 }), mkLine(2)], { discount_amount: 2 });
    await applyV(ctx, { remove: [{ order_item_id: 1 }], reason: 'motivo ok'});
    // Se cotiza igual (puede entrar una automática por volumen), pero no aplica ninguna.
    expect(ctx.promotionEngine.quoteDiscounts).toHaveBeenCalledWith(
      expect.objectContaining({ order_scope: { promotion_ids: [], include_auto_apply: true } }),
    );
    expect(ctx.db.order_promotions.deleteMany).not.toHaveBeenCalled();
    expect(ctx.db.order_promotions.updateMany).not.toHaveBeenCalled();
    expect(ctx.db.order_promotions.createMany).not.toHaveBeenCalled();
  });

  it('T1) tax_amount_item se re-tasa en la línea con cantidad cambiada y en las reprice', async () => {
    const mk = (id: number, qty: number, over: Record<string, any> = {}) => mkLine(id, {
      quantity: qty, unit_price: 100, total_price: 100 * qty, discount_amount: 5, tax_amount_item: 9.5,
      order_item_taxes: [{ id: id * 100, tax_rate_id: 1, tax_name: 'IVA', tax_rate: 0.1, tax_amount: 9.5 * qty, tax_type: 'iva', is_compound: false, is_inclusive: false }],
      ...over,
    });
    // cantidad cambiada: (300 - 5) × 0.1 = 29.5 sobre 3 unidades -> 9.83 por unidad
    const q = build([mk(1, 1)], { discount_amount: 5 });
    await applyV(q, { update: [{ order_item_id: 1, quantity: 3 }]});
    const d = q.db.order_items.update.mock.calls[0][0].data;
    expect(Number(d.tax_amount_item)).toBe(9.83);
    // reprice: la línea 2 pasa de descuento 5 a ~9.09 -> impuesto por unidad = 9.09
    const r = build([mk(1, 1), mk(2, 1)], { discount_amount: 10, coupon_code: 'FIJO10', coupon_id: 1 });
    await applyV(r, { remove: [{ order_item_id: 1 }], reason: 'motivo ok'});
    const upd = r.db.order_items.update.mock.calls.find((c: any) => c[0].where.id === 2)!;
    expect(Object.keys(upd[0].data).sort()).toEqual(['discount_amount', 'tax_amount_item', 'updated_at']);
    const taxRow = Number(r.db.order_item_taxes.update.mock.calls[0][0].data.tax_amount);
    expect(Number(upd[0].data.tax_amount_item)).toBeCloseTo(taxRow, 2);
  });

  it('QUI-1333 paridad) bajar 4→2 con descuento fijo: «Modificar orden» y «Cancelar unidades» dan los mismos números', async () => {
    const cases = [
      // con filas de impuesto
      mkLine(1, {
        quantity: 4, unit_price: 25000, total_price: 100000, discount_amount: 10000, tax_amount_item: 4275,
        order_item_taxes: [{ id: 100, tax_rate_id: 1, tax_name: 'IVA', tax_rate: 0.19, tax_amount: 17100, tax_type: 'iva', is_compound: false, is_inclusive: false }],
      }),
      // custom del POS sin filas: tax_amount_item × unidades
      mkLine(1, {
        quantity: 4, unit_price: 33.33, total_price: 133.32, discount_amount: 10, tax_rate: null,
        tax_amount_item: 2.36, order_item_taxes: [],
      }),
    ];
    for (const line of cases) {
      const ctx = build([line], { discount_amount: Number(line.discount_amount) });
      await applyV(ctx, { update: [{ order_item_id: 1, quantity: 2 }] });
      const editor = ctx.db.order_items.update.mock.calls[0][0].data;
      const editorRows = ctx.db.order_item_taxes.update.mock.calls.map((c: any) => ({
        id: c[0].where.id,
        tax_amount: Number(c[0].data.tax_amount),
      }));

      const split = splitLineForPartialCancel(line, 2);
      expect(split.newTotalPrice).toBe(Number(editor.total_price));
      expect(split.newDiscount).toBe(Number(editor.discount_amount));
      expect(split.newTaxAmountItem).toBe(Number(editor.tax_amount_item));
      expect(split.newTaxRows).toEqual(editorRows);
    }
    // el descuento es un monto absoluto (no proporcional): 50.000 − 10.000, IVA 19 %
    const fixed = splitLineForPartialCancel(cases[0], 2);
    expect(fixed.newDiscount).toBe(10000);
    expect(fixed.newTaxRows).toEqual([{ id: 100, tax_amount: 7600 }]);
  });

  it('1) línea custom sin order_item_taxes: su impuesto (tax_amount_item × unidades) cuenta en el preview', async () => {
    const custom = mkLine(1, {
      product_id: null, products: null, quantity: 2, unit_price: 10, total_price: 20,
      tax_amount_item: 1.5, order_item_taxes: [],
    });
    const ctx = build([custom, mkLine(2)]);
    const p = await ctx.service.preview(ORDER_ID, { update: [{ order_item_id: 2, quantity: 3 }] });
    // línea 2: 30 × 0.1 = 3; custom intacta: 1.5 × 2 = 3
    expect(p.totals.after.tax).toBe(6);
    // y si se cambia la cantidad de la custom, el impuesto escala con su tasa implícita (15%)
    const q = await ctx.service.preview(ORDER_ID, { update: [{ order_item_id: 1, quantity: 4 }] });
    expect(q.totals.after.tax).toBe(8); // 40 × 0.15 + 2
  });

  it('3) header-only: descuento solo en cabecera -> sin redistribuir, sin override si D\' ≈ cabecera', async () => {
    const mk = (id: number) => mkLine(id, { quantity: 1, unit_price: 100, total_price: 100, discount_amount: null });
    const ctx = build([mk(1), mk(2)], { discount_amount: 10, coupon_code: 'WEB10', coupon_id: 1 });
    ctx.coupons.validate.mockResolvedValue({ coupon_id: 1, discount_amount: 10 });
    const same = await ctx.service.preview(ORDER_ID, { remove: [{ order_item_id: 1 }] });
    expect(same.lines.some((l) => l.action === 'reprice')).toBe(false);
    expect(same.totals.after.discount).toBe(10);
    await applyV(ctx, { remove: [{ order_item_id: 1 }], reason: 'motivo ok' });
    expect(ctx.orderFlow.recalcOrderTotalsFromActiveLinesInTx).toHaveBeenCalledWith(ctx.db, expect.anything(), ORDER_ID, undefined);
    expect(ctx.db.order_item_taxes.update).not.toHaveBeenCalled();

    // D' distinto: solo cambia la cabecera; las líneas y sus impuestos no se tocan
    const diff = build([mk(1), mk(2)], { discount_amount: 10, coupon_code: 'WEB10', coupon_id: 1 });
    diff.coupons.validate.mockResolvedValue({ coupon_id: 1, discount_amount: 7 });
    const p = await diff.service.preview(ORDER_ID, { remove: [{ order_item_id: 1 }] });
    expect(p.warnings.join(' ')).toContain('El descuento de la promoción/cupón se recalcula: $10 → $7');
    expect(p.totals.after.discount).toBe(7);
    expect(p.lines.some((l) => l.action === 'reprice')).toBe(false);
    await applyV(diff, { remove: [{ order_item_id: 1 }], reason: 'motivo ok' });
    expect(diff.orderFlow.recalcOrderTotalsFromActiveLinesInTx).toHaveBeenCalledWith(diff.db, expect.anything(), ORDER_ID, { discountOverride: 7 });
    expect(diff.db.order_items.update).not.toHaveBeenCalled();
    expect(diff.db.order_item_taxes.update).not.toHaveBeenCalled();
  });

  it('4) order_promotions se sincroniza si el descuento cambió aunque no haya redistribución', async () => {
    const mk = (id: number) => mkLine(id, { quantity: 1, unit_price: 100, total_price: 100, discount_amount: null });
    const ctx = build([mk(1), mk(2)], {
      discount_amount: 10, coupon_code: null, coupon_id: null,
      order_promotions: [{ id: 71, promotion_id: 1, discount_amount: 10 }],
    });
    ctx.promotionEngine.quoteDiscounts.mockResolvedValue({
      total_discount: 6, order_promotions_snapshot: [{ promotion_id: 1, discount_amount: 6 }],
    });
    await applyV(ctx, { remove: [{ order_item_id: 1 }], reason: 'motivo ok' });
    expect(ctx.orderFlow.recalcOrderTotalsFromActiveLinesInTx).toHaveBeenCalledWith(ctx.db, expect.anything(), ORDER_ID, { discountOverride: 6 });
    expect(ctx.db.order_promotions.updateMany).toHaveBeenCalledTimes(1);
    expect(Number(ctx.db.order_promotions.updateMany.mock.calls[0][0].data.discount_amount)).toBe(6);
    // sin cambio de descuento: no se toca
    const quiet = build([mk(1), mk(2)], { discount_amount: 10, order_promotions: [{ id: 71, promotion_id: 1, discount_amount: 10 }] });
    quiet.promotionEngine.quoteDiscounts.mockResolvedValue({
      total_discount: 10, order_promotions_snapshot: [{ promotion_id: 1, discount_amount: 10 }],
    });
    await applyV(quiet, { remove: [{ order_item_id: 1 }], reason: 'motivo ok' });
    expect(quiet.db.order_promotions.updateMany).not.toHaveBeenCalled();
  });

  it('5) update sin cambio real y nada más -> 422 "No hay cambios para aplicar" en preview y apply', async () => {
    const ctx = build([mkLine(1)]);
    await expect(ctx.service.preview(ORDER_ID, { update: [{ order_item_id: 1, quantity: 2 }] }))
      .rejects.toMatchObject({ errorCode: ErrorCodes.ORD_ITEM_CHANGES_INVALID_001.code, message: expect.stringContaining('No hay cambios para aplicar') });
    await expect(ctx.service.apply(ORDER_ID, { update: [{ order_item_id: 1, quantity: 2 }], expected_version: VERSION }))
      .rejects.toMatchObject({ errorCode: ErrorCodes.ORD_ITEM_CHANGES_INVALID_001.code });
    // con otro cambio real el update vacío se ignora sin error
    const two = build([mkLine(1), mkLine(2)]);
    const ok = await two.service.preview(ORDER_ID, { update: [{ order_item_id: 1, quantity: 2 }], remove: [{ order_item_id: 2 }] });
    expect(ok.lines).toHaveLength(1);
    expect(ok.lines[0].action).toBe('remove');
  });

  it('6) la version es updated_at|huella: apply rechaza si cambian los precios entre preview y apply', async () => {
    const ctx = build([mkLine(1)]);
    const p = await ctx.service.preview(ORDER_ID, { update: [{ order_item_id: 1, quantity: 3 }] });
    expect(p.version).toMatch(new RegExp(`^${VERSION.replace(/[.]/g, '\\.')}\\|[0-9a-f]{16}$`));
    // el precio de la línea cambió después del preview
    ctx.db.order_items.findMany.mockResolvedValue([mkLine(1, { unit_price: 12, total_price: 24 })]);
    await expect(
      ctx.service.apply(ORDER_ID, { update: [{ order_item_id: 1, quantity: 3 }], expected_version: p.version }),
    ).rejects.toMatchObject({
      errorCode: ErrorCodes.ORD_EDIT_INVALID_STATE_001.code,
      message: expect.stringContaining('Los precios o el estado de la orden cambiaron'),
    });
    expect(ctx.db.order_items.update).not.toHaveBeenCalled();
    // y con el mismo estado aplica
    ctx.db.order_items.findMany.mockResolvedValue([mkLine(1)]);
    await expect(
      ctx.service.apply(ORDER_ID, { update: [{ order_item_id: 1, quantity: 3 }], expected_version: p.version }),
    ).resolves.toBeDefined();
  });

  it('B) compuerta F4 de IVA en líneas agregadas: blocked en preview y lanza en apply', async () => {
    const ctx = build([mkLine(1)]);
    ctx.db.products.findMany.mockResolvedValue([sellable({ track_inventory: false })]);
    ctx.ordersService.assertSaleVatAllowed.mockRejectedValue(
      new VendixHttpException(ErrorCodes.ORD_ITEM_CHANGES_INVALID_001, 'No eres responsable de IVA'),
    );
    const p = await ctx.service.preview(ORDER_ID, { add: [{ product_id: 11, quantity: 1 }] });
    expect(ctx.ordersService.assertSaleVatAllowed).toHaveBeenCalledWith([
      expect.objectContaining({ product_id: 11, tax_amount_item: expect.anything() }),
    ]);
    expect(p.can_apply).toBe(false);
    expect(p.lines[0].blocked_reason).toBe('No eres responsable de IVA');
    await expect(applyV(ctx, { add: [{ product_id: 11, quantity: 1 }] })).rejects.toMatchObject({
      errorCode: ErrorCodes.ORD_ITEM_CHANGES_INVALID_001.code,
    });
    expect(ctx.db.order_items.create).not.toHaveBeenCalled();
  });

  it('C) insumos reutilizados por un remove se acreditan: intercambiar el mismo plato no se bloquea de más', async () => {
    const fired = mkLine(1, {
      inventory_consumed_at_fire: true,
      products: { id: 11, name: 'Pizza', product_type: 'prepared', track_inventory: false },
      kitchen_ticket_items: [{ id: 5, status: 'in_preparation', kitchen_ticket_id: 7, kitchen_ticket: { id: 7, status: 'in_preparation', daily_number: 3 } }],
    });
    const mkCtx = (returnedQty: number) => {
      const ctx = build([fired, mkLine(2)]);
      ctx.orderFlow.classifyOrderItemCancellation.mockResolvedValue({
        blocked: null, requiresCancellationType: false, wasFired: true, preparedFired: true, resolvedType: 'after_fire_reused',
      });
      ctx.db.products.findMany.mockResolvedValue([
        sellable({ id: 50, name: 'Pizza', base_price: 10000, product_type: 'prepared', track_inventory: false }),
      ]);
      ctx.kitchen.previewIngredientShortfall.mockResolvedValue({
        allowIngredientOveruse: false,
        shortages: [{ product_id: 900, product_variant_id: null, product_name: 'Queso', kind: 'ingredient', requested: 200, available: 50, used_by: ['Pizza'] }],
      });
      ctx.db.inventory_transactions.findMany.mockResolvedValue([
        { order_item_id: 1, product_id: 900, product_variant_id: null, quantity_change: -returnedQty, unit_cost: 10, total_cost: 10 * returnedQty },
      ]);
      return ctx;
    };
    const dto = { remove: [{ order_item_id: 1, cancellation_type: 'after_fire_reused' as const }], add: [{ product_id: 50, quantity: 1 }] };
    const full = await mkCtx(200).service.preview(ORDER_ID, dto);
    expect(full.can_apply).toBe(true);
    const partial = await mkCtx(100).service.preview(ORDER_ID, dto);
    expect(partial.can_apply).toBe(false); // 50 + 100 < 200
    expect(partial.lines.find((l) => l.action === 'add')!.blocked_reason).toContain('Faltan insumos para Pizza');
  });

  it('QUI-1333 C2) tras una parcial con reuso, el preview acredita solo lo que sigue consumido (no lo devuelve dos veces)', async () => {
    const fired = mkLine(1, {
      inventory_consumed_at_fire: true,
      products: { id: 11, name: 'Pizza', product_type: 'prepared', track_inventory: false },
      kitchen_ticket_items: [{ id: 5, status: 'in_preparation', kitchen_ticket_id: 7, kitchen_ticket: { id: 7, status: 'in_preparation', daily_number: 3 } }],
    });
    const mkCtx = (partialAudits: any[]) => {
      const ctx: any = build([fired, mkLine(2)]);
      ctx.orderFlow.classifyOrderItemCancellation.mockResolvedValue({
        blocked: null, requiresCancellationType: false, wasFired: true, preparedFired: true, resolvedType: 'after_fire_reused',
      });
      ctx.db.products.findMany.mockResolvedValue([
        sellable({ id: 50, name: 'Pizza', base_price: 10000, product_type: 'prepared', track_inventory: false }),
      ]);
      ctx.kitchen.previewIngredientShortfall.mockResolvedValue({
        allowIngredientOveruse: false,
        shortages: [{ product_id: 900, product_variant_id: null, product_name: 'Queso', kind: 'ingredient', requested: 200, available: 50, used_by: ['Pizza'] }],
      });
      // El fire consumió 200 g; una cancelación parcial ya reutilizó 100 g.
      ctx.db.inventory_transactions.findMany.mockResolvedValue([
        { order_item_id: 1, product_id: 900, product_variant_id: null, quantity_change: -200, unit_cost: 10, total_cost: 2000 },
      ]);
      ctx.db.audit_logs = { findMany: jest.fn().mockResolvedValue(partialAudits) };
      return ctx;
    };
    const dto = { remove: [{ order_item_id: 1, cancellation_type: 'after_fire_reused' as const }], add: [{ product_id: 50, quantity: 1 }] };
    // Sin parcial previa: 50 + 200 ≥ 200 → se puede.
    expect((await mkCtx([]).service.preview(ORDER_ID, dto)).can_apply).toBe(true);
    // Con la parcial (100 g ya devueltos): 50 + 100 < 200 → faltan insumos.
    const ctx = mkCtx([
      { metadata: { order_item_id: 1, ticket_id: 7, leaves: [{ product_id: 900, product_variant_id: null, quantity: 100, total_cost: 1000 }] } },
      // audit de otra línea: no se descuenta de esta
      { metadata: { order_item_id: 99, ticket_id: 8, leaves: [{ product_id: 900, product_variant_id: null, quantity: 100 }] } },
    ]);
    const p = await ctx.service.preview(ORDER_ID, dto);
    expect(p.can_apply).toBe(false);
    expect(p.lines.find((l: any) => l.action === 'add')!.blocked_reason).toContain('hay 150');
    expect(ctx.db.audit_logs.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({
        // r3 MAJOR-2 — acotado a la orden (índice [resource, resource_id, created_at]).
        resource: 'orders',
        resource_id: ORDER_ID,
        action: 'order_item.prepared_disposition_partial',
      }) }),
    );
  });

  it('D) la línea nueva persiste el tax_amount_item de su plan fiscal', async () => {
    const ctx = build([mkLine(1)]);
    ctx.db.products.findMany.mockResolvedValue([sellable({ track_inventory: false })]);
    await applyV(ctx, { add: [{ product_id: 11, quantity: 2 }] });
    const data = ctx.db.order_items.create.mock.calls[0][0].data;
    expect(Number(data.tax_amount_item)).toBe(0); // sin impuestos de catálogo
    expect(data).toHaveProperty('tax_amount_item');
  });

  const rowless = (id: number, over: Record<string, any> = {}) => mkLine(id, {
    product_id: null, products: null, quantity: 1, unit_price: 100, total_price: 100,
    discount_amount: 5, tax_amount_item: 9.5, tax_rate: 0.1, order_item_taxes: [], ...over,
  });

  it('R3-1) línea custom con descuento sin filas: reprice a 3.03 deja el impuesto en 9.70 (sin doble descuento)', async () => {
    const withRows = mkLine(1, {
      quantity: 1, unit_price: 100, total_price: 100, discount_amount: 5,
      order_item_taxes: [{ id: 100, tax_rate_id: 1, tax_name: 'IVA', tax_rate: 0.1, tax_amount: 9.5, tax_type: 'iva', is_compound: false, is_inclusive: false }],
    });
    for (const withRate of [true, false]) {
      const ctx = build([withRows, rowless(2, withRate ? {} : { tax_rate: null })], { discount_amount: 10, coupon_code: 'FIJO', coupon_id: 1 });
      ctx.coupons.validate.mockResolvedValue({ coupon_id: 1, discount_amount: 3.33 });
      const p = await ctx.service.preview(ORDER_ID, { remove: [{ order_item_id: 1 }] });
      expect(p.totals.after.tax).toBeCloseTo(9.7, 2);
      await applyV(ctx, { remove: [{ order_item_id: 1 }], reason: 'motivo ok' });
      const upd = ctx.db.order_items.update.mock.calls.find((c: any) => c[0].where.id === 2)![0].data;
      expect(Number(upd.discount_amount)).toBeCloseTo(3.03, 2);
      expect(Number(upd.tax_amount_item)).toBeCloseTo(9.7, 2);
    }
  });

  it('R3-1b) sin cupón, línea custom con descuento de qty 1 a 2: impuesto 19.50', async () => {
    const ctx = build([rowless(1)], { discount_amount: 5 });
    const p = await ctx.service.preview(ORDER_ID, { update: [{ order_item_id: 1, quantity: 2 }] });
    expect(p.totals.after.tax).toBe(19.5);
    await applyV(ctx, { update: [{ order_item_id: 1, quantity: 2 }] });
    expect(Number(ctx.db.order_items.update.mock.calls[0][0].data.tax_amount_item)).toBe(9.75);
  });

  it('R3-2) las categorías se resuelven por producto y viajan a la promoción y al cupón', async () => {
    const ctx = build([mkLine(1, { discount_amount: 5 }), mkLine(2, { discount_amount: 5 })], { discount_amount: 10, coupon_code: 'CAT', coupon_id: 1 });
    ctx.db.product_categories.findMany.mockResolvedValue([{ product_id: 12, category_id: 5 }]);
    await ctx.service.preview(ORDER_ID, { remove: [{ order_item_id: 1 }] });
    const quote = ctx.promotionEngine.quoteDiscounts.mock.calls[0][0];
    expect(quote.items[0]).toMatchObject({ product_id: 12, category_ids: [5] });
    const cp = ctx.coupons.validate.mock.calls[0][0];
    expect(cp.items[0]).toMatchObject({ product_id: 12, category_ids: [5] });
  });

  it('QUI-1435) el cupón cuenta cada línea por lo que vale: 500 g a $20.000 el kilo son $10.000', async () => {
    const byWeight = mkLine(1, {
      quantity: 500, price_unit_quantity: 1000, unit_price: 20000, final_unit_price: 20000,
      total_price: 10000, order_item_taxes: [], tax_rate: null, tax_amount_item: 0,
    });
    const ctx = build([byWeight, mkLine(2)], { discount_amount: 1000, coupon_code: 'KILO', coupon_id: 1 });
    await ctx.service.preview(ORDER_ID, { remove: [{ order_item_id: 2 }] });
    const cp = ctx.coupons.validate.mock.calls[0][0];
    expect(cp.items).toEqual([expect.objectContaining({ product_id: 11, line_total: 10000 })]);
    expect(cp.cart_subtotal).toBe(10000);
  });

  it.each(PRODUCT_COUPON_CASES)('QUI-1492) al quitar otro producto, el cupón sigue en el suyo: $name', async (test) => {
    const rows = test.lines.map((l, i) => mkLine(i + 1, {
      product_id: l.product_id, quantity: 1, unit_price: l.base, final_unit_price: l.gross, total_price: l.base,
      tax_rate: l.tax.tax_rate, tax_amount_item: l.tax.tax_amount, discount_amount: 1,
      order_item_taxes: [{ id: i + 1, ...l.tax }],
    }));
    const ctx = build([...rows, mkLine(3, { discount_amount: 1 })], { discount_amount: 3, coupon_code: 'PREMIO', coupon_id: 9 });
    ctx.promotionEngine.quoteDiscounts.mockResolvedValue(test.quote);
    ctx.coupons.validate.mockImplementation(productCouponValidation(burger.product_id, burger.gross) as any);
    const { totals } = await ctx.service.preview(ORDER_ID, { remove: [{ order_item_id: 3 }] });
    expect((await ctx.coupons.validate.mock.results[0].value).discount_amount).toBe(test.coupon);
    expect(totals.after.tax).toBeCloseTo(test.tax, 2);
    expect(test.lines.reduce((s, l) => s + l.base, 0) + totals.after.tax - totals.after.discount).toBeCloseTo(test.paid, 2);
  });

  it('QUI-1435) la promoción recibe las unidades de una caja, y ninguna de una lista de cliente', async () => {
    const box = mkLine(1, { quantity: 2, applied_price_tier_id: 5, stock_units_consumed: 24, discount_amount: 5 });
    const list = mkLine(2, { quantity: 2000, applied_price_tier_id: 6, price_unit_quantity: 1000, discount_amount: 5 });
    const ctx = build([box, list, mkLine(3)], { discount_amount: 10 });
    await ctx.service.preview(ORDER_ID, { remove: [{ order_item_id: 3 }] });
    expect(ctx.promotionEngine.quoteDiscounts.mock.calls[0][0].items).toEqual([
      expect.objectContaining({ product_id: 11, applied_price_tier_id: 5, stock_units_consumed: 24 }),
      expect.objectContaining({ product_id: 12, applied_price_tier_id: 6, stock_units_consumed: null }),
    ]);
  });

  it('R3-3) se re-cotiza a la fecha de la orden (as_of / asOf = created_at)', async () => {
    const ctx = build([mkLine(1, { discount_amount: 5 }), mkLine(2, { discount_amount: 5 })], { discount_amount: 10, coupon_code: 'C', coupon_id: 1 });
    await ctx.service.preview(ORDER_ID, { remove: [{ order_item_id: 1 }] });
    expect(ctx.promotionEngine.quoteDiscounts).toHaveBeenCalledWith(expect.objectContaining({ as_of: ctx.order.created_at }));
    expect(ctx.coupons.validate).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ asOf: ctx.order.created_at, orderCouponId: 1, orderState: 'created' }));
  });

  it('R3-4) preview y apply coinciden al centavo en una línea custom con descuento (3.33, imp 0.63, desc 0.5, qty 1 -> 7)', async () => {
    const line = rowless(1, { unit_price: 3.33, total_price: 3.33, discount_amount: 0.5, tax_amount_item: 0.63, tax_rate: null });
    const ctx = build([line], { discount_amount: 0.5 });
    const p = await ctx.service.preview(ORDER_ID, { update: [{ order_item_id: 1, quantity: 7 }] });
    await applyV(ctx, { update: [{ order_item_id: 1, quantity: 7 }] });
    const persisted = Number(ctx.db.order_items.update.mock.calls[0][0].data.tax_amount_item);
    // lo que recalc lee: tax_amount_item redondeado × unidades
    expect(p.totals.after.tax).toBe(Math.round(persisted * 7 * 100) / 100);
  });

  it('R3-5) orden mixta: se conserva la parte manual de la cabecera', async () => {
    const mk = (id: number) => mkLine(id, { quantity: 1, unit_price: 100, total_price: 100, discount_amount: 2.5, order_item_taxes: [] });
    const ctx = build([mk(1), mk(2)], { discount_amount: 15 });
    const p = await ctx.service.preview(ORDER_ID, { remove: [{ order_item_id: 1 }] });
    expect(p.warnings).toContain('El descuento manual de la orden ($10) se mantiene');
    expect(p.totals.after.discount).toBe(12.5); // 2.5 de la línea restante + 10 manual
    await applyV(ctx, { remove: [{ order_item_id: 1 }], reason: 'motivo ok' });
    expect(ctx.orderFlow.recalcOrderTotalsFromActiveLinesInTx).toHaveBeenCalledWith(ctx.db, expect.anything(), ORDER_ID, { discountOverride: 12.5 });
  });

  it.each([['premio', 71], ['cupón normal', undefined]])('QUI-1492) %s: un premio queda apartado con su nuevo descuento antes de tocar los productos', async (_name, loyalty_reward_id) => {
    const ctx = build([mkLine(1, { discount_amount: 5 }), mkLine(2, { discount_amount: 5 })], { discount_amount: 10, coupon_code: 'C', coupon_id: 1 });
    ctx.coupons.validate.mockResolvedValue({ coupon_id: 1, discount_amount: 6, loyalty_reward_id });
    const claim = jest.mocked(claimLoyaltyRewardInTx);
    claim.mockClear();
    await applyV(ctx, { remove: [{ order_item_id: 1 }], reason: 'motivo ok' });
    expect(claim).toHaveBeenCalledTimes(loyalty_reward_id ? 1 : 0);
    if (!loyalty_reward_id) return;
    expect(claim).toHaveBeenCalledWith(
      ctx.db,
      expect.objectContaining({ coupon_id: 1, order_id: ORDER_ID, discount_gross: 6, settled: false }),
    );
    expect(claim.mock.invocationCallOrder[0]).toBeLessThan(
      ctx.orderFlow.cancelOrderItemInTx.mock.invocationCallOrder[0],
    );
  });

  it('R3-6a) coupon_uses.discount_applied de ESTA orden sigue al nuevo descuento del cupón', async () => {
    const ctx = build([mkLine(1, { discount_amount: 5 }), mkLine(2, { discount_amount: 5 })], { discount_amount: 10, coupon_code: 'C', coupon_id: 1 });
    ctx.db.coupon_uses.findFirst.mockResolvedValue({ id: 33, discount_applied: 10 });
    ctx.coupons.validate.mockResolvedValue({ coupon_id: 1, discount_amount: 6 });
    await applyV(ctx, { remove: [{ order_item_id: 1 }], reason: 'motivo ok' });
    expect(ctx.db.coupon_uses.update).toHaveBeenCalledTimes(1);
    expect(ctx.db.coupon_uses.update.mock.calls[0][0].where).toEqual({ id: 33 });
    // solo el monto del cupón (como registerUse en checkout)
    expect(Number(ctx.db.coupon_uses.update.mock.calls[0][0].data.discount_applied)).toBe(6);
  });

  it('R3-7) mensaje propio al editar una orden cobrada o terminal', async () => {
    const paid = build([mkLine(1)]);
    paid.orderFlow.getOrderItemCancelBlock.mockReturnValue({
      code: ErrorCodes.TABLE_SESSION_ITEM_NOT_REMOVABLE,
      message: 'No se puede cancelar un ítem de una orden ya cobrada',
      reason: 'paid',
    });
    const p = await paid.service.preview(ORDER_ID, { update: [{ order_item_id: 1, quantity: 3 }] });
    expect(p.lines[0].blocked_reason).toBe('No se pueden modificar los productos de una orden ya cobrada');
    const done = build([mkLine(1)], { state: 'draft' });
    done.orderFlow.getOrderItemCancelBlock.mockReturnValue({
      code: ErrorCodes.TABLE_SESSION_ITEM_NOT_REMOVABLE,
      message: "No se puede cancelar un ítem en estado 'finished'",
      reason: 'terminal_state',
    });
    const p2 = await done.service.preview(ORDER_ID, { update: [{ order_item_id: 1, quantity: 3 }] });
    expect(p2.lines[0].blocked_reason).toBe("No se pueden modificar los productos de una orden en estado 'draft'");
  });

  describe('QUI-1210 — venta a crédito con abono de Cuentas por Cobrar (sin fila de pago)', () => {
    const changes: Array<[string, any]> = [
      ['quitar', { remove: [{ order_item_id: 1 }], reason: 'motivo ok' }],
      ['bajar cantidad', { update: [{ order_item_id: 1, quantity: 1 }] }],
      ['subir cantidad', { update: [{ order_item_id: 1, quantity: 5 }] }],
    ];
    it.each(changes)('%s: se bloquea en la vista previa y al aplicar, sin escribir', async (_label, dto) => {
      const ctx = build([mkLine(1), mkLine(2)], { payment_form: '2', total_paid: 20 });
      const preview = await ctx.service.preview(ORDER_ID, dto);
      expect(preview.can_apply).toBe(false);
      expect(preview.lines[0].blocked_reason).toContain('venta a crédito que ya tiene abonos');

      await expect(applyV(ctx, dto)).rejects.toMatchObject({
        errorCode: 'ORD_ITEM_CANCEL_CREDIT_PAID_001',
        message: expect.stringContaining('venta a crédito que ya tiene abonos'),
      });
      expect(ctx.orderFlow.cancelOrderItemInTx).not.toHaveBeenCalled();
      expect(ctx.db.order_items.update).not.toHaveBeenCalled();
      expect(ctx.orderFlow.recalcOrderTotalsFromActiveLinesInTx).not.toHaveBeenCalled();
    });

    it('un abono que entra después de la vista previa se detecta bajo el candado', async () => {
      const ctx = build([mkLine(1), mkLine(2)], { payment_form: '2', total_paid: 0 });
      const dto: any = { remove: [{ order_item_id: 1 }], reason: 'motivo ok' };
      const { version } = await ctx.service.preview(ORDER_ID, dto);
      ctx.orderFlow.assertOrderItemsCancellableInTx.mockImplementation(async () => {
        Object.assign(ctx.order, { total_paid: 20 });
      });
      await expect(
        ctx.service.apply(ORDER_ID, { ...dto, expected_version: version }),
      ).rejects.toMatchObject({ errorCode: 'ORD_ITEM_CANCEL_CREDIT_PAID_001' });
      expect(ctx.orderFlow.cancelOrderItemInTx).not.toHaveBeenCalled();
    });

    it.each([
      ['crédito sin abono', { payment_form: '2', total_paid: 0 }],
      ['contado', { payment_form: '1', total_paid: 0 }],
    ])('%s: aplica como antes', async (_label, order) => {
      const ctx = build([mkLine(1), mkLine(2)], order);
      await applyV(ctx, { remove: [{ order_item_id: 1 }], reason: 'motivo ok' });
      expect(ctx.orderFlow.cancelOrderItemInTx).toHaveBeenCalledTimes(1);
    });
  });

  it('R3-7b) apply: la guarda transaccional de cancelación se reescribe usando details.reason', async () => {
    const ctx = build([mkLine(1)]);
    ctx.orderFlow.assertOrderItemsCancellableInTx.mockRejectedValue(
      new VendixHttpException(ErrorCodes.TABLE_SESSION_ITEM_NOT_REMOVABLE, 'No se puede cancelar un ítem de una orden ya cobrada', { reason: 'paid' }),
    );
    await expect(
      ctx.service.apply(ORDER_ID, { update: [{ order_item_id: 1, quantity: 3 }], expected_version: `${VERSION}|x` }),
    ).rejects.toMatchObject({ message: 'No se pueden modificar los productos de una orden ya cobrada' });
  });

  it('R4-1) línea legacy sin filas y tax_amount_item null: el preview no inventa impuesto (= recalc)', async () => {
    const legacy = mkLine(1, {
      product_id: null, products: null, quantity: 1, unit_price: 100, total_price: 100,
      discount_amount: null, tax_amount_item: null, tax_rate: 0.19, order_item_taxes: [],
    });
    const ctx = build([legacy], { discount_amount: 0, tax_amount: 0 });
    const p = await ctx.service.preview(ORDER_ID, { update: [{ order_item_id: 1, quantity: 2 }] });
    expect(p.totals.after.tax).toBe(0);
    await applyV(ctx, { update: [{ order_item_id: 1, quantity: 2 }] });
    expect(ctx.db.order_items.update.mock.calls[0][0].data).not.toHaveProperty('tax_amount_item');
    // en reprice con cupón fijo tampoco aparece impuesto
    const rows = mkLine(2, {
      quantity: 1, unit_price: 100, total_price: 100, discount_amount: 5,
      order_item_taxes: [{ id: 200, tax_rate_id: 1, tax_name: 'IVA', tax_rate: 0.1, tax_amount: 9.5, tax_type: 'iva', is_compound: false, is_inclusive: false }],
    });
    const c2 = build([rows, { ...legacy, id: 3, discount_amount: 0 }], { discount_amount: 5, coupon_code: 'F', coupon_id: 1 });
    c2.coupons.validate.mockResolvedValue({ coupon_id: 1, discount_amount: 8 });
    const p2 = await c2.service.preview(ORDER_ID, { update: [{ order_item_id: 2, quantity: 2 }] });
    // 200 - desc, impuesto solo de la línea con filas; la legacy aporta 0
    const legacyTax = p2.totals.after.tax - Number((p2.totals.after.tax).toFixed(2));
    expect(legacyTax).toBe(0);
    expect(p2.totals.after.tax).toBeLessThanOrEqual(20);
  });

  it('R4-2) re-cotiza con las promociones de la orden (pausadas incluidas) más las automáticas', async () => {
    const ctx = build([mkLine(1, { discount_amount: 5 }), mkLine(2, { discount_amount: 5 })], {
      discount_amount: 10, order_promotions: [{ id: 71, promotion_id: 4 }],
    });
    await ctx.service.preview(ORDER_ID, { remove: [{ order_item_id: 1 }] });
    expect(ctx.promotionEngine.quoteDiscounts).toHaveBeenCalledWith(
      expect.objectContaining({ order_scope: { promotion_ids: [4], include_auto_apply: true }, manual_promotion_ids: [4] }),
    );
  });

  it('R4-3) coupon_uses.discount_applied no se toca si el descuento no cambia (aunque la fila difiera)', async () => {
    const ctx = build([mkLine(1, { discount_amount: 5, order_item_taxes: [] })], { discount_amount: 5, coupon_code: 'C', coupon_id: 1 });
    ctx.db.coupon_uses.findFirst.mockResolvedValue({ id: 33, discount_applied: 7 });
    ctx.coupons.validate.mockResolvedValue({ coupon_id: 1, discount_amount: 5 });
    ctx.db.products.findMany.mockResolvedValue([sellable({ track_inventory: false })]);
    await applyV(ctx, { add: [{ product_id: 11, quantity: 1 }] });
    expect(ctx.db.coupon_uses.update).not.toHaveBeenCalled();
  });

  it('R4-3b) coupon_uses guarda SOLO el monto del cupón: promo $5 + cupón que pasa de 10 a 12 -> 12, no 17', async () => {
    const mk = (id: number) => mkLine(id, { quantity: 1, unit_price: 100, total_price: 100, discount_amount: 7.5, order_item_taxes: [] });
    const ctx = build([mk(1), mk(2)], {
      discount_amount: 15, coupon_code: 'C', coupon_id: 1,
      order_promotions: [{ id: 71, promotion_id: 1, discount_amount: 5 }],
    });
    ctx.promotionEngine.quoteDiscounts.mockResolvedValue({ total_discount: 5, order_promotions_snapshot: [{ promotion_id: 1, discount_amount: 5 }] });
    ctx.coupons.validate.mockResolvedValue({ coupon_id: 1, discount_amount: 12 });
    ctx.db.coupon_uses.findFirst.mockResolvedValue({ id: 33, discount_applied: 10 });
    await applyV(ctx, { remove: [{ order_item_id: 1 }], reason: 'motivo ok' });
    expect(Number(ctx.db.coupon_uses.update.mock.calls[0][0].data.discount_applied)).toBe(12);
  });

  it('R6-1) orden de checkout con cupón solo en coupon_uses + promoción: el cupón no se pierde al editar', async () => {
    const mk = (id: number) => mkLine(id, { quantity: 1, unit_price: 100, total_price: 100, discount_amount: 0, order_item_taxes: [] });
    const ctx = build([mk(1), mk(2)], {
      discount_amount: 15, coupon_code: null, coupon_id: null,
      order_promotions: [{ id: 71, promotion_id: 1, discount_amount: 10 }],
    });
    ctx.promotionEngine.quoteDiscounts.mockResolvedValue({ total_discount: 10, order_promotions_snapshot: [{ promotion_id: 1, discount_amount: 10 }] });
    ctx.coupons.validate.mockResolvedValue({ coupon_id: 9, discount_amount: 5 });
    ctx.db.coupon_uses.findFirst
      .mockResolvedValueOnce({ coupon: { code: 'BIENVENIDA' } })
      .mockResolvedValue({ id: 33, discount_applied: 5 });
    const p = await ctx.service.preview(ORDER_ID, { update: [{ order_item_id: 2, quantity: 2 }] });
    expect(ctx.coupons.validate.mock.calls[0][0].code).toBe('BIENVENIDA');
    expect(p.totals.after.discount).toBe(15);
    expect(p.warnings.join(' ')).not.toContain('$15 → $10');
  });

  // `validate` solo encuentra cupones activos (CPN_FIND_001); con
  // `keepInactiveUsedByOrder` CouponsService cotiza el desactivado que la orden ya usa.
  const keepInactive = (type: 'FIXED_AMOUNT' | 'PERCENTAGE', value: number) =>
    async (d: any, opts?: any) => {
      if (!opts?.keepInactiveUsedByOrder) throw new VendixHttpException(ErrorCodes.CPN_FIND_001);
      const amount = type === 'PERCENTAGE' ? Math.round(d.cart_subtotal * value) / 100 : value;
      return { valid: true, coupon_id: 9, code: d.code, discount_type: type, discount_value: value, discount_amount: amount, kept_inactive: true };
    };

  it('R7-1) cupón usado por la orden y desactivado después: se acepta y conserva su descuento', async () => {
    const mk = (id: number) => mkLine(id, { quantity: 1, unit_price: 100, total_price: 100, discount_amount: 0, order_item_taxes: [] });
    const ctx = build([mk(1), mk(2)], {
      discount_amount: 15, coupon_code: null, coupon_id: null,
      order_promotions: [{ id: 71, promotion_id: 1, discount_amount: 10 }],
    });
    ctx.promotionEngine.quoteDiscounts.mockResolvedValue({ total_discount: 10, order_promotions_snapshot: [{ promotion_id: 1, discount_amount: 10 }] });
    // `validate` solo busca cupones activos: el desactivado da CPN_FIND_001.
    ctx.coupons.validate.mockImplementation(keepInactive('FIXED_AMOUNT', 5));
    ctx.db.coupon_uses.findFirst.mockImplementation(async ({ where }: any) =>
      where.coupon ? { id: 33, discount_applied: 5 } : { coupon: { code: 'BIENVENIDA' } },
    );
    const dto = { update: [{ order_item_id: 2, quantity: 2 }] };
    const p = await ctx.service.preview(ORDER_ID, dto);
    expect(p.can_apply).toBe(true);
    expect(p.totals.after.discount).toBe(15);
    expect(p.warnings.join(' ')).not.toContain('deja de aplicar');
    expect(p.warnings.join(' ')).toContain('El cupón BIENVENIDA está desactivado: se conserva su descuento de $5');
    const lookup = ctx.db.coupon_uses.findFirst.mock.calls.find((c: any) => c[0].where.coupon)[0];
    expect(lookup.where).toEqual({ order_id: ORDER_ID, coupon: { code: 'BIENVENIDA', is_active: false } });
    await applyV(ctx, { ...dto, reason: 'motivo ok' });
    // el monto del cupón no se recalcula ni se reescribe
    expect(ctx.db.coupon_uses.update).not.toHaveBeenCalled();
    expect(ctx.orderFlow.recalcOrderTotalsFromActiveLinesInTx).not.toHaveBeenCalledWith(
      expect.anything(), expect.anything(), ORDER_ID, expect.objectContaining({ discountOverride: expect.anything() }),
    );
  });

  it('R7-2) cupón desactivado que la orden NO usó: sigue bloqueando el cambio', async () => {
    const mk = (id: number) => mkLine(id, { quantity: 1, unit_price: 100, total_price: 100, discount_amount: 5, order_item_taxes: [] });
    const ctx = build([mk(1), mk(2)], { discount_amount: 10, coupon_code: 'VIEJO', coupon_id: 1 });
    ctx.coupons.validate.mockRejectedValue(new VendixHttpException(ErrorCodes.CPN_FIND_001));
    const p = await ctx.service.preview(ORDER_ID, { remove: [{ order_item_id: 1 }] });
    expect(p.can_apply).toBe(false);
    expect(p.warnings.join(' ')).toContain('Con este cambio el cupón VIEJO deja de aplicar (');
    await expect(
      applyV(ctx, { remove: [{ order_item_id: 1 }], reason: 'motivo ok' }),
    ).rejects.toMatchObject({ errorCode: ErrorCodes.ORD_EDIT_PROMOTION_INVALID_001.code });
    expect(ctx.db.orders.update).not.toHaveBeenCalled();
  });

  it('R7-3) cupón desactivado y usado en orden con descuento por línea: el monto se conserva al quitar un producto', async () => {
    const mk = (id: number) => mkLine(id, { quantity: 1, unit_price: 100, total_price: 100, discount_amount: 5, order_item_taxes: [] });
    const ctx = build([mk(1), mk(2)], { discount_amount: 10, coupon_code: 'FIJO10', coupon_id: 1 });
    ctx.coupons.validate.mockImplementation(keepInactive('FIXED_AMOUNT', 10));
    ctx.db.coupon_uses.findFirst.mockResolvedValue({ id: 33, discount_applied: 10 });
    const p = await ctx.service.preview(ORDER_ID, { remove: [{ order_item_id: 1 }] });
    expect(p.can_apply).toBe(true);
    expect(p.totals.after.discount).toBe(10);
    await applyV(ctx, { remove: [{ order_item_id: 1 }], reason: 'motivo ok' });
    expect(ctx.db.coupon_uses.update).not.toHaveBeenCalled();
  });

  it('R7-4) cobro POS guardó TODO el descuento en coupon_uses (promo + cupón): el cupón inactivo no infla el descuento', async () => {
    const mk = (id: number) => mkLine(id, { quantity: 1, unit_price: 100, total_price: 100, discount_amount: 0, order_item_taxes: [] });
    const ctx = build([mk(1), mk(2)], {
      discount_amount: 15, coupon_code: 'POS5', coupon_id: 9,
      order_promotions: [{ id: 71, promotion_id: 1, discount_amount: 10 }],
    });
    ctx.promotionEngine.quoteDiscounts.mockResolvedValue({ total_discount: 10, order_promotions_snapshot: [{ promotion_id: 1, discount_amount: 10 }] });
    ctx.coupons.validate.mockImplementation(keepInactive('FIXED_AMOUNT', 5));
    // `commitCouponUseForOrder` guarda `order.discount_amount` (15), no solo el cupón (5).
    ctx.db.coupon_uses.findFirst.mockResolvedValue({ id: 33, discount_applied: 15 });
    const dto = { update: [{ order_item_id: 2, quantity: 2 }] };
    const p = await ctx.service.preview(ORDER_ID, dto);
    expect(p.can_apply).toBe(true);
    expect(p.totals.after.discount).toBe(15);
    expect(p.warnings.join(' ')).toContain('se conserva su descuento de $5');
    await applyV(ctx, { ...dto, reason: 'motivo ok' });
    expect(ctx.db.coupon_uses.update).not.toHaveBeenCalled();
  });

  it('R7-5) cupón inactivo mayor que el nuevo total: se recorta, se avisa y no se reescribe coupon_uses', async () => {
    const mk = (id: number) => mkLine(id, { quantity: 1, unit_price: 10, total_price: 10, discount_amount: 0, order_item_taxes: [] });
    const ctx = build([mk(1), mk(2)], { discount_amount: 15, coupon_code: null, coupon_id: null });
    ctx.coupons.validate.mockImplementation(keepInactive('FIXED_AMOUNT', 15));
    ctx.db.coupon_uses.findFirst.mockImplementation(async ({ where }: any) =>
      where.coupon ? { id: 33, discount_applied: 15 } : { coupon: { code: 'GRANDE' } },
    );
    const dto = { remove: [{ order_item_id: 1 }] };
    const p = await ctx.service.preview(ORDER_ID, dto);
    expect(p.can_apply).toBe(true);
    expect(p.totals.after.discount).toBe(10);
    expect(p.warnings.join(' ')).toContain('El cupón GRANDE está desactivado: su descuento se reduce de $15 a $10 porque supera el nuevo total');
    await applyV(ctx, { ...dto, reason: 'motivo ok' });
    expect(ctx.db.coupon_uses.update).not.toHaveBeenCalled();
  });

  it('R7-6) checkout: tras recortar el cupón inactivo, volver a subir el carrito recupera su monto de coupon_uses', async () => {
    // Segunda edición: la cabecera quedó recortada en $10, coupon_uses conserva $20.
    const mk = (id: number) => mkLine(id, { quantity: 1, unit_price: 25, total_price: 25, discount_amount: 0, order_item_taxes: [] });
    const ctx = build([mk(1), mk(2)], { discount_amount: 10, coupon_code: null, coupon_id: null });
    ctx.coupons.validate.mockImplementation(keepInactive('FIXED_AMOUNT', 20));
    ctx.db.coupon_uses.findFirst.mockImplementation(async ({ where }: any) =>
      where.coupon ? { id: 33, discount_applied: 20 } : { coupon: { code: 'GRANDE' } },
    );
    const dto = { update: [{ order_item_id: 2, quantity: 2 }] };
    const p = await ctx.service.preview(ORDER_ID, dto);
    expect(p.can_apply).toBe(true);
    expect(p.totals.after.discount).toBe(20);
    expect(p.warnings.join(' ')).toContain('se conserva su descuento de $20');
    await applyV(ctx, { ...dto, reason: 'motivo ok' });
    expect(ctx.db.coupon_uses.update).not.toHaveBeenCalled();
  });

  it('R7-7) regla 1: orden POS sin cobrar (coupon_id, sin fila coupon_uses) con cupón fijo desactivado: se edita y conserva el descuento', async () => {
    const mk = (id: number) => mkLine(id, { quantity: 1, unit_price: 100, total_price: 100, discount_amount: 5, order_item_taxes: [] });
    const ctx = build([mk(1), mk(2)], { discount_amount: 10, coupon_code: 'FIJO10', coupon_id: 9 });
    ctx.coupons.validate.mockImplementation(keepInactive('FIXED_AMOUNT', 10));
    const p = await ctx.service.preview(ORDER_ID, { remove: [{ order_item_id: 1 }] });
    expect(p.can_apply).toBe(true);
    expect(p.totals.after.discount).toBe(10);
    expect(p.warnings.join(' ')).toContain('El cupón FIJO10 está desactivado: se conserva su descuento de $10');
    expect(ctx.coupons.validate).toHaveBeenLastCalledWith(
      expect.objectContaining({ code: 'FIJO10' }),
      expect.objectContaining({ excludeOrderId: ORDER_ID, orderCouponId: 9, keepInactiveUsedByOrder: true }),
    );
  });

  it('R7-8) regla 2: cupón porcentual desactivado se recalcula con su % sobre el nuevo subtotal y lo informa', async () => {
    const mk = (id: number) => mkLine(id, { quantity: 1, unit_price: 100, total_price: 100, discount_amount: 10, order_item_taxes: [] });
    const ctx = build([mk(1), mk(2)], { discount_amount: 20, coupon_code: 'DIEZ', coupon_id: 9 });
    ctx.coupons.validate.mockImplementation(keepInactive('PERCENTAGE', 10));
    ctx.db.coupon_uses.findFirst.mockResolvedValue({ id: 33, discount_applied: 20 });
    const dto = { update: [{ order_item_id: 2, quantity: 3 }] };
    const p = await ctx.service.preview(ORDER_ID, dto);
    expect(p.can_apply).toBe(true);
    // 10 % de $400, no los $20 congelados.
    expect(p.totals.after.discount).toBe(40);
    expect(p.warnings.join(' ')).toContain('El cupón DIEZ (10 %) está desactivado: su descuento se recalcula al 10 % del nuevo subtotal: $40');
    await applyV(ctx, { ...dto, reason: 'motivo ok' });
    expect(ctx.db.coupon_uses.update).toHaveBeenCalledWith({
      where: { id: 33 }, data: { discount_applied: expect.anything() },
    });
    expect(Number(ctx.db.coupon_uses.update.mock.calls[0][0].data.discount_applied)).toBe(40);
  });

  it('R5-2) una promoción que deja de aplicar queda en 0 (no se borra) y vuelve a aplicar al re-agregar', async () => {
    const mk = (id: number, d = 2.5) => mkLine(id, { quantity: 1, unit_price: 100, total_price: 100, discount_amount: d, order_item_taxes: [] });
    const base = { discount_amount: 5, order_promotions: [{ id: 71, promotion_id: 1, discount_amount: 5 }] };
    const ctx = build([mk(1), mk(2)], base);
    ctx.promotionEngine.quoteDiscounts.mockResolvedValue({ total_discount: 0, order_promotions_snapshot: [] });
    const p = await ctx.service.preview(ORDER_ID, { remove: [{ order_item_id: 1 }] });
    expect(p.warnings).toContain('La promoción «Promo X» deja de aplicar con este cambio ($5 → $0)');
    await applyV(ctx, { remove: [{ order_item_id: 1 }], reason: 'motivo ok' });
    expect(ctx.db.order_promotions.deleteMany).not.toHaveBeenCalled();
    expect(Number(ctx.db.order_promotions.updateMany.mock.calls[0][0].data.discount_amount)).toBe(0);
    // la fila en 0 sigue en el alcance y vuelve a aplicar
    const back = build([mk(2, 0)], { discount_amount: 0, order_promotions: [{ id: 71, promotion_id: 1, discount_amount: 0 }] });
    back.promotionEngine.quoteDiscounts.mockResolvedValue({ total_discount: 4, order_promotions_snapshot: [{ promotion_id: 1, discount_amount: 4 }] });
    back.db.products.findMany.mockResolvedValue([sellable({ track_inventory: false })]);
    const p2 = await back.service.preview(ORDER_ID, { add: [{ product_id: 11, quantity: 1 }] });
    expect(back.promotionEngine.quoteDiscounts).toHaveBeenCalledWith(expect.objectContaining({ order_scope: { promotion_ids: [1], include_auto_apply: true } }));
    expect(p2.warnings).toContain('La promoción «Promo X» vuelve a aplicar');
    await applyV(back, { add: [{ product_id: 11, quantity: 1 }] });
    expect(Number(back.db.order_promotions.updateMany.mock.calls[0][0].data.discount_amount)).toBe(4);
  });

  it('R5-3) sin reserva (draft sin mesa) el preview de remove no promete liberar stock', async () => {
    const ctx = build([mkTracked(1, { quantity: 2 }), mkLine(2)], { state: 'draft' });
    const p = await ctx.service.preview(ORDER_ID, { remove: [{ order_item_id: 1 }] });
    expect(p.lines[0].stock_effect).toBe('none');
    expect(p.lines[0].messages.join(' ')).not.toContain('Se liberará la reserva');
    const reserved = build([mkTracked(1, { quantity: 2 }), mkLine(2)], { state: 'created' });
    const p2 = await reserved.service.preview(ORDER_ID, { remove: [{ order_item_id: 1 }] });
    expect(p2.lines[0].stock_effect).toBe('release');
  });

  it('R4-4) recorte del descuento de cabecera: warning "se ajusta de $A a $B"', async () => {
    const ctx = build([mkLine(1), mkLine(2)], { discount_amount: 500 });
    const p = await ctx.service.preview(ORDER_ID, { remove: [{ order_item_id: 1 }] });
    expect(p.warnings.join(' ')).toMatch(/El descuento de la orden se ajusta de \$500 a \$\d+(\.\d+)? porque supera el nuevo total/);
    expect(p.warnings.join(' ')).not.toContain('se mantiene igual');
  });

  it('R4-5) cabecera 0 con cupón: no se redistribuye en líneas, solo cambia la cabecera', async () => {
    const ctx = build([mkLine(1), mkLine(2)], { discount_amount: 0, coupon_code: 'C', coupon_id: 1 });
    ctx.coupons.validate.mockResolvedValue({ coupon_id: 1, discount_amount: 10 });
    const p = await ctx.service.preview(ORDER_ID, { remove: [{ order_item_id: 1 }] });
    expect(p.lines.some((l) => l.action === 'reprice')).toBe(false);
    expect(p.warnings.join(' ')).toContain('El descuento de la promoción/cupón se recalcula: $0 → $10');
    await applyV(ctx, { remove: [{ order_item_id: 1 }], reason: 'motivo ok' });
    expect(ctx.db.order_item_taxes.update).not.toHaveBeenCalled();
    expect(ctx.orderFlow.recalcOrderTotalsFromActiveLinesInTx).toHaveBeenCalledWith(ctx.db, expect.anything(), ORDER_ID, { discountOverride: 10 });
  });

  describe('V) precio por volumen (promoción automática por escalas) como en el POS', () => {
    // Orden POS sin descuento: 5 unidades a $100 con IVA 10 %. La promoción
    // automática por escalas (50+ → 10 %) no aplicaba con 5 unidades.
    const mkVol = (qty: number) => mkLine(1, {
      quantity: qty, unit_price: 100, final_unit_price: 110, total_price: 100 * qty,
      discount_amount: null, tax_amount_item: 10,
      order_item_taxes: [{ id: 100, tax_rate_id: 1, tax_name: 'IVA', tax_rate: 0.1, tax_amount: 10 * qty, tax_type: 'iva', is_compound: false, is_inclusive: false }],
    });
    const buildVol = () => {
      const ctx = build([mkVol(5)], { channel: 'pos', discount_amount: 0, order_promotions: [] });
      ctx.db.promotions.findMany.mockResolvedValue([{ id: 7, name: 'Mayoreo 50+' }]);
      ctx.promotionEngine.quoteDiscounts.mockImplementation(async (input: any) => {
        const qty = input.items[0].quantity;
        const discount = qty >= 50 ? 0.1 * 110 * qty : 0;
        return {
          total_discount: discount,
          order_promotions_snapshot: discount > 0 ? [{ promotion_id: 7, discount_amount: discount }] : [],
        };
      });
      return ctx;
    };

    it('V1) 5 → 50 unidades: entra la escala automática vigente a la fecha de la orden y el total es el del POS', async () => {
      const ctx = buildVol();
      const dto = { update: [{ order_item_id: 1, quantity: 50 }] };
      const p = await ctx.service.preview(ORDER_ID, dto);
      expect(ctx.promotionEngine.quoteDiscounts).toHaveBeenCalledWith(expect.objectContaining({
        order_scope: { promotion_ids: [], include_auto_apply: true },
        as_of: ctx.order.created_at,
      }));
      expect(ctx.promotionEngine.quoteDiscounts.mock.calls[0][0].items[0]).toMatchObject({ quantity: 50, unit_price: 110 });
      // Contrato POS (`applyGrossDiscountToPlannedLines`): descuento bruto 550
      // → base 500, impuesto sobre la base descontada (5000 − 500) × 10 % = 450.
      expect(p.totals.after.subtotal).toBe(5000);
      expect(p.totals.after.discount).toBe(500);
      expect(p.totals.after.tax).toBe(450);
      expect(p.warnings.join(' ')).toContain('La promoción «Mayoreo 50+» aplica con este cambio');
      expect(p.can_apply).toBe(true);

      await applyV(ctx, dto);
      // apply persiste lo mismo que mostró el preview
      expect(ctx.orderFlow.recalcOrderTotalsFromActiveLinesInTx).toHaveBeenCalledWith(
        ctx.db, expect.anything(), ORDER_ID, { discountOverride: 500 },
      );
      const upd = ctx.db.order_items.update.mock.calls.find((c: any) => c[0].where.id === 1)!;
      expect(Number(upd[0].data.discount_amount)).toBe(500);
      expect(Number(upd[0].data.total_price)).toBe(5000);
      const tax = ctx.db.order_item_taxes.update.mock.calls.find((c: any) => c[0].where.id === 100)!;
      expect(Number(tax[0].data.tax_amount)).toBe(450);
      const created = ctx.db.order_promotions.createMany.mock.calls[0][0].data;
      expect(created).toEqual([expect.objectContaining({ order_id: ORDER_ID, promotion_id: 7 })]);
      expect(Number(created[0].discount_amount)).toBe(550);
    });

    it('V2) 5 → 6 unidades: bajo la escala no hay descuento ni filas nuevas', async () => {
      const ctx = buildVol();
      const dto = { update: [{ order_item_id: 1, quantity: 6 }] };
      const p = await ctx.service.preview(ORDER_ID, dto);
      expect(p.totals.after.discount).toBe(0);
      expect(p.totals.after.tax).toBe(60);
      await applyV(ctx, dto);
      expect(ctx.db.order_promotions.createMany).not.toHaveBeenCalled();
    });

    it('V3) si entra la escala y la orden ya tiene un descuento manual, se bloquea (no se mezcla a ciegas)', async () => {
      const ctx = buildVol();
      ctx.order.discount_amount = 20;
      const dto = { update: [{ order_item_id: 1, quantity: 50 }] };
      const p = await ctx.service.preview(ORDER_ID, dto);
      expect(p.can_apply).toBe(false);
      expect(p.warnings.join(' ')).toContain('ya tiene un descuento manual de $20');
      await expect(applyV(ctx, dto)).rejects.toMatchObject({
        errorCode: ErrorCodes.ORD_EDIT_PROMOTION_INVALID_001.code,
      });
      expect(ctx.db.order_items.update).not.toHaveBeenCalled();
    });
  });

  describe('F1) la promoción de producto se reparte sólo entre sus líneas', () => {
    // A: 119 c/u (IVA 19 % incluido, base 100) · B: 100 (excluido). Promo
    // automática 10 % de producto sobre A: al subir A de 1 a 2 entra la promo
    // (23,80 en bruto) y debe quedar TODA en A, no repartida con B.
    const mkA = () => mkLine(1, {
      quantity: 1, unit_price: 100, final_unit_price: 119, total_price: 100,
      discount_amount: 0, tax_amount_item: 19,
      order_item_taxes: [{ id: 100, tax_rate_id: 1, tax_name: 'IVA 19%', tax_rate: 0.19, tax_amount: 19, tax_type: 'iva', is_compound: false, is_inclusive: true }],
    });
    const mkB = () => mkLine(2, {
      quantity: 1, unit_price: 100, final_unit_price: 100, total_price: 100,
      discount_amount: 0, tax_amount_item: 0, order_item_taxes: [],
    });
    const buildF1 = () => {
      const ctx = build([mkA(), mkB()], { channel: 'pos', discount_amount: 0, order_promotions: [] });
      ctx.db.promotions.findMany.mockResolvedValue([{ id: 8, name: '10 % en A' }]);
      ctx.promotionEngine.quoteDiscounts.mockImplementation(async (input: any) => {
        const a = input.items.find((i: any) => i.product_id === 11);
        const discount = a.quantity >= 2 ? Math.round(0.1 * 119 * a.quantity * 100) / 100 : 0;
        return {
          total_discount: discount,
          applied_promotions: discount > 0 ? [{ promotion_id: 8, scope: 'product', discount_amount: discount }] : [],
          items: input.items.map((i: any) => ({
            line_id: i.line_id,
            promotion_discount: i.product_id === 11 ? discount : 0,
          })),
          order_promotions_snapshot: discount > 0 ? [{ promotion_id: 8, discount_amount: discount }] : [],
        };
      });
      return ctx;
    };

    it('F1-1) A 1 → 2: A base 180 / IVA 34,20; B sin descuento', async () => {
      const ctx = buildF1();
      const dto = { update: [{ order_item_id: 1, quantity: 2 }] };
      const p = await ctx.service.preview(ORDER_ID, dto);
      expect(p.totals.after.subtotal).toBe(300);
      expect(p.totals.after.discount).toBe(20);
      expect(p.totals.after.tax).toBe(34.2);

      await applyV(ctx, dto);
      const updA = ctx.db.order_items.update.mock.calls.find((c: any) => c[0].where.id === 1)!;
      expect(Number(updA[0].data.discount_amount)).toBe(20);
      const taxA = ctx.db.order_item_taxes.update.mock.calls.find((c: any) => c[0].where.id === 100)!;
      expect(Number(taxA[0].data.tax_amount)).toBe(34.2);
      const updB = ctx.db.order_items.update.mock.calls.find((c: any) => c[0].where.id === 2);
      expect(Number(updB?.[0].data.discount_amount ?? 0)).toBe(0);
    });
  });

  it('R4-6) si findOne falla post-commit: { order: null, reload_required: true } sin lanzar', async () => {
    const ctx = build([mkLine(1)]);
    ctx.ordersService.findOne.mockRejectedValue(new Error('boom'));
    const res: any = await applyV(ctx, { update: [{ order_item_id: 1, quantity: 3 }] });
    expect(res.order).toBeNull();
    expect(res.reload_required).toBe(true);
    expect(res.summary).toBeDefined();
    expect(res.kitchen).toEqual({ kitchen_ticket_ids: [], stock_warnings: [] });
    expect(ctx.db.order_items.update).toHaveBeenCalled();
  });

  it('R4-7) un change-set que deja la orden sin productos se rechaza en preview y apply', async () => {
    const ctx = build([mkLine(1), mkLine(2)]);
    const dto = { remove: [{ order_item_id: 1 }, { order_item_id: 2 }], reason: 'motivo ok' };
    await expect(ctx.service.preview(ORDER_ID, dto)).rejects.toMatchObject({
      errorCode: ErrorCodes.ORD_ITEM_CHANGES_INVALID_001.code,
      message: expect.stringContaining('La orden debe tener al menos un producto; para anularla usa Cancelar orden'),
    });
    await expect(
      ctx.service.apply(ORDER_ID, { ...dto, expected_version: `${VERSION}|x` }),
    ).rejects.toMatchObject({ errorCode: ErrorCodes.ORD_ITEM_CHANGES_INVALID_001.code });
    expect(ctx.orderFlow.cancelOrderItemInTx).not.toHaveBeenCalled();
  });

  // Tarifa preferencial del cliente sobre líneas existentes (S6, detalle de orden).
  describe('líneas con adiciones (QUI-1277)', () => {
    it('cambiar la cantidad se permite con adiciones por unidad y se bloquea con las de por línea', async () => {
      const perUnit = build([mkLine(1, { order_item_options: [{ scope: 'per_unit' }] })]);
      const ok = await perUnit.service.preview(ORDER_ID, { update: [{ order_item_id: 1, quantity: 3 }] });
      expect(ok.lines[0].blocked).toBe(false);

      const perLine = build([mkLine(1, { order_item_options: [{ scope: 'per_line' }] })]);
      const no = await perLine.service.preview(ORDER_ID, { update: [{ order_item_id: 1, quantity: 3 }] });
      expect(no.lines[0].blocked).toBe(true);
      expect(no.lines[0].blocked_reason).toContain('adición cobrada por línea');
    });
  });

  describe('retier', () => {
    const TIER = {
      id: 82, name: 'Preferencial 10', is_package_unit: false, units_per_package: null,
      discount_percentage: 10, adjustment_type: 'percent_discount', adjustment_value: null, amount_scope: 'per_unit',
    };
    const PRODUCT = { id: 11, base_price: 10, is_on_sale: false, sale_price: null, has_multiple_price_tiers: true };
    const buildTier = (lines: any[], ctxOver: Record<string, any> = { is_owner: true }) => {
      jest.spyOn(RequestContextService, 'getContext').mockReturnValue({ store_id: 4, user_id: 9, ...ctxOver } as any);
      const ctx = build(lines);
      ctx.db.products.findMany.mockResolvedValue([PRODUCT]);
      ctx.db.price_tiers.findMany.mockResolvedValue([TIER]);
      ctx.db.product_price_tier_assignments.findMany.mockResolvedValue([{ product_id: 11, price_tier_id: 82 }]);
      return ctx;
    };

    it('QUI-1277: una línea con adiciones no cambia de tarifa (perdería su valor)', async () => {
      const ctx = buildTier([mkLine(1, { order_item_options: [{ scope: 'per_unit' }] })]);
      const preview = await ctx.service.preview(ORDER_ID, { retier: [{ order_item_id: 1, price_tier_id: 82 }] });
      expect(preview.can_apply).toBe(false);
      expect(preview.lines[0].blocked_reason).toContain('Tiene adiciones');
    });

    it('T1) aplica la tarifa: precio del servidor, impuesto re-tasado y snapshot de tarifa', async () => {
      const ctx = buildTier([mkLine(1), mkLine(2)]);
      const dto = { retier: [{ order_item_id: 1, price_tier_id: 82 }] };
      const preview = await ctx.service.preview(ORDER_ID, dto);
      expect(preview.can_apply).toBe(true);
      expect(preview.lines[0]).toMatchObject({ order_item_id: 1, action: 'reprice', quantity_after: 2 });
      expect(preview.lines[0].messages.join(' ')).toContain('Preferencial 10');

      await applyV(ctx, dto);
      expect(ctx.db.order_items.update).toHaveBeenCalledTimes(1);
      const arg = ctx.db.order_items.update.mock.calls[0][0];
      expect(arg.where).toEqual({ id: 1 });
      expect(arg.data.quantity).toBe(2);
      expect(Number(arg.data.unit_price)).toBe(9);
      expect(Number(arg.data.total_price)).toBe(18);
      expect(Number(arg.data.final_unit_price)).toBe(9.9);
      expect(Number(arg.data.catalog_unit_price)).toBe(9);
      expect(arg.data.applied_price_tier_id).toBe(82);
      expect(arg.data.applied_price_tier_name_snapshot).toBe('Preferencial 10');
      expect(ctx.db.order_item_taxes.update).toHaveBeenCalledTimes(1);
      expect(ctx.db.order_item_taxes.update.mock.calls[0][0].where).toEqual({ id: 100 });
      expect(Number(ctx.db.order_item_taxes.update.mock.calls[0][0].data.tax_amount)).toBe(1.8);
      expect(ctx.stockLevel.releaseReservationQuantity).not.toHaveBeenCalled();
    });

    it('T2) price_tier_id null restaura el precio regular y quita la tarifa', async () => {
      const ctx = buildTier([
        mkLine(1, { unit_price: 9, final_unit_price: 9.9, total_price: 18, applied_price_tier_id: 82 }),
      ]);
      await applyV(ctx, { retier: [{ order_item_id: 1, price_tier_id: null }] });
      const arg = ctx.db.order_items.update.mock.calls[0][0];
      expect(Number(arg.data.unit_price)).toBe(10);
      expect(Number(arg.data.total_price)).toBe(20);
      expect(Number(arg.data.final_unit_price)).toBe(11);
      expect(arg.data.applied_price_tier_id).toBeNull();
      expect(arg.data.applied_price_tier_name_snapshot).toBeNull();
      expect(Number(ctx.db.order_item_taxes.update.mock.calls[0][0].data.tax_amount)).toBe(2);
    });

    it('T3) sin permiso de aplicar tarifas: PRICING_TIER_PERMISSION_DENIED y nada se escribe', async () => {
      const ctx = buildTier([mkLine(1)], { is_owner: false, permissions: [] });
      const dto = { retier: [{ order_item_id: 1, price_tier_id: 82 }] };
      await expect(ctx.service.preview(ORDER_ID, dto)).rejects.toMatchObject({
        errorCode: ErrorCodes.PRICING_TIER_PERMISSION_DENIED.code,
      });
      expect(ctx.db.order_items.update).not.toHaveBeenCalled();
    });

    it('T4) tarifa no habilitada en el producto: PRICE_TIER_NOT_ALLOWED', async () => {
      const ctx = buildTier([mkLine(1)]);
      ctx.db.product_price_tier_assignments.findMany.mockResolvedValue([]);
      await expect(
        ctx.service.preview(ORDER_ID, { retier: [{ order_item_id: 1, price_tier_id: 82 }] }),
      ).rejects.toMatchObject({ errorCode: ErrorCodes.PRICE_TIER_NOT_ALLOWED.code });
    });

    it('T5) una tarifa por paquete se bloquea (se cambia desde el POS)', async () => {
      const ctx = buildTier([mkLine(1)]);
      ctx.db.price_tiers.findMany.mockResolvedValue([{ ...TIER, is_package_unit: true, units_per_package: 6 }]);
      const dto = { retier: [{ order_item_id: 1, price_tier_id: 82 }] };
      const preview = await ctx.service.preview(ORDER_ID, dto);
      expect(preview.can_apply).toBe(false);
      expect(preview.lines[0].blocked_reason).toBe('Esta tarifa es una presentación: cámbiala desde el POS');
      await expect(applyV(ctx, dto)).rejects.toMatchObject({
        errorCode: ErrorCodes.ORD_ITEM_CHANGES_INVALID_001.code,
      });
      expect(ctx.db.order_items.update).not.toHaveBeenCalled();
    });

    it('T6) una línea con precio editado a mano se bloquea (conserva el precio pactado)', async () => {
      const ctx = buildTier([mkLine(1, { is_price_overridden: true })]);
      const preview = await ctx.service.preview(ORDER_ID, { retier: [{ order_item_id: 1, price_tier_id: 82 }] });
      expect(preview.can_apply).toBe(false);
      expect(preview.lines[0].blocked_reason).toBe('Tiene un precio editado a mano; quítalo y agrégalo de nuevo para aplicar la tarifa');
    });

    it('T7) la misma línea en retier y update a la vez se rechaza', async () => {
      const ctx = buildTier([mkLine(1)]);
      await expect(
        ctx.service.preview(ORDER_ID, {
          update: [{ order_item_id: 1, quantity: 3 }],
          retier: [{ order_item_id: 1, price_tier_id: 82 }],
        }),
      ).rejects.toMatchObject({ errorCode: ErrorCodes.ORD_ITEM_CHANGES_INVALID_001.code });
    });

    it('T8) retier hacia la misma tarifa no es un cambio', async () => {
      const ctx = buildTier([mkLine(1, { applied_price_tier_id: 82 })]);
      await expect(
        ctx.service.preview(ORDER_ID, { retier: [{ order_item_id: 1, price_tier_id: 82 }] }),
      ).rejects.toMatchObject({ message: expect.stringContaining('No hay cambios para aplicar') });
    });
  });
});
