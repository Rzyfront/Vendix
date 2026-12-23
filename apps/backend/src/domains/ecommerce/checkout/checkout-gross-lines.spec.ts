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
import { PriceResolverService } from '../../store/products/services/price-resolver.service';
import { WompiClientFactory } from '../../store/payments/processors/wompi/wompi.factory';
import { WompiProcessor } from '../../store/payments/processors/wompi/wompi.processor';
import { PaymentEncryptionService } from '../../store/payments/services/payment-encryption.service';
import { WebhookHandlerService } from '../../store/payments/services/webhook-handler.service';
import { PaymentGatewayService } from '../../store/payments/services/payment-gateway.service';
import { ReservationsService } from '../../store/reservations/reservations.service';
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
import { MenuAvailabilityCheckerService } from '../../store/menus/menu-availability-checker.service';
import { OptionPricingService } from '../../store/product-options/option-pricing.service';
import { RequestContextService } from '@common/context/request-context.service';

// The durable outbox write has its own spec (workflow-trigger.fanout.spec.ts).
jest.mock('../../store/workflows/engine/workflow-trigger.outbox', () => ({
  recordTriggerEvent: jest.fn().mockResolvedValue(false),
}));

/** Precio con impuesto por línea en las respuestas del checkout (aditivo). */
const INC8_ROWS = [
  {
    tax_rate_id: 68,
    name: 'INC',
    rate: 0.08,
    tax_type: 'inc',
    is_inclusive: true,
  },
];

function buildProduct(over: Record<string, unknown> = {}) {
  return {
    id: 100,
    name: 'Postre INC',
    price: 1000,
    base_price: 1000,
    is_on_sale: false,
    sale_price: null,
    cost_price: 500,
    product_type: 'physical',
    requires_shipping: false,
    track_inventory: false,
    is_sellable: true,
    product_tax_assignments: [],
    ...over,
  };
}

