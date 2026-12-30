import {
  isBookedPlan,
  planBookingFields,
  planNeedsBookingStep,
} from '../../../../../shared/utils/plan-quote.util';
import {
  AppliedLoyaltyReward,
  LoyaltyRewardPickerComponent,
} from '../../../../../public/ecommerce/pages/loyalty/loyalty-reward-picker.component';
import { rewardErrorText } from '../../../../../public/ecommerce/pages/loyalty/loyalty-text.util';
import {
  Component,
  ChangeDetectionStrategy,
  ElementRef,
  OnInit,
  DestroyRef,
  signal,
  computed,
  inject,
  viewChild,
  effect,
  untracked,
} from '@angular/core';
import { takeUntilDestroyed, toObservable } from '@angular/core/rxjs-interop';
import {
  firstValueFrom,
  debounceTime,
  distinctUntilChanged,
  filter,
  finalize,
  merge,
  forkJoin,
  of,
  timeout,
  type Observable,
  type Subscription,
} from 'rxjs';
import { catchError, map, switchMap, tap } from 'rxjs/operators';
import { CommonModule } from '@angular/common';
import { RouterModule, Router, ActivatedRoute } from '@angular/router';
import {
  FormsModule,
  ReactiveFormsModule,
  FormBuilder,
  FormGroup,
  ValidatorFn,
  Validators,
} from '@angular/forms';
import { parseApiError } from '../../../../../core/utils/parse-api-error';
import { CartService, Cart, CartItem } from '../../services/cart.service';
import { StoreUiService } from '../../services/store-ui.service';
import { EcommerceProductOptionsService } from '../../services/ecommerce-product-options.service';
import {
  OrderLineItemComponent,
  cartItemToLineView,
  type OrderLineItemView,
} from '../../components/order-line-item/order-line-item.component';
import { cartLineKey } from '../../utils/cart-line-key.util';
import { formatBookingSchedule } from '../../utils/booking-schedule.util';
import {
  bookingTimes,
  formatArrivalTime,
  isDateOnlyBookingService,
  type ServiceDurationInfo,
} from '../../../store/reservations/utils/service-duration.util';
import { TableContextService } from '../../services/table-context.service';
import {
  rememberGuestContact,
  rememberGuestDraft,
} from '../../utils/guest-contact-memory.util';
import { toWhatsappItems } from '../../utils/whatsapp-items.util';
import { environment } from '../../../../../../environments/environment';
import {
  CheckoutService,
  PaymentMethod,
  CheckoutRequest,
  CheckoutResponse,
  CheckoutShippingAddress,
  GuestCheckoutCustomer,
  BookingSelection,
  WompiWidgetConfig,
  AddiAvailability,
  BankAccountOption,
  DeliveryOption,
  AddressScope,
  WhatsappCheckoutRequest,
  WhatsappCheckoutResponse,
} from '../../services/checkout.service';
import {
  WhatsappOrderMessageOptions,
  WhatsappOrderMessageService,
  WhatsappOrderSummary,
} from '../../services/whatsapp-order-message.service';
import { EcommerceBookingService } from '../../services/ecommerce-booking.service';
import { WompiService } from '../../../../../shared/services/wompi.service';
import { AccountService, Address } from '../../services/account.service';
import { AddiCustomerFormComponent } from '../../../../../shared/components/addi-customer-form/addi-customer-form.component';
import { AddiCustomerDraft, readyAddiCustomer } from '../../../../../shared/utils/addi-customer.util';
import { CustomerAddressPickerComponent } from '../../../../../shared/components/customer-address-picker/customer-address-picker.component';
import { extractApiErrorMessage } from '../../../../../core/utils/api-error-handler';
import { ERROR_MESSAGES } from '../../../../../core/utils/error-messages';
import { focusFirstInvalid } from '../../../../../core/utils/focus-first-invalid';
import { phoneDigitsValidator } from '../../utils/address-validators';
import {
  CatalogQuery,
  CatalogService,
  EcommerceProduct,
} from '../../services/catalog.service';
import {
  CountryService,
  Country,
  Department,
  City,
} from '../../../../../services/country.service';

import { ProductCarouselComponent } from '../../components/product-carousel/product-carousel.component';
import { ProductQuickViewModalComponent } from '../../components/product-quick-view-modal/product-quick-view-modal.component';
import { CheckoutCrossSellPanelComponent } from '../../components/checkout-cross-sell-panel/checkout-cross-sell-panel.component';
import {
  CrossSellConfig,
  crossSellNeedsSelector,
  normalizeCrossSellConfig,
  selectCrossSellSuggestions,
} from '../../../../../shared/utils/checkout-cross-sell.util';
import { BookingSlotPickerComponent } from '../../components/booking-slot-picker/booking-slot-picker.component';
import {
  FulfillmentSlotPickerComponent,
  FulfillmentSlotValue,
} from '../../components/fulfillment-slot-picker/fulfillment-slot-picker.component';
import { StoreBottomBarComponent } from '../../components/store-bottom-bar/store-bottom-bar.component';
import { CartPromotionsComponent } from '../../components/cart-promotions/cart-promotions.component';
import { InputComponent } from '../../../../../shared/components/input/input.component';
import {
  CurrencyPipe,
  CurrencyFormatService,
} from '../../../../../shared/pipes/currency';
import { ButtonComponent } from '../../../../../shared/components/button/button.component';
import { IconComponent } from '../../../../../shared/components/icon/icon.component';
import { WhatsappLogoComponent } from '../../components/whatsapp-logo/whatsapp-logo.component';
import { IconName } from '../../../../../shared/components/icon/icons.registry';
import {
  SelectorComponent,
  SelectorOption,
} from '../../../../../shared/components/selector/selector.component';
import { ToastService } from '../../../../../shared/components/toast/toast.service';
import { isFreeServiceOnlyOrder } from '../../../../../shared/utils/free-service.util';
import { AuthFacade } from '../../../../../core/store';
import { TenantFacade } from '../../../../../core/store/tenant/tenant.facade';
import { GuestCheckoutData } from '../../components/guest-checkout-data-modal/guest-checkout-data-modal.component';
import { GuestCheckoutFormComponent } from '../../components/guest-checkout-form/guest-checkout-form.component';
import { cartTaxIncluded } from '../../utils/cart-tax.util';
import { ToggleComponent } from '../../../../../shared/components/toggle/toggle.component';
import {
  MARKETING_CONSENT_COPY,
  MarketingConsentPayload,
} from '../../../../../shared/constants/marketing-consent.constants';
import { ConsentToggle } from '../../../../../shared/utils/consent-toggle.util';
import { PaymentInstructionsModalComponent } from '../../components/payment-instructions-modal/payment-instructions-modal.component';
import { LocationPermissionModalComponent } from '../../components/location-permission-modal/location-permission-modal.component';
import { WhatsappFallbackModalComponent } from '../../components/whatsapp-fallback-modal/whatsapp-fallback-modal.component';
import { WhatsappBarButtonComponent } from '../../components/whatsapp-bar-button/whatsapp-bar-button.component';
import { AddressMapPickerComponent } from '../../components/address-map-picker/address-map-picker.component';
import {
  GeolocationError,
  GeolocationService,
} from '../../services/geolocation.service';
import {
  GeocodingService,
  GeocodePrecision,
} from '../../services/geocoding.service';

import { homeDeliveryRequiresLocation } from '../../../../../shared/utils/home-delivery-location.util';

/** r5 P1-2: a plan in the cart without the people (or event) chosen in /book. */
const PLAN_NEEDS_BOOKING_MESSAGE =
  'Elige personas y fecha del plan antes de pagar.';

/** PR #2011 r5 m1: pedido por WhatsApp a una dirección sin envío. */
const WHATSAPP_NO_COVERAGE_MESSAGE =
  'Sin cobertura de envío a esa dirección: elige Recoger en tienda o cambia la dirección.';

/** La tarifa elegida dejó de servir entre cotizar y confirmar. */
const SHIPPING_CHANGED_CODES: readonly string[] = [
  'ECOM_CHECKOUT_003',
  'ORD_SHIP_RATE_MISMATCH_001',
];

/** Domicilio por distancia sin punto: «Continuar» y el pedido directo (r6 M1). */
const LOCATION_REQUIRED_MESSAGE =
  'Necesitamos tu ubicación exacta para calcular el envío. Marca el punto en el mapa o usa tu ubicación automática.';

const UNLOCATED_ADDRESS_WARNING =
  'No pudimos ubicar tu dirección automáticamente. Marca tu ubicación en el mapa para calcular la tarifa de envío.';

// Regla compartida con el POS (hotfix pos-cliente): vive en shared/utils.
export { homeDeliveryRequiresLocation };

