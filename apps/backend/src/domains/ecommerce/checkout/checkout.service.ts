import {
  PRODUCTION_SALE_CANCELLED_EVENT,
  requestProductionSaleSync,
} from '../../store/production/production-sale-sync';
import {
  toGuestContactColumns,
  toGuestDocumentColumns,
} from '@common/utils/guest-contact.util';
import { resolveVariantEffectivePrice } from '../../store/taxes/utils/final-price.util';
import { isSaleNature } from '../../store/products/services/product-usage-nature.util';
import { HttpException, Injectable, Optional } from '@nestjs/common';
import { EcommercePrismaService } from '../../../prisma/services/ecommerce-prisma.service';
import { RequestContextService } from '@common/context/request-context.service';
import { differsByAtLeastCents } from '@common/money-kernel/money-compare';
import { bankAccountAvailableInStoreWhere } from '@common/helpers/bank-account-availability.helper';
import { CartService } from '../cart/cart.service';
import { TaxesService } from '../../store/taxes/taxes.service';
// QUI-INC — el enum fiscal canónico, importado (no `string`) para que una
// clasificación que el `tax_type_enum` de Postgres no reconozca no compile.
import { TaxFiscalType } from '../../store/taxes/dto';
// A.4 (F-003): dueño único del despeje. Se importa la función pura —el
// método del servicio delega en ella con números idénticos— para no cambiar
// el contrato mockeado del servicio en los specs (la pura se ejecuta de
// verdad también bajo test). Sin imports de invoicing: cero ciclos.
import {
  resolveLineTotals,
  type InclusiveRateBasis,
} from '../../store/taxes/utils/tax-inclusive-math.util';
import { CheckoutDto, CouponPreviewDto } from './dto/checkout.dto';
import { WhatsappCheckoutDto } from './dto/whatsapp-checkout.dto';
import { StorePrismaService } from '../../../prisma/services/store-prisma.service';
import { ScheduledOrdersService } from '../../store/scheduled-orders/scheduled-orders.service';
import { isServiceReservationSale } from '../../store/scheduled-orders/utils/service-reservation-sale.util';
import {
  OptionPricingService,
  ResolvedOptions,
} from '../../store/product-options/option-pricing.service';
import {
  Prisma,
  payment_processing_mode_enum,
  shipping_rate_type_enum,
} from '@prisma/client';
import { requestKitchenAutoFire } from '../../store/kitchen-fire/kitchen-auto-fire.util';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { SettingsService } from '../../store/settings/settings.service';
import { VendixHttpException, ErrorCodes } from 'src/common/errors';
import { fiscalErrorCodeOf } from '../../store/invoicing/services/invoice-emission-gate.service';
import { INVOICE_AUTO_SEND_FAILED_ALERT } from '../../store/invoicing/pos/presential-pos-sale';
import { RentalQuoteService } from '../../store/service-stations/rental-quote/rental-quote.service';
import type { FullTaxRow } from '../../store/orders/utils/catalog-line-pricing.util';
import { STATION_CHARGES_ONLINE_WHERE } from '../../store/service-stations/station-online-charge.util';
import {
  resolveStoreTimezone,
  zonedWallClockToUtc,
} from '../../../common/utils/store-timezone.util';
import { StockLevelManager } from '../../store/inventory/shared/services/stock-level-manager.service';
import { StockValidatorService } from '../../store/inventory/shared/services/stock-validator.service';
import { SellableStockAllocator } from '../../store/inventory/shared/services/sellable-stock-allocator.service';
import {
  PriceResolverService,
  servicePricingFieldsOf,
} from '../../store/products/services/price-resolver.service';
import { resolveDefaultSaleUnits } from '../../store/products/services/default-sale-unit.util';
import type { DefaultSaleUnit } from '../../store/products/services/default-sale-unit.util';
import {
  resolveLooseUnitFallbacks,
  resolvePublicSaleUnitSelections,
} from '../../store/products/services/public-sale-unit.util';
import { StorefrontPriceService, type StorefrontLineProduct } from '../shared/services/storefront-price.service';
import { Logger, BadRequestException, NotFoundException } from '@nestjs/common';
import { WompiClientFactory } from '../../store/payments/processors/wompi/wompi.factory';
import { isValuelessOrder } from '../../store/orders/order-flow/order-action-policy.util';
import {
  assertNotPaidInPreviousAccount,
  wompiAccounts,
  wompiLookup,
} from '../../store/payments/processors/wompi/wompi-accounts';
import { WompiEnvironment } from '../../store/payments/processors/wompi/wompi.types';
import { WompiProcessor } from '../../store/payments/processors/wompi/wompi.processor';
import { PaymentEncryptionService } from '../../store/payments/services/payment-encryption.service';
import { AddiPaymentsService } from '../../store/payments/services/addi-payments.service';
import { WebhookHandlerService } from '../../store/payments/services/webhook-handler.service';
import { PaymentGatewayService } from '../../store/payments/services/payment-gateway.service';
import * as crypto from 'crypto';
import { ReservationsService } from '../../store/reservations/reservations.service';
import { order_channel_enum } from '@prisma/client';
import {
  TriggerOutboxClient,
  recordTriggerEvent,
} from '../../store/workflows/engine/workflow-trigger.outbox';
import { deriveDeliveryType } from '../../store/shipping/shipping-derivation.util';
import { InvoiceDataRequestsService } from '../../store/invoicing/invoice-data-requests/invoice-data-requests.service';
import { InvoicingService } from '../../store/invoicing/invoicing.service';
import { OperatingScopeService } from '@common/services/operating-scope.service';
import { FiscalStatusService } from '@common/services/fiscal-status.service';
import { S3Service } from '@common/services/s3.service';
import { S3PathHelper } from '@common/helpers/s3-path.helper';
import {
  buildPaymentMethodsWhere,
  toPublicPaymentMethod,
} from './utils/online-payment-methods.util';
import { CustomersService } from '../../store/customers/customers.service';
import { PromotionEngineService } from '../../store/promotions/promotion-engine/promotion-engine.service';
import { CouponsService } from '../../store/coupons/coupons.service';
import { CouponAppliesTo } from '../../store/coupons/dto';
import { PromotionQuoteResult } from '../../store/promotions/dto/promotion-quote.interface';
import { couponDiscountByLine } from '../../store/coupons/coupon-line-discount.util';
import { promotionDiscountByLine } from '../../store/promotions/promotion-line-discount.util';
import { LoyaltyCardsService } from '../../store/loyalty/cards/loyalty-cards.service';
import {
  claimLoyaltyRewardInTx,
  type LoyaltyTx,
  releaseLoyaltyRewardInTx,
} from '../../store/loyalty/rewards/loyalty-reward-claim.util';
import { isRewardCode } from '../../store/loyalty/rewards/loyalty-reward.rules';
import { resolveGrossPromotionByLine } from '../../store/taxes/utils/order-discount-tax.util';
import { applyCheckoutLineDiscounts } from './utils/checkout-line-discount.util';
import { storeIsRestaurant } from '@common/helpers/industry-capabilities.helper';
import { resolveLineDestinations } from '../../store/orders/utils/line-destination.loader';
import {
  lineConsumesOwnStock,
  type ResolvedLineDestination,
} from '../../store/orders/utils/resolve-line-destination.util';
import { MenuAvailabilityCheckerService } from '../../store/menus/menu-availability-checker.service';
import { assertCanChargeVat } from '@common/helpers/vat-responsibility.helper';
import { CheckoutIdempotencyService } from './checkout-idempotency.service';
import { normalizeNit } from '@common/utils/nit.util';
import {
  DOCUMENT_TYPE_INVALID_MESSAGE,
  DOCUMENT_TYPE_RULES,
  isValidDocumentType,
} from '@common/constants/document-types';
import { ShippingTaxService } from '../../store/shipping/services/shipping-tax.service';
import { ShippingDistanceService } from '../../store/shipping/services/shipping-distance.service';
import { isPlanSale, planLineName, type PlanVariantFields } from '../../store/reservations/service-plans/service-plan-pricing.util';
import { ServicePlansService, type PlanBookingResolution } from '../../store/reservations/service-plans/service-plans.service';
import {
  ShippingCalculatorService,
  type AddressDTO,
  type AddressScope,
} from '../../store/shipping/shipping-calculator.service';
import { isUsableGeoName } from 'src/common/utils/geo-name.util';
import {
  EMPTY_SHIPPING_TAX,
  type ShippingTaxSnapshot,
} from '../../store/shipping/utils/shipping-tax.util';
import { loadComboLeaves } from '../../store/inventory/shared/helpers/combo-availability.helper';

/**
 * QUI-INC — la fila de catálogo que `TaxesService.calculateProductTaxes`
 * devuelve por tasa. Se nombra el tipo (en vez de castear a `any` en cada
 * lectura) porque `tax_type` e `is_inclusive` ya son OBLIGATORIOS ahí: el
 * default fiscal se resuelve en la FILA FUENTE —la `tax_categories` dueña de
 * la columna— y no aguas abajo. Un `?? 'iva'` en el punto de escritura no
 * puede distinguir «categoría genuinamente sin tipar» de «categoría INC cuyo
 * tipo nadie propagó», y convierte la segunda en la primera: así nació la
 * factura electrónica de la tienda 105 declarando un «IVA del 8 %» que en
 * Colombia no existe (`order_item_taxes.id=130`, `tax_rate_id=68`,
 * `tax_name='INC'`, `tax_rate=0.08`, `tax_type='iva'`).
 */
type CatalogTaxRow = Awaited<
  ReturnType<TaxesService['calculateProductTaxes']>
>['taxes'][number];

/**
 * QUI-INC — forma EXACTA de la fila de impuesto de línea del checkout, la que
 * termina en `order_item_taxes`. Se declara con nombre y se usa como tipo de
 * retorno del `map` porque el objeto de línea se arma con `...item` sobre un
 * `cart_item` sin tipo, y ese spread colapsa el literal a `any`: el punto de
 * escritura deja de estar mirado por el compilador. Anclando AQUÍ el
 * productor, `tax_type` vuelve a ser obligatorio y tipado — si
 * `calculateProductTaxes` dejara de devolverlo, esto no compila.
 */
interface CheckoutLineTaxSnapshot {
  tax_rate_id: number;
  name: string;
  rate: number;
  amount: number;
  base: number;
  tax_type: TaxFiscalType;
  is_inclusive: boolean;
}

/** Scoped transaction: the ecommerce client injects `store_id` into the order. */
type CheckoutOrderTx = TriggerOutboxClient & {
  orders: EcommercePrismaService['orders'];
};

/** El cupón de un pedido, ya validado. */
interface CheckoutCoupon {
  coupon_id: number;
  discount_amount: number;
  /** QUI-1492 — es un premio de fidelidad: se aparta al crear el pedido. */
  reward_code?: string;
}

/** QUI-1492 — lo que solo hace falta si el código es de un premio. */
interface CheckoutRewardSale {
  /** Quién compra, comprobado; `null` = no se sabe. */
  buyer: () => Promise<number | null>;
  /** Total de cada línea de `items` CON impuesto y sin descuentos, como en la caja. */
  gross: () => number[] | Promise<number[]>;
}

/** QUI-432 — one product a combo line reserves, in stock units. */
interface ComboReservationTarget {
  product_id: number;
  product_variant_id: number | null;
  units: number;
  name: string;
}

@Injectable()
export class CheckoutService {
  private readonly logger = new Logger(CheckoutService.name);

  /**
   * F4 — Gate "no responsable de IVA" (checkout ecommerce).
   *
   * Un comercio no responsable de IVA no puede COBRAR IVA en la venta. Aquí
   * las líneas ya traen `item_taxes` calculados por `TaxesService`, así que el
   * IVA se detecta directamente por `tax_type === 'iva'` con monto > 0.
   *
   * Solo consulta `fiscal_data` cuando efectivamente se está cargando IVA
   * (camino feliz sin costo extra). Indeterminado ⇒ responsable (no bloquea).
   */
  private async assertCheckoutVatAllowed(
    itemsWithTaxes: Array<{
      item_taxes?: Array<{ tax_type?: string | null; amount?: number | null }>;
    }>,
  ): Promise<void> {
    const chargesVat = itemsWithTaxes.some((it) =>
      (it.item_taxes ?? []).some(
        (t) =>
          (t.tax_type ?? '').toLowerCase() === 'iva' &&
          Number(t.amount ?? 0) > 0,
      ),
    );
    if (!chargesVat) return;

    let fiscalData: any = null;
    try {
      fiscalData = await this.settingsService.getFiscalData();
    } catch {
      // fiscal_data no resoluble ⇒ indeterminado ⇒ responsable.
      return;
    }
    assertCanChargeVat(fiscalData, 'sale');
  }

  constructor(
    private readonly prisma: EcommercePrismaService,
    private readonly store_prisma: StorePrismaService,
    private readonly cart_service: CartService,
    private readonly taxes_service: TaxesService,
    private readonly eventEmitter: EventEmitter2,
    private readonly settingsService: SettingsService,
    private readonly stockLevelManager: StockLevelManager,
    private readonly stockValidatorService: StockValidatorService,
    private readonly priceResolverService: PriceResolverService,
    // Misma aritmética de precio que vitrina y carrito. El checkout toma de
    // `resolveLine` la escala NETA (`net_unit_price`) y arma el impuesto por su
    // propio camino (`taxes_service.calculateProductTaxes`).
    private readonly storefrontPrice: StorefrontPriceService,
    private readonly wompiClientFactory: WompiClientFactory,
    private readonly wompiProcessor: WompiProcessor,
    private readonly paymentEncryption: PaymentEncryptionService,
    private readonly reservationsService: ReservationsService,
    private readonly webhookHandler: WebhookHandlerService,
    // QUI-728 — valida y resuelve la cuenta bancaria destino de un
    // `bank_transfer` / `voucher` antes de persistir el pago.
    private readonly paymentGateway: PaymentGatewayService,
    private readonly invoiceDataRequestsService: InvoiceDataRequestsService,
    private readonly invoicingService: InvoicingService,
    private readonly operatingScopeService: OperatingScopeService,
    private readonly fiscalStatusService: FiscalStatusService,
    private readonly s3Service: S3Service,
    private readonly s3PathHelper: S3PathHelper,
    private readonly customersService: CustomersService,
    private readonly promotionEngine: PromotionEngineService,
    private readonly couponsService: CouponsService,
    private readonly menuAvailabilityChecker: MenuAvailabilityCheckerService,
    // A.4 CP-facturacion-fixes: Idempotency-Key store (same module, no cycle).
    private readonly checkoutIdempotency: CheckoutIdempotencyService,
    // Impuesto opcional por tarifa de envío: copia congelada en la orden.
    // `@Optional()` para no romper los TestingModule existentes; sin él (sólo
    // en specs) el envío sale sin impuesto.
    @Optional() private readonly shippingTaxService?: ShippingTaxService,
    // Cobro por distancia: mismo resolver del cotizador, recalculado en
    // servidor al confirmar. `@Optional()` por el mismo motivo; sin él el
    // envío sale a precio de zona.
    @Optional() private readonly shippingDistance?: ShippingDistanceService,
    // Alcance de dirección (un solo municipio). `@Optional()` por el mismo
    // motivo; sin él devuelve "sin alcance fijo".
    @Optional()
    private readonly shippingCalculator?: ShippingCalculatorService,
    // Pedidos programados. `@Optional()` por el mismo motivo; sin él un
    // `schedule` en el payload se rechaza con SCHED_DISABLED.
    @Optional()
    private readonly scheduledOrdersService?: ScheduledOrdersService,
    // Adiciones de producto. `@Optional()` por el mismo motivo.
    @Optional()
    private readonly optionPricingService?: OptionPricingService,
    // Cotización de alquiler por estación. `@Optional()` por el mismo motivo.
    @Optional()
    private readonly rentalQuote?: RentalQuoteService,
    // Modo Plan: grupo, salida y precio del paquete de una línea del carrito. `@Optional()` por el mismo motivo.
    @Optional()
    private readonly servicePlans?: ServicePlansService,
    // QUI-1363: reparte la reserva con sobreventa igual que la caja. `@Optional()`
    // por el mismo motivo; sin él reserva todo en la bodega por defecto.
    @Optional()
    private readonly sellableStockAllocator?: SellableStockAllocator,
    // QUI-1406: cierra el pedido que quedó esperando a Addi. `@Optional()` por el mismo motivo.
    @Optional()
    private readonly addiPayments?: AddiPaymentsService,
    // QUI-1492: la tarjeta de fidelidad de un invitado. `@Optional()` por el mismo motivo.
    @Optional()
    private readonly loyaltyCards?: LoyaltyCardsService,
  ) {}

  /**
   * QUI-1406: con Addi el carrito se conserva hasta que apruebe, así que otro pedido del
   * mismo cliente es la misma compra: el que esperaba a Addi se cierra. Un invitado no
   * tiene identidad comprobada; el suyo lo cierra su navegador, con la llave del pedido.
   */
  private async closeOrdersWaitingAddi(customerId: number): Promise<void> {
    const storeId = RequestContextService.getStoreId();
    if (storeId) await this.addiPayments?.closeWaitingOrders(storeId, customerId);
  }

  /**
   * QUI-1060 modo Plan: a plan line is priced by the server, never by the cart. Each unit of the
   * line needs its own booking in the request (date, group and departure); every booking is resolved
   * with the same function the reservations panel uses. Units with different totals are rejected:
   * one cart line has one price.
   */
  private async resolveCheckoutPlanLine(
    product: Parameters<ServicePlansService['resolveBooking']>[0] & { name: string },
    item: { product_variant_id?: number | null; product_variant?: PlanVariantFields | null; quantity: unknown },
    bookings: Array<{ product_id: number; product_variant_id?: number | null; date: string; pax_adults?: number; pax_children?: number; departure_id?: number }> | undefined,
    seatsByDeparture: Map<number, { productId: number; pax: number }>,
  ): Promise<PlanBookingResolution> {
    if (!this.servicePlans) {
      throw new VendixHttpException(ErrorCodes.SERVICE_PLAN_001, 'No se pudo validar el plan de este servicio.');
    }
    const matching = (bookings ?? []).filter(
      (b) => b.product_id === product.id && (b.product_variant_id ?? null) === (item.product_variant_id ?? null),
    );
    if (matching.length !== Number(item.quantity)) {
      throw new VendixHttpException(
        ErrorCodes.SERVICE_BOOKING_001,
        'Cada plan del carrito requiere su reserva (fecha y personas) antes del pago.',
      );
    }
    const resolutions = await Promise.all(
      matching.map((b) =>
        this.servicePlans!.resolveBooking(product, {
          date: b.date,
          departure_id: b.departure_id ?? null,
          // No group sent: the minimum of the plan (or one adult).
          pax_adults: b.pax_adults ?? product.plan_min_pax ?? null,
          pax_children: b.pax_children ?? null,
          // The plan sells at what the product would without plans: the chosen variant's price.
          variant: item.product_variant ?? null,
        }),
      ),
    );
    if (resolutions.some((r) => r.price !== resolutions[0].price)) {
      throw new VendixHttpException(
        ErrorCodes.SERVICE_BOOKING_001,
        'Cada plan con un grupo distinto se compra por separado.',
      );
    }
    // The order is charged before the bookings take their seats: every group that goes on the
    // same event is added up over ALL the cart lines (r2 P3-3) and checked once by
    // `assertCheckoutPlanSeats` before the order exists.
    for (const r of resolutions) {
      if (r.departureId == null) continue;
      const acc = seatsByDeparture.get(r.departureId) ?? { productId: product.id, pax: 0 };
      acc.pax += r.totalPax;
      seatsByDeparture.set(r.departureId, acc);
    }
    return resolutions[0];
  }

  /** Seats of every plan event in the cart, summed over all its lines (r2 P3-3). */
  private async assertCheckoutPlanSeats(seatsByDeparture: Map<number, { productId: number; pax: number }>): Promise<void> {
    for (const [departureId, { productId, pax }] of seatsByDeparture) {
      await this.servicePlans!.assertDepartureSeats(productId, departureId, pax);
    }
  }

  /**
   * Station rental priced by time: when the product is `station_rate`, the
   * line price is the server-side quote for the submitted booking slot (never
   * the catalog "from" price). Any other product keeps the resolved price.
   * Returns the chosen station so the booking is created on the quoted one.
   */
  private async applyRentalQuote<T extends { net_unit_price: number; gross_unit_price: number; compare_at_price: number | null }>(
    product: { id: number; rental_pricing_mode?: string | null; requires_station?: boolean | null } | null,
    variantId: number | null | undefined,
    bookings: Array<{ product_id: number; product_variant_id?: number | null; station_id?: number | null; date: string; start_time: string }> | undefined,
    line: T,
  ): Promise<T & { rental_tax_rows?: FullTaxRow[] }> {
    if (!this.rentalQuote || !product || product.rental_pricing_mode !== 'station_rate') return line;
    const booking = (bookings ?? []).find(
      (b) => b.product_id === product.id && (b.product_variant_id ?? null) === (variantId ?? null),
    );
    const date = /^(\d{4})-(\d{2})-(\d{2})$/.exec(booking?.date ?? '');
    const time = /^(\d{2}):(\d{2})/.exec(booking?.start_time ?? '');
    if (!booking || !date || !time) return line;
    const stationId = await this.resolveRentalStationId(product.id, booking.station_id);
    if (!stationId) return line;
    const storeId = RequestContextService.getContext()?.store_id;
    const tz = storeId ? await resolveStoreTimezone(this.store_prisma, storeId) : 'America/Bogota';
    const quote = await this.rentalQuote.quote({
      productId: product.id,
      variantId: variantId ?? null,
      stationId,
      startAt: zonedWallClockToUtc(Number(date[1]), Number(date[2]), Number(date[3]), Number(time[1]), Number(time[2]), 0, 0, tz),
    });
    if (quote.pricing_mode !== 'station_rate') return line;
    // The quote is the gross of the line taxed with the STATION's rows (POS rule). The line is priced at the
    // published amount and taxed with those rows, so its total is exactly the quote; the product's own taxes
    // never apply to a station rental (they would tax the quote a second time).
    return {
      ...line,
      net_unit_price: quote.published_amount ?? quote.amount,
      gross_unit_price: quote.amount,
      compare_at_price: null,
      ...(quote.tax_rows ? { rental_tax_rows: quote.tax_rows } : {}),
    };
  }

  /** Submitted station, or the first active station that offers the product. */
  private async resolveRentalStationId(productId: number, submitted?: number | null): Promise<number | null> {
    if (submitted) return submitted;
    const station = await this.store_prisma.service_stations.findFirst({
      where: {
        status: 'active',
        service_station_services_station_fkey: { some: { product_id: productId } },
      },
      orderBy: { id: 'asc' },
      select: { id: true },
    });
    return station?.id ?? null;
  }

  /**
   * Copia del impuesto del envío para una orden cuyo costo salió de la tarifa
   * `rate_id` (checkout y WhatsApp). Sin tarifa o sin servicio ⇒ vacía. Nunca
   * lanza (ver `ShippingTaxService.snapshotForRate`).
   */
  private async resolveCheckoutShippingTax(
    rate_id: number | null,
    shipping_cost: number,
    store_id: number | null | undefined,
  ): Promise<ShippingTaxSnapshot> {
    if (!rate_id || !store_id || !this.shippingTaxService) {
      return { ...EMPTY_SHIPPING_TAX };
    }
    return this.shippingTaxService.snapshotForRate(null, rate_id, shipping_cost, {
      store_id,
    });
  }

  /** Same shape check as the online-payment guest booking (guest-booking.service.ts). */
  private static readonly GUEST_BOOKING_EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

  /**
   * 409 codes that mean "someone else just took this slot/seat" while creating
   * a scheduled booking. A plain ConflictException (no code) is the slot
   * validator's "horario no disponible" and counts too.
   */
  private static readonly TAKEN_BOOKING_CODES = new Set<string>([
    'SERVICE_PLAN_007',
    'SERVICE_PLAN_008',
    'STATION_002',
    'STATION_003',
    'STATION_008',
    'STATION_011',
    'SERVICE_BOOKING_001',
    'SCHED_SLOT_FULL',
    'POS_BOOKING_SLOT_TAKEN',
  ]);

  /**
   * S1: a slot/seat conflict while creating a scheduled booking becomes one
   * customer-facing 409 (CHECKOUT_BOOKING_TAKEN_001); the original code stays
   * in `details`. Any other error (including other 409s such as outside
   * opening hours) is returned unchanged.
   */
  private static toCheckoutBookingError(error: unknown): unknown {
    if (!(error instanceof HttpException) || error.getStatus() !== 409) {
      return error;
    }
    const response = error.getResponse();
    const body =
      typeof response === 'object' && response !== null
        ? (response as { error_code?: unknown; message?: unknown })
        : { message: response };
    if (
      typeof body.error_code === 'string' &&
      !CheckoutService.TAKEN_BOOKING_CODES.has(body.error_code)
    ) {
      return error;
    }
    return new VendixHttpException(
      ErrorCodes.CHECKOUT_BOOKING_TAKEN_001,
      undefined,
      {
        original_error_code:
          typeof body.error_code === 'string' ? body.error_code : null,
        original_message:
          typeof body.message === 'string' ? body.message : null,
      },
    );
  }

  /**
   * #1512 r1 P2-2 — `reserveStock` rejected a line after the order, its pending
   * payment and the linked bookings exist: the checkout is undone like the
   * other post-order failures (order and payment cancelled, stock reserved for
   * earlier lines and the booked slots released). Best effort: the business
   * error the customer sees is the one rethrown by the caller.
   */
  private async compensateStockFailure(
    order: { id: number; store_id: number; coupon_id?: number | null },
    bookingIds: number[],
    paymentId: number | null,
    scheduled: boolean,
  ): Promise<void> {
    const reason = 'Inventario no disponible';
    const steps: Array<[string, () => Promise<unknown>]> = [
      ['order', () => this.cancelUnfinishedOrder(order)],
      ['payment', async () => paymentId != null && this.prisma.payments.updateMany({
        where: { id: paymentId, order_id: order.id, state: 'pending' },
        data: { state: 'cancelled', updated_at: new Date() },
      })],
      ['stock', () => this.stockLevelManager.releaseReservationsByReference('order', order.id, 'cancelled')],
      ['bookings', () => this.cancelCheckoutBookings(bookingIds)],
      ['schedule', async () => scheduled && this.scheduledOrdersService?.cancelForOrder(order.id, reason)],
    ];
    for (const [name, step] of steps) {
      try {
        await step();
      } catch (error) {
        this.logger.error(`Checkout order ${order.id}: ${name} not compensated after a stock failure: ${error instanceof Error ? error.message : 'unknown error'}`);
      }
    }
    // QUI-995: production orders of the cancelled sale are released too.
    await requestProductionSaleSync(
      this.eventEmitter as any,
      this.logger,
      { order_id: order.id, store_id: order.store_id, disposition: 'release', reason },
      PRODUCTION_SALE_CANCELLED_EVENT,
    );
  }

  /** Un pedido que el propio checkout no pudo terminar. Si tenía un premio, vuelve a su dueño. */
  private async cancelUnfinishedOrder(order: {
    id: number;
    store_id: number;
    /** El checkout solo lo guarda cuando es un premio (`takeRewardInTx`). */
    coupon_id?: number | null;
  }): Promise<void> {
    const cancel = (db: Pick<EcommercePrismaService, 'orders'>) =>
      db.orders.updateMany({
        where: { id: order.id, store_id: order.store_id },
        data: { state: 'cancelled', updated_at: new Date() },
      });
    if (order.coupon_id == null) {
      await cancel(this.prisma);
      return;
    }
    await this.prisma.$transaction(async (tx: CheckoutOrderTx) => {
      await cancel(tx);
      await releaseLoyaltyRewardInTx(tx as unknown as LoyaltyTx, { order_id: order.id });
    });
  }

  /**
   * QUI-1492 — el premio se aparta en la MISMA transacción que crea el pedido: de dos
   * compras con el mismo premio, la segunda no deja pedido ni pago. En $0 no hay dinero
   * que esperar y queda usado.
   */
  private async takeRewardInTx(
    tx: CheckoutOrderTx,
    order: { id: number },
    coupon: CheckoutCoupon | null,
    customerId: number | null,
    grandTotal: number,
  ): Promise<void> {
    if (!coupon?.reward_code) return;
    const db = tx as unknown as LoyaltyTx;
    // Antes de apartarlo: al hacerlo, `claimLoyaltyRewardInTx` cuenta este uso.
    await db.coupon_uses.create({
      data: {
        coupon_id: coupon.coupon_id,
        order_id: order.id,
        customer_id: customerId,
        discount_applied: coupon.discount_amount,
      },
    });
    await claimLoyaltyRewardInTx(db, {
      coupon_id: coupon.coupon_id,
      order_id: order.id,
      discount_gross: coupon.discount_amount,
      settled: grandTotal <= 0,
    });
  }

  /**
   * QUI-1492 — quién compra, para usar SU premio: quien entró con su cuenta, o el dueño
   * de una tarjeta ya confirmada en la caja.
   */
  private async rewardBuyer(loyaltyCard?: string): Promise<number | null> {
    const userId = RequestContextService.getUserId();
    if (userId) return userId;
    const storeId = RequestContextService.getStoreId();
    if (!loyaltyCard || !storeId) return null;
    return (await this.loyaltyCards?.onlineBuyer(loyaltyCard, storeId)) ?? null;
  }

  /** Lo que un premio necesita saber de una compra cuyas líneas ya tienen impuesto. */
  private rewardSaleOf(
    lines: ReadonlyArray<{ total_net: number; total_tax: number }>,
    customerId: number | null,
    loyaltyCard?: string,
  ): CheckoutRewardSale {
    return {
      // El pedido queda a nombre de `customerId`: tiene que ser la misma persona.
      buyer: async () => {
        const buyer = await this.rewardBuyer(loyaltyCard);
        return buyer === customerId ? buyer : null;
      },
      gross: () => lines.map((line) => this.roundMoney(line.total_net + line.total_tax)),
    };
  }

