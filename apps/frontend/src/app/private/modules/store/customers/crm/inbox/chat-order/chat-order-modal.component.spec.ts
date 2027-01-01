import {
  CUSTOM_ELEMENTS_SCHEMA,
  Component,
  computed,
  effect,
  input,
  provideZonelessChangeDetection,
  signal,
} from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { provideRouter } from '@angular/router';
import { Subject, of, throwError } from 'rxjs';
import { MenuFilterService } from '../../../../../../../core/services/menu-filter.service';
import { StoreContextService } from '../../../../../../../core/services/store-context.service';
import { AuthFacade } from '../../../../../../../core/store/auth/auth.facade';
import { StoreSettingsFacade } from '../../../../../../../core/store/store-settings/store-settings.facade';
import { ToastService } from '../../../../../../../shared/components/toast/toast.service';
import { CurrencyFormatService } from '../../../../../../../shared/pipes/currency';
import { PaymentMethodsCatalogService } from '../../../../../../../shared/services/payment-methods-catalog.service';
import { PriceResolverService } from '../../../../../../../shared/services/pricing';
import { PriceTierCacheService } from '../../../../price-tiers/services/price-tier-cache.service';
import { WithholdingTaxService } from '../../../../withholding-tax/services/withholding-tax.service';
import { PosCustomerSelectorComponent } from '../../../../pos/components/pos-customer-selector/pos-customer-selector.component';
import { PosOptionSelectorComponent } from '../../../../pos/components/pos-option-selector/pos-option-selector.component';
import { PosVariantSelectorComponent } from '../../../../pos/components/pos-variant-selector/pos-variant-selector.component';
import { PosShippingStepComponent } from '../../../../pos/components/pos-checkout-shell/steps/pos-shipping-step.component';
import { PosApiService } from '../../../../pos/services/pos-api.service';
import { PosCartService } from '../../../../pos/services/pos-cart.service';
import { PosCashRegisterService } from '../../../../pos/services/pos-cash-register.service';
import { PosCustomerService } from '../../../../pos/services/pos-customer.service';
import { PosPaymentService } from '../../../../pos/services/pos-payment.service';
import { PosProductOptionsService } from '../../../../pos/services/pos-product-options.service';
import { PosProductService } from '../../../../pos/services/pos-product.service';
import { PosRestaurantIntegrationService } from '../../../../pos/services/pos-restaurant-integration.service';
import { PosSaleUnitService } from '../../../../pos/services/pos-sale-unit.service';
import { PosScaleService } from '../../../../pos/services/pos-scale.service';
import { PosShippingService } from '../../../../pos/services/pos-shipping.service';
import { REGISTER_REQUIRED_MESSAGE } from '../../../../pos/utils/register-stock-gate.util';
import { PosStationBookingService } from '../../../../pos/services/pos-station-booking.service';
import { ReservationsService } from '../../../../reservations/services/reservations.service';
import { StoreOrdersService } from '../../../../orders/services/store-orders.service';
import { KitchenTicketPrintService } from '../../../../restaurant-ops/kds/services/kitchen-ticket-print.service';
import { CustomerModalComponent } from '../../../components/customer-modal/customer-modal.component';
import { CustomersService } from '../../../services/customers.service';
import { ContactMatchModalComponent } from '../components/contact-match-modal.component';
import type { CrmConversation, CrmMessage } from '../crm-inbox.interface';
import { CrmInboxService } from '../crm-inbox.service';
import { ChatOrderCartService } from './chat-order-cart.service';
import { ChatOrderModalComponent } from './chat-order-modal.component';
import { ChatOrderPaymentsComponent } from './chat-order-payments.component';
import type { ChatOrderDraft, CreateChatOrderRequest } from './chat-order.interface';

/** Delivery form of the POS reduced to what the window reads from it. */
@Component({
  selector: 'app-pos-shipping-step',
  standalone: true,
  template: '',
  providers: [{ provide: PosShippingStepComponent, useExisting: ShippingStepStub }],
})
class ShippingStepStub {
  readonly cartState = input<unknown>();
  readonly detailsInCliente = input(false);
  readonly embedded = input(false);
  readonly initialMethodId = input<number | null>(null);
  readonly canOverridePrice = input(false);
  readonly addressForOrderOnly = input(false);
  readonly customerAlias = input('');
  readonly methodsLoaded = signal(true);
  /** The only municipality the store delivers to, when there is one. */
  static only: Record<string, unknown> | null = null;
  readonly addressScope = signal({
    single_municipality: ShippingStepStub.only,
    postal_code_relevant: false,
  });
  readonly selectedShippingMethod = computed(() => ({ id: this.initialMethodId() }));
  readonly address = signal<Record<string, unknown> | null>(null);
  readonly addressId = signal<number | null>(null);
  readonly addressByHand = signal(false);
  readonly shippingCost = computed(() => (this.address()?.['address_line1'] ? 6000 : 0));
  readonly quoteResolving = signal(false);
  readonly quoteFailure = signal<'unlocated' | 'no_rate' | 'error' | null>(null);
  readonly canConfirm = computed(
    () =>
      !!this.address()?.['address_line1'] &&
      !!this.address()?.['city'] &&
      !!this.address()?.['state_province'] &&
      !!this.address()?.['phone_number'] &&
      !this.quoteFailure(),
  );
  readonly showAddressErrors = signal(false);
  readonly clientDeliveryDetails = signal(null);
  readonly flashValidation = jasmine.createSpy('flashValidation');
  /** As the real form: another customer starts it over with their saved address. */
  private customer: number | null = null;
  constructor() {
    effect(() => {
      const customer = (this.cartState() as { customer?: { id: number; addresses?: Array<Record<string, unknown>> } })?.customer;
      const id = customer?.id ?? null;
      if (id === this.customer) return;
      this.customer = id;
      this.put(customer?.addresses?.[0] ?? null);
    });
    effect(() => {
      this.cartState();
      this.carts++;
    });
  }
  /** Times the cart changed: each one asks for the shipping again. */
  carts = 0;
  private put(address: Record<string, unknown> | null): void {
    this.address.set(address);
    this.addressId.set((address?.['id'] as number | undefined) ?? null);
    this.addressByHand.set(false);
  }
  prefillTypedAddress(address: Record<string, unknown>): void {
    this.put(address);
  }
  selectSavedAddress(id: number): void {
    this.put({ id, address_line1: 'Guardada', city: 'Cali', state_province: 'Valle', phone_number: '300' });
  }
  /** What the person types, moves on the map or taps. */
  byHand(address: Record<string, unknown>): void {
    this.address.update((current) => ({ ...current, ...address }));
    this.addressId.set((this.address()?.['id'] as number | undefined) ?? null);
    this.addressByHand.set(true);
  }
  buildShippingContext() {
    return { shippingMethodId: 4, shippingCost: 6000, deliveryType: 'home_delivery', shippingAddress: this.address() };
  }
}

const CALI = { city: 'Cali', state_province: 'Valle', country_code: 'CO' };

const product = (id: number, name: string, price: number, extra: Record<string, unknown> = {}) => ({
  id: String(id),
  name,
  sku: `S${id}`,
  price,
  final_price: price,
  stock: 50,
  track_inventory: true,
  has_variants: false,
  product_variants: [],
  product_type: 'physical',
  ...extra,
});

const candidate = (id: number, name: string, score: number) => ({
  product_id: id,
  name,
  score,
  variant_id: null,
  option_ids: [],
  matched_additions: [],
  unmatched_additions: [],
  review_additions: [],
});

const draftOf = (extra: Partial<ChatOrderDraft> = {}): ChatOrderDraft => ({
  conversation_id: 3,
  ai_status: 'ok',
  skipped_messages: [],
  existing_orders: [],
  lines: [
    {
      key: '1-0',
      phrase: 'Dos hamburguesas sin cebolla',
      message_id: 1,
      product_text: 'hamburguesas',
      variant_text: null,
      quantity: 2,
      note: 'sin cebolla',
      status: 'sure',
      additions: [],
      candidates: [candidate(101, 'Hamburguesa', 97)],
    },
    {
      key: '1-1',
      phrase: 'una coca',
      message_id: 1,
      product_text: 'coca',
      variant_text: null,
      quantity: 1,
      note: null,
      status: 'doubtful',
      additions: [],
      candidates: [candidate(102, 'Coca-Cola 400', 88), candidate(103, 'Coca-Cola 1.5 L', 86)],
    },
  ],
  omitted_lines: [],
  unconfirmed: [],
  customer: { name: null, document: null, phone: null, email: null, phrase: null },
  delivery: { type: 'delivery', address: 'calle 10 #5-20', city: null, phrase: 'a la calle 10 #5-20' },
  payments: [{ method: 'Nequi', amount: null, phrase: 'pago con Nequi', store_payment_method_id: 7 }],
  order_note: null,
  ...extra,
});

const conversation = {
  id: 3,
  channel: 'whatsapp',
  contact_address: '+573005551234',
  contact_name: 'Ana Ruiz',
  customer: { id: 5, first_name: 'Ana', last_name: 'Ruiz' },
} as unknown as CrmConversation;

const message = (id: number, body: string): CrmMessage =>
  ({
    id,
    conversation_id: 3,
    direction: 'inbound',
    channel: 'whatsapp',
    body,
    media: [],
    created_at: '2026-12-23T15:00:00.000Z',
  }) as unknown as CrmMessage;

const messages = [
  message(1, 'Dos hamburguesas sin cebolla y una coca'),
  message(2, 'a la calle 10 #5-20'),
  message(3, 'pago con Nequi'),
  message(4, 'mejor tres'),
];

