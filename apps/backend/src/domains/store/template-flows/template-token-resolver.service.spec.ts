jest.mock('../../../email/services/email-branding.service', () => ({ EmailBrandingService: class {} }));

import { TemplateTokenResolver } from './template-token-resolver.service';

// QUI-1131 · `{{promotion.*}}` is filled with a real coupon of the store.
describe('TemplateTokenResolver · coupon (QUI-1131)', () => {
  function build(coupon: Record<string, unknown> | null) {
    const prisma = {
      stores: {
        findFirst: jest.fn().mockResolvedValue({
          name: 'Tienda Sol',
          logo_url: null,
          organizations: { email: 'hola@sol.co', phone: '300', website: null },
          addresses: [],
          store_settings: { settings: { general: { currency: 'COP' } } },
        }),
      },
      coupons: { findFirst: jest.fn().mockResolvedValue(coupon) },
    };
    const branding = { getStoreEcommerceUrl: jest.fn().mockResolvedValue('https://sol.vendix.com') };
    const assets = { urlFor: jest.fn((key: string) => `https://x/${key}`) };
    return {
      resolver: new TemplateTokenResolver(prisma as never, branding as never, assets as never),
      prisma,
    };
  }

  it('fills code, discount, validity and the store link from the coupon of the same store', async () => {
    const { resolver, prisma } = build({
      code: 'NAVIDAD20',
      name: 'Navidad',
      discount_type: 'PERCENTAGE',
      discount_value: '20.00',
      valid_until: new Date('2026-12-31T15:00:00Z'),
    });
    const data = await resolver.resolve(3, { coupon_id: 77 });
    expect(prisma.coupons.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 77, store_id: 3, loyalty_reward_id: null } }),
    );
    expect(data.promotion).toEqual({
      name: 'Navidad',
      code: 'NAVIDAD20',
      discount: '20 %',
      valid_until: '31 de diciembre de 2026',
      url: 'https://sol.vendix.com',
    });
  });

  it('a fixed-amount coupon shows money; a coupon of another store fills nothing', async () => {
    const fixed = build({
      code: 'MENOS10',
      name: 'Diez mil',
      discount_type: 'FIXED_AMOUNT',
      discount_value: '10000',
      valid_until: new Date('2026-12-31T15:00:00Z'),
    });
    const data = await fixed.resolver.resolve(3, { coupon_id: 78 });
    expect((data.promotion as Record<string, string>).discount).toMatch(/10\.000/);

    const foreign = build(null);
    await expect(foreign.resolver.resolve(3, { coupon_id: 99 })).resolves.toMatchObject({ promotion: {} });
  });

  it('without a coupon, promotion stays empty (readable defaults)', async () => {
    const { resolver, prisma } = build(null);
    await expect(resolver.resolve(3, {})).resolves.toMatchObject({ promotion: {} });
    expect(prisma.coupons.findFirst).not.toHaveBeenCalled();
  });
});

