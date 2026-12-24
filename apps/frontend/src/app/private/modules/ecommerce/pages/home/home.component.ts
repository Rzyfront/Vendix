import {
  Component,
  ChangeDetectionStrategy,
  OnInit,
  inject,
  DestroyRef,
  computed,
  signal,
  effect,
} from '@angular/core';

import { RouterModule, Router } from '@angular/router';
import { NgTemplateOutlet } from '@angular/common';
import {
  CatalogService,
  EcommerceProduct,
} from '../../services/catalog.service';
import { CartService } from '../../services/cart.service';
import { WishlistService } from '../../services/wishlist.service';
import { StoreUiService } from '../../services/store-ui.service';
import { TableContextService } from '../../services/table-context.service';
import { TenantFacade } from '../../../../../../app/core/store/tenant/tenant.facade';
import { AuthFacade } from '../../../../../core/store/auth/auth.facade';
import { ProductCardComponent } from '../../components/product-card/product-card.component';
import { HeroBannerComponent } from '../../components/hero-banner';
import { CategoriesShowcaseComponent } from '../../components/categories-showcase/categories-showcase.component';
import { BrandsShowcaseComponent } from '../../components/brands-showcase/brands-showcase.component';
import { MenusShowcaseComponent } from '../../components/menus-showcase/menus-showcase.component';
import { PromotionsShowcaseComponent } from '../../components/promotions-showcase/promotions-showcase.component';
import { ProductQuickViewModalComponent } from '../../components/product-quick-view-modal';
import { ShareModalComponent } from '../../components/share-modal/share-modal.component';
import { ButtonComponent } from '../../../../../shared/components/button/button.component';
import { IconComponent } from '../../../../../shared/components/icon/icon.component';
import { ToastService } from '../../../../../shared/components/toast/toast.service';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { StoreSeoService } from '../../services/store-seo';
import {
  SliderProfileLogo,
  resolveSliderProfileLogo,
  resolveStorefrontLogoSizes,
  resolveStorefrontLogoUrl,
} from '../../utils/slider-profile-logo.util';
import { ImageSizes } from '../../../../../shared/utils/image-sizes.util';

interface HomeSectionConfig {
  enabled?: boolean;
  title?: string;
  subtitle?: string;
  /** Tope de platos por carta en el teaser del home (showcase agrupa por carta). */
  limit?: number;
  sort_order?: number;
  /** Cartas: rige el render de `/cartas` (no el home). En el default del home
   * queda inerte — el showcase del home tiene filtrado fijo por horario. */
  availability_display?: 'hide' | 'badge';
}

interface HomeSectionsConfig {
  slider: HomeSectionConfig;
  welcome: HomeSectionConfig;
  categories: HomeSectionConfig;
  brands: HomeSectionConfig;
  featured_products: HomeSectionConfig;
  promotions: HomeSectionConfig;
  menus: HomeSectionConfig;
}

type HomeSectionKey = keyof HomeSectionsConfig;

/**
 * Bloques del inicio que listan contenido del catálogo (QUI-1291). El slider y
 * la bienvenida son cabecera y se pintan siempre de inmediato.
 */
const CATALOG_HOME_SECTION_KEYS: ReadonlySet<HomeSectionKey> = new Set<HomeSectionKey>([
  'categories',
  'brands',
  'featured_products',
  'promotions',
  'menus',
]);

/** Con al menos este número de bloques de catálogo activos se difiere el resto. */
export const HOME_DEFER_THRESHOLD = 4;
/** Bloques de catálogo que se pintan de inmediato cuando aplica el diferido. */
export const HOME_EAGER_CATALOG_SECTIONS = 2;

interface OrderedHomeSection {
  key: HomeSectionKey;
  config: HomeSectionConfig;
}

