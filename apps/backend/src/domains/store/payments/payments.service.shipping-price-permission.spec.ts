import { PaymentsService } from './payments.service';
import { RequestContextService } from '@common/context/request-context.service';
import { ErrorCodes } from 'src/common/errors';
import { hasShippingPriceOverridePermission } from '../orders/order-history/shipping-override-audit.util';

const DENIED = {
  errorCode: ErrorCodes.AUTH_PERM_001.code,
  message: 'No tienes permiso para cambiar el precio del envío.',
};

/**
 * Hotfix pos-direccion-cliente (P2).
 *
 * Como cajero en el POS, quiero cobrar un domicilio con la tarifa automática
 * sin pedir permisos extra; y como dueño, quiero que solo quien tenga
 * `store:pos:shipping_price_override` pueda poner a mano el precio del envío.
 */
describe('PaymentsService — permiso del precio de envío a mano (POS)', () => {
  const SENTINEL = new Error('passed-permission-gate');
  const item = {
    item_type: 'custom', product_name: 'Artículo', quantity: 1,
    unit_price: 10000, total_price: 10000,
  };
  const dto = (overrides: Record<string, unknown> = {}) => ({
    currency: 'COP', items: [item], requires_payment: true,
    delivery_type: 'home_delivery', shipping_method_id: 5, shipping_rate_id: 9,
    shipping_cost: 6000, ...overrides,
  });
  const cashier = {
    id: 3, roles: ['cashier'],
    permissions: [{ name: 'store:pos:access', status: 'active' }],
  };
  const admin = {
    id: 1, roles: ['admin'],
    permissions: [
      { name: 'store:pos:access', status: 'active' },
      { name: 'store:pos:shipping_price_override', status: 'active' },
    ],
  };

  let service: any;

  beforeEach(() => {
    jest.spyOn(RequestContextService, 'getContext').mockReturnValue({ store_id: 1 } as never);
    service = Object.create(PaymentsService.prototype);
    service.logger = { warn: jest.fn(), log: jest.fn(), error: jest.fn(), debug: jest.fn() };
    service.prisma = { products: { findMany: jest.fn().mockResolvedValue([]) } };
    service.validateUserAccess = jest.fn().mockResolvedValue(undefined);
    // Cualquier paso posterior al chequeo de permiso: el test solo mira la puerta.
    service.findPosWalletAttemptReplay = jest.fn().mockRejectedValue(SENTINEL);
  });

  afterEach(() => jest.restoreAllMocks());

  it('cajero sin el permiso: rechaza manual_shipping_price con AUTH_PERM_001', async () => {
    await expect(
      service.processPosPayment(dto({ manual_shipping_price: 3000 }), cashier),
    ).rejects.toMatchObject(DENIED);
    expect(service.findPosWalletAttemptReplay).not.toHaveBeenCalled();
  });

  it('cajero sin el permiso: tampoco puede una tarifa personalizada en $0', async () => {
    await expect(
      service.processPosPayment(
        dto({ shipping_rate_id: undefined, manual_shipping_price: 0, shipping_cost: 0 }),
        cashier,
      ),
    ).rejects.toMatchObject(DENIED);
    expect(service.findPosWalletAttemptReplay).not.toHaveBeenCalled();
  });

  it('cajero sin el permiso: la tarifa automática sigue pasando', async () => {
    await expect(service.processPosPayment(dto(), cashier)).rejects.toBe(SENTINEL);
  });

  it('admin con el permiso: el precio a mano pasa la puerta', async () => {
    await expect(
      service.processPosPayment(dto({ manual_shipping_price: 3000 }), admin),
    ).rejects.toBe(SENTINEL);
  });

  it('permiso inactivo no cuenta', async () => {
    const inactive = {
      ...admin,
      permissions: [{ name: 'store:pos:shipping_price_override', status: 'inactive' }],
    };
    await expect(
      service.processPosPayment(dto({ manual_shipping_price: 3000 }), inactive),
    ).rejects.toMatchObject(DENIED);
  });

  it('super_admin pasa sin el permiso explícito', async () => {
    await expect(
      service.processPosPayment(dto({ manual_shipping_price: 3000 }), { id: 9, roles: ['super_admin'] }),
    ).rejects.toBe(SENTINEL);
  });
});