describe('CheckoutService — precio con impuesto por línea (gross)', () => {
  let service: CheckoutService;
  let prisma: any;
  let warn: jest.Mock;

  const STORE_ID = 1;
  const USER_ID = 42;

  async function boot(products: Record<number, any>, taxRows: any[] = INC8_ROWS, optionGroups: any[] = []) {
    warn = jest.fn();

    jest.spyOn(RequestContextService, 'getStoreId').mockReturnValue(STORE_ID);
    jest.spyOn(RequestContextService, 'getUserId').mockReturnValue(USER_ID);
    jest
      .spyOn(RequestContextService, 'getOrganizationId')
      .mockReturnValue(undefined);

    prisma = {

      $transaction: jest.fn(async (cb: (tx: unknown) => unknown) => cb(prisma)),
      carts: { findFirst: jest.fn().mockResolvedValue(null) },
      products: {
        findUnique: jest.fn(({ where }: any) =>
          Promise.resolve(products[where.id] ?? null),
        ),
      },
      product_variants: {
        findUnique: jest.fn().mockResolvedValue(null),
        count: jest.fn().mockResolvedValue(0),
      },
      store_payment_methods: {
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
      orders: { create: jest.fn() },
      payments: {
        create: jest.fn().mockResolvedValue({ id: 999, state: 'pending' }),
      },
      stores: { findUnique: jest.fn().mockResolvedValue({ store_code: 'EC' }) },
      users: {
        findUnique: jest
          .fn()
          .mockResolvedValue({ first_name: 'Test', last_name: 'User', phone: null }),
      },
    };

    const storePrisma: any = {
      shipping_methods: { findMany: jest.fn().mockResolvedValue([]), findFirst: jest.fn() },
      product_categories: { findMany: jest.fn().mockResolvedValue([]) },
      orders: { count: jest.fn().mockResolvedValue(0) },
      shipping_rates: { findFirst: jest.fn() },
      invoices: { findFirst: jest.fn().mockResolvedValue(null) },
      invoice_resolutions: { findFirst: jest.fn().mockResolvedValue(null) },
      dian_configurations: { findFirst: jest.fn().mockResolvedValue(null) },
      invoice_data_requests: { update: jest.fn() },
      store_settings: { findUnique: jest.fn().mockResolvedValue(null) },
      organizations: { findUnique: jest.fn().mockResolvedValue(null) },
      payments: { findFirst: jest.fn(), update: jest.fn() },
      store_payment_methods: { findFirst: jest.fn() },
      domain_settings: { findMany: jest.fn().mockResolvedValue([]) },
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        CheckoutService,
        { provide: EcommercePrismaService, useValue: prisma },
        { provide: StorePrismaService, useValue: storePrisma },
        // `markCartConverted` NO es opcional: `runCheckout` lo llama en
        // `checkout.service.ts:1842` en cuanto la orden tiene cliente
        // resuelto (QUI-628). Sin él, el doble revienta con
        // «this.cart_service.markCartConverted is not a function» DESPUÉS de
        // crear la orden, y el fallo aparece disfrazado de error de cálculo.
        {
          provide: CartService,
          useValue: {
            clearCart: jest.fn().mockResolvedValue({ success: true }),
            markCartConverted: jest.fn().mockResolvedValue(undefined),
          },
        },
        {
          provide: TaxesService,
          useValue: {
            calculateProductTaxes: jest.fn().mockResolvedValue({
              total_rate: 0.08,
              total_tax_amount: 0,
              base: 0,
              total: 0,
              taxes: taxRows,
            }),
          },
        },
        { provide: EventEmitter2, useValue: { emit: jest.fn() } },
        {
          provide: SettingsService,
          useValue: {
            getStoreCurrency: jest.fn().mockResolvedValue('COP'),
            getSettings: jest.fn().mockResolvedValue({}),
          },
        },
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
        {
          provide: PriceResolverService,
          useValue: { resolvePrice: jest.fn(({ product }: any) => ({
            unitPrice: Number(product.base_price),
            unitPriceWithTax: Number(product.base_price),
            unitBasePrice: Number(product.base_price),
          })) },
        },
        { provide: WompiClientFactory, useValue: { getClient: jest.fn() } },
        { provide: WompiProcessor, useValue: {} },
        { provide: PaymentEncryptionService, useValue: {} },
        { provide: WebhookHandlerService, useValue: {} },
        {
          provide: PaymentGatewayService,
          useValue: {
            resolveAndValidateBankAccount: jest.fn(async (id: number) => ({
              id, name: null, bank_name: 'mock', account_number: '000', currency: 'COP',
            })),
          },
        },
        { provide: ReservationsService, useValue: { create: jest.fn() } },
        {
          provide: InvoiceDataRequestsService,
          useValue: { createRequest: jest.fn().mockResolvedValue({ id: 1, token: 'tok' }) },
        },
        { provide: InvoicingService, useValue: { createFromOrder: jest.fn() } },
        {
          provide: OperatingScopeService,
          useValue: {
            getOperatingScope: jest.fn().mockResolvedValue('STORE'),
            findCentralWarehouse: jest.fn().mockResolvedValue(null),
          },
        },
        {
          provide: FiscalStatusService,
          useValue: { getStoreInvoicingState: jest.fn().mockResolvedValue('INACTIVE') },
        },
        { provide: S3Service, useValue: { signUrl: jest.fn(), uploadFile: jest.fn(), getPresignedUrl: jest.fn().mockResolvedValue(null) } },
        { provide: S3PathHelper, useValue: { buildReceiptPath: jest.fn(() => 'receipts/test') } },
        {
          provide: CustomersService,
          useValue: { resolveGuestCustomerForCheckout: jest.fn().mockResolvedValue(null) },
        },
        {
          provide: PromotionEngineService,
          useValue: {
            quoteDiscounts: jest.fn().mockResolvedValue({
              subtotal: 0, total_discount: 0, promotional_subtotal: 0,
              applied_promotions: [], items: [], order_promotions_snapshot: [],
            }),
            applyPromotion: jest.fn().mockResolvedValue(undefined),
          },
        },
        { provide: CouponsService, useValue: { validate: jest.fn(), registerUse: jest.fn().mockResolvedValue(undefined) } },
        {
          provide: FiscalInvoiceThresholdService,
          useValue: { assertInvoiceNotRequired: jest.fn(), evaluate: jest.fn() },
        },
        {
          provide: MenuAvailabilityCheckerService,
          useValue: { getBlockedProductIds: jest.fn().mockResolvedValue(new Set<number>()) },
        },
        {
          provide: StorefrontPriceService,
          useValue: {
            resolveLine: jest.fn(({ product }: any) => ({
              net_unit_price: Number(product?.price ?? 0),
              gross_unit_price: Number(product?.price ?? 0),
              compare_at_price: null,
              tax_rate: 0,
              applied_price_tier_id: null,
              applied_price_tier_name: null,
              pack_size: 1,
              stock_units_consumed: null,
              source: 'spec',
            })),
          },
        },
        {
          // Validación y precio reales; solo se simulan los grupos guardados.
          provide: OptionPricingService,
          useValue: new OptionPricingService({
            isEnabled: async () => true,
            isAllowedOnline: async () => true,
            applicableForProduct: async () => optionGroups,
          } as any),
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
    (service as unknown as { logger: unknown }).logger = { warn, error: jest.fn(), log: jest.fn() } as any;
  }

  afterEach(() => {
    jest.restoreAllMocks();
  });

  function mockOrderCreate() {
    prisma.orders.create.mockImplementation(({ data }: any) =>
      Promise.resolve({
        id: 1, store_id: STORE_ID, order_number: data.order_number,
        grand_total: data.grand_total, currency: data.currency,
        state: data.state, order_items: [],
      }),
    );
  }

  const IVA19_ROWS = [
    { tax_rate_id: 1, name: 'IVA', rate: 0.19, tax_type: 'iva', is_inclusive: false },
  ];

  it('INC 8% inclusivo publicado a 59000 qty 1: gross de línea = 59000', async () => {
    await boot({ 100: buildProduct({ id: 100, price: 59000 }) });
    mockOrderCreate();

    const result: any = await service.checkout({
      payment_method_id: 7,
      items: [{ product_id: 100, quantity: 1 }],
    } as any);

    const [line] = result.items;
    expect(line.unit_price_gross).toBe(59000);
    expect(line.total_price_gross).toBe(59000);
    // La base sigue siendo la del kernel (antes de impuesto).
    expect(line.total_price).toBeLessThan(59000);
    expect(result.subtotal_gross).toBe(59000);
  });

  it('IVA 19% no inclusivo sobre 10000 qty 2: gross de línea = 23800', async () => {
    await boot({ 100: buildProduct({ id: 100, price: 10000 }) }, IVA19_ROWS);
    mockOrderCreate();

    const result: any = await service.checkout({
      payment_method_id: 7,
      items: [{ product_id: 100, quantity: 2 }],
    } as any);

    const [line] = result.items;
    expect(line.unit_price).toBe(10000);
    expect(line.total_price).toBe(20000);
    expect(line.unit_price_gross).toBe(11900);
    expect(line.total_price_gross).toBe(23800);
  });

  it('coherencia: suma gross + envío − descuento == total', async () => {
    await boot({
      100: buildProduct({ id: 100, price: 59000 }),
      101: buildProduct({ id: 101, price: 17 }),
    });
    mockOrderCreate();

    const result: any = await service.checkout({
      payment_method_id: 7,
      items: [
        { product_id: 100, quantity: 2 },
        { product_id: 101, quantity: 3 },
      ],
    } as any);

    const sum = result.items.reduce(
      (acc: number, i: any) => acc + i.total_price_gross,
      0,
    );
    expect(result.subtotal_gross).toBeCloseTo(sum, 2);
    expect(result.subtotal_gross).toBeCloseTo(result.subtotal + result.tax_amount, 2);
    expect(
      sum + result.shipping_cost - result.discount_amount,
    ).toBeCloseTo(result.total, 2);
  });

  it('WhatsApp: gross derivado de campos persistidos de order_items', async () => {
    await boot({ 100: buildProduct({ id: 100, price: 59000 }) });
    prisma.orders.create.mockImplementation(({ data }: any) =>
      Promise.resolve({
        id: 1, store_id: STORE_ID, order_number: data.order_number,
        grand_total: data.grand_total, currency: data.currency,
        state: data.state,
        order_items: data.order_items.create.map((c: any) => ({
          product_name: c.product_name, variant_sku: 'CAM-S',
          variant_attributes: '{"talla":"S"}',
          quantity: c.quantity, unit_price: c.unit_price,
          total_price: c.total_price, tax_amount_item: c.tax_amount_item,
          cancelled_at: null, cancellation_reason: null,
        })),
      }),
    );

    const result: any = await service.whatsappCheckout({
      items: [{ product_id: 100, quantity: 2 }],
    } as any);

    const [line] = result.items;
    // E2E (variantes): los atributos persistidos viajan para nombrar la
    // variante en el mensaje en vez del SKU.
    expect(line.variant_attributes).toBe('{"talla":"S"}');
    expect(line.variant_sku).toBe('CAM-S');
    expect(line.unit_price_gross).toBe(59000);
    expect(line.total_price_gross).toBe(118000);
    expect(result.subtotal_gross).toBe(118000);
    expect(
      result.subtotal_gross + result.shipping_cost - result.discount_amount,
    ).toBeCloseTo(Number(result.total), 2);
  });

  describe('adiciones (QUI-1277)', () => {
    const option = (id: number, name: string) => ({
      id, name, price_delta: 5000, component_type: 'ingredient',
      component_product_id: 500 + id, component_variant_id: null, quantity: 1, uom: 'g',
    });
    const INGREDIENTES = {
      id: 1, name: 'Ingredientes', min_select: 0, max_select: 2, is_required: false,
      scope: 'per_unit', options: [option(11, 'Tocineta'), option(12, 'Maíz'), option(13, 'Piña')],
    };
    const pizza = { 100: buildProduct({ id: 100, name: 'Pizza', price: 45000 }) };
    const createdLines = () => prisma.orders.create.mock.calls[0][0].data.order_items.create;
    const backendCart = (lines: any[]) =>
      prisma.carts.findFirst.mockResolvedValue({
        id: 9, currency: 'COP',
        cart_items: lines.map((l, i) => ({
          id: i + 1, product_id: 100, product_variant_id: null, applied_price_tier_id: null,
          quantity: 1, notes: null, product: pizza[100], product_variant: null, ...l,
        })),
      });

    it('pizza $45.000 + 2 × $5.000 se paga a $55.000 sin día ni hora', async () => {
      await boot(pizza, [], [INGREDIENTES]);
      mockOrderCreate();
      const result: any = await service.checkout({
        payment_method_id: 7,
        items: [{ product_id: 100, quantity: 1, option_ids: [11, 12] }],
      } as any);
      expect(Number(result.total)).toBe(55000);
      const [line] = createdLines();
      expect(line.order_item_options.create.map((o: any) => o.option_name)).toEqual(['Tocineta', 'Maíz']);
    });

    it('E2E D4 · la respuesta nombra las adiciones de la línea para el mensaje de WhatsApp', async () => {
      await boot(pizza, [], [INGREDIENTES]);
      mockOrderCreate();
      const result: any = await service.checkout({
        payment_method_id: 7,
        items: [{ product_id: 100, quantity: 1, option_ids: [11] }],
      } as any);
      const [line] = result.items;
      expect(line.addons).toEqual(['Tocineta']);
      expect(line.total_price_gross).toBe(50000);
      expect(line.variant_attributes).toBeNull();
    });

    it('un tercer ingrediente se rechaza si el máximo es 2', async () => {
      await boot(pizza, [], [INGREDIENTES]);
      await expect(
        service.checkout({
          payment_method_id: 7,
          items: [{ product_id: 100, quantity: 1, option_ids: [11, 12, 13] }],
        } as any),
      ).rejects.toMatchObject({ message: 'Puedes elegir máximo 2 en Ingredientes' });
      expect(prisma.orders.create).not.toHaveBeenCalled();
    });

    it('con sesión: dos pizzas con adiciones distintas son dos líneas, cada una con lo suyo', async () => {
      await boot(pizza, [], [INGREDIENTES]);
      mockOrderCreate();
      backendCart([{ option_ids: [11] }, { option_ids: [12, 13] }]);
      const result: any = await service.checkout({
        payment_method_id: 7,
        items: [
          { product_id: 100, quantity: 1, option_ids: [13, 12], notes: 'bien tostada' },
          { product_id: 100, quantity: 1, option_ids: [11], notes: 'sin cortar' },
        ],
      } as any);
      expect(Number(result.total)).toBe(50000 + 55000);
      expect(
        createdLines().map((l: any) => [
          l.order_item_options.create.map((o: any) => o.option_id),
          l.notes,
        ]),
      ).toEqual([[[11], 'sin cortar'], [[12, 13], 'bien tostada']]);
    });

    it('cliente sin actualizar: toma las adiciones del envío solo si la línea es inequívoca', async () => {
      await boot(pizza, [], [INGREDIENTES]);
      mockOrderCreate();
      backendCart([{ option_ids: [] }]);
      const one: any = await service.checkout({
        payment_method_id: 7,
        items: [{ product_id: 100, quantity: 1, option_ids: [11] }],
      } as any);
      expect(Number(one.total)).toBe(50000);

      prisma.orders.create.mockClear();
      backendCart([{ option_ids: [] }, { option_ids: [11] }]);
      const two: any = await service.checkout({
        payment_method_id: 7,
        items: [{ product_id: 100, quantity: 1, option_ids: [11] }],
      } as any);
      // La pizza sola sigue sola: no hereda las adiciones de la otra línea.
      expect(Number(two.total)).toBe(45000 + 50000);
    });

    it('el endpoint heredado de WhatsApp no cobra en silencio sin las adiciones', async () => {
      await boot(pizza, [], [INGREDIENTES]);
      backendCart([{ option_ids: [11] }]);
      await expect(service.whatsappCheckout({} as any)).rejects.toMatchObject({
        message: 'Los productos con adiciones se pagan desde el carrito de la tienda.',
      });
    });
  });
});