  private async cancelCheckoutBookings(bookingIds: number[]): Promise<void> {
    for (const bookingId of bookingIds) {
      try {
        await this.reservationsService.cancel(bookingId);
      } catch (error) {
        this.logger.error(`Could not release booking ${bookingId} during checkout compensation: ${error instanceof Error ? error.message : 'unknown error'}`);
      }
    }
  }

  /**
   * Paso 14 — precio de tarifa por tipo, misma selección del cotizador
   * (`shipping-calculator.service.ts`): `free` ⇒ 0; `weight_based` ⇒ base +
   * `per_unit_cost` × peso del carrito; resto ⇒ base. La compra mínima y
   * máxima se revisa aparte (`assertPurchaseInRange`).
   */
  private static selectRatePriceByType(
    rate: {
      type?: shipping_rate_type_enum | string | null;
      base_cost?: unknown;
      per_unit_cost?: unknown;
    },
    cart_weight_kg: number,
  ): number {
    if (rate.type === shipping_rate_type_enum.free) return 0;
    const base = Number(rate.base_cost ?? 0);
    if (rate.type === shipping_rate_type_enum.weight_based) {
      const per_unit = Number(rate.per_unit_cost ?? 0);
      const weight = Number.isFinite(cart_weight_kg) ? cart_weight_kg : 0;
      return base + (Number.isFinite(per_unit) ? per_unit : 0) * weight;
    }
    return base;
  }

  /**
   * Compra mínima y máxima de las tarifas «Por precio» y «Gratis», la misma
   * regla del cotizador (`isInRange` sobre el bruto de productos): entre cotizar
   * y confirmar pudo cambiar el rango o el carrito.
   *
   * - Tolera menos de $1: el servidor arma el bruto redondeando base e impuesto
   *   por línea y no puede rechazar una compra que cumple justo.
   * - El retiro queda por fuera: el cotizador lo ofrece como respaldo sin mirar
   *   el rango.
   */
  private static assertPurchaseInRange(
    rate: {
      type?: shipping_rate_type_enum | string | null;
      min_val?: unknown;
      max_val?: unknown;
      shipping_method?: { type?: unknown } | null;
    },
    products_gross: number,
  ): void {
    if (
      (rate.type !== shipping_rate_type_enum.price_based &&
        rate.type !== shipping_rate_type_enum.free) ||
      rate.shipping_method?.type === 'pickup'
    ) {
      return;
    }
    const min = Number(rate.min_val ?? 0);
    const max = Number(rate.max_val ?? 0);
    if (min - products_gross >= 1 || (max > 0 && products_gross - max >= 1)) {
      throw new VendixHttpException(
        ErrorCodes.ECOM_CHECKOUT_003,
        'Tu compra ya no cumple el monto de la tarifa de envío seleccionada; vuelve a cotizar el envío',
        { products_gross },
      );
    }
  }

  /**
   * QUI-1373 — el comprador confirma el envío que vio. Si la tienda cambió el
   * costo, el envío gratis o el precio por kilómetro mientras pagaba, no se
   * crea la orden: se devuelve el envío vigente para que lo revise.
   *
   * - Sin `quoted` (cliente viejo) no se compara: rige el valor del servidor.
   * - Un centavo es redondeo, no un cambio.
   * - Aplica también a las reservas: se cobran a un precio que el cotizador no
   *   conoce, y por eso no se devuelve `products_gross` para recotizarlas.
   */
  private static assertQuotedShippingCost(
    quoted: number | null | undefined,
    charged: number,
    shipping_rate_id: number,
    products_gross?: number,
  ): void {
    if (quoted == null || !differsByAtLeastCents(quoted, charged, 2)) return;
    throw new VendixHttpException(
      ErrorCodes.ECOM_CHECKOUT_003,
      'El costo del envío cambió. Revisa el nuevo valor antes de confirmar.',
      {
        shipping_rate_id,
        shipping_cost: charged,
        ...(products_gross != null ? { products_gross } : {}),
      },
    );
  }

  /**
   * Paso 14 — umbral de envío gratis, misma regla del cotizador: umbral
   * alcanzado por el bruto de productos ⇒ 0. `null` = sin umbral; negativo
   * legacy = sin gratis. El bruto aquí es el tarifado en servidor
   * (subtotal + impuesto), no el estimado del storefront.
   */
  private static applyFreeShippingThreshold(
    rate: { free_shipping_threshold?: unknown },
    price: number,
    products_gross: number,
  ): number {
    const threshold = rate.free_shipping_threshold;
    if (threshold == null) return price;
    const limit = Number(threshold);
    if (!Number.isFinite(limit) || limit < 0) return price;
    return products_gross >= limit ? 0 : price;
  }

  /**
   * Adiciones de una línea del checkout. La línea armada desde `dto.items`
   * (invitado) trae sus `option_ids` y la del carrito de backend las tiene
   * guardadas. Un cliente sin actualizar solo las manda en `dto.items`: se
   * toman de ahí si la línea es inequívoca (ver `dtoItemForLine`). Sin servicio (specs) → sin efecto. Programar
   * día y hora es decisión del cliente: las adiciones no lo exigen (QUI-1277).
   * La línea del carrito guardado siempre trae su lista (vacía si no eligió),
   * así que los grupos obligatorios se le exigen; un pedido programado
   * (`scheduled`) los exige como siempre.
   */
  private async resolveCheckoutLineOptions(
    item: { product_id: number; product_variant_id?: number | null; applied_price_tier_id?: number | null; quantity: number; option_ids?: number[] },
    dto_items: Array<{ product_id: number; product_variant_id?: number | null; price_tier_id?: number | null; option_ids?: number[] }> | undefined,
    cart_items: ReadonlyArray<object>,
    scheduled = false,
  ): Promise<ResolvedOptions> {
    const option_ids = item.option_ids?.length
      ? item.option_ids
      : (CheckoutService.dtoItemForLine(item, cart_items, dto_items)?.option_ids ?? item.option_ids);
    const store_id = RequestContextService.getStoreId();
    if (!this.optionPricingService || !store_id) {
      if (option_ids?.length) throw new VendixHttpException(ErrorCodes.OPT_DISABLED);
      return { unit_price_delta: new Prisma.Decimal(0), snapshots: [] };
    }
    // QUI-1005: tienda en línea → respeta «Permitir adiciones en la tienda en línea».
    return this.optionPricingService.resolve(store_id, item.product_id, option_ids, Number(item.quantity) || 1, {
      channel: 'ecommerce',
      scheduled,
    });
  }

  /**
   * Ítem de `dto.items` que corresponde a una línea del carrito: mismo
   * producto + variante + presentación + adiciones. Si las adiciones no
   * coinciden, solo se acepta cuando no hay duda posible: una única línea y un
   * único ítem de ese producto (cliente que aún no guarda las adiciones en el
   * carrito). Con dos candidatos, adivinar cobraría las adiciones de la otra.
   */
  private static dtoItemForLine<
    D extends {
      product_id: number;
      product_variant_id?: number | null;
      price_tier_id?: number | null;
      option_ids?: number[];
    },
  >(line: object, cart_items: ReadonlyArray<object>, dto_items?: D[]): D | undefined {
    const key = (i: any, tier: number | null | undefined) =>
      `${i.product_id}:${i.product_variant_id ?? ''}:${tier ?? ''}`;
    const options = (i: any) =>
      [...(i.option_ids ?? [])].sort((a: number, b: number) => a - b).join(',');
    const lineKey = key(line, (line as any).applied_price_tier_id);
    const candidates = (dto_items ?? []).filter(
      (d) => key(d, d.price_tier_id) === lineKey,
    );
    const exact = candidates.find((d) => options(d) === options(line));
    if (exact) return exact;
    const sameLines = cart_items.filter(
      (ci: any) => key(ci, ci.applied_price_tier_id) === lineKey,
    );
    return candidates.length === 1 && sameLines.length === 1
      ? candidates[0]
      : undefined;
  }

  /**
   * Usuario autenticado con carrito de backend: la nota que llega en
   * `dto.items` (emparejada con `dtoItemForLine`) manda
   * sobre la persistida en `cart_items.notes`, así funciona aunque el frontend
   * aún no haya sincronizado la nota. Sin coincidencia o sin nota en el DTO,
   * queda la del carrito. Solo toca `notes`; no cambia nada del cálculo.
   */
  private static applyDtoItemNotes<T extends object>(
    cart_items: T[],
    dto_items?: Array<{
      product_id: number;
      product_variant_id?: number | null;
      price_tier_id?: number | null;
      option_ids?: number[];
      notes?: string | null;
    }>,
  ): T[] {
    if (!dto_items?.some((d) => d.notes !== undefined)) return cart_items;
    return cart_items.map((ci) => {
      const match = CheckoutService.dtoItemForLine(
        ci,
        cart_items,
        dto_items.filter((d) => d.notes !== undefined),
      );
      return match
        ? ({ ...ci, notes: match.notes?.trim() || null } as T)
        : ci;
    });
  }

  /** Peso del carrito en kg (Σ peso unitario × cantidad, sin peso ⇒ 0). */
  private static cartWeightKg(
    cart_items: ReadonlyArray<{
      quantity?: unknown;
      product?: { weight?: unknown } | null;
    }>,
  ): number {
    return cart_items.reduce((sum, item) => {
      const unit = Number(item?.product?.weight ?? 0);
      const qty = Number(item?.quantity ?? 0);
      return (
        sum +
        (Number.isFinite(unit) && Number.isFinite(qty) && unit > 0 && qty > 0
          ? unit * qty
          : 0)
      );
    }, 0);
  }

  /**
   * QUI-1373 — una tarifa conserva su id al moverla de zona: al confirmar se
   * exige que su zona siga activa y cubra la dirección, con la MISMA regla del
   * cotizador (`resolveMatchingZones`). El retiro en tienda no depende de la
   * cobertura. Las direcciones viejas guardadas con el ID del catálogo en vez
   * del nombre no se pueden comparar (la tienda en línea las traduce al
   * cotizar): no se rechazan por eso.
   */
  private async assertRateCoversAddress(
    rate: {
      shipping_zone_id: number;
      shipping_method?: { type?: unknown } | null;
      shipping_zone?: { is_active?: boolean | null } | null;
    },
    store_id: number | undefined,
    address: AddressDTO | null,
  ): Promise<void> {
    if (rate.shipping_method?.type === 'pickup') return;

    let covered = rate.shipping_zone?.is_active !== false;
    if (
      covered &&
      store_id &&
      this.shippingCalculator &&
      address?.country_code &&
      isUsableGeoName(address.city) &&
      (!address.state_province || isUsableGeoName(address.state_province))
    ) {
      const zones = await this.shippingCalculator.resolveMatchingZones(
        store_id,
        address,
      );
      covered = zones.some((zone) => zone.id === rate.shipping_zone_id);
    }
    if (!covered) {
      throw new VendixHttpException(
        ErrorCodes.ECOM_CHECKOUT_003,
        'La tarifa de envío seleccionada ya no cubre tu dirección; vuelve a cotizar el envío',
      );
    }
  }

  /**
   * Paso 14 — bruto de la tarifa con el cálculo único (`chargeForRate`):
   * incluido ⇒ precio; agregado ⇒ base + impuesto. Sin servicio (solo
   * specs) o sin `chargeForRate` (dobles viejos) ⇒ el precio es el bruto y
   * el modo queda null. Precio 0 ⇒ 0 sin impuesto, sin leer la tarifa.
   * Nunca lanza por el impuesto.
   */
  private async chargeCheckoutRate(
    rate_id: number | null,
    rate_price: number,
    store_id: number | null | undefined,
  ): Promise<{ gross: number; is_inclusive: boolean | null }> {
    const passthrough = {
      gross: rate_price,
      is_inclusive: null as boolean | null,
    };
    if (!rate_id || !store_id || !this.shippingTaxService) return passthrough;
    if (typeof this.shippingTaxService.chargeForRate !== 'function') {
      return passthrough;
    }
    if (!(rate_price > 0)) return { gross: 0, is_inclusive: null };
    const charge = await this.shippingTaxService.chargeForRate(
      null,
      rate_id,
      rate_price,
      { store_id },
    );
    return {
      gross: charge.gross,
      is_inclusive: charge.applies ? charge.reason === 'inclusive' : null,
    };
  }

  /**
   * Recalcula el costo de envío por distancia al confirmar, con el mismo
   * resolver del cotizador (`ShippingDistanceService`) y las coords de la
   * dirección final. Sin método-distancia/escala, sin ORIGEN del método, o
   * con el motor de ruteo caído/lanzando, rige el precio de zona (con un
   * warn estructurado — ver abajo): eso es infraestructura, no la dirección
   * del comprador. Si la distancia cae fuera de todos los rangos
   * (`matchTier`, SIN tolerancia de borde) la selección ya no es válida (el
   * cotizador nunca la habría ofrecido) y el checkout se rechaza con 400
   * `ECOM_CHECKOUT_003` — rechazo estricto, deliberado: no hay margen de
   * tolerancia por diseño de negocio, así que un comprador justo en el
   * borde de un tramo (o fuera de él) debe volver a cotizar en vez de
   * recibir una tarifa que el cotizador nunca ofreció.
   *
   * Cambio de negocio (2026-09-27): sin coords del comprador Y sin poder
   * geocodificar su dirección (`resolveBuyerCoords` devuelve `null` — sin
   * `address_line1`, país no-CO, o el geocoder no resuelve), el checkout
   * TAMBIÉN se rechaza con el mismo 400 `ECOM_CHECKOUT_003` (antes
   * degradaba a zona) — sin saber dónde está el comprador no hay forma
   * honesta de cobrar por distancia, y el cotizador ya excluyó esa tarifa
   * de las opciones (`ShippingCalculatorService.applyDistancePrice`), así
   * que el frontend nunca debió ofrecerla.
   *
   * `toCoords` (origen y destino) es el MISMO helper que usa el cotizador
   * (`ShippingCalculatorService.resolveQuoteDistances`): redondea a 6
   * decimales antes de armar el string de ruteo, así que un comprador que
   * confirma la MISMA dirección que cotizó cae en la misma llave de caché de
   * `RoutingService` y mide la misma distancia — eso reduce el ruido de
   * redondeo Decimal(10,8) del snapshot vs. el float de la cotización, o de
   * un proveedor de ruteo distinto entre ambas llamadas, pero no reemplaza
   * el rechazo estricto: fuera de rango es fuera de rango.
   *
   * Sin coords en el snapshot, se intenta `ShippingDistanceService.
   * resolveBuyerCoords` con los MISMOS campos y el MISMO bias (origen del
   * método) que usa el cotizador (`resolveQuoteDistances`) — el `forward`
   * cachea por dirección normalizada, así que esta llamada es un HIT del
   * mismo resultado que ya vio la cotización. Cuando el geocode resuelve, el
   * punto se escribe de vuelta en `address_snapshot.latitude/longitude`
   * (mismo objeto que luego persiste `orders.shipping_address_snapshot`),
   * así la orden queda con coords aunque el comprador nunca las haya
   * mandado.
   */
  private async resolveConfirmShippingCost(
    rate: {
      type?: shipping_rate_type_enum | string | null;
      distance_tiers?: unknown;
      shipping_method_id?: number;
      shipping_method?: {
        distance_pricing_enabled?: boolean | null;
        origin_latitude?: unknown;
        origin_longitude?: unknown;
      } | null;
    },
    address_snapshot: {
      address_line1?: unknown;
      city?: unknown;
      state_province?: unknown;
      country_code?: unknown;
      latitude?: unknown;
      longitude?: unknown;
    } | null,
    zone_cost: number,
  ): Promise<number> {
    // Release-853 paso 11 — tarifa `free` cobra 0 al confirmar, con o sin
    // escala (misma regla del cotizador: `shipping-calculator.service.ts`).
    if (rate.type === shipping_rate_type_enum.free) return 0;
    const distance = this.shippingDistance;
    const method = rate.shipping_method;
    if (!distance || !method?.distance_pricing_enabled) return zone_cost;
    const tiers = ShippingDistanceService.parseTiers(rate.distance_tiers);
    if (!tiers) return zone_cost;

    const logCtx = {
      store_id: RequestContextService.getStoreId() ?? null,
      shipping_method_id: rate.shipping_method_id ?? null,
    };
    const origin = ShippingDistanceService.toCoords(
      method.origin_latitude,
      method.origin_longitude,
      'confirm:origin',
    );
    if (!origin) {
      this.logger.warn({
        event: 'checkout.shipping_distance_unavailable',
        ...logCtx,
        reason: 'origin_coords_missing',
      });
      return zone_cost;
    }

    let buyer = ShippingDistanceService.toCoords(
      address_snapshot?.latitude,
      address_snapshot?.longitude,
      'confirm:buyer',
    );
    if (!buyer) {
      const resolved = await distance.resolveBuyerCoords(
        {
          address_line1: address_snapshot?.address_line1 as
            | string
            | undefined,
          city: address_snapshot?.city as string | undefined,
          state_province: address_snapshot?.state_province as
            | string
            | undefined,
          country_code: address_snapshot?.country_code as string | undefined,
          latitude: address_snapshot?.latitude,
          longitude: address_snapshot?.longitude,
        },
        { lat: origin.latitude, lng: origin.longitude },
      );
      if (resolved) {
        buyer = { latitude: resolved.latitude, longitude: resolved.longitude };
        // Persistencia trivial: `address_snapshot` es el MISMO objeto que
        // luego se escribe tal cual como `orders.shipping_address_snapshot`
        // (ver los `prisma.orders.create` de checkout/whatsapp checkout más
        // abajo). Solo se escribe cuando el punto vino del geocode — un pin
        // de cliente ya está en el snapshot y no hace falta tocarlo.
        if (address_snapshot && resolved.source === 'geocoded') {
          (
            address_snapshot as { latitude?: unknown; longitude?: unknown }
          ).latitude = resolved.latitude;
          (
            address_snapshot as { latitude?: unknown; longitude?: unknown }
          ).longitude = resolved.longitude;
        }
      }
    }
    if (!buyer) {
      // Cambio de negocio 2026-09-27: ya NO degrada a zona — sin coords del
      // comprador y sin poder geocodificar su dirección, no hay forma
      // honesta de medir el envío por distancia, así que se rechaza igual
      // que "fuera de todos los tramos" (mismo ECOM_CHECKOUT_003, reason
      // distinto en el warn para que siga siendo diagnosticable). El origen
      // faltante y el motor de ruteo caído SÍ siguen degradando a zona más
      // abajo — eso es infraestructura, no la dirección del comprador.
      this.logger.warn({
        event: 'checkout.shipping_distance_unavailable',
        ...logCtx,
        reason: 'buyer_geocode_failed',
      });
      throw new VendixHttpException(
        ErrorCodes.ECOM_CHECKOUT_003,
        'No pudimos ubicar la dirección de entrega. Marca la ubicación en el mapa para calcular el envío.',
      );
    }
    let distanceKm: number | null;
    try {
      distanceKm = await distance.resolveDistanceKm(origin, buyer);
    } catch {
      this.logger.warn({
        event: 'checkout.shipping_distance_unavailable',
        ...logCtx,
        reason: 'routing_exception',
      });
      return zone_cost;
    }
    if (distanceKm == null) {
      this.logger.warn({
        event: 'checkout.shipping_distance_unavailable',
        ...logCtx,
        reason: 'routing_failed',
      });
      return zone_cost;
    }
    const tier = ShippingDistanceService.matchTier(tiers, distanceKm);
    if (!tier) {
      throw new VendixHttpException(
        ErrorCodes.ECOM_CHECKOUT_003,
        'La tarifa de envío seleccionada ya no cubre la distancia a tu dirección; vuelve a cotizar el envío',
      );
    }
    return tier.price;
  }

  /**
   * Proyección de la copia del envío como «línea» para la compuerta F4 de
   * IVA: el IVA del envío también es IVA cobrado en la venta.
   */
  private static shippingTaxGuardLine(snapshot: ShippingTaxSnapshot): {
    item_taxes: Array<{ tax_type: string | null; amount: number }>;
  } {
    return {
      item_taxes: [
        {
          tax_type: snapshot.shipping_tax_type,
          amount: Number(snapshot.shipping_tax_amount || 0),
        },
      ],
    };
  }

  /**
   * MIME types accepted as payment receipts attached to checkout. Aligned with
   * the customer-facing copy in the modal (image or PDF).
   */
  private static readonly RECEIPT_ALLOWED_MIME_TYPES: readonly string[] = [
    'image/jpeg',
    'image/png',
    'image/webp',
    'application/pdf',
  ];

  /**
   * Firma la URL pre-firmada del logo de la cuenta. Devuelve `null` si el key
   * está ausente o si la firma falla (defensivo: no romper el listado si S3
   * se cae — el comprador sigue viendo nombre y número de cuenta).
   */
  private async signImageUrl(
    key: string | null | undefined,
  ): Promise<string | null> {
    if (!key) return null;
    try {
      return await this.s3Service.getPresignedUrl(key, 300);
    } catch {
      return null;
    }
  }

  /**
   * QUI-728 — lista las cuentas bancarias activas que la tienda del contexto
   * puede ofrecer al comprador en un método de pago. Se filtran por:
   *   - `organization_id` de la tienda del contexto (multi-tenant),
   *   - `status='active'`,
   *   - `store_id === null` (cuenta de la organización) o `=== storeId`
   *     (cuenta de la tienda).
   *
   * El catálogo NO son "todas las cuentas activas de la organización": el
   * comercio CURA por método cuáles ofrece, en
   * `store_payment_methods.custom_config.accounts` (shape QUI-728). El POS ya
   * lee esa lista (`payment-collector`), así que listar aquí todo lo activo
   * hacía que el comprador viera cuentas que el comercio no habilitó para ese
   * método y que las dos superficies mostraran catálogos distintos — con
   * `roku` eran 4 cuentas en la vitrina contra 2 en el POS.
   *
   * Se respeta además el ORDEN del `custom_config`, porque el checkout
   * selecciona la PRIMERA por defecto: ordenar por `bank_name` cambiaba en
   * silencio qué cuenta ve el cliente al abrir el modal.
   *
   * Devuelve solo lo necesario para el selector de cuenta del checkout: id,
   * name, bank_name, account_number, bre_b_key, image_url (pre-firmada). Nunca expone
   * balances ni configuración contable.
   *
   * Se lee por `EcommercePrismaService`, NO por `StorePrismaService`: el
   * contexto de la vitrina es anónimo y solo tiene `store_id`, así que un
   * modelo org-scoped como `bank_accounts` respondía
   * `403 organization context required` a todo comprador. El alcance por
   * organización y por tienda se aplica aquí, explícito en el `where`.
   */
  async getBankAccountsForMethod(
    methodId: number,
    storeId: number,
  ): Promise<
    Array<{
      id: number;
      name: string | null;
      bank_name: string;
      account_number: string;
      bre_b_key: string | null;
      image_url: string | null;
    }>
  > {
    const store = await this.prisma.stores.findUnique({
      where: { id: storeId },
      select: { organization_id: true },
    });
    if (!store) return [];

    const method = await this.prisma.store_payment_methods.findFirst({
      where: { id: methodId, store_id: storeId },
      select: {
        custom_config: true,
        system_payment_method: { select: { type: true } },
      },
    });
    if (!method) return [];

    // QUI-849: solo métodos de tipo 'bank_transfer' exponen cuentas bancarias.
    // Métodos como 'voucher' no usan cuentas y no deben heredar el fallback de la organización.
    if (method.system_payment_method?.type !== 'bank_transfer') {
      return [];
    }

    const configured = this.extractConfiguredBankAccountIds(
      method.custom_config,
    );

    // Lista curada presente pero sin ninguna FK resoluble (config legacy sin
    // migrar, o `accounts: []`): se devuelve vacío a propósito para que el
    // modal caiga a las `payment_instructions` que `buildPaymentInstructions`
    // sigue derivando del mismo `custom_config`.
    if (configured !== null && configured.length === 0) return [];

    const rows = await this.prisma.bank_accounts.findMany({
      where: {
        ...bankAccountAvailableInStoreWhere(storeId, store.organization_id),
        status: 'active',
        ...(configured !== null && { id: { in: configured } }),
      },
      orderBy: { bank_name: 'asc' },
      select: {
        id: true,
        name: true,
        bank_name: true,
        account_number: true,
        bre_b_key: true,
        image_s3_key: true,
      },
    });

    // Con lista curada manda el orden del admin; sin ella (tienda que nunca
    // migró al shape nuevo) se conserva el alfabético de siempre.
    const ordered =
      configured !== null
        ? configured
            .map((id) => rows.find((r) => r.id === id))
            .filter((r): r is (typeof rows)[number] => r != null)
        : rows;

    return Promise.all(
      ordered.map(async (r) => ({
        id: r.id,
        name: r.name,
        bank_name: r.bank_name,
        account_number: r.account_number,
        bre_b_key: r.bre_b_key,
        image_url: r.image_s3_key
          ? await this.signImageUrl(r.image_s3_key)
          : null,
      })),
    );
  }

  /**
   * Extrae los `bank_accounts.id` curados en `custom_config.accounts`,
   * aplanando las tres formas que conviven (las mismas que aplana el
   * `payment-collector` del POS):
   *   1. `{ bank_account_id }` — forma nueva con FK real.
   *   2. `{ id }` — la que escribe hoy el editor de settings.
   *   3. `{ legacy: { … } }` — migrada desde el shape de cuenta única; no
   *      tiene FK, así que no es seleccionable y se omite.
   *
   * Devuelve `null` cuando el método NO tiene la clave `accounts`: esa tienda
   * nunca se configuró con el shape nuevo y conserva el comportamiento previo
   * (todas las cuentas activas), en vez de quedarse sin ninguna.
   */
  private extractConfiguredBankAccountIds(
    customConfig: unknown,
  ): number[] | null {
    if (
      customConfig == null ||
      typeof customConfig !== 'object' ||
      Array.isArray(customConfig)
    ) {
      return null;
    }
    const raw = (customConfig as Record<string, unknown>)['accounts'];
    if (!Array.isArray(raw)) return null;

    const ids: number[] = [];
    for (const entry of raw) {
      if (entry == null || typeof entry !== 'object') continue;
      const e = entry as Record<string, unknown>;
      const nested =
        e['legacy'] != null && typeof e['legacy'] === 'object'
          ? (e['legacy'] as Record<string, unknown>)
          : {};
      const candidate =
        e['bank_account_id'] ?? e['id'] ?? nested['bank_account_id'] ?? nested['id'];
      const id = Number(candidate);
      if (Number.isInteger(id) && id > 0 && !ids.includes(id)) ids.push(id);
    }
    return ids;
  }

  /**
   * Returns whether the current ecommerce store has invoicing fiscal status
   * set to ACTIVE. Used by guest checkout to decide if the optional invoice
   * data section should be shown.
   *
   * Reads `store_settings.settings.fiscal_status.invoicing.state` for the
   * store resolved from the domain context. Requires store context (set by
   * DomainResolverMiddleware) but does not require authentication.
   */
  async getInvoicingEligibility(): Promise<{ invoicing_enabled: boolean }> {
    const store_id = RequestContextService.getStoreId();
    if (!store_id) {
      throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    }

    const state = await this.fiscalStatusService.getStoreInvoicingState(
      store_id,
    );
    return { invoicing_enabled: state === 'ACTIVE' };
  }

  /**
   * Alcance de la dirección de entrega del storefront: si la tienda envía a
   * domicilio a un único municipio, el checkout lo precarga y lo muestra como
   * chip. Delega en `ShippingCalculatorService.resolveAddressScope`.
   */
  async getAddressScope(): Promise<AddressScope> {
    const store_id = RequestContextService.getStoreId();
    if (!store_id) {
      throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    }
    if (!this.shippingCalculator) {
      return { single_municipality: null, postal_code_relevant: false };
    }
    return this.shippingCalculator.resolveAddressScope(store_id);
  }

  /**
   * CP-tienda-checkout-whatsapp (C.2): tipos de entrega expuestos por la
   * tienda, uno por `delivery_type` derivado (`pickup` / `home_delivery` /
   * `other`), con un método representativo por tipo. Sin precios ni zonas:
   * la cotización sigue viviendo en `POST /shipping/calculate`.
   *
   * Hotfix envío tarifa fija (2026-12-10): `requires_location` es true solo
   * si ALGÚN método activo de ese tipo cobra por distancia. Con false el
   * storefront cotiza con la dirección escrita, sin geocodificar ni pedir
   * punto en el mapa (la tarifa de zona no depende de coordenadas). Es un
   * booleano agregado de la propia tienda: no expone origen ni tramos.
   */
  async getDeliveryOptions(): Promise<
    Array<{
      method_id: number;
      method_name: string;
      delivery_type: 'pickup' | 'home_delivery' | 'other';
      requires_location: boolean;
    }>
  > {
    const store_id = RequestContextService.getStoreId();
    if (!store_id) {
      throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    }
    const methods = await this.store_prisma.shipping_methods.findMany({
      where: { store_id, is_active: true },
      select: {
        id: true,
        name: true,
        type: true,
        distance_pricing_enabled: true,
      },
      orderBy: { display_order: 'asc' },
    });
    const byType = new Map<
      string,
      {
        method_id: number;
        method_name: string;
        delivery_type: 'pickup' | 'home_delivery' | 'other';
        requires_location: boolean;
      }
    >();
    for (const m of methods) {
      const delivery_type = deriveDeliveryType(m.type);
      const uses_distance = m.distance_pricing_enabled === true;
      const existing = byType.get(delivery_type);
      if (existing) {
        if (uses_distance) existing.requires_location = true;
        continue;
      }
      byType.set(delivery_type, {
        method_id: m.id,
        method_name: m.name,
        delivery_type,
        requires_location: uses_distance,
      });
    }
    return [...byType.values()];
  }