describe('ChatOrderModalComponent (QUI-1312)', () => {
  let fixture: ComponentFixture<ChatOrderModalComponent>;
  let inbox: jasmine.SpyObj<CrmInboxService>;
  let toast: jasmine.SpyObj<ToastService>;
  let listsUnprepared: boolean;
  let orderFields: object;
  let restaurant: { isRestaurantMode: jasmine.Spy; fireOrderItems: jasmine.Spy };
  let created: unknown[];
  let settings: Record<string, unknown>;
  let permissions: string[];
  let tiers: Record<number, { id: number; name: string } | null>;
  let activeTiers: Array<Record<string, unknown>>;
  let orderExtra: Record<string, unknown>;
  let addresses: Array<Record<string, unknown>>;
  let phone: string;
  let promotions: jasmine.Spy;
  let methods: jasmine.Spy;
  let shippingMethods: jasmine.Spy;
  let optionGroups: jasmine.Spy;
  let searchProducts: jasmine.Spy;
  let stockScope: string;
  let register: { activeSession: ReturnType<typeof signal<{ status: string } | null>>; fetchActiveSession: jasmine.Spy };
  let saleUnits: { configFor: jasmine.Spy; resolveFor: jasmine.Spy; saleUnitsFor: () => unknown[] };
  const catalog = [
    product(101, 'Hamburguesa', 20000, { product_type: 'prepared', track_inventory: false }),
    product(102, 'Coca-Cola 400', 5000),
    product(103, 'Coca-Cola 1.5 L', 9000),
  ];
  const STORAGE = 'vendix_pos_cart_1';
  const METHODS = [
    { id: '1', type: 'cash', name: 'Efectivo', enabled: true },
    { id: '7', type: 'bank_transfer', name: 'Nequi', enabled: true },
  ];

  beforeEach(() => {
    ShippingStepStub.only = CALI;
    settings = {};
    stockScope = 'all_locations';
    register = { activeSession: signal(null), fetchActiveSession: jasmine.createSpy('fetchActiveSession').and.callFake(() => of(register.activeSession())) };
    permissions = [];
    tiers = {};
    activeTiers = [
      { id: 7, name: 'Mayorista', adjustment_type: 'percent_discount', adjustment_value: 10, discount_percentage: 10, is_active: true },
    ];
    orderExtra = {};
    addresses = [];
    phone = '300';
    optionGroups = jasmine.createSpy('getGroupsForProduct').and.returnValue(of([]));
    searchProducts = jasmine
      .createSpy('searchProducts')
      .and.callFake(({ ids }: { ids?: number[] }) =>
        of({ products: catalog.filter((p) => !ids || ids.includes(Number(p.id))) }),
      );
    const byPiece = { stockUnit: null, unitsPerCapture: 1, priceUnitQuantity: 1 };
    saleUnits = {
      configFor: jasmine.createSpy('configFor').and.returnValue(byPiece),
      resolveFor: jasmine.createSpy('resolveFor').and.resolveTo(byPiece),
      saleUnitsFor: () => [],
    };
    methods = jasmine.createSpy('getEnabledMethods').and.returnValue(of(METHODS));
    shippingMethods = jasmine
      .createSpy('getShippingMethods')
      .and.returnValue(of([{ id: 4, name: 'Domicilio', type: 'own_fleet', is_active: true }]));
    promotions = jasmine.createSpy('getActivePromotions').and.returnValue(of({ data: [] }));
    inbox = jasmine.createSpyObj('CrmInboxService', ['orderDraft', 'createOrder', 'createBooking', 'createCustomer', 'linkCustomer']);
    inbox.orderDraft.and.returnValue(of(draftOf()));
    inbox.createOrder.and.returnValue(of({ order_id: 90, order_number: 'ORD90', replayed: false }));
    toast = jasmine.createSpyObj('ToastService', ['success', 'error', 'warning', 'info', 'show']);
    listsUnprepared = false;
    orderFields = {};
    restaurant = {
      isRestaurantMode: jasmine.createSpy().and.returnValue(false),
      fireOrderItems: jasmine.createSpy().and.returnValue(of({ kitchen_ticket_id: 1 })),
    };
  });

  async function settle(): Promise<void> {
    for (let i = 0; i < 6; i++) {
      await new Promise((resolve) => setTimeout(resolve));
      fixture.detectChanges();
      await fixture.whenStable();
    }
  }

  async function open(chat: CrmConversation = conversation, realAddOns = false): Promise<void> {
    TestBed.configureTestingModule({
      imports: [ChatOrderModalComponent],
      providers: [
        provideZonelessChangeDetection(),
        provideRouter([]),
        { provide: CrmInboxService, useValue: inbox },
        { provide: ToastService, useValue: toast },
        { provide: StoreContextService, useValue: { getUserId: () => 8 } },
        { provide: AuthFacade, useValue: { userStore: () => ({ id: 1 }), hasPermission: (name: string) => permissions.includes(name), hasAnyRole: () => false, isOwner: () => false } },
        {
          provide: StoreSettingsFacade,
          useValue: { settings: () => settings, pos: () => settings['pos'] ?? null, checkout: () => null },
        },
        { provide: MenuFilterService, useValue: { industryAllowsModule: () => true } },
        {
          provide: CurrencyFormatService,
          useValue: {
            format: (v: number) => `$${v}`,
            loadCurrency: () => undefined,
            currencySymbol: signal('$'),
            currencyDecimals: signal(0),
            currencyFormatStyle: signal('dot_comma'),
          },
        },
        {
          provide: PosProductService,
          useValue: { searchProducts, getPosStockScope: () => stockScope },
        },
        { provide: PosCashRegisterService, useValue: register },
        { provide: PosApiService, useValue: { getActivePromotions: promotions } },
        {
          provide: PosSaleUnitService,
          useValue: saleUnits,
        },
        { provide: PosScaleService, useValue: {} },
        { provide: PosProductOptionsService, useValue: { getGroupsForProduct: optionGroups } },
        {
          provide: PosPaymentService,
          useValue: {
            buildDraftPayload: (state: ReturnType<PosCartService['cartState']>, _user: number, alias: string | undefined, shipping: { deliveryType: string } | null, takeaway = false) => ({
              customer_id: state.customer?.id,
              ...(!state.customer && alias ? { customer_alias: alias } : {}),
              items: state.items.map((i) => ({ product_id: Number(i.product.id), quantity: i.quantity, notes: i.notes, ...(i.option_ids?.length ? { option_ids: i.option_ids } : {}), ...(i.option_notes?.length ? { option_notes: i.option_notes } : {}), ...(takeaway ? { is_takeaway: true } : {}) })),
              tiers: state.items.map((i) => i.applied_price_tier_id ?? null),
              ...(state.notes ? { notes: state.notes } : {}),
              ...(shipping ? { delivery_type: shipping.deliveryType } : {}),
            }),
          },
        },
        {
          provide: PaymentMethodsCatalogService,
          useValue: {
            getEnabledMethods: methods,
          },
        },
        {
          provide: PosShippingService,
          useValue: { getShippingMethods: shippingMethods },
        },
        {
          provide: PosCustomerService,
          useValue: { fetchCustomerById: (id: number) => of({ id, first_name: 'Ana', last_name: 'Ruiz', phone, addresses }) },
        },
        { provide: CustomersService, useValue: { getCustomerPriceTier: (id: number) => of(tiers[id] ?? null) } },
        { provide: PosRestaurantIntegrationService, useValue: restaurant },
        {
          provide: StoreOrdersService,
          useValue: {
            getOrderById: () =>
              of({
                delivery_type: 'pickup',
                ...orderFields,
                order_items: [
                  { id: 500, product_id: 101, product_type: 'prepared', ...orderExtra },
                  { id: 501, product_id: 102, product_type: 'physical' },
                ],
              }),
          },
        },
        { provide: KitchenTicketPrintService, useValue: { printAfterFire: jasmine.createSpy(), listsUnprepared: () => listsUnprepared } },
        PriceResolverService,
        {
          provide: PriceTierCacheService,
          useValue: { getActiveTiers: () => of(activeTiers), getProductOverrides: () => of([]) },
        },
        { provide: WithholdingTaxService, useValue: { previewWithholding: () => of({ lines: [], total_withholding: 0 }) } },
        { provide: PosStationBookingService, useValue: {} },
        { provide: ReservationsService, useValue: { getAvailability: () => of([]) } },
      ],
    });
    TestBed.overrideComponent(ChatOrderModalComponent, {
      remove: {
        imports: [
          PosShippingStepComponent,
          PosCustomerSelectorComponent,
          ...(realAddOns ? [] : [PosOptionSelectorComponent]),
          PosVariantSelectorComponent,
          CustomerModalComponent,
          ContactMatchModalComponent,
        ],
      },
      add: { imports: [ShippingStepStub], schemas: [CUSTOM_ELEMENTS_SCHEMA] },
    });
    fixture = TestBed.createComponent(ChatOrderModalComponent);
    // As inside the thread's `@defer`: the inputs arrive after a microtask.
    await Promise.resolve();
    fixture.componentRef.setInput('conversation', chat);
    fixture.componentRef.setInput('messages', messages);
    fixture.componentRef.setInput('initialIds', [1, 2, 3]);
    fixture.componentRef.setInput('canCreateCustomer', true);
    created = [];
    fixture.componentInstance.created.subscribe((order) => created.push(order));
    fixture.detectChanges();
    await settle();
  }

  const all = (id: string) => Array.from(document.querySelectorAll<HTMLElement>(`[data-testid="${id}"]`));
  const text = (id: string) => all(id)[0]?.textContent?.trim() ?? '';
  const press = async (id: string, index = 0) => {
    const target = all(id)[index];
    (target.querySelector('button') ?? target).click();
    await settle();
  };
  /** With something missing the button stays off and says what it is. */
  const blocked = async (missing: string) => {
    expect(all('create-order')[0].hasAttribute('disabled')).toBeTrue();
    expect(text('create-hint')).toContain(missing);
    await press('create-order');
    expect(inbox.createOrder).not.toHaveBeenCalled();
  };
  const sent = () => inbox.createOrder.calls.mostRecent().args[1] as CreateChatOrderRequest;

  it('three messages open the whole order and one click creates it', async () => {
    await open();
    expect(inbox.orderDraft).toHaveBeenCalledOnceWith(3, [1, 2, 3], []);
    expect(all('chat-order-line').length).toBe(2);
    expect(text('line-phrase')).toBe('«Dos hamburguesas sin cebolla»');
    expect(text('delivery-phrase')).toContain('calle 10 #5-20');
    // 2 × 20000 + 5000 + 6000 of shipping, from the catalog and the quote.
    expect(text('order-total')).toContain('51000');
    expect(inbox.createOrder).not.toHaveBeenCalled();

    await press('create-order');
    expect(inbox.createOrder).toHaveBeenCalledTimes(1);
    expect(sent().message_ids).toEqual([1, 2, 3]);
    expect(sent().agreed_payments).toEqual([{ store_payment_method_id: 7 }]);
    expect(sent().sale).toEqual(
      jasmine.objectContaining({
        customer_id: 5,
        delivery_type: 'home_delivery',
        items: [
          { product_id: 101, quantity: 2, notes: 'sin cebolla' },
          { product_id: 102, quantity: 1, notes: undefined },
        ],
      }),
    );
    expect(created).toEqual([{ order_id: 90, order_number: 'ORD90', replayed: false }]);
    expect(restaurant.fireOrderItems).not.toHaveBeenCalled();
  });

  it('the address takes the city said, else the only one served, else the one of the store', async () => {
    const area = { city: 'Yumbo', state_province: 'Valle', country_code: 'CO' };
    const cityFor = async (only: Record<string, unknown> | null, city: string | null, own: typeof area | null) => {
      ShippingStepStub.only = only;
      inbox.orderDraft.and.returnValue(of(draftOf({ delivery: { ...draftOf().delivery, city, area: own } })));
      await open();
      const address = sentAddress();
      fixture.destroy();
      TestBed.resetTestingModule();
      return address;
    };
    const sentAddress = () => {
      const step = fixture.debugElement.query(By.directive(ShippingStepStub));
      const address = (step.componentInstance as ShippingStepStub).address();
      return [address?.['city'], address?.['state_province']];
    };
    expect(await cityFor(CALI, null, area)).toEqual(['Cali', 'Valle']);
    expect(await cityFor(null, null, area)).toEqual(['Yumbo', 'Valle']);
    expect(await cityFor(CALI, 'Palmira', null)).toEqual(['Palmira', null]);
  });

  it('a doubtful product shows its options with their match and changes with a tap', async () => {
    await open();
    const options = all('line-candidate').map((el) => el.textContent?.replace(/\s+/g, ' ').trim());
    expect(options.length).toBe(2);
    expect(options[0]).toMatch(/^Coca-Cola 400\s*88 %$/);
    expect(options[1]).toMatch(/^Coca-Cola 1.5 L\s*86 %$/);
    await press('line-candidate', 1);
    expect(text('order-total')).toContain('55000');
  });

  it('an internal note chosen helps the reading and never goes in the order (QUI-1529)', async () => {
    const note = { ...message(5, 'es una Coca-Cola'), direction: 'outbound', channel: 'internal_note' } as CrmMessage;
    const automatic = { ...note, id: 6, is_automatic: true, body: 'Pago recibido' } as CrmMessage;
    const [burger, coke] = draftOf().lines;
    await open();
    fixture.componentRef.setInput('messages', [...messages.slice(0, 3), note, automatic]);
    await settle();
    await press('edit-messages');
    const boxes = document.querySelectorAll<HTMLInputElement>('#chat-order-messages input[type="checkbox"]');
    expect(boxes.length).toBe(1);
    expect(text('note-mark')).toBe('Nota interna');
    boxes[0].click();
    await settle();
    inbox.orderDraft.and.returnValue(of(draftOf({ lines: [burger, { ...coke, internal_note: 'es una Coca-Cola' }] })));
    await press('read-again');
    expect(inbox.orderDraft.calls.mostRecent().args).toEqual([3, [1, 2, 3], [5]]);
    expect(all('line-internal-note').length).toBe(1);
    expect(text('line-internal-note')).toBe('Nota interna: «es una Coca-Cola»');

    await press('create-order');
    expect(sent().message_ids).toEqual([1, 2, 3]);
    expect(JSON.stringify(sent())).not.toContain('es una Coca-Cola');
  });

  it('reading again with one more message keeps what was changed by hand', async () => {
    await open();
    await press('line-candidate', 1);
    inbox.orderDraft.and.returnValue(
      of(draftOf({ lines: [{ ...draftOf().lines[0], quantity: 3, phrase: 'mejor tres', message_id: 4 }, draftOf().lines[1]] })),
    );
    await press('edit-messages');
    document.querySelector<HTMLInputElement>('[data-testid="chat-order-modal"] input[type="checkbox"]')!.click();
    await settle();
    await press('read-again');
    expect(inbox.orderDraft.calls.mostRecent().args).toEqual([3, [1, 2, 3, 4], []]);
    // 3 × 20000 + 9000 (chosen by hand) + 6000.
    expect(text('order-total')).toContain('75000');
  });

  describe('the customer edits a chosen message while the window is open (QUI-1517)', () => {
    const edit = async (body: string) => {
      fixture.componentRef.setInput(
        'messages',
        messages.map((item) => (item.id === 1 ? { ...item, body } : item)),
      );
      await settle();
    };
    const three = () =>
      draftOf({ lines: [{ ...draftOf().lines[0], quantity: 3, phrase: 'Tres hamburguesas' }, draftOf().lines[1]] });

    it('asks to make the order again and does not create it before', async () => {
      await open();
      expect(all('read-again').length).toBe(0);
      await edit('Tres hamburguesas y una coca');
      expect(all('used-message')[0].textContent).toContain('Tres hamburguesas');
      expect(all('read-again').length).toBe(1);
      expect(text('edited-since-read')).toContain('El cliente editó un mensaje');
      await blocked('El cliente editó un mensaje');

      inbox.orderDraft.and.returnValue(of(three()));
      await press('read-again');
      expect(all('read-again').length).toBe(0);
      // 3 × 20000 + 5000 + 6000.
      expect(text('order-total')).toContain('71000');
      await press('create-order');
      expect(inbox.createOrder).toHaveBeenCalledTimes(1);
    });

    it('also when the edit arrives while the messages are being read', async () => {
      const reading = new Subject<ChatOrderDraft>();
      inbox.orderDraft.and.returnValue(reading);
      await open();
      await edit('Tres hamburguesas y una coca');
      reading.next(draftOf());
      reading.complete();
      await settle();
      expect(all('read-again').length).toBe(1);
      await press('create-order');
      expect(inbox.createOrder).not.toHaveBeenCalled();
    });

    it('a refresh of the chat with the same text, or an edit of another message, asks nothing', async () => {
      await open();
      fixture.componentRef.setInput(
        'messages',
        messages.map((item) => (item.id === 4 ? { ...item, body: 'mejor cuatro' } : { ...item })),
      );
      await settle();
      expect(all('read-again').length).toBe(0);
    });
  });

  describe('the customer cancels a product the person had chosen', () => {
    const readAgain = async () => {
      await press('edit-messages');
      document.querySelector<HTMLInputElement>('[data-testid="chat-order-modal"] input[type="checkbox"]')!.click();
      await settle();
      await press('read-again');
    };
    beforeEach(async () => {
      await open();
      await press('line-candidate', 0);
      inbox.orderDraft.and.returnValue(of(draftOf({ lines: [draftOf().lines[0]] })));
      await readAgain();
    });

    it('it is said in its line and the order waits for the answer', async () => {
      expect(all('line-dropped').length).toBe(1);
      expect(text('line-dropped')).toContain('ya no lo piden');
      await blocked('Coca-Cola 400');
    });

    it('«Quitar» takes it out of the order, and it returns if it is asked for again', async () => {
      await press('line-dropped-remove');
      expect(text('order-total')).toContain('46000');
      await press('create-order');
      expect((sent().sale['items'] as unknown[]).length).toBe(1);
      inbox.orderDraft.and.returnValue(of(draftOf()));
      await press('edit-messages');
      document.querySelector<HTMLButtonElement>('[aria-label="Quitar este mensaje"]')!.click();
      await settle();
      await press('read-again');
      expect(all('chat-order-line').length).toBe(2);
    });

    it('«Dejar» keeps it and the order can be created', async () => {
      await press('line-dropped-keep');
      expect(all('line-dropped').length).toBe(0);
      expect(text('order-total')).toContain('51000');
      await press('create-order');
      expect((sent().sale['items'] as unknown[]).length).toBe(2);
    });
  });

  describe('a payment method the store does not have', () => {
    const daviplata = { method: 'Daviplata', amount: null, phrase: 'pago por Daviplata', store_payment_method_id: null };

    it('is never saved as cash', async () => {
      inbox.orderDraft.and.returnValue(of(draftOf({ payments: [daviplata] })));
      await open();
      expect(text('unknown-payment')).toContain('Daviplata');
      await press('create-order');
      expect(sent().agreed_payments).toEqual([]);
    });

    it('stops being said once another is chosen, and a later change of the messages is said', async () => {
      inbox.orderDraft.and.returnValue(of(draftOf({ payments: [daviplata] })));
      await open();
      const pay = fixture.debugElement.query(By.directive(ChatOrderPaymentsComponent)).componentInstance as ChatOrderPaymentsComponent;
      pay.rowsChange.emit([{ method_id: 1, amount: null }]);
      await settle();
      expect(all('unknown-payment').length).toBe(0);
      expect(all('payment-changed').length).toBe(0);
      inbox.orderDraft.and.returnValue(of(draftOf()));
      await press('edit-messages');
      document.querySelector<HTMLInputElement>('[data-testid="chat-order-modal"] input[type="checkbox"]')!.click();
      await settle();
      await press('read-again');
      expect(all('payment-changed').length).toBe(1);
      await press('create-order');
      expect(sent().agreed_payments).toEqual([{ store_payment_method_id: 1 }]);
    });

    it('in a split payment keeps its part until another is chosen', async () => {
      inbox.orderDraft.and.returnValue(
        of(draftOf({ payments: [daviplata, { ...draftOf().payments[0], amount: 20000 }] })),
      );
      await open();
      expect(all('payment-row').length).toBe(2);
      expect(text('payment-rest')).toContain('31000');
      await press('create-order');
      expect(inbox.createOrder).not.toHaveBeenCalled();
      expect(text('payments-issue')).toContain('Elige el método');
    });
  });

  it('a city the store does not deliver to is said; the same with another name is not', async () => {
    for (const [city, shown] of [['Palmira', 1], ['Santiago de Cali', 0], [null, 0]] as Array<[string | null, number]>) {
      inbox.orderDraft.and.returnValue(of(draftOf({ delivery: { ...draftOf().delivery, city } })));
      await open();
      expect(all('city-outside').length).withContext(String(city)).toBe(shown);
      if (shown) expect(text('city-outside')).toBe('El cliente dijo «Palmira» y la tienda solo entrega en Cali.');
      fixture.destroy();
      TestBed.resetTestingModule();
    }
  });

  it('a product that is not found keeps the phrase and stops the order in its place', async () => {
    inbox.orderDraft.and.returnValue(
      of(draftOf({ lines: [{ ...draftOf().lines[0], status: 'not_found', candidates: [], phrase: 'una malteada' }] })),
    );
    await open();
    expect(text('line-phrase')).toBe('«una malteada»');
    expect(text('line-issue')).toContain('Elige el producto');
    await press('create-order');
    expect(inbox.createOrder).not.toHaveBeenCalled();
  });

  it('without AI the window opens to fill the order by hand', async () => {
    inbox.orderDraft.and.returnValue(throwError(() => new Error('caído')));
    await open();
    expect(text('ai-notice')).toContain('a mano');
    expect(all('no-lines').length).toBe(1);
    await press('add-line');
    expect(all('chat-order-line').length).toBe(1);
    expect(all('delivery-pickup')[0].getAttribute('aria-checked')).toBe('true');
  });

  it('QUI-1507: a printed ticket also receives the chosen drinks', async () => {
    restaurant.isRestaurantMode.and.returnValue(true);
    listsUnprepared = true;
    orderFields = { kitchen_paper_pending_item_ids: [501] };
    inbox.orderDraft.and.returnValue(
      of(draftOf({ delivery: { type: null, address: null, city: null, phrase: null }, payments: [] })),
    );
    await open();
    await press('create-order');
    expect(restaurant.fireOrderItems).toHaveBeenCalledOnceWith(90, [500, 501]);
  });

  it('QUI-1518: an order with only drinks goes to the kitchen when the ticket lists them', async () => {
    restaurant.isRestaurantMode.and.returnValue(true);
    orderExtra = { product_type: 'physical' };
    orderFields = { kitchen_paper_pending_item_ids: [501] };
    inbox.orderDraft.and.returnValue(
      of(draftOf({ delivery: { type: null, address: null, city: null, phrase: null }, payments: [] })),
    );
    await open();
    const cart = fixture.debugElement.injector.get(ChatOrderCartService);
    const product = cart.product.bind(cart);
    spyOn(cart, 'product').and.callFake((id) => {
      const found = product(id);
      return found && { ...found, product_type: 'physical' };
    });
    listsUnprepared = true;
    await press('create-order');
    expect(restaurant.fireOrderItems).toHaveBeenCalledOnceWith(90, [501]);
  });

  it('nothing said: cash, pickup in the store and the kitchen receives the dishes', async () => {
    restaurant.isRestaurantMode.and.returnValue(true);
    inbox.orderDraft.and.returnValue(
      of(draftOf({ delivery: { type: null, address: null, city: null, phrase: null }, payments: [] })),
    );
    await open();
    await press('create-order');
    expect(sent().agreed_payments).toEqual([{ store_payment_method_id: 1 }]);
    expect(sent().sale['delivery_type']).toBe('pickup');
    expect(restaurant.fireOrderItems).toHaveBeenCalledOnceWith(90, [500]);
  });

  describe('«para llevar» in the dishes, so the kitchen can hand them over', () => {
    const pickup = { delivery: { type: null, address: null, city: null, phrase: null } };
    const marks = () => (sent().sale['items'] as Array<{ is_takeaway?: boolean }>).map((item) => item.is_takeaway);

    it('goes in every line of a pickup in a restaurant', async () => {
      restaurant.isRestaurantMode.and.returnValue(true);
      inbox.orderDraft.and.returnValue(of(draftOf(pickup)));
      await open();
      await press('create-order');
      expect(marks()).toEqual([true, true]);
    });

    it('does not go in a delivery nor in a store without kitchen', async () => {
      restaurant.isRestaurantMode.and.returnValue(true);
      await open();
      await press('create-order');
      expect(sent().sale['delivery_type']).toBe('home_delivery');
      expect(marks()).toEqual([undefined, undefined]);
      restaurant.isRestaurantMode.and.returnValue(false);
      await press('delivery-pickup');
      await press('create-order');
      expect(sent().sale['delivery_type']).toBe('pickup');
      expect(marks()).toEqual([undefined, undefined]);
    });
  });

  for (const status of ['unavailable', 'no_balance'] as const) {
    it(`reading again with the AI ${status} leaves the whole order as it was`, async () => {
      await open();
      await press('line-candidate', 1);
      inbox.orderDraft.and.returnValue(
        of(draftOf({
          ai_status: status,
          lines: [],
          delivery: { type: null, address: null, city: null, phrase: null },
          payments: [],
        })),
      );
      await press('edit-messages');
      document.querySelector<HTMLInputElement>('[data-testid="chat-order-modal"] input[type="checkbox"]')!.click();
      await settle();
      await press('read-again');
      expect(text('ai-notice')).toContain('quedó como estaba');
      expect(all('chat-order-line').length).toBe(2);
      // 2 × 20000 + 9000 + 6000 of shipping.
      expect(text('order-total')).toContain('55000');
      expect(all('read-again').length).toBe(1);
      await press('create-order');
      // The order may have been completed by hand from the one it could not read.
      expect(sent().message_ids).toEqual([1, 2, 3, 4]);
      expect(sent().agreed_payments).toEqual([{ store_payment_method_id: 7 }]);
      expect(sent().sale['delivery_type']).toBe('home_delivery');
    });
  }

  describe('price tier of the customer', () => {
    const TIERED = { has_multiple_price_tiers: true, enabled_price_tier_ids: [7] };
    const tierModal = () =>
      Array.from(document.querySelectorAll<HTMLButtonElement>('app-pos-customer-tier-modal button'));
    const answer = async (label: string) => {
      tierModal().find((button) => button.textContent?.includes(label))!.click();
      await settle();
    };

    beforeEach(() => {
      Object.assign(catalog[0], TIERED);
      permissions = ['store:products:apply_pricing_tier'];
      tiers = { 5: { id: 7, name: 'Mayorista' } };
    });
    afterEach(() => {
      delete (catalog[0] as Record<string, unknown>)['has_multiple_price_tiers'];
      delete (catalog[0] as Record<string, unknown>)['enabled_price_tier_ids'];
    });

    it('asks, applies it to what accepts it and keeps it after every change', async () => {
      await open();
      await answer('Aplicar a todas');
      expect(all('line-tier').length).toBe(1);
      // 2 × 18000 + 5000 + 6000.
      expect(text('order-total')).toContain('47000');
      await press('line-candidate', 1);
      expect(text('order-total')).toContain('51000');
      inbox.orderDraft.and.returnValue(of(draftOf({ lines: [{ ...draftOf().lines[0], quantity: 3 }, draftOf().lines[1]] })));
      await press('edit-messages');
      document.querySelector<HTMLInputElement>('[data-testid="chat-order-modal"] input[type="checkbox"]')!.click();
      await settle();
      await press('read-again');
      // 3 × 18000 + 9000 + 6000, without asking again.
      expect(text('order-total')).toContain('69000');
      expect(tierModal().some((button) => button.textContent?.includes('Aplicar a todas'))).toBeFalse();
      await press('create-order');
      expect(sent().sale['tiers']).toEqual([7, null]);
    });

    it('«No aplicar» keeps the regular price and the button applies it later', async () => {
      await open();
      await answer('No aplicar');
      expect(text('order-total')).toContain('51000');
      document.querySelector<HTMLButtonElement>('app-pos-customer-tier-button button')!.click();
      await settle();
      expect(text('order-total')).toContain('47000');
      await press('line-tier-remove');
      expect(text('order-total')).toContain('51000');
    });

    it('a tier that is no longer active is said and changes nothing', async () => {
      activeTiers = [];
      await open();
      await answer('Aplicar a todas');
      expect(toast.error).toHaveBeenCalledWith('La tarifa Mayorista ya no está activa');
      expect(text('order-total')).toContain('51000');
    });

    it('a tier that arrives during a reading that fails is offered at the end', async () => {
      tiers = {};
      await open();
      const reading = new Subject<ChatOrderDraft>();
      inbox.orderDraft.and.returnValue(reading);
      await press('edit-messages');
      document.querySelector<HTMLInputElement>('[data-testid="chat-order-modal"] input[type="checkbox"]')!.click();
      await settle();
      tiers = { 6: { id: 7, name: 'Mayorista' } };
      fixture.componentRef.setInput('conversation', { ...conversation, customer: { id: 6 } });
      await press('read-again');
      reading.next(draftOf({ ai_status: 'unavailable', lines: [] }));
      reading.complete();
      await settle();
      await answer('Aplicar a todas');
      expect(text('order-total')).toContain('47000');
    });

    it('without the permission nothing is offered', async () => {
      permissions = [];
      await open();
      expect(document.querySelector('app-pos-customer-tier-button button')).toBeNull();
      expect(text('order-total')).toContain('51000');
    });
  });

  it('a retry whose order already existed sends to the kitchen only what had not gone', async () => {
    restaurant.isRestaurantMode.and.returnValue(true);
    inbox.createOrder.and.returnValue(of({ order_id: 90, order_number: 'ORD90', replayed: true }));
    await open();
    await press('create-order');
    expect(restaurant.fireOrderItems).toHaveBeenCalledOnceWith(90, [500]);
    restaurant.fireOrderItems.calls.reset();
    orderExtra = { inventory_consumed_at_fire: true };
    await press('create-order');
    expect(restaurant.fireOrderItems).not.toHaveBeenCalled();
  });

  it('a chat without customer asks for one before creating', async () => {
    await open({ ...conversation, customer: null });
    expect(text('customer-missing')).toContain('Falta el cliente');
    await blocked('Elige o crea el cliente');
  });

  describe('alias instead of a customer (QUI-1513)', () => {
    const noCustomer = { ...conversation, customer: null };
    const step = () =>
      fixture.debugElement.query(By.directive(ShippingStepStub)).componentInstance as ShippingStepStub;
    const write = async (value: string) => {
      const field = all('alias-input')[0] as HTMLInputElement;
      field.value = value;
      field.dispatchEvent(new Event('input'));
      await settle();
    };
    const pickup = () =>
      inbox.orderDraft.and.returnValue(
        of(draftOf({ delivery: { type: null, address: null, city: null, phrase: null } })),
      );

    beforeEach(() => (settings = { pos: { allow_alias_sales: true } }));

    it('the order is saved with the alias and without customer', async () => {
      pickup();
      await open(noCustomer);
      await press('use-alias');
      // The name of the chat is proposed and can be changed.
      expect((all('alias-input')[0] as HTMLInputElement).value).toBe('Ana Ruiz');
      await write('  ');
      await blocked('Escribe el nombre o referencia');
      await write(' Portería torre B ');
      expect(all('create-hint').length).toBe(0);
      await press('create-order');
      expect(sent().sale['customer_alias']).toBe('Portería torre B');
      expect(sent().sale['customer_id']).toBeUndefined();
      expect(sent().sale['delivery_type']).toBe('pickup');
    });

    it('also serves a delivery, with the phone of the chat', async () => {
      await open(noCustomer);
      await blocked('usa un alias');
      await press('use-alias');
      expect(step().customerAlias()).toBe('Ana Ruiz');
      expect(step().address()?.['phone_number']).toBe('+573005551234');
      await press('create-order');
      expect(sent().sale).toEqual(
        jasmine.objectContaining({ customer_alias: 'Ana Ruiz', delivery_type: 'home_delivery' }),
      );
    });

    it('prefills the chat phone when switching to delivery with an alias and no message address', async () => {
      pickup();
      await open(noCustomer);
      await press('use-alias');
      await press('delivery-delivery');
      expect(step().address()?.['phone_number']).toBe('+573005551234');
      expect(step().address()?.['city']).toBe('Cali');
      await blocked('Escribe la dirección');
      step().byHand({ address_line1: 'Carrera 5 #12-30' });
      await settle();
      await press('create-order');
      expect(sent().sale).toEqual(
        jasmine.objectContaining({ customer_alias: 'Ana Ruiz', delivery_type: 'home_delivery' }),
      );
    });

    it('replaces the customer of the chat, who comes back when it is removed', async () => {
      pickup();
      await open();
      await press('use-alias');
      expect(all('order-customer').length).toBe(0);
      await press('remove-alias');
      expect(text('order-customer')).toBe('Ana Ruiz');
      await press('create-order');
      expect(sent().sale['customer_id']).toBe(5);
      expect(sent().sale['customer_alias']).toBeUndefined();
    });

    it('is not offered when the register does not accept it, and says where to turn it on', async () => {
      settings = {};
      await open(noCustomer);
      expect(all('use-alias').length).toBe(0);
      expect(text('alias-off')).toContain('Venta con nombre o referencia');
    });

    it('without customer nor alias it is created when the store accepts it', async () => {
      settings = { pos: { allow_anonymous_sales: true } };
      pickup();
      await open(noCustomer);
      await press('create-order');
      expect(sent().sale['customer_id']).toBeUndefined();
      expect(sent().sale['customer_alias']).toBeUndefined();
    });
  });

  describe('what is missing of the delivery (QUI-1513)', () => {
    const step = () =>
      fixture.debugElement.query(By.directive(ShippingStepStub)).componentInstance as ShippingStepStub;
    const say = (delivery: Partial<ChatOrderDraft['delivery']>) =>
      inbox.orderDraft.and.returnValue(of(draftOf({ delivery: { ...draftOf().delivery, ...delivery } })));

    it('asks for the address, and picking up in the store does not', async () => {
      say({ address: null });
      await open();
      await blocked('Escribe la dirección');
      expect(step().showAddressErrors()).toBeFalse();
      await press('create-hint');
      expect(step().showAddressErrors()).toBeTrue();
      await press('delivery-pickup');
      expect(all('create-hint').length).toBe(0);
      await press('create-order');
      expect(sent().sale['delivery_type']).toBe('pickup');
    });

    it('asks for the department and the city when the store delivers to several', async () => {
      ShippingStepStub.only = null;
      await open();
      await blocked('departamento y la ciudad');
      step().byHand({ city: 'Palmira', state_province: 'Valle' });
      await settle();
      await press('create-order');
      expect(inbox.createOrder).toHaveBeenCalledTimes(1);
    });

    it('says when that address has no shipping rate', async () => {
      await open();
      step().quoteFailure.set('no_rate');
      await settle();
      await blocked('No hay tarifa de envío');
    });

    it('asks for the recipient phone when the delivery address has none', async () => {
      phone = '';
      await open();
      await blocked('teléfono de quien recibe');
      step().byHand({ phone_number: '3001234567' });
      await settle();
      await press('create-order');
      expect(inbox.createOrder).toHaveBeenCalledTimes(1);
    });

    it('shipping methods that fail to load can be retried', async () => {
      shippingMethods.and.returnValue(throwError(() => new Error('offline')));
      await open();
      expect(text('shipping-methods-failed')).toContain('No se pudieron cargar los métodos de domicilio');
      await blocked('No se pudieron cargar los métodos de domicilio');
      shippingMethods.and.returnValue(of([{ id: 4, name: 'Domicilio', type: 'own_fleet', is_active: true }]));
      await press('shipping-methods-failed');
      expect(all('shipping-methods-failed').length).toBe(0);
      await press('create-order');
      expect(inbox.createOrder).toHaveBeenCalledTimes(1);
    });
  });

  it('the summary lists the products with their quantity and the shipping (QUI-1513)', async () => {
    await open();
    const items = all('summary-item').map((el) => el.textContent?.replace(/\s+/g, ' ').trim());
    expect(items.sort()).toEqual(['Coca-Cola 400 x1', 'Hamburguesa x2']);
    expect(text('shipping-total')).toContain('6000');
    expect(text('order-total-mobile')).toContain('51000');
  });

  describe('the customer arrives after the address', () => {
    const step = () =>
      fixture.debugElement.query(By.directive(ShippingStepStub)).componentInstance as ShippingStepStub;
    const linkCustomer = async () => {
      fixture.componentRef.setInput('conversation', conversation);
      await settle();
      expect(text('order-customer')).toBe('Ana Ruiz');
    };
    const SAVED = [{ id: 9, address_line1: 'Calle 10 # 5-20', city: 'Cali' }];

    beforeEach(() => open({ ...conversation, customer: null }));

    for (const saved of [[], SAVED]) {
      it(`keeps the corrected address (${saved.length} saved)`, async () => {
        addresses = saved;
        step().byHand({ address_line2: 'Apto 301', latitude: 3.4, longitude: -76.5, pin_confirmed: true });
        await settle();
        await linkCustomer();
        expect(step().address()).toEqual(
          jasmine.objectContaining({
            address_line1: 'calle 10 #5-20', address_line2: 'Apto 301', latitude: 3.4, longitude: -76.5, phone_number: '300',
          }),
        );
        await press('create-order');
        expect(sent().sale['customer_id']).toBe(5);
      });
    }

    it('without corrections it uses the saved one that is the same', async () => {
      addresses = SAVED;
      await linkCustomer();
      expect(step().address()?.['id']).toBe(9);
    });
  });

  describe('the address the person made by hand', () => {
    const step = () =>
      fixture.debugElement.query(By.directive(ShippingStepStub)).componentInstance as ShippingStepStub;
    const say = (address: string | null) =>
      inbox.orderDraft.and.returnValue(of(draftOf({ delivery: { ...draftOf().delivery, address } })));
    const readAgain = async () => {
      await press('edit-messages');
      document.querySelector<HTMLInputElement>('[data-testid="chat-order-modal"] input[type="checkbox"]')!.click();
      await settle();
      await press('read-again');
    };
    const TYPED: Record<string, unknown> = { address_line1: 'Carrera 8 #12-40', address_line2: 'Apto 5', city: 'Cali', state_province: 'Valle', phone_number: '300', latitude: 3.4, longitude: -76.5 };

    for (const [how, address] of [['typed', TYPED], ['saved and tapped', { ...TYPED, id: 9 }]] as Array<[string, Record<string, unknown>]>) {
      it(`${how} before any message had one stays, and the new one is offered`, async () => {
        say(null);
        await open();
        step().byHand(address);
        await settle();
        say('calle 10 #5-20');
        await readAgain();
        expect(step().address()).toEqual(jasmine.objectContaining(address));
        expect(text('offered-address')).toContain('calle 10 #5-20');
        await press('create-order');
        expect(inbox.createOrder).toHaveBeenCalledTimes(1);
        await press('use-message-address');
        expect(step().address()?.['address_line1']).toBe('calle 10 #5-20');
        expect(all('offered-address').length).toBe(0);
      });
    }

    it('with only the apartment and the pin corrected survives a different reading', async () => {
      await open();
      const fix = { address_line2: 'Apto 301', latitude: 3.4, longitude: -76.5, pin_confirmed: true };
      step().byHand(fix);
      await settle();
      expect(all('offered-address').length).toBe(0);
      say('calle 10 # 5-20 barrio Granada');
      await readAgain();
      expect(step().address()).toEqual(jasmine.objectContaining({ address_line1: 'calle 10 #5-20', ...fix }));
    });

    it('without changes of the person the new reading replaces it', async () => {
      await open();
      say('carrera 1 #2-3');
      await readAgain();
      expect(step().address()?.['address_line1']).toBe('carrera 1 #2-3');
    });

    it('goes with the order to another customer, with the phone of that one', async () => {
      await open();
      step().byHand({ address_line2: 'Apto 301', phone_number: '300' });
      await settle();
      addresses = [{ id: 12, address_line1: 'Otra casa', city: 'Cali' }];
      phone = '311';
      fixture.componentRef.setInput('conversation', { ...conversation, customer: { id: 6 } });
      await settle();
      expect(step().address()).toEqual(
        jasmine.objectContaining({ address_line1: 'calle 10 #5-20', address_line2: 'Apto 301', phone_number: '311' }),
      );
    });

    it('a saved one of the customer before never passes to another', async () => {
      say(null);
      await open();
      step().byHand({ ...TYPED, id: 9 });
      await settle();
      addresses = [{ id: 12, address_line1: 'Otra casa', city: 'Cali' }];
      fixture.componentRef.setInput('conversation', { ...conversation, customer: { id: 6 } });
      await settle();
      expect(step().address()?.['id']).toBe(12);
    });

    it('typing a note does not ask for the shipping again; another product does', async () => {
      await open();
      const before = step().carts;
      const note = document.querySelector<HTMLInputElement>('#chat-order-note > app-input input')!;
      note.value = 'tocar el timbre';
      note.dispatchEvent(new Event('input'));
      await settle();
      expect((fixture.componentInstance as unknown as { orderNote(): string }).orderNote()).toBe('tocar el timbre');
      expect(step().carts).toBe(before);
      await press('line-candidate', 1);
      expect(step().carts).toBeGreaterThan(before);
    });
  });

  it('promotions that do not load are said and can be tried again', async () => {
    promotions.and.returnValue(throwError(() => new Error('caído')));
    await open();
    expect(text('promotions-failed')).toContain('No se cargaron las promociones');
    promotions.and.returnValue(of({ data: [] }));
    await press('promotions-failed');
    expect(all('promotions-failed').length).toBe(0);
  });

  it('equal products whose notes together are too long say it before creating', async () => {
    const [burger] = draftOf().lines;
    inbox.orderDraft.and.returnValue(
      of(draftOf({ lines: ['a', 'b', 'c'].map((letter) => ({ ...burger, key: letter, note: letter.repeat(200) })) })),
    );
    await open();
    expect(text('line-issue')).toContain('500 caracteres');
    await press('create-order');
    expect(inbox.createOrder).not.toHaveBeenCalled();
  });

  it('a retry with changes says that the order made before does not have them', async () => {
    await open();
    inbox.createOrder.and.returnValue(throwError(() => ({ status: 0 })));
    await press('create-order');
    inbox.createOrder.and.returnValue(of({ order_id: 90, order_number: 'ORD90', replayed: true }));
    await press('line-candidate', 1);
    await press('create-order');
    expect(toast.warning).toHaveBeenCalledWith(jasmine.stringContaining('sin tus últimos cambios'));
    expect(toast.success).not.toHaveBeenCalled();
  });

  it('messages that already made an order warn and only continue with a new click', async () => {
    await open();
    inbox.createOrder.and.returnValue(
      throwError(() => ({
        status: 409,
        error: {
          error_code: 'CRM_CHAT_ORDER_002',
          details: { orders: [{ order_id: 70, order_number: 'ORD70' }] },
        },
      })),
    );
    await press('create-order');
    expect(text('duplicate-order')).toContain('ORD70');
    expect(toast.warning).toHaveBeenCalledWith(jasmine.stringContaining('ya generaron una orden'));
    expect(created).toEqual([]);

    inbox.createOrder.and.returnValue(of({ order_id: 91, order_number: 'ORD91', replayed: false }));
    await press('confirm-duplicate');
    expect(sent().confirm_duplicate).toBeTrue();
    expect(created.length).toBe(1);
  });

  describe('add-ons found that do not fit in the line', () => {
    const option = (id: number, name: string) => ({ id, name, price_delta: 0 });
    const SAUCES = {
      id: 1, name: 'Salsas', min_select: 0, max_select: 1, is_required: false, scope: 'per_unit',
      options: [option(5, 'BBQ'), option(6, 'Rosada')],
    };
    const [burger] = draftOf().lines;

    beforeEach(() => {
      settings = { product_options: { enabled: true } };
      const matched_additions = [{ option_id: 5, text: 'bbq' }, { option_id: 6, text: 'rosada' }];
      inbox.orderDraft.and.returnValue(
        of(draftOf({
          lines: [{
            ...burger,
            additions: ['bbq', 'rosada'],
            candidates: [{ ...burger.candidates[0], option_ids: [5, 6], matched_additions }],
          }],
        })),
      );
    });
    const notes = () => (sent().sale['items'] as Array<{ notes?: string }>).map((item) => item.notes);

    it('the one over the limit of the group is said and goes in the note', async () => {
      optionGroups.and.returnValue(of([SAUCES]));
      await open();
      expect(text('line-options')).toContain('BBQ');
      expect(text('line-review-additions')).toContain('rosada');
      expect(text('line-review-additions')).not.toContain('bbq');
      await press('create-order');
      expect(notes()).toEqual(['sin cebolla, rosada']);
    });

    it('all of them when the window has no groups for the product', async () => {
      await open();
      expect(text('line-review-additions')).toContain('bbq, rosada');
      await press('create-order');
      expect(notes()).toEqual(['sin cebolla, bbq, rosada']);
    });

    it('nothing is said when all fit', async () => {
      optionGroups.and.returnValue(of([{ ...SAUCES, max_select: 2 }]));
      await open();
      expect(all('line-review-additions').length).toBe(0);
      await press('create-order');
      expect(notes()).toEqual(['sin cebolla']);
    });
  });

  describe('editing a line already made never loses what was asked', () => {
    const option = (id: number, name: string, price_delta = 0) => ({ id, name, price_delta });
    const EXTRAS = {
      id: 1, name: 'Extras', min_select: 0, max_select: 2, is_required: false, scope: 'per_unit',
      options: [option(5, 'Queso', 3000), option(6, 'Tocineta', 4000), option(7, 'Maíz', 1000)],
    };
    const DONENESS = {
      id: 2, name: 'Término', min_select: 1, max_select: 1, is_required: true, scope: 'per_unit',
      options: [option(8, 'Medio'), option(9, 'Bien asada')],
    };
    const [burger, coke] = draftOf().lines;
    const QUESO = { option_id: 5, text: 'queso' };

    const asking = (...matched_additions: Array<{ option_id: number; text: string }>) =>
      inbox.orderDraft.and.returnValue(
        of(draftOf({
          delivery: { type: null, address: null, city: null, phrase: null },
          lines: [{
            ...burger,
            quantity: 1,
            status: 'doubtful',
            additions: matched_additions.map(({ text: said }) => said),
            candidates: [
              { ...burger.candidates[0], option_ids: matched_additions.map(({ option_id }) => option_id), matched_additions },
              coke.candidates[0],
            ],
          }],
        })),
      );

    beforeEach(() => {
      settings = { product_options: { enabled: true } };
      optionGroups.and.returnValue(of([EXTRAS]));
      asking(QUESO);
    });

    const selector = () => document.querySelector<HTMLElement>('app-pos-option-selector');
    const buttons = () => Array.from(selector()!.querySelectorAll<HTMLButtonElement>('button'));
    const ticked = () =>
      buttons().filter((b) => b.getAttribute('aria-pressed') === 'true').map((b) => b.textContent!.trim().split(/\s+\+/)[0]);
    const tap = async (label: string) => {
      buttons().find((b) => b.textContent!.includes(label))!.click();
      await settle();
    };
    const write = async (name: string, value: string) => {
      const field = selector()!.querySelector<HTMLInputElement>(`input[aria-label="Nota para ${name}"]`)!;
      field.value = value;
      field.dispatchEvent(new Event('input'));
      await settle();
    };
    const noteOf = (name: string) =>
      selector()!.querySelector<HTMLInputElement>(`input[aria-label="Nota para ${name}"]`)?.value;
    const item = () => (sent().sale['items'] as Array<Record<string, unknown>>)[0];

    it('an optional group opens with the add-on of the message and adds another', async () => {
      await open(conversation, true);
      expect(text('order-total')).toContain('23000');
      await press('line-options');
      expect(ticked()).toEqual(['Queso']);
      await tap('Tocineta');
      await tap('Agregar');
      expect(selector()).toBeNull();
      expect(text('line-options')).toContain('Queso, Tocineta');
      expect(text('order-total')).toContain('27000');
      await press('create-order');
      expect(item()['option_ids']).toEqual([5, 6]);
    });

    it('opening and confirming without touching anything leaves the same order', async () => {
      await open(conversation, true);
      await press('line-options');
      await tap('Agregar');
      expect(text('order-total')).toContain('23000');
      await press('create-order');
      expect(item()['option_ids']).toEqual([5]);
      expect(item()['notes']).toBe('sin cebolla');
    });

    it('completing a mandatory group keeps the add-on and says the one that did not fit', async () => {
      optionGroups.and.returnValue(of([{ ...EXTRAS, max_select: 1 }, DONENESS]));
      asking(QUESO, { option_id: 7, text: 'maíz' });
      await open(conversation, true);
      expect(text('line-issue')).toContain('Falta elegir: Término');
      await press('line-options');
      expect(ticked()).toEqual(['Queso']);
      await tap('Medio');
      await tap('Agregar');
      expect(all('line-issue').length).toBe(0);
      expect(text('line-options')).toContain('Queso, Medio');
      expect(text('line-review-additions')).toContain('maíz');
      await press('create-order');
      expect(item()['option_ids']).toEqual([5, 8]);
      expect(item()['notes']).toBe('sin cebolla, maíz');
    });

    it('choosing the one that did not fit answers it', async () => {
      optionGroups.and.returnValue(of([{ ...EXTRAS, max_select: 1 }]));
      asking(QUESO, { option_id: 7, text: 'maíz' });
      await open(conversation, true);
      await press('line-options');
      await tap('Maíz');
      await tap('Agregar');
      expect(all('line-review-additions').length).toBe(0);
      await press('create-order');
      expect(item()['option_ids']).toEqual([7]);
      expect(item()['notes']).toBe('sin cebolla');
    });

    it('the notes of each add-on are there when it opens again', async () => {
      await open(conversation, true);
      await press('line-options');
      await write('Queso', 'aparte');
      await tap('Agregar');
      await press('line-options');
      expect(noteOf('Queso')).toBe('aparte');
      await tap('Tocineta');
      await write('Tocineta', 'crocante');
      await tap('Agregar');
      await press('create-order');
      expect(item()['option_notes']).toEqual([
        { option_id: 5, note: 'aparte' },
        { option_id: 6, note: 'crocante' },
      ]);
    });

    it('a new price of the order does not reset what is being chosen', async () => {
      await open(conversation, true);
      await press('line-options');
      await tap('Tocineta');
      fixture.componentInstance['lines'].update((lines) => lines.map((line) => ({ ...line })));
      await settle();
      expect(ticked()).toEqual(['Queso', 'Tocineta']);
    });

    it('tapping the product it already has only confirms it', async () => {
      await open(conversation, true);
      await press('line-options');
      await tap('Tocineta');
      await write('Tocineta', 'crocante');
      await tap('Agregar');
      expect(text('line-match')).toContain('Revisa');
      await press('line-candidate', 0);
      expect(text('line-match')).toBe('97 %');
      expect(text('order-total')).toContain('27000');
      await press('create-order');
      expect(item()['option_ids']).toEqual([5, 6]);
      expect(item()['option_notes']).toEqual([{ option_id: 6, note: 'crocante' }]);
    });

    it('the same variant again keeps the weight; another one asks for it', async () => {
      await open();
      const window = fixture.componentInstance;
      const measure = { label: '300 g', request: { quantity: 300 } };
      window['lines'].update(([line]) => [{ ...line, variant_id: 21, measure }]);
      const choose = (id: number) => {
        window['variantFor'].set(window['lines']()[0].key);
        window['onVariant']({ id } as unknown as Parameters<(typeof window)['onVariant']>[0]);
        return window['lines']()[0];
      };
      expect([choose(21).measure, choose(21).option_ids]).toEqual([measure, [5]]);
      const other = choose(22);
      expect([other.variant_id, other.measure, other.option_ids]).toEqual([22, null, [5]]);
    });
  });

  it('the window cannot be edited while the order is being created', async () => {
    const answer = new Subject<never>();
    inbox.createOrder.and.returnValue(answer);
    await open();
    const content = all('chat-order-modal')[0];
    expect(content.hasAttribute('inert')).toBeFalse();
    await press('create-order');
    expect(content.hasAttribute('inert')).toBeTrue();
    answer.error({ status: 500 });
    await settle();
    expect(content.hasAttribute('inert')).toBeFalse();
  });

  describe('the data of the product is still loading or failed', () => {
    const CHEESE = {
      id: 2, name: 'Extras', min_select: 0, max_select: 1, is_required: false, scope: 'per_unit',
      options: [{ id: 9, name: 'Queso', price_delta: 3000 }],
    };
    const [burger, coke] = draftOf().lines;

    beforeEach(() => {
      settings = { product_options: { enabled: true } };
      const other = {
        ...coke.candidates[1],
        option_ids: [9],
        matched_additions: [{ option_id: 9, text: 'queso extra' }],
      };
      inbox.orderDraft.and.returnValue(
        of(draftOf({
          lines: [burger, { ...coke, additions: ['queso extra'], candidates: [coke.candidates[0], other] }],
        })),
      );
    });

    it('changing the product waits for its add-ons and then charges them', async () => {
      const pending = new Subject<unknown[]>();
      optionGroups.and.callFake((id: number) => (id === 103 ? pending : of([])));
      await open();
      await press('line-candidate', 1);
      expect(text('line-loading')).toContain('Cargando las opciones');
      expect(all('line-review-additions').length).toBe(0);
      await blocked('Cargando las opciones');

      pending.next([CHEESE]);
      pending.complete();
      await settle();
      expect(all('line-loading').length).toBe(0);
      // 2 × 20000 + (9000 + 3000) + 6000.
      expect(text('order-total')).toContain('58000');
      await press('create-order');
      expect(inbox.createOrder).toHaveBeenCalledTimes(1);
    });

    it('a product by weight waits to know it and then asks for the weight', async () => {
      let answer: (config: unknown) => void = () => undefined;
      saleUnits.resolveFor.and.returnValue(new Promise((resolve) => (answer = resolve)));
      settings = { pos: { scale: { enabled: true } } };
      const [bottle] = catalog.filter((p) => p.id === '103');
      searchProducts.and.callFake(({ ids }: { ids: number[] }) =>
        of({
          products: catalog
            .filter((p) => ids.includes(Number(p.id)))
            .map((p) => (p === bottle ? { ...p, pricing_type: 'weight' } : p)),
        }),
      );
      await open();
      await press('line-candidate', 1);
      await press('create-order');
      expect(inbox.createOrder).not.toHaveBeenCalled();

      answer({ stockUnit: null, unitsPerCapture: 1, priceUnitQuantity: 1 });
      await settle();
      expect(text('line-issue')).toContain('Indica el peso');
      await press('create-order');
      expect(inbox.createOrder).not.toHaveBeenCalled();
    });

    it('add-ons that fail stop the order until «Reintentar»', async () => {
      optionGroups.and.callFake((id: number) => (id === 103 ? throwError(() => new Error('red')) : of([])));
      await open();
      await press('line-candidate', 1);
      expect(text('line-issue')).toContain('No se pudieron cargar las opciones');
      await press('create-order');
      expect(inbox.createOrder).not.toHaveBeenCalled();
      optionGroups.and.returnValue(of([CHEESE]));
      await press('line-retry');
      expect(text('order-total')).toContain('58000');
    });

    it('products that fail are not «no longer on sale» and «Reintentar» brings all of them', async () => {
      searchProducts.and.returnValue(throwError(() => new Error('red')));
      await open();
      expect(all('line-issue').length).toBe(2);
      expect(text('line-issue')).toContain('No se pudo cargar el producto');
      searchProducts.and.returnValue(of({ products: catalog }));
      await press('line-retry');
      expect(all('line-issue').length).toBe(0);
      expect(text('order-total')).toContain('51000');
    });

    it('one that did not come is no longer on sale and has nothing to retry', async () => {
      searchProducts.and.returnValue(of({ products: catalog.slice(1) }));
      await open();
      expect(text('line-issue')).toContain('ya no está a la venta');
      expect(all('line-retry').length).toBe(0);
      expect(register.fetchActiveSession).not.toHaveBeenCalled();
    });

    const type = async (value: string) => {
      const input = document.querySelector<HTMLInputElement>('app-inputsearch input')!;
      input.value = value;
      input.dispatchEvent(new Event('input'));
      await new Promise((resolve) => setTimeout(resolve, 400));
      await settle();
    };

    it('QUI-1535: the search lists from the cheapest, and «Ver más» brings the next page', async () => {
      searchProducts.and.returnValue(of({ products: [] }));
      await open();
      const found = (id: number) => ({ ...catalog[0], id: String(id), name: `Encontrado ${id}` });
      searchProducts.and.returnValue(of({ products: [found(901), found(902)], totalPages: 2 }));
      await type('coca');
      expect(searchProducts.calls.mostRecent().args.slice(0, 2)).toEqual([
        jasmine.objectContaining({ query: 'coca', sort_by: 'price_asc' }),
        1,
      ]);
      expect(all('line-found').length).toBe(2);

      searchProducts.and.returnValue(of({ products: [found(902), found(903)], totalPages: 2 }));
      document.querySelector<HTMLButtonElement>('[data-testid="line-more"] button')!.click();
      await settle();
      expect(searchProducts.calls.mostRecent().args[1]).toBe(2);
      expect(all('line-found').length).toBe(3);
      expect(all('line-more').length).toBe(0);
    });

    describe('store that sells from the warehouse of the register', () => {
      beforeEach(() => {
        stockScope = 'register_location';
        searchProducts.and.returnValue(of({ products: [] }));
      });

      it('without an open register it asks to open it, and «Reintentar» brings the products', async () => {
        await open();
        expect(all('line-issue').length).toBe(2);
        expect(text('line-issue')).toContain(REGISTER_REQUIRED_MESSAGE);
        await blocked(REGISTER_REQUIRED_MESSAGE);

        await type('coca');
        expect(text('line-search-empty')).toContain(REGISTER_REQUIRED_MESSAGE);

        register.activeSession.set({ status: 'open' });
        searchProducts.and.returnValue(of({ products: catalog }));
        await press('line-retry');
        expect(all('line-issue').length).toBe(0);
        expect(text('order-total')).toContain('51000');
      });

      it('with the register open a missing product is still no longer on sale', async () => {
        register.fetchActiveSession.and.returnValue(of({ status: 'open' }));
        await open();
        expect(text('line-issue')).toContain('ya no está a la venta');
        await type('coca');
        expect(text('line-search-empty')).toContain('Ningún producto coincide.');
      });
    });
  });

  it('messages added and not read stop the order until it is made again', async () => {
    await open();
    await press('edit-messages');
    document.querySelector<HTMLInputElement>('[data-testid="chat-order-modal"] input[type="checkbox"]')!.click();
    await settle();
    await blocked('Volver a armar');
    await press('read-again');
    await press('create-order');
    expect(sent().message_ids).toEqual([1, 2, 3, 4]);
  });

  it('an order made before the last changes does not go to the kitchen', async () => {
    restaurant.isRestaurantMode.and.returnValue(true);
    await open();
    await press('delivery-pickup');
    inbox.createOrder.and.returnValue(throwError(() => ({ status: 0 })));
    await press('create-order');
    inbox.createOrder.and.returnValue(of({ order_id: 90, order_number: 'ORD90', replayed: true }));
    await press('line-candidate', 1);
    await press('create-order');
    expect(toast.warning).toHaveBeenCalledWith(jasmine.stringContaining('antes de enviarla a cocina'));
    expect(restaurant.fireOrderItems).not.toHaveBeenCalled();
    expect(created.length).toBe(1);
  });

  it('with «Enviar a cocina al pedir» it says the kitchen may already have that order', async () => {
    settings = { restaurant: { kitchen_auto_fire: { enabled: true } } };
    restaurant.isRestaurantMode.and.returnValue(true);
    await open();
    await press('delivery-pickup');
    inbox.createOrder.and.returnValue(throwError(() => ({ status: 0 })));
    await press('create-order');
    inbox.createOrder.and.returnValue(of({ order_id: 90, order_number: 'ORD90', replayed: true }));
    await press('line-candidate', 1);
    await press('create-order');
    expect(toast.warning).toHaveBeenCalledWith(jasmine.stringContaining('avísale a cocina'));
    expect(toast.warning).not.toHaveBeenCalledWith(jasmine.stringContaining('antes de enviarla'));
    expect(restaurant.fireOrderItems).not.toHaveBeenCalled();
  });

  it('out of hours the order is not made and the window says why', async () => {
    await open();
    const reason = 'El horario de atención es de 08:00 a 18:00. Fuera de horario. Próxima apertura: Hoy 08:00 - 18:00';
    inbox.createOrder.and.returnValue(
      throwError(() => ({ status: 422, error: { error_code: 'CRM_CHAT_ORDER_005', message: reason } })),
    );
    await press('create-order');
    expect(text('out-of-hours')).toContain('la orden no se creó');
    expect(text('out-of-hours')).toContain('Próxima apertura');
    expect(created).toEqual([]);
    inbox.createOrder.and.returnValue(of({ order_id: 90, order_number: 'ORD90', replayed: false }));
    await press('create-order');
    expect(all('out-of-hours').length).toBe(0);
    expect(created.length).toBe(1);
  });

  it('what is new about a line changed by hand is said in it until «Listo»', async () => {
    await open();
    const note = document.querySelector<HTMLInputElement>('app-crm-chat-order-line app-input input')!;
    note.value = 'bien asada';
    note.dispatchEvent(new Event('input'));
    await settle();
    const [burger, coke] = draftOf().lines;
    inbox.orderDraft.and.returnValue(
      of(draftOf({
        lines: [{
          ...burger,
          note: 'sin cebolla, sin tomate',
          additions: ['jalapeño'],
          candidates: [{ ...burger.candidates[0], unmatched_additions: ['jalapeño'] }],
        }, coke],
      })),
    );
    await press('edit-messages');
    document.querySelector<HTMLInputElement>('[data-testid="chat-order-modal"] input[type="checkbox"]')!.click();
    await settle();
    await press('read-again');
    expect(text('line-unapplied')).toContain('ahora pide sin tomate');
    expect(text('line-not-noted')).toContain('no está en tu nota: jalapeño');
    expect(all('line-unmatched').length).toBe(0);
    await press('line-unapplied-done');
    expect(all('line-unapplied').length).toBe(0);
    await press('create-order');
    expect((sent().sale['items'] as Array<{ notes?: string }>)[0].notes).toBe('bien asada');
  });

  it('a note of the order that did not replace the one typed is said', async () => {
    await open();
    const note = document.querySelector<HTMLInputElement>('#chat-order-note > app-input input')!;
    note.value = 'tocar el timbre';
    note.dispatchEvent(new Event('input'));
    await settle();
    expect(all('unused-note').length).toBe(0);
    inbox.orderDraft.and.returnValue(of(draftOf({ order_note: 'es un regalo' })));
    await press('edit-messages');
    document.querySelector<HTMLInputElement>('[data-testid="chat-order-modal"] input[type="checkbox"]')!.click();
    await settle();
    await press('read-again');
    expect(text('unused-note')).toContain('es un regalo');
  });

  it('a part payment is said and saved with its amount, or for the total', async () => {
    inbox.orderDraft.and.returnValue(of(draftOf({ payments: [{ ...draftOf().payments[0], amount: 20000 }] })));
    await open();
    expect(text('payment-partial')).toContain('20000');
    await press('create-order');
    expect(sent().agreed_payments).toEqual([{ store_payment_method_id: 7, amount: 20000 }]);
    await press('payment-whole');
    expect(all('payment-partial').length).toBe(0);
    await press('create-order');
    expect(sent().agreed_payments).toEqual([{ store_payment_method_id: 7 }]);
  });

  it('a split that does not add up is said until it is accepted', async () => {
    const [nequi] = draftOf().payments;
    inbox.orderDraft.and.returnValue(
      of(draftOf({ payments: [{ ...nequi, method: 'Efectivo', amount: 20000, store_payment_method_id: 1 }, { ...nequi, amount: 30000 }] })),
    );
    await open();
    // The order is for 51000: 20000 + 30000 leave 1000 without agreeing.
    expect(text('payment-mismatch')).toMatch(/faltan \D*1000\D/);
    expect(text('payment-mismatch')).toContain('30000');
    expect(text('payment-rest')).toContain('31000');
    await press('payment-take-rest');
    expect(all('payment-mismatch').length).toBe(0);
    await press('create-order');
    expect(sent().agreed_payments).toEqual([
      { store_payment_method_id: 1, amount: 20000 },
      { store_payment_method_id: 7, amount: 31000 },
    ]);
  });

  it('payment methods that do not load are said and can be tried again', async () => {
    methods.and.returnValue(of([{ id: 'cash', type: 'cash', name: 'Efectivo', enabled: true }]));
    await open();
    expect(text('methods-failed')).toContain('sin pago acordado');
    methods.and.returnValue(of(METHODS));
    await press('methods-failed');
    expect(all('methods-failed').length).toBe(0);
    await press('create-order');
    expect(sent().agreed_payments).toEqual([{ store_payment_method_id: 7 }]);
  });

  it('the same street saved in another city is not the address of the message', async () => {
    addresses = [{ id: 9, address_line1: 'Calle 10 # 5-20', city: 'Cali' }];
    const address = () =>
      (fixture.debugElement.query(By.directive(ShippingStepStub)).componentInstance as ShippingStepStub).address();
    const inCity = (city: string | null) =>
      inbox.orderDraft.and.returnValue(of(draftOf({ delivery: { ...draftOf().delivery, city } })));
    ShippingStepStub.only = null;
    inCity('Santiago de Cali');
    await open();
    expect(address()?.['id']).toBe(9);
    // The city said later also counts.
    inCity('Palmira');
    await press('edit-messages');
    document.querySelector<HTMLInputElement>('[data-testid="chat-order-modal"] input[type="checkbox"]')!.click();
    await settle();
    await press('read-again');
    expect(address()).toEqual(jasmine.objectContaining({ address_line1: 'calle 10 #5-20', city: 'Palmira' }));
  });

  it('the products that did not fit are named', async () => {
    inbox.orderDraft.and.returnValue(of(draftOf({ omitted_lines: ['tres jabones', 'dos escobas'] })));
    await open();
    expect(text('omitted-lines')).toContain('tres jabones, dos escobas');
  });

  it('what the AI understood and is not written that way is said', async () => {
    inbox.orderDraft.and.returnValue(of(draftOf({ unconfirmed: ['coca', 'hamburguesa: queso'] })));
    await open();
    expect(text('unconfirmed')).toContain('coca; hamburguesa: queso');
  });

  it('the delivery form keeps a corrected address as the one of this order', async () => {
    await open();
    const step = fixture.debugElement.query(By.directive(ShippingStepStub)).componentInstance as ShippingStepStub;
    expect(step.addressForOrderOnly()).toBeTrue();
  });

  it('voice notes and images are named as not read', async () => {
    inbox.orderDraft.and.returnValue(of(draftOf({ skipped_messages: [{ message_id: 2, types: ['audio'] }] })));
    await open();
    expect(text('skipped-messages')).toContain('Nota de voz');
  });

  it('never reads nor writes the sale open at the register', async () => {
    const keys = () => Object.keys(localStorage).filter((key) => key.toLowerCase().includes('cart'));
    localStorage.setItem(STORAGE, 'venta en curso');
    const before = keys();
    await open();
    await press('line-candidate', 1);
    expect(keys()).toEqual(before);
    expect(localStorage.getItem(STORAGE)).toBe('venta en curso');
    localStorage.removeItem(STORAGE);
  });

  describe('reservations and every datum of the messages (QUI-1516)', () => {
    const step = () =>
      fixture.debugElement.query(By.directive(ShippingStepStub)).componentInstance as ShippingStepStub;
    const reservation = {
      service: 'mesa', product_id: 10, date: '2026-12-25', time: '20:00', people: 4,
      place: null, table_id: null, note: null, phrase: 'una mesa para el viernes a las 8:00 p. m.',
    };
    const service = {
      id: 10, name: 'Reserva de mesa', product_type: 'service', requires_booking: true,
      booking_mode: 'free_booking', service_duration_minutes: 90, product_variants: [],
    };
    const booked: Partial<ChatOrderDraft> = {
      today: '2026-12-23',
      reservation,
      booking_options: { services: [service], tables: [] },
    };
    const nothing = { delivery: { type: null, address: null, city: null, phrase: null }, payments: [] };
    const DONE = { booking_id: 60, booking_number: 'RES60', date: '2026-12-25', start_time: '20:00', replayed: false };
    const read = (extra: Partial<ChatOrderDraft>) => inbox.orderDraft.and.returnValue(of(draftOf(extra)));
    const bookingSent = () => inbox.createBooking.calls.mostRecent().args[1];
    const label = () => text('create-order');
    const change = async (id: string, value: string, event = 'input') => {
      const host = all(id)[0];
      const field = (host.querySelector('input') ?? host) as HTMLInputElement;
      field.value = value;
      field.dispatchEvent(new Event(event));
      await settle();
    };

    beforeEach(() => inbox.createBooking.and.returnValue(of(DONE)));

    it('a table for Friday at 8 for 4: proposes only the reservation and creates it', async () => {
      read({ ...booked, ...nothing, lines: [] });
      await open();
      expect(label()).toBe('Crear reserva');
      expect(text('booking-phrase')).toContain('una mesa para el viernes');
      expect(document.getElementById('chat-order-products')!.classList).toContain('is-hidden');
      expect(inbox.createBooking).not.toHaveBeenCalled();
      await press('create-order');
      expect(inbox.createBooking.calls.mostRecent().args[0]).toBe(3);
      expect(bookingSent()).toEqual(
        jasmine.objectContaining({
          message_ids: [1, 2, 3], customer_id: 5, product_id: 10, date: '2026-12-25', start_time: '20:00', people: 4,
        }),
      );
      expect(inbox.createOrder).not.toHaveBeenCalled();
      expect(created).toEqual([DONE]);
    });

    it('is created with what the person corrected', async () => {
      read({ ...booked, ...nothing, lines: [] });
      await open();
      await change('booking-date', '2026-12-26');
      await change('booking-time', '19:30');
      await change('booking-people', '6');
      await press('create-order');
      expect(bookingSent()).toEqual(
        jasmine.objectContaining({ date: '2026-12-26', start_time: '19:30', people: 6 }),
      );
    });

    it('with an order and a reservation creates both, or the one chosen', async () => {
      read({ ...booked, ...nothing });
      await open();
      expect(label()).toBe('Crear orden y reserva');
      await press('target-order');
      expect(label()).toBe('Crear orden');
      expect(all('booking-phrase').length).toBe(0);
      await press('target-both');
      await press('create-order');
      expect(inbox.createBooking).toHaveBeenCalledTimes(1);
      expect(inbox.createOrder).toHaveBeenCalledTimes(1);
      expect(created.length).toBe(1);
    });

    it('if the order fails, the reservation is not created again', async () => {
      read({ ...booked, ...nothing });
      inbox.createOrder.and.returnValue(throwError(() => ({ status: 500 })));
      await open();
      await press('create-order');
      expect(text('booking-done')).toContain('RES60');
      expect(label()).toBe('Crear orden');
      expect(created).toEqual([]);
      inbox.createOrder.and.returnValue(of({ order_id: 90, order_number: 'ORD90', replayed: false }));
      await press('create-order');
      expect(inbox.createBooking).toHaveBeenCalledTimes(1);
      expect(created.length).toBe(1);
    });

    it('if the reservation fails, the order is not created', async () => {
      read({ ...booked, ...nothing });
      inbox.createBooking.and.returnValue(throwError(() => ({ status: 409 })));
      await open();
      await press('create-order');
      expect(toast.error).toHaveBeenCalled();
      expect(inbox.createOrder).not.toHaveBeenCalled();
      expect(label()).toBe('Crear orden y reserva');
    });

    const SIMILAR = { booking_id: 50, booking_number: 'RES50', date: '2026-12-25', start_time: '20:00' };

    it('a similar reservation is said, never given as created, and another one can be made', async () => {
      read({ ...booked, ...nothing });
      inbox.createBooking.and.returnValue(
        throwError(() => ({
          status: 409,
          error: { error_code: 'CRM_CHAT_BOOKING_002', message: 'x', details: { bookings: [SIMILAR] } },
        })),
      );
      await open();
      await change('booking-people', '8');
      expect(all('similar-booking').length).toBe(0);
      await press('create-order');
      expect(text('similar-booking')).toContain('RES50');
      expect(toast.success).not.toHaveBeenCalled();
      expect(inbox.createOrder).not.toHaveBeenCalled();
      expect(created).toEqual([]);
      inbox.createBooking.and.returnValue(of(DONE));
      await press('confirm-similar-booking');
      expect(bookingSent()).toEqual(jasmine.objectContaining({ people: 8, confirm_duplicate: true }));
      expect(sent().confirm_duplicate).toBeUndefined();
      expect(created.length).toBe(1);
    });

    it('says before creating that the conversation already has a reservation', async () => {
      read({ ...booked, ...nothing, lines: [], existing_bookings: [SIMILAR] });
      await open();
      expect(text('similar-booking')).toContain('RES50');
      expect(all('confirm-similar-booking').length).toBe(0);
    });

    it('a retry warns when the people, the table or the note changed after the lost answer', async () => {
      read({ ...booked, ...nothing, lines: [] });
      inbox.createBooking.and.returnValue(throwError(() => ({ status: 0 })));
      await open();
      await press('create-order');
      await change('booking-people', '8');
      inbox.createBooking.and.returnValue(of({ ...DONE, replayed: true }));
      await press('create-order');
      expect(toast.warning.calls.mostRecent().args[0]).toContain('sin tus últimos cambios');
      expect(toast.success).not.toHaveBeenCalled();
    });

    it('a reservation alone keeps the payment and the note of the messages, and says it', async () => {
      read({ ...booked, ...nothing, lines: [], payments: draftOf().payments, order_note: 'sin timbre' });
      await open();
      expect(text('booking-extras')).toContain('Pago acordado: Nequi · sin timbre');
      await press('create-order');
      expect(bookingSent().notes).toBe('Pago acordado: Nequi · sin timbre');
    });

    it('a reservation alone keeps the address of the messages and says it makes its own order', async () => {
      read({
        ...booked, ...nothing, lines: [],
        delivery: { type: 'delivery', address: 'Cra 5 #10-20', city: 'Cali', phrase: 'a domicilio' },
      });
      await open();
      expect(text('booking-own-order')).toBe('La reserva genera su propia orden por el servicio.');
      expect(text('booking-extras')).toContain('Dirección: Cra 5 #10-20, Cali');
      await press('create-order');
      expect(bookingSent().notes).toBe('Dirección: Cra 5 #10-20, Cali');
    });

    it('does not create a reservation at an hour without a free professional', async () => {
      const cut = { ...service, booking_mode: 'provider_required', needs_provider: true };
      read({ ...booked, ...nothing, lines: [], booking_options: { services: [cut], tables: [] } });
      await open();
      expect(all('create-order')[0].hasAttribute('disabled')).toBeTrue();
      expect(text('create-hint')).toContain('Ningún profesional está libre');
      await press('create-order');
      expect(inbox.createBooking).not.toHaveBeenCalled();
    });

    it('nobody said how to pay: the default method is not written as agreed', async () => {
      read({ ...booked, ...nothing, lines: [] });
      await open();
      expect(all('booking-extras').length).toBe(0);
      await press('create-order');
      expect(bookingSent().notes).toBeUndefined();
    });

    it('needs a registered customer, also when the store accepts an alias', async () => {
      settings = { pos: { allow_alias_sales: true, allow_anonymous_sales: true } };
      read({ ...booked, ...nothing, lines: [] });
      await open({ ...conversation, customer: null });
      expect(all('use-alias').length).toBe(0);
      expect(text('create-hint')).toContain('La reserva necesita un cliente');
    });

    it('says why a reservation cannot be created, and offers none without services', async () => {
      read({ ...booked, booking_options: { services: [], tables: [] } });
      await open();
      expect(text('booking-unavailable')).toContain('no tiene servicios');
      expect(all('target-booking').length).toBe(0);
      expect(label()).toBe('Crear orden');
    });

    it('the phone of the message goes in the delivery, with its phrase, and is corrected there', async () => {
      read({
        customer: { ...draftOf().customer, phone: '311 000 0000', phone_phrase: 'llámame al 311 000 0000' },
      });
      await open();
      expect((all('contact-phone')[0] as HTMLInputElement).value).toBe('311 000 0000');
      expect(text('phone-phrase')).toContain('llámame al');
      expect(step().address()?.['phone_number']).toBe('311 000 0000');
      await change('contact-phone', '312 000 0000', 'change');
      expect(step().address()?.['phone_number']).toBe('312 000 0000');
      expect(all('phone-note').length).toBe(0);
      expect(inbox.orderDraft).toHaveBeenCalledTimes(1);
    });

    it('without delivery the phone of the message is written in the note of the order', async () => {
      read({ ...nothing, customer: { ...draftOf().customer, phone: '311 000 0000' }, order_note: 'sin timbre', order_note_phrase: 'no timbren' });
      await open();
      expect(text('phone-note')).toContain('en la nota');
      expect(text('note-phrase')).toBe('«no timbren»');
      await press('create-order');
      expect(sent().sale['notes']).toBe('sin timbre\nTeléfono de contacto: 311 000 0000');
    });

    it('the name of the message is the alias when there is no customer', async () => {
      settings = { pos: { allow_alias_sales: true } };
      read({ ...nothing, customer: { ...draftOf().customer, name: 'Portería' } });
      await open({ ...conversation, customer: null });
      expect((all('alias-input')[0] as HTMLInputElement).value).toBe('Portería');
      await press('create-order');
      expect(sent().sale['customer_alias']).toBe('Portería');
    });

    it('an alias corrected or removed stays that way after «Volver a armar»', async () => {
      settings = { pos: { allow_alias_sales: true } };
      read({ ...nothing, customer: { ...draftOf().customer, name: 'Portería' } });
      await open({ ...conversation, customer: null });
      const again = async () => {
        await (fixture.componentInstance as unknown as { read(): Promise<void> }).read();
        await settle();
      };
      await change('alias-input', 'Portería torre B');
      await again();
      expect((all('alias-input')[0] as HTMLInputElement).value).toBe('Portería torre B');
      await press('remove-alias');
      await again();
      expect(all('alias-input').length).toBe(0);
    });
  });
});
