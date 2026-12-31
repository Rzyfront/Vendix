import { Test, TestingModule } from '@nestjs/testing';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { CheckoutService } from './checkout.service';
import { CheckoutIdempotencyService } from './checkout-idempotency.service';
import { StorefrontPriceService } from '../shared/services/storefront-price.service';
import { EcommercePrismaService } from '../../../prisma/services/ecommerce-prisma.service';
import { StorePrismaService } from '../../../prisma/services/store-prisma.service';
import { CartService } from '../cart/cart.service';
import { TaxesService } from '../../store/taxes/taxes.service';
import { SettingsService } from '../../store/settings/settings.service';
import { StockLevelManager } from '../../store/inventory/shared/services/stock-level-manager.service';
import { StockValidatorService } from '../../store/inventory/shared/services/stock-validator.service';
import { SellableStockAllocator } from '../../store/inventory/shared/services/sellable-stock-allocator.service';
import { PriceResolverService } from '../../store/products/services/price-resolver.service';
import { WompiClientFactory } from '../../store/payments/processors/wompi/wompi.factory';
import { WompiProcessor } from '../../store/payments/processors/wompi/wompi.processor';
import { PaymentEncryptionService } from '../../store/payments/services/payment-encryption.service';
import { WebhookHandlerService } from '../../store/payments/services/webhook-handler.service';
import { PaymentGatewayService } from '../../store/payments/services/payment-gateway.service';
import { ReservationsService } from '../../store/reservations/reservations.service';
import { RentalQuoteService } from '../../store/service-stations/rental-quote/rental-quote.service';
import { ServicePlansService } from '../../store/reservations/service-plans/service-plans.service';
import { InvoiceDataRequestsService } from '../../store/invoicing/invoice-data-requests/invoice-data-requests.service';
import { InvoicingService } from '../../store/invoicing/invoicing.service';
import { OperatingScopeService } from '@common/services/operating-scope.service';
import { FiscalStatusService } from '@common/services/fiscal-status.service';
import { S3Service } from '@common/services/s3.service';
import { S3PathHelper } from '@common/helpers/s3-path.helper';
import { CustomersService } from '../../store/customers/customers.service';
import { PromotionEngineService } from '../../store/promotions/promotion-engine/promotion-engine.service';
import { CouponsService } from '../../store/coupons/coupons.service';
import { FiscalInvoiceThresholdService } from '@common/services/fiscal-invoice-threshold.service';
import { ShippingCalculatorService } from '../../store/shipping/shipping-calculator.service';
import { MenuAvailabilityCheckerService } from '../../store/menus/menu-availability-checker.service';
import { RequestContextService } from '@common/context/request-context.service';
import { ErrorCodes, VendixHttpException } from 'src/common/errors';
import { ConflictException } from '@nestjs/common';

// The durable outbox write has its own spec (workflow-trigger.fanout.spec.ts).
jest.mock('../../store/workflows/engine/workflow-trigger.outbox', () => ({
  recordTriggerEvent: jest.fn().mockResolvedValue(false),
}));

/**
 * Tests for ecommerce CheckoutService promotion/coupon recalculation.
 *
 * The service has many collaborators that aren't relevant to the discount
 * flow — they're all stubbed with no-op mocks. The interesting expectations
 * focus on:
 *  - `quoteDiscounts` is invoked with the right items/categories/customer
 *  - `coupon_code` triggers `CouponsService.validate` exactly once
 *  - `orders.create` receives the correct `subtotal_amount`, `discount_amount`
 *    and `grand_total` (= subtotal + taxes - discount + shipping)
 *  - `applyPromotion` + `registerUse` run AFTER the order is created
 *  - Wompi/manual payments use the order's `grand_total`
 *  - WhatsApp checkout shares the same logic and returns discount fields
 *  - Invalid coupon aborts the checkout with a VendixHttpException
 */

const PRODUCT_BASE = {
  id: 100,
  name: 'Producto Base',
  base_price: 10000,
  is_on_sale: false,
  sale_price: null,
  cost_price: 5000,
  product_type: 'physical',
  requires_shipping: false,
  track_inventory: false,
  // checkout() rejects any line whose product is not explicitly sellable
  // (`is_sellable !== true`), mirroring the add-to-cart gate. The fixture must
  // opt in or every promotion case dies on ECOM_PRODUCT_002 before reaching
  // the pricing logic these tests exist to cover.
  is_sellable: true,
  product_tax_assignments: [],
  weight: 1,
  // QUI-1090 / PR #1510: la cotización y el checkout de un plan leen el tipo de
  // cobro del servicio. El fixture lo declara para poder sobreescribirlo en los
  // casos de plan; en un producto físico queda null y el factor de precio es 1.
  service_pricing_type: null as string | null,
  service_duration_minutes: null as number | null,
  // QUI-1090: el caso de plan por WhatsApp marca `requires_booking`; sin el
  // campo en el fixture el override no compila (el objeto es el tipo del base).
  requires_booking: false as boolean,
};

const PRODUCT_CATEGORY = {
  ...PRODUCT_BASE,
  id: 200,
  name: 'Producto Categoria',
  base_price: 20000,
};

function buildProduct(over: Partial<typeof PRODUCT_BASE> = {}) {
  return { ...PRODUCT_BASE, ...over };
}