  async getPaymentMethods(shippingMethodType?: string) {
    // Determine allowed processing modes based on shipping method type
    // - pickup: DIRECT + ONLINE (no ON_DELIVERY: the customer is already at
    //   the store).
    // - delivery methods (own_fleet, carrier, custom, third_party_provider):
    //   ALL enabled modes.
    // - no shipping_type: ALL modes (initial load before shipping is selected).
    //
    // PROHIBIDO exponer `cash` en la tienda en línea (ver ADR-2 del plan
    // CP-tienda-checkout-whatsapp): el efectivo es el método estándar de
    // caja/POS y habilitarlo allí NO debe filtrarlo al ecommerce. El filtro
    // es por `type === 'cash'`, nunca por `processing_mode`, para no ocultar
    // la wallet prepaga (`DIRECT`) ni la contra-entrega opt-in
    // (`cash_on_delivery`, `ON_DELIVERY`).
    let allowedModes: payment_processing_mode_enum[];

    if (shippingMethodType === 'pickup') {
      allowedModes = [
        payment_processing_mode_enum.DIRECT,
        payment_processing_mode_enum.ONLINE,
      ];
    } else if (shippingMethodType) {
      // Delivery methods: show all configured payment methods.
      allowedModes = [
        payment_processing_mode_enum.DIRECT,
        payment_processing_mode_enum.ONLINE,
        payment_processing_mode_enum.ON_DELIVERY,
      ];
    } else {
      // No shipping type specified - return all methods (initial load).
      allowedModes = [
        payment_processing_mode_enum.DIRECT,
        payment_processing_mode_enum.ONLINE,
        payment_processing_mode_enum.ON_DELIVERY,
      ];
    }

    // FIX QUI-467: wallet requires an authenticated customer. Hide it from
    // anonymous visitors (defense-in-depth — POST /checkout also rejects it).
    const isAuthenticated = !!RequestContextService.getUserId();
    const isPickup = shippingMethodType === 'pickup';

    // store_id se aplica automáticamente por EcommercePrismaService
    const methods = await this.prisma.store_payment_methods.findMany({
      // QUI-850: 'cash' only for pickup; wallet hidden from anonymous users.
      where: buildPaymentMethodsWhere({ allowedModes, isPickup, isAuthenticated }),
      include: {
        system_payment_method: true,
      },
      orderBy: { display_order: 'asc' },
    });

    return methods.map((m) => toPublicPaymentMethod(m));
  }

  private async getCheckoutSettings(): Promise<{
    require_registration: boolean;
    require_payment_receipt: boolean;
    whatsapp_checkout: boolean;
    whatsapp_number: string;
    allow_guest_booking: boolean;
  }> {
    const store_id = RequestContextService.getStoreId();
    if (!store_id) {
      throw new VendixHttpException(ErrorCodes.AUTH_CONTEXT_001);
    }

    const storeSettings = await this.store_prisma.store_settings.findUnique({
      where: { store_id },
      select: { settings: true },
    });
    const checkout =
      (storeSettings?.settings as any)?.ecommerce?.checkout || {};

    return {
      require_registration: !!checkout.require_registration,
      // Opt-in por tienda (default `false` ⇒ comprobante opcional).
      require_payment_receipt: !!checkout.require_payment_receipt,
      // pending_shipping_assignment: la tienda debe tener el checkout por
      // WhatsApp activo Y un número configurado para recibirlo.
      whatsapp_checkout: checkout.whatsapp_checkout === true,
      whatsapp_number:
        typeof checkout.whatsapp_number === 'string'
          ? checkout.whatsapp_number.trim()
          : '',
      // Opt-in (default off): visitors may book services with a schedule.
      allow_guest_booking: checkout.allow_guest_booking === true,
    };
  }

  private async assertGuestCheckoutAllowed(): Promise<void> {
    if (RequestContextService.getUserId()) return;

    const checkoutSettings = await this.getCheckoutSettings();
    if (checkoutSettings.require_registration) {
      throw new BadRequestException(
        'Debes iniciar sesión o registrarte para completar esta compra',
      );
    }
  }

  /**
   * Paso 1 (checkout-whatsapp-location-fallback): valida el flag
   * `pending_shipping_assignment`. El backend nunca confía en el frontend —
   * revalida todo el contrato aunque el frontend ya lo haya gateado en UI.
   */
  private async assertPendingShippingAssignmentAllowed(
    dto: CheckoutDto,
  ): Promise<void> {
    if (!dto.pending_shipping_assignment) return;

    if (
      dto.channel !== 'whatsapp' ||
      dto.shipping_method_id != null ||
      dto.shipping_rate_id != null
    ) {
      throw new VendixHttpException(
        ErrorCodes.ECOM_CHECKOUT_PENDING_SHIPPING_001,
      );
    }

    const checkoutSettings = await this.getCheckoutSettings();
    if (
      !checkoutSettings.whatsapp_checkout ||
      checkoutSettings.whatsapp_number.length === 0
    ) {
      throw new VendixHttpException(
        ErrorCodes.ECOM_CHECKOUT_PENDING_SHIPPING_001,
      );
    }
  }

  /**
   * QUI-1543: pedido sin forma de pago, para acordarla por WhatsApp. Solo vale
   * si la tienda recibe por WhatsApp y no tiene ninguna para esa entrega: así
   * nadie se salta el pago de una tienda que sí lo ofrece.
   */
  private async assertPaymentAgreementAllowed(
    dto: CheckoutDto,
    isPickup: boolean,
  ): Promise<void> {
    if (!dto.pending_payment_agreement) return;
    const { whatsapp_checkout, whatsapp_number } =
      await this.getCheckoutSettings();
    if (
      dto.channel !== 'whatsapp' ||
      dto.payment_method_id != null ||
      !whatsapp_checkout ||
      whatsapp_number.length === 0 ||
      (await this.getPaymentMethods(isPickup ? 'pickup' : 'delivery')).length > 0
    ) {
      throw new VendixHttpException(ErrorCodes.ECOM_CHECKOUT_002);
    }
  }

  /**
   * QUI-1217: the permissions the buyer marked at checkout. A signed-in buyer
   * or a guest whose customer was just created sets both ways; a guest that
   * matched an existing account can only withdraw permissions (a typed phone
   * or email must never opt someone else in). The checkout sends only the
   * permissions the buyer changed: an absent field leaves the saved value
   * untouched (a buyer who unsubscribed stays unsubscribed). Called after the
   * order is created.
   */
  private async recordCheckoutConsent(
    storeId: number | null | undefined,
    customerId: number | null,
    dto: { contact_consent?: boolean; smart_ads_consent?: boolean },
    who: { authenticated: boolean; created: boolean },
  ): Promise<void> {
    if (!storeId || !customerId) return;
    const trusted = who.authenticated || who.created;
    const keep = (value: boolean | undefined) =>
      value === undefined || (!trusted && value) ? undefined : value;
    try {
      await this.customersService.recordCustomerConsent(
        storeId,
        customerId,
        {
          contact_consent: keep(dto.contact_consent),
          smart_ads_consent: keep(dto.smart_ads_consent),
        },
        'checkout',
      );
    } catch (error) {
      // The order is already placed: a failed permission write must not turn
      // a successful purchase into an error for the buyer.
      this.logger.error(
        `Checkout consent for customer ${customerId} in store ${storeId} not recorded: ${error instanceof Error ? error.message : 'unknown error'}`,
      );
    }
  }

  private normalizeGuestCustomer(customer?: {
    first_name?: string | null;
    last_name?: string | null;
    email?: string | null;
    phone?: string | null;
    document_type?: string | null;
    document_number?: string | null;
    legal_name?: string | null;
    person_type?: 'NATURAL' | 'JURIDICA' | null;
  }) {
    if (!customer) return null;

    const normalized = {
      first_name: customer.first_name?.trim() || null,
      last_name: customer.last_name?.trim() || null,
      email: customer.email?.trim() || null,
      phone: customer.phone?.trim() || null,
      // QUI-1227: `identification_type_enum` is uppercase.
      document_type: customer.document_type?.trim().toUpperCase() || null,
      document_number: CheckoutService.normalizeGuestDocumentNumber(
        customer.document_type,
        customer.document_number,
      ),
      legal_name: customer.legal_name?.trim() || null,
      ...(customer.person_type ? { person_type: customer.person_type } : {}),
    };

    return Object.values(normalized).some(Boolean) ? normalized : null;
  }

  /**
   * QUI-1227: the number a guest typed, as the customer and the invoice
   * request store it — no spaces or dots, uppercase. A NIT written with its
   * DV (`900.123.456-8`, the usual way in Colombia) keeps only the number when
   * the DV is right, like `toGuestDocumentColumns`; with a wrong DV the guion
   * stays so `assertGuestCustomerData` rejects it instead of guessing.
   */
  private static normalizeGuestDocumentNumber(
    type: string | null | undefined,
    raw: string | null | undefined,
  ): string | null {
    const cleaned = raw?.trim().toUpperCase().replace(/[\s.]/g, '') || null;
    if (!cleaned || type?.trim().toUpperCase() !== 'NIT') return cleaned;
    if (!cleaned.includes('-')) return cleaned;
    const nit = normalizeNit(cleaned);
    return nit.provided_dv !== null && !nit.dv_mismatch ? nit.number : cleaned;
  }

  /**
   * QUI-1227 (decisión 12): a guest order or booking needs a name and a
   * number; the storefront asks for both inside the checkout, this 400 is the
   * defence for any other API client. When the buyer adds invoice data
   * («Agregar datos de facturación») it must be enough for an invoice in their
   * name — a document type of `identification_type_enum`, a number with the
   * shape of that type (a NIT without its DV), a razón social for a NIT or a
   * last name otherwise (with an explicit `person_type` it decides which one:
   * a natural person may have a NIT, a company always has one), and the email the invoice is sent to — so the sale
   * never falls silently to Consumidor Final, never fails creating the
   * customer, and never leaves an invoice the fiscal validator blocks.
   */
  static assertGuestCustomerData(
    guest: {
      first_name?: string | null;
      last_name?: string | null;
      phone?: string | null;
      email?: string | null;
      document_type?: string | null;
      document_number?: string | null;
      legal_name?: string | null;
      person_type?: 'NATURAL' | 'JURIDICA' | null;
    } | null,
    options: { phone_checked_by_booking?: boolean } = {},
  ): void {
    const fail = (message: string): never => {
      throw new VendixHttpException(ErrorCodes.ECOM_CHECKOUT_001, message);
    };
    if (!guest?.first_name) fail('El nombre es obligatorio para comprar sin registro');
    if (!guest?.phone && !options.phone_checked_by_booking) fail('El número es obligatorio para comprar sin registro');
    const person_type = guest?.person_type ?? null;
    if (person_type === 'NATURAL' && guest?.legal_name) {
      fail('Una persona natural no lleva razón social: elige persona jurídica para facturar a una empresa');
    }
    if (person_type === 'JURIDICA' && !guest?.document_number) {
      fail('Escribe el NIT de la empresa para la factura');
    }
    if (!guest?.document_number) return;
    const type = guest.document_type?.toUpperCase();
    if (!type) fail('Elige el tipo de documento para la factura a tu nombre');
    if (!isValidDocumentType(type)) return fail(DOCUMENT_TYPE_INVALID_MESSAGE);
    if (person_type === 'JURIDICA' && type !== 'NIT') {
      fail('Una persona jurídica se factura con NIT');
    }
    const number = guest.document_number.toUpperCase().replace(/[\s.]/g, '');
    if (type === 'NIT' && number.includes('-')) {
      fail('El dígito de verificación no corresponde a ese NIT: escríbelo sin el guion ni el último número');
    }
    const rule = DOCUMENT_TYPE_RULES[type];
    if (!rule.regex.test(number)) {
      fail(`El número de documento no es válido para ${rule.label}`);
    }
    // Without an explicit type (older client) a NIT is a company, as before.
    const is_company = person_type ? person_type === 'JURIDICA' : type === 'NIT';
    if (is_company && !guest.legal_name) {
      fail('La razón social es obligatoria para facturar a un NIT');
    }
    if (!is_company && !guest.last_name) {
      fail('El apellido es obligatorio para la factura a tu nombre');
    }
    if (!guest.email) fail('Escribe el correo donde te llega la factura');
  }

  /**
   * Alias de cliente para la venta guest sin identidad resuelta.
   *
   * Cuando `resolved_customer_id` es null (invitado solo-nombre: sin email ni
   * teléfono que permitan resolver/crear el `users` vía
   * `resolveGuestCustomerForCheckout`) y hay nombre, la orden se persiste con
   * `customer_id = null` + `customer_alias = trim(nombre)` truncado a 100
   * caracteres (límite del `VARCHAR(100)` de `orders.customer_alias`). Con
   * cliente resuelto el alias queda en null (XOR `orders_customer_xor_alias`).
   */
  private static resolveGuestCustomerAlias(
    guest: {
      first_name?: string | null;
      last_name?: string | null;
    } | null,
    resolved_customer_id: number | null,
  ): string | null {
    if (resolved_customer_id != null || !guest) return null;
    const alias = [guest.first_name, guest.last_name]
      .filter((part) => typeof part === 'string' && part.trim().length > 0)
      .join(' ')
      .trim()
      .slice(0, 100);
    return alias.length > 0 ? alias : null;
  }

  private async createInvoiceIfConfigured(
    orderId: number,
  ): Promise<number | null> {
    const store_id = RequestContextService.getStoreId();
    if (store_id) {
      const state =
        await this.fiscalStatusService.getStoreInvoicingState(store_id);
      if (state !== 'ACTIVE') return null;
    }

    // QUI-1160: un pedido sin valor (servicio «Sin costo») no genera factura
    // electrónica. El cupón del 100 % no se descarta aquí (trae subtotal y
    // descuento), pero QUI-1161 rechaza la factura si todo queda en $0.
    const order_amounts = await this.store_prisma.orders.findFirst({
      where: { id: orderId },
      select: {
        grand_total: true,
        subtotal_amount: true,
        discount_amount: true,
      },
    });
    if (order_amounts && isValuelessOrder(order_amounts)) return null;

    const existing = await this.store_prisma.invoices.findFirst({
      where: { order_id: orderId, invoice_type: 'sales_invoice' },
      select: { id: true },
    });
    if (existing) return existing.id;

    const { auto_emit } =
      await this.invoicingService.getEcommerceInvoicingSettings();
    if (!auto_emit) {
      this.logger.log(
        `Emisión automática de factura omitida para el pedido ${orderId}: la tienda desactivó invoicing.ecommerce.auto_emit`,
      );
      return null;
    }

    const now = new Date();
    const [resolution, dianConfig] = await Promise.all([
      this.store_prisma.invoice_resolutions.findFirst({
        where: {
          is_active: true,
          valid_from: { lte: now },
          valid_to: { gte: now },
        },
        select: { id: true },
      }),
      this.store_prisma.dian_configurations.findFirst({
        where: { enablement_status: { in: ['testing', 'enabled'] } },
        select: { id: true },
      }),
    ]);

    if (!resolution || !dianConfig) return null;

    try {
      const invoice = await this.invoicingService.createFromOrder(orderId);
      return invoice.id;
    } catch (error) {
      // F2-R10 (DT-34, DT-44): la orden se crea siempre. Los candados fiscales
      // ya no se tragan con un `warn`: van a `error` con su código. Plan sin
      // emisión o área sin activar no marcan la orden; con el área activa, un
      // pendiente o fallo real la deja con «Factura sin emitir».
      const code = fiscalErrorCodeOf(error);
      // QUI-1161: todas las líneas en $0 sin impuesto. No hay factura que
      // emitir ni consecutivo gastado: no es un fallo y la orden no se marca.
      if (code === ErrorCodes.INVOICING_CREATE_004.code) {
        this.logger.log(
          `Ecommerce order ${orderId}: nothing to invoice (all lines are $0 without tax).`,
        );
        return null;
      }
      const is_plan = code === ErrorCodes.PLAN_MODULE_NOT_INCLUDED.code;
      if (is_plan || code?.startsWith('INVOICING_')) {
        this.logger.error(
          `Invoice creation blocked for ecommerce order ${orderId} [${code}]: ${error.message}`,
        );
        if (!is_plan && code !== ErrorCodes.INVOICING_AREA_001.code) {
          await this.flagInvoiceNotIssued(orderId);
        }
        return null;
      }
      this.logger.warn(
        `Invoice creation skipped for ecommerce order ${orderId}: ${error.message}`,
      );
      return null;
    }
  }

  /** «Factura sin emitir» (DT-44). Nunca tumba el checkout. */
  private async flagInvoiceNotIssued(orderId: number): Promise<void> {
    try {
      await this.store_prisma.orders.update({
        where: { id: orderId },
        data: { fiscal_alert_code: INVOICE_AUTO_SEND_FAILED_ALERT },
      });
    } catch (flagErr) {
      this.logger.error(
        `Order ${orderId}: could not persist fiscal alert: ${(flagErr as Error)?.message}`,
      );
    }
  }

  private async createGuestOrderArtifacts(
    orderId: number,
    guestCustomer?: {
      first_name?: string | null;
      last_name?: string | null;
      email?: string | null;
      phone?: string | null;
      document_type?: string | null;
      document_number?: string | null;
      legal_name?: string | null;
    } | null,
  ): Promise<{ invoice_data_token: string; invoice_id: number | null } | null> {
    const store_id = RequestContextService.getStoreId();
    if (!store_id) return null;

    // QUI-1227: with «Agregar datos de facturación» the request is born as
    // sent, BEFORE the invoice is built, so the invoice goes to that data
    // from the start (never a Consumidor Final one to credit later).
    const request = await this.invoiceDataRequestsService.createRequest(
      store_id,
      orderId,
      undefined,
      guestCustomer,
      { buyer_sent_data: true },
    );
    const invoice_id = await this.createInvoiceIfConfigured(orderId);

    if (invoice_id) {
      await this.store_prisma.invoice_data_requests.update({
        where: { id: request.id },
        data: { invoice_id, updated_at: new Date() },
      });
    }

    return {
      invoice_data_token: request.token,
      invoice_id,
    };
  }

  /** Only its buyer, or a guest with the order's public token. */
  async assertOrderAccess(
    orderId: number,
    customerId: number | null,
    publicOrderToken?: string,
  ): Promise<void> {
    const userId = RequestContextService.getUserId();
    const requiresPublicToken = !userId || customerId === null;

    if (requiresPublicToken) {
      if (!publicOrderToken) {
        throw new BadRequestException('Token público de orden requerido');
      }

      const publicOrder =
        await this.store_prisma.invoice_data_requests.findFirst({
          where: { token: publicOrderToken, order_id: orderId },
          select: { id: true },
        });

      if (!publicOrder) {
        throw new BadRequestException('Token público de orden inválido');
      }
      return;
    }

    if (customerId !== userId) {
      throw new NotFoundException('No se encontró la orden');
    }
  }

  /** Total de línea CON impuesto desde campos persistidos de order_items. */
  private grossLineTotal(oi: {
    total_price: Prisma.Decimal | number | string;
    tax_amount_item?: Prisma.Decimal | number | string | null;
    quantity: number;
    unit_price?: Prisma.Decimal | number | string | null;
    final_unit_price?: Prisma.Decimal | number | string | null;
  }): number {
    // Contrato nuevo con descuento: el impuesto persistido es post-descuento,
    // así que el bruto de línea sale del unitario publicado.
    if (oi.final_unit_price != null) {
      const unit = Number(oi.unit_price ?? 0);
      const multiplier =
        unit !== 0 ? Number(oi.total_price) / unit : Number(oi.quantity);
      return this.roundMoney(Number(oi.final_unit_price) * multiplier);
    }
    const lineTax = new Prisma.Decimal(oi.tax_amount_item ?? 0)
      .times(new Prisma.Decimal(oi.quantity))
      .toFixed(2, Prisma.Decimal.ROUND_DOWN);
    return this.roundMoney(Number(oi.total_price) + Number(lineTax));
  }

  /**
   * F1 — reparto por línea del descuento del checkout (contrato nuevo). La
   * promoción usa el desglose del motor (`line_id` = índice de
   * `itemsWithTaxes`); el cupón se reparte sobre el bruto remanente.
   * `null` sin descuento (la orden se persiste como siempre).
   */
  private resolveCheckoutLineDiscounts(
    items: ReadonlyArray<{
      quantity: number;
      total_net: number;
      total_tax: number;
      item_taxes: ReadonlyArray<CheckoutLineTaxSnapshot>;
    }>,
    discountResult: {
      quote: PromotionQuoteResult;
      promotion_discount: number;
      coupon_discount: number;
      coupon_by_line?: number[] | null;
    },
  ) {
    return applyCheckoutLineDiscounts(items, {
      promotionTotal: discountResult.promotion_discount,
      couponTotal: discountResult.coupon_discount,
      couponByLine: discountResult.coupon_by_line ?? null,
      promotionByLine: promotionDiscountByLine(
        discountResult.quote,
        items.length,
        (lineId) =>
          Number.isInteger(Number(lineId)) ? Number(lineId) : null,
      ),
    });
  }

  /**
   * Round money to 2 decimals (HALF_UP). Centralized so quote, coupon and
   * order totals don't drift due to floating arithmetic.
   */
  private roundMoney(value: number): number {
    return Math.round((Number.isFinite(value) ? value : 0) * 100) / 100;
  }

  /**
   * Fetch the categories every product in `productIds` belongs to. Returned
   * as a Map<productId, number[]> so the promotion engine and coupon validator
   * can match category-scoped rules without extra round-trips.
   *
   * Uses the store-scoped client because `product_categories` is multi-tenant
   * by transitive `products.store_id` filter.
   */
  private async resolveProductCategories(
    productIds: number[],
  ): Promise<Map<number, number[]>> {
    const map = new Map<number, number[]>();
    if (productIds.length === 0) return map;

    const rows = await this.store_prisma.product_categories.findMany({
      where: { product_id: { in: productIds } },
      select: { product_id: true, category_id: true },
    });

    for (const row of rows) {
      const existing = map.get(row.product_id) ?? [];
      existing.push(row.category_id);
      map.set(row.product_id, existing);
    }
    return map;
  }

  /**
   * Run the promotion engine for the resolved cart items and optionally
   * validate the coupon supplied in the checkout payload. Returns subtotal,
   * promotion + coupon discounts, totals, and persistence-ready snapshots.
   *
   * Discount base is the items SUBTOTAL (excludes shipping and taxes); taxes
   * and shipping are added back to compute the grand total in the caller.
   */
  private async resolveCheckoutDiscounts(params: {
    items: Array<{
      product_id: number;
      product_variant_id: number | null;
      quantity: number;
      net_price: number;
      /**
       * Presentación aplicada a la línea. Su presencia le dice al motor de
       * promociones que `net_price` YA es el precio del paquete y `quantity`
       * YA cuenta paquetes.
       */
      applied_price_tier_id?: number | null;
      stock_units_consumed?: number | null;
    }>;
    customerId: number | null;
    couponCode?: string | null;
    reward: CheckoutRewardSale;
  }): Promise<{
    quote: PromotionQuoteResult;
    coupon: CheckoutCoupon | null;
    promotion_discount: number;
    coupon_discount: number;
    /** Cupón por línea de `items`; `null` = se reparte entre toda la compra. */
    coupon_by_line: number[] | null;
    total_discount: number;
    /**
     * Lo que agrega el código de la casilla: el descuento del cupón, o lo que
     * suma la promoción por código frente a la compra sin él.
     */
    code_discount: number;
  }> {
    const items = params.items;
    if (items.length === 0) {
      return {
        quote: {
          subtotal: 0,
          total_discount: 0,
          promotional_subtotal: 0,
          applied_promotions: [],
          items: [],
          order_promotions_snapshot: [],
          tier_progress: [],
        },
        coupon: null,
        promotion_discount: 0,
        coupon_discount: 0,
        coupon_by_line: null,
        total_discount: 0,
        code_discount: 0,
      };
    }

    const productIds = Array.from(new Set(items.map((i) => i.product_id)));
    const categoryMap = await this.resolveProductCategories(productIds);

    const quoteInput = {
      items: items.map((item, index) => ({
        line_id: index,
        product_id: item.product_id,
        variant_id: item.product_variant_id,
        category_ids: categoryMap.get(item.product_id) ?? [],
        unit_price: this.roundMoney(item.net_price),
        quantity: item.quantity,
        // Sin estos dos campos el motor no sabe que la línea ya viene en
        // escala de paquete y, para un producto que ADEMÁS declara escala
        // (`price_unit_quantity > 1`), vuelve a dividir el precio del paquete
        // por esa escala: cotiza —y cobra— de menos. El predicado
        // `isSoldByPresentation` existe desde siempre; lo que faltaba era que
        // los callers lo alimentaran.
        applied_price_tier_id: item.applied_price_tier_id ?? null,
        stock_units_consumed: item.stock_units_consumed ?? null,
      })),
      customer_id: params.customerId,
    };

    // Casilla única de código: cupón primero; si el código no es de ningún
    // cupón pero sí de una promoción, la promoción entra al motor como manual
    // (fechas, días, hora de la tienda, límites y alcance) y se persiste en
    // `order_promotions` como cualquier otra.
    const couponCode = params.couponCode?.trim();
    const codeTarget = couponCode
      ? await this.promotionEngine.resolveDiscountCode(couponCode)
      : ({ kind: 'none' } as const);
    let quote: PromotionQuoteResult;
    let codePromotionDiscount = 0;
    if (codeTarget.kind === 'promotion') {
      const withCode = await this.promotionEngine.quoteWithPromotionCode(
        quoteInput,
        codeTarget.promotion_id,
      );
      quote = withCode.quote;
      codePromotionDiscount = withCode.code_discount;
    } else {
      quote = await this.promotionEngine.quoteDiscounts(quoteInput);
    }

    let coupon: CheckoutCoupon | null = null;
    let coupon_by_line: number[] | null = null;

    if (couponCode && codeTarget.kind !== 'promotion') {
      // Discount base for the coupon is the post-promotion subtotal so we
      // never refund money the customer didn't actually pay. We pass per-line
      // totals so SPECIFIC_PRODUCTS / SPECIFIC_CATEGORIES coupons can
      // recompute their applicable subtotal correctly.
      const couponItems = quote.items.map((it) => ({
        product_id: it.product_id,
        category_ids: categoryMap.get(it.product_id) ?? [],
        line_total: this.roundMoney(it.final_line_total),
        // `final_line_total` ya viene con la promoción restada.
        promotion_discount: 0,
      }));

      const validation = await this.validateCheckoutCoupon({
        // Los de un premio se guardan en mayúsculas y la persona puede escribirlo.
        code: isRewardCode(couponCode) ? couponCode.toUpperCase() : couponCode,
        customer_id: params.customerId ?? undefined,
        cart_subtotal: this.roundMoney(quote.promotional_subtotal),
        product_ids: productIds,
        category_ids: Array.from(
          new Set(
            productIds.flatMap((id) => categoryMap.get(id) ?? []),
          ),
        ),
        items: couponItems,
      }, items, quote, params.reward);

      coupon = {
        coupon_id: validation.coupon_id,
        discount_amount: this.roundMoney(validation.discount_amount),
        ...(validation.loyalty_reward_id != null ? { reward_code: validation.code } : {}),
      };
      coupon_by_line = couponDiscountByLine(
        validation.discount_by_line,
        items.length,
        // Un premio se cotizó sobre `items`; lo demás, sobre las líneas del motor.
        (itemIndex) =>
          validation.loyalty_reward_id != null
            ? itemIndex
            : Number(quote.items[itemIndex]?.line_id ?? itemIndex),
      );
    }

    const promotion_discount = this.roundMoney(quote.total_discount);
    const coupon_discount = this.roundMoney(coupon?.discount_amount ?? 0);
    const total_discount = this.roundMoney(promotion_discount + coupon_discount);

    return {
      quote,
      coupon,
      promotion_discount,
      coupon_discount,
      coupon_by_line,
      total_discount,
      code_discount: coupon ? coupon_discount : codePromotionDiscount,
    };
  }

  /**
   * El mismo `validate` de siempre. Solo si el código es de un premio (QUI-1492) se mira
   * quién compra y el total CON impuesto de cada línea: con eso el premio descuenta lo
   * mismo que en la caja, también con impuesto aparte, adiciones y promoción.
   */
  private async validateCheckoutCoupon(
    dto: Parameters<CouponsService['validate']>[0],
    items: ReadonlyArray<{
      product_id: number;
      product_variant_id: number | null;
      quantity: number;
    }>,
    quote: PromotionQuoteResult,
    reward: CheckoutRewardSale,
  ) {
    let unknownBuyer = false;
    const loyalty = async () => {
      const [customer_id, gross] = await Promise.all([reward.buyer(), reward.gross()]);
      unknownBuyer = customer_id == null;
      const promotion = resolveGrossPromotionByLine(gross, {
        promotionTotal: quote.total_discount,
        promotionByLine: promotionDiscountByLine(quote, items.length, (lineId) => Number(lineId)),
      });
      return {
        customer_id,
        subtotal: Math.max(
          0,
          this.roundMoney(gross.reduce((sum, value) => sum + value, 0) - quote.total_discount),
        ),
        items: items.map((item, index) => ({
          product_id: item.product_id,
          variant_id: item.product_variant_id,
          quantity: item.quantity,
          line_total: gross[index],
          promotion_discount: promotion[index],
        })),
      };
    };
    try {
      return await this.couponsService.validate(dto, { loyalty });
    } catch (error) {
      if (
        error instanceof VendixHttpException &&
        error.errorCode === ErrorCodes.LOYALTY_REWARD_OTHER_CUSTOMER.code
      ) {
        // El mensaje original le habla al cajero; aquí lo lee quien compra.
        throw new VendixHttpException(
          unknownBuyer ? ErrorCodes.LOYALTY_REWARD_SIGN_IN : ErrorCodes.LOYALTY_REWARD_NOT_YOURS,
        );
      }
      throw error;
    }
  }

