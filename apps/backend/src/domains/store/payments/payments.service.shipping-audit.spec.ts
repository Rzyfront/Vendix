import { PaymentsService } from './payments.service';

/**
 * pos-envio-flujo — auditoría del precio de envío puesto a mano en el cobro
 * POS: evento `shipping_price_overridden` en `order_events` con el valor que
 * calculó el servidor, el manual y lo cobrado; en la misma transacción.
 */
describe('PaymentsService — auditoría del precio de envío manual (POS)', () => {
  const user = { id: 1, roles: ['super_admin'] };
  const item = {
    item_type: 'custom', product_name: 'Artículo', quantity: 1,
    unit_price: 10000, total_price: 10000,
  };
  const dto = (overrides: Record<string, unknown> = {}) => ({
    store_id: 1, order_id: 41, currency: 'COP', items: [item],
    requires_payment: true, delivery_type: 'home_delivery',
    shipping_method_id: 5, shipping_cost: 15000, ...overrides,
  });

  let service: any;
  let record: jest.Mock;

  const tx = (persistedShippingCost = 0) => {
    const order = {
      id: 41, order_number: 'POS-41', state: 'draft',
      subtotal_amount: 10000, tax_amount: 0,
      shipping_cost: persistedShippingCost,
    };
    return {
      // Lock del ciclo de vida de la orden adoptada (hotfix asignar mesa).
      $queryRaw: jest.fn().mockResolvedValue([{ id: 41, state: 'draft' }]),
      // La orden adoptada no tiene cuenta de mesa abierta.
      table_sessions: { findFirst: jest.fn().mockResolvedValue(null) },
      orders: {
        findFirst: jest.fn().mockResolvedValue(order),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        update: jest.fn().mockImplementation(({ data }: any) =>
          Promise.resolve({
            ...order, ...data, id: 41, store_id: 1, order_items: [],
            stores: { id: 1, organization_id: 7 },
          }),
        ),
        create: jest.fn(),
      },
      payments: { findFirst: jest.fn().mockResolvedValue(null) },
      refunds: { findFirst: jest.fn().mockResolvedValue(null) },
      bookings: { updateMany: jest.fn() },
      order_items: { findMany: jest.fn().mockResolvedValue([]), update: jest.fn() },
      order_item_options: { count: jest.fn().mockResolvedValue(0) },
      stores: { findUnique: jest.fn().mockResolvedValue({ industries: ['retail'] }) },
      order_item_taxes: { update: jest.fn() },
      shipping_methods: {
        findFirst: jest.fn().mockResolvedValue({ id: 5, store_id: 1, is_active: true }),
      },
      shipping_rates: {
        findFirst: jest.fn().mockResolvedValue({
          id: 9, shipping_method_id: 5, type: 'flat', base_cost: 15000,
        }),
      },
    };
  };

  const overrideCalls = () =>
    record.mock.calls.filter(([, evt]) => evt.type === 'shipping_price_overridden');

  beforeEach(() => {
    record = jest.fn().mockResolvedValue({ id: 1 });
    service = Object.create(PaymentsService.prototype);
    service.logger = { warn: jest.fn(), log: jest.fn(), error: jest.fn(), debug: jest.fn() };
    service.orderHistory = { record };
    service.shippingTaxService = {
      snapshotForRate: jest.fn().mockResolvedValue({
        shipping_tax_rate_id: null, shipping_tax_name: null, shipping_tax_type: null,
        shipping_tax_rate: null, shipping_tax_amount: 0,
      }),
      chargeForRate: jest.fn().mockResolvedValue({
        applies: false, reason: 'no_tax', gross: 5000, base: 5000, tax: 0,
      }),
    };
    jest.spyOn(service, 'orderHasSerializedItems').mockResolvedValue(false);
    jest.spyOn(service, 'buildPosOrderItem').mockResolvedValue({
      product_name: 'Artículo', quantity: 1, total_price: 10000, tax_amount_item: 0,
    });
    jest.spyOn(service, 'calculatePosPromotionQuote').mockResolvedValue({
      total_discount: 0, order_promotions_snapshot: [], applied_promotions: [],
    });
    jest.spyOn(service, 'calculatePosCouponDiscount').mockResolvedValue({
      coupon_id: null, coupon_code: null, discount_amount: 0,
    });
  });

  afterEach(() => jest.restoreAllMocks());

  it('manual sobre una tarifa que recotiza: guarda el calculado del servidor y reason cashier_override', async () => {
    const client = tx();
    service.shippingCalculatorService = { quoteRateGross: jest.fn().mockResolvedValue(8500) };

    await service.createOrUpdateOrderFromPos(client, dto({
      shipping_rate_id: 9, manual_shipping_price: 5000, shipping_cost: 5000,
      shipping_address_snapshot: { country_code: 'CO', city: 'Bogotá' },
    }), user);

    const calls = overrideCalls();
    expect(calls).toHaveLength(1);
    const [txArg, evt] = calls[0];
    expect(txArg).toBe(client);
    expect(evt).toEqual({
      orderId: 41,
      storeId: 1,
      organizationId: 7,
      type: 'shipping_price_overridden',
      amount: 5000,
      payload: {
        origin: 'pos',
        reason: 'cashier_override',
        calculated_cost: 8500,
        calculated_available: true,
        manual_input: 5000,
        charged_cost: 5000,
        previous_cost: null,
        shipping_method_id: 5,
        shipping_rate_id: 9,
      },
    });
  });

  it('hotfix pos-direccion-cliente: el motivo opcional del precio a mano queda en la auditoría', async () => {
    const client = tx();

    await service.createOrUpdateOrderFromPos(client, dto({
      manual_shipping_price: 7000, shipping_cost: 7000,
      manual_shipping_reason: '  Cliente frecuente  ',
    }), user);

    expect(overrideCalls()[0][1].payload).toMatchObject({
      manual_input: 7000, note: 'Cliente frecuente',
    });
  });

  it('hotfix pos-direccion-cliente: sin motivo el evento no lleva `note`', async () => {
    const client = tx();

    await service.createOrUpdateOrderFromPos(client, dto({
      manual_shipping_price: 7000, shipping_cost: 7000, manual_shipping_reason: '   ',
    }), user);

    expect(overrideCalls()[0][1].payload).not.toHaveProperty('note');
  });

  it('tarifa personalizada sin tarifa (fuera de cobertura): calculated_available false y reason quote_unavailable', async () => {
    const client = tx();

    await service.createOrUpdateOrderFromPos(client, dto({
      manual_shipping_price: 7000, shipping_cost: 7000,
    }), user);

    const calls = overrideCalls();
    expect(calls).toHaveLength(1);
    expect(calls[0][1]).toMatchObject({
      amount: 7000,
      payload: {
        reason: 'quote_unavailable',
        calculated_cost: null,
        calculated_available: false,
        manual_input: 7000,
        charged_cost: 7000,
        shipping_rate_id: null,
      },
    });
  });

  it('manual con tarifa que ya no recotiza la dirección: quote_unavailable conservando la tarifa', async () => {
    const client = tx();
    service.shippingCalculatorService = { quoteRateGross: jest.fn() };

    await service.createOrUpdateOrderFromPos(client, dto({
      shipping_rate_id: 9, manual_shipping_price: 6000, shipping_cost: 6000,
      shipping_address_snapshot: { city: 'Bogotá' },
    }), user);

    expect(overrideCalls()[0][1].payload).toMatchObject({
      reason: 'quote_unavailable',
      calculated_cost: null,
      shipping_rate_id: 9,
    });
  });

  it('ADENDA-3 · venta con pedido programado: el precio puesto a mano también queda auditado', async () => {
    const client = tx();
    service.shippingCalculatorService = { quoteRateGross: jest.fn().mockResolvedValue(8500) };

    await service.createOrUpdateOrderFromPos(client, dto({
      shipping_rate_id: 9, manual_shipping_price: 5000, shipping_cost: 5000,
      shipping_address_snapshot: { country_code: 'CO', city: 'Bogotá' },
      schedule: { start: '2026-12-11T13:00:00.000Z', end: '2026-12-11T14:00:00.000Z' },
    }), user);

    const calls = overrideCalls();
    expect(calls).toHaveLength(1);
    expect(calls[0][1]).toEqual(expect.objectContaining({
      type: 'shipping_price_overridden',
      amount: 5000,
      payload: expect.objectContaining({
        origin: 'pos', reason: 'cashier_override', calculated_cost: 8500, manual_input: 5000, charged_cost: 5000,
      }),
    }));
  });

  // Invariante (P2-1, review r1): el registro de quién puso el precio lo
  // garantiza el servidor, no el cliente. Solo un costo que sale de la tarifa
  // (o $0 sin envío) no escribe el evento.
  it('costo igual al de la tarifa (sin precio manual) no escribe el evento', async () => {
    const client = tx();
    service.shippingCalculatorService = { quoteRateGross: jest.fn().mockResolvedValue(12000) };

    await service.createOrUpdateOrderFromPos(client, dto({
      shipping_rate_id: 9, shipping_cost: 12000,
      shipping_address_snapshot: { country_code: 'CO', city: 'Bogotá' },
    }), user);

    expect(overrideCalls()).toHaveLength(0);
  });

  it('sin envío ($0, sin tarifa) no escribe el evento', async () => {
    const client = tx();

    await service.createOrUpdateOrderFromPos(client, dto({ shipping_cost: 0, delivery_type: 'pickup' }), user);

    expect(overrideCalls()).toHaveLength(0);
  });

  it('P2-1 · cliente de API: costo sin tarifa ni manual_shipping_price igual queda auditado', async () => {
    const client = tx();

    await service.createOrUpdateOrderFromPos(client, dto({ shipping_cost: 12000 }), user);

    const calls = overrideCalls();
    expect(calls).toHaveLength(1);
    expect(calls[0][1].payload).toMatchObject({
      reason: 'quote_unavailable', calculated_cost: null, manual_input: 12000, charged_cost: 12000,
      shipping_rate_id: null,
    });
  });

  // P2-2 r2 — invariante: sin manual_shipping_price la diferencia se audita,
  // pero como `cost_mismatch` (nadie escribió ese precio a mano).
  it('P2-1 · cliente de API: costo distinto del de la tarifa sin manual_shipping_price queda auditado', async () => {
    const client = tx();
    service.shippingCalculatorService = { quoteRateGross: jest.fn().mockResolvedValue(8500) };

    await service.createOrUpdateOrderFromPos(client, dto({
      shipping_rate_id: 9, shipping_cost: 3000,
      shipping_address_snapshot: { country_code: 'CO', city: 'Bogotá' },
    }), user);

    const calls = overrideCalls();
    expect(calls).toHaveLength(1);
    expect(calls[0][1].payload).toMatchObject({
      reason: 'cost_mismatch', calculated_cost: 8500, manual_input: 3000, charged_cost: 3000,
      shipping_rate_id: 9,
    });
  });

  it('cobrar un borrador con el mismo envío manual ya persistido no duplica el evento', async () => {
    const client = tx(7000);

    await service.createOrUpdateOrderFromPos(client, dto({
      manual_shipping_price: 7000, shipping_cost: 7000,
    }), user);

    expect(overrideCalls()).toHaveLength(0);
  });

  it('si escribir el evento falla, el error se propaga (la transacción no confirma la venta)', async () => {
    const client = tx();
    record.mockImplementation(async (_tx: unknown, evt: { type: string }) => {
      if (evt.type === 'shipping_price_overridden') throw new Error('db down');
      return { id: 1 };
    });

    await expect(
      service.createOrUpdateOrderFromPos(client, dto({
        manual_shipping_price: 7000, shipping_cost: 7000,
      }), user),
    ).rejects.toThrow('db down');
  });
});
