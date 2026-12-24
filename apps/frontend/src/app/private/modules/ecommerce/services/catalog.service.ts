import type { PlanQuote, PlanQuoteBody, PlanQuotePriceMode } from '../../../../shared/utils/plan-quote.util';
import { Injectable } from '@angular/core';
import { HttpClient, HttpHeaders, HttpParams } from '@angular/common/http';
import { Observable, of } from 'rxjs';
import { map, shareReplay, switchMap, tap } from 'rxjs/operators';
import { TenantFacade } from '../../../../core/store/tenant/tenant.facade';
import { environment } from '../../../../../environments/environment';
import { quickFiltersEnabled } from '../utils/quick-filters.util';
import { ImageSizes } from '../../../../shared/utils/image-sizes.util';

/**
 * Promotional descriptor returned by the catalog endpoints for product
 * cards. Mirrors backend `ActiveProductPromotion`. The card uses
 * `promotional_price` + `badge_label` for the visual discount; the real
 * discount is recomputed in backend at checkout.
 */
export interface ActiveProductPromotion {
  id: number;
  name: string;
  type: 'percentage' | 'fixed_amount';
  scope: 'product' | 'category';
  discount_percentage?: number;
  discount_amount?: number;
  promotional_price: number;
  badge_label: string;
  priority: number;
  /**
   * True when the promotion is a quantity-tiered rule. In this case there is
   * no instant single-unit discount (`promotional_price === unit price`), so
   * the card must show only the informative badge (e.g. "Desde 3 und:
   * descuento") without a struck-through / discounted price.
   */
  is_quantity_tiered?: boolean;
  /** Minimum discount preview across the tier ladder (informative only). */
  preview_min_discount?: number;
  /** Compra mínima para que el carrito aplique la promoción (null = sin mínimo). */
  min_purchase_amount?: number | null;
  /**
   * Ladder of quantity-tiered discount steps. Emitted by the backend (Phase
   * A.1) when the promotion is quantity-tiered (`is_quantity_tiered=true`).
   * Each entry defines the discount applied when `quantity` is between
   * `min_quantity` and `max_quantity` (inclusive lower, exclusive upper; null
   * `max_quantity` = open-ended). `value` is in the unit defined by `type`
   * (percentage points or fixed amount in cents).
   *
   * Used by `<app-promotion-stack mode="expanded-cards">` to render the
   * full tier ladder on the product detail page, so the buyer can see what
   * each step unlocks as they increase the quantity.
   */
  quantity_tiers?: Array<{
    min_quantity: number;
    max_quantity: number | null;
    type: 'percentage' | 'fixed_amount';
    value: number;
    sort_order: number;
  }>;
}

/**
 * Store-wide active auto promotion returned by the public
 * `GET /ecommerce/promotions/active` endpoint. The backend only returns
 * currently-active automatic promotions for the tenant resolved from the
 * public domain context, and `badge_label` arrives already formatted
 * (tiered: "Desde N und: -X% / -$Y"; flat: "-X% OFF" / "-$Y OFF"), so the
 * storefront renders it verbatim without recomputing anything.
 */
export interface ActiveStorePromotion {
  id: number;
  name: string;
  rule_type: string;
  scope: string;
  type: 'percentage' | 'fixed_amount';
  value: number;
  badge_label: string;
  min_purchase_amount: number | null;
  /**
   * Frase lista para pintar con beneficio + alcance ("20% OFF en toda tu
   * compra", "Desde 3 und: -10% en este producto"). La compone el backend
   * (`EcommercePromotionsService.buildPromotionTypeLabel`) y está
   * garantizada no vacía; el banner del catálogo la usa verbatim con
   * fallback a `badge_label` para payloads que aún no la traigan.
   */
  promotion_type_label?: string;
  /**
   * Optional quantity-tier ladder. Mirrors the same shape used by
   * `ActiveProductPromotion.quantity_tiers` and lets the storefront render
   * the `<app-promotion-stack mode="expanded-cards">` ladder for store-wide
   * automatic promotions when the public endpoint decides to expose them.
   */
  quantity_tiers?: Array<{
    min_quantity: number;
    max_quantity: number | null;
    type: 'percentage' | 'fixed_amount';
    value: number;
    sort_order: number;
  }>;
}

