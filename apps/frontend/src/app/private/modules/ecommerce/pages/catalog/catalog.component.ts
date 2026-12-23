import {
  Component,
  ChangeDetectionStrategy,
  OnInit,
  DestroyRef,
  computed,
  inject,
  signal,
  effect,
  ElementRef,
  afterNextRender,
  viewChild,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';

import { ActivatedRoute, Router, RouterModule } from '@angular/router';
import { FormsModule } from '@angular/forms';
import { Subject } from 'rxjs';
import { debounceTime, distinctUntilChanged } from 'rxjs/operators';
import {
  CatalogService,
  EcommerceProduct,
  Category,
  Brand,
  CatalogQuery,
  ActiveStorePromotion,
} from '../../services/catalog.service';
import { CartService } from '../../services/cart.service';
import { WishlistService } from '../../services/wishlist.service';
import { StoreUiService } from '../../services/store-ui.service';
import { TableContextService } from '../../services/table-context.service';
import { PromotionsAnalyticsService } from '../../services/promotions-analytics.service';
import { AuthFacade } from '../../../../../core/store/auth/auth.facade';
import { TenantFacade } from '../../../../../core/store/tenant/tenant.facade';
import { ProductCardComponent } from '../../components/product-card/product-card.component';
import { ProductQuickViewModalComponent } from '../../components/product-quick-view-modal';
import { CategoriesShowcaseComponent } from '../../components/categories-showcase/categories-showcase.component';
import { ShareModalComponent } from '../../components/share-modal/share-modal.component';
import { ButtonComponent } from '../../../../../shared/components/button/button.component';
import { InputComponent } from '../../../../../shared/components/input/input.component';
import { IconComponent } from '../../../../../shared/components/icon/icon.component';
import {
  MultiSelectorComponent,
  MultiSelectorOption,
} from '../../../../../shared/components/multi-selector/multi-selector.component';
import { PaginationComponent } from '../../../../../shared/components/pagination/pagination.component';
import {
  SelectorComponent,
  SelectorOption,
} from '../../../../../shared/components/selector/selector.component';
import { ToastService } from '../../../../../shared/components/toast/toast.service';
import {
  PromotionStackComponent,
  PromotionStackItem,
  PromotionScope,
} from '../../../../../shared/components/promotion-stack/promotion-stack.component';
import { StoreSeoService, catalogCanonicalPath } from '../../services/store-seo';
import { StoreScrollMemoryService } from '../../services/store-scroll-memory.service';
import { isAllCategoriesView } from '../../utils/all-categories-view.util';

interface CatalogSettings {
  products_per_page: number;
  show_out_of_stock: boolean;
  show_variants: boolean;
  show_related_products: boolean;
  enable_filters: boolean;
  show_preparation_time: boolean;
}

type CatalogSortBy = 'name' | 'price_asc' | 'price_desc' | 'newest' | 'oldest';
const CATALOG_SORT_VALUES: readonly CatalogSortBy[] = [
  'name',
  'price_asc',
  'price_desc',
  'newest',
  'oldest',
];

const DEFAULT_CATALOG_SETTINGS: CatalogSettings = {
  products_per_page: 12,
  show_out_of_stock: false,
  show_variants: true,
  show_related_products: false,
  enable_filters: false,
  show_preparation_time: false,
};

@Component({
  selector: 'app-catalog-page',
  standalone: true,
  imports: [
    RouterModule,
    FormsModule,
    ProductCardComponent,
    ProductQuickViewModalComponent,
    CategoriesShowcaseComponent,
    ShareModalComponent,
    ButtonComponent,
    InputComponent,
    IconComponent,
    MultiSelectorComponent,
    PaginationComponent,
    SelectorComponent,
    PromotionStackComponent,
  ],
  templateUrl: './catalog.component.html',
  styleUrls: ['./catalog.component.scss'],
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class CatalogComponent implements OnInit {
  // SEO de la tienda: /catalog, /products y /productos comparten canonical /catalog;
  // /new → /novedades y /sale → /ofertas (store-seo.ts).
  private readonly storeSeo = inject(StoreSeoService);
  private readonly storeSeoOwner = {};
  private readonly storeSeoRoute = inject(ActivatedRoute);
  private readonly storeSeoSync = effect(() => {
    const routeTitle = this.storeSeoRoute.snapshot.data['title'] as string | undefined;
    const page = this.storeSeo.listingPage(catalogCanonicalPath(routeTitle), routeTitle ?? 'Catálogo');
    if (page) this.storeSeo.apply(this.storeSeoOwner, page);
  });
  private readonly storeSeoCleanup = inject(DestroyRef).onDestroy(() =>
    this.storeSeo.release(this.storeSeoOwner),
  );

  readonly products = signal<EcommerceProduct[]>([]);
  readonly categories = signal<Category[]>([]);
  readonly categories_loading = signal(true);
  readonly brands = signal<Brand[]>([]);

  /** QUI-1335: se entró por «Ver todo» y aún no hay filtros (sale de la URL). */
  readonly all_categories_view = signal(false);
  /** Vive aquí para que «atrás» desde una categoría conserve la lista abierta. */
  readonly all_categories_expanded = signal(false);
  /** La tienda muestra su carta en el inicio (restaurantes). */
  readonly menus_enabled = signal(false);

  // Filters
  readonly search_term = signal('');
  readonly selected_category_ids = signal<number[]>([]);
  readonly selected_brand_ids = signal<number[]>([]);
  readonly min_price = signal<number | null>(null);
  readonly max_price = signal<number | null>(null);
  readonly sort_by = signal<CatalogSortBy>('newest');

  // Pagination
  readonly current_page = signal(1);
  readonly total_pages = signal(1);
  readonly total_products = signal(0);
  // D.3 (F-077): tokens aplicados por el rank público (tope 4) + hint de
  // truncado cuando la query trae más palabras de las rankeadas.
  readonly applied_tokens = signal<string[]>([]);
  readonly tokens_truncated = signal(false);
  readonly limit = signal(12);
  readonly catalog_settings = signal<CatalogSettings>(DEFAULT_CATALOG_SETTINGS);
  readonly shipping_badge_enabled = signal(false);
  readonly filters_enabled = computed(
    () => this.catalog_settings().enable_filters === true,
  );
  readonly show_variants = computed(
    () => this.catalog_settings().show_variants !== false,
  );
  readonly show_preparation_time = computed(
    () => this.catalog_settings().show_preparation_time === true,
  );
  readonly sortOptions: SelectorOption[] = [
    { value: 'newest', label: 'Más recientes' },
    { value: 'oldest', label: 'Menos recientes' },
    { value: 'name', label: 'Nombre A-Z' },
    { value: 'price_asc', label: 'Precio: menor a mayor' },
    { value: 'price_desc', label: 'Precio: mayor a menor' },
  ];
  readonly category_options = computed<MultiSelectorOption[]>(() =>
    this.categories().map((category) => ({
      value: category.id,
      label: category.name,
    })),
  );
  readonly brand_options = computed<MultiSelectorOption[]>(() =>
    this.brands().map((brand) => ({
      value: brand.id,
      label: brand.name,
    })),
  );
  readonly selected_category_labels = computed(() =>
    this.getSelectedLabels(
      this.category_options(),
      this.selected_category_ids(),
    ),
  );
  readonly selected_brand_labels = computed(() =>
    this.getSelectedLabels(this.brand_options(), this.selected_brand_ids()),
  );
  readonly price_filter_label = computed(() => {
    const minPrice = this.min_price();
    const maxPrice = this.max_price();

    if (minPrice !== null && maxPrice !== null) {
      return `$${minPrice} - $${maxPrice}`;
    }
    if (minPrice !== null) {
      return `Desde $${minPrice}`;
    }
    if (maxPrice !== null) {
      return `Hasta $${maxPrice}`;
    }
    return '';
  });
  readonly active_filters_count = computed(() => {
    let count =
      this.selected_category_ids().length + this.selected_brand_ids().length;
    if (this.min_price() !== null || this.max_price() !== null) {
      count += 1;
    }
    return count;
  });
  readonly has_active_filters = computed(() => this.active_filters_count() > 0);

  readonly is_loading = signal(false);
  readonly show_filters = signal(false);

  // Quick View Modal
  readonly quickViewOpen = signal(false);
  readonly selectedProductSlug = signal<string | null>(null);

  // Share Modal
  readonly shareModalOpen = signal(false);
  readonly shareProduct = signal<EcommerceProduct | null>(null);

  // ── Store-wide active promotions banner (CP-ECOM-PROMO-UX-001 C.1) ──
  readonly storePromotions = signal<ActiveStorePromotion[]>([]);
  /**
   * Proyecta `ActiveStorePromotion[]` a la forma que espera
   * `<app-promotion-stack mode="marquee-bar">`. El `label` es la frase
   * con beneficio + alcance (`promotion_type_label`: "… en este producto" /
   * "… en productos de esta categoría" / "… en toda tu compra"), con
   * fallback a `badge_label` para no dejar la barra vacía. Marca como
   * `featured` la primera promo (la de mayor descuento efectivo:
   * `percentage` > `fixed_amount` más alto); en marquee el flag no
   * cambia el pintado, pero se conserva para el ranking analítico.
   */
  readonly promotionStackItems = computed<PromotionStackItem[]>(() => {
    const promos = this.storePromotions();
    if (promos.length === 0) return [];

    // Ranking simple: percentage gana sobre fixed_amount; empates se
    // conservan en el orden original del backend. Solo la primera entrada se
    // marca featured; las demás siguen en su orden natural.
    const ranked = [...promos].sort((a, b) => {
      if (a.type === b.type) return 0;
      if (a.type === 'percentage') return -1;
      return 1;
    });

    return ranked.map((promo, index) => ({
      id: promo.id,
      label: promo.promotion_type_label?.trim() || promo.badge_label,
      type: promo.type,
      value: promo.value,
      scope: (['order', 'product', 'category'].includes(promo.scope)
        ? promo.scope
        : 'order') as PromotionScope,
      // Phase B actualmente no expone `quantity_tiers` a nivel de tienda; el
      // banner solo necesita pintar el badge principal.
      min_quantity: undefined,
      max_quantity: undefined,
      featured: index === 0,
    }));
  });

  private destroyRef = inject(DestroyRef);

  // En computador la lista desplaza dentro de `.catalog-main`, no en la
  // ventana: se registra para que «atrás» vuelva a su misma altura.
  private readonly scroll_memory = inject(StoreScrollMemoryService, { optional: true });
  private readonly catalog_main = viewChild<ElementRef<HTMLElement>>('catalogMain');
  private readonly catalog_header = viewChild<ElementRef<HTMLElement>>('catalogHeader');
  private readonly scrollContainerRegistration = afterNextRender(() => {
    const element = this.catalog_main()?.nativeElement;
    if (!element || !this.scroll_memory) return;
    const unregister = this.scroll_memory.registerScrollContainer(element);
    this.destroyRef.onDestroy(unregister);
  });

  private search_subject = new Subject<string>(); // LEGÍTIMO — debounceTime+distinctUntilChanged search stream

  // Wishlist state
  readonly wishlist_product_ids = signal<Set<number>>(new Set<number>());
  private is_authenticated = false;

  constructor(
    private catalog_service: CatalogService,
    private cart_service: CartService,
    private wishlist_service: WishlistService,
    private store_ui_service: StoreUiService,
    private auth_facade: AuthFacade,
    private tenant_facade: TenantFacade,
    private toast_service: ToastService,
    private route: ActivatedRoute,
    private router: Router,
    // QR dine-in (Step 8): parent must NOT re-add in mesa-mode — the
    // product-card has already routed via the mesa chokepoint.
    private table_context_service: TableContextService,
    // Sink for `<app-promotion-stack>` outputs (CP-ECOM-PROMO-UX-001 G.1).
    private promotions_analytics: PromotionsAnalyticsService,
  ) {}

  /**
   * Forward `promotionViewed` from the catalog banner's marquee-bar
   * stack to the analytics sink. Mode is fixed at `marquee-bar` here
   * because the catalog only renders the banner in that mode, but we
   * still forward the `mode` from the event so the sink keeps the
   * discrimination logic in one place.
   */
  onPromotionViewed(event: {
    promotion_id: string | number;
    mode: string;
  }): void {
    this.promotions_analytics.trackViewed(event.promotion_id, event.mode);
  }

  /**
   * The catalog banner does not emit `promotionIntent` (no tier ladder
   * and no `currentQuantity` input), but the output is bound in the
   * template so the shared stack can be swapped without a template
   * change later. Forwarding is a no-op-safe courtesy.
   */
  onPromotionIntent(event: {
    promotion_id: string | number;
    tier_index: number;
    quantity: number;
  }): void {
    this.promotions_analytics.trackIntent(
      event.promotion_id,
      event.tier_index,
      event.quantity,
    );
  }

  ngOnInit(): void {
    this.applyCatalogSettings(
      this.tenant_facade.getCurrentDomainConfig()?.customConfig?.ecommerce,
    );
    this.loadPublicCatalogSettings();

    // Load categories and brands
    this.loadCategories();
    this.loadBrands();

    // Banner de promociones activas (C.1). Independiente del catálogo:
    // corre en paralelo con `loadProducts()` y nunca lo bloquea.
    this.loadStorePromotions();

    // Handle search debounce
    this.search_subject
      .pipe(
        debounceTime(400),
        distinctUntilChanged(),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe(() => {
        // La búsqueda también queda en la URL (sin ensuciar el historial)
        // para que «atrás» desde un producto vuelva al mismo término.
        this.current_page.set(1);
        this.updateUrl({ replaceUrl: true });
      });

    // Handle route data and query params
    const routeData = this.route.snapshot.data;
    if (routeData['defaultFilters']) {
      const defaults = routeData['defaultFilters'];
      if (defaults.sort_by) this.sort_by.set(defaults.sort_by);
      if (defaults.has_discount !== undefined) {
        // We'll use a special flag for this if needed,
        // for now let's assume we pass it to loadProducts
      }
    }

    this.route.queryParams
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((params) => {
        this.all_categories_view.set(isAllCategoriesView(params));
        // Siempre actualizar search_term (vacío si no existe)
        this.search_term.set(params['search'] || '');

        const categoryParam =
          params['category_ids'] ||
          params['categories'] ||
          params['category'] ||
          params['category_id'];
        const brandParam =
          params['brand_ids'] ||
          params['brands'] ||
          params['brand'] ||
          params['brand_id'];
        this.selected_category_ids.set(this.parseIdsParam(categoryParam));
        this.selected_brand_ids.set(this.parseIdsParam(brandParam));
        this.min_price.set(this.parsePriceParam(params['min_price']));
        this.max_price.set(this.parsePriceParam(params['max_price']));
        // Orden y página también viven en la URL, así «atrás»
        // desde un producto vuelve a la misma página del catálogo.
        this.sort_by.set(this.parseSortParam(params['sort']) ?? this.defaultSort());
        this.current_page.set(this.parsePageParam(params['page']));
        this.loadProducts();
      });

    // Subscribe to authentication state
    this.auth_facade.isAuthenticated$
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((is_auth) => {
        this.is_authenticated = is_auth;
        if (is_auth) {
          // Load wishlist when user is authenticated
          this.wishlist_service.getWishlist().subscribe();
        } else {
          // Clear wishlist state when not authenticated
          this.wishlist_product_ids.set(new Set<number>());
        }
      });

    // Subscribe to wishlist changes
    this.wishlist_service.wishlist$
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((wishlist) => {
        this.wishlist_product_ids.set(
          new Set(wishlist?.items.map((item) => item.product_id) || []),
        );
      });
  }

  loadProducts(): void {
    this.is_loading.set(true);

    const routeData = this.route.snapshot.data;
    const defaults = routeData['defaultFilters'] || {};

    const query: CatalogQuery = {
      page: this.current_page(),
      limit: this.limit(),
      sort_by: this.sort_by(),
    };

    if (this.search_term()) query.search = this.search_term();
    if (this.selected_category_ids().length > 0)
      query.category_ids = this.selected_category_ids().join(',');
    if (this.selected_brand_ids().length > 0)
      query.brand_ids = this.selected_brand_ids().join(',');
    if (this.min_price() !== null) query.min_price = this.min_price()!;
    if (this.max_price() !== null) query.max_price = this.max_price()!;

    // Merge with default filters from route data
    if (defaults.has_discount) query.has_discount = true;
    if (defaults.created_after) query.created_after = defaults.created_after;

    this.catalog_service
      .getProducts(query)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (response) => {
          this.products.set(response.data);
          this.total_products.set(response.meta.total);
          this.total_pages.set(response.meta.total_pages);
          this.current_page.set(response.meta.page);
          this.applied_tokens.set(response.meta.applied_tokens ?? []);
          this.tokens_truncated.set(
            response.meta.tokens_truncated ?? false,
          );
          this.is_loading.set(false);
        },
        error: () => {
          this.is_loading.set(false);
        },
      });
  }

  private loadPublicCatalogSettings(): void {
    this.catalog_service
      .getPublicConfig()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (response) => {
          this.applyCatalogSettings(response.data?.ecommerce);
          this.loadProducts();
        },
        error: () => {
          this.loadProducts();
        },
      });
  }

  private applyCatalogSettings(ecommerce: any): void {
    const catalog = {
      ...DEFAULT_CATALOG_SETTINGS,
      ...(ecommerce?.catalog || {}),
    };
    const productsPerPage = Number(catalog.products_per_page || 12);

    this.catalog_settings.set({
      products_per_page: productsPerPage,
      show_out_of_stock: catalog.show_out_of_stock === true,
      show_variants: catalog.show_variants !== false,
      show_related_products: catalog.show_related_products === true,
      enable_filters: catalog.enable_filters === true,
      show_preparation_time: catalog.show_preparation_time === true,
    });
    this.shipping_badge_enabled.set(this.hasConfiguredShipping(ecommerce));
    this.limit.set(productsPerPage);
    this.menus_enabled.set(ecommerce?.home_sections?.menus?.enabled === true);

    if (catalog.enable_filters !== true) {
      this.show_filters.set(false);
    }
  }

  private hasConfiguredShipping(ecommerce: any): boolean {
    const shipping = ecommerce?.shipping || {};
    return (
      shipping.has_configured_shipping === true ||
      shipping.enabled === true ||
      shipping.shipping_enabled === true
    );
  }

  loadCategories(): void {
    this.catalog_service
      .getCategories()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (response) => {
          if (response.success) {
            this.categories.set(response.data);
          }
          this.categories_loading.set(false);
        },
        error: () => this.categories_loading.set(false),
      });
  }

  loadBrands(): void {
    this.catalog_service
      .getBrands()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (response) => {
          if (response.success) {
            this.brands.set(response.data);
          }
        },
      });
  }

  /**
   * Carga las promociones activas de la tienda para pintar el banner superior
   * del catálogo. Se ejecuta en paralelo con `loadProducts()` desde `ngOnInit`
   * para no sumar latencia. Si la API falla o devuelve vacío, el banner
   * simplemente no se renderiza (la condición está en el template).
   */
  loadStorePromotions(): void {
    this.catalog_service
      .getActivePromotions()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (response) => {
          if (response.success) {
            this.storePromotions.set(response.data ?? []);
          }
        },
        // On failure keep the banner hidden — never block the catalog.
        error: () => {
          this.storePromotions.set([]);
        },
      });
  }

  onSearchChange(): void {
    this.search_subject.next(this.search_term());
  }

  /** Tarjeta de la vista «Ver todo»: mismo destino que las del inicio. */
  async openCategory(category: Category): Promise<void> {
    await this.router.navigate(['/catalog'], { queryParams: { category: category.id } });
    // Misma ruta: el layout no sube la página. Después de navegar, para que la
    // memoria de scroll guarde primero la altura a la que vuelve «atrás».
    window.scrollTo({ top: 0, behavior: 'instant' });
    this.catalog_main()?.nativeElement.scrollTo({ top: 0, behavior: 'instant' });
  }

  scrollToProducts(): void {
    this.catalog_header()?.nativeElement.scrollIntoView({ block: 'start' });
  }

  goToMenus(): void {
    this.router.navigate(['/cartas']);
  }

  onCategoriesChange(category_ids: (string | number)[]): void {
    this.selected_category_ids.set(this.toNumberArray(category_ids));
    this.current_page.set(1);
    this.updateUrl();
    this.loadProducts();
  }

  onBrandsChange(brand_ids: (string | number)[]): void {
    this.selected_brand_ids.set(this.toNumberArray(brand_ids));
    this.current_page.set(1);
    this.updateUrl();
    this.loadProducts();
  }

  onSortChange(value?: string | number | null): void {
    if (typeof value === 'string') {
      this.sort_by.set(value as CatalogSortBy);
    }
    this.current_page.set(1);
    // `updateUrl` dispara `queryParams`, que recarga los productos.
    this.updateUrl();
  }

  onMinPriceChange(value: string | number | null): void {
    this.min_price.set(this.normalizePriceValue(value));
  }

  onMaxPriceChange(value: string | number | null): void {
    this.max_price.set(this.normalizePriceValue(value));
  }

  applyPriceFilter(): void {
    this.current_page.set(1);
    this.updateUrl();
    this.loadProducts();
  }

  clearFilters(): void {
    this.search_term.set('');
    this.selected_category_ids.set([]);
    this.selected_brand_ids.set([]);
    this.min_price.set(null);
    this.max_price.set(null);
    this.sort_by.set('newest');
    this.current_page.set(1);
    this.updateUrl();
    this.loadProducts();
  }

  toggleFilters(): void {
    this.show_filters.set(!this.show_filters());
  }

  goToPage(page: number): void {
    if (page >= 1 && page <= this.total_pages()) {
      this.current_page.set(page);
      // `updateUrl` dispara `queryParams`, que recarga los productos.
      this.updateUrl();
      window.scrollTo({ top: 0, behavior: 'smooth' });
    }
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
    // Handler para QuickViewModal - el modal ya agregó el producto al carrito
    // Este handler solo se usa para acciones post-adición (ej: cerrar modal, mostrar toast)
    this.quickViewOpen.set(false);
    // TODO: Show toast notification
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
    return this.wishlist_product_ids().has(product_id);
  }

  onQuickView(product: EcommerceProduct): void {
    this.selectedProductSlug.set(product.slug);
    this.quickViewOpen.set(true);
  }

  onShare(product: EcommerceProduct): void {
    this.shareProduct.set(product);
    this.shareModalOpen.set(true);
  }

  onShareModalClosed(): void {
    this.shareModalOpen.set(false);
    this.shareProduct.set(null);
  }

  private updateUrl(options: { replaceUrl?: boolean } = {}): void {
    const queryParams: Record<string, string | number | null> = {
      category: null,
      category_id: null,
      category_ids: null,
      categories: null,
      brand: null,
      brand_id: null,
      brand_ids: null,
      brands: null,
      min_price: null,
      max_price: null,
      search: null,
      sort: null,
      page: null,
    };
    if (this.selected_category_ids().length > 0)
      queryParams['category_ids'] = this.selected_category_ids().join(',');
    if (this.selected_brand_ids().length > 0)
      queryParams['brand_ids'] = this.selected_brand_ids().join(',');
    if (this.min_price() !== null) queryParams['min_price'] = this.min_price();
    if (this.max_price() !== null) queryParams['max_price'] = this.max_price();
    if (this.search_term()) queryParams['search'] = this.search_term();
    if (this.sort_by() !== this.defaultSort()) queryParams['sort'] = this.sort_by();
    if (this.current_page() > 1) queryParams['page'] = this.current_page();

    this.router.navigate([], {
      relativeTo: this.route,
      queryParams,
      queryParamsHandling: 'merge',
      replaceUrl: options.replaceUrl === true,
    });
  }

  /** Orden de la ruta (`defaultFilters.sort_by`, p. ej. ofertas) o «newest». */
  private defaultSort(): CatalogSortBy {
    return (
      this.parseSortParam(this.route.snapshot.data['defaultFilters']?.sort_by) ??
      'newest'
    );
  }

  private parseSortParam(value: unknown): CatalogSortBy | null {
    return CATALOG_SORT_VALUES.find((sort) => sort === value) ?? null;
  }

  private parsePageParam(value: unknown): number {
    const page = Number(value);
    return Number.isInteger(page) && page > 1 ? page : 1;
  }

  private parseIdsParam(value: unknown): number[] {
    if (!value) return [];

    const rawValue = Array.isArray(value) ? value.join(',') : String(value);
    return this.toNumberArray(rawValue.split(','));
  }

  private parsePriceParam(value: unknown): number | null {
    if (value === null || value === undefined || value === '') return null;
    return this.normalizePriceValue(String(value));
  }

  private normalizePriceValue(value: string | number | null): number | null {
    if (value === null || value === undefined || value === '') return null;

    const numericValue = Number(value);
    if (!Number.isFinite(numericValue) || numericValue < 0) return null;

    return numericValue;
  }

  private toNumberArray(values: (string | number)[]): number[] {
    return [
      ...new Set(
        values
          .map((value) => Number(value))
          .filter((value) => Number.isInteger(value) && value > 0),
      ),
    ];
  }

  private getSelectedLabels(
    options: MultiSelectorOption[],
    selectedIds: number[],
  ): string[] {
    return selectedIds.map((id) => {
      const option = options.find((item) => Number(item.value) === id);
      return option?.label || String(id);
    });
  }
}
