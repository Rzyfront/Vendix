import { ErrorCodes, VendixHttpException } from 'src/common/errors';
import { OrderFlowService } from './order-flow.service';

/**
 * QUI-1307 — a POS order whose 100 % coupon leaves the total at $0 (subtotal
 * 157.000, discount 157.000, no payments, every line already delivered) stayed
 * in `draft` forever: «Registrar pago» was disabled (0 ≥ 0 = "already paid")
 * and «Finalizar» only existed from `processing`/`delivered`.
 *
 * Now the order detail offers «Finalizar Orden» (`confirm_delivery`) for a $0
 * order in `draft`/`created`, and `confirmDelivery` closes it without a payment
 * (promote → processing → finished). An order with a balance is unchanged.
 */
describe('QUI-1307 — orden de $0 (cupón del 100 %) se finaliza sin cobro', () => {
  const product = (id: number) => ({
    id,
    cancelled_at: null,
    skip_kds: true,
    delivered_at: new Date('2026-12-19T01:00:00Z'),
    inventory_committed: true,
    products: { product_type: 'physical' },
  });

  /** The real case: POS draft, coupon 100 %, every line delivered. */
  const couponDraft = (overrides: Record<string, unknown> = {}) => ({
    id: 1,
    store_id: 3,
    order_number: 'POS-1',
    state: 'draft',
    channel: 'pos',
    delivery_type: 'direct_delivery',
    shipping_method_id: null,
    payment_form: '1',
    subtotal_amount: '157000.00',
    discount_amount: '157000.00',
    grand_total: '0.00',
    remaining_balance: '0.00',
    total_paid: '0.00',
    active_financial_split_id: null,
    lodging_folio: null,
    service_session_id: null,
    payments: [],
    order_items: [product(10), product(11)],
    stores: { industries: ['retail'], organization_id: 6 },
    ...overrides,
  });

  function build(order: Record<string, unknown>) {
    let state = String(order.state);
    const prisma: any = {
      refunds: { findMany: jest.fn().mockResolvedValue([]) },
      order_items: { findMany: jest.fn().mockResolvedValue([]) },
      table_sessions: { findFirst: jest.fn().mockResolvedValue(null) },
      service_sessions: { findFirst: jest.fn().mockResolvedValue(null) },
      // `restorePreClaimState` (processing → created only from `processing`)
      // and the cash payment form of the uncharged close.
      orders: {
        updateMany: jest.fn(async ({ where, data }: any) => {
          if (where.state !== undefined && where.state !== state) return { count: 0 };
          if (data.state) state = String(data.state);
          return { count: 1 };
        }),
      },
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
    jest
      .spyOn(service as any, 'getOrder')
      .mockImplementation(async () => ({ ...order, state }));
    const promote = jest
      .spyOn(service as any, 'promoteDraftToCreated')
      .mockImplementation(async () => {
        state = 'created';
        return true;
      });
    const updateState = jest
      .spyOn(service as any, 'updateOrderState')
      .mockImplementation(async (_id: unknown, next: unknown) => {
        state = String(next);
        return { id: 1, state };
      });
    const kitchen = jest
      .spyOn(service as any, 'hasPendingKitchenItems')
      .mockResolvedValue(false);
    const invoice = jest
      .spyOn(service as any, 'emitDeliveredOrderInvoiceIfReady')
      .mockResolvedValue(undefined);
    const posInvoice = jest
      .spyOn(service as any, 'emitPosSaleCompletedIfFullyPaid')
      .mockResolvedValue(undefined);
    // Draft stock guard of `promoteDraftToCreated`, run before the coupon.
    const stock = jest
      .spyOn(service as any, 'assertSplitSourceSettleable')
      .mockResolvedValue(undefined);
    const pay = jest.spyOn(service, 'payOrder');
    /** `order.zero_total_sale` events: the uncharged sale's accounting entry. */
    const saleEvents = () =>
      events.emitAsync.mock.calls.filter(([name]) => name === 'order.zero_total_sale');
    return {
      service,
      prisma,
      events,
      promote,
      updateState,
      kitchen,
      invoice,
      posInvoice,
      stock,
      pay,
      saleEvents,
      state: () => state,
    };
  }

  describe('confirmDelivery («Finalizar Orden»)', () => {
    it('finaliza el borrador de $0 sin registrar pago: promueve, pasa a processing y cierra', async () => {
      const t = build(couponDraft());

      await t.service.confirmDelivery(1);

      expect(t.promote).toHaveBeenCalledWith(1, 3);
      expect(t.updateState).toHaveBeenNthCalledWith(1, 1, 'processing', {});
      expect(t.updateState).toHaveBeenNthCalledWith(
        2,
        1,
        'finished',
        expect.objectContaining({ finished_at: expect.any(Date) }),
      );
      expect(t.pay).not.toHaveBeenCalled();
      expect(t.state()).toBe('finished');
    });

    it('una orden de $0 ya creada (sin borrador) también se finaliza', async () => {
      const t = build(couponDraft({ state: 'created' }));

      await t.service.confirmDelivery(1);

      expect(t.promote).not.toHaveBeenCalled();
      expect(t.state()).toBe('finished');
    });

    it('una orden con saldo en borrador conserva el 400 y no cambia de estado', async () => {
      const t = build(
        couponDraft({ grand_total: '157000.00', discount_amount: '0.00' }),
      );

      await expect(t.service.confirmDelivery(1)).rejects.toThrow(
        "Cannot confirm delivery for order in state 'draft'",
      );
      expect(t.promote).not.toHaveBeenCalled();
      expect(t.updateState).not.toHaveBeenCalled();
      expect(t.state()).toBe('draft');
    });

    it('la cuenta de $0 de una mesa abierta no se promueve: se cierra desde Mesas', async () => {
      const t = build(couponDraft());
      t.prisma.table_sessions.findFirst.mockResolvedValue({ id: 44 });

      await expect(t.service.confirmDelivery(1)).rejects.toMatchObject({
        errorCode: 'ORD_FAST_TRACK_INVALID_STATE_001',
      });
      expect(t.promote).not.toHaveBeenCalled();
      expect(t.updateState).not.toHaveBeenCalled();
      expect(t.state()).toBe('draft');
    });

    it('con platos pendientes en cocina no avanza', async () => {
      const t = build(couponDraft());
      t.kitchen.mockResolvedValue(true);

      await expect(t.service.confirmDelivery(1)).rejects.toMatchObject({
        errorCode: 'ORDER_HAS_PENDING_KITCHEN_ITEMS',
      });
      expect(t.promote).not.toHaveBeenCalled();
      expect(t.state()).toBe('draft');
    });

    it('con reparto financiero activo no avanza', async () => {
      const t = build(couponDraft({ active_financial_split_id: 7 }));

      await expect(t.service.confirmDelivery(1)).rejects.toMatchObject({
        errorCode: 'SPLIT_ACCOUNT_LOCKED',
      });
      expect(t.promote).not.toHaveBeenCalled();
      expect(t.state()).toBe('draft');
    });
  });

  /**
   * PR #1981 r1 MAJOR-1 — the $0 close never goes through `flow/pay`, which is
   * where the coupon use is recorded. Without this the order finished with no
   * `coupon_uses` row and `current_uses` untouched, so a single-use 100 %
   * coupon could be applied again and again.
   */
  describe('cupón: el cierre sin cobro registra su uso', () => {
    const COUPON_ID = 9;

    function withCoupon(
      t: ReturnType<typeof build>,
      coupon: { current_uses: number; max_uses: number | null },
    ) {
      t.prisma.$transaction = jest.fn(async (fn: (tx: unknown) => unknown) =>
        fn(t.prisma),
      );
      t.prisma.$queryRaw = jest.fn().mockResolvedValue([{ id: 1, state: 'draft' }]);
      t.prisma.orders = {
        findFirst: jest.fn().mockResolvedValue({
          id: 1,
          coupon_id: COUPON_ID,
          coupon_code: 'GRATIS100',
          customer_id: null,
          subtotal_amount: '157000.00',
          tax_amount: '0.00',
          discount_amount: '157000.00',
          store_id: 3,
          order_items: [
            { total_price: '157000.00', tax_rate: '0', order_item_taxes: [] },
          ],
          order_promotions: [],
        }),
      };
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

    it('«Finalizar Orden» guarda la fila en coupon_uses y suma un uso antes de cambiar el estado', async () => {
      const t = withCoupon(build(couponDraft({ coupon_id: COUPON_ID })), {
        current_uses: 0,
        max_uses: 1,
      });

      await t.service.confirmDelivery(1);

      expect(t.prisma.coupon_uses.create).toHaveBeenCalledTimes(1);
      expect(t.prisma.coupon_uses.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          coupon_id: COUPON_ID,
          order_id: 1,
          discount_applied: 157000,
        }),
      });
      expect(t.prisma.coupons.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ id: COUPON_ID }),
          data: { current_uses: { increment: 1 } },
        }),
      );
      // The order row is locked first (double click) and the use is recorded
      // while the order is still a draft.
      expect(t.prisma.$queryRaw).toHaveBeenCalled();
      expect(t.prisma.coupon_uses.create.mock.invocationCallOrder[0]).toBeLessThan(
        t.promote.mock.invocationCallOrder[0],
      );
      expect(t.state()).toBe('finished');
    });

    it('un cupón agotado bloquea el cierre con un error claro y la orden queda en borrador', async () => {
      const t = withCoupon(build(couponDraft({ coupon_id: COUPON_ID })), {
        current_uses: 1,
        max_uses: 1,
      });

      await expect(t.service.confirmDelivery(1)).rejects.toMatchObject({
        errorCode: 'ORD_ZERO_TOTAL_COUPON_EXHAUSTED_001',
      });
      expect(t.prisma.coupon_uses.create).not.toHaveBeenCalled();
      expect(t.prisma.coupons.updateMany).not.toHaveBeenCalled();
      expect(t.promote).not.toHaveBeenCalled();
      expect(t.updateState).not.toHaveBeenCalled();
      expect(t.state()).toBe('draft');
    });

    it('si otro cobro agota el cupón entre la lectura y el incremento, también bloquea', async () => {
      const t = withCoupon(build(couponDraft({ coupon_id: COUPON_ID })), {
        current_uses: 0,
        max_uses: 1,
      });
      t.prisma.coupons.updateMany.mockResolvedValue({ count: 0 });

      await expect(t.service.confirmDelivery(1)).rejects.toMatchObject({
        errorCode: 'ORD_ZERO_TOTAL_COUPON_EXHAUSTED_001',
      });
      expect(t.promote).not.toHaveBeenCalled();
      expect(t.updateState).not.toHaveBeenCalled();
      expect(t.state()).toBe('draft');
    });

    it('es idempotente: si el uso ya está registrado no lo vuelve a contar y cierra', async () => {
      const t = withCoupon(build(couponDraft({ coupon_id: COUPON_ID })), {
        current_uses: 1,
        max_uses: 1,
      });
      t.prisma.coupon_uses.findFirst.mockResolvedValue({ id: 77 });

      await t.service.confirmDelivery(1);

      expect(t.prisma.coupon_uses.create).not.toHaveBeenCalled();
      expect(t.prisma.coupons.updateMany).not.toHaveBeenCalled();
      expect(t.state()).toBe('finished');
    });

    it('sin cupón no abre transacción ni toca coupon_uses', async () => {
      const t = withCoupon(build(couponDraft()), { current_uses: 0, max_uses: 1 });

      await t.service.confirmDelivery(1);

      expect(t.prisma.$transaction).not.toHaveBeenCalled();
      expect(t.prisma.coupon_uses.create).not.toHaveBeenCalled();
      expect(t.state()).toBe('finished');
    });
  });

  /**
   * PR #1981 r2 MAJOR-1 — the same $0 sale charged in the POS keeps a $0
   * payment whose `payment.received` books DR discount / CR revenue, and
   * `POS_SALE_COMPLETED_EVENT` issues its invoice (base 0, tax 0). The close
   * without a payment must leave the same trace: the sale entry first, then
   * the automatic invoice, once, after the order is finished.
   */
  describe('rastro contable y fiscal del cierre sin cobro', () => {
    it('«Finalizar Orden» asienta la venta (descuento e ingreso) y dispara la factura POS, en ese orden y tras cerrar', async () => {
      const t = build(couponDraft({ tax_amount: '0.00' }));

      await t.service.confirmDelivery(1);

      expect(t.saleEvents()).toHaveLength(1);
      expect(t.saleEvents()[0][1]).toEqual(
        expect.objectContaining({
          order_id: 1,
          store_id: 3,
          organization_id: 6,
          order_number: 'POS-1',
          subtotal_amount: 157000,
          discount_amount: 157000,
          tax_amount: 0,
          shipping_amount: 0,
        }),
      );
      expect(t.posInvoice).toHaveBeenCalledTimes(1);
      expect(t.posInvoice).toHaveBeenCalledWith(1, 'zero_total_finish');

      const saleIndex = t.events.emitAsync.mock.calls.findIndex(
        ([name]) => name === 'order.zero_total_sale',
      );
      const saleOrder = t.events.emitAsync.mock.invocationCallOrder[saleIndex];
      const finishOrder = t.updateState.mock.invocationCallOrder[1];
      expect(finishOrder).toBeLessThan(saleOrder);
      expect(saleOrder).toBeLessThan(t.posInvoice.mock.invocationCallOrder[0]);
    });

    it('el borrador POS sin forma de pago se factura de contado, como su cobro POS; uno ya de contado no se toca', async () => {
      const draft = build(couponDraft({ payment_form: null }));
      await draft.service.confirmDelivery(1);
      expect(draft.prisma.orders.updateMany).toHaveBeenCalledWith({
        where: { id: 1, payment_form: null },
        data: { payment_form: '1' },
      });
      expect(draft.prisma.orders.updateMany.mock.invocationCallOrder[0]).toBeLessThan(
        draft.posInvoice.mock.invocationCallOrder[0],
      );

      const cash = build(couponDraft({ payment_form: '1' }));
      await cash.service.confirmDelivery(1);
      expect(cash.prisma.orders.updateMany).not.toHaveBeenCalled();
      expect(cash.posInvoice).toHaveBeenCalledTimes(1);
    });

    it('un servicio «Sin costo» (sin subtotal ni descuento) se cierra sin asiento ni factura (QUI-1160)', async () => {
      const t = build(
        couponDraft({ subtotal_amount: '0.00', discount_amount: '0.00' }),
      );

      await t.service.confirmDelivery(1);

      expect(t.state()).toBe('finished');
      expect(t.saleEvents()).toHaveLength(0);
      expect(t.posInvoice).not.toHaveBeenCalled();
    });

    it('una orden con saldo no deja asiento ni factura de venta sin cobro', async () => {
      const t = build(
        couponDraft({ grand_total: '157000.00', discount_amount: '0.00' }),
      );

      await expect(t.service.confirmDelivery(1)).rejects.toThrow();
      expect(t.saleEvents()).toHaveLength(0);
      expect(t.posInvoice).not.toHaveBeenCalled();
    });

    it('«Finalizar» de una orden de $0 sin pagos desde delivered (p. ej. cierre cortado por serial) sí asienta y factura (r3 MINOR-1)', async () => {
      const t = build(couponDraft({ state: 'delivered' }));

      await t.service.confirmDelivery(1);

      expect(t.state()).toBe('finished');
      expect(t.saleEvents()).toHaveLength(1);
      expect(t.saleEvents()[0][1]).toEqual(
        expect.objectContaining({
          order_id: 1,
          subtotal_amount: 157000,
          discount_amount: 157000,
        }),
      );
      expect(t.posInvoice).toHaveBeenCalledTimes(1);
      expect(t.posInvoice).toHaveBeenCalledWith(1, 'zero_total_finish');
    });

    it('si el cierre falla con un error técnico (no VendixHttpException) y queda en processing, el reintento de «Finalizar» asienta y factura (r3 MINOR-1)', async () => {
      const t = build(couponDraft());
      const advance = t.updateState.getMockImplementation()!;
      let failedOnce = false;
      t.updateState.mockImplementation(async (id: unknown, next: unknown) => {
        if (next === 'finished' && !failedOnce) {
          failedOnce = true;
          throw new Error('Transaction API error: P2028 timeout');
        }
        return advance(id, next);
      });

      await expect(t.service.confirmDelivery(1)).rejects.toThrow('P2028');
      expect(t.state()).toBe('processing');
      expect(t.saleEvents()).toHaveLength(0);
      expect(t.posInvoice).not.toHaveBeenCalled();

      await t.service.confirmDelivery(1);

      expect(t.state()).toBe('finished');
      expect(t.saleEvents()).toHaveLength(1);
      expect(t.posInvoice).toHaveBeenCalledTimes(1);
      expect(t.posInvoice).toHaveBeenCalledWith(1, 'zero_total_finish');
    });

    it('una orden de $0 ya cobrada en POS (pago de $0 succeeded) que se finaliza desde delivered no repite asiento ni factura', async () => {
      const t = build(
        couponDraft({
          state: 'delivered',
          payments: [{ state: 'succeeded', amount: '0.00', withheld_amount: '0' }],
        }),
      );

      await t.service.confirmDelivery(1);

      expect(t.state()).toBe('finished');
      expect(t.saleEvents()).toHaveLength(0);
      expect(t.posInvoice).not.toHaveBeenCalled();
    });
  });

  /**
   * PR #1981 r2 MINOR-1 — the coupon use and the move to `processing` used to
   * happen before anything checked the finish was possible: a draft without
   * stock consumed the coupon, and a serial failure at the end stranded the
   * order in `processing` (not editable).
   */
  describe('un cierre que no se puede completar no deja la orden varada', () => {
    it('sin stock en el borrador, no se registra el cupón y la orden queda como estaba', async () => {
      const t = build(couponDraft({ coupon_id: 9 }));
      t.prisma.$transaction = jest.fn();
      t.stock.mockRejectedValue(
        new VendixHttpException(ErrorCodes.INV_STOCK_INSUFFICIENT_LINES),
      );

      await expect(t.service.confirmDelivery(1)).rejects.toMatchObject({
        errorCode: 'INV_STOCK_INSUFFICIENT_LINES',
      });
      expect(t.stock).toHaveBeenCalledWith(1, 3, t.prisma);
      expect(t.prisma.$transaction).not.toHaveBeenCalled();
      expect(t.promote).not.toHaveBeenCalled();
      expect(t.updateState).not.toHaveBeenCalled();
      expect(t.state()).toBe('draft');
    });

    it('si el cierre lo bloquea un serial, la orden vuelve a «created» (editable) sin asiento ni factura', async () => {
      const t = build(couponDraft());
      const advance = t.updateState.getMockImplementation()!;
      t.updateState.mockImplementation(async (id: unknown, next: unknown) => {
        if (next === 'finished') {
          throw new VendixHttpException(ErrorCodes.SERIAL_REQUIRED_001);
        }
        return advance(id, next);
      });

      await expect(t.service.confirmDelivery(1)).rejects.toMatchObject({
        errorCode: 'SERIAL_REQUIRED_001',
      });
      expect(t.prisma.orders.updateMany).toHaveBeenCalledWith({
        where: { id: 1, state: 'processing' },
        data: expect.objectContaining({ state: 'created' }),
      });
      expect(t.state()).toBe('created');
      expect(t.saleEvents()).toHaveLength(0);
      expect(t.posInvoice).not.toHaveBeenCalled();
    });

    it('una orden con saldo que falla al cerrar no se toca (comportamiento previo)', async () => {
      const t = build(
        couponDraft({
          state: 'processing',
          grand_total: '157000.00',
          discount_amount: '0.00',
          payments: [{ state: 'succeeded', amount: '157000.00', withheld_amount: '0' }],
        }),
      );
      t.updateState.mockRejectedValue(
        new VendixHttpException(ErrorCodes.SERIAL_REQUIRED_001),
      );

      await expect(t.service.confirmDelivery(1)).rejects.toMatchObject({
        errorCode: 'SERIAL_REQUIRED_001',
      });
      expect(t.prisma.orders.updateMany).not.toHaveBeenCalled();
      expect(t.state()).toBe('processing');
    });
  });

  describe('getAvailableActions', () => {
    const finishRow = (actions: Array<{ code: string }>) =>
      actions.find((a) => a.code === 'confirm_delivery');

    it('el borrador de $0 ofrece «Finalizar Orden» habilitado', async () => {
      const t = build(couponDraft());

      const actions = await t.service.getAvailableActions(1);

      expect(finishRow(actions)).toEqual({
        code: 'confirm_delivery',
        label_key: 'ORD_ACTION_CONFIRM_DELIVERY',
        enabled: true,
      });
      // «Registrar pago» sigue sin ofrecerse: no hay nada que cobrar.
      expect(actions.find((a) => a.code === 'pay')).toMatchObject({ enabled: false });
    });

    it('una orden con saldo no cambia: sin «Finalizar Orden» y con «Registrar pago»', async () => {
      const t = build(
        couponDraft({ grand_total: '157000.00', discount_amount: '0.00' }),
      );

      const actions = await t.service.getAvailableActions(1);

      expect(finishRow(actions)).toBeUndefined();
      expect(actions.find((a) => a.code === 'pay')).toMatchObject({ enabled: true });
    });

    it('la cuenta de $0 de una mesa abierta no ofrece «Finalizar Orden»', async () => {
      const t = build(couponDraft());
      t.prisma.table_sessions.findFirst.mockResolvedValue({ id: 44 });

      const actions = await t.service.getAvailableActions(1);

      expect(finishRow(actions)).toBeUndefined();
    });

    it('un domicilio de $0 sigue por el despacho: sin «Finalizar Orden»', async () => {
      const t = build(couponDraft({ delivery_type: 'home_delivery', shipping_method_id: 2 }));

      const actions = await t.service.getAvailableActions(1);

      expect(finishRow(actions)).toBeUndefined();
    });
  });
});
