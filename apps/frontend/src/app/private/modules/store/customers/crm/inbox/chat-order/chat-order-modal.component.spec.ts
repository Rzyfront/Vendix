import {
  CUSTOM_ELEMENTS_SCHEMA,
  Component,
  computed,
  input,
  provideZonelessChangeDetection,
  signal,
} from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { provideRouter } from '@angular/router';
import { of, throwError } from 'rxjs';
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
import { PosCustomerService } from '../../../../pos/services/pos-customer.service';
import { PosPaymentService } from '../../../../pos/services/pos-payment.service';
import { PosProductOptionsService } from '../../../../pos/services/pos-product-options.service';
import { PosProductService } from '../../../../pos/services/pos-product.service';
import { PosRestaurantIntegrationService } from '../../../../pos/services/pos-restaurant-integration.service';
import { PosSaleUnitService } from '../../../../pos/services/pos-sale-unit.service';
import { PosScaleService } from '../../../../pos/services/pos-scale.service';
import { PosShippingService } from '../../../../pos/services/pos-shipping.service';
import { PosStationBookingService } from '../../../../pos/services/pos-station-booking.service';
import { StoreOrdersService } from '../../../../orders/services/store-orders.service';
import { KitchenTicketPrintService } from '../../../../restaurant-ops/kds/services/kitchen-ticket-print.service';
import { CustomerModalComponent } from '../../../components/customer-modal/customer-modal.component';
import { CustomersService } from '../../../services/customers.service';
import { ContactMatchModalComponent } from '../components/contact-match-modal.component';
import type { CrmConversation, CrmMessage } from '../crm-inbox.interface';
import { CrmInboxService } from '../crm-inbox.service';
import { ChatOrderModalComponent } from './chat-order-modal.component';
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
  readonly methodsLoaded = signal(true);
  /** The only municipality the store delivers to, when there is one. */
  static only: Record<string, unknown> | null = null;
  readonly addressScope = signal({
    single_municipality: ShippingStepStub.only,
    postal_code_relevant: false,
  });
  readonly selectedShippingMethod = computed(() => ({ id: this.initialMethodId() }));
  readonly address = signal<Record<string, unknown> | null>(null);
  readonly shippingCost = computed(() => (this.address() ? 6000 : 0));
  readonly quoteResolving = signal(false);
  readonly canConfirm = computed(() => !!this.address()?.['city']);
  readonly showAddressErrors = signal(false);
  readonly clientDeliveryDetails = signal(null);
  readonly flashValidation = jasmine.createSpy('flashValidation');
  prefillTypedAddress(address: Record<string, unknown>): void {
    this.address.set(address);
  }
  selectSavedAddress(id: number): void {
    this.address.set({ id, address_line1: 'Guardada', city: 'Cali' });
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
  unmatched_additions: [],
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
  let restaurant: { isRestaurantMode: jasmine.Spy; fireOrderItems: jasmine.Spy };
  let created: unknown[];
  let settings: Record<string, unknown>;
  const catalog = [
    product(101, 'Hamburguesa', 20000, { product_type: 'prepared', track_inventory: false }),
    product(102, 'Coca-Cola 400', 5000),
    product(103, 'Coca-Cola 1.5 L', 9000),
  ];
  const STORAGE = 'vendix_pos_cart_1';

  beforeEach(() => {
    ShippingStepStub.only = CALI;
    settings = {};
    inbox = jasmine.createSpyObj('CrmInboxService', ['orderDraft', 'createOrder', 'createCustomer', 'linkCustomer']);
    inbox.orderDraft.and.returnValue(of(draftOf()));
    inbox.createOrder.and.returnValue(of({ order_id: 90, order_number: 'ORD90', replayed: false }));
    toast = jasmine.createSpyObj('ToastService', ['success', 'error', 'warning', 'info', 'show']);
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

  async function open(chat: CrmConversation = conversation): Promise<void> {
    TestBed.configureTestingModule({
      imports: [ChatOrderModalComponent],
      providers: [
        provideZonelessChangeDetection(),
        provideRouter([]),
        { provide: CrmInboxService, useValue: inbox },
        { provide: ToastService, useValue: toast },
        { provide: StoreContextService, useValue: { getUserId: () => 8 } },
        { provide: AuthFacade, useValue: { userStore: () => ({ id: 1 }), hasPermission: () => false, isOwner: () => false } },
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
          },
        },
        {
          provide: PosProductService,
          useValue: {
            searchProducts: ({ ids }: { ids?: number[] }) =>
              of({ products: catalog.filter((p) => !ids || ids.includes(Number(p.id))) }),
          },
        },
        { provide: PosApiService, useValue: { getActivePromotions: () => of({ data: [] }) } },
        {
          provide: PosSaleUnitService,
          useValue: {
            configFor: () => ({ stockUnit: null, unitsPerCapture: 1, priceUnitQuantity: 1 }),
            saleUnitsFor: () => [],
          },
        },
        { provide: PosScaleService, useValue: {} },
        { provide: PosProductOptionsService, useValue: { getGroupsForProduct: () => of([]) } },
        {
          provide: PosPaymentService,
          useValue: {
            buildDraftPayload: (state: ReturnType<PosCartService['cartState']>, _user: number, _alias: undefined, shipping: { deliveryType: string } | null) => ({
              customer_id: state.customer?.id,
              items: state.items.map((i) => ({ product_id: Number(i.product.id), quantity: i.quantity, notes: i.notes })),
              ...(shipping ? { delivery_type: shipping.deliveryType } : {}),
            }),
          },
        },
        {
          provide: PaymentMethodsCatalogService,
          useValue: {
            getEnabledMethods: () =>
              of([
                { id: '1', type: 'cash', name: 'Efectivo', enabled: true },
                { id: '7', type: 'bank_transfer', name: 'Nequi', enabled: true },
              ]),
          },
        },
        {
          provide: PosShippingService,
          useValue: { getShippingMethods: () => of([{ id: 4, name: 'Domicilio', type: 'own_fleet', is_active: true }]) },
        },
        {
          provide: PosCustomerService,
          useValue: { fetchCustomerById: (id: number) => of({ id, first_name: 'Ana', last_name: 'Ruiz', phone: '300', addresses: [] }) },
        },
        { provide: CustomersService, useValue: {} },
        { provide: PosRestaurantIntegrationService, useValue: restaurant },
        {
          provide: StoreOrdersService,
          useValue: {
            getOrderById: () =>
              of({
                order_items: [
                  { id: 500, product_id: 101, product_type: 'prepared' },
                  { id: 501, product_id: 102, product_type: 'physical' },
                ],
              }),
          },
        },
        { provide: KitchenTicketPrintService, useValue: { printAfterFire: jasmine.createSpy() } },
        PriceResolverService,
        { provide: PriceTierCacheService, useValue: {} },
        { provide: WithholdingTaxService, useValue: { previewWithholding: () => of({ lines: [], total_withholding: 0 }) } },
        { provide: PosStationBookingService, useValue: {} },
      ],
    });
    TestBed.overrideComponent(ChatOrderModalComponent, {
      remove: {
        imports: [
          PosShippingStepComponent,
          PosCustomerSelectorComponent,
          PosOptionSelectorComponent,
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
  const sent = () => inbox.createOrder.calls.mostRecent().args[1] as CreateChatOrderRequest;

  it('three messages open the whole order and one click creates it', async () => {
    await open();
    expect(inbox.orderDraft).toHaveBeenCalledOnceWith(3, [1, 2, 3]);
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
    expect(inbox.orderDraft.calls.mostRecent().args).toEqual([3, [1, 2, 3, 4]]);
    // 3 × 20000 + 9000 (chosen by hand) + 6000.
    expect(text('order-total')).toContain('75000');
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

  it('a chat without customer asks for one before creating', async () => {
    await open({ ...conversation, customer: null });
    expect(text('customer-missing')).toContain('Falta el cliente');
    await press('create-order');
    expect(inbox.createOrder).not.toHaveBeenCalled();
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
    expect(created).toEqual([]);

    inbox.createOrder.and.returnValue(of({ order_id: 91, order_number: 'ORD91', replayed: false }));
    await press('confirm-duplicate');
    expect(sent().confirm_duplicate).toBeTrue();
    expect(created.length).toBe(1);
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
});
