import { CustomerNoticesListener } from './customer-notices.listener';

/**
 * QUI-1196 · New customer notices (S8.2): each event asks the single sender
 * of customer messages through `CustomerNoticeEmailService.notify` with the
 * flow of the notice, the recipient and the context; a notice never repeats
 * for the same case and never throws into the emitter.
 */
const STORE = 7;

function build(opts: { claimed?: boolean; baseUrl?: string | null; off?: boolean } = {}) {
  const prisma = {
    orders: {
      findFirst: jest.fn().mockResolvedValue({
        id: 31,
        order_number: 'ORD-31',
        customer_id: 5,
        delivery_type: 'direct_delivery',
        shipping_method: null,
        stores: { timezone: 'America/Bogota' },
      }),
    },
    bookings: {
      findFirst: jest.fn().mockResolvedValue({
        id: 90,
        booking_number: 'RES-90',
        status: 'confirmed',
        date: new Date('2027-03-05T00:00:00.000Z'),
        start_time: '15:30',
        customer_id: 5,
        customer: { email: 'ana@test.co', phone: '3001112233', first_name: 'Ana', last_name: 'Pérez' },
        product: { name: 'Corte de cabello' },
      }),
    },
    customer_queue: {
      findFirst: jest.fn().mockResolvedValue({
        id: 12,
        position: 4,
        first_name: 'Luis',
        last_name: 'Mora',
        email: 'luis@test.co',
        phone: null,
        customer_id: null,
      }),
    },
    invoice_data_requests: {
      findFirst: jest.fn().mockResolvedValue({
        id: 3,
        order_id: 31,
        token: 'tok-abc',
        email: 'cliente@test.co',
        phone: '3009998877',
        first_name: 'Carla',
        last_name: 'Ruiz',
      }),
    },
  };
  // Models GlobalPrismaService does not expose are read from its base client.
  Object.assign(prisma, { withoutScope: jest.fn(() => prisma) });
  const notices = { notify: jest.fn().mockResolvedValue(undefined) };
  const branding = {
    getStoreEcommerceUrl: jest
      .fn()
      .mockResolvedValue(opts.baseUrl === undefined ? 'https://tienda.test' : opts.baseUrl),
  };
  const redis = { set: jest.fn().mockResolvedValue(opts.claimed ? null : 'OK') };
  // Every flow on unless a test turns them off: the sender gates again.
  const flowPolicy = { resolveFlow: jest.fn().mockResolvedValue({ enabled: !opts.off }) };
  const listener = new CustomerNoticesListener(
    prisma as any,
    notices as any,
    branding as any,
    redis as any,
    flowPolicy as any,
  );
  return { listener, prisma, notices, branding, redis, flowPolicy };
}

function lastCall(notices: { notify: jest.Mock }) {
  expect(notices.notify).toHaveBeenCalledTimes(1);
  return notices.notify.mock.calls[0][0];
}