/**
 * Una presentación de venta ofrecida al comprador (`price_tiers.kind='sale_unit'`):
 * "Bulto 50kg", "Rollo 100m", "Kilo suelto".
 *
 * REGLA DE DINERO (no negociable): `price` es el precio del PAQUETE COMPLETO,
 * ya resuelto por el backend en la MISMA base que `final_price` (con impuesto
 * incluido). La cantidad de una línea cuenta PAQUETES, de modo que el total es
 * `price * quantity`. NUNCA se multiplica dinero por `units_per_package`: el
 * packSize solo sirve para stock, peso de envío y el texto informativo
 * ("= 100 u."). Multiplicarlo por el precio inflaría el cobro por el tamaño
 * del empaque, que es exactamente el bug que este contrato previene.
 */
export interface SaleUnitOption {
  /**
   * `null` es la UNIDAD SUELTA del producto: la línea sin tarifa, cobrada al
   * precio base. Es una opción de pleno derecho —el backend la publica de
   * primera, igual que el POS abre su menú con "Default (sin tarifa)"— y se usa
   * como clave de selección igual que cualquier otro chip. Enviar `null` al
   * carrito es exactamente omitir `price_tier_id`.
   */
  price_tier_id: number | null;
  /** Etiqueta lista para pintar, p.ej. "Bulto 50kg" o "Unidad". */
  name: string;
  /** packSize efectivo: el backend ya aplicó la cascada override ?? tier ?? 1. */
  units_per_package: number | null;
  /** Precio del PAQUETE entero (ver regla de dinero arriba). */
  price: number;
  compare_at_price: number | null;
  /** Paquetes disponibles. `null` = el producto no rastrea inventario. */
  available_packages: number | null;
  is_default: boolean;
  is_available: boolean;
}