// Rafael (7-dic) · booking, service, stay, scheduled order and order tokens
// from real records of the same store. An empty value is an empty string.
describe('TemplateTokenResolver · extended catalog (QUI-1131)', () => {
  function build(overrides: Record<string, unknown> = {}) {
    const prisma = {
      stores: {
        findFirst: jest.fn().mockResolvedValue({
          name: 'Tienda Sol',
          logo_url: null,
          timezone: 'America/Bogota',
          organizations: { email: 'hola@sol.co', phone: '300', website: null },
          addresses: [{ address_line1: 'Calle 10 # 5-20', city: 'Riohacha' }],
          store_settings: { settings: { general: { currency: 'COP' } } },
        }),
      },
      bookings: { findFirst: jest.fn().mockResolvedValue(null) },
      products: { findFirst: jest.fn().mockResolvedValue(null) },
      orders: { findFirst: jest.fn().mockResolvedValue(null) },
      lodging_reservations: { findFirst: jest.fn().mockResolvedValue(null) },
      store_users: { findFirst: jest.fn().mockResolvedValue(null) },
      wallets: { findFirst: jest.fn().mockResolvedValue(null) },
      ...overrides,
    };
    const branding = { getStoreEcommerceUrl: jest.fn().mockResolvedValue('https://sol.vendix.com') };
    const assets = { urlFor: jest.fn((key: string) => `https://x/${key}`) };
    return {
      resolver: new TemplateTokenResolver(prisma as never, branding as never, assets as never),
      prisma,
    };
  }

  const money = (text: unknown) => String(text).replace(/\s/g, ' ');

  it('booking: duration as saved, place, status, price, deposit, balance, notes and «Mis reservas»', async () => {
    const { resolver, prisma } = build({
      bookings: {
        findFirst: jest.fn().mockResolvedValue({
          booking_number: 'BK-1',
          date: new Date('2026-12-15T00:00:00Z'),
          start_time: '10:00',
          status: 'confirmed',
          notes: 'Llego 5 minutos tarde',
          quoted_amount: '120000',
          service_location_type: 'shop',
          service_address: null,
          product: { name: 'Facial', base_price: '99000', service_duration_minutes: 120, service_duration_unit: 'hour' },
          product_variants: null,
          provider: { display_name: 'Ana' },
          service_deposits_booking_fkey: [
            { kind: 'received', status: 'completed', amount: '50000' },
            { kind: 'received', status: 'pending', amount: '9999' },
            { kind: 'refunded', status: 'completed', amount: '10000' },
          ],
        }),
      },
    });
    const data = await resolver.resolve(3, { booking_id: 9 });
    expect(prisma.bookings.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 9, store_id: 3 } }),
    );
    const booking = data.booking as Record<string, string>;
    expect(booking.duration).toBe('2 horas');
    expect(booking.location).toBe('Calle 10 # 5-20, Riohacha');
    expect(booking.status).toBe('Confirmada');
    expect(money(booking.price)).toMatch(/120\.000/);
    expect(money(booking.deposit_paid)).toMatch(/40\.000/);
    expect(money(booking.balance_due)).toMatch(/80\.000/);
    expect(booking.notes).toBe('Llego 5 minutos tarde');
    expect(booking.manage_url).toBe('https://sol.vendix.com/account/reservations');
  });

  it('booking at home: the customer address; a variant duration wins; no price → empty money tokens', async () => {
    const { resolver } = build({
      bookings: {
        findFirst: jest.fn().mockResolvedValue({
          booking_number: 'BK-2',
          date: new Date('2026-12-15T00:00:00Z'),
          start_time: '10:00',
          status: 'no_show',
          notes: null,
          quoted_amount: null,
          service_location_type: 'home',
          service_address: { label: 'Casa', address_line1: 'Cra 7 # 1-2', address_line2: null, city: 'Maicao' },
          product: { name: 'Plan', base_price: null, service_duration_minutes: 60, service_duration_unit: 'hour' },
          product_variants: { service_duration_minutes: 2880, service_duration_unit: 'day' },
          provider: null,
          service_deposits_booking_fkey: [],
        }),
      },
    });
    const booking = (await resolver.resolve(3, { booking_id: 9 })).booking as Record<string, string>;
    expect(booking.duration).toBe('2 días');
    expect(booking.location).toBe('Casa · Cra 7 # 1-2, Maicao');
    expect(booking.status).toBe('No asistió');
    expect(booking.price).toBe('');
    expect(booking.balance_due).toBe('');
    expect(booking.notes).toBe('');
  });

  it('booking without quote: the price of the chosen variant wins over the service base price', async () => {
    const { resolver } = build({
      bookings: {
        findFirst: jest.fn().mockResolvedValue({
          booking_number: 'BK-3',
          date: new Date('2026-12-15T00:00:00Z'),
          start_time: '10:00',
          status: 'confirmed',
          notes: null,
          quoted_amount: null,
          service_location_type: 'in_store',
          service_address: null,
          product: { name: 'Corte', base_price: '30000', service_duration_minutes: 60, service_duration_unit: 'hour' },
          product_variants: { service_duration_minutes: null, service_duration_unit: null, price_override: '45000' },
          provider: null,
          service_deposits_booking_fkey: [],
        }),
      },
    });
    const booking = (await resolver.resolve(3, { booking_id: 9 })).booking as Record<string, string>;
    expect(money(booking.price)).toMatch(/45\.000/);
    expect(money(booking.balance_due)).toMatch(/45\.000/);
  });

  it('service product: duration «número + unidad» without converting and a short description', async () => {
    const { resolver, prisma } = build({
      products: {
        findFirst: jest.fn().mockResolvedValue({
          name: 'Masaje',
          slug: 'masaje',
          base_price: '80000',
          description: '<p>Masaje relajante de cuerpo completo con aceites esenciales y piedras calientes, ideal para descansar después de una semana larga de trabajo y estrés acumulado.</p>',
          service_duration_minutes: 90,
          service_duration_unit: 'minute',
          product_images: [],
        }),
      },
    });
    const product = (await resolver.resolve(3, { product_id: 4 })).product as Record<string, string>;
    expect(prisma.products.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 4, store_id: 3 } }),
    );
    expect(product.duration).toBe('90 minutos');
    expect(product.short_description.startsWith('Masaje relajante')).toBe(true);
    expect(product.short_description).not.toContain('<');
    expect(product.short_description.length).toBeLessThanOrEqual(141);
  });

  it('hotel stay: room type, room, dates, nights and guests of the same store', async () => {
    const { resolver, prisma } = build({
      lodging_reservations: {
        findFirst: jest.fn().mockResolvedValue({
          reservation_number: 'H-77',
          arrival_date: new Date('2026-12-20T00:00:00Z'),
          departure_date: new Date('2026-12-23T00:00:00Z'),
          rooms: [
            { adults: 2, children: 1, unit_type: { name: 'Doble' }, unit: { code: '201' } },
            { adults: 1, children: 0, unit_type: { name: 'Sencilla' }, unit: null },
          ],
        }),
      },
    });
    const data = await resolver.resolve(3, { lodging_reservation_id: 5 });
    expect(prisma.lodging_reservations.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 5, store_id: 3 } }),
    );
    expect(data.stay).toEqual({
      number: 'H-77',
      room_type: 'Doble, Sencilla',
      room: '201',
      arrival_date: '20 de diciembre de 2026',
      departure_date: '23 de diciembre de 2026',
      nights: '3',
      guests: '4',
    });
  });

  it('order: scheduled date and slot, payment method, balance, shipping address and carrier', async () => {
    const { resolver } = build({
      orders: {
        findFirst: jest.fn().mockResolvedValue({
          order_number: 'ORD-9',
          grand_total: '100000',
          remaining_balance: '0',
          currency: 'COP',
          state: 'processing',
          created_at: new Date('2026-12-01T15:00:00Z'),
          customer_id: null,
          contact_name: null,
          contact_email: null,
          order_items: [],
          shipping_address_snapshot: { address_line1: 'Av. 1 # 2-3', city: 'Riohacha' },
          addresses_orders_shipping_address_idToaddresses: null,
          shipping_method: { name: 'Envío nacional', provider_name: 'servientrega', default_carrier_supplier: { name: 'Servientrega S.A.' } },
          payments: [
            { state: 'failed', amount: '100000', withheld_amount: '0', store_payment_method: { display_name: 'Tarjeta', system_payment_method: { display_name: 'Tarjeta' } } },
            { state: 'succeeded', amount: '70000', withheld_amount: '0', store_payment_method: { display_name: null, system_payment_method: { display_name: 'Efectivo' } } },
          ],
          dispatch_notes: [
            { courier_name: 'Pedro', dispatch_route_stops: [{ route: { external_carrier: { name: 'Coordinadora' } } }] },
          ],
          fulfillment_schedule: {
            scheduled_start: new Date('2026-12-24T15:00:00Z'),
            scheduled_end: new Date('2026-12-24T17:00:00Z'),
          },
        }),
      },
    });
    const order = (await resolver.resolve(3, { order_id: 8 })).order as Record<string, string>;
    expect(order.scheduled_date).toBe('24 de diciembre de 2026');
    expect(order.scheduled_slot).toBe('10:00 – 12:00');
    expect(order.payment_method).toBe('Efectivo');
    expect(money(order.balance_due)).toMatch(/30\.000/);
    expect(order.shipping_address).toBe('Av. 1 # 2-3, Riohacha');
    expect(order.shipping_method).toBe('Envío nacional');
    // The carrier of the active route wins over the shipping method default.
    expect(order.carrier).toBe('Coordinadora');
  });

  it('order balance comes from the payments: unpaid → total, cancelled → 0; carrier falls back to the method', async () => {
    const base = {
      order_number: 'ORD-11',
      grand_total: '45000',
      remaining_balance: '0',
      currency: 'COP',
      state: 'created',
      created_at: new Date('2026-12-01T15:00:00Z'),
      customer_id: null,
      contact_name: null,
      contact_email: null,
      order_items: [],
      shipping_address_snapshot: null,
      addresses_orders_shipping_address_idToaddresses: null,
      shipping_method: { name: 'Envío', provider_name: 'servientrega', default_carrier_supplier: null },
      payments: [{ state: 'pending', amount: '45000', withheld_amount: '0', store_payment_method: null }],
      fulfillment_schedule: null,
      dispatch_notes: [{ courier_name: null, dispatch_route_stops: [] }],
    };
    const unpaid = build({ orders: { findFirst: jest.fn().mockResolvedValue(base) } });
    const order = (await unpaid.resolver.resolve(3, { order_id: 8 })).order as Record<string, string>;
    expect(money(order.balance_due)).toMatch(/45\.000/);
    expect(order.carrier).toBe('servientrega');
    const cancelled = build({ orders: { findFirst: jest.fn().mockResolvedValue({ ...base, state: 'cancelled' }) } });
    const closed = (await cancelled.resolver.resolve(3, { order_id: 8 })).order as Record<string, string>;
    expect(money(closed.balance_due)).not.toMatch(/45/);
    expect(money(closed.balance_due)).toMatch(/0/);
  });

  it('QUI-1397: el saldo del mensaje incluye lo devuelto que el cliente sigue debiendo', async () => {
    const refund = {
      state: 'completed', amount: '20000', payment_id: 1, subtotal_refund: '0', tax_refund: '0', shipping_refund: '0',
      order_effect: 'owed', order_discount_amount: null as string | null, refund_items: [],
    };
    const base = {
      order_number: 'ORD-12', grand_total: '100000', tip_amount: '0', currency: 'COP', state: 'processing',
      created_at: new Date('2026-12-01T15:00:00Z'), customer_id: null, order_items: [],
      payments: [{ id: 1, state: 'partially_refunded', amount: '100000', withheld_amount: '0', store_payment_method: null }],
      refunds: [refund],
    };
    const balance = async (row: object) => {
      const { resolver } = build({ orders: { findFirst: jest.fn().mockResolvedValue(row) } });
      return money(((await resolver.resolve(3, { order_id: 8 })).order as Record<string, string>).balance_due);
    };
    expect(await balance(base)).toMatch(/20\.000/);
    const discounted = { ...base, grand_total: '80000', refunds: [{ ...refund, order_effect: 'discount', order_discount_amount: '20000' }] };
    expect(await balance(discounted)).not.toMatch(/[1-9]/);
  });

  it('D93 · assertOrderOfStore: an order of the store passes, any other is a 404 ORD_FIND_001', async () => {
    const found = build({ orders: { findFirst: jest.fn().mockResolvedValue({ id: 8 }) } });
    await expect(found.resolver.assertOrderOfStore(3, 8)).resolves.toBeUndefined();
    expect(found.prisma.orders.findFirst).toHaveBeenCalledWith({
      where: { id: 8, store_id: 3 },
      select: { id: true },
    });
    const foreign = build();
    await expect(foreign.resolver.assertOrderOfStore(3, 99)).rejects.toMatchObject({
      errorCode: 'ORD_FIND_001',
    });
  });

  it('order without schedule, payments or shipping: the new tokens are empty strings', async () => {
    const { resolver } = build({
      orders: {
        findFirst: jest.fn().mockResolvedValue({
          order_number: 'ORD-10',
          grand_total: '5000',
          remaining_balance: '0',
          currency: 'COP',
          state: 'finished',
          created_at: new Date('2026-12-01T15:00:00Z'),
          customer_id: null,
          contact_name: null,
          contact_email: null,
          order_items: [],
          shipping_address_snapshot: null,
          addresses_orders_shipping_address_idToaddresses: null,
          shipping_method: null,
          payments: [],
          fulfillment_schedule: null,
        }),
      },
    });
    const order = (await resolver.resolve(3, { order_id: 8 })).order as Record<string, string>;
    for (const key of ['scheduled_date', 'scheduled_slot', 'payment_method', 'shipping_address', 'shipping_method', 'carrier']) {
      expect(order[key]).toBe('');
    }
    // No payment collected yet: the whole total is still owed.
    expect(money(order.balance_due)).toMatch(/5\.000/);
  });
});