/** Result of one line quote: its price, a plan quote error, or nothing to show. */
type QuoteOutcome = [string, number] | { key: string; error: string } | null;
@Component({
  selector: 'app-checkout',
  standalone: true,
  imports: [
    LoyaltyRewardPickerComponent,
    CommonModule,
    RouterModule,
    FormsModule,
    ReactiveFormsModule,
    ProductCarouselComponent,
    ProductQuickViewModalComponent,
    CheckoutCrossSellPanelComponent,
    InputComponent,
    CurrencyPipe,
    ButtonComponent,
    IconComponent,
    WhatsappLogoComponent,
    SelectorComponent,
    BookingSlotPickerComponent,
    FulfillmentSlotPickerComponent,
    GuestCheckoutFormComponent,
    ToggleComponent,
    PaymentInstructionsModalComponent,
    CustomerAddressPickerComponent,
    AddiCustomerFormComponent,
    CartPromotionsComponent,
    StoreBottomBarComponent,
    LocationPermissionModalComponent,
    WhatsappFallbackModalComponent,
    WhatsappBarButtonComponent,
    AddressMapPickerComponent,
    OrderLineItemComponent,
  ],
  templateUrl: './checkout.component.html',
  styleUrls: ['./checkout.component.scss'],
  styles: [
    `
      /* Paso 10 — overlay de éxito pedido→detalle (900-1200ms). Reutiliza
         la clase del overlay de pago del scss; aquí solo el acento de éxito. */
      .order-success-overlay {
        animation: order-success-in 0.25s ease-out;
      }
      .order-success-overlay .success-icon {
        color: var(--vx-success-text, var(--color-success));
        filter: drop-shadow(0 2px 12px rgba(0, 0, 0, 0.45));
      }
      .order-success-overlay .success-title {
        margin: 0;
        font-size: var(--fs-lg);
        font-weight: var(--fw-bold);
      }
      .order-success-overlay .success-sub {
        margin: 0;
        font-size: var(--fs-sm);
        opacity: 0.85;
      }
      @keyframes order-success-in {
        from {
          opacity: 0;
        }
        to {
          opacity: 1;
        }
      }
      @media (prefers-reduced-motion: reduce) {
        .order-success-overlay {
          animation: none;
        }
      }
    `,
  ],
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class CheckoutComponent implements OnInit {
  readonly cart = signal<Cart | null>(null);
  /** Líneas del resumen con su vista neutra (nota incluida). */
  readonly summary_lines = computed(() => {
    const quotes = this.rental_quotes();
    return (this.cart()?.items ?? []).map((item) => {
      const selection = this.bookingSelections().get(this.getBookingKey(item));
      const view = {
        ...cartItemToLineView(item),
        schedule: selection
          ? formatBookingSchedule(
              selection.date,
              selection.start_time,
              selection.end_time,
            ) || null
          : null,
      };
      const quote = quotes[this.getBookingKey(item)];
      return {
        item,
        key: this.lineKey(item),
        // A station rental costs the quote of its booked slot, the price checkout charges (S18).
        view: this.summaryLineView(
          view,
          quote,
          this.plan_quote_errors()[this.getBookingKey(item)],
          item.quantity,
          this.planLineState(item),
        ),
      };
    });
  });

  /**
   * r5 P2-1: true while a plan quote is on its way. «Pagar» waits for it: until then the
   * total is the catalog price of one package, not what the server charges.
   */
  readonly plan_quote_loading = signal(false);

  /** r5 P1-2: plan lines still without the people (or event) chosen in `/book`. */
  readonly plan_items_needing_booking = computed(() => {
    const selections = this.bookingSelections();
    return (this.cart()?.items ?? []).filter((item) =>
      planNeedsBookingStep(
        item.product,
        item.variant,
        selections.get(this.getBookingKey(item)),
      ),
    );
  });

  /** r5 P1-2: the plan line has no people yet; the template links it to `/book`. */
  isPlanNeedingBooking(item: CartItem): boolean {
    return planNeedsBookingStep(
      item.product,
      item.variant,
      this.bookingSelections().get(this.getBookingKey(item)),
    );
  }

  /** Plan line state for the summary note: not a plan, waiting for /book, or quoting. */
  private planLineState(item: CartItem): 'none' | 'needs_booking' | 'quoting' {
    if (!isBookedPlan(item.product, item.variant)) return 'none';
    return this.isPlanNeedingBooking(item) ? 'needs_booking' : 'quoting';
  }

  /**
   * r4 P2-3: why the server could not price a plan line (closed day, event full...), keyed
   * by booking key. The line shows it and «Pagar» stays disabled until the quote answers.
   */
  readonly plan_quote_errors = signal<Record<string, string>>({});

  private summaryLineView(
    view: OrderLineItemView,
    quote: number | undefined,
    planError: string | undefined,
    quantity: number,
    planState: 'none' | 'needs_booking' | 'quoting' = 'none',
  ): OrderLineItemView {
    if (planError)
      return { ...view, priceNote: planError, priceNoteTone: 'error' };
    // r5 P3-2: inside the checkout the plan price is being calculated, not «at checkout».
    if (quote == null && planState === 'needs_booking') {
      return {
        ...view,
        priceNote: 'Elige personas y fecha para ver el precio',
        priceNoteTone: 'error',
      };
    }
    if (quote == null && planState === 'quoting') {
      return {
        ...view,
        priceNote: 'Calculando precio…',
        priceNoteTone: 'muted',
      };
    }
    if (quote == null) return view;
    return {
      ...view,
      unitPrice: quote,
      lineTotal: quote * quantity,
      priceNote: null,
    };
  }

  /** Quote of each station rental in the cart, keyed by booking key (S18). */
  readonly rental_quotes = signal<Record<string, number>>({});

  /** What the quotes add over the cart price, which prices a time-rated rental without its slot. */
  readonly rental_quote_delta = computed(() => {
    const quotes = this.rental_quotes();
    return (this.cart()?.items ?? []).reduce((sum, item) => {
      const quote = quotes[this.getBookingKey(item)];
      return quote == null
        ? sum
        : sum + (quote - (Number(item.unit_price) || 0)) * item.quantity;
    }, 0);
  });
  /** Línea cuya nota se está guardando (atenúa la fila). */
  readonly note_saving_key = signal<string | null>(null);
  readonly payment_methods = signal<PaymentMethod[]>([]);
  readonly addresses = signal<Address[]>([]);

  readonly selected_payment_method_id = signal<number | null>(null);
  readonly selected_address_id = signal<number | null>(null);
  readonly use_new_address = signal(false);
  readonly save_new_address = signal(true);
  readonly is_authenticated = signal(false);

  // ========== GEO-LOCATION (explicit-trigger map pin) ===  // GPS is NEVER requested automatically — only via the map's "Ubicarme"
  // control (`AddressMapPickerComponent.locateRequested`). The map/GPS path
  // is a ONE-WAY sink into latitude/longitude; it never rewrites the address
  // text fields. The written address is the sole source of truth and drives
  // the map via forward-geocode (see `forwardGeocodeFromForm`).
  /** Controls the location-permission modal visibility. */
  readonly show_location_modal = signal(false);
  /** Current map center / captured coordinate (never rendered as text). */
  readonly map_center = signal<{ lat: number; lng: number } | null>(null);
  /**
   * Non-blocking notice shown under the map when the typed address could not
   * be located (forward-geocode returned null/error). Cleared as soon as a
   * geocode succeeds or the user moves the pin manually.
   */
  readonly addressWarning = signal<string | null>(null);

  /**
   * GAP 2 (2026-09-27) — static prompt shown next to the
   * `app-address-map-picker` rendered alongside a SAVED address that has no
   * resolved coordinate (`!hasResolvedCoords()`, see template). A plain
   * constant (not a signal) since the wording never varies — visibility is
   * entirely controlled by the block's own `!hasResolvedCoords()` gate, so
   * this never needs to react on its own.
   */
  readonly savedAddressMapWarningText =
    'No pudimos ubicar esta dirección automáticamente. Marca tu ubicación en el mapa para calcular la tarifa de envío.';

  /**
   * Paso 8 (precision UX) — how precise the LAST resolved coordinate is,
   * per the backend's `ForwardGeocodeResult.precision`. `null` while nothing
   * has resolved yet. Purely informational: it never blocks Continuar/submit.
   */
  readonly geocodePrecision = signal<GeocodePrecision | null>(null);
  /** Canonical address label the last forward-geocode matched, for display. */
  readonly geocodeLabel = signal<string | null>(null);

  /**
   * Chip de carga (2026-09-27) — reference count of forward-geocode requests
   * currently in flight, either from the written address
   * (`forwardGeocodeFromForm`) or from a saved address without resolved
   * coords (`ensureSavedAddressCoords`). Exposed as `isLocatingAddress` below.
   *
   * A COUNTER, not a plain boolean: neither caller runs its geocode through
   * `switchMap` (both are only coalesced by an 800ms `debounceTime` upstream,
   * see `setupLocationData`), so two requests CAN overlap when the backend
   * cascade is slow (its own budget is up to 15s, see
   * `vendix-address-geocoding`). A plain boolean flipped to `false` in the
   * first request's `finalize` would go stuck-false while a SECOND, still
   * pending request is the one whose result actually matters. Counting
   * in-flight requests and reading "any pending" avoids that stale-false
   * flicker without a switchMap rewrite.
   */
  private readonly locatingRequestCount = signal(0);
  /** True while a forward-geocode for the address/map is in flight (see doc above). */
  readonly isLocatingAddress = computed<boolean>(
    () => this.locatingRequestCount() > 0,
  );

  /**
   * True once the buyer has explicitly placed the pin themselves (map
   * drag/click or accepted GPS fix). While true, a forward-geocode from
   * typing city/department must NOT overwrite the buyer's coordinate —
   * only editing `address_line1` again resets this, since that means the
   * buyer is describing a different location.
   */
  readonly pinConfirmed = signal(false);
  /** Briefly true to nudge the map (scroll + highlight) on low-precision hits. */
  readonly mapHighlight = signal(false);

  /**
   * Precision badge shown near the address field/map. `pinConfirmed` always
   * wins — a buyer-placed pin is more trustworthy than any geocoder guess.
   * Returns `null` when there is nothing to show yet.
   */
  readonly precisionBadge = computed<{
    text: string;
    icon: IconName;
    tone: 'success' | 'info' | 'warning';
  } | null>(() => {
    if (this.pinConfirmed()) {
      return {
        text: 'Punto confirmado en el mapa',
        icon: 'check-circle-2',
        tone: 'success',
      };
    }
    switch (this.geocodePrecision()) {
      case 'exact':
        return {
          text: 'Ubicación exacta',
          icon: 'check-circle-2',
          tone: 'success',
        };
      case 'interpolated':
        return {
          text: 'Ubicación aproximada a la placa',
          icon: 'map-pin',
          tone: 'info',
        };
      case 'intersection':
        return { text: 'Ubicada en la esquina', icon: 'map-pin', tone: 'info' };
      case 'street':
        return {
          text: 'Solo encontramos la calle — confirma el punto en el mapa',
          icon: 'alert-triangle',
          tone: 'warning',
        };
      case 'area':
        return {
          text: 'Solo encontramos el barrio o sector — confirma el punto en el mapa',
          icon: 'alert-triangle',
          tone: 'warning',
        };
      default:
        return null;
    }
  });

  /** Mirror of the selected country code so the template can branch reactively (zoneless). */
  readonly selected_country_code = signal('CO');
  /** True when Colombia is selected — drives department/city dropdowns vs free-text. */
  readonly isColombia = computed(() => this.selected_country_code() === 'CO');
  /** Signal mirror of address_form.validity (FormGroup.valid is not reactive in zoneless). */
  readonly addressFormValid = signal(false);
  /**
   * Revision counter bumped on every address_form value change. Reading it in
   * `currentAddressKey()` makes the (non-reactive) form value trackable.
   */
  private readonly addressFormRev = signal(0);

  onItemNoteChange(item: CartItem, note: string | null): void {
    const key = this.lineKey(item);
    this.note_saving_key.set(key);
    const result = this.cart_service.updateItemNotes(item, note);
    if (result) {
      result.subscribe({
        next: () => this.note_saving_key.set(null),
        error: (err: unknown) => {
          this.note_saving_key.set(null);
          this.toast.error(parseApiError(err).userMessage);
        },
      });
    } else {
      this.note_saving_key.set(null);
    }
  }

  /**
   * Identidad de la línea (producto:variante:tarifa) para el `track` del
   * resumen. `CartService` ya la rellena en `line_key`; el fallback la
   * recalcula para que el `@for` nunca reciba `undefined`.
   */
  lineKey(item: CartItem): string {
    return (
      item.line_key ??
      cartLineKey(
        item.product_id,
        item.product_variant_id,
        item.price_tier?.id ?? null,
        item.options?.option_ids,
      )
    );
  }

  address_form!: FormGroup;
  readonly notes = signal('');
  /**
   * QUI-1217: permisos de marketing del comprador. Con sesión se muestran
   * los guardados en la tienda; solo se envía lo que el comprador cambia,
   * así quien se dio de baja no vuelve a quedar aceptado sin tocar nada.
   */
  readonly consentCopy = MARKETING_CONSENT_COPY;
  readonly contact_consent = new ConsentToggle();
  readonly smart_ads_consent = new ConsentToggle();
  /**
   * Optional coupon code typed by the customer. We only send the raw string
   * to the backend; totals are recomputed there. Empty string = no coupon.
   */
  readonly coupon_code = signal('');
  /** QUI-1492: el premio en uso. Viaja como cupón: por eso no se junta con otro. */
  readonly loyalty_reward = signal<AppliedLoyaltyReward | null>(null);

  readonly etaPreview = signal<{
    readyAt: string;
    deliveredAt: string;
    prepMinutes: number;
    transitMinutes: number;
  } | null>(null);
  readonly etaLabel = computed(() => {
    const eta = this.etaPreview();
    if (!eta) return '';
    if (this.selected_shipping_method_id) {
      const totalMin = eta.prepMinutes + eta.transitMinutes;
      return `Entrega estimada: ~${totalMin} min`;
    }
    return `Listo en ~${eta.prepMinutes} min`;
  });

  readonly is_loading = signal(true);
  readonly is_submitting = signal(false);
  readonly error_message = signal('');
  readonly invoicingEnabled = signal(false);

  /**
   * CP-tienda-checkout-whatsapp (anotación 2): `true` cuando se llega con
   * `?channel=whatsapp` desde "Finalizar por WhatsApp". El flujo es el MISMO
   * (misma validación, cálculo y orden); solo el post-éxito cambia: resumen
   * + deep-link a `wa.me` con automensaje de la compra.
   */
  readonly is_whatsapp_channel = signal(false);

  // ========== WHATSAPP LOCATION FALLBACK ===  // Distinct from `is_whatsapp_channel` above (that one is the explicit
  // "Finalizar por WhatsApp" entry point). This fallback instead offers
  // WhatsApp as a rescue path from INSIDE the normal home-delivery flow,
  // only when the buyer could not be located on the map at all.
  /** Controls the WhatsApp-fallback modal visibility. */
  readonly show_whatsapp_fallback_modal = signal(false);
  /** True while the fallback order is being submitted (modal loading state). */
  readonly whatsapp_fallback_submitting = signal(false);

  /**
   * True when the store both enabled WhatsApp checkout and configured a
   * number — same reading `cart.component.ts:81` (`whatsappEnabled()`) uses.
   * `getCurrentDomainConfig()` looks like a plain method but internally reads
   * `tenant_facade.domainConfig`, a `toSignal()`-backed signal, so wrapping
   * it in `computed()` here is fully zoneless-reactive (vendix-zoneless-signals):
   * no plain field is read by this computed.
   */
  readonly canUseWhatsappFallback = computed<boolean>(() => {
    const checkout =
      this.tenant_facade.getCurrentDomainConfig()?.customConfig?.ecommerce
        ?.checkout;
    return !!checkout?.whatsapp_checkout && !!checkout?.whatsapp_number?.trim();
  });

  /**
   * «Continuar por WhatsApp» dentro del checkout (barra en celular, botonera
   * en escritorio): misma regla que «Finalizar por WhatsApp» del carrito
   * (activo + número) y oculto si ya se está en el canal WhatsApp.
   */
  readonly canSwitchToWhatsapp = computed<boolean>(
    () => this.canUseWhatsappFallback() && !this.is_whatsapp_channel(),
  );

  /**
   * r6 n2: el pedido por WhatsApp se está creando (o recotizando antes de
   * crearlo): los botones «Continuar por WhatsApp» muestran carga.
   */
  readonly whatsappSubmitting = computed<boolean>(
    // r8 n1: solo el pedido por WhatsApp (recotización previa incluida), no
    // un «Confirmar Pedido» normal: ese ya los deshabilita sin spinner.
    () =>
      this.whatsapp_direct_pending() ||
      this.whatsapp_fallback_submitting() ||
      this.store_ui.whatsappOrderInFlight(),
  );

  /** r8 n1: `submitDirectWhatsappOrder` en curso (validación y recotización). */
  private readonly whatsapp_direct_pending = signal(false);

  // Wompi Widget
  readonly isWompiPayment = signal(false);
  readonly wompiWidgetLoading = signal(false);

  /**
   * Canal WhatsApp: Wompi cobra en su widget y nunca abre WhatsApp, así que
   * ahí no se puede usar para confirmar. La tarjeta se muestra deshabilitada
   * con un aviso en línea; fuera del canal no cambia nada.
   * Solo se bloquea si hay OTRO método: si Wompi es el único, el comprador
   * no tendría salida, así que se paga con Wompi como antes (con aviso).
   */
  readonly wompiBlockedByWhatsapp = computed<boolean>(() => {
    if (!this.is_whatsapp_channel()) return false;
    const methods = this.payment_methods();
    return (
      methods.some((m) => this.isWompiMethod(m)) &&
      methods.some((m) => !this.isWompiMethod(m) && m.type !== 'addi')
    );
  });

  /** Canal WhatsApp y Wompi es el único método de la tienda. */
  readonly wompiOnlyInWhatsapp = computed<boolean>(() => {
    if (!this.is_whatsapp_channel()) return false;
    const methods = this.payment_methods();
    return (
      methods.some((m) => this.isWompiMethod(m)) &&
      methods.every((m) => this.isWompiMethod(m) || m.type === 'addi')
    );
  });

  readonly wompiWhatsappNotice =
    'Para enviar tu pedido por WhatsApp elige otro método de pago.';

  readonly wompiOnlyWhatsappNotice =
    'Esta tienda solo recibe pagos en línea con Wompi: pagas aquí y la tienda recibe tu pedido al aprobarse el pago.';

  isWompiMethod(method: PaymentMethod | undefined): boolean {
    return method?.type === 'wompi' || method?.provider === 'wompi';
  }

  // QUI-1406 · Addi: its page opens after creating the order, which waits for its notice.
  readonly isAddiPayment = computed(
    () => this.selectedPaymentMethodObj()?.type === 'addi',
  );
  /** What Addi says of the current total; null while it is being asked. */
  readonly addiAvailability = signal<AddiAvailability | null>(null);
  readonly addiCustomer = signal<AddiCustomerDraft>({});
  readonly addiCustomerErrorsVisible = signal(false);
  /** Order already created whose Addi page could not be opened: retrying never makes another. */
  private addiOrder: {
    orderId: number | null;
    token: string | null;
    request: string;
    /** Of another purchase: it never stops this one. */
    earlier?: boolean;
  } | null = null;

  /** Why Addi cannot be chosen now, to say it in its card. */
  addiNotice(): string | null {
    if (this.is_whatsapp_channel()) return this.wompiWhatsappNotice;
    const availability = this.addiAvailability();
    if (!availability) return 'Consultando con Addi…';
    return availability.available ? null : availability.message;
  }

  /** Tarjeta de pago no elegible: Wompi en canal WhatsApp, o Addi con su motivo. */
  isPaymentMethodDisabled(method: PaymentMethod): boolean {
    if (method.type === 'addi') return this.addiNotice() !== null;
    return this.wompiBlockedByWhatsapp() && this.isWompiMethod(method);
  }

  /**
   * Paso 10 (roku-shop-checkout) — overlay de éxito entre `response.success`
   * y el `navigate` al detalle, en ambas ramas (normal y Wompi). ~1000ms.
   */
  readonly showOrderSuccessOverlay = signal(false);

  // Payment instructions modal + receipt file (bank_transfer)
  readonly show_payment_instructions_modal = signal(false);
  readonly payment_receipt_file = signal<File | null>(null);
  /** Bumped to ask the payment modal to scroll to and focus the receipt upload. */
  readonly payment_receipt_reveal_token = signal(0);
  readonly payment_instructions_acknowledged = signal(false);
  readonly selectedPaymentMethodObj = computed(
    () =>
      this.payment_methods().find(
        (m) => m.id === this.selected_payment_method_id(),
      ) ?? null,
  );
  /** Solo la transferencia abre el modal: el datáfono se paga al recibir o recoger. */
  readonly requiresPaymentInstructions = computed(
    () => this.selectedPaymentMethodObj()?.type === 'bank_transfer',
  );
  /**
   * True cuando el método actual es transferencia Y la tienda marcó el
   * soporte como obligatorio (`ecommerce.checkout.require_payment_receipt`).
   * Datáfono (voucher) no pide ni ofrece soporte.
   * Ausente/false ⇒ comprobante opcional (flujo actual sin cambios).
   */
  readonly requiresPaymentReceipt = computed(() =>
    this.checkout_service.requiresPaymentReceiptFor(
      this.selectedPaymentMethodObj()?.type,
    ),
  );

  // ====== Cuentas bancarias (bank_transfer) ======
  /**
   * Cuenta bancaria destino seleccionada por el cliente. Se inicializa al
   * cargar el catálogo del método y se persiste en el `CheckoutRequest` para
   * que el backend la valide con `resolveAndValidateBankAccount`.
   *
   * Permanece en `null` cuando el método no requiere cuenta o cuando el
   * backend devuelve `[]` (caso legacy: la tienda aún no configuró cuentas).
   * En ese último escenario el modal sigue mostrando `payment_instructions`
   * para no romper el flujo existente.
   */
  readonly selected_bank_account_id = signal<number | null>(null);

  /**
   * Cache de cuentas por método (`method_id → accounts[]`). La entrada se
   * setea al cargar y se conserva durante toda la sesión de checkout para
   * que cambiar de método y volver no dispare un refetch. El modal abre
   * instantáneamente con las cuentas cacheadas.
   */
  readonly bankAccountsByMethod = signal<Map<number, BankAccountOption[]>>(
    new Map(),
  );

  /**
   * Lista de cuentas correspondiente al método actualmente seleccionado.
   * Devuelve `[]` cuando el método no es `bank_transfer`/`voucher`, cuando
   * aún no se cargaron las cuentas, o cuando el backend devolvió catálogo
   * vacío.
   */
  readonly currentBankAccounts = computed<BankAccountOption[]>(() => {
    const methodId = this.selected_payment_method_id();
    if (methodId == null) return [];
    return this.bankAccountsByMethod().get(methodId) ?? [];
  });

  /** True mientras se carga el catálogo de cuentas del método actual. */
  readonly loadingBankAccounts = signal(false);

  /**
   * Disables the "Confirmar Pedido" button when the order cannot be placed
   * in a valid state. For physical-item carts the user must have a shipping
   * method selected; when no shipping options come back from the calculator
   * (e.g. the tenant has no shipping zone configured for the picked city),
   * we block the button so the user does not hit a 400 from the backend.
   */
  readonly canConfirmOrder = computed(() => {
    if (this.is_submitting() || this.wompiWidgetLoading()) return false;
    // A plan line the server could not price cannot be charged (r4 P2-3).
    if (Object.keys(this.plan_quote_errors()).length > 0) return false;
    // r5 P1-2 / P2-1: a plan without its people, or still being quoted, cannot be charged.
    if (
      this.plan_items_needing_booking().length > 0 ||
      this.plan_quote_loading()
    )
      return false;
    if (!this.cartHasOnlyServices) {
      // Carrito tiene ítems físicos: necesita método de envío seleccionado
      // y al menos una opción de la zona correspondiente.
      if (this.shipping_options().length === 0) return false;
      if (this.selected_shipping_method_id == null) return false;
    }
    return true;
  });

  // Flag to prevent cart-empty redirect after successful checkout
  private orderPlaced = false;

  readonly step = signal(1);

  /**
   * Progreso del checkout en % (0–100) para el relleno verde del header.
   * step / totalSteps → el paso final (Confirmar) llega a 100%. Depende del
   * signal step(), por lo que recalcula en cada avance/retroceso.
   */
  readonly checkoutProgress = computed(() => {
    const total = this.totalSteps;
    const current = Math.min(this.step(), total);
    return Math.round((current / total) * 100);
  });

  /** True al alcanzar el paso final (Confirmar): header se pone 100% verde. */
  readonly isCheckoutComplete = computed(() => this.step() >= this.totalSteps);

  // ========== BOOKING ===  /** Booking selections keyed by product and variant, so variant services do not overwrite each other. */
  /**
   * Mapa de selección de reserva por cart item (`product_id:variant_id`).
   * Envuelto en `signal` para que los `@let _bookingForItem =
   * preBookedSelectionFor(item)` del template y la tarjeta resumen
   * "Reserva confirmada" se re-rendericen cuando el cliente cambia la
   * modalidad desde el toggle inline. Sin el signal, el Map mutaba
   * silenciosamente y el resumen quedaba con el `service_location_type`
   * viejo.
   */
  bookingSelections = signal<Map<string, BookingSelection>>(new Map());

  /** True when cart has at least one bookable service */
  get cartHasBookableServices(): boolean {
    return this.cart_service.hasBookableServices();
  }

  /** Returns the bookable cart items */
  get bookableItems(): CartItem[] {
    return this.cart_service.getBookableItems();
  }

  /**
   * Dynamic step calculation:
   * - Services-only + no booking: Payment(1), Confirm(2)
   * - Services-only + booking: Booking(1), Payment(2), Confirm(3)
   * - Physical + no booking: Address(1), Payment(2), Confirm(3)
   * - Physical + booking: Address(1), Booking(2), Payment(3), Confirm(4)
   */
  get bookingStep(): number | null {
    if (!this.cartHasBookableServices) return null;
    return this.cartHasOnlyServices ? 1 : 2;
  }

  get totalSteps(): number {
    let steps = this.cartHasOnlyServices ? 2 : 3; // base steps
    if (this.cartHasBookableServices) steps++;
    return steps;
  }

  /** True when all bookable items have a slot selected */
  get allBookingSlotsSelected(): boolean {
    if (!this.cartHasBookableServices) return true;
    const bookableItems = this.bookableItems;
    return (
      bookableItems.every((item) =>
        this.bookingSelections().has(this.getBookingKey(item)),
      ) && this.plan_items_needing_booking().length === 0
    );
  }

  /** Franja de pedido programado elegida (null = pedido normal). */
  readonly scheduled_slot = signal<FulfillmentSlotValue | null>(null);

  /** True when all cart items are services (no physical products) */
  get cartHasOnlyServices(): boolean {
    return this.cart_service.hasOnlyServices();
  }

  /** True when the cart has at least one physical product */
  get cartHasPhysicalItems(): boolean {
    return this.cart_service.hasPhysicalItems();
  }

  // Recommendations
  readonly recommendedProducts = signal<EcommerceProduct[]>([]);
  readonly quickViewOpen = signal(false);

  // ========== VENTA CRUZADA «¿Se te olvidó algo?» (QUI-1138) ==========
  /** Panel abierto antes de entrar al pago. */
  readonly crossSellOpen = signal(false);
  readonly crossSellTitle = signal('');
  readonly crossSellProducts = signal<EcommerceProduct[]>([]);
  /** Productos que el cliente agregó desde el panel (botón «Agregado»). */
  readonly crossSellAddedIds = signal<number[]>([]);
  readonly crossSellAddingId = signal<number | null>(null);
  /** Subtotal del carrito, en vivo mientras el cliente agrega. */
  readonly crossSellSubtotal = computed(() => {
    const cart = this.cart();
    if (!cart) return 0;
    return (cart.promotion_discount ?? 0) > 0
      ? (cart.promotional_subtotal ?? cart.subtotal)
      : cart.subtotal;
  });
  /** El paso se ofrece una sola vez por visita al checkout. */
  private crossSellOffered = false;
  /**
   * Consulta de sugerencias en vuelo: frena un segundo «Continuar» y lo
   * muestra cargando para que no parezca que no responde.
   */
  readonly crossSellChecking = signal(false);
  /** Recotizando el envío tras agregar desde el panel. */
  readonly crossSellContinuing = signal(false);
  /** Paso de pago al abrir el panel; si cambia, el carrito cambió de forma. */
  private crossSellPaymentStepAtOpen: number | null = null;
  readonly selectedProductSlug = signal<string | null>(null);

  // Location data (Country API)
  readonly countries = signal<Country[]>([]);
  readonly departments = signal<Department[]>([]);
  readonly cities = signal<City[]>([]);
  readonly loading_departments = signal(false);
  readonly loading_cities = signal(false);

  /**
   * Cobertura de municipio único (plan checkout-cobertura-ciudad-unica):
   * alcance que expone el backend y estado de "dirección fijada".
   * `scope_focus` es SOLO visual (encuadre del mapa): jamás alimenta
   * `map_center`, latitude/longitude ni la cotización.
   */
  readonly address_scope = signal<AddressScope | null>(null);
  readonly scope_locked = signal(false);
  readonly scope_focus = signal<{ lat: number; lng: number } | null>(null);
  readonly show_postal_code = computed(
    () => !this.scope_locked() || !!this.address_scope()?.postal_code_relevant,
  );

  private destroyRef = inject(DestroyRef);
  /** Host element, used by `focusFirstInvalid` to scroll/focus the first invalid field. */
  private readonly host = inject(ElementRef<HTMLElement>);
  private catalogService = inject(CatalogService);
  private readonly product_options = inject(EcommerceProductOptionsService);
  private countryService = inject(CountryService);
  private currencyService = inject(CurrencyFormatService);
  private toast = inject(ToastService);
  private whatsappMessage = inject(WhatsappOrderMessageService);
  private wompiService = inject(WompiService);
  private auth_facade = inject(AuthFacade);
  private tenant_facade = inject(TenantFacade);
  private geolocation = inject(GeolocationService);
  private geocoding = inject(GeocodingService);
  // QR dine-in (Step 8): slider must NOT re-add in mesa-mode — the
  // originating product-card has already routed via the mesa chokepoint.
  private tableContext = inject(TableContextService);
  private booking_service = inject(EcommerceBookingService);
  private store_ui = inject(StoreUiService);
  /**
   * QUI-1227 (decisión 12): los datos del comprador sin cuenta se piden en
   * el paso 1 del checkout (`app-guest-checkout-form`), sin ventana. Se leen
   * al avanzar del paso 1 y otra vez al confirmar.
   */
  readonly guestForm = viewChild(GuestCheckoutFormComponent);
  /** Título de la dirección: destino al elegir «Envío a domicilio». */
  private readonly deliveryAddressTitle =
    viewChild<ElementRef<HTMLElement>>('deliveryAddressTitle');

  /** QUI-1227 · 13A: impuestos en el resumen (ajuste de tienda, oculto por defecto). */
  showTaxBreakdown(): boolean {
    return (
      this.tenant_facade.getCurrentDomainConfig()?.customConfig?.ecommerce
        ?.checkout?.show_tax_breakdown === true
    );
  }

  /**
   * Impuestos ya incluidos en los productos del carrito (informativo). El
   * cupón del checkout baja el total y, en la misma proporción, el impuesto.
   */
  readonly taxIncluded = computed(() =>
    cartTaxIncluded(this.cart(), this.couponDiscount()),
  );
  private guest_checkout_data: GuestCheckoutData | null = null;

  /**
   * Pending timer for an AUTOMATIC map-scroll request (owner decision
   * 2026-09-27, see {@link focusMapHint}). Restarted per request, cancelled
   * the moment the buyer edits the address again.
   */
  private autoMapFocusTimer: ReturnType<typeof setTimeout> | null = null;
  /** Detaches the one-shot `blur` listener from the "not while typing" rule. */
  private autoMapFocusBlurCleanup: (() => void) | null = null;
  /**
   * Rule 4: an AUTOMATIC scroll happens at most once per component instance.
   * Plain field, not a signal — nothing in the template reads it.
   */
  private autoMapFocusDone = false;
  /**
   * Address key for which the automatic GPS request was already attempted:
   * at most one request per distinct address (not per instance).
   */
  private autoLocateAttemptedKey: string | null = null;
  /** A geocode miss whose warning waits for the first auto-focus to show. */
  private pendingAddressWarning = false;
  /** Deferred auto-locate (see {@link scheduleAutoLocate}). */
  private autoLocateTimer: ReturnType<typeof setTimeout> | null = null;
  private autoLocateBlurCleanup: (() => void) | null = null;
  /** Address key that failed to geocode when the auto-locate was scheduled. */
  private autoLocateFailedKey: string | null = null;

  constructor(
    private cart_service: CartService,
    private checkout_service: CheckoutService,
    private account_service: AccountService,
    private router: Router,
    private route: ActivatedRoute,
    private fb: FormBuilder,
  ) {
    // Limpieza del debounce de recotización al salir del checkout.
    this.destroyRef.onDestroy(() => {
      if (this.shipping_fetch_timer) clearTimeout(this.shipping_fetch_timer);
      if (this.order_success_timer) clearTimeout(this.order_success_timer);
      // Rule 3 cleanup (owner, 2026-09-27): an already-scheduled setTimeout
      // and a `blur` listener are not rxjs subscriptions and survive destroy
      // on their own — clear them explicitly.
      this.clearPendingAutoMapFocus();
      this.cancelScheduledAutoLocate();
    });
    this.initForm();
    this.watchRentalQuotes();

    // CP-tienda-checkout-whatsapp (C.2): recotización de fondo del domicilio
    // (ver `runHomeQuoteEffect`).
    effect(() => this.runHomeQuoteEffect());

    // Owner directive: whenever the "Solo encontramos la calle/el barrio"
    // badge shows (warning tone) and no pin is confirmed, ask for the device
    // location — once per distinct address (see `autoLocateAttemptedKey`).
    // scheduleAutoLocate debounces and restarts on repeated calls.
    effect(() => {
      const badge = this.precisionBadge();
      const pinned = this.pinConfirmed();
      if (badge?.tone === 'warning' && !pinned) {
        untracked(() => this.scheduleAutoLocate());
      }
    });

    // Canal WhatsApp + Wompi elegido (o preseleccionado al cargar métodos):
    // se limpia la selección para que el comprador elija otro método (solo
    // si lo hay; ver `wompiBlockedByWhatsapp`).
    effect(() => {
      if (this.wompiBlockedByWhatsapp() && this.isWompiPayment()) {
        untracked(() => {
          this.selected_payment_method_id.set(null);
          this.isWompiPayment.set(false);
        });
      }
    });

    // QUI-1406: cada total nuevo se consulta con Addi (mínimo y máximo).
    effect((onCleanup) => {
      if (!this.payment_methods().some((m) => m.type === 'addi')) return;
      const total = this.checkoutTotal();
      untracked(() => this.addiAvailability.set(null));
      if (!(total > 0)) return;
      let request: Subscription | undefined;
      let timer: ReturnType<typeof setTimeout>;
      const ask = (retries: number) => {
        // Without limits Addi did not answer: it is asked again a few times.
        const show = (answer: AddiAvailability) => {
          this.addiAvailability.set(answer);
          if (!answer.available && answer.max_amount === null && retries > 0) {
            timer = setTimeout(() => ask(retries - 1), 15_000);
          }
        };
        request = this.checkout_service.addiAvailability(total).subscribe({
          next: ({ data }) => show(data),
          error: () =>
            show({
              available: false,
              message: 'Addi no está disponible en este momento. Elige otro medio de pago.',
              min_amount: null,
              max_amount: null,
            }),
        });
      };
      timer = setTimeout(() => ask(4), 400);
      onCleanup(() => {
        clearTimeout(timer);
        request?.unsubscribe();
      });
    });
    // Addi elegido (o preseleccionado) que no se puede usar: se elige otro método.
    effect(() => {
      const unusable =
        this.is_whatsapp_channel() || this.addiAvailability()?.available === false;
      if (unusable && this.isAddiPayment()) {
        untracked(() => this.selected_payment_method_id.set(null));
      }
    });
    effect(() => {
      if (this.isAddiPayment()) untracked(() => this.prefillAddiCustomer());
    });

    // El teléfono de la dirección solo se valida con sesión (sin ella no se ve).
    effect(() => {
      this.is_authenticated();
      untracked(() =>
        this.address_form.get('phone_number')?.updateValueAndValidity(),
      );
    });

    // Cobertura de municipio único: re-aplica la precarga al activar la
    // dirección nueva (o al llegar el alcance). No toca direcciones guardadas.
    effect(() => {
      const scope = this.address_scope();
      const fresh = this.use_new_address();
      untracked(() => {
        if (scope?.single_municipality && fresh) {
          void this.applyAddressScope();
        }
      });
    });

    // QUI-883: vista previa del descuento del cupón con debounce. Lee como
    // deps solo signals (código + líneas del carrito); el fetch corre
    // untracked y revalida vigencia al disparar.
    effect(() => {
      const code = this.coupon_code().trim().toUpperCase();
      const items = this.cart()?.items ?? [];
      untracked(() => {
        if (this.coupon_preview_timer) clearTimeout(this.coupon_preview_timer);
        // Una respuesta del código o del carrito anterior no cambia el total.
        this.coupon_preview_request?.unsubscribe();
        if (code.length < 3 || items.length === 0) {
          this.couponPreviewAmount.set(0);
          this.couponPreviewLoading.set(false);
          this.couponPreviewReason.set(null);
          return;
        }
        const payloadItems = items.map((i) => ({
          product_id: i.product_id,
          ...(i.product_variant_id != null
            ? { product_variant_id: i.product_variant_id }
            : {}),
          quantity: i.quantity,
        }));
        this.coupon_preview_timer = setTimeout(() => {
          if (this.coupon_code().trim().toUpperCase() !== code) return;
          this.couponPreviewLoading.set(true);
          this.coupon_preview_request = this.checkout_service
            .previewCouponDiscount(
              { coupon_code: code, items: payloadItems },
              this.loyalty_reward()?.card_token,
            )
            .pipe(takeUntilDestroyed(this.destroyRef))
            .subscribe({
              next: (res) => {
                if (res?.data?.valid) {
                  this.couponPreviewAmount.set(
                    Number(res.data.discount_amount) || 0,
                  );
                  this.couponPreviewReason.set(null);
                } else {
                  this.couponPreviewAmount.set(0);
                  const reasonCode = res?.data?.reason;
                  this.couponPreviewReason.set(
                    rewardErrorText(reasonCode) ||
                      (reasonCode && ERROR_MESSAGES[reasonCode]) ||
                      'Este cupón no aplica a tu compra.',
                  );
                }
                this.couponPreviewLoading.set(false);
              },
              error: () => {
                this.couponPreviewAmount.set(0);
                this.couponPreviewReason.set(
                  'No se pudo validar el cupón. Inténtalo de nuevo.',
                );
                this.couponPreviewLoading.set(false);
              },
            });
        }, 600);
      });
    });
  }

  ngOnInit(): void {
    // Asegurar que la moneda esté cargada para mostrar precios correctamente
    this.currencyService.loadCurrency();

    // Canal reactivo (no solo snapshot): si el componente se reutiliza entre
    // navegaciones carrito→checkout, el snapshot quedaría obsoleto y el
    // wa.me se abriría (o no) en el flujo equivocado (auditoría D.3).
    this.route.queryParamMap
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((params) => {
        this.is_whatsapp_channel.set(params.get('channel') === 'whatsapp');
      });

    this.auth_facade.isAuthenticated$
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((isAuthenticated) =>
        this.is_authenticated.set(isAuthenticated),
      );

    this.setupLocationData();
    this.loadData();
    if (this.relatedProductsEnabled()) {
      this.loadRecommendations();
    }

    // FormGroup.valid no es reactivo en zoneless: reflejamos su estado en una
    // signal para que `canProceedFromAddress` y el botón "Continuar" reaccionen.
    this.address_form.statusChanges
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe(() => this.addressFormValid.set(this.address_form.valid));
    this.addressFormValid.set(this.address_form.valid);
    this.address_form.valueChanges
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe(() => this.addressFormRev.update((v) => v + 1));

    this.checkout_service
      .getInvoicingEligibility()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((r) => this.invoicingEnabled.set(r.invoicing_enabled));
  }

  /**
   * Restores a pending booking selection from sessionStorage (set by BookingComponent).
   * Automatically pre-fills the booking slot for the bookable service in the cart.
   */
  private restorePendingBooking(): void {
    try {
      // Buscamos primero el formato nuevo (`pending_bookings` Map); si no
      // existe, caemos al legacy (`pending_booking` single) — sesiones
      // anteriores al fix siguen teniendo entries válidos bajo la clave
      // vieja y la migración las trae al Map nuevo.
      let stored = sessionStorage.getItem('pending_bookings');
      if (!stored) {
        stored = sessionStorage.getItem('pending_booking');
        if (!stored) return;
      }

      const parsed = JSON.parse(stored);
      // El formato nuevo es un Map keyed por `${product_id}:${variant_id}`.
      // Si sessionStorage tiene el formato viejo (un único objeto bajo la
      // clave legacy `pending_booking`), lo migramos al Map y borramos
      // la clave vieja.
      const bookingsMap: Record<string, Record<string, any>> | null =
        this.isBookingMap(parsed) ? parsed : this.migrateLegacyPendingBooking();
      if (!bookingsMap) {
        sessionStorage.removeItem('pending_bookings');
        return;
      }

      // CRITICAL: bail out if the cart is empty. The cart service may still
      // be hydrating from the backend (race condition). The subscribe in
      // loadData() will call us again on the next emission with the real cart.
      const cartItems = this.cart()?.items ?? [];
      if (cartItems.length === 0) return;

      const newSelections = new Map(this.bookingSelections());
      const validKeys = new Set<string>();

      for (const [key, booking] of Object.entries(bookingsMap)) {
        if (!booking['product_id'] || !booking['date']) {
          // Entry malformada — la saltamos (no la borramos, podrían
          // haber otras válidas en el Map).
          continue;
        }

        const cartItem = cartItems.find(
          (item) =>
            item.product_id === booking['product_id'] &&
            (booking['product_variant_id']
              ? item.product_variant_id === booking['product_variant_id']
              : true),
        );
        if (!cartItem) {
          // El producto no está en el carrito — entry stale, la dejamos
          // (puede re-emerger si el cliente vuelve a agregarlo).
          continue;
        }
        // QUI-1090 F3-1 / P1-1: only a service booked by date travels without time.
        const times = bookingTimes(booking['start_time'], booking['end_time']);
        if (!times.start_time && !isDateOnlyBookingService(cartItem.product))
          continue;

        newSelections.set(this.getBookingKey(cartItem), {
          product_id: booking['product_id'],
          product_variant_id: booking['product_variant_id'],
          station_id: booking['station_id'],
          date: booking['date'],
          ...times,
          provider_id: booking['provider_id'],
          provider_name: booking['provider_name'],
          service_location_type: booking['service_location_type'],
          service_address_id: booking['service_address_id'],
          service_address_label: booking['service_address_label'],
          // Group package (plan): people and event travel to `bookings[]`; the server prices them.
          ...planBookingFields(booking),
          notes: booking['notes'],
        });
        validKeys.add(key);
      }

      this.bookingSelections.set(newSelections);

      // NO borramos `pending_bookings` después de restaurar — si el cliente
      // sale a /cart y vuelve, queremos volver a poblar `bookingSelections`
      // desde el mismo origen. Solo limpiamos en el catch (JSON corrupto)
      // o cuando TODAS las entries son inválidas/stale. La señal
      // `bookingSelections` es la fuente de verdad DURANTE la sesión del
      // checkout; `pending_bookings` es el backup que persiste entre tabs.
      if (validKeys.size === 0) {
        sessionStorage.removeItem('pending_bookings');
      }
    } catch {
      sessionStorage.removeItem('pending_bookings');
    }
  }

  /**
   * Type guard: el Map nuevo es un objeto plano cuyas keys son
   * `${product_id}:${variant_id}` y cuyos values son objetos con
   * `product_id`. El formato legacy era un objeto único con `product_id`
   * directamente.
   */
  private isBookingMap(
    value: unknown,
  ): value is Record<string, Record<string, any>> {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      return false;
    }
    const entries = Object.values(value as Record<string, unknown>);
    if (entries.length === 0) return true; // Map vacío es válido
    // Tomamos la primera entry y verificamos que sea un objeto con product_id
    // (no un objeto con campos del booking directo).
    const first = entries[0] as Record<string, unknown>;
    return !!(first && typeof first === 'object' && 'product_id' in first);
  }

  /**
   * Migra el formato legacy `pending_booking` (objeto único) al nuevo
   * `pending_bookings` (Map). Devuelve el Map migrado o null si no hay
   * legacy entry válido.
   */
  private migrateLegacyPendingBooking(): Record<
    string,
    Record<string, any>
  > | null {
    try {
      const legacy = sessionStorage.getItem('pending_booking');
      if (!legacy) return null;
      const booking = JSON.parse(legacy);
      // QUI-1090 (r2-P3-2): no time required here; the restore step drops a
      // timeless entry unless its service is booked by date.
      if (!booking['product_id'] || !booking['date']) {
        sessionStorage.removeItem('pending_booking');
        return null;
      }
      const key = `${booking['product_id']}:${booking['product_variant_id'] ?? 'base'}`;
      sessionStorage.setItem(
        'pending_bookings',
        JSON.stringify({ [key]: booking }),
      );
      sessionStorage.removeItem('pending_booking');
      return { [key]: booking };
    } catch {
      sessionStorage.removeItem('pending_booking');
      return null;
    }
  }

  initForm(): void {
    this.address_form = this.fb.group({
      address_line1: [
        '',
        [
          Validators.required,
          Validators.minLength(5),
          Validators.maxLength(150),
        ],
      ],
      address_line2: ['', [Validators.maxLength(100)]],
      city: [{ value: '', disabled: true }, Validators.required],
      state_province: [{ value: '', disabled: true }, Validators.required],
      country_code: ['CO', Validators.required],
      postal_code: ['', [Validators.maxLength(20)]],
      phone_number: [
        '',
        // Invitado: el campo no se ve; su número se valida en «Tus datos».
        [
          Validators.required,
          Validators.pattern(/^[\d+#*\s()-]*$/),
          phoneDigitsValidator(),
        ].map(
          (validator): ValidatorFn =>
            (control) => (this.is_authenticated() ? validator(control) : null),
        ),
      ],
      // Hidden coordinates captured via the opt-in map picker. No validators so
      // they never affect address_form.valid nor canProceedFromAddress.
      latitude: [null as number | null],
      longitude: [null as number | null],
    });
  }

  private setupLocationData(): void {
    // Load countries
    this.countries.set(this.countryService.getCountries());

    // Setup listeners
    const countryControl = this.address_form.get('country_code');
    const depControl = this.address_form.get('state_province');
    const cityControl = this.address_form.get('city');

    countryControl?.valueChanges
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((code: string) => {
        this.selected_country_code.set(code || '');
        if (code === 'CO') {
          // Flujo con dropdowns (API Colombia)
          this.cities.set([]);
          depControl?.setValue('');
          cityControl?.setValue('');
          cityControl?.disable({ emitEvent: false });
          this.loadDepartments();
        } else {
          // Países sin API de dep/ciudad: inputs de texto libre, requeridos.
          this.departments.set([]);
          this.cities.set([]);
          depControl?.setValue('');
          cityControl?.setValue('');
          depControl?.enable({ emitEvent: false });
          cityControl?.enable({ emitEvent: false });
        }
      });

    depControl?.valueChanges
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((depId: any) => {
        if (depId) {
          const numericDepId = Number(depId);
          if (!isNaN(numericDepId)) {
            this.loadCities(numericDepId);
          }
        } else {
          this.cities.set([]);
          cityControl?.setValue('');
          cityControl?.disable({ emitEvent: false });
        }
      });

    // Re-fetch shipping options when the user picks a new city. The
    // `nextStep` flow still calls loadShippingOptions on Address→Payment,
    // but this lets the "no options" state show up in real time without
    // requiring the user to advance steps. The 300ms debounce coalesces
    // rapid clicks on the city dropdown.
    cityControl?.valueChanges
      .pipe(
        debounceTime(300),
        distinctUntilChanged(),
        // Owner directive (change #2): sin coords resueltas no se cotiza ni
        // en silencio — mostrar un costo de zona aquí sería exactamente la
        // tarifa por defecto que ya no debe verse antes de tener un punto.
        filter(
          () =>
            !this.cartHasOnlyServices &&
            this.address_form.valid &&
            this.hasQuotableLocation(),
        ),
        takeUntilDestroyed(this.destroyRef),
      )
      // `notify: false` — esto corre mientras el comprador todavía está
      // eligiendo la ciudad. Actualiza el estado de cobertura en silencio; el
      // aviso explícito se da al intentar avanzar, no mientras tipea.
      .subscribe(() => this.loadShippingOptions(false));

    // Editing the street line invalidates a previously buyer-confirmed pin —
    // the buyer is describing a (possibly different) location, so the next
    // forward-geocode below must be allowed to move the pin again. This runs
    // UNDEBOUNCED (every keystroke) so `pinConfirmed` flips to false well
    // before the 800ms debounce below fires the actual geocode.
    this.address_form
      .get('address_line1')
      ?.valueChanges.pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe(() => this.pinConfirmed.set(false));

    // Forward-geocode what the customer TYPES so the map re-centers on it. The
    // reverse-geocode fill uses `emitEvent: false`, so only genuine typing
    // reaches here — a map/GPS result never re-triggers this. 800ms debounce
    // coalesces keystrokes; the backend proxy caches per query.
    this.address_form
      .get('address_line1')
      ?.valueChanges.pipe(
        debounceTime(800),
        distinctUntilChanged(),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe((line1: string) => this.forwardGeocodeFromForm(line1));

    // Also re-trigger the forward geocode when city or department changes —
    // a finer administrative division changes where the geocoder should look,
    // even if the street line1 text itself did not change.
    const cityChanges = cityControl?.valueChanges;
    const depChanges = depControl?.valueChanges;
    if (cityChanges && depChanges) {
      merge(cityChanges, depChanges)
        .pipe(
          debounceTime(800),
          distinctUntilChanged(),
          takeUntilDestroyed(this.destroyRef),
        )
        .subscribe(() =>
          this.forwardGeocodeFromForm(
            this.address_form.get('address_line1')?.value ?? null,
          ),
        );
    }

    // Rule 2 of the auto-scroll gate (owner, 2026-09-27): cancel a pending
    // AUTOMATIC map-scroll timer the instant address_line1/city/department
    // change — it was waiting on the address as it stood before, not on
    // whatever gets typed next. Deliberately NOT debounced: it must react on
    // every keystroke, unlike the geocode triggers above.
    merge(
      this.address_form.get('address_line1')!.valueChanges,
      cityControl!.valueChanges,
      depControl!.valueChanges,
    )
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe(() => this.clearPendingAutoMapFocus());

    // Load departments for default country
    this.loadDepartments();
  }

  /**
   * Geocodes the free-text address being typed → coordinate, and re-centers the
   * map on it (dropping the marker). Query = line1 + city + department, plus
   * "Colombia" appended only when the country is CO (or not yet chosen).
   * Moving the map this way does NOT emit `located`, so it never fights the
   * one-way map→form coordinate sink. The resolved point is stored silently
   * on the hidden lat/lng controls — text fields are NEVER rewritten from
   * here. When the address cannot be located, sets a non-blocking
   * `addressWarning` instead of blocking the flow (geocoding failures never
   * block per `vendix-address-geocoding`).
   *
   * Paso 8: bails out entirely when `pinConfirmed()` is true — the buyer
   * already placed (or GPS-confirmed) an exact pin, and a coarser text
   * geocode (e.g. triggered by a city/department change) must never yank it
   * back. Editing `address_line1` is the only thing that resets the flag
   * (see the raw subscription in `setupLocationData`).
   */
  private forwardGeocodeFromForm(line1: string | null): void {
    if (this.pinConfirmed()) return;
    // Tarifa fija: no se geocodifica ni se avisa «no pudimos ubicar»; el
    // mapa queda opcional (un pin marcado por el comprador sí se guarda).
    if (!this.homeRequiresLocation()) {
      this.addressWarning.set(null);
      this.pendingAddressWarning = false;
      // The street changed and the buyer did not pin it: a previous point
      // belongs to another address and must not reach the order snapshot.
      if (
        this.address_form.get('latitude')?.value != null ||
        this.address_form.get('longitude')?.value != null
      ) {
        this.clearGeocodedCoords();
      }
      return;
    }

    const base = (
      line1 ??
      this.address_form.get('address_line1')?.value ??
      ''
    ).trim();
    if (base.length < 5) return;

    const countryCode = (
      this.address_form.get('country_code')?.value ?? ''
    ).trim();
    const cityValue = this.address_form.get('city')?.value;
    const stateValue = this.address_form.get('state_province')?.value;

    const cityName = this.isColombia()
      ? (this.cities().find((c) => c.id === Number(cityValue))?.name ?? '')
      : String(cityValue ?? '').trim();
    const stateName = this.isColombia()
      ? (this.departments().find((d) => d.id === Number(stateValue))?.name ??
        '')
      : String(stateValue ?? '').trim();

    // Owner decision 2026-09-27: never geocode a partial address. The street
    // line alone almost never matches, and a premature miss only flashed the
    // "no pudimos ubicar" warning while the buyer was still filling the form.
    if (!countryCode || !cityName || !stateName) {
      this.addressWarning.set(null);
      this.pendingAddressWarning = false;
      return;
    }

    const parts = [base, cityName, stateName].filter(Boolean);
    if (countryCode === 'CO') parts.push('Colombia');
    const query = parts.join(', ');

    // Pass city/state as separate params (when resolved) instead of relying
    // on the backend splitting them out of `query` by commas, which breaks
    // if the customer's free-text address itself contains a comma.
    this.locatingRequestCount.update((n) => n + 1);
    this.geocoding
      .forward(query, {
        city: cityName || undefined,
        state: stateName || undefined,
      })
      .pipe(
        takeUntilDestroyed(this.destroyRef),
        // Runs on next/error AND on early unsubscribe (component destroyed
        // mid-flight) — the chip never gets stuck showing "Ubicando...".
        finalize(() =>
          this.locatingRequestCount.update((n) => Math.max(0, n - 1)),
        ),
      )
      .subscribe({
        next: (res) => {
          // Fixed-rate store learned while this geocode was in flight: its
          // result (for a possibly older address) is not used.
          if (!this.homeRequiresLocation()) return;
          if (res?.lat == null || res?.lng == null) {
            this.handleUnresolvedGeocode();
            return;
          }
          const coords = { lat: res.lat, lng: res.lng };
          // 'area' = city/vereda centroid, NOT a resolved point for pricing
          // (bug reported E2E 2026-09-27: a nonsense rural address resolved
          // to the city centroid and silently quoted/charged from there).
          // Center the map near the city so the buyer can find themselves,
          // but never write the centroid into lat/lng — treat it exactly
          // like an unresolved geocode (explicit warning + "Usar mi
          // ubicación automática" + focusMapHint), so it can never quote or
          // block-pass Continuar on its own.
          if (res.precision === 'area') {
            this.map_center.set(coords);
            this.handleUnresolvedGeocode();
            return;
          }
          this.map_center.set(coords);
          this.addressWarning.set(null);
          this.pendingAddressWarning = false;
          this.geocodePrecision.set(res.precision ?? null);
          this.geocodeLabel.set(res.label ?? null);
          // Persist the point silently (never shown as text).
          this.address_form
            .get('latitude')
            ?.setValue(coords.lat, { emitEvent: false });
          this.address_form
            .get('longitude')
            ?.setValue(coords.lng, { emitEvent: false });
          // H2: el forward-geocode tardío invalida la cotización sellada sin
          // coords (el setValue silencioso no dispara el effect por sí solo).
          this.bumpCoordsVersion();
          // Low-precision hit and no manual confirmation yet: nudge the
          // buyer to check the pin — non-blocking, never stops Continuar.
          if (res.precision === 'street') {
            this.focusMapHint('auto');
            // Only the street resolved, not the full address: still ask for
            // GPS, deferred until typing settles.
            this.scheduleAutoLocate();
          } else {
            // Good precision (exact/interpolated/intersection): located.
            this.cancelScheduledAutoLocate();
          }
        },
        error: () => {
          // Forward-geocode failed → leave the map as-is; manual form works.
          this.handleUnresolvedGeocode();
        },
      });
  }

  /**
   * Forward-geocode returned nothing usable (null result or request error):
   * clear any previously-resolved coordinate so checkout never quotes or
   * saves a point that belongs to a DIFFERENT address the buyer already
   * moved past, show the explicit "no pudimos ubicar" warning (with the
   * "Usar mi ubicación automática" CTA rendered alongside it in the
   * template), and pull the map into view. Owner directive (change #2): home
   * delivery must NEVER fall back to a silent zone rate here — `coords_version`
   * bumping also flips `hasResolvedCoords()` to false, which blocks Continuar
   * and suppresses auto-quoting until the buyer resolves a point (map pin or
   * GPS). The GPS request itself is deferred via {@link scheduleAutoLocate}
   * so a half-typed address does not trigger the native prompt.
   */
  private handleUnresolvedGeocode(): void {
    this.clearGeocodedCoords();
    // Tarifa fija (las formas de entrega llegaron con el geocode en vuelo):
    // nada que pedir, ni aviso ni foco al mapa.
    if (!this.homeRequiresLocation()) return;
    // The warning slot sits above the address fields on mobile, so inserting
    // it mid-typing shifted the field under the buyer's thumb: until the
    // first auto-focus fires it is held back and shown together with it.
    if (this.autoMapFocusDone) {
      this.addressWarning.set(UNLOCATED_ADDRESS_WARNING);
    } else {
      this.pendingAddressWarning = true;
    }
    this.focusMapHint('auto');
    this.scheduleAutoLocate();
  }

  /**
   * Deferred GPS request for an address the map could not find. The
   * forward-geocode runs after every typing pause, so a half-typed address
   * ("Calle 1") fails even when the final one resolves: asking for GPS right
   * away popped the native prompt mid-typing. Instead: remember the failed
   * address key, restart a 1500 ms wait on every new miss (a later resolved
   * geocode cancels it via {@link cancelScheduledAutoLocate}), and if the
   * buyer is still typing in a field of this host when it fires, wait for
   * that field's `blur` (same approach as {@link runAutoMapFocus}).
   */
  private scheduleAutoLocate(): void {
    if (
      this.autoLocateAttemptedKey ===
        (this.currentAddressKey() ?? '__nokey__') ||
      this.pinConfirmed()
    ) {
      return;
    }
    this.cancelScheduledAutoLocate();
    this.autoLocateFailedKey = this.currentAddressKey();
    this.autoLocateTimer = setTimeout(() => {
      this.autoLocateTimer = null;
      this.runScheduledAutoLocate();
    }, 1500);
  }

  private runScheduledAutoLocate(): void {
    const active = document.activeElement;
    // Wait only while the buyer is still typing the ADDRESS line; moving on to
    // phone/apartment means the address is final, so ask right away.
    if (
      active instanceof HTMLElement &&
      this.isTextEntryInsideHost(active) &&
      !!active.closest('[formcontrolname="address_line1"]')
    ) {
      const onBlur = () => {
        active.removeEventListener('blur', onBlur);
        this.autoLocateBlurCleanup = null;
        // Next tick: `activeElement` is still <body> during `blur`.
        this.autoLocateTimer = setTimeout(() => {
          this.autoLocateTimer = null;
          this.runScheduledAutoLocate();
        }, 0);
      };
      active.addEventListener('blur', onBlur, { once: true });
      this.autoLocateBlurCleanup = () =>
        active.removeEventListener('blur', onBlur);
      return;
    }
    if (
      this.selected_delivery() === 'home' &&
      this.homeRequiresLocation() &&
      (!this.hasResolvedCoords() ||
        this.geocodePrecision() === 'street' ||
        this.geocodePrecision() === 'area') &&
      !this.pinConfirmed() &&
      this.currentAddressKey() === this.autoLocateFailedKey &&
      this.autoLocateGateOpen()
    ) {
      void this.maybeAutoRequestLocation();
    }
  }

  /**
   * Written-address gate for the auto-locate. A SAVED address is already
   * complete, and `autoMapFocusGateOpen()` reads the NEW-address form (which
   * would block it forever), so it is skipped when `!use_new_address()`.
   */
  private autoLocateGateOpen(): boolean {
    return !this.use_new_address() || this.autoMapFocusGateOpen();
  }

  /** Cancels the pending auto-locate timer and/or its `blur` listener. */
  private cancelScheduledAutoLocate(): void {
    if (this.autoLocateTimer != null) {
      clearTimeout(this.autoLocateTimer);
      this.autoLocateTimer = null;
    }
    this.autoLocateBlurCleanup?.();
    this.autoLocateBlurCleanup = null;
  }

  /**
   * Owner directive: ask for the device location ONLY when the final address
   * cannot be found on the map or only its street resolved (`street`
   * precision); never when it resolves well (exact/intersection). Called deferred from {@link scheduleAutoLocate} once typing settles
   * on a still-unlocated address, and with `bypassGate` from `onMapFailed`.
   * Acts only once per instance, for home delivery
   * and once the minimal address is typed (never prompts on 2 letters).
   * - `granted`/`prompt` → request GPS directly (native browser prompt, no
   *   priming modal).
   * - `denied`/`unsupported` → WhatsApp fallback when the store offers it and
   *   the address has no resolved coords; otherwise nothing (the orange warning already guides the buyer).
   */
  private async maybeAutoRequestLocation(
    opts: { bypassGate?: boolean } = {},
  ): Promise<void> {
    const attemptKey = this.currentAddressKey() ?? '__nokey__';
    if (this.autoLocateAttemptedKey === attemptKey) return;
    if (this.selected_delivery() !== 'home') return;
    // Tarifa fija: la ubicación no cambia el precio, no se pide GPS.
    if (!this.homeRequiresLocation()) return;
    // `bypassGate`: with the map failed the written-address gate is moot —
    // GPS is the only way left to locate the buyer.
    if (!opts.bypassGate && !this.autoLocateGateOpen()) return;
    this.autoLocateAttemptedKey = attemptKey;
    const state = await this.geolocation.getPermissionState();
    if (state === 'granted' || state === 'prompt') {
      void this.requestGeolocation();
    } else {
      this.openWhatsappFallbackIfNeeded();
    }
  }

  /**
   * The address map definitively failed to render (`(mapFailed)` of
   * `<app-address-map-picker>`, emitted once). Without a map the buyer cannot
   * pin a point, so for home delivery without coords GPS is requested right
   * away (bypassing the written-address gate, sharing the single-attempt
   * `autoLocateAttemptedKey` guard).
   */
  onMapFailed(): void {
    this.map_failed.set(true);
    if (this.selected_delivery() === 'home' && !this.hasQuotableLocation()) {
      void this.maybeAutoRequestLocation({ bypassGate: true });
    }
  }

  /**
   * WhatsApp is the LAST resort: only when the location is unusable AND the
   * address has no resolved coords (so the rate cannot be computed) AND the
   * store offers the fallback. Callers invoke it only on the denied /
   * unsupported / insecure-context paths. Returns true when the modal opened.
   */
  private openWhatsappFallbackIfNeeded(): boolean {
    if (!this.canUseWhatsappFallback() || this.hasQuotableLocation()) {
      return false;
    }
    this.show_whatsapp_fallback_modal.set(true);
    return true;
  }

  /**
   * Clears any previously-resolved coordinate so checkout never quotes or
   * saves a point that belongs to a DIFFERENT address the buyer already
   * moved past. Bumping `coords_version` re-evaluates the quote — with no
   * client coords, `hasResolvedCoords()` turns false and blocks auto-quoting
   * and Continuar for home delivery (owner directive, change #2).
   */
  private clearGeocodedCoords(): void {
    this.address_form.get('latitude')?.setValue(null, { emitEvent: false });
    this.address_form.get('longitude')?.setValue(null, { emitEvent: false });
    this.geocodePrecision.set(null);
    this.geocodeLabel.set(null);
    this.bumpCoordsVersion();
  }

  /**
   * Pulls the map into view and pulses it briefly so the buyer notices there
   * is something to do there — reused both for a low-precision geocode hit
   * (`street`/`area`, non-blocking nudge) and for an unresolved geocode
   * (`handleUnresolvedGeocode`, where Continuar IS blocked until a point is
   * confirmed). Purely visual: never itself blocks or unblocks anything.
   * A no-op when no map is mounted (e.g. saved-address view).
   *
   * `mode` (owner decision 2026-09-27): a debounced forward-geocode fires
   * after every typing pause, and a partial address that fails used to
   * scroll the page out from under the buyer's thumb mid-keystroke — worse
   * on mobile with the keyboard open. `'auto'` (a geocode result — never a
   * click) goes through {@link requestAutoMapFocus}'s gate/debounce/typing
   * check/once-only rules; `'user'` (a click: "Usar mi ubicación
   * automática", Continuar, or declining the WhatsApp fallback) scrolls
   * immediately, exactly like before. The highlight pulse always runs
   * immediately either way.
   */
  private focusMapHint(mode: 'auto' | 'user' = 'user'): void {
    this.mapHighlight.set(true);
    if (mode === 'auto') {
      this.requestAutoMapFocus();
    } else {
      // A click is not a race with typing: surface any held-back warning
      // (it carries the "Usar mi ubicación automática" CTA) right away.
      if (this.pendingAddressWarning) {
        this.addressWarning.set(UNLOCATED_ADDRESS_WARNING);
        this.pendingAddressWarning = false;
      }
      this.scrollToMapAnchor();
    }
    setTimeout(() => this.mapHighlight.set(false), 2000);
  }

  /** Rule 2: 500ms debounce, restarted on every new AUTOMATIC request. Never
   *  scrolls synchronously; only ever schedules {@link runAutoMapFocus}. */
  private requestAutoMapFocus(): void {
    if (this.autoMapFocusDone) return;
    this.clearPendingAutoMapFocus();
    this.autoMapFocusTimer = setTimeout(() => {
      this.autoMapFocusTimer = null;
      this.runAutoMapFocus();
    }, 500);
  }

  /**
   * Rule 1 — required-fields gate: department, city and a real address line
   * must ALL be filled before an automatic scroll is allowed. Re-checked
   * both when the timer fires and again on `blur` (see
   * {@link runAutoMapFocus}), since the address can still be incomplete at
   * either point.
   */
  private autoMapFocusGateOpen(): boolean {
    const state = String(
      this.address_form.get('state_province')?.value ?? '',
    ).trim();
    const city = String(this.address_form.get('city')?.value ?? '').trim();
    const line1 = String(
      this.address_form.get('address_line1')?.value ?? '',
    ).trim();
    return state.length > 0 && city.length > 0 && line1.length >= 5;
  }

  /**
   * Runs when the 500ms timer elapses, and again from the one-shot `blur`
   * listener it may attach (rule 3). If the buyer is still typing in a text
   * field inside THIS component when the timer fires, the scroll is
   * deferred to that field's `blur` instead of firing on top of them.
   */
  private runAutoMapFocus(): void {
    if (this.autoMapFocusDone || !this.autoMapFocusGateOpen()) return;
    const active = document.activeElement;
    if (active instanceof HTMLElement && this.isTextEntryInsideHost(active)) {
      this.clearPendingAutoMapFocus();
      const onBlur = () => {
        active.removeEventListener('blur', onBlur);
        this.autoMapFocusBlurCleanup = null;
        // Next tick: `activeElement` is still <body> during `blur`. If focus
        // just moved to another field of this form, keep waiting on that one.
        setTimeout(() => this.runAutoMapFocus(), 0);
      };
      active.addEventListener('blur', onBlur, { once: true });
      this.autoMapFocusBlurCleanup = () =>
        active.removeEventListener('blur', onBlur);
      return;
    }
    if (this.pendingAddressWarning) {
      this.addressWarning.set(UNLOCATED_ADDRESS_WARNING);
      this.pendingAddressWarning = false;
    }
    this.scrollToMapAnchor();
    this.autoMapFocusDone = true; // Rule 4 — never again for this instance.
  }

  /**
   * Text-entry elements the "not while typing" rule waits out: text-like
   * `<input>` types (or no `type` attribute, which defaults to `text`),
   * `<textarea>`, and `contenteditable` — but only inside THIS component's
   * host, so focus elsewhere on the page never blocks the scroll.
   */
  private isTextEntryInsideHost(el: HTMLElement): boolean {
    if (!this.host.nativeElement.contains(el)) return false;
    if (el.isContentEditable) return true;
    if (el.tagName === 'TEXTAREA') return true;
    if (el.tagName !== 'INPUT') return false;
    const type = (el.getAttribute('type') || 'text').toLowerCase();
    return ['text', 'search', 'tel', 'email', 'number'].includes(type);
  }

  /** The actual scroll, shared by the automatic (gated) and user-initiated
   *  paths. `setTimeout(0)` because the map wrapper renders on the next tick. */
  private scrollToMapAnchor(): void {
    setTimeout(() => {
      this.host.nativeElement
        .querySelector('.address-map-anchor')
        ?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }, 0);
  }

  /** Cancels the pending timer and/or detaches the `blur` listener, if any. */
  private clearPendingAutoMapFocus(): void {
    if (this.autoMapFocusTimer != null) {
      clearTimeout(this.autoMapFocusTimer);
      this.autoMapFocusTimer = null;
    }
    this.autoMapFocusBlurCleanup?.();
    this.autoMapFocusBlurCleanup = null;
  }

  /**
   * "Usar mi ubicación automática" CTA next to the unresolved-geocode
   * warning: re-focuses the map (in case the buyer scrolled away) and opens
   * the SAME existing GPS consent flow as the map's own "Ubicarme" control
   * (`onLocateRequested` → `show_location_modal` → `requestGeolocation`).
   */
  useAutoLocation(): void {
    this.focusMapHint('user');
    void this.onLocateRequested();
  }

  private async loadDepartments(): Promise<void> {
    const ctrl = this.address_form.get('state_province');
    ctrl?.disable({ emitEvent: false });
    this.loading_departments.set(true);
    this.departments.set(await this.countryService.getDepartments());
    this.loading_departments.set(false);
    if (this.departments().length > 0) ctrl?.enable({ emitEvent: false });
    this.syncAddressFormState();
  }

  private async loadCities(depId: number): Promise<void> {
    const ctrl = this.address_form.get('city');
    ctrl?.disable({ emitEvent: false });
    this.loading_cities.set(true);
    this.cities.set(await this.countryService.getCitiesByDepartment(depId));
    this.loading_cities.set(false);
    // Al cambiar de departamento, la ciudad anterior ya no está en la lista.
    // Si la lista no llegó, se conserva: el campo queda deshabilitado y sin
    // ciudad el formulario contaría como completo.
    if (this.cities().length > 0) {
      if (!this.cities().some((c) => c.id === Number(ctrl?.value))) {
        ctrl?.setValue('', { emitEvent: false });
      }
      ctrl?.enable({ emitEvent: false });
    }
    this.syncAddressFormState();
  }

  /**
   * Habilitar un campo con `emitEvent: false` cambia la validez del formulario
   * sin avisar a las signals: sin esto, al faltar la ciudad el paso quedaba en
   * «Calculando la tarifa…» en vez de decir qué falta.
   */
  private syncAddressFormState(): void {
    this.addressFormValid.set(this.address_form.valid);
    this.addressFormRev.update((v) => v + 1);
  }

  private normalizeGeoName(value: string | null | undefined): string {
    return (value ?? '')
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()
      .trim();
  }

  /**
   * Precarga país/departamento/ciudad cuando la tienda envía a un único
   * municipio. Usa `emitEvent: false` para no disparar la cascada que limpia
   * departamento/ciudad. Si algo no resuelve, el formulario queda como hoy.
   */
  private applyingScope = false;
  private async applyAddressScope(): Promise<void> {
    const muni = this.address_scope()?.single_municipality;
    if (!muni || muni.country_code !== 'CO' || this.applyingScope) return;

    const countryCtrl = this.address_form.get('country_code');
    const depCtrl = this.address_form.get('state_province');
    const cityCtrl = this.address_form.get('city');
    if (this.scope_locked() && depCtrl?.value && cityCtrl?.value) return;

    this.applyingScope = true;
    try {
      countryCtrl?.setValue('CO', { emitEvent: false });
      this.selected_country_code.set('CO');
      await this.loadDepartments();
      const wantedState = this.normalizeGeoName(muni.state_province);
      const department = this.departments().find(
        (d) => this.normalizeGeoName(d.name) === wantedState,
      );
      if (!department) {
        this.scope_locked.set(false);
        return;
      }
      depCtrl?.setValue(department.id, { emitEvent: false });
      await this.loadCities(department.id);
      const wantedCity = this.normalizeGeoName(muni.city);
      const city = this.cities().find(
        (c) => this.normalizeGeoName(c.name) === wantedCity,
      );
      if (!city) {
        this.scope_locked.set(false);
        return;
      }
      cityCtrl?.setValue(city.id, { emitEvent: false });
      this.syncAddressFormState();
      this.scope_locked.set(true);
      void this.loadScopeFocus(muni);
    } finally {
      this.applyingScope = false;
    }
  }

  /** Centroide del municipio SOLO para encuadrar el mapa (sin pin ni cotizar). */
  private async loadScopeFocus(muni: {
    state_province: string;
    city: string;
  }): Promise<void> {
    if (this.scope_focus()) return;
    try {
      const res = await firstValueFrom(
        this.geocoding.municipalityCenter(muni.city, muni.state_province),
      );
      this.scope_focus.set(res);
    } catch {
      this.scope_focus.set(null);
    }
  }

  private loadAddressScope(): void {
    this.checkout_service
      .getAddressScope()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((scope) => this.address_scope.set(scope));
  }

  loadData(): void {
    this.is_loading.set(true);
    const isAuthenticated = this.auth_facade.isAuthenticated();
    this.is_authenticated.set(isAuthenticated);

    // Load cart
    this.cart_service.cart$
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((cart) => {
        this.cart.set(cart);
        this.restorePendingBooking();
        // QUI-1138: si el pago es el primer paso (solo servicios sin reserva),
        // no hay un «Continuar» previo: el panel se ofrece al llegar.
        if (
          cart &&
          cart.items.length > 0 &&
          this.step() === 1 &&
          this.paymentStep === 1 &&
          this.canOfferCrossSell()
        ) {
          void this.offerCrossSell(false);
        }
        if (cart && cart.items.length > 0) {
          this.loadEtaPreview();
        }
        if (!this.orderPlaced && (!cart || cart.items.length === 0)) {
          this.router.navigate(['/cart']);
        }
      });

    if (isAuthenticated) {
      this.cart_service.getCart().subscribe();
    } else {
      this.use_new_address.set(true);
      this.save_new_address.set(false);
    }

    // Load payment methods (initially without shipping type filter)
    this.loadPaymentMethods();

    // Paso 1 delivery-first: tipos de entrega de la tienda. La dirección
    // para "recoger" es lazy (la carga `preparePickupQuote` al elegir el
    // modo) para no pagar un HTTP que la mayoría no usa (auditoría D.3).
    this.loadDeliveryOptions();
    this.loadAddressScope();

    if (!isAuthenticated) {
      this.is_loading.set(false);
      return;
    }

    this.loadSavedConsent();

    // Load addresses
    this.account_service.getAddresses().subscribe({
      next: (response: any) => {
        if (response.success) {
          this.addresses.set(response.data);
          if (response.data.length > 0) {
            this.selected_address_id.set(response.data[0].id);
          } else {
            this.use_new_address.set(true);
          }
        }
        this.is_loading.set(false);
      },
      error: () => {
        this.is_loading.set(false);
        this.use_new_address.set(true);
        this.toast.warning(
          'No pudimos cargar tus direcciones guardadas. Puedes ingresar una nueva.',
          'Aviso',
        );
      },
    });
  }

  loadRecommendations(): void {
    this.catalogService
      .getProducts({ limit: 10, sort_by: 'newest', has_discount: true })
      .subscribe({
        next: (response) => {
          if (response.data.length > 0) {
            this.recommendedProducts.set(response.data);
          } else {
            // Fallback if no sales
            this.catalogService
              .getProducts({ limit: 10, sort_by: 'newest' })
              .subscribe((res) => {
                this.recommendedProducts.set(res.data);
              });
          }
        },
      });
  }

  relatedProductsEnabled(): boolean {
    return (
      this.tenant_facade.getCurrentDomainConfig()?.customConfig?.ecommerce
        ?.catalog?.show_related_products === true
    );
  }

  selectAddress(address_id: number): void {
    this.selected_address_id.set(address_id);
    this.use_new_address.set(false);
  }

  /**
   * Wired to the shared <app-customer-address-picker>'s
   * (addressSelected) event. Same effect as the legacy selectAddress
   * — kept as a separate method so the template reads as a thin
   * pass-through and the parent keeps the option to do per-consumer
   * extra work in the future.
   */
  onServiceAddressPicked(id: number): void {
    this.selectAddress(id);
  }

  selectNewAddress(): void {
    this.selected_address_id.set(null);
    this.use_new_address.set(true);
  }

  /**
   * Wired to the shared <app-customer-address-picker>'s
   * (addNewClicked) event. The picker emits a generic event; this
   * parent decides what "add new" means in the checkout context.
   * Here we flip the inline-form flag to show the map picker and
   * the full address form below.
   */
  onServiceNewAddressClicked(): void {
    this.selectNewAddress();
  }

  // ========== GEO-LOCATION HANDLERS ===  // Map/GPS is a strictly ONE-WAY sink into latitude/longitude — it NEVER
  // rewrites the address text fields. The written address is the source of
  // truth; it drives the map via forward-geocode, never the other way.

  /**
   * The map's "Ubicarme" control was clicked (manual GPS request). GPS is also
   * requested automatically, once, when the written address cannot be located
   * (see {@link maybeAutoRequestLocation}). Decides based on the current
   * permission state:
   * - `granted` → geolocate directly (no modal — already allowed).
   * - `denied`/`unsupported` → if the store offers the WhatsApp fallback,
   *   open that modal instead of nagging with a toast; otherwise the usual
   *   toast (nagging a blocked customer is pointless without a fallback).
   * - `prompt`/unknown → show the opt-in modal first so the browser's own
   *   permission prompt fires only after the customer accepts ours.
   */
  async onLocateRequested(): Promise<void> {
    const state = await this.geolocation.getPermissionState();
    if (state === 'granted') {
      void this.requestGeolocation();
    } else if (state === 'denied' || state === 'unsupported') {
      if (!this.openWhatsappFallbackIfNeeded()) {
        this.toast.info(
          'No pudimos obtener tu ubicación. Puedes ingresar la dirección manualmente.',
          'Ubicación no disponible',
        );
      }
    } else {
      this.show_location_modal.set(true);
    }
  }

  /** Customer accepted the priming modal: request GPS and drop the pin. */
  async onLocationAccept(): Promise<void> {
    this.show_location_modal.set(false);
    await this.requestGeolocation();
  }

  /** Customer declined: close the prompt and keep the manual form flow. */
  onLocationDecline(): void {
    this.show_location_modal.set(false);
  }

  /**
   * Requests the live GPS position and drops it on the map (coords only).
   * The WhatsApp fallback opens ONLY when geolocation is unusable by the
   * customer's choice/environment (`permission_denied`, `unsupported`,
   * `insecure_context`); a `timeout`/`position_unavailable` keeps the map and
   * orange warning so the buyer can retry or pin manually.
   */
  private async requestGeolocation(): Promise<void> {
    try {
      const coords = await this.geolocation.getPrecisePosition();
      this.onMapLocated(coords);
    } catch (err) {
      const reason = err instanceof GeolocationError ? err.reason : null;
      if (reason === 'timeout' || reason === 'position_unavailable') {
        this.toast.info(
          'No pudimos obtener tu ubicación precisa. Inténtalo de nuevo o marca el punto en el mapa.',
          'Ubicación no disponible',
        );
        return;
      }
      const unusable =
        reason === 'permission_denied' ||
        reason === 'unsupported' ||
        reason === 'insecure_context';
      if (unusable && this.openWhatsappFallbackIfNeeded()) {
        // WhatsApp modal opened (location unusable and rate not computable).
      } else {
        this.toast.info(
          'No pudimos obtener tu ubicación. Puedes ingresar la dirección manualmente.',
          'Ubicación no disponible',
        );
      }
    }
  }

  /**
   * Marker moved by the user (drag/click) or GPS resolved: the map is only
   * ever a SINK for the written address — a coordinate arriving here must
   * NEVER rewrite address_line1/city/department/etc. Routes by the active
   * address mode (GAP 2, 2026-09-27): the new-address form writes
   * latitude/longitude on `address_form` (`setMapCoords`) — a SAVED address
   * has no form to write into, so a pin/GPS fix placed on ITS map (rendered
   * only while `!hasResolvedCoords()`) persists straight to the saved
   * address instead (`setSavedAddressCoords`).
   */
  onMapLocated(coords: { lat: number; lng: number }): void {
    if (!this.use_new_address()) {
      const id = this.selected_address_id();
      if (id != null) {
        this.setSavedAddressCoords(id, coords);
        return;
      }
    }
    this.setMapCoords(coords);
  }

  /**
   * Stores the exact coordinate on the form. Never touches text fields.
   * Paso 8: marks `pinConfirmed` — from here on, a text-driven forward-geocode
   * must NOT overwrite this buyer-placed point (see `forwardGeocodeFromForm`).
   * The stale geocoder label is cleared since it no longer describes this
   * exact point; the "Punto confirmado" badge takes over (see `precisionBadge`).
   */
  private setMapCoords(coords: { lat: number; lng: number }): void {
    this.map_center.set(coords);
    this.address_form.get('latitude')?.setValue(coords.lat);
    this.address_form.get('longitude')?.setValue(coords.lng);
    this.addressWarning.set(null);
    this.pendingAddressWarning = false;
    this.pinConfirmed.set(true);
    this.geocodeLabel.set(null);
    // H2: mover el pin / aceptar GPS invalida la cotización sellada (las
    // coords entran a la clave).
    this.bumpCoordsVersion();
  }

  /**
   * GAP 2 (2026-09-27) — persists a manually-placed pin or GPS fix for a
   * SAVED address that has no resolved coordinate. Never touches address
   * text fields (coords-only sink, same contract as `setMapCoords`). Uses
   * the SAME `updateAddress` call `ensureSavedAddressCoords` uses so the
   * confirm step quotes from the SAME persisted point (Release-853 paso
   * 11 — lo mostrado = lo cobrado). The override/`coords_version` bump only
   * happens on persistence success — if the PUT fails, `hasResolvedCoords()`
   * stays false and the map/warning keep showing so the buyer can retry.
   */
  private setSavedAddressCoords(
    id: number,
    coords: { lat: number; lng: number },
  ): void {
    const saved = this.addresses().find((a) => a.id === id);
    if (!saved) return;
    this.map_center.set(coords);
    this.account_service
      .updateAddress(id, {
        address_line1: saved.address_line1,
        address_line2: saved.address_line2 ?? undefined,
        city: saved.city,
        state_province: saved.state_province ?? undefined,
        country_code: saved.country_code,
        postal_code: saved.postal_code ?? undefined,
        phone_number: saved.phone_number ?? undefined,
        latitude: coords.lat,
        longitude: coords.lng,
      })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          this.addresses.update((list) =>
            list.map((a) =>
              a.id === id
                ? { ...a, latitude: coords.lat, longitude: coords.lng }
                : a,
            ),
          );
          this.savedCoordsOverride.update((m) => ({
            ...m,
            [id]: coords,
          }));
          this.bumpCoordsVersion();
        },
        error: () => {
          this.toast.warning(
            'No pudimos guardar la ubicación en tu dirección. Intenta de nuevo.',
            'Aviso',
          );
        },
      });
  }

  selectPaymentMethod(method_id: number): void {
    // Canal WhatsApp: Wompi no se puede elegir (ver `wompiBlockedByWhatsapp`).
    const target = this.payment_methods().find((m) => m.id === method_id);
    if (target && this.isPaymentMethodDisabled(target)) return;

    // Guarda de "mismo método": si el cliente ya está en este método (re-click
    // del pill desde el picker) NO reiniciamos nada — preservamos su elección
    // de cuenta, el comprobante ya cargado y el flag de acuse. Antes este
    // handler re-ejecutaba el bloque completo en cada clic, lo que pisaba la
    // selección del usuario con la primera cuenta cacheada y descartaba el
    // `payment_receipt_file` sin aviso. Patrón silencioso de "compré
    // transferencia y terminé pagando a la cuenta equivocada".
    const isSameMethod = method_id === this.selected_payment_method_id();

    this.selected_payment_method_id.set(method_id);

    // Check if selected method is Wompi
    const selectedMethod = this.payment_methods().find(
      (m) => m.id === method_id,
    );
    this.isWompiPayment.set(
      selectedMethod?.type === 'wompi' || selectedMethod?.provider === 'wompi',
    );

    const t = selectedMethod?.type;
    if (t === 'bank_transfer') {
      if (isSameMethod) {
        // Mismo método: re-abrimos el modal y salimos. Estado preservado.
        // QUI-849: si es bank_transfer y las cuentas aún no están cacheadas
        // (ej. preselección automática inicial), aseguramos su carga antes de abrir el modal.
        if (!this.bankAccountsByMethod().has(method_id)) {
          this.loadBankAccountsForMethod(method_id);
        }
        this.show_payment_instructions_modal.set(true);
        return;
      }

      // Cambio real desde otro método: descartar comprobante y acuse del
      // método anterior. NO tocamos `selected_bank_account_id`: la elección
      // previa se conserva si sigue siendo válida para este método (la
      // validez se chequea contra la lista cacheada del método destino, así
      // no se arrastra una cuenta ajena). Esto resuelve el round trip
      // Transferencia → Efectivo → Transferencia sin re-pisar la elección.
      this.payment_receipt_file.set(null);
      this.payment_instructions_acknowledged.set(false);

      // Carga lazy de cuentas.
      // Si ya están cacheadas, no refetch — el modal las resuelve instantáneamente.
      if (!this.bankAccountsByMethod().has(method_id)) {
        this.loadBankAccountsForMethod(method_id);
      } else {
        // Cache hit: default a la primera cuenta SOLO si la elección actual
        // no es válida para este método (cuenta borrada, método nuevo que
        // nunca tuvo elección previa, etc.). Misma guarda que
        // `loadBankAccountsForMethod` (líneas 1126-1131): respeta elecciones
        // previas válidas y solo rellena el hueco. El predicado vive en
        // `isBankAccountStillValid` para no divergir entre los dos sitios.
        const cached = this.bankAccountsByMethod().get(method_id) ?? [];
        if (!this.isBankAccountStillValid(cached)) {
          this.selected_bank_account_id.set(cached[0]?.id ?? null);
        }
      }

      this.show_payment_instructions_modal.set(true);
    } else {
      // Cambio a un método no-transferencia: descartar comprobante y acuse
      // del método anterior. La cuenta seleccionada NO se descarta — si el
      // usuario vuelve a Transferencia, la preservamos mientras siga
      // siendo válida (la guarda del cache hit de arriba se encarga). Esto
      // es lo que faltaba para que el round trip del repro original no
      // re-pise la elección.
      this.payment_receipt_file.set(null);
      this.payment_instructions_acknowledged.set(false);
    }
  }

  /** Cuándo se paga con datáfono, según la entrega elegida. */
  voucherPaymentHint(): string {
    if (this.selected_delivery() === 'pickup') {
      return 'Pagas con datáfono al recoger en la tienda';
    }
    return this.cartHasOnlyServices
      ? 'Pagas con datáfono al recibir el servicio'
      : 'Pagas con datáfono al recibir tu pedido';
  }

  /** Instrucciones que el comerciante escribió para el datáfono (solo informativas). */
  voucherInstructions(method: PaymentMethod): string[] {
    const info = method.payment_instructions;
    const phone = info?.redemption_phone?.trim();
    return [
      info?.voucher_instructions?.trim(),
      phone ? `Teléfono: ${phone}` : '',
      info?.notes?.trim(),
    ].filter((line): line is string => !!line);
  }

  /**
   * Predicado compartido: ¿la cuenta seleccionada actualmente sigue siendo
   * válida para esta lista de cuentas? Vive en un método privado porque el
   * mismo predicado se usa en dos sitios (cache hit y cache miss de
   * `loadBankAccountsForMethod`) — si dos implementaciones del mismo
   * predicado divergen, una paga a la cuenta equivocada (QUI-756).
   */
  private isBankAccountStillValid(
    accounts: ReadonlyArray<{ id: number }>,
  ): boolean {
    const current = this.selected_bank_account_id();
    return current != null && accounts.some((a) => a.id === current);
  }

  /**
   * Carga las cuentas activas para un método `bank_transfer`/`voucher` desde
   * el endpoint del storefront. El resultado se cachea en
   * `bankAccountsByMethod` por método para evitar refetch al alternar.
   *
   * QUI-728 — el servicio ahora exige JSON (Content-Type `application/json`)
   * y cuerpo `{success:true, data:Array}`. Si la respuesta NO es JSON
   * (típico cuando un vhost sirviendo la SPA contesta con `index.html` y
   * status 200), el servicio lanza un error con mensaje legible. Acá
   * propagamos al `console.error` para que al menos haya telemetría, y
   * guardamos `null` en el cache (distinto de `[]`) para que la UI pueda
   * diferenciar «sin cuentas configuradas» de «fallo de carga». El modal
   * sigue cayendo al fallback de `payment_instructions`, pero ya no de
   * forma silenciosa.
   */
  private loadBankAccountsForMethod(method_id: number): void {
    this.loadingBankAccounts.set(true);
    this.checkout_service.getBankAccountsForMethod(method_id).subscribe({
      next: (accounts) => {
        const next = new Map(this.bankAccountsByMethod());
        next.set(method_id, accounts);
        this.bankAccountsByMethod.set(next);
        // Default a la primera cuenta SOLO si la elección actual no es válida
        // para esta lista. Mismo predicado que el cache hit de arriba
        // (`isBankAccountStillValid`): chequea validez contra la lista del
        // método destino, no solo null. Antes este chequeo era `== null`,
        // pero ahora `selectPaymentMethod` ya no nulifica la cuenta al
        // cambiar entre métodos — así que un cliente que eligió cuenta 19 en
        // Transferencia y pasa a Vouchers (otro método de tipo transferencia,
        // también cache miss) podía terminar con la cuenta 19 seleccionada
        // aunque 19 no estuviera en la lista de Vouchers. El predicado
        // extraído evita ese hueco y mantiene los dos sitios sincronizados.
        // El chequeo `selected_payment_method_id() === method_id` se
        // conserva: protege contra una respuesta tardía que pisa la elección
        // de un método que el usuario ya abandonó.
        if (
          this.selected_payment_method_id() === method_id &&
          !this.isBankAccountStillValid(accounts)
        ) {
          this.selected_bank_account_id.set(accounts[0]?.id ?? null);
        }
        this.loadingBankAccounts.set(false);
      },
      error: (err: unknown) => {
        // Error de carga: lo logueamos para que al menos haya telemetría.
        // El bug original era tragar errores como `[]` sin log, haciendo
        // imposible distinguir «endpoint sano, sin cuentas activas» de
        // «endpoint roto / vhost sirviendo HTML». Con este log el siguiente
        // reporte al soporte llega con el stack, mientras el modal sigue
        // cayendo al fallback de `payment_instructions`.
        // eslint-disable-next-line no-console
        console.error(
          `[QUI-728] getBankAccountsForMethod(${method_id}) failed:`,
          err,
        );
        const next = new Map(this.bankAccountsByMethod());
        next.set(method_id, []);
        this.bankAccountsByMethod.set(next);
        this.loadingBankAccounts.set(false);
      },
    });
  }

  onReceiptFile(file: File | null): void {
    this.payment_receipt_file.set(file);
  }

  onPaymentInstructionsConfirmed(): void {
    this.payment_instructions_acknowledged.set(true);
    this.show_payment_instructions_modal.set(false);
  }

  // Shipping
  readonly shipping_options = signal<any[]>([]);
  selected_shipping_method_id: number | null = null;
  selected_shipping_option_id: number | null = null;
  selected_shipping_method_type: string | null = null;
  // `shipping_cost` se eleva a signal para que el resumen del checkout
  // re-renderice bajo zoneless cuando se elige/limpia una opción de envío.
  // Antes era propiedad plana y los cambios no refrescaban el total.
  readonly shipping_cost = signal(0);

  /**
   * Costo de envío reactivo. Computed perezoso: lee la signal `shipping_cost`
   * y nada más — toda la lógica de selección vive en `selectShippingMethod`.
   */
  readonly shippingCost = computed(() => this.shipping_cost());

  /**
   * Texto del envío: "Pendiente" mientras el domicilio no tiene tarifa
   * resuelta (`shippingBlockedReason()` no nulo — sin coords, cotización
   * obsoleta/en vuelo, o sin cobertura), "Gratis" cuando el costo real es 0,
   * formato moneda en cualquier otro caso. Bug reportado E2E 2026-09-27: el
   * resumen mostraba "Gratis" (y luego un costo) ANTES de que se resolviera
   * ninguna tarifa para domicilio — `shippingBlockedReason` ya es null para
   * pickup/servicio-solo, así que esta rama nunca oculta el costo real de
   * esos casos.
   */
  readonly shippingDisplay = computed(() => {
    if (this.shippingBlockedReason() !== null) return 'Pendiente';
    const cost = this.shippingCost();
    return cost === 0 ? 'Gratis' : cost.toString();
  });

  /**
   * Costo de envío a sumar en el "Total estimado" del resumen. Mientras el
   * domicilio está pendiente de resolver (`shippingBlockedReason()`), el
   * total NUNCA debe incluir un monto de envío — ver `shippingDisplay`.
   */
  readonly shippingCostForTotal = computed<number>(() =>
    this.shippingBlockedReason() !== null ? 0 : this.shippingCost(),
  );

  /**
   * «Total estimado»: promociones, alquiler, envío y cupón. Único valor para la
   * tarjeta «Resumen», la barra fija y su cajón.
   */
  readonly checkoutTotal = computed<number>(() => {
    const cart = this.cart();
    if (!cart) return 0;
    return (
      (cart.promotional_subtotal ?? cart.subtotal) +
      this.rental_quote_delta() +
      this.shippingCostForTotal() -
      this.couponDiscount()
    );
  });

  /**
   * Cupón actual del carrito: prioriza el que el cliente tipeó en el input
   * (signal local). Como el backend lo aplica al confirmar (no en el
   * summary), aquí sólo reflejamos la INTENCIÓN del cliente.
   */
  readonly cartCouponCode = computed<string | null>(() => {
    const typed = this.coupon_code().trim();
    return typed.length > 0 ? typed : null;
  });

  /**
   * Vista previa del descuento del cupón (QUI-883). Antes se reportaba 0
   * hasta confirmar y el comprador creía que el cupón no funcionaba. Ahora
   * se consulta al backend (misma validación del confirm) con debounce;
   * el confirm recalcula de todos modos, así que la cifra final manda.
   */
  readonly couponPreviewAmount = signal(0);
  readonly couponPreviewLoading = signal(false);
  /** Motivo en español cuando el cupón no aplica (ver `ERROR_MESSAGES`). */
  readonly couponPreviewReason = signal<string | null>(null);
  private coupon_preview_timer: ReturnType<typeof setTimeout> | null = null;
  private coupon_preview_request?: Subscription;

  readonly couponDiscount = computed(() => this.couponPreviewAmount());

  /** Promociones aplicadas con scope preservado para el breakdown. */
  readonly appliedPromotionsWithScope = computed(
    () => this.cart()?.applied_promotions ?? [],
  );

  /**
   * Icono por scope de promoción (CP-ECOM-PROMO-UX-001 F.2):
   * - `order`    → shopping-cart (afecta toda la orden)
   * - `category` → layers (agrupa por categoría)
   * - `product`  → tag (etiqueta de producto individual)
   */
  scopeIcon(scope: 'order' | 'product' | 'category' | undefined): string {
    if (scope === 'order') return 'shopping-cart';
    if (scope === 'category') return 'layers';
    return 'tag';
  }

  /** Color del icono según el scope. */
  scopeColor(scope: 'order' | 'product' | 'category' | undefined): string {
    if (scope === 'order') return 'text-primary';
    if (scope === 'category') return 'text-warning';
    return 'text-success';
  }

  /** Etiqueta humana en español del scope. */
  scopeLabel(scope: 'order' | 'product' | 'category' | undefined): string {
    if (scope === 'order') return 'Orden completa';
    if (scope === 'category') return 'Por categoría';
    return 'Por producto';
  }

  /**
   * Qué tipo de cobertura devolvió el calculador para la dirección actual.
   *
   * - `unknown`: todavía no se consultó (o está en vuelo).
   * - `zone`: hay una zona de envío que cubre la dirección.
   * - `pickup_only`: NO hay despacho a la dirección; la tienda opera en esa
   *   ciudad y lo único posible es retirar en el local.
   * - `none`: no hay ninguna forma de entregar el pedido a esa dirección.
   *
   * Es una señal (no una propiedad plana) porque el template ramifica sobre
   * ella y bajo zoneless una propiedad no dispara render.
   */
  readonly shipping_coverage = signal<
    'unknown' | 'zone' | 'pickup_only' | 'none'
  >('unknown');

  /** True mientras se están recalculando las opciones de envío. */
  readonly loading_shipping = signal(false);

  /**
   * Hotfix checkout «Calculando…»: la última cotización falló (red/servidor).
   * La clave no se sella y el comprador ve un motivo accionable («Continuar»
   * reintenta) en vez de «Calculando…» sin fin.
   */
  readonly shipping_quote_failed = signal(false);
  /** Clave de la dirección cuya cotización falló (para limpiar el aviso al editarla). */
  private shipping_quote_failed_key: string | null = null;
  /**
   * Token de la última llamada a `fetchShipping`: solo la más nueva apaga
   * `loading_shipping` (una respuesta vieja no la apaga con otra en vuelo).
   */
  private shipping_request_seq = 0;

  /** True cuando la única forma de entrega es retirar en tienda. */
  readonly isPickupOnlyCoverage = computed(
    () => this.shipping_coverage() === 'pickup_only',
  );

  /**
   * True cuando ya se consultó al calculador y no hay ninguna opción. Se usa
   * para mostrar el estado vacío accionable en vez de un cartel sin salida.
   */
  readonly hasNoShippingCoverage = computed(
    () => this.shipping_coverage() === 'none',
  );

  /**
   * Opciones de despacho a domicilio (excluye retiro). Es la fuente de verdad
   * del modo domicilio: el backend puede devolver una tarifa `pickup` de zona
   * (`is_fallback:false`) cuando ninguna tarifa a domicilio aplica, y esa
   * opción no debe contar como cobertura ni renderizar la lista.
   */
  readonly shippableOptions = computed(() =>
    this.shipping_options().filter((o: any) => o.method_type !== 'pickup'),
  );
  loading_payment_methods = false;

  // ========== ENTREGA delivery-first (CP-tienda-checkout-whatsapp) ===  /** Tipos de entrega que la tienda expone (FB-13 `delivery-options`). */
  readonly delivery_options = signal<DeliveryOption[]>([]);
  readonly loading_delivery_options = signal(false);
  /** 'home' = envío a domicilio · 'pickup' = recoger en tienda. */
  readonly selected_delivery = signal<'home' | 'pickup' | null>(null);
  /** true = el selector de modo se muestra expandido aunque ya haya elección. */
  readonly deliveryPickerOpen = signal(false);
  /** Dirección de la tienda para "recoger" (endpoint público de reservas). */
  readonly store_address = signal<any | null>(null);
  readonly loading_store_address = signal(false);

  /** ¿La tienda expone domicilio? (`other`/custom cotiza como domicilio.) */
  readonly offersHomeDelivery = computed(() =>
    this.delivery_options().some((o) => o.delivery_type !== 'pickup'),
  );
  /** ¿La tienda expone recoger en tienda? */
  readonly offersPickup = computed(() =>
    this.delivery_options().some((o) => o.delivery_type === 'pickup'),
  );

  /**
   * Clave de la dirección con la que se cotizó lo que hoy muestra
   * `shipping_options`. Si el comprador la cambia, la cotización queda
   * obsoleta y hay que recotizar antes de avanzar (ver `nextStep`).
   *
   * Signal (no propiedad plana): `shippingBlockedReason` la lee dentro de un
   * `computed()` — un campo plano nunca dispara recomputación cuando se
   * asigna, dejando el botón Continuar bloqueado en "Calculando…" para
   * siempre aunque la cotización ya haya llegado (bug reportado E2E
   * 2026-09-27).
   */
  private readonly shipping_quote_key = signal<string | null>(null);
  private shipping_fetch_promise: Promise<void> | null = null;
  private shipping_fetch_timer: ReturnType<typeof setTimeout> | null = null;
  /** Paso 10 — temporizador del overlay de éxito pedido→detalle. */
  private order_success_timer: ReturnType<typeof setTimeout> | null = null;

  /**
   * H2 (paso 2): versión reactiva de las coordenadas de la dirección activa.
   * Se incrementa cada vez que se resuelven coords (pin movido, GPS aceptado,
   * forward-geocode completado u override de guardada). El effect de
   * recotización la lee como dep para que la llegada tardía de coords
   * invalide la cotización sellada sin ellas.
   */
  readonly coords_version = signal(0);

  /**
   * H2: coords resueltas por forward-geocode para direcciones GUARDADAS sin
   * pin (`address_id → {lat,lng}`). La guardada se cotiza primero por zona y,
   * al resolver el geocode, el override entra a la clave y dispara la
   * recotización por distancia. Release-853 paso 11: el override solo se
   * fija si las coords se persistieron con `updateAddress` (lo mostrado =
   * lo cobrado); sin persistencia no hay override y rige la zona.
   */
  private savedCoordsOverride = signal<
    Record<number, { lat: number; lng: number }>
  >({});
  /** Guard single-flight por dirección mientras su forward-geocode vuela. */
  private savedGeocodeInFlight = new Set<number>();

  /**
   * Cuerpo del effect de recotización de fondo del domicilio (constructor).
   * Cuando el modo es domicilio y hay una dirección válida, cotiza con
   * debounce para detectar cobertura en el paso 1; la elección explícita
   * vive en el paso Pago junto al total. H2 (paso 2): `coords_version` es dep
   * para que el pin movido y el forward-geocode tardío invaliden la
   * cotización sellada sin coords; la clave de la dirección es dep para que
   * cada edición (debounced) reprograme la cotización.
   */
  private runHomeQuoteEffect(): void {
    const mode = this.selected_delivery();
    const valid = this.addressFormValid();
    const savedId = this.selected_address_id();
    const fresh = this.use_new_address();
    const onStep1 = this.step() === 1;
    const coordsV = this.coords_version();
    // Hotfix envío tarifa fija: si las formas de entrega llegan después,
    // se re-evalúa si hace falta el punto para cotizar.
    const needsPoint = this.homeRequiresLocation();
    // Hotfix checkout «Calculando…» (2026-12-20): la clave de la dirección
    // también es dep. Antes solo `addressFormValid` re-ejecutaba el effect:
    // el formulario queda válido con la primera letra de la calle, el timer
    // se programaba con esa clave y, al seguir escribiendo, se descartaba sin
    // reprogramar. Con tarifa fija nada más (geocode/GPS) re-dispara: nunca
    // se cotizaba y «Continuar» quedaba en «Calculando…» para siempre.
    const addressKey = this.currentAddressKey();
    untracked(() => {
      // Hotfix «Calculando…»: al editar la dirección que falló, el aviso de
      // error se limpia ya (durante el debounce se ve «Calculando…»). Se usa
      // la clave en campo plano para no hacer del flag una dependencia.
      if (
        this.shipping_quote_failed_key !== null &&
        addressKey !== this.shipping_quote_failed_key
      ) {
        this.shipping_quote_failed_key = null;
        this.shipping_quote_failed.set(false);
      }
      if (mode !== 'home' || this.cartHasOnlyServices || !onStep1) return;
      void valid;
      void savedId;
      void fresh;
      void coordsV;
      if (!needsPoint) {
        this.addressWarning.set(null);
        this.pendingAddressWarning = false;
      }
      // H2: la guardada sin coords dispara su geocode; al resolver, el bump
      // re-ejecuta este effect con la clave ya versionada por coords.
      const activeSavedId = this.selected_address_id();
      if (!this.use_new_address() && activeSavedId != null) {
        this.ensureSavedAddressCoords(activeSavedId);
      }
      // Owner directive (change #2): no coords yet → no auto-quote, no
      // auto-selected/zone-default rate. `hasResolvedCoords` itself reads
      // `coords_version` so this re-evaluates the instant a pin/GPS/geocode
      // resolves.
      if (!this.hasQuotableLocation()) return;
      const key = this.currentAddressKey();
      if (!key || key === this.shipping_quote_key()) return;
      // Anti-carrera A→B→A (auditoría D.3): solo la última clave programa;
      // al disparar se revalida que siga vigente antes de cotizar.
      if (this.shipping_fetch_timer) clearTimeout(this.shipping_fetch_timer);
      this.shipping_fetch_timer = setTimeout(() => {
        if (this.currentAddressKey() !== key) return;
        void this.refreshShippingQuote(key);
      }, 600);
    });
  }

  /** Identidad de la dirección activa de domicilio, o null si no hay. */
  private currentAddressKey(): string | null {
    // tracked so computeds that derive from the form re-evaluate
    this.addressFormRev();
    if (this.selected_delivery() !== 'home') return null;
    if (this.use_new_address()) {
      if (!this.address_form.valid) return null;
      const v = this.address_form.getRawValue();
      const lat = v.latitude ?? 'x';
      const lng = v.longitude ?? 'x';
      return `new:${v.country_code}|${v.state_province}|${v.city}|${v.address_line1}|${v.postal_code}|${lat},${lng}`;
    }
    const id = this.selected_address_id();
    if (id == null) return null;
    const saved = this.addresses().find((a) => a.id === id);
    const override = this.savedCoordsOverride()[id];
    const lat = override?.lat ?? saved?.latitude ?? 'x';
    const lng = override?.lng ?? saved?.longitude ?? 'x';
    return `saved:${id}@${lat},${lng}`;
  }

  /** H2: invalida la cotización sellada al resolverse nuevas coordenadas. */
  private bumpCoordsVersion(): void {
    this.coords_version.update((v) => v + 1);
  }

  /**
   * True once the ACTIVE home-delivery address (new-address form OR the
   * selected saved address) has a resolved coordinate: forward-geocode,
   * manual pin, or GPS. Owner directive (change #2): home delivery must
   * NEVER auto-select a rate or show a zone-default cost while this is
   * false — it gates auto-quoting and the address/shipping step's Continuar
   * (see `shippingBlockedReason`).
   *
   * Reads `coords_version()` as the reactive trigger and then plain-reads
   * the form value — `address_form.get(...)?.value` is NOT itself reactive
   * inside a `computed()` (vendix-zoneless-signals), so recomputation must
   * be driven by the signal that every coords-writing path already bumps.
   */
  readonly hasResolvedCoords = computed<boolean>(() => {
    this.coords_version();
    if (this.use_new_address()) {
      const lat = this.address_form.get('latitude')?.value;
      const lng = this.address_form.get('longitude')?.value;
      return lat != null && lng != null;
    }
    const id = this.selected_address_id();
    if (id == null) return false;
    if (this.savedCoordsOverride()[id]) return true;
    const saved = this.addresses().find((a) => a.id === id);
    return saved?.latitude != null && saved?.longitude != null;
  });

  /**
   * Hotfix envío tarifa fija (Rafael, 2026-12-10): «si el cliente no usa
   * cálculo de precio por distancia, el sistema ahí no intente calcular
   * nada, sino que simplemente dé el precio que el cliente tiene fijado».
   * True solo si algún método de domicilio de la tienda cobra por distancia
   * (`delivery-options.requires_location`). Sin ese dato (respuesta vieja o
   * aún sin cargar) se conserva la conducta previa: pedir el punto. Tienda
   * mixta (fijo + distancia): se sigue pidiendo el punto (conservador).
   */
  readonly homeRequiresLocation = computed<boolean>(() =>
    homeDeliveryRequiresLocation(this.delivery_options()),
  );

  /**
   * La dirección activa basta para cotizar el domicilio: tiene punto
   * resuelto, o la tienda solo usa tarifas fijas (sin punto ni geocode).
   */
  readonly hasQuotableLocation = computed<boolean>(() =>
    this.isLocationQuotable(),
  );

  private isLocationQuotable(): boolean {
    return !this.homeRequiresLocation() || this.hasResolvedCoords();
  }

  /** The address map definitively failed to render (see `onMapFailed`). */
  readonly map_failed = signal(false);

  /**
   * Reason the address/shipping step's Continuar is blocked, or `null` when
   * it may proceed. Only gates a physical, HOME-delivery cart — pickup and
   * service-only carts are never coord-gated (owner directive, change #2).
   */
  readonly shippingBlockedReason = computed<string | null>(() =>
    this.computeShippingBlockedReason(),
  );

  private computeShippingBlockedReason(): string | null {
    if (this.cartHasOnlyServices || this.selected_delivery() !== 'home') {
      return null;
    }
    if (!this.hasQuotableLocation()) {
      // Owner directive (2026-09-27): copia acortada para caber en el aviso
      // compacto de una sola linea (`.checkout-block-reason`, max 40px).
      return this.map_failed()
        ? 'Activa tu ubicación para calcular el envío.'
        : 'Marca tu ubicación en el mapa para calcular el envío.';
    }
    // Con el punto ya marcado pero la dirección incompleta no hay nada que
    // calcular: antes decía «Calculando…» sin terminar nunca.
    if (this.homeAddressIncomplete()) {
      return 'Completa tu dirección para calcular el envío.';
    }
    const key = this.currentAddressKey();
    const quoteFresh = !!key && key === this.shipping_quote_key();
    if (!quoteFresh && !this.loading_shipping() && this.shipping_quote_failed()) {
      return 'No pudimos calcular el envío. Toca Continuar para reintentar.';
    }
    if (!quoteFresh || this.loading_shipping()) {
      return 'Calculando la tarifa de envío para tu ubicación…';
    }
    if (this.shippableOptions().length === 0) {
      return 'No hay tarifa de envío para esta ubicación.';
    }
    return null;
  }

  /** Domicilio con la dirección nueva incompleta o sin dirección guardada elegida. */
  private readonly homeAddressIncomplete = computed<boolean>(() => {
    this.addressFormRev();
    if (this.selected_delivery() !== 'home') return false;
    return this.use_new_address()
      ? !this.address_form.valid
      : this.selected_address_id() == null;
  });

  /**
   * El paso está detenido por algo que el comprador puede completar (dirección
   * o punto en el mapa). «Continuar» queda activo: no avanza, pero le dice qué
   * falta y lo lleva ahí. Calculando o sin tarifa sigue deshabilitado.
   */
  private buyerCanFixAddressStep(): boolean {
    return (
      this.selected_delivery() === 'home' &&
      (this.homeAddressIncomplete() ||
        !this.hasQuotableLocation() ||
        (this.shipping_quote_failed() && !this.loading_shipping()))
    );
  }

  /** Domicilio con varias tarifas y ninguna elegida todavía. */
  private missingShippingChoice(): boolean {
    return (
      this.selected_delivery() === 'home' &&
      this.selected_shipping_option_id == null
    );
  }

  /** True when the address/shipping step may advance (Continuar enabled). */
  readonly canProceedFromAddressStep = computed<boolean>(
    () => this.shippingBlockedReason() === null,
  );

  /**
   * H2: si la dirección guardada no trae coords (ni override resuelto),
   * dispara un forward-geocode no-bloqueante; al resolver, guarda el override
   * y sube `coords_version` para que el effect recotice con lat/lng. La
   * cotización por zona ya sellada sigue vigente hasta entonces.
   *
   * Release-853 paso 11 — lo mostrado = lo cobrado: el confirm cotiza con
   * la dirección PERSISTIDA, así que las coords del geocode se guardan con
   * `updateAddress` ANTES de cotizar con ellas. El PUT exige la dirección
   * completa (address_line1/city/country_code requeridos), no solo coords.
   * Si la persistencia falla, no hay override y rige la zona.
   */
  private ensureSavedAddressCoords(id: number): void {
    // Tarifa fija: la guardada cotiza sin coords; no se geocodifica.
    if (!this.homeRequiresLocation()) return;
    if (this.savedCoordsOverride()[id]) return;
    const saved = this.addresses().find((a) => a.id === id);
    if (!saved) return;
    if (saved.latitude != null && saved.longitude != null) return;
    if (this.savedGeocodeInFlight.has(id)) return;
    const query = [
      saved.address_line1,
      saved.city,
      saved.state_province,
      saved.country_code,
    ]
      .filter(Boolean)
      .join(', ');
    if (query.trim().length < 5) return;
    this.savedGeocodeInFlight.add(id);
    this.locatingRequestCount.update((n) => n + 1);
    this.geocoding
      // Paso 8: pass city/state as separate params so the backend does not
      // have to split them out of `query` by commas (see `forward` opts).
      .forward(query, {
        city: saved.city || undefined,
        state: saved.state_province || undefined,
      })
      .pipe(
        takeUntilDestroyed(this.destroyRef),
        // Only covers THIS forward-geocode, not the follow-up `updateAddress`
        // persist below — the chip's job is "locating", not "saving"; the
        // precision badge already takes over as soon as `next` sets it.
        finalize(() =>
          this.locatingRequestCount.update((n) => Math.max(0, n - 1)),
        ),
      )
      .subscribe({
        next: (res) => {
          const lat = res?.lat;
          const lng = res?.lng;
          // 'area' = city/neighbourhood centroid — treated exactly like an
          // unresolved geocode (commit 28947e899 applies this to new
          // addresses; GAP 1, 2026-09-27, closes the same hole for the
          // saved-address backfill). NEVER persisted: writing a centroid
          // into a customer's saved address would poison it permanently —
          // every future order from that address would silently quote/ship
          // from the wrong point. The map rendered next to this saved
          // address (GAP 2, `!hasResolvedCoords()`) is what lets the buyer
          // resolve it for real.
          if (lat == null || lng == null || res?.precision === 'area') {
            this.savedGeocodeInFlight.delete(id);
            return;
          }
          // A manual pin/GPS fix (GAP 2 map) may have already resolved this
          // SAME address while this request was in flight — the buyer-placed
          // point already won; never clobber it with a stale background
          // geocode result.
          if (this.savedCoordsOverride()[id]) {
            this.savedGeocodeInFlight.delete(id);
            return;
          }
          // Store precision for display (the badge also renders next to the
          // saved-address map, GAP 2, while `!hasResolvedCoords()`).
          this.geocodePrecision.set(res.precision ?? null);
          this.geocodeLabel.set(res.label ?? null);
          this.account_service
            .updateAddress(id, {
              address_line1: saved.address_line1,
              address_line2: saved.address_line2 ?? undefined,
              city: saved.city,
              state_province: saved.state_province ?? undefined,
              country_code: saved.country_code,
              postal_code: saved.postal_code ?? undefined,
              phone_number: saved.phone_number ?? undefined,
              latitude: lat,
              longitude: lng,
            })
            .pipe(takeUntilDestroyed(this.destroyRef))
            .subscribe({
              next: () => {
                this.savedGeocodeInFlight.delete(id);
                this.addresses.update((list) =>
                  list.map((a) =>
                    a.id === id ? { ...a, latitude: lat, longitude: lng } : a,
                  ),
                );
                this.savedCoordsOverride.update((m) => ({
                  ...m,
                  [id]: { lat, lng },
                }));
                this.bumpCoordsVersion();
              },
              error: () => {
                // Sin persistencia no hay override: lo mostrado sigue
                // siendo la cotización por zona (warning no-bloqueante).
                this.savedGeocodeInFlight.delete(id);
              },
            });
        },
        error: () => {
          // Sin coords se conserva la cotización por zona; el form manual
          // sigue funcionando (warning no-bloqueante por diseño).
          this.savedGeocodeInFlight.delete(id);
        },
      });
  }

  /** Elige el modo de entrega. Recoger limpia la dirección del comprador. */
  selectDelivery(mode: 'home' | 'pickup'): void {
    this.deliveryPickerOpen.set(false);
    if (this.selected_delivery() === mode) return;
    this.selected_delivery.set(mode);
    this.error_message.set('');
    // Toda selección de envío anterior queda obsoleta al cambiar de modo.
    this.clearShippingQuote();
    if (mode === 'pickup') {
      this.selected_address_id.set(null);
      // Se rastrea la promesa para que Continuar la espere si sigue en vuelo.
      this.shipping_fetch_promise = this.preparePickupQuote();
    } else if (mode === 'home') {
      // QUI-850: Si tenía seleccionado efectivo al recoger en tienda y cambia a domicilio,
      // resetear selección y recargar métodos excluyendo efectivo.
      if (this.selectedPaymentMethodObj()?.type === 'cash') {
        this.selected_payment_method_id.set(null);
      }
      this.loadPaymentMethods('home');
    }
  }

  private clearShippingQuote(): void {
    this.shipping_quote_key.set(null);
    this.shipping_quote_failed.set(false);
    this.shipping_options.set([]);
    this.selected_shipping_method_id = null;
    this.selected_shipping_option_id = null;
    this.selected_shipping_method_type = null;
    this.shipping_cost.set(0);
  }

  /** Valor de los productos según el servidor, solo para el carrito que lo recibió. */
  private charged_products: { cart: string; gross: number } | null = null;

  private cartSignature(): string {
    return JSON.stringify(
      (this.cart()?.items ?? []).map((item) => [this.lineKey(item), item.quantity]),
    );
  }

  /** Cotiza con el valor vigente de los productos cuando el servidor ya lo dijo. */
  private quoteShipping(
    address: Parameters<CartService['getShippingEstimates']>[0],
  ): Observable<any[]> {
    const charged = this.charged_products;
    return charged && charged.cart === this.cartSignature()
      ? this.cart_service.getShippingEstimates(address, charged.gross)
      : this.cart_service.getShippingEstimates(address);
  }

  /**
   * La tienda cambió la tarifa mientras el comprador pagaba: se recotiza sola y
   * vuelve a mostrar el pago con el envío nuevo, para que lo revise y confirme.
   */
  private async requoteChangedShipping(err: unknown): Promise<void> {
    const details = (parseApiError(err).details ?? {}) as {
      shipping_rate_id?: unknown;
      shipping_cost?: unknown;
      products_gross?: unknown;
    };
    const rejected = {
      id: this.selected_shipping_option_id,
      cost: this.shipping_cost(),
    };
    if (typeof details.products_gross === 'number') {
      this.charged_products = {
        cart: this.cartSignature(),
        gross: details.products_gross,
      };
    }
    this.clearShippingQuote();
    this.error_message.set('');
    if (this.selected_delivery() === 'pickup') {
      await this.preparePickupQuote();
    } else {
      const key = this.currentAddressKey();
      if (key) await this.refreshShippingQuote(key);
    }
    // La tarifa que eligió se conserva si la tienda la sigue ofreciendo.
    const same = this.shipping_options().find((o) => o.id === rejected.id);
    if (same && this.selected_shipping_option_id !== same.id) {
      this.selectShippingMethod(same, same.cost);
    }
    // Se muestra lo que el servidor va a cobrar por ella, aunque la cotización
    // diga otra cosa: si no, la siguiente confirmación se rechazaría igual.
    const charged = details.shipping_cost;
    if (
      typeof charged === 'number' &&
      this.selected_shipping_option_id != null &&
      this.selected_shipping_option_id === details.shipping_rate_id
    ) {
      this.shipping_cost.set(charged);
      this.shipping_options.update((options) =>
        options.map((o) =>
          o.id === details.shipping_rate_id ? { ...o, cost: charged } : o,
        ),
      );
    }
    if (this.selected_shipping_option_id == null) {
      const message =
        this.error_message() ||
        (this.shipping_coverage() === 'none' || this.shipping_coverage() === 'pickup_only'
          ? 'No hay envío a domicilio para esta dirección. Prueba con otra dirección o elige "Recoger en tienda".'
          : 'No pudimos calcular el envío. Revisa tu conexión e intenta de nuevo.');
      this.step.set(1);
      this.error_message.set(message);
      this.toast.warning(message, 'El envío cambió');
      return;
    }
    if (this.step() > this.paymentStep) this.step.set(this.paymentStep);
    const unchanged =
      this.selected_shipping_option_id === rejected.id &&
      this.shipping_cost() === rejected.cost;
    const message = unchanged
      ? 'No pudimos confirmar este envío. Intenta de nuevo o elige otra opción de entrega.'
      : 'El envío cambió mientras pagabas. Revisa el nuevo valor y confirma.';
    this.error_message.set(message);
    this.toast.warning(message, unchanged ? 'Revisa el envío' : 'El envío cambió');
  }

  /** El envío que el comprador tiene en pantalla, si eligió una tarifa. */
  private quotedShippingCost(): number | undefined {
    const cost = Number(this.shipping_cost());
    return this.selected_shipping_option_id && Number.isFinite(cost) ? cost : undefined;
  }

  private isShippingChange(err: unknown): boolean {
    const code = parseApiError(err).errorCode;
    return !!code && SHIPPING_CHANGED_CODES.includes(code) && !this.cartHasOnlyServices;
  }

  /**
   * El comprador tocó «Envío a domicilio»: elige el modo y sube la dirección
   * al inicio de la pantalla. La preselección automática usa
   * `selectDelivery` y no mueve la página.
   */
  chooseHomeDelivery(): void {
    this.selectDelivery('home');
    this.scrollToDeliveryAddress();
  }

  /**
   * Deja «Dirección de Envío» arriba, justo debajo de la cabecera fija. El
   * foco va al título y no a un campo, para no abrir el teclado del celular.
   */
  private scrollToDeliveryAddress(): void {
    setTimeout(() => {
      const title = this.deliveryAddressTitle()?.nativeElement;
      if (!title) return;
      const header = document.querySelector<HTMLElement>('.ecommerce-header');
      const reduceMotion = window.matchMedia(
        '(prefers-reduced-motion: reduce)',
      ).matches;
      title.style.scrollMarginTop = `${(header?.offsetHeight ?? 0) + 12}px`;
      title.focus({ preventScroll: true });
      title.scrollIntoView({
        behavior: reduceMotion ? 'auto' : 'smooth',
        block: 'start',
      });
    }, 0);
  }

  /** Carga los tipos de entrega de la tienda y preselecciona si hay uno solo. */
  private loadDeliveryOptions(): void {
    if (this.cartHasOnlyServices) return;
    this.loading_delivery_options.set(true);
    this.checkout_service.getDeliveryOptions().subscribe({
      next: (response) => {
        this.loading_delivery_options.set(false);
        if (!response.success) return;
        this.delivery_options.set(response.data ?? []);
        if (this.delivery_options().length === 0) {
          // Tienda sin métodos de envío activos: el paso 0 quedaría vacío
          // sin explicación (auditoría D.3).
          this.error_message.set(
            'Esta tienda aún no tiene formas de entrega configuradas. Comunícate con la tienda para coordinar.',
          );
          return;
        }
        const hasHome = this.offersHomeDelivery();
        const hasPickup = this.offersPickup();
        if (hasHome && !hasPickup) this.selectDelivery('home');
        else if (hasPickup && !hasHome) this.selectDelivery('pickup');
      },
      error: (err) => {
        this.loading_delivery_options.set(false);
        // Telemetría como el resto del checkout (patrón QUI-728).
        // eslint-disable-next-line no-console
        console.error('[checkout] getDeliveryOptions() failed:', err);
        // Paso 0 vacío sin mensaje = comprador bloqueado sin acción
        // (auditoría D.3): se informa y se puede reintentar al reentrar.
        this.error_message.set(
          'No pudimos cargar las formas de entrega. Revisa tu conexión e intenta de nuevo.',
        );
        this.toast.error(
          'No pudimos cargar las formas de entrega',
          'Error de entrega',
        );
      },
    });
  }

  /** Vuelo único de la dirección de la tienda (single-flight por sesión). */
  private store_address_request: Promise<any | null> | null = null;

  /** Dirección de la tienda (tarjeta "recoger"). Resuelve null sin reintentar. */
  private loadStoreAddress(): Promise<any | null> {
    if (this.store_address()) return Promise.resolve(this.store_address());
    if (!this.store_address_request) {
      this.loading_store_address.set(true);
      this.store_address_request = firstValueFrom(
        this.booking_service.getStoreAddress(),
      )
        .then((addr) => {
          this.store_address.set(addr ?? null);
          return addr ?? null;
        })
        .catch(() => null)
        .finally(() => this.loading_store_address.set(false));
    }
    return this.store_address_request;
  }

  /**
   * Cotiza el retiro con la dirección de LA TIENDA y autoselecciona la opción
   * `pickup` (o la primera si no hay). El comprador nunca elige tarifa al
   * recoger: solo confirma el modo.
   */
  private async preparePickupQuote(): Promise<void> {
    const addr = await this.loadStoreAddress();
    if (!addr) {
      this.shipping_coverage.set('none');
      this.error_message.set(
        'La tienda aún no tiene dirección de retiro. Elige otra forma de entrega.',
      );
      return;
    }
    this.loading_shipping.set(true);
    return new Promise<void>((resolve) => {
      this.quoteShipping({
        country_code: addr.country_code ?? 'CO',
        state_province: addr.state_province,
        city: addr.city,
        postal_code: addr.postal_code,
      })
        .subscribe({
          next: (options) => {
            this.loading_shipping.set(false);
            this.shipping_options.set(options ?? []);
            const pickup =
              (options ?? []).find((o: any) => o.method_type === 'pickup') ??
              (options ?? [])[0];
            if (pickup) {
              this.shipping_coverage.set('unknown');
              this.selectShippingMethod(pickup, pickup.cost);
            } else {
              this.shipping_coverage.set('none');
              this.error_message.set(
                'La tienda no tiene retiro configurado. Elige otra forma de entrega.',
              );
            }
            resolve();
          },
          error: () => {
            this.loading_shipping.set(false);
            this.shipping_coverage.set('unknown');
            this.error_message.set(
              'No pudimos cargar el retiro en tienda. Intenta de nuevo.',
            );
            resolve();
          },
        });
    });
  }

  /**
   * Recotiza el domicilio en segundo plano para la dirección indicada.
   * Lo dispara el effect del constructor cuando la dirección queda válida;
   * `nextStep` lo espera antes de avanzar.
   */
  private refreshShippingQuote(key: string): Promise<void> {
    let address: any | null = null;
    if (this.use_new_address()) {
      address = this.mapFormToCalcAddress(this.address_form.getRawValue());
    } else if (this.selected_address_id() != null) {
      const saved = this.addresses().find(
        (a) => a.id === this.selected_address_id(),
      );
      address = saved ? this.mapAddressToCalc(saved) : null;
    }
    if (!address) return Promise.resolve();
    const p = this.fetchShipping(address, false, true, key).then(() => {
      // Solo sella si la dirección no cambió durante el vuelo (la respuesta
      // lenta de una clave vieja nunca pisa la cotización vigente).
      // Una cotización fallida no se sella: «Continuar» la reintenta.
      if (this.currentAddressKey() === key && !this.shipping_quote_failed()) {
        this.shipping_quote_key.set(key);
      }
    });
    this.shipping_fetch_promise = p;
    return p;
  }

  // ... (existing methods)

  // Modified logic: call this when address is finalized (e.g. Next from Address step)
  /**
   * Recalcula las opciones de envío para la dirección activa.
   *
   * Devuelve una promesa que resuelve cuando la respuesta llegó, para que el
   * avance de paso pueda esperarla en vez de dejar al comprador aterrizando en
   * el paso de Pago con la lista todavía vacía y creyendo que no hay cobertura.
   */
  loadShippingOptions(notify = true): Promise<void> {
    if (this.use_new_address() && this.address_form.valid) {
      const address = this.mapFormToCalcAddress(
        this.address_form.getRawValue(),
      );
      if (!address) {
        this.shipping_options.set([]);
        this.shipping_coverage.set('none');
        if (notify) {
          this.error_message.set(
            ERROR_MESSAGES['ORD_SHIP_CITY_UNRESOLVED_001'],
          );
        }
        return Promise.resolve();
      }
      return this.fetchShipping(address, notify);
    }

    if (this.selected_address_id()) {
      const address = this.addresses().find(
        (a) => a.id === this.selected_address_id(),
      );
      if (address) {
        return this.fetchShipping(this.mapAddressToCalc(address), notify);
      }
    }

    return Promise.resolve();
  }

  /**
   * Traduce los IDs del catálogo de api-colombia a NOMBRES de departamento y
   * ciudad, que es lo único que el backend sabe comparar contra las zonas de
   * envío.
   *
   * Fallar acá en silencio es caro: si el catálogo todavía no cargó (cambio de
   * departamento que resetea la lista, o `api-colombia` caído devolviendo `[]`),
   * la conversión no ocurre y se termina mandando el ID crudo como si fuera el
   * nombre de la ciudad. Eso ya pasó: hay direcciones guardadas con
   * `city = "694"` y `state_province = "19"`. Ninguna zona matchea nunca contra
   * eso, y el comprador ve un checkout roto sin explicación.
   *
   * Por eso devolvemos también qué campos NO se pudieron resolver, para que
   * quien llame decida si aborta o avisa.
   */
  private resolveGeoNames(source: any): { value: any; unresolved: string[] } {
    const value = { ...source };
    const unresolved: string[] = [];

    // Sólo Colombia usa selectores por ID; el resto de los países captura
    // departamento y ciudad como texto libre y llega ya resuelto.
    if (value.country_code !== 'CO') return { value, unresolved };

    if (value.state_province) {
      const depId = Number(value.state_province);
      if (Number.isFinite(depId)) {
        const department = this.departments().find((d) => d.id === depId);
        if (department) value.state_province = department.name;
        else unresolved.push('state_province');
      }
    }

    if (value.city) {
      const cityId = Number(value.city);
      if (Number.isFinite(cityId)) {
        const city = this.cities().find((c) => c.id === cityId);
        if (city) {
          value.city = city.name;
          // DANE 5 dígitos. Sin él el emisor cae a "Bogotá/11001" y la
          // DIAN rechaza por incoherencia geográfica (FAJ32/FAK32).
          // El id interno del catálogo ES el código Divipola.
          value.municipality_code = String(cityId);
        } else unresolved.push('city');
      }
    }

    return { value, unresolved };
  }

  private mapFormToCalcAddress(formValue?: any): any | null {
    const raw = formValue ?? this.address_form.getRawValue();
    const { value, unresolved } = this.resolveGeoNames(raw);
    if (unresolved.length > 0) {
      if (this.loading_cities() || this.departments().length === 0) {
        return null;
      }
      console.warn(
        '[checkout] No se pudo resolver el nombre de',
        unresolved.join(', '),
        '— no se consulta el envío con un ID crudo.',
      );
      return null;
    }
    // Paso 5 shipping-distance-pricing: el form trae latitude/longitude del
    // map picker (null sin pin); se omiten sin pin para cotizar por zona.
    if (value.latitude == null || value.longitude == null) {
      delete value.latitude;
      delete value.longitude;
    }
    return value;
  }

  fetchShipping(
    address: any,
    notify = true,
    quiet = false,
    quoteKey?: string,
  ): Promise<void> {
    // `quiet` = recotización de fondo del paso 1 delivery-first: no tapa la
    // pantalla con el spinner global ni spamea toasts (el estado vive en
    // `loading_shipping()` junto a la lista de opciones).
    if (!quiet) this.is_loading.set(true);
    const seq = ++this.shipping_request_seq;
    const stopLoading = () => {
      if (!quiet) this.is_loading.set(false);
      if (seq === this.shipping_request_seq) this.loading_shipping.set(false);
    };
    // Una respuesta para una dirección que ya cambió no toca el estado.
    const isStale = () => !!quoteKey && this.currentAddressKey() !== quoteKey;
    this.loading_shipping.set(true);
    this.shipping_quote_failed.set(false);
    this.shipping_quote_failed_key = null;

    return new Promise<void>((resolve) => {
      this.quoteShipping(address).subscribe({
        next: (options) => {
          // Anti-carrera: la respuesta lenta de una dirección vieja se
          // descarta antes de tocar signals (auditoría D.3).
          // Hotfix «Calculando…»: el descarte también apaga los indicadores
          // de carga; si no, `loading_shipping` quedaba en true para siempre.
          if (isStale()) {
            stopLoading();
            resolve();
            return;
          }
          this.shipping_quote_failed.set(false);
          this.shipping_quote_failed_key = null;
          this.shipping_options.set(options);

          if (options.length > 0) {
            // El backend marca `is_fallback` cuando la dirección NO tiene
            // cobertura de despacho y lo único ofrecido es retirar en tienda.
            const isFallbackOnly = options.every((o: any) => o.is_fallback);
            this.shipping_coverage.set(isFallbackOnly ? 'pickup_only' : 'zone');

            // No pisar la elección del comprador en cada recotización: si la
            // opción elegida sigue existiendo se conserva (ADR-03, F-005).
            // Sin elección previa válida se muestran TODAS las tarifas
            // aplicables y se preselecciona el mejor match solo como
            // sugerencia cambiable (`postal_code_match` primero, si no la
            // primera): cada tarjeta llama a `selectShippingMethod` al hacer
            // clic/teclado y el comprador puede cambiarla sin bloqueo.
            // `canConfirmOrder`/`nextStep` siguen exigiendo un método
            // seleccionado: no hay bypass, solo sugerencia inicial.
            const matchedOption = options.find(
              (o: any) => o.id === this.selected_shipping_option_id,
            );
            const stillValid = Boolean(matchedOption);
            // Solo hay retiro (típico: la zona matcheó pero su única tarifa
            // aplicable es pickup): para el domicilio es sin cobertura — se
            // muestra el estado vacío accionable en vez de una lista vacía.
            const shippable = options.filter(
              (o: any) => o.method_type !== 'pickup',
            );
            if (shippable.length === 0) {
              this.selected_shipping_option_id = null;
              this.selected_shipping_method_id = null;
              this.selected_shipping_method_type = null;
              this.shipping_cost.set(0);
              this.shipping_coverage.set('none');
              if (notify) {
                this.error_message.set(ERROR_MESSAGES['ORD_SHIP_NO_ZONE_001']);
                this.toast.error(
                  ERROR_MESSAGES['ORD_SHIP_NO_ZONE_001'],
                  'Sin cobertura de envío',
                );
              }
            } else if (stillValid && matchedOption) {
              this.shipping_cost.set(matchedOption.cost);
            } else if (!stillValid) {
              // Sugerencia inicial cambiable (ADR-03, F-005), nunca imposición:
              // 1. Si alguna opción coincide con el código postal del comprador, se sugiere esa.
              // 2. Si ninguna coincide o no hay código postal, se sugiere la primera (shippable[0]).
              // El comprador puede elegir otra tarifa sin bloqueo (ver comentario ADR-03 arriba).
              const preferred =
                shippable.find((o: any) => o.postal_code_match) ?? shippable[0];
              this.selectShippingMethod(preferred, preferred.cost);
            }

            if (isFallbackOnly) {
              this.error_message.set('');
            }
          } else {
            this.selected_shipping_method_id = null;
            this.selected_shipping_option_id = null;
            this.selected_shipping_method_type = null;
            this.shipping_cost.set(0);
            this.shipping_coverage.set('none');

            // Antes esto era silencioso: la lista quedaba vacía, el botón se
            // deshabilitaba y el comprador no sabía por qué.
            if (notify) {
              this.error_message.set(ERROR_MESSAGES['ORD_SHIP_NO_ZONE_001']);
              this.toast.error(
                ERROR_MESSAGES['ORD_SHIP_NO_ZONE_001'],
                'Sin cobertura de envío',
              );
            }
          }

          stopLoading();
          resolve();
        },
        error: () => {
          stopLoading();
          // El fallo de una cotización vieja no marca error a la vigente
          // (que sigue en vuelo o ya respondió bien).
          if (isStale()) {
            resolve();
            return;
          }
          this.shipping_coverage.set('unknown');
          this.shipping_quote_failed.set(true);
          this.shipping_quote_failed_key = quoteKey ?? null;
          if (!quiet) {
            this.toast.error(
              'No pudimos cargar las opciones de envío. Intenta de nuevo.',
              'Error de envío',
            );
          }
          resolve();
        },
      });
    });
  }

  /** Nombre de la tarifa elegida para el resumen del paso de pago. */
  selectedShippingOptionName(): string {
    const found = this.shipping_options().find(
      (o: any) => o.id === this.selected_shipping_option_id,
    );
    return found?.method_name ?? 'Envío';
  }

  selectShippingMethod(option: any, cost: number) {
    this.selected_shipping_option_id = option.id;
    this.selected_shipping_method_id = option.method_id;
    this.selected_shipping_method_type = option.method_type || null;
    this.shipping_cost.set(cost);

    this.loadPaymentMethods(option.method_type);
    this.loadEtaPreview(option.method_id);
  }

  async loadEtaPreview(shippingMethodId?: number) {
    const cartId = this.cart()?.id;
    if (!cartId) return;
    try {
      const params = new URLSearchParams({ cart_id: String(cartId) });
      if (shippingMethodId)
        params.set('shipping_method_id', String(shippingMethodId));
      const response = await fetch(
        `${environment.apiUrl}/store/orders/preview-eta?${params}`,
        {
          headers: {
            Authorization: `Bearer ${localStorage.getItem('token')}`,
            'Content-Type': 'application/json',
          },
        },
      );
      if (response.ok) {
        const data = await response.json();
        this.etaPreview.set(data);
      }
    } catch {
      // silently fail - ETA is non-critical
    }
  }

  /**
   * Defensa en profundidad (auditoría D.3 / QUI-850): el backend ya excluye
   * `cash` si el envío no es 'pickup'. La UI refuerza esto no renderizando
   * `cash` a menos que el modo de entrega seleccionado sea 'pickup'.
   */
  private filterPaymentMethods(
    methods: PaymentMethod[],
    isPickup: boolean,
  ): PaymentMethod[] {
    if (isPickup) return methods ?? [];
    return (methods ?? []).filter((m) => m?.type !== 'cash');
  }

  loadPaymentMethods(shippingType?: string): void {
    const effectiveShippingType =
      shippingType ??
      (this.selected_delivery() === 'pickup'
        ? 'pickup'
        : (this.selected_shipping_method_type ?? undefined));

    const isPickup =
      effectiveShippingType === 'pickup' ||
      this.selected_delivery() === 'pickup' ||
      this.selected_shipping_method_type === 'pickup';

    this.loading_payment_methods = true;
    this.checkout_service
      .getPaymentMethods(effectiveShippingType)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (response) => {
          if (response.success) {
            this.payment_methods.set(
              this.filterPaymentMethods(response.data, isPickup),
            );

            // Reset selection if current method is no longer available
            if (this.selected_payment_method_id()) {
              const stillAvailable = this.payment_methods().find(
                (m) => m.id === this.selected_payment_method_id(),
              );
              if (!stillAvailable) {
                this.selected_payment_method_id.set(
                  this.payment_methods()[0]?.id || null,
                );
              }
            } else if (this.payment_methods().length > 0) {
              this.selected_payment_method_id.set(this.payment_methods()[0].id);
            }

            // Update Wompi flag based on current selection
            if (this.selected_payment_method_id()) {
              const selectedMethod = this.payment_methods().find(
                (m) => m.id === this.selected_payment_method_id(),
              );
              this.isWompiPayment.set(
                selectedMethod?.type === 'wompi' ||
                  selectedMethod?.provider === 'wompi',
              );
            } else {
              this.isWompiPayment.set(false);
            }

            // QUI-849: Si el método seleccionado inicialmente es transferencia bancaria y no
            // tiene cuentas cacheadas, precargar el catálogo de cuentas de inmediato para que
            // el modal abra con datos válidos aunque el comprador no haya hecho clic en la tarjeta.
            const initialMethodId = this.selected_payment_method_id();
            if (initialMethodId) {
              const initialMethod = this.payment_methods().find(
                (m) => m.id === initialMethodId,
              );
              if (
                initialMethod?.type === 'bank_transfer' &&
                !this.bankAccountsByMethod().has(initialMethodId)
              ) {
                this.loadBankAccountsForMethod(initialMethodId);
              }
            }
          }
          this.loading_payment_methods = false;
        },
        error: () => {
          this.loading_payment_methods = false;
          this.toast.error(
            'No pudimos cargar los métodos de pago. Intenta de nuevo.',
            'Error',
          );
        },
      });
  }

  mapAddressToCalc(addr: Address) {
    const raw: any = {
      country_code: addr.country_code,
      state_province: addr.state_province,
      city: addr.city,
      postal_code: addr.postal_code || undefined,
    };
    // Paso 5 shipping-distance-pricing: con pin se cotiza por distancia;
    // sin coords se omiten y rige la tarifa de zona, sin error visible.
    // H2: el override del forward-geocode de guardadas gana sobre la fila.
    const override = this.savedCoordsOverride()[addr.id];
    const lat = override?.lat ?? addr.latitude;
    const lng = override?.lng ?? addr.longitude;
    if (lat != null && lng != null) {
      raw.latitude = lat;
      raw.longitude = lng;
    }
    const { value } = this.resolveGeoNames(raw);
    return value;
  }

  /** The step number that corresponds to Payment in the current flow */
  get paymentStep(): number {
    let step = this.cartHasOnlyServices ? 1 : 2;
    if (this.cartHasBookableServices) step++;
    return step;
  }

  /** The step number that corresponds to Confirm in the current flow */
  get confirmStep(): number {
    return this.paymentStep + 1;
  }

  /**
   * Botón principal del paso actual. Lo leen la botonera de escritorio y la
   * barra fija, para que rótulo, carga y bloqueo nunca difieran. Es método y no
   * `computed`: parte de la selección de envío vive en propiedades planas.
   */
  primaryAction(): {
    label: string;
    shortLabel: string | null;
    icon: string;
    /** Logo de marca de WhatsApp en lugar de `icon` (canal WhatsApp). */
    whatsappLogo: boolean;
    loading: boolean;
    disabled: boolean;
  } {
    if (this.step() < this.confirmStep) {
      const missingShipping =
        this.step() === this.paymentStep &&
        !this.cartHasOnlyServices &&
        this.shipping_options().length === 0;
      return {
        label: 'Continuar',
        shortLabel: null,
        icon: 'arrow-right',
        whatsappLogo: false,
        loading: this.crossSellChecking(),
        // Si al comprador le falta algo, el botón sigue activo: `nextStep` le
        // dice qué es y lo lleva ahí.
        disabled:
          missingShipping ||
          (this.step() === 1 &&
            !this.cartHasOnlyServices &&
            !this.canProceedFromAddressStep() &&
            !this.buyerCanFixAddressStep()),
      };
    }

    const busy = this.is_submitting() || this.wompiWidgetLoading();
    const wompi = this.isWompiPayment();
    const addi = this.isAddiPayment();
    const confirmLabel =
      this.cartHasOnlyServices && this.cartHasBookableServices
        ? 'Confirmar Reserva'
        : 'Confirmar Pedido';
    // Canal WhatsApp: el botón principal dice a dónde va el pedido.
    const whatsapp = this.is_whatsapp_channel() && !wompi;
    return {
      label: busy
        ? 'Procesando...'
        : wompi
          ? 'Pagar con Wompi'
          : addi
          ? 'Continuar con Addi'
          : whatsapp
            ? 'Confirmar por WhatsApp'
            : confirmLabel,
      shortLabel: busy ? null : wompi || addi ? 'Pagar' : 'Confirmar',
      icon: wompi || addi ? 'shield-check' : 'check',
      whatsappLogo: whatsapp,
      loading: busy,
      disabled: busy || !this.canConfirmOrder(),
    };
  }

  /**
   * «Continuar por WhatsApp» dentro del checkout: igual que el botón de
   * WhatsApp del carrito (pedido DIRECTO), pero con lo ya llenado —datos del
   * invitado, entrega, dirección, envío, notas y cupón— sin pedirlo de nuevo.
   * Crea la orden con `POST /whatsapp` (domicilio sin tarifa: `POST /checkout`
   * con envío por asignar), copia el pedido y abre el chat de la tienda. Sin
   * método de pago: se acuerda en el chat.
   *
   * Adiciones, reservas y pedido programado no caben en ese endpoint: con
   * ellas se sigue en el checkout por el canal WhatsApp (confirmar → wa.me),
   * así el precio y la cita nunca se pierden.
   */
  continueViaWhatsapp(): void {
    if (
      !this.canSwitchToWhatsapp() ||
      this.is_submitting() ||
      this.whatsapp_fallback_submitting() ||
      // r6 m2: otra instancia (p. ej. la barra del carrito) ya tiene una
      // orden por WhatsApp en vuelo.
      this.store_ui.whatsappOrderInFlight()
    ) {
      return;
    }
    if (!this.canSendDirectWhatsapp()) {
      this.switchToWhatsappChannel();
      return;
    }
    if (!this.collectGuestData()) return;
    if (!this.is_authenticated() && !this.guest_checkout_data?.first_name?.trim()) {
      const message = 'Escribe tu nombre para enviar el pedido por WhatsApp.';
      this.step.set(1);
      this.error_message.set(message);
      this.toast.warning(message, 'Revisa tus datos');
      return;
    }
    this.whatsapp_direct_pending.set(true);
    void this.submitDirectWhatsappOrder().finally(() =>
      this.whatsapp_direct_pending.set(false),
    );
  }

  /** El pedido en curso cabe en el pedido directo (`POST /whatsapp`). */
  private canSendDirectWhatsapp(): boolean {
    const items = this.cart()?.items ?? [];
    return (
      items.length > 0 &&
      !this.cartHasBookableServices &&
      !this.scheduled_slot() &&
      !items.some((i) => i.options?.option_ids?.length)
    );
  }

  /**
   * Pasa el pedido en curso al canal WhatsApp del checkout, igual que entrar
   * con `?channel=whatsapp`: solo cambia el query param, así que lo llenado
   * se conserva. Al confirmar se abre WhatsApp con el pedido.
   */
  private switchToWhatsappChannel(): void {
    this.is_whatsapp_channel.set(true);
    void this.router.navigate([], {
      relativeTo: this.route,
      queryParams: { channel: 'whatsapp' },
      queryParamsHandling: 'merge',
      replaceUrl: true,
    });
    // Si Wompi estaba elegido, el effect del canal limpia la selección y el
    // paso de pago muestra el aviso en línea para elegir otro método.
    this.toast.success(
      'Al confirmar, tu pedido se abrirá en WhatsApp.',
      'Continúas por WhatsApp',
      3000,
    );
  }

  /**
   * Arma el pedido directo con lo ya llenado. La orden sale SIEMPRE con la
   * entrega que eligió el comprador (PR #2011 r3 M1/M2):
   * - Domicilio: exige dirección (la guardada elegida viaja por id, la nueva
   *   en línea) y el servidor cotiza el envío hasta ESA dirección. En una
   *   tienda por distancia sin punto marcado NO se cotiza ni se crea la
   *   orden: vuelve al paso 1 y pide marcar el punto (r6 M1, mismo gate que
   *   «Continuar»). Si con punto la tarifa aún no se puede saber, la orden
   *   se crea con «envío por asignar» y el chat dice «Envío por definir» y
   *   «Total (sin envío)»: nunca un total que parezca final sin el domicilio.
   * - Recoger: viaja el método y la tarifa de retiro (se cotiza si falta; si
   *   no se puede, no se crea la orden — r6 m1).
   * - Sin modo de entrega elegido: se pide antes de crear la orden.
   *
   * r4 m1: como «Continuar» (`nextStep`), si la dirección cambió desde la
   * última cotización (o no hay tarifa elegida) se recotiza ANTES de decidir
   * entre tarifa y «envío por asignar»: la orden nunca sale con la tarifa o
   * zona de la dirección anterior.
   */
  private async submitDirectWhatsappOrder(): Promise<void> {
    const physical = !this.cartHasOnlyServices;
    const delivery = this.selected_delivery();
    if (physical && delivery !== 'home' && delivery !== 'pickup') {
      this.step.set(1);
      this.guideTo('Elige cómo quieres recibir tu pedido.', '.delivery-cards');
      return;
    }
    const home = physical && delivery === 'home';

    let address: {
      shipping_address?: CheckoutShippingAddress;
      shipping_address_id?: number;
    } = {};
    if (home) {
      if (!this.hasDeliveryAddress()) {
        this.step.set(1);
        this.guideToMissingAddress();
        return;
      }
      // r6 M1 (regla del dueño): sin punto en el mapa no se cotiza. Mismo
      // gate que «Continuar» (`nextStep`): en una tienda con tarifa por
      // distancia, una dirección escrita sin punto no se manda a cotizar con
      // un geocode aproximado ni crea la orden.
      if (!this.hasQuotableLocation()) {
        this.step.set(1);
        this.error_message.set(LOCATION_REQUIRED_MESSAGE);
        this.toast.warning('Marca tu ubicación en el mapa.', 'Falta un dato');
        this.focusMapHint('user');
        return;
      }
      const resolved = this.resolveShippingAddressForRequest();
      if (resolved.unresolvedCityError) {
        this.error_message.set(ERROR_MESSAGES['ORD_SHIP_CITY_UNRESOLVED_001']);
        this.toast.error(ERROR_MESSAGES['ORD_SHIP_CITY_UNRESOLVED_001']);
        return;
      }
      address = resolved;
      const key = this.currentAddressKey();
      if (
        key &&
        (key !== this.shipping_quote_key() ||
          this.selected_shipping_option_id == null)
      ) {
        this.is_submitting.set(true);
        try {
          await this.refreshShippingQuote(key);
        } finally {
          this.is_submitting.set(false);
        }
        if (this.shipping_quote_failed()) {
          this.error_message.set(
            'No pudimos calcular el envío. Revisa tu conexión e intenta de nuevo.',
          );
          return;
        }
      }
      if (this.selected_shipping_method_id == null) {
        // r5 m1: el calculador respondió que NO hay envío a esa dirección
        // (o solo retiro). Como el checkout normal, se avisa y no se crea una
        // orden para una dirección que la tienda no cubre. «Envío por
        // asignar» queda solo para cuando la tarifa aún no se puede saber.
        const coverage = this.shipping_coverage();
        if (coverage === 'none' || coverage === 'pickup_only') {
          this.step.set(1);
          this.error_message.set(WHATSAPP_NO_COVERAGE_MESSAGE);
          this.toast.error(WHATSAPP_NO_COVERAGE_MESSAGE, 'Sin cobertura de envío');
          return;
        }
        this.submitWhatsappFallbackOrder();
        return;
      }
    }
    // r5 n2: recoger con la cotización del retiro aún en vuelo → esperarla.
    // r6 m1: si tras esperar sigue sin método/tarifa, se cotiza el retiro
    // como «Continuar» (`preparePickupQuote`); si aun así no hay, se avisa y
    // NO se crea la orden: nunca sale sin la tarifa de retiro que la tienda
    // cobra.
    if (physical && delivery === 'pickup') {
      this.is_submitting.set(true);
      try {
        if (this.loading_shipping() && this.shipping_fetch_promise) {
          await this.shipping_fetch_promise;
        }
        if (this.selected_shipping_method_id == null) {
          await this.preparePickupQuote();
        }
      } finally {
        this.is_submitting.set(false);
      }
      if (this.selected_shipping_method_id == null) {
        // preparePickupQuote ya fijó el mensaje concreto.
        const message =
          this.error_message() ||
          'No pudimos cargar el retiro en tienda. Intenta de nuevo.';
        this.step.set(1);
        this.error_message.set(message);
        this.toast.error(message, 'Recoger en tienda');
        return;
      }
    }
    const inlineAddress = address.shipping_address;

    const request: WhatsappCheckoutRequest = {
      notes: this.notes() || undefined,
      items: toWhatsappItems(this.cart()?.items),
      ...(physical && this.selected_shipping_method_id != null
        ? {
            shipping_method_id: this.selected_shipping_method_id,
            shipping_rate_id: this.selected_shipping_option_id ?? undefined,
            quoted_shipping_cost: this.quotedShippingCost(),
          }
        : {}),
      ...(inlineAddress ? { shipping_address: inlineAddress } : {}),
      ...(address.shipping_address_id != null
        ? { shipping_address_id: address.shipping_address_id }
        : {}),
      guest_customer: this.toGuestCustomer(this.guest_checkout_data),
      ...this.consentPayload(),
      coupon_code: this.coupon_code().trim() || undefined,
    };

    if (this.store_ui.whatsappOrderInFlight()) return;
    this.is_submitting.set(true);
    this.store_ui.setWhatsappOrderInFlight(true);
    this.error_message.set('');
    this.checkout_service
      .whatsappCheckout(request, this.loyalty_reward()?.card_token)
      .pipe(finalize(() => this.store_ui.setWhatsappOrderInFlight(false)))
      .subscribe({
        next: (response) => {
          this.is_submitting.set(false);
          if (!response.success) return;
          this.orderPlaced = true;
          this.rememberGuestAfterOrder();
          this.openWhatsAppFromResponse(response.data, {
            pendingShipping: false,
            contactPhone:
              this.resolveFallbackContact(inlineAddress).phone ||
              this.guest_checkout_data?.phone ||
              undefined,
            deliveryLines: this.whatsappDeliveryLines(inlineAddress),
          });
          this.finishDirectWhatsappOrder(response.data);
        },
        error: async (err) => {
          // Sigue ocupado mientras recotiza: un segundo toque no manda la tarifa vieja.
          const changed = this.isShippingChange(err);
          if (changed) await this.requoteChangedShipping(err);
          this.is_submitting.set(false);
          if (changed) return;
          const msg = this.orderErrorText(err);
          this.error_message.set(msg);
          this.toast.error(msg, 'No se pudo procesar tu pedido');
        },
      });
  }

  private finishDirectWhatsappOrder(data: WhatsappCheckoutResponse): void {
    if (!this.is_authenticated() && data.public_order_token) {
      this.cart_service.clearAllCart();
      this.navigateAfterSuccessOverlay(['/pedido', data.public_order_token], {
        success: true,
      });
    } else {
      this.navigateAfterSuccessOverlay(['/account/orders', data.order_id], {
        success: true,
      });
    }
  }

  /** Lo mismo que hacen «Continuar» y «Confirmar» en escritorio. */
  runPrimaryAction(): void {
    if (this.step() < this.confirmStep) void this.nextStep();
    else this.placeOrder();
  }

  /** Dice qué falta (aviso fijo y flotante) y sube suave hasta ese punto. */
  private guideTo(message: string, selector: string): void {
    this.error_message.set(message);
    this.toast.warning(message, 'Falta un dato');
    setTimeout(() =>
      this.host.nativeElement
        .querySelector(selector)
        ?.scrollIntoView({ behavior: 'smooth', block: 'center' }),
    );
  }

  /** Hay dirección de entrega: la nueva completa o una guardada elegida. */
  private hasDeliveryAddress(): boolean {
    return this.use_new_address()
      ? this.address_form.valid
      : !!this.selected_address_id();
  }

  /** Lleva a completar la dirección nueva o a elegir una guardada. */
  private guideToMissingAddress(): void {
    if (this.use_new_address()) {
      this.guideToAddress();
    } else {
      this.guideTo(
        ERROR_MESSAGES['ECOM_CHECKOUT_ADDR_SAVED_001'],
        'app-customer-address-picker',
      );
    }
  }

  /** Marca la dirección nueva incompleta, dice qué corregir y lleva al campo. */
  private guideToAddress(): void {
    this.address_form.markAllAsTouched();
    const message =
      this.missingAddressFieldsMessage() ||
      ERROR_MESSAGES['ECOM_CHECKOUT_ADDR_REQUIRED_001'];
    this.error_message.set(message);
    this.toast.warning(message, 'Revisa tu dirección');
    focusFirstInvalid(this.host, { scroll: true });
  }

  // Override nextStep to load shipping if moving from Step 1
  async nextStep(): Promise<void> {
    // QUI-1227: el invitado deja nombre y número en el paso 1 (sin ventana).
    if (this.step() === 1 && !this.collectGuestData()) return;

    // Paso 1 delivery-first (solo carritos con físicos): primero el modo de
    // entrega; domicilio pide dirección y cotiza; recoger autocotiza el retiro.
    if (this.step() === 1 && !this.cartHasOnlyServices) {
      const mode = this.selected_delivery();
      if (!mode) {
        this.guideTo('Elige cómo quieres recibir tu pedido.', '.delivery-cards');
        return;
      }

      if (mode === 'pickup') {
        // Esperar la autocotización del retiro si sigue en vuelo.
        if (this.loading_shipping()) {
          await this.shipping_fetch_promise;
        }
        if (this.selected_shipping_method_id == null) {
          await this.preparePickupQuote();
        }
        if (this.selected_shipping_method_id == null) {
          // preparePickupQuote ya fijó el mensaje concreto.
          return;
        }
        this.error_message.set('');
        this.advanceStep();
        return;
      }

      if (this.use_new_address() && !this.address_form.valid) {
        this.guideToAddress();
        return;
      }
      if (!this.use_new_address() && !this.selected_address_id()) {
        this.guideTo(
          ERROR_MESSAGES['ECOM_CHECKOUT_ADDR_SAVED_001'],
          'app-customer-address-picker',
        );
        return;
      }

      // Owner directive (change #2): mientras NO haya coords (ni geocode ni
      // pin ni GPS) para domicilio, no se cotiza ni se avanza con una tarifa
      // por defecto — defensa en profundidad del mismo bloqueo del botón
      // Continuar (ver `canProceedFromAddressStep`).
      if (!this.hasQuotableLocation()) {
        this.error_message.set(LOCATION_REQUIRED_MESSAGE);
        this.toast.warning('Marca tu ubicación en el mapa.', 'Falta un dato');
        this.focusMapHint('user');
        return;
      }

      // If using new address and save_new_address is checked, save it first
      if (
        this.is_authenticated() &&
        this.use_new_address() &&
        this.save_new_address()
      ) {
        this.saveNewAddressAndContinue();
        return;
      }

      // La cotización vive en el paso 1 (la lista se elige aquí, no en Pago).
      // Si la dirección cambió tras la última cotización (o nunca se cotizó),
      // se recotiza y el comprador revisa la lista antes de avanzar: NO se
      // avanza a ciegas con la preferencia automática.
      this.error_message.set('');
      const key = this.currentAddressKey();
      if (
        key &&
        (key !== this.shipping_quote_key() ||
          this.selected_shipping_option_id == null)
      ) {
        await this.refreshShippingQuote(key);
        if (this.shipping_quote_failed()) {
          this.error_message.set(
            'No pudimos calcular el envío. Revisa tu conexión e intenta de nuevo.',
          );
          return;
        }
        if (this.shippableOptions().length === 0) {
          // Sin despacho a domicilio no hay a dónde avanzar: el paso 1
          // muestra el estado vacío accionable (otra dirección o recoger).
          this.error_message.set(
            'No hay envío a domicilio para esta dirección. Prueba con otra dirección o elige "Recoger en tienda".',
          );
          return;
        }
        // La elección explícita vive en el paso Pago junto al total: con
        // cobertura se avanza aunque la tarifa aún no esté elegida (con
        // tarifa única ya viene autoseleccionada). El paso Pago exige la
        // elección antes de Confirmar.
      }
      this.advanceStep();
      return;
    }

    // Booking step validation
    if (this.bookingStep !== null && this.step() === this.bookingStep) {
      if (!this.allBookingSlotsSelected) {
        this.guideTo(
          this.plan_items_needing_booking().length > 0
            ? PLAN_NEEDS_BOOKING_MESSAGE
            : 'Elige un horario para todos los servicios.',
          '[data-guide="booking"]',
        );
        return;
      }
      this.error_message.set('');
      this.advanceStep();
      return;
    }

    // Payment step validation
    if (this.step() === this.paymentStep) {
      // Sin opciones de envío para esta ubicación (carrito físico): el pedido
      // no se puede despachar, así que bloqueamos el avance. Espejo del botón
      // "Continuar" deshabilitado, como defensa en profundidad.
      if (!this.cartHasOnlyServices && this.shipping_options().length === 0) {
        this.error_message.set(
          'No hay opciones de envío disponibles para esta ubicación. Por favor revisa tu dirección.',
        );
        return;
      }

      // Envío primero: en la pantalla va antes que el método de pago.
      if (
        !this.cartHasOnlyServices &&
        (!this.selected_shipping_method_id || this.missingShippingChoice())
      ) {
        this.guideTo('Elige el envío para continuar.', '[data-guide="shipping"]');
        return;
      }

      if (!this.selected_payment_method_id()) {
        this.guideTo('Elige el método de pago para continuar.', '[data-guide="payment"]');
        return;
      }
      if (this.isAddiPayment() && !this.canPayWithAddi()) return;

      // bank_transfer requires the customer to see the
      // payment-instructions modal at least once before advancing. Catches
      // the case where the method is pre-selected (default) and the user
      // never clicked the card to trigger selectPaymentMethod.
      if (
        this.requiresPaymentInstructions() &&
        !this.payment_instructions_acknowledged()
      ) {
        // QUI-849: Asegurar carga de cuentas para bank_transfer si el modal abre directamente
        const currentMethodId = this.selected_payment_method_id();
        if (
          currentMethodId &&
          this.selectedPaymentMethodObj()?.type === 'bank_transfer' &&
          !this.bankAccountsByMethod().has(currentMethodId)
        ) {
          this.loadBankAccountsForMethod(currentMethodId);
        }
        this.error_message.set('');
        this.show_payment_instructions_modal.set(true);
        return;
      }

      // Soporte obligatorio (flag require_payment_receipt de la tienda): sin
      // archivo no hay avance al pago. Se abre el modal, que al pulsar
      // Continuar muestra la alerta y revela la sección de soporte.
      if (this.requiresPaymentReceipt() && !this.payment_receipt_file()) {
        this.error_message.set(
          'Debes subir el soporte de pago para continuar.',
        );
        this.toast.warning(
          'Debes subir el soporte de pago para continuar.',
          'Soporte requerido',
        );
        this.payment_receipt_reveal_token.update((v) => v + 1);
        this.show_payment_instructions_modal.set(true);
        return;
      }
    }

    this.error_message.set('');
    this.advanceStep();
  }

  /**
   * QUI-1090 F8 / P1-1: services booked by date (one day or more, free booking, no
   * station) pick only a start date; with a provider or a station they keep the slots.
   */
  isDayServiceItem(item: { product: ServiceDurationInfo }): boolean {
    return isDateOnlyBookingService(item.product);
  }

  /** Handle booking slot selection from the picker */
  onBookingSlotSelected(
    item: CartItem,
    slot: { date: string; start_time?: string; end_time?: string },
  ): void {
    const newMap = new Map(this.bookingSelections());
    // QUI-1090 F3-1: a day-long service is booked by date only, without time fields.
    const times = isDateOnlyBookingService(item.product)
      ? {}
      : bookingTimes(slot.start_time, slot.end_time);
    newMap.set(this.getBookingKey(item), {
      product_id: item.product_id,
      product_variant_id: item.product_variant_id || undefined,
      date: slot.date,
      ...times,
    });
    this.bookingSelections.set(newMap);
  }

  /** Check if a specific product has a booking selection */
  hasBookingForItem(item: CartItem): boolean {
    return this.bookingSelections().has(this.getBookingKey(item));
  }

  /** Get the booking selection summary for a product */
  getBookingSummary(item: CartItem): string {
    const booking = this.bookingSelections().get(this.getBookingKey(item));
    if (!booking) return '';
    const date = new Date(booking.date + 'T12:00:00');
    const formatted = date.toLocaleDateString('es-CO', {
      weekday: 'short',
      day: 'numeric',
      month: 'short',
    });
    // QUI-1090 D: a day-long service has no time; it starts on the date (arrival time if configured).
    if (isDateOnlyBookingService(item.product)) {
      const arrival = formatArrivalTime(item.product);
      return arrival
        ? `Inicia ${formatted}, llegada ${arrival}`
        : `Inicia ${formatted}`;
    }
    return `${formatted}, ${booking.start_time} - ${booking.end_time}`;
  }

  getBookingKey(item: CartItem): string {
    return `${item.product_id}:${item.product_variant_id ?? 'base'}`;
  }

  /** Quotes every station rental whose slot is chosen, the same quote checkout charges. */
  private watchRentalQuotes(): void {
    const requests = computed(() => {
      const selections = this.bookingSelections();
      return (this.cart()?.items ?? []).flatMap((item) => {
        const booking = selections.get(this.getBookingKey(item));
        // A group package (plan) costs the server quote for its people (S14), the price checkout charges.
        if (isBookedPlan(item.product, item.variant)) {
          if (!booking?.date || booking.pax_adults == null) return [];
          return [
            {
              key: this.getBookingKey(item),
              item,
              booking: { ...booking, start_time: booking.start_time ?? '' },
              plan: true,
            },
          ];
        }
        if (item.product?.rental_pricing_mode !== 'station_rate') return [];
        if (!booking?.station_id || !booking.date || !booking.start_time)
          return [];
        return [
          {
            key: this.getBookingKey(item),
            item,
            booking: { ...booking, start_time: booking.start_time },
            plan: false,
          },
        ];
      });
    });
    toObservable(requests)
      .pipe(
        distinctUntilChanged(
          (a, b) =>
            JSON.stringify(a.map(quoteRequestSignature)) ===
            JSON.stringify(b.map(quoteRequestSignature)),
        ),
        // r5 P2-1: «Pagar» waits while a plan quote is pending.
        tap((list) => this.plan_quote_loading.set(list.some((r) => r.plan))),
        switchMap((list) =>
          list.length === 0
            ? of([] as QuoteOutcome[])
            : forkJoin(
                list.map((r) =>
                  r.plan
                    ? this.catalogService
                        .quotePlan(r.item.product_id, {
                          date: r.booking.date,
                          departure_id: r.booking.departure_id ?? undefined,
                          pax_adults: r.booking.pax_adults ?? 1,
                          pax_children: r.booking.pax_children ?? 0,
                          ...(r.item.product_variant_id
                            ? { product_variant_id: r.item.product_variant_id }
                            : {}),
                        })
                        .pipe(
                          // The line total with its taxes, what checkout charges (cart prices are gross too).
                          map(
                            (quote): QuoteOutcome => [
                              r.key,
                              Number(quote.final_price ?? quote.price),
                            ],
                          ),
                          // r4 P2-3: a failed plan quote is shown on its line and blocks «Pagar».
                          catchError((err) =>
                            of<QuoteOutcome>({
                              key: r.key,
                              error:
                                extractApiErrorMessage(err) ||
                                'No se pudo calcular el precio del plan.',
                            }),
                          ),
                        )
                    : this.booking_service
                        .getRentalQuote(
                          r.item.product_id,
                          r.booking.station_id!,
                          r.booking.date,
                          r.booking.start_time,
                          r.item.product_variant_id ?? undefined,
                        )
                        .pipe(
                          map(
                            (quote): QuoteOutcome =>
                              quote.pricing_mode === 'station_rate'
                                ? [r.key, quote.amount]
                                : null,
                          ),
                          catchError(() => of<QuoteOutcome>(null)),
                        ),
                ),
              ),
        ),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe((outcomes) => {
        this.plan_quote_loading.set(false);
        this.rental_quotes.set(
          Object.fromEntries(
            outcomes.filter((o): o is [string, number] => Array.isArray(o)),
          ),
        );
        this.plan_quote_errors.set(
          Object.fromEntries(
            outcomes
              .filter(
                (o): o is { key: string; error: string } =>
                  o != null && !Array.isArray(o),
              )
              .map((o) => [o.key, o.error]),
          ),
        );
      });
  }

  /**
   * Lookup de la reserva pre-cargada (`bookingSelections`) por item del
   * carrito. El template lo usa para pasar `initialDate/initialStartTime/
   * initialEndTime` al `BookingSlotPickerComponent` cuando el usuario
   * recién salió del flujo `BookingComponent` y ya eligió fecha + slot.
   * Sin esto, la sección "Reserva de Horario" del checkout mostraba el
   * picker vacío y el cliente tenía que re-elegir todo (lo que generaba
   * también órdenes huérfanas en la práctica).
   */
  preBookedSelectionFor(item: CartItem): BookingSelection | undefined {
    return this.bookingSelections().get(this.getBookingKey(item));
  }

  /**
   * True si al menos uno de los bookings reservados requiere "A
   * domicilio" — leído del Map de selecciones (signal). Usado por el
   * template para renderizar el bloque `<customer-address-picker>` +
   * mapa + form DENTRO del step "Reserva". La modalidad se eligió en
   * el BookingComponent, no en el checkout.
   */
  hasHomeBooking(): boolean {
    for (const item of this.bookableItems) {
      const sel = this.preBookedSelectionFor(item);
      if (sel?.service_location_type === 'home') return true;
    }
    return false;
  }

  /**
   * Saves the new address to the customer's account, then continues to the next step
   */
  private saveNewAddressAndContinue(): void {
    // Prepare address payload with converted names
    const addressPayload = this.prepareAddressPayload();

    // Ciudad o departamento sin resolver: `prepareAddressPayload` ya avisó.
    // No guardamos una dirección que nunca podrá cotizar envío.
    if (!addressPayload) return;

    this.is_loading.set(true);

    this.account_service.createAddress(addressPayload).subscribe({
      next: async (response) => {
        if (response.success) {
          // Add the new address to the list and select it
          this.addresses.update((addresses) => [...addresses, response.data]);
          this.selected_address_id.set(response.data.id);
          this.use_new_address.set(false);
          this.toast.success(
            'Dirección guardada correctamente',
            'Dirección guardada',
          );
        }
        // Continue with shipping options
        this.error_message.set('');
        await this.loadShippingOptions();
        // Owner directive (change #2): con coords ya resueltas (verificado
        // antes de llamar a este método) pero sin tarifa devuelta, tampoco
        // se avanza — mismo bloqueo que la ruta de dirección ya guardada.
        if (this.shippableOptions().length === 0) {
          this.error_message.set(
            'No hay envío a domicilio para esta dirección. Prueba con otra dirección o elige "Recoger en tienda".',
          );
          this.is_loading.set(false);
          return;
        }
        this.advanceStep();
        this.is_loading.set(false);
      },
      error: async () => {
        this.is_loading.set(false);
        // Still continue even if save fails, but notify user
        this.toast.warning(
          'La dirección no pudo guardarse, pero puedes continuar con tu compra',
          'Aviso',
        );
        this.error_message.set('');
        await this.loadShippingOptions();
        if (this.shippableOptions().length === 0) {
          this.error_message.set(
            'No hay envío a domicilio para esta dirección. Prueba con otra dirección o elige "Recoger en tienda".',
          );
          return;
        }
        this.advanceStep();
      },
    });
  }

  /**
   * Prepares the address payload with converted department/city names for Colombia
   */
  private prepareAddressPayload(): any | null {
    const { value, unresolved } = this.resolveGeoNames(
      this.address_form.getRawValue(),
    );

    // Guardar la dirección con el ID del catálogo en el campo `city` la deja
    // permanentemente inservible para calcular envíos. Preferimos no guardarla.
    if (unresolved.length > 0) {
      this.error_message.set(ERROR_MESSAGES['ORD_SHIP_CITY_UNRESOLVED_001']);
      this.toast.error(ERROR_MESSAGES['ORD_SHIP_CITY_UNRESOLVED_001']);
      return null;
    }

    // Add required fields for the API
    const payload = {
      ...value,
      type: 'shipping',
      is_primary: this.addresses().length === 0, // Make it primary if it's the first address
    };
    // `municipality_code` es un artefacto de la cotización (id interno del
    // catálogo, no código DANE) y el endpoint de guardado lo rechaza con 400
    // `property municipality_code should not exist`. No se persiste.
    delete payload.municipality_code;
    return payload;
  }

  /**
   * Avanza a la siguiente etapa llevando la vista al tope con scroll suave,
   * para que cada etapa siempre se vea desde arriba.
   */
  private advanceStep(): void {
    // QUI-1138: antes de entrar al pago se ofrece «¿Se te olvidó algo?».
    if (this.crossSellChecking()) return;
    if (this.step() + 1 === this.paymentStep && this.canOfferCrossSell()) {
      void this.offerCrossSell(true);
      return;
    }
    this.moveToNextStep();
  }

  private moveToNextStep(): void {
    this.step.set(this.step() + 1);
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  // ========== VENTA CRUZADA «¿Se te olvidó algo?» (QUI-1138) ==========

  /** Configuración efectiva; `null` = apagado (el checkout no cambia). */
  private crossSellConfig(): CrossSellConfig | null {
    return normalizeCrossSellConfig(
      this.tenant_facade.getCurrentDomainConfig()?.customConfig?.ecommerce
        ?.checkout?.cross_sell,
    );
  }

  private canOfferCrossSell(): boolean {
    return (
      !this.crossSellOffered &&
      !this.crossSellChecking() &&
      !this.is_submitting() &&
      this.crossSellConfig() !== null
    );
  }

  /**
   * Busca las sugerencias y abre el panel. Sin sugerencias (o si el catálogo
   * falla) el paso se salta solo: con `advance` sigue directo al pago.
   */
  private async offerCrossSell(advance: boolean): Promise<void> {
    const config = this.crossSellConfig();
    if (!config) {
      if (advance) this.moveToNextStep();
      return;
    }
    const stepAtStart = this.step();
    this.crossSellChecking.set(true);
    this.crossSellOffered = true;
    let suggestions: EcommerceProduct[] = [];
    try {
      suggestions = await this.loadCrossSellSuggestions(config);
    } catch {
      suggestions = [];
    } finally {
      this.crossSellChecking.set(false);
    }
    // El cliente se movió mientras se consultaba: no se interrumpe.
    if (this.step() !== stepAtStart) return;
    if (suggestions.length === 0) {
      if (advance) this.moveToNextStep();
      return;
    }
    this.crossSellPaymentStepAtOpen = advance ? this.paymentStep : null;
    this.crossSellTitle.set(config.title);
    this.crossSellProducts.set(suggestions);
    this.crossSellAddedIds.set([]);
    this.crossSellOpen.set(true);
  }

  private async loadCrossSellSuggestions(
    config: CrossSellConfig,
  ): Promise<EcommerceProduct[]> {
    const cartProductIds = Array.from(
      new Set((this.cart()?.items ?? []).map((item) => item.product_id)),
    );
    const fetchProducts = (query: CatalogQuery) =>
      this.catalogService
        .getProducts(query)
        .pipe(map((response) => response.data ?? []));

    // Primero las categorías de lo que ya lleva, para pedir al catálogo solo
    // las categorías pendientes: si no, el corte de 50 podría llenarse con
    // una categoría ya cubierta y dejar fuera las demás.
    const [explicit_products, cart_products] = await firstValueFrom(
      forkJoin([
        config.product_ids.length > 0
          ? fetchProducts({
              ids: config.product_ids.join(','),
              limit: config.product_ids.length,
            })
          : of([] as EcommerceProduct[]),
        config.category_ids.length > 0 && cartProductIds.length > 0
          ? fetchProducts({
              ids: cartProductIds.slice(0, 100).join(','),
              limit: 100,
            })
          : of([] as EcommerceProduct[]),
      ]).pipe(timeout({ first: 8000 })),
    );
    const cart_category_ids = cart_products.flatMap((p) =>
      (p.categories ?? []).map((c) => c.id),
    );
    const pending_category_ids = config.category_ids.filter(
      (id) => !cart_category_ids.includes(id),
    );
    const category_products =
      pending_category_ids.length > 0
        ? await firstValueFrom(
            fetchProducts({
              category_ids: pending_category_ids.join(','),
              limit: 50,
            }).pipe(timeout({ first: 8000 })),
          )
        : [];

    return selectCrossSellSuggestions({
      config,
      explicit_products,
      category_products,
      cart_product_ids: cartProductIds,
      cart_category_ids,
    });
  }

  /** «Agregar» del panel: con variantes o presentaciones abre su selector. */
  onCrossSellAdd(product: EcommerceProduct): void {
    // Ya agregado o en vuelo: un segundo toque no suma otra unidad.
    if (
      this.crossSellAddedIds().includes(product.id) ||
      this.crossSellAddingId() !== null
    ) {
      return;
    }
    if (
      crossSellNeedsSelector(product) ||
      this.product_options.hasOptions(product.id)
    ) {
      this.onQuickView(product);
      return;
    }
    this.crossSellAddingId.set(product.id);
    const result = this.cart_service.addProduct(product.id, 1);
    if (!result) {
      // Carrito de invitado: la línea ya quedó guardada (localStorage) aunque
      // `cart()` se recargue después del catálogo por HTTP. Se marca ya.
      this.crossSellAddingId.set(null);
      this.markCrossSellAdded(product.id);
      return;
    }
    result
      .pipe(
        takeUntilDestroyed(this.destroyRef),
        finalize(() => this.crossSellAddingId.set(null)),
      )
      .subscribe({
        next: () => this.markCrossSellAdded(product.id),
        error: () =>
          this.toast.error('No pudimos agregar el producto. Intenta de nuevo.'),
      });
  }

  /** El selector (vista rápida) ya agregó: solo se marca en el panel. */
  onQuickViewAddedToCart(product: { id: number }): void {
    if (this.crossSellOpen()) this.markCrossSellAdded(product.id);
  }

  /**
   * Marca «Agregado» en cuanto la adición se confirmó. No se consulta
   * `cart()`: el carrito de invitado (y la vista rápida con sesión) se
   * actualizan de forma asíncrona y la marca se perdería.
   */
  private markCrossSellAdded(productId: number): void {
    if (this.crossSellAddedIds().includes(productId)) return;
    this.crossSellAddedIds.update((ids) => [...ids, productId]);
  }

  /** «No, gracias» / «Continuar al pago». */
  async onCrossSellContinue(): Promise<void> {
    if (this.crossSellContinuing()) return;
    const expectedPaymentStep = this.crossSellPaymentStepAtOpen;
    if (expectedPaymentStep !== null && this.paymentStep === expectedPaymentStep) {
      // Lo agregado puede cambiar el envío (peso, envío gratis por monto):
      // se recotiza antes de mostrar el pago para que el total visto sea el
      // que se cobra.
      const key =
        this.crossSellAddedIds().length > 0 ? this.currentAddressKey() : null;
      if (key) {
        this.crossSellContinuing.set(true);
        try {
          await this.refreshShippingQuote(key);
        } finally {
          this.crossSellContinuing.set(false);
        }
        // Cerró con la X mientras se recotizaba: se queda donde estaba.
        if (!this.crossSellOpen()) {
          this.crossSellPaymentStepAtOpen = null;
          return;
        }
        if (this.shipping_quote_failed()) {
          this.closeCrossSell();
          this.error_message.set(
            'No pudimos calcular el envío. Revisa tu conexión e intenta de nuevo.',
          );
          return;
        }
        if (this.shippableOptions().length === 0) {
          this.closeCrossSell();
          this.error_message.set(
            'No hay envío a domicilio para esta dirección. Prueba con otra dirección o elige "Recoger en tienda".',
          );
          return;
        }
      }
      this.closeCrossSell();
      this.moveToNextStep();
      return;
    }
    this.closeCrossSell();
    if (expectedPaymentStep === null) return;
    // Lo agregado cambió los pasos (p. ej. un producto con envío en un
    // carrito de servicios): se vuelve al primero para completar la entrega.
    this.step.set(1);
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  private closeCrossSell(): void {
    this.crossSellOpen.set(false);
    this.crossSellPaymentStepAtOpen = null;
  }

  prevStep(): void {
    this.step.set(this.step() - 1);
  }

  /**
   * Cierre común de un pedido creado sin pasarela: WhatsApp (si aplica) y
   * navegación al detalle. Lo usan el flujo normal y el pedido de $0 que
   * salta Wompi (QUI-1160).
   */
  private completePlacedOrder(
    data: CheckoutResponse,
    resolvedNewAddress?: CheckoutShippingAddress,
  ): void {
    // Canal WhatsApp: mismo flujo, pero al finalizar muestra el resumen,
    // copia el pedido y abre el WhatsApp de la tienda con ese texto.
    if (this.is_whatsapp_channel()) {
      this.openWhatsAppFromResponse(data, {
        pendingShipping: false,
        contactPhone:
          this.resolveFallbackContact(resolvedNewAddress).phone ||
          this.guest_checkout_data?.phone ||
          undefined,
        deliveryLines: this.whatsappDeliveryLines(resolvedNewAddress),
      });
    }
    if (!this.is_authenticated() && data.public_order_token) {
      this.cart_service.clearAllCart();
      this.navigateAfterSuccessOverlay(['/pedido', data.public_order_token], {
        success: true,
      });
    } else {
      this.navigateAfterSuccessOverlay(['/account/orders', data.order_id], {
        success: true,
      });
    }
  }

  /**
   * Paso 10 — transición pedido→detalle: muestra el overlay de éxito y
   * navega tras ~1000ms (ventana 900-1200ms del plan). Ambas ramas de éxito
   * (normal y Wompi APPROVED) pasan por aquí.
   */
  private navigateAfterSuccessOverlay(
    commands: (string | number)[],
    queryParams: Record<string, string | number | boolean>,
  ): void {
    this.showOrderSuccessOverlay.set(true);
    if (this.order_success_timer) clearTimeout(this.order_success_timer);
    this.order_success_timer = setTimeout(() => {
      this.order_success_timer = null;
      this.showOrderSuccessOverlay.set(false);
      void this.router.navigate(commands, { queryParams });
    }, 1000);
  }

  /**
   * Resolves the shipping-address portion of a `CheckoutRequest` from the
   * current step-1 state (new-address form vs a selected saved address).
   * Extracted from `placeOrder()` so `submitWhatsappFallbackOrder()` can
   * reuse the exact same resolution instead of duplicating it.
   *
   * Returns `{}` when the cart has no physical items (nothing to resolve).
   * `unresolvedCityError: true` means the typed address' city/department
   * catalog IDs could not be mapped to names yet — the caller must abort
   * with `ORD_SHIP_CITY_UNRESOLVED_001`, exactly as `placeOrder()` always
   * has (never send a raw catalog ID as the city name).
   */
  private resolveShippingAddressForRequest(): {
    shipping_address?: CheckoutShippingAddress;
    shipping_address_id?: number;
    unresolvedCityError?: boolean;
  } {
    if (this.cartHasOnlyServices) return {};
    if (this.use_new_address()) {
      const { value: addressValue, unresolved } = this.resolveGeoNames(
        this.address_form.getRawValue(),
      );
      if (unresolved.length > 0) {
        return { unresolvedCityError: true };
      }
      return { shipping_address: addressValue };
    }
    if (this.selected_address_id()) {
      return { shipping_address_id: this.selected_address_id() ?? undefined };
    }
    return {};
  }

  /**
   * A.4 CP-facturacion-fixes: one key per purchase attempt. Retries of the
   * SAME attempt reuse it (the backend returns the first response); a new
   * attempt (after a visible error) generates another. Extracted from
   * `placeOrder()` so `submitWhatsappFallbackOrder()` shares the exact same
   * generation logic.
   */
  private newIdempotencyKey(): string {
    return typeof crypto !== 'undefined' && 'randomUUID' in crypto
      ? crypto.randomUUID()
      : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  }

  placeOrder(): void {
    // r5 P1-2: a plan is paid only with the people (and event) chosen in /book.
    if (this.plan_items_needing_booking().length > 0) {
      this.error_message.set(PLAN_NEEDS_BOOKING_MESSAGE);
      return;
    }
    // r5 P2-1: the total is not final until the plan quote answers.
    if (this.plan_quote_loading()) {
      this.error_message.set(
        'Espera un momento: estamos calculando el precio del plan.',
      );
      return;
    }
    const planQuoteError = Object.values(this.plan_quote_errors())[0];
    if (planQuoteError) {
      this.error_message.set(planQuoteError);
      return;
    }
    if (!this.selected_payment_method_id()) {
      this.error_message.set('Por favor selecciona un método de pago');
      return;
    }
    // Soporte obligatorio: sin comprobante no se finaliza la compra (defensa
    // en profundidad junto al gate de nextStep y al bloqueo del modal).
    if (this.requiresPaymentReceipt() && !this.payment_receipt_file()) {
      this.error_message.set(
        'Debes subir el soporte de pago para finalizar la compra.',
      );
      this.toast.warning(
        'Debes subir el soporte de pago para finalizar la compra.',
        'Soporte requerido',
      );
      this.payment_receipt_reveal_token.update((v) => v + 1);
      this.show_payment_instructions_modal.set(true);
      return;
    }

    // Guard: if the cart has service items but no booking was selected
    // (e.g. user went straight to checkout without the BookingComponent flow),
    // block the order so we don't create another orphan. The error message
    // points them back to the product page to reserve properly.
    if (this.cartHasBookableServices && this.bookingSelections().size === 0) {
      const firstService = this.bookableItems[0];
      const productId = firstService?.product_id;
      this.error_message.set(
        productId
          ? 'Debes seleccionar fecha y hora para reservar el servicio. Vuelve al producto para reservar.'
          : 'Debes seleccionar fecha y hora para reservar el servicio.',
      );
      this.toast.error(this.error_message());
      if (productId) {
        // Defer the redirect so the toast is visible first.
        setTimeout(() => this.router.navigate(['/products', productId]), 1500);
      }
      return;
    }

    if (!this.collectGuestData()) return;

    this.is_submitting.set(true);
    this.error_message.set('');

    const request: CheckoutRequest = {
      payment_method_id: this.selected_payment_method_id()!,
      notes: this.notes() || undefined,
      // Canal unificado: "Finalizar por WhatsApp" crea la orden por este
      // mismo núcleo; el backend la marca channel='whatsapp'.
      ...(this.is_whatsapp_channel() ? { channel: 'whatsapp' as const } : {}),
      // Only include shipping fields when cart has physical items
      ...(!this.cartHasOnlyServices
        ? {
            shipping_method_id: this.selected_shipping_method_id || undefined,
            shipping_rate_id: this.selected_shipping_option_id || undefined,
            quoted_shipping_cost: this.quotedShippingCost(),
          }
        : {}),
      // Include booking data if there are bookable services
      ...(this.cartHasBookableServices && this.bookingSelections().size > 0
        ? {
            bookings: Array.from(this.bookingSelections().values()),
          }
        : {}),
      // Always send cart items as fallback (in case backend cart is empty/not synced)
      items: this.cart()?.items?.map((item: CartItem) => ({
        product_id: item.product_id,
        product_variant_id: item.product_variant_id || undefined,
        quantity: item.quantity,
        // La presentación elegida viaja al backend: sin ella el pedido sale
        // al precio de la presentación por defecto (típicamente la unitaria)
        // y el comprador paga otra cosa de la que eligió.
        price_tier_id: item.price_tier?.id ?? undefined,
        notes: item.notes?.trim() || undefined,
        // Adiciones: solo los ids; el servidor recalcula el precio. Siempre
        // viajan (vacías si no se eligió) para que exija los obligatorios.
        option_ids: item.options?.option_ids ?? [],
      })),
      // Pedido programado: solo si el cliente eligió una franja.
      ...(this.scheduled_slot()
        ? {
            schedule: {
              ...this.scheduled_slot()!,
              fulfillment_type:
                this.selected_delivery() === 'home'
                  ? ('delivery' as const)
                  : ('pickup' as const),
            },
          }
        : {}),
      guest_customer: this.toGuestCustomer(this.guest_checkout_data),
      ...this.consentPayload(),
      // Send coupon code as raw string; backend validates and recomputes
      // the total. Frontend never sends a precomputed grand_total.
      coupon_code: this.coupon_code().trim() || undefined,
      // bank_transfer: backend resuelve y valida la cuenta con
      // `resolveAndValidateBankAccount`. Solo viajamos el id cuando el
      // método actual lo soporta y el cliente eligió una cuenta. Para el
      // resto de métodos omitimos el campo (undefined) para que el backend
      // no lo inspeccione.
      ...(this.requiresPaymentInstructions() &&
      this.selected_bank_account_id() != null
        ? { bank_account_id: this.selected_bank_account_id() }
        : {}),
    };

    const shippingAddress = this.resolveShippingAddressForRequest();
    if (shippingAddress.unresolvedCityError) {
      // Mandar el ID del catálogo como nombre de ciudad deja la orden con una
      // dirección de envío inservible para despacho. Abortamos.
      this.is_submitting.set(false);
      this.error_message.set(ERROR_MESSAGES['ORD_SHIP_CITY_UNRESOLVED_001']);
      this.toast.error(ERROR_MESSAGES['ORD_SHIP_CITY_UNRESOLVED_001']);
      return;
    }
    if (shippingAddress.shipping_address) {
      request.shipping_address = shippingAddress.shipping_address;
    } else if (shippingAddress.shipping_address_id != null) {
      request.shipping_address_id = shippingAddress.shipping_address_id;
    }

    // QUI-1406: la orden que quedó esperando a Addi se reintenta igual, o se cierra
    // antes de crear otra: nunca quedan dos cobros de la misma compra.
    const requestKey = JSON.stringify(request);
    // Al recargar o en otra pestaña se pierde esa orden. La de un cliente con cuenta la
    // cierra el servidor; la de un invitado se cierra con lo que guardó este navegador.
    const kept = this.addiOrder ? null : this.cart_service.guestOrderAtAddi();
    if (kept) {
      this.addiOrder = { orderId: null, token: kept.order, request: '', earlier: !kept.sameCart };
    }
    if (this.addiOrder && !(this.isAddiPayment() && this.addiOrder.request === requestKey)) {
      this.closeAddiOrderAndRetry();
      return;
    }
    if (this.isAddiPayment()) {
      void this.payWithAddi(request, requestKey);
      return;
    }

    const idempotencyKey = this.newIdempotencyKey();

    const receiptFile = this.requiresPaymentInstructions()
      ? this.payment_receipt_file()
      : null;

    // Defensa en profundidad: en canal WhatsApp Wompi no confirma (no abriría
    // WhatsApp). El effect del canal ya limpia la selección.
    if (this.isWompiPayment() && this.wompiBlockedByWhatsapp()) {
      this.is_submitting.set(false);
      this.error_message.set(this.wompiWhatsappNotice);
      return;
    }

    // Wompi payment flow: create order first, then open widget.
    if (this.isWompiPayment()) {
      this.wompiWidgetLoading.set(true);
      this.is_submitting.set(false);
      // QUI-1160 (PR #1683 P2-4): lines read before the request, while the
      // cart is still loaded; only an all-services $0 order skips Wompi.
      const cartLines = this.cart()?.items ?? [];

      this.checkout_service
        .checkout(request, receiptFile, idempotencyKey, this.loyalty_reward()?.card_token)
        .subscribe({
          next: (response) => {
            if (response.success) {
              this.orderPlaced = true;
              this.rememberGuestAfterOrder();
              const orderId = response.data.order_id;
              const publicOrderToken = response.data.public_order_token;
              // Use the backend-authoritative total returned in the order
              // creation response — never recompute on the client because
              // promotions + coupon discounts only exist server-side.
              const totalAmount = Number(response.data.total);

              // QUI-1160: pedido de $0 solo de servicios («Sin costo»): no
              // hay nada que cobrar y Wompi no procesa $0. Se confirma como un
              // pedido normal y la tienda lo cierra sin cobro. PR #1683 P2-4:
              // un pedido de $0 con productos (cupón 100 %) sigue como antes.
              // QUI-1492: si el $0 es por un premio de fidelidad, lo dice el servidor.
              if (
                response.data.nothing_to_pay ||
                isFreeServiceOnlyOrder(response.data.total, cartLines)
              ) {
                this.wompiWidgetLoading.set(false);
                this.completePlacedOrder(
                  response.data,
                  shippingAddress.shipping_address,
                );
                return;
              }

              this.checkout_service
                .prepareWompiPayment(
                  orderId,
                  totalAmount,
                  undefined,
                  publicOrderToken
                    ? `${window.location.origin}/pedido/${publicOrderToken}?wompi_callback=true`
                    : `${window.location.origin}/account/orders/${orderId}?wompi_callback=true`,
                  publicOrderToken,
                )
                .subscribe({
                  next: (res) => {
                    this.wompiWidgetLoading.set(false);
                    this.openWompiWidget(res.data, orderId, publicOrderToken);
                  },
                  error: (err) => {
                    this.wompiWidgetLoading.set(false);
                    const msg = this.orderErrorText(err);
                    this.error_message.set(msg);
                    this.toast.error(msg, 'Error al preparar pago');
                  },
                });
            }
          },
          error: async (err) => {
            const changed = this.isShippingChange(err);
            if (changed) await this.requoteChangedShipping(err);
            this.wompiWidgetLoading.set(false);
            if (changed) return;
            const msg = this.orderErrorText(err);
            this.error_message.set(msg);
            this.toast.error(msg, 'Error al procesar el pedido');
          },
        });

      return;
    }

    this.checkout_service
      .checkout(request, receiptFile, idempotencyKey, this.loyalty_reward()?.card_token)
      .subscribe({
        next: (response) => {
          if (response.success) {
            this.orderPlaced = true;
            this.rememberGuestAfterOrder();
            this.is_submitting.set(false);
            this.completePlacedOrder(
              response.data,
              shippingAddress.shipping_address,
            );
          }
        },
        error: async (err) => {
          const changed = this.isShippingChange(err);
          if (changed) await this.requoteChangedShipping(err);
          this.is_submitting.set(false);
          if (changed) return;
          const msg = this.orderErrorText(err);
          this.error_message.set(msg);
          this.toast.error(msg, 'Error al procesar el pedido');
        },
      });
  }

  /**
   * QUI-1217: los interruptores del comprador con sesión muestran el permiso
   * guardado en la tienda (sin contarlo como respuesta). Si el comprador ya
   * tocó un interruptor, no se pisa. Un fallo deja el valor por defecto, que
   * igual no se envía mientras no lo cambie.
   */
  loadSavedConsent(): void {
    this.account_service
      .getProfile()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (response) => {
          const profile = response?.data;
          if (!profile) return;
          if (
            profile.contact_consent !== undefined &&
            !this.contact_consent.touched()
          ) {
            this.contact_consent.reset(profile.contact_consent);
          }
          if (
            profile.smart_ads_consent !== undefined &&
            !this.smart_ads_consent.touched()
          ) {
            this.smart_ads_consent.reset(profile.smart_ads_consent);
          }
        },
        error: () => undefined,
      });
  }

  /** Solo los permisos que el comprador cambió (ausente = sin cambio). */
  private consentPayload(): MarketingConsentPayload {
    const payload: MarketingConsentPayload = {};
    const contact = this.contact_consent.payload();
    const smartAds = this.smart_ads_consent.payload();
    if (contact !== undefined) payload.contact_consent = contact;
    if (smartAds !== undefined) payload.smart_ads_consent = smartAds;
    return payload;
  }

  /**
   * QUI-1227: el invitado solo debe dar correo si de verdad agenda (el
   * servidor lo exige con `bookings`, STATION_BOOKING_014). Tener un servicio
   * reservable en el carrito sin elegir horario no basta.
   */
  guestRequiresEmail(): boolean {
    return this.cartHasBookableServices && this.bookingSelections().size > 0;
  }

  /**
   * QUI-1227: valida y guarda los datos del invitado del paso 1. Con sesión
   * no hace nada. Si faltan datos vuelve al paso 1 y señala los campos, en
   * vez de abrir una ventana. Devuelve si se puede seguir.
   */
  collectGuestData(): boolean {
    if (this.is_authenticated()) return true;
    const form = this.guestForm();
    if (!form) return true;
    if (!form.validate()) {
      const message = form.pendingMessage();
      if (this.step() !== 1) this.step.set(1);
      this.error_message.set(message);
      this.toast.warning(message, 'Revisa tus datos');
      setTimeout(() => form.focusFirstError());
      return false;
    }
    this.guest_checkout_data = form.value();
    this.onGuestPhoneChange(this.guest_checkout_data.phone ?? '');
    this.error_message.set('');
    return true;
  }

  /**
   * PR #2011 r6 m3: el contacto del invitado (nombre, apellido, correo y
   * teléfono) se recuerda SOLO al crear con éxito la orden y solo si la
   * tienda tiene WhatsApp activo con número: así el botón de WhatsApp del
   * carrito no vuelve a pedirlo, sin guardar datos de quien no compró ni en
   * tiendas que no lo usan (minimización en equipo compartido).
   */
  private rememberGuestAfterOrder(): void {
    if (this.is_authenticated() || !this.canUseWhatsappFallback()) return;
    if (this.guest_checkout_data) rememberGuestContact(this.guest_checkout_data);
  }

  /**
   * «Tus datos» cambió: borra el aviso anterior y guarda el borrador de la
   * pestaña (E2E D1), para que el botón de WhatsApp precargue su ventana
   * aunque el invitado no haya pulsado «Continuar».
   */
  onGuestEdited(): void {
    this.error_message.set('');
    // r7 n3: sin WhatsApp en la tienda el borrador no sirve: no se guarda.
    if (this.is_authenticated() || !this.canUseWhatsappFallback()) return;
    rememberGuestDraft(this.guestForm()?.value());
  }

  /**
   * El teléfono de la entrega del invitado ES el «Número de celular» de «Tus
   * datos» (el campo no se muestra en la dirección): siempre se iguala.
   */
  onGuestPhoneChange(phone: string): void {
    const control = this.address_form?.get('phone_number');
    if (!control || control.value === phone) return;
    control.setValue(phone);
  }

  // ========== WHATSAPP LOCATION FALLBACK HANDLERS ===
  /**
   * Buyer confirmed sending the order to the store's WhatsApp instead of
   * fighting the map. Validates the SAME address form the normal home-
   * delivery step requires (plus guest contact data), but deliberately
   * skips `hasResolvedCoords()`/`shippingBlockedReason()` — those exist to
   * gate auto-quoting a shipping rate, and this flow has none: that is the
   * entire point of the fallback.
   */
  onWhatsappFallbackConfirm(): void {
    if (!this.hasDeliveryAddress()) {
      this.show_whatsapp_fallback_modal.set(false);
      this.guideToMissingAddress();
      return;
    }

    if (!this.collectGuestData()) {
      this.show_whatsapp_fallback_modal.set(false);
      return;
    }

    this.submitWhatsappFallbackOrder('No pudimos ubicarme en el mapa');
  }

  /** Buyer declined the fallback: close the modal and re-focus the map. */
  onWhatsappFallbackDecline(): void {
    this.show_whatsapp_fallback_modal.set(false);
    this.focusMapHint('user');
  }

  /**
   * Builds and submits the pending-shipping WhatsApp order: `channel:
   * 'whatsapp'` + `pending_shipping_assignment: true`, with no
   * `payment_method_id` / `shipping_method_id` / `shipping_rate_id` — the
   * backend forces `delivery_type='other'` and the store assigns shipping
   * afterward via `PATCH /store/orders/:id/shipping`. Reuses the same
   * shipping-address resolution and idempotency-key helpers `placeOrder()`
   * uses, so the two flows never drift apart.
   */
  private submitWhatsappFallbackOrder(pendingReason?: string): void {
    const shippingAddress = this.resolveShippingAddressForRequest();
    if (shippingAddress.unresolvedCityError) {
      this.toast.error(ERROR_MESSAGES['ORD_SHIP_CITY_UNRESOLVED_001']);
      return;
    }

    this.whatsapp_fallback_submitting.set(true);

    const request: CheckoutRequest = {
      channel: 'whatsapp',
      pending_shipping_assignment: true,
      notes: this.notes() || undefined,
      items: this.cart()?.items?.map((item: CartItem) => ({
        product_id: item.product_id,
        product_variant_id: item.product_variant_id || undefined,
        quantity: item.quantity,
        price_tier_id: item.price_tier?.id ?? undefined,
        notes: item.notes?.trim() || undefined,
        // Adiciones: solo los ids; el servidor recalcula el precio. Siempre
        // viajan (vacías si no se eligió) para que exija los obligatorios.
        option_ids: item.options?.option_ids ?? [],
      })),
      ...(this.scheduled_slot()
        ? { schedule: { ...this.scheduled_slot()! } }
        : {}),
      guest_customer: this.toGuestCustomer(this.guest_checkout_data),
      ...this.consentPayload(),
      coupon_code: this.coupon_code().trim() || undefined,
      ...(shippingAddress.shipping_address
        ? { shipping_address: shippingAddress.shipping_address }
        : {}),
      ...(shippingAddress.shipping_address_id != null
        ? { shipping_address_id: shippingAddress.shipping_address_id }
        : {}),
    };

    const idempotencyKey = this.newIdempotencyKey();
    const contact = this.resolveFallbackContact(
      shippingAddress.shipping_address,
    );

    this.checkout_service.checkout(request, null, idempotencyKey, this.loyalty_reward()?.card_token).subscribe({
      next: (response) => {
        this.whatsapp_fallback_submitting.set(false);
        if (!response.success) return;
        this.show_whatsapp_fallback_modal.set(false);
        this.orderPlaced = true;
        this.rememberGuestAfterOrder();
        this.openWhatsAppFromResponse(response.data, {
          pendingShipping: true,
          pendingReason,
          contactName: contact.name,
          contactPhone: contact.phone,
          address: contact.address,
          notes: this.notes() || undefined,
        });
        if (!this.is_authenticated() && response.data.public_order_token) {
          this.cart_service.clearAllCart();
          this.navigateAfterSuccessOverlay(
            ['/pedido', response.data.public_order_token],
            { success: true },
          );
        } else {
          this.navigateAfterSuccessOverlay(
            ['/account/orders', response.data.order_id],
            { success: true },
          );
        }
      },
      error: (err) => {
        this.whatsapp_fallback_submitting.set(false);
        const msg = this.orderErrorText(err);
        this.toast.error(msg, 'Error al procesar el pedido');
      },
    });
  }

  /**
   * Contact name/phone/address for the extended fallback WhatsApp message —
   * sourced from the same data the request itself carries: the ALREADY
   * geo-name-resolved `shipping_address` this same submit built (new-address
   * case — avoids a second `resolveGeoNames` pass), the selected saved
   * address (saved-address case), and guest data for the name. Never from
   * GPS/map coordinates (those are never written into the address text
   * fields).
   */
  private resolveFallbackContact(
    resolvedNewAddress?: CheckoutShippingAddress,
  ): {
    name?: string;
    phone?: string;
    address?: { line1: string; line2?: string; city: string; state: string };
  } {
    const guest = this.guest_checkout_data;
    const name =
      this.is_authenticated() || !guest
        ? undefined
        : `${guest.first_name ?? ''} ${guest.last_name ?? ''}`.trim() ||
          undefined;

    if (this.use_new_address()) {
      if (!resolvedNewAddress) return { name };
      return {
        name,
        phone: resolvedNewAddress.phone_number || undefined,
        address: {
          line1: resolvedNewAddress.address_line1,
          line2: resolvedNewAddress.address_line2 || undefined,
          city: resolvedNewAddress.city || '',
          state: resolvedNewAddress.state_province || '',
        },
      };
    }

    const saved = this.addresses().find(
      (a) => a.id === this.selected_address_id(),
    );
    if (!saved) return { name };
    return {
      name,
      phone: saved.phone_number || undefined,
      address: {
        line1: saved.address_line1,
        line2: saved.address_line2 || undefined,
        city: saved.city || '',
        state: saved.state_province || '',
      },
    };
  }

  /**
   * CP-tienda-checkout-whatsapp (C.7): texto plano de la dirección de la
   * tienda para copiar y para el enlace de Google Maps.
   */
  private storeAddressText(): string {
    const addr = this.store_address();
    if (!addr) return '';
    return [
      addr.address_line1,
      addr.address_line2,
      [addr.city, addr.state_province].filter(Boolean).join(', '),
      addr.phone_number ? `Tel: ${addr.phone_number}` : '',
    ]
      .filter(Boolean)
      .join('\n');
  }

  /** Copia la dirección de la tienda (con fallback sin Clipboard API). */
  copyStoreAddress(): void {
    const text = this.storeAddressText();
    if (!text) return;
    this.whatsappMessage.writeClipboard(text).then(
      () => this.toast.success('Dirección copiada', 'Listo'),
      () => this.toast.warning(text, 'Copia la dirección'),
    );
  }

  /**
   * Entrega del pedido para el mensaje de WhatsApp (como el mensaje de antes,
   * que llevaba la dirección de envío): «Domicilio» + dirección, o «Recoger
   * en tienda». Vacío en carritos solo de servicios.
   */
  private whatsappDeliveryLines(
    resolvedNewAddress?: CheckoutShippingAddress,
  ): string[] {
    if (this.cartHasOnlyServices) return [];
    if (this.selected_delivery() === 'pickup') {
      return ['*Entrega:* Recoger en tienda'];
    }
    if (this.selected_delivery() !== 'home') return [];
    const { address } = this.resolveFallbackContact(resolvedNewAddress);
    const addressText = address
      ? [address.line1, address.line2, address.city, address.state]
          .filter(Boolean)
          .join(', ')
      : '';
    return [
      '*Entrega:* Domicilio',
      addressText ? `*Dirección:* ${addressText}` : '',
    ].filter(Boolean);
  }

  /**
   * Abre la dirección de la tienda en Google Maps en pestaña nueva, sin
   * tocar el router ni el estado del checkout (anotación 3).
   */
  openStoreInMaps(): void {
    const addr = this.store_address();
    if (!addr) return;
    const query = encodeURIComponent(
      [addr.address_line1, addr.city, addr.state_province]
        .filter(Boolean)
        .join(', '),
    );
    window.open(
      `https://www.google.com/maps/search/?api=1&query=${query}`,
      '_blank',
      'noopener',
    );
  }

  /**
   * CP-tienda-checkout-whatsapp (anotación 2): automensaje con TODOS los datos
   * de la compra recién creada (desde la respuesta del backend). El armado, la
   * copia y la apertura de `wa.me` viven en `WhatsappOrderMessageService`,
   * compartido con el botón directo del carrito. Aquí solo se agrega el nombre
   * del comprador para el saludo: el del invitado o, con sesión, el de su
   * cuenta (mismo saludo «Hola, soy *Nombre*!» que el botón directo).
   */
  private openWhatsAppFromResponse(
    order: WhatsappOrderSummary,
    opts?: Omit<WhatsappOrderMessageOptions, 'customerName'>,
  ): void {
    const guest = this.guest_checkout_data;
    const customerName = this.is_authenticated()
      ? (this.auth_facade.userName() ?? '').trim()
      : guest
        ? `${guest.first_name ?? ''} ${guest.last_name ?? ''}`.trim()
        : '';
    this.whatsappMessage.send(order, { ...opts, customerName });
  }

  private toGuestCustomer(
    data: GuestCheckoutData | null,
  ): GuestCheckoutCustomer | undefined {
    if (!data) return undefined;
    return {
      first_name: data.first_name,
      last_name: data.last_name,
      email: data.email,
      phone: data.phone,
      document_type: data.document_type,
      document_number: data.document_number,
      legal_name: data.legal_name,
      person_type: data.person_type,
    };
  }

  /** Known data of the buyer; what they already typed is kept. */
  private prefillAddiCustomer(): void {
    const guest = this.guest_checkout_data;
    const user = this.is_authenticated() ? this.auth_facade.user() : null;
    const { value } = this.use_new_address()
      ? this.resolveGeoNames(this.address_form.getRawValue())
      : { value: undefined };
    const contact = this.resolveFallbackContact(
      this.cartHasOnlyServices ? undefined : value,
    );
    const known: AddiCustomerDraft = {
      document_number: guest?.document_number ?? user?.document_number,
      first_name: guest?.first_name ?? user?.first_name,
      last_name: guest?.last_name ?? user?.last_name,
      email: guest?.email ?? user?.email,
      phone: guest?.phone ?? contact.phone ?? user?.phone,
      address: contact.address?.line1,
      city: contact.address?.city,
    };
    this.addiCustomer.update((typed) => ({
      ...known,
      ...Object.fromEntries(Object.entries(typed).filter(([, text]) => !!text)),
    }));
  }

  /** Dice qué falta para pagar con Addi: su respuesta, o los datos del comprador. */
  private canPayWithAddi(): boolean {
    const notice = this.addiNotice();
    if (notice) {
      this.guideTo(notice, '[data-guide="payment"]');
      return false;
    }
    if (readyAddiCustomer(this.addiCustomer())) return true;
    this.addiCustomerErrorsVisible.set(true);
    if (this.step() !== this.paymentStep) this.step.set(this.paymentStep);
    this.guideTo('Completa tus datos para Addi.', '[data-guide="addi"]');
    return false;
  }

  /**
   * QUI-1406: crea la orden y sale hacia la página de Addi. El carrito se conserva
   * hasta que Addi apruebe. La página del pedido queda detrás en el historial: volver
   * atrás desde Addi muestra «Esperando a Addi» y no un pago nuevo.
   */
  private async payWithAddi(request: CheckoutRequest, requestKey: string): Promise<void> {
    const customer = readyAddiCustomer(this.addiCustomer());
    if (!customer || !this.canPayWithAddi()) {
      this.is_submitting.set(false);
      if (!customer) this.canPayWithAddi();
      return;
    }
    try {
      if (!this.addiOrder) {
        const { data } = await firstValueFrom(
          this.checkout_service.checkout(
            request, null, this.newIdempotencyKey(), this.loyalty_reward()?.card_token,
          ),
        );
        this.orderPlaced = true;
        this.rememberGuestAfterOrder();
        // QUI-1492: un premio dejó el pedido en $0: Addi no tiene nada que financiar.
        if (data.nothing_to_pay) {
          this.is_submitting.set(false);
          this.completePlacedOrder(data, request.shipping_address);
          return;
        }
        this.addiOrder = {
          orderId: data.order_id,
          token: (!this.is_authenticated() && data.public_order_token) || null,
          request: requestKey,
        };
      }
    } catch (err) {
      const changed = this.isShippingChange(err);
      if (changed) await this.requoteChangedShipping(err);
      this.is_submitting.set(false);
      if (!changed) this.showPaymentError(err, 'Error al procesar el pedido');
      return;
    }

    const order = this.addiOrder;
    const page = order.token ? ['/pedido', order.token] : ['/account/orders', order.orderId];
    try {
      // Before asking Addi: if it does not answer and the guest reloads, buying again
      // closes this order instead of leaving its inventory apart.
      this.cart_service.keepCartForAddi(order.token ?? String(order.orderId));
      const { data } = await firstValueFrom(
        this.checkout_service.startAddi(
          { orderId: order.orderId, publicOrderToken: order.token },
          customer,
          `${window.location.origin}${page.join('/')}`,
        ),
      );
      await this.router.navigate(page);
      window.location.assign(data.checkout_url);
    } catch (err) {
      const code = parseApiError(err).errorCode;
      if (['PAY_ADDI_REFUSED_001', 'PAY_ADDI_CLOSED_001', 'PAY_ADDI_EXPIRED_001'].includes(code ?? '')) {
        // That order cannot be paid anymore; the cart is still here.
        this.forgetAddiOrder();
        this.step.set(this.paymentStep);
      }
      this.is_submitting.set(false);
      this.showPaymentError(err, 'No se pudo abrir Addi');
    }
  }

  /** Closes the order that waited for Addi and goes on with what the buyer chose now. */
  private closeAddiOrderAndRetry(): void {
    const order = this.addiOrder!;
    this.checkout_service
      .abandonAddi({ orderId: order.orderId, publicOrderToken: order.token })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: ({ data }) => {
          this.is_submitting.set(false);
          if (!data || data.status === 'closed' || order.earlier) {
            this.forgetAddiOrder();
            this.placeOrder();
            return;
          }
          // Addi approved it meanwhile: there is nothing else to pay.
          void this.router.navigate(
            order.token ? ['/pedido', order.token] : ['/account/orders', order.orderId],
          );
        },
        error: (err) => {
          this.is_submitting.set(false);
          const code = parseApiError(err).errorCode;
          if (code === 'PAY_FIND_001' || (order.earlier && code === 'PAY_ADDI_REVIEW_001')) {
            this.forgetAddiOrder();
            this.placeOrder();
            return;
          }
          this.showPaymentError(err, 'Error al procesar el pedido');
        },
      });
  }

  private forgetAddiOrder(): void {
    this.addiOrder = null;
    this.cart_service.forgetGuestOrderAtAddi();
  }

  /** El premio se le explica a quien compra; lo demás sigue igual. */
  private orderErrorText(err: unknown): string {
    return rewardErrorText(parseApiError(err).errorCode) ?? extractApiErrorMessage(err);
  }

  useLoyaltyReward(reward: AppliedLoyaltyReward | null): void {
    this.loyalty_reward.set(reward);
    this.coupon_code.set(reward?.coupon_code ?? '');
  }

  private showPaymentError(err: unknown, title: string): void {
    const message = this.orderErrorText(err);
    this.error_message.set(message);
    this.toast.error(message, title);
  }

  async openWompiWidget(
    config: WompiWidgetConfig,
    orderId: number,
    publicOrderToken?: string | null,
  ): Promise<void> {
    try {
      await this.wompiService.loadWidgetScript();

      const checkout = new (window as any).WidgetCheckout({
        currency: config.currency,
        amountInCents: config.amount_in_cents,
        reference: config.reference,
        publicKey: config.public_key,
        signature: { integrity: config.signature_integrity },
        redirectUrl:
          config.redirect_url ||
          `${window.location.origin}/account/orders/${orderId}?wompi_callback=true`,
        customerData: {
          email: config.customer_email,
        },
      });

      checkout.open(async (result: any) => {
        const transaction = result?.transaction;
        if (transaction) {
          // Force-confirm against Wompi via backend so the order/payment
          // state is correct on return — the webhook is still the canonical
          // path; this is a UX fallback. NEVER block the redirect on failure.
          if (
            transaction.status === 'APPROVED' ||
            transaction.status === 'DECLINED' ||
            transaction.status === 'ERROR'
          ) {
            try {
              await firstValueFrom(
                this.checkout_service.confirmWompiPayment(
                  orderId,
                  publicOrderToken,
                ),
              );
            } catch (err) {
              console.warn('confirm-wompi-payment failed', err);
            }
          }

          if (transaction.status === 'APPROVED') {
            this.orderPlaced = true;
            if (publicOrderToken) {
              this.cart_service.clearAllCart();
            }
            this.navigateAfterSuccessOverlay(
              publicOrderToken
                ? ['/pedido', publicOrderToken]
                : ['/account/orders', orderId],
              { success: true },
            );
          } else if (
            transaction.status === 'DECLINED' ||
            transaction.status === 'ERROR'
          ) {
            this.toast.error(
              'El pago fue rechazado. Intenta con otro método de pago.',
              'Pago rechazado',
            );
          } else {
            // PENDING — redirect to order detail for status check
            this.router.navigate(
              publicOrderToken
                ? ['/pedido', publicOrderToken]
                : ['/account/orders', orderId],
              {
                queryParams: { wompi_callback: true },
              },
            );
          }
        } else {
          // User closed widget without paying
          this.toast.warning(
            'El pago fue cancelado. Tu pedido está pendiente de pago.',
            'Pago cancelado',
          );
        }
      });
    } catch (error) {
      this.wompiWidgetLoading.set(false);
      this.is_submitting.set(false);
      console.error('Failed to open Wompi widget:', error);
      this.toast.error(
        'No se pudo abrir el widget de pago. Intenta de nuevo.',
        'Error',
      );
    }
  }

  goToCart(): void {
    this.router.navigate(['/cart']);
  }

  onQuickView(product: EcommerceProduct): void {
    this.selectedProductSlug.set(product.slug);
    this.quickViewOpen.set(true);
  }

  /**
   * Reacción POSTERIOR a una adición que YA ocurrió. NO agrega nada.
   *
   * Este handler cuelga de DOS fuentes y ambas agregan por su cuenta antes de
   * emitir, así que volver a llamar `addProduct` duplicaba la línea:
   *
   *  1. `(add_to_cart)` del `app-product-card` dentro del carrusel: la card ya
   *     llamó `cartService.addProduct(id, qtyToAdd())` (chokepoint D3).
   *  2. `(addedToCart)` del `app-product-quick-view-modal`: el modal ya llamó
   *     `addProduct(id, quantity(), variantId, variantInfo)`. Aquí era peor que
   *     una simple duplicación — el segundo `addProduct(product.id, 1)` perdía
   *     la variante elegida y la cantidad, creando una línea espuria del
   *     producto base. Home y catálogo ya lo resolvían bien con un handler
   *     aparte (`onModalAddedToCart`, que solo cierra el modal).
   *
   * El guard `tableContext.isActive()` solo cubría mesa QR, de modo que en
   * tienda normal la duplicación nunca estuvo protegida.
   *
   * La página se refresca sola: lee `cart_service.cart$`, que la adición del
   * chokepoint ya actualiza. NO restaurar `addProduct` aquí.
   */
  onAddToCartFromSlider(_product: EcommerceProduct): void {
    // Sin efectos por ahora: la adición ya ocurrió en la card o en el modal.
  }

  // Helper getters for displaying selected location names in confirmation
  getSelectedCountryName(): string {
    const code = this.address_form.get('country_code')?.value;
    const country = this.countries().find((c) => c.code === code);
    return country?.name || code || '';
  }

  getSelectedDepartmentName(): string {
    const depId = Number(this.address_form.get('state_province')?.value);
    const department = this.departments().find((d) => d.id === depId);
    return (
      department?.name || this.address_form.get('state_province')?.value || ''
    );
  }

  getSelectedCityName(): string {
    const cityId = Number(this.address_form.get('city')?.value);
    const city = this.cities().find((c) => c.id === cityId);
    return city?.name || this.address_form.get('city')?.value || '';
  }

  // Transform location data to SelectorOption format
  get countryOptions(): SelectorOption[] {
    return this.countries().map((c) => ({ value: c.code, label: c.name }));
  }

  get departmentOptions(): SelectorOption[] {
    return this.departments().map((d) => ({ value: d.id, label: d.name }));
  }

  get cityOptions(): SelectorOption[] {
    return this.cities().map((c) => ({ value: c.id, label: c.name }));
  }

  /** Maps (field, first validation error key) → client error code. */
  private static readonly ADDRESS_ERROR_CODES: Record<
    string,
    Record<string, string>
  > = {
    address_line1: {
      required: 'ECOM_CHECKOUT_ADDR_LINE1_001',
      minlength: 'ECOM_CHECKOUT_ADDR_LINE1_001',
      maxlength: 'ECOM_CHECKOUT_ADDR_LINE1_001',
    },
    address_line2: { maxlength: 'ECOM_CHECKOUT_ADDR_LINE2_001' },
    state_province: { required: 'ECOM_CHECKOUT_ADDR_STATE_001' },
    city: { required: 'ECOM_CHECKOUT_ADDR_CITY_001' },
    country_code: { required: 'ECOM_CHECKOUT_ADDR_COUNTRY_001' },
    postal_code: {
      maxlength: 'ECOM_CHECKOUT_ADDR_POSTAL_001',
      pattern: 'ECOM_CHECKOUT_ADDR_POSTAL_001',
    },
    phone_number: {
      required: 'ECOM_CHECKOUT_ADDR_PHONE_001',
      pattern: 'ECOM_CHECKOUT_ADDR_PHONE_001',
      phoneDigits: 'ECOM_CHECKOUT_ADDR_PHONE_001',
    },
  };

  // Helper method for field validation errors (coded messages)
  getFieldError(fieldName: string): string {
    const control = this.address_form.get(fieldName);
    if (!control || control.disabled || !control.touched || !control.errors) {
      return '';
    }
    const map = CheckoutComponent.ADDRESS_ERROR_CODES[fieldName];
    if (!map) return '';
    const errorKey = Object.keys(control.errors)[0];
    const code = map[errorKey];
    return code ? (ERROR_MESSAGES[code] ?? '') : '';
  }

  /** Human-readable labels for the "Completa: X, Y" missing-fields summary. */
  private static readonly ADDRESS_FIELD_LABELS: Record<string, string> = {
    address_line1: 'Dirección',
    address_line2: 'Dirección (línea 2)',
    state_province: 'Departamento',
    city: 'Ciudad',
    country_code: 'País',
    postal_code: 'Código postal',
    phone_number: 'Teléfono',
  };

  /**
   * Un solo campo mal: su mensaje propio. Varios: "Completa: X, Y" with the
   * currently invalid, enabled controls of `address_form`, so the customer
   * sees exactly what is missing in addition to the per-field errors already
   * shown via `getFieldError`.
   * Returns '' if nothing maps to a known label (falls back to the generic
   * coded message at the call site).
   */
  private missingAddressFieldsMessage(): string {
    const invalid = Object.entries(this.address_form.controls)
      .filter(([, control]) => control.enabled && control.invalid)
      .map(([name]) => name);
    if (invalid.length === 1) {
      const message = this.getFieldError(invalid[0]);
      if (message) return message;
    }
    const missing = invalid
      .map((name) => CheckoutComponent.ADDRESS_FIELD_LABELS[name])
      .filter((label): label is string => Boolean(label));
    return missing.length > 0 ? `Completa: ${missing.join(', ')}` : '';
  }
}

/** What a checkout quote depends on; a change re-quotes the cart. */
function quoteRequestSignature(r: {
  key: string;
  booking: BookingSelection;
}): unknown[] {
  const b = r.booking;
  return [
    r.key,
    b.station_id,
    b.date,
    b.start_time,
    b.pax_adults,
    b.pax_children,
    b.departure_id,
  ];
}