const DEFAULT_HOME_SECTIONS: HomeSectionsConfig = {
  slider: {
    enabled: true,
    title: 'Slider principal',
    subtitle: 'La primera historia visual de tu tienda',
    sort_order: 10,
  },
  welcome: {
    enabled: false,
    title: '',
    subtitle: '',
    sort_order: 20,
  },
  categories: {
    enabled: true,
    title: 'Categorías',
    subtitle: 'Explora por tipo de producto',
    limit: 8,
    sort_order: 30,
  },
  brands: {
    enabled: true,
    title: 'Marcas',
    subtitle: 'Compra por tus marcas favoritas',
    limit: 8,
    sort_order: 40,
  },
  featured_products: {
    enabled: true,
    title: 'Productos destacados',
    subtitle: 'Selección especial de la tienda',
    limit: 16,
    sort_order: 50,
  },
  // Opt-in (default off). sort_order 60 = valor por defecto del backend.
  // `menus` se subió a 70 para deshacer el empate histórico en 60.
  promotions: {
    enabled: false,
    title: 'Promociones activas',
    subtitle: 'Aprovecha las ofertas vigentes de la tienda',
    sort_order: 60,
  },
  menus: {
    enabled: false,
    title: 'Nuestras cartas',
    subtitle: 'Descubre los platos disponibles según el horario',
    // limit = tope de platos por carta en el teaser del home (showcase agrupa por carta)
    limit: 8,
    // Subido 60 -> 70 para no empatar con `promotions` (backend default 60).
    sort_order: 70,
    // Inerte en el default del home (solo lo lee /cartas via menus-page).
    availability_display: 'hide',
  },
};

