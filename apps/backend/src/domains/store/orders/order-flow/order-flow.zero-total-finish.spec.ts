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
    stores: { industries: ['retail'] },
    ...overrides,
  });

  function build(order: Record<string, unknown>) {
    let state = String(order.state);
    const prisma: any = {
      refunds: { findMany: jest.fn().mockResolvedValue([]) },
      order_items: { findMany: jest.fn().mockResolvedValue([]) },
      table_sessions: { findFirst: jest.fn().mockResolvedValue(null) },
      service_sessions: { findFirst: jest.fn().mockResolvedValue(null) },
    };
    const service = new OrderFlowService(
      prisma,
      { emit: jest.fn(), emitAsync: jest.fn().mockResolvedValue([]) } as any,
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
    const pay = jest.spyOn(service, 'payOrder');
    return { service, prisma, promote, updateState, kitchen, invoice, pay, state: () => state };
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