/**
 * Hotfix pos-direccion-cliente (r2, decisión de Rafael 13-dic).
 *
 * Como dueño en el POS, quiero que un costo de envío que no sale de la tarifa
 * ni del precio a mano solo lo cobre quien tiene
 * `store:pos:shipping_price_override`; sin ese permiso, una diferencia de más
 * de $49 con el calculado rechaza el cobro y una de hasta $49 cobra el
 * calculado.
 */
describe('PaymentsService — costo de envío que no cuadra con lo calculado (POS)', () => {
  const MISMATCH = {
    errorCode: ErrorCodes.PAY_VALIDATE_001.code,
    message: expect.stringContaining('no coincide con el de la tarifa'),
  };
  const item = {
    item_type: 'custom', product_name: 'Artículo', quantity: 1,
    unit_price: 10000, total_price: 10000,
  };
  const cashier = {
    id: 3, roles: ['cashier'],
    permissions: [{ name: 'store:pos:access', status: 'active' }],
  };
  const admin = {
    id: 1, roles: ['admin'],
    permissions: [
      { name: 'store:pos:access', status: 'active' },
      { name: 'store:pos:shipping_price_override', status: 'active' },
    ],
  };
  const dto = (overrides: Record<string, unknown> = {}) => ({
    store_id: 1, order_id: 41, currency: 'COP', items: [item],
    requires_payment: true, delivery_type: 'home_delivery',
    shipping_method_id: 5, ...overrides,
  });
  const withRate = (shipping_cost: number) => dto({
    shipping_rate_id: 9, shipping_cost,
    shipping_address_snapshot: { country_code: 'CO', city: 'Bogotá' },
  });

  let service: any;
  let record: jest.Mock;

  /**
   * `lastOverrideAmount`: monto del último `shipping_price_overridden` de la
   * orden adoptada (constancia de que un usuario con permiso fijó el envío);
   * `null` = no hay evento.
   */
  const tx = (
    persistedShippingCost = 0,
    persisted: Record<string, unknown> = {},
    lastOverrideAmount: number | null = null,
  ) => {
    const order = {
      id: 41, order_number: 'POS-41', state: 'draft',
      subtotal_amount: 10000, tax_amount: 0,
      shipping_cost: persistedShippingCost,
      shipping_rate_id: null, shipping_address_id: null, customer_id: null,
      ...persisted,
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
      order_events: {
        findFirst: jest.fn().mockResolvedValue(
          lastOverrideAmount == null ? null : { amount: lastOverrideAmount },
        ),
      },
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
      addresses: {
        findFirst: jest.fn().mockResolvedValue({ country_code: 'CO', city: 'Bogotá' }),
      },
    };
  };

  /** `shipping_cost` que quedó en la orden (lo que se cobra). */
  const charged = (client: ReturnType<typeof tx>) => {
    const call = client.orders.update.mock.calls.find(
      ([arg]: any[]) => arg?.data && 'shipping_cost' in arg.data,
    );
    return call?.[0].data.shipping_cost;
  };
  const overrideCalls = () =>
    record.mock.calls.filter(([, evt]) => evt.type === 'shipping_price_overridden');

  beforeEach(() => {
    record = jest.fn().mockResolvedValue({ id: 1 });
    service = Object.create(PaymentsService.prototype);
    service.logger = { warn: jest.fn(), log: jest.fn(), error: jest.fn(), debug: jest.fn() };
    service.orderHistory = { record };
    // El servidor recalcula la tarifa 9 para esta dirección en $8.500.
    service.shippingCalculatorService = { quoteRateGross: jest.fn().mockResolvedValue(8500) };
    service.shippingTaxService = {
      snapshotForRate: jest.fn().mockResolvedValue({
        shipping_tax_rate_id: null, shipping_tax_name: null, shipping_tax_type: null,
        shipping_tax_rate: null, shipping_tax_amount: 0,
      }),
      chargeForRate: jest.fn(),
    };
    jest.spyOn(service, 'orderHasSerializedItems').mockResolvedValue(false);
    // Borrador nuevo: el número de orden no es lo que se prueba.
    jest.spyOn(service, 'generateOrderNumber').mockResolvedValue('POS-99');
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

  describe('atajo con tarifa: el costo no cuadra con el recálculo', () => {
    it('cajero sin permiso, $500 de diferencia: rechaza el cobro', async () => {
      const client = tx();
      await expect(
        service.createOrUpdateOrderFromPos(client, withRate(9000), cashier),
      ).rejects.toMatchObject(MISMATCH);
      expect(client.orders.update).not.toHaveBeenCalled();
      expect(overrideCalls()).toHaveLength(0);
    });

    it('cajero sin permiso, $50 de diferencia (justo fuera del margen): rechaza', async () => {
      await expect(
        service.createOrUpdateOrderFromPos(tx(), withRate(8550), cashier),
      ).rejects.toMatchObject(MISMATCH);
    });

    it('cajero sin permiso, $49 de diferencia: cobra el calculado sin auditoría', async () => {
      const client = tx();
      await service.createOrUpdateOrderFromPos(client, withRate(8549), cashier);
      expect(charged(client)).toBe(8500);
      expect(overrideCalls()).toHaveLength(0);
    });

    it('cajero sin permiso, $49 por debajo: también cobra el calculado', async () => {
      const client = tx();
      await service.createOrUpdateOrderFromPos(client, withRate(8451), cashier);
      expect(charged(client)).toBe(8500);
    });

    it('cajero sin permiso, costo igual al recalculado: cobra normal', async () => {
      const client = tx();
      await service.createOrUpdateOrderFromPos(client, withRate(8500), cashier);
      expect(charged(client)).toBe(8500);
      expect(overrideCalls()).toHaveLength(0);
    });

    it('admin con permiso, fuera del margen: cobra lo enviado y queda auditado', async () => {
      const client = tx();
      await service.createOrUpdateOrderFromPos(client, withRate(9000), admin);
      expect(charged(client)).toBe(9000);
      expect(overrideCalls()).toHaveLength(1);
      expect(overrideCalls()[0][1].payload).toMatchObject({
        reason: 'cost_mismatch', calculated_cost: 8500, manual_input: 9000, charged_cost: 9000,
      });
    });

    it('admin con permiso, dentro del margen: cobra lo enviado (no se redondea)', async () => {
      const client = tx();
      await service.createOrUpdateOrderFromPos(client, withRate(8530), admin);
      expect(charged(client)).toBe(8530);
    });

    it('cajero cobrando un borrador con el envío que fijó alguien con permiso: no se rechaza', async () => {
      const client = tx(9000, { shipping_rate_id: 9 }, 9000);
      await service.createOrUpdateOrderFromPos(client, withRate(9000), cashier);
      expect(charged(client)).toBe(9000);
    });

    it('r4 — borrador con ese envío guardado pero sin constancia de permiso: rechaza', async () => {
      const client = tx(9000, { shipping_rate_id: 9 });
      await expect(
        service.createOrUpdateOrderFromPos(client, withRate(9000), cashier),
      ).rejects.toMatchObject(MISMATCH);
      expect(client.orders.update).not.toHaveBeenCalled();
    });
  });

  describe('atajo sin tarifa ni precio a mano (el servidor calcula $0)', () => {
    it('cajero sin permiso, $12.000: rechaza el cobro', async () => {
      const client = tx();
      await expect(
        service.createOrUpdateOrderFromPos(client, dto({ shipping_cost: 12000 }), cashier),
      ).rejects.toMatchObject(MISMATCH);
      expect(client.orders.update).not.toHaveBeenCalled();
    });

    it('cajero sin permiso, $50: rechaza (fuera del margen)', async () => {
      await expect(
        service.createOrUpdateOrderFromPos(tx(), dto({ shipping_cost: 50 }), cashier),
      ).rejects.toMatchObject(MISMATCH);
    });

    it('cajero sin permiso, $49: cobra $0 sin auditoría', async () => {
      const client = tx();
      await service.createOrUpdateOrderFromPos(client, dto({ shipping_cost: 49 }), cashier);
      expect(charged(client)).toBe(0);
      expect(overrideCalls()).toHaveLength(0);
    });

    it('admin con permiso, $12.000: cobra lo enviado y queda auditado', async () => {
      const client = tx();
      await service.createOrUpdateOrderFromPos(client, dto({ shipping_cost: 12000 }), admin);
      expect(charged(client)).toBe(12000);
      expect(overrideCalls()).toHaveLength(1);
      expect(overrideCalls()[0][1].payload).toMatchObject({
        reason: 'quote_unavailable', calculated_cost: null, charged_cost: 12000,
      });
    });

    it('cajero cobrando un borrador con el envío que fijó alguien con permiso: no se rechaza', async () => {
      const client = tx(12000, {}, 12000);
      await service.createOrUpdateOrderFromPos(client, dto({ shipping_cost: 12000 }), cashier);
      expect(charged(client)).toBe(12000);
    });

    /**
     * r4 (MAJOR 1) — Como dueño, quiero que un cajero que crea una orden por
     * `POST /store/orders` con un envío inventado y sin tarifa no la pueda
     * cobrar luego en el POS adoptándola con el mismo cliente y dirección.
     */
    it('r4 — orden adoptada sin tarifa y $12.000 sin constancia de permiso: rechaza', async () => {
      const client = tx(12000);
      await expect(
        service.createOrUpdateOrderFromPos(client, dto({ shipping_cost: 12000 }), cashier),
      ).rejects.toMatchObject(MISMATCH);
      expect(client.orders.update).not.toHaveBeenCalled();
      expect(client.order_events.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            order_id: 41, store_id: 1, event_type: 'shipping_price_overridden',
          }),
          orderBy: { id: 'desc' },
        }),
      );
    });

    it('r4 — el último precio auditado es otro: rechaza', async () => {
      await expect(
        service.createOrUpdateOrderFromPos(
          tx(12000, {}, 8000), dto({ shipping_cost: 12000 }), cashier,
        ),
      ).rejects.toMatchObject(MISMATCH);
    });

    it('r4 — sin constancia, dentro del margen: cobra el calculado ($0)', async () => {
      const client = tx(30);
      await service.createOrUpdateOrderFromPos(client, dto({ shipping_cost: 30 }), cashier);
      expect(charged(client)).toBe(0);
    });

    it('cajero sin envío ($0): pasa', async () => {
      const client = tx();
      await service.createOrUpdateOrderFromPos(
        client, dto({ shipping_cost: 0, delivery_type: 'pickup' }), cashier,
      );
      expect(overrideCalls()).toHaveLength(0);
    });
  });

  /**
   * r3 — cierra los dos atajos que la revisión ciega marcó como P1: un cajero
   * que manda `shipping_cost` por la API sin `manual_shipping_price` no puede
   * fijar el envío que quiera.
   */
  describe('atajo sin tarifa y con tarifa: el costo del cliente no manda', () => {
    it('cajero sin permiso, sin tarifa y un costo de $50.000: rechaza', async () => {
      const client = tx();
      await expect(
        service.createOrUpdateOrderFromPos(
          client,
          dto({ shipping_rate_id: undefined, shipping_cost: 50000 }),
          cashier,
        ),
      ).rejects.toMatchObject(MISMATCH);
      expect(client.orders.update).not.toHaveBeenCalled();
      expect(overrideCalls()).toHaveLength(0);
    });

    it('cajero sin permiso, con tarifa y un costo distinto al recalculado: rechaza', async () => {
      const client = tx();
      await expect(
        service.createOrUpdateOrderFromPos(client, withRate(40000), cashier),
      ).rejects.toMatchObject(MISMATCH);
      expect(client.orders.update).not.toHaveBeenCalled();
    });
  });

  /**
   * r3 — Como dueño en el POS, quiero que un cajero sin permiso no cobre un
   * envío inventado eligiendo una tarifa que el servidor no puede recalcular
   * (por peso, por precio, por distancia o de transportadora sin dirección).
   */
  describe('tarifa no flat que el servidor no puede recotizar', () => {
    const NO_QUOTE = {
      errorCode: ErrorCodes.PAY_VALIDATE_001.code,
      message: expect.stringContaining('No se pudo calcular el envío de esta tarifa'),
    };
    const calculatedRate = (client: ReturnType<typeof tx>) => {
      client.shipping_rates.findFirst.mockResolvedValue({
        id: 9, shipping_method_id: 5, type: 'weight_based', base_cost: 0,
      });
      return client;
    };
    const noAddress = (shipping_cost: number) =>
      dto({ shipping_rate_id: 9, shipping_cost });

    beforeEach(() => {
      service.shippingCalculatorService.quoteRateGross.mockResolvedValue(null);
    });

    it('cajero sin permiso, $12.000 sin dirección: rechaza con mensaje claro', async () => {
      const client = calculatedRate(tx());
      await expect(
        service.createOrUpdateOrderFromPos(client, noAddress(12000), cashier),
      ).rejects.toMatchObject(NO_QUOTE);
      expect(client.orders.update).not.toHaveBeenCalled();
    });

    it('cajero sin permiso, $50 (fuera del margen): rechaza', async () => {
      await expect(
        service.createOrUpdateOrderFromPos(calculatedRate(tx()), noAddress(50), cashier),
      ).rejects.toMatchObject(NO_QUOTE);
    });

    it('cajero sin permiso, $49 (dentro del margen): cobra $0', async () => {
      const client = calculatedRate(tx());
      await service.createOrUpdateOrderFromPos(client, noAddress(49), cashier);
      expect(charged(client)).toBe(0);
    });

    it('admin con permiso, $12.000: cobra lo enviado', async () => {
      const client = calculatedRate(tx());
      await service.createOrUpdateOrderFromPos(client, noAddress(12000), admin);
      expect(charged(client)).toBe(12000);
    });

    it('admin con permiso, $30 (dentro del margen): cobra lo enviado', async () => {
      const client = calculatedRate(tx());
      await service.createOrUpdateOrderFromPos(client, noAddress(30), admin);
      expect(charged(client)).toBe(30);
    });

    it('cajero sin permiso no puede guardar un borrador nuevo con ese costo inventado', async () => {
      const client = calculatedRate(tx());
      await expect(
        service.createOrUpdateOrderFromPos(
          client,
          dto({
            order_id: undefined, is_draft: true, requires_payment: false,
            shipping_rate_id: 9, shipping_cost: 12000,
          }),
          cashier,
        ),
      ).rejects.toMatchObject(NO_QUOTE);
      expect(client.orders.create).not.toHaveBeenCalled();
    });
  });

  describe('borrador nuevo guardado por un cajero sin permiso', () => {
    it('con tarifa flat y un costo inventado: rechaza y no guarda', async () => {
      const client = tx();
      await expect(
        service.createOrUpdateOrderFromPos(
          client,
          dto({
            order_id: undefined, is_draft: true, requires_payment: false,
            shipping_rate_id: 9, shipping_cost: 40000,
            shipping_address_snapshot: { country_code: 'CO', city: 'Bogotá' },
          }),
          cashier,
        ),
      ).rejects.toMatchObject(MISMATCH);
      expect(client.orders.create).not.toHaveBeenCalled();
    });
  });

  /**
   * r3 — la exención de «envío ya guardado» solo vale si el cobro conserva la
   * tarifa, la dirección y el cliente de la orden adoptada.
   */
  describe('exención del borrador adoptado', () => {
    const saved = { shipping_rate_id: 9, shipping_address_id: 70, customer_id: 20 };
    const adopted = (overrides: Record<string, unknown> = {}) => dto({
      shipping_rate_id: 9, shipping_cost: 9000,
      shipping_address_id: 70, customer_id: 20, ...overrides,
    });

    it('misma tarifa, dirección y cliente, con constancia de permiso: cobra el envío guardado', async () => {
      const client = tx(9000, saved, 9000);
      await service.createOrUpdateOrderFromPos(client, adopted(), cashier);
      expect(charged(client)).toBe(9000);
    });

    it('r4 — mismo contexto sin constancia de permiso: aplica la regla normal y rechaza', async () => {
      await expect(
        service.createOrUpdateOrderFromPos(tx(9000, saved), adopted(), cashier),
      ).rejects.toMatchObject(MISMATCH);
    });

    /**
     * r4 (MINOR 4) — Como contador, quiero que cobrar en el POS un borrador
     * con el envío ya fijado no le quite el impuesto de envío que llevaba.
     */
    it('r4 — exención con un costo que ya no cuadra con el recálculo: conserva el impuesto de la orden', async () => {
      const client = tx(9000, {
        ...saved,
        shipping_tax_rate_id: 3, shipping_tax_name: 'IVA 19%', shipping_tax_type: 'iva',
        shipping_tax_rate: '0.1900', shipping_tax_amount: '1436.97',
        shipping_tax_is_inclusive: true,
      }, 9000);
      await service.createOrUpdateOrderFromPos(client, adopted(), cashier);
      const call = client.orders.update.mock.calls.find(
        ([arg]: any[]) => arg?.data && 'shipping_cost' in arg.data,
      );
      expect(call?.[0].data).toMatchObject({
        shipping_cost: 9000,
        shipping_tax_rate_id: 3, shipping_tax_name: 'IVA 19%', shipping_tax_type: 'iva',
        shipping_tax_rate: 0.19, shipping_tax_amount: 1436.97,
        shipping_tax_is_inclusive: true,
      });
      expect(service.shippingTaxService.snapshotForRate).not.toHaveBeenCalled();
    });

    it('r4 — admin cobrando el envío guardado con constancia: también conserva el impuesto', async () => {
      const client = tx(9000, {
        ...saved,
        shipping_tax_rate_id: 3, shipping_tax_name: 'IVA 19%', shipping_tax_type: 'iva',
        shipping_tax_rate: 0.19, shipping_tax_amount: 1436.97,
        shipping_tax_is_inclusive: true,
      }, 9000);
      await service.createOrUpdateOrderFromPos(client, adopted(), admin);
      const call = client.orders.update.mock.calls.find(
        ([arg]: any[]) => arg?.data && 'shipping_cost' in arg.data,
      );
      expect(call?.[0].data).toMatchObject({
        shipping_cost: 9000, shipping_tax_amount: 1436.97,
      });
    });

    it('cambió la tarifa: aplica la regla normal y rechaza', async () => {
      await expect(
        service.createOrUpdateOrderFromPos(
          tx(9000, saved), adopted({ shipping_rate_id: 10 }), cashier,
        ),
      ).rejects.toMatchObject(MISMATCH);
    });

    it('cambió la dirección: aplica la regla normal y rechaza', async () => {
      await expect(
        service.createOrUpdateOrderFromPos(
          tx(9000, saved), adopted({ shipping_address_id: 71 }), cashier,
        ),
      ).rejects.toMatchObject(MISMATCH);
    });

    it('cambió el cliente: aplica la regla normal y rechaza', async () => {
      await expect(
        service.createOrUpdateOrderFromPos(
          tx(9000, saved), adopted({ customer_id: 21 }), cashier,
        ),
      ).rejects.toMatchObject(MISMATCH);
    });
  });
});