export interface EcommerceProduct {
  id: number;
  name: string;
  slug: string;
  description: string | null;
  base_price: number;
  sale_price?: number;
  is_on_sale?: boolean;
  is_featured?: boolean;
  active_promotion?: ActiveProductPromotion | null;
  sku: string | null;
  stock_quantity: number | null;
  track_inventory?: boolean;
  available_stock: number | null;
  /** QUI-1363: la tienda permite sobreventa; no se muestra nada de existencias. */
  stock_hidden?: boolean;
  is_available: boolean;
  final_price: number;
  /** Tax-inclusive regular price from the same server resolver as final_price. */
  regular_final_price?: number;
  image_url: string | null;
  image_url_sizes?: ImageSizes | null;
  /** Miniatura; puede no existir: mostrarla con `AppImageDirective`. */
  thumbnail_url?: string | null;
  weight?: number | null;
  pricing_type?: 'unit' | 'weight';
  product_type?: 'physical' | 'service';
  service_duration_minutes?: number | null;
  /** Unit the duration is shown in; null/absent reads as 'minute'. */
  service_duration_unit?: 'minute' | 'hour' | 'day' | null;
  /** HH:mm the customer is told to arrive on day-long services (QUI-1090 F8). */
  service_arrival_time?: string | null;
  /** `station_rate` prices by station and start time (public quote); null otherwise. */
  rental_pricing_mode?: 'fixed_price' | 'station_rate' | null;
  /**
   * Minutos de preparación del producto. `null`/ausente cuando no aplica.
   * Los consumidores solo lo pintan con el flag `show_preparation_time`
   * encendido y valor mayor a cero.
   */
  preparation_time_minutes?: number | null;
  service_modality?: 'in_person' | 'virtual' | 'hybrid' | null;
  requires_booking?: boolean;
  /** QUI-1060 F2: plan de varios días; se consulta desde su ficha. */
  is_plan?: boolean;
  /** Plan departures: `fixed` = only events, `on_demand` = free date, `both`. */
  plan_departure_mode?: 'on_demand' | 'fixed' | 'both' | null;
  requires_station?: boolean;
  booking_mode?: 'provider_required' | 'free_booking' | 'hybrid';
  /** Ticket B: seats of a booking without a professional (null = no limit). */
  booking_slot_capacity?: number | null;
  /** QUI-1090 (P1-1): fields of the «booked by date» rule. */
  service_pricing_type?: string | null;
  plan_duration_days?: number | null;
  brand: { id: number; name: string } | null;
  categories: { id: number; name: string; slug: string }[];
  variant_count?: number;
  variants?: ProductVariantDetail[];
  /**
   * Menu (carta) availability for restaurant dishes. A product NOT tied to a
   * menu schedule arrives with `is_available_now: true`. Optional for
   * robustness against an older backend / cached payload — consumers MUST
   * treat `undefined` as available and gate only on an explicit `=== false`.
   */
  is_available_now?: boolean;
  next_available?: MenuNextAvailable | null;
  /**
   * Escala en la que se publica el precio cuando el producto se mide en una
   * unidad fina: `label` viene listo para pintar ("por m"). `null` = precio por
   * unidad, que es el catálogo histórico.
   */
  price_unit?: {
    quantity: number;
    stock_unit_code: string | null;
    reference_unit_code: string | null;
    label: string;
  } | null;
  /**
   * Presentación de venta por defecto del producto. El backend YA la devuelve
   * hoy; simplemente no estaba declarada, así que los consumidores la leían
   * como `any` o la ignoraban. Declararla es puro saneo de contrato.
   */
  sale_unit?: {
    price_tier_id: number;
    name: string;
    units_per_package: number | null;
  } | null;
  /**
   * Nº de presentaciones ofrecidas (LISTADO). `> 1` significa que el comprador
   * debe ELEGIR, así que la card no puede añadir a ciegas: manda al detalle.
   * Mismo criterio que `variant_count`.
   */
  sale_unit_count?: number;
  /**
   * Precio de la presentación más barata, para pintar el "desde $X" en la card
   * cuando hay varias (LISTADO). `final_price` sigue siendo el de la
   * presentación por defecto.
   */
  price_from?: number | null;
  /**
   * Precio de la UNIDAD SUELTA (la opción sin tarifa). `null`/ausente cuando el
   * producto no la ofrece o el selector está apagado, y en ese caso el precio
   * de una línea sin tarifa vuelve a ser `final_price`.
   *
   * Existe porque el LISTADO no publica `available_sale_units` y el carrito
   * invitado necesita cotizar una línea sin presentación sin pedir el detalle.
   */
  loose_unit_price?: number | null;
  /**
   * Stock expresado en unidades MÍNIMAS. Se separa porque, con multi-tarifa,
   * `available_stock` pasa a estar en PAQUETES de la presentación por defecto:
   * mezclar ambas escalas en un mismo campo produce agotados fantasma.
   */
  available_stock_units?: number;
}

export interface ProductVariantDetail {
  id: number;
  name: string;
  sku: string;
  price_override: number | null;
  effective_base_price: number;
  final_price: number;
  regular_final_price?: number;
  stock_quantity: number;
  available_stock: number | null;
  is_available: boolean;
  track_inventory_override?: boolean | null;
  effective_track_inventory: boolean;
  attributes: any;
  image_url: string | null;
  image_url_sizes?: ImageSizes | null;
  is_on_sale: boolean;
  sale_price: number | null;
  service_duration_minutes?: number | null;
  service_duration_unit?: 'minute' | 'hour' | 'day' | null;
  /** Variant override of the pricing type (null = inherits the product's): decides plan / not plan. */
  service_pricing_type?: string | null;
}

