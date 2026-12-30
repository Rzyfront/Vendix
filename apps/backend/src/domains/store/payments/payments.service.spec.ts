import { rejectTableBalanceChanged } from '../tables/utils/table-charge-guard.util';
import { Logger } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { BadRequestException } from '@nestjs/common';
import { PaymentsService } from './payments.service';
import { OrderLineBookingsService } from '../reservations/order-line-bookings.service';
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
import { resolveTierSnapshotsForItems } from '../products/services/tier-snapshot.util';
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
import { recordTriggerEvent } from '../workflows/engine/workflow-trigger.outbox';
import { mockRequestContext } from 'src/testing/prisma-mock';
import { buildOrder } from 'src/testing/money-fixtures';
import { PROMOTION_LINE_CASES } from '@common/money-kernel/promotion-line-cases.fixture';
import * as tipUtil from '../../../common/utils/tip.util';
// Plan order-truth-and-invoice-tz (Step 6) — writer único de order_events.
import { OrderHistoryService } from '../orders/order-history/order-history.service';

// The durable outbox write has its own spec (workflow-trigger.fanout.spec.ts).
jest.mock('../workflows/engine/workflow-trigger.outbox', () => ({
  recordTriggerEvent: jest.fn().mockResolvedValue(false),
}));

/**
 * Tests for PaymentsService focused on the POS sale recalculation flow:
 *  - The backend (not the frontend) is the source of truth for promotional
 *    and coupon discounts.
 *  - `calculatePosPromotionQuote` delegates to `PromotionEngineService.quoteDiscounts`
 *    and returns the persistence-ready snapshots.
 *  - `calculatePosCouponDiscount` delegates to `CouponsService.validate` and
 *    returns the server-recalculated coupon discount (separate from the
 *    promotional discount).
 *  - Any `discount_amount` sent by the frontend in the POS payload is ignored
 *    for final totals.
 */
describe('PaymentsService', () => {
  let service: PaymentsService;
  let paymentGateway: PaymentGatewayService;
  let prisma: StorePrismaService;
  let promotionEngine: PromotionEngineService;
  let couponsService: CouponsService;
  let fiscalThreshold: FiscalInvoiceThresholdService;
  let kitchenFire: KitchenFireService;
  // Cobro multimétodo (paso 2b): handles para cablear la caja post-commit
  // (`recordSaleMovement` por tramo) en los casos de ejecución completa.
  // Mismo patrón que `fiscalThreshold`: `module.get` + `as jest.Mock` al
  // configurar o assertar (ver los casos de mesa existentes).
  let settingsService: SettingsService;
  let sessionsService: SessionsService;
  let movementsService: MovementsService;
  // Plan order-truth-and-invoice-tz (Step 6) — writer único de order_events.
  let orderHistory: { record: jest.Mock };
  // F-157/F-166: handles tipados CONCRETOS del mock de TaxesService,
  // declarados en el ámbito del describe para que los tests los usen
  // DIRECTO por closure — nunca recuperados con `as jest.Mock` (eso
  // borra el tipo, ver F-157) ni desde `(service as any).taxes_service`.
  let calculateProductTaxesMock: jest.MockedFunction<
    TaxesService['calculateProductTaxes']
  >;
  let resolveLineTotalsMock: jest.MockedFunction<
    TaxesService['resolveLineTotals']
  >;
  // Handle tipado del seam canónico de consumo de stock. Mismo patrón F-157:
  // se crea UNA vez y los tests lo usan DIRECTO por closure — nunca
  // `(service as any).orderStockCommit` ni `as jest.Mock`, que borrarían el
  // tipo y dejarían pasar un `CommitResult` inventado.
  let commitOrderDeliveryMock: jest.MockedFunction<
    OrderStockCommitService['commitOrderDelivery']
  >;
  // Mismo patrón F-157: handle tipado concreto del emisor de eventos, creado
  // UNA vez y usado DIRECTO por closure. Los casos de contra entrega assertan
  // sobre la AUSENCIA de `payment.received`, y una aserción negativa recuperada
  // con `as jest.Mock` desde `eventEmitter.emit` pasaría incluso si el handle
  // dejara de ser el que el servicio inyecta.
  let emitMock: jest.MockedFunction<EventEmitter2['emit']>;
  // No-overselling guard (docs/plans/no-overselling-stock-guard-plan.md,
  // step 4): same F-157 pattern — created once per test in `beforeEach`,
  // used DIRECTLY by closure so a test can override its resolution and
  // assert calls without retyping through `as jest.Mock`.
  let assertLinesAvailableMock: jest.MockedFunction<
    StockValidatorService['assertLinesAvailable']
  >;
  // docs/plans/no-overselling-stock-guard-plan.md step 9 — strict default
  // (allowOversell=false) preserves every pre-existing assertion byte-for-
  // byte; the oversell-path tests override this per-case.
  let resolveInventoryPolicyMock: jest.MockedFunction<
    StockValidatorService['resolveInventoryPolicy']
  >;
  let reserveStockMock: jest.MockedFunction<StockLevelManager['reserveStock']>;
  let allocateForLineMock: jest.MockedFunction<SellableStockAllocator['allocateForLine']>;

  const mockUser = {
    id: 1,
    email: 'test@example.com',
    organization_id: 1,
  };

  const mockPaymentResult = {
    success: true,
    transactionId: 'txn_1234567890_abc123',
    status: payments_state_enum.succeeded,
    message: 'Payment processed successfully',
  };

  const mockOrder = {
    id: 1,
    order_number: 'ORD202511140001',
    state: 'created',
    grand_total: 100.0,
    store_id: 1,
    stores: {
      id: 1,
      name: 'Test Store',
    },
  };

  beforeEach(async () => {
    const mockPrismaService = {
      // Guard de naturaleza de uso (assertSaleNatureLines): sin ofensores.
      products: { findMany: jest.fn().mockResolvedValue([]) },
      payments: {
        findFirst: jest.fn(),
        findMany: jest.fn(),
        count: jest.fn(),
      },
      lodging_folios: {
        findFirst: jest.fn().mockResolvedValue(null),
      },
      refunds: { findFirst: jest.fn().mockResolvedValue(null) },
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
      // QUI-650 — el cobro de una orden existente lee su `coupon_id`.
      orders: {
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
        { provide: KitchenFireService, useValue: { fireOrder: jest.fn() } },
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

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  describe('hasPendingKitchenItemsTx (QUI-892)', () => {
    it('false cuando solo la fila vieja está pendiente (la última está delivered)', async () => {
      const tx: any = {
        order_items: {
          findMany: jest.fn().mockResolvedValue([
            { id: 1, product_name: 'Plato', kitchen_ticket_items: [{ status: 'delivered', quantity: 1, variant_label: null }] },
          ]),
        },
      };
      expect(await (service as any).hasPendingKitchenItemsTx(tx, 5)).toBe(false);
    });

    it('true cuando la última fila de una línea está pending', async () => {
      const tx: any = {
        order_items: {
          findMany: jest.fn().mockResolvedValue([
            { id: 1, product_name: 'Plato', kitchen_ticket_items: [{ status: 'pending', quantity: 1, variant_label: null }] },
          ]),
        },
      };
      expect(await (service as any).hasPendingKitchenItemsTx(tx, 5)).toBe(true);
    });
  });

  describe('POS table payment previous status (B.5)', () => {
    const dto = { store_id: 1, table_id: 4, currency: 'COP' } as any;
    const user = { id: 7 };

    afterEach(() => jest.restoreAllMocks());

    it.each(['cleaning', 'available', 'occupied'] as const)(
      'carries %s only from a newly opened session through the single payment path',
      async (previousStatus) => {
        const tx = {
          tables: { findFirst: jest.fn().mockResolvedValue({ id: 4, store_id: 1 }) },
          table_sessions: { findFirst: jest.fn().mockResolvedValue(null) },
        };
        const opened = jest.fn().mockResolvedValue({
          id: 107,
          previous_table_status: previousStatus,
        });
        (service as any).tableSessionsService.createOpenSessionInTx = opened;
        const apply = jest
          .spyOn(service as any, 'applyPosPaymentToTableSession')
          .mockResolvedValue({ order: { id: 1124 } });

        const result = await (service as any).createOrUpdateOrderFromPos(tx, dto, user);

        expect(opened).toHaveBeenCalledTimes(1);
        expect(apply).toHaveBeenCalledTimes(1);
        expect(apply.mock.calls[0][1]).toEqual({ ...dto, table_session_id: 107 });
        expect(result).toMatchObject({
          order: { id: 1124 },
          previousTableStatus: previousStatus,
          created: false,
        });
      },
    );

    it('reuses an existing session without opening another or reporting its table status', async () => {
      const tx = {
        tables: { findFirst: jest.fn().mockResolvedValue({ id: 4, store_id: 1 }) },
        table_sessions: { findFirst: jest.fn().mockResolvedValue({ id: 107 }) },
      };
      const opened = jest.fn();
      (service as any).tableSessionsService.createOpenSessionInTx = opened;
      const apply = jest
        .spyOn(service as any, 'applyPosPaymentToTableSession')
        .mockResolvedValue({ order: { id: 1124 } });

      const result = await (service as any).createOrUpdateOrderFromPos(tx, dto, user);

      expect(opened).not.toHaveBeenCalled();
      expect(apply).toHaveBeenCalledTimes(1);
      expect(apply.mock.calls[0][1]).toMatchObject({ table_session_id: 107 });
      expect(result.previousTableStatus).toBeUndefined();
      expect(result.created).toBe(false);
    });
  });

  describe('processPayment', () => {
    it('should process payment successfully', async () => {
      const createPaymentDto = {
        orderId: 1,
        customerId: 1,
        amount: 100.0,
        currency: 'USD',
        storePaymentMethodId: 1,
        storeId: 1,
      };

      const mockStoreUsers = [{ store_id: 1 }];

      jest
        .spyOn(prisma.store_users, 'findMany')
        .mockResolvedValue(mockStoreUsers);
      jest
        .spyOn(paymentGateway, 'processPayment')
        .mockResolvedValue(mockPaymentResult);

      const result = await service.processPayment(createPaymentDto, mockUser);

      const callArg = (paymentGateway.processPayment as jest.Mock).mock
        .calls[0][0];
      Object.entries(createPaymentDto).forEach(([key, value]) => {
        expect(callArg[key]).toEqual(value);
      });
      expect(typeof callArg.idempotencyKey).toBe('string');
      expect(result).toEqual({
        success: true,
        data: mockPaymentResult,
        message: 'Payment processed successfully',
      });
      // QUI-1458: la orden guardada entrega sola al cobrarse; con un abono, no.
      expect(emitMock).toHaveBeenCalledWith('order.auto_delivery_requested', {
        store_id: 1, order_id: 1, trigger: 'added', whole_order: true, only_if_paid: true,
      });
    });

    it('QUI-1284: cobra quien está autenticado, y el código digitado deja vendedor en la orden guardada', async () => {
      jest.spyOn(prisma.store_users, 'findMany').mockResolvedValue([{ store_id: 1 }] as any);
      const charge = jest
        .spyOn(paymentGateway, 'processPayment')
        .mockResolvedValue(mockPaymentResult);
      jest.spyOn((service as any).settingsService, 'getSettings').mockResolvedValue({
        pos: { seller_code_enabled: true },
      });
      (prisma as any).store_users.findFirst = jest.fn().mockResolvedValue({
        user: { id: 2, first_name: 'Ana', last_name: 'Ruiz', state: 'active' },
      });
      (prisma as any).orders.findFirst = jest.fn().mockResolvedValue({
        users_orders_seller: null,
        users_orders_created_by: {
          id: 9, first_name: 'Carla', last_name: 'Mora',
          user_roles: [{ roles: { name: 'customer' } }],
        },
      });
      const updateMany = jest.fn().mockResolvedValue({ count: 1 });
      (prisma as any).orders.updateMany = updateMany;

      await RequestContextService.runIsolated(
        { store_id: 1, organization_id: 1, user_id: 3, roles: ['cashier'] } as any,
        () =>
          service.processPayment(
            {
              orderId: 9, customerId: 1, amount: 100, currency: 'COP',
              storePaymentMethodId: 1, storeId: 1, seller_code: 'A1',
            },
            mockUser,
          ),
      );

      expect(charge.mock.calls[0][0].collectedByUserId).toBe(3);
      expect(updateMany).toHaveBeenCalledWith({
        where: { id: 9, store_id: 1, seller_user_id: null },
        data: { seller_user_id: 2 },
      });
    });

    describe('B06: cobro de mostrador deja su sale en la tx del pago', () => {
      const dto = {
        orderId: 9, customerId: 1, amount: 30000, currency: 'COP',
        storePaymentMethodId: 1, storeId: 1,
      };
      const tx = {
        orders: {
          findUnique: jest.fn(async () => ({ id: 9, payment_form: '1', grand_total: 90000, remaining_balance: 90000, tip_amount: 0, refunds: [] })),
          update: jest.fn(),
        },
        payments: { findMany: jest.fn(async () => [{ id: 321, state: 'succeeded', amount: 30000 }]) },
        order_events: { findMany: jest.fn(async () => []) },
      } as any;

      // El gateway real invoca `onSucceeded` dentro de la tx que confirma el pago.
      const arrange = (methodType: string | null, processingMode: string | null = null) => {
        jest.spyOn(prisma.store_users, 'findMany').mockResolvedValue([{ store_id: 1 }]);
        jest.spyOn(RequestContextService, 'getUserId').mockReturnValue(77);
        (settingsService.getSettings as jest.Mock).mockResolvedValue({
          pos: { cash_register: { enabled: true } },
        });
        (sessionsService.getActiveSession as jest.Mock).mockResolvedValue({ id: 5 });
        jest.spyOn(paymentGateway, 'processPayment').mockImplementation(
          async (_data: any, options?: any) => {
            await options?.onSucceeded?.({
              tx, paymentId: 321, methodType, processingMode,
              amount: 30000, orderId: 9, storeId: 1,
            });
            return mockPaymentResult;
          },
        );
      };

      it('efectivo: crea el sale con payment_id y la tx del pago', async () => {
        arrange('cash');
        await service.processPayment(dto as any, mockUser);
        // El abono baja el saldo del pedido en la misma tx.
        expect(tx.orders.update).toHaveBeenCalledWith({
          where: { id: 9 }, data: expect.objectContaining({ total_paid: 30000, remaining_balance: 60000 }),
        });
        expect(movementsService.recordSaleMovement).toHaveBeenCalledWith(
          5,
          expect.objectContaining({
            store_id: 1, user_id: 77, amount: 30000,
            payment_method: 'cash', order_id: 9, payment_id: 321,
          }),
          tx,
        );
      });

      it('wompi: no crea sale', async () => {
        arrange('wompi');
        await service.processPayment(dto as any, mockUser);
        expect(movementsService.recordSaleMovement).not.toHaveBeenCalled();
      });

      it('efectivo sin caja abierta con el switch encendido: CASH_SESSION_REQUIRED_001', async () => {
        arrange('cash');
        (sessionsService.getActiveSession as jest.Mock).mockResolvedValue(null);
        await expect(service.processPayment(dto as any, mockUser)).rejects.toMatchObject({
          errorCode: 'CASH_SESSION_REQUIRED_001',
        });
        expect(movementsService.recordSaleMovement).not.toHaveBeenCalled();
      });

      it('processPaymentWithOrder usa la misma política', async () => {
        arrange('cash');
        jest.spyOn(paymentGateway, 'processPaymentWithNewOrder').mockImplementation(
          async (_data: any, options?: any) => {
            await options?.onSucceeded?.({
              tx, paymentId: 322, methodType: 'cash', processingMode: null,
              amount: 30000, orderId: 10, storeId: 1,
            });
            return mockPaymentResult;
          },
        );
        await service.processPaymentWithOrder(
          { ...dto, customerEmail: 'a@b.co', customerName: 'A', items: [] } as any,
          mockUser,
        );
        expect(movementsService.recordSaleMovement).toHaveBeenCalledWith(
          5, expect.objectContaining({ payment_id: 322, order_id: 10 }), tx,
        );
      });
    });

    describe('aviso a contabilidad del cobro de mostrador', () => {
      const dto = {
        orderId: 9, customerId: 1, amount: 30000, currency: 'COP',
        storePaymentMethodId: 1, storeId: 1,
      };
      const settle = (methodType: string, after?: () => never) =>
        async (_data: any, options?: any) => {
          await options.onSucceeded({
            tx: { orders: { findUnique: async () => null } }, paymentId: 321, methodType, processingMode: null,
            amount: 30000, orderId: 9, storeId: 1,
          });
          after?.();
          return mockPaymentResult;
        };
      let announce: jest.SpyInstance;
      beforeEach(() => {
        jest.spyOn(prisma.store_users, 'findMany').mockResolvedValue([{ store_id: 1 }] as any);
        (settingsService.getSettings as jest.Mock).mockResolvedValue({});
        announce = jest.spyOn(service, 'announceCounterPayment').mockResolvedValue(undefined);
      });

      it.each([
        ['voucher', [[321, 1]]],
        ['cash', [[321, 1]]],
        // Las pasarelas tienen su propio aviso: aquí saldría dos veces.
        ['wompi', []],
        ['wallet', []],
      ])('%s: una vez o ninguna, sin depender del switch de caja', async (type, calls) => {
        jest.spyOn(paymentGateway, 'processPayment').mockImplementation(settle(type));
        await service.processPayment(dto as any, { ...mockUser, id: 1 });
        expect(announce.mock.calls).toEqual(calls);
      });

      it('si algo falla después de guardar el pago, igual se avisa', async () => {
        jest.spyOn(paymentGateway, 'processPayment').mockImplementation(
          settle('voucher', () => { throw new Error('estado de la orden'); }),
        );
        await expect(service.processPayment(dto as any, mockUser)).rejects.toThrow('estado de la orden');
        expect(announce).toHaveBeenCalledTimes(1);
      });

      it.each([
        [undefined, 1],
        [{ announcedByCaller: true }, 0],
      ])('orden nueva con opciones %j: %i aviso(s)', async (options, times) => {
        jest.spyOn(paymentGateway, 'processPaymentWithNewOrder').mockImplementation(settle('voucher'));
        await service.processPaymentWithOrder(
          { ...dto, customerEmail: 'a@b.co', customerName: 'A', items: [] } as any,
          mockUser,
          options,
        );
        expect(announce).toHaveBeenCalledTimes(times);
        // QUI-1458: la venta nueva también avisa a la entrega automática; la membresía no.
        expect(emitMock.mock.calls.filter(([name]: any[]) => name === 'order.auto_delivery_requested')).toEqual(
          times ? [['order.auto_delivery_requested', { store_id: 1, order_id: 9, trigger: 'added', whole_order: true, only_if_paid: true }]] : [],
        );
      });
    });

    describe('QUI-1484: la venta de caja que queda pagada va a cocina', () => {
      const dto = {
        orderId: 9, customerId: 1, amount: 30000, currency: 'COP', storePaymentMethodId: 1, storeId: 1,
      };
      const newSale = { ...dto, customerEmail: 'a@b.co', customerName: 'A', items: [] } as any;
      const sent = () =>
        emitMock.mock.calls
          .filter(([name]: any[]) => name === 'kitchen.auto_fire_requested')
          .map(([, request]: any[]) => request);
      const arrange = (order: Record<string, unknown> = {}) => {
        jest.spyOn(prisma.store_users, 'findMany').mockResolvedValue([{ store_id: 1 }] as any);
        (settingsService.getSettings as jest.Mock).mockResolvedValue({});
        jest.spyOn(service, 'announceCounterPayment').mockResolvedValue(undefined);
        (prisma.orders.findFirst as jest.Mock).mockResolvedValue({
          state: 'processing', channel: 'pos', service_session_id: null, ...order,
        });
        const pay = async (_data: any, options?: any) => {
          await options.onSucceeded({
            tx: { orders: { findUnique: async () => null } }, paymentId: 321, methodType: 'cash',
            processingMode: null, amount: 30000, orderId: 9, storeId: 1,
          });
          return mockPaymentResult;
        };
        jest.spyOn(paymentGateway, 'processPayment').mockImplementation(pay);
        jest.spyOn(paymentGateway, 'processPaymentWithNewOrder').mockImplementation(pay);
      };

      it('la orden guardada, como «Caja»', async () => {
        arrange();
        await service.processPayment(dto as any, mockUser);
        expect(sent()).toEqual([{ store_id: 1, order_id: 9, source: 'counter' }]);
      });

      it.each([
        [{ createdByAgent: true }, ['vex']],
        [undefined, ['counter']],
        [{ announcedByCaller: true }, []],
      ])('la venta nueva con opciones %j: %j', async (options, sources) => {
        arrange();
        await service.processPaymentWithOrder(newSale, mockUser, options);
        expect(sent().map((request) => request.source)).toEqual(sources);
      });

      it.each([
        ['con un abono', { state: 'pending_payment' }],
        ['de otro canal: la pide la pasarela', { channel: 'ecommerce' }],
        ['de una estación', { service_session_id: 3 }],
      ])('%s no se pide', async (_name, order) => {
        arrange(order);
        await service.processPayment(dto as any, mockUser);
        expect(sent()).toEqual([]);
      });

      it('si no se puede leer la orden, el cobro no falla', async () => {
        arrange();
        (prisma.orders.findFirst as jest.Mock).mockRejectedValue(new Error('db'));
        await expect(service.processPayment(dto as any, mockUser)).resolves.toMatchObject({ success: true });
      });
    });

    it('rejects paying the order of a hotel folio (only Hotelería charges it)', async () => {
      jest
        .spyOn(prisma.store_users, 'findMany')
        .mockResolvedValue([{ store_id: 1 }]);
      (prisma as any).lodging_folios.findFirst.mockResolvedValueOnce({ id: 40 });
      const gatewaySpy = jest.spyOn(paymentGateway, 'processPayment');

      await expect(
        service.processPayment(
          {
            orderId: 1,
            customerId: 1,
            amount: 100,
            currency: 'COP',
            storePaymentMethodId: 1,
            storeId: 1,
          } as any,
          mockUser,
        ),
      ).rejects.toMatchObject({ errorCode: 'ORD_STATUS_001' });
      expect(gatewaySpy).not.toHaveBeenCalled();
    });

    it('should handle payment errors', async () => {
      const createPaymentDto = {
        orderId: 1,
        customerId: 1,
        amount: 100.0,
        currency: 'USD',
        storePaymentMethodId: 1,
        storeId: 1,
      };

      const mockStoreUsers = [{ store_id: 1 }];

      const paymentError = new PaymentError(
        PaymentErrorCodes.INVALID_ORDER,
        'Order not found',
      );

      jest
        .spyOn(prisma.store_users, 'findMany')
        .mockResolvedValue(mockStoreUsers);
      jest
        .spyOn(paymentGateway, 'processPayment')
        .mockRejectedValue(paymentError);

      await expect(
        service.processPayment(createPaymentDto, mockUser),
      ).rejects.toBeDefined();
    });

    it('should validate user access to store', async () => {
      const createPaymentDto = {
        orderId: 1,
        customerId: 1,
        amount: 100.0,
        currency: 'USD',
        storePaymentMethodId: 1,
        storeId: 2,
      };

      const mockStoreUsers = [{ store_id: 1 }];

      jest
        .spyOn(prisma.store_users, 'findMany')
        .mockResolvedValue(mockStoreUsers);
      jest
        .spyOn(prisma.stores, 'findUnique')
        .mockResolvedValue({ organization_id: 99 } as any);

      await expect(
        service.processPayment(createPaymentDto, mockUser),
      ).rejects.toBeDefined();
    });
  });

  describe('processPaymentWithOrder — naturaleza de uso', () => {
    const buildWithOrderDto = () =>
      ({
        customerId: 1,
        amount: 100,
        currency: 'COP',
        storePaymentMethodId: 1,
        storeId: 1,
        items: [{ productId: 7, quantity: 1, price: 100 }],
      }) as any;

    beforeEach(() => {
      jest
        .spyOn(prisma.store_users, 'findMany')
        .mockResolvedValue([{ store_id: 1 }]);
    });

    it('rechaza con 422 un Insumo antes de crear la orden y cobrar', async () => {
      (prisma as any).products.findMany.mockResolvedValueOnce([
        { id: 7, name: 'Harina 1kg', usage_nature: 'supply', is_ingredient: true, is_sellable: false },
      ]);
      const gatewaySpy = jest.spyOn(paymentGateway, 'processPaymentWithNewOrder');

      const error = await service
        .processPaymentWithOrder(buildWithOrderDto(), mockUser)
        .catch((failure) => failure);

      expect(error).toBeInstanceOf(VendixHttpException);
      expect(error.getStatus()).toBe(422);
      expect(error.errorCode).toBe(ErrorCodes.PROD_NATURE_NOT_SELLABLE.code);
      expect(error.message).toBe('"Harina 1kg" es un producto de Insumo y no se puede vender.');
      expect((prisma as any).products.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ id: { in: [7] } }),
        }),
      );
      expect(gatewaySpy).not.toHaveBeenCalled();
    });

    it('cobra normal un producto de Venta', async () => {
      jest
        .spyOn(paymentGateway, 'processPaymentWithNewOrder')
        .mockResolvedValue(mockPaymentResult as any);

      const result = await service.processPaymentWithOrder(buildWithOrderDto(), mockUser);

      expect(result.success).toBe(true);
      expect(paymentGateway.processPaymentWithNewOrder).toHaveBeenCalledTimes(1);
      expect(sessionsService.assertSessionForSales).toHaveBeenCalledWith(
        mockUser.id,
      );
    });

    it('QUI-893 — sin caja abierta se bloquea antes de crear la orden (POS y renovación de membresías)', async () => {
      (sessionsService.assertSessionForSales as jest.Mock).mockRejectedValueOnce(
        new VendixHttpException(ErrorCodes.CASH_SESSION_REQUIRED_001),
      );
      const gatewaySpy = jest.spyOn(paymentGateway, 'processPaymentWithNewOrder');

      const error = await service
        .processPaymentWithOrder(buildWithOrderDto(), mockUser)
        .catch((failure) => failure);

      expect(error).toBeInstanceOf(VendixHttpException);
      expect(error.errorCode).toBe(ErrorCodes.CASH_SESSION_REQUIRED_001.code);
      expect(sessionsService.assertSessionForSales).toHaveBeenCalledWith(
        mockUser.id,
      );
      expect(gatewaySpy).not.toHaveBeenCalled();
    });
  });

  describe('refundPayment', () => {
    it('should refund payment successfully', async () => {
      const refundDto = {
        paymentId: 'txn_1234567890_abc123',
        amount: 50.0,
        reason: 'Customer request',
      };

      const mockPayment = {
        transaction_id: 'txn_1234567890_abc123',
        orders: mockOrder,
      };

      const mockStoreUsers = [{ store_id: 1 }];

      const mockRefundResult = {
        success: true,
        refundId: 'refund_1234567890',
        amount: 50.0,
        status: 'succeeded' as const,
        message: 'Payment refunded successfully',
      };

      jest
        .spyOn(prisma.payments, 'findFirst')
        .mockResolvedValue(mockPayment as any);
      jest
        .spyOn(prisma.store_users, 'findMany')
        .mockResolvedValue(mockStoreUsers);
      jest
        .spyOn(paymentGateway, 'refundPayment')
        .mockResolvedValue(mockRefundResult);

      const result = await service.refundPayment(
        'txn_1234567890_abc123',
        refundDto,
        mockUser,
      );

      expect(paymentGateway.refundPayment).toHaveBeenCalledWith(
        'txn_1234567890_abc123',
        50.0,
        'Customer request',
        undefined,
      );
      expect(result).toEqual({
        success: true,
        data: mockRefundResult,
        message: 'Payment refunded successfully',
      });
    });

    it.each(['cash', 'bank_transfer', 'card', 'wallet'])(
      'B05: rejects direct refund of a %s payment with PAY_REFUND_USE_ORDER_FLOW',
      async (type) => {
        jest.spyOn(prisma.payments, 'findFirst').mockResolvedValue({
          transaction_id: 'txn_c',
          orders: mockOrder,
          store_payment_method: { system_payment_method: { type } },
        } as any);
        jest
          .spyOn(prisma.store_users, 'findMany')
          .mockResolvedValue([{ store_id: 1 }] as any);
        const spy = jest.spyOn(paymentGateway, 'refundPayment');

        await expect(
          service.refundPayment('txn_c', { paymentId: 'txn_c', amount: 5 }, mockUser),
        ).rejects.toMatchObject({
          errorCode: 'PAY_REFUND_USE_ORDER_FLOW',
        });
        expect(spy).not.toHaveBeenCalled();
      },
    );

    it.each([
      ['cash', 'order_flow'],
      ['bank_transfer', 'order_flow'],
      ['wompi', 'gateway'],
      ['wallet', 'order_flow'],
    ])('D6: getRefundChannel de %s responde %s', async (type, channel) => {
      jest.spyOn(prisma.payments, 'findFirst').mockResolvedValue({
        id: 9,
        order_id: 40,
        orders: { order_number: 'ORD-40', store_id: 1 },
        store_payment_method: { system_payment_method: { type } },
      } as any);
      jest
        .spyOn(prisma.store_users, 'findMany')
        .mockResolvedValue([{ store_id: 1 }] as any);

      await expect(service.getRefundChannel('txn_c', mockUser)).resolves.toEqual({
        payment_row_id: 9,
        order_id: 40,
        order_number: 'ORD-40',
        method_type: type,
        channel,
      });
    });

    it('getSavedRefund lee la devolución guardada, sin la retención y sin preguntar a la pasarela', async () => {
      const findFirst = (prisma as any).refunds.findFirst as jest.Mock;
      findFirst.mockResolvedValueOnce({
        id: 3,
        state: 'completed',
        amount: 100000,
        withholding_reversed: 2500,
        order_effect: 'owed',
        orders: { order_number: 'ORD-40', store_id: 1 },
      });
      jest
        .spyOn(prisma.store_users, 'findMany')
        .mockResolvedValue([{ store_id: 1 }] as any);
      const gateway = jest.spyOn(paymentGateway, 'getPaymentStatus');

      await expect(service.getSavedRefund(9, mockUser)).resolves.toEqual({
        id: 3,
        state: 'completed',
        amount: 97500,
        order_effect: 'owed',
        order_number: 'ORD-40',
      });
      expect(findFirst).toHaveBeenLastCalledWith(
        expect.objectContaining({
          where: { payment_id: 9 },
          orderBy: { id: 'desc' },
          select: expect.objectContaining({ order_effect: true }),
        }),
      );
      expect(gateway).not.toHaveBeenCalled();
    });

    it.each(['wompi', 'stripe', 'paypal'])(
      'B05: gateway %s payments keep the direct refund path',
      async (type) => {
        jest.spyOn(prisma.payments, 'findFirst').mockResolvedValue({
          transaction_id: 'txn_g',
          orders: mockOrder,
          store_payment_method: { system_payment_method: { type } },
        } as any);
        jest
          .spyOn(prisma.store_users, 'findMany')
          .mockResolvedValue([{ store_id: 1 }] as any);
        const spy = jest
          .spyOn(paymentGateway, 'refundPayment')
          .mockResolvedValue({ success: true } as any);

        await service.refundPayment('txn_g', { paymentId: 'txn_g', amount: 5 }, mockUser);
        expect(spy).toHaveBeenCalledTimes(1);
      },
    );

    describe('QUI-1359: solo se anuncia como devuelto lo que la pasarela confirmó', () => {
      const answer = (result: any) => {
        jest.spyOn(prisma.payments, 'findFirst').mockResolvedValue({
          id: 100,
          transaction_id: 'txn_g',
          orders: mockOrder,
          store_payment_method: { system_payment_method: { type: 'wompi' } },
        } as any);
        jest
          .spyOn(prisma.store_users, 'findMany')
          .mockResolvedValue([{ store_id: 1 }] as any);
        jest.spyOn(paymentGateway, 'refundPayment').mockResolvedValue(result);
        return service.refundPayment('txn_g', { paymentId: 'txn_g' }, mockUser);
      };

      it('rechazada: error claro con el motivo, nunca «reembolsado»', async () => {
        await expect(
          answer({ success: false, status: 'failed', amount: 50, message: 'Transacción ya liquidada' }),
        ).rejects.toMatchObject({
          errorCode: 'REFUND_GATEWAY_REJECTED_001',
          message: expect.stringContaining('Motivo: Transacción ya liquidada'),
        });
        // QUI-1383: libera la nota de una entrega parcial que esperaba este reembolso.
        expect(emitMock).toHaveBeenCalledWith('refund.failed', expect.objectContaining({ store_id: 1 }));
      });

      // Wompi puede contestar `pending` con `success` en true o en false.
      it.each([true, false])('sin confirmar (success=%s): dice que quedó en proceso', async (success) => {
        const result = await answer({ success, status: 'pending', amount: 50 });
        expect(result.success).toBe(false);
        expect(result.message).toContain('«En proceso»');
        expect(result.message).not.toMatch(/refunded successfully/i);
      });
    });

    describe('QUI-1360: la pasarela devuelve un pago con sobrante', () => {
      const refund = (over: any = {}, status = 'succeeded') => {
        jest.spyOn(prisma.payments, 'findFirst').mockResolvedValue({
          id: 77, transaction_id: 'txn_s', amount: 90000, store_payment_method_id: 3,
          gateway_response: { credit_payment_leg: true, applied_amount: 70000, reconciliation_required: true },
          store_payment_method: { system_payment_method: { type: 'wompi' } },
          ...over,
          orders: { ...mockOrder, store_id: 1, payment_form: '2', ...over.orders },
        } as any);
        jest.spyOn(prisma.store_users, 'findMany').mockResolvedValue([{ store_id: 1 }] as any);
        jest.spyOn(paymentGateway, 'refundPayment').mockResolvedValue({
          success: status !== 'failed', status, amount: 90000,
        } as any);
        return service.refundPayment('txn_s', { paymentId: 'txn_s' }, mockUser).catch(() => undefined);
      };
      const surplusEvents = () =>
        emitMock.mock.calls.filter(([name]) => name === 'credit.surplus_resolved').map(([, event]) => event);

      it('ese sobrante sale del saldo a favor en los libros, una vez', async () => {
        await refund();
        expect(surplusEvents()).toEqual([
          expect.objectContaining({
            payment_id: 77, store_id: 1, surplus_amount: 20000,
            resolution: expect.objectContaining({ kind: 'returned', amount: 20000, method: 'original_payment' }),
          }),
        ]);
      });

      it.each([
        ['no la confirma', {}, 'pending'],
        ['la rechaza', {}, 'failed'],
        ['devuelve un pago sin sobrante', { gateway_response: { credit_payment_leg: true, applied_amount: 90000 } }, 'succeeded'],
        ['devuelve una venta de contado', { orders: { payment_form: '1' } }, 'succeeded'],
      ])('si %s, no toca el saldo a favor', async (_name, over, status) => {
        await refund(over, status);
        expect(surplusEvents()).toEqual([]);
      });
    });

    it('should throw error if payment not found', async () => {
      const refundDto = {
        paymentId: 'nonexistent_payment',
        amount: 50.0,
      };

      jest.spyOn(prisma.payments, 'findFirst').mockResolvedValue(null);

      await expect(
        service.refundPayment('nonexistent_payment', refundDto, mockUser),
      ).rejects.toBeDefined();
    });
  });

  describe('findOne', () => {
    it('should return payment by transaction ID', async () => {
      const paymentId = 'txn_1234567890_abc123';

      const mockPayment: any = {
        id: 1,
        transaction_id: paymentId,
        amount: 100.0,
        currency: 'USD',
        state: payments_state_enum.succeeded,
        orders: { ...mockOrder, store_id: 1 },
      };

      const mockStoreUsers = [{ store_id: 1 }];

      jest.spyOn(prisma.payments, 'findFirst').mockResolvedValue(mockPayment);
      jest
        .spyOn(prisma.store_users, 'findMany')
        .mockResolvedValue(mockStoreUsers);

      const result = await service.findOne(paymentId, mockUser);

      expect(result.data).toEqual(mockPayment);
      // The keys of the gateway never leave with the payment (QUI-1405).
      expect(prisma.payments.findFirst).toHaveBeenLastCalledWith(
        expect.objectContaining({
          include: expect.objectContaining({
            store_payment_method: { omit: { custom_config: true } },
          }),
        }),
      );
    });

    it('should throw error if payment not found', async () => {
      const paymentId = 'nonexistent_payment';

      jest.spyOn(prisma.payments, 'findFirst').mockResolvedValue(null);

      await expect(
        service.findOne(paymentId, mockUser),
      ).rejects.toBeDefined();
    });
  });

  /**
   * Server-side recalculation of promotions for POS sales.
   *
   * `calculatePosPromotionQuote` is a thin wrapper that builds a
   * `PromotionQuoteInput` from the POS payload and delegates to
   * `PromotionEngineService.quoteDiscounts`. The tests below assert the
   * mapping is correct and the result is returned verbatim — covering the
   * 4 promotion scopes the plan requires: none, product, category, general.
   */
  describe('calculatePosPromotionQuote (POS server-side recalculation)', () => {
    const buildDto = (overrides: any = {}) => ({
      store_id: 1,
      items: [
        {
          product_id: 10,
          category_id: 5,
          category_ids: [5],
          product_name: 'P1',
          quantity: 2,
          unit_price: 50,
          final_unit_price: 50,
          total_price: 100,
        },
      ],
      subtotal: 100,
      total_amount: 100,
      ...overrides,
    });

    it('returns zero discount when no promotions match (regression: sale without promo unchanged)', async () => {
      const quote = {
        subtotal: 100,
        total_discount: 0,
        promotional_subtotal: 100,
        applied_promotions: [],
        items: [],
        order_promotions_snapshot: [],
      };
      (promotionEngine.quoteDiscounts as jest.Mock).mockResolvedValue(quote);

      const result = await (service as any).calculatePosPromotionQuote(
        buildDto(),
      );

      const callArg = (promotionEngine.quoteDiscounts as jest.Mock).mock
        .calls[0][0];
      expect(callArg.manual_promotion_ids).toEqual([]);
      expect(callArg.items).toHaveLength(1);
      expect(callArg.items[0].product_id).toBe(10);
      expect(result.total_discount).toBe(0);
      expect(result.order_promotions_snapshot).toEqual([]);
    });

    it('returns product-scope promotion discount with snapshot ready to persist', async () => {
      const quote = {
        subtotal: 100,
        total_discount: 10,
        promotional_subtotal: 90,
        applied_promotions: [
          {
            promotion_id: 7,
            name: 'Product promo',
            code: null,
            type: 'percentage',
            scope: 'product',
            value: 10,
            is_auto_apply: false,
            discount_amount: 10,
            applicable_item_ids: [0],
          },
        ],
        items: [],
        order_promotions_snapshot: [{ promotion_id: 7, discount_amount: 10 }],
      };
      (promotionEngine.quoteDiscounts as jest.Mock).mockResolvedValue(quote);

      const result = await (service as any).calculatePosPromotionQuote(
        buildDto({ promotion_ids: [7] }),
      );

      const callArg = (promotionEngine.quoteDiscounts as jest.Mock).mock
        .calls[0][0];
      expect(callArg.manual_promotion_ids).toEqual([7]);
      expect(result.total_discount).toBe(10);
      expect(result.order_promotions_snapshot).toEqual([
        { promotion_id: 7, discount_amount: 10 },
      ]);
    });

    it('returns category-scope promotion discount with snapshot ready to persist', async () => {
      const quote = {
        subtotal: 100,
        total_discount: 15,
        promotional_subtotal: 85,
        applied_promotions: [
          {
            promotion_id: 8,
            name: 'Cat promo',
            code: null,
            type: 'percentage',
            scope: 'category',
            value: 15,
            is_auto_apply: false,
            discount_amount: 15,
            applicable_item_ids: [0],
          },
        ],
        items: [],
        order_promotions_snapshot: [{ promotion_id: 8, discount_amount: 15 }],
      };
      (promotionEngine.quoteDiscounts as jest.Mock).mockResolvedValue(quote);

      const result = await (service as any).calculatePosPromotionQuote(
        buildDto({ promotion_ids: [8] }),
      );

      expect(result.total_discount).toBe(15);
      expect(result.order_promotions_snapshot).toEqual([
        { promotion_id: 8, discount_amount: 15 },
      ]);
    });

    it('returns order/general-scope promotion discount with snapshot ready to persist', async () => {
      const quote = {
        subtotal: 100,
        total_discount: 20,
        promotional_subtotal: 80,
        applied_promotions: [
          {
            promotion_id: 9,
            name: 'Order promo',
            code: null,
            type: 'fixed_amount',
            scope: 'order',
            value: 20,
            is_auto_apply: true,
            discount_amount: 20,
            applicable_item_ids: [0],
          },
        ],
        items: [],
        order_promotions_snapshot: [{ promotion_id: 9, discount_amount: 20 }],
      };
      (promotionEngine.quoteDiscounts as jest.Mock).mockResolvedValue(quote);

      const result = await (service as any).calculatePosPromotionQuote(
        buildDto(),
      );

      expect(result.total_discount).toBe(20);
      expect(result.order_promotions_snapshot).toEqual([
        { promotion_id: 9, discount_amount: 20 },
      ]);
    });
  });

  describe('QUI-1435: cobrar una orden guardada con código de promoción', () => {
    const line = { product_id: 10, quantity: 1, unit_price: 100, final_unit_price: 100 };
    const saved = [
      { promotion_id: 7, promotions: { code: 'MARTES10', is_auto_apply: false } },
      { promotion_id: 8, promotions: { code: null, is_auto_apply: false } },
    ];
    let findCategories: jest.Mock;
    beforeEach(() => {
      findCategories = jest.fn().mockResolvedValue([{ product_id: 10, category_id: 9 }]);
      Object.assign((service as any).prisma, {
        order_promotions: { findMany: jest.fn().mockResolvedValue(saved) },
        product_categories: { findMany: findCategories },
      });
      (promotionEngine.quoteDiscounts as jest.Mock).mockResolvedValue({ total_discount: 0 });
    });
    /** Lo que recibe el motor al cobrar la orden 41. */
    const quoted = async (request: Record<string, unknown>) => {
      await (service as any).calculatePosPromotionQuote({ items: [line], ...request }, 41);
      return (promotionEngine.quoteDiscounts as jest.Mock).mock.calls.at(-1)[0];
    };

    it.each([
      ['código quitado', { order_id: 41, coupon_code: null }, [8]],
      ['código cambiado por un cupón', { order_id: 41, coupon_code: 'DIEZ' }, [8]],
      ['código sin mencionar', { order_id: 41 }, [7, 8]],
      ['cuenta de mesa', { coupon_code: null }, [7, 8]],
    ])('%s: conserva las promociones que corresponden', async (_name, request, expected) => {
      expect((await quoted(request)).manual_promotion_ids).toEqual(expected);
    });

    it('completa las categorías que la caja no envía, y respeta las que sí', async () => {
      const asSent = await quoted({ order_id: 41, items: [{ ...line, category_ids: [5] }] });
      expect(asSent.items[0].category_ids).toEqual([5]);
      expect(findCategories).not.toHaveBeenCalled();
      expect((await quoted({ order_id: 41 })).items[0].category_ids).toEqual([9]);
    });

    it('en una venta nueva no gasta la consulta de categorías', async () => {
      await (service as any).calculatePosPromotionQuote({ items: [line] });
      expect(findCategories).not.toHaveBeenCalled();
    });

    it('un código de categoría llega al motor con la categoría de cada producto', async () => {
      (promotionEngine.resolveDiscountCode as jest.Mock).mockResolvedValue({ kind: 'promotion', promotion_id: 7 });
      (promotionEngine.quoteWithPromotionCode as jest.Mock).mockResolvedValue({ quote: { total_discount: 10 } });
      await (service as any).calculatePosPromotionQuote(
        { items: [line], order_id: 41, coupon_code: 'MARTES10' }, 41,
      );
      const [input, promotionId] = (promotionEngine.quoteWithPromotionCode as jest.Mock).mock.calls.at(-1);
      expect(promotionId).toBe(7);
      expect(input.items[0].category_ids).toEqual([9]);
    });
  });

  /**
   * Server-side recalculation of the coupon discount.
   *
   * `calculatePosCouponDiscount` delegates to `CouponsService.validate` and
   * intentionally ignores any `discount_amount` sent by the frontend.
   */
  /**
   * Casilla única de código: un código que no es cupón pero sí promoción se
   * cotiza en el motor de promociones (manual) y no pasa por cupones.
   */
  describe('código de promoción en la casilla de cupón', () => {
    const dto: any = {
      coupon_code: 'MARTES20',
      items: [
        { product_id: 10, quantity: 1, unit_price: 100, final_unit_price: 100 },
      ],
    };

    it('la promoción por código entra al quote y el cupón queda en 0', async () => {
      (promotionEngine.resolveDiscountCode as jest.Mock).mockResolvedValue({
        kind: 'promotion',
        promotion_id: 800,
      });
      const quote = {
        subtotal: 100,
        total_discount: 20,
        promotional_subtotal: 80,
        applied_promotions: [],
        items: [],
        order_promotions_snapshot: [{ promotion_id: 800, discount_amount: 20 }],
      };
      (promotionEngine.quoteWithPromotionCode as jest.Mock).mockResolvedValue({
        quote,
        code_discount: 20,
      });

      const result = await (service as any).calculatePosPromotionQuote(dto);
      expect(promotionEngine.quoteWithPromotionCode).toHaveBeenCalledWith(
        expect.objectContaining({ manual_promotion_ids: [] }),
        800,
      );
      expect(result.order_promotions_snapshot).toEqual([
        { promotion_id: 800, discount_amount: 20 },
      ]);

      const coupon = await (service as any).calculatePosCouponDiscount(dto, 100, 20);
      expect(coupon).toEqual({ coupon_id: null, coupon_code: null, discount_amount: 0 });
      expect(couponsService.validate).not.toHaveBeenCalled();
    });

    it('si el código no aplica hoy, el error llega al cajero (no se cobra distinto)', async () => {
      (promotionEngine.resolveDiscountCode as jest.Mock).mockResolvedValue({
        kind: 'promotion',
        promotion_id: 800,
      });
      const err = Object.assign(new Error('no aplica hoy'), {
        response: { error_code: 'PROMOTION_NOT_TODAY_001' },
      });
      (promotionEngine.quoteWithPromotionCode as jest.Mock).mockRejectedValue(err);
      await expect(
        (service as any).calculatePosPromotionQuote(dto),
      ).rejects.toBe(err);
    });
  });

  describe('calculatePosCouponDiscount (POS server-side recalculation)', () => {
    const baseDto: any = {
      items: [
        {
          product_id: 10,
          quantity: 2,
          unit_price: 50,
          final_unit_price: 50,
          product_name: 'P1',
          total_price: 100,
        },
      ],
    };

    it('returns 0 when no coupon code is provided', async () => {
      const res = await (service as any).calculatePosCouponDiscount(
        baseDto,
        100,
        0,
      );
      expect(res).toEqual({
        coupon_id: null,
        coupon_code: null,
        discount_amount: 0,
      });
      expect(couponsService.validate).not.toHaveBeenCalled();
    });

    it('returns the validated coupon discount when only a coupon applies', async () => {
      (couponsService.validate as jest.Mock).mockResolvedValue({
        valid: true,
        coupon_id: 42,
        code: 'OFF10',
        discount_type: 'PERCENTAGE',
        discount_value: 10,
        discount_amount: 10,
      });

      const res = await (service as any).calculatePosCouponDiscount(
        { ...baseDto, coupon_code: 'OFF10' },
        100,
        0,
      );

      expect(couponsService.validate).toHaveBeenCalledWith(
        expect.objectContaining({
          code: 'OFF10',
          cart_subtotal: 100,
        }),
        { loyalty: expect.objectContaining({ customer_id: null }) },
      );
      expect(res).toEqual({
        coupon_id: 42,
        coupon_code: 'OFF10',
        discount_amount: 10,
      });
    });

    it('passes remaining subtotal (after promotions) to coupon validation when both are stacked', async () => {
      (couponsService.validate as jest.Mock).mockResolvedValue({
        valid: true,
        coupon_id: 42,
        code: 'OFF10',
        discount_type: 'PERCENTAGE',
        discount_value: 10,
        discount_amount: 9,
      });

      const res = await (service as any).calculatePosCouponDiscount(
        { ...baseDto, coupon_code: 'OFF10' },
        100,
        10, // promotions already discounted 10 — remaining = 90
      );

      expect(couponsService.validate).toHaveBeenCalledWith(
        expect.objectContaining({
          code: 'OFF10',
          cart_subtotal: 90,
        }),
        { loyalty: expect.objectContaining({ customer_id: null }) },
      );
      expect(res.discount_amount).toBe(9);
    });

    // QUI-1435: un cupón de un producto descuenta sobre lo que vale su línea.
    it.each([
      ['500 g de $20.000/kg', { quantity: 500, weight: 0.5, final_unit_price: 20000 }, [], 10000],
      ['3.000 mm de $5.000/m', { quantity: 3000, price_unit_quantity: 1000, final_unit_price: 5000 }, [], 15000],
      ['caja ya resuelta por el servidor', { quantity: 2, final_unit_price: 6000 }, [60000], 60000],
    ])('cupón de producto: %s', async (_name, line, resolved, expected) => {
      (couponsService.validate as jest.Mock).mockResolvedValue({ coupon_id: 42, code: 'P', discount_amount: 1 });
      await (service as any).calculatePosCouponDiscount(
        { coupon_code: 'P', items: [{ product_id: 10, ...line }] },
        expected,
        0,
        null,
        resolved,
      );
      const sent = (couponsService.validate as jest.Mock).mock.calls.at(-1)[0];
      expect(sent.items[0].line_total).toBe(expected);
    });

    it('rethrows the coupon validation error (no silent swallow — QUI-783)', async () => {
      // QUI-783 — silently swallowing the coupon validation error made the
      // backend charge the full subtotal even though the UI showed a
      // discounted total, overcharging the customer. The cashier now gets
      // the precise CPN_* error so they can fix or remove the coupon.
      (couponsService.validate as jest.Mock).mockRejectedValue(
        new BadRequestException('Coupon expired'),
      );

      await expect(
        (service as any).calculatePosCouponDiscount(
          { ...baseDto, coupon_code: 'EXPIRED' },
          100,
          0,
        ),
      ).rejects.toThrow(BadRequestException);
    });

    it('rethrows a CPN_* VendixHttpException with its error_code intact', async () => {
      // The cashier-facing message must round-trip the original error_code so
      // the frontend's `parseApiError` can pick the right user-friendly copy
      // from `ERROR_MESSAGES`.
      (couponsService.validate as jest.Mock).mockRejectedValue(
        new VendixHttpException(ErrorCodes.CPN_EXPIRED_001),
      );

      let caught: any;
      try {
        await (service as any).calculatePosCouponDiscount(
          { ...baseDto, coupon_code: 'OFF10' },
          100,
          0,
        );
      } catch (e) {
        caught = e;
      }
      expect(caught).toBeInstanceOf(VendixHttpException);
      expect(caught.errorCode).toBe('CPN_EXPIRED_001');
    });

    it('wraps unexpected non-CPN errors as BadRequest (does not silently swallow)', async () => {
      // Non-domain errors (e.g., DB outage, programmer mistake) must still
      // fail loud rather than silently returning discount_amount=0.
      (couponsService.validate as jest.Mock).mockRejectedValue(
        new Error('connection reset'),
      );

      await expect(
        (service as any).calculatePosCouponDiscount(
          { ...baseDto, coupon_code: 'OFF10' },
          100,
          0,
        ),
      ).rejects.toThrow(BadRequestException);
    });

    it('falls back to coupon_id lookup when coupon_code is missing (QUI-783 round 2)', async () => {
      // The POS frontend sends `coupon_id` but the cart state never
      // populates `coupon_code`. Without this fallback the server
      // returned discount_amount=0 and the cash validation rejected the
      // cashier's amountReceived even though the UI showed the discount.
      (prisma.coupons.findFirst as jest.Mock).mockResolvedValue({
        code: 'OFF10',
      });
      (couponsService.validate as jest.Mock).mockResolvedValue({
        valid: true,
        coupon_id: 42,
        code: 'OFF10',
        discount_type: 'PERCENTAGE',
        discount_value: 10,
        discount_amount: 10,
      });

      const res = await (service as any).calculatePosCouponDiscount(
        { ...baseDto, coupon_id: 42 }, // NO coupon_code
        100,
        0,
      );

      expect(prisma.coupons.findFirst).toHaveBeenCalledWith({
        where: { id: 42, is_active: true },
        select: { code: true },
      });
      expect(couponsService.validate).toHaveBeenCalledWith(
        expect.objectContaining({ code: 'OFF10' }),
        { loyalty: expect.objectContaining({ customer_id: null }) },
      );
      expect(res.discount_amount).toBe(10);
    });

    it('returns 0 when only an inactive coupon_id is provided', async () => {
      // The id resolves to nothing (deleted / inactive) → fall through to
      // the no-coupon path, NOT throw. The cashier's UI showed a discount
      // for a coupon that no longer exists; the safe behavior is to charge
      // full price rather than error out.
      (prisma.coupons.findFirst as jest.Mock).mockResolvedValue(null);

      const res = await (service as any).calculatePosCouponDiscount(
        { ...baseDto, coupon_id: 9999 },
        100,
        0,
      );

      expect(res).toEqual({
        coupon_id: null,
        coupon_code: null,
        discount_amount: 0,
      });
      expect(couponsService.validate).not.toHaveBeenCalled();
    });

    it('QUI-650 regla 1: cobrar una orden existente cuyo cupón se desactivó no bloquea y conserva el descuento', async () => {
      (prisma.orders.findFirst as jest.Mock).mockResolvedValue({ coupon_id: 42 });
      (couponsService.validate as jest.Mock).mockImplementation(
        async (_dto: any, opts?: any) => {
          if (!opts?.keepInactiveUsedByOrder) {
            throw new VendixHttpException(ErrorCodes.CPN_FIND_001);
          }
          return {
            valid: true, coupon_id: 42, code: 'OFF10',
            discount_type: 'PERCENTAGE', discount_value: 10,
            discount_amount: 10, kept_inactive: true,
          };
        },
      );

      const res = await (service as any).calculatePosCouponDiscount(
        { ...baseDto, coupon_code: 'OFF10' },
        100,
        0,
        77,
      );

      expect(couponsService.validate).toHaveBeenCalledWith(
        expect.objectContaining({ code: 'OFF10' }),
        {
          excludeOrderId: 77, orderCouponId: 42, keepInactiveUsedByOrder: true,
          loyalty: expect.objectContaining({ customer_id: null }),
        },
      );
      expect(res).toEqual({
        coupon_id: 42, coupon_code: 'OFF10', discount_amount: 10, kept_inactive: true,
      });
    });

    it('QUI-650 regla 1: con solo coupon_id, el cupón desactivado de la orden se resuelve por su id', async () => {
      (prisma.orders.findFirst as jest.Mock).mockResolvedValue({ coupon_id: 42 });
      (prisma.coupons.findFirst as jest.Mock).mockImplementation(
        async ({ where }: any) => (where.is_active ? null : { code: 'OFF10' }),
      );
      (couponsService.validate as jest.Mock).mockResolvedValue({
        valid: true, coupon_id: 42, code: 'OFF10', discount_amount: 10, kept_inactive: true,
      });

      const res = await (service as any).calculatePosCouponDiscount(
        { ...baseDto, coupon_id: 42 },
        100,
        0,
        77,
      );

      expect(res.discount_amount).toBe(10);
      expect(res.kept_inactive).toBe(true);
    });

    it('QUI-650 regla 4: venta nueva (sin orden existente) con cupón desactivado sigue bloqueando', async () => {
      (couponsService.validate as jest.Mock).mockRejectedValue(
        new VendixHttpException(ErrorCodes.CPN_FIND_001),
      );
      await expect(
        (service as any).calculatePosCouponDiscount(
          { ...baseDto, coupon_code: 'OFF10' },
          100,
          0,
        ),
      ).rejects.toMatchObject({ errorCode: 'CPN_FIND_001' });
      expect(prisma.orders.findFirst).not.toHaveBeenCalled();
    });
  });

  // ------------------------------------------------------------------
  // CP-POS-CREAR-EDITAR-COBRAR-001 — G.1
  //
  // Invariantes B.1 (customer gate) y B.2 (draft ≠ payment). Ambos gates
  // corren ANTES de `$transaction`, así que la prueba de "cero escrituras"
  // es exactamente: `prisma.$transaction` nunca fue invocada. No hay orden,
  // ni pago, ni fila de cupón, ni evento, porque nada de eso ocurre fuera
  // de la transacción.
  //
  // El caso positivo no simula la venta entera (eso sería un test frágil de
  // 300 líneas de mocks): corta con un sentinel justo después de los gates y
  // asserta que (a) el gate NO disparó, (b) se consultó la membresía del
  // cliente en ESTE store y (c) ni el gateway de pago ni el registro de uso
  // del cupón fueron llamados en el camino de draft.
  // ------------------------------------------------------------------
  describe('processPosPayment — customer gate y draft/payment invariant (B.1/B.2)', () => {
    const STOP_AFTER_GATES = 'stop-after-pos-gates';
    const CONTEXT_STORE_ID = 1;

    let contextSpy: jest.SpyInstance;

    const posUser: any = {
      id: 1,
      email: 'cajero@example.com',
      organization_id: 1,
      roles: ['super_admin'],
    };

    const buildDto = (overrides: any = {}): any => ({
      store_id: CONTEXT_STORE_ID,
      currency: 'COP',
      items: [{ product_id: 1, quantity: 1, unit_price: 1000 }],
      payments: [],
      total_amount: 1000,
      ...overrides,
    });

    const arrange = (settings: any) => {
      contextSpy = jest
        .spyOn(RequestContextService, 'getContext')
        .mockReturnValue({
          store_id: CONTEXT_STORE_ID,
          organization_id: 1,
        } as any);

      (
        module_settings_getSettings() as jest.Mock
      ).mockResolvedValue(settings);

      // Si algún gate dejara pasar la petición, la transacción se abriría.
      // El sentinel hace visible ese cruce en lugar de fallar en un mock
      // profundo e inescrutable.
      (prisma as any).$transaction = jest.fn(async () => {
        throw new Error(STOP_AFTER_GATES);
      });
    };

    // `settingsService` no está expuesto como variable del suite; se resuelve
    // desde la instancia del servicio para no reestructurar el módulo de test.
    const module_settings_getSettings = () =>
      (service as any).settingsService.getSettings;

    afterEach(() => {
      contextSpy?.mockRestore();
    });

    it('rechaza con 422 un Insumo (Leche Entera) antes de abrir la venta', async () => {
      arrange({ checkout: { require_customer_data: false } });
      (prisma as any).products.findMany.mockResolvedValueOnce([
        { id: 1, name: 'Leche Entera 1L', usage_nature: 'sale', is_ingredient: true, is_sellable: false },
      ]);
      const error = await service.processPosPayment(buildDto(), posUser).catch((failure) => failure);

      expect(error).toBeInstanceOf(VendixHttpException);
      expect(error.getStatus()).toBe(422);
      expect(error.errorCode).toBe(ErrorCodes.PROD_NATURE_NOT_SELLABLE.code);
      expect(error.message).toBe('"Leche Entera 1L" es un producto de Insumo y no se puede vender.');
      expect((prisma as any).$transaction).not.toHaveBeenCalled();
    });

    it.each([
      { delivery_type: 'home_delivery' },
      { shipping_address_snapshot: { city: 'Bogotá' } },
      { delivery_type: 'direct_delivery', shipping_address_id: 88 },
    ])('rechaza envío declarado sin método antes de crear orden o pago: %j', async (shippingFields) => {
      arrange({ checkout: { require_customer_data: false } });
      const error = await service.processPosPayment(
        buildDto({ ...shippingFields, is_draft: true }), posUser,
      ).catch((failure) => failure);

      expect(error).toBeInstanceOf(VendixHttpException);
      expect(error.errorCode).toBe(ErrorCodes.ORD_SHIP_REQUIRED_FOR_FLOW_001.code);
      expect((prisma as any).$transaction).not.toHaveBeenCalled();
    });

    it.each([
      {},
      { delivery_type: 'direct_delivery' },
      { delivery_type: 'pickup', shipping_address_id: 88 },
      { delivery_type: 'dine_in' },
      { delivery_type: 'home_delivery', shipping_method_id: 12 },
    ])('conserva el carril válido sin bloquearlo: %j', async (shippingFields) => {
      arrange({ checkout: { require_customer_data: false } });
      await expect(service.processPosPayment(
        buildDto({ ...shippingFields, is_draft: true }), posUser,
      )).rejects.toThrow(STOP_AFTER_GATES);
      expect((prisma as any).$transaction).toHaveBeenCalledTimes(1);
    });

    it('acepta la creación con cliente válido: pasa los gates, no cobra y no consume cupón', async () => {
      arrange({ checkout: { require_customer_data: true } });
      (prisma.store_users.findFirst as jest.Mock) = jest
        .fn()
        .mockResolvedValue({ user_id: 77 });

      await expect(
        service.processPosPayment(
          buildDto({
            customer_id: 77,
            coupon_code: 'DESCUENTO10',
            is_draft: true,
            requires_payment: false,
          }),
          posUser,
        ),
      ).rejects.toThrow(STOP_AFTER_GATES);

      // El gate consultó la membresía del cliente EN ESTE STORE.
      expect(prisma.store_users.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { store_id: CONTEXT_STORE_ID, user_id: 77 },
        }),
      );

      // Ni cobro ni consumo de cupón en el camino de draft.
      expect(paymentGateway.processPayment).not.toHaveBeenCalled();
      expect((couponsService as any).registerUse).not.toHaveBeenCalled();
    });

    it('rechaza con POS_CUSTOMER_REQUIRED_001 y no abre transacción cuando falta el cliente', async () => {
      arrange({ checkout: { require_customer_data: true } });

      let caught: any = null;
      try {
        await service.processPosPayment(
          buildDto({ is_draft: true, requires_payment: false }),
          posUser,
        );
      } catch (err) {
        caught = err;
      }

      expect(caught).toBeInstanceOf(VendixHttpException);
      expect(caught.errorCode).toBe(
        ErrorCodes.POS_CUSTOMER_REQUIRED_001.code,
      );
      // Cero escrituras: sin transacción no hay orden, ni pago, ni cupón.
      expect((prisma as any).$transaction).not.toHaveBeenCalled();
      expect(paymentGateway.processPayment).not.toHaveBeenCalled();
    });

    it('rechaza con POS_CUSTOMER_REQUIRED_001 cuando el cliente no pertenece al store', async () => {
      arrange({ checkout: { require_customer_data: true } });
      (prisma.store_users.findFirst as jest.Mock) = jest
        .fn()
        .mockResolvedValue(null);

      let caught: any = null;
      try {
        await service.processPosPayment(
          buildDto({ customer_id: 4242, is_draft: true, requires_payment: false }),
          posUser,
        );
      } catch (err) {
        caught = err;
      }

      expect(caught).toBeInstanceOf(VendixHttpException);
      expect(caught.errorCode).toBe(
        ErrorCodes.POS_CUSTOMER_REQUIRED_001.code,
      );
      expect((prisma as any).$transaction).not.toHaveBeenCalled();
    });

    it('rechaza con POS_DRAFT_REQUIRES_PAYMENT_001 la combinación is_draft + requires_payment', async () => {
      arrange({ checkout: { require_customer_data: true } });
      (prisma.store_users.findFirst as jest.Mock) = jest
        .fn()
        .mockResolvedValue({ user_id: 77 });

      let caught: any = null;
      try {
        await service.processPosPayment(
          buildDto({ customer_id: 77, is_draft: true, requires_payment: true }),
          posUser,
        );
      } catch (err) {
        caught = err;
      }

      expect(caught).toBeInstanceOf(VendixHttpException);
      expect(caught.errorCode).toBe(
        ErrorCodes.POS_DRAFT_REQUIRES_PAYMENT_001.code,
      );
      // El conflicto se detecta ANTES del gate de cliente y de la transacción.
      expect((prisma as any).$transaction).not.toHaveBeenCalled();
      expect(paymentGateway.processPayment).not.toHaveBeenCalled();
    });

    it('un draft con cupón válido no registra uso ni incrementa el contador', async () => {
      arrange({ checkout: { require_customer_data: true } });
      (prisma.store_users.findFirst as jest.Mock) = jest
        .fn()
        .mockResolvedValue({ user_id: 77 });
      (couponsService.validate as jest.Mock).mockResolvedValue({
        valid: true,
        coupon_id: 9,
        code: 'DESCUENTO10',
        discount_amount: 100,
      });

      await expect(
        service.processPosPayment(
          buildDto({
            customer_id: 77,
            coupon_code: 'DESCUENTO10',
            is_draft: true,
            requires_payment: false,
          }),
          posUser,
        ),
      ).rejects.toThrow(STOP_AFTER_GATES);

      // `coupon_uses` / `coupons.current_uses` sólo se tocan dentro de la
      // transacción de cobro; el draft no llega allí y no registra uso.
      expect((couponsService as any).registerUse).not.toHaveBeenCalled();
    });
  });

  /**
   * Gate único de caja en `processPosPayment`: guardar un borrador
   * (`is_draft=true`, `requires_payment!==true`) no recibe dinero y no exige
   * caja; ventas, crédito y envío sí. La lógica del helper
   * (`enabled && require_session_for_sales` + sesión propia) se prueba en
   * `sessions.service.spec.ts`; aquí se prueba CUÁNDO se invoca.
   */
  describe('processPosPayment — borrador sin caja vs venta con gate (CASH_SESSION_REQUIRED_001)', () => {
    const STOP_AFTER_GATE = 'stop-after-cash-gate';
    const CONTEXT_STORE_ID = 1;

    let contextSpy: jest.SpyInstance;

    const posUser: any = {
      id: 7,
      email: 'auxiliar@example.com',
      organization_id: 1,
      roles: ['super_admin'],
    };

    const buildDto = (overrides: any = {}): any => ({
      store_id: CONTEXT_STORE_ID,
      currency: 'COP',
      items: [{ product_id: 1, quantity: 1, unit_price: 1000 }],
      payments: [],
      total_amount: 1000,
      ...overrides,
    });

    const arrange = () => {
      contextSpy = jest
        .spyOn(RequestContextService, 'getContext')
        .mockReturnValue({
          store_id: CONTEXT_STORE_ID,
          organization_id: 1,
        } as any);

      // Si el gate deja pasar, la transacción se abre: el sentinel hace
      // visible ese cruce sin ejecutar el cobro real.
      (prisma as any).$transaction = jest.fn(async () => {
        throw new Error(STOP_AFTER_GATE);
      });
    };

    afterEach(() => {
      contextSpy?.mockRestore();
    });

    it('borrador puro sin caja: NO invoca el gate y llega a la transacción', async () => {
      arrange();

      await expect(
        service.processPosPayment(buildDto({ is_draft: true }), posUser),
      ).rejects.toThrow(STOP_AFTER_GATE);

      expect((prisma as any).$transaction).toHaveBeenCalledTimes(1);
      expect(sessionsService.assertSessionForSales).not.toHaveBeenCalled();
    });

    it('venta sin caja: invoca el gate con user.id y propaga CASH_SESSION_REQUIRED_001 sin abrir transacción', async () => {
      arrange();
      (sessionsService.assertSessionForSales as jest.Mock).mockRejectedValueOnce(
        new VendixHttpException(ErrorCodes.CASH_SESSION_REQUIRED_001),
      );

      const error = await service
        .processPosPayment(buildDto({}), posUser)
        .catch((failure) => failure);

      expect(error).toBeInstanceOf(VendixHttpException);
      expect(error.errorCode).toBe(
        ErrorCodes.CASH_SESSION_REQUIRED_001.code,
      );
      expect(sessionsService.assertSessionForSales).toHaveBeenCalledWith(
        posUser.id,
        expect.anything(),
      );
      expect(sessionsService.assertSessionForSales).toHaveBeenCalledTimes(1);
      expect((prisma as any).$transaction).not.toHaveBeenCalled();
    });

    it('venta con caja: el gate resuelve y el cobro continúa a la transacción', async () => {
      arrange();

      await expect(
        service.processPosPayment(buildDto({}), posUser),
      ).rejects.toThrow(STOP_AFTER_GATE);

      expect(sessionsService.assertSessionForSales).toHaveBeenCalledWith(
        posUser.id,
        expect.anything(),
      );
      expect((prisma as any).$transaction).toHaveBeenCalledTimes(1);
    });

    it('borrador + requires_payment mantiene POS_DRAFT_REQUIRES_PAYMENT_001 aunque falte la caja', async () => {
      arrange();
      // El gate rechazaría, pero el invariante B.2 corre primero: el payload
      // contradictorio es un bug del cliente, no un problema de caja.
      (sessionsService.assertSessionForSales as jest.Mock).mockRejectedValueOnce(
        new VendixHttpException(ErrorCodes.CASH_SESSION_REQUIRED_001),
      );

      const error = await service
        .processPosPayment(
          buildDto({ is_draft: true, requires_payment: true }),
          posUser,
        )
        .catch((failure) => failure);

      expect(error).toBeInstanceOf(VendixHttpException);
      expect(error.errorCode).toBe(
        ErrorCodes.POS_DRAFT_REQUIRES_PAYMENT_001.code,
      );
      expect(sessionsService.assertSessionForSales).not.toHaveBeenCalled();
      expect((prisma as any).$transaction).not.toHaveBeenCalled();
    });
  });

  describe('createOrUpdateOrderFromPos — adopted order', () => {
    const user = { id: 1, roles: ['super_admin'] };
    const item = {
      item_type: 'custom', product_name: 'Artículo', quantity: 1,
      unit_price: 1000, total_price: 1000,
    };
    const dto = (overrides: Record<string, unknown> = {}) => ({
      store_id: 1, order_id: 41, currency: 'COP', items: [item],
      requires_payment: true, ...overrides,
    });
    const order = {
      id: 41, order_number: 'POS-41', state: 'draft',
      subtotal_amount: 1000, tax_amount: 0,
    };
    const tx = (found: any = order, paid: any = null, openTable: any = null) => ({
      $queryRaw: jest.fn().mockResolvedValue([]),
      // Hotfix asignar mesa: ¿la orden adoptada pasó a una mesa abierta?
      table_sessions: { findFirst: jest.fn().mockResolvedValue(openTable) },
      // QUI-999: non-restaurant store, so the resolver yields no decision.
      stores: { findUnique: jest.fn().mockResolvedValue({ industries: [] }) },
      orders: {
        findFirst: jest.fn().mockResolvedValue(found),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        update: jest.fn().mockResolvedValue({
          ...order, state: 'created', store_id: 1, grand_total: 1000,
          order_items: [], stores: { id: 1 },
        }),
        create: jest.fn(),
      },
      payments: { findFirst: jest.fn().mockResolvedValue(paid) },
      refunds: { findFirst: jest.fn().mockResolvedValue(null) },
      bookings: { updateMany: jest.fn() },
      order_items: {
        findMany: jest.fn().mockResolvedValue([]),
        update: jest.fn().mockResolvedValue({}),
      },
      order_item_taxes: { update: jest.fn().mockResolvedValue({}) },
      // El cobro de una orden adoptada exige que sus adiciones ya estén
      // agendadas (`assertAdoptedOptionsScheduled`); sin adiciones, 0.
      order_item_options: { count: jest.fn().mockResolvedValue(0) },
    });

    afterEach(() => jest.restoreAllMocks());

    it('rejects another store as not found without probing payments or creating an order', async () => {
      const client = tx(null);
      let caught: any;
      try {
        await (service as any).createOrUpdateOrderFromPos(client, dto(), user);
      } catch (error) { caught = error; }

      expect(caught).toBeInstanceOf(VendixHttpException);
      expect(caught.errorCode).toBe(ErrorCodes.ORD_FIND_001.code);
      expect(client.orders.findFirst).toHaveBeenCalledWith(expect.objectContaining({
        where: { id: 41, store_id: 1 },
      }));
      expect(client.payments.findFirst).not.toHaveBeenCalled();
      expect(client.orders.create).not.toHaveBeenCalled();
    });

    it('hotfix asignar mesa: toma el lock del ciclo de vida antes de leer la orden', async () => {
      const client = tx(null);
      await (service as any).createOrUpdateOrderFromPos(client, dto(), user).catch(() => null);
      expect(client.$queryRaw).toHaveBeenCalled();
      expect(client.$queryRaw.mock.calls[0][0].join('?')).toContain('FOR UPDATE');
      expect(client.$queryRaw.mock.invocationCallOrder[0]).toBeLessThan(
        client.orders.findFirst.mock.invocationCallOrder[0],
      );
    });

    it('hotfix asignar mesa: un carrito viejo con envío no cobra una orden que ya pasó a mesa', async () => {
      const client = tx(order, null, { id: 300 });
      let caught: any;
      try {
        await (service as any).createOrUpdateOrderFromPos(
          client, dto({ shipping_cost: 6000 }), user,
        );
      } catch (error) { caught = error; }

      expect(caught).toBeInstanceOf(VendixHttpException);
      expect(caught.errorCode).toBe(ErrorCodes.POS_DRAFT_DUPLICATE_ORDER_001.code);
      expect(caught.message).toContain('pasó a una mesa');
      expect(client.table_sessions.findFirst).toHaveBeenCalledWith({
        where: { order_id: 41, store_id: 1, closed_at: null },
        select: { id: true },
      });
      expect(client.orders.update).not.toHaveBeenCalled();
      expect(client.orders.create).not.toHaveBeenCalled();
    });

    describe('QUI-1089: servicio agendado que viaja con la venta', () => {
      const booking = { date: '2030-01-10', start_time: '10:00', end_time: '11:00', station_id: 7 };
      const serviceItem = { ...item, item_type: 'product', product_id: 10 };
      beforeEach(() => {
        (service as any).orderLineBookings = new OrderLineBookingsService({} as any, {} as any, {} as any);
      });
      afterEach(() => {
        delete (service as any).orderLineBookings;
      });

      it('una orden adoptada no acepta reservas al cobrar: rechaza sin crear ni ligar nada', async () => {
        const client = tx();
        await expect(
          (service as any).createOrUpdateOrderFromPos(client, dto({ items: [{ ...serviceItem, booking }] }), user),
        ).rejects.toMatchObject({ errorCode: 'POS_BOOKING_ADOPTED_ORDER' });
        expect(client.orders.create).not.toHaveBeenCalled();
        expect(client.orders.update).not.toHaveBeenCalled();
        expect(client.bookings.updateMany).not.toHaveBeenCalled();
      });

      it('una venta nueva con servicio agendado y sin cliente se rechaza antes de crear la orden', async () => {
        const client = tx();
        await expect(
          (service as any).createOrUpdateOrderFromPos(
            client,
            dto({ order_id: undefined, items: [{ ...serviceItem, booking }] }),
            user,
          ),
        ).rejects.toMatchObject({ errorCode: 'POS_BOOKING_REQUIRES_CUSTOMER' });
        expect(client.orders.create).not.toHaveBeenCalled();
      });

      it('un servicio agendado sin hora de fin se rechaza antes de crear la orden', async () => {
        const client = tx();
        await expect(
          (service as any).createOrUpdateOrderFromPos(
            client,
            dto({ order_id: undefined, customer_id: 9, items: [{ ...serviceItem, booking: { ...booking, end_time: undefined } }] }),
            user,
          ),
        ).rejects.toMatchObject({ errorCode: 'POS_BOOKING_INVALID' });
        expect(client.orders.create).not.toHaveBeenCalled();
      });
    });

    it('rejects an order with an active financial split with SPLIT_ACCOUNT_LOCKED before claiming it', async () => {
      const client = tx({ ...order, active_financial_split_id: 8 });
      let caught: any;
      try {
        await (service as any).createOrUpdateOrderFromPos(client, dto(), user);
      } catch (error) { caught = error; }

      expect(caught).toBeInstanceOf(VendixHttpException);
      expect(caught.errorCode).toBe('SPLIT_ACCOUNT_LOCKED');
      expect(caught.getStatus()).toBe(409);
      expect(client.orders.updateMany).not.toHaveBeenCalled();
      expect(client.payments.findFirst).not.toHaveBeenCalled();
    });

    it('processPosPaymentTransaction rejects with SPLIT_ACCOUNT_LOCKED when the loaded order has a split', async () => {
      const client: any = { payments: { create: jest.fn() } };
      let caught: any;
      try {
        await (service as any).processPosPaymentTransaction(
          client,
          { id: 41, grand_total: 1000, active_financial_split_id: 8 },
          { store_id: 1, currency: 'COP', payments: [{ store_payment_method_id: 1, amount: 1000 }] },
        );
      } catch (error) { caught = error; }

      expect(caught).toBeInstanceOf(VendixHttpException);
      expect(caught.errorCode).toBe('SPLIT_ACCOUNT_LOCKED');
      expect(client.payments.create).not.toHaveBeenCalled();
    });

    it.each(['succeeded', 'captured'])('rejects an already %s payment with typed 409 and order number', async (state) => {
      const client = tx(order, { id: 9, state });
      let caught: any;
      try {
        await (service as any).createOrUpdateOrderFromPos(client, dto(), user);
      } catch (error) { caught = error; }

      expect(caught).toBeInstanceOf(VendixHttpException);
      expect(caught.errorCode).toBe(ErrorCodes.POS_DRAFT_DUPLICATE_ORDER_001.code);
      expect(caught.getStatus()).toBe(409);
      expect(caught.message).toContain('POS-41');
      expect(client.payments.findFirst).toHaveBeenCalledWith(expect.objectContaining({
        where: { order_id: 41, state: { in: ['succeeded', 'captured', 'partially_refunded'] } },
      }));
      expect(client.orders.create).not.toHaveBeenCalled();
    });

    describe('un abono devuelto en parte: la tienda todavía tiene dinero de la orden', () => {
      /** La orden con estos pagos guardados: `findFirst` respeta el filtro de estado. */
      const withPayments = (...states: string[]) => {
        const client = tx({ ...order, state: 'created' });
        const rows = states.map((state, index) => ({ id: 9 + index, state }));
        client.payments.findFirst.mockImplementation(async ({ where }: any) =>
          rows.find((row) => where.state.in.includes(row.state)) ?? null);
        jest.spyOn(service as any, 'orderHasSerializedItems').mockResolvedValue(false);
        jest.spyOn(service as any, 'buildPosOrderItem').mockResolvedValue({
          product_name: 'Artículo', quantity: 1, total_price: 1000, tax_amount_item: 0,
        });
        jest.spyOn(service as any, 'calculatePosPromotionQuote').mockResolvedValue({
          total_discount: 0, order_promotions_snapshot: [], applied_promotions: [],
        });
        jest.spyOn(service as any, 'calculatePosCouponDiscount').mockResolvedValue({
          coupon_id: null, coupon_code: null, discount_amount: 0,
        });
        return client;
      };
      const SALES: Array<[string, Record<string, unknown>]> = [
        ['de contado', { requires_payment: true }],
        ['a crédito', { requires_payment: false, payment_form: '2' }],
      ];

      it.each(SALES)('%s: no se cobra completa, responde como una orden con un pago', async (_name, sale) => {
        const client = withPayments('partially_refunded', 'cancelled');
        const error = await (service as any)
          .createOrUpdateOrderFromPos(client, dto(sale), user)
          .catch((failure: unknown) => failure);

        expect(error).toBeInstanceOf(VendixHttpException);
        expect(error.errorCode).toBe(ErrorCodes.POS_DRAFT_DUPLICATE_ORDER_001.code);
        expect(error.message).toContain('La orden POS-41 ya tiene un pago registrado');
        expect(client.orders.update).not.toHaveBeenCalled();
      });

      it.each(
        [[], ['refunded'], ['pending'], ['failed'], ['cancelled']].flatMap((states) =>
          SALES.map(([name, sale]) => [states.join() || 'sin pagos', name, states, sale] as const)),
      )('%s, %s: se cobra igual que antes', async (_label, _name, states, sale) => {
        const client = withPayments(...states);
        const result = await (service as any).createOrUpdateOrderFromPos(client, dto(sale), user);
        expect(result.order.id).toBe(41);
        expect(client.orders.update).toHaveBeenCalled();
      });

      describe('abono devuelto completo', () => {
        /** `findFirst` respeta la orden, el estado y lo que se eligió. */
        const withRefund = (state: string, order_effect: string | null) => {
          const client = withPayments('refunded');
          const row: Record<string, unknown> = { id: 7, order_id: 41, state, order_effect };
          client.refunds.findFirst.mockImplementation(async ({ where }: any) =>
            Object.entries(where).every(([key, value]) => row[key] === value) ? row : null);
          return client;
        };

        it.each(SALES)('como descuento, %s: no se cobra sin el descuento, manda a la orden', async (_name, sale) => {
          const client = withRefund('completed', 'discount');
          const error = await (service as any)
            .createOrUpdateOrderFromPos(client, dto(sale), user)
            .catch((failure: unknown) => failure);

          expect(error).toBeInstanceOf(VendixHttpException);
          expect(error.errorCode).toBe(ErrorCodes.POS_DRAFT_DUPLICATE_ORDER_001.code);
          expect(error.message).toBe(
            'La orden POS-41 tiene un descuento por una devolución. Cobra lo que falta desde el detalle de la orden.',
          );
          expect(client.orders.update).not.toHaveBeenCalled();
        });

        it.each(
          ([
            ['lo sigue debiendo', 'completed', 'owed'],
            ['anticipo o devolución sin elegir', 'completed', null],
            ['descuento pendiente', 'processing', 'discount'],
            ['descuento fallido', 'failed', 'discount'],
          ] as const).flatMap(([label, state, effect]) =>
            SALES.map(([name, sale]) => [label, name, state, effect, sale] as const)),
        )('%s, %s: se cobra igual que antes', async (_label, _name, state, effect, sale) => {
          const client = withRefund(state, effect);
          const result = await (service as any).createOrUpdateOrderFromPos(client, dto(sale), user);
          expect(result.order.id).toBe(41);
          expect(client.orders.update).toHaveBeenCalled();
        });

        it('una cuenta de mesa sigue por su propio cobro', async () => {
          const client = withRefund('completed', 'discount');
          const table = jest.spyOn(service as any, 'applyPosPaymentToTableSession')
            .mockResolvedValue({ order: { id: 41 } });
          await (service as any).createOrUpdateOrderFromPos(client, dto({ table_session_id: 107 }), user);
          expect(table).toHaveBeenCalledTimes(1);
          expect(client.refunds.findFirst).not.toHaveBeenCalled();
        });
      });
    });

    it('rejects a non-chargeable order state before writing a payment', async () => {
      const client = tx({ ...order, state: 'finished' });
      let caught: any;
      try {
        await (service as any).createOrUpdateOrderFromPos(client, dto(), user);
      } catch (error) { caught = error; }

      expect(caught.errorCode).toBe(ErrorCodes.POS_DRAFT_DUPLICATE_ORDER_001.code);
      expect(caught.message).toContain('POS-41');
      expect(client.orders.updateMany).not.toHaveBeenCalled();
      expect(client.payments.findFirst).not.toHaveBeenCalled();
    });

    it('rejects a stale row claim instead of creating a second order', async () => {
      const client = tx();
      client.orders.updateMany.mockResolvedValue({ count: 0 });
      let caught: any;
      try {
        await (service as any).createOrUpdateOrderFromPos(client, dto(), user);
      } catch (error) { caught = error; }

      expect(caught.errorCode).toBe(ErrorCodes.POS_DRAFT_DUPLICATE_ORDER_001.code);
      expect(client.payments.findFirst).not.toHaveBeenCalled();
      expect(client.orders.create).not.toHaveBeenCalled();
    });

    it('updates the adopted order header and never creates another order', async () => {
      const client = tx();
      jest.spyOn(service as any, 'orderHasSerializedItems').mockResolvedValue(false);
      jest.spyOn(service as any, 'buildPosOrderItem').mockResolvedValue({
        // Stale checkout snapshot must not replace persisted adopted items.
        product_name: 'Artículo', quantity: 1, total_price: 2000,
        tax_amount_item: 0,
      });
      jest.spyOn(service as any, 'calculatePosPromotionQuote').mockResolvedValue({
        total_discount: 0, order_promotions_snapshot: [], applied_promotions: [],
      });
      jest.spyOn(service as any, 'calculatePosCouponDiscount').mockResolvedValue({
        coupon_id: null, coupon_code: null, discount_amount: 0,
      });

      const result = await (service as any).createOrUpdateOrderFromPos(
        client, dto({ shipping_cost: 500 }), user,
      );

      expect(result.order.id).toBe(41);
      expect(client.orders.create).not.toHaveBeenCalled();
      expect(client.orders.update).toHaveBeenCalledWith(expect.objectContaining({
        where: { id: 41, store_id: 1 },
        data: expect.objectContaining({
          state: 'created', subtotal_amount: 1000,
          shipping_cost: 500, grand_total: 1500,
        }),
      }));
      expect(client.orders.update.mock.calls[0][0].data.order_items).toBeUndefined();
      // Sin mencionar el código, la orden conserva el suyo.
      expect(client.orders.update.mock.calls[0][0].data.coupon_code).toBeUndefined();

      // QUI-1435 — cobrada sin código, tampoco lo deja escrito.
      await (service as any).createOrUpdateOrderFromPos(client, dto({ coupon_code: null }), user);
      expect(client.orders.update.mock.calls.at(-1)[0].data).toMatchObject({ coupon_id: null, coupon_code: null });
    });

    it('QUI-650 regla 1: el cobro de la orden POS adoptada cotiza el cupón como cupón YA aplicado a esa orden', async () => {
      const client = tx();
      jest.spyOn(service as any, 'orderHasSerializedItems').mockResolvedValue(false);
      jest.spyOn(service as any, 'buildPosOrderItem').mockResolvedValue({
        product_name: 'Artículo', quantity: 1, total_price: 1000, tax_amount_item: 0,
      });
      jest.spyOn(service as any, 'calculatePosPromotionQuote').mockResolvedValue({
        total_discount: 0, order_promotions_snapshot: [], applied_promotions: [],
      });
      const coupon = jest.spyOn(service as any, 'calculatePosCouponDiscount').mockResolvedValue({
        coupon_id: 42, coupon_code: 'OFF10', discount_amount: 100, kept_inactive: true,
      });

      await (service as any).createOrUpdateOrderFromPos(
        client, dto({ coupon_code: 'OFF10' }), user,
      );

      // 4.º argumento = id de la orden existente: habilita conservar su cupón
      // aunque se haya desactivado después de aplicarse.
      expect(coupon).toHaveBeenCalledWith(expect.anything(), 1000, 0, 41, expect.any(Array), expect.any(Array));
    });

    describe('QUI-1519: la orden guardada tiene un pago avisado', () => {
      const report = {
        id: 61, state: 'pending', amount: 1000, store_payment_method_id: 2,
        gateway_response: { reported_payment: { source: 'staff', by_user_id: 9, by_name: 'M', at: 'x' } },
      };
      const arrange = () => {
        jest.spyOn(service as any, 'orderHasSerializedItems').mockResolvedValue(false);
        jest.spyOn(service as any, 'buildPosOrderItem').mockResolvedValue({
          product_name: 'Artículo', quantity: 1, total_price: 1000, tax_amount_item: 0,
        });
        jest.spyOn(service as any, 'calculatePosPromotionQuote').mockResolvedValue({
          total_discount: 0, order_promotions_snapshot: [], applied_promotions: [],
        });
        jest.spyOn(service as any, 'calculatePosCouponDiscount').mockResolvedValue({
          coupon_id: null, coupon_code: null, discount_amount: 0,
        });
        return tx({ ...order, payments: [report, { ...report, id: 62, gateway_response: {} }] });
      };
      const as = (permissions: string[], client: any) =>
        RequestContextService.runIsolated(
          { store_id: 1, organization_id: 1, user_id: 5, roles: ['waiter'], permissions } as any,
          () => (service as any).createOrUpdateOrderFromPos(client, dto(), user),
        );

      it('caja la cobra y el aviso queda para cerrarse con ese cobro', async () => {
        const result = await as(['store:cash_registers:movements'], arrange());
        expect(result.reportedPayments.map((payment: any) => payment.id)).toEqual([61]);
      });

      it('avisar no da permiso de cobro', async () => {
        const client = arrange();
        await expect(as([], client)).rejects.toMatchObject({ errorCode: 'POS_TABLE_PAYMENT_CONFIRM_FORBIDDEN_001' });
        expect(client.orders.updateMany).not.toHaveBeenCalled();
      });
    });

    it('assigns a fresh POS order to the locked active session of its cashier', async () => {
      const client: any = tx(null);
      client.$queryRaw.mockResolvedValue([{ id: 73 }]);
      client.orders.create.mockResolvedValue({
        ...order, id: 42, state: 'draft', store_id: 1,
        order_items: [], stores: { id: 1 },
      });
      jest.spyOn(service as any, 'generateOrderNumber').mockResolvedValue('POS-42');
      jest.spyOn(service as any, 'orderHasSerializedItems').mockResolvedValue(false);
      jest.spyOn(service as any, 'buildPosOrderItem').mockResolvedValue({
        product_name: 'Artículo', quantity: 1, total_price: 1000, tax_amount_item: 0,
      });
      jest.spyOn(service as any, 'calculatePosPromotionQuote').mockResolvedValue({
        total_discount: 0, order_promotions_snapshot: [], applied_promotions: [],
      });
      jest.spyOn(service as any, 'calculatePosCouponDiscount').mockResolvedValue({
        coupon_id: null, coupon_code: null, discount_amount: 0,
      });

      const result = await (service as any).createOrUpdateOrderFromPos(
        client, dto({ order_id: undefined, is_draft: true, requires_payment: false }), user,
      );

      expect(result.created).toBe(true);
      expect(client.$queryRaw).toHaveBeenCalledTimes(1);
      const lockSql = client.$queryRaw.mock.calls[0][0].join('?');
      expect(lockSql).toContain('SELECT id');
      expect(lockSql).toContain('store_id = ?');
      expect(lockSql).toContain('opened_by = ?');
      expect(lockSql).toContain("status = 'open'");
      expect(lockSql).toContain('FOR UPDATE');
      expect(client.$queryRaw.mock.calls[0].slice(1)).toEqual([1, user.id]);
      expect(client.orders.create.mock.calls[0][0].data.origin_cash_session_id).toBe(73);
    });

    describe('QUI-1435: la promoción se calcula sobre el precio con IVA que ve el cajero', () => {
      // $10.000 + IVA 19 %. La caja manda la base y omite el precio final.
      const sold = {
        product_id: 10, product_name: 'Jabón', quantity: 1,
        unit_price: 10000, total_price: 11900, tax_amount_item: 1900,
      };
      const row = () => ({
        product_id: 10, product_name: 'Jabón', quantity: 1, unit_price: 10000,
        final_unit_price: 11900, total_price: 10000, tax_amount_item: 1900,
      });
      const tax = { tax_rate: 0.19, tax_amount: 1900, tax_type: 'iva', tax_rate_id: 1, tax_name: 'IVA' };
      /** Motor: 10 % de lo que RECIBE, como el real. */
      const tenPercentOff = () =>
        (promotionEngine.quoteDiscounts as jest.Mock).mockImplementation(async ({ items }: any) => {
          const amount = Math.round(items[0].unit_price * items[0].quantity * 10) / 100;
          return {
            total_discount: amount,
            applied_promotions: [{ promotion_id: 5, scope: 'product', discount_amount: amount }],
            items: [{ line_id: items[0].line_id, product_id: 10, promotion_discount: amount }],
            order_promotions_snapshot: [{ promotion_id: 5, discount_amount: amount }],
          };
        });

      it('venta nueva con IVA sumado, promoción del 10 % y cupón del 10 %: cobra $9.639', async () => {
        const client: any = tx(null);
        client.orders.create.mockResolvedValue({
          ...order, id: 42, state: 'draft', store_id: 1, order_items: [], stores: { id: 1 },
        });
        jest.spyOn(service as any, 'generateOrderNumber').mockResolvedValue('POS-42');
        jest.spyOn(service as any, 'orderHasSerializedItems').mockResolvedValue(false);
        jest.spyOn(service as any, 'buildPosOrderItem').mockResolvedValue({
          ...row(), order_item_taxes: { create: [{ ...tax }] },
        });
        tenPercentOff();
        (couponsService.validate as jest.Mock).mockImplementation(async ({ code, cart_subtotal }: any) => ({
          coupon_id: 9, code, discount_amount: Math.round(cart_subtotal * 10) / 100,
        }));

        await (service as any).createOrUpdateOrderFromPos(
          client,
          dto({
            order_id: undefined, is_draft: true, requires_payment: false,
            items: [sold], coupon_code: 'DIEZ',
          }),
          user,
        );

        expect((couponsService.validate as jest.Mock).mock.calls.at(-1)[0].cart_subtotal).toBe(10710);
        expect(client.orders.create.mock.calls[0][0].data).toEqual(expect.objectContaining({
          subtotal_amount: 10000, discount_amount: 1900, tax_amount: 1539, grand_total: 9639,
        }));
      });

      /** Guarda una venta nueva y devuelve los datos con los que se crea la orden. */
      const createdOrder = async (built: any, sale: any) => {
        const client: any = tx(null);
        client.orders.create.mockResolvedValue({
          ...order, id: 42, state: 'draft', store_id: 1, order_items: [], stores: { id: 1 },
        });
        jest.spyOn(service as any, 'generateOrderNumber').mockResolvedValue('POS-42');
        jest.spyOn(service as any, 'orderHasSerializedItems').mockResolvedValue(false);
        jest.spyOn(service as any, 'buildPosOrderItem').mockResolvedValue(built);
        await (service as any).createOrUpdateOrderFromPos(
          client, dto({ order_id: undefined, is_draft: true, requires_payment: false, ...sale }), user,
        );
        return client.orders.create.mock.calls[0][0].data;
      };

      it.each([
        [0.5, 9000, 8100],
        [2, 36000, 32400],
      ])('%s kg a $20.000/kg con promoción del 10 %%: $%s, y con cupón del 10 %% encima $%s', async (weight, promoTotal, couponTotal) => {
        const price = 20000 * weight;
        const built = () => ({
          product_id: 10, product_name: 'Queso', quantity: 1, weight, unit_price: 20000,
          final_unit_price: 20000, total_price: price, tax_amount_item: 0,
        });
        // Motor: 10 % de precio × peso, como el real (ver su propia prueba).
        (promotionEngine.quoteDiscounts as jest.Mock).mockImplementation(async ({ items }: any) => {
          const amount = Math.round(items[0].unit_price * items[0].weight * 10) / 100;
          return {
            total_discount: amount, applied_promotions: [],
            items: [{ line_id: items[0].line_id, product_id: 10, promotion_discount: amount }],
            order_promotions_snapshot: [{ promotion_id: 5, discount_amount: amount }],
          };
        });
        (couponsService.validate as jest.Mock).mockImplementation(async ({ code, cart_subtotal }: any) => ({
          coupon_id: 9, code, discount_amount: Math.round(cart_subtotal * 10) / 100,
        }));
        const items = [{
          product_id: 10, product_name: 'Queso', quantity: 1, weight, weight_unit: 'kg',
          unit_price: 20000, total_price: price, stock_units_consumed: weight * 1000,
        }];

        expect((await createdOrder(built(), { items })).grand_total).toBe(promoTotal);
        const quoted = (promotionEngine.quoteDiscounts as jest.Mock).mock.calls.at(-1)[0].items[0];
        expect(quoted).toMatchObject({ unit_price: 20000, quantity: 1, weight, stock_units_consumed: null });
        expect(await createdOrder(built(), { items, coupon_code: 'DIEZ' })).toMatchObject({
          grand_total: couponTotal, coupon_id: 9, coupon_code: 'DIEZ',
        });
      });

      describe.each(PROMOTION_LINE_CASES)('una sola regla de unidades (mismos casos que el motor y la caja): $name', (line) => {
        const flat = {
          id: 5, store_id: 1, name: 'Diez', code: 'DIEZ', type: 'percentage', value: 10, scope: 'order',
          rule_type: 'flat', usage_count: 0, start_date: new Date('2020-01-01T00:00:00Z'),
          end_date: null, state: 'active', is_auto_apply: true, priority: 0,
          promotion_products: [], promotion_categories: [], promotion_quantity_tiers: [],
        };
        const tiered = (min_quantity: number) => ({
          ...flat, rule_type: 'quantity_tiered', quantity_grouping: 'cart_total',
          promotion_quantity_tiers: [{
            id: 1, promotion_id: 5, min_quantity, max_quantity: null, value: 10, type: 'percentage', sort_order: 0,
          }],
        });

        /** Cobra una venta nueva con el motor REAL y devuelve el total guardado. */
        const charge = async (promotion: any, sale: Record<string, unknown> = {}) => {
          const engine = new PromotionEngineService({
            promotions: {
              findMany: jest.fn(async ({ where }: any) =>
                promotion && (promotion.is_auto_apply || JSON.stringify(where).includes('"in":[5]')) ? [promotion] : []),
              findFirst: jest.fn().mockResolvedValue(promotion),
            },
            products: { findMany: jest.fn().mockResolvedValue([{ id: 10, price_unit_quantity: line.scale }]) },
            product_categories: { findMany: jest.fn().mockResolvedValue([]) },
            order_promotions: {
              count: jest.fn().mockResolvedValue(0),
              findMany: jest.fn().mockResolvedValue([]),
              groupBy: jest.fn().mockResolvedValue([]),
            },
          } as any);
          (promotionEngine.quoteDiscounts as jest.Mock).mockImplementation((input) => engine.quoteDiscounts(input));
          (promotionEngine.quoteWithPromotionCode as jest.Mock).mockImplementation((input, id) =>
            engine.quoteWithPromotionCode(input, id));
          (couponsService.validate as jest.Mock).mockImplementation(async ({ code, cart_subtotal }: any) => ({
            coupon_id: 9, code, discount_amount: Math.round(cart_subtotal * 10) / 100,
          }));
          jest.spyOn(RequestContextService, 'getContext').mockReturnValue({ store_id: 1, user_id: 1, is_owner: true } as any);

          const client: any = tx(null);
          client.price_tiers = {
            findMany: jest.fn().mockResolvedValue([{
              id: line.tier_id, name: 'Lista', is_active: true, is_package_unit: !!line.pack,
              units_per_package: line.pack, discount_percentage: 0, adjustment_type: 'percent_discount',
              adjustment_value: null, amount_scope: 'per_unit',
            }]),
          };
          client.product_price_tier_assignments = {
            findMany: jest.fn().mockResolvedValue([{ product_id: 10, price_tier_id: line.tier_id, barcode: null }]),
          };
          client.product_price_tier_overrides = { findMany: jest.fn().mockResolvedValue([]) };
          client.orders.create.mockResolvedValue({
            ...order, id: 42, state: 'draft', store_id: 1, order_items: [], stores: { id: 1 },
          });
          jest.spyOn(service as any, 'generateOrderNumber').mockResolvedValue('POS-42');
          jest.spyOn(service as any, 'orderHasSerializedItems').mockResolvedValue(false);
          // La línea como la arma el servidor: el empaque sale de la lista, no de la pantalla.
          jest.spyOn(service as any, 'buildPosOrderItem').mockImplementation(async (...args: any[]) => ({
            product_id: 10, product_name: 'Producto', quantity: line.quantity, unit_price: line.unit_price,
            final_unit_price: line.unit_price, total_price: line.line_total, tax_amount_item: 0,
            applied_price_tier_id: line.tier_id,
            price_unit_quantity: line.scale > 1 && !line.pack ? line.scale : null,
            stock_units_consumed: args[4]?.stock_units_consumed ?? null,
            ...(line.weight ? { weight: line.weight } : {}),
          }));

          await (service as any).createOrUpdateOrderFromPos(client, dto({
            order_id: undefined, is_draft: true, requires_payment: false,
            // Sin `stock_units_consumed`, como la app móvil.
            items: [{
              product_id: 10, product_name: 'Producto', quantity: line.quantity, unit_price: line.unit_price,
              total_price: line.line_total,
              ...(line.tier_id ? { applied_price_tier_id: line.tier_id } : {}),
              ...(line.weight ? { weight: line.weight, weight_unit: 'kg' } : {}),
            }],
            ...sale,
          }), user);
          return client.orders.create.mock.calls[0][0].data.grand_total;
        };

        it('promoción automática', async () => {
          expect(await charge(flat)).toBe(line.discounted_total);
        });

        it('código de promoción', async () => {
          (promotionEngine.resolveDiscountCode as jest.Mock).mockResolvedValue({ kind: 'promotion', promotion_id: 5 });
          expect(await charge({ ...flat, is_auto_apply: false }, { coupon_code: 'DIEZ' })).toBe(line.discounted_total);
        });

        it('cupón', async () => {
          expect(await charge(null, { coupon_code: 'CUPON' })).toBe(line.discounted_total);
        });

        it('promoción por tramos', async () => {
          expect(await charge(tiered(line.tier_quantity))).toBe(line.discounted_total);
          expect(await charge(tiered(line.tier_quantity + 1))).toBe(line.line_total);
        });
      });

      it('al cobrar una orden guardada, un código de promoción reemplaza al cupón que tenía', async () => {
        const client: any = tx({ ...order, coupon_id: 9, coupon_code: 'DIEZ' });
        jest.spyOn(service as any, 'orderHasSerializedItems').mockResolvedValue(false);
        jest.spyOn(service as any, 'buildPosOrderItem').mockResolvedValue({
          product_name: 'Artículo', quantity: 1, total_price: 1000, tax_amount_item: 0,
        });
        jest.spyOn(service as any, 'calculatePosPromotionQuote').mockResolvedValue({
          total_discount: 0, order_promotions_snapshot: [], applied_promotions: [],
        });
        (promotionEngine.resolveDiscountCode as jest.Mock).mockResolvedValue({ kind: 'promotion', promotion_id: 800 });

        await (service as any).createOrUpdateOrderFromPos(client, dto({ coupon_code: 'MARTES10' }), user);

        expect(client.orders.update.mock.calls[0][0].data).toMatchObject({ coupon_id: null, coupon_code: 'MARTES10' });
      });

      describe('una venta nueva no se cobra por un total distinto al de la pantalla', () => {
        const sale = (expected_total?: number) => {
          tenPercentOff();
          jest.spyOn(service as any, 'assertPosTipPolicy').mockResolvedValue(undefined);
          return createdOrder(
            { ...row(), order_item_taxes: { create: [{ ...tax }] } },
            { is_draft: false, requires_payment: true, items: [sold], tip_amount: 1000, expected_total },
          );
        };

        it('la pantalla mostraba $11.900 y vale $10.710: no la crea y responde el total', async () => {
          const error: any = await sale(11900).catch((e) => e);
          expect(error).toMatchObject({ errorCode: 'POS_SALE_TOTAL_CHANGED_001' });
          expect(error.getStatus()).toBe(409);
          expect(error.getResponse().details.sale).toMatchObject({
            total: 10710, subtotal: 10000, tax_amount: 1710, discount_amount: 1000,
          });
        });

        it.each([['con el total correcto', 10710], ['sin decir qué mostraba (app móvil)', undefined]])(
          '%s la registra, con la propina aparte',
          async (_name, expected) => {
            expect((await sale(expected)).grand_total).toBe(11710);
          },
        );
      });

      describe('una orden guardada tampoco se cobra por un total distinto al de la pantalla', () => {
        const noPromotion = () =>
          (promotionEngine.quoteDiscounts as jest.Mock).mockResolvedValue({
            total_discount: 0, applied_promotions: [], items: [], order_promotions_snapshot: [],
          });
        /** Orden de $10.000 + IVA; con la promoción del 10 % la pantalla muestra $10.710. */
        const saved = () => {
          const client: any = tx({ ...order, subtotal_amount: 10000, tax_amount: 1900 });
          client.order_items.findMany.mockResolvedValue([
            { ...row(), id: 7, order_item_taxes: [{ ...tax, id: 70 }] },
          ]);
          jest.spyOn(service as any, 'orderHasSerializedItems').mockResolvedValue(false);
          jest.spyOn(service as any, 'buildPosOrderItem').mockResolvedValue(row());
          jest.spyOn(service as any, 'assertPosTipPolicy').mockResolvedValue(undefined);
          return client;
        };
        const charge = (client: any, sale: Record<string, unknown>) =>
          (service as any).createOrUpdateOrderFromPos(client, dto({ items: [sold], ...sale }), user);
        const credit = { requires_payment: false, payment_form: '2' };
        const delivery = { delivery_type: 'home_delivery', shipping_cost: 5000 };

        it.each([
          ['a crédito', credit],
          ['con domicilio', delivery],
          ['de contado', {}],
        ])('la promoción venció o se pausó, %s: no guarda nada y pide «Actualizar»', async (_name, sale) => {
          noPromotion();
          const client = saved();
          const error: any = await charge(client, { ...sale, expected_total: 10710 }).catch((e) => e);
          expect(error).toMatchObject({ errorCode: 'POS_SALE_TOTAL_CHANGED_001' });
          expect(error.getStatus()).toBe(409);
          expect(error.message).toContain('Actualizar');
          expect(error.getResponse().details.sale).toMatchObject({
            total: 11900, subtotal: 10000, tax_amount: 1900, discount_amount: 0, applied_promotion_ids: [],
          });
          expect(client.orders.update).not.toHaveBeenCalled();
          expect(client.orders.create).not.toHaveBeenCalled();
        });

        it.each([
          ['a crédito', credit, 10710],
          ['con domicilio y propina', { ...delivery, tip_amount: 1000 }, 16710],
          ['de contado', {}, 10710],
        ])('sin cambios, %s: se cobra', async (_name, sale, grand_total) => {
          tenPercentOff();
          const client = saved();
          await charge(client, { ...sale, expected_total: 10710 });
          expect(client.orders.update.mock.calls[0][0].data).toMatchObject({ discount_amount: 1000, grand_total });
        });

        it('sin decir qué mostraba (app móvil) se registra como siempre', async () => {
          noPromotion();
          const client = saved();
          await charge(client, credit);
          expect(client.orders.update.mock.calls[0][0].data.grand_total).toBe(11900);
        });
      });

      it('un código de promoción guarda la orden sin cupón, aunque la caja mande el id 0', async () => {
        (promotionEngine.resolveDiscountCode as jest.Mock).mockResolvedValue({ kind: 'promotion', promotion_id: 800 });
        (promotionEngine.quoteWithPromotionCode as jest.Mock).mockResolvedValue({
          code_discount: 1190,
          quote: {
            total_discount: 1190, applied_promotions: [],
            items: [{ line_id: 0, product_id: 10, promotion_discount: 1190 }],
            order_promotions_snapshot: [{ promotion_id: 800, discount_amount: 1190 }],
          },
        });
        const data = await createdOrder(
          { ...row(), order_item_taxes: { create: [{ ...tax }] } },
          { items: [sold], coupon_id: 0, coupon_code: 'MARTES10' },
        );
        expect(data.coupon_id).toBeUndefined();
        expect(data).toMatchObject({ coupon_code: 'MARTES10', grand_total: 10710 });
      });

      it('orden guardada: al cobrarla usa el precio de su línea y queda en $10.710', async () => {
        const client: any = tx({ ...order, subtotal_amount: 10000, tax_amount: 1900 });
        client.order_items.findMany.mockResolvedValue([
          { ...row(), id: 7, order_item_taxes: [{ ...tax, id: 70 }] },
        ]);
        jest.spyOn(service as any, 'orderHasSerializedItems').mockResolvedValue(false);
        jest.spyOn(service as any, 'buildPosOrderItem').mockResolvedValue(row());
        tenPercentOff();

        await (service as any).createOrUpdateOrderFromPos(client, dto({ items: [sold] }), user);

        expect(client.orders.update.mock.calls[0][0].data).toEqual(expect.objectContaining({
          discount_amount: 1000, tax_amount: 1710, grand_total: 10710,
        }));
      });
    });

    it('preserves the existing origin when adopting an order from the editor', async () => {
      const client: any = tx({ ...order, origin_cash_session_id: 29 });
      jest.spyOn(service as any, 'orderHasSerializedItems').mockResolvedValue(false);
      jest.spyOn(service as any, 'buildPosOrderItem').mockResolvedValue({
        product_name: 'Artículo', quantity: 1, total_price: 1000, tax_amount_item: 0,
      });
      jest.spyOn(service as any, 'calculatePosPromotionQuote').mockResolvedValue({
        total_discount: 0, order_promotions_snapshot: [], applied_promotions: [],
      });
      jest.spyOn(service as any, 'calculatePosCouponDiscount').mockResolvedValue({
        coupon_id: null, coupon_code: null, discount_amount: 0,
      });

      const result = await (service as any).createOrUpdateOrderFromPos(client, dto(), user);

      expect(result.created).toBe(false);
      // Solo el lock del ciclo de vida de la orden (hotfix asignar mesa);
      // nunca el de la sesión de caja del cajero.
      const rawSql = client.$queryRaw.mock.calls.map((call: any[]) => call[0].join('?'));
      expect(rawSql.some((sql: string) => sql.includes('cash_register_sessions'))).toBe(false);
      expect(client.orders.update.mock.calls[0][0].data).not.toHaveProperty('origin_cash_session_id');
    });

    describe.each([
      // [cupón bruto, base neta esperada, impuesto, descuento base, total]
      ['100 % coupon', 1190, 0, 0, 1000, 0],
      ['10 % coupon', 119, 900, 171, 100, 1071],
    ])('adopted order with %s on a 19 %% line', (_n, coupon, newBase, tax, baseDisc, total) => {
      it('retaxes persisted lines on the discounted base and writes discount_amount', async () => {
        const client: any = tx({ ...order, subtotal_amount: 1000, tax_amount: 190 });
        // Fila ya guardada con impuesto POST-descuento rancio: debe ignorarse.
        const persisted = [{
          id: 7, quantity: 1, total_price: 1000, tax_amount_item: 12,
          order_item_taxes: [{ id: 70, tax_rate: 0.19, tax_amount: 12,
            tax_type: 'VAT', tax_rate_id: 1, tax_name: 'IVA' }],
        }];
        client.order_items = {
          findMany: jest.fn().mockResolvedValue(persisted),
          update: jest.fn().mockResolvedValue({}),
        };
        client.order_item_taxes = { update: jest.fn().mockResolvedValue({}) };
        jest.spyOn(service as any, 'orderHasSerializedItems').mockResolvedValue(false);
        jest.spyOn(service as any, 'buildPosOrderItem').mockResolvedValue({
          product_name: 'Artículo', quantity: 1, total_price: 9999, tax_amount_item: 0,
        });
        jest.spyOn(service as any, 'calculatePosPromotionQuote').mockResolvedValue({
          total_discount: 0, order_promotions_snapshot: [], applied_promotions: [],
        });
        jest.spyOn(service as any, 'calculatePosCouponDiscount').mockResolvedValue({
          coupon_id: 3, coupon_code: 'C', discount_amount: coupon,
        });

        await (service as any).createOrUpdateOrderFromPos(client, dto(), user);

        const data = client.orders.update.mock.calls[0][0].data;
        expect(data.subtotal_amount).toBe(1000);
        expect(data.tax_amount).toBe(tax);
        expect(data.discount_amount).toBe(baseDisc);
        expect(data.grand_total).toBe(total);
        expect(client.order_items.update).toHaveBeenCalledWith({
          where: { id: 7 },
          data: expect.objectContaining({ discount_amount: baseDisc }),
        });
        expect(client.order_item_taxes.update).toHaveBeenCalledWith({
          where: { id: 70 }, data: { tax_amount: tax },
        });
        void newBase;
      });
    });

    it('F.2 creates an alias shipping address in the same order transaction and links its FK', async () => {
      const client: any = tx(null);
      client.orders.create.mockResolvedValue({
        ...order, id: 42, state: 'draft', store_id: 1, order_items: [], stores: { id: 1 },
      });
      client.orders.update.mockResolvedValue({
        ...order, id: 42, state: 'draft', store_id: 1,
        shipping_address_id: 901, order_items: [], stores: { id: 1 },
      });
      client.addresses = { create: jest.fn().mockResolvedValue({ id: 901 }) };
      jest.spyOn(service as any, 'generateOrderNumber').mockResolvedValue('POS-42');
      jest.spyOn(service as any, 'orderHasSerializedItems').mockResolvedValue(false);
      jest.spyOn(service as any, 'buildPosOrderItem').mockResolvedValue({
        product_name: 'Artículo', quantity: 1, total_price: 1000, tax_amount_item: 0,
      });
      jest.spyOn(service as any, 'calculatePosPromotionQuote').mockResolvedValue({
        total_discount: 0, order_promotions_snapshot: [], applied_promotions: [],
      });
      jest.spyOn(service as any, 'calculatePosCouponDiscount').mockResolvedValue({
        coupon_id: null, coupon_code: null, discount_amount: 0,
      });
      const snapshot = {
        address_line1: 'Cra 7 # 1-2', city: 'Bogotá', country_code: 'CO',
        latitude: 4.6, longitude: -74.08, recipient_phone: '3001234567',
        municipality_code: '11001',
      };

      const result = await (service as any).createOrUpdateOrderFromPos(
        client,
        dto({ order_id: undefined, is_draft: true, requires_payment: false,
          customer_alias: 'Portería torre B', delivery_type: 'home_delivery',
          shipping_method_id: 1, shipping_address_snapshot: snapshot }),
        user,
      );

      expect(client.addresses.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          store_id: 1, user_id: null, is_primary: false,
          address_line1: snapshot.address_line1, city: snapshot.city,
          latitude: 4.6, longitude: -74.08, municipality_code: '11001',
        }),
        select: { id: true },
      });
      expect(client.orders.update).toHaveBeenCalledWith(expect.objectContaining({
        where: { id: 42, store_id: 1 },
        data: { shipping_address_id: 901 },
      }));
      expect(result.order.shipping_address_id).toBe(901);
      expect(client.orders.create.mock.calls[0][0].data).toEqual(expect.objectContaining({
        customer_alias: 'Portería torre B', customer_id: null,
        shipping_address_snapshot: snapshot,
      }));
      expect(client.orders.create.mock.calls[0][0].data).not.toHaveProperty('origin_cash_session_id');
    });

    describe('venta a domicilio con cliente: coordenadas de la snapshot a 8 decimales', () => {
      // Snapshot de MapLibre/Google con más decimales que Decimal(10,8).
      const snapshot = {
        address_line1: 'Cra 7 # 1-2', city: 'Bogotá', country_code: 'CO',
        // Longitud: empate negativo; half-up (Postgres) da ...03, half-even ...02.
        latitude: 4.6097100150, longitude: -74.000000025,
      };
      const run = async (existing: { id: number } | null) => {
        const client: any = tx(null);
        client.orders.create.mockResolvedValue({
          ...order, id: 44, state: 'draft', store_id: 1, customer_id: 77,
          shipping_address_id: null, order_items: [], stores: { id: 1 },
        });
        client.addresses = {
          findFirst: jest.fn().mockResolvedValue(existing),
          create: jest.fn().mockResolvedValue({ id: 902 }),
        };
        jest.spyOn(service as any, 'generateOrderNumber').mockResolvedValue('POS-44');
        jest.spyOn(service as any, 'orderHasSerializedItems').mockResolvedValue(false);
        jest.spyOn(service as any, 'buildPosOrderItem').mockResolvedValue({
          product_name: 'Artículo', quantity: 1, total_price: 1000, tax_amount_item: 0,
        });
        jest.spyOn(service as any, 'calculatePosPromotionQuote').mockResolvedValue({
          total_discount: 0, order_promotions_snapshot: [], applied_promotions: [],
        });
        jest.spyOn(service as any, 'calculatePosCouponDiscount').mockResolvedValue({
          coupon_id: null, coupon_code: null, discount_amount: 0,
        });
        await (service as any).createOrUpdateOrderFromPos(
          client,
          dto({ order_id: undefined, is_draft: true, requires_payment: false,
            delivery_type: 'home_delivery', shipping_method_id: 1,
            shipping_address_snapshot: snapshot }),
          user,
        );
        return client;
      };

      it('reutiliza la dirección guardada (redondeada por la columna) en vez de duplicarla', async () => {
        const client = await run({ id: 901 });

        expect(client.addresses.findFirst).toHaveBeenCalledWith(expect.objectContaining({
          where: expect.objectContaining({
            store_id: 1, user_id: 77, latitude: 4.60971002, longitude: -74.00000003,
          }),
        }));
        expect(client.addresses.create).not.toHaveBeenCalled();
        expect(client.orders.update).toHaveBeenLastCalledWith(expect.objectContaining({
          data: { shipping_address_id: 901 },
        }));
      });

      it('crea la dirección con las mismas coordenadas normalizadas que buscó', async () => {
        const client = await run(null);

        expect(client.addresses.create).toHaveBeenCalledWith({
          data: expect.objectContaining({
            user_id: 77, latitude: 4.60971002, longitude: -74.00000003,
          }),
          select: { id: true },
        });
        const { where } = client.addresses.findFirst.mock.calls[0][0];
        const { data } = client.addresses.create.mock.calls[0][0];
        expect([data.latitude, data.longitude]).toEqual([where.latitude, where.longitude]);
        expect(client.orders.update).toHaveBeenLastCalledWith(expect.objectContaining({
          data: { shipping_address_id: 902 },
        }));
      });
    });

    it('notas siempre visibles (POS): la nota de la orden y la de cada producto llegan a la orden que lee cocina', async () => {
      const client: any = tx(null);
      client.orders.create.mockResolvedValue({
        ...order, id: 43, state: 'draft', store_id: 1, order_items: [], stores: { id: 1 },
      });
      jest.spyOn(service as any, 'generateOrderNumber').mockResolvedValue('POS-43');
      jest.spyOn(service as any, 'orderHasSerializedItems').mockResolvedValue(false);
      // Ítem real: `buildOrderItemSnapshot` es quien copia `item.notes`.
      jest.spyOn(service as any, 'buildPosOrderItem').mockImplementation(async (...args: any[]) =>
        (service as any).buildOrderItemSnapshot({
          item: args[1],
          productName: 'Hamburguesa',
          itemType: 'physical',
          quantity: 1,
          lineUnits: 1,
          unitBasePrice: 1000,
          finalUnitPrice: 1000,
          taxInfo: { total_rate: 0, total_tax_amount: 0, taxes: [] },
          costPrice: null,
        }),
      );
      jest.spyOn(service as any, 'calculatePosPromotionQuote').mockResolvedValue({
        total_discount: 0, order_promotions_snapshot: [], applied_promotions: [],
      });
      jest.spyOn(service as any, 'calculatePosCouponDiscount').mockResolvedValue({
        coupon_id: null, coupon_code: null, discount_amount: 0,
      });

      await (service as any).createOrUpdateOrderFromPos(
        client,
        dto({
          order_id: undefined, is_draft: true, requires_payment: false,
          notes: 'Para llevar, sin cubiertos',
          items: [{ product_id: 5, quantity: 1, unit_price: 1000, total_price: 1000, notes: 'Sin cebolla' }],
        }),
        user,
      );

      const data = client.orders.create.mock.calls[0][0].data;
      expect(data.notes).toBe('Para llevar, sin cubiertos');
      expect(data.order_items.create[0].notes).toBe('Sin cebolla');
    });

    it('hotfix G: venta directa que manda la nota del carrito solo como internal_notes también la deja en la nota que lee cocina', async () => {
      const client: any = tx(null);
      client.orders.create.mockResolvedValue({
        ...order, id: 43, state: 'draft', store_id: 1, order_items: [], stores: { id: 1 },
      });
      jest.spyOn(service as any, 'generateOrderNumber').mockResolvedValue('POS-43');
      jest.spyOn(service as any, 'orderHasSerializedItems').mockResolvedValue(false);
      // Ítem real: `buildOrderItemSnapshot` es quien copia `item.notes`.
      jest.spyOn(service as any, 'buildPosOrderItem').mockImplementation(async (...args: any[]) =>
        (service as any).buildOrderItemSnapshot({
          item: args[1],
          productName: 'Hamburguesa',
          itemType: 'physical',
          quantity: 1,
          lineUnits: 1,
          unitBasePrice: 1000,
          finalUnitPrice: 1000,
          taxInfo: { total_rate: 0, total_tax_amount: 0, taxes: [] },
          costPrice: null,
        }),
      );
      jest.spyOn(service as any, 'calculatePosPromotionQuote').mockResolvedValue({
        total_discount: 0, order_promotions_snapshot: [], applied_promotions: [],
      });
      jest.spyOn(service as any, 'calculatePosCouponDiscount').mockResolvedValue({
        coupon_id: null, coupon_code: null, discount_amount: 0,
      });

      await (service as any).createOrUpdateOrderFromPos(
        client,
        dto({
          order_id: undefined, is_draft: true, requires_payment: false,
          internal_notes: 'Para llevar\nsin cubiertos',
          items: [{ product_id: 5, quantity: 1, unit_price: 1000, total_price: 1000, notes: 'Sin cebolla' }],
        }),
        user,
      );

      const data = client.orders.create.mock.calls[0][0].data;
      expect(data.notes).toBe('Para llevar\nsin cubiertos');
      expect(data.internal_notes).toBe('Para llevar\nsin cubiertos');
      expect(data.order_items.create[0].notes).toBe('Sin cebolla');
    });

    it('F.2 reuses the adopted alias draft orphan row instead of leaking a second address', async () => {
      const client: any = tx({ ...order, shipping_address_id: 901 });
      client.orders.count = jest.fn().mockResolvedValue(0);
      client.sales_orders = { count: jest.fn().mockResolvedValue(0) };
      client.bookings.count = jest.fn().mockResolvedValue(0);
      client.inventory_locations = { count: jest.fn().mockResolvedValue(0) };
      client.suppliers = { count: jest.fn().mockResolvedValue(0) };
      client.addresses = {
        findFirst: jest.fn().mockResolvedValue({ id: 901 }),
        update: jest.fn().mockResolvedValue({ id: 901 }),
        create: jest.fn(),
      };
      jest.spyOn(service as any, 'orderHasSerializedItems').mockResolvedValue(false);
      jest.spyOn(service as any, 'buildPosOrderItem').mockResolvedValue({
        product_name: 'Artículo', quantity: 1, total_price: 1000, tax_amount_item: 0,
      });
      jest.spyOn(service as any, 'calculatePosPromotionQuote').mockResolvedValue({
        total_discount: 0, order_promotions_snapshot: [], applied_promotions: [],
      });
      jest.spyOn(service as any, 'calculatePosCouponDiscount').mockResolvedValue({
        coupon_id: null, coupon_code: null, discount_amount: 0,
      });

      await (service as any).createOrUpdateOrderFromPos(
        client,
        dto({ customer_alias: 'Portería torre B', delivery_type: 'home_delivery',
          shipping_method_id: 1,
          shipping_address_snapshot: {
            address_line1: 'Calle 5 # 4-3', city: 'Bogotá', country_code: 'CO',
          } }),
        user,
      );

      // La dirección de la propia tienda (sin dueño también) nunca se reutiliza.
      expect(client.addresses.findFirst).toHaveBeenCalledWith(expect.objectContaining({
        where: {
          id: 901, store_id: 1, user_id: null,
          organization_id: null, type: 'shipping', is_primary: false,
        },
      }));
      expect(client.addresses.update).toHaveBeenCalledWith({
        where: { id: 901, store_id: 1 },
        data: expect.objectContaining({ address_line1: 'Calle 5 # 4-3', user_id: null }),
      });
      expect(client.addresses.create).not.toHaveBeenCalled();
      expect(client.orders.update).toHaveBeenLastCalledWith(expect.objectContaining({
        data: { shipping_address_id: 901 },
      }));
    });

    it('F.2 si la orden apunta a una dirección de la propia tienda, crea la entrega aparte y no la reescribe', async () => {
      const client: any = tx({ ...order, shipping_address_id: 901 });
      client.orders.count = jest.fn().mockResolvedValue(0);
      client.sales_orders = { count: jest.fn().mockResolvedValue(0) };
      client.bookings.count = jest.fn().mockResolvedValue(0);
      client.inventory_locations = { count: jest.fn().mockResolvedValue(0) };
      client.suppliers = { count: jest.fn().mockResolvedValue(0) };
      client.addresses = {
        // 901 es el local: solo aparece si la consulta no filtra por tipo.
        findFirst: jest.fn(async ({ where }: any) =>
          where.type && where.type !== 'store_physical' ? null : { id: 901 },
        ),
        update: jest.fn(),
        create: jest.fn().mockResolvedValue({ id: 902 }),
      };
      jest.spyOn(service as any, 'orderHasSerializedItems').mockResolvedValue(false);
      jest.spyOn(service as any, 'buildPosOrderItem').mockResolvedValue({
        product_name: 'Artículo', quantity: 1, total_price: 1000, tax_amount_item: 0,
      });
      jest.spyOn(service as any, 'calculatePosPromotionQuote').mockResolvedValue({
        total_discount: 0, order_promotions_snapshot: [], applied_promotions: [],
      });
      jest.spyOn(service as any, 'calculatePosCouponDiscount').mockResolvedValue({
        coupon_id: null, coupon_code: null, discount_amount: 0,
      });

      await (service as any).createOrUpdateOrderFromPos(
        client,
        dto({ customer_alias: 'Portería torre B', delivery_type: 'home_delivery',
          shipping_method_id: 1,
          shipping_address_snapshot: {
            address_line1: 'Calle 5 # 4-3', city: 'Bogotá', country_code: 'CO',
          } }),
        user,
      );

      expect(client.addresses.update).not.toHaveBeenCalled();
      expect(client.addresses.create).toHaveBeenCalledTimes(1);
      expect(client.addresses.create).toHaveBeenCalledWith(expect.objectContaining({
        data: expect.objectContaining({ address_line1: 'Calle 5 # 4-3', user_id: null }),
      }));
      expect(client.orders.update).toHaveBeenLastCalledWith(expect.objectContaining({
        data: { shipping_address_id: 902 },
      }));
    });

    it('F.2 rejects borrowing another sale address under an alias', async () => {
      const client: any = tx(null);
      client.orders.create.mockResolvedValue({
        ...order, id: 42, store_id: 1, order_items: [], stores: { id: 1 },
      });
      client.addresses = { findFirst: jest.fn(), create: jest.fn() };
      jest.spyOn(service as any, 'generateOrderNumber').mockResolvedValue('POS-42');
      jest.spyOn(service as any, 'orderHasSerializedItems').mockResolvedValue(false);
      jest.spyOn(service as any, 'buildPosOrderItem').mockResolvedValue({
        product_name: 'Artículo', quantity: 1, total_price: 1000, tax_amount_item: 0,
      });
      jest.spyOn(service as any, 'calculatePosPromotionQuote').mockResolvedValue({
        total_discount: 0, order_promotions_snapshot: [], applied_promotions: [],
      });
      jest.spyOn(service as any, 'calculatePosCouponDiscount').mockResolvedValue({
        coupon_id: null, coupon_code: null, discount_amount: 0,
      });

      await expect((service as any).createOrUpdateOrderFromPos(
        client,
        dto({ order_id: undefined, customer_alias: 'Portería torre B',
          delivery_type: 'home_delivery', shipping_method_id: 1,
          shipping_address_id: 777,
          shipping_address_snapshot: {
            address_line1: 'Calle 5 # 4-3', city: 'Bogotá', country_code: 'CO',
          } }),
        user,
      )).rejects.toMatchObject({ errorCode: ErrorCodes.PAY_VALIDATE_001.code });
      expect(client.addresses.findFirst).not.toHaveBeenCalled();
      expect(client.addresses.create).not.toHaveBeenCalled();
    });

    it('E.6 retail: delegates 10% of gross products to resolveTip without taxing the tip', async () => {
      const client: any = tx({ ...order, subtotal_amount: 100000, tax_amount: 19000 });
      client.stores = { findUnique: jest.fn().mockResolvedValue({ industries: ['restaurant'] }) };
      client.order_items.findMany.mockResolvedValue([{
        id: 7, quantity: 1, total_price: 100000, tax_amount_item: 19000,
        order_item_taxes: [{ id: 70, tax_rate: 0.19, tax_amount: 19000,
          tax_type: 'VAT', tax_rate_id: 1, tax_name: 'IVA' }],
      }]);
      const resolveTipSpy = jest.spyOn(tipUtil, 'resolveTip');
      jest.spyOn(service as any, 'orderHasSerializedItems').mockResolvedValue(false);
      jest.spyOn(service as any, 'buildPosOrderItem').mockResolvedValue({
        product_name: 'Artículo', quantity: 1, total_price: 100000,
        tax_amount_item: 19000,
      });
      jest.spyOn(service as any, 'calculatePosPromotionQuote').mockResolvedValue({
        total_discount: 2000, order_promotions_snapshot: [], applied_promotions: [],
      });
      jest.spyOn(service as any, 'calculatePosCouponDiscount').mockResolvedValue({
        coupon_id: null, coupon_code: null, discount_amount: 0,
      });

      await (service as any).createOrUpdateOrderFromPos(
        client, dto({ tip_type: 'percentage', tip_value: 10, shipping_cost: 5000 }), user,
      );

      expect(resolveTipSpy).toHaveBeenCalledWith(
        expect.objectContaining({ tip_type: 'percentage', tip_value: 10 }),
        119000, expect.any(Function),
      );
      expect(client.orders.update).toHaveBeenCalledWith(expect.objectContaining({
        data: expect.objectContaining({
          // Carrito adoptado: contrato nuevo (descuento trasladado a la base,
          // IVA sobre la base descontada).
          subtotal_amount: 100000, tax_amount: 18680.67,
          discount_amount: 1680.67, shipping_cost: 5000,
          tip_amount: 11900, tip_type: 'fixed', tip_value: 11900,
          grand_total: 133900,
        }),
      }));
    });
  });

  describe('createOrderInstallments — projected persisted POS credit total', () => {
    it('records free-credit balance from projected result.order.total_amount', async () => {
      const update = jest.fn().mockResolvedValue({});
      (prisma as any).orders = { update };

      await (service as any).createOrderInstallments(
        { credit_type: 'free', installment_terms: { interest_rate: 0 } },
        { id: 41, total_amount: new Prisma.Decimal('1500.01') },
      );

      const write = update.mock.calls[0][0];
      expect(write.where).toEqual({ id: 41 });
      expect(write.data).toEqual(expect.objectContaining({
        credit_type: 'free', total_paid: 0,
      }));
      expect(write.data.remaining_balance).toBeInstanceOf(Prisma.Decimal);
      expect(write.data.remaining_balance.equals('1500.01')).toBe(true);
    });

    describe('B09: pago inicial a crédito y su sale dentro de la tx de la venta', () => {
      const terms = (method?: number) => ({
        credit_type: 'installments',
        installment_terms: {
          num_installments: 2, frequency: 'monthly',
          first_installment_date: '2026-10-23', interest_rate: 0,
          initial_payment: 500, initial_payment_method_id: method,
        },
      });
      const buildDb = (type: string | null) => ({
        orders: { update: jest.fn().mockResolvedValue({}) },
        order_installments: { create: jest.fn().mockResolvedValue({}) },
        payments: { create: jest.fn().mockResolvedValue({ id: 901 }) },
        store_payment_methods: {
          findFirst: jest.fn().mockResolvedValue(
            type ? { id: 3, system_payment_method: { type, processing_mode: 'DIRECT' } } : null,
          ),
        },
      });
      const run = (db: any, enabled: boolean, method?: number) =>
        (service as any).createOrderInstallments(
          terms(method) as any,
          { id: 42, total_amount: new Prisma.Decimal(1500) },
          { db, user_id: 77, store_id: 1, cash_register_enabled: enabled },
        );

      it('efectivo: crea el pago y un sale igual a la inicial en la misma tx', async () => {
        const db = buildDb('cash');
        (sessionsService.getActiveSession as jest.Mock).mockResolvedValue({ id: 5 });

        await run(db, true, 3);

        expect(db.payments.create).toHaveBeenCalledTimes(1);
        expect(movementsService.recordSaleMovement).toHaveBeenCalledWith(
          5,
          expect.objectContaining({
            store_id: 1, user_id: 77, amount: 500,
            payment_method: 'cash', order_id: 42, payment_id: 901,
          }),
          db,
        );
        expect(db.orders.update).toHaveBeenCalledWith(
          expect.objectContaining({ data: expect.objectContaining({ total_paid: 500 }) }),
        );
      });

      it('sin caja abierta rechaza (la venta entera hace rollback)', async () => {
        const db = buildDb('cash');
        (sessionsService.getActiveSession as jest.Mock).mockResolvedValue(null);

        await expect(run(db, true, 3)).rejects.toMatchObject({
          errorCode: 'CASH_SESSION_REQUIRED_001',
        });
        expect(movementsService.recordSaleMovement).not.toHaveBeenCalled();
      });

      it('BL-2: cuota inicial sin medio con caja habilitada: error claro antes de crear nada', async () => {
        const db = buildDb('cash');

        await expect(run(db, true, undefined)).rejects.toMatchObject({
          errorCode: 'PAY_CREDIT_INITIAL_METHOD_REQUIRED_001',
          message: 'Elige el medio de pago de la cuota inicial',
        });
        expect(db.order_installments.create).not.toHaveBeenCalled();
        expect(db.payments.create).not.toHaveBeenCalled();
        expect(movementsService.recordSaleMovement).not.toHaveBeenCalled();
      });

      it('BL-2: caja no habilitada y sin medio: conserva la base (pago inicial sin sale ni error)', async () => {
        const db = buildDb('cash');

        await run(db, false, undefined);

        expect(db.payments.create).toHaveBeenCalledTimes(1);
        expect(db.payments.create.mock.calls[0][0].data.store_payment_method_id).toBeNull();
        expect(movementsService.recordSaleMovement).not.toHaveBeenCalled();
      });

      it('método wompi o switch apagado: no crea sale', async () => {
        await run(buildDb('wompi'), true, 3);
        await run(buildDb('cash'), false, 3);
        expect(movementsService.recordSaleMovement).not.toHaveBeenCalled();
      });
    });

    // QUI-1159 — el abono de una venta a crédito LIBRE se descartaba y el de
    // una transferencia nunca guardaba la cuenta de destino.
    describe('QUI-1159: abono inicial (libre y cuotas) y cuenta de destino de la transferencia', () => {
      const TOTAL = 1500000;
      const ABONO = 500000;
      const dtoFor = (
        creditType: 'free' | 'installments',
        overrides: Record<string, unknown> = {},
      ) => ({
        store_id: 1,
        credit_type: creditType,
        installment_terms: {
          num_installments: 2, frequency: 'monthly',
          first_installment_date: '2026-12-05', interest_rate: 0,
          initial_payment: ABONO, initial_payment_method_id: 3,
          ...overrides,
        },
      });
      const buildDb = (type: string, custom_config: unknown = null) => ({
        orders: { update: jest.fn().mockResolvedValue({}) },
        order_installments: { create: jest.fn().mockResolvedValue({}) },
        payments: { create: jest.fn().mockResolvedValue({ id: 901 }) },
        store_payment_methods: {
          findFirst: jest.fn().mockResolvedValue({
            id: 3, custom_config,
            system_payment_method: { type, processing_mode: 'DIRECT' },
          }),
        },
      });
      const run = (dto: any, db: any) =>
        (service as any).createOrderInstallments(
          dto,
          { id: 42, total_amount: new Prisma.Decimal(TOTAL) },
          { db, user_id: 77, store_id: 1, cash_register_enabled: true },
        );
      let resolveBank: jest.Mock;

      beforeEach(() => {
        resolveBank = jest.fn().mockResolvedValue({ id: 12 });
        (paymentGateway as any).resolveAndValidateBankAccount = resolveBank;
        (sessionsService.getActiveSession as jest.Mock).mockResolvedValue({ id: 5 });
      });

      it('stores the optional initial payment reference trimmed, and omits it when blank', async () => {
        const withRef = buildDb('bank_transfer');
        await run(
          dtoFor('free', { initial_payment_bank_account_id: 12, initial_payment_reference: '  TRX-77 ' }),
          withRef,
        );
        expect(withRef.payments.create.mock.calls[0][0].data.gateway_response.reference).toBe('TRX-77');

        const blank = buildDb('bank_transfer');
        await run(
          dtoFor('free', { initial_payment_bank_account_id: 12, initial_payment_reference: '   ' }),
          blank,
        );
        expect(blank.payments.create.mock.calls[0][0].data.gateway_response).not.toHaveProperty('reference');
      });

      it('libre + transferencia con cuenta: registra el pago con la cuenta validada, baja el saldo y lo devuelve para el asiento', async () => {
        const db = buildDb('bank_transfer');

        const initial = await run(
          dtoFor('free', { initial_payment_bank_account_id: 12 }),
          db,
        );

        expect(resolveBank).toHaveBeenCalledWith(12, 1, db);
        expect(db.store_payment_methods.findFirst).toHaveBeenCalledWith(
          expect.objectContaining({ where: { id: 3, store_id: 1 } }),
        );
        expect(db.payments.create).toHaveBeenCalledTimes(1);
        const row = db.payments.create.mock.calls[0][0].data;
        expect(row).toMatchObject({
          order_id: 42, amount: ABONO, state: 'succeeded',
          store_payment_method_id: 3, bank_account_id: 12,
        });
        expect(row.gateway_response.metadata.is_initial_credit_payment).toBe(true);
        expect(db.order_installments.create).not.toHaveBeenCalled();
        const write = db.orders.update.mock.calls[0][0].data;
        expect(write.credit_type).toBe('free');
        expect(write.total_paid).toBe(ABONO);
        expect(Number(write.remaining_balance)).toBe(TOTAL - ABONO);
        // Misma política de caja que cualquier cobro POS: fila no efectivo
        // etiquetada como transferencia (no suma al efectivo esperado).
        expect(movementsService.recordSaleMovement).toHaveBeenCalledWith(
          5,
          expect.objectContaining({ payment_method: 'bank_transfer', payment_id: 901 }),
          db,
        );
        expect(initial).toEqual({
          payment_id: 901, amount: ABONO,
          store_payment_method_id: 3, bank_account_id: 12,
        });
      });

      it('transferencia sin cuenta: rechaza antes de crear nada (la venta entera hace rollback)', async () => {
        const db = buildDb('bank_transfer');

        await expect(run(dtoFor('free'), db)).rejects.toMatchObject({
          errorCode: 'PAY_CREDIT_INITIAL_BANK_ACCOUNT_REQUIRED_001',
        });
        expect(resolveBank).not.toHaveBeenCalled();
        expect(db.payments.create).not.toHaveBeenCalled();
        expect(db.orders.update).not.toHaveBeenCalled();
      });

      it('transferencia sin cuenta con solo cuentas vinculadas: rechaza (hay que elegir una)', async () => {
        const db = buildDb('bank_transfer', {
          accounts: [{ bank_account_id: 12, bank_name: 'Bancolombia' }],
        });

        await expect(run(dtoFor('installments'), db)).rejects.toMatchObject({
          errorCode: 'PAY_CREDIT_INITIAL_BANK_ACCOUNT_REQUIRED_001',
        });
        expect(db.payments.create).not.toHaveBeenCalled();
        expect(db.orders.update).not.toHaveBeenCalled();
      });

      // Revisión P1-2: la tienda migrada solo con cuentas legado (sin
      // `bank_accounts.id`) sigue registrando el abono por transferencia, como
      // en el cobro normal: el pago queda sin cuenta («Pagos sin asignar»).
      it.each(['installments', 'free'] as const)(
        '%s + transferencia a cuenta legado: registra el abono sin cuenta y baja el saldo',
        async (creditType) => {
          const db = buildDb('bank_transfer', {
            accounts: [{ bank_name: 'Nequi', account_number: '300', legacy: true }],
          });

          const initial = await run(dtoFor(creditType), db);

          expect(resolveBank).not.toHaveBeenCalled();
          expect(db.payments.create.mock.calls[0][0].data).toMatchObject({
            amount: ABONO, store_payment_method_id: 3, bank_account_id: null,
          });
          const write = db.orders.update.mock.calls[0][0].data;
          expect(write.total_paid).toBe(ABONO);
          expect(Number(write.remaining_balance)).toBe(TOTAL - ABONO);
          expect(initial).toEqual({
            payment_id: 901, amount: ABONO,
            store_payment_method_id: 3, bank_account_id: null,
          });
        },
      );

      it('cuenta inválida o ajena: el rechazo del gateway sale tipado, sin crear el pago', async () => {
        const db = buildDb('bank_transfer');
        resolveBank.mockRejectedValue(
          new PaymentError(
            PaymentErrorCodes.VALIDATION_FAILED,
            'La cuenta bancaria no pertenece a esta tienda',
          ),
        );

        await expect(
          run(dtoFor('installments', { initial_payment_bank_account_id: 99 }), db),
        ).rejects.toMatchObject({
          errorCode: 'PAY_VALIDATE_001',
          message: 'La cuenta bancaria no pertenece a esta tienda',
        });
        expect(db.payments.create).not.toHaveBeenCalled();
      });

      it('libre + efectivo: crea el pago y su sale en caja, sin pedir cuenta', async () => {
        const db = buildDb('cash');

        const initial = await run(dtoFor('free'), db);

        expect(resolveBank).not.toHaveBeenCalled();
        expect(db.payments.create.mock.calls[0][0].data).toMatchObject({
          amount: ABONO, bank_account_id: null, store_payment_method_id: 3,
        });
        expect(movementsService.recordSaleMovement).toHaveBeenCalledWith(
          5,
          expect.objectContaining({
            amount: ABONO, payment_method: 'cash', order_id: 42, payment_id: 901,
          }),
          db,
        );
        const write = db.orders.update.mock.calls[0][0].data;
        expect(write.total_paid).toBe(ABONO);
        expect(Number(write.remaining_balance)).toBe(TOTAL - ABONO);
        expect(initial).toEqual(expect.objectContaining({ payment_id: 901, bank_account_id: null }));
      });

      it('cuotas + tarjeta: ignora una cuenta que llegue con otro medio y financia el resto', async () => {
        const db = buildDb('card');

        await run(dtoFor('installments', { initial_payment_bank_account_id: 12 }), db);

        expect(resolveBank).not.toHaveBeenCalled();
        expect(db.payments.create.mock.calls[0][0].data.bank_account_id).toBeNull();
        expect(db.order_installments.create).toHaveBeenCalledTimes(2);
        expect(db.order_installments.create.mock.calls[0][0].data.amount).toBe(500000);
        expect(movementsService.recordSaleMovement).toHaveBeenCalledWith(
          5,
          expect.objectContaining({ payment_method: 'card', amount: ABONO }),
          db,
        );
      });

      it('cuotas + transferencia con cuenta: el pago inicial guarda la cuenta', async () => {
        const db = buildDb('bank_transfer');

        await run(dtoFor('installments', { initial_payment_bank_account_id: 12 }), db);

        expect(db.payments.create.mock.calls[0][0].data.bank_account_id).toBe(12);
        expect(db.orders.update.mock.calls[0][0].data).toMatchObject({
          credit_type: 'installments', total_paid: ABONO, remaining_balance: 1000000,
        });
      });

      it.each(['free', 'installments'] as const)(
        '%s: un abono igual o mayor al total se rechaza sin crear nada',
        async (creditType) => {
          const db = buildDb('cash');

          await expect(
            run(dtoFor(creditType, { initial_payment: TOTAL }), db),
          ).rejects.toMatchObject({
            errorCode: 'PAY_CREDIT_INITIAL_EXCEEDS_TOTAL_001',
          });
          expect(db.payments.create).not.toHaveBeenCalled();
          expect(db.orders.update).not.toHaveBeenCalled();
        },
      );

      it('medio de pago de otra tienda: rechaza en vez de asentar un pago huérfano', async () => {
        const db = buildDb('cash');
        db.store_payment_methods.findFirst.mockResolvedValue(null);

        await expect(run(dtoFor('free'), db)).rejects.toMatchObject({
          errorCode: 'PAY_CREDIT_INITIAL_METHOD_REQUIRED_001',
        });
        expect(db.payments.create).not.toHaveBeenCalled();
      });

      it('sin abono: no crea pago ni devuelve abono (libre sin cambios)', async () => {
        const db = buildDb('cash');

        const initial = await run(dtoFor('free', { initial_payment: 0 }), db);

        expect(initial).toBeNull();
        expect(db.payments.create).not.toHaveBeenCalled();
        expect(db.orders.update.mock.calls[0][0].data).toMatchObject({
          credit_type: 'free', total_paid: 0,
        });
      });
    });

    it('finances installments from projected result.order.total_amount', async () => {
      const update = jest.fn().mockResolvedValue({});
      const create = jest.fn().mockResolvedValue({});
      (prisma as any).orders = { update };
      (prisma as any).order_installments = { create };

      await (service as any).createOrderInstallments(
        { credit_type: 'installments', installment_terms: {
          num_installments: 2, frequency: 'monthly',
          first_installment_date: '2026-10-23', interest_rate: 0,
          initial_payment: 0,
        } },
        { id: 42, total_amount: new Prisma.Decimal(1500) },
      );

      expect(create).toHaveBeenCalledTimes(2);
      expect(update).toHaveBeenCalledWith(expect.objectContaining({
        where: { id: 42 },
        data: expect.objectContaining({
          credit_type: 'installments', remaining_balance: 1500,
        }),
      }));
    });
  });

  // ---------------------------------------------------------------------------
  // Table lifecycle contract: a POS sale (deferred or not) MUST NOT close the
  // table session or flip `tables.status` to 'cleaning'. Only the canonical
  // `TableSessionsService.closeSession` owns those transitions. If someone
  // re-introduces the auto-close here, this test fails before the regression
  // reaches production. See PR #698 review note.
  // ---------------------------------------------------------------------------
  describe('applyPosPaymentToTableSession — table lifecycle contract', () => {
    it('rejects with SPLIT_ACCOUNT_LOCKED when the session order has an active financial split', async () => {
      const tx: any = {
        table_sessions: {
          findUnique: jest.fn().mockResolvedValue({
            id: 99, store_id: 1, closed_at: null, order_id: 5,
            order: { id: 5, active_financial_split_id: 3 },
          }),
          update: jest.fn(),
        },
        payments: { findMany: jest.fn(), create: jest.fn() },
        orders: { update: jest.fn() },
        $queryRaw: jest.fn().mockResolvedValue([{ id: 5 }]),
      };
      let caught: any;
      try {
        await (service as any).applyPosPaymentToTableSession(
          tx, { store_id: 1, table_session_id: 99, currency: 'COP' }, { id: 7 }, 1,
        );
      } catch (error) { caught = error; }

      expect(caught).toBeInstanceOf(VendixHttpException);
      expect(caught.errorCode).toBe('SPLIT_ACCOUNT_LOCKED');
      expect(tx.payments.findMany).not.toHaveBeenCalled();
      expect(tx.orders.update).not.toHaveBeenCalled();
      expect(tx.table_sessions.update).not.toHaveBeenCalled();
    });

    const CONTEXT_STORE_ID = 1;
    let contextSpy: jest.SpyInstance;

    /**
     * Bare `tx` shim. Every Prisma call the private method makes is replaced
     * with a `jest.fn()` so we can assert exactly which writes the path emits
     * and which it never does. Default returns are "empty / ok" so the chain
     * doesn't throw on its way to the close-out block.
     */
    const buildTx = (session: any) => {
      const tx: any = {
        table_sessions: {
          findUnique: jest.fn().mockResolvedValue(session),
          update: jest.fn().mockResolvedValue({}),
        },
        tables: {
          update: jest.fn().mockResolvedValue({}),
        },
        order_items: {
          findMany: jest.fn().mockResolvedValue([]), // existing draft items
          findFirst: jest.fn().mockResolvedValue(null), // KDS candidate scan (line ~3033)
          // Retax post-descuento de líneas ya persistidas (cierre de mesa).
          update: jest.fn().mockResolvedValue({}),
        },
        order_item_taxes: {
          update: jest.fn().mockResolvedValue({}),
        },
        // Guard de re-entrada del cierre de mesa: busca un pago ya
        // `succeeded` sobre la misma orden antes de re-cobrar. Sin este mock
        // el arrange muere con "Cannot read properties of undefined" antes de
        // llegar al contrato que el test bloquea.
        payments: {
          findMany: jest.fn().mockResolvedValue([]),
        },
        $queryRaw: jest.fn().mockResolvedValue([{ id: 1001 }]),
        orders: {
          update: jest.fn().mockImplementation((args: any) =>
            Promise.resolve({
              id: args.where.id,
              order_items: [],
              stores: { id: CONTEXT_STORE_ID, organization_id: 1 },
            }),
          ),
        },
      };
      return tx;
    };

    const arrangeCashSale = () => {
      contextSpy = jest
        .spyOn(RequestContextService, 'getContext')
        .mockReturnValue({
          store_id: CONTEXT_STORE_ID,
          organization_id: 1,
        } as any);

      const posUser: any = {
        id: 7,
        email: 'cajero@example.com',
        organization_id: 1,
        roles: ['super_admin'],
      };

      const session = {
        id: 99,
        store_id: CONTEXT_STORE_ID,
        table_id: 5,
        order_id: 1001,
        closed_at: null,
        order: { id: 1001, store_id: CONTEXT_STORE_ID },
      };

      const tx = buildTx(session);

      // Promotion/coupon re-evaluation helpers are stubs because the contract
      // we are locking here is the table lifecycle, not the discount engine.
      jest
        .spyOn(service as any, 'calculatePosPromotionQuote')
        .mockResolvedValue({ total_discount: 0, applied: [] });
      jest
        .spyOn(service as any, 'calculatePosCouponDiscount')
        .mockResolvedValue({
          coupon_id: null,
          coupon_code: null,
          discount_amount: 0,
        });

      // The private method pokes `prepareFireContext` and `fireOrderItemsInTx`;
      // their side-effects are out of scope. Returning `null`/`{ firedItemIds: [] }`
      // makes the fire branch a no-op so execution reaches the close-out block.
      (kitchenFire as any).prepareFireContext = jest.fn().mockResolvedValue(null);
      (kitchenFire as any).fireOrderItemsInTx = jest.fn().mockResolvedValue(null);

      return { tx, session, posUser };
    };

    const buildDto = (overrides: any = {}): any => ({
      table_session_id: 99,
      store_id: CONTEXT_STORE_ID,
      currency: 'COP',
      items: [],
      payments: [
        { method: 'cash', amount: 10000, status: 'completed' },
      ],
      ...overrides,
    });

    afterEach(() => {
      contextSpy?.mockRestore();
      jest.restoreAllMocks();
    });

    it('POS cash sale keeps the table session OPEN and the table `occupied`', async () => {
      const { tx, posUser } = arrangeCashSale();

      const result = await (
        service as any
      ).applyPosPaymentToTableSession(
        tx,
        buildDto(),
        posUser,
        CONTEXT_STORE_ID,
      );

      // Contract — locked by review on PR #698:
      //   1. `tx.table_sessions.update` MUST NEVER close the session here;
      //      the canonical `TableSessionsService.closeSession` owns that
      //      transition. Using `not.toHaveBeenCalledWith(...)` instead of
      //      a flat `not.toHaveBeenCalled()` so the test only breaks if a
      //      future change reintroduces the forbidden mutation, not for
      //      legitimate (e.g. `updated_at`) writes.
      //   2. `tx.tables.update` MUST NEVER flip the table to `cleaning`
      //      here; that flip belongs to `closeSession` too.
      //   3. `result.closedSessionId` MUST be null so the post-commit
      //      `session_closed` SSE emission stays gated on the canonical
      //      close path.
      expect(tx.table_sessions.update).not.toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ closed_at: expect.anything() }),
        }),
      );
      expect(tx.tables.update).not.toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ status: 'cleaning' }),
        }),
      );
      expect(result.closedSessionId).toBeNull();
      expect(
        (service as any).tableSessionsService.projectOrderPaymentToTableSession,
      ).not.toHaveBeenCalled();
    });

    it('cancelled items do NOT resurrect into the close-out totals', async () => {
      const { tx, posUser } = arrangeCashSale();

      // Pre-existing shim gap (QUI-704): `buildTx` predates the
      // second-charge guard (`tx.payments.findMany`), so the shim has
      // no `payments` client. Scoped to THIS test only (contract:
      // solo el test nuevo) — no `succeeded` payment, close-out proceeds.
      tx.payments = { findMany: jest.fn().mockResolvedValue([]) };
      // The draft order holds one active line ($10.000) and one line the
      // waiter cancelled earlier. Prisma scoping means `findMany` only
      // resolves what the `where` allows — the cancelled row must never
      // reach the mock, mirroring `cancelled_at IS NULL` at the DB level.
      tx.order_items.findMany.mockResolvedValue([
        {
          id: 1,
          quantity: 1,
          total_price: 10000,
          tax_amount_item: 0,
          order_item_taxes: [],
        },
      ]);

      const result = await (
        service as any
      ).applyPosPaymentToTableSession(
        tx,
        buildDto(),
        posUser,
        CONTEXT_STORE_ID,
      );

      // 1. The re-derive query itself must exclude cancelled rows, or a
      //    cancelled item resurrects into the amount the customer pays.
      expect(tx.order_items.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            order_id: 1001,
            cancelled_at: null,
          }),
        }),
      );
      // 2. Persisted totals reflect only the active line: the $5.000
      //    cancelled line is nowhere in subtotal / grand_total.
      expect(tx.orders.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            subtotal_amount: 10000,
            grand_total: 10000,
          }),
        }),
      );
      expect(result.order).toBeDefined();
    });

    it('cupón 100% en cierre de mesa: impuesto 0, descuento base-only, total 0 y filas persistidas recalculadas', async () => {
      const { tx, posUser } = arrangeCashSale();
      jest.spyOn(service as any, 'calculatePosCouponDiscount').mockResolvedValue({
        coupon_id: 5, coupon_code: 'FREE', discount_amount: 11900,
      });
      tx.order_items.findMany.mockResolvedValue([{
        id: 17, product_id: 425, quantity: 1, total_price: 10000,
        tax_amount_item: 1900,
        order_item_taxes: [{ id: 90, tax_rate_id: 501, tax_type: TaxFiscalType.IVA, tax_rate: 0.19, tax_amount: 1900 }],
      }]);

      const result = await (service as any).applyPosPaymentToTableSession(
        tx, buildDto({ items: [] }), posUser, CONTEXT_STORE_ID,
      );

      expect(tx.orders.update).toHaveBeenCalledWith(expect.objectContaining({
        data: expect.objectContaining({
          subtotal_amount: 10000,
          tax_amount: 0,
          discount_amount: 10000,
          grand_total: 0,
        }),
      }));
      expect(tx.order_items.update).toHaveBeenCalledWith({
        where: { id: 17 }, data: { tax_amount_item: 0, discount_amount: 10000 },
      });
      expect(tx.order_item_taxes.update).toHaveBeenCalledWith({
        where: { id: 90 }, data: { tax_amount: 0 },
      });
      expect(result.discount_already_applied_to_lines).toBe(true);
    });

    it('P1-2: cerrar la mesa 3 veces con cupón fijo no compone el descuento (107.100 idéntico) y el mínimo de compra ve siempre el bruto 119.000', async () => {
      const { tx, posUser } = arrangeCashSale();
      const couponSpy = jest
        .spyOn(service as any, 'calculatePosCouponDiscount')
        .mockResolvedValue({
          coupon_id: 5, coupon_code: 'FIJO', discount_amount: 11900,
        });
      // Línea persistida con estado mutable: cada `update` del cierre la
      // sobrescribe como haría la base, y `findMany` la relee.
      const line: any = {
        id: 17, product_id: 425, quantity: 1, total_price: 100000,
        tax_rate: 0.19, tax_amount_item: 19000, discount_amount: null,
        order_item_taxes: [{
          id: 90, tax_rate_id: 501, tax_type: TaxFiscalType.IVA,
          tax_rate: 0.19, tax_amount: 19000,
        }],
      };
      tx.order_items.findMany.mockImplementation(async () => [line]);
      tx.order_items.update.mockImplementation(async ({ data }: any) => {
        Object.assign(line, data);
        return line;
      });
      tx.order_item_taxes.update.mockImplementation(async ({ data }: any) => {
        Object.assign(line.order_item_taxes[0], data);
        return line.order_item_taxes[0];
      });

      const grandTotals: number[] = [];
      for (let attempt = 0; attempt < 3; attempt++) {
        tx.orders.update.mockClear();
        await (service as any).applyPosPaymentToTableSession(
          tx, buildDto({ items: [] }), posUser, CONTEXT_STORE_ID,
        );
        const data = tx.orders.update.mock.calls[0][0].data;
        grandTotals.push(data.grand_total);
        expect(data.tax_amount).toBe(17100);
        expect(data.discount_amount).toBe(10000);
      }

      expect(grandTotals).toEqual([107100, 107100, 107100]);
      expect(line.discount_amount).toBe(10000);
      // El mínimo de compra del cupón se evalúa contra el bruto ORIGINAL.
      couponSpy.mock.calls.forEach((call) => expect(call[1]).toBe(119000));
    });

    it('conserva el impuesto persistido de una línea antigua aunque el catálogo actual no tenga asignación', async () => {
      const { tx, posUser } = arrangeCashSale();
      const oldTaxSnapshot = {
        tax_rate_id: 501, tax_type: TaxFiscalType.IVA,
        tax_rate: 0.19, tax_amount: 1900,
      };
      const existingLine = {
        id: 17, product_id: 425, quantity: 1, total_price: 10000,
        tax_amount_item: 1900, order_item_taxes: [oldTaxSnapshot],
      };
      tx.order_items.findMany.mockResolvedValue([existingLine]);
      const taxResolver = jest.spyOn(service as any, 'buildPosOrderItem');

      await (service as any).applyPosPaymentToTableSession(
        tx, buildDto({ items: [] }), posUser, CONTEXT_STORE_ID,
      );

      expect(taxResolver).not.toHaveBeenCalled();
      expect(tx.orders.update).toHaveBeenCalledWith(expect.objectContaining({
        data: expect.objectContaining({
          subtotal_amount: 10000,
          tax_amount: 1900,
          grand_total: 11900,
        }),
      }));
      expect(existingLine.order_item_taxes).toEqual([oldTaxSnapshot]);
      expect(tx.order_items.findMany).toHaveBeenCalledWith(expect.objectContaining({
        where: { order_id: 1001, cancelled_at: null },
      }));
    });

    it('E.6 mesa: calcula 10% del producto bruto sin sumar propina al subtotal o impuesto', async () => {
      const { tx, posUser } = arrangeCashSale();
      tx.stores = { findUnique: jest.fn().mockResolvedValue({ industries: ['restaurant'] }) };
      const resolveTipSpy = jest.spyOn(tipUtil, 'resolveTip');
      jest.spyOn(service as any, 'calculatePosPromotionQuote').mockResolvedValue({
        total_discount: 2000, applied: [],
      });
      tx.order_items.findMany.mockResolvedValue([{
        id: 17, quantity: 1, total_price: 100000,
        order_item_taxes: [{ tax_amount: 19000 }],
      }]);

      await (service as any).applyPosPaymentToTableSession(
        tx, buildDto({ tip_type: 'percentage', tip_value: 10, shipping_cost: 5000 }),
        posUser, CONTEXT_STORE_ID,
      );

      expect(resolveTipSpy).toHaveBeenCalledWith(
        expect.objectContaining({ tip_type: 'percentage', tip_value: 10 }),
        119000, expect.any(Function),
      );
      expect(tx.orders.update).toHaveBeenCalledWith(expect.objectContaining({
        data: expect.objectContaining({
          // Contrato 2026-09-28: promo 2000 bruto => descuento base 1680.67, IVA 18680.67.
          subtotal_amount: 100000, tax_amount: 18680.67,
          discount_amount: 1680.67, shipping_cost: 5000,
          tip_amount: 11900, tip_type: 'fixed', tip_value: 11900,
          grand_total: 133900,
        }),
      }));
    });
  });

  // QUI-783 — the `orders` table has `grand_total` but NO `total_amount`
  // column, so `result.order.total_amount` is always undefined. Both
  // post-commit `grand_total` reads must use the persisted
  // `result.order.grand_total`, never the frontend's `dto.total_amount`
  // estimate (which still carries the pre-coupon subtotal).
  //
  // `$transaction` is stubbed to resolve the canned post-commit result
  // directly: the in-transaction sale is not what these cases assert, and
  // running it would need hundreds of lines of unrelated mocks.
  describe('POS print settlement snapshot', () => {
    const STORE_ID = 1;
    const staleOrder = {
      id: 55,
      order_number: 'ORD-POS-55',
      state: 'created',
      grand_total: new Prisma.Decimal('100'),
      total_paid: new Prisma.Decimal('0'),
      remaining_balance: new Prisma.Decimal('100'),
      subtotal_amount: new Prisma.Decimal('100'),
      tax_amount: new Prisma.Decimal('19'),
      shipping_cost: new Prisma.Decimal('0'),
      tip_amount: new Prisma.Decimal('0'),
      order_items: [],
      store_id: STORE_ID,
      stores: { id: STORE_ID, organization_id: 1, industries: [] },
    };

    const runCreditSale = async (refreshedOrder: any) => {
      const contextSpy = jest
        .spyOn(RequestContextService, 'getContext')
        .mockReturnValue({ store_id: STORE_ID, organization_id: 1 } as any);
      const orderFindUnique = jest.fn().mockResolvedValue(refreshedOrder);
      const models = new Map<string, any>();
      const tx = new Proxy(
        {},
        {
          get: (_target, modelName: string) => {
            if (!models.has(modelName)) {
              models.set(
                modelName,
                new Proxy(
                  {},
                  {
                    get: (_model, method: string) => {
                      if (modelName === 'orders' && method === 'findUnique') {
                        return orderFindUnique;
                      }
                      return jest
                        .fn()
                        .mockResolvedValue(method === 'findMany' ? [] : null);
                    },
                  },
                ),
              );
            }
            return models.get(modelName);
          },
        },
      );

      (prisma as any).$transaction = jest.fn(async (callback: any) =>
        callback(tx),
      );
      jest.spyOn(service as any, 'createOrUpdateOrderFromPos').mockResolvedValue({
        order: staleOrder,
        hasSerialized: false,
        promotionsSnapshot: [],
        appliedPromotions: [],
        couponInfo: { coupon_id: null, coupon_code: null, discount_amount: 0 },
        kitchenFire: null,
        closedSessionId: null,
      });

      const result = await service.processPosPayment(
        {
          store_id: STORE_ID,
          currency: 'COP',
          items: [],
          payments: [],
          customer_id: null,
          requires_payment: false,
          is_draft: false,
        } as any,
        { id: 1, roles: ['super_admin'] },
      );

      contextSpy.mockRestore();
      return { result, orderFindUnique };
    };

    it('returns the fresh fully settled snapshot (including tip) and selects its fields', async () => {
      const refreshedOrder = {
        id: 55,
        order_number: 'ORD-POS-55',
        state: 'finished',
        grand_total: new Prisma.Decimal('119.25'),
        total_paid: new Prisma.Decimal('119.25'),
        remaining_balance: new Prisma.Decimal('0'),
        tip_amount: new Prisma.Decimal('19.25'),
        total_with_interest: null,
      };

      const { result, orderFindUnique } = await runCreditSale(refreshedOrder);

      expect(orderFindUnique).toHaveBeenCalledWith({
        where: { id: staleOrder.id },
        select: {
          id: true,
          order_number: true,
          state: true,
          grand_total: true,
          total_paid: true,
          remaining_balance: true,
          total_with_interest: true,
          tip_amount: true,
        },
      });
      expect(result.order).toMatchObject({
        grand_total: '119.25',
        total_paid: '119.25',
        remaining_balance: '0',
        // QUI-1436 — la confirmación necesita la propina para sumar el total.
        tip_amount: 19.25,
      });
      expect(result.order).not.toHaveProperty('total_with_interest');
      expect(result.order?.total_amount).toEqual(staleOrder.grand_total);
    });

    it('preserves exact decimal values larger than JavaScript safe integers', async () => {
      const exactAmount = '9007199254740993.25';
      const { result } = await runCreditSale({
        id: 55,
        order_number: 'ORD-POS-55',
        state: 'finished',
        grand_total: new Prisma.Decimal(exactAmount),
        total_paid: new Prisma.Decimal(exactAmount),
        remaining_balance: new Prisma.Decimal('0'),
      });

      expect(result.order).toMatchObject({
        grand_total: exactAmount,
        total_paid: exactAmount,
        remaining_balance: '0',
      });
    });

    it('omits non-finite decimal values from the settlement snapshot', async () => {
      const { result } = await runCreditSale({
        id: 55,
        order_number: 'ORD-POS-55',
        state: 'created',
        grand_total: new Prisma.Decimal('NaN'),
        total_paid: new Prisma.Decimal('Infinity'),
        remaining_balance: new Prisma.Decimal('0'),
      });

      expect(result.order).not.toHaveProperty('grand_total');
      expect(result.order).not.toHaveProperty('total_paid');
      expect(result.order).toHaveProperty('remaining_balance', '0');
    });

    it('returns a fresh partial balance rather than the stale fully unpaid snapshot', async () => {
      const { result } = await runCreditSale({
        id: 55,
        order_number: 'ORD-POS-55',
        state: 'created',
        grand_total: new Prisma.Decimal('119.25'),
        total_paid: new Prisma.Decimal('50'),
        remaining_balance: new Prisma.Decimal('69.25'),
      });

      expect(result.order).toMatchObject({
        total_paid: '50',
        remaining_balance: '69.25',
      });
    });

    it('omits settlement values when the refresh row is missing', async () => {
      const { result } = await runCreditSale(null);

      expect(result.order).not.toHaveProperty('grand_total');
      expect(result.order).not.toHaveProperty('total_paid');
      expect(result.order).not.toHaveProperty('remaining_balance');
    });
  });

  describe('processPosPayment post-commit grand_total (QUI-783)', () => {
    const CONTEXT_STORE_ID = 1;
    let contextSpy: jest.SpyInstance;

    const posUser: any = {
      id: 1,
      email: 'cajero@example.com',
      organization_id: 1,
      roles: ['super_admin'],
    };

    // Persisted order shape, as Prisma returns it: HAS `grand_total`,
    // NEVER `total_amount`. `total_amount` only exists on the DTO.
    const PERSISTED_GRAND_TOTAL = 90;
    const DTO_TOTAL_ESTIMATE = 100;

    const arrange = () => {
      contextSpy = jest
        .spyOn(RequestContextService, 'getContext')
        .mockReturnValue({
          store_id: CONTEXT_STORE_ID,
          organization_id: 1,
        } as any);
    };

    afterEach(() => {
      contextSpy?.mockRestore();
      jest.restoreAllMocks();
    });

    it('digital-payment site forwards the persisted grand_total, not the DTO estimate', async () => {
      arrange();
      (prisma as any).$transaction = jest.fn(async () => ({
        success: true,
        order: {
          id: 55,
          order_number: 'ORD Test 001',
          grand_total: PERSISTED_GRAND_TOTAL,
          currency: 'COP',
        },
        _digitalPaymentPending: true,
      }));

      const processTx = jest
        .spyOn(service as any, 'processPosPaymentTransaction')
        .mockResolvedValue({
          id: 7,
          amount: PERSISTED_GRAND_TOTAL,
          store_payment_method: { display_name: 'Wompi' },
          state: 'pending',
          transaction_id: 'txn_123',
          nextAction: { type: 'redirect', url: 'https://pay.test' },
        });

      const result = await service.processPosPayment(
        {
          store_id: CONTEXT_STORE_ID,
          currency: 'COP',
          customer_id: 77,
          items: [],
          payments: [],
          total_amount: DTO_TOTAL_ESTIMATE,
          requires_payment: true,
        } as any,
        posUser,
      );

      expect(processTx).toHaveBeenCalledTimes(1);
      const orderArg = processTx.mock.calls[0][1] as any;
      expect(orderArg.grand_total).toBe(PERSISTED_GRAND_TOTAL);
      expect(orderArg.grand_total).not.toBe(DTO_TOTAL_ESTIMATE);
      expect(result.payment).toMatchObject({ id: 7 });
    });

    it.each([
      ['wallet', [[7, 1]]],
      // Wompi se anuncia cuando la pasarela confirma: aquí saldría dos veces.
      ['wompi', []],
    ])('QUI-1499: el cobro con %s se anuncia a contabilidad %j', async (type, calls) => {
      arrange();
      (prisma as any).$transaction = jest.fn(async () => ({
        success: true,
        order: { id: 55, order_number: 'ORD Test 002', grand_total: PERSISTED_GRAND_TOTAL, currency: 'COP' },
        _digitalPaymentPending: true,
      }));
      jest.spyOn(service as any, 'processPosPaymentTransaction').mockResolvedValue({
        id: 7, amount: PERSISTED_GRAND_TOTAL, state: 'succeeded', transaction_id: 't',
        store_payment_method: { system_payment_method: { type } },
      });
      const announce = jest.spyOn(service, 'announceCounterPayment').mockResolvedValue(undefined);

      await service.processPosPayment(
        { store_id: CONTEXT_STORE_ID, currency: 'COP', customer_id: 77, items: [], payments: [], requires_payment: true } as any,
        posUser,
      );

      expect(announce.mock.calls).toEqual(calls);
    });

    // La app móvil guarda por aquí y no pide el envío a cocina aparte.
    describe('QUI-1484: lo guardado en caja va a cocina y la respuesta lo dice', () => {
      const outcome = { status: 'sent', result: { kitchen_ticket_id: 5, fired_item_ids: [1] } };
      const save = async (dto: Record<string, unknown> = {}, answer: unknown = outcome) => {
        arrange();
        (prisma as any).$transaction = jest.fn(async () => ({
          success: true, order: { id: 56, order_number: 'ORD Test 003', grand_total: 90, currency: 'COP' },
        }));
        const emitAsync = jest.fn().mockResolvedValue([answer]);
        (service as any).eventEmitter.emitAsync = emitAsync;
        const result = await service.processPosPayment(
          { store_id: CONTEXT_STORE_ID, currency: 'COP', items: [], payments: [], is_draft: true, ...dto } as any,
          posUser,
        );
        const asked = emitAsync.mock.calls.filter(([event]) => event === 'kitchen.auto_fire_requested');
        return { result, asked: asked.map(([, request]) => request) };
      };

      it('un borrador de mostrador se envía una vez, sin otra petición', async () => {
        const { result, asked } = await save();
        expect(asked).toEqual([{ store_id: CONTEXT_STORE_ID, order_id: 56, source: 'counter' }]);
        expect(result.kitchen_auto_fire).toEqual(outcome);
      });

      it('si el servidor no se encarga, la respuesta queda como siempre', async () => {
        const { result } = await save({}, null);
        expect(result).not.toHaveProperty('kitchen_auto_fire');
      });

      it.each([
        ['un domicilio espera el cobro', { delivery_type: 'home_delivery', shipping_method_id: 4 }],
        ['lo del chat lo pide quien crea la orden', { chat_origin: { conversation_id: 1 } }],
      ])('%s', async (_name, dto) => {
        const { result, asked } = await save(dto);
        expect(asked).toEqual([]);
        expect(result).not.toHaveProperty('kitchen_auto_fire');
      });
    });

    it('draft audit site snapshots the persisted grand_total, not total_amount', async () => {
      arrange();
      (prisma as any).$transaction = jest.fn(async () => ({
        success: true,
        order: {
          id: 56,
          order_number: 'ORD Test 002',
          grand_total: PERSISTED_GRAND_TOTAL,
          currency: 'COP',
        },
      }));

      const result = await service.processPosPayment(
        {
          store_id: CONTEXT_STORE_ID,
          currency: 'COP',
          items: [],
          payments: [],
          total_amount: DTO_TOTAL_ESTIMATE,
          is_draft: true,
        } as any,
        posUser,
      );

      expect((result as any)._isDraft).toBe(true);
      const audit = (service as any).auditService.logCustom as jest.Mock;
      expect(audit).toHaveBeenCalledTimes(1);
      const details = audit.mock.calls[0][3];
      expect(details.grand_total).toBe(PERSISTED_GRAND_TOTAL);
      expect(details.grand_total).not.toBe(DTO_TOTAL_ESTIMATE);
    });
  });

  describe('buildPosOrderItem — TaxesService.calculateProductTaxes contract (F-157/F-166)', () => {
    // F-157/F-166: la forma completa del contrato real
    // (`taxes.service.ts:174-179`: total_rate, total_tax_amount, base, total,
    // taxes[] con tax_rate_id/name/rate/tax_type/is_inclusive/amount/base por
    // tasa) sólo se transforma cuando HAY bruto declarado que difiere del
    // catálogo (`isPriceOverridden`, B.1/QUI-832): ahí `invertDeclaredGross`
    // (`payments.service.ts:2810-2882`, antes `rescaleTaxInfo`) toma
    // total_rate/total_tax_amount/base/total y sobrescribe base/amount POR
    // TASA desde el retorno de `resolveLineTotals`. Desde B.2/ADR-03,
    // `is_inclusive` YA NO se sobrescribe con el eco del solver: sobrevive el
    // flag DEL CATÁLOGO vía el spread `...tax`, así que de los 11 campos del
    // contrato ahora 5 sobreviven intactos hasta `order_item_taxes`:
    // `tax_rate_id`, `name` (-> `tax_name`), `rate` (-> `tax_rate`),
    // `tax_type` e `is_inclusive`.
    //
    // Los dos tests de abajo cubren el camino SIN bruto declarado (el `item`
    // no manda `final_unit_price` ni `total_price`): ahí `resolveLineTotals`
    // no se llama en absoluto (B.1 mata la rama que promovía `total_price` a
    // bruto) y `taxInfo` es `catalogTaxInfo` VERBATIM, así que los 11 campos
    // sobreviven intactos — incluido `tax_amount`, que es un eco directo de
    // `total_tax_amount`/`taxes[].amount` de `calculateProductTaxes`, no un
    // recompute del kernel. La aserción que de verdad importa en ambos tests
    // es `resolveLineTotalsMock` en cero llamadas: es la que impide que
    // QUI-832 (la tasa exclusiva re-liquidada sobre un total que ya la
    // incluye) reaparezca.
    const dtoStoreId = 1;

    const product = {
      id: 10,
      name: 'Producto con IVA exclusivo',
      sku: 'SKU-10',
      base_price: 10000,
      is_on_sale: false,
      sale_price: null,
      product_type: 'simple',
      allow_pos_price_override: true,
      cost_price: 6000,
      price_unit_quantity: null,
    };

    const posUser: any = {
      id: 1,
      email: 'cajero@example.com',
      organization_id: 1,
      roles: ['super_admin'],
    };

    // Tipo del contrato real anotado explícito (no inferido): es la pieza que
    // realmente ata el ensanche de ADR-10. Un fixture escrito a mano contra
    // este alias deja de compilar el día que `unclosed_residual_cents`/
    // `invalid_inputs`/`resolved_from` se vuelvan campos requeridos del
    // retorno real, sin que nadie tenga que acordarse de tocar este archivo.
    type CalcProductTaxesResult = Awaited<
      ReturnType<TaxesService['calculateProductTaxes']>
    >;

    afterEach(() => {
      jest.restoreAllMocks();
    });

    it('modo Plan: sin edición de precio, el servidor fija precio y nombre de la línea con la cotización del plan e ignora unit_price del cliente', async () => {
      const planProduct = { ...product, id: 77, name: 'Expedición Cabo de la Vela', product_type: 'service', service_pricing_type: 'package', requires_booking: true, base_price: 850000, allow_pos_price_override: false };
      const tx = { products: { findFirst: jest.fn().mockResolvedValue(planProduct) } };
      const quotePlanLine = jest.fn().mockResolvedValue({
        price: 3400000, unitPrice: 850000, priceMode: 'per_person', totalPax: 4, productName: planProduct.name,
      });
      (service as any).orderLineBookings = { quotePlanLine };
      calculateProductTaxesMock.mockImplementation(async (_id: number, price: number) => ({
        total_rate: 0, total_tax_amount: 0, base: price, total: price, taxes: [],
        unclosed_residual_cents: 0, invalid_inputs: [], resolved_from: 'catalog',
      }));
      // Sin edición del cajero el carrito no manda `final_unit_price`: el
      // `unit_price` del cliente nunca cuenta para un plan.
      const item = {
        product_id: 77, quantity: 1, product_name: 'Nombre del cliente',
        unit_price: 1, total_price: 1,
        booking: { date: '2030-01-10', pax_adults: 4 },
      };

      const result = await (service as any).buildPosOrderItem(tx, item, dtoStoreId, posUser, undefined);

      expect(quotePlanLine).toHaveBeenCalledWith(tx, {
        storeId: dtoStoreId, productId: 77, productVariantId: null, block: item.booking, quantity: item.quantity,
      });
      expect(calculateProductTaxesMock).toHaveBeenCalledWith(77, 3400000, expect.anything());
      expect(result.product_name).toBe('Expedición Cabo de la Vela (4 personas × $850.000)');
      expect(result.unit_price).toBe(3400000);
      expect(result.final_unit_price).toBe(3400000);
      expect(result.total_price).toBe(3400000);
      expect(result.is_price_overridden).toBeFalsy();
      delete (service as any).orderLineBookings;
    });

    describe('QUI-1153 — reserva para varias personas con el valor editado por el cajero', () => {
      const planProduct = { ...product, id: 77, name: 'Tour Cabo de la Vela', product_type: 'service', service_pricing_type: 'package', requires_booking: true, base_price: 850000 };
      const quote = { price: 3400000, unitPrice: 850000, priceMode: 'per_person', totalPax: 4, productName: planProduct.name };
      const noTaxAt = async (_id: number, price: number) => ({
        total_rate: 0, total_tax_amount: 0, base: price, total: price, taxes: [],
        unclosed_residual_cents: 0, invalid_inputs: [], resolved_from: 'catalog',
      });
      const editedItem = {
        product_id: 77, quantity: 1, unit_price: 3000000, final_unit_price: 3000000, total_price: 3000000,
        price_override_reason: 'Precio acordado con el grupo',
        booking: { date: '2030-01-10', pax_adults: 4 },
      };

      afterEach(() => {
        delete (service as any).orderLineBookings;
      });

      it('4 personas con el valor editado: la línea queda con el valor editado, marcada como precio editado y el nombre con el valor por persona que corresponde', async () => {
        const tx = { products: { findFirst: jest.fn().mockResolvedValue({ ...planProduct, allow_pos_price_override: true }) } };
        (service as any).orderLineBookings = { quotePlanLine: jest.fn().mockResolvedValue(quote) };
        calculateProductTaxesMock.mockImplementation(noTaxAt);

        const result = await (service as any).buildPosOrderItem(tx, editedItem, dtoStoreId, posUser, undefined);

        expect(result.unit_price).toBe(3000000);
        expect(result.final_unit_price).toBe(3000000);
        expect(result.total_price).toBe(3000000);
        expect(result.quantity).toBe(1);
        expect(result.is_price_overridden).toBe(true);
        expect(result.price_override_reason).toBe('Precio acordado con el grupo');
        expect(result.product_name).toBe('Tour Cabo de la Vela (4 personas × $750.000)');
      });

      it('un plan cuyo producto no permite editar el precio en POS rechaza el valor editado (no lo ignora en silencio)', async () => {
        const tx = { products: { findFirst: jest.fn().mockResolvedValue({ ...planProduct, allow_pos_price_override: false }) } };
        (service as any).orderLineBookings = { quotePlanLine: jest.fn().mockResolvedValue(quote) };
        calculateProductTaxesMock.mockImplementation(noTaxAt);

        await expect(
          (service as any).buildPosOrderItem(tx, editedItem, dtoStoreId, posUser, undefined),
        ).rejects.toMatchObject({ errorCode: 'POS_PRICE_OVERRIDE_NOT_ALLOWED_001' });
      });

      it('un cajero sin el permiso de editar precio no puede cobrar el plan con el valor editado', async () => {
        const tx = { products: { findFirst: jest.fn().mockResolvedValue({ ...planProduct, allow_pos_price_override: true }) } };
        (service as any).orderLineBookings = { quotePlanLine: jest.fn().mockResolvedValue(quote) };
        calculateProductTaxesMock.mockImplementation(noTaxAt);
        const cashier = { ...posUser, roles: ['cashier'], permissions: [] };

        await expect(
          (service as any).buildPosOrderItem(tx, editedItem, dtoStoreId, cashier, undefined),
        ).rejects.toMatchObject({ errorCode: 'AUTH_PERM_001' });
      });

      it('paquete por grupo con el valor editado: total editado y el nombre del paquete sin precio', async () => {
        const tx = { products: { findFirst: jest.fn().mockResolvedValue({ ...planProduct, allow_pos_price_override: true }) } };
        (service as any).orderLineBookings = {
          quotePlanLine: jest.fn().mockResolvedValue({ ...quote, priceMode: 'per_group', unitPrice: 3400000, groupSized: true }),
        };
        calculateProductTaxesMock.mockImplementation(noTaxAt);

        const result = await (service as any).buildPosOrderItem(tx, editedItem, dtoStoreId, posUser, undefined);

        expect(result.total_price).toBe(3000000);
        expect(result.product_name).toBe('Tour Cabo de la Vela (paquete para 4 personas)');
      });
    });

    describe('QUI-1158: precio editado autorizado en servicios (paquete, por persona y simple)', () => {
      const taxesAt = (price: number, opts?: { rate?: number; inclusive?: boolean }) => {
        const rate = opts?.rate ?? 0;
        if (rate <= 0) {
          return {
            total_rate: 0, total_tax_amount: 0, base: price, total: price, taxes: [],
            unclosed_residual_cents: 0, invalid_inputs: [], resolved_from: 'catalog',
          };
        }
        const inclusive = opts?.inclusive === true;
        const base = inclusive ? Math.round((price / (1 + rate)) * 100) / 100 : price;
        const tax = inclusive ? Math.round((price - base) * 100) / 100 : Math.round(price * rate * 100) / 100;
        return {
          total_rate: rate,
          total_tax_amount: tax,
          base,
          total: inclusive ? price : Math.round((base + tax) * 100) / 100,
          taxes: [
            {
              tax_rate_id: 501,
              name: `IVA ${Math.round(rate * 100)}%`,
              rate,
              tax_type: TaxFiscalType.IVA,
              is_inclusive: inclusive,
              amount: tax,
              base,
            },
          ],
          unclosed_residual_cents: 0,
          invalid_inputs: [],
          resolved_from: 'catalog',
        };
      };

      const cashierWithOverride: any = {
        id: 21,
        email: 'cajero@example.com',
        organization_id: 1,
        roles: ['cashier'],
        permissions: [{ name: 'store:pos:price_override', status: 'active' }],
      };

      const cashierWithoutOverride: any = {
        id: 22,
        email: 'sinpermiso@example.com',
        organization_id: 1,
        roles: ['cashier'],
        permissions: [],
      };

      afterEach(() => {
        delete (service as any).orderLineBookings;
      });

      it('paquete per_group (plan varios días) con precio editado autorizado conserva el precio editado en orden/ticket/factura', async () => {
        const planProduct = {
          ...product,
          id: 78,
          name: 'Tour Amazonas 3D/2N',
          product_type: 'service',
          service_pricing_type: 'package',
          requires_booking: true,
          plan_duration_days: 3,
          base_price: 1800000,
          allow_pos_price_override: true,
        };
        const tx = { products: { findFirst: jest.fn().mockResolvedValue(planProduct) } };
        (service as any).orderLineBookings = {
          quotePlanLine: jest.fn().mockResolvedValue({
            price: 1800000, unitPrice: 1800000, priceMode: 'per_group', totalPax: 3, productName: planProduct.name,
          }),
        };
        calculateProductTaxesMock.mockImplementation(async (_id: number, price: number) => taxesAt(price));

        const result = await (service as any).buildPosOrderItem(
          tx,
          {
            product_id: 78,
            quantity: 1,
            unit_price: 1500000,
            final_unit_price: 1500000,
            price_override_reason: 'Descuento cliente frecuente',
            booking: { date: '2030-02-10', pax_adults: 2, pax_children: 1 },
          },
          dtoStoreId,
          cashierWithOverride,
          undefined,
        );

        expect(result.final_unit_price).toBe(1500000);
        expect(result.unit_price).toBe(1500000);
        expect(result.total_price).toBe(1500000);
        expect(result.catalog_final_price).toBe(1800000);
        expect(result.is_price_overridden).toBe(true);
        expect(result.price_override_reason).toBe('Descuento cliente frecuente');
        expect(result.price_overridden_by_user_id).toBe(21);
        expect(result.product_name).toBe('Tour Amazonas 3D/2N (paquete para 3 personas)');
      });

      it('paquete per_person con precio editado autorizado e IVA 19% despeja impuestos y actualiza etiqueta por persona', async () => {
        const planProduct = {
          ...product,
          id: 79,
          name: 'Expedición Cabo de la Vela',
          product_type: 'service',
          service_pricing_type: 'package',
          requires_booking: true,
          base_price: 850000,
          allow_pos_price_override: true,
        };
        const tx = { products: { findFirst: jest.fn().mockResolvedValue(planProduct) } };
        (service as any).orderLineBookings = {
          quotePlanLine: jest.fn().mockResolvedValue({
            price: 3400000, unitPrice: 850000, priceMode: 'per_person', totalPax: 4, productName: planProduct.name,
          }),
        };
        calculateProductTaxesMock.mockImplementation(async (_id: number, price: number) =>
          taxesAt(price, { rate: 0.19, inclusive: true }),
        );

        const result = await (service as any).buildPosOrderItem(
          tx,
          {
            product_id: 79,
            quantity: 1,
            unit_price: 2352941.18,
            final_unit_price: 2800000,
            price_override_reason: 'Tarifa convenio',
            booking: { date: '2030-03-10', pax_adults: 4 },
          },
          dtoStoreId,
          cashierWithOverride,
          undefined,
        );

        expect(result.final_unit_price).toBe(2800000);
        expect(result.unit_price).toBeCloseTo(2352941.18, 2);
        expect(result.total_price).toBeCloseTo(2352941.18, 2);
        expect(result.tax_amount_item).toBeCloseTo(447058.82, 2);
        expect(result.is_price_overridden).toBe(true);
        expect(result.product_name).toBe('Expedición Cabo de la Vela (4 personas × $700.000)');
      });

      it('servicio simple (per_session) con precio editado autorizado conserva el precio editado', async () => {
        const simpleService = {
          ...product,
          id: 80,
          name: 'Masaje Relajante',
          product_type: 'service',
          service_pricing_type: 'per_session',
          requires_booking: true,
          base_price: 120000,
          allow_pos_price_override: true,
        };
        const tx = { products: { findFirst: jest.fn().mockResolvedValue(simpleService) } };
        (service as any).orderLineBookings = { quotePlanLine: jest.fn() };
        calculateProductTaxesMock.mockImplementation(async (_id: number, price: number) => taxesAt(price));

        const result = await (service as any).buildPosOrderItem(
          tx,
          {
            product_id: 80,
            quantity: 1,
            unit_price: 95000,
            final_unit_price: 95000,
            price_override_reason: 'Cortesía parcial',
            booking: { date: '2030-03-10', start_time: '10:00', end_time: '11:00' },
          },
          dtoStoreId,
          cashierWithOverride,
          undefined,
        );

        expect(result.final_unit_price).toBe(95000);
        expect(result.unit_price).toBe(95000);
        expect(result.is_price_overridden).toBe(true);
        expect(result.price_override_reason).toBe('Cortesía parcial');
      });

      it('paquete con allow_pos_price_override=false rechaza precio editado con POS_PRICE_OVERRIDE_NOT_ALLOWED_001', async () => {
        const lockedPlan = {
          ...product,
          id: 81,
          name: 'Tour Cerrado',
          product_type: 'service',
          service_pricing_type: 'package',
          requires_booking: true,
          base_price: 500000,
          allow_pos_price_override: false,
        };
        const tx = { products: { findFirst: jest.fn().mockResolvedValue(lockedPlan) } };
        (service as any).orderLineBookings = {
          quotePlanLine: jest.fn().mockResolvedValue({
            price: 1000000, unitPrice: 500000, priceMode: 'per_person', totalPax: 2, productName: lockedPlan.name,
          }),
        };
        calculateProductTaxesMock.mockImplementation(async (_id: number, price: number) => taxesAt(price));

        await expect(
          (service as any).buildPosOrderItem(
            tx,
            {
              product_id: 81,
              quantity: 1,
              unit_price: 800000,
              final_unit_price: 800000,
              booking: { date: '2030-03-10', pax_adults: 2 },
            },
            dtoStoreId,
            cashierWithOverride,
            undefined,
          ),
        ).rejects.toMatchObject({ errorCode: 'POS_PRICE_OVERRIDE_NOT_ALLOWED_001' });
      });

      it('paquete con allow_pos_price_override=true pero usuario sin permiso rechaza con AUTH_PERM_001', async () => {
        const editablePlan = {
          ...product,
          id: 82,
          name: 'Tour Editable',
          product_type: 'service',
          service_pricing_type: 'package',
          requires_booking: true,
          base_price: 500000,
          allow_pos_price_override: true,
        };
        const tx = { products: { findFirst: jest.fn().mockResolvedValue(editablePlan) } };
        (service as any).orderLineBookings = {
          quotePlanLine: jest.fn().mockResolvedValue({
            price: 1000000, unitPrice: 500000, priceMode: 'per_person', totalPax: 2, productName: editablePlan.name,
          }),
        };
        calculateProductTaxesMock.mockImplementation(async (_id: number, price: number) => taxesAt(price));

        await expect(
          (service as any).buildPosOrderItem(
            tx,
            {
              product_id: 82,
              quantity: 1,
              unit_price: 800000,
              final_unit_price: 800000,
              booking: { date: '2030-03-10', pax_adults: 2 },
            },
            dtoStoreId,
            cashierWithoutOverride,
            undefined,
          ),
        ).rejects.toMatchObject({ errorCode: 'AUTH_PERM_001' });
      });

      it('paquete con final_unit_price igual al precio del catálogo no activa la compuerta de edición ni requiere permiso', async () => {
        const lockedPlan = {
          ...product,
          id: 83,
          name: 'Tour Sin Edición Real',
          product_type: 'service',
          service_pricing_type: 'package',
          requires_booking: true,
          base_price: 500000,
          allow_pos_price_override: false,
        };
        const tx = { products: { findFirst: jest.fn().mockResolvedValue(lockedPlan) } };
        (service as any).orderLineBookings = {
          quotePlanLine: jest.fn().mockResolvedValue({
            price: 1000000, unitPrice: 500000, priceMode: 'per_person', totalPax: 2, productName: lockedPlan.name,
          }),
        };
        calculateProductTaxesMock.mockImplementation(async (_id: number, price: number) => taxesAt(price));

        const result = await (service as any).buildPosOrderItem(
          tx,
          {
            product_id: 83,
            quantity: 1,
            unit_price: 1000000,
            final_unit_price: 1000000,
            booking: { date: '2030-03-10', pax_adults: 2 },
          },
          dtoStoreId,
          cashierWithoutOverride,
          undefined,
        );

        expect(result.final_unit_price).toBe(1000000);
        expect(result.is_price_overridden).toBe(false);
        expect(result.product_name).toBe('Tour Sin Edición Real (2 personas × $500.000)');
      });
    });

    describe('modo Plan con variante y sin reserva previa', () => {
      const planProduct = { ...product, id: 77, name: 'Paquete 10 clases', product_type: 'service', service_pricing_type: 'package', requires_booking: true, base_price: 0, allow_pos_price_override: false };
      const taxesAt = (price: number) => ({
        total_rate: 0, total_tax_amount: 0, base: price, total: price, taxes: [],
        unclosed_residual_cents: 0, invalid_inputs: [], resolved_from: 'catalog',
      });
      const planItem = { product_id: 77, product_variant_id: 71, quantity: 1, unit_price: 0, booking: { date: '2030-01-10', pax_adults: 2 } };

      it('paquete con variante cobra la variante: la cotización del plan lleva la variante elegida y su total es el de la línea', async () => {
        const variant = { id: 71, sku: 'V71', price_override: 1200000, is_on_sale: false, sale_price: null, cost_price: null, service_pricing_type: null, service_duration_minutes: null };
        const tx = { products: { findFirst: jest.fn().mockResolvedValue(planProduct) }, product_variants: { findFirst: jest.fn().mockResolvedValue(variant) } };
        const quotePlanLine = jest.fn().mockResolvedValue({
          price: 1200000, unitPrice: 1200000, priceMode: 'per_group', totalPax: 2, productName: planProduct.name,
        });
        (service as any).orderLineBookings = { quotePlanLine };
        calculateProductTaxesMock.mockImplementation(async (_id: number, price: number) => taxesAt(price));

        const result = await (service as any).buildPosOrderItem(tx, planItem, 1, posUser, undefined);

        expect(quotePlanLine).toHaveBeenCalledWith(tx, expect.objectContaining({ productId: 77, productVariantId: 71 }));
        expect(result.unit_price).toBe(1200000);
        expect(result.product_name).toBe('Paquete 10 clases (paquete para 2 personas)');
        delete (service as any).orderLineBookings;
      });

      it('variante por hora de un producto Paquete no entra al flujo de plan: se cobra la variante como siempre', async () => {
        const variant = { id: 71, sku: 'V71', price_override: 50000, is_on_sale: false, sale_price: null, cost_price: null, service_pricing_type: 'per_hour', service_duration_minutes: 60 };
        const tx = { products: { findFirst: jest.fn().mockResolvedValue(planProduct) }, product_variants: { findFirst: jest.fn().mockResolvedValue(variant) } };
        const quotePlanLine = jest.fn();
        (service as any).orderLineBookings = { quotePlanLine };
        calculateProductTaxesMock.mockImplementation(async (_id: number, price: number) => taxesAt(price));

        const result = await (service as any).buildPosOrderItem(tx, planItem, 1, posUser, undefined);

        expect(quotePlanLine).not.toHaveBeenCalled();
        expect(result.unit_price).toBe(50000);
        delete (service as any).orderLineBookings;
      });

      it('un paquete sin «Requiere reserva previa» no es plan: se cobra al precio del catálogo', async () => {
        const tx = { products: { findFirst: jest.fn().mockResolvedValue({ ...planProduct, requires_booking: false, base_price: 850000 }) } };
        const quotePlanLine = jest.fn();
        (service as any).orderLineBookings = { quotePlanLine };
        calculateProductTaxesMock.mockImplementation(async (_id: number, price: number) => taxesAt(price));

        const result = await (service as any).buildPosOrderItem(tx, { ...planItem, product_variant_id: undefined }, 1, posUser, undefined);

        expect(quotePlanLine).not.toHaveBeenCalled();
        expect(result.unit_price).toBe(850000);
        delete (service as any).orderLineBookings;
      });
    });

    // QUI-1152 — la nota de un servicio agendado lleva `[BOOKING:{...}]`. Al cobrar,
    // un producto sin descripción tomaba la nota completa como descripción y el
    // carrito del POS mostraba el JSON al recargar la orden.
    describe('QUI-1152 — la descripción de la línea nunca lleva el marcador de la reserva', () => {
      const serviceProduct = { ...product, id: 88, name: 'Tour Playa Blanca', product_type: 'service', service_pricing_type: 'fixed', base_price: 30000 };
      const marker = '[BOOKING:{"date":"2026-12-12","start_time":"09:00","end_time":"10:00","provider_name":"Ana Gómez","notes":""}]';
      const sell = async (over: Record<string, unknown>) => {
        const tx = { products: { findFirst: jest.fn().mockResolvedValue(serviceProduct) } };
        (service as any).orderLineBookings = { quotePlanLine: jest.fn() };
        calculateProductTaxesMock.mockImplementation(async (_id: number, price: number) => ({
          total_rate: 0, total_tax_amount: 0, base: price, total: price, taxes: [],
          unclosed_residual_cents: 0, invalid_inputs: [], resolved_from: 'catalog',
        }));
        try {
          return await (service as any).buildPosOrderItem(
            tx, { product_id: 88, quantity: 1, unit_price: 30000, ...over }, dtoStoreId, posUser, undefined,
          );
        } finally {
          delete (service as any).orderLineBookings;
        }
      };

      it('copia solo el texto de la persona y la nota conserva la reserva', async () => {
        const result = await sell({ notes: `Traer bloqueador ${marker}` });

        expect(result.description).toBe('Traer bloqueador');
        expect(result.notes).toBe(`Traer bloqueador ${marker}`);
      });

      it('una nota que solo trae la reserva no deja descripción', async () => {
        const result = await sell({ notes: marker });

        expect(result.description).toBeFalsy();
        expect(result.notes).toBe(marker);
      });

      it('sin reserva todo sigue igual: la nota pasa a la descripción y una descripción propia gana', async () => {
        expect((await sell({ notes: 'Sin cebolla' })).description).toBe('Sin cebolla');
        expect((await sell({ notes: `Otra ${marker}`, description: 'Descripción del producto' })).description).toBe(
          'Descripción del producto',
        );
      });
    });

    it('propaga tax_rate_id/name/rate/tax_type hasta order_item_taxes; total/rate/is_inclusive recomputan vía el kernel real de resolveLineTotals (F-157/F-166)', async () => {
      const tx = {
        products: { findFirst: jest.fn().mockResolvedValue(product) },
      };
      const item = { product_id: product.id, quantity: 1, unit_price: 0 };

      const catalogTaxes: CalcProductTaxesResult = {
        total_rate: 0.19,
        total_tax_amount: 1900,
        base: 10000,
        total: 11900,
        taxes: [
          {
            tax_rate_id: 501,
            name: 'INC 19%',
            rate: 0.19,
            tax_type: TaxFiscalType.INC,
            is_inclusive: false,
            amount: 1900,
            base: 10000,
          },
        ],
        // B.3/ADR-10: campos que el ensanche de `calculateProductTaxes`
        // agrega al contrato real — un catálogo sin residuo ni entradas
        // inválidas es el caso normal.
        unclosed_residual_cents: 0,
        invalid_inputs: [],
        resolved_from: 'catalog',
      };
      calculateProductTaxesMock.mockResolvedValue(catalogTaxes);

      // B.1/QUI-832: el `item` no declara `final_unit_price` (y el móvil
      // tampoco manda `total_price` aquí), así que `resolveDeclaredGrossUnitPrice`
      // devuelve `null` → `isPriceOverridden = false` → `buildPosOrderItem`
      // usa `catalogTaxInfo` VERBATIM, sin volver a pasarlo por el kernel.
      const result = await (service as any).buildPosOrderItem(
        tx,
        item,
        dtoStoreId,
        posUser,
        undefined,
      );

      expect(calculateProductTaxesMock).toHaveBeenCalledWith(
        product.id,
        10000,
        expect.objectContaining({ client: tx, store_id: dtoStoreId }),
      );

      // B.1: sin bruto declarado no hay nada que re-despejar — el guard de
      // línea 0 llamadas es la aserción que de verdad impide la reincidencia
      // de QUI-832 (una tasa exclusiva NUNCA se re-liquida sobre un total que
      // ya la incluye). Las de dinero de abajo son consecuencia de ésta.
      expect(resolveLineTotalsMock).toHaveBeenCalledTimes(0);

      // `catalogTaxInfo` pasa intacto: `unit_price` (= `taxInfo.base`) es el
      // NETO del catálogo (10000), no el bruto (11900) — antes del fix
      // `invertDeclaredGross` (entonces `rescaleTaxInfo`) recibía ese bruto
      // como si NINGUNA tasa fuera inclusiva y el kernel volvía a sumar la
      // tasa exclusiva encima
      // (QUI-832: 11900 × 0,19 = 2261). `final_unit_price`/`catalog_final_price`
      // siguen en 11900 porque siguen siendo el precio con impuesto del
      // catálogo (10000 + 1900), que el fix no toca.
      expect(result.unit_price).toBe(10000);
      expect(result.final_unit_price).toBe(11900);
      expect(result.catalog_final_price).toBe(11900);
      // Sin override, `tax_amount_item`/`tax_rate` SON el passthrough directo
      // de `total_tax_amount`/`total_rate` de `calculateProductTaxes` — no hay
      // recompute porque no hay resolve.
      expect(result.tax_amount_item).toBe(1900);
      expect(result.tax_rate).toBeCloseTo(0.19);
      expect(result.order_item_taxes.create).toHaveLength(1);
      expect(result.order_item_taxes.create[0]).toMatchObject({
        // Los 4 campos que SÍ sobreviven intactos desde calculateProductTaxes:
        tax_rate_id: 501,
        tax_name: 'INC 19%',
        tax_rate: 0.19,
        tax_type: TaxFiscalType.INC,
        // Eco directo del `amount` del catálogo (1900) — ya no hay recompute
        // del kernel que lo duplique (QUI-832 corregido):
        tax_amount: 1900,
        is_inclusive: false,
      });
    });

    it('sin bruto declarado, tax_amount_item es el passthrough real de calculateProductTaxes para una tasa distinta — no hay constante congelada detrás (F-166/B.1)', async () => {
      // Antes del fix de F-166, `resolveLineTotals` era un
      // `jest.fn().mockReturnValue({...fijo...})`: cualquier tasa que se le
      // pasara devolvía SIEMPRE 1900/19%. Este caso usa una tasa distinta
      // (10% en vez de 19%) para demostrar que el resultado depende de
      // verdad de lo que devuelve `calculateProductTaxes`, no de una
      // constante congelada. Tras B.1, sin bruto declarado el guard de
      // catálogo ni siquiera llama a `resolveLineTotals` (ver aserción de
      // abajo): `tax_amount_item` es el eco directo de `total_tax_amount`
      // (1000 = 11000 × 0,10), no un recompute del kernel.
      const tx = {
        products: { findFirst: jest.fn().mockResolvedValue(product) },
      };
      const item = { product_id: product.id, quantity: 1, unit_price: 0 };

      const catalogTaxes: CalcProductTaxesResult = {
        total_rate: 0.1,
        total_tax_amount: 1000,
        base: 10000,
        total: 11000,
        taxes: [
          {
            tax_rate_id: 777,
            name: 'IVA 10%',
            rate: 0.1,
            tax_type: TaxFiscalType.IVA,
            is_inclusive: false,
            amount: 1000,
            base: 10000,
          },
        ],
        unclosed_residual_cents: 0,
        invalid_inputs: [],
        resolved_from: 'catalog',
      };
      calculateProductTaxesMock.mockResolvedValue(catalogTaxes);

      const result = await (service as any).buildPosOrderItem(
        tx,
        item,
        dtoStoreId,
        posUser,
        undefined,
      );

      expect(resolveLineTotalsMock).toHaveBeenCalledTimes(0);
      expect(result.tax_amount_item).toBe(1000);
      expect(result.order_item_taxes.create[0]).toMatchObject({
        tax_rate_id: 777,
        tax_name: 'IVA 10%',
        tax_rate: 0.1,
        tax_type: TaxFiscalType.IVA,
        tax_amount: 1000,
      });
    });

    it('V-2/B.4 — número de producción: base 5.200.000 con IVA 19% exclusivo persiste 6.188.000 (no la reincidencia 7.363.720 de la orden 5928), y G-1 no registra mismatch', async () => {
      // Mismo catálogo que la orden 5928 (B.1/B.3), llevado hasta el snapshot
      // completo vía `buildPosOrderItem` en vez de sólo `TaxesService` en
      // aislado (eso ya lo cubre
      // `taxes-calculate-product-taxes.regression.spec.ts`). Sin bruto
      // declarado (`item` no manda `final_unit_price`), B.1 impide que este
      // camino llegue a `invertDeclaredGross` — la aserción en cero llamadas
      // es la que de verdad impide la reincidencia de QUI-832.
      const tx = {
        products: {
          findFirst: jest
            .fn()
            .mockResolvedValue({ ...product, base_price: 5200000 }),
        },
      };
      const item = { product_id: product.id, quantity: 1, unit_price: 0 };

      const catalogTaxes: CalcProductTaxesResult = {
        total_rate: 0.19,
        total_tax_amount: 988000,
        base: 5200000,
        total: 6188000,
        taxes: [
          {
            tax_rate_id: 900,
            name: 'IVA 19%',
            rate: 0.19,
            tax_type: TaxFiscalType.IVA,
            is_inclusive: false,
            amount: 988000,
            base: 5200000,
          },
        ],
        unclosed_residual_cents: 0,
        invalid_inputs: [],
        resolved_from: 'catalog',
      };
      calculateProductTaxesMock.mockResolvedValue(catalogTaxes);

      const errorSpy = jest.spyOn((service as any).logger, 'error');

      const result = await (service as any).buildPosOrderItem(
        tx,
        item,
        dtoStoreId,
        posUser,
        undefined,
      );

      expect(resolveLineTotalsMock).toHaveBeenCalledTimes(0);
      expect(result.unit_price).toBe(5200000);
      expect(result.total_price).toBe(5200000);
      expect(result.tax_amount_item).toBe(988000);
      expect(result.final_unit_price).toBe(6188000);
      expect(result.catalog_final_price).toBe(6188000);

      // G-1 (ADR-11): con la línea sana, la compuerta de escritura no debe
      // registrar `pos.line_gross_mismatch`.
      const mismatchCalls = errorSpy.mock.calls.filter(
        ([payload]) =>
          (payload as any)?.event === 'pos.line_gross_mismatch',
      );
      expect(mismatchCalls).toHaveLength(0);
    });

    /** ADR-10: la asignación fiscal actual no es una compuerta de cobro. */
    describe('buildPosOrderItem — línea nueva sin impuesto en POS mesa', () => {
      const tx = {
        products: { findFirst: jest.fn().mockResolvedValue(product) },
      };
      const item = { product_id: product.id, quantity: 1, unit_price: 0 };
      const taxless: CalcProductTaxesResult = {
        total_rate: 0,
        total_tax_amount: 0,
        base: 10000,
        total: 10000,
        taxes: [],
        unclosed_residual_cents: 0,
        invalid_inputs: [],
        resolved_from: 'catalog',
        has_tax_assignment: false,
      };

      it.each([false, true, undefined])(
        'cobra con impuesto cero cuando has_tax_assignment=%s',
        async (has_tax_assignment) => {
          calculateProductTaxesMock.mockResolvedValue({
            ...taxless,
            has_tax_assignment,
          });
          const result = await (service as any).buildPosOrderItem(
            tx, item, dtoStoreId, posUser, undefined, 123,
          );
          expect(result.tax_amount_item).toBe(0);
          expect(result.final_unit_price).toBe(10000);
          expect(result.order_item_taxes).toBeUndefined();
        },
      );

      it.each(['block', 'warn', 'off', undefined] as const)(
        'ignora la configuración legada tax_line_gate=%s para la línea sin impuesto',
        async (severity) => {
          const settingsRead = jest.spyOn(
            (service as any).settingsService,
            'getSettings',
          ).mockResolvedValue({ pos: { tax_line_gate: severity } });
          const falseWarning = jest.spyOn((service as any).logger, 'warn');
          calculateProductTaxesMock.mockResolvedValue(taxless);

          const result = await (service as any).buildPosOrderItem(
            tx, item, dtoStoreId, posUser, undefined, 123,
          );

          expect(result.tax_amount_item).toBe(0);
          expect(result.final_unit_price).toBe(10000);
          expect(result.order_item_taxes).toBeUndefined();
          expect(settingsRead).not.toHaveBeenCalled();
          expect(falseWarning.mock.calls.some(([message]) =>
            String(message).includes('pos_table_line_tax_unresolvable'),
          )).toBe(false);
        },
      );
    });

    describe('buildPosOrderItem — adiciones en venta inmediata (QUI-1277)', () => {
      const tx = { products: { findFirst: jest.fn().mockResolvedValue(product) } };
      const snapshot = (option_id: number) => ({
        option_id, group_name: 'Ingredientes', option_name: `Ingrediente ${option_id}`, scope: 'per_unit',
        price_delta: new Prisma.Decimal(5000), component_type: 'ingredient', component_product_id: 100 + option_id,
        component_variant_id: null, quantity: new Prisma.Decimal(30), uom: 'g',
      });
      afterEach(() => {
        (service as any).optionPricingService = undefined;
      });

      it('pizza de 45.000 con dos ingredientes de 5.000 se cobra a 55.000 y guarda sus dos adiciones', async () => {
        calculateProductTaxesMock.mockResolvedValue({
          total_rate: 0, total_tax_amount: 0, base: 45000, total: 45000, taxes: [],
          unclosed_residual_cents: 0, invalid_inputs: [], resolved_from: 'catalog', has_tax_assignment: false,
        });
        (service as any).optionPricingService = {
          resolve: jest.fn().mockResolvedValue({
            unit_price_delta: new Prisma.Decimal(10000),
            snapshots: [snapshot(11), snapshot(12)],
          }),
        };
        // El cliente declara otro precio en `unit_price`: manda el del servidor.
        const result = await (service as any).buildPosOrderItem(
          tx, { product_id: product.id, quantity: 1, unit_price: 1, option_ids: [11, 12] }, dtoStoreId, posUser, undefined, 123,
        );
        expect(result.final_unit_price).toBe(55000);
        expect(Number(result.total_price)).toBe(55000);
        expect(result.order_item_options.create).toEqual([
          expect.objectContaining({ store_id: dtoStoreId, option_id: 11 }),
          expect.objectContaining({ store_id: dtoStoreId, option_id: 12 }),
        ]);
      });
    });

    /**
     * F-013 — el espejo de la compuerta G-1 en la rama custom usaba
     * `taxInfo.base`, un campo que `calculateTaxCategoryTaxes` nunca
     * devuelve (`undefined + monto = NaN`, y `roundMoney` colapsa `NaN` a
     * `0` en silencio): cualquier ítem personalizado con categoría de
     * impuesto disparaba un 409 falso. G-1 vive hoy en el punto común
     * (`buildOrderItemSnapshot`) y sólo lee valores YA REDONDEADOS del
     * `orderItem` a punto de persistirse — nunca `taxInfo.base` — así que
     * el escenario que originaba el `NaN` ya no es alcanzable. Este test
     * prueba el camino custom END TO END (no aislado) para que una
     * regresión futura que reintroduzca `taxInfo.base` en la rama custom
     * se vea aquí.
     */
    describe('buildPosOrderItem — ítem custom no dispara G-1 en falso (F-013)', () => {
      afterEach(() => {
        jest.restoreAllMocks();
      });

      it('ítem personalizado con categoría IVA 19% no registra pos.line_gross_mismatch', async () => {
        const tx = {
          stores: {
            findUnique: jest.fn().mockResolvedValue({ organization_id: 1 }),
          },
          tax_categories: {
            findFirst: jest.fn().mockResolvedValue({
              id: 9,
              is_inclusive: false,
              tax_rates: [{ id: 91, name: 'IVA 19%', rate: 0.19 }],
            }),
          },
        };
        const item = {
          item_type: 'custom',
          product_name: 'Instalación',
          quantity: 1,
          unit_price: 150000,
          tax_category_id: 9,
        };

        const errorSpy = jest.spyOn((service as any).logger, 'error');

        const result = await (service as any).buildPosOrderItem(
          tx,
          item,
          dtoStoreId,
          posUser,
          undefined,
        );

        const mismatchCalls = errorSpy.mock.calls.filter(
          ([payload]) => (payload as any)?.event === 'pos.line_gross_mismatch',
        );
        expect(mismatchCalls).toHaveLength(0);
        expect(result.final_unit_price).toBeCloseTo(178500, 2);
      });
    });

    /**
     * F-052 — la rama custom no tiene `product_tax_assignments` (no hay
     * producto): el único sitio con el flag INCLUIDO/AGREGADO para su
     * categoría es `tax_categories.is_inclusive`. Antes se hardcodeaba
     * `false`: una categoría inclusiva usada en un ítem custom persistía
     * `order_item_taxes.is_inclusive = false` y `needsOrderLineTaxSplit`
     * (invoicing) partía el XML DIAN al revés con los importes cuadrando
     * igual — el modo de falla que ADR-03 llama "el único real" del diseño.
     */
    /**
     * P2-3 — la base del ítem personalizado sale del kernel: truncada a
     * centavos y con base + cuota = bruto persistido. Antes `final / 1.19`
     * persistía 840.3361344… y el bruto `unit_price × 1.19` sin truncar.
     */
    describe('buildPosOrderItem — ítem custom con base del kernel (P2-3)', () => {
      afterEach(() => jest.restoreAllMocks());
      const txFor = () => ({
        stores: { findUnique: jest.fn().mockResolvedValue({ organization_id: 1 }) },
        tax_categories: {
          findFirst: jest.fn().mockResolvedValue({
            id: 9, is_inclusive: true,
            tax_rates: [{ id: 91, name: 'IVA 19%', rate: 0.19 }],
          }),
        },
      });

      it('bruto declarado 1000 IVA 19%: base 840.34, cuota 159.66, bruto 1000', async () => {
        const result = await (service as any).buildPosOrderItem(
          txFor(),
          { item_type: 'custom', product_name: 'Servicio', quantity: 1, unit_price: 0, final_unit_price: 1000, tax_category_id: 9 },
          dtoStoreId, posUser, undefined,
        );
        expect(result.unit_price).toBe(840.34);
        expect(result.tax_amount_item).toBe(159.66);
        expect(result.final_unit_price).toBe(1000);
        expect(Math.round(result.unit_price * 100) + Math.round(result.tax_amount_item * 100))
          .toBe(Math.round(result.final_unit_price * 100));
      });

      it('precio base 999.99 IVA 19%: base exacta, cuota truncada, bruto = base + cuota', async () => {
        const result = await (service as any).buildPosOrderItem(
          txFor(),
          { item_type: 'custom', product_name: 'Servicio', quantity: 1, unit_price: 999.99, tax_category_id: 9 },
          dtoStoreId, posUser, undefined,
        );
        expect(result.unit_price).toBe(999.99);
        expect(result.tax_amount_item).toBe(189.99);
        expect(result.final_unit_price).toBe(1189.98);
      });
    });

    describe('buildPosOrderItem — ítem custom persiste is_inclusive de la categoría (F-052)', () => {
      afterEach(() => {
        jest.restoreAllMocks();
      });

      it('categoría marcada is_inclusive=true se persiste en order_item_taxes, no hardcodeada a false', async () => {
        const tx = {
          stores: {
            findUnique: jest.fn().mockResolvedValue({ organization_id: 1 }),
          },
          tax_categories: {
            findFirst: jest.fn().mockResolvedValue({
              id: 9,
              is_inclusive: true,
              tax_rates: [{ id: 91, name: 'IVA 19% incluido', rate: 0.19 }],
            }),
          },
        };
        const item = {
          item_type: 'custom',
          product_name: 'Servicio con IVA incluido',
          quantity: 1,
          unit_price: 0,
          final_unit_price: 119000,
          tax_category_id: 9,
        };

        const result = await (service as any).buildPosOrderItem(
          tx,
          item,
          dtoStoreId,
          posUser,
          undefined,
        );

        expect(result.order_item_taxes.create).toHaveLength(1);
        expect(result.order_item_taxes.create[0]).toMatchObject({
          tax_rate_id: 91,
          is_inclusive: true,
        });
      });

      it('categoría sin is_inclusive (default false) sigue persistiendo false — sin regresión', async () => {
        const tx = {
          stores: {
            findUnique: jest.fn().mockResolvedValue({ organization_id: 1 }),
          },
          tax_categories: {
            findFirst: jest.fn().mockResolvedValue({
              id: 9,
              tax_rates: [{ id: 91, name: 'IVA 19%', rate: 0.19 }],
            }),
          },
        };
        const item = {
          item_type: 'custom',
          product_name: 'Instalación',
          quantity: 1,
          unit_price: 150000,
          tax_category_id: 9,
        };

        const result = await (service as any).buildPosOrderItem(
          tx,
          item,
          dtoStoreId,
          posUser,
          undefined,
        );

        expect(result.order_item_taxes.create[0]).toMatchObject({
          is_inclusive: false,
        });
      });
    });

    /**
     * QUI-INC — la línea AD-HOC (`product_id = NULL`, `item_type='custom'`)
     * persistía el `tax_rate_id`/`tax_name`/`tax_rate` REALES de la categoría
     * y fabricaba `tax_type='iva'`, porque `calculateTaxCategoryTaxes` nunca
     * devolvía el tipo y `buildOrderItemSnapshot` lo completaba con
     * `?? 'iva'`. Evidencia de producción (tienda 105, Pollo Árabe, sólo
     * recauda INC): `order_item_taxes.id=130`, `tax_rate_id=68`,
     * `tax_name='INC'`, `tax_rate=0.08000`, `tax_type='iva'` — mientras la
     * fila hermana del MISMO `tax_rate_id` nacida del catálogo (`id=111`)
     * decía `tax_type='inc'`. El XML DIAN transmitió lo persistido y la DIAN
     * aceptó un "IVA del 8 %" que no existe en Colombia (0/5/19).
     *
     * El test fija los CUATRO campos juntos: el defecto no era que faltara
     * uno, era que unos salían de la fila 68 y otro de un default local.
     */
    describe('buildPosOrderItem — la línea ad-hoc hereda el tipo fiscal de su categoría (QUI-INC)', () => {
      afterEach(() => {
        jest.restoreAllMocks();
      });

      // Réplica de `tax_categories.id=96` de la tienda 105: INC, inclusivo
      // por mandato legal (Art. 512-9 ET: el INC va incluido en el precio al
      // público), con su única tasa `tax_rates.id=68` al 8 %.
      const incCategoryTx = () => ({
        stores: {
          findUnique: jest.fn().mockResolvedValue({ organization_id: 1 }),
        },
        tax_categories: {
          findFirst: jest.fn().mockResolvedValue({
            id: 96,
            name: 'INC',
            tax_type: 'inc',
            is_inclusive: true,
            tax_rates: [{ id: 68, name: 'INC', rate: 0.08 }],
          }),
        },
      });

      it('persiste tax_type="inc" e is_inclusive=true (no "iva"/false) para un ítem sin product_id', async () => {
        const item = {
          item_type: 'custom',
          // El defecto vivía justo acá: sin `product_id` no hay
          // `product_tax_assignments` y la categoría es la única fuente.
          product_id: null,
          product_name: 'Test sin factura',
          quantity: 1,
          unit_price: 0,
          final_unit_price: 10800,
          tax_category_id: 96,
        };

        const result = await (service as any).buildPosOrderItem(
          incCategoryTx(),
          item,
          dtoStoreId,
          posUser,
          undefined,
        );

        expect(result.products).toBeUndefined();
        expect(result.order_item_taxes.create).toHaveLength(1);
        // Los cuatro campos de la MISMA fila 68 — ninguno inventado.
        expect(result.order_item_taxes.create[0]).toMatchObject({
          tax_rate_id: 68,
          tax_name: 'INC',
          tax_type: 'inc',
          is_inclusive: true,
        });
        expect(Number(result.order_item_taxes.create[0].tax_rate)).toBeCloseTo(
          0.08,
          5,
        );
      });

      it('categoría sin tax_type sigue cayendo a "iva" — el default canónico, resuelto en la categoría', async () => {
        const tx = {
          stores: {
            findUnique: jest.fn().mockResolvedValue({ organization_id: 1 }),
          },
          tax_categories: {
            findFirst: jest.fn().mockResolvedValue({
              id: 9,
              tax_rates: [{ id: 91, name: 'IVA 19%', rate: 0.19 }],
            }),
          },
        };
        const item = {
          item_type: 'custom',
          product_id: null,
          product_name: 'Instalación',
          quantity: 1,
          unit_price: 150000,
          tax_category_id: 9,
        };

        const result = await (service as any).buildPosOrderItem(
          tx,
          item,
          dtoStoreId,
          posUser,
          undefined,
        );

        expect(result.order_item_taxes.create[0]).toMatchObject({
          tax_rate_id: 91,
          tax_type: 'iva',
        });
      });

      it('categoría no resoluble rechaza con POS_CUSTOM_ITEM_TAX_CATEGORY_UNRESOLVABLE_001 en vez de inventar el tributo', async () => {
        const tx = {
          stores: {
            findUnique: jest.fn().mockResolvedValue({ organization_id: 1 }),
          },
          tax_categories: { findFirst: jest.fn().mockResolvedValue(null) },
        };
        const item = {
          item_type: 'custom',
          product_id: null,
          product_name: 'Ítem sin categoría válida',
          quantity: 1,
          unit_price: 1000,
          tax_category_id: 4242,
        };

        // Se afirma el `errorCode` exacto: un `toBeInstanceOf` pasaría con
        // cualquier guarda anterior y no fijaría esta compuerta.
        await expect(
          (service as any).buildPosOrderItem(
            tx,
            item,
            dtoStoreId,
            posUser,
            undefined,
          ),
        ).rejects.toMatchObject({
          errorCode:
            ErrorCodes.POS_CUSTOM_ITEM_TAX_CATEGORY_UNRESOLVABLE_001.code,
        });
      });

      it('sin tax_category_id NO escribe fila alguna — ausencia de impuesto, no un IVA inventado', async () => {
        const tx = {
          stores: {
            findUnique: jest.fn().mockResolvedValue({ organization_id: 1 }),
          },
          tax_categories: { findFirst: jest.fn() },
        };
        const item = {
          item_type: 'custom',
          product_id: null,
          product_name: 'Propina',
          quantity: 1,
          unit_price: 5000,
        };

        const result = await (service as any).buildPosOrderItem(
          tx,
          item,
          dtoStoreId,
          posUser,
          undefined,
        );

        expect(result.order_item_taxes).toBeUndefined();
        expect(tx.tax_categories.findFirst).not.toHaveBeenCalled();
      });
    });

    describe('buildOrderItemSnapshot — G-1 gate (ADR-11/B.4): registra, no lanza', () => {
      // G-1 evaluado directo sobre `buildOrderItemSnapshot`, sin pasar por
      // `buildPosOrderItem`: aísla la compuerta del resto del pipeline (el
      // camino sano hasta aquí ya lo cubre el test de arriba). Los valores
      // reproducen LITERAL el ejemplo de ADR-11/design-P1-code.md §6 para la
      // orden 5928: el bruto reconstruido (`unit_price + tax_amount_item`)
      // da `6.188.000 + 1.175.720 = 7.363.720`, que diverge de
      // `final_unit_price` (`6.188.000`) con delta `1.175.720` — el defecto
      // que el predicado viejo (`|unit_price × tax_rate − tax_amount_item| ≤
      // 0,02`) no podía ver porque era internamente consistente.
      const baseParams = {
        item: {},
        productName: 'Producto con IVA exclusivo',
        itemType: 'physical',
        quantity: 1,
        lineUnits: 1,
        catalogUnitPrice: 5200000,
        catalogFinalPrice: 6188000,
        costPrice: null,
      };

      it('registra pos.line_gross_mismatch con los diez campos y NO lanza', () => {
        const errorSpy = jest.spyOn((service as any).logger, 'error');

        let result: any;
        expect(() => {
          result = (service as any).buildOrderItemSnapshot({
            ...baseParams,
            unitBasePrice: 6188000,
            finalUnitPrice: 6188000,
            isPriceOverridden: true,
            productId: 10,
            storeId: 3,
            userId: 42,
            taxInfo: {
              total_rate: 0.19,
              total_tax_amount: 1175720,
              taxes: [
                {
                  tax_rate_id: 900,
                  name: 'IVA 19%',
                  rate: 0.19,
                  tax_type: TaxFiscalType.IVA,
                  is_inclusive: false,
                  amount: 1175720,
                },
              ],
            },
          });
        }).not.toThrow();

        // La compuerta REGISTRA, no bloquea (ADR-11): el snapshot se
        // construye y se devuelve igual, con los valores tal como se iban a
        // persistir.
        expect(result.final_unit_price).toBe(6188000);

        expect(errorSpy).toHaveBeenCalledWith({
          event: 'pos.line_gross_mismatch',
          store_id: 3,
          user_id: 42,
          product_id: 10,
          resolved_from: 'custom',
          unit_price: 6188000,
          tax_amount_item: 1175720,
          weight: 0,
          final_unit_price: 6188000,
          computed_gross_unit_price: 7363720,
          delta: 1175720,
        });
      });

      it('con la línea sana (bruto reconstruido == final_unit_price) no registra nada', () => {
        const errorSpy = jest.spyOn((service as any).logger, 'error');

        (service as any).buildOrderItemSnapshot({
          ...baseParams,
          unitBasePrice: 5200000,
          finalUnitPrice: 6188000,
          isPriceOverridden: false,
          productId: 10,
          storeId: 3,
          userId: 42,
          taxInfo: {
            total_rate: 0.19,
            total_tax_amount: 988000,
            taxes: [
              {
                tax_rate_id: 900,
                name: 'IVA 19%',
                rate: 0.19,
                tax_type: TaxFiscalType.IVA,
                is_inclusive: false,
                amount: 988000,
              },
            ],
          },
        });

        const mismatchCalls = errorSpy.mock.calls.filter(
          ([payload]) =>
            (payload as any)?.event === 'pos.line_gross_mismatch',
        );
        expect(mismatchCalls).toHaveLength(0);
      });

      // P2-3 — umbral alineado con la compuerta de dinero (1 ¢, en centavos
      // enteros). Antes toleraba 2 ¢ (`>= 3`, herencia del `> 0.02` en
      // floats). El residuo closest-below que el kernel ya reportó no se
      // duplica como error.
      it('P2-4: la línea del POS pasa por la compuerta I-1 sin violación (base de la métrica)', () => {
        const warnSpy = jest.spyOn(Logger.prototype, 'warn');
        (service as any).buildOrderItemSnapshot({
          ...baseParams,
          quantity: 3,
          lineUnits: 3,
          unitBasePrice: 925.93,
          finalUnitPrice: 1000,
          isPriceOverridden: false,
          productId: 10,
          storeId: 3,
          userId: 42,
          taxInfo: { total_rate: 0.08, total_tax_amount: 74.07, taxes: [] },
        });
        const violations = warnSpy.mock.calls.filter(
          ([payload]) => (payload as any)?.event === 'orders.line_total_invariant_violation',
        );
        expect(violations).toHaveLength(0);
      });

      it('P2-3: delta de 0¢ no registra', () => {
        const errorSpy = jest.spyOn((service as any).logger, 'error');
        (service as any).buildOrderItemSnapshot({
          ...baseParams,
          unitBasePrice: 13603.12,
          finalUnitPrice: 13603.12,
          isPriceOverridden: false,
          productId: 10,
          storeId: 3,
          userId: 42,
          taxInfo: { total_rate: 0, total_tax_amount: 0, taxes: [] },
        });
        const mismatchCalls = errorSpy.mock.calls.filter(
          ([payload]) => (payload as any)?.event === 'pos.line_gross_mismatch',
        );
        expect(mismatchCalls).toHaveLength(0);
      });

      it('P2-3: delta de 1¢ (13603.13 vs 13603.12) SÍ registra — antes se toleraba', () => {
        const errorSpy = jest.spyOn((service as any).logger, 'error');
        (service as any).buildOrderItemSnapshot({
          ...baseParams,
          unitBasePrice: 13603.13,
          finalUnitPrice: 13603.12,
          isPriceOverridden: false,
          productId: 10,
          storeId: 3,
          userId: 42,
          taxInfo: { total_rate: 0, total_tax_amount: 0, taxes: [] },
        });
        const mismatchCalls = errorSpy.mock.calls.filter(
          ([payload]) => (payload as any)?.event === 'pos.line_gross_mismatch',
        );
        expect(mismatchCalls).toHaveLength(1);
        expect(mismatchCalls[0][0]).toMatchObject({ delta: 0.01 });
      });

      it('P2-3: 1¢ explicado por el residuo closest-below ya reportado no se duplica', () => {
        const errorSpy = jest.spyOn((service as any).logger, 'error');
        (service as any).buildOrderItemSnapshot({
          ...baseParams,
          unitBasePrice: 13603.11,
          finalUnitPrice: 13603.12,
          isPriceOverridden: false,
          productId: 10,
          storeId: 3,
          userId: 42,
          taxInfo: {
            total_rate: 0, total_tax_amount: 0, taxes: [], unclosed_residual_cents: 1,
          },
        });
        const mismatchCalls = errorSpy.mock.calls.filter(
          ([payload]) => (payload as any)?.event === 'pos.line_gross_mismatch',
        );
        expect(mismatchCalls).toHaveLength(0);
      });
    });

    describe('caja leída con su código, cobrada por el Cajero', () => {
      const CODE = '7700000000066';
      const cashier = { id: 7, permissions: ['store:pos:access', 'store:orders:create'], roles: ['cashier'] };
      let allowsEditing: boolean;

      const charge = async (extra: Record<string, unknown>, inclusive: boolean | null = null) => {
        const tx: any = {
          price_tiers: {
            findMany: jest.fn().mockResolvedValue([
              { id: 5, name: 'Caja x6', is_active: true, is_package_unit: true, units_per_package: 6, discount_percentage: 0, adjustment_type: 'percent_discount', adjustment_value: null, amount_scope: 'per_unit' },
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
          products: {
            findFirst: jest.fn().mockResolvedValue({
              id: 1, name: 'Cerveza', base_price: 6000, product_type: 'physical',
              allow_pos_price_override: allowsEditing, price_unit_quantity: 1,
            }),
          },
        };
        const taxes = new TaxesService({} as any, {} as any);
        (service as any).priceResolverService = new PriceResolverService();
        (service as any).taxes_service = {
          resolveLineTotals: taxes.resolveLineTotals.bind(taxes),
          calculateProductTaxes: async (_id: number, price: number) => {
            const rates = inclusive == null ? [] : [{ rate: 0.19, is_inclusive: inclusive }];
            const totals = taxes.resolveLineTotals(price, rates);
            return { ...totals, total_rate: inclusive == null ? 0 : 0.19, taxes: [] };
          },
        };
        const item = { product_id: 1, quantity: 1, unit_price: 6000, applied_price_tier_id: 5, ...extra } as any;
        const [tier] = await resolveTierSnapshotsForItems(tx, [item], cashier as any);
        return (service as any).buildPosOrderItem(tx, item, 1, cashier, tier);
      };
      beforeEach(() => (allowsEditing = false));

      it.each([
        ['sin impuesto', null, 30000, 30000],
        ['IVA agregado', false, 30000, 35700],
        ['IVA incluido', true, 25210.09, 30000],
      ])('%s: cobra la caja y descuenta 6 unidades', async (_name, inclusive, unit, final) => {
        const row = await charge({ scanned_barcode: CODE }, inclusive);
        expect([Number(row.unit_price), Number(row.final_unit_price)]).toEqual([unit, final]);
        expect(Number(row.stock_units_consumed)).toBe(6);
        expect(row.applied_price_tier).toEqual({ connect: { id: 5 } });
      });

      it('sin el código, elegir la caja sigue pidiendo el permiso', async () => {
        await expect(charge({})).rejects.toMatchObject({ errorCode: 'PRICING_TIER_PERMISSION_DENIED' });
      });

      it.each([false, true])('un precio alterado en la pantalla no se cobra (producto editable: %s)', async (editable) => {
        allowsEditing = editable;
        await expect(charge({ scanned_barcode: CODE, final_unit_price: 100 })).rejects.toBeDefined();
      });
    });

    describe('buildOrderItemSnapshot — destino de la línea (QUI-999)', () => {
      const params = (item: Record<string, unknown>, lineDestination?: unknown) => ({
        item,
        productName: 'Torta',
        itemType: 'prepared',
        quantity: 1,
        lineUnits: 1,
        catalogUnitPrice: 20000,
        catalogFinalPrice: 20000,
        costPrice: null,
        unitBasePrice: 20000,
        finalUnitPrice: 20000,
        isPriceOverridden: false,
        productId: 10,
        storeId: 3,
        userId: 42,
        tierSnap: null,
        taxInfo: { total_rate: 0, total_tax_amount: 0, taxes: [] },
        ...(lineDestination !== undefined ? { lineDestination } : {}),
      });

      it('una línea a producción persiste el destino y skip_kds=true aunque el cliente diga false', () => {
        const row = (service as any).buildOrderItemSnapshot(
          params(
            { skip_kds: false },
            { destination: 'production', skip_kds: true, choosable: true },
          ),
        );
        expect(row.fulfillment_destination).toBe('production');
        expect(row.skip_kds).toBe(true);
      });

      it('una línea a cocina fuerza skip_kds=false aunque el cliente diga true', () => {
        const row = (service as any).buildOrderItemSnapshot(
          params(
            { skip_kds: true },
            { destination: 'kds', skip_kds: false, choosable: false },
          ),
        );
        expect(row.fulfillment_destination).toBe('kds');
        expect(row.skip_kds).toBe(false);
      });

      it('sin decisión de matriz (tienda no restaurante / legacy) conserva el skip_kds del cliente y no escribe destino', () => {
        const row = (service as any).buildOrderItemSnapshot(
          params({ skip_kds: true }),
        );
        expect(row.skip_kds).toBe(true);
        expect(row).not.toHaveProperty('fulfillment_destination');
      });
    });

    describe('buildOrderItemSnapshot — stock_units_consumed de la línea de PESO legado', () => {
      const params = (item: Record<string, unknown>, tierSnap: unknown = null) => ({
        item,
        productName: 'Queso costeño',
        itemType: 'physical',
        quantity: 1,
        lineUnits: 0.18,
        catalogUnitPrice: 20000,
        catalogFinalPrice: 20000,
        costPrice: null,
        unitBasePrice: 20000,
        finalUnitPrice: 20000,
        isPriceOverridden: false,
        productId: 10,
        storeId: 3,
        userId: 42,
        tierSnap,
        taxInfo: { total_rate: 0, total_tax_amount: 0, taxes: [] },
      });

      it('el snapshot ya no confía en el número del cliente: lo calcula el servidor', () => {
        const row = (service as any).buildOrderItemSnapshot(
          params({ weight: 0.18, weight_unit: 'kg', stock_units_consumed: 180 }),
        );
        expect(row.quantity).toBe(1);
        expect(row.stock_units_consumed).toBeNull();
      });

      it('la presentación de la tarifa sigue mandando', () => {
        const row = (service as any).buildOrderItemSnapshot(
          params(
            { weight: 0.18, stock_units_consumed: 180 },
            { tier_id: 1, tier_name: 'Bulto', stock_units_consumed: 50 },
          ),
        );
        expect(row.stock_units_consumed).toBe(50);
      });

      it('una línea por pieza ignora el número del payload', () => {
        const row = (service as any).buildOrderItemSnapshot(
          params({ stock_units_consumed: 180000 }),
        );
        expect(row.stock_units_consumed).toBeNull();
      });
    });

    describe('applyWeightStockUnits — el servidor calcula las unidades de stock de la pesada', () => {
      const KG = { code: 'kg', dimension: 'mass', factor_to_base: '1000' };
      const G = { code: 'g', dimension: 'mass', factor_to_base: '1' };
      const txWith = (stockUom: unknown) => ({
        products: {
          findMany: jest.fn().mockResolvedValue([{ id: 10, stock_uom: stockUom }]),
        },
        units_of_measure: { findMany: jest.fn().mockResolvedValue([KG, G]) },
      });
      const apply = async (
        tx: unknown,
        item: Record<string, unknown>,
        tierSnap: unknown = null,
      ) => {
        const snapshot: Record<string, unknown> = { stock_units_consumed: null };
        await (service as any).applyWeightStockUnits(tx, snapshot, item, 10, tierSnap);
        return snapshot.stock_units_consumed;
      };

      it('0,180 kg con stock en g persiste 180 aunque el cliente no lo mande', async () => {
        await expect(apply(txWith(G), { weight: 0.18, weight_unit: 'kg' })).resolves.toBe(180);
      });

      it('stock en kg: 0,180 kg persiste 1, nunca 0 (aunque el cliente mande 0)', async () => {
        await expect(
          apply(txWith(KG), { weight: 0.18, weight_unit: 'kg', stock_units_consumed: 0 }),
        ).resolves.toBe(1);
      });

      it('stock en kg: 0,4 ⇒ 1 y 0,5 ⇒ 1', async () => {
        await expect(apply(txWith(KG), { weight: 0.4, weight_unit: 'kg' })).resolves.toBe(1);
        await expect(apply(txWith(KG), { weight: 0.5, weight_unit: 'kg' })).resolves.toBe(1);
      });

      it('producto de peso SIN stock_uom: null (histórico, decisión pendiente)', async () => {
        await expect(
          apply(txWith(null), { weight: 0.18, weight_unit: 'kg', stock_units_consumed: 180 }),
        ).resolves.toBeNull();
      });

      it('la presentación de la tarifa sigue mandando y no consulta nada', async () => {
        const tx = txWith(G);
        const snapshot: Record<string, unknown> = { stock_units_consumed: 50 };
        await (service as any).applyWeightStockUnits(
          tx,
          snapshot,
          { weight: 0.18, weight_unit: 'kg' },
          10,
          { tier_id: 1, tier_name: 'Bulto', stock_units_consumed: 50 },
        );
        expect(snapshot.stock_units_consumed).toBe(50);
        expect(tx.products.findMany).not.toHaveBeenCalled();
      });

      it('una línea por pieza no se toca', async () => {
        const tx = txWith(G);
        await expect(apply(tx, { stock_units_consumed: 180000 })).resolves.toBeNull();
        expect(tx.products.findMany).not.toHaveBeenCalled();
      });
    });
  });

  /**
   * F-196 (B.2) — el camino de override de `invertDeclaredGross` por fin
   * tiene tests. Es el cambio de comportamiento más delicado de B.2 (fuerza
   * `is_inclusive: true` en TODAS las tasas al invertir un bruto declarado,
   * ADR-01) y se desplegaba sin una sola aserción sobre su aritmética.
   */
  describe('buildPosOrderItem — camino override con bruto declarado (F-196)', () => {
    const dtoStoreId = 1;

    const product = {
      id: 10,
      name: 'Producto con IVA exclusivo',
      sku: 'SKU-10',
      base_price: 10000,
      is_on_sale: false,
      sale_price: null,
      product_type: 'simple',
      allow_pos_price_override: true,
      cost_price: 6000,
      price_unit_quantity: null,
    };

    const posUser: any = {
      id: 1,
      email: 'cajero@example.com',
      organization_id: 1,
      roles: ['super_admin'],
    };

    type CalcProductTaxesResult = Awaited<
      ReturnType<TaxesService['calculateProductTaxes']>
    >;

    const catalogExclusive = (): CalcProductTaxesResult => ({
      total_rate: 0.19,
      total_tax_amount: 1900,
      base: 10000,
      total: 11900,
      taxes: [
        {
          tax_rate_id: 501,
          name: 'IVA 19%',
          rate: 0.19,
          tax_type: TaxFiscalType.IVA,
          is_inclusive: false,
          amount: 1900,
          base: 10000,
        },
      ],
      unclosed_residual_cents: 0,
      invalid_inputs: [],
      resolved_from: 'catalog',
    });

    const txFor = (p: any) => ({
      products: { findFirst: jest.fn().mockResolvedValue(p) },
    });

    it('bruto declarado con tasa exclusiva: UNA llamada al solver, tasas forzadas a inclusivas, se cobra el bruto declarado', async () => {
      calculateProductTaxesMock.mockResolvedValue(catalogExclusive());
      // Bruto declarado 13.000 ≠ catálogo 11.900 ⇒ override, con permiso.
      const item = {
        product_id: product.id,
        quantity: 1,
        final_unit_price: 13000,
      };

      const result = await (service as any).buildPosOrderItem(
        txFor(product),
        item,
        dtoStoreId,
        posUser,
        undefined,
      );

      // (1) El kernel corre exactamente UNA vez — nunca dos (el doble
      // resolve era QUI-832).
      expect(resolveLineTotalsMock).toHaveBeenCalledTimes(1);
      // (2) El solver recibe TODAS las tasas como inclusivas: describe el
      // INPUT (bruto declarado), no el catálogo (ADR-01).
      const ratesArg = resolveLineTotalsMock.mock.calls[0][1] as any[];
      expect(ratesArg).toHaveLength(1);
      expect(ratesArg.every((r) => r.is_inclusive === true)).toBe(true);
      // (3) El total cobrado es EL BRUTO DECLARADO, no el bruto × (1+r).
      expect(result.final_unit_price).toBe(13000);
      expect(result.is_price_overridden).toBe(true);
      // Y el flag persistido sigue siendo el del catálogo (ADR-03).
      expect(result.order_item_taxes.create[0].is_inclusive).toBe(false);
    });

    it('mixto (una inclusiva + una exclusiva): el forzado a true también cubre la exclusiva', async () => {
      const mixed: CalcProductTaxesResult = {
        total_rate: 0.24,
        total_tax_amount: 2400,
        base: 10000,
        total: 12400,
        taxes: [
          {
            tax_rate_id: 501,
            name: 'IVA 19%',
            rate: 0.19,
            tax_type: TaxFiscalType.IVA,
            is_inclusive: false,
            amount: 1900,
            base: 10000,
          },
          {
            tax_rate_id: 502,
            name: 'INC 5%',
            rate: 0.05,
            tax_type: TaxFiscalType.INC,
            is_inclusive: true,
            amount: 500,
            base: 10000,
          },
        ],
        unclosed_residual_cents: 0,
        invalid_inputs: [],
        resolved_from: 'catalog',
      };
      calculateProductTaxesMock.mockResolvedValue(mixed);
      const item = {
        product_id: product.id,
        quantity: 1,
        final_unit_price: 13000,
      };

      const result = await (service as any).buildPosOrderItem(
        txFor(product),
        item,
        dtoStoreId,
        posUser,
        undefined,
      );

      expect(resolveLineTotalsMock).toHaveBeenCalledTimes(1);
      const ratesArg = resolveLineTotalsMock.mock.calls[0][1] as any[];
      expect(ratesArg).toHaveLength(2);
      expect(ratesArg.every((r) => r.is_inclusive === true)).toBe(true);
      expect(result.final_unit_price).toBe(13000);
    });

    it('F-070: sin permiso de override el rechazo trae error_code tipado', async () => {
      calculateProductTaxesMock.mockResolvedValue(catalogExclusive());
      const item = {
        product_id: product.id,
        quantity: 1,
        final_unit_price: 13000,
      };
      const tx = txFor({ ...product, allow_pos_price_override: false });

      let caught: any;
      try {
        await (service as any).buildPosOrderItem(
          tx,
          item,
          dtoStoreId,
          posUser,
          undefined,
        );
      } catch (e) {
        caught = e;
      }

      expect(caught).toBeDefined();
      expect(caught.errorCode).toBe('POS_PRICE_OVERRIDE_NOT_ALLOWED_001');
    });

    describe('QUI-1090 S7: servicio por hora cobra precio × horas en el POS', () => {
      const hourly = {
        ...product,
        id: 20,
        name: 'Guía turístico',
        base_price: 50000,
        product_type: 'service',
        service_pricing_type: 'per_hour',
        service_duration_minutes: 180,
        allow_pos_price_override: true,
        cost_price: null,
      };
      const untaxed = (_id: number, price: number): CalcProductTaxesResult => ({
        total_rate: 0,
        total_tax_amount: 0,
        base: price,
        total: price,
        taxes: [],
        unclosed_residual_cents: 0,
        invalid_inputs: [],
        resolved_from: 'catalog',
      });

      it('3 h con base 50.000 → línea de 150.000 (mismo resolver que ecommerce y reservas)', async () => {
        calculateProductTaxesMock.mockImplementation(async (id: number, price: number) => untaxed(id, price));
        const result = await (service as any).buildPosOrderItem(
          txFor(hourly),
          { product_id: hourly.id, quantity: 1, final_unit_price: 150000 },
          dtoStoreId,
          posUser,
          undefined,
        );
        expect(calculateProductTaxesMock).toHaveBeenCalledWith(hourly.id, 150000, expect.anything());
        expect(result.catalog_unit_price).toBe(150000);
        expect(result.final_unit_price).toBe(150000);
        expect(result.is_price_overridden).toBe(false);
      });

      it('con override manual de 100.000 gana el precio del cajero', async () => {
        calculateProductTaxesMock.mockImplementation(async (id: number, price: number) => untaxed(id, price));
        const result = await (service as any).buildPosOrderItem(
          txFor(hourly),
          { product_id: hourly.id, quantity: 1, final_unit_price: 100000, price_override_reason: 'Cortesía' },
          dtoStoreId,
          posUser,
          undefined,
        );
        expect(result.catalog_unit_price).toBe(150000);
        expect(result.final_unit_price).toBe(100000);
        expect(result.is_price_overridden).toBe(true);
      });

      it('por sesión no multiplica (regresión)', async () => {
        calculateProductTaxesMock.mockImplementation(async (id: number, price: number) => untaxed(id, price));
        const result = await (service as any).buildPosOrderItem(
          txFor({ ...hourly, service_pricing_type: 'per_session' }),
          { product_id: hourly.id, quantity: 1, final_unit_price: 50000 },
          dtoStoreId,
          posUser,
          undefined,
        );
        expect(result.final_unit_price).toBe(50000);
        expect(result.is_price_overridden).toBe(false);
      });
    });

    it('F-222: 1¢ real (declarado 13603.13 vs catálogo 13603.12) SÍ es override aunque el float diga que no', async () => {
      // El par canónico: Math.abs(13603.13-13603.12) = 0.00999999999839...,
      // así que el `>= 0.01` viejo NO armaba el guard y la venta pasaba como
      // precio de catálogo. En centavos enteros difieren en 1¢: es override.
      calculateProductTaxesMock.mockResolvedValue({
        ...catalogExclusive(),
        total: 13603.12,
      });
      const item = {
        product_id: product.id,
        quantity: 1,
        final_unit_price: 13603.13,
      };
      const tx = txFor({ ...product, allow_pos_price_override: false });

      let caught: any;
      try {
        await (service as any).buildPosOrderItem(
          tx,
          item,
          dtoStoreId,
          posUser,
          undefined,
        );
      } catch (e) {
        caught = e;
      }

      expect(caught).toBeDefined();
      expect(caught.errorCode).toBe('POS_PRICE_OVERRIDE_NOT_ALLOWED_001');
    });

    it('alquiler por tarifa de estación: el precio de catálogo esperado es la cotización de la reserva, no una edición de precio (S2)', async () => {
      calculateProductTaxesMock.mockResolvedValue({
        ...catalogExclusive(),
        base: 36000,
        total: 42840,
      });
      const bookings = {
        findFirst: jest.fn().mockResolvedValue({ quoted_amount: 36000 }),
      };
      const tx = {
        products: {
          findFirst: jest.fn().mockResolvedValue({
            ...product,
            allow_pos_price_override: false,
            rental_pricing_mode: 'station_rate',
          }),
        },
        bookings,
      };

      const result = await (service as any).buildPosOrderItem(
        tx,
        { product_id: product.id, quantity: 1, unit_price: 36000, final_unit_price: 42840 },
        dtoStoreId,
        posUser,
        undefined,
      );

      expect(bookings.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ product_id: product.id, quoted_amount: 36000 }),
        }),
      );
      expect(calculateProductTaxesMock).toHaveBeenCalledWith(
        product.id,
        36000,
        expect.anything(),
      );
      expect(result.is_price_overridden).toBe(false);
    });

    it('alquiler por tarifa de estación sin reserva que respalde el precio: sigue rigiendo el rechazo de override', async () => {
      calculateProductTaxesMock.mockResolvedValue(catalogExclusive());
      const tx = {
        products: {
          findFirst: jest.fn().mockResolvedValue({
            ...product,
            allow_pos_price_override: false,
            rental_pricing_mode: 'station_rate',
          }),
        },
        bookings: { findFirst: jest.fn().mockResolvedValue(null) },
      };

      await expect(
        (service as any).buildPosOrderItem(
          tx,
          { product_id: product.id, quantity: 1, unit_price: 13000, final_unit_price: 13000 },
          dtoStoreId,
          posUser,
          undefined,
        ),
      ).rejects.toMatchObject({ errorCode: 'POS_PRICE_OVERRIDE_NOT_ALLOWED_001' });
    });
  });

  /**
   * Hallazgo 4 (CP-post-QUI-832, paso 6) — la compuerta `fixed_base` de
   * `invertDeclaredGross` es código defensivo sin productor real hoy
   * (`calculateProductTaxes` nunca emite `fixed_base`), así que se fija por
   * código de error: una tasa con base propia rechaza con
   * `POS_DECLARED_GROSS_FIXED_BASE_001` en vez de repartirse en silencio
   * como tasa ordinaria. Se afirma el `errorCode` exacto — un
   * `toBeInstanceOf(VendixHttpException)` pasaría con cualquier guarda
   * anterior y no fijaría esta compuerta.
   */
  describe('invertDeclaredGross — compuerta fixed_base (hallazgo 4)', () => {
    it('tasa con base propia rechaza con POS_DECLARED_GROSS_FIXED_BASE_001', async () => {
      // Literal casteado, no derivado del tipo de `calculateProductTaxes`:
      // el productor real nunca trae `fixed_base` y el test debe seguir
      // describiendo el contrato aunque su firma cambie.
      const source = {
        total_rate: 0.19,
        total_tax_amount: 19000,
        base: 100000,
        total: 119000,
        taxes: [
          {
            tax_rate_id: 501,
            name: 'AIU-test',
            rate: 0.19,
            tax_type: TaxFiscalType.IVA,
            is_inclusive: true,
            amount: 19000,
            base: 100000,
            fixed_base: 100000,
          },
        ],
        unclosed_residual_cents: 0,
        invalid_inputs: [],
        resolved_from: 'catalog',
      } as any;
      // `invertDeclaredGross` es privado y síncrono: se invoca por índice y
      // se envuelve en una promesa inmediata para afirmar el rechazo con el
      // código exacto.
      await expect(
        (async () => (service as any).invertDeclaredGross(source, 119000))(),
      ).rejects.toMatchObject({
        errorCode: ErrorCodes.POS_DECLARED_GROSS_FIXED_BASE_001.code,
      });
    });
  });

  /**
   * F-014 (B.2) — las dos tuberías de redondeo divergen 1¢ con `lineUnits`
   * fraccionario y más de una tasa. No se afirma una igualdad que no existe:
   * se fija la tolerancia `|Σ OIT − TAI × L| ≤ 0,01 × n_tasas`, ejercitada
   * con el caso calculado del hallazgo (base 10,06; 19% + 8%; L = 2,5).
   */
  describe('buildPosOrderItem — tolerancia de redondeo multi-tasa (F-014)', () => {
    it('|Σ order_item_taxes − tax_amount_item × lineUnits| ≤ 0,01 × n_tasas', async () => {
      const dtoStoreId = 1;
      const product: any = {
        id: 11,
        name: 'Mixto 19+8',
        sku: 'SKU-11',
        base_price: 10.06,
        is_on_sale: false,
        sale_price: null,
        product_type: 'simple',
        allow_pos_price_override: true,
        cost_price: 6,
        price_unit_quantity: null,
      };
      const posUser: any = {
        id: 1,
        email: 'cajero@example.com',
        organization_id: 1,
        roles: ['super_admin'],
      };
      // Cuotas del hallazgo: [1,91 ; 0,80], total 2,71.
      calculateProductTaxesMock.mockResolvedValue({
        total_rate: 0.27,
        total_tax_amount: 2.71,
        base: 10.06,
        total: 12.77,
        taxes: [
          {
            tax_rate_id: 501,
            name: 'IVA 19%',
            rate: 0.19,
            tax_type: TaxFiscalType.IVA,
            is_inclusive: false,
            amount: 1.91,
            base: 10.06,
          },
          {
            tax_rate_id: 502,
            name: 'IVA 8%',
            rate: 0.08,
            tax_type: TaxFiscalType.IVA,
            is_inclusive: false,
            amount: 0.8,
            base: 10.06,
          },
        ],
        unclosed_residual_cents: 0,
        invalid_inputs: [],
        resolved_from: 'catalog',
      });
      const tx = {
        products: { findFirst: jest.fn().mockResolvedValue(product) },
      };
      const item = { product_id: product.id, quantity: 2.5, unit_price: 0 };

      const result = await (service as any).buildPosOrderItem(
        tx,
        item,
        dtoStoreId,
        posUser,
        undefined,
      );

      const rows = result.order_item_taxes.create as any[];
      expect(rows).toHaveLength(2);
      const sumOit = rows.reduce((s, r) => s + Number(r.tax_amount), 0);
      const bound = 0.01 * rows.length;
      expect(Math.abs(sumOit - result.tax_amount_item * 2.5)).toBeLessThanOrEqual(
        bound + 1e-9,
      );
    });
  });

  /**
   * F-018 (B.2) — la rama custom truncaba en float y ADR-04 asciende esas
   * filas a autoritativas. Cada cuota pasa por `truncMoney` (DIAN Anexo 1.9
   * §11.2) y el total es la suma de cuotas truncadas.
   */
  describe('calculateTaxCategoryTaxes — C3/H13 non-sales categories', () => {
    it.each([
      ['ica', 'TAX_ICA_NOT_SALES_TAX_001'],
      ['withholding', 'TAX_WITHHOLDING_NOT_SALES_TAX_001'],
    ])('rejects a %s category declared by id', async (taxType, code) => {
      const tx = {
        stores: {
          findUnique: jest.fn().mockResolvedValue({ organization_id: 1 }),
        },
        tax_categories: {
          findFirst: jest.fn().mockResolvedValue({
            id: 9,
            tax_type: taxType,
            tax_rates: [{ id: 91, name: 'Legacy', rate: 0.01 }],
          }),
        },
      };
      await expect(
        (service as any).calculateTaxCategoryTaxes(tx, 9, 100, 1),
      ).rejects.toMatchObject({ errorCode: code });
    });
  });

  describe('calculateTaxCategoryTaxes — truncado DIAN (F-018)', () => {
    it('trunca cada cuota y suma truncados, no el float', async () => {
      const tx = {
        stores: {
          findUnique: jest.fn().mockResolvedValue({ organization_id: 1 }),
        },
        tax_categories: {
          findFirst: jest.fn().mockResolvedValue({
            id: 9,
            tax_rates: [
              { id: 91, name: 'IVA 19%', rate: 0.19 },
              { id: 92, name: 'IVA 5%', rate: 0.05 },
            ],
          }),
        },
      };

      const out = await (service as any).calculateTaxCategoryTaxes(
        tx,
        9,
        10.06,
        1,
      );

      // Float: 1,9114 + 0,503 = 2,4144. Truncado DIAN: 1,91 + 0,50 = 2,41.
      expect(out.taxes[0].amount).toBe(1.91);
      expect(out.taxes[1].amount).toBe(0.5);
      expect(out.total_tax_amount).toBe(2.41);
    });
  });

  /**
   * F-085 (B.2) — el peso se redondea a 3 decimales antes de multiplicar,
   * igual que la columna `numeric(10,3)`. La 4ª cifra sólo vivía en memoria
   * y la relectura de I-1 derivaba.
   */
  describe('getPosLineUnits — redondeo de peso F-085', () => {
    const units = (item: any) => (service as any).getPosLineUnits(item);

    it('redondea el peso a 3 decimales', () => {
      expect(units({ weight: 1.23456, quantity: 1 })).toBe(1.235);
    });

    it('sin peso usa la cantidad intacta', () => {
      expect(units({ quantity: 3 })).toBe(3);
    });
  });

  /**
   * El inventario sale cuando el dinero ENTRA, no cuando se promete.
   *
   * `isDirectDeliveryFinished` (payments.service.ts) decidía el consumo de
   * stock mirando solo `requires_payment` + `delivery_type` + `hasSerialized`,
   * y se evaluaba FUERA de las tres ramas que distinguen el tipo de pago. Un
   * cobro con Wompi en mostrador caía por esa puerta: el pago quedaba
   * `pending_payment` esperando el webhook, pero el stock ya había salido de
   * `on_hand` — y `commitOrderDelivery` remata barriendo las reservas como
   * `consumed`, así que no quedaba nada que expirara ni que `cancelOrder`
   * pudiera devolver (solo restaura `available` desde `reserved`). Si el
   * cliente abandonaba el widget, la pérdida era permanente.
   *
   * La aserción es sobre el SEAM real (`OrderStockCommitService.
   * commitOrderDelivery`), no sobre un predicado extraído: un predicado puro
   * puede estar correcto y no estar cableado al sitio de llamada.
   */
  describe('processPosPayment — el pago digital diferido NO consume stock al cobrar', () => {
    // Corta la ejecución JUSTO DESPUÉS del punto de decisión de inventario
    // (payments.service.ts §3). `tx.order_items.findMany` es la primera
    // llamada posterior a esa rama y, con tienda no-restaurante, no se
    // invoca antes (el bloque de auto-fire queda excluido). Lo que sigue
    // —breakdown de impuestos, retenciones, asientos, eventos— no es lo que
    // estos casos assertan.
    const STOP_AFTER_INVENTORY = 'stop-after-inventory-decision';

    const posUser: any = {
      id: 1,
      email: 'cajero@example.com',
      organization_id: 1,
      roles: ['super_admin'],
    };

    /**
     * @param methodType tipo de `system_payment_methods` que resuelve
     *   `isDeferredDigitalMethod`: `wompi`/`wallet` difieren al webhook,
     *   `cash`/`card`/`bank_transfer` liquidan en banda.
     */
    const arrangePosSale = (methodType: string, serialized = false, deliveryType = 'direct_delivery') => {
      // `RequestContextService.getContext` es estático: el espía que instala
      // este helper lo retira el `jest.restoreAllMocks()` del afterEach.
      mockRequestContext({ store_id: 1, organization_id: 1 });

      const order = buildOrder({
        id: 4242,
        store_id: 1,
        // Venta de mostrador: el cliente se lleva la mercancía en el acto.
        // Es EXACTAMENTE el caso que el predicado viejo daba por entregado.
        delivery_type: deliveryType,
        stores: { id: 1, organization_id: 1 },
        // Sin líneas: los bucles de validación/reserva de stock quedan en
        // no-op y el caso se concentra en la decisión de consumo.
        order_items: [],
      });

      const tx: any = {
        kitchen_tickets: { findMany: jest.fn().mockResolvedValue([]) },
        // Tienda NO restaurante → el bloque de auto-fire (B5) no corre y
        // `tx.order_items.findMany` queda libre como punto de corte.
        stores: {
          findUnique: jest.fn().mockResolvedValue({ industries: ['retail'] }),
        },
        store_payment_methods: {
          findFirst: jest.fn().mockResolvedValue({
            id: 9,
            system_payment_method: { type: methodType },
          }),
        },
        orders: { update: jest.fn().mockResolvedValue({ id: 4242 }) },
        order_items: {
          findMany: jest
            .fn()
            .mockRejectedValue(new Error(STOP_AFTER_INVENTORY)),
        },
      };

      (prisma as any).$transaction = jest.fn(async (cb: any) => cb(tx));

      jest
        .spyOn(service as any, 'createOrUpdateOrderFromPos')
        .mockResolvedValue({
          order,
          hasSerialized: serialized,
          promotionsSnapshot: [],
          appliedPromotions: [],
          couponInfo: {
            coupon_id: null,
            coupon_code: null,
            discount_amount: 0,
          },
          kitchenFire: null,
          closedSessionId: null,
        });

      (
        fiscalThreshold.assertInvoiceNotRequired as jest.Mock
      ).mockResolvedValue(undefined);

      return { order, tx };
    };

    const buildPosDto = (overrides: any = {}): any => ({
      store_id: 1,
      currency: 'COP',
      customer_id: 77,
      items: [],
      payments: [],
      requires_payment: true,
      store_payment_method_id: 9,
      ...overrides,
    });

    afterEach(() => {
      jest.restoreAllMocks();
    });

    it('un borrador POS con faltante falla antes de reservar o cobrar', async () => {
      const { order, tx } = arrangePosSale('cash');
      order.order_items.push({
        id: 901, product_id: 501, product_variant_id: null,
        quantity: 1, stock_units_consumed: null, skip_kds: true,
      } as any);
      tx.products = { findMany: jest.fn().mockResolvedValue([
        { id: 501, name: 'MODELO', track_inventory: true, product_type: 'physical' },
      ]) };
      assertLinesAvailableMock.mockRejectedValueOnce(
        new VendixHttpException(ErrorCodes.INV_STOCK_INSUFFICIENT_LINES,
          'Sin stock para MODELO', { items: [{ product_name: 'MODELO', requested: 1, available: 0 }] }),
      );

      await expect(service.processPosPayment(
        buildPosDto({ is_draft: true, requires_payment: false }), posUser,
      )).rejects.toMatchObject({ errorCode: 'INV_STOCK_INSUFFICIENT_LINES' });
      expect(assertLinesAvailableMock).toHaveBeenCalledWith(
        [expect.objectContaining({ product_id: 501, quantity: 1 })],
        { orderId: 4242, tx, allowOversell: false },
      );
      expect(tx.order_items.findMany).not.toHaveBeenCalled();
    });

    it('QUI-432: un combo (fuera de restaurante) exige el stock de sus productos incluidos, nombrándolos', async () => {
      const { order, tx } = arrangePosSale('cash');
      order.order_items.push({
        id: 903, product_id: 600, product_variant_id: null,
        quantity: 2, stock_units_consumed: null, skip_kds: true,
      } as any);
      tx.products = { findMany: jest.fn().mockResolvedValue([
        { id: 600, name: 'Combo licuadora', track_inventory: false, product_type: 'physical', is_combo: true },
      ]) };
      (tx as any).stores = { findFirst: jest.fn().mockResolvedValue({ industries: ['retail'] }) };
      (tx as any).recipes = { findMany: jest.fn().mockResolvedValue([{
        product_id: 600, yield_quantity: 1, waste_percent: 0,
        items: [{
          component_product_id: 601, quantity: 2, waste_percent: 0, waste_mode: 'percent', waste_absolute: 0,
          component_product: { id: 601, name: 'Vaso', track_inventory: true, is_batch_produced: false },
        }],
      }]) };
      assertLinesAvailableMock.mockRejectedValueOnce(
        new VendixHttpException(ErrorCodes.INV_STOCK_INSUFFICIENT_LINES, 'Sin stock para Vaso'),
      );

      await expect(service.processPosPayment(
        buildPosDto({ is_draft: true, requires_payment: false }), posUser,
      )).rejects.toMatchObject({ errorCode: 'INV_STOCK_INSUFFICIENT_LINES' });
      expect(assertLinesAvailableMock).toHaveBeenCalledWith(
        [{ product_id: 601, quantity: 4, product_name: 'Vaso' }],
        { orderId: 4242, tx, allowOversell: false },
      );
    });

    it('un borrador POS con stock reserva en el mismo tx antes de salir', async () => {
      const { order, tx } = arrangePosSale('cash');
      order.order_items.push({
        id: 902, product_id: 501, product_variant_id: null,
        quantity: 1, stock_units_consumed: null, skip_kds: true,
      } as any);
      tx.products = { findMany: jest.fn().mockResolvedValue([
        { id: 501, name: 'MODELO', track_inventory: true, product_type: 'physical' },
      ]) };
      tx.stock_reservations = { findMany: jest.fn().mockResolvedValue([]) };
      const afterReserve = new Error('stop-after-reserve');
      reserveStockMock.mockRejectedValueOnce(afterReserve);
      allocateForLineMock.mockResolvedValueOnce({
        slices: [{ location_id: 77, quantity: 1 }], allocated: 1,
        available: 1, shortfall: 0,
      });

      await expect(service.processPosPayment(
        buildPosDto({ is_draft: true, requires_payment: false }), posUser,
      )).rejects.toThrow('stop-after-reserve');
      expect(reserveStockMock).toHaveBeenCalledWith(
        501, undefined, 77, 1, 'order', 4242, expect.anything(),
        true, tx, undefined, false, 1, false,
      );
    });

    it('un cobro Wompi en mostrador deja el stock quieto: el pago está prometido, no cobrado', async () => {
      arrangePosSale('wompi');

      await expect(
        service.processPosPayment(buildPosDto(), posUser),
      ).rejects.toThrow(STOP_AFTER_INVENTORY);

      // El seam canónico de consumo NO se tocó. Con la reserva intacta, el
      // abandono del widget deja de ser una pérdida permanente.
      expect(commitOrderDeliveryMock).not.toHaveBeenCalled();
    });

    it('lo mismo para wallet, el otro método que solo liquida por webhook', async () => {
      arrangePosSale('wallet');

      await expect(
        service.processPosPayment(buildPosDto(), posUser),
      ).rejects.toThrow(STOP_AFTER_INVENTORY);

      expect(commitOrderDeliveryMock).not.toHaveBeenCalled();
    });

    // BUG 2 (no-overselling-stock-guard-plan.md, 2026-09-26):
    // `updateInventoryFromOrder` hardcodeaba `blockOnInsufficient: true` sin
    // mirar el switch de tienda "Permitir sobreventa"
    // (`store_settings.inventory.allow_negative_stock`). Con el switch en
    // `true`, una venta POS de mostrador de un producto en 0 disponible
    // seguía rechazando 409 `INV_STOCK_002` — la MISMA reserva de la línea
    // (§1.5, más arriba en este archivo) ya toleraba el negativo bajo el
    // mismo switch, pero el commit de entrega lo ignoraba. El campo
    // `allow_oversell` del DTO público sigue intencionalmente ignorado: esto
    // lo gobierna solo el ajuste de tienda, resuelto server-side dentro del
    // mismo tx (`resolveInventoryPolicyMock`, ya inyectado a nivel de
    // describe con default `allowOversell:false` para el resto de la suite).
    it('BUG 2: con allow_negative_stock=true, la entrega directa NO bloquea (INV_STOCK_002 evitado)', async () => {
      const { order } = arrangePosSale('cash');
      resolveInventoryPolicyMock.mockResolvedValue({
        allowOversell: true,
        allowIngredientOveruse: true,
      });

      jest
        .spyOn(service as any, 'processPosPaymentTransaction')
        .mockResolvedValue({ id: 7, state: 'succeeded' });
      jest
        .spyOn(service as any, 'hasPendingKitchenItemsTx')
        .mockResolvedValue(false);

      await expect(
        service.processPosPayment(buildPosDto(), posUser),
      ).rejects.toThrow(STOP_AFTER_INVENTORY);

      expect(commitOrderDeliveryMock).toHaveBeenCalledTimes(1);
      expect(commitOrderDeliveryMock).toHaveBeenCalledWith(
        order.id,
        expect.objectContaining({
          blockOnInsufficient: false,
          allowNegativeOnShortfall: true,
          onShortfall: expect.any(Function),
        }),
        expect.anything(),
      );
    });

    it('BUG 2: default (allow_negative_stock=false) sigue bloqueando igual que antes (no-regresión)', async () => {
      const { order } = arrangePosSale('cash');
      // resolveInventoryPolicyMock ya resuelve allowOversell:false por
      // default (beforeEach) — se deja explícito para que el intento no
      // dependa de la resolución.
      resolveInventoryPolicyMock.mockResolvedValue({
        allowOversell: false,
        allowIngredientOveruse: true,
      });

      jest
        .spyOn(service as any, 'processPosPaymentTransaction')
        .mockResolvedValue({ id: 7, state: 'succeeded' });
      jest
        .spyOn(service as any, 'hasPendingKitchenItemsTx')
        .mockResolvedValue(false);

      await expect(
        service.processPosPayment(buildPosDto(), posUser),
      ).rejects.toThrow(STOP_AFTER_INVENTORY);

      expect(commitOrderDeliveryMock).toHaveBeenCalledWith(
        order.id,
        expect.objectContaining({
          blockOnInsufficient: true,
          allowNegativeOnShortfall: false,
          onShortfall: undefined,
        }),
        expect.anything(),
      );
    });

    it('el efectivo SÍ consume en el acto: el dinero ya entró (no-regresión)', async () => {
      const { order } = arrangePosSale('cash');

      // El cobro en banda crea el `payments` row dentro de la transacción;
      // se stubea para aislar la decisión de inventario del procesador.
      jest
        .spyOn(service as any, 'processPosPaymentTransaction')
        .mockResolvedValue({ id: 7, state: 'succeeded' });
      // Backstop F2 (`updateOrderPaymentStatus`): sin cocina pendiente la
      // venta directa termina en `finished`.
      jest
        .spyOn(service as any, 'hasPendingKitchenItemsTx')
        .mockResolvedValue(false);

      await expect(
        service.processPosPayment(buildPosDto(), posUser),
      ).rejects.toThrow(STOP_AFTER_INVENTORY);

      expect(commitOrderDeliveryMock).toHaveBeenCalledTimes(1);
      // Y contra la orden real, con las opciones del carril POS.
      expect(commitOrderDeliveryMock).toHaveBeenCalledWith(
        order.id,
        expect.objectContaining({
          movementType: 'sale',
          blockOnInsufficient: true,
          consumeSerials: true,
        }),
        expect.anything(),
      );
    });

    it('PR #840: dine_in consume stock igual que direct_delivery (handover inmediato)', async () => {
      const { order } = arrangePosSale('cash', false, 'dine_in');

      jest
        .spyOn(service as any, 'processPosPaymentTransaction')
        .mockResolvedValue({ id: 7, state: 'succeeded' });
      jest
        .spyOn(service as any, 'hasPendingKitchenItemsTx')
        .mockResolvedValue(false);

      await expect(
        service.processPosPayment(buildPosDto(), posUser),
      ).rejects.toThrow(STOP_AFTER_INVENTORY);

      // Misma entrega inmediata que mostrador: solo cambió la etiqueta.
      // El emit `order.completed` (COGS) comparte el mismo
      // `isImmediateHandover`, así que este verde lo cubre por construcción.
      expect(commitOrderDeliveryMock).toHaveBeenCalledTimes(1);
      expect(commitOrderDeliveryMock).toHaveBeenCalledWith(
        order.id,
        expect.objectContaining({ movementType: 'sale' }),
        expect.anything(),
      );
    });

    it('E.1 serializado para llevar conserva direct_delivery y consume seriales dentro del tx', async () => {
      const { order } = arrangePosSale('cash', true);
      const selections = [{ product_id: 77, quantity: 1, serial_ids: [501] }];
      const preflight = jest.spyOn(service as any, 'assertImmediatePosSerials').mockResolvedValue(undefined);
      jest.spyOn(service as any, 'processPosPaymentTransaction')
        .mockResolvedValue({ id: 7, state: 'succeeded' });
      jest.spyOn(service as any, 'hasPendingKitchenItemsTx').mockResolvedValue(false);

      await expect(service.processPosPayment(buildPosDto({ items: selections }), posUser))
        .rejects.toThrow(STOP_AFTER_INVENTORY);

      expect(preflight).toHaveBeenCalledWith(expect.anything(), order, selections);
      expect(commitOrderDeliveryMock).toHaveBeenCalledWith(
        order.id,
        expect.objectContaining({ consumeSerials: true, posSelection: selections }),
        expect.anything(),
      );
    });

    it.each(['wompi', 'wallet'])('E.1 rechaza %s diferido antes de cobrar/consumir seriales', async (type) => {
      arrangePosSale(type, true);
      await expect(service.processPosPayment(buildPosDto({
        items: [{ product_id: 77, quantity: 1, serial_ids: [501] }],
      }), posUser)).rejects.toMatchObject({ errorCode: 'SERIAL_REQUIRED_001' });
      expect(commitOrderDeliveryMock).not.toHaveBeenCalled();
    });

    it('E.1 rechaza crédito sin pago inmediato para Para llevar serializado', async () => {
      arrangePosSale('cash', true);
      await expect(service.processPosPayment(buildPosDto({
        requires_payment: false,
        items: [{ product_id: 77, quantity: 1, serial_ids: [501] }],
      }), posUser)).rejects.toMatchObject({ errorCode: 'SERIAL_REQUIRED_001' });
      expect(commitOrderDeliveryMock).not.toHaveBeenCalled();
    });

    it('E.1 no declara entregado un borrador serial sin pago', async () => {
      const { order } = arrangePosSale('cash', true);
      order.state = 'draft';
      await expect(service.processPosPayment(buildPosDto({
        is_draft: true, requires_payment: false,
      }), posUser)).rejects.toThrow();
      expect(order.state).toBe('draft');
      expect(commitOrderDeliveryMock).not.toHaveBeenCalled();
    });

    // no-overselling-stock-guard-plan.md, BUG 1 (2026-09-26): una mesa con
    // un ítem YA entregado (`inventory_committed=true` — su stock ya se
    // descontó en `deliverOrderItem`, la reserva que lo cubría ya fue
    // consumida) volvía a demandarse en el precheck previo a
    // `assertLinesAvailable`. El precheck solo excluía las líneas que van a
    // cocina (`isFiredToKitchenLine`); una línea entregada y una cancelada
    // colaban igual y el pago moría con un 409 falso incluso con stock 0
    // disponible siendo exactamente lo esperado (ya no queda nada que
    // reclamar: la unidad ya salió).
    it('BUG 1: una línea ya entregada (inventory_committed) no se vuelve a demandar antes de cobrar', async () => {
      const { order, tx } = arrangePosSale('cash');
      order.order_items.push({
        id: 950,
        product_id: 501,
        product_variant_id: null,
        quantity: 2,
        stock_units_consumed: null,
        skip_kds: false,
        inventory_committed: true,
        cancelled_at: null,
      } as any);
      tx.products = {
        findMany: jest.fn().mockResolvedValue([
          { id: 501, name: 'MODELO', track_inventory: true, product_type: 'physical' },
        ]),
      };
      // Sonda: si el precheck todavía incluyera la línea entregada en la
      // demanda, `assertLinesAvailable` se llamaría con ella y este mock la
      // rechaza (mismo 409 que produciría un stock realmente en 0). Con el
      // fix, la demanda queda vacía y el mock NUNCA se invoca.
      assertLinesAvailableMock.mockImplementation((lines: any[]) => {
        if (lines.length > 0) {
          throw new VendixHttpException(
            ErrorCodes.INV_STOCK_INSUFFICIENT_LINES,
            'Stock insuficiente para MODELO',
            { items: [{ product_name: 'MODELO', requested: 2, available: 0 }] },
          );
        }
        return Promise.resolve([]);
      });
      // Con la única línea del pedido ya asentada (entregada), no queda
      // nada que reservar ni ningún gasto de inventario que aplicar —
      // `is_draft`+`requires_payment:false` saltan también el bloque de
      // eventos/impuestos/retenciones/cupón (`!is_draft`). La transacción
      // llega limpia hasta el refresh final de `orders` (§ respuesta,
      // justo antes del `return`); un stub que revienta ahí es la señal
      // determinista de que nada de lo anterior — en particular la
      // demanda de stock — disparó un 409.
      const REACHED_END_OF_TX = 'reached-end-of-tx';
      tx.orders.findUnique = jest
        .fn()
        .mockRejectedValue(new Error(REACHED_END_OF_TX));

      await expect(service.processPosPayment(
        buildPosDto({ is_draft: true, requires_payment: false }), posUser,
      )).rejects.toThrow(REACHED_END_OF_TX);

      expect(assertLinesAvailableMock).not.toHaveBeenCalled();
    });
  });

  /**
   * El dinero de una contra entrega entra cuando el repartidor lo recauda, no
   * cuando el POS emite la orden.
   *
   * `processPosPaymentTransaction` clasificaba el método con una lista literal
   * (`['wompi','wallet']`): todo lo que no fuera pasarela caía por la rama
   * "directa" y nacía `succeeded`. Una venta contra entrega cobrada desde /pos
   * reconocía caja en el acto — asiento DR caja / CR ingreso emitido con
   * `payment.received`, `remaining_balance` saneado a 0 — y con el saldo en 0
   * `resolveIsPrepaid` (route-stop-calc.ts:277) daba la remisión por PREPAGADA,
   * así que la parada de la ruta nacía con `expected = 0` y el repartidor salía
   * a entregar sin nada que recaudar.
   *
   * El discriminador correcto es `system_payment_methods.processing_mode`
   * (`ON_DELIVERY`), la MISMA columna que ya gobierna el carril de ecommerce
   * (`checkout.service.ts:455`), no el nombre del método: un tipo nuevo de
   * contra entrega entra por la columna sin tocar este archivo.
   *
   * Las aserciones son sobre los efectos REALES del cobro (la fila de
   * `payments`, el evento emitido, el saldo escrito en `orders`), no sobre un
   * predicado extraído: un predicado puede estar correcto y no estar cableado.
   */
  describe('processPosPayment — la contra entrega no reconoce caja en el POS', () => {
    // Corta la ejecución en el refresco de estado de la respuesta
    // (payments.service.ts, `const refreshed = await tx.orders.findUnique`),
    // que es la PRIMERA lectura posterior a todo el bloque de eventos §4/§5.
    // Así el caso observa la emisión completa sin arrastrar el post-commit
    // (caja registradora, umbral fiscal, evento fiscal del POS).
    const STOP_AFTER_EVENTS = 'stop-after-pos-events';

    const posUser: any = {
      id: 1,
      email: 'cajero@example.com',
      organization_id: 1,
      roles: ['super_admin'],
    };

    /**
     * @param systemMethod fila de `system_payment_methods` que resuelve el
     *   discriminador. `processing_mode` es el eje bajo prueba; `type` sólo
     *   alimenta las ramas preexistentes (vuelto de efectivo, gateway).
     */
    const arrangePosSale = (
      systemMethod: {
        type: string;
        processing_mode?: payment_processing_mode_enum | null;
      },
      tableSessionOrderId: number | null = null,
      deliveryType: 'home_delivery' | 'direct_delivery' = 'home_delivery',
    ) => {
      mockRequestContext({ store_id: 1, organization_id: 1 });

      const order = buildOrder({
        id: 4242,
        store_id: 1,
        order_number: 'POS-COD-1',
        // Contra entrega real: la mercancía viaja y el dinero se recauda en
        // destino. `home_delivery` mantiene el consumo de stock diferido a
        // fulfillment, así que el caso aísla el reconocimiento del dinero.
        delivery_type: deliveryType,
        grand_total: new Prisma.Decimal(100),
        total_paid: new Prisma.Decimal(0),
        remaining_balance: new Prisma.Decimal(100),
        stores: { id: 1, organization_id: 1 },
        order_items: [],
      });

      const storePaymentMethodRow = {
        id: 9,
        display_name: 'Pago Contra Entrega',
        custom_config: {},
        system_payment_method: systemMethod,
      };

      const tx: any = {
        kitchen_tickets: { findMany: jest.fn().mockResolvedValue([]) },
        // Tienda NO restaurante → el auto-fire (B5) no corre.
        stores: {
          findUnique: jest.fn().mockResolvedValue({ industries: ['retail'] }),
        },
        store_payment_methods: {
          findUnique: jest.fn().mockResolvedValue(storePaymentMethodRow),
          findFirst: jest.fn().mockResolvedValue(storePaymentMethodRow),
        },
        payments: {
          // Devuelve lo que se le pidió escribir: el caso asserta sobre el
          // `state` REAL con el que nace la fila, no sobre una constante.
          create: jest.fn(async ({ data }: any) => ({
            id: 7,
            ...data,
            store_payment_method: storePaymentMethodRow,
          })),
        },
        orders: {
          findFirst: jest.fn().mockResolvedValue(null),
          update: jest.fn().mockResolvedValue({ id: 4242 }),
          findUnique: jest
            .fn()
            // 1.ª lectura: `applyOrderBalanceOnPayment` (grand_total/total_paid).
            .mockResolvedValueOnce({
              grand_total: new Prisma.Decimal(100),
              total_paid: new Prisma.Decimal(0),
            })
            // 2.ª lectura: el refresco de estado, ya emitidos los eventos.
            .mockRejectedValue(new Error(STOP_AFTER_EVENTS)),
        },
        order_items: { findMany: jest.fn().mockResolvedValue([]) },
      };

      (prisma as any).$transaction = jest.fn(async (cb: any) => cb(tx));

      jest
        .spyOn(service as any, 'createOrUpdateOrderFromPos')
        .mockResolvedValue({
          order,
          hasSerialized: false,
          promotionsSnapshot: [],
          appliedPromotions: [],
          couponInfo: {
            coupon_id: null,
            coupon_code: null,
            discount_amount: 0,
          },
          kitchenFire: null,
          closedSessionId: null,
          tableSessionOrderId,
        });

      (fiscalThreshold.assertInvoiceNotRequired as jest.Mock).mockResolvedValue(
        undefined,
      );

      return { order, tx };
    };

    const buildPosDto = (overrides: any = {}): any => ({
      store_id: 1,
      currency: 'COP',
      customer_id: 77,
      items: [],
      payments: [],
      requires_payment: true,
      store_payment_method_id: 9,
      ...overrides,
    });

    /** Nombres de los eventos emitidos, en orden. */
    const emittedEventNames = (): unknown[] =>
      emitMock.mock.calls.map((call) => call[0]);

    afterEach(() => {
      jest.restoreAllMocks();
    });

    it.each([
      ['missing', undefined, 'payment_method_required'],
      ['unknown or foreign-store', 999999, 'payment_method_not_found'],
    ])('rechaza método %s con 400 tipado antes de escribir pago', async (_case, methodId, reason) => {
      const { tx } = arrangePosSale({
        type: 'cash',
        processing_mode: payment_processing_mode_enum.DIRECT,
      });
      if (methodId != null) {
        tx.store_payment_methods.findFirst.mockResolvedValueOnce(null);
      }

      const error = await service.processPosPayment(
        buildPosDto({ store_payment_method_id: methodId }), posUser,
      ).catch((caught) => caught);

      expect(error).toMatchObject({ errorCode: 'PAY_METHOD_DISABLED_001' });
      expect(error.getStatus()).toBe(400);
      expect(error.getResponse()).toMatchObject({ details: { reason } });
      expect(tx.payments.create).not.toHaveBeenCalled();
      expect(tx.orders.update).not.toHaveBeenCalled();
    });

    it('el pago nace pending y NO emite el evento de caja: el dinero todavía no entró', async () => {
      const { tx } = arrangePosSale({
        type: 'cash_on_delivery',
        processing_mode: payment_processing_mode_enum.ON_DELIVERY,
      });

      await expect(
        service.processPosPayment(buildPosDto(), posUser),
      ).rejects.toThrow(STOP_AFTER_EVENTS);

      expect(tx.payments.create).toHaveBeenCalledTimes(1);
      expect(tx.payments.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            order_id: 4242,
            amount: 100,
            state: 'pending',
          }),
        }),
      );

      // La venta SÍ se registra (la orden existe), pero el reconocimiento de
      // caja — asiento contable incluido — no se dispara.
      expect(emittedEventNames()).toContain('order.created');
      expect(emittedEventNames()).not.toContain('payment.received');
    });

    it('QUI-1252: el disparador de flujos «Venta creada» del POS se escribe en la transacción con el canal de la venta', async () => {
      const { tx, order } = arrangePosSale({
        type: 'cash',
        processing_mode: payment_processing_mode_enum.DIRECT,
      });
      expect(order.channel).toBe('pos');
      (recordTriggerEvent as jest.Mock).mockClear();

      await expect(
        service.processPosPayment(buildPosDto(), posUser),
      ).rejects.toThrow(STOP_AFTER_EVENTS);

      expect(recordTriggerEvent).toHaveBeenCalledWith(tx, 'order.created', {
        store_id: 1,
        order_id: 4242,
        order_number: 'POS-COD-1',
        grand_total: 100,
        currency: order.currency,
        channel: 'pos',
      });
    });

    it('QUI-576 P3-1: contra entrega con cliente retenedor y la bandera crea el pago pending por el BRUTO', async () => {
      const { tx } = arrangePosSale({
        type: 'cash_on_delivery',
        processing_mode: payment_processing_mode_enum.ON_DELIVERY,
      });
      (service as any).withholdingFlow.resolveSufferedByOperation.mockResolvedValueOnce({
        lines: [
          {
            withholding_type: 'retefuente', concept_code: 'RF-COMPRAS', rate: 0.025,
            base: 84, amount: 2.1, role: 'suffered',
            account_role: 'withholding.suffered.retefuente_receivable',
          },
        ],
        uvt_value_used: 47065,
        counterparty_type: 'legal',
      });

      await expect(
        service.processPosPayment(
          buildPosDto({ collect_net_of_withholding: true }),
          posUser,
        ),
      ).rejects.toThrow(STOP_AFTER_EVENTS);

      const data = tx.payments.create.mock.calls[0][0].data;
      expect(data.amount).toBe(100);
      expect(data.state).toBe('pending');
      expect(data.withheld_amount).toBeUndefined();
      expect(data.gateway_response.metadata.withholding_amount).toBeUndefined();
      expect(emittedEventNames()).not.toContain('payment.received');
    });

    it('conserva el saldo completo de la orden: la parada de ruta nace con expected > 0', async () => {
      const { tx } = arrangePosSale({
        type: 'cash_on_delivery',
        processing_mode: payment_processing_mode_enum.ON_DELIVERY,
      });

      await expect(
        service.processPosPayment(buildPosDto(), posUser),
      ).rejects.toThrow(STOP_AFTER_EVENTS);

      // `resolveIsPrepaid` deriva el prepago del saldo VIVO de la orden
      // (`remaining_balance <= 0.01`). Con el saldo íntegro devuelve false y
      // la remisión sigue siendo contra entrega.
      expect(tx.orders.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            total_paid: 0,
            remaining_balance: 100,
          }),
        }),
      );
    });

    it.each(['home_delivery', 'direct_delivery'] as const)(
      'ON_DELIVERY %s deja pago y orden pendientes sin consumir stock',
      async (deliveryType) => {
        // El nombre NO es el discriminador: cualquier tipo ON_DELIVERY
        // debe seguir la misma rama de estado y saldo.
        const { tx } = arrangePosSale(
          {
            type: 'card_at_door',
            processing_mode: payment_processing_mode_enum.ON_DELIVERY,
          },
          null,
          deliveryType,
        );

        await expect(
          service.processPosPayment(buildPosDto(), posUser),
        ).rejects.toThrow(STOP_AFTER_EVENTS);

        expect(tx.payments.create).toHaveBeenCalledWith(
          expect.objectContaining({
            data: expect.objectContaining({ state: 'pending' }),
          }),
        );
        expect(tx.orders.update).toHaveBeenCalledWith(
          expect.objectContaining({
            data: expect.objectContaining({ state: 'pending_payment' }),
          }),
        );
        expect(tx.orders.update).toHaveBeenCalledWith(
          expect.objectContaining({
            data: expect.objectContaining({
              total_paid: 0,
              remaining_balance: 100,
            }),
          }),
        );
        expect(commitOrderDeliveryMock).not.toHaveBeenCalled();
        expect(emittedEventNames()).not.toContain('payment.received');
      },
    );

    it.each(['cash', 'card'])(
      '%s DIRECT conserva pago succeeded y estado de orden existente',
      async (type) => {
        const { tx } = arrangePosSale(
          { type, processing_mode: payment_processing_mode_enum.DIRECT },
          null,
          'direct_delivery',
        );
        jest
          .spyOn(service as any, 'hasPendingKitchenItemsTx')
          .mockResolvedValue(false);
        tx.orders.findFirst = jest.fn().mockResolvedValue({ tip_amount: 700, payments: [] });

        await expect(
          service.processPosPayment(buildPosDto(), posUser),
        ).rejects.toThrow(STOP_AFTER_EVENTS);

        expect(tx.payments.create).toHaveBeenCalledWith(
          expect.objectContaining({
            data: expect.objectContaining({
              state: 'succeeded',
              // La propina que entró con este pago, para anularla con él.
              gateway_response: expect.objectContaining({ charged_tip: 700 }),
            }),
          }),
        );
        expect(tx.orders.update).toHaveBeenCalledWith(
          expect.objectContaining({
            data: expect.objectContaining({ state: 'finished' }),
          }),
        );
      },
    );

    it('Wompi sigue en pending_payment para procesar tras el commit', async () => {
      const { tx } = arrangePosSale({
        type: 'wompi',
        processing_mode: payment_processing_mode_enum.DIRECT,
      });
      // La pasarela no escribe saldo dentro de esta transacción; la primera
      // lectura de orden ya es el refresh posterior a eventos.
      tx.orders.findUnique.mockReset().mockRejectedValue(new Error(STOP_AFTER_EVENTS));

      await expect(
        service.processPosPayment(buildPosDto(), posUser),
      ).rejects.toThrow(STOP_AFTER_EVENTS);

      expect(tx.payments.create).not.toHaveBeenCalled();
      expect(tx.orders.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ state: 'pending_payment' }),
        }),
      );
      expect(commitOrderDeliveryMock).not.toHaveBeenCalled();
    });

    it('el efectivo normal sigue reconociendo caja y emitiendo su evento (no-regresión)', async () => {
      const { tx } = arrangePosSale({
        type: 'cash',
        processing_mode: payment_processing_mode_enum.DIRECT,
      });

      await expect(
        service.processPosPayment(buildPosDto(), posUser),
      ).rejects.toThrow(STOP_AFTER_EVENTS);

      expect(tx.payments.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ state: 'succeeded' }),
        }),
      );
      expect(emittedEventNames()).toContain('payment.received');
      expect(tx.orders.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            total_paid: 100,
            remaining_balance: 0,
          }),
        }),
      );
    });

    it('proyecta el cobro de mesa con el pago real en la transacción y emite solo después del commit', async () => {
      const { tx, order } = arrangePosSale(
        { type: 'cash', processing_mode: payment_processing_mode_enum.DIRECT },
        4242,
      );
      let insideTransaction = false;
      (prisma as any).$transaction = jest.fn(async (callback: any) => {
        insideTransaction = true;
        try {
          return await callback(tx);
        } finally {
          insideTransaction = false;
        }
      });
      const emitAfterCommit = jest.fn(() => {
        expect(insideTransaction).toBe(false);
      });
      const project = (service as any).tableSessionsService
        .projectOrderPaymentToTableSession as jest.Mock;
      project.mockImplementation(
        async (_orderId: number, _paymentId: number, client: any) => {
          expect(insideTransaction).toBe(true);
          expect(client).toBe(tx);
          return { sessionId: 99, emitAfterCommit };
        },
      );
      tx.orders.findUnique
        .mockReset()
        .mockResolvedValueOnce({
          grand_total: new Prisma.Decimal(100),
          total_paid: new Prisma.Decimal(0),
        })
        .mockResolvedValueOnce({
          id: order.id,
          order_number: order.order_number,
          state: 'finished',
        });
      const result = await service.processPosPayment(buildPosDto(), posUser);

      expect(project).toHaveBeenCalledTimes(1);
      expect(project).toHaveBeenCalledWith(order.id, 7, tx);
      expect(emitAfterCommit).toHaveBeenCalledTimes(1);
      expect((result as any).paid_session_id).toBe(99);
      expect(tx.table_sessions?.update).toBeUndefined();
      expect(tx.tables?.update).toBeUndefined();
    });

    it('no emite session_paid si la transacción del cobro revierte', async () => {
      const { tx, order } = arrangePosSale(
        { type: 'cash', processing_mode: payment_processing_mode_enum.DIRECT },
        4242,
      );
      const emitAfterCommit = jest.fn();
      const project = (service as any).tableSessionsService
        .projectOrderPaymentToTableSession as jest.Mock;
      project.mockResolvedValue({ sessionId: 99, emitAfterCommit });

      await expect(
        service.processPosPayment(buildPosDto(), posUser),
      ).rejects.toThrow(STOP_AFTER_EVENTS);

      expect(project).toHaveBeenCalledWith(order.id, 7, tx);
      expect(emitAfterCommit).not.toHaveBeenCalled();
    });

    it('no proyecta una venta de mesa a crédito antes de recibir el dinero', async () => {
      arrangePosSale(
        {
          type: 'cash_on_delivery',
          processing_mode: payment_processing_mode_enum.ON_DELIVERY,
        },
        4242,
      );
      const project = (service as any).tableSessionsService
        .projectOrderPaymentToTableSession as jest.Mock;

      await expect(
        service.processPosPayment(buildPosDto(), posUser),
      ).rejects.toThrow(STOP_AFTER_EVENTS);

      expect(project).not.toHaveBeenCalled();
    });

    it('fila de método sin processing_mode (tienda antigua): degrada al carril directo y lo deja en el log', async () => {
      // El seed de `system_payment_methods` es CREATE-ONLY: una tienda
      // anterior a la columna puede tener la fila sin `processing_mode`. No se
      // inventa el modo por el nombre del método — se degrada al
      // comportamiento de hoy y se deja rastro para el backfill pendiente.
      const { tx } = arrangePosSale({ type: 'cash_on_delivery' });
      const warn = jest.spyOn((service as any).logger, 'warn');

      await expect(
        service.processPosPayment(buildPosDto(), posUser),
      ).rejects.toThrow(STOP_AFTER_EVENTS);

      expect(tx.payments.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ state: 'succeeded' }),
        }),
      );
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining('processing_mode'),
      );
    });
  });

  describe('recordCashRegisterMovement — el POS no registra en caja cobros digitales pending (paso 7)', () => {
    const posUser: any = {
      id: 1,
      email: 'cajero@example.com',
      organization_id: 1,
      roles: ['super_admin'],
    };
    const methodIds: Record<string, number> = {
      cash: 9,
      wompi: 12,
      wallet: 11,
      untyped: 13,
    };

    const arrangeCashRegister = (
      methodType: string,
      options: { enabled?: boolean; returnedState?: string } = {},
    ) => {
      mockRequestContext({ store_id: 1, organization_id: 1 });
      (settingsService.getSettings as jest.Mock).mockResolvedValue({
        checkout: { require_customer_data: false },
        pos: {
          cash_register: {
            enabled: options.enabled ?? true,
            track_non_cash_payments: true,
          },
        },
      });
      const methodId = methodIds[methodType];
      const method = {
        id: methodId,
        display_name: methodType,
        custom_config: {},
        system_payment_method: {
          type: methodType === 'untyped' ? undefined : methodType,
          processing_mode: payment_processing_mode_enum.DIRECT,
        },
      };
      const order = buildOrder({
        id: 4242,
        store_id: 1,
        order_number: 'POS-CASH-REGISTER',
        customer_id: 77,
        delivery_type: 'direct_delivery',
        grand_total: new Prisma.Decimal(100000),
        total_paid: new Prisma.Decimal(0),
        remaining_balance: new Prisma.Decimal(100000),
        stores: { id: 1, organization_id: 1 },
        order_items: [],
      });
      let totalPaid = 0;
      let orderState: string = order.state;
      let createdPayment: any;
      const tx: any = {
        wallets: { findFirst: jest.fn().mockResolvedValue({ id: 91 }) },
        kitchen_tickets: { findMany: jest.fn().mockResolvedValue([]) },
        stores: { findUnique: jest.fn().mockResolvedValue({ industries: ['retail'] }) },
        store_payment_methods: {
          findMany: jest.fn().mockResolvedValue([method]),
          findFirst: jest.fn().mockResolvedValue(method),
        },
        cash_register_sessions: {
          findFirst: jest.fn().mockResolvedValue({ id: 5 }),
        },
        cash_register_movements: { create: jest.fn().mockResolvedValue({ id: 901 }) },
        $queryRaw: jest.fn().mockResolvedValue([{ id: 5 }]),
        payments: {
          create: jest.fn(async ({ data }: any) => {
            createdPayment = {
              id: 7,
              ...data,
              ...(options.returnedState ? { state: options.returnedState } : {}),
              store_payment_method: method,
            };
            return createdPayment;
          }),
          update: jest.fn(async ({ where, data }: any) => ({
            ...createdPayment,
            id: where.id,
            ...data,
          })),
          findMany: jest.fn().mockResolvedValue([]),
          findFirst: jest.fn().mockResolvedValue(null),
        },
        orders: {
          findFirst: jest.fn().mockResolvedValue(null),
          update: jest.fn(async ({ data }: any) => {
            if (data.total_paid != null) totalPaid = Number(data.total_paid);
            if (typeof data.state === 'string') orderState = data.state;
            return { id: order.id };
          }),
          findUnique: jest.fn(async () => ({
            id: order.id,
            order_number: order.order_number,
            state: orderState,
            subtotal_amount: order.subtotal_amount,
            discount_amount: order.discount_amount,
            tax_amount: order.tax_amount,
            shipping_cost: order.shipping_cost,
            shipping_tax_amount: new Prisma.Decimal(0),
            tip_amount: order.tip_amount,
            grand_total: order.grand_total,
            total_paid: new Prisma.Decimal(totalPaid),
            order_items: [],
          })),
        },
        order_items: { findMany: jest.fn().mockResolvedValue([]) },
        table_sessions: { findUnique: jest.fn().mockResolvedValue(null) },
      };
      (prisma as any).$transaction = jest.fn(async (callback: any) => callback(tx));
      jest.spyOn(service as any, 'createOrUpdateOrderFromPos').mockResolvedValue({
        order,
        hasSerialized: false,
        promotionsSnapshot: [],
        appliedPromotions: [],
        couponInfo: { coupon_id: null, coupon_code: null, discount_amount: 0 },
        kitchenFire: null,
        closedSessionId: null,
      });
      jest.spyOn(service as any, 'hasPendingKitchenItemsTx').mockResolvedValue(false);
      (fiscalThreshold.assertInvoiceNotRequired as jest.Mock).mockResolvedValue(undefined);

      return { tx, methodId };
    };

    const processSinglePayment = (methodId: number) =>
      service.processPosPayment(
        {
          store_id: 1,
          currency: 'COP',
          customer_id: 77,
          items: [],
          requires_payment: true,
          store_payment_method_id: methodId,
        } as any,
        posUser,
      );

    afterEach(() => jest.restoreAllMocks());

    it('POS wompi pendiente → recordSaleMovement no se llama', async () => {
      const { tx, methodId } = arrangeCashRegister('wompi');

      await processSinglePayment(methodId);

      expect(tx.cash_register_movements.create).not.toHaveBeenCalled();
    });

    it('wallet succeeded → tampoco escribe: la pasarela queda fuera de caja', async () => {
      const { tx, methodId } = arrangeCashRegister('wallet');
      const debitInTransaction = jest.fn().mockResolvedValue({
        transaction: { id: 305 },
        balance_after: 10000,
      });
      (service as any).walletBalanceService = {
        debitInTransaction,
      };
      await service.processPosPayment(
        {
          store_id: 1,
          currency: 'COP',
          customer_id: 77,
          items: [],
          requires_payment: true,
          idempotency_key: 'wallet-cash-register-1',
          payments: [{ store_payment_method_id: methodId, amount: 100000 }],
        } as any,
        posUser,
      );

      expect(debitInTransaction).toHaveBeenCalledWith(
        tx,
        91,
        100000,
        expect.objectContaining({
          reference_type: 'payment',
          expected_store_id: 1,
          expected_customer_id: 77,
        }),
      );
      expect(tx.payments.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ state: 'succeeded' }),
        }),
      );
      expect(tx.cash_register_movements.create).not.toHaveBeenCalled();
    });

    it('efectivo pendiente → no escribe: la promesa no es dinero en caja', async () => {
      const { tx, methodId } = arrangeCashRegister('cash', { returnedState: 'pending' });

      await processSinglePayment(methodId);

      expect(tx.cash_register_movements.create).not.toHaveBeenCalled();
    });

    it('POS efectivo succeeded → sí escribe el sale (no-regresión)', async () => {
      const { tx, methodId } = arrangeCashRegister('cash');

      await processSinglePayment(methodId);

      expect(tx.$queryRaw).toHaveBeenCalledTimes(1);
      expect(tx.cash_register_movements.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          session_id: 5,
          store_id: 1,
          user_id: posUser.id,
          type: 'sale',
          amount: 100000,
          payment_method: 'cash',
          order_id: 4242,
          payment_id: 7,
        }),
      });
      expect(tx.$queryRaw.mock.invocationCallOrder[0]).toBeLessThan(
        tx.cash_register_movements.create.mock.invocationCallOrder[0],
      );
    });

    it('B26: método sin type se rechaza con PAY_METHOD_MISCONFIGURED, no cuenta como efectivo', async () => {
      const { tx, methodId } = arrangeCashRegister('untyped');

      await expect(processSinglePayment(methodId)).rejects.toMatchObject({
        response: expect.objectContaining({ error_code: 'PAY_METHOD_MISCONFIGURED' }),
      });
      expect(tx.cash_register_movements.create).not.toHaveBeenCalled();
    });

    it('caja deshabilitada y sin sesión permite el cobro sin movimiento', async () => {
      const { tx, methodId } = arrangeCashRegister('cash', { enabled: false });
      tx.cash_register_sessions.findFirst.mockResolvedValue(null);

      await processSinglePayment(methodId);

      expect(tx.payments.create).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ state: 'succeeded' }) }),
      );
      expect(tx.cash_register_sessions.findFirst).not.toHaveBeenCalled();
      expect(tx.cash_register_movements.create).not.toHaveBeenCalled();
    });
  });

  /**
   * Cobro multimétodo de contado en el POS (paso 2 del plan de pago
   * multimétodo): `payments[]` con 2 tramos crea 2 filas `succeeded` en la
   * misma transacción, emite un `payment.received` por tramo con su porción
   * de venta y registra un movimiento de caja por tramo. La guarda QUI-704
   * sigue rechazando un segundo cobro de mesa antes de crear filas, y el
   * contrato escalar conserva su comportamiento histórico.
   *
   * A diferencia de los bloques anteriores (que cortan con un STOP), estos
   * casos corren `processPosPayment` COMPLETO —incluido el post-commit— para
   * observar la respuesta `payments[]` y los movimientos de caja. El `tx`
   * es un fake con estado (saldo que acumula, pagos creados visibles como
   * previos) para que `resolvePaymentReceivedSaleFields` (real, no mockeada)
   * reparta con la misma aritmética que en producción.
   */
  describe('processPosPayment — cobro multimétodo de contado (2 tramos)', () => {
    const posUser: any = {
      id: 1,
      email: 'cajero@example.com',
      organization_id: 1,
      roles: ['super_admin'],
    };

    const CASH_METHOD_ID = 9;
    const TRANSFER_METHOD_ID = 10;
    const WALLET_METHOD_ID = 11;

    const cashMethodRow = {
      id: CASH_METHOD_ID,
      display_name: 'Efectivo',
      custom_config: {},
      system_payment_method: {
        type: 'cash',
        processing_mode: payment_processing_mode_enum.DIRECT,
        display_name: 'Efectivo',
      },
    };
    const transferMethodRow = {
      id: TRANSFER_METHOD_ID,
      display_name: 'Transferencia',
      custom_config: {},
      system_payment_method: {
        type: 'bank_transfer',
        processing_mode: payment_processing_mode_enum.DIRECT,
        display_name: 'Transferencia',
      },
    };
    const methodsById: Record<number, any> = {
      [CASH_METHOD_ID]: cashMethodRow,
      [TRANSFER_METHOD_ID]: transferMethodRow,
      [WALLET_METHOD_ID]: {
        id: WALLET_METHOD_ID,
        display_name: 'Saldo Wallet',
        system_payment_method: {
          type: 'wallet', processing_mode: payment_processing_mode_enum.DIRECT,
          display_name: 'Saldo Wallet', is_active: true,
        },
      },
    };

    /**
     * @param tableSessionOrderId orden de mesa adoptada (proyección B.1);
     *   `null` = venta retail sin mesa.
     * @param spyOrderCreation `false` para dejar correr el
     *   `createOrUpdateOrderFromPos` real (casos de guarda QUI-704).
     */
    const arrangeMultiLegSale = (
      tableSessionOrderId: number | null = null,
      spyOrderCreation = true,
    ) => {
      mockRequestContext({ store_id: 1, organization_id: 1 });

      // Venta de $100.000: subtotal 84.034 + IVA 15.966. Sin descuento,
      // envío ni propina para que Σ porciones = totales sea exacto.
      const order = buildOrder({
        id: 4242,
        store_id: 1,
        customer_id: 77,
        order_number: 'POS-MULTI-1',
        delivery_type: 'direct_delivery',
        subtotal_amount: new Prisma.Decimal(84034),
        tax_amount: new Prisma.Decimal(15966),
        discount_amount: new Prisma.Decimal(0),
        tip_amount: new Prisma.Decimal(0),
        shipping_cost: new Prisma.Decimal(0),
        shipping_tax_amount: new Prisma.Decimal(0),
        grand_total: new Prisma.Decimal(100000),
        total_paid: new Prisma.Decimal(0),
        remaining_balance: new Prisma.Decimal(100000),
        stores: { id: 1, organization_id: 1 },
        order_items: [],
      });

      // Estado vivo del fake: lo que `create`/`update` escriben, los
      // `find*` posteriores lo ven — igual que dentro de un `tx` real.
      let nextPaymentId = 7;
      const createdPayments: any[] = [];
      let fakeTotalPaid = 0;
      let fakeOrderState: string = order.state;

      const tx: any = {
        wallets: { findFirst: jest.fn().mockResolvedValue({ id: 91 }) },
        kitchen_tickets: { findMany: jest.fn().mockResolvedValue([]) },
        // Tienda NO restaurante → el auto-fire (B5) no corre.
        stores: {
          findUnique: jest.fn().mockResolvedValue({ industries: ['retail'] }),
        },
        store_payment_methods: {
          findMany: jest.fn(async ({ where }: any) => {
            const ids: number[] = where?.id?.in ?? [];
            return ids
              .filter((id) => methodsById[id])
              .map((id) => methodsById[id]);
          }),
          findFirst: jest.fn(async ({ where }: any) =>
            where?.id != null ? (methodsById[where.id] ?? null) : cashMethodRow,
          ),
        },
        cash_register_sessions: {
          findFirst: jest.fn().mockResolvedValue({ id: 5 }),
        },
        cash_register_movements: { create: jest.fn().mockResolvedValue({}) },
        stock_reservations: { findMany: jest.fn().mockResolvedValue([]) },
        $queryRaw: jest.fn().mockResolvedValue([{ id: 5 }]),
        payments: {
          create: jest.fn(async ({ data, include }: any) => {
            const row = {
              id: nextPaymentId++,
              ...data,
              store_payment_method:
                methodsById[data.store_payment_method_id] ?? null,
            };
            void include;
            createdPayments.push(row);
            return row;
          }),
          update: jest.fn(async ({ where, data }: any) => {
            const row = createdPayments.find((payment) => payment.id === where.id);
            Object.assign(row, data);
            return row;
          }),
          // `resolvePaymentReceivedSaleFields` lee los OTROS pagos
          // liquidados como previos del reparto.
          findMany: jest.fn(async ({ where }: any) =>
            createdPayments.filter((row) => row.id !== where?.id?.not),
          ),
          findFirst: jest.fn().mockResolvedValue(null),
        },
        orders: {
          findFirst: jest.fn().mockResolvedValue(null),
          update: jest.fn(async ({ data }: any) => {
            if (data.total_paid != null) {
              fakeTotalPaid = Number(data.total_paid);
            }
            if (typeof data.state === 'string') {
              fakeOrderState = data.state;
            }
            return { id: order.id };
          }),
          // Una sola respuesta con TODOS los campos que leen los distintos
          // consumidores (`applyOrderBalanceOnPayment`,
          // `resolvePaymentReceivedSaleFields`, refresco de estado).
          findUnique: jest.fn(async () => ({
            id: order.id,
            order_number: order.order_number,
            state: fakeOrderState,
            subtotal_amount: order.subtotal_amount,
            discount_amount: order.discount_amount,
            tax_amount: order.tax_amount,
            shipping_cost: order.shipping_cost,
            // `buildOrder` no declara esta columna: el fixture la pasa en 0.
            shipping_tax_amount: new Prisma.Decimal(0),
            tip_amount: order.tip_amount,
            grand_total: order.grand_total,
            total_paid: new Prisma.Decimal(fakeTotalPaid),
            order_items: [],
          })),
        },
        order_items: { findMany: jest.fn().mockResolvedValue([]) },
        table_sessions: { findUnique: jest.fn().mockResolvedValue(null) },
      };

      (prisma as any).$transaction = jest.fn(async (cb: any) => cb(tx));

      if (spyOrderCreation) {
        jest
          .spyOn(service as any, 'createOrUpdateOrderFromPos')
          .mockResolvedValue({
            order,
            hasSerialized: false,
            promotionsSnapshot: [],
            appliedPromotions: [],
            couponInfo: {
              coupon_id: null,
              coupon_code: null,
              discount_amount: 0,
            },
            kitchenFire: null,
            closedSessionId: null,
            tableSessionOrderId,
          });
      }
      jest
        .spyOn(service as any, 'hasPendingKitchenItemsTx')
        .mockResolvedValue(false);

      (
        fiscalThreshold.assertInvoiceNotRequired as jest.Mock
      ).mockResolvedValue(undefined);

      return { order, tx, createdPayments };
    };

    const buildMultiDto = (overrides: any = {}): any => ({
      store_id: 1,
      currency: 'COP',
      customer_id: 77,
      items: [],
      requires_payment: true,
      payments: [
        {
          store_payment_method_id: CASH_METHOD_ID,
          amount: 20000,
          amount_received: 50000,
        },
        { store_payment_method_id: TRANSFER_METHOD_ID, amount: 80000 },
      ],
      ...overrides,
    });

    /** Payloads de `payment.received` emitidos, en orden. */
    const receivedPayloads = (): any[] =>
      emitMock.mock.calls
        .filter((call) => call[0] === 'payment.received')
        .map((call) => call[1]);

    afterEach(() => {
      jest.restoreAllMocks();
    });

    it('QUI-1284: orden de un cliente en línea cobrada en el POS: con código guarda a su dueño; sin código se cobra aunque sea obligatorio', async () => {
      arrangeMultiLegSale();
      const create = jest.spyOn(service as any, 'createOrUpdateOrderFromPos');
      jest.spyOn((service as any).settingsService, 'getSettings').mockResolvedValue({
        pos: { seller_code_enabled: true, seller_code_required: true },
      });
      (prisma as any).store_users = {
        ...(prisma as any).store_users,
        findFirst: jest.fn().mockResolvedValue({
          user: { id: 2, first_name: 'Ana', last_name: 'Ruiz', state: 'active' },
        }),
      };
      jest.spyOn((prisma as any).orders, 'findFirst').mockResolvedValue({
        users_orders_seller: null,
        users_orders_created_by: {
          id: 9, first_name: 'Carla', last_name: 'Mora',
          user_roles: [{ roles: { name: 'customer' } }],
        },
      });

      await service.processPosPayment(buildMultiDto({ order_id: 4242, seller_code: 'A1' }), posUser);
      await service.processPosPayment(buildMultiDto({ order_id: 4242 }), posUser);

      const sellers = create.mock.calls
        .map((args) => args.find((arg: any) => arg?.resolved_seller_user_id !== undefined) as any)
        .map((dto) => dto.resolved_seller_user_id);
      expect(sellers).toEqual([2, null]);
    });

    it('crea una fila succeeded por tramo y responde payments[] con payment como primero', async () => {
      const { tx } = arrangeMultiLegSale();

      const result = await service.processPosPayment(buildMultiDto(), posUser);

      expect(tx.payments.create).toHaveBeenCalledTimes(2);
      expect(tx.payments.create).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({
          data: expect.objectContaining({
            order_id: 4242,
            store_payment_method_id: CASH_METHOD_ID,
            amount: 20000,
            state: 'succeeded',
          }),
        }),
      );
      expect(tx.payments.create).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({
          data: expect.objectContaining({
            order_id: 4242,
            store_payment_method_id: TRANSFER_METHOD_ID,
            amount: 80000,
            state: 'succeeded',
          }),
        }),
      );
      // El vuelto del acto (50.000 − 20.000) vive sólo en el tramo en
      // efectivo; el otro tramo nace con vuelto 0.
      const legRows = tx.payments.create.mock.calls.map(
        (call: any) => call[0].data,
      );
      expect(legRows[0].gateway_response.change).toBe(30000);
      expect(legRows[1].gateway_response.change).toBe(0);

      // El saldo cierra a cero dentro del mismo acto (todo o nada).
      expect(tx.orders.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            total_paid: 100000,
            remaining_balance: 0,
          }),
        }),
      );

      // Respuesta: `payments[]` por tramo, `payment` = el primero (móvil).
      expect(result.payments).toHaveLength(2);
      expect(result.payments![0]).toMatchObject({
        id: result.payment!.id,
        amount: 20000,
        payment_method: 'Efectivo',
        change: 30000,
      });
      expect(result.payments![1]).toMatchObject({
        amount: 80000,
        payment_method: 'Transferencia',
        change: 0,
      });
      expect(result.payment).toMatchObject({
        amount: 20000,
        payment_method: 'Efectivo',
        change: 30000,
      });
      expect(result.order).toMatchObject({ id: 4242, status: 'finished' });
      expect(result).not.toHaveProperty('_leg_payments');

      // Plan order-truth-and-invoice-tz (Step 6) — un payment_registered por
      // tramo, dentro de la MISMA tx que crea la fila de pago.
      expect(orderHistory.record).toHaveBeenCalledWith(
        tx,
        expect.objectContaining({
          orderId: 4242,
          storeId: 1,
          organizationId: 1,
          type: 'payment_registered',
          amount: 20000,
        }),
      );
      expect(orderHistory.record).toHaveBeenCalledWith(
        tx,
        expect.objectContaining({
          orderId: 4242,
          storeId: 1,
          organizationId: 1,
          type: 'payment_registered',
          amount: 80000,
        }),
      );
    });

    it('QUI-1284: Juan cobra con el código de Ana: la orden queda a nombre de Ana y cada tramo cobrado por Juan', async () => {
      const { tx } = arrangeMultiLegSale();
      const create = jest.spyOn(service as any, 'createOrUpdateOrderFromPos');
      jest.spyOn((service as any).settingsService, 'getSettings').mockResolvedValue({
        pos: { seller_code_enabled: true, seller_code_required: true },
      });
      (prisma as any).store_users = {
        ...(prisma as any).store_users,
        findFirst: jest.fn().mockResolvedValue({
          user: { id: 2, first_name: 'Ana', last_name: 'Ruiz', state: 'active' },
        }),
      };

      await expect(
        service.processPosPayment(buildMultiDto(), posUser),
      ).rejects.toMatchObject({ errorCode: 'SELLER_CODE_REQUIRED_001' });
      expect(tx.payments.create).not.toHaveBeenCalled();

      await RequestContextService.runIsolated(
        { store_id: 1, organization_id: 1, user_id: 3, roles: ['cashier'] } as any,
        () =>
          service.processPosPayment(
            // Un id enviado por el navegador no atribuye la venta.
            buildMultiDto({ seller_code: 'A1', seller_user_id: 99 }),
            posUser,
          ),
      );

      const dto = create.mock.calls.flat().find(
        (arg: any) => arg?.resolved_seller_user_id !== undefined,
      ) as any;
      expect(dto.resolved_seller_user_id).toBe(2);
      expect(
        tx.payments.create.mock.calls.map(([{ data }]: any) => data.collected_by_user_id),
      ).toEqual([3, 3]);
    });

    it('Wallet + efectivo debita el ledger dentro de la misma tx y emite ambos pagos liquidados', async () => {
      const { tx } = arrangeMultiLegSale();
      (prisma as any).payments = { findFirst: jest.fn().mockResolvedValue(null) };
      const debitInTransaction = jest.fn().mockResolvedValue({
        transaction: { id: 305 }, balance_after: 10000,
      });
      (service as any).walletBalanceService = { debitInTransaction };
      const result = await service.processPosPayment(buildMultiDto({
        idempotency_key: 'wallet-combined-1',
        payments: [
          { store_payment_method_id: CASH_METHOD_ID, amount: 20000, amount_received: 20000 },
          { store_payment_method_id: WALLET_METHOD_ID, amount: 80000 },
        ],
      }), posUser);

      expect(tx.payments.create.mock.calls[1][0].data).toMatchObject({
        state: 'pending', amount: 80000,
        financial_idempotency_key: 'pos_wallet_multi_1_wallet-combined-1',
      });
      expect(debitInTransaction).toHaveBeenCalledWith(tx, 91, 80000,
        expect.objectContaining({ reference_type: 'payment', expected_store_id: 1,
          expected_customer_id: 77 }));
      expect(tx.payments.update).toHaveBeenCalledWith(expect.objectContaining({
        data: expect.objectContaining({ state: 'succeeded', transaction_id: 'wallet_305' }),
      }));
      expect(result.payments).toHaveLength(2);
      expect(result.payments![1]).toMatchObject({ status: 'succeeded', transaction_id: 'wallet_305' });
      expect(receivedPayloads()).toHaveLength(2);
    });

    it('saldo Wallet insuficiente aborta antes del fan-out de pagos', async () => {
      arrangeMultiLegSale();
      (prisma as any).payments = { findFirst: jest.fn().mockResolvedValue(null) };
      (service as any).walletBalanceService = {
        debitInTransaction: jest.fn().mockRejectedValue(new BadRequestException('Insufficient wallet balance')),
      };
      await expect(service.processPosPayment(buildMultiDto({
        idempotency_key: 'wallet-combined-2',
        payments: [
          { store_payment_method_id: CASH_METHOD_ID, amount: 20000, amount_received: 20000 },
          { store_payment_method_id: WALLET_METHOD_ID, amount: 80000 },
        ],
      }), posUser)).rejects.toMatchObject({
        errorCode: ErrorCodes.PAY_MULTI_TENDER_WALLET_INSUFFICIENT.code,
      });
      expect(receivedPayloads()).toHaveLength(0);
    });

    it('reintento con la misma llave devuelve la venta ya pagada sin nuevo débito', async () => {
      arrangeMultiLegSale();
      const dto = buildMultiDto({
        idempotency_key: 'wallet-combined-retry',
        payments: [
          { store_payment_method_id: CASH_METHOD_ID, amount: 20000, amount_received: 20000 },
          { store_payment_method_id: WALLET_METHOD_ID, amount: 80000 },
        ],
      });
      const fingerprint = (service as any).posWalletAttemptFingerprint(dto);
      const rows = [
        { id: 7, amount: new Prisma.Decimal(20000), state: 'succeeded',
          transaction_id: 'cash_7', store_payment_method: cashMethodRow,
          gateway_response: { change: 0, metadata: { pos_multi_attempt_key: 'wallet-combined-retry' } } },
        { id: 8, amount: new Prisma.Decimal(80000), state: 'succeeded',
          transaction_id: 'wallet_305', store_payment_method: methodsById[WALLET_METHOD_ID],
          gateway_response: { change: 0, metadata: { pos_multi_attempt_key: 'wallet-combined-retry' } } },
      ];
      (prisma as any).payments = { findFirst: jest.fn().mockResolvedValue({
        ...rows[1],
        gateway_response: { metadata: { pos_attempt_fingerprint: fingerprint,
          pos_multi_attempt_key: 'wallet-combined-retry' } },
        orders: { id: 4242, store_id: 1, customer_id: 77, customer_alias: null,
          order_number: 'POS-MULTI-1', state: 'finished', grand_total: new Prisma.Decimal(100000),
          payments: rows },
      }) };

      const result = await service.processPosPayment(dto, posUser);
      expect(result.success).toBe(true);
      expect(result.order?.id).toBe(4242);
      expect(result.payments?.map((payment) => payment.transaction_id))
        .toEqual(['cash_7', 'wallet_305']);
      expect((prisma as any).$transaction).not.toHaveBeenCalled();
    });

    it('QUI-576: el reintento con retención reconstruye withholding (Σ withheld_amount + líneas sufridas)', async () => {
      arrangeMultiLegSale();
      const dto = buildMultiDto({
        idempotency_key: 'wallet-wh-retry',
        payments: [
          { store_payment_method_id: CASH_METHOD_ID, amount: 20000, amount_received: 20000 },
          { store_payment_method_id: WALLET_METHOD_ID, amount: 77310.91 },
        ],
      });
      const fingerprint = (service as any).posWalletAttemptFingerprint(dto);
      const meta = { pos_multi_attempt_key: 'wallet-wh-retry' };
      const rows = [
        { id: 7, amount: new Prisma.Decimal(20000), withheld_amount: new Prisma.Decimal('552.67'),
          state: 'succeeded', transaction_id: 'cash_7', store_payment_method: cashMethodRow,
          gateway_response: { change: 0, metadata: meta } },
        { id: 8, amount: new Prisma.Decimal('77310.91'), withheld_amount: new Prisma.Decimal('2136.42'),
          state: 'succeeded', transaction_id: 'wallet_306', store_payment_method: methodsById[WALLET_METHOD_ID],
          gateway_response: { change: 0, metadata: meta } },
      ];
      const findMany = jest.fn().mockResolvedValue([
        { concept_id: 3, withholding_type: 'retefuente', base_amount: new Prisma.Decimal(84034),
          withholding_rate: new Prisma.Decimal('0.025'), withholding_amount: new Prisma.Decimal('2100.85'),
          concept: { code: 'RF-COMPRAS' } },
        { concept_id: 4, withholding_type: 'reteica', base_amount: new Prisma.Decimal(84034),
          withholding_rate: new Prisma.Decimal('0.007'), withholding_amount: new Prisma.Decimal('588.24'),
          concept: { code: 'RI-COMERCIO' } },
      ]);
      (prisma as any).withholding_calculations = { findMany };
      (prisma as any).payments = { findFirst: jest.fn().mockResolvedValue({
        ...rows[1],
        gateway_response: { metadata: { ...meta, pos_attempt_fingerprint: fingerprint } },
        orders: { id: 4242, store_id: 1, customer_id: 77, customer_alias: null,
          order_number: 'POS-MULTI-1', state: 'finished', grand_total: new Prisma.Decimal(100000),
          payments: rows },
      }) };

      const result = await service.processPosPayment(dto, posUser);

      expect(findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { order_id: 4242, role: 'suffered' } }),
      );
      expect(result.withholding).toEqual({
        total: 2689.09,
        lines: [
          expect.objectContaining({ concept_code: 'RF-COMPRAS', amount: 2100.85, role: 'suffered',
            account_role: 'withholding.suffered.retefuente_receivable' }),
          expect.objectContaining({ concept_code: 'RI-COMERCIO', amount: 588.24 }),
        ],
      });
      expect((prisma as any).$transaction).not.toHaveBeenCalled();
    });

    it('emite un payment.received por tramo que suma el total y cuadra subtotal+impuesto', async () => {
      arrangeMultiLegSale();

      await service.processPosPayment(buildMultiDto(), posUser);

      const received = receivedPayloads();
      expect(received).toHaveLength(2);
      // Mismo orden de creación que las filas.
      expect(received.map((event) => event.amount)).toEqual([20000, 80000]);
      expect(
        received.reduce((sum, event) => sum + Number(event.amount), 0),
      ).toBe(100000);
      // Cada tramo cae en su cuenta y la Σ de los asientos cuadra con la
      // venta: subtotal + impuesto de las porciones = los de la orden.
      expect(
        received.reduce(
          (sum, event) =>
            sum + Number(event.subtotal_amount) + Number(event.tax_amount),
          0,
        ),
      ).toBe(84034 + 15966);
      for (const event of received) {
        expect(event.order_id).toBe(4242);
        expect(Number(event.subtotal_amount)).toBeGreaterThan(0);
        expect(Number(event.tax_amount)).toBeGreaterThan(0);
      }
      // `order.paid` lleva todos los ids del acto y conserva el primero.
      const orderPaid = emitMock.mock.calls.find(
        (call) => call[0] === 'order.paid',
      )?.[1];
      expect(orderPaid.payment_ids).toHaveLength(2);
      expect(orderPaid.payment_id).toBe(orderPaid.payment_ids[0]);
    });

    it('registra un movimiento de caja por tramo, cada uno contra su método', async () => {
      const { tx } = arrangeMultiLegSale();
      // Caja habilitada con rastreo de no-efectivo: sin el flag, el tramo
      // de transferencia se omite por diseño (no es under-test aquí).
      (settingsService.getSettings as jest.Mock).mockResolvedValue({
        checkout: { require_customer_data: false },
        pos: { cash_register: { enabled: true, track_non_cash_payments: true } },
      });
      await service.processPosPayment(buildMultiDto(), posUser);
      expect(tx.cash_register_sessions.findFirst).toHaveBeenCalledWith({
        where: { store_id: 1, opened_by: posUser.id, status: 'open' },
        select: { id: true },
      });
      expect(tx.$queryRaw).toHaveBeenCalledTimes(1);
      expect(tx.cash_register_movements.create).toHaveBeenCalledTimes(2);
      expect(tx.cash_register_movements.create).toHaveBeenNthCalledWith(
        1,
        { data: expect.objectContaining({ session_id: 5, store_id: 1, user_id: 1, type: 'sale', amount: 20000, payment_method: 'cash', order_id: 4242, payment_id: 7 }) },
      );
      expect(tx.cash_register_movements.create).toHaveBeenNthCalledWith(
        2,
        { data: expect.objectContaining({ session_id: 5, store_id: 1, user_id: 1, type: 'sale', amount: 80000, payment_method: 'bank_transfer', order_id: 4242, payment_id: 8 }) },
      );
      const movementPaymentIds = tx.cash_register_movements.create.mock.calls.map(
        (call: any) => call[0].data.payment_id,
      );
      expect(new Set(movementPaymentIds).size).toBe(2);
    });

    it('QUI-893: con "Registrar Pagos No Efectivo" apagado solo registra el tramo en efectivo', async () => {
      const { tx } = arrangeMultiLegSale();
      (settingsService.getSettings as jest.Mock).mockResolvedValue({
        checkout: { require_customer_data: false },
        pos: { cash_register: { enabled: true, track_non_cash_payments: false } },
      });
      await service.processPosPayment(buildMultiDto(), posUser);
      expect(tx.cash_register_movements.create).toHaveBeenCalledTimes(1);
      expect(tx.cash_register_movements.create).toHaveBeenCalledWith({
        data: expect.objectContaining({ type: 'sale', amount: 20000, payment_method: 'cash', payment_id: 7 }),
      });
    });

    it('revierte el pago si no encuentra una sesión abierta para registrar el movimiento', async () => {
      const { tx } = arrangeMultiLegSale();
      (settingsService.getSettings as jest.Mock).mockResolvedValue({
        checkout: { require_customer_data: false },
        pos: { cash_register: { enabled: true, track_non_cash_payments: true } },
      });
      tx.cash_register_sessions.findFirst.mockResolvedValue(null);

      await expect(
        service.processPosPayment(buildMultiDto(), posUser),
      ).rejects.toThrow('No hay una caja abierta para registrar el pago.');

      expect(tx.cash_register_movements.create).not.toHaveBeenCalled();
    });

    it('revierte el pago si la sesión se cerró antes de obtener el lock', async () => {
      const { tx } = arrangeMultiLegSale();
      (settingsService.getSettings as jest.Mock).mockResolvedValue({
        checkout: { require_customer_data: false },
        pos: { cash_register: { enabled: true, track_non_cash_payments: true } },
      });
      tx.$queryRaw.mockResolvedValue([]);

      await expect(
        service.processPosPayment(buildMultiDto(), posUser),
      ).rejects.toThrow('La caja ya no está abierta para registrar el pago.');

      expect(tx.cash_register_movements.create).not.toHaveBeenCalled();
    });

    /** Mesa cuya orden de 100.000 ya tiene `paid` liquidado, por el camino real. */
    const arrangeTableWithPrior = (paid: number, order: any = {}) => {
      const arranged = arrangeMultiLegSale(null, false);
      const { tx, createdPayments } = arranged;
      const calls: string[] = [];
      tx.$queryRaw = jest.fn(async () => { calls.push('lock'); return [{ id: 4242 }]; });
      tx.table_sessions.findUnique.mockResolvedValue({
        id: 99, store_id: 1, order_id: 4242, closed_at: null,
        order: { id: 4242, store_id: 1, grand_total: new Prisma.Decimal(100000), ...order },
      });
      tx.payments.findMany = jest.fn(async ({ where }: any) => {
        if (where?.state?.in && !where.id) calls.push('payments');
        return [
          ...(paid > 0
            ? [{ id: 5, state: 'succeeded', amount: new Prisma.Decimal(paid), withheld_amount: new Prisma.Decimal(0) }]
            : []),
          ...createdPayments,
        ].filter((row: any) => row.id !== where?.id?.not);
      });
      return { ...arranged, calls };
    };

    it('mesa sin saldo rechaza 409 POS_TABLE_SESSION_ALREADY_CHARGED sin crear filas (QUI-704, QUI-1343)', async () => {
      const { tx, calls } = arrangeTableWithPrior(100000);

      const error = await service
        .processPosPayment(buildMultiDto({ table_session_id: 99 }), posUser)
        .catch((caught) => caught);

      expect(error).toMatchObject({ errorCode: 'POS_TABLE_SESSION_ALREADY_CHARGED' });
      expect(error.getStatus()).toBe(409);
      expect(tx.payments.create).not.toHaveBeenCalled();
      expect(tx.orders.update).not.toHaveBeenCalled();
      // El bloqueo de la orden va antes de leer los pagos: el segundo equipo
      // espera y ve el pago del primero.
      expect(calls.slice(0, 2)).toEqual(['lock', 'payments']);
    });

    it('QUI-1343: una orden a crédito con abono no se cobra de contado desde la mesa', async () => {
      const credit = arrangeTableWithPrior(40000, { payment_form: '2' });
      await expect(
        service.processPosPayment(buildMultiDto({ table_session_id: 99 }), posUser),
      ).rejects.toMatchObject({ errorCode: 'ORD_PAY_CREDIT_ORDER_001' });
      expect(credit.tx.payments.create).not.toHaveBeenCalled();
    });

    it.each([
      ['con abonos solo en Cartera', { total_paid: 40000, remaining_balance: 60000 }, []],
      ['pagada, devuelta y reactivada', { total_paid: 0, remaining_balance: 0 }, [{ paid_amount: 100000, balance: 0 }]],
    ])('QUI-1361: una mesa a crédito %s no se cobra por el total', async (_case, balance, receivables) => {
      const { tx } = arrangeTableWithPrior(0, { payment_form: '2', ...balance });
      tx.accounts_receivable = { findMany: jest.fn().mockResolvedValue(receivables) };
      await expect(
        service.processPosPayment(buildMultiDto({ table_session_id: 99 }), posUser),
      ).rejects.toMatchObject({ errorCode: 'ORD_PAY_CREDIT_ORDER_001' });
      expect(tx.payments.create).not.toHaveBeenCalled();
    });

    it.each([
      ['mostraba el total viejo', { expected_amount_due: 100000 }],
      ['no dice qué mostraba', {}],
    ])('QUI-1343: con 60.000 ya pagados, un cobro de un solo método que %s se rechaza con lo que falta', async (_case, seen) => {
      const { tx } = arrangeTableWithPrior(60000);
      const error = await service
        .processPosPayment(
          buildMultiDto({
            table_session_id: 99, payments: undefined,
            store_payment_method_id: CASH_METHOD_ID, amount_received: 100000, ...seen,
          }),
          posUser,
        )
        .catch((caught) => caught);
      expect(error).toMatchObject({ errorCode: 'POS_TABLE_BALANCE_CHANGED_001' });
      expect(error.getStatus()).toBe(409);
      expect(error.getResponse()).toMatchObject({
        message: expect.stringContaining('falta $40.000'),
        details: { balance_due: 40000 },
      });
      expect(tx.payments.create).not.toHaveBeenCalled();
      expect(tx.orders.update).not.toHaveBeenCalled();
    });

    it('QUI-1343: si el total guardado quedó viejo, lo actualiza tras deshacer el cobro', async () => {
      const { tx } = arrangeTableWithPrior(0, { grand_total: new Prisma.Decimal(90000) });
      const sessions = (service as any).tableSessionsService;
      sessions.refreshOpenAccountTotals = jest.fn().mockResolvedValue(undefined);
      jest.spyOn(service as any, 'createOrUpdateOrderFromPos').mockImplementation(async () =>
        rejectTableBalanceChanged('El saldo cambió', 100000, 4242));
      await expect(
        service.processPosPayment(buildMultiDto({ table_session_id: 99 }), posUser),
      ).rejects.toMatchObject({ errorCode: 'POS_TABLE_BALANCE_CHANGED_001' });
      expect(sessions.refreshOpenAccountTotals).toHaveBeenCalledWith(4242);
      expect(tx.payments.create).not.toHaveBeenCalled();
    });

    it('QUI-1343: el detalle de la orden la está cobrando: la mesa no cobra', async () => {
      const { tx } = arrangeTableWithPrior(0, { state: 'processing', updated_at: new Date() });
      await expect(
        service.processPosPayment(buildMultiDto({ table_session_id: 99 }), posUser),
      ).rejects.toMatchObject({ errorCode: 'POS_TABLE_CHARGE_IN_PROGRESS_001' });
      expect(tx.payments.create).not.toHaveBeenCalled();
    });

    describe('QUI-1343: mesa con pago previo y saldo de 40.000', () => {
      const arrangeBalance = () => {
        const arranged = arrangeTableWithPrior(60000);
        const emitFirst = jest.fn();
        const sessions = (service as any).tableSessionsService;
        sessions.emitSessionPaid = jest.fn();
        sessions.projectOrderPaymentToTableSession.mockResolvedValue({ sessionId: 99, alreadyPaid: true, emitAfterCommit: emitFirst });
        // La orden ya cuadrada por `applyPosPaymentToTableSession`: 100.000 con 60.000 pagados.
        jest.spyOn(service as any, 'createOrUpdateOrderFromPos').mockResolvedValue({
          order: arranged.order, hasSerialized: false, promotionsSnapshot: [], appliedPromotions: [],
          couponInfo: { coupon_id: null, coupon_code: null, discount_amount: 0 },
          kitchenFire: null, closedSessionId: null, tableSessionOrderId: 4242, tableBalanceDue: 40000,
        });
        return { ...arranged, sessions };
      };

      it('cobra solo lo que falta, da vuelto sobre ese monto y avisa a los demás equipos', async () => {
        const { tx, sessions } = arrangeBalance();
        const result: any = await service.processPosPayment(
          buildMultiDto({
            table_session_id: 99, payments: undefined,
            store_payment_method_id: CASH_METHOD_ID, amount_received: 50000,
          }),
          posUser,
        );
        expect(tx.payments.create).toHaveBeenCalledTimes(1);
        expect(tx.payments.create.mock.calls[0][0].data).toMatchObject({ amount: 40000, state: 'succeeded' });
        expect(result.payment.change).toBe(10000);
        expect(receivedPayloads().map((p) => Number(p.amount))).toEqual([40000]);
        expect(result.order.status).toBe('finished');
        expect(sessions.emitSessionPaid).toHaveBeenCalledTimes(1);
        // Los 60.000 previos no estaban en `total_paid` (pago por pasarela): el
        // saldo sale de los pagos y la orden no queda con una deuda falsa.
        const balances = tx.orders.update.mock.calls
          .map(([args]: any[]) => args.data)
          .filter((data: any) => data.total_paid != null);
        expect(balances.at(-1)).toMatchObject({ total_paid: 100000, remaining_balance: 0 });
      });

      it('rechaza tramos que suman el total de la cuenta en vez del saldo', async () => {
        const { tx } = arrangeBalance();
        await expect(
          service.processPosPayment(buildMultiDto({ table_session_id: 99 }), posUser),
        ).rejects.toMatchObject({ errorCode: 'PAY_MULTI_TENDER_SUM_MISMATCH' });
        expect(tx.payments.create).not.toHaveBeenCalled();
      });
    });

    it('QUI-1343: anular el pago y volver a cobrar avisa a los demás equipos aunque siga `paid_at`', async () => {
      arrangeMultiLegSale(4242);
      const sessions = (service as any).tableSessionsService;
      sessions.emitSessionPaid = jest.fn();
      const emitAfterCommit = jest.fn();
      sessions.projectOrderPaymentToTableSession.mockResolvedValue({ sessionId: 99, alreadyPaid: true, emitAfterCommit });
      await service.processPosPayment(buildMultiDto(), posUser);
      expect(sessions.emitSessionPaid).toHaveBeenCalledTimes(1);
      expect(emitAfterCommit).not.toHaveBeenCalled();
    });

    it('mesa multimétodo proyecta TODOS los ids del acto y emite una sola vez', async () => {
      const { order, tx } = arrangeMultiLegSale(4242);
      const emitFirst = jest.fn();
      const emitSecond = jest.fn();
      const project = (service as any).tableSessionsService
        .projectOrderPaymentToTableSession as jest.Mock;
      project
        .mockResolvedValueOnce({ sessionId: 99, emitAfterCommit: emitFirst })
        .mockResolvedValueOnce({ sessionId: 99, emitAfterCommit: emitSecond });

      const result = await service.processPosPayment(buildMultiDto(), posUser);

      const legIds = tx.payments.create.mock.calls.map(
        (_call: any, index: number) => 7 + index,
      );
      expect(project).toHaveBeenCalledTimes(2);
      expect(project).toHaveBeenNthCalledWith(1, order.id, legIds[0], tx);
      expect(project).toHaveBeenNthCalledWith(2, order.id, legIds[1], tx);
      expect((result as any).paid_session_id).toBe(99);
      // First-wins: sólo el primer tramo fija el emit post-commit.
      expect(emitFirst).toHaveBeenCalledTimes(1);
      expect(emitSecond).not.toHaveBeenCalled();
    });

    it('regresión escalar: un método crea 1 fila, 1 evento con totales plenos y respuesta sin payments[]', async () => {
      const { tx } = arrangeMultiLegSale();

      const result = await service.processPosPayment(
        buildMultiDto({
          payments: undefined,
          store_payment_method_id: CASH_METHOD_ID,
          amount_received: 120000,
        }),
        posUser,
      );

      expect(tx.payments.create).toHaveBeenCalledTimes(1);
      expect(tx.payments.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            order_id: 4242,
            store_payment_method_id: CASH_METHOD_ID,
            amount: 100000,
            state: 'succeeded',
          }),
        }),
      );

      // Payload contable histórico: totales de la orden, sin prorrateo.
      const received = receivedPayloads();
      expect(received).toHaveLength(1);
      expect(received[0]).toMatchObject({
        order_id: 4242,
        amount: 100000,
        subtotal_amount: 84034,
        tax_amount: 15966,
        discount_amount: 0,
        tip_amount: 0,
      });

      // Respuesta histórica: sin clave `payments`… salvo el fix ordenado por
      // el plan (el vuelto ahora sí viaja en `payment.change`: antes era
      // `undefined` porque la rama directa nunca lo fijaba top-level).
      expect(result).not.toHaveProperty('payments');
      expect(result.payment).toMatchObject({ amount: 100000, change: 20000 });
      expect(result.order).toMatchObject({ status: 'finished' });
      expect(tx.orders.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            total_paid: 100000,
            remaining_balance: 0,
          }),
        }),
      );
    });

    it('regresión escalar: efectivo insuficiente conserva su error histórico (no el multimétodo)', async () => {
      const { tx } = arrangeMultiLegSale();

      const error = await service
        .processPosPayment(
          buildMultiDto({
            payments: undefined,
            store_payment_method_id: CASH_METHOD_ID,
            amount_received: 50000,
          }),
          posUser,
        )
        .catch((caught) => caught);

      // El carril escalar NO se renruta por el normalizador: mismo
      // `BadRequestException` y mismo mensaje de siempre.
      expect(error).toBeInstanceOf(BadRequestException);
      expect(error.message).toBe(
        'El monto recibido no puede ser menor al total de la orden.',
      );
      expect(tx.payments.create).not.toHaveBeenCalled();
    });

    /**
     * Paso 3 del plan de pago multimétodo — la retención sufrida se
     * reconoce UNA vez por orden: antes, cada tramo emitía `wh.lines`
     * completo y la retención se contabilizaba N veces. Ahora se prorratea
     * (`splitWithholdingLines`) proporcional al monto del tramo (20.000 /
     * 80.000 ⇒ 1:4), con el residuo en el ÚLTIMO tramo.
     */
    describe('retención sufrida (cliente agente retenedor)', () => {
      // Base 84.034 (subtotal de la venta): retefuente 2,5 % = 2.100,85;
      // reteica 0,7 % = 588,24. `resolveSuffered` no se recalcula aquí — se
      // mockea con el resultado que produciría la cadena de retenciones.
      const WH_LINES = [
        {
          withholding_type: 'retefuente',
          concept_code: 'RF-COMPRAS',
          rate: 0.025,
          base: 84034,
          amount: 2100.85,
          role: 'suffered',
          account_role: 'withholding.suffered.retefuente_receivable',
        },
        {
          withholding_type: 'reteica',
          concept_code: 'RI-COMERCIO',
          rate: 0.007,
          base: 84034,
          amount: 588.24,
          role: 'suffered',
          account_role: 'withholding.suffered.reteica_receivable',
        },
      ];

      // QUI-576 (decisión del dueño 1-dic-2026): el POS de contado COBRA EL
      // NETO. Σ retención = 2.689,09 ⇒ neto a cobrar 97.310,91.
      const NET_TOTAL = 97310.91;
      const cents = (n: number) => Math.round(Number(n) * 100);
      const buildNetMultiDto = (overrides: any = {}) =>
        buildMultiDto({
          collect_net_of_withholding: true,
          payments: [
            {
              store_payment_method_id: CASH_METHOD_ID,
              amount: 20000,
              amount_received: 50000,
            },
            { store_payment_method_id: TRANSFER_METHOD_ID, amount: 77310.91 },
          ],
          ...overrides,
        });

      it('2 tramos: los tramos suman el NETO, cada evento lleva su porción y Σ = wh.lines, al centavo', async () => {
        const { tx } = arrangeMultiLegSale();
        (service as any).withholdingFlow.resolveSufferedByOperation.mockResolvedValueOnce(
          { lines: WH_LINES, uvt_value_used: 47065, counterparty_type: 'legal' },
        );

        const result = await service.processPosPayment(
          buildNetMultiDto(),
          posUser,
        );

        const received = receivedPayloads();
        expect(received).toHaveLength(2);
        expect(received.map((event) => Number(event.amount))).toEqual([
          20000, 77310.91,
        ]);

        // Tramo 1 (efectivo, 20.000 de 97.310,91): floor hacia abajo.
        expect(received[0].withholding_breakdown).toEqual([
          expect.objectContaining({
            concept_code: 'RF-COMPRAS',
            withholding_type: 'retefuente',
            amount: 431.78,
          }),
          expect.objectContaining({
            concept_code: 'RI-COMERCIO',
            withholding_type: 'reteica',
            amount: 120.89,
          }),
        ]);
        // Tramo 2 (último): remanente exacto.
        expect(received[1].withholding_breakdown).toEqual([
          expect.objectContaining({ concept_code: 'RF-COMPRAS', amount: 1669.07 }),
          expect.objectContaining({ concept_code: 'RI-COMERCIO', amount: 467.35 }),
        ]);

        // Σ por concepto entre los dos tramos = la línea original de wh.lines.
        const sumConcept = (concept: string) =>
          received.reduce(
            (sum, event) =>
              sum +
              cents(
                (event.withholding_breakdown ?? []).find(
                  (row: any) => row.concept_code === concept,
                )?.amount ?? 0,
              ),
            0,
          );
        expect(sumConcept('RF-COMPRAS')).toBe(cents(2100.85));
        expect(sumConcept('RI-COMERCIO')).toBe(cents(588.24));

        // El asiento de CADA tramo cuadra: DR caja (neto) + DR 1355
        // (retención del tramo) + DR descuento = CR venta + IVA + flete + propina.
        for (const event of received) {
          const withholding = (event.withholding_breakdown ?? []).reduce(
            (sum: number, row: any) => sum + cents(row.amount),
            0,
          );
          expect(
            cents(event.amount) + withholding + cents(event.discount_amount ?? 0),
          ).toBe(
            cents(event.subtotal_amount) +
              cents(event.tax_amount) +
              cents(event.shipping_amount ?? 0) +
              cents(event.tip_amount ?? 0),
          );
        }
        // Y entre los dos tramos se reconoce la venta COMPLETA, una vez.
        expect(
          received.reduce((sum, event) => sum + cents(event.subtotal_amount), 0),
        ).toBe(cents(84034));
        expect(
          received.reduce((sum, event) => sum + cents(event.tax_amount), 0),
        ).toBe(cents(15966));

        // Cada fila guarda la retención que saldó además de lo cobrado.
        const created = tx.payments.create.mock.calls.map((call: any) => call[0].data);
        expect(created.map((row: any) => row.amount)).toEqual([20000, 77310.91]);
        expect(
          created.map((row: any) => row.gateway_response.metadata.withholding_amount),
        ).toEqual([552.67, 2136.42]);
        // Columna tipada `withheld_amount` (fuente de "monto saldado").
        expect(created.map((row: any) => row.withheld_amount)).toEqual([
          552.67, 2136.42,
        ]);

        // Lo cobrado + la retención saldan la orden por completo.
        const lastBalance = tx.orders.update.mock.calls
          .map((call: any) => call[0].data)
          .filter((data: any) => data.total_paid != null)
          .pop();
        expect(lastBalance).toMatchObject({
          total_paid: 100000,
          remaining_balance: 0,
        });

        // Persistencia de `withholding_calculations`: UNA sola vez, con las
        // líneas completas de la orden (no las porciones por tramo).
        expect(
          (service as any).withholdingFlow.persistWithholdingLines,
        ).toHaveBeenCalledTimes(1);
        expect(
          (service as any).withholdingFlow.persistWithholdingLines,
        ).toHaveBeenCalledWith(expect.objectContaining({ lines: WH_LINES }));
        // PR #858 hallazgo 2 — la fila lleva la orden para que la factura la
        // enlace en vez de duplicarla.
        const persistCtx = (service as any).withholdingFlow.persistWithholdingLines
          .mock.calls[0][0];
        expect(persistCtx.invoice_id).toBeNull();
        expect(typeof persistCtx.order_id).toBe('number');

        // La respuesta expone la retención aplicada (para el recibo).
        expect(result.withholding).toEqual({
          total: 2689.09,
          lines: [
            expect.objectContaining({ concept_code: 'RF-COMPRAS', amount: 2100.85 }),
            expect.objectContaining({ concept_code: 'RI-COMERCIO', amount: 588.24 }),
          ],
        });
      });

      it('2 tramos que suman el BRUTO se rechazan: deben sumar el neto', async () => {
        const { tx } = arrangeMultiLegSale();
        (service as any).withholdingFlow.resolveSufferedByOperation.mockResolvedValueOnce(
          { lines: WH_LINES, uvt_value_used: 47065, counterparty_type: 'legal' },
        );

        const error = await service
          .processPosPayment(
            buildMultiDto({ collect_net_of_withholding: true }),
            posUser,
          )
          .catch((caught) => caught);

        expect(error).toMatchObject({
          errorCode: 'PAY_MULTI_TENDER_SUM_MISMATCH',
        });
        expect(tx.payments.create).not.toHaveBeenCalled();
      });

      it('escalar: cobra el NETO, el vuelto sale del neto y el asiento cuadra', async () => {
        const { tx } = arrangeMultiLegSale();
        (service as any).withholdingFlow.resolveSufferedByOperation.mockResolvedValueOnce(
          { lines: WH_LINES, uvt_value_used: 47065, counterparty_type: 'legal' },
        );

        const result = await service.processPosPayment(
          buildMultiDto({
            collect_net_of_withholding: true,
            payments: undefined,
            store_payment_method_id: CASH_METHOD_ID,
            amount_received: 120000,
          }),
          posUser,
        );

        expect(tx.payments.create).toHaveBeenCalledTimes(1);
        const row = tx.payments.create.mock.calls[0][0].data;
        expect(row.amount).toBe(NET_TOTAL);
        expect(row.gateway_response.change).toBe(22689.09);
        expect(row.gateway_response.metadata.withholding_amount).toBe(2689.09);
        expect(row.withheld_amount).toBe(2689.09);

        const received = receivedPayloads();
        expect(received).toHaveLength(1);
        expect(received[0].withholding_breakdown).toEqual(WH_LINES);
        expect(received[0]).toMatchObject({
          amount: NET_TOTAL,
          subtotal_amount: 84034,
          tax_amount: 15966,
        });
        // DR caja 97.310,91 + DR 1355 2.689,09 = CR 84.034 + CR 15.966.
        expect(cents(received[0].amount) + cents(2689.09)).toBe(
          cents(84034) + cents(15966),
        );

        expect(tx.orders.update).toHaveBeenCalledWith(
          expect.objectContaining({
            data: expect.objectContaining({
              total_paid: 100000,
              remaining_balance: 0,
            }),
          }),
        );
        expect(result.payment).toMatchObject({
          amount: NET_TOTAL,
          change: 22689.09,
        });
        expect(result.withholding).toMatchObject({ total: 2689.09 });
      });

      it('escalar: efectivo menor al neto se rechaza con el neto en el mensaje', async () => {
        const { tx } = arrangeMultiLegSale();
        (service as any).withholdingFlow.resolveSufferedByOperation.mockResolvedValueOnce(
          { lines: WH_LINES, uvt_value_used: 47065, counterparty_type: 'legal' },
        );

        const error = await service
          .processPosPayment(
            buildMultiDto({
              collect_net_of_withholding: true,
              payments: undefined,
              store_payment_method_id: CASH_METHOD_ID,
              amount_received: 97000,
            }),
            posUser,
          )
          .catch((caught) => caught);

        expect(error).toBeInstanceOf(BadRequestException);
        expect(error.message).toContain('97310.91');
        expect(tx.payments.create).not.toHaveBeenCalled();
      });

      it('escalar: el efectivo exacto del neto alcanza (sin vuelto)', async () => {
        const { tx } = arrangeMultiLegSale();
        (service as any).withholdingFlow.resolveSufferedByOperation.mockResolvedValueOnce(
          { lines: WH_LINES, uvt_value_used: 47065, counterparty_type: 'legal' },
        );

        await service.processPosPayment(
          buildMultiDto({
            collect_net_of_withholding: true,
            payments: undefined,
            store_payment_method_id: CASH_METHOD_ID,
            amount_received: NET_TOTAL,
          }),
          posUser,
        );

        const row = tx.payments.create.mock.calls[0][0].data;
        expect(row.amount).toBe(NET_TOTAL);
        expect(row.gateway_response.change).toBe(0);
      });

      it('escalar sin retención: withheld_amount = 0 y cobra el bruto (no-regresión)', async () => {
        const { tx } = arrangeMultiLegSale();

        const result = await service.processPosPayment(
          buildMultiDto({
            collect_net_of_withholding: true,
            payments: undefined,
            store_payment_method_id: CASH_METHOD_ID,
            amount_received: 100000,
          }),
          posUser,
        );

        const row = tx.payments.create.mock.calls[0][0].data;
        expect(row.amount).toBe(100000);
        expect(row.withheld_amount).toBe(0);
        expect(row.gateway_response.metadata.withholding_amount).toBeUndefined();
        expect(result.withholding).toBeUndefined();
      });

      it('retención >= bruto (dato imposible): cobra el bruto, no descuenta y persiste []', async () => {
        const { tx } = arrangeMultiLegSale();
        const IMPOSSIBLE_LINES = [
          { ...WH_LINES[0], amount: 60000 },
          { ...WH_LINES[1], amount: 40000 },
        ];
        (service as any).withholdingFlow.resolveSufferedByOperation.mockResolvedValueOnce(
          { lines: IMPOSSIBLE_LINES, uvt_value_used: 47065, counterparty_type: 'legal' },
        );

        const result = await service.processPosPayment(
          buildMultiDto({
            collect_net_of_withholding: true,
            payments: undefined,
            store_payment_method_id: CASH_METHOD_ID,
            amount_received: 100000,
          }),
          posUser,
        );

        const row = tx.payments.create.mock.calls[0][0].data;
        expect(row.amount).toBe(100000);
        expect(row.withheld_amount).toBe(0);
        expect(row.gateway_response.metadata.withholding_amount).toBeUndefined();
        const persistCtx = (service as any).withholdingFlow.persistWithholdingLines
          .mock.calls[0]?.[0];
        expect(persistCtx?.lines ?? []).toEqual([]);
        expect(receivedPayloads()[0].withholding_breakdown ?? []).toEqual([]);
        expect(result.withholding).toBeUndefined();
      });

      it('Wallet + efectivo con retención: el tramo Wallet conserva withheld_amount tras liquidarse', async () => {
        const { tx, createdPayments } = arrangeMultiLegSale();
        (prisma as any).payments = { findFirst: jest.fn().mockResolvedValue(null) };
        (service as any).walletBalanceService = {
          debitInTransaction: jest.fn().mockResolvedValue({
            transaction: { id: 306 }, balance_after: 0,
          }),
        };
        (service as any).withholdingFlow.resolveSufferedByOperation.mockResolvedValueOnce(
          { lines: WH_LINES, uvt_value_used: 47065, counterparty_type: 'legal' },
        );

        const result = await service.processPosPayment(
          buildNetMultiDto({
            idempotency_key: 'wallet-wh-1',
            payments: [
              { store_payment_method_id: CASH_METHOD_ID, amount: 20000, amount_received: 20000 },
              { store_payment_method_id: WALLET_METHOD_ID, amount: 77310.91 },
            ],
          }),
          posUser,
        );

        expect(createdPayments.map((row) => row.withheld_amount)).toEqual([
          552.67, 2136.42,
        ]);
        const walletRow = createdPayments[1];
        expect(walletRow.state).toBe('succeeded');
        expect(walletRow.gateway_response.metadata.withholding_amount).toBe(2136.42);
        expect(tx.payments.update).toHaveBeenCalled();
        expect(result.withholding).toMatchObject({ total: 2689.09 });
      });

      // ---- QUI-576 P1-4: sin la bandera se conserva el comportamiento histórico ----
      it('escalar SIN collect_net_of_withholding: cobra el BRUTO, withheld_amount 0 y el evento lleva wh.lines (histórico)', async () => {
        const { tx } = arrangeMultiLegSale();
        (service as any).withholdingFlow.resolveSufferedByOperation.mockResolvedValueOnce(
          { lines: WH_LINES, uvt_value_used: 47065, counterparty_type: 'legal' },
        );
        const result = await service.processPosPayment(
          buildMultiDto({
            payments: undefined,
            store_payment_method_id: CASH_METHOD_ID,
            amount_received: 120000,
          }),
          posUser,
        );

        const row = tx.payments.create.mock.calls[0][0].data;
        expect(row.amount).toBe(100000);
        expect(row.withheld_amount).toBe(0);
        expect(row.gateway_response.change).toBe(20000);
        expect(row.gateway_response.metadata.withholding_amount).toBeUndefined();

        const received = receivedPayloads();
        expect(received).toHaveLength(1);
        expect(received[0].amount).toBe(100000);
        expect(received[0].withholding_breakdown).toEqual(WH_LINES);
        expect(
          (service as any).withholdingFlow.persistWithholdingLines,
        ).toHaveBeenCalledWith(expect.objectContaining({ lines: WH_LINES }));
        expect(result.payment).toMatchObject({ amount: 100000, change: 20000 });
      });

      it('escalar CON collect_net_of_withholding: cobra el NETO y withheld_amount = retención', async () => {
        const { tx } = arrangeMultiLegSale();
        (service as any).withholdingFlow.resolveSufferedByOperation.mockResolvedValueOnce(
          { lines: WH_LINES, uvt_value_used: 47065, counterparty_type: 'legal' },
        );
        await service.processPosPayment(
          buildMultiDto({
            collect_net_of_withholding: true,
            payments: undefined,
            store_payment_method_id: CASH_METHOD_ID,
            amount_received: 120000,
          }),
          posUser,
        );

        const row = tx.payments.create.mock.calls[0][0].data;
        expect(row.amount).toBe(NET_TOTAL);
        expect(row.withheld_amount).toBe(2689.09);
        expect(row.gateway_response.metadata.withholding_amount).toBe(2689.09);
        expect(receivedPayloads()[0].withholding_breakdown).toEqual(WH_LINES);
        expect(
          (service as any).withholdingFlow.persistWithholdingLines,
        ).toHaveBeenCalledWith(expect.objectContaining({ lines: WH_LINES }));
      });

      it('multimétodo SIN la bandera: 2 tramos que suman el BRUTO se aceptan y cada evento lleva su porción prorrateada', async () => {
        const { tx } = arrangeMultiLegSale();
        (service as any).withholdingFlow.resolveSufferedByOperation.mockResolvedValueOnce(
          { lines: WH_LINES, uvt_value_used: 47065, counterparty_type: 'legal' },
        );
        await service.processPosPayment(buildMultiDto(), posUser);

        expect(tx.payments.create).toHaveBeenCalledTimes(2);
        const created = tx.payments.create.mock.calls.map((call: any) => call[0].data);
        expect(created.map((row: any) => row.amount)).toEqual([20000, 80000]);
        expect(created.map((row: any) => row.withheld_amount)).toEqual([0, 0]);

        const received = receivedPayloads();
        expect(received).toHaveLength(2);
        // 20.000 de 100.000 = 1:5, floor hacia abajo; el último absorbe el residuo.
        expect(received[0].withholding_breakdown).toEqual([
          expect.objectContaining({ concept_code: 'RF-COMPRAS', amount: 420.17 }),
          expect.objectContaining({ concept_code: 'RI-COMERCIO', amount: 117.64 }),
        ]);
        expect(received[1].withholding_breakdown).toEqual([
          expect.objectContaining({ concept_code: 'RF-COMPRAS', amount: 1680.68 }),
          expect.objectContaining({ concept_code: 'RI-COMERCIO', amount: 470.6 }),
        ]);
        const sumConcept = (concept: string) =>
          received.reduce(
            (sum, event) =>
              sum +
              cents(
                (event.withholding_breakdown ?? []).find(
                  (line: any) => line.concept_code === concept,
                )?.amount ?? 0,
              ),
            0,
          );
        expect(sumConcept('RF-COMPRAS')).toBe(cents(2100.85));
        expect(sumConcept('RI-COMERCIO')).toBe(cents(588.24));
      });

      it('multimétodo CON la bandera: tramos que suman el BRUTO se rechazan y los que suman el NETO pasan', async () => {
        const first = arrangeMultiLegSale();
        (service as any).withholdingFlow.resolveSufferedByOperation.mockResolvedValueOnce(
          { lines: WH_LINES, uvt_value_used: 47065, counterparty_type: 'legal' },
        );
        const error = await service
          .processPosPayment(
            buildMultiDto({ collect_net_of_withholding: true }),
            posUser,
          )
          .catch((caught) => caught);
        expect(error).toMatchObject({ errorCode: 'PAY_MULTI_TENDER_SUM_MISMATCH' });
        expect(first.tx.payments.create).not.toHaveBeenCalled();

        jest.restoreAllMocks();
        const { tx } = arrangeMultiLegSale();
        (service as any).withholdingFlow.resolveSufferedByOperation.mockResolvedValueOnce(
          { lines: WH_LINES, uvt_value_used: 47065, counterparty_type: 'legal' },
        );
        await service.processPosPayment(buildNetMultiDto(), posUser);
        expect(tx.payments.create).toHaveBeenCalledTimes(2);
        expect(
          tx.payments.create.mock.calls.map((call: any) => call[0].data.amount),
        ).toEqual([20000, 77310.91]);
      });

      // ---- QUI-576 P3-1: no-regresión con la bandera y cliente retenedor ----
      it('P3-1 borrador con la bandera: no resuelve retención ni crea cobro', async () => {
        const { tx } = arrangeMultiLegSale();
        const resolve = (service as any).withholdingFlow.resolveSufferedByOperation;
        resolve.mockClear();

        await service
          .processPosPayment(
            buildMultiDto({
              collect_net_of_withholding: true,
              is_draft: true,
              requires_payment: false,
              payments: undefined,
            }),
            posUser,
          )
          .catch(() => undefined);

        expect(resolve).not.toHaveBeenCalled();
        expect(tx.payments.create).not.toHaveBeenCalled();
        expect(receivedPayloads()).toHaveLength(0);
      });

      it('P3-1 Wallet escalar con la bandera: la pasarela recibe el monto BRUTO', async () => {
        // El cobro digital corre después del commit y nunca recibe la
        // retención; aun si la recibiera, la pasarela cobra el total: el
        // descuento sólo aplica a los métodos directos.
        const { tx } = arrangeMultiLegSale();
        const gatewaySpy = jest
          .spyOn(paymentGateway, 'processPayment')
          .mockResolvedValue({ nextAction: null } as any);
        tx.payments.findFirst = jest.fn().mockResolvedValue({
          id: 9,
          state: 'pending',
          amount: new Prisma.Decimal(100000),
          store_payment_method: methodsById[WALLET_METHOD_ID],
        });

        const payment = await (service as any).processPosPaymentTransaction(
          tx,
          { id: 4242, store_id: 1, grand_total: new Prisma.Decimal(100000) },
          buildMultiDto({
            collect_net_of_withholding: true,
            payments: undefined,
            store_payment_method_id: WALLET_METHOD_ID,
            wallet_id: 91,
          }),
          false,
          false,
          WH_LINES,
        );

        expect(gatewaySpy).toHaveBeenCalledWith(
          expect.objectContaining({ amount: 100000 }),
        );
        expect(payment.withheld_amount).toBeUndefined();
        expect(tx.payments.create).not.toHaveBeenCalled();
      });

      // ---- QUI-576 r5 (P2-1): lo persistido = lo practicado en el cobro ----
      it('r5 Wallet escalar con la bandera (venta completa): no persiste retención ni emite 1355 en la venta', async () => {
        // Cobra el BRUTO por la pasarela: la retención no se practicó, así
        // que no puede quedar en `withholding_calculations` (certificados).
        const { tx } = arrangeMultiLegSale();
        (service as any).withholdingFlow.resolveSufferedByOperation.mockResolvedValueOnce(
          { lines: WH_LINES, uvt_value_used: 47065, counterparty_type: 'legal' },
        );
        jest
          .spyOn(paymentGateway, 'processPayment')
          .mockResolvedValue({ nextAction: null } as any);
        (prisma as any).store_payment_methods = {
          findFirst: jest.fn().mockResolvedValue(methodsById[WALLET_METHOD_ID]),
        };
        (prisma as any).payments = {
          findFirst: jest.fn().mockResolvedValue(null),
        };

        await service
          .processPosPayment(
            buildMultiDto({
              collect_net_of_withholding: true,
              payments: undefined,
              store_payment_method_id: WALLET_METHOD_ID,
              wallet_id: 91,
            }),
            posUser,
          )
          .catch(() => undefined);

        // Dentro de la venta no se crea cobro ni asiento para la pasarela.
        expect(tx.payments.create).not.toHaveBeenCalled();
        expect(receivedPayloads()).toHaveLength(0);
        const persistCalls = (service as any).withholdingFlow
          .persistWithholdingLines.mock.calls;
        for (const [ctx] of persistCalls) {
          expect(ctx.lines ?? []).toEqual([]);
        }
      });

      it('r5 contra entrega escalar con la bandera: pago pending por el BRUTO, sin payment.received y persiste []', async () => {
        const COD_METHOD_ID = 12;
        methodsById[COD_METHOD_ID] = {
          id: COD_METHOD_ID,
          display_name: 'Contra entrega',
          custom_config: {},
          system_payment_method: {
            type: 'cash_on_delivery',
            processing_mode: payment_processing_mode_enum.ON_DELIVERY,
            display_name: 'Contra entrega',
            is_active: true,
          },
        };
        try {
          const { tx } = arrangeMultiLegSale();
          (service as any).withholdingFlow.resolveSufferedByOperation.mockResolvedValueOnce(
            { lines: WH_LINES, uvt_value_used: 47065, counterparty_type: 'legal' },
          );

          await service.processPosPayment(
            buildMultiDto({
              collect_net_of_withholding: true,
              payments: undefined,
              store_payment_method_id: COD_METHOD_ID,
            }),
            posUser,
          );

          const row = tx.payments.create.mock.calls[0][0].data;
          expect(row.state).toBe('pending');
          expect(row.amount).toBe(100000);
          expect(row.withheld_amount).toBeUndefined();
          // Sin asiento en el POS: lo emite el cierre de la ruta.
          expect(receivedPayloads()).toHaveLength(0);
          // La retención no se practicó en este cobro: se persiste vacía (la
          // declara y persiste la parada de la ruta si el cliente la aplica).
          expect(
            (service as any).withholdingFlow.persistWithholdingLines,
          ).toHaveBeenCalledWith(expect.objectContaining({ lines: [] }));
        } finally {
          delete methodsById[COD_METHOD_ID];
        }
      });

      it('r5 venta a crédito con la bandera: credit_sale.created y la persistencia llevan wh.lines (sin cambios)', async () => {
        const { tx } = arrangeMultiLegSale();
        (service as any).withholdingFlow.resolveSufferedByOperation.mockResolvedValueOnce(
          { lines: WH_LINES, uvt_value_used: 47065, counterparty_type: 'legal' },
        );
        jest
          .spyOn(service as any, 'createOrderInstallments')
          .mockResolvedValue(undefined);

        await service.processPosPayment(
          buildMultiDto({
            collect_net_of_withholding: true,
            requires_payment: false,
            payments: undefined,
            store_payment_method_id: undefined,
            credit_type: 'free',
          }),
          posUser,
        );

        expect(tx.payments.create).not.toHaveBeenCalled();
        expect(receivedPayloads()).toHaveLength(0);
        const creditEvents = emitMock.mock.calls
          .filter((call) => call[0] === 'credit_sale.created')
          .map((call) => call[1]);
        expect(creditEvents).toHaveLength(1);
        expect(creditEvents[0].withholding_breakdown).toEqual(WH_LINES);
        expect(creditEvents[0].total_amount).toBe(100000);
        expect(
          (service as any).withholdingFlow.persistWithholdingLines,
        ).toHaveBeenCalledWith(expect.objectContaining({ lines: WH_LINES }));
      });
    });
  });
});

/**
 * B.1/F-186 + F-088 — contrato de `resolveDeclaredGrossUnitPrice`, la puerta
 * de entrada del bruto declarado en el cobro POS. Decidido por escrito:
 * ausente (`undefined`/`null`) y cadena vacía son AUSENCIA (`null`); el 0
 * numérico explícito se honra como bruto 0 (con permiso de override aguas
 * abajo). La cadena vacía ya no se convierte en 0 (F-088: cobraba 0).
 */
describe('PaymentsService — resolveDeclaredGrossUnitPrice (B.1/F-186)', () => {
  let service: PaymentsService;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        PaymentsService,
        { provide: PaymentGatewayService, useValue: {} },
        { provide: PaymentValidatorService, useValue: {} },
        { provide: WebhookHandlerService, useValue: {} },
        { provide: StorePrismaService, useValue: {} },
        { provide: StockLevelManager, useValue: {} },
        { provide: TaxesService, useValue: {} },
        { provide: EventEmitter2, useValue: { emit: jest.fn() } },
        { provide: SettingsService, useValue: {} },
        { provide: PromotionEngineService, useValue: {} },
        { provide: CouponsService, useValue: {} },
        { provide: SessionsService, useValue: {} },
        { provide: MovementsService, useValue: {} },
        { provide: PaymentEncryptionService, useValue: {} },
        { provide: InvoiceDataRequestsService, useValue: {} },
        { provide: WompiClientFactory, useValue: {} },
        { provide: WompiProcessor, useValue: {} },
        { provide: FiscalInvoiceThresholdService, useValue: {} },
        { provide: OrderStockCommitService, useValue: {} },
        { provide: SellableStockAllocator, useValue: {} },
        { provide: StockValidatorService, useValue: {} },
        { provide: PriceResolverService, useValue: {} },
        { provide: WithholdingFlowService, useValue: {} },
        { provide: KitchenFireService, useValue: {} },
        { provide: TableSessionsService, useValue: {} },
        { provide: SerialNumberEnforcementService, useValue: {} },
        { provide: InventorySerialNumbersService, useValue: {} },
        { provide: RequestContextService, useValue: {} },
        { provide: AuditService, useValue: {} },
        // Plan order-truth-and-invoice-tz (Step 6) — requerido en el
        // constructor de PaymentsService.
        { provide: OrderHistoryService, useValue: { record: jest.fn() } },
      ],
    }).compile();
    service = module.get<PaymentsService>(PaymentsService);
  });

  const read = (item: any): number | null =>
    (service as any).resolveDeclaredGrossUnitPrice(item);

  it('bruto definido pasa por roundMoney', () => {
    expect(read({ final_unit_price: 11900 })).toBe(11900);
    expect(read({ final_unit_price: 11900.005 })).toBe(11900.01);
  });

  it('ausente, nulo o indefinido es null', () => {
    expect(read({})).toBeNull();
    expect(read({ final_unit_price: null })).toBeNull();
    expect(read({ final_unit_price: undefined })).toBeNull();
  });

  it('cadena vacía o en blanco es ausencia, no precio 0 (F-088)', () => {
    expect(read({ final_unit_price: '' })).toBeNull();
    expect(read({ final_unit_price: '   ' })).toBeNull();
  });

  it('cero numérico explícito se honra como bruto 0 (decidido por escrito)', () => {
    expect(read({ final_unit_price: 0 })).toBe(0);
  });
});

describe('PaymentsService — notas por adición (QUI-994)', () => {
  const snap = (option_id: number, option_name: string) => ({
    option_id,
    group_name: 'G',
    option_name,
    scope: 'per_line',
    price_delta: new Prisma.Decimal(0),
    component_type: 'ingredient',
    component_product_id: 1,
    component_variant_id: null,
    quantity: new Prisma.Decimal(1),
    uom: null,
  });
  function build() {
    const optionPricingService = {
      resolve: jest.fn().mockResolvedValue({
        unit_price_delta: new Prisma.Decimal(0),
        snapshots: [snap(11, 'Ganache'), snap(12, 'Fresas')],
      }),
    };
    const service = Object.create(PaymentsService.prototype) as any;
    service.optionPricingService = optionPricingService;
    return service;
  }

  it('la nota de una adición elegida llega a su snapshot', async () => {
    const out = await build().resolvePosLineOptions(
      {},
      { product_id: 5, option_ids: [11, 12], option_notes: [{ option_id: 12, note: '  solo encima, en corona ' }], quantity: 1 },
      1,
    );
    expect(out.snapshots.find((s: any) => s.option_id === 12).note).toBe('solo encima, en corona');
    expect(out.snapshots.find((s: any) => s.option_id === 11).note).toBeNull();
  });

  it('una nota de una adición que no se eligió se ignora', async () => {
    const out = await build().resolvePosLineOptions(
      {},
      { product_id: 5, option_ids: [11, 12], option_notes: [{ option_id: 99, note: 'x' }], quantity: 1 },
      1,
    );
    expect(out.snapshots.every((s: any) => s.note === null)).toBe(true);
  });

  it('un cobro viejo con solo option_ids guarda los snapshots exactamente como hoy', async () => {
    const out = await build().resolvePosLineOptions({}, { product_id: 5, option_ids: [11, 12], quantity: 1 }, 1);
    expect(out.snapshots).toEqual([snap(11, 'Ganache'), snap(12, 'Fresas')]);
    expect(out.snapshots.every((s: any) => !('note' in s))).toBe(true);
  });

  it('el DTO acepta option_notes y limita la nota a 500 caracteres', async () => {
    const { plainToInstance } = await import('class-transformer');
    const { validate } = await import('class-validator');
    const { PosOrderItemDto } = await import('./dto/create-pos-payment.dto');
    const base = { product_id: 5, product_name: 'Torta', quantity: 1, unit_price: 10, total_price: 10 };
    const ok = plainToInstance(PosOrderItemDto, { ...base, option_ids: [12], option_notes: [{ option_id: 12, note: 'a' }] });
    expect(await validate(ok)).toHaveLength(0);
    const long = plainToInstance(PosOrderItemDto, { ...base, option_ids: [12], option_notes: [{ option_id: 12, note: 'a'.repeat(501) }] });
    expect((await validate(long)).length).toBeGreaterThan(0);
    const legacy = plainToInstance(PosOrderItemDto, { ...base, option_ids: [12] });
    expect(await validate(legacy)).toHaveLength(0);
  });
});

/**
 * QUI-1089 (P2-3, P2-1) — camino feliz de la venta POS nueva que trae
 * `items[].booking`: la reserva nace en la misma transacción que la orden,
 * pasa la puerta de estación y queda ligada; si la reserva falla, la orden no
 * se crea. Cliente de transacción en memoria: cualquier modelo no
 * configurado responde vacío.
 */
describe('PaymentsService.createOrUpdateOrderFromPos — servicio agendado en venta nueva (QUI-1089)', () => {
  const STORE_ID = 1;
  const user = { id: 1, roles: ['super_admin'] };
  const stationBooking = { station_id: 7, provider_id: 4, date: '2030-01-10', start_time: '10:00', end_time: '11:00' };
  const plainBooking = { provider_id: 5, date: '2030-01-10', start_time: '12:00', end_time: '13:00' };
  const serviceItem = (productId: number, booking: Record<string, unknown>) => ({
    item_type: 'product', product_id: productId, product_name: 'Servicio', quantity: 1,
    unit_price: 50000, total_price: 50000, booking,
  });
  const dto = (overrides: Record<string, unknown> = {}) => ({
    store_id: STORE_ID, currency: 'COP', customer_id: 9, requires_payment: true,
    items: [serviceItem(10, stationBooking)], ...overrides,
  });

  const inMemoryTx = (settings: unknown = null) => {
    const createdOrders: any[] = [];
    const linkedBookings: any[] = [];
    const fallback = (method: string) =>
      jest.fn().mockResolvedValue(
        method === 'findMany' ? [] : method === 'count' ? 0 : method.startsWith('update') || method.startsWith('delete') ? { count: 0 } : null,
      );
    const models: Record<string, any> = {
      orders: {
        findFirst: jest.fn().mockResolvedValue(null),
        create: jest.fn(async ({ data }: any) => {
          const order = {
            id: 900, store_id: STORE_ID, customer_id: data.customer_id ?? 9, state: data.state ?? 'created',
            grand_total: 50000, stores: { id: STORE_ID },
            order_items: (data.order_items?.create ?? []).map((line: any, index: number) => ({
              id: 61 + index, product_id: line.product_id ?? null, product_variant_id: line.product_variant_id ?? null, quantity: line.quantity ?? 1,
            })),
          };
          createdOrders.push(order);
          return order;
        }),
        update: jest.fn(async () => createdOrders[0]),
        count: jest.fn().mockResolvedValue(0),
      },
      order_items: {
        createManyAndReturn: jest.fn(async ({ data }: any) =>
          data.map((line: any, index: number) => ({ ...line, id: 61 + index })),
        ),
      },
      products: {
        findMany: jest.fn(async ({ where }: any) =>
          where?.requires_station ? [{ id: 10 }].filter((p) => (where.id?.in ?? []).includes(p.id)) : [],
        ),
      },
      bookings: {
        findMany: jest.fn(async ({ where }: any) =>
          (where.id?.in ?? []).includes(501) ? [{ id: 501, product_id: 10, product_variant_id: null }] : [],
        ),
        updateMany: jest.fn(async (args: any) => {
          linkedBookings.push(args);
          return { count: 1 };
        }),
      },
      service_allocations: {
        findMany: jest.fn().mockResolvedValue([{ booking_id: 501 }]),
      },
      store_settings: { findUnique: jest.fn().mockResolvedValue(settings ? { settings } : null) },
      stores: { findUnique: jest.fn().mockResolvedValue({ industries: ['retail'] }) },
    };
    const client: any = new Proxy(models, {
      get(target, model: string | symbol) {
        if (typeof model !== 'string' || model === 'then' || model === 'asymmetricMatch') return undefined;
        if (model === '$queryRaw' || model === '$executeRaw') return jest.fn().mockResolvedValue([]);
        if (typeof target[model] === 'function') return target[model];
        if (!(model in target)) target[model] = {};
        return new Proxy(target[model], {
          get(delegate, method: string | symbol) {
            if (typeof method !== 'string' || method === 'then' || method === 'asymmetricMatch') return undefined;
            if (!(method in delegate)) delegate[method] = fallback(method);
            return delegate[method];
          },
        });
      },
    });
    return { client, createdOrders, linkedBookings };
  };

  let service: any;
  let lineBookings: { assertBlock: jest.Mock; assertCustomer: jest.Mock; createForOrder: jest.Mock };

  beforeEach(() => {
    service = Object.create(PaymentsService.prototype);
    service.logger = { warn: jest.fn(), log: jest.fn(), error: jest.fn(), debug: jest.fn() };
    const real = new OrderLineBookingsService({} as any, {} as any, {} as any);
    lineBookings = {
      assertBlock: jest.fn((b, p) => real.assertBlock(b, p)),
      assertCustomer: jest.fn((c, h) => real.assertCustomer(c, h)),
      createForOrder: jest.fn().mockResolvedValue([501]),
    };
    service.orderLineBookings = lineBookings;
    jest.spyOn(service, 'orderHasSerializedItems').mockResolvedValue(false);
    jest.spyOn(service, 'generateOrderNumber').mockResolvedValue('POS-900');
    jest.spyOn(service, 'buildPosOrderItem').mockImplementation(async (_tx: any, item: any) => ({
      // Forma real para varias líneas (`connect`); la de una línea lee `product_id`.
      ...(item.product_id ? { products: { connect: { id: item.product_id } } } : {}),
      product_id: item.product_id, product_variant_id: null, product_name: 'Servicio',
      quantity: 1, unit_price: 50000, total_price: 50000, tax_amount_item: 0,
    }));
    service.taxes_service = { loadProductTaxAssignments: jest.fn().mockResolvedValue(new Map()) };
    jest.spyOn(service, 'calculatePosPromotionQuote').mockResolvedValue({
      total_discount: 0, order_promotions_snapshot: [], applied_promotions: [],
    });
    jest.spyOn(service, 'calculatePosCouponDiscount').mockResolvedValue({
      coupon_id: null, coupon_code: null, discount_amount: 0,
    });
  });

  afterEach(() => jest.restoreAllMocks());

  it.each([
    ['venta a crédito: el abono inicial en centavos', { requires_payment: false, installment_terms: { initial_payment: 200000 } }, 20_000_000],
    ['orden guardada sin cobrar: nada', { is_draft: true }, 0],
  ])('QUI-1166 %s es lo que la venta paga contra el anticipo de la estación', async (_label, overrides, paidNow) => {
    const { client } = inMemoryTx();
    await service.createOrUpdateOrderFromPos(client, dto(overrides), user).catch(() => undefined);
    expect(lineBookings.createForOrder).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ paidNow }));
  });

  it('QUI-1193: el anticipo de la estación del bloque de reserva viaja a createForOrder con el recolector de eventos', async () => {
    const deposit = { amount: 300000, method: 'cash', request_id: 'pos-dep-0001' };
    const events: unknown[] = [];
    const { client } = inMemoryTx();
    lineBookings.createForOrder.mockImplementation(async (_tx: unknown, input: { depositEvents?: unknown[] }) => {
      input.depositEvents?.push({ deposit_id: 1 });
      return [501];
    });

    await service.createOrUpdateOrderFromPos(
      client,
      dto({ items: [serviceItem(10, { ...stationBooking, deposit })] }),
      user,
      events,
    );

    expect(lineBookings.createForOrder).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        depositEvents: events,
        lines: [expect.objectContaining({ booking: { ...stationBooking, deposit } })],
      }),
    );
    expect(events).toEqual([{ deposit_id: 1 }]);
  });

  it('crea la reserva con estación en la misma transacción, pasa la puerta de estación y la liga a la orden', async () => {
    const { client, createdOrders, linkedBookings } = inMemoryTx();

    const result = await service.createOrUpdateOrderFromPos(client, dto(), user);

    expect(createdOrders).toHaveLength(1);
    expect(lineBookings.createForOrder.mock.calls[0][0]).toBe(client);
    expect(lineBookings.createForOrder).toHaveBeenCalledWith(expect.anything(), {
      storeId: STORE_ID,
      orderId: 900,
      customerId: 9,
      // QUI-1166: a cash sale settles the whole order now (station deposit rule of the cart).
      paidNow: 'full',
      lines: [{ orderItemId: 61, productId: 10, productVariantId: null, booking: stationBooking }],
    });
    expect(lineBookings.createForOrder.mock.invocationCallOrder[0]).toBeGreaterThan(
      client.orders.create.mock.invocationCallOrder[0],
    );
    // Station gate: the booking just created covers the station line.
    expect(client.bookings.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ id: { in: [501] } }),
    }));
    expect(client.service_allocations.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ booking_id: { in: [501] } }),
    }));
    // The booking is born linked (createForOrder writes `order_id: 900`): no
    // later link of client-supplied ids is needed.
    expect(linkedBookings).toHaveLength(0);
    expect(result.lineBookingIds).toEqual([501]);
  });

  it('si la reserva falla (estación tomada), la venta falla y no se crea ninguna reserva', async () => {
    const { client } = inMemoryTx();
    lineBookings.createForOrder.mockRejectedValue(new VendixHttpException(ErrorCodes.STATION_008));

    await expect(service.createOrUpdateOrderFromPos(client, dto(), user)).rejects.toMatchObject({
      errorCode: 'STATION_008',
    });
    // The error escapes the transaction callback, so Prisma rolls back the
    // order created above: nothing reaches the booking link.
    expect(client.bookings.updateMany).not.toHaveBeenCalled();
  });

  it('processPosPayment: si createForOrder falla, la transacción revierte y no queda orden', async () => {
    const committed: any[] = [];
    const { client, createdOrders } = inMemoryTx();
    lineBookings.createForOrder.mockRejectedValue(new VendixHttpException(ErrorCodes.POS_BOOKING_SLOT_TAKEN));
    client.$transaction = jest.fn(async (fn: any) => {
      const result = await fn(client);
      committed.push(...createdOrders);
      return result;
    });
    service.prisma = client;
    service.sessionsService = { assertSessionForSales: jest.fn().mockResolvedValue(undefined) };
    service.settingsService = { getSettings: jest.fn().mockResolvedValue({}) };
    client.store_users.findFirst.mockResolvedValue({ user_id: 9 });
    jest.spyOn(RequestContextService, 'getContext').mockReturnValue({ store_id: STORE_ID, organization_id: 1 } as any);

    await expect(
      service.processPosPayment(dto({ is_draft: true, requires_payment: false }), user),
    ).rejects.toMatchObject({ errorCode: 'POS_BOOKING_SLOT_TAKEN' });
    expect(committed).toHaveLength(0);
  });

  describe('P2-1: reservations.allow_bookings_without_payment', () => {
    const draft = (items: unknown[]) => dto({ is_draft: true, requires_payment: false, items });

    it('apagada: el borrador no crea la reserva del servicio SIN estación (como en develop)', async () => {
      const { client } = inMemoryTx({ reservations: { allow_bookings_without_payment: false } });
      await service.createOrUpdateOrderFromPos(client, draft([serviceItem(20, plainBooking)]), user);
      expect(lineBookings.createForOrder).not.toHaveBeenCalled();
    });

    it('apagada: el borrador SÍ crea la del servicio con estación (nacía al agendar, QUI-649)', async () => {
      const { client } = inMemoryTx({ reservations: { allow_bookings_without_payment: false } });
      await service.createOrUpdateOrderFromPos(
        client,
        draft([serviceItem(20, plainBooking), serviceItem(10, stationBooking)]),
        user,
      );
      expect(lineBookings.createForOrder).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
        // La última línea se guarda primero, como en el `create` anidado.
        lines: [{ orderItemId: 61, productId: 10, productVariantId: null, booking: stationBooking }],
      }));
    });

    it('encendida (o sin configurar): el borrador crea la reserva sin estación', async () => {
      const { client } = inMemoryTx();
      await service.createOrUpdateOrderFromPos(client, draft([serviceItem(20, plainBooking)]), user);
      expect(lineBookings.createForOrder).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
        lines: [{ orderItemId: 61, productId: 20, productVariantId: null, booking: plainBooking }],
      }));
    });

    it('apagada: una venta cobrada (no borrador) crea la reserva sin estación', async () => {
      const { client } = inMemoryTx({ reservations: { allow_bookings_without_payment: false } });
      await service.createOrUpdateOrderFromPos(client, dto({ items: [serviceItem(20, plainBooking)] }), user);
      expect(lineBookings.createForOrder).toHaveBeenCalledTimes(1);
    });
  });

  it('sin el servicio de reservas inyectado responde POS_BOOKING_UNAVAILABLE (no STATION_012)', async () => {
    const { client } = inMemoryTx();
    delete service.orderLineBookings;
    await expect(service.createOrUpdateOrderFromPos(client, dto(), user)).rejects.toMatchObject({
      errorCode: 'POS_BOOKING_UNAVAILABLE',
    });
  });
});