describe('CustomerNoticesListener · pedidos y pagos', () => {
  it('payment.failed avisa del pago rechazado con el pedido y el cliente', async () => {
    const { listener, notices } = build();
    await listener.onPaymentFailed({
      store_id: STORE, order_id: 31, order_number: 'ORD-31', payment_id: 8, amount: 50000, reason: 'declined', customer_id: 5,
    });
    const call = lastCall(notices);
    expect(call).toMatchObject({
      storeId: STORE,
      flow_key: 'customer_payment_failed',
      recipient: { customer_id: 5 },
      context: { order_id: 31, customer_id: 5 },
    });
    expect(call.notice.lines.join(' ')).toContain('ORD-31');
  });

  it.each([
    [true, 'Tu pago en línea venció', 'venció sin confirmarse'],
    [undefined, 'No pudimos procesar tu pago', 'no se pudo completar'],
  ])('abono a crédito (vencido: %s): aclara que solo es la parte en línea, con su monto', async (expired, title, text) => {
    const { listener, notices } = build();
    await listener.onPaymentFailed({
      store_id: STORE, order_id: 31, order_number: 'ORD-31', payment_id: 8, amount: 30000, customer_id: 5,
      credit_online_leg: true, expired,
    });
    const { notice } = lastCall(notices);
    expect(notice.title).toBe(title);
    expect(notice.lines[0]).toMatch(/El pago en línea de .*30[.,]000.* de tu pedido ORD-31/);
    expect(notice.lines[0]).toContain(text);
    expect(notice.lines[0]).toContain('Si hiciste otros abonos, siguen registrados.');
  });

  it('payment.failed sin cliente no envía nada', async () => {
    const { listener, notices } = build();
    await listener.onPaymentFailed({ store_id: STORE, order_id: 31, order_number: 'ORD-31', payment_id: 8, amount: 1, reason: 'x', customer_id: null });
    expect(notices.notify).not.toHaveBeenCalled();
  });

  it('el pedido que pasa a processing avisa que se está preparando, una vez por pedido', async () => {
    const { listener, notices, redis } = build();
    await listener.onOrderStatusChanged({ store_id: STORE, order_id: 31, order_number: 'ORD-31', old_state: 'pending_payment', new_state: 'processing' });
    expect(lastCall(notices)).toMatchObject({
      flow_key: 'order_processing',
      recipient: { customer_id: 5 },
      context: { order_id: 31, customer_id: 5 },
    });
    expect(redis.set).toHaveBeenCalledWith(expect.stringContaining('order_processing'), '1', 'EX', expect.any(Number), 'NX');
  });

  it('un pedido para recoger que pasa a shipped avisa que está listo; uno a domicilio no', async () => {
    const pickup = build();
    pickup.prisma.orders.findFirst.mockResolvedValue({ id: 31, order_number: 'ORD-31', customer_id: 5, delivery_type: 'pickup', shipping_method: null });
    await pickup.listener.onOrderStatusChanged({ store_id: STORE, order_id: 31, order_number: 'ORD-31', old_state: 'processing', new_state: 'shipped' });
    expect(lastCall(pickup.notices)).toMatchObject({ flow_key: 'order_ready_for_pickup' });

    const bySlip = build();
    bySlip.prisma.orders.findFirst.mockResolvedValue({ id: 31, order_number: 'ORD-31', customer_id: 5, delivery_type: 'other', shipping_method: { type: 'pickup' } });
    await bySlip.listener.onOrderStatusChanged({ store_id: STORE, order_id: 31, order_number: 'ORD-31', old_state: 'processing', new_state: 'shipped' });
    expect(lastCall(bySlip.notices)).toMatchObject({ flow_key: 'order_ready_for_pickup' });

    const home = build();
    home.prisma.orders.findFirst.mockResolvedValue({ id: 31, order_number: 'ORD-31', customer_id: 5, delivery_type: 'home_delivery', shipping_method: { type: 'delivery' } });
    await home.listener.onOrderStatusChanged({ store_id: STORE, order_id: 31, order_number: 'ORD-31', old_state: 'processing', new_state: 'shipped' });
    expect(home.notices.notify).not.toHaveBeenCalled();
  });

  it('un pedido de invitado para recoger avisa que está listo al correo de contacto del pedido', async () => {
    const guest = build();
    guest.prisma.orders.findFirst.mockResolvedValue({
      id: 31, order_number: 'ORD-31', customer_id: null, contact_email: 'invitado@test.co', delivery_type: 'pickup', shipping_method: null,
    });
    await guest.listener.onOrderStatusChanged({ store_id: STORE, order_id: 31, order_number: 'ORD-31', old_state: 'processing', new_state: 'shipped' });
    expect(lastCall(guest.notices)).toMatchObject({
      flow_key: 'order_ready_for_pickup',
      recipient: { customer_id: null, email: 'invitado@test.co' },
      context: { order_id: 31, customer_id: null },
    });

    const processing = build();
    processing.prisma.orders.findFirst.mockResolvedValue({
      id: 31, order_number: 'ORD-31', customer_id: null, contact_email: 'invitado@test.co', delivery_type: 'pickup', shipping_method: null,
    });
    await processing.listener.onOrderStatusChanged({ store_id: STORE, order_id: 31, order_number: 'ORD-31', old_state: 'pending_payment', new_state: 'processing' });
    expect(lastCall(processing.notices)).toMatchObject({ flow_key: 'order_processing', recipient: { email: 'invitado@test.co' } });

    const nobody = build();
    nobody.prisma.orders.findFirst.mockResolvedValue({
      id: 31, order_number: 'ORD-31', customer_id: null, contact_email: '  ', delivery_type: 'pickup', shipping_method: null,
    });
    await nobody.listener.onOrderStatusChanged({ store_id: STORE, order_id: 31, order_number: 'ORD-31', old_state: 'processing', new_state: 'shipped' });
    expect(nobody.notices.notify).not.toHaveBeenCalled();
    expect(nobody.redis.set).not.toHaveBeenCalled();
  });

  it('un pedido entregado pide la reseña con el enlace del pedido público, y sin enlace no envía', async () => {
    const ok = build();
    ok.prisma.invoice_data_requests.findFirst.mockResolvedValue({ token: 'tok-abc' });
    await ok.listener.onOrderStatusChanged({ store_id: STORE, order_id: 31, order_number: 'ORD-31', old_state: 'shipped', new_state: 'delivered' });
    const call = lastCall(ok.notices);
    expect(call).toMatchObject({
      flow_key: 'review_request',
      context: { order_id: 31, customer_id: 5, extra: { review: { url: 'https://tienda.test/pedido/tok-abc' } } },
    });
    expect(call.notice.button.url).toBe('https://tienda.test/pedido/tok-abc');

    const noToken = build();
    noToken.prisma.invoice_data_requests.findFirst.mockResolvedValue(null);
    await noToken.listener.onOrderStatusChanged({ store_id: STORE, order_id: 31, order_number: 'ORD-31', old_state: 'delivered', new_state: 'finished' });
    expect(noToken.notices.notify).not.toHaveBeenCalled();
  });

  describe('QUI-1458: pedido para recoger que se entregó solo', () => {
    const pickup = (shipping: object = { delivery_type: 'pickup', shipping_method: null }) => {
      const t = build();
      t.prisma.orders.findFirst.mockResolvedValue({ id: 31, order_number: 'ORD-31', customer_id: 5, ...shipping });
      return t;
    };
    const delivered = { store_id: STORE, order_id: 31, order_number: 'ORD-31', old_state: 'processing', new_state: 'delivered' };

    it('con el «Listo» de cocina avisa que puede pasar por él y no pide la opinión', async () => {
      const t = pickup();
      await t.listener.onOrderStatusChanged({ ...delivered, auto_delivery: 'ready' });
      expect(lastCall(t.notices)).toMatchObject({ flow_key: 'order_ready_for_pickup', recipient: { customer_id: 5 } });
      expect(t.flowPolicy.resolveFlow).toHaveBeenCalledTimes(1);
    });

    it.each(['sent', 'added'] as const)('al enviar o agregar (%s) todavía no hay nada que recoger: no avisa', async (auto_delivery) => {
      const t = pickup();
      await t.listener.onOrderStatusChanged({ ...delivered, auto_delivery });
      expect(t.notices.notify).not.toHaveBeenCalled();
    });

    it('la opinión se pide al finalizar el pedido', async () => {
      const t = pickup();
      await t.listener.onOrderStatusChanged({ ...delivered, old_state: 'delivered', new_state: 'finished' });
      expect(lastCall(t.notices)).toMatchObject({ flow_key: 'review_request' });
    });

    it('entregado a mano, o en el local, todo sigue como siempre', async () => {
      const byHand = pickup();
      await byHand.listener.onOrderStatusChanged(delivered);
      expect(lastCall(byHand.notices)).toMatchObject({ flow_key: 'review_request' });

      const inPlace = pickup({ delivery_type: 'direct_delivery', shipping_method: null });
      await inPlace.listener.onOrderStatusChanged({ ...delivered, auto_delivery: 'ready' });
      expect(lastCall(inPlace.notices)).toMatchObject({ flow_key: 'review_request' });
    });

    it('con los avisos apagados no envía nada', async () => {
      const t = build({ off: true });
      t.prisma.orders.findFirst.mockResolvedValue({ id: 31, order_number: 'ORD-31', customer_id: 5, delivery_type: 'pickup', shipping_method: null });
      await t.listener.onOrderStatusChanged({ ...delivered, auto_delivery: 'ready' });
      expect(t.notices.notify).not.toHaveBeenCalled();
    });
  });

  it('otros estados o la misma transición no envían nada', async () => {
    const { listener, notices } = build();
    await listener.onOrderStatusChanged({ store_id: STORE, order_id: 31, order_number: 'A', old_state: 'created', new_state: 'created' });
    await listener.onOrderStatusChanged({ store_id: STORE, order_id: 31, order_number: 'A', old_state: 'created', new_state: 'cancelled' });
    expect(notices.notify).not.toHaveBeenCalled();
  });

  it('el mismo caso ya avisado no se repite', async () => {
    const { listener, notices } = build({ claimed: true });
    await listener.onOrderStatusChanged({ store_id: STORE, order_id: 31, order_number: 'ORD-31', old_state: 'created', new_state: 'processing' });
    expect(notices.notify).not.toHaveBeenCalled();
  });
});