/** QUI-1060 F2: ficha pública de un plan de varios días (sin datos internos). */
export interface PublicServicePlan {
  product_id: number;
  duration_days: number;
  duration_nights: number | null;
  departure_mode: 'fixed' | 'on_demand' | 'both';
  min_pax: number | null;
  max_pax: number | null;
  includes: string | null;
  excludes: string | null;
  recommendations: string | null;
  /** Legacy: the server returns `[]` (tiers no longer exist). */
  pax_prices: { min_pax: number; max_pax: number; price: number }[];
  /** `per_person` = price × people; `per_group` = one price for the whole group. */
  price_mode: PlanQuotePriceMode;
  /** Price of the package (per person or per group, by `price_mode`), sale price included. */
  base_price: number | null;
  /** `base_price` with the product taxes: what checkout charges. Older servers omit it. */
  final_price?: number | null;
  is_multi_day: boolean;
  duration_minutes: number | null;
  duration_unit: 'minute' | 'hour' | 'day' | null;
  departures: {
    id?: number;
    departure_date: string;
    departure_time?: string | null;
    seats_available: number;
    price: number | null;
    /** `price` with the product taxes; null without a special price. */
    final_price?: number | null;
  }[];
  itinerary: {
    day_number: number;
    date: string | null;
    activities: { start_time: string | null; title: string; description: string | null }[];
  }[];
}

export interface ProductDetail extends EcommerceProduct {
  images: { id: number; image_url: string; image_url_sizes?: ImageSizes | null; is_main: boolean }[];
  variants: ProductVariantDetail[];
  reviews: {
    id: number;
    rating: number;
    comment: string;
    created_at: string;
    user_name: string;
  }[];
  avg_rating: number;
  review_count: number;
  booking_mode?: 'provider_required' | 'free_booking' | 'hybrid';
  /** Ticket B: seats of a booking without a professional (null = no limit). */
  booking_slot_capacity?: number | null;
  /** QUI-1060 F2: duración del plan (precio por grupo, eventos, itinerario). */
  plan_duration_days?: number | null;
  plan_duration_nights?: number | null;
  /**
   * Presentaciones de venta ofrecidas en el detalle. `[]` o un solo elemento
   * significa que NO hay nada que elegir y el selector no debe renderizarse
   * (evita añadir una decisión al comprador donde no existe alternativa).
   */
  available_sale_units?: SaleUnitOption[];
}

export interface Category {
  id: number;
  name: string;
  slug: string;
  description: string | null;
  image_url: string | null;
  image_url_sizes?: ImageSizes | null;
  is_featured?: boolean;
  /** Solo con `mark_products`: tiene productos visibles en la tienda. */
  has_products?: boolean;
}

export interface Brand {
  id: number;
  name: string;
  slug?: string;
  logo_url: string | null;
  logo_url_sizes?: ImageSizes | null;
  is_featured?: boolean;
}

export interface CatalogQuery {
  search?: string;
  ids?: string;
  category_id?: number;
  category_ids?: string;
  brand_id?: number;
  brand_ids?: string;
  min_price?: number;
  max_price?: number;
  sort_by?:
    | 'name'
    | 'price_asc'
    | 'price_desc'
    | 'newest'
    | 'oldest'
    | 'best_selling';
  page?: number;
  limit?: number;
  created_after?: string;
  has_discount?: boolean;
  is_featured?: boolean;
  fill?: boolean;
  product_type?: 'physical' | 'service';
  /** Cuando es true, incluye variantes con precio final resuelto por el servidor. */
  include_variants?: boolean;
}