// QUI-1132 · WhatsApp reads the same data: the guest's phone of the order and
// how many units of the acquired product were bought.
describe('TemplateTokenResolver · WhatsApp (QUI-1132)', () => {
  const guestOrder = {
    order_number: 'ORD-12',
    grand_total: '5000',
    remaining_balance: '0',
    currency: 'COP',
    state: 'finished',
    created_at: new Date('2026-12-01T15:00:00Z'),
    customer_id: null,
    contact_name: 'Luisa Paz',
    contact_email: null,
    contact_phone: '+57 300 555 0101',
    order_items: [],
    shipping_address_snapshot: null,
    addresses_orders_shipping_address_idToaddresses: null,
    shipping_method: null,
    payments: [],
    fulfillment_schedule: null,
  };
  function build(product: Record<string, unknown> | null, items: Array<{ quantity: number }>) {
    const prisma = {
      stores: {
        findFirst: jest.fn().mockResolvedValue({
          name: 'Tienda Sol',
          logo_url: null,
          timezone: 'America/Bogota',
          organizations: { email: 'hola@sol.co', phone: '300', website: null },
          addresses: [],
          store_settings: { settings: { general: { currency: 'COP' } } },
        }),
      },
      orders: { findFirst: jest.fn().mockResolvedValue(guestOrder) },
      products: { findFirst: jest.fn().mockResolvedValue(product) },
      order_items: { findMany: jest.fn().mockResolvedValue(items) },
    };
    const branding = { getStoreEcommerceUrl: jest.fn().mockResolvedValue('https://sol.vendix.com') };
    const assets = { urlFor: jest.fn((key: string) => `https://x/${key}`) };
    return {
      resolver: new TemplateTokenResolver(prisma as never, branding as never, assets as never),
      prisma,
    };
  }
  const camiseta = { name: 'Camiseta', slug: 'camiseta', base_price: '50000', description: null, product_images: [] };

  it('a guest checkout is reachable by the phone of the order; the internal field never leaks', async () => {
    const { resolver } = build(null, []);
    const data = await resolver.resolve(3, { order_id: 8 });
    expect((data.customer as Record<string, string>).phone).toBe('+57 300 555 0101');
    expect((data.customer as Record<string, string>).first_name).toBe('Luisa');
    expect(data.order).not.toHaveProperty('__contact_phone');
  });

  it('«product acquired» fills product.quantity with the units of that product in the same order and store', async () => {
    const { resolver, prisma } = build(camiseta, [{ quantity: 2 }, { quantity: 1 }]);
    const data = await resolver.resolve(3, { order_id: 8, product_id: 4 });
    expect(prisma.order_items.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { order_id: 8, product_id: 4, orders: { store_id: 3 } } }),
    );
    expect((data.product as Record<string, string>).quantity).toBe('3');
  });

  it('without an order, or with a product of another store, there is no quantity (the token falls back)', async () => {
    const alone = build(camiseta, []);
    const data = await alone.resolver.resolve(3, { product_id: 4 });
    expect(data.product).not.toHaveProperty('quantity');
    expect(alone.prisma.order_items.findMany).not.toHaveBeenCalled();

    const foreign = build(null, [{ quantity: 5 }]);
    await expect(foreign.resolver.resolve(3, { order_id: 8, product_id: 4 })).resolves.toMatchObject({
      product: {},
    });
    expect(foreign.prisma.order_items.findMany).not.toHaveBeenCalled();
  });
});

