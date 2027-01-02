import { Workbook } from 'exceljs';
import { COMPLETED_REFUNDS_NET_SELECT } from './shared/refund-cancelled-lines.util';
import { pendingBalanceOrderWhere } from './shared/pending-balance.util';
import { Test, TestingModule } from '@nestjs/testing';
import { OrdersService } from './orders.service';
import { StorePrismaService } from '../../../prisma/services/store-prisma.service';
import { kitchenPendingItemsWhere } from '../scheduled-orders/scheduled-orders.service';
import { RequestContextService } from '@common/context/request-context.service';
import { S3Service } from '@common/services/s3.service';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { SettingsService } from '../settings/settings.service';
import { ScheduleValidationService } from '../settings/schedule-validation.service';
import { StockLevelManager } from '../inventory/shared/services/stock-level-manager.service';
import { StockValidatorService } from '../inventory/shared/services/stock-validator.service';
import { SellableStockAllocator } from '../inventory/shared/services/sellable-stock-allocator.service';
import { ShippingCalculatorService } from '../shipping/shipping-calculator.service';
import { OrderFlowService } from './order-flow/order-flow.service';
import { OrderSseService } from './services/order-sse.service';
import { PromotionEngineService } from '../promotions/promotion-engine/promotion-engine.service';
import { CouponsService } from '../coupons/coupons.service';
import { AuditService } from '@common/audit/audit.service';
import { VendixHttpException, ErrorCodes } from 'src/common/errors';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { Prisma, order_channel_enum, order_delivery_type_enum, order_state_enum } from '@prisma/client';
import { CreateOrderDto } from './dto/create-order.dto';
import { UpdateOrderDto } from './dto/update-order.dto';
import { OrderQueryDto } from './dto/order-query.dto';
import { markPlanLine } from './utils/plan-line-price.util';

// The durable outbox write has its own spec (workflow-trigger.fanout.spec.ts).
jest.mock('../workflows/engine/workflow-trigger.outbox', () => ({
  recordTriggerEvent: jest.fn().mockResolvedValue(false),
}));

/**
 * Fila de `products.findMany` con la forma que lee
 * `resolveLineTaxesForOrder`: una asignación de catálogo con UNA tasa.
 * P0-1/P0-4: el editor y `PUT /:id/items` resuelven el impuesto por esta vía
 * (antes el editor leía `product_tax_assignments.findMany`).
 */
const productTaxRow = (
  productId: number,
  rate: { id: number; name: string; rate: number; is_inclusive: boolean },
  taxType = 'iva',
  extra: Record<string, unknown> = {},
) => ({
  id: productId,
  ...extra,
  product_tax_assignments: [
    {
      is_inclusive: rate.is_inclusive,
      tax_categories: {
        tax_type: taxType,
        tax_rates: [{ ...rate, is_compound: false, priority: 1 }],
      },
    },
  ],
});

describe('OrdersService', () => {
  /**
   * PR #1003 — FK `order_item_options -> order_items` con RESTRICT: reemplazar
   * las líneas de un borrador con adiciones borra primero sus adiciones (acotado
   * a la orden, misma tx); si no, el `deleteMany` de líneas da P2003 -> 409.
   */
  const expectOptionsDeletedBeforeLines = (orderId: number) => {
    expect(mockPrismaService.order_item_options.deleteMany).toHaveBeenCalledWith({
      where: { order_item: { order_id: orderId, cancelled_at: null } },
    });
    expect(
      mockPrismaService.order_item_options.deleteMany.mock.invocationCallOrder[0],
    ).toBeLessThan(
      mockPrismaService.order_items.deleteMany.mock.invocationCallOrder[0],
    );
  };
  let service: OrdersService;

  const mockPrismaService = {
    orders: {
      groupBy: jest.fn(),
      create: jest.fn(),
      findMany: jest.fn(),
      findFirst: jest.fn(),
      findUnique: jest.fn(),
      update: jest.fn(),
      updateMany: jest.fn(),
      delete: jest.fn(),
      count: jest.fn(),
      aggregate: jest.fn(),
      deleteMany: jest.fn(),
    },
    store_payment_methods: { findMany: jest.fn() },
    order_items: {
      create: jest.fn(),
      createMany: jest.fn(),
      deleteMany: jest.fn(),
      findMany: jest.fn(),
      // QUI-650 — pre-check de líneas bloqueadas antes del deleteMany.
      findFirst: jest.fn(),
    },
    // C.8 — F-035/F-047: `assertNoPersistedTaxBreakdown` consulta esto ANTES
    // del `deleteMany` de `order_items` en `updateOrderItems` /
    // `updateOrderFromEditor`. Default `null` en el beforeEach (ninguna
    // orden de prueba tiene desglose fiscal salvo que un spec lo sobrescriba).
    // P0-4: el editor y `updateOrderItems` borran el desglose previo
    // (`deleteMany`) en la misma tx antes de recrearlo anidado por línea.
    order_item_taxes: { findFirst: jest.fn(), deleteMany: jest.fn() },
    // PR #1003: la FK `order_item_options -> order_items` es RESTRICT; las
    // adiciones se borran explícitamente antes de reemplazar las líneas.
    order_item_options: { deleteMany: jest.fn() },
    order_promotions: {
      createMany: jest.fn(),
      deleteMany: jest.fn(),
      // Auditoría de promociones: el editor lee las promociones previas de la
      // orden para ajustar `usage_count` solo por las que entran o salen.
      findMany: jest.fn().mockResolvedValue([]),
    },
    promotions: { updateMany: jest.fn().mockResolvedValue({ count: 0 }) },
    // Categorías reales de cada producto para cotizar promos por categoría.
    product_categories: { findMany: jest.fn().mockResolvedValue([]) },
    coupons: {
      update: jest.fn(),
      // El cupón anterior no es de un premio de fidelidad.
      findFirst: jest.fn().mockResolvedValue(null),
      // Round 3.5 · ERR-10 spec. `updateMany` is the ONLY idempotent
      // primitive the editor uses to cross `current_uses`. Mock it
      // explicitly so tests can simulate the race-loss branch (count=0).
      updateMany: jest.fn(),
    },
    loyalty_rewards: { findMany: jest.fn().mockResolvedValue([]) },
    coupon_uses: {
      // Round 3.5 · F.18 coupon_uses.findFirst guard spec.
      // Mocked so the order-flow.service.ts commit guard test can
      // assert the idempotency check is in place.
      findFirst: jest.fn(),
    },
    products: {
      findMany: jest.fn(),
      findFirst: jest.fn(),
      findUnique: jest.fn(),
    },
    product_variants: { findMany: jest.fn(), findUnique: jest.fn() },
    // C.8 — el editor ahora resuelve la tarifa de catálogo server-side
    // (ADR-05) en vez de confiar en `tax_amount_item` del DTO. Mock
    // explícito con default `[]` en el beforeEach para que las specs de
    // gates que no ejercitan impuestos no truenen por relación no mockeada.
    product_tax_assignments: { findMany: jest.fn() },
    store_users: { findFirst: jest.fn() },
    store_settings: { findFirst: jest.fn() },
    shipping_methods: { findFirst: jest.fn() },
    shipping_rates: { findFirst: jest.fn() },
    addresses: { findFirst: jest.fn() },
    users: {
      findUnique: jest.fn(),
      findFirst: jest.fn(),
      findMany: jest.fn().mockResolvedValue([]),
    },
    // QUI-1284 — findOne: abonos de Cartera sin `payment_id`.
    ar_payments: { findMany: jest.fn().mockResolvedValue([]) },
    stores: { findFirst: jest.fn(), findUnique: jest.fn() },
    payments: { findFirst: jest.fn(), findMany: jest.fn().mockResolvedValue([]) },
    refunds: { findMany: jest.fn().mockResolvedValue([]) },
    // QUI-1440 — anticipos ya reconocidos (`applied`): por defecto ninguno.
    service_deposits: { findMany: jest.fn().mockResolvedValue([]) },
    // QUI-1311 — `findAll`: datos de cancelación de las órdenes vaciadas.
    dispatch_notes: { findMany: jest.fn().mockResolvedValue([]) },
    lodging_folios: { findMany: jest.fn().mockResolvedValue([]) },
    // Release-854 follow-up — `findOne` expone `active_sales_invoice` vía
    // `loadOrderInvoiceFacts` (una lectura); la guarda de `update` usa `findFirst`.
    // Default vacío en el beforeEach: ninguna orden de prueba tiene factura
    // de venta vigente salvo que un spec lo sobrescriba.
    invoices: { findFirst: jest.fn(), findMany: jest.fn() },
    order_financial_accounts: { findMany: jest.fn() },
    table_sessions: {
      // ADR-07: los dos escritores de ítems consultan la sesión ABIERTA
      // vigente, y solo sin ella preguntan por historial de mesa.
      findFirst: jest.fn(),
    },
    // QUI-1307 — `findOne` pregunta si el borrador de $0 es la cuenta de
    // una sesión de servicio en curso antes de ofrecer «Finalizar Orden».
    service_sessions: { findFirst: jest.fn() },
    // `updateOrderItems` lee las reservas de estación de la orden dentro de
    // la tx; sin servicios con estación devuelve `[]`.
    bookings: { findMany: jest.fn().mockResolvedValue([]) },
    audit_logs: {
      findMany: jest.fn(),
      // Round 3.5 · idempotency spec. The editor's idempotency
      // short-circuit looks up a recent `audit_logs` row by
      // `metadata->>'idempotency_key'`; mock the call here.
      findFirst: jest.fn(),
    },
    withoutScope: jest.fn(),
    $transaction: jest.fn((callback) => callback(mockPrismaService)),
  };

  /**
   * H1 (Round 3, lote 3) · QUI-832 — antes `withoutScope()` devolvía
   * literalmente `mockPrismaService` (`mockReturnValue(mockPrismaService)`),
   * así que la ruta SIN scope de tenant y la ruta CON scope eran el MISMO
   * objeto dentro del test: ninguna aserción podía distinguir por cuál ruta
   * pasó una consulta, y una fuga entre tiendas habría pasado en verde por
   * construcción.
   *
   * Censo original: `OrdersService` no llamaba a `withoutScope()` en ningún
   * método cubierto por este spec. QUI-INC lo cambió: `create` →
   * `resolveDeclaredTaxCategories` lee `stores` y `tax_categories` por acá,
   * porque `tax_categories` está en `store_scoped_models` y el cliente con
   * scope forzaría `store_id = contexto`, dejando fuera las categorías de
   * nivel ORGANIZACIÓN (`store_id IS NULL`) que la tienda sí puede usar. Por
   * eso el predicado OR va escrito a mano en el servicio y se verifica abajo.
   * El test de seam sigue demostrando que el atajo peligroso (devolver el
   * MISMO objeto con scope) vuelve a fallar si alguien lo reintroduce.
   */
  const mockUnscopedPrismaService = {
    orders: { findFirst: jest.fn(), findMany: jest.fn(), findUnique: jest.fn() },
    stores: { findFirst: jest.fn(), findUnique: jest.fn() },
    products: { findFirst: jest.fn(), findMany: jest.fn() },
    // QUI-INC — segunda fuente de catálogo del desglose fiscal: la categoría
    // que la línea declara (`tax_category_id`). Default `[]` en el beforeEach:
    // ninguna spec preexistente declara categoría, así que `create` sigue sin
    // consultar nada (el servicio corta antes con la lista vacía).
    tax_categories: { findMany: jest.fn() },
    // H13 — rate ids already persisted on the order (edit paths).
    order_item_taxes: { findMany: jest.fn() },
    // S23 — `findOne` counts the dishes "Enviar a cocina" can still send
    // (`kitchenPendingItemsWhere`) for a scheduled order.
    order_items: { count: jest.fn() },
  };

  const mockS3Service = {
    signUrl: jest.fn(async (url: string) => url),
    getPresignedUrl: jest.fn(async (key: string) => `signed:${key}`),
  };

  const mockEventEmitter = { emit: jest.fn() };
  const mockSettingsService = {
    getStoreCurrency: jest.fn(async () => 'COP'),
  };
  const mockScheduleValidation = { validateOrThrow: jest.fn() };
  const mockStockValidator = {
    assertLinesAvailable: jest.fn().mockResolvedValue([]),
    resolveEffectiveTracking: jest.fn((product, variant) =>
      variant?.track_inventory_override ?? product?.track_inventory ?? false),
    // docs/plans/no-overselling-stock-guard-plan.md step 9 — strict default
    // (allowOversell=false) preserves every pre-existing assertion byte-for-
    // byte; tests that want the oversell path override this per-test.
    resolveInventoryPolicy: jest.fn().mockResolvedValue({
      allowOversell: false,
      allowIngredientOveruse: true,
    }),
  };
  const mockStockLevelManager = {
    reserveStock: jest.fn(),
    releaseReservation: jest.fn(),
    releaseReservationsByReference: jest.fn(),
    getDefaultLocationForProduct: jest.fn(async () => 1),
  };
  const mockSellableStockAllocator = {
    allocateForLine: jest.fn(async (_storeId, _productId, _variantId, quantity) => ({
      slices: [{ location_id: 1, quantity }],
      allocated: quantity,
      available: quantity,
      shortfall: 0,
    })),
  };
  const mockShippingCalculator = {
    calculateRates: jest.fn(),
    quotePickupRates: jest.fn(),
    // Paso 2 (unificación de envío) — el editor delega en este método para
    // la tarifa explícita cuando hay dirección resoluble; ningún test
    // existente lo dispara (`addresses.findFirst` no está mockeado salvo
    // donde se agrega explícitamente), así que un `jest.fn()` sin
    // implementación por defecto es inofensivo para el resto del archivo.
    quoteRateGross: jest.fn(),
  };
  const mockOrderFlowService = {
    cancelOrder: jest.fn(),
    forceOrderState: jest.fn(),
    assertNoCreditAbono: jest.fn().mockResolvedValue(undefined),
  };
  /** QUI-1259 — la regla real del crédito con abono, leyendo el Prisma del test. */
  const useRealCreditAbonoRule = () =>
    mockOrderFlowService.assertNoCreditAbono.mockImplementation((...args: any[]) =>
      (OrderFlowService.prototype.assertNoCreditAbono as any).apply(null, args),
    );
  const CREDIT_ABONO_CASES: Array<[string, Record<string, unknown>]> = [
    ['abono en caja', { total_paid: 20, payments: [{ state: 'succeeded' }] }],
    ['abono de Cuentas por Cobrar (sin fila de pago)', { total_paid: 20, payments: [] }],
  ];
  const mockPromotionEngine = {
    // Casilla única de código: por defecto ningún código es de promoción.
    resolveDiscountCode: jest.fn().mockResolvedValue({ kind: 'none' }),
    quoteWithPromotionCode: jest.fn(),
    quoteDiscounts: jest.fn(async () => ({
      subtotal: 100,
      total_discount: 0,
      promotional_subtotal: 100,
      applied_promotions: [],
      items: [],
      order_promotions_snapshot: [],
      tier_progress: [],
    })),
  };
  const mockCouponsService = {
    validate: jest.fn(async () => ({
      valid: true,
      coupon_id: 1,
      code: 'TEST',
      discount_amount: 0,
    })),
  };
  const mockAuditService = {
    logCustom: jest.fn(),
    logCreate: jest.fn(),
    logUpdate: jest.fn(),
    logDelete: jest.fn(),
    log: jest.fn(),
  };

  const mockRequestContextService = {
    getContext: jest.fn(),
  };

  // FIX admin-orders-filters — `OrdersService` constructor gained
  // `OrderSseService` (index 12) in a recent commit. The spec was not
  // updated, so Nest refused to build the TestingModule and every test
  // failed at module init. Mock mínimo sólo para que DI resuelva;
  // `findAll` no usa SSE.
  // CP-orders-sales-sse-realtime — el hub real expone `pushOrderEvent`
  // (no `pushEvent`); sin esta clave los tests que emiten
  // order.created/status_changed mueren con TypeError is not a function.
  const mockOrderSseService = {
    emit: jest.fn(),
    pushEvent: jest.fn(),
    pushOrderEvent: jest.fn(),
    subscribe: jest.fn(),
  };

  beforeEach(async () => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2024-12-01T12:00:00Z'));

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        OrdersService,
        { provide: StorePrismaService, useValue: mockPrismaService },
        { provide: RequestContextService, useValue: mockRequestContextService },
        { provide: S3Service, useValue: mockS3Service },
        { provide: EventEmitter2, useValue: mockEventEmitter },
        { provide: SettingsService, useValue: mockSettingsService },
        { provide: ScheduleValidationService, useValue: mockScheduleValidation },
        { provide: StockLevelManager, useValue: mockStockLevelManager },
        { provide: StockValidatorService, useValue: mockStockValidator },
        { provide: SellableStockAllocator, useValue: mockSellableStockAllocator },
        { provide: ShippingCalculatorService, useValue: mockShippingCalculator },
        { provide: OrderFlowService, useValue: mockOrderFlowService },
        { provide: PromotionEngineService, useValue: mockPromotionEngine },
        { provide: CouponsService, useValue: mockCouponsService },
        { provide: AuditService, useValue: mockAuditService },
        { provide: OrderSseService, useValue: mockOrderSseService },
      ],
    }).compile();

    service = module.get<OrdersService>(OrdersService);

    // H1 (Round 3, lote 3) · QUI-832 — objeto DISTINTO de `mockPrismaService`,
    // no el mismo mock. Ver comentario en la declaración de
    // `mockUnscopedPrismaService` más arriba.
    mockPrismaService.withoutScope.mockReturnValue(mockUnscopedPrismaService);
    // Default: sin tarifas de catálogo mockeadas explícitamente, el editor
    // resuelve la línea con cero tasas (impuesto 0), no truena. Las specs
    // que sí necesitan una tasa concreta sobrescriben esto en su propio
    // cuerpo con `.mockResolvedValue([...])`.
    mockPrismaService.product_tax_assignments.findMany.mockResolvedValue([]);
    // C.8 — F-035/F-047: default sin desglose fiscal persistido, así que el
    // guard nuevo no bloquea ninguna spec existente. El spec dedicado abajo
    // sobrescribe esto con una fila para probar el 409.
    mockPrismaService.order_item_taxes.findFirst.mockResolvedValue(null);
    mockPrismaService.invoices.findFirst.mockResolvedValue(null);
    mockPrismaService.payments.findFirst.mockReset().mockResolvedValue(null);
    mockPrismaService.invoices.findMany.mockResolvedValue([]);
    mockPrismaService.order_financial_accounts.findMany.mockResolvedValue([]);
    mockPrismaService.order_item_taxes.deleteMany.mockResolvedValue({
      count: 0,
    } as any);
    mockPrismaService.order_item_options.deleteMany.mockResolvedValue({
      count: 0,
    } as any);
    mockPrismaService.order_items.create.mockResolvedValue({} as any);
    // QUI-INC — defaults del carril sin scope que usa
    // `resolveDeclaredTaxCategories`. Sólo se tocan cuando una línea declara
    // `tax_category_id`; las specs que sí lo hacen los sobrescriben.
    mockUnscopedPrismaService.stores.findUnique.mockResolvedValue({
      organization_id: 1,
    } as any);
    mockUnscopedPrismaService.tax_categories.findMany.mockResolvedValue(
      [] as any,
    );
    mockRequestContextService.getContext.mockReturnValue({
      store_id: 1,
      organization_id: 1,
      is_super_admin: false,
      user_id: 99,
      request_id: 'req-test-001',
    });

    jest.clearAllMocks();
    mockStockValidator.assertLinesAvailable.mockReset().mockResolvedValue([]);
    mockStockValidator.resolveInventoryPolicy
      .mockReset()
      .mockResolvedValue({ allowOversell: false, allowIngredientOveruse: true });
    mockPrismaService.table_sessions.findFirst.mockReset().mockResolvedValue(null);
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  describe('getStats', () => {
    it('returns separate counts for cancelled and refunded orders', async () => {
      const state = (name: string, orders: number, total: string) => ({
        state: name,
        _count: { _all: orders },
        _sum: { grand_total: new Prisma.Decimal(total) },
      });
      mockPrismaService.orders.groupBy.mockResolvedValueOnce([
        state('created', 1, '50'),
        state('processing', 2, '70'),
        state('delivered', 1, '100.10'),
        state('finished', 4, '799.90'),
        state('cancelled', 2, '33'),
        state('refunded', 4, '44'),
      ]);
      mockPrismaService.orders.count.mockResolvedValueOnce(6).mockResolvedValueOnce(8);

      const stats = await service.getStats();
      expect({ ...stats, total_revenue: Number(stats.total_revenue) }).toEqual({
        total_orders: 14,
        total_revenue: 900,
        pending_orders: 3,
        completed_orders: 5,
        cancelled_orders: 2,
        refunded_orders: 4,
        average_order_value: 900 / 14,
        orders_growth_rate: -25,
      });
    });

    it('sin ventas responde ceros, como antes (QUI-1439)', async () => {
      mockPrismaService.orders.groupBy.mockResolvedValueOnce([]);
      mockPrismaService.orders.count.mockResolvedValueOnce(0).mockResolvedValueOnce(0);
      await expect(service.getStats()).resolves.toMatchObject({
        total_orders: 0,
        total_revenue: 0,
        average_order_value: 0,
      });
    });

    describe('variación contra el mes anterior (V7)', () => {
      const growth = async (now: string, current: number, previous: number) => {
        jest.setSystemTime(new Date(now));
        mockPrismaService.store_settings.findFirst.mockResolvedValueOnce({
          settings: {},
          stores: { timezone: 'America/Bogota' },
        });
        const context = jest
          .spyOn(RequestContextService, 'getContext')
          .mockReturnValue({ store_id: 1 } as any);
        mockPrismaService.orders.groupBy.mockResolvedValueOnce([]);
        for (const value of [current, previous]) {
          mockPrismaService.orders.count.mockResolvedValueOnce(value);
        }
        const { orders_growth_rate } = await service.getStats();
        context.mockRestore();
        const ranges = mockPrismaService.orders.count.mock.calls
          .map(([args]: any) =>
            Object.fromEntries(
              Object.entries(args.where.created_at).map(([key, value]) => [
                key,
                (value as Date).toISOString(),
              ]),
            ),
          );
        return { orders_growth_rate, ranges };
      };

      it('compara lo corrido del mes con el mismo tramo del anterior, en la hora de la tienda', async () => {
        // 03:00Z del 1 de diciembre todavía es 30 de noviembre en Bogotá.
        const { orders_growth_rate, ranges } = await growth('2024-12-01T03:00:00Z', 12, 10);

        expect(orders_growth_rate).toBeCloseTo(20);
        expect(ranges).toEqual([
          { gte: '2024-11-01T05:00:00.000Z', lte: '2024-12-01T03:00:00.000Z' },
          { gte: '2024-10-01T05:00:00.000Z', lt: '2024-10-31T03:00:00.000Z' },
        ]);
      });

      it('en enero compara con diciembre del año anterior', async () => {
        const { ranges } = await growth('2025-01-10T17:00:00Z', 1, 1);

        expect(ranges[1]).toEqual({
          gte: '2024-12-01T05:00:00.000Z',
          lt: '2024-12-10T17:00:00.000Z',
        });
      });

      it('un mes anterior más corto no cuenta órdenes de este mes', async () => {
        const { ranges } = await growth('2025-03-30T17:00:00Z', 1, 1);

        expect(ranges[1]).toEqual({
          gte: '2025-02-01T05:00:00.000Z',
          lt: '2025-03-01T05:00:00.000Z',
        });
      });

      it('sin órdenes el mes anterior no inventa un porcentaje', async () => {
        const { orders_growth_rate } = await growth('2025-01-10T17:00:00Z', 9, 0);

        expect(orders_growth_rate).toBeNull();
      });
    });
  });

  describe('remove — conserva evidencia financiera (E.4)', () => {
    let contextSpy: jest.SpyInstance;

    beforeEach(() => {
      contextSpy = jest.spyOn(RequestContextService, 'getContext').mockReturnValue({
        store_id: 1,
      } as any);
    });

    afterEach(() => contextSpy.mockRestore());

    const emptyOrder = () => ({
      state: 'draft',
      total_paid: new Prisma.Decimal(0),
      active_financial_split_id: null,
      order_items: [],
      payments: [],
      invoices: [],
      refunds: [],
      order_installments: [],
      financial_splits: [],
      cash_register_movements: [],
      payment_links: [],
    });

    it.each(['draft', 'created'])('permite borrar orden %s sin evidencia financiera', async (state) => {
      mockPrismaService.orders.findFirst.mockResolvedValue({ ...emptyOrder(), state } as any);
      mockPrismaService.orders.delete.mockResolvedValue({ id: 1 } as any);

      await expect(service.remove(1)).resolves.toEqual({ id: 1 });
      expect(mockPrismaService.orders.findFirst).toHaveBeenCalledWith(expect.objectContaining({
        where: { id: 1, store_id: 1 },
      }));
      expect(mockPrismaService.orders.delete).toHaveBeenCalledWith({ where: { id: 1 } });
    });

    it.each([
      ['payment', { payments: [{ id: 4 }] }],
      ['cancelled payment', { payments: [{ id: 4, state: 'cancelled' }] }],
      ['paid total', { total_paid: new Prisma.Decimal(100) }],
      ['invoice', { invoices: [{ id: 5 }] }],
      ['refund', { refunds: [{ id: 6 }] }],
      ['installment', { order_installments: [{ id: 7 }] }],
      ['financial split', { financial_splits: [{ id: 8 }] }],
      ['cash movement', { cash_register_movements: [{ id: 9 }] }],
      ['payment link', { payment_links: [{ id: 10 }] }],
      ['active split', { active_financial_split_id: 11 }],
    ])('rechaza %s sin borrar la fila', async (_caseName, evidence) => {
      mockPrismaService.orders.findFirst.mockResolvedValue({
        ...emptyOrder(), ...evidence,
      } as any);

      await expect(service.remove(1)).rejects.toMatchObject({
        errorCode: 'ORD_VALIDATE_001',
        response: expect.objectContaining({
          details: { state: 'draft', reason: 'financial_evidence' },
        }),
      });
      expect(mockPrismaService.orders.delete).not.toHaveBeenCalled();
    });

    it('rejects a populated draft with a typed error before DELETE', async () => {
      mockPrismaService.orders.findFirst.mockResolvedValue({
        ...emptyOrder(), order_items: [{ id: 17 }],
      } as any);

      await expect(service.remove(1)).rejects.toMatchObject({
        errorCode: 'ORD_VALIDATE_001',
        response: expect.objectContaining({
          details: { state: 'draft', reason: 'order_items_present' },
        }),
      });
      expect(mockPrismaService.orders.delete).not.toHaveBeenCalled();
    });

    it('maps a racing dependent FK to a typed error instead of HTTP 500', async () => {
      mockPrismaService.orders.findFirst.mockResolvedValue(emptyOrder() as any);
      mockPrismaService.orders.delete.mockRejectedValue(
        new Prisma.PrismaClientKnownRequestError('dependent FK', {
          code: 'P2003', clientVersion: '7.4.1',
        }),
      );

      await expect(service.remove(1)).rejects.toMatchObject({
        errorCode: 'ORD_VALIDATE_001',
        response: expect.objectContaining({
          details: { state: 'draft', reason: 'dependent_records' },
        }),
      });
    });

    it('no revela ni borra orden fuera del scope', async () => {
      mockPrismaService.orders.findFirst.mockResolvedValue(null);
      await expect(service.remove(1)).rejects.toMatchObject({ errorCode: 'ORD_FIND_001' });
      expect(mockPrismaService.orders.findFirst).toHaveBeenCalledWith(expect.objectContaining({
        where: { id: 1, store_id: 1 },
      }));
      expect(mockPrismaService.orders.delete).not.toHaveBeenCalled();
    });
  });

  /**
   * FIX admin-orders-filters — regresión de los 3 bugs que rompían los
   * filtros del dropdown en `/admin/orders/sales`:
   *   A) `payment_status` se ignoraba silenciosamente (no estaba ni en el
   *      destructure ni en el `where`).
   *   B) `date_from` y `date_to` requerían ambos (cortocircuito `&&`).
   *   C) `status` y `dispatchable` ambos escribían `state` en el `where`
   *      y el último ganaba, descartando la selección de estado cuando
   *      "Despachable" estaba activo.
   *
   * Cada test mockea `findMany` + `count` para que `findAll` retorne sin
   * tocar la DB real, y luego inspecciona el `where` pasado al primer call.
   */
  describe('findAll — filtros (admin-orders-filters)', () => {
    beforeEach(() => {
      mockPrismaService.orders.findMany.mockResolvedValue([]);
      mockPrismaService.orders.count.mockResolvedValue(0);
    });

    // Helper: captura el `where` del primer call a `findMany`.
    const lastWhere = () =>
      mockPrismaService.orders.findMany.mock.calls[0][0].where;

    describe('date_from / date_to (dia civil de la tienda)', () => {
      let ctxSpy: jest.SpyInstance;
      beforeEach(() => {
        ctxSpy = jest
          .spyOn(RequestContextService, 'getContext')
          .mockReturnValue({ store_id: 1, organization_id: 1 } as any);
        mockPrismaService.store_settings.findFirst.mockResolvedValue({
          settings: {},
          stores: { timezone: 'America/Bogota' },
        });
      });
      afterEach(() => ctxSpy.mockRestore());

      it('«hoy a hoy» con fechas sin hora cubre el dia completo en la hora de la tienda', async () => {
        await service.findAll({ date_from: '2026-10-27', date_to: '2026-10-27' } as any);
        // Bogota UTC-5: 00:00 local = 05:00Z; 23:59:59.999 local = 04:59:59.999Z del dia siguiente,
        // asi una orden de las 8 p. m. local (01:00Z del 28) entra en el 27.
        expect(lastWhere().created_at).toEqual({
          gte: new Date('2026-10-27T05:00:00.000Z'),
          lte: new Date('2026-10-28T04:59:59.999Z'),
        });
      });

      it('un instante ISO con hora se aplica tal cual (listado principal)', async () => {
        await service.findAll({
          date_from: '2026-10-27T05:00:00.000Z',
          date_to: '2026-10-28T04:59:59.000Z',
        } as any);
        expect(lastWhere().created_at).toEqual({
          gte: new Date('2026-10-27T05:00:00.000Z'),
          lte: new Date('2026-10-28T04:59:59.000Z'),
        });
        expect(mockPrismaService.store_settings.findFirst).not.toHaveBeenCalled();
      });

      it('cada limite es independiente: solo «desde»', async () => {
        await service.findAll({ date_from: '2026-10-27' } as any);
        expect(lastWhere().created_at).toEqual({ gte: new Date('2026-10-27T05:00:00.000Z') });
      });
    });

    describe('exportReport (Excel de la lista)', () => {
      let ctxSpy: jest.SpyInstance;
      beforeEach(() => {
        // ExcelJS escribe el archivo con temporizadores reales.
        jest.useRealTimers();
        ctxSpy = jest
          .spyOn(RequestContextService, 'getContext')
          .mockReturnValue({ store_id: 1, organization_id: 1 } as any);
        mockPrismaService.store_settings.findFirst.mockResolvedValue({
          settings: {},
          stores: { timezone: 'America/Bogota' },
        });
      });
      afterEach(() => ctxSpy.mockRestore());

      const row = {
        id: 1,
        order_number: 'ORD-1',
        customer_id: null,
        customer_alias: null,
        channel: 'ecommerce',
        state: 'finished',
        // 5-dic 22:00 en Bogotá; en UTC ya es 6.
        created_at: new Date('2026-12-06T03:00:00.000Z'),
        grand_total: 1000,
        remaining_balance: 0,
        payment_form: '1',
        payments: [{ state: 'succeeded', amount: 1000, withheld_amount: 0 }],
        refunds: [{ amount: 400, refund_items: [] }],
        users: null,
        table_sessions: [],
        service_session: null,
      };

      it.each([
        [{ date_from: '2026-12-01T08:00', date_to: '2026-12-05T17:30' }],
        [{ date_from: '2026-12-01' }],
        [{ date_to: '2026-12-05' }],
        [{ search: 'ana', status: ['finished'], pending_balance: true, invoice_status: 'none' }],
      ])('usa los mismos filtros y orden que la lista: %j', async (filters) => {
        mockPrismaService.orders.count.mockResolvedValue(1);
        mockPrismaService.orders.findMany.mockResolvedValue([]);
        const query = { ...filters, page: 3, limit: 10, sort_by: 'grand_total', sort_order: 'asc' } as any;
        await service.findAll(query);
        await service.exportReport(query);
        const [list, file] = mockPrismaService.orders.findMany.mock.calls.map(([args]: any) => args);
        expect(file.where).toEqual(list.where);
        expect(file.orderBy[0]).toEqual(list.orderBy);
        expect(file.skip).toBeUndefined();
        expect(file.take).toBe(10_000);
      });

      it('escribe las etiquetas y montos de la pantalla, con la hora de la tienda', async () => {
        mockPrismaService.orders.count.mockResolvedValue(1);
        mockPrismaService.orders.findMany.mockResolvedValue([row]);
        const { buffer, filename } = await service.exportReport({} as any);
        expect(filename).toMatch(/^ordenes_.*\.xlsx$/);
        const book = new Workbook();
        await book.xlsx.load(buffer as any);
        const values = (n: number) => (book.worksheets[0].getRow(n).values as unknown[]).slice(1);
        expect(values(1)).toEqual([
          'Orden', 'Cliente', 'Canal', 'Estado', 'Neto actual', 'Saldo', 'Fecha',
        ]);
        expect(values(2).slice(0, 6)).toEqual([
          'ORD-1', 'Consumidor Final', 'Online', 'Reembolso parcial', 600, 0,
        ]);
        expect((values(2)[6] as Date).toISOString()).toBe('2026-12-05T22:00:00.000Z');
      });

      it('sin órdenes o con demasiadas avisa en vez de dar un archivo vacío o cortado', async () => {
        mockPrismaService.orders.count.mockResolvedValue(0);
        await expect(service.exportReport({} as any)).rejects.toMatchObject({
          errorCode: 'REPORT_EXPORT_EMPTY',
        });
        mockPrismaService.orders.count.mockResolvedValue(10_001);
        await expect(service.exportReport({} as any)).rejects.toMatchObject({
          errorCode: 'ORD_EXPORT_TOO_LARGE',
        });
        expect(mockPrismaService.orders.findMany).not.toHaveBeenCalled();
      });
    });

    it('A) aplica payment_status via payments.some.state', async () => {
      await service.findAll({
        payment_status: 'succeeded',
      } as any);

      expect(lastWhere()).toEqual(
        expect.objectContaining({
          payments: { some: { state: 'succeeded' } },
        }),
      );
    });

    describe('invoice_status y has_customer (facturación masiva)', () => {
      const SALE = ['sales_invoice', 'export_invoice', 'pos_equivalent_document'];
      const doc = (statuses: string[]) => ({
        invoices: {
          some: {
            invoice_type: { in: SALE },
            financial_account_id: null,
            status: { in: statuses },
          },
        },
      });

      it('invoice_status=none: sin documento de venta vigente', async () => {
        await service.findAll({ invoice_status: 'none' } as any);
        expect(lastWhere().AND).toEqual([
          { NOT: doc(['validated', 'sent', 'accepted', 'rejected']) },
        ]);
      });

      it('invoice_status=invoiced: con documento validated|sent|accepted', async () => {
        await service.findAll({ invoice_status: 'invoiced' } as any);
        expect(lastWhere().AND).toEqual([doc(['validated', 'sent', 'accepted'])]);
      });

      it('invoice_status=rejected: rechazado y sin otro documento vigente posterior', async () => {
        await service.findAll({ invoice_status: 'rejected' } as any);
        expect(lastWhere().AND).toEqual([
          doc(['rejected']),
          { NOT: doc(['validated', 'sent', 'accepted']) },
        ]);
      });

      it('varios valores se suman: basta con cumplir uno', async () => {
        await service.findAll({ invoice_status: ['none', 'rejected'] } as any);
        const live = ['validated', 'sent', 'accepted'];
        expect(lastWhere().AND).toEqual([
          {
            OR: [
              { AND: [{ NOT: doc([...live, 'rejected']) }] },
              { AND: [doc(['rejected']), { NOT: doc(live) }] },
            ],
          },
        ]);
      });

      it('una zona guardada con espacios sobrantes trae las órdenes de sus mesas', async () => {
        (mockPrismaService as any).tables = {
          findMany: jest.fn().mockResolvedValue([
            { id: 1, zone: 'Terraza ' },
            { id: 2, zone: 'Terraza' },
            { id: 3, zone: 'Salón' },
          ]),
        };
        try {
          await service.findAll({ table_zones: ['Terraza'] } as any);
          expect(lastWhere().AND).toEqual([
            { table_sessions: { some: { table_id: { in: [1, 2] } } } },
          ]);
        } finally {
          delete (mockPrismaService as any).tables;
        }
      });

      it('has_customer=true exige customer_id; false exige NULL', async () => {
        await service.findAll({ has_customer: true } as any);
        expect(lastWhere().customer_id).toEqual({ not: null });
        mockPrismaService.orders.findMany.mockClear();
        await service.findAll({ has_customer: false } as any);
        expect(lastWhere().customer_id).toBeNull();
      });

      it('sin los filtros nuevos el where no cambia (AND ausente)', async () => {
        await service.findAll({} as any);
        expect(lastWhere().AND).toBeUndefined();
        expect(lastWhere().customer_id).toBeUndefined();
      });

      it('se combinan con el AND de payment_method_id sin pisarlo y el conteo usa el mismo where', async () => {
        await service.findAll({ payment_method_id: 17, invoice_status: 'invoiced' } as any);
        expect(lastWhere().AND).toHaveLength(2);
        expect(lastWhere().AND[0].payments).toBeDefined();
        expect(lastWhere().AND[1]).toEqual(doc(['validated', 'sent', 'accepted']));
        expect(mockPrismaService.orders.count).toHaveBeenCalledWith({ where: lastWhere() });
      });

      it('customer_id explícito gana sobre has_customer', async () => {
        await service.findAll({ customer_id: 9, has_customer: false } as any);
        expect(lastWhere().customer_id).toBe(9);
      });
    });

    describe('QUI-1314 — «Sin pagar» (pending_balance)', () => {
      // El contenido del filtro se prueba en `pending-balance.util.spec.ts`.
      const pendingWhere = pendingBalanceOrderWhere();

      it('pending_balance=true deja solo las órdenes con saldo por cobrar, también en el conteo', async () => {
        await service.findAll({ pending_balance: true } as any);
        expect(lastWhere().AND).toEqual([pendingWhere]);
        expect(mockPrismaService.orders.count).toHaveBeenCalledWith({ where: lastWhere() });
      });

      it('se combina con la búsqueda, el estado y la factura sin pisarlos', async () => {
        await service.findAll({
          pending_balance: true,
          search: 'ORD-1',
          status: 'finished',
          invoice_status: 'invoiced',
        } as any);
        expect(lastWhere().state).toBe('finished');
        expect(lastWhere().OR).toHaveLength(3);
        expect(lastWhere().AND).toHaveLength(2);
        expect(lastWhere().AND[1]).toEqual(pendingWhere);
      });

      it('pending_balance=false u omitido no filtra', async () => {
        await service.findAll({ pending_balance: false } as any);
        expect(lastWhere().AND).toBeUndefined();
      });

      it('cada fila trae lo que falta por cobrar', async () => {
        mockPrismaService.orders.findMany.mockResolvedValue([
          // POS sin cobrar: nace con remaining_balance 0.
          { id: 1, state: 'draft', grand_total: 50_000, remaining_balance: 0, payment_form: '1', payments: [], refunds: [], order_items: [] },
          // Abono parcial.
          { id: 2, state: 'finished', grand_total: 80_000, remaining_balance: 30_000, payment_form: '1', payments: [{ state: 'succeeded', amount: 50_000, withheld_amount: 0 }], refunds: [], order_items: [] },
          // Pagada.
          { id: 3, state: 'finished', grand_total: 20_000, remaining_balance: 0, payment_form: '1', payments: [{ state: 'succeeded', amount: 20_000, withheld_amount: 0 }], refunds: [], order_items: [] },
          // Cancelada: nunca debe.
          { id: 4, state: 'cancelled', grand_total: 20_000, remaining_balance: 20_000, payment_form: '1', payments: [], refunds: [], order_items: [] },
          // Cupón del 100 %.
          { id: 5, state: 'draft', grand_total: 0, remaining_balance: 0, payment_form: '1', payments: [], refunds: [], order_items: [] },
        ]);
        mockPrismaService.orders.count.mockResolvedValue(5);

        const result = await service.findAll({} as any);

        expect(result.data.map((o: any) => [o.id, o.pending_balance])).toEqual([
          [1, 50_000],
          [2, 30_000],
          [3, 0],
          [4, 0],
          [5, 0],
        ]);
        // La proyección de pagos sigue sin salir en la respuesta.
        expect((result.data[1] as any).payments).toBeUndefined();
      });

      it('balance_due es el saldo del detalle, también al buscar por id (QUI-1371)', async () => {
        const base = { payment_form: '1', payments: [], refunds: [], order_items: [] };
        const rows: any[] = [
          { ...base, id: 1, state: 'created', grand_total: 45_000, remaining_balance: 0 },
          // Contraentrega a la que le quitaron productos: la columna quedó vieja.
          { ...base, id: 2, state: 'created', grand_total: 45_000, remaining_balance: 60_000 },
          { ...base, id: 3, state: 'cancelled', grand_total: 45_000, remaining_balance: 45_000 },
          { ...base, id: 4, state: 'finished', grand_total: 45_000, remaining_balance: 20_000, payment_form: '2' },
          // Pagó 100.000, se le devolvió un producto de 40.000 antes de entregar y luego sumó 10.000.
          {
            ...base, id: 5, state: 'processing', grand_total: 70_000, remaining_balance: 10_000,
            payments: [{ state: 'succeeded', amount: 100_000, withheld_amount: 0 }],
            refunds: [{ state: 'completed', amount: 40_000, refund_items: [{ refund_amount: 40_000, tax_amount: 0, order_items: { cancelled_at: '2026-12-24' } }] }],
          },
        ];
        rows.push({
          // Pagó 30.000 + 70.000 y le devolvieron el primero sin quitar productos.
          ...base, id: 6, state: 'delivered', grand_total: 100_000, remaining_balance: 0, tip_amount: 0,
          payments: [{ id: 1, state: 'succeeded', amount: 30_000 }, { id: 2, state: 'succeeded', amount: 70_000 }],
          refunds: [{ state: 'completed', amount: 30_000, payment_id: 1, refund_items: [] }],
        });
        const expected = [45_000, 45_000, 0, 20_000, 10_000, 30_000];
        mockPrismaService.orders.findMany.mockResolvedValue(rows);
        mockPrismaService.orders.count.mockResolvedValue(rows.length);

        const result = await service.findAll({} as any);
        expect(result.data.map((o: any) => o.balance_due)).toEqual(expected);

        for (const [index, row] of rows.entries()) {
          mockPrismaService.orders.findFirst.mockResolvedValueOnce(row);
          expect((await service.findOrderByIdForAgent(row.id)).balance_due).toBe(expected[index]);
        }
        mockPrismaService.orders.findFirst.mockResolvedValueOnce(null);
        expect(await service.findOrderByIdForAgent(99)).toBeNull();
      });
    });

    describe('QUI-1311 — «Cancelar» de una orden sin ítems activos', () => {
      const row = (id: number, extra: Record<string, unknown> = {}) => ({
        id, state: 'delivered', grand_total: 0, payment_form: '1', payments: [], refunds: [],
        order_items: [{ cancelled_at: new Date(), quantity: 1, refunded_qty: 0 }],
        ...extra,
      });
      const page = (rows: unknown[]) => {
        mockPrismaService.orders.findMany.mockResolvedValue(rows);
        mockPrismaService.orders.count.mockResolvedValue(rows.length);
      };
      beforeEach(() => {
        mockPrismaService.refunds.findMany.mockReset().mockResolvedValue([]);
        mockPrismaService.dispatch_notes.findMany.mockReset().mockResolvedValue([]);
        mockPrismaService.lodging_folios.findMany.mockReset().mockResolvedValue([]);
        mockPrismaService.payments.findMany.mockReset().mockResolvedValue([]);
      });

      it('no la ofrece cuando el servidor la rechazaría', async () => {
        page([
          row(1),
          row(2),
          row(3),
          row(4),
          row(5, {
            // $20 de los $120 abonados entraron por Cartera: no tienen pago.
            payment_form: '2', total_paid: 120,
            payments: [{ id: 50, state: 'succeeded', amount: 100, withheld_amount: 0 }],
          }),
          // Abono en línea de $100 que solo bajó $60 de la deuda.
          row(6, {
            payment_form: '2', total_paid: 60,
            payments: [{ id: 60, state: 'succeeded', amount: 100, withheld_amount: 0 }],
          }),
        ]);
        mockPrismaService.payments.findMany.mockResolvedValue([{
          id: 60,
          gateway_response: { credit_payment_leg: true, reconciliation_required: true, applied_amount: 60 },
        }]);
        mockPrismaService.refunds.findMany.mockResolvedValue([
          { order_id: 2, state: 'processing', amount: 10, payment_id: null },
          { order_id: 5, state: 'completed', amount: 40, payment_id: 50 },
        ]);
        mockPrismaService.dispatch_notes.findMany.mockResolvedValue([{ order_id: 3 }]);
        mockPrismaService.lodging_folios.findMany.mockResolvedValue([{ id: 9, order_id: 4 }]);

        const result = await service.findAll({} as any);

        expect(
          result.data.map((o: any) => [
            o.id, o.cancellation_policy.can_cancel, o.cancellation_policy.reason_code,
          ]),
        ).toEqual([
          [1, true, null],
          [2, false, 'ORD_EMPTIED_REFUND_PENDING_001'],
          [3, false, 'ORD_EMPTIED_DISPATCH_PENDING_001'],
          [4, false, 'ORD_RESERVATION_LOCKED_001'],
          [5, false, 'ORD_CANCEL_PAYMENT_REVERSAL_REQUIRED_001'],
          [6, true, null],
        ]);
        expect(mockPrismaService.refunds.findMany).toHaveBeenCalledTimes(1);
        // Lo que la confirmación dice que se devolverá.
        expect(result.data.map((o: any) => o.retained_money)).toEqual([0, 0, 0, 0, 80, 60]);
      });

      it('sin órdenes vaciadas no hace consultas de más', async () => {
        page([row(1, { order_items: [{ cancelled_at: null, quantity: 1, refunded_qty: 0 }] })]);

        await service.findAll({} as any);

        expect(mockPrismaService.refunds.findMany).not.toHaveBeenCalled();
        expect(mockPrismaService.dispatch_notes.findMany).not.toHaveBeenCalled();
        expect(mockPrismaService.lodging_folios.findMany).not.toHaveBeenCalled();
        expect(mockPrismaService.payments.findMany).not.toHaveBeenCalled();
      });
    });

    it('A-bis) NO agrega `payments` cuando payment_status viene undefined', async () => {
      await service.findAll({} as any);

      expect(lastWhere().payments).toBeUndefined();
    });

    it('R10 filtra por cualquier tramo liquidado del método seleccionado', async () => {
      await service.findAll({ payment_method_id: 17 } as any);

      expect(lastWhere().AND).toEqual([
        { payments: { some: {
          store_payment_method_id: 17,
          state: { in: ['succeeded', 'captured', 'partially_refunded', 'refunded'] },
        } } },
      ]);
      expect(mockPrismaService.orders.count).toHaveBeenCalledWith({ where: lastWhere() });
    });

    it('R10 conserva por separado el filtro de estado y el de método en una orden multimétodo', async () => {
      await service.findAll({ payment_method_id: 17, payment_status: 'pending' } as any);

      expect(lastWhere().AND).toEqual([
        { payments: { some: {
          store_payment_method_id: 17,
          state: { in: ['succeeded', 'captured', 'partially_refunded', 'refunded'] },
        } } },
        { payments: { some: { state: 'pending' } } },
      ]);
    });

    it('B) aplica date_from solo (sin date_to)', async () => {
      await service.findAll({
        date_from: '2026-09-01T00:00:00Z',
      } as any);

      const where = lastWhere();
      expect(where.created_at).toBeDefined();
      expect(where.created_at.gte).toEqual(new Date('2026-09-01T00:00:00Z'));
      // Sin `date_to` no debe existir bound superior.
      expect(where.created_at.lte).toBeUndefined();
    });

    it('B) aplica date_to solo (sin date_from)', async () => {
      await service.findAll({
        date_to: '2026-09-30T23:59:59Z',
      } as any);

      const where = lastWhere();
      expect(where.created_at).toBeDefined();
      expect(where.created_at.lte).toEqual(new Date('2026-09-30T23:59:59Z'));
      expect(where.created_at.gte).toBeUndefined();
    });

    it('B) aplica ambos date_from y date_to juntos', async () => {
      await service.findAll({
        date_from: '2026-09-01T00:00:00Z',
        date_to: '2026-09-30T23:59:59Z',
      } as any);

      expect(lastWhere().created_at).toEqual({
        gte: new Date('2026-09-01T00:00:00Z'),
        lte: new Date('2026-09-30T23:59:59Z'),
      });
    });

    it('B-bis) NO agrega created_at si ambos bounds están ausentes', async () => {
      await service.findAll({} as any);

      expect(lastWhere().created_at).toBeUndefined();
    });

    it('C) status solo se aplica cuando dispatchable es false/undefined', async () => {
      await service.findAll({ status: 'finished' } as any);

      expect(lastWhere().state).toBe('finished');
    });

    it('C) dispatchable=true omite el state de status (dispatchable gana)', async () => {
      await service.findAll({
        status: 'finished',
        dispatchable: true,
      } as any);

      // dispatchable define su propio `state` (in [...]) — gana sobre status.
      expect(lastWhere().state).toEqual({
        in: ['processing', 'pending_payment'],
      });
    });

    it('C) dispatchable=true sin status igual define state vía dispatchable', async () => {
      await service.findAll({ dispatchable: true } as any);

      expect(lastWhere().state).toEqual({
        in: ['processing', 'pending_payment'],
      });
      expect(lastWhere().delivery_type).toEqual({
        notIn: ['direct_delivery', 'dine_in'],
      });
      expect(lastWhere().dispatch_fulfillment).toEqual({ not: 'full' });
    });
  });

  /**
   * Paso 3 (dashboard-sales-filters-pin-multiselect-sse) — Estado, Canal y
   * Estado de Pago aceptan uno o varios valores. El DTO normaliza a array
   * (params repetidos o coma) y `findAll` usa `in` para arrays e igualdad
   * exacta para single, bajo el auto-scope de tienda existente.
   */
  describe('findAll — filtros multi-valor (paso 3)', () => {
    beforeEach(() => {
      mockPrismaService.orders.findMany.mockResolvedValue([]);
      mockPrismaService.orders.count.mockResolvedValue(0);
    });

    const lastWhere = () =>
      mockPrismaService.orders.findMany.mock.calls[0][0].where;

    it('status array usa state: { in }', async () => {
      await service.findAll({ status: ['processing', 'delivered'] } as any);

      expect(lastWhere().state).toEqual({ in: ['processing', 'delivered'] });
    });

    it('channel array usa channel: { in }', async () => {
      await service.findAll({ channel: ['whatsapp', 'ecommerce'] } as any);

      expect(lastWhere().channel).toEqual({ in: ['whatsapp', 'ecommerce'] });
    });

    it('payment_status array usa payments.some.state: { in } (sin método)', async () => {
      await service.findAll({
        payment_status: ['succeeded', 'captured'],
      } as any);

      expect(lastWhere()).toEqual(
        expect.objectContaining({
          payments: { some: { state: { in: ['succeeded', 'captured'] } } },
        }),
      );
    });

    it('payment_status array usa { in } también en la rama con payment_method_id', async () => {
      await service.findAll({
        payment_method_id: 17,
        payment_status: ['pending', 'failed'],
      } as any);

      expect(lastWhere().AND).toEqual([
        { payments: { some: {
          store_payment_method_id: 17,
          state: { in: ['succeeded', 'captured', 'partially_refunded', 'refunded'] },
        } } },
        { payments: { some: { state: { in: ['pending', 'failed'] } } } },
      ]);
    });

    it('array de un elemento usa in (equivalente a igualdad)', async () => {
      await service.findAll({ status: ['finished'] } as any);

      expect(lastWhere().state).toEqual({ in: ['finished'] });
    });

    it('compat single: strings conservan igualdad exacta', async () => {
      await service.findAll({
        status: 'finished',
        channel: 'pos',
        payment_status: 'succeeded',
      } as any);

      const where = lastWhere();
      expect(where.state).toBe('finished');
      expect(where.channel).toBe('pos');
      expect(where.payments).toEqual({ some: { state: 'succeeded' } });
    });

    it('compat single: payment_status string en la rama con payment_method_id conserva igualdad', async () => {
      await service.findAll({
        payment_method_id: 17,
        payment_status: 'pending',
      } as any);

      expect(lastWhere().AND[1]).toEqual({
        payments: { some: { state: 'pending' } },
      });
    });

    it('la guarda status && !dispatchable sobrevive con arrays (dispatchable gana)', async () => {
      await service.findAll({
        status: ['finished'],
        dispatchable: true,
      } as any);

      expect(lastWhere().state).toEqual({
        in: ['processing', 'pending_payment'],
      });
    });
  });

  describe('OrderQueryDto — normalización multi-valor (paso 3)', () => {
    // page/limit como strings: replica el query-string real (el DTO los
    // parsea a int) para que validateSync no reporte ruido ajeno al filtro.
    const toDto = (query: Record<string, unknown>) =>
      plainToInstance(OrderQueryDto, { page: '1', limit: '10', ...query });

    it('string único → array de uno y valida', () => {
      const dto = toDto({ status: 'finished' });

      expect(dto.status).toEqual(['finished']);
      expect(validateSync(dto)).toEqual([]);
    });

    it('string con coma → split+trim sin vacíos y valida', () => {
      const dto = toDto({ channel: 'whatsapp, ecommerce ,,pos ' });

      expect(dto.channel).toEqual(['whatsapp', 'ecommerce', 'pos']);
      expect(validateSync(dto)).toEqual([]);
    });

    it('params repetidos (array) → tal cual y valida', () => {
      const dto = toDto({ payment_status: ['succeeded', 'captured'] });

      expect(dto.payment_status).toEqual(['succeeded', 'captured']);
      expect(validateSync(dto)).toEqual([]);
    });

    it('QUI-1328: sort_by solo acepta columnas ordenables del listado', () => {
      for (const sort_by of ['created_at', 'order_number', 'state', 'channel']) {
        expect(validateSync(toDto({ sort_by }))).toEqual([]);
      }
      expect(validateSync(toDto({}))).toEqual([]);

      const [error] = validateSync(toDto({ sort_by: 'customer_name' }));
      expect(error.property).toBe('sort_by');
    });

    it('ausente y string vacío → undefined sin errores', () => {
      const missing = toDto({});

      expect(missing.status).toBeUndefined();

      const empty = toDto({ status: '', channel: '   ' });

      expect(empty.status).toBeUndefined();
      expect(empty.channel).toBeUndefined();
      expect(validateSync(empty)).toEqual([]);
    });

    it('rechaza un valor fuera del enum dentro del array', () => {
      const dto = toDto({ status: ['processing', 'nope'] });

      const errors = validateSync(dto);

      expect(errors).toHaveLength(1);
      expect(errors[0].property).toBe('status');
    });
  });

  describe('findAll — refund net and method catalog', () => {
    it('R13 descuenta solo refunds completados, sin mutar grand_total', async () => {
      mockPrismaService.orders.findMany.mockResolvedValueOnce([
        { id: 1, state: 'finished', grand_total: new Prisma.Decimal(100000),
          order_items: [], payments: [], refunds: [
            { amount: new Prisma.Decimal(25000) },
            { amount: new Prisma.Decimal(5000) },
          ] },
        { id: 2, state: 'refunded', grand_total: new Prisma.Decimal(10000),
          order_items: [], payments: [], refunds: [{ amount: new Prisma.Decimal(10000) }] },
      ]);
      mockPrismaService.orders.count.mockResolvedValueOnce(2);

      const result = await service.findAll({} as any);

      expect(result.data.map((o) => ({ original: Number(o.grand_total), net: o.net_total,
        refunded: o.completed_refund_amount, partial: o.is_partially_refunded })))
        .toEqual([
          { original: 100000, net: 70000, refunded: 30000, partial: true },
          { original: 10000, net: 0, refunded: 10000, partial: false },
        ]);
      expect(result.data[0]).not.toHaveProperty('refunds');
      expect(mockPrismaService.orders.findMany.mock.calls[0][0].include.refunds)
        .toEqual(COMPLETED_REFUNDS_NET_SELECT);
    });

    it('lo reembolsado antes de entregar no se resta otra vez (ya bajó grand_total)', async () => {
      const refund = (amount: number, refund_amount: number, cancelled: boolean) => ({
        amount: new Prisma.Decimal(amount),
        refund_items: [{ refund_amount: new Prisma.Decimal(refund_amount), tax_amount: null,
          order_items: { cancelled_at: cancelled ? new Date() : null } }],
      });
      const order = (id: number, grand_total: number, refunds: unknown[]) =>
        ({ id, state: 'finished', grand_total: new Prisma.Decimal(grand_total), order_items: [], payments: [], refunds });
      mockPrismaService.orders.findMany.mockResolvedValueOnce([
        order(1, 70, [refund(30, 30, true)]), // parcial antes de entregar
        order(2, 0, [refund(100, 100, true)]), // total antes de entregar
        order(3, 70, [refund(30, 30, true), refund(20, 20, false)]), // ambos tipos
        order(4, 80, [refund(33, 30, true)]), // 3 de envío devuelto
      ]);
      mockPrismaService.orders.count.mockResolvedValueOnce(4);

      const result = await service.findAll({} as any);

      expect(result.data.map((o) => o.net_total)).toEqual([70, 0, 50, 77]);
      expect(result.data.map((o) => o.completed_refund_amount)).toEqual([30, 100, 50, 33]);
    });

    it('QUI-1397: lo que el cliente sigue debiendo no baja el neto; al cancelar el pedido, sí', async () => {
      const money = (amount: number, order_effect: string | null, order_discount_amount = 0) => ({
        state: 'completed', amount: new Prisma.Decimal(amount), order_effect, order_discount_amount, refund_items: [],
      });
      const orders = [
        { state: 'finished', grand_total: 100000, refunds: [money(20000, 'owed')] },
        { state: 'finished', grand_total: 80000, refunds: [money(20000, 'discount', 20000)] },
        { state: 'finished', grand_total: 90000, refunds: [money(20000, 'owed'), money(10000, 'discount', 10000)] },
        { state: 'finished', grand_total: 100000, refunds: [money(20000, null)] }, // sin elegir: como siempre
        { state: 'cancelled', grand_total: 100000, refunds: [money(20000, 'owed'), money(80000, null)] },
      ].map((order, id) => ({ id, order_items: [], payments: [], ...order }));
      mockPrismaService.orders.findMany.mockResolvedValueOnce(orders);
      mockPrismaService.orders.count.mockResolvedValueOnce(orders.length);

      const result = await service.findAll({} as any);

      expect(result.data.map((o) => o.net_total)).toEqual([100000, 80000, 90000, 80000, 0]);
      expect(result.data.map((o) => o.is_partially_refunded)).toEqual([false, true, true, true, false]);
      expect(result.data.map((o) => o.completed_refund_amount)).toEqual([20000, 20000, 30000, 20000, 100000]);
    });

    it('R10 cataloga también métodos históricos sin exponer configuración sensible', async () => {
      const methods = [{ id: 17, state: 'disabled', display_name: 'Transferencia anterior',
        system_payment_method: { display_name: 'Transferencia' } }];
      mockPrismaService.store_payment_methods.findMany.mockResolvedValueOnce(methods);

      expect(await service.listPaymentMethods()).toEqual(methods);
      expect(mockPrismaService.store_payment_methods.findMany).toHaveBeenCalledWith({
        select: { id: true, display_name: true, state: true,
          system_payment_method: { select: { display_name: true } } },
        orderBy: [{ display_order: 'asc' }, { id: 'asc' }],
      });
    });
  });

  describe('read-side cancellation policy', () => {
    it('projects prepared-line and complete KDS attempt evidence in the paginated query', async () => {
      const attempts = [
        { id: 92, status: 'in_preparation', kitchen_ticket_id: 31 },
        { id: 77, status: 'delivered', kitchen_ticket_id: 24 },
      ];
      const line = {
        id: 531,
        product_id: 88,
        product_name: 'Arepa rellena',
        quantity: 2,
        skip_kds: false,
        cancelled_at: null,
        inventory_committed: true,
        inventory_consumed_at_fire: true,
        delivered_at: null,
        products: { product_type: 'prepared' },
        kitchen_ticket_items: attempts,
      };
      mockPrismaService.orders.findMany.mockResolvedValueOnce([
        { id: 50, state: 'processing', order_items: [line], payments: [], refunds: [] },
      ]);
      mockPrismaService.orders.count.mockResolvedValueOnce(51);

      const result = await service.findAll({ page: 2, limit: 50 } as any);

      const [query] = mockPrismaService.orders.findMany.mock.calls[0];
      expect(query).toMatchObject({ skip: 50, take: 50 });
      expect(query.include.order_items.select).toMatchObject({
        product_id: true,
        quantity: true,
        skip_kds: true,
        cancelled_at: true,
        inventory_consumed_at_fire: true,
        delivered_at: true,
        products: { select: { product_type: true } },
        kitchen_ticket_items: {
          orderBy: { id: 'desc' },
          select: { id: true, status: true, kitchen_ticket_id: true },
        },
      });
      // The list performs one page read and one count; no per-order or per-line lookups.
      expect(mockPrismaService.orders.findMany).toHaveBeenCalledTimes(1);
      expect(mockPrismaService.orders.count).toHaveBeenCalledTimes(1);
      expect(mockPrismaService.orders.count).toHaveBeenCalledWith({ where: query.where });
      expect(mockPrismaService.orders.findFirst).not.toHaveBeenCalled();
      expect(mockPrismaService.orders.findUnique).not.toHaveBeenCalled();
      expect(result.data[0].order_items[0]).toMatchObject({
        product_id: 88,
        quantity: 2,
        skip_kds: false,
        products: { product_type: 'prepared' },
        kitchen_ticket_items: attempts,
      });
    });

    it('dice cuánto se le pedirá a Wompi al cancelar, solo por lo cobrado que sigue vigente', async () => {
      const pay = (state: string, amount: number, type: string) => ({
        state, amount, store_payment_method: { system_payment_method: { type, processing_mode: 'ONLINE' } },
      });
      mockPrismaService.orders.findMany.mockResolvedValueOnce([
        { id: 1, state: 'processing', order_items: [], payments: [pay('succeeded', 60000, 'wompi'), pay('failed', 60000, 'wompi'), pay('succeeded', 40000, 'cash')] },
        { id: 2, state: 'processing', order_items: [], payments: [pay('succeeded', 40000, 'cash')] },
      ]);
      mockPrismaService.orders.count.mockResolvedValueOnce(2);
      const { data } = await service.findAll({} as any);
      expect(data.map((o: any) => o.wompi_money)).toEqual([60000, undefined]);
    });

    it('returns per-order policy and loads safety evidence in the page query without N+1', async () => {
      mockPrismaService.orders.findMany.mockResolvedValueOnce([
        { id: 1, state: 'processing', order_items: [{ inventory_committed: true }], payments: [] },
        { id: 2, state: 'created', order_items: [], payments: [] },
        { id: 3, state: 'processing', order_items: [], payments: [{ state: 'succeeded' }] },
      ]);
      mockPrismaService.orders.count.mockResolvedValueOnce(3);

      const result = await service.findAll({} as any);

      expect(result.data.map((order) => order.cancellation_policy)).toEqual([
        // Regla del dueño: el stock comprometido bloquea cancelar la ORDEN,
        // no cancelar el PAGO.
        { can_cancel: false, can_cancel_payment: true, reason_code: 'ORD_CANCEL_STOCK_COMMITTED_001' },
        { can_cancel: true, can_cancel_payment: false, reason_code: null },
        { can_cancel: false, can_cancel_payment: false, reason_code: 'ORD_CANCEL_PAYMENT_REVERSAL_REQUIRED_001' },
      ]);
      expect(mockPrismaService.orders.findMany).toHaveBeenCalledTimes(1);
      expect(mockPrismaService.orders.findFirst).not.toHaveBeenCalled();
      expect(mockPrismaService.orders.findUnique).not.toHaveBeenCalled();
      expect(mockPrismaService.payments.findFirst).not.toHaveBeenCalled();
      const query = mockPrismaService.orders.findMany.mock.calls[0][0];
      expect(query.include.order_items.select).toMatchObject({
        inventory_committed: true, inventory_consumed_at_fire: true, delivered_at: true,
      });
      expect(query.include.payments.select.store_payment_method.select.system_payment_method.select)
        .toEqual({ processing_mode: true, type: true });
    });

    it('publishes the same policy on detail (Wompi: order yes, payment alone no) without an extra payment lookup', async () => {
      mockPrismaService.orders.findFirst.mockResolvedValueOnce({
        id: 7,
        state: 'processing',
        order_items: [],
        payments: [{
          state: 'succeeded',
          store_payment_method: { system_payment_method: { processing_mode: 'ONLINE', type: 'wompi' } },
        }],
      });

      const result = await service.findOne(7);

      expect(result.cancellation_policy).toEqual({
        can_cancel: true,
        can_cancel_payment: false,
        reason_code: null,
      });
      expect(mockPrismaService.orders.findFirst).toHaveBeenCalledTimes(1);
      expect(mockPrismaService.payments.findFirst).not.toHaveBeenCalled();
      expect(mockPrismaService.orders.findFirst.mock.calls[0][0].include.payments.include
        .store_payment_method.include.system_payment_method).toBe(true);
    });

    describe('QUI-1357 — motivo del cambio de precio en el detalle', () => {
      const overridden = {
        id: 71, product_id: 1, product_name: 'Corte', quantity: 1,
        unit_price: 25000, total_price: 25000, final_unit_price: 25000,
        catalog_final_price: 30000, is_price_overridden: true,
        price_override_reason: 'Cliente frecuente', price_overridden_by_user_id: 9,
      };
      const arrange = (state: string) => {
        mockPrismaService.orders.findFirst.mockResolvedValueOnce({
          id: 7, state, payments: [],
          order_items: [{ ...overridden }, { ...overridden, id: 72, is_price_overridden: false, price_override_reason: null }],
        });
        mockPrismaService.users.findMany.mockResolvedValueOnce([
          { id: 9, first_name: 'Ana', last_name: 'Pérez', email: 'a@b.co' },
        ]);
      };

      it.each(['created', 'finished', 'cancelled', 'refunded'])(
        'estado %s: motivo, precio anterior y persona solo en la línea cambiada',
        async (state) => {
          arrange(state);
          const items = (await service.findOne(7)).order_items as any[];
          expect(items[0].price_override).toEqual({
            reason: 'Cliente frecuente', previous_price: 30000, changed_by: 'Ana Pérez',
          });
          expect(items[1].price_override).toBeUndefined();
        },
      );

      it('cocina no recibe el bloque', async () => {
        arrange('processing');
        const roles = jest.spyOn(RequestContextService, 'getRoles').mockReturnValue(['kitchen']);
        try {
          const items = (await service.findOne(7)).order_items as any[];
          expect(items[0].price_override).toBeUndefined();
        } finally {
          roles.mockRestore();
          mockPrismaService.users.findMany.mockReset().mockResolvedValue([]);
        }
      });
    });

    it('preserves cash cancellation policy while exposing the existing payment snapshot', async () => {
      const payments = [{
        id: 8,
        state: 'succeeded',
        store_payment_method: { system_payment_method: { processing_mode: 'DIRECT', type: 'cash' } },
      }];
      mockPrismaService.orders.findFirst.mockResolvedValueOnce({
        id: 8, state: 'processing', order_items: [], payments,
      });

      const result = await service.findOne(8);

      expect(result.cancellation_policy).toEqual({
        can_cancel: true, can_cancel_payment: true, reason_code: null,
      });
      expect(result.payments).toMatchObject(payments);
    });

    const forcedNotes = (forced: boolean, user_id: number) =>
      JSON.stringify({
        notes: '',
        _flow_metadata: {
          forced_transition: {
            from: 'processing', to: 'shipped', forced,
            reason: 'Transición manual desde la gestión de órdenes',
            user_id, at: '2026-07-30T10:00:00.000Z',
          },
        },
      });

    it('QUI-578: expone la transición forzada tipada con el nombre de quien la hizo', async () => {
      const ctxSpy = jest
        .spyOn(RequestContextService, 'getContext')
        .mockReturnValue({ organization_id: 1, store_id: 1 } as any);
      mockPrismaService.orders.findFirst.mockResolvedValueOnce({
        id: 11, state: 'shipped', order_items: [], payments: [],
        internal_notes: forcedNotes(true, 42),
      });
      mockPrismaService.users.findFirst.mockResolvedValueOnce({ first_name: 'Ana', last_name: 'Lopez' });

      const result = await service.findOne(11);
      ctxSpy.mockRestore();

      expect(result.forced_transition).toEqual({
        from: 'processing', to: 'shipped', forced: true,
        reason: 'Transición manual desde la gestión de órdenes',
        user_id: 42, user_name: 'Ana Lopez', at: '2026-07-30T10:00:00.000Z',
      });
      expect(mockPrismaService.users.findFirst).toHaveBeenCalledWith({
        where: { id: 42, organization_id: 1 },
        select: { first_name: true, last_name: true },
      });
      expect(mockPrismaService.users.findUnique).not.toHaveBeenCalled();
    });

    it('QUI-578: un user_id de otra organización devuelve user_name null', async () => {
      const ctxSpy = jest
        .spyOn(RequestContextService, 'getContext')
        .mockReturnValue({ organization_id: 1, store_id: 1 } as any);
      mockPrismaService.users.findFirst.mockReset();
      // El usuario 999 es de otra organización: el filtro por organización no lo encuentra.
      mockPrismaService.users.findFirst.mockResolvedValueOnce(null);
      mockPrismaService.orders.findFirst.mockResolvedValueOnce({
        id: 13, state: 'shipped', order_items: [], payments: [],
        internal_notes: forcedNotes(true, 999),
      });

      const result = await service.findOne(13);
      ctxSpy.mockRestore();

      expect(mockPrismaService.users.findFirst).toHaveBeenCalledWith({
        where: { id: 999, organization_id: 1 },
        select: { first_name: true, last_name: true },
      });
      expect(result.forced_transition).toMatchObject({ user_id: 999, user_name: null });
    });

    it('QUI-578: sin organización en el contexto no consulta usuarios', async () => {
      const ctxSpy = jest
        .spyOn(RequestContextService, 'getContext')
        .mockReturnValue({ store_id: 1 } as any);
      mockPrismaService.users.findFirst.mockReset();
      mockPrismaService.orders.findFirst.mockResolvedValueOnce({
        id: 14, state: 'shipped', order_items: [], payments: [],
        internal_notes: forcedNotes(true, 42),
      });

      const result = await service.findOne(14);
      ctxSpy.mockRestore();

      expect(mockPrismaService.users.findFirst).not.toHaveBeenCalled();
      expect(result.forced_transition).toMatchObject({ user_id: 42, user_name: null });
    });

    it('QUI-578: una traza con forced=false se expone sin romper el detalle', async () => {
      const ctxSpy = jest
        .spyOn(RequestContextService, 'getContext')
        .mockReturnValue({ organization_id: 1, store_id: 1 } as any);
      mockPrismaService.users.findFirst.mockResolvedValueOnce({ first_name: 'Ana', last_name: null });
      mockPrismaService.orders.findFirst.mockResolvedValueOnce({
        id: 15, state: 'processing', order_items: [], payments: [],
        internal_notes: forcedNotes(false, 42),
      });

      const result = await service.findOne(15);
      ctxSpy.mockRestore();

      expect(result.forced_transition).toMatchObject({ forced: false, user_name: 'Ana' });
      expect(result.id).toBe(15);
    });

    it('Historial inmutable: la insignia sale del último state_forced aunque las notas se hayan editado', async () => {
      const ctxSpy = jest
        .spyOn(RequestContextService, 'getContext')
        .mockReturnValue({ organization_id: 1, store_id: 1 } as any);
      const findLatestForced = jest.fn().mockResolvedValue({
        from_state: 'cancelled',
        to_state: 'processing',
        actor_user_id: 42,
        payload: { forced: true, reason: 'Reabrir venta', origin: 'force_state' },
        created_at: new Date('2026-12-06T13:00:00.000Z'),
      });
      (service as any).orderHistoryService = { findLatestForced };
      mockPrismaService.users.findFirst.mockResolvedValueOnce({ first_name: 'Ana', last_name: 'Lopez' });
      // El operador reescribió internal_notes con texto plano: la traza vieja ya no está.
      mockPrismaService.orders.findFirst.mockResolvedValueOnce({
        id: 16, state: 'processing', order_items: [], payments: [],
        internal_notes: 'Nota nueva escrita a mano',
      });

      const result = await service.findOne(16);
      ctxSpy.mockRestore();
      (service as any).orderHistoryService = undefined;

      expect(findLatestForced).toHaveBeenCalledWith(16);
      expect(result.forced_transition).toEqual({
        from: 'cancelled', to: 'processing', forced: true,
        reason: 'Reabrir venta', user_id: 42, user_name: 'Ana Lopez',
        at: '2026-12-06T13:00:00.000Z',
      });
    });

    it('Historial inmutable: la insignia muestra el nombre congelado en el evento aunque el usuario se haya borrado', async () => {
      const ctxSpy = jest
        .spyOn(RequestContextService, 'getContext')
        .mockReturnValue({ organization_id: 1, store_id: 1 } as any);
      (service as any).orderHistoryService = {
        findLatestForced: jest.fn().mockResolvedValue({
          from_state: 'shipped',
          to_state: 'created',
          actor_user_id: null, // usuario borrado: la FK lo anuló
          actor_label: 'Ana Lopez',
          payload: { forced: true, reason: 'Desatascar', origin: 'force_state' },
          created_at: new Date('2026-12-06T13:00:00.000Z'),
        }),
      };
      mockPrismaService.users.findFirst.mockClear();
      mockPrismaService.orders.findFirst.mockResolvedValueOnce({
        id: 18, state: 'created', order_items: [], payments: [], internal_notes: null,
      });

      const result = await service.findOne(18);
      ctxSpy.mockRestore();
      (service as any).orderHistoryService = undefined;

      expect(result.forced_transition).toEqual({
        from: 'shipped', to: 'created', forced: true,
        reason: 'Desatascar', user_id: null, user_name: 'Ana Lopez',
        at: '2026-12-06T13:00:00.000Z',
      });
      expect(mockPrismaService.users.findFirst).not.toHaveBeenCalled();
    });

    it('Historial inmutable: sin state_forced en el historial usa la traza previa (órdenes viejas)', async () => {
      const ctxSpy = jest
        .spyOn(RequestContextService, 'getContext')
        .mockReturnValue({ store_id: 1 } as any);
      (service as any).orderHistoryService = { findLatestForced: jest.fn().mockResolvedValue(null) };
      mockPrismaService.orders.findFirst.mockResolvedValueOnce({
        id: 17, state: 'shipped', order_items: [], payments: [],
        internal_notes: forcedNotes(true, 42),
      });

      const result = await service.findOne(17);
      ctxSpy.mockRestore();
      (service as any).orderHistoryService = undefined;

      expect(result.forced_transition).toMatchObject({ from: 'processing', to: 'shipped', forced: true });
    });

    it('QUI-578: forced_transition es null sin traza y no consulta usuarios', async () => {
      mockPrismaService.users.findFirst.mockClear();
      mockPrismaService.orders.findFirst.mockResolvedValueOnce({
        id: 12, state: 'processing', order_items: [], payments: [],
        internal_notes: 'Nota escrita a mano',
      });

      const result = await service.findOne(12);

      expect(result.forced_transition).toBeNull();
      expect(mockPrismaService.users.findFirst).not.toHaveBeenCalled();
    });
  });

  describe('findOne — retención sufrida (M1)', () => {
    it('carga las retenciones sufridas de la orden (tipo y valor) y conserva withheld_amount en los pagos', async () => {
      const payments = [
        { id: 9, state: 'succeeded', amount: '97500.00', withheld_amount: '2500.00' },
      ];
      const withholding_calculations = [
        { id: 1, withholding_type: 'retefuente', withholding_amount: '2500.00' },
      ];
      mockPrismaService.orders.findFirst.mockResolvedValueOnce({
        id: 9, state: 'finished', order_items: [], payments, withholding_calculations,
      });

      const result = await service.findOne(9);

      const args = mockPrismaService.orders.findFirst.mock.calls[0][0];
      expect(args.include.withholding_calculations).toEqual({
        where: { role: 'suffered' },
        select: { id: true, withholding_type: true, withholding_amount: true },
        orderBy: { id: 'asc' },
      });
      // `payments` usa `include` (todas las columnas): withheld_amount viaja.
      expect(args.include.payments.select).toBeUndefined();
      expect((result as any).withholding_calculations).toEqual(withholding_calculations);
      expect(result.payments[0]).toMatchObject({ withheld_amount: '2500.00' });
    });
  });

  describe('findOne — discount snapshots', () => {
    it('includes order_promotions and coupon_uses in the detail query', async () => {
      mockPrismaService.orders.findFirst.mockResolvedValue({
        id: 1,
        order_number: 'ORD001',
        order_items: [],
        order_promotions: [],
        coupon_uses: [],
      });

      await service.findOne(1);

      expect(mockPrismaService.orders.findFirst).toHaveBeenCalledTimes(1);
      const args = mockPrismaService.orders.findFirst.mock.calls[0][0];
      expect(args.where).toEqual({ id: 1 });
      expect(args.include).toBeDefined();

      // Discount snapshots must be loaded so the detail view can show
      // exactly what was charged (not a recalculation).
      expect(args.include.order_promotions).toBeDefined();
      expect(args.include.order_promotions.select).toMatchObject({
        id: true,
        promotion_id: true,
        discount_amount: true,
      });
      expect(args.include.order_promotions.select.promotions).toBeDefined();
      expect(args.include.order_promotions.select.promotions.select).toMatchObject({
        id: true,
        name: true,
        code: true,
        type: true,
        scope: true,
        // El POS distingue con esto la promoción puesta con un código (QUI-1435).
        is_auto_apply: true,
      });

      expect(args.include.coupon_uses).toBeDefined();
      expect(args.include.coupon_uses.select).toMatchObject({
        id: true,
        coupon_id: true,
        discount_applied: true,
      });
      expect(args.include.coupon_uses.select.coupon).toBeDefined();
      expect(args.include.coupon_uses.select.coupon.select).toMatchObject({
        id: true,
        code: true,
        name: true,
        discount_type: true,
      });

      expect(args.include.table_sessions).toBeDefined();
      expect(args.include.table_sessions.select.table).toBeDefined();

      // El tiquete imprime «Reembolsado» con el envío y la propina devueltos:
      // sin el desglose por línea contaría 0 y mostraría mal el neto (QUI-1293).
      expect(args.include.refunds.select).toEqual({
        state: true,
        amount: true,
        payment_id: true,
        order_effect: true,
        order_discount_amount: true,
        order_effect_at: true,
        subtotal_refund: true,
        tax_refund: true,
        shipping_refund: true,
        refund_method: true,
        withholding_reversed: true,
        // QUI-1398: qué se decidió con los intereses de una venta a crédito.
        interest_refund: true,
        interest_forgiven: true,
        interest_kept_owed: true,
        interest_kept_paid: true,
        notes: true,
        // QUI-1360: los botones descuentan lo devuelto de productos sin entregar.
        refund_items: {
          select: {
            refund_amount: true,
            tax_amount: true,
            order_items: { select: { cancelled_at: true } },
          },
        },
      });
    });

    it('returns the persisted promotion + coupon snapshots untouched (no recalculation)', async () => {
      const persistedOrder = {
        id: 42,
        order_number: 'ORD2412010042',
        subtotal_amount: '100.00',
        tax_amount: '0.00',
        shipping_cost: '5.00',
        discount_amount: '15.00',
        grand_total: '90.00',
        currency: 'COP',
        order_items: [],
        order_promotions: [
          {
            id: 11,
            promotion_id: 7,
            customer_id: 3,
            discount_amount: '10.00',
            created_at: new Date('2024-12-01T11:00:00Z'),
            promotions: {
              id: 7,
              name: '10% off bebidas',
              code: null,
              type: 'percentage',
              scope: 'category',
              value: '10',
            },
          },
        ],
        coupon_uses: [
          {
            id: 22,
            coupon_id: 5,
            customer_id: 3,
            discount_applied: '5.00',
            used_at: new Date('2024-12-01T11:30:00Z'),
            coupon: {
              id: 5,
              code: 'WELCOME5',
              name: 'Bienvenida',
              discount_type: 'fixed',
              discount_value: '5.00',
            },
          },
        ],
      };

      mockPrismaService.orders.findFirst.mockResolvedValue(persistedOrder);

      const result = await service.findOne(42);

      // Service returns the persisted snapshot as-is.
      expect(result.discount_amount).toBe('15.00');
      expect(result.grand_total).toBe('90.00');
      expect(result.order_promotions).toHaveLength(1);
      expect(result.order_promotions[0]).toMatchObject({
        promotion_id: 7,
        discount_amount: '10.00',
        promotions: { name: '10% off bebidas', scope: 'category' },
      });
      expect(result.coupon_uses).toHaveLength(1);
      expect(result.coupon_uses[0]).toMatchObject({
        coupon_id: 5,
        discount_applied: '5.00',
        coupon: { code: 'WELCOME5', name: 'Bienvenida' },
      });
    });

    it('returns empty snapshot arrays when no discounts were applied', async () => {
      mockPrismaService.orders.findFirst.mockResolvedValue({
        id: 99,
        order_number: 'ORD2412010099',
        subtotal_amount: '50.00',
        discount_amount: '0.00',
        grand_total: '50.00',
        order_items: [],
        order_promotions: [],
        coupon_uses: [],
      });

      const result = await service.findOne(99);

      expect(result.order_promotions).toEqual([]);
      expect(result.coupon_uses).toEqual([]);
      expect(result.discount_amount).toBe('0.00');
    });

    it('throws when order is not found', async () => {
      mockPrismaService.orders.findFirst.mockResolvedValue(null);

      await expect(service.findOne(404)).rejects.toBeInstanceOf(
        VendixHttpException,
      );
    });

    // ----------------------------------------------------------------
    // C.8 — R-1: el payload de FB-04 (`GET /store/orders/:id`) gana
    // `unit_price_gross`/`line_total_gross` como campos ADITIVOS; la
    // sombra `final_*` (:1086-1092) sigue viva y `unit_price`/
    // `total_price` NUNCA cambian de magnitud para un lector que no pidió
    // el campo nuevo. Prueba de regresión permanente.
    // ----------------------------------------------------------------
    it('F-004/F-049 — unit_price_gross y line_total_gross son aditivos: unit_price/total_price conservan la base', async () => {
      mockPrismaService.orders.findFirst.mockResolvedValue({
        id: 7,
        order_number: 'ORD007',
        order_items: [
          {
            id: 70,
            product_id: 3,
            unit_price: 100,
            quantity: 2,
            total_price: 200,
            products: {},
          },
        ],
        order_promotions: [],
        coupon_uses: [],
      });
      mockPrismaService.product_tax_assignments.findMany.mockResolvedValue([
        {
          product_id: 3,
          tax_categories: {
            is_inclusive: false,
            tax_rates: [{ rate: 0.19, is_inclusive: false }],
          },
        },
      ] as any);

      const result = await service.findOne(7);
      const item = (result as any).order_items[0];

      // Campos aditivos nuevos: bruto resuelto server-side desde el
      // catálogo (100 × 1,19 = 119 por unidad; × 2 = 238 la línea).
      expect(item.unit_price_gross).toBe(119);
      expect(item.line_total_gross).toBe(238);
      // R-1 — el lector viejo (uno que sólo conoce `unit_price`/
      // `total_price`) sigue viendo EXACTAMENTE lo mismo que antes: la
      // base, no el bruto.
      expect(item.unit_price).toBe(100);
      expect(item.total_price).toBe(200);
      // La sombra histórica (`final_*`) sobrevive intacta — matarla
      // dejaría el bruto en NULL (F-049).
      expect(item.final_unit_price).toBe(119);
      expect(item.final_total_price).toBe(238);
    });

    it('F-008 (contraste) — sin tasas de catálogo resueltas, el bruto aditivo colapsa a la base (cero regresión histórica)', async () => {
      mockPrismaService.orders.findFirst.mockResolvedValue({
        id: 8,
        order_number: 'ORD008',
        order_items: [
          {
            id: 80,
            product_id: null, // línea custom/servicio: sin catálogo que resolver
            unit_price: 50,
            quantity: 1,
            total_price: 50,
            products: {},
          },
        ],
        order_promotions: [],
        coupon_uses: [],
      });

      const result = await service.findOne(8);
      const item = (result as any).order_items[0];

      expect(item.unit_price_gross).toBe(50);
      expect(item.line_total_gross).toBe(50);
      expect(item.unit_price).toBe(50);
      expect(item.total_price).toBe(50);
    });

    it('hotfix promos mesa — el detalle expone el desglose PERSISTIDO por línea y los totales por tipo de impuesto', async () => {
      mockPrismaService.orders.findFirst.mockResolvedValue({
        id: 9,
        order_number: 'ORD009',
        discount_amount: 16666.67,
        tax_amount: 3911.11,
        shipping_cost: 0,
        tip_amount: 0,
        grand_total: 52800,
        order_items: [
          {
            id: 90,
            product_id: null,
            unit_price: 27777.78,
            quantity: 2,
            total_price: 55555.56,
            discount_amount: 16666.67,
            cancelled_at: null,
            order_item_taxes: [
              {
                tax_name: 'INC 8%',
                tax_rate: 0.08,
                tax_type: 'inc',
                tax_amount: 3111.11,
              },
            ],
            products: {},
          },
          {
            id: 91,
            product_id: null,
            unit_price: 10000,
            quantity: 1,
            total_price: 10000,
            discount_amount: 0,
            cancelled_at: null,
            order_item_taxes: [
              {
                tax_name: 'INC 8%',
                tax_rate: 0.08,
                tax_type: 'inc',
                tax_amount: 800,
              },
            ],
            products: {},
          },
        ],
        order_promotions: [],
        coupon_uses: [],
      });

      const result = (await service.findOne(9)) as any;

      expect(result.order_items[0].line_breakdown).toEqual({
        base: 55555.56,
        discount: 16666.67,
        taxes: [
          { name: 'INC 8%', rate: 0.08, tax_type: 'inc', amount: 3111.11 },
        ],
        tax_total: 3111.11,
        total: 42000,
        total_before_discount: 60000,
      });
      // La base persistida no cambia de magnitud para el lector viejo.
      expect(result.order_items[0].total_price).toBe(55555.56);
      expect(result.totals_breakdown).toEqual({
        subtotal_base: 65555.56,
        discount: 16666.67,
        taxes: [
          { name: 'INC 8%', rate: 0.08, tax_type: 'inc', amount: 3911.11 },
        ],
        tax_total: 3911.11,
        shipping: 0,
        tip: 0,
        grand_total: 52800,
        reconciles: true,
      });
    });
  });

  // ----------------------------------------------------------------
  // order-truth-and-invoice-tz plan — Step 2. `findOne` attaches
  // `available_actions` (order) + `items[].available_actions` (line),
  // computed by the SAME util predicates `OrderFlowService
  // .getAvailableActions` calls — additive fields only, nothing existing
  // changes shape.
  // ----------------------------------------------------------------
  describe('findOne — producción vinculada (QUI-995)', () => {
    const base = (items: any[], production_orders: any[]) => ({
      id: 5,
      order_number: 'ORD5',
      order_items: items,
      order_promotions: [],
      coupon_uses: [],
      production_orders,
    });
    const line = (id: number, product_id: number, extra: Record<string, unknown> = {}) => ({
      id,
      product_id,
      fulfillment_destination: 'production',
      cancelled_at: null,
      notes: null,
      order_item_options: [],
      ...extra,
    });

    it('adds production_order per production line, status and no suggestion while nothing is completed', async () => {
      mockPrismaService.orders.findFirst.mockResolvedValue(
        base([line(1, 50), { id: 2, product_id: 60, fulfillment_destination: 'stock' }], [
          { id: 100, product_id: 50, order_number: 'OP-1', status: 'draft' },
        ]),
      );
      const result: any = await service.findOne(5);
      expect(result.order_items[0].production_order).toEqual({ id: 100, order_number: 'OP-1', status: 'draft' });
      expect(result.order_items[1].production_order).toBeNull();
      expect(result.production_status).toBe('pending');
      expect(result.production_cancel_suggestion).toBeNull();
    });

    it('completed order with add-ons suggests waste; plain suggests release', async () => {
      mockPrismaService.orders.findFirst.mockResolvedValue(
        base([line(1, 50, { order_item_options: [{ option_name: 'Crema' }] })], [
          { id: 100, product_id: 50, order_number: 'OP-1', status: 'completed' },
        ]),
      );
      let result: any = await service.findOne(5);
      expect(result.production_status).toBe('completed');
      expect(result.production_cancel_suggestion).toBe('waste');

      mockPrismaService.orders.findFirst.mockResolvedValue(
        base([line(1, 50)], [{ id: 100, product_id: 50, order_number: 'OP-1', status: 'completed' }]),
      );
      result = await service.findOne(5);
      expect(result.production_cancel_suggestion).toBe('release');
    });

    it('S6: production_cancel_items lists each finished order with ITS own suggestion (plain: release, with add-ons or a note: waste)', async () => {
      mockPrismaService.orders.findFirst.mockResolvedValue(
        base(
          [
            line(1, 50, { products: { name: 'Torta simple' } }),
            line(2, 51, { notes: 'Feliz cumple', products: { name: 'Torta personalizada' } }),
            line(3, 52, { order_item_options: [{ option_name: 'Crema' }], products: { name: 'Torta con crema' } }),
            line(4, 53, { products: { name: 'Pendiente' } }),
          ],
          [
            { id: 100, product_id: 50, order_number: 'OP-1', status: 'completed' },
            { id: 101, product_id: 51, order_number: 'OP-2', status: 'completed' },
            { id: 102, product_id: 52, order_number: 'OP-3', status: 'partially_completed' },
            { id: 103, product_id: 53, order_number: 'OP-4', status: 'draft' },
          ],
        ),
      );
      const result: any = await service.findOne(5);
      expect(result.production_cancel_items).toEqual([
        { production_order_id: 100, order_number: 'OP-1', product_name: 'Torta simple', suggestion: 'release' },
        { production_order_id: 101, order_number: 'OP-2', product_name: 'Torta personalizada', suggestion: 'waste' },
        { production_order_id: 102, order_number: 'OP-3', product_name: 'Torta con crema', suggestion: 'waste' },
      ]);
      // the previous sale-level field keeps working
      expect(result.production_cancel_suggestion).toBe('waste');
    });

    it('S6: a sale with no finished production order has an empty production_cancel_items', async () => {
      mockPrismaService.orders.findFirst.mockResolvedValue(
        base([line(1, 50)], [{ id: 100, product_id: 50, order_number: 'OP-1', status: 'draft' }]),
      );
      const result: any = await service.findOne(5);
      expect(result.production_cancel_items).toEqual([]);
    });

    it('a partially completed order already produced stock: it suggests a disposition and reports in progress', async () => {
      mockPrismaService.orders.findFirst.mockResolvedValue(
        base([line(1, 50, { order_item_options: [{ option_name: 'Crema' }] })], [
          { id: 100, product_id: 50, order_number: 'OP-1', status: 'partially_completed' },
        ]),
      );
      const result: any = await service.findOne(5);
      expect(result.production_status).toBe('in_progress');
      expect(result.production_cancel_suggestion).toBe('waste');
    });

    it('QUI-995 B2: two variants of one product link to THEIR OWN order, and the sale is not ready until both are completed', async () => {
      mockPrismaService.orders.findFirst.mockResolvedValue(
        base(
          [
            line(1, 50, { product_variant_id: 10 }),
            line(2, 50, { product_variant_id: 11, order_item_options: [{ option_name: 'Crema' }] }),
          ],
          [
            { id: 100, product_id: 50, product_variant_id: 10, order_number: 'OP-1', status: 'completed' },
            { id: 101, product_id: 50, product_variant_id: 11, order_number: 'OP-2', status: 'draft' },
          ],
        ),
      );
      const result: any = await service.findOne(5);
      expect(result.order_items[0].production_order).toEqual({ id: 100, order_number: 'OP-1', status: 'completed' });
      expect(result.order_items[1].production_order).toEqual({ id: 101, order_number: 'OP-2', status: 'draft' });
      expect(result.production_status).toBe('in_progress');
      // only the completed Chocolate line (plain) counts: release, not the Vainilla add-ons' waste
      expect(result.production_cancel_suggestion).toBe('release');
    });

    it('QUI-995 R3: a legacy order (NULL variant) links to the variant line it served and reports completed', async () => {
      mockPrismaService.orders.findFirst.mockResolvedValue(
        base([line(1, 50, { product_variant_id: 10 })], [
          { id: 100, product_id: 50, product_variant_id: null, order_number: 'OP-1', status: 'completed' },
        ]),
      );
      const result: any = await service.findOne(5);
      expect(result.order_items[0].production_order).toEqual({ id: 100, order_number: 'OP-1', status: 'completed' });
      expect(result.production_status).toBe('completed');
    });

    it('QUI-995 B2: all variant orders completed reports completed', async () => {
      mockPrismaService.orders.findFirst.mockResolvedValue(
        base(
          [line(1, 50, { product_variant_id: 10 }), line(2, 50, { product_variant_id: 11 })],
          [
            { id: 100, product_id: 50, product_variant_id: 10, order_number: 'OP-1', status: 'completed' },
            { id: 101, product_id: 50, product_variant_id: 11, order_number: 'OP-2', status: 'completed' },
          ],
        ),
      );
      const result: any = await service.findOne(5);
      expect(result.production_status).toBe('completed');
    });

    it('an order without production lines reports production_status none', async () => {
      mockPrismaService.orders.findFirst.mockResolvedValue(base([], []));
      const result: any = await service.findOne(5);
      expect(result.production_status).toBe('none');
    });

    // S23 — "Enviar a cocina" lives on the sale order detail.
    describe('scheduled kitchen (S23)', () => {
      it('a scheduled order with pending dishes exposes the schedule id and the pending count', async () => {
        mockPrismaService.orders.findFirst.mockResolvedValue({
          ...base([line(1, 50)], []),
          store_id: 1,
          fulfillment_schedule: { id: 31, status: 'scheduled' },
        });
        mockUnscopedPrismaService.order_items.count.mockResolvedValue(2);
        const result: any = await service.findOne(5);
        expect(result.scheduled_kitchen).toEqual({ schedule_id: 31, pending_item_count: 2 });
        expect(mockUnscopedPrismaService.order_items.count).toHaveBeenCalledWith({
          where: kitchenPendingItemsWhere(5, 1),
        });
      });

      it('is null for an order that was not scheduled and does not count anything', async () => {
        mockUnscopedPrismaService.order_items.count.mockClear();
        mockPrismaService.orders.findFirst.mockResolvedValue(base([line(1, 50)], []));
        const result: any = await service.findOne(5);
        expect(result.scheduled_kitchen).toBeNull();
        expect(mockUnscopedPrismaService.order_items.count).not.toHaveBeenCalled();
      });

      it('exposes the schedule window for the detail notice (additive, raw relation hidden)', async () => {
        const start = new Date('2026-12-04T15:00:00.000Z');
        const end = new Date('2026-12-04T16:00:00.000Z');
        mockPrismaService.orders.findFirst.mockResolvedValue({
          ...base([line(1, 50)], []),
          store_id: 1,
          fulfillment_schedule: {
            id: 31,
            status: 'scheduled',
            scheduled_start: start,
            scheduled_end: end,
            fulfillment_type: 'pickup',
          },
        });
        mockUnscopedPrismaService.order_items.count.mockResolvedValue(0);
        const result: any = await service.findOne(5);
        expect(result.scheduled_fulfillment).toEqual({
          id: 31,
          status: 'scheduled',
          scheduled_start: start,
          scheduled_end: end,
          fulfillment_type: 'pickup',
        });
        expect(result.fulfillment_schedule).toBeUndefined();
      });

      it('scheduled_fulfillment is null for an order that was not scheduled', async () => {
        mockPrismaService.orders.findFirst.mockResolvedValue(base([line(1, 50)], []));
        const result: any = await service.findOne(5);
        expect(result.scheduled_fulfillment).toBeNull();
      });

      it('is null once the schedule is no longer sendable (cancelled / delivered)', async () => {
        mockUnscopedPrismaService.order_items.count.mockClear();
        mockPrismaService.orders.findFirst.mockResolvedValue({
          ...base([line(1, 50)], []),
          fulfillment_schedule: { id: 31, status: 'cancelled' },
        });
        const result: any = await service.findOne(5);
        expect(result.scheduled_kitchen).toBeNull();
        expect(mockUnscopedPrismaService.order_items.count).not.toHaveBeenCalled();
      });
    });
  });

  describe('findOne — facturas y pagos por cuenta (división financiera)', () => {
    afterEach(() => jest.restoreAllMocks());

    it('separa invoices (titular) de account_invoices y etiqueta los pagos por cuenta', async () => {
      jest.spyOn(RequestContextService, 'getContext').mockReturnValue({
        store_id: 1,
        organization_id: 1,
        user_id: 1,
        roles: ['owner'],
      } as any);
      mockPrismaService.orders.findFirst.mockResolvedValue({
        id: 60,
        state: 'created',
        payments: [
          { id: 1, state: 'succeeded', financial_account_id: 5 },
          { id: 2, state: 'succeeded', financial_account_id: null },
        ],
        refunds: [],
        order_items: [],
        invoices: [],
      });
      mockPrismaService.order_financial_accounts.findMany.mockResolvedValue([
        { id: 5, label: 'Cuenta 1' },
      ]);
      mockPrismaService.invoices.findMany.mockResolvedValue([
        {
          id: 9,
          invoice_type: 'sales_invoice',
          invoice_number: 'SETT9',
          status: 'draft',
          dian_status: 'not_applicable',
          total_amount: '45.00',
          financial_account_id: 5,
          customer_name: 'Ana',
        },
      ]);

      const result: any = await service.findOne(60);

      // El include del titular filtra las facturas de cuenta.
      const include = mockPrismaService.orders.findFirst.mock.calls.at(-1)![0]
        .include;
      expect(include.invoices.where).toEqual({ financial_account_id: null });
      // La factura de una cuenta no es la del titular.
      expect(result.active_sales_invoice).toBeNull();
      expect(result.account_invoices).toEqual([
        {
          id: 9,
          invoice_number: 'SETT9',
          status: 'draft',
          dian_status: 'not_applicable',
          grand_total: '45.00',
          financial_account_id: 5,
          account_label: 'Cuenta 1',
          customer_name: 'Ana',
        },
      ]);
      expect(result.payments).toMatchObject([
        { id: 1, financial_account_id: 5, financial_account_label: 'Cuenta 1' },
        { id: 2, financial_account_id: null, financial_account_label: null },
      ]);
    });
  });

  describe('findOne — available_actions (order-truth-and-invoice-tz plan, Step 2)', () => {
    let contextSpy: jest.SpyInstance;

    afterEach(() => contextSpy?.mockRestore());

    it('attaches order-level available_actions from the same predicates as getAvailableActions', async () => {
      contextSpy = jest.spyOn(RequestContextService, 'getContext').mockReturnValue({
        store_id: 1,
        organization_id: 1,
        user_id: 1,
        roles: ['owner'],
      } as any);
      mockPrismaService.orders.findFirst.mockResolvedValue({
        id: 50,
        state: 'created',
        delivery_type: 'shipping',
        shipping_method_id: null,
        payment_form: '1',
        grand_total: 100,
        payments: [],
        refunds: [],
        order_items: [],
        order_promotions: [],
        coupon_uses: [],
      });

      const result = await service.findOne(50);

      expect((result as any).available_actions).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ code: 'edit_order', enabled: true }),
          expect.objectContaining({ code: 'pay', enabled: true }),
          expect.objectContaining({ code: 'assign_shipping', enabled: true }),
          expect.objectContaining({ code: 'cancel', enabled: true }),
        ]),
      );
    });

    it('disables edit_order/pay for a financial-split-locked order, still owner', async () => {
      contextSpy = jest.spyOn(RequestContextService, 'getContext').mockReturnValue({
        store_id: 1,
        organization_id: 1,
        user_id: 1,
        roles: ['owner'],
      } as any);
      mockPrismaService.orders.findFirst.mockResolvedValue({
        id: 52,
        state: 'created',
        delivery_type: 'direct_delivery',
        active_financial_split_id: 9,
        grand_total: 100,
        payments: [],
        refunds: [],
        order_items: [],
        order_promotions: [],
        coupon_uses: [],
      });

      const result = await service.findOne(52);
      const actions = (result as any).available_actions as Array<{
        code: string; enabled: boolean; reason?: string;
      }>;

      expect(actions.find((a) => a.code === 'edit_order')).toMatchObject({
        enabled: false,
        reason: 'SPLIT_ACCOUNT_LOCKED',
      });
      expect(actions.find((a) => a.code === 'pay')).toMatchObject({
        enabled: false,
        reason: 'SPLIT_ACCOUNT_LOCKED',
      });
    });

    it('shows only one home-delivery dispatch action on COD detail while payment is pending', async () => {
      contextSpy = jest.spyOn(RequestContextService, 'getContext').mockReturnValue({
        store_id: 1, organization_id: 1, user_id: 1, roles: ['owner'],
      } as any);
      mockPrismaService.orders.findFirst.mockResolvedValue({
        id: 53,
        state: 'pending_payment',
        delivery_type: 'home_delivery',
        shipping_method_id: 9,
        shipping_method: { type: 'own_fleet' },
        payment_form: '1',
        grand_total: 43_000,
        payments: [{ state: 'pending', amount: 43_000 }],
        refunds: [],
        order_items: [{ id: 531, item_type: 'direct', kitchen_ticket_items: [] }],
        order_promotions: [],
        coupon_uses: [],
      });

      const order = await service.findOne(53);
      const actions = (order as any).available_actions as Array<{ code: string }>;
      expect(actions.filter((action) => action.code === 'dispatch_order')).toHaveLength(1);
      expect(actions.some((action) => action.code === 'manual_ship')).toBe(false);
      expect(actions.some((action) => action.code === 'ready_for_pickup')).toBe(false);
    });

    it('does not show legacy tracking/ready actions alongside dispatch on processing home delivery', async () => {
      mockPrismaService.orders.findFirst.mockResolvedValue({
        id: 54,
        state: 'processing',
        delivery_type: 'home_delivery',
        shipping_method_id: 9,
        shipping_method: { type: 'own_fleet' },
        payment_form: '1',
        grand_total: 43_000,
        payments: [{ state: 'succeeded', amount: 43_000 }],
        refunds: [],
        order_items: [{ id: 541, item_type: 'direct', kitchen_ticket_items: [] }],
        order_promotions: [],
        coupon_uses: [],
      });

      const order = await service.findOne(54);
      const codes = ((order as any).available_actions as Array<{ code: string }>).map((action) => action.code);
      expect(codes.filter((code) => code === 'dispatch_order')).toHaveLength(1);
      expect(codes).not.toContain('ship_with_tracking');
      expect(codes).not.toContain('ready_for_pickup');
    });

    it('does not offer dispatch_order on a processing counter (direct_delivery) kitchen order — it can never generate a remisión', async () => {
      mockPrismaService.orders.findFirst.mockResolvedValue({
        id: 55,
        state: 'processing',
        delivery_type: 'direct_delivery',
        shipping_method_id: null,
        payment_form: '1',
        grand_total: 20_000,
        payments: [{ state: 'succeeded', amount: 20_000 }],
        refunds: [],
        order_items: [
          {
            id: 551,
            item_type: 'prepared',
            kitchen_ticket_items: [{ id: 1, status: 'delivered' }],
          },
        ],
        order_promotions: [],
        coupon_uses: [],
      });

      const order = await service.findOne(55);
      const codes = ((order as any).available_actions as Array<{ code: string }>).map((action) => action.code);
      expect(codes).not.toContain('dispatch_order');
      expect(codes).not.toContain('collect_payment');
    });

    describe('QUI-1307 — borrador de $0 por cupón del 100 %', () => {
      const zeroDraft = (id: number) => ({
        id,
        store_id: 1,
        state: 'draft',
        delivery_type: 'direct_delivery',
        shipping_method_id: null,
        payment_form: '1',
        subtotal_amount: 157_000,
        discount_amount: 157_000,
        grand_total: 0,
        payments: [],
        refunds: [],
        order_items: [
          { id: id * 10, item_type: 'direct', delivered_at: new Date('2026-12-18T15:00:00Z'), kitchen_ticket_items: [] },
        ],
        order_promotions: [],
        coupon_uses: [],
      });

      beforeEach(() => {
        mockPrismaService.service_sessions.findFirst.mockReset().mockResolvedValue(null);
      });

      it('ofrece «Finalizar Orden» habilitado y deja «Registrar pago» cerrado', async () => {
        mockPrismaService.orders.findFirst.mockResolvedValue(zeroDraft(56));

        const order = await service.findOne(56);
        const actions = (order as any).available_actions as Array<{ code: string; enabled: boolean }>;

        expect(actions.find((a) => a.code === 'confirm_delivery')).toMatchObject({
          code: 'confirm_delivery',
          label_key: 'ORD_ACTION_CONFIRM_DELIVERY',
          enabled: true,
        });
        expect(actions.find((a) => a.code === 'pay')).toMatchObject({ enabled: false });
      });

      it('la cuenta de una mesa abierta no ofrece «Finalizar Orden»: se cierra desde Mesas', async () => {
        mockPrismaService.orders.findFirst.mockResolvedValue(zeroDraft(57));
        mockPrismaService.table_sessions.findFirst.mockResolvedValue({ id: 7 });

        const order = await service.findOne(57);
        const codes = ((order as any).available_actions as Array<{ code: string }>).map((a) => a.code);

        expect(codes).not.toContain('confirm_delivery');
      });

      it('QUI-1314 — el detalle trae el mismo saldo por cobrar que la fila del listado', async () => {
        mockPrismaService.orders.findFirst.mockResolvedValue({ ...zeroDraft(59), grand_total: 157_000, discount_amount: 0 });

        const order = await service.findOne(59);

        expect((order as any).pending_balance).toBe(157_000);
      });

      it('una orden con saldo no cambia: sin «Finalizar Orden»', async () => {
        mockPrismaService.orders.findFirst.mockResolvedValue({ ...zeroDraft(58), grand_total: 157_000, discount_amount: 0 });

        const order = await service.findOne(58);
        const codes = ((order as any).available_actions as Array<{ code: string }>).map((a) => a.code);

        expect(codes).not.toContain('confirm_delivery');
        expect(mockPrismaService.service_sessions.findFirst).not.toHaveBeenCalled();
      });
    });

    it('attaches item-level available_actions (deliver/cancel/reverse_delivered/resend) per order item', async () => {
      mockPrismaService.orders.findFirst.mockResolvedValue({
        id: 51,
        state: 'processing',
        delivery_type: 'direct_delivery',
        payments: [],
        refunds: [],
        order_items: [
          {
            id: 510,
            product_id: null,
            unit_price: 10,
            quantity: 1,
            total_price: 10,
            item_type: 'prepared',
            delivered_at: null,
            kitchen_ticket_items: [{ status: 'ready' }],
            products: {},
          },
        ],
        order_promotions: [],
        coupon_uses: [],
      });

      const result = await service.findOne(51);
      const item = (result as any).order_items[0];

      expect(item.available_actions).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ code: 'deliver', enabled: true }),
          expect.objectContaining({ code: 'cancel', enabled: true }),
          expect.objectContaining({ code: 'reverse_delivered', enabled: false }),
        ]),
      );
    });

    // QUI-1210 — el detalle oculta «Cancelar ítem» con la misma regla del servidor.
    it.each([
      ['crédito con abono en caja', '2', 20, [{ state: 'succeeded', amount: 20, withheld_amount: 0 }], false],
      ['crédito con abono de Cuentas por Cobrar', '2', 20, [], false],
      ['crédito sin abono', '2', 0, [], true],
      ['contado con pago que cabe', '1', 20, [{ state: 'succeeded', amount: 20, withheld_amount: 0 }], true],
    ])('cancelar ítem en %s', async (_label, payment_form, total_paid, payments, enabled) => {
      mockPrismaService.orders.findFirst.mockResolvedValue({
        id: 57, state: 'processing', delivery_type: 'direct_delivery', grand_total: 100,
        payment_form, total_paid, payments, refunds: [], order_promotions: [], coupon_uses: [],
        order_items: [{
          id: 571, item_type: 'physical', quantity: 1, total_price: 30, delivered_at: null,
          products: { product_type: 'physical' }, kitchen_ticket_items: [],
        }],
      });

      const order = await service.findOne(57);
      const cancel = (order as any).order_items[0].available_actions.find((a: any) => a.code === 'cancel');
      expect(cancel).toEqual(
        enabled
          ? { code: 'cancel', enabled: true }
          : { code: 'cancel', enabled: false, reason: 'ORD_ITEM_CANCEL_CREDIT_PAID_001' },
      );
    });

    // QUI-1210 — «Reversar entrega» sigue la misma regla (un abono de CxC no deja fila de pago).
    it.each([
      ['crédito con abono de Cuentas por Cobrar', '2', 20, false],
      ['crédito sin abono', '2', 0, true],
      ['contado sin cobrar', '1', 0, true],
    ])('reversar entrega en %s', async (_label, payment_form, total_paid, enabled) => {
      mockPrismaService.orders.findFirst.mockResolvedValue({
        id: 58, state: 'processing', delivery_type: 'direct_delivery', grand_total: 100,
        payment_form, total_paid, payments: [], refunds: [], order_promotions: [], coupon_uses: [],
        order_items: [{
          id: 581, item_type: 'physical', quantity: 1, total_price: 30, delivered_at: new Date(),
          products: { product_type: 'physical' }, kitchen_ticket_items: [],
        }],
      });

      const order = await service.findOne(58);
      const reverse = (order as any).order_items[0].available_actions.find(
        (a: any) => a.code === 'reverse_delivered',
      );
      expect(reverse).toEqual(
        enabled
          ? { code: 'reverse_delivered', enabled: true }
          : { code: 'reverse_delivered', enabled: false, reason: 'ORD_ITEM_CANCEL_CREDIT_PAID_001' },
      );
    });

    // QUI-1440 — un anticipo sin consumir no paga la cuenta abierta; uno ya reconocido sí.
    it.each([
      ['sin consumir', [], true],
      ['ya reconocido', [{ payment_id: 71 }], false],
    ])('cuenta en draft con un anticipo %s que supera el total', async (_label, applied, enabled) => {
      mockPrismaService.service_deposits.findMany.mockResolvedValueOnce(applied);
      mockPrismaService.orders.findFirst.mockResolvedValue({
        id: 59, state: 'draft', delivery_type: 'direct_delivery', grand_total: 80_000,
        payment_form: '1', total_paid: 100_000, refunds: [], order_promotions: [], coupon_uses: [],
        payments: [{ id: 71, state: 'succeeded', amount: 100_000, withheld_amount: 0, transaction_id: 'SVC-3-ADVANCE-1' }],
        order_items: [{
          id: 591, item_type: 'physical', quantity: 1, total_price: 20_000, delivered_at: new Date(),
          products: { product_type: 'physical' }, kitchen_ticket_items: [],
        }],
      });

      const order: any = await service.findOne(59);
      expect(order.order_items[0].available_actions.find((a: any) => a.code === 'reverse_delivered')).toEqual(
        enabled
          ? { code: 'reverse_delivered', enabled: true }
          : { code: 'reverse_delivered', enabled: false, reason: 'ORD_ITEM_CANCEL_PAID_001' },
      );
      // La cuenta abierta sigue sin ofrecer reembolso.
      expect(order.available_actions.some((a: any) => a.code === 'refund' && a.enabled)).toBe(false);
    });

    it('does not advertise item delivery for a physical line with a prepared product pending in KDS', async () => {
      mockPrismaService.orders.findFirst.mockResolvedValue({
        id: 55, state: 'pending_payment', delivery_type: 'home_delivery',
        payments: [], refunds: [], order_promotions: [], coupon_uses: [],
        order_items: [{
          id: 551, item_type: 'physical', skip_kds: false, delivered_at: null,
          products: { product_type: 'prepared' },
          kitchen_ticket_items: [{ status: 'pending' }],
        }],
      });

      const order = await service.findOne(55);
      expect((order as any).order_items[0].available_actions).toEqual(
        expect.arrayContaining([expect.objectContaining({ code: 'deliver', enabled: false })]),
      );
    });

    // QUI-1063 — orden de una reserva de hotel: «Anticipos recibidos» no
    // duplica el anticipo con el débito `applied` del check-in ni muestra la
    // penalidad retenida como recibida; y «Reactivar» sale deshabilitado.
    it('QUI-1063 — splits the deposit ledger and locks reactivate on a hotel-reservation order', async () => {
      contextSpy = jest.spyOn(RequestContextService, 'getContext').mockReturnValue({
        store_id: 1, organization_id: 1, user_id: 1, roles: ['owner'],
      } as any);
      mockPrismaService.orders.findFirst.mockResolvedValue({
        id: 60, state: 'cancelled', payments: [], refunds: [], order_items: [],
        order_promotions: [], coupon_uses: [],
        grand_total: '450000.00', total_paid: '200000.00',
        lodging_folio: {
          id: 40, status: 'open', reservation_id: 77,
          reservation: {
            reservation_number: 'RES-77', status: 'cancelled',
            arrival_date: '2026-12-01T00:00:00.000Z', departure_date: '2026-12-03T00:00:00.000Z',
            total_amount: 400000,
            deposits: [
              { id: 1, kind: 'received', status: 'completed', amount: 200000, method: 'cash', created_at: null },
              { id: 2, kind: 'applied', status: 'completed', amount: 200000, method: null, created_at: null },
              { id: 3, kind: 'retained', status: 'completed', amount: 50000, method: null, created_at: null },
            ],
          },
        },
      });

      const result: any = await service.findOne(60);
      const reservation = result.lodging_folio.reservation;

      expect(reservation.deposits).toEqual([
        expect.objectContaining({ id: 1, method_label: 'Efectivo', status_label: null }),
      ]);
      expect(reservation.deposit_movements).toEqual([
        expect.objectContaining({ id: 2, method_label: 'Aplicado a la cuenta' }),
        expect.objectContaining({ id: 3, method_label: 'Retenido por penalidad' }),
      ]);
      // Resumen calculado con TODAS las filas, antes del split: `applied` y
      // `retained` cuentan aunque `deposits` quede solo con `received`; la
      // orden cancelada no tiene saldo pendiente.
      expect(reservation.deposit_summary).toEqual({
        received: '200000.00',
        applied: '200000.00',
        retained: '50000.00',
        available: '0.00',
        pending_balance: '0.00',
      });
      // Defensa en profundidad: el libro de anticipos se ancla a la tienda.
      const depositsQuery =
        mockPrismaService.orders.findFirst.mock.calls.at(-1)[0].include.lodging_folio.select
          .reservation.select.deposits;
      expect(depositsQuery.where).toEqual({ store_id: 1 });
      expect(depositsQuery.select.payment_id).toBe(true);
      expect(result.available_actions.find((a: any) => a.code === 'reactivate')).toMatchObject({
        enabled: false, reason: 'ORD_RESERVATION_LOCKED_001',
      });
    });
  });

  /**
   * order-truth-and-invoice-tz plan, Step 7 — `getTimeline` lee `order_events`
   * cuando existen y cae al `audit_logs` legacy cuando no. `orderHistoryService`
   * es `@Optional()` en el constructor real (para no romper `new OrdersService`
   * en otros specs), así que aquí se asigna directo sobre la instancia con un
   * mock mínimo — no hace falta reconstruir el TestingModule completo.
   */
  describe('getTimeline — order_events con fallback legacy (order-truth-and-invoice-tz plan, Step 7)', () => {
    const baseOrder = {
      id: 700,
      state: 'created',
      delivery_type: 'direct_delivery',
      payments: [],
      refunds: [],
      order_items: [],
      order_promotions: [],
      coupon_uses: [],
    };

    beforeEach(() => {
      mockPrismaService.orders.findFirst.mockResolvedValue(baseOrder);
    });

    it('returns legacy:false with events mapped only from order_events when the order has any', async () => {
      const listForOrder = jest.fn().mockResolvedValue([
        {
          id: 0,
          event_type: 'order_created',
          from_state: null,
          to_state: 'created',
          actor_user_id: 5,
          actor_source: 'http',
          payment_id: null,
          order_item_id: null,
          amount: null,
          payload: { channel: 'pos' },
          created_at: new Date('2026-01-01T09:59:00Z'),
          users: { id: 5, first_name: 'Ana', last_name: 'Lopez' },
        },
        {
          id: 1,
          event_type: 'state_changed',
          from_state: 'created',
          to_state: 'processing',
          actor_user_id: 5,
          actor_source: 'http',
          payment_id: null,
          order_item_id: null,
          amount: null,
          payload: null,
          created_at: new Date('2026-01-01T10:00:00Z'),
          users: { id: 5, first_name: 'Ana', last_name: 'Lopez' },
        },
        {
          id: 2,
          event_type: 'payment_registered',
          from_state: null,
          to_state: null,
          actor_user_id: null,
          actor_source: 'webhook',
          payment_id: 33,
          order_item_id: null,
          amount: '50000',
          payload: { method: 'card' },
          created_at: new Date('2026-01-01T10:05:00Z'),
          users: null,
        },
      ]);
      (service as any).orderHistoryService = {
        listForOrder,
        findLatestForced: jest.fn().mockResolvedValue(null),
      };

      const result = await service.getTimeline(700);

      expect(listForOrder).toHaveBeenCalledWith(700);
      expect(mockPrismaService.audit_logs.findMany).not.toHaveBeenCalled();
      expect(result.legacy).toBe(false);
      expect(result.events).toEqual([
        expect.objectContaining({ id: 0, event_type: 'order_created' }),
        expect.objectContaining({
          id: 1,
          event_type: 'state_changed',
          from_state: 'created',
          to_state: 'processing',
          actor: { user_id: 5, name: 'Ana Lopez', type: null },
          actor_source: 'http',
        }),
        expect.objectContaining({
          id: 2,
          event_type: 'payment_registered',
          actor: null,
          actor_source: 'webhook',
          payment_id: 33,
          amount: '50000',
          payload: { method: 'card' },
        }),
      ]);
    });

    it('el actor sale de la etiqueta congelada (actor_label) aunque el usuario se renombre o se borre', async () => {
      const event = (over: Record<string, unknown>) => ({
        event_type: 'state_changed', from_state: 'created', to_state: 'processing',
        actor_source: 'http', payment_id: null, order_item_id: null, amount: null,
        payload: null, created_at: new Date('2026-01-01T10:00:00Z'), ...over,
      });
      (service as any).orderHistoryService = {
        listForOrder: jest.fn().mockResolvedValue([
          event({ id: 0, event_type: 'order_created', to_state: 'created', from_state: null,
            actor_user_id: 5, actor_label: 'Ana Lopez', actor_type: 'user',
            users: { id: 5, first_name: 'Ana María', last_name: 'Gómez' } }),
          event({ id: 1, actor_user_id: null, actor_label: 'Luis Cliente', actor_type: 'customer', users: null }),
          event({ id: 2, actor_user_id: null, actor_label: null, actor_type: 'system', actor_source: 'webhook', users: null }),
        ]),
        findLatestForced: jest.fn().mockResolvedValue(null),
      };

      const result = await service.getTimeline(700);

      expect(result.events).toEqual([
        expect.objectContaining({ id: 0, actor: { user_id: 5, name: 'Ana Lopez', type: 'user' }, actor_type: 'user' }),
        expect.objectContaining({ id: 1, actor: { user_id: null, name: 'Luis Cliente', type: 'customer' }, actor_type: 'customer' }),
        expect.objectContaining({ id: 2, actor: null, actor_type: 'system' }),
      ]);
    });

    it('prepends prior audit_logs for an order older than the immutable history (no order_created)', async () => {
      const firstEventAt = new Date('2026-01-01T10:00:00Z');
      const listForOrder = jest.fn().mockResolvedValue([
        {
          id: 1,
          event_type: 'order_updated',
          from_state: null,
          to_state: null,
          actor_user_id: 5,
          actor_source: 'http',
          payment_id: null,
          order_item_id: null,
          amount: null,
          payload: { changes: [] },
          created_at: firstEventAt,
          users: { id: 5, first_name: 'Ana', last_name: 'Lopez' },
        },
      ]);
      (service as any).orderHistoryService = {
        listForOrder,
        findLatestForced: jest.fn().mockResolvedValue(null),
      };
      mockPrismaService.audit_logs.findMany.mockResolvedValue([
        {
          id: 21,
          action: 'UPDATE',
          old_values: { state: 'created' },
          new_values: { state: 'processing' },
          users: null,
          created_at: new Date('2025-06-01T00:00:00Z'),
        },
        {
          id: 20,
          action: 'CREATE',
          old_values: null,
          new_values: { state: 'created' },
          users: { id: 7, first_name: 'Luis', last_name: null },
          created_at: new Date('2025-05-01T00:00:00Z'),
        },
      ]);

      const result = await service.getTimeline(700);

      expect(mockPrismaService.audit_logs.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            resource: 'orders',
            resource_id: 700,
            created_at: { lt: firstEventAt },
          }),
        }),
      );
      expect(result.legacy).toBe(false);
      expect(result.events).toEqual([
        expect.objectContaining({
          id: 'audit-log-20',
          event_type: 'legacy_audit',
          to_state: 'created',
          actor: { user_id: 7, name: 'Luis' },
          actor_source: 'http',
          payload: {
            audit_log: {
              action: 'CREATE',
              old_values: null,
              new_values: { state: 'created' },
            },
          },
        }),
        expect.objectContaining({
          id: 'audit-log-21',
          event_type: 'legacy_audit',
          from_state: 'created',
          to_state: 'processing',
          actor: null,
          actor_source: 'system',
        }),
        expect.objectContaining({ id: 1, event_type: 'order_updated' }),
      ]);
    });

    it('falls back to legacy audit_logs output (unchanged) when the order has no order_events', async () => {
      const listForOrder = jest.fn().mockResolvedValue([]);
      (service as any).orderHistoryService = {
        listForOrder,
        findLatestForced: jest.fn().mockResolvedValue(null),
      };
      const legacyLogs = [
        {
          id: 10,
          action: 'UPDATE',
          resource: 'orders',
          resource_id: 700,
          users: null,
          created_at: new Date('2025-01-01T00:00:00Z'),
        },
      ];
      mockPrismaService.audit_logs.findMany.mockResolvedValue(legacyLogs);

      const result = await service.getTimeline(700);

      expect(listForOrder).toHaveBeenCalledWith(700);
      expect(mockPrismaService.audit_logs.findMany).toHaveBeenCalled();
      expect(result.legacy).toBe(true);
      expect(result.events).toBe(legacyLogs);
    });

    it('QUI-1396 — no arma el detalle completo y ancla la lectura a la tienda', async () => {
      const ctx = jest.spyOn(RequestContextService, 'getContext').mockReturnValue({
        store_id: 1, organization_id: 1, user_id: 1, roles: ['owner'],
      } as any);
      const findOne = jest.spyOn(service, 'findOne');
      (service as any).orderHistoryService = { listForOrder: jest.fn().mockResolvedValue([]) };
      mockPrismaService.audit_logs.findMany.mockResolvedValue([]);

      await service.getTimeline(700);

      expect(findOne).not.toHaveBeenCalled();
      const args = mockPrismaService.orders.findFirst.mock.calls.at(-1)![0];
      expect(args.where).toEqual({ id: 700, store_id: 1 });
      expect(Object.keys(args.select)).toEqual(['id', 'lodging_folio']);
      expect(
        args.select.lodging_folio.select.reservation.select.deposits.where,
      ).toEqual({ store_id: 1 });
      findOne.mockRestore();
      ctx.mockRestore();
    });

    it('QUI-1396 — una orden que no es de la tienda se rechaza igual que en el detalle', async () => {
      (service as any).orderHistoryService = {
        listForOrder: jest.fn().mockResolvedValue([{ id: 1, event_type: 'order_created' }]),
      };
      mockPrismaService.orders.findFirst.mockResolvedValue(null);
      await expect(service.getTimeline(404)).rejects.toMatchObject({
        errorCode: 'ORD_FIND_001',
      });
    });

    it('falls back to legacy when OrderHistoryService did not resolve (@Optional with no DI provider)', async () => {
      (service as any).orderHistoryService = undefined;
      const legacyLogs = [
        {
          id: 11,
          action: 'CREATE',
          resource: 'orders',
          resource_id: 700,
          users: null,
          created_at: new Date('2025-01-01T00:00:00Z'),
        },
      ];
      mockPrismaService.audit_logs.findMany.mockResolvedValue(legacyLogs);

      const result = await service.getTimeline(700);

      expect(result.legacy).toBe(true);
      expect(result.events).toBe(legacyLogs);
    });
  });

  /**
   * QUI-557 — El vector de corrupción que hacía reaparecer el ticket.
   *
   * `UpdateOrderDto extends PartialType(CreateOrderDto)` reexpone `state`, así
   * que un `PATCH /store/orders/:id {"state":...}` escribía el estado en crudo:
   * con `cancelled` la orden quedaba cancelada pero sus `stock_reservations`
   * seguían activas restando de `quantity_available`, y la siguiente remisión
   * reportaba "sin stock" con las existencias intactas. Con `shipped` el daño
   * era el simétrico: sin emitir `order.shipped`, la reserva original de una
   * orden de alcance ORGANIZATION nunca se consumía.
   *
   * `OrdersService.update` delega ahora TODO cambio de estado en
   * `forceOrderState`. La invariante que fijan estos tests: `state` no llega
   * jamás al `prisma.orders.update` de este método.
   */
  /**
   * C.8 — F-006 (major): 1º de los 3 sitios que el hallazgo nombra
   * (`create` `:509`, editor, `updateOrderItems`). Antes, `create` escribía
   * `final_unit_price: item.final_unit_price ?? item.unit_price` — sin
   * override explícito del cliente, el bruto quedaba degradado al NETO.
   * Ahora deriva el bruto server-side con `resolveFinalUnitPriceServerSide`
   * (mismas tasas de catálogo que ya resuelve para `order_item_taxes`).
   */
  describe('create — E.3 delivery type and channel', () => {
    let contextSpy: jest.SpyInstance;
    const makeDto = (extra: Record<string, unknown> = {}) => ({
      order_number: 'ORD-E3-1',
      subtotal: 100,
      total_amount: 100,
      skip_schedule_validation: true,
      items: [{ product_name: 'Custom item', quantity: 1, unit_price: 100, total_price: 100 }],
      ...extra,
    }) as CreateOrderDto;

    beforeEach(() => {
      contextSpy = jest.spyOn(RequestContextService, 'getContext').mockReturnValue({
        store_id: 1, organization_id: 1, user_id: 99, request_id: 'req-e3',
      } as any);
      mockPrismaService.orders.create.mockReset().mockImplementation(async ({ data }: any) => ({
        id: 930,
        store_id: 1,
        order_number: data.order_number,
        delivery_type: data.delivery_type ?? order_delivery_type_enum.direct_delivery,
        channel: data.channel ?? order_channel_enum.pos,
        state: data.state,
        grand_total: data.grand_total,
        currency: data.currency,
        order_items: [{ product_id: null, product_variant_id: null, quantity: 1, products: null }],
      }));
    });

    afterEach(() => contextSpy.mockRestore());

    it('rejects an insufficient tracked line before creating the order', async () => {
      mockPrismaService.products.findMany.mockResolvedValue([{ id: 51, price_unit_quantity: null, product_tax_assignments: [] }] as any);
      mockPrismaService.products.findUnique.mockResolvedValue({
        id: 51, name: 'MODELO', product_type: 'physical', product_variants: [],
      } as any);
      const shortage = new VendixHttpException(
        ErrorCodes.INV_STOCK_INSUFFICIENT_LINES,
        'MODELO sin existencias',
        { items: [{ product_id: 51, product_variant_id: null, product_name: 'MODELO', kind: 'product', requested: 2, available: 0 }] },
      );
      mockStockValidator.assertLinesAvailable.mockRejectedValueOnce(shortage);

      await expect(service.create(makeDto({
        items: [{ product_id: 51, product_name: 'MODELO', quantity: 2, unit_price: 100, total_price: 200 }],
      }), { id: 99 })).rejects.toMatchObject({
        errorCode: 'INV_STOCK_INSUFFICIENT_LINES',
      });
      expect(mockStockValidator.assertLinesAvailable).toHaveBeenCalledWith(
        [expect.objectContaining({ product_id: 51, quantity: 2 })],
        expect.objectContaining({ tx: mockPrismaService }),
      );
      expect(mockPrismaService.orders.create).not.toHaveBeenCalled();
      expect(mockStockLevelManager.reserveStock).not.toHaveBeenCalled();
    });

    describe('QUI-999 — destino de la línea', () => {
      const dish = (over: Record<string, unknown> = {}) => ({
        id: 51, price_unit_quantity: null, product_tax_assignments: [],
        product_type: 'prepared', is_batch_produced: true, track_inventory: true,
        _count: { recipes: 1 }, ...over,
      });
      const dto = () => makeDto({
        items: [{ product_id: 51, product_name: 'Torta', quantity: 1, unit_price: 100, total_price: 100 }],
      });
      const arrange = (industries: string[], stock: number, over: Record<string, unknown> = {}) => {
        mockPrismaService.products.findMany.mockResolvedValue([dish(over)] as any);
        mockPrismaService.products.findUnique.mockResolvedValue({
          id: 51, name: 'Torta', product_type: 'prepared', product_variants: [],
        } as any);
        mockPrismaService.stores.findUnique.mockResolvedValue({ industries } as any);
        (mockPrismaService as any).stock_levels = {
          findMany: jest.fn().mockResolvedValue(
            stock > 0 ? [{ product_id: 51, product_variant_id: null, quantity_available: stock }] : [],
          ),
        };
      };
      const lineData = () =>
        mockPrismaService.orders.create.mock.calls[0][0].data.order_items.create[0];

      afterEach(() => {
        mockPrismaService.stores.findUnique.mockReset();
        delete (mockPrismaService as any).stock_levels;
      });

      it('producible sin stock: persiste production, skip_kds=true y no exige ni reserva stock propio', async () => {
        arrange(['restaurant'], 0);
        await service.create(dto(), { id: 99 });
        expect(lineData()).toMatchObject({ fulfillment_destination: 'production', skip_kds: true });
        expect(mockStockLevelManager.reserveStock).not.toHaveBeenCalled();
        expect(mockStockValidator.assertLinesAvailable).not.toHaveBeenCalledWith(
          expect.arrayContaining([expect.objectContaining({ product_id: 51 })]),
          expect.anything(),
        );
      });

      it('producible con stock: persiste stock y skip_kds=true', async () => {
        arrange(['restaurant'], 4);
        await service.create(dto(), { id: 99 });
        expect(lineData()).toMatchObject({ fulfillment_destination: 'stock', skip_kds: true });
      });

      it('plato no producible: persiste kds y skip_kds=false', async () => {
        arrange(['restaurant'], 0, { is_batch_produced: false });
        await service.create(dto(), { id: 99 });
        expect(lineData()).toMatchObject({ fulfillment_destination: 'kds', skip_kds: false });
      });

      it('tienda no restaurante: no escribe destino (comportamiento previo)', async () => {
        arrange([], 0);
        await service.create(dto(), { id: 99 });
        expect(lineData()).not.toHaveProperty('fulfillment_destination');
      });
    });

    it('reserves a tracked line strictly in the same transaction as create', async () => {
      mockPrismaService.products.findMany.mockResolvedValue([{ id: 51, price_unit_quantity: null, product_tax_assignments: [] }] as any);
      mockPrismaService.products.findUnique.mockResolvedValue({
        id: 51, name: 'MODELO', product_type: 'physical', product_variants: [],
      } as any);
      mockPrismaService.orders.create.mockResolvedValueOnce({
        id: 930, store_id: 1, order_number: 'ORD-E3-1', grand_total: 100,
        currency: 'COP', order_items: [{
          product_id: 51, product_variant_id: null, product_name: 'MODELO',
          item_type: 'physical', quantity: 1, stock_units_consumed: null,
          products: { track_inventory: true }, product_variants: null,
        }],
      } as any);

      await service.create(makeDto({
        items: [{ product_id: 51, product_name: 'MODELO', quantity: 1, unit_price: 100, total_price: 100 }],
      }), { id: 99 });

      expect(mockStockLevelManager.reserveStock).toHaveBeenCalledWith(
        51, undefined, 1, 1, 'order', 930, 99,
        true, mockPrismaService, undefined, false, undefined, false,
      );
    });

    it('reserves split stock across two sellable locations in one transaction', async () => {
      mockPrismaService.products.findMany.mockResolvedValue([{ id: 51, price_unit_quantity: null, product_tax_assignments: [] }] as any);
      mockPrismaService.products.findUnique.mockResolvedValue({
        id: 51, name: 'MODELO', product_type: 'physical', product_variants: [],
      } as any);
      mockPrismaService.orders.create.mockResolvedValueOnce({
        id: 931, store_id: 1, order_number: 'ORD-E3-1', grand_total: 200,
        currency: 'COP', order_items: [{
          product_id: 51, product_variant_id: null, product_name: 'MODELO',
          item_type: 'physical', quantity: 2, stock_units_consumed: null,
          products: { track_inventory: true }, product_variants: null,
        }],
      } as any);
      mockSellableStockAllocator.allocateForLine.mockResolvedValueOnce({
        slices: [{ location_id: 1, quantity: 1 }, { location_id: 2, quantity: 1 }],
        allocated: 2, available: 2, shortfall: 0,
      });

      await service.create(makeDto({
        items: [{ product_id: 51, product_name: 'MODELO', quantity: 2, unit_price: 100, total_price: 200 }],
      }), { id: 99 });

      expect(mockStockLevelManager.reserveStock).toHaveBeenCalledTimes(2);
      expect(mockStockLevelManager.reserveStock).toHaveBeenNthCalledWith(1,
        51, undefined, 1, 1, 'order', 931, 99, true, mockPrismaService,
        undefined, false, undefined, false,
      );
      expect(mockStockLevelManager.reserveStock).toHaveBeenNthCalledWith(2,
        51, undefined, 2, 1, 'order', 931, 99, true, mockPrismaService,
        undefined, false, undefined, false,
      );
    });

    it('uses catalog prepared type even if the client claims physical', async () => {
      mockPrismaService.products.findMany.mockResolvedValue([{ id: 52, price_unit_quantity: null, product_tax_assignments: [] }] as any);
      mockPrismaService.products.findUnique.mockResolvedValue({
        id: 52, name: 'Plato', product_type: 'prepared', product_variants: [],
      } as any);

      await service.create(makeDto({
        items: [{ product_id: 52, product_name: 'Plato', item_type: 'physical', quantity: 1, unit_price: 100, total_price: 100 }],
      }), { id: 99 });

      expect(mockPrismaService.orders.create.mock.calls[0][0].data.order_items.create[0].item_type).toBe('prepared');
      expect(mockStockValidator.assertLinesAvailable).toHaveBeenCalledWith([], expect.anything());
      expect(mockStockLevelManager.reserveStock).not.toHaveBeenCalled();
    });

    it('persists dine_in and whatsapp instead of falling through to schema defaults', async () => {
      const order = await service.create(makeDto({ delivery_type: order_delivery_type_enum.dine_in, channel: order_channel_enum.whatsapp }), { id: 99 });
      expect(order).toMatchObject({ delivery_type: order_delivery_type_enum.dine_in, channel: order_channel_enum.whatsapp, state: order_state_enum.created });
      expect(mockPrismaService.orders.create.mock.calls[0][0].data).toMatchObject({ delivery_type: order_delivery_type_enum.dine_in, channel: order_channel_enum.whatsapp });
    });

    it('writes explicit direct_delivery/pos defaults and never pickup when omitted', async () => {
      const order = await service.create(makeDto(), { id: 99 });
      expect(order).toMatchObject({ delivery_type: order_delivery_type_enum.direct_delivery, channel: order_channel_enum.pos });
      expect(mockPrismaService.orders.create.mock.calls[0][0].data).toMatchObject({ delivery_type: order_delivery_type_enum.direct_delivery, channel: order_channel_enum.pos });
    });

    it('keeps home_delivery + prepared in pending_delivery', async () => {
      const dto = makeDto({ delivery_type: order_delivery_type_enum.home_delivery });
      dto.items[0].product_type = 'prepared';
      const order = await service.create(dto, { id: 99 });
      expect(order).toMatchObject({ delivery_type: order_delivery_type_enum.home_delivery, state: order_state_enum.pending_delivery });
    });

    it('accepts every schema channel and rejects an invalid channel and unknown field through DTO validation', () => {
      for (const channel of Object.values(order_channel_enum)) {
        const dto = plainToInstance(CreateOrderDto, makeDto({ channel }));
        expect(validateSync(dto, { whitelist: true, forbidNonWhitelisted: true })).toEqual([]);
      }
      for (const extra of [{ channel: 'telegram' }, { canal: 'pos' }, { delivery_type: 'takeaway' }]) {
        const dto = plainToInstance(CreateOrderDto, makeDto(extra));
        expect(validateSync(dto, { whitelist: true, forbidNonWhitelisted: true }).length).toBeGreaterThan(0);
      }
    });
  });

  describe('create — F-006 final_unit_price server-side (C.8)', () => {
    const contextSpy = () =>
      jest.spyOn(RequestContextService, 'getContext').mockReturnValue({
        store_id: 1,
        organization_id: 1,
        is_super_admin: false,
        is_owner: false,
        user_id: 99,
        request_id: 'req-test-create-001',
      } as any);

    it('deriva final_unit_price del catálogo (19%) cuando el DTO NO manda override', async () => {
      const spy = contextSpy();
      try {
        // Un solo mock de `products.findUnique` sirve tanto para
        // `assertVariantRequiredForPrepared` (id/name/product_type/variants)
        // como para `resolveCostPrice` (cost_price): mismo objeto, más
        // campos de los que cada caller lee.
        mockPrismaService.products.findUnique.mockResolvedValue({
          id: 1,
          name: 'Test product',
          product_type: 'simple',
          product_variants: [],
          cost_price: 50,
        } as any);
        // Igual que arriba: sirve para `normalizePriceUnitLines`
        // (price_unit_quantity) y para `resolveLineTaxesForOrder`
        // (product_tax_assignments) — misma tasa 19% exclusiva que el resto
        // de las specs de C.8 usan como canon.
        mockPrismaService.products.findMany.mockResolvedValue([
          {
            id: 1,
            price_unit_quantity: 1,
            product_tax_assignments: [
              {
                is_inclusive: false,
                tax_categories: {
                  tax_type: 'iva',
                  tax_rates: [
                    {
                      id: 10,
                      name: 'IVA 19%',
                      rate: 0.19,
                      is_compound: false,
                      is_inclusive: false,
                      priority: 1,
                    },
                  ],
                },
              },
            ],
          },
        ] as any);
        const createdOrder = {
          id: 900,
          store_id: 1,
          order_number: 'ORD-TEST-0001',
          grand_total: 119,
          currency: 'COP',
          order_items: [
            {
              product_id: 1,
              product_variant_id: null,
              quantity: 1,
              stock_units_consumed: null,
              products: { track_inventory: false },
            },
          ],
        };
        mockPrismaService.orders.create.mockResolvedValue(createdOrder as any);

        const dto = {
          order_number: 'ORD-TEST-0001',
          subtotal: 100,
          tax_amount: 19,
          total_amount: 119,
          skip_schedule_validation: true,
          items: [
            {
              product_id: 1,
              product_name: 'Test product',
              quantity: 1,
              unit_price: 100,
              total_price: 100,
              tax_amount_item: 19,
              tax_rate: 0.19,
              // Sin `final_unit_price`: es justo el caso que F-006 cierra.
            },
          ],
        } as any;

        await service.create(dto, { id: 99 });

        expect(mockPrismaService.orders.create).toHaveBeenCalledTimes(1);
        const writtenItems = (
          mockPrismaService.orders.create.mock.calls[0][0] as any
        ).data.order_items.create;
        expect(writtenItems).toHaveLength(1);
        // 100 NETO × 1.19 = 119 BRUTO — antes de este fix, quedaba en 100
        // (degradado al NETO por `?? item.unit_price`).
        expect(Number(writtenItems[0].final_unit_price)).toBeCloseTo(119, 2);
      } finally {
        spy.mockRestore();
      }
    });

    it('honra el override explícito del carril de órdenes cuando el DTO SÍ manda final_unit_price', async () => {
      const spy = contextSpy();
      try {
        mockPrismaService.products.findUnique.mockResolvedValue({
          id: 1,
          name: 'Test product',
          product_type: 'simple',
          product_variants: [],
          cost_price: 50,
        } as any);
        mockPrismaService.products.findMany.mockResolvedValue([
          { id: 1, price_unit_quantity: 1, product_tax_assignments: [] },
        ] as any);
        const createdOrder = {
          id: 901,
          store_id: 1,
          order_number: 'ORD-TEST-0002',
          grand_total: 150,
          currency: 'COP',
          order_items: [
            {
              product_id: 1,
              product_variant_id: null,
              quantity: 1,
              stock_units_consumed: null,
              products: { track_inventory: false },
            },
          ],
        };
        mockPrismaService.orders.create.mockResolvedValue(createdOrder as any);

        const dto = {
          order_number: 'ORD-TEST-0002',
          subtotal: 100,
          tax_amount: 0,
          total_amount: 150,
          skip_schedule_validation: true,
          items: [
            {
              product_id: 1,
              product_name: 'Test product',
              quantity: 1,
              unit_price: 100,
              total_price: 100,
              tax_amount_item: 0,
              tax_rate: 0,
              final_unit_price: 150, // Override explícito del carril de órdenes.
            },
          ],
        } as any;

        await service.create(dto, { id: 99 });

        const writtenItems = (
          mockPrismaService.orders.create.mock.calls[0][0] as any
        ).data.order_items.create;
        expect(Number(writtenItems[0].final_unit_price)).toBe(150);
      } finally {
        spy.mockRestore();
      }
    });

    /**
     * QUI-1158 r2 (P2-2): `POST /store/orders` (the controller passes
     * `enforcePriceOverridePermission`) checks a declared edited price with the same rule as
     * the POS charge. Catalog: 100 without taxes.
     */
    describe('QUI-1158 r2: precio editado declarado en POST /store/orders', () => {
      const arrangeCatalog = (allowOverride: boolean, permissions: string[]) => {
        const spy = jest.spyOn(RequestContextService, 'getContext').mockReturnValue({
          store_id: 1,
          organization_id: 1,
          is_super_admin: false,
          is_owner: false,
          user_id: 55,
          roles: ['cashier'],
          permissions,
          request_id: 'req-test-create-override',
        } as any);
        mockPrismaService.products.findUnique.mockResolvedValue({
          id: 1, name: 'Test product', product_type: 'simple', product_variants: [], cost_price: 50,
        } as any);
        mockPrismaService.products.findMany.mockResolvedValue([
          {
            id: 1,
            price_unit_quantity: 1,
            product_tax_assignments: [],
            base_price: 100,
            is_on_sale: false,
            sale_price: null,
            product_type: 'simple',
          },
        ] as any);
        mockPrismaService.products.findFirst.mockResolvedValue({
          name: 'Test product',
          allow_pos_price_override: allowOverride,
        } as any);
        mockPrismaService.orders.create.mockResolvedValue({
          id: 902,
          store_id: 1,
          order_number: 'ORD-TEST-0003',
          grand_total: 150,
          currency: 'COP',
          order_items: [
            { product_id: 1, product_variant_id: null, quantity: 1, stock_units_consumed: null, products: { track_inventory: false } },
          ],
        } as any);
        return spy;
      };
      const dtoAt = (finalUnitPrice: number) =>
        ({
          order_number: 'ORD-TEST-0003',
          subtotal: finalUnitPrice,
          tax_amount: 0,
          total_amount: finalUnitPrice,
          skip_schedule_validation: true,
          items: [
            {
              product_id: 1,
              product_name: 'Test product',
              quantity: 1,
              unit_price: finalUnitPrice,
              total_price: finalUnitPrice,
              tax_amount_item: 0,
              tax_rate: 0,
              final_unit_price: finalUnitPrice,
              is_price_overridden: true,
              price_override_reason: 'Precio negociado',
            },
          ],
        }) as any;
      const enforce = { enforcePriceOverridePermission: true };
      const writtenLine = () =>
        (mockPrismaService.orders.create.mock.calls[0][0] as any).data.order_items.create[0];
      afterEach(() => {
        mockPrismaService.products.findFirst.mockReset();
        mockPrismaService.orders.create.mockReset();
      });

      it('con permiso y producto habilitado guarda el precio editado, el motivo y el autor', async () => {
        const spy = arrangeCatalog(true, ['store:pos:price_override']);
        try {
          await service.create(dtoAt(150), { id: 55 }, enforce);
          expect(writtenLine()).toMatchObject({
            is_price_overridden: true,
            price_override_reason: 'Precio negociado',
            price_overridden_by_user_id: 55,
          });
          expect(Number(writtenLine().final_unit_price)).toBe(150);
        } finally {
          spy.mockRestore();
        }
      });

      it('rechaza si el producto no permite editar el precio, sin crear la orden', async () => {
        const spy = arrangeCatalog(false, ['store:pos:price_override']);
        try {
          await expect(service.create(dtoAt(150), { id: 55 }, enforce)).rejects.toMatchObject({
            errorCode: 'POS_PRICE_OVERRIDE_NOT_ALLOWED_001',
          });
          expect(mockPrismaService.orders.create).not.toHaveBeenCalled();
        } finally {
          spy.mockRestore();
        }
      });

      it('rechaza si el usuario no tiene el permiso de editar precio en POS', async () => {
        const spy = arrangeCatalog(true, []);
        try {
          await expect(service.create(dtoAt(150), { id: 55 }, enforce)).rejects.toMatchObject({
            errorCode: 'AUTH_PERM_001',
          });
          expect(mockPrismaService.orders.create).not.toHaveBeenCalled();
        } finally {
          spy.mockRestore();
        }
      });

      it('un precio igual al del catálogo no es edición: no pide permiso y guarda la línea sin marca, motivo ni autor', async () => {
        const spy = arrangeCatalog(false, []);
        try {
          await service.create(dtoAt(100), { id: 55 }, enforce);
          expect(mockPrismaService.products.findFirst).not.toHaveBeenCalled();
          const line = writtenLine();
          expect(line.is_price_overridden).toBe(false);
          expect(line.price_override_reason).toBeUndefined();
          expect(line.price_overridden_by_user_id).toBeUndefined();
          expect(Number(line.final_unit_price)).toBe(100);
        } finally {
          spy.mockRestore();
        }
      });

      it('los llamadores internos (cotización, Reservas) no pasan la opción y no repiten la compuerta', async () => {
        const spy = arrangeCatalog(false, []);
        try {
          await service.create(dtoAt(150), { id: 55 });
          expect(mockPrismaService.products.findFirst).not.toHaveBeenCalled();
          expect(writtenLine().is_price_overridden).toBe(true);
        } finally {
          spy.mockRestore();
        }
      });

      /**
       * Hotfix pos-direccion-cliente (r4, MAJOR 1). `POST /store/orders` no
       * recibe tarifa, así que el servidor no calcula envío ($0).
       *
       * Como dueño, quiero que un cajero sin `store:pos:shipping_price_override`
       * no pueda crear por API una orden con un envío inventado (que luego
       * cobraría en el POS); con el permiso se guarda y queda auditado.
       */
      describe('r4: envío a mano en POST /store/orders', () => {
        const PERM = 'store:pos:shipping_price_override';
        let record: jest.Mock;
        const dtoWithShipping = (shipping_cost: number) =>
          ({ ...dtoAt(100), shipping_cost }) as any;
        const savedShipping = () =>
          Number((mockPrismaService.orders.create.mock.calls[0][0] as any).data.shipping_cost);
        const overrideEvents = () =>
          record.mock.calls.filter(([, evt]) => evt.type === 'shipping_price_overridden');
        beforeEach(() => {
          record = jest.fn().mockResolvedValue({ id: 1 });
          (service as any).orderHistoryService = { record };
        });
        afterEach(() => {
          (service as any).orderHistoryService = undefined;
        });

        it('sin el permiso, $12.000 de envío: rechaza y no crea la orden', async () => {
          const spy = arrangeCatalog(false, []);
          try {
            await expect(
              service.create(dtoWithShipping(12000), { id: 55 }, enforce),
            ).rejects.toMatchObject({
              errorCode: 'PAY_VALIDATE_001',
              message: expect.stringContaining('No hay una tarifa que calcule este envío'),
            });
            expect(mockPrismaService.orders.create).not.toHaveBeenCalled();
          } finally {
            spy.mockRestore();
          }
        });

        it('sin el permiso, $49 de envío: guarda $0 sin auditoría', async () => {
          const spy = arrangeCatalog(false, []);
          try {
            await service.create(dtoWithShipping(49), { id: 55 }, enforce);
            expect(savedShipping()).toBe(0);
            expect(overrideEvents()).toHaveLength(0);
          } finally {
            spy.mockRestore();
          }
        });

        it('con el permiso, $12.000: guarda lo enviado y lo audita', async () => {
          const spy = arrangeCatalog(false, [PERM]);
          try {
            await service.create(dtoWithShipping(12000), { id: 55 }, enforce);
            expect(savedShipping()).toBe(12000);
            expect(overrideEvents()).toHaveLength(1);
            expect(overrideEvents()[0][1]).toMatchObject({
              orderId: 902, storeId: 1, actorUserId: 55, amount: 12000,
              payload: expect.objectContaining({
                origin: 'order_api', reason: 'quote_unavailable',
                calculated_cost: null, manual_input: 12000, charged_cost: 12000,
              }),
            });
          } finally {
            spy.mockRestore();
          }
        });

        it('los llamadores internos no pasan la opción: el envío no cambia', async () => {
          const spy = arrangeCatalog(false, []);
          try {
            await service.create(dtoWithShipping(12000), { id: 55 });
            expect(savedShipping()).toBe(12000);
            expect(overrideEvents()).toHaveLength(0);
          } finally {
            spy.mockRestore();
          }
        });
      });
    });
  });

  /**
   * r4 P1-1 — a plan line (panel booking, store booking, station hold) is created through
   * `orders.create` marked with its plan price: that price is the line's shelf price, so an
   * included VAT stays inside it and the order total equals the quoted `final_price`.
   * Plan per_person 850.000 × 4 people = 3.400.000.
   */
  describe('create — plan line priced like its quote (r4 P1-1)', () => {
    const arrangePlanCreate = (isInclusive: boolean) => {
      mockPrismaService.products.findUnique.mockResolvedValue({
        id: 1, name: 'Expedición', product_type: 'service', product_variants: [], cost_price: null,
      } as any);
      mockPrismaService.products.findMany.mockResolvedValue([
        productTaxRow(
          1,
          { id: 11, name: 'IVA 19%', rate: 0.19, is_inclusive: isInclusive },
          'iva',
          { price_unit_quantity: 1, base_price: 850000, is_on_sale: false, sale_price: null, product_type: 'service' },
        ),
      ] as any);
      mockPrismaService.orders.create.mockResolvedValue({
        id: 950, store_id: 1, order_number: 'ORD-PLAN-1', grand_total: 3400000, currency: 'COP',
        order_items: [{ product_id: 1, product_variant_id: null, quantity: 1, stock_units_consumed: null, products: { track_inventory: false } }],
      } as any);
    };
    const planDto = (marked: boolean) => {
      const item = {
        product_id: 1,
        product_name: 'Expedición (4 personas × $850.000)',
        quantity: 1,
        unit_price: 3400000,
        total_price: 3400000,
      };
      return {
        order_number: 'ORD-PLAN-1',
        subtotal: 3400000,
        total_amount: 3400000,
        skip_schedule_validation: true,
        items: [marked ? markPlanLine(item, 3400000) : item],
      } as any;
    };
    const written = () => (mockPrismaService.orders.create.mock.calls[0][0] as any).data;

    it('19 % VAT included: the order charges 3.400.000 (VAT inside), not 4.046.000', async () => {
      const spy = jest.spyOn(RequestContextService, 'getContext').mockReturnValue({
        store_id: 1, organization_id: 1, is_super_admin: false, is_owner: false, user_id: 99, request_id: 'req-plan-1',
      } as any);
      try {
        arrangePlanCreate(true);
        await service.create(planDto(true), { id: 99 });
        const data = written();
        expect(Number(data.grand_total)).toBe(3400000);
        expect(Number(data.order_items.create[0].final_unit_price)).toBe(3400000);
        expect(Number(data.order_items.create[0].unit_price)).toBeCloseTo(2857142.86, 2);
      } finally {
        spy.mockRestore();
      }
    });

    it('without the plan mark the same line adds the VAT on top (the r4 defect it closes)', async () => {
      const spy = jest.spyOn(RequestContextService, 'getContext').mockReturnValue({
        store_id: 1, organization_id: 1, is_super_admin: false, is_owner: false, user_id: 99, request_id: 'req-plan-2',
      } as any);
      try {
        arrangePlanCreate(true);
        await service.create(planDto(false), { id: 99 });
        expect(Number(written().grand_total)).toBe(4046000);
      } finally {
        spy.mockRestore();
      }
    });

    it('19 % VAT additional: the plan price is the base and the VAT goes on top (= quote final_price)', async () => {
      const spy = jest.spyOn(RequestContextService, 'getContext').mockReturnValue({
        store_id: 1, organization_id: 1, is_super_admin: false, is_owner: false, user_id: 99, request_id: 'req-plan-3',
      } as any);
      try {
        arrangePlanCreate(false);
        await service.create(planDto(true), { id: 99 });
        const data = written();
        expect(Number(data.grand_total)).toBe(4046000);
        expect(Number(data.order_items.create[0].unit_price)).toBe(3400000);
      } finally {
        spy.mockRestore();
      }
    });

    it('QUI-1158 P2-1/P2-2: OrdersService.create con precio editado e IVA exclusivo 19% (cotización/reserva) despeja impuestos desde el bruto y guarda price_overridden_by_user_id', async () => {
      const spy = jest.spyOn(RequestContextService, 'getContext').mockReturnValue({
        store_id: 1, organization_id: 1, is_super_admin: false, is_owner: false, user_id: 77, request_id: 'req-plan-4',
      } as any);
      try {
        arrangePlanCreate(false);
        const editedItem = markPlanLine(
          {
            product_id: 1,
            product_name: 'Expedición (4 personas × $700.000)',
            quantity: 1,
            unit_price: 2800000,
            total_price: 2800000,
            final_unit_price: 2800000,
            is_price_overridden: true,
            price_override_reason: 'Precio de cotización COT-001',
          },
          3400000,
        );
        await service.create(
          {
            order_number: 'ORD-PLAN-EDIT-1',
            subtotal: 2800000,
            total_amount: 2800000,
            skip_schedule_validation: true,
            items: [editedItem],
          } as any,
          77,
        );
        const data = written();
        const line = data.order_items.create[0];
        expect(Number(data.grand_total)).toBe(2800000);
        expect(Number(line.final_unit_price)).toBe(2800000);
        expect(Number(line.unit_price)).toBeCloseTo(2352941.18, 2);
        expect(Number(line.tax_amount_item)).toBeCloseTo(447058.82, 2);
        expect(line.order_item_taxes.create[0].is_inclusive).toBe(false);
        expect(line.is_price_overridden).toBe(true);
        expect(line.price_override_reason).toBe('Precio de cotización COT-001');
        expect(line.price_overridden_by_user_id).toBe(77);
      } finally {
        spy.mockRestore();
      }
    });
  });

  describe('update — todo cambio de estado pasa por el seam de OrderFlowService', () => {
    const processingOrder = {
      id: 590,
      order_number: 'ORD590',
      state: 'processing',
      subtotal_amount: '1000.00',
      tax_amount: '0.00',
      discount_amount: '0.00',
    };

    /** Todos los estados que la UI manda hoy por el PATCH genérico. */
    const UI_STATES = ['cancelled', 'shipped', 'delivered'] as const;

    it('el DTO admite motivo string pero rechaza uno no textual', () => {
      expect(validateSync(plainToInstance(UpdateOrderDto, {
        state: 'processing', reason: 'Entrega equivocada',
      }), { whitelist: true, forbidNonWhitelisted: true })).toEqual([]);
      expect(validateSync(plainToInstance(UpdateOrderDto, {
        state: 'processing', reason: 123,
      }), { whitelist: true, forbidNonWhitelisted: true }).length).toBeGreaterThan(0);
    });

    it.each([undefined, '', '   '])(
      'rechaza delivered -> processing sin motivo del usuario (%s) antes de cualquier write',
      async (reason) => {
        mockPrismaService.orders.findFirst.mockResolvedValue({ ...processingOrder, state: 'delivered' });
        await expect(service.update(590, {
          state: 'processing', reason, internal_notes: 'nota',
        } as any)).rejects.toMatchObject({
          errorCode: 'ORD_DELIVERED_REVERSAL_REASON_REQUIRED_001',
        });
        expect(mockPrismaService.orders.update).not.toHaveBeenCalled();
        expect(mockOrderFlowService.forceOrderState).not.toHaveBeenCalled();
      },
    );

    it.each([false, true])(
      'delega motivo del usuario para delivered -> processing (con metadata=%s)',
      async (withMetadata) => {
        mockPrismaService.orders.findFirst.mockResolvedValue({ ...processingOrder, state: 'delivered' });
        mockPrismaService.orders.update.mockResolvedValue(processingOrder);
        await service.update(590, {
          state: 'processing', reason: '  Entrega equivocada  ',
          ...(withMetadata ? { internal_notes: 'nota' } : {}),
        } as any);
        expect(mockOrderFlowService.forceOrderState).toHaveBeenCalledWith(590, 'processing', {
          reason: 'Entrega equivocada',
        });
        for (const [call] of mockPrismaService.orders.update.mock.calls) {
          expect(call.data.reason).toBeUndefined();
          expect(call.data.state).toBeUndefined();
        }
      },
    );

    it.each(UI_STATES)(
      'delega state=%s en forceOrderState y no escribe el estado en crudo',
      async (state) => {
        mockPrismaService.orders.findFirst.mockResolvedValue(processingOrder);

        await service.update(590, { state } as any);

        expect(mockOrderFlowService.forceOrderState).toHaveBeenCalledWith(
          590,
          state,
          expect.objectContaining({ reason: expect.any(String) }),
        );
        expect(mockPrismaService.orders.update).not.toHaveBeenCalled();
      },
    );

    it.each([false, true])(
      'QUI-1361: PATCH con state sobre un crédito cancelado se rechaza sin guardar nada (con nota=%s)',
      async (withNote) => {
        mockPrismaService.orders.findFirst.mockResolvedValue({ ...processingOrder, state: 'cancelled', payment_form: '2' });
        await expect(service.update(590, {
          state: 'processing', ...(withNote ? { internal_notes: 'nota' } : {}),
        } as any)).rejects.toMatchObject({ errorCode: 'ORD_CREDIT_REACTIVATE_REQUIRED_001' });
        expect(mockPrismaService.orders.update).not.toHaveBeenCalled();
        expect(mockOrderFlowService.forceOrderState).not.toHaveBeenCalled();
      },
    );

    it('QUI-1151: cancelar desde el listado guarda el motivo que envía el listado y devuelve los avisos de la cancelación', async () => {
      mockPrismaService.orders.findFirst.mockResolvedValue(processingOrder);
      const warning = 'La reserva BKG-7 tiene anticipo; cancélala desde Reservas.';
      mockOrderFlowService.forceOrderState.mockResolvedValueOnce({
        ...processingOrder,
        state: 'cancelled',
        warnings: [warning],
      });
      const reread = { id: 590, order_number: 'ORD590', state: 'cancelled' };
      // `update` lee la orden con `findOne` al entrar y la relee tras forzar.
      const findOne = jest
        .spyOn(service, 'findOne')
        .mockResolvedValueOnce(processingOrder as any)
        .mockResolvedValueOnce(reread as any);

      const result = await service.update(590, {
        state: 'cancelled',
        reason: 'Cancelada desde el listado de órdenes',
      } as any);

      expect(mockOrderFlowService.forceOrderState).toHaveBeenCalledWith(590, 'cancelled', {
        reason: 'Cancelada desde el listado de órdenes',
      });
      expect(result).toEqual({ ...reread, warnings: [warning] });
      findOne.mockRestore();
    });

    it('QUI-1151: una cancelación sin motivo (p. ej. desde Reservas) conserva el texto genérico, no el del listado', async () => {
      mockPrismaService.orders.findFirst.mockResolvedValue(processingOrder);
      mockOrderFlowService.forceOrderState.mockResolvedValueOnce({ ...processingOrder, state: 'cancelled' });
      const reread = { id: 590, order_number: 'ORD590', state: 'cancelled' };
      const findOne = jest
        .spyOn(service, 'findOne')
        .mockResolvedValueOnce(processingOrder as any)
        .mockResolvedValueOnce(reread as any);

      await service.update(590, { state: 'cancelled' } as any);

      expect(mockOrderFlowService.forceOrderState).toHaveBeenCalledWith(590, 'cancelled', {
        reason: 'Transición manual desde la gestión de órdenes',
      });
      findOne.mockRestore();
    });

    it('QUI-1151: las demás transiciones del PATCH conservan su motivo y su respuesta', async () => {
      mockPrismaService.orders.findFirst.mockResolvedValue(processingOrder);
      mockOrderFlowService.forceOrderState.mockResolvedValueOnce({ ...processingOrder, state: 'shipped' });
      const reread = { id: 590, order_number: 'ORD590', state: 'shipped' };
      const findOne = jest
        .spyOn(service, 'findOne')
        .mockResolvedValueOnce(processingOrder as any)
        .mockResolvedValueOnce(reread as any);

      const result = await service.update(590, { state: 'shipped' } as any);

      expect(mockOrderFlowService.forceOrderState).toHaveBeenCalledWith(590, 'shipped', {
        reason: 'Transición manual desde la gestión de órdenes',
      });
      expect(result).toBe(reread);
      findOne.mockRestore();
    });

    it('no fuerza nada cuando el estado pedido es el actual', async () => {
      mockPrismaService.orders.findFirst.mockResolvedValue(processingOrder);

      await service.update(590, { state: 'processing' } as any);

      expect(mockOrderFlowService.forceOrderState).not.toHaveBeenCalled();
      // Y tampoco reescribe la fila: sin más campos, no hay nada que aplicar.
      expect(mockPrismaService.orders.update).not.toHaveBeenCalled();
    });

    it('aplica el resto de la metadata cuando el PATCH trae state y otros campos', async () => {
      mockPrismaService.orders.findFirst.mockResolvedValue(processingOrder);
      mockPrismaService.orders.update.mockResolvedValue(processingOrder);

      await service.update(590, {
        state: 'cancelled',
        internal_notes: 'cliente desistió',
      } as any);

      expect(mockOrderFlowService.forceOrderState).toHaveBeenCalled();
      const writtenData = mockPrismaService.orders.update.mock.calls[0][0].data;
      expect(writtenData.internal_notes).toBe('cliente desistió');
      expect(writtenData.state).toBeUndefined();
    });

    it('escribe la metadata ANTES de forzar el estado, o la traza se pierde', async () => {
      /**
       * Regresión encontrada en la verificación E2E. `forceOrderState` persiste
       * su traza (`forced_transition`, `delivered_at`, `previous_state`) como
       * JSON dentro de `internal_notes`. Si el PATCH trae `state` E
       * `internal_notes` y se forzaba primero, el update genérico sobrescribía
       * ese JSON con el texto plano del operador y la traza desaparecía —con
       * ella el `previous_state` que `reactivateOrder` necesita—.
       *
       * Invirtiendo el orden, `appendFlowMetadata` encuentra la nota como texto
       * plano y la conserva en el campo `notes` del sobre.
       */
      mockPrismaService.orders.findFirst.mockResolvedValue(processingOrder);

      const callOrder: string[] = [];
      mockPrismaService.orders.update.mockImplementation(async () => {
        callOrder.push('prisma.update');
        return processingOrder;
      });
      mockOrderFlowService.forceOrderState.mockImplementation(async () => {
        callOrder.push('forceOrderState');
        return processingOrder;
      });

      await service.update(590, {
        state: 'delivered',
        internal_notes: 'entregada en mostrador',
      } as any);

      expect(callOrder).toEqual(['prisma.update', 'forceOrderState']);
    });

    it('sin state no fuerza nada y devuelve el row del update, no un findOne extra', async () => {
      // El PATCH de solo metadata es el caso mayoritario: no debe pagar una
      // lectura extra ni cambiar la forma del payload que ya consume la UI.
      mockPrismaService.orders.findFirst.mockResolvedValue(processingOrder);
      const updated = { ...processingOrder, internal_notes: 'nota' };
      mockPrismaService.orders.update.mockResolvedValue(updated);

      const result = await service.update(590, {
        internal_notes: 'nota',
      } as any);

      expect(mockOrderFlowService.forceOrderState).not.toHaveBeenCalled();
      expect(result).toBe(updated);
    });

    it('nunca escribe state en crudo, ni para un estado que la UI no usa hoy', async () => {
      // Blindaje contra el reingreso del bug: si mañana alguien manda
      // `refunded` por esta vía, tampoco debe llegar al update crudo.
      mockPrismaService.orders.findFirst.mockResolvedValue(processingOrder);
      mockPrismaService.orders.update.mockResolvedValue(processingOrder);

      await service.update(590, {
        state: 'refunded',
        internal_notes: 'nota',
      } as any);

      expect(mockOrderFlowService.forceOrderState).toHaveBeenCalledWith(
        590,
        'refunded',
        expect.anything(),
      );
      const writtenData = mockPrismaService.orders.update.mock.calls[0][0].data;
      expect(writtenData.state).toBeUndefined();
    });

    /**
     * F-086 punto (b) — el recálculo de `grand_total` al cambiar
     * `shipping_cost` ignoraba la propina persistida y no acotaba en cero.
     * Ver el comentario junto al cálculo en `orders.service.ts` para el
     * detalle del bug y la invariante I-6.
     */
    it('F-086 (b): incluye la propina persistida al recalcular grand_total por shipping_cost', async () => {
      const orderWithTip = {
        ...processingOrder,
        subtotal_amount: '100000.00',
        tax_amount: '19000.00',
        discount_amount: '0.00',
        tip_amount: '20000.00',
      };
      mockPrismaService.orders.findFirst.mockResolvedValue(orderWithTip);
      mockPrismaService.orders.update.mockResolvedValue(orderWithTip);

      await service.update(590, { shipping_cost: 5000 } as any);

      const writtenData = mockPrismaService.orders.update.mock.calls[0][0].data;
      // 100000 + 19000 - 0 + 5000 + 20000 = 144000. Antes del fix la
      // propina se perdía y el resultado quedaba en 124000.
      expect(writtenData.grand_total).toBe(144000);
    });

    it('F-086 (b) / I-6: acota grand_total en 0 cuando el paréntesis daría negativo', async () => {
      const heavilyDiscountedOrder = {
        ...processingOrder,
        subtotal_amount: '10000.00',
        tax_amount: '1900.00',
        discount_amount: '15000.00',
        tip_amount: '0.00',
      };
      mockPrismaService.orders.findFirst.mockResolvedValue(
        heavilyDiscountedOrder,
      );
      mockPrismaService.orders.update.mockResolvedValue(
        heavilyDiscountedOrder,
      );

      await service.update(590, { shipping_cost: 0 } as any);

      const writtenData = mockPrismaService.orders.update.mock.calls[0][0].data;
      // 10000 + 1900 - 15000 + 0 + 0 = -3100. Sin el clamp, ese negativo
      // habría llegado crudo a `grand_total`.
      expect(writtenData.grand_total).toBe(0);
    });
  });

  /**
   * CP-POS-CREAR-EDITAR-COBRAR-001 — C.1/C.2/C.3 · updateOrderFromEditor
   *
   * Dos invariantes críticas del editor:
   *  1. Customer gate: si el customer_id no pertenece al store del contexto,
   *     el servicio lanza 403 `ORD_EDIT_CUSTOMER_STORE_MISMATCH_001` ANTES
   *     de tomar el claim atómico del estado (no contamina la fila).
   *  2. Atomic state claim: si dos llamadas concurrentes editan la misma
   *     orden, el `updateMany` con filtro de estado sólo actualiza una. La
   *     segunda recibe 409 `ORD_EDIT_INVALID_STATE_001`.
   *
   * El resto del flujo (promociones, cupones, shipping, stock) se cubre con
   * verificaciones de integración contra el flujo canónico
   * `flow/pay`/`flow/cancel` y con `npm run test:path` para no
   * arrastrar mocks pesados.
   */
  /**
   * PR #1004 — Insumo y Uso interno nunca se venden. El guard corría solo al
   * crear la orden; editar el borrador (`PUT /items`, que también usa la
   * herramienta de Vexi, y `PUT /editor`) permitía colar la línea.
   */
  describe('naturaleza de venta al editar la orden', () => {
    const supply = {
      id: 31,
      name: 'Harina',
      usage_nature: 'supply',
      is_ingredient: true,
      is_sellable: false,
    };
    const supplyLine = {
      product_id: 31,
      product_name: 'Harina',
      quantity: 1,
      unit_price: 100,
      total_price: 100,
    };

    const expectRejectedBeforeTouchingOrder = () => {
      expect(mockPrismaService.products.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ id: { in: [31] } }),
        }),
      );
      expect(mockPrismaService.orders.findFirst).not.toHaveBeenCalled();
      expect(mockPrismaService.order_items.deleteMany).not.toHaveBeenCalled();
      expect(mockPrismaService.order_items.create).not.toHaveBeenCalled();
    };

    it('updateOrderItems (PUT /items y Vexi) rechaza un insumo con 422 antes de tocar la orden', async () => {
      mockPrismaService.products.findMany.mockResolvedValueOnce([supply] as any);
      await expect(
        service.updateOrderItems(700, { items: [supplyLine] } as any),
      ).rejects.toMatchObject({
        errorCode: ErrorCodes.PROD_NATURE_NOT_SELLABLE.code,
      });
      expectRejectedBeforeTouchingOrder();
    });

    it('updateOrderFromEditor (PUT /editor) rechaza uso interno con 422 antes de tocar la orden', async () => {
      mockPrismaService.products.findMany.mockResolvedValueOnce([
        { ...supply, usage_nature: 'internal_use', is_ingredient: false },
      ] as any);
      await expect(
        service.updateOrderFromEditor(500, { items: [supplyLine] } as any),
      ).rejects.toMatchObject({
        errorCode: ErrorCodes.PROD_NATURE_NOT_SELLABLE.code,
      });
      expectRejectedBeforeTouchingOrder();
    });
  });

  describe('QUI-1311 — orden sin productos activos que sigue en otra', () => {
    const line = { cancelled_at: new Date(), quantity: 1, refunded_qty: 0 };
    const online = (state: string) => ({
      state, paid_at: null,
      store_payment_method: { system_payment_method: { type: 'wompi', processing_mode: 'ONLINE' } },
    });
    const PASSED = new Error('pasó la regla');

    const edit = async (route: 'items' | 'editor', items: unknown[], payments: unknown[], payment_form = '1') => {
      const order = { id: 500, store_id: 1, state: 'draft', active_financial_split_id: null, payment_form };
      jest.spyOn(service, 'findOne').mockResolvedValue(order as any);
      jest.spyOn(service, 'assertTableOrderEditable').mockResolvedValue(undefined);
      // Primer control después de la regla: si se llega, la regla dejó pasar.
      jest.spyOn(service as any, 'assertOrderNotInvoiceLocked').mockRejectedValue(PASSED);
      jest.spyOn(RequestContextService, 'getContext').mockReturnValue({ store_id: 1, user_id: 99 } as any);
      mockPrismaService.orders.findFirst.mockResolvedValue(order as any);
      mockPrismaService.order_items.findMany.mockResolvedValue(items as any);
      mockPrismaService.payments.findMany.mockResolvedValue(payments as any);
      try {
        await (route === 'items'
          ? service.updateOrderItems(500, { items: [] } as any)
          : service.updateOrderFromEditor(500, { items: [] } as any));
        return null;
      } catch (error) {
        return error;
      } finally {
        jest.restoreAllMocks();
      }
    };

    it.each(['items', 'editor'] as const)('PUT /%s la rechaza si tuvo o puede recibir un cobro', async (route) => {
      for (const payment of [online('pending'), online('cancelled'), { state: 'succeeded', paid_at: new Date() }]) {
        expect(await edit(route, [line], [payment])).toMatchObject({ errorCode: 'ORD_EMPTIED_NEW_ORDER_001' });
      }
    });

    it.each(['items', 'editor'] as const)('PUT /%s la deja si nunca tuvo cobro, o si le queda un producto', async (route) => {
      expect(await edit(route, [line], [])).toBe(PASSED);
      expect(await edit(route, [line, { ...line, cancelled_at: null }], [online('pending')])).toBe(PASSED);
    });

    it.each(['items', 'editor'] as const)('PUT /%s rechaza un crédito sin productos: solo se cancela', async (route) => {
      expect(await edit(route, [line], [], '2')).toMatchObject({ errorCode: 'ORD_EMPTIED_CREDIT_001' });
      expect(await edit(route, [{ ...line, cancelled_at: null }], [], '2')).toBe(PASSED);
    });
  });

  describe('assertTotalNotBelowPaid — B22', () => {
    const tx = (
      amounts: Array<string | number>,
      refunded: Array<string | number> = [],
    ) => ({
      payments: {
        findMany: jest
          .fn()
          .mockResolvedValue(amounts.map((amount) => ({ amount }))),
      },
      refunds: {
        findMany: jest
          .fn()
          .mockResolvedValue(refunded.map((amount) => ({ amount }))),
      },
    });
    const call = (t: any, total: number) =>
      (service as any).assertTotalNotBelowPaid(t, 500, 1, total);

    it('rechaza una edición que deja el total por debajo de lo cobrado', async () => {
      const t = tx(['100.00', '19.50']);
      await expect(call(t, 119.49)).rejects.toMatchObject({
        errorCode: ErrorCodes.ORD_EDIT_BELOW_PAID_001.code,
      });
      expect(t.payments.findMany).toHaveBeenCalledWith({
        where: {
          order_id: 500,
          state: {
            in: ['succeeded', 'captured', 'partially_refunded', 'refunded'],
          },
        },
        select: { amount: true },
      });
    });

    it('A7: con reembolso, compara contra el neto cobrado (100 − 40): 70 permitido, 50 rechazado', async () => {
      const t = tx(['100.00'], ['40.00']);
      await expect(call(t, 70)).resolves.toBeUndefined();
      await expect(call(t, 60)).resolves.toBeUndefined();
      await expect(call(t, 50)).rejects.toMatchObject({
        errorCode: ErrorCodes.ORD_EDIT_BELOW_PAID_001.code,
      });
      expect(t.refunds.findMany).toHaveBeenCalledWith({
        where: { order_id: 500, state: 'completed' },
        select: { amount: true, order_discount_amount: true },
      });
    });

    it('QUI-1397: con dinero devuelto que quedó como descuento no se editan los productos', async () => {
      const t = tx(['100.00']);
      t.refunds.findMany.mockResolvedValue([{ amount: '20.00', order_discount_amount: '20.00' }]);
      await expect(call(t, 100)).rejects.toMatchObject({
        errorCode: ErrorCodes.ORD_EDIT_NOT_ALLOWED_001.code,
        message: expect.stringMatching(
          /no se pueden cambiar sus productos.*cobra lo que falta desde el detalle de la orden/i,
        ),
      });
    });

    it('permite mantener o subir el total por encima de lo cobrado', async () => {
      await expect(call(tx(['100.00', '19.50']), 119.5)).resolves.toBeUndefined();
      await expect(call(tx(['100.00']), 250)).resolves.toBeUndefined();
      await expect(call(tx([]), 0)).resolves.toBeUndefined();
    });
  });

  describe('updateOrderFromEditor — gates previos al commit', () => {
    const editableOrder = {
      id: 500,
      store_id: 1,
      state: 'created',
      customer_id: 99,
      coupon_id: null,
      coupon_code: null,
      subtotal_amount: '100.00',
      tax_amount: '19.00',
      shipping_cost: '0.00',
      discount_amount: '0.00',
      grand_total: '119.00',
      notes: 'nota original',
      internal_notes: null,
      delivery_type: 'pickup',
      billing_address_id: null,
      shipping_address_id: null,
      shipping_method_id: null,
      shipping_rate_id: null,
    };

    const minimalDto = {
      customer_id: 99,
      items: [
        {
          product_id: 1,
          product_name: 'Test product',
          quantity: 1,
          unit_price: 100,
          total_price: 100,
          tax_amount_item: 19,
          tax_rate: 0.19,
        },
      ],
    } as any;

    const setupContext = () => {
      mockRequestContextService.getContext.mockReturnValue({
        store_id: 1,
        organization_id: 1,
        is_super_admin: false,
        user_id: 99,
        request_id: 'req-test-001',
      });
    };

    /**
     * El servicio usa el método estático `RequestContextService.getContext()`
     * (no la instancia inyectada). Lo interceptamos con `jest.spyOn` para
     * que devuelva un RequestContext válido.
     */
    const spyContext = (
      permissions: string[] = ['store:pos:shipping_price_override'],
    ) =>
      jest.spyOn(RequestContextService, 'getContext').mockReturnValue({
        store_id: 1,
        organization_id: 1,
        is_super_admin: false,
        is_owner: false,
        user_id: 99,
        request_id: 'req-test-001',
        permissions,
      } as any);

    it('lanza 403 ORD_EDIT_CUSTOMER_STORE_MISMATCH_001 si el cliente no pertenece al store', async () => {
      setupContext();
      const contextSpy = spyContext();
      try {
        // 1) La orden existe y está en estado editable.
        mockPrismaService.orders.findFirst.mockResolvedValue(editableOrder);
        // 2) Pero el cliente NO tiene store_users para este store.
        mockPrismaService.store_users.findFirst.mockResolvedValue(null);

        let caught: VendixHttpException | null = null;
        try {
          await service.updateOrderFromEditor(500, minimalDto);
        } catch (err) {
          caught = err as VendixHttpException;
        }

        expect(caught).toBeInstanceOf(VendixHttpException);

        // El claim atómico del estado NUNCA debe dispararse si el cliente falla
        // el gate — eso sería escribir un cliente inválido sobre la fila.
        expect(mockPrismaService.orders.updateMany).not.toHaveBeenCalled();

        // El error tipado correcto.
        expect(caught!.errorCode).toBe(
          ErrorCodes.ORD_EDIT_CUSTOMER_STORE_MISMATCH_001.code,
        );
      } finally {
        contextSpy.mockRestore();
      }
    });

    describe('planes en el editor (r2 P2-3)', () => {
      const planProduct = { service_pricing_type: 'package', requires_booking: true, requires_station: false, rental_pricing_mode: null };
      const planLine = (booking: Record<string, unknown>) => ({
        customer_id: 99,
        items: [{ ...minimalDto.items[0], product_id: 7, product_name: 'Pasa Día', booking }],
      }) as any;

      it('rechaza una reserva nueva de un plan con SERVICE_PLAN_030 antes de tocar la orden', async () => {
        setupContext();
        const contextSpy = spyContext();
        try {
          mockPrismaService.orders.findFirst.mockResolvedValue(editableOrder);
          mockPrismaService.products.findFirst.mockResolvedValue(planProduct);
          await expect(
            service.updateOrderFromEditor(500, planLine({ date: '2099-02-10', start_time: '08:00', end_time: '16:00' })),
          ).rejects.toMatchObject({
            errorCode: 'SERVICE_PLAN_030',
            message: 'Los planes no se agregan editando un pedido: cóbralo en una venta nueva del POS o agéndalo desde Reservas.',
          });
          expect(mockPrismaService.orders.updateMany).not.toHaveBeenCalled();
        } finally {
          contextSpy.mockRestore();
        }
      });

      it('rechaza mover la reserva de un plan que la orden ya tiene (SERVICE_PLAN_016)', async () => {
        setupContext();
        const contextSpy = spyContext();
        const bookingsFindFirst = jest.fn().mockResolvedValue({ date: new Date('2099-02-10T00:00:00Z'), start_time: '08:00' });
        (mockPrismaService.bookings as any).findFirst = bookingsFindFirst;
        try {
          mockPrismaService.orders.findFirst.mockResolvedValue(editableOrder);
          mockPrismaService.products.findFirst.mockResolvedValue(planProduct);
          await expect(
            service.updateOrderFromEditor(500, planLine({ booking_id: 31, date: '2099-02-11', start_time: '08:00', end_time: '16:00' })),
          ).rejects.toMatchObject({ errorCode: 'SERVICE_PLAN_016' });
          expect(bookingsFindFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 31, store_id: 1 } }));
          expect(mockPrismaService.orders.updateMany).not.toHaveBeenCalled();
        } finally {
          delete (mockPrismaService.bookings as any).findFirst;
          contextSpy.mockRestore();
        }
      });

      it('un servicio normal con reserva nueva no pasa por la regla del plan', async () => {
        setupContext();
        const contextSpy = spyContext();
        try {
          mockPrismaService.orders.findFirst.mockResolvedValue(editableOrder);
          mockPrismaService.products.findFirst.mockResolvedValue({ ...planProduct, service_pricing_type: 'per_hour' });
          mockPrismaService.store_users.findFirst.mockResolvedValue(null);
          await expect(
            service.updateOrderFromEditor(500, planLine({ date: '2099-02-10', start_time: '08:00', end_time: '09:00' })),
          ).rejects.toMatchObject({ errorCode: ErrorCodes.ORD_EDIT_CUSTOMER_STORE_MISMATCH_001.code });
        } finally {
          contextSpy.mockRestore();
        }
      });
    });

    describe('H13: non-sales category on the editor', () => {
      const icaCategory = {
        id: 999,
        tax_type: 'ica',
        is_inclusive: false,
        tax_rates: [{ id: 5001, name: 'ICA', rate: 0.01, is_compound: false, is_inclusive: false, priority: 0 }],
      };
      const dtoWithIca = () =>
        ({ ...minimalDto, items: [{ ...minimalDto.items[0], tax_category_id: 999 }] }) as any;
      const run = async (persistedRateIds: number[]) => {
        setupContext();
        const contextSpy = spyContext();
        try {
          mockPrismaService.orders.findFirst.mockResolvedValue(editableOrder);
          mockPrismaService.store_users.findFirst.mockResolvedValue({ id: 1 });
          mockPrismaService.products.findMany.mockResolvedValue([{ id: 1 }]);
          mockUnscopedPrismaService.tax_categories.findMany.mockResolvedValue([icaCategory] as any);
          mockUnscopedPrismaService.order_item_taxes.findMany.mockResolvedValue(
            persistedRateIds.map((tax_rate_id) => ({ tax_rate_id })) as any,
          );
          return await service.updateOrderFromEditor(500, dtoWithIca()).catch((e) => e);
        } finally {
          contextSpy.mockRestore();
        }
      };

      it('rejects an ICA category on a new line', async () => {
        const err: any = await run([]);
        expect(err.errorCode).toBe(ErrorCodes.TAX_ICA_NOT_SALES_TAX_001.code);
      });

      it('accepts it when the order already carries that category', async () => {
        mockPrismaService.orders.updateMany.mockResolvedValue({ count: 0 } as any);
        const err: any = await run([5001]);
        // Positive outcome: the guard let the edit through to the atomic state
        // claim, which then loses the race (ORD_EDIT_STATE_CHANGED_001).
        expect(err.errorCode).toBe(ErrorCodes.ORD_EDIT_STATE_CHANGED_001.code);
        expect(mockPrismaService.orders.updateMany).toHaveBeenCalled();
      });
    });

    it('lanza 409 ORD_EDIT_STATE_CHANGED_001 cuando el claim pierde la carrera y el estado sigue siendo editable', async () => {
      setupContext();
      const contextSpy = spyContext();
      try {
        // Claim falla en count=0 (otro operador ganó la carrera).
        // Round 1 MAJOR #6: ahora diferenciamos 3 causas. El estado leído
        // sigue siendo `created` (editableOrder.state), lo que el nuevo
        // contrato mapea a ORD_EDIT_STATE_CHANGED_001 — la UI debe pedirle
        // al cliente "recargue y reintente", no un error permanente.
        mockPrismaService.orders.findFirst.mockResolvedValue(editableOrder);
        mockPrismaService.store_users.findFirst.mockResolvedValue({ id: 1 });
        mockPrismaService.products.findMany.mockResolvedValue([{ id: 1 }]);
        // F-164 — `assertVariantRequiredForPrepared` (dentro de la
        // transacción, ANTES del claim atómico) resuelve por
        // `products.findUnique`, no por `findMany`. Sin este mock el
        // producto #1 "no existe" y el test corta en SYS_NOT_FOUND_001
        // antes de llegar al claim que dice estar probando.
        mockPrismaService.products.findUnique.mockResolvedValue({
          id: 1,
          name: 'Test product',
          product_type: 'simple',
          product_variants: [],
        } as any);
        mockPrismaService.orders.updateMany.mockResolvedValue({
          count: 0,
        } as any);

        let caught: VendixHttpException | null = null;
        try {
          await service.updateOrderFromEditor(500, minimalDto);
        } catch (err) {
          caught = err as VendixHttpException;
        }

        expect(caught).toBeInstanceOf(VendixHttpException);
        expect(caught!.errorCode).toBe(
          ErrorCodes.ORD_EDIT_STATE_CHANGED_001.code,
        );
      } finally {
        contextSpy.mockRestore();
      }
    });

    it('lanza 409 ORD_EDIT_NOT_ALLOWED_001 cuando el claim falla y el estado ya es terminal', async () => {
      setupContext();
      const contextSpy = spyContext();
      try {
        // Round 1 MAJOR #6: si el estado leído es terminal/avanzado, el
        // error correcto es ORD_EDIT_NOT_ALLOWED_001 (la orden ya no es
        // editable por construcción, no por race).
        const lockedOrder = {
          ...editableOrder,
          state: 'processing',
        };
        // `assertServiceBudgetLimit` también lee `orders.findFirst` dentro
        // de la transacción ANTES del claim, así que un `mockResolvedValueOnce`
        // encadenado ya no llega a la lectura posterior al claim. Esa lectura
        // es la única que selecciona `state`: se enruta por argumentos.
        mockPrismaService.orders.findFirst.mockImplementation((args: any) =>
          Promise.resolve(args?.select?.state ? lockedOrder : editableOrder),
        );
        mockPrismaService.store_users.findFirst.mockResolvedValue({ id: 1 });
        mockPrismaService.products.findMany.mockResolvedValue([{ id: 1 }]);
        // F-164 — mismo mock que el test anterior: sin `findUnique` el
        // validator corta el pipeline antes del claim atómico que este
        // test necesita ejercitar.
        mockPrismaService.products.findUnique.mockResolvedValue({
          id: 1,
          name: 'Test product',
          product_type: 'simple',
          product_variants: [],
        } as any);
        mockPrismaService.orders.updateMany.mockResolvedValue({
          count: 0,
        } as any);

        let caught: VendixHttpException | null = null;
        try {
          await service.updateOrderFromEditor(500, minimalDto);
        } catch (err) {
          caught = err as VendixHttpException;
        }

        expect(caught).toBeInstanceOf(VendixHttpException);
        expect(caught!.errorCode).toBe(
          ErrorCodes.ORD_EDIT_NOT_ALLOWED_001.code,
        );
      } finally {
        contextSpy.mockRestore();
      }
    });

    it('lanza 409 ORD_EDIT_INVALID_STATE_001 cuando el claim falla y el estado es desconocido (catch-all)', async () => {
      setupContext();
      const contextSpy = spyContext();
      try {
        // El catch-all del Round 1 MAJOR #6: estado missing / null tras
        // un claim fallido. El código genérico sirve de red de seguridad.
        // Idem: solo la lectura posterior al claim (`select.state`) ve null.
        mockPrismaService.orders.findFirst.mockImplementation((args: any) =>
          Promise.resolve(args?.select?.state ? null : editableOrder),
        );
        mockPrismaService.store_users.findFirst.mockResolvedValue({ id: 1 });
        mockPrismaService.products.findMany.mockResolvedValue([{ id: 1 }]);
        // F-164 — idem: el validator de variantes corre antes del claim y
        // necesita `findUnique`, no `findMany`.
        mockPrismaService.products.findUnique.mockResolvedValue({
          id: 1,
          name: 'Test product',
          product_type: 'simple',
          product_variants: [],
        } as any);
        mockPrismaService.orders.updateMany.mockResolvedValue({
          count: 0,
        } as any);

        let caught: VendixHttpException | null = null;
        try {
          await service.updateOrderFromEditor(500, minimalDto);
        } catch (err) {
          caught = err as VendixHttpException;
        }

        expect(caught).toBeInstanceOf(VendixHttpException);
        expect(caught!.errorCode).toBe(
          ErrorCodes.ORD_EDIT_INVALID_STATE_001.code,
        );
      } finally {
        contextSpy.mockRestore();
      }
    });

    // ----------------------------------------------------------------
    // CP-POS-CREAR-EDITAR-COBRAR-001 — G.1
    //
    // Camino feliz e invariantes restantes del editor: orden terminal,
    // stock insuficiente y cupón inválido. Cada caso asserta un error
    // tipado distinto Y que la fila no quedó a medias (`updateMany`, el
    // claim atómico, nunca corrió).
    // ----------------------------------------------------------------
    const draftOrder = {
      ...editableOrder,
      state: 'draft',
      delivery_type: 'home_delivery',
    };

    /** DTO completo: items + cliente + notas + envío validado por servidor. */
    const fullDto = {
      customer_id: 99,
      notes: 'nota editada',
      internal_notes: 'interna',
      delivery_type: 'home_delivery',
      shipping_method_id: 5,
      shipping_rate_id: 7,
      shipping_address_id: 33,
      shipping_cost: 10,
      promotion_ids: [],
      items: [
        {
          product_id: 1,
          product_name: 'Test product',
          quantity: 1,
          unit_price: 100,
          total_price: 100,
          tax_amount_item: 19,
          tax_rate: 0.19,
        },
      ],
    } as any;

    /** Fila devuelta por el read final dentro de la transacción. */
    const persistedOrder = {
      ...draftOrder,
      subtotal_amount: 100,
      tax_amount: 19,
      discount_amount: 0,
      shipping_cost: 10,
      grand_total: 129,
      order_items: [],
      users: { id: 99, first_name: 'Juan' },
      order_promotions: [],
      coupon_uses: [],
      order_installments: [],
    };

    /** Arranque común del camino que llega hasta el commit. */
    const arrangeEditableDraft = () => {
      mockPrismaService.orders.findFirst
        .mockResolvedValueOnce(draftOrder as any)
        .mockResolvedValue(persistedOrder as any);
      mockPrismaService.store_users.findFirst.mockResolvedValue({ id: 1 });
      mockPrismaService.addresses.findFirst.mockResolvedValue({
        country_code: 'CO', city: 'Bogotá', state_province: 'Bogotá',
      } as any);
      // P0-1: el editor resuelve la tasa con `resolveLineTaxesForOrder`
      // (`products.findMany` → asignaciones). IVA 19 % AGREGADO sobre la base
      // 100 ⇒ 19, el mismo número que `persistedOrder` declara.
      mockPrismaService.products.findMany.mockResolvedValue([
        productTaxRow(1, {
          id: 10,
          name: 'IVA 19%',
          rate: 0.19,
          is_inclusive: false,
        }),
      ] as any);
      mockPrismaService.product_variants.findMany.mockResolvedValue([]);
      mockPrismaService.shipping_methods.findFirst.mockResolvedValue({
        id: 5,
        store_id: 1,
        type: 'delivery',
        is_active: true,
      });
      mockPrismaService.shipping_rates.findFirst.mockResolvedValue({
        id: 7,
        shipping_method_id: 5,
        base_cost: 10,
        is_active: true,
      });
      mockPrismaService.orders.updateMany.mockResolvedValue({ count: 1 } as any);
      mockPrismaService.orders.update.mockResolvedValue({} as any);
      mockPrismaService.order_items.deleteMany.mockResolvedValue({ count: 0 });
      mockPrismaService.order_items.createMany.mockResolvedValue({ count: 1 });
      mockPrismaService.order_items.findMany.mockResolvedValue([]);
      mockPrismaService.order_promotions.deleteMany.mockResolvedValue({
        count: 0,
      });
      // C.8 — el editor ahora resuelve el IVA de la línea del catálogo
      // (ADR-05) en vez de confiar en `tax_amount_item` del DTO. `fullDto`
      // trae `product_id: 1, unit_price: 100, tax_rate: 0.19`; esta tasa
      // hace que el servidor resuelva el mismo 19 (`tax_amount: 19`) que
      // `persistedOrder` ya declaraba, pero por el camino correcto.
      mockPrismaService.product_tax_assignments.findMany.mockResolvedValue([
        {
          product_id: 1,
          tax_categories: {
            is_inclusive: false,
            tax_rates: [{ rate: 0.19, is_inclusive: false }],
          },
        },
      ] as any);
    };

    it('caja leída con su código por quien no tiene listas: el editor guarda $30.000 y 6 unidades', async () => {
      setupContext();
      const contextSpy = spyContext(['store:orders:update']);
      const tables = ['price_tiers', 'product_price_tier_assignments', 'product_price_tier_overrides'];
      try {
        arrangeEditableDraft();
        mockPrismaService.orders.findFirst
          .mockReset()
          .mockResolvedValueOnce(draftOrder as any)
          .mockResolvedValue({ ...persistedOrder, subtotal_amount: 30000, tax_amount: 0, grand_total: 30010 } as any);
        mockPrismaService.products.findMany.mockResolvedValue([
          { id: 1, base_price: 6000, product_tax_assignments: [] },
        ] as any);
        mockPrismaService.products.findUnique.mockResolvedValue({
          id: 1, name: 'Test product', product_type: 'simple', product_variants: [],
        } as any);
        Object.assign(mockPrismaService, {
          price_tiers: {
            findMany: jest.fn().mockResolvedValue([
              { id: 5, name: 'Caja x6', is_active: true, is_package_unit: true, units_per_package: 6, discount_percentage: 0, adjustment_type: 'percent_discount', adjustment_value: null, amount_scope: 'per_unit' },
            ]),
          },
          product_price_tier_assignments: {
            findMany: jest.fn().mockResolvedValue([{ product_id: 1, price_tier_id: 5, barcode: '770' }]),
          },
          product_price_tier_overrides: {
            findMany: jest.fn().mockResolvedValue([
              { product_id: 1, price_tier_id: 5, variant_id: null, override_price: 30000, override_units_per_package: null },
            ]),
          },
        });
        mockPrismaService.order_items.create.mockClear();
        mockPrismaService.order_items.createMany.mockClear();
        await service.updateOrderFromEditor(500, {
          ...fullDto,
          items: [
            { product_id: 1, product_name: 'Test product', quantity: 1, unit_price: 6000, final_unit_price: 6000, total_price: 6000, applied_price_tier_id: 5, scanned_barcode: '770' },
          ],
        });
        const rows = [
          ...mockPrismaService.order_items.create.mock.calls.map(([arg]: any[]) => arg.data),
          ...mockPrismaService.order_items.createMany.mock.calls.flatMap(([arg]: any[]) => arg.data),
        ];
        expect(rows).toHaveLength(1);
        expect(rows.map((row: any) => [Number(row.final_unit_price), Number(row.total_price), Number(row.stock_units_consumed)])).toEqual([[30000, 30000, 6]]);
        // QUI-1435 — la promoción recibe la caja con sus unidades.
        const quotes = mockPromotionEngine.quoteDiscounts.mock.calls as any[][];
        expect(quotes[quotes.length - 1][0].items[0]).toMatchObject({ applied_price_tier_id: 5, stock_units_consumed: 6 });
      } finally {
        contextSpy.mockRestore();
        for (const table of tables) delete (mockPrismaService as any)[table];
      }
    });

    it('QUI-1547 · DINERO: un pedido por cobrar debe el total nuevo (solo sin pagos ni crédito)', async () => {
      setupContext();
      const contextSpy = spyContext();
      try {
        arrangeEditableDraft();
        mockPrismaService.products.findUnique.mockResolvedValue({
          id: 1, name: 'Test product', product_type: 'simple', product_variants: [],
        } as any);
        mockPrismaService.orders.updateMany.mockClear();
        await service.updateOrderFromEditor(500, fullDto);
        const owed = mockPrismaService.orders.updateMany.mock.calls
          .map(([arg]: any[]) => arg)
          .filter((arg) => arg.data.remaining_balance != null);
        expect(owed).toHaveLength(1);
        expect(Number(owed[0].data.remaining_balance)).toBe(129);
        expect(owed[0].where).toEqual({
          id: 500,
          store_id: 1,
          total_paid: 0,
          AND: [
            { OR: [{ payment_form: null }, { payment_form: { not: '2' } }] },
            {
              OR: [
                { remaining_balance: { gt: 0 } },
                { delivery_type: 'home_delivery', grand_total: 0 },
              ],
            },
          ],
        });
      } finally {
        contextSpy.mockRestore();
      }
    });

    it('actualiza un draft con items + cliente + envío y devuelve la orden completa', async () => {
      setupContext();
      const contextSpy = spyContext();
      try {
        arrangeEditableDraft();
        // F-164 — `arrangeEditableDraft` no cubre `products.findUnique`;
        // el validator de variantes (dentro de la transacción, antes del
        // claim) lo necesita para no cortar en SYS_NOT_FOUND_001. Mismo
        // patrón que las specs "PERMITE editar..." más abajo.
        mockPrismaService.products.findUnique.mockResolvedValue({
          id: 1,
          name: 'Test product',
          product_type: 'simple',
          product_variants: [],
        } as any);

        const result = await service.updateOrderFromEditor(500, fullDto);

        // La respuesta es la orden persistida completa, no un eco del DTO.
        expect(result).toBeDefined();
        expect((result as any).id).toBe(500);
        expect(Number((result as any).grand_total)).toBe(129);
        expect((result as any).order_items).toBeDefined();
        expect((result as any).users).toBeDefined();

        // Claim atómico ejecutado sobre estados editables únicamente.
        expect(mockPrismaService.orders.updateMany).toHaveBeenCalledWith(
          expect.objectContaining({
            where: expect.objectContaining({
              id: 500,
              store_id: 1,
              state: { in: ['created', 'draft'] },
            }),
          }),
        );

        // Draft: no se libera ni se crea reserva de stock.
        expect(
          mockStockLevelManager.releaseReservationsByReference,
        ).not.toHaveBeenCalled();
      } finally {
        contextSpy.mockRestore();
      }
    });

    describe('QUI-1259: crédito con abono', () => {
      const credit = { payment_form: '2', total_paid: 0, payments: [] };
      let row: Record<string, unknown>;
      let contextSpy: jest.SpyInstance;
      const setup = (extra: Record<string, unknown>) => {
        setupContext();
        contextSpy = spyContext();
        arrangeEditableDraft();
        mockPrismaService.products.findUnique.mockResolvedValue({
          id: 1, name: 'Test product', product_type: 'simple', product_variants: [],
        } as any);
        row = { ...persistedOrder, ...credit, ...extra };
        mockPrismaService.orders.findFirst.mockReset().mockImplementation(async () => ({ ...row }));
        for (const table of ['orders', 'order_items'] as const) {
          for (const write of ['update', 'updateMany', 'deleteMany', 'create', 'createMany']) {
            (mockPrismaService as any)[table][write]?.mockClear();
          }
        }
        useRealCreditAbonoRule();
      };
      const edit = () => service.updateOrderFromEditor(500, fullDto);
      const expectNothingWritten = () => {
        expect(mockPrismaService.orders.update).not.toHaveBeenCalled();
        expect(mockPrismaService.orders.updateMany).not.toHaveBeenCalled();
        expect(mockPrismaService.order_items.deleteMany).not.toHaveBeenCalled();
        expect(mockPrismaService.order_items.create).not.toHaveBeenCalled();
      };
      afterEach(() => {
        mockPrismaService.orders.findFirst.mockReset();
        mockOrderFlowService.assertNoCreditAbono.mockReset().mockResolvedValue(undefined);
        contextSpy.mockRestore();
      });

      it.each(CREDIT_ABONO_CASES)('%s: rechaza antes de abrir la transacción', async (_label, extra) => {
        setup(extra);
        mockPrismaService.$transaction.mockClear();
        await expect(edit()).rejects.toMatchObject({ errorCode: 'ORD_EDIT_CREDIT_PAID_001' });
        expect(mockPrismaService.$transaction).not.toHaveBeenCalled();
        expectNothingWritten();
      });

      it('el abono entra con la edición abierta: rechaza dentro de la transacción sin escribir', async () => {
        setup({});
        mockPrismaService.$transaction.mockImplementationOnce((callback: any) => {
          row = { ...row, total_paid: 20 };
          return callback(mockPrismaService);
        });
        await expect(edit()).rejects.toMatchObject({ errorCode: 'ORD_EDIT_CREDIT_PAID_001' });
        expectNothingWritten();
      });

      it.each([
        ['crédito sin abono', {}],
        ['contado', { payment_form: '1' }],
      ])('%s: se edita como antes', async (_label, extra) => {
        setup(extra);
        await edit();
        expect(mockPrismaService.order_items.create).toHaveBeenCalledTimes(1);
        expect(mockPrismaService.orders.update).toHaveBeenCalled();
      });
    });

    describe('QUI-1435: orden guardada con el código de promoción MARTES10 (10 %)', () => {
      const saved = { promotion_id: 7, promotions: { code: 'MARTES10', is_auto_apply: false } };
      let contextSpy: jest.SpyInstance;
      /** Guarda con ese código y devuelve lo que quedó escrito en la orden. */
      const save = async (code: { coupon_code?: string | null }, items = fullDto.items, fixed?: number) => {
        setupContext();
        contextSpy = spyContext();
        arrangeEditableDraft();
        mockPrismaService.products.findUnique.mockResolvedValue({
          id: 1, name: 'Test product', product_type: 'simple', product_variants: [],
        } as any);
        mockPrismaService.order_promotions.findMany.mockResolvedValue([saved]);
        mockPrismaService.order_promotions.createMany.mockClear();
        mockPrismaService.promotions.updateMany.mockClear();
        let written: any = {};
        mockPrismaService.orders.update.mockImplementation(async ({ data }: any) => {
          written = { ...written, ...data };
          return {};
        });
        mockPrismaService.orders.findFirst.mockReset().mockImplementation(async () => ({
          ...persistedOrder, coupon_code: 'MARTES10', coupon_id: null, ...written,
        }));
        // Motor: el 10 % de $119 solo si la promoción sigue pedida.
        mockPromotionEngine.quoteDiscounts.mockImplementation((async (input: any) => {
          const amount = fixed ?? (input.manual_promotion_ids.includes(7) ? 11.9 : 0);
          return {
            total_discount: amount, applied_promotions: [], items: [],
            order_promotions_snapshot: amount ? [{ promotion_id: 7, discount_amount: amount }] : [],
          };
        }) as any);
        await service.updateOrderFromEditor(500, { ...fullDto, ...code, items });
        return written;
      };
      afterEach(() => {
        mockPrismaService.orders.findFirst.mockReset();
        mockPrismaService.orders.update.mockReset();
        mockPrismaService.order_promotions.findMany.mockReset().mockResolvedValue([]);
        mockPromotionEngine.quoteDiscounts.mockImplementation(async () => ({
          subtotal: 100, total_discount: 0, promotional_subtotal: 100,
          applied_promotions: [], items: [], order_promotions_snapshot: [], tier_progress: [],
        }));
        contextSpy.mockRestore();
      });

      it('quitar el código lo quita de la orden y devuelve su uso', async () => {
        const written = await save({ coupon_code: null });
        expect(written).toMatchObject({ discount_amount: 0, tax_amount: 19, grand_total: 129, coupon_code: null });
        expect(mockPrismaService.order_promotions.createMany).not.toHaveBeenCalled();
        expect(mockPrismaService.promotions.updateMany).toHaveBeenCalledWith({
          where: { id: { in: [7] }, usage_count: { gt: 0 } },
          data: { usage_count: { decrement: 1 } },
        });
      });

      it('cambiarlo por un cupón del 10 % descuenta una sola vez', async () => {
        mockCouponsService.validate.mockResolvedValueOnce({
          valid: true, coupon_id: 9, code: 'DIEZ', discount_amount: 11.9,
        });
        const written = await save({ coupon_code: 'DIEZ' });
        expect((mockCouponsService.validate.mock.calls.at(-1) as any)[0].cart_subtotal).toBe(119);
        expect(written).toMatchObject({ discount_amount: 10, grand_total: 117.1, coupon_id: 9, coupon_code: 'DIEZ' });
      });

      it('QUI-1492: un cupón que va a su producto no baja lo demás y recibe la promoción de la línea', async () => {
        const bag = { product_name: 'Bolsa', quantity: 1, unit_price: 50, final_unit_price: 50, total_price: 50, tax_amount_item: 0, tax_rate: 0 };
        mockCouponsService.validate.mockImplementationOnce((async (dto: any) => {
          const left = dto.items[0].line_total - dto.items[0].promotion_discount;
          return { valid: true, coupon_id: 9, code: 'PREMIO', discount_amount: left, discount_by_line: [left] };
        }) as any);
        // Promoción de $16,90 de toda la orden: $11,90 del producto y $5 de la bolsa.
        const written = await save({ coupon_code: 'PREMIO' }, [bag, fullDto.items[0]], 16.9);
        expect((mockCouponsService.validate.mock.calls.at(-1) as any)[0].items).toEqual([
          expect.objectContaining({ product_id: 1, line_total: 119, promotion_discount: 11.9 }),
        ]);
        // La bolsa queda en $45 y el producto en $0; más $10 de envío.
        expect(written).toMatchObject({ discount_amount: 105, tax_amount: 0, grand_total: 55 });
      });

      it('si quien guarda no menciona el código (app móvil), la orden lo conserva', async () => {
        expect(await save({})).toMatchObject({ discount_amount: 10, tax_amount: 17.1, grand_total: 117.1 });
      });
    });

    // Hotfix G — el editor borra y recrea las líneas; la nota de cocina de
    // cada ítem (KDS, comanda, producción) no puede perderse al guardar.
    describe('hotfix G: nota por ítem al guardar desde el editor', () => {
      const PREVIOUS_NOTE = 'Sin cebolla\nBien cocido\n' + 'x'.repeat(250);
      const arrangeWithPreviousNote = () => {
        arrangeEditableDraft();
        mockPrismaService.products.findUnique.mockResolvedValue({
          id: 1,
          name: 'Test product',
          product_type: 'simple',
          product_variants: [],
        } as any);
        mockPrismaService.order_items.findMany.mockResolvedValue([
          {
            id: 10,
            order_id: 500,
            product_id: 1,
            product_variant_id: null,
            product_name: 'Test product',
            quantity: 3,
            unit_price: 80,
            total_price: 240,
            notes: PREVIOUS_NOTE,
            order_item_taxes: [],
            order_item_options: [],
          },
        ] as any);
      };
      const createdNotes = () =>
        mockPrismaService.order_items.create.mock.calls.map(
          ([arg]: any[]) => arg.data.notes,
        );

      it('sin `notes` en la línea conserva la nota previa del mismo producto', async () => {
        setupContext();
        const contextSpy = spyContext();
        try {
          arrangeWithPreviousNote();
          await service.updateOrderFromEditor(500, fullDto);
          expect(createdNotes()).toEqual([PREVIOUS_NOTE]);
        } finally {
          contextSpy.mockRestore();
        }
      });

      it('con `notes` en la línea guarda la nueva nota', async () => {
        setupContext();
        const contextSpy = spyContext();
        try {
          arrangeWithPreviousNote();
          await service.updateOrderFromEditor(500, {
            ...fullDto,
            items: [{ ...fullDto.items[0], notes: ' Nueva\nnota ' }],
          });
          expect(createdNotes()).toEqual(['Nueva\nnota']);
        } finally {
          contextSpy.mockRestore();
        }
      });
    });

    it('orden creada (no borrador): reserva las líneas nuevas resolviendo la bodega con la tx del editor', async () => {
      setupContext();
      const contextSpy = spyContext();
      try {
        arrangeEditableDraft();
        mockPrismaService.orders.findFirst
          .mockReset()
          .mockResolvedValueOnce({ ...draftOrder, state: 'created' } as any)
          .mockResolvedValue({ ...persistedOrder, state: 'created' } as any);
        mockPrismaService.products.findUnique.mockResolvedValue({
          id: 1,
          name: 'Test product',
          product_type: 'simple',
          product_variants: [],
        } as any);
        mockPrismaService.order_items.findMany.mockResolvedValue([
          {
            id: 1,
            product_id: 1,
            product_variant_id: null,
            quantity: 1,
            stock_units_consumed: null,
            products: { id: 1, track_inventory: true },
          },
        ] as any);

        await service.updateOrderFromEditor(500, fullDto);

        // Sin `tx` la consulta pide otra conexión del pool con la transacción
        // del editor abierta: bajo carga el pool se agota y el editor vence.
        expect(mockStockLevelManager.getDefaultLocationForProduct).toHaveBeenCalledWith(
          1, undefined, mockPrismaService,
        );
        // La reserva sigue cayendo en esa bodega, dentro de la misma tx.
        expect(mockStockLevelManager.reserveStock).toHaveBeenCalledWith(
          1, undefined, 1, 1, 'order', 500,
          expect.anything(), true, mockPrismaService,
          undefined, false, undefined, false,
        );
      } finally {
        contextSpy.mockRestore();
      }
    });

    it('QUI-1501 — el editor conserva las líneas canceladas y no vuelve a apartarles inventario', async () => {
      setupContext();
      const contextSpy = spyContext();
      try {
        arrangeEditableDraft();
        mockPrismaService.orders.findFirst
          .mockReset()
          .mockResolvedValueOnce(editableOrder as any)
          .mockResolvedValue(persistedOrder as any);
        mockPrismaService.products.findUnique.mockResolvedValue({
          id: 1, name: 'Test product', product_type: 'simple', product_variants: [],
        } as any);
        const active = { id: 1, product_id: 1, product_variant_id: null, quantity: 1, products: { id: 1, track_inventory: true }, cancelled_at: null };
        const cancelled = { ...active, id: 2, quantity: 5, cancelled_at: new Date('2026-12-01T10:00:00Z') };
        mockPrismaService.order_items.findMany.mockImplementation(async ({ where }: any) =>
          where.cancelled_at === null ? [active] : [active, cancelled],
        );
        mockStockLevelManager.reserveStock.mockClear();
        mockPrismaService.order_items.deleteMany.mockClear();

        await service.updateOrderFromEditor(500, fullDto);

        expect(mockPrismaService.order_items.deleteMany).toHaveBeenCalledWith({
          where: { order_id: 500, cancelled_at: null },
        });
        expect(mockStockLevelManager.reserveStock).toHaveBeenCalledTimes(1);
        expect(mockStockLevelManager.reserveStock.mock.calls[0][3]).toBe(1);
        // La cancelada (5 × $100) no entra al total: 100 + IVA 19 + envío 10.
        const totals = mockPrismaService.orders.updateMany.mock.calls
          .concat(mockPrismaService.orders.update.mock.calls)
          .map(([arg]: any[]) => arg.data.grand_total)
          .filter((total: unknown) => total != null)
          .map(Number);
        expect(totals.length).toBeGreaterThan(0);
        for (const total of totals) expect(total).toBe(129);
      } finally {
        contextSpy.mockRestore();
        mockPrismaService.order_items.findMany.mockReset();
      }
    });

    it('QUI-650 — línea con comanda/movimientos -> 409 ORD_EDIT_LINES_LOCKED_001 sin deleteMany', async () => {
      setupContext();
      const contextSpy = spyContext();
      try {
        arrangeEditableDraft();
        mockPrismaService.products.findUnique.mockResolvedValue({
          id: 1, name: 'Test product', product_type: 'simple', product_variants: [],
        } as any);
        mockPrismaService.order_items.findFirst.mockResolvedValue({ id: 77 } as any);

        await expect(service.updateOrderFromEditor(500, fullDto)).rejects.toMatchObject({
          errorCode: ErrorCodes.ORD_EDIT_LINES_LOCKED_001.code,
        });
        expect(mockPrismaService.order_items.deleteMany).not.toHaveBeenCalled();
        const where = mockPrismaService.order_items.findFirst.mock.calls[0][0].where;
        expect(Object.keys(where.OR.reduce((a: any, c: any) => ({ ...a, ...c }), {}))).toEqual(
          ['kitchen_ticket_items', 'inventory_transactions', 'refund_items', 'financial_lines'],
        );
      } finally {
        mockPrismaService.order_items.findFirst.mockReset();
        contextSpy.mockRestore();
      }
    });

    /**
     * N1 (PR #1003): `PUT /orders/:id/editor` recrea las líneas igual que
     * `PUT /items`; mismo contrato para las adiciones de la línea.
     */
    /**
     * QUI-1123 pulido — POS «Editar orden»: as a cashier, when I schedule (or move) a
     * 2-day tour while editing an order, it occupies its 2 days and the professional is
     * checked like a POS sale; a reservation that does not move is saved as before.
     */
    describe('QUI-1123 pulido: reservas agendadas desde el editor', () => {
      const tourLine = (booking: Record<string, unknown>) => ({
        ...fullDto,
        items: [{ ...fullDto.items[0], booking }],
      });
      let bookingsCreate: jest.Mock;
      let bookingsUpdate: jest.Mock;
      let resolveEditorSlot: jest.Mock;
      const arrangeBookings = (existing: Record<string, unknown> | null) => {
        arrangeEditableDraft();
        mockPrismaService.products.findUnique.mockResolvedValue({
          id: 1, name: 'Test product', product_type: 'simple', product_variants: [],
        } as any);
        mockPrismaService.products.findFirst.mockResolvedValue({
          service_pricing_type: 'per_session', requires_booking: true, requires_station: false, rental_pricing_mode: null,
        } as any);
        mockPrismaService.order_items.findMany.mockImplementation((async (args: any) =>
          args?.select?.id ? [{ id: 61, product_id: 1, product_variant_id: null }] : []) as any);
        bookingsCreate = jest.fn().mockResolvedValue({ id: 70 });
        bookingsUpdate = jest.fn().mockResolvedValue({});
        Object.assign(mockPrismaService.bookings as any, {
          findFirst: jest.fn().mockResolvedValue(existing),
          create: bookingsCreate,
          update: bookingsUpdate,
        });
        resolveEditorSlot = jest.fn(async (_tx: unknown, input: any) => {
          input.booking.end_time = '09:00';
          return { endDate: '2030-01-12', providerId: 5 };
        });
        (service as any).orderLineBookings = { resolveEditorSlot, quotePlanLine: jest.fn().mockResolvedValue(null) };
      };
      afterEach(() => {
        delete (service as any).orderLineBookings;
        for (const key of ['findFirst', 'create', 'update']) delete (mockPrismaService.bookings as any)[key];
        mockPrismaService.order_items.findMany.mockReset();
      });

      it('un tour de 2 días agendado desde el editor se guarda con end_date D+2 y el validador del POS', async () => {
        setupContext();
        const contextSpy = spyContext();
        try {
          arrangeBookings(null);
          await service.updateOrderFromEditor(500, tourLine({ provider_id: 5, date: '2030-01-10', start_time: '09:00', end_time: '09:00' }));
          expect(resolveEditorSlot).toHaveBeenCalledWith(
            expect.anything(),
            expect.objectContaining({ storeId: 1, productId: 1, productVariantId: null, customerId: 99 }),
          );
          expect(bookingsCreate).toHaveBeenCalledWith(
            expect.objectContaining({
              data: expect.objectContaining({
                date: new Date('2030-01-10'), start_time: '09:00', end_time: '09:00', end_date: new Date('2030-01-12'), provider_id: 5,
              }),
            }),
          );
        } finally {
          contextSpy.mockRestore();
        }
      });

      it('QUI-1501: dos citas del mismo servicio siguen cada una a su línea recreada, sin cambiar de prefijo', async () => {
        setupContext();
        const contextSpy = spyContext();
        try {
          arrangeBookings(null);
          mockPrismaService.order_items.findMany.mockImplementation((async (args: any) =>
            args?.select?.id
              ? [61, 62].map((id) => ({ id, product_id: 1, product_variant_id: null }))
              : []) as any);
          // Dos líneas de $100 + IVA 19 y envío 10.
          mockPrismaService.orders.findFirst.mockReset();
          mockPrismaService.orders.findFirst
            .mockResolvedValueOnce(draftOrder as any)
            .mockResolvedValue({ ...persistedOrder, subtotal_amount: 200, tax_amount: 38, grand_total: 248 } as any);
          const saved = { product_id: 1, product_variant_id: null, provider_id: 5, date: new Date('2030-01-10T00:00:00Z'), start_time: '09:00', end_time: '10:00' };
          (mockPrismaService.bookings as any).findFirst.mockImplementation(async ({ where }: any) => ({
            ...saved, id: where.id, cart_item_id: where.id === 31 ? 'cart-21' : null,
          }));
          const block = (booking_id: number) => tourLine({
            booking_id, provider_id: 5, date: '2030-01-10', start_time: '09:00', end_time: '10:00',
          }).items[0];
          await service.updateOrderFromEditor(500, { ...fullDto, items: [block(31), block(32)] } as any);
          expect(bookingsUpdate.mock.calls.map(([arg]) => [arg.where.id, arg.data.cart_item_id])).toEqual([
            [31, 'cart-61'],
            [32, 'oi-62'],
          ]);
        } finally {
          contextSpy.mockRestore();
        }
      });

      it('QUI-1501: con solo booking_id la cita sigue a su línea sin reagendarse, aunque ya haya empezado', async () => {
        setupContext();
        const contextSpy = spyContext();
        const releaseBooking = jest.fn();
        const allocateBooking = jest.fn();
        const previous = (service as any).allocationCoordinator;
        try {
          arrangeBookings({ id: 31, cart_item_id: 'cart-21', product_id: 1, product_variant_id: null, provider_id: 5, date: new Date('2020-01-10T00:00:00Z'), start_time: '09:00', end_time: '10:00' });
          mockPrismaService.products.findFirst.mockResolvedValue({
            service_pricing_type: 'per_session', requires_booking: true, requires_station: true, rental_pricing_mode: null,
          } as any);
          mockPrismaService.products.findMany.mockResolvedValue([
            { ...productTaxRow(1, { id: 10, name: 'IVA 19%', rate: 0.19, is_inclusive: false }), requires_station: true },
          ] as any);
          (service as any).allocationCoordinator = { releaseBooking, allocateBooking };
          await service.updateOrderFromEditor(500, tourLine({ booking_id: 31 }));
          expect(bookingsUpdate.mock.calls).toEqual([
            [{ where: { id: 31 }, data: { cart_item_id: 'cart-61' } }],
          ]);
          expect(releaseBooking).not.toHaveBeenCalled();
          expect(allocateBooking).not.toHaveBeenCalled();
          expect(resolveEditorSlot).not.toHaveBeenCalled();
        } finally {
          (service as any).allocationCoordinator = previous;
          contextSpy.mockRestore();
        }
      });

      it('reagendar el tour desde el editor recalcula el fin y no choca consigo mismo', async () => {
        setupContext();
        const contextSpy = spyContext();
        try {
          arrangeBookings({ id: 31, product_id: 1, product_variant_id: null, provider_id: 5, date: new Date('2030-01-10T00:00:00Z'), start_time: '09:00', end_time: '09:00' });
          await service.updateOrderFromEditor(500, tourLine({ booking_id: 31, provider_id: 5, date: '2030-01-15', start_time: '14:00', end_time: '14:00' }));
          expect(resolveEditorSlot).toHaveBeenCalledWith(
            expect.anything(),
            expect.objectContaining({ excludeBookingId: 31, booking: expect.objectContaining({ date: '2030-01-15', start_time: '14:00' }) }),
          );
          expect(bookingsUpdate).toHaveBeenCalledWith(
            expect.objectContaining({ data: expect.objectContaining({ date: new Date('2030-01-15'), end_date: new Date('2030-01-12') }) }),
          );
        } finally {
          contextSpy.mockRestore();
        }
      });

      it('no regresión: una reserva que no se mueve se guarda como antes (sin revalidar ni tocar end_date)', async () => {
        setupContext();
        const contextSpy = spyContext();
        try {
          arrangeBookings({ id: 31, product_id: 1, product_variant_id: null, provider_id: 5, date: new Date('2030-01-10T00:00:00Z'), start_time: '06:00', end_time: '06:00' });
          // The POS resends the day-long fallback end time; the booking does not move.
          await service.updateOrderFromEditor(500, tourLine({ booking_id: 31, provider_id: 5, date: '2030-01-10', start_time: '06:00', end_time: '23:59' }));
          expect(resolveEditorSlot).not.toHaveBeenCalled();
          const data = bookingsUpdate.mock.calls[0][0].data;
          expect(data).not.toHaveProperty('end_date');
          expect(data.end_time).toBe('23:59');
        } finally {
          contextSpy.mockRestore();
        }
      });
    });

    describe('N1: adiciones del borrador en el editor', () => {
      const optionRow = {
        id: 501,
        store_id: 1,
        order_item_id: 900,
        option_id: 77,
        group_name: 'Relleno',
        option_name: 'Arequipe',
        scope: 'per_unit',
        price_delta: '20.00',
        component_type: 'ingredient',
        component_product_id: 40,
        component_variant_id: null,
        quantity: '0.0500',
        uom: 'kg',
        created_at: new Date('2026-10-29T10:00:00Z'),
      };
      const previousLine = {
        product_id: 1,
        product_variant_id: null,
        quantity: 1,
        weight: null,
        price_unit_quantity: null,
        applied_price_tier_id: null,
        unit_price: '100.00',
        total_price: '100.00',
        tax_rate: '0.19',
        tax_amount_item: '19.00',
        final_unit_price: '119.00',
        order_item_taxes: [],
        order_item_options: [optionRow],
      };
      const customLine = {
        product_name: 'Bolsa',
        item_type: 'custom',
        quantity: 1,
        unit_price: 5,
        total_price: 5,
      };
      /** La fila recargada declara los totales que el editor debe persistir. */
      const arrangeWithOptions = (subtotal: number, tax: number) => {
        arrangeEditableDraft();
        mockPrismaService.orders.findFirst.mockReset();
        mockPrismaService.orders.findFirst
          .mockResolvedValueOnce(draftOrder as any)
          .mockResolvedValue({
            ...persistedOrder,
            subtotal_amount: subtotal,
            tax_amount: tax,
            grand_total: subtotal + tax + 10,
          } as any);
        mockPrismaService.products.findUnique.mockResolvedValue({
          id: 1, name: 'Test product', product_type: 'simple', product_variants: [],
        } as any);
        mockPrismaService.order_items.findMany.mockResolvedValue([previousLine] as any);
      };
      const createdLines = () =>
        mockPrismaService.order_items.create.mock.calls.map(
          (call: any[]) => call[0].data,
        );

      it('agregar otro producto conserva las adiciones de la línea que sigue igual', async () => {
        setupContext();
        const contextSpy = spyContext();
        try {
          arrangeWithOptions(105, 19);
          await service.updateOrderFromEditor(500, {
            ...fullDto,
            items: [fullDto.items[0], customLine],
          });

          const [kept, added] = createdLines();
          expect(kept.order_item_options).toEqual({
            create: [
              {
                store_id: 1,
                option_id: 77,
                group_name: 'Relleno',
                option_name: 'Arequipe',
                scope: 'per_unit',
                price_delta: '20.00',
                component_type: 'ingredient',
                component_product_id: 40,
                component_variant_id: null,
                quantity: '0.0500',
                uom: 'kg',
              },
            ],
          });
          expect(Number(kept.unit_price)).toBe(100);
          expect(added.order_item_options).toBeUndefined();
          expect(mockPrismaService.order_items.findMany).toHaveBeenCalledWith(
            expect.objectContaining({
              include: expect.objectContaining({ order_item_options: true }),
            }),
          );
        } finally {
          contextSpy.mockRestore();
        }
      });

      it('QUI-1357: guardar desde el editor conserva el motivo y quién cambió el precio', async () => {
        setupContext();
        const contextSpy = spyContext();
        try {
          arrangeWithOptions(105, 19);
          mockPrismaService.order_items.findMany.mockResolvedValue([
            { ...previousLine, is_price_overridden: true, price_override_reason: 'Convenio', price_overridden_by_user_id: 9 },
          ] as any);
          await service.updateOrderFromEditor(500, {
            ...fullDto,
            items: [fullDto.items[0], customLine],
          });

          const [kept, added] = createdLines();
          expect(kept).toMatchObject({
            is_price_overridden: true,
            price_override_reason: 'Convenio',
            price_overridden_by_user_id: 9,
          });
          expect(Number(kept.unit_price)).toBe(100);
          expect(added.is_price_overridden).toBe(false);
          expect(added.price_override_reason).toBeUndefined();
        } finally {
          contextSpy.mockRestore();
        }
      });

      it('quitar la línea con adiciones la borra junto con sus adiciones', async () => {
        setupContext();
        const contextSpy = spyContext();
        try {
          arrangeWithOptions(5, 0);
          await service.updateOrderFromEditor(500, {
            ...fullDto,
            items: [customLine],
          });

          const lines = createdLines();
          expect(lines).toHaveLength(1);
          expect(lines[0].order_item_options).toBeUndefined();
          expectOptionsDeletedBeforeLines(500);
        } finally {
          contextSpy.mockRestore();
        }
      });

      it('cambiar la línea con adiciones se rechaza con 409 antes de borrar nada', async () => {
        setupContext();
        const contextSpy = spyContext();
        try {
          arrangeWithOptions(200, 38);
          await expect(
            service.updateOrderFromEditor(500, {
              ...fullDto,
              items: [{ ...fullDto.items[0], quantity: 2, total_price: 200 }],
            }),
          ).rejects.toMatchObject({
            errorCode: ErrorCodes.OPT_DRAFT_LINE_LOCKED.code,
          });
          expect(ErrorCodes.OPT_DRAFT_LINE_LOCKED.httpStatus).toBe(409);
          expect(mockPrismaService.order_items.deleteMany).not.toHaveBeenCalled();
          expect(mockPrismaService.order_items.create).not.toHaveBeenCalled();
        } finally {
          contextSpy.mockRestore();
        }
      });

      it('N2: una línea nueva con adiciones se rechaza con 409 antes de escribir', async () => {
        setupContext();
        const contextSpy = spyContext();
        try {
          arrangeWithOptions(205, 38);
          await expect(
            service.updateOrderFromEditor(500, {
              ...fullDto,
              items: [fullDto.items[0], { ...fullDto.items[0], option_ids: [77] }],
            } as any),
          ).rejects.toMatchObject({
            errorCode: ErrorCodes.OPT_DRAFT_ADD_LOCKED.code,
          });
          expect(mockPrismaService.order_items.deleteMany).not.toHaveBeenCalled();
          expect(mockPrismaService.order_items.create).not.toHaveBeenCalled();
          expect(mockPrismaService.orders.update).not.toHaveBeenCalled();
        } finally {
          // El rechazo ocurre antes de leer la orden: los `Once` sin consumir
          // no deben filtrarse a las pruebas siguientes.
          mockPrismaService.orders.findFirst.mockReset();
          contextSpy.mockRestore();
        }
      });
    });

    it('QUI-650 — helpers de updateOrderItems/editor: pre-check y P2003 -> ORD_EDIT_LINES_LOCKED_001', async () => {
      const tx: any = {
        order_items: {
          findFirst: jest.fn().mockResolvedValue({ id: 1 }),
          deleteMany: jest.fn(),
        },
        order_item_options: { deleteMany: jest.fn() },
      };
      await expect((service as any).assertOrderLinesNotLockedInTx(tx, 9)).rejects.toMatchObject({
        errorCode: 'ORD_EDIT_LINES_LOCKED_001',
      });
      expect(tx.order_items.deleteMany).not.toHaveBeenCalled();

      tx.order_items.findFirst.mockResolvedValue(null);
      await expect((service as any).assertOrderLinesNotLockedInTx(tx, 9)).resolves.toBeUndefined();

      tx.order_items.deleteMany.mockRejectedValue(
        new Prisma.PrismaClientKnownRequestError('fk', { code: 'P2003', clientVersion: 'x' }),
      );
      await expect((service as any).deleteOrderItemsMappingLockInTx(tx, 9)).rejects.toMatchObject({
        errorCode: 'ORD_EDIT_LINES_LOCKED_001',
      });
    });

    it('QUI-650 — hasPendingKitchen usa solo la ÚLTIMA fila KDS de la línea', () => {
      const build = (rows: any[], cancelled_at: Date | null = null) =>
        (service as any).buildOrderAvailableActions(
          { state: 'processing', order_items: [{ id: 1, cancelled_at, kitchen_ticket_items: rows }], payments: [] },
          false,
        );
      const reasons = (acts: any[]) => acts.map((a) => a.reason);
      const pendingCode = ErrorCodes.ORDER_HAS_PENDING_KITCHEN_ITEMS.code;
      // Fila vieja pending superada por una última delivered: no bloquea.
      expect(reasons(build([{ id: 2, status: 'delivered' }, { id: 1, status: 'pending' }]))).not.toContain(pendingCode);
      // Última fila pending: sí bloquea.
      expect(reasons(build([{ id: 2, status: 'pending' }, { id: 1, status: 'delivered' }]))).toContain(pendingCode);
      // Misma compuerta que la entrega/despacho: `findOne` entrega la última fila
      // primero; una última fila CANCELADA con una anterior viva también bloquea.
      expect(reasons(build([{ id: 2, status: 'cancelled' }, { id: 1, status: 'pending' }]))).toContain(pendingCode);
    });

    it('QUI-1547 — la dirección que asigna la tienda reemplaza la escrita en el chat', async () => {
      setupContext();
      const contextSpy = spyContext();
      const snapshotAfter = async (shipping_address_id: number | null) => {
        mockPrismaService.orders.update.mockClear();
        arrangeEditableDraft();
        mockPrismaService.orders.findFirst.mockReset()
          .mockResolvedValueOnce({ ...draftOrder, shipping_address_id, shipping_address_snapshot: { address_line1: 'Calle 5' } } as any)
          .mockResolvedValue({ ...persistedOrder, shipping_address_id: 33 } as any);
        mockPrismaService.products.findUnique.mockResolvedValue({
          id: 1, name: 'Test product', product_type: 'simple', product_variants: [],
        } as any);
        await service.updateOrderFromEditor(500, fullDto);
        return mockPrismaService.orders.update.mock.calls
          .map((c: any[]) => c[0].data)
          .find((data: any) => data && 'grand_total' in data)?.shipping_address_snapshot;
      };
      try {
        expect(await snapshotAfter(null)).toBe(Prisma.DbNull);
        expect(await snapshotAfter(33)).toBeUndefined();
      } finally {
        contextSpy.mockRestore();
      }
    });

    it('reutiliza solo la dirección huérfana ya asociada al borrador alias', async () => {
      setupContext();
      const contextSpy = spyContext();
      try {
        arrangeEditableDraft();
        const aliasDraft = {
          ...draftOrder, customer_id: null, customer_alias: 'Portería',
          shipping_address_id: 33,
        };
        mockPrismaService.orders.findFirst.mockReset()
          .mockResolvedValueOnce(aliasDraft as any)
          .mockResolvedValue({
            ...persistedOrder,
            customer_id: null,
            customer_alias: 'Portería',
            shipping_address_id: 33,
          } as any);
        mockPrismaService.store_settings.findFirst.mockResolvedValue({
          settings: { pos: { allow_alias_sales: true } },
        } as any);
        mockPrismaService.products.findUnique.mockResolvedValue({
          id: 1, name: 'Test product', product_type: 'simple', product_variants: [],
        } as any);

        await service.updateOrderFromEditor(500, {
          ...fullDto, customer_id: null, customer_alias: 'Portería',
          shipping_address_id: undefined,
        });

        expect(mockPrismaService.addresses.findFirst).toHaveBeenCalledWith(
          expect.objectContaining({
            where: { id: 33, store_id: 1, user_id: null },
          }),
        );
      } finally {
        contextSpy.mockRestore();
      }
    });

    it('rechaza tomar la dirección huérfana de otro alias de la misma tienda', async () => {
      setupContext();
      const contextSpy = spyContext();
      try {
        arrangeEditableDraft();
        mockPrismaService.orders.findFirst.mockReset().mockResolvedValueOnce({
          ...draftOrder, customer_id: null, customer_alias: 'Portería',
          shipping_address_id: 33,
        } as any);
        mockPrismaService.store_settings.findFirst.mockResolvedValue({
          settings: { pos: { allow_alias_sales: true } },
        } as any);
        await expect(service.updateOrderFromEditor(500, {
          ...fullDto, customer_id: null, customer_alias: 'Portería',
          shipping_address_id: 34,
        })).rejects.toMatchObject({
          errorCode: ErrorCodes.ORD_EDIT_INVALID_SHIPPING_001.code,
        });
        expect(mockPrismaService.orders.updateMany).not.toHaveBeenCalled();
      } finally {
        contextSpy.mockRestore();
      }
    });

    // ----------------------------------------------------------------
    // Impuesto opcional por tarifa de envío — copia en el editor.
    // ----------------------------------------------------------------
    describe('impuesto del envío en el editor', () => {
      const INC_SNAPSHOT = {
        shipping_tax_rate_id: 77,
        shipping_tax_name: 'INC 8%',
        shipping_tax_type: 'inc',
        shipping_tax_rate: 0.08,
        shipping_tax_amount: 0.74,
      };
      let snapshotForRate: jest.Mock;
      const arrangeProduct = () =>
        mockPrismaService.products.findUnique.mockResolvedValue({
          id: 1, name: 'Test product', product_type: 'simple', product_variants: [],
        } as any);
      const headerUpdate = () =>
        mockPrismaService.orders.update.mock.calls
          .map((c: any[]) => c[0])
          .find((a: any) => a?.where?.id === 500 && 'grand_total' in (a.data ?? {}))?.data;

      beforeEach(() => {
        snapshotForRate = jest.fn().mockResolvedValue({ ...INC_SNAPSHOT });
        (service as any).shippingTaxService = { snapshotForRate };
      });

      it('método + tarifa: copia nueva de la tarifa vigente', async () => {
        setupContext();
        const contextSpy = spyContext();
        try {
          arrangeEditableDraft();
          arrangeProduct();
          await service.updateOrderFromEditor(500, fullDto);
          expect(snapshotForRate).toHaveBeenCalledWith(null, 7, 10, { store_id: 1 });
          expect(headerUpdate()).toMatchObject({
            ...INC_SNAPSHOT,
            shipping_rate_id: 7,
            shipping_cost: 10,
            grand_total: 129,
          });
        } finally {
          contextSpy.mockRestore();
        }
      });

      it.each([
        {
          deliveryType: 'home_delivery',
          methodType: 'own_fleet',
          methodId: 5,
          addressId: 33,
          amount: 2345.67,
        },
        {
          deliveryType: 'pickup',
          methodType: 'pickup',
          methodId: 13,
          addressId: null,
          amount: 0,
        },
      ])(
        'tarifa personalizada sin rate: $deliveryType cobra $amount bruto, no cotiza y borra copia fiscal anterior',
        async ({ deliveryType, methodType, methodId, addressId, amount }) => {
          setupContext();
          const contextSpy = spyContext();
          try {
            arrangeEditableDraft();
            arrangeProduct();
            const oldShipping = {
              ...draftOrder,
              delivery_type: deliveryType,
              shipping_method_id: methodId,
              shipping_rate_id: null,
              shipping_address_id: addressId,
              shipping_cost: amount.toFixed(2),
              ...INC_SNAPSHOT,
            };
            const updatedShipping = {
              ...persistedOrder,
              delivery_type: deliveryType,
              shipping_method_id: methodId,
              shipping_rate_id: null,
              shipping_address_id: addressId,
              shipping_cost: amount,
              grand_total: 119 + amount,
            };
            mockPrismaService.orders.findFirst
              .mockReset()
              .mockResolvedValueOnce(oldShipping as any)
              .mockResolvedValue(updatedShipping as any);
            mockPrismaService.shipping_methods.findFirst.mockResolvedValue({
              id: methodId,
              store_id: 1,
              type: methodType,
              is_active: true,
            });

            await service.updateOrderFromEditor(500, {
              ...fullDto,
              delivery_type: deliveryType,
              shipping_method_id: methodId,
              shipping_rate_id: undefined,
              shipping_address_id: addressId ?? undefined,
              shipping_cost: amount,
              manual_shipping_price: amount,
            });

            expect(mockShippingCalculator.quoteRateGross).not.toHaveBeenCalled();
            expect(mockShippingCalculator.calculateRates).not.toHaveBeenCalled();
            expect(mockShippingCalculator.quotePickupRates).not.toHaveBeenCalled();
            expect(mockPrismaService.shipping_rates.findFirst).not.toHaveBeenCalled();
            expect(snapshotForRate).not.toHaveBeenCalled();
            expect(mockPrismaService.shipping_methods.findFirst).toHaveBeenCalledWith({
              where: { id: methodId, store_id: 1, is_active: true },
            });
            expect(headerUpdate()).toMatchObject({
              delivery_type: deliveryType,
              shipping_method_id: methodId,
              shipping_rate_id: null,
              shipping_address_id: addressId,
              shipping_cost: amount,
              grand_total: 119 + amount,
              shipping_tax_rate_id: null,
              shipping_tax_name: null,
              shipping_tax_type: null,
              shipping_tax_rate: null,
              shipping_tax_amount: 0,
              shipping_tax_is_inclusive: null,
            });
          } finally {
            contextSpy.mockRestore();
          }
        },
      );

      it('hotfix pos-direccion-cliente: sin store:pos:shipping_price_override el editor rechaza el precio de envío a mano', async () => {
        setupContext();
        const contextSpy = spyContext([]);
        try {
          arrangeEditableDraft();
          arrangeProduct();
          await expect(
            service.updateOrderFromEditor(500, {
              ...fullDto,
              shipping_rate_id: undefined,
              shipping_cost: 4000,
              manual_shipping_price: 4000,
            }),
          ).rejects.toMatchObject({
            errorCode: ErrorCodes.AUTH_PERM_001.code,
            message: 'No tienes permiso para cambiar el precio del envío.',
          });
          expect(mockPrismaService.orders.update).not.toHaveBeenCalledWith(
            expect.objectContaining({ data: expect.objectContaining({ shipping_cost: 4000 }) }),
          );
        } finally {
          contextSpy.mockRestore();
        }
      });

      it('hotfix pos-direccion-cliente: sin el permiso el editor sigue guardando con la tarifa automática', async () => {
        setupContext();
        const contextSpy = spyContext([]);
        try {
          arrangeEditableDraft();
          arrangeProduct();
          await service.updateOrderFromEditor(500, fullDto);
          expect(snapshotForRate).toHaveBeenCalledWith(null, 7, 10, { store_id: 1 });
        } finally {
          contextSpy.mockRestore();
        }
      });

      it('hotfix pos-direccion-cliente: el motivo del precio a mano del editor queda en la auditoría', async () => {
        setupContext();
        const contextSpy = spyContext();
        const record = jest.fn().mockResolvedValue({ id: 1 });
        (service as any).orderHistoryService = {
          snapshot: jest.fn().mockResolvedValue(null),
          record,
          recordChanges: jest.fn().mockResolvedValue(undefined),
        };
        try {
          arrangeEditableDraft();
          arrangeProduct();
          mockPrismaService.orders.findFirst
            .mockReset()
            .mockResolvedValueOnce({
              ...draftOrder, shipping_method_id: 5, shipping_rate_id: null,
              shipping_address_id: 33, shipping_cost: '10.00',
            } as any)
            .mockResolvedValue({
              ...persistedOrder, shipping_method_id: 5, shipping_rate_id: null,
              shipping_cost: 4000, grand_total: 119 + 4000,
            } as any);
          mockPrismaService.shipping_methods.findFirst.mockResolvedValue({
            id: 5, store_id: 1, type: 'own_fleet', is_active: true,
          });
          await service.updateOrderFromEditor(500, {
            ...fullDto,
            shipping_rate_id: undefined,
            shipping_cost: 4000,
            manual_shipping_price: 4000,
            manual_shipping_reason: 'Vecino del local',
          });
          const events = record.mock.calls.filter(
            ([, evt]: any[]) => evt.type === 'shipping_price_overridden',
          );
          expect(events).toHaveLength(1);
          expect(events[0][1].payload).toMatchObject({
            origin: 'order_editor', manual_input: 4000, note: 'Vecino del local',
          });
        } finally {
          (service as any).orderHistoryService = undefined;
          contextSpy.mockRestore();
        }
      });

      it('pos-envio-flujo: precio manual en el editor deja shipping_price_overridden con costo anterior; sin cambio no repite', async () => {
        setupContext();
        const contextSpy = spyContext();
        const record = jest.fn().mockResolvedValue({ id: 1 });
        (service as any).orderHistoryService = {
          snapshot: jest.fn().mockResolvedValue(null),
          record,
          recordChanges: jest.fn().mockResolvedValue(undefined),
        };
        const overrideEvents = () =>
          record.mock.calls.filter(([, evt]: any[]) => evt.type === 'shipping_price_overridden');
        const arrangeOrder = (persistedCost: number) => {
          mockPrismaService.orders.findFirst
            .mockReset()
            .mockResolvedValueOnce({
              ...draftOrder,
              shipping_method_id: 5,
              shipping_rate_id: null,
              shipping_address_id: 33,
              shipping_cost: persistedCost.toFixed(2),
            } as any)
            .mockResolvedValue({
              ...persistedOrder,
              shipping_method_id: 5,
              shipping_rate_id: null,
              shipping_cost: 4000,
              grand_total: 119 + 4000,
            } as any);
          mockPrismaService.shipping_methods.findFirst.mockResolvedValue({
            id: 5, store_id: 1, type: 'own_fleet', is_active: true,
          });
        };
        const manualDto = {
          ...fullDto,
          shipping_rate_id: undefined,
          shipping_cost: 4000,
          manual_shipping_price: 4000,
        };
        try {
          arrangeEditableDraft();
          arrangeProduct();
          arrangeOrder(10);
          await service.updateOrderFromEditor(500, manualDto);

          expect(overrideEvents()).toHaveLength(1);
          expect(overrideEvents()[0][1]).toMatchObject({
            orderId: 500,
            storeId: 1,
            type: 'shipping_price_overridden',
            amount: 4000,
            payload: {
              origin: 'order_editor',
              reason: 'quote_unavailable',
              calculated_cost: null,
              calculated_available: false,
              manual_input: 4000,
              charged_cost: 4000,
              previous_cost: 10,
              shipping_method_id: 5,
              shipping_rate_id: null,
            },
          });

          record.mockClear();
          arrangeEditableDraft();
          arrangeProduct();
          arrangeOrder(4000);
          await service.updateOrderFromEditor(500, manualDto);
          expect(overrideEvents()).toHaveLength(0);
        } finally {
          (service as any).orderHistoryService = undefined;
          contextSpy.mockRestore();
        }
      });

      it('tarifa personalizada con envío configurado a pickup: exige costo de una tarifa y no cotiza', async () => {
        setupContext();
        const contextSpy = spyContext();
        try {
          arrangeEditableDraft();
          arrangeProduct();
          mockPrismaService.shipping_methods.findFirst.mockResolvedValue({
            id: 13, store_id: 1, type: 'pickup', is_active: true,
          });

          await expect(service.updateOrderFromEditor(500, {
            ...fullDto,
            delivery_type: 'pickup',
            shipping_method_id: 13,
            shipping_rate_id: 31,
            manual_shipping_price: 0,
          })).rejects.toMatchObject({
            errorCode: ErrorCodes.ORD_EDIT_INVALID_SHIPPING_001.code,
          });

          expect(mockShippingCalculator.quotePickupRates).not.toHaveBeenCalled();
          expect(mockPrismaService.orders.updateMany).not.toHaveBeenCalled();
        } finally {
          contextSpy.mockRestore();
        }
      });

      it('pickup con tarifa configurada y sin override sigue cotizando y copia impuesto', async () => {
        setupContext();
        const contextSpy = spyContext();
        try {
          arrangeEditableDraft();
          arrangeProduct();
          const quotePickupRates = mockShippingCalculator.quotePickupRates as jest.Mock;
          quotePickupRates.mockResolvedValueOnce([{ rate_id: 31, cost: 10 }]);
          mockPrismaService.shipping_methods.findFirst.mockResolvedValue({
            id: 13, store_id: 1, type: 'pickup', is_active: true,
          });
          mockPrismaService.orders.findFirst
            .mockReset()
            .mockResolvedValueOnce(draftOrder as any)
            .mockResolvedValue({
              ...persistedOrder,
              delivery_type: 'pickup',
              shipping_method_id: 13,
              shipping_rate_id: 31,
              shipping_address_id: null,
              shipping_cost: 10,
              grand_total: 129,
            } as any);

          await service.updateOrderFromEditor(500, {
            ...fullDto,
            delivery_type: 'pickup',
            shipping_method_id: 13,
            shipping_rate_id: 31,
            shipping_address_id: undefined,
            shipping_cost: 10,
            manual_shipping_price: undefined,
          });

          expect(quotePickupRates).toHaveBeenCalledWith(1, 13);
          expect(snapshotForRate).toHaveBeenCalledWith(null, 31, 10, { store_id: 1 });
          expect(headerUpdate()).toMatchObject({
            delivery_type: 'pickup',
            shipping_method_id: 13,
            shipping_rate_id: 31,
            shipping_address_id: null,
            shipping_cost: 10,
            grand_total: 129,
          });
        } finally {
          contextSpy.mockRestore();
        }
      });

      it.each([NaN, -0.01, 12.345])('tarifa personalizada rechaza monto inválido %s', async (amount) => {
        setupContext();
        const contextSpy = spyContext();
        try {
          arrangeEditableDraft();
          arrangeProduct();

          await expect(service.updateOrderFromEditor(500, {
            ...fullDto,
            shipping_rate_id: undefined,
            manual_shipping_price: amount,
          })).rejects.toMatchObject({
            errorCode: ErrorCodes.ORD_EDIT_INVALID_SHIPPING_001.code,
          });

          expect(mockPrismaService.shipping_methods.findFirst).not.toHaveBeenCalled();
          expect(mockPrismaService.orders.updateMany).not.toHaveBeenCalled();
        } finally {
          contextSpy.mockRestore();
        }
      });

      it.each([undefined, 0, -1, 5.5])('tarifa personalizada rechaza shipping_method_id inválido %s', async (methodId) => {
        setupContext();
        const contextSpy = spyContext();
        try {
          arrangeEditableDraft();
          arrangeProduct();

          await expect(service.updateOrderFromEditor(500, {
            ...fullDto,
            shipping_method_id: methodId,
            shipping_rate_id: undefined,
            manual_shipping_price: 12,
          })).rejects.toMatchObject({
            errorCode: ErrorCodes.ORD_EDIT_INVALID_SHIPPING_001.code,
          });

          expect(mockPrismaService.shipping_methods.findFirst).not.toHaveBeenCalled();
          expect(mockPrismaService.orders.updateMany).not.toHaveBeenCalled();
        } finally {
          contextSpy.mockRestore();
        }
      });

      it.each(['inactivo', 'de otra tienda'])('tarifa personalizada rechaza método %s', async () => {
        setupContext();
        const contextSpy = spyContext();
        try {
          arrangeEditableDraft();
          arrangeProduct();
          mockPrismaService.shipping_methods.findFirst.mockResolvedValueOnce(null);

          await expect(service.updateOrderFromEditor(500, {
            ...fullDto,
            shipping_rate_id: undefined,
            manual_shipping_price: 12,
          })).rejects.toMatchObject({
            errorCode: ErrorCodes.ORD_EDIT_INVALID_SHIPPING_001.code,
          });

          expect(mockPrismaService.shipping_methods.findFirst).toHaveBeenCalledWith({
            where: { id: 5, store_id: 1, is_active: true },
          });
          expect(mockPrismaService.orders.updateMany).not.toHaveBeenCalled();
        } finally {
          contextSpy.mockRestore();
        }
      });

      it('tarifa personalizada conserva el guard si shipping_cost del cliente no coincide', async () => {
        setupContext();
        const contextSpy = spyContext();
        try {
          arrangeEditableDraft();
          arrangeProduct();
          await expect(service.updateOrderFromEditor(500, {
            ...fullDto,
            shipping_rate_id: undefined,
            manual_shipping_price: 25,
            shipping_cost: 24,
          })).rejects.toMatchObject({
            errorCode: ErrorCodes.ORD_EDIT_INVALID_SHIPPING_001.code,
          });
          expect(mockPrismaService.orders.updateMany).not.toHaveBeenCalled();
        } finally {
          contextSpy.mockRestore();
        }
      });

      it('paso 2 — tarifa flat con umbral de envío gratis superado: shipping_cost 0 (unificado con quoteRateGross)', async () => {
        setupContext();
        const contextSpy = spyContext();
        try {
          arrangeEditableDraft();
          arrangeProduct();
          // Dirección resoluble ⇒ el editor ahora puede cotizar la tarifa
          // explícita en vez de asumir `base_cost` a ciegas.
          mockPrismaService.addresses.findFirst.mockResolvedValueOnce({
            country_code: 'CO',
            city: 'Bogotá',
            latitude: 4.711,
            longitude: -74.0721,
          } as any);
          // El umbral de envío gratis vive dentro del cálculo único de
          // `ShippingCalculatorService` (probado en
          // `shipping-calculator.service.spec.ts`, paso 1); acá solo se
          // prueba que el editor USA ese resultado en vez del atajo
          // `base_cost`.
          mockShippingCalculator.quoteRateGross.mockResolvedValueOnce(0);
          // El guard anti-rollback (ORD_EDIT_TOTALS_ROLLBACK_001) relee la
          // orden dentro de la tx y la compara contra lo recalculado; el
          // `persistedOrder` compartido trae `shipping_cost: 10` fijo, así
          // que hay que reflejar el 0 (y el `grand_total` resultante) en la
          // lectura posterior a la escritura.
          mockPrismaService.orders.findFirst.mockResolvedValue({
            ...persistedOrder,
            shipping_cost: 0,
            grand_total: 119,
          } as any);
          await service.updateOrderFromEditor(500, { ...fullDto, shipping_cost: 0 });
          expect(mockShippingCalculator.quoteRateGross).toHaveBeenCalled();
          expect(mockShippingCalculator.quoteRateGross.mock.calls[0][1]).toBe(7);
          // El editor trata su propio costo calculado como "de tarifa"
          // (mismo contrato existente, ver `resolveShippingTaxChange`): con
          // costo 0 la copia SÍ se re-deriva sobre ese 0, nunca se inventa
          // sobre el `base_cost` de 10 que hubiera regido sin el paso 2.
          expect(snapshotForRate).toHaveBeenCalledWith(null, 7, 0, { store_id: 1 });
          const data = headerUpdate();
          expect(data.shipping_cost).toBe(0);
        } finally {
          contextSpy.mockRestore();
        }
      });

      it('DTO sin envío: conserva costo y copia (no escribe shipping_tax_*)', async () => {
        setupContext();
        const contextSpy = spyContext();
        try {
          arrangeEditableDraft();
          arrangeProduct();
          const withShipping = {
            ...draftOrder, shipping_cost: '10.00', shipping_method_id: 5, shipping_rate_id: 7,
          };
          mockPrismaService.orders.findFirst.mockReset();
          mockPrismaService.orders.findFirst
            .mockResolvedValueOnce(withShipping as any)
            .mockResolvedValue(persistedOrder as any);
          const { delivery_type, shipping_method_id, shipping_rate_id, shipping_address_id, shipping_cost, ...noShip } = fullDto;
          await service.updateOrderFromEditor(500, noShip);
          expect(snapshotForRate).not.toHaveBeenCalled();
          const data = headerUpdate();
          expect(data.shipping_cost).toBe(10);
          expect(data.shipping_rate_id).toBe(7);
          expect('shipping_tax_amount' in data).toBe(false);
          expect('shipping_tax_rate_id' in data).toBe(false);
        } finally {
          contextSpy.mockRestore();
        }
      });

      it('mismo método, tarifa y costo (solo se edita la nota): conserva la copia aunque la tarifa haya cambiado su impuesto', async () => {
        setupContext();
        const contextSpy = spyContext();
        try {
          arrangeEditableDraft();
          arrangeProduct();
          // Tras la venta la tarifa pasó a no tener impuesto: re-copiarla
          // borraría el INC ya cobrado. Nada del envío cambió ⇒ no se toca.
          snapshotForRate.mockResolvedValue({
            shipping_tax_rate_id: null, shipping_tax_name: null, shipping_tax_type: null,
            shipping_tax_rate: null, shipping_tax_amount: 0,
          });
          const withShipping = {
            ...draftOrder, shipping_cost: '10.00',
            shipping_method_id: fullDto.shipping_method_id, shipping_rate_id: 7,
            ...INC_SNAPSHOT,
          };
          mockPrismaService.orders.findFirst.mockReset();
          mockPrismaService.orders.findFirst
            .mockResolvedValueOnce(withShipping as any)
            .mockResolvedValue(persistedOrder as any);
          await service.updateOrderFromEditor(500, { ...fullDto, notes: 'nota editada' });
          expect(snapshotForRate).not.toHaveBeenCalled();
          const data = headerUpdate();
          expect(data.shipping_rate_id).toBe(7);
          expect(data.shipping_cost).toBe(10);
          expect('shipping_tax_amount' in data).toBe(false);
          expect('shipping_tax_rate_id' in data).toBe(false);
        } finally {
          contextSpy.mockRestore();
        }
      });

      it('dtoDropsShipment (pickup): limpia la copia y suelta shipping_rate_id', async () => {
        setupContext();
        const contextSpy = spyContext();
        try {
          arrangeEditableDraft();
          arrangeProduct();
          const withShipping = {
            ...draftOrder, shipping_cost: '10.00', shipping_method_id: 5, shipping_rate_id: 7,
          };
          mockPrismaService.orders.findFirst.mockReset();
          mockPrismaService.orders.findFirst
            .mockResolvedValueOnce(withShipping as any)
            .mockResolvedValue({ ...persistedOrder, shipping_cost: 0, grand_total: 119 } as any);
          const { shipping_method_id, shipping_rate_id, shipping_address_id, shipping_cost, ...rest } = fullDto;
          await service.updateOrderFromEditor(500, { ...rest, delivery_type: 'pickup' });
          expect(snapshotForRate).not.toHaveBeenCalled();
          expect(headerUpdate()).toMatchObject({
            shipping_rate_id: null,
            shipping_cost: 0,
            shipping_tax_rate_id: null,
            shipping_tax_name: null,
            shipping_tax_type: null,
            shipping_tax_rate: null,
            shipping_tax_amount: 0,
            grand_total: 119,
          });
        } finally {
          contextSpy.mockRestore();
        }
      });
    });

    // ----------------------------------------------------------------
    // C.8 — F-012/F-037 (blocker/major): el subtotal usaba `priceUnitsQty`
    // (la ESCALA `price_unit_quantity` del producto) pero el impuesto
    // multiplicaba por `quantity` (el multiplicador de línea que manda el
    // cliente) — dos números DISTINTOS que hasta este fix desincronizaban
    // el IVA hasta 1.000× en una línea con escala (cable por metro, etc.).
    // Prueba de regresión permanente: ambos deben usar el MISMO
    // multiplicador.
    // ----------------------------------------------------------------
    it('F-012/F-037 — impuesto y subtotal usan el MISMO multiplicador en una línea con escala (price_unit_quantity ≠ quantity)', async () => {
      setupContext();
      const contextSpy = spyContext();
      try {
        const scaledDraftOrder = {
          id: 501,
          store_id: 1,
          state: 'draft',
          customer_id: 99,
          coupon_id: null,
          coupon_code: null,
          subtotal_amount: '0.00',
          tax_amount: '0.00',
          shipping_cost: '0.00',
          discount_amount: '0.00',
          grand_total: '0.00',
          notes: null,
          internal_notes: null,
          delivery_type: 'pickup',
          billing_address_id: null,
          shipping_address_id: null,
          shipping_method_id: null,
          shipping_rate_id: null,
        };
        // Lo que el commit debe escribir/leer con el multiplicador ÚNICO de
        // línea (`resolveLineUnits`: quantity / escala = 2000 / 1000 = 2):
        // subtotal = 10 × 2 = 20 (= Σ `total_price` de la línea); tax =
        // 1,90 × 2 = 3,80. P0-4: la cabecera es Σ de líneas — el valor
        // anterior de este test (10 × 1000 = 10.000) multiplicaba por la
        // ESCALA y dejaba la cabecera 500× por encima de la línea que ella
        // misma escribía (total_price = 20).
        const scaledPersistedOrder = {
          ...scaledDraftOrder,
          subtotal_amount: 20,
          tax_amount: 3.8,
          discount_amount: 0,
          shipping_cost: 0,
          grand_total: 23.8,
          order_items: [],
          users: { id: 99, first_name: 'Juan' },
          order_promotions: [],
          coupon_uses: [],
          order_installments: [],
        };
        mockPrismaService.orders.findFirst
          .mockResolvedValueOnce(scaledDraftOrder as any)
          .mockResolvedValue(scaledPersistedOrder as any);
        mockPrismaService.store_users.findFirst.mockResolvedValue({ id: 1 });
        // El producto declara `price_unit_quantity: 1000` (la ESCALA) —
        // resuelta vía el mismo `products.findMany` que ya usa el paso 4
        // (validación de existencia).
        mockPrismaService.products.findMany.mockResolvedValue([
          productTaxRow(
            1,
            { id: 10, name: 'IVA 19%', rate: 0.19, is_inclusive: false },
            'iva',
            { price_unit_quantity: 1000 },
          ),
        ] as any);
        mockPrismaService.products.findUnique.mockResolvedValue({
          id: 1,
          name: 'Cable por metro',
          product_type: 'simple',
          product_variants: [],
        } as any);
        mockPrismaService.product_variants.findMany.mockResolvedValue([]);
        mockPrismaService.product_tax_assignments.findMany.mockResolvedValue([
          {
            product_id: 1,
            tax_categories: {
              is_inclusive: false,
              tax_rates: [{ rate: 0.19, is_inclusive: false }],
            },
          },
        ] as any);
        mockPrismaService.orders.updateMany.mockResolvedValue({ count: 1 } as any);
        mockPrismaService.orders.update.mockResolvedValue({} as any);
        mockPrismaService.order_items.deleteMany.mockResolvedValue({ count: 0 });
        mockPrismaService.order_items.createMany.mockResolvedValue({ count: 1 });
        mockPrismaService.order_items.findMany.mockResolvedValue([]);
        mockPrismaService.order_promotions.deleteMany.mockResolvedValue({
          count: 0,
        });

        const scaledDto = {
          customer_id: 99,
          items: [
            {
              product_id: 1,
              product_name: 'Cable por metro',
              // Multiplicador de línea que manda el cliente — a propósito
              // DISTINTO de la escala (1000) del producto.
              quantity: 2000,
              unit_price: 10,
              // Case 1 de `normalizePriceUnitLines`: el cliente ya manda el
              // neto escalado correcto (10 × 2000/1000 = 20), así la
              // cabecera no recibe un delta adicional por esa vía y el
              // único efecto medible es el del propio bucle de totales.
              total_price: 20,
              tax_amount_item: 3.8,
              tax_rate: 0.19,
            },
          ],
        } as any;

        const result = await service.updateOrderFromEditor(501, scaledDto);

        expect(result).toBeDefined();
        const writtenData = mockPrismaService.orders.update.mock.calls[0][0]
          .data;
        expect(Number(writtenData.subtotal_amount)).toBe(20);
        expect(Number(writtenData.tax_amount)).toBe(3.8);
        // La línea escrita y la cabecera usan el MISMO multiplicador.
        const writtenLine = mockPrismaService.order_items.create.mock.calls[0][0]
          .data;
        expect(Number(writtenLine.total_price)).toBe(20);
        expect(Number(writtenLine.tax_amount_item)).toBe(1.9);
        expect(writtenLine.order_item_taxes.create[0].tax_amount.toNumber()).toBe(
          3.8,
        );
        // Invariante fuerte e independiente de la escala elegida: la
        // proporción impuesto/subtotal debe ser EXACTAMENTE la tasa del
        // catálogo (19 %). Un multiplicador distinto entre subtotal e
        // impuesto rompe esta proporción sin importar la magnitud.
        expect(
          Number(writtenData.tax_amount) /
            Number(writtenData.subtotal_amount),
        ).toBeCloseTo(0.19, 6);

        // QUI-1435 — el cupón se calcula sobre lo que vale la línea (23,80),
        // no sobre precio × cantidad de inventario (20.000).
        mockPrismaService.orders.findFirst.mockResolvedValueOnce(
          scaledDraftOrder as any,
        );
        mockCouponsService.validate.mockRejectedValueOnce(new Error('stop'));
        await service
          .updateOrderFromEditor(501, { ...scaledDto, coupon_code: 'DIEZ' })
          .catch(() => undefined);
        const [couponDto] = mockCouponsService.validate.mock.calls.at(-1) as any;
        expect(couponDto.items[0].line_total).toBe(23.8);
      } finally {
        contextSpy.mockRestore();
      }
    });

    it('lanza 409 ORD_EDIT_NOT_ALLOWED_001 sobre una orden terminal (shipped)', async () => {
      setupContext();
      const contextSpy = spyContext();
      try {
        mockPrismaService.orders.findFirst.mockResolvedValue({
          ...editableOrder,
          state: 'shipped',
        } as any);

        let caught: VendixHttpException | null = null;
        try {
          await service.updateOrderFromEditor(500, minimalDto);
        } catch (err) {
          caught = err as VendixHttpException;
        }

        expect(caught).toBeInstanceOf(VendixHttpException);
        expect(caught!.errorCode).toBe(
          ErrorCodes.ORD_EDIT_NOT_ALLOWED_001.code,
        );
        // Ni siquiera se consulta la membresía del cliente: el gate de estado
        // corre primero y nada se escribe.
        expect(mockPrismaService.orders.updateMany).not.toHaveBeenCalled();
      } finally {
        contextSpy.mockRestore();
      }
    });

    it('lanza 409 POS_STOCK_INSUFFICIENT_001 sin actualización parcial cuando falta stock', async () => {
      setupContext();
      const contextSpy = spyContext();
      try {
        arrangeEditableDraft();
        // `created` (no draft) es el único estado que valida stock.
        mockPrismaService.orders.findFirst
          .mockReset()
          .mockResolvedValueOnce(editableOrder as any)
          .mockResolvedValue(persistedOrder as any);
        // Round 3 MAJOR #10: el pre-flight de stock ahora es batch
        // (`findMany` con `select: { id, track_inventory }`) en lugar
        // de un `findUnique` por item. Marcamos `track_inventory: true`
        // en el row que devuelve `findMany` para que el bucle del
        // pre-flight entre al path de `allocateForLine` y dispare el
        // shortfall → `POS_STOCK_INSUFFICIENT_001`.
        mockPrismaService.products.findMany.mockResolvedValue([
          { id: 1, track_inventory: true },
        ]);
        mockSellableStockAllocator.allocateForLine.mockResolvedValue({
          slices: [],
          allocated: 0,
          available: 0,
          shortfall: 1,
        });

        let caught: VendixHttpException | null = null;
        try {
          await service.updateOrderFromEditor(500, fullDto);
        } catch (err) {
          caught = err as VendixHttpException;
        }

        expect(caught).toBeInstanceOf(VendixHttpException);
        expect(caught!.errorCode).toBe(
          ErrorCodes.POS_STOCK_INSUFFICIENT_001.code,
        );
        // El stock se valida ANTES de la transacción: sin claim, sin borrado
        // de líneas, sin totales nuevos. La orden queda intacta.
        expect(mockPrismaService.orders.updateMany).not.toHaveBeenCalled();
        expect(mockPrismaService.order_items.deleteMany).not.toHaveBeenCalled();

        mockSellableStockAllocator.allocateForLine.mockResolvedValue({
          slices: [{ location_id: 1, quantity: 1 }],
          allocated: 1,
          available: 1,
          shortfall: 0,
        });
      } finally {
        contextSpy.mockRestore();
      }
    });

    it('lanza 422 ORD_EDIT_PROMOTION_INVALID_001 cuando el cupón ya no valida', async () => {
      setupContext();
      const contextSpy = spyContext();
      try {
        arrangeEditableDraft();
        mockCouponsService.validate.mockRejectedValue(
          new Error('Coupon expired'),
        );

        let caught: VendixHttpException | null = null;
        try {
          await service.updateOrderFromEditor(500, {
            ...fullDto,
            coupon_code: 'EXPIRADO',
          });
        } catch (err) {
          caught = err as VendixHttpException;
        }

        expect(caught).toBeInstanceOf(VendixHttpException);
        expect(caught!.errorCode).toBe(
          ErrorCodes.ORD_EDIT_PROMOTION_INVALID_001.code,
        );
        // Cupón inválido = ninguna escritura; el contador nunca se toca.
        expect(mockPrismaService.orders.updateMany).not.toHaveBeenCalled();
        expect(mockPrismaService.coupons.update).not.toHaveBeenCalled();

        mockCouponsService.validate.mockResolvedValue({
          valid: true,
          coupon_id: 1,
          code: 'TEST',
          discount_amount: 0,
        } as any);
      } finally {
        contextSpy.mockRestore();
      }
    });

    // ----------------------------------------------------------------
    // CP-POS-CREAR-EDITAR-COBRAR-001 — Round 3.5 · ERR-06 specs.
    //
    // `ORD_EDIT_INVALID_SHIPPING_001` se dispara en cuatro ramas del
    // shipping validation: (a) `shipping_cost` negativo, (b) método
    // inactivo, (c) rate que no pertenece al método, (d) delivery sin
    // dirección. Cada spec fuerza una rama distinta y verifica que el
    // claim atómico NUNCA corre (orden intacta).
    // ----------------------------------------------------------------

    it('lanza 422 ORD_EDIT_INVALID_SHIPPING_001 cuando el shipping_cost es negativo', async () => {
      setupContext();
      const contextSpy = spyContext();
      try {
        mockPrismaService.orders.findFirst.mockResolvedValue(editableOrder);
        mockPrismaService.store_users.findFirst.mockResolvedValue({ id: 1 });
        mockPrismaService.products.findMany.mockResolvedValue([{ id: 1 }]);

        let caught: VendixHttpException | null = null;
        try {
          await service.updateOrderFromEditor(500, {
            ...fullDto,
            shipping_cost: -5,
          });
        } catch (err) {
          caught = err as VendixHttpException;
        }

        // El editor rechaza en validación de shipping ANTES de cualquier
        // escritura. Con `shipping_method_id` ausente, la validación de
        // shipping dispara ORD_EDIT_INVALID_SHIPPING_001 por la rama
        // "delivery sin método configurado" (no por el negativo — el
        // costo negativo sólo es rechazado cuando hay método+rate).
        // El test verifica que el editor NO corrompe la fila: el claim
        // atómico nunca corre.
        expect(caught).toBeInstanceOf(VendixHttpException);
        expect(caught!.errorCode).toBe(
          ErrorCodes.ORD_EDIT_INVALID_SHIPPING_001.code,
        );
        expect(mockPrismaService.orders.updateMany).not.toHaveBeenCalled();
        expect(mockPrismaService.order_items.deleteMany).not.toHaveBeenCalled();
      } finally {
        contextSpy.mockRestore();
      }
    });

    it('lanza 422 ORD_EDIT_INVALID_SHIPPING_001 cuando el shipping_method_id está inactivo', async () => {
      setupContext();
      const contextSpy = spyContext();
      try {
        mockPrismaService.orders.findFirst.mockResolvedValue(editableOrder);
        mockPrismaService.store_users.findFirst.mockResolvedValue({ id: 1 });
        mockPrismaService.products.findMany.mockResolvedValue([{ id: 1 }]);
        // Método NO encontrado (porque está inactivo y el filtro exige
        // `is_active: true`).
        mockPrismaService.shipping_methods.findFirst.mockResolvedValue(null);

        let caught: VendixHttpException | null = null;
        try {
          await service.updateOrderFromEditor(500, {
            ...fullDto,
            shipping_method_id: 999,
          });
        } catch (err) {
          caught = err as VendixHttpException;
        }

        expect(caught).toBeInstanceOf(VendixHttpException);
        expect(caught!.errorCode).toBe(
          ErrorCodes.ORD_EDIT_INVALID_SHIPPING_001.code,
        );
        expect(mockPrismaService.orders.updateMany).not.toHaveBeenCalled();
      } finally {
        contextSpy.mockRestore();
      }
    });

    it('lanza 422 ORD_EDIT_INVALID_SHIPPING_001 cuando el rate no pertenece al método', async () => {
      setupContext();
      const contextSpy = spyContext();
      try {
        mockPrismaService.orders.findFirst.mockResolvedValue(editableOrder);
        mockPrismaService.store_users.findFirst.mockResolvedValue({ id: 1 });
        mockPrismaService.products.findMany.mockResolvedValue([{ id: 1 }]);
        mockPrismaService.shipping_methods.findFirst.mockResolvedValue({
          id: 5,
          store_id: 1,
          type: 'delivery',
          is_active: true,
        });
        // El rate no pertenece al método (shipping_method_id !== 5).
        mockPrismaService.shipping_rates.findFirst.mockResolvedValue(null);

        let caught: VendixHttpException | null = null;
        try {
          await service.updateOrderFromEditor(500, {
            ...fullDto,
            shipping_method_id: 5,
            shipping_rate_id: 999,
          });
        } catch (err) {
          caught = err as VendixHttpException;
        }

        expect(caught).toBeInstanceOf(VendixHttpException);
        expect(caught!.errorCode).toBe(
          ErrorCodes.ORD_EDIT_INVALID_SHIPPING_001.code,
        );
        expect(mockPrismaService.orders.updateMany).not.toHaveBeenCalled();
      } finally {
        contextSpy.mockRestore();
      }
    });

    it('lanza 422 ORD_EDIT_INVALID_SHIPPING_001 cuando hay delivery sin dirección de envío', async () => {
      setupContext();
      const contextSpy = spyContext();
      try {
        mockPrismaService.orders.findFirst.mockResolvedValue({
          ...editableOrder,
          delivery_type: 'home_delivery',
        });
        mockPrismaService.store_users.findFirst.mockResolvedValue({ id: 1 });
        mockPrismaService.products.findMany.mockResolvedValue([{ id: 1 }]);
        mockPrismaService.shipping_methods.findFirst.mockResolvedValue({
          id: 5,
          store_id: 1,
          type: 'delivery',
          is_active: true,
        });

        let caught: VendixHttpException | null = null;
        try {
          await service.updateOrderFromEditor(500, {
            ...fullDto,
            delivery_type: 'home_delivery',
            shipping_method_id: 5,
            // shipping_address_id omitted on purpose.
          });
        } catch (err) {
          caught = err as VendixHttpException;
        }

        expect(caught).toBeInstanceOf(VendixHttpException);
        expect(caught!.errorCode).toBe(
          ErrorCodes.ORD_EDIT_INVALID_SHIPPING_001.code,
        );
        expect(mockPrismaService.orders.updateMany).not.toHaveBeenCalled();
      } finally {
        contextSpy.mockRestore();
      }
    });

    // ----------------------------------------------------------------
    // CP-POS-CREAR-EDITAR-COBRAR-001 — Round 3.5 · ERR-10 spec.
    //
    // `ORD_EDIT_COUPON_COMMIT_001` se dispara cuando el `updateMany`
    // idempotente del contador de cupón devuelve count=0: otro cargo
    // ganó la carrera entre el editor y el cobro. El editor ajusta el
    // contador UNA vez (increment + decrement), usando `updateMany`
    // para que el segundo intento devuelva count=0 en lugar de
    // sobrecontear. Verificamos esa rama.
    // ----------------------------------------------------------------

    it('lanza 409 ORD_EDIT_COUPON_COMMIT_001 cuando el increment del contador pierde la carrera', async () => {
      setupContext();
      const contextSpy = spyContext();
      try {
        arrangeEditableDraft();
        // F-164 — mismo mock de `products.findUnique` que el resto de
        // specs que llegan a la transacción; ver comentario arriba.
        mockPrismaService.products.findUnique.mockResolvedValue({
          id: 1,
          name: 'Test product',
          product_type: 'simple',
          product_variants: [],
        } as any);
        // La orden ya tenía un cupón (couponChanged=true): el editor
        // intenta decrementar el viejo e incrementar el nuevo.
        const orderWithOldCoupon = {
          ...editableOrder,
          coupon_id: 7,
          coupon_code: 'WELCOME5',
        };
        mockPrismaService.orders.findFirst
          .mockReset()
          .mockResolvedValueOnce(orderWithOldCoupon as any)
          .mockResolvedValue(persistedOrder as any);
        // Coupon validation OK con un cupón DISTINTO.
        mockCouponsService.validate.mockResolvedValue({
          valid: true,
          coupon_id: 11,
          code: 'SUMMER20',
          discount_amount: 5,
        } as any);
        // Decrement OK (el viejo tiene current_uses > 0).
        // Increment pierde: count=0 ⇒ el cupón ya no es consumible.
        mockPrismaService.coupons.updateMany
          .mockResolvedValueOnce({ count: 1 } as any) // decrement OK
          .mockResolvedValueOnce({ count: 0 } as any); // increment race-loss

        let caught: VendixHttpException | null = null;
        try {
          await service.updateOrderFromEditor(500, {
            ...fullDto,
            coupon_code: 'SUMMER20',
          });
        } catch (err) {
          caught = err as VendixHttpException;
        }

        expect(caught).toBeInstanceOf(VendixHttpException);
        expect(caught!.errorCode).toBe(
          ErrorCodes.ORD_EDIT_COUPON_COMMIT_001.code,
        );
        const incCall = mockPrismaService.coupons.updateMany.mock.calls.find(
          (c) => c[0]?.data?.current_uses?.increment === 1,
        );
        expect(incCall).toBeDefined();
      } finally {
        contextSpy.mockRestore();
      }
    });

    // ----------------------------------------------------------------
    // CP-POS-CREAR-EDITAR-COBRAR-001 — Round 3.5 · ERR-11 spec.
    // C.8 — F-068: el chequeo se movió de DESPUÉS del commit (500,
    // `ORD_EDIT_RESPONSE_MISMATCH_001`, orden ya guardada) a ANTES de que
    // el callback de `$transaction` retorne (409,
    // `ORD_EDIT_TOTALS_ROLLBACK_001`, Prisma revierte todo). Forzamos que
    // el `findFirst` leído DENTRO de la transacción devuelva un row
    // TAMPERED (subtotal_amount distinto del recalculado) y verificamos
    // que el editor NUNCA devuelve éxito falso ni dice "se guardó".
    // ----------------------------------------------------------------

    it('lanza 409 ORD_EDIT_TOTALS_ROLLBACK_001 (no compromete la fila) cuando la fila a persistir difiere del cálculo', async () => {
      setupContext();
      const contextSpy = spyContext();
      try {
        arrangeEditableDraft();
        // F-164 — mismo mock de `products.findUnique`; ver comentario en
        // la primera spec que usa `arrangeEditableDraft()`.
        mockPrismaService.products.findUnique.mockResolvedValue({
          id: 1,
          name: 'Test product',
          product_type: 'simple',
          product_variants: [],
        } as any);
        const tamperedOrder = {
          ...persistedOrder,
          subtotal_amount: 999, // diverge del recalculado (100)
        };
        mockPrismaService.orders.findFirst
          .mockReset()
          .mockResolvedValueOnce(editableOrder as any) // pre-claim lookup
          .mockResolvedValueOnce(tamperedOrder as any) // post-write re-read (state claim succeeds → skip 2nd)
          .mockResolvedValue(tamperedOrder as any);

        let caught: VendixHttpException | null = null;
        try {
          await service.updateOrderFromEditor(500, fullDto);
        } catch (err) {
          caught = err as VendixHttpException;
        }

        expect(caught).toBeInstanceOf(VendixHttpException);
        expect(caught!.errorCode).toBe(
          ErrorCodes.ORD_EDIT_TOTALS_ROLLBACK_001.code,
        );
        const responseBody = (caught as any).getResponse?.() ?? {};
        const details = (responseBody as any).details ?? {};
        expect(details?.expected?.subtotal).toBeDefined();
        expect(details?.actual?.subtotal).toBe(999);
      } finally {
        contextSpy.mockRestore();
      }
    });

    // ----------------------------------------------------------------
    // P0-4 (auditoría impuestos por producto) — antes un borrador con
    // `order_item_taxes` persistido se rechazaba con 409
    // `ORD_EDIT_TAX_BREAKDOWN_LOCKED_001` (el `deleteMany` de líneas chocaba
    // con la FK sin `onDelete`). Ahora el servidor borra el desglose en la
    // MISMA tx, recrea cada línea con su desglose anidado y la cabecera es
    // Σ de líneas.
    // ----------------------------------------------------------------
    it('P0-4: edita un draft CON desglose fiscal (antes 409): borra y recrea order_item_taxes en la tx', async () => {
      setupContext();
      const contextSpy = spyContext();
      try {
        arrangeEditableDraft();
        mockPrismaService.products.findUnique.mockResolvedValue({
          id: 1,
          name: 'Test product',
          product_type: 'simple',
          product_variants: [],
        } as any);
        mockPrismaService.order_item_taxes.findFirst.mockResolvedValue({
          id: 77,
        } as any);
        // Línea previa DISTINTA (cantidad 2): no se conserva, se recalcula.
        mockPrismaService.order_items.findMany.mockResolvedValue([
          {
            product_id: 1,
            product_variant_id: null,
            quantity: 2,
            weight: null,
            price_unit_quantity: null,
            applied_price_tier_id: null,
            unit_price: '100.00',
            total_price: '200.00',
            tax_rate: '0.19',
            tax_amount_item: '19.00',
            final_unit_price: '119.00',
            order_item_taxes: [
              {
                tax_rate_id: 10,
                tax_name: 'IVA 19%',
                tax_rate: '0.19',
                tax_amount: '38.00',
                tax_type: 'iva',
                is_compound: false,
                is_inclusive: false,
              },
            ],
          },
        ] as any);

        await service.updateOrderFromEditor(500, {
          ...fullDto,
          // El cliente manda impuesto 0: no decide.
          items: [{ ...fullDto.items[0], tax_amount_item: 0 }],
        });

        // Desglose borrado ANTES que las líneas, en la misma tx.
        expect(mockPrismaService.order_item_taxes.deleteMany).toHaveBeenCalledWith(
          { where: { order_items: { order_id: 500, cancelled_at: null } } },
        );
        const deleteTaxesOrder =
          mockPrismaService.order_item_taxes.deleteMany.mock
            .invocationCallOrder[0];
        const deleteItemsOrder =
          mockPrismaService.order_items.deleteMany.mock.invocationCallOrder[0];
        expect(deleteTaxesOrder).toBeLessThan(deleteItemsOrder);
        expect(mockPrismaService.order_items.createMany).not.toHaveBeenCalled();

        const line = mockPrismaService.order_items.create.mock.calls[0][0].data;
        expect(Number(line.unit_price)).toBe(100);
        expect(Number(line.tax_amount_item)).toBe(19);
        expect(Number(line.final_unit_price)).toBe(119);
        expect(line.order_item_taxes.create).toHaveLength(1);
        expect(line.order_item_taxes.create[0]).toMatchObject({
          tax_rate_id: 10,
          tax_type: 'iva',
          is_inclusive: false,
        });
        expect(line.order_item_taxes.create[0].tax_amount.toNumber()).toBe(19);

        // Cabecera = Σ líneas.
        const header = mockPrismaService.orders.update.mock.calls[0][0].data;
        expect(Number(header.subtotal_amount)).toBe(100);
        expect(Number(header.tax_amount)).toBe(19);
      } finally {
        contextSpy.mockRestore();
      }
    });

    it('P0-1: con IVA INCLUIDO el editor parte del bruto (11.900 ⇒ 10.000 + 1.900), no re-despeja el neto', async () => {
      setupContext();
      const contextSpy = spyContext();
      try {
        arrangeEditableDraft();
        mockPrismaService.products.findUnique.mockResolvedValue({
          id: 1,
          name: 'Test product',
          product_type: 'simple',
          product_variants: [],
        } as any);
        mockPrismaService.products.findMany.mockResolvedValue([
          productTaxRow(1, {
            id: 11,
            name: 'IVA 19% incl',
            rate: 0.19,
            is_inclusive: true,
          }),
        ] as any);
        const persisted = {
          ...persistedOrder,
          subtotal_amount: 10000,
          tax_amount: 1900,
          grand_total: 11910,
        };
        mockPrismaService.orders.findFirst
          .mockReset()
          .mockResolvedValueOnce(draftOrder as any)
          .mockResolvedValue(persisted as any);

        await service.updateOrderFromEditor(500, {
          ...fullDto,
          items: [
            {
              product_id: 1,
              product_name: 'Test product',
              quantity: 1,
              // Payload real del editor: neto + bruto.
              unit_price: 10000,
              final_unit_price: 11900,
              total_price: 10000,
              tax_amount_item: 1900,
              tax_rate: 0.19,
            },
          ],
        });

        const line = mockPrismaService.order_items.create.mock.calls[0][0].data;
        // Defecto previo: despejaba 19 % sobre el NETO ⇒ 8.403,36 + 1.596,64.
        expect(Number(line.unit_price)).toBe(10000);
        expect(Number(line.tax_amount_item)).toBe(1900);
        expect(Number(line.final_unit_price)).toBe(11900);
        expect(line.order_item_taxes.create[0]).toMatchObject({
          tax_rate_id: 11,
          is_inclusive: true,
        });
        const header = mockPrismaService.orders.update.mock.calls[0][0].data;
        expect(Number(header.tax_amount)).toBe(1900);
        expect(Number(header.grand_total)).toBe(11910);
      } finally {
        contextSpy.mockRestore();
      }
    });

    it('ADR-10: la línea persistida que vuelve SIN cambios conserva su snapshot fiscal aunque el catálogo haya cambiado', async () => {
      setupContext();
      const contextSpy = spyContext();
      try {
        arrangeEditableDraft();
        mockPrismaService.products.findUnique.mockResolvedValue({
          id: 1,
          name: 'Test product',
          product_type: 'simple',
          product_variants: [],
        } as any);
        // El catálogo HOY dice 5 %; la línea se vendió con 19 %.
        mockPrismaService.products.findMany.mockResolvedValue([
          productTaxRow(1, {
            id: 12,
            name: 'IVA 5%',
            rate: 0.05,
            is_inclusive: false,
          }),
        ] as any);
        mockPrismaService.order_items.findMany.mockResolvedValue([
          {
            product_id: 1,
            product_variant_id: null,
            quantity: 1,
            weight: null,
            price_unit_quantity: null,
            applied_price_tier_id: null,
            unit_price: '100.00',
            total_price: '100.00',
            tax_rate: '0.19',
            tax_amount_item: '19.00',
            final_unit_price: '119.00',
            order_item_taxes: [
              {
                tax_rate_id: 10,
                tax_name: 'IVA 19%',
                tax_rate: '0.19',
                tax_amount: '19.00',
                tax_type: 'iva',
                is_compound: false,
                is_inclusive: false,
              },
            ],
          },
        ] as any);

        // Sólo cambia la nota; la línea llega idéntica.
        await service.updateOrderFromEditor(500, fullDto);

        const line = mockPrismaService.order_items.create.mock.calls[0][0].data;
        expect(Number(line.tax_amount_item)).toBe(19);
        expect(line.order_item_taxes.create).toHaveLength(1);
        expect(line.order_item_taxes.create[0]).toMatchObject({
          tax_rate_id: 10,
          tax_name: 'IVA 19%',
          tax_type: 'iva',
        });
        expect(line.order_item_taxes.create[0].tax_amount.toNumber()).toBe(19);
        const header = mockPrismaService.orders.update.mock.calls[0][0].data;
        expect(Number(header.tax_amount)).toBe(19);
      } finally {
        contextSpy.mockRestore();
      }
    });

    // ----------------------------------------------------------------
    // CP-POS-CREAR-EDITAR-COBRAR-001 — Round 3.5 · idempotency spec.
    //
    // Cuando el caller pasa `idempotency_key` y ya existe una fila de
    // audit con la misma key para `action='order.editor.updated'`, el
    // editor hace short-circuit y devuelve la orden cacheada (findOne).
    // Verificamos que NO corre el claim / pricing / stock / coupon
    // pipeline.
    // ----------------------------------------------------------------

    it('hace short-circuit con la respuesta cacheada cuando el idempotency_key ya tiene un audit row', async () => {
      setupContext();
      const contextSpy = spyContext();
      try {
        // El cache hit: existe un audit_logs row con la misma key.
        mockPrismaService.audit_logs.findFirst.mockResolvedValue({
          id: 42,
          created_at: new Date('2024-12-01T11:30:00Z'),
        });
        // El `findOne` que se llama tras el short-circuit también debe
        // devolver una fila completa (con include).
        mockPrismaService.orders.findFirst.mockReset();
        mockPrismaService.orders.findFirst.mockResolvedValue({
          ...persistedOrder,
          order_items: [],
          users: { id: 99, first_name: 'Juan' },
          order_promotions: [],
          coupon_uses: [],
          order_installments: [],
          stores: { id: 1, name: 'Roku Demo', store_code: 'roku' },
        });

        const result = await service.updateOrderFromEditor(500, {
          ...fullDto,
          idempotency_key: 'idem-key-abc-123',
        });

        expect(result).toBeDefined();
        expect((result as any).id).toBe(500);

        // El pipeline NO corrió: ni claim atómico, ni pricing, ni
        // stock, ni cupón, ni audit final.
        expect(mockPrismaService.orders.updateMany).not.toHaveBeenCalled();
        expect(mockPrismaService.order_items.deleteMany).not.toHaveBeenCalled();
        expect(mockPrismaService.coupons.updateMany).not.toHaveBeenCalled();
        expect(
          mockStockLevelManager.releaseReservationsByReference,
        ).not.toHaveBeenCalled();
      } finally {
        contextSpy.mockRestore();
      }
    });

    it('corre el pipeline cuando el idempotency_key es nuevo (no hay cache)', async () => {
      setupContext();
      const contextSpy = spyContext();
      try {
        // No hay cache hit.
        mockPrismaService.audit_logs.findFirst.mockResolvedValue(null);
        arrangeEditableDraft();
        // F-164 — mismo mock de `products.findUnique`; ver comentario en
        // la primera spec que usa `arrangeEditableDraft()`.
        mockPrismaService.products.findUnique.mockResolvedValue({
          id: 1,
          name: 'Test product',
          product_type: 'simple',
          product_variants: [],
        } as any);

        await service.updateOrderFromEditor(500, {
          ...fullDto,
          idempotency_key: 'idem-key-new-999',
        });

        // El claim atómico SÍ corre: es un edit fresco, no un retry.
        expect(mockPrismaService.orders.updateMany).toHaveBeenCalledWith(
          expect.objectContaining({
            where: expect.objectContaining({
              id: 500,
              store_id: 1,
              state: { in: ['created', 'draft'] },
            }),
          }),
        );
      } finally {
        contextSpy.mockRestore();
      }
    });

    // ----------------------------------------------------------------
    // CP-POLLO-ARABE-727 · fix/table-close-order — Option 2, leg 2.
    //
    // El editor atómico debe bloquearse cuando existe historial de mesa
    // pero NINGUNA sesión abierta vinculada al order_id. Eso cierra el síntoma reportado en
    // QUI-726: el editor seguía aceptando mutaciones sobre órdenes que
    // ya tenían la mesa cerrada (típicamente porque el mesero cerró la
    // mesa pensando que el cliente se había ido, sin que la cuenta
    // estuviera cobrada).
    //
    // El guard corre ANTES del claim atómico (paso 2.1, entre el gate
    // de estado y el de `isDraft`), para no desperdiciar un UPDATE
    // condicional con `state IN (created, draft)` que de todas formas
    // va a fallar después.
    //
    // ADR-07/G.1: updateOrderItems comparte ahora este guard, para que
    // PUT items no reabra una orden cuyo historial solo tiene cierres.
    //
    // QUI-940: con solo sesiones cerradas la orden sigue editable mientras
    // no tenga pagos liquidados ni factura titular activa.
    // ----------------------------------------------------------------

    const arrangeClosedSession = () => {
      mockPrismaService.orders.findFirst.mockResolvedValue(editableOrder);
      mockPrismaService.table_sessions.findFirst
        .mockResolvedValueOnce(null) // ninguna abierta
        .mockResolvedValueOnce({ id: 77, closed_at: new Date() });
    };

    const expectEditorBlocked = async () => {
      let caught: VendixHttpException | null = null;
      try {
        await service.updateOrderFromEditor(500, minimalDto);
      } catch (err) {
        caught = err as VendixHttpException;
      }
      expect(caught).toBeInstanceOf(VendixHttpException);
      expect(caught!.errorCode).toBe(ErrorCodes.ORD_EDIT_NOT_ALLOWED_001.code);
      expect(mockPrismaService.orders.updateMany).not.toHaveBeenCalled();
      expect(mockPrismaService.order_items.deleteMany).not.toHaveBeenCalled();
      expect(mockPrismaService.store_users.findFirst).not.toHaveBeenCalled();
    };

    const settledStatesQuery = {
      where: {
        order_id: 500,
        state: { in: ['succeeded', 'captured', 'partially_refunded', 'refunded'] },
      },
      select: { id: true },
    };

    it('QUI-940: PERMITE editar con table_session CERRADA si no hay pagos liquidados ni factura titular', async () => {
      setupContext();
      const contextSpy = spyContext();
      try {
        arrangeEditableDraft();
        mockPrismaService.table_sessions.findFirst
          .mockReset()
          .mockResolvedValueOnce(null) // ninguna abierta
          .mockResolvedValueOnce({ id: 77, closed_at: new Date() });
        mockPrismaService.payments.findFirst.mockResolvedValue(null);
        mockPrismaService.invoices.findFirst.mockResolvedValue(null);
        mockPrismaService.products.findUnique.mockResolvedValue({
          id: 1,
          name: 'Test product',
          product_type: 'simple',
          product_variants: [],
        } as any);

        await service.updateOrderFromEditor(500, fullDto);

        expect(mockPrismaService.payments.findFirst).toHaveBeenCalledWith(
          settledStatesQuery,
        );
        expect(mockPrismaService.invoices.findFirst).toHaveBeenCalled();
        expect(mockPrismaService.orders.updateMany).toHaveBeenCalled();
      } finally {
        contextSpy.mockRestore();
      }
    });

    it('QUI-940: lanza 409 ORD_EDIT_NOT_ALLOWED_001 con table_session CERRADA y pago succeeded', async () => {
      setupContext();
      const contextSpy = spyContext();
      try {
        arrangeClosedSession();
        mockPrismaService.payments.findFirst.mockResolvedValue({ id: 9 });
        await expectEditorBlocked();
        expect(mockPrismaService.payments.findFirst).toHaveBeenCalledWith(
          settledStatesQuery,
        );
      } finally {
        contextSpy.mockRestore();
      }
    });

    it('QUI-940: lanza 409 con table_session CERRADA y pago parcial (estado liquidado)', async () => {
      setupContext();
      const contextSpy = spyContext();
      try {
        arrangeClosedSession();
        // Un pago por monto menor al total sigue siendo un pago liquidado.
        mockPrismaService.payments.findFirst.mockResolvedValue({ id: 10 });
        await expectEditorBlocked();
        expect(mockPrismaService.payments.findFirst).toHaveBeenCalledWith(
          settledStatesQuery,
        );
      } finally {
        contextSpy.mockRestore();
      }
    });

    it('QUI-940: lanza 409 con table_session CERRADA y factura titular activa', async () => {
      setupContext();
      const contextSpy = spyContext();
      try {
        arrangeClosedSession();
        mockPrismaService.payments.findFirst.mockResolvedValue(null);
        mockPrismaService.invoices.findFirst.mockResolvedValue({
          id: 31,
          status: 'accepted',
          customer_id: 5,
        });
        await expectEditorBlocked();
        expect(mockPrismaService.payments.findFirst).toHaveBeenCalledWith(
          settledStatesQuery,
        );
      } finally {
        contextSpy.mockRestore();
      }
    });

    it('PERMITE editar cuando NO existe table_session para el order_id (orden POS-only)', async () => {
      setupContext();
      const contextSpy = spyContext();
      try {
        // El lookup del guard devuelve null → la orden NO está atada a
        // ninguna sesión de mesa (caso típico: órdenes de mostrador o
        // ecommerce sin flujo de mesas).
        mockPrismaService.table_sessions.findFirst.mockResolvedValue(null);

        // arrangeEditableDraft arma el resto del pipeline editable.
        arrangeEditableDraft();

        // El validator `assertVariantRequiredForPrepared` hace un
        // `products.findUnique` por `product_id` (no `findMany`); mock
        // explícito para que el test sea autocontenido cuando corre
        // aislado (el archivo no tiene `jest.clearAllMocks` global y
        // depende de cross-test state).
        mockPrismaService.products.findUnique.mockResolvedValue({
          id: 1,
          name: 'Test product',
          product_type: 'simple',
          product_variants: [],
        } as any);

        // Usamos `fullDto` (no `minimalDto`) porque el pipeline del editor
        // exige los campos de envío (delivery_type, shipping_method_id, etc.)
        // para llegar al claim atómico — `minimalDto` corta antes en
        // `variant-required.validator`.
        await service.updateOrderFromEditor(500, fullDto);

        // El pipeline corrió: el guard no se disparó.
        expect(mockPrismaService.orders.updateMany).toHaveBeenCalledWith(
          expect.objectContaining({
            where: expect.objectContaining({
              id: 500,
              store_id: 1,
              state: { in: ['created', 'draft'] },
            }),
          }),
        );
        // El lookup del guard SÍ se hizo (no se saltó la verificación).
        expect(mockPrismaService.table_sessions.findFirst).toHaveBeenCalledWith(
          expect.objectContaining({
            where: expect.objectContaining({
              order_id: 500,
              closed_at: null,
            }),
          }),
        );
      } finally {
        contextSpy.mockRestore();
      }
    });

    it('PERMITE editar cuando la table_session existe pero sigue ABIERTA', async () => {
      setupContext();
      const contextSpy = spyContext();
      try {
        mockPrismaService.table_sessions.findFirst.mockResolvedValue({ id: 78, closed_at: null });

        arrangeEditableDraft();

        // Mismo setup del validator que el test anterior: autocontenido.
        mockPrismaService.products.findUnique.mockResolvedValue({
          id: 1,
          name: 'Test product',
          product_type: 'simple',
          product_variants: [],
        } as any);

        await service.updateOrderFromEditor(500, fullDto);

        // El claim atómico corrió: el guard no bloqueó.
        expect(mockPrismaService.orders.updateMany).toHaveBeenCalledWith(
          expect.objectContaining({
            where: expect.objectContaining({
              id: 500,
              state: { in: ['created', 'draft'] },
            }),
          }),
        );
        expect(mockPrismaService.table_sessions.findFirst).toHaveBeenCalledWith(
          expect.objectContaining({ where: expect.objectContaining({ order_id: 500, closed_at: null }) }),
        );
      } finally {
        contextSpy.mockRestore();
      }
    });

    it('PERMITE editar con historial cerrado y una sesión ABIERTA vigente', async () => {
      setupContext();
      const contextSpy = spyContext();
      try {
        mockPrismaService.table_sessions.findFirst.mockImplementation(async ({ where }) =>
          where.closed_at === null ? { id: 79, closed_at: null } : { id: 77, closed_at: new Date() },
        );
        arrangeEditableDraft();
        mockPrismaService.products.findUnique.mockResolvedValue({
          id: 1, name: 'Test product', product_type: 'simple', product_variants: [],
        } as any);

        await service.updateOrderFromEditor(500, fullDto);

        expect(mockPrismaService.orders.updateMany).toHaveBeenCalled();
        expect(mockPrismaService.table_sessions.findFirst).toHaveBeenCalledWith(
          expect.objectContaining({ where: expect.objectContaining({ order_id: 500, closed_at: null }) }),
        );
      } finally {
        contextSpy.mockRestore();
      }
    });
  });

  /**
   * C.8 — F-035 (major) / F-047 (blocker): `updateOrderItems` es el OTRO
   * escritor (además de `updateOrderFromEditor`) que reemplaza líneas con
   * `order_items.deleteMany` + recreación. Misma FK, mismo P2003 crudo, y
   * `assertNoPersistedTaxBreakdown` es el MISMO guard compartido — esta
   * prueba cubre el sitio propio de `updateOrderItems` (orders.service.ts,
   * dentro del `$transaction`, justo después de `assertVariantRequiredForPrepared`).
   */
  describe('updateOrderItems — P0-4 desglose reescrito por el servidor', () => {
    const arrange = () => {
      mockRequestContextService.getContext.mockReturnValue({
        store_id: 1,
        organization_id: 1,
        is_super_admin: false,
        user_id: 99,
        request_id: 'req-test-002',
      });
      mockPrismaService.orders.findFirst.mockResolvedValue({
        id: 700,
        store_id: 1,
        state: 'draft',
        shipping_cost: '0.00',
      } as any);
      mockPrismaService.products.findUnique.mockResolvedValue({
        id: 1,
        name: 'Test product',
        product_type: 'simple',
        product_variants: [],
      } as any);
      mockPrismaService.products.findMany.mockResolvedValue([
        productTaxRow(1, {
          id: 11,
          name: 'IVA 19% incl',
          rate: 0.19,
          is_inclusive: true,
        }, 'iva', { base_price: 11900, is_on_sale: false, sale_price: null }),
      ] as any);
      mockPrismaService.orders.update.mockResolvedValue({} as any);
      mockPrismaService.order_items.deleteMany.mockResolvedValue({ count: 1 });
      // Draft: sin reserva; findUnique sirve a los dos reads de la tx.
      mockPrismaService.orders.findUnique.mockResolvedValue({
        id: 700,
        order_items: [
          {
            product_id: 1,
            product_variant_id: null,
            quantity: 3,
            weight: null,
            price_unit_quantity: null,
            applied_price_tier_id: null,
            unit_price: '10000.00',
            total_price: '30000.00',
            tax_rate: '0.19',
            tax_amount_item: '1900.00',
            final_unit_price: '11900.00',
            order_item_taxes: [
              {
                tax_rate_id: 11,
                tax_name: 'IVA 19% incl',
                tax_rate: '0.19',
                tax_amount: '5700.00',
                tax_type: 'iva',
                is_compound: false,
                is_inclusive: true,
              },
            ],
            products: { id: 1, track_inventory: false },
          },
        ],
      } as any);
    };

    describe('QUI-1259: crédito con abono', () => {
      const credit = { payment_form: '2', total_paid: 0, payments: [] };
      let row: Record<string, unknown>;
      const setup = (extra: Record<string, unknown>) => {
        arrange();
        row = { id: 700, store_id: 1, state: 'draft', shipping_cost: '0.00', ...credit, ...extra };
        mockPrismaService.orders.findFirst.mockReset().mockImplementation(async () => ({ ...row }));
        for (const table of ['orders', 'order_items'] as const) {
          for (const write of ['update', 'updateMany', 'deleteMany', 'create', 'createMany']) {
            (mockPrismaService as any)[table][write]?.mockClear();
          }
        }
        useRealCreditAbonoRule();
      };
      const edit = () => 
        service.updateOrderItems(700, {
          items: [{ product_id: 1, product_name: 'Test product', quantity: 2, unit_price: 10000, total_price: 20000 }],
        } as any);
      const expectNothingWritten = () => {
        expect(mockPrismaService.orders.update).not.toHaveBeenCalled();
        expect(mockPrismaService.orders.updateMany).not.toHaveBeenCalled();
        expect(mockPrismaService.order_items.deleteMany).not.toHaveBeenCalled();
        expect(mockPrismaService.order_items.create).not.toHaveBeenCalled();
      };
      afterEach(() => {
        mockPrismaService.orders.findFirst.mockReset();
        mockOrderFlowService.assertNoCreditAbono.mockReset().mockResolvedValue(undefined);
      });

      it.each(CREDIT_ABONO_CASES)('%s: rechaza antes de abrir la transacción', async (_label, extra) => {
        setup(extra);
        mockPrismaService.$transaction.mockClear();
        await expect(edit()).rejects.toMatchObject({ errorCode: 'ORD_EDIT_CREDIT_PAID_001' });
        expect(mockPrismaService.$transaction).not.toHaveBeenCalled();
        expectNothingWritten();
      });

      it('el abono entra con la edición abierta: rechaza dentro de la transacción sin escribir', async () => {
        setup({});
        mockPrismaService.$transaction.mockImplementationOnce((callback: any) => {
          row = { ...row, total_paid: 20 };
          return callback(mockPrismaService);
        });
        await expect(edit()).rejects.toMatchObject({ errorCode: 'ORD_EDIT_CREDIT_PAID_001' });
        expectNothingWritten();
      });

      it.each([
        ['crédito sin abono', {}],
        ['contado', { payment_form: '1' }],
      ])('%s: se edita como antes', async (_label, extra) => {
        setup(extra);
        await edit();
        expect(mockPrismaService.order_items.create).toHaveBeenCalledTimes(1);
        expect(mockPrismaService.orders.update).toHaveBeenCalled();
      });
    });

    describe('H13: non-sales category on PUT /items', () => {
      const icaCategory = {
        id: 999,
        tax_type: 'ica',
        is_inclusive: false,
        tax_rates: [{ id: 5001, name: 'ICA', rate: 0.01, is_compound: false, is_inclusive: false, priority: 0 }],
      };
      const run = async (persistedRateIds: number[]) => {
        arrange();
        mockUnscopedPrismaService.tax_categories.findMany.mockResolvedValue([icaCategory] as any);
        mockUnscopedPrismaService.order_item_taxes.findMany.mockResolvedValue(
          persistedRateIds.map((tax_rate_id) => ({ tax_rate_id })) as any,
        );
        return service
          .updateOrderItems(700, {
            items: [
              { product_id: 1, product_name: 'Test product', quantity: 2, unit_price: 10000, total_price: 20000, tax_category_id: 999 },
            ],
          } as any)
          .catch((e) => e);
      };

      it('rejects an ICA category on a new line', async () => {
        const err: any = await run([]);
        expect(err.errorCode).toBe(ErrorCodes.TAX_ICA_NOT_SALES_TAX_001.code);
        expect(mockPrismaService.order_items.deleteMany).not.toHaveBeenCalled();
      });

      it('accepts it when the order already carries that category', async () => {
        const err: any = await run([5001]);
        // Positive outcome: the update succeeds and the line is written.
        expect(err).not.toBeInstanceOf(Error);
        expect(mockPrismaService.order_items.create).toHaveBeenCalledTimes(1);
      });
    });

    // Hotfix G — PUT /items recrea las líneas: la nota de cocina de cada
    // ítem se conserva si no llega, se reemplaza si llega y se borra con ''.
    describe('caja leída con su código: el servidor pone el precio', () => {
      const CODE = '7700000000066';
      let contextSpy: jest.SpyInstance;
      let saved: any[];

      const setup = (rate: number | null, inclusive = false) => {
        arrange();
        contextSpy = jest.spyOn(RequestContextService, 'getContext').mockReturnValue({
          store_id: 1, organization_id: 1, is_super_admin: false, is_owner: false, user_id: 99,
          permissions: ['store:orders:update'],
        } as any);
        saved = [];
        mockPrismaService.order_items.create.mockClear();
        mockPrismaService.order_items.findMany.mockImplementation(async () => saved);
        mockPrismaService.products.findMany.mockResolvedValue([
          {
            ...productTaxRow(1, { id: 11, name: 'IVA 19%', rate: rate ?? 0, is_inclusive: inclusive }),
            ...(rate == null ? { product_tax_assignments: [] } : {}),
            base_price: 6000,
          },
        ] as any);
        Object.assign(mockPrismaService, {
          price_tiers: {
            findMany: jest.fn().mockResolvedValue([
              { id: 5, name: 'Caja x6', kind: 'sale_unit', is_active: true, is_package_unit: true, units_per_package: 6, discount_percentage: 0, adjustment_type: 'percent_discount', adjustment_value: null, amount_scope: 'per_unit' },
            ]),
          },
          product_price_tier_assignments: {
            findMany: jest.fn().mockResolvedValue([{ product_id: 1, price_tier_id: 5, barcode: CODE }]),
          },
          product_price_tier_overrides: {
            findMany: jest.fn().mockResolvedValue([
              { product_id: 1, price_tier_id: 5, variant_id: null, override_price: 30000, override_units_per_package: null },
            ]),
          },
        });
      };
      afterEach(() => {
        contextSpy.mockRestore();
        mockPrismaService.order_items.findMany.mockReset();
        for (const table of ['price_tiers', 'product_price_tier_assignments', 'product_price_tier_overrides']) {
          delete (mockPrismaService as any)[table];
        }
      });

      const save = (extra: Record<string, unknown> = {}) =>
        service.updateOrderItems(700, {
          items: [
            {
              product_id: 1, product_name: 'Cerveza', quantity: 2, unit_price: 6000, final_unit_price: 6000,
              total_price: 12000, applied_price_tier_id: 5, ...extra,
            },
          ],
        } as any);
      const persisted = () => {
        const row = mockPrismaService.order_items.create.mock.calls[0][0].data;
        return {
          unit: Number(row.unit_price), final: Number(row.final_unit_price),
          total: Number(row.total_price), stock: Number(row.stock_units_consumed),
        };
      };

      it.each([
        ['sin impuesto', null, false, { unit: 30000, final: 30000, total: 60000, stock: 12 }],
        ['IVA agregado', 0.19, false, { unit: 30000, final: 35700, total: 60000, stock: 12 }],
        ['IVA incluido', 0.19, true, { unit: 25210.09, final: 30000, total: 50420.18, stock: 12 }],
      ])('%s: no confía en los $6.000 de la pantalla', async (_name, rate, inclusive, expected) => {
        setup(rate, inclusive);
        await save({ scanned_barcode: CODE });
        expect(persisted()).toEqual(expected);
      });

      it('sin el código, la rechaza y no toca la orden', async () => {
        setup(null);
        mockPrismaService.order_items.deleteMany.mockClear();
        await expect(save()).rejects.toMatchObject({ errorCode: 'PRICING_TIER_PERMISSION_DENIED' });
        expect(mockPrismaService.order_items.deleteMany).not.toHaveBeenCalled();
      });

      it.each([
        ['con permiso y producto editable, se respeta', true, ['store:pos:price_override'], 28000],
        ['producto no editable, vale el del catálogo', false, ['store:pos:price_override'], 30000],
        ['sin permiso, vale el del catálogo', true, [], 30000],
      ])('precio distinto y sin motivo: %s', async (_name, editable, permissions, expected) => {
        setup(null);
        contextSpy.mockReturnValue({ store_id: 1, organization_id: 1, is_super_admin: false, is_owner: false, user_id: 99, permissions } as any);
        const [product] = await mockPrismaService.products.findMany();
        mockPrismaService.products.findMany.mockResolvedValue([{ ...product, allow_pos_price_override: editable }] as any);
        await save({ scanned_barcode: CODE, unit_price: 28000, final_unit_price: 28000, total_price: 56000 });
        expect(persisted()).toMatchObject({ final: expected, total: expected * 2, stock: 12 });
      });

      it('la caja ya guardada conserva el precio con el que se vendió', async () => {
        setup(null);
        saved = [{ product_id: 1, product_variant_id: null, applied_price_tier_id: 5, unit_price: '28000', tax_amount_item: '0', final_unit_price: '28000' }];
        await save({ unit_price: 28000, final_unit_price: 28000, total_price: 56000 });
        expect(persisted()).toEqual({ unit: 28000, final: 28000, total: 56000, stock: 12 });
      });

      it('la caja ya guardada no baja de precio porque la pantalla lo diga', async () => {
        setup(null);
        saved = [{ product_id: 1, product_variant_id: null, applied_price_tier_id: 5, unit_price: '30000', tax_amount_item: '0', final_unit_price: '30000' }];
        await save({ unit_price: 100, final_unit_price: 100, total_price: 200 });
        expect(persisted()).toMatchObject({ final: 30000, total: 60000 });
      });
    });

    describe('QUI-1484: lo agregado a una orden guardada va a cocina', () => {
      const edit = async (order: Record<string, unknown>, options?: { by_agent?: boolean }) => {
        arrange();
        mockEventEmitter.emit.mockClear();
        const read = mockPrismaService.orders.findFirst.getMockImplementation();
        mockPrismaService.orders.findFirst.mockImplementation(async (args: any) =>
          args?.select?.delivery_type
            ? { channel: 'pos', delivery_type: 'direct_delivery', service_session_id: null, ...order }
            : read?.(args),
        );
        await service.updateOrderItems(
          700,
          { items: [{ product_id: 1, product_name: 'Hamburguesa', quantity: 1, unit_price: 10000, total_price: 10000 }] } as any,
          options,
        );
        return mockEventEmitter.emit.mock.calls
          .filter(([event]: any[]) => event === 'kitchen.auto_fire_requested')
          .map(([, request]: any[]) => request);
      };

      it('la de mostrador se pide una vez: como «Caja», o como Vex si la cambió Vex', async () => {
        expect(await edit({})).toEqual([expect.objectContaining({ order_id: 700, source: 'counter' })]);
        expect(await edit({}, { by_agent: true })).toEqual([expect.objectContaining({ order_id: 700, source: 'vex' })]);
      });

      it.each([
        ['un domicilio sin cobrar', { delivery_type: 'home_delivery' }],
        ['una atención de estación', { service_session_id: 4 }],
        ['una orden de la tienda en línea', { channel: 'ecommerce' }],
      ])('%s no se pide', async (_name, order) => {
        expect(await edit(order)).toEqual([]);
      });
    });

    describe('hotfix G: nota por ítem en PUT /items', () => {
      const MARKER = '[BOOKING:{"booking_id":7}]';
      const arrangeWithNote = (notes: string) => {
        arrange();
        mockPrismaService.orders.findUnique.mockResolvedValue({
          id: 700,
          order_items: [
            {
              product_id: 1,
              product_variant_id: null,
              quantity: 3,
              unit_price: '10000.00',
              total_price: '30000.00',
              tax_rate: '0.19',
              tax_amount_item: '1900.00',
              final_unit_price: '11900.00',
              notes,
              order_item_taxes: [],
              products: { id: 1, track_inventory: false },
            },
          ],
        } as any);
      };
      const line = (extra: Record<string, unknown> = {}) => ({
        items: [
          { product_id: 1, product_name: 'Test product', quantity: 2, unit_price: 10000, total_price: 20000, ...extra },
        ],
      } as any);
      const savedNotes = () =>
        mockPrismaService.order_items.create.mock.calls.map(([arg]: any[]) => arg.data.notes);

      it('sin `notes` (cliente viejo) conserva la nota previa, con saltos', async () => {
        arrangeWithNote('Sin cebolla\nBien cocido');
        await service.updateOrderItems(700, line());
        expect(savedNotes()).toEqual(['Sin cebolla\nBien cocido']);
      });

      it('«Quitar nota» (notes vacía) borra la nota y conserva solo el marcador de la reserva', async () => {
        arrangeWithNote(`Sin cebolla ${MARKER}`);
        await service.updateOrderItems(700, line({ notes: '' }));
        expect(savedNotes()).toEqual([MARKER]);
      });

      it('QUI-1547 · DINERO: el saldo por cobrar sigue al total nuevo', async () => {
        arrangeWithNote('Sin cebolla');
        mockPrismaService.orders.updateMany.mockClear();
        mockPrismaService.orders.update.mockClear();
        await service.updateOrderItems(700, line());
        const total = mockPrismaService.orders.update.mock.calls.map(([arg]: any[]) => arg.data.grand_total).find((value) => value != null);
        expect(Number(total)).toBeGreaterThan(0);
        expect(mockPrismaService.orders.updateMany).toHaveBeenCalledWith({
          where: expect.objectContaining({
            id: 700,
            total_paid: 0,
            AND: expect.arrayContaining([
              {
                OR: [
                  { remaining_balance: { gt: 0 } },
                  { delivery_type: 'home_delivery', grand_total: 0 },
                ],
              },
            ]),
          }),
          data: { remaining_balance: total },
        });
      });

      it('una nota nueva reemplaza la anterior', async () => {
        arrangeWithNote('Sin cebolla');
        await service.updateOrderItems(700, line({ notes: ' Poca sal ' }));
        expect(savedNotes()).toEqual(['Poca sal']);
      });
    });

    describe('QUI-999 B2/B4 — destino al editar items', () => {
      const dish = {
        id: 51, price_unit_quantity: null, product_tax_assignments: [],
        product_type: 'physical', is_batch_produced: true, track_inventory: true,
        _count: { recipes: 1 },
      };
      const arrangeEdit = (prevDestination: string | null, available: number, reserved: number) => {
        arrange();
        mockPrismaService.orders.findFirst.mockResolvedValue({
          id: 700, store_id: 1, state: 'draft', shipping_cost: '0.00',
          order_items: [
            { product_id: 51, product_variant_id: null, fulfillment_destination: prevDestination },
          ],
        } as any);
        mockPrismaService.products.findMany.mockResolvedValue([dish] as any);
        mockPrismaService.products.findUnique.mockResolvedValue({
          id: 51, name: 'Torta', product_type: 'physical', product_variants: [],
        } as any);
        mockPrismaService.stores.findUnique.mockResolvedValue({ industries: ['restaurant'] } as any);
        (mockPrismaService as any).stock_levels = {
          findMany: jest.fn().mockResolvedValue(
            available > 0 ? [{ product_id: 51, product_variant_id: null, quantity_available: available }] : [],
          ),
        };
        (mockPrismaService as any).stock_reservations = {
          findMany: jest.fn().mockResolvedValue(
            reserved > 0 ? [{ product_id: 51, product_variant_id: null, quantity: reserved }] : [],
          ),
        };
      };
      const editDto = (extra: Record<string, unknown> = {}) => ({
        items: [{ product_id: 51, product_name: 'Torta', quantity: 2, unit_price: 100, total_price: 200, ...extra }],
      } as any);
      const persisted = () => mockPrismaService.order_items.create.mock.calls[0][0].data;

      afterEach(() => {
        mockPrismaService.stores.findUnique.mockReset();
        delete (mockPrismaService as any).stock_levels;
        delete (mockPrismaService as any).stock_reservations;
      });

      it('B2: a "Del stock" line whose units are all held by this order stays stock after the edit', async () => {
        arrangeEdit('stock', 0, 2);
        await service.updateOrderItems(700, editDto());
        expect(persisted()).toMatchObject({ fulfillment_destination: 'stock', skip_kds: true });
        expect((mockPrismaService as any).stock_reservations.findMany).toHaveBeenCalledWith(
          expect.objectContaining({
            where: expect.objectContaining({ reserved_for_type: 'order', reserved_for_id: 700 }),
          }),
        );
      });

      it('B4: the cashier choice sent in the edit wins over the persisted destination', async () => {
        arrangeEdit('stock', 5, 0);
        await service.updateOrderItems(700, editDto({ fulfillment_destination: 'production' }));
        expect(persisted()).toMatchObject({ fulfillment_destination: 'production', skip_kds: true });
      });

      it('control: a legacy line (NULL destination) stays without destination', async () => {
        arrangeEdit(null, 0, 0);
        await service.updateOrderItems(700, editDto());
        expect(persisted()).not.toHaveProperty('fulfillment_destination');
      });
    });

    it('rejects a stock shortfall before releasing old reservations or replacing lines', async () => {
      arrange();
      const shortage = new VendixHttpException(
        ErrorCodes.INV_STOCK_INSUFFICIENT_LINES,
        'Test product sin existencias',
        { items: [{ product_id: 1, product_variant_id: null, product_name: 'Test product', kind: 'product', requested: 2, available: 0 }] },
      );
      mockStockValidator.assertLinesAvailable.mockRejectedValueOnce(shortage);

      await expect(service.updateOrderItems(700, {
        items: [{ product_id: 1, product_name: 'Test product', quantity: 2, unit_price: 11900, total_price: 23800 }],
      } as any)).rejects.toMatchObject({
        errorCode: 'INV_STOCK_INSUFFICIENT_LINES',
      });
      expect(mockStockValidator.assertLinesAvailable).toHaveBeenCalledWith(
        [expect.objectContaining({ product_id: 1, quantity: 2 })],
        { orderId: 700, tx: mockPrismaService, allowOversell: false },
      );
      expect(mockStockLevelManager.releaseReservationsByReference).not.toHaveBeenCalled();
      expect(mockPrismaService.order_items.deleteMany).not.toHaveBeenCalled();
    });

    describe('QUI-1089: servicio agendado en el carrito (PUT items)', () => {
      const booking = { date: '2030-01-10', start_time: '10:00', end_time: '11:00', provider_id: 5 };
      const serviceLine = { product_id: 1, product_name: 'Test product', quantity: 1, unit_price: 11900, total_price: 11900 };
      let lineBookings: {
        assertBlock: jest.Mock;
        assertCustomer: jest.Mock;
        createForOrder: jest.Mock;
        cancelOrderBookings: jest.Mock;
        relinkKeptBookings: jest.Mock;
        announceCreated: jest.Mock;
        quotePlanLine: jest.Mock;
      };
      const arrangeBooking = () => {
        arrange();
        mockPrismaService.orders.findFirst.mockResolvedValue({
          id: 700, store_id: 1, state: 'draft', shipping_cost: '0.00', customer_id: 9,
        } as any);
        mockPrismaService.order_items.findMany.mockResolvedValue([
          { id: 61, product_id: 1, product_variant_id: null },
        ] as any);
        lineBookings = {
          assertBlock: jest.fn(),
          assertCustomer: jest.fn(),
          createForOrder: jest.fn().mockResolvedValue([501]),
          cancelOrderBookings: jest.fn().mockResolvedValue({ cancelled: [], keptWithDeposit: [] }),
          relinkKeptBookings: jest.fn().mockResolvedValue(undefined),
          announceCreated: jest.fn().mockResolvedValue(undefined),
          quotePlanLine: jest.fn().mockResolvedValue(null),
        };
        (service as any).orderLineBookings = lineBookings;
      };
      afterEach(() => {
        delete (service as any).orderLineBookings;
        mockPrismaService.order_items.findMany.mockReset();
      });

      it('crea la reserva de la línea nueva dentro de la transacción que guarda las líneas', async () => {
        arrangeBooking();
        await service.updateOrderItems(700, { items: [{ ...serviceLine, booking }] } as any);

        expect(lineBookings.assertCustomer).toHaveBeenCalledWith(9, true);
        expect(lineBookings.createForOrder).toHaveBeenCalledWith(mockPrismaService, {
          storeId: 1,
          orderId: 700,
          customerId: 9,
          lines: [{ orderItemId: 61, productId: 1, productVariantId: null, booking }],
        });
        expect(mockPrismaService.order_items.create).toHaveBeenCalled();
      });

      it('modo Plan: el servidor fija precio y nombre de la línea nueva e ignora el precio del cliente', async () => {
        arrangeBooking();
        lineBookings.quotePlanLine.mockResolvedValue({
          price: 3400000, unitPrice: 850000, priceMode: 'per_person', totalPax: 4, productName: 'Expedición Cabo de la Vela',
        });
        const planBlock = { date: '2030-01-10', pax_adults: 4 };
        await service.updateOrderItems(700, {
          items: [{ ...serviceLine, unit_price: 1, total_price: 1, final_unit_price: 1, booking: planBlock }],
        } as any);

        expect(lineBookings.quotePlanLine).toHaveBeenCalledWith(mockPrismaService, { storeId: 1, productId: 1, productVariantId: null, block: planBlock, quantity: 1 });
        const created = mockPrismaService.order_items.create.mock.calls[0][0].data;
        expect(created).toMatchObject({
          product_name: 'Expedición Cabo de la Vela (4 personas × $850.000)',
          quantity: 1,
        });
        // r4 P1-1: plan per_person 850.000 × 4 with 19 % VAT included → the line charges the
        // quoted 3.400.000 (VAT inside), never 4.046.000 (VAT added on top of the plan price).
        expect(Number(created.final_unit_price)).toBe(3400000);
        expect(Number(created.unit_price)).toBeCloseTo(2857142.86, 2);
        expect(Number(created.total_price) + Number(created.tax_amount_item)).toBeCloseTo(3400000, 2);
        const header = mockPrismaService.orders.update.mock.calls
          .map((call: any[]) => call[0]?.data)
          .find((data: any) => data?.grand_total != null);
        expect(Number(header.grand_total)).toBe(3400000);
      });

      it('QUI-1158 modo Plan con precio editado autorizado: conserva final_unit_price, despeja IVA y actualiza etiqueta por persona', async () => {
        arrangeBooking();
        mockPrismaService.products.findFirst.mockResolvedValue({
          id: 1,
          name: 'Expedición Cabo de la Vela',
          allow_pos_price_override: true,
        });
        const ctxSpy = jest.spyOn(RequestContextService, 'getContext').mockReturnValue({
          store_id: 1,
          organization_id: 1,
          user_id: 5,
          roles: ['cashier'],
          permissions: ['store:pos:price_override'],
        } as any);
        try {
          lineBookings.quotePlanLine.mockResolvedValue({
            price: 3400000, unitPrice: 850000, priceMode: 'per_person', totalPax: 4, productName: 'Expedición Cabo de la Vela',
          });
          const planBlock = { date: '2030-01-10', pax_adults: 4 };
          await service.updateOrderItems(700, {
            items: [{
              ...serviceLine,
              unit_price: 2352941.18,
              total_price: 2352941.18,
              final_unit_price: 2800000,
              is_price_overridden: true,
              price_override_reason: 'Precio negociado',
              booking: planBlock,
            }],
          } as any);

          const created = mockPrismaService.order_items.create.mock.calls[0][0].data;
          expect(created).toMatchObject({
            product_name: 'Expedición Cabo de la Vela (4 personas × $700.000)',
            is_price_overridden: true,
            price_override_reason: 'Precio negociado',
            price_overridden_by_user_id: 5,
          });
          expect(Number(created.final_unit_price)).toBe(2800000);
          expect(Number(created.unit_price)).toBeCloseTo(2352941.18, 2);
          expect(Number(created.total_price) + Number(created.tax_amount_item)).toBeCloseTo(2800000, 2);
          const header = mockPrismaService.orders.update.mock.calls
            .map((call: any[]) => call[0]?.data)
            .find((data: any) => data?.grand_total != null);
          expect(Number(header.grand_total)).toBe(2800000);
        } finally {
          ctxSpy.mockRestore();
        }
      });

      it('QUI-1158 modo Plan con precio editado rechaza si allow_pos_price_override es false o falta permiso', async () => {
        arrangeBooking();
        lineBookings.quotePlanLine.mockResolvedValue({
          price: 3400000, unitPrice: 850000, priceMode: 'per_person', totalPax: 4, productName: 'Expedición Cabo de la Vela',
        });
        const planBlock = { date: '2030-01-10', pax_adults: 4 };
        const overrideItem = {
          ...serviceLine,
          unit_price: 2800000,
          total_price: 2800000,
          final_unit_price: 2800000,
          is_price_overridden: true,
          booking: planBlock,
        };

        mockPrismaService.products.findFirst.mockResolvedValue({
          id: 1,
          name: 'Expedición Cabo de la Vela',
          allow_pos_price_override: false,
        });
        await expect(
          service.updateOrderItems(700, { items: [overrideItem] } as any),
        ).rejects.toMatchObject({ errorCode: 'POS_PRICE_OVERRIDE_NOT_ALLOWED_001' });

        mockPrismaService.products.findFirst.mockResolvedValue({
          id: 1,
          name: 'Expedición Cabo de la Vela',
          allow_pos_price_override: true,
        });
        const ctxSpy = jest.spyOn(RequestContextService, 'getContext').mockReturnValue({
          store_id: 1,
          organization_id: 1,
          user_id: 5,
          roles: ['cashier'],
          permissions: [],
        } as any);
        try {
          await expect(
            service.updateOrderItems(700, { items: [overrideItem] } as any),
          ).rejects.toMatchObject({ errorCode: 'AUTH_PERM_001' });
        } finally {
          ctxSpy.mockRestore();
        }
      });

      it('QUI-1158 P1-1: plan con final_unit_price igual al precio del catálogo no dispara la compuerta de permiso', async () => {
        arrangeBooking();
        lineBookings.quotePlanLine.mockResolvedValue({
          price: 3400000, unitPrice: 850000, priceMode: 'per_person', totalPax: 4, productName: 'Expedición Cabo de la Vela',
        });
        mockPrismaService.products.findFirst.mockResolvedValue({
          id: 1,
          name: 'Expedición Cabo de la Vela',
          allow_pos_price_override: false,
        });
        const ctxSpy = jest.spyOn(RequestContextService, 'getContext').mockReturnValue({
          store_id: 1,
          organization_id: 1,
          user_id: 12,
          roles: ['cashier'],
          permissions: [],
        } as any);
        try {
          const planBlock = { date: '2030-01-10', pax_adults: 4 };
          await service.updateOrderItems(700, {
            items: [{
              ...serviceLine,
              unit_price: 2857142.86,
              total_price: 2857142.86,
              final_unit_price: 3400000,
              is_price_overridden: true,
              price_override_reason: 'Bandera colgada',
              booking: planBlock,
            }],
          } as any);

          const created = mockPrismaService.order_items.create.mock.calls[0][0].data;
          expect(created.is_price_overridden).toBe(false);
          expect(created.price_override_reason).toBeUndefined();
          expect(created.price_overridden_by_user_id).toBeUndefined();
          expect(Number(created.final_unit_price)).toBe(3400000);
        } finally {
          ctxSpy.mockRestore();
        }
      });

      /**
       * QUI-1158 r2 (P2-1): a reservation made from Reservas and opened in the POS comes back
       * with `booking_id` (no schedule block) and the name the cart knows. After the cashier
       * edits its price, order, ticket and invoice show the per-person price of the edit.
       */
      describe('QUI-1158 r2: paquete de una reserva abierta en el POS (booking_id)', () => {
        const keptBooking = {
          id: 33,
          product_id: 1,
          product_variant_id: null,
          date: new Date('2030-01-10T00:00:00.000Z'),
          departure_id: null,
          pax_adults: 4,
          pax_children: 0,
        };
        const keptLine = (extra: Record<string, unknown>) => ({
          ...serviceLine,
          product_name: 'Expedición Cabo de la Vela (4 personas × $850.000)',
          unit_price: 2352941.18,
          total_price: 2352941.18,
          booking_id: 33,
          ...extra,
        });
        const arrangeKept = () => {
          arrangeBooking();
          mockPrismaService.bookings.findMany.mockResolvedValue([keptBooking] as any);
          lineBookings.quotePlanLine.mockResolvedValue({
            price: 3400000, unitPrice: 850000, priceMode: 'per_person', totalPax: 4, productName: 'Expedición Cabo de la Vela',
          });
          mockPrismaService.products.findFirst.mockResolvedValue({
            id: 1, name: 'Expedición Cabo de la Vela', allow_pos_price_override: true,
          });
          return jest.spyOn(RequestContextService, 'getContext').mockReturnValue({
            store_id: 1, organization_id: 1, user_id: 5, roles: ['cashier'], permissions: ['store:pos:price_override'],
          } as any);
        };
        afterEach(() => {
          mockPrismaService.bookings.findMany.mockReset();
          mockPrismaService.bookings.findMany.mockResolvedValue([]);
        });

        it('el precio editado renombra la línea con el precio por persona de la edición', async () => {
          const ctxSpy = arrangeKept();
          try {
            await service.updateOrderItems(700, {
              items: [keptLine({ final_unit_price: 2800000, is_price_overridden: true })],
            } as any);

            expect(mockPrismaService.bookings.findMany).toHaveBeenCalledWith(
              expect.objectContaining({
                where: expect.objectContaining({ id: { in: [33] }, store_id: 1, order_id: 700 }),
              }),
            );
            expect(lineBookings.quotePlanLine).toHaveBeenCalledWith(mockPrismaService, {
              storeId: 1,
              productId: 1,
              productVariantId: null,
              block: { date: '2030-01-10', departure_id: null, pax_adults: 4, pax_children: 0 },
            });
            // QUI-1501: una línea cancelada no le presta su nombre a la vigente.
            expect(mockPrismaService.order_items.findMany).toHaveBeenCalledWith(
              expect.objectContaining({
                where: { order_id: 700, cancelled_at: null, product_id: { in: [1] } },
              }),
            );
            const created = mockPrismaService.order_items.create.mock.calls[0][0].data;
            expect(created.product_name).toBe('Expedición Cabo de la Vela (4 personas × $700.000)');
            expect(Number(created.final_unit_price)).toBe(2800000);
            expect(created.is_price_overridden).toBe(true);
          } finally {
            ctxSpy.mockRestore();
          }
        });

        it('sin el precio que cobra la línea, conserva el nombre que trae y no cotiza el plan', async () => {
          const ctxSpy = arrangeKept();
          try {
            await service.updateOrderItems(700, { items: [keptLine({})] } as any);

            expect(lineBookings.quotePlanLine).not.toHaveBeenCalled();
            const created = mockPrismaService.order_items.create.mock.calls[0][0].data;
            expect(created.product_name).toBe('Expedición Cabo de la Vela (4 personas × $850.000)');
          } finally {
            ctxSpy.mockRestore();
          }
        });

        it('si hoy el plan no se puede cotizar (salida cerrada), guarda la edición con el nombre que trae', async () => {
          const ctxSpy = arrangeKept();
          lineBookings.quotePlanLine.mockRejectedValue(
            new VendixHttpException(ErrorCodes.POS_BOOKING_INVALID, 'Salida cerrada'),
          );
          try {
            await service.updateOrderItems(700, {
              items: [keptLine({ final_unit_price: 2800000, is_price_overridden: true })],
            } as any);

            const created = mockPrismaService.order_items.create.mock.calls[0][0].data;
            expect(created.product_name).toBe('Expedición Cabo de la Vela (4 personas × $850.000)');
            expect(Number(created.final_unit_price)).toBe(2800000);
          } finally {
            ctxSpy.mockRestore();
          }
        });

        /**
         * QUI-1158 r3 (P3-1): adding another item re-sends the package line at the price the
         * order already charges. It keeps its stored label and the plan is not quoted again,
         * even if the cart sends the catalog name or today's plan would quote another label.
         */
        it('sin cambio de precio conserva la etiqueta guardada y no vuelve a cotizar el plan', async () => {
          const ctxSpy = arrangeKept();
          mockPrismaService.order_items.findMany.mockResolvedValue([{
            id: 61,
            product_id: 1,
            product_variant_id: null,
            product_name: 'Expedición Cabo de la Vela (4 personas × $700.000)',
            unit_price: '2352941.18',
            tax_amount_item: '447058.82',
            final_unit_price: '2800000.00',
          }] as any);
          try {
            await service.updateOrderItems(700, {
              items: [
                keptLine({
                  product_name: 'Expedición Cabo de la Vela',
                  final_unit_price: 2800000,
                  is_price_overridden: true,
                }),
              ],
            } as any);

            expect(lineBookings.quotePlanLine).not.toHaveBeenCalled();
            const created = mockPrismaService.order_items.create.mock.calls[0][0].data;
            expect(created.product_name).toBe('Expedición Cabo de la Vela (4 personas × $700.000)');
            expect(Number(created.final_unit_price)).toBe(2800000);
          } finally {
            ctxSpy.mockRestore();
          }
        });

        it('con precio distinto al que guarda la orden sí renombra con el precio por persona nuevo', async () => {
          const ctxSpy = arrangeKept();
          mockPrismaService.order_items.findMany.mockResolvedValue([{
            id: 61,
            product_id: 1,
            product_variant_id: null,
            product_name: 'Expedición Cabo de la Vela (4 personas × $850.000)',
            unit_price: '2857142.86',
            tax_amount_item: '542857.14',
            final_unit_price: '3400000.00',
          }] as any);
          try {
            await service.updateOrderItems(700, {
              items: [keptLine({ final_unit_price: 2800000, is_price_overridden: true })],
            } as any);

            expect(lineBookings.quotePlanLine).toHaveBeenCalledTimes(1);
            const created = mockPrismaService.order_items.create.mock.calls[0][0].data;
            expect(created.product_name).toBe('Expedición Cabo de la Vela (4 personas × $700.000)');
          } finally {
            ctxSpy.mockRestore();
          }
        });
      });

      it('QUI-1158 P1-1: mesero sin permiso puede cambiar cantidad de una línea ya editada en mesa/orden adoptada sin error 403/400 y conserva el autor original', async () => {
        arrange();
        mockPrismaService.orders.findUnique.mockResolvedValue({
          id: 700,
          order_items: [
            {
              product_id: 1,
              product_variant_id: null,
              quantity: 1,
              weight: null,
              price_unit_quantity: null,
              applied_price_tier_id: null,
              unit_price: '7563.03',
              total_price: '7563.03',
              tax_rate: '0.19',
              tax_amount_item: '1436.97',
              final_unit_price: '9000.00',
              is_price_overridden: true,
              price_override_reason: 'Cortesía supervisor',
              price_overridden_by_user_id: 42,
              order_item_taxes: [],
              products: { id: 1, track_inventory: false },
            },
          ],
        } as any);
        mockPrismaService.products.findFirst.mockResolvedValue({
          id: 1,
          name: 'Test product',
          allow_pos_price_override: false,
        });
        const ctxSpy = jest.spyOn(RequestContextService, 'getContext').mockReturnValue({
          store_id: 1,
          organization_id: 1,
          user_id: 88,
          roles: ['waiter'],
          permissions: [],
        } as any);
        try {
          await service.updateOrderItems(700, {
            items: [
              {
                product_id: 1,
                product_name: 'Test product',
                quantity: 2,
                unit_price: 7563.03,
                total_price: 15126.06,
                final_unit_price: 9000,
                is_price_overridden: true,
                price_override_reason: 'Cortesía supervisor',
              },
            ],
          } as any);

          const created = mockPrismaService.order_items.create.mock.calls[0][0].data;
          expect(created.quantity).toBe(2);
          expect(Number(created.final_unit_price)).toBe(9000);
          expect(created.is_price_overridden).toBe(true);
          expect(created.price_override_reason).toBe('Cortesía supervisor');
          expect(created.price_overridden_by_user_id).toBe(42);
        } finally {
          ctxSpy.mockRestore();
        }
      });

      it('QUI-1158 P1-1: mesero sin permiso agrega otra unidad con precio de catálogo aunque el cliente mande is_price_overridden=true colgada', async () => {
        arrange();
        mockPrismaService.orders.findUnique.mockResolvedValue({
          id: 700,
          order_items: [
            {
              product_id: 1,
              product_variant_id: null,
              quantity: 1,
              weight: null,
              price_unit_quantity: null,
              applied_price_tier_id: null,
              unit_price: '7563.03',
              total_price: '7563.03',
              tax_rate: '0.19',
              tax_amount_item: '1436.97',
              final_unit_price: '9000.00',
              is_price_overridden: true,
              price_override_reason: 'Cortesía supervisor',
              price_overridden_by_user_id: 42,
              order_item_taxes: [],
              products: { id: 1, track_inventory: false },
            },
          ],
        } as any);
        mockPrismaService.products.findFirst.mockResolvedValue({
          id: 1,
          name: 'Test product',
          allow_pos_price_override: false,
        });
        const ctxSpy = jest.spyOn(RequestContextService, 'getContext').mockReturnValue({
          store_id: 1,
          organization_id: 1,
          user_id: 88,
          roles: ['waiter'],
          permissions: [],
        } as any);
        try {
          await service.updateOrderItems(700, {
            items: [
              {
                product_id: 1,
                product_name: 'Test product',
                quantity: 2,
                unit_price: 10000,
                total_price: 20000,
                final_unit_price: 11900,
                is_price_overridden: true,
                price_override_reason: 'Cortesía supervisor',
              },
            ],
          } as any);

          const created = mockPrismaService.order_items.create.mock.calls[0][0].data;
          expect(created.quantity).toBe(2);
          expect(Number(created.final_unit_price)).toBe(11900);
          expect(created.is_price_overridden).toBe(false);
          expect(created.price_override_reason).toBeUndefined();
          expect(created.price_overridden_by_user_id).toBeUndefined();
        } finally {
          ctxSpy.mockRestore();
        }
      });

      it('QUI-1158 P1-1/P2-1: editar el precio de una línea no-plan valida flag + permiso y registra price_overridden_by_user_id', async () => {
        arrange();
        const editedLine = {
          product_id: 1,
          product_name: 'Test product',
          quantity: 1,
          unit_price: 6722.69,
          total_price: 6722.69,
          final_unit_price: 8000,
          is_price_overridden: true,
          price_override_reason: 'Ajuste en mesa',
        };

        mockPrismaService.products.findFirst.mockResolvedValue({
          id: 1,
          name: 'Test product',
          allow_pos_price_override: false,
        });
        await expect(
          service.updateOrderItems(700, { items: [editedLine] } as any),
        ).rejects.toMatchObject({ errorCode: 'POS_PRICE_OVERRIDE_NOT_ALLOWED_001' });

        mockPrismaService.products.findFirst.mockResolvedValue({
          id: 1,
          name: 'Test product',
          allow_pos_price_override: true,
        });
        const noPermSpy = jest.spyOn(RequestContextService, 'getContext').mockReturnValue({
          store_id: 1,
          organization_id: 1,
          user_id: 88,
          roles: ['cashier'],
          permissions: [],
        } as any);
        try {
          await expect(
            service.updateOrderItems(700, { items: [editedLine] } as any),
          ).rejects.toMatchObject({ errorCode: 'AUTH_PERM_001' });
        } finally {
          noPermSpy.mockRestore();
        }

        const withPermSpy = jest.spyOn(RequestContextService, 'getContext').mockReturnValue({
          store_id: 1,
          organization_id: 1,
          user_id: 55,
          roles: ['cashier'],
          permissions: ['store:pos:price_override'],
        } as any);
        try {
          await service.updateOrderItems(700, { items: [editedLine] } as any);
          const created = mockPrismaService.order_items.create.mock.calls[0][0].data;
          expect(Number(created.final_unit_price)).toBe(8000);
          expect(created.is_price_overridden).toBe(true);
          expect(created.price_override_reason).toBe('Ajuste en mesa');
          expect(created.price_overridden_by_user_id).toBe(55);
        } finally {
          withPermSpy.mockRestore();
        }
      });

      it('QUI-1158 P2-1/P2-2: conversión de cotización/reserva con precio editado e IVA exclusivo 19% despeja impuestos desde el bruto y registra price_overridden_by_user_id', async () => {
        const rates = new Map<number, any[]>([
          [
            1,
            [
              {
                id: 12,
                name: 'IVA 19% excl',
                rate: 0.19,
                is_compound: false,
                tax_type: 'iva',
                is_inclusive: false,
              },
            ],
          ],
        ]);
        const planned = (service as any).planServerOrderLine(
          {
            product_id: 1,
            quantity: 2,
            unit_price: 84033.61,
            total_price: 168067.22,
            final_unit_price: 100000,
            is_price_overridden: true,
          },
          null,
          rates,
          new Map(),
          100000, // catalog shelf 100.000 + 19% excl = 119.000 gross
          'orders.create',
        );
        expect(planned.final_unit_price).toBe(100000);
        expect(planned.unit_price).toBeCloseTo(84033.62, 2);
        expect(planned.tax_amount_item).toBeCloseTo(15966.38, 2);
        expect(planned.total_price).toBeCloseTo(168067.24, 2);
        expect(planned.line_tax_total).toBeCloseTo(31932.76, 2);
        expect(planned.total_price + planned.line_tax_total).toBeCloseTo(200000, 2);
        expect(planned.taxes[0].is_inclusive).toBe(false);

        // Si el precio coincide con el bruto de catálogo (119.000), no entra en editedGross
        // y suma el 19% exclusivo sobre la base normalmente.
        const atCatalog = (service as any).planServerOrderLine(
          {
            product_id: 1,
            quantity: 1,
            unit_price: 100000,
            total_price: 100000,
            final_unit_price: 119000,
            is_price_overridden: true,
          },
          null,
          rates,
          new Map(),
          100000,
          'orders.create',
        );
        expect(atCatalog.source).toBe('exclusive_base');
        expect(atCatalog.unit_price).toBe(100000);
        expect(atCatalog.tax_amount_item).toBe(19000);
        expect(atCatalog.final_unit_price).toBe(119000);
      });

      it('modo Plan con variante: la cotización del plan lleva la variante de la línea', async () => {
        arrangeBooking();
        const planBlock = { date: '2030-01-10', pax_adults: 4 };
        await (service as any).applyPlanLinePricing(1, [
          { product_id: 1, product_variant_id: 71, booking: planBlock, unit_price: 1 },
        ]);

        expect(lineBookings.quotePlanLine).toHaveBeenCalledWith(
          mockPrismaService,
          expect.objectContaining({ productId: 1, productVariantId: 71 }),
        );
      });

      it('si la reserva falla (horario tomado), el PUT falla completo', async () => {
        arrangeBooking();
        lineBookings.createForOrder.mockRejectedValue(new VendixHttpException(ErrorCodes.POS_BOOKING_SLOT_TAKEN));
        await expect(
          service.updateOrderItems(700, { items: [{ ...serviceLine, booking }] } as any),
        ).rejects.toMatchObject({ errorCode: 'POS_BOOKING_SLOT_TAKEN' });
      });

      it('una línea con reserva y booking a la vez se rechaza antes de escribir', async () => {
        arrangeBooking();
        await expect(
          service.updateOrderItems(700, { items: [{ ...serviceLine, booking_id: 3, booking }] } as any),
        ).rejects.toMatchObject({ errorCode: 'POS_BOOKING_INVALID' });
        expect(mockPrismaService.order_items.deleteMany).not.toHaveBeenCalled();
      });

      it('booking.created se anuncia después del commit con las reservas creadas', async () => {
        arrangeBooking();
        await service.updateOrderItems(700, { items: [{ ...serviceLine, booking }] } as any);
        expect(lineBookings.announceCreated).toHaveBeenCalledWith([501], mockPrismaService);
        expect(lineBookings.announceCreated.mock.invocationCallOrder[0]).toBeGreaterThan(
          lineBookings.createForOrder.mock.invocationCallOrder[0],
        );
      });

      it('P1-1: sin booking_id conservado, cancela las reservas de la orden; las líneas sin reserva se pasan para emparejar', async () => {
        arrangeBooking();
        await service.updateOrderItems(700, { items: [{ ...serviceLine, quantity: 2 }] } as any);
        expect(lineBookings.cancelOrderBookings).toHaveBeenCalledWith(mockPrismaService, {
          storeId: 1,
          orderId: 700,
          keepBookingIds: [],
          unclaimedLines: [expect.objectContaining({ product_id: 1, quantity: 2 })],
          rejectWithDeposit: true,
        });
        // Cancelled inside the same transaction, before the lines are recreated.
        expect(lineBookings.cancelOrderBookings.mock.invocationCallOrder[0]).toBeLessThan(
          mockPrismaService.order_items.create.mock.invocationCallOrder[0],
        );
      });

      it('P1-1: la línea que conserva su reserva (sin estación) no se cancela y su reserva apunta a la línea recreada', async () => {
        arrangeBooking();
        await service.updateOrderItems(700, { items: [{ ...serviceLine, booking_id: 3 }] } as any);
        expect(lineBookings.cancelOrderBookings).toHaveBeenCalledWith(mockPrismaService, {
          storeId: 1,
          orderId: 700,
          keepBookingIds: [3],
          unclaimedLines: [],
          rejectWithDeposit: true,
        });
        expect(lineBookings.relinkKeptBookings).toHaveBeenCalledWith(mockPrismaService, {
          storeId: 1,
          orderId: 700,
          links: [{ bookingId: 3, orderItemId: 61 }],
        });
        expect(lineBookings.createForOrder).not.toHaveBeenCalled();
      });

      it('r2 P1: quitar la línea de una reserva con anticipo rechaza el PUT completo y no recrea líneas', async () => {
        arrangeBooking();
        lineBookings.cancelOrderBookings.mockRejectedValue(
          new VendixHttpException(
            ErrorCodes.ORDER_BOOKING_HAS_DEPOSIT,
            'La reserva BKG-1 tiene anticipo; cancélala desde Reservas.',
          ),
        );
        await expect(
          service.updateOrderItems(700, { items: [{ ...serviceLine, quantity: 2 }] } as any),
        ).rejects.toMatchObject({ errorCode: 'ORDER_BOOKING_HAS_DEPOSIT' });
        expect(mockPrismaService.order_items.create).not.toHaveBeenCalled();
        expect(lineBookings.createForOrder).not.toHaveBeenCalled();
      });

      it('sin el servicio de reservas inyectado responde POS_BOOKING_UNAVAILABLE (no STATION_012)', async () => {
        arrangeBooking();
        delete (service as any).orderLineBookings;
        await expect(
          service.updateOrderItems(700, { items: [{ ...serviceLine, booking }] } as any),
        ).rejects.toMatchObject({ errorCode: 'POS_BOOKING_UNAVAILABLE' });
      });

      it('sin servicio agendado no se crea ninguna reserva (comportamiento previo)', async () => {
        arrangeBooking();
        await service.updateOrderItems(700, { items: [{ ...serviceLine, quantity: 2 }] } as any);
        expect(lineBookings.createForOrder).not.toHaveBeenCalled();
      });
    });

    describe('QUI-940: sesión cerrada en PUT items', () => {
      const withClosedSession = async (fn: () => Promise<void>) => {
        const contextSpy = jest.spyOn(RequestContextService, 'getContext').mockReturnValue({
          store_id: 1, organization_id: 1, user_id: 99,
        } as any);
        try {
          arrange();
          mockPrismaService.table_sessions.findFirst
            .mockResolvedValueOnce(null) // ninguna abierta
            .mockResolvedValueOnce({ id: 70 });
          await fn();
        } finally {
          contextSpy.mockRestore();
        }
      };

      const settledQuery = {
        where: {
          order_id: 700,
          state: { in: ['succeeded', 'captured', 'partially_refunded', 'refunded'] },
        },
        select: { id: true },
      };

      it('PERMITE PUT items con solo sesión cerrada si no hay pago liquidado ni factura titular', async () => {
        await withClosedSession(async () => {
          mockPrismaService.payments.findFirst.mockResolvedValue(null);
          mockPrismaService.invoices.findFirst.mockResolvedValue(null);

          await service.updateOrderItems(700, {
            items: [{ product_id: 1, product_name: 'Test product', quantity: 2, unit_price: 11900, total_price: 23800 }],
          } as any);

          expect(mockPrismaService.payments.findFirst).toHaveBeenCalledWith(settledQuery);
          expect(mockPrismaService.orders.update).toHaveBeenCalled();
        });
      });

      it('rechaza PUT items con sesión cerrada y pago succeeded antes de escribir', async () => {
        await withClosedSession(async () => {
          mockPrismaService.payments.findFirst.mockResolvedValue({ id: 9 });

          await expect(service.updateOrderItems(700, { items: [] } as any)).rejects
            .toMatchObject({ errorCode: ErrorCodes.ORD_EDIT_NOT_ALLOWED_001.code });
          expect(mockPrismaService.payments.findFirst).toHaveBeenCalledWith(settledQuery);
          expect(mockPrismaService.orders.update).not.toHaveBeenCalled();
          expect(mockPrismaService.order_items.deleteMany).not.toHaveBeenCalled();
        });
      });

      it('rechaza PUT items con sesión cerrada y pago parcial (estado liquidado)', async () => {
        await withClosedSession(async () => {
          // Pago por monto menor al total: sigue siendo un pago liquidado.
          mockPrismaService.payments.findFirst.mockResolvedValue({ id: 10 });

          await expect(service.updateOrderItems(700, { items: [] } as any)).rejects
            .toMatchObject({ errorCode: ErrorCodes.ORD_EDIT_NOT_ALLOWED_001.code });
          expect(mockPrismaService.payments.findFirst).toHaveBeenCalledWith(settledQuery);
          expect(mockPrismaService.orders.update).not.toHaveBeenCalled();
        });
      });

      it('rechaza PUT items con sesión cerrada y factura titular activa', async () => {
        await withClosedSession(async () => {
          mockPrismaService.payments.findFirst.mockResolvedValue(null);
          mockPrismaService.invoices.findFirst.mockResolvedValue({ id: 31, status: 'accepted', customer_id: 5 });

          await expect(service.updateOrderItems(700, { items: [] } as any)).rejects
            .toMatchObject({ errorCode: ErrorCodes.ORD_EDIT_NOT_ALLOWED_001.code });
          expect(mockPrismaService.payments.findFirst).toHaveBeenCalledWith(settledQuery);
          expect(mockPrismaService.orders.update).not.toHaveBeenCalled();
        });
      });
    });

    it('orden con order_item_taxes (antes 409): borra el desglose, recrea desde el catálogo y cabecera = Σ', async () => {
      const contextSpy = jest
        .spyOn(RequestContextService, 'getContext')
        .mockReturnValue({
          store_id: 1,
          organization_id: 1,
          is_super_admin: false,
          is_owner: false,
          user_id: 99,
          request_id: 'req-test-002',
        });
      try {
        arrange();
        // La sesión abierta vigente habilita la edición aunque haya una
        // sesión cerrada anterior para la misma orden (ADR-07).
        mockPrismaService.table_sessions.findFirst.mockImplementation(async ({ where }) =>
          where.closed_at === null ? { id: 71, closed_at: null } : { id: 70, closed_at: new Date() },
        );
        // El cliente manda góndola 11.900 × 2, sin impuesto (payload tipo
        // reserva): el servidor despeja el incluido.
        await service.updateOrderItems(700, {
          items: [
            {
              product_id: 1,
              product_name: 'Test product',
              quantity: 2,
              unit_price: 11900,
              total_price: 23800,
            },
          ],
          tax_amount: 0,
          total_amount: 23800,
        } as any);

        expect(mockPrismaService.table_sessions.findFirst).toHaveBeenCalledWith(
          expect.objectContaining({ where: expect.objectContaining({ order_id: 700, closed_at: null }) }),
        );

        expect(mockPrismaService.order_item_taxes.deleteMany).toHaveBeenCalledWith(
          { where: { order_items: { order_id: 700, cancelled_at: null } } },
        );
        expect(
          mockPrismaService.order_item_taxes.deleteMany.mock
            .invocationCallOrder[0],
        ).toBeLessThan(
          mockPrismaService.order_items.deleteMany.mock.invocationCallOrder[0],
        );
        const line = mockPrismaService.order_items.create.mock.calls[0][0].data;
        expect(Number(line.unit_price)).toBe(10000);
        expect(Number(line.total_price)).toBe(20000);
        expect(Number(line.tax_amount_item)).toBe(1900);
        expect(line.order_item_taxes.create[0].tax_amount.toNumber()).toBe(3800);
        const header = mockPrismaService.orders.update.mock.calls[0][0].data;
        expect(header.subtotal_amount).toBe(20000);
        expect(header.tax_amount).toBe(3800);
        expect(header.grand_total).toBe(23800);
      } finally {
        contextSpy.mockRestore();
      }
    });

    it('QUI-1501: PUT items reemplaza solo las líneas activas y no lee las canceladas como previas', async () => {
      const contextSpy = jest.spyOn(RequestContextService, 'getContext').mockReturnValue({
        store_id: 1, organization_id: 1, user_id: 99,
      } as any);
      try {
        arrange();
        mockPrismaService.orders.findUnique.mockClear();
        mockPrismaService.order_items.deleteMany.mockClear();
        await service.updateOrderItems(700, {
          items: [{ product_id: 1, product_name: 'Test product', quantity: 2, unit_price: 11900, total_price: 23800 }],
        } as any);

        expect(mockPrismaService.order_items.deleteMany).toHaveBeenCalledWith({
          where: { order_id: 700, cancelled_at: null },
        });
        const reads = (mockPrismaService.orders.findUnique.mock.calls as any[][])
          .map(([arg]) => arg?.include?.order_items)
          .filter(Boolean);
        expect(reads).toHaveLength(2);
        for (const read of reads) expect(read.where).toEqual({ cancelled_at: null });
        // El total guardado sale solo de las líneas enviadas.
        expect(mockPrismaService.orders.update.mock.calls[0][0].data.grand_total).toBe(23800);
      } finally {
        contextSpy.mockRestore();
      }
    });

    it('ADR-10: la línea reenviada sin cambios conserva su snapshot', async () => {
      const contextSpy = jest
        .spyOn(RequestContextService, 'getContext')
        .mockReturnValue({
          store_id: 1,
          organization_id: 1,
          is_super_admin: false,
          is_owner: false,
          user_id: 99,
          request_id: 'req-test-003',
        });
      try {
        arrange();
        // Catálogo HOY exento: la línea igual conserva su 19 % histórico.
        mockPrismaService.products.findMany.mockResolvedValue([
          { id: 1, product_tax_assignments: [] },
        ] as any);
        await service.updateOrderItems(700, {
          items: [
            {
              product_id: 1,
              product_name: 'Test product',
              quantity: 3,
              unit_price: 10000,
              total_price: 30000,
              final_unit_price: 11900,
            },
          ],
        } as any);

        const line = mockPrismaService.order_items.create.mock.calls[0][0].data;
        expect(Number(line.tax_amount_item)).toBe(1900);
        expect(line.order_item_taxes.create[0]).toMatchObject({
          tax_rate_id: 11,
          is_inclusive: true,
        });
        expect(line.order_item_taxes.create[0].tax_amount.toNumber()).toBe(5700);
        const header = mockPrismaService.orders.update.mock.calls[0][0].data;
        expect(header.tax_amount).toBe(5700);
      } finally {
        contextSpy.mockRestore();
      }
    });

    /**
     * N1 (PR #1003): el POS reenvía la lista completa del borrador al agregar o
     * quitar un producto y `PUT /items` no trae adiciones. Recrear las líneas
     * sin ellas dejaba su precio cobrado sin pedido programado ni descuento
     * del insumo.
     */
    describe('N1: adiciones del borrador', () => {
      const optionRow = {
        id: 501,
        store_id: 1,
        order_item_id: 900,
        option_id: 77,
        group_name: 'Relleno',
        option_name: 'Arequipe',
        scope: 'per_unit',
        price_delta: '2000.00',
        component_type: 'ingredient',
        component_product_id: 40,
        component_variant_id: null,
        quantity: '0.0500',
        uom: 'kg',
        created_at: new Date('2026-10-29T10:00:00Z'),
      };
      const arrangeWithOptions = () => {
        arrange();
        mockPrismaService.orders.findUnique.mockResolvedValue({
          id: 700,
          order_items: [
            {
              product_id: 1,
              product_variant_id: null,
              quantity: 3,
              weight: null,
              price_unit_quantity: null,
              applied_price_tier_id: null,
              unit_price: '10000.00',
              total_price: '30000.00',
              tax_rate: '0.19',
              tax_amount_item: '1900.00',
              final_unit_price: '11900.00',
              order_item_taxes: [],
              order_item_options: [optionRow],
              products: { id: 1, track_inventory: false },
            },
          ],
        } as any);
      };
      const keptLine = {
        product_id: 1,
        product_name: 'Test product',
        quantity: 3,
        unit_price: 10000,
        total_price: 30000,
        final_unit_price: 11900,
      };

      it('agregar otro producto conserva las adiciones de la línea que sigue igual', async () => {
        arrangeWithOptions();
        await service.updateOrderItems(700, {
          items: [
            keptLine,
            { product_name: 'Bolsa', item_type: 'custom', quantity: 1, unit_price: 500, total_price: 500 },
          ],
        } as any);

        const [kept, added] = mockPrismaService.order_items.create.mock.calls.map(
          (call: any[]) => call[0].data,
        );
        expect(kept.order_item_options).toEqual({
          create: [
            {
              store_id: 1,
              option_id: 77,
              group_name: 'Relleno',
              option_name: 'Arequipe',
              scope: 'per_unit',
              price_delta: '2000.00',
              component_type: 'ingredient',
              component_product_id: 40,
              component_variant_id: null,
              quantity: '0.0500',
              uom: 'kg',
            },
          ],
        });
        expect(Number(kept.unit_price)).toBe(10000);
        expect(added.order_item_options).toBeUndefined();
      });

      it('quitar la línea con adiciones la borra junto con sus adiciones', async () => {
        arrangeWithOptions();
        await service.updateOrderItems(700, {
          items: [
            { product_name: 'Bolsa', item_type: 'custom', quantity: 1, unit_price: 500, total_price: 500 },
          ],
        } as any);

        const lines = mockPrismaService.order_items.create.mock.calls.map(
          (call: any[]) => call[0].data,
        );
        expect(lines).toHaveLength(1);
        expect(lines[0].order_item_options).toBeUndefined();
        expectOptionsDeletedBeforeLines(700);
      });

      it('cambiar la línea con adiciones se rechaza antes de borrar nada', async () => {
        arrangeWithOptions();
        await expect(
          service.updateOrderItems(700, {
            items: [{ ...keptLine, quantity: 4, total_price: 40000 }],
          } as any),
        ).rejects.toMatchObject({ errorCode: ErrorCodes.OPT_DRAFT_LINE_LOCKED.code });
        expect(mockPrismaService.order_items.deleteMany).not.toHaveBeenCalled();
        expect(mockPrismaService.order_items.create).not.toHaveBeenCalled();
        expect(mockPrismaService.orders.update).not.toHaveBeenCalled();
      });

      /**
       * N2 (PR #1003): `PUT /items` no resuelve adiciones (precio, insumo ni
       * pedido programado). Una línea nueva con `option_ids` se rechaza con
       * error claro en vez de guardarse a precio de catálogo sin sus adiciones.
       */
      it('N2: una línea nueva con adiciones se rechaza con 409 antes de escribir', async () => {
        arrangeWithOptions();
        await expect(
          service.updateOrderItems(700, {
            items: [keptLine, { ...keptLine, quantity: 1, total_price: 10000, option_ids: [77] }],
          } as any),
        ).rejects.toMatchObject({ errorCode: ErrorCodes.OPT_DRAFT_ADD_LOCKED.code });
        expect(ErrorCodes.OPT_DRAFT_ADD_LOCKED.httpStatus).toBe(409);
        expect(mockPrismaService.order_items.deleteMany).not.toHaveBeenCalled();
        expect(mockPrismaService.order_items.create).not.toHaveBeenCalled();
        expect(mockPrismaService.orders.update).not.toHaveBeenCalled();
      });

      it('N2: option_ids vacío sigue el flujo normal', async () => {
        arrangeWithOptions();
        await service.updateOrderItems(700, {
          items: [{ ...keptLine, option_ids: [] }],
        } as any);
        expect(mockPrismaService.order_items.create).toHaveBeenCalledTimes(1);
      });
    });
  });

  /**
   * H1 (Round 3, lote 3) · QUI-832 — seam de detección.
   *
   * Antes: `mockPrismaService.withoutScope.mockReturnValue(mockPrismaService)`
   * hacía que la ruta sin scope de tenant y la ruta con scope fueran
   * literalmente el mismo objeto — ninguna aserción podía distinguirlas, y
   * una fuga entre tiendas por esa vía pasaba en verde por construcción.
   *
   * Esta prueba es la demostración pedida: falla si alguien reintroduce ese
   * atajo (ver informe de la fase para la corrida que lo prueba revirtiendo
   * temporalmente la línea de arriba).
   */
  describe('withoutScope() seam — H1 (Round 3, lote 3)', () => {
    it('devuelve un cliente DISTINTO del cliente con scope de tenant', () => {
      const unscoped = mockPrismaService.withoutScope();

      expect(unscoped).not.toBe(mockPrismaService);
      expect(unscoped).toBe(mockUnscopedPrismaService);
    });
  });

  /**
   * F-044/F-046 (B.2) — la fila OIT respalda la LÍNEA, no la unidad.
   *
   * `tax_amount_item` viaja por unidad de precio (canon C-2), pero
   * `buildOrderItemTaxesCreate` persistía el escalar tal cual: una línea con
   * `quantity > 1` dejaba `Σ OIT = impuesto unitario` y todo lector por suma
   * la leía corta (factura corta + `TAX_SUBTOTAL_MISMATCH` post-consecutivo).
   * Estos tests fijan el escalado por unidades de precio en las dos ramas.
   */
  describe('buildOrderItemTaxesCreate — escalado F-044/F-046', () => {
    const call = (item: any, resolved: any) =>
      (service as any).buildOrderItemTaxesCreate(item, resolved);

    const singleRate = [
      {
        id: 7,
        name: 'IVA 19%',
        rate: 0.19,
        tax_type: 'iva',
        is_compound: false,
        is_inclusive: false,
      },
    ];

    it('rama resuelta: qty 3 × 1.900/u ⇒ OIT = 5.700', () => {
      const out = call(
        { quantity: 3, tax_amount_item: 1900, tax_rate: 0.19 },
        singleRate,
      );

      expect(out.create).toHaveLength(1);
      expect(Number(out.create[0].tax_amount)).toBe(5700);
      expect(out.create[0].tax_rate_id).toBe(7);
    });

    /**
     * QUI-INC — ESTE TEST CODIFICABA EL DEFECTO, por eso cambia de veredicto.
     *
     * Versión anterior: «fallback: qty 3 × 1.900/u ⇒ OIT = 5.700 con
     * tax_rate_id null» — fijaba que, sin ninguna fila fuente, se persistía
     * igual una fila con `tax_name:'IVA'`, `tax_type:'iva'` y la tarifa del
     * DTO. Esa fila viaja literal a `invoice_taxes` y al XML firmado
     * (`invoicing.service.ts:createFromOrder`), que es exactamente como se
     * emitió el «IVA del 8 %» de la tienda 105. El escalado ×unidades que el
     * test defendía (F-044/F-046) sigue cubierto por las otras ramas; lo que
     * ya no se defiende es la existencia de la fila fabricada.
     */
    it('sin fila fuente: NO se escribe fila (antes fabricaba tax_type=iva)', () => {
      expect(
        call({ quantity: 3, tax_amount_item: 1900, tax_rate: 0.19 }, null),
      ).toBeUndefined();
      // Arreglo vacío (categoría declarada SIN tasas) es el mismo veredicto:
      // tampoco hay `tax_rate_id`/`tax_name`/`tax_rate` que leer.
      expect(
        call({ quantity: 3, tax_amount_item: 1900, tax_rate: 0.19 }, []),
      ).toBeUndefined();
    });

    /**
     * QUI-INC — el `?? 'iva'` de la rama resuelta SÍ es legítimo: se aplica
     * sobre la fila fuente del catálogo, que es donde
     * `vendix-tax-typing` permite resolver el default «sin tipar ⇒ IVA».
     * Una categoría TIPADA no pasa por ahí.
     */
    it('rama resuelta: una categoría INC persiste tax_type=inc, no iva', () => {
      const out = call({ quantity: 1, tax_amount_item: 800, tax_rate: 0.08 }, [
        {
          id: 68,
          name: 'INC',
          rate: 0.08,
          tax_type: 'inc',
          is_compound: false,
          is_inclusive: false,
        },
      ]);

      expect(out.create).toHaveLength(1);
      expect(out.create[0].tax_type).toBe('inc');
      expect(out.create[0].tax_name).toBe('INC');
      expect(out.create[0].tax_rate_id).toBe(68);
    });

    it('rama resuelta: categoría SIN tipar cae al default canónico iva', () => {
      const out = call({ quantity: 1, tax_amount_item: 1900, tax_rate: 0.19 }, [
        {
          id: 10,
          name: 'IVA 19%',
          rate: 0.19,
          tax_type: null,
          is_compound: false,
          is_inclusive: false,
        },
      ]);

      expect(out.create[0].tax_type).toBe('iva');
    });

    /**
     * F-207 (cerrado) — el multiplicador de línea por peso es el PESO, no 1.
     *
     * `tax_amount_item` viaja por unidad de precio (canon C-2): para una
     * línea de 1,35 kg, `1900` es el impuesto de 1 kg, y el OIT debe
     * respaldar la línea completa: `1900 × 1,35 = 2565`. Con ×1 (defecto
     * previo) el OIT quedaba en `1900` — corto por el factor del peso frente
     * a lo que el carril de cobro (`payments.service.ts:getPosLineUnits`)
     * cobra de verdad, y corto frente a la cabecera de la propia orden
     * (`pos-cart.service.ts:calculateSummary` suma el impuesto YA
     * multiplicado por peso). Éste es el caso que fija el canon.
     */
    it('línea por peso: el multiplicador es el peso, igual que getPosLineUnits', () => {
      const out = call(
        { quantity: 1, weight: 1.35, tax_amount_item: 1900, tax_rate: 0.19 },
        singleRate,
      );

      // Réplica de `payments.service.ts:getPosLineUnits` — misma cascada
      // peso⇒escala⇒cantidad, mismo redondeo a 3 decimales (F-085) — para que
      // este spec falle si los dos carriles vuelven a divergir.
      const getPosLineUnits = (i: { weight?: number; quantity?: number }) => {
        const weight = Number(i.weight || 0);
        if (weight > 0) return Math.round(weight * 1000) / 1000;
        return Number(i.quantity || 0);
      };

      expect(Number(out.create[0].tax_amount)).toBe(
        1900 * getPosLineUnits({ weight: 1.35, quantity: 1 }),
      );
      expect(Number(out.create[0].tax_amount)).toBe(2565);
    });

    it('línea por peso: peso fraccionario no entero también escala (2,5 kg)', () => {
      const out = call(
        { quantity: 1, weight: 2.5, tax_amount_item: 1000, tax_rate: 0.19 },
        singleRate,
      );

      expect(Number(out.create[0].tax_amount)).toBe(2500);
    });

    it('escala QUI-648: quantity 4 con price_unit_quantity 2 ⇒ ×2', () => {
      const out = call(
        {
          quantity: 4,
          price_unit_quantity: 2,
          tax_amount_item: 1900,
          tax_rate: 0.19,
        },
        singleRate,
      );

      expect(Number(out.create[0].tax_amount)).toBe(3800);
    });

    it('qty 1 no cambia ningún número (régimen histórico intacto)', () => {
      const out = call(
        { quantity: 1, tax_amount_item: 1900, tax_rate: 0.19 },
        singleRate,
      );

      expect(Number(out.create[0].tax_amount)).toBe(1900);
    });

    it('impuesto 0 o ausente ⇒ sin filas', () => {
      expect(call({ quantity: 3, tax_amount_item: 0 }, singleRate)).toBeUndefined();
      expect(call({ quantity: 3 }, singleRate)).toBeUndefined();
    });
  });

  /**
   * QUI-INC — contrato de la CLASIFICACIÓN fiscal en `create`, extremo a
   * extremo (DTO → `orders.create`), no sólo en el helper.
   *
   * Regla canónica (`vendix-tax-typing` v1.1): el default de un campo fiscal
   * se resuelve en la FILA FUENTE, nunca en el punto de escritura. Como en
   * lectura «sin tipar significa IVA», un `?? 'iva'` junto al `prisma.create`
   * no puede distinguir «categoría genuinamente sin tipar» de «categoría INC
   * que nadie propagó»: convierte la segunda en la primera. Evidencia de
   * producción de lo que eso cuesta: `order_item_taxes.id=130` (tienda 105,
   * Pollo Árabe) con `tax_rate_id=68` / `tax_name='INC'` / `tax_rate=0.08` y
   * `tax_type='iva'` fabricado; la DIAN aceptó un «IVA del 8 %».
   */
  describe('create — clasificación fiscal por fila fuente (QUI-INC)', () => {
    const contextSpy = () =>
      jest.spyOn(RequestContextService, 'getContext').mockReturnValue({
        store_id: 1,
        organization_id: 7,
        is_super_admin: false,
        is_owner: false,
        user_id: 99,
        request_id: 'req-test-qui-inc',
      } as any);

    /** Producto real, SIN `product_tax_assignments`: el hueco que el fallback llenaba. */
    const arrangeProductWithoutAssignments = () => {
      mockPrismaService.products.findUnique.mockResolvedValue({
        id: 1,
        name: 'Pollo Árabe',
        product_type: 'prepared',
        product_variants: [],
        cost_price: 4000,
      } as any);
      mockPrismaService.products.findMany.mockResolvedValue([
        { id: 1, price_unit_quantity: 1, product_tax_assignments: [] },
      ] as any);
      mockPrismaService.orders.create.mockResolvedValue({
        id: 910,
        store_id: 1,
        order_number: 'ORD-QUI-INC-1',
        grand_total: 10800,
        currency: 'COP',
        order_items: [
          {
            product_id: 1,
            product_variant_id: null,
            quantity: 1,
            stock_units_consumed: null,
            products: { track_inventory: false },
          },
        ],
      } as any);
    };

    const dtoWithLine = (extra: Record<string, unknown>) =>
      ({
        order_number: 'ORD-QUI-INC-1',
        subtotal: 10000,
        tax_amount: 800,
        total_amount: 10800,
        skip_schedule_validation: true,
        items: [
          {
            product_id: 1,
            product_name: 'Pollo Árabe',
            quantity: 1,
            unit_price: 10000,
            total_price: 10000,
            tax_amount_item: 800,
            tax_rate: 0.08,
            ...extra,
          },
        ],
      }) as any;

    const writtenLine = () => {
      expect(mockPrismaService.orders.create).toHaveBeenCalledTimes(1);
      const items = (mockPrismaService.orders.create.mock.calls[0][0] as any)
        .data.order_items.create;
      expect(items).toHaveLength(1);
      return items[0];
    };
    const writtenLineTaxes = () => writtenLine().order_item_taxes;

    /* (a) ------------------------------------------------------------- */
    it('con tax_category_id de una categoría INC, la fila persiste tax_type=inc y NO iva', async () => {
      const spy = contextSpy();
      try {
        arrangeProductWithoutAssignments();
        // La fila fuente: `tax_categories` es la ÚNICA dueña de `tax_type`.
        mockUnscopedPrismaService.tax_categories.findMany.mockResolvedValue([
          {
            id: 44,
            tax_type: 'inc',
            is_inclusive: false,
            tax_rates: [
              {
                id: 68,
                name: 'INC 8%',
                rate: 0.08,
                is_compound: false,
                is_inclusive: false,
                priority: 1,
              },
            ],
          },
        ] as any);

        await service.create(dtoWithLine({ tax_category_id: 44 }), { id: 99 });

        const taxes = writtenLineTaxes();
        expect(taxes).toBeDefined();
        expect(taxes.create).toHaveLength(1);
        // EL punto del ticket: el tributo declarado a la DIAN es INC, no IVA.
        expect(taxes.create[0].tax_type).toBe('inc');
        expect(taxes.create[0].tax_type).not.toBe('iva');
        // Y el resto del snapshot sale de la MISMA fila (no del DTO).
        expect(taxes.create[0].tax_rate_id).toBe(68);
        expect(taxes.create[0].tax_name).toBe('INC 8%');
        expect(Number(taxes.create[0].tax_rate)).toBeCloseTo(0.08, 5);
        expect(Number(taxes.create[0].tax_amount)).toBe(800);
      } finally {
        spy.mockRestore();
      }
    });

    it('el lookup de la categoría declara su alcance multi-tenant a mano (tienda OR organización)', async () => {
      const spy = contextSpy();
      try {
        arrangeProductWithoutAssignments();
        mockUnscopedPrismaService.stores.findUnique.mockResolvedValue({
          organization_id: 7,
        } as any);
        mockUnscopedPrismaService.tax_categories.findMany.mockResolvedValue([
          { id: 44, tax_type: 'inc', is_inclusive: false, tax_rates: [] },
        ] as any);

        await service.create(dtoWithLine({ tax_category_id: 44 }), { id: 99 });

        // Va por el cliente SIN scope (si fuera por el scoped, `store_id` se
        // forzaría y las categorías de organización quedarían invisibles)…
        expect(mockPrismaService.withoutScope).toHaveBeenCalled();
        // …pero con el predicado de tenant escrito explícitamente.
        const where =
          mockUnscopedPrismaService.tax_categories.findMany.mock.calls[0][0]
            .where;
        expect(where.id).toEqual({ in: [44] });
        expect(where.OR).toEqual([
          { store_id: 1 },
          { organization_id: 7, store_id: null },
        ]);
      } finally {
        spy.mockRestore();
      }
    });

    /* (b) ------------------------------------------------------------- */
    it('sin tax_category_id y sin configuración, NO se escribe fila de impuesto', async () => {
      const spy = contextSpy();
      try {
        arrangeProductWithoutAssignments();

        await service.create(dtoWithLine({}), { id: 99 });

        // La línea SÍ se escribe (el test no puede pasar por "no se creó
        // ninguna orden"). P1-2 / ADR-10: un producto SIN asignación fiscal
        // no lleva impuesto — el servidor decide, y el 800 que declaró el
        // cliente no se persiste (antes quedaba como escalar huérfano: un
        // impuesto sin fila de desglose que lo clasificara).
        const line = writtenLine();
        expect(line.product_name).toBe('Pollo Árabe');
        expect(Number(line.tax_amount_item)).toBe(0);
        expect(
          (mockPrismaService.orders.create.mock.calls[0][0] as any).data
            .tax_amount,
        ).toBe(0);
        // Antes acá se escribía `{create:[{tax_name:'IVA',tax_type:'iva',…}]}`.
        expect(line.order_item_taxes).toBeUndefined();
        // Sin categoría declarada ni siquiera se consulta el catálogo.
        expect(
          mockUnscopedPrismaService.tax_categories.findMany,
        ).not.toHaveBeenCalled();
      } finally {
        spy.mockRestore();
      }
    });

    /* (c2) C3/H13 ---------------------------------------------------- */
    it.each([
      ['ica', ErrorCodes.TAX_ICA_NOT_SALES_TAX_001.code],
      ['withholding', ErrorCodes.TAX_WITHHOLDING_NOT_SALES_TAX_001.code],
    ])('a new line declaring a %s category is rejected', async (taxType, code) => {
      const spy = contextSpy();
      try {
        arrangeProductWithoutAssignments();
        mockUnscopedPrismaService.tax_categories.findMany.mockResolvedValue([
          { id: 999, tax_type: taxType, is_inclusive: false, tax_rates: [] },
        ] as any);

        await expect(
          service.create(dtoWithLine({ tax_category_id: 999 }), { id: 99 }),
        ).rejects.toMatchObject({ errorCode: code });
        expect(mockPrismaService.orders.create).not.toHaveBeenCalled();
      } finally {
        spy.mockRestore();
      }
    });

    /* (c) ------------------------------------------------------------- */
    it('categoría no resoluble en el alcance rechaza con ORD_ITEM_TAX_CATEGORY_UNRESOLVABLE_001', async () => {
      const spy = contextSpy();
      try {
        arrangeProductWithoutAssignments();
        // El id viaja en el DTO pero no existe para esta tienda/organización.
        mockUnscopedPrismaService.tax_categories.findMany.mockResolvedValue(
          [] as any,
        );

        // Se afirma el `errorCode` exacto: un `toBeInstanceOf` solo pasaría
        // con cualquier guarda anterior y no fijaría ESTA compuerta.
        await expect(
          service.create(dtoWithLine({ tax_category_id: 999 }), { id: 99 }),
        ).rejects.toMatchObject({
          errorCode: ErrorCodes.ORD_ITEM_TAX_CATEGORY_UNRESOLVABLE_001.code,
        });
        await expect(
          service.create(dtoWithLine({ tax_category_id: 999 }), { id: 99 }),
        ).rejects.toBeInstanceOf(VendixHttpException);

        // Falla RUIDOSA y ANTES de escribir: ninguna orden se creó.
        expect(mockPrismaService.orders.create).not.toHaveBeenCalled();
      } finally {
        spy.mockRestore();
      }
    });

    /* Precedencia ------------------------------------------------------ */
    it('las asignaciones del producto mandan sobre la categoría declarada (cero regresión)', async () => {
      const spy = contextSpy();
      try {
        arrangeProductWithoutAssignments();
        // El producto SÍ tiene asignación: IVA 19% del catálogo.
        mockPrismaService.products.findMany.mockResolvedValue([
          {
            id: 1,
            price_unit_quantity: 1,
            product_tax_assignments: [
              {
                is_inclusive: false,
                tax_categories: {
                  tax_type: 'iva',
                  tax_rates: [
                    {
                      id: 10,
                      name: 'IVA 19%',
                      rate: 0.19,
                      is_compound: false,
                      is_inclusive: false,
                      priority: 1,
                    },
                  ],
                },
              },
            ],
          },
        ] as any);
        mockUnscopedPrismaService.tax_categories.findMany.mockResolvedValue([
          { id: 44, tax_type: 'inc', is_inclusive: false, tax_rates: [] },
        ] as any);

        await service.create(dtoWithLine({ tax_category_id: 44 }), { id: 99 });

        const taxes = writtenLineTaxes();
        expect(taxes.create).toHaveLength(1);
        expect(taxes.create[0].tax_rate_id).toBe(10);
        expect(taxes.create[0].tax_type).toBe('iva');
      } finally {
        spy.mockRestore();
      }
    });
  });
  /**
   * P1-2 / P1-3 (auditoría impuestos por producto) — `orders.create` aplica
   * el impuesto del CATÁLOGO en el servidor. Si el cliente difiere ≥1 ¢ gana
   * el servidor con un warn (no 400): reservas y el borrador de mostrador
   * legacy mandan el precio de góndola sin impuesto (ver docblock en
   * `create`). Cabecera = Σ líneas.
   */
  describe('create — impuesto de línea decidido por el servidor (P1-2 / P1-3)', () => {
    const contextSpy = () =>
      jest.spyOn(RequestContextService, 'getContext').mockReturnValue({
        store_id: 1,
        organization_id: 1,
        is_super_admin: false,
        is_owner: false,
        user_id: 99,
        request_id: 'req-test-p12',
      } as any);

    const arrange = (productRow: Record<string, unknown>) => {
      mockPrismaService.products.findUnique.mockResolvedValue({
        id: 1,
        name: 'Producto',
        product_type: 'simple',
        product_variants: [],
        cost_price: 5000,
      } as any);
      mockPrismaService.products.findMany.mockResolvedValue([
        productRow,
      ] as any);
      mockPrismaService.orders.create.mockResolvedValue({
        id: 950,
        store_id: 1,
        order_number: 'ORD-P12-1',
        grand_total: 0,
        currency: 'COP',
        order_items: [
          {
            product_id: 1,
            product_variant_id: null,
            quantity: 1,
            stock_units_consumed: null,
            products: { track_inventory: false },
          },
        ],
      } as any);
    };

    /** Payload estilo `reservations.service.ts`: góndola sin impuesto. */
    const reservationStyleDto = (
      price: number,
      extra: Record<string, unknown> = {},
    ) =>
      ({
        order_number: 'ORD-P12-1',
        subtotal: price,
        total_amount: price,
        skip_schedule_validation: true,
        items: [
          {
            product_id: 1,
            product_name: 'Producto',
            quantity: 1,
            unit_price: price,
            total_price: price,
            ...extra,
          },
        ],
      }) as any;

    const written = () => {
      const data = (mockPrismaService.orders.create.mock.calls[0][0] as any)
        .data;
      return { header: data, line: data.order_items.create[0] };
    };

    it('P1-3 reservas / cliente manda impuesto 0: IVA 19 % incluido a 11.900 ⇒ base 10.000 + 1.900 (el servidor corrige)', async () => {
      const spy = contextSpy();
      const warn = jest
        .spyOn((service as any).logger, 'warn')
        .mockImplementation(() => undefined);
      try {
        arrange(
          productTaxRow(
            1,
            { id: 11, name: 'IVA 19%', rate: 0.19, is_inclusive: true },
            'iva',
            { base_price: 11900, is_on_sale: false, sale_price: null },
          ),
        );
        await service.create(
          reservationStyleDto(11900, { tax_amount_item: 0, tax_rate: 0 }),
          { id: 99 },
        );
        const { header, line } = written();
        expect(line.unit_price).toBe(10000);
        expect(line.total_price).toBe(10000);
        expect(line.tax_amount_item).toBe(1900);
        expect(line.final_unit_price).toBe(11900);
        expect(line.order_item_taxes.create).toHaveLength(1);
        expect(line.order_item_taxes.create[0]).toMatchObject({
          tax_rate_id: 11,
          tax_type: 'iva',
          is_inclusive: true,
        });
        expect(line.order_item_taxes.create[0].tax_amount.toNumber()).toBe(
          1900,
        );
        expect(header.subtotal_amount).toBe(10000);
        expect(header.tax_amount).toBe(1900);
        expect(header.grand_total).toBe(11900);
        // Gana el servidor, con rastro.
        expect(warn).toHaveBeenCalledWith(
          expect.stringContaining('gana el servidor'),
        );
      } finally {
        warn.mockRestore();
        spy.mockRestore();
      }
    });

    /**
     * H-2 (L28): a `station_rate` rental with a booking arrives at its frozen quote, which already is the
     * gross of the STATION's rental tax (POS rule). The line is taxed with the station's rows inside that
     * gross, never with the product's own assignments, so the order total is exactly the quote.
     */
    describe('alquiler por tarifa de estación (H-2)', () => {
      let restore: (() => void) | null = null;
      afterEach(() => {
        restore?.();
        restore = null;
      });

      const arrangeRental = (pricingMode: string, stationRows: unknown[]) => {
        arrange(
          productTaxRow(
            1,
            { id: 10, name: 'IVA 19% producto', rate: 0.19, is_inclusive: false },
            'iva',
            { requires_station: true, rental_pricing_mode: pricingMode, base_price: 10000 },
          ),
        );
        const prisma = mockPrismaService as any;
        const previous = {
          allocations: prisma.service_allocations,
          stations: prisma.service_stations,
          updateMany: prisma.bookings.updateMany,
          tax: (service as any).shippingTaxService,
        };
        prisma.bookings.findMany.mockResolvedValue([{ id: 77, product_id: 1, product_variant_id: null }]);
        prisma.bookings.updateMany = jest.fn().mockResolvedValue({ count: 1 });
        prisma.service_allocations = {
          findMany: jest.fn().mockResolvedValue([{ booking_id: 77, station_id: 5 }]),
          findFirst: jest.fn().mockResolvedValue({ id: 900 }),
        };
        prisma.service_stations = {
          findMany: jest
            .fn()
            .mockResolvedValue([{ id: 5, rental_tax_category_id: 8, rental_tax_is_inclusive: false }]),
        };
        const taxRowsForCategory = jest.fn().mockResolvedValue(stationRows);
        (service as any).shippingTaxService = { taxRowsForCategory };
        restore = () => {
          prisma.service_allocations = previous.allocations;
          prisma.service_stations = previous.stations;
          prisma.bookings.updateMany = previous.updateMany;
          prisma.bookings.findMany.mockResolvedValue([]);
          (service as any).shippingTaxService = previous.tax;
        };
        return taxRowsForCategory;
      };

      it('cotización 59.500 con IVA de la estación agregado: la línea es 50.000 + 9.500 con la fila de la estación, no la del producto', async () => {
        const spy = contextSpy();
        try {
          const taxRowsForCategory = arrangeRental('station_rate', [
            { tax_rate_id: 31, name: 'IVA 19% estación', rate: 0.19, tax_type: 'iva', is_inclusive: false },
          ]);
          await service.create(reservationStyleDto(59500, { booking_id: 77 }), { id: 99 });
          const { header, line } = written();
          expect(taxRowsForCategory).toHaveBeenCalledWith(null, {
            tax_category_id: 8,
            tax_is_inclusive: false,
            store_id: 1,
          });
          expect(line.unit_price).toBe(50000);
          expect(line.tax_amount_item).toBe(9500);
          expect(line.final_unit_price).toBe(59500);
          expect(line.order_item_taxes.create).toHaveLength(1);
          // The stored row keeps the station's flag (added on top): it was resolved inclusive only to split the gross quote.
          expect(line.order_item_taxes.create[0]).toMatchObject({ tax_rate_id: 31, tax_type: 'iva', is_inclusive: false });
          expect(line.order_item_taxes.create[0].tax_amount.toNumber()).toBe(9500);
          expect(header.tax_amount).toBe(9500);
          expect(header.grand_total).toBe(59500);
        } finally {
          spy.mockRestore();
        }
      });

      it('estación sin impuesto de alquiler: el alquiler no toma el IVA del producto y totaliza la cotización', async () => {
        const spy = contextSpy();
        try {
          arrangeRental('station_rate', []);
          await service.create(reservationStyleDto(50000, { booking_id: 77 }), { id: 99 });
          const { header, line } = written();
          expect(line.unit_price).toBe(50000);
          expect(line.tax_amount_item).toBe(0);
          expect(line.final_unit_price).toBe(50000);
          expect(line.order_item_taxes).toBeUndefined();
          expect(header.tax_amount).toBe(0);
          expect(header.grand_total).toBe(50000);
        } finally {
          spy.mockRestore();
        }
      });

      it('QUI-1413: la estación pasó a «No se cobra» con la reserva sin pagar: la orden lleva el IVA con que se cotizó', async () => {
        const spy = contextSpy();
        try {
          const taxRowsForCategory = arrangeRental('fixed_price', [
            { tax_rate_id: 31, name: 'IVA 19% estación', rate: 0.19, tax_type: 'iva', is_inclusive: false },
          ]);
          const prisma = mockPrismaService as any;
          prisma.service_stations.findMany.mockResolvedValue([{ id: 5, rental_tax_category_id: null, rental_tax_is_inclusive: true }]);
          prisma.service_allocations.findMany.mockResolvedValue([{
            booking_id: 77,
            station_id: 5,
            station_terms: { product_id: 1, rental_pricing_mode: 'station_rate', rules: { rental_tax_category_id: 8, rental_tax_is_inclusive: false } },
          }]);
          await service.create(reservationStyleDto(59500, { booking_id: 77 }), { id: 99 });
          const { header, line } = written();
          expect(taxRowsForCategory).toHaveBeenCalledWith(null, { tax_category_id: 8, tax_is_inclusive: false, store_id: 1 });
          expect(line.tax_amount_item).toBe(9500);
          expect(header.grand_total).toBe(59500);
        } finally {
          spy.mockRestore();
        }
      });

      it('producto con estación a precio fijo (fixed_price) sigue gravado con su propio IVA', async () => {
        const spy = contextSpy();
        try {
          const taxRowsForCategory = arrangeRental('fixed_price', []);
          await service.create(reservationStyleDto(10000, { booking_id: 77 }), { id: 99 });
          const { header, line } = written();
          expect(taxRowsForCategory).not.toHaveBeenCalled();
          expect(line.unit_price).toBe(10000);
          expect(line.tax_amount_item).toBe(1900);
          expect(line.order_item_taxes.create[0]).toMatchObject({ tax_rate_id: 10 });
          expect(header.grand_total).toBe(11900);
        } finally {
          spy.mockRestore();
        }
      });
    });

    it('IVA 19 % AGREGADO: base 10.000 ⇒ línea 10.000 + 1.900, total 11.900', async () => {
      const spy = contextSpy();
      try {
        arrange(
          productTaxRow(1, {
            id: 10,
            name: 'IVA 19%',
            rate: 0.19,
            is_inclusive: false,
          }),
        );
        await service.create(reservationStyleDto(10000), { id: 99 });
        const { header, line } = written();
        expect(line.unit_price).toBe(10000);
        expect(line.tax_amount_item).toBe(1900);
        expect(line.final_unit_price).toBe(11900);
        expect(line.order_item_taxes.create[0].is_inclusive).toBe(false);
        expect(header.tax_amount).toBe(1900);
        expect(header.grand_total).toBe(11900);
      } finally {
        spy.mockRestore();
      }
    });

    it('INC 8 % incluido a 18.500 ⇒ 17.129,63 + 1.370,37 con tax_type inc', async () => {
      const spy = contextSpy();
      try {
        arrange(
          productTaxRow(
            1,
            { id: 30, name: 'INC 8%', rate: 0.08, is_inclusive: true },
            'inc',
            { base_price: 18500, is_on_sale: false, sale_price: null },
          ),
        );
        await service.create(reservationStyleDto(18500), { id: 99 });
        const { header, line } = written();
        expect(line.unit_price).toBe(17129.63);
        expect(line.tax_amount_item).toBe(1370.37);
        expect(line.final_unit_price).toBe(18500);
        expect(line.order_item_taxes.create[0].tax_type).toBe('inc');
        expect(line.order_item_taxes.create[0].tax_amount.toNumber()).toBe(
          1370.37,
        );
        expect(header.subtotal_amount).toBe(17129.63);
        expect(header.tax_amount).toBe(1370.37);
        expect(header.grand_total).toBe(18500);
      } finally {
        spy.mockRestore();
      }
    });

    it('producto exento: sin impuesto ni filas aunque el cliente mande 1.900', async () => {
      const spy = contextSpy();
      try {
        arrange({ id: 1, product_tax_assignments: [] });
        await service.create(
          reservationStyleDto(10000, { tax_amount_item: 1900, tax_rate: 0.19 }),
          { id: 99 },
        );
        const { header, line } = written();
        expect(line.unit_price).toBe(10000);
        expect(line.tax_amount_item).toBe(0);
        expect(line.order_item_taxes).toBeUndefined();
        expect(header.tax_amount).toBe(0);
        expect(header.grand_total).toBe(10000);
      } finally {
        spy.mockRestore();
      }
    });

    it('variante: el bruto de catálogo sale del precio de la VARIANTE, no del producto', async () => {
      const spy = contextSpy();
      try {
        arrange(
          productTaxRow(
            1,
            { id: 11, name: 'IVA 19%', rate: 0.19, is_inclusive: true },
            'iva',
            { base_price: 5950, is_on_sale: false, sale_price: null },
          ),
        );
        mockPrismaService.products.findUnique.mockResolvedValue({
          id: 1,
          name: 'Producto',
          product_type: 'simple',
          product_variants: [{ id: 5 }],
          cost_price: 5000,
        } as any);
        mockPrismaService.product_variants.findUnique.mockResolvedValue({
          id: 5,
          product_id: 1,
          product_images: null,
        } as any);
        mockPrismaService.product_variants.findMany.mockResolvedValue([
          {
            id: 5,
            product_id: 1,
            price_override: 11900,
            is_on_sale: false,
            sale_price: null,
          },
        ] as any);
        await service.create(
          reservationStyleDto(11900, { product_variant_id: 5 }),
          { id: 99 },
        );
        const { header, line } = written();
        expect(line.product_variant_id).toBe(5);
        expect(line.unit_price).toBe(10000);
        expect(line.tax_amount_item).toBe(1900);
        expect(header.tax_amount).toBe(1900);
      } finally {
        spy.mockRestore();
      }
    });

    it('línea custom sin producto ni categoría: conserva el escalar del cliente (no se rompe)', async () => {
      const spy = contextSpy();
      try {
        arrange({ id: 1, product_tax_assignments: [] });
        await service.create(
          {
            order_number: 'ORD-P12-1',
            subtotal: 5000,
            total_amount: 5950,
            skip_schedule_validation: true,
            items: [
              {
                product_name: 'Servicio manual',
                quantity: 1,
                unit_price: 5000,
                total_price: 5000,
                tax_amount_item: 950,
                tax_rate: 0.19,
              },
            ],
          } as any,
          { id: 99 },
        );
        const { header, line } = written();
        expect(line.product_id).toBeNull();
        expect(line.unit_price).toBe(5000);
        expect(line.tax_amount_item).toBe(950);
        expect(line.order_item_taxes).toBeUndefined();
        expect(header.tax_amount).toBe(950);
        expect(header.grand_total).toBe(5950);
      } finally {
        spy.mockRestore();
      }
    });
  });
});
