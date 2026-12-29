import { OperationalNoticesListener } from './operational-notices.listener';

describe('OperationalNoticesListener', () => {
  const make = (off: string[] = []) => {
    const flow_policy = {
      resolveEmission: jest.fn(async (_store: number, type: string) => ({ flow_key: type, enabled: !off.includes(type) })),
    };
    const notifications = {
      createAndBroadcast: jest.fn().mockResolvedValue({ id: 1 }),
      createForStoreAdmins: jest.fn().mockResolvedValue({ id: 2 }),
    };
    const prisma: any = {
      inventory_locations: { findFirst: jest.fn().mockResolvedValue({ name: 'Bodega Norte' }) },
      cash_register_sessions: {
        findFirst: jest.fn().mockResolvedValue({
          register: { name: 'Caja 1' },
          closed_by_user: { first_name: 'Ana', last_name: 'Pérez' },
        }),
      },
      payroll_runs: {
        findFirst: jest.fn().mockResolvedValue({ store_id: 5, payroll_number: 'NOM-001' }),
      },
      stores: { findUnique: jest.fn().mockResolvedValue({ timezone: 'America/Bogota' }) },
      subscription_plans: { findFirst: jest.fn().mockResolvedValue({ name: 'Navidad' }) },
      orders: {
        findFirst: jest.fn().mockResolvedValue({ order_number: 'ORD-9', stores: { timezone: 'America/Bogota' } }),
      },
    };
    // Models GlobalPrismaService does not expose are read from its base client.
    prisma.withoutScope = jest.fn(() => prisma);
    const listener = new OperationalNoticesListener(notifications as any, prisma, flow_policy as any);
    return { listener, notifications, prisma, flow_policy };
  };

  const call = (n: ReturnType<typeof make>, index = 0) => n.notifications.createAndBroadcast.mock.calls[index];

  it('payment.failed -> payment_failed with the order, amount and gateway reason', async () => {
    const n = make();
    await n.listener.handlePaymentFailed({
      store_id: 3,
      order_id: 12,
      order_number: 'ORD-12',
      payment_id: 77,
      amount: 11900,
      reason: 'Fondos insuficientes',
      customer_id: 5,
    });
    const [store, type, title, body, data] = call(n);
    expect([store, type, title]).toEqual([3, 'payment_failed', 'Pago rechazado']);
    expect(body).toContain('ORD-12');
    expect(body).toContain('Fondos insuficientes');
    expect(data).toEqual(expect.objectContaining({ order_id: 12, payment_id: 77, route: '/admin/orders/sales/12' }));
  });

  it('dinero en línea por revisar -> aviso de pago tardío con su orden (QUI-1406)', async () => {
    const n = make();
    await n.listener.handleOnlineMoneyAttention({
      store_id: 3, title: 'Addi canceló una compra tardía', body: 'x', amount: 200000, reason: 'addi_late_returned', order_id: 12,
    });
    const [store, type, , , data] = call(n);
    expect([store, type]).toEqual([3, 'payment_received']);
    expect(data).toEqual(expect.objectContaining({ flow_variant: 'late_payment', route: '/admin/orders/sales/12' }));
  });

  it('payment.failed de un pago en línea vencido no dice que la pasarela lo rechazó', async () => {
    const n = make();
    await n.listener.handlePaymentFailed({
      store_id: 3, order_id: 12, order_number: 'ORD-12', payment_id: 77, amount: 11900,
      reason: 'El pago en línea venció sin confirmarse.', customer_id: 5, expired: true,
    });
    const [, type, title, body] = call(n);
    expect([type, title]).toEqual(['payment_failed', 'Pago en línea vencido']);
    expect(body).toContain('venció sin confirmarse');
    expect(body).not.toContain('rechazó');
  });

  it('credit.online_payment_unapplied -> late payment notice with the money left to reconcile', async () => {
    const n = make();
    await n.listener.handleCreditOnlinePaymentUnapplied({
      store_id: 3, order_id: 12, order_number: 'ORD-12', payment_id: 77, amount: 30000, unapplied_amount: 20000,
    });
    const [store, type, title, body, data] = call(n);
    expect([store, type, title]).toEqual([3, 'payment_received', 'Pago en línea por conciliar']);
    expect(body).toContain('$20.000 no se aplicó');
    expect(data).toEqual(expect.objectContaining({ flow_variant: 'late_payment', payment_id: 77 }));
  });

  it.each([
    ['to_close', 'Wompi ya devolvió un pago', 'completa el reembolso por «Pasarela de pago»'],
    ['paid_twice', 'Posible devolución doble', 'dos veces'],
    ['failed', 'Wompi ya devolvió un pago', 'no lo devuelvas otra vez'],
    ['no_refund', 'Wompi ya devolvió un pago', 'no tiene reembolso en Vendix'],
  ] as const)('refund.gateway_void_noticed (%s) -> late payment notice linking the order', async (outcome, title, text) => {
    const n = make();
    await n.listener.handleGatewayVoidNoticed({
      store_id: 3, order_id: 12, order_number: 'ORD-12', payment_id: 77, refund_id: 9, amount: 30000, outcome,
    });
    const [store, type, noticeTitle, body, data] = call(n);
    expect([store, type, noticeTitle]).toEqual([3, 'payment_received', title]);
    expect(body).toContain('Wompi devolvió $30.000 del pedido ORD-12');
    expect(body).toContain(text);
    expect(data).toEqual(expect.objectContaining({
      flow_variant: 'late_payment', refund_id: 9, route: '/admin/orders/sales/12',
    }));
  });

  it.each([
    [false, 'Falta devolver un pago', 'no devolvió $30.000'],
    [true, 'Devolución sin confirmar', 'todavía no confirma la devolución de $30.000'],
  ])('refund.cancellation_unreturned (awaiting: %s) -> late payment notice linking the order', async (awaiting_gateway, title, text) => {
    const n = make();
    await n.listener.handleCancellationUnreturned({
      store_id: 3, order_id: 12, order_number: 'ORD-12', refund_id: 9, amount: 30000, awaiting_gateway,
    });
    const [store, type, noticeTitle, body, data] = call(n);
    expect([store, type, noticeTitle]).toEqual([3, 'payment_received', title]);
    expect(body).toContain('ORD-12');
    expect(body).toContain(text);
    expect(data).toEqual(expect.objectContaining({
      flow_variant: 'late_payment', refund_id: 9, route: '/admin/orders/sales/12',
    }));
  });

  it('refund.cancellation_unreturned of an abono paid with customer credit does not blame the gateway', async () => {
    const n = make();
    await n.listener.handleCancellationUnreturned({
      store_id: 3, order_id: 12, order_number: 'ORD-12', refund_id: 9, amount: 20000,
      awaiting_gateway: false, customer_credit: true,
    });
    const [, , title, body] = call(n);
    expect(title).toBe('Falta devolver un pago');
    expect(body).toContain('falta devolverle al cliente $20.000');
    expect(body).not.toContain('pasarela');
  });

  it('stock.out -> out_of_stock naming the product and the location of the same store', async () => {
    const n = make();
    await n.listener.handleStockOut({ store_id: 3, location_id: 9, product_id: 40, product_name: 'Cable HDMI' });
    expect(n.prisma.inventory_locations.findFirst).toHaveBeenCalledWith({
      where: { id: 9, store_id: 3 },
      select: { name: true },
    });
    const [store, type, title, body] = call(n);
    expect([store, type, title]).toEqual([3, 'out_of_stock', 'Producto agotado — Bodega Norte']);
    expect(body).toContain('Cable HDMI');
  });

  it('a frequent notice whose flow is off reads nothing and sends nothing', async () => {
    const stock = make(['out_of_stock']);
    await stock.listener.handleStockOut({ store_id: 3, location_id: 9, product_id: 40, product_name: 'Cable HDMI' });
    expect(stock.prisma.inventory_locations.findFirst).not.toHaveBeenCalled();
    expect(stock.notifications.createAndBroadcast).not.toHaveBeenCalled();

    const transfer = make(['stock_transfer_received']);
    await transfer.listener.handleStockTransferReceived({ transfer_id: 8, to_store_id: 4, to_location_id: 2 });
    expect(transfer.prisma.inventory_locations.findFirst).not.toHaveBeenCalled();
    expect(transfer.notifications.createAndBroadcast).not.toHaveBeenCalled();

    const cash = make(['cash_session_closed', 'cash_session_discrepancy']);
    await cash.listener.handleCashSessionClosed({
      session_id: 1,
      store_id: 3,
      expected_amount: 100,
      actual_amount: 90,
      difference: -10,
    });
    expect(cash.prisma.cash_register_sessions.findFirst).not.toHaveBeenCalled();
    expect(cash.notifications.createAndBroadcast).not.toHaveBeenCalled();

    const payroll = make(['payroll_pending']);
    await payroll.listener.handlePayrollCalculated({ payroll_run_id: 2, store_id: 5 });
    expect(payroll.prisma.payroll_runs.findFirst).not.toHaveBeenCalled();
    expect(payroll.notifications.createAndBroadcast).not.toHaveBeenCalled();
  });

  it('the flow read first is handed to the hub, so it is not read twice', async () => {
    const n = make(['cash_session_closed']);
    await n.listener.handleCashSessionClosed({
      session_id: 1,
      store_id: 3,
      expected_amount: 100,
      actual_amount: 90,
      difference: -10,
    });
    // Closing notice off, discrepancy on: only the discrepancy, with its flow.
    expect(n.notifications.createAndBroadcast.mock.calls.map((c: unknown[]) => c[1])).toEqual(['cash_session_discrepancy']);
    expect(call(n)[5]).toEqual({ flow: { flow_key: 'cash_session_discrepancy', enabled: true } });
  });

  it('stock_transfer.completed -> stock_transfer_received to the receiving store', async () => {
    const n = make();
    await n.listener.handleStockTransferReceived({
      transfer_id: 8,
      transfer_number: 'TR-8',
      store_id: 1,
      from_store_id: 1,
      to_store_id: 2,
      to_location_id: 9,
    });
    expect(call(n).slice(0, 2)).toEqual([2, 'stock_transfer_received']);
    expect(call(n)[3]).toContain('TR-8');
  });

  it('stock_transfer.completed falls back to store_id and ignores transfers with no store', async () => {
    const n = make();
    await n.listener.handleStockTransferReceived({ transfer_id: 8, store_id: 4 });
    expect(call(n)[0]).toBe(4);
    const none = make();
    await none.listener.handleStockTransferReceived({ transfer_id: 8 });
    expect(none.notifications.createAndBroadcast).not.toHaveBeenCalled();
  });

  it('purchase_order.created says "pendiente de aprobación" only when it waits for approval', async () => {
    const n = make();
    await n.listener.handlePurchaseOrderCreated({
      store_id: 3, purchase_order_id: 6, order_number: 'OC-6', supplier_name: 'Proveedor SA', total_amount: 5000, pending_approval: true,
    });
    await n.listener.handlePurchaseOrderCreated({
      store_id: 3, purchase_order_id: 7, order_number: 'OC-7', total_amount: 5000, pending_approval: false,
    });
    expect(call(n, 0)[1]).toBe('purchase_order_created');
    expect(call(n, 0)[3]).toContain('pendiente de aprobación');
    expect(call(n, 1)[3]).not.toContain('pendiente de aprobación');
    expect(call(n, 1)[3]).not.toContain('IVA');
  });

  it('purchase_order.created says the VAT answer is missing before it can be approved', async () => {
    const n = make();
    await n.listener.handlePurchaseOrderCreated({
      store_id: 3, purchase_order_id: 8, order_number: 'OC-8', total_amount: 5000, pending_approval: false, tax_unconfirmed: true,
    });
    expect(call(n)[3]).toContain('falta confirmar si lleva IVA para aprobarla');
    expect(call(n)[3]).not.toContain('pendiente de aprobación');
  });

  it('purchase_order.received tells a partial reception from a total one', async () => {
    const n = make();
    await n.listener.handlePurchaseOrderReceived({ store_id: 3, purchase_order_id: 6, order_number: 'OC-6', all_items_received: false });
    await n.listener.handlePurchaseOrderReceived({ store_id: 3, purchase_order_id: 6, order_number: 'OC-6', all_items_received: true });
    expect(call(n, 0)[2]).toBe('Orden de compra recibida parcialmente');
    expect(call(n, 0)[3]).toContain('parcial');
    expect(call(n, 1)[2]).toBe('Orden de compra recibida');
    expect(call(n, 1)[3]).toContain('completa');
  });

  it('review.moderated -> review_moderated approved or rejected', async () => {
    const n = make();
    await n.listener.handleReviewModerated({ store_id: 3, review_id: 4, product_name: 'Lámpara', new_state: 'approved' });
    await n.listener.handleReviewModerated({ store_id: 3, review_id: 5, new_state: 'rejected' });
    expect(call(n, 0).slice(1, 3)).toEqual(['review_moderated', 'Reseña aprobada']);
    expect(call(n, 1)[2]).toBe('Reseña rechazada');
  });

  it('invoice.dian_rejected -> invoice_dian_rejected with the DIAN reason', async () => {
    const n = make();
    await n.listener.handleInvoiceDianRejected({
      store_id: 3, invoice_id: 9, invoice_number: 'FV-9', reason: 'FAD06: NIT inválido',
    });
    const [, type, , body, data] = call(n);
    expect(type).toBe('invoice_dian_rejected');
    expect(body).toContain('FV-9');
    expect(body).toContain('FAD06: NIT inválido');
    expect(data.reason).toBe('FAD06: NIT inválido');
  });

  it('cash_register.session_opened -> cash_session_opened', async () => {
    const n = make();
    await n.listener.handleCashSessionOpened({ store_id: 3, session_id: 2, register_name: 'Caja 1', opening_amount: 0, user_name: 'Ana Pérez' });
    expect(call(n).slice(0, 3)).toEqual([3, 'cash_session_opened', 'Apertura de caja']);
    expect(call(n)[3]).toContain('Caja 1');
  });

  it('cash_register.closed always sends the closing notice and the discrepancy only when the difference is not 0', async () => {
    const exact = make();
    await exact.listener.handleCashSessionClosed({
      session_id: 2, store_id: 3, expected_amount: 100, actual_amount: 100, difference: 0,
    });
    expect(exact.notifications.createAndBroadcast.mock.calls.map((c) => c[1])).toEqual(['cash_session_closed']);

    const off = make();
    await off.listener.handleCashSessionClosed({
      session_id: 2, store_id: 3, expected_amount: 100, actual_amount: 80, difference: -20,
    });
    expect(off.notifications.createAndBroadcast.mock.calls.map((c) => c[1])).toEqual([
      'cash_session_closed',
      'cash_session_discrepancy',
    ]);
    expect(call(off, 1)[3]).toContain('Faltante');
    expect(call(off, 1)[4].difference).toBe(-20);
  });

  it('a blind close discrepancy never carries the amounts', async () => {
    const n = make();
    await n.listener.handleCashSessionClosed({
      session_id: 2, store_id: 3, expected_amount: 100, actual_amount: 80, difference: -20, blind_close: true,
    });
    const [, , , body, data] = call(n, 1);
    expect(body).not.toMatch(/\$|esperado/);
    expect(data).not.toHaveProperty('difference');
  });

  it('payroll.calculated and payroll.approved -> payroll_pending, resolving the store from the run when missing', async () => {
    const n = make();
    await n.listener.handlePayrollCalculated({ payroll_run_id: 31 });
    await n.listener.handlePayrollApproved({ payroll_run_id: 31, store_id: 6 });
    expect(call(n, 0)[0]).toBe(5);
    expect(call(n, 0)[1]).toBe('payroll_pending');
    expect(call(n, 0)[3]).toContain('pendiente de aprobar');
    expect(call(n, 1)[0]).toBe(6);
    expect(call(n, 1)[3]).toContain('pendiente de pago');
  });

  it('payroll notices with no resolvable store are skipped', async () => {
    const n = make();
    n.prisma.payroll_runs.findFirst.mockResolvedValue({ store_id: null, payroll_number: 'NOM-9' });
    await n.listener.handlePayrollCalculated({ payroll_run_id: 31 });
    expect(n.notifications.createAndBroadcast).not.toHaveBeenCalled();
  });

  it('subscription.state.changed only notifies the move to blocked and the way back to active', async () => {
    const n = make();
    await n.listener.handleSubscriptionStateChanged({ storeId: 3, fromState: 'degraded', toState: 'grace_soft' });
    // A first activation (trial -> active) is not a reactivation.
    await n.listener.handleSubscriptionStateChanged({ storeId: 3, fromState: 'trial', toState: 'active' });
    expect(n.notifications.createAndBroadcast).not.toHaveBeenCalled();
    await n.listener.handleSubscriptionStateChanged({ storeId: 3, fromState: 'degraded', toState: 'blocked', reason: 'no_pago' });
    expect(call(n).slice(0, 3)).toEqual([3, 'subscription_blocked', 'Tienda bloqueada']);
    expect(call(n)[4].reason).toBe('no_pago');
  });

  it('subscription back to active from suspended or blocked -> subscription_reactivated, variant store_active', async () => {
    const n = make();
    await n.listener.handleSubscriptionStateChanged({ storeId: 3, fromState: 'blocked', toState: 'active', reason: 'pago' });
    await n.listener.handleSubscriptionStateChanged({ storeId: 3, fromState: 'suspended', toState: 'active' });
    const [store, type, title, , data] = call(n);
    expect([store, type, title]).toEqual([3, 'subscription_reactivated', 'Tienda reactivada']);
    expect(data).toEqual(expect.objectContaining({ flow_variant: 'store_active', from_state: 'blocked', route: '/admin/subscription' }));
    expect(call(n, 1)[4].from_state).toBe('suspended');
  });

  it('scheduled_order.rescheduled -> scheduled_order_rescheduled with the order and the new local date', async () => {
    const n = make();
    await n.listener.handleScheduledOrderRescheduled({
      store_id: 3,
      schedule_id: 4,
      order_id: 9,
      to_start: new Date('2027-03-05T15:30:00Z'),
    });
    expect(n.prisma.orders.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 9, store_id: 3 } }));
    const [store, type, title, body, data] = call(n);
    expect([store, type, title]).toEqual([3, 'scheduled_order_rescheduled', 'Pedido programado reprogramado']);
    // 15:30 UTC is 10:30 in Bogota.
    expect(body).toContain('#ORD-9');
    expect(body).toContain('05/03/2027');
    expect(body).toMatch(/10:30/);
    expect(data).toEqual(
      expect.objectContaining({ order_id: 9, schedule_id: 4, to_start: '2027-03-05T15:30:00.000Z', route: '/admin/scheduled-orders' }),
    );
    expect(call(n)[5]).toEqual({ flow: expect.objectContaining({ enabled: true }) });
  });

  it('kitchen.fired -> kitchen_ticket_fired naming the order of the ticket', async () => {
    const n = make();
    await n.listener.handleKitchenFired({ store_id: 3, order_id: 9, kitchen_ticket_id: 55 });
    const [store, type, title, body, data] = call(n);
    expect([store, type, title]).toEqual([3, 'kitchen_ticket_fired', 'Nueva comanda en cocina']);
    expect(body).toContain('#ORD-9');
    expect(data).toEqual({ order_id: 9, kitchen_ticket_id: 55, route: '/admin/restaurant-ops/kds' });
  });

  it('a rescheduled order or a fired ticket of a flow that is off reads nothing and sends nothing (both start off)', async () => {
    const n = make(['scheduled_order_rescheduled', 'kitchen_ticket_fired']);
    await n.listener.handleScheduledOrderRescheduled({ store_id: 3, schedule_id: 4, order_id: 9, to_start: '2027-03-05T15:30:00Z' });
    await n.listener.handleKitchenFired({ store_id: 3, order_id: 9 });
    expect(n.prisma.orders.findFirst).not.toHaveBeenCalled();
    expect(n.notifications.createAndBroadcast).not.toHaveBeenCalled();
  });

  it('subscription.promotional.applied -> subscription_promo_applied with the promo name', async () => {
    const n = make();
    await n.listener.handleSubscriptionPromoApplied({ storeId: 3, promoPlanId: 12 });
    expect(call(n).slice(0, 2)).toEqual([3, 'subscription_promo_applied']);
    expect(call(n)[3]).toContain('Navidad');
  });

  it('ai_pool.threshold_reached -> ai_balance_low to the administrators: what is left, when it renews and «Uso de IA» (QUI-1485)', async () => {
    const n = make();
    // 03:00 UTC is still the day before in Bogotá.
    const resets_at = '2026-12-15T03:00:00.000Z';
    await n.listener.handleAiBalanceLow({ store_id: 3, threshold: 80, tokens_used: 40.6, tokens_cap: 50, resets_at });
    await n.listener.handleAiBalanceLow({ store_id: 3, threshold: 100, tokens_used: 51, tokens_cap: 50, resets_at });
    const [low, spent] = n.notifications.createForStoreAdmins.mock.calls;
    expect(low.slice(0, 3)).toEqual([3, 'ai_balance_low', 'Saldo de IA bajo']);
    expect(low[3]).toContain('Te queda el 19 %');
    expect(low[3]).toContain('Se renueva el 14/12/2026');
    expect(low[4]).toEqual(expect.objectContaining({ threshold: 80, resets_at, route: '/admin/ai-usage' }));
    expect(spent[2]).toBe('Saldo de IA agotado');
    expect(spent[3]).toContain('Se renueva el 14/12/2026');
    expect(n.notifications.createAndBroadcast).not.toHaveBeenCalled();
  });

  it('the AI balance notice still goes out when the store time zone cannot be read (QUI-1485)', async () => {
    const n = make();
    n.prisma.stores.findUnique.mockRejectedValue(new Error('db'));
    await n.listener.handleAiBalanceLow({
      store_id: 3, threshold: 80, tokens_used: 40, tokens_cap: 50, resets_at: '2026-12-15T14:00:00.000Z',
    });
    expect(n.notifications.createForStoreAdmins.mock.calls[0][3]).toContain('Se renueva el 15/12/2026');
  });

  it('never throws when the hub or a lookup fails', async () => {
    const n = make();
    n.notifications.createAndBroadcast.mockRejectedValue(new Error('boom'));
    n.prisma.inventory_locations.findFirst.mockRejectedValue(new Error('db'));
    await expect(
      n.listener.handlePaymentFailed({ store_id: 3, order_id: 1, order_number: null, payment_id: 1, amount: 1, reason: null, customer_id: null }),
    ).resolves.toBeUndefined();
    await expect(n.listener.handleStockOut({ store_id: 3, location_id: 1, product_id: 1, product_name: 'X' })).resolves.toBeUndefined();
  });

  it('skips an event that carries no store', async () => {
    const n = make();
    await n.listener.handleReviewModerated({ store_id: undefined, review_id: 1, new_state: 'approved' });
    expect(n.notifications.createAndBroadcast).not.toHaveBeenCalled();
  });
});
