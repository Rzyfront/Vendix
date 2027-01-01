import { isCounterSale } from '../orders/shared/sale-lane.util';
import {
  readSellerCodePolicy,
  ORDER_SELLER_SELECT,
  inheritedSellerId,
  type OrderSellerRef,
  chargeSavedOrderWithSeller,
  resolvePosSellerUserId,
} from '../sellers/pos-seller.util';
import { currentCollectorUserId } from '../sellers/payment-collector.util';
import { requestProductionSaleSync } from '../production/production-sale-sync';
import { assertSaleNatureLines } from '../products/services/product-usage-nature.util';
import {
  Injectable,
  BadRequestException,
  ConflictException,
  Inject,
  Logger,
  NotFoundException,
  Optional,
  forwardRef,
} from '@nestjs/common';
import * as crypto from 'crypto';
import { assertNotLodgingFolioOrder } from '../orders/shared/lodging-folio-policy';
import { isValuelessOrder } from '../orders/order-flow/order-action-policy.util';
import { CreditSaleReplacementService } from '../orders/order-flow/services/credit-sale-replacement.service';
import { lockOrderLifecycle } from '../orders/order-flow/order-lifecycle-lock.util';
import { StorePrismaService } from 'src/prisma/services/store-prisma.service';
import type { ServiceDepositReceivedEvent } from '../service-deposits/service-deposits.service';
import {
  OrderLineBookingsService,
  matchLineBookingsToOrderItems,
} from '../reservations/order-line-bookings.service';
import { isPlanSale, planLineName, planResolutionAtEditedPrice } from '../reservations/service-plans/service-plan-pricing.util';
import { ScheduledOrdersService } from '../scheduled-orders/scheduled-orders.service';
import { isServiceReservationSale } from '../scheduled-orders/utils/service-reservation-sale.util';
import {
  OptionPricingService, applyOptionNotes,
  ResolvedOptions,
} from '../product-options/option-pricing.service';
import { Prisma, payment_processing_mode_enum, table_status_enum, order_state_enum } from '@prisma/client';
import { recordTriggerEvent } from '../workflows/engine/workflow-trigger.outbox';
import { PaymentGatewayService } from './services/payment-gateway.service';
import { StockLevelManager } from '../inventory/shared/services/stock-level-manager.service';
import {
  StockValidatorService,
  StockDemandLine,
  type InsufficientStockItem,
} from '../inventory/shared/services/stock-validator.service';
import {
  OrderStockCommitService,
  CommitResult,
} from '../inventory/shared/services/order-stock-commit.service';
import { TaxesService } from '../taxes/taxes.service';
// QUI-INC — el enum fiscal canónico. Se importa (en vez de tipar `string`)
// para que el snapshot de la línea ad-hoc no pueda persistir un valor que el
// `tax_type_enum` de Postgres no reconozca, ni caer a un default local.
import { TaxFiscalType } from '../taxes/dto';
import { truncMoney } from '../taxes/utils/tax-inclusive-math.util';
import { resolveVariantEffectivePrice } from '../taxes/utils/final-price.util';
import { LocationsService } from '../inventory/locations/locations.service';
import { SellableStockAllocator } from '../inventory/shared/services/sellable-stock-allocator.service';
import {
  CreatePaymentDto,
  CreateOrderPaymentDto,
  RefundPaymentDto,
  PaymentQueryDto,
  CreatePosPaymentDto,
  PosOrderItemDto,
  PosPaymentResponseDto,
  UpdateOrderWithPaymentDto,
} from './dto';
import { PaymentError, PaymentErrorCodes, LEGACY_TO_NEW } from './utils';
import { assertVariantRequiredForPrepared } from '../orders/utils/variant-required.validator';
import { VendixHttpException, ErrorCodes } from 'src/common/errors';
import { isNonSalesTaxType } from '../taxes/utils/sales-tax-type.util';
import { findDianMunicipality } from '../invoicing/providers/dian-direct/constants/dian-geography';
import {
  resolveTierSnapshotsForItems,
  type TierSnapshot,
} from '../products/services/tier-snapshot.util';
import {
  resolvePriceUnitScale,
  resolvePriceUnits,
} from '../products/services/price-unit.util';
import {
  resolveLinePackSize,
  resolvePackSize,
} from '../products/services/packaging.util';
import {
  resolveCommittedStockUnits,
  resolveWeightLinesStockUnits,
} from '../products/services/weight-stock-units.util';
import {
  PriceResolverService,
  servicePricingFieldsOf,
} from '../products/services/price-resolver.service';
import { calculateSchedule } from '../orders/utils/installment-schedule-calculator';
import { pickCostPrice } from '../orders/utils/resolve-cost-price';
import { serviceBudgetBlocks } from '../orders/utils/service-budget-cap.util';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { SettingsService } from '../settings/settings.service';
import { PromotionEngineService } from '../promotions/promotion-engine/promotion-engine.service';
import type {
  PromotionQuoteInput,
  PromotionQuoteItemInput,
  PromotionQuoteResult,
  OrderPromotionSnapshot,
} from '../promotions/dto';
import { CouponsService } from '../coupons/coupons.service';
import { SessionsService } from '../cash-registers/sessions/sessions.service';
import { MovementsService } from '../cash-registers/movements/movements.service';
import {
  shouldRecordCashMovement,
  tracksNonCashPayments,
} from '../cash-registers/movements/cash-movement-policy.util';
import { PaymentEncryptionService } from './services/payment-encryption.service';
import { InvoiceDataRequestsService } from '../invoicing/invoice-data-requests/invoice-data-requests.service';
// Sólo el CONTRATO del evento fiscal del POS: un tipo y una constante, sin
// servicios. Así el cobro anuncia la venta sin depender del módulo de
// facturación — la emisión vive del otro lado del `emit`.
import {
  POS_SALE_COMPLETED_EVENT,
  PosSaleCompletedEvent,
} from '../invoicing/pos/pos-sale-completed.event';
import { DEFAULT_POS_AUTO_EMIT } from '../settings/interfaces/store-settings.interface';
import { WompiClientFactory } from './processors/wompi/wompi.factory';
import { WompiProcessor } from './processors/wompi/wompi.processor';
import { wompiAccounts, wompiLookup } from './processors/wompi/wompi-accounts';
import { WebhookHandlerService } from './services/webhook-handler.service';
import { RequestContextService } from '@common/context/request-context.service';
import { WithholdingFlowService } from '../withholding-tax/withholding-flow.service';
import type { WithholdingResolution } from '../withholding-tax/withholding-flow.service';
import type { WithholdingLine } from '@common/interfaces/withholding-breakdown.interface';
import { buildWithholdingAccountRole } from '@common/interfaces/withholding-breakdown.interface';
import { resolveTransferVerification } from '../payment-validation/transfer-verification.settings';
import {
  closedReportPayload,
  isReportedPayment,
  reportedMark,
  settleReportsWithPayments,
  type OpenReport,
} from '../reported-payments/reported-payment.util';
import { assertCanConfirmTablePayments } from './utils/payment-confirm-permission.util';
import { cancelRejectedAwaitedTransfers, isRejectedAwaitedTransfer } from '../payment-validation/awaited-transfer.util';
import { requestAutoDelivery } from '../kitchen-fire/auto-delivery.util';
import {
  awaitKitchenAutoFire,
  goesToKitchenOnSave,
  requestKitchenAutoFire,
} from '../kitchen-fire/kitchen-auto-fire.util';
import { KitchenFireService } from '../kitchen-fire/kitchen-fire.service';
import { findLinesAwaitingKitchenDelivery } from '../kitchen-fire/kitchen-superseded-rows.util';
import { TableSessionsService } from '../tables/table-sessions.service';
import { storeIsRestaurant } from '../../../common/helpers/industry-capabilities.helper';
import { runStockBatch, stockBatchOf } from '../inventory/shared/helpers/stock-batch.helper';
import {
  createPosOrderWithLines,
  loadPosLineCatalog,
  POS_LINE_PRODUCT_SELECT,
  POS_LINE_VARIANT_SELECT,
  type PosLineCatalog,
} from './utils/pos-order-lines.util';
import {
  bankAccountAvailableInStoreWhere,
  collectBankTransferAccountIds,
  filterBankTransferConfigAccounts,
  hasLegacyBankTransferAccount,
} from '../../../common/helpers/bank-account-availability.helper';
import { holdsGatewayKeys } from './connectors/payment-gateways';
import { resolveLineDestinations } from '../orders/utils/line-destination.loader';
import {
  lineConsumesOwnStock,
  ResolvedLineDestination,
} from '../orders/utils/resolve-line-destination.util';
import {
  assertTipAllowed,
  resolveTip,
  resolveTipPolicy,
} from '../../../common/utils/tip.util';
import { stripBookingMarker } from '../../../common/utils/booking-note-marker.util';
import { SerialNumberEnforcementService } from '../inventory/serial-numbers/serial-number-enforcement.service';
import { InventorySerialNumbersService } from '../inventory/serial-numbers/inventory-serial-numbers.service';
import { splitSerialLinks } from '../inventory/serial-numbers/receipt-link.util';
import {
  AuditService,
  AuditResource,
} from '@common/audit/audit.service';
// F-222 — comparación de dinero en centavos enteros (no `Math.abs` en floats).
import { differsByAtLeastCents } from '@common/money-kernel';
import { isUsableGeoName } from '@common/utils/geo-name.util';
import { ShippingTaxService } from '../shipping/services/shipping-tax.service';
import { ShippingCalculatorService } from '../shipping/shipping-calculator.service';
import { assertOrderLineTotalInvariant } from '../orders/shared/order-arithmetic.guard';
import {
  EMPTY_SHIPPING_TAX,
  type ShippingTaxSnapshot,
} from '../shipping/utils/shipping-tax.util';
import {
  CREDIT_SURPLUS_RESOLVED_EVENT,
  creditPendingSurplus,
  surplusReturnedWithPayment,
  toCents,
  readCreditOnlineLeg,
  readCreditOnlineNextStep,
} from './utils/credit-payment-legs.util';
import type { ChargeLineTaxes } from './interfaces/charge-line-taxes.interface';
import { buildOrderSaleTaxPayload } from './utils/order-sale-tax-payload.util';
import { mergeOrderNote, resolvePosOrderNote } from './utils/pos-order-note.util';
import { couponDiscountByLine } from '../coupons/coupon-line-discount.util';
import type { RewardSaleLine } from '../loyalty/rewards/loyalty-reward.rules';
import {
  claimLoyaltyRewardInTx,
  releaseLoyaltyRewardInTx,
} from '../loyalty/rewards/loyalty-reward-claim.util';
import { promotionDiscountByLine } from '../promotions/promotion-line-discount.util';
import {
  loadCategoryIdsByProduct,
  persistedLineToPromotionQuoteItem,
  resolvePreDiscountLineTax,
  resolveRetaxRate,
  retaxOpenOrderLines,
} from '../promotions/open-order-promotion.util';
import {
  ORDER_PROMOTION_CODE_SELECT,
  keptOrderPromotionIds,
  releaseRemovedCodePromotions,
} from '../promotions/promotion-usage.util';
import {
  applyGrossDiscountRetax,
  distributeAmount,
  hasCouponByLine,
  resolveGrossDiscountByLine,
  resolveGrossPromotionByLine,
  type GrossDiscountableLine,
  type GrossDiscountSplit,
} from '../taxes/utils/order-discount-tax.util';
import {
  resolvePaymentReceivedSaleFields,
  splitWithholdingLines,
} from './utils/payment-sale-share.util';
import type { PaymentReceivedSaleFields } from './utils/payment-sale-share.util';
import { chargedTipField, resolveChargedTips } from './utils/payment-charged-tip.util';
import {
  normalizePaymentLegs,
  type PaymentLegMethodInfo,
} from './utils/payment-legs.util';
import { OrderHistoryService } from '../orders/order-history/order-history.service';
import {
  buildShippingOverridePayload,
  hasShippingPriceOverridePermission,
  MAX_SHIPPING_COST_DIFF_WITHOUT_OVERRIDE,
  type PosManualShippingAudit,
} from '../orders/order-history/shipping-override-audit.util';
import { recordItemPriceOverrides } from '../orders/order-history/item-price-override.util';
import { claimChatOrder, recordChatOrder } from '../orders/order-history/chat-order-origin.util';
import { ProcessReservedPosPaymentDto } from './dto/create-payment.dto';
import { WalletBalanceService } from '../wallet/services/wallet-balance.service';
import { assertNoActiveFinancialSplit } from '../orders/shared/financial-split-policy';
import { SETTLED_PAYMENT_STATES } from '../orders/order-flow/order-cancellation-policy.util';
import { getPaidTowardSale } from './services/payment-validator.service';
import { COMPLETED_REFUNDS_NET_SELECT } from '../orders/shared/refund-cancelled-lines.util';
import {
  assertOrderEffectFits,
  previewOrderEffects,
  readReturnedMoneyOrder,
  surplusReturned,
} from '../orders/shared/returned-money.util';
import {
  creditOrderBalanceDue,
  syncOrderBalanceFromPayments,
  withCreditReceivable,
} from './utils/order-balance-sync.util';
import {
  assertNoOrderChargeInProgress,
  assertNoTransferAwaited,
  formatTableMoney,
  rejectTableAlreadyCharged,
  rejectTableBalanceChanged,
  staleTableOrderId,
  tableBalanceChangedText,
} from '../tables/utils/table-charge-guard.util';
import { assertSaleTotalShown } from './utils/pos-sale-total-guard.util';
import { kitchenPendingItemsWhere } from '../scheduled-orders/scheduled-orders.service';
import {
  GATE_RETRY_BY_REQUESTER,
  GateDecision,
  consumeApproval,
  enforceApproval,
  operationIsGoverned,
} from '../workflows/gates/approval-gate';
import { nextPosOrderNumber } from '../orders/utils/pos-order-number.util';
import {
  loadComboLeaves,
  type ComboLeaf,
} from '../inventory/shared/helpers/combo-availability.helper';

/**
 * Multi-tarifa (Fase 5.5): snapshot por línea POS. Lleva tanto el dato
 * persistente (tier_id/tier_name/stock_units_consumed) como los insumos de
 * precio (discount_percentage, packaging, override_price) necesarios para
 * recomputar server-side el precio esperado de la tarifa vía
 * `PriceResolverService.resolveWithTier` y así validar el override manual
 * contra el precio de tarifa — no contra el precio base del catálogo.
 */
/**
 * El snapshot POS es el contrato canónico de `tier-snapshot.util`. Se mantiene
 * el alias local porque el resto del servicio lo referencia por este nombre.
 */
type PosTierSnapshot = TierSnapshot;

interface PosCouponInfo {
  coupon_id: number | null;
  coupon_code: string | null;
  discount_amount: number;
  kept_inactive?: true;
  /**
   * Cupón por línea: primero las que la mesa ya tenía guardadas y luego las de
   * `dto.items`. Ausente = entre toda la venta.
   */
  discount_by_item?: number[];
  /** QUI-1492 — es un premio de fidelidad: se aparta antes de cobrar. */
  loyalty_reward_id?: number;
}

/**
 * ADR-03 (P1, CP-pos-exclusive-tax-double-charge) — discriminante de
 * procedencia. `CatalogTaxInfo` es el desglose TAL COMO salió del catálogo
 * (`TaxesService.calculateProductTaxes`, nunca invertido). `DeclaredGrossTaxInfo`
 * es el resultado de invertir un bruto DECLARADO por el cliente sobre ese
 * desglose (`invertDeclaredGross`). Son tipos distintos a propósito: invertir
 * una inversión no tiene semántica (ADR-01/ADR-03), y con este discriminante
 * `invertDeclaredGross(invertDeclaredGross(x, p), p)` deja de compilar en vez
 * de sólo estar mal por convención.
 */
type CalculatedTaxInfo = Awaited<
  ReturnType<TaxesService['calculateProductTaxes']>
>;
type CatalogTaxInfo = CalculatedTaxInfo & { resolved_from: 'catalog' };
type DeclaredGrossTaxInfo = CalculatedTaxInfo & {
  resolved_from: 'declared_gross';
};

/**
 * Métodos cuyo reembolso viaja por el proveedor y no por la caja. La billetera no
 * tiene proveedor: su devolución es desde la orden, que acredita el saldo (QUI-1397).
 */
const GATEWAY_REFUND_METHOD_TYPES = ['wompi', 'stripe', 'paypal', 'addi'];

/** QUI-1159 — medio de pago del abono inicial, resuelto en la tienda. */
type CreditInitialPaymentMethod = Prisma.store_payment_methodsGetPayload<{
  include: {
    system_payment_method: { select: { type: true; processing_mode: true } };
  };
}>;

/** QUI-1159 — abono inicial registrado al crear una venta a crédito. */
interface CreditInitialPaymentRecord {
  payment_id: number;
  amount: number;
  store_payment_method_id: number | null;
  bank_account_id: number | null;
}

/**
 * Hotfix pos-direccion-cliente (r2) — quién cobra y qué costo de envío ya
 * tenía la orden adoptada (`null` en venta nueva). Gobierna los costos de
 * envío que no salen de la tarifa ni de `manual_shipping_price`.
 */
interface PosShippingPriceGuard {
  can_override_price: boolean;
  /**
   * r4 — envío ya guardado en la orden adoptada que se puede volver a cobrar
   * tal cual: misma tarifa, dirección y cliente, y el último evento
   * `shipping_price_overridden` de la orden (solo lo deja un usuario con el
   * permiso) registra ese mismo costo. Sin esa constancia, `null`.
   */
  persisted_cost: number | null;
  /** Envío que ya tenía la orden adoptada, con la misma tarifa, dirección y cliente. */
  agreed_cost?: number | null;
  /** r4 — impuesto de envío que llevaba esa orden (se conserva al cobrarla). */
  persisted_tax?: {
    snapshot: ShippingTaxSnapshot;
    is_inclusive: boolean | null;
  } | null;
}

/** Sin datos del usuario se asume sin permiso (fail-closed). */
const DENY_SHIPPING_PRICE_OVERRIDE: PosShippingPriceGuard = {
  can_override_price: false,
  persisted_cost: null,
  persisted_tax: null,
};

@Injectable()
export class PaymentsService {
  private readonly logger = new Logger(PaymentsService.name);

  constructor(
    private prisma: StorePrismaService,
    private paymentGateway: PaymentGatewayService,
    private readonly stockLevelManager: StockLevelManager,
    // No-overselling guard (docs/plans/no-overselling-stock-guard-plan.md,
    // step 4) — sums per-product demand (not per-line) before reserving.
    private readonly stockValidatorService: StockValidatorService,
    // Canonical, uniform delivery-commit (skips + reservation consume +
    // availability BLOCK + serial consume + updateStock + inventory_committed).
    private readonly orderStockCommit: OrderStockCommitService,
    // QUI-559: spreads a POS line's reservation across the store's sellable
    // locations, so a quantity covered only by summing warehouses is reserved
    // (and later deducted) instead of being refused.
    private readonly sellableStockAllocator: SellableStockAllocator,
    private readonly taxes_service: TaxesService,
    private readonly eventEmitter: EventEmitter2,
    private readonly settingsService: SettingsService,
    private readonly promotionEngine: PromotionEngineService,
    private readonly couponsService: CouponsService,
    private readonly sessionsService: SessionsService,
    private readonly movementsService: MovementsService,
    private readonly paymentEncryption: PaymentEncryptionService,
    private readonly invoiceDataRequestsService: InvoiceDataRequestsService,
    private readonly wompiClientFactory: WompiClientFactory,
    private readonly wompiProcessor: WompiProcessor,
    private readonly webhookHandler: WebhookHandlerService,
    private readonly priceResolverService: PriceResolverService,
    private readonly withholdingFlow: WithholdingFlowService,
    private readonly kitchenFireService: KitchenFireService,
    // Restaurant Suite — POS table close-out emits `session_closed` post-commit
    // (reuses the canonical emitter on TableSessionsService).
    private readonly tableSessionsService: TableSessionsService,
    // QUI-431 — serial-number pool + enforcement (no-op for non-serialized
    // products, so they can be invoked unconditionally on the sale path).
    private readonly serialEnforcement: SerialNumberEnforcementService,
    private readonly serialNumbers: InventorySerialNumbersService,
    // CP-POS-CREAR-EDITAR-COBRAR-001 — F.2 · audit emission for `order.draft_saved`.
    // Only used in the draft short-circuit (no other behavior change). Wired
    // here because `@Global()` AuditModule already exports it, so DI resolves
    // without touching the module wiring.
    private readonly auditService: AuditService,
    // Impuesto opcional por tarifa de envío: copia congelada en la orden POS
    // a domicilio. `@Optional()` para no romper los TestingModule existentes;
    // sin él (sólo en specs) el envío sale sin impuesto.
    @Optional() private readonly shippingTaxService?: ShippingTaxService,
    // Recalcula en el servidor el costo de una tarifa calculada (peso/precio)
    // para decidir si el costo cobrado es el de la tarifa o uno manual.
    // `@Optional()` por la misma razón; sin él una tarifa calculada sale sin
    // impuesto (fallo seguro: nunca se inventa un impuesto).
    @Optional() private readonly shippingCalculatorService?: ShippingCalculatorService,
    // Plan order-truth-and-invoice-tz (Step 6) — writer único de order_events.
    @Optional() private readonly orderHistory?: OrderHistoryService,
    @Optional() private readonly walletBalanceService?: WalletBalanceService,
    // Pedidos programados: agendamiento en la misma transacción de la venta.
    // `@Optional()` por la misma razón que arriba; sin él (sólo en specs) un
    // `schedule` en el payload se rechaza con SCHED_DISABLED.
    @Optional() private readonly scheduledOrdersService?: ScheduledOrdersService,
    // Adiciones de producto (precio y snapshot por línea). Mismo `@Optional()`.
    @Optional() private readonly optionPricingService?: OptionPricingService,
    // QUI-1089 — reservas de las líneas agendadas en el carrito, creadas dentro
    // de la transacción de la venta. Mismo `@Optional()`.
    @Optional() private readonly orderLineBookings?: OrderLineBookingsService,
    // QUI-1341 — reemplazo de una venta a crédito sin productos. `forwardRef`:
    // OrderFlowModule ya importa este módulo.
    @Optional()
    @Inject(forwardRef(() => CreditSaleReplacementService))
    private readonly creditSaleReplacement?: CreditSaleReplacementService,
  ) {}

  async processPayment(createPaymentDto: CreatePaymentDto, user: any) {
    try {
      await this.validateUserAccess(user, createPaymentDto.storeId);

      // A hotel folio is paid only from Hotelería (its payments credit 2805).
      if (createPaymentDto.orderId) {
        assertNotLodgingFolioOrder({
          lodging_folio: await this.prisma.lodging_folios.findFirst({
            where: { order_id: createPaymentDto.orderId },
            select: { id: true },
          }),
        });
      }

      // Gate único de caja: ningún pago con el switch activo nace sin caja
      // de quien cobra. Antes del gateway para no crear pago ni movimientos.
      await this.sessionsService.assertSessionForSales(
        RequestContextService.getUserId(),
      );

      const charge = () => this.chargeAtCounter(user?.id, (options) => this.paymentGateway.processPayment({
        orderId: createPaymentDto.orderId,
        customerId: createPaymentDto.customerId,
        amount: createPaymentDto.amount,
        currency: createPaymentDto.currency,
        storePaymentMethodId: createPaymentDto.storePaymentMethodId,
        storeId: createPaymentDto.storeId,
        // QUI-728 — cuenta bancaria de destino (bank_transfer). El gateway la
        // valida y la pasa resuelta al processor.
        bankAccountId: createPaymentDto.bank_account_id,
        // Back-compat: legacy eCommerce DTO does not yet carry an idempotency
        // key. Initialize a fresh UUID per attempt so each call still maps
        // to a unique provider-side idempotency key. Cross-attempt retry
        // safety requires the caller to start passing a stable key.
        idempotencyKey: crypto.randomUUID(),
        metadata: createPaymentDto.metadata,
        collectedByUserId: currentCollectorUserId(),
        returnUrl: createPaymentDto.returnUrl,
        cancelUrl: createPaymentDto.cancelUrl,
      }, options));

      // QUI-1284: orden guardada sin vendedor (p. ej. una reserva en línea) que
      // el POS cobra con un código digitado.
      const result = createPaymentDto.seller_code
        ? await chargeSavedOrderWithSeller(
            this.prisma,
            {
              storeId: createPaymentDto.storeId,
              orderId: createPaymentDto.orderId,
              policy: readSellerCodePolicy(await this.settingsService.getSettings()),
              sellerCode: createPaymentDto.seller_code,
            },
            charge,
            (error) => this.logger.error(
              `Seller not saved on order ${createPaymentDto.orderId}: ${String(error)}`,
            ),
          )
        : await charge();

      // QUI-1458 — la orden guardada que se cobra por aquí entrega igual que la
      // venta de caja; con un abono todavía no.
      if (createPaymentDto.orderId && ['succeeded', 'captured'].includes(result.status)) {
        requestAutoDelivery(this.eventEmitter, {
          store_id: createPaymentDto.storeId,
          order_id: createPaymentDto.orderId,
          trigger: 'added',
          whole_order: true,
          only_if_paid: true,
        });
        await this.requestKitchenIfPaid(
          createPaymentDto.storeId, createPaymentDto.orderId, 'counter',
        );
      }

      return {
        success: true,
        data: result,
        message: 'Payment processed successfully',
      };
    } catch (error) {
      if (error instanceof PaymentError) {
        const mapped = LEGACY_TO_NEW[error.code];
        throw new VendixHttpException(mapped, error.message, error.details);
      }
      throw error;
    }
  }

  /**
   * QUI-1484 — con «Enviar a cocina al pedir», una venta de caja que quedó pagada
   * por aquí va sola a cocina. Los demás canales los pide la pasarela. Nunca
   * lanza: el dinero ya entró.
   */
  private async requestKitchenIfPaid(
    store_id: number,
    order_id: number,
    source: 'counter' | 'vex',
  ): Promise<void> {
    try {
      const order = await this.prisma.orders.findFirst({
        where: { id: order_id, store_id },
        select: { state: true, channel: true, created_by_user_id: true, service_session_id: true },
      });
      // Con un abono la orden todavía no pasa a `processing`.
      if (order?.state !== 'processing' || !isCounterSale(order)) return;
      if (order.service_session_id != null) return;
      requestKitchenAutoFire(this.eventEmitter, { store_id, order_id, source });
    } catch (error) {
      this.logger.error(`Order #${order_id} not sent to the kitchen: ${(error as Error).message}`);
    }
  }

  /**
   * Cobra por la pasarela y, si el dinero entró por el mostrador, lo anuncia
   * para que llegue al libro. Va en `finally`: si algo falla después de guardar
   * el pago, el dinero ya entró; si el pago no quedó, el anuncio no sale.
   */
  private async chargeAtCounter<T>(
    userId: number | undefined,
    charge: (
      options: ReturnType<PaymentsService['counterSaleOptions']>,
    ) => Promise<T>,
    announce = true,
  ): Promise<T> {
    const paid: number[] = [];
    try {
      return await charge(this.counterSaleOptions((id) => announce && paid.push(id)));
    } finally {
      for (const id of paid) await this.announceCounterPayment(id, userId);
    }
  }

  /**
   * B06: un cobro de mostrador confirmado por `POST /store/payments` (o IA)
   * deja su `sale` en la caja de quien cobra, en la misma tx que el pago.
   * Misma política que el POS y `flow/pay` (`shouldRecordCashMovement`); las
   * pasarelas y el contra entrega no mueven el cajón. Ahí mismo deja al día lo
   * pagado y lo que falta de la orden.
   */
  private counterSaleOptions(onCounterPayment: (paymentId: number) => unknown) {
    return {
      onSucceeded: async (ctx: {
        tx: Prisma.TransactionClient;
        paymentId: number;
        methodType: string | null;
        processingMode: string | null;
        amount: number;
        orderId: number;
        storeId: number;
      }) => {
        if (!(ctx.amount > 0)) return;
        // El abono baja el saldo del pedido en la misma tx que confirma el pago.
        await syncOrderBalanceFromPayments(ctx.tx, ctx.orderId, { received: ctx.amount });
        if (!shouldRecordCashMovement(ctx.methodType, ctx.processingMode)) {
          return;
        }
        onCounterPayment(ctx.paymentId);
        // Mismo gate que el POS: sin el switch de caja no hay movimiento.
        const settings: any = await this.settingsService.getSettings();
        if (!settings?.pos?.cash_register?.enabled) return;
        const userId = RequestContextService.getUserId();
        const session = userId
          ? await this.sessionsService.getActiveSession(userId)
          : null;
        if (!session) {
          throw new VendixHttpException(ErrorCodes.CASH_SESSION_REQUIRED_001);
        }
        await this.movementsService.recordSaleMovement(
          session.id,
          {
            store_id: ctx.storeId,
            user_id: userId as number,
            amount: ctx.amount,
            payment_method: ctx.methodType as string,
            order_id: ctx.orderId,
            payment_id: ctx.paymentId,
          },
          ctx.tx,
        );
      },
    };
  }

  async processReservedPosPayment(
    paymentId: number,
    dto: ProcessReservedPosPaymentDto,
    user: any,
  ) {
    const storeId = RequestContextService.getContext()?.store_id;
    if (!storeId) throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    await this.validateUserAccess(user, storeId);
    try {
      const { result, methodType } = await this.paymentGateway.processReservedPosPayment(
        paymentId, storeId, dto,
      );
      if (methodType === 'wompi') {
        const transaction = result.gatewayResponse as Record<string, unknown> | undefined;
        if (transaction?.id && transaction?.reference) {
          await this.webhookHandler.applyWompiTransaction(transaction, storeId);
        }
      } else if (result.status === 'succeeded' && result.transactionId) {
        await this.webhookHandler.settleReservedWalletPayment(paymentId, result.transactionId);
      } else if (methodType === 'wallet' && result.errorCode === 'WALLET_PRE_DEBIT_REJECTED') {
        await this.webhookHandler.rejectReservedWalletPayment(
          paymentId, result.message ?? 'Wallet rejected before debit',
        );
      }
      const payment = await this.prisma.payments.findFirst({
        where: { id: paymentId, orders: { store_id: storeId } },
        select: { id: true, state: true, transaction_id: true },
      });
      return {
        payment: payment ?? { id: paymentId, state: result.status, transaction_id: result.transactionId },
        nextAction: result.nextAction,
        message: result.message,
      };
    } catch (error) {
      if (error instanceof PaymentError) {
        const mapped = LEGACY_TO_NEW[error.code];
        throw new VendixHttpException(mapped, error.message, error.details);
      }
      throw error;
    }
  }

  async processPaymentWithOrder(
    createOrderPaymentDto: CreateOrderPaymentDto,
    user: any,
    options?: {
      isPosSale?: boolean;
      /**
       * Impuesto por línea, en el orden de `items`. Va aparte del DTO porque lo
       * calcula el servidor: por HTTP no se puede mandar.
       */
      lineTaxes?: ChargeLineTaxes[];
      /** Quien llama anuncia el cobro; si no, saldría dos veces (dos comisiones). */
      announcedByCaller?: boolean;
      /** La venta la crea Vex: a cocina va como «Vex y flujos», no como «Caja». */
      createdByAgent?: boolean;
    },
  ) {
    try {
      await this.validateUserAccess(user, createOrderPaymentDto.storeId);

      // QUI-1284: solo la venta del POS pide código de vendedor; la renovación
      // de membresías y la IA usan este mismo método y no se bloquean.
      const sellerUserId = options?.isPosSale
        ? await resolvePosSellerUserId(this.prisma, {
            storeId: createOrderPaymentDto.storeId,
            policy: readSellerCodePolicy(await this.settingsService.getSettings()),
            sellerCode: createOrderPaymentDto.seller_code,
          })
        : null;

      // Insumo y Uso interno nunca se cobran: mismo guard que el cobro POS,
      // antes de crear la orden. Este DTO usa `productId` (camelCase).
      await assertSaleNatureLines(
        this.prisma,
        (createOrderPaymentDto.items ?? []).map((item) => ({
          product_id: item.productId,
        })),
      );

      // QUI-893 — gate único de caja antes del gateway, igual que
      // `processPayment`: sin caja de quien cobra no se crea la orden (antes
      // la orden nacía y el `sale` fallaba dentro de la tx, dejándola
      // huérfana). Cubre POS, renovación de membresías y la tool de IA.
      await this.sessionsService.assertSessionForSales(
        user?.id ?? RequestContextService.getUserId(),
      );

      let chargedOrderId: number | undefined;
      const result = await this.chargeAtCounter(user?.id, (counterSale) => this.paymentGateway.processPaymentWithNewOrder({
        orderId: createOrderPaymentDto.orderId,
        customerId: createOrderPaymentDto.customerId,
        amount: createOrderPaymentDto.amount,
        currency: createOrderPaymentDto.currency,
        storePaymentMethodId: createOrderPaymentDto.storePaymentMethodId,
        storeId: createOrderPaymentDto.storeId,
        // QUI-728 — cuenta bancaria de destino (bank_transfer).
        bankAccountId: createOrderPaymentDto.bank_account_id,
        // Back-compat: see comment in processPayment above.
        idempotencyKey: crypto.randomUUID(),
        metadata: createOrderPaymentDto.metadata,
        collectedByUserId: currentCollectorUserId(),
        sellerUserId,
        returnUrl: createOrderPaymentDto.returnUrl,
        cancelUrl: createOrderPaymentDto.cancelUrl,
        customerEmail: createOrderPaymentDto.customerEmail,
        customerName: createOrderPaymentDto.customerName,
        customerPhone: createOrderPaymentDto.customerPhone,
        items: createOrderPaymentDto.items || [],
        billingAddressId: createOrderPaymentDto.billingAddressId,
        shippingAddressId: createOrderPaymentDto.shippingAddressId,
        ...(options?.lineTaxes && { lineTaxes: options.lineTaxes }),
      }, {
        ...counterSale,
        onSucceeded: async (ctx) => {
          await counterSale.onSucceeded(ctx);
          chargedOrderId = ctx.orderId;
        },
      }), !options?.announcedByCaller);

      // QUI-1458: la venta nace y se cobra aquí, así que nadie más avisa. La
      // renovación de una membresía no entrega productos.
      if (chargedOrderId && !options?.announcedByCaller) {
        requestAutoDelivery(this.eventEmitter, {
          store_id: createOrderPaymentDto.storeId,
          order_id: chargedOrderId,
          trigger: 'added',
          whole_order: true,
          only_if_paid: true,
        });
        await this.requestKitchenIfPaid(
          createOrderPaymentDto.storeId, chargedOrderId, options?.createdByAgent ? 'vex' : 'counter',
        );
      }

      return {
        success: true,
        data: result,
        message: 'Order created and payment processed successfully',
      };
    } catch (error) {
      if (error instanceof PaymentError) {
        const mapped = LEGACY_TO_NEW[error.code];
        throw new VendixHttpException(mapped, error.message, error.details);
      }
      throw error;
    }
  }

  /**
   * Anuncia (`payment.received`) un cobro de mostrador hecho por la pasarela,
   * que solo cobra y no avisa: sin esto el pago no llega al libro. Mismo payload
   * que el webhook de pagos en línea; un abono lleva solo su parte de la venta,
   * o el asiento no cuadra. Nunca lanza: el dinero ya entró.
   */
  async announceCounterPayment(paymentId: number, user_id?: number) {
    try {
      const payment = await this.prisma.withoutScope().payments.findUnique({
        where: { id: paymentId },
        include: {
          store_payment_method: { include: { system_payment_method: true } },
          orders: {
            include: {
              stores: { select: { organization_id: true } },
              order_items: {
                where: { cancelled_at: null },
                include: { order_item_taxes: true },
              },
              refunds: {
                where: { state: 'completed', order_discount_amount: { gt: 0 } },
                select: { id: true },
                take: 1,
              },
            },
          },
        },
      });
      const order = payment?.orders;
      if (!payment || !order || !['succeeded', 'captured'].includes(payment.state)) {
        return;
      }
      const sale_tax = buildOrderSaleTaxPayload({
        product_tax_rows: order.order_items.flatMap((item) =>
          item.order_item_taxes.map((tax) => ({
            ...tax,
            taxable_amount: Number(item.total_price || 0),
          })),
        ),
        order,
        order_items: order.order_items,
      });
      // QUI-1397 — con dinero devuelto como descuento, un pago igual al total tampoco es
      // toda la venta: el cobro devuelto ya asentó su propina y su envío.
      const share = differsByAtLeastCents(
        Number(payment.amount),
        Number(order.grand_total),
      ) || order.refunds?.length
        ? await resolvePaymentReceivedSaleFields(this.prisma.withoutScope(), {
            order_id: order.id,
            payment_id: payment.id,
            amount: Number(payment.amount),
          })
        : null;
      this.eventEmitter.emit('payment.received', {
        payment_id: payment.id,
        store_id: order.store_id,
        organization_id: order.stores?.organization_id,
        order_id: order.id,
        order_number: order.order_number,
        amount: Number(payment.amount),
        subtotal_amount:
          share?.subtotal_amount ?? Number(order.subtotal_amount || 0),
        tax_amount: share?.tax_amount ?? sale_tax.tax_amount,
        shipping_amount: share?.shipping_amount ?? sale_tax.shipping_amount,
        tax_breakdown: share
          ? (share.tax_breakdown ?? [])
          : sale_tax.tax_breakdown,
        withholding_breakdown: [],
        discount_amount: share?.discount_amount ?? sale_tax.discount_amount,
        tip_amount: share?.tip_amount ?? Number(order.tip_amount || 0),
        currency: payment.currency || order.currency || 'COP',
        payment_method:
          payment.store_payment_method?.system_payment_method?.display_name ||
          payment.store_payment_method?.display_name ||
          'Unknown',
        user_id,
        customer: order.customer_id ? { id: order.customer_id } : undefined,
      });
    } catch (error) {
      this.logger.error(
        `payment.received no salió para el pago ${paymentId}: ${error instanceof Error ? error.message : error}`,
      );
    }
  }

  /**
   * Por dónde vuelve el dinero de un pago: por su pasarela (`refundPayment`) o
   * por la caja de la tienda (flujo de devolución de la orden). Solo lectura.
   */
  async getRefundChannel(paymentId: string, user: any) {
    const payment = await this.prisma.payments.findFirst({
      where: { transaction_id: paymentId },
      select: {
        id: true,
        order_id: true,
        orders: { select: { order_number: true, store_id: true } },
        store_payment_method: {
          select: { system_payment_method: { select: { type: true } } },
        },
      },
    });
    if (!payment) throw new VendixHttpException(ErrorCodes.PAY_FIND_001);
    await this.validateUserAccess(user, payment.orders.store_id);
    const method_type =
      payment.store_payment_method?.system_payment_method?.type ?? null;
    return {
      payment_row_id: payment.id,
      order_id: payment.order_id,
      order_number: payment.orders.order_number,
      method_type,
      channel: this.isCounterRefund(method_type)
        ? ('order_flow' as const)
        : ('gateway' as const),
    };
  }

  /**
   * QUI-1397 — total, pagado y saldo del pedido si lo devuelto se sigue debiendo o si
   * queda como descuento. `null`: el pedido ya está cerrado o se cobra por cuentas.
   */
  async getRefundOrderEffects(paymentRowId: number, amount: number | null, user: any) {
    const payment = await this.prisma.payments.findFirst({
      where: { id: paymentRowId },
      select: {
        id: true, order_id: true, amount: true, withheld_amount: true,
        orders: { select: { store_id: true } },
      },
    });
    if (!payment) throw new VendixHttpException(ErrorCodes.PAY_FIND_001);
    await this.validateUserAccess(user, payment.orders.store_id);
    const order = await readReturnedMoneyOrder(this.prisma as any, payment.order_id);
    if (
      !order ||
      ['cancelled', 'refunded'].includes(order.state) ||
      order.active_financial_split_id != null
    ) {
      return null;
    }
    const whole = amount == null || toCents(amount) >= toCents(payment.amount);
    const document_cents = whole
      ? toCents(payment.amount) + toCents(payment.withheld_amount)
      : toCents(amount);
    const cents =
      document_cents -
      surplusReturned(order, { payment_id: payment.id, amount: document_cents / 100 });
    let discount_blocked_reason: string | null = null;
    try {
      assertOrderEffectFits(order, 'discount', cents);
    } catch (error) {
      if (!(error instanceof VendixHttpException)) throw error;
      discount_blocked_reason = error.message;
    }
    return { ...previewOrderEffects(order, cents), discount_blocked_reason };
  }

  /**
   * Última devolución GUARDADA de un pago. No le pregunta a la pasarela, que
   * responde «failed» si no contesta y «cancelled» cuando sí devolvió. Se busca
   * por la fila del pago: devolver puede cambiarle el `transaction_id`.
   */
  async getSavedRefund(paymentRowId: number, user: any) {
    const refund = await this.prisma.refunds.findFirst({
      where: { payment_id: paymentRowId },
      orderBy: { id: 'desc' },
      select: {
        id: true,
        state: true,
        amount: true,
        withholding_reversed: true,
        interest_refund: true,
        order_effect: true,
        orders: { select: { order_number: true, store_id: true } },
      },
    });
    if (!refund) return null;
    await this.validateUserAccess(user, refund.orders.store_id);
    return {
      id: refund.id,
      state: refund.state,
      // El dinero que salió: `amount` incluye la retención que solo se reversó.
      amount:
        Math.round(
          (Number(refund.amount) -
            Number(refund.withholding_reversed ?? 0) +
            Number(refund.interest_refund ?? 0)) *
            100,
        ) / 100,
      // Lo que quedó: un descuento que ya no cupo al cerrar se guarda como deuda.
      order_effect: refund.order_effect,
      order_number: refund.orders.order_number,
    };
  }

  /** Pago GUARDADO por su `transaction_id`, sin preguntarle a la pasarela. */
  async getSavedPayment(paymentId: string, user: any) {
    const payment = await this.prisma.payments.findFirst({
      where: { transaction_id: paymentId },
      select: {
        id: true,
        state: true,
        amount: true,
        order_id: true,
        orders: { select: { order_number: true, store_id: true } },
        store_payment_method: { select: { system_payment_method: { select: { type: true } } } },
      },
    });
    if (!payment) return null;
    await this.validateUserAccess(user, payment.orders.store_id);
    return {
      id: payment.id,
      state: payment.state,
      amount: Number(payment.amount),
      order_id: payment.order_id,
      order_number: payment.orders.order_number,
      method_type: payment.store_payment_method?.system_payment_method?.type ?? null,
    };
  }

  /** B05: efectivo, transferencia y tarjeta manual se devuelven por la caja. */
  private isCounterRefund(methodType?: string | null): boolean {
    return !!methodType && !GATEWAY_REFUND_METHOD_TYPES.includes(methodType);
  }

  async refundPayment(
    paymentId: string,
    refundPaymentDto: RefundPaymentDto,
    user: any,
  ) {
    try {
      const payment = await this.prisma.payments.findFirst({
        where: { transaction_id: paymentId },
        include: {
          orders: {
            include: { stores: true },
          },
          store_payment_method: {
            select: { system_payment_method: { select: { type: true } } },
          },
        },
      });

      if (!payment) {
        throw new VendixHttpException(ErrorCodes.PAY_FIND_001);
      }

      await this.validateUserAccess(user, payment.orders.stores.id);

      // B05: un pago de mostrador (efectivo, transferencia, tarjeta manual) o
      // con billetera solo se reembolsa por `flow/refund`, que descuenta la caja, escribe el
      // ledger y respeta el tope. Este endpoint conserva únicamente las
      // pasarelas (el dinero vuelve por el proveedor, no por el cajón).
      const methodType = (payment as any).store_payment_method
        ?.system_payment_method?.type as string | undefined;
      if (this.isCounterRefund(methodType)) {
        throw new VendixHttpException(
          ErrorCodes.PAY_REFUND_USE_ORDER_FLOW,
          'Este pago no pasó por una pasarela: reembólsalo desde la orden (POST /store/orders/:id/flow/refund).',
          { payment_id: payment.id, order_id: payment.order_id },
        );
      }

      // ERR-16 · PAYMENT_NOT_OWNED — verificación de propiedad del recurso.
      // `validateUserAccess` solo comprueba pertenencia a la tienda, nunca la
      // propiedad del pago: un cliente que compró una vez ya está en
      // `store_users` y podría reembolsar el pago de otro cliente conociendo su
      // `transaction_id`. Si el actor es un `customer`, el pago debe
      // pertenecerle (`orders.customer_id === user.id`); si no, 403.
      if (user.roles && user.roles.includes('customer')) {
        const orderCustomerId = (payment.orders as any)?.customer_id ?? null;
        if (!orderCustomerId || orderCustomerId !== user.id) {
          throw new VendixHttpException(ErrorCodes.PAYMENT_NOT_OWNED);
        }
      }

      // QUI-1383 — libera la nota de una entrega parcial que esperaba el reembolso.
      const emitFailed = () =>
        this.eventEmitter.emit('refund.failed', {
          order_id: payment.order_id,
          store_id: payment.orders.stores.id,
        });
      const result = await this.paymentGateway
        .refundPayment(
          paymentId,
          refundPaymentDto.amount,
          refundPaymentDto.reason,
          refundPaymentDto.order_effect,
        )
        .catch((error: unknown) => {
          emitFailed();
          throw error;
        });

      // QUI-1359 — only a confirmed refund is reported as done.
      if (result.status === 'pending') {
        return {
          success: false,
          data: result,
          message:
            'La pasarela todavía no confirma la devolución: quedó «En proceso». No la pidas otra vez; revísala en el historial de reembolsos de la orden.',
        };
      }
      if (!result.success) {
        emitFailed();
        const base = ErrorCodes.REFUND_GATEWAY_REJECTED_001.devMessage;
        throw new VendixHttpException(
          ErrorCodes.REFUND_GATEWAY_REJECTED_001,
          result.message ? `${base} Motivo: ${result.message}` : base,
        );
      }
      this.emitSurplusReturnedByGateway(payment, refundPaymentDto.amount, user?.id);
      return {
        success: true,
        data: result,
        message: 'Payment refunded successfully',
      };
    } catch (error) {
      if (error instanceof PaymentError) {
        const mapped = LEGACY_TO_NEW[error.code];
        throw new VendixHttpException(mapped, error.message, error.details);
      }
      throw error;
    }
  }

  /**
   * QUI-1360 — la pasarela devolvió el pago completo, con lo que el cliente pagó
   * de más: ese sobrante también sale de su saldo a favor (2805) en los libros. Si
   * ya se hubiera devuelto o abonado, la pasarela no habría aceptado la devolución.
   */
  private emitSurplusReturnedByGateway(
    payment: Prisma.paymentsGetPayload<{ include: { orders: { include: { stores: true } } } }>,
    refunded_amount: number | undefined,
    user_id: number,
  ): void {
    const { orders: order } = payment;
    const whole = refunded_amount == null || toCents(refunded_amount) === toCents(payment.amount);
    if (!whole) return;
    const event = surplusReturnedWithPayment(
      { ...order, organization_id: order.stores?.organization_id },
      payment,
      'original_payment',
      user_id,
    );
    if (!event) return;
    this.eventEmitter.emit(CREDIT_SURPLUS_RESOLVED_EVENT, event);
  }

  async getPaymentStatus(paymentId: string, user: any) {
    try {
      const payment = await this.prisma.payments.findFirst({
        where: { transaction_id: paymentId },
        include: {
          orders: {
            include: { stores: true },
          },
        },
      });

      if (!payment) {
        throw new VendixHttpException(ErrorCodes.PAY_FIND_001);
      }

      await this.validateUserAccess(user, payment.orders.stores.id);

      const status = await this.paymentGateway.getPaymentStatus(paymentId);

      return {
        success: true,
        data: status,
      };
    } catch (error) {
      if (error instanceof PaymentError) {
        const mapped = LEGACY_TO_NEW[error.code];
        throw new VendixHttpException(mapped, error.message, error.details);
      }
      throw error;
    }
  }

  /**
   * QUI-1287 — «Verificar pago» del tramo en línea de un abono. Además de aplicar
   * el estado de Wompi, guarda la página del banco o el QR cuando ya existen.
   */
  async confirmCreditWompiPayment(paymentId: number, user: any) {
    await this.assertCreditOnlineLeg(paymentId);
    const { transaction, lookupFailed: _lookupFailed, ...result } =
      await this.syncWompiPayment(paymentId, user);
    if (result.state === 'pending' && transaction?.id) {
      const current = await this.prisma.payments.findUnique({
        where: { id: paymentId },
        select: { gateway_response: true },
      });
      await this.prisma.payments.updateMany({
        where: { id: paymentId, state: 'pending' },
        data: {
          transaction_id: String(transaction.id),
          gateway_response: {
            ...(current?.gateway_response as Record<string, any>),
            provider_response: transaction,
          },
          updated_at: new Date(),
        },
      });
    }
    return this.describeCreditOnlinePayment(paymentId, result);
  }

  /**
   * QUI-1287 — «Descartar» el pago en línea pendiente de un abono y liberar su
   * monto. Antes consulta Wompi: si ya se pagó, se aplica en vez de descartarse;
   * si Wompi no responde, no se descarta a ciegas.
   */
  async discardCreditWompiPayment(paymentId: number, user: any) {
    const payment = await this.assertCreditOnlineLeg(paymentId);
    const { transaction: _transaction, lookupFailed, ...result } =
      await this.syncWompiPayment(paymentId, user);
    if (['pending', 'authorized'].includes(result.state)) {
      if (lookupFailed) {
        throw new VendixHttpException(ErrorCodes.PAY_CREDIT_DISCARD_UNVERIFIED);
      }
      await this.webhookHandler.discardCreditOnlinePayment(
        payment,
        user?.id ?? null,
      );
    }
    return this.describeCreditOnlinePayment(paymentId, result);
  }

  private async assertCreditOnlineLeg(paymentId: number) {
    const payment = await this.prisma.payments.findUnique({
      where: { id: paymentId },
      select: { id: true, order_id: true, amount: true, gateway_response: true },
    });
    if (!payment || !readCreditOnlineLeg(payment)) {
      throw new VendixHttpException(ErrorCodes.PAY_FIND_001);
    }
    return payment;
  }

  /** Estado real del pago tras consultar o descartar, y lo que la persona debe ver. */
  private async describeCreditOnlinePayment<T extends { state: string }>(
    paymentId: number,
    result: T,
  ) {
    const payment = await this.prisma.payments.findUnique({
      where: { id: paymentId },
      select: { state: true, amount: true, gateway_response: true },
    });
    const state: string = payment?.state ?? result.state;
    return {
      ...result,
      state,
      next_action:
        state === 'pending'
          ? readCreditOnlineNextStep(
              (payment?.gateway_response as Record<string, unknown> | null)
                ?.provider_response,
            )
          : null,
      unapplied_amount: creditPendingSurplus(payment),
    };
  }

  /**
   * Force-confirm a POS Wompi payment by polling Wompi for the canonical
   * transaction state and applying it through the shared webhook-handler
   * code path. Used by the POS frontend when:
   *  - The user returns from a redirect/3DS flow.
   *  - The cashier hits "Verify now" while waiting for an async method
   *    (PSE / NEQUI / BANCOLOMBIA_TRANSFER).
   *  - The webhook hasn't arrived yet but the transaction has finalized.
   *
   * Mirrors `CheckoutService.confirmWompiPayment` (ecommerce) but keyed by
   * `payments.id` (DB primary key) instead of `order_id` — POS callers
   * already know the payment id from the create response.
   *
   * Idempotent: returns immediately if the payment is in a terminal state.
   * Reuses `WebhookHandlerService.applyWompiTransaction` so state mapping,
   * CAS guards, and order-side effects are identical across webhook /
   * reconciliation cron / ecommerce confirm / POS confirm paths.
   */
  async confirmPosWompiPayment(
    paymentId: number,
    user: any,
  ): Promise<{
    order_id: number;
    state: string;
    transactionId: string | null;
    alreadyConfirmed: boolean;
    message?: string;
  }> {
    const { transaction: _transaction, lookupFailed: _lookupFailed, ...result } =
      await this.syncWompiPayment(paymentId, user);
    return result;
  }

  /**
   * Consulta y aplicación comunes a POS y abonos. `transaction` es lo que Wompi
   * respondió; `lookupFailed` indica que no se le pudo preguntar.
   */
  private async syncWompiPayment(
    paymentId: number,
    user: any,
  ): Promise<{
    order_id: number;
    state: string;
    transactionId: string | null;
    alreadyConfirmed: boolean;
    message?: string;
    transaction?: any;
    lookupFailed?: boolean;
  }> {
    const payment = await this.prisma.payments.findUnique({
      where: { id: paymentId },
      include: {
        store_payment_method: { include: { system_payment_method: true } },
        orders: { include: { stores: true } },
      },
    });

    if (!payment) {
      throw new VendixHttpException(ErrorCodes.PAY_FIND_001);
    }

    if (payment.store_payment_method?.system_payment_method?.type !== 'wompi') {
      throw new BadRequestException('Payment is not a Wompi transaction');
    }

    // Tenant guard — POS controller is JWT-protected so user is the cashier
    if (payment.orders?.stores?.id) {
      await this.validateUserAccess(user, payment.orders.stores.id);
    }

    // Idempotency: terminal-state payments don't need a Wompi roundtrip
    const terminal = [
      'succeeded',
      'captured',
      'failed',
      'cancelled',
      'refunded',
    ];
    if (terminal.includes(payment.state)) {
      return {
        order_id: payment.order_id,
        state: payment.state,
        transactionId: payment.transaction_id,
        alreadyConfirmed: true,
      };
    }

    // Resolve per-tenant Wompi credentials from the store_payment_method row
    const customConfig = payment.store_payment_method?.custom_config;
    if (!customConfig) {
      throw new BadRequestException(
        'Wompi no está configurado para esta tienda',
      );
    }

    const accounts = wompiAccounts(customConfig, this.paymentEncryption);

    if (!accounts[0].config.public_key || !accounts[0].config.private_key) {
      throw new BadRequestException('Credenciales Wompi incompletas');
    }

    const client = wompiLookup(
      this.wompiClientFactory,
      `store-${payment.orders?.stores?.id ?? 'unknown'}`,
      accounts,
      payment.created_at,
    );

    // Lookup priority — match WompiReconciliationService.reconcileOne and
    // CheckoutService.confirmWompiPayment to keep behavior consistent:
    //  1. transaction_id (if it looks like a real Wompi id, not the
    //     placeholder format `wompi_<ts>_<rand>` or `vendix_*`)
    //  2. gateway_reference -> /v1/transactions/?reference=
    let txn: any = null;
    let lookupFailed = false;
    const placeholderRe = /^[a-z_]+_\d{10,}_[a-z0-9]+$/i;

    if (
      payment.transaction_id &&
      !placeholderRe.test(payment.transaction_id) &&
      !payment.transaction_id.startsWith('wompi_') &&
      payment.transaction_id.length > 0
    ) {
      try {
        const response = await client.getTransaction(payment.transaction_id);
        if (response?.data?.id) {
          txn = response.data;
        }
      } catch (err) {
        lookupFailed = true;
        this.logger.warn(
          `confirmPosWompiPayment getTransaction failed: ${(err as Error).message}`,
        );
      }
    }

    if (!txn) {
      const reference = payment.gateway_reference || payment.transaction_id;
      if (!reference) {
        return {
          order_id: payment.order_id,
          state: payment.state,
          transactionId: payment.transaction_id,
          alreadyConfirmed: false,
          message: 'No reference available to confirm payment',
        };
      }
      try {
        const response = await client.getTransactionsByReference(reference);
        const txns = response?.data ?? [];
        if (txns.length > 0) {
          txn = txns.reduce((latest: any, candidate: any) => {
            if (!latest) return candidate;
            return new Date(candidate.created_at) > new Date(latest.created_at)
              ? candidate
              : latest;
          }, txns[0]);
        }
      } catch (err) {
        lookupFailed = true;
        this.logger.warn(
          `confirmPosWompiPayment getTransactionsByReference failed: ${(err as Error).message}`,
        );
      }
    }

    if (!txn) {
      // Wompi has no record of the transaction yet — caller should retry.
      this.logger.log(
        `confirmPosWompiPayment: no Wompi transaction found for paymentId=${paymentId} ref=${payment.gateway_reference}`,
      );
      return {
        order_id: payment.order_id,
        state: payment.state,
        transactionId: payment.transaction_id,
        alreadyConfirmed: false,
        message: 'No transaction recorded at gateway yet',
        lookupFailed,
      };
    }

    // Apply via shared atomic state machine. Same path used by webhook
    // arrivals and the reconciliation cron — guarantees identical idempotency
    // semantics and side effects.
    const mappedState = await this.webhookHandler.applyWompiTransaction(
      txn,
      payment.orders.store_id,
    );

    const updated = await this.prisma.payments.findUnique({
      where: { id: payment.id },
      select: { state: true, transaction_id: true },
    });

    return {
      order_id: payment.order_id,
      state: updated?.state ?? mappedState ?? payment.state,
      transactionId: updated?.transaction_id ?? payment.transaction_id,
      alreadyConfirmed: false,
      transaction: txn,
    };
  }

  async findAll(query: PaymentQueryDto, user: any) {
    // Sin tienda en el contexto, el scope relacional queda en
    // `orders: { store_id: undefined }` y Prisma devolvería los pagos de todas.
    if (!RequestContextService.getContext()?.store_id) {
      throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    }

    const {
      page = 1,
      limit = 10,
      search,
      status,
      orderId,
      customerId,
      storeId,
      paymentMethodType,
      dateFrom,
      dateTo,
      sort,
    } = query;

    const skip = (page - 1) * limit;

    const where: any = {};

    if (search) {
      where.OR = [
        { transaction_id: { contains: search, mode: 'insensitive' } },
      ];
    }

    if (status) {
      where.state = status;
    }

    if (orderId) {
      where.order_id = orderId;
    }

    if (customerId) {
      where.customer_id = customerId;
    }

    if (customerId) {
      where.customer_id = customerId;
    }

    // Manual store filtering removed - handled by StorePrismaService
    // StorePrismaService automatically injects: where orders: { store_id: context.store_id }

    // However, if we want to filter by specific storeId WITHIN the allowed context (implicit)
    // we can keep it, but getting User Store Ids is redundant if strictly scoped.
    if (storeId) {
      // Redundant if store_id == context.store_id, but harmless.
      // If storeId != context.store_id, query returns empty (correct).
      where.orders = {
        store_id: storeId,
      };
    } else {
      // Ensure we are filtering by orders relevant to this context
      // StorePrismaService does this automatically via relational scope.
    }

    if (paymentMethodType) {
      where.store_payment_method = {
        system_payment_method: {
          type: paymentMethodType,
        },
      };
    }

    if (dateFrom && dateTo) {
      where.created_at = {
        gte: new Date(dateFrom),
        lte: new Date(dateTo),
      };
    }

    const orderBy: any = {};
    if (sort) {
      const [field, direction] = sort.split(':');
      orderBy[field] = direction === 'desc' ? 'desc' : 'asc';
    } else {
      orderBy.created_at = 'desc';
    }

    const [payments, total] = await Promise.all([
      this.prisma.payments.findMany({
        where,
        skip,
        take: limit,
        orderBy,
        include: {
          orders: {
            select: {
              id: true,
              order_number: true,
              state: true,
              stores: {
                select: { id: true, name: true, store_code: true },
              },
            },
          },
          store_payment_method: {
            select: {
              id: true,
              display_name: true,
              system_payment_method: {
                select: { name: true, display_name: true, type: true },
              },
            },
          },
          // El cliente con scope es `any`: sin `satisfies`, una relación
          // inexistente solo se descubre como error 500 en ejecución.
        } satisfies Prisma.paymentsInclude,
      }),
      this.prisma.payments.count({ where }),
    ]);

    return {
      data: payments,
      pagination: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
      },
    };
  }

  async findOne(paymentId: string, user: any) {
    const payment = await this.prisma.payments.findFirst({
      where: { transaction_id: paymentId },
      include: {
        orders: {
          include: {
            stores: true,
            order_items: {
              include: {
                products: true,
                product_variants: true,
              },
            },
          },
        },
        // Never the keys of the gateway, not even encrypted (QUI-1405).
        store_payment_method: { omit: { custom_config: true } },
        refunds: true,
      },
    });

    if (!payment) {
      throw new VendixHttpException(ErrorCodes.PAY_FIND_001);
    }

    // Check if user has access to this payment's store
    // The payment is linked to an order, which is linked to a store
    if (payment.orders && payment.orders.store_id) {
      await this.validateUserAccess(user, payment.orders.store_id);
    } else {
      // If for some reason order linkage is missing (should not happen)
      // For safety, only super_admin should access orphaned records
      if (!user.roles || !user.roles.includes('super_admin')) {
        throw new VendixHttpException(ErrorCodes.PAY_PERM_001);
      }
    }

    return {
      data: payment,
    };
  }

  private async validateUserAccess(user: any, storeId: number): Promise<void> {
    // 1. Allow super_admin to access any store
    if (user.roles && user.roles.includes('super_admin')) {
      return;
    }

    // 2. Check if user is explicitly assigned to the store (store_users)
    const userStoreIds = await this.getUserStoreIds(user);
    if (userStoreIds.includes(storeId)) {
      return;
    }

    // 3. Check if user's main_store_id matches the requested store
    if (user.main_store_id === storeId) {
      return;
    }

    // 4. Check if user's current token store_id matches the requested store
    if (user.store_id === storeId) {
      return;
    }

    // 5. Check if user is Owner or Admin of the Organization that owns the store
    const store = await this.prisma.stores.findUnique({
      where: { id: storeId },
      select: { organization_id: true },
    });

    if (store && user.organization_id === store.organization_id) {
      if (
        user.roles &&
        (user.roles.includes('owner') || user.roles.includes('admin'))
      ) {
        return;
      }
    }

    // 6. Access denied
    throw new VendixHttpException(ErrorCodes.PAY_PERM_001);
  }

  /**
   * Process POS payment - unified entry point for all POS sales
   */
  private posWalletAttemptFingerprint(dto: CreatePosPaymentDto): string {
    return crypto.createHash('sha256').update(JSON.stringify({
      customer_id: dto.customer_id ?? null,
      customer_alias: dto.customer_alias ?? null,
      order_id: dto.order_id ?? null,
      is_draft: dto.is_draft ?? false,
      requires_payment: dto.requires_payment ?? true,
      payment_form: dto.payment_form ?? null,
      items: dto.items,
      payments: dto.payments,
      subtotal: dto.subtotal,
      total_amount: dto.total_amount,
      currency: dto.currency,
      delivery_type: dto.delivery_type,
      shipping_method_id: dto.shipping_method_id,
      shipping_rate_id: dto.shipping_rate_id,
      shipping_cost: dto.shipping_cost,
      manual_shipping_price: dto.manual_shipping_price,
      shipping_address_snapshot: dto.shipping_address_snapshot,
      tip_amount: dto.tip_amount,
      coupon_code: dto.coupon_code,
      promotion_ids: dto.promotion_ids,
    })).digest('hex');
  }

  /** Replays a committed Wallet+direct attempt, never charging its ledger twice. */
  private async findPosWalletAttemptReplay(
    storeId: number,
    dto: CreatePosPaymentDto,
  ): Promise<PosPaymentResponseDto | null> {
    if (!dto.idempotency_key || !dto.payments?.length) return null;
    const key = `pos_wallet_multi_${storeId}_${dto.idempotency_key}`;
    const claimed = await this.prisma.payments.findFirst({
      where: { financial_idempotency_key: key, orders: { store_id: storeId } },
      include: {
        orders: {
          include: {
            payments: { include: {
              store_payment_method: { include: { system_payment_method: true } },
            } },
          },
        },
      },
    });
    if (!claimed) return null;
    const marker = claimed.gateway_response as Record<string, any> | null;
    if (claimed.orders.customer_id !== dto.customer_id ||
      marker?.metadata?.pos_attempt_fingerprint !== this.posWalletAttemptFingerprint(dto)) {
      throw new VendixHttpException(
        ErrorCodes.PAY_VALIDATE_001,
        'Esta referencia de cobro ya se usó para una venta distinta.',
      );
    }
    const rows = [...claimed.orders.payments]
      .filter((row) =>
        (row.gateway_response as Record<string, any> | null)?.metadata?.pos_multi_attempt_key ===
        dto.idempotency_key,
      )
      .sort((a, b) => a.id - b.id);
    if (!rows.length || rows.some((row) => row.state !== 'succeeded')) {
      throw new VendixHttpException(
        ErrorCodes.PAY_VALIDATE_001,
        'El cobro anterior todavía no terminó. Consulta la orden antes de reintentar.',
      );
    }
    const payments = rows.map((row) => ({
      id: row.id,
      amount: Number(row.amount),
      payment_method: row.store_payment_method?.display_name ||
        row.store_payment_method?.system_payment_method?.display_name || 'Unknown',
      status: row.state,
      transaction_id: row.transaction_id ?? undefined,
      change: (row.gateway_response as Record<string, any> | null)?.change ?? 0,
    }));
    return {
      success: true,
      message: 'Cobro ya registrado; no se realizó un segundo débito Wallet.',
      order: {
        id: claimed.orders.id,
        order_number: claimed.orders.order_number,
        customer_alias: claimed.orders.customer_alias,
        status: claimed.orders.state,
        payment_status: claimed.state,
        total_amount: Number(claimed.orders.grand_total),
        subtotal: Number(claimed.orders.subtotal_amount ?? 0),
        tax_amount: Number(claimed.orders.tax_amount ?? 0),
        discount_amount: Number(claimed.orders.discount_amount ?? 0),
        shipping_cost: Number(claimed.orders.shipping_cost ?? 0),
        tip_amount: Number(claimed.orders.tip_amount ?? 0),
      },
      payment: payments[0],
      payments,
      // QUI-576 — el replay devuelve la misma retención que el cobro original.
      ...(await this.rebuildPosReplayWithholding(claimed.orders.id, rows)),
    };
  }

  /**
   * QUI-576 — Reconstruye `withholding` de un cobro POS ya registrado: el total
   * es la Σ `withheld_amount` de sus tramos y las líneas salen de las
   * `withholding_calculations` sufridas que el cobro persistió para la orden.
   * `{}` sin retención (respuesta histórica intacta).
   */
  private async rebuildPosReplayWithholding(
    orderId: number,
    rows: ReadonlyArray<{ withheld_amount?: Prisma.Decimal | number | string | null }>,
  ): Promise<Pick<PosPaymentResponseDto, 'withholding'>> {
    const total = this.roundMoney(
      rows.reduce((sum, row) => sum + Number(row.withheld_amount ?? 0), 0),
    );
    if (!(total > 0)) return {};
    const calculations = await this.prisma.withholding_calculations.findMany({
      where: { order_id: orderId, role: 'suffered' },
      select: {
        concept_id: true,
        withholding_type: true,
        base_amount: true,
        withholding_rate: true,
        withholding_amount: true,
        concept: { select: { code: true } },
      },
      orderBy: { id: 'asc' },
    });
    const lines: WithholdingLine[] = calculations
      .filter((row) => row.withholding_type != null)
      .map((row) => ({
        withholding_type: row.withholding_type!,
        concept_code: row.concept?.code ?? '',
        concept_id: row.concept_id,
        rate: Number(row.withholding_rate),
        base: Number(row.base_amount),
        amount: Number(row.withholding_amount),
        role: 'suffered' as const,
        account_role: buildWithholdingAccountRole('suffered', row.withholding_type!),
      }));
    return { withholding: { total, lines } };
  }

  /**
   * QUI-1284 — orden ya guardada sobre la que cobra el POS (carrito retomado o
   * mesa abierta), con lo necesario para saber si ya trae vendedor. `null` en
   * una venta nueva, también cuando la mesa elegida aún no tiene cuenta.
   */
  private async findPosSaleOrderSeller(
    dto: CreatePosPaymentDto,
    storeId: number,
  ): Promise<OrderSellerRef | null> {
    const select = ORDER_SELLER_SELECT;
    if (dto.table_session_id != null || dto.table_id != null) {
      const session = await this.prisma.table_sessions.findFirst({
        where: {
          store_id: storeId,
          ...(dto.table_session_id != null
            ? { id: dto.table_session_id }
            : { table_id: dto.table_id, closed_at: null }),
        },
        orderBy: { opened_at: 'desc' },
        select: { order: { select } },
      });
      return session?.order ?? null;
    }
    if (dto.order_id == null) return null;
    return this.prisma.orders.findFirst({
      where: { id: dto.order_id, store_id: storeId },
      select,
    });
  }

  async processPosPayment(
    createPosPaymentDto: CreatePosPaymentDto,
    user: any,
  ): Promise<PosPaymentResponseDto> {
      // Resolve store_id from RequestContext (authoritative). Backward-compat:
      // if the client sent store_id in body, validate it matches the context.
      const context = RequestContextService.getContext();
      const ctxStoreId = context?.store_id;

      if (!ctxStoreId) {
        throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
      }

      // Una reserva de servicio no es un pedido programado: una venta que
      // reserva servicios (línea con `booking` o reservas guardadas) y cuyas
      // líneas son todas servicios no pasa por pedidos programados ni valida
      // ese ajuste, aunque el POS mande `schedule` (franja vieja de otra
      // tienda o venta). Se ignora y queda en el log. Se borra del DTO porque
      // todo lo de abajo (entrega, adiciones, cocina) lee `dto.schedule`.
      if (
        createPosPaymentDto.schedule &&
        (await isServiceReservationSale(
          this.prisma,
          createPosPaymentDto.items,
          (createPosPaymentDto.items ?? []).some((item) => !!item.booking) ||
            (createPosPaymentDto.booking_ids?.length ?? 0) > 0,
        ))
      ) {
        this.logger.warn(
          `POS sale in store ${ctxStoreId} by user ${user?.id ?? 'unknown'} is a service reservation: ignoring the scheduled-order slot it carried`,
        );
        delete createPosPaymentDto.schedule;
      }

      // Pedido programado: la entrega es en la franja, nunca en el acto. Una
      // venta inmediata (`direct_delivery`/`dine_in`) pasa a `pickup`, así la
      // ruta existente aparta el stock al cobrar y lo descuenta al entregar.
      if (createPosPaymentDto.schedule && !createPosPaymentDto.is_draft) {
        if (!this.scheduledOrdersService) {
          throw new VendixHttpException(ErrorCodes.SCHED_DISABLED);
        }
        // En el POS el pedido programado siempre lleva cliente: a quién se
        // entrega y a quién se recuerda (el ecommerce sigue su configuración).
        if (createPosPaymentDto.customer_id == null) {
          throw new VendixHttpException(ErrorCodes.SCHED_CUSTOMER_REQUIRED);
        }
        const deliveryType = createPosPaymentDto.delivery_type;
        if (!deliveryType || deliveryType === 'direct_delivery' || deliveryType === 'dine_in') {
          createPosPaymentDto.delivery_type = 'pickup';
        }
      }

      if (
        createPosPaymentDto.store_id !== undefined &&
        createPosPaymentDto.store_id !== null &&
        createPosPaymentDto.store_id !== ctxStoreId
      ) {
        throw new VendixHttpException(
          ErrorCodes.STORE_CONTEXT_001,
          'store_id in body does not match the authenticated context',
        );
      }
      createPosPaymentDto.store_id = ctxStoreId;

      await this.validateUserAccess(user, createPosPaymentDto.store_id);

      // Hotfix pos-direccion-cliente (P2): poner a mano el precio del envío
      // exige `store:pos:shipping_price_override` (owner, admin, manager y supervisor por defecto).
      // La tarifa automática no lo necesita.
      if (createPosPaymentDto.manual_shipping_price != null) {
        this.requireShippingPriceOverride(user);
      }

      // Insumo y Uso interno nunca se cobran, aunque el cliente los mande
      // (app vieja, llamada directa): 422 legible antes de abrir la venta.
      await assertSaleNatureLines(this.prisma, createPosPaymentDto.items);

      // The replay fingerprint includes currency; resolve the same server
      // default before checking a prior attempt and before the transaction.
      if (!createPosPaymentDto.currency) {
        createPosPaymentDto.currency =
          await this.settingsService.getStoreCurrency();
      }

      const replay = await this.findPosWalletAttemptReplay(ctxStoreId, createPosPaymentDto);
      if (replay) return replay;

      // E.5: a delivery intent must never fall through to the POS default
      // `direct_delivery`. Reject before the payment transaction so no order,
      // stock movement or charge can be born without a dispatch method.
      const hasShippingAddress =
        createPosPaymentDto.shipping_address_id != null ||
        createPosPaymentDto.shipping_address_snapshot != null;
      const deliveryIntent =
        createPosPaymentDto.delivery_type === 'home_delivery' ||
        (hasShippingAddress &&
          (createPosPaymentDto.delivery_type == null ||
            createPosPaymentDto.delivery_type === 'direct_delivery'));
      if (deliveryIntent && createPosPaymentDto.shipping_method_id == null) {
        throw new VendixHttpException(
          ErrorCodes.ORD_SHIP_REQUIRED_FOR_FLOW_001,
          'Selecciona un método de envío antes de guardar o cobrar esta venta.',
        );
      }

      const settings = await this.settingsService.getSettings();

      // QUI-1284 — vendedor de la venta. Siempre lo resuelve el servidor desde
      // el código: `seller_user_id` del navegador no atribuye nada.
      const sellerPolicy = readSellerCodePolicy(settings);
      const existingSellerOrder = sellerPolicy.enabled
        ? await this.findPosSaleOrderSeller(createPosPaymentDto, ctxStoreId)
        : null;
      const replacedSellerId = await inheritedSellerId(this.prisma, {
        storeId: ctxStoreId,
        policy: sellerPolicy,
        replaced: await this.loadReplacedSale(createPosPaymentDto, ctxStoreId, user),
        existingOrder: existingSellerOrder,
      });
      createPosPaymentDto.resolved_seller_user_id = await resolvePosSellerUserId(
        this.prisma,
        {
          storeId: ctxStoreId,
          // La exigencia es para ventas nuevas del POS: una orden ya guardada
          // sin vendedor (p. ej. de la tienda en línea) no se bloquea.
          policy: {
            ...sellerPolicy,
            required:
              sellerPolicy.required &&
              replacedSellerId == null &&
              (createPosPaymentDto.order_id == null ||
                createPosPaymentDto.table_session_id != null ||
                createPosPaymentDto.table_id != null),
          },
          sellerCode: createPosPaymentDto.seller_code,
          existingOrder: existingSellerOrder,
          isDraft: createPosPaymentDto.is_draft === true,
        },
      );
      createPosPaymentDto.resolved_seller_user_id =
        replacedSellerId ?? createPosPaymentDto.resolved_seller_user_id;

      // ----------------------------------------------------------------
      // CP-POS-CREAR-EDITAR-COBRAR-001 — B.2 draft/payment invariant.
      //
      // `is_draft=true` significa "guardar la orden pendiente de cobro". Combinarlo
      // con `requires_payment=true` es contradictorio: si la intención es cobrar,
      // NO debe ser draft; si la intención es guardar, NO debe procesar pago.
      // Se valida ANTES de la `$transaction` para no tomar numeración ni abrir
      // un cupón/COGS/inventario/pago que luego haya que revertir.
      // ----------------------------------------------------------------
      if (
        createPosPaymentDto.is_draft === true &&
        createPosPaymentDto.requires_payment === true
      ) {
        throw new VendixHttpException(
          ErrorCodes.POS_DRAFT_REQUIRES_PAYMENT_001,
          'A draft (is_draft=true) cannot be combined with requires_payment=true; save the order first, then charge it via flow/pay',
        );
      }

      // S7 (abono general): `is_partial_payment` solo aplica a una venta de
      // contado que se cobra ahora. Un borrador no recibe dinero y una venta a
      // crédito (`requires_payment=false`) ya tiene su propio saldo (CxC):
      // se rechazan antes de abrir la `$transaction`. El resto de condiciones
      // (mesa, retención, serializados) depende de la orden ya calculada y se
      // valida dentro de ella (`resolvePosPartialPlan`).
      if (
        createPosPaymentDto.is_partial_payment === true &&
        (createPosPaymentDto.is_draft === true ||
          createPosPaymentDto.requires_payment === false)
      ) {
        throw new VendixHttpException(
          ErrorCodes.POS_PARTIAL_NOT_ALLOWED_001,
          undefined,
          {
            reason:
              createPosPaymentDto.is_draft === true ? 'draft' : 'credit_sale',
          },
        );
      }

      // Gate único de caja (`assertSessionForSales`): guardar un borrador no
      // recibe dinero y no exige caja; ventas, crédito y envío sí. Corre
      // DESPUÉS del invariante B.2 a propósito: un payload contradictorio
      // (`is_draft + requires_payment`) es un bug del cliente y responde
      // POS_DRAFT_REQUIRES_PAYMENT_001 tenga o no caja el operador.
      const isPureDraft =
        createPosPaymentDto.is_draft === true &&
        createPosPaymentDto.requires_payment !== true;
      if (!isPureDraft) {
        await this.sessionsService.assertSessionForSales(user.id, settings);
      }

      // ----------------------------------------------------------------
      // CP-POS-CREAR-EDITAR-COBRAR-001 — B.1 customer gate.
      //
      // Política canónica: `settings.checkout.require_customer_data=true` (default).
      // Una orden POS sin cliente queda huérfana y no se puede cobrar, facturar ni
      // atender soporte. La validación corre en backend, ANTES de abrir la
      // `$transaction`, para no escribir pagos / cupones / eventos / COGS / inventario
      // / invoice sobre una orden sin identificar.
      //
      // El default seguro es TRUE: si la rama `checkout` no existe en settings
      // (settings legacy, JSON parcial), se trata como `require_customer_data=true`
      // y se exige cliente. Sólo se omite el gate cuando el flag es EXPLÍCITAMENTE
      // `false`, política opt-in del comerciante.
      //
      // Escape hatch POS-side: cuando `settings.pos.allow_anonymous_sales=true`
      // (flag operativo del cajero, distinto de `checkout.require_customer_data`
      // que gobierna la facturación electrónica), el operador puede hacer ventas
      // sin cliente desde el POS. El cashier decide desde el modal de selección
      // de cliente (Venta Anónima vs. Con Cliente); el frontend clona el cart
      // sin `customer_id` cuando selecciona anónimo. Sólo aplica a POS; el
      // ecommerce mantiene `checkout.require_customer_data` como autoridad.
      //
      // Cuando hay `customer_id`, se valida que el cliente pertenezca a la tienda
      // del contexto vía `store_users` (manual scope — el getter `users` del
      // `StorePrismaService` devuelve el `baseClient` sin scope; el join se hace
      // por la tabla de membresía).
      // ----------------------------------------------------------------
      const checkoutSettings = (settings as any)?.checkout as
        | { require_customer_data?: boolean }
        | undefined;
      const requireCustomerData =
        checkoutSettings?.require_customer_data !== false;

      const posSettings = (settings as any)?.pos as
        | {
            allow_anonymous_sales?: boolean;
            allow_alias_sales?: boolean;
          }
        | undefined;
      const allowAnonymousSales = posSettings?.allow_anonymous_sales === true;
      // QUI-737 (B.4) — el alias es otra vía legítima de "sin cliente formal":
      // requiere el flag POS y un alias no vacío.
      const allowAliasSales = posSettings?.allow_alias_sales === true;
      const hasAlias = !!createPosPaymentDto.customer_alias;

      if (
        requireCustomerData &&
        !allowAnonymousSales &&
        !(allowAliasSales && hasAlias)
      ) {
        const customerId = createPosPaymentDto.customer_id;
        const customerIdInvalid =
          customerId === undefined ||
          customerId === null ||
          (typeof customerId === 'number' &&
            (!Number.isInteger(customerId) || customerId < 1));

        if (customerIdInvalid) {
          throw new VendixHttpException(
            ErrorCodes.POS_CUSTOMER_REQUIRED_001,
            'POS order requires a valid customer_id when checkout.require_customer_data is enabled',
            { reason: 'missing_or_invalid_customer_id' },
          );
        }

        // Scope-safe lookup: `users` no está scopeado por `StorePrismaService`
        // (su getter devuelve el `baseClient`); validamos la membresía con
        // `store_users.findFirst({ where: { store_id, user_id } })` antes de
        // aceptar el cliente en esta tienda.
        const membership = await this.prisma.store_users.findFirst({
          where: {
            store_id: createPosPaymentDto.store_id,
            user_id: customerId as number,
          },
          select: { user_id: true },
        });
        if (!membership) {
          throw new VendixHttpException(
            ErrorCodes.POS_CUSTOMER_REQUIRED_001,
            'POS customer does not belong to the current store',
            { reason: 'customer_store_mismatch' },
          );
        }
      }

      // QUI-1341 — venta a crédito que esta reemplaza, ya bloqueada en la transacción.
      let replacedSale: Awaited<ReturnType<CreditSaleReplacementService['lockInTx']>> | null = null;
      let emitSessionPaidAfterCommit: (() => void) | undefined;
      // QUI-540: `credit_sale.created` debe emitirse DESPUÉS del commit. El
      // listener de CxC (y el de asientos) leen la orden en otra conexión y
      // con READ COMMITTED no ven filas sin commitear: emitir dentro del
      // `$transaction` dejaba la CxC en `null` silencioso, sin log.
      let emitCreditSaleAfterCommit: (() => void) | undefined;
      // QUI-1089: reservas de la venta, anunciadas («Nueva Reserva») tras el commit.
      let createdLineBookingIds: number[] = [];
      // QUI-1193: station deposits collected with the sale, announced after the commit too.
      const lineDepositEvents: ServiceDepositReceivedEvent[] = [];
      // QUI-1160: the sale committed with nothing to charge (see `noChargeSale`).
      let committedNoChargeSale = false;
      // S7: the sale committed OPEN with a balance (abono). It is not a closed
      // sale: no `order.paid`, no fiscal emission (both happen when it settles).
      let committedPartialSale = false;
      // QUI-1488: la venta espera a que su transferencia llegue al banco.
      let committedAwaitingTransfer = false;
      const result = await this.prisma.$transaction((tx) => runStockBatch(tx, async () => {
        if (createPosPaymentDto.replaces_order_id != null) {
          replacedSale = await this.creditSaleReplacement!.lockInTx(tx, {
            orderId: createPosPaymentDto.replaces_order_id,
            storeId: ctxStoreId,
            customerId: createPosPaymentDto.customer_id,
          });
        }
        // QUI-1312 — orden desde una conversación: candado y repetidas.
        const chatOrigin = createPosPaymentDto.chat_origin;
        if (chatOrigin) await claimChatOrder(tx, ctxStoreId, chatOrigin);
        // 1. Create or update order. Backend recalculates promotions/coupon
        // server-side and returns the persistence-ready snapshots so this
        // function can write `order_promotions` + `coupon_uses` consistently.
        const orderCreation = (await this.createOrUpdateOrderFromPos(
          tx,
          createPosPaymentDto,
          user,
          lineDepositEvents,
        ))!;
        const order = orderCreation.order;
        // QUI-1492 — el premio se aparta antes de tocar cocina, inventario o dinero: de
        // dos cajas con el mismo premio, la segunda se detiene sin dejar nada guardado.
        const loyaltyCoupon =
          orderCreation.couponInfo?.loyalty_reward_id != null
            ? orderCreation.couponInfo
            : null;
        const holdLoyaltyReward = (settled: boolean) =>
          claimLoyaltyRewardInTx(tx, {
            coupon_id: loyaltyCoupon!.coupon_id!,
            order_id: order.id,
            user_id: user?.id ?? null,
            discount_gross: loyaltyCoupon!.discount_amount,
            settled,
          });
        if (loyaltyCoupon) {
          await holdLoyaltyReward(false);
        } else if (
          orderCreation.previousCouponId != null &&
          orderCreation.previousCouponId !== orderCreation.couponInfo?.coupon_id &&
          (await releaseLoyaltyRewardInTx(tx, { order_id: order.id })) > 0 &&
          orderCreation.tableSessionOrderId != null
        ) {
          await tx.orders.update({
            where: { id: order.id },
            data: {
              coupon_id: orderCreation.couponInfo?.coupon_id ?? null,
              coupon_code: orderCreation.couponInfo?.coupon_code ?? null,
            },
          });
        }
        if (replacedSale) {
          await this.creditSaleReplacement!.linkInTx(tx, replacedSale, order);
        }
        createdLineBookingIds =
          ('lineBookingIds' in orderCreation ? orderCreation.lineBookingIds : undefined) ?? [];
        // Flujos P1.3: a POS sale whose discount a flow governs is not saved
        // until its request is approved (409 while pending; the request
        // commits on its own). Once approved, the cashier repeats the same
        // sale and the approval is used once, in this transaction.
        await consumeApproval(
          tx,
          await this.enforcePosDiscountApproval(createPosPaymentDto, order),
        );
        // QUI-1357 — motivo, valor y persona de cada precio cambiado, en la
        // misma transacción (venta nueva, borrador cobrado o cuenta de mesa).
        await recordItemPriceOverrides(this.orderHistory, tx, {
          orderId: order.id,
          storeId: order.store_id,
          organizationId: order.stores?.organization_id ?? null,
          origin: 'pos',
          items: order.order_items,
        });
        if (chatOrigin) {
          if (!this.orderHistory) throw new VendixHttpException(ErrorCodes.CRM_CHAT_ORDER_004);
          await recordChatOrder(
            this.orderHistory,
            tx,
            {
              id: order.id,
              store_id: order.store_id,
              organization_id: order.stores?.organization_id ?? null,
            },
            chatOrigin,
          );
        }
        // Pedido programado: toma el cupo bajo el bloqueo de la tienda en la
        // misma transacción; franja llena o sin anticipación revierte la venta.
        if (createPosPaymentDto.schedule && !createPosPaymentDto.is_draft) {
          await this.scheduledOrdersService!.createForOrder(tx, {
            store_id: order.store_id,
            order_id: order.id,
            schedule: createPosPaymentDto.schedule,
            delivery_type: order.delivery_type,
            user_id: user?.id ?? null,
          });
        }
        // CASO 2 (suffered) — QUI-576 (decisión del dueño 1-dic-2026): un
        // cliente agente retenedor nos retiene IGUAL de contado que a crédito.
        // Se resuelve UNA vez, AQUÍ, antes de crear el pago, porque en el cobro
        // directo la retención reduce lo que se cobra (el POS cobra el neto) y
        // la ruta multimétodo valida los tramos contra ese neto. La comparten
        // `payment.received` y `credit_sale.created` (excluyentes). Los
        // borradores no son ventas: sin retención.
        // QUI-1343 — saldo de una mesa con pagos previos: solo se cobra eso.
        // Igual que un abono, no se combina con retención.
        const tableBalanceDue =
          ('tableBalanceDue' in orderCreation ? orderCreation.tableBalanceDue : null) ?? null;
        const wh: WithholdingResolution =
          createPosPaymentDto.is_draft || tableBalanceDue != null
            ? { lines: [], uvt_value_used: 0, counterparty_type: null }
            : await this.resolvePosSufferedWithholding(
                tx,
                order,
                createPosPaymentDto,
              );

        // PR #840: dine_in (table consumption) keeps direct_delivery handover
        // semantics — goods leave our hands at charge (stock commit + COGS).
        // Only the label changed; every predicate below must treat both alike.
        const isImmediateHandover =
          order.delivery_type === 'direct_delivery' || order.delivery_type === 'dine_in';
        // E.1: the persisted order lines (including adopted drafts) determine
        // whether immediate POS delivery requires serial confirmation.
        const hasSerialized = orderCreation.hasSerialized;
        const immediateSerialized = hasSerialized && isImmediateHandover &&
          !createPosPaymentDto.is_draft;
        // Cobro multimétodo: el total a cobrar ya es final (la orden se creó o
        // adoptó arriba con mesa, promociones y cupón), así que la ruta puede
        // rechazar los tramos inválidos aquí, antes del auto-fire de cocina y
        // del inventario.
        // QUI-576: con `collect_net_of_withholding` los tramos de un
        // multimétodo (siempre métodos directos) suman el NETO a cobrar =
        // total − retención sufrida. Sin la bandera, el bruto (histórico).
        // QUI-1160 (PR #1683 P1-2): a sale with nothing of value («Sin costo»
        // services at $0, no discount) has nothing to charge. It finishes
        // without a payment method and leaves no $0 `payments` row. A 100 %
        // coupon is not valueless: it keeps its $0 payment, which carries the
        // discount entry. A table bill keeps the method (its session closes
        // through the payment projection).
        const noChargeSale =
          !!createPosPaymentDto.requires_payment &&
          !createPosPaymentDto.is_draft &&
          createPosPaymentDto.store_payment_method_id == null &&
          !(Array.isArray(createPosPaymentDto.payments) &&
            createPosPaymentDto.payments.length > 0) &&
          orderCreation.tableSessionOrderId == null &&
          isValuelessOrder(order);
        committedNoChargeSale = noChargeSale;
        const directPayable = tableBalanceDue ?? this.resolveDirectPayable(
          this.roundMoney(
            Number(
              order?.grand_total ??
                order?.total_amount ??
                createPosPaymentDto.total_amount ??
                0,
            ),
          ),
          wh.lines,
          createPosPaymentDto.collect_net_of_withholding === true,
        ).payable;
        // S7 (abono general): `null` for every sale that is not a deliberate
        // partial payment, so the rest of the flow is the historical one.
        const partialPlan = noChargeSale
          ? null
          : this.resolvePosPartialPlan(createPosPaymentDto, directPayable, {
              hasWithholding: wh.lines.length > 0,
              isTableBill: orderCreation.tableSessionOrderId != null,
              isImmediateSerialized: immediateSerialized,
            });
        committedPartialSale = partialPlan != null;
        let awaitTransfer = false;
        // The charge DTO: the partial plan turns a scalar charge into one leg,
        // so the single multi-tender path persists it (leg = paid amount).
        const chargeDto =
          partialPlan?.dto ??
          (tableBalanceDue != null
            ? this.toTableBalanceDto(createPosPaymentDto, tableBalanceDue)
            : createPosPaymentDto);
        const paymentRoute = noChargeSale
          ? { isDigitalPayment: false, isOnDelivery: false }
          : await this.resolvePosPaymentRoute(
              tx,
              chargeDto,
              partialPlan ? partialPlan.paid : directPayable,
            );
        // QUI-1341 — un cobro en línea puede no entrar nunca, y la venta anterior ya
        // estaría cancelada. Contra entrega sí se acepta: la venta nueva queda en
        // firme y su saldo se cobra al entregar.
        if (replacedSale && paymentRoute.isDigitalPayment) {
          throw new VendixHttpException(ErrorCodes.ORD_REPLACE_SALE_001);
        }
        // QUI-1488 — «Esperar la confirmación»: la transferencia nace pendiente y la
        // venta espera a que Pagos la verifique. Un abono ya deja la venta abierta, y
        // con retención o una venta que reemplaza a otra se cobra y se verifica después.
        // Si el comensal ya dejó un pago por confirmar, cobrar la mesa lo reemplaza: con
        // los dos pendientes no se podría verificar ninguno.
        // QUI-1528 — un cobro de $0 (cupón del 100 %) no trae transferencia que esperar.
        awaitTransfer =
          directPayable > 0 &&
          !partialPlan &&
          !noChargeSale &&
          !!createPosPaymentDto.requires_payment &&
          !createPosPaymentDto.is_draft &&
          !paymentRoute.isDigitalPayment &&
          !paymentRoute.isOnDelivery &&
          wh.lines.length === 0 &&
          !replacedSale &&
          !('tableHasDinerPayment' in orderCreation && orderCreation.tableHasDinerPayment) &&
          resolveTransferVerification((settings as any)?.transfer_verification).on_charge === 'wait' &&
          (await this.chargesOneTransfer(tx, chargeDto));
        if (awaitTransfer) committedPartialSale = true;
        committedAwaitingTransfer = awaitTransfer;
        if (immediateSerialized) {
          if (!createPosPaymentDto.requires_payment || paymentRoute.isDigitalPayment || paymentRoute.isOnDelivery || awaitTransfer) {
            throw new VendixHttpException(
              ErrorCodes.SERIAL_REQUIRED_001,
              awaitTransfer
                ? 'Tu tienda espera a que la transferencia llegue al banco, y un producto con serial para llevar se entrega al cobrarlo. Cobra con otro medio.'
                : 'Los productos serializados para llevar requieren cobro inmediato en caja y seriales confirmados.',
            );
          }
          await this.assertImmediatePosSerials(tx, order, createPosPaymentDto.items ?? []);
        }

        // Sin frontera 5 UVT aquí: decisión de negocio, la venta POS nunca se bloquea; el adquiriente y la factura se completan después.

        // Plan KDS fire-flows (B5): the auto-fire result captured inside
        // the larger payment $transaction. Defaults to null when the store
        // is not a restaurant OR when the order has nothing `prepared` to
        // fire. After commit the helper `emitKitchenFiredAfterCommit` is
        // called from outside the transaction so the kitchen.fired event
        // + SSE push are NEVER fired before the database commits.
        let kitchenFireResult:
          | {
              ticketId: number;
              firedItemSnapshots: Array<{
                orderItemId: number;
                productId: number;
                productName: string;
                quantity: number;
              }>;
              cogsTotal: number;
              consumedLineCount: number;
            }
          | null = null;

        // Plan KDS fire-flows (B6): when the payment closed out a table
        // session, the auto-fire already ran INSIDE
        // `applyPosPaymentToTableSession` (so it is atomic with the
        // session close). Adopt its result here so the response, the
        // `hasKitchenItems` discriminator, and the post-commit
        // `kitchen.fired` emission all behave exactly like the fresh-sale
        // B5 path. The B5 auto-fire block further below becomes a no-op
        // for these items (their `inventory_consumed_at_fire` flag is now
        // true).
        if (orderCreation.kitchenFire) {
          kitchenFireResult = orderCreation.kitchenFire;
        }

        // Restaurant POS — detect whether this order has at least one kitchen
        // ticket actually fired to the KDS. `skipKds` lines never create a
        // ticket, so this discriminator ("esperar cocina") is true only when
        // real prepared items were sent to the kitchen. Scoped by the same
        // transaction client (kitchen_tickets is store-scoped); we also
        // exclude cancelled tickets. When true, the payment leaves the order
        // in `processing` instead of `finished`.
        // Plan KDS fire-flows (B5): the `hasKitchenItems` flag decides
        // whether the order stays in `processing` (kitchen is working
        // on it) or moves to `finished` (kitchen is not in the loop).
        // We start by reading pre-existing tickets (manual fire) and
        // upgrade the flag to `true` after the auto-fire block below
        // runs (which may create new tickets). The `let` binding is
        // required because the auto-fire runs later in the same
        // closure.
        const orderKitchenTickets = await tx.kitchen_tickets.findMany({
          // QUI-1507 — una hoja sin platos no deja la venta esperando cocina.
          where: { order_id: order.id, status: { not: 'cancelled' }, items: { some: {} } },
          select: { id: true },
        });
        let hasKitchenItems = (orderKitchenTickets?.length ?? 0) > 0;

        const promotionsSnapshot: OrderPromotionSnapshot[] =
          orderCreation.promotionsSnapshot ?? [];
        const appliedPromotionDetails =
          orderCreation.appliedPromotions ?? [];
        const couponInfo: PosCouponInfo = orderCreation.couponInfo ?? {
          coupon_id: null as number | null,
          coupon_code: null as string | null,
          discount_amount: 0,
        };

        // A saved draft promises stock just like an open table. Reserve on
        // entry so a second cashier cannot sell the same units before this
        // draft reaches flow/pay. Payment will only top up a missing delta.

        // 1.5. BLOCKING stock validation using stock_levels (source of truth)
        // Validate ALL items before any reservation occurs.
        // docs/plans/no-overselling-stock-guard-plan.md step 9: oversell is
        // NOT controlled by the public POS payload (still true) — it is the
        // per-store "Permitir sobreventa" switch, resolved server-side from
        // `store_settings.inventory.allow_negative_stock` for THIS order's
        // store, inside the same tx that reserves/commits stock.
        const inventoryPolicy = await this.stockValidatorService.resolveInventoryPolicy(
          order.store_id,
          tx,
        );
        const allowOversell = inventoryPolicy.allowOversell === true;
        // Additive to the response (2030+): only present when a shortfall was
        // accepted under the oversell switch, never as an empty array.
        const stockWarnings: InsufficientStockItem[] = [];

        // no-overselling-stock-guard plan, Step 4 (POS): a prepared dish
        // that is about to be fired to the kitchen (skip_kds=false, restaurant
        // store) is NOT validated against its OWN stock row here — the thing
        // that can run out is its ingredients, and those are validated at
        // fire time (`KitchenFireService.fireOrderItemsInTx`, invoked further
        // below in this SAME transaction, still before any payment row is
        // created). Only skip_kds=true lines (and non-restaurant /
        // non-prepared products) consume their own stock, so only those are
        // checked here. `order.stores` is a full include (see
        // `createOrUpdateOrderFromPos`), so `industries` is already loaded —
        // no extra query needed inside this transactional window.
        const restaurantMode = storeIsRestaurant(order.stores?.industries);

        // `track_inventory` es el mismo valor para los dos bucles de stock y
        // para toda la transacción, así que consultarlo por ítem —dos veces por
        // ítem, una en cada bucle— no aportaba aislamiento, solo latencia
        // dentro de la ventana transaccional (causa medida del P2028). Un
        // prefetch único, siguiendo el patrón batch de
        // `resolveTierSnapshotsForItems`.
        // `track_inventory` es `Boolean @default(true)` no nulable en el schema.
        type StockProductRow = {
          id: number;
          track_inventory: boolean;
          name: string;
          product_type: string | null;
          is_combo?: boolean | null;
        };
        const stockProductIds = Array.from(
          new Set(
            (order.order_items as Array<{ product_id?: number | null }>)
              .map((orderItem) => orderItem.product_id)
              .filter((id): id is number => !!id),
          ),
        );
        stockBatchOf(tx)?.hint(order.order_items);
        const stockProductById = new Map<number, StockProductRow>(
          (stockProductIds.length
            ? await tx.products.findMany({
                where: { id: { in: stockProductIds } },
                select: {
                  id: true,
                  track_inventory: true,
                  name: true,
                  product_type: true,
                  is_combo: true,
                },
              })
            : []
          ).map((row: StockProductRow): [number, StockProductRow] => [
            row.id,
            row,
          ]),
        );
        const stockVariantIds = Array.from(new Set(order.order_items
          .map((item) => item.product_variant_id)
          .filter((id): id is number => id != null)));
        const stockVariantById = new Map(
          (stockVariantIds.length > 0
            ? await tx.product_variants.findMany({
                where: { id: { in: stockVariantIds } },
                select: { id: true, track_inventory_override: true },
              })
            : []).map((row) => [row.id, row.track_inventory_override]),
        );

        // A line is exempt from ITS OWN stock check when it is a prepared
        // dish headed to the kitchen — see comment above `restaurantMode`.
        const isFiredToKitchenLine = (item: {
          product_id?: number | null;
          skip_kds?: boolean | null;
        }): boolean => {
          if (!item.product_id) return false;
          const product = stockProductById.get(item.product_id);
          return (
            restaurantMode &&
            product?.product_type === 'prepared' &&
            item.skip_kds !== true
          );
        };

        // BUG 1 (no-overselling-stock-guard-plan.md, 2026-09-26): a table
        // order that had one item delivered (`deliverOrderItem` → its stock
        // is already consumed via `OrderStockCommitService.commitOrderLines`
        // and the reservation that covered it is gone — consumed, not
        // active) or cancelled (`cancelOrderItem` — its reservation was
        // released, nothing to claim) has NOTHING left to demand when the
        // table pays. Re-demanding it here double-counted stock that either
        // already left (delivered) or was never going to be sold
        // (cancelled), and could 409 a payment even when the real shortfall
        // is zero.
        const isAlreadySettledLine = (item: {
          inventory_committed?: boolean | null;
          cancelled_at?: Date | string | null;
        }): boolean =>
          item.inventory_committed === true || item.cancelled_at != null;

        // no-overselling-stock-guard plan, Step 4: lines of the SAME
        // product+variant are summed before comparing against available
        // stock (`StockValidatorService.assertLinesAvailable`) — two lines
        // of 6 units each against a stock of 10 now block (12 > 10) instead
        // of each passing individually against the same 10.
        const stockDemandLines: StockDemandLine[] = [];
        // QUI-432: outside restaurants a combo deducts the products it
        // includes at commit; demand THOSE here so a short component blocks
        // (or warns, with oversell) before the payment, naming the product.
        const comboLeavesById = restaurantMode
          ? new Map<number, ComboLeaf[]>()
          : await loadComboLeaves(
              tx,
              order.store_id,
              stockProductIds.filter(
                (id) => stockProductById.get(id)?.is_combo === true,
              ),
            );
        for (const item of order.order_items as Array<{
          product_id?: number | null;
          product_variant_id?: number | null;
          quantity: number;
          stock_units_consumed?: number | null;
          skip_kds?: boolean | null;
          fulfillment_destination?: string | null;
          inventory_committed?: boolean | null;
          cancelled_at?: Date | string | null;
        }>) {
          if (!item.product_id) continue;
          // QUI-999: a `production` line never touches its own stock; the
          // production order moves it.
          if (!lineConsumesOwnStock(item)) continue;
          if (isFiredToKitchenLine(item)) continue;
          if (isAlreadySettledLine(item)) continue;

          const product = stockProductById.get(item.product_id);

          // Misma fórmula que el commit de inventario
          // (`stock_units_consumed ?? quantity`): validar una cosa y descontar
          // otra dejaba pasar o bloquear ventas por el número equivocado.
          const requiredStock = resolveCommittedStockUnits(item);

          const comboLeaves = comboLeavesById.get(item.product_id);
          if (comboLeaves) {
            for (const leaf of comboLeaves) {
              if (!leaf.track_inventory) continue;
              stockDemandLines.push({
                product_id: leaf.product_id,
                quantity: Math.ceil(leaf.quantity * requiredStock - 1e-9),
                product_name: leaf.name,
              });
            }
            continue;
          }

          stockDemandLines.push({
            product_id: item.product_id,
            product_variant_id: item.product_variant_id ?? undefined,
            quantity: requiredStock,
            product_name: product?.name,
          });
        }

        // BLOCK (default, allowOversell=false): throw before any
        // payment/reservation happens, naming every product that cannot
        // cover the summed demand. WARN (allowOversell=true): the validator
        // logs and returns the shortfall instead of throwing — collected
        // below as `stock_warnings`, additive to the response.
        if (stockDemandLines.length > 0) {
          const shortages = await this.stockValidatorService.assertLinesAvailable(
            stockDemandLines,
            { orderId: order.id, tx, allowOversell },
          );
          if (shortages.length > 0) stockWarnings.push(...shortages);
        }

        // QUI-559: no "default location" fallback here any more. Picking an
        // arbitrary location when the product had no row there is what let a
        // reservation land somewhere the commit would not draw from. The
        // allocator resolves the real sellable locations; if none covers the
        // line, that is a stock error, not a location-resolution problem.
        const demandByIdentity = new Map<string, number>();
        for (const line of stockDemandLines) {
          const key = `${line.product_id}:${line.product_variant_id ?? 'base'}`;
          demandByIdentity.set(key, (demandByIdentity.get(key) ?? 0) + line.quantity);
        }
        // Lo que la orden ya tenía apartado. Cada producto se aparta una sola vez
        // en el ciclo, así que leerlo todo antes da lo mismo que línea por línea.
        // Una orden que nació en esta transacción no tiene nada apartado.
        const reservedByIdentity = new Map<string, number>();
        const ownReservations = orderCreation.created || demandByIdentity.size === 0
          ? []
          : await tx.stock_reservations.findMany({
              where: {
                reserved_for_type: 'order',
                reserved_for_id: order.id,
                status: 'active',
              },
              select: { product_id: true, product_variant_id: true, quantity: true },
            });
        for (const row of ownReservations) {
          const key = `${row.product_id}:${row.product_variant_id ?? 'base'}`;
          reservedByIdentity.set(
            key,
            (reservedByIdentity.get(key) ?? 0) + Number(row.quantity ?? 0),
          );
        }
        const processedIdentities = new Set<string>();
        for (const item of order.order_items) {
          if (!item.product_id) continue;

          const product = stockProductById.get(item.product_id);
          if (!product || product.product_type === 'service') continue;
          const effectiveTracking = item.product_variant_id != null
            ? (stockVariantById.get(item.product_variant_id) ?? product.track_inventory)
            : product.track_inventory;
          if (!effectiveTracking) continue;
          // Same exemption as §1.5 above: a prepared dish fired to the
          // kitchen reserves nothing against its OWN stock row — only its
          // ingredients move, at fire time.
          // QUI-999: a `production` line never touches its own stock; the
          // production order moves it.
          if (!lineConsumesOwnStock(item)) continue;
          if (isFiredToKitchenLine(item)) continue;
          // BUG 1 — same exclusion as the demand loop above: a delivered or
          // cancelled line has nothing left to reserve (`demandByIdentity`
          // would already be 0 for it, but skipping here avoids a wasted
          // `stock_reservations.aggregate` query per settled line).
          if (isAlreadySettledLine(item)) continue;
          const identity = `${item.product_id}:${item.product_variant_id ?? 'base'}`;
          if (processedIdentities.has(identity)) continue;
          processedIdentities.add(identity);

          const unitsToReserve = Math.max(
            0,
            (demandByIdentity.get(identity) ?? 0) -
              (reservedByIdentity.get(identity) ?? 0),
          );
          if (unitsToReserve === 0) continue;
          // A failed reservation is never optional: otherwise the draft or payment
          // survives without the stock it promised. The error undoes the whole sale.
          // Multi-tarifa (Fase 5.5): si el item persistió stock_units_consumed
          // (>0), pasarlo como override al reservador para descontar la
          // cantidad real de unidades de stock (empaque por tarifa, cuando el
          // packSize resuelto de la tarifa/override es > 1).
          // QUI-559: reserve ACROSS the store's sellable locations instead of
          // picking the single one with the highest availability. The
          // validation above approved an aggregate total; reserving from one
          // location could only ever cover part of it, and the delivery
          // commit then refused the sale with INV_STOCK_002 ("disponible 8,
          // requerido 10") even though the 10 units existed and were
          // sellable — merely split between two warehouses.
          const allocation =
            await this.sellableStockAllocator.allocateForLine(
              order.store_id,
              item.product_id,
              item.product_variant_id || undefined,
              unitsToReserve,
              [],
              tx,
              { orderId: order.id },
            );

          let reserveSlices = allocation.slices;
          if (allocation.shortfall > 0) {
            if (!allowOversell) {
              // §1.5 already proved the sellable set covers this line, so a gap
              // here means another sale took the units in between. That is a
              // real, user-facing condition — not an infrastructure hiccup — so
              // it aborts the payment instead of leaving the order partially
              // reserved and failing later at the delivery commit.
              throw new VendixHttpException(
                ErrorCodes.INV_STOCK_INSUFFICIENT_LINES,
                `Stock insuficiente para ${product.name}: requiere ${unitsToReserve} unidades, disponible ${allocation.available}.`,
                { items: [{
                  product_id: item.product_id,
                  product_variant_id: item.product_variant_id ?? null,
                  product_name: product.name,
                  kind: 'product',
                  requested: unitsToReserve,
                  available: allocation.available,
                }] },
              );
            }
            // "Permitir sobreventa" ON (step 9): reserve the FULL
            // `unitsToReserve` anyway — the uncovered remainder lands on
            // the largest sellable location (or the store's default one)
            // via `allow_negative_available`, letting `quantity_available`
            // go negative instead of blocking the sale.
            this.logger.warn(
              `Sobreventa permitida en POS — ${product.name}: requiere ${unitsToReserve}, disponible ${allocation.available}.`,
            );
            stockWarnings.push({
              product_id: item.product_id,
              product_variant_id: item.product_variant_id ?? null,
              product_name: product.name,
              kind: 'product',
              requested: unitsToReserve,
              available: allocation.available,
            });
            const fallbackLocationId =
              allocation.slices[0]?.location_id ??
              allocation.restricted_location_ids?.[0] ??
              (await this.stockLevelManager.getDefaultLocationForProduct(
                item.product_id,
                item.product_variant_id ?? undefined,
                tx,
              ));
            reserveSlices = this.sellableStockAllocator.absorbShortfall(
              allocation,
              fallbackLocationId,
            );
          }

          if (!reserveSlices.length) {
            // Nothing to reserve (a zero-unit line).
            continue;
          }

          for (const slice of reserveSlices) {
            await this.stockLevelManager.reserveStock(
              item.product_id,
              item.product_variant_id || undefined,
              slice.location_id,
              slice.quantity,
              'order',
              order.id,
              user?.id,
              !allowOversell, // Strict floor also protects races after the aggregate check.
              tx,
              undefined, // expires_at
              false, // skip_reservation
              // The slice quantity IS the real stock-unit count: the pack
              // multiplier was already applied when computing unitsToReserve.
              slice.quantity,
              allowOversell, // allow_negative_available (step 9)
            );
          }
        }

        // 1.6. Persist promotions from the server-recalculated snapshot.
        // Backend already validated each promotion via `quoteDiscounts` and
        // the `order_promotions_snapshot` array contains one entry per
        // applied promotion (manual + auto). Inserting from the snapshot
        // guarantees `order_promotions.discount_amount` matches the
        // `orders.discount_amount` totals computed earlier.
        if (createPosPaymentDto.order_id != null) {
          await releaseRemovedCodePromotions(tx, order.id, createPosPaymentDto);
        }
        for (const promo of promotionsSnapshot) {
          try {
            await this.promotionEngine.applyPromotion(
              order.id,
              promo.promotion_id,
              promo.discount_amount,
              createPosPaymentDto.customer_id ?? null,
              tx,
            );
          } catch (e) {
            this.logger.warn(
              `[POS] Failed to persist order_promotion for promotion_id=${promo.promotion_id}: ${(e as Error).message}`,
            );
          }
        }

        // ----------------------------------------------------------------
        // Plan KDS fire-flows (B5): auto-fire `prepared` items to the kitchen
        // for restaurant stores, INSIDE the payment $transaction so the
        // `inventory_consumed_at_fire` flag flip + the per-leaf stock
        // consumption + the kitchen_ticket create are atomic with the order
        // write. After commit, the `kitchen.fired` event + SSE push run from
        // outside the transaction (anti-pattern: do not emit before commit).
        //
        // Gating: only restaurant stores. Non-restaurant stores keep the
        // existing `updateInventoryFromOrder` path which moves stock as
        // `sales` movement at payment (no COGS recognition split).
        //
        // skip_kds lines: NEVER fired. They are routed through
        // `updateInventoryFromOrder` (the existing guard
        // `inventory_consumed_at_fire` is FALSE for them so the sale
        // movement runs). Their own stock is consumed at payment.
        //
        // home_delivery / credit sale: we still fire here. Fire is
        // independent of delivery; the kitchen must receive the order when
        // it is paid, regardless of whether the customer is in-store or
        // waiting at home. The state machine (processing vs finished) is
        // handled by `updateOrderPaymentStatus` based on
        // `hasKitchenItems`.
        //
        // La condicion es `!is_draft`, NO `requires_payment`: una venta a
        // credito (fiado / cuotas) manda `requires_payment=false` y su
        // `payment_form` queda en '2'. Exigir `requires_payment` dejaba al
        // domicilio fiado de un restaurante SIN comanda en el KDS — la orden
        // existia, el cliente esperaba, y la cocina nunca se enteraba. Las
        // tres ramas de `updateOrderPaymentStatus` (contado, digital,
        // credito) excluyen igualmente el borrador, asi que esta condicion es
        // exactamente la misma que decide el estado de la orden.
        // ----------------------------------------------------------------
        if (!createPosPaymentDto.is_draft) {
          // S12: la industria se lee una vez por venta (memo por tx); el
          // store_id de la orden es el mismo que el del cobro.
          if (await this.isRestaurantStore(tx, order.store_id)) {
            // Collect candidate order_item_ids: all `prepared` items
            // with skip_kds=false. Persisted items already carry the
            // product_type via the products relation; we re-load the
            // items with their product_type to be safe.
            const fireableItems = await tx.order_items.findMany({
              where: {
                order_id: order.id,
                skip_kds: false,
                product_id: { not: null },
                inventory_consumed_at_fire: false,
                products: { product_type: 'prepared' },
                // QUI-989 — un pedido programado no va a cocina ni gasta la
                // receta al cobrar: se envía desde la agenda (send-to-kitchen)
                // el día del pedido.
                orders: { fulfillment_schedule: { is: null } },
                // [resid-fiscal] — No re-disparar ítems cancelados (D2). Si
                // entra al fire, KDS recibe un plato fantasma que el cliente
                // no pidió y el cocinero cobraría como desperdicio.
                cancelled_at: null,
              },
              select: { id: true, product_id: true },
            });
            const candidateIds = fireableItems.map((i) => i.id);
            if (candidateIds.length > 0) {
              // prepareFireContext uses the scoped prisma client (this
              // service's `prisma` field), reads recipes + BOM + default
              // locations OUTSIDE this $transaction. Safe because they
              // are catalog reads (no race with the fire write).
              // Plan KDS fire-flows (B5): pass the caller's `tx` so
              // the catalog reads (recipes, BOM, locations) happen
              // on the SAME connection as the order write. Without
              // this, prepareFireContext would use a separate
              // connection that cannot see the just-inserted
              // order_items and KITCHEN_FIRE_ORDER_NOT_FOUND would
              // bubble up to the POS.
              const ctx = await this.kitchenFireService.prepareFireContext(
                order.id,
                candidateIds,
                tx,
              );
              if (ctx && ctx.firedItemIds.length > 0) {
                // store_id is narrowed to non-null in
                // `createOrUpdateOrderFromPos` (throws on null at line
                // ~2384). Re-assert locally so TS is happy.
                if (createPosPaymentDto.store_id == null) {
                  throw new VendixHttpException(
                    ErrorCodes.STORE_CONTEXT_001,
                  );
                }
                kitchenFireResult =
                  await this.kitchenFireService.fireOrderItemsInTx(
                    tx,
                    createPosPaymentDto.store_id,
                    ctx,
                  );
              }
            } else {
              // QUI-989 — los platos de un pedido programado no van a cocina
              // al cobrar: esperan "Enviar a cocina" desde la agenda. Cobrado
              // con la cocina pendiente, el pedido debe quedar `processing`
              // en vez de cerrarse ahora: un pedido `finished` es terminal y
              // el envío manual posterior se rechazaría
              // (KITCHEN_FIRE_NOT_ELIGIBLE_001). Sin platos de cocina, el
              // pedido programado se cierra al cobrar como antes. Cuenta las
              // mismas líneas que la agenda envía a cocina: los platos
              // producidos en lote nunca pasan por ahí y dejarían el pedido
              // abierto para siempre.
              const pendingScheduledKitchenLines = await tx.order_items.count(
                {
                  where: {
                    AND: [
                      kitchenPendingItemsWhere(order.id, order.store_id),
                      { orders: { fulfillment_schedule: { isNot: null } } },
                    ],
                  },
                },
              );
              // QUI-1278 — un pedido programado con productos de entrega por
              // KDS también espera la agenda: no se cierra al cobrar.
              const pendingScheduledDeliveryLines =
                pendingScheduledKitchenLines > 0
                  ? 0
                  : (
                      await this.kitchenFireService.sendDeliveryLinesInTx(
                        tx,
                        order.store_id,
                        order.id,
                        { allowScheduled: true, onlyScheduled: true, dryRun: true },
                      )
                    ).orderItemIds.length;
              if (
                pendingScheduledKitchenLines > 0 ||
                pendingScheduledDeliveryLines > 0
              ) {
                hasKitchenItems = true;
              }
            }
          }
        }

        // Plan KDS fire-flows (B5): if the auto-fire created a new
        // kitchen ticket, the order must stay in `processing` (the
        // kitchen is now working on it). Flip the flag so the
        // downstream `updateOrderPaymentStatus` call picks the right
        // branch.
        if (kitchenFireResult !== null) {
          hasKitchenItems = true;
        }

        // QUI-1278 — productos que no se preparan con entrega por KDS (agua,
        // gaseosa): llegan a su estación como «Por entregar» y la orden pagada
        // queda abierta hasta entregarlos, igual que un plato. Con platos, el
        // fire de arriba ya los envió en su mismo ticket; sin platos se envían
        // aquí. No toca inventario. Un pedido programado espera la agenda.
        let kdsDeliveryTicketIds: number[] = [];
        // QUI-1507 — cuántos productos salieron en la hoja sin prepararse.
        let paperItemCount = 0;
        if (
          !createPosPaymentDto.is_draft &&
          kitchenFireResult === null &&
          (await this.isRestaurantStore(tx, order.store_id))
        ) {
          const delivery = await this.kitchenFireService.sendDeliveryLinesInTx(
            tx,
            order.store_id,
            order.id,
            { paper: true },
          );
          kdsDeliveryTicketIds = delivery.createdTicketIds;
          paperItemCount = delivery.paperItemIds?.length ?? 0;
          if (delivery.orderItemIds.length > 0) {
            hasKitchenItems = true;
          }
        }

        let inventoryCost = 0;

        // The paid sale is not closed at the till when its delivery is deferred
        // to a later stage: home delivery, a serialized line recorded in a
        // dispatch note, or a live line sent to Production (S22: it stays open
        // until the delivery is confirmed). Only `updateOrderPaymentStatus`
        // reads this; the stock commit timing (`isDirectDeliveryFinished`) is
        // independent, and `commitOrderDelivery` skips a production line until
        // its production order completes.
        const hasLiveProductionLines = (
          (order.order_items ?? []) as Array<{
            fulfillment_destination?: string | null;
            cancelled_at?: Date | string | null;
          }>
        ).some(
          (item) =>
            item.fulfillment_destination === 'production' &&
            item.cancelled_at == null,
        );
        const deferToFulfillment =
          order.delivery_type === 'home_delivery' ||
          (hasSerialized && !isImmediateHandover) ||
          hasLiveProductionLines;

        // 2. Process payment if required
        let payment: any = null;
        let paidSessionId: number | null = null;
        const { isDigitalPayment, isOnDelivery } = paymentRoute;

        if (noChargeSale) {
          // QUI-1160: nothing to charge, so no payment row; the order is paid
          // in full and follows the same state path as a cash sale.
          await this.updateOrderPaymentStatus(
            tx,
            order.id,
            'succeeded',
            deferToFulfillment,
            hasKitchenItems,
            {
              fromState: order.state,
              storeId: order.store_id,
              organizationId: order.stores?.organization_id,
            },
          );
        } else if (createPosPaymentDto.requires_payment && !isDigitalPayment) {
          // Direct methods (cash, card, bank_transfer) — process inside transaction
          payment = await this.processPosPaymentTransaction(
            tx,
            order,
            chargeDto,
            isOnDelivery,
            orderCreation.discount_already_applied_to_lines,
            wh.lines,
            partialPlan?.paid ?? tableBalanceDue ?? undefined,
            awaitTransfer,
          );
          // The prior payments may not be in `total_paid` (gateway payments).
          if (tableBalanceDue != null) {
            await syncOrderBalanceFromPayments(tx, order.id);
          }
          // QUI-1519: cada pago hereda el comprobante del aviso que registra. En la mesa
          // los que no se usaron se anulan al saldar la cuenta; en una orden guardada, aquí,
          // salvo que sea un abono.
          if (payment) {
            await this.closeReportedPayments(
              tx,
              order,
              orderCreation.reportedPayments,
              payment.leg_payments?.length ? payment.leg_payments : [payment],
              awaitTransfer || (orderCreation.tableSessionOrderId == null && !partialPlan),
            );
          }
          if (
            orderCreation.tableSessionOrderId != null &&
            payment?.state === 'succeeded' &&
            !awaitTransfer
          ) {
            // Cobro multimétodo: la proyección recibe TODOS los ids del acto,
            // un call por tramo. El callee es idempotente (`paid_at IS NULL`
            // deja un solo ganador: sólo el primero marca y emite), así que
            // los calls 2..N sólo entregan su id para trazabilidad. Escalar:
            // un solo call idéntico al de hoy.
            const projectionPayments =
              Array.isArray(payment?.leg_payments) &&
              payment.leg_payments.length > 0
                ? payment.leg_payments
                : [payment];
            for (const projectionPayment of projectionPayments) {
              const projection =
                await this.tableSessionsService.projectOrderPaymentToTableSession(
                  order.id,
                  projectionPayment.id,
                  tx,
                );
              // First-wins: conserva la sesión pagada y el emit del primer
              // tramo (en escalar es el único, comportamiento intacto).
              if (paidSessionId == null) {
                paidSessionId = projection?.sessionId ?? null;
              }
              if (emitSessionPaidAfterCommit == null) {
                // QUI-1343 — una cuenta ya marcada como pagada (saldo restante,
                // o cobro anulado y repetido) no vuelve a marcarse, pero los
                // demás equipos deben ver el saldo en $0.
                const paidSession = projection?.sessionId;
                emitSessionPaidAfterCommit =
                  projection?.alreadyPaid && paidSession != null
                    ? () =>
                        this.tableSessionsService.emitSessionPaid(
                          order.store_id,
                          paidSession,
                          order.id,
                          projectionPayment.id,
                        )
                    : projection?.emitAfterCommit;
              }
            }
          }
          await this.updateOrderPaymentStatus(
            tx,
            order.id,
            // S7: an abono leaves the order open (`pending_payment`), the
            // state `flow/pay` expects to settle the balance later.
            isOnDelivery || partialPlan || awaitTransfer ? 'pending_payment' : 'succeeded',
            // Home delivery and non-immediate serialized flows defer stock;
            // serialized direct_delivery is committed before this tx finishes.
            deferToFulfillment,
            hasKitchenItems,
            {
              fromState: order.state,
              storeId: order.store_id,
              organizationId: order.stores?.organization_id,
            },
          );
        } else if (isDigitalPayment) {
          // Digital methods (Wompi, wallet) — mark as pending, process AFTER commit
          await this.updateOrderPaymentStatus(
            tx,
            order.id,
            'pending_payment',
            // Digital serialized direct_delivery is rejected above.
            deferToFulfillment,
            hasKitchenItems,
            {
              fromState: order.state,
              storeId: order.store_id,
              organizationId: order.stores?.organization_id,
            },
          );
        } else if (!createPosPaymentDto.is_draft) {
          // Credit sale - update order status
          // Drafts skip this branch entirely (no payment status / no credit flow).
          await this.updateOrderPaymentStatus(
            tx,
            order.id,
            'pending_payment',
            // Credit serialized direct_delivery is rejected above.
            deferToFulfillment,
            hasKitchenItems,
            {
              fromState: order.state,
              storeId: order.store_id,
              organizationId: order.stores?.organization_id,
            },
          );
          // QUI-1519: fiar la orden guardada también cierra sus avisos; en la mesa siguen abiertos.
          if (orderCreation.tableSessionOrderId == null) {
            await this.closeReportedPayments(tx, order, orderCreation.reportedPayments, [], true);
          }
        }

        // 3. Update inventory only when product is physically delivered
        // Direct delivery with payment = finished = product left our hands
        // Any other flow (home_delivery, credit sale) = keep reservation until delivery/cancellation
        // E.1: paid serialized direct_delivery consumes cashier-confirmed
        // serials through OrderStockCommitService inside this payment tx.
        //
        // `!isDigitalPayment` — El inventario sale cuando el dinero ENTRA, no
        // cuando se promete. Un pago diferido a pasarela (wompi / wallet) NO es
        // un cobro consumado: la rama de arriba acaba de dejar la orden en
        // `pending_payment` esperando el webhook. Sin esta condición el
        // predicado sólo miraba `requires_payment` + `delivery_type` +
        // `hasSerialized` — todas verdaderas en un cobro Wompi de mostrador — y
        // se evaluaba FUERA de las tres ramas que distinguen el tipo de pago,
        // así que el cobro digital caía por esta puerta y consumía stock real.
        //
        // Y el consumo no era reversible: `commitOrderDelivery` descuenta
        // `on_hand` por slice, marca `order_items.inventory_committed` y remata
        // barriendo las reservas como `consumed`. Si el cliente abandonaba el
        // widget, `cancelOrder` sólo hace
        // `releaseReservationsByReference('order', id, 'cancelled')`, que
        // restaura `available` desde `reserved` y NUNCA toca `on_hand` — y
        // encima ya no quedaban reservas activas que encontrar. Peor aún, un
        // abandono puro no produce ningún DECLINED: el cron de reconciliación
        // sólo mira la ventana [5 min, 24 h], y pasadas 24 h el pago queda
        // `pending` para siempre. La pérdida era permanente y silenciosa.
        //
        // El consumo del carril digital se ancla ahora en la confirmación del
        // gateway — `WebhookHandlerService.confirmOrderPaid`, que corre después
        // de `OrderFlowService.confirmPayment` y llama al MISMO seam canónico
        // (`OrderStockCommitService.commitOrderDelivery`). Es idempotente vía
        // `order_items.inventory_committed`, así que una orden que sí alcance
        // `finished` más tarde no vuelve a descontar.
        // S7: an abono keeps its stock RESERVED (reserved above like any open
        // order); the commit happens when `flow/pay` settles the balance.
        const isDirectDeliveryFinished =
          createPosPaymentDto.requires_payment &&
          !isDigitalPayment &&
          !isOnDelivery &&
          isImmediateHandover &&
          !partialPlan &&
          !awaitTransfer;


        if (isDirectDeliveryFinished) {
          // CP-POS-CREAR-EDITAR-COBRAR-001 — F.2 · Round 2 MAJOR F19.
          // The `update_inventory` flag was a client-side bypass: a
          // tampered / stale client could send `false` and the server
          // would silently skip the stock move for a direct-delivery
          // finished sale, leaving the books out of sync with reality.
          // The branch is now driven ONLY by `isDirectDeliveryFinished`
          // (a server-owned predicate: requires_payment + non-home +
          // non-serialized), so the inventory move is invariant.
          //
          // QUI-431 — POS serial selection. Pass the DTO lines so
          // `updateInventoryFromOrder` can consume the operator-chosen serials
          // for serialized products. Ecommerce/credit/other channels reach the
          // same method with no DTO lines and auto-select FIFO.
          inventoryCost = (
            await this.updateInventoryFromOrder(
              tx,
              order,
              createPosPaymentDto.items,
              stockWarnings,
            )
          ).totalCost;
        }

        // 4. Emit order/payment events — drafts skip ALL events because they
        // are not real sales (no accounting, no credit_sale, no COGS).
        if (!createPosPaymentDto.is_draft) {
          // Typed tax breakdown so accounting posts one journal line per fiscal
          // type (IVA → 2408, INC → 2436, ICA → 241205) instead of collapsing to
          // 2408. Read from the persisted, typed order_item_taxes rows.
          //
          // F-111 (CP-pos-exclusive-tax-double-charge) — además del tipo y el
          // monto, se trae `total_price` de la línea y `tax_rate` (ya
          // fracción) de cada impuesto, para que `buildTaxBreakdown` pueda
          // armar la compuerta de detección de `AutoEntryService.
          // resolveTaxLines`: compara el impuesto declarado acá contra
          // `tax_rate × total_price` calculado independientemente. `NO`
          // dividir `tax_rate` — `order_item_taxes.tax_rate` es
          // `Decimal(6,5)` y ya guarda la fracción (19 % = 0.19000).
          const orderItemsWithTaxes = await tx.order_items.findMany({
            where: {
              order_id: order.id,
              // carril D / lina — D2: un ítem cancelado (soft cancel vía
              // `cancelled_at IS NOT NULL`) NO debe aportar al
              // `tax_breakdown` del asiento contable. Si entra, el DR
              // iva/reteiva queda inflado por un impuesto que el
              // cliente nunca pagó. El grand_total ya excluye el item,
              // así que esto sólo cierra la grieta del breakdown.
              cancelled_at: null,
            },
            select: {
              // F-111 — NETO (`buildOrderItemSnapshot`: `total_price =
              // unitBasePrice * lineUnits`), ya neto del descuento de tarifa
              // multi-tarifa/sale/override (esos reducen `unitBasePrice`
              // ANTES de persistir). El descuento promocional/cupón de
              // orden (`orders.discount_amount`) es aparte: se calcula
              // DESPUÉS, a nivel de orden, y NUNCA resta de
              // `order_items.total_price` ni de `order_item_taxes.tax_amount`
              // (ver `createOrUpdateOrderFromPos`/cierre de mesa, que suman
              // `total_price` para el subtotal y restan el descuento sólo del
              // `grand_total`). Como el impuesto de cada línea también se
              // calculó sobre esa misma base ANTES del descuento de orden,
              // `tax_rate × total_price` sigue siendo la comparación correcta
              // con o sin promoción/cupón — no hace falta restar nada acá.
              total_price: true,
              // Descuento de orden (`buildOrderSaleTaxPayload` →
              // `projectOrderInvoiceLines`): unidades y cuota escalar de la
              // línea, para proyectar el impuesto neto del descuento igual
              // que la factura.
              quantity: true,
              tax_amount_item: true,
              weight: true,
              price_unit_quantity: true,
              // Retención sufrida POR TIPO DE OPERACIÓN (bienes vs
              // servicios, decisión del dueño 2026-09-26): el catálogo, no
              // un valor por defecto, ya decidió esto al crear la orden
              // (`orders.service.ts`: `item.product_id ? product.product_type
              // : item.item_type || 'custom'`). `prepared`/`custom`/null
              // cuentan como bienes en `resolveSufferedByOperation`.
              item_type: true,
              // `is_inclusive` NO se lee acá, a propósito: `total_price` sale
              // de `unitBasePrice`, que es el NETO en las dos ramas
              // (`finalUnitPrice / (1 + total_rate)` en la rama custom,
              // `taxInfo.base` en la de catálogo), así que un impuesto
              // INCLUIDO ya viene absorbido y `tarifa × total_price` es la
              // comparación correcta sin mirar el flag. Traerlo sugeriría una
              // corrección que no hay que hacer.
              order_item_taxes: {
                select: { tax_type: true, tax_amount: true, tax_rate: true },
              },
            },
          });
          // Impuesto del envío (copia congelada en la orden): `orders.tax_amount`
          // NO lo incluye y `shipping_cost` es el bruto. El helper compartido
          // (también lo usa el webhook) devuelve el flete NETO para 414505, el
          // impuesto total (productos + envío) y el desglose con la fila del
          // envío. Sin copia la salida es la histórica.
          const sale_tax = buildOrderSaleTaxPayload({
            product_tax_rows: orderItemsWithTaxes.flatMap((item) =>
              (item.order_item_taxes || []).map((tax) => ({
                ...tax,
                // F-111 — la base de CADA impuesto de la línea es el
                // `total_price` COMPLETO de esa línea. Una línea con más de
                // un tipo de impuesto (p.ej. IVA + ICA) usa la misma base
                // para ambos, y eso NO es una aproximación: ambos gravan el
                // mismo neto y no se componen entre sí.
                taxable_amount: Number(item.total_price || 0),
              })),
            ),
            order,
            order_items: orderItemsWithTaxes,
            // Orden creada con el contrato nuevo (impuesto post-descuento,
            // descuento base-only): no re-proyectar el descuento.
            discount_already_applied_to_lines:
              orderCreation.discount_already_applied_to_lines,
          });
          const tax_breakdown = sale_tax.tax_breakdown;

          // La retención sufrida (`wh`) ya se resolvió arriba, antes del
          // cobro (QUI-576): en el pago directo reduce lo que se cobra.

          // Lo pendiente del inventario se escribe antes de avisar: entre los
          // eventos y la confirmación no debe quedar trabajo que se pueda adelantar.
          await stockBatchOf(tx)?.flush();

          // 4a. Emit order.created event
          await recordTriggerEvent(tx, 'order.created', {
            store_id: createPosPaymentDto.store_id,
            order_id: order.id,
            order_number: order.order_number,
            grand_total: Number(order.grand_total),
            currency: order.currency || createPosPaymentDto.currency,
            // QUI-1252: `{{event.channel}}` of a POS sale (the catalog token was always null here).
            channel: order.channel,
          });
          this.eventEmitter.emit('order.created', {
            store_id: createPosPaymentDto.store_id,
            order_id: order.id,
            order_number: order.order_number,
            grand_total: Number(order.grand_total),
            currency: order.currency || createPosPaymentDto.currency,
            channel: order.channel,
          });

          // 5. Emit payment event (with tax/subtotal for IVA accounting)
          if (payment) {
            // `payment.received` es el disparador del asiento DR caja/bancos /
            // CR ingreso: sólo puede salir cuando el dinero EXISTE. La rama
            // directa lo crea `succeeded` y no cambia; la contra entrega
            // (`processing_mode = ON_DELIVERY`) crea la fila `pending` porque
            // el repartidor todavía no ha recaudado, y su `payment.received`
            // lo emite el cierre de la ruta (`cash-settlement` →
            // `PaymentFromDispatchRouteListener` → `applyDispatchCodPayment`).
            // Emitirlo aquí reconocía un ingreso que nadie había cobrado y lo
            // duplicaba al cuadrar la ruta. La condición mira el estado REAL
            // de la fila, no el tipo de método: cualquier pago que nazca sin
            // liquidar queda fuera por construcción.
            if (payment.state === 'succeeded') {
              // Multimétodo: un `payment.received` por tramo, cada uno con su
              // porción de venta (`sale_share`, calculada al crear la fila para
              // que los tramos anteriores sean los únicos previos y el último
              // absorba el residuo al centavo). Escalar: un solo evento con el
              // payload histórico de totales de la orden (sin `sale_share`).
              // El tramo que espera al banco lo avisa quien lo verifique (QUI-1488).
              const emittedPayments = (
                Array.isArray(payment.leg_payments) &&
                payment.leg_payments.length > 0
                  ? payment.leg_payments
                  : [payment]
              ).filter((legPayment: any) => legPayment.state === 'succeeded');
              // QUI-576 — sin `collect_net_of_withholding` (POS móvil y demás
              // clientes) se conserva el reparto histórico: la retención se
              // prorratea entre los tramos por su monto (residuo en el último).
              const legacyWithholdingByLeg =
                createPosPaymentDto.collect_net_of_withholding === true
                  ? null
                  : splitWithholdingLines(
                      wh.lines,
                      emittedPayments.map((legPayment) =>
                        Number(legPayment.amount),
                      ),
                    );
              for (const [legIndex, legPayment] of emittedPayments.entries()) {
                const share = legPayment.sale_share as
                  | PaymentReceivedSaleFields
                  | undefined;
                this.eventEmitter.emit('payment.received', {
                  payment_id: legPayment.id,
                  store_id: createPosPaymentDto.store_id,
                  organization_id: order.stores?.organization_id,
                  order_id: order.id,
                  order_number: order.order_number,
                  amount: legPayment.amount,
                  subtotal_amount:
                    share?.subtotal_amount ??
                    Number(order.subtotal_amount || 0),
                  // Productos + impuesto del envío (si la orden tiene copia).
                  tax_amount: share?.tax_amount ?? sale_tax.tax_amount,
                  // Plan Despacho Economía — FASE 4 paso 15. Ingreso de flete
                  // separado en cuenta 414505 al pagar un POS directo con flete.
                  // NETO del impuesto del envío (= shipping_cost − shipping_tax_amount).
                  shipping_amount:
                    share?.shipping_amount ?? sale_tax.shipping_amount,
                  tax_breakdown: share
                    ? (share.tax_breakdown ?? [])
                    : tax_breakdown,
                  // QUI-576 — la porción de retención de ESTE tramo, la
                  // misma que redujo su cobro en `processPosPaymentTransaction`
                  // (una vez por orden, prorrateada entre tramos). Leerla de la
                  // fila garantiza DR caja (neto) + DR 1355 = CR venta (bruto).
                  withholding_breakdown: legacyWithholdingByLeg
                    ? (legacyWithholdingByLeg[legIndex] ?? [])
                    : ((legPayment.withholding_breakdown as
                        | WithholdingLine[]
                        | undefined) ?? []),
                  // Con descuento de orden: sólo su parte de BASE (4175); el
                  // impuesto ya viene neto del descuento (misma proyección que
                  // la factura). Sin descuento = `orders.discount_amount`.
                  discount_amount:
                    share?.discount_amount ?? sale_tax.discount_amount,
                  // GAP-6 — propina (sin IVA). El asiento la reconoce como pasivo
                  // custodio (CR propinas por pagar) para cuadrar el DR caja que ya
                  // incluye la propina dentro de payment.amount (= grand_total).
                  tip_amount:
                    share?.tip_amount ?? Number(order.tip_amount || 0),
                  currency:
                    legPayment.currency || createPosPaymentDto.currency,
                  payment_method:
                    legPayment.store_payment_method?.system_payment_method
                      ?.display_name || 'Unknown',
                  user_id: user.id,
                  // C4-followup: solo tenemos el id en memoria en este flujo POS
                  // (order.customer_id escalar) — name/tax_id quedan undefined a
                  // propósito para no introducir un lookup N+1 aquí.
                  customer: order.customer_id
                    ? { id: Number(order.customer_id) }
                    : undefined,
                });
              }
            }

            // Persist suffered withholding once for the immediate-payment
            // branch (mutually exclusive with credit_sale.created). Safe to
            // call unconditionally: persistWithholdingLines filters empty/
            // concept-less lines and writes nothing when wh.lines is empty.
            // QUI-576: con `collect_net_of_withholding` sólo se persiste la
            // retención que de verdad se practicó en ESTE cobro, la misma que
            // va al asiento (DR 1355):
            // - Directo de contado (escalar o multimétodo): sus
            //   `withholding_applied_lines` (`[]` si no redujo el cobro).
            // - Contra entrega: `[]`, explícito. El POS deja el pago `pending`
            //   por el BRUTO y no emite `payment.received`; el cierre de ruta
            //   (`applyDispatchCodPayment`) cobra el efectivo sin retención y,
            //   si el cliente la practica, la parada la declara y la persiste
            //   `CashSettlementService.emitWithholding`. Persistirla aquí la
            //   registraba sin cobro ni asiento (y la duplicaba con la parada).
            // - Pasarela (Wallet/Wompi escalar) no llega aquí: corre después
            //   del commit con `payment = null` dentro de la transacción, y
            //   cobra el bruto. Si llegara, `?? []` la deja vacía.
            // Sin la bandera (POS móvil y demás clientes): `wh.lines`, histórico.
            const persistedSufferedLines: WithholdingLine[] =
              createPosPaymentDto.collect_net_of_withholding !== true
                ? wh.lines
                : isOnDelivery
                  ? []
                  : ((payment.withholding_applied_lines as
                      | WithholdingLine[]
                      | undefined) ?? []);
            await this.withholdingFlow.persistWithholdingLines({
              organization_id: order.stores?.organization_id,
              store_id: createPosPaymentDto.store_id,
              invoice_id: null,
              // PR #858 hallazgo 2 — la factura de esta orden enlaza estas
              // filas (les pone `invoice_id`) en vez de duplicar la sufrida.
              order_id: order.id,
              customer_id: order.customer_id
                ? Number(order.customer_id)
                : null,
              role: 'suffered',
              counterparty_type: wh.counterparty_type,
              uvt_value_used: wh.uvt_value_used,
              lines: persistedSufferedLines,
              // `client: tx` es lo que ata estas filas a la venta. Sin él se
              // confirmaban por su cuenta y un rollback posterior (p.ej. el
              // `coupon_uses.create` de más abajo violando su unique) revertía la
              // orden dejando retenciones huérfanas.
              client: tx,
            });

            // 5b. Emit order.completed for COGS on direct POS sales (dine_in included)
            if (isImmediateHandover) {
              const total_cost = inventoryCost;
              if (total_cost > 0) {
                this.eventEmitter.emit('order.completed', {
                  order_id: order.id,
                  order_number: order.order_number,
                  organization_id: order.stores?.organization_id,
                  store_id: createPosPaymentDto.store_id,
                  total_cost,
                  user_id: user.id,
                });
              }
            }
          } else if (noChargeSale && isImmediateHandover && inventoryCost > 0) {
            // QUI-1160: a $0 sale with no payment still recognizes the cost of
            // what left the shelf (5b), without any income entry.
            this.eventEmitter.emit('order.completed', {
              order_id: order.id,
              order_number: order.order_number,
              organization_id: order.stores?.organization_id,
              store_id: createPosPaymentDto.store_id,
              total_cost: inventoryCost,
              user_id: user.id,
            });
          }

          // 5c. Difere `credit_sale.created` hasta después del commit
          // (QUI-540): el payload se captura aquí con la MISMA forma de
          // siempre, pero la emisión ocurre fuera del `$transaction` para
          // que los listeners vean la orden ya persistida.
          if (!createPosPaymentDto.requires_payment) {
            // B09: cuotas, saldo y pago inicial (con su `sale`) en la tx de la
            // venta, con `await`: un rollback de la venta se lleva el pago y
            // el movimiento, y el listener de CxC ya ve las cuotas.
            const creditInitialPayment = await this.createOrderInstallments(
              createPosPaymentDto,
              { id: order.id, total_amount: order.grand_total },
              {
                db: tx,
                user_id: user.id,
                store_id: order.store_id,
                cash_register_enabled: !!(settings as any)?.pos?.cash_register
                  ?.enabled,
              },
            );
            const creditInterest =
              Number(createPosPaymentDto.installment_terms?.interest_rate ?? 0) > 0
                ? await this.creditSaleInterest(tx, order.id)
                : 0;
            const creditSaleOrderId = order.id;
            const creditSaleOrderNumber = order.order_number;
            // QUI-540: el vencimiento de la 1ª cuota va en el payload (mismo
            // parseo que `createOrderInstallments`): el listener de CxC no
            // depende de volver a leer las cuotas; sin cuotas queda `undefined`
            // y el listener usa su fallback.
            const creditSaleDueDate =
              (createPosPaymentDto.credit_type || 'installments') ===
                'installments' &&
              createPosPaymentDto.installment_terms?.first_installment_date
                ? new Date(
                    createPosPaymentDto.installment_terms.first_installment_date,
                  )
                : undefined;
            emitCreditSaleAfterCommit = () => {
              this.eventEmitter.emit('credit_sale.created', {
                order_id: creditSaleOrderId,
                organization_id: order.stores?.organization_id,
                store_id: createPosPaymentDto.store_id,
                order_number: creditSaleOrderNumber,
                customer_id: order.customer_id
                  ? Number(order.customer_id)
                  : null,
                document_number: creditSaleOrderNumber,
                subtotal_amount: Number(order.subtotal_amount || 0),
                // Productos + impuesto del envío (si la orden tiene copia).
                tax_amount: sale_tax.tax_amount,
                // Plan Despacho Economía — FASE 4 paso 15. Crédito con flete →
                // se reconoce también ingreso de flete en cuenta 414505, NETO
                // del impuesto del envío.
                shipping_amount: sale_tax.shipping_amount,
                tax_breakdown,
                withholding_breakdown: wh.lines,
                // Parte de BASE del descuento de orden (ver payment.received).
                discount_amount: sale_tax.discount_amount,
                total_amount: Number(order.grand_total || 0),
                // Propina incluida en grand_total: el asiento la acredita a su
                // pasivo custodio (sin ella el DR 1305 no cuadra).
                tip_amount: Number(order.tip_amount || 0),
                // QUI-1398: lo que el cliente debe por encima de grand_total.
                ...(creditInterest > 0 ? { interest_amount: creditInterest } : {}),
                due_date: creditSaleDueDate,
                user_id: user.id,
              });
              // QUI-1159 — el abono inicial baja la CxC que acaba de nacer
              // (DR caja/banco / CR CxC). Se emite DESPUÉS del débito de la
              // venta, con la cuenta bancaria validada de la transferencia.
              if (creditInitialPayment) {
                this.eventEmitter.emit('credit_sale.initial_payment_received', {
                  payment_id: creditInitialPayment.payment_id,
                  order_id: creditSaleOrderId,
                  order_number: creditSaleOrderNumber,
                  store_id: createPosPaymentDto.store_id,
                  organization_id: order.stores?.organization_id,
                  amount: creditInitialPayment.amount,
                  store_payment_method_id:
                    creditInitialPayment.store_payment_method_id,
                  bank_account_id: creditInitialPayment.bank_account_id,
                  customer_id: order.customer_id
                    ? Number(order.customer_id)
                    : null,
                  user_id: user.id,
                });
              }
            };

            // Persist suffered withholding once for the credit-sale branch
            // (mutually exclusive with payment.received). Safe to call
            // unconditionally: persistWithholdingLines writes nothing when
            // wh.lines is empty.
            await this.withholdingFlow.persistWithholdingLines({
              organization_id: order.stores?.organization_id,
              store_id: createPosPaymentDto.store_id,
              invoice_id: null,
              // PR #858 hallazgo 2 — la factura de esta orden enlaza estas
              // filas (les pone `invoice_id`) en vez de duplicar la sufrida.
              order_id: order.id,
              customer_id: order.customer_id
                ? Number(order.customer_id)
                : null,
              role: 'suffered',
              counterparty_type: wh.counterparty_type,
              uvt_value_used: wh.uvt_value_used,
              lines: wh.lines,
              // Misma razón que en la rama de pago inmediato: la retención de una
              // venta a crédito no puede sobrevivir al rollback de esa venta.
              client: tx,
            });
          }
        }

        // 5d. Register coupon use from the server-recalculated coupon
        // discount. The frontend's `dto.discount_amount` is intentionally
        // ignored — only the value returned by `CouponsService.validate`
        // (computed server-side) is persisted in `coupon_uses`, kept
        // separate from the promotional discount stored in `order_promotions`.
        //
        // CP-POS-CREAR-EDITAR-COBRAR-001 — B.2 coupon lifecycle: a DRAFT is a
        // saved business order, NOT a charged sale. We must NOT persist
        // `coupon_uses` and must NOT increment `coupons.current_uses` here; the
        // coupon validation/commit belongs to `flow/pay`. Otherwise an
        // abandoned draft would burn the coupon quota, and a successful draft →
        // pay → cancel loop would leave a phantom row in `coupon_uses`.
        if (
          !createPosPaymentDto.is_draft &&
          couponInfo.coupon_id &&
          couponInfo.discount_amount > 0
        ) {
          // CP-POS-CREAR-EDITAR-COBRAR-001 — F.2 · Round 2 MAJOR F18.
          // Idempotency guard: a retry of the same payment attempt would
          // create a duplicate `coupon_uses` row and double-burn the
          // coupon quota. `coupon_uses` lacks a (order_id, coupon_id)
          // unique constraint, so we probe with `findFirst` and skip the
          // create when a row already exists.
          const existingUse = await tx.coupon_uses.findFirst({
            where: {
              order_id: order.id,
              coupon_id: couponInfo.coupon_id,
            },
            select: { id: true },
          });
          if (!existingUse) {
            await tx.coupon_uses.create({
              data: {
                coupon_id: couponInfo.coupon_id,
                order_id: order.id,
                customer_id: createPosPaymentDto.customer_id || null,
                discount_applied: couponInfo.discount_amount,
              },
            });
            // CP-POS-CREAR-EDITAR-COBRAR-001 — F.2 · Round 2 BLOCKER F17
            // + MAJOR F22. Keep the counter increment INSIDE `!existingUse`
            // so retries or orders whose coupon was already committed never
            // double-increment `coupons.current_uses`.
            const inc = await tx.coupons.updateMany({
              where: {
                id: couponInfo.coupon_id,
                store_id: createPosPaymentDto.store_id,
                // QUI-650 — el cupón desactivado que la orden ya tenía aplicado
                // se consume igual: nunca bloquea el cobro.
                ...(couponInfo.kept_inactive ? {} : { is_active: true }),
              },
              data: { current_uses: { increment: 1 } },
            });
            if (inc.count === 0) {
              throw new VendixHttpException(
                ErrorCodes.ORD_EDIT_COUPON_COMMIT_001,
                undefined,
                {
                  stage: 'pos_increment',
                  coupon_id: couponInfo.coupon_id,
                  store_id: createPosPaymentDto.store_id,
                },
              );
            }
          }
        }

        // QUI-1492 — ya entró el dinero, quedó en $0 o es a crédito (el producto se
        // entrega): el premio queda usado. Lo que espera confirmación sigue apartado.
        if (
          loyaltyCoupon &&
          !createPosPaymentDto.is_draft &&
          (noChargeSale ||
            !createPosPaymentDto.requires_payment ||
            (payment?.state === 'succeeded' && !awaitTransfer))
        ) {
          await holdLoyaltyReward(true);
        }

        // 6. Send confirmation if required
        if (createPosPaymentDto.send_email_confirmation) {
          // TODO: Implement email confirmation
        }

        // Persisted discount snapshots — surface them on the response so the
        // POS confirmation modal can render promotion/coupon detail without
        // a separate roundtrip. The order detail page also returns these.
        const appliedPromotionsResponse = appliedPromotionDetails.map((p) => ({
          promotion_id: p.promotion_id,
          name: p.name,
          code: p.code,
          type: p.type,
          scope: p.scope,
          value: p.value,
          discount_amount: p.discount_amount,
        }));
        const appliedCouponsResponse =
          couponInfo.coupon_id && couponInfo.discount_amount > 0
            ? [
                {
                  coupon_id: couponInfo.coupon_id,
                  code: couponInfo.coupon_code,
                  discount_applied: couponInfo.discount_amount,
                },
              ]
            : [];

        // La venta, sus pagos y los movimientos de caja comparten la misma
        // transacción. El lock de sesión serializa este write con el cierre:
        // si el cierre gana, esta transacción ve la sesión cerrada y falla;
        // si el pago gana, el movimiento queda visible antes del cierre.
        const cashRegisterSettings = (settings as any)?.pos?.cash_register;
        const successfulLegPayments: any[] =
          payment?.leg_payments?.length > 0
            ? payment.leg_payments
            : payment
              ? [payment]
              : [];
        if (
          !createPosPaymentDto.is_draft &&
          cashRegisterSettings?.enabled &&
          order?.id
        ) {
          const movementLegs: Array<{
            payment: any;
            paymentMethod: string;
          }> = [];

          for (const paymentLeg of successfulLegPayments) {
            if (
              (paymentLeg?.state ?? paymentLeg?.status) !== 'succeeded' ||
              Number(paymentLeg?.amount ?? 0) <= 0
            ) {
              continue;
            }
            const methodId =
              paymentLeg.store_payment_method_id ??
              createPosPaymentDto.store_payment_method_id;
            const method = methodId
              ? await tx.store_payment_methods.findFirst({
                  where: { id: methodId, store_id: order.store_id },
                  include: {
                    system_payment_method: {
                      select: { type: true, processing_mode: true },
                    },
                  },
                })
              : null;
            const methodType = method?.system_payment_method?.type;
            const processingMode =
              method?.system_payment_method?.processing_mode;
            // Shared policy with `flow/pay` (B08); a method without a type is
            // rejected instead of being counted as cash (B26).
            if (
              !shouldRecordCashMovement(
                methodType,
                processingMode,
                tracksNonCashPayments(settings),
              )
            ) {
              continue;
            }
            movementLegs.push({
              payment: paymentLeg,
              paymentMethod: methodType as string,
            });
          }

          if (movementLegs.length > 0) {
            const session = await tx.cash_register_sessions.findFirst({
              where: {
                store_id: order.store_id,
                opened_by: user.id,
                status: 'open',
              },
              select: { id: true },
            });
            if (session) {
              const lockedSessions = await tx.$queryRaw<Array<{ id: number }>>`
                SELECT id
                FROM cash_register_sessions
                WHERE id = ${session.id}
                  AND store_id = ${order.store_id}
                  AND status = 'open'
                FOR UPDATE
              `;
              if (lockedSessions.length === 0) {
                throw new VendixHttpException(
                  ErrorCodes.CASH_SESSION_REQUIRED_001,
                  'La caja ya no está abierta para registrar el pago.',
                );
              }

              for (const { payment: paymentLeg, paymentMethod } of movementLegs) {
                await tx.cash_register_movements.create({
                  data: {
                    session_id: session.id,
                    store_id: order.store_id,
                    user_id: user.id,
                    type: 'sale',
                    amount: Number(paymentLeg.amount),
                    payment_method: paymentMethod,
                    order_id: order.id,
                    payment_id: paymentLeg.id ?? null,
                  },
                });
              }
            } else {
              throw new VendixHttpException(
                ErrorCodes.CASH_SESSION_REQUIRED_001,
                'No hay una caja abierta para registrar el pago.',
              );
            }
          }
        }

        // Hotfix (reserva cobrada en el POS): the station deposit received
        // with a $0 reservation sale is a payment of this order, added after
        // the sale's own charge so it never changes what the sale charges.
        if (lineDepositEvents.length > 0 && !createPosPaymentDto.is_draft) {
          if (!this.orderLineBookings) {
            throw new VendixHttpException(
              ErrorCodes.POS_BOOKING_INVALID,
              'No se pudo registrar el anticipo de la estación como pago de la venta. Intenta de nuevo.',
            );
          }
          await this.orderLineBookings.attachSaleDepositsInTx(tx, {
            storeId: order.store_id,
            orderId: order.id,
            events: lineDepositEvents,
            userId: user?.id ?? null,
          });
        }

        // Plan KDS fire-flows (B5): refresh the in-memory `order`
        // so the response carries the post-payments state (e.g.
        // `processing` when the auto-fire created a kitchen
        // ticket; `finished` when there is no kitchen). The
        // pre-existing bug was that the response built the
        // `status` from the initial `order.state` snapshot taken
        // before `updateOrderPaymentStatus` ran, so the POS was
        // always told the order was `created` even when the BD
        // had moved it to `processing`.
        const refreshed = await tx.orders.findUnique({
          where: { id: order.id },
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
        if (refreshed) {
          order.state = refreshed.state;
        }
        // Same fact as the `order.paid` emitted after the commit. An abono is
        // not a paid order yet: it is announced when the balance is settled.
        if (!partialPlan && !awaitTransfer) {
          await recordTriggerEvent(tx, 'order.paid', {
            store_id: ctxStoreId,
            order_id: order.id,
            payment_id: payment?.id ?? null,
            grand_total: Number(order.grand_total || 0),
            currency: order.currency,
          });
        }
        const settlementSnapshot = refreshed
          ? {
              ...(refreshed.grand_total?.isFinite()
                ? { grand_total: refreshed.grand_total.toString() }
                : {}),
              ...(refreshed.total_paid?.isFinite()
                ? { total_paid: refreshed.total_paid.toString() }
                : {}),
              ...(refreshed.remaining_balance?.isFinite()
                ? {
                    remaining_balance:
                      refreshed.remaining_balance.toString(),
                  }
                : {}),
            }
          : {};

        return {
          success: true,
          ...('previousTableStatus' in orderCreation &&
          orderCreation.previousTableStatus != null
            ? { previous_table_status: orderCreation.previousTableStatus }
            : {}),
          message: isDigitalPayment
            ? 'Order created, processing payment...'
            : partialPlan
              ? 'Order created with a partial payment (abono)'
              : createPosPaymentDto.requires_payment
                ? 'Payment processed successfully'
                : 'Order created successfully (credit sale)',
          order: {
            id: order.id,
            order_number: order.order_number,
            // The POS confirmation prints this persisted identity. Omitting it
            // made an alias sale render as "Consumidor Final" after payment.
            customer_alias: order.customer_alias ?? null,
            status: order.state,
            payment_status: awaitTransfer
              ? 'pending'
              : payment
              ? payment.state
              : noChargeSale
                ? 'succeeded'
                : 'pending',
            total_amount: order.grand_total,
            ...settlementSnapshot,
            ...(partialPlan
              ? { is_partial: true, amount_paid: partialPlan.paid }
              : {}),
            // QUI-1488 — la caja dice «esperando la transferencia», no «pagada».
            ...(awaitTransfer ? { awaiting_transfer: true } : {}),
            subtotal: order.subtotal_amount,
            tax_amount: order.tax_amount,
            discount_amount: order.discount_amount,
            shipping_cost: order.shipping_cost,
            // QUI-1436 — sin ellos la confirmación del POS no suma el total.
            tip_amount: Number(refreshed?.tip_amount ?? order.tip_amount ?? 0),
            ...(refreshed?.total_with_interest != null
              ? { total_with_interest: Number(refreshed.total_with_interest) }
              : {}),
            applied_promotions: appliedPromotionsResponse,
            applied_coupons: appliedCouponsResponse,
          },
          // Plan KDS fire-flows (B9): surface the fire result so the POS
          // can show "X platos enviados a cocina" without a second
          // roundtrip. Null when no fire happened (non-restaurant store,
          // no prepared items, all skip_kds, etc).
          kitchen_fire: kitchenFireResult
            ? {
                fired_count: kitchenFireResult.firedItemSnapshots.length,
                kitchen_ticket_id: kitchenFireResult.ticketId,
                // QUI-1278 — todas las estaciones del envío (incluida la de
                // los productos «Por entregar»), para que el SSE llegue a cada una.
                kitchen_ticket_ids:
                  (kitchenFireResult as { ticketIds?: number[] }).ticketIds ?? [
                    kitchenFireResult.ticketId,
                  ],
                cogs_total: Number(
                  kitchenFireResult.cogsTotal.toFixed(4),
                ),
              }
            : null,
          // Restaurant Suite (Obj 4/6): the session closed by a POS table
          // close-out (null when a digital payment deferred the close). Used
          // AFTER commit to emit `session_closed` to staff + comensal streams.
          closed_session_id: orderCreation.closedSessionId ?? null,
          // QUI-1278 — tickets «Por entregar» creados sin fire; SSE tras el commit.
          kds_delivery_ticket_ids: kdsDeliveryTicketIds,
          paper_item_count: paperItemCount,
          // La proyección canónica devuelve la sesión pagada; la emisión
          // correspondiente ocurre exclusivamente después del commit.
          paid_session_id: paidSessionId,
          // Cobro multimétodo (2a, interno): un resumen por tramo para el
          // fan-out post-commit (`order.paid` + un movimiento de caja por
          // tramo). Escalar: un solo elemento. Se borra antes del `return`
          // para no filtrarse al contrato HTTP (2b mapea `payments[]`).
          _leg_payments: (
            payment?.leg_payments ?? (payment ? [payment] : [])
          ).map((p) => ({
            id: p.id,
            amount: Number(p.amount),
            store_payment_method_id:
              p.store_payment_method_id ??
              createPosPaymentDto.store_payment_method_id ??
              null,
            // 2b — campos para la respuesta `payments[]` (sólo se exponen
            // en multi, ver pre-return): misma proyección que `payment`, por
            // tramo. El vuelto por tramo vive en `gateway_response.change`
            // (el acto lo pone sólo en el tramo en efectivo, 0 en el resto).
            payment_method:
              p.store_payment_method?.display_name ||
              p.store_payment_method?.system_payment_method?.display_name ||
              'Unknown',
            status: p.state ?? p.status,
            transaction_id: p.transaction_id,
            change: p.gateway_response?.change ?? p.change ?? 0,
            nextAction: p.nextAction,
          })),
          applied_promotions: appliedPromotionsResponse,
          applied_coupons: appliedCouponsResponse,
          // QUI-576 — retención sufrida que el cliente agente retenedor
          // practicó en este cobro de contado (el POS cobró el neto). Sólo
          // aparece cuando hubo retención: el contrato sin ella no cambia.
          ...this.summarizeAppliedWithholding(payment),
          payment: payment
            ? {
                id: payment.id,
                amount: payment.amount,
                payment_method:
                  payment.store_payment_method?.display_name ||
                  payment.store_payment_method?.system_payment_method
                    ?.display_name ||
                  'Unknown',
                status: payment.state ?? payment.status,
                transaction_id: payment.transaction_id,
                change: payment.change,
                nextAction: payment?.nextAction,
              }
            : undefined,
          nextAction: payment?.nextAction,
          _digitalPaymentPending: isDigitalPayment || false,
          // docs/plans/no-overselling-stock-guard-plan.md step 9 — additive,
          // ONLY present when the "Permitir sobreventa" switch accepted a
          // real product-line shortfall. Never an empty array on the strict
          // (default) path. Ingredient-overuse warnings from a kitchen fire
          // are surfaced by `kitchen_fire` itself (kitchen-fire.service.ts),
          // not duplicated here.
          ...(stockWarnings.length > 0
            ? { stock_warnings: stockWarnings }
            : {}),
        };
        // Red de seguridad para la contención real de varias cajas cobrando a
        // la vez, NO el arreglo del P2028: ese vino de quitar las lecturas
        // redundantes de arriba. El default implícito de Prisma es 5000 ms y el
        // repo ya fija opciones donde la transacción es larga
        // (`order-flow.service.ts` usa 20 s). Si un cobro necesita más que
        // esto para pasar, el problema es la transacción — subir el número la
        // deja sosteniendo locks más tiempo y empeora la contención.
      }), { timeout: 20_000, maxWait: 5_000 }).catch(async (error) => {
        // A concurrent identical request can lose the UNIQUE claim after the
        // winner commits. Its entire order/payment/stock transaction rolls
        // back; replay the committed result instead of asking for a new debit.
        if (createPosPaymentDto.idempotency_key &&
          error instanceof Prisma.PrismaClientKnownRequestError &&
          error.code === 'P2002' &&
          String(error.meta?.target ?? '').includes('financial_idempotency_key')) {
          const committed = await this.findPosWalletAttemptReplay(ctxStoreId, createPosPaymentDto);
          if (committed) return { ...committed, _idempotentReplay: true } as any;
        }
        // QUI-1343 — the rollback also undid the new totals: store them, so the
        // screen shows the amount it has to charge and the retry goes through.
        const staleOrderId = staleTableOrderId(error);
        if (staleOrderId != null) {
          await this.tableSessionsService.refreshOpenAccountTotals(staleOrderId);
        }
        throw error;
      });

      if ((result as any)._idempotentReplay === true) {
        delete (result as any)._idempotentReplay;
        return result as PosPaymentResponseDto;
      }

      if (result.success && createdLineBookingIds.length > 0) {
        await this.orderLineBookings?.announceCreated(createdLineBookingIds, this.prisma);
        await this.orderLineBookings?.announceDeposits(lineDepositEvents);
      }

      // QUI-540: emitir `credit_sale.created` AFTER the payment $transaction
      // commits, para que el listener de CxC (y el de asientos) vean la orden
      // persistida. Un rollback habría lanzado antes de llegar aquí, así que
      // ningún evento fantasma es posible. El listener es idempotente por
      // (store_id, source_id, source_type), de modo que un reintento no duplica.
      if (result.success && emitCreditSaleAfterCommit) {
        try {
          emitCreditSaleAfterCommit();
        } catch (err) {
          this.logger.error(
            `Failed to emit credit_sale.created for order #${result.order?.id}: ${
              (err as Error).message
            }`,
            (err as Error).stack,
          );
        }
      }

      // QUI-995: a POS sale created together with its payment also needs its
      // production orders (idempotent; the listener ignores sales without lines).
      if (result.success && result.order?.id) {
        await requestProductionSaleSync(
          this.eventEmitter as any,
          this.logger,
          { order_id: result.order.id },
        );
      }

      // Plan KDS fire-flows (B5 / B9): AFTER the payment $transaction
      // commits, emit the kitchen.fired event + push the KDS SSE
      // snapshot for the auto-fire we just did. Failures here MUST NOT
      // roll back the payment: the order + payment + fire are
      // already persisted and visible to the kitchen via the
      // REST snapshot endpoint, so the operator can re-fetch.
      if (result.kitchen_fire && result.kitchen_fire.kitchen_ticket_id) {
        try {
          // We do not have `kitchenFireResult.cogsTotal` after commit;
          // the helper re-emits the same shape we built inside the
          // transaction. We pass the minimal info we DO have.
          await this.kitchenFireService.emitKitchenFiredAfterCommit(
            createPosPaymentDto.store_id,
            undefined,
            {
              ticketId: result.kitchen_fire.kitchen_ticket_id,
              // QUI-651 — todos los tickets del envio, para que el SSE llegue a
              // cada estacion. Fallback al primario si el resultado viene de un
              // camino que todavia no los expone.
              ticketIds: result.kitchen_fire.kitchen_ticket_ids ?? [
                result.kitchen_fire.kitchen_ticket_id,
              ],
              firedItemSnapshots: [],
              cogsTotal: result.kitchen_fire.cogs_total || 0,
              consumedLineCount: 0,
            },
            result.order.id,
          );
        } catch (err) {
          this.logger.error(
            `Failed to emit kitchen.fired for ticket #${result.kitchen_fire.kitchen_ticket_id}: ${
              (err as Error).message
            }`,
            (err as Error).stack,
          );
        }
      }

      // QUI-1278 — tickets «Por entregar» de una venta sin platos.
      if (result.kds_delivery_ticket_ids?.length) {
        await this.kitchenFireService.emitDeliveryTicketsAfterCommit(
          ctxStoreId,
          result.kds_delivery_ticket_ids,
        );
        // QUI-1507 — la caja imprime esta hoja igual que la de un plato. Va
        // después del aviso `kitchen.fired`: aquí no hubo consumo ni costo.
        if (result.paper_item_count > 0) {
          result.kitchen_fire = {
            fired_count: result.paper_item_count,
            kitchen_ticket_id: result.kds_delivery_ticket_ids[0],
            kitchen_ticket_ids: result.kds_delivery_ticket_ids,
            cogs_total: 0,
          };
        }
      }

      // QUI-1458 — en segundo plano: lo que no se prepara queda entregado con la
      // venta. En mesas y estaciones solo lo que esperaba confirmación (QR). Un
      // borrador no es una venta: no entrega ni descuenta.
      const awaitedPayment = committedAwaitingTransfer
        ? result._leg_payments?.find((leg) => leg.status === 'pending')
        : null;
      if (awaitedPayment?.id) {
        this.eventEmitter.emit('payment.awaiting_transfer', { store_id: ctxStoreId, payment_id: awaitedPayment.id });
      }
      // Esperando una transferencia no se entrega: lo pide quien la verifique.
      if (result.success && result.order?.id && !createPosPaymentDto.is_draft && !committedAwaitingTransfer) {
        requestAutoDelivery(this.eventEmitter, {
          store_id: ctxStoreId,
          order_id: result.order.id,
          trigger: 'added',
          whole_order: true,
          settings,
        });
      }

      // Restaurant Suite (Obj 4): if the POS payment closed out a table
      // session (cash/card/transfer — NOT a deferred digital payment), emit
      // `session_closed` AFTER the commit so the staff dashboard + the
      // comensal storefront learn of the close in real time. A rollback would
      // have thrown before reaching here, so no phantom event is possible.
      if (result.closed_session_id) {
        this.tableSessionsService.emitSessionClosed(
          ctxStoreId,
          result.closed_session_id,
        );
      }

      // Emitir `order.paid` después del commit. La proyección B.1 posee
      // la emisión `session_paid`, también después del commit.
      // El EventEmitter2 transporta `order.paid` al `OrderSseService`;
      // la proyección canónica notifica al floor-map y al POS.
      //
      // Idempotencia: la proyección B.1 no re-emite cuando `paid_at` ya existía.
      //
      // P0 fix (auditoría nancy): `payment` vive dentro del closure del
      // `$transaction` y NO está disponible aquí. La fuente post-commit
      // del id de pago es `result.payment`, que ya queda construido
      // dentro del callback (línea 1717). Cast a `any` solo en este
      // bloque defensivo — el contrato del `result` cambia entre
      // ramas (mesa vs retail) y el typecheck de la unión se quejaba.
      const orderPaidId = result.order?.id;
      const paymentIdResolved =
        (result.payment as { id?: number } | undefined)?.id ?? null;
      // Multimétodo: todos los ids del acto; escalar: el único id.
      const paymentIdsResolved =
        Array.isArray(result._leg_payments) &&
        result._leg_payments.length > 0
          ? result._leg_payments.map((leg) => leg.id)
          : paymentIdResolved != null
            ? [paymentIdResolved]
            : [];
      const paidSessionIdResolved =
        (result as { paid_session_id?: number | null }).paid_session_id ??
        null;
      if (orderPaidId && !committedPartialSale) {
        try {
          this.eventEmitter.emit('order.paid', {
            store_id: ctxStoreId,
            order_id: orderPaidId,
            payment_id: paymentIdResolved,
            payment_ids: paymentIdsResolved,
            paid_session_id: paidSessionIdResolved,
            grand_total: Number(result.order.grand_total || 0),
            currency: result.order.currency,
          });
        } catch (err) {
          this.logger.error(
            `Failed to emit order.paid for order #${orderPaidId}: ${
              (err as Error).message
            }`,
          );
        }
      }
      emitSessionPaidAfterCommit?.();

      // Process digital payments AFTER transaction commit (order is now visible)
      if (result.success && result._digitalPaymentPending) {
        try {
          const payment = await this.processPosPaymentTransaction(
            this.prisma as any,
            {
              id: result.order.id,
              store_id: createPosPaymentDto.store_id,
              // QUI-783 — the `orders` table only has `grand_total` (no
              // `total_amount` column). Using `result.order.total_amount`
              // was always undefined and made the digital-payment path
              // silently fall back to `dto.total_amount`, which let the
              // frontend's local discount estimate win over the server's
              // recalc. Use the persisted grand_total (already includes
              // promotion + coupon discounts applied server-side).
              grand_total: result.order.grand_total,
            } as any,
            createPosPaymentDto,
          );
          // QUI-1499 — la billetera se cobra aquí y nadie más la anuncia: sin esto la
          // venta no llega al libro ni baja el anticipo. Wompi tiene su propio aviso.
          if (payment?.store_payment_method?.system_payment_method?.type === 'wallet') {
            await this.announceCounterPayment(payment.id, user?.id);
          }
          if (payment) {
            result.payment = {
              id: payment.id,
              amount: payment.amount,
              payment_method:
                payment.store_payment_method?.display_name ||
                payment.store_payment_method?.system_payment_method
                  ?.display_name ||
                'Wompi',
              status: payment.state,
              transaction_id: payment.transaction_id,
              change: 0,
              nextAction: payment?.nextAction,
            };
            result.nextAction = payment?.nextAction;
            result.message = 'Payment initiated successfully';
          }
        } catch (err) {
          this.logger.error(
            `Digital payment processing failed: ${err.message}`,
            err.stack,
          );
          result.payment = { success: false, message: err.message };

          // Release stock reservations and revert order status so it can be retried or cancelled
          try {
            // Release stock reservations first
            await this.stockLevelManager.releaseReservationsByReference(
              'order',
              result.order.id,
              'cancelled',
            );
            // Then revert order state
            const revertFromState = result.order.state;
            await this.prisma.orders.update({
              where: { id: result.order.id },
              data: { state: 'created', updated_at: new Date() },
            });
            await this.orderHistory?.record(this.prisma, {
              orderId: result.order.id,
              storeId: createPosPaymentDto.store_id,
              organizationId: result.order.stores?.organization_id ?? undefined,
              type: 'state_changed',
              fromState: revertFromState,
              toState: 'created' as order_state_enum,
            });
          } catch (revertErr) {
            this.logger.error(
              `Failed to revert order/stock: ${revertErr.message}`,
            );
          }
        }
        delete result._digitalPaymentPending;
      }

      // Drafts: short-circuit before any post-transaction side effects.
      // No cash movement, no installments, no invoice data request, no
      // success message tied to a sale.
      if (result.success && createPosPaymentDto.is_draft) {
        // CP-POS-CREAR-EDITAR-COBRAR-001 — F.2 · `order.draft_saved`.
        //
        // Emit AFTER the $transaction commits (we are outside it here) so an
        // audit row never claims a save that the DB rolled back. Correlate by
        // `request_id` so support can pivot from a frontend error / X-Request-Id
        // straight to the timeline row. Wrapped in try/catch: a missing audit
        // row is observability debt, never a blocker for an already-persisted
        // draft.
        const draftCtx = RequestContextService.getContext();
        try {
          await this.auditService.logCustom(
            user?.id,
            'order.draft_saved',
            AuditResource.ORDERS,
            {
              order_id: result.order.id,
              order_number: result.order.order_number,
              store_id: createPosPaymentDto.store_id,
              user_id: user?.id,
              request_id: draftCtx?.request_id,
              customer_id: createPosPaymentDto.customer_id ?? null,
              // Carry enough snapshot to reconstruct the save intent without
              // touching the order row again: no payment, no coupon use, no
              // accounting entries — that is exactly the point of a draft.
              has_customer: !!createPosPaymentDto.customer_id,
              requires_payment: false,
              // QUI-783 — same fix as the digital-payment site above: the
              // `orders` table has no `total_amount` column, so that read was
              // always undefined in the audit snapshot. Persisted order here.
              grand_total: result.order.grand_total,
            },
            Number(result.order.id),
          );
        } catch (err) {
          this.logger.warn(
            `[POS] draft_saved audit failed for order #${result.order.id}: ${(err as Error).message}`,
          );
        }

        // QUI-1484 — con «Enviar a cocina al pedir», lo guardado en caja (web o app)
        // va a cocina aquí y la respuesta lo dice, para que la pantalla no lo pida
        // otra vez. Lo del chat lo pide quien crea esa orden, con su propio origen.
        const kitchen_auto_fire =
          !createPosPaymentDto.chat_origin &&
          goesToKitchenOnSave({ channel: 'pos', created_by_user_id: null, delivery_type: createPosPaymentDto.delivery_type })
            ? await awaitKitchenAutoFire(this.eventEmitter, {
                store_id: ctxStoreId,
                order_id: result.order.id,
                source: 'counter',
              })
            : null;

        const draftShippingAdjusted = this.posShippingCostAdjustment(
          createPosPaymentDto,
          result.order,
        );
        return {
          success: true,
          order: result.order,
          message: 'Orden guardada',
          _isDraft: true,
          ...(draftShippingAdjusted
            ? { shipping_cost_adjusted: draftShippingAdjusted }
            : {}),
          ...(kitchen_auto_fire && { kitchen_auto_fire }),
        };
      }

      if (result.success) {
        // Create invoice data request for anonymous/CF sales.
        // QUI-1160: a sale with nothing to charge produces no electronic
        // invoice, so it offers no invoice-data link either. QUI-1528: neither
        // does a sale whose lines a discount left in $0 (request is `null`).
        if (
          !createPosPaymentDto.customer_id &&
          result.order?.id &&
          !committedNoChargeSale
        ) {
          try {
            const invoiceDataRequest =
              await this.invoiceDataRequestsService.createRequestIfBillable(
                createPosPaymentDto.store_id,
                Number(result.order.id),
              );
            if (invoiceDataRequest) {
              result.order.invoice_data_token = invoiceDataRequest.token;
            }
          } catch (err) {
            this.logger.error(
              `Failed to create invoice data request: ${err.message}`,
              err.stack,
            );
          }
        }

        // ─────────────────────────────────────────────────────────────────
        // AQUÍ LA VENTA SE DESACOPLA DE LA TRANSMISIÓN A LA DIAN.
        //
        // Todo lo de arriba ya está confirmado en base de datos: el pedido, el
        // pago, el inventario y el movimiento de caja. `emit()` no espera al
        // oyente, así que a partir de esta línea la facturación electrónica
        // corre por su cuenta y NADA de lo que le pase puede volver acá: ni un
        // timeout de la DIAN, ni un certificado vencido, ni una caída de red
        // pueden dejar al cajero sin poder cobrar al siguiente cliente.
        //
        // Va DESPUÉS del commit y no junto a los otros `emit` de la
        // transacción (paso 4) porque un oyente que lea el pedido antes del
        // COMMIT correría contra él, y sobre todo porque un rollback posterior
        // dejaría un documento fiscal emitido de una venta que nunca existió —
        // y eso la DIAN no lo deshace.
        //
        // El estado resultante se consulta aparte:
        // `GET /store/invoicing/pos/orders/:orderId/fiscal-status`.
        // S7: an abono is not a closed sale. `flow/pay` emits this same event
        // (`emitPosSaleCompletedIfFullyPaid`) when the balance is settled.
        if (result.order?.id && !committedPartialSale) {
          this.eventEmitter.emit(POS_SALE_COMPLETED_EVENT, {
            organization_id: Number(context?.organization_id),
            store_id: ctxStoreId,
            user_id: user?.id,
            order_id: Number(result.order.id),
            order_number: result.order.order_number,
            // La tienda decide si el documento sale solo. Ausente ≡ no: sólo
            // emite sola la tienda que lo encendió (`DEFAULT_POS_AUTO_EMIT`).
            auto_emit:
              (settings as any)?.invoicing?.pos?.auto_emit ??
              DEFAULT_POS_AUTO_EMIT,
          } as PosSaleCompletedEvent);
        }
      }

      // 2b — respuesta multimétodo: `payments[]` con un elemento por tramo,
      // misma forma que `payment` (que sigue siendo el primero). Sólo en
      // multi (2+ tramos): el escalar/digital/crédito conserva su respuesta
      // histórica byte a byte.
      const legsForResponse = (result as any)._leg_payments;
      if (Array.isArray(legsForResponse) && legsForResponse.length > 1) {
        (result as any).payments = legsForResponse.map((leg: any) => ({
          id: leg.id,
          amount: leg.amount,
          payment_method: leg.payment_method,
          status: leg.status,
          transaction_id: leg.transaction_id,
          change: leg.change,
          nextAction: leg.nextAction,
        }));
      }

      // Interno del fan-out post-commit (2a): no es parte del contrato HTTP.
      delete (result as any)._leg_payments;

      // r3 — dentro del margen se cobró el envío calculado y no el enviado:
      // la respuesta lo dice para que la caja pueda avisarlo.
      const shippingAdjusted = this.posShippingCostAdjustment(
        createPosPaymentDto,
        result?.order,
      );
      if (shippingAdjusted) {
        (result as any).shipping_cost_adjusted = shippingAdjusted;
      }

      // QUI-1341 — con la venta nueva en firme se cancela la que reemplaza.
      if (replacedSale && result.success) {
        (result as any).replaced_order = await this.creditSaleReplacement!.cancelReplaced(
          replacedSale,
          result.order,
        );
      }

      return result;
  }

  /**
   * QUI-1341 — condiciones de una venta que reemplaza otra a crédito, revisadas
   * antes de abrir la transacción. Devuelve la anterior con lo que dice quién la
   * vendió, o `null` si la venta no reemplaza a ninguna.
   */
  private async loadReplacedSale(
    dto: CreatePosPaymentDto,
    storeId: number,
    user: any,
  ): Promise<OrderSellerRef | null> {
    if (dto.replaces_order_id == null) return null;
    if (!this.creditSaleReplacement) {
      throw new VendixHttpException(ErrorCodes.ORD_REPLACE_NOT_AVAILABLE_001);
    }
    // Un borrador no confirma nada: cancelar la anterior sería perderla.
    if (dto.is_draft === true) {
      throw new VendixHttpException(ErrorCodes.ORD_REPLACE_SALE_001);
    }
    // Reemplazar cancela la venta anterior: pide el mismo permiso que «Cancelar».
    if (!this.hasActivePermission(user, 'store:orders:order_flow:create')) {
      throw new VendixHttpException(
        ErrorCodes.AUTH_PERM_001,
        'No tienes permiso para cancelar la venta a crédito que esta reemplaza.',
      );
    }
    return this.prisma.orders.findFirst({
      where: { id: dto.replaces_order_id, store_id: storeId },
      select: ORDER_SELLER_SELECT,
    });
  }

  /**
   * Create order installments for credit sales. Runs inside the sale
   * transaction (`ctx.db`); without `ctx` it falls back to `this.prisma` and
   * records no cash movement (legacy/spec call shape).
   *
   * QUI-1159 — el abono inicial se registra como pago de la orden en crédito
   * LIBRE y en CUOTAS (antes el libre lo descartaba en silencio). Todo se
   * valida antes de escribir: un abono inválido, una transferencia sin cuenta
   * o una cuenta ajena rechazan y la venta entera hace rollback. Devuelve el
   * abono registrado (para su asiento post-commit) o `null` si no hubo.
   */
  private async createOrderInstallments(
    dto: CreatePosPaymentDto,
    order: { id: number | bigint; total_amount: Prisma.Decimal | number | string },
    ctx?: {
      db: Prisma.TransactionClient;
      user_id: number;
      store_id: number;
      cash_register_enabled: boolean;
    },
  ): Promise<CreditInitialPaymentRecord | null> {
    const db: Prisma.TransactionClient | StorePrismaService =
      ctx?.db ?? this.prisma;
    const creditType = dto.credit_type || 'installments';
    const orderId =
      typeof order.id === 'object' ? Number(order.id) : Number(order.id);
    // processPosPayment projects persisted orders.grand_total as
    // result.order.total_amount; this is not the client's DTO estimate.
    const persistedTotal = new Prisma.Decimal(order.total_amount);
    const orderTotal = persistedTotal.toNumber();

    const updateData: Record<string, any> = {
      credit_type: creditType,
      remaining_balance: persistedTotal,
      total_paid: 0,
    };
    let initialRecord: CreditInitialPaymentRecord | null = null;

    if (dto.installment_terms) {
      const terms = dto.installment_terms;
      // Normalize interest rate: if > 1, treat as percentage (e.g., 12 → 0.12)
      const rawRate = terms.interest_rate || 0;
      const interestRate = rawRate > 1 ? rawRate / 100 : rawRate;
      const interestType = terms.interest_type || 'simple';

      if (interestRate > 0) {
        updateData.interest_rate = interestRate;
        updateData.interest_type = interestType;
      }

      const initialPayment = terms.initial_payment || 0;
      // Validación completa del abono ANTES de crear cuotas, pagos o saldo.
      const initial =
        initialPayment > 0
          ? await this.resolveCreditInitialPayment(
              dto,
              initialPayment,
              orderTotal,
              db,
              ctx,
            )
          : null;
      // Subtract initial payment from total BEFORE financing the balance
      const amountToFinance =
        Math.round((orderTotal - initialPayment) * 100) / 100;

      if (creditType === 'installments') {
        const schedule = calculateSchedule({
          total_amount: amountToFinance,
          num_installments: terms.num_installments,
          frequency: terms.frequency,
          first_installment_date: new Date(terms.first_installment_date),
          interest_rate: interestRate,
          interest_type: interestType as 'simple' | 'compound',
        });

        const totalInstallments = schedule.reduce(
          (sum, item) => sum + item.installment_value,
          0,
        );
        // total_with_interest = initial payment + sum of all installments (which include interest on financed amount)
        updateData.total_with_interest =
          Math.round((initialPayment + totalInstallments) * 100) / 100;
        updateData.remaining_balance =
          Math.round(totalInstallments * 100) / 100;

        // Create installments (calculated on amount AFTER initial payment)
        for (const item of schedule) {
          await db.order_installments.create({
            data: {
              order_id: orderId,
              installment_number: item.installment_number,
              amount: item.installment_value,
              capital_amount: item.capital_value,
              interest_amount: item.interest_value,
              due_date: item.due_date,
              state: 'pending',
              amount_paid: 0,
              remaining_balance: item.installment_value,
            },
          });
        }
      } else if (interestRate > 0) {
        // Free credit with interest: el interés corre sobre lo financiado
        // (total − abono), igual que en cuotas.
        const financedWithInterest =
          Math.round(amountToFinance * (1 + interestRate) * 100) / 100;
        updateData.total_with_interest =
          Math.round((initialPayment + financedWithInterest) * 100) / 100;
        updateData.remaining_balance = financedWithInterest;
      } else if (initialPayment > 0) {
        updateData.remaining_balance = persistedTotal.minus(initialPayment);
      }

      // Register initial payment record if provided
      if (initial) {
        const transactionId = `pos_credit_init_${Date.now()}_${Math.random().toString(36).substring(2, 8)}`;
        const initialPaymentRow = await db.payments.create({
          data: {
            order_id: orderId,
            amount: initialPayment,
            currency: 'COP',
            state: 'succeeded',
            transaction_id: transactionId,
            paid_at: new Date(),
            store_payment_method_id: terms.initial_payment_method_id || null,
            collected_by_user_id: currentCollectorUserId(),
            // QUI-1159 — cuenta de destino validada de la transferencia.
            bank_account_id: initial.bank_account_id,
            gateway_response: {
              payment_type: 'direct',
              ...(terms.initial_payment_reference?.trim()
                ? { reference: terms.initial_payment_reference.trim() }
                : {}),
              metadata: { is_initial_credit_payment: true },
            },
          },
        });

        // B09: el pago inicial en mostrador deja su `sale` en la caja de
        // quien vende, con la misma política que el POS y `flow/pay`.
        if (ctx?.cash_register_enabled) {
          await this.recordInitialPaymentSale(
            ctx,
            orderId,
            initialPaymentRow.id,
            initialPayment,
            initial.method,
          );
        }

        updateData.total_paid = initialPayment;
        initialRecord = {
          payment_id: initialPaymentRow.id,
          amount: initialPayment,
          store_payment_method_id: terms.initial_payment_method_id ?? null,
          bank_account_id: initial.bank_account_id,
        };
      }
    }

    // Update the order with credit fields
    await db.orders.update({
      where: { id: orderId },
      data: updateData,
    });

    return initialRecord;
  }

  /** QUI-1398 — intereses de la venta tal como quedaron en la deuda del cliente. */
  private async creditSaleInterest(db: Prisma.TransactionClient, orderId: number): Promise<number> {
    const sale = await db.orders.findFirst({
      where: { id: orderId },
      select: { grand_total: true, total_with_interest: true },
    });
    if (sale?.total_with_interest == null) return 0;
    return new Prisma.Decimal(sale.total_with_interest)
      .minus(sale.grand_total)
      .toDecimalPlaces(2)
      .toNumber();
  }

  /**
   * QUI-1159 — valida el abono inicial de una venta a crédito sin escribir
   * nada: menor que el total, medio de pago de ESTA tienda (obligatorio con
   * caja habilitada, BL-2) y, si es transferencia, cuenta bancaria de destino
   * obligatoria y validada contra la tienda (QUI-728).
   *
   * Excepción legado: si el método solo puede recibir en cuentas legado (las
   * que dejó la migración de QUI-728 sin `bank_accounts.id`), la transferencia
   * sin cuenta se acepta como en el cobro normal: el pago queda sin
   * `bank_account_id` («Pagos sin asignar») y el asiento cae a la cuenta del
   * medio de pago. Sin ninguna cuenta configurada se sigue rechazando.
   */
  private async resolveCreditInitialPayment(
    dto: CreatePosPaymentDto,
    initialPayment: number,
    orderTotal: number,
    db: Prisma.TransactionClient | StorePrismaService,
    ctx?: { store_id: number; cash_register_enabled: boolean },
  ): Promise<{
    method: CreditInitialPaymentMethod | null;
    bank_account_id: number | null;
  }> {
    const terms = dto.installment_terms!;
    if (Math.round(initialPayment * 100) >= Math.round(orderTotal * 100)) {
      throw new VendixHttpException(
        ErrorCodes.PAY_CREDIT_INITIAL_EXCEEDS_TOTAL_001,
        'El abono inicial debe ser menor que el total de la venta a crédito',
      );
    }
    // BL-2: con caja habilitada el abono deja un `sale`; sin medio de pago no
    // se puede clasificar.
    if (ctx?.cash_register_enabled && !terms.initial_payment_method_id) {
      throw new VendixHttpException(
        ErrorCodes.PAY_CREDIT_INITIAL_METHOD_REQUIRED_001,
        'Elige el medio de pago de la cuota inicial',
      );
    }
    if (!terms.initial_payment_method_id) {
      return { method: null, bank_account_id: null };
    }

    const store_id = ctx?.store_id ?? dto.store_id;
    if (!store_id) {
      throw new VendixHttpException(
        ErrorCodes.PAY_CREDIT_INITIAL_METHOD_REQUIRED_001,
        'No se pudo validar el medio de pago del abono sin la tienda',
      );
    }
    const method: CreditInitialPaymentMethod | null =
      await db.store_payment_methods.findFirst({
        where: { id: terms.initial_payment_method_id, store_id },
        include: {
          system_payment_method: {
            select: { type: true, processing_mode: true },
          },
        },
      });
    if (!method) {
      throw new VendixHttpException(
        ErrorCodes.PAY_CREDIT_INITIAL_METHOD_REQUIRED_001,
        'El medio de pago del abono no está disponible en esta tienda',
      );
    }

    if (method.system_payment_method?.type !== 'bank_transfer') {
      return { method, bank_account_id: null };
    }
    if (!terms.initial_payment_bank_account_id) {
      if (hasLegacyBankTransferAccount(method.custom_config)) {
        return { method, bank_account_id: null };
      }
      throw new VendixHttpException(
        ErrorCodes.PAY_CREDIT_INITIAL_BANK_ACCOUNT_REQUIRED_001,
        'Elige la cuenta bancaria a la que el cliente transfirió el abono',
      );
    }
    try {
      const account = await this.paymentGateway.resolveAndValidateBankAccount(
        terms.initial_payment_bank_account_id,
        store_id,
        db,
      );
      return { method, bank_account_id: account.id };
    } catch (error) {
      if (error instanceof PaymentError) {
        const mapped = LEGACY_TO_NEW[error.code];
        throw new VendixHttpException(mapped, error.message, error.details);
      }
      throw error;
    }
  }

  private async recordInitialPaymentSale(
    ctx: {
      db: Prisma.TransactionClient;
      user_id: number;
      store_id: number;
    },
    orderId: number,
    paymentId: number,
    amount: number,
    method: CreditInitialPaymentMethod | null,
  ) {
    const methodType = method?.system_payment_method?.type;
    if (
      !shouldRecordCashMovement(
        methodType,
        method?.system_payment_method?.processing_mode,
      )
    ) {
      return;
    }
    const session = await this.sessionsService.getActiveSession(ctx.user_id);
    if (!session) {
      throw new VendixHttpException(
        ErrorCodes.CASH_SESSION_REQUIRED_001,
        'No hay una caja abierta para registrar el pago inicial.',
      );
    }
    await this.movementsService.recordSaleMovement(
      session.id,
      {
        store_id: ctx.store_id,
        user_id: ctx.user_id,
        amount,
        payment_method: methodType as string,
        order_id: orderId,
        payment_id: paymentId,
      },
      ctx.db,
    );
  }

  private hasActivePermission(user: any, permissionName: string): boolean {
    const roles = user?.roles || [];
    if (roles.includes('super_admin') || roles.includes('SUPER_ADMIN')) {
      return true;
    }

    return (user?.permissions || []).some(
      (permission: any) =>
        permission?.name === permissionName && permission?.status === 'active',
    );
  }

  private requireActivePermission(user: any, permissionName: string): void {
    if (!this.hasActivePermission(user, permissionName)) {
      throw new VendixHttpException(
        ErrorCodes.AUTH_PERM_001,
        'No tienes permiso para realizar esta operación en POS.',
      );
    }
  }

  /** Hotfix pos-direccion-cliente (P2): precio de envío a mano. */
  private requireShippingPriceOverride(user: any): void {
    // r4 — misma regla que el editor y la API de órdenes.
    if (!hasShippingPriceOverridePermission(user)) {
      throw new VendixHttpException(
        ErrorCodes.AUTH_PERM_001,
        'No tienes permiso para cambiar el precio del envío.',
      );
    }
  }

  /**
   * Hotfix pos-direccion-cliente (r2) — un `shipping_cost` que no sale de la
   * tarifa ni de `manual_shipping_price` es un precio puesto a mano. Devuelve
   * el costo a cobrar:
   * - con `store:pos:shipping_price_override` ⇒ el enviado (se audita aparte);
   * - el mismo que ya tiene guardado la orden adoptada, con constancia de que
   *   lo fijó alguien con permiso (r4, ver `posPersistedShippingGuard`) ⇒ el
   *   enviado; cobrar el borrador no lo cambia;
   * - sin permiso y a ≤ `MAX_SHIPPING_COST_DIFF_WITHOUT_OVERRIDE` del
   *   calculado ⇒ el calculado (redondeo);
   * - sin permiso y más lejos ⇒ rechaza el cobro.
   *
   * r3 — `calculated = null`: la tarifa no es `flat` y el servidor no la
   * puede recotizar (sin dirección con país, fuera de las opciones,
   * `carrier_calculated`). Sin permiso cuenta como $0 calculado: dentro del
   * margen se cobra $0 y más lejos se rechaza con un mensaje que lo explica.
   */
  private resolveUnauthorizedShippingCost(
    sent: number,
    calculated: number | null,
    guard: PosShippingPriceGuard,
  ): number {
    if (guard.can_override_price) return sent;
    if (
      guard.persisted_cost != null &&
      !differsByAtLeastCents(sent, guard.persisted_cost, 1)
    ) {
      return sent;
    }
    const diff = Math.abs(this.roundMoney(sent - (calculated ?? 0)));
    if (diff > MAX_SHIPPING_COST_DIFF_WITHOUT_OVERRIDE && calculated == null) {
      throw new VendixHttpException(
        ErrorCodes.PAY_VALIDATE_001,
        `No se pudo calcular el envío de esta tarifa para la dirección, así que no se puede cobrar ${sent}. ` +
          'Revisa la dirección de entrega o pide a un usuario con permiso que ponga el precio a mano.',
        {
          expected_shipping_cost: null,
          client_shipping_cost: sent,
          max_allowed_diff: MAX_SHIPPING_COST_DIFF_WITHOUT_OVERRIDE,
        },
      );
    }
    if (diff > MAX_SHIPPING_COST_DIFF_WITHOUT_OVERRIDE) {
      throw new VendixHttpException(
        ErrorCodes.PAY_VALIDATE_001,
        `El costo del envío (${sent}) no coincide con el de la tarifa (${calculated}). ` +
          'Vuelve a calcular el envío o pide a un usuario con permiso que ponga el precio a mano.',
        {
          expected_shipping_cost: calculated,
          client_shipping_cost: sent,
          max_allowed_diff: MAX_SHIPPING_COST_DIFF_WITHOUT_OVERRIDE,
        },
      );
    }
    return calculated ?? 0;
  }

  /**
   * Hotfix pos-direccion-cliente (r3) — `{ sent, charged }` cuando el envío
   * guardado en la orden no es el `shipping_cost` que mandó la caja (ajuste
   * al calculado dentro del margen); `null` si coinciden o no aplica (mesa).
   */
  private posShippingCostAdjustment(
    dto: CreatePosPaymentDto,
    order: { shipping_cost?: unknown } | null | undefined,
  ): { sent: number; charged: number } | null {
    if (dto.table_id != null || dto.table_session_id != null) return null;
    if (dto.shipping_cost == null || order?.shipping_cost == null) return null;
    const sent = this.roundMoney(Number(dto.shipping_cost));
    const charged = this.roundMoney(Number(order.shipping_cost));
    if (!Number.isFinite(sent) || !Number.isFinite(charged)) return null;
    return differsByAtLeastCents(sent, charged, 1) ? { sent, charged } : null;
  }

  /**
   * Hotfix pos-direccion-cliente (r3) — el cobro conserva la tarifa, la
   * dirección de envío y el cliente que tenía guardados la orden adoptada.
   */
  private samePosShippingContext(
    dto: Pick<
      CreatePosPaymentDto,
      'shipping_rate_id' | 'shipping_address_id' | 'customer_id'
    >,
    order: {
      shipping_rate_id?: number | null;
      shipping_address_id?: number | null;
      customer_id?: number | null;
    },
  ): boolean {
    const id = (value: unknown): number | null =>
      value == null ? null : Number(value);
    return (
      id(dto.shipping_rate_id) === id(order.shipping_rate_id) &&
      id(dto.shipping_address_id) === id(order.shipping_address_id) &&
      id(dto.customer_id) === id(order.customer_id)
    );
  }

  /**
   * Hotfix pos-direccion-cliente (r4) — datos del envío guardado en la orden
   * adoptada para `PosShippingPriceGuard`. El costo guardado solo queda
   * exento de la regla del permiso si, además de conservar tarifa, dirección
   * y cliente, el último evento `shipping_price_overridden` de la orden
   * registra ese mismo costo: ese evento solo lo deja un usuario con
   * `store:pos:shipping_price_override` (POS, editor y API de órdenes). Un
   * costo puesto por otra vía (p. ej. `POST /store/orders` sin el permiso)
   * no tiene esa constancia y sigue la regla normal. El impuesto de envío de
   * la orden viaja aparte para no perderlo al cobrarla.
   */
  private async posPersistedShippingGuard(
    tx: any,
    dto: CreatePosPaymentDto,
    store_id: number,
    order: any,
  ): Promise<Omit<PosShippingPriceGuard, 'can_override_price'>> {
    if (!order || !this.samePosShippingContext(dto, order)) {
      return { persisted_cost: null, persisted_tax: null };
    }
    const cost = this.roundMoney(Number(order.shipping_cost ?? 0));
    const taxAmount = this.roundMoney(Number(order.shipping_tax_amount ?? 0));
    const persisted_tax =
      taxAmount > 0 &&
      order.shipping_tax_rate_id != null &&
      order.shipping_tax_type != null
        ? {
            snapshot: {
              shipping_tax_rate_id: Number(order.shipping_tax_rate_id),
              shipping_tax_name: String(order.shipping_tax_name ?? ''),
              shipping_tax_type: order.shipping_tax_type,
              shipping_tax_rate: Number(order.shipping_tax_rate ?? 0),
              shipping_tax_amount: taxAmount,
            } as ShippingTaxSnapshot,
            is_inclusive:
              order.shipping_tax_is_inclusive == null
                ? null
                : Boolean(order.shipping_tax_is_inclusive),
          }
        : null;
    if (cost <= 0 || typeof tx?.order_events?.findFirst !== 'function') {
      return { persisted_cost: null, agreed_cost: cost, persisted_tax };
    }
    const lastOverride = await tx.order_events.findFirst({
      where: {
        order_id: order.id,
        store_id,
        event_type: 'shipping_price_overridden',
      },
      orderBy: { id: 'desc' },
      select: { amount: true },
    });
    const proven =
      lastOverride?.amount != null &&
      !differsByAtLeastCents(Number(lastOverride.amount), cost, 1);
    return { persisted_cost: proven ? cost : null, agreed_cost: cost, persisted_tax };
  }

  /**
   * Flujos P1.3 (`order.discount`): the discount of a POS sale (promotions +
   * coupon, as the server computed it) against the governing threshold. The
   * request is identified by what the cashier is charging, so repeating the
   * same sale finds the same request; nothing is replayed by the worker.
   */
  private async enforcePosDiscountApproval(
    dto: CreatePosPaymentDto,
    order: {
      order_number?: string | null;
      discount_amount?: unknown;
      grand_total?: unknown;
    },
  ): Promise<GateDecision> {
    const discount = this.roundMoney(Number(order.discount_amount ?? 0));
    if (!(discount > 0)) return { status: 'free' };
    if (!(await operationIsGoverned(this.prisma, 'order.discount', discount))) {
      return { status: 'free' };
    }
    const grandTotal = this.roundMoney(Number(order.grand_total ?? 0));
    const existingOrderId = dto.order_id ?? null;
    return enforceApproval(this.prisma, {
      operation: 'order.discount',
      entity_type: 'order',
      entity_id: existingOrderId ?? 0,
      amount: discount,
      context: {
        order_id: existingOrderId,
        // A new sale has no number until it is saved.
        order_number: existingOrderId ? (order.order_number ?? null) : null,
        discount_amount: discount,
        grand_total: grandTotal,
      },
      request: {
        method: GATE_RETRY_BY_REQUESTER,
        args: [
          {
            sale: 'pos',
            order_id: existingOrderId,
            table_id: dto.table_id ?? null,
            table_session_id: dto.table_session_id ?? null,
            customer_id: dto.customer_id ?? null,
            coupon_code: dto.coupon_code ?? null,
            items: (dto.items ?? []).map((item) => [
              item.product_id ?? null,
              item.product_variant_id ?? null,
              Number(item.quantity),
              Number(item.unit_price),
            ]),
            discount_amount: discount,
            grand_total: grandTotal,
          },
        ],
      },
    });
  }

  private roundMoney(value: number): number {
    return Math.round((Number(value || 0) + Number.EPSILON) * 100) / 100;
  }

  /**
   * Recalculate promotional discounts for a POS sale using `PromotionEngineService.quoteDiscounts`.
   *
   * Backend is the source of truth: it ignores any `discount_amount` sent by
   * the frontend and only honours `promotion_ids` (manual promotions) plus
   * auto-applied promotions. Returns the full quote result including the
   * `order_promotions_snapshot` ready to persist 1 row per applied promotion.
   *
   * Promotions are quoted on the tax-inclusive unit price, the same one the
   * cashier sees and the order editor and the table check use. POS only sends
   * `final_unit_price` when the cashier edited it, so the caller passes the
   * line the server resolved for each item (`chargedRows`).
   */
  private async calculatePosPromotionQuote(
    dto: CreatePosPaymentDto,
    /**
     * Orden YA existente que se cobra (borrador adoptado, cierre de mesa): sus
     * propios usos (`order_promotions` y su parte de `usage_count`) no cuentan
     * contra `usage_limit`/`per_customer_limit`. Sin esto, una promo de cupo 1
     * aplicada al guardar el borrador desaparecía al cobrarlo.
     */
    existingOrderId: number | null = null,
    /**
     * Cuenta de mesa: líneas YA persistidas de la orden, cotizadas junto a
     * `dto.items` (en el cobro desde la mesa `dto.items` viene vacío y sin
     * ellas el motor recibía 0 ítems). Su `line_id` es el índice en
     * `[...existingItems, ...newItems]`; los de `dto.items` arrancan en
     * `lineOffset`.
     */
    persisted: { items: PromotionQuoteItemInput[]; lineOffset: number } = {
      items: [],
      lineOffset: 0,
    },
    /**
     * QUI-1435 — la línea que se cobra por cada una de `dto.items`, ya resuelta
     * por el servidor: de ella salen el precio con impuesto, el peso y el
     * empaque. Sin ubicar, cae a lo declarado.
     */
    chargedRows: ReadonlyArray<any> = [],
  ): Promise<PromotionQuoteResult> {
    // Las líneas de una orden guardada llegan sin categorías: sin completarlas,
    // una promoción de categoría no encontraba sus productos al cobrar.
    // En una venta nueva las manda la caja: no se gasta la consulta.
    const hasCategories = (item: { category_id?: number; category_ids?: number[] }) =>
      (item.category_ids?.length ?? 0) > 0 || item.category_id != null;
    const loadedCategoryIds = await loadCategoryIdsByProduct(
      this.prisma,
      (existingOrderId != null ? dto.items || [] : [])
        .filter((item) => item.product_id && !hasCategories(item))
        .map((item) => Number(item.product_id)),
    ).catch(() => new Map<number, number[]>());
    const dtoItems: PromotionQuoteItemInput[] = (dto.items || [])
      .map((item, index) => ({ item, index }))
      .filter(({ item }) => item.product_id)
      .map(({ item, index }) => ({
        item,
        index,
        weight: Number(chargedRows[index]?.weight ?? item.weight ?? 0),
        // El empaque de la línea que se cobra, no el que declara la pantalla (la
        // app móvil no lo manda).
        pack: resolveLinePackSize(chargedRows[index] ?? item),
      }))
      .map(({ item, index, weight, pack }) => ({
        line_id: persisted.lineOffset + index,
        product_id: item.product_id as number,
        variant_id: item.product_variant_id ?? null,
        category_id: item.category_id ?? null,
        category_ids: hasCategories(item)
          ? (item.category_ids ?? null)
          : (loadedCategoryIds.get(Number(item.product_id)) ?? null),
        unit_price: Number(
          this.posLineUnitGross(chargedRows[index]) ??
            item.final_unit_price ??
            item.unit_price ??
            0,
        ),
        quantity: Number(item.quantity || 0),
        applied_price_tier_id: item.applied_price_tier_id ?? null,
        // Solo una caja lo lleva. En una línea de PESO cuenta 1 y el dinero
        // sale del peso: precio del kilo × pesada.
        stock_units_consumed:
          pack > 1 && !(weight > 0) ? Number(item.quantity || 0) * pack : null,
        ...(weight > 0 ? { weight } : {}),
      }));
    const input: PromotionQuoteInput = {
      customer_id: dto.customer_id ?? null,
      exclude_order_id: existingOrderId,
      manual_promotion_ids: Array.isArray(dto.promotion_ids)
        ? dto.promotion_ids
        : [],
      // `line_id` = índice ORIGINAL en `dto.items` (antes de filtrar los ítems
      // custom): es el que usa el reparto por línea del descuento (F1) para
      // devolver cada `items[].promotion_discount` a su línea de la orden.
      items: [...persisted.items, ...dtoItems],
    };

    // Promociones por código YA aplicadas a esta orden (borrador adoptado o
    // mesa): se conservan como manuales al cobrarla, aunque el POS no reenvíe
    // el código. Al cobrar por `order_id`, la caja sí declara el suyo: la de un
    // código que se quitó o cambió no vuelve.
    if (existingOrderId != null) {
      try {
        const own = await this.prisma.order_promotions.findMany({
          where: { order_id: existingOrderId, discount_amount: { gt: 0 } },
          select: ORDER_PROMOTION_CODE_SELECT,
        });
        input.manual_promotion_ids = Array.from(
          new Set([
            ...(input.manual_promotion_ids ?? []),
            ...keptOrderPromotionIds(own, {
              coupon_code: dto.order_id != null ? dto.coupon_code : undefined,
              promotion_ids: dto.promotion_ids,
            }),
          ]),
        );
      } catch {
        // Sin la lectura se cotiza como antes.
      }
    }

    // Casilla única de código: si el código no es un cupón pero sí una
    // promoción, entra al motor como promoción manual. Sus errores (fuera de
    // día, sin cupo, no aplica…) se muestran al cajero, igual que un cupón
    // inválido (QUI-783): nunca se cobra distinto de lo mostrado.
    const codePromotionId = await this.resolveCodePromotionId(dto);
    if (codePromotionId != null) {
      const { quote } = await this.promotionEngine.quoteWithPromotionCode(
        input,
        codePromotionId,
      );
      return quote;
    }

    try {
      return await this.promotionEngine.quoteDiscounts(input);
    } catch (error) {
      this.logger.warn(
        `[POS] quoteDiscounts failed, falling back to no-discount: ${
          (error as Error).message
        }`,
      );
      const subtotal = input.items.reduce(
        (sum, item) => sum + item.unit_price * item.quantity,
        0,
      );
      return {
        subtotal: this.roundMoney(subtotal),
        total_discount: 0,
        promotional_subtotal: this.roundMoney(subtotal),
        applied_promotions: [],
        items: [],
        order_promotions_snapshot: [],
        tier_progress: [],
      };
    }
  }

  /**
   * Id de la promoción cuando el código de la casilla de cupón NO es un cupón
   * sino una promoción (cupón primero). `null` si no hay código o es cupón.
   */
  private async resolveCodePromotionId(
    dto: CreatePosPaymentDto,
  ): Promise<number | null> {
    const code = (dto.coupon_code || '').trim();
    if (!code) return null;
    const target = await this.promotionEngine.resolveDiscountCode(code);
    return target.kind === 'promotion' ? target.promotion_id : null;
  }

  /**
   * Recalculate coupon discount server-side via `CouponsService.validate`.
   *
   * Coupons are independent of promotions: their discount stacks on top of the
   * promotional discount but is capped so the combined discount does not
   * exceed the items subtotal. Returns an object with the validated
   * coupon_id/code plus the recalculated `discount_amount` (0 if no coupon
   * code was sent).
   *
   * If a coupon code IS sent but the backend rejects it (CPN_FIND_001 /
   * CPN_EXPIRED_001 / CPN_LIMIT_001 / CPN_LIMIT_002 / CPN_MIN_001 /
   * CPN_APPLY_001 / CPN_VALIDATE_001) the error is RE-THROWN to the cashier
   * (no silent swallow) so the UI can show the precise reason and the cashier
   * can fix or remove the coupon before retrying. Previously the catch
   * silently set discount_amount=0, which made the system charge the full
   * subtotal even though the UI displayed the discounted total — the cashier
   * would then hit "el monto recibido no puede ser menor al total de la
   * orden" and the customer was overcharged (QUI-783).
   *
   * QUI-783 round 2 — the POS frontend's `processSaleWithPayment` sends
   * `coupon_id` but the cart state never populates `coupon_code`. Falling
   * back to the DB lookup by `coupon_id` keeps the discount applied even
   * when only the id arrives. Server-side validation still runs, so a
   * disabled/expired/over-used coupon is rejected with the same CPN_* error.
   */
  private async calculatePosCouponDiscount(
    dto: CreatePosPaymentDto,
    /**
     * F-017 — subtotal **BRUTO** (base + impuesto), no la base gravable.
     *
     * Decisión de negocio, registrada: el cupón se evalúa sobre la cifra que
     * el cliente ve. `minimum_purchase_amount` es un umbral discreto, así que
     * pasarle el neto haría desaparecer cupones que hoy aplican —un cupón de
     * «10 % en compras > $6.000.000» sobre la orden canónica deja de aplicar
     * con 5.200.000 neto y el cliente paga más de lo que la pantalla le
     * prometió, sin error ni log. Además `cartItems[].line_total` es bruto:
     * mezclar las dos magnitudes en la misma llamada era el defecto que este
     * parámetro cierra.
     */
    productsSubtotalGross: number,
    promotionsDiscount: number,
    /**
     * QUI-650 — orden YA existente que se cobra (POS adoptado, cierre de
     * mesa). Su cupón, aunque luego se haya desactivado o eliminado, ya está
     * aplicado: se cotiza igual y nunca bloquea el cobro.
     */
    existingOrderId: number | null = null,
    /**
     * Bruto pre-descuento de cada línea de `dto.items`, ya resuelto por el
     * servidor (peso, docena, caja, adiciones). `null` en una línea = sin
     * ubicar: cae al precio declarado.
     */
    lineGross: ReadonlyArray<number | null> = [],
    /** Promoción que le tocó a cada línea de `dto.items`; `null` = sin ubicar. */
    linePromotion: ReadonlyArray<number | null> = [],
    /**
     * QUI-1492 — líneas que la cuenta de la mesa ya tenía guardadas. Un premio también
     * puede descontar una de ellas; los demás cupones no las miran, como siempre.
     */
    savedLines: ReadonlyArray<RewardSaleLine> = [],
  ): Promise<PosCouponInfo> {
    // Un código que resultó ser una PROMOCIÓN ya se cotizó en el motor de
    // promociones (`calculatePosPromotionQuote`): aquí no es cupón.
    if ((await this.resolveCodePromotionId(dto)) != null) {
      return { coupon_id: null, coupon_code: null, discount_amount: 0 };
    }

    // Los códigos se guardan en mayúsculas, como al aplicarlo desde el detalle.
    let code = (dto.coupon_code || '').trim().toUpperCase();
    let orderCouponId: number | null = null;
    let orderCustomerId: number | null = null;
    // `coupon_code: null` = la persona quitó el cupón. Si solo no llegó, el premio que la
    // orden ya tiene se conserva (QUI-1492); los demás cupones siguen como siempre.
    if (existingOrderId != null && (dto.coupon_code !== null || dto.coupon_id != null)) {
      const existing = await this.prisma.orders.findFirst({
        where: { id: existingOrderId },
        select: {
          coupon_id: true,
          customer_id: true,
          coupon: { select: { code: true, loyalty_reward_id: true } },
        },
      });
      orderCouponId = existing?.coupon_id ?? null;
      orderCustomerId = existing?.customer_id ?? null;
      if (!code && dto.coupon_id == null && existing?.coupon?.loyalty_reward_id != null) {
        code = existing.coupon.code;
      }
    }

    // QUI-783 round 2 — fallback: si el frontend manda `coupon_id` pero no
    // `coupon_code`, resolver el código desde la DB. No cambiamos el contrato
    // del DTO (sigue documentado como @deprecated en favor de coupon_code);
    // simplemente dejamos de devolver discount=0 cuando el id sí identifica
    // un cupón válido. Esto evita el ciclo "UI muestra descuento, backend
    // cobra sin descuento" que producía el error de cash validation.
    if (!code && dto.coupon_id != null) {
      try {
        const found = await this.prisma.coupons.findFirst({
          where: { id: Number(dto.coupon_id), is_active: true },
          select: { code: true },
        });
        if (found?.code) {
          code = found.code;
        } else if (
          orderCouponId != null &&
          orderCouponId === Number(dto.coupon_id)
        ) {
          // QUI-650 — el cupón de la orden se desactivó después de aplicarse.
          const own = await this.prisma.coupons.findFirst({
            where: { id: orderCouponId },
            select: { code: true },
          });
          code = own?.code ?? '';
        }
      } catch {
        // Lookup failure is non-fatal — fall through to the no-coupon path.
      }
    }

    if (!code) {
      return { coupon_id: null, coupon_code: null, discount_amount: 0 };
    }

    try {
      const remainingSubtotal = Math.max(
        0,
        this.roundMoney(productsSubtotalGross - promotionsDiscount),
      );
      const couponLines = (dto.items || [])
        .map((item, index) => ({ item, index }))
        .filter(({ item }) => item.product_id);
      const cartItems = couponLines
        .map(({ item, index }) => {
          const resolved = lineGross[index] ?? null;
          // F-017 — el cupón se evalúa contra el BRUTO, la cifra que el
          // cliente ve en pantalla y sobre la que se le prometió el
          // descuento. `final_unit_price` YA es bruto; el fallback tenía que
          // dejar de serlo cuando `unit_price` pasó de bruto a neto en la
          // línea exclusiva, así que le devuelve su impuesto.
          const declaredGross =
            item.final_unit_price != null
              ? Number(item.final_unit_price)
              : null;
          const unitGross =
            declaredGross ??
            Number(item.unit_price || 0) + Number(item.tax_amount_item || 0);
          // V12 — un cupón de producto o categoría descuenta sobre lo que vale
          // la línea, no sobre `precio del kilo × gramos`: con eso, un 10 %
          // sobre 500 g regalaba la venta entera.
          return {
            product_id: item.product_id as number,
            variant_id: item.product_variant_id ?? null,
            quantity: Number(item.quantity || 0),
            weight: item.weight == null ? null : Number(item.weight),
            category_id: item.category_id,
            category_ids: item.category_ids,
            line_total:
              resolved ??
              this.roundMoney(
                unitGross *
                  (Number(item.weight || 0) > 0
                    ? Number(item.weight)
                    : resolvePriceUnits(
                        Number(item.quantity || 0),
                        (item as any).price_unit_quantity,
                      )),
              ),
            promotion_discount: linePromotion[index] ?? 0,
          };
        });

      // Solo el cobro de una orden existente pasa opciones: la venta nueva
      // valida igual que siempre.
      const keepOpts =
        existingOrderId != null
          ? {
              excludeOrderId: existingOrderId,
              orderCouponId,
              keepInactiveUsedByOrder: true,
            }
          : null;
      const validateDto = {
        code,
        cart_subtotal: remainingSubtotal,
        customer_id: dto.customer_id,
        items: cartItems,
        // CP-POS-CREAR-EDITAR-COBRAR-001 — F.2 · Round 2 MAJOR M6.
        // Pin `store_id` so the coupon validation knows WHICH tenant's
        // coupon pool to look in. The DTO's `validate` shape doesn't
        // declare this field yet, hence the `as any` carry-over from
        // the previous line; the service-side method reads from the
        // object directly and ignores unknown keys via `forbidNonWhitelisted`
        // being off in the inner ValidationPipe-less call path.
        store_id: dto.store_id,
      } as any;
      const validation = await this.couponsService.validate(validateDto, {
        ...keepOpts,
        loyalty: {
          customer_id:
            dto.customer_id ?? (dto.customer_alias ? null : orderCustomerId),
          items: [...savedLines, ...cartItems],
        },
      });

      const discount = this.roundMoney(
        Math.min(validation.discount_amount || 0, remainingSubtotal),
      );
      // Solo el premio se cotizó también sobre las líneas ya guardadas.
      const quotedSaved = validation.loyalty_reward_id != null ? savedLines.length : 0;
      const byItem = couponDiscountByLine(
        validation.discount_by_line,
        savedLines.length + (dto.items?.length ?? 0),
        (itemIndex) => {
          if (itemIndex < quotedSaved) return itemIndex;
          const line = couponLines[itemIndex - quotedSaved];
          return line && savedLines.length + line.index;
        },
      );

      return {
        coupon_id: validation.coupon_id,
        coupon_code: validation.code,
        discount_amount: discount,
        ...(byItem ? { discount_by_item: byItem } : {}),
        ...(validation.loyalty_reward_id != null
          ? { loyalty_reward_id: validation.loyalty_reward_id }
          : {}),
        ...(validation.kept_inactive ? { kept_inactive: true as const } : {}),
      };
    } catch (error) {
      // QUI-783 — surface the coupon rejection to the cashier instead of
      // silently dropping the discount. The frontend already showed a
      // discounted total; returning 0 here made the backend charge the full
      // subtotal, the cash validation rejected the cashier's received amount,
      // and the customer was overcharged. Re-throwing keeps the existing CPN_*
      // error_code/message so the frontend can display it via
      // `parseApiError` → `ERROR_MESSAGES`. Non-CPN_* errors are wrapped as
      // a generic BadRequest so unexpected failures still fail loud instead
      // of silently swallowing.
      if (error instanceof VendixHttpException) {
        throw error;
      }
      this.logger.error(
        `[POS] Unexpected coupon validation failure for code="${code}": ${
          (error as Error).message
        }`,
      );
      throw new BadRequestException(
        'No se pudo validar el cupón. Verifica el código e inténtalo de nuevo.',
      );
    }
  }

  /**
   * Regla de negocio (owner, 2026-09-28): "un cupón descuenta sobre el valor
   * SIN impuesto y el impuesto se calcula sobre eso". Recibe las líneas de la
   * orden YA construidas (base + `order_item_taxes.create` pre-descuento) y
   * el descuento TOTAL en bruto (promoción + cupón, como se evalúan hoy
   * contra el subtotal bruto, F-017 — eso no cambia). Con `split` (F1) la
   * promoción de producto/categoría/escala va SOLO a las líneas a las que el
   * motor la aplicó (`line_id` = índice original de `dto.items`) y el cupón
   * se reparte sobre el bruto remanente (`resolveGrossDiscountByLine`); sin
   * desglose (promoción de orden, sin mapeo) se reparte proporcional al bruto
   * de cada línea como siempre. MUTA en sitio `item.order_item_taxes.create[].tax_amount` de cada línea
   * a su valor post-descuento (recalculado hacia adelante: `base_descontada ×
   * tarifa`). `total_price` (base) NUNCA se toca — `orders.subtotal_amount`
   * sigue siendo la base bruta pre-descuento (necesaria para que el asiento
   * contable reconozca el ingreso íntegro y el descuento aparte, ver
   * `AutoEntryService.onPaymentReceived`).
   *
   * Devuelve el impuesto post-descuento total (para `orders.tax_amount`) y el
   * descuento de BASE total (para `orders.discount_amount` — cambio de
   * contrato: antes era el descuento en BRUTO).
   */
  private retaxPosOrderItemsAfterDiscount(
    orderItems: any[],
    totalGrossDiscount: number,
    split: GrossDiscountSplit | null = null,
  ): { tax_amount: number; discount_amount_base: number } {
    if (totalGrossDiscount <= 0) {
      // Contrato nuevo explícito en cada línea: sin descuento => 0 (NULL sólo
      // significa contrato legado, p. ej. carrito adoptado).
      orderItems.forEach((item) => {
        item.discount_amount = 0;
      });
      const tax_amount = this.roundMoney(
        orderItems.reduce((sum, item) => {
          const rows = item.order_item_taxes?.create || [];
          return (
            sum +
            rows.reduce(
              (s: number, r: any) => s + Number(r.tax_amount || 0),
              0,
            )
          );
        }, 0),
      );
      return { tax_amount, discount_amount_base: 0 };
    }

    const lines: GrossDiscountableLine[] = orderItems.map((item) => {
      const base = Number(item.total_price || 0);
      const rows = item.order_item_taxes?.create || [];
      const preDiscountTax = rows.reduce(
        (s: number, r: any) => s + Number(r.tax_amount || 0),
        0,
      );
      return {
        base,
        grossOriginal: this.roundMoney(base + preDiscountTax),
        taxRows: rows.map((r: any) => ({
          rate: this.resolveRetaxRate(r, base),
          tax_type: r.tax_type,
          tax_rate_id: r.tax_rate_id,
          tax_name: r.tax_name,
        })),
      };
    });

    const grossDiscountByLine = split
      ? resolveGrossDiscountByLine(
          lines.map((l) => l.grossOriginal),
          split,
        )
      : distributeAmount(
          totalGrossDiscount,
          lines.map((l) => l.grossOriginal),
        );
    const retax = applyGrossDiscountRetax(lines, grossDiscountByLine, {
      keepUntouchedTax: hasCouponByLine(split, lines.length),
    });

    orderItems.forEach((item, i) => {
      const lineResult = retax.lines[i];
      const rows = item.order_item_taxes?.create;
      if (Array.isArray(rows)) {
        lineResult.taxes.forEach((t, k) => {
          if (rows[k]) rows[k].tax_amount = t.amount;
        });
      }
      // Descuento de BASE ya aplicado a la línea (columna
      // `order_items.discount_amount`; NULL = contrato legado).
      item.discount_amount = lineResult.baseDiscount;
      // P2: `tax_amount_item` (impuesto por unidad de PRECIO) sigue al retax,
      // igual que en el cierre de mesa.
      const multiplier = this.posLineMultiplier(item);
      item.tax_amount_item =
        multiplier > 0
          ? this.roundMoney(lineResult.taxTotal / multiplier)
          : lineResult.taxTotal;
    });

    return {
      tax_amount: retax.totalTax,
      discount_amount_base: retax.totalBaseDiscount,
    };
  }

  /**
   * F1 — desglose del descuento bruto de una venta POS para el retax por
   * línea: promoción por línea desde la cotización del motor (`line_id` =
   * índice original de `dto.items`) y cupón agregado. `lineIndexOfDtoItem`
   * traduce ese índice al de la línea que se retaxa (`null` = sin ubicar, y
   * entonces se conserva el reparto por bruto). `couponByLine` ya viene por
   * línea que se retaxa; `null` = el cupón se reparte entre toda la venta.
   */
  private buildPosDiscountSplit(
    promotionQuote: Partial<PromotionQuoteResult> | null | undefined,
    couponDiscount: number,
    lineCount: number,
    lineIndexOfDtoItem: (dtoIndex: number) => number | null,
    couponByLine: number[] | null = null,
  ): GrossDiscountSplit {
    return {
      promotionTotal: this.roundMoney(Number(promotionQuote?.total_discount) || 0),
      couponTotal: this.roundMoney(Number(couponDiscount) || 0),
      couponByLine,
      promotionByLine: promotionDiscountByLine(
        promotionQuote,
        lineCount,
        (lineId) => {
          const dtoIndex = Number(lineId);
          return Number.isInteger(dtoIndex) && dtoIndex >= 0
            ? lineIndexOfDtoItem(dtoIndex)
            : null;
        },
      ),
    };
  }

  /**
   * Orden adoptada: el motor cotiza `dto.items` pero el retax corre sobre las
   * líneas PERSISTIDAS (sin orden garantizado). Empareja cada ítem del DTO con
   * una línea persistida del mismo producto, variante y cantidad, usando cada
   * línea una sola vez. Primero van las que además coinciden en lista de
   * precios y peso: dos líneas iguales salvo en eso no se cruzan.
   * `null` = sin pareja (ese descuento no se ubica y la venta conserva el
   * reparto por bruto).
   */
  private matchDtoItemsToPersistedLines(
    dtoItems: ReadonlyArray<{
      product_id?: number | null;
      product_variant_id?: number | null;
      quantity?: number | null;
      applied_price_tier_id?: number | null;
      weight?: number | null;
    }>,
    persisted: ReadonlyArray<any>,
  ): Array<number | null> {
    const used = new Set<number>();
    const matched: Array<number | null> = dtoItems.map(() => null);
    for (const exact of [true, false]) {
      dtoItems.forEach((item, dtoIndex) => {
        if (!item.product_id || matched[dtoIndex] != null) return;
        const index = persisted.findIndex(
          (row, i) =>
            !used.has(i) &&
            Number(row.product_id) === Number(item.product_id) &&
            (row.product_variant_id ?? null) ===
              (item.product_variant_id ?? null) &&
            Number(row.quantity) === Number(item.quantity) &&
            (!exact ||
              (Number(row.applied_price_tier_id ?? 0) ===
                Number(item.applied_price_tier_id ?? 0) &&
                Number(row.weight ?? 0) === Number(item.weight ?? 0))),
        );
        if (index < 0) return;
        used.add(index);
        matched[dtoIndex] = index;
      });
    }
    return matched;
  }

  /**
   * Bruto PRE-descuento de una línea: construida en memoria
   * (`order_item_taxes.create`, aún sin descuento) o ya persistida.
   */
  private posLineGross(item: any): number {
    const planned = item.order_item_taxes?.create;
    const tax = Array.isArray(planned)
      ? planned.reduce(
          (sum: number, t: any) => sum + Number(t.tax_amount || 0),
          0,
        )
      : Array.isArray(item.order_item_taxes)
        ? this.resolvePreDiscountLineTax(item, item.order_item_taxes)
        : Number(item.tax_amount_item || 0) * this.posLineMultiplier(item);
    return this.roundMoney(Number(item.total_price || 0) + tax);
  }

  /** Precio unitario con impuesto que guarda la línea; `null` si no lo trae. */
  private posLineUnitGross(item: any): number | null {
    return Number(item?.final_unit_price) > 0
      ? Number(item.final_unit_price)
      : null;
  }

  /** Multiplicador de precio de una línea POS (1 si es pesable). */
  private posLineMultiplier(item: any): number {
    return Number(item.weight || 0) > 0
      ? 1
      : resolvePriceUnits(Number(item.quantity || 1), item.price_unit_quantity);
  }

  /**
   * Impuesto PRE-descuento de una línea YA persistida. Las filas
   * `order_item_taxes.tax_amount` y `order_items.tax_amount_item` se
   * sobrescriben con el valor post-descuento en cada cierre; `total_price`
   * (base) y los precios por unidad jamás se mutan: de ahí sale con el mismo
   * redondeo que `buildPosOrderItem`. Sin `tax_rate` cae al comportamiento
   * previo (valor persistido).
   */
  private resolvePreDiscountLineTax(item: any, rows: any[]): number {
    return resolvePreDiscountLineTax(item, rows);
  }

  /**
   * Variante de `retaxPosOrderItemsAfterDiscount` para el cierre de mesa
   * (`applyPosPaymentToTableSession`): las líneas mezclan ítems YA
   * persistidos (traídos de `order_items`/`order_item_taxes` por `tx`) con
   * ítems nuevos aún en memoria (`order_item_taxes.create[]`, ver
   * `buildPosOrderItem`). A diferencia de la orden fresca, los ítems
   * existentes no pueden mutarse en memoria y esperar a un solo
   * `tx.orders.update` — sus filas de `order_item_taxes` y su columna
   * `order_items.tax_amount_item` (denormalizada, ver comentario en
   * `buildPosOrderItem`) ya están en la base y requieren `tx.update`
   * explícito, DENTRO de la misma transacción de cierre.
   *
   * `tax_amount_item` es el impuesto de una unidad de PRECIO (no de línea):
   * para líneas no pesables se reconstruye dividiendo el nuevo impuesto total
   * de línea por el mismo `multiplier` (`resolvePriceUnits`) que usa la suma
   * de `newTax` más arriba; para líneas pesables el multiplicador es 1 (el
   * campo ya guarda el total de línea). Mismo reparto que la rama de orden
   * fresca: con `split` (F1) la promoción va a sus líneas (índices sobre
   * `[...existingItems, ...newItems]`) y el cupón al bruto remanente; sin
   * desglose, proporcional al bruto de todas.
   */
  private async retaxMergedPosOrderItemsForTableClose(
    tx: any,
    existingItems: any[],
    newItems: any[],
    totalGrossDiscount: number,
    split: GrossDiscountSplit | null = null,
  ): Promise<{ tax_amount: number; discount_amount_base: number }> {
    return retaxOpenOrderLines(
      tx,
      existingItems,
      newItems,
      totalGrossDiscount,
      split,
    );
  }

  /**
   * Tarifa (fracción) de una fila de impuesto para el retax. Usa `tax_rate`;
   * si falta (fila histórica sin tarifa), la deriva de `tax_amount / base`
   * para no anular el impuesto al recalcular hacia adelante.
   */
  private resolveRetaxRate(row: any, base: number): number {
    return resolveRetaxRate(row, base);
  }

  private roundRate(value: number): number {
    return Math.round((Number(value || 0) + Number.EPSILON) * 100000) / 100000;
  }

  private getPosLineUnits(item: any): number {
    const weight = Number(item.weight || 0);
    // F-085: el peso se redondea a 3 decimales ANTES de usarse como
    // multiplicador, para que el total calculado coincida con el peso que
    // Postgres realmente guarda (`numeric(10,3)` redondea al persistir; una
    // 4ª cifra sólo vive en memoria y la relectura de I-1 deriva). Se REDONDEA
    // (no trunca): la columna redondea, y truncar divergería del valor
    // almacenado en el mismo sentido que el hallazgo quiere eliminar.
    if (weight > 0) return Math.round(weight * 1000) / 1000;
    return Number(item.quantity || 0);
  }

  /**
   * QUI-832 — sólo un bruto DECLARADO EXPLÍCITAMENTE por el cliente puede
   * promover una línea al camino de override (ADR-01). `total_price` es un
   * NETO (el POS móvil nunca manda `final_unit_price`, ver
   * `apps/mobile/src/features/store/types/pos.types.ts:168`, jamás asignado):
   * derivar un bruto de `total_price / lineUnits` invertía un neto y sumaba el
   * IVA exclusivo una segunda vez sobre él. Esa rama murió; sin
   * `final_unit_price` no hay bruto declarado, `null`.
   */
  /**
   * B.1/F-088 — el bruto declarado manda; ausente es `null`, nunca 0. Una
   * cadena vacía (formulario con campo vacío) es AUSENCIA, no precio 0: con
   * la conversión vieja (`Number("") = 0`) la línea se cobraba 0 con permiso
   * de override. El 0 numérico explícito se honra (decidido por escrito en
   * `payments.service.spec.ts`, bloque B.1/F-088).
   */
  private resolveDeclaredGrossUnitPrice(item: any): number | null {
    const raw = item?.final_unit_price;
    if (raw === undefined || raw === null) return null;
    if (typeof raw === 'string' && raw.trim() === '') return null;

    return this.roundMoney(Number(raw));
  }

  /**
   * Server-held quote for a time-rated rental line. The submitted net price is
   * accepted only when an open booking of this product carries exactly that
   * `quoted_amount`, so a cashier cannot invent a rental price. Returns null
   * when no booking matches: the line then follows the ordinary override guard.
   */
  private async resolveRentalQuotedBase(
    tx: any,
    storeId: number,
    productId: number,
    variantId: number | null,
    item: any,
  ): Promise<number | null> {
    const submitted = Number(item?.unit_price);
    if (!Number.isFinite(submitted) || submitted <= 0) return null;
    const booking = await tx.bookings.findFirst({
      where: {
        store_id: storeId,
        product_id: productId,
        product_variant_id: variantId,
        status: { in: ['pending', 'confirmed'] },
        quoted_amount: submitted,
      },
      select: { quoted_amount: true },
      orderBy: { id: 'desc' },
    });
    return booking?.quoted_amount != null ? Number(booking.quoted_amount) : null;
  }

  /**
   * Precio de catálogo (neto) de una línea POS. QUI-1090 (S7): es la misma
   * escalera que publica la ficha (`resolveVariantEffectivePrice`, F-216) y
   * ya incluye el factor por hora del resolver, así el POS cobra lo mismo que
   * ecommerce y reservas. Un precio editado por el cajero sigue ganando: el
   * guard de override compara contra este valor y respeta el declarado.
   */
  private resolveCatalogUnitBasePrice(product: any, variant?: any): number {
    return resolveVariantEffectivePrice(variant ?? null, {
      ...product,
      base_price: Number(product.base_price || 0),
    });
  }

  private async calculateTaxCategoryTaxes(
    tx: any,
    taxCategoryId: number | undefined,
    basePrice: number,
    storeId: number,
  ): Promise<{
    total_rate: number;
    total_tax_amount: number;
    taxes: {
      tax_rate_id: number;
      name: string;
      rate: number;
      amount: number;
      /**
       * QUI-INC — OBLIGATORIO, no opcional. La opcionalidad era el defecto:
       * `buildOrderItemSnapshot` completaba el hueco con `?? 'iva'` y una
       * categoría INC persistía `order_item_taxes.tax_type = 'iva'` con el
       * `tax_rate_id`/`tax_name`/`tax_rate` correctos de la fila INC al lado
       * (evidencia de producción: `order_item_taxes.id=130`, tienda 105,
       * `tax_rate_id=68`, `tax_name='INC'`, `tax_rate=0.08`, `tax_type='iva'`).
       * El XML DIAN transmitió fielmente lo persistido y la DIAN aceptó un
       * "IVA del 8 %" que no existe en Colombia. Declarándolo requerido, el
       * compilador impide que el snapshot vuelva a inventarlo.
       */
      tax_type: TaxFiscalType;
      is_inclusive: boolean;
    }[];
  }> {
    if (!taxCategoryId) {
      return { total_rate: 0, total_tax_amount: 0, taxes: [] };
    }

    const store = await tx.stores.findUnique({
      where: { id: storeId },
      select: { organization_id: true },
    });
    const organizationId =
      store?.organization_id ??
      RequestContextService.getContext()?.organization_id;

    const scopeOptions: any[] = [{ store_id: storeId }];
    if (organizationId) {
      scopeOptions.push({ organization_id: organizationId, store_id: null });
    }

    const taxCategory = await tx.tax_categories.findFirst({
      where: {
        id: taxCategoryId,
        OR: scopeOptions,
      },
      include: { tax_rates: true },
    });

    // C3/H13: ICA and legacy withholdings are not sales taxes: a new custom
    // POS line must never charge them by id (historical rows are not re-read
    // through this path).
    if (taxCategory && isNonSalesTaxType(taxCategory.tax_type)) {
      throw new VendixHttpException(
        taxCategory.tax_type === 'ica'
          ? ErrorCodes.TAX_ICA_NOT_SALES_TAX_001
          : ErrorCodes.TAX_WITHHOLDING_NOT_SALES_TAX_001,
      );
    }

    if (!taxCategory) {
      // QUI-INC — falla RUIDOSA y tipada. La línea ad-hoc no tiene
      // `product_tax_assignments`; sin esta categoría no hay ninguna otra
      // fuente para `tax_type`/`is_inclusive`/`tax_name`/`tax_rate`, y
      // continuar sólo puede producir una clasificación inventada en un
      // documento fiscal. Antes era un `BadRequestException` crudo (400 sin
      // código de negocio); ahora lleva código explícito para que POS/móvil
      // distingan esta causa. NO cambia qué se acepta: el mismo input que
      // antes reventaba, sigue reventando (400 → 422 tipado).
      throw new VendixHttpException(
        ErrorCodes.POS_CUSTOM_ITEM_TAX_CATEGORY_UNRESOLVABLE_001,
        undefined,
        { tax_category_id: taxCategoryId, store_id: storeId },
      );
    }

    // F-018: la rama custom calculaba la cuota en float (`base × rate`) sin
    // truncado DIAN, y ADR-04 asciende justo esas filas a autoritativas. Se
    // trunca cada cuota con el mismo `truncMoney` del kernel (Anexo 1.9
    // §11.2, hacia cero) y el total es la suma de cuotas truncadas — no el
    // float re-redondeado. No se enruta por `resolveLineTotals`: ese solver
    // interpreta el input como bruto-respecto-de-lo-inclusivo y apilaría el
    // markup exclusivo encima de un total que ya lo contiene.
    // F-052: el ítem custom no tiene `product_tax_assignments` (no hay
    // producto), así que el ÚNICO lugar donde vive el flag INCLUIDO/AGREGADO
    // para su categoría es `tax_categories.is_inclusive` — ya viene cargado
    // en `taxCategory` (el `findFirst` de arriba no usa `select`, trae todos
    // los escalares). Antes se hardcodeaba `false` en el snapshot
    // (`buildOrderItemSnapshot`, `tax.is_inclusive ?? false`): una categoría
    // inclusiva usada en un ítem custom persistía `is_inclusive: false` en
    // `order_item_taxes`, y `needsOrderLineTaxSplit` (invoicing) partía el
    // XML DIAN al revés con los importes cuadrando igual — el modo de falla
    // que ADR-03 llama "el único real" del diseño, vivo justo en la rama que
    // ADR-01 citaba como prueba de que la semántica funciona.
    const categoryIsInclusive = taxCategory.is_inclusive ?? false;
    // QUI-INC — el tipo fiscal sale de la MISMA fila que el resto del
    // snapshot (`tax_categories`, dueña única de `tax_type`; ni `tax_rates`
    // ni `product_tax_assignments` tienen la columna — ver schema.prisma).
    // El `?? IVA` es el default CANÓNICO de una categoría sin tipar, idéntico
    // al de `TaxesService.calculateProductTaxes` (regla "untyped rows mean
    // IVA" de `vendix-tax-typing`): se resuelve AQUÍ, contra la categoría que
    // también aporta tarifa y nombre, y no aguas abajo en el snapshot, donde
    // no podía distinguir "categoría sin tipar" de "categoría INC cuyo tipo
    // nadie propagó" — y por eso convertía la segunda en IVA.
    const categoryTaxType =
      (taxCategory.tax_type as TaxFiscalType | null) ?? TaxFiscalType.IVA;
    const taxes = (taxCategory.tax_rates || []).map((rate: any) => {
      const rateValue = Number(rate.rate || 0);
      return {
        tax_rate_id: rate.id,
        name: rate.name,
        rate: rateValue,
        amount: truncMoney(basePrice * rateValue),
        tax_type: categoryTaxType,
        is_inclusive: categoryIsInclusive,
      };
    });
    const totalRate = taxes.reduce((sum, tax) => sum + tax.rate, 0);

    return {
      total_rate: totalRate,
      total_tax_amount: this.roundMoney(
        taxes.reduce((sum, tax) => sum + tax.amount, 0),
      ),
      taxes,
    };
  }

  /**
   * Adiciones de una línea POS (venta directa, borrador, pedido programado o
   * línea agregada al cobrar la mesa). Las reglas y el precio viven en
   * `OptionPricingService`, iguales para todos los canales (QUI-1277). Sin el
   * servicio (sólo en specs) y sin `option_ids` → sin efecto. `scheduled`
   * mantiene la regla de siempre del pedido programado (obligatorios exigidos
   * aunque no llegue el campo).
   */
  private async resolvePosLineOptions(
    tx: any,
    item: any,
    storeId: number,
    scheduled = false,
  ): Promise<ResolvedOptions> {
    const optionIds: number[] | undefined = item.option_ids;
    if (!this.optionPricingService) {
      if (optionIds?.length) throw new VendixHttpException(ErrorCodes.OPT_DISABLED);
      return { unit_price_delta: new Prisma.Decimal(0), snapshots: [] };
    }
    const resolved = await this.optionPricingService.resolve(
      storeId,
      item.product_id,
      optionIds,
      Number(item.quantity) || 1,
      { client: tx, scheduled },
    );
    return applyOptionNotes(resolved, item.option_notes);
  }

  /**
   * Cobro de un borrador con adiciones: sus líneas persistidas mandan (las del
   * DTO no se guardan), así que el agendamiento se valida contra ellas. Sin
   * `schedule` nadie descontaría esas adiciones → OPT_REQUIRES_SCHEDULE.
   */
  private async assertAdoptedOptionsScheduled(
    tx: any,
    orderId: number,
    storeId: number,
  ): Promise<void> {
    const withOptions = await tx.order_item_options.count({
      where: { store_id: storeId, order_item: { order_id: orderId, cancelled_at: null } },
    });
    // QUI-999: restaurants consume add-ons where the line is consumed, so an
    // unscheduled draft with add-ons is a valid sale for them.
    if (withOptions > 0 && !(await this.isRestaurantStore(tx, storeId))) {
      throw new VendixHttpException(ErrorCodes.OPT_REQUIRES_SCHEDULE);
    }
  }

  /**
   * S12: la industria de la tienda se lee UNA vez por transacción de venta.
   * Se memoiza por `tx` (un cliente transaccional vive lo que dura la venta).
   * Un cliente de larga vida (el compartido, uno con alcance o `withoutScope`)
   * expone `$transaction`; con él no se memoiza, para no servir un valor viejo.
   */
  private industriesByTx?: WeakMap<object, Map<number, Promise<string[] | null>>>;

  private storeIndustries(tx: any, storeId: number): Promise<string[] | null> {
    const read = async () => {
      const store = await tx.stores.findUnique({
        where: { id: storeId },
        select: { industries: true },
      });
      return (store?.industries as string[] | null | undefined) ?? null;
    };
    if (tx === this.prisma || typeof tx?.$transaction === 'function') return read();
    const memo = (this.industriesByTx ??= new WeakMap());
    let perStore = memo.get(tx);
    if (!perStore) {
      perStore = new Map();
      memo.set(tx, perStore);
    }
    let cached = perStore.get(storeId);
    if (!cached) {
      cached = read();
      perStore.set(storeId, cached);
    }
    return cached;
  }

  private async isRestaurantStore(tx: any, storeId: number): Promise<boolean> {
    return storeIsRestaurant(await this.storeIndustries(tx, storeId));
  }

  /** QUI-999: POS lines mapped to what the destination resolver reads. */
  private toDestinationLines(items: any[]) {
    return items.map((item) => ({
      product_id: item.product_id,
      product_variant_id: item.product_variant_id,
      quantity: this.getPosLineUnits(item),
      requested: item.fulfillment_destination,
      skip_kds: item.skip_kds,
    }));
  }

  private async buildPosOrderItem(
    tx: any,
    item: any,
    dtoStoreId: number,
    user: any,
    tierSnap?: PosTierSnapshot | null,
    // B.3/F-112: referencia de orden para el `warn` de residuo de
    // `invertDeclaredGross`. Ninguna de las dos rutas tiene un `order_id`
    // definitivo EN ESTE PUNTO (el ítem se construye antes de crear la
    // orden en la venta nueva); cada llamador manda lo mejor que tiene:
    // `session.order_id` (cierre de mesa, orden ya existe) u `orderNumber`
    // (venta nueva, recién generado antes de mapear los ítems).
    orderRef?: string | number | null,
    // QUI-999: destination resolved in batch by the caller (see
    // `resolveLineDestinations`). `null` = no matrix decision (non
    // restaurant store, custom line): the client `skip_kds` stays as today.
    lineDestination: ResolvedLineDestination | null = null,
    // Venta con pedido programado (ver `resolvePosLineOptions`). El cierre de
    // mesa nunca agenda.
    scheduled = false,
    // QUI-1396: catálogo e impuestos de toda la venta, ya leídos.
    catalog: PosLineCatalog | null = null,
  ): Promise<any> {
    const isCustomItem = item.item_type === 'custom' || !item.product_id;
    const lineUnits = this.getPosLineUnits(item);

    if (lineUnits <= 0) {
      throw new BadRequestException('La cantidad del ítem debe ser mayor a 0.');
    }

    if (isCustomItem) {
      this.requireActivePermission(user, 'store:pos:custom_items:create');

      const productName = (item.product_name || '').trim();
      if (!productName) {
        throw new BadRequestException(
          'El ítem personalizado requiere un nombre o descripción.',
        );
      }

      const rateProbe = await this.calculateTaxCategoryTaxes(
        tx,
        item.tax_category_id,
        1,
        dtoStoreId,
      );
      const declaredGross = this.resolveDeclaredGrossUnitPrice(item);
      // P2-3 — la base del ítem personalizado sale del KERNEL, no de una
      // división en float. Antes `final / (1 + tasa)` dejaba una base con
      // decimales arbitrarios (p. ej. 840.3361344…) que el snapshot
      // persistía sin truncar, y el bruto `unit_price × (1 + tasa)` tampoco
      // se truncaba: base + cuota truncada ≠ bruto guardado.
      //  - Bruto declarado con impuesto ⇒ `resolveLineTotals` con TODAS las
      //    tasas inclusivas (ADR-01, mismo despeje que `invertDeclaredGross`):
      //    base y cuotas truncadas DIAN; el bruto persistido es el que el
      //    kernel cierra (closest-below si no hay base exacta) y el residuo se
      //    registra igual que en el carril de catálogo.
      //  - Precio base (sin bruto declarado) ⇒ la base ES ese precio, a
      //    centavos; la cuota se trunca en `calculateTaxCategoryTaxes` y el
      //    bruto es base + cuota.
      let unitBasePrice: number;
      let finalUnitPrice: number;
      let taxInfo: Awaited<ReturnType<PaymentsService['calculateTaxCategoryTaxes']>>;
      if (declaredGross != null && rateProbe.total_rate > 0) {
        const resolved = this.taxes_service.resolveLineTotals(
          declaredGross,
          rateProbe.taxes.map((tax) => ({ rate: tax.rate, is_inclusive: true })),
        );
        if ((resolved.unclosed_residual_cents ?? 0) !== 0) {
          this.logger.warn({
            event: 'payments.unclosed_residual_cents',
            store_id: dtoStoreId ?? null,
            user_id: user?.id ?? null,
            order_ref: orderRef ?? null,
            product_id: null,
            quantity: item.quantity ?? null,
            final_price: declaredGross,
            rates: rateProbe.taxes.map((tax) => ({ rate: tax.rate, is_inclusive: true })),
            residual_cents: resolved.unclosed_residual_cents,
            invalid_inputs: resolved.invalid_inputs,
          });
        }
        unitBasePrice = resolved.base;
        finalUnitPrice = resolved.total;
        taxInfo = {
          total_rate: rateProbe.total_rate,
          total_tax_amount: resolved.total_tax_amount,
          taxes: rateProbe.taxes.map((tax, index) => ({
            ...tax,
            amount: resolved.taxes[index].amount,
          })),
        };
      } else {
        unitBasePrice = this.roundMoney(
          declaredGross ?? Number(item.unit_price || 0),
        );
        taxInfo = await this.calculateTaxCategoryTaxes(
          tx,
          item.tax_category_id,
          unitBasePrice,
          dtoStoreId,
        );
        finalUnitPrice = this.roundMoney(
          unitBasePrice + taxInfo.total_tax_amount,
        );
      }

      return this.buildOrderItemSnapshot({
        item,
        productName,
        sku: item.product_sku,
        // QUI-1152 — sin el `[BOOKING:{...}]`: la descripción se muestra tal cual.
        description: item.description || stripBookingMarker(item.notes),
        itemType: 'custom',
        quantity: item.quantity,
        lineUnits,
        unitBasePrice,
        finalUnitPrice,
        taxInfo,
        costPrice: null,
        catalogUnitPrice: null,
        catalogFinalPrice: null,
        isPriceOverridden: false,
        priceOverrideReason: undefined,
        priceOverriddenByUserId: undefined,
        productId: undefined,
        productVariantId: undefined,
        tierSnap: tierSnap ?? null,
        storeId: dtoStoreId,
        userId: user?.id ?? null,
        lineDestination,
      });
    }

    const product = catalog
      ? catalog.products.get(item.product_id)
      : await tx.products.findFirst({
          where: {
            id: item.product_id,
            store_id: dtoStoreId,
          },
          select: POS_LINE_PRODUCT_SELECT,
        });

    if (!product) {
      throw new BadRequestException('Producto no encontrado para esta tienda.');
    }

    const variant = !item.product_variant_id
      ? null
      : catalog
        ? catalog.variants.get(`${product.id}:${item.product_variant_id}`)
        : await tx.product_variants.findFirst({
            where: {
              id: item.product_variant_id,
              product_id: product.id,
            },
            select: POS_LINE_VARIANT_SELECT,
          });

    if (item.product_variant_id && !variant) {
      throw new BadRequestException('La variante no pertenece al producto.');
    }

    // Multi-tarifa (Fase 5.5): cuando la línea trae una tarifa válida (ya
    // verificada por `resolveTierSnapshotsForItems`), el precio esperado del
    // catálogo ES el precio de la tarifa (override_price o
    // base * packSize * (1 - descuento/100)) — NO el precio base unitario.
    // Sin esto, el chequeo de override manual interpreta la tarifa como una
    // edición de precio y bloquea la venta ("no permite editar el precio en
    // POS"). Reusa el resolver canónico para mantener una sola fuente de verdad
    // con el cálculo del frontend y de orders/quotations.
    // QUI-1060 modo Plan: a group package scheduled in the cart is priced by the server (group size,
    // departure, price mode); the client unit price never counts. Same resolution the booking will
    // use. It is the catalog price of the line: a cashier edit is checked against it (QUI-1153).
    const planQuote =
      item.booking && isPlanSale(product, variant) && this.orderLineBookings
        ? await this.orderLineBookings.quotePlanLine(tx, {
            storeId: dtoStoreId,
            productId: product.id,
            productVariantId: variant?.id ?? null,
            block: item.booking,
            quantity: item.quantity,
          })
        : null;
    const tierBaseUnitPrice = planQuote
      ? planQuote.price
      : tierSnap
      ? this.priceResolverService.resolveWithTier({
          product: {
            base_price: Number(product.base_price || 0),
            is_on_sale: !!product.is_on_sale,
            sale_price:
              product.sale_price != null ? Number(product.sale_price) : null,
            track_inventory: true,
            // Snapshot validado ⇒ la tarifa aplica; forzamos el cálculo de
            // tarifa en vez de depender del flag (posiblemente desincronizado).
            has_multiple_price_tiers: true,
            ...servicePricingFieldsOf(product),
          },
          variant: variant
            ? {
                // `id` es lo que permite al resolver elegir la fila de override
                // de ESTA variante en vez de caer a la del producto.
                id: variant.id,
                price_override:
                  variant.price_override != null
                    ? Number(variant.price_override)
                    : null,
                is_on_sale: !!variant.is_on_sale,
                sale_price:
                  variant.sale_price != null
                    ? Number(variant.sale_price)
                    : null,
                track_inventory_override: null,
                service_pricing_type: variant.service_pricing_type ?? null,
                service_duration_minutes: variant.service_duration_minutes ?? null,
              }
            : undefined,
          priceTier: {
            id: tierSnap.tier_id,
            name: tierSnap.tier_name,
            discount_percentage: tierSnap.discount_percentage,
            adjustment_type: tierSnap.adjustment_type,
            adjustment_value: tierSnap.adjustment_value,
            amount_scope: tierSnap.amount_scope,
            is_package_unit: tierSnap.is_package_unit,
            units_per_package: tierSnap.units_per_package,
          },
          tierOverrides: [
            {
              variant_id: item.product_variant_id ?? null,
              override_price: tierSnap.override_price,
              override_units_per_package: tierSnap.override_units_per_package,
            },
          ],
          taxRate: 0,
        }).unitPrice
      : ((product as any).rental_pricing_mode === 'station_rate'
          ? await this.resolveRentalQuotedBase(tx, dtoStoreId, product.id, variant?.id ?? null, item)
          : null) ?? this.resolveCatalogUnitBasePrice(product, variant);
    const catalogUnitPrice = this.roundMoney(tierBaseUnitPrice);
    // `client: tx` explícito: sin él esta consulta saldría por otra conexión del
    // pool mientras la transacción del cobro sostiene locks, y con suficientes
    // cajas cobrando a la vez el pool se agota y nadie avanza.
    // `store_id` explícito: el `tx` viene del `baseClient` (ver
    // `base-prisma.service.ts:43`), o sea SIN el scoping de la extensión, así que
    // el filtro de tenant que `product_tax_assignments` traía automáticamente hay
    // que escribirlo a mano.
    // `catalogUnitPrice` es el precio FINAL resuelto (tarifa/sale/override,
    // F-011): `calculateProductTaxes` despeja SOBRE ÉL, nunca sobre base cruda.
    // ADR-03: se etiqueta acá, en el único sitio donde nace el desglose SIN
    // invertir, para que el tipo (`CatalogTaxInfo`) sea la prueba de que este
    // valor nunca pasó por `invertDeclaredGross` — y por eso puede pasar por
    // ella una vez.
    // B.3: `calculateProductTaxes` ahora devuelve `resolved_from: 'catalog'`
    // en RUNTIME también (taxes.service.ts:174-180+), pero esta etiqueta
    // manual NO pasa a ser redundante y se queda. El servicio no declara un
    // tipo de retorno explícito, así que TS infiere el campo como `string`
    // ancho — el `spread` de abajo trae `resolved_from: string`, no el
    // literal. Sin la reasignación de acá, `catalogTaxInfo` sería
    // `CalculatedTaxInfo` (string) y dejaría de encajar en el parámetro
    // `source: CatalogTaxInfo` de `invertDeclaredGross`, que exige el
    // literal `'catalog'`. Esta línea es la que estrecha `string` a
    // `'catalog'` en el tipo — es la prueba de compilación de ADR-03, no un
    // duplicado inerte del dato.
    const catalogTaxInfo: CatalogTaxInfo = {
      ...(await this.taxes_service.calculateProductTaxes(
        product.id,
        catalogUnitPrice,
        {
          client: tx,
          store_id: dtoStoreId,
          ...(catalog
            ? { assignments: catalog.taxes.get(product.id) ?? [] }
            : {}),
        },
      )),
      resolved_from: 'catalog',
    };
    // ADR-10: una línea NUEVA de POS puede venderse sin impuesto, también
    // desde mesa. La ausencia de asignación actual no demuestra que antes
    // tuviera una. Las líneas anteriores conservan su snapshot persistido.
    // F-001: el precio publicado YA contiene lo inclusivo — el total NO crece.
    // Con todo inclusivo, `total === catalogUnitPrice` (119000, no 141610); lo
    // agregado sí suma encima vía el resolver.
    const catalogFinalPrice = this.roundMoney(catalogTaxInfo.total);

    /**
     * QUI-648 — precio por N unidades de stock en el cobro POS.
     *
     * `catalogUnitPrice` es el precio publicado (`base_price`), y ese precio
     * cubre `price_unit_quantity` unidades de stock: un cable a "$5.000 el
     * metro" guarda 5.000 con escala 1.000 y la línea llega en milímetros. El
     * multiplicador monetario de la línea NO es la cantidad, es la cantidad
     * dividida por la escala — 3.000 mm son 3 unidades de precio.
     *
     * Sin esto el cobro POS multiplicaba precio × milímetros y cobraba mil
     * veces de más, y ninguna validación lo frenaba: este camino NO usa el
     * total del DTO, lo reconstruye acá, así que el error nacía en el servidor
     * y no había nada que "verificar" contra el cliente.
     *
     * Dos exclusiones, espejo exacto de `resolveLineUnits` en el frontend:
     *  - Línea de PESO legado: el peso capturado ya ES el multiplicador.
     *  - Línea con PRESENTACIÓN aplicada (`packSize > 1`): `unit_price` es el
     *    precio del paquete y `quantity` cuenta paquetes; dividir cobraría de
     *    menos. Las unidades de stock que consume viajan aparte en
     *    `stock_units_consumed`.
     *
     * La exclusión es la PRESENTACIÓN, no "la línea trae tarifa". Una tarifa de
     * cliente (Mayorista) cambia el precio y lo sigue expresando por unidad de
     * PRECIO, así que la escala aplica igual. Excluyéndola, `priceUnits` quedaba
     * en milímetros, el bruto declarado se derivaba a $4,50 contra un
     * catálogo de $4.500 y el guard de override **rechazaba el cobro**: el POS
     * no podía vender con tarifa de cliente ningún producto con escala.
     *
     * Con la escala por defecto (1) `priceUnits === lineUnits` y no cambia un
     * solo número de todo el catálogo existente.
     */
    const esPresentacion =
      resolvePackSize(
        tierSnap?.units_per_package,
        tierSnap?.override_units_per_package,
      ) > 1;
    const priceUnitQuantity =
      esPresentacion || Number(item.weight || 0) > 0
        ? 1
        : resolvePriceUnitScale(product.price_unit_quantity);
    const priceUnits = resolvePriceUnits(lineUnits, priceUnitQuantity);

    // Adiciones (S3): el servidor valida las reglas y calcula el delta FINAL
    // por unidad; el cliente solo manda `option_ids`. Sin adiciones el delta
    // es 0 y nada de este bloque cambia el cálculo de hoy.
    const lineOptions = await this.resolvePosLineOptions(tx, item, dtoStoreId, scheduled);
    const optionUnitDelta = Number(lineOptions.unit_price_delta);
    const catalogFinalWithOptions = this.roundMoney(catalogFinalPrice + optionUnitDelta);

    // QUI-1153: a plan line follows the same override guard as any other line. The
    // server quote is the shelf price; a price the cashier edited (`final_unit_price`,
    // sent only on a real edit) is charged when the product allows editing in POS and
    // the cashier holds `store:pos:price_override`. It is never ignored in silence.
    const declaredGross = this.resolveDeclaredGrossUnitPrice(item);
    const finalUnitPrice = declaredGross ?? catalogFinalWithOptions;
    // F-222: en centavos enteros — `Math.abs` en floats decide el mismo centavo
    // según la magnitud (13603.13/13603.12 no disparaba, 2425.00/2424.99 sí).
    const isPriceOverridden =
      declaredGross !== null &&
      differsByAtLeastCents(declaredGross, catalogFinalWithOptions);

    if (isPriceOverridden) {
      if (!product.allow_pos_price_override) {
        // F-070: tipado para que el móvil distinga esta causa (neto
        // confundido con edición, F-001) de cualquier otro 400.
        throw new VendixHttpException(
          ErrorCodes.POS_PRICE_OVERRIDE_NOT_ALLOWED_001,
          `El producto "${product.name}" no permite editar el precio en POS.`,
        );
      }
      this.requireActivePermission(user, 'store:pos:price_override');
    }

    // F-001/F-016: se despeja SOLO la porción inclusiva sobre el precio FINAL
    // cobrado (`finalUnitPrice`, F-011), y el desglose se RE-DESPEJA por tasa —
    // nunca reescalado lineal (eso volvería a sumar lo inclusivo en mixto).
    // Sin bruto declarado que difiera del catálogo no hay nada que
    // re-despejar (QUI-832/ADR-01): `catalogTaxInfo` YA es el desglose
    // correcto de `catalogFinalPrice`, y volver a pasarlo por el kernel con
    // las tasas exclusivas tal como son (`is_inclusive: false`) sumaría ese
    // impuesto una segunda vez sobre el mismo total.
    const taxInfo = isPriceOverridden || optionUnitDelta !== 0
      ? this.invertDeclaredGross(catalogTaxInfo, finalUnitPrice, {
          product_id: product.id,
          quantity: priceUnits,
          store_id: dtoStoreId,
          user_id: user?.id ?? null,
          order_ref: orderRef ?? null,
        })
      : catalogTaxInfo;
    const unitBasePrice = taxInfo.base;
    // Snapshot de costo de venta. La prioridad variante > producto > null vive en
    // `pickCostPrice` (único dueño de la regla); aquí se aplica sobre las filas
    // que esta función ya cargó, así que no cuesta ninguna consulta.
    const costPrice = pickCostPrice(variant?.cost_price, product.cost_price);

    const snapshot = await this.buildOrderItemSnapshot({
      item,
      productName: planQuote
        ? planLineName(
            product.name,
            isPriceOverridden
              ? planResolutionAtEditedPrice(planQuote, finalUnitPrice, catalogFinalWithOptions)
              : planQuote,
          )
        : item.product_name || product.name,
      sku: item.product_sku || variant?.sku || product.sku,
      // QUI-1152 — la nota de un servicio agendado lleva `[BOOKING:{...}]`; a la
      // descripción solo pasa el texto de la persona (el carrito la muestra).
      description: item.description || stripBookingMarker(item.notes),
      itemType: product.product_type === 'service' ? 'service' : 'physical',
      quantity: item.quantity,
      lineUnits: priceUnits,
      priceUnitQuantity,
      unitBasePrice,
      finalUnitPrice,
      taxInfo,
      costPrice,
      catalogUnitPrice,
      catalogFinalPrice,
      isPriceOverridden,
      priceOverrideReason: isPriceOverridden
        ? item.price_override_reason
        : undefined,
      priceOverriddenByUserId: isPriceOverridden ? user?.id : undefined,
      productId: product.id,
      productVariantId: item.product_variant_id,
      tierSnap: tierSnap ?? null,
      storeId: dtoStoreId,
      userId: user?.id ?? null,
      lineDestination,
    });
    await this.applyWeightStockUnits(tx, snapshot, item, product.id, tierSnap);
    // Snapshot congelado de las adiciones en la línea (nested create). Solo
    // se agrega con adiciones: las líneas de hoy no cambian de forma.
    if (lineOptions.snapshots.length) {
      (snapshot as Record<string, unknown>).order_item_options = {
        create: lineOptions.snapshots.map((option) => ({ store_id: dtoStoreId, ...option })),
      };
    }
    return snapshot;
  }

  /**
   * PESO legado: el servidor convierte la pesada a la unidad de stock del
   * producto (0,180 kg con stock en g ⇒ 180) y la deja en
   * `stock_units_consumed`, que leen validación, commit de inventario, capas
   * de costo, anulaciones y devoluciones. Nunca persiste 0 con peso > 0 (piso
   * de 1 con advertencia). El número del cliente solo se contrasta. La
   * presentación de la tarifa, si existe, sigue mandando; sin `stock_uom` el
   * producto conserva el histórico (`null` ⇒ 1 por pesada).
   */
  private async applyWeightStockUnits(
    tx: Parameters<typeof resolveWeightLinesStockUnits>[0],
    snapshot: Record<string, unknown>,
    item: {
      weight?: number | string | null;
      weight_unit?: string | null;
      stock_units_consumed?: number | string | null;
    },
    productId: number,
    tierSnap?: PosTierSnapshot | null,
  ): Promise<void> {
    if (!(Number(item.weight || 0) > 0)) return;
    if (tierSnap?.stock_units_consumed != null) return;
    const [units] = await resolveWeightLinesStockUnits(
      tx,
      [{ ...item, product_id: productId }],
      this.logger,
    );
    snapshot.stock_units_consumed = units;
  }

  /**
   * Invierte un desglose de impuestos de catálogo sobre un BRUTO DECLARADO
   * explícitamente por el cliente (ADR-01/ADR-03, F-016): NO es un reescalado
   * lineal.
   *
   * El reescalado lineal (`base × rate` por tasa) conserva el `amount` con base
   * cambiada — imposible en mixto — y vuelve a sumar lo inclusivo. Acá cada
   * tasa se re-despeja con `TaxesService.resolveLineTotals` (dueño único,
   * F-003): misma matemática + truncado DIAN que factura (F-005/F-014).
   *
   * ADR-01, acotado: un bruto declarado YA contiene el impuesto de TODAS las
   * tasas de la línea, así que el argumento que se le pasa al solver marca
   * `is_inclusive: true` para todas — eso describe el INPUT de esta llamada,
   * no el catálogo. El flag que se PERSISTE es otro: `...tax` (abajo) deja
   * pasar el `is_inclusive` de `source`, que es el del catálogo y no se toca
   * (ADR-03) — de ahí que la función NUNCA escriba
   * `resolved.taxes[index].is_inclusive` sobre el snapshot.
   *
   * Sigue sin tocar la DB: `TaxesService.calculateProductTaxes` lee la tasa
   * con un `findMany` con `include` anidado de dos niveles sobre
   * `product_tax_assignments` → `tax_categories` → `tax_rates`, y pedir el
   * mismo `product_id` otra vez era una consulta redundante que sale por
   * `this.prisma` (otra conexión del pool) mientras la transacción del cobro
   * sostiene locks. Dos de esas por ítem fue una de las causas medidas del
   * P2028. Las tasas (con su flag de catálogo) se reutilizan de `source`;
   * sólo cambia el precio sobre el que se despeja.
   *
   * El tipo se deriva del propio servicio: si su contrato cambia, esto falla en
   * compilación en vez de divergir en silencio. El discriminante
   * `resolved_from` (`CatalogTaxInfo` → `DeclaredGrossTaxInfo`) existe para
   * que invertir dos veces sea un error de tipos, no una convención.
   */
  private invertDeclaredGross(
    source: CatalogTaxInfo,
    finalPrice: number,
    context?: {
      product_id?: unknown;
      quantity?: unknown;
      // B.3/F-112: store_id y user_id ya estaban en alcance en el único
      // llamador (`dtoStoreId`/`user` de `buildPosOrderItem`) y no viajaban.
      // order_ref sí requirió plumbing nuevo: en el punto de llamada no hay
      // ID de orden todavía en ninguna de las dos rutas — se hilvana desde
      // el caller de `buildPosOrderItem` (ver su firma), que sí lo tiene:
      // `session.order_id` en el cierre de mesa, `orderNumber` (recién
      // generado) en la venta nueva.
      store_id?: unknown;
      user_id?: unknown;
      order_ref?: unknown;
    },
  ): DeclaredGrossTaxInfo {
    // F-197: se construye UNA sola vez el arreglo de tasas que describe el
    // INPUT real de este despeje (bruto declarado ⇒ is_inclusive:true para
    // TODAS, ADR-01) y esa misma constante se le pasa al solver Y al log de
    // abajo. Antes divergían: el solver recibía `is_inclusive: true` pero el
    // warn reportaba `tax.is_inclusive` (el flag del catálogo), así que el
    // diagnóstico describía una llamada que nunca ocurrió. Con una sola
    // constante ya no pueden volver a separarse.
    // F-051 — la entrada nombrada de ADR-01 RECHAZA `fixed_base` en vez de
    // dejar que se pierda. `resolveLineTotals` fuerza `fixed_base: undefined`
    // en esta ruta (F-021, `money-kernel/tax-inclusive-math.ts:133`), así que
    // una tasa con base propia (el carve-out de AIU) que llegara hasta acá
    // no fallaría: se repartiría como una tasa ordinaria y la base declarada
    // a la DIAN saldría mal, EN SILENCIO y sin compuerta que lo note — el
    // eje (a) del hallazgo. Hoy ninguna tasa AIU alcanza el carril de línea
    // POS, así que el radio de explosión es cero; el día que alguna llegue,
    // esto corta en vez de sub-declarar. ADR-10 retira la antigua válvula
    // `tax_line_gate`; esta compuerta de aritmética fiscal permanece intacta.
    const fixedBaseTax = source.taxes.find(
      (tax) =>
        (tax as { fixed_base?: unknown }).fixed_base !== undefined &&
        (tax as { fixed_base?: unknown }).fixed_base !== null,
    );
    if (fixedBaseTax) {
      throw new VendixHttpException(
        ErrorCodes.POS_DECLARED_GROSS_FIXED_BASE_001,
        `La tasa "${(fixedBaseTax as { name?: string }).name ?? fixedBaseTax.rate}" tiene base propia y esta línea declara un precio bruto; corrige el precio o quita la base propia antes de cobrar.`,
      );
    }

    const inclusiveRates = source.taxes.map((tax) => ({
      rate: tax.rate,
      // ADR-01: un bruto declarado contiene TODAS las tasas — el flag que
      // recibe el solver describe este INPUT, no el catálogo.
      is_inclusive: true,
    }));
    const resolved = this.taxes_service.resolveLineTotals(
      finalPrice,
      inclusiveRates,
    );
    // A.2 (F-061/ADR-04): el corto inalcanzable no se cobra en silencio —
    // warn estructurado ANTES de persistir el snapshot. B.3/F-112: gana
    // store_id, user_id y order_ref para poder localizar la tienda/orden
    // afectada — antes el payload no llevaba ninguno de los tres.
    if ((resolved.unclosed_residual_cents ?? 0) !== 0) {
      this.logger.warn({
        event: 'payments.unclosed_residual_cents',
        store_id: context?.store_id ?? null,
        user_id: context?.user_id ?? null,
        order_ref: context?.order_ref ?? null,
        product_id: context?.product_id ?? null,
        quantity: context?.quantity ?? null,
        final_price: finalPrice,
        rates: inclusiveRates,
        residual_cents: resolved.unclosed_residual_cents,
        invalid_inputs: resolved.invalid_inputs,
      });
    }
    return {
      total_rate: resolved.total_rate,
      total_tax_amount: resolved.total_tax_amount,
      base: resolved.base,
      total: resolved.total,
      taxes: source.taxes.map((tax, index) => ({
        ...tax,
        base: resolved.taxes[index].base,
        amount: resolved.taxes[index].amount,
      })),
      // B.3: ADR-10 ensancha `CalculatedTaxInfo` (de donde deriva
      // `DeclaredGrossTaxInfo`) con estos dos campos, así que también hay
      // que propagarlos acá — mismo residuo/entradas inválidas que ya
      // calculó `resolved` y que el `warn` de arriba reporta.
      unclosed_residual_cents: resolved.unclosed_residual_cents,
      invalid_inputs: resolved.invalid_inputs,
      resolved_from: 'declared_gross',
    };
  }

  private buildOrderItemSnapshot(params: {
    item: any;
    productName: string;
    sku?: string | null;
    description?: string;
    itemType: string;
    quantity: number;
    /**
     * Multiplicador monetario YA convertido a unidades de precio (ver
     * `buildPosOrderItem`). Con escala 1 es la cantidad de siempre.
     */
    lineUnits: number;
    /**
     * QUI-648 — `products.price_unit_quantity` vigente al vender. Se
     * snapshotea porque sin él el total deja de ser reproducible en cuanto el
     * comerciante cambie el producto de "por metro" a "por rollo". `1` (o
     * ausente) significa escala histórica y se persiste como `null`.
     */
    priceUnitQuantity?: number;
    unitBasePrice: number;
    finalUnitPrice: number;
    /**
     * F-010: el desglose viaja con el tipo del resolver
     * (`Awaited<ReturnType<TaxesService['calculateProductTaxes']>>`: por tasa
     * `{is_inclusive, base, ...}`). La segunda rama es el camino de ítems
     * custom (`calculateTaxCategoryTaxes`). La `base` por tasa viaja en
     * memoria — `order_item_taxes` no tiene columna de base (solo
     * `is_inclusive`), así que en el snapshot persiste el flag, no la base.
     *
     * QUI-INC — `tax_type` e `is_inclusive` son OBLIGATORIOS en AMBAS ramas.
     * Cuando eran opcionales, el snapshot los completaba (`?? 'iva'`,
     * `?? false`) y el resultado era una clasificación fiscal INVENTADA
     * conviviendo con el `tax_rate_id`/`tax_name`/`tax_rate` reales de otra
     * fila: la factura electrónica de la tienda 105 salió con "IVA 8 %"
     * siendo INC. Requiriéndolos, un resolver que no los traiga no compila —
     * la divergencia deja de ser posible por construcción.
     */
    taxInfo:
      | Awaited<ReturnType<TaxesService['calculateProductTaxes']>>
      | {
          total_rate: number;
          total_tax_amount: number;
          taxes: {
            tax_rate_id: number;
            name: string;
            rate: number;
            amount: number;
            tax_type: TaxFiscalType;
            is_inclusive: boolean;
            base?: number;
          }[];
        };
    costPrice: number | null;
    catalogUnitPrice: number | null;
    catalogFinalPrice: number | null;
    isPriceOverridden: boolean;
    priceOverrideReason?: string;
    priceOverriddenByUserId?: number;
    productId?: number;
    productVariantId?: number;
    // Multi-tarifa snapshot (Fase 5.5). Resuelto previamente por
    // `resolveTierSnapshotsForItems` y alineado por índice con `dto.items`.
    tierSnap?: PosTierSnapshot | null;
    // B.4/ADR-11 (G-1): contexto para el `logger.error` de la compuerta de
    // escritura, más abajo en esta misma función. Ya estaban en alcance en
    // los dos llamadores (`dtoStoreId`/`user` de `buildPosOrderItem`, igual
    // que B.3/F-112 con `invertDeclaredGross`) y no viajaban hasta acá — sin
    // ellos la compuerta no podría localizar tienda/usuario.
    storeId?: number | null;
    userId?: number | null;
    // QUI-999: matrix decision for restaurant lines (null = none).
    lineDestination?: ResolvedLineDestination | null;
  }): any {
    const lineBaseTotal = this.roundMoney(
      params.unitBasePrice * params.lineUnits,
    );
    const lineTaxTotal = this.roundMoney(
      params.taxInfo.total_tax_amount * params.lineUnits,
    );
    const isWeightedLine = Number(params.item.weight || 0) > 0;
    const itemTaxAmount = isWeightedLine
      ? lineTaxTotal
      : this.roundMoney(params.taxInfo.total_tax_amount);

    const orderItem: any = {
      product_name: params.productName,
      description: params.description,
      notes: params.item.notes || undefined,
      variant_sku: params.sku || undefined,
      variant_attributes: params.item.variant_attributes
        ? JSON.stringify(params.item.variant_attributes)
        : undefined,
      quantity: params.quantity,
      unit_price: this.roundMoney(params.unitBasePrice),
      total_price: lineBaseTotal,
      tax_rate: this.roundRate(params.taxInfo.total_rate),
      tax_amount_item: itemTaxAmount,
      cost_price: params.costPrice,
      catalog_unit_price:
        params.catalogUnitPrice === null
          ? undefined
          : this.roundMoney(params.catalogUnitPrice),
      catalog_final_price:
        params.catalogFinalPrice === null
          ? undefined
          : this.roundMoney(params.catalogFinalPrice),
      final_unit_price: this.roundMoney(params.finalUnitPrice),
      is_price_overridden: params.isPriceOverridden,
      price_override_reason: params.priceOverrideReason || undefined,
      price_overridden_by_user_id: params.priceOverriddenByUserId || undefined,
      weight: params.item.weight || undefined,
      weight_unit: params.item.weight_unit || undefined,
      // QUI-978 — snapshot de la unidad de venta (ver CreatePosPaymentItemDto).
      sale_unit_code_snapshot: params.item.sale_unit_code || null,
      sale_quantity_snapshot:
        params.item.sale_quantity != null
          ? new Prisma.Decimal(params.item.sale_quantity)
          : null,
      // QUI-1096 — unidad del precio para la reimpresión ("$25.000/kg").
      price_unit_code_snapshot: params.item.price_unit_code?.trim() || null,
      item_type: params.itemType,
      // Multi-tarifa (Fase 5.5): snapshot persistente. `null` cuando la línea
      // no tenía applied_price_tier_id o cuando la tarifa no existe en esta
      // tienda (fallback lenient, mismo patrón que OrdersService).
      //
      // NOTA: `applied_price_tier_id` es FK scalar. En nested-create dentro de
      // `orders.create({ data: { order_items: { create: [...] } } })`, Prisma
      // usa el variant *Checked* y rechaza el scalar FK directo — exige la
      // relación. Por eso lo asignamos abajo como `applied_price_tier: { connect }`.
      applied_price_tier_name_snapshot: params.tierSnap?.tier_name ?? null,
      // La presentación de la tarifa manda. Una línea de PESO de catálogo
      // recibe sus unidades de stock en `buildPosOrderItem`, calculadas por el
      // servidor (`resolveWeightLinesStockUnits`).
      stock_units_consumed: params.tierSnap?.stock_units_consumed ?? null,
      // QUI-648 — escala del precio al momento de vender. Solo se guarda
      // cuando realmente hay escala: `null` es "una unidad de stock = una
      // unidad de precio", que es todo el catálogo histórico.
      price_unit_quantity:
        params.priceUnitQuantity != null && params.priceUnitQuantity > 1
          ? params.priceUnitQuantity
          : null,
      // Plan KDS fire-flows: persistir la marca de "usar stock" del cajero.
      // Solo aplica a líneas `product_type='prepared'`; para el resto se
      // ignora. Default false para preservar el comportamiento retail.
      // QUI-999: where the matrix decides, the server owns `skip_kds` and
      // persists the destination; the client value is ignored there.
      skip_kds: params.lineDestination?.destination
        ? params.lineDestination.skip_kds
        : !!params.item.skip_kds,
      ...(params.lineDestination?.destination
        ? { fulfillment_destination: params.lineDestination.destination }
        : {}),
      // QUI-653 — "Para llevar" del POS (cobro directo). El flag viaja en el
      // DTO (`PosOrderItemDto.is_takeaway`, estampado por el checkout-shell
      // cuando el paso Consumo está en 'entrega'). El fire a cocina ya lo
      // propaga al ticket; aquí solo se persiste. Default false.
      is_takeaway: !!params.item.is_takeaway,
    };

    if (params.tierSnap?.tier_id != null) {
      orderItem.applied_price_tier = {
        connect: { id: params.tierSnap.tier_id },
      };
    }

    if (params.productId) {
      orderItem.products = { connect: { id: params.productId } };
    }

    if (params.productVariantId) {
      orderItem.product_variants = {
        connect: { id: params.productVariantId },
      };
    }

    if (params.taxInfo.taxes.length > 0) {
      orderItem.order_item_taxes = {
        // QUI-INC — los CUATRO campos fiscales de la fila salen del MISMO
        // objeto `tax`, que a su vez nació de UNA sola fila de catálogo
        // (`tax_rates` + su `tax_categories`). Ya no hay `??` en este mapeo:
        // sin defaults locales, `tax_rate_id=68` implica necesariamente el
        // `tax_name`, `tax_rate`, `tax_type` e `is_inclusive` de la 68.
        create: params.taxInfo.taxes.map((tax) => ({
          tax_rate_id: tax.tax_rate_id,
          tax_name: tax.name,
          tax_rate: this.roundRate(tax.rate),
          tax_amount: this.roundMoney(tax.amount * params.lineUnits),
          tax_type: tax.tax_type,
          is_compound: false,
          // F-010: el flag viaja al snapshot (UNA fila por tasa, decisión
          // N-filas F-002). Histórico = FALSE; el camino custom lo lee de
          // `tax_categories.is_inclusive` (F-052).
          is_inclusive: tax.is_inclusive,
        })),
      };
    }

    // G-1 (ADR-11/B.4): compuerta de escritura, evaluada sobre los valores
    // que están A PUNTO DE PERSISTIRSE (`orderItem`, no los `params` de
    // entrada). El predicado ciego `|unit_price × tax_rate − tax_amount_item|
    // ≤ 0,02` es CIERTO incluso en la orden 5928 (`6.188.000 × 0,19 =
    // 1.175.720`): el defecto de QUI-832 era internamente consistente. Éste
    // reconstruye el bruto cobrado (`unit_price` + el impuesto de la línea,
    // por unidad cuando la línea es pesable) y lo compara contra
    // `final_unit_price` — en la 5928 da `7.363.720 ≠ 6.188.000`, delta
    // 1.175.720.
    //
    // REGISTRA, NO LANZA. Se mide antes de bloquear: lanzar acá
    // convertiría una regresión de redondeo en una caja que no cobra en el
    // mostrador. El `CHECK` de dinero y el índice de `order_item_taxes` que
    // sí podrían bloquear viajan en D.13, con la migración.
    const weightValue = Number(params.item.weight || 0);
    const computedGrossUnitPrice = this.roundMoney(
      orderItem.unit_price +
        (weightValue > 0
          ? orderItem.tax_amount_item / weightValue
          : orderItem.tax_amount_item),
    );
    const grossMismatchDelta = this.roundMoney(
      computedGrossUnitPrice - orderItem.final_unit_price,
    );
    // P2-3 — umbral alineado con la compuerta de dinero del cobro: 1 ¢ en
    // centavos enteros (antes `>= 3` ¢ heredado del `> 0.02` en floats, que
    // dejaba pasar sin rastro los descuadres de 1-2 ¢ que la compuerta sí
    // mide). El único descuadre legítimo es el residuo closest-below que el
    // kernel ya reportó (`unclosed_residual_cents`, warn propio): ese delta
    // exacto no se vuelve a registrar como error. Solo registra, no lanza
    // (ADR-11/B.4).
    const knownResidualCents = Math.abs(
      Number((params.taxInfo as any).unclosed_residual_cents ?? 0),
    );
    const grossMismatchCents = Math.abs(Math.round(grossMismatchDelta * 100));
    if (
      differsByAtLeastCents(
        computedGrossUnitPrice,
        orderItem.final_unit_price,
        1,
      ) &&
      !(knownResidualCents > 0 && grossMismatchCents === knownResidualCents)
    ) {
      this.logger.error({
        event: 'pos.line_gross_mismatch',
        store_id: params.storeId ?? null,
        user_id: params.userId ?? null,
        product_id: params.productId ?? null,
        resolved_from: (params.taxInfo as any).resolved_from ?? 'custom',
        unit_price: orderItem.unit_price,
        tax_amount_item: orderItem.tax_amount_item,
        weight: weightValue,
        final_unit_price: orderItem.final_unit_price,
        computed_gross_unit_price: computedGrossUnitPrice,
        delta: grossMismatchDelta,
      });
    }

    // P2-4 — invariante I-1 (`total_price = unit_price × line_units`) en
    // centavos. Aquí se cumple por construcción (`lineBaseTotal`), así que es
    // la línea base de la métrica `orders.line_total_invariant_violation`:
    // con la bandera OFF (default) sólo registra; nunca bloquea el cobro.
    assertOrderLineTotalInvariant(
      {
        unit_price: orderItem.unit_price,
        total_price: orderItem.total_price,
        quantity: params.quantity,
        // Peso tal como lo guarda `numeric(10,3)` (F-085, `getPosLineUnits`).
        weight: weightValue > 0 ? Math.round(weightValue * 1000) / 1000 : null,
        price_unit_quantity: orderItem.price_unit_quantity ?? null,
      },
      {
        context: {
          writer: 'payments.pos',
          store_id: params.storeId ?? null,
          product_id: params.productId ?? null,
        },
      },
    );

    return orderItem;
  }

  /**
   * QUI-1488 — ¿el cobro trae una transferencia que esperar? Con dos no se puede: cada
   * una se verifica sola y la venta solo se cierra con la que salda el total.
   */
  private async chargesOneTransfer(tx: any, dto: CreatePosPaymentDto): Promise<boolean> {
    const legs = Array.isArray(dto.payments) ? dto.payments : [];
    const ids = legs.length ? legs.map((leg) => leg.store_payment_method_id) : [dto.store_payment_method_id];
    const methods = await this.loadLegMethodsById(
      tx,
      dto.store_id as number,
      [...new Set(ids)].filter((id): id is number => id != null),
    );
    const transfers = ids.filter((id) => id != null && methods[id]?.type === 'bank_transfer').length;
    if (transfers > 1) throw new VendixHttpException(ErrorCodes.PAY_AWAIT_ONE_TRANSFER_001);
    return transfers === 1;
  }

  /**
   * Resolve POS routing once from the selected method. Digital gateways are
   * processed after commit; ON_DELIVERY is recorded now but settled later.
   * The latter flag drives both the payment row and the order state.
   */
  private async resolvePosPaymentRoute(
    tx: any,
    dto: CreatePosPaymentDto,
    payableAmount?: number | null,
  ): Promise<{ isDigitalPayment: boolean; isOnDelivery: boolean }> {
    if (!dto.requires_payment) {
      return { isDigitalPayment: false, isOnDelivery: false };
    }
    // Cobro multimétodo: los tramos sólo admiten métodos directos, así que la
    // ruta nunca es digital ni contra entrega. Se validan AQUÍ (el llamador
    // pasa el total a cobrar ya final) para rechazar pasarela/contra entrega
    // antes del auto-fire de cocina y del inventario;
    // `processPosPaymentTransaction` re-verifica con la misma función al crear
    // las filas.
    const requestedLegs = Array.isArray(dto.payments) ? dto.payments : [];
    if (requestedLegs.length > 0) {
      const legMethodIds = [
        ...new Set(requestedLegs.map((leg) => leg.store_payment_method_id)),
      ];
      const methodsById = await this.loadLegMethodsById(
        tx,
        dto.store_id as number,
        legMethodIds,
      );
      const legsTotal = requestedLegs.reduce(
        (sum, leg) => sum + Number(leg.amount || 0),
        0,
      );
      const normalized = normalizePaymentLegs(
        dto, payableAmount ?? legsTotal, methodsById, { allowWallet: true },
      );
      if (normalized.legs.some((leg) => methodsById[leg.store_payment_method_id]?.type === 'wallet') &&
        (!dto.customer_id || !this.walletBalanceService || !dto.idempotency_key)) {
        throw new VendixHttpException(
          ErrorCodes.PAY_MULTI_TENDER_METHOD_NOT_ALLOWED,
          'Wallet requiere un cliente identificado y una referencia única del cobro.',
        );
      }
      return { isDigitalPayment: false, isOnDelivery: false };
    }
    if (dto.store_payment_method_id == null) {
      throw new VendixHttpException(
        ErrorCodes.PAY_METHOD_DISABLED_001,
        'Selecciona un método de pago para continuar.',
        { reason: 'payment_method_required' },
      );
    }
    const method = await tx.store_payment_methods.findFirst({
      where: { id: dto.store_payment_method_id, store_id: dto.store_id },
      include: { system_payment_method: true },
    });
    if (!method) {
      throw new VendixHttpException(
        ErrorCodes.PAY_METHOD_DISABLED_001,
        'El método de pago ya no está disponible. Elige otro.',
        { reason: 'payment_method_not_found' },
      );
    }
    const type = method?.system_payment_method?.type || '';
    // QUI-1406: nobody at the counter can confirm an Addi payment.
    if (type === 'addi') throw new VendixHttpException(ErrorCodes.PAY_ADDI_ONLINE_ONLY_001);
    const isOnDelivery = this.isOnDeliveryMethod(
      dto.store_payment_method_id,
      method,
    );
    return {
      isDigitalPayment: !isOnDelivery && ['wompi', 'wallet'].includes(type),
      isOnDelivery,
    };
  }

  /**
   * QUI-1166 — what a POS sale settles in the act, for the station deposit rule of its cart lines: the
   * whole sale for a direct method (cash, card, transfer, multi-tender legs), the initial payment of a
   * credit sale, and nothing for a draft. A gateway (Wompi, wallet) or a cash-on-delivery charge is born
   * `pending`: no money is settled yet, so it never counts as the deposit. Same method rule as
   * `resolvePosPaymentRoute`, without its validations (they run later, unchanged).
   */
  private async posSalePaidNow(tx: any, dto: CreatePosPaymentDto): Promise<'full' | number> {
    const paidNow = await this.posSalePaidNowBase(tx, dto);
    // S7 (abono): a partial payment settles ONLY what was paid in the act, so a
    // reservation deposit is measured against that amount, never as 'full'.
    if (paidNow === 'full' && dto.is_partial_payment === true) {
      const paid = this.posRequestedPaidAmount(dto);
      if (Number.isFinite(paid) && paid > 0) return Math.round(paid * 100);
    }
    return paidNow;
  }

  /**
   * Amount the cashier says is paid now: Σ `payments[].amount` (change is not a
   * leg amount) or, for a single method, `amount_received`.
   */
  private posRequestedPaidAmount(dto: CreatePosPaymentDto): number {
    if (Array.isArray(dto.payments) && dto.payments.length > 0) {
      return dto.payments.reduce((sum, leg) => sum + Number(leg.amount || 0), 0);
    }
    return Number(dto.amount_received ?? 0);
  }

  /**
   * S7 (abono general): decides whether this charge is a deliberate partial
   * payment. Returns `null` for everything else (flag off, zero-total sale or
   * paid >= total), so those keep the historical path byte for byte.
   *
   * For a real abono it returns the amount paid now and the DTO to charge: the
   * scalar contract becomes ONE leg (amount = paid) so the existing multi-tender
   * helpers persist the payment, its sale share, balance and cash movement.
   */
  private resolvePosPartialPlan(
    dto: CreatePosPaymentDto,
    payable: number,
    ctx: {
      hasWithholding: boolean;
      isTableBill: boolean;
      isImmediateSerialized: boolean;
    },
  ): { paid: number; dto: CreatePosPaymentDto } | null {
    if (dto.is_partial_payment !== true) return null;
    const payableCents = Math.round(Number(payable || 0) * 100);
    // Nothing to split on a $0 sale: it follows its normal path.
    if (payableCents <= 0) return null;

    const paid = this.posRequestedPaidAmount(dto);
    const paidCents = Math.round(paid * 100);
    if (!Number.isFinite(paid) || paidCents <= 0) {
      throw new VendixHttpException(
        ErrorCodes.POS_PARTIAL_AMOUNT_001,
        undefined,
        { payable_amount: payable },
      );
    }
    // Paid >= total is a normal full payment, whatever the flag says.
    if (paidCents >= payableCents) return null;

    const reason = ctx.isTableBill
      ? 'table_bill'
      : ctx.hasWithholding
        ? 'withholding'
        : ctx.isImmediateSerialized
          ? 'serialized_hand_over'
          : null;
    if (reason) {
      throw new VendixHttpException(
        ErrorCodes.POS_PARTIAL_NOT_ALLOWED_001,
        undefined,
        { reason },
      );
    }

    const requestedLegs = Array.isArray(dto.payments) ? dto.payments : [];
    if (requestedLegs.length === 0 && dto.store_payment_method_id == null) {
      throw new VendixHttpException(
        ErrorCodes.PAY_METHOD_DISABLED_001,
        'Selecciona un método de pago para continuar.',
        { reason: 'payment_method_required' },
      );
    }
    const legs =
      requestedLegs.length > 0
        ? requestedLegs
        : [
            {
              store_payment_method_id: dto.store_payment_method_id as number,
              amount: paid,
              amount_received: paid,
              payment_reference: dto.payment_reference,
              bank_account_id: dto.bank_account_id,
            },
          ];
    return { paid: paidCents / 100, dto: { ...dto, payments: legs } };
  }

  /**
   * QUI-1343 — charge of what is missing on a table check: a single method
   * becomes ONE leg for the balance, so the multi-tender path persists it with
   * its own sale share. `payments[]` already travels per leg and must add up to
   * the balance.
   */
  private toTableBalanceDto(
    dto: CreatePosPaymentDto,
    balanceDue: number,
  ): CreatePosPaymentDto {
    if (Array.isArray(dto.payments) && dto.payments.length > 0) return dto;
    if (dto.store_payment_method_id == null) return dto;
    return {
      ...dto,
      payments: [
        {
          store_payment_method_id: dto.store_payment_method_id,
          amount: balanceDue,
          amount_received: dto.amount_received,
          payment_reference: dto.payment_reference,
          bank_account_id: dto.bank_account_id,
        },
      ],
    };
  }

  private async posSalePaidNowBase(tx: any, dto: CreatePosPaymentDto): Promise<'full' | number> {
    if (dto.is_draft) return 0;
    if (dto.requires_payment === false) {
      return Math.round(Number(dto.installment_terms?.initial_payment ?? 0) * 100);
    }
    if (Array.isArray(dto.payments) && dto.payments.length > 0) return 'full';
    // No usable method: `resolvePosPaymentRoute` rejects the sale right after, in this same
    // transaction (bookings included), with its own message; do not pre-empt it with a deposit error.
    if (dto.store_payment_method_id == null) return 'full';
    const method = await tx.store_payment_methods.findFirst({
      where: { id: dto.store_payment_method_id, store_id: dto.store_id },
      include: { system_payment_method: true },
    });
    if (!method) return 'full';
    const isOnDelivery = this.isOnDeliveryMethod(dto.store_payment_method_id, method);
    const isDigital = ['wompi', 'wallet'].includes(method.system_payment_method?.type || '');
    return isOnDelivery || isDigital ? 0 : 'full';
  }

  /**
   * True when the payment method settles ON DELIVERY: the courier collects the
   * money at the door, so nothing enters the store's cash today.
   *
   * The discriminator is `system_payment_methods.processing_mode`, NOT a
   * literal list of method names. That column already exists, is already
   * seeded as `ON_DELIVERY` for `cash_on_delivery`, and is already what the
   * ecommerce checkout filters by (`checkout.service.ts`) and what the POS
   * frontend reads. Keying on the name instead would fork the definition of
   * "contra entrega" in two, and a second on-delivery method (card at the
   * door, Nequi to the courier) would silently fall back to recognizing cash.
   *
   * SAFE DEGRADATION — the `system_payment_methods` seed is CREATE-ONLY
   * (`system-payment-methods.seed.ts`: an existing row is skipped, never
   * updated), so a store older than the column can hold a row whose
   * `processing_mode` was never written. This method does NOT guess the mode
   * from the method name: it returns `false` (today's behavior — the charge
   * settles in band) and leaves a WARN naming the row, so the pending backfill
   * stays visible in the logs instead of being silently decided here.
   */
  private isOnDeliveryMethod(
    storePaymentMethodId: number | null | undefined,
    paymentMethod: {
      system_payment_method?: {
        processing_mode?: payment_processing_mode_enum | null;
      } | null;
    } | null,
  ): boolean {
    const processingMode =
      paymentMethod?.system_payment_method?.processing_mode ?? null;

    if (processingMode == null) {
      this.logger.warn(
        `[POS] store_payment_method #${storePaymentMethodId ?? 'unknown'} has no ` +
          `system_payment_method.processing_mode; treating the charge as settled in band ` +
          `(legacy behavior). A cash_on_delivery row created before the column needs a ` +
          `backfill to ON_DELIVERY, otherwise the POS keeps recognizing cash for a contra entrega.`,
      );
      return false;
    }

    return processingMode === payment_processing_mode_enum.ON_DELIVERY;
  }

  /**
   * Create or update order from POS data
   */
  /**
   * Bug 1 / Obj 4 (Fase K): apply a POS payment to an already-open
   * `table_sessions` row. Loads the session's draft order, appends the
   * POS items as `order_items`, recalculates totals, and returns the
   * order so the rest of `processPosPayment` (payments, inventory,
   * COGS, journal entries) reuses the same flow as a fresh sale.
   *
   * Validation:
   *  - The session must belong to the current store.
   *  - The session must be open (no `closed_at`).
   *  - The bound order must exist and be in a payable state (`draft` or
   *    `created`).
   */
  private async applyPosPaymentToTableSession(
    tx: any,
    dto: CreatePosPaymentDto,
    user: any,
    dtoStoreId: number,
  ): Promise<{
    order: any;
    // QUI-431 — alineado con la rama de venta fresca (`createOrUpdateOrderFromPos`)
    // para que el caller lea la misma forma; aquí solo se calcula sobre las
    // líneas nuevas que el DTO añadió al cierre de mesa.
    hasSerialized: boolean;
    promotionsSnapshot: any[];
    appliedPromotions: any[];
    couponInfo: PosCouponInfo;
    /** El cupón que la cuenta traía antes de este cobro. */
    previousCouponId: number | null;
    // Plan KDS fire-flows (B6): the auto-fire result captured inside the
    // table close-out, so the caller (`processPosPayment`) can surface it
    // in the response (`kitchen_fire`), flip `hasKitchenItems`, and emit
    // the `kitchen.fired` event + KDS SSE push AFTER the payment commit.
    // Null when nothing was fired (non-restaurant store, no prepared items,
    // all already consumed, all skip_kds).
    kitchenFire: {
      ticketId: number;
      firedItemSnapshots: Array<{
        orderItemId: number;
        productId: number;
        productName: string;
        quantity: number;
      }>;
      cogsTotal: number;
      consumedLineCount: number;
    } | null;
    // Restaurant Suite (edge Wompi): the session id that was CLOSED in this
    // transaction, or null when the close was deferred (digital payment
    // awaiting webhook) or nothing was closed. The caller emits `session_closed`
    // post-commit only when this is non-null.
    closedSessionId: number | null;
    // Orden vinculada a la sesión abierta. El caller proyecta solo cuando
    // existe una fila de pago `succeeded`, dentro de la misma transacción.
    tableSessionOrderId: number | null;
    // QUI-1343 — what is left to charge when the check already had settled
    // payments; null when nothing had been paid (the whole total is charged).
    tableBalanceDue: number | null;
    // QUI-1488 — the diner already left a payment to confirm on this check.
    tableHasDinerPayment: boolean;
    /** QUI-1519: avisos de pago vigentes de la cuenta. */
    reportedPayments: OpenReport[];
    // Regla de negocio (owner, 2026-09-28) — ver comentario en el `return`.
    discount_already_applied_to_lines: boolean;
  }> {
    const tableSessionId = dto.table_session_id!;

    // QUI-1343 — two devices charging the same table: take the order row lock
    // BEFORE reading the check, so the second one waits and then reads the
    // payment the first one committed. `dtoStoreId` comes from the request
    // context; a session of another store locks nothing and is rejected below.
    const sessionRef = await tx.table_sessions.findUnique({
      where: { id: tableSessionId },
      select: { order_id: true },
    });
    if (sessionRef?.order_id != null) {
      await tx.$queryRaw`
        SELECT id FROM orders
        WHERE id = ${sessionRef.order_id} AND store_id = ${dtoStoreId}
        FOR UPDATE
      `;
    }
    // QUI-1435 — la caja cobra la orden guardada de esta misma mesa: sus
    // productos ya están en la cuenta, sumarlos otra vez la duplicaría.
    if (
      dto.expected_total != null &&
      dto.order_id != null &&
      dto.order_id === sessionRef?.order_id
    ) {
      dto = { ...dto, items: [] };
    }

    const session = await tx.table_sessions.findUnique({
      where: { id: tableSessionId },
      include: {
        order: {
          include: {
            stores: { select: { organization_id: true } },
            refunds: COMPLETED_REFUNDS_NET_SELECT,
          },
        },
      },
    });
    if (!session) {
      throw new VendixHttpException(
        ErrorCodes.TABLE_SESSION_NOT_FOUND,
        'Sesión de mesa no encontrada',
      );
    }
    if (session.store_id !== dtoStoreId) {
      throw new VendixHttpException(
        ErrorCodes.STORE_CONTEXT_001,
        'La mesa pertenece a otra tienda',
      );
    }
    if (session.closed_at != null) {
      throw new VendixHttpException(
        ErrorCodes.TABLE_SESSION_ALREADY_OPEN,
        'La mesa ya está cerrada',
      );
    }
    if (!session.order) {
      throw new VendixHttpException(
        ErrorCodes.TABLE_SESSION_NOT_FOUND,
        'La sesión de mesa no tiene una orden vinculada',
      );
    }
    // Con cuentas independientes activas la orden principal es solo
    // informativa: el único cobro válido es por cuenta (split/accounts/:id/pay).
    assertNoActiveFinancialSplit(session.order);

    // QUI-704 / QUI-1343 — second-charge guard. The session stays open after a
    // payment, so the BALANCE decides: a settled check with nothing owed is
    // rejected; one that still owes money is charged only for what is missing.
    const checkPayments = await tx.payments.findMany({
      where: {
        order_id: session.order_id,
        state: { in: ['pending', ...SETTLED_PAYMENT_STATES] },
      },
      select: {
        id: true,
        state: true,
        amount: true,
        withheld_amount: true,
        gateway_response: true,
        gateway_reference: true,
        receipt_s3_key: true,
        receipt_uploaded_at: true,
        store_payment_method_id: true,
      },
    });
    const pendingPayments = checkPayments.filter((payment: any) => payment.state === 'pending');
    const priorPayments = checkPayments.filter((payment: any) => payment.state !== 'pending');
    assertNoTransferAwaited(pendingPayments);
    // QUI-1519: lo que avisó un mesero lo registra caja; avisar no da permiso de cobro.
    if (pendingPayments.some((payment: any) => isReportedPayment(payment) && reportedMark(payment)?.source === 'staff')) {
      assertCanConfirmTablePayments();
    }
    const hasPriorPayments = priorPayments.length > 0;
    const priorSettled = getPaidTowardSale({
      ...session.order,
      payments: priorPayments,
    }).toNumber();
    // QUI-1361 — the abonos from Cuentas por cobrar are not in `payments`, and a
    // credit sale returned and reactivated owes nothing: neither owes the total.
    if (
      session.order.payment_form === '2' &&
      (hasPriorPayments ||
        creditOrderBalanceDue(await withCreditReceivable(tx, session.order), []) <
          Number(session.order.grand_total ?? 0) - 0.01)
    ) {
      throw new VendixHttpException(
        ErrorCodes.ORD_PAY_CREDIT_ORDER_001,
        'La cuenta es a crédito: registra el abono desde el detalle de la orden.',
      );
    }
    if (hasPriorPayments) {
      // Same 1-cent tolerance as the finish guard. A credit sale or a draft
      // cannot be created over money already received.
      if (
        dto.requires_payment === false ||
        dto.is_draft === true ||
        this.roundMoney(Number(session.order.grand_total ?? 0) - priorSettled) <= 0.01
      ) {
        rejectTableAlreadyCharged();
      }
    }
    assertNoOrderChargeInProgress(session.order);
    await cancelRejectedAwaitedTransfers(
      tx,
      this.orderHistory,
      {
        id: session.order_id,
        store_id: dtoStoreId,
        organization_id: session.order.stores?.organization_id,
      },
      pendingPayments,
    );

    // The screen may be stale: compare what it showed with what the check owes
    // now (stored total, before this charge reprices it). A single method over
    // a previous payment must say what it saw; `payments[]` already has to add
    // up to the balance.
    const owedNow = this.roundMoney(
      Number(session.order.grand_total ?? 0) - priorSettled,
    );
    const isScalarCharge = !(Array.isArray(dto.payments) && dto.payments.length > 0);
    if (
      dto.expected_amount_due != null
        ? Math.abs(owedNow - dto.expected_amount_due) > 0.01
        : hasPriorPayments && isScalarCharge
    ) {
      rejectTableBalanceChanged(
        dto.expected_amount_due != null
          ? tableBalanceChangedText(owedNow)
          : `La mesa ya tiene pagos y solo falta ${formatTableMoney(owedNow)}. Cobra ese saldo desde la mesa.`,
        owedNow,
      );
    }

    // Same multi-tarifa validation as the regular path. `dto.items`
    // is optional when a table session is being closed out — the items
    // already live on the draft order. We only validate tiers when the
    // caller actually sent items, to keep the close-out path
    // dependency-free.
    const context = RequestContextService.getContext();
    const tierSnapshots =
      dto.items && dto.items.length > 0
        ? await resolveTierSnapshotsForItems(tx, dto.items, context)
        : [];

    // ERR-07 / DB-14 — invariante "prepared + variantes exige variante".
    // El POS payment flow NO la aplicaba antes (este fue el camino que
    // slipped por `createOrder` para oi_id=1660). Mismo helper que
    // `orders.service.ts create/updateOrderItems/updateOrderFromEditor`.
    if (dto.items && dto.items.length > 0) {
      await assertVariantRequiredForPrepared(tx, dto.items);
    }

    // Build the new order_items from the POS payload (if any).
    const tableLineDestinations =
      dto.items && dto.items.length > 0
        ? await resolveLineDestinations(
            tx,
            dtoStoreId,
            this.toDestinationLines(dto.items),
            { industries: await this.storeIndustries(tx, dtoStoreId) },
          )
        : [];
    const tableLineCatalog = await loadPosLineCatalog(
      tx,
      this.taxes_service,
      dtoStoreId,
      dto.items ?? [],
    );
    const newItems =
      dto.items && dto.items.length > 0
        ? await Promise.all(
            dto.items.map((item, index) =>
              this.buildPosOrderItem(
                tx,
                item,
                dtoStoreId,
                user,
                tierSnapshots[index],
                session.order_id,
                tableLineDestinations[index] ?? null,
                false,
                tableLineCatalog,
              ),
            ),
          )
        : [];

    // Re-derive totals from the (now augmented) order. We re-fetch the
    // order with its current items to compute the new sums in one pass.
    const existingItems = await tx.order_items.findMany({
      where: { order_id: session.order_id, cancelled_at: null },
      include: { order_item_taxes: true },
      orderBy: { id: 'asc' },
    });
    const mergedItems = [...existingItems, ...newItems];

    const newSubtotal = this.roundMoney(
      mergedItems.reduce(
        (sum, item) => sum + Number(item.total_price || 0),
        0,
      ),
    );
    // Impuesto PRE-descuento — sólo usado para el umbral/porcentaje del
    // cupón (F-017, bruto) y como base del retax de abajo. El valor
    // PERSISTIDO en `orders.tax_amount` es el post-descuento (`finalTax`).
    const preDiscountTaxAmount = this.roundMoney(
      mergedItems.reduce((sum, item, idx) => {
        // Ítems ya persistidos: su impuesto guardado puede ser post-descuento
        // de un cierre previo sin pago exitoso; se reconstruye desde
        // `tax_rate × total_price` (estable) para no componer el descuento.
        if (idx < existingItems.length) {
          const persistedRows = (item as any).order_item_taxes;
          return (
            sum +
            this.resolvePreDiscountLineTax(
              item,
              Array.isArray(persistedRows) ? persistedRows : [],
            )
          );
        }
        const nestedTaxes = (item as any).order_item_taxes ?? [];
        if (Array.isArray(nestedTaxes) && nestedTaxes.length > 0) {
          return (
            sum +
            nestedTaxes.reduce(
              (taxSum: number, tax: any) =>
                taxSum + Number(tax.tax_amount || 0),
              0,
            )
          );
        }
        // Idem `createOrUpdateOrderFromPos`: `tax_amount_item` es por unidad
        // de PRECIO, no por unidad de stock (QUI-648).
        const multiplier =
          Number((item as any).weight || 0) > 0
            ? 1
            : resolvePriceUnits(
                Number(item.quantity || 1),
                (item as any).price_unit_quantity,
              );
        return sum + Number(item.tax_amount_item || 0) * multiplier;
      }, 0),
    );
    // F-017 — subtotal BRUTO (base + impuesto). Es la base comercial: sobre
    // ella se evalúan el umbral y el porcentaje del cupón, y el porcentaje de
    // la propina. Con la base gravable a secas, la línea exclusiva arrastraba
    // los dos 19 % abajo: cupones que dejan de aplicar y propina del mesero
    // recortada. Ver ADR-07 — lo comercial se expresa en bruto.
    const newSubtotalGross = this.roundMoney(newSubtotal + preDiscountTaxAmount);
    const shippingCost = this.roundMoney(dto.shipping_cost || 0);
    // E.6 — el porcentaje usa productos brutos (subtotal + impuesto), nunca
    // envío ni la propina previa. La propina suma al total, pero queda fuera
    // de subtotal_amount y tax_amount; resolveTip ancla el monto pactado.
    await this.assertPosTipPolicy(tx, dto, dtoStoreId, newSubtotalGross);
    const resolvedTip = resolveTip(dto, newSubtotalGross, (v) =>
      this.roundMoney(v),
    );
    // QUI-1343 — the amount on the table screen already includes the tip stored
    // on the order (also after voiding its payment): charging it keeps that tip.
    // Voiding a charge now removes its tip; orders voided before that still have it.
    // QUI-1362 — with no live payment, that tip belongs to a voided charge: a new
    // tip replaces it, and an explicit 0 removes it (the cashier took it off).
    // Tips only add up when the earlier one was really paid.
    const replacesVoidedTip =
      !hasPriorPayments && (resolvedTip.amount > 0 || dto.tip_amount === 0);
    const priorTip =
      !replacesVoidedTip && (hasPriorPayments || dto.expected_amount_due != null)
        ? this.roundMoney(Number(session.order.tip_amount ?? 0))
        : 0;
    const tip = this.roundMoney(priorTip + resolvedTip.amount);
    const keepsPriorTip = priorTip > 0 && !(resolvedTip.amount > 0);
    // Two tips added up are a fixed amount: neither entry describes the sum.
    const addsToPriorTip = priorTip > 0 && resolvedTip.amount > 0;
    const resolvedTipType = keepsPriorTip
      ? session.order.tip_type
      : addsToPriorTip ? 'fixed' : resolvedTip.type;
    const resolvedTipValue = keepsPriorTip
      ? session.order.tip_value
      : addsToPriorTip ? tip : resolvedTip.value;
    const resolvedTipWaiterId = keepsPriorTip
      ? session.order.tip_waiter_id
      : (dto.tip_waiter_id ?? (addsToPriorTip ? session.order.tip_waiter_id : null));
    // Re-evaluate promotions + coupons over the merged subtotal so the
    // final total stays consistent with the fresh path.
    // La promo se cotiza sobre TODAS las líneas vivas de la cuenta: las ya
    // persistidas (bruto pre-descuento) más las nuevas de `dto.items`. Antes
    // sólo se cotizaba `dto.items`, vacío en el cobro desde la mesa, y la
    // promo de producto nunca llegaba a las líneas cargadas a la cuenta.
    const persistedCategoryIds = await loadCategoryIdsByProduct(
      tx,
      existingItems.map((item: any) => Number(item.product_id)),
    ).catch(() => new Map<number, number[]>());
    const persistedQuoteItems = existingItems
      .map((item: any, index: number) =>
        persistedLineToPromotionQuoteItem(item, index, persistedCategoryIds),
      )
      .filter((item): item is PromotionQuoteItemInput => item != null);
    const promotionQuote = await this.calculatePosPromotionQuote(
      // QUI-1343 — same customer the open check was priced with: without it, a
      // customer promotion shown on screen is not the one charged.
      dto.customer_id == null && !dto.customer_alias
        ? { ...dto, customer_id: session.order.customer_id ?? undefined }
        : dto,
      session.order_id ?? null,
      { items: persistedQuoteItems, lineOffset: existingItems.length },
      newItems,
    );
    // F1: el motor cotizó el arreglo combinado `[...existingItems,
    // ...newItems]` y su `line_id` ya es el índice de la línea que se retaxa.
    const tableLineCount = existingItems.length + newItems.length;
    const tableLineOf = (lineIndex: number) =>
      lineIndex < tableLineCount ? lineIndex : null;
    const tablePromotion = resolveGrossPromotionByLine(
      [...existingItems, ...newItems].map((item) => this.posLineGross(item)),
      this.buildPosDiscountSplit(promotionQuote, 0, tableLineCount, tableLineOf),
    );
    const couponInfo = await this.calculatePosCouponDiscount(
      dto,
      newSubtotalGross,
      promotionQuote.total_discount,
      session.order_id ?? null,
      newItems.map((item) => this.posLineGross(item)),
      tablePromotion.slice(existingItems.length),
      existingItems.map((item, index) => ({
        product_id: item.product_id,
        variant_id: item.product_variant_id ?? null,
        quantity: Number(item.quantity || 0),
        weight: item.weight == null ? null : Number(item.weight),
        line_total: this.posLineGross(item),
        promotion_discount: tablePromotion[index] ?? 0,
      })),
    );
    const totalGrossDiscount = this.roundMoney(
      promotionQuote.total_discount + couponInfo.discount_amount,
    );
    // Regla de negocio (owner, 2026-09-28): el cupón/promoción descuenta
    // sobre la base SIN impuesto; el impuesto de línea se recalcula sobre esa
    // base ya descontada (nunca se suma pre-descuento). `newTax` pasa a ser
    // post-descuento y `totalDiscount` pasa a ser BASE-only (antes era bruto)
    // — mismo cambio de contrato que `createOrUpdateOrderFromPos`. Las líneas
    // YA persistidas (`existingItems`) reciben `tx.order_items.update()` /
    // `tx.order_item_taxes.update()`; las nuevas se mutan en memoria antes
    // del `tx.orders.update` de abajo.
    const tableDiscountSplit = this.buildPosDiscountSplit(
      promotionQuote,
      couponInfo.discount_amount,
      tableLineCount,
      tableLineOf,
      couponDiscountByLine(
        couponInfo.discount_by_item,
        tableLineCount,
        (index) => index,
      ),
    );
    const retaxResult = await this.retaxMergedPosOrderItemsForTableClose(
      tx,
      existingItems,
      newItems,
      totalGrossDiscount,
      tableDiscountSplit,
    );
    const newTax = retaxResult.tax_amount;
    const totalDiscount = retaxResult.discount_amount_base;
    // Se registra la cuenta completa. Si ya tenía productos, la caja no los
    // sumó en su total: cobrarla así le cargaría al cliente lo que no vio.
    assertSaleTotalShown(
      dto,
      mergedItems,
      { subtotal: newSubtotal, tax: newTax, discount: totalDiscount },
      promotionQuote,
      existingItems.length === 0 ? 'new' : newItems.length > 0 ? 'table' : 'saved',
    );
    const grandTotal = this.roundMoney(
      Math.max(0, newSubtotal + newTax - totalDiscount + shippingCost + tip),
    );
    // QUI-1343 — repricing may change the check (a promotion that expired since
    // the last product). Never charge an amount the screen did not show. Lines
    // or codes sent with the charge change the total on purpose.
    const chargeChangesTotal =
      newItems.length > 0 ||
      !!dto.coupon_code ||
      dto.coupon_id != null ||
      (dto.promotion_ids?.length ?? 0) > 0;
    if (dto.expected_amount_due != null && !chargeChangesTotal) {
      const repricedDelta = this.roundMoney(
        newSubtotal + newTax - totalDiscount -
          (Number(session.order.grand_total ?? 0) -
            Number(session.order.tip_amount ?? 0) -
            Number(session.order.shipping_cost ?? 0)),
      );
      if (Math.abs(repricedDelta) > 0.01) {
        const owedRepriced = Math.max(0, this.roundMoney(owedNow + repricedDelta));
        rejectTableBalanceChanged(
          tableBalanceChangedText(owedRepriced),
          owedRepriced,
          session.order_id,
        );
      }
    }
    const balanceDue = hasPriorPayments
      ? this.roundMoney(grandTotal - priorSettled)
      : null;
    if (balanceDue != null && balanceDue <= 0.01) rejectTableAlreadyCharged();

    const tableRegisteredBy = user?.id ?? null;

    const tableOrderNote = mergeOrderNote(
      session.order?.notes,
      resolvePosOrderNote(dto),
    );

    // Persist new items + totals on the session's order. Customer is
    // updated here (in case the picker was changed) but only when one is
    // provided; an anonymous sale keeps the existing customer_id.
    const updated = await tx.orders.update({
      where: { id: session.order_id },
      data: {
        delivery_type: 'dine_in',
        ...(session.order?.created_by_user_id == null && tableRegisteredBy
          ? { created_by_user_id: tableRegisteredBy }
          : {}),
        // QUI-1284: solo llega cuando la mesa aún no tenía vendedor.
        ...(dto.resolved_seller_user_id != null
          ? { seller_user_id: dto.resolved_seller_user_id }
          : {}),
        // ADR-9 (CP-POLLO-ARABE-727): alias↔cliente mutuamente excluyentes
        // (CHECK orders_customer_xor_alias). El alias también aplica a mesas
        // (FB-21 cerrado): al fijar customer_id garantizamos customer_alias NULL,
        // y si el cierre trae `customer_alias` lo PERSISTIMOS (limpiando
        // customer_id). A.3 dejó este guard manejando solo customer_id; B.4 lo
        // extiende a la rama alias.
        ...(dto.customer_id != null
          ? { customer_id: dto.customer_id, customer_alias: null }
          : dto.customer_alias != null
            ? { customer_id: null, customer_alias: dto.customer_alias }
            : {}),
        ...(newItems.length > 0
          ? { order_items: { create: newItems } }
          : {}),
        subtotal_amount: newSubtotal,
        tax_amount: newTax,
        discount_amount: totalDiscount,
        grand_total: grandTotal,
        shipping_cost: shippingCost,
        // QUI-1492 — el premio queda en la orden de la mesa: así se conserva, se suelta
        // y se devuelve igual que en las demás ventas.
        ...(couponInfo.loyalty_reward_id != null
          ? { coupon_id: couponInfo.coupon_id, coupon_code: couponInfo.coupon_code }
          : {}),
        // GAP-6 — propina persistida aparte (no entra a subtotal/tax).
        // carril D / D3: tip_amount + metadatos (tip_type, tip_value,
        // tip_waiter_id). Los metadatos quedan en NULL si no llegaron.
        tip_amount: tip,
        tip_type: resolvedTipType,
        tip_value: resolvedTipValue,
        tip_waiter_id: resolvedTipWaiterId,
        // Hotfix G — the cart note typed at checkout reaches the KDS and the
        // comanda (`orders.notes`) without erasing the table order's note.
        ...(tableOrderNote !== undefined ? { notes: tableOrderNote } : {}),
        updated_at: new Date(),
        // The table's own order already carries `channel=pos` from the
        // session creation; we keep that and just refresh totals.
      },
      include: { order_items: true, stores: true },
    });

    // Plan order-truth-and-invoice-tz (Step 6) — sólo se registra si el
    // cierre realmente trajo un customer_id nuevo y distinto del que ya
    // tenía la orden de la mesa (una venta anónima repetida no es un cambio).
    if (
      dto.customer_id != null &&
      dto.customer_id !== session.order?.customer_id
    ) {
      await this.orderHistory?.record(tx, {
        orderId: session.order_id,
        storeId: dtoStoreId,
        organizationId: session.order?.stores?.organization_id ?? undefined,
        type: 'customer_changed',
        payload: {
          from_customer_id: session.order?.customer_id ?? null,
          to_customer_id: dto.customer_id,
        },
      });
    }

    // ----------------------------------------------------------------
    // Plan KDS fire-flows (B6): auto-fire the pending `prepared` items
    // of the table's draft order to the kitchen BEFORE the session is
    // closed. Same core as B5 (`processPosPayment`) and B7
    // (`split-order.service`): resolve the fireable order_item_ids
    // (prepared + active recipe handled inside `prepareFireContext` +
    // `inventory_consumed_at_fire=false` + NOT skip_kds — including the
    // items just appended in this close-out), then call
    // `prepareFireContext` + `fireOrderItemsInTx` INSIDE the same
    // $transaction so the flag flip + leaf-stock consumption +
    // kitchen_ticket create are atomic with the order/session write.
    //
    // The deferred `kitchen.fired` event + KDS SSE push run AFTER the
    // payment $transaction commits, from `processPosPayment` (which
    // owns the commit boundary and calls `emitKitchenFiredAfterCommit`).
    //
    // Anti-double-fire: once these items are flagged
    // `inventory_consumed_at_fire=true`, the B5 block in
    // `processPosPayment` re-reads candidates with that flag = false and
    // finds nothing, so it becomes a no-op. The same flag keeps
    // `updateInventoryFromOrder` from re-discounting at payment.
    let kitchenFire:
      | {
          ticketId: number;
          firedItemSnapshots: Array<{
            orderItemId: number;
            productId: number;
            productName: string;
            quantity: number;
          }>;
          cogsTotal: number;
          consumedLineCount: number;
        }
      | null = null;
    if (storeIsRestaurant((updated as any).stores?.industries)) {
      const fireableItems = await tx.order_items.findMany({
        where: {
          order_id: session.order_id,
          skip_kds: false,
          product_id: { not: null },
          inventory_consumed_at_fire: false,
          products: { product_type: 'prepared' },
          // QUI-989 — los pedidos programados no se disparan a cocina al cobrar.
          orders: { fulfillment_schedule: { is: null } },
        },
        select: { id: true },
      });
      const candidateIds = fireableItems.map((i) => i.id);
      if (candidateIds.length > 0) {
        // Pass `tx` so the catalog reads (recipes, BOM, default
        // locations) and the just-appended order_items are visible on
        // the SAME connection as the order write (mirrors B5).
        const ctx = await this.kitchenFireService.prepareFireContext(
          session.order_id,
          candidateIds,
          tx,
        );
        if (ctx && ctx.firedItemIds.length > 0) {
          kitchenFire = await this.kitchenFireService.fireOrderItemsInTx(
            tx,
            dtoStoreId,
            ctx,
          );
        }
      }
    }

    // Table lifecycle on POS sale confirmation:
    //
    // The table STAYS `occupied` and the session STAYS OPEN after a POS
    // sale. The order is persisted (with its order_items, totals, payments
    // row, inventory, journal) and the table remains on the "occupied" list
    // for staff. The session is only closed (and the table transitions to
    // `cleaning`) when the operator explicitly closes the account via the
    // canonical `TableSessionsService.closeSession` endpoint — never at
    // sale time. This matches the user's expected flow:
    //   1. POS sale confirmed → table `occupied`, session OPEN
    //   2. Staff closes account via tables module → `closeSession` →
    //      session closed, table → `cleaning`
    //   3. Staff marks table ready → `cleaning` → `available`
    //
    // Deferred payments (Wompi / wallet pending) ALREADY keep the session
    // open and the table `occupied` (the canonical closeSession path closes
    // it later when the gateway webhook confirms payment). For non-deferred
    // payments, we used to close the session here AND set the table to
    // `cleaning` — that was the bug: the table vanished from the
    // "occupied" list and the operator lost track of the active session
    // until they explicitly re-opened it. The fix removes both side effects
    // so both flows behave the same: session open, table `occupied` until
    // someone calls the canonical closeSession.
    //
    // POS sale confirmation must never auto-close the table session or flip
    // `tables.status`. The canonical `TableSessionsService.closeSession`
    // endpoint owns that transition, called explicitly by staff when the
    // account is closed out. Deferred digital payments (Wompi/wallet) close
    // through the gateway webhook, never here. `closedSessionId` is kept
    // in the return shape so the post-commit `session_closed` SSE emission,
    // gated on `result.closed_session_id`, never fires from POS.
    //
    // `isDeferredDigitalMethod` was historically queried in this branch; it
    // is no longer needed because both deferred and non-deferred flows now
    // share the same lifecycle. Re-introduce it here only if a downstream
    // consumer (operator hint, async messaging) needs to branch on it.
    const closedSessionId: number | null = null;

    // QUI-431 — detección de serializados sobre TODAS las líneas del pedido de
    // la mesa (las que ya vivían en el draft + las nuevas del cierre), no solo
    // `dto.items`. Un serializado agregado en cualquier momento de la sesión
    // debe disparar el desvío a remisión; si solo miráramos las líneas del
    // cierre, una unidad serializada del draft se consumiría por FIFO silencioso
    // en lugar de diferirse. `updated.order_items` es el set persistido tras el
    // merge (incluye viejas + nuevas con IDs reales).
    const hasSerialized = await this.orderHasSerializedItems(
      tx,
      ((updated as any).order_items ?? []).map((i: any) => ({
        product_id: i.product_id,
      })) as PosOrderItemDto[],
    );

    return {
      order: updated,
      hasSerialized,
      promotionsSnapshot: promotionQuote.order_promotions_snapshot ?? [],
      appliedPromotions: promotionQuote.applied_promotions ?? [],
      couponInfo,
      previousCouponId: session.order?.coupon_id ?? null,
      kitchenFire,
      closedSessionId,
      tableSessionOrderId: session.order_id,
      tableBalanceDue: balanceDue,
      // QUI-1519: un aviso no cuenta. Este cobro lo cierra, y su transferencia espera
      // al banco igual que la que nadie avisó.
      tableHasDinerPayment: pendingPayments.some(
        (payment: any) => payment.gateway_response?.table_session_id != null && !isReportedPayment(payment),
      ),
      // El que Pagos rechazó ya se anuló arriba: no respalda ningún pago.
      reportedPayments: pendingPayments.filter(
        (payment: any) => isReportedPayment(payment) && !isRejectedAwaitedTransfer(payment),
      ),
      // Regla de negocio (owner, 2026-09-28): `orders.tax_amount` ya salió
      // post-descuento y `orders.discount_amount` ya es BASE-only (ver
      // `retaxMergedPosOrderItemsForTableClose`). Consumidores que recalculan
      // impuesto post-descuento (p.ej. `buildOrderSaleTaxPayload` en
      // `payment.received`) deben leer esta bandera para NO re-aplicar el
      // descuento una segunda vez.
      discount_already_applied_to_lines: true,
    };
  }

  /**
   * QUI-535 — resolve the `table_sessions.id` a POS payment must be
   * applied to, given only the `tables.id` the cashier picked.
   *
   * Runs INSIDE the payment transaction and is the seam that moves the
   * "abrir mesa" write from the checkout wizard (where a back-navigation,
   * a switch to takeaway or a closed tab left the mesa `occupied` with a
   * $0 draft order forever) to the charge itself.
   *
   * Behavior:
   *  1. The table must exist and belong to the request store — checked
   *     BEFORE any write, mirroring `applyPosPaymentToTableSession`.
   *  2. If the mesa already has an open check (opened from the tables
   *     module or by a diner scanning the QR), that session is REUSED.
   *     Idempotent on purpose — same contract as
   *     `TableSessionsService.openTableSessionPublic`; it must never fail
   *     with `TABLE_SESSION_ALREADY_OPEN`, and it must never create a
   *     second check for one mesa.
   *  3. Otherwise the mesa is opened via
   *     `TableSessionsService.createOpenSessionInTx` on THIS transaction,
   *     so the draft order + session + `tables.status='occupied'` commit
   *     (or roll back) together with the payment.
   *
   * Why the lookup uses `tx` instead of `TablesService.getActiveSession`:
   * the read must see this transaction's own snapshot (the caller may
   * retry, and the very next statements write the session we are about to
   * create), and `TablesService` queries the non-transactional client, so
   * it cannot honor read-your-writes here. `PaymentsService` also does not
   * depend on `TablesService`, and wiring it in would mean touching
   * `payments.module.ts`, outside this change. The `store_id` filter is
   * therefore written explicitly — the scope-safe `findFirst` shape from
   * `vendix-prisma-scopes`, never `findUnique`.
   *
   * NOTE: `session_opened` is deliberately NOT emitted for a mesa opened
   * here. In the normal POS flow (cash/card/transfer) the session is
   * opened and closed in this same transaction, and the post-commit
   * `session_closed` emission already carries the observable transition.
   */
  private async resolvePosTableSessionId(
    tx: any,
    tableId: number,
    dtoStoreId: number,
    dto: CreatePosPaymentDto,
    user: any,
  ): Promise<{ id: number; previousTableStatus?: table_status_enum }> {
    const table = await tx.tables.findFirst({ where: { id: tableId } });
    if (!table) {
      throw new VendixHttpException(
        ErrorCodes.TABLE_NOT_FOUND,
        'Mesa no encontrada',
      );
    }
    if (table.store_id !== dtoStoreId) {
      throw new VendixHttpException(
        ErrorCodes.STORE_CONTEXT_001,
        'La mesa pertenece a otra tienda',
      );
    }

    const activeSession = await tx.table_sessions.findFirst({
      where: {
        table_id: tableId,
        store_id: dtoStoreId,
        closed_at: null,
      },
      orderBy: { opened_at: 'desc' },
      select: { id: true },
    });
    if (activeSession) {
      return { id: activeSession.id };
    }

    const opened = await this.tableSessionsService.createOpenSessionInTx(tx, {
      tableId,
      storeId: dtoStoreId,
      openedBy: user?.id ?? null,
      customerId: dto.customer_id ?? null,
      channel: 'pos',
      deliveryType: 'dine_in',
      // The POS charge does not capture the party size; the mesa can be
      // annotated later via `setGuestCount` exactly like a QR open.
      guestCount: null,
      internalNotes: 'Mesa abierta al cobrar desde POS',
      // Already resolved by `processPosPayment` before opening the
      // transaction — passing it avoids a settings read while the tx is
      // held open.
      currency: dto.currency,
    });

    return { id: opened.id, previousTableStatus: opened.previous_table_status };
  }

  /**
   * Impuesto opcional por tarifa de envío en la venta POS (contrato
   * shipping-rate-tax). El frontend manda `shipping_rate_id` si la tarifa
   * cotizó el costo o si gobierna el impuesto de `manual_shipping_price`.
   * - Sin `shipping_rate_id` ⇒ copia vacía y `rate_id` null. Un
   *   `manual_shipping_price` explícito en ese caso es una tarifa personalizada
   *   POS (gross, sin impuesto); requiere un método activo del mismo store.
   * - Con precio manual explícito y la tarifa SÍ recotiza la dirección ⇒ el
   *   servidor deriva bruto y copia fiscal desde la tarifa seleccionada, sin
   *   exigir que iguale su precio automático.
   * - Con precio manual explícito y la tarifa NO recotiza (sin
   *   `country_code`, dirección no resoluble, o fuera de cobertura) ⇒ NO
   *   rechaza (H5): cae al contrato de costo manual sin impuesto, igual que
   *   el comportamiento previo a PR #860, conservando el `rate_id`.
   * - Con él: la tarifa debe existir, pertenecer al `shipping_method_id` del
   *   DTO y a una zona de la tienda (o del sistema). Si no ⇒ 400
   *   `ORD_SHIP_RATE_MISMATCH_001` (validación de entrada, no del impuesto).
   * - Validada ⇒ `ShippingTaxService.snapshotForRate` (nunca lanza: tarifa
   *   sin categoría, costo 0, emisor sin O-48 con IVA… ⇒ copia vacía).
   */
  private async resolvePosShippingTax(
    tx: any,
    dto: CreatePosPaymentDto,
    store_id: number,
    shipping_cost: number,
    order_items: ReadonlyArray<any> = [],
    price_guard: PosShippingPriceGuard = DENY_SHIPPING_PRICE_OVERRIDE,
  ): Promise<{
    snapshot: ShippingTaxSnapshot;
    rate_id: number | null;
    is_inclusive: boolean | null;
    gross_cost: number;
    /** pos-envio-flujo — solo con `manual_shipping_price`: costo que el
     * servidor calculó para la misma tarifa/dirección (`null` si no hay tarifa
     * o no recotiza). Alimenta el evento `shipping_price_overridden`. */
    manual_audit: PosManualShippingAudit | null;
  }> {
    const rate_id = dto.shipping_rate_id ?? null;
    if (!rate_id) {
      if (dto.manual_shipping_price != null) {
        const methodId = dto.shipping_method_id;
        const manualPrice = dto.manual_shipping_price;
        if (
          typeof methodId !== 'number' ||
          !Number.isInteger(methodId) ||
          methodId <= 0
        ) {
          throw new VendixHttpException(
            ErrorCodes.ORD_SHIP_INVALID_METHOD_001,
            'Selecciona un método de envío activo para la tarifa personalizada.',
          );
        }
        if (
          typeof manualPrice !== 'number' ||
          !Number.isFinite(manualPrice) ||
          manualPrice < 0 ||
          manualPrice !== this.roundMoney(manualPrice)
        ) {
          throw new VendixHttpException(
            ErrorCodes.PAY_VALIDATE_001,
            'La tarifa personalizada debe ser un monto válido de hasta dos decimales.',
          );
        }

        const method = await tx.shipping_methods.findFirst({
          where: { id: methodId, store_id, is_active: true },
          select: { id: true },
        });
        if (!method) {
          throw new VendixHttpException(
            ErrorCodes.ORD_SHIP_INVALID_METHOD_001,
            'El método de envío debe estar activo y pertenecer a esta tienda.',
          );
        }

        return {
          snapshot: { ...EMPTY_SHIPPING_TAX },
          rate_id: null,
          is_inclusive: null,
          // No cotización implica que el cajero fija explícitamente el monto
          // final. No se deriva impuesto ni se confía en shipping_cost del DTO.
          gross_cost: this.roundMoney(manualPrice),
          manual_audit: { calculated_cost: null, manual_input: manualPrice },
        };
      }
      // P2-1 — un costo de envío sin tarifa que lo respalde lo fijó quien
      // llama (cliente de API sin `manual_shipping_price`): se audita igual,
      // así el registro no depende de que el cliente mande el campo.
      // r2 — sin tarifa el servidor calcula $0: sin el permiso, más del
      // margen se rechaza y dentro del margen se cobra $0.
      const charged_cost =
        shipping_cost > 0
          ? this.resolveUnauthorizedShippingCost(shipping_cost, 0, price_guard)
          : shipping_cost;
      return {
        snapshot: { ...EMPTY_SHIPPING_TAX },
        rate_id: null,
        is_inclusive: null,
        gross_cost: charged_cost,
        manual_audit:
          charged_cost > 0
            ? { calculated_cost: null, manual_input: charged_cost }
            : null,
      };
    }

    const rate = await tx.shipping_rates.findFirst({
      where: {
        id: rate_id,
        is_active: true,
        ...(dto.shipping_method_id
          ? { shipping_method_id: dto.shipping_method_id }
          : {}),
        shipping_method: { store_id, is_active: true },
        shipping_zone: {
          is_active: true,
          OR: [{ store_id }, { is_system: true, store_id: null }],
        },
      },
      select: {
        id: true,
        shipping_method_id: true,
        type: true,
        base_cost: true,
        shipping_method: { select: { type: true, distance_pricing_enabled: true } },
      },
    });
    if (!rate || !dto.shipping_method_id) {
      throw new VendixHttpException(
        ErrorCodes.ORD_SHIP_RATE_MISMATCH_001,
        'La tarifa de envío no pertenece al método de envío o a la tienda',
        {
          shipping_rate_id: rate_id,
          shipping_method_id: dto.shipping_method_id ?? null,
        },
      );
    }

    // Pickup is selected from the merchant's configured pickup rates and does
    // not require a buyer address. Trust the persisted method type—not the
    // client delivery_type—then validate the selected rate against the same
    // server quote used to display pickup prices.
    if (rate.shipping_method?.type === 'pickup') {
      if (dto.manual_shipping_price != null) {
        throw new VendixHttpException(
          ErrorCodes.PAY_VALIDATE_001,
          'El retiro en tienda debe usar el costo de una tarifa configurada',
        );
      }

      if (
        !this.shippingCalculatorService ||
        typeof this.shippingCalculatorService.quotePickupRates !== 'function'
      ) {
        throw new VendixHttpException(
          ErrorCodes.PAY_VALIDATE_001,
          'No se pudo validar la tarifa de retiro en tienda',
        );
      }
      const pickupOptions = await this.shippingCalculatorService.quotePickupRates(
        store_id,
        rate.shipping_method_id,
      );
      const pickupQuote = pickupOptions.find((option) => option.id === rate.id);
      if (
        !pickupQuote ||
        !Number.isFinite(pickupQuote.cost) ||
        pickupQuote.cost < 0
      ) {
        throw new VendixHttpException(
          ErrorCodes.ORD_SHIP_RATE_MISMATCH_001,
          'La tarifa de retiro en tienda no está activa o ya no está disponible',
          { shipping_rate_id: rate.id, shipping_method_id: rate.shipping_method_id },
        );
      }
      if (differsByAtLeastCents(shipping_cost, pickupQuote.cost, 1)) {
        throw new VendixHttpException(
          ErrorCodes.PAY_VALIDATE_001,
          'El total del retiro en tienda cambió. Revisa el costo antes de cobrar.',
          { expected_shipping_cost: pickupQuote.cost, client_shipping_cost: shipping_cost },
        );
      }
      if (
        !this.shippingTaxService ||
        typeof this.shippingTaxService.snapshotForRate !== 'function'
      ) {
        throw new VendixHttpException(
          ErrorCodes.PAY_VALIDATE_001,
          'No se pudo copiar el impuesto de la tarifa de retiro en tienda',
        );
      }
      const snapshot = await this.shippingTaxService.snapshotForRate(
        tx,
        rate.id,
        pickupQuote.cost,
        { store_id },
      );
      return {
        snapshot,
        rate_id: rate.id,
        is_inclusive:
          snapshot.shipping_tax_amount > 0
            ? pickupQuote.tax_is_inclusive ?? null
            : null,
        gross_cost: pickupQuote.cost,
        manual_audit: null,
      };
    }

    if (dto.manual_shipping_price != null) {
      const applicableCost = await this.recalculatePosRateCost(
        tx, dto, store_id, rate.id, order_items,
      );
      if (typeof applicableCost !== 'number') {
        // La tarifa ya no recotiza esta dirección (sin `country_code`,
        // dirección no resoluble, o fuera de cobertura). Regresión H5:
        // esto rechazaba con ORD_SHIP_RATE_MISMATCH_001 y bloqueaba una
        // venta que en el comportamiento previo a PR #860 sí pasaba.
        // Decisión del dueño: no rechazar — cae al mismo contrato de
        // "costo manual" que el bloque general de abajo (sin tarifa que lo
        // respalde ⇒ sin impuesto), conservando el `rate_id` para no perder
        // la referencia de la tarifa elegida en el ticket. El chequeo de
        // "shipping_cost del cliente cuadra al centavo con charge.gross"
        // solo aplica cuando la tarifa SÍ recotiza (rama de abajo).
        return {
          snapshot: { ...EMPTY_SHIPPING_TAX },
          rate_id: rate.id,
          is_inclusive: null,
          gross_cost: shipping_cost,
          manual_audit: {
            calculated_cost: null,
            manual_input: dto.manual_shipping_price,
          },
        };
      }
      if (!this.shippingTaxService || typeof this.shippingTaxService.chargeForRate !== 'function') {
        throw new VendixHttpException(
          ErrorCodes.PAY_VALIDATE_001,
          'No se pudo calcular el impuesto del costo manual de envío',
        );
      }
      const charge = await this.shippingTaxService.chargeForRate(
        tx, rate.id, dto.manual_shipping_price, { store_id },
      );
      if (differsByAtLeastCents(shipping_cost, charge.gross, 1)) {
        throw new VendixHttpException(
          ErrorCodes.PAY_VALIDATE_001,
          'El total del envío cambió. Revisa el costo antes de cobrar.',
          { expected_shipping_cost: charge.gross, client_shipping_cost: shipping_cost },
        );
      }
      const snapshot = await this.shippingTaxService.snapshotForRate(
        tx, rate.id, charge.gross, { store_id },
      );
      return {
        snapshot,
        rate_id: rate.id,
        is_inclusive: snapshot.shipping_tax_amount > 0 && charge.applies
          ? charge.reason === 'inclusive'
          : null,
        gross_cost: charge.gross,
        manual_audit: {
          calculated_cost: applicableCost,
          manual_input: dto.manual_shipping_price,
        },
      };
    }

    // Costo manual: si el costo cobrado no es el de la tarifa, el envío NO
    // sale de ella ⇒ copia vacía (contrato: un costo manual no lleva
    // impuesto). Misma regla que `costComesFromRate` de
    // `OrdersService.assignShipping`. Unificado (ver
    // `vendix-shipping-distance-pricing`): TODOS los tipos (`flat`,
    // `weight_based`, `price_based`, `free`) intentan primero el mismo
    // cálculo único —`ShippingCalculatorService.quoteRateGross()` vía
    // `recalculatePosRateCost` (umbral de envío gratis, costo por
    // unidad/peso y precio por distancia)— sobre la dirección y las líneas
    // de esta venta. Ya no hay atajo `flat = base_cost` que ignorara todo
    // eso.
    //  - Sin calculador, sin dirección resoluble, o la tarifa fuera de las
    //    opciones (incluye `carrier_calculated`, que el calculador no
    //    cotiza) ⇒ `quoteRateGross` devuelve `null`.
    //  - Solo entonces `flat` cae al viejo atajo (paso 14 histórico):
    //    `chargeForRate(base_cost).gross`, o `base_cost` sin
    //    `chargeForRate` (dobles viejos de specs). Las calculadas quedan
    //    sin costo esperado (`null` ⇒ manual), igual que antes del paso.
    //  - Una `flat` que SÍ se cotizó con la dirección y ya no se ofrece
    //    (cambió de zona o de tramos mientras se cobraba) no cae al atajo:
    //    se pide volver a calcular. Se respeta el envío que la orden ya tenía.
    const requoted = await this.recalculatePosRateCost(
      tx,
      dto,
      store_id,
      rate.id,
      order_items,
      rate.shipping_method?.distance_pricing_enabled === true,
    );
    if (
      requoted === 'not_offered' &&
      rate.type === 'flat' &&
      (price_guard.agreed_cost == null ||
        differsByAtLeastCents(shipping_cost, price_guard.agreed_cost, 1))
    ) {
      throw new VendixHttpException(
        ErrorCodes.PAY_VALIDATE_001,
        'La tarifa de envío ya no cubre la dirección de entrega. Vuelve a calcular el envío antes de cobrar.',
        { shipping_rate_id: rate.id, client_shipping_cost: shipping_cost },
      );
    }
    const quoted = requoted === 'not_offered' ? null : requoted;
    const flat_charge =
      quoted == null &&
      rate.type === 'flat' &&
      this.shippingTaxService &&
      typeof this.shippingTaxService.chargeForRate === 'function'
        ? await this.shippingTaxService.chargeForRate(
            tx,
            rate.id,
            Number(rate.base_cost ?? 0),
            { store_id },
          )
        : null;
    const expected_cost =
      quoted != null
        ? quoted
        : rate.type === 'flat'
          ? flat_charge
            ? flat_charge.gross
            : Number(rate.base_cost ?? 0)
          : null;
    // r2 — costo distinto del recalculado sin `manual_shipping_price`: sin
    // el permiso, más del margen rechaza y dentro del margen cobra el
    // calculado (deja de ser costo manual).
    // r3 — sin costo esperado (tarifa calculada que no recotiza) cualquier
    // costo > 0 es un precio puesto a mano: misma regla, con $0 calculado.
    const charged_cost =
      expected_cost == null
        ? shipping_cost > 0
          ? this.resolveUnauthorizedShippingCost(
              shipping_cost,
              null,
              price_guard,
            )
          : shipping_cost
        : differsByAtLeastCents(shipping_cost, expected_cost, 1)
          ? this.resolveUnauthorizedShippingCost(
              shipping_cost,
              expected_cost,
              price_guard,
            )
          : shipping_cost;
    const isManualCost =
      expected_cost == null ||
      differsByAtLeastCents(charged_cost, expected_cost, 1);
    // r4 (MINOR 4) — se vuelve a cobrar el envío ya guardado en la orden
    // adoptada (misma tarifa, dirección y cliente, mismo costo): conserva el
    // impuesto que llevaba la orden aunque el recálculo de hoy ya no cuadre.
    const keepsPersistedTax =
      isManualCost &&
      price_guard.persisted_tax != null &&
      price_guard.persisted_cost != null &&
      !differsByAtLeastCents(charged_cost, price_guard.persisted_cost, 1);

    const snapshot = keepsPersistedTax
      ? { ...price_guard.persisted_tax!.snapshot }
      : this.shippingTaxService && !isManualCost
        ? await this.shippingTaxService.snapshotForRate(tx, rate.id, charged_cost, {
            store_id,
          })
        : { ...EMPTY_SHIPPING_TAX };
    // Paso 14 — el modo viaja con la copia (modo de la tarifa cuando hay
    // impuesto, null si no). `flat` sin `quoteRateGross` reutiliza el cobro
    // del atajo; el resto (incluida una `flat` resuelta por
    // `quoteRateGross`) lo evalúa sobre el costo cobrado (el modo vive en
    // la fila de la tarifa, así que el precio de entrada no lo mueve).
    let is_inclusive: boolean | null = keepsPersistedTax
      ? price_guard.persisted_tax!.is_inclusive
      : null;
    if (!keepsPersistedTax && snapshot.shipping_tax_amount > 0) {
      const mode_charge =
        flat_charge ??
        (this.shippingTaxService &&
        typeof this.shippingTaxService.chargeForRate === 'function'
          ? await this.shippingTaxService.chargeForRate(tx, rate.id, charged_cost, {
              store_id,
            })
          : null);
      is_inclusive =
        mode_charge && mode_charge.applies
          ? mode_charge.reason === 'inclusive'
          : null;
    }
    return {
      snapshot,
      rate_id: rate.id,
      is_inclusive,
      gross_cost: charged_cost,
      // P2-1 — costo distinto del que el servidor calcula para la tarifa,
      // sin `manual_shipping_price` (cliente de API): también es un precio
      // puesto a mano y queda auditado con ambos valores.
      // P2-2 r2 — sin `manual_shipping_price` no lo escribió el cajero: se
      // audita como diferencia con el recálculo (`cost_mismatch`).
      manual_audit:
        isManualCost && expected_cost != null
          ? {
              calculated_cost: expected_cost,
              manual_input: charged_cost,
              source: 'cost_mismatch',
            }
          : null,
    };
  }

  /**
   * Costo de la tarifa `rate_id` recalculado en el servidor para esta venta
   * POS (dirección + líneas), vía el mismo cálculo único que orders/checkout
   * (`ShippingCalculatorService.quoteRateGross`). `null` si no hay dirección
   * resoluble, no hay calculador o la tarifa no es una opción aplicable
   * (incluye `carrier_calculated`, que el calculador no cotiza). Aplica a
   * CUALQUIER tipo de tarifa, incluida `flat` (el llamador cae al atajo
   * histórico solo si esto devuelve `null`).
   *
   * `'not_offered'`: la dirección se pudo comparar con las zonas y la tarifa ya
   * no es una opción para ella. Con una dirección incomparable (ciudad vacía o
   * guardada con el número del catálogo) o, si cobra por distancia, sin punto en
   * el mapa, no se puede afirmar: `null`.
   */
  private async recalculatePosRateCost(
    tx: any,
    dto: CreatePosPaymentDto,
    store_id: number,
    rate_id: number,
    order_items: ReadonlyArray<any>,
    by_distance = false,
  ): Promise<number | 'not_offered' | null> {
    if (!this.shippingCalculatorService) return null;

    let address: {
      country_code?: string | null;
      address_line1?: string | null;
      state_province?: string | null;
      city?: string | null;
      postal_code?: string | null;
      latitude?: number | null;
      longitude?: number | null;
    } | null = null;
    if (dto.shipping_address_id) {
      address = await tx.addresses.findFirst({
        where: { id: dto.shipping_address_id },
        select: {
          country_code: true,
          address_line1: true,
          state_province: true,
          city: true,
          postal_code: true,
          latitude: true,
          longitude: true,
        },
      });
    } else if (dto.shipping_address_snapshot) {
      address = dto.shipping_address_snapshot as any;
    }
    if (!address?.country_code) return null;

    const product_ids = [
      ...new Set(
        order_items
          .map((it) => it?.product_id)
          .filter((id): id is number => typeof id === 'number'),
      ),
    ];
    const products = product_ids.length
      ? await tx.products.findMany({
          where: { id: { in: product_ids } },
          select: { id: true, weight: true, product_type: true },
        })
      : [];
    const productById = new Map<number, any>(products.map((p: any) => [p.id, p]));

    const items = order_items
      .filter((it) => typeof it?.product_id === 'number')
      .map((it) => {
        const product = productById.get(it.product_id);
        const line_tax = (it.order_item_taxes?.create ?? []).reduce(
          (sum: number, t: any) => sum + Number(t.tax_amount || 0),
          0,
        );
        const quantity = Number(it.quantity || 0);
        return {
          product_id: it.product_id,
          quantity,
          // Bruto de la línea (base + impuesto), como el checkout.
          price: Number(it.total_price || 0) + line_tax,
          weight: it.weight
            ? Number(it.weight)
            : product?.weight
              ? Number(product.weight) * quantity
              : undefined,
          product_type: product?.product_type || undefined,
        };
      });

    const comparable =
      isUsableGeoName(address.city) &&
      (!address.state_province || isUsableGeoName(address.state_province)) &&
      (!by_distance || (address.latitude != null && address.longitude != null));

    try {
      const cost = await this.shippingCalculatorService.quoteRateGross(
        store_id,
        rate_id,
        items,
        {
          country_code: address.country_code,
          address_line1: address.address_line1 || undefined,
          state_province: address.state_province || undefined,
          city: address.city || undefined,
          postal_code: address.postal_code || undefined,
          latitude:
            address.latitude != null ? Number(address.latitude) : undefined,
          longitude:
            address.longitude != null ? Number(address.longitude) : undefined,
        },
      );
      return cost ?? (comparable ? 'not_offered' : null);
    } catch (error) {
      this.logger.warn(
        `POS: no se pudo recalcular la tarifa de envío #${rate_id}: ${(error as Error)?.message}`,
      );
      return null;
    }
  }

  /** ADR-05/F.2: persist an alias delivery address with its POS order, never
   * as an earlier standalone POST that could leave an unreferenced orphan. */
  private aliasShippingAddressData(
    snapshot: Record<string, unknown> | undefined,
    storeId: number,
  ): Prisma.addressesUncheckedCreateInput {
    const required = (key: string, max: number): string => {
      const value = snapshot?.[key];
      if (typeof value !== 'string' || !value.trim() || value.trim().length > max) {
        throw new VendixHttpException(
          ErrorCodes.PAY_VALIDATE_001,
          `Completa una dirección de envío válida: ${key}.`,
          { reason: 'alias_shipping_address_invalid', field: key },
        );
      }
      return value.trim();
    };
    const optional = (key: string, max: number): string | null => {
      const value = snapshot?.[key];
      if (value == null || value === '') return null;
      if (typeof value !== 'string' || value.trim().length > max) {
        throw new VendixHttpException(
          ErrorCodes.PAY_VALIDATE_001,
          `Corrige el campo ${key} de la dirección de envío.`,
          { reason: 'alias_shipping_address_invalid', field: key },
        );
      }
      return value.trim() || null;
    };
    const coordinate = (key: 'latitude' | 'longitude', max: number): number | null => {
      const value = snapshot?.[key];
      if (value == null || value === '') return null;
      const numeric = Number(value);
      if (!Number.isFinite(numeric) || Math.abs(numeric) > max) {
        throw new VendixHttpException(
          ErrorCodes.PAY_VALIDATE_001,
          `Corrige la coordenada ${key} de la dirección de envío.`,
          { reason: 'alias_shipping_address_invalid', field: key },
        );
      }
      // Columns are Decimal(10,8)/Decimal(11,8): store and compare the value
      // Postgres keeps (8 decimals, half away from zero). MapLibre/Google send
      // more decimals, which never matched the saved row and duplicated it.
      return new Prisma.Decimal(numeric)
        .toDecimalPlaces(8, Prisma.Decimal.ROUND_HALF_UP)
        .toNumber();
    };
    const country = required('country_code', 3).toUpperCase();
    if (!/^[A-Z]{2,3}$/.test(country)) {
      throw new VendixHttpException(
        ErrorCodes.PAY_VALIDATE_001,
        'El país de la dirección debe ser un código de dos o tres letras.',
        { reason: 'alias_shipping_address_invalid', field: 'country_code' },
      );
    }
    const municipalityCode = optional('municipality_code', 10);
    if (municipalityCode && !findDianMunicipality(municipalityCode)) {
      throw new VendixHttpException(
        ErrorCodes.PAY_VALIDATE_001,
        'El municipio DANE de la dirección no es válido.',
        { reason: 'alias_shipping_address_invalid', field: 'municipality_code' },
      );
    }
    return {
      store_id: storeId,
      organization_id: null,
      user_id: null,
      is_primary: false,
      type: 'shipping',
      address_line1: required('address_line1', 255),
      address_line2: optional('address_line2', 255),
      city: required('city', 100),
      state_province: optional('state_province', 100),
      postal_code: optional('postal_code', 20),
      country_code: country,
      municipality_code: municipalityCode,
      phone_number: optional('recipient_phone', 50),
      latitude: coordinate('latitude', 90),
      longitude: coordinate('longitude', 180),
    };
  }

  /**
   * QUI-1089 (P2-1) — `settings.reservations.allow_bookings_without_payment`
   * (Ajustes → Reservas). Missing or malformed value = `true`, the default
   * the POS used in develop.
   */
  private async allowsBookingsWithoutPayment(tx: any, storeId: number): Promise<boolean> {
    const row = await tx.store_settings.findUnique({
      where: { store_id: storeId },
      select: { settings: true },
    });
    const raw = (row?.settings as { reservations?: { allow_bookings_without_payment?: unknown } } | null)
      ?.reservations?.allow_bookings_without_payment;
    return typeof raw === 'boolean' ? raw : true;
  }

  /**
   * Valida la propina entrante contra `settings.pos.tips` ANTES de cualquier
   * escritura. Sin propina en el DTO no lee settings ni industria.
   */
  private async assertPosTipPolicy(
    tx: any,
    dto: CreatePosPaymentDto,
    storeId: number,
    grossProductsBase: number,
  ): Promise<void> {
    if (!(dto.tip_amount || dto.tip_value)) return;
    // Lectura liviana dentro de la tx: `getSettings()` firma URLs de S3 y
    // alarga la transacción del cobro (riesgo P2028).
    // Secuencial: una tx interactiva usa una sola conexión.
    const isRestaurant = await this.isRestaurantStore(tx, storeId);
    const settingsRow = await tx.stores.findUnique({
      where: { id: storeId },
      select: { store_settings: { select: { settings: true } } },
    });
    const policy = resolveTipPolicy(
      (settingsRow?.store_settings?.settings as any)?.pos?.tips,
      isRestaurant,
    );
    assertTipAllowed(dto, policy, grossProductsBase, (v) =>
      this.roundMoney(v),
    );
  }

  /** QUI-1519 — cierra los avisos que este cobro registra o reemplaza y lo deja en el historial. */
  private async closeReportedPayments(
    tx: any,
    order: { id: number; store_id: number; stores?: { organization_id?: number | null } | null },
    reports: OpenReport[] | undefined,
    payments: Parameters<typeof settleReportsWithPayments>[2],
    closeRest: boolean,
  ): Promise<void> {
    if (!reports?.length) return;
    for (const { report, registeredAs } of await settleReportsWithPayments(tx, reports, payments, closeRest)) {
      await this.orderHistory?.record(tx, {
        orderId: order.id,
        storeId: order.store_id,
        organizationId: order.stores?.organization_id ?? undefined,
        type: 'payment_cancelled',
        paymentId: report.id,
        amount: Number(report.amount),
        payload: closedReportPayload(registeredAs),
      });
    }
  }

  private async createOrUpdateOrderFromPos(
    tx: any,
    dto: CreatePosPaymentDto,
    user: any,
    lineDepositEvents?: ServiceDepositReceivedEvent[],
  ) {
    // store_id is guaranteed by processPosPayment (line ~612) which copies it
    // from RequestContext. Re-assert here so downstream typing is non-null and
    // we fail fast with a domain error if the invariant ever breaks.
    if (dto.store_id == null) {
      throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    }
    const dtoStoreId: number = dto.store_id;

    // Bug 1 / Obj 4 (Fase K): when the cashier opened/selected a table
    // from the inline picker in `pos-payment-interface`, the payment must
    // be applied to the existing draft order bound to that table session
    // instead of creating a brand-new order. Otherwise the table would
    // end up with two orders (the session's draft + the POS payment
    // order) and the cashier would have to reconcile them by hand.
    if (dto.table_session_id != null) {
      const tableResult = await this.applyPosPaymentToTableSession(
        tx,
        dto,
        user,
        dtoStoreId,
      );
      return { ...tableResult, created: false };
    }

    // QUI-535: the restaurant POS now sends `table_id` instead of a
    // session id — picking a mesa in the checkout wizard is a pure
    // selection that writes nothing. The mesa is materialized HERE, in
    // the payment transaction: an existing open check is reused, a new
    // one is opened atomically, and either way we fall through to the
    // SAME close-out path the tables module and the QR flow already use
    // (totals, KDS fire, session close, `tables.status='cleaning'`,
    // journal entries). A mesa therefore can never be `occupied` without
    // a charged sale behind it.
    //
    // `table_session_id` takes precedence when both arrive (it is the
    // more specific reference), which is why this branch is guarded on
    // its absence and sits after it.
    if (dto.table_id != null) {
      const resolvedSession = await this.resolvePosTableSessionId(
        tx,
        dto.table_id,
        dtoStoreId,
        dto,
        user,
      );
      // Shallow clone instead of mutating the caller's DTO: the rest of
      // `processPosPayment` must keep seeing the request exactly as it
      // arrived, while the close-out helper reads a resolved session id.
      const paid = await this.applyPosPaymentToTableSession(
        tx,
        { ...dto, table_session_id: resolvedSession.id },
        user,
        dtoStoreId,
      );
      return {
        ...paid,
        previousTableStatus: resolvedSession.previousTableStatus,
        created: false,
      };
    }

    // An adopted POS cart already has an order. Claim that row inside the
    // payment transaction before checking payments, so concurrent POS retries
    // cannot both pass the state gate and create a second charge/order.
    // Hotfix asignar mesa: el lock del ciclo de vida va ANTES de leer la
    // orden, igual que `assignOrderToTable`, para que el cobro vea el envío
    // ya quitado si la orden pasó a mesa mientras el carrito estaba abierto.
    // `dtoStoreId` sale del contexto de la petición (no del cuerpo), así que
    // el raw queda acotado a la tienda; una orden ajena o inexistente no
    // bloquea nada y cae en el ORD_FIND_001 de abajo.
    if (dto.order_id != null) {
      await lockOrderLifecycle(tx, dto.order_id, dtoStoreId).catch(
        (error: unknown) => {
          if (error instanceof NotFoundException) return null;
          throw error;
        },
      );
    }
    const existingOrder = dto.order_id != null
      ? await tx.orders.findFirst({
          where: { id: dto.order_id, store_id: dtoStoreId },
          select: {
            id: true, order_number: true, state: true,
            subtotal_amount: true, tax_amount: true,
            service_session_id: true, currency: true,
            shipping_address_id: true,
            shipping_cost: true,
            shipping_rate_id: true,
            customer_id: true,
            coupon_id: true,
            shipping_tax_rate_id: true,
            shipping_tax_name: true,
            shipping_tax_type: true,
            shipping_tax_rate: true,
            shipping_tax_amount: true,
            shipping_tax_is_inclusive: true,
            active_financial_split_id: true,
            stores: { select: { organization_id: true } },
            payments: {
              where: { state: 'pending' },
              select: {
                id: true,
                state: true,
                amount: true,
                store_payment_method_id: true,
                gateway_response: true,
                gateway_reference: true,
                receipt_s3_key: true,
                receipt_uploaded_at: true,
              },
            },
          },
        })
      : null;
    // QUI-1519: los avisos de la orden guardada los cierra este cobro.
    const savedOrderReports: OpenReport[] = (existingOrder?.payments ?? []).filter(isReportedPayment);
    if (dto.order_id != null && !existingOrder) {
      // Identical response for missing and cross-store ids: no tenant leak.
      throw new VendixHttpException(ErrorCodes.ORD_FIND_001);
    }
    if (existingOrder) {
      assertNoActiveFinancialSplit(existingOrder);
      const orderLabel = existingOrder.order_number || `#${existingOrder.id}`;
      if (dto.is_draft || !['draft', 'created'].includes(existingOrder.state)) {
        throw new VendixHttpException(
          ErrorCodes.POS_DRAFT_DUPLICATE_ORDER_001,
          `La orden ${orderLabel} no está pendiente de cobro. Actualiza la lista de órdenes antes de intentarlo de nuevo.`,
        );
      }
      // Igual que «Registrar pago»: avisar no da permiso de cobro.
      if (savedOrderReports.length) assertCanConfirmTablePayments();
      const claimed = await tx.orders.updateMany({
        where: {
          id: existingOrder.id,
          store_id: dtoStoreId,
          state: existingOrder.state,
        },
        data: { state: 'created', updated_at: new Date() },
      });
      if (claimed.count !== 1) {
        throw new VendixHttpException(
          ErrorCodes.POS_DRAFT_DUPLICATE_ORDER_001,
          `La orden ${orderLabel} cambió mientras se cobraba. Actualiza la lista de órdenes antes de intentarlo de nuevo.`,
        );
      }
      await this.orderHistory?.record(tx, {
        orderId: existingOrder.id,
        storeId: dtoStoreId,
        organizationId: existingOrder.stores?.organization_id ?? undefined,
        type: 'state_changed',
        fromState: existingOrder.state as order_state_enum,
        toState: 'created' as order_state_enum,
      });
      const paid = await tx.payments.findFirst({
        where: {
          order_id: existingOrder.id,
          // Un abono devuelto en parte todavía tiene dinero en la tienda.
          state: { in: ['succeeded', 'captured', 'partially_refunded'] },
        },
        select: { id: true },
      });
      if (paid) {
        throw new VendixHttpException(
          ErrorCodes.POS_DRAFT_DUPLICATE_ORDER_001,
          `La orden ${orderLabel} ya tiene un pago registrado. Actualiza la lista de órdenes antes de intentarlo de nuevo.`,
        );
      }
      // Este cobro recalcula el total desde las líneas y perdería ese descuento.
      const discounted = await tx.refunds.findFirst({
        where: { order_id: existingOrder.id, state: 'completed', order_effect: 'discount' },
        select: { id: true },
      });
      if (discounted) {
        throw new VendixHttpException(
          ErrorCodes.POS_DRAFT_DUPLICATE_ORDER_001,
          `La orden ${orderLabel} tiene un descuento por una devolución. Cobra lo que falta desde el detalle de la orden.`,
        );
      }
      if (!dto.schedule) {
        await this.assertAdoptedOptionsScheduled(tx, existingOrder.id, dtoStoreId);
      }
      // Hotfix asignar mesa: una orden con cuenta de mesa abierta no lleva
      // domicilio. Un carrito cargado antes de pasarla a mesa todavía trae el
      // envío: cobrarlo volvería a sumar lo que se quitó.
      if (this.roundMoney(Number(dto.shipping_cost || 0)) > 0) {
        const openTable = await tx.table_sessions.findFirst({
          where: { order_id: existingOrder.id, store_id: dtoStoreId, closed_at: null },
          select: { id: true },
        });
        if (openTable) {
          throw new VendixHttpException(
            ErrorCodes.POS_DRAFT_DUPLICATE_ORDER_001,
            `La orden ${orderLabel} pasó a una mesa y ya no tiene envío. Actualiza la lista de órdenes antes de cobrarla.`,
          );
        }
      }
    }

    // QUI-1089 — servicios agendados en el carrito: la reserva viaja con la
    // línea y nace dentro de esta transacción. Una orden adoptada agenda por
    // `PUT /orders/:id/items`, nunca al cobrar.
    // P2-1 — `reservations.allow_bookings_without_payment` apagada: un
    // borrador (sin pago) no crea las reservas de servicios SIN estación, igual
    // que en develop (`firePendingBookingsAfterDraft` solo las creaba al
    // guardar con la opción encendida, o al cobrar). Las de estación nacían al
    // agendar sin mirar la opción (QUI-649) y siguen naciendo con la orden.
    const skipBookingsWithoutStation =
      dto.is_draft === true &&
      (dto.items ?? []).some((item) => item.booking && !item.booking.station_id) &&
      !(await this.allowsBookingsWithoutPayment(tx, dtoStoreId));
    const lineBookingItems = (dto.items ?? []).filter(
      (item) => item.booking && !(skipBookingsWithoutStation && !item.booking.station_id),
    );
    if (lineBookingItems.length > 0) {
      if (existingOrder) {
        throw new VendixHttpException(ErrorCodes.POS_BOOKING_ADOPTED_ORDER);
      }
      if (!this.orderLineBookings) {
        throw new VendixHttpException(ErrorCodes.POS_BOOKING_UNAVAILABLE);
      }
      for (const item of lineBookingItems) {
        if (item.quantity !== 1 || !item.product_id) {
          throw new VendixHttpException(
            ErrorCodes.POS_BOOKING_INVALID,
            'Cada servicio agendado va en su propia línea, una unidad por reserva.',
            { stage: 'booking_validation', product_id: item.product_id ?? null },
          );
        }
        this.orderLineBookings.assertBlock(item.booking!, item.product_id);
      }
      this.orderLineBookings.assertCustomer(
        dto.customer_alias ? null : dto.customer_id,
        true,
      );
    }

    // Venta normal (sin sesión de mesa): los ítems son obligatorios para
    // construir la orden. `dto.items` es opcional a nivel de DTO solo para
    // soportar el cierre de mesa (manejado arriba), así que lo estrechamos
    // aquí antes de usarlo en `resolveTierSnapshotsForItems` y el map.
    const items = dto.items;
    if (!items || items.length === 0) {
      throw new VendixHttpException(
        ErrorCodes.PAY_VALIDATE_001,
        'Una venta POS requiere al menos un ítem.',
        { reason: 'items_required' },
      );
    }

    // For adopted orders, the persisted lines (not the client DTO) own stock.

    let retries = 3;
    let orderNumber: string;

    // Multi-tarifa (Fase 5.5): si alguna línea trae applied_price_tier_id,
    // validar permiso server-side ANTES de armar items. Patrón espejo de
    // OrdersService.resolveTierSnapshotsForItems.
    const context = RequestContextService.getContext();
    const tierSnapshots = await resolveTierSnapshotsForItems(
      tx,
      items,
      context,
      existingOrder
        ? () =>
            tx.order_items.findMany({
              where: { order_id: existingOrder.id, cancelled_at: null },
              select: {
                product_id: true,
                product_variant_id: true,
                applied_price_tier_id: true,
              },
            })
        : undefined,
    );

    // QUI-999: one batch load for the whole sale, outside the retry loop.
    const saleLineDestinations = await resolveLineDestinations(
      tx,
      dtoStoreId,
      this.toDestinationLines(items),
      {
        isScheduled: !!dto.schedule,
        industries: await this.storeIndustries(tx, dtoStoreId),
      },
    );

    const saleLineCatalog = await loadPosLineCatalog(
      tx,
      this.taxes_service,
      dtoStoreId,
      items,
    );

    while (retries > 0) {
      try {
        // Generate order number for this store
        orderNumber = existingOrder?.order_number ??
          await this.generateOrderNumber(tx, dtoStoreId);

        // Create order items from backend-normalized financial snapshots.
        const orderItems = await Promise.all(
          items.map((item, index) =>
            this.buildPosOrderItem(
              tx,
              item,
              dtoStoreId,
              user,
              tierSnapshots[index],
              orderNumber,
              saleLineDestinations[index] ?? null,
              !!dto.schedule,
              saleLineCatalog,
            ),
          ),
        );

        // The adopted cart has already persisted item edits via the orders
        // endpoint. Its stored item totals, not a potentially stale checkout
        // payload, are authoritative for this existing order's header.
        const calculatedSubtotal = existingOrder
          ? this.roundMoney(Number(existingOrder.subtotal_amount))
          : this.roundMoney(orderItems.reduce(
              (sum, item) => sum + Number(item.total_price || 0), 0,
            ));
        // Orden adoptada: las líneas PERSISTIDAS son la verdad. El impuesto
        // pre-descuento se reconstruye de `tax_rate × total_price` (las filas
        // guardadas pueden venir ya descontadas: `existingOrder.tax_amount`
        // NO es pre-descuento), así el cobro es idempotente. Lo cancelado se
        // conserva en la orden, pero no se cobra (QUI-1501).
        const adoptedItems: any[] = existingOrder
          ? await tx.order_items.findMany({
              where: { order_id: existingOrder.id, cancelled_at: null },
              include: { order_item_taxes: true },
            })
          : [];
        const preDiscountTaxAmount = existingOrder
          ? this.roundMoney(
              adoptedItems.reduce(
                (sum, item) =>
                  sum +
                  this.resolvePreDiscountLineTax(
                    item,
                    item.order_item_taxes ?? [],
                  ),
                0,
              ),
            )
          : this.roundMoney(orderItems.reduce((sum, item) => {
            const nestedTaxes = item.order_item_taxes?.create || [];
            if (nestedTaxes.length > 0) {
              return (
                sum +
                nestedTaxes.reduce(
                  (taxSum: number, tax: any) =>
                    taxSum + Number(tax.tax_amount || 0),
                  0,
                )
              );
            }

            // `tax_amount_item` es el impuesto de UNA unidad de precio, así
            // que el multiplicador tiene que ser el mismo que usó el total de
            // la línea: la cantidad convertida por la escala (QUI-648). Con
            // escala 1 —o `null`— vuelve a ser la cantidad de siempre.
            const multiplier =
              Number(item.weight || 0) > 0
                ? 1
                : resolvePriceUnits(
                    Number(item.quantity || 1),
                    item.price_unit_quantity,
                  );
            return sum + Number(item.tax_amount_item || 0) * multiplier;
          }, 0));

        // Backend is the source of truth for promotion and coupon discounts.
        // Any `dto.discount_amount` sent by the frontend is intentionally
        // ignored for final totals — it is only kept by the frontend as a
        // local estimate and is recalculated here via `quoteDiscounts` +
        // CouponsService.
        // F-017 — subtotal BRUTO (base + impuesto). Es la base comercial:
        // sobre ella se evalúan el umbral y el porcentaje del cupón, y el
        // porcentaje de la propina. Con la base gravable a secas, la línea
        // exclusiva arrastraba los dos 19 % abajo: cupones que dejan de
        // aplicar y propina del mesero recortada. Ver ADR-07 — lo comercial
        // se expresa en bruto.
        const calculatedSubtotalGross = this.roundMoney(
          calculatedSubtotal + preDiscountTaxAmount,
        );

        const adoptedLineOf = existingOrder
          ? this.matchDtoItemsToPersistedLines(items, adoptedItems)
          : null;
        // La línea que se cobra: la guardada en una orden adoptada, o la recién
        // construida en una venta nueva.
        const chargedRows = items.map((_, index) =>
          adoptedLineOf
            ? adoptedItems[adoptedLineOf[index] ?? -1]
            : orderItems[index],
        );
        const promotionQuote = await this.calculatePosPromotionQuote(
          {
            ...dto,
            // El empaque que resolvió el servidor, también para una línea que no
            // se pudo ubicar en la orden guardada.
            items: items.map((item, index) => ({
              ...item,
              stock_units_consumed:
                tierSnapshots[index]?.stock_units_consumed ?? undefined,
            })),
          },
          existingOrder?.id ?? null,
          undefined,
          chargedRows,
        );
        // Venta nueva: `orderItems[i]` es `dto.items[i]`. Orden adoptada: el
        // motor cotizó `dto.items` y el retax corre sobre las persistidas.
        const discountLines = existingOrder ? adoptedItems : orderItems;
        const discountLineOf = (dtoIndex: number) =>
          adoptedLineOf ? (adoptedLineOf[dtoIndex] ?? null) : dtoIndex;
        const linePromotion = resolveGrossPromotionByLine(
          discountLines.map((row) => this.posLineGross(row)),
          this.buildPosDiscountSplit(
            promotionQuote,
            0,
            discountLines.length,
            discountLineOf,
          ),
        );
        const couponInfo = await this.calculatePosCouponDiscount(
          dto,
          calculatedSubtotalGross,
          promotionQuote.total_discount,
          existingOrder?.id ?? null,
          chargedRows.map((row) => (row ? this.posLineGross(row) : null)),
          items.map((_, index) => linePromotion[discountLineOf(index) ?? -1] ?? null),
        );

        const totalGrossDiscount = this.roundMoney(
          promotionQuote.total_discount + couponInfo.discount_amount,
        );

        // Regla de negocio (owner, 2026-09-28): el descuento se aplica sobre
        // la BASE gravable y el impuesto de línea se recalcula sobre esa base
        // descontada — nunca se suma el impuesto pre-descuento (bug POS:
        // cupón 100% dejaba "Impuestos" > 0). Para una orden adoptada
        // (`existingOrder`), los totales ya vienen fijados por el editor de
        // órdenes y no se retocan aquí (mismo criterio que subtotal/tax
        // arriba). `orders.discount_amount` cambia de semántica: antes era
        // el descuento en BRUTO, ahora es SOLO la parte de BASE.
        // F1: la promoción de producto/categoría/escala va sólo a sus líneas.
        const discountSplit = this.buildPosDiscountSplit(
          promotionQuote,
          couponInfo.discount_amount,
          discountLines.length,
          discountLineOf,
          couponDiscountByLine(
            couponInfo.discount_by_item,
            discountLines.length,
            discountLineOf,
          ),
        );
        const retaxResult = existingOrder
          ? await this.retaxMergedPosOrderItemsForTableClose(
              tx,
              adoptedItems,
              [],
              totalGrossDiscount,
              discountSplit,
            )
          : this.retaxPosOrderItemsAfterDiscount(
              orderItems,
              totalGrossDiscount,
              discountSplit,
            );
        const calculatedTaxAmount = retaxResult
          ? retaxResult.tax_amount
          : preDiscountTaxAmount;
        const totalDiscount = retaxResult
          ? retaxResult.discount_amount_base
          : totalGrossDiscount;
        // También una orden guardada: aquí se vuelve a calcular con las
        // promociones de hoy, y eso es lo que se registra.
        assertSaleTotalShown(
          dto,
          existingOrder ? adoptedItems : orderItems,
          {
            subtotal: calculatedSubtotal,
            tax: calculatedTaxAmount,
            discount: totalDiscount,
          },
          promotionQuote,
          existingOrder ? 'saved' : 'new',
        );
        const requestedShippingCost = this.roundMoney(dto.shipping_cost || 0);
        // Impuesto por tarifa de envío: la tarifa validada gobierna también
        // el precio manual explícito (inclusive=bruto, additive=base). El
        // bruto resultante entra una sola vez en grandTotal.
        const shippingTax = await this.resolvePosShippingTax(
          tx,
          dto,
          dtoStoreId,
          requestedShippingCost,
          orderItems,
          {
            // r4 — misma regla de permiso que el editor y la API de órdenes.
            can_override_price: hasShippingPriceOverridePermission(user),
            // r3/r4 — la exención del envío ya guardado solo vale si la
            // tarifa, la dirección y el cliente siguen siendo los de esa
            // orden y consta que ese costo lo fijó alguien con permiso.
            ...(await this.posPersistedShippingGuard(
              tx,
              dto,
              dtoStoreId,
              existingOrder,
            )),
          },
        );
        const shippingCost = shippingTax.gross_cost;

        // E.6 — retail shares the table/flow resolver and its gross product
        // base; the tip remains outside taxable subtotal and product tax.
        await this.assertPosTipPolicy(
          tx,
          dto,
          dtoStoreId,
          calculatedSubtotalGross,
        );
        const resolvedTip = resolveTip(dto, calculatedSubtotalGross, (v) =>
          this.roundMoney(v),
        );
        const tip = resolvedTip.amount;
        const resolvedTipType = resolvedTip.type;
        const resolvedTipValue = resolvedTip.value;

        const grandTotal = this.roundMoney(
          Math.max(
            0,
            calculatedSubtotal +
              calculatedTaxAmount -
              totalDiscount +
              shippingCost +
              tip,
          ),
        );
        if (existingOrder?.service_session_id) {
          const budget = await tx.service_budgets.findFirst({
            where: { store_id: dtoStoreId, session_id: existingOrder.service_session_id },
            orderBy: { version: 'desc' },
            select: { amount: true, currency: true, is_system: true },
          });
          // Budget policy excludes optional tips; the order grand total still
          // includes them for payment and receipt purposes.
          const budgetComparableTotal = this.roundMoney(grandTotal - tip);
          if (serviceBudgetBlocks(budget, existingOrder.currency, budgetComparableTotal)) {
            throw new VendixHttpException(
              ErrorCodes.SERVICE_BUDGET_001,
              'El total supera el límite vigente. Registra una propuesta y espera la autorización del cliente.',
              { order_id: existingOrder.id, service_session_id: existingOrder.service_session_id },
            );
          }
        }

        // Quién la registra en el sistema: siempre el usuario autenticado.
        const registeredByUserId = user?.id ?? context?.user_id ?? null;

        // Build order data - only include customer_id if provided (for anonymous sales)
        // Initial state is 'created' - state transitions handled by OrderFlowService.
        // Drafts use state='draft' and payment_form=null so they don't get classified
        // as credit sales by downstream consumers (e.g., reports, listings).
        const orderData: any = {
          store_id: dto.store_id,
          order_number: orderNumber,
          created_by_user_id: registeredByUserId,
          // QUI-1284 — dueño del código digitado. En una orden adoptada solo
          // llega si aún no tenía vendedor; si ya lo tenía, se conserva.
          ...(dto.resolved_seller_user_id != null
            ? { seller_user_id: dto.resolved_seller_user_id }
            : {}),
          state: dto.is_draft ? 'draft' : 'created',
          // QUI-1533: la que nace de un chat de la Bandeja dice que vino de WhatsApp.
          channel: dto.chat_origin ? 'whatsapp' : 'pos',
          subtotal_amount: calculatedSubtotal,
          tax_amount: calculatedTaxAmount,
          discount_amount: totalDiscount,
          grand_total: grandTotal,
          currency: dto.currency,
          // Solo el id que resolvió el servidor: un código de promoción no tiene
          // cupón y el del cliente (0) rompía la llave foránea.
          coupon_id: couponInfo.coupon_id ?? undefined,
          coupon_code: couponInfo.coupon_code ?? dto.coupon_code ?? undefined,
          billing_address_id: dto.billing_address_id,
          shipping_address_id: dto.shipping_address_id,
          internal_notes: dto.internal_notes,
          // Hotfix G — the kitchen reads `orders.notes`; the POS cart note
          // may only come as `internal_notes` (direct sale, credit).
          notes: resolvePosOrderNote(dto),
          // Shipping fields (for delivery orders)
          // E.1: preserve the operator's delivery intent. Serialized takeaway
          // is direct_delivery only after strict preflight + transactional
          // serial/stock commit; real shipping-method pickup stays pickup.
          // (Merge: el forzado QUI-431 serialized→pickup de la rama queda
          // superado por el preflight E.1 de develop — mantenerlo mataría E.1.)
          // PR #840: la venta atada a mesa es dine_in.
          delivery_type: (dto.table_id != null || dto.table_session_id != null || dto.delivery_type === 'dine_in')
            ? 'dine_in'
            : (dto.delivery_type || 'direct_delivery'),
          payment_form: dto.is_draft
            ? null
            : dto.payment_form || (dto.requires_payment ? '1' : '2'),
          shipping_cost: shippingCost,
          // Copia del impuesto del envío (vacía sin tarifa). Siempre se
          // escribe, así una orden adoptada no conserva una copia rancia.
          ...shippingTax.snapshot,
          // Paso 14 — modo de la tarifa que produjo la copia (null = sin
          // impuesto o histórico).
          shipping_tax_is_inclusive: shippingTax.is_inclusive,
          // La tarifa validada queda ligada a la orden (null sin tarifa).
          shipping_rate_id: shippingTax.rate_id,
          // GAP-6 — propina persistida aparte (no entra a subtotal/tax).
          // carril D / D3: tip_amount + metadatos (tip_type, tip_value,
          // tip_waiter_id). Los metadatos quedan en NULL si no llegaron.
          // En el flujo retail (POS caja) aplica la misma regla que en
          // mesa: el % se resuelve a monto antes de persistir.
          tip_amount: tip,
          tip_type: resolvedTipType,
          tip_value: resolvedTipValue,
          tip_waiter_id: dto.tip_waiter_id ?? null,
          shipping_address_snapshot: dto.shipping_address_snapshot || undefined,
          order_items: {
            create: orderItems,
          },
        };

        // Set shipping method if provided
        if (dto.shipping_method_id) {
          orderData.shipping_method_id = dto.shipping_method_id;
        }

        // Only include customer_id if provided (for anonymous sales, this will be undefined/null)
        if (dto.customer_id !== undefined && dto.customer_id !== null) {
          orderData.customer_id = dto.customer_id;
        }

        // QUI-737 (B.4) — el alias es una tercera identidad ("sin cliente
        // formal"). Mutuamente excluyente con customer_id (CHECK
        // orders_customer_xor_alias): si vino un alias, el cliente formal no
        // aplica y forzamos customer_id null.
        if (dto.customer_alias) {
          orderData.customer_alias = dto.customer_alias;
          orderData.customer_id = null;
        }

        // Fijar el origen sólo para una orden nueva de POS. La fila de sesión
        // queda bloqueada hasta el commit, de modo que el cierre no pueda
        // adelantarse entre la captura del origen y la creación de la orden.
        // Los borradores de mesa retornan arriba; los carritos adoptados no
        // reciben este campo y conservan su origen existente (o null).
        let originCashSessionId: number | null = null;
        if (!existingOrder && Number.isSafeInteger(user?.id)) {
          const lockedSessions = await tx.$queryRaw<Array<{ id: number }>>`
            SELECT id
            FROM cash_register_sessions
            WHERE store_id = ${dtoStoreId}
              AND opened_by = ${user.id}
              AND status = 'open'
            ORDER BY opened_at DESC, id DESC
            LIMIT 1
            FOR UPDATE
          `;
          originCashSessionId = lockedSessions[0]?.id ?? null;
          if (originCashSessionId != null) {
            orderData.origin_cash_session_id = originCashSessionId;
          }
        }

        // Adopted carts persist their item edits through the orders endpoint.
        // Keep those item ids (and their dependent tax/inventory rows); only
        // refresh the header from this checkout and reuse the existing id.
        const adoptedOrderData = { ...orderData };
        delete adoptedOrderData.order_items;
        delete adoptedOrderData.order_number;
        delete adoptedOrderData.created_by_user_id;
        delete adoptedOrderData.store_id;
        delete adoptedOrderData.channel;
        // QUI-1435 — la caja declaró que la orden ya no lleva cupón (sin código,
        // o con uno de promoción): el cupón anterior no se conserva. Sin código
        // tampoco queda escrito uno que no descontó nada.
        if (
          couponInfo.coupon_id == null &&
          (dto.coupon_code === null || dto.coupon_code?.trim())
        ) {
          adoptedOrderData.coupon_id = null;
          if (dto.coupon_code === null) adoptedOrderData.coupon_code = null;
        }
        if (existingOrder?.service_session_id) {
          adoptedOrderData.service_version = { increment: 1 };
        }
        const aliasDeliveryAddress = dto.customer_alias?.trim() &&
          dto.delivery_type === 'home_delivery'
          ? this.aliasShippingAddressData(
              dto.shipping_address_snapshot as Record<string, unknown> | undefined,
              dtoStoreId,
            )
          : null;
        let order = existingOrder
          ? await tx.orders.update({
              where: { id: existingOrder.id, store_id: dtoStoreId },
              data: adoptedOrderData,
              include: { order_items: { where: { cancelled_at: null } }, stores: true },
            })
          : await createPosOrderWithLines(tx, orderData);

        if (aliasDeliveryAddress) {
          if (dto.shipping_address_id != null) {
            // A customer-owned address is never silently converted to an
            // alias address. Nor may a new alias borrow another sale's row.
            if (existingOrder?.shipping_address_id !== dto.shipping_address_id) {
              throw new VendixHttpException(
                ErrorCodes.PAY_VALIDATE_001,
                'La dirección del nombre de referencia debe crearse con esta venta.',
                { reason: 'alias_shipping_address_not_owned' },
              );
            }
            const supplied = await tx.addresses.findFirst({
              where: { id: dto.shipping_address_id, store_id: dtoStoreId, user_id: null },
              select: { id: true },
            });
            if (!supplied) {
              throw new VendixHttpException(
                ErrorCodes.PAY_VALIDATE_001,
                'La dirección del nombre de referencia no pertenece a esta tienda.',
                { reason: 'alias_shipping_address_not_owned' },
              );
            }
          } else {
            let addressId: number | null = null;
            if (existingOrder?.shipping_address_id != null) {
              const oldOrphan = await tx.addresses.findFirst({
                where: {
                  id: existingOrder.shipping_address_id,
                  store_id: dtoStoreId,
                  user_id: null,
                  // Solo una entrega de venta: las direcciones de la propia
                  // tienda tampoco tienen dueño y no se reescriben desde aquí.
                  organization_id: null,
                  type: 'shipping',
                  is_primary: false,
                },
                select: { id: true },
              });
              if (oldOrphan) {
                const referenceCounts = await Promise.all([
                  tx.orders.count({
                    where: {
                      OR: [
                        { shipping_address_id: oldOrphan.id, id: { not: order.id } },
                        { billing_address_id: oldOrphan.id },
                      ],
                    },
                  }),
                  tx.sales_orders.count({ where: { shipping_address_id: oldOrphan.id } }),
                  tx.bookings.count({ where: { service_address_id: oldOrphan.id } }),
                  tx.inventory_locations.count({ where: { address_id: oldOrphan.id } }),
                  tx.suppliers.count({ where: { address_id: oldOrphan.id } }),
                ]);
                if (referenceCounts.every((count) => count === 0)) {
                  await tx.addresses.update({
                    where: { id: oldOrphan.id, store_id: dtoStoreId },
                    data: aliasDeliveryAddress,
                  });
                  addressId = oldOrphan.id;
                }
              }
            }
            if (addressId == null) {
              const created = await tx.addresses.create({
                data: aliasDeliveryAddress,
                select: { id: true },
              });
              addressId = created.id;
            }
            order = await tx.orders.update({
              where: { id: order.id, store_id: dtoStoreId },
              data: { shipping_address_id: addressId },
              include: { order_items: { where: { cancelled_at: null } }, stores: true },
            });
          }
        }

        // Hotfix remision-direccion-pos — venta POS a domicilio con cliente
        // formal cuya dirección llegó solo como snapshot (escrita a mano o
        // editada en el POS, sin `shipping_address_id`). Sin la relación, la
        // orden "no tiene dirección" para la remisión y el editor. La
        // vinculamos a una dirección del cliente (reutiliza una idéntica si
        // ya existe). Nunca bloquea el cobro: snapshot inválida = se omite.
        if (
          !aliasDeliveryAddress &&
          dto.delivery_type === 'home_delivery' &&
          order.shipping_address_id == null &&
          dto.shipping_address_snapshot
        ) {
          let snapshotAddress: Prisma.addressesUncheckedCreateInput | null = null;
          try {
            snapshotAddress = this.aliasShippingAddressData(
              dto.shipping_address_snapshot as Record<string, unknown>,
              dtoStoreId,
            );
          } catch {
            snapshotAddress = null;
          }
          if (snapshotAddress) {
            const ownerUserId = order.customer_id ?? null;
            const existingAddress = ownerUserId != null
              ? await tx.addresses.findFirst({
                  where: {
                    store_id: dtoStoreId,
                    user_id: ownerUserId,
                    // Solo reutiliza una fila idéntica en todo lo que usan la
                    // remisión y el mapa; si algo difiere, crea una nueva.
                    type: 'shipping',
                    address_line1: snapshotAddress.address_line1,
                    address_line2: snapshotAddress.address_line2 ?? null,
                    city: snapshotAddress.city,
                    state_province: snapshotAddress.state_province ?? null,
                    postal_code: snapshotAddress.postal_code ?? null,
                    country_code: snapshotAddress.country_code,
                    municipality_code: snapshotAddress.municipality_code ?? null,
                    phone_number: snapshotAddress.phone_number ?? null,
                    latitude: snapshotAddress.latitude ?? null,
                    longitude: snapshotAddress.longitude ?? null,
                  },
                  select: { id: true },
                })
              : null;
            const linkedAddressId = existingAddress
              ? existingAddress.id
              : (
                  await tx.addresses.create({
                    data: { ...snapshotAddress, user_id: ownerUserId },
                    select: { id: true },
                  })
                ).id;
            order = await tx.orders.update({
              where: { id: order.id, store_id: dtoStoreId },
              data: { shipping_address_id: linkedAddressId },
              include: { order_items: { where: { cancelled_at: null } }, stores: true },
            });
          }
        }

        // pos-envio-flujo — auditoría del precio de envío puesto a mano: quién
        // (actor del contexto), valor calculado por el servidor vs manual y
        // cuándo. Misma transacción que la orden. Cobrar un borrador cuyo
        // envío no cambió no repite el evento.
        if (
          shippingTax.manual_audit &&
          (!existingOrder ||
            differsByAtLeastCents(
              Number(existingOrder.shipping_cost ?? 0),
              shippingCost,
              1,
            ))
        ) {
          await this.orderHistory?.record(tx, {
            orderId: order.id,
            storeId: dtoStoreId,
            organizationId: order.stores?.organization_id ?? undefined,
            type: 'shipping_price_overridden',
            amount: shippingCost,
            payload: buildShippingOverridePayload({
              audit: shippingTax.manual_audit,
              chargedCost: shippingCost,
              shippingMethodId: dto.shipping_method_id ?? null,
              shippingRateId: shippingTax.rate_id,
              origin: 'pos',
              note:
                dto.manual_shipping_price != null
                  ? dto.manual_shipping_reason
                  : null,
            }),
          });
        }

        // QUI-1089 — reservas de las líneas agendadas en el carrito, en esta
        // misma transacción: si una falla (estación u horario tomado), no
        // queda ni la orden ni ninguna reserva.
        const lineBookingIds = lineBookingItems.length > 0
          ? await this.orderLineBookings!.createForOrder(tx, {
              storeId: dtoStoreId,
              orderId: order.id,
              customerId: order.customer_id,
              // QUI-1166: what this sale settles now, against the station deposit rule.
              paidNow: await this.posSalePaidNow(tx, dto),
              depositEvents: lineDepositEvents,
              lines: matchLineBookingsToOrderItems(
                // Lines whose booking is skipped (P2-1) still occupy their row.
                items.map((item) => (lineBookingItems.includes(item) ? item : { ...item, booking: undefined })),
                (order.order_items ?? []) as Array<{ id: number; product_id: number | null; product_variant_id: number | null }>,
              ),
            })
          : [];

        // Link pending bookings to this order
        if (dto.booking_ids?.length || (order.order_items ?? []).length) {
          const suppliedBookingIds = [...(dto.booking_ids ?? []), ...lineBookingIds];
          const orderProductIds = [...new Set((order.order_items ?? []).map((item: any) => item.product_id).filter((id: unknown): id is number => typeof id === 'number'))];
          const stationProducts = await tx.products.findMany({
            where: { store_id: dtoStoreId, id: { in: orderProductIds }, requires_station: true },
            select: { id: true },
          });
          if (stationProducts.length > 0) {
            const requiredIds = new Set(stationProducts.map((product) => product.id));
            const requiredItems = (order.order_items ?? []).filter((item: any) => requiredIds.has(item.product_id));
            const bookings = await tx.bookings.findMany({
              where: { id: { in: suppliedBookingIds }, store_id: dtoStoreId, product_id: { in: [...requiredIds] }, status: { in: ['pending', 'confirmed'] } },
              select: { id: true, product_id: true, product_variant_id: true },
            });
            const requiredUnits = new Map<string, number>();
            for (const item of requiredItems) {
              const key = `${item.product_id}:${item.product_variant_id ?? ''}`;
              requiredUnits.set(key, (requiredUnits.get(key) ?? 0) + Number(item.quantity));
            }
            const bookingUnits = new Map<string, number>();
            for (const booking of bookings) {
              const key = `${booking.product_id}:${booking.product_variant_id ?? ''}`;
              bookingUnits.set(key, (bookingUnits.get(key) ?? 0) + 1);
            }
            const hasUnitCoverage = [...requiredUnits].every(([key, units]) => (bookingUnits.get(key) ?? 0) >= units);
            const allocations = bookings.length ? await tx.service_allocations.findMany({
              where: { store_id: dtoStoreId, booking_id: { in: bookings.map((booking) => booking.id) }, state: { in: ['held', 'payment_pending', 'confirmed'] }, OR: [{ expires_at: null }, { expires_at: { gt: new Date() } }] },
              select: { booking_id: true },
            }) : [];
            if (!hasUnitCoverage || allocations.length !== bookings.length) {
              throw new VendixHttpException(ErrorCodes.SERVICE_BOOKING_001, 'La orden requiere reservas de estación activas antes de registrar el pago.');
            }
          }
          if (dto.booking_ids?.length) await tx.bookings.updateMany({
            where: {
              id: { in: dto.booking_ids },
              store_id: dto.store_id,
              order_id: null,
              status: { in: ['pending', 'confirmed'] },
            },
            data: {
              order_id: order.id,
              updated_at: new Date(),
            },
          });
        }

        return {
          order,
          // Internal discriminator for transaction callers; never part of
          // the public POS response. Table close-outs return false above.
          created: !existingOrder,
          // QUI-1089 — reservas creadas en esta transacción: `booking.created`
          // sale después del commit (ver `processPosPayment`).
          lineBookingIds,
          // QUI-431 — se propaga al caller para reutilizar la detección de
          // serializados en el gate de inventario y la máquina de estados.
          hasSerialized: await this.orderHasSerializedItems(
            tx,
            (order.order_items ?? []).map((item: any) => ({ product_id: item.product_id })),
          ),
          promotionsSnapshot: promotionQuote.order_promotions_snapshot,
          appliedPromotions: promotionQuote.applied_promotions,
          couponInfo,
          previousCouponId: existingOrder?.coupon_id ?? null,
          // Plan KDS fire-flows (B6): the fresh-sale path does NOT fire here;
          // its auto-fire runs later in `processPosPayment` (B5). Keep the
          // shape aligned with the table close-out branch so the caller can
          // read `kitchenFire` uniformly.
          kitchenFire: null as null | {
            ticketId: number;
            firedItemSnapshots: Array<{
              orderItemId: number;
              productId: number;
              productName: string;
              quantity: number;
            }>;
            cogsTotal: number;
            consumedLineCount: number;
          },
          // Fresh sales never close a table session — only the table close-out
          // branch (`applyPosPaymentToTableSession`) can. Keep the shape aligned.
          closedSessionId: null as number | null,
          // La venta retail no tiene orden vinculada a sesión de mesa.
          tableSessionOrderId: null as number | null,
          reportedPayments: savedOrderReports,
          // Regla de negocio (owner, 2026-09-28): sólo la orden fresca pasa
          // por `retaxPosOrderItemsAfterDiscount` (ver `retaxResult` arriba).
          // Una orden ADOPTADA (`existingOrder`, carrito editado desde el
          // editor de órdenes) conserva el contrato LEGADO (impuesto
          // pre-descuento, descuento en bruto) — boundary documentada en el
          // reporte final, no resuelta en este pase.
          discount_already_applied_to_lines: !existingOrder,
        };
      } catch (error) {
        if (
          error instanceof Prisma.PrismaClientKnownRequestError &&
          error.code === 'P2002'
        ) {
          const target = error.meta?.target as string[];
          if (Array.isArray(target) && target.includes('order_number')) {
            retries--;
            if (retries === 0) {
              throw new ConflictException(
                'Failed to generate unique POS order number after multiple attempts',
              );
            }
            // Retry with new order number
            continue;
          }
        }
        throw error;
      }
    }
  }

  /**
   * QUI-576 — Retención sufrida de una venta POS (CASO 2): el cliente agente
   * retenedor nos retiene sobre esta venta y lo retenido es un anticipo de
   * impuesto (activo 1355xx). Se resuelve POR TIPO DE OPERACIÓN (bienes y
   * servicios aparte, decisión del dueño 2026-09-26) desde las líneas
   * persistidas de la orden, dentro de la transacción del cobro.
   *
   * Cero regresión: sin cliente, cliente no retenedor o sin conceptos →
   * `lines: []` (lo decide `resolveSuffered`). Cualquier fallo degrada a "sin retención" (se cobra el total,
   * como antes): la venta nunca se rompe por la retención.
   */
  private async resolvePosSufferedWithholding(
    tx: any,
    order: any,
    dto: CreatePosPaymentDto,
  ): Promise<WithholdingResolution> {
    const empty: WithholdingResolution = {
      lines: [],
      uvt_value_used: 0,
      counterparty_type: null,
    };
    try {
      const customer_id = order.customer_id ? Number(order.customer_id) : null;
      const items: Array<{
        item_type: string | null;
        total_price: unknown;
        order_item_taxes: Array<{ tax_amount: unknown }> | null;
      }> = await tx.order_items.findMany({
        // Un ítem cancelado no es parte de la venta (mismo filtro que el
        // `tax_breakdown` del asiento).
        where: { order_id: order.id, cancelled_at: null },
        select: {
          item_type: true,
          total_price: true,
          order_item_taxes: { select: { tax_amount: true } },
        },
      });
      return await this.withholdingFlow.resolveSufferedByOperation({
        organization_id: order.stores?.organization_id,
        store_id: dto.store_id,
        customer_id,
        items: (items ?? []).map((item) => ({
          product_type: item.item_type,
          base: Number(item.total_price || 0),
          // Mismo agregado histórico del POS: todos los impuestos de la
          // línea, repartidos por línea para que cada grupo aporte SU parte
          // al `ivaAmount` que usa reteIVA.
          ivaAmount: (item.order_item_taxes || []).reduce(
            (sum, tax) => sum + Number(tax.tax_amount || 0),
            0,
          ),
        })),
        // Sin `client` las lecturas de la cadena salen por una segunda
        // conexión del pool mientras esta transacción sostiene locks.
        client: tx,
      });
    } catch (error) {
      this.logger.warn(
        `resolveSufferedByOperation failed for order ${order?.id}; degrading to no withholding: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return empty;
    }
  }

  /**
   * QUI-576 — Resumen para la respuesta HTTP de la retención aplicada al
   * cobro (Σ de las porciones de cada tramo). `{}` sin retención.
   */
  private summarizeAppliedWithholding(payment: any): {
    withholding?: { total: number; lines: WithholdingLine[] };
  } {
    const legs: any[] = payment?.leg_payments ?? (payment ? [payment] : []);
    const byConcept = new Map<string, WithholdingLine>();
    for (const leg of legs) {
      for (const line of (leg?.withholding_breakdown ?? []) as WithholdingLine[]) {
        const key = `${line.withholding_type}|${line.concept_code}`;
        const prev = byConcept.get(key);
        byConcept.set(
          key,
          prev
            ? { ...prev, amount: this.roundMoney(prev.amount + Number(line.amount || 0)) }
            : { ...line, amount: this.roundMoney(Number(line.amount || 0)) },
        );
      }
    }
    const lines = [...byConcept.values()].filter((line) => line.amount > 0);
    const total = this.roundMoney(
      lines.reduce((sum, line) => sum + line.amount, 0),
    );
    return total > 0 ? { withholding: { total, lines } } : {};
  }

  /**
   * QUI-576 — Neto a cobrar en un pago directo de contado: total − retención
   * sufrida. Devuelve también las líneas que SÍ se aplican al cobro: si la
   * retención no es un número positivo menor que el total (dato imposible),
   * se ignora y se cobra el total, como antes.
   *
   * Sólo descuenta con `collectNet` (`collect_net_of_withholding: true`, lo
   * envía el POS web). Sin la bandera se cobra el bruto, como antes del PR.
   */
  private resolveDirectPayable(
    grossPayable: number,
    lines: WithholdingLine[] | undefined,
    collectNet: boolean,
  ): { payable: number; withholding: number; lines: WithholdingLine[] } {
    if (!collectNet) {
      return { payable: grossPayable, withholding: 0, lines: [] };
    }
    const applicable = (lines ?? []).filter(
      (line) => Number(line.amount || 0) > 0,
    );
    const withholding = this.roundMoney(
      applicable.reduce((sum, line) => sum + Number(line.amount || 0), 0),
    );
    if (withholding <= 0 || withholding >= grossPayable) {
      return { payable: grossPayable, withholding: 0, lines: [] };
    }
    return {
      payable: this.roundMoney(grossPayable - withholding),
      withholding,
      lines: applicable,
    };
  }

  /**
   * Process payment transaction for POS
   */
  /**
   * Carga los métodos de los tramos para `normalizePaymentLegs`: sólo filas
   * de ESTA tienda con su `system_payment_method`. Un id ausente del mapa lo
   * rechaza el normalizador (fail closed).
   */
  private async loadLegMethodsById(
    tx: any,
    storeId: number,
    legMethodIds: number[],
  ): Promise<Record<number, PaymentLegMethodInfo>> {
    if (legMethodIds.length === 0) return {};
    const rows = await tx.store_payment_methods.findMany({
      where: {
        id: { in: legMethodIds }, store_id: storeId, state: 'enabled',
        system_payment_method: { is_active: true },
      },
      include: { system_payment_method: true },
    });
    const methodsById: Record<number, PaymentLegMethodInfo> = {};
    for (const row of rows) {
      methodsById[row.id] = {
        type: row?.system_payment_method?.type ?? '',
        processing_mode: row?.system_payment_method?.processing_mode ?? null,
      };
    }
    return methodsById;
  }

  /**
   * Cobro multimétodo de contado: recorre los tramos validados por
   * `normalizePaymentLegs` dentro de la `$transaction` del llamador.
   *
   * Por tramo: una fila `payments` `succeeded`, su
   * `applyOrderBalanceOnPayment` y su porción de venta (`sale_share`,
   * calculada aquí para que los tramos YA creados sean los únicos previos y
   * el último absorba el residuo al centavo). El `change` del acto vive sólo
   * en la fila del tramo en efectivo (`NormalizedLeg.is_cash`).
   *
   * Devuelve el PRIMER pago (compatibilidad con los llamadores escalares)
   * con `leg_payments` (todas las filas) y `change` (vuelto del acto)
   * adjuntos para el fan-out posterior (`payment.received`, `order.paid`,
   * movimientos de caja, respuesta `payments[]` de 2b).
   */
  private async processMultiLegDirectPayment(
    tx: any,
    order: any,
    dto: CreatePosPaymentDto,
    dtoStoreId: number,
    payableAmount: number,
    discountAlreadyApplied?: boolean,
    withholdingLines: WithholdingLine[] = [],
    /** QUI-1488: el tramo por transferencia queda pendiente hasta verificarla. */
    awaitTransfer = false,
  ) {
    const requestedLegs = Array.isArray(dto.payments) ? dto.payments : [];
    const legMethodIds = [
      ...new Set(requestedLegs.map((leg) => leg.store_payment_method_id)),
    ];
    const methodsById = await this.loadLegMethodsById(
      tx,
      dtoStoreId,
      legMethodIds,
    );
    const { legs, change } = normalizePaymentLegs(
      dto,
      payableAmount,
      methodsById,
      { allowWallet: true },
    );

    // QUI-576 — `payableAmount` ya es el NETO (total − retención) y los
    // tramos suman ese neto. La retención se reconoce UNA vez por orden y se
    // prorratea entre los tramos por su monto (residuo en el último), igual
    // que `sale_share`. Cada tramo salda en la orden su monto + su porción de
    // retención, y su porción de venta se calcula sobre ese bruto.
    const withholdingByLeg = splitWithholdingLines(
      withholdingLines,
      legs.map((leg) => Number(leg.amount)),
    );

    const created: any[] = [];
    const isWalletMulti = legs.some((leg) =>
      methodsById[leg.store_payment_method_id]?.type === 'wallet',
    );
    let walletKeyClaimed = false;
    const chargedTips = await resolveChargedTips(
      tx,
      order.id,
      legs.map((leg, i) =>
        (withholdingByLeg[i] ?? []).reduce(
          (sum, line) => sum + Number(line.amount || 0),
          Number(leg.amount),
        ),
      ),
    );
    for (const [legIndex, leg] of legs.entries()) {
      const isWallet = methodsById[leg.store_payment_method_id]?.type === 'wallet';
      const isAwaited = awaitTransfer && methodsById[leg.store_payment_method_id]?.type === 'bank_transfer';
      const legWithholdingLines = withholdingByLeg[legIndex] ?? [];
      const legWithholding = this.roundMoney(
        legWithholdingLines.reduce(
          (sum, line) => sum + Number(line.amount || 0),
          0,
        ),
      );
      const legSettled = this.roundMoney(Number(leg.amount) + legWithholding);
      // QUI-728 por tramo: la cuenta destino se resuelve y valida dentro de
      // la misma transacción antes de persistir `bank_account_id`.
      let resolvedBankAccountId: number | null = null;
      if (
        methodsById[leg.store_payment_method_id]?.type === 'bank_transfer' &&
        leg.bank_account_id
      ) {
        const account =
          await this.paymentGateway.resolveAndValidateBankAccount(
            leg.bank_account_id,
            dtoStoreId,
            tx,
          );
        resolvedBankAccountId = account.id;
      }
      const legReceived = leg.amount_received ?? leg.amount;
      const payment = await tx.payments.create({
        data: {
          order_id: order.id,
          store_payment_method_id: leg.store_payment_method_id,
          collected_by_user_id: currentCollectorUserId(),
          // QUI-728 — cuenta bancaria de destino del pago por transferencia.
          bank_account_id: resolvedBankAccountId,
          // Sin redondeo: el DTO ya limita a 2 decimales y la Σ en centavos
          // es exacta; redondear por tramo podría descuadrar el saldo final.
          amount: leg.amount,
          // QUI-576 — retención sufrida que salda este tramo además de
          // `amount`. Lo saldado del tramo es `amount + withheld_amount`.
          withheld_amount: legWithholding > 0 ? legWithholding : 0,
          currency: dto.currency,
          state: isWallet || isAwaited ? 'pending' : 'succeeded',
          ...(isWallet || isAwaited ? {} : { paid_at: new Date() }),
          transaction_id: isWallet ? null : await this.generateTransactionId(),
          ...(isWallet && !walletKeyClaimed && dto.idempotency_key
            ? { financial_idempotency_key: `pos_wallet_multi_${dtoStoreId}_${dto.idempotency_key}` }
            : {}),
          gateway_response: {
            reference: leg.payment_reference,
            // El vuelto del acto vive sólo en el tramo en efectivo.
            change: leg.is_cash ? change : 0,
            ...chargedTipField(chargedTips[legIndex]),
            metadata: {
              register_id: dto.register_id,
              seller_user_id: dto.seller_user_id,
              amount_received: legReceived,
              is_pos_payment: true,
              // QUI-576 — retención sufrida que salda este tramo además de
              // `amount` (lo cobrado). La lee `resolvePaymentReceivedSaleFields`.
              ...(legWithholding > 0 ? { withholding_amount: legWithholding } : {}),
              ...(isWalletMulti ? { pos_multi_attempt_key: dto.idempotency_key } : {}),
              ...(isAwaited ? { awaiting_bank: true } : {}),
            },
          },
        },
        include: {
          store_payment_method: {
            include: {
              system_payment_method: true,
            },
          },
        },
      });

      let settledPayment = payment;
      if (isWallet) {
        walletKeyClaimed = true;
        if (!order.customer_id || !this.walletBalanceService) {
          throw new VendixHttpException(
            ErrorCodes.PAY_MULTI_TENDER_METHOD_NOT_ALLOWED,
            'Wallet requiere un cliente identificado.',
          );
        }
        const wallet = await tx.wallets.findFirst({
          where: {
            store_id: dtoStoreId, customer_id: order.customer_id,
            currency: dto.currency, is_active: true,
          },
          select: { id: true },
        });
        if (!wallet) {
          throw new VendixHttpException(
            ErrorCodes.PAY_MULTI_TENDER_METHOD_NOT_ALLOWED,
            'El cliente no tiene una Wallet activa en esta tienda y moneda.',
          );
        }
        try {
          const debit = await this.walletBalanceService.debitInTransaction(
            tx, wallet.id, leg.amount, {
              reference_type: 'payment', reference_id: payment.id,
              description: `Pago POS de orden #${order.id}`,
              created_by: order.customer_id,
              expected_store_id: dtoStoreId,
              expected_customer_id: order.customer_id,
            },
          );
          settledPayment = await tx.payments.update({
            where: { id: payment.id },
            data: {
              state: 'succeeded',
              paid_at: new Date(),
              transaction_id: `wallet_${debit.transaction.id}`,
              gateway_response: {
                payment_type: 'direct_wallet',
                wallet_transaction_id: debit.transaction.id,
                balance_after: debit.balance_after,
                change: 0,
                ...chargedTipField(chargedTips[legIndex]),
                metadata: {
                  register_id: dto.register_id,
                  seller_user_id: dto.seller_user_id,
                  is_pos_payment: true,
                  ...(legWithholding > 0 ? { withholding_amount: legWithholding } : {}),
                  pos_multi_attempt_key: dto.idempotency_key,
                  pos_attempt_fingerprint: this.posWalletAttemptFingerprint(dto),
                },
              },
            },
            include: {
              store_payment_method: { include: { system_payment_method: true } },
            },
          });
        } catch (error) {
          if (error instanceof BadRequestException) {
            const insufficient = error.message.includes('Insufficient wallet balance');
            throw new VendixHttpException(
              insufficient
                ? ErrorCodes.PAY_MULTI_TENDER_WALLET_INSUFFICIENT
                : ErrorCodes.PAY_MULTI_TENDER_METHOD_NOT_ALLOWED,
              insufficient
                ? 'El saldo Wallet no cubre los tramos asignados. No se cobró ningún método.'
                : 'No se pudo usar esta Wallet para el cobro combinado. No se cobró ningún método.',
            );
          }
          throw error;
        }
      }

      // Sin verificar no salda nada, ni queda en el historial como recibido.
      if (isAwaited) {
        await this.applyOrderBalanceOnPayment(tx, order.id, 0);
        created.push(settledPayment);
        continue;
      }

      // Aditivo y seguro para N llamadas: re-lee el total fresco en `tx`.
      // QUI-576: la retención del tramo también salda la orden.
      await this.applyOrderBalanceOnPayment(tx, order.id, legSettled);

      await this.orderHistory?.record(tx, {
        orderId: order.id,
        storeId: dtoStoreId,
        organizationId: order.stores?.organization_id ?? undefined,
        type: 'payment_registered',
        paymentId: settledPayment.id,
        amount: leg.amount,
      });

      // Secuencial por construcción: en este punto sólo existen en `tx` los
      // tramos anteriores, así que son los únicos `prior_amounts` y el último
      // tramo toma el remanente exacto.
      settledPayment.sale_share = await resolvePaymentReceivedSaleFields(tx, {
        order_id: order.id,
        payment_id: settledPayment.id,
        // QUI-576: la porción de venta es la del BRUTO del tramo (cobrado +
        // retención); el asiento debita caja por el cobrado y 1355 por la
        // retención.
        amount: legSettled,
        discount_already_applied_to_lines: discountAlreadyApplied,
      });
      settledPayment.withholding_breakdown = legWithholdingLines;
      created.push(settledPayment);
    }

    // El pago principal es uno recibido: con él salen los avisos del cobro.
    const first = created.find((row) => row.state === 'succeeded') ?? created[0];
    first.leg_payments = created;
    // Precedente de la rama de pasarela: `change` top-level para la respuesta.
    first.change = change;
    return first;
  }

  private async processPosPaymentTransaction(
    tx: any,
    order: any,
    dto: CreatePosPaymentDto,
    resolvedIsOnDelivery?: boolean,
    discountAlreadyApplied?: boolean,
    /**
     * QUI-576 — retención sufrida de la venta. Sólo la usan los cobros
     * directos de contado (efectivo, tarjeta, transferencia, multimétodo):
     * se cobra el neto. Pasarela y contra entrega cobran el total, como antes.
     */
    withholdingLines: WithholdingLine[] = [],
    /**
     * S7 (abono): amount actually charged by a partial payment. The legs
     * (`dto.payments`) must add up to it, not to the order total; the order
     * keeps the balance (`applyOrderBalanceOnPayment` per leg).
     */
    partialPaidAmount?: number,
    /** QUI-1488: la transferencia nace pendiente y la venta espera a que Pagos la verifique. */
    awaitTransfer = false,
  ) {
    // store_id is guaranteed by processPosPayment (resolved from RequestContext).
    // Re-assert here so PaymentGateway gets a non-null storeId.
    if (dto.store_id == null) {
      throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    }
    const dtoStoreId: number = dto.store_id;
    // Con cuentas independientes activas la orden principal no se cobra: el
    // único camino válido es split/accounts/:id/pay. `order` es la fila ya
    // cargada/bloqueada por createOrUpdateOrderFromPos (trae el campo); una
    // orden nueva del propio cobro no tiene split.
    if (order) assertNoActiveFinancialSplit(order);
    const payableAmount = this.roundMoney(
      Number(order?.grand_total ?? order?.total_amount ?? dto.total_amount ?? 0),
    );
    if (order?.id != null) {
      const serviceOrder = await tx.orders.findFirst({
        where: { id: order.id, store_id: dtoStoreId },
        select: { service_session_id: true, currency: true, tip_amount: true },
      });
      if (serviceOrder?.service_session_id) {
        const budget = await tx.service_budgets.findFirst({
          where: { store_id: dtoStoreId, session_id: serviceOrder.service_session_id },
          orderBy: { version: 'desc' },
          select: { amount: true, currency: true, is_system: true },
        });
        const authorizedTotal = this.roundMoney(payableAmount - Number(serviceOrder.tip_amount ?? 0));
        if (serviceBudgetBlocks(budget, serviceOrder.currency, authorizedTotal)) {
          throw new VendixHttpException(
            ErrorCodes.SERVICE_BUDGET_001,
            'No se puede cobrar: el total autorizado supera el límite vigente.',
            { order_id: order.id, service_session_id: serviceOrder.service_session_id },
          );
        }
      }
    }

    // Cobro multimétodo de contado: `payments[]` gana sobre el contrato
    // escalar. Cada tramo crea su fila `succeeded` en esta misma transacción
    // (todo o nada); el escalar sigue el camino de abajo sin cambios.
    // QUI-576 — neto del cobro directo de contado: total − retención sufrida.
    const direct = this.resolveDirectPayable(
      payableAmount,
      withholdingLines,
      dto.collect_net_of_withholding === true,
    );

    if (Array.isArray(dto.payments) && dto.payments.length > 0) {
      const isPartial = partialPaidAmount != null;
      const multi = await this.processMultiLegDirectPayment(
        tx,
        order,
        dto,
        dtoStoreId,
        isPartial ? partialPaidAmount : direct.payable,
        discountAlreadyApplied,
        // An abono is never combined with withholding (rejected by the plan).
        isPartial ? [] : direct.lines,
        awaitTransfer,
      );
      // Retención que de verdad redujo el cobro (la que se persiste).
      multi.withholding_applied_lines = isPartial ? [] : direct.lines;
      return multi;
    }

    // Get payment method details
    if (!dto.store_payment_method_id) {
      throw new VendixHttpException(
        ErrorCodes.PAY_METHOD_DISABLED_001,
        'Selecciona un método de pago para continuar.',
        { reason: 'payment_method_required' },
      );
    }

    const paymentMethod = await tx.store_payment_methods.findFirst({
      where: { id: dto.store_payment_method_id, store_id: dtoStoreId },
      include: {
        system_payment_method: true,
      },
    });

    if (!paymentMethod) {
      throw new VendixHttpException(
        ErrorCodes.PAY_METHOD_DISABLED_001,
        'El método de pago ya no está disponible. Elige otro.',
        { reason: 'payment_method_not_found' },
      );
    }

    // Contra entrega — resuelto ANTES de leer `system_payment_method.type`
    // para que una fila incompleta deje rastro en el log en vez de morir muda.
    const isOnDelivery =
      resolvedIsOnDelivery ??
      this.isOnDeliveryMethod(dto.store_payment_method_id, paymentMethod);

    // Check if method requires gateway processing (digital/async methods)
    const methodType = paymentMethod.system_payment_method.type;
    const digitalMethods = ['wompi', 'wallet'];
    if (methodType === 'addi') throw new VendixHttpException(ErrorCodes.PAY_ADDI_ONLINE_ONLY_001);

    if (!isOnDelivery && digitalMethods.includes(methodType)) {
      // Decrypt credentials before passing to gateway processor
      const decryptedConfig = this.paymentEncryption.decryptConfig(
        (paymentMethod.custom_config || {}) as Record<string, any>,
        methodType,
      );

      // Delegate to PaymentGateway for async/digital methods
      const gatewayResult = await this.paymentGateway.processPayment({
        orderId: order.id,
        customerId: dto.customer_id,
        amount: payableAmount,
        currency: dto.currency || 'COP',
        storePaymentMethodId: dto.store_payment_method_id,
        storeId: dtoStoreId,
        // Back-compat: POS does not yet expose an idempotency key on the DTO.
        // Initialize a fresh UUID per attempt; if the operator retries the
        // POS action the system creates a NEW order anyway (different orderId),
        // so duplicate-charge risk is bounded.
        idempotencyKey: crypto.randomUUID(),
        metadata: {
          paymentMethod: dto.wompi_payment_method,
          wompiConfig: decryptedConfig,
          walletId: dto.wallet_id,
          customerEmail: dto.customer_email,
          is_pos_payment: true,
        },
        collectedByUserId: currentCollectorUserId(),
        returnUrl: dto.return_url,
      });

      // Gateway already created the payment record, fetch it
      const payment = await tx.payments.findFirst({
        where: { order_id: order.id },
        orderBy: { created_at: 'desc' },
        include: {
          store_payment_method: {
            include: { system_payment_method: true },
          },
        },
      });

      if (payment) {
        payment.nextAction = gatewayResult.nextAction;
        payment.change = 0;
      }

      return payment;
    }

    // ------------------------------------------------------------------
    // Contra entrega (`processing_mode = ON_DELIVERY`).
    //
    // El dinero de una contra entrega entra cuando el repartidor lo recauda,
    // no cuando el POS emite la orden. Antes, todo lo que no fuera pasarela
    // caía por la rama directa de abajo y nacía `succeeded`: se reconocía caja
    // en el acto (asiento DR caja / CR ingreso vía `payment.received`) y
    // `applyOrderBalanceOnPayment` saneaba `remaining_balance` a 0. Con el
    // saldo en 0, `resolveIsPrepaid` (dispatch-routes/utils/route-stop-calc.ts)
    // — que deriva el prepago del saldo VIVO de la orden — daba la remisión
    // por PREPAGADA, y la parada de la ruta nacía con `expected = 0`: el
    // repartidor salía a entregar sin nada que recaudar.
    //
    // El pago nace `pending` y el saldo se CONSERVA. Lo cobra después el
    // carril que ya existe: `OrderFlowService.applyDispatchCodPayment`,
    // idempotente por `gateway_reference`, alcanzado desde el cierre de la
    // ruta — que sí emite su `payment.received` (`source_type='dispatch_route'`)
    // y decrementa el saldo. El reconocimiento contable no se pierde: se MUEVE
    // al momento en que el dinero existe.
    // ------------------------------------------------------------------
    if (isOnDelivery) {
      const payment = await tx.payments.create({
        data: {
          order_id: order.id,
          store_payment_method_id: dto.store_payment_method_id,
          amount: payableAmount,
          currency: dto.currency,
          // `pending`, no `succeeded`: es una promesa de cobro en destino.
          state: 'pending',
          transaction_id: await this.generateTransactionId(),
          gateway_response: {
            reference: dto.payment_reference,
            change: 0,
            metadata: {
              register_id: dto.register_id,
              seller_user_id: dto.seller_user_id,
              is_pos_payment: true,
              // Deja el porqué del `pending` en la propia fila: quien audite el
              // pago no tiene que reconstruirlo desde el catálogo.
              processing_mode: payment_processing_mode_enum.ON_DELIVERY,
            },
          },
        },
        include: {
          store_payment_method: {
            include: {
              system_payment_method: true,
            },
          },
        },
      });

      // Saldo CONSERVADO, no reducido: re-deriva `remaining_balance =
      // grand_total − total_paid` con un abono de CERO. No es un no-op — las
      // órdenes POS nacen con `remaining_balance` en su default 0 (schema), así
      // que sin esta escritura el saldo quedaría en 0 y `resolveIsPrepaid`
      // seguiría leyendo "prepagada" por el otro camino.
      await this.applyOrderBalanceOnPayment(tx, order.id, 0);

      return payment;
    }

    // Direct methods (cash, card, bank_transfer) - existing flow continues below
    // QUI-576 — se cobra el NETO (total − retención sufrida del cliente agente
    // retenedor). Sin retención `netPayable === payableAmount` (histórico).
    const netPayable = direct.payable;
    // Calculate change for cash payments
    let change = 0;
    const amountReceived =
      dto.amount_received !== undefined && dto.amount_received !== null
        ? Number(dto.amount_received)
        : netPayable;
    if (paymentMethod.system_payment_method.type === 'cash') {
      if (amountReceived < netPayable) {
        throw new BadRequestException(
          direct.withholding > 0
            ? `El monto recibido no puede ser menor al total a cobrar: ${netPayable} (total menos la retención del cliente de ${direct.withholding}).`
            : 'El monto recibido no puede ser menor al total de la orden.',
        );
      }
      change = this.roundMoney(amountReceived - netPayable);
    }

    // QUI-728 — si el pago es por transferencia y el cajero eligió cuenta, la
    // resolvemos y validamos AQUÍ (dentro de la misma transacción) antes de
    // persistir `bank_account_id`. La comprobación (existe + activa + pertenece
    // a la organización + scope de tienda) es la misma que hace el gateway
    // (ADR-3 / ERR-04): validar solo a nivel de organización dejaría pagar
    // desde la Tienda B contra una cuenta de la Tienda A.
    let resolvedBankAccountId: number | null = null;
    if (methodType === 'bank_transfer' && dto.bank_account_id) {
      const account = await this.paymentGateway.resolveAndValidateBankAccount(
        dto.bank_account_id,
        dtoStoreId,
        tx,
      );
      resolvedBankAccountId = account.id;
    }

    const [chargedTip] = await resolveChargedTips(tx, order.id, [
      netPayable + direct.withholding,
    ]);
    const isAwaited = awaitTransfer && methodType === 'bank_transfer';
    // Create payment record
    const payment = await tx.payments.create({
      data: {
        order_id: order.id,
        store_payment_method_id: dto.store_payment_method_id,
        collected_by_user_id: currentCollectorUserId(),
        // QUI-728 — cuenta bancaria de destino del pago por transferencia.
        bank_account_id: resolvedBankAccountId,
        amount: netPayable,
        // QUI-576 — retención sufrida que salda la orden además de `amount`.
        withheld_amount: direct.withholding > 0 ? direct.withholding : 0,
        currency: dto.currency,
        state: isAwaited ? 'pending' : 'succeeded',
        ...(isAwaited ? {} : { paid_at: new Date() }),
        transaction_id: await this.generateTransactionId(),
        gateway_response: {
          reference: dto.payment_reference,
          change: change,
          ...chargedTipField(chargedTip),
          metadata: {
            ...(isAwaited ? { awaiting_bank: true } : {}),
            register_id: dto.register_id,
            seller_user_id: dto.seller_user_id,
            amount_received: amountReceived,
            is_pos_payment: true,
            // QUI-576 — retención sufrida que salda la orden además de
            // `amount` (lo cobrado). La lee `resolvePaymentReceivedSaleFields`.
            ...(direct.withholding > 0
              ? { withholding_amount: direct.withholding }
              : {}),
          },
        },
      },
      include: {
        store_payment_method: {
          include: {
            system_payment_method: true,
          },
        },
      },
    });

    // QUI-1488: nada se ha recibido. Como en contra entrega, el saldo se conserva y
    // `confirmPayment` lo cierra cuando Pagos verifique la transferencia.
    if (isAwaited) {
      await this.applyOrderBalanceOnPayment(tx, order.id, 0);
      payment.change = 0;
      payment.withholding_applied_lines = [];
      return payment;
    }

    // GAP-2 — Saneamiento del balance de la orden SOLO para métodos directos
    // (cash/card/bank_transfer) recién creados como `succeeded`. La rama digital
    // (wompi/wallet) retorna antes (arriba) porque nace `pending`; su balance se
    // confirma en otro flujo. `payableAmount` == `payment.amount` (== grand_total
    // ya finalizado, con propina/envío incluidos porque `createOrUpdateOrderFromPos`
    // /`applyPosPaymentToTableSession` ya escribieron grand_total ANTES de este
    // punto). El helper re-lee grand_total fresco dentro del `tx`.
    // QUI-576: lo cobrado (neto) + la retención sufrida saldan el total.
    await this.applyOrderBalanceOnPayment(tx, order.id, payableAmount);

    await this.orderHistory?.record(tx, {
      orderId: order.id,
      storeId: dtoStoreId,
      organizationId: order.stores?.organization_id ?? undefined,
      type: 'payment_registered',
      paymentId: payment.id,
      amount: netPayable,
    });

    // La respuesta lee el vuelto de `payment.change` top-level, pero esta
    // rama directa sólo lo dejaba en `gateway_response.change` (la de
    // pasarela sí lo fija, arriba). Sin esto el vuelto nunca llegaba al
    // contrato HTTP — y el vuelto por tramo pasa por este mismo punto.
    payment.change = change;
    // QUI-576 — porción de retención de este cobro: la emite
    // `payment.received` (DR 1355) y la muestra la respuesta/recibo.
    payment.withholding_breakdown = direct.lines;
    payment.withholding_applied_lines = direct.lines;

    return payment;
  }

  /**
   * GAP-2 — Persiste `orders.total_paid` y `orders.remaining_balance` tras un
   * pago. Réplica del patrón canónico de `OrderFlowService` (order-flow.service.ts:
   * newTotalPaid = total_paid + paidAmount; remaining = max(grand_total -
   * newTotalPaid, 0)), leyendo grand_total + total_paid FRESCOS dentro del mismo
   * `tx` para ver el grand_total ya finalizado (propina incluida en cierre de mesa).
   *
   * Saneamiento puro: ningún auto-entry lee `orders.total_paid` (el asiento usa
   * `payment.amount`), por lo que esta escritura NO tiene efecto contable.
   */
  private async applyOrderBalanceOnPayment(
    tx: any,
    orderId: number,
    paidAmount: number,
  ): Promise<void> {
    const order = await tx.orders.findUnique({
      where: { id: orderId },
      select: { grand_total: true, total_paid: true },
    });
    if (!order) return;
    const grandTotal = Number(order.grand_total || 0);
    const newTotalPaid = Number(order.total_paid || 0) + Number(paidAmount || 0);
    const remainingBalance = Math.max(grandTotal - newTotalPaid, 0);
    await tx.orders.update({
      where: { id: orderId },
      data: {
        total_paid: Math.round(newTotalPaid * 100) / 100,
        remaining_balance: Math.round(remainingBalance * 100) / 100,
      },
    });
  }

  /**
   * Update order payment status for POS transactions
   * For POS direct delivery with payment: created -> finished (immediate sale)
   * For POS home delivery with payment: created -> processing (needs shipping)
   * For POS without payment (credit sale): stays in 'created'
   */
  /**
   * F2-guard helper — true when the LATEST kitchen row of some non-cancelled
   * line is not `delivered`/`cancelled` (QUI-892: older rows superseded by a
   * resend do not count). Mirrors `OrderFlowService.hasPendingKitchenItems`
   * but runs on the payment `$transaction` client so it sees uncommitted
   * writes from this same POS payment. Scope-safe: `kitchen_ticket_items` is
   * auto-scoped through `kitchen_ticket.store_id` in StorePrismaService, and
   * we further constrain by `kitchen_ticket.order_id`.
   */
  private async hasPendingKitchenItemsTx(
    tx: any,
    orderId: number,
  ): Promise<boolean> {
    return (await findLinesAwaitingKitchenDelivery(tx, orderId)).length > 0;
  }

  async updateOrderPaymentStatus(
    tx: any,
    orderId: number,
    paymentState: string,
    deferToFulfillment = false,
    hasKitchenItems = false,
    // Plan order-truth-and-invoice-tz (Step 6) — el estado previo viene del
    // objeto `order` en memoria del llamador (nunca de una relectura), y
    // storeId/organizationId son obligatorios para OrderHistoryService.record.
    historyCtx?: {
      fromState: order_state_enum;
      storeId: number;
      organizationId?: number | null;
    },
  ) {
    let orderState: string;
    const additionalData: any = { updated_at: new Date() };

    switch (paymentState) {
      case 'succeeded':
        if (hasKitchenItems) {
          // Restaurant POS — paid but NOT finished. The order stays in
          // `processing` ("pagada / en cocina") until the KDS delivers every
          // kitchen ticket (or the 4h auto-finish job runs). We intentionally
          // do NOT set `completed_at` here: the sale is paid but the lifecycle
          // is still open (cocina pendiente).
          orderState = 'processing';
        } else if (deferToFulfillment) {
          // QUI-431 — la entrega se difiere a una etapa posterior de
          // fulfillment (despacho a domicilio O producto serializado que se
          // registra en una remisión). Pagada pero NO terminada: queda en
          // `processing` sin `completed_at`. Esta rama consolida el antiguo
          // caso exclusivo de `home_delivery`; el caller decide la condición
          // (`order.delivery_type === 'home_delivery' || hasSerialized`).
          orderState = 'processing';
        } else if (await this.hasPendingKitchenItemsTx(tx, orderId)) {
          // F2-guard (POS payment, AUTOMATIC path): defensive backstop.
          // `hasKitchenItems` is normally TRUE whenever the auto-fire
          // (B5/B6) created a ticket BEFORE this call, so the first branch
          // already routes those orders to `processing`. But if for any
          // reason the discriminator is FALSE while the order still has
          // undelivered kitchen_ticket_items (e.g. ordering races, a
          // ticket created out of band), we must NOT finish the order.
          // Force `processing` instead of `finished`. We do NOT throw here
          // — throwing would roll back the whole payment.
          this.logger.log(
            `Order #${orderId} paid but kept in 'processing': undelivered kitchen items detected (F2-guard).`,
          );
          orderState = 'processing';
        } else {
          // Direct POS sale — finished immediately
          orderState = 'finished';
          additionalData.completed_at = new Date();
        }
        break;
      case 'pending_payment':
        orderState = 'pending_payment';
        break;
      case 'pending':
        orderState = 'created';
        break;
      case 'failed':
        orderState = 'created';
        break;
      case 'refunded':
        orderState = 'refunded';
        additionalData.completed_at = new Date();
        break;
      default:
        orderState = 'created';
    }

    await tx.orders.update({
      where: { id: orderId },
      data: {
        state: orderState,
        ...additionalData,
      },
    });

    if (historyCtx) {
      await this.orderHistory?.record(tx, {
        orderId,
        storeId: historyCtx.storeId,
        organizationId: historyCtx.organizationId ?? undefined,
        type: 'state_changed',
        fromState: historyCtx.fromState,
        toState: orderState as order_state_enum,
      });
    }
  }

  /**
   * Deduct stock for a delivered/finished POS order by delegating to the
   * canonical `OrderStockCommitService.commitOrderDelivery`.
   *
   * That service runs, per line, the single uniform pipeline shared by every
   * delivery path: skips (service / !track_inventory / inventory_consumed_at_fire
   * / restaurant-prepared-pending), reservation consume (releaseReservation),
   * availability validation that BLOCKS with INV_STOCK_002 on insufficient stock
   * (blockOnInsufficient), serial consumption, the single net `updateStock`
   * ('sale'), and marking `order_items.inventory_committed` — then a defensive
   * sweep of residual active reservations.
   *
   * Serial correlation (QUI-431): the raw POS DTO lines are passed straight
   * through as `posSelection`; the service matches them to each order line
   * claim-once by (product_id, variant_id) to resolve the operator-chosen
   * serials, falling back to FIFO auto-selection for lines with no manual
   * selection (ecommerce / credit / other channels pass no `posItems`).
   *
   * Runs with the caller's payment `tx`, so a stock BLOCK rolls the entire
   * payment back atomically.
   */
  private async updateInventoryFromOrder(
    tx: any,
    order: any,
    posItems?: PosOrderItemDto[],
    stockWarnings?: InsufficientStockItem[],
  ): Promise<CommitResult> {
    // BUG 2 (no-overselling-stock-guard-plan.md, 2026-09-26): this delivery
    // commit used to hardcode `blockOnInsufficient: true`, ignoring the same
    // per-store "Permitir sobreventa" switch every other stock-facing path in
    // this transaction already resolves (`allowOversell` above, from
    // `StockValidatorService.resolveInventoryPolicy(order.store_id, tx)`).
    // With the switch ON a direct-delivery POS sale of a product at 0
    // available still 409'd (`INV_STOCK_002`) instead of going negative like
    // the reservation step already allows. The DTO's own `allow_oversell`
    // field stays intentionally ignored — this is governed ONLY by the store
    // setting, resolved server-side inside this same tx.
    const inventoryPolicy = await this.stockValidatorService.resolveInventoryPolicy(
      order.store_id,
      tx,
    );
    const allowOversell = inventoryPolicy.allowOversell === true;
    return this.orderStockCommit.commitOrderDelivery(
      order.id,
      {
        movementType: 'sale',
        blockOnInsufficient: !allowOversell,
        allowNegativeOnShortfall: allowOversell,
        consumeSerials: true,
        reason: 'POS Sale',
        userId: order.created_by ?? RequestContextService.getUserId?.(),
        posSelection: posItems,
        onShortfall: allowOversell
          ? (item) =>
              stockWarnings?.push({
                product_id: item.product_id,
                product_variant_id: item.product_variant_id ?? null,
                product_name: item.product_name,
                kind: 'product',
                requested: item.requested,
                available: item.available,
              })
          : undefined,
      },
      tx,
    );
  }

  /**
   * QUI-431 — ¿La venta POS incluye al menos un producto serializado?
   *
   * Una sola query batch sobre los product_id de las líneas del DTO contra
   * `products.requires_serial_numbers` (el flag es a nivel de PRODUCTO, no de
   * variante). Se computa UNA vez (antes de crear la orden) y se reutiliza en
   * el forzado de delivery_type, el gate de inventario y la máquina de estados.
   *
   * Las líneas sin product_id (productos custom) se ignoran. Devuelve false
   * cuando no hay product_ids o ninguno requiere seriales.
   */
  private async orderHasSerializedItems(
    tx: any,
    posItems?: PosOrderItemDto[],
  ): Promise<boolean> {
    const productIds = Array.from(
      new Set(
        (posItems ?? [])
          .map((i) => i.product_id)
          .filter((id): id is number => id != null),
      ),
    );
    if (productIds.length === 0) return false;

    const found = await tx.products.findMany({
      where: { id: { in: productIds }, requires_serial_numbers: true },
      select: { id: true },
    });
    return found.length > 0;
  }

  /** Strict, transaction-local preflight before charging an immediate serialized sale.
   * The canonical OrderStockCommitService then sells and links the same serials
   * to each order_item inside this transaction; any failure rolls payment back.
   */
  private async assertImmediatePosSerials(
    tx: any,
    order: any,
    selections: PosOrderItemDto[],
  ): Promise<void> {
    const lines = (order.order_items ?? []).filter((line: any) => line.product_id != null);
    const ids = [...new Set(lines.map((line: any) => line.product_id as number))];
    const serialized = await tx.products.findMany({
      where: { id: { in: ids }, requires_serial_numbers: true },
      select: { id: true, store_id: true, track_inventory: true, product_type: true },
    });
    const serializedIds = new Set<number>(serialized.map((product: any) => product.id));
    if (serialized.some((product: any) => product.store_id !== order.store_id ||
        product.track_inventory !== true || product.product_type !== 'physical')) {
      throw new VendixHttpException(
        ErrorCodes.SERIAL_REQUIRED_001,
        'El producto serializado debe ser físico, manejar inventario y pertenecer a esta tienda.',
      );
    }
    const claimed = new Set<number>();
    const usedIds = new Set<number>();
    const usedTexts = new Set<string>();
    for (const line of lines) {
      if (!serializedIds.has(line.product_id)) continue;
      const index = selections.findIndex((selection, i) => !claimed.has(i) &&
        selection.product_id === line.product_id &&
        (selection.product_variant_id ?? null) === (line.product_variant_id ?? null));
      if (index < 0) {
        throw new VendixHttpException(ErrorCodes.SERIAL_REQUIRED_001, 'Selecciona los seriales antes de cobrar.');
      }
      claimed.add(index);
      const selection = selections[index];
      const serialIds = selection.serial_ids ?? [];
      const serialTexts = (selection.serial_numbers ?? []).map((value) => value.trim());
      const quantity = Number(line.stock_units_consumed ?? line.quantity);
      if (!Number.isInteger(quantity) || quantity < 1 ||
          serialIds.length + serialTexts.length !== quantity ||
          serialIds.some((id) => !Number.isInteger(id) || id < 1 || usedIds.has(id)) ||
          serialTexts.some((value) => !value || usedTexts.has(value)) ||
          new Set(serialTexts).size !== serialTexts.length) {
        throw new VendixHttpException(
          ErrorCodes.SERIAL_REQUIRED_001,
          `Selecciona exactamente ${quantity} seriales distintos para ${line.product_name ?? line.product_id}.`,
        );
      }
      const existing = await tx.inventory_serial_numbers.findMany({
        where: { OR: [
          { id: { in: serialIds } },
          { serial_number: { in: serialTexts } },
        ] },
        select: {
          id: true, serial_number: true, product_id: true, product_variant_id: true,
          status: true, inventory_locations: { select: { store_id: true } },
        },
      });
      const byId = new Map<number, any>(existing.map((row: any) => [row.id, row]));
      const byText = new Map<string, any>(existing.map((row: any) => [row.serial_number, row]));
      for (const id of serialIds) {
        const row = byId.get(id);
        if (!row || row.product_id !== line.product_id ||
            (row.product_variant_id ?? null) !== (line.product_variant_id ?? null) ||
            row.status !== 'in_stock' || row.inventory_locations?.store_id !== order.store_id ||
            usedTexts.has(row.serial_number) || serialTexts.includes(row.serial_number)) {
          throw new VendixHttpException(ErrorCodes.SERIAL_REQUIRED_001, 'Serial duplicado, reservado o ajeno a esta tienda/producto.');
        }
        usedIds.add(id);
        usedTexts.add(row.serial_number);
      }
      for (const text of serialTexts) {
        const row = byText.get(text);
        if (row && (row.product_id !== line.product_id ||
            (row.product_variant_id ?? null) !== (line.product_variant_id ?? null) ||
            row.status !== 'in_stock' || row.inventory_locations?.store_id !== order.store_id ||
            usedIds.has(row.id))) {
          throw new VendixHttpException(ErrorCodes.SERIAL_REQUIRED_001, 'Serial duplicado, reservado o ajeno a esta tienda/producto.');
        }
        usedTexts.add(text);
      }
      // QUI-1424 — el enlace con la compra que lo trajo no impide venderlo.
      const links = await splitSerialLinks(tx, existing.map((row: any) => row.id));
      if (links.committed.length > 0) {
        throw new VendixHttpException(ErrorCodes.SERIAL_REQUIRED_001, 'Un serial ya está asociado a otro documento.');
      }
    }
  }

  /**
   * Generate unique order number per store
   */
  private async generateOrderNumber(tx: any, storeId: number): Promise<string> {
    return nextPosOrderNumber(tx, storeId);
  }

  /**
   * Generate unique transaction ID
   */
  private async generateTransactionId(): Promise<string> {
    return `POS-${Date.now()}-${Math.random().toString(36).substr(2, 9).toUpperCase()}`;
  }

  private async getUserStoreIds(user: any): Promise<number[]> {
    const storeUsers = await this.prisma.store_users.findMany({
      where: { user_id: user.id },
      select: { store_id: true },
    });

    return storeUsers.map((su: any) => su.store_id);
  }

  /**
   * Get payment methods for a store
   */
  async getStorePaymentMethods(storeId: number, user: any) {
    // Use standardized validation method
    await this.validateUserAccess(user, storeId);

    const methods = await this.prisma.store_payment_methods.findMany({
      where: {
        store_id: storeId,
        state: 'enabled',
        // QUI-1406: Addi only charges in its own page, never at the counter.
        system_payment_method: { type: { not: 'addi' } },
      },
      include: {
        system_payment_method: true,
      },
      orderBy: { display_order: 'asc' },
    });

    return this.filterBankTransferAccountsForStore(
      // QUI-1405: charging does not need the keys of the gateway.
      methods.map((method) =>
        method.custom_config && holdsGatewayKeys(method.system_payment_method?.type)
          ? { ...method, custom_config: null }
          : method,
      ),
      storeId,
      user?.organization_id,
    );
  }

  /**
   * QUI-1061 — filtra `custom_config.accounts` en métodos `bank_transfer`
   * contra el predicado canónico de disponibilidad por tienda y `status: 'active'`,
   * conservando entradas legacy sin `id`. Así si una cuenta de organización deja
   * de estar asignada a esta sucursal, desaparece inmediatamente del POS.
   */
  private async filterBankTransferAccountsForStore<
    T extends {
      custom_config: any;
      system_payment_method?: { type?: string | null } | null;
      [key: string]: any;
    },
  >(
    methods: T[],
    storeId: number,
    organizationIdHint?: number,
  ): Promise<T[]> {
    const accountIds = new Set<number>();
    for (const method of methods) {
      if (method.system_payment_method?.type !== 'bank_transfer') continue;
      for (const id of collectBankTransferAccountIds(method.custom_config)) {
        accountIds.add(id);
      }
    }

    if (accountIds.size === 0) return methods;

    let organizationId =
      organizationIdHint ?? RequestContextService.getContext()?.organization_id;
    if (!organizationId) {
      const store = await this.prisma.stores.findUnique({
        where: { id: storeId },
        select: { organization_id: true },
      });
      organizationId = store?.organization_id;
    }

    const allowedIds = new Set<number>();
    if (organizationId) {
      const validAccounts = await this.prisma.bank_accounts.findMany({
        where: {
          id: { in: Array.from(accountIds) },
          ...bankAccountAvailableInStoreWhere(storeId, organizationId),
          status: 'active',
        },
        select: { id: true },
      });
      for (const row of validAccounts) {
        allowedIds.add(row.id);
      }
    }

    return methods.map((method) => {
      if (method.system_payment_method?.type !== 'bank_transfer') return method;
      return {
        ...method,
        custom_config: filterBankTransferConfigAccounts(
          method.custom_config as Record<string, any> | null | undefined,
          allowedIds,
        ),
      };
    });
  }

  /**
   * Create payment method for a store
   * @deprecated Use StorePaymentMethodsService.enableForStore instead
   */
  async createStorePaymentMethod(
    storeId: number,
    createPaymentMethodDto: any,
    user: any,
  ) {
    // Use standardized validation method
    await this.validateUserAccess(user, storeId);

    // This method is deprecated - use StorePaymentMethodsService.enableForStore instead
    throw new BadRequestException(
      'Creating payment methods directly is deprecated. Use POST /stores/:storeId/payment-methods/enable/:systemMethodId instead',
    );
  }

  // --------------------------------------------------------------------
  // C3 — staff-confirmed payment helper
  // --------------------------------------------------------------------
  /**
   * Confirm a previously-pending payment by transitioning it to `succeeded`
   * and emitting the canonical `payment.received` event so the auto-entry
   * listener (`AccountingEventsListener`) and the notification listener
   * both fire with the SAME shape as the POS fresh-sale path.
   *
   * Designed for flows where the payment row was created in `state='pending'`
   * by an upstream actor (e.g. comensal requesting the bill via QR) and is
   * later confirmed by staff (manual methods: cash / bank_transfer) — NOT
   * Wompi/webhooks, which are already final at creation.
   *
   * CAS semantics: if the payment is no longer `pending` (already `succeeded`
   * by a webhook, another staff, or a duplicate call), this method is a
   * no-op and returns `false`. Otherwise it updates the row in the caller's
   * transaction (`tx`) and emits the event AFTER the state write succeeds
   * (event emissions are not transactional — the listener will simply see
   * a duplicate event if the outer `$transaction` aborts, which is harmless
   * because the accounting listener is idempotent on `payment_id`).
   *
   * This helper does NOT:
   *   - close the order (the order lifecycle is owned by callers).
   *   - close the table session (the session lifecycle is owned by callers).
   *   - write to `cash_register_movements`; callers that confirm payments
   *     must coordinate that movement with their own transaction boundary.
   *
   * It is intentionally `public` so future cross-module consumers (e.g.
   * `TableSessionsService.confirmPayment`) can call it without re-implementing
   * the CAS + emit logic. Not currently injected (would require a module
   * wiring change) — callers duplicate the logic for now.
   */
  async applyConfirmedPaymentToOrder(args: {
    paymentId: number;
    staffUser: { id: number; store_id: number };
    tx: Prisma.TransactionClient;
  }): Promise<boolean> {
    const { paymentId, staffUser, tx } = args;

    // CAS load — only proceed if the payment is still pending.
    const payment = await tx.payments.findUnique({
      where: { id: paymentId },
      include: {
        store_payment_method: {
          include: { system_payment_method: true },
        },
        orders: {
          select: {
            id: true,
            order_number: true,
            subtotal_amount: true,
            tax_amount: true,
            discount_amount: true,
            tip_amount: true,
            customer_id: true,
            stores: { select: { organization_id: true } },
          },
        },
      },
    });
    if (!payment) {
      throw new VendixHttpException(
        ErrorCodes.PAY_FIND_001,
        `Pago #${paymentId} no encontrado`,
      );
    }
    if (payment.state !== 'pending') {
      // Already final — idempotent short-circuit.
      this.logger.debug(
        `[applyConfirmedPaymentToOrder] payment ${paymentId} state=${payment.state}; skipping (already final).`,
      );
      return false;
    }

    // 1. Transition the payment row to `succeeded`.
    await tx.payments.update({
      where: { id: paymentId },
      data: {
        state: 'succeeded',
        paid_at: new Date(),
        updated_at: new Date(),
      },
    });

    // 2. Update `orders.total_paid` / `remaining_balance` so the order
    //    reflects the new paid amount. Mirrors the GAP-2 helper used by
    //    `processPosPaymentTransaction`.
    await this.applyOrderBalanceOnPayment(
      tx,
      payment.order_id,
      Number(payment.amount),
    );

    // Plan order-truth-and-invoice-tz (Step 6).
    await this.orderHistory?.record(tx, {
      orderId: payment.order_id,
      storeId: staffUser.store_id,
      organizationId: payment.orders?.stores?.organization_id ?? undefined,
      type: 'payment_registered',
      paymentId: payment.id,
      amount: Number(payment.amount),
    });

    // 3. Emit `payment.received` with the SAME shape as the POS fresh-sale
    //    path (payments.service.ts L1179) so the auto-entry listener maps
    //    the cash/bank/tip lines identically. Tax breakdown is intentionally
    //    omitted here (table-session checks are typically dine-in with no
    //    withholding applied at the payment step — the order's persisted
    //    tax_breakdown is on `order_item_taxes`, but at this layer we only
    //    need the totals for the accounting listener).
    //    Cuenta dividida: la porción de venta de ESTE pago (el último toma el
    //    remanente exacto); con los totales de la orden el asiento no cuadra.
    const sale_fields = await resolvePaymentReceivedSaleFields(tx, {
      order_id: payment.order_id,
      payment_id: payment.id,
      amount: Number(payment.amount),
    });
    this.eventEmitter.emit('payment.received', {
      payment_id: payment.id,
      store_id: staffUser.store_id,
      organization_id: payment.orders?.stores?.organization_id,
      order_id: payment.order_id,
      order_number: payment.orders?.order_number,
      amount: Number(payment.amount),
      ...sale_fields,
      // Desglose por tipo sólo con descuento de orden proyectado.
      tax_breakdown: sale_fields.tax_breakdown ?? [],
      withholding_breakdown: [],
      currency: payment.currency || 'COP',
      payment_method:
        payment.store_payment_method?.system_payment_method?.display_name ||
        payment.store_payment_method?.display_name ||
        'Unknown',
      user_id: staffUser.id,
      customer: payment.orders?.customer_id
        ? { id: Number(payment.orders.customer_id) }
        : undefined,
    });

    this.logger.log(
      `[applyConfirmedPaymentToOrder] payment ${paymentId} → succeeded by staff ${staffUser.id} (order ${payment.order_id})`,
    );

    return true;
  }
}
