import {
  Component,
  inject,
  HostListener,
  DestroyRef,
  signal,
  PLATFORM_ID,
  effect,
  computed,
  untracked,
} from '@angular/core';
import { CatalogService } from '../../modules/ecommerce/services/catalog.service';
import { WhatsappDirectCheckoutComponent } from '../../modules/ecommerce/components/whatsapp-direct-checkout/whatsapp-direct-checkout.component';
import { canonicalStoreLinkUrl } from './store-footer-links';
import { StoreSeoService } from '../../modules/ecommerce/services/store-seo';
import { isPlatformBrowser, ViewportScroller } from '@angular/common';
import { RouterModule, Router, NavigationEnd } from '@angular/router';
import { filter, map } from 'rxjs/operators';
import { firstValueFrom } from 'rxjs';
import { takeUntilDestroyed, toSignal } from '@angular/core/rxjs-interop';
import { AuthFacade } from '../../../core/store';
import { TenantFacade } from '../../../core/store';
import {
  CartItem,
  CartService,
} from '../../modules/ecommerce/services/cart.service';
import { sumGrossSubtotal } from '../../modules/ecommerce/utils/gross-subtotal.util';
import { cartLineKey } from '../../modules/ecommerce/utils/cart-line-key.util';
import {
  OrderLineItemComponent,
  cartItemToLineView,
} from '../../modules/ecommerce/components/order-line-item/order-line-item.component';
import { CartBarComponent } from '../../modules/ecommerce/components/cart-bar/cart-bar.component';
import { BottomBarClearanceDirective } from '../../modules/ecommerce/components/store-bottom-bar/bottom-bar-clearance.directive';
import { CartPromotionsComponent } from '../../modules/ecommerce/components/cart-promotions/cart-promotions.component';
import { WishlistService } from '../../modules/ecommerce/services/wishlist.service';
import { StoreUiService } from '../../modules/ecommerce/services/store-ui.service';
import { StoreScrollMemoryService } from '../../modules/ecommerce/services/store-scroll-memory.service';
import {
  TableContextService,
  DinerPendingPayment,
  PaymentMethodView,
  methodNeedsReceipt,
  PaymentTablePendingView,
} from '../../modules/ecommerce/services/table-context.service';
import { SearchAutocompleteComponent } from '../../modules/ecommerce/components/search-autocomplete';
import { LoyaltyOfferBannerComponent } from '../../../public/ecommerce/pages/loyalty/loyalty-offer-banner.component';
import { QuickFiltersBarComponent } from '../../modules/ecommerce/components/quick-filters-bar';
import { quickFiltersEnabled } from '../../modules/ecommerce/utils/quick-filters.util';
import { TableReceiptUploadComponent } from '../../modules/ecommerce/components/table-receipt-upload/table-receipt-upload.component';
import { TablePaymentNoticeFormComponent } from '../../modules/ecommerce/components/table-payment-notice/table-payment-notice-form.component';
import { TablePaymentNoticesComponent } from '../../modules/ecommerce/components/table-payment-notice/table-payment-notices.component';
import { DialogService } from '../../../shared/components/dialog/dialog.service';
import { TableWelcomeWizardComponent } from '../../modules/ecommerce/components/table-welcome-wizard/table-welcome-wizard.component';
import { IconComponent } from '../../../shared/components/icon/icon.component';
import { AuthModalComponent } from './components/auth-modal/auth-modal.component';
import { QuantityControlComponent } from '../../../shared/components/quantity-control/quantity-control.component';
import { InfoModalComponent } from './components/info-modal';
import { FaqModalComponent } from './components/faq-modal';
import { ButtonComponent } from '../../../shared/components/button/button.component';
import { ModalComponent } from '../../../shared/components/modal/modal.component';
import { NotificationsDropdownComponent } from '../../../shared/components/notifications-dropdown/notifications-dropdown.component';
import { ToastService } from '../../../shared/components/toast/toast.service';
import { TableSessionSseService } from '../../modules/ecommerce/services/table-session-sse.service';
import { parseApiError } from '../../../core/utils/parse-api-error';
import { CurrencyPipe, CurrencyFormatService } from '../../../shared/pipes/currency';
import { WompiCheckoutService } from '../../../core/services/wompi-checkout.service';
import {
  allowsOnlineProductOptions,
  sellsOnlineProductOptions,
} from '../../modules/ecommerce/utils/online-product-options.util';
import { EcommerceProductOptionsService } from '../../modules/ecommerce/services/ecommerce-product-options.service';
import { AppImageDirective } from '../../../shared/directives/app-image.directive';
import { IMAGE_DISPLAY, ImageSizes, LOGO_WIDTH } from '../../../shared/utils/image-sizes.util';
import { resolveStorefrontLogoSizes } from '../../modules/ecommerce/utils/slider-profile-logo.util';
import { VendixWebpPipe } from '../../../shared/pipes/vendix-webp.pipe';

// Footer types (matching backend interfaces)
interface FooterStoreInfo {
  about_us?: string;
  support_email?: string;
  tagline?: string;
}

interface FooterLink {
  label: string;
  url: string;
  is_external?: boolean;
}

interface FooterFaqItem {
  question: string;
  answer: string;
}

interface FooterHelp {
  faq?: FooterFaqItem[];
  shipping_info?: string;
  returns_info?: string;
  pqr_url?: string;
}

interface FooterSocialAccount {
  username?: string;
  url?: string;
}

interface FooterSocial {
  facebook?: FooterSocialAccount;
  instagram?: FooterSocialAccount;
  tiktok?: FooterSocialAccount;
}

interface FooterSettings {
  store_info?: FooterStoreInfo;
  links?: FooterLink[];
  help?: FooterHelp;
  social?: FooterSocial;
  /** Crédito «Tienda creada con Vendix». Ausente = visible (SEO-TECH-21). */
  show_powered_by?: boolean;
}

@Component({
  selector: 'app-store-ecommerce-layout',
  standalone: true,
  imports: [
    VendixWebpPipe,
    AppImageDirective,
    RouterModule,
    SearchAutocompleteComponent,
    TableWelcomeWizardComponent,
    IconComponent,
    AuthModalComponent,
    QuantityControlComponent,
    InfoModalComponent,
    FaqModalComponent,
    ButtonComponent,
    ModalComponent,
    CurrencyPipe,
    CartPromotionsComponent,
    CartBarComponent,
    WhatsappDirectCheckoutComponent,
    BottomBarClearanceDirective,
    OrderLineItemComponent,
    // Appointment redesign phase 2 — in-app notifications bell for the
    // customer (reagenda aprobada/rechazada, etc.). Auth-gated in template.
    NotificationsDropdownComponent,
    // QUI-1292 — filtros rápidos (opt-in) bajo el navbar.
    QuickFiltersBarComponent,
    LoyaltyOfferBannerComponent,
    // QUI-1351 — comprobante del pago de mesa.
    TableReceiptUploadComponent,
    // QUI-1519 — avisar, corregir o retirar un pago de la mesa.
    TablePaymentNoticeFormComponent,
    TablePaymentNoticesComponent,
  ],
  // «Atrás» (y «Agregar a la orden» del detalle) vuelve a la misma altura de
  // la pantalla anterior.
  providers: [StoreScrollMemoryService],
  templateUrl: './store-ecommerce-layout.component.html',
  styleUrls: ['./store-ecommerce-layout.component.scss'],
})
export class StoreEcommerceLayoutComponent {
  readonly store_name = signal('Tienda');
  readonly store_display_name = computed(() =>
    this.capitalizeFirst(this.store_name()),
  );
  readonly store_logo = signal<string | null>(null);
  readonly store_logo_sizes = signal<ImageSizes | null>(null);
  protected readonly logoWidth = LOGO_WIDTH;
  protected readonly thumbDisplay = IMAGE_DISPLAY.thumb;
  readonly show_user_menu = signal(false);
  readonly show_mobile_menu = signal(false);
  readonly is_auth_modal_open = signal(false);
  readonly auth_modal_mode = signal<'login' | 'register' | 'forgot'>('login');