describe('CustomerNoticesListener · pedidos programados', () => {
  it('la reprogramación avisa al cliente la nueva entrega en la hora de la tienda, una vez por horario', async () => {
    const { listener, prisma, notices, redis } = build();
    await listener.onScheduledOrderRescheduled({ store_id: STORE, order_id: 31, schedule_id: 4, to_start: '2027-03-05T15:30:00Z' });
    expect(prisma.orders.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 31, store_id: STORE } }));
    expect(redis.set.mock.calls[0][0]).toBe('customer-notice:scheduled_order_rescheduled:7:31:2027-03-05T15:30:00.000Z');
    const call = lastCall(notices);
    expect(call).toMatchObject({
      storeId: STORE,
      flow_key: 'scheduled_order_rescheduled_customer',
      recipient: { customer_id: 5 },
      context: { order_id: 31, customer_id: 5 },
    });
    const text = call.notice.lines.join(' ');
    expect(text).toContain('ORD-31');
    expect(text).toContain('05/03/2027');
    expect(text).toMatch(/10:30/);
  });

  it('con el flujo apagado (nace apagado) no lee el pedido; sin cliente no envía', async () => {
    const off = build({ off: true });
    await off.listener.onScheduledOrderRescheduled({ store_id: STORE, order_id: 31, schedule_id: 4, to_start: '2027-03-05T15:30:00Z' });
    expect(off.prisma.orders.findFirst).not.toHaveBeenCalled();
    expect(off.notices.notify).not.toHaveBeenCalled();

    const guest = build();
    guest.prisma.orders.findFirst.mockResolvedValue({ id: 31, order_number: 'ORD-31', customer_id: null, stores: null });
    await guest.listener.onScheduledOrderRescheduled({ store_id: STORE, order_id: 31, schedule_id: 4, to_start: '2027-03-05T15:30:00Z' });
    expect(guest.notices.notify).not.toHaveBeenCalled();
  });
});