  /**
   * Vista previa del descuento de un cupón para el storefront (QUI-883).
   * El checkout mostraba `-$0.00` hasta confirmar y el comprador creía que
   * el cupón no funcionaba. Este preview corre EXACTAMENTE la misma
   * validación (`resolveCheckoutDiscounts`) que el confirm, con precios
   * resueltos en servidor (nunca los del cliente) y Prisma scoped al tenant.
   * Solo lectura: no crea `coupon_uses`, no toca contadores. El confirm
   * recalcula de todos modos, así que la cifra final siempre manda.
   * Un cupón inválido devuelve `valid: false` con el motivo en vez de 500.
   */
  async previewCouponDiscount(dto: CouponPreviewDto, loyaltyCard?: string): Promise<{
    valid: boolean;
    coupon_id: number | null;
    code: string;
    discount_amount: number;
    subtotal: number;
    reason?: string;
  }> {
    const code = dto.coupon_code?.trim().toUpperCase();
    if (!code || !dto.items?.length) {
      return { valid: false, coupon_id: null, code: code ?? '', discount_amount: 0, subtotal: 0 };
    }
    const customerId = RequestContextService.getUserId() ?? null;

    const lines: Array<{
      product_id: number;
      product_variant_id: number | null;
      quantity: number;
      net_price: number;
    }> = [];
    for (const item of dto.items) {
      const product = await this.prisma.products.findFirst({
        where: {
          id: item.product_id,
          state: 'active',
          available_for_ecommerce: true,
          // Hotelería (R5): las noches "Noche – {tipo}" se cobran desde la cuenta
          // del huésped, nunca se venden en la tienda en línea.
          lodging_unit_type: { is: null },
        },
      });
      if (
        !product ||
        product.is_sellable !== true ||
        product.is_ingredient === true ||
        // Insumo / Uso interno: nunca se venden en línea.
        !isSaleNature(product.usage_nature)
      ) {
        throw new VendixHttpException(ErrorCodes.ECOM_PRODUCT_002);
      }
      let variant: any = null;
      if (item.product_variant_id) {
        variant = await this.prisma.product_variants.findUnique({
          where: { id: item.product_variant_id },
        });
        if (!variant || variant.product_id !== item.product_id) {
          throw new VendixHttpException(ErrorCodes.ECOM_CART_002);
        }
      }
      // QUI-1090 r4 (P2-A): la vista previa cotiza con la misma escalera que
      // el cobro (`resolveVariantEffectivePrice`, igual que el POS): respeta
      // `is_on_sale`, salta los `0` (campo sin llenar) y aplica el factor de
      // un servicio por hora. Antes armaba una escalera propia con la tarifa
      // de una hora y el cupón mostraba un descuento o un mínimo equivocados.
      const net = resolveVariantEffectivePrice(variant, {
        base_price: product.base_price?.toString() ?? null,
        is_on_sale: product.is_on_sale,
        sale_price: product.sale_price?.toString() ?? null,
        ...servicePricingFieldsOf(product),
      });
      lines.push({
        product_id: item.product_id,
        product_variant_id: item.product_variant_id ?? null,
        quantity: item.quantity,
        net_price: net,
      });
    }

    try {
      const res = await this.resolveCheckoutDiscounts({
        items: lines,
        customerId,
        couponCode: code,
        reward: {
          buyer: () => this.rewardBuyer(loyaltyCard),
          gross: () => Promise.all(lines.map((line) => this.previewGross(line))),
        },
      });
      return {
        valid: true,
        coupon_id: res.coupon?.coupon_id ?? null,
        code,
        discount_amount: res.code_discount,
        subtotal: res.quote.promotional_subtotal,
      };
    } catch (err) {
      // Cupón inválido (vencido, mínimo, usos, no aplica): respuesta honesta
      // con motivo, sin romper el checkout.
      if (err instanceof VendixHttpException) {
        const body = err.getResponse() as any;
        return {
          valid: false,
          coupon_id: null,
          code,
          discount_amount: 0,
          subtotal: 0,
          reason:
            body?.error_code ?? body?.message ?? 'Cupón no válido',
        };
      }
      throw err;
    }
  }

  /** Total CON impuesto de una línea de la vista previa, como lo cobra el checkout. */
  private async previewGross(line: {
    product_id: number;
    quantity: number;
    net_price: number;
  }): Promise<number> {
    const { taxes } = await this.taxes_service.calculateProductTaxes(line.product_id, line.net_price);
    const unit = resolveLineTotals(
      line.net_price,
      taxes.map((tax: CatalogTaxRow & { rate_basis?: InclusiveRateBasis }) => ({
        rate: tax.rate,
        is_inclusive: tax.is_inclusive,
        rate_basis: tax.rate_basis,
      })),
    );
    return this.roundMoney((unit.base + unit.total_tax_amount) * line.quantity);
  }

  /**
   * Persist `order_promotions` + `coupon_uses` after the ecommerce order
   * has been created. Each promotion is wrapped in its own try/catch so a
   * race on usage limits doesn't break the checkout (the order is already
   * committed; we'd rather emit a warning than 500 the customer).
   * A loyalty reward is not registered here: `takeRewardInTx` already did.
   */
  private async persistPromotionsAndCoupon(params: {
    orderId: number;
    customerId: number | null;
    quote: PromotionQuoteResult;
    coupon: CheckoutCoupon | null;
  }): Promise<void> {
    for (const snapshot of params.quote.order_promotions_snapshot) {
      try {
        await this.promotionEngine.applyPromotion(
          params.orderId,
          snapshot.promotion_id,
          snapshot.discount_amount,
          params.customerId,
        );
      } catch (err) {
        this.logger.warn(
          `Promotion ${snapshot.promotion_id} could not be applied to order ${params.orderId}: ${(err as Error).message}`,
        );
      }
    }

    if (params.coupon && !params.coupon.reward_code && params.coupon.discount_amount > 0) {
      try {
        await this.couponsService.registerUse(
          params.coupon.coupon_id,
          params.orderId,
          params.customerId,
          params.coupon.discount_amount,
        );
      } catch (err) {
        this.logger.warn(
          `Coupon ${params.coupon.coupon_id} could not be registered for order ${params.orderId}: ${(err as Error).message}`,
        );
      }
    }
  }

  /**
   * Strict menu schedule enforcement at order creation. If ANY cart item's
   * product belongs to an active carta with availability windows and none is
   * open right now, reject the whole checkout with MENU_ITEM_NOT_AVAILABLE_NOW.
   * Same algorithm/timezone math as the public carta endpoint (shared service).
   * Products not in any menu, or in menus without windows, are unaffected — so
   * a retail-only checkout is never blocked.
   */
  private async assertCartItemsWithinMenuWindows(
    cart_items: Array<{ product_id: number }>,
  ): Promise<void> {
    const store_id = RequestContextService.getStoreId();
    if (!store_id || cart_items.length === 0) return;

    const productIds = cart_items.map((item) => item.product_id);
    const blocked = await this.menuAvailabilityChecker.getBlockedProductIds(
      store_id,
      productIds,
    );
    if (blocked.size > 0) {
      throw new VendixHttpException(ErrorCodes.MENU_ITEM_NOT_AVAILABLE_NOW);
    }
  }

  /**
   * Presentación de venta de CADA LÍNEA del carrito, **alineada por índice**.
   *
   * Nunca un `Map` por `product_id`. Con el selector encendido, "2 bultos + 3
   * kilos de arroz" son DOS líneas legítimas del mismo producto, y un mapa por
   * producto las colapsa en una: la segunda pisa a la primera. El modo de fallo
   * no es un error sino una reserva de inventario silenciosamente incorrecta —
   * el pedido se crea, el cliente paga, y el stock descontado no corresponde a
   * lo vendido.
   *
   * Cascada por línea, en este orden:
   *
   *   1. La tarifa que trae la línea (`applied_price_tier_id` del `cart_item`,
   *      o `price_tier_id` del DTO del invitado), **autorizada** por
   *      `resolvePublicSaleUnitSelections`: tenant, `kind='sale_unit'`,
   *      tarifa activa, asignada a ESE producto, y flag del comercio encendido.
   *   2. La presentación `is_default` del producto — el comportamiento de hoy.
   *   3. `null` ⇒ cascada legacy de precio — el comportamiento de hoy.
   *
   * Ninguna línea con tarifa explícita ⇒ ni una sola consulta extra respecto
   * del flujo previo (la autorización corta en seco y el flag ni se lee), así
   * que la feature es no-regresiva por construcción.
   */
  private async resolveSaleUnitsForLines(
    items: Array<{
      product_id: number;
      applied_price_tier_id?: number | null;
      price_tier_id?: number | null;
    }>,
  ): Promise<Array<DefaultSaleUnit | null>> {
    if (items.length === 0) return [];

    const requested = items.map((item) => ({
      product_id: item.product_id,
      price_tier_id: item.applied_price_tier_id ?? item.price_tier_id ?? null,
    }));
    const hasExplicitTier = requested.some((r) => r.price_tier_id != null);

    let selected: Array<DefaultSaleUnit | null> = items.map(() => null);

    // El flag gatea lectura Y escritura. Si solo gateara el display, un `curl`
    // con `price_tier_id` vendería en una presentación que el comercio nunca
    // publicó. Se lee SIEMPRE porque también decide qué significa una línea
    // SIN tarifa (ver más abajo): una lectura de settings, ya cacheada.
    let selectionEnabled = false;
    try {
      const settings = await this.settingsService.getSettings();
      selectionEnabled =
        (settings as any)?.ecommerce?.catalog?.enable_sale_unit_selector ===
        true;
    } catch {
      selectionEnabled = false;
    }

    if (hasExplicitTier) {
      const store_id = RequestContextService.getStoreId();
      if (!store_id) {
        // Sin contexto de tienda no hay forma de aislar el tenant de la tarifa:
        // se rechaza en vez de resolverla contra cualquier tienda.
        throw new VendixHttpException(ErrorCodes.PRICE_TIER_NOT_ALLOWED);
      }

      selected = await resolvePublicSaleUnitSelections(
        this.prisma,
        requested,
        { storeId: store_id, selectionEnabled },
      );
    }

    // Qué significa una línea SIN tarifa depende de si la tienda publicó el
    // selector, y el carrito ya resolvió esto mismo al agregar la línea. Las
    // dos superficies tienen que coincidir o el checkout cobra una cifra
    // distinta de la que el comprador vio en su carrito.
    //
    //  - Selector APAGADO ⇒ la presentación marcada por defecto (histórico).
    //  - Selector ENCENDIDO ⇒ la UNIDAD SUELTA, porque la vitrina la ofrece
    //    como un chip más y no elegir tarifa ES elegirla. Único relleno: el
    //    producto que apagó su unidad suelta, que cae a su presentación.
    const productIds = items.map((item) => item.product_id);
    const storeIdForFallback = RequestContextService.getStoreId();
    const defaults =
      selectionEnabled && storeIdForFallback
        ? await resolveLooseUnitFallbacks(
            this.prisma as any,
            productIds,
            storeIdForFallback,
          )
        : await resolveDefaultSaleUnits(this.prisma, productIds);

    return items.map(
      (item, index) => selected[index] ?? defaults.get(item.product_id) ?? null,
    );
  }

  /**
   * A.4 CP-facturacion-fixes — optional `Idempotency-Key` (24h window). A replay
   * returns the first response; a concurrent second submit gets 409
   * `ECOM_CHECKOUT_006`; a failure releases the key so the client can retry.
   * The legacy `POST /whatsapp` endpoint is frozen by design (see its ADR) and
   * stays out; the storefront whatsapp flow already goes through here.
   */
  async checkout(
    dto: CheckoutDto,
    file?: Express.Multer.File,
    idempotencyKey?: string,
    loyaltyCard?: string,
  ) {
    if (!idempotencyKey) return this.runCheckout(dto, file, loyaltyCard);
    const claimed = await this.checkoutIdempotency.begin(idempotencyKey);
    if (claimed.replay) return claimed.response;
    try {
      const result = await this.runCheckout(dto, file, loyaltyCard);
      await this.checkoutIdempotency.complete(idempotencyKey, result);
      return result;
    } catch (error) {
      await this.checkoutIdempotency.discard(idempotencyKey);
      throw error;
    }
  }

  /**
   * Same lines the checkout will sell: the customer's backend cart, or the
   * items sent by the client for a guest (or an unsynced cart).
   */
  private async isServiceReservationCheckout(dto: CheckoutDto, is_guest: boolean): Promise<boolean> {
    if (!dto.bookings?.length) return false;
    const cart = is_guest
      ? null
      : await this.prisma.carts.findFirst({
          select: { cart_items: { select: { product_id: true } } },
        });
    const lines = cart?.cart_items?.length ? cart.cart_items : (dto.items ?? []);
    return isServiceReservationSale(this.prisma, lines, true);
  }