@Component({
  selector: 'app-home',
  standalone: true,
  imports: [
    RouterModule,
    NgTemplateOutlet,
    ProductCardComponent,
    HeroBannerComponent,
    CategoriesShowcaseComponent,
    BrandsShowcaseComponent,
    MenusShowcaseComponent,
    PromotionsShowcaseComponent,
    ProductQuickViewModalComponent,
    ShareModalComponent,
    ButtonComponent,
    IconComponent,
  ],
  templateUrl: './home.component.html',
  styleUrls: ['./home.component.scss'],
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class HomeComponent implements OnInit {
  // SEO de la tienda: portada con canonical propio en el host de la tienda.
  private readonly storeSeo = inject(StoreSeoService);
  private readonly storeSeoOwner = {};
  private readonly storeSeoSync = effect(() => {
    const page = this.storeSeo.listingPage('/', null);
    if (page) this.storeSeo.apply(this.storeSeoOwner, page);
  });
  private readonly storeSeoCleanup = inject(DestroyRef).onDestroy(() =>
    this.storeSeo.release(this.storeSeoOwner),
  );

  readonly featured_products = signal<EcommerceProduct[]>([]);
  readonly new_arrivals = signal<EcommerceProduct[]>([]);
  readonly sale_products = signal<EcommerceProduct[]>([]);
  readonly is_loading_featured = signal(true);
  readonly quickViewOpen = signal(false);
  readonly shareModalOpen = signal(false);
  readonly selectedProductSlug = signal<string | null>(null);
  readonly slider_config = signal<any>(null);
  readonly show_slider = signal(false);
  /** QUI-1310: logo de la tienda (sin respaldo de Vendix) y su nombre. */
  readonly store_logo_url = signal<string | null>(null);
  readonly store_logo_sizes = signal<ImageSizes | null>(null);
  readonly store_name = signal('');
  /** QUI-1310: logo como foto de perfil del slider (`null` = no se pinta). */
  readonly slider_profile_logo = computed<SliderProfileLogo | null>(() =>
    resolveSliderProfileLogo(
      this.slider_config()?.profile_logo,
      this.store_logo_url(),
      this.store_logo_sizes(),
    ),
  );
  readonly slider_slides = computed<any[]>(() => {
    const photos = this.slider_config()?.photos;
    return Array.isArray(photos)
      ? photos.filter((photo: any) => !!photo?.url)
      : [];
  });
  readonly home_sections = signal<HomeSectionsConfig>(DEFAULT_HOME_SECTIONS);
  readonly shipping_badge_enabled = signal(false);
  /** Fail-closed: solo true cuando la config pública trae el flag encendido. */
  readonly show_preparation_time = signal(false);
  readonly featured_section = computed(
    () => this.home_sections().featured_products,
  );
  readonly ordered_home_sections = computed<OrderedHomeSection[]>(() => {
    const sections = this.home_sections();
    return (Object.keys(sections) as HomeSectionKey[])
      .map((key) => ({ key, config: sections[key] }))
      .filter((section) => section.config.enabled !== false)
      .filter(
        (section) =>
          section.key !== 'welcome' || this.hasWelcomeContent(section.config),
      )
      .sort(
        (a, b) =>
          (a.config.sort_order ?? DEFAULT_HOME_SECTIONS[a.key].sort_order ?? 0) -
          (b.config.sort_order ?? DEFAULT_HOME_SECTIONS[b.key].sort_order ?? 0),
      );
  });
  /**
   * QUI-1291: con `HOME_DEFER_THRESHOLD` o más bloques de catálogo activos, los
   * `HOME_EAGER_CATALOG_SECTIONS` primeros (en el orden del editor) se pintan de
   * inmediato y el resto queda en `@defer` para que la página inicial no pese.
   */
  readonly deferred_home_sections = computed<ReadonlySet<HomeSectionKey>>(() => {
    const catalog = this.ordered_home_sections().filter((section) =>
      CATALOG_HOME_SECTION_KEYS.has(section.key),
    );
    if (catalog.length < HOME_DEFER_THRESHOLD) return new Set<HomeSectionKey>();
    return new Set(
      catalog.slice(HOME_EAGER_CATALOG_SECTIONS).map((section) => section.key),
    );
  });
  shareProduct: EcommerceProduct | null = null;

  // Wishlist state
  wishlist_product_ids = new Set<number>();
  private is_authenticated = false;

  private destroy_ref = inject(DestroyRef);
  private tenant_facade = inject(TenantFacade);
  private auth_facade = inject(AuthFacade);
  private router = inject(Router);
  private wishlist_service = inject(WishlistService);
  private store_ui_service = inject(StoreUiService);
  private toast_service = inject(ToastService);
  // QR dine-in (Step 8): parent must NOT re-add in mesa-mode — the
  // product-card has already routed via the mesa chokepoint.
  private table_context_service = inject(TableContextService);

  constructor(
    private catalog_service: CatalogService,
    private cart_service: CartService,
  ) {}

  ngOnInit(): void {
    this.loadPublicConfig();
    // Normalmente la configuración ya llegó y pidió los destacados con su
    // límite; pedirlos también aquí duplicaba la consulta.
    if (this.featured_request_key === null) this.loadFeaturedProducts();
    this.loadShippingAvailability();

    // Subscribe to authentication state
    this.auth_facade.isAuthenticated$
      .pipe(takeUntilDestroyed(this.destroy_ref))
      .subscribe((is_auth) => {
        this.is_authenticated = is_auth;
        if (is_auth) {
          // Load wishlist when user is authenticated
          this.wishlist_service.getWishlist().subscribe();
        } else {
          // Clear wishlist state when not authenticated
          this.wishlist_product_ids.clear();
        }
      });

    // Subscribe to wishlist changes
    this.wishlist_service.wishlist$
      .pipe(takeUntilDestroyed(this.destroy_ref))
      .subscribe((wishlist) => {
        this.wishlist_product_ids = new Set(
          wishlist?.items.map((item) => item.product_id) || [],
        );
      });
  }

  /** Con qué ajustes se pidieron los destacados (`null` = aún no se piden). */
  private featured_request_key: string | null = null;

  private featuredRequestKey(): string {
    const { enabled, limit } = this.featured_section();
    const isFallback = this.ordered_home_sections().length === 0;
    return `${enabled !== false || isFallback}|${limit || 16}`;
  }

  loadFeaturedProducts(limit = this.featured_section().limit || 16): void {
    this.featured_request_key = this.featuredRequestKey();
    // Fallback: even if featured_products section is disabled, load products
    // when there are NO other sections to render — prevents blank homepage.
    const isFallback = this.ordered_home_sections().length === 0;
    if (this.featured_section().enabled === false && !isFallback) {
      this.featured_products.set([]);
      this.is_loading_featured.set(false);
      return;
    }

    this.is_loading_featured.set(true);
    this.catalog_service
      .getProducts({ limit, sort_by: 'newest', is_featured: true, fill: true })
      .pipe(takeUntilDestroyed(this.destroy_ref))
      .subscribe({
        next: (response) => {
          this.featured_products.set(response.data);
          this.is_loading_featured.set(false);
        },
        error: () => {
          this.is_loading_featured.set(false);
        },
      });
  }

  loadPublicConfig(): void {
    // Usamos TenantFacade en lugar de una llamada HTTP redundante
    // Esto asegura que usamos la configuración ya resuelta del dominio
    this.tenant_facade.domainConfig$
      .pipe(takeUntilDestroyed(this.destroy_ref))
      .subscribe({
        next: (domainConfig: any) => {
          if (!domainConfig) return;

          // La configuración de ecommerce está en customConfig.ecommerce
          const customConfig = domainConfig.customConfig || {};
          const ecommerceConfig = customConfig.ecommerce || {};
          if (this.hasConfiguredShipping(ecommerceConfig)) {
            this.shipping_badge_enabled.set(true);
          }
          this.show_preparation_time.set(
            ecommerceConfig?.catalog?.show_preparation_time === true,
          );

          this.slider_config.set(ecommerceConfig.slider || null);
          this.store_logo_url.set(
            resolveStorefrontLogoUrl(
              domainConfig,
              this.tenant_facade.getCurrentTenantConfig()?.branding,
            ),
          );
          this.store_logo_sizes.set(
            resolveStorefrontLogoSizes(this.store_logo_url(), domainConfig),
          );
          this.store_name.set(this.tenant_facade.getCurrentStore()?.name ?? '');
          const inicio = ecommerceConfig.inicio || {};
          const configuredSections = ecommerceConfig.home_sections || {};
          const configuredWelcome = configuredSections.welcome || {};
          const welcomeTitle = this.normalizeText(
            configuredWelcome.title ?? inicio.titulo,
          );
          const welcomeSubtitle = this.normalizeText(
            configuredWelcome.subtitle ?? inicio.parrafo,
          );
          this.home_sections.set({
            slider: {
              ...DEFAULT_HOME_SECTIONS.slider,
              ...(configuredSections.slider || {}),
            },
            welcome: {
              ...DEFAULT_HOME_SECTIONS.welcome,
              ...configuredWelcome,
              enabled:
                configuredWelcome.enabled ??
                Boolean(welcomeTitle.trim() || welcomeSubtitle.trim()),
              title: welcomeTitle,
              subtitle: welcomeSubtitle,
            },
            categories: {
              ...DEFAULT_HOME_SECTIONS.categories,
              ...(configuredSections.categories || {}),
            },
            brands: {
              ...DEFAULT_HOME_SECTIONS.brands,
              ...(configuredSections.brands || {}),
            },
            featured_products: {
              ...DEFAULT_HOME_SECTIONS.featured_products,
              ...(configuredSections.featured_products || {}),
            },
            promotions: {
              ...DEFAULT_HOME_SECTIONS.promotions,
              ...(configuredSections.promotions || {}),
            },
            menus: {
              ...DEFAULT_HOME_SECTIONS.menus,
              ...(configuredSections.menus || {}),
            },
          });
          if (this.featured_request_key !== this.featuredRequestKey()) {
            this.loadFeaturedProducts();
          }

          // Verificar si hay fotos configuradas
          const sliderEnabled =
            (configuredSections.slider?.enabled ?? true) !== false &&
            (this.slider_config()?.enable ?? true) !== false;

          // El slider se muestra si hay fotos
          // El campo 'enable' es opcional - si no existe, se asume true cuando hay fotos
          this.show_slider.set(
            sliderEnabled && this.slider_slides().length > 0,
          );
        },
      });
  }

  private loadShippingAvailability(): void {
    this.catalog_service
      .getPublicConfig()
      .pipe(takeUntilDestroyed(this.destroy_ref))
      .subscribe({
        next: (response) => {
          this.shipping_badge_enabled.set(
            this.hasConfiguredShipping(response.data?.ecommerce),
          );
          this.show_preparation_time.set(
            response.data?.ecommerce?.catalog?.show_preparation_time === true,
          );
        },
      });
  }

  hasWelcomeContent(config: HomeSectionConfig): boolean {
    return Boolean(config.title?.trim() || config.subtitle?.trim());
  }

  private hasConfiguredShipping(ecommerce: any): boolean {
    const shipping = ecommerce?.shipping || {};
    return (
      shipping.has_configured_shipping === true ||
      shipping.enabled === true ||
      shipping.shipping_enabled === true
    );
  }

  private normalizeText(value: unknown): string {
    return typeof value === 'string' ? value.trim() : '';
  }

  /**
   * Reacción POSTERIOR a que la card ya agregó el producto. NO agrega nada.
   *
   * `product-card.onAddToCart` es el chokepoint (D3): ya llama a
   * `cartService.addProduct(id, qtyToAdd())` y DESPUÉS emite `add_to_cart`.
   * Este contenedor volvía a llamar `addProduct(product.id, 1)`, así que en
   * tienda normal el producto se agregaba DOS veces, y encima con cantidades
   * distintas (la card manda su stepper, el padre mandaba 1).
   *
   * El guard `table_context_service.isActive()` que "protegía" esto solo cubre
   * mesa QR; fuera de mesa nunca se activaba y la doble adición pasaba
   * inadvertida. Por eso la cura no es otro guard, es no volver a agregar.
   *
   * Las guardas de servicio-con-reserva y de variantes tampoco se replican
   * aquí: la card ya retorna temprano en ambos casos y ni siquiera emite, así
   * que eran código inalcanzable que aparentaba ser la protección real.
   *
   * Se conserva el handler como costura para efectos post-adición (animación
   * del carrito, toast, analítica). NO restaurar `addProduct` aquí.
   */
  onAddToCart(_product: EcommerceProduct): void {
    // Sin efectos por ahora: la adición ya ocurrió en el chokepoint de la card.
  }

  onModalAddedToCart(_product: EcommerceProduct): void {
    // Modal already added the product to cart and closed itself
    this.quickViewOpen.set(false);
  }

  onToggleWishlist(product: EcommerceProduct): void {
    // Check authentication first
    if (!this.is_authenticated) {
      this.store_ui_service.openLoginModal();
      return;
    }

    // Toggle wishlist with toast feedback
    if (this.isInWishlist(product.id)) {
      this.wishlist_service.removeItem(product.id).subscribe({
        next: () => this.toast_service.info('Producto eliminado de favoritos'),
      });
    } else {
      this.wishlist_service.addItem(product.id).subscribe({
        next: () => this.toast_service.success('Producto agregado a favoritos'),
      });
    }
  }

  isInWishlist(product_id: number): boolean {
    return this.wishlist_product_ids.has(product_id);
  }

  onQuickView(product: EcommerceProduct): void {
    this.selectedProductSlug.set(product.slug);
    this.quickViewOpen.set(true);
  }

  onShare(product: EcommerceProduct): void {
    this.shareProduct = product;
    this.shareModalOpen.set(true);
  }

  onShareModalClosed(): void {
    this.shareModalOpen.set(false);
    this.shareProduct = null;
  }

  onViewMore(): void {
    this.router.navigate(['/products']).then(() => {
      window.scrollTo({ top: 0, behavior: 'smooth' });
    });
  }
}
