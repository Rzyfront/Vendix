import { Logger } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { BadRequestException } from '@nestjs/common';
import { PaymentsService } from './payments.service';
import { kitchenPendingItemsWhere } from '../scheduled-orders/scheduled-orders.service';
import { PaymentGatewayService, PaymentValidatorService } from './services';
import { WebhookHandlerService } from './services/webhook-handler.service';
import { PaymentError, PaymentErrorCodes } from './utils';
import { StorePrismaService } from '../../../prisma/services/store-prisma.service';
import {
  Prisma,
  payment_processing_mode_enum,
  payments_state_enum,
} from '@prisma/client';
import { StockLevelManager } from '../inventory/shared/services/stock-level-manager.service';
import { TaxesService } from '../taxes/taxes.service';
import { TaxFiscalType } from '../taxes/dto';
// F-166: `TaxesService.resolveLineTotals` es una fachada delgada que delega
// EXACTO (sin normalizar entradas ni leer estado, ver taxes.service.ts:189-194)
// en esta función pura. El mock del provider delega a la misma función real
// en vez de una constante fija, para que el espía cuente llamadas sin
// congelar la aritmética que B.1/B.3 tienen que instrumentar.
import {
  resolveLineTotals as resolveLineTotalsPure,
  type TaxRateForResolution,
} from '../taxes/utils/tax-inclusive-math.util';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { SettingsService } from '../settings/settings.service';
import { PromotionEngineService } from '../promotions/promotion-engine/promotion-engine.service';
import { CouponsService } from '../coupons/coupons.service';
import { SessionsService } from '../cash-registers/sessions/sessions.service';
import { MovementsService } from '../cash-registers/movements/movements.service';
import { PaymentEncryptionService } from './services/payment-encryption.service';
import { InvoiceDataRequestsService } from '../invoicing/invoice-data-requests/invoice-data-requests.service';
import { WompiClientFactory } from './processors/wompi/wompi.factory';
import { WompiProcessor } from './processors/wompi/wompi.processor';
import { FiscalInvoiceThresholdService } from '@common/services/fiscal-invoice-threshold.service';
import { OrderStockCommitService } from '../inventory/shared/services/order-stock-commit.service';
import { SellableStockAllocator } from '../inventory/shared/services/sellable-stock-allocator.service';
import { StockValidatorService } from '../inventory/shared/services/stock-validator.service';
import { PriceResolverService } from '../products/services/price-resolver.service';
import { WithholdingFlowService } from '../withholding-tax/withholding-flow.service';
import { KitchenFireService } from '../kitchen-fire/kitchen-fire.service';
import { TableSessionsService } from '../tables/table-sessions.service';
import { SerialNumberEnforcementService } from '../inventory/serial-numbers/serial-number-enforcement.service';
import { InventorySerialNumbersService } from '../inventory/serial-numbers/inventory-serial-numbers.service';
import { RequestContextService } from '@common/context/request-context.service';
import { VendixHttpException, ErrorCodes } from 'src/common/errors';
import { AuditService } from '@common/audit/audit.service';
import { mockRequestContext } from 'src/testing/prisma-mock';
import { buildOrder } from 'src/testing/money-fixtures';
import * as tipUtil from '../../../common/utils/tip.util';
// Plan order-truth-and-invoice-tz (Step 6) — writer único de order_events.
import { OrderHistoryService } from '../orders/order-history/order-history.service';


/**
 * QUI-989 — un pedido programado no se manda a cocina ni gasta la receta al
 * cobrarlo; la venta no programada de un restaurante sigue disparando igual.
 */