  private async runCheckout(dto: CheckoutDto, file?: Express.Multer.File, loyaltyCard?: string) {
    await this.assertGuestCheckoutAllowed();
    await this.assertPendingShippingAssignmentAllowed(dto);

    const user_id = RequestContextService.getUserId();
    const is_guest = !user_id;
    const guest_customer = this.normalizeGuestCustomer(dto.guest_customer);
    // A booking's missing phone keeps its own error (STATION_BOOKING_014,
    // below), which also asks for the email.
    if (is_guest) {
      CheckoutService.assertGuestCustomerData(guest_customer, {
        phone_checked_by_booking: !!dto.bookings?.length,
      });
    }

    const store_id_ctx = RequestContextService.getStoreId();
    // Una reserva de servicio no es un pedido programado: un carrito que
    // reserva servicios y no tiene nada más no pasa por pedidos programados
    // ni valida ese ajuste, aunque llegue `schedule` (franja que quedó
    // elegida). Se ignora y queda en el log.
    if (dto.schedule && (await this.isServiceReservationCheckout(dto, is_guest))) {
      this.logger.warn(
        `Checkout in store ${store_id_ctx ?? 'unknown'} is a service reservation: ignoring the scheduled-order slot it carried`,
      );
      delete dto.schedule;
    }
    // Pedido programado: falla temprano (antes de crear la orden) si la
    // franja no existe, no cumple anticipación o no tiene cupo.
    if (dto.schedule) {
      if (!this.scheduledOrdersService || !store_id_ctx) {
        throw new VendixHttpException(ErrorCodes.SCHED_DISABLED);
      }
      await this.scheduledOrdersService.preValidate(store_id_ctx, dto.schedule);
    }
    // A visitor may book a scheduled service only when the store enabled
    // `ecommerce.checkout.allow_guest_booking`; the booking is then created
    // for the guest customer resolved below. Checked first so a
    // refused visitor never creates a guest customer.
    if (
      is_guest &&
      dto.bookings?.length &&
      !(await this.getCheckoutSettings()).allow_guest_booking
    ) {
      throw new VendixHttpException(
        ErrorCodes.ECOM_CHECKOUT_001,
        'Debes iniciar sesión para reservar servicios con horario',
      );
    }
    let resolved_customer_id: number | null = user_id ?? null;

    // Guest checkout must never read store-scoped backend carts because there
    // is no customer_id filter without auth. Guests use DTO items from localStorage.
    const cart = is_guest
      ? null
      : await this.prisma.carts.findFirst({
          include: {
            cart_items: {
              include: {
                product: true,
                product_variant: true,
              },
            },
          },
        });

    // Fallback: if backend cart is empty but frontend sent items, build from DTO
    // This handles the case where localStorage cart was never synced to backend
    const backend_cart_items = cart?.cart_items || [];
    let cart_items = CheckoutService.applyDtoItemNotes<
      (typeof backend_cart_items)[number]
    >(
      backend_cart_items,
      dto.items,
    );

    if (
      (is_guest || cart_items.length === 0) &&
      dto.items &&
      dto.items.length > 0
    ) {
      cart_items = await Promise.all(
        dto.items.map(async (item) => {
          const product = await this.prisma.products.findUnique({
            where: { id: item.product_id },
          });
          if (!product) {
            throw new VendixHttpException(ErrorCodes.ECOM_PRODUCT_001);
          }

          let product_variant: any = null;
          if (item.product_variant_id) {
            product_variant = await this.prisma.product_variants.findUnique({
              where: { id: item.product_variant_id },
            });
            if (
              !product_variant ||
              product_variant.product_id !== item.product_id
            ) {
              throw new VendixHttpException(ErrorCodes.ECOM_CART_002);
            }
          }

          return {
            product_id: item.product_id,
            product_variant_id: item.product_variant_id || null,
            quantity: item.quantity,
            // Presentación elegida por el comprador. Se normaliza al MISMO
            // nombre que persiste `cart_items` para que la resolución por línea
            // no tenga que saber de qué origen viene el carrito.
            applied_price_tier_id: item.price_tier_id ?? null,
            notes: item.notes?.trim() || null,
            // Adiciones de esta línea (invitado: una línea por selección).
            option_ids: item.option_ids,
            product,
            product_variant,
          } as any;
        }),
      );
    }

    if (cart_items.length === 0) {
      throw new VendixHttpException(ErrorCodes.ECOM_CART_001);
    }

    // A station-required service is a scheduled sale: every cart unit needs
    // exactly one matching booking in this checkout request. Validate the
    // cart/booking relationship before creating an order or payment.
    const requiredServiceUnits = new Map<string, number>();
    const cartUnits = new Map<string, number>();
    const stationRequiredKeys = new Set<string>();
    for (const item of cart_items) {
      const key = `${item.product_id}:${item.product_variant_id ?? ''}`;
      cartUnits.set(key, (cartUnits.get(key) ?? 0) + Number(item.quantity));
      if (item.product?.requires_station) {
        requiredServiceUnits.set(key, (requiredServiceUnits.get(key) ?? 0) + Number(item.quantity));
        stationRequiredKeys.add(key);
      }
    }
    // M-1: a station_rate cart line is priced with ONE booking's quote; several units would all be
    // charged at the first booking's rate window. Each slot is bought on its own.
    if (cart_items.some((item) => item.product?.rental_pricing_mode === 'station_rate' && Number(item.quantity) > 1)) {
      throw new VendixHttpException(
        ErrorCodes.SERVICE_BOOKING_001,
        'Cada horario de una estación se compra por separado.',
      );
    }
    const submittedBookingUnits = new Map<string, number>();
    for (const booking of dto.bookings ?? []) {
      const key = `${booking.product_id}:${booking.product_variant_id ?? ''}`;
      submittedBookingUnits.set(key, (submittedBookingUnits.get(key) ?? 0) + 1);
    }
    for (const [key, count] of submittedBookingUnits) {
      // Every booking (plan, normal service, with or without station) must match a cart
      // unit of the same product/variant: a booking without its charged line would take
      // slots or seats for free (release #1519 NO-GO P0-1). Checked before any write.
      if (count > (cartUnits.get(key) ?? 0)) {
        throw new VendixHttpException(ErrorCodes.SERVICE_BOOKING_001, 'La reserva no corresponde a una unidad del carrito.');
      }
    }
    for (const [key, units] of requiredServiceUnits) {
      if ((submittedBookingUnits.get(key) ?? 0) !== units) {
        throw new VendixHttpException(
          ErrorCodes.SERVICE_BOOKING_001,
          'Cada unidad de servicio con estación requiere una reserva compatible antes del pago.',
        );
      }
    }

    // A station that requires a deposit is booked from the hold + payment page flow
    // (A12), never from the cart: the cart would sell the slot without the deposit.
    if (requiredServiceUnits.size > 0) {
      const stationProductIds = [
        ...new Set(
          cart_items
            .filter((item) => item.product?.requires_station)
            .map((item) => item.product_id),
        ),
      ];
      // H-3: a booking that names its station is judged by THAT station only (the storefront already
      // marks `charges_online` per station); a booking without one could land on any station that offers
      // the product, so the product-wide check stays for it.
      const stationBookings = (dto.bookings ?? []).filter((booking) =>
        stationRequiredKeys.has(`${booking.product_id}:${booking.product_variant_id ?? ''}`),
      );
      const bookedStationIds = [
        ...new Set(stationBookings.map((booking) => booking.station_id).filter((id): id is number => !!id)),
      ];
      const unassignedProductIds = [
        ...new Set(stationBookings.filter((booking) => !booking.station_id).map((booking) => booking.product_id)),
      ];
      const chargingStationWheres: Prisma.service_stationsWhereInput[] = [];
      if (bookedStationIds.length) {
        chargingStationWheres.push({ id: { in: bookedStationIds } });
      }
      if (unassignedProductIds.length || !stationBookings.length) {
        chargingStationWheres.push({
          service_station_services_station_fkey: {
            some: { product_id: { in: unassignedProductIds.length ? unassignedProductIds : stationProductIds } },
          },
        });
      }
      for (const scope of chargingStationWheres) {
        const depositStation = await this.store_prisma.service_stations.findFirst({
          where: { status: 'active', ...STATION_CHARGES_ONLINE_WHERE, ...scope },
          select: { id: true },
        });
        if (depositStation) throw new VendixHttpException(ErrorCodes.STATION_BOOKING_010);
      }
    }

    const cart_currency =
      cart?.currency || (await this.settingsService.getStoreCurrency());

    // store_id se aplica automáticamente
    // pending_shipping_assignment: sin payment_method_id (el pago se acuerda
    // por fuera del sistema), así que se omite toda la resolución/validación
    // de método de pago. OJO: `dto.payment_method_id` puede venir undefined
    // aquí — Prisma ignoraría el filtro `id: undefined` y devolvería un
    // método arbitrario, por eso el guard salta todo el bloque en vez de
    // dejar que la query corra igual.
    // pending_payment_agreement: igual, sin forma de pago elegida.
    const without_payment =
      !!dto.pending_shipping_assignment || !!dto.pending_payment_agreement;
    let payment_method: any = null;
    if (!without_payment) {
      payment_method = await this.prisma.store_payment_methods.findFirst({
        where: {
          id: dto.payment_method_id,
          state: 'enabled',
        },
        include: { system_payment_method: true },
      });

      if (!payment_method) {
        throw new VendixHttpException(ErrorCodes.ECOM_CHECKOUT_002);
      }

      // QUI-1406: a WhatsApp order is settled in the chat; Addi charges in its own page.
      if (
        payment_method.system_payment_method.type === 'addi' &&
        dto.channel === 'whatsapp'
      ) {
        throw new VendixHttpException(ErrorCodes.ECOM_CHECKOUT_002);
      }

      // FIX QUI-467: block wallet payment for anonymous users. Even if a guest
      // crafts a request manually, the server must refuse wallet — the wallet
      // is per-customer (prepaid balance) and needs an authenticated identity.
      if (
        payment_method.system_payment_method.type === 'wallet' &&
        !RequestContextService.getUserId()
      ) {
        throw new VendixHttpException(ErrorCodes.ECOM_CHECKOUT_005);
      }

      // Soporte obligatorio por tienda: con
      // `ecommerce.checkout.require_payment_receipt` activo, bank_transfer
      // sin `file` se rechaza aquí (fail-fast, antes de crear orden y pago).
      // Voucher (datáfono) se paga al recibir: nunca exige soporte. Con el flag
      // apagado el flujo queda idéntico al actual.
      if (
        payment_method.system_payment_method.type === 'bank_transfer' &&
        !file
      ) {
        const checkoutSettings = await this.getCheckoutSettings();
        if (checkoutSettings.require_payment_receipt) {
          throw new VendixHttpException(
            ErrorCodes.ECOM_CHECKOUT_001,
            'El comprobante de pago es obligatorio para este método de pago',
          );
        }
      }
    }

    // Strict carta schedule gate (same OR window semantics as the public menu).
    await this.assertCartItemsWithinMenuWindows(cart_items);

    // QUI-1406: before looking at the stock, which that order still keeps apart.
    if (user_id) await this.closeOrdersWaitingAddi(user_id);

    // QUI-999: ecommerce always takes the matrix default (no cashier choice).
    const earlyLineDestinations =
      await this.resolveCartLineDestinations(cart_items);

    // QUI-1363: «Permitir sobreventa», una sola lectura para todo el pedido.
    const allowOversell = await this.allowsOversell();

    for (const [earlyIndex, item] of cart_items.entries()) {
      const productVariantCount = await this.prisma.product_variants.count({
        where: { product_id: item.product_id },
      });

      if (productVariantCount > 0 && !item.product_variant_id) {
        throw new VendixHttpException(ErrorCodes.ECOM_CART_002);
      }
      // Sold-out gate: is_sellable=false -> plato "agotado". El checkout guest
      // construye items desde el DTO (localStorage) sin pasar por cart.addItem,
      // por lo que este check es necesario aqui. Mismo codigo que cart.addItem
      // (ECOM_PRODUCT_002 = "Product not available") para mantener la invariant
      // is_sellable consistente entre add-to-cart y checkout.
      if (
        !item.product ||
        item.product.is_sellable !== true ||
        item.product.is_ingredient === true ||
        !isSaleNature(item.product.usage_nature)
      ) {
        throw new VendixHttpException(
          ErrorCodes.ECOM_PRODUCT_002,
          `Product ${item.product?.name ?? item.product_id} is sold out and cannot be checked out`,
        );
      }


      // Production lines never touch their own stock (QUI-999).
      const shouldTrack =
        this.requiresExistence(item.product, allowOversell) &&
        lineConsumesOwnStock({
          fulfillment_destination:
            earlyLineDestinations[earlyIndex]?.destination ?? null,
        }) &&
        this.stockValidatorService.resolveEffectiveTracking(
          item.product,
          item.product_variant ?? undefined,
        );

      if (shouldTrack) {
        const availability =
          await this.stockValidatorService.validateAvailability(
            item.product_id,
            item.product_variant_id ?? undefined,
            item.quantity,
          );

        if (!availability.isAvailable) {
          const productName = item.product.name;
          const variantInfo = item.product_variant?.name
            ? ` (${item.product_variant.name})`
            : '';
          throw this.stockRejection(
            `${productName}${variantInfo}`,
            item.quantity,
            availability.available,
            allowOversell,
          );
        }
      }
    }

    const hasPhysicalItems = cart_items.some((item: any) => {
      const product = item.product;
      if (!product) return true;
      if (product.product_type === 'service') return false;
      if (product.requires_shipping === false) return false;
      return true;
    });

    if (
      hasPhysicalItems &&
      !dto.pending_shipping_assignment &&
      !dto.shipping_method_id &&
      !dto.shipping_rate_id
    ) {
      throw new VendixHttpException(ErrorCodes.ORD_SHIP_REQUIRED_001);
    }

    let shipping_address_id: number | null | undefined =
      dto.shipping_address_id;
    let shipping_address_snapshot: any = null;

    if (is_guest && shipping_address_id) {
      throw new VendixHttpException(
        ErrorCodes.ECOM_CHECKOUT_001,
        'Los invitados deben enviar la dirección de envío en el checkout',
      );
    }

    if (dto.shipping_address && is_guest) {
      shipping_address_id = null;
      shipping_address_snapshot = dto.shipping_address;
    } else if (dto.shipping_address && !shipping_address_id) {
      // user_id se inyecta automáticamente
      const new_address = await this.prisma.addresses.create({
        data: {
          address_line1: dto.shipping_address.address_line1,
          address_line2: dto.shipping_address.address_line2,
          city: dto.shipping_address.city,
          state_province: dto.shipping_address.state_province,
          country_code: dto.shipping_address.country_code,
          postal_code: dto.shipping_address.postal_code,
          phone_number: dto.shipping_address.phone_number,
          latitude: dto.shipping_address.latitude,
          longitude: dto.shipping_address.longitude,
          type: 'shipping',
        },
      });
      shipping_address_id = new_address.id;
      shipping_address_snapshot = dto.shipping_address;
    } else if (shipping_address_id) {
      const address = await this.prisma.addresses.findUnique({
        where: { id: shipping_address_id },
      });
      if (address) {
        shipping_address_snapshot = {
          address_line1: address.address_line1,
          address_line2: address.address_line2,
          city: address.city,
          state_province: address.state_province,
          country_code: address.country_code,
          postal_code: address.postal_code,
          phone_number: address.phone_number,
          latitude: address.latitude != null ? Number(address.latitude) : null,
          longitude:
            address.longitude != null ? Number(address.longitude) : null,
        };
      }
    }

    // Validar y calcular shipping
    const store_id = RequestContextService.getStoreId();
    let shipping_cost = 0;
    let shipping_method_id: number | null = null;
    let shipping_rate_id: number | null = null;
    // Paso 14 — la tarifa elegida; el COSTO se calcula tarde (junto al
    // snapshot) porque el umbral de envío gratis se evalúa contra el bruto
    // de productos (subtotal + impuesto), que solo existe tras tarifar.
    let selected_rate: {
      id: number;
      type?: shipping_rate_type_enum | string | null;
      base_cost?: unknown;
      per_unit_cost?: unknown;
      free_shipping_threshold?: unknown;
      min_val?: unknown;
      max_val?: unknown;
      distance_tiers?: unknown;
      shipping_method_id: number;
      shipping_method?: {
        type?: unknown;
        distance_pricing_enabled?: boolean | null;
        origin_latitude?: unknown;
        origin_longitude?: unknown;
      } | null;
    } | null = null;
    let delivery_type:
      | 'pickup'
      | 'home_delivery'
      | 'direct_delivery'
      | 'other' = 'direct_delivery';

    if (dto.shipping_rate_id) {
      const rate = await this.store_prisma.shipping_rates.findFirst({
        where: {
          id: dto.shipping_rate_id,
          is_active: true,
        },
        include: {
          shipping_method: true,
          shipping_zone: true,
        },
      });

      if (!rate) {
        throw new VendixHttpException(ErrorCodes.ECOM_CHECKOUT_003);
      }

      // Verificar que la zona pertenece a la tienda (null-guard: zona o
      // método borrados → 400 registrado, nunca TypeError 500).
      if (
        rate.shipping_zone?.store_id !== store_id ||
        rate.shipping_method == null
      ) {
        throw new VendixHttpException(ErrorCodes.ECOM_CHECKOUT_003);
      }
      await this.assertRateCoversAddress(
        rate,
        store_id,
        shipping_address_snapshot,
      );

      shipping_method_id = rate.shipping_method_id;
      shipping_rate_id = rate.id;
      selected_rate = rate;

      // Derive delivery_type from shipping method type
      const methodType = rate.shipping_method.type;
      if (methodType === 'pickup') {
        delivery_type = 'pickup';
      } else {
        delivery_type = 'home_delivery';
      }
    } else if (dto.shipping_method_id) {
      // Fallback: si solo viene shipping_method_id sin rate
      const method = await this.store_prisma.shipping_methods.findFirst({
        where: {
          id: dto.shipping_method_id,
          store_id: store_id,
          is_active: true,
        },
      });

      if (!method) {
        throw new VendixHttpException(ErrorCodes.ECOM_CHECKOUT_003);
      }

      shipping_method_id = method.id;
      // Sin rate el costo queda en 0, pero el tipo SÍ se deriva: sin esto un
      // retiro por method_id quedaba 'direct_delivery' y exigía dirección
      // aunque fuera pickup (auditoría D.3).
      delivery_type = deriveDeliveryType(method.type);
    }

    if (dto.pending_shipping_assignment) {
      // pending_shipping_assignment: ninguna rama de arriba corrió
      // (shipping_method_id/shipping_rate_id están prohibidos por el guard
      // de assertPendingShippingAssignmentAllowed), así que se fuerza aquí.
      // shipping_cost/shipping_method_id/shipping_rate_id quedan en sus
      // defaults (0/null/null) y selected_rate en null — resolveConfirmShippingCost
      // nunca se invoca porque su llamada está condicionada a `selected_rate`.
      delivery_type = 'other';
    }

    if (
      hasPhysicalItems &&
      delivery_type !== 'pickup' &&
      !shipping_address_id &&
      !shipping_address_snapshot
    ) {
      throw new VendixHttpException(
        ErrorCodes.ECOM_CHECKOUT_001,
        'La dirección de envío es requerida',
      );
    }

    await this.assertPaymentAgreementAllowed(dto, delivery_type === 'pickup');

    // QUI-850: El pago en efectivo solo está disponible para entrega 'pickup' (recoger en tienda).
    if (
      payment_method &&
      payment_method.system_payment_method.type === 'cash' &&
      delivery_type !== 'pickup'
    ) {
      throw new VendixHttpException(
        ErrorCodes.ECOM_CHECKOUT_002,
        'El pago en efectivo solo está disponible para entrega en tienda (recoger)',
      );
    }

    const order_number = await this.generateOrderNumber();

    // QUI-648 — presentación de venta POR LÍNEA. La elección del comprador
    // (cuando el comercio habilita el selector) manda; si no la hay, rige la
    // presentación por defecto del producto; si tampoco, la cascada legacy.
    const saleUnitsByIndex = await this.resolveSaleUnitsForLines(cart_items);
    // Unidades reales de stock POR LÍNEA, alineadas por índice, para que la
    // RESERVA use el mismo número que el commit posterior
    // (`stock_units_consumed ?? quantity`). Indexar por `product_id` colapsaría
    // dos líneas del mismo producto en presentaciones distintas y reservaría
    // solo una de las dos.
    const stockUnitsByIndex: Array<number | null> = cart_items.map(() => null);
    const planSeatsByDeparture = new Map<number, { productId: number; pax: number }>();

    const itemsWithTaxes = await Promise.all(
      cart_items.map(async (item, index) => {
        const productWithTaxes = await this.prisma.products.findUnique({
          where: { id: item.product_id },
          include: {
            product_tax_assignments: {
              include: {
                tax_categories: {
                  include: {
                    tax_rates: true,
                  },
                },
              },
            },
          },
        });

        // Precio de la línea, resuelto por el MISMO servicio que usan vitrina
        // y carrito. REGLA DE DINERO: con presentación, `net_unit_price` es el
        // precio del PAQUETE ENTERO y `quantity` cuenta PAQUETES, así que
        // `total = precio × quantity`. `pack_size` NUNCA multiplica dinero:
        // solo desdobla el inventario. Se pide la escala NETA (sin `taxRate`)
        // porque el checkout arma el impuesto aparte con `TaxesService`.
        const saleUnit = saleUnitsByIndex[index] ?? null;
        // QUI-1060 modo Plan: the line price is the server total of the package for the group of
        // the matching booking (never the catalog price, never a client price).
        // A variant that overrides the pricing type (hourly, ...) is not a plan sale. The plan
        // price already includes the variant's price, so the line is priced as the product alone.
        const planLine = isPlanSale(productWithTaxes, item.product_variant)
          ? await this.resolveCheckoutPlanLine(
              productWithTaxes as Parameters<ServicePlansService['resolveBooking']>[0] & { name: string },
              item,
              dto.bookings,
              planSeatsByDeparture,
            )
          : null;
        const resolvedLine = this.storefrontPrice.resolveLine({
          product: (planLine
            ? { ...productWithTaxes, base_price: planLine.price, is_on_sale: false, sale_price: null }
            : productWithTaxes) as StorefrontLineProduct,
          variant: planLine ? null : (item.product_variant ?? null),
          saleUnit: planLine ? null : saleUnit,
          quantity: item.quantity,
        });
        const line = await this.applyRentalQuote(
          productWithTaxes as any,
          item.product_variant_id,
          dto.bookings,
          resolvedLine,
        );

        // Adiciones (S3): delta FINAL (con impuestos) por unidad calculado en
        // el servidor sobre los `option_ids` de la línea, igual que en POS.
        // Sin adiciones → 0 y nada de este bloque cambia el cálculo de hoy.
        const lineOptions = await this.resolveCheckoutLineOptions(item, dto.items, cart_items, !!dto.schedule);
        const optionDelta = Number(lineOptions.unit_price_delta);

        const stockUnitsConsumed = line.stock_units_consumed;
        stockUnitsByIndex[index] = stockUnitsConsumed;

        // A station rental takes the station's tax rows, never the product's (H-2).
        const rentalTaxRows = line.rental_tax_rows;
        let stationTaxes: CatalogTaxRow[] | null = null;
        if (rentalTaxRows) {
          const stationTotals = resolveLineTotals(
            line.net_unit_price,
            rentalTaxRows.map((row) => ({ rate: row.rate, is_inclusive: row.is_inclusive })),
          );
          stationTaxes = rentalTaxRows.map((row, i) => ({
            ...row,
            amount: stationTotals.taxes[i].amount,
            base: stationTotals.taxes[i].base,
          }));
        }
        const baseTaxInfo: { taxes: CatalogTaxRow[] } = stationTaxes
          ? { taxes: stationTaxes }
          : await this.taxes_service.calculateProductTaxes(
              item.product_id,
              line.net_unit_price,
            );
        // Con impuestos NO incluidos el precio del catálogo es neto: al neto
        // se suma solo la base del delta, para que el impuesto que se agrega
        // después no se cobre dos veces sobre la adición (POS = tienda en línea).
        const allInclusive = baseTaxInfo.taxes.every((t: any) => t.is_inclusive);
        const optionNet =
          optionDelta === 0 || allInclusive
            ? optionDelta
            : resolveLineTotals(
                optionDelta,
                // Solo las tasas NO incluidas: las incluidas ya van dentro del delta.
                baseTaxInfo.taxes
                  .filter((t: any) => !t.is_inclusive)
                  .map((t: any) => ({ rate: t.rate, is_inclusive: true, rate_basis: t.rate_basis })),
              ).base;
        const netPrice = line.net_unit_price + optionNet;
        const taxInfo =
          optionDelta === 0 || rentalTaxRows
            ? baseTaxInfo
            : await this.taxes_service.calculateProductTaxes(item.product_id, netPrice);

        const cost_price =
          item.product_variant?.cost_price != null
            ? Number(item.product_variant.cost_price)
            : productWithTaxes.cost_price != null
              ? Number(productWithTaxes.cost_price)
              : null;

        // A.2 (F-009/ADR-01 + revisión orquestador): la UNIDAD cierra.
        // UNA llamada al dueño único por línea sobre el bruto UNITARIO
        // (`netPrice`, precio FINAL publicado, F-011); la unidad absorbida
        // cierra exacta (3×1000 INC 8% ⇒ 925.93+74.07 = 1000.00) y la línea
        // es qty×unidad en `Decimal` (2777.79+222.21 = 3000.00): caja,
        // confirmación POS y tirilla ven cifras que cierran por unidad, y el
        // total coincide con el motor (que re-deriva por línea al facturar;
        // el split puede diferir ≤1¢, tolerancia del fixture).
        // `netPrice` no unitario no existe: es el publicado por unidad.
        // Los totales se REUSAN de ese único resolve (F-042: sin doble
        // resolve). `net_price` conserva el publicado para descuentos y
        // visualización.
        const rawQuantity = Number(item.quantity);
        const safeQuantity =
          Number.isFinite(rawQuantity) && rawQuantity > 0 ? rawQuantity : 1;
        const quantityDec = new Prisma.Decimal(safeQuantity);
        const unitTotals = resolveLineTotals(
          Number.isFinite(netPrice) ? netPrice : 0,
          taxInfo.taxes.map((t: any) => ({
            rate: t.rate,
            is_inclusive: t.is_inclusive,
            // F-067: la base viaja explícita cuando existe; ausente ⇒ default
            // 'fraction' del camino + regla de ambigüedad en el kernel.
            rate_basis: (t as { rate_basis?: InclusiveRateBasis } | null)?.rate_basis,
          })),
        );
        // F-061: el corto inalcanzable (ADR-04) no se persiste en silencio:
        // warn estructurado ANTES del create con orden + línea + inputs. La
        // venta NO se bloquea acá (el bloqueo vive en la numeración,
        // A.2-motor); `order_number` ya existe pero el id aún no (el create
        // viene después).
        if ((unitTotals.unclosed_residual_cents ?? 0) !== 0) {
          this.logger.warn({
            event: 'checkout.unclosed_residual_cents',
            order_number,
            line_index: index,
            store_id: RequestContextService.getStoreId() ?? null,
            product_id: item.product_id,
            product_variant_id: item.product_variant_id ?? null,
            quantity: item.quantity,
            unit_gross: netPrice,
            residual_cents: unitTotals.unclosed_residual_cents,
            invalid_inputs: unitTotals.invalid_inputs,
          });
        }
        const lineBaseDec = new Prisma.Decimal(unitTotals.base).times(
          quantityDec,
        );
        const lineTaxDec = new Prisma.Decimal(
          unitTotals.total_tax_amount,
        ).times(quantityDec);

        return {
          ...item,
          plan_line_name: planLine ? planLineName(productWithTaxes.name, planLine) : null,
          option_snapshots: lineOptions.snapshots,
          net_price: netPrice,
          base_unit_price: unitTotals.base,
          cost_price,
          tax_rate: unitTotals.total_rate,
          tax_amount_item: unitTotals.total_tax_amount,
          total_tax: Number(lineTaxDec.toFixed(2, Prisma.Decimal.ROUND_DOWN)),
          total_net: Number(lineBaseDec.toFixed(2, Prisma.Decimal.ROUND_DOWN)),
          item_taxes: unitTotals.taxes.map(
            (t, taxIndex): CheckoutLineTaxSnapshot => {
              // QUI-INC — la fila de catálogo va TIPADA: sin `as any` y sin
              // `??`. El índice es seguro POR CONSTRUCCIÓN — el kernel
              // (`resolveInclusiveClearing`) mapea 1:1 sobre el arreglo que
              // recibe, y ese arreglo es exactamente `taxInfo.taxes.map(...)`
              // unas líneas más arriba: misma longitud y mismo orden. El
              // `as any` hacía pasar por «defensivo» un acceso que ya estaba
              // garantizado, y el `?? 'iva'` de atrás fabricaba la
              // clasificación fiscal en el punto de ESCRITURA, donde ya no se
              // puede distinguir «categoría sin tipar» de «categoría INC cuyo
              // tipo nadie propagó». `calculateProductTaxes` YA lo resuelve
              // contra la fila fuente (`tax_categories.tax_type ?? iva`), que
              // es el único sitio donde ese default significa algo.
              const catalogTax: CatalogTaxRow = taxInfo.taxes[taxIndex];
              return {
                tax_rate_id: catalogTax.tax_rate_id,
                name: catalogTax.name,
                rate: t.rate,
                amount: t.amount,
                base: t.base,
                tax_type: catalogTax.tax_type,
                is_inclusive: t.is_inclusive,
              };
            },
          ),
          applied_price_tier_id: line.applied_price_tier_id,
          applied_price_tier_name_snapshot: line.applied_price_tier_name,
          stock_units_consumed: stockUnitsConsumed,
        };
      }),
    );
    await this.assertCheckoutPlanSeats(planSeatsByDeparture);

    const subtotal = this.roundMoney(
      itemsWithTaxes.reduce((sum, item) => sum + item.total_net, 0),
    );
    const total_tax = this.roundMoney(
      itemsWithTaxes.reduce((sum, item) => sum + item.total_tax, 0),
    );

    // Paso 14 — el costo cobrado SALE de la tarifa con la misma selección
    // del cotizador (`/shipping/calculate`: tipo → distancia → umbral de
    // envío gratis) y el cálculo único (`chargeForRate`: incluido ⇒ precio,
    // agregado ⇒ base + impuesto). El cliente nunca envía costos. Va ANTES
    // del snapshot para que el impuesto se calcule sobre el costo final.
    let shipping_tax_is_inclusive: boolean | null = null;
    if (selected_rate) {
      // Una reserva (plan, alquiler) se cobra al precio que calcula el servidor
      // y el cotizador vio el del catálogo: no son comparables.
      if (!dto.bookings?.length) {
        CheckoutService.assertPurchaseInRange(
          selected_rate,
          this.roundMoney(subtotal + total_tax),
        );
      }
      const type_price = CheckoutService.selectRatePriceByType(
        selected_rate,
        CheckoutService.cartWeightKg(cart_items),
      );
      const distanced_price = await this.resolveConfirmShippingCost(
        selected_rate,
        shipping_address_snapshot,
        type_price,
      );
      const rate_price = CheckoutService.applyFreeShippingThreshold(
        selected_rate,
        distanced_price,
        this.roundMoney(subtotal + total_tax),
      );
      const charge = await this.chargeCheckoutRate(
        shipping_rate_id,
        rate_price,
        store_id,
      );
      shipping_cost = charge.gross;
      shipping_tax_is_inclusive = charge.is_inclusive;
      CheckoutService.assertQuotedShippingCost(
        dto.quoted_shipping_cost,
        shipping_cost,
        selected_rate.id,
        dto.bookings?.length
          ? undefined
          : this.roundMoney(subtotal + total_tax),
      );
    }

    // Copia del impuesto del envío (tarifa elegida). Va incluido en
    // `shipping_cost`: no cambia `grand_total`.
    const shipping_tax = await this.resolveCheckoutShippingTax(
      shipping_rate_id,
      shipping_cost,
      store_id,
    );

    // F4 — comercio no responsable de IVA no puede cobrar IVA en la venta.
    // El IVA del envío cuenta igual que el de los productos.
    await this.assertCheckoutVatAllowed([
      ...itemsWithTaxes,
      CheckoutService.shippingTaxGuardLine(shipping_tax),
    ]);

    // Restaurant fire-to-kitchen deferral: prepared items with an active
    // recipe are excluded from reservation (computed once for the whole cart).
    // Se resuelve ACÁ, antes de crear la orden, porque la validación de stock
    // por presentación tiene que usar el mismo predicado que la reserva.
    // S12: los destinos ya se resolvieron arriba para este mismo carrito.
    const cartLineDestinations = earlyLineDestinations;
    const deferredPreparedProductIds =
      await this.getDeferredPreparedProductIds(cart_items, cartLineDestinations);

    // Falta de stock medida en unidades de stock: si sobra, hay que fallar
    // ANTES de crear la orden y el pago.
    // QUI-432: a combo (outside restaurants) demands and reserves the stock
    // of the products it includes, so a paid order never stalls at delivery.
    const comboDemand = await this.resolveComboDemand(
      cart_items,
      stockUnitsByIndex,
      cartLineDestinations,
    );
    await this.assertPackagedStockAvailability(
      cart_items,
      stockUnitsByIndex,
      deferredPreparedProductIds,
      cartLineDestinations,
      comboDemand,
      allowOversell,
    );

    // The guest customer is created only now: every cart/booking validation
    // above rejects first, so a refused checkout leaves no orphan customer.
    const is_guest_booking = is_guest && !!dto.bookings?.length;
    // QUI-1121: a booking made without an account must always belong to a
    // customer the store can contact, so email and phone are mandatory (same
    // rule as the online-payment guest booking, STATION_BOOKING_014).
    if (
      is_guest_booking &&
      (!guest_customer?.email ||
        !CheckoutService.GUEST_BOOKING_EMAIL_PATTERN.test(guest_customer.email) ||
        !guest_customer.phone)
    ) {
      throw new VendixHttpException(ErrorCodes.STATION_BOOKING_014);
    }
    let guest_was_created = false;
    if (is_guest && guest_customer && store_id_ctx) {
      // With bookings the guest is matched by email only (D1): the phone
      // would attach the booking to (and rewrite) someone else's account.
      // It is still stored on a newly created customer.
      const resolved =
        await this.customersService.resolveGuestCustomerForCheckout(
          store_id_ctx,
          guest_customer,
          is_guest_booking ? { match_by_phone: false } : undefined,
        );
      resolved_customer_id = resolved?.customer_id ?? null;
      guest_was_created = resolved?.was_created ?? false;
    }
    // Never create a booking without its customer.
    if (is_guest_booking && !resolved_customer_id) {
      throw new VendixHttpException(ErrorCodes.STATION_BOOKING_014);
    }

    // Recompute promotional + coupon discounts on the backend. Frontend
    // only sends the coupon code (if any); totals here are authoritative.
    const discountResult = await this.resolveCheckoutDiscounts({
      items: itemsWithTaxes.map((item) => ({
        product_id: item.product_id,
        product_variant_id: item.product_variant_id ?? null,
        quantity: item.quantity,
        net_price: item.net_price,
        applied_price_tier_id: item.applied_price_tier_id,
        stock_units_consumed: item.stock_units_consumed,
      })),
      customerId: resolved_customer_id,
      couponCode: dto.coupon_code,
      reward: this.rewardSaleOf(itemsWithTaxes, resolved_customer_id, loyaltyCard),
    });

    // F1 — contrato NUEVO (mismo kernel que el POS): el descuento se reparte
    // por línea (la promoción sólo a sus líneas, el cupón al bruto remanente),
    // se traslada a la BASE y el impuesto se recalcula sobre la base
    // descontada. Sin descuento queda `null` y la orden es la de siempre.
    const lineDiscounts = this.resolveCheckoutLineDiscounts(
      itemsWithTaxes,
      discountResult,
    );
    const order_tax_amount = lineDiscounts?.total_tax ?? total_tax;
    const order_discount_amount =
      lineDiscounts?.total_base_discount ?? discountResult.total_discount;

    // Discount base is the products subtotal BEFORE shipping. We add taxes
    // and shipping AFTER subtracting the discount, mirroring the POS flow.
    // Clamp grand_total at >= 0 in case a fixed coupon exceeds subtotal.
    const grand_total = this.roundMoney(
      Math.max(
        0,
        subtotal + order_tax_amount - order_discount_amount + shipping_cost,
      ),
    );

    // Sin frontera 5 UVT aquí: decisión de negocio, la venta online nunca se bloquea; el adquiriente se completa después.

    // Online/whatsapp para enviar: los platos KDS (`prepared`) se crean con
    // `is_takeaway=true` para que el KDS los muestre "Para llevar" (empacar).
    const markTakeawayForDelivery = this.shouldMarkTakeawayForDelivery(
      dto.channel === 'whatsapp' ? 'whatsapp' : 'ecommerce',
      delivery_type,
    );
    // Guest solo-nombre: sin cliente resuelto el nombre viaja como alias.
    const guest_customer_alias = CheckoutService.resolveGuestCustomerAlias(
      guest_customer,
      resolved_customer_id,
    );
    // What the visitor typed stays on the order and its bookings: a guest
    // checkout never rewrites the matched customer's profile.
    const guest_contact = is_guest ? toGuestContactColumns(guest_customer) : null;
    // The typed document also stays on the order as contact data (bookings
    // have no document). A guest order is invoiced to Consumidor Final
    // (`is_guest_checkout`), even when linked to an existing customer, unless
    // the buyer added invoice data: then `createGuestOrderArtifacts` records
    // it as sent and the invoice goes to that data (QUI-1227).
    const guest_document = is_guest ? toGuestDocumentColumns(guest_customer) : null;
    // Every scheduled booking (station or not) reserves before order/payment
    // creation: a scheduled sale cannot exist without its slot, so any
    // allocation error aborts checkout without leaving a payable order.
    const stationBookings = (dto.bookings ?? []).filter((booking) =>
      stationRequiredKeys.has(
        `${booking.product_id}:${booking.product_variant_id ?? ''}`,
      ),
    );
    const openBookings = (dto.bookings ?? []).filter(
      (booking) =>
        !stationRequiredKeys.has(
          `${booking.product_id}:${booking.product_variant_id ?? ''}`,
        ),
    );
    const createdBookingIds: number[] = [];
    try {
      for (const booking of stationBookings) {
        // A time-rated rental is booked on the station that was quoted.
        let bookingStationId = booking.station_id ?? undefined;
        if (!bookingStationId && this.rentalQuote) {
          const rentalProduct = await this.prisma.products.findFirst({
            where: { id: booking.product_id },
            select: { rental_pricing_mode: true },
          });
          if (rentalProduct?.rental_pricing_mode === 'station_rate') {
            bookingStationId =
              (await this.resolveRentalStationId(booking.product_id)) ?? undefined;
          }
        }
        const created = await this.reservationsService.create({
          customer_id: resolved_customer_id ?? undefined,
          product_id: booking.product_id,
          product_variant_id: booking.product_variant_id,
          station_id: bookingStationId,
          provider_id: booking.provider_id,
          date: booking.date,
          start_time: booking.start_time,
          end_time: booking.end_time,
          notes: booking.notes?.trim() || undefined,
          channel: order_channel_enum.ecommerce,
          skip_order_creation: true,
          // Modo Plan: a plan with station keeps the group and departure it was priced with.
          pax_adults: booking.pax_adults,
          pax_children: booking.pax_children,
          departure_id: booking.departure_id,
        }, { checkoutPlanLine: true });
        createdBookingIds.push(created.id);
      }
      // Services without station are reserved here too: a scheduled line can
      // never end up as an order without its booking. They are linked to the
      // order together with the station ones below.
      for (const booking of openBookings) {
        const created = await this.reservationsService.create({
          customer_id: resolved_customer_id ?? undefined,
          product_id: booking.product_id,
          product_variant_id: booking.product_variant_id,
          date: booking.date,
          start_time: booking.start_time,
          end_time: booking.end_time,
          notes: booking.notes?.trim() || undefined,
          channel: order_channel_enum.ecommerce,
          skip_order_creation: true,
          skip_availability_check: false,
          // Modo Plan: group and departure travel with the booking (ignored by any other service).
          pax_adults: booking.pax_adults,
          pax_children: booking.pax_children,
          departure_id: booking.departure_id,
        }, { checkoutPlanLine: true });
        createdBookingIds.push(created.id);
      }
    } catch (error) {
      await this.cancelCheckoutBookings(createdBookingIds);
      throw CheckoutService.toCheckoutBookingError(error);
    }

    // store_id y customer_id (user_id) se inyectan automáticamente
    const createOrder = async (tx: CheckoutOrderTx) => {
      const created = await tx.orders.create({
          data: {
            order_number,
            customer_id: resolved_customer_id,
            customer_alias: guest_customer_alias,
            ...(guest_contact ?? {}),
            ...(guest_document ?? {}),
            ...(is_guest ? { is_guest_checkout: true } : {}),
            // Canal unificado CP-tienda-checkout-whatsapp: "Finalizar por
            // WhatsApp" recorre este mismo núcleo con channel='whatsapp'; el
            // endpoint legacy POST /whatsapp sigue creando channel='whatsapp'
            // por su propio camino hasta su deprecación.
            channel: dto.channel === 'whatsapp' ? 'whatsapp' : 'ecommerce',
            currency: cart_currency,
            subtotal_amount: subtotal,
            tax_amount: order_tax_amount,
            discount_amount: order_discount_amount,
            // QUI-1492 — solo un premio: con él, cancelar, reactivar y cobrar saben moverlo.
            ...(discountResult.coupon?.reward_code
              ? {
                  coupon_id: discountResult.coupon.coupon_id,
                  coupon_code: discountResult.coupon.reward_code,
                }
              : {}),
            shipping_cost: shipping_cost,
            shipping_method_id: shipping_method_id,
            shipping_rate_id: shipping_rate_id,
            // Copia congelada del impuesto del envío (vacía sin tarifa gravada).
            ...shipping_tax,
            // Paso 14 — modo de la tarifa que produjo la copia (null = sin
            // impuesto o histórico).
            shipping_tax_is_inclusive,
            delivery_type: delivery_type,
            grand_total: grand_total,
            // B8 (release-855): `remaining_balance`/`total_paid` default to 0 in
            // the schema, which reads as "nothing owed". For a contra-entrega
            // order that made the dispatch treat it as prepaid (no COD
            // collection) and the order auto-finished unpaid. Scoped to
            // ON_DELIVERY only: online/transfer methods keep their historical
            // shape (their confirmation settles the order).
            // QUI-1543: también los pedidos sin forma de pago (pago o envío
            // por acordar), que nadie ha cobrado.
            ...(without_payment ||
            payment_method?.system_payment_method?.processing_mode ===
              payment_processing_mode_enum.ON_DELIVERY
              ? { total_paid: 0, remaining_balance: grand_total }
              : {}),
            shipping_address_id,
            shipping_address_snapshot,
            state: 'pending_payment',
            // QUI-887 (rev 867, re-review) — la observación del comprador va a
            // `notes` (columna visible: el POS ya la escribe ahí y el KDS la lee
            // de ahí). El aviso operativo de envío pendiente vive SOLO en
            // `internal_notes`: con envío pendiente es SOLO el aviso — si llevara
            // también la observación, el detalle mostraría el mismo texto en Nota
            // y en Staff. Sin envío pendiente conserva la observación y el detalle
            // oculta Staff cuando iguala a Nota.
            notes: dto.notes?.trim() || undefined,
            internal_notes: dto.pending_shipping_assignment
              ? 'Pedido por WhatsApp con envío pendiente de asignar. Contactar al comprador para acordar el método y costo de envío.'
              : dto.pending_payment_agreement
              ? 'Pedido por WhatsApp sin forma de pago. Contactar al comprador para acordar el pago.'
              : dto.notes?.trim() || undefined,
            placed_at: new Date(),
            order_items: {
              create: itemsWithTaxes.map((item, itemIndex) => ({
                // Snapshot congelado de adiciones (solo si la línea las tiene).
                ...(item.option_snapshots.length
                  ? {
                      order_item_options: {
                        create: item.option_snapshots.map((option) => ({
                          store_id: store_id_ctx!,
                          ...option,
                        })),
                      },
                    }
                  : {}),
                // Online/whatsapp para enviar: el plato KDS se empaca.
                is_takeaway:
                  markTakeawayForDelivery &&
                  (item as any).product?.product_type === 'prepared',
                ...this.destinationCreateFields(
                  cartLineDestinations[itemsWithTaxes.indexOf(item)],
                ),
                product_id: item.product_id,
                product_variant_id: item.product_variant_id,
                product_name: item.plan_line_name ?? item.product.name,
                variant_sku: item.product_variant?.sku,
                variant_attributes: item.product_variant?.attributes
                  ? JSON.stringify(item.product_variant.attributes)
                  : null,
                quantity: item.quantity,
                unit_price: item.base_unit_price,
                total_price: item.total_net,
                tax_rate: item.tax_rate,
                tax_amount_item:
                  lineDiscounts?.lines[itemIndex].tax_amount_item ??
                  item.tax_amount_item,
                // F1: descuento de BASE de la línea (contrato nuevo). NULL =
                // sin descuento, la orden queda como siempre.
                ...(lineDiscounts
                  ? {
                      discount_amount: lineDiscounts.lines[itemIndex].discount_amount,
                      // Bruto unitario PUBLICADO (pre-descuento), igual que el POS.
                      // Con el contrato nuevo `tax_amount_item` es post-descuento y
                      // ya no sirve para reconstruir el bruto en las vistas del
                      // comprador (resumen, cuenta, comprobante).
                      final_unit_price: this.roundMoney(
                        item.base_unit_price + item.tax_amount_item,
                      ),
                    }
                  : {}),
                cost_price: item.cost_price,
                notes: (item as any).notes?.trim() || null,
                // Snapshot de la presentación aplicada. `stock_units_consumed` queda
                // en null cuando no hubo empaque, para distinguir "no aplica" de
                // "empaque de 1" igual que en el resto de los flujos de venta.
                applied_price_tier_id: item.applied_price_tier_id,
                applied_price_tier_name_snapshot:
                  item.applied_price_tier_name_snapshot,
                stock_units_consumed: item.stock_units_consumed,
                order_item_taxes: {
                  create: item.item_taxes.map((t, taxIndex) => ({
                    tax_rate_id: t.tax_rate_id,
                    tax_name: t.name,
                    tax_rate: t.rate,
                    tax_amount:
                      lineDiscounts?.lines[itemIndex].tax_amounts[taxIndex] ??
                      t.amount * item.quantity,
                    tax_type: t.tax_type,
                    // A.4 (F-002): el flag viaja por fila (N filas por tasa).
                    // QUI-INC — sin `?? false`. `CheckoutLineTaxSnapshot` ya lo
                    // declara obligatorio y el kernel lo devuelve por tasa: el
                    // default local sólo podía enmascarar un hueco del productor,
                    // y `is_inclusive` decide cómo parte el XML DIAN la línea
                    // (ADR-03), así que un `false` inventado descuadra el
                    // documento con los importes cuadrando igual.
                    is_inclusive: t.is_inclusive,
                  })),
                },
              })),
            },
          },
          include: {
            order_items: true,
          },
      });
      await this.takeRewardInTx(
        tx, created, discountResult.coupon, resolved_customer_id, grand_total,
      );
      await recordTriggerEvent(tx, 'order.created', {
        store_id: created.store_id,
        order_id: created.id,
        order_number: created.order_number,
        grand_total: created.grand_total,
        currency: created.currency,
        channel: created.channel,
      });
      return created;
    };
    const order: Awaited<ReturnType<typeof createOrder>> =
      await this.prisma.$transaction(createOrder).catch(async (error) => {
      await this.cancelCheckoutBookings(createdBookingIds);
      throw error;
    });

    // All scheduled bookings pre-exist here; checkouts without them skip the
    // link transaction entirely (an empty $transaction is a wasted roundtrip).
    if (createdBookingIds.length > 0) {
      try {
        await this.prisma.$transaction(async (tx) => {
          for (const bookingId of createdBookingIds) {
            const linked = await tx.bookings.updateMany({
              where: { id: bookingId, store_id: order.store_id, order_id: null },
              data: { order_id: order.id, ...(guest_contact ?? {}), updated_at: new Date() },
            });
            if (linked.count !== 1) throw new VendixHttpException(ErrorCodes.SERVICE_BOOKING_001);
          }
        });
      } catch (error) {
        await this.cancelUnfinishedOrder(order);
        await this.cancelCheckoutBookings(createdBookingIds);
        throw error;
      }
    }

    // Pedido programado: toma el cupo bajo el bloqueo de la tienda. Si otro
    // cliente ganó el último cupo entre la validación previa y aquí, la orden
    // se cancela igual que con una reserva de servicio que no se pudo enlazar.
    if (dto.schedule) {
      try {
        await this.prisma.$transaction((tx) =>
          this.scheduledOrdersService!.createForOrder(tx, {
            store_id: order.store_id,
            order_id: order.id,
            schedule: dto.schedule!,
            delivery_type: order.delivery_type,
            user_id: user_id ?? null,
          }),
        );
      } catch (error) {
        await this.cancelUnfinishedOrder(order);
        await this.cancelCheckoutBookings(createdBookingIds);
        throw error;
      }
    }

    // Persist applied promotions + coupon usage. We do this OUTSIDE the order
    // create call so the snapshot/coupon flow doesn't tangle with order_items
    // nested writes — they live under different scoped clients (store vs
    // ecommerce) and need transparent error handling per promo.
    await this.persistPromotionsAndCoupon({
      orderId: order.id,
      customerId: resolved_customer_id,
      quote: discountResult.quote,
      coupon: discountResult.coupon,
    });

    // QUI-1217: the buyer's permissions are recorded only once the order
    // exists, so a refused checkout (coupon, stock, booking) records nothing.
    await this.recordCheckoutConsent(store_id_ctx, resolved_customer_id, dto, {
      authenticated: !is_guest,
      created: guest_was_created,
    });

    // Emit order.created event for notifications
    this.eventEmitter.emit('order.created', {
      store_id: order.store_id,
      order_id: order.id,
      order_number: order.order_number,
      grand_total: Number(order.grand_total),
      currency: order.currency,
      channel: order.channel,
    });

    // QUI-995: production orders for the sale's `production` lines.
    await requestProductionSaleSync(
      this.eventEmitter as any,
      this.logger,
      { order_id: order.id },
    );

    // Upload payment receipt to S3 if the selected method is bank_transfer
    // and the customer attached a file. For any other method (voucher included:
    // the datáfono is charged on delivery or pickup) we ignore the file silently (don't upload, don't fail) so generic
    // checkout requests don't break if the frontend keeps sending one.
    //
    // NOTE: If `payments.create` (below) fails AFTER a successful upload,
    // the S3 object will be orphaned. We intentionally don't implement
    // cleanup here — orphaned receipts are cheap to bulk-purge offline and
    // adding rollback would complicate the happy path. Tracked as a
    // follow-up (see plan webpage-annotations-jiggly-pond.md §1.3).
    const cancelWithoutPayment = async () => {
      await this.cancelUnfinishedOrder(order);
      await this.cancelCheckoutBookings(createdBookingIds);
      // Pedido programado: la orden cancelada libera su franja.
      if (dto.schedule) {
        await this.scheduledOrdersService
          ?.cancelForOrder(order.id, 'Pago no registrado')
          .catch(() => undefined);
      }
      // QUI-995: the production orders created by the sync above follow the
      // cancelled sale (nothing was produced yet: release).
      await requestProductionSaleSync(
        this.eventEmitter as any,
        this.logger,
        {
          order_id: order.id,
          store_id: order.store_id,
          disposition: 'release',
          reason: 'Pago no registrado',
        },
        PRODUCTION_SALE_CANCELLED_EVENT,
      );
    };
    // QUI-1492 — sin comprobante o sin cuenta de destino no hay pago: con un premio, el
    // pedido se cierra ya, o la persona no podría intentarlo otra vez con él.
    const giveRewardBack = async (error: unknown): Promise<never> => {
      if (discountResult.coupon?.reward_code) await cancelWithoutPayment();
      throw error;
    };
    let receipt_s3_key: string | null = null;
    let receipt_uploaded_at: Date | null = null;
    const receiptEligibleMethodType =
      payment_method?.system_payment_method.type === 'bank_transfer';

    if (file && receiptEligibleMethodType) {
      receipt_s3_key = await this.uploadCheckoutReceipt(file).catch(giveRewardBack);
      receipt_uploaded_at = new Date();
    }

    // QUI-728 — valida y resuelve la cuenta bancaria destino ANTES de crear
    // el pago. El DTO puede traer `bank_account_id` solo cuando el método es
    // `bank_transfer` o `voucher`; el resto de métodos lo ignoran. La
    // validación reusa la misma lógica que el POS / cobros en tienda (mismo
    // `PaymentGatewayService.resolveAndValidateBankAccount`) para que las dos
    // superficies nunca discrepen sobre qué cuenta es válida.
    let resolved_bank_account_id: number | null = null;
    if (dto.bank_account_id != null) {
      // Se le pasa el cliente de la vitrina: con el suyo por defecto
      // (`StorePrismaService`) esta llamada respondía 403 a todo comprador
      // anónimo — `bank_accounts` es org-scoped y el contexto público solo
      // resuelve `store_id`. La validación de organización y tienda la sigue
      // haciendo el gateway, igual que para el POS.
      const resolved = await this.paymentGateway.resolveAndValidateBankAccount(
        dto.bank_account_id,
        store_id ?? 0,
        this.prisma,
      ).catch(giveRewardBack);
      resolved_bank_account_id = resolved.id;
    }

    // store_id y customer_id se inyectan automáticamente.
    // QUI-728 — capturamos el `id` del pago recién creado para devolverlo al
    // comprador en la respuesta y permitirle releer su comprobante más tarde
    // (solo si subió archivo — sin `receipt_s3_key` no hay qué re-leer).
    // pending_shipping_assignment: sin payment_method_id no hay pago que
    // registrar — la tienda cobra por fuera del sistema tras acordar envío.
    // QUI-1492 — un premio dejó el pedido en $0: Wompi y Addi no cobran $0, así que no
    // nace un pago que nadie podría terminar (el de Addi, al vencer, cancelaría el pedido).
    const nothing_to_pay = discountResult.coupon?.reward_code != null && grand_total <= 0;
    const skips_gateway =
      nothing_to_pay &&
      ['wompi', 'addi'].includes(payment_method?.system_payment_method?.type ?? '');
    let created_payment: { id: number } | null = null;
    if (!without_payment && !skips_gateway) {
      created_payment = await this.prisma.payments.create({
        data: {
          order_id: order.id,
          amount: grand_total,
          currency: cart_currency,
          state: 'pending',
          store_payment_method_id: dto.payment_method_id,
          receipt_s3_key,
          receipt_uploaded_at,
          bank_account_id: resolved_bank_account_id,
        },
        select: { id: true },
      }).catch(async (error) => {
        await cancelWithoutPayment();
        throw error;
      });
    }
    const payment_id_with_receipt: number | null =
      receipt_s3_key && created_payment ? created_payment.id : null;

    // Bucle POR ÍNDICE: dos líneas del mismo producto en presentaciones
    // distintas son dos reservas independientes, y la suma de ambas es lo que
    // debe salir del inventario.
    for (let index = 0; index < cart_items.length; index++) {
      const item = cart_items[index];
      const comboParts = comboDemand[index];
      if (
        !comboParts &&
        !this.shouldReserveStock(
          item,
          deferredPreparedProductIds,
          cartLineDestinations[index],
        )
      )
        continue;
      try {
        // QUI-432: a combo reserves each included product under the same
        // order reference; the delivery commit consumes those reservations.
        const targets = comboParts ?? [
          {
            product_id: item.product_id,
            product_variant_id: item.product_variant_id ?? null,
            units: stockUnitsByIndex[index] ?? item.quantity,
          },
        ];
        for (const target of targets) {
          if (allowOversell && !this.requiresExistence(item.product, true)) {
            await this.reserveWithOversell(order, target);
            continue;
          }
          // P3.4: Resolves to central warehouse when org scope = ORGANIZATION,
          // otherwise falls back to the legacy per-product default location.
          const location_id = await this.resolveReservationLocationId({
            product_id: target.product_id,
            product_variant_id: target.product_variant_id,
          });
          await this.stockLevelManager.reserveStock(
            target.product_id,
            target.product_variant_id || undefined,
            location_id,
            // Reservar en la unidad MÍNIMA. Vender 1 bulto de 50 kg reserva 50, no
            // 1: el commit posterior descuenta `stock_units_consumed ?? quantity`,
            // así que reservar `quantity` dejaría la reserva y el descuento en
            // números distintos y el inventario se desincronizaría.
            target.units,
            'order',
            order.id,
            undefined,
            false, // Already validated stock above
          );
        }
      } catch (error) {
        // QUI-557/559: mismo criterio que el POS. Un error de stock es una
        // respuesta de negocio, no un incidente. Tragarlo dejaba la orden creada
        // con HTTP 200 y CERO reserva: las mismas unidades quedaban vendibles
        // para el siguiente checkout, o sea sobreventa silenciosa sin necesidad
        // de carrera. Y el guard que se comía era justamente el piso duro de
        // `reserveStock`, que el docblock de QUI-557 nombra al checkout como
        // caso de "debe fallar fuerte en vez de corromper la fila". Los fallos
        // genuinos de infraestructura conservan la tolerancia previa.
        if (error instanceof VendixHttpException) {
          // #1512 r1 P2-2: the bookings were created and linked before this loop;
          // a rejected checkout must not leave an orphan order holding their slots.
          await this.compensateStockFailure(order, createdBookingIds, created_payment?.id ?? null, dto.schedule != null);
          throw this.publicReserveError(error, item.product?.name, allowOversell);
        }

        this.logger.warn(
          `Stock reservation failed for product ${item.product_id}: ${error.message}`,
        );
      }
    }


    // QUI-1484 — contra entrega queda confirmado al pedir: el pago llega con la
    // entrega, así que la cocina lo recibe ya (si la tienda lo pidió así).
    if (
      created_payment &&
      payment_method?.system_payment_method?.processing_mode ===
        payment_processing_mode_enum.ON_DELIVERY
    ) {
      requestKitchenAutoFire(this.eventEmitter, {
        store_id: order.store_id,
        order_id: order.id,
        source: order.channel === 'whatsapp' ? 'delivery_chat' : 'online',
      });
    }

    // pending_shipping_assignment: nunca facturar DIAN automáticamente — el
    // envío ($0 en este punto) todavía no está acordado con el comprador, y
    // una factura con costo de envío en cero sería incorrecta. Tampoco con el
    // pago por acordar: la factura declara la forma de pago.
    const invoice_id =
      without_payment || is_guest
        ? null
        : await this.createInvoiceIfConfigured(order.id);
    const guestArtifacts = is_guest
      ? await this.createGuestOrderArtifacts(order.id, guest_customer)
      : null;

    // QUI-1406: with Addi the cart waits for the approval, so a customer who is not
    // approved can pay another way (`AddiPaymentsService` empties it).
    if (
      !is_guest &&
      (skips_gateway || payment_method?.system_payment_method?.type !== 'addi')
    ) {
      // QUI-628: stamp the cart as converted BEFORE clearCart so the cart row
      // preserves the conversion link. clearCart wipes the items + subtotal
      // but leaves the cart row, so converted_order_id survives.
      // Guard: markCartConverted requires a non-null user id; if resolution
      // came back null even on a non-guest path (shouldn't happen, but the
      // type system can't prove it), skip the stamp and let the cart age out
      // as abandoned naturally instead of throwing.
      if (resolved_customer_id != null) {
        await this.cart_service.markCartConverted(resolved_customer_id, order.id);
      }
      // store_id y user_id se resuelven automáticamente
      await this.cart_service.clearCart();
    }

    return {
      order_id: order.id,
      order_number: order.order_number,
      customer_id: (order as any).customer_id ?? resolved_customer_id ?? null,
      customer_alias:
        (order as any).customer_alias ?? guest_customer_alias ?? null,
      // Contrato numérico: Prisma devuelve Decimal (serializa como string);
      // el storefront tipa `total: number` (auditoría D.3).
      total: this.roundMoney(Number(order.grand_total)),
      subtotal,
      // Aditivo: subtotal con impuesto (suma de líneas brutas = subtotal + impuesto).
      subtotal_gross: this.roundMoney(
        itemsWithTaxes.reduce(
          (sum, item) =>
            sum + this.roundMoney(item.total_net + item.total_tax),
          0,
        ),
      ),
      tax_amount: total_tax,
      discount_amount: discountResult.total_discount,
      promotion_discount: discountResult.promotion_discount,
      coupon_discount: discountResult.coupon_discount,
      shipping_cost,
      state: order.state,
      // QUI-1492 — la tienda en línea confirma el pedido sin abrir la pasarela.
      nothing_to_pay,
      // QUI-728 — ancla para que el comprador pueda releer su comprobante
      // mediante `GET /ecommerce/payments/:paymentId/receipt-url`. Solo se
      // devuelve cuando el comprador efectivamente subió un archivo; sin
      // `receipt_s3_key` no hay comprobante que re-leer.
      payment_id: payment_id_with_receipt,
      public_order_token: guestArtifacts?.invoice_data_token ?? null,
      invoice_data_token: guestArtifacts?.invoice_data_token ?? null,
      invoice_id: guestArtifacts?.invoice_id ?? invoice_id,
      // Líneas para el resumen post-compra y el automensaje de WhatsApp
      // ("Finalizar por WhatsApp" arma el wa.me desde esta respuesta, no
      // desde el carrito local, para reflejar lo realmente comprado).
      items: itemsWithTaxes.map((item) => ({
        name: item.product.name,
        variant_sku: item.product_variant?.sku ?? null,
        // Aditivo: el mensaje de WhatsApp nombra la variante por sus atributos
        // («Color: Azul») y cae al SKU solo si no hay atributos. Mismo texto
        // que se persiste en `order_items.variant_attributes`.
        variant_attributes: item.product_variant?.attributes
          ? JSON.stringify(item.product_variant.attributes)
          : null,
        // Aditivo: nombres de las adiciones cobradas en la línea (el precio
        // ya las incluye), para que el mensaje diga cuáles son.
        addons: (item.option_snapshots ?? []).map((o) => o.option_name),
        quantity: item.quantity,
        unit_price: item.base_unit_price,
        total_price: item.total_net,
        // Aditivo: precio CON impuesto, lo que el cliente vio en la web
        // (base + impuesto). `tax_amount_item` es POR UNIDAD; `total_tax`
        // ya es de línea.
        unit_price_gross: this.roundMoney(
          item.base_unit_price + item.tax_amount_item,
        ),
        total_price_gross: this.roundMoney(item.total_net + item.total_tax),
      })),
      channel: dto.channel === 'whatsapp' ? 'whatsapp' : 'ecommerce',
      message: 'Order placed successfully',
    };
  }

