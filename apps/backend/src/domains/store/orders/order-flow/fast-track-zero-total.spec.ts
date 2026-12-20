import { ErrorCodes, VendixHttpException } from 'src/common/errors';
import { OrderFlowService } from './order-flow.service';

/**
 * QUI-1160 / QUI-1307 — a $0 order (a "Sin costo" service booked from Reservas,
 * a product with a 100 % coupon) closes through "Procesar orden completa"
 * without a payment method.
 * Before the fix it stayed in `created`: `pay` treats it as already paid
 * (0 ≥ 0) and fast-track had no step that moved it to `processing`.
 */
describe('OrderFlowService.fastTrackOrder — orden de $0 (QUI-1160)', () => {
  function build(order: Record<string, unknown>) {
    let state = String(order.state);
    const prisma: any = {
      orders: { findFirst: jest.fn(async () => ({ id: 1, state })) },
      refunds: { findMany: jest.fn().mockResolvedValue([]) },
      order_items: { findMany: jest.fn().mockResolvedValue([]) },
      table_sessions: { findFirst: jest.fn().mockResolvedValue(null) },
      service_sessions: { findFirst: jest.fn().mockResolvedValue(null) },
    };
    const events = { emit: jest.fn(), emitAsync: jest.fn().mockResolvedValue([]) };
    const service = new OrderFlowService(
      prisma,
      events as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
    );
    jest.spyOn(service as any, 'getOrder').mockImplementation(async () => ({
      id: 1,
      store_id: 3,
      order_number: 'O-1',
      delivery_type: 'direct_delivery',
      shipping_method_id: null,
      payment_form: '1',
      payments: [],
      // PR #1683 P2-4: the $0 path is only for orders made of services.
      order_items: [{ id: 10, cancelled_at: null, products: { product_type: 'service' } }],
      ...order,
      state,
    }));
    const updateState = jest
      .spyOn(service as any, 'updateOrderState')
      .mockImplementation(async (_id: unknown, next: unknown) => {
        state = String(next);
        return {} as any;
      });
    const pay = jest.spyOn(service, 'payOrder').mockImplementation(async () => {
      state = 'processing';
      return {} as any;
    });
    const ship = jest
      .spyOn(service, 'shipOrder')
      .mockImplementation(async () => {
        state = 'shipped';
        return {} as any;
      });
    const deliver = jest
      .spyOn(service, 'deliverOrder')
      .mockImplementation(async () => {
        state = 'delivered';
        return {} as any;
      });
    const finish = jest
      .spyOn(service, 'confirmDelivery')
      .mockImplementation(async () => {
        state = 'finished';
        return {} as any;
      });
    jest.spyOn(service as any, 'fastTrackIncludes').mockReturnValue({});
    const promote = jest
      .spyOn(service as any, 'promoteDraftToCreated')
      .mockImplementation(async () => {
        state = 'created';
      });
    const kitchen = jest
      .spyOn(service as any, 'hasPendingKitchenItems')
      .mockResolvedValue(false);
    // Draft stock guard of `promoteDraftToCreated`, run before the coupon.
    const stock = jest
      .spyOn(service as any, 'assertSplitSourceSettleable')
      .mockResolvedValue(undefined);
    const posInvoice = jest
      .spyOn(service as any, 'emitPosSaleCompletedIfFullyPaid')
      .mockResolvedValue(undefined);
    /** `order.zero_total_sale` events: the uncharged sale's accounting entry. */
    const saleEvents = () =>
      events.emitAsync.mock.calls.filter(([name]) => name === 'order.zero_total_sale');
    return {
      service,
      prisma,
      events,
      promote,
      kitchen,
      stock,
      posInvoice,
      saleEvents,
      updateState,
      pay,
      ship,
      deliver,
      finish,
      state: () => state,
    };
  }

  it('cierra la orden de $0 sin pedir medio de pago ni registrar cobro', async () => {
    const t = build({ state: 'created', grand_total: 0, remaining_balance: 0 });

    await t.service.fastTrackOrder(1, {} as any);

    expect(t.pay).not.toHaveBeenCalled();
    expect(t.updateState).toHaveBeenCalledWith(1, 'processing', {});
    expect(t.ship).toHaveBeenCalled();
    expect(t.deliver).toHaveBeenCalled();
    expect(t.finish).toHaveBeenCalled();
    expect(t.state()).toBe('finished');
  });

  it('también cierra la orden de $0 que quedó en pending_payment (pedido online)', async () => {
    const t = build({
      state: 'pending_payment',
      grand_total: '0.00',
      remaining_balance: 0,
      payments: [{ id: 5, state: 'pending', amount: 0 }],
    });

    await t.service.fastTrackOrder(1, {} as any);

    expect(t.pay).not.toHaveBeenCalled();
    expect(t.updateState).toHaveBeenCalledWith(1, 'processing', {});
    expect(t.state()).toBe('finished');
  });

  it('una orden de $0 con platos pendientes en cocina no avanza', async () => {
    const t = build({ state: 'created', grand_total: 0, remaining_balance: 0 });
    t.kitchen.mockResolvedValue(true);

    await expect(t.service.fastTrackOrder(1, {} as any)).rejects.toMatchObject({
      errorCode: 'ORDER_HAS_PENDING_KITCHEN_ITEMS',
    });
    expect(t.updateState).not.toHaveBeenCalled();
    expect(t.ship).not.toHaveBeenCalled();
    expect(t.state()).toBe('created');
  });

  it('una orden con saldo sigue exigiendo el medio de pago', async () => {
    const t = build({
      state: 'created',
      grand_total: 50000,
      remaining_balance: 50000,
    });

    await expect(t.service.fastTrackOrder(1, {} as any)).rejects.toMatchObject({
      errorCode: 'ORD_FAST_TRACK_PAYMENT_REQUIRED_001',
    });
    expect(t.updateState).not.toHaveBeenCalled();
    expect(t.pay).not.toHaveBeenCalled();
  });

  describe('PR #1683 P2-1: un borrador de $0 solo se promueve si nadie más lo gestiona', () => {
    const draft = { state: 'draft', grand_total: 0, remaining_balance: 0 };

    it('el borrador libre («Guardar orden» → «Procesar completa») se promueve y se cierra', async () => {
      const t = build(draft);

      await t.service.fastTrackOrder(1, {} as any);

      expect(t.promote).toHaveBeenCalledWith(1, 3);
      expect(t.state()).toBe('finished');
    });

    it('la cuenta de una mesa abierta no se promueve: se cierra desde Mesas', async () => {
      const t = build(draft);
      t.prisma.table_sessions.findFirst.mockResolvedValue({ id: 44 });

      await expect(t.service.fastTrackOrder(1, {} as any)).rejects.toMatchObject({
        errorCode: 'ORD_FAST_TRACK_INVALID_STATE_001',
      });
      expect(t.prisma.table_sessions.findFirst).toHaveBeenCalledWith({
        where: { order_id: 1, store_id: 3, closed_at: null },
        select: { id: true },
      });
      expect(t.promote).not.toHaveBeenCalled();
      expect(t.updateState).not.toHaveBeenCalled();
      expect(t.state()).toBe('draft');
    });

    it('la cuenta de una sesión de servicio en curso no se promueve', async () => {
      const t = build({ ...draft, service_session_id: 8 });
      t.prisma.service_sessions.findFirst.mockResolvedValue({ id: 8 });

      await expect(t.service.fastTrackOrder(1, {} as any)).rejects.toMatchObject({
        errorCode: 'ORD_FAST_TRACK_INVALID_STATE_001',
      });
      expect(t.prisma.service_sessions.findFirst).toHaveBeenCalledWith({
        where: {
          store_id: 3,
          status: { in: ['open', 'paused'] },
          OR: [{ order_id: 1 }, { rental_order_id: 1 }, { id: 8 }],
        },
        select: { id: true },
      });
      expect(t.promote).not.toHaveBeenCalled();
      expect(t.state()).toBe('draft');
    });

    it('el folio de una reserva de hotel no se promueve: se gestiona desde Hotelería', async () => {
      const t = build({ ...draft, lodging_folio: { id: 9 } });

      await expect(t.service.fastTrackOrder(1, {} as any)).rejects.toMatchObject({
        errorCode: 'ORD_STATUS_001',
      });
      expect(t.promote).not.toHaveBeenCalled();
      expect(t.state()).toBe('draft');
    });

    it('una orden de $0 ya creada no consulta mesas ni sesiones (sin regresión)', async () => {
      const t = build({ state: 'created', grand_total: 0, remaining_balance: 0 });

      await t.service.fastTrackOrder(1, {} as any);

      expect(t.prisma.table_sessions.findFirst).not.toHaveBeenCalled();
      expect(t.prisma.service_sessions.findFirst).not.toHaveBeenCalled();
      expect(t.state()).toBe('finished');
    });
  });

  describe('QUI-1307: la orden de $0 con productos (cupón del 100 %) también se cierra sin cobro', () => {
    const product = (product_type: string) => ({ id: 11, cancelled_at: null, products: { product_type } });

    it('orden de $0 con un producto (cupón del 100 %): se cierra sin pedir medio de pago ni cobrar', async () => {
      const t = build({
        state: 'created',
        grand_total: 0,
        remaining_balance: 0,
        subtotal_amount: 80000,
        discount_amount: 80000,
        order_items: [product('physical')],
      });

      await t.service.fastTrackOrder(1, {} as any);

      expect(t.pay).not.toHaveBeenCalled();
      expect(t.updateState).toHaveBeenCalledWith(1, 'processing', {});
      expect(t.ship).toHaveBeenCalled();
      expect(t.deliver).toHaveBeenCalled();
      expect(t.finish).toHaveBeenCalled();
      expect(t.state()).toBe('finished');
    });

    it('el borrador POS de $0 con productos ya entregados se promueve y se cierra', async () => {
      const t = build({
        state: 'draft',
        grand_total: 0,
        remaining_balance: 0,
        subtotal_amount: 157000,
        discount_amount: 157000,
        order_items: [product('physical'), { ...product('physical'), id: 12 }],
      });

      await t.service.fastTrackOrder(1, {} as any);

      expect(t.promote).toHaveBeenCalledWith(1, 3);
      expect(t.pay).not.toHaveBeenCalled();
      expect(t.state()).toBe('finished');
    });

    it('orden de $0 mixta (servicio + producto con cupón): se cierra', async () => {
      const t = build({
        state: 'created',
        grand_total: 0,
        remaining_balance: 0,
        order_items: [{ id: 10, cancelled_at: null, products: { product_type: 'service' } }, product('prepared')],
      });

      await t.service.fastTrackOrder(1, {} as any);

      expect(t.pay).not.toHaveBeenCalled();
      expect(t.state()).toBe('finished');
    });

    it('una orden de productos con saldo sigue exigiendo el medio de pago', async () => {
      const t = build({
        state: 'draft',
        grand_total: 157000,
        remaining_balance: 0,
        order_items: [product('physical')],
      });

      await expect(t.service.fastTrackOrder(1, {} as any)).rejects.toMatchObject({
        errorCode: 'ORD_FAST_TRACK_PAYMENT_REQUIRED_001',
      });
      expect(t.promote).not.toHaveBeenCalled();
      expect(t.updateState).not.toHaveBeenCalled();
      expect(t.state()).toBe('draft');
    });

    it('un producto cancelado no cuenta: la orden de $0 de servicios se cierra', async () => {
      const t = build({
        state: 'created',
        grand_total: 0,
        remaining_balance: 0,
        order_items: [
          { id: 10, cancelled_at: null, products: { product_type: 'service' } },
          { ...product('physical'), cancelled_at: new Date('2026-12-01T00:00:00Z') },
        ],
      });

      await t.service.fastTrackOrder(1, {} as any);

      expect(t.state()).toBe('finished');
    });

    it('si todas las líneas están canceladas no toma el camino de $0 ni consume el cupón (r3 MINOR-2)', async () => {
      const t = build({
        state: 'created',
        grand_total: 0,
        remaining_balance: 0,
        coupon_id: 9,
        order_items: [
          { ...product('physical'), cancelled_at: new Date('2026-12-01T00:00:00Z') },
        ],
      });
      t.prisma.$transaction = jest.fn();

      await t.service.fastTrackOrder(1, {} as any);

      expect(t.prisma.$transaction).not.toHaveBeenCalled();
      expect(t.updateState).not.toHaveBeenCalled();
      expect(t.ship).not.toHaveBeenCalled();
      expect(t.deliver).not.toHaveBeenCalled();
      expect(t.finish).not.toHaveBeenCalled();
      expect(t.saleEvents()).toHaveLength(0);
      expect(t.state()).toBe('created');
    });

    it('sin líneas tampoco toma el camino de $0 ni consume el cupón (r3 MINOR-2)', async () => {
      const t = build({
        state: 'created',
        grand_total: 0,
        remaining_balance: 0,
        coupon_id: 9,
        order_items: [],
      });
      t.prisma.$transaction = jest.fn();

      await t.service.fastTrackOrder(1, {} as any);

      expect(t.prisma.$transaction).not.toHaveBeenCalled();
      expect(t.updateState).not.toHaveBeenCalled();
      expect(t.state()).toBe('created');
    });
  });

  /**
   * PR #1981 r1 MAJOR-1 — «Procesar orden completa» on a $0 order never goes
   * through `flow/pay`, so it must record the coupon use itself: for product
   * orders and for the service-only orders that already used this path.
   */
  describe('cupón: «Procesar orden completa» de $0 registra su uso', () => {
    const COUPON_ID = 9;

    function withCoupon(
      t: ReturnType<typeof build>,
      coupon: { current_uses: number; max_uses: number | null },
    ) {
      t.prisma.$transaction = jest.fn(async (fn: (tx: unknown) => unknown) =>
        fn(t.prisma),
      );
      t.prisma.$queryRaw = jest.fn().mockResolvedValue([{ id: 1, state: 'draft' }]);
      t.prisma.orders.findFirst = jest.fn().mockResolvedValue({
        id: 1,
        coupon_id: COUPON_ID,
        coupon_code: 'GRATIS100',
        customer_id: null,
        subtotal_amount: '80000.00',
        tax_amount: '0.00',
        discount_amount: '80000.00',
        store_id: 3,
        order_items: [{ total_price: '80000.00', tax_rate: '0', order_item_taxes: [] }],
        order_promotions: [],
      });
      t.prisma.coupon_uses = {
        findFirst: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockResolvedValue({ id: 1 }),
      };
      t.prisma.coupons = {
        findFirst: jest
          .fn()
          .mockResolvedValue({ id: COUPON_ID, is_active: true, ...coupon }),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      };
      return t;
    }

    const zeroTotal = { grand_total: 0, remaining_balance: 0, coupon_id: COUPON_ID };

    it('borrador POS de $0 con productos: registra el uso antes de promover y cierra', async () => {
      const t = withCoupon(
        build({
          ...zeroTotal,
          state: 'draft',
          order_items: [{ id: 11, cancelled_at: null, products: { product_type: 'physical' } }],
        }),
        { current_uses: 0, max_uses: 1 },
      );

      await t.service.fastTrackOrder(1, {} as any);

      expect(t.prisma.coupon_uses.create).toHaveBeenCalledTimes(1);
      expect(t.prisma.coupon_uses.create).toHaveBeenCalledWith({
        data: expect.objectContaining({ coupon_id: COUPON_ID, order_id: 1 }),
      });
      expect(t.prisma.coupons.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({ data: { current_uses: { increment: 1 } } }),
      );
      expect(t.prisma.coupon_uses.create.mock.invocationCallOrder[0]).toBeLessThan(
        t.promote.mock.invocationCallOrder[0],
      );
      expect(t.pay).not.toHaveBeenCalled();
      expect(t.state()).toBe('finished');
    });

    it('orden de $0 solo de servicios (ruta de QUI-1160): también registra el uso', async () => {
      const t = withCoupon(build({ ...zeroTotal, state: 'created' }), {
        current_uses: 0,
        max_uses: null,
      });

      await t.service.fastTrackOrder(1, {} as any);

      expect(t.prisma.coupon_uses.create).toHaveBeenCalledTimes(1);
      expect(t.state()).toBe('finished');
    });

    it('un cupón agotado bloquea el cierre y la orden no avanza', async () => {
      const t = withCoupon(build({ ...zeroTotal, state: 'draft' }), {
        current_uses: 3,
        max_uses: 3,
      });

      await expect(t.service.fastTrackOrder(1, {} as any)).rejects.toMatchObject({
        errorCode: 'ORD_ZERO_TOTAL_COUPON_EXHAUSTED_001',
      });
      expect(t.prisma.coupon_uses.create).not.toHaveBeenCalled();
      expect(t.promote).not.toHaveBeenCalled();
      expect(t.updateState).not.toHaveBeenCalled();
      expect(t.ship).not.toHaveBeenCalled();
      expect(t.state()).toBe('draft');
    });
  });

  /**
   * PR #1981 r2 MAJOR-1 — «Procesar orden completa» of a $0 order closed
   * without a payment leaves the trace of its POS charge: the sale entry
   * (DR discount / CR revenue) and then the automatic invoice, once.
   */
  describe('rastro contable y fiscal del cierre sin cobro', () => {
    const couponOrder = {
      state: 'draft',
      grand_total: 0,
      remaining_balance: 0,
      subtotal_amount: 80000,
      discount_amount: 80000,
      tax_amount: 0,
      channel: 'pos',
      stores: { organization_id: 6 },
      order_items: [{ id: 11, cancelled_at: null, products: { product_type: 'physical' } }],
    };

    it('orden de $0 por cupón: asienta la venta y dispara la factura una sola vez, después de cerrar', async () => {
      const t = build(couponOrder);
      // Let the real `confirmDelivery` run so we verify the actual handoff:
      // `confirmDelivery` recognizes the sale once and `fastTrackOrder` does
      // not repeat it.
      t.finish.mockRestore();
      jest
        .spyOn(t.service as any, 'emitDeliveredOrderInvoiceIfReady')
        .mockResolvedValue(undefined);

      await t.service.fastTrackOrder(1, {} as any);

      expect(t.state()).toBe('finished');
      expect(t.saleEvents()).toHaveLength(1);
      expect(t.saleEvents()[0][1]).toEqual(
        expect.objectContaining({
          order_id: 1,
          store_id: 3,
          organization_id: 6,
          subtotal_amount: 80000,
          discount_amount: 80000,
          tax_amount: 0,
        }),
      );
      expect(t.posInvoice).toHaveBeenCalledTimes(1);
      expect(t.posInvoice).toHaveBeenCalledWith(1, 'zero_total_finish');
      const saleIndex = t.events.emitAsync.mock.calls.findIndex(
        ([name]) => name === 'order.zero_total_sale',
      );
      const finishUpdateIndex = t.updateState.mock.calls.findIndex(
        ([, next]) => next === 'finished',
      );
      expect(t.updateState.mock.invocationCallOrder[finishUpdateIndex]).toBeLessThan(
        t.events.emitAsync.mock.invocationCallOrder[saleIndex],
      );
      expect(t.events.emitAsync.mock.invocationCallOrder[saleIndex]).toBeLessThan(
        t.posInvoice.mock.invocationCallOrder[0],
      );
    });

    it('si el fast-track se corta en deliverOrder (p. ej. serial pendiente), al finalizar luego desde delivered sí asienta y factura (r3 MINOR-1)', async () => {
      const t = build(couponOrder);
      t.finish.mockRestore();
      jest
        .spyOn(t.service as any, 'emitDeliveredOrderInvoiceIfReady')
        .mockResolvedValue(undefined);
      t.deliver.mockRejectedValueOnce(
        new VendixHttpException(ErrorCodes.SERIAL_REQUIRED_001),
      );

      await expect(t.service.fastTrackOrder(1, {} as any)).rejects.toMatchObject({
        errorCode: 'SERIAL_REQUIRED_001',
      });
      expect(t.state()).toBe('shipped');
      expect(t.saleEvents()).toHaveLength(0);
      expect(t.posInvoice).not.toHaveBeenCalled();

      // El operador asigna el serial, confirma entrega y finaliza la orden.
      await t.service.deliverOrder(1, {} as any);
      await t.service.confirmDelivery(1);

      expect(t.state()).toBe('finished');
      expect(t.saleEvents()).toHaveLength(1);
      expect(t.posInvoice).toHaveBeenCalledTimes(1);
      expect(t.posInvoice).toHaveBeenCalledWith(1, 'zero_total_finish');
    });

    it('con confirm_delivery: false se detiene en shipped sin asentar ni facturar antes de cerrar', async () => {
      const t = build(couponOrder);

      await t.service.fastTrackOrder(1, { confirm_delivery: false } as any);

      expect(t.state()).toBe('shipped');
      expect(t.deliver).not.toHaveBeenCalled();
      expect(t.finish).not.toHaveBeenCalled();
      expect(t.saleEvents()).toHaveLength(0);
      expect(t.posInvoice).not.toHaveBeenCalled();
    });

    it('un servicio «Sin costo» se cierra sin asiento ni factura (QUI-1160)', async () => {
      const t = build({
        state: 'created',
        grand_total: 0,
        remaining_balance: 0,
        subtotal_amount: 0,
        discount_amount: 0,
      });

      await t.service.fastTrackOrder(1, {} as any);

      expect(t.state()).toBe('finished');
      expect(t.saleEvents()).toHaveLength(0);
      expect(t.posInvoice).not.toHaveBeenCalled();
    });

    it('una orden con saldo se cobra por su camino: sin asiento de venta sin cobro', async () => {
      const t = build({ state: 'created', grand_total: 50000, remaining_balance: 50000 });

      await t.service.fastTrackOrder(1, { payment: { store_payment_method_id: 1 } } as any);

      expect(t.pay).toHaveBeenCalled();
      expect(t.saleEvents()).toHaveLength(0);
      expect(t.posInvoice).not.toHaveBeenCalled();
    });

    it('sin stock en el borrador, no se registra el cupón ni avanza (r2 MINOR-1)', async () => {
      const t = build({ ...couponOrder, coupon_id: 9 });
      t.prisma.$transaction = jest.fn();
      t.stock.mockRejectedValue(
        new VendixHttpException(ErrorCodes.INV_STOCK_INSUFFICIENT_LINES),
      );

      await expect(t.service.fastTrackOrder(1, {} as any)).rejects.toMatchObject({
        errorCode: 'INV_STOCK_INSUFFICIENT_LINES',
      });
      expect(t.prisma.$transaction).not.toHaveBeenCalled();
      expect(t.promote).not.toHaveBeenCalled();
      expect(t.updateState).not.toHaveBeenCalled();
      expect(t.saleEvents()).toHaveLength(0);
      expect(t.state()).toBe('draft');
    });
  });

  it('un total no cargado no se trata como $0', async () => {
    const t = build({ state: 'created', grand_total: null });

    await expect(t.service.fastTrackOrder(1, {} as any)).rejects.toMatchObject({
      errorCode: 'ORD_FAST_TRACK_PAYMENT_REQUIRED_001',
    });
    expect(t.updateState).not.toHaveBeenCalled();
  });
});
