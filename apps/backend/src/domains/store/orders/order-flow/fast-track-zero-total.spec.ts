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
    return {
      service,
      prisma,
      promote,
      kitchen,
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
  });

  it('un total no cargado no se trata como $0', async () => {
    const t = build({ state: 'created', grand_total: null });

    await expect(t.service.fastTrackOrder(1, {} as any)).rejects.toMatchObject({
      errorCode: 'ORD_FAST_TRACK_PAYMENT_REQUIRED_001',
    });
    expect(t.updateState).not.toHaveBeenCalled();
  });
});