describe('CustomerNoticesListener · reservas', () => {
  const event = { store_id: STORE, booking_id: 90 };

  it.each([
    ['onBookingConfirmed', 'booking_confirmed_customer', {}],
    ['onBookingCancelled', 'booking_cancelled_customer', {}],
    ['onBookingAutoCancelled', 'booking_cancelled_customer', {}],
    ['onBookingReminder', 'booking_reminder_customer', { channels: ['email', 'push'], time_before: '24h' }],
    ['onBookingCreated', 'booking_confirmed_customer', {}],
    ['onBookingRescheduled', 'booking_rescheduled_customer', { new_date: '2027-03-05', new_start_time: '15:30' }],
    ['onBookingStarted', 'booking_started_customer', {}],
    ['onBookingCompleted', 'booking_completed_customer', {}],
    ['onBookingNoShow', 'booking_no_show_customer', {}],
    ['onServiceDepositReceived', 'booking_deposit_paid_customer', { deposit_id: 44, amount: 40000 }],
    ['onBookingDepositPaid', 'booking_confirmed_customer', {}],
  ])('%s envía %s con la reserva y los datos de la persona', async (method, flow_key, extra) => {
    const { listener, notices } = build();
    await (listener as any)[method]({ ...event, ...extra });
    const call = lastCall(notices);
    expect(call).toMatchObject({
      storeId: STORE,
      flow_key,
      recipient: { customer_id: 5, email: 'ana@test.co', phone: '3001112233', name: 'Ana Pérez' },
      context: { booking_id: 90, customer_id: 5 },
    });
    expect(call.notice.lines.join(' ')).toContain('Corte de cabello');
    expect(call.notice.lines.join(' ')).toContain('15:30');
  });

  it('el recordatorio con solo push no sale por correo ni WhatsApp', async () => {
    const { listener, notices } = build();
    await listener.onBookingReminder({ ...event, channels: ['push'], time_before: '1h' });
    expect(notices.notify).not.toHaveBeenCalled();
  });

  it('cancelar por el cliente y por la cancelación automática avisa una sola vez por reserva', async () => {
    const { listener, notices, redis } = build();
    redis.set.mockResolvedValueOnce('OK').mockResolvedValueOnce(null);
    await listener.onBookingCancelled(event);
    await listener.onBookingAutoCancelled(event);
    expect(notices.notify).toHaveBeenCalledTimes(1);
  });

  it('una reserva creada sin confirmar (pendiente) avisa «Reserva recibida» y no la confirmación', async () => {
    const { listener, prisma, notices, redis } = build();
    prisma.bookings.findFirst.mockResolvedValue({
      id: 90, booking_number: 'R-1', status: 'pending', date: new Date('2027-03-05T00:00:00.000Z'), start_time: '10:00', customer_id: 5, customer: null, product: null,
    });
    await listener.onBookingCreated(event);
    const call = lastCall(notices);
    expect(call.flow_key).toBe('booking_created_customer');
    expect(call.notice.title).toBe('Recibimos tu reserva');
    expect(call.notice.lines.join(' ')).toContain('05/03/2027 a las 10:00');
    expect(redis.set.mock.calls.map((c: unknown[]) => c[0])).toEqual(['customer-notice:booking_created:90']);
  });

  it('una reserva creada confirmada no avisa «Reserva recibida»: solo la confirmación', async () => {
    const { listener, notices, redis } = build();
    await listener.onBookingCreated(event);
    expect(lastCall(notices).flow_key).toBe('booking_confirmed_customer');
    expect(redis.set.mock.calls.map((c: unknown[]) => c[0])).toEqual(['customer-notice:booking_confirmed:90']);
  });

  it('«Reserva recibida» no se repite para la misma reserva', async () => {
    const { listener, prisma, notices, redis } = build();
    prisma.bookings.findFirst.mockResolvedValue({
      id: 90, booking_number: 'R-1', status: 'pending', date: new Date(), start_time: '10:00', customer_id: 5, customer: null, product: null,
    });
    redis.set.mockResolvedValueOnce('OK').mockResolvedValueOnce(null);
    await listener.onBookingCreated(event);
    await listener.onBookingCreated(event);
    expect(notices.notify).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['onBookingStarted', 'customer-notice:booking_started:90'],
    ['onBookingCompleted', 'customer-notice:booking_completed:90'],
    ['onBookingNoShow', 'customer-notice:booking_no_show:90'],
  ])('%s avisa una sola vez por reserva', async (method, key) => {
    const { listener, notices, redis } = build();
    redis.set.mockResolvedValueOnce('OK').mockResolvedValueOnce(null);
    await (listener as any)[method](event);
    await (listener as any)[method](event);
    expect(redis.set.mock.calls.map((c: unknown[]) => c[0])).toEqual([key, key]);
    expect(notices.notify).toHaveBeenCalledTimes(1);
  });

  it('el anticipo recibido avisa el valor, lo deja como deposit.amount y sale una vez por anticipo', async () => {
    const { listener, notices, redis } = build();
    redis.set.mockResolvedValueOnce('OK').mockResolvedValueOnce(null).mockResolvedValueOnce('OK');
    await listener.onServiceDepositReceived({ store_id: STORE, booking_id: 90, deposit_id: 44, amount: 40000 });
    await listener.onServiceDepositReceived({ store_id: STORE, booking_id: 90, deposit_id: 44, amount: 40000 });
    await listener.onServiceDepositReceived({ store_id: STORE, booking_id: 90, deposit_id: 45, amount: 10000 });
    expect(redis.set.mock.calls.map((c: unknown[]) => c[0])).toEqual([
      'customer-notice:booking_deposit_paid:44',
      'customer-notice:booking_deposit_paid:44',
      'customer-notice:booking_deposit_paid:45',
    ]);
    expect(notices.notify).toHaveBeenCalledTimes(2);
    const first = notices.notify.mock.calls[0][0];
    expect(first.notice.title).toBe('Recibimos tu anticipo');
    expect(first.notice.lines).toEqual([
      'Registramos tu anticipo de $40.000 para la reserva RES-90 de Corte de cabello.',
      'Te esperamos el 05/03/2027 a las 15:30.',
    ]);
    expect(first.context).toEqual({ booking_id: 90, customer_id: 5, extra: { deposit: { amount: '$40.000' } } });
  });

  it('el anticipo usa la moneda de la tienda y, con la atención ya iniciada, no dice «Te esperamos»', async () => {
    const { listener, prisma, notices } = build();
    prisma.bookings.findFirst.mockResolvedValue({
      id: 90, booking_number: 'RES-90', status: 'in_progress', date: new Date('2027-03-05T00:00:00.000Z'), start_time: '15:30',
      customer_id: 5, customer: null, product: { name: 'Lavado' },
      store: { store_settings: { settings: { general: { currency: 'USD' } } } },
    });
    await listener.onServiceDepositReceived({ store_id: STORE, booking_id: 90, deposit_id: 47, amount: 25.5 });
    const call = lastCall(notices);
    expect(call.notice.lines).toEqual(['Registramos tu anticipo de USD 25,5 para la reserva RES-90 de Lavado.']);
    expect(call.context.extra).toEqual({ deposit: { amount: 'USD 25,5' } });
  });

  it('un anticipo con la reserva de otra tienda no envía nada: la reserva se busca con la tienda del evento', async () => {
    const { listener, prisma, notices, redis } = build();
    prisma.bookings.findFirst.mockResolvedValue(null);
    await listener.onServiceDepositReceived({ store_id: STORE, booking_id: 999, deposit_id: 48, amount: 1000 });
    expect(prisma.bookings.findFirst.mock.calls[0][0].where).toEqual({ id: 999, store_id: STORE });
    expect(redis.set).not.toHaveBeenCalled();
    expect(notices.notify).not.toHaveBeenCalled();
  });

  it('el pago del pedido que se vuelve anticipo al cancelar tarde o no asistir no avisa «Recibimos tu anticipo»', async () => {
    const { listener, prisma, notices, redis } = build();
    await listener.onServiceDepositReceived({
      store_id: STORE, booking_id: 90, deposit_id: 49, amount: 40000, origin: 'prepay_reclassification',
    });
    expect(prisma.bookings.findFirst).not.toHaveBeenCalled();
    expect(redis.set).not.toHaveBeenCalled();
    expect(notices.notify).not.toHaveBeenCalled();
  });

  it('el anticipo en línea que confirma una reserva pendiente avisa «Reserva confirmada» una sola vez', async () => {
    const { listener, notices, redis } = build();
    redis.set.mockResolvedValueOnce('OK').mockResolvedValueOnce(null);
    await listener.onBookingDepositPaid(event);
    await listener.onBookingConfirmed(event);
    expect(redis.set.mock.calls.map((c: unknown[]) => c[0])).toEqual([
      'customer-notice:booking_confirmed:90',
      'customer-notice:booking_confirmed:90',
    ]);
    const call = lastCall(notices);
    expect(call.flow_key).toBe('booking_confirmed_customer');
    expect(call.notice.title).toBe('Tu reserva está confirmada');
  });

  it('el anticipo pagado de una reserva que no quedó confirmada no avisa la confirmación', async () => {
    const { listener, prisma, notices, redis } = build();
    prisma.bookings.findFirst.mockResolvedValue({
      id: 90, booking_number: 'R', status: 'cancelled', date: new Date(), start_time: '10:00', customer_id: 5, customer: null, product: null,
    });
    await listener.onBookingDepositPaid(event);
    expect(redis.set).not.toHaveBeenCalled();
    expect(notices.notify).not.toHaveBeenCalled();
  });

  it('un anticipo sin reserva (sesión de estación) no avisa ni lee nada', async () => {
    const { listener, prisma, notices, flowPolicy } = build();
    await listener.onServiceDepositReceived({ store_id: STORE, booking_id: null, deposit_id: 46, amount: 5000 });
    expect(flowPolicy.resolveFlow).not.toHaveBeenCalled();
    expect(prisma.bookings.findFirst).not.toHaveBeenCalled();
    expect(notices.notify).not.toHaveBeenCalled();
  });

  it('la reserva creada confirmada y su confirmación posterior comparten la clave: una sola confirmación', async () => {
    const { listener, notices, redis } = build();
    redis.set.mockResolvedValueOnce('OK').mockResolvedValueOnce(null);
    await listener.onBookingCreated(event);
    await listener.onBookingConfirmed(event);
    expect(redis.set.mock.calls.map((c: unknown[]) => c[0])).toEqual([
      'customer-notice:booking_confirmed:90',
      'customer-notice:booking_confirmed:90',
    ]);
    expect(notices.notify).toHaveBeenCalledTimes(1);
  });

  it('la reprogramación aprobada desde una solicitud no repite el aviso (ya sale «Reprogramación aprobada»)', async () => {
    const { listener, prisma, notices } = build();
    await listener.onBookingRescheduled({ ...event, new_date: '2027-03-05', new_start_time: '15:30', via_request: true });
    expect(prisma.bookings.findFirst).not.toHaveBeenCalled();
    expect(notices.notify).not.toHaveBeenCalled();
  });

  it('cada nuevo horario de la reserva avisa una vez', async () => {
    const { listener, redis } = build();
    await listener.onBookingRescheduled({ ...event, new_date: '2027-03-05', new_start_time: '15:30' });
    expect(redis.set.mock.calls[0][0]).toBe('customer-notice:booking_rescheduled:90:2027-03-05:15:30');
  });

  it('una reserva sin cliente no envía nada', async () => {
    const { listener, prisma, notices } = build();
    prisma.bookings.findFirst.mockResolvedValue({ id: 90, booking_number: 'R', date: new Date(), start_time: '10:00', customer_id: null, customer: null, product: null });
    await listener.onBookingConfirmed(event);
    expect(notices.notify).not.toHaveBeenCalled();
  });
});