describe('CheckoutService - promotions and coupons', () => {
  let service: CheckoutService;
  let prisma: any;
  let storePrisma: any;
  let rentalQuote: { quote: jest.Mock };
  let servicePlans: { resolveBooking: jest.Mock; assertDepartureSeats: jest.Mock };
  // Use `any` so jest mock methods (quoteDiscounts, applyPromotion) don't
  // get filtered out by the strict shape of jest.Mocked<...>.
  let promotionEngine: any;
  let couponsService: any;
  let priceResolverService: any;
  let taxesService: any;
  let settingsService: any;
  let cartService: any;
  let invoicingService: any;
  let fiscalStatusService: any;

  const STORE_ID = 1;
  const USER_ID = 42;

  beforeEach(async () => {
    jest
      .spyOn(RequestContextService, 'getStoreId')
      .mockReturnValue(STORE_ID);
    jest.spyOn(RequestContextService, 'getUserId').mockReturnValue(USER_ID);
    jest
      .spyOn(RequestContextService, 'getOrganizationId')
      .mockReturnValue(undefined);

    // Default empty quote shape — individual tests override.
    promotionEngine = {
      // Casilla única de código: por defecto ningún código es de promoción.
      resolveDiscountCode: jest.fn().mockResolvedValue({ kind: 'none' }),
      quoteWithPromotionCode: jest.fn(),
      quoteDiscounts: jest.fn().mockResolvedValue({
        subtotal: 0,
        total_discount: 0,
        promotional_subtotal: 0,
        applied_promotions: [],
        items: [],
        order_promotions_snapshot: [],
      }),
      applyPromotion: jest.fn().mockResolvedValue(undefined),
    } as any;

    couponsService = {
      validate: jest.fn(),
      registerUse: jest.fn().mockResolvedValue(undefined),
    } as any;

    priceResolverService = {
      resolvePrice: jest.fn(({ product }: any) => ({
        unitPrice: Number(product.base_price),
        unitPriceWithTax: Number(product.base_price),
        unitBasePrice: Number(product.base_price),
      })),
    };

    taxesService = {
      calculateProductTaxes: jest.fn().mockResolvedValue({
        total_rate: 0,
        total_tax_amount: 0,
        taxes: [],
      }),
    };

    settingsService = {
      getStoreCurrency: jest.fn().mockResolvedValue('COP'),
      getSettings: jest.fn().mockResolvedValue({}),
    };

    cartService = {
      clearCart: jest.fn().mockResolvedValue({ success: true }),
      // `checkout()` y `whatsappCheckout()` marcan el carrito como convertido
      // (`checkout.service.ts:1842` y `:2513`) desde QUI-628. El doble nunca
      // se actualizó, así que la llamada reventaba con "is not a function" y
      // tumbaba la promesa antes de llegar a cualquier `expect` del camino
      // autenticado. No es parte de la compuerta de emisión: es el arnés
      // poniéndose al día con el servicio que dice medir.
      markCartConverted: jest.fn().mockResolvedValue(undefined),
    };

    // Paso 4 (unificación auto-emisión ecommerce): default `auto_emit: true`
    // preserva el comportamiento previo a la compuerta para todos los tests
    // existentes que no lo sobrescriben.
    invoicingService = {
      createFromOrder: jest.fn(),
      getEcommerceInvoicingSettings: jest
        .fn()
        .mockResolvedValue({ auto_emit: true }),
    };

    fiscalStatusService = {
      getStoreInvoicingState: jest.fn().mockResolvedValue('INACTIVE'),
    };

    // ecommerce-scoped prisma: only the operations checkout uses.
    prisma = {
      $transaction: jest.fn(async (cb: (tx: unknown) => unknown) => cb(prisma)),
      carts: { findFirst: jest.fn().mockResolvedValue(null) },
      products: {
        findUnique: jest.fn(({ where }: any) => {
          if (where.id === PRODUCT_BASE.id) return Promise.resolve(buildProduct());
          if (where.id === PRODUCT_CATEGORY.id)
            return Promise.resolve(buildProduct({ ...PRODUCT_CATEGORY }));
          return Promise.resolve(null);
        }),
      },
      product_variants: {
        findUnique: jest.fn().mockResolvedValue(null),
        count: jest.fn().mockResolvedValue(0),
      },
      store_payment_methods: {
        // CP-tienda-checkout-whatsapp: el fixture es bank_transfer porque
        // `cash` está PROHIBIDO en ecommerce (el POST lo rechaza con
        // ECOM_CHECKOUT_002 aunque esté habilitado en la tienda).
        findFirst: jest.fn().mockResolvedValue({
          id: 7,
          state: 'enabled',
          system_payment_method: {
            id: 2,
            display_name: 'Transferencia',
            type: 'bank_transfer',
            provider: 'manual',
          },
        }),
        findMany: jest.fn().mockResolvedValue([]),
      },
      // Rotura preexistente (commit multi-tarifa 28012c4d2): el núcleo usa
      // `resolveDefaultSaleUnits(this.prisma, …)` y el mock no tenía estas
      // tablas → TypeError. Sin tiers en fixtures: ambas vacías.
      product_price_tier_assignments: {
        findMany: jest.fn().mockResolvedValue([]),
      },
      product_price_tier_overrides: {
        findMany: jest.fn().mockResolvedValue([]),
      },
      addresses: {
        create: jest.fn(),
        findUnique: jest.fn(),
        findFirst: jest.fn().mockResolvedValue(null),
      },
      orders: {
        create: jest.fn(),
      },
      payments: {
        create: jest.fn().mockResolvedValue({ id: 999, state: 'pending' }),
      },
      stores: { findUnique: jest.fn().mockResolvedValue({ store_code: 'EC' }) },
      users: {
        findUnique: jest
          .fn()
          .mockResolvedValue({ first_name: 'Test', last_name: 'User', phone: null }),
      },
      bank_accounts: {
        findMany: jest.fn().mockResolvedValue([]),
      },
    };

    rentalQuote = { quote: jest.fn() };
    servicePlans = { resolveBooking: jest.fn(), assertDepartureSeats: jest.fn().mockResolvedValue(undefined) };
    storePrisma = {
      shipping_methods: {
        findMany: jest.fn().mockResolvedValue([]),
        findFirst: jest.fn(),
      },
      product_categories: {
        findMany: jest.fn(({ where }: any) => {
          const ids = where.product_id.in as number[];
          const out: Array<{ product_id: number; category_id: number }> = [];
          if (ids.includes(PRODUCT_CATEGORY.id)) {
            out.push({ product_id: PRODUCT_CATEGORY.id, category_id: 555 });
          }
          return Promise.resolve(out);
        }),
      },
      // `findFirst`: amounts read by createInvoiceIfConfigured (QUI-1160).
      orders: {
        count: jest.fn().mockResolvedValue(0),
        findFirst: jest.fn().mockResolvedValue(null),
      },
      // A12 guard: no station with a mandatory deposit unless a test says so.
      service_stations: { findFirst: jest.fn().mockResolvedValue(null) },
      shipping_rates: { findFirst: jest.fn() },
      invoices: { findFirst: jest.fn().mockResolvedValue(null) },
      invoice_resolutions: { findFirst: jest.fn().mockResolvedValue(null) },
      dian_configurations: { findFirst: jest.fn().mockResolvedValue(null) },
      invoice_data_requests: { update: jest.fn() },
      store_settings: { findUnique: jest.fn().mockResolvedValue(null) },
      organizations: { findUnique: jest.fn().mockResolvedValue(null) },
      payments: {
        findFirst: jest.fn(),
        update: jest.fn(),
        findUnique: jest.fn(),
      },
      store_payment_methods: { findFirst: jest.fn(), findMany: jest.fn().mockResolvedValue([]) },
      bank_accounts: { findMany: jest.fn().mockResolvedValue([]) },
      domain_settings: { findMany: jest.fn().mockResolvedValue([]) },
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        CheckoutService,
        { provide: EcommercePrismaService, useValue: prisma },
        { provide: StorePrismaService, useValue: storePrisma },
        { provide: CartService, useValue: cartService },
        { provide: TaxesService, useValue: taxesService },
        { provide: EventEmitter2, useValue: { emit: jest.fn() } },
        { provide: SettingsService, useValue: settingsService },
        {
          provide: StockLevelManager,
          useValue: {
            reserveStock: jest.fn().mockResolvedValue(undefined),
            getDefaultLocationForProduct: jest.fn().mockResolvedValue(1),
          },
        },
        {
          provide: StockValidatorService,
          useValue: {
            resolveInventoryPolicy: jest.fn().mockResolvedValue({ allowOversell: false }),
            resolveEffectiveTracking: jest.fn().mockReturnValue(false),
            validateAvailability: jest
              .fn()
              .mockResolvedValue({ isAvailable: true, available: 100 }),
          },
        },
        { provide: PriceResolverService, useValue: priceResolverService },
        { provide: WompiClientFactory, useValue: { getClient: jest.fn() } },
        { provide: WompiProcessor, useValue: {} },
        { provide: PaymentEncryptionService, useValue: {} },
        { provide: WebhookHandlerService, useValue: {} },
        // QUI-728 — el checkout ahora valida la cuenta bancaria destino vía
        // `PaymentGatewayService.resolveAndValidateBankAccount` antes de
        // persistir el pago. Por defecto el mock eco del id (los tests de
        // promoción/cupón no pasan `bank_account_id`).
        {
          provide: PaymentGatewayService,
          useValue: {
            resolveAndValidateBankAccount: jest.fn(async (id: number) => ({
              id,
              name: null,
              bank_name: 'mock',
              account_number: '000',
              currency: 'COP',
            })),
          },
        },
        { provide: ReservationsService, useValue: { create: jest.fn() } },
        { provide: RentalQuoteService, useValue: rentalQuote },
        { provide: ServicePlansService, useValue: servicePlans },
        {
          provide: InvoiceDataRequestsService,
          useValue: {
            createRequest: jest
              .fn()
              .mockResolvedValue({ id: 1, token: 'tok-guest' }),
          },
        },
        { provide: InvoicingService, useValue: invoicingService },
        {
          provide: OperatingScopeService,
          useValue: {
            getOperatingScope: jest.fn().mockResolvedValue('STORE'),
            findCentralWarehouse: jest.fn().mockResolvedValue(null),
          },
        },
        { provide: FiscalStatusService, useValue: fiscalStatusService },
        { provide: S3Service, useValue: { signUrl: jest.fn(), uploadFile: jest.fn(), getPresignedUrl: jest.fn().mockResolvedValue(null) } },
        {
          provide: S3PathHelper,
          useValue: { buildReceiptPath: jest.fn(() => 'receipts/test') },
        },
        {
          provide: CustomersService,
          useValue: {
            resolveGuestCustomerForCheckout: jest.fn().mockResolvedValue(null),
            recordCustomerConsent: jest.fn().mockResolvedValue(undefined),
          },
        },
        { provide: PromotionEngineService, useValue: promotionEngine },
        { provide: CouponsService, useValue: couponsService },
        {
          provide: FiscalInvoiceThresholdService,
          useValue: { assertInvoiceNotRequired: jest.fn(), evaluate: jest.fn() },
        },
        // Returns an empty Set: nothing blocked by a menu availability window,
        // so these promotion/coupon cases exercise the path they were written
        // for instead of dying on MENU_ITEM_NOT_AVAILABLE_NOW.
        {
          provide: MenuAvailabilityCheckerService,
          useValue: {
            getBlockedProductIds: jest.fn().mockResolvedValue(new Set<number>()),
          },
        },
        // Rotura preexistente (commit multi-tarifa 28012c4d2): el servicio
        // exige StorefrontPriceService y el spec no lo proveía → el módulo
        // ni siquiera instanciaba. Mock con precio base del producto.
        //
        // EL CAMPO ES `base_price`, NO `price`. La primera versión de este
        // mock leía `product?.price`, que NINGÚN fixture define: devolvía 0 y
        // el cero se propagaba a `subtotal_amount`, `grand_total` y
        // `items[].unit_price`, tumbando los 6 tests de promociones con
        // «Expected: 10000, Received: 0». El mock replica la misma precedencia
        // que la vitrina: oferta vigente si la hay, si no el precio base.
        {
          provide: StorefrontPriceService,
          useValue: {
            resolveLine: jest.fn(({ product }: any) => {
              const unitPrice = Number(
                product?.is_on_sale && product?.sale_price != null
                  ? product.sale_price
                  : (product?.base_price ?? product?.price ?? 0),
              );
              return {
              net_unit_price: unitPrice,
              gross_unit_price: unitPrice,
              compare_at_price: null,
              tax_rate: 0,
              applied_price_tier_id: null,
              applied_price_tier_name: null,
              pack_size: 1,
              stock_units_consumed: null,
              source: 'spec',
              };
            }),
          },
        },
        {
          provide: CheckoutIdempotencyService,
          useValue: {
            begin: jest.fn().mockResolvedValue({ replay: false }),
            complete: jest.fn().mockResolvedValue(undefined),
            discard: jest.fn().mockResolvedValue(undefined),
          },
        },
      ],
    }).compile();

    service = module.get<CheckoutService>(CheckoutService);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  /** The CustomersService double the checkout received. */
  function customersDouble(): { recordCustomerConsent: jest.Mock } {
    return (service as any).customersService;
  }

  function mockOrderCreate(grandTotal: number) {
    prisma.orders.create.mockImplementation(({ data }: any) =>
      Promise.resolve({
        id: 1,
        store_id: STORE_ID,
        order_number: data.order_number,
        grand_total: grandTotal,
        currency: data.currency,
        state: data.state,
        order_items: [],
      }),
    );
  }

  describe('checkout() — normal ecommerce flow', () => {
    it('B8 — contra entrega persiste remaining_balance = grand_total', async () => {
      jest.spyOn(RequestContextService, 'getUserId').mockReturnValue(undefined);
      mockOrderCreate(10000);
      prisma.store_payment_methods.findFirst.mockResolvedValueOnce({
        id: 7,
        state: 'enabled',
        system_payment_method: {
          id: 3,
          display_name: 'Contra entrega',
          type: 'cash_on_delivery',
          provider: 'manual',
          processing_mode: 'ON_DELIVERY',
        },
      });

      await service.checkout({
        payment_method_id: 7,
        items: [{ product_id: PRODUCT_BASE.id, quantity: 1 }],
        guest_customer: { first_name: 'Invitado', phone: '3001234567' },
      } as any);

      const orderArgs = prisma.orders.create.mock.calls[0][0].data;
      expect(orderArgs.total_paid).toBe(0);
      expect(orderArgs.remaining_balance).toBe(10000);
    });

    it('QUI-995 B2 — si el pago no se registra, la venta cancelada cancela su producción', async () => {
      jest.spyOn(RequestContextService, 'getUserId').mockReturnValue(undefined);
      mockOrderCreate(10000);
      prisma.orders.updateMany = jest.fn().mockResolvedValue({ count: 1 });
      prisma.payments.create.mockRejectedValueOnce(new Error('db down'));
      const emitter = (service as any).eventEmitter;
      emitter.emitAsync = jest.fn().mockResolvedValue([]);

      await expect(
        service.checkout({
          payment_method_id: 7,
          items: [{ product_id: PRODUCT_BASE.id, quantity: 1 }],
          guest_customer: { first_name: 'Invitado', phone: '3001234567' },
        } as any),
      ).rejects.toThrow('db down');

      expect(prisma.orders.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ state: 'cancelled' }) }),
      );
      expect(emitter.emitAsync).toHaveBeenCalledWith('production.sale_cancelled', {
        order_id: 1,
        store_id: STORE_ID,
        disposition: 'release',
        reason: 'Pago no registrado',
      });
    });

    describe('QUI-1227 — datos del invitado en el checkout', () => {
      const createRequest = () =>
        (service as any).invoiceDataRequestsService.createRequest as jest.Mock;

      it.each([
        ['sin número', { first_name: 'Ana' }, 'El número es obligatorio para comprar sin registro'],
        ['sin nombre', { phone: '3001234567' }, 'El nombre es obligatorio para comprar sin registro'],
        [
          'NIT sin razón social',
          { first_name: 'Ana', last_name: 'Gil', phone: '3001234567', document_type: 'NIT', document_number: '900123456' },
          'La razón social es obligatoria para facturar a un NIT',
        ],
        [
          'CC sin apellido',
          { first_name: 'Ana', phone: '3001234567', document_type: 'CC', document_number: '1020304050' },
          'El apellido es obligatorio para la factura a tu nombre',
        ],
        [
          'documento sin tipo',
          { first_name: 'Ana', last_name: 'Gil', phone: '3001234567', document_number: '1020304050' },
          'Elige el tipo de documento para la factura a tu nombre',
        ],
        [
          'pasaporte «PP» (no existe en identification_type_enum)',
          { first_name: 'Ana', last_name: 'Gil', phone: '3001234567', email: 'ana@example.com', document_type: 'PP', document_number: 'AB123456' },
          'Tipo de documento no válido. Usa CC, CE, NIT, TI, RC, PA, PEP, PPT, DIE o NUIP.',
        ],
        [
          'NIT con un DV que no corresponde',
          { first_name: 'Ana', phone: '3001234567', email: 'compras@acme.co', document_type: 'NIT', document_number: '900.123.456-1', legal_name: 'ACME SAS' },
          'El dígito de verificación no corresponde a ese NIT: escríbelo sin el guion ni el último número',
        ],
        [
          'cédula con letras',
          { first_name: 'Ana', last_name: 'Gil', phone: '3001234567', email: 'ana@example.com', document_type: 'CC', document_number: '10203A' },
          'El número de documento no es válido para Cédula de Ciudadanía',
        ],
        [
          'documento sin correo',
          { first_name: 'Ana', last_name: 'Gil', phone: '3001234567', document_type: 'CC', document_number: '1020304050' },
          'Escribe el correo donde te llega la factura',
        ],
        [
          'persona natural con NIT sin apellido',
          { first_name: 'Ana', phone: '3001234567', email: 'ana@example.com', document_type: 'NIT', document_number: '1020304050', person_type: 'NATURAL' },
          'El apellido es obligatorio para la factura a tu nombre',
        ],
        [
          'persona natural con razón social',
          { first_name: 'Ana', last_name: 'Gil', phone: '3001234567', email: 'ana@example.com', document_type: 'NIT', document_number: '1020304050', legal_name: 'ACME SAS', person_type: 'NATURAL' },
          'Una persona natural no lleva razón social: elige persona jurídica para facturar a una empresa',
        ],
        [
          'persona jurídica con cédula',
          { first_name: 'Ana', last_name: 'Gil', phone: '3001234567', email: 'ana@example.com', document_type: 'CC', document_number: '1020304050', legal_name: 'ACME SAS', person_type: 'JURIDICA' },
          'Una persona jurídica se factura con NIT',
        ],
        [
          'persona jurídica sin NIT',
          { first_name: 'Ana', phone: '3001234567', legal_name: 'ACME SAS', person_type: 'JURIDICA' },
          'Escribe el NIT de la empresa para la factura',
        ],
        [
          'persona jurídica sin razón social',
          { first_name: 'Ana', last_name: 'Gil', phone: '3001234567', email: 'ana@example.com', document_type: 'NIT', document_number: '900123456', person_type: 'JURIDICA' },
          'La razón social es obligatoria para facturar a un NIT',
        ],
      ])('checkout %s → 400 sin crear la orden', async (_label, guest, message) => {
        jest.spyOn(RequestContextService, 'getUserId').mockReturnValue(undefined);
        mockOrderCreate(10000);

        await expect(
          service.checkout({
            payment_method_id: 7,
            items: [{ product_id: PRODUCT_BASE.id, quantity: 1 }],
            guest_customer: guest,
          } as any),
        ).rejects.toMatchObject({ errorCode: 'ECOM_CHECKOUT_001', status: 400, message });
        expect(prisma.orders.create).not.toHaveBeenCalled();
      });

      it('whatsappCheckout sin número → 400 sin crear la orden', async () => {
        jest.spyOn(RequestContextService, 'getUserId').mockReturnValue(undefined);
        mockOrderCreate(10000);

        await expect(
          service.whatsappCheckout({
            items: [{ product_id: PRODUCT_BASE.id, quantity: 1 }],
            guest_customer: { first_name: 'Ana' },
          } as any),
        ).rejects.toMatchObject({
          errorCode: 'ECOM_CHECKOUT_001',
          message: 'El número es obligatorio para comprar sin registro',
        });
        expect(prisma.orders.create).not.toHaveBeenCalled();
      });

      it('persona natural con NIT, nombre y apellido: no pide razón social y el tipo llega al cliente', async () => {
        jest.spyOn(RequestContextService, 'getUserId').mockReturnValue(undefined);
        mockOrderCreate(10000);
        const resolve = (service as any).customersService.resolveGuestCustomerForCheckout as jest.Mock;

        await service.checkout({
          payment_method_id: 7,
          items: [{ product_id: PRODUCT_BASE.id, quantity: 1 }],
          guest_customer: {
            first_name: 'Ana', last_name: 'Gil', phone: '3001234567', email: 'ana@example.com',
            document_type: 'NIT', document_number: '1020304050', person_type: 'NATURAL',
          },
        } as any);

        expect(resolve.mock.calls[0][1]).toMatchObject({ person_type: 'NATURAL', legal_name: null });
        expect(createRequest()).toHaveBeenCalledWith(
          STORE_ID, expect.any(Number), undefined,
          expect.objectContaining({ document_type: 'NIT', document_number: '1020304050', legal_name: null, last_name: 'Gil' }),
          { buyer_sent_data: true },
        );
      });

      it('con datos de facturación, la solicitud de factura nace enviada con la razón social', async () => {
        jest.spyOn(RequestContextService, 'getUserId').mockReturnValue(undefined);
        mockOrderCreate(10000);
        const guest = {
          first_name: 'Ana',
          phone: '3001234567',
          email: 'compras@acme.co',
          document_type: 'NIT',
          document_number: '900123456',
          legal_name: 'ACME SAS',
        };

        await service.checkout({
          payment_method_id: 7,
          items: [{ product_id: PRODUCT_BASE.id, quantity: 1 }],
          guest_customer: guest,
        } as any);

        expect(createRequest()).toHaveBeenCalledWith(
          STORE_ID,
          expect.any(Number),
          undefined,
          expect.objectContaining({
            document_type: 'NIT',
            document_number: '900123456',
            legal_name: 'ACME SAS',
          }),
          { buyer_sent_data: true },
        );
      });

      it('NIT escrito con su DV correcto: el cliente y la solicitud guardan solo el número', async () => {
        jest.spyOn(RequestContextService, 'getUserId').mockReturnValue(undefined);
        mockOrderCreate(10000);
        const resolve = (service as any).customersService
          .resolveGuestCustomerForCheckout as jest.Mock;

        await service.checkout({
          payment_method_id: 7,
          items: [{ product_id: PRODUCT_BASE.id, quantity: 1 }],
          guest_customer: {
            first_name: 'Ana',
            phone: '3001234567',
            email: 'compras@acme.co',
            document_type: 'NIT',
            document_number: '900.123.456-8',
            legal_name: 'ACME SAS',
          },
        } as any);

        expect(resolve.mock.calls[0][1]).toEqual(
          expect.objectContaining({ document_type: 'NIT', document_number: '900123456' }),
        );
        expect(createRequest()).toHaveBeenCalledWith(
          STORE_ID,
          expect.any(Number),
          undefined,
          expect.objectContaining({ document_type: 'NIT', document_number: '900123456' }),
          { buyer_sent_data: true },
        );
      });

      it('pasaporte «pa» con correo nuevo: crea el cliente con PA y la solicitud nace enviada', async () => {
        jest.spyOn(RequestContextService, 'getUserId').mockReturnValue(undefined);
        mockOrderCreate(10000);
        const resolve = (service as any).customersService
          .resolveGuestCustomerForCheckout as jest.Mock;
        resolve.mockResolvedValueOnce({ customer_id: 77, was_created: true });

        await service.checkout({
          payment_method_id: 7,
          items: [{ product_id: PRODUCT_BASE.id, quantity: 1 }],
          guest_customer: {
            first_name: 'Ana',
            last_name: 'Gil',
            phone: '3001234567',
            email: 'ana.nueva@example.com',
            document_type: ' pa ',
            document_number: 'ab 123456',
          },
        } as any);

        expect(resolve.mock.calls[0][1]).toEqual(
          expect.objectContaining({ document_type: 'PA', document_number: 'AB123456' }),
        );
        expect(prisma.orders.create).toHaveBeenCalled();
        expect(createRequest()).toHaveBeenCalledWith(
          STORE_ID,
          expect.any(Number),
          undefined,
          expect.objectContaining({ document_type: 'PA', document_number: 'AB123456' }),
          { buyer_sent_data: true },
        );
      });
    });

    it('creates a guest checkout WITHOUT promotions (regression)', async () => {
      jest.spyOn(RequestContextService, 'getUserId').mockReturnValue(undefined);
      mockOrderCreate(10000);

      const result: any = await service.checkout({
        payment_method_id: 7,
        items: [{ product_id: PRODUCT_BASE.id, quantity: 1 }],
        // CP-tienda-checkout-whatsapp: la venta guest exige nombre mínimo.
        guest_customer: { first_name: 'Invitado', phone: '3001234567' },
      } as any);

      expect(promotionEngine.quoteDiscounts).toHaveBeenCalledTimes(1);
      expect(couponsService.validate).not.toHaveBeenCalled();
      expect(promotionEngine.applyPromotion).not.toHaveBeenCalled();
      expect(couponsService.registerUse).not.toHaveBeenCalled();

      const orderArgs = prisma.orders.create.mock.calls[0][0].data;
      expect(orderArgs.subtotal_amount).toBe(10000);
      expect(orderArgs.discount_amount).toBe(0);
      expect(orderArgs.grand_total).toBe(10000);
      // B8 (release-855): el saldo explícito es sólo para contra entrega;
      // una transferencia conserva la forma histórica (su confirmación salda).
      expect(orderArgs.total_paid).toBeUndefined();
      expect(orderArgs.remaining_balance).toBeUndefined();

      // Payment created for the same grand_total — never the cart-side estimate.
      expect(prisma.payments.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ amount: 10000 }),
        }),
      );
      expect(result.total).toBe(10000);
      expect(result.discount_amount).toBe(0);
    });

    it('applies an automatic promotion for an authenticated customer', async () => {
      promotionEngine.quoteDiscounts.mockResolvedValue({
        subtotal: 10000,
        total_discount: 1500,
        promotional_subtotal: 8500,
        applied_promotions: [
          {
            promotion_id: 7,
            name: 'Auto promo',
            code: null,
            type: 'percentage',
            scope: 'order',
            value: 15,
            is_auto_apply: true,
            discount_amount: 1500,
            applicable_item_ids: [0],
          },
        ],
        items: [
          {
            line_id: 0,
            product_id: PRODUCT_BASE.id,
            variant_id: null,
            quantity: 1,
            original_unit_price: 10000,
            promotion_discount: 1500,
            final_unit_price: 8500,
            final_line_total: 8500,
            promotion_ids: [7],
          },
        ],
        order_promotions_snapshot: [
          { promotion_id: 7, discount_amount: 1500 },
        ],
      });

      mockOrderCreate(8500);

      const result: any = await service.checkout({
        payment_method_id: 7,
        items: [{ product_id: PRODUCT_BASE.id, quantity: 1 }],
      } as any);

      const orderArgs = prisma.orders.create.mock.calls[0][0].data;
      expect(orderArgs.discount_amount).toBe(1500);
      expect(orderArgs.grand_total).toBe(8500);

      expect(promotionEngine.applyPromotion).toHaveBeenCalledWith(
        1,
        7,
        1500,
        USER_ID,
      );
      expect(couponsService.registerUse).not.toHaveBeenCalled();

      expect(prisma.payments.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ amount: 8500 }),
        }),
      );
      expect(result.total).toBe(8500);
      expect(result.promotion_discount).toBe(1500);
      expect(result.coupon_discount).toBe(0);
    });

    it('F1: con promo persiste el bruto unitario publicado (final_unit_price) para que el resumen del comprador cuadre', async () => {
      taxesService.calculateProductTaxes.mockResolvedValue({
        total_rate: 0.19,
        total_tax_amount: 1900,
        taxes: [{ tax_rate_id: 5, name: 'IVA 19%', rate: 0.19, tax_type: 'iva', is_inclusive: false, amount: 1900, base: 10000 }],
      });
      promotionEngine.quoteDiscounts.mockResolvedValue({
        subtotal: 10000,
        total_discount: 1000,
        promotional_subtotal: 9000,
        applied_promotions: [
          { promotion_id: 7, name: 'Producto 10%', code: null, type: 'percentage', scope: 'product', value: 10, is_auto_apply: true, discount_amount: 1000, applicable_item_ids: [0] },
        ],
        items: [
          { line_id: 0, product_id: PRODUCT_BASE.id, variant_id: null, quantity: 1, original_unit_price: 10000, promotion_discount: 1000, final_unit_price: 9000, final_line_total: 9000, promotion_ids: [7] },
        ],
        order_promotions_snapshot: [{ promotion_id: 7, discount_amount: 1000 }],
      });
      mockOrderCreate(10900);

      await service.checkout({
        payment_method_id: 7,
        items: [{ product_id: PRODUCT_BASE.id, quantity: 1 }],
      } as any);

      const line = prisma.orders.create.mock.calls[0][0].data.order_items.create[0];
      // Bruto publicado pre-descuento (base 10.000 + IVA 1.900), no el
      // impuesto post-descuento que ahora lleva `tax_amount_item`.
      expect(Number(line.final_unit_price)).toBe(11900);
      expect(Number(line.tax_amount_item)).toBeLessThan(1900);
      expect(line.discount_amount).toBeDefined();
    });

    it('sin descuento no persiste final_unit_price (la orden queda como siempre)', async () => {
      mockOrderCreate(10000);
      await service.checkout({
        payment_method_id: 7,
        items: [{ product_id: PRODUCT_BASE.id, quantity: 1 }],
      } as any);
      const line = prisma.orders.create.mock.calls[0][0].data.order_items.create[0];
      expect(line.final_unit_price).toBeUndefined();
      expect(line.discount_amount).toBeUndefined();
    });

    it('applies a category-scoped promotion using product_categories lookup', async () => {
      // Cart has a single product belonging to category 555. The promotion
      // engine receives `category_ids` resolved from product_categories.
      promotionEngine.quoteDiscounts.mockImplementation(async (input) => {
        // Confirm the engine receives the resolved category_ids array.
        expect(input.items[0].category_ids).toEqual([555]);
        return {
          subtotal: 20000,
          total_discount: 2000,
          promotional_subtotal: 18000,
          applied_promotions: [
            {
              promotion_id: 9,
              name: 'Categoria',
              code: null,
              type: 'fixed_amount',
              scope: 'category',
              value: 2000,
              is_auto_apply: true,
              discount_amount: 2000,
              applicable_item_ids: [0],
            },
          ],
          items: [
            {
              line_id: 0,
              product_id: PRODUCT_CATEGORY.id,
              variant_id: null,
              quantity: 1,
              original_unit_price: 20000,
              promotion_discount: 2000,
              final_unit_price: 18000,
              final_line_total: 18000,
              promotion_ids: [9],
            },
          ],
          order_promotions_snapshot: [
            { promotion_id: 9, discount_amount: 2000 },
          ],
        };
      });

      mockOrderCreate(18000);

      await service.checkout({
        payment_method_id: 7,
        items: [{ product_id: PRODUCT_CATEGORY.id, quantity: 1 }],
      } as any);

      const orderArgs = prisma.orders.create.mock.calls[0][0].data;
      expect(orderArgs.discount_amount).toBe(2000);
      expect(orderArgs.grand_total).toBe(18000);
      expect(promotionEngine.applyPromotion).toHaveBeenCalledWith(
        1,
        9,
        2000,
        USER_ID,
      );
    });

    it('stacks a promotion AND a coupon, then registers usage', async () => {
      promotionEngine.quoteDiscounts.mockResolvedValue({
        subtotal: 10000,
        total_discount: 1000,
        promotional_subtotal: 9000,
        applied_promotions: [
          {
            promotion_id: 7,
            name: 'Promo',
            code: null,
            type: 'percentage',
            scope: 'order',
            value: 10,
            is_auto_apply: true,
            discount_amount: 1000,
            applicable_item_ids: [0],
          },
        ],
        items: [
          {
            line_id: 0,
            product_id: PRODUCT_BASE.id,
            variant_id: null,
            quantity: 1,
            original_unit_price: 10000,
            promotion_discount: 1000,
            final_unit_price: 9000,
            final_line_total: 9000,
            promotion_ids: [7],
          },
        ],
        order_promotions_snapshot: [
          { promotion_id: 7, discount_amount: 1000 },
        ],
      });

      couponsService.validate.mockResolvedValue({
        valid: true,
        coupon_id: 42,
        code: 'PROMO10',
        name: 'Promo 10',
        discount_type: 'FIXED_AMOUNT',
        discount_value: 500,
        discount_amount: 500,
        min_purchase_amount: null,
        max_discount_amount: null,
      } as any);

      mockOrderCreate(8500);

      // Wompi method to ensure totals propagate to the payment amount.
      prisma.store_payment_methods.findFirst.mockResolvedValue({
        id: 7,
        state: 'enabled',
        system_payment_method: { type: 'wompi', provider: 'wompi' },
      });

      const result: any = await service.checkout({
        payment_method_id: 7,
        items: [{ product_id: PRODUCT_BASE.id, quantity: 1 }],
        coupon_code: 'PROMO10',
      } as any);

      expect(couponsService.validate).toHaveBeenCalledTimes(1);
      expect(couponsService.validate).toHaveBeenCalledWith(
        expect.objectContaining({
          code: 'PROMO10',
          cart_subtotal: 9000, // post-promo subtotal
          customer_id: USER_ID,
        }),
        // QUI-1492: solo se llama si el código es de un premio de fidelidad.
        { loyalty: expect.any(Function) },
      );
      // Un cupón normal no se guarda en la orden, como siempre.
      expect(prisma.orders.create.mock.calls[0][0].data).not.toHaveProperty('coupon_id');

      const orderArgs = prisma.orders.create.mock.calls[0][0].data;
      expect(orderArgs.subtotal_amount).toBe(10000);
      expect(orderArgs.discount_amount).toBe(1500);
      expect(orderArgs.grand_total).toBe(8500);

      // Payment amount === order grand_total (the only authoritative value
      // Wompi/manual must charge).
      expect(prisma.payments.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ amount: 8500 }),
        }),
      );

      expect(promotionEngine.applyPromotion).toHaveBeenCalledWith(
        1,
        7,
        1000,
        USER_ID,
      );
      expect(couponsService.registerUse).toHaveBeenCalledWith(
        42,
        1,
        USER_ID,
        500,
      );
      expect(result.promotion_discount).toBe(1000);
      expect(result.coupon_discount).toBe(500);
      expect(result.discount_amount).toBe(1500);
    });

    it('un código de PROMOCIÓN en la casilla de cupón se cobra como promoción (sin cupón)', async () => {
      promotionEngine.resolveDiscountCode.mockResolvedValue({
        kind: 'promotion',
        promotion_id: 800,
      });
      promotionEngine.quoteWithPromotionCode.mockResolvedValue({
        code_discount: 2000,
        quote: {
          subtotal: 10000,
          total_discount: 2000,
          promotional_subtotal: 8000,
          applied_promotions: [
            {
              promotion_id: 800,
              name: 'Martes 20',
              code: 'MARTES20',
              type: 'percentage',
              scope: 'order',
              value: 20,
              is_auto_apply: false,
              discount_amount: 2000,
              applicable_item_ids: [0],
            },
          ],
          items: [
            {
              line_id: 0,
              product_id: PRODUCT_BASE.id,
              variant_id: null,
              quantity: 1,
              original_unit_price: 10000,
              promotion_discount: 2000,
              final_unit_price: 8000,
              final_line_total: 8000,
              promotion_ids: [800],
            },
          ],
          order_promotions_snapshot: [{ promotion_id: 800, discount_amount: 2000 }],
        },
      });
      mockOrderCreate(8000);
      prisma.store_payment_methods.findFirst.mockResolvedValue({
        id: 7,
        state: 'enabled',
        system_payment_method: { type: 'wompi', provider: 'wompi' },
      });

      const result: any = await service.checkout({
        payment_method_id: 7,
        items: [{ product_id: PRODUCT_BASE.id, quantity: 1 }],
        coupon_code: 'MARTES20',
      } as any);

      expect(promotionEngine.resolveDiscountCode).toHaveBeenCalledWith('MARTES20');
      expect(couponsService.validate).not.toHaveBeenCalled();
      expect(couponsService.registerUse).not.toHaveBeenCalled();
      expect(promotionEngine.applyPromotion).toHaveBeenCalledWith(1, 800, 2000, USER_ID);
      expect(prisma.orders.create.mock.calls[0][0].data.discount_amount).toBe(2000);
      expect(result.coupon_discount).toBe(0);
    });

    it('rechaza con ECOM_PRODUCT_002 un insumo (is_ingredient=true) aunque sea vendible', async () => {
      prisma.products.findUnique.mockResolvedValue(
        { ...buildProduct(), is_ingredient: true },
      );

      await expect(
        service.checkout({
          payment_method_id: 7,
          items: [{ product_id: PRODUCT_BASE.id, quantity: 1 }],
          guest_customer: { first_name: 'Invitado', phone: '3001234567' },
        } as any),
      ).rejects.toMatchObject({ errorCode: 'ECOM_PRODUCT_002' });

      expect(prisma.orders.create).not.toHaveBeenCalled();
    });

    it('rejects an invalid coupon and never creates an order', async () => {
      couponsService.validate.mockRejectedValue(
        new VendixHttpException({
          code: 'CPN_FIND_001',
          httpStatus: 404,
          devMessage: 'Coupon not found',
        }),
      );

      await expect(
        service.checkout({
          payment_method_id: 7,
          items: [{ product_id: PRODUCT_BASE.id, quantity: 1 }],
          coupon_code: 'NOPE',
        } as any),
      ).rejects.toBeInstanceOf(VendixHttpException);

      expect(prisma.orders.create).not.toHaveBeenCalled();
      expect(prisma.payments.create).not.toHaveBeenCalled();
      expect(promotionEngine.applyPromotion).not.toHaveBeenCalled();
      expect(couponsService.registerUse).not.toHaveBeenCalled();
    });

    it('QUI-1217: a checkout refused by its coupon records no permission', async () => {
      const customers = customersDouble();
      couponsService.validate.mockRejectedValue(
        new VendixHttpException({
          code: 'CPN_FIND_001',
          httpStatus: 404,
          devMessage: 'Coupon not found',
        }),
      );

      await expect(
        service.checkout({
          payment_method_id: 7,
          items: [{ product_id: PRODUCT_BASE.id, quantity: 1 }],
          coupon_code: 'NOPE',
          contact_consent: false,
        } as any),
      ).rejects.toBeInstanceOf(VendixHttpException);

      expect(customers.recordCustomerConsent).not.toHaveBeenCalled();
    });

    it('QUI-1217: a placed checkout records the permission the buyer changed, after the order', async () => {
      const customers = customersDouble();
      mockOrderCreate(10000);

      await service.checkout({
        payment_method_id: 7,
        items: [{ product_id: PRODUCT_BASE.id, quantity: 1 }],
        contact_consent: false,
      } as any);

      expect(customers.recordCustomerConsent).toHaveBeenCalledWith(
        STORE_ID,
        USER_ID,
        { contact_consent: false, smart_ads_consent: undefined },
        'checkout',
      );
      expect(prisma.orders.create.mock.invocationCallOrder[0]).toBeLessThan(
        customers.recordCustomerConsent.mock.invocationCallOrder[0],
      );
    });

    // Paso 4 — compuerta invoicing.ecommerce.auto_emit en
    // createInvoiceIfConfigured(). Las tres pruebas de abajo requieren
    // `getStoreInvoicingState: 'ACTIVE'` porque el default del describe es
    // 'INACTIVE' (el método corta ahí antes de llegar a la compuerta).
    it('skips auto-issuing an invoice when invoicing.ecommerce.auto_emit is false, and the order still succeeds', async () => {
      mockOrderCreate(10000);
      fiscalStatusService.getStoreInvoicingState.mockResolvedValue('ACTIVE');
      invoicingService.getEcommerceInvoicingSettings.mockResolvedValue({
        auto_emit: false,
      });

      const result: any = await service.checkout({
        payment_method_id: 7,
        items: [{ product_id: PRODUCT_BASE.id, quantity: 1 }],
      } as any);

      expect(invoicingService.createFromOrder).not.toHaveBeenCalled();
      expect(result.invoice_id).toBeNull();
      // El checkout no puede romperse por no facturar: el pedido existe igual.
      expect(result.order_id).toBe(1);
    });

    it('auto-issues an invoice when invoicing.ecommerce.auto_emit is true (unchanged default behavior)', async () => {
      mockOrderCreate(10000);
      fiscalStatusService.getStoreInvoicingState.mockResolvedValue('ACTIVE');
      invoicingService.getEcommerceInvoicingSettings.mockResolvedValue({
        auto_emit: true,
      });
      storePrisma.invoice_resolutions.findFirst.mockResolvedValue({ id: 1 });
      storePrisma.dian_configurations.findFirst.mockResolvedValue({ id: 1 });
      invoicingService.createFromOrder.mockResolvedValue({ id: 555 });

      const result: any = await service.checkout({
        payment_method_id: 7,
        items: [{ product_id: PRODUCT_BASE.id, quantity: 1 }],
      } as any);

      expect(invoicingService.createFromOrder).toHaveBeenCalledWith(1);
      expect(result.invoice_id).toBe(555);
    });

    it('QUI-1160: a valueless order («Sin costo» service) gets no invoice even with auto_emit on', async () => {
      mockOrderCreate(10000);
      fiscalStatusService.getStoreInvoicingState.mockResolvedValue('ACTIVE');
      invoicingService.getEcommerceInvoicingSettings.mockResolvedValue({
        auto_emit: true,
      });
      storePrisma.orders.findFirst.mockResolvedValue({
        grand_total: '0.00',
        subtotal_amount: '0.00',
        discount_amount: '0.00',
      });

      const result: any = await service.checkout({
        payment_method_id: 7,
        items: [{ product_id: PRODUCT_BASE.id, quantity: 1 }],
      } as any);

      expect(storePrisma.orders.findFirst).toHaveBeenCalledWith({
        where: { id: 1 },
        select: {
          grand_total: true,
          subtotal_amount: true,
          discount_amount: true,
        },
      });
      expect(invoicingService.createFromOrder).not.toHaveBeenCalled();
      expect(result.invoice_id).toBeNull();
      expect(result.order_id).toBe(1);
    });

    it('QUI-1160: a 100 % coupon order ($0 total with subtotal and discount) keeps its invoice', async () => {
      mockOrderCreate(10000);
      fiscalStatusService.getStoreInvoicingState.mockResolvedValue('ACTIVE');
      invoicingService.getEcommerceInvoicingSettings.mockResolvedValue({
        auto_emit: true,
      });
      storePrisma.orders.findFirst.mockResolvedValue({
        grand_total: '0.00',
        subtotal_amount: '10000.00',
        discount_amount: '10000.00',
      });
      storePrisma.invoice_resolutions.findFirst.mockResolvedValue({ id: 1 });
      storePrisma.dian_configurations.findFirst.mockResolvedValue({ id: 1 });
      invoicingService.createFromOrder.mockResolvedValue({ id: 556 });

      const result: any = await service.checkout({
        payment_method_id: 7,
        items: [{ product_id: PRODUCT_BASE.id, quantity: 1 }],
      } as any);

      expect(invoicingService.createFromOrder).toHaveBeenCalledWith(1);
      expect(result.invoice_id).toBe(556);
    });

    it('returns the existing invoice id (not null) on idempotent replay even when auto_emit is off', async () => {
      mockOrderCreate(10000);
      fiscalStatusService.getStoreInvoicingState.mockResolvedValue('ACTIVE');
      invoicingService.getEcommerceInvoicingSettings.mockResolvedValue({
        auto_emit: false,
      });
      storePrisma.invoices.findFirst.mockResolvedValue({ id: 777 });

      const result: any = await service.checkout({
        payment_method_id: 7,
        items: [{ product_id: PRODUCT_BASE.id, quantity: 1 }],
      } as any);

      expect(invoicingService.createFromOrder).not.toHaveBeenCalled();
      expect(result.invoice_id).toBe(777);
    });

    // F2-R10 (DT-34, DT-44): la orden se crea siempre. Los candados fiscales
    // van al log como error con su código; solo un fallo real con el área
    // activa marca la orden «Factura sin emitir».
    describe('F2 · candados fiscales en la emisión automática', () => {
      const arrange = (error: unknown) => {
        mockOrderCreate(10000);
        fiscalStatusService.getStoreInvoicingState.mockResolvedValue('ACTIVE');
        invoicingService.getEcommerceInvoicingSettings.mockResolvedValue({ auto_emit: true });
        storePrisma.invoice_resolutions.findFirst.mockResolvedValue({ id: 1 });
        storePrisma.dian_configurations.findFirst.mockResolvedValue({ id: 1 });
        storePrisma.orders.update = jest.fn().mockResolvedValue({});
        invoicingService.createFromOrder.mockRejectedValue(error);
        return {
          errorLog: jest.spyOn((service as any).logger, 'error'),
          warnLog: jest.spyOn((service as any).logger, 'warn'),
        };
      };
      const vendixError = (code: string) =>
        new VendixHttpException({ code, httpStatus: 403, devMessage: code } as never, `bloqueado ${code}`);
      const checkoutOnce = () =>
        service.checkout({
          payment_method_id: 7,
          items: [{ product_id: PRODUCT_BASE.id, quantity: 1 }],
        } as any) as Promise<any>;

      it('plan sin emisión ⇒ orden creada, sin marca, logger.error con el código', async () => {
        const { errorLog } = arrange(vendixError('PLAN_MODULE_NOT_INCLUDED'));

        const result = await checkoutOnce();

        expect(result.order_id).toBe(1);
        expect(result.invoice_id).toBeNull();
        expect(storePrisma.orders.update).not.toHaveBeenCalled();
        expect(errorLog).toHaveBeenCalledWith(expect.stringContaining('[PLAN_MODULE_NOT_INCLUDED]'));
      });

      it('área activa con fallo real (habilitación) ⇒ orden creada y marcada «Factura sin emitir»', async () => {
        const { errorLog } = arrange(vendixError('INVOICING_ENABLEMENT_001'));

        const result = await checkoutOnce();

        expect(result.order_id).toBe(1);
        expect(storePrisma.orders.update).toHaveBeenCalledWith({
          where: { id: 1 },
          data: { fiscal_alert_code: 'INVOICE_AUTO_SEND_FAILED' },
        });
        expect(errorLog).toHaveBeenCalledWith(expect.stringContaining('[INVOICING_ENABLEMENT_001]'));
      });

      // F5-R8 (Q6 = A) · fix P2-5: emisión retenida por pendientes.
      it('emisión retenida por pendientes (INVOICING_PENDING_001) ⇒ orden creada y marcada «Factura sin emitir»', async () => {
        const { errorLog } = arrange(vendixError('INVOICING_PENDING_001'));

        const result = await checkoutOnce();

        expect(result.order_id).toBe(1);
        expect(result.invoice_id).toBeNull();
        expect(storePrisma.orders.update).toHaveBeenCalledTimes(1);
        expect(storePrisma.orders.update).toHaveBeenCalledWith({
          where: { id: 1 },
          data: { fiscal_alert_code: 'INVOICE_AUTO_SEND_FAILED' },
        });
        expect(errorLog).toHaveBeenCalledWith(expect.stringContaining('[INVOICING_PENDING_001]'));
      });

      it('área sin activar (INVOICING_AREA_001) ⇒ orden creada, sin marca', async () => {
        arrange(vendixError('INVOICING_AREA_001'));

        const result = await checkoutOnce();

        expect(result.order_id).toBe(1);
        expect(storePrisma.orders.update).not.toHaveBeenCalled();
      });

      // QUI-1161: todas las líneas en $0 sin impuesto. No hay nada que
      // facturar: no es un fallo y la orden no se marca.
      it('orden sin valor a facturar (INVOICING_CREATE_004) ⇒ orden creada, sin marca ni error', async () => {
        const { errorLog } = arrange(vendixError('INVOICING_CREATE_004'));

        const result = await checkoutOnce();

        expect(result.order_id).toBe(1);
        expect(result.invoice_id).toBeNull();
        expect(storePrisma.orders.update).not.toHaveBeenCalled();
        expect(errorLog).not.toHaveBeenCalledWith(expect.stringContaining('[INVOICING_CREATE_004]'));
      });

      it('error genérico ⇒ igual que hoy: warn, sin marca, orden creada', async () => {
        const { warnLog, errorLog } = arrange(new Error('boom'));

        const result = await checkoutOnce();

        expect(result.order_id).toBe(1);
        expect(storePrisma.orders.update).not.toHaveBeenCalled();
        expect(warnLog).toHaveBeenCalledWith(expect.stringContaining('Invoice creation skipped for ecommerce order 1: boom'));
        expect(errorLog).not.toHaveBeenCalledWith(expect.stringContaining('Invoice creation blocked'));
      });
    });
  });

  describe('bookings con y sin estación (punto 2 review)', () => {
    const STATION_SERVICE_ID = 200;
    const OPEN_SERVICE_ID = 201;

    function mockServiceProducts() {
      const baseImpl = prisma.products.findUnique.getMockImplementation();
      prisma.products.findUnique.mockImplementation((args: any) => {
        if (args.where.id === STATION_SERVICE_ID) {
          return Promise.resolve({
            ...buildProduct({
              id: STATION_SERVICE_ID,
              name: 'Alineación',
              product_type: 'service',
            }),
            requires_station: true,
            requires_booking: true,
          });
        }
        if (args.where.id === OPEN_SERVICE_ID) {
          return Promise.resolve({
            ...buildProduct({
              id: OPEN_SERVICE_ID,
              name: 'Domicilio',
              product_type: 'service',
            }),
            requires_station: false,
            requires_booking: true,
          });
        }
        return baseImpl!(args);
      });
    }

    function mockBookingLinking() {
      const linkBookings = jest.fn().mockResolvedValue({ count: 1 });
      prisma.$transaction = jest.fn(async (cb: any) =>
        cb({ ...prisma, bookings: { updateMany: linkBookings } }),
      );
      prisma.orders.updateMany = jest.fn().mockResolvedValue({ count: 1 });
      const reservations = (service as any).reservationsService;
      reservations.create.mockReset();
      reservations.cancel = jest.fn().mockResolvedValue(undefined);
      return { reservations, linkBookings };
    }

    const stationDto = {
      payment_method_id: 7,
      items: [{ product_id: STATION_SERVICE_ID, quantity: 1 }],
      bookings: [
        {
          product_id: STATION_SERVICE_ID,
          station_id: 5,
          date: '2026-11-02',
          start_time: '09:00',
          end_time: '10:00',
        },
      ],
    };

    it('rechaza el carrito de una estación con anticipo obligatorio, sin crear orden ni reserva (A12)', async () => {
      mockServiceProducts();
      const { reservations } = mockBookingLinking();
      mockOrderCreate(10000);
      storePrisma.service_stations.findFirst.mockResolvedValue({ id: 5 });

      await expect(service.checkout({ ...stationDto } as any)).rejects.toMatchObject({
        errorCode: 'STATION_BOOKING_010',
      });
      expect(storePrisma.service_stations.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            OR: expect.arrayContaining([{ deposit_policy: 'required' }]),
          }),
        }),
      );
      expect(reservations.create).not.toHaveBeenCalled();
      expect(prisma.orders.create).not.toHaveBeenCalled();
    });

    it('rechaza el carrito de una estación que cobra para reservar: la reserva sale de la página de pago (A17)', async () => {
      mockServiceProducts();
      const { reservations } = mockBookingLinking();
      mockOrderCreate(10000);
      storePrisma.service_stations.findFirst.mockResolvedValue({ id: 5 });

      await expect(service.checkout({ ...stationDto } as any)).rejects.toMatchObject({
        errorCode: 'STATION_BOOKING_010',
      });
      expect(storePrisma.service_stations.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            OR: expect.arrayContaining([{ booking_prepay_mode: { not: 'none' } }]),
          }),
        }),
      );
      expect(reservations.create).not.toHaveBeenCalled();
    });

    it('un alquiler por tarifa de estación se cobra con la cotización del servidor, no con el precio base (S2)', async () => {
      const baseImpl = prisma.products.findUnique.getMockImplementation();
      prisma.products.findUnique.mockImplementation((args: any) =>
        args.where.id === STATION_SERVICE_ID
          ? Promise.resolve({
              ...buildProduct({ id: STATION_SERVICE_ID, name: 'Alquiler cancha', product_type: 'service' }),
              requires_station: true,
              requires_booking: true,
              rental_pricing_mode: 'station_rate',
            })
          : baseImpl!(args),
      );
      const { reservations } = mockBookingLinking();
      reservations.create.mockResolvedValue({ id: 61 });
      mockOrderCreate(36000);
      storePrisma.store_settings.findFirst = jest
        .fn()
        .mockResolvedValue({ settings: {}, stores: { timezone: 'America/Bogota' } });
      rentalQuote.quote.mockResolvedValue({ amount: 36000, cents: 3600000, pricing_mode: 'station_rate' });

      const result: any = await service.checkout({ ...stationDto } as any);

      expect(rentalQuote.quote).toHaveBeenCalledWith(
        expect.objectContaining({ productId: STATION_SERVICE_ID, stationId: 5 }),
      );
      expect(
        rentalQuote.quote.mock.calls[0][0].startAt.toISOString(),
      ).toBe('2026-11-02T14:00:00.000Z');
      expect(result.items).toEqual([
        expect.objectContaining({ unit_price: 36000, total_price: 36000 }),
      ]);
    });

    function mockStationRateProduct() {
      const baseImpl = prisma.products.findUnique.getMockImplementation();
      prisma.products.findUnique.mockImplementation((args: any) =>
        args.where.id === STATION_SERVICE_ID
          ? Promise.resolve({
              ...buildProduct({ id: STATION_SERVICE_ID, name: 'Alquiler cancha', product_type: 'service' }),
              requires_station: true,
              requires_booking: true,
              rental_pricing_mode: 'station_rate',
            })
          : baseImpl!(args),
      );
      storePrisma.store_settings.findFirst = jest
        .fn()
        .mockResolvedValue({ settings: {}, stores: { timezone: 'America/Bogota' } });
    }

    // Hotfix SCHED_DISABLED: a service reservation is not a scheduled order.
    describe('reserva de servicio vs pedidos programados', () => {
      const SLOT = { start: '2026-11-02T20:00:00.000Z', end: '2026-11-02T21:00:00.000Z' };
      const schedDisabled = () => ({
        preValidate: jest.fn().mockRejectedValue(new VendixHttpException(ErrorCodes.SCHED_DISABLED)),
        createForOrder: jest.fn().mockRejectedValue(new VendixHttpException(ErrorCodes.SCHED_DISABLED)),
      });
      const productTypes = (rows: Array<{ id: number; product_type: string }>) => {
        prisma.products.findMany = jest.fn(async (args: any) =>
          rows.filter((r) => args.where.id.in.includes(r.id)),
        );
      };

      it('carrito solo de servicios con `schedule` y pedidos programados apagados: se reserva sin SCHED_DISABLED', async () => {
        mockStationRateProduct();
        const { reservations } = mockBookingLinking();
        reservations.create.mockResolvedValue({ id: 64 });
        mockOrderCreate(36000);
        rentalQuote.quote.mockResolvedValue({ amount: 36000, cents: 3600000, pricing_mode: 'station_rate' });
        productTypes([{ id: STATION_SERVICE_ID, product_type: 'service' }]);
        const scheduled = schedDisabled();
        (service as any).scheduledOrdersService = scheduled;
        const warn = jest.spyOn((service as any).logger, 'warn').mockImplementation(() => undefined);
        const dto: any = { ...stationDto, schedule: SLOT };

        await expect(service.checkout(dto)).resolves.toBeDefined();

        expect(scheduled.preValidate).not.toHaveBeenCalled();
        expect(scheduled.createForOrder).not.toHaveBeenCalled();
        expect(dto.schedule).toBeUndefined();
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('service reservation'));
      });

      it('carrito de productos con `schedule` y pedidos programados apagados: sigue dando SCHED_DISABLED', async () => {
        mockOrderCreate(10000);
        productTypes([{ id: PRODUCT_BASE.id, product_type: 'physical' }]);
        const scheduled = schedDisabled();
        (service as any).scheduledOrdersService = scheduled;

        await expect(
          service.checkout({
            payment_method_id: 7,
            items: [{ product_id: PRODUCT_BASE.id, quantity: 1 }],
            schedule: SLOT,
          } as any),
        ).rejects.toMatchObject({ errorCode: 'SCHED_DISABLED' });
        expect(scheduled.preValidate).toHaveBeenCalledWith(STORE_ID, SLOT);
        expect(prisma.orders.create).not.toHaveBeenCalled();
      });
    });

    it('H-2: a station rental is taxed with the STATION rows, never the product ones, and totals to the quote', async () => {
      mockStationRateProduct();
      const { reservations } = mockBookingLinking();
      reservations.create.mockResolvedValue({ id: 63 });
      mockOrderCreate(119000);
      // The product carries its own 19% exclusive VAT: it must NOT be added on top of the quote.
      taxesService.calculateProductTaxes.mockResolvedValue({
        total_rate: 0.19,
        total_tax_amount: 19000,
        taxes: [{ tax_rate_id: 99, name: 'IVA producto', rate: 0.19, tax_type: 'iva', is_inclusive: false, amount: 19000, base: 100000 }],
      });
      rentalQuote.quote.mockResolvedValue({
        amount: 119000,
        cents: 11900000,
        published_amount: 100000,
        pricing_mode: 'station_rate',
        tax_rows: [{ tax_rate_id: 3, name: 'IVA estación', rate: 0.19, tax_type: 'iva', is_inclusive: false }],
      });

      await service.checkout({ ...stationDto } as any);

      const data = prisma.orders.create.mock.calls[0][0].data;
      expect(taxesService.calculateProductTaxes).not.toHaveBeenCalledWith(STATION_SERVICE_ID, expect.anything());
      expect(Number(data.grand_total)).toBe(119000);
      expect(Number(data.subtotal_amount)).toBe(100000);
      expect(Number(data.tax_amount)).toBe(19000);
      const taxes = data.order_items.create[0].order_item_taxes.create;
      expect(taxes).toEqual([expect.objectContaining({ tax_rate_id: 3, tax_name: 'IVA estación' })]);
    });

    it('H-2: a station rental with no rental tax is charged exactly the quote even if the product has taxes', async () => {
      mockStationRateProduct();
      const { reservations } = mockBookingLinking();
      reservations.create.mockResolvedValue({ id: 64 });
      mockOrderCreate(36000);
      taxesService.calculateProductTaxes.mockResolvedValue({
        total_rate: 0.19,
        total_tax_amount: 5748,
        taxes: [{ tax_rate_id: 99, name: 'IVA producto', rate: 0.19, tax_type: 'iva', is_inclusive: false, amount: 5748, base: 30252 }],
      });
      rentalQuote.quote.mockResolvedValue({
        amount: 36000,
        cents: 3600000,
        published_amount: 36000,
        pricing_mode: 'station_rate',
        tax_rows: [],
      });

      await service.checkout({ ...stationDto } as any);

      const data = prisma.orders.create.mock.calls[0][0].data;
      expect(Number(data.grand_total)).toBe(36000);
      expect(Number(data.tax_amount)).toBe(0);
    });

    function mockPlanProduct(extra: Record<string, unknown> = {}) {
      mockServiceProducts();
      const baseImpl = prisma.products.findUnique.getMockImplementation();
      prisma.products.findUnique.mockImplementation((args: any) =>
        args.where.id === OPEN_SERVICE_ID
          ? baseImpl!(args).then((product: any) => ({
              ...product,
              name: 'Expedición Cabo de la Vela',
              service_pricing_type: 'package',
              plan_duration_days: 2,
              plan_min_pax: 2,
              plan_max_pax: 10,
              plan_price_mode: 'per_person',
              plan_departure_mode: 'on_demand',
              base_price: 850000,
              ...extra,
            }))
          : baseImpl!(args),
      );
    }

    // Ticket A: a package of 2 days ends on departure + 2 (N × 24 h from its entry).
    const planResolution = {
      date: '2026-11-02',
      endDate: '2026-11-04',
      departureId: null,
      paxAdults: 4,
      paxChildren: 0,
      totalPax: 4,
      price: 3400000,
      unitPrice: 850000,
      priceMode: 'per_person',
      priceSource: 'base',
      departureTime: null,
    };

    it('plan in cart is priced by the server and creates the booking with pax', async () => {
      mockPlanProduct();
      const { reservations } = mockBookingLinking();
      reservations.create.mockResolvedValue({ id: 70 });
      mockOrderCreate(3400000);
      servicePlans.resolveBooking.mockResolvedValue(planResolution);

      await service.checkout({
        payment_method_id: 7,
        items: [{ product_id: OPEN_SERVICE_ID, quantity: 1, unit_price: 1 }],
        bookings: [{ product_id: OPEN_SERVICE_ID, date: '2026-11-02', pax_adults: 4, pax_children: 0 }],
      } as any);

      expect(servicePlans.resolveBooking).toHaveBeenCalledWith(
        expect.objectContaining({ id: OPEN_SERVICE_ID }),
        { date: '2026-11-02', departure_id: null, pax_adults: 4, pax_children: 0, variant: null },
      );
      const data = prisma.orders.create.mock.calls[0][0].data;
      const line = data.order_items.create[0];
      expect(line.product_name).toBe('Expedición Cabo de la Vela (4 personas × $850.000)');
      expect(Number(line.quantity)).toBe(1);
      expect(Number(line.unit_price)).toBe(3400000);
      expect(Number(line.total_price)).toBe(3400000);
      expect(reservations.create).toHaveBeenCalledWith(
        expect.objectContaining({ product_id: OPEN_SERVICE_ID, skip_order_creation: true, pax_adults: 4, pax_children: 0, departure_id: undefined }),
        { checkoutPlanLine: true },
      );
    });

    it('paquete con variante cobra la variante: el plan se resuelve con el precio de la variante y la línea conserva su variante', async () => {
      mockPlanProduct({ base_price: 0 });
      const { reservations } = mockBookingLinking();
      reservations.create.mockResolvedValue({ id: 71 });
      mockOrderCreate(1200000);
      const variant = {
        id: 71,
        product_id: OPEN_SERVICE_ID,
        price_override: 1200000,
        is_on_sale: false,
        sale_price: null,
        service_pricing_type: null,
        service_duration_minutes: null,
      };
      prisma.product_variants.findUnique.mockResolvedValue(variant);
      servicePlans.resolveBooking.mockResolvedValue({ ...planResolution, paxAdults: 2, totalPax: 2, price: 1200000, unitPrice: 1200000, priceMode: 'per_group' });

      await service.checkout({
        payment_method_id: 7,
        items: [{ product_id: OPEN_SERVICE_ID, product_variant_id: 71, quantity: 1 }],
        bookings: [{ product_id: OPEN_SERVICE_ID, product_variant_id: 71, date: '2026-11-02', pax_adults: 2 }],
      } as any);

      expect(servicePlans.resolveBooking).toHaveBeenCalledWith(
        expect.objectContaining({ id: OPEN_SERVICE_ID }),
        expect.objectContaining({ variant: expect.objectContaining({ id: 71, price_override: 1200000 }) }),
      );
      const line = prisma.orders.create.mock.calls[0][0].data.order_items.create[0];
      expect(Number(line.unit_price)).toBe(1200000);
      expect(line.product_variant_id).toBe(71);
    });

    it('variante por hora de un producto Paquete no entra al flujo de plan', async () => {
      mockPlanProduct();
      const { reservations } = mockBookingLinking();
      reservations.create.mockResolvedValue({ id: 72 });
      mockOrderCreate(50000);
      prisma.product_variants.findUnique.mockResolvedValue({
        id: 72,
        product_id: OPEN_SERVICE_ID,
        price_override: 50000,
        is_on_sale: false,
        sale_price: null,
        service_pricing_type: 'per_hour',
        service_duration_minutes: 60,
      });

      await service.checkout({
        payment_method_id: 7,
        items: [{ product_id: OPEN_SERVICE_ID, product_variant_id: 72, quantity: 1 }],
        bookings: [{ product_id: OPEN_SERVICE_ID, product_variant_id: 72, date: '2026-11-02', start_time: '10:00', end_time: '11:00' }],
      } as any);

      expect(servicePlans.resolveBooking).not.toHaveBeenCalled();
      // The line is priced the ordinary way, with the chosen variant (not the plan total).
      expect((service as any).storefrontPrice.resolveLine).toHaveBeenCalledWith(
        expect.objectContaining({ variant: expect.objectContaining({ id: 72 }) }),
      );
    });

    it('un paquete sin «Requiere reserva previa» y sin reservas se cobra normal: precio del catálogo y cantidad N', async () => {
      mockPlanProduct({ requires_booking: false });
      mockBookingLinking();
      mockOrderCreate(2550000);

      await service.checkout({
        payment_method_id: 7,
        items: [{ product_id: OPEN_SERVICE_ID, quantity: 3 }],
      } as any);

      expect(servicePlans.resolveBooking).not.toHaveBeenCalled();
      const line = prisma.orders.create.mock.calls[0][0].data.order_items.create[0];
      expect(Number(line.quantity)).toBe(3);
      expect(Number(line.unit_price)).toBe(850000);
    });

    it('plan in cart: without its booking the checkout is rejected before any order', async () => {
      mockPlanProduct();
      const { reservations } = mockBookingLinking();
      mockOrderCreate(3400000);

      await expect(
        service.checkout({ payment_method_id: 7, items: [{ product_id: OPEN_SERVICE_ID, quantity: 1 }] } as any),
      ).rejects.toMatchObject({ errorCode: 'SERVICE_BOOKING_001' });
      expect(servicePlans.resolveBooking).not.toHaveBeenCalled();
      expect(reservations.create).not.toHaveBeenCalled();
      expect(prisma.orders.create).not.toHaveBeenCalled();
    });

    it('plan in cart: a group above the maximum is rejected with the server code', async () => {
      mockPlanProduct();
      mockBookingLinking();
      mockOrderCreate(0);
      servicePlans.resolveBooking.mockRejectedValue(
        Object.assign(new Error('above max'), { errorCode: 'SERVICE_PLAN_010' }),
      );

      await expect(
        service.checkout({
          payment_method_id: 7,
          items: [{ product_id: OPEN_SERVICE_ID, quantity: 1 }],
          bookings: [{ product_id: OPEN_SERVICE_ID, date: '2026-11-02', pax_adults: 99 }],
        } as any),
      ).rejects.toMatchObject({ errorCode: 'SERVICE_PLAN_010' });
      expect(prisma.orders.create).not.toHaveBeenCalled();
    });

    it('plan in cart on an event without enough seats is rejected before any order', async () => {
      mockPlanProduct();
      const { reservations } = mockBookingLinking();
      mockOrderCreate(3400000);
      servicePlans.resolveBooking.mockResolvedValue({ ...planResolution, departureId: 9 });
      servicePlans.assertDepartureSeats.mockRejectedValue(
        Object.assign(new Error('no seats'), { errorCode: 'SERVICE_PLAN_008' }),
      );

      await expect(
        service.checkout({
          payment_method_id: 7,
          items: [{ product_id: OPEN_SERVICE_ID, quantity: 1 }],
          bookings: [{ product_id: OPEN_SERVICE_ID, date: '2026-11-02', pax_adults: 4, departure_id: 9 }],
        } as any),
      ).rejects.toMatchObject({ errorCode: 'SERVICE_PLAN_008' });
      expect(servicePlans.assertDepartureSeats).toHaveBeenCalledWith(OPEN_SERVICE_ID, 9, 4);
      expect(prisma.orders.create).not.toHaveBeenCalled();
      expect(reservations.create).not.toHaveBeenCalled();
    });

    it('two plan lines (different variants) on the same event add their people before any order (r2 P3-3)', async () => {
      mockPlanProduct({ base_price: 0 });
      const { reservations } = mockBookingLinking();
      mockOrderCreate(2400000);
      const variantOf = (id: number) => ({
        id, product_id: OPEN_SERVICE_ID, price_override: 600000, is_on_sale: false, sale_price: null,
        service_pricing_type: null, service_duration_minutes: null,
      });
      prisma.product_variants.findUnique.mockImplementation(({ where }: any) => Promise.resolve(variantOf(where.id)));
      servicePlans.resolveBooking.mockImplementation((_p: unknown, input: any) =>
        Promise.resolve({ ...planResolution, departureId: 9, paxAdults: input.pax_adults, totalPax: input.pax_adults }),
      );
      servicePlans.assertDepartureSeats.mockRejectedValue(
        Object.assign(new Error('no seats'), { errorCode: 'SERVICE_PLAN_008' }),
      );

      await expect(
        service.checkout({
          payment_method_id: 7,
          items: [
            { product_id: OPEN_SERVICE_ID, product_variant_id: 81, quantity: 1 },
            { product_id: OPEN_SERVICE_ID, product_variant_id: 82, quantity: 1 },
          ],
          bookings: [
            { product_id: OPEN_SERVICE_ID, product_variant_id: 81, date: '2026-11-02', pax_adults: 4, departure_id: 9 },
            { product_id: OPEN_SERVICE_ID, product_variant_id: 82, date: '2026-11-02', pax_adults: 3, departure_id: 9 },
          ],
        } as any),
      ).rejects.toMatchObject({ errorCode: 'SERVICE_PLAN_008' });
      expect(servicePlans.assertDepartureSeats).toHaveBeenCalledTimes(1);
      expect(servicePlans.assertDepartureSeats).toHaveBeenCalledWith(OPEN_SERVICE_ID, 9, 7);
      expect(prisma.orders.create).not.toHaveBeenCalled();
      expect(reservations.create).not.toHaveBeenCalled();
    });

    it('M-1: a station_rate line with quantity > 1 is rejected before anything is created', async () => {
      mockStationRateProduct();
      const { reservations } = mockBookingLinking();
      mockOrderCreate(72000);

      await expect(
        service.checkout({
          ...stationDto,
          items: [{ product_id: STATION_SERVICE_ID, quantity: 2 }],
          bookings: [stationDto.bookings[0], { ...stationDto.bookings[0], start_time: '14:00', end_time: '15:00' }],
        } as any),
      ).rejects.toMatchObject({
        errorCode: 'SERVICE_BOOKING_001',
        message: 'Cada horario de una estación se compra por separado.',
      });
      expect(rentalQuote.quote).not.toHaveBeenCalled();
      expect(reservations.create).not.toHaveBeenCalled();
      expect(prisma.orders.create).not.toHaveBeenCalled();
    });

    it('H-3: a booking on a station that does not charge online is not blocked by another station of the same product', async () => {
      mockServiceProducts();
      const { reservations } = mockBookingLinking();
      reservations.create.mockResolvedValue({ id: 65 });
      mockOrderCreate(10000);
      // Only "Cava VIP" (id 6) charges online; the booking is on "Cava 2" (id 5).
      storePrisma.service_stations.findFirst.mockImplementation((args: any) =>
        Promise.resolve(args.where?.id?.in?.includes(6) ? { id: 6 } : null),
      );

      await service.checkout({ ...stationDto } as any);

      expect(storePrisma.service_stations.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ id: { in: [5] }, OR: expect.any(Array) }),
        }),
      );
      expect(reservations.create).toHaveBeenCalled();
    });

    it('H-3: a booking on the station that charges online is still rejected with STATION_BOOKING_010', async () => {
      mockServiceProducts();
      const { reservations } = mockBookingLinking();
      mockOrderCreate(10000);
      storePrisma.service_stations.findFirst.mockImplementation((args: any) =>
        Promise.resolve(args.where?.id?.in?.includes(5) ? { id: 5 } : null),
      );

      await expect(service.checkout({ ...stationDto } as any)).rejects.toMatchObject({
        errorCode: 'STATION_BOOKING_010',
      });
      expect(reservations.create).not.toHaveBeenCalled();
    });

    it('H-3: a booking without station_id keeps the product-wide guard (the allocator may land on a charging station)', async () => {
      mockServiceProducts();
      const { reservations } = mockBookingLinking();
      mockOrderCreate(10000);
      storePrisma.service_stations.findFirst.mockResolvedValue({ id: 6 });
      const { station_id: _omit, ...bookingWithoutStation } = stationDto.bookings[0];

      await expect(
        service.checkout({ ...stationDto, bookings: [bookingWithoutStation] } as any),
      ).rejects.toMatchObject({ errorCode: 'STATION_BOOKING_010' });
      const where = storePrisma.service_stations.findFirst.mock.calls[0][0].where;
      expect(where.id).toBeUndefined();
      expect(where.service_station_services_station_fkey).toEqual({ some: { product_id: { in: [STATION_SERVICE_ID] } } });
      expect(reservations.create).not.toHaveBeenCalled();
    });

    it('un servicio de estación sin tarifa por tiempo conserva su precio y no se cotiza', async () => {
      mockServiceProducts();
      const { reservations } = mockBookingLinking();
      reservations.create.mockResolvedValue({ id: 62 });
      mockOrderCreate(10000);

      const result: any = await service.checkout({ ...stationDto } as any);

      expect(rentalQuote.quote).not.toHaveBeenCalled();
      expect(result.items).toEqual([
        expect.objectContaining({ unit_price: 10000 }),
      ]);
    });

    it('una estación sin anticipo obligatorio sigue el flujo de siempre: la reserva se intenta y el carrito no se rechaza', async () => {
      mockServiceProducts();
      const { reservations } = mockBookingLinking();
      reservations.create.mockRejectedValue(new Error('sin cupo'));
      mockOrderCreate(10000);

      await expect(service.checkout({ ...stationDto } as any)).rejects.toThrow('sin cupo');
      expect(storePrisma.service_stations.findFirst).toHaveBeenCalled();
    });

    it('falla el checkout cuando la reserva CON estación falla (sin orden creada)', async () => {
      mockServiceProducts();
      const { reservations } = mockBookingLinking();
      reservations.create.mockRejectedValue(new Error('sin cupo'));
      mockOrderCreate(10000);

      await expect(service.checkout({ ...stationDto } as any)).rejects.toThrow(
        'sin cupo',
      );
      expect(prisma.orders.create).not.toHaveBeenCalled();
    });

    it('S1: a seat conflict on a booking WITHOUT station aborts the checkout with CHECKOUT_BOOKING_TAKEN_001 and no order', async () => {
      mockServiceProducts();
      const { reservations } = mockBookingLinking();
      reservations.create.mockRejectedValue(
        new VendixHttpException(ErrorCodes.SERVICE_PLAN_008),
      );
      mockOrderCreate(10000);

      await expect(
        service.checkout({
          payment_method_id: 7,
          items: [{ product_id: OPEN_SERVICE_ID, quantity: 1 }],
          bookings: [{ product_id: OPEN_SERVICE_ID, date: '2026-11-02', start_time: '09:00', end_time: '10:00' }],
        } as any),
      ).rejects.toMatchObject({
        status: 409,
        response: expect.objectContaining({
          error_code: 'CHECKOUT_BOOKING_TAKEN_001',
          message: 'Ese horario/cupo se acaba de ocupar. Elige otro horario o fecha para continuar.',
          details: expect.objectContaining({ original_error_code: 'SERVICE_PLAN_008' }),
        }),
      });
      expect(prisma.orders.create).not.toHaveBeenCalled();
    });

    it('S1: a generic 409 conflict (slot taken) on a station booking maps to the new code too', async () => {
      mockServiceProducts();
      const { reservations } = mockBookingLinking();
      reservations.create.mockRejectedValue(new ConflictException('El horario solicitado no esta disponible'));
      mockOrderCreate(10000);

      await expect(service.checkout({ ...stationDto } as any)).rejects.toMatchObject({
        response: expect.objectContaining({ error_code: 'CHECKOUT_BOOKING_TAKEN_001' }),
      });
      expect(prisma.orders.create).not.toHaveBeenCalled();
    });

    it('S1: a 409 that is not a taken slot/seat (outside opening hours) reaches the customer unchanged', async () => {
      mockServiceProducts();
      const { reservations } = mockBookingLinking();
      reservations.create.mockRejectedValue(new VendixHttpException(ErrorCodes.STATION_016));
      mockOrderCreate(10000);

      await expect(service.checkout({ ...stationDto } as any)).rejects.toMatchObject({
        response: expect.objectContaining({ error_code: 'STATION_016' }),
      });
      expect(prisma.orders.create).not.toHaveBeenCalled();
    });

    it('S1: when the second booking conflicts, the first one already created is cancelled and no order exists', async () => {
      mockServiceProducts();
      const { reservations } = mockBookingLinking();
      reservations.create
        .mockResolvedValueOnce({ id: 90 })
        .mockRejectedValueOnce(new VendixHttpException(ErrorCodes.SERVICE_PLAN_008));
      mockOrderCreate(10000);
      const openBooking = { product_id: OPEN_SERVICE_ID, date: '2026-11-02', start_time: '09:00', end_time: '10:00' };

      await expect(
        service.checkout({
          payment_method_id: 7,
          items: [{ product_id: OPEN_SERVICE_ID, quantity: 2 }],
          bookings: [openBooking, { ...openBooking, start_time: '11:00', end_time: '12:00' }],
        } as any),
      ).rejects.toMatchObject({
        response: expect.objectContaining({ error_code: 'CHECKOUT_BOOKING_TAKEN_001' }),
      });
      expect(reservations.cancel).toHaveBeenCalledWith(90);
      expect(prisma.orders.create).not.toHaveBeenCalled();
    });

    it('S1: a non-conflict error from a booking without station is rethrown unchanged and creates no order', async () => {
      mockServiceProducts();
      const { reservations } = mockBookingLinking();
      reservations.create.mockRejectedValue(new Error('sin agenda'));
      mockOrderCreate(10000);

      await expect(
        service.checkout({
          payment_method_id: 7,
          items: [{ product_id: OPEN_SERVICE_ID, quantity: 1 }],
          bookings: [{ product_id: OPEN_SERVICE_ID, date: '2026-11-02', start_time: '09:00', end_time: '10:00' }],
        } as any),
      ).rejects.toThrow('sin agenda');
      expect(prisma.orders.create).not.toHaveBeenCalled();
    });

    it('#1512 r1 P2-2: a stock failure after the order undoes the checkout: order and payment cancelled, stock and booking released', async () => {
      mockServiceProducts();
      const { reservations } = mockBookingLinking();
      reservations.create.mockResolvedValue({ id: 92 });
      mockOrderCreate(10000);
      prisma.payments.updateMany = jest.fn().mockResolvedValue({ count: 1 });
      const stock = (service as any).stockLevelManager;
      (service as any).stockValidatorService.resolveEffectiveTracking.mockReturnValue(true);
      stock.reserveStock.mockRejectedValueOnce(new VendixHttpException(ErrorCodes.INV_STOCK_001));
      stock.releaseReservationsByReference = jest.fn().mockResolvedValue(undefined);

      await expect(
        service.checkout({
          payment_method_id: 7,
          items: [{ product_id: OPEN_SERVICE_ID, quantity: 1 }],
          bookings: [{ product_id: OPEN_SERVICE_ID, date: '2026-11-02', start_time: '09:00', end_time: '10:00' }],
        } as any),
      ).rejects.toMatchObject({ response: expect.objectContaining({ error_code: 'INV_STOCK_001' }) });

      expect(prisma.orders.updateMany).toHaveBeenCalledWith({
        where: { id: 1, store_id: STORE_ID },
        data: expect.objectContaining({ state: 'cancelled' }),
      });
      expect(prisma.payments.updateMany).toHaveBeenCalledWith({
        where: { id: 999, order_id: 1, state: 'pending' },
        data: expect.objectContaining({ state: 'cancelled' }),
      });
      expect(stock.releaseReservationsByReference).toHaveBeenCalledWith('order', 1, 'cancelled');
      expect(reservations.cancel).toHaveBeenCalledWith(92);
    });

    it('S1: a booking without station is created before the order and linked to it afterwards', async () => {
      mockServiceProducts();
      const { reservations, linkBookings } = mockBookingLinking();
      reservations.create.mockResolvedValue({ id: 91 });
      mockOrderCreate(10000);

      const result: any = await service.checkout({
        payment_method_id: 7,
        items: [{ product_id: OPEN_SERVICE_ID, quantity: 1 }],
        bookings: [{ product_id: OPEN_SERVICE_ID, date: '2026-11-02', start_time: '09:00', end_time: '10:00' }],
      } as any);

      expect(result.order_id).toBe(1);
      expect(reservations.create).toHaveBeenCalledWith(
        expect.objectContaining({
          product_id: OPEN_SERVICE_ID,
          date: '2026-11-02',
          start_time: '09:00',
          end_time: '10:00',
          channel: 'ecommerce',
          skip_order_creation: true,
          skip_availability_check: false,
        }),
        { checkoutPlanLine: true },
      );
      expect(linkBookings).toHaveBeenCalledWith({
        where: { id: 91, store_id: 1, order_id: null },
        data: { order_id: 1, updated_at: expect.any(Date) },
      });
    });

    it('reserva la estación antes de crear la orden y la vincula después', async () => {
      mockServiceProducts();
      const { reservations, linkBookings } = mockBookingLinking();
      reservations.create.mockResolvedValue({ id: 55 });
      mockOrderCreate(10000);

      const result: any = await service.checkout({ ...stationDto } as any);

      expect(result.order_id).toBe(1);
      expect(reservations.create).toHaveBeenCalledTimes(1);
      expect(reservations.create).toHaveBeenCalledWith(
        expect.objectContaining({
          product_id: STATION_SERVICE_ID,
          station_id: 5,
          skip_order_creation: true,
        }),
        { checkoutPlanLine: true },
      );
      // La reserva previa queda vinculada a la orden creada.
      expect(linkBookings).toHaveBeenCalledWith({
        where: { id: 55, store_id: 1, order_id: null },
        data: { order_id: 1, updated_at: expect.any(Date) },
      });
    });

    describe('invitado con reserva (S9, switch allow_guest_booking)', () => {
      const guestDto = {
        ...stationDto,
        guest_customer: { first_name: 'Ana', email: 'ana@example.com', phone: '3001234567' },
      };

      beforeEach(() => {
        jest.spyOn(RequestContextService, 'getUserId').mockReturnValue(undefined);
      });

      it('con el switch apagado rechaza al invitado con reserva sin crear orden ni reserva', async () => {
        mockServiceProducts();
        const { reservations } = mockBookingLinking();
        mockOrderCreate(10000);

        await expect(service.checkout({ ...guestDto } as any)).rejects.toMatchObject({
          errorCode: 'ECOM_CHECKOUT_001',
        });
        expect(reservations.create).not.toHaveBeenCalled();
        expect(prisma.orders.create).not.toHaveBeenCalled();
        // Refused before resolving the guest: no customer is created.
        expect(
          (service as any).customersService.resolveGuestCustomerForCheckout,
        ).not.toHaveBeenCalled();
      });

      it('un rechazo de validación de las reservas no deja creado el cliente invitado (S4)', async () => {
        mockServiceProducts();
        const { reservations } = mockBookingLinking();
        mockOrderCreate(10000);
        storePrisma.store_settings.findUnique.mockResolvedValue({
          settings: { ecommerce: { checkout: { allow_guest_booking: true } } },
        });
        const resolve = (service as any).customersService.resolveGuestCustomerForCheckout;
        resolve.mockResolvedValue({ customer_id: 77, was_created: true });

        // Two bookings for one cart unit: rejected before any order or booking exists.
        await expect(
          service.checkout({
            ...guestDto,
            bookings: [...guestDto.bookings, { ...guestDto.bookings[0], start_time: '11:00', end_time: '12:00' }],
          } as any),
        ).rejects.toMatchObject({ errorCode: 'SERVICE_BOOKING_001' });

        expect(resolve).not.toHaveBeenCalled();
        expect(reservations.create).not.toHaveBeenCalled();
      });

      it('la nota del cliente llega a la reserva creada (S2)', async () => {
        mockServiceProducts();
        const { reservations } = mockBookingLinking();
        reservations.create.mockResolvedValue({ id: 57 });
        mockOrderCreate(10000);
        storePrisma.store_settings.findUnique.mockResolvedValue({
          settings: { ecommerce: { checkout: { allow_guest_booking: true } } },
        });
        (service as any).customersService.resolveGuestCustomerForCheckout.mockResolvedValue({
          customer_id: 77,
          was_created: true,
        });

        await service.checkout({
          ...guestDto,
          bookings: [{ ...guestDto.bookings[0], notes: '  Vamos dos personas.  ' }],
        } as any);

        expect(reservations.create).toHaveBeenCalledWith(
          expect.objectContaining({ notes: 'Vamos dos personas.' }),
          { checkoutPlanLine: true },
        );
      });

      it('con el switch encendido reserva y crea la orden para el cliente invitado resuelto', async () => {
        mockServiceProducts();
        const { reservations, linkBookings } = mockBookingLinking();
        reservations.create.mockResolvedValue({ id: 57 });
        mockOrderCreate(10000);
        storePrisma.store_settings.findUnique.mockResolvedValue({
          settings: { ecommerce: { checkout: { allow_guest_booking: true } } },
        });
        (service as any).customersService.resolveGuestCustomerForCheckout.mockResolvedValue({
          customer_id: 77,
          was_created: true,
        });

        const result: any = await service.checkout({ ...guestDto } as any);

        expect(result.order_id).toBe(1);
        expect(reservations.create).toHaveBeenCalledWith(
          expect.objectContaining({ customer_id: 77, product_id: STATION_SERVICE_ID, station_id: 5 }),
          { checkoutPlanLine: true },
        );
        expect(linkBookings).toHaveBeenCalledWith(
          expect.objectContaining({ where: { id: 57, store_id: 1, order_id: null } }),
        );
      });

      it('con reserva, el invitado se resuelve solo por correo: el teléfono no busca ni reescribe otra cuenta', async () => {
        mockServiceProducts();
        const { reservations } = mockBookingLinking();
        reservations.create.mockResolvedValue({ id: 57 });
        mockOrderCreate(10000);
        storePrisma.store_settings.findUnique.mockResolvedValue({
          settings: { ecommerce: { checkout: { allow_guest_booking: true } } },
        });
        const resolve = (service as any).customersService.resolveGuestCustomerForCheckout;
        resolve.mockResolvedValue({ customer_id: 77, was_created: true });

        await service.checkout({ ...guestDto } as any);

        // The phone is kept for the new customer record, but never used to match (D1).
        expect(resolve).toHaveBeenCalledWith(
          1,
          expect.objectContaining({ email: 'ana@example.com', phone: '3001234567' }),
          { match_by_phone: false },
        );
      });

      describe('QUI-1121 — una reserva sin cuenta nunca queda sin cliente', () => {
        const enableGuestBooking = () =>
          storePrisma.store_settings.findUnique.mockResolvedValue({
            settings: { ecommerce: { checkout: { allow_guest_booking: true } } },
          });

        it.each([
          ['sin correo', { first_name: 'Ana', phone: '3001234567' }],
          ['sin teléfono', { first_name: 'Ana', email: 'ana@example.com' }],
          ['con correo inválido', { first_name: 'Ana', email: 'ana@', phone: '3001234567' }],
        ])('%s rechaza con STATION_BOOKING_014 sin crear cliente, reserva ni orden', async (_label, guest) => {
          mockServiceProducts();
          const { reservations } = mockBookingLinking();
          mockOrderCreate(10000);
          enableGuestBooking();
          const resolve = (service as any).customersService.resolveGuestCustomerForCheckout;

          await expect(
            service.checkout({ ...guestDto, guest_customer: guest } as any),
          ).rejects.toMatchObject({ errorCode: 'STATION_BOOKING_014', status: 400 });

          expect(resolve).not.toHaveBeenCalled();
          expect(reservations.create).not.toHaveBeenCalled();
          expect(prisma.orders.create).not.toHaveBeenCalled();
        });

        it('cliente existente por correo: la orden y la cita guardan el contacto escrito', async () => {
          jest.spyOn(RequestContextService, 'getUserId').mockReturnValue(undefined);
          mockServiceProducts();
          const { reservations, linkBookings } = mockBookingLinking();
          reservations.create.mockResolvedValue({ id: 55 });
          mockOrderCreate(10000);
          enableGuestBooking();
          (service as any).customersService.resolveGuestCustomerForCheckout.mockResolvedValue({
            customer_id: 77,
            was_created: false,
            was_updated: false,
          });

          await service.checkout({
            ...guestDto,
            guest_customer: {
              first_name: 'Otra',
              last_name: 'Persona',
              email: 'ana@example.com',
              phone: '311 000 0000',
              document_type: 'CC',
              document_number: '1.098.765.432',
            },
          } as any);

          const contact = {
            contact_name: 'Otra Persona',
            contact_phone: '3110000000',
            contact_email: 'ana@example.com',
          };
          expect(prisma.orders.create.mock.calls[0][0].data).toMatchObject({
            customer_id: 77,
            ...contact,
            contact_document_type: 'CC',
            contact_document_number: '1098765432',
            // Compra sin sesión: se factura siempre a Consumidor final.
            is_guest_checkout: true,
          });
          expect(linkBookings).toHaveBeenCalledWith({
            where: { id: 55, store_id: 1, order_id: null },
            data: { order_id: 1, ...contact, updated_at: expect.any(Date) },
          });
        });

        it('si el cliente invitado no se resuelve, rechaza en vez de crear la reserva sin cliente', async () => {
          mockServiceProducts();
          const { reservations } = mockBookingLinking();
          mockOrderCreate(10000);
          enableGuestBooking();
          (service as any).customersService.resolveGuestCustomerForCheckout.mockResolvedValue(null);

          await expect(service.checkout({ ...guestDto } as any)).rejects.toMatchObject({
            errorCode: 'STATION_BOOKING_014',
          });
          expect(reservations.create).not.toHaveBeenCalled();
          expect(prisma.orders.create).not.toHaveBeenCalled();
        });
      });
    });

    it('two bookings without station for two cart units are both created and linked to the order', async () => {
      mockServiceProducts();
      const { reservations } = mockBookingLinking();
      reservations.create.mockResolvedValue({ id: 56 });
      mockOrderCreate(10000);
      const openBooking = {
        product_id: OPEN_SERVICE_ID,
        date: '2026-11-02',
        start_time: '09:00',
        end_time: '10:00',
      };

      const result: any = await service.checkout({
        payment_method_id: 7,
        items: [{ product_id: OPEN_SERVICE_ID, quantity: 2 }],
        bookings: [openBooking, openBooking],
      } as any);

      expect(result.order_id).toBe(1);
      expect(prisma.orders.create).toHaveBeenCalledTimes(1);
    });

    describe('release #1519 NO-GO P0-1 — every booking needs its cart unit', () => {
      const planBooking = { product_id: OPEN_SERVICE_ID, date: '2026-11-02', pax_adults: 10, pax_children: 0, departure_id: 9 };

      it('a plan booking without the plan in the cart is rejected before any seat, guest, order or payment', async () => {
        jest.spyOn(RequestContextService, 'getUserId').mockReturnValue(undefined);
        storePrisma.store_settings.findUnique.mockResolvedValue({
          settings: { ecommerce: { checkout: { allow_guest_booking: true } } },
        });
        mockPlanProduct();
        const { reservations, linkBookings } = mockBookingLinking();
        mockOrderCreate(10000);
        const resolveGuest = (service as any).customersService.resolveGuestCustomerForCheckout;

        await expect(
          service.checkout({
            payment_method_id: 7,
            items: [{ product_id: PRODUCT_BASE.id, quantity: 1 }],
            bookings: [planBooking],
            guest_customer: { first_name: 'Ana', email: 'ana@example.com' },
          } as any),
        ).rejects.toMatchObject({ errorCode: 'SERVICE_BOOKING_001', status: 409 });

        expect(reservations.create).not.toHaveBeenCalled();
        expect(servicePlans.resolveBooking).not.toHaveBeenCalled();
        expect(resolveGuest).not.toHaveBeenCalled();
        expect(prisma.orders.create).not.toHaveBeenCalled();
        expect(prisma.payments.create).not.toHaveBeenCalled();
        expect(linkBookings).not.toHaveBeenCalled();
      });

      it('a booking of a normal service without station that is not in the cart is rejected', async () => {
        mockServiceProducts();
        const { reservations } = mockBookingLinking();
        mockOrderCreate(10000);

        await expect(
          service.checkout({
            payment_method_id: 7,
            items: [{ product_id: PRODUCT_BASE.id, quantity: 1 }],
            bookings: [{ product_id: OPEN_SERVICE_ID, date: '2026-11-02', start_time: '09:00', end_time: '10:00' }],
          } as any),
        ).rejects.toMatchObject({ errorCode: 'SERVICE_BOOKING_001' });
        expect(reservations.create).not.toHaveBeenCalled();
        expect(prisma.orders.create).not.toHaveBeenCalled();
      });

      it('more bookings than cart units of a service without station are rejected', async () => {
        mockServiceProducts();
        const { reservations } = mockBookingLinking();
        mockOrderCreate(10000);
        const openBooking = { product_id: OPEN_SERVICE_ID, date: '2026-11-02', start_time: '09:00', end_time: '10:00' };

        await expect(
          service.checkout({
            payment_method_id: 7,
            items: [{ product_id: OPEN_SERVICE_ID, quantity: 1 }],
            bookings: [openBooking, { ...openBooking, start_time: '11:00', end_time: '12:00' }],
          } as any),
        ).rejects.toMatchObject({ errorCode: 'SERVICE_BOOKING_001' });
        expect(reservations.create).not.toHaveBeenCalled();
        expect(prisma.orders.create).not.toHaveBeenCalled();
      });

      it('a booking of another variant than the cart line is rejected', async () => {
        mockPlanProduct();
        const { reservations } = mockBookingLinking();
        mockOrderCreate(10000);

        await expect(
          service.checkout({
            payment_method_id: 7,
            items: [{ product_id: OPEN_SERVICE_ID, quantity: 1 }],
            bookings: [{ ...planBooking, product_variant_id: 55 }],
          } as any),
        ).rejects.toMatchObject({ errorCode: 'SERVICE_BOOKING_001' });
        expect(reservations.create).not.toHaveBeenCalled();
        expect(prisma.orders.create).not.toHaveBeenCalled();
      });

      it('the plan in the cart with its booking still books and charges it', async () => {
        mockPlanProduct();
        const { reservations, linkBookings } = mockBookingLinking();
        reservations.create.mockResolvedValue({ id: 71 });
        mockOrderCreate(3400000);
        servicePlans.resolveBooking.mockResolvedValue(planResolution);

        const result: any = await service.checkout({
          payment_method_id: 7,
          items: [{ product_id: OPEN_SERVICE_ID, quantity: 1 }],
          bookings: [{ product_id: OPEN_SERVICE_ID, date: '2026-11-02', pax_adults: 4, pax_children: 0 }],
        } as any);

        expect(result.order_id).toBe(1);
        expect(reservations.create).toHaveBeenCalledTimes(1);
        expect(Number(prisma.orders.create.mock.calls[0][0].data.order_items.create[0].total_price)).toBe(3400000);
        expect(linkBookings).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 71, store_id: 1, order_id: null } }));
      });
    });

    it('booking extra CON estación aborta con SERVICE_BOOKING_001', async () => {
      mockServiceProducts();
      mockBookingLinking();
      mockOrderCreate(10000);
      const stationBooking = (stationDto.bookings as any[])[0];

      await expect(
        service.checkout({ ...stationDto, bookings: [stationBooking, stationBooking] } as any),
      ).rejects.toMatchObject({
        response: expect.objectContaining({ error_code: 'SERVICE_BOOKING_001' }),
      });
      expect(prisma.orders.create).not.toHaveBeenCalled();
    });
  });

  describe('S12 — los destinos de línea se resuelven una sola vez por checkout', () => {
    const industryReads = () =>
      prisma.stores.findUnique.mock.calls.filter(
        ([args]: any[]) => args?.select?.industries === true,
      );

    it('checkout(): una sola lectura de industria (una resolución de destinos) y el mismo resultado de siempre', async () => {
      mockOrderCreate(10000);

      const result: any = await service.checkout({
        payment_method_id: 7,
        items: [{ product_id: PRODUCT_BASE.id, quantity: 1 }],
        channel: 'whatsapp',
      } as any);

      expect(industryReads()).toHaveLength(1);
      expect(prisma.orders.create).toHaveBeenCalledTimes(1);
      expect(result.channel).toBe('whatsapp');
    });

    it('whatsappCheckout(): una sola lectura de industria', async () => {
      mockOrderCreate(10000);

      await service.whatsappCheckout({
        items: [{ product_id: PRODUCT_BASE.id, quantity: 1 }],
      } as any);

      expect(industryReads()).toHaveLength(1);
      expect(prisma.orders.create).toHaveBeenCalledTimes(1);
    });
  });

  describe('whatsappCheckout() — planes (PR #1510 r5 P3-6)', () => {
    it('rechaza un plan (SERVICE_PLAN_032) sin crear pedido: no cobra el precio de catálogo', async () => {
      prisma.products.findUnique.mockImplementation(({ where }: any) =>
        Promise.resolve(
          where.id === 900
            ? buildProduct({ id: 900, name: 'Tour', product_type: 'service', service_pricing_type: 'package', requires_booking: true })
            : null,
        ),
      );

      await expect(
        service.whatsappCheckout({ items: [{ product_id: 900, quantity: 1 }] } as any),
      ).rejects.toMatchObject({ errorCode: 'SERVICE_PLAN_032' });
      expect(prisma.orders.create).not.toHaveBeenCalled();
    });
  });

  describe('whatsappCheckout() — promotions share the same source of truth', () => {
    it('applies automatic promotions and returns discount details', async () => {
      promotionEngine.quoteDiscounts.mockResolvedValue({
        subtotal: 10000,
        total_discount: 1500,
        promotional_subtotal: 8500,
        applied_promotions: [
          {
            promotion_id: 11,
            name: 'WA promo',
            code: null,
            type: 'percentage',
            scope: 'order',
            value: 15,
            is_auto_apply: true,
            discount_amount: 1500,
            applicable_item_ids: [0],
          },
        ],
        items: [
          {
            line_id: 0,
            product_id: PRODUCT_BASE.id,
            variant_id: null,
            quantity: 1,
            original_unit_price: 10000,
            promotion_discount: 1500,
            final_unit_price: 8500,
            final_line_total: 8500,
            promotion_ids: [11],
          },
        ],
        order_promotions_snapshot: [
          { promotion_id: 11, discount_amount: 1500 },
        ],
      });

      mockOrderCreate(8500);

      const response: any = await service.whatsappCheckout({
        items: [{ product_id: PRODUCT_BASE.id, quantity: 1 }],
      } as any);

      const orderArgs = prisma.orders.create.mock.calls[0][0].data;
      expect(orderArgs.channel).toBe('whatsapp');
      expect(orderArgs.discount_amount).toBe(1500);
      expect(orderArgs.grand_total).toBe(8500);
      // B8 (release-855): WhatsApp checkout never creates a `payments` row,
      // so the schema default is even more wrong here — nothing has ever
      // been collected for this order.
      expect(orderArgs.total_paid).toBe(0);
      expect(orderArgs.remaining_balance).toBe(8500);

      expect(promotionEngine.applyPromotion).toHaveBeenCalledWith(
        1,
        11,
        1500,
        USER_ID,
      );
      // WhatsApp doesn't create a payment row up front (only order); the
      // response is expected to surface the final total and discount fields
      // so the WhatsApp message references the same number.
      expect(response.total).toBe(8500);
      expect(response.discount_amount).toBe(1500);
      expect(response.promotion_discount).toBe(1500);
    });
  });

  describe('CP-tienda-checkout-whatsapp — canal único, sin efectivo, guest mínimo', () => {
    it("channel='whatsapp' recorre el mismo núcleo y marca la orden + respuesta", async () => {
      mockOrderCreate(10000);

      const result: any = await service.checkout({
        payment_method_id: 7,
        items: [{ product_id: PRODUCT_BASE.id, quantity: 1 }],
        channel: 'whatsapp',
      } as any);

      const orderArgs = prisma.orders.create.mock.calls[0][0].data;
      expect(orderArgs.channel).toBe('whatsapp');
      expect(result.channel).toBe('whatsapp');
      expect(result.items).toEqual([
        expect.objectContaining({
          name: 'Producto Base',
          quantity: 1,
          unit_price: 10000,
          total_price: 10000,
        }),
      ]);
    });

    it('permite el pago en efectivo si la entrega es pickup (recoger en tienda) (QUI-850)', async () => {
      mockOrderCreate(10000);
      prisma.store_payment_methods.findFirst.mockResolvedValue({
        id: 9,
        store_id: STORE_ID,
        state: 'enabled',
        system_payment_method: {
          id: 1,
          display_name: 'Efectivo',
          type: 'cash',
          provider: 'manual',
        },
      });
      storePrisma.shipping_methods.findFirst.mockResolvedValue({
        id: 1,
        type: 'pickup',
        store_id: STORE_ID,
        is_active: true,
      });

      const result: any = await service.checkout({
        payment_method_id: 9,
        shipping_method_id: 1,
        items: [{ product_id: PRODUCT_BASE.id, quantity: 1 }],
      } as any);

      expect(result).toBeDefined();
      expect(prisma.orders.create).toHaveBeenCalled();
      expect(prisma.payments.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            state: 'pending',
            store_payment_method_id: 9,
          }),
        }),
      );
    });

    it('rechaza el pago en efectivo si la entrega no es pickup (QUI-850)', async () => {
      mockOrderCreate(10000);
      prisma.store_payment_methods.findFirst.mockResolvedValue({
        id: 9,
        store_id: STORE_ID,
        state: 'enabled',
        system_payment_method: {
          id: 1,
          display_name: 'Efectivo',
          type: 'cash',
          provider: 'manual',
        },
      });
      storePrisma.shipping_methods.findFirst.mockResolvedValue({
        id: 2,
        type: 'own_fleet',
        store_id: STORE_ID,
        is_active: true,
      });

      const err = await service
        .checkout({
          payment_method_id: 9,
          shipping_method_id: 2,
          shipping_address_id: 1,
          items: [{ product_id: PRODUCT_BASE.id, quantity: 1 }],
        } as any)
        .then(
          () => null,
          (e) => e,
        );
      expect(err).toBeInstanceOf(VendixHttpException);
      expect(err.errorCode).toBe('ECOM_CHECKOUT_002');
      expect(prisma.orders.create).not.toHaveBeenCalled();
      expect(prisma.payments.create).not.toHaveBeenCalled();
    });

    it('getPaymentMethods excluye cash para envíos que no son pickup y lo permite en pickup (QUI-850)', async () => {
      prisma.store_payment_methods.findMany.mockResolvedValue([]);

      for (const shippingType of [undefined, 'own_fleet']) {
        jest.clearAllMocks();
        await service.getPaymentMethods(shippingType);
        expect(prisma.store_payment_methods.findMany).toHaveBeenCalledWith(
          expect.objectContaining({
            where: expect.objectContaining({
              AND: expect.arrayContaining([
                { system_payment_method: { type: { not: 'cash' } } },
              ]),
            }),
          }),
        );
      }

      jest.clearAllMocks();
      await service.getPaymentMethods('pickup');
      expect(prisma.store_payment_methods.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            AND: expect.not.arrayContaining([
              { system_payment_method: { type: { not: 'cash' } } },
            ]),
          }),
        }),
      );
    });

    it('getPaymentMethods keeps its public shape after the util extraction (bank instructions whitelisted)', async () => {
      prisma.store_payment_methods.findMany.mockResolvedValue([
        {
          id: 9,
          display_name: 'Bancolombia',
          min_amount: null,
          max_amount: null,
          custom_config: { bank_name: 'Bancolombia', account_number: '123', secret: 'x' },
          system_payment_method: {
            display_name: 'Transferencia',
            type: 'bank_transfer',
            provider: 'manual',
            processing_mode: 'DIRECT',
            logo_url: null,
          },
        },
        {
          id: 10,
          display_name: null,
          min_amount: null,
          max_amount: null,
          custom_config: { public_key: 'pk' },
          system_payment_method: {
            display_name: 'Wompi',
            type: 'wompi',
            provider: 'wompi',
            processing_mode: 'ONLINE',
            logo_url: 'logo',
          },
        },
      ]);

      const methods = await service.getPaymentMethods('own_fleet');

      expect(methods).toEqual([
        {
          id: 9,
          name: 'Bancolombia',
          type: 'bank_transfer',
          provider: 'manual',
          processing_mode: 'DIRECT',
          logo_url: null,
          min_amount: null,
          max_amount: null,
          payment_instructions: { bank_name: 'Bancolombia', account_number: '123' },
        },
        {
          id: 10,
          name: 'Wompi',
          type: 'wompi',
          provider: 'wompi',
          processing_mode: 'ONLINE',
          logo_url: 'logo',
          min_amount: null,
          max_amount: null,
        },
      ]);
    });

    it('getDeliveryOptions devuelve un tipo de entrega por método activo', async () => {
      storePrisma.shipping_methods.findMany.mockResolvedValue([
        { id: 1, name: 'Retiro en tienda', type: 'pickup' },
        { id: 2, name: 'Retiro sede norte', type: 'pickup' },
        { id: 3, name: 'Domicilio propio', type: 'own_fleet' },
      ]);

      const options = await service.getDeliveryOptions();

      expect(storePrisma.shipping_methods.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ store_id: STORE_ID }),
        }),
      );
      expect(options).toEqual([
        { method_id: 1, method_name: 'Retiro en tienda', delivery_type: 'pickup', requires_location: false },
        { method_id: 3, method_name: 'Domicilio propio', delivery_type: 'home_delivery', requires_location: false },
      ]);
    });

    it('getDeliveryOptions marca requires_location solo si algún método del tipo cobra por distancia', async () => {
      storePrisma.shipping_methods.findMany.mockResolvedValue([
        { id: 3, name: 'Domicilio fijo', type: 'own_fleet', distance_pricing_enabled: false },
        { id: 4, name: 'Domicilio por km', type: 'own_fleet', distance_pricing_enabled: true },
        { id: 5, name: 'Retiro en tienda', type: 'pickup', distance_pricing_enabled: null },
      ]);

      const options = await service.getDeliveryOptions();

      expect(storePrisma.shipping_methods.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          select: expect.objectContaining({ distance_pricing_enabled: true }),
        }),
      );
      expect(options).toEqual([
        { method_id: 3, method_name: 'Domicilio fijo', delivery_type: 'home_delivery', requires_location: true },
        { method_id: 5, method_name: 'Retiro en tienda', delivery_type: 'pickup', requires_location: false },
      ]);
    });

    it('getDeliveryOptions no pide ubicación cuando ningún método de domicilio cobra por distancia', async () => {
      storePrisma.shipping_methods.findMany.mockResolvedValue([
        { id: 75, name: 'Entrega rápida local', type: 'custom', distance_pricing_enabled: false },
      ]);

      const options = await service.getDeliveryOptions();

      expect(options).toEqual([
        { method_id: 75, method_name: 'Entrega rápida local', delivery_type: 'other', requires_location: false },
      ]);
    });

    it('la venta guest sin nombre se rechaza con ECOM_CHECKOUT_001', async () => {
      jest.spyOn(RequestContextService, 'getUserId').mockReturnValue(undefined);

      const err = await service
        .checkout({
          payment_method_id: 7,
          items: [{ product_id: PRODUCT_BASE.id, quantity: 1 }],
        } as any)
        .then(
          () => null,
          (e) => e,
        );
      expect(err).toBeInstanceOf(VendixHttpException);
      expect(err.errorCode).toBe('ECOM_CHECKOUT_001');
      expect(prisma.orders.create).not.toHaveBeenCalled();
    });

    describe('getBankAccountsForMethod (QUI-849)', () => {
      it('retorna las cuentas bancarias configuradas si el método es bank_transfer', async () => {
        prisma.stores.findUnique.mockResolvedValue({ organization_id: 1, store_code: 'EC' });
        prisma.store_payment_methods.findFirst.mockResolvedValue({
          id: 10,
          custom_config: { accounts: [{ id: 101 }] },
          system_payment_method: { type: 'bank_transfer' },
        });
        prisma.bank_accounts.findMany.mockResolvedValue([
          {
            id: 101,
            name: 'Cuenta Principal',
            bank_name: 'Bancolombia',
            account_number: '123456789',
            bre_b_key: '@mitienda',
            image_s3_key: null,
          },
        ]);

        const result = await service.getBankAccountsForMethod(10, STORE_ID);

        expect(result).toHaveLength(1);
        expect(result[0]).toEqual(
          expect.objectContaining({
            id: 101,
            bank_name: 'Bancolombia',
            account_number: '123456789',
            bre_b_key: '@mitienda',
          }),
        );
      });

      it('retorna array vacío si el método es voucher (no expone cuentas de transferencia)', async () => {
        prisma.stores.findUnique.mockResolvedValue({ organization_id: 1, store_code: 'EC' });
        prisma.store_payment_methods.findFirst.mockResolvedValue({
          id: 11,
          custom_config: { allow_validation: true },
          system_payment_method: { type: 'voucher' },
        });

        const result = await service.getBankAccountsForMethod(11, STORE_ID);

        expect(result).toEqual([]);
        expect(prisma.bank_accounts.findMany).not.toHaveBeenCalled();
      });

      it('retorna array vacío si el método de pago no existe', async () => {
        prisma.stores.findUnique.mockResolvedValue({ organization_id: 1, store_code: 'EC' });
        prisma.store_payment_methods.findFirst.mockResolvedValue(null);

        const result = await service.getBankAccountsForMethod(999, STORE_ID);

        expect(result).toEqual([]);
      });
    });
  });

  /**
   * QUI-1543 — tienda sin forma de pago para la entrega elegida: el pedido se
   * crea con su entrega real y el pago se acuerda por WhatsApp.
   */
  describe('pending_payment_agreement — pedido con el pago por acordar', () => {
    const settings = (checkout: object = { whatsapp_checkout: true, whatsapp_number: '+573001234567' }) =>
      storePrisma.store_settings.findUnique.mockResolvedValue({ settings: { ecommerce: { checkout } } });
    const dto = (over: object = {}) =>
      ({
        channel: 'whatsapp',
        pending_payment_agreement: true,
        shipping_method_id: 1,
        items: [{ product_id: PRODUCT_BASE.id, quantity: 1 }],
        ...over,
      }) as any;

    beforeEach(() => {
      settings();
      prisma.store_payment_methods.findMany.mockResolvedValue([]);
      storePrisma.shipping_methods.findFirst.mockResolvedValue({
        id: 1, type: 'pickup', store_id: STORE_ID, is_active: true,
      });
      prisma.orders.create.mockImplementation(({ data }: any) =>
        Promise.resolve({ ...data, id: 1, store_id: STORE_ID, order_items: [] }),
      );
    });

    it('conserva la entrega, queda todo por cobrar y no crea pago ni factura', async () => {
      const invoice = jest.spyOn(service as any, 'createInvoiceIfConfigured');
      await service.checkout(dto());
      const { data } = prisma.orders.create.mock.calls[0][0];
      expect(data).toMatchObject({
        channel: 'whatsapp', delivery_type: 'pickup', shipping_method_id: 1,
        state: 'pending_payment', total_paid: 0,
      });
      expect(data.remaining_balance).toBe(data.grand_total);
      expect(data.internal_notes).toContain('acordar el pago');
      expect(prisma.payments.create).not.toHaveBeenCalled();
      expect(invoice).not.toHaveBeenCalled();
    });

    it.each([
      ['la tienda sí tiene una forma de pago', () =>
        prisma.store_payment_methods.findMany.mockResolvedValue([
          { id: 9, system_payment_method: { type: 'cash', display_name: 'Efectivo' } },
        ]), {}],
      ['la tienda no recibe por WhatsApp', () => settings({ whatsapp_checkout: false, whatsapp_number: '+57300' }), {}],
      ['la tienda no tiene número', () => settings({ whatsapp_checkout: true, whatsapp_number: '' }), {}],
      ['no viene por WhatsApp', () => undefined, { channel: 'ecommerce' }],
      ['trae forma de pago', () => undefined, { payment_method_id: 9 }],
    ])('lo rechaza si %s', async (_why, arrange, over) => {
      arrange();
      await expect(service.checkout(dto(over))).rejects.toMatchObject({ errorCode: 'ECOM_CHECKOUT_002' });
      expect(prisma.orders.create).not.toHaveBeenCalled();
    });
  });

  /**
   * checkout-whatsapp-location-fallback (Paso 1) — `pending_shipping_assignment`.
   * Cuando el comprador no pudo ser ubicado (sin GPS/geocode), el storefront
   * ofrece confirmar por WhatsApp SIN método/tarifa de envío; la tienda lo
   * asigna después vía `assignShipping`. El backend NUNCA confía en el
   * frontend: revalida channel, ausencia de shipping_method_id/rate_id, y la
   * configuración de la tienda (whatsapp_checkout + whatsapp_number).
   */
  describe('pending_shipping_assignment — pedido WhatsApp con envío por asignar (Paso 1)', () => {
    function mockWhatsappCheckoutEnabled(
      overrides: Partial<{ whatsapp_checkout: boolean; whatsapp_number: string }> = {},
    ) {
      storePrisma.store_settings.findUnique.mockResolvedValue({
        settings: {
          ecommerce: {
            checkout: {
              whatsapp_checkout: overrides.whatsapp_checkout ?? true,
              whatsapp_number: overrides.whatsapp_number ?? '+573001234567',
            },
          },
        },
      });
    }

    function baseDto(over: Record<string, unknown> = {}) {
      return {
        channel: 'whatsapp',
        pending_shipping_assignment: true,
        items: [{ product_id: PRODUCT_BASE.id, quantity: 1 }],
        ...over,
      };
    }

    it('crea la orden sin método/tarifa de envío, delivery_type=other, sin fila de payments ni factura', async () => {
      mockWhatsappCheckoutEnabled();
      let capturedOrderData: any;
      prisma.orders.create.mockImplementation(({ data }: any) => {
        capturedOrderData = data;
        return Promise.resolve({
          id: 1,
          store_id: STORE_ID,
          order_number: data.order_number,
          grand_total: 10000,
          currency: data.currency,
          state: data.state,
          order_items: [],
        });
      });
      const createInvoiceSpy = jest.spyOn(
        service as any,
        'createInvoiceIfConfigured',
      );

      const result: any = await service.checkout(baseDto() as any);

      expect(capturedOrderData.channel).toBe('whatsapp');
      expect(capturedOrderData.delivery_type).toBe('other');
      expect(capturedOrderData.shipping_cost).toBe(0);
      expect(capturedOrderData.shipping_method_id).toBeNull();
      expect(capturedOrderData.shipping_rate_id).toBeNull();
      expect(capturedOrderData.state).toBe('pending_payment');
      // QUI-1543: nace por cobrar; con saldo 0 la ruta lo daba por pagado.
      expect(capturedOrderData.total_paid).toBe(0);
      expect(capturedOrderData.grand_total).toBeGreaterThan(0);
      expect(capturedOrderData.remaining_balance).toBe(capturedOrderData.grand_total);
      // Aviso operativo staff-only en `internal_notes`; `notes` queda libre
      // para la observación del comprador (el KDS la lee de ahí).
      expect(capturedOrderData.internal_notes).toEqual(
        expect.stringContaining('envío pendiente de asignar'),
      );
      expect(capturedOrderData.notes).toBeUndefined();
      expect(prisma.payments.create).not.toHaveBeenCalled();
      expect(createInvoiceSpy).not.toHaveBeenCalled();
      expect(result.channel).toBe('whatsapp');
      expect(result.payment_id).toBeNull();
    });

    it('notas siempre visibles (e-commerce): la nota de la orden y la nota de cada producto se guardan para cocina', async () => {
      mockWhatsappCheckoutEnabled();
      let capturedOrderData: any;
      prisma.orders.create.mockImplementation(({ data }: any) => {
        capturedOrderData = data;
        return Promise.resolve({
          id: 3,
          store_id: STORE_ID,
          order_number: data.order_number,
          grand_total: 10000,
          currency: data.currency,
          state: data.state,
          order_items: [],
        });
      });

      await service.checkout(
        baseDto({
          notes: '  Alergia al maní  ',
          items: [{ product_id: PRODUCT_BASE.id, quantity: 1, notes: '  Sin queso  ' }],
        }) as any,
      );

      // `orders.notes` es la que lee el KDS y el detalle de Producción/Planta.
      expect(capturedOrderData.notes).toBe('Alergia al maní');
      // `order_items.notes` es la que el disparo a cocina copia al ticket.
      const items = capturedOrderData.order_items.create;
      expect(items).toHaveLength(1);
      expect(items[0].notes).toBe('Sin queso');
    });

    it('con envío pendiente y observación: notes lleva solo la observación e internal_notes solo el aviso (sin duplicado)', async () => {
      mockWhatsappCheckoutEnabled();
      let capturedOrderData: any;
      prisma.orders.create.mockImplementation(({ data }: any) => {
        capturedOrderData = data;
        return Promise.resolve({
          id: 2,
          store_id: STORE_ID,
          order_number: data.order_number,
          grand_total: 10000,
          currency: data.currency,
          state: data.state,
          order_items: [],
        });
      });

      await service.checkout(
        baseDto({ notes: 'Timbre dos veces, por favor' }) as any,
      );

      // La observación va a la columna visible (KDS la muestra como Nota).
      expect(capturedOrderData.notes).toBe('Timbre dos veces, por favor');
      // El aviso operativo no arrastra la observación: el detalle no muestra
      // el mismo texto en Nota y en Staff (re-review 867, red flag 1).
      expect(capturedOrderData.internal_notes).toEqual(
        expect.stringContaining('envío pendiente de asignar'),
      );
      expect(capturedOrderData.internal_notes).not.toEqual(
        expect.stringContaining('Timbre dos veces'),
      );
    });

    it("rechaza con ECOM_CHECKOUT_PENDING_SHIPPING_001 si channel no es 'whatsapp'", async () => {
      mockWhatsappCheckoutEnabled();

      const err = await service
        .checkout(baseDto({ channel: 'ecommerce' }) as any)
        .then(
          () => null,
          (e) => e,
        );

      expect(err).toBeInstanceOf(VendixHttpException);
      expect(err.errorCode).toBe('ECOM_CHECKOUT_PENDING_SHIPPING_001');
      expect(prisma.orders.create).not.toHaveBeenCalled();
    });

    it('rechaza con ECOM_CHECKOUT_PENDING_SHIPPING_001 si viene shipping_method_id', async () => {
      mockWhatsappCheckoutEnabled();

      const err = await service
        .checkout(baseDto({ shipping_method_id: 1 }) as any)
        .then(
          () => null,
          (e) => e,
        );

      expect(err).toBeInstanceOf(VendixHttpException);
      expect(err.errorCode).toBe('ECOM_CHECKOUT_PENDING_SHIPPING_001');
      expect(prisma.orders.create).not.toHaveBeenCalled();
    });

    it('rechaza con ECOM_CHECKOUT_PENDING_SHIPPING_001 si viene shipping_rate_id', async () => {
      mockWhatsappCheckoutEnabled();

      const err = await service
        .checkout(baseDto({ shipping_rate_id: 5 }) as any)
        .then(
          () => null,
          (e) => e,
        );

      expect(err).toBeInstanceOf(VendixHttpException);
      expect(err.errorCode).toBe('ECOM_CHECKOUT_PENDING_SHIPPING_001');
      expect(prisma.orders.create).not.toHaveBeenCalled();
    });

    it('rechaza con ECOM_CHECKOUT_PENDING_SHIPPING_001 si la tienda no activó whatsapp_checkout', async () => {
      mockWhatsappCheckoutEnabled({ whatsapp_checkout: false });

      const err = await service.checkout(baseDto() as any).then(
        () => null,
        (e) => e,
      );

      expect(err).toBeInstanceOf(VendixHttpException);
      expect(err.errorCode).toBe('ECOM_CHECKOUT_PENDING_SHIPPING_001');
      expect(prisma.orders.create).not.toHaveBeenCalled();
    });

    it('rechaza con ECOM_CHECKOUT_PENDING_SHIPPING_001 si falta whatsapp_number', async () => {
      mockWhatsappCheckoutEnabled({ whatsapp_number: '' });

      const err = await service.checkout(baseDto() as any).then(
        () => null,
        (e) => e,
      );

      expect(err).toBeInstanceOf(VendixHttpException);
      expect(err.errorCode).toBe('ECOM_CHECKOUT_PENDING_SHIPPING_001');
      expect(prisma.orders.create).not.toHaveBeenCalled();
    });

    it('sin store_settings configurados (null), rechaza con ECOM_CHECKOUT_PENDING_SHIPPING_001', async () => {
      storePrisma.store_settings.findUnique.mockResolvedValue(null);

      const err = await service.checkout(baseDto() as any).then(
        () => null,
        (e) => e,
      );

      expect(err).toBeInstanceOf(VendixHttpException);
      expect(err.errorCode).toBe('ECOM_CHECKOUT_PENDING_SHIPPING_001');
      expect(prisma.orders.create).not.toHaveBeenCalled();
    });
  });

  /**
   * QUI-INC — el tipo fiscal se COPIA de la fila fuente; el punto de escritura
   * no lo fabrica.
   *
   * El defecto original vivía en el `map` que arma `item_taxes`:
   * `tax_type: (taxInfo.taxes[i] as any)?.tax_type ?? 'iva'`. Junto a un
   * `prisma.create` ese `??` no puede distinguir «categoría genuinamente sin
   * tipar» de «categoría INC cuyo tipo nadie propagó» — convierte la segunda
   * en la primera. Evidencia de producción: `order_item_taxes.id=130` (tienda
   * 105) persistió `tax_rate_id=68` / `tax_name='INC'` / `tax_rate=0.08` junto
   * a un `tax_type='iva'` inventado, y la factura electrónica declaró ante la
   * DIAN un «IVA del 8 %» que en Colombia no existe.
   */
  describe('QUI-INC — tax_type de la línea del checkout', () => {
    const INC_ROW = {
      tax_rate_id: 68,
      name: 'INC',
      rate: 0.08,
      tax_type: 'inc',
      is_inclusive: false,
      amount: 800,
      base: 10000,
    };

    it('una categoría INC persiste tax_type="inc" en order_item_taxes, no "iva"', async () => {
      taxesService.calculateProductTaxes.mockResolvedValue({
        total_rate: 0.08,
        total_tax_amount: 800,
        base: 10000,
        total: 10800,
        taxes: [INC_ROW],
      });
      mockOrderCreate(10800);

      await service.checkout({
        payment_method_id: 7,
        items: [{ product_id: PRODUCT_BASE.id, quantity: 1 }],
      } as any);

      const orderArgs = prisma.orders.create.mock.calls[0][0].data;
      const taxRow = orderArgs.order_items.create[0].order_item_taxes.create[0];
      // Los CUATRO campos fiscales salen de la MISMA fila de catálogo: si
      // `tax_rate_id=68` es INC, `tax_type` no puede decir otra cosa.
      expect(taxRow).toMatchObject({
        tax_rate_id: 68,
        tax_name: 'INC',
        tax_type: 'inc',
      });
      expect(taxRow.tax_type).not.toBe('iva');
    });

    it('una fila fuente SIN tipo no se convierte en IVA en el punto de escritura', async () => {
      // Sonda del punto de ESCRITURA, no un input soportado:
      // `TaxesService.calculateProductTaxes` siempre resuelve el tipo contra
      // `tax_categories` (`?? IVA`, el default canónico en la FILA FUENTE).
      // Forzar aquí un `tax_type: null` demuestra que el checkout ya no
      // rellena el hueco: antes del arreglo esta fila se persistía como
      // `'iva'` — la fabricación exacta que produjo el «IVA del 8 %».
      taxesService.calculateProductTaxes.mockResolvedValue({
        total_rate: 0.08,
        total_tax_amount: 800,
        base: 10000,
        total: 10800,
        taxes: [{ ...INC_ROW, tax_type: null }],
      });
      mockOrderCreate(10800);

      await service.checkout({
        payment_method_id: 7,
        items: [{ product_id: PRODUCT_BASE.id, quantity: 1 }],
      } as any);

      const orderArgs = prisma.orders.create.mock.calls[0][0].data;
      const taxRow = orderArgs.order_items.create[0].order_item_taxes.create[0];
      expect(taxRow.tax_type).not.toBe('iva');
      expect(taxRow.tax_type).toBeNull();
    });
  });

  describe('QUI-1363 — «Permitir sobreventa» en línea', () => {
    const run = {
      'checkout()': (quantity = 5) =>
        service.checkout({ payment_method_id: 7, items: [{ product_id: PRODUCT_BASE.id, quantity }] } as any),
      'whatsappCheckout()': (quantity = 5) =>
        service.whatsappCheckout({ items: [{ product_id: PRODUCT_BASE.id, quantity }] } as any),
    };
    let stock: any;
    let validator: any;

    function setup(allowOversell: boolean, over: object = {}, stockByLocation: Record<number, number> = {}) {
      const product = buildProduct({ track_inventory: true, ...over } as any);
      prisma.products.findUnique.mockResolvedValue(product);
      stock = (service as any).stockLevelManager;
      stock.releaseReservationsByReference = jest.fn().mockResolvedValue(undefined);
      validator = (service as any).stockValidatorService;
      validator.resolveInventoryPolicy.mockResolvedValue({ allowOversell });
      validator.resolveEffectiveTracking.mockReturnValue(true);
      validator.validateAvailability.mockResolvedValue({ isAvailable: false, available: 2 });
      // El repartidor real sobre existencias de prueba: la misma ruta de la caja.
      const allocator = new SellableStockAllocator({} as any);
      jest.spyOn(allocator, 'resolveOrderSaleLocationIds').mockResolvedValue(null);
      jest.spyOn(allocator, 'getSellableLevels').mockResolvedValue(
        Object.entries(stockByLocation).map(([id, quantity_available]) => ({ location_id: Number(id), quantity_available })),
      );
      (service as any).sellableStockAllocator = allocator;
      prisma.orders.updateMany = jest.fn().mockResolvedValue({ count: 1 });
      prisma.payments.updateMany = jest.fn().mockResolvedValue({ count: 1 });
      mockOrderCreate(10000);
    }
    /** [bodega, unidades, permite negativo] de cada reserva. */
    const reserved = () => stock.reserveStock.mock.calls.map((c: any[]) => [c[2], c[3], c[12]]);

    describe.each(Object.keys(run) as Array<keyof typeof run>)('%s', (name) => {
      it('activa sin existencias: crea la orden y reserva el total una sola vez, en negativo', async () => {
        setup(true);
        await run[name]();
        expect(prisma.orders.create).toHaveBeenCalledTimes(1);
        expect(reserved()).toEqual([[1, 5, true]]);
        expect(validator.validateAvailability).not.toHaveBeenCalled();
        expect(validator.resolveInventoryPolicy).toHaveBeenCalledTimes(1);
        expect(validator.resolveInventoryPolicy).toHaveBeenCalledWith(STORE_ID);
      });

      it('activa con existencias repartidas: usa lo que hay y el faltante cae en una bodega', async () => {
        setup(true, {}, { 3: 2, 4: 1 });
        await run[name]();
        expect(reserved()).toEqual([[3, 4, true], [4, 1, true]]);
      });

      it('activa con número de serie: rechaza antes de crear la orden y sin cantidades', async () => {
        setup(true, { requires_serial_numbers: true });
        const error: any = await run[name]().catch((e: unknown) => e);
        expect(error.errorCode).toBe(ErrorCodes.ECOM_PRODUCT_002.code);
        expect(error.message).toBe('Producto Base no está disponible en este momento.');
        expect(prisma.orders.create).not.toHaveBeenCalled();
      });

      it('activa con número de serie: perder la última unidad al reservar tampoco dice cuánto queda', async () => {
        setup(true, { requires_serial_numbers: true });
        validator.validateAvailability.mockResolvedValue({ isAvailable: true, available: 9 });
        stock.reserveStock.mockRejectedValueOnce(
          new VendixHttpException(ErrorCodes.INV_STOCK_001, 'dejaría el disponible en -1'),
        );
        const error: any = await run[name]().catch((e: unknown) => e);
        expect(error.message).toBe('Producto Base no está disponible en este momento.');
      });

      it('apagada: mismo rechazo de siempre, sin orden ni reserva', async () => {
        setup(false);
        await expect(run[name]()).rejects.toMatchObject({
          errorCode: ErrorCodes.ECOM_CART_003.code,
          message: 'Insufficient stock for Producto Base: requested 5, available 2',
        });
        expect(prisma.orders.create).not.toHaveBeenCalled();
        expect(stock.reserveStock).not.toHaveBeenCalled();
      });

      it('apagada con existencias: la reserva conserva sus argumentos', async () => {
        setup(false);
        validator.validateAvailability.mockResolvedValue({ isAvailable: true, available: 9 });
        await run[name]();
        expect(stock.reserveStock.mock.calls).toEqual([
          [PRODUCT_BASE.id, undefined, 1, 5, 'order', 1, undefined, false],
        ]);
      });
    });

    it('activa en organización con bodega central: reserva todo en la central', async () => {
      setup(true, {}, { 3: 2 });
      jest.spyOn(RequestContextService, 'getOrganizationId').mockReturnValue(6);
      const scope = (service as any).operatingScopeService;
      scope.getOperatingScope.mockResolvedValue('ORGANIZATION');
      scope.findCentralWarehouse.mockResolvedValue({ id: 77 });
      await run['checkout()']();
      expect(reserved()).toEqual([[77, 5, true]]);
    });
  });

  describe('QUI-999 — destino de la línea en el checkout', () => {
    const DISH_ID = 300;

    function setupStore(opts: {
      industries: string[];
      batch: boolean;
      recipes: number;
      stock: number;
      productType?: string;
    }) {
      const dish = buildProduct({
        id: DISH_ID,
        name: 'Plato',
        product_type: opts.productType ?? 'prepared',
        track_inventory: true,
      } as any);
      prisma.products.findUnique.mockImplementation(({ where }: any) =>
        Promise.resolve(where.id === DISH_ID ? dish : null),
      );
      prisma.products.findMany = jest.fn().mockResolvedValue([
        {
          id: DISH_ID,
          product_type: opts.productType ?? 'prepared',
          is_batch_produced: opts.batch,
          track_inventory: true,
          _count: { recipes: opts.recipes },
        },
      ]);
      prisma.stock_levels = {
        findMany: jest.fn().mockResolvedValue(
          opts.stock > 0
            ? [
                {
                  product_id: DISH_ID,
                  product_variant_id: null,
                  quantity_available: opts.stock,
                },
              ]
            : [],
        ),
      };
      prisma.stores.findUnique.mockResolvedValue({
        store_code: 'EC',
        industries: opts.industries,
      });
      prisma.stores.findFirst = jest
        .fn()
        .mockResolvedValue({ industries: opts.industries });
      storePrisma.recipes = {
        findMany: jest
          .fn()
          .mockResolvedValue(opts.recipes > 0 ? [{ product_id: DISH_ID }] : []),
      };
      const validator = (service as any).stockValidatorService;
      validator.resolveEffectiveTracking.mockReturnValue(true);
      mockOrderCreate(10000);
    }

    async function run() {
      await service.checkout({
        payment_method_id: 7,
        items: [{ product_id: DISH_ID, quantity: 1 }],
      } as any);
      return prisma.orders.create.mock.calls[0][0].data.order_items.create[0];
    }

    it('producible sin stock va a producción, sin validar ni reservar stock propio', async () => {
      setupStore({ industries: ['restaurant'], batch: true, recipes: 1, stock: 0 });
      const line = await run();
      expect(line).toMatchObject({
        fulfillment_destination: 'production',
        skip_kds: true,
      });
      expect(
        (service as any).stockValidatorService.validateAvailability,
      ).not.toHaveBeenCalled();
      expect((service as any).stockLevelManager.reserveStock).not.toHaveBeenCalled();
    });

    it('B3: a producible finished good (physical) with no stock goes to production, without reserving or INV_STOCK_001', async () => {
      setupStore({
        industries: ['restaurant'],
        batch: true,
        recipes: 1,
        stock: 0,
        productType: 'physical',
      });
      const line = await run();
      expect(line).toMatchObject({
        fulfillment_destination: 'production',
        skip_kds: true,
      });
      expect((service as any).stockLevelManager.reserveStock).not.toHaveBeenCalled();
    });

    it('B3 control: a retail (non restaurant) physical line with stock still reserves', async () => {
      setupStore({
        industries: [],
        batch: false,
        recipes: 0,
        stock: 5,
        productType: 'physical',
      });
      const line = await run();
      expect(line).not.toHaveProperty('fulfillment_destination');
      expect((service as any).stockLevelManager.reserveStock).toHaveBeenCalledTimes(1);
    });

    it('producible con stock sale del stock por defecto y reserva', async () => {
      setupStore({ industries: ['restaurant'], batch: true, recipes: 1, stock: 5 });
      const line = await run();
      expect(line).toMatchObject({
        fulfillment_destination: 'stock',
        skip_kds: true,
      });
      expect((service as any).stockLevelManager.reserveStock).toHaveBeenCalledTimes(1);
    });

    it('plato preparado no producible va a cocina y no reserva', async () => {
      setupStore({ industries: ['restaurant'], batch: false, recipes: 1, stock: 0 });
      const line = await run();
      expect(line).toMatchObject({
        fulfillment_destination: 'kds',
        skip_kds: false,
      });
      expect((service as any).stockLevelManager.reserveStock).not.toHaveBeenCalled();
    });

    it('tienda no restaurante no escribe destino (comportamiento previo)', async () => {
      setupStore({ industries: [], batch: true, recipes: 1, stock: 0 });
      const line = await run();
      expect(line).not.toHaveProperty('fulfillment_destination');
      expect(line).not.toHaveProperty('skip_kds');
    });
  });

  describe('QUI-432 — combo en la tienda en línea', () => {
    const COMBO_ID = 400;
    const VASO_ID = 401;
    const LICUADORA_ID = 402;

    function setupCombo(opts: { industries: string[]; vasoStock: number }) {
      const combo = buildProduct({
        id: COMBO_ID,
        name: 'Combo licuadora',
        product_type: 'physical',
        track_inventory: false,
        is_combo: true,
      } as any);
      prisma.products.findUnique.mockImplementation(({ where }: any) =>
        Promise.resolve(where.id === COMBO_ID ? combo : null),
      );
      const raw = {
        stores: {
          findFirst: jest.fn().mockResolvedValue({ industries: opts.industries }),
        },
        products: { findMany: jest.fn().mockResolvedValue([{ id: COMBO_ID }]) },
        recipes: {
          findMany: jest.fn(({ where }: any) =>
            Promise.resolve(
              where.product_id.in.includes(COMBO_ID)
                ? [
                    {
                      product_id: COMBO_ID,
                      yield_quantity: 1,
                      waste_percent: 0,
                      items: [
                        {
                          component_product_id: VASO_ID,
                          quantity: 2,
                          waste_percent: 0,
                          waste_mode: 'percent',
                          waste_absolute: 0,
                          component_product: {
                            id: VASO_ID, name: 'Vaso', track_inventory: true, is_batch_produced: false,
                          },
                        },
                        {
                          component_product_id: LICUADORA_ID,
                          quantity: 1,
                          waste_percent: 0,
                          waste_mode: 'percent',
                          waste_absolute: 0,
                          component_product: {
                            id: LICUADORA_ID, name: 'Licuadora', track_inventory: true, is_batch_produced: false,
                          },
                        },
                      ],
                    },
                  ]
                : [],
            ),
          ),
        },
      };
      prisma.withoutScope = jest.fn().mockReturnValue(raw);
      const validator = (service as any).stockValidatorService;
      validator.validateAvailability.mockImplementation(
        (productId: number, _v: unknown, qty: number) =>
          Promise.resolve(
            productId === VASO_ID
              ? { isAvailable: opts.vasoStock >= qty, available: opts.vasoStock }
              : { isAvailable: true, available: 100 },
          ),
      );
      mockOrderCreate(10000);
    }

    function checkoutCombo(quantity: number) {
      return service.checkout({
        payment_method_id: 7,
        items: [{ product_id: COMBO_ID, quantity }],
      } as any);
    }

    it('QUI-1363: con sobreventa el combo se vende y sus productos quedan en negativo', async () => {
      setupCombo({ industries: [], vasoStock: 0 });
      (service as any).stockValidatorService.resolveInventoryPolicy.mockResolvedValue({ allowOversell: true });
      await checkoutCombo(2);
      const reserve = (service as any).stockLevelManager.reserveStock;
      expect(reserve.mock.calls.map((c: any[]) => [c[0], c[3], c[12]])).toEqual([
        [VASO_ID, 4, true],
        [LICUADORA_ID, 2, true],
      ]);
    });

    it('reserva los productos incluidos (cantidad × combos), no el combo', async () => {
      setupCombo({ industries: [], vasoStock: 10 });
      await checkoutCombo(2);
      const reserve = (service as any).stockLevelManager.reserveStock;
      expect(reserve).toHaveBeenCalledTimes(2);
      expect(reserve).toHaveBeenCalledWith(
        VASO_ID, undefined, 1, 4, 'order', 1, undefined, false,
      );
      expect(reserve).toHaveBeenCalledWith(
        LICUADORA_ID, undefined, 1, 2, 'order', 1, undefined, false,
      );
      expect(reserve).not.toHaveBeenCalledWith(
        COMBO_ID, expect.anything(), expect.anything(), expect.anything(),
        expect.anything(), expect.anything(), expect.anything(), expect.anything(),
      );
    });

    it('rechaza el pago si falta un producto incluido, nombrándolo, sin crear la orden', async () => {
      setupCombo({ industries: [], vasoStock: 3 });
      await expect(checkoutCombo(2)).rejects.toMatchObject({
        errorCode: ErrorCodes.ECOM_CART_003.code,
      });
      await expect(checkoutCombo(2)).rejects.toThrow(/Vaso/);
      expect(prisma.orders.create).not.toHaveBeenCalled();
      expect((service as any).stockLevelManager.reserveStock).not.toHaveBeenCalled();
    });

    it('restaurante: el combo sigue como hoy (no reserva componentes)', async () => {
      setupCombo({ industries: ['restaurant'], vasoStock: 0 });
      await checkoutCombo(1);
      expect((service as any).stockLevelManager.reserveStock).not.toHaveBeenCalled();
    });
  });

  describe('QUI-1373: la tarifa debe seguir cubriendo la dirección al confirmar', () => {
    const rate = (over: Record<string, unknown> = {}) => ({
      id: 31,
      is_active: true,
      base_cost: 15000,
      shipping_method_id: 4,
      shipping_zone_id: 2,
      shipping_method: { id: 4, type: 'delivery' },
      shipping_zone: { id: 2, store_id: STORE_ID, is_active: true },
      ...over,
    });
    const MEDELLIN = {
      address_line1: 'Calle 1', city: 'Medellín', state_province: 'Antioquia', country_code: 'CO',
    };
    let findZones: jest.Mock;

    beforeEach(() => {
      // Cotizador real sobre las zonas de la tienda: la regla es la misma.
      findZones = jest.fn().mockResolvedValue([
        { id: 2, countries: ['CO'], regions: [], cities: ['Cali'], zip_codes: [] },
        { id: 3, countries: ['CO'], regions: [], cities: ['Medellín'], zip_codes: [] },
      ]);
      (service as any).shippingCalculator = new ShippingCalculatorService(
        { shipping_zones: { findMany: findZones } } as any,
        {} as any,
        {} as any,
      );
      jest.spyOn(RequestContextService, 'getUserId').mockReturnValue(undefined);
      mockOrderCreate(25000);
    });

    const web = (address: object = MEDELLIN, extra: object = {}) =>
      service.checkout({
        payment_method_id: 7,
        items: [{ product_id: PRODUCT_BASE.id, quantity: 1 }],
        guest_customer: { first_name: 'Invitado', phone: '3001234567' },
        shipping_rate_id: 31,
        shipping_address: address,
        ...extra,
      } as any);
    const whatsapp = (address: object = MEDELLIN, extra: object = {}) =>
      service.whatsappCheckout({
        items: [{ product_id: PRODUCT_BASE.id, quantity: 1 }],
        guest_customer: { first_name: 'Invitado', phone: '3001234567' },
        shipping_rate_id: 31,
        shipping_address: address,
        ...extra,
      } as any);

    it.each([['web', web], ['WhatsApp', whatsapp]])(
      '%s: tarifa movida a Cali → no se cobra a un cliente de Medellín',
      async (_name, buy) => {
        storePrisma.shipping_rates.findFirst.mockResolvedValue(rate());
        await expect(buy()).rejects.toMatchObject({
          errorCode: ErrorCodes.ECOM_CHECKOUT_003.code,
        });
        expect(prisma.orders.create).not.toHaveBeenCalled();
      },
    );

    it.each([['web', web], ['WhatsApp', whatsapp]])(
      '%s: la zona que sí cubre confirma como siempre',
      async (_name, buy) => {
        storePrisma.shipping_rates.findFirst.mockResolvedValue(
          rate({ shipping_zone_id: 3, shipping_zone: { id: 3, store_id: STORE_ID, is_active: true } }),
        );
        await buy();
        expect(prisma.orders.create.mock.calls[0][0].data.shipping_cost).toBe(15000);
      },
    );

    it('zona apagada → se rechaza', async () => {
      storePrisma.shipping_rates.findFirst.mockResolvedValue(
        rate({ shipping_zone: { id: 2, store_id: STORE_ID, is_active: false } }),
      );
      await expect(web()).rejects.toMatchObject({
        errorCode: ErrorCodes.ECOM_CHECKOUT_003.code,
      });
    });

    it('retiro en tienda no exige cobertura', async () => {
      storePrisma.shipping_rates.findFirst.mockResolvedValue(
        rate({ shipping_method: { id: 4, type: 'pickup' } }),
      );
      await web();
      expect(findZones).not.toHaveBeenCalled();
      expect(prisma.orders.create).toHaveBeenCalled();
    });

    describe('compra mínima y máxima (la compra del ejemplo es de $10.000)', () => {
      const priced = (over: Record<string, unknown>) =>
        storePrisma.shipping_rates.findFirst.mockResolvedValue(
          rate({
            type: 'price_based',
            shipping_zone_id: 3,
            shipping_zone: { id: 3, store_id: STORE_ID, is_active: true },
            ...over,
          }),
        );
      const buyers = [['web', web], ['WhatsApp', whatsapp]] as const;
      const outside = [
        ['por debajo del mínimo', { min_val: 50000, max_val: null }],
        ['por encima del máximo', { min_val: null, max_val: 5000 }],
        ['gratis desde un monto mayor', { type: 'free', min_val: 50000 }],
      ] as const;

      for (const [channel, buy] of buyers) {
        it.each(outside)(`${channel}: %s → pide volver a cotizar`, async (_name, over) => {
          priced(over);
          await expect(buy()).rejects.toMatchObject({
            errorCode: ErrorCodes.ECOM_CHECKOUT_003.code,
          });
          expect(prisma.orders.create).not.toHaveBeenCalled();
        });

        it.each([
          ['justo en el mínimo y el máximo', { min_val: 10000, max_val: 10000 }],
          ['máximo 0 = sin tope', { min_val: 0, max_val: 0 }],
          ['centavos de redondeo', { min_val: 10000.5, max_val: null }],
          ['tarifa fija con un rango viejo', { type: 'flat', min_val: 50000 }],
        ])(`${channel}: %s → confirma`, async (_name, over) => {
          priced(over);
          await buy();
          expect(prisma.orders.create.mock.calls[0][0].data.shipping_cost).toBe(15000);
        });
      }

      it('retiro en tienda no mira el rango', async () => {
        priced({ min_val: 50000, shipping_method: { id: 4, type: 'pickup' } });
        await web();
        expect(prisma.orders.create).toHaveBeenCalled();
      });
    });

    /**
     * QUI-1373 — Como comprador en línea, si la tienda sube el envío mientras
     * pago, quiero ver el valor nuevo antes de comprometerme con el pedido.
     */
    describe('la tienda cambia solo el costo de la tarifa mientras el comprador paga', () => {
      const covering = (over: Record<string, unknown> = {}) =>
        storePrisma.shipping_rates.findFirst.mockResolvedValue(
          rate({
            shipping_zone_id: 3,
            shipping_zone: { id: 3, store_id: STORE_ID, is_active: true },
            ...over,
          }),
        );

      for (const [channel, buy] of [['web', web], ['WhatsApp', whatsapp]] as const) {
        it.each([
          ['subió de $5.000 a $15.000', {}, 5000, 15000],
          ['bajó de $20.000 a $15.000', {}, 20000, 15000],
          ['dejó de ser gratis', { free_shipping_threshold: 50000 }, 0, 15000],
          ['ahora es gratis', { free_shipping_threshold: 10000 }, 15000, 0],
        ])(`${channel}: %s → no crea el pedido y devuelve el envío vigente`, async (_name, over, seen, now) => {
          covering(over);
          const error = await buy(MEDELLIN, { quoted_shipping_cost: seen }).catch((e) => e);
          expect(error.errorCode).toBe(ErrorCodes.ECOM_CHECKOUT_003.code);
          expect(error.getResponse().details).toEqual({
            shipping_rate_id: 31,
            shipping_cost: now,
            products_gross: 10000,
          });
          expect(prisma.orders.create).not.toHaveBeenCalled();
        });

        it.each([
          ['el mismo envío que vio', { quoted_shipping_cost: 15000 }],
          ['un centavo de redondeo', { quoted_shipping_cost: 15000.01 }],
          ['cliente anterior, sin el dato', {}],
        ])(`${channel}: %s → cobra el valor del servidor`, async (_name, extra) => {
          covering();
          await buy(MEDELLIN, extra);
          expect(prisma.orders.create.mock.calls[0][0].data.shipping_cost).toBe(15000);
        });
      }

      it('con reservas también avisa, sin el valor de los productos (el cotizador no conoce ese precio)', async () => {
        covering();
        jest.spyOn(service as any, 'getCheckoutSettings').mockResolvedValue({ allow_guest_booking: true });
        const error = await web(MEDELLIN, {
          quoted_shipping_cost: 5000,
          bookings: [{ product_id: PRODUCT_BASE.id, date: '2027-01-10', start_time: '10:00', end_time: '11:00' }],
        }).catch((e) => e);
        expect(error.getResponse().details).toEqual({ shipping_rate_id: 31, shipping_cost: 15000 });
        expect(prisma.orders.create).not.toHaveBeenCalled();
      });
    });

    it('dirección vieja con el ID de la ciudad: no se rechaza por no poder comparar', async () => {
      storePrisma.shipping_rates.findFirst.mockResolvedValue(rate());
      await web({ ...MEDELLIN, city: '694', state_province: '19' });
      expect(prisma.orders.create).toHaveBeenCalled();
    });
  });

  /**
   * Impuesto opcional por tarifa de envío: el checkout (núcleo unificado y el
   * endpoint WhatsApp antiguo) congela la copia de la tarifa en la orden sin
   * mover `grand_total`, y la compuerta F4 cuenta el IVA del envío.
   */
  describe('impuesto del envío — copia congelada en la orden', () => {
    const RATE = {
      id: 31,
      is_active: true,
      base_cost: 15000,
      shipping_method_id: 4,
      shipping_method: { id: 4, type: 'delivery' },
      shipping_zone: { id: 2, store_id: STORE_ID },
    };
    const INC_SNAPSHOT = {
      shipping_tax_rate_id: 77,
      shipping_tax_name: 'INC 8%',
      shipping_tax_type: 'inc',
      shipping_tax_rate: 0.08,
      shipping_tax_amount: 1111.11,
    };
    const address = {
      address_line1: 'Calle 1', city: 'Bogotá', country_code: 'CO',
    };
    let snapshotForRate: jest.Mock;

    beforeEach(() => {
      storePrisma.shipping_rates.findFirst.mockResolvedValue(RATE);
      snapshotForRate = jest.fn().mockResolvedValue({ ...INC_SNAPSHOT });
      (service as any).shippingTaxService = { snapshotForRate };
      jest.spyOn(RequestContextService, 'getUserId').mockReturnValue(undefined);
    });

    it('checkout: copia la tarifa y grand_total = subtotal + envío (impuesto incluido)', async () => {
      mockOrderCreate(25000);
      await service.checkout({
        payment_method_id: 7,
        items: [{ product_id: PRODUCT_BASE.id, quantity: 1 }],
        guest_customer: { first_name: 'Invitado', phone: '3001234567' },
        shipping_rate_id: 31,
        shipping_address: address,
      } as any);

      expect(snapshotForRate).toHaveBeenCalledWith(null, 31, 15000, { store_id: STORE_ID });
      const data = prisma.orders.create.mock.calls[0][0].data;
      expect(data).toMatchObject({
        ...INC_SNAPSHOT,
        shipping_rate_id: 31,
        shipping_cost: 15000,
        tax_amount: 0,
        grand_total: 25000,
      });
    });

    it('checkout: IVA en el envío pasa por la compuerta F4 (no responsable ⇒ 412)', async () => {
      snapshotForRate.mockResolvedValue({
        ...INC_SNAPSHOT,
        shipping_tax_type: 'iva',
        shipping_tax_rate: 0.19,
        shipping_tax_amount: 2394.96,
      });
      settingsService.getFiscalData = jest.fn().mockResolvedValue({
        tax_responsibilities: ['R-99-PN'],
        tax_regime: 'no_responsable_iva',
      });
      mockOrderCreate(25000);
      const guard = jest.spyOn(service as any, 'assertCheckoutVatAllowed');

      await service
        .checkout({
          payment_method_id: 7,
          items: [{ product_id: PRODUCT_BASE.id, quantity: 1 }],
          guest_customer: { first_name: 'Invitado', phone: '3001234567' },
          shipping_rate_id: 31,
          shipping_address: address,
        } as any)
        .catch(() => undefined);

      const lines = guard.mock.calls[0][0] as any[];
      expect(lines[lines.length - 1]).toEqual({
        item_taxes: [{ tax_type: 'iva', amount: 2394.96 }],
      });
    });

    it('checkout sin tarifa (solo método): copia vacía', async () => {
      storePrisma.shipping_methods.findFirst.mockResolvedValue({ id: 4, type: 'pickup' });
      mockOrderCreate(10000);
      await service.checkout({
        payment_method_id: 7,
        items: [{ product_id: PRODUCT_BASE.id, quantity: 1 }],
        guest_customer: { first_name: 'Invitado', phone: '3001234567' },
        shipping_method_id: 4,
      } as any);

      expect(snapshotForRate).not.toHaveBeenCalled();
      const data = prisma.orders.create.mock.calls[0][0].data;
      expect(data.shipping_tax_amount).toBe(0);
      expect(data.shipping_tax_rate_id).toBeNull();
    });

    it('whatsappCheckout (endpoint antiguo): copia la tarifa y no mueve el total', async () => {
      mockOrderCreate(25000);
      await service.whatsappCheckout({
        items: [{ product_id: PRODUCT_BASE.id, quantity: 1 }],
        guest_customer: { first_name: 'Invitado', phone: '3001234567' },
        shipping_rate_id: 31,
      } as any);

      expect(snapshotForRate).toHaveBeenCalledWith(null, 31, 15000, { store_id: STORE_ID });
      const data = prisma.orders.create.mock.calls[0][0].data;
      expect(data).toMatchObject({
        ...INC_SNAPSHOT,
        shipping_rate_id: 31,
        shipping_cost: 15000,
        grand_total: 25000,
      });
    });
  });

  describe('PR #2011 M1 — pedido directo por WhatsApp usa la dirección elegida', () => {
    const RATE = {
      id: 31,
      is_active: true,
      base_cost: 15000,
      shipping_method_id: 4,
      shipping_method: { id: 4, type: 'delivery' },
      shipping_zone: { id: 2, store_id: STORE_ID },
    };
    const PRIMARY = {
      id: 7, address_line1: 'Calle Principal 1', address_line2: null,
      city: 'Bogotá', state_province: 'Cundinamarca', country_code: 'CO',
      postal_code: null, phone_number: '3000000001', latitude: 4.6, longitude: -74.08,
    };
    const CHOSEN = {
      id: 8, address_line1: 'Carrera Elegida 99', address_line2: 'Apto 2',
      city: 'Chía', state_province: 'Cundinamarca', country_code: 'CO',
      postal_code: null, phone_number: '3000000002', latitude: 4.86, longitude: -74.05,
    };
    let shippingCost: jest.SpyInstance;

    beforeEach(() => {
      jest.spyOn(RequestContextService, 'getUserId').mockReturnValue(USER_ID);
      storePrisma.shipping_rates.findFirst.mockResolvedValue(RATE);
      shippingCost = jest
        .spyOn(service as any, 'resolveConfirmShippingCost')
        .mockResolvedValue(15000);
      prisma.addresses.findFirst.mockImplementation(({ where }: any) =>
        Promise.resolve(
          where.id === CHOSEN.id ? CHOSEN : where.is_primary ? PRIMARY : null,
        ),
      );
      mockOrderCreate(25000);
    });

    it('con sesión y una guardada NO principal: la orden y el envío usan esa', async () => {
      await service.whatsappCheckout({
        items: [{ product_id: PRODUCT_BASE.id, quantity: 1 }],
        shipping_rate_id: 31,
        shipping_address_id: CHOSEN.id,
      } as any);

      const data = prisma.orders.create.mock.calls[0][0].data;
      expect(data.shipping_address_id).toBe(CHOSEN.id);
      expect(data.shipping_address_snapshot).toMatchObject({
        address_line1: 'Carrera Elegida 99',
        latitude: 4.86,
        longitude: -74.05,
      });
      expect(shippingCost.mock.calls[0][1]).toMatchObject({ latitude: 4.86, longitude: -74.05 });
      expect(prisma.addresses.findFirst).not.toHaveBeenCalledWith(
        expect.objectContaining({ where: expect.objectContaining({ is_primary: true }) }),
      );
    });

    it('con sesión y una dirección nueva en línea: no la pisa la principal', async () => {
      const inline = {
        address_line1: 'Nueva 5', city: 'Cajicá', country_code: 'CO',
        latitude: 4.91, longitude: -74.02,
      };
      await service.whatsappCheckout({
        items: [{ product_id: PRODUCT_BASE.id, quantity: 1 }],
        shipping_rate_id: 31,
        shipping_address: inline,
      } as any);

      const data = prisma.orders.create.mock.calls[0][0].data;
      expect(data.shipping_address_id).toBeNull();
      expect(data.shipping_address_snapshot).toMatchObject(inline);
      expect(shippingCost.mock.calls[0][1]).toMatchObject({ latitude: 4.91 });
      expect(prisma.addresses.findFirst).not.toHaveBeenCalled();
    });

    it('con sesión y sin dirección: cae a la principal (como antes)', async () => {
      await service.whatsappCheckout({
        items: [{ product_id: PRODUCT_BASE.id, quantity: 1 }],
        shipping_rate_id: 31,
      } as any);

      expect(prisma.orders.create.mock.calls[0][0].data.shipping_address_id).toBe(PRIMARY.id);
    });

    it('r8 n3: para saber si es retiro, la tarifa se busca solo en la tienda en curso', async () => {
      await service.whatsappCheckout({
        items: [{ product_id: PRODUCT_BASE.id, quantity: 1 }],
        shipping_rate_id: 31,
      } as any);

      expect(storePrisma.shipping_rates.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 31, is_active: true, shipping_zone: { store_id: STORE_ID } },
        }),
      );
    });

    it('r4 n3: con sesión, retiro en tienda sin dirección → no pega la principal', async () => {
      storePrisma.shipping_methods.findFirst.mockResolvedValue({
        id: 9, type: 'pickup', store_id: STORE_ID, is_active: true,
      });
      await service.whatsappCheckout({
        items: [{ product_id: PRODUCT_BASE.id, quantity: 1 }],
        shipping_method_id: 9,
      } as any);

      const data = prisma.orders.create.mock.calls[0][0].data;
      expect(data.shipping_address_id).toBeNull();
      expect(data.shipping_address_snapshot ?? null).toBeNull();
      expect(prisma.addresses.findFirst).not.toHaveBeenCalled();
    });

    it('r5 n1: la dirección elegida por id se busca solo entre las de ENVÍO', async () => {
      await service.whatsappCheckout({
        items: [{ product_id: PRODUCT_BASE.id, quantity: 1 }],
        shipping_rate_id: 31,
        shipping_address_id: CHOSEN.id,
      } as any);

      expect(prisma.addresses.findFirst).toHaveBeenCalledWith({
        where: { id: CHOSEN.id, type: 'shipping' },
      });
    });

    it('r5 n1: una dirección de facturación elegida por id → error, sin crear la orden', async () => {
      prisma.addresses.findFirst.mockImplementation(({ where }: any) =>
        Promise.resolve(where.id === 50 && where.type !== 'shipping' ? { ...CHOSEN, id: 50 } : null),
      );
      await expect(
        service.whatsappCheckout({
          items: [{ product_id: PRODUCT_BASE.id, quantity: 1 }],
          shipping_address_id: 50,
        } as any),
      ).rejects.toBeDefined();
      expect(prisma.orders.create).not.toHaveBeenCalled();
    });

    it('dirección guardada ajena o inexistente → error, sin crear la orden', async () => {
      await expect(
        service.whatsappCheckout({
          items: [{ product_id: PRODUCT_BASE.id, quantity: 1 }],
          shipping_address_id: 999,
        } as any),
      ).rejects.toBeDefined();
      expect(prisma.orders.create).not.toHaveBeenCalled();
    });

    it('invitado con shipping_address_id → error', async () => {
      jest.spyOn(RequestContextService, 'getUserId').mockReturnValue(undefined);
      await expect(
        service.whatsappCheckout({
          items: [{ product_id: PRODUCT_BASE.id, quantity: 1 }],
          guest_customer: { first_name: 'Ana', phone: '3001234567' },
          shipping_address_id: CHOSEN.id,
        } as any),
      ).rejects.toBeDefined();
      expect(prisma.orders.create).not.toHaveBeenCalled();
    });
  });

  describe('paso 14 — productores unificados con la cotización', () => {
    const IVA_SNAPSHOT = {
      shipping_tax_rate_id: 5,
      shipping_tax_name: 'IVA 19%',
      shipping_tax_type: 'iva',
      shipping_tax_rate: 0.19,
      shipping_tax_amount: 1900,
    };
    const EMPTY_SNAPSHOT = {
      shipping_tax_rate_id: null,
      shipping_tax_name: null,
      shipping_tax_type: null,
      shipping_tax_rate: null,
      shipping_tax_amount: 0,
    };
    const address = {
      address_line1: 'Calle 1', city: 'Bogotá', country_code: 'CO',
    };
    const rate = (over: Record<string, unknown> = {}) => ({
      id: 32,
      is_active: true,
      type: 'flat',
      base_cost: 10000,
      shipping_method_id: 4,
      shipping_method: { id: 4, type: 'delivery' },
      shipping_zone: { id: 2, store_id: STORE_ID },
      ...over,
    });
    let snapshotForRate: jest.Mock;
    let chargeForRate: jest.Mock;

    beforeEach(() => {
      snapshotForRate = jest.fn().mockResolvedValue({ ...IVA_SNAPSHOT });
      // Sin impuesto por defecto: el precio es el bruto (igual que el
      // cotizador cuando la tarifa no tiene categoría gravada).
      chargeForRate = jest.fn().mockImplementation(
        async (_client: unknown, _rate_id: number, price: unknown) => ({
          applies: false,
          gross: Number(price),
          base: Number(price),
          tax: 0,
          reason: 'no_category',
        }),
      );
      (service as any).shippingTaxService = { snapshotForRate, chargeForRate };
      jest.spyOn(RequestContextService, 'getUserId').mockReturnValue(undefined);
    });

    it('checkout agregado 10.000 IVA 19%: cobra 11.900 y guarda modo false', async () => {
      storePrisma.shipping_rates.findFirst.mockResolvedValue(rate());
      chargeForRate.mockResolvedValue({
        applies: true, gross: 11900, base: 10000, tax: 1900, reason: 'exclusive',
      });
      mockOrderCreate(21900);
      await service.checkout({
        payment_method_id: 7,
        items: [{ product_id: PRODUCT_BASE.id, quantity: 1 }],
        guest_customer: { first_name: 'Invitado', phone: '3001234567' },
        shipping_rate_id: 32,
        shipping_address: address,
      } as any);

      // Cotizar ⇒ confirmar: el cálculo único recibe el precio de tarifa y
      // la copia se deriva sobre el bruto cobrado.
      expect(chargeForRate).toHaveBeenCalledWith(null, 32, 10000, { store_id: STORE_ID });
      expect(snapshotForRate).toHaveBeenCalledWith(null, 32, 11900, { store_id: STORE_ID });
      const data = prisma.orders.create.mock.calls[0][0].data;
      expect(data).toMatchObject({
        ...IVA_SNAPSHOT,
        shipping_rate_id: 32,
        shipping_cost: 11900,
        shipping_tax_is_inclusive: false,
        // 10000 + 0 − 0 + 11900
        grand_total: 21900,
      });
    });

    it('checkout weight_based cobra lo cotizado (base + per_unit × peso)', async () => {
      storePrisma.shipping_rates.findFirst.mockResolvedValue(
        rate({ id: 33, type: 'weight_based', base_cost: 5000, per_unit_cost: 1000 }),
      );
      snapshotForRate.mockResolvedValue({ ...EMPTY_SNAPSHOT });
      prisma.products.findUnique.mockResolvedValue(buildProduct({ weight: 2 }));
      mockOrderCreate(17000);
      await service.checkout({
        payment_method_id: 7,
        items: [{ product_id: PRODUCT_BASE.id, quantity: 1 }],
        guest_customer: { first_name: 'Invitado', phone: '3001234567' },
        shipping_rate_id: 33,
        shipping_address: address,
      } as any);

      // 5000 + 1000 × 2 kg, igual que /shipping/calculate.
      expect(chargeForRate).toHaveBeenCalledWith(null, 33, 7000, { store_id: STORE_ID });
      const data = prisma.orders.create.mock.calls[0][0].data;
      expect(data).toMatchObject({
        shipping_rate_id: 33,
        shipping_cost: 7000,
        shipping_tax_amount: 0,
        shipping_tax_is_inclusive: null,
        grand_total: 17000,
      });
    });

    it('checkout con umbral de envío gratis alcanzado ⇒ 0 sin impuesto', async () => {
      storePrisma.shipping_rates.findFirst.mockResolvedValue(
        rate({ id: 34, base_cost: 15000, free_shipping_threshold: 20000 }),
      );
      snapshotForRate.mockResolvedValue({ ...EMPTY_SNAPSHOT });
      mockOrderCreate(30000);
      await service.checkout({
        payment_method_id: 7,
        // Bruto de productos 30000 ≥ umbral 20000.
        items: [{ product_id: PRODUCT_BASE.id, quantity: 3 }],
        guest_customer: { first_name: 'Invitado', phone: '3001234567' },
        shipping_rate_id: 34,
        shipping_address: address,
      } as any);

      expect(chargeForRate).not.toHaveBeenCalled();
      const data = prisma.orders.create.mock.calls[0][0].data;
      expect(data).toMatchObject({
        shipping_rate_id: 34,
        shipping_cost: 0,
        shipping_tax_amount: 0,
        shipping_tax_is_inclusive: null,
        grand_total: 30000,
      });
    });

    it('checkout tarifa free ⇒ 0 sin impuesto aunque base_cost traiga valor', async () => {
      storePrisma.shipping_rates.findFirst.mockResolvedValue(
        rate({ id: 35, type: 'free', base_cost: 5000 }),
      );
      snapshotForRate.mockResolvedValue({ ...EMPTY_SNAPSHOT });
      mockOrderCreate(10000);
      await service.checkout({
        payment_method_id: 7,
        items: [{ product_id: PRODUCT_BASE.id, quantity: 1 }],
        guest_customer: { first_name: 'Invitado', phone: '3001234567' },
        shipping_rate_id: 35,
        shipping_address: address,
      } as any);

      expect(chargeForRate).not.toHaveBeenCalled();
      const data = prisma.orders.create.mock.calls[0][0].data;
      expect(data).toMatchObject({
        shipping_rate_id: 35,
        shipping_cost: 0,
        shipping_tax_amount: 0,
        shipping_tax_is_inclusive: null,
        grand_total: 10000,
      });
    });

    it('whatsappCheckout agregado cobra el bruto y guarda modo false', async () => {
      storePrisma.shipping_rates.findFirst.mockResolvedValue(rate());
      chargeForRate.mockResolvedValue({
        applies: true, gross: 11900, base: 10000, tax: 1900, reason: 'exclusive',
      });
      mockOrderCreate(21900);
      await service.whatsappCheckout({
        items: [{ product_id: PRODUCT_BASE.id, quantity: 1 }],
        guest_customer: { first_name: 'Invitado', phone: '3001234567' },
        shipping_rate_id: 32,
      } as any);

      expect(chargeForRate).toHaveBeenCalledWith(null, 32, 10000, { store_id: STORE_ID });
      expect(snapshotForRate).toHaveBeenCalledWith(null, 32, 11900, { store_id: STORE_ID });
      const data = prisma.orders.create.mock.calls[0][0].data;
      expect(data).toMatchObject({
        ...IVA_SNAPSHOT,
        shipping_rate_id: 32,
        shipping_cost: 11900,
        shipping_tax_is_inclusive: false,
        grand_total: 21900,
      });
    });
  });

  /**
   * Guest solo-nombre: sin email/teléfono `resolveGuestCustomerForCheckout`
   * devuelve null y la orden se persiste con `customer_id = null` +
   * `customer_alias = trim(nombre)` (máx. 100 chars). Con cliente resuelto
   * (email) o autenticado el alias queda en null (XOR).
   */
  describe('guest solo-nombre — customer_alias', () => {
    beforeEach(() => {
      jest.spyOn(RequestContextService, 'getUserId').mockReturnValue(undefined);
    });

    it('checkout: nombre + apellido van al alias y customer_id queda null', async () => {
      mockOrderCreate(10000);
      const result: any = await service.checkout({
        payment_method_id: 7,
        items: [{ product_id: PRODUCT_BASE.id, quantity: 1 }],
        guest_customer: { first_name: 'Juan', last_name: 'Pérez', phone: '3001234567' },
      } as any);

      const data = prisma.orders.create.mock.calls[0][0].data;
      expect(data.customer_id).toBeNull();
      expect(data.customer_alias).toBe('Juan Pérez');
      expect(result.customer_id).toBeNull();
      expect(result.customer_alias).toBe('Juan Pérez');
    });

    it('checkout: solo first_name con espacios se recorta', async () => {
      mockOrderCreate(10000);
      const result: any = await service.checkout({
        payment_method_id: 7,
        items: [{ product_id: PRODUCT_BASE.id, quantity: 1 }],
        guest_customer: { first_name: '  Invitado  ', phone: '3001234567' },
      } as any);

      const data = prisma.orders.create.mock.calls[0][0].data;
      expect(data.customer_id).toBeNull();
      expect(data.customer_alias).toBe('Invitado');
      expect(result.customer_alias).toBe('Invitado');
    });

    it('checkout: el alias se trunca a 100 caracteres', async () => {
      mockOrderCreate(10000);
      const long = 'a'.repeat(150);
      const result: any = await service.checkout({
        payment_method_id: 7,
        items: [{ product_id: PRODUCT_BASE.id, quantity: 1 }],
        guest_customer: { first_name: long, phone: '3001234567' },
      } as any);

      const data = prisma.orders.create.mock.calls[0][0].data;
      expect(data.customer_alias).toBe('a'.repeat(100));
      expect(result.customer_alias).toHaveLength(100);
    });

    it('checkout: con email resuelto se mantiene customer_id y alias null', async () => {
      (service as any).customersService.resolveGuestCustomerForCheckout
        .mockResolvedValue({ customer_id: 77, was_created: true, was_updated: false });
      mockOrderCreate(10000);
      const result: any = await service.checkout({
        payment_method_id: 7,
        items: [{ product_id: PRODUCT_BASE.id, quantity: 1 }],
        guest_customer: { first_name: 'Juan', email: 'juan@example.com', phone: '3001234567' },
      } as any);

      const data = prisma.orders.create.mock.calls[0][0].data;
      expect(data.customer_id).toBe(77);
      expect(data.customer_alias).toBeNull();
      expect(result.customer_id).toBe(77);
      expect(result.customer_alias).toBeNull();
    });

    it('checkout sin reservas: el invitado se sigue resolviendo con su teléfono (como siempre)', async () => {
      const resolve = (service as any).customersService.resolveGuestCustomerForCheckout;
      resolve.mockResolvedValue({ customer_id: 77, was_created: false, was_updated: false });
      mockOrderCreate(10000);
      await service.checkout({
        payment_method_id: 7,
        items: [{ product_id: PRODUCT_BASE.id, quantity: 1 }],
        guest_customer: { first_name: 'Juan', email: 'juan@example.com', phone: '3001234567' },
      } as any);
      expect(resolve).toHaveBeenCalledWith(
        1,
        expect.objectContaining({ email: 'juan@example.com', phone: '3001234567' }),
        undefined,
      );
    });

    it('checkout con sesión: la orden no lleva contacto de invitado', async () => {
      jest.spyOn(RequestContextService, 'getUserId').mockReturnValue(5);
      mockOrderCreate(10000);
      await service.checkout({
        payment_method_id: 7,
        items: [{ product_id: PRODUCT_BASE.id, quantity: 1 }],
        guest_customer: { first_name: 'Juan', email: 'juan@example.com' },
      } as any);
      expect(prisma.orders.create.mock.calls[0][0].data).not.toHaveProperty('contact_name');
    });

    it('checkout con sesión: la orden no guarda el documento escrito', async () => {
      jest.spyOn(RequestContextService, 'getUserId').mockReturnValue(5);
      mockOrderCreate(10000);
      await service.checkout({
        payment_method_id: 7,
        items: [{ product_id: PRODUCT_BASE.id, quantity: 1 }],
        guest_customer: { first_name: 'Juan', document_type: 'CC', document_number: '1098765432' },
      } as any);
      const data = prisma.orders.create.mock.calls[0][0].data;
      expect(data).not.toHaveProperty('contact_document_type');
      expect(data).not.toHaveProperty('contact_document_number');
      // Con sesión no es orden de invitado: factura con la ficha como hoy.
      expect(data).not.toHaveProperty('is_guest_checkout');
    });

    it('whatsappCheckout: el invitado deja su contacto en la orden', async () => {
      (service as any).customersService.resolveGuestCustomerForCheckout
        .mockResolvedValue({ customer_id: 77, was_created: false, was_updated: false });
      mockOrderCreate(10000);
      await service.whatsappCheckout({
        items: [{ product_id: PRODUCT_BASE.id, quantity: 1 }],
        guest_customer: {
          first_name: 'María',
          email: 'maria@example.com',
          phone: '3001234567',
          document_type: 'NIT',
          document_number: '900123456-8',
          legal_name: 'María Distribuciones SAS',
        },
      } as any);

      expect(prisma.orders.create.mock.calls[0][0].data).toMatchObject({
        customer_id: 77,
        contact_name: 'María',
        contact_phone: '3001234567',
        contact_email: 'maria@example.com',
        contact_document_type: 'NIT',
        contact_document_number: '900123456',
        is_guest_checkout: true,
      });
    });

    it('whatsappCheckout: guest solo-nombre también persiste el alias', async () => {
      mockOrderCreate(10000);
      const result: any = await service.whatsappCheckout({
        items: [{ product_id: PRODUCT_BASE.id, quantity: 1 }],
        guest_customer: { first_name: 'María', last_name: 'Gómez', phone: '3001234567' },
      } as any);

      const data = prisma.orders.create.mock.calls[0][0].data;
      expect(data.customer_id).toBeNull();
      expect(data.customer_alias).toBe('María Gómez');
      expect(result.customer_id).toBeNull();
      expect(result.customer_alias).toBe('María Gómez');
    });

    it('checkout autenticado: alias null aunque no haya guest_customer', async () => {
      jest.spyOn(RequestContextService, 'getUserId').mockReturnValue(USER_ID);
      mockOrderCreate(10000);
      const result: any = await service.checkout({
        payment_method_id: 7,
        items: [{ product_id: PRODUCT_BASE.id, quantity: 1 }],
      } as any);

      const data = prisma.orders.create.mock.calls[0][0].data;
      expect(data.customer_id).toBe(USER_ID);
      expect(data.customer_alias).toBeNull();
      expect(result.customer_id).toBe(USER_ID);
      expect(result.customer_alias).toBeNull();
    });
  });

  describe('QUI-1405 — reintentar un pago después de que la tienda cambió de cuenta de Wompi', () => {
    const REFERENCE = 'vendix_3_50_1';
    const arrange = (startedAt: string) => {
      const wompi = { type: 'wompi', provider: 'wompi' };
      storePrisma.orders.findFirst.mockResolvedValue({ id: 50, customer_id: null, grand_total: 50000, currency: 'COP' });
      storePrisma.store_payment_methods.findFirst.mockResolvedValue({
        id: 1, system_payment_method: wompi,
        custom_config: { public_key: 'b', previous_keys: [{ public_key: 'a', replaced_at: '2026-12-26T09:00:00Z' }] },
      });
      storePrisma.payments.findFirst.mockResolvedValue({
        id: 8, gateway_reference: REFERENCE, created_at: new Date(startedAt),
        store_payment_method: { system_payment_method: wompi },
      });
      storePrisma.payments.updateMany = jest.fn().mockResolvedValue({ count: 1 });
      const lookup = jest.fn(async (): Promise<any> => ({ data: [] }));
      const client = {
        generateIntegritySignature: () => 'firma',
        getAcceptanceTokens: async () => ({ acceptance_token: 'a', personal_auth_token: 'b' }),
        getTransactionsByReference: lookup,
      };
      jest.spyOn(service as any, 'assertOrderAccess').mockResolvedValue(undefined);
      (service as any).paymentEncryption = { decryptConfig: (config: unknown) => config };
      (service as any).wompiClientFactory = { getClient: () => client };
      return lookup;
    };
    const prepare = () => service.prepareWompiPayment({ order_id: 50, amount: 50000 });
    const BEFORE = '2026-12-26T08:00:00Z';
    const REFUSED = { errorCode: 'PAY_GATEWAY_CHARGE_IN_PROGRESS_001' };

    it.each(['PENDING', 'APPROVED'])('con el pago %s en la cuenta anterior no abre otro cobro', async (status) => {
      arrange(BEFORE).mockResolvedValue({ data: [{ id: 'w', status }] });
      await expect(prepare()).rejects.toMatchObject(REFUSED);
    });

    it('si no se puede consultar, tampoco', async () => {
      arrange(BEFORE).mockRejectedValue(new Error('timeout'));
      await expect(prepare()).rejects.toMatchObject(REFUSED);
    });

    it('si no llegó a pagarse, cobra en la cuenta nueva', async () => {
      arrange(BEFORE).mockResolvedValue({ data: [{ id: 'w', status: 'DECLINED' }] });
      await expect(prepare()).resolves.toMatchObject({ public_key: 'b', reference: REFERENCE });
      expect(storePrisma.payments.updateMany).toHaveBeenCalledWith({
        where: { id: 8, state: 'pending' }, data: { updated_at: expect.any(Date) },
      });
    });

    it('un pago iniciado en la cuenta nueva sigue como siempre', async () => {
      const lookup = arrange('2026-12-26T10:00:00Z');
      await expect(prepare()).resolves.toMatchObject({ reference: REFERENCE });
      expect(lookup).not.toHaveBeenCalled();
    });
  });

  describe('soporte de pago obligatorio — solo transferencia', () => {
    function mockRequirePaymentReceipt(enabled: boolean) {
      storePrisma.store_settings.findUnique.mockResolvedValue({
        settings: {
          ecommerce: { checkout: { require_payment_receipt: enabled } },
        },
      });
    }

    function mockMethod(type: 'bank_transfer' | 'voucher') {
      prisma.store_payment_methods.findFirst.mockResolvedValueOnce({
        id: 7,
        state: 'enabled',
        system_payment_method: {
          id: 2,
          display_name: type === 'voucher' ? 'Datáfono' : 'Transferencia',
          type,
          provider: 'manual',
        },
      });
    }

    const receiptFile = {
      buffer: Buffer.from('%PDF'),
      mimetype: 'application/pdf',
      size: 4,
      originalname: 'pago.pdf',
    } as any;

    function checkoutDto() {
      return {
        payment_method_id: 7,
        items: [{ product_id: PRODUCT_BASE.id, quantity: 1 }],
        guest_customer: { first_name: 'Invitado', phone: '3001234567' },
      } as any;
    }

    function runCheckoutWithoutFile() {
      return service
        .checkout(checkoutDto())
        .then(
          () => null,
          (e) => e,
        );
    }

    beforeEach(() => {
      jest.spyOn(RequestContextService, 'getUserId').mockReturnValue(undefined);
      mockOrderCreate(10000);
    });

    it('flag activo: transferencia sin comprobante se rechaza con ECOM_CHECKOUT_001', async () => {
      mockRequirePaymentReceipt(true);
      mockMethod('bank_transfer');

      const err = await runCheckoutWithoutFile();

      expect(err).toBeInstanceOf(VendixHttpException);
      expect(err.errorCode).toBe('ECOM_CHECKOUT_001');
      expect(err.message).toContain('El comprobante de pago es obligatorio');
      expect(prisma.orders.create).not.toHaveBeenCalled();
      expect(prisma.payments.create).not.toHaveBeenCalled();
    });

    it('flag activo: datáfono sin comprobante crea la orden y el pago', async () => {
      mockRequirePaymentReceipt(true);
      mockMethod('voucher');

      const err = await runCheckoutWithoutFile();

      expect(err).toBeNull();
      expect(prisma.orders.create).toHaveBeenCalledTimes(1);
      expect(prisma.payments.create).toHaveBeenCalledTimes(1);
      expect(prisma.payments.create.mock.calls[0][0].data.receipt_s3_key).toBeFalsy();
    });

    it('datáfono con archivo adjunto: lo ignora, no lo sube y crea la orden pendiente', async () => {
      mockRequirePaymentReceipt(true);
      mockMethod('voucher');
      const upload = jest
        .spyOn(service as any, 'uploadCheckoutReceipt')
        .mockResolvedValue('receipts/pago.pdf');

      await service.checkout(checkoutDto(), receiptFile);

      expect(upload).not.toHaveBeenCalled();
      expect(prisma.orders.create.mock.calls[0][0].data.state).toBe('pending_payment');
      expect(prisma.payments.create.mock.calls[0][0].data).toMatchObject({
        state: 'pending',
        receipt_s3_key: null,
        receipt_uploaded_at: null,
      });
    });

    it('transferencia con archivo adjunto: lo sube y lo guarda en el pago (sin cambios)', async () => {
      mockRequirePaymentReceipt(true);
      mockMethod('bank_transfer');
      const upload = jest
        .spyOn(service as any, 'uploadCheckoutReceipt')
        .mockResolvedValue('receipts/pago.pdf');

      await service.checkout(checkoutDto(), receiptFile);

      expect(upload).toHaveBeenCalledWith(receiptFile);
      expect(prisma.payments.create.mock.calls[0][0].data.receipt_s3_key).toBe('receipts/pago.pdf');
    });

    it('flag apagado: transferencia sin comprobante crea la orden (sin cambios)', async () => {
      mockRequirePaymentReceipt(false);
      mockMethod('bank_transfer');

      const err = await runCheckoutWithoutFile();

      expect(err).toBeNull();
      expect(prisma.orders.create).toHaveBeenCalledTimes(1);
      expect(prisma.payments.create).toHaveBeenCalledTimes(1);
    });
  });

  describe('previewCouponDiscount — precio real del servicio por hora (QUI-1090 r4 P2-A)', () => {
    // Motor de promociones neutro: el subtotal es lo que la vista previa cotizó.
    // El cupón: 10 % con compra mínima de 100.000, igual que el cobro real.
    beforeEach(() => {
      promotionEngine.quoteDiscounts.mockImplementation(async (input: any) => {
        const subtotal = input.items.reduce(
          (acc: number, it: any) => acc + it.unit_price * it.quantity,
          0,
        );
        return {
          subtotal,
          total_discount: 0,
          promotional_subtotal: subtotal,
          applied_promotions: [],
          items: input.items.map((it: any) => ({
            product_id: it.product_id,
            final_line_total: it.unit_price * it.quantity,
          })),
          order_promotions_snapshot: [],
        };
      });
      couponsService.validate.mockImplementation(async (args: any) => {
        if (args.cart_subtotal < 100000) {
          throw new VendixHttpException({
            code: 'CPN_MIN_001',
            httpStatus: 400,
            devMessage: 'Minimum not reached',
          });
        }
        return { coupon_id: 9, discount_amount: args.cart_subtotal * 0.1 };
      });
    });

    const sellable = {
      id: 77,
      state: 'active',
      is_sellable: true,
      is_ingredient: false,
      usage_nature: 'sale',
      is_on_sale: false,
      sale_price: 0,
    };

    it('servicio per_hour de 180 min a 50.000/h cotiza 150.000 y el cupón descuenta 15.000', async () => {
      prisma.products.findFirst = jest.fn().mockResolvedValue({
        ...sellable,
        product_type: 'service',
        service_pricing_type: 'per_hour',
        service_duration_minutes: 180,
        base_price: 50000,
      });

      const res = await service.previewCouponDiscount({
        coupon_code: 'diez',
        items: [{ product_id: 77, quantity: 1 }],
      } as any);

      const quoted = promotionEngine.quoteDiscounts.mock.calls[0][0];
      expect(quoted.items[0].unit_price).toBe(150000);
      expect(res).toMatchObject({
        valid: true,
        discount_amount: 15000,
        subtotal: 150000,
      });
    });

    it('regla F: un producto normal cotiza su precio y una oferta apagada no se usa', async () => {
      prisma.products.findFirst = jest.fn().mockResolvedValue({
        ...sellable,
        product_type: 'physical',
        base_price: 120000,
        sale_price: 90000,
        is_on_sale: false,
      });

      const res = await service.previewCouponDiscount({
        coupon_code: 'diez',
        items: [{ product_id: 77, quantity: 1 }],
      } as any);

      expect(promotionEngine.quoteDiscounts.mock.calls[0][0].items[0].unit_price).toBe(120000);
      expect(res).toMatchObject({ valid: true, discount_amount: 12000 });
    });

    it('regla F: un servicio que no es por hora cotiza su precio sin factor', async () => {
      prisma.products.findFirst = jest.fn().mockResolvedValue({
        ...sellable,
        product_type: 'service',
        service_pricing_type: 'fixed',
        service_duration_minutes: 180,
        base_price: 50000,
      });

      const res = await service.previewCouponDiscount({
        coupon_code: 'diez',
        items: [{ product_id: 77, quantity: 1 }],
      } as any);

      expect(promotionEngine.quoteDiscounts.mock.calls[0][0].items[0].unit_price).toBe(50000);
      expect(res).toMatchObject({ valid: false, reason: 'CPN_MIN_001' });
    });
  });
});
