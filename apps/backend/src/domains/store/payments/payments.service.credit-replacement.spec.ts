import { RequestContextService } from '@common/context/request-context.service';
import { ErrorCodes, VendixHttpException } from 'src/common/errors';
import { PaymentsService } from './payments.service';

/**
 * QUI-1341 — como cajero, quiero hacer una venta nueva para el cliente cuya venta
 * a crédito se quedó sin productos, para que la anterior se cancele sola cuando
 * la nueva quede confirmada, y nunca antes.
 */
describe('PaymentsService — venta que reemplaza una venta a crédito (QUI-1341)', () => {
  const cashier = {
    id: 1,
    organization_id: 55,
    roles: ['cashier'],
    permissions: [{ name: 'store:orders:order_flow:create', status: 'active' }],
  };
  const previous = { id: 10, order_number: 'ORD-10', customer_id: 7 };
  const next = {
    id: 20,
    order_number: 'ORD-20',
    store_id: 1,
    state: 'created',
    delivery_type: 'direct_delivery',
    customer_id: 7,
    grand_total: 100,
    subtotal_amount: 100,
    discount_amount: 0,
    tax_amount: 0,
    tip_amount: 0,
    order_items: [],
    stores: { id: 1, organization_id: 55, industries: [] },
  };
  const seller = {
    store_id: 1,
    users_orders_seller: { id: 33, first_name: 'Ana', last_name: 'Ruiz' },
    users_orders_created_by: null,
  };
  const inert = (): any =>
    new Proxy(
      {},
      {
        get: () =>
          new Proxy(
            {},
            { get: (_t, method) => jest.fn().mockResolvedValue(method === 'findMany' ? [] : null) },
          ),
      },
    );

  const build = (opts: { route?: any; pos?: Record<string, unknown>; replacement?: any; table?: any; sellerActive?: boolean } = {}) => {
    const steps: string[] = [];
    const replacement = opts.replacement ?? {
      lockInTx: jest.fn(async () => (steps.push('lock'), previous)),
      linkInTx: jest.fn(async () => void steps.push('link')),
      cancelReplaced: jest.fn(async () => {
        steps.push('cancel');
        return { id: 10, order_number: 'ORD-10', cancelled: true, warnings: [] };
      }),
    };
    const create = jest.fn(async (..._args: any[]) => {
      steps.push('create');
      return {
        order: next,
        hasSerialized: false,
        promotionsSnapshot: [],
        appliedPromotions: [],
        couponInfo: { coupon_id: null, coupon_code: null, discount_amount: 0 },
        kitchenFire: null,
        closedSessionId: null,
        tableSessionOrderId: null,
      };
    });
    const service: any = Object.assign(Object.create(PaymentsService.prototype), {
      logger: { log: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
      prisma: {
        orders: { findFirst: jest.fn().mockResolvedValue(seller) },
        store_users: {
          // 33 es la vendedora; cualquier otra lectura es la pertenencia del cliente.
          findFirst: jest.fn(async ({ where }: any) => {
            if (where.user_id !== 33) return { user_id: 7 };
            return opts.sellerActive === false
              ? null
              : { user: { id: 33, first_name: 'Ana', last_name: 'Ruiz' } };
          }),
        },
        table_sessions: { findFirst: jest.fn().mockResolvedValue(opts.table ?? null) },
        $transaction: jest.fn(async (cb: any) => {
          const result = await cb(inert());
          steps.push('commit');
          return result;
        }),
      },
      settingsService: {
        getSettings: jest.fn().mockResolvedValue({ pos: opts.pos ?? {} }),
        getStoreCurrency: jest.fn().mockResolvedValue('COP'),
      },
      sessionsService: { assertSessionForSales: jest.fn() },
      stockValidatorService: {
        resolveInventoryPolicy: jest.fn().mockResolvedValue({ allowOversell: false }),
        assertLinesAvailable: jest.fn().mockResolvedValue([]),
      },
      eventEmitter: { emit: jest.fn(), emitAsync: jest.fn().mockResolvedValue([]) },
      orderHistory: { record: jest.fn() },
      withholdingFlow: { persistWithholdingLines: jest.fn() },
      auditService: { logCustom: jest.fn() },
      creditSaleReplacement: replacement,
      validateUserAccess: jest.fn(),
      findPosWalletAttemptReplay: jest.fn().mockResolvedValue(null),
      createOrUpdateOrderFromPos: create,
      enforcePosDiscountApproval: jest.fn().mockResolvedValue({ status: 'free' }),
      resolvePosSufferedWithholding: jest
        .fn()
        .mockResolvedValue({ lines: [], uvt_value_used: 0, counterparty_type: null }),
      resolvePosPaymentRoute: jest
        .fn()
        .mockResolvedValue(opts.route ?? { isDigitalPayment: false, isOnDelivery: false }),
      processPosPaymentTransaction: jest.fn().mockResolvedValue({ id: 99, state: 'succeeded', amount: 100 }),
      updateOrderPaymentStatus: jest.fn(),
      updateInventoryFromOrder: jest.fn().mockResolvedValue({ totalCost: 0 }),
      createOrderInstallments: jest.fn().mockResolvedValue(null),
    });
    return { service, steps, replacement, create };
  };

  const dto = (over: Record<string, unknown> = {}): any => ({
    store_id: 1,
    items: [],
    customer_id: 7,
    requires_payment: false,
    credit_type: 'free',
    is_draft: false,
    delivery_type: 'direct_delivery',
    replaces_order_id: 10,
    ...over,
  });

  beforeEach(() => {
    jest
      .spyOn(RequestContextService, 'getContext')
      .mockReturnValue({ store_id: 1, organization_id: 55, user_id: 1 } as any);
  });
  afterEach(() => jest.restoreAllMocks());

  it('bloquea la anterior, crea y enlaza la nueva, y solo con ella guardada cancela la anterior', async () => {
    const { service, steps, replacement } = build();
    const result = await service.processPosPayment(dto(), cashier);
    expect(steps).toEqual(['lock', 'create', 'link', 'commit', 'cancel']);
    expect(replacement.lockInTx).toHaveBeenCalledWith(expect.anything(), {
      orderId: 10, storeId: 1, customerId: 7,
    });
    expect(result.replaced_order).toEqual({
      id: 10, order_number: 'ORD-10', cancelled: true, warnings: [],
    });
  });

  it('la nueva conserva al vendedor de la anterior sin volver a pedir el código', async () => {
    const { service, create } = build({ pos: { seller_code_enabled: true, seller_code_required: true } });
    await service.processPosPayment(dto(), cashier);
    expect(create.mock.calls[0][1].resolved_seller_user_id).toBe(33);
  });

  it('con el código apagado la venta es de quien la registra, como cualquier otra', async () => {
    const { service, create } = build();
    await service.processPosPayment(dto(), cashier);
    expect(create.mock.calls[0][1].resolved_seller_user_id).toBeNull();
  });

  it('un vendedor que ya no está activo no se hereda: se pide el código si es obligatorio', async () => {
    const optional = build({ pos: { seller_code_enabled: true }, sellerActive: false });
    await optional.service.processPosPayment(dto(), cashier);
    expect(optional.create.mock.calls[0][1].resolved_seller_user_id).toBeNull();

    const required = build({
      pos: { seller_code_enabled: true, seller_code_required: true }, sellerActive: false,
    });
    await expect(required.service.processPosPayment(dto(), cashier)).rejects.toMatchObject({
      errorCode: 'SELLER_CODE_REQUIRED_001',
    });
    expect(required.steps).toEqual([]);
  });

  it('en una mesa con cuenta abierta se conserva el vendedor de la mesa', async () => {
    const waiter = { ...seller, users_orders_seller: { id: 44, first_name: 'Leo', last_name: 'Gil' } };
    const { service, create } = build({
      pos: { seller_code_enabled: true, seller_code_required: true }, table: { order: waiter },
    });
    await service.processPosPayment(dto({ table_session_id: 5 }), cashier);
    // Nulo = no se escribe: la mesa ya tiene el suyo.
    expect(create.mock.calls[0][1].resolved_seller_user_id).toBeNull();
  });

  it('si la anterior ya no se puede reemplazar, no crea ni cancela nada', async () => {
    const lockInTx = jest.fn().mockRejectedValue(
      new VendixHttpException(ErrorCodes.ORD_INVOICED_LOCKED_001),
    );
    const cancelReplaced = jest.fn();
    const { service, create } = build({ replacement: { lockInTx, linkInTx: jest.fn(), cancelReplaced } });
    await expect(service.processPosPayment(dto(), cashier)).rejects.toMatchObject({
      errorCode: 'ORD_INVOICED_LOCKED_001',
    });
    expect(create).not.toHaveBeenCalled();
    expect(cancelReplaced).not.toHaveBeenCalled();
  });

  it('un cobro en línea por confirmar no reemplaza: la venta se revierte', async () => {
    const { service, steps } = build({ route: { isDigitalPayment: true, isOnDelivery: false } });
    await expect(
      service.processPosPayment(dto({ requires_payment: true, store_payment_method_id: 5 }), cashier),
    ).rejects.toMatchObject({ errorCode: 'ORD_REPLACE_SALE_001' });
    expect(steps).not.toContain('commit');
    expect(steps).not.toContain('cancel');
  });

  it('un borrador no reemplaza, y sin permiso de cancelar tampoco', async () => {
    const { service, steps } = build();
    await expect(service.processPosPayment(dto({ is_draft: true }), cashier)).rejects.toMatchObject({
      errorCode: 'ORD_REPLACE_SALE_001',
    });
    await expect(
      service.processPosPayment(dto(), { ...cashier, permissions: [] }),
    ).rejects.toMatchObject({ errorCode: 'AUTH_PERM_001' });
    expect(steps).toEqual([]);
  });

  it('una venta corriente no toca ninguna otra orden', async () => {
    const { service, steps, create } = build();
    const result = await service.processPosPayment(dto({ replaces_order_id: undefined }), cashier);
    expect(steps).toEqual(['create', 'commit']);
    expect(create.mock.calls[0][1].resolved_seller_user_id).toBeNull();
    expect(result).not.toHaveProperty('replaced_order');
  });
});