export interface PaginatedResponse<T> {
  success: boolean;
  data: T[];
  meta: {
    total: number;
    page: number;
    limit: number;
    total_pages: number;
    // D.3 (F-077): tokens aplicados por el rank público (tope 4) + señal de
    // truncado para el hint UI. Opcionales: otros endpoints no los emiten.
    applied_tokens?: string[];
    tokens_truncated?: boolean;
  };
}

/**
 * Restaurant menus (cartas) public payload. Mirrors backend
 * `CatalogService.getPublicMenus`. Cartas are independent from the general
 * catalog: each level (menu/section/item) carries `is_available_now` +
 * `next_available` so the storefront can either hide off-schedule dishes or
 * show a "Disponible a las HH:mm" badge per the store setting.
 */
export interface MenuAvailabilityWindow {
  id: number;
  day_of_week: number;
  start_time: string;
  end_time: string;
  is_active_now: boolean;
}

export interface MenuNextAvailable {
  day_of_week: number;
  start_time: string;
}

/**
 * Formats a `MenuNextAvailable` into a short label like "Vie 08:00" (día
 * abreviado + hora), or "pronto" when null. Shared by the product card,
 * product detail, and quick-view so the off-schedule badge reads identically
 * to the menus showcase `formatNext`.
 */
export function formatMenuNextAvailable(next: MenuNextAvailable | null): string {
  if (!next) return 'pronto';
  const days = ['Dom', 'Lun', 'Mar', 'Mié', 'Jue', 'Vie', 'Sáb'];
  const day = days[next.day_of_week] ?? '';
  return `${day} ${next.start_time}`.trim();
}

export interface MenuItemProduct {
  id: number;
  name: string;
  slug: string;
  base_price: number;
  /**
   * Precio final con impuesto, resuelto por el backend (contrato
   * feat/global-final-prices). Opcional hasta que el endpoint de cartas lo
   * publique; los consumidores usan `??` fallback a sale/base.
   */
  final_price?: number | null;
  regular_final_price?: number | null;
  sale_price: number | null;
  is_on_sale: boolean;
  is_combo: boolean;
  /** True when the product has sellable variants; the cart rejects a
   * variant product without `product_variant_id`, so the carta must route
   * these to the detail page ("Ver opciones") instead of adding directly. */
  has_variants: boolean;
  variant_count: number;
  image_url: string | null;
  image_url_sizes?: ImageSizes | null;
}

export interface MenuItem {
  id: number;
  product_id: number;
  sort_order: number;
  is_available_now: boolean;
  /** F1/F2/F3 — Plato "agotado" (visible pero NO comprable). El backend lo
   * deriva de `!products.is_sellable` y lo expone en el payload público de
   * cartas. Cuando es `true`, el card se muestra con estilo off, badge
   * "Agotado" (prioridad sobre el badge de horario) y sin botón quick-add. */
  is_sold_out?: boolean;
  next_available: MenuNextAvailable | null;
  product: MenuItemProduct | null;
}

export interface MenuSection {
  id: number;
  name: string;
  sort_order: number;
  is_available_now: boolean;
  next_available: MenuNextAvailable | null;
  availability_windows: MenuAvailabilityWindow[];
  items: MenuItem[];
}

export interface PublicMenu {
  id: number;
  name: string;
  is_active: boolean;
  is_available_now: boolean;
  next_available: MenuNextAvailable | null;
  availability_windows: MenuAvailabilityWindow[];
  sections: MenuSection[];
}

export interface PublicMenusResponse {
  store_timezone: string;
  now: { day_of_week: number; minutes: number };
  menus: PublicMenu[];
}

type CategoriesResponse = { success: boolean; data: Category[] };

interface SharedRequest {
  expires_at: number;
  response$: Observable<unknown>;
}

/** Lo que tarda en armarse una página; pasado esto se vuelve a consultar. */
const SAME_LOAD_WINDOW_MS = 5000;

@Injectable({
  providedIn: 'root',
})
export class CatalogService {
  private readonly shared_requests = new Map<string, SharedRequest>();
  private api_url = `${environment.apiUrl}/ecommerce/catalog`;
  private promotions_api_url = `${environment.apiUrl}/ecommerce/promotions`;

