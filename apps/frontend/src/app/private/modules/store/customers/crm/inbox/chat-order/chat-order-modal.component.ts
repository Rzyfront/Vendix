import { NgTemplateOutlet } from '@angular/common';
import {
  Component,
  DestroyRef,
  Injector,
  OnInit,
  afterNextRender,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import { FormsModule } from '@angular/forms';
import { RouterLink } from '@angular/router';
import { firstValueFrom } from 'rxjs';
import {
  ButtonComponent,
  IconComponent,
  InputComponent,
  ModalComponent,
  SelectorComponent,
  SelectorOption,
  ToastService,
} from '../../../../../../../shared/components';
import type { AddressPayload } from '../../../../../../../shared/components';
import { CurrencyFormatService, CurrencyPipe } from '../../../../../../../shared/pipes/currency/currency.pipe';
import { PaymentMethodsCatalogService } from '../../../../../../../shared/services/payment-methods-catalog.service';
import type { PaymentMethod } from '../../../../../../../shared/models/payment-method.model';
import { customerDisplayName } from '../../../../../../../shared/utils/customer-display-name.util';
import { parseApiError } from '../../../../../../../core/utils/parse-api-error';
import { formatStockWarningSummary } from '../../../../../../../core/utils/stock-shortage.util';
import { StoreContextService } from '../../../../../../../core/services/store-context.service';
import { AuthFacade } from '../../../../../../../core/store/auth/auth.facade';
import { StoreSettingsFacade } from '../../../../../../../core/store/store-settings/store-settings.facade';
import { PosCustomerTierButtonComponent } from '../../../../pos/components/pos-customer-tier-button.component';
import { PosCustomerTierModalComponent } from '../../../../pos/components/pos-customer-tier-modal.component';
import { PosCustomerSelectorComponent } from '../../../../pos/components/pos-customer-selector/pos-customer-selector.component';
import { PosOptionSelectorComponent } from '../../../../pos/components/pos-option-selector/pos-option-selector.component';
import { PosVariantSelectorComponent } from '../../../../pos/components/pos-variant-selector/pos-variant-selector.component';
import { PosShippingStepComponent } from '../../../../pos/components/pos-checkout-shell/steps/pos-shipping-step.component';
import type { CartItem, CartState } from '../../../../pos/models/cart.model';
import type { PosCustomer } from '../../../../pos/models/customer.model';
import type { PosShippingMethod } from '../../../../pos/models/shipping.model';
import { POS_CART_ISOLATED, PosCartService } from '../../../../pos/services/pos-cart.service';
import { PosCustomerService } from '../../../../pos/services/pos-customer.service';
import { PosPaymentService } from '../../../../pos/services/pos-payment.service';
import type { PosOptionSelection } from '../../../../pos/services/pos-product-options.service';
import type { PosProductVariant } from '../../../../pos/services/pos-product.service';
import { PosRestaurantIntegrationService } from '../../../../pos/services/pos-restaurant-integration.service';
import { PosShippingService } from '../../../../pos/services/pos-shipping.service';
import {
  CustomerTierPrompt,
  CustomerTierRef,
  customerTierPrompt,
  followUpRestorePrompt,
} from '../../../../pos/utils/customer-tier-prompt.util';
import { formatSaleQuantity, isSaleUnitLine } from '../../../../pos/utils/line-units.util';
import type { PriceTier } from '../../../../price-tiers/interfaces';
import { StoreOrdersService } from '../../../../orders/services/store-orders.service';
import { KitchenTicketPrintService } from '../../../../restaurant-ops/kds/services/kitchen-ticket-print.service';
import { CustomerModalComponent } from '../../../components/customer-modal/customer-modal.component';
import type { CreateCustomerRequest } from '../../../models/customer.model';
import { CustomersService } from '../../../services/customers.service';
import { translateCustomerError } from '../../../utils/customer-error.translator';
import { ContactMatchModalComponent } from '../components/contact-match-modal.component';
import type { CrmContactMatch, CrmConversation, CrmMessage } from '../crm-inbox.interface';
import { CrmInboxService } from '../crm-inbox.service';
import {
  contactNoun,
  contactPrefill,
  newClientRequestId,
  newCustomerAddress,
  splitProfileName,
  timeLabel,
} from '../crm-inbox.utils';
import { ChatOrderBookingComponent } from './chat-order-booking.component';
import {
  ChatBookingForm,
  ChatOrderTarget,
  bookingIssue,
  bookingPhrases,
  bookingRequest,
  bookingWhen,
  emptyBooking,
  readBooking,
} from './chat-order-booking.utils';
import { ChatOrderCartService, ChatOrderPricedLine } from './chat-order-cart.service';
import { ChatOrderLineComponent } from './chat-order-line.component';
import {
  ChatOrderLine,
  ChatOrderPaymentRow,
  manualLine,
  mergeLines,
  partialAmount,
  paymentAmounts,
  paymentsIssue,
  returnedLines,
  stillPending,
  touch,
  withProduct,
} from './chat-order-lines.utils';
import { ChatOrderPaymentsComponent } from './chat-order-payments.component';
import type {
  ChatBookingRef,
  ChatOrderAiStatus,
  ChatOrderDraft,
  ChatOrderRef,
  CreateChatBookingResult,
  CreateChatOrderResult,
} from './chat-order.interface';
import {
  MAX_ORDER_MESSAGES,
  type OrderSources,
  canChooseForOrder,
  isInternalNote,
  mediaLabel,
  mediaOf,
  sameSources,
} from './chat-order-messages.utils';

const ALREADY_EXISTS = 'CRM_INBOX_007';
const DUPLICATE_ORDER = 'CRM_CHAT_ORDER_002';
const SIMILAR_BOOKING = 'CRM_CHAT_BOOKING_002';
const OUT_OF_HOURS = 'CRM_CHAT_ORDER_005';
/** Same limit as the alias of the register. */
const MAX_ALIAS = 100;
const MAX_NOTE = 500;
/** Room left in the note for «Teléfono de contacto». */
const PHONE_NOTE = 60;

type DeliveryMode = 'pickup' | 'delivery';
/** Blocks of the window; each one is `#chat-order-<section>` on screen. */
type OrderSection = 'messages' | 'booking' | 'products' | 'customer' | 'delivery' | 'payment';

/**
 * QUI-1312 · Order proposed from the messages the person selected. The reading
 * only proposes: every price, tax, promotion, shipping cost and stock rule
 * comes from the POS services, and nothing is created until «Crear orden».
 *
 * Lives while it is open: the thread creates it again for every selection.
 */
@Component({
  selector: 'app-crm-chat-order-modal',
  standalone: true,
  imports: [
    NgTemplateOutlet,
    FormsModule,
    RouterLink,
    ButtonComponent,
    IconComponent,
    InputComponent,
    ModalComponent,
    SelectorComponent,
    CurrencyPipe,
    ChatOrderBookingComponent,
    ChatOrderLineComponent,
    ChatOrderPaymentsComponent,
    ContactMatchModalComponent,
    CustomerModalComponent,
    PosCustomerSelectorComponent,
    PosCustomerTierButtonComponent,
    PosCustomerTierModalComponent,
    PosOptionSelectorComponent,
    PosVariantSelectorComponent,
    PosShippingStepComponent,
  ],
  providers: [
    { provide: POS_CART_ISOLATED, useValue: true },
    PosCartService,
    ChatOrderCartService,
  ],
  templateUrl: './chat-order-modal.component.html',
  styleUrl: './chat-order-modal.component.scss',
})
export class ChatOrderModalComponent implements OnInit {
  private readonly inbox = inject(CrmInboxService);
  protected readonly cart = inject(ChatOrderCartService);
  private readonly payments = inject(PosPaymentService);
  private readonly paymentCatalog = inject(PaymentMethodsCatalogService);
  private readonly shipping = inject(PosShippingService);
  private readonly posCustomers = inject(PosCustomerService);
  private readonly customers = inject(CustomersService);
  private readonly storeContext = inject(StoreContextService);
  private readonly settings = inject(StoreSettingsFacade);
  private readonly auth = inject(AuthFacade);
  private readonly restaurant = inject(PosRestaurantIntegrationService);
  private readonly orders = inject(StoreOrdersService);
  private readonly kitchenPrint = inject(KitchenTicketPrintService);
  private readonly toast = inject(ToastService);
  private readonly money = inject(CurrencyFormatService);
  private readonly injector = inject(Injector);

  readonly conversation = input.required<CrmConversation>();
  /** Messages of the chat on screen: the ones that can be added come from here. */
  readonly messages = input.required<CrmMessage[]>();
  readonly initialIds = input.required<number[]>();
  readonly canCreateCustomer = input(false);

  readonly closed = output<void>();
  readonly created = output<CreateChatOrderResult | CreateChatBookingResult>();
  readonly customerChanged = output<CrmConversation>();

  // ── Messages ──────────────────────────────────────────────────────────────
  /** Kept apart: a refresh of the chat never drops a chosen message. */
  private readonly known = signal<ReadonlyMap<number, CrmMessage>>(new Map());
  protected readonly selectedIds = signal<number[]>([]);
  /** QUI-1529 · Of the chosen ones, the internal notes: context for the AI. */
  private readonly noteIds = computed(() =>
    this.selectedIds().filter((id) => {
      const message = this.known().get(id);
      return !!message && isInternalNote(message);
    }),
  );
  /** What the customer wrote: the order comes only from these. */
  protected readonly messageIds = computed(() => {
    const notes = this.noteIds();
    return this.selectedIds().filter((id) => !notes.includes(id));
  });
  /** Chosen messages with the text they have now. */
  private readonly selectedSources = computed<OrderSources>(
    () => new Map(this.selectedIds().map((id) => [id, this.known().get(id)?.body ?? ''])),
  );
  /** Messages the proposal on screen was made with. */
  private readonly readSources = signal<OrderSources>(new Map());
  /**
   * Messages the order comes from: the ones read plus the ones the AI could not
   * read, because the person may have completed the order from them.
   */
  private readonly usedIds = signal<number[]>([]);
  /** The AI already made a proposal: a later failure never replaces it. */
  private readOnce = false;
  protected readonly addingMessages = signal(false);
  protected readonly chosenMessages = computed(() =>
    this.selectedIds()
      .map((id) => this.known().get(id))
      .filter((message): message is CrmMessage => !!message)
      .sort((a, b) => a.id - b.id),
  );
  protected readonly otherMessages = computed(() =>
    this.messages().filter(
      (message) => canChooseForOrder(message) && !this.selectedIds().includes(message.id),
    ),
  );
  protected readonly selectionChanged = computed(
    () => !sameSources(this.selectedSources(), this.readSources()),
  );
  /** Messages of the last reading, also when the AI could not read them. */
  private readonly triedSources = signal<OrderSources>(new Map());
  /** Messages were added, removed or edited and the order was not made again with them. */
  private readonly unreadChange = computed(
    () =>
      this.selectionChanged() && !sameSources(this.selectedSources(), this.triedSources()),
  );
  /** QUI-1517: the customer edited a chosen message after it was read. */
  protected readonly editedSinceRead = computed(() =>
    [...this.selectedSources()].some(
      ([id, text]) => this.triedSources().has(id) && this.triedSources().get(id) !== text,
    ),
  );
  protected readonly canAddMessage = computed(() => this.selectedIds().length < MAX_ORDER_MESSAGES);

  // ── Proposal ──────────────────────────────────────────────────────────────
  protected readonly loading = signal(true);
  protected readonly draft = signal<ChatOrderDraft | null>(null);
  /** The last reading failed and the order on screen was left as it was. */
  private readonly keptAfter = signal<ChatOrderAiStatus | null>(null);
  protected readonly readStatus = computed(() => this.keptAfter() ?? this.draft()?.ai_status ?? null);
  protected readonly notice = computed(() => {
    const status = this.readStatus();
    if (this.loading() || !status || status === 'ok') return null;
    if (this.keptAfter()) {
      return status === 'no_balance'
        ? 'La tienda no tiene saldo de IA. La orden quedó como estaba.'
        : 'No pudimos leer los mensajes con la IA. La orden quedó como estaba.';
    }
    if (status === 'no_text') {
      return 'Los mensajes elegidos no tienen texto para leer. Puedes llenar la orden a mano.';
    }
    return status === 'no_balance'
      ? 'La tienda no tiene saldo de IA. Puedes llenar la orden a mano.'
      : 'No pudimos leer los mensajes con la IA. Puedes llenar la orden a mano o volver a intentar.';
  });
  protected readonly skipped = computed(() =>
    (this.draft()?.skipped_messages ?? []).map(({ message_id, types }) => {
      const message = this.known().get(message_id);
      const at = message ? ` de las ${timeLabel(message.created_at)}` : '';
      return `${types.map(mediaLabel).join(' y ')}${at}`;
    }),
  );

  // ── Reservation (QUI-1516) ────────────────────────────────────────────────
  protected readonly target = signal<ChatOrderTarget>('order');
  private targetTouched = false;
  protected readonly targets: Array<{ value: ChatOrderTarget; label: string }> = [
    { value: 'order', label: 'Orden' },
    { value: 'booking', label: 'Reserva' },
    { value: 'both', label: 'Las dos' },
  ];
  protected readonly wantsOrder = computed(() => this.target() !== 'booking');
  protected readonly wantsBooking = computed(() => this.target() !== 'order');
  protected readonly booking = signal<ChatBookingForm>(emptyBooking());
  /** The agenda says the hour on screen is not free. */
  protected readonly bookingBusy = signal(false);
  /** The reservation was created and the order was not: only the order is missing. */
  protected readonly bookingDone = signal<CreateChatBookingResult | null>(null);
  private readonly pendingBooking = computed(() => this.wantsBooking() && !this.bookingDone());
  /** Services of the store that are booked; null when there is nothing to offer. */
  protected readonly bookingOptions = computed(() => {
    const options = this.draft()?.booking_options;
    return options?.services.length ? options : null;
  });
  protected readonly bookingToday = computed(() => this.draft()?.today ?? '');
  protected readonly bookingPhrase = computed(() => this.draft()?.reservation?.phrase ?? null);
  /** Data of the reservation written in other messages. */
  protected readonly bookingPhrases = computed(() => bookingPhrases(this.draft()?.reservation));
  /** The server found similar reservations: only the person decides to make another one. */
  protected readonly similarBookings = signal<ChatBookingRef[] | null>(null);
  protected readonly existingBookings = computed(
    () => this.similarBookings() ?? this.draft()?.existing_bookings ?? [],
  );
  protected readonly similarText = computed(() => {
    const said = this.similarBookings()
      ? 'Ya hay una reserva parecida'
      : 'De esta conversación ya salió una reserva';
    const found = this.existingBookings().map(
      (booking) => `${booking.booking_number} (${bookingWhen(booking)})`,
    );
    return `${[said, found.join('; ')].filter(Boolean).join(': ')}.`;
  });
  /** Reservations sent whose answer never came: one of them may have been created. */
  private readonly unansweredBookings = new Set<string>();
  /**
   * What the messages say and the reservation has no field for: it is written
   * in its note. With an order too, the payment and the note are of the order.
   */
  protected readonly bookingExtras = computed(() => {
    const contact = this.contactPhone()?.trim();
    const { address = null, city = null } = this.draft()?.delivery ?? {};
    const place = address && city && !clean(address).includes(clean(city)) ? `${address}, ${city}` : address;
    const alone = !this.wantsOrder();
    const payment = alone ? this.agreedText() : null;
    const note = alone ? this.orderNote().trim() : '';
    return [
      contact && !samePhone(this.customer()?.phone, contact) ? `Teléfono de contacto: ${contact}` : null,
      place && (alone || this.booking().scheduled?.service_location_type === 'home') ? `Dirección: ${place}` : null,
      payment ? `Pago acordado: ${payment}` : null,
      note && !clean(this.booking().note).includes(clean(note)) ? note : null,
    ].filter((text): text is string => !!text);
  });
  /** The messages ask for a reservation this window cannot create. */
  protected readonly bookingUnavailable = computed(() => {
    const draft = this.draft();
    if (!draft?.reservation || this.bookingOptions()) return null;
    return draft.booking_options
      ? 'La tienda todavía no tiene servicios que se reserven: crea uno en Productos para agendarla.'
      : 'No tienes permiso para crear reservas.';
  });
  protected readonly bookingService = computed(
    () => this.bookingOptions()?.services.find(({ id }) => id === this.booking().product_id) ?? null,
  );
  /** Number of each section, as they are on screen. */
  protected readonly numbers = computed(() => {
    const booking = this.pendingBooking() ? 1 : 0;
    const order = this.wantsOrder() ? 1 : 0;
    return {
      booking: 1,
      products: booking + 1,
      customer: booking + order + 1,
      delivery: booking + 3,
      payment: booking + 4,
    };
  });
  protected readonly actionLabel = computed(() => {
    if (!this.pendingBooking()) return 'Crear orden';
    return this.wantsOrder() ? 'Crear orden y reserva' : 'Crear reserva';
  });

  // ── Products ──────────────────────────────────────────────────────────────
  protected readonly lines = signal<ChatOrderLine[]>([]);
  private readonly removedLines = signal<ChatOrderLine[]>([]);
  protected readonly priced = signal<ReadonlyMap<string, ChatOrderPricedLine>>(new Map());
  protected readonly variantFor = signal<string | null>(null);
  protected readonly optionsFor = signal<string | null>(null);
  /** What the line had when its add-ons were opened: a new price never resets what is being chosen. */
  protected readonly optionsInitial = signal<{ ids: number[]; notes: ChatOrderLine['option_notes'] }>({
    ids: [],
    notes: [],
  });
  protected readonly variantLine = computed(() => this.lineOf(this.variantFor()));
  protected readonly optionsLine = computed(() => this.lineOf(this.optionsFor()));
  protected readonly variantProduct = computed(() => this.cart.product(this.variantLine()?.product_id ?? null));
  protected readonly optionsProduct = computed(() => this.cart.product(this.optionsLine()?.product_id ?? null));
  protected readonly optionsBasePrice = computed(() => {
    const line = this.optionsLine();
    const variant = this.cart
      .variants(line?.product_id ?? null)
      .find((candidate) => Number(candidate.id) === line?.variant_id);
    const product = this.optionsProduct();
    return Number(variant?.final_price ?? product?.final_price ?? product?.price ?? 0);
  });
  private manualCount = 0;

  // ── Customer ──────────────────────────────────────────────────────────────
  protected readonly customer = signal<PosCustomer | null>(null);
  protected readonly customerLoading = signal(false);
  private customerTouched = false;
  protected readonly searchingCustomer = signal(false);
  protected readonly createOpen = signal(false);
  protected readonly matchOpen = signal(false);
  protected readonly savingCustomer = signal(false);
  protected readonly prefill = signal<Partial<CreateCustomerRequest> | null>(null);
  protected readonly matches = signal<CrmContactMatch[]>([]);
  private pendingAddress: AddressPayload | null = null;
  /** Price tier of the customer, asked and applied as at the register. */
  protected readonly customerTier = signal<CustomerTierRef | null>(null);
  protected readonly tierLoading = signal(false);
  protected readonly tierPrompt = signal<CustomerTierPrompt | null>(null);
  /** Tier of the customer before this one: its lines are offered to go back. */
  private previousTier: CustomerTierRef | null = null;
  private tierCustomer: number | null = null;
  /** Lines already asked about; the button of the customer stays for them. */
  private readonly tierAsked = new Set<string>();
  protected readonly noun = computed(() => contactNoun(this.conversation()));
  protected readonly customerName = computed(() => customerDisplayName(this.customer(), 'Cliente'));
  /** Name or reference instead of a customer: one or the other, as at the register. */
  protected readonly aliasMode = signal(false);
  protected readonly alias = signal('');
  /** Written or removed by the person: another reading never brings it back. */
  private aliasTouched = false;
  protected readonly canUseAlias = computed(
    () => this.settings.pos()?.allow_alias_sales === true,
  );
  /** A reservation is always of a registered customer. */
  protected readonly usingAlias = computed(() => this.aliasMode() && !this.wantsBooking());
  protected readonly orderAlias = computed(() => (this.usingAlias() ? this.alias().trim() : ''));
  /** Phone of the chat for a delivery whose order has no customer with one. */
  private readonly chatPhone = computed(() => contactPrefill(this.conversation()).phone || null);
  /** Phone the messages give to be called (QUI-1516); null while there is none. */
  protected readonly contactPhone = signal<string | null>(null);
  private contactPhoneTouched = false;
  /** The order says it when neither its customer nor its address has that phone. */
  protected readonly phoneNote = computed(() => {
    const said = this.contactPhone()?.trim();
    if (!said) return null;
    const carried =
      this.wantsOrder() && this.delivery() === 'delivery'
        ? this.step()?.address()?.phone_number
        : this.customer()?.phone;
    return samePhone(carried, said) ? null : `Teléfono de contacto: ${said}`;
  });
  /** Same rule the server applies to an order of the POS. */
  protected readonly customerRequired = computed(
    () =>
      this.wantsBooking() ||
      this.delivery() === 'delivery' ||
      ((this.settings.checkout()?.require_customer_data ?? true) &&
        this.settings.pos()?.allow_anonymous_sales !== true),
  );

  // ── Delivery ──────────────────────────────────────────────────────────────
  protected readonly delivery = signal<DeliveryMode>('pickup');
  private deliveryTouched = false;
  /** Kept mounted once used: going to «Recoger» and back keeps the address. */
  protected readonly deliveryUsed = signal(false);
  private readonly shippingMethods = signal<PosShippingMethod[] | null>(null);
  protected readonly shippingFailed = signal(false);
  protected readonly loadingShipping = signal(false);
  protected readonly homeMethods = computed(() =>
    (this.shippingMethods() ?? []).filter((method) => method.type !== 'pickup'),
  );
  protected readonly methodsLoaded = computed(() => this.shippingMethods() !== null);
  protected readonly methodOptions = computed<SelectorOption[]>(() =>
    this.homeMethods().map((method) => ({ value: method.id, label: method.name })),
  );
  private readonly pickedMethod = signal<number | null>(null);
  protected readonly methodId = computed(() => this.pickedMethod() ?? this.homeMethods()[0]?.id ?? null);
  protected readonly step = viewChild(PosShippingStepComponent);
  protected readonly canOverridePrice = computed(
    () => this.auth.hasPermission('store:pos:shipping_price_override') || this.auth.isOwner(),
  );
  /** Cart for the delivery form: a note does not ask for the shipping again. */
  protected readonly shippingCart = computed(() => this.cart.state(), { equal: sameShipment });
  /** Address of the message already placed in the form, and for whom. */
  private readonly placed = signal<{ text: string; city: string | null; customer: number | null } | null>(null);
  /** Address the person typed, moved on the map or chose: nothing replaces it. */
  private readonly handAddress = signal<HandAddress | null>(null);
  /** Another address of the messages, offered instead of the one of the person. */
  protected readonly offeredAddress = computed(() => {
    const { address: text = null, city = null } = this.draft()?.delivery ?? {};
    const hand = this.handAddress()?.address;
    if (!text || !hand || samePlace(this.placed(), text, city)) return null;
    if (sameText(hand.address_line1, text) && (!city || sameCity(hand.city ?? '', city))) return null;
    return city && !clean(text).includes(clean(city)) ? `${text}, ${city}` : text;
  });

  /** The form only takes the municipality of the store: say it is another one. */
  protected readonly cityOutside = computed(() => {
    const said = this.draft()?.delivery.city ?? null;
    const only = this.step()?.addressScope()?.single_municipality?.city ?? null;
    return said && only && !this.offeredAddress() && !sameCity(said, only) ? { said, only } : null;
  });

  // ── Payment ───────────────────────────────────────────────────────────────
  private readonly methods = signal<PaymentMethod[]>([]);
  protected readonly paymentRows = signal<ChatOrderPaymentRow[]>([{ method_id: null, amount: null }]);
  private paymentsTouched = false;
  /** They could not be read: without this the agreed payment would be lost. */
  protected readonly methodsFailed = signal(false);
  protected readonly loadingMethods = signal(false);
  protected readonly paymentOptions = computed<SelectorOption[]>(() =>
    this.methods().map((method) => ({
      value: Number(method.id),
      label: method.displayName || method.name,
    })),
  );
  /** Payments of the messages the person already saw when they chose theirs. */
  private readonly settledPayments = signal<string | null>(null);
  /** The messages say another payment and the one of the person stays. */
  protected readonly paymentChanged = computed(
    () => this.settledPayments() !== null && this.settledPayments() !== saidPayments(this.draft()),
  );
  protected readonly unknownPayments = computed(() => {
    const answered =
      this.settledPayments() === saidPayments(this.draft()) &&
      this.paymentRows().every((row) => row.method_id !== null);
    return answered
      ? []
      : (this.draft()?.payments ?? []).filter((payment) => payment.store_payment_method_id === null);
  });
  /** Payment the messages or the person chose; never the default one. */
  private readonly agreedText = computed(() => {
    const said = this.draft()?.payments ?? [];
    const rows =
      this.settledPayments() !== null
        ? this.paymentRows().map((row) => ({ ...row, method: '' }))
        : said.map(({ store_payment_method_id, amount, method }) => ({
            method_id: store_payment_method_id,
            amount,
            method,
          }));
    return rows
      .map(({ method_id, amount, method }) => {
        const name = this.paymentOptions().find(({ value }) => value === method_id)?.label ?? method;
        return name && amount !== null ? `${name} ${this.money.format(amount)}` : name;
      })
      .filter(Boolean)
      .join(' y ');
  });
  protected readonly paymentPhrases = computed(() => [
    ...new Set((this.draft()?.payments ?? []).map((payment) => payment.phrase).filter(Boolean)),
  ]);

  // ── Order ─────────────────────────────────────────────────────────────────
  protected readonly orderNote = signal('');
  protected readonly noteLimit = computed(() => (this.phoneNote() ? MAX_NOTE - PHONE_NOTE : MAX_NOTE));
  /** What the order keeps: the note on screen and the phone to call. */
  private readonly fullNote = computed(() =>
    [this.orderNote(), this.phoneNote()].filter(Boolean).join('\n'),
  );
  private readonly noteTouched = signal(false);
  /** Note of the messages the one on screen already answers to. */
  private readonly settledNote = signal<string | null>(null);
  /** Another note of the messages that did not replace the one of the person. */
  protected readonly unusedNote = computed(() => {
    const read = this.draft()?.order_note ?? null;
    return this.noteTouched() &&
      read &&
      !sameText(this.settledNote(), read) &&
      !clean(this.orderNote()).includes(clean(read))
      ? read
      : null;
  });
  protected readonly summary = computed(() => this.cart.state().summary);
  protected readonly shippingCost = computed(() =>
    this.delivery() === 'delivery' ? (this.step()?.shippingCost() ?? 0) : 0,
  );
  protected readonly shippingPending = computed(
    () => this.delivery() === 'delivery' && !(this.step()?.canConfirm() ?? false),
  );
  protected readonly total = computed(() => this.cart.total() + this.shippingCost());
  protected readonly summaryOpen = signal(false);
  protected readonly creating = signal(false);
  /** Closing in the middle would hide whether the order was created. */
  protected readonly canClose = () => !this.creating();
  protected readonly duplicates = signal<ChatOrderRef[] | null>(null);
  /** Why the store is not selling now; the same rule as the register. */
  protected readonly outOfHours = signal<string | null>(null);
  protected readonly existingOrders = computed(
    () => this.duplicates() ?? this.draft()?.existing_orders ?? [],
  );
  /** Orders sent whose answer never came: one of them may have been created. */
  private readonly unanswered = new Set<string>();
  /** One id per opening: a double click or a retry never creates two orders. */
  private readonly requestId = newClientRequestId();

  // ── What is missing ───────────────────────────────────────────────────────
  private readonly messagesIssue = computed(() => {
    if (!this.unreadChange()) return null;
    if (!this.messageIds().length) return 'Elige al menos un mensaje del cliente.';
    const reason = this.editedSinceRead() ? 'El cliente editó un mensaje' : 'Cambiaste los mensajes';
    return `${reason}: toca «Volver a armar» antes de crear la ${this.wantsOrder() ? 'orden' : 'reserva'}.`;
  });
  private readonly productsIssue = computed(() => {
    const lines = this.lines();
    if (!lines.length) return 'Agrega al menos un producto.';
    const dropped = lines.find((line) => line.dropped === 'ask');
    if (dropped) {
      const name = this.cart.product(dropped.product_id)?.name || dropped.product_text;
      return `Los mensajes ya no piden «${name}»: quítalo o déjalo.`;
    }
    return (
      lines.map((line) => this.priced().get(line.key)?.issue).find((value) => !!value)?.text ?? null
    );
  });
  private readonly bookingMissing = computed(() =>
    bookingIssue(this.booking(), this.bookingService(), this.bookingToday(), this.bookingBusy()),
  );
  private readonly customerIssue = computed(() => {
    if (this.pendingBooking()) {
      return this.customer() ? null : 'La reserva necesita un cliente: elige o créalo.';
    }
    if (!this.customerRequired() || this.customer() || this.orderAlias()) return null;
    if (this.aliasMode()) return 'Escribe el nombre o referencia de quien recibe.';
    return this.canUseAlias()
      ? 'Elige o crea el cliente, o usa un alias.'
      : 'Elige o crea el cliente de la orden.';
  });
  private readonly deliveryIssue = computed(() => {
    if (this.delivery() !== 'delivery') return null;
    if (this.shippingFailed()) return 'No se pudieron cargar los métodos de domicilio: vuelve a intentarlo.';
    if (!this.methodsLoaded()) return 'Espera a que carguen los métodos de domicilio.';
    const step = this.step();
    if (!step || !this.homeMethods().length) {
      return 'La tienda no tiene métodos de domicilio activos.';
    }
    if (step.quoteResolving()) return 'Espera a que termine el cálculo del envío.';
    if (step.canConfirm()) return null;
    const failure = step.quoteFailure();
    if (failure === 'unlocated') return 'Marca la dirección en el mapa para calcular el envío.';
    if (failure === 'no_rate') return 'No hay tarifa de envío para esa dirección: revísala o cambia el método.';
    if (failure === 'error') return 'No se pudo calcular el envío: vuelve a intentarlo.';
    const address = step.address();
    if (!address?.address_line1) return 'Escribe la dirección del domicilio.';
    if (!address.city || !address.state_province) return 'Elige el departamento y la ciudad del domicilio.';
    if (!address.phone_number?.trim()) return 'Escribe el teléfono de quien recibe.';
    return 'Completa los datos del domicilio.';
  });
  private readonly paymentIssue = computed(() => paymentsIssue(this.paymentRows(), this.total()));
  /** First thing missing, in the order of the screen: while there is one nothing can be created. */
  protected readonly issue = computed<{ section: OrderSection; text: string } | null>(() => {
    const order = this.wantsOrder();
    const found: Array<[OrderSection, string | null]> = [
      ['messages', this.messagesIssue()],
      ['booking', this.pendingBooking() ? this.bookingMissing() : null],
      ['products', order ? this.productsIssue() : null],
      ['customer', this.customerIssue()],
      ['delivery', order ? this.deliveryIssue() : null],
      ['payment', order ? this.paymentIssue() : null],
    ];
    const first = found.find(([, text]) => text !== null);
    return first ? { section: first[0], text: first[1]! } : null;
  });
  protected readonly ready = computed<Record<Exclude<OrderSection, 'messages'>, boolean>>(() => ({
    booking: !this.bookingMissing(),
    products: !this.productsIssue(),
    customer: !!this.customer() || !!this.orderAlias(),
    delivery: !this.deliveryIssue(),
    payment: !this.paymentIssue() && this.paymentRows().every((row) => row.method_id !== null),
  }));
  /** Something is still arriving: neither ready to create nor missing anything. */
  protected readonly waiting = computed(
    () => this.loading() || this.customerLoading() || this.tierLoading(),
  );
  private seq = 0;
  private destroyed = false;

  constructor() {
    inject(DestroyRef).onDestroy(() => {
      this.destroyed = true;
      this.seq++;
    });
    effect(() => {
      const messages = this.messages();
      untracked(() => this.remember(messages));
    });
    // The cart follows whatever is on screen; it is synchronous and local.
    effect(() => {
      const lines = this.lines();
      const customer = this.customer();
      const note = this.fullNote();
      untracked(() => this.rebuild(lines, customer, note));
    });
    // Customer of the conversation, also when it is linked while this is open.
    effect(() => {
      const id = this.conversation().customer?.id ?? null;
      untracked(() => {
        if (id !== null && !this.customerTouched) void this.loadCustomer(id);
      });
    });
    effect(() => {
      const id = this.customer()?.id ?? null;
      untracked(() => void this.loadCustomerTier(id));
    });
    // The form starts over with another customer: what the person did is kept here.
    effect(() => {
      const step = this.step();
      const address = step?.address() ?? null;
      const byHand = step?.addressByHand() ?? false;
      this.customer();
      untracked(() => {
        if (step) this.keepHandAddress(step, address, byHand);
      });
    });
    // Address of the message into the delivery form. It waits a tick because
    // the form first settles on the saved address of its customer.
    effect((onCleanup) => {
      const step = this.step();
      const text = this.draft()?.delivery.address ?? null;
      const customer = this.customer()?.id ?? null;
      const fallbackPhone = !customer ? (untracked(this.contactPhone) || this.chatPhone()) : null;
      if (!step || this.customerLoading() || (!text && !untracked(this.handAddress) && !fallbackPhone)) return;
      if (!step.selectedShippingMethod() || !step.methodsLoaded()) return;
      step.addressScope();
      const timer = setTimeout(() => this.placeAddress(step, text, customer));
      onCleanup(() => clearTimeout(timer));
    });
  }

  /** Not in the constructor: inside `@defer` the inputs arrive after a tick. */
  ngOnInit(): void {
    void this.start();
  }

  // ── Reading ───────────────────────────────────────────────────────────────
  private remember(messages: CrmMessage[]): void {
    this.known.update((map) => {
      const next = new Map(map);
      for (const message of messages) next.set(message.id, message);
      return next;
    });
  }

  private async start(): Promise<void> {
    if (this.destroyed) return;
    // The first reading needs their text, and the effect has not run yet.
    this.remember(this.messages());
    this.selectedIds.set([...this.initialIds()].slice(0, MAX_ORDER_MESSAGES));
    void this.loadMethods();
    void this.loadShipping();
    await Promise.all([this.cart.loadPromotions(), this.read()]);
    if (!this.destroyed) this.reprice();
  }

  /** Reads the selected messages again keeping what the person changed. */
  protected async read(): Promise<void> {
    const ids = this.messageIds();
    if (!ids.length) return;
    const notes = this.noteIds();
    // Taken before asking: an edit that arrives meanwhile may not be read.
    const sources = this.selectedSources();
    const seq = ++this.seq;
    this.loading.set(true);
    this.addingMessages.set(false);
    let draft: ChatOrderDraft | null = null;
    try {
      draft = await firstValueFrom(this.inbox.orderDraft(this.conversation().id, ids, notes));
    } catch (error) {
      if (seq !== this.seq) return;
      this.toast.error(parseApiError(error).userMessage);
    }
    if (seq !== this.seq) return;
    this.triedSources.set(sources);
    if (!draft) {
      // The window opens anyway: the order can be filled by hand.
      this.draft.update((current) => current ?? emptyDraft(this.conversation().id));
      this.keepUnread(ids);
      this.loading.set(false);
      this.offerTier();
      return;
    }
    const failed = draft.ai_status === 'unavailable' || draft.ai_status === 'no_balance';
    if (failed && this.readOnce) {
      // An empty answer is not a new order: what was already made stays whole.
      this.keptAfter.set(draft.ai_status);
      this.keepUnread(ids);
      this.loading.set(false);
      this.offerTier();
      return;
    }
    const merged = mergeLines(this.lines(), this.removedLines(), draft.lines);
    try {
      await this.cart.load(
        productIds(merged),
        merged.flatMap((line) => line.candidates.map((candidate) => candidate.product_id)),
      );
    } catch (error) {
      if (seq !== this.seq) return;
      this.toast.error(parseApiError(error).userMessage);
    }
    if (seq !== this.seq) return;
    // Edits made while it was reading are not lost.
    const current = this.lines();
    const removed = this.removedLines();
    this.lines.set(mergeLines(current, removed, draft.lines));
    const returned = returnedLines(current, removed, this.lines());
    if (returned.length) {
      this.toast.warning(`Habías quitado y otro mensaje lo pide: ${returned.join(', ')}.`);
    }
    this.draft.set(draft);
    this.keptAfter.set(null);
    if (!failed) this.readOnce = true;
    this.readSources.set(sources);
    this.usedIds.set(ids);
    this.duplicates.set(null);
    this.similarBookings.set(null);
    if (!this.noteTouched()) {
      this.orderNote.set(draft.order_note ?? '');
      this.settledNote.set(draft.order_note);
    }
    if (!this.contactPhoneTouched) this.contactPhone.set(draft.customer.phone);
    this.applyReservation(draft);
    if (!this.deliveryTouched) this.applyDelivery(draft.delivery.type === 'delivery' ? 'delivery' : 'pickup');
    this.applyPayments();
    this.loading.set(false);
    this.offerTier();
  }

  /** What the messages ask for, until the person chooses what to create. */
  private applyReservation(draft: ChatOrderDraft): void {
    // Half of it is already created: what is missing does not change.
    if (this.bookingDone()) return;
    this.booking.update((form) => readBooking(form, draft.reservation));
    if (!draft.booking_options?.services.length) {
      this.target.set('order');
    } else if (!this.targetTouched) {
      this.target.set(!draft.reservation ? 'order' : draft.lines.length ? 'both' : 'booking');
    }
    // Who writes gave a name and is not a customer yet: it is the alias of the order.
    const name = draft.customer.name?.trim();
    if (
      name &&
      this.target() === 'order' &&
      this.canUseAlias() &&
      !this.customerTouched &&
      !this.aliasTouched &&
      !this.customer() &&
      !this.conversation().customer
    ) {
      this.alias.set(name.slice(0, MAX_ALIAS));
      this.aliasMode.set(true);
    }
  }

  protected chooseTarget(target: ChatOrderTarget): void {
    this.targetTouched = true;
    this.target.set(target);
  }

  protected setBooking(form: ChatBookingForm): void {
    this.booking.set(form);
    this.similarBookings.set(null);
  }

  /** The calendar also lets choose the customer. */
  protected useBookingCustomer(id: number): void {
    this.customerTouched = true;
    void this.loadCustomer(id);
  }

  private keepUnread(ids: number[]): void {
    this.usedIds.update((used) => [...new Set([...used, ...ids])].slice(0, MAX_ORDER_MESSAGES));
  }

  protected toggleMessage(id: number): void {
    this.selectedIds.update((ids) =>
      ids.includes(id)
        ? ids.filter((value) => value !== id)
        : ids.length < MAX_ORDER_MESSAGES
          ? [...ids, id]
          : ids,
    );
  }

  protected readonly isNote = isInternalNote;

  protected messageText(message: CrmMessage): string {
    const text = message.body?.trim();
    return text || mediaOf(message).map(mediaLabel).join(' y ') || 'Mensaje sin texto';
  }

  protected readonly time = timeLabel;

  // ── Products ──────────────────────────────────────────────────────────────
  protected updateLine(line: ChatOrderLine): void {
    this.lines.update((lines) => lines.map((item) => (item.key === line.key ? line : item)));
  }

  protected async chooseProduct(key: string, productId: number): Promise<void> {
    const line = this.lineOf(key);
    if (!line) return;
    this.updateLine(withProduct(line, productId));
    await this.loadLines([productId]);
  }

  /** Reads again whatever is missing of the lines on screen. */
  protected async retryLines(): Promise<void> {
    await this.loadLines(productIds(this.lines()));
  }

  /** The lines say it while it lasts, and are priced again at the end. */
  private async loadLines(ids: number[]): Promise<void> {
    const loaded = this.cart.load(ids);
    this.reprice();
    try {
      await loaded;
    } catch (error) {
      if (!this.destroyed) this.toast.error(parseApiError(error).userMessage);
    }
    if (!this.destroyed) this.reprice();
  }

  protected removeLine(line: ChatOrderLine): void {
    this.lines.update((lines) => lines.filter((item) => item.key !== line.key));
    // One the messages no longer ask for may come back if they do again.
    if (!line.manual && !line.dropped) this.removedLines.update((lines) => [...lines, line]);
  }

  protected addLine(): void {
    this.lines.update((lines) => [...lines, manualLine(`manual-${++this.manualCount}`)]);
  }

  protected onVariant(variant: PosProductVariant): void {
    const line = this.variantLine();
    this.variantFor.set(null);
    if (!line) return;
    const variantId = Number(variant.id);
    this.updateLine({
      ...line,
      variant_id: variantId,
      // The weight already typed is only asked again for another variant.
      measure: variantId === line.variant_id ? line.measure : null,
      touched: touch(line, 'product'),
    });
  }

  protected askOptions(line: ChatOrderLine): void {
    if (!this.cart.optionGroups(line.product_id).length) return;
    this.optionsInitial.set({
      ids: this.cart.chosenOptions(line).map(({ option }) => option.id),
      notes: line.option_notes,
    });
    this.optionsFor.set(line.key);
  }

  protected onOptions(selection: PosOptionSelection): void {
    const line = this.optionsLine();
    this.optionsFor.set(null);
    if (!line) return;
    const next: ChatOrderLine = {
      ...line,
      option_ids: selection.option_ids,
      option_notes: selection.option_notes ?? [],
      touched: touch(line, 'options'),
    };
    this.updateLine({
      ...next,
      pending_additions: stillPending(line, this.cart.taken(line), this.cart.taken(next)),
    });
  }

  protected async askMeasure(line: ChatOrderLine): Promise<void> {
    const measure = await this.cart.askMeasure(line);
    const current = this.lineOf(line.key);
    if (!measure || !current || current.product_id !== line.product_id) return;
    this.updateLine({ ...current, measure, touched: touch(current, 'quantity') });
  }

  // ── Customer ──────────────────────────────────────────────────────────────
  protected pickCustomer(customer: PosCustomer | null): void {
    this.customerTouched = true;
    this.searchingCustomer.set(false);
    this.setCustomer(customer);
  }

  /** «Usar un alias»: the order has a name and no registered customer. */
  protected startAlias(): void {
    const name = this.draft()?.customer.name || this.conversation().contact_name || '';
    this.customerTouched = true;
    this.searchingCustomer.set(false);
    this.customer.set(null);
    this.alias.update((current) => current || name.trim().slice(0, MAX_ALIAS));
    this.aliasMode.set(true);
  }

  /** Corrected phone: the delivery that already had the one before takes it too. */
  protected setContactPhone(value: string): void {
    const phone = value.trim();
    const before = this.contactPhone();
    if (phone === (before ?? '')) return;
    this.contactPhoneTouched = true;
    this.contactPhone.set(phone);
    const step = this.step();
    const address = step?.address();
    if (!phone || !before || !step || !address || !samePhone(address.phone_number, before)) return;
    const corrected: AddressPayload = { ...address, phone_number: phone };
    this.handAddress.update((hand) => hand && { ...hand, address: corrected, saved: false });
    step.prefillTypedAddress(corrected);
  }

  protected setAlias(value: string): void {
    this.aliasTouched = true;
    this.alias.set(value);
  }

  protected stopAlias(): void {
    this.aliasTouched = true;
    this.aliasMode.set(false);
    const id = this.conversation().customer?.id;
    if (id) void this.loadCustomer(id);
  }

  private setCustomer(customer: PosCustomer | null): void {
    if (customer) this.aliasMode.set(false);
    this.customer.set(customer);
    this.similarBookings.set(null);
  }

  protected openCreate(): void {
    const read = this.draft()?.customer;
    this.pendingAddress = null;
    this.prefill.set({
      ...contactPrefill(this.conversation()),
      ...(read?.name ? splitProfileName(read.name) : {}),
      ...(read?.document ? { document_number: read.document } : {}),
      ...(this.contactPhone() ? { phone: this.contactPhone()! } : {}),
      ...(read?.email ? { email: read.email } : {}),
    });
    this.createOpen.set(true);
  }

  protected setPendingAddress(address: AddressPayload): void {
    this.pendingAddress = address;
  }

  /** Same «Crear cliente» of the chat: it stays linked to the conversation. */
  protected async createCustomer(data: CreateCustomerRequest): Promise<void> {
    if (this.savingCustomer()) return;
    const address = this.pendingAddress;
    this.pendingAddress = null;
    this.savingCustomer.set(true);
    try {
      const conversation = await firstValueFrom(
        this.inbox.createCustomer(this.conversation().id, data),
      );
      const id = conversation.customer?.id;
      if (address && id) {
        try {
          await firstValueFrom(this.customers.createCustomerAddress(newCustomerAddress(id, address)));
        } catch {
          this.toast.error('El cliente quedó creado, pero no se pudo guardar su dirección.');
        }
      }
      this.linked(conversation);
    } catch (error) {
      const { errorCode, details, userMessage } = parseApiError(error);
      const found = (details as { matches?: CrmContactMatch[] } | null)?.matches;
      if (errorCode === ALREADY_EXISTS && Array.isArray(found) && found.length) {
        this.matches.set(found);
        this.matchOpen.set(true);
      } else {
        this.toast.error(
          errorCode?.startsWith('CRM_INBOX_') ? userMessage : translateCustomerError(error),
        );
      }
    } finally {
      this.savingCustomer.set(false);
    }
  }

  protected async linkCustomer(match: CrmContactMatch): Promise<void> {
    if (this.savingCustomer()) return;
    this.savingCustomer.set(true);
    try {
      this.linked(await firstValueFrom(this.inbox.linkCustomer(this.conversation().id, match.id)));
    } catch (error) {
      this.toast.error(parseApiError(error).userMessage);
    } finally {
      this.savingCustomer.set(false);
    }
  }

  private linked(conversation: CrmConversation): void {
    if (this.destroyed) return;
    this.createOpen.set(false);
    this.matchOpen.set(false);
    this.searchingCustomer.set(false);
    this.customerTouched = true;
    this.customerChanged.emit(conversation);
    if (conversation.customer) void this.loadCustomer(conversation.customer.id);
  }

  private async loadCustomer(id: number): Promise<void> {
    if (this.customer()?.id === id) return;
    this.customerLoading.set(true);
    const customer = await firstValueFrom(this.posCustomers.fetchCustomerById(id));
    if (this.destroyed) return;
    this.customerLoading.set(false);
    if (customer) this.setCustomer(customer);
    else this.toast.error('No pudimos cargar el cliente. Búscalo para la orden.');
  }

  // ── Price tier of the customer ────────────────────────────────────────────
  private async loadCustomerTier(id: number | null): Promise<void> {
    if (id === this.tierCustomer || !this.cart.canApplyTier()) return;
    this.tierCustomer = id;
    this.previousTier = this.customerTier() ?? this.previousTier;
    this.customerTier.set(null);
    this.tierPrompt.set(null);
    this.tierAsked.clear();
    this.tierLoading.set(true);
    const tier = id ? await firstValueFrom(this.customers.getCustomerPriceTier(id)) : null;
    if (this.destroyed || id !== this.tierCustomer) return;
    this.customerTier.set(tier);
    this.tierLoading.set(false);
    this.offerTier();
  }

  /** Same question as the register, once per product, when both are ready. */
  private offerTier(): void {
    if (this.loading() || this.tierLoading()) return;
    this.rebuild(this.lines(), this.customer(), this.fullNote());
    const prompt = customerTierPrompt({
      items: this.cart.tierItems().filter(({ id }) => !this.tierAsked.has(id)),
      previousTier: this.previousTier,
      nextTier: this.customerTier(),
      canApplyTier: this.cart.canApplyTier(),
    });
    this.previousTier = null;
    if (!prompt) return;
    for (const { itemId } of prompt.lines) this.tierAsked.add(itemId);
    this.tierPrompt.set(prompt);
  }

  protected dismissTier(): void {
    this.tierPrompt.set(followUpRestorePrompt(this.tierPrompt(), []));
  }

  protected async confirmTier(keys: string[]): Promise<void> {
    const prompt = this.tierPrompt();
    this.tierPrompt.set(null);
    if (!prompt || !keys.length) return;
    if (prompt.mode === 'restore') this.setTier(keys, null);
    else if (!(await this.applyTier(prompt.tier, keys))) return;
    this.tierPrompt.set(followUpRestorePrompt(prompt, keys));
  }

  /** Button next to the customer: every product that accepts it. */
  protected async applyCustomerTier(): Promise<void> {
    const tier = this.customerTier();
    const prompt = customerTierPrompt({
      items: this.cart.tierItems(),
      previousTier: null,
      nextTier: tier,
      canApplyTier: this.cart.canApplyTier(),
    });
    if (tier && prompt) await this.applyTier(tier, prompt.lines.map(({ itemId }) => itemId));
  }

  /** False when the tier is no longer active or the customer changed meanwhile. */
  private async applyTier(ref: CustomerTierRef, keys: string[]): Promise<boolean> {
    if (this.tierLoading()) return false;
    const customer = this.tierCustomer;
    this.tierLoading.set(true);
    const tier = await this.cart.activeTier(
      ref.id,
      this.lines().filter((line) => this.cart.joinedKeys(keys).has(line.key)),
    );
    if (this.destroyed || customer !== this.tierCustomer) return false;
    this.tierLoading.set(false);
    if (!tier) {
      this.toast.error(`La tarifa ${ref.name} ya no está activa`);
      return false;
    }
    this.setTier(keys, tier);
    return true;
  }

  protected setTier(keys: string[], tier: PriceTier | null): void {
    const joined = this.cart.joinedKeys(keys);
    this.lines.update((lines) =>
      lines.map((line) => (joined.has(line.key) ? { ...line, price_tier: tier } : line)),
    );
  }

  // ── Delivery ──────────────────────────────────────────────────────────────
  protected readonly deliveryOptions: Array<{ mode: DeliveryMode; label: string; hint: string; icon: string }> = [
    { mode: 'pickup', label: 'Recoger en tienda', hint: 'El cliente pasa por el pedido', icon: 'store' },
    { mode: 'delivery', label: 'Domicilio', hint: 'Se envía a la dirección del cliente', icon: 'truck' },
  ];

  protected chooseDelivery(mode: DeliveryMode): void {
    this.deliveryTouched = true;
    this.applyDelivery(mode);
  }

  protected setShippingMethod(value: string | number | null): void {
    this.pickedMethod.set(value === null || value === '' ? null : Number(value));
  }

  private applyDelivery(mode: DeliveryMode): void {
    this.delivery.set(mode);
    if (mode === 'delivery') this.deliveryUsed.set(true);
  }

  private keepHandAddress(
    step: PosShippingStepComponent,
    address: AddressPayload | null,
    byHand: boolean,
  ): void {
    const hand = this.handAddress();
    const customer = this.customer();
    if (!address) {
      // «Usar otra dirección»: there is nothing of the person to keep.
      if (hand && hand.customer === (customer?.id ?? null)) this.handAddress.set(null);
      return;
    }
    // The same address with another customer on its way still belongs to the first.
    if (!byHand || hand?.address === address) return;
    this.handAddress.set({
      address,
      saved: step.addressId() !== null,
      customer: customer?.id ?? null,
      phone: customer ? (customer.phone ?? null) : this.chatPhone(),
    });
  }

  /** The person prefers the address of the messages over their own. */
  protected useMessageAddress(): void {
    const step = this.step();
    const text = this.offeredAddress() && this.draft()?.delivery.address;
    if (!step || !text) return;
    this.handAddress.set(null);
    this.placed.set(null);
    this.placeAddress(step, text, this.customer()?.id ?? null);
  }

  private placeAddress(
    step: PosShippingStepComponent,
    text: string | null,
    customer: number | null,
  ): void {
    const hand = this.handAddress();
    if (hand) {
      if (hand.customer === customer) return;
      const line = hand.address.address_line1;
      // It is the address of this order, also with another customer. A saved
      // one belongs to its customer, unless it is the one of the messages.
      if (line && (!hand.saved || sameText(line, text ?? ''))) {
        const receiver = this.customer();
        const phone = this.contactPhone() || (receiver ? receiver.phone || null : this.chatPhone());
        const own = hand.address.phone_number;
        const address: AddressPayload = {
          ...hand.address,
          phone_number: own && own !== hand.phone ? own : phone,
        };
        this.handAddress.set({ address, saved: false, customer, phone });
        step.prefillTypedAddress(address);
        return;
      }
      this.handAddress.set(null);
    }
    if (!text) {
      // Without an address in the messages, a delivery with alias still starts with the chat phone.
      const phone = !customer ? (this.contactPhone() || this.chatPhone()) : null;
      if (phone && !step.address() && !step.addressByHand()) {
        const only = step.addressScope()?.single_municipality ?? null;
        step.prefillTypedAddress({
          address_line1: null,
          address_line2: null,
          city: only?.city ?? null,
          state_province: only?.state_province ?? null,
          country_code: only?.country_code || 'CO',
          postal_code: null,
          phone_number: phone,
          latitude: null,
          longitude: null,
        });
      }
      return;
    }
    const read = this.draft();
    const said = read?.delivery.city ?? null;
    const before = this.placed();
    if (samePlace(before, text, said) && before?.customer === customer) return;
    this.placed.set({ text, city: said, customer });
    // The same street in another city is another address.
    const saved = this.customer()?.addresses?.find(
      (address) =>
        sameText(address.address_line1, text) && (!said || sameCity(address.city ?? '', said)),
    );
    if (saved) {
      step.selectSavedAddress(saved.id);
      return;
    }
    const area = read?.delivery.area ?? null;
    // The city the customer named is never replaced by the one of the store.
    const only = step.addressScope()?.single_municipality ?? null;
    const scope = !said || (only && sameText(only.city, said)) ? (only ?? area) : area;
    step.prefillTypedAddress({
      address_line1: text,
      address_line2: null,
      city: scope?.city ?? said,
      state_province: scope?.state_province ?? null,
      country_code: scope?.country_code || 'CO',
      postal_code: null,
      phone_number:
        this.contactPhone() ||
        this.customer()?.phone ||
        (this.customer() ? null : this.chatPhone()),
      latitude: null,
      longitude: null,
    });
  }

  protected async loadShipping(): Promise<void> {
    if (this.loadingShipping()) return;
    this.loadingShipping.set(true);
    try {
      const methods = await firstValueFrom(this.shipping.getShippingMethods());
      if (this.destroyed) return;
      this.shippingFailed.set(false);
      this.shippingMethods.set(methods);
    } catch {
      if (this.destroyed) return;
      this.shippingFailed.set(true);
      this.shippingMethods.set([]);
    } finally {
      if (!this.destroyed) this.loadingShipping.set(false);
    }
  }

  // ── Payment ───────────────────────────────────────────────────────────────
  protected setPayments(rows: ChatOrderPaymentRow[]): void {
    this.paymentsTouched = true;
    this.settledPayments.set(saidPayments(this.draft()));
    this.paymentRows.set(rows);
  }

  protected async loadMethods(): Promise<void> {
    if (this.loadingMethods()) return;
    this.loadingMethods.set(true);
    const methods = await firstValueFrom(this.paymentCatalog.getEnabledMethods());
    if (this.destroyed) return;
    this.loadingMethods.set(false);
    // The catalog answers a failure with local methods, without ids of the store.
    const own = methods.filter((method) => Number(method.id) > 0);
    this.methodsFailed.set(methods.length > 0 && !own.length);
    this.methods.set(own.filter((method) => method.enabled));
    this.applyPayments();
  }

  /**
   * The methods of the message; cash only when it names none. One the store
   * does not have stays without choosing: nobody agreed on another.
   */
  private applyPayments(): void {
    if (this.paymentsTouched) return;
    const available = new Set(this.methods().map((method) => Number(method.id)));
    const said = this.draft()?.payments ?? [];
    if (!said.length) {
      const cash = this.methods().find((method) => method.type === 'cash');
      this.paymentRows.set([{ method_id: cash ? Number(cash.id) : null, amount: null }]);
      return;
    }
    // The one without amount goes last: it takes the rest of the total.
    const rows = said
      .map(({ store_payment_method_id: id, amount }) => ({
        method_id: id !== null && available.has(id) ? id : null,
        amount,
      }))
      .sort((a, b) => Number(a.amount === null) - Number(b.amount === null));
    this.paymentRows.set(rows.slice(0, 5));
  }

  // ── Create ────────────────────────────────────────────────────────────────
  protected setOrderNote(note: string | null): void {
    if ((note ?? '') === this.orderNote()) return;
    this.noteTouched.set(true);
    this.orderNote.set(note ?? '');
  }

  /** Takes the person to what is missing; only then the address shows its errors. */
  protected showIssue(): void {
    const issue = this.issue();
    if (!issue) return;
    if (issue.section === 'delivery') {
      const step = this.step();
      step?.showAddressErrors.set(true);
      step?.flashValidation();
    }
    document
      .getElementById(`chat-order-${issue.section}`)
      ?.scrollIntoView({ block: 'start', behavior: 'smooth' });
  }

  /** Quantity of the summary, in the unit the cart shows. */
  protected quantityOf(item: CartItem): string {
    return item.is_weight_product || isSaleUnitLine(item)
      ? formatSaleQuantity(item)
      : `x${item.quantity}`;
  }

  /** `confirmed`: what the person wants to create again although there is one like it. */
  protected async create(confirmed?: 'order' | 'booking'): Promise<void> {
    if (this.creating() || this.waiting()) return;
    const issue = this.issue();
    if (issue) {
      this.toast.warning(issue.text);
      this.showIssue();
      return;
    }
    const userId = this.storeContext.getUserId();
    if (!userId) {
      this.toast.error('Usuario no identificado.');
      return;
    }
    if (this.pendingBooking()) {
      const booking = await this.createBooking(confirmed === 'booking');
      if (!booking || this.destroyed) return;
      if (!this.wantsOrder()) {
        this.created.emit(booking);
        return;
      }
    }
    await this.createOrder(userId, confirmed === 'order');
  }

  /** Null when it was not created; the reason is already on screen. */
  private async createBooking(confirmDuplicate: boolean): Promise<CreateChatBookingResult | null> {
    const service = this.bookingService();
    const customer = this.customer();
    if (!service || !customer) return null;
    const request = {
      ...bookingRequest(this.booking(), service, this.bookingExtras()),
      customer_id: Number(customer.id),
    };
    const content = JSON.stringify(request);
    this.creating.set(true);
    try {
      const booking = await firstValueFrom(
        this.inbox.createBooking(this.conversation().id, {
          ...request,
          message_ids: this.usedIds().length ? this.usedIds() : this.messageIds(),
          client_request_id: this.requestId,
          ...(confirmDuplicate ? { confirm_duplicate: true } : {}),
        }),
      );
      this.bookingDone.set(booking);
      const at = bookingWhen(booking);
      // An answer that was lost: what the person corrected afterwards is not in it.
      const outdated =
        booking.replayed && [...this.unansweredBookings].some((sent) => sent !== content);
      if (outdated) {
        this.toast.warning(
          `La reserva ${booking.booking_number} ya se había creado para ${at}, sin tus últimos cambios. Revísala en Reservas.`,
        );
      } else {
        this.toast.success(
          booking.replayed
            ? `Esta reserva ya se había creado: ${booking.booking_number} (${at})`
            : `Reserva ${booking.booking_number} creada para ${at}`,
        );
      }
      return booking;
    } catch (error) {
      const { errorCode, details, userMessage } = parseApiError(error);
      if (errorCode === SIMILAR_BOOKING) {
        const found = (details as { bookings?: ChatBookingRef[] } | null)?.bookings;
        this.similarBookings.set(Array.isArray(found) ? found : []);
        this.toast.warning('Ya hay una reserva parecida. Confirma si quieres crear otra.');
        this.showNotice('chat-order-similar-booking');
      } else {
        const status = Number((error as { status?: unknown } | null)?.status) || 0;
        if (status < 400 || status >= 500) this.unansweredBookings.add(content);
        this.toast.error(userMessage);
      }
      return null;
    } finally {
      this.creating.set(false);
    }
  }

  /** With the reservation already made, leaving is the same as having created it. */
  protected close(): void {
    const booking = this.bookingDone();
    if (booking) this.created.emit(booking);
    else this.closed.emit();
  }

  private async createOrder(userId: number, confirmDuplicate: boolean): Promise<void> {
    const isDelivery = this.delivery() === 'delivery';
    const context = isDelivery ? (this.step()?.buildShippingContext() ?? null) : null;
    const rows = this.paymentRows();
    const amounts = paymentAmounts(rows, this.total());
    const partial = partialAmount(rows, this.total());
    const agreed = rows.flatMap((row, index) =>
      row.method_id === null
        ? []
        : [
            {
              store_payment_method_id: row.method_id,
              ...(rows.length > 1 ? { amount: amounts[index] } : partial !== null ? { amount: partial } : {}),
            },
          ],
    );
    // Nobody serves it at a table: the kitchen packs it and hands it over from its screen.
    const takeaway = !isDelivery && this.restaurant.isRestaurantMode();
    const sale = {
      ...this.payments.buildDraftPayload(
        this.cart.state(),
        userId,
        this.orderAlias() || undefined,
        context,
        takeaway,
      ),
      ...(isDelivery ? {} : { delivery_type: 'pickup' }),
    };
    const content = JSON.stringify([sale, agreed]);
    this.creating.set(true);
    this.outOfHours.set(null);
    try {
      const order = await firstValueFrom(
        this.inbox.createOrder(this.conversation().id, {
          message_ids: this.usedIds().length ? this.usedIds() : this.messageIds(),
          client_request_id: this.requestId,
          ...(confirmDuplicate ? { confirm_duplicate: true } : {}),
          agreed_payments: agreed,
          sale,
        }),
      );
      const outdated = order.replayed && [...this.unanswered].some((sent) => sent !== content);
      if (outdated) {
        const next = !this.restaurant.isRestaurantMode()
          ? 'Revísala.'
          : this.sendsItself()
            ? 'Revísala y avísale a cocina: ya pudo haberla recibido.'
            : 'Revísala antes de enviarla a cocina.';
        this.toast.warning(
          `La orden ${order.order_number} ya se había creado sin tus últimos cambios. ${next}`,
        );
      } else {
        this.toast.success(
          order.replayed
            ? `Esta orden ya se había creado: ${order.order_number}`
            : `Orden ${order.order_number} creada`,
        );
      }
      // The kitchen never prepares what the person was correcting.
      if (!outdated && (order.replayed || !isDelivery)) await this.sendToKitchen(order.order_id, order.replayed);
      if (!this.destroyed) this.created.emit(order);
    } catch (error) {
      const { errorCode, details, userMessage } = parseApiError(error);
      const previous = (details as { orders?: ChatOrderRef[] } | null)?.orders;
      if (errorCode === DUPLICATE_ORDER) {
        this.duplicates.set(Array.isArray(previous) ? previous : []);
        this.toast.warning('Estos mensajes ya generaron una orden. Confirma si quieres crear otra.');
        this.showNotice('chat-order-duplicate');
      } else if (errorCode === OUT_OF_HOURS) {
        this.outOfHours.set(userMessage);
        this.showNotice('chat-order-out-of-hours');
      } else {
        const status = Number((error as { status?: unknown } | null)?.status) || 0;
        if (status < 400 || status >= 500) this.unanswered.add(content);
        this.toast.error(userMessage);
      }
    } finally {
      this.creating.set(false);
    }
  }

  /** The notices are at the end of a long window: without this the button looks like it did nothing. */
  private showNotice(id: string): void {
    afterNextRender(
      () => document.getElementById(id)?.scrollIntoView({ block: 'center', behavior: 'smooth' }),
      { injector: this.injector },
    );
  }

  /** QUI-1484: with «Enviar a cocina al pedir» the server sends it when it creates it. */
  private sendsItself(): boolean {
    const auto = this.settings.settings()?.restaurant?.kitchen_auto_fire;
    return auto?.enabled === true && auto.sources?.delivery_chat !== false;
  }

  /**
   * Same as «Crear orden» at the register: in a restaurant the prepared dishes
   * of an order without delivery go to the kitchen right away. When the answer
   * of the creation was lost (`retry`) it sends what had not gone out yet.
   */
  private async sendToKitchen(orderId: number, retry: boolean): Promise<void> {
    if (!this.restaurant.isRestaurantMode()) return;
    if (this.sendsItself()) {
      this.kitchenPrint.followOrder(orderId);
      return;
    }
    // QUI-1507: a printed kitchen ticket may also list products that are not prepared.
    if (
      !retry &&
      !this.kitchenPrint.listsUnprepared() &&
      !this.lines().some((line) => this.cart.product(line.product_id)?.product_type === 'prepared')
    ) {
      return;
    }
    try {
      const order = await firstValueFrom(this.orders.getOrderById(String(orderId)));
      if (retry && (order.delivery_type !== 'pickup' || order.state === 'cancelled')) return;
      const items = (order.order_items ?? []) as unknown as KitchenItem[];
      const ids = items
        .filter(
          (item) =>
            (item.product?.product_type ?? item.product_type ?? item.item_type) === 'prepared' &&
            !item.inventory_consumed_at_fire &&
            !item.skip_kds &&
            !this.cart.leavesFromStock(Number(item.product_id), item.product_variant_id ?? null),
        )
        .map((item) => Number(item.id));
      ids.push(...(order.kitchen_paper_pending_item_ids ?? []));
      if (!ids.length) return;
      const fired = await firstValueFrom(this.restaurant.fireOrderItems(orderId, ids));
      this.kitchenPrint.printAfterFire(fired.kitchen_ticket_ids ?? [fired.kitchen_ticket_id]);
      if (fired.stock_warnings?.length) {
        this.toast.warning(formatStockWarningSummary(fired.stock_warnings));
      }
    } catch {
      this.toast.warning('La orden se creó, pero no se pudo enviar a cocina. Envíala desde la orden.');
    }
  }

  private lineOf(key: string | null): ChatOrderLine | null {
    return key === null ? null : (this.lines().find((line) => line.key === key) ?? null);
  }

  protected async retryPromotions(): Promise<void> {
    await this.cart.loadPromotions();
    if (!this.destroyed) this.reprice();
  }

  private rebuild(lines: ChatOrderLine[], customer: PosCustomer | null, note: string): void {
    this.priced.set(this.cart.rebuild(lines, customer, note));
  }

  /** Products, add-ons or promotions arrived: same lines, new prices. */
  private reprice(): void {
    this.lines.update((lines) => [...lines]);
  }
}

interface KitchenItem {
  id: number | string;
  product_id: number | string | null;
  product_variant_id?: number | null;
  product_type?: string | null;
  item_type?: string | null;
  /** It already went to the kitchen. */
  inventory_consumed_at_fire?: boolean | null;
  skip_kds?: boolean | null;
  product?: { product_type?: string | null } | null;
}

const productIds = (lines: ChatOrderLine[]): number[] =>
  lines.flatMap((line) => (line.product_id === null ? [] : [line.product_id]));

const clean = (value: string | null | undefined): string =>
  (value ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();

/** «Calle 10 #5-20» and «calle 10 5 20» are the same. */
function sameText(saved: string | null | undefined, text: string): boolean {
  return clean(saved) !== '' && clean(saved) === clean(text);
}

/** «Bogotá» is «Bogotá, D.C.» and «Cali» is «Santiago de Cali». */
function sameCity(a: string, b: string): boolean {
  const [one, other] = [` ${clean(a)} `, ` ${clean(b)} `];
  return one.includes(other) || other.includes(one);
}

/** The address was already placed; a reading without city does not change it. */
function samePlace(
  placed: { text: string; city: string | null } | null,
  text: string,
  city: string | null,
): boolean {
  return placed?.text === text && (!city || sameCity(placed.city ?? '', city));
}

interface HandAddress {
  address: AddressPayload;
  /** It is one of the address book of its customer. */
  saved: boolean;
  customer: number | null;
  phone: string | null;
}

/** The cart copies its customer every time it is made again. */
function sameCustomer(a: PosCustomer | null, b: PosCustomer | null): boolean {
  if (!a || !b) return a === b;
  const keys = [...new Set([...Object.keys(a), ...Object.keys(b)])] as Array<keyof PosCustomer>;
  return keys.every((key) => a[key] === b[key]);
}

/** Nothing the delivery form reads from the cart changed. */
function sameShipment(a: CartState, b: CartState): boolean {
  return (
    sameCustomer(a.customer, b.customer) &&
    a.summary.total === b.summary.total &&
    a.items.length === b.items.length &&
    a.items.every((item, index) => {
      const other = b.items[index];
      return (
        item.itemType === other.itemType &&
        item.product.id === other.product.id &&
        item.quantity === other.quantity &&
        item.totalPrice === other.totalPrice
      );
    })
  );
}

/** Same number, with or without the country code. */
function samePhone(a: string | null | undefined, b: string | null | undefined): boolean {
  const [one, other] = [a, b].map((value) => (value ?? '').replace(/\D/g, '').slice(-10));
  return one !== '' && one === other;
}

function saidPayments(draft: ChatOrderDraft | null): string {
  return JSON.stringify((draft?.payments ?? []).map(({ method, amount }) => [clean(method), amount]));
}

function emptyDraft(conversationId: number): ChatOrderDraft {
  return {
    conversation_id: conversationId,
    ai_status: 'unavailable',
    skipped_messages: [],
    existing_orders: [],
    lines: [],
    omitted_lines: [],
    unconfirmed: [],
    customer: { name: null, document: null, phone: null, email: null, phrase: null },
    delivery: { type: null, address: null, city: null, phrase: null },
    payments: [],
    order_note: null,
  };
}