describe('CustomerNoticesListener · crédito y separados', () => {
  it('installment.overdue avisa la cuota vencida', async () => {
    const { listener, notices } = build();
    await listener.onInstallmentOverdue({
      store_id: STORE, credit_id: 31, credit_number: 'ORD-31', installment_id: 4, installment_number: 2, customer_id: 5, amount: 120000, due_date: '2027-03-01', order_id: 31,
    });
    const call = lastCall(notices);
    expect(call).toMatchObject({
      flow_key: 'credit_installment_overdue_customer',
      recipient: { customer_id: 5 },
      context: { order_id: 31, customer_id: 5 },
    });
    expect(call.notice.lines.join(' ')).toContain('ORD-31');
  });

  it('installment.overdue no avisa al cliente cuando el job lo emitió solo para el personal', async () => {
    const { listener, notices } = build();
    await listener.onInstallmentOverdue({
      store_id: STORE, credit_id: 31, credit_number: 'ORD-31', installment_id: 4, installment_number: 2, customer_id: 5, amount: 120000, due_date: '2027-03-01', order_id: 31,
      audiences: { staff: true, customer: false },
    });
    expect(notices.notify).not.toHaveBeenCalled();
  });

  it('installment_payment.received avisa el pago recibido, uno por pago', async () => {
    const { listener, notices, redis } = build();
    await listener.onInstallmentPaid({
      store_id: STORE, credit_id: 31, credit_number: 'ORD-31', installment_id: 0, installment_number: 0, payment_id: 66, amount: 30000, customer_id: 5, order_id: 31,
    });
    expect(lastCall(notices)).toMatchObject({ flow_key: 'credit_payment_received_customer', recipient: { customer_id: 5 } });
    expect(redis.set).toHaveBeenCalledWith(expect.stringContaining('66'), '1', 'EX', expect.any(Number), 'NX');
  });

  it('QUI-1287: un abono con varios métodos envía un solo aviso con el total', async () => {
    const { listener, notices } = build();
    const base = { store_id: STORE, credit_id: 31, credit_number: 'ORD-31', customer_id: 5, order_id: 31 };
    await listener.onInstallmentPaid({ ...base, payment_id: 66, amount: 20000, customer_notice_amount: 50000 });
    await listener.onInstallmentPaid({ ...base, payment_id: 67, amount: 30000, customer_notice_amount: null });
    expect(notices.notify).toHaveBeenCalledTimes(1);
    expect(lastCall(notices).notice.lines[0]).toContain('50.000');
  });

  it('un pago de crédito sin cliente no envía nada', async () => {
    const { listener, notices } = build();
    await listener.onInstallmentPaid({ store_id: STORE, credit_id: 31, credit_number: 'X', installment_id: 0, installment_number: 0, payment_id: 66, amount: 1, customer_id: null as any, order_id: 31 });
    expect(notices.notify).not.toHaveBeenCalled();
  });

  it('credit.completed avisa que el crédito quedó pagado', async () => {
    const { listener, notices } = build();
    await listener.onCreditCompleted({ store_id: STORE, credit_id: 31, credit_number: 'ORD-31', customer_id: 5, order_id: 31 });
    expect(lastCall(notices)).toMatchObject({ flow_key: 'credit_completed_customer', context: { order_id: 31, customer_id: 5 } });
  });

  it.each([
    ['onLayawayPaymentReceived', 'layaway_payment_received_customer', { payment_id: 9, amount: 40000 }],
    ['onLayawayCompleted', 'layaway_completed_customer', { total_amount: 200000 }],
    ['onLayawayCancelled', 'layaway_cancelled_customer', { refund_amount: 10000 }],
    ['onLayawayReminder', 'layaway_payment_reminder_customer', { due_date: '2027-03-05', amount: 40000 }],
    ['onLayawayOverdue', 'layaway_overdue_customer', { overdue_count: 1 }],
  ])('%s envía %s con el plan y el cliente', async (method, flow_key, extra) => {
    const { listener, notices } = build();
    await (listener as any)[method]({ store_id: STORE, plan_id: 14, plan_number: 'SEP-14', customer_id: 5, ...extra });
    const call = lastCall(notices);
    expect(call).toMatchObject({ storeId: STORE, flow_key, recipient: { customer_id: 5 }, context: { customer_id: 5 } });
    expect(call.notice.lines.join(' ')).toContain('SEP-14');
  });

  it('un evento de separado sin cliente (payload anterior) no envía nada', async () => {
    const { listener, notices } = build();
    await listener.onLayawayOverdue({ store_id: STORE, plan_id: 14, plan_number: 'SEP-14', overdue_count: 1 });
    expect(notices.notify).not.toHaveBeenCalled();
  });
});