  /**
   * QUI-728 — devuelve una URL prefirmada (TTL 5 min) al comprobante de
   * transferencia/voucher subido por el comprador en el checkout. Solo el
   * dueño del pago puede releerlo: el `EcommercePrismaService` inyecta
   * automáticamente `customer_id = user_id` desde ALS en `payments`, así que
   * un `findFirst` sin `where` adicional ya está acotado al comprador
   * autenticado. Si el `id` no le pertenece, devuelve null y el handler
   * lanza 404 sin distinguir «no existe» de «no es tuyo» (mismo shape que
   * el patrón admin en `OrdersService.getPaymentReceiptUrl`).
   *
   * Sin migración: `content_type` no se persiste en BD; se obtiene del
   * `HEAD` del objeto S3 en cada lectura (objetos borrados → null → el
   * frontend cae al PDF como fallback).
   */
  async getPaymentReceiptUrl(paymentId: number): Promise<{
    url: string;
    expires_at: string;
    content_type: string | null;
  }> {
    const payment = await this.prisma.payments.findFirst({
      where: { id: paymentId },
      select: {
        id: true,
        order_id: true,
        receipt_s3_key: true,
        receipt_uploaded_at: true,
      },
    });

    if (!payment) {
      throw new VendixHttpException(ErrorCodes.PAY_FIND_001);
    }

    if (!payment.receipt_s3_key) {
      throw new VendixHttpException(ErrorCodes.PAY_RECEIPT_NOT_FOUND_001);
    }

    const TTL_SECONDS = 300;
    const [url, head] = await Promise.all([
      this.s3Service.getPresignedUrl(payment.receipt_s3_key, TTL_SECONDS),
      this.s3Service.headObject(payment.receipt_s3_key),
    ]);
    const expires_at = new Date(
      Date.now() + TTL_SECONDS * 1000,
    ).toISOString();

    return { url, expires_at, content_type: head?.contentType ?? null };
  }

  /**
   * El pedido directo por WhatsApp pide retiro en tienda (su tarifa o su
   * método es `pickup`). Solo decide si se omite la dirección principal; la
   * validación de tarifa/método por tienda sigue más abajo.
   */
  private async isPickupShippingRequest(
    dto: Pick<WhatsappCheckoutDto, 'shipping_rate_id' | 'shipping_method_id'>,
  ): Promise<boolean> {
    if (dto.shipping_rate_id) {
      // r8 n3: solo tarifas de la tienda en curso (más abajo se vuelve a
      // validar `shipping_zone.store_id` y se rechaza; aquí ni se considera).
      const store_id = RequestContextService.getStoreId();
      if (!store_id) return false;
      const rate = await this.store_prisma.shipping_rates.findFirst({
        where: {
          id: dto.shipping_rate_id,
          is_active: true,
          shipping_zone: { store_id },
        },
        include: { shipping_method: true },
      });
      return (
        !!rate?.shipping_method &&
        deriveDeliveryType(rate.shipping_method.type) === 'pickup'
      );
    }
    if (dto.shipping_method_id) {
      const method = await this.store_prisma.shipping_methods.findFirst({
        where: { id: dto.shipping_method_id, is_active: true },
      });
      return !!method && deriveDeliveryType(method.type) === 'pickup';
    }
    return false;
  }