describe('PaymentsService fire-to-kitchen vs pedidos programados (QUI-989)', () => {
  let service: PaymentsService;
  let prisma: StorePrismaService;
  let emitMock: jest.MockedFunction<EventEmitter2['emit']>;
  let contextSpy: jest.SpyInstance;
  // Handles tipados concretos del setup copiado de `payments.service.spec.ts`
  // (patrón F-157): se crean en `beforeEach` y se usan por closure.
  let paymentGateway: PaymentGatewayService;
  let promotionEngine: PromotionEngineService;
  let couponsService: CouponsService;
  let fiscalThreshold: FiscalInvoiceThresholdService;
  let kitchenFire: KitchenFireService;
  let settingsService: SettingsService;
  let sessionsService: SessionsService;
  let movementsService: MovementsService;
  let orderHistory: { record: jest.Mock };
  let calculateProductTaxesMock: jest.MockedFunction<
    TaxesService['calculateProductTaxes']
  >;
  let resolveLineTotalsMock: jest.MockedFunction<
    TaxesService['resolveLineTotals']
  >;
  let commitOrderDeliveryMock: jest.MockedFunction<
    OrderStockCommitService['commitOrderDelivery']
  >;
  let assertLinesAvailableMock: jest.MockedFunction<
    StockValidatorService['assertLinesAvailable']
  >;
  let resolveInventoryPolicyMock: jest.MockedFunction<
    StockValidatorService['resolveInventoryPolicy']
  >;
  let reserveStockMock: jest.MockedFunction<StockLevelManager['reserveStock']>;
  let allocateForLineMock: jest.MockedFunction<
    SellableStockAllocator['allocateForLine']
  >;

  const posUser: any = {
    id: 1,
    email: 'cajero@example.com',
    organization_id: 1,
    roles: ['super_admin'],
  };

  const creditOrder = {
    id: 10,
    order_number: 'ORD-10',
    store_id: 1,
    customer_id: null,
    grand_total: 100000,
    subtotal_amount: 100000,
    tip_amount: 0,
    order_items: [],
    stores: { id: 1, organization_id: 55, industries: [] },
  };

  // `tx` permisivo: cualquier `tx.<modelo>.<método>()` resuelve a un valor
  // vacío inerte (`findMany` -> [], el resto -> null). El caso sólo observa la
  // emisión, no lo que ocurre dentro de la transacción.
  const buildDto = (overrides: any = {}): any => ({
    store_id: 1,
    currency: 'COP',
    items: [],
    payments: [],
    customer_id: null,
    requires_payment: false,
    is_draft: false,
    ...overrides,
  });

  beforeEach(async () => {
    const mockPrismaService = {
      payments: {
        findFirst: jest.fn(),
        findMany: jest.fn(),
        count: jest.fn(),
      },
      store_users: {
        findMany: jest.fn(),
      },
      stores: {
        findUnique: jest.fn(),
      },
      // QUI-783 round 2 — fallback path of calculatePosCouponDiscount looks up
      // the coupon code by id when the POS only sends `coupon_id`.
      coupons: {
        findFirst: jest.fn(),
      },
      // `processPosPayment` corre todo el cobro dentro de una transacción; el
      // mock ejecuta el callback en línea para poder observar lo que ocurre
      // adentro sin una base de datos.
      $transaction: jest.fn(),
    };

    const mockPaymentGateway = {
      processPayment: jest.fn(),
      processPaymentWithNewOrder: jest.fn(),
      refundPayment: jest.fn(),
      getPaymentStatus: jest.fn(),
    };

    const mockPromotionEngine = {
      // Casilla única de código: por defecto ningún código es de promoción.
      resolveDiscountCode: jest.fn().mockResolvedValue({ kind: 'none' }),
      quoteWithPromotionCode: jest.fn(),
      quoteDiscounts: jest.fn(),
      applyPromotion: jest.fn(),
      validatePromotion: jest.fn(),
    };

    const mockCouponsService = {
      validate: jest.fn(),
      registerUse: jest.fn(),
    };

    // F-157 (ronda 2, corregido): el retipado anterior NO ataba. Dos borrados
    // encadenados: (a) `Partial<TaxesService>` declaraba la propiedad como el
    // MÉTODO, y los tests recuperaban el mock con
    // `(service as any).taxes_service.calculateProductTaxes as jest.Mock`,
    // que es `Mock<any, any>` — el `as jest.Mock` borra cualquier genérico
    // puesto en `jest.fn<...>()`; (b) el genérico `jest.fn<ReturnType<X>,
    // Parameters<X>>()` es tautológico: se recalcula contra la firma ACTUAL
    // de `X` en cada compilación, así que un ensanche de `X` (ADR-10:
    // `unclosed_residual_cents`, `invalid_inputs`, `resolved_from`) amplía
    // el tipo del mock EN EL MISMO MOVIMIENTO y nunca llega a chocar con
    // nada. Medido con sonda fuera del repo: `mockResolvedValue({
    // campo_inventado: 'basura' })`, `mockResolvedValue(undefined)` y
    // `mockResolvedValue(42)` compilaban los tres — ver
    // docs/critical-plans/CP-pos-exclusive-tax-double-charge/findings/F-157.md.
    //
    // Lo que sí ata: un HANDLE tipado concreto (`jest.MockedFunction<T>`)
    // creado una sola vez y usado DIRECTO por closure en los tests — nunca
    // recuperado desde `Partial<TaxesService>` ni con `as jest.Mock`. Ver los
    // `let calculateProductTaxesMock` / `let resolveLineTotalsMock` a nivel
    // de `describe`. Sonda que reproduce el ensanche de ADR-10 con un tipo
    // propio (+`unclosed_residual_cents`/`invalid_inputs`/`resolved_from`
    // requeridos) confirma que ESTE patrón sí rompe en compilación cuando el
    // fixture no los declara.
    calculateProductTaxesMock = jest.fn() as jest.MockedFunction<
      TaxesService['calculateProductTaxes']
    >;
    // F-166: `resolveLineTotals` delega al kernel puro real
    // (`tax-inclusive-math.util.ts`) en vez de una constante — el espía
    // cuenta llamadas SIN reemplazar la matemática que `invertDeclaredGross`
    // (F-016, antes `rescaleTaxInfo`) instrumenta. Antes, el único provider
    // de este método era un parche local `jest.fn().mockReturnValue({...fijo...})`
    // dentro del test de F-157 que ignoraba sus argumentos: congelaba la
    // aritmética y cualquier test que llegara a `invertDeclaredGross` sin ese
    // parche moría con
    // "resolveLineTotals is not a function" (F-166).
    //
    // F3 (ronda 3, CP-pos-exclusive-tax-double-charge): reenvía por
    // rest/spread (`...args`) y NO con parámetros nombrados. Una flecha de
    // aridad 2 es asignable a `jest.MockedFunction<TaxesService[
    // 'resolveLineTotals']>` aunque el método real gane un tercer parámetro
    // — TypeScript permite pasar una función con MENOS parámetros donde se
    // espera una con más — así que el mock compilaría igual, descartaría el
    // argumento nuevo en silencio, y `resolveLineTotalsPure` se invocaría con
    // `undefined` en su lugar (el mismo mecanismo de F-157, sin curar, en el
    // método hermano). Con `...args: Parameters<TaxesService[
    // 'resolveLineTotals']>` la aridad del mock SIGUE la del método real: si
    // `resolveLineTotalsPure` no acepta el argumento nuevo, la compilación
    // falla ahí — que es justo la señal que se quiere.
    resolveLineTotalsMock = jest.fn(
      (...args: Parameters<TaxesService['resolveLineTotals']>) =>
        resolveLineTotalsPure(...args),
    ) as jest.MockedFunction<TaxesService['resolveLineTotals']>;

    const mockTaxesService: Partial<TaxesService> = {
      calculateProductTaxes: calculateProductTaxesMock,
      resolveLineTotals: resolveLineTotalsMock,
    };

    commitOrderDeliveryMock = jest.fn().mockResolvedValue({
      totalCost: 0,
      committedItemCount: 0,
    }) as jest.MockedFunction<
      OrderStockCommitService['commitOrderDelivery']
    >;

    emitMock = jest.fn() as jest.MockedFunction<EventEmitter2['emit']>;

    // Default: no shortage (resolves) so the rest of this large suite is
    // unaffected. Tests exercising the no-overselling guard itself override
    // this per-case with `.mockRejectedValueOnce(...)`.
    assertLinesAvailableMock = jest
      .fn()
      .mockResolvedValue([]) as jest.MockedFunction<
      StockValidatorService['assertLinesAvailable']
    >;
    resolveInventoryPolicyMock = jest
      .fn()
      .mockResolvedValue({
        allowOversell: false,
        allowIngredientOveruse: true,
      }) as jest.MockedFunction<StockValidatorService['resolveInventoryPolicy']>;
    reserveStockMock = jest.fn().mockResolvedValue(undefined) as jest.MockedFunction<
      StockLevelManager['reserveStock']
    >;
    allocateForLineMock = jest.fn() as jest.MockedFunction<
      SellableStockAllocator['allocateForLine']
    >;

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        PaymentsService,
        { provide: PaymentGatewayService, useValue: mockPaymentGateway },
        { provide: StorePrismaService, useValue: mockPrismaService },
        { provide: PaymentValidatorService, useValue: {} },
        { provide: WebhookHandlerService, useValue: {} },
        {
          provide: StockLevelManager,
          useValue: { updateStock: jest.fn(), reserveStock: reserveStockMock },
        },
        {
          provide: TaxesService,
          useValue: mockTaxesService,
        },
        { provide: EventEmitter2, useValue: { emit: emitMock } },
        {
          provide: SettingsService,
          useValue: {
            // CP-POS-CREAR-EDITAR-COBRAR-001 — legacy fiscal-threshold tests
            // were authored under the anonymous-allowed assumption
            // (`require_customer_data=false`). Mirror that explicitly so the
            // new customer gate in `processPosPayment` does not fire and
            // re-target these tests' STOP_AFTER_GATE assertion.
            getSettings: jest
              .fn()
              .mockResolvedValue({ checkout: { require_customer_data: false } }),
            getStoreCurrency: jest.fn().mockResolvedValue('COP'),
          },
        },
        { provide: PromotionEngineService, useValue: mockPromotionEngine },
        { provide: CouponsService, useValue: mockCouponsService },
        {
          provide: SessionsService,
          useValue: {
            getActiveSession: jest.fn(),
            assertSessionForSales: jest.fn(),
          },
        },
        {
          provide: MovementsService,
          useValue: { recordSaleMovement: jest.fn() },
        },
        {
          provide: PaymentEncryptionService,
          useValue: { decryptConfig: jest.fn() },
        },
        {
          provide: InvoiceDataRequestsService,
          useValue: { createRequest: jest.fn() },
        },
        {
          provide: WompiClientFactory,
          useValue: { getClient: jest.fn() },
        },
        {
          provide: WompiProcessor,
          useValue: {},
        },
        {
          provide: FiscalInvoiceThresholdService,
          useValue: { assertInvoiceNotRequired: jest.fn(), evaluate: jest.fn() },
        },
        // The canonical stock-commit seam. Most cases in this suite assert
        // payment behavior, not inventory commitment, so the default is an
        // inert commit — but it resolves a REAL `CommitResult` because the
        // call site reads `.totalCost` off the awaited value, and returning
        // `undefined` turned "the commit ran" into a TypeError instead of an
        // observable call. The handle is typed and declared at describe level
        // (F-157 pattern) so the deferred-digital cases below can assert on it
        // by closure, never via `(service as any).orderStockCommit`.
        {
          provide: OrderStockCommitService,
          useValue: { commitOrderDelivery: commitOrderDeliveryMock },
        },
        // Collaborators the POS sale path injects but this suite does not
        // exercise (stock spreading, restaurant fire, serial pools). Stubbed so
        // the module compiles; a suite that asserts their behavior must widen
        // these instead of relying on the empty shape.
        {
          provide: SellableStockAllocator,
          useValue: { allocateForOrderItem: jest.fn(), allocateForLine: allocateForLineMock },
        },
        // No-overselling guard (docs/plans/no-overselling-stock-guard-plan.md,
        // step 4) — see `assertLinesAvailableMock` declared at describe level.
        {
          provide: StockValidatorService,
          useValue: {
            assertLinesAvailable: assertLinesAvailableMock,
            assertIngredientsAvailable: jest.fn().mockResolvedValue(undefined),
            resolveInventoryPolicy: resolveInventoryPolicyMock,
          },
        },
        {
          provide: PriceResolverService,
          useValue: { resolveEffectivePrice: jest.fn() },
        },
        {
          provide: WithholdingFlowService,
          // `resolveSuffered` y `persistWithholdingLines` son los dos métodos
          // que el carril de cobro POS invoca de verdad (payments.service.ts
          // §4/§5). Sin declararlos, cualquier caso que llegue al bloque de
          // eventos moría con "is not a function" — `resolveSuffered` bajo un
          // try/catch que lo disfrazaba de "sin retenciones", y
          // `persistWithholdingLines` sin red, reventando la transacción con un
          // TypeError que no distingue una regresión real de un mock corto.
          useValue: {
            applyToOrder: jest.fn(),
            resolveSuffered: jest.fn().mockResolvedValue({
              lines: [],
              uvt_value_used: 0,
              counterparty_type: null,
            }),
            // El cobro POS ahora agrupa por bien/servicio y llama a este
            // método (Step 1, plan pago-multimetodo-pendientes) en vez de
            // `resolveSuffered` directo. Mismo motivo que arriba: sin este
            // stub, cualquier caso que llegue al bloque de retenciones muere
            // con "is not a function" bajo el try/catch.
            resolveSufferedByOperation: jest.fn().mockResolvedValue({
              lines: [],
              uvt_value_used: 0,
              counterparty_type: null,
            }),
            persistWithholdingLines: jest.fn().mockResolvedValue(undefined),
          },
        },
        {
          provide: KitchenFireService,
          useValue: {
            prepareFireContext: jest.fn(),
            fireOrderItemsInTx: jest.fn(),
            emitKitchenFiredAfterCommit: jest.fn(),
            // QUI-1278: con la entrega por KDS en «No» no hay nada que enviar.
            sendDeliveryLinesInTx: jest.fn().mockResolvedValue({
              createdTicketIds: [],
              joinedTicketIds: [],
              orderItemIds: [],
            }),
            emitDeliveryTicketsAfterCommit: jest.fn().mockResolvedValue(undefined),
          },
        },
        {
          provide: TableSessionsService,
          useValue: {
            emitSessionClosed: jest.fn(),
            projectOrderPaymentToTableSession: jest.fn(),
          },
        },
        {
          provide: SerialNumberEnforcementService,
          useValue: { assertSerialsForSale: jest.fn() },
        },
        {
          provide: InventorySerialNumbersService,
          useValue: { consumeForOrder: jest.fn() },
        },
        // CP-POS-CREAR-EDITAR-COBRAR-001 — F.2 añadió `AuditService` al
        // constructor de `PaymentsService`; sin este provider el módulo de
        // test no compila y TODA la suite falla en el `beforeEach`.
        {
          provide: AuditService,
          useValue: {
            logCustom: jest.fn(),
            logCreate: jest.fn(),
            logUpdate: jest.fn(),
            logDelete: jest.fn(),
            log: jest.fn(),
          },
        },
        // Plan order-truth-and-invoice-tz (Step 6) — writer único de
        // order_events. Requerido (no @Optional en PaymentsService): sin
        // este provider el módulo de test no compila.
        {
          provide: OrderHistoryService,
          useValue: { record: jest.fn().mockResolvedValue(null) },
        },
      ],
    }).compile();

    service = module.get<PaymentsService>(PaymentsService);
    paymentGateway = module.get<PaymentGatewayService>(PaymentGatewayService);
    prisma = module.get<StorePrismaService>(StorePrismaService);
    promotionEngine = module.get<PromotionEngineService>(PromotionEngineService);
    couponsService = module.get<CouponsService>(CouponsService);
    fiscalThreshold = module.get<FiscalInvoiceThresholdService>(
      FiscalInvoiceThresholdService,
    );
    kitchenFire = module.get<KitchenFireService>(KitchenFireService);
    settingsService = module.get<SettingsService>(SettingsService);
    sessionsService = module.get<SessionsService>(SessionsService);
    movementsService = module.get<MovementsService>(MovementsService);
    orderHistory = module.get<any>(OrderHistoryService);
  });




  const restaurantOrder = {
    id: 10,
    order_number: 'ORD-10',
    store_id: 1,
    customer_id: null,
    grand_total: 100000,
    subtotal_amount: 100000,
    tip_amount: 0,
    order_items: [],
    stores: { id: 1, organization_id: 55, industries: ['restaurant'] },
  };

  /**
   * `tx` permisivo con una "base" minima: `order_items.findMany` respeta el
   * filtro que excluye ordenes con agendamiento, como lo haria la base real.
   */
  let lastCount: jest.Mock | undefined;
  const makeTx = (
    scheduled: boolean,
    preparedLines = true,
    batchOnly = false,
  ): any => {
    // Kitchen lines of a scheduled order that wait for the agenda's
    // "Enviar a cocina" (the query asks for orders WITH a schedule).
    // S28 — the count only answers for the exact filter the service must send;
    // any other shape reads as "no pending lines" and fails the dependent tests.
    const expectedCountWhere = {
      AND: [
        kitchenPendingItemsWhere(restaurantOrder.id, restaurantOrder.store_id),
        { orders: { fulfillment_schedule: { isNot: null } } },
      ],
    };
    const count = (lastCount = jest.fn(async ({ where }: any) => {
      if (JSON.stringify(where) !== JSON.stringify(expectedCountWhere)) return 0;
      // Batch-produced dishes are excluded by the filter, so they never count.
      if (batchOnly) return 0;
      return scheduled && preparedLines ? 1 : 0;
    }));
    const findMany = jest.fn(async ({ where }: any) => {
      const excludesScheduled = JSON.stringify(where ?? {}).includes(
        'fulfillment_schedule',
      );
      if (where?.products?.product_type !== 'prepared') return [];
      return scheduled && excludesScheduled ? [] : [{ id: 7, product_id: 3 }];
    });
    return new Proxy(
      {},
      {
        get: (_t, model: string) =>
          new Proxy(
            {},
            {
              get: (_m, method: string) => {
                if (model === 'stores' && method === 'findUnique') {
                  return jest.fn().mockResolvedValue({ industries: ['restaurant'] });
                }
                if (model === 'order_items' && method === 'findMany') {
                  return findMany;
                }
                if (model === 'order_items' && method === 'count') {
                  return count;
                }
                return jest
                  .fn()
                  .mockResolvedValue(method === 'findMany' ? [] : null);
              },
            },
          ),
      },
    );
  };

  const arrange = (
    scheduled: boolean,
    preparedLines = true,
    batchOnly = false,
    lines: Array<Record<string, unknown>> = [],
  ) => {
    contextSpy = jest
      .spyOn(RequestContextService, 'getContext')
      .mockReturnValue({ store_id: 1, organization_id: 55 } as any);
    (prisma as any).$transaction = jest.fn(async (cb: any) =>
      cb(makeTx(scheduled, preparedLines, batchOnly)),
    );
    jest.spyOn(service as any, 'createOrUpdateOrderFromPos').mockResolvedValue({
      order: { ...restaurantOrder, order_items: lines },
      hasSerialized: false,
      promotionsSnapshot: [],
      appliedPromotions: [],
      couponInfo: { coupon_id: null, coupon_code: null, discount_amount: 0 },
      kitchenFire: null,
      closedSessionId: null,
    });
    (kitchenFire as any).prepareFireContext = jest
      .fn()
      .mockResolvedValue({ firedItemIds: [7] });
    (kitchenFire as any).fireOrderItemsInTx = jest.fn().mockResolvedValue({
      ticketId: 1,
      ticketIds: [1],
      firedItemSnapshots: [],
      cogsTotal: 0,
      consumedLineCount: 0,
    });
  };

  const dto = (): any => ({
    store_id: 1,
    currency: 'COP',
    items: [],
    payments: [],
    customer_id: null,
    requires_payment: false,
    is_draft: false,
  });

  describe('pedido programado en el POS (pedidos-programados-ux S1, S2)', () => {
    const SLOT = { start: '2026-11-20T15:00:00.000Z', end: '2026-11-20T17:00:00.000Z' };

    it('S1: sin cliente se rechaza con SCHED_CUSTOMER_REQUIRED antes de crear la venta', async () => {
      arrange(true);
      const createForOrder = jest.fn();
      (service as any).scheduledOrdersService = { createForOrder };
      await expect(
        service.processPosPayment({ ...dto(), schedule: SLOT }, posUser),
      ).rejects.toMatchObject({ errorCode: 'SCHED_CUSTOMER_REQUIRED' });
      expect((prisma as any).$transaction).not.toHaveBeenCalled();
      expect(createForOrder).not.toHaveBeenCalled();
    });

    it('S2: con cliente agenda con el delivery_type de la orden (método de envío)', async () => {
      arrange(true);
      const createForOrder = jest.fn().mockResolvedValue({});
      (service as any).scheduledOrdersService = { createForOrder };
      jest.spyOn(service as any, 'createOrUpdateOrderFromPos').mockResolvedValue({
        order: { ...restaurantOrder, customer_id: 77, delivery_type: 'pickup', order_items: [] },
        hasSerialized: false,
        promotionsSnapshot: [],
        appliedPromotions: [],
        couponInfo: { coupon_id: null, coupon_code: null, discount_amount: 0 },
        kitchenFire: null,
        closedSessionId: null,
      });
      await service.processPosPayment({ ...dto(), customer_id: 77, schedule: SLOT }, posUser);
      expect(createForOrder).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ order_id: 10, schedule: SLOT, delivery_type: 'pickup' }),
      );
    });
  });

  // Hotfix SCHED_DISABLED (prod, tienda 106): una reserva de servicio no es un
  // pedido programado. Con la tienda sin pedidos programados, el servicio real
  // (`createForOrder` → `getEnabledConfig`) rechaza con SCHED_DISABLED.
  describe('reserva de servicio vs pedidos programados (hotfix SCHED_DISABLED)', () => {
    const SLOT = { start: '2026-12-09T15:00:00.000Z', end: '2026-12-09T16:00:00.000Z' };
    const schedDisabled = () =>
      jest.fn().mockRejectedValue(new VendixHttpException(ErrorCodes.SCHED_DISABLED));
    const withProducts = (rows: Array<{ id: number; product_type: string }>) => {
      (prisma as any).products = {
        findMany: jest.fn(async (args: any) =>
          // `assertSaleNatureLines` asks for never-sellable rows: none here.
          args?.select?.product_type ? rows.filter((r) => args.where.id.in.includes(r.id)) : [],
        ),
      };
    };
    const arrangeOrder = (deliveryType: string) => {
      jest.spyOn(service as any, 'createOrUpdateOrderFromPos').mockResolvedValue({
        order: { ...restaurantOrder, customer_id: 77, delivery_type: deliveryType, order_items: [] },
        hasSerialized: false,
        promotionsSnapshot: [],
        appliedPromotions: [],
        couponInfo: { coupon_id: null, coupon_code: null, discount_amount: 0 },
        kitchenFire: null,
        closedSessionId: null,
      });
    };
    const bookingLine = {
      product_id: 11657,
      quantity: 1,
      unit_price: 0,
      total_price: 0,
      booking: {
        station_id: 3,
        provider_id: 7,
        date: '2026-12-09',
        start_time: '10:00',
        end_time: '11:00',
        service_location_type: 'shop',
      },
    };
    const productLine = { product_id: 20, quantity: 1, unit_price: 1000, total_price: 1000 };

    it('venta de una reserva con `schedule` y ajuste apagado: se crea sin SCHED_DISABLED ni pedido programado', async () => {
      arrange(false);
      arrangeOrder('direct_delivery');
      withProducts([{ id: 11657, product_type: 'service' }]);
      const createForOrder = schedDisabled();
      (service as any).scheduledOrdersService = { createForOrder };
      const warn = jest.spyOn((service as any).logger, 'warn').mockImplementation(() => undefined);
      const sale: any = { ...dto(), customer_id: 77, items: [bookingLine], schedule: SLOT };

      await expect(service.processPosPayment(sale, posUser)).resolves.toBeDefined();

      expect(createForOrder).not.toHaveBeenCalled();
      expect(sale.schedule).toBeUndefined();
      // The reservation keeps its own delivery: not forced to `pickup`.
      expect(sale.delivery_type).toBeUndefined();
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('service reservation'));
    });

    it('servicio SIN reserva con `schedule`: no es una reserva, sigue pasando por pedidos programados', async () => {
      arrange(true);
      arrangeOrder('pickup');
      withProducts([{ id: 11657, product_type: 'service' }]);
      const createForOrder = jest.fn().mockResolvedValue({});
      (service as any).scheduledOrdersService = { createForOrder };
      const { booking: _booking, ...plainServiceLine } = bookingLine;

      await service.processPosPayment(
        { ...dto(), customer_id: 77, items: [plainServiceLine], schedule: SLOT },
        posUser,
      );
      expect(createForOrder).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ order_id: 10, schedule: SLOT }),
      );
    });

    it('venta con una reserva guardada (`booking_ids`) solo de servicios: tampoco pasa por pedidos programados', async () => {
      arrange(false);
      arrangeOrder('direct_delivery');
      withProducts([{ id: 11657, product_type: 'service' }]);
      const createForOrder = schedDisabled();
      (service as any).scheduledOrdersService = { createForOrder };
      jest.spyOn((service as any).logger, 'warn').mockImplementation(() => undefined);
      const { booking: _booking, ...savedServiceLine } = bookingLine;

      await expect(
        service.processPosPayment(
          { ...dto(), customer_id: 77, items: [savedServiceLine], booking_ids: [55], schedule: SLOT },
          posUser,
        ),
      ).resolves.toBeDefined();
      expect(createForOrder).not.toHaveBeenCalled();
    });

    it('venta de productos con `schedule` y ajuste apagado: sigue dando SCHED_DISABLED', async () => {
      arrange(true);
      arrangeOrder('pickup');
      withProducts([{ id: 20, product_type: 'physical' }]);
      const createForOrder = schedDisabled();
      (service as any).scheduledOrdersService = { createForOrder };

      await expect(
        service.processPosPayment(
          { ...dto(), customer_id: 77, items: [productLine], schedule: SLOT },
          posUser,
        ),
      ).rejects.toMatchObject({ errorCode: 'SCHED_DISABLED' });
      expect(createForOrder).toHaveBeenCalledTimes(1);
    });

    it('venta mixta (servicio + producto) con `schedule`: pasa por pedidos programados igual que hoy', async () => {
      arrange(true);
      arrangeOrder('pickup');
      withProducts([
        { id: 11657, product_type: 'service' },
        { id: 20, product_type: 'physical' },
      ]);
      const createForOrder = jest.fn().mockResolvedValue({});
      (service as any).scheduledOrdersService = { createForOrder };

      await service.processPosPayment(
        { ...dto(), customer_id: 77, items: [bookingLine, productLine], schedule: SLOT },
        posUser,
      );
      expect(createForOrder).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ order_id: 10, schedule: SLOT, delivery_type: 'pickup' }),
      );
    });

    it('ajuste encendido + productos: agenda con el delivery_type de la orden igual que hoy', async () => {
      arrange(true);
      arrangeOrder('pickup');
      withProducts([{ id: 20, product_type: 'physical' }]);
      const createForOrder = jest.fn().mockResolvedValue({});
      (service as any).scheduledOrdersService = { createForOrder };
      const sale: any = { ...dto(), customer_id: 77, items: [productLine], schedule: SLOT };

      await service.processPosPayment(sale, posUser);
      expect(sale.delivery_type).toBe('pickup');
      expect(createForOrder).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ order_id: 10, schedule: SLOT, delivery_type: 'pickup' }),
      );
    });
  });

  it('cobrar un pedido programado NO lo manda a cocina', async () => {
    arrange(true);
    await service.processPosPayment(dto(), posUser);
    expect((kitchenFire as any).prepareFireContext).not.toHaveBeenCalled();
    expect((kitchenFire as any).fireOrderItemsInTx).not.toHaveBeenCalled();
  });

  it('una venta de restaurante NO programada sigue disparando a cocina', async () => {
    arrange(false);
    await service.processPosPayment(dto(), posUser);
    expect((kitchenFire as any).prepareFireContext).toHaveBeenCalledWith(
      10,
      [7],
      expect.anything(),
    );
    expect((kitchenFire as any).fireOrderItemsInTx).toHaveBeenCalledTimes(1);
  });

  // `updateOrderPaymentStatus(tx, orderId, paymentState, defer, hasKitchenItems, ctx)`:
  // `hasKitchenItems` keeps a paid order in `processing` instead of `finished`.
  const kitchenPendingArg = (spy: jest.SpyInstance) => spy.mock.calls[0]?.[4];

  it('un pedido programado con platos de cocina queda abierto para "Enviar a cocina"', async () => {
    arrange(true);
    const statusSpy = jest
      .spyOn(service, 'updateOrderPaymentStatus')
      .mockResolvedValue(undefined as any);
    await service.processPosPayment(dto(), posUser);
    expect((kitchenFire as any).fireOrderItemsInTx).not.toHaveBeenCalled();
    expect(statusSpy).toHaveBeenCalledTimes(1);
    expect(kitchenPendingArg(statusSpy)).toBe(true);
  });

  it('un pedido programado sin platos de cocina se cierra como antes', async () => {
    arrange(true, false);
    const statusSpy = jest
      .spyOn(service, 'updateOrderPaymentStatus')
      .mockResolvedValue(undefined as any);
    await service.processPosPayment(dto(), posUser);
    expect(kitchenPendingArg(statusSpy)).toBe(false);
  });

  it('QUI-1278: un pedido programado sin platos pero con una bebida de entrega por KDS queda abierto', async () => {
    arrange(true, false);
    (kitchenFire as any).sendDeliveryLinesInTx.mockResolvedValueOnce({
      createdTicketIds: [],
      joinedTicketIds: [],
      orderItemIds: [77],
    });
    const statusSpy = jest
      .spyOn(service, 'updateOrderPaymentStatus')
      .mockResolvedValue(undefined as any);
    await service.processPosPayment(dto(), posUser);
    expect((kitchenFire as any).sendDeliveryLinesInTx).toHaveBeenCalledWith(
      expect.anything(),
      expect.any(Number),
      expect.any(Number),
      { allowScheduled: true, onlyScheduled: true, dryRun: true },
    );
    expect(kitchenPendingArg(statusSpy)).toBe(true);
  });

  it('QUI-1507: solo bebidas en cocina física se cierra igual que hoy y la caja recibe su comanda', async () => {
    arrange(false, false);
    // Ningún plato que cocinar: el envío a cocina no sale.
    (kitchenFire as any).prepareFireContext.mockResolvedValue(null);
    (kitchenFire as any).sendDeliveryLinesInTx.mockResolvedValueOnce({
      createdTicketIds: [500],
      joinedTicketIds: [],
      orderItemIds: [],
      paperItemIds: [77],
    });
    const statusSpy = jest
      .spyOn(service, 'updateOrderPaymentStatus')
      .mockResolvedValue(undefined as any);
    const sale: any = await service.processPosPayment(dto(), posUser);
    expect(kitchenPendingArg(statusSpy)).toBe(false);
    expect((kitchenFire as any).emitKitchenFiredAfterCommit).not.toHaveBeenCalled();
    expect(sale.kitchen_fire).toMatchObject({ fired_count: 1, kitchen_ticket_ids: [500] });
  });

  it('una venta no programada que dispara a cocina sigue quedando abierta', async () => {
    arrange(false);
    const statusSpy = jest
      .spyOn(service, 'updateOrderPaymentStatus')
      .mockResolvedValue(undefined as any);
    await service.processPosPayment(dto(), posUser);
    expect(kitchenPendingArg(statusSpy)).toBe(true);
  });

  it('un pedido programado con solo platos por lote se cierra al cobrarlo', async () => {
    arrange(true, true, true);
    const statusSpy = jest
      .spyOn(service, 'updateOrderPaymentStatus')
      .mockResolvedValue(undefined as any);
    await service.processPosPayment(dto(), posUser);
    expect(kitchenPendingArg(statusSpy)).toBe(false);
  });

  it('el pedido programado cuenta las mismas líneas pendientes que "Enviar a cocina" de la agenda', async () => {
    // Batch-produced dishes and already committed lines never go to the
    // kitchen from the agenda: counting them would leave the order open forever.
    arrange(true);
    jest
      .spyOn(service, 'updateOrderPaymentStatus')
      .mockResolvedValue(undefined as any);
    await service.processPosPayment(dto(), posUser);
    expect(lastCount).toHaveBeenCalledWith({
      where: {
        AND: [
          kitchenPendingItemsWhere(restaurantOrder.id, restaurantOrder.store_id),
          { orders: { fulfillment_schedule: { isNot: null } } },
        ],
      },
    });
  });

  describe('cierre de mesa (S28, QUI-989)', () => {
    // The table-close path asks for fireable items with its own filter; it must
    // keep excluding scheduled orders, whose kitchen waits for the agenda.
    const closeTable = async () => {
      contextSpy = jest
        .spyOn(RequestContextService, 'getContext')
        .mockReturnValue({ store_id: 1, organization_id: 55 } as any);
      const fireWhere: any[] = [];
      const updated = { ...restaurantOrder, order_items: [] };
      const model = (methods: Record<string, jest.Mock>) =>
        new Proxy(methods, {
          get: (t, m: string) => t[m] ?? jest.fn().mockResolvedValue(m === 'findMany' ? [] : null),
        });
      const tx: any = new Proxy(
        {
          table_sessions: model({
            findUnique: jest.fn().mockResolvedValue({
              id: 5,
              store_id: 1,
              closed_at: null,
              order_id: 10,
              order: { id: 10, store_id: 1, stores: { organization_id: 55 } },
            }),
          }),
          $queryRaw: jest.fn().mockResolvedValue([{ id: 10 }]),
          orders: model({ update: jest.fn().mockResolvedValue(updated) }),
          order_items: model({
            findMany: jest.fn(async (args: any) => {
              if (args?.where?.products?.product_type === 'prepared') {
                fireWhere.push(args.where);
                return [{ id: 7 }];
              }
              return [];
            }),
          }),
        },
        {
          get: (t: any, m: string) =>
            t[m] ?? model({}),
        },
      );
      jest.spyOn(service as any, 'assertPosTipPolicy').mockResolvedValue(undefined);
      jest.spyOn(service as any, 'calculatePosPromotionQuote').mockResolvedValue({
        total_discount: 0, order_promotions_snapshot: [], applied_promotions: [],
      });
      jest.spyOn(service as any, 'calculatePosCouponDiscount').mockResolvedValue({
        coupon_id: null, coupon_code: null, discount_amount: 0,
      });
      (kitchenFire as any).prepareFireContext = jest.fn().mockResolvedValue({ firedItemIds: [7] });
      (kitchenFire as any).fireOrderItemsInTx = jest.fn().mockResolvedValue({
        ticketId: 1, ticketIds: [1], firedItemSnapshots: [], cogsTotal: 0, consumedLineCount: 0,
      });
      await (service as any).applyPosPaymentToTableSession(
        tx,
        { ...dto(), table_session_id: 5, items: [] },
        posUser,
        1,
      );
      return fireWhere;
    };

    it('busca los platos por disparar con el filtro exacto que excluye pedidos programados', async () => {
      const fireWhere = await closeTable();
      expect(fireWhere).toEqual([
        {
          order_id: 10,
          skip_kds: false,
          product_id: { not: null },
          inventory_consumed_at_fire: false,
          products: { product_type: 'prepared' },
          orders: { fulfillment_schedule: { is: null } },
        },
      ]);
      expect((kitchenFire as any).fireOrderItemsInTx).toHaveBeenCalledTimes(1);
    });
  });

  // S22 — the 4th argument (`deferToFulfillment`) of `updateOrderPaymentStatus`
  // keeps a paid sale in `processing`; the same call receives it in all three
  // payment branches.
  describe('venta con líneas a Producción (S22)', () => {
    const deferArg = (spy: jest.SpyInstance) => spy.mock.calls[0]?.[3];
    const run = async (lines: Array<Record<string, unknown>>) => {
      arrange(false, false, false, lines);
      const statusSpy = jest
        .spyOn(service, 'updateOrderPaymentStatus')
        .mockResolvedValue(undefined as any);
      await service.processPosPayment(dto(), posUser);
      return statusSpy;
    };

    it('una línea viva a producción difiere el cierre: la venta queda abierta', async () => {
      const spy = await run([{ id: 1, fulfillment_destination: 'production', cancelled_at: null }]);
      expect(deferArg(spy)).toBe(true);
    });

    it('sin líneas a producción se cierra como antes', async () => {
      const spy = await run([{ id: 1, fulfillment_destination: 'stock', cancelled_at: null }]);
      expect(deferArg(spy)).toBe(false);
    });

    it('una línea a producción cancelada no la deja abierta', async () => {
      const spy = await run([{ id: 1, fulfillment_destination: 'production', cancelled_at: new Date() }]);
      expect(deferArg(spy)).toBe(false);
    });

    it('updateOrderPaymentStatus: diferido sin cocina queda en processing sin completed_at', async () => {
      const tx: any = { orders: { update: jest.fn().mockResolvedValue({}) } };
      await service.updateOrderPaymentStatus(tx, 10, 'succeeded', true, false);
      const data = tx.orders.update.mock.calls[0][0].data;
      expect(data.state).toBe('processing');
      expect(data.completed_at).toBeUndefined();
    });
  });
});