describe('CustomerNoticesListener · membresías, cola y factura', () => {
  it('las membresías por vencer y vencidas avisan al cliente', async () => {
    const { listener, notices } = build();
    await listener.onMembershipExpiring({ store_id: STORE, membership_id: 2, customer_id: 5, plan_id: 1, period_end: '2027-03-10T00:00:00.000Z' });
    expect(lastCall(notices)).toMatchObject({ flow_key: 'membership_expiring_customer', recipient: { customer_id: 5 } });
    expect(lastCall(notices).notice.lines.join(' ')).toContain('10/03/2027');

    const expired = build();
    await expired.listener.onMembershipExpired({ store_id: STORE, membership_id: 2, customer_id: 5, plan_id: 1, period_end: '2027-03-10T00:00:00.000Z' });
    expect(lastCall(expired.notices)).toMatchObject({ flow_key: 'membership_expired_customer' });
  });

  it('la membresía por vencer no se repite en el mismo periodo', async () => {
    const { listener, notices, redis } = build();
    redis.set.mockResolvedValueOnce('OK').mockResolvedValueOnce(null);
    const event = { store_id: STORE, membership_id: 2, customer_id: 5, plan_id: 1, period_end: '2027-03-10T00:00:00.000Z' };
    await listener.onMembershipExpiring(event);
    await listener.onMembershipExpiring(event);
    expect(notices.notify).toHaveBeenCalledTimes(1);
    expect(redis.set.mock.calls[0][0]).toContain('2027-03-10');
  });

  it('el turno asignado y el turno llamado usan los datos de la fila de la cola', async () => {
    const { listener, notices } = build();
    await listener.onQueueEntryAdded({ store_id: STORE, entry_id: 12, position: 4 });
    expect(lastCall(notices)).toMatchObject({
      flow_key: 'queue_turn_assigned',
      recipient: { email: 'luis@test.co', name: 'Luis Mora' },
    });
    expect(lastCall(notices).notice.lines.join(' ')).toContain('4');

    const next = build();
    await next.listener.onQueueEntrySelected({ store_id: STORE, entry_id: 12 });
    expect(lastCall(next.notices)).toMatchObject({ flow_key: 'queue_your_turn' });
  });

  it('«Es tu turno» no se repite si se vuelve a llamar la misma fila en poco tiempo', async () => {
    const { listener, notices, redis } = build();
    redis.set.mockResolvedValueOnce('OK').mockResolvedValueOnce(null);
    await listener.onQueueEntrySelected({ store_id: STORE, entry_id: 12 });
    await listener.onQueueEntrySelected({ store_id: STORE, entry_id: 12 });
    expect(notices.notify).toHaveBeenCalledTimes(1);
    expect(redis.set).toHaveBeenCalledWith('customer-notice:queue_your_turn:7:12', '1', 'EX', 600, 'NX');
  });

  it('una fila de la cola sin correo ni teléfono no envía nada', async () => {
    const { listener, prisma, notices } = build();
    prisma.customer_queue.findFirst.mockResolvedValue({ id: 12, position: 1, first_name: 'A', last_name: 'B', email: null, phone: null, customer_id: null });
    await listener.onQueueEntryAdded({ store_id: STORE, entry_id: 12, position: 1 });
    expect(notices.notify).not.toHaveBeenCalled();
  });

  it('la solicitud de datos de factura lleva el enlace público como invoice_data.form_url', async () => {
    const { listener, notices } = build();
    await listener.onInvoiceDataRequestCreated({ store_id: STORE, request_id: 3, order_id: 31, token: 'tok-abc', status: 'pending' });
    const call = lastCall(notices);
    expect(call).toMatchObject({
      flow_key: 'invoice_data_request_customer',
      recipient: { email: 'cliente@test.co', phone: '3009998877', name: 'Carla Ruiz' },
      context: { order_id: 31, extra: { invoice_data: { form_url: 'https://tienda.test/factura/tok-abc' } } },
    });
    expect(call.notice.button.url).toBe('https://tienda.test/factura/tok-abc');
  });

  it('un comprador que ya dio su documento al pagar (checkout de invitado) no recibe la solicitud', async () => {
    const { listener, prisma, notices, redis } = build();
    prisma.invoice_data_requests.findFirst.mockResolvedValue({
      id: 3, order_id: 31, token: 'tok-abc', email: 'cliente@test.co', phone: null, first_name: 'Carla', last_name: 'Ruiz',
      document_type: 'CC', document_number: '1020304050',
    });
    await listener.onInvoiceDataRequestCreated({ store_id: STORE, request_id: 3, order_id: 31, token: 'tok-abc', status: 'pending' });
    expect(notices.notify).not.toHaveBeenCalled();
    expect(redis.set).not.toHaveBeenCalled();
  });

  it('sin dominio de la tienda no hay enlace y no se envía la solicitud', async () => {
    const { listener, notices } = build({ baseUrl: null });
    await listener.onInvoiceDataRequestCreated({ store_id: STORE, request_id: 3, order_id: 31, token: 'tok-abc', status: 'pending' });
    expect(notices.notify).not.toHaveBeenCalled();
  });
});