  /** H6.6 — hotel stores show the "Reservar habitación" entry. */
  readonly is_hotel = signal(false);
  /** QUI-1292 — «Activar filtros rápidos». Apagado: la barra no se monta. */
  readonly quick_filters_enabled = signal(false);

  // Footer settings
  readonly footer_settings = signal<FooterSettings | null>(null);
  /** SEO-TECH-21: crédito visible salvo que el comerciante lo apague en los ajustes del pie. */
  readonly show_powered_by = computed(
    () => this.footer_settings()?.show_powered_by !== false,
  );
  /** Enlace del crédito con UTM por tienda (el host es público; sin datos personales). */
  readonly powered_by_url = computed(
    () =>
      'https://vendix.online/?utm_source=tienda&utm_medium=powered_by&utm_campaign=storefront&utm_content=' +
      encodeURIComponent(
        typeof location !== 'undefined' ? location.hostname : this.store_name(),
      ),
  );
  readonly show_about_modal = signal(false);
  readonly show_faq_modal = signal(false);
  readonly show_shipping_modal = signal(false);
  readonly show_returns_modal = signal(false);

  // Default links when no footer config exists
  readonly default_links: FooterLink[] = [
    { label: 'Productos', url: '/catalog', is_external: false },
    { label: 'Novedades', url: '/novedades', is_external: false },
    { label: 'Ofertas', url: '/ofertas', is_external: false },
  ];

  // Current year for copyright
  readonly current_year = new Date().getFullYear();

  // Inject dependencies first, then create observables
  private auth_facade = inject(AuthFacade);
  private domain_service = inject(TenantFacade);
  private cart_service = inject(CartService);
  private wishlist_service = inject(WishlistService);
  private store_ui_service = inject(StoreUiService);
  private catalog_service = inject(CatalogService);
  private table_context_service = inject(TableContextService);
  private table_sse_service = inject(TableSessionSseService);
  private toast_service = inject(ToastService);
  private router = inject(Router);
  private viewport_scroller = inject(ViewportScroller);
  private scroll_memory = inject(StoreScrollMemoryService);
  private destroy_ref = inject(DestroyRef);
  private store_seo = inject(StoreSeoService);
  private platform_id = inject(PLATFORM_ID);
  private wompi_checkout = inject(WompiCheckoutService); // shared widget opener
  private readonly is_browser = isPlatformBrowser(this.platform_id);

  // Tenant currency signal exposed so the cart dropdown template reactively
  // depends on it. The custom CurrencyPipe is impure and reads the currency
  // signal INSIDE transform(), which does not register a zoneless CD
  // dependency; binding this signal in the dropdown template ties change
  // detection to the async currency load, so prices refresh from the "$85,000.00"
  // fallback to the tenant format ("$85.000") once the currency resolves.
  protected readonly currency_code = inject(CurrencyFormatService).currencyCode;

  // Expose observables for AsyncPipe (after injection)
  is_authenticated$ = this.auth_facade.isAuthenticated$;
  readonly is_authenticated = toSignal(this.is_authenticated$, { initialValue: false });
  user_name$ = this.auth_facade.user$.pipe(
    map((user) => (user ? `${user.first_name} ${user.last_name}`.trim() : '')),
  );
  readonly user_name = toSignal(this.user_name$, { initialValue: '' });
  private readonly product_options = inject(EcommerceProductOptionsService);
  cart_badge$ = this.cart_service.cart$.pipe(
    map((cart) => {
      const count = cart?.item_count || 0;
      return { show: count > 0, count };
    }),
  );
  readonly cart_badge = toSignal(this.cart_badge$, { initialValue: { show: false, count: 0 } });
  cart$ = this.cart_service.cart$;
  readonly cart = toSignal(this.cart$, { initialValue: null as any });
  readonly show_cart_dropdown = signal(false);
  /** Líneas del dropdown con su vista neutra (recalculada al cambiar el carrito). */
  readonly cart_lines = computed(() =>
    ((this.cart()?.items ?? []) as CartItem[]).map((item) => ({
      item,
      key: this.cartLineKeyOf(item),
      view: cartItemToLineView(item),
    })),
  );
  max_quantity_per_item(): number | null {
    return this.cart_service.getMaxQuantityPerItem() ?? null;
  }