  constructor(
    private http: HttpClient,
    private domain_service: TenantFacade,
  ) {}

  private getHeaders(): HttpHeaders {
    const domainConfig = this.domain_service.getCurrentDomainConfig();
    const storeId = domainConfig?.store_id;
    return new HttpHeaders({
      'x-store-id': storeId?.toString() || '',
    });
  }

  getProducts(
    query: CatalogQuery = {},
  ): Observable<PaginatedResponse<EcommerceProduct>> {
    let params = new HttpParams();

    // D.3 (F-024, ERR-16): clamp 200 client-side — el backend responde 400
    // sobre 200 chars y el tipeo jamás debe dispararlo. Punto único: cubre
    // autocomplete, página de catálogo y todos los llamadores.
    if (query.search) params = params.set('search', query.search.slice(0, 200));
    if (query.ids) params = params.set('ids', query.ids);
    if (query.category_id)
      params = params.set('category_id', query.category_id.toString());
    if (query.category_ids)
      params = params.set('category_ids', query.category_ids);
    if (query.brand_id)
      params = params.set('brand_id', query.brand_id.toString());
    if (query.brand_ids) params = params.set('brand_ids', query.brand_ids);
    if (query.min_price)
      params = params.set('min_price', query.min_price.toString());
    if (query.max_price)
      params = params.set('max_price', query.max_price.toString());
    if (query.sort_by) params = params.set('sort_by', query.sort_by);
    if (query.page) params = params.set('page', query.page.toString());
    if (query.limit) params = params.set('limit', query.limit.toString());
    if (query.created_after)
      params = params.set('created_after', query.created_after);
    if (query.has_discount !== undefined)
      params = params.set('has_discount', query.has_discount.toString());
    if (query.is_featured !== undefined)
      params = params.set('is_featured', query.is_featured.toString());
    if (query.fill !== undefined) {
      params = params.set('fill', query.fill.toString());
    }
    if (query.product_type)
      params = params.set('product_type', query.product_type);
    if (query.include_variants)
      params = params.set('include_variants', 'true');

    return this.http.get<PaginatedResponse<EcommerceProduct>>(this.api_url, {
      headers: this.getHeaders(),
      params,
    });
  }

  getProductBySlug(
    slug: string,
  ): Observable<{ success: boolean; data: ProductDetail }> {
    return this.http.get<{ success: boolean; data: ProductDetail }>(
      `${this.api_url}/${slug}`,
      {
        headers: this.getHeaders(),
      },
    );
  }

  /** QUI-1060 F2: ficha pública del plan de la tienda del dominio. */
  getServicePlan(productId: number): Observable<PublicServicePlan | null> {
    return this.http
      .get<{ success: boolean; data: PublicServicePlan }>(`${this.api_url}/plans/${productId}`, {
        headers: this.getHeaders(),
      })
      .pipe(map((res) => res?.data ?? null));
  }

  /** Server quote of a plan for a group (and date/event); the only source of the price. */
  quotePlan(productId: number, body: PlanQuoteBody): Observable<PlanQuote> {
    return this.http
      .post<{ success: boolean; data: PlanQuote }>(`${this.api_url}/plans/${productId}/quote`, body, {
        headers: this.getHeaders(),
      })
      .pipe(map((res) => res?.data ?? (res as unknown as PlanQuote)));
  }