describe('CustomerNoticesListener · nunca lanza', () => {
  it('si el envío o la lectura fallan, el emisor no se entera', async () => {
    const { listener, notices, prisma } = build();
    notices.notify.mockRejectedValue(new Error('boom'));
    await expect(
      listener.onCreditCompleted({ store_id: STORE, credit_id: 1, credit_number: 'X', customer_id: 5, order_id: 1 }),
    ).resolves.toBeUndefined();
    prisma.bookings.findFirst.mockRejectedValue(new Error('db'));
    await expect(listener.onBookingConfirmed({ store_id: STORE, booking_id: 1 })).resolves.toBeUndefined();
  });

  it('si Redis falla usa la reserva en memoria y sigue sin repetir', async () => {
    const { listener, notices, redis } = build();
    redis.set.mockRejectedValue(new Error('redis down'));
    const event = { store_id: STORE, credit_id: 1, credit_number: 'X', customer_id: 5, order_id: 1 };
    await listener.onCreditCompleted(event);
    await listener.onCreditCompleted(event);
    expect(notices.notify).toHaveBeenCalledTimes(1);
  });
});

// A flow the store has off is checked before anything else: no read and no
// claim, so turning it on later still notifies the next case.
describe('CustomerNoticesListener · flujo apagado', () => {
  it('pedido: no lee el pedido ni reclama la clave', async () => {
    const { listener, notices, prisma, redis, flowPolicy } = build({ off: true });
    await listener.onOrderStatusChanged({ store_id: STORE, order_id: 31, order_number: 'ORD-31', old_state: 'pending_payment', new_state: 'processing' });
    expect(flowPolicy.resolveFlow).toHaveBeenCalledWith(STORE, 'order_processing');
    expect(prisma.orders.findFirst).not.toHaveBeenCalled();
    expect(redis.set).not.toHaveBeenCalled();
    expect(notices.notify).not.toHaveBeenCalled();
  });

  it.each([
    ['onBookingStarted', 'booking_started_customer', {}],
    ['onBookingCompleted', 'booking_completed_customer', {}],
    ['onBookingNoShow', 'booking_no_show_customer', {}],
    ['onServiceDepositReceived', 'booking_deposit_paid_customer', { deposit_id: 44, amount: 40000 }],
  ])('reserva %s: con %s apagado no lee la reserva ni reclama la clave', async (method, flow_key, extra) => {
    const { listener, notices, prisma, redis, flowPolicy } = build({ off: true });
    await (listener as any)[method]({ store_id: STORE, booking_id: 90, ...extra });
    expect(flowPolicy.resolveFlow).toHaveBeenCalledWith(STORE, flow_key);
    expect(prisma.bookings.findFirst).not.toHaveBeenCalled();
    expect(redis.set).not.toHaveBeenCalled();
    expect(notices.notify).not.toHaveBeenCalled();
  });

  it('cuota vencida: no reclama la clave', async () => {
    const { listener, notices, redis, flowPolicy } = build({ off: true });
    await listener.onInstallmentOverdue({
      store_id: STORE, customer_id: 5, credit_number: 'ORD-31', installment_id: 2, installment_number: 2, amount: 100, due_date: '2027-03-05',
    });
    expect(flowPolicy.resolveFlow).toHaveBeenCalledWith(STORE, 'credit_installment_overdue_customer');
    expect(redis.set).not.toHaveBeenCalled();
    expect(notices.notify).not.toHaveBeenCalled();
  });

  it('si el flujo no se puede leer, decide su valor del catálogo: un aviso nuevo nace apagado y no gasta la clave', async () => {
    const { listener, notices, flowPolicy, redis, prisma } = build();
    flowPolicy.resolveFlow.mockRejectedValue(new Error('redis down'));
    await listener.onPaymentFailed({
      store_id: STORE, order_id: 31, order_number: 'ORD-31', payment_id: 8, amount: 50000, reason: 'declined', customer_id: 5,
    });
    await listener.onOrderStatusChanged({ store_id: STORE, order_id: 31, order_number: 'ORD-31', old_state: 'pending_payment', new_state: 'processing' });
    expect(prisma.orders.findFirst).not.toHaveBeenCalled();
    expect(redis.set).not.toHaveBeenCalled();
    expect(notices.notify).not.toHaveBeenCalled();
  });
});