  async whatsappCheckout(dto: WhatsappCheckoutDto, loyaltyCard?: string) {
    await this.assertGuestCheckoutAllowed();

    const user_id = RequestContextService.getUserId();
    const is_guest = !user_id;
    const guest_customer = this.normalizeGuestCustomer(dto.guest_customer);
    if (is_guest) CheckoutService.assertGuestCustomerData(guest_customer);

    const wa_store_id_ctx = RequestContextService.getStoreId();
    let resolved_customer_id: number | null = user_id ?? null;
    let wa_guest_was_created = false;
    if (is_guest && guest_customer && wa_store_id_ctx) {
      const resolved =
        await this.customersService.resolveGuestCustomerForCheckout(
          wa_store_id_ctx,
          guest_customer,
        );
      resolved_customer_id = resolved?.customer_id ?? null;
      wa_guest_was_created = resolved?.was_created ?? false;
    }

    // Fetch customer profile and primary address for authenticated users
    let customer_data: {
      first_name: string;
      last_name: string;
      phone: string | null;
      address: {
        address_line1: string;
        address_line2: string | null;
        city: string;
        state_province: string | null;
        country_code: string;
        postal_code: string | null;
        phone_number: string | null;
      } | null;
      email?: string | null;
      document_type?: string | null;
      document_number?: string | null;
    } | null = null;
    let shipping_address_id: number | null = null;
    let shipping_address_snapshot: any = null;

    if (dto.shipping_address) {
      shipping_address_snapshot = dto.shipping_address;
    }

    // Igual que `runCheckout`: un invitado no tiene direcciones guardadas.
    if (is_guest && dto.shipping_address_id) {
      throw new VendixHttpException(
        ErrorCodes.ECOM_CHECKOUT_001,
        'Los invitados deben enviar la dirección de envío en el checkout',
      );
    }

    if (!is_guest) {
      const user = await this.prisma.users.findUnique({
        where: { id: user_id },
        select: { first_name: true, last_name: true, phone: true },
      });

      // La dirección del pedido es la que eligió el comprador (el envío por
      // distancia se cotiza hasta ella): la guardada elegida, si no la nueva
      // en línea y, solo sin ninguna de las dos, la principal. Un pedido de
      // retiro en tienda no lleva la principal (PR #2011 r4 n3).
      // addresses is scoped by store_id + user_id automatically
      // r5 n1: solo una dirección de ENVÍO del comprador, nunca la de facturación.
      const saved_address = dto.shipping_address_id
        ? await this.prisma.addresses.findFirst({
            where: { id: dto.shipping_address_id, type: 'shipping' },
          })
        : dto.shipping_address || (await this.isPickupShippingRequest(dto))
          ? null
          : await this.prisma.addresses.findFirst({
              where: { is_primary: true, type: 'shipping' },
            });

      if (dto.shipping_address_id && !saved_address) {
        throw new VendixHttpException(
          ErrorCodes.ECOM_CHECKOUT_001,
          'La dirección de envío elegida no existe',
        );
      }

      if (saved_address) {
        shipping_address_id = saved_address.id;
        shipping_address_snapshot = {
          address_line1: saved_address.address_line1,
          address_line2: saved_address.address_line2,
          city: saved_address.city,
          state_province: saved_address.state_province,
          country_code: saved_address.country_code,
          postal_code: saved_address.postal_code,
          phone_number: saved_address.phone_number,
          latitude:
            saved_address.latitude != null
              ? Number(saved_address.latitude)
              : null,
          longitude:
            saved_address.longitude != null
              ? Number(saved_address.longitude)
              : null,
        };
      }

      if (user) {
        customer_data = {
          first_name: user.first_name || '',
          last_name: user.last_name || '',
          phone: user.phone || null,
          email: null,
          document_type: null,
          document_number: null,
          address: shipping_address_snapshot,
        };
      }
    } else if (guest_customer) {
      customer_data = {
        first_name: guest_customer.first_name || '',
        last_name: guest_customer.last_name || '',
        phone: guest_customer.phone || null,
        email: guest_customer.email || null,
        document_type: guest_customer.document_type || null,
        document_number: guest_customer.document_number || null,
        address: shipping_address_snapshot,
      };
    }

    // Build cart_items from either backend cart (authenticated) or DTO items (guest)
    let cart_items: Array<{
      product_id: number;
      product_variant_id: number | null;
      quantity: number;
      /** Presentación elegida por el comprador; `null` ⇒ default del producto. */
      applied_price_tier_id?: number | null;
      /** Nota del comprador para la línea (→ `order_items.notes`). */
      notes?: string | null;
      product: any;
      product_variant: any;
    }>;
    let cart_currency = await this.settingsService.getStoreCurrency();

    // Helper: build cart_items from DTO items (localStorage)
    const buildItemsFromDto = async () => {
      if (!dto.items || dto.items.length === 0) {
        throw new VendixHttpException(ErrorCodes.ECOM_CART_001);
      }
      return Promise.all(
        dto.items.map(async (item) => {
          const product = await this.prisma.products.findUnique({
            where: { id: item.product_id },
          });
          if (!product) {
            throw new VendixHttpException(ErrorCodes.ECOM_PRODUCT_001);
          }

          let product_variant: any = null;
          if (item.product_variant_id) {
            product_variant = await this.prisma.product_variants.findUnique({
              where: { id: item.product_variant_id },
            });
            if (
              !product_variant ||
              product_variant.product_id !== item.product_id
            ) {
              throw new VendixHttpException(ErrorCodes.ECOM_CART_002);
            }
          }

          return {
            product_id: item.product_id,
            product_variant_id: item.product_variant_id || null,
            quantity: item.quantity,
            // Mismo normalizado que el checkout web: la presentación elegida
            // viaja con el nombre que persiste `cart_items`.
            applied_price_tier_id: item.price_tier_id ?? null,
            notes: item.notes?.trim() || null,
            product,
            product_variant,
          };
        }),
      );
    };

    if (is_guest) {
      // Guest checkout: items come from the DTO (frontend localStorage)
      cart_items = await buildItemsFromDto();
    } else {
      // Authenticated checkout: try backend cart first, fallback to DTO items
      const cart = await this.prisma.carts.findFirst({
        include: {
          cart_items: {
            include: {
              product: true,
              product_variant: true,
            },
          },
        },
      });

      if (cart && cart.cart_items.length > 0) {
        cart_items = CheckoutService.applyDtoItemNotes(
          cart.cart_items,
          dto.items,
        );
        cart_currency = cart.currency;
      } else if (dto.items && dto.items.length > 0) {
        // Fallback: user has items in localStorage but backend cart is empty
        cart_items = await buildItemsFromDto();
      } else {
        throw new VendixHttpException(ErrorCodes.ECOM_CART_001);
      }
    }

    // Este endpoint heredado cobra el producto solo: una línea con adiciones
    // elegidas se rechaza en vez de perderlas. La tienda paga por el checkout,
    // también por WhatsApp. Su DTO no admite `option_ids` (un invitado que las
    // mande recibe 400), así que solo las trae el carrito guardado.
    for (const item of cart_items) {
      if ((item as { option_ids?: number[] | null }).option_ids?.length) {
        throw new VendixHttpException(
          ErrorCodes.OPT_SELECTION_INVALID,
          'Los productos con adiciones se pagan desde el carrito de la tienda.',
        );
      }
    }

    // r5 P3-6: this legacy endpoint has no people, event or booking: it would charge a
    // plan at its catalog price. A plan is paid in the store checkout (server quote).
    if (cart_items.some((item) => isPlanSale(item.product, item.product_variant))) {
      throw new VendixHttpException(ErrorCodes.SERVICE_PLAN_032);
    }

    // Strict carta schedule gate (same OR window semantics as the public menu).
    await this.assertCartItemsWithinMenuWindows(cart_items);

    // QUI-1406: before looking at the stock, which that order still keeps apart.
    if (user_id) await this.closeOrdersWaitingAddi(user_id);

    // QUI-999: ecommerce always takes the matrix default (no cashier choice).
    const earlyLineDestinations =
      await this.resolveCartLineDestinations(cart_items);

    // QUI-1363: «Permitir sobreventa», una sola lectura para todo el pedido.
    const allowOversell = await this.allowsOversell();

    for (const [earlyIndex, item] of cart_items.entries()) {
      const productVariantCount = await this.prisma.product_variants.count({
        where: { product_id: item.product_id },
      });

      if (productVariantCount > 0 && !item.product_variant_id) {
        throw new VendixHttpException(ErrorCodes.ECOM_CART_002);
      }

      // Sold-out invariant (mirror of checkout B3): un plato con is_sellable=false
      // (marcado agotado desde la carta) no puede checkearse. Cubre el path
      // guest/localStorage de whatsappCheckout, que construye items desde DTO
      // sin pasar por cart.addItem. Mismo ECOM_PRODUCT_002 que cart.addItem.
      if (
        !item.product ||
        item.product.is_sellable !== true ||
        item.product.is_ingredient === true ||
        !isSaleNature(item.product.usage_nature)
      ) {
        throw new VendixHttpException(
          ErrorCodes.ECOM_PRODUCT_002,
          `Product ${item.product?.name ?? item.product_id} is sold out and cannot be checked out`,
        );
      }

      // Production lines never touch their own stock (QUI-999).
      const shouldTrack =
        this.requiresExistence(item.product, allowOversell) &&
        lineConsumesOwnStock({
          fulfillment_destination:
            earlyLineDestinations[earlyIndex]?.destination ?? null,
        }) &&
        this.stockValidatorService.resolveEffectiveTracking(
          item.product,
          item.product_variant ?? undefined,
        );

      if (shouldTrack) {
        const availability =
          await this.stockValidatorService.validateAvailability(
            item.product_id,
            item.product_variant_id ?? undefined,
            item.quantity,
          );

        if (!availability.isAvailable) {
          const productName = item.product.name;
          const variantInfo = item.product_variant?.name
            ? ` (${item.product_variant.name})`
            : '';
          throw this.stockRejection(
            `${productName}${variantInfo}`,
            item.quantity,
            availability.available,
            allowOversell,
          );
        }
      }
    }

    const order_number = await this.generateOrderNumber();

    // QUI-648 — presentación de venta POR LÍNEA. La elección del comprador
    // (cuando el comercio habilita el selector) manda; si no la hay, rige la
    // presentación por defecto del producto; si tampoco, la cascada legacy.
    const saleUnitsByIndex = await this.resolveSaleUnitsForLines(cart_items);
    // Unidades reales de stock POR LÍNEA, alineadas por índice, para que la
    // RESERVA use el mismo número que el commit posterior
    // (`stock_units_consumed ?? quantity`). Indexar por `product_id` colapsaría
    // dos líneas del mismo producto en presentaciones distintas y reservaría
    // solo una de las dos.
    const stockUnitsByIndex: Array<number | null> = cart_items.map(() => null);

    const itemsWithTaxes = await Promise.all(
      cart_items.map(async (item, index) => {
        const productWithTaxes = await this.prisma.products.findUnique({
          where: { id: item.product_id },
          include: {
            product_tax_assignments: {
              include: {
                tax_categories: {
                  include: {
                    tax_rates: true,
                  },
                },
              },
            },
          },
        });

        // Precio de la línea, resuelto por el MISMO servicio que usan vitrina
        // y carrito. REGLA DE DINERO: con presentación, `net_unit_price` es el
        // precio del PAQUETE ENTERO y `quantity` cuenta PAQUETES, así que
        // `total = precio × quantity`. `pack_size` NUNCA multiplica dinero:
        // solo desdobla el inventario. Se pide la escala NETA (sin `taxRate`)
        // porque el checkout arma el impuesto aparte con `TaxesService`.
        const saleUnit = saleUnitsByIndex[index] ?? null;
        const line = this.storefrontPrice.resolveLine({
          product: productWithTaxes as any,
          variant: item.product_variant ?? null,
          saleUnit,
          quantity: item.quantity,
        });

        const netPrice = line.net_unit_price;

        const stockUnitsConsumed = line.stock_units_consumed;
        stockUnitsByIndex[index] = stockUnitsConsumed;

        const taxInfo = await this.taxes_service.calculateProductTaxes(
          item.product_id,
          netPrice,
        );

        const cost_price =
          item.product_variant?.cost_price != null
            ? Number(item.product_variant.cost_price)
            : productWithTaxes.cost_price != null
              ? Number(productWithTaxes.cost_price)
              : null;

        // A.2 (F-009/ADR-01 + F-077): MISMA semántica que el checkout
        // principal — la UNIDAD cierra: UNA llamada por línea sobre el bruto
        // UNITARIO, línea = qty×unidad en `Decimal`, totales reusados del
        // único resolve (F-042) y warn de residuo antes de persistir.
        const waRawQuantity = Number(item.quantity);
        const waSafeQuantity =
          Number.isFinite(waRawQuantity) && waRawQuantity > 0
            ? waRawQuantity
            : 1;
        const waQuantityDec = new Prisma.Decimal(waSafeQuantity);
        const waUnitTotals = resolveLineTotals(
          Number.isFinite(netPrice) ? netPrice : 0,
          taxInfo.taxes.map((t: any) => ({
            rate: t.rate,
            is_inclusive: t.is_inclusive,
            rate_basis: (t as { rate_basis?: InclusiveRateBasis } | null)?.rate_basis,
          })),
        );
        if ((waUnitTotals.unclosed_residual_cents ?? 0) !== 0) {
          this.logger.warn({
            event: 'checkout.unclosed_residual_cents',
            order_number,
            line_index: index,
            store_id: RequestContextService.getStoreId() ?? null,
            product_id: item.product_id,
            product_variant_id: item.product_variant_id ?? null,
            quantity: item.quantity,
            unit_gross: netPrice,
            residual_cents: waUnitTotals.unclosed_residual_cents,
            invalid_inputs: waUnitTotals.invalid_inputs,
          });
        }
        const waLineBaseDec = new Prisma.Decimal(waUnitTotals.base).times(
          waQuantityDec,
        );
        const waLineTaxDec = new Prisma.Decimal(
          waUnitTotals.total_tax_amount,
        ).times(waQuantityDec);

        return {
          ...item,
          net_price: netPrice,
          base_unit_price: waUnitTotals.base,
          cost_price,
          tax_rate: waUnitTotals.total_rate,
          tax_amount_item: waUnitTotals.total_tax_amount,
          total_tax: Number(waLineTaxDec.toFixed(2, Prisma.Decimal.ROUND_DOWN)),
          total_net: Number(waLineBaseDec.toFixed(2, Prisma.Decimal.ROUND_DOWN)),
          item_taxes: waUnitTotals.taxes.map(
            (t, taxIndex): CheckoutLineTaxSnapshot => {
              // QUI-INC — la fila de catálogo va TIPADA: sin `as any` y sin
              // `??`. El índice es seguro POR CONSTRUCCIÓN — el kernel
              // (`resolveInclusiveClearing`) mapea 1:1 sobre el arreglo que
              // recibe, y ese arreglo es exactamente `taxInfo.taxes.map(...)`
              // unas líneas más arriba: misma longitud y mismo orden. El
              // `as any` hacía pasar por «defensivo» un acceso que ya estaba
              // garantizado, y el `?? 'iva'` de atrás fabricaba la
              // clasificación fiscal en el punto de ESCRITURA, donde ya no se
              // puede distinguir «categoría sin tipar» de «categoría INC cuyo
              // tipo nadie propagó». `calculateProductTaxes` YA lo resuelve
              // contra la fila fuente (`tax_categories.tax_type ?? iva`), que
              // es el único sitio donde ese default significa algo.
              const catalogTax: CatalogTaxRow = taxInfo.taxes[taxIndex];
              return {
                tax_rate_id: catalogTax.tax_rate_id,
                name: catalogTax.name,
                rate: t.rate,
                amount: t.amount,
                base: t.base,
                tax_type: catalogTax.tax_type,
                is_inclusive: t.is_inclusive,
              };
            },
          ),
          applied_price_tier_id: line.applied_price_tier_id,
          applied_price_tier_name_snapshot: line.applied_price_tier_name,
          stock_units_consumed: stockUnitsConsumed,
        };
      }),
    );

    const subtotal = this.roundMoney(
      itemsWithTaxes.reduce((sum, item) => sum + item.total_net, 0),
    );
    const total_tax = this.roundMoney(
      itemsWithTaxes.reduce((sum, item) => sum + item.total_tax, 0),
    );

    // F4 — comercio no responsable de IVA no puede cobrar IVA en la venta.
    await this.assertCheckoutVatAllowed(itemsWithTaxes);

    // Mismo par que el checkout normal: predicado de diferimiento primero, y
    // validación de stock en unidades de stock antes de crear la orden.
    // S12: los destinos ya se resolvieron arriba para este mismo carrito.
    const cartLineDestinations = earlyLineDestinations;
    const deferredPreparedProductIds =
      await this.getDeferredPreparedProductIds(cart_items, cartLineDestinations);

    // QUI-432: a combo (outside restaurants) demands and reserves the stock
    // of the products it includes, so a paid order never stalls at delivery.
    const comboDemand = await this.resolveComboDemand(
      cart_items,
      stockUnitsByIndex,
      cartLineDestinations,
    );
    await this.assertPackagedStockAvailability(
      cart_items,
      stockUnitsByIndex,
      deferredPreparedProductIds,
      cartLineDestinations,
      comboDemand,
      allowOversell,
    );

    // Resolve promotional + coupon discounts on the backend (same source of
    // truth used by the normal checkout). Frontend never sends totals.
    const discountResult = await this.resolveCheckoutDiscounts({
      items: itemsWithTaxes.map((item) => ({
        product_id: item.product_id,
        product_variant_id: item.product_variant_id ?? null,
        quantity: item.quantity,
        net_price: item.net_price,
        applied_price_tier_id: item.applied_price_tier_id,
        stock_units_consumed: item.stock_units_consumed,
      })),
      customerId: resolved_customer_id,
      couponCode: dto.coupon_code,
      reward: this.rewardSaleOf(itemsWithTaxes, resolved_customer_id, loyaltyCard),
    });

    // Resolve optional shipping method/rate from DTO (scoped by store)
    const wa_store_id = RequestContextService.getStoreId();
    let wa_shipping_method_id: number | null = null;
    let wa_shipping_rate_id: number | null = null;
    let wa_shipping_cost = 0;
    let wa_shipping_tax_is_inclusive: boolean | null = null;
    let wa_delivery_type:
      | 'pickup'
      | 'home_delivery'
      | 'direct_delivery'
      | 'other' = 'other';

    if (dto.shipping_rate_id) {
      const rate = await this.store_prisma.shipping_rates.findFirst({
        where: { id: dto.shipping_rate_id, is_active: true },
        include: { shipping_method: true, shipping_zone: true },
      });
      if (!rate || rate.shipping_zone.store_id !== wa_store_id) {
        throw new VendixHttpException(ErrorCodes.ORD_SHIP_RATE_MISMATCH_001);
      }
      if (
        dto.shipping_method_id &&
        rate.shipping_method_id !== dto.shipping_method_id
      ) {
        throw new VendixHttpException(ErrorCodes.ORD_SHIP_RATE_MISMATCH_001);
      }
      await this.assertRateCoversAddress(
        rate,
        wa_store_id,
        shipping_address_snapshot,
      );
      wa_shipping_method_id = rate.shipping_method_id;
      wa_shipping_rate_id = rate.id;
      wa_delivery_type = deriveDeliveryType(rate.shipping_method.type);
      CheckoutService.assertPurchaseInRange(
        rate,
        this.roundMoney(subtotal + total_tax),
      );
      // Paso 14 — misma selección del cotizador + cálculo único que el
      // checkout normal (tipo → distancia → umbral → bruto). El subtotal
      // tarifado ya existe aquí, así que el costo se resuelve en el sitio.
      const wa_type_price = CheckoutService.selectRatePriceByType(
        rate,
        CheckoutService.cartWeightKg(cart_items),
      );
      const wa_distanced = await this.resolveConfirmShippingCost(
        rate,
        shipping_address_snapshot,
        wa_type_price,
      );
      const wa_rate_price = CheckoutService.applyFreeShippingThreshold(
        rate,
        wa_distanced,
        this.roundMoney(subtotal + total_tax),
      );
      const wa_charge = await this.chargeCheckoutRate(
        wa_shipping_rate_id,
        wa_rate_price,
        wa_store_id,
      );
      wa_shipping_cost = wa_charge.gross;
      wa_shipping_tax_is_inclusive = wa_charge.is_inclusive;
      CheckoutService.assertQuotedShippingCost(
        dto.quoted_shipping_cost,
        wa_shipping_cost,
        rate.id,
        this.roundMoney(subtotal + total_tax),
      );
    } else if (dto.shipping_method_id) {
      const method = await this.store_prisma.shipping_methods.findFirst({
        where: {
          id: dto.shipping_method_id,
          store_id: wa_store_id,
          is_active: true,
        },
      });
      if (!method) {
        throw new VendixHttpException(ErrorCodes.ORD_SHIP_INVALID_METHOD_001);
      }
      wa_shipping_method_id = method.id;
      wa_delivery_type = deriveDeliveryType(method.type);
    }

    // Copia del impuesto del envío (endpoint WhatsApp antiguo). La compuerta
    // F4 de productos ya corrió arriba; aquí se evalúa el IVA del envío.
    const wa_shipping_tax = await this.resolveCheckoutShippingTax(
      wa_shipping_rate_id,
      wa_shipping_cost,
      wa_store_id,
    );
    await this.assertCheckoutVatAllowed([
      CheckoutService.shippingTaxGuardLine(wa_shipping_tax),
    ]);

    // F1 — mismo contrato de descuento por línea que el checkout web.
    const lineDiscounts = this.resolveCheckoutLineDiscounts(
      itemsWithTaxes,
      discountResult,
    );
    const order_tax_amount = lineDiscounts?.total_tax ?? total_tax;
    const order_discount_amount =
      lineDiscounts?.total_base_discount ?? discountResult.total_discount;

    const grand_total = this.roundMoney(
      Math.max(
        0,
        subtotal + order_tax_amount - order_discount_amount + wa_shipping_cost,
      ),
    );

    // Sin frontera 5 UVT aquí: decisión de negocio, la venta online nunca se bloquea; el adquiriente se completa después.

    // Online/whatsapp para enviar: los platos KDS (`prepared`) se crean con
    // `is_takeaway=true` para que el KDS los muestre "Para llevar" (empacar).
    const markTakeawayForDelivery = this.shouldMarkTakeawayForDelivery(
      'whatsapp',
      wa_delivery_type,
    );
    // Mismo alias guest que el núcleo web (endpoint legacy, mismo contrato).
    const wa_guest_customer_alias = CheckoutService.resolveGuestCustomerAlias(
      guest_customer,
      resolved_customer_id,
    );
    const wa_guest_contact = is_guest ? toGuestContactColumns(guest_customer) : null;
    const wa_guest_document = is_guest ? toGuestDocumentColumns(guest_customer) : null;
    const createOrder = async (tx: CheckoutOrderTx) => {
      const created = await tx.orders.create({
          data: {
            order_number,
            customer_id: resolved_customer_id,
            customer_alias: wa_guest_customer_alias,
            ...(wa_guest_contact ?? {}),
            ...(wa_guest_document ?? {}),
            ...(is_guest ? { is_guest_checkout: true } : {}),
            channel: 'whatsapp',
            currency: cart_currency,
            subtotal_amount: subtotal,
            tax_amount: order_tax_amount,
            discount_amount: order_discount_amount,
            // QUI-1492 — solo un premio: con él, cancelar, reactivar y cobrar saben moverlo.
            ...(discountResult.coupon?.reward_code
              ? {
                  coupon_id: discountResult.coupon.coupon_id,
                  coupon_code: discountResult.coupon.reward_code,
                }
              : {}),
            shipping_cost: wa_shipping_cost,
            shipping_method_id: wa_shipping_method_id,
            shipping_rate_id: wa_shipping_rate_id,
            // Copia congelada del impuesto del envío (vacía sin tarifa gravada).
            ...wa_shipping_tax,
            // Paso 14 — modo de la tarifa que produjo la copia (null = sin
            // impuesto o histórico).
            shipping_tax_is_inclusive: wa_shipping_tax_is_inclusive,
            delivery_type: wa_delivery_type,
            grand_total: grand_total,
            // B8 (release-855): same reasoning as the normal checkout path —
            // no `payments` row is created for WhatsApp checkout at all, so the
            // schema default (`remaining_balance=0`) is even more wrong here:
            // nothing has ever been collected for this order.
            total_paid: 0,
            remaining_balance: grand_total,
            shipping_address_id,
            shipping_address_snapshot,
            state: 'created',
            internal_notes: dto.notes,
            // QUI-887 — igual que el checkout normal: la observación del
            // comprador va a la columna visible `notes` para que el KDS la lea.
            notes: dto.notes?.trim() || undefined,
            placed_at: new Date(),
            order_items: {
              create: itemsWithTaxes.map((item, itemIndex) => ({
                // Online/whatsapp para enviar: el plato KDS se empaca.
                is_takeaway:
                  markTakeawayForDelivery &&
                  (item as any).product?.product_type === 'prepared',
                ...this.destinationCreateFields(
                  cartLineDestinations[itemsWithTaxes.indexOf(item)],
                ),
                product_id: item.product_id,
                product_variant_id: item.product_variant_id,
                product_name: item.product.name,
                variant_sku: item.product_variant?.sku,
                variant_attributes: item.product_variant?.attributes
                  ? JSON.stringify(item.product_variant.attributes)
                  : null,
                quantity: item.quantity,
                unit_price: item.base_unit_price,
                total_price: item.total_net,
                tax_rate: item.tax_rate,
                tax_amount_item:
                  lineDiscounts?.lines[itemIndex].tax_amount_item ??
                  item.tax_amount_item,
                // F1: descuento de BASE de la línea (contrato nuevo). NULL =
                // sin descuento, la orden queda como siempre.
                ...(lineDiscounts
                  ? {
                      discount_amount: lineDiscounts.lines[itemIndex].discount_amount,
                      // Bruto unitario PUBLICADO (pre-descuento), igual que el POS.
                      // Con el contrato nuevo `tax_amount_item` es post-descuento y
                      // ya no sirve para reconstruir el bruto en las vistas del
                      // comprador (resumen, cuenta, comprobante).
                      final_unit_price: this.roundMoney(
                        item.base_unit_price + item.tax_amount_item,
                      ),
                    }
                  : {}),
                cost_price: item.cost_price,
                notes: (item as any).notes?.trim() || null,
                // Snapshot de la presentación aplicada. `stock_units_consumed` queda
                // en null cuando no hubo empaque, para distinguir "no aplica" de
                // "empaque de 1" igual que en el resto de los flujos de venta.
                applied_price_tier_id: item.applied_price_tier_id,
                applied_price_tier_name_snapshot:
                  item.applied_price_tier_name_snapshot,
                stock_units_consumed: item.stock_units_consumed,
                order_item_taxes: {
                  create: item.item_taxes.map((t, taxIndex) => ({
                    tax_rate_id: t.tax_rate_id,
                    tax_name: t.name,
                    tax_rate: t.rate,
                    tax_amount:
                      lineDiscounts?.lines[itemIndex].tax_amounts[taxIndex] ??
                      t.amount * item.quantity,
                    tax_type: t.tax_type,
                    // A.4 (F-002): el flag viaja por fila (N filas por tasa).
                    // QUI-INC — sin `?? false`. `CheckoutLineTaxSnapshot` ya lo
                    // declara obligatorio y el kernel lo devuelve por tasa: el
                    // default local sólo podía enmascarar un hueco del productor,
                    // y `is_inclusive` decide cómo parte el XML DIAN la línea
                    // (ADR-03), así que un `false` inventado descuadra el
                    // documento con los importes cuadrando igual.
                    is_inclusive: t.is_inclusive,
                  })),
                },
              })),
            },
          },
          include: {
            order_items: true,
          },
      });
      await this.takeRewardInTx(
        tx, created, discountResult.coupon, resolved_customer_id, grand_total,
      );
      await recordTriggerEvent(tx, 'order.created', {
        store_id: created.store_id,
        order_id: created.id,
        order_number: created.order_number,
        grand_total: created.grand_total,
        currency: created.currency,
        channel: created.channel,
      });
      return created;
    };
    const order: Awaited<ReturnType<typeof createOrder>> =
      await this.prisma.$transaction(createOrder);

    // Persist promotions + coupon usage (WhatsApp checkout shares the same
    // discount source of truth as the normal checkout flow).
    await this.persistPromotionsAndCoupon({
      orderId: order.id,
      customerId: resolved_customer_id,
      quote: discountResult.quote,
      coupon: discountResult.coupon,
    });

    // QUI-1217: recorded only once the order exists (as in the normal checkout).
    await this.recordCheckoutConsent(wa_store_id_ctx, resolved_customer_id, dto, {
      authenticated: !is_guest,
      created: wa_guest_was_created,
    });

    // Emit order.created event for notifications
    this.eventEmitter.emit('order.created', {
      store_id: order.store_id,
      order_id: order.id,
      order_number: order.order_number,
      grand_total: Number(order.grand_total),
      currency: order.currency,
      channel: order.channel,
    });

    // QUI-995: production orders for the sale's `production` lines.
    await requestProductionSaleSync(
      this.eventEmitter as any,
      this.logger,
      { order_id: order.id },
    );

    // Bucle POR ÍNDICE: dos líneas del mismo producto en presentaciones
    // distintas son dos reservas independientes, y la suma de ambas es lo que
    // debe salir del inventario.
    for (let index = 0; index < cart_items.length; index++) {
      const item = cart_items[index];
      const comboParts = comboDemand[index];
      if (
        !comboParts &&
        !this.shouldReserveStock(
          item,
          deferredPreparedProductIds,
          cartLineDestinations[index],
        )
      )
        continue;
      try {
        // QUI-432: a combo reserves each included product under the same
        // order reference; the delivery commit consumes those reservations.
        const targets = comboParts ?? [
          {
            product_id: item.product_id,
            product_variant_id: item.product_variant_id ?? null,
            units: stockUnitsByIndex[index] ?? item.quantity,
          },
        ];
        for (const target of targets) {
          if (allowOversell && !this.requiresExistence(item.product, true)) {
            await this.reserveWithOversell(order, target);
            continue;
          }
          // P3.4: Resolves to central warehouse when org scope = ORGANIZATION,
          // otherwise falls back to the legacy per-product default location.
          const location_id = await this.resolveReservationLocationId({
            product_id: target.product_id,
            product_variant_id: target.product_variant_id,
          });
          await this.stockLevelManager.reserveStock(
            target.product_id,
            target.product_variant_id || undefined,
            location_id,
            // Reservar en la unidad MÍNIMA. Vender 1 bulto de 50 kg reserva 50, no
            // 1: el commit posterior descuenta `stock_units_consumed ?? quantity`,
            // así que reservar `quantity` dejaría la reserva y el descuento en
            // números distintos y el inventario se desincronizaría.
            target.units,
            'order',
            order.id,
            undefined,
            false, // Already validated stock above
          );
        }
      } catch (error) {
        // Mismo criterio que el checkout principal: el error de stock sube.
        if (error instanceof VendixHttpException) {
          // QUI-1492: este pedido queda creado, como siempre; con un premio se cancela,
          // o el premio quedaría apartado en una compra que la persona vio fallar.
          if (discountResult.coupon?.reward_code) {
            await this.compensateStockFailure(order, [], null, false);
          }
          throw this.publicReserveError(error, item.product?.name, allowOversell);
        }

        this.logger.warn(
          `Stock reservation failed for product ${item.product_id}: ${error.message}`,
        );
      }
    }

    // Only clear backend cart for authenticated users
    if (!is_guest) {
      // QUI-628: stamp the cart as converted BEFORE clearCart so the cart
      // row preserves the conversion link (see the ecommerce flow above).
      if (resolved_customer_id != null) {
        await this.cart_service.markCartConverted(resolved_customer_id, order.id);
      }
      await this.cart_service.clearCart();
    }

    const invoice_id = is_guest
      ? null
      : await this.createInvoiceIfConfigured(order.id);
    const guestArtifacts = is_guest
      ? await this.createGuestOrderArtifacts(order.id, guest_customer)
      : null;

    return {
      order_id: order.id,
      order_number: order.order_number,
      customer_id: (order as any).customer_id ?? resolved_customer_id ?? null,
      customer_alias:
        (order as any).customer_alias ?? wa_guest_customer_alias ?? null,
      total: order.grand_total,
      public_order_token: guestArtifacts?.invoice_data_token ?? null,
      invoice_data_token: guestArtifacts?.invoice_data_token ?? null,
      invoice_id: guestArtifacts?.invoice_id ?? invoice_id,
      subtotal: subtotal,
      // Aditivo: subtotal con impuesto (líneas brutas no canceladas; al crear
      // no hay canceladas, igual que `subtotal`).
      subtotal_gross: this.roundMoney(
        order.order_items
          .filter((oi) => !oi.cancelled_at)
          .reduce((sum, oi) => sum + this.grossLineTotal(oi), 0),
      ),
      tax: total_tax,
      // Discounts surfaced so the WhatsApp UI / order detail can render
      // the promo + coupon lines without recomputing on the client.
      discount_amount: discountResult.total_discount,
      promotion_discount: discountResult.promotion_discount,
      coupon_discount: discountResult.coupon_discount,
      shipping_cost: wa_shipping_cost,
      item_count: cart_items.reduce((sum, i) => sum + i.quantity, 0),
      items: order.order_items.map((oi) => ({
        name: oi.product_name,
        variant_sku: oi.variant_sku,
        // Aditivo: atributos de la variante para nombrarla en el mensaje.
        variant_attributes: oi.variant_attributes ?? null,
        quantity: oi.quantity,
        unit_price: Number(oi.unit_price),
        total_price: Number(oi.total_price),
        // Aditivo: precio CON impuesto, lo que el cliente vio en la web.
        // `tax_amount_item` persistido es POR UNIDAD; la línea = × cantidad
        // (mismo truncado ROUND_DOWN que `total_tax` del cálculo).
        unit_price_gross: this.roundMoney(
          oi.final_unit_price != null
            ? Number(oi.final_unit_price)
            : Number(oi.unit_price) + Number(oi.tax_amount_item ?? 0),
        ),
        total_price_gross: this.grossLineTotal(oi),
        // [resid-fiscal] — Aditivo. El FE pinta la línea tachada con
        // distintivo "Cancelado" cuando `cancelled_at != null` y oculta
        // precio/impuestos en ese caso. Camino principal en restaurante:
        // el comensal cancela desde el QR ANTES de confirmar.
        cancelled_at: oi.cancelled_at ?? null,
        cancellation_reason: oi.cancellation_reason ?? null,
      })),
      state: order.state,
      customer: customer_data,
      message: 'Order placed successfully via WhatsApp',
    };
  }

  /**
   * Orden online/whatsapp para enviar -> los platos que van al KDS se empacan.
   *
   * La cocina es quien empaca, y el KDS solo muestra el badge "Para llevar"
   * desde `order_items.is_takeaway`. Una orden de delivery que llega sin ese
   * flag hace que el plato se sirva en loza. Por eso el checkout marca
   * `is_takeaway=true` en la creacion cuando:
   *   - `channel` es online (`ecommerce`) o `whatsapp`, y
   *   - `delivery_type` es de envio (`home_delivery` u `other`/custom).
   * `pickup` (para recoger), `direct_delivery` (mostrador) y `dine_in` (mesa)
   * no entran: no son ordenes para enviar.
   *
   * El flag es por item y solo se marca en platos KDS
   * (`product_type='prepared'`): la mercancia retail/bebidas nunca pasa por
   * cocina, asi que su flag no afecta al KDS y se deja intacto.
   */
  private shouldMarkTakeawayForDelivery(
    channel: string,
    delivery_type: string,
  ): boolean {
    const isOnlineChannel = channel === 'ecommerce' || channel === 'whatsapp';
    const isSendOrder =
      delivery_type === 'home_delivery' || delivery_type === 'other';
    return isOnlineChannel && isSendOrder;
  }

  private async generateOrderNumber(): Promise<string> {
    // Obtener store_id del contexto
    const store_id = RequestContextService.getStoreId();

    if (!store_id) {
      throw new VendixHttpException(ErrorCodes.AUTH_CONTEXT_001);
    }

    const store = await this.prisma.stores.findUnique({
      where: { id: store_id },
      select: { store_code: true },
    });

    const store_code = store?.store_code || 'EC';
    const date = new Date();
    const date_str = date.toISOString().slice(2, 10).replace(/-/g, '');

    const start_of_day = new Date(date);
    start_of_day.setUTCHours(0, 0, 0, 0);
    const end_of_day = new Date(date);
    end_of_day.setUTCHours(23, 59, 59, 999);

    // IMPORTANTE: Usar store_prisma para contar TODAS las órdenes de la tienda,
    // no solo las del usuario actual (que es lo que haría this.prisma.orders.count)
    const count = await this.store_prisma.orders.count({
      where: {
        store_id,
        created_at: {
          gte: start_of_day,
          lte: end_of_day,
        },
      },
    });

    const sequence = String(count + 1).padStart(4, '0');
    return `${store_code}-${date_str}-${sequence}`;
  }

  /**
   * Prepare Wompi payment data for the frontend Widget.
   * This endpoint is accessible from eCommerce context (customer JWT + x-store-id header).
   */
  async prepareWompiPayment(dto: {
    order_id: number;
    amount: number;
    currency?: string;
    customer_email?: string;
    redirect_url?: string;
    public_order_token?: string;
  }) {
    const order = await this.store_prisma.orders.findFirst({
      where: { id: dto.order_id },
      select: {
        id: true,
        customer_id: true,
        grand_total: true,
        currency: true,
      },
    });

    if (!order) {
      throw new NotFoundException('No se encontró la orden');
    }

    await this.assertOrderAccess(
      dto.order_id,
      order.customer_id,
      dto.public_order_token,
    );

    // Find Wompi payment method for this store
    const wompiMethod = await this.store_prisma.store_payment_methods.findFirst(
      {
        where: {
          state: 'enabled',
          system_payment_method: { type: 'wompi' },
        },
        include: { system_payment_method: true },
      },
    );

    if (!wompiMethod?.custom_config) {
      throw new BadRequestException(
        'Wompi no está configurado para esta tienda',
      );
    }

    const config = this.paymentEncryption.decryptConfig(
      wompiMethod.custom_config as Record<string, any>,
      'wompi',
    );

    const wompiConfig = {
      public_key: config.public_key,
      private_key: config.private_key,
      events_secret: config.events_secret || '',
      integrity_secret: config.integrity_secret || '',
      environment:
        (config.environment as WompiEnvironment) || WompiEnvironment.SANDBOX,
    };

    const storeId = RequestContextService.getStoreId();
    const client = this.wompiClientFactory.getClient(
      `store-${storeId}`,
      wompiConfig,
    );

    // Resolve the most-recent payment row for this order so we can REUSE its
    // gateway_reference if one was already issued (e.g. user refreshed the
    // checkout page mid-flow). Reusing the reference means the Wompi widget
    // shows the SAME pending transaction instead of creating a parallel one,
    // which would orphan the original reference and confuse webhook lookup.
    const existingPayment = await this.store_prisma.payments.findFirst({
      where: { order_id: dto.order_id },
      include: {
        store_payment_method: {
          include: { system_payment_method: true },
        },
      },
      orderBy: { created_at: 'desc' },
    });

    if (!existingPayment) {
      throw new BadRequestException(
        'No existe un pago pendiente para esta orden',
      );
    }

    const paymentMethodType =
      existingPayment.store_payment_method?.system_payment_method?.type;
    const paymentMethodProvider =
      existingPayment.store_payment_method?.system_payment_method?.provider;
    if (paymentMethodType !== 'wompi' && paymentMethodProvider !== 'wompi') {
      throw new BadRequestException('La orden no fue creada con Wompi');
    }

    let reference: string;
    if (existingPayment?.gateway_reference) {
      await assertNotPaidInPreviousAccount(
        this.wompiClientFactory,
        `store-${storeId}`,
        wompiAccounts(wompiMethod.custom_config, this.paymentEncryption),
        existingPayment,
      );
      // Reuse — don't overwrite. The widget + webhook + force-confirm will
      // all key off this same reference.
      reference = existingPayment.gateway_reference;
      // Conectores keeps the keys by the last attempt (QUI-1405).
      await this.store_prisma.payments.updateMany({
        where: { id: existingPayment.id, state: 'pending' },
        data: { updated_at: new Date() },
      });
    } else {
      reference = `vendix_${storeId}_${dto.order_id}_${Date.now()}`;
      // Persist on the existing pending payment row (don't overwrite
      // transaction_id — that's the placeholder/real-Wompi-id field).
      await this.store_prisma.payments.update({
        where: { id: existingPayment.id },
        data: {
          gateway_reference: reference,
          updated_at: new Date(),
        },
      });
    }

    const amountInCents = Math.round(Number(order.grand_total) * 100);
    const currency = order.currency || dto.currency || 'COP';

    const integritySignature = client.generateIntegritySignature(
      reference,
      amountInCents,
      currency,
    );

    // Validate redirect_url against the store's registered domains to
    // prevent open-redirect / phishing — the user lands wherever the
    // attacker's frontend tells Wompi to send them otherwise. We accept
    // ONLY the store's own domain_settings hostnames (custom domain or
    // Vendix subdomain) as valid parents.
    const safeRedirectUrl = await this.validateRedirectUrl(
      dto.redirect_url,
      storeId ?? null,
    );

    const tokens = await client.getAcceptanceTokens();

    return {
      public_key: config.public_key,
      currency,
      amount_in_cents: amountInCents,
      reference,
      signature_integrity: integritySignature,
      redirect_url: safeRedirectUrl,
      acceptance_token: tokens.acceptance_token,
      accept_personal_auth: tokens.personal_auth_token,
      customer_email: dto.customer_email || '',
    };
  }