  /**
   * `with_products` (QUI-1292, filtros rápidos): solo las categorías con
   * productos visibles en la tienda en línea.
   *
   * Con los filtros rápidos encendidos el inicio necesita las dos listas: se
   * pide una sola vez con todas marcadas y aquí se separan.
   */
  getCategories(
    options: { with_products?: boolean } = {},
  ): Observable<CategoriesResponse> {
    const customConfig = this.domain_service.getCurrentDomainConfig()?.customConfig;
    if (!quickFiltersEnabled(customConfig)) return this.fetchCategories(options);

    return this.shareOnce('categories', () =>
      this.fetchCategories({ mark_products: true }),
    ).pipe(
      switchMap((response) => {
        if (!options.with_products) return of(response);
        const all = response?.data ?? [];
        // Una API anterior no marca las categorías: se le pide la lista corta.
        if (all.some((category) => category.has_products === undefined)) {
          return this.fetchCategories(options);
        }
        return of({
          ...response,
          data: all.filter((category) => category.has_products),
        });
      }),
    );
  }

  private fetchCategories(options: {
    with_products?: boolean;
    mark_products?: boolean;
  }): Observable<CategoriesResponse> {
    let params = new HttpParams();
    if (options.with_products) params = params.set('with_products', 'true');
    if (options.mark_products) params = params.set('mark_products', 'true');
    return this.http.get<CategoriesResponse>(`${this.api_url}/categories`, {
      headers: this.getHeaders(),
      params,
    });
  }

  getBrands(): Observable<{ success: boolean; data: Brand[] }> {
    return this.http.get<{ success: boolean; data: Brand[] }>(
      `${this.api_url}/brands`,
      {
        headers: this.getHeaders(),
      },
    );
  }

  getPublicConfig(): Observable<{ success: boolean; data: any }> {
    // El marco de la tienda y la página la necesitan al mismo tiempo.
    return this.shareOnce('public-config', () =>
      this.http.get<{ success: boolean; data: any }>(
        `${this.api_url}/config/public`,
        {
          headers: this.getHeaders(),
        },
      ),
    );
  }

  /**
   * Varias piezas de una misma carga piden lo mismo: comparten la respuesta
   * mientras viaja y unos segundos más. No es un caché del catálogo: al navegar
   * o recargar se consulta de nuevo. Un error no se recuerda.
   */
  private shareOnce<T>(name: string, fetch: () => Observable<T>): Observable<T> {
    const storeId = this.domain_service.getCurrentDomainConfig()?.store_id;
    const key = `${name}:${storeId ?? ''}`;
    const current = this.shared_requests.get(key);
    if (current && Date.now() < current.expires_at) {
      return current.response$ as Observable<T>;
    }
    const entry: SharedRequest = {
      expires_at: Number.POSITIVE_INFINITY,
      response$: fetch().pipe(
        tap({
          next: () => (entry.expires_at = Date.now() + SAME_LOAD_WINDOW_MS),
          error: () => (entry.expires_at = 0),
        }),
        shareReplay({ bufferSize: 1, refCount: false }),
      ),
    };
    this.shared_requests.set(key, entry);
    return entry.response$ as Observable<T>;
  }

  /**
   * Store-wide active auto promotions for the public storefront. Isolated by
   * the resolved public domain (tenant) via `x-store-id`. Returns an empty
   * list when there are no active automatic promotions; the home only renders
   * the "Promociones activas" section when its `home_sections.promotions`
   * toggle is enabled AND the list is non-empty.
   */
  getActivePromotions(): Observable<{
    success: boolean;
    data: ActiveStorePromotion[];
  }> {
    return this.http.get<{ success: boolean; data: ActiveStorePromotion[] }>(
      `${this.promotions_api_url}/active`,
      {
        headers: this.getHeaders(),
      },
    );
  }

  /**
   * Restaurant menus (cartas) with per-level availability. Returns empty
   * `menus` when the store is not a restaurant; the storefront only renders
   * the section when the `home_sections.menus` toggle is enabled.
   */
  getMenus(): Observable<{ success: boolean; data: PublicMenusResponse }> {
    return this.http.get<{ success: boolean; data: PublicMenusResponse }>(
      `${this.api_url}/menus`,
      {
        headers: this.getHeaders(),
      },
    );
  }
}