  // Barra única del carrito (móvil, QUI-1227 decisión 11A): URL actual
  // alimentada por NavigationEnd. `/cart` ya NO se excluye: la página del
  // carrito usa esta misma barra en vez de un pie propio. QUI-1319: el detalle
  // de producto tampoco; su caja de compra pegada abajo se apoya encima de la
  // barra (`--store-bottom-bar-height`) en vez de quedar tapada. En el detalle
  // la barra sale siempre (carrito vacío y escritorio incluidos), para que se
  // sepa dónde ir a pagar.
  readonly current_url = signal(this.router.url);
  private static readonly MINI_BAR_EXCLUDED_PATHS = [
    '/checkout',
    '/book',
    '/pedido',
    '/order',
    '/factura',
    '/fila',
    '/preconsulta',
  ];
  private static readonly PRODUCT_DETAIL_PATH = /^\/(products|productos|catalog)\/[^/]+$/;
  protected readonly current_path = computed<string>(
    () => this.current_url().split(/[?#]/)[0].replace(/\/+$/, '') || '/',
  );
  /** Detalle de producto de la tienda (`/products|productos|catalog/<slug>`). */
  readonly is_product_detail = computed<boolean>(() =>
    StoreEcommerceLayoutComponent.PRODUCT_DETAIL_PATH.test(this.current_path()),
  );
  readonly show_cart_mini_bar = computed<boolean>(() => {
    // La mesa por QR usa su propia barra (sin duplicar agregados).
    if (this.table_context.isActive()) return false;
    const empty = (this.cart()?.item_count ?? 0) < 1;
    // Detalle de producto: la barra del pedido sale SIEMPRE, también con el
    // carrito vacío y en escritorio, para que se sepa dónde ir a pagar. Salvo
    // un servicio con reserva con el carrito vacío: ahí se agenda, no se pide.
    // Mientras el producto carga (`null`) la barra vacía espera, para no
    // aparecer y desaparecer al abrir un servicio.
    if (this.is_product_detail()) {
      return !empty || this.store_ui_service.product_detail_bookable() === false;
    }
    // Desde el primer producto (QUI-1227).
    if (empty) return false;
    const path = this.current_path();
    return !StoreEcommerceLayoutComponent.MINI_BAR_EXCLUDED_PATHS.some(
      (excluded) => path === excluded || path.startsWith(excluded + '/'),
    );
  });
  /** En escritorio la barra solo se muestra en el detalle de producto. */
  readonly cart_bar_on_desktop = computed<boolean>(
    () => this.show_cart_mini_bar() && this.is_product_detail(),
  );

  /** Alto de la barra fija inferior; reserva ese espacio bajo el pie. */
  readonly bottom_bar_height = this.store_ui_service.bottom_bar_height;

  // Wishlist badge observable
  wishlist_badge$ = this.wishlist_service.wishlist$.pipe(
    map((wishlist) => ({
      show: (wishlist?.item_count || 0) > 0,
      count: wishlist?.item_count || 0,
    })),
  );
  readonly wishlist_badge = toSignal(this.wishlist_badge$, { initialValue: { show: false, count: 0 } });

  // Table QR context (exposed read-only for template)
  readonly table_context = this.table_context_service;
  /**
   * Copia del aviso de cambio de mesa. El template no puede leer un miembro
   * `static` de la clase del servicio, así que se expone aquí; la cadena
   * sigue viviendo en un único sitio (`TableContextService`).
   */
  readonly session_moved_message = TableContextService.SESSION_MOVED_MESSAGE;
  // Live table-session stream (auto-connects on active table token)
  readonly table_sse = this.table_sse_service;

  // QR dine-in — "Mi cuenta" panel (bottom-sheet <1024 / drawer derecho ≥1024)
  // + guest count (GAP-5).
  readonly is_bill_panel_open = signal(false);
  readonly guest_count = signal(1);
  /**
   * F-133(b) CP-pos-exclusive-tax-double-charge: true while the account is
   * open and the SSE-pushed `grand_total` has changed since the diner
   * started looking at it. `.bill-panel__summary` already carries
   * `aria-live="polite"` + `aria-atomic="true"` (F-133 a), so this row rides
   * that same announcement instead of adding a second live region. It is
   * NOT a toast: it stays in the DOM — persistent, not timed — until the
   * diner closes the account panel.
   */
  readonly bill_total_changed_notice = signal(false);

  /** Subtotal con impuesto incluido: suma de líneas brutas de la cuenta. */
  readonly bill_gross_subtotal = computed(() =>
    sumGrossSubtotal(this.table_context_service.bill()?.items),
  );
  /** Baseline `grand_total` used to detect the diff above. Reset whenever
   *  the panel is closed so a stale diff never resurfaces on reopen. */
  private last_seen_grand_total: number | null = null;
  // QR dine-in — bottom-sheet de acciones (móvil). Sólo activo en flujo de mesa.
  readonly is_actions_sheet_open = signal(false);

  // QR dine-in — welcome wizard (Step 6/7). One-shot guard: true while the
  // diner triggered login FROM the wizard, so the auth effect only
  // auto-identifies as `authenticated` for that intent — never for a user who
  // was already logged in on load or who logged in for another reason.
  readonly pendingIdentityAuth = signal(false);

  // Cart animation and tooltip state
  readonly is_animating = signal(false);
  readonly show_added_tooltip = signal(false);
  private animation_timeout: any;
  private tooltip_timeout: any;
  private close_timer: any;

  // Wishlist animation and tooltip state
  readonly is_wishlist_animating = signal(false);
  readonly show_wishlist_added_tooltip = signal(false);
  private wishlist_animation_timeout: any;
  private wishlist_tooltip_timeout: any;

  // ── QR-table diner UX (D6) ─────────────────────────────────────────
  /** Modal: "¿Seguro que quieres salir de la mesa?" */
  readonly show_leave_confirm = signal(false);
  /** Modal: mover carrito existente a la cuenta recién activada. */
  readonly show_move_cart_modal = signal(false);
  /** Modal: picker de métodos de pago de la cuenta compartida. */
  readonly show_payment_modal = signal(false);
  /** Loading del modal de pago mientras `loadPaymentMethods` viaja. */
  readonly loading_pay_methods = signal(false);
  /** Track each payment attempt so the UI can show the appropriate status. */
  readonly payment_attempt = signal<
    | { kind: 'cash'; pending: PaymentTablePendingView | null }
    | { kind: 'wompi'; pending: PaymentTablePendingView | null }
    | null
  >(null);
  /** One-shot guard to avoid re-prompting move-cart on every re-resolve. */
  private move_cart_prompted_for_token: string | null = null;
  /**
   * De-dupe key for the fixed mobile-bar bill auto-load. Combines the table
   * token with the live kitchen-status tick so the running total is fetched
   * once per token and refreshed whenever the order advances (a new fire
   * changes the amount). Read-only fetch — never mutates the bill server-side.
   */
  private bill_autoload_key = '';
  /** Debounce timer for the "comensal joined" toast (D6: 3s). */
  private join_toast_timer: ReturnType<typeof setTimeout> | null = null;
  private join_toast_last_event_id = '';

  constructor() {
    // QUI-1277: hasta saber si la tienda ofrece adiciones, «Agregar» abre la ficha.
    this.product_options.markPending();
    this.catalog_service
      .getPublicConfig()
      .pipe(takeUntilDestroyed(this.destroy_ref))
      .subscribe({
        next: (response) => {
          this.is_hotel.set((response.data?.industries ?? []).includes('hospitality'));
          this.quick_filters_enabled.set(quickFiltersEnabled(response.data));
          // QUI-1005: sin adiciones en la tienda en línea, el carrito las olvida.
          if (!allowsOnlineProductOptions(response.data)) {
            this.cart_service.discardOptions();
          }
          if (sellsOnlineProductOptions(response.data)) {
            this.product_options
              .loadProductIds()
              .pipe(takeUntilDestroyed(this.destroy_ref))
              .subscribe();
          } else {
            this.product_options.markNotOffered();
          }
        },
        error: () => {
          this.is_hotel.set(false);
          this.quick_filters_enabled.set(false);
        },
      });

    // Restore body scroll if the actions sheet is torn down mid-open.
    this.destroy_ref.onDestroy(() => this.setBodyScrollLock(false));

    // QUI-795 — purga el carrito invitado vencido sin recargar.
    // El bug original era que `getLocalCart()` solo corría en mutaciones, así
    // que una pestaña abierta 3+ horas seguía mostrando ítems viejos. Ahora
    // (a) se purga al montar el layout y (b) cada vez que la pestaña vuelve
    // a primer plano (visibilitychange). El método es no-op si no hay nada
    // vencido, así que no dispara re-renders innecesarios.
    if (this.is_browser) {
      this.cart_service.purgeExpiredLocalCart();
      const onVisibility = () => {
        if (document.visibilityState === 'visible') {
          this.cart_service.purgeExpiredLocalCart();
        }
      };
      document.addEventListener('visibilitychange', onVisibility);
      this.destroy_ref.onDestroy(() => {
        document.removeEventListener('visibilitychange', onVisibility);
      });
    }

    // Get store info from domain resolution reactively
    this.domain_service.domainConfig$
      .pipe(takeUntilDestroyed(this.destroy_ref))
      .subscribe((domainConfig: any) => {
        if (!domainConfig) return;

        const customConfig = domainConfig.customConfig || {};
        const ecommerceConfig = customConfig.ecommerce || {};
        // La barra de filtros ocupa su lugar desde el primer pintado; la
        // configuración pública la confirma o la apaga al llegar.
        if (quickFiltersEnabled(customConfig)) this.quick_filters_enabled.set(true);
        const tenantConfig =
          this.domain_service.getCurrentTenantConfig() || ({} as any);

        const resolvedName =
          domainConfig.store_slug ||
          this.domain_service.getCurrentStore()?.name ||
          'Tienda';
        this.store_name.set(resolvedName);

        // SEO: el nombre real de la tienda (no el slug) y su descripción. El
        // index.html compartido es neutro: sin esto la tienda queda sin metadatos.
        const seoName =
          this.domain_service.getCurrentStore()?.name || resolvedName;
        if (seoName && seoName !== 'Tienda') {
          this.store_seo.setStore(seoName, tenantConfig?.seo?.description);
        }

        const storeLogo = domainConfig.store_logo_url;
        const inicioLogo = ecommerceConfig.inicio?.logo_url;
        const brandingLogo =
          customConfig.branding?.logo_url || customConfig.branding?.logo?.url;
        const tenantLogo =
          tenantConfig.branding?.logo_url || tenantConfig.branding?.logo?.url;

        this.store_logo.set(
          storeLogo || inicioLogo || brandingLogo || tenantLogo || 'vlogomono.png',
        );
        this.store_logo_sizes.set(
          resolveStorefrontLogoSizes(this.store_logo(), domainConfig),
        );

        if (ecommerceConfig.footer) {
          this.footer_settings.set(ecommerceConfig.footer);
        }
      });

    // Subscribe to auth modal requests
    this.store_ui_service.openAuthModal$
      .pipe(takeUntilDestroyed(this.destroy_ref))
      .subscribe((mode) => {
        this.auth_modal_mode.set(mode);
        this.is_auth_modal_open.set(true);
      });

    // Subscribe to cart item added events
    this.cart_service.itemAdded$
      .pipe(takeUntilDestroyed(this.destroy_ref))
      .subscribe(() => {
        this.triggerCartAnimation();
      });

    // Subscribe to wishlist item added events
    this.wishlist_service.itemAdded$
      .pipe(takeUntilDestroyed(this.destroy_ref))
      .subscribe(() => {
        this.triggerWishlistAnimation();
      });

    this.router.events
      .pipe(
        filter(
          (event): event is NavigationEnd => event instanceof NavigationEnd,
        ),
        takeUntilDestroyed(this.destroy_ref),
      )
      .subscribe((event) => {
        this.current_url.set(event.urlAfterRedirects);
        const path_changed = this.shouldScrollToTopOnNavigation(
          event.urlAfterRedirects,
        );
        // Atrás/adelante a una pantalla ya visitada: vuelve a su altura.
        const restored = this.scroll_memory.restoreOnNavigationEnd(
          event.urlAfterRedirects,
        );
        if (path_changed && !restored) {
          this.scrollToTop();
        }
      });

    // QR-por-mesa: el modo mesa lo decide solo la dirección (`?mesa=`). Emite
    // únicamente cuando empieza una visita nueva (no al recargar).
    this.table_context_service
      .enterFromUrl()
      .pipe(takeUntilDestroyed(this.destroy_ref))
      .subscribe(() => {
        // If the diner already had items in their ecommerce cart before
        // scanning the QR, prompt them to fold those items into the shared
        // bill (plan D6: no silent data loss).
        const token = this.table_context_service.tableToken();
        if (token) this.maybePromptMoveCart(token);
      });

    // El link (o una recarga) puede abrirse sobre una página que en la mesa no
    // existe: `mesaCartGuard` corre antes de que la mesa esté activa.
    effect(() => {
      if (
        this.table_context_service.isActive() &&
        ['/cart', '/checkout'].includes(this.current_path())
      ) {
        void untracked(() =>
          this.router.navigate(['/cartas'], { replaceUrl: true }),
        );
      }
    });

    // D6 — "Otro comensal se unió a la mesa" toast, debounced 3s.
    // The signal updates on every `comensal_joined` or `comensal_left` event
    // that the SSE service routes through `TableContextService.recordDinerPresence`.
    // We only surface a toast when the change comes from a DIFFERENT device
    // (the diner doesn't need to be told they themselves joined) and after
    // a 3-second silence so a burst of joiners collapses to one notification.
    effect(() => {
      const event = this.table_context_service.lastJoinEvent();
      if (!event) return;
      const ownId = this.table_context_service.deviceUuid();
      if (!ownId || event.device_id === ownId) return;
      // event.device_id is the same across joined/left; the timestamp is the
      // only monotonically increasing discriminator. Coalesce repeats.
      if (String(event.timestamp) === this.join_toast_last_event_id) return;
      this.join_toast_last_event_id = String(event.timestamp);
      if (this.join_toast_timer) clearTimeout(this.join_toast_timer);
      this.join_toast_timer = setTimeout(() => {
        this.join_toast_timer = null;
        this.toast_service.info('Otro comensal se unió a la mesa');
      }, 3000);
    });

    // Auto-load the running table bill so the fixed mobile bar can surface the
    // amount due without forcing the diner to open the "Mi cuenta" modal first.
    // Fires once per (token, billLastUpdated) tick: billLastUpdated is bumped
    // by the SSE `item_added` handler (D2), so the bill stays fresh as soon
    // as another comensal — or this one — adds an item. Read-only (getMyBill);
    // errors are swallowed so the bar simply omits the amount instead of
    // surfacing a toast on a background poll.
    effect(() => {
      if (!this.is_browser) return;
      if (!this.table_context_service.isOpenTab()) return;
      if (this.table_context_service.sessionClosed()) return;
      if (this.table_context_service.resuming()) return;
      const token = this.table_context_service.tableToken();
      if (!token) return;
      const tick = this.table_sse_service.billLastUpdated() ?? 0;
      const key = `${token}::${tick}`;
      if (key === this.bill_autoload_key) return;
      this.bill_autoload_key = key;
      this.table_context_service
        .getMyBill()
        .pipe(takeUntilDestroyed(this.destroy_ref))
        .subscribe({ error: () => {} });
    });

    // Clear the debounce timer on destroy so a navigation mid-debounce
    // doesn't fire a stale toast against a fresh table.
    this.destroy_ref.onDestroy(() => {
      if (this.join_toast_timer) clearTimeout(this.join_toast_timer);
    });

    // Welcome wizard (Step 7) — auto-identify as `authenticated` after the
    // diner logs in FROM the wizard. The `pendingIdentityAuth` guard is the
    // whole point: without it, ANY diner who happens to be logged in (on load
    // or via a later login for other reasons) would be silently attached to
    // the table. We only fire when the diner explicitly asked to log in from
    // the wizard, is still on an active table, and has no settled identity yet.
    effect(() => {
      if (!this.is_authenticated()) return;
      if (!this.pendingIdentityAuth()) return;
      if (!this.table_context_service.isActive()) return;
      if (this.table_context_service.identityChosen()) return;
      // Consume the one-shot guard synchronously so this effect cannot re-fire
      // the identify while the POST is in flight.
      this.pendingIdentityAuth.set(false);
      void this.table_context_service
        .identify('authenticated')
        .catch((err) =>
          this.toast_service.error(parseApiError(err).userMessage),
        );
    });

    // F-133(b) — el panel de cuenta se actualiza SOLO por SSE: el backend
    // normaliza una línea (o llega un fire/orden nueva) y el `grand_total`
    // cambia en sitio, mismo DOM, mismo rótulo, número distinto. Sin esto,
    // un comensal que ya recorrió el panel no tiene ninguna señal de que el
    // total que está mirando dejó de ser el que vio al abrir la cuenta.
    // Mientras el panel está cerrado sólo se actualiza la base de
    // comparación — no se dispara el aviso — para que reabrir la cuenta
    // muestre el total vigente sin un aviso residual de un cambio ya visto.
    effect(() => {
      const total = this.table_context_service.bill()?.grand_total ?? null;
      if (!this.is_bill_panel_open()) {
        this.last_seen_grand_total = total;
        this.bill_total_changed_notice.set(false);
        return;
      }
      if (
        this.last_seen_grand_total !== null &&
        total !== null &&
        total !== this.last_seen_grand_total
      ) {
        this.bill_total_changed_notice.set(true);
      }
      this.last_seen_grand_total = total;
    });
  }

  private triggerCartAnimation(): void {
    // Reset if already playing
    this.is_animating.set(false);
    this.show_added_tooltip.set(false);
    clearTimeout(this.animation_timeout);
    clearTimeout(this.tooltip_timeout);

    requestAnimationFrame(() => {
      this.is_animating.set(true);
      this.show_added_tooltip.set(true);

      // Stop shaking after 500ms
      this.animation_timeout = setTimeout(() => {
        this.is_animating.set(false);
      }, 500);

      // Hide tooltip after 3000ms
      this.tooltip_timeout = setTimeout(() => {
        this.show_added_tooltip.set(false);
      }, 3000);
    });
  }

  private triggerWishlistAnimation(): void {
    // Reset if already playing
    this.is_wishlist_animating.set(false);
    this.show_wishlist_added_tooltip.set(false);
    clearTimeout(this.wishlist_animation_timeout);
    clearTimeout(this.wishlist_tooltip_timeout);

    requestAnimationFrame(() => {
      this.is_wishlist_animating.set(true);
      this.show_wishlist_added_tooltip.set(true);

      // Stop shaking after 500ms
      this.wishlist_animation_timeout = setTimeout(() => {
        this.is_wishlist_animating.set(false);
      }, 500);

      // Hide tooltip after 3000ms
      this.wishlist_tooltip_timeout = setTimeout(() => {
        this.show_wishlist_added_tooltip.set(false);
      }, 3000);
    });
  }

  toggleUserMenu(): void {
    this.show_user_menu.update((v) => !v);
  }

  /**
   * En táctil el tap dispara un `mouseenter` emulado ANTES del `click`:
   * el hover abría el dropdown y el click lo cerraba al instante. El hover
   * sólo aplica a dispositivos que realmente lo soportan; en táctil manda
   * únicamente el click (`toggleCart`).
   */
  private canHover(): boolean {
    return (
      this.is_browser &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(hover: hover) and (pointer: fine)').matches
    );
  }

  onCartEnter(): void {
    if (!this.canHover()) return;
    clearTimeout(this.close_timer);
    this.show_cart_dropdown.set(true);
  }

  onCartLeave(): void {
    if (!this.canHover()) return;
    // Zoneless: setTimeout valido para debounce real (300ms evita parpadeo del dropdown).
    // La mutacion del signal show_cart_dropdown dispara CD automáticamente.
    this.close_timer = setTimeout(() => {
      this.show_cart_dropdown.set(false);
    }, 300);
  }

  toggleMobileMenu(): void {
    this.show_mobile_menu.update((v) => !v);
  }

  toggleCart(): void {
    // El botón del carrito ya no navega: solo abre/cierra el dropdown.
    // Imprescindible en móvil, donde no existe hover para dispararlo.
    clearTimeout(this.close_timer);
    this.show_cart_dropdown.update((v) => !v);
  }

  goToCart(): void {
    // La navegación al carrito ahora vive en el header y footer del dropdown.
    this.show_cart_dropdown.set(false);
    this.router.navigate(['/cart']);
  }

  private checkoutSettings() {
    return this.domain_service.getCurrentDomainConfig()?.customConfig?.ecommerce
      ?.checkout;
  }

  /** La tienda exige cuenta para comprar. */
  cart_bar_requires_registration(): boolean {
    return !!this.checkoutSettings()?.require_registration;
  }

  /**
   * «Finalizar por WhatsApp» en la barra del carrito: solo con el checkout por
   * WhatsApp activo Y un número configurado (sin número WhatsApp no se abre).
   */
  cart_bar_whatsapp_enabled(): boolean {
    const checkout = this.checkoutSettings();
    return !!checkout?.whatsapp_checkout && !!checkout.whatsapp_number?.trim();
  }

  /** QUI-1227 · 13A: impuestos en el detalle del carrito (oculto por defecto). */
  cart_bar_show_taxes(): boolean {
    return this.checkoutSettings()?.show_tax_breakdown === true;
  }

  /** Replica `proceedToCheckout` del carrito: login si hace falta, si no checkout. */
  onMiniBarCheckout(): void {
    if (!this.is_authenticated() && this.cart_bar_requires_registration()) {
      this.store_ui_service.openLoginModal();
    } else {
      this.router.navigate(['/checkout']);
    }
  }

  /**
   * Botón de WhatsApp de la barra del carrito: pedido DIRECTO, igual que el
   * de la página del carrito (crea la orden, copia el pedido y abre el chat).
   * Lo atiende el `app-whatsapp-direct-checkout` registrado en
   * `StoreUiService`: el de este layout o, en `/cart`, el de la página (r4 n2:
   * un solo pedido directo y un solo modal de datos montados a la vez).
   */
  onCartBarWhatsapp(): void {
    this.store_ui_service.startWhatsappDirect();
  }

  /**
   * En `/cart` la página monta su propio pedido directo (también la usa el
   * layout de reservas, que no tiene este): el layout no monta el suyo.
   */
  readonly on_cart_page = computed(
    () => this.current_url().split(/[?#]/)[0].replace(/\/+$/, '') === '/cart',
  );

  /** Pedido por WhatsApp en curso: la barra muestra carga y no repite (r4 n1). */
  readonly cart_bar_whatsapp_busy = this.store_ui_service.whatsappDirectBusy;

  private previous_path: string | null = null;

  private shouldScrollToTopOnNavigation(url: string): boolean {
    const path = url.split(/[?#]/)[0].replace(/\/+$/, '') || '/';
    const changed = path !== this.previous_path;
    this.previous_path = path;
    return changed;
  }

  private scrollToTop(): void {
    if (!this.is_browser) return;

    requestAnimationFrame(() => {
      this.viewport_scroller.scrollToPosition([0, 0]);
    });
  }

  goToWishlist(): void {
    this.router.navigate(['/wishlist']);
  }

  goToAccount(): void {
    this.router.navigate(['/account']);
    this.show_user_menu.set(false);
  }

  goToOrders(): void {
    this.router.navigate(['/account/orders']);
    this.show_user_menu.set(false);
  }

  logout(): void {
    this.auth_facade.logout({ redirect: false });
    this.show_user_menu.set(false);
    this.router.navigate(['/']);
  }

  login(): void {
    this.auth_modal_mode.set('login');
    this.is_auth_modal_open.set(true);
    this.show_user_menu.set(false);
  }

  register(): void {
    this.auth_modal_mode.set('register');
    this.is_auth_modal_open.set(true);
    this.show_user_menu.set(false);
  }

  closeAuthModal(): void {
    this.is_auth_modal_open.set(false);
  }

  // Close user menu when clicking outside (same pattern as admin layouts)
  @HostListener('document:click', ['$event'])
  onClickOutside(event: MouseEvent): void {
    const target = event.target as HTMLElement;
    const userMenuContainer = document.querySelector('.user-menu-container');
    if (
      this.show_user_menu() &&
      userMenuContainer &&
      !userMenuContainer.contains(target)
    ) {
      this.show_user_menu.set(false);
    }

    // Dropdown del carrito: cierra al tocar fuera. Se usa composedPath()
    // porque al eliminar una línea su nodo ya salió del DOM cuando este
    // handler corre y `contains()` daría falso.
    if (this.show_cart_dropdown()) {
      const cartContainer = document.querySelector('.cart-container');
      if (cartContainer && !event.composedPath().includes(cartContainer)) {
        this.show_cart_dropdown.set(false);
      }
    }
  }

  // Close user menu on Escape key
  @HostListener('document:keydown.escape')
  onEscapeKey(): void {
    if (this.show_user_menu()) {
      this.show_user_menu.set(false);
    }
    if (this.show_cart_dropdown()) {
      this.show_cart_dropdown.set(false);
    }
  }

  /**
   * Identidad de la línea del mini-carrito.
   *
   * `CartService` ya la rellena en `line_key`; el fallback la recalcula para
   * que el `track` del `@for` nunca reciba `undefined`.
   */
  cartLineKeyOf(item: CartItem): string {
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

  updateCartQuantity(item: CartItem, newQuantity: number): void {
    if (newQuantity === item.quantity) return;
    if (newQuantity <= 0) {
      this.removeCartItem(item);
      return;
    }
    if (this.is_authenticated()) {
      this.cart_service
        .updateItem(item.id, newQuantity)
        .pipe(takeUntilDestroyed(this.destroy_ref))
        .subscribe();
    } else {
      // La tarifa forma parte de la identidad de la línea: sin ella el
      // mini-carrito editaba la PRIMERA línea del producto, que con
      // multitarifa puede ser otra presentación.
      this.cart_service.updateLocalCartItem(
        item.product_id,
        newQuantity,
        item.product_variant_id || undefined,
        item.price_tier?.id,
        item.options?.option_ids,
      );
    }
  }

  removeCartItem(item: CartItem): void {
    if (this.is_authenticated()) {
      this.cart_service
        .removeItem(item.id)
        .pipe(takeUntilDestroyed(this.destroy_ref))
        .subscribe();
    } else {
      this.cart_service.removeFromLocalCart(
        item.product_id,
        item.product_variant_id || undefined,
        item.price_tier?.id,
        item.options?.option_ids,
      );
    }
  }

  clearCart(): void {
    if (this.is_authenticated()) {
      this.cart_service
        .clearCart()
        .pipe(takeUntilDestroyed(this.destroy_ref))
        .subscribe();
    } else {
      this.cart_service.clearLocalCart();
    }
  }

  // ── QR dine-in diner actions (GAP-5) ─────────────────────────────

  /** Notify staff that the table needs a waiter. */
  callWaiter(): void {
    // Attach the diner's chosen identity (welcome wizard) so staff see WHO is
    // ringing in session-less modes. `null` → legacy body (no customer hint).
    const customer = this.table_context_service.chosenCustomer();
    this.table_context_service
      .callWaiter(undefined, customer ?? undefined)
      .pipe(takeUntilDestroyed(this.destroy_ref))
      .subscribe({
        next: () => this.toast_service.success('El mesero fue notificado'),
        error: (err) => this.toast_service.error(parseApiError(err).userMessage),
      });
  }

  /**
   * Welcome-wizard (Step 7) requested login. Arm the one-shot guard so the
   * auth effect auto-identifies as `authenticated` once the diner logs in, then
   * open the shared auth-modal (reuses the existing `login()` mechanism).
   */
  onWizardLoginRequested(): void {
    this.pendingIdentityAuth.set(true);
    this.login();
  }

  /** Ask staff to bring the bill to the table. */
  requestBill(): void {
    this.table_context_service
      .requestBill()
      .pipe(takeUntilDestroyed(this.destroy_ref))
      .subscribe({
        next: () =>
          this.toast_service.success('Pedimos tu cuenta, un mesero se acerca'),
        error: (err) => this.toast_service.error(parseApiError(err).userMessage),
      });
  }

  /**
   * Ask staff to split the bill. Uses the declared guest count as the number
   * of equal splits (min 2, as required by the backend contract).
   */
  requestSplit(): void {
    const splits = Math.max(2, this.guest_count());
    this.table_context_service
      .requestSplit(splits, 'equal')
      .pipe(takeUntilDestroyed(this.destroy_ref))
      .subscribe({
        next: () =>
          this.toast_service.success(
            `Le avisamos al mesero para dividir la cuenta en ${splits}`,
          ),
        error: (err) => this.toast_service.error(parseApiError(err).userMessage),
      });
  }

  /** Load the current bill (called when the "Mi cuenta" panel opens). */
  loadBill(): void {
    this.table_context_service
      .getMyBill()
      .pipe(takeUntilDestroyed(this.destroy_ref))
      .subscribe({
        error: (err) => this.toast_service.error(parseApiError(err).userMessage),
      });
  }

  /**
   * Open the responsive "Mi cuenta" panel — a bottom-sheet on <1024px and a
   * right side-drawer on ≥1024px. Locks body scroll and (re)loads the running
   * bill so the diner always sees the latest items/total on open.
   */
  openBillPanel(): void {
    this.is_bill_panel_open.set(true);
    this.setBodyScrollLock(true);
    this.loadBill();
  }

  /** Close the "Mi cuenta" panel and release the body scroll lock. */
  closeBillPanel(): void {
    this.is_bill_panel_open.set(false);
    this.setBodyScrollLock(false);
  }

  /** Open the mobile bottom-sheet of table actions (locks body scroll). */
  openActionsSheet(): void {
    this.is_actions_sheet_open.set(true);
    this.setBodyScrollLock(true);
  }

  /** Close the mobile bottom-sheet and release the body scroll lock. */
  closeActionsSheet(): void {
    this.is_actions_sheet_open.set(false);
    this.setBodyScrollLock(false);
  }

  private setBodyScrollLock(locked: boolean): void {
    if (!this.is_browser) return;
    document.body.style.overflow = locked ? 'hidden' : '';
  }

  /** Persist the number of guests at the table (422 if over capacity). */
  onGuestCountChange(count: number): void {
    this.guest_count.set(count);
    this.table_context_service
      .setGuests(count)
      .pipe(takeUntilDestroyed(this.destroy_ref))
      .subscribe({
        error: (err) => this.toast_service.error(parseApiError(err).userMessage),
      });
  }

  // ── D6: mesa-aware layout UX ──────────────────────────────────────────

  /**
   * "Salir de la mesa" — surfaces the confirmation prompt. The actual
   * teardown happens in `confirmLeaveTable()` so a stray tap on a banner
   * button cannot silently disconnect the diner from the live stream.
   */
  promptLeaveTable(): void {
    this.show_leave_confirm.set(true);
    this.closeActionsSheet();
  }

  /**
   * Tear down the diner's table presence and route them back to the
   * storefront home. Re-scanning the QR re-joins — they never lose the
   * open tab itself (backend keeps it), only the live stream.
   */
  async confirmLeaveTable(): Promise<void> {
    this.show_leave_confirm.set(false);
    this.payment_attempt.set(null);
    this.table_context_service.leaveTable();
    await this.router.navigate(['/']);
  }

  /**
   * D6 — if a diner scanned a QR while their ecommerce cart had items,
   * surface a one-shot prompt to move those items into the shared bill
   * (so they don't silently vanish into a different person's tab).
   * Coalesces by token so re-resolves of the same table don't re-prompt.
   */
  private maybePromptMoveCart(token: string): void {
    if (!this.is_browser) return;
    if (this.move_cart_prompted_for_token === token) return;
    if (!this.table_context_service.isOpenTab()) return;
    const cart = this.cart();
    const items = cart?.items ?? [];
    if (items.length === 0) return;
    this.move_cart_prompted_for_token = token;
    this.show_move_cart_modal.set(true);
  }

  /** Diner chose to fold their ecommerce cart into the shared table bill. */
  async moveCartToBill(): Promise<void> {
    const items = this.cart()?.items ?? [];
    if (items.length === 0) {
      this.show_move_cart_modal.set(false);
      return;
    }
    // Build a single addOrder call — backend accepts an array of items.
    const tableOrderItems = (items as CartItem[]).map((item) => ({
      product_id: item.product_id,
      quantity: item.quantity,
      product_variant_id: item.product_variant_id || undefined,
      // QUI-1277 — solo viaja con adiciones: sin ellas la línea va sin el
      // campo y un backend que aún no lo conoce (ventana de despliegue) la
      // acepta.
      ...(item.options?.option_ids?.length
        ? { option_ids: item.options.option_ids }
        : {}),
    }));
    try {
      await firstValueFrom(
        this.table_context_service.addOrder(tableOrderItems),
      );
      this.cart_service.clearAllCart();
      // Refresh the running bill so the fixed mobile bar reflects the items
      // just folded into the shared tab (auto-load is keyed on kitchen status,
      // which does not tick on a plain add).
      this.bill_autoload_key = '';
      this.table_context_service
        .getMyBill()
        .pipe(takeUntilDestroyed(this.destroy_ref))
        .subscribe({ error: () => {} });
      this.toast_service.success('Productos enviados a la cuenta de la mesa');
    } catch (err) {
      this.toast_service.error(parseApiError(err).userMessage);
    } finally {
      this.show_move_cart_modal.set(false);
    }
  }

  /** Diner chose to keep cart separate — close the prompt and continue. */
  keepCartSeparate(): void {
    this.show_move_cart_modal.set(false);
  }

  /** Open the diner-facing payment picker (loads methods on demand). */
  openPaymentModal(): void {
    const token = this.table_context_service.tableToken();
    if (!token) return;
    this.loading_pay_methods.set(true);
    this.table_context_service
      .loadPaymentMethods(token)
      .pipe(takeUntilDestroyed(this.destroy_ref))
      .subscribe({
        next: () => this.loading_pay_methods.set(false),
        error: (err) => {
          this.loading_pay_methods.set(false);
          this.toast_service.error(parseApiError(err).userMessage);
        },
      });
    // Al abrir se muestra lo que falta de verdad, aunque se haya perdido un aviso.
    this.choosing_other_method.set(false);
    this.payment_notice.set(null);
    this.table_context_service
      .getMyBill()
      .pipe(takeUntilDestroyed(this.destroy_ref))
      .subscribe({ error: () => {} });
    this.show_payment_modal.set(true);
    this.closeActionsSheet();
  }

  /**
   * QUI-1351 — el comensal se equivocó de método: vuelve a ver la lista. Solo
   * mientras lo confirma una persona y no haya enviado un comprobante.
   */
  readonly choosing_other_method = signal(false);
  readonly can_choose_other_method = computed(() => {
    const pending = this.table_context_service.paymentPending();
    return (
      !!pending &&
      this.table_context_service.manualPaymentPending() &&
      !this.table_context_service.pendingAwaitsBank() &&
      (this.table_context_service.pendingBankRejected() ||
        !this.table_context_service.receiptSentFor().has(pending.payment_id))
    );
  });

  closePaymentModal(): void {
    this.show_payment_modal.set(false);
  }

  /**
   * Plan §12 — Comensal `session_closed`: when staff closes the mesa, the
   * diner sees a farewell modal (NOT just a toast). The modal lets the comensal
   * (a) view their order summary (CTA → `/orders/:id` style guest-order-summary
   * when available) or (b) cleanly exit the mesa. Both actions funnel through
   * `acknowledgeSessionClosed()` which calls `leaveTable()` — clears the
   * per-tab device UUID + the table token so a fresh `?mesa=` scan starts clean.
   */
  farewellViewSummary(): void {
    const sessionId = this.table_context_service.sessionId();
    this.table_context_service.acknowledgeSessionClosed();
    if (sessionId != null) {
      // Best-effort: order-detail page exists at `/account/orders/:id` for
      // authed diners; for guest diners the public route is `/pedido/:token`.
      // Falling back to `/orders` is a safe no-op UX-wise if neither resolves.
      this.router.navigateByUrl(`/orders`);
    }
  }

  farewellLeave(): void {
    this.table_context_service.acknowledgeSessionClosed();
  }

  /**
   * Cambio de mesa: el vínculo con el token ya está invalidado (el servicio
   * lo hizo al recibir `session_moved` o al detectar la discordancia en
   * `resolve()`). Aquí sólo se acepta el aviso y se suelta la mesa, para
   * que el comensal vuelva a escanear el QR de donde está sentado ahora.
   */
  sessionMovedLeave(): void {
    this.table_context_service.acknowledgeSessionMoved();
  }

  // ── QUI-1519: pagos avisados ────────────────────────────────────────
  private readonly dialog_service = inject(DialogService);
  /** Aviso que se está llenando: uno nuevo (`payment: null`) o el que se corrige. */
  readonly payment_notice = signal<{ methodId: number | null; payment: DinerPendingPayment | null } | null>(null);
  private readonly awaited_payment = computed(() => {
    const id = this.table_context_service.paymentPending()?.payment_id;
    return this.table_context_service.bill()?.pending_payments?.find((payment) => payment.payment_id === id) ?? null;
  });
  /** El aviso ya enviado con su comprobante se cambia con «Corregir». */
  readonly can_upload_receipt = computed(() => {
    const awaited = this.awaited_payment();
    return (
      this.table_context_service.manualPaymentPending() &&
      !(awaited?.editable && awaited.has_receipt && !awaited.bank_rejected)
    );
  });

  editNotice(payment: DinerPendingPayment): void {
    this.payment_notice.set({ methodId: payment.store_payment_method_id ?? null, payment });
  }

  onNoticeSent(): void {
    this.payment_notice.set(null);
    this.choosing_other_method.set(false);
    this.toast_service.success('Listo: le avisamos a caja');
    this.reloadTableBill();
  }

  async withdrawNotice(payment: DinerPendingPayment): Promise<void> {
    const confirmed = await this.dialog_service.confirm({
      title: 'Retirar el aviso',
      message: 'Caja dejará de ver este pago. Tu cuenta no cambia.',
      confirmText: 'Retirar',
      cancelText: 'Volver',
      confirmVariant: 'danger',
    });
    if (!confirmed) return;
    this.table_context_service
      .withdrawPayment(payment.payment_id)
      .pipe(takeUntilDestroyed(this.destroy_ref))
      .subscribe({
        next: () => {
          this.toast_service.success('Aviso retirado');
          this.reloadTableBill();
        },
        error: (err) => {
          this.toast_service.error(parseApiError(err).userMessage);
          this.reloadTableBill();
        },
      });
  }

  private reloadTableBill(): void {
    this.table_context_service
      .getMyBill()
      .pipe(takeUntilDestroyed(this.destroy_ref))
      .subscribe({ error: () => {} });
  }

  /**
   * Efectivo: pide que pasen a cobrar. Los demás se avisan con su comprobante.
   * El pago queda pendiente hasta que caja lo confirme.
   */
  payWithManualMethod(method: PaymentMethodView): void {
    const token = this.table_context_service.tableToken();
    if (!token) return;
    // Había pedido que le cobraran: elegir otro método cambia ese mismo aviso.
    const awaited = this.awaited_payment();
    const request = awaited?.editable && !awaited.has_receipt ? awaited : null;
    if (request || methodNeedsReceipt(method)) {
      this.payment_notice.set({ methodId: method.id, payment: request });
      return;
    }
    // QUI-1343 — lo que falta: con pagos previos el total se rechaza.
    const amount = this.table_payable_amount() ?? undefined;
    this.table_context_service
      .payTable(token, {
        store_payment_method_id: method.id,
        amount,
      })
      .pipe(takeUntilDestroyed(this.destroy_ref))
      .subscribe({
        next: (result) => {
          this.reloadTableBill();
          this.choosing_other_method.set(false);
          this.payment_attempt.set({
            kind: 'cash',
            pending: this.table_context_service.paymentPending(),
          });
          if (result.state === 'pending') {
            this.toast_service.success(
              'Pago enviado. Caja lo confirmará en un momento.',
            );
          }
        },
        error: (err) =>
          this.toast_service.error(parseApiError(err).userMessage),
      });
  }

  /** Wompi — backend returns widget data; we open the widget, then confirm. */
  payWithWompi(method: PaymentMethodView): void {
    const token = this.table_context_service.tableToken();
    if (!token) return;
    // QUI-1343 — lo que falta: con pagos previos el total se rechaza.
    const amount = this.table_payable_amount() ?? undefined;
    this.table_context_service
      .payTable(token, {
        store_payment_method_id: method.id,
        amount,
      })
      .pipe(takeUntilDestroyed(this.destroy_ref))
      .subscribe({
        next: (result) => {
          if (result.next !== 'wompi_widget' || !result.wompi_data) {
            this.toast_service.error(
              'No se pudo abrir la pasarela de pago, intenta de nuevo',
            );
            return;
          }
          this.choosing_other_method.set(false);
          this.payment_attempt.set({
            kind: 'wompi',
            pending: this.table_context_service.paymentPending(),
          });
          const wd = result.wompi_data;
          void this.wompi_checkout.openWidget(
            {
              public_key: wd.public_key,
              currency: wd.currency,
              amount_in_cents: wd.amount_in_cents,
              reference: wd.reference,
              signature_integrity: wd.signature_integrity,
              redirect_url: wd.redirect_url,
              customer_email: wd.customer_email,
            },
            {
              onApproved: () => {
                this.table_context_service
                  .confirmWompi(token, result.payment_id)
                  .pipe(takeUntilDestroyed(this.destroy_ref))
                  .subscribe({
                    next: () =>
                      this.toast_service.success('Pago confirmado'),
                    error: (err) =>
                      this.toast_service.error(
                        parseApiError(err).userMessage,
                      ),
                  });
              },
              onDeclined: () =>
                this.toast_service.error('Pago rechazado por Wompi'),
              onError: (err) => {
                // eslint-disable-next-line no-console
                console.error('[pay-table] wompi widget error', err);
                this.toast_service.error('No se pudo abrir la pasarela');
              },
            },
          );
        },
        error: (err) =>
          this.toast_service.error(parseApiError(err).userMessage),
      });
  }

  /** Card icon for the method picker. */
  iconForPaymentMethod(type: string): string {
    switch (type) {
      case 'cash':
        return 'banknote';
      case 'bank_transfer':
        return 'building-2';
      case 'card':
      case 'wompi':
        return 'credit-card';
      case 'voucher':
        return 'ticket';
      default:
        return 'circle-dollar-sign';
    }
  }

  /**
   * True when the diner MAY ring for a waiter — every dine-in mode, including
   * `menu_only` (modo carta): `call-waiter` is a pre-session escalation that
   * only needs the table token. Gates the actionable table bell in the
   * banner + sheet header and the "Llamar al mesero" buttons.
   */
  readonly canCallTableWaiter = computed(
    () =>
      this.table_context_service.isOpenTab() ||
      this.table_context_service.isRequireStaff() ||
      this.table_context_service.isMarkOccupied() ||
      this.table_context_service.isMenuOnly(),
  );

  /**
   * Comensales stepper label: when only the diner is on the table, surface
   * "Estás solo/a" instead of a 1-person stepper (avoids the dead-state UX
   * where the count would always read "1 comensal en la mesa").
   */
  readonly diners_label = computed(() => {
    const n = this.table_context_service.activeDevicesCount();
    if (n <= 1) return 'Estás solo/a';
    return `${n} comensales en la mesa`;
  });

  /**
   * Amount surfaced by the fixed mobile bar: the outstanding balance when the
   * backend provides it (partial payments applied), otherwise the full bill
   * total. `null` while the bill has not loaded yet so the bar can render a
   * placeholder instead of a misleading $0.
   */
  readonly table_bill_amount = computed<number | null>(() => {
    const bill = this.table_context_service.bill();
    if (!bill) return null;
    return typeof bill.balance_due === 'number'
      ? bill.balance_due
      : bill.grand_total;
  });

  /** QUI-1488 — lo que se cobra al pagar: el saldo sin lo que ya se verifica en el banco. */
  readonly table_payable_amount = computed<number | null>(
    () => this.table_context_service.bill()?.payable_amount ?? this.table_bill_amount(),
  );
  /** QUI-1488 — con una transferencia en espera, lo que se agregó después sí se puede pagar. */
  readonly can_pay_rest = computed(
    () =>
      (this.table_context_service.pendingAwaitsBank() ||
        // QUI-1519 — pago mixto: lo ya avisado con comprobante está apartado.
        (!!this.awaited_payment()?.editable &&
          !!this.awaited_payment()?.has_receipt &&
          !this.awaited_payment()?.bank_rejected)) &&
      (this.table_context_service.bill()?.payable_amount ?? 0) > 0,
  );

  // Footer helper methods
  hasValidSocialLink(platform: 'facebook' | 'instagram' | 'tiktok'): boolean {
    const account = this.footer_settings()?.social?.[platform];
    return !!(account?.url && account.url.trim() !== '' && account.url !== '#');
  }

  getFooterLinks(): FooterLink[] {
    const settings = this.footer_settings();
    const links = settings?.links?.length ? settings.links : this.default_links;
    // SEO-TECH-14: los enlaces guardados con alias (/products, /new, /sale) apuntan a la URL canónica.
    return links.map((link) => ({
      ...link,
      url: canonicalStoreLinkUrl(link.url, !!link.is_external),
    }));
  }

  hasAboutUs(): boolean {
    const settings = this.footer_settings();
    return !!(
      settings?.store_info?.about_us &&
      settings.store_info.about_us.trim() !== ''
    );
  }

  hasFaq(): boolean {
    const settings = this.footer_settings();
    return !!(settings?.help?.faq && settings.help.faq.length > 0);
  }

  hasShippingInfo(): boolean {
    const settings = this.footer_settings();
    return !!(
      settings?.help?.shipping_info &&
      settings.help.shipping_info.trim() !== ''
    );
  }

  hasReturnsInfo(): boolean {
    const settings = this.footer_settings();
    return !!(
      settings?.help?.returns_info &&
      settings.help.returns_info.trim() !== ''
    );
  }

  getTagline(): string {
    return this.footer_settings()?.store_info?.tagline || 'Tu tienda de confianza';
  }

  private capitalizeFirst(value: string): string {
    const name = (value ?? '').trim();
    if (!name) return name;
    const second = name.charAt(1);
    if (second && second !== second.toLowerCase()) return name;
    return name.charAt(0).toUpperCase() + name.slice(1);
  }
}