  /**
   * Validate the customer-supplied redirect URL.
   *
   *  - Empty / undefined: allowed (Wompi falls back to its own success page).
   *  - In production: MUST be HTTPS.
   *  - Host MUST belong to the store's `domain_settings` (or be a
   *    subdomain of one of them). This blocks open-redirect /
   *    phishing — an attacker can't trick the widget into sending the
   *    user to `https://attacker.com/?paid=true`.
   *
   * Throws BadRequestException (Spanish message — user-visible via the
   * widget callback chain) on any violation.
   */
  async validateRedirectUrl(
    rawUrl: string | undefined,
    storeId: number | null,
  ): Promise<string> {
    if (!rawUrl) return '';

    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      throw new BadRequestException('La URL de redirección no es válida');
    }

    const isProd = process.env.NODE_ENV === 'production';
    if (isProd && parsed.protocol !== 'https:') {
      throw new BadRequestException(
        'La URL de redirección debe usar HTTPS en producción',
      );
    }

    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new BadRequestException(
        'La URL de redirección debe usar http o https',
      );
    }

    if (!storeId) {
      // No store context — reject conservatively in prod, allow in dev.
      if (isProd) {
        throw new BadRequestException(
          'No se puede validar la URL de redirección sin contexto de tienda',
        );
      }
      return rawUrl;
    }

    // Allowed hosts: every domain registered to this store.
    // Note: `domain_settings` is global; we use the unscoped client
    // through `store_prisma` is fine because we always filter by
    // store_id below.
    const domains = await this.store_prisma.domain_settings.findMany({
      where: { store_id: storeId },
      select: { hostname: true },
    });
    const allowed = domains
      .map((d) => (d.hostname ?? '').toLowerCase())
      .filter((h) => h.length > 0);

    // Always allow the platform's own root domain in dev (so the dev
    // ecommerce served from localhost / vendix.app works).
    const host = parsed.hostname.toLowerCase();
    const isAllowed = allowed.some((h) => host === h || host.endsWith(`.${h}`));

    if (!isAllowed) {
      // In dev, log + allow; in prod, hard reject.
      if (!isProd) {
        this.logger.warn(
          `redirect_url host '${host}' is not registered for store ${storeId}; allowed=[${allowed.join(',')}] (dev mode — permitted)`,
        );
        return rawUrl;
      }
      throw new BadRequestException(
        'La URL de redirección no pertenece a un dominio autorizado de la tienda',
      );
    }

    return rawUrl;
  }

  /**
   * Force-confirm a Wompi payment for an order by polling the Wompi API
   * directly. Used when the customer returns from the Wompi widget — the
   * frontend calls this so the order/payment state reflects reality even if
   * the webhook hasn't arrived yet (it's a fallback for the canonical
   * webhook flow, not a replacement).
   *
   * Lookup priority for the Wompi transaction:
   *   1. payments.transaction_id (real Wompi id, set if any prior webhook landed)
   *   2. payments.gateway_reference (Vendix reference) -> GET /transactions/?reference=
   *
   * Returns the canonical payment state plus a flag indicating whether the
   * payment was already in a terminal state.
   */
  async confirmWompiPayment(
    orderId: number,
    publicOrderToken?: string,
  ): Promise<{
    state: string;
    orderState: string;
    transactionId: string | null;
    alreadyConfirmed: boolean;
    message?: string;
  }> {
    // Use store-scoped client: customer-auth requests carry the resolved
    // store context, and we want defense in depth — the order MUST belong
    // to the store the customer is browsing.
    const order = await this.store_prisma.orders.findFirst({
      where: { id: orderId },
      select: { customer_id: true, state: true, store_id: true },
    });

    if (!order) {
      throw new NotFoundException('No se encontró la orden');
    }

    await this.assertOrderAccess(orderId, order.customer_id, publicOrderToken);

    const payment = await this.store_prisma.payments.findFirst({
      where: { order_id: orderId },
      include: {
        store_payment_method: {
          include: { system_payment_method: true },
        },
      },
      orderBy: { created_at: 'desc' },
    });

    if (!payment) {
      throw new NotFoundException('No payment record found for this order');
    }

    const paymentMethodType =
      payment.store_payment_method?.system_payment_method?.type;
    const paymentMethodProvider =
      payment.store_payment_method?.system_payment_method?.provider;
    if (paymentMethodType !== 'wompi' && paymentMethodProvider !== 'wompi') {
      throw new BadRequestException('La orden no fue creada con Wompi');
    }

    // Idempotency: if payment is already in a terminal state, skip the
    // Wompi roundtrip and return current state.
    const terminal = [
      'succeeded',
      'captured',
      'failed',
      'cancelled',
      'refunded',
    ];
    if (terminal.includes(payment.state)) {
      return {
        state: payment.state,
        orderState: order?.state ?? 'unknown',
        transactionId: payment.transaction_id,
        alreadyConfirmed: true,
      };
    }

    // The keys of the payment's own method, even if it was turned off or
    // disconnected meanwhile: the customer already paid (QUI-1405).
    const customConfig = payment.store_payment_method?.custom_config;
    if (!customConfig) {
      throw new BadRequestException(
        'Wompi no está configurado para esta tienda',
      );
    }

    const storeId = RequestContextService.getStoreId();
    const client = wompiLookup(
      this.wompiClientFactory,
      `store-${storeId ?? 'unknown'}`,
      wompiAccounts(customConfig, this.paymentEncryption),
      payment.created_at,
    );

    // Try to fetch the Wompi transaction:
    //   1. By real transaction id if we already have it
    //   2. By Vendix reference (the canonical case for early-state payments)
    let txn: any = null;
    const placeholderRe = /^[a-z_]+_\d{10,}_[a-z0-9]+$/i;

    if (
      payment.transaction_id &&
      !placeholderRe.test(payment.transaction_id) &&
      // Wompi ids are typically `<digits>-<digits>-<digits>`; the placeholder
      // shape `wompi_<ts>_<rand>` is excluded by the regex above.
      payment.transaction_id.length > 0
    ) {
      try {
        const response = await client.getTransaction(payment.transaction_id);
        if (response?.data?.id) {
          txn = response.data;
        }
      } catch (err) {
        this.logger.warn(
          `Wompi getTransaction failed: ${(err as Error).message}`,
        );
      }
    }

    if (!txn) {
      const reference = payment.gateway_reference || payment.transaction_id;
      if (!reference) {
        throw new BadRequestException(
          'No Wompi reference or transaction id available to confirm this payment',
        );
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
        this.logger.warn(
          `Wompi getTransactionsByReference failed: ${(err as Error).message}`,
        );
      }
    }

    if (!txn) {
      // Wompi doesn't know this reference yet (e.g. user closed widget before
      // submitting). Don't error — the payment row stays pending and the
      // webhook (if any) will still arrive.
      this.logger.log(
        `confirmWompiPayment: no Wompi transaction found for order=${orderId} ref=${payment.gateway_reference}`,
      );
      return {
        state: payment.state,
        orderState: 'pending_payment',
        transactionId: payment.transaction_id,
        alreadyConfirmed: false,
        message: 'No transaction recorded at gateway yet',
      };
    }

    // Apply the txn through the shared webhook-handler logic so we don't
    // duplicate state mapping, idempotency checks, or order-cancel side effects.
    const mappedState = await this.webhookHandler.applyWompiTransaction(txn, order.store_id);

    // Reload payment + order to return the canonical post-apply state.
    const finalPayment = await this.store_prisma.payments.findUnique({
      where: { id: payment.id },
      select: { state: true, transaction_id: true, order_id: true },
    });
    const finalOrder = finalPayment
      ? await this.store_prisma.orders.findUnique({
          where: { id: finalPayment.order_id },
          select: { state: true },
        })
      : null;

    return {
      state: finalPayment?.state ?? mappedState ?? payment.state,
      orderState: finalOrder?.state ?? 'unknown',
      transactionId: finalPayment?.transaction_id ?? payment.transaction_id,
      alreadyConfirmed: false,
    };
  }

  /**
   * Validate, sanitize, and upload a checkout receipt to S3. Returns the
   * S3 key (relative path; no bucket) ready to be persisted on the
   * `payments` row. Throws `VALIDATION_FILE_TYPE` for missing/null MIME or
   * a MIME outside the whitelist.
   *
   * Path shape:
   *   organizations/{org_slug}-{org_id}/stores/{store_slug}-{store_id}/receipts/{YYYY}/{MM}/{uuid}-{sanitized_filename}
   *
   * `sanitized_filename` only keeps `[a-zA-Z0-9._-]`; everything else is
   * replaced with `_` to keep keys safe (S3 accepts more, but the helper's
   * isSafeS3Key guard rejects path-traversal and we want predictable URLs
   * if these keys ever leak into logs).
   */
  private async uploadCheckoutReceipt(
    file: Express.Multer.File,
  ): Promise<string> {
    const mime = file.mimetype;
    if (
      !mime ||
      !CheckoutService.RECEIPT_ALLOWED_MIME_TYPES.includes(mime)
    ) {
      throw new VendixHttpException(ErrorCodes.VALIDATION_FILE_TYPE);
    }

    const store_id = RequestContextService.getStoreId();
    if (!store_id) {
      throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    }

    // `stores` NO está scopeado: en `EcommercePrismaService` es uno de los
    // getters globales (`get stores() { return this.baseClient.stores }`),
    // así que un `findFirst` sin `where` devuelve la PRIMERA tienda de la
    // tabla, no la del contexto. Con eso, el comprobante de un comprador de
    // una tienda terminaba guardado bajo el prefijo S3 de otro tenant
    // (observado: un pago de Roku escrito en
    // `organizations/fashion-retail-3/stores/fashion-online-7/receipts/...`).
    // El filtro por `store_id` tiene que ser explícito.
    const store = await this.prisma.stores.findUnique({
      where: { id: store_id },
      select: {
        id: true,
        slug: true,
        organization_id: true,
      },
    });
    if (!store) {
      throw new VendixHttpException(ErrorCodes.STORE_FIND_001);
    }

    const organization = await this.store_prisma.organizations.findUnique({
      where: { id: store.organization_id },
      select: { id: true, slug: true },
    });
    if (!organization) {
      throw new VendixHttpException(ErrorCodes.ORG_FIND_001);
    }

    const basePath = this.s3PathHelper.buildReceiptPath(
      { id: organization.id, slug: organization.slug },
      { id: store.id, slug: store.slug },
    );

    const now = new Date();
    const year = String(now.getUTCFullYear());
    const month = String(now.getUTCMonth() + 1).padStart(2, '0');

    const safeFilename = this.sanitizeReceiptFilename(file.originalname);
    const key = `${basePath}/${year}/${month}/${crypto.randomUUID()}-${safeFilename}`;

    await this.s3Service.uploadFile(file.buffer, key, mime);
    return key;
  }

  /**
   * Strip every character that isn't `[a-zA-Z0-9._-]` from a user-supplied
   * filename. Empty / undefined names collapse to `receipt`. We never
   * include the original path — just the leaf name.
   */
  private sanitizeReceiptFilename(name: string | undefined | null): string {
    const base = (name ?? '').split(/[\\/]/).pop() ?? '';
    const sanitized = base.replace(/[^a-zA-Z0-9._-]/g, '_');
    return sanitized.length > 0 ? sanitized : 'receipt';
  }

  /**
   * Segunda validación de stock, esta vez en UNIDADES DE STOCK y AGREGADA.
   *
   * Dos defectos distintos que se arreglan en el mismo lugar porque comparten
   * el número que se valida:
   *
   * 1. **Escala.** La validación temprana del carrito mide `item.quantity`
   *    (paquetes), pero la reserva descuenta `stock_units_consumed`: vender 1
   *    bulto de 50 kg validaba contra 1 y reservaba 50. Con 10 kg en bodega el
   *    carrito pasaba y `reserveStock` reventaba DESPUÉS de crear la orden y el
   *    pago, dejando una orden huérfana con HTTP de error.
   *
   * 2. **Agregación.** Con selector de presentación, "1 bulto + 3 kilos de
   *    cemento" son dos líneas del MISMO producto que compiten por el MISMO
   *    stock. Validarlas por separado deja pasar un carrito donde cada línea
   *    cabe pero la suma no, y las dos reservas juntas sobrevenden. Por eso la
   *    demanda se suma por `(product_id, product_variant_id)` — que es la
   *    granularidad real del inventario— antes de preguntar disponibilidad.
   *    Este agregado NO es el colapso por producto que hay que evitar: el
   *    estado de la línea (precio, tarifa, unidades) sigue viviendo por índice;
   *    lo único que se agrupa es la DEMANDA contra una existencia compartida.
   *
   * `stockUnitsByIndex` está alineado por índice con `cart_items`; `null`
   * significa "sin desdoblamiento paquete↔unidad", y esa línea demanda su
   * `quantity` tal cual.
   *
   * Usa el MISMO predicado que el bucle de reserva (`shouldReserveStock`) para
   * que la validación y la reserva no puedan discrepar sobre qué líneas cuentan.
   */
  private async assertPackagedStockAvailability(
    cart_items: any[],
    stockUnitsByIndex: Array<number | null>,
    deferredPreparedProductIds: Set<number>,
    lineDestinations: Array<ResolvedLineDestination | null> = [],
    comboDemand: Array<ComboReservationTarget[] | null> = [],
    allowOversell = false,
  ): Promise<void> {
    if (cart_items.length === 0) return;

    type StockDemand = {
      product_id: number;
      product_variant_id: number | null;
      /** Unidades de stock que exige el conjunto de líneas de esta existencia. */
      units: number;
      /** Máximo ya validado por el bucle temprano, para no repetir consultas. */
      alreadyValidated: number;
      product: any;
      product_variant: any;
    };

    const demandByStock = new Map<string, StockDemand>();

    for (let index = 0; index < cart_items.length; index++) {
      const item = cart_items[index];
      if (!this.requiresExistence(item.product, allowOversell)) continue;
      if (
        !this.shouldReserveStock(
          item,
          deferredPreparedProductIds,
          lineDestinations[index],
        )
      )
        continue;

      const units = stockUnitsByIndex[index] ?? item.quantity;
      if (!units || units <= 0) continue;

      const variantId = item.product_variant_id ?? null;
      const key = `${item.product_id}:${variantId ?? 'null'}`;
      const existing = demandByStock.get(key);
      if (existing) {
        existing.units += units;
        existing.alreadyValidated = Math.max(
          existing.alreadyValidated,
          item.quantity,
        );
      } else {
        demandByStock.set(key, {
          product_id: item.product_id,
          product_variant_id: variantId,
          units,
          alreadyValidated: item.quantity,
          product: item.product,
          product_variant: item.product_variant,
        });
      }
    }

    // QUI-432: each combo adds the demand of the products it includes, summed
    // with any line that sells the same product on its own.
    // A combo never includes serialized products, so oversell covers it whole.
    for (const parts of allowOversell ? [] : comboDemand) {
      for (const part of parts ?? []) {
        const key = `${part.product_id}:null`;
        const existing = demandByStock.get(key);
        if (existing) {
          existing.units += part.units;
        } else {
          demandByStock.set(key, {
            product_id: part.product_id,
            product_variant_id: null,
            units: part.units,
            alreadyValidated: 0,
            product: { name: part.name },
            product_variant: null,
          });
        }
      }
    }

    for (const demand of demandByStock.values()) {
      // El bucle temprano ya validó `quantity` para cada línea por separado; si
      // la demanda agregada no lo supera, no hay nada nuevo que preguntar.
      if (demand.units <= demand.alreadyValidated) continue;

      const availability =
        await this.stockValidatorService.validateAvailability(
          demand.product_id,
          demand.product_variant_id ?? undefined,
          demand.units,
        );

      if (!availability.isAvailable) {
        const productName = demand.product?.name ?? `#${demand.product_id}`;
        const variantInfo = demand.product_variant?.name
          ? ` (${demand.product_variant.name})`
          : '';
        throw this.stockRejection(
          `${productName}${variantInfo}`,
          demand.units,
          availability.available,
          allowOversell,
        );
      }
    }
  }

  /**
   * QUI-432 — per cart line (aligned by index), the tracked products a combo
   * line consumes, in stock units (`quantity per combo × combos`, rounded up).
   * `null` for every other line, for restaurant stores, for combos without an
   * active recipe, and for lines that go to production — those keep today's
   * behavior. The delivery commit (`commitComboComponents`) consumes exactly
   * these products under the same `('order', id)` reservation reference.
   */
  private async resolveComboDemand(
    cart_items: any[],
    stockUnitsByIndex: Array<number | null>,
    lineDestinations: Array<ResolvedLineDestination | null> = [],
  ): Promise<Array<ComboReservationTarget[] | null>> {
    const demand: Array<ComboReservationTarget[] | null> = cart_items.map(
      () => null,
    );
    const comboIds = cart_items
      .filter((item: any) => item?.product?.is_combo === true)
      .map((item: any) => Number(item.product_id));
    if (!comboIds.length) return demand;
    const storeId = Number(RequestContextService.getStoreId());
    const leavesByCombo = await loadComboLeaves(
      this.prisma.withoutScope(),
      storeId,
      comboIds,
    );
    if (!leavesByCombo.size) return demand;

    cart_items.forEach((item: any, index: number) => {
      const leaves = leavesByCombo.get(Number(item?.product_id));
      if (
        !leaves ||
        !lineConsumesOwnStock({
          fulfillment_destination: lineDestinations[index]?.destination ?? null,
        })
      ) {
        return;
      }
      const combos = Number(stockUnitsByIndex[index] ?? item.quantity);
      if (!(combos > 0)) return;
      const parts = leaves
        .filter((leaf) => leaf.track_inventory)
        .map((leaf) => ({
          product_id: leaf.product_id,
          product_variant_id: null,
          units: Math.ceil(leaf.quantity * combos - 1e-9),
          name: leaf.name,
        }))
        .filter((part) => part.units > 0);
      demand[index] = parts;
    });
    return demand;
  }

  private shouldReserveStock(
    item: any,
    deferredPreparedProductIds?: Set<number>,
    lineDestination?: ResolvedLineDestination | null,
  ): boolean {
    // QUI-999: a `production` line never reserves its own stock, whatever the
    // product type (a producible finished good with no stock is `physical`).
    if (
      !lineConsumesOwnStock({
        fulfillment_destination: lineDestination?.destination ?? null,
      })
    ) {
      return false;
    }
    // Restaurant fire-to-kitchen deferral: a `prepared` product with an active
    // recipe in a restaurant store must NOT reserve (nor consume) inventory at
    // checkout. Its ingredient stock is consumed at kitchen-fire. The set of
    // such product ids is precomputed once per checkout via
    // `getDeferredPreparedProductIds`. Non-restaurant stores, prepared products
    // without an active recipe, and non-prepared products are unaffected.
    if (deferredPreparedProductIds?.has(item.product_id)) {
      return false;
    }
    return this.stockValidatorService.resolveEffectiveTracking(
      item.product,
      item.product_variant ?? undefined,
    );
  }

  /**
   * Restaurant-only deferral gate for ecommerce checkout reservations.
   *
   * Mirrors the fire-to-kitchen inventory rule already implemented in
   * `order-flow.service.ts` and `payments.updateInventoryFromOrder`: in a
   * `restaurant` store, `order_items` whose product is
   * `product_type='prepared'` AND has an ACTIVE recipe do not reserve or
   * consume inventory outside of kitchen-fire. Their ingredient stock is
   * consumed at fire-to-kitchen (`kitchen-fire.service.ts`), not at checkout.
   *
   * Returns the set of `product_id`s that must be EXCLUDED from the stock
   * reservation loop. The result is intended to be computed ONCE per checkout
   * and reused across the reservation loop (no per-item DB calls).
   *
   * Strict gate — returns an empty set (no deferral, legacy behavior) when:
   * - the store is not a restaurant (`storeIsRestaurant` is false),
   * - there are no `prepared` items in the cart,
   * - no store context is available.
   *
   * Prepared products WITHOUT an active recipe keep the normal reservation
   * behavior (only prepared + active recipe is deferred).
   */
  /**
   * QUI-999 — matrix destination per cart line (aligned by index). Ecommerce
   * never carries a cashier choice, so every line takes the default. Non
   * restaurant stores and custom lines resolve to `null` (legacy behavior).
   */
  private async resolveCartLineDestinations(
    cart_items: Array<{ product_id: number }>,
  ): Promise<Array<ResolvedLineDestination | null>> {
    const store_id = RequestContextService.getStoreId();
    if (!store_id || cart_items.length === 0) {
      return cart_items.map(() => null);
    }
    return resolveLineDestinations(
      this.prisma,
      store_id,
      cart_items.map((item: any) => ({
        product_id: item.product_id,
        product_variant_id: item.product_variant_id ?? null,
        quantity: item.quantity,
      })),
    );
  }

  /** Persisted columns for a resolved destination; empty when none applies. */
  private destinationCreateFields(
    destination: ResolvedLineDestination | null | undefined,
  ): { fulfillment_destination?: string; skip_kds?: boolean } {
    if (!destination?.destination) return {};
    return {
      fulfillment_destination: destination.destination,
      skip_kds: destination.skip_kds,
    };
  }

  private async getDeferredPreparedProductIds(
    cart_items: Array<{ product_id: number; product: any }>,
    lineDestinations: Array<ResolvedLineDestination | null> = [],
  ): Promise<Set<number>> {
    const empty = new Set<number>();

    const store_id = RequestContextService.getStoreId();
    if (!store_id) {
      return empty;
    }

    // Collect prepared product ids first; if there are none we can skip the
    // store-industries lookup entirely.
    const preparedProductIds = Array.from(
      new Set(
        cart_items
          .filter((item) => item.product?.product_type === 'prepared')
          .map((item) => item.product_id),
      ),
    );
    if (preparedProductIds.length === 0) {
      return empty;
    }

    // `stores` getter is unscoped (baseClient); filter by store_id explicitly
    // for tenant safety (vendix-prisma-scopes).
    const store = await this.prisma.stores.findFirst({
      where: { id: store_id },
      select: { industries: true },
    });
    if (!storeIsRestaurant(store?.industries)) {
      return empty;
    }

    // Single query for active recipes of the prepared products. `recipes` is
    // store-scoped on `store_prisma` (scoped_client injects store_id); a
    // `findMany` with a `where` is scope-safe (not a unique op).
    const activeRecipes = await this.store_prisma.recipes.findMany({
      where: {
        product_id: { in: preparedProductIds },
        is_active: true,
      },
      select: { product_id: true },
    });

    // QUI-999: a producible dish resolved to `stock` is sold from its own
    // finished-goods stock, so it must reserve like any other product.
    const soldFromStock = new Set(
      cart_items
        .filter(
          (_item, index) => lineDestinations[index]?.destination === 'stock',
        )
        .map((item) => item.product_id),
    );
    return new Set(
      activeRecipes
        .map((r) => r.product_id)
        .filter((id) => !soldFromStock.has(id)),
    );
  }

  /**
   * Resolve the inventory location where the ecommerce reservation must be
   * placed (Plan P3.4 — auto-fulfillment for ORGANIZATION scope).
   *
   * - operating_scope = STORE → fall back to the existing per-product
   *   default location resolver. Behavior unchanged.
   * - operating_scope = ORGANIZATION → reserve at the org's central
   *   warehouse so that the eventual dispatch can move stock from central
   *   to the fulfilling store via an auto-generated transfer (single
   *   decrement at central, single increment at the store).
   *
   * Throws `CENTRAL_WAREHOUSE_NOT_CONFIGURED` (BadRequestException) when an
   * ORG-scope organization has no active central warehouse — the operator
   * MUST configure one before ecommerce orders can be reserved.
   */
  private async resolveReservationLocationId(
    item: { product_id: number; product_variant_id: number | null },
  ): Promise<number> {
    const centralWarehouseId = await this.resolveCentralWarehouseId();
    if (centralWarehouseId != null) return centralWarehouseId;

    // STORE scope (or no org context): keep legacy per-product default.
    return this.stockLevelManager.getDefaultLocationForProduct(
      item.product_id,
      item.product_variant_id ?? undefined,
    );
  }

  /** Central warehouse id under ORGANIZATION scope; `null` under STORE scope. */
  private async resolveCentralWarehouseId(): Promise<number | null> {
    const organization_id = RequestContextService.getOrganizationId();
    if (!organization_id) return null;

    const scope =
      await this.operatingScopeService.getOperatingScope(organization_id);
    if (scope !== 'ORGANIZATION') return null;

    const central =
      await this.operatingScopeService.findCentralWarehouse(organization_id);
    if (!central) {
      throw new BadRequestException({
        code: 'CENTRAL_WAREHOUSE_NOT_CONFIGURED',
        message:
          'Organization operating in ORGANIZATION scope requires a central warehouse to reserve ecommerce stock',
      });
    }
    return central.id;
  }

  // ------------------------------------ QUI-1363 «Permitir sobreventa»

  /** Store policy, always resolved server-side from the order's store. */
  private async allowsOversell(): Promise<boolean> {
    const store_id = RequestContextService.getStoreId();
    if (!store_id) return false;
    const policy =
      await this.stockValidatorService.resolveInventoryPolicy(store_id);
    return policy.allowOversell;
  }

  /** With oversell on, only serialized products still need units in stock. */
  private requiresExistence(product: any, allowOversell: boolean): boolean {
    return !allowOversell || product?.requires_serial_numbers === true;
  }

  /** With oversell on the buyer never learns about stock, not even in errors. */
  private stockRejection(
    name: string,
    requested: number,
    available: number,
    allowOversell: boolean,
  ): VendixHttpException {
    return allowOversell
      ? new VendixHttpException(
          ErrorCodes.ECOM_PRODUCT_002,
          `${name} no está disponible en este momento.`,
        )
      : new VendixHttpException(
          ErrorCodes.ECOM_CART_003,
          `Insufficient stock for ${name}: requested ${requested}, available ${available}`,
        );
  }

  /** `reserveStock` names the resulting quantity; hide it under oversell. */
  private publicReserveError(
    error: VendixHttpException,
    name: string | undefined,
    allowOversell: boolean,
  ): VendixHttpException {
    return allowOversell && error.errorCode === ErrorCodes.INV_STOCK_001.code
      ? this.stockRejection(name ?? 'El producto', 0, 0, true)
      : error;
  }

  /**
   * Same reservation route as the POS with oversell on: take what the sellable
   * locations hold and leave the remainder, negative, on a single one. The
   * whole demand is reserved exactly once under `('order', order.id)`.
   */
  private async reserveWithOversell(
    order: { id: number; store_id: number },
    target: {
      product_id: number;
      product_variant_id: number | null;
      units: number;
    },
  ): Promise<void> {
    const variantId = target.product_variant_id ?? undefined;
    const centralWarehouseId = await this.resolveCentralWarehouseId();
    let slices: Array<{ location_id: number; quantity: number }>;

    if (centralWarehouseId != null || !this.sellableStockAllocator) {
      const location_id =
        centralWarehouseId ??
        (await this.stockLevelManager.getDefaultLocationForProduct(
          target.product_id,
          variantId,
        ));
      slices = [{ location_id, quantity: target.units }];
    } else {
      const allocation = await this.sellableStockAllocator.allocateForLine(
        order.store_id,
        target.product_id,
        variantId,
        target.units,
        [],
        undefined,
        { orderId: order.id },
      );
      slices = allocation.slices;
      if (allocation.shortfall > 0) {
        const fallbackLocationId =
          allocation.slices[0]?.location_id ??
          allocation.restricted_location_ids?.[0] ??
          (await this.stockLevelManager.getDefaultLocationForProduct(
            target.product_id,
            variantId,
          ));
        slices = this.sellableStockAllocator.absorbShortfall(
          allocation,
          fallbackLocationId,
        );
        this.logger.warn(
          `Sobreventa permitida en tienda en línea — orden ${order.id}, producto ${target.product_id}: requiere ${target.units}, disponible ${allocation.available}.`,
        );
      }
    }

    for (const slice of slices) {
      await this.stockLevelManager.reserveStock(
        target.product_id,
        variantId,
        slice.location_id,
        slice.quantity,
        'order',
        order.id,
        undefined,
        false,
        undefined,
        undefined,
        false,
        slice.quantity,
        true, // allow_negative_available
      );
    }
  }
}