// QUI-1199 · E-W2 · a WhatsApp campaign reads `customer.*` of every recipient at once.
describe('TemplateTokenResolver · customerTokens (QUI-1199)', () => {
  function build() {
    const prisma = {
      stores: {
        findFirst: jest.fn().mockResolvedValue({ store_settings: { settings: { general: { currency: 'COP' } } } }),
      },
      store_users: {
        findMany: jest.fn().mockResolvedValue([
          {
            user_id: 1,
            user: { first_name: 'Ana', last_name: 'Gil', email: 'ana@x.co', phone: '300', document_number: '1020' },
          },
          {
            user_id: 2,
            user: { first_name: 'Luis', last_name: null, email: null, phone: null, document_number: null },
          },
        ]),
      },
      wallets: { findMany: jest.fn().mockResolvedValue([{ customer_id: 1, balance: '25000' }]) },
    };
    const resolver = new TemplateTokenResolver(prisma as never, {} as never, {} as never);
    return { resolver, prisma };
  }

  it('reads every customer of the same store in one query each, with the same values as resolve', async () => {
    const { resolver, prisma } = build();
    const tokens = await resolver.customerTokens(3, [1, 2, 1, 9]);
    expect(prisma.store_users.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { store_id: 3, user_id: { in: [1, 2, 9] } } }),
    );
    expect(prisma.wallets.findMany).toHaveBeenCalledWith(
      // r4 H21 · always the same wallet for a customer with more than one.
      expect.objectContaining({ where: { store_id: 3, customer_id: { in: [1, 2, 9] } }, orderBy: { id: 'asc' } }),
    );
    expect(tokens.get(1)).toMatchObject({
      'customer.full_name': 'Ana Gil',
      'customer.email': 'ana@x.co',
      'customer.document_number': '1020',
    });
    expect(tokens.get(1)?.['customer.balance']).toMatch(/25\.000/);
    // No wallet and no data: empty strings, so the send uses the catalog fallback.
    expect(tokens.get(2)).toMatchObject({ 'customer.balance': '', 'customer.document_number': '', 'customer.email': '' });
    // A customer of another store is not read.
    expect(tokens.has(9)).toBe(false);
  });

  it('without recipients it does not query', async () => {
    const { resolver, prisma } = build();
    await expect(resolver.customerTokens(3, [])).resolves.toEqual(new Map());
    expect(prisma.store_users.findMany).not.toHaveBeenCalled();
  });
});