/**
 * r3 — Como cajero en el POS, quiero saber si el servidor cobró un envío
 * distinto al que mandé (ajuste dentro del margen de $49), para cuadrar el
 * total y el vuelto.
 */
describe('PaymentsService — shipping_cost_adjusted en la respuesta del cobro', () => {
  const service: any = Object.create(PaymentsService.prototype);

  it('envío cobrado distinto del enviado: devuelve { sent, charged }', () => {
    expect(
      service.posShippingCostAdjustment({ shipping_cost: 8549 }, { shipping_cost: '8500.00' }),
    ).toEqual({ sent: 8549, charged: 8500 });
  });

  it('envío igual al enviado: null', () => {
    expect(
      service.posShippingCostAdjustment({ shipping_cost: 8500 }, { shipping_cost: 8500 }),
    ).toBeNull();
  });

  it('cobro de mesa: null', () => {
    expect(
      service.posShippingCostAdjustment(
        { shipping_cost: 100, table_session_id: 4 }, { shipping_cost: 0 },
      ),
    ).toBeNull();
  });
});

/**
 * r4 (MINOR 6) — Como dueño, quiero que el cobro POS, el editor y la API de
 * órdenes decidan igual quién puede poner a mano el precio del envío.
 */
describe('hasShippingPriceOverridePermission — regla única del permiso', () => {
  const NAME = 'store:pos:shipping_price_override';

  it('fila activa (req.user del POS): sí', () => {
    expect(
      hasShippingPriceOverridePermission({ permissions: [{ name: NAME, status: 'active' }] }),
    ).toBe(true);
  });

  it('fila inactiva o sin estado: no', () => {
    expect(
      hasShippingPriceOverridePermission({ permissions: [{ name: NAME, status: 'inactive' }] }),
    ).toBe(false);
    expect(hasShippingPriceOverridePermission({ permissions: [{ name: NAME }] })).toBe(false);
  });

  it('nombre ya filtrado (contexto de la petición): sí', () => {
    expect(hasShippingPriceOverridePermission({ permissions: [NAME] })).toBe(true);
  });

  it('super admin por bandera o por rol: sí', () => {
    expect(hasShippingPriceOverridePermission({ is_super_admin: true })).toBe(true);
    expect(hasShippingPriceOverridePermission({ roles: ['SUPER_ADMIN'] })).toBe(true);
  });

  it('sin usuario o sin el permiso: no', () => {
    expect(hasShippingPriceOverridePermission(undefined)).toBe(false);
    expect(
      hasShippingPriceOverridePermission({ roles: ['cashier'], permissions: ['store:pos:access'] }),
    ).toBe(false);
  });

  it('el cobro POS usa la misma regla (bandera de super admin incluida)', () => {
    const service: any = Object.create(PaymentsService.prototype);
    expect(() => service.requireShippingPriceOverride({ is_super_admin: true })).not.toThrow();
    expect(() =>
      service.requireShippingPriceOverride({ permissions: [{ name: NAME }] }),
    ).toThrow('No tienes permiso para cambiar el precio del envío.');
  });
});
