import { DestroyRef, Injectable, inject, signal } from '@angular/core';
import { HttpClient, HttpHeaders } from '@angular/common/http';
import { Observable, Subject, of } from 'rxjs';
import { catchError, tap } from 'rxjs/operators';
import { takeUntilDestroyed, toObservable } from '@angular/core/rxjs-interop';
import { TenantFacade } from '../../../../core/store/tenant/tenant.facade';
import {
  CatalogService,
  EcommerceProduct,
  SaleUnitOption,
} from './catalog.service';
import { cartLineKey } from '../utils/cart-line-key.util';
import { CartOptionSelection } from './ecommerce-product-options.service';
import { optionUnitDelta } from '../../../../shared/utils/option-pricing.util';
import { TableContextService } from './table-context.service';
import { environment } from '../../../../../environments/environment';
import { AuthFacade } from '../../../../core/store/auth/auth.facade';
import { CurrencyFormatService } from '../../../../shared/pipes/currency/currency.pipe';
import { PriceResolverService } from '../../../../shared/services/pricing';
import { StoreAvailabilityService } from '../../../../core/services/store-availability.service';
import { ToastService } from '../../../../shared/components/toast/toast.service';
import { parseApiError } from '../../../../core/utils/parse-api-error';
import { forgetGuestContact } from '../utils/guest-contact-memory.util';
import { ImageSizes } from '../../../../shared/utils/image-sizes.util';

export interface CartItem {
  id: number;
  product_id: number;
  product_variant_id: number | null;
  quantity: number;
  unit_price: number;
  total_price: number;
  /**
   * Identidad de la línea: producto, variante, tarifa y adiciones (ver
   * `cartLineKey`).
   *
   * Es lo que la UI debe usar en `@for (... ; track ...)` y para marcar qué
   * línea está ocupada. `id` NO sirve: en el carrito invitado vale
   * `product_id`, así que dos presentaciones del mismo producto colisionan y
   * Angular lanza NG0955 ("duplicate keys") además de repintar la fila
   * equivocada.
   *
   * Opcional en el tipo por compatibilidad con cualquier payload construido
   * fuera del servicio; `CartService` SIEMPRE lo rellena vía `normalizeCart`.
   */
  line_key?: string;
  /** Nota del cliente para esta línea (máx. 200). NO forma parte de `line_key`. */
  notes?: string | null;
  /**
   * QUI-1227: suma de tasas de impuesto del producto (0.19 = 19 %). Solo
   * informativa: alimenta «Impuestos incluidos» del detalle del carrito
   * cuando la tienda lo activa. Ausente ⇒ sin dato (se trata como 0).
   */
  tax_rate?: number;
  /**
   * Adiciones elegidas (solo visual + `option_ids` del checkout). El precio
   * unitario ya incluye el delta; el servidor lo recalcula al cobrar.
   */
  options?: CartOptionSelection | null;
  // Bug 8: presentación comercial (Caja 12und, Bulto 50kg). Presente
  // cuando el producto tiene has_multiple_price_tiers y el cliente eligió
  // una tier de tipo 'sale_unit'. El render del cart muestra label +
  // cantidad incluida + precio de la presentación, no "1 × precio base".
  price_tier?: {
    id: number;
    label: string;
    units_per_package: number;
    presentation_price: number;
  } | null;
  product: {
    name: string;
    slug: string;
    sku: string;
    image_url: string | null;
    image_url_sizes?: ImageSizes | null;
    thumbnail_url?: string | null;
    final_price: number;
    weight?: number;
    product_type?: 'physical' | 'service';
    requires_booking?: boolean;
    service_duration_minutes?: number;
    /** Unit the duration is shown in; absent reads as 'minute'. */
    service_duration_unit?: 'minute' | 'hour' | 'day' | null;
    service_arrival_time?: string | null;
    booking_mode?: 'provider_required' | 'free_booking' | 'hybrid' | null;
    /** Ticket B: seats of a booking without a professional (null = no limit). */
    booking_slot_capacity?: number | null;
    /** QUI-1090 (P1-1): fields of the «booked by date» rule (`isDateOnlyBookingService`). */
    requires_station?: boolean;
    service_pricing_type?: string | null;
    plan_duration_days?: number | null;
    /** Server plan flag and departure mode (`fixed` = only events), read by the checkout. */
    is_plan?: boolean;
    plan_departure_mode?: 'on_demand' | 'fixed' | 'both' | null;
    /** `station_rate` is priced by the booked slot's quote (S18), not by the cart price. */
    rental_pricing_mode?: 'fixed_price' | 'station_rate' | null;
  };
  variant: {
    name: string;
    sku: string;
    attributes: any;
    /** Variant override of the pricing type; decides plan / not plan with the product (`isBookedPlan`). */
    service_pricing_type?: string | null;
  } | null;
}

export interface AppliedPromotion {
  promotion_id: number;
  name: string;
  discount_amount: number;
  /**
   * Discount type of the applied promotion. Optional because the current cart
   * summary endpoint only surfaces `{ promotion_id, name, discount_amount }`.
   * When the backend forwards it, the UI shows a precise type badge; otherwise
   * it falls back to a generic "Promoción" badge.
   */
  type?: 'percentage' | 'fixed_amount';
  scope?: 'order' | 'product' | 'category';
  /**
   * Backend-defined promotion priority that determined this promo as the
   * winner. With the winner-takes-all engine, an order has at most one
   * applied promotion; this field is for the operator audit trail.
   */
  priority?: number;
  /**
   * `product_id`s that actually unlocked the discount under
   * `quantity_grouping='per_product'`. Empty array for `cart_total` (legacy)
   * promos — the frontend uses this to render "en: Producto X, Producto Y"
   * next to the applied promotion name and avoid mixing references when
   * the cart has multiple SKUs sharing the same promo.
   *
   * Optional for back-compat with older backend versions that predate the
   * Phase 2d per_product grouping rollout.
   */
  target_product_ids?: number[];
  /**
   * Etiquetas de los productos o categorías a los que se aplicó el descuento.
   * Vacío para `scope: 'order'` (todo el carrito). El backend lo calcula desde
   * `applicable_item_ids` del engine.
   *
   * QUI-515: se CONSERVA junto a `target_product_ids`, no lo reemplaza. Los dos
   * responden preguntas distintas: `target_product_ids` dice qué SKU desbloqueó
   * una promo `per_product`, y este campo dice a qué líneas se aplicó el
   * descuento. Para una promo `cart_total` de scope producto/categoría el
   * primero viene vacío y este es el único que puede decirle al cliente sobre
   * qué se le aplicó el descuento.
   */
  applicable_descriptions?: Array<{
    label: string;
    kind: 'product' | 'category';
  }>;
}

/**
 * Progress toward the next tier of a `quantity_tiered` promotion, surfaced by
 * `POST /ecommerce/cart/summary`. `benefit_value` is RAW (unformatted); the
 * presentational component (`app-cart-promotions`) formats it. Mirrors the POS
 * tier-progress nudge for POS↔ecommerce parity.
 */
export interface CartTierProgress {
  promotion_id: number;
  name: string;
  remaining_quantity: number;
  benefit_type: 'percentage' | 'fixed_amount';
  benefit_value: number;
  /**
   * `product_id` of the cart line(s) closest to qualifying for the next
   * tier. Populated when the promotion uses `quantity_grouping='per_product'`
   * (so the customer knows exactly which SKU needs more units); null for
   * `cart_total` (the scope crosses products — the banner says "Agrega N
   * und más" without naming a single SKU).
   *
   * Optional for back-compat with older backend versions.
   */
  target_product_id?: number | null;
}

/**
 * Promotional payload returned by the stateless `POST /ecommerce/cart/summary`
 * endpoint (used for both guest and authenticated carts).
 */
export interface CartSummaryData {
  promotion_discount?: number;
  promotional_subtotal?: number;
  applied_promotions?: AppliedPromotion[];
  tier_progress?: CartTierProgress[];
  per_product_tier_ladder?: Array<{
    promotion_id: number;
    target_product_id: number;
    tiers: Array<{
      min_quantity: number;
      max_quantity: number | null;
      type: 'percentage' | 'fixed_amount';
      value: number;
      sort_order: number;
    }>;
    current_tier_index: number | null;
  }>;
  /**
   * CP-ECOM-PROMO-UX-001 convergence-R5: same degraded-state signal as
   * `Cart.promotions_load_state`. Surfaced here so the cart enrichment
   * path can propagate it without re-deriving the failure shape.
   */
  promotions_load_state?: 'ok' | 'degraded';
}

export interface Cart {
  id: number;
  currency: string;
  subtotal: number;
  item_count: number;
  items: CartItem[];
  /** Total promotional discount applied to the cart (0 when none). */
  promotion_discount?: number;
  /** Subtotal after applying promotional discounts. */
  promotional_subtotal?: number;
  /** Per-promotion breakdown of the applied discounts. */
  applied_promotions?: AppliedPromotion[];
  /**
   * Progress toward the next tier of active `quantity_tiered` promotions.
   * Powers the "next tier" nudge shown in cart dropdown / page / checkout.
   */
  tier_progress?: CartTierProgress[];
  /**
   * Per-product tier ladder for `quantity_tiered` promotions that target a
   * specific product (`quantity_grouping='per_product'`). Surfaces the full
   * tier breakdown so the UI can render progress and next-tier nudges that
   * name the SKU the customer needs to add. Optional for back-compat with
   * older backend versions that predate the Phase A.2 ladder payload.
   */
  per_product_tier_ladder?: Array<{
    promotion_id: number;
    target_product_id: number;
    tiers: Array<{
      min_quantity: number;
      max_quantity: number | null;
      type: 'percentage' | 'fixed_amount';
      value: number;
      sort_order: number;
    }>;
    current_tier_index: number | null;
  }>;
  /**
   * CP-ECOM-PROMO-UX-001 convergence-R5: visibility of the promotions load.
   * `ok` (default) means the backend built the summary successfully;
   * `degraded` means every retry exhausted and the customer is looking at
   * the cart without the automatic promo discount. Surfaced as a yellow
   * banner by `<app-cart-promotions>` so the failure is no longer silent.
   */
  promotions_load_state?: 'ok' | 'degraded';
  /**
   * QUI-795: última modificación del carrito del backend (ISO). Con
   * `cart_expiration_hours` marca cuándo vence el carrito con sesión. Opcional
   * porque el carrito invitado lo guarda en localStorage, no aquí.
   */
  updated_at?: string | null;
}

/**
 * Línea del carrito invitado en localStorage — **esquema v2**.
 *
 * Los campos de presentación de venta (multitarifa) se añaden TODOS como
 * opcionales a propósito: así un registro v1 escrito por una pestaña vieja
 * ES un v2 válido, y no hace falta ni versionar la clave de storage ni
 * escribir un migrador. Un migrador que "limpiara" lo desconocido vaciaría
 * carritos vivos de compradores reales por un cambio puramente aditivo, que
 * es exactamente el riesgo que este diseño elimina.
 *
 * REGLA DE DINERO: `sale_unit_price` es el precio del PAQUETE ENTERO
 * (impuesto incluido, resuelto por el backend) y `quantity` cuenta PAQUETES.
 * `sale_unit_units_per_package` NUNCA multiplica dinero: sólo sirve para el
 * texto informativo "= 100 u.", el stock y el peso de envío.
 */
interface LocalCartItem {
  product_id: number;
  product_variant_id?: number;
  quantity: number;
  /** Nota del cliente para la línea (máx. 200). No entra en `cartLineKey`. */
  notes?: string | null;
  // Cached variant info for display
  variant_name?: string;
  variant_sku?: string;
  variant_price?: number;
  /** Adiciones elegidas; sus ids entran en `cartLineKey`. */
  options?: CartOptionSelection;
  // ── v2: presentación de venta elegida (price_tiers.kind='sale_unit') ──
  /** `price_tiers.id` de la presentación elegida. */
  price_tier_id?: number;
  /** Etiqueta de la presentación ("Rollo 20 m"), para pintar sin re-consultar. */
  sale_unit_name?: string;
  /** packSize efectivo. Sólo informativo/stock — jamás multiplica dinero. */
  sale_unit_units_per_package?: number;
  /** Precio del PAQUETE ENTERO. */
  sale_unit_price?: number;
}

/** QUI-1406: the guest's cart that is being paid with Addi. */
const ADDI_CART_KEY = 'vendix_addi_cart';

interface StoredLocalCart {
  items: LocalCartItem[];
  updated_at: string;
}

/**
 * Opciones de `addProduct` / `addToCart`.
 *
 * Existe porque la firma posicional original (`id, qty, variantId,
 * variantInfo`) no tenía hueco para la tarifa, y un quinto posicional
 * (`addProduct(id, q, undefined, undefined, tier)`) es ilegible en el punto
 * de llamada. Las sobrecargas mantienen la forma posicional viva, así que
 * NINGÚN call site existente necesitó cambiar.
 */
export interface AddProductOptions {
  /** Variante elegida (`product_variants.id`). */
  variantId?: number;
  /** Snapshot de la variante para pintar el carrito invitado. */
  variantInfo?: { name: string; sku: string; price: number };
  /** Presentación de venta elegida (`price_tiers.id`). */
  priceTierId?: number;
  /**
   * Snapshot de la presentación para el carrito invitado. `price` es el
   * precio del PAQUETE ENTERO (ver regla de dinero en `LocalCartItem`).
   */
  saleUnitInfo?: {
    name: string;
    units_per_package: number | null;
    price: number;
  };
  /** Adiciones elegidas en el selector (vacío/ausente = sin adiciones). */
  optionSelection?: CartOptionSelection;
}

/**
 * QUI-1227: tasa de impuesto de una línea del carrito invitado. El catálogo
 * publica el precio regular sin impuesto (`base_price`) y con impuesto
 * (`regular_final_price`, mismo resolver del servidor); su cociente es la
 * tasa. Servidores viejos sin `regular_final_price` ⇒ 0 (sin dato).
 */
export function guestLineTaxRate(
  product: Pick<EcommerceProduct, 'base_price' | 'regular_final_price'>,
): number {
  const base = Number(product.base_price);
  const gross = Number(product.regular_final_price);
  if (!(base > 0) || !(gross > base)) return 0;
  return Math.round((gross / base - 1) * 10000) / 10000;
}

@Injectable({
  providedIn: 'root',
})
export class CartService {
  private api_url = `${environment.apiUrl}/ecommerce/cart`;
  private local_storage_key = 'vendix_cart';
  // Donde versiones anteriores guardaban las adiciones, aparte del carrito.
  // Solo se lee una vez para pasarlas a su línea (ver `adoptLegacyOptions`).
  private options_storage_key = 'vendix_cart_options';

  // Estado del carrito como signal (zoneless-friendly).
  readonly cart = signal<Cart | null>(null);
  // Adaptador observable para consumidores legacy (cart$).
  readonly cart$ = toObservable(this.cart);

  // Evento pub/sub de "item agregado" — Subject legitimo (skill: event bus local).
  private readonly item_added_subject = new Subject<void>();
  readonly itemAdded$ = this.item_added_subject.asObservable();

  private is_authenticated = false;
  private readonly destroy_ref = inject(DestroyRef);
  // Public storefront availability — used to re-surface the "store unavailable"
  // banner when a customer tries to add to cart while the store is closed.
  private readonly store_availability = inject(StoreAvailabilityService);
  // QR dine-in (D1/D3): single source of truth for mesa state. Injected here so
  // `addProduct` can route the call to `addOrder` (table tab) instead of the
  // ecommerce cart when the diner is in an `open_tab` session.
  private readonly tableContext = inject(TableContextService);
  // Shared toast service — used by `addProduct` for mesa success/error and for
  // the "Sal de la mesa" warning in reserved `isActive && !isOpenTab` modes.
  private readonly toastService = inject(ToastService);
  /**
   * Monotonic token guaranteeing last-response-wins for the central
   * promotional enrichment: a slow summary from a superseded cart state can
   * never clobber a newer one (dedupe requirement).
   */
  private summary_seq = 0;

  /** QUI-795: temporizador que vacía el carrito al llegar su vencimiento. */
  private expiration_timer: ReturnType<typeof setTimeout> | null = null;
  /**
   * QUI-795: `updated_at` del carrito con sesión para el que ya se volvió a
   * pedir el carrito al vencer. Evita un bucle de peticiones si el backend
   * (reloj desfasado) todavía no lo considera vencido.
   */
  private expiration_refreshed_for: string | null = null;
  /** Máximo plazo que admite `setTimeout` (2^31 - 1 ms ≈ 24,8 días). */
  private static readonly MAX_TIMEOUT_MS = 2_147_483_647;

  constructor(
    private http: HttpClient,
    private domain_service: TenantFacade,
    private catalog_service: CatalogService,
    private auth_facade: AuthFacade,
    private currencyFormatService: CurrencyFormatService,
    private priceResolver: PriceResolverService,
  ) {
    this.destroy_ref.onDestroy(() => this.clearExpirationTimer());
    this.initializeCart();
  }

  /**
   * Único punto de escritura de la signal `cart`: además de emitir, reprograma
   * el temporizador de vencimiento (QUI-795) con el estado recién escrito.
   */
  private setCart(cart: Cart): void {
    this.cart.set(cart);
    this.scheduleExpirationCheck();
  }

  /**
   * QUI-795 — programa un temporizador al instante exacto en que vence el
   * carrito (`updated_at + cart_expiration_hours`), para vaciarlo aunque la
   * pestaña siga abierta y visible. Se reprograma en cada escritura del
   * carrito y se cancela cuando queda vacío o sin expiración configurada.
   *
   * - Invitado: el `updated_at` sale de localStorage (lo escribe
   *   `writeLocalCart`).
   * - Con sesión: sale del `updated_at` que devuelve el backend; al vencer se
   *   vuelve a pedir el carrito una sola vez y el backend lo purga al leerlo.
   *
   * Los navegadores frenan los temporizadores en pestañas de fondo; el
   * `visibilitychange` del layout del storefront sigue de red de seguridad.
   */
  private scheduleExpirationCheck(): void {
    this.clearExpirationTimer();

    const expiresAt = this.getExpirationTime();
    if (expiresAt === null) return;

    // +1 ms porque el vencimiento se evalúa con `Date.now() > expiresAt`.
    const delay = Math.min(
      Math.max(expiresAt - Date.now(), 0) + 1,
      CartService.MAX_TIMEOUT_MS,
    );
    this.expiration_timer = setTimeout(() => {
      this.expiration_timer = null;
      this.handleExpirationTimer();
    }, delay);
  }

  private clearExpirationTimer(): void {
    if (this.expiration_timer !== null) {
      clearTimeout(this.expiration_timer);
      this.expiration_timer = null;
    }
  }

  /**
   * Instante (ms) en que vence el carrito actual, o `null` si no hay nada que
   * vigilar: sin expiración configurada, carrito vacío, carrito legacy sin
   * `updated_at`, o carrito con sesión cuyo vencimiento ya se refrescó.
   */
  private getExpirationTime(): number | null {
    const hours = this.getCartExpirationHours();
    if (!hours) return null;

    let updatedAt: string | null | undefined;
    if (this.is_authenticated) {
      const current = this.cart();
      if (!current?.items?.length) return null;
      updatedAt = current.updated_at;
      if (updatedAt && updatedAt === this.expiration_refreshed_for) return null;
    } else {
      updatedAt = this.readStoredCartUpdatedAt();
    }

    if (!updatedAt) return null;
    const updatedMs = new Date(updatedAt).getTime();
    if (Number.isNaN(updatedMs)) return null;
    return updatedMs + hours * 60 * 60 * 1000;
  }

  /** `updated_at` del carrito invitado guardado, si tiene líneas. */
  private readStoredCartUpdatedAt(): string | null {
    const stored = localStorage.getItem(this.local_storage_key);
    if (!stored) return null;
    try {
      const parsed = JSON.parse(stored) as LocalCartItem[] | StoredLocalCart;
      // Carrito legacy (array plano): no tiene fecha, sigue como hoy.
      if (!parsed || Array.isArray(parsed)) return null;
      return parsed.items?.length ? parsed.updated_at || null : null;
    } catch {
      return null;
    }
  }

  private handleExpirationTimer(): void {
    const expiresAt = this.getExpirationTime();
    if (expiresAt === null) return;

    // Plazo limitado por `MAX_TIMEOUT_MS` (o reloj ajustado): aún no vence.
    if (Date.now() <= expiresAt) {
      this.scheduleExpirationCheck();
      return;
    }

    if (this.is_authenticated) {
      // Una sola relectura por `updated_at`: el backend purga al leer
      // (`clearCartIfExpired`) y la respuesta vacía la UI. Sin sondeo.
      this.expiration_refreshed_for = this.cart()?.updated_at ?? null;
      this.getCart().subscribe({ error: () => undefined });
      return;
    }

    this.purgeExpiredLocalCart();
  }

  private initializeCart() {
    this.auth_facade.isAuthenticated$
      .pipe(takeUntilDestroyed(this.destroy_ref))
      .subscribe((isAuthenticated) => {
        // Datos recordados del invitado: se olvidan al iniciar o cerrar
        // sesión para que el siguiente comprador no pida a nombre de otro.
        if (isAuthenticated || this.is_authenticated) forgetGuestContact();
        this.is_authenticated = isAuthenticated;

        if (isAuthenticated) {
          const localItems = this.getLocalCart();
          if (localItems.length > 0) {
            this.syncFromLocalStorage().subscribe();
          } else {
            this.getCart().subscribe();
          }
        } else {
          this.loadLocalCart();
        }
      });
  }

  private getHeaders(): HttpHeaders {
    const domainConfig = this.domain_service.getCurrentDomainConfig();
    const storeId = domainConfig?.store_id;
    return new HttpHeaders({
      'x-store-id': storeId?.toString() || '',
    });
  }

  // Local storage methods for guest cart
  private loadLocalCart(): void {
    const items = this.getLocalCart();
    if (items.length > 0) {
      try {
        if (items.length === 0) {
          this.emitEmptyCart();
          return;
        }

        const productIds = [...new Set(items.map((i) => i.product_id))];
        this.catalog_service
          .getProducts({ ids: productIds.join(','), limit: 100 })
          .subscribe({
            next: (response) => {
              const products: EcommerceProduct[] = response.data;

              // Auto-sanación: una tarifa guardada puede haber desaparecido o
              // haberse marcado no disponible mientras el carrito dormía en
              // localStorage. Se repara ANTES de construir las líneas, y sólo
              // con evidencia positiva (ver `healLocalTier`).
              const healed: string[] = [];
              const items_v2 = items.map((localItem) => {
                const product = products.find(
                  (p) => p.id === localItem.product_id,
                );
                if (!product) return localItem;
                const outcome = this.healLocalTier(localItem, product);
                if (outcome.healedTo) {
                  healed.push(`${product.name} → ${outcome.healedTo}`);
                }
                return outcome.item;
              });

              if (healed.length > 0) {
                // Se persiste SIN recargar (writeLocalCart, no saveLocalCart)
                // para no reentrar en este mismo método.
                this.writeLocalCart(items_v2);
                this.toastService.warning(
                  healed.length === 1
                    ? `La presentación elegida ya no está disponible. Ajustamos: ${healed[0]}`
                    : `Algunas presentaciones ya no están disponibles. Ajustamos: ${healed.join('; ')}`,
                );
              }

              const cartItems: CartItem[] = items_v2
                .map((localItem) => {
                  const product = products.find(
                    (p) => p.id === localItem.product_id,
                  );
                  if (!product) return null;

                  // Precio de la LÍNEA. `sale_unit_price` ya es el precio del
                  // PAQUETE ENTERO, así que manda sobre variante y producto y
                  // el total sigue siendo `price * quantity` (paquetes).
                  // NUNCA se multiplica por units_per_package.
                  //
                  // La línea SIN tarifa es la UNIDAD SUELTA, y su precio es
                  // `loose_unit_price`, no `final_price`: con el selector
                  // encendido `final_price` es el de la presentación marcada
                  // por defecto, así que usarlo cobraba el bulto por la
                  // botella. `loose_unit_price` sólo llega cuando el producto
                  // ofrece la unidad; si no, se cae a la cascada histórica.
                  const looseUnitPrice = product.loose_unit_price;
                  const price =
                    localItem.sale_unit_price != null
                      ? Number(localItem.sale_unit_price)
                      : localItem.variant_price
                        ? Number(localItem.variant_price)
                        : looseUnitPrice != null
                          ? Number(looseUnitPrice)
                          : Number(product.final_price || product.base_price);

                  return {
                    id: localItem.product_id,
                    line_key: cartLineKey(
                      product.id,
                      localItem.product_variant_id,
                      localItem.price_tier_id,
                      localItem.options?.option_ids,
                    ),
                    product_id: product.id,
                    product_variant_id: localItem.product_variant_id || null,
                    quantity: localItem.quantity,
                    notes: localItem.notes ?? null,
                    options: localItem.options ?? null,
                    unit_price: price,
                    total_price: price * localItem.quantity,
                    tax_rate: guestLineTaxRate(product),
                    price_tier: localItem.price_tier_id
                      ? {
                          id: localItem.price_tier_id,
                          label:
                            localItem.sale_unit_name ??
                            product.sale_unit?.name ??
                            'Presentación',
                          units_per_package:
                            localItem.sale_unit_units_per_package ?? 1,
                          presentation_price: price,
                        }
                      : null,
                    product: {
                      name: product.name,
                      slug: product.slug,
                      sku: product.sku || '',
                      image_url: product.image_url,
                      image_url_sizes: product.image_url_sizes ?? null,
                      thumbnail_url: product.thumbnail_url ?? null,
                      weight: product.weight || 0,
                      product_type: product.product_type,
                      requires_booking: product.requires_booking,
                      service_duration_minutes:
                        product.service_duration_minutes ?? undefined,
                      service_duration_unit: product.service_duration_unit ?? null,
                      service_arrival_time: product.service_arrival_time ?? null,
                      rental_pricing_mode: product.rental_pricing_mode ?? null,
                      booking_mode: product.booking_mode ?? null,
                      booking_slot_capacity: product.booking_slot_capacity ?? null,
                      requires_station: product.requires_station === true,
                      service_pricing_type: product.service_pricing_type ?? null,
                      plan_duration_days: product.plan_duration_days ?? null,
                      is_plan: product.is_plan,
                      plan_departure_mode: product.plan_departure_mode ?? null,
                    },
                    variant: localItem.product_variant_id
                      ? {
                          name: localItem.variant_name || null,
                          sku: localItem.variant_sku || null,
                          attributes: null,
                        }
                      : null,
                  };
                })
                .filter((i) => i !== null) as CartItem[];

              const cart: Cart = {
                id: 0,
                currency: this.currencyFormatService.currencyCode() || 'USD',
                subtotal: cartItems.reduce((sum, i) => sum + i.total_price, 0),
                item_count: cartItems.reduce((sum, i) => sum + i.quantity, 0),
                items: cartItems,
              };
              this.setCart(this.normalizeCart(cart));
              // Centrally enrich the cart signal with promotional discounts +
              // tier progress from the stateless summary endpoint (localStorage
              // carts are not persisted server-side).
              this.enrichCartWithSummary();
            },
            error: () => this.emitEmptyCart(),
          });
      } catch {
        localStorage.removeItem(this.local_storage_key);
        this.emitEmptyCart();
      }
    } else {
      this.emitEmptyCart();
    }
  }

  /**
   * Rellena `line_key` en todas las líneas del carrito y suma el valor de las
   * adiciones.
   *
   * Se aplica UNA vez por carrito recibido (API y localStorage): ambas líneas
   * traen el precio del producto sin adiciones y aquí es el único punto que
   * las suma, repartidas con la cantidad real de la línea, como el servidor.
   * El `subtotal` NO se toma del origen cuando hay adiciones: el del servidor
   * (con sesión) ya las incluye y el local no, así que sumarle el delta
   * contaba dos veces la adición con sesión. Se recalcula como la suma de las
   * líneas ya normalizadas, que es lo que el comprador ve.
   */
  private normalizeCart(cart: Cart): Cart {
    if (!cart?.items?.length) return cart;
    let hasOptions = false;
    const items = cart.items.map((item) => {
      const selection = item.options?.option_ids?.length ? item.options : null;
      const line_key = cartLineKey(
        item.product_id,
        item.product_variant_id,
        item.price_tier?.id ?? null,
        selection?.option_ids,
      );
      if (!selection) return { ...item, line_key };
      hasOptions = true;
      const delta = this.optionsDelta(selection, item.quantity);
      return {
        ...item,
        line_key,
        unit_price: Number(item.unit_price) + delta,
        total_price: Number(item.total_price) + delta * item.quantity,
      };
    });
    return {
      ...cart,
      // Sin adiciones el subtotal queda intacto (mismo valor y tipo que hoy).
      ...(hasOptions
        ? { subtotal: items.reduce((sum, i) => sum + Number(i.total_price), 0) }
        : {}),
      items,
    };
  }

  /** Valor por unidad de las adiciones de una línea. */
  private optionsDelta(selection: CartOptionSelection, quantity: number): number {
    return selection.delta_parts
      ? optionUnitDelta(selection.delta_parts, quantity)
      : Number(selection.delta_unit) || 0;
  }

  /**
   * Pasa a cada línea las adiciones que una versión anterior guardó aparte
   * (`producto:variante:tarifa` → selección), para no perderlas al actualizar.
   */
  private adoptLegacyOptions(items: LocalCartItem[]): LocalCartItem[] {
    const raw = localStorage.getItem(this.options_storage_key);
    if (!raw) return items;
    localStorage.removeItem(this.options_storage_key);
    let legacy: Record<string, CartOptionSelection>;
    try {
      legacy = JSON.parse(raw) ?? {};
    } catch {
      return items;
    }
    const adopted = items.map((i) => {
      const options =
        i.options ??
        legacy[cartLineKey(i.product_id, i.product_variant_id, i.price_tier_id)];
      return options ? { ...i, options } : i;
    });
    this.writeLocalCart(adopted);
    return adopted;
  }

  /**
   * QUI-1005: la tienda no permite adiciones en la tienda en línea. Olvida las
   * adiciones del carrito: las líneas quedan a su precio y, si dos se volvieron
   * iguales, se juntan. No-op si no hay adiciones.
   */
  discardOptions(): void {
    if (!this.is_authenticated) {
      const items = this.getLocalCart();
      if (!items.some((i) => i.options?.option_ids?.length)) return;
      const merged = new Map<string, LocalCartItem>();
      for (const { options: _options, ...item } of items) {
        const key = cartLineKey(item.product_id, item.product_variant_id, item.price_tier_id);
        const previous = merged.get(key);
        if (previous) previous.quantity += item.quantity;
        else merged.set(key, { ...item });
      }
      this.saveLocalCart([...merged.values()]);
      return;
    }
    // El carrito guardado se reescribe sin adiciones; puede no estar cargado aún.
    this.getCart()
      .pipe(takeUntilDestroyed(this.destroy_ref))
      .subscribe({
        next: () => {
          const items = this.cart()?.items ?? [];
          if (!items.some((i) => i.options?.option_ids?.length)) return;
          this.http
            .post<{ success: boolean; data: Cart }>(
              `${this.api_url}/sync`,
              {
                items: items.map((i) => ({
                  product_id: i.product_id,
                  product_variant_id: i.product_variant_id ?? undefined,
                  quantity: i.quantity,
                  ...(i.price_tier ? { price_tier_id: i.price_tier.id } : {}),
                  ...(i.notes ? { notes: i.notes } : {}),
                })),
              },
              { headers: this.getHeaders() },
            )
            .pipe(takeUntilDestroyed(this.destroy_ref))
            .subscribe({
              next: (response) => {
                if (!response.success) return;
                this.setCart(this.normalizeCart(response.data));
                this.enrichCartWithSummary();
              },
              error: () => undefined,
            });
        },
        error: () => undefined,
      });
  }

  /**
   * Repara la presentación guardada de una línea invitada cuando la tarifa
   * dejó de existir o dejó de estar disponible.
   *
   * Reglas duras:
   *  - Sólo se sana con EVIDENCIA POSITIVA (el catálogo devolvió la lista de
   *    presentaciones y la guardada no está en ella o está agotada). Sin esa
   *    lista no se toca nada: sanar a ciegas rompería carritos sanos cuando el
   *    backend todavía no publica el campo.
   *  - Si NINGUNA presentación es usable (todo agotado), se deja la línea tal
   *    cual. Nunca se elimina ni se vacía el carrito en silencio: el backend
   *    rechazará el checkout con un mensaje concreto, que es mejor que perder
   *    la compra.
   */
  private healLocalTier(
    localItem: LocalCartItem,
    product: EcommerceProduct,
  ): { item: LocalCartItem; healedTo: string | null } {
    const tierId = localItem.price_tier_id;
    if (!tierId) return { item: localItem, healedTo: null };

    // `available_sale_units` está declarado en `ProductDetail`; el endpoint de
    // listado puede publicarlo o no. Se lee de forma tolerante.
    const units = (
      product as EcommerceProduct & {
        available_sale_units?: SaleUnitOption[];
      }
    ).available_sale_units;
    if (!Array.isArray(units) || units.length === 0) {
      return { item: localItem, healedTo: null };
    }

    // `available_packages === null` significa "no rastrea inventario", que NO
    // es agotado — comparación estricta contra 0.
    const usable = (u: SaleUnitOption) =>
      u.is_available !== false && u.available_packages !== 0;

    const stored = units.find((u) => u.price_tier_id === tierId);
    if (stored && usable(stored)) return { item: localItem, healedTo: null };

    const fallback =
      units.find((u) => u.is_default && usable(u)) ?? units.find(usable);
    if (!fallback) return { item: localItem, healedTo: null };

    // La UNIDAD SUELTA (`price_tier_id: null`) es un destino legítimo de la
    // reparación, y sanar hacia ella significa que la línea deja de tener
    // presentación: hay que BORRAR la etiqueta y el packSize cacheados, no solo
    // el id. Conservarlos dejaría una línea sin tarifa mostrando "Bulto 50kg
    // (50 und)" y calculando el peso de envío por 50 unidades que ya no compra.
    if (fallback.price_tier_id === null) {
      return {
        item: {
          ...localItem,
          price_tier_id: undefined,
          sale_unit_name: undefined,
          sale_unit_units_per_package: undefined,
          sale_unit_price: undefined,
        },
        healedTo: fallback.name,
      };
    }

    return {
      item: {
        ...localItem,
        price_tier_id: fallback.price_tier_id,
        sale_unit_name: fallback.name,
        sale_unit_units_per_package: fallback.units_per_package ?? undefined,
        sale_unit_price: fallback.price,
      },
      healedTo: fallback.name,
    };
  }

  private emitEmptyCart() {
    const cart: Cart = {
      id: 0,
      currency: this.currencyFormatService.currencyCode() || 'USD',
      subtotal: 0,
      item_count: 0,
      items: [],
    };
    this.setCart(cart);
  }

  private getLocalCart(): LocalCartItem[] {
    const stored = localStorage.getItem(this.local_storage_key);
    if (stored) {
      try {
        const parsed = JSON.parse(stored) as LocalCartItem[] | StoredLocalCart;
        if (Array.isArray(parsed)) {
          return this.adoptLegacyOptions(parsed);
        }
        if (this.isStoredCartExpired(parsed)) {
          localStorage.removeItem(this.local_storage_key);
          return [];
        }
        return this.adoptLegacyOptions(parsed.items || []);
      } catch {
        return [];
      }
    }
    return [];
  }

  /**
   * Escribe el carrito invitado SIN recargarlo. Lo usa la auto-sanación, que
   * corre DENTRO de `loadLocalCart` y volvería a entrar en él si llamara a
   * `saveLocalCart`.
   */
  private writeLocalCart(items: LocalCartItem[]): void {
    const payload: StoredLocalCart = {
      items,
      updated_at: new Date().toISOString(),
    };
    localStorage.setItem(this.local_storage_key, JSON.stringify(payload));
  }

  private saveLocalCart(items: LocalCartItem[]): void {
    this.writeLocalCart(items);
    this.loadLocalCart();
  }

  private isStoredCartExpired(cart: StoredLocalCart): boolean {
    const expirationHours = this.getCartExpirationHours();
    if (!expirationHours || !cart.updated_at) return false;

    const expiresAt =
      new Date(cart.updated_at).getTime() + expirationHours * 60 * 60 * 1000;
    return Date.now() > expiresAt;
  }

  /**
   * QUI-795 — vacía el carrito invitado si está vencido sin necesidad de
   * recargar la página.
   *
   * El `getLocalCart()` privado ya purga localStorage al leer si encuentra la
   * marca de expirado, pero ese camino solo corre cuando alguien lee el
   * carrito (addItem, saveLocalCart, loadLocalCart). Si el cliente deja la
   * pestaña abierta y vuelve al cabo de N horas, nadie lee el carrito hasta
   * el siguiente mutación: la UI muestra los ítems viejos aunque
   * localStorage ya esté vencido.
   *
   * Este método es el disparador explícito: lo invoca el layout del storefront
   * (a) en el constructor y (b) en cada `visibilitychange` cuando la pestaña
   * vuelve a primer plano. Solo emite `emitEmptyCart()` si efectivamente
   * había algo vencido (para no refrescar la UI en cada cambio de foco).
   *
   * Devuelve `true` si purgó algo, `false` si no había nada vencido.
   */
  purgeExpiredLocalCart(): boolean {
    const stored = localStorage.getItem(this.local_storage_key);
    if (!stored) return false;

    let parsed: LocalCartItem[] | StoredLocalCart | null = null;
    try {
      parsed = JSON.parse(stored) as LocalCartItem[] | StoredLocalCart;
    } catch {
      // Storage corrupto: lo tiramos y emitimos vacío para no mostrar
      // basura. Mantiene el contrato del bug original (purga silenciosa).
      localStorage.removeItem(this.local_storage_key);
      this.emitEmptyCart();
      return true;
    }

    if (!parsed) return false;

    // Carrito legacy (array plano sin `updated_at`): no se puede evaluar
    // expiración, pero tampoco molesta — sigue funcionando como antes.
    if (Array.isArray(parsed)) return false;

    if (!this.isStoredCartExpired(parsed)) return false;

    localStorage.removeItem(this.local_storage_key);
    this.emitEmptyCart();
    return true;
  }

  getCartExpirationHours(): number | null {
    const value =
      this.domain_service.getCurrentDomainConfig()?.customConfig?.ecommerce
        ?.cart?.cart_expiration_hours;
    const hours = Number(value || 0);
    return hours > 0 ? hours : null;
  }

  getMaxQuantityPerItem(): number | null {
    const value =
      this.domain_service.getCurrentDomainConfig()?.customConfig?.ecommerce
        ?.cart?.max_quantity_per_item;
    const max = Number(value || 0);
    return max > 0 ? max : null;
  }

  /**
   * @deprecated Use addToCart() instead which automatically handles authentication state
   */
  addToLocalCart(
    product_id: number,
    quantity: number,
    product_variant_id?: number,
    variantInfo?: { name: string; sku: string; price: number },
    options?: Pick<
      AddProductOptions,
      'priceTierId' | 'saleUnitInfo' | 'optionSelection'
    >,
  ): void {
    const items = this.getLocalCart();
    const selection = options?.optionSelection?.option_ids.length
      ? options.optionSelection
      : undefined;
    // La identidad de línea incluye la TARIFA: sin ella, "Rollo 20 m" y
    // "Metro" del mismo producto se fusionarían en una sola línea, perdiendo
    // la elección del comprador y mezclando dos escalas de precio.
    const target = cartLineKey(
      product_id,
      product_variant_id,
      options?.priceTierId,
      selection?.option_ids,
    );
    const existing = items.find((i) => this.localLineKey(i) === target);

    if (existing) {
      const nextQuantity = existing.quantity + quantity;
      const maxQuantity = this.getMaxQuantityPerItem();
      existing.quantity = maxQuantity
        ? Math.min(nextQuantity, maxQuantity)
        : nextQuantity;
    } else {
      items.push({
        product_id,
        product_variant_id,
        quantity: this.getMaxQuantityPerItem()
          ? Math.min(quantity, this.getMaxQuantityPerItem()!)
          : quantity,
        variant_name: variantInfo?.name,
        variant_sku: variantInfo?.sku,
        variant_price: variantInfo?.price,
        price_tier_id: options?.priceTierId,
        sale_unit_name: options?.saleUnitInfo?.name,
        sale_unit_units_per_package:
          options?.saleUnitInfo?.units_per_package ?? undefined,
        sale_unit_price: options?.saleUnitInfo?.price,
        options: selection,
      });
    }

    this.saveLocalCart(items);
    this.item_added_subject.next();
  }

  /**
   * @deprecated Use updateCartItem() instead which automatically handles authentication state
   */
  updateLocalCartItem(
    product_id: number,
    quantity: number,
    product_variant_id?: number,
    price_tier_id?: number,
    option_ids?: number[],
  ): void {
    const items = this.getLocalCart();
    const target = cartLineKey(
      product_id,
      product_variant_id,
      price_tier_id,
      option_ids,
    );
    const item = items.find((i) => this.localLineKey(i) === target);

    if (item) {
      const maxQuantity = this.getMaxQuantityPerItem();
      item.quantity = maxQuantity ? Math.min(quantity, maxQuantity) : quantity;
      this.saveLocalCart(items);
    }
  }

  /**
   * @deprecated Use removeCartItem() instead which automatically handles authentication state
   */
  removeFromLocalCart(
    product_id: number,
    product_variant_id?: number,
    price_tier_id?: number,
    option_ids?: number[],
  ): void {
    let items = this.getLocalCart();
    const target = cartLineKey(
      product_id,
      product_variant_id,
      price_tier_id,
      option_ids,
    );
    items = items.filter((i) => this.localLineKey(i) !== target);
    this.saveLocalCart(items);
  }

  private localLineKey(item: LocalCartItem): string {
    return cartLineKey(
      item.product_id,
      item.product_variant_id,
      item.price_tier_id,
      item.options?.option_ids,
    );
  }

  /**
   * @deprecated Use clearAllCart() instead which automatically handles authentication state
   */
  clearLocalCart(): void {
    localStorage.removeItem(this.local_storage_key);
    this.emitEmptyCart();
  }

  // API methods for authenticated users
  getCart(): Observable<any> {
    return this.http
      .get(`${this.api_url}`, { headers: this.getHeaders() })
      .pipe(
        tap((response: any) => {
          if (response.success) {
            this.setCart(this.normalizeCart(response.data));
            this.enrichCartWithSummary();
          }
        }),
      );
  }

  addItem(
    product_id: number,
    quantity: number,
    product_variant_id?: number,
    price_tier_id?: number,
    option_ids?: number[],
  ): Observable<any> {
    return this.http
      .post(
        `${this.api_url}/items`,
        {
          product_id,
          quantity,
          product_variant_id,
          // Sólo se envía la clave cuando hay tarifa elegida: un
          // `price_tier_id: undefined` desaparece al serializar, pero
          // mantenerlo condicional deja explícito que la ruta sin
          // presentaciones sigue mandando exactamente el mismo body de antes.
          ...(price_tier_id ? { price_tier_id } : {}),
          // Adiciones: solo los ids; el servidor las valida y pone el precio.
          ...(option_ids?.length ? { option_ids } : {}),
        },
        { headers: this.getHeaders() },
      )
      .pipe(
        tap((response: any) => {
          if (response.success) {
            this.setCart(this.normalizeCart(response.data));
            this.enrichCartWithSummary();
            this.item_added_subject.next();
          }
        }),
      );
  }

  updateItem(item_id: number, quantity: number): Observable<any> {
    return this.http
      .put(
        `${this.api_url}/items/${item_id}`,
        { quantity },
        { headers: this.getHeaders() },
      )
      .pipe(
        tap((response: any) => {
          if (response.success) {
            this.setCart(this.normalizeCart(response.data));
            this.enrichCartWithSummary();
          }
        }),
      );
  }

  /** PUT con la nota; reenvía la cantidad actual porque el endpoint la exige. */
  private updateItemNotesApi(
    item_id: number,
    quantity: number,
    notes: string | null,
  ): Observable<any> {
    return this.http
      .put(
        `${this.api_url}/items/${item_id}`,
        { quantity, notes },
        { headers: this.getHeaders() },
      )
      .pipe(
        tap((response: any) => {
          if (response.success) {
            this.setCart(this.normalizeCart(response.data));
            this.enrichCartWithSummary();
          }
        }),
      );
  }

  removeItem(item_id: number): Observable<any> {
    return this.http
      .delete(`${this.api_url}/items/${item_id}`, {
        headers: this.getHeaders(),
      })
      .pipe(
        tap((response: any) => {
          if (response.success) {
            this.setCart(this.normalizeCart(response.data));
            this.enrichCartWithSummary();
          }
        }),
      );
  }

  clearCart(): Observable<any> {
    return this.http.delete(this.api_url, { headers: this.getHeaders() }).pipe(
      tap((response: any) => {
        if (response.success) {
          this.emitEmptyCart();
        }
      }),
    );
  }

  syncFromLocalStorage(): Observable<any> {
    // Se mapea explícitamente en vez de mandar el registro v2 crudo: los
    // campos de presentación son un CACHÉ DE PINTADO local (`sale_unit_name`,
    // `sale_unit_price`, ...) y el backend no debe recibirlos ni confiar en
    // ellos — sólo necesita saber QUÉ tarifa eligió el comprador para volver
    // a resolver el precio él mismo.
    const items = this.getLocalCart().map((i) => ({
      product_id: i.product_id,
      product_variant_id: i.product_variant_id,
      quantity: i.quantity,
      ...(i.notes ? { notes: i.notes } : {}),
      variant_name: i.variant_name,
      variant_sku: i.variant_sku,
      variant_price: i.variant_price,
      ...(i.price_tier_id ? { price_tier_id: i.price_tier_id } : {}),
      ...(i.options?.option_ids?.length
        ? { option_ids: i.options.option_ids }
        : {}),
    }));
    return this.http
      .post(`${this.api_url}/sync`, { items }, { headers: this.getHeaders() })
      .pipe(
        tap((response: any) => {
          if (response.success) {
            this.setCart(this.normalizeCart(response.data));
            this.enrichCartWithSummary();
            // Limpiar localStorage INMEDIATAMENTE después de sincronizar
            localStorage.removeItem(this.local_storage_key);
          }
        }),
      );
  }

  /**
   * Stateless promotional summary. Sends the raw items and lets the backend
   * compute `promotion_discount`, `promotional_subtotal`, the applied-promotion
   * breakdown and `tier_progress`. Used for BOTH guest (localStorage, not
   * persisted server-side) and authenticated carts by `enrichCartWithSummary`.
   */
  getCartSummary(
    items: {
      product_id: number;
      product_variant_id?: number | null;
      quantity: number;
      price_tier_id?: number;
    }[],
  ): Observable<CartSummaryData & { success?: boolean; data?: CartSummaryData }> {
    return this.http.post<
      CartSummaryData & { success?: boolean; data?: CartSummaryData }
    >(`${this.api_url}/summary`, { items }, { headers: this.getHeaders() });
  }

  /**
   * CENTRAL promotional enrichment for the shared `cart` signal.
   *
   * Reads the CURRENT cart items — this works uniformly for guest
   * (localStorage) and authenticated carts because both populate
   * `cart().items` — asks the stateless `POST /ecommerce/cart/summary`
   * endpoint for the promotional breakdown, and merges ONLY the promo fields
   * (`promotion_discount`, `promotional_subtotal`, `applied_promotions`,
   * `tier_progress`) into the signal. Item lines are never mutated.
   *
   * This is the SINGLE place that enriches the cart, so every consumer of the
   * `cart` signal (page, layout dropdown, checkout) sees promotions + tier
   * progress WITHOUT hitting the summary endpoint themselves. It is invoked
   * after every load/mutation: getCart, addItem, updateItem, removeItem,
   * syncFromLocalStorage and loadLocalCart.
   *
   * Concurrency: the `summary_seq` token guarantees last-response-wins so a
   * slow summary from a superseded cart state can never clobber a newer one.
   */
  private enrichCartWithSummary(): void {
    const current = this.cart();
    if (!current) return;

    const items = current.items ?? [];
    if (items.length === 0) {
      // Empty cart: clear any stale promo fields so consumers don't render
      // discounts/nudges over an empty cart.
      const hasPromo =
        !!current.promotion_discount ||
        (current.applied_promotions?.length ?? 0) > 0 ||
        (current.tier_progress?.length ?? 0) > 0;
      if (hasPromo) {
        this.setCart({
          ...current,
          promotion_discount: 0,
          promotional_subtotal: current.subtotal,
          applied_promotions: [],
          tier_progress: [],
        });
      }
      return;
    }

    // La presentación elegida DEBE viajar: sin ella el backend resuelve la
    // presentación por defecto y cotiza la promoción sobre el precio unitario
    // (1 Rollo de $95.000 se descontaba como $5.000 → -$500 en vez de -$9.500).
    const summaryItems = items.map((i) => ({
      product_id: i.product_id,
      product_variant_id: i.product_variant_id ?? null,
      quantity: i.quantity,
      price_tier_id: i.price_tier?.id ?? undefined,
    }));

    const seq = ++this.summary_seq;
    this.getCartSummary(summaryItems)
      .pipe(takeUntilDestroyed(this.destroy_ref))
      .subscribe({
        next: (response) => {
          // Drop stale responses: a newer mutation already fired.
          if (seq !== this.summary_seq) return;
          const data = response?.data ?? response;
          const now = this.cart();
          if (!now || !data) return;
          this.setCart({
            ...now,
            promotion_discount: Number(data.promotion_discount) || 0,
            promotional_subtotal:
              data.promotional_subtotal != null
                ? // El resumen cotiza los productos solos: se suman las adiciones.
                  Number(data.promotional_subtotal) + this.optionsTotal(now)
                : now.subtotal,
            applied_promotions: data.applied_promotions ?? [],
            tier_progress: data.tier_progress ?? [],
            per_product_tier_ladder: data.per_product_tier_ladder,
            // CP-ECOM-PROMO-UX-001 convergence-R5: propagate the backend's
            // load-state. The summary endpoint uses the same retry/degraded
            // machinery as `GET /cart`, so a sustained failure here ALSO flips
            // the banner to 'degraded' instead of letting the cart look
            // healthy.
            promotions_load_state:
              data.promotions_load_state === 'degraded' ? 'degraded' : 'ok',
          });
        },
        // CP-ECOM-PROMO-UX-001 R3-M8: surface summary failures instead of
        // silently swallowing them. A silent failure here means the cart
        // shows no discounts/nudges and the operator never knows why. We
        // log a structured warning and pop a non-blocking toast so the
        // customer can still complete checkout (promo fields stay empty,
        // cart is left untouched) but the failure is observable.
        // The cart signal is NOT mutated on error — promo lines stay empty
        // until the next successful enrichment, which is the previous
        // behaviour and is the correct conservative default.
        error: (err) => {
          const parsed = parseApiError(err);
          // eslint-disable-next-line no-console
          console.warn(
            `[cart] summary failed: ${parsed.errorCode ?? 'unknown'}`,
            parsed.devMessage ?? parsed.userMessage,
          );
          this.toastService.warning('No se pudieron actualizar las promociones');
        },
      });
  }

  /** Valor de las adiciones de todo el carrito. */
  private optionsTotal(cart: Cart): number {
    return cart.items.reduce(
      (sum, i) =>
        i.options?.option_ids?.length
          ? sum + this.optionsDelta(i.options, i.quantity) * i.quantity
          : sum,
      0,
    );
  }

  // ========== UNIFIED PUBLIC METHODS ==========
  // These methods automatically detect authentication state and use the appropriate storage

  /**
   * Normaliza las dos formas de llamada (posicional legacy vs objeto de
   * opciones) a un único `AddProductOptions`.
   *
   * La discriminación es `typeof arg3 === 'number'`: el tercer posicional
   * histórico es siempre un `product_variant_id` numérico, así que un objeto
   * en esa posición sólo puede ser el nuevo contrato. Un `undefined` (call
   * sites que saltan la variante para pasar `variantInfo`) cae al último
   * `return` y conserva el comportamiento de antes.
   */
  private toAddOptions(
    variantOrOptions?: number | AddProductOptions,
    variantInfo?: { name: string; sku: string; price: number },
  ): AddProductOptions {
    if (typeof variantOrOptions === 'number') {
      return { variantId: variantOrOptions, variantInfo };
    }
    if (variantOrOptions && typeof variantOrOptions === 'object') {
      return variantOrOptions;
    }
    return { variantInfo };
  }

  /**
   * Agrega un producto al carrito.
   * Detecta automáticamente si usar API (autenticado) o localStorage (guest).
   */
  addToCart(
    product_id: number,
    quantity: number,
    product_variant_id?: number,
    variantInfo?: { name: string; sku: string; price: number },
  ): Observable<any> | void;
  addToCart(
    product_id: number,
    quantity: number,
    options: AddProductOptions,
  ): Observable<any> | void;
  addToCart(
    product_id: number,
    quantity: number,
    variantOrOptions?: number | AddProductOptions,
    variantInfo?: { name: string; sku: string; price: number },
  ): Observable<any> | void {
    const options = this.toAddOptions(variantOrOptions, variantInfo);

    // Store closed: re-show the branded banner. The backend still hard-blocks
    // checkout; this reinforces the UX at the earliest customer action.
    if (this.store_availability.unavailable()) {
      this.store_availability.reopen();
    }

    if (this.is_authenticated) {
      return this.addItem(
        product_id,
        quantity,
        options.variantId,
        options.priceTierId,
        options.optionSelection?.option_ids,
      );
    } else {
      this.addToLocalCart(
        product_id,
        quantity,
        options.variantId,
        options.variantInfo,
        {
          priceTierId: options.priceTierId,
          saleUnitInfo: options.saleUnitInfo,
          optionSelection: options.optionSelection,
        },
      );
    }
  }

  /**
   * Chokepoint for ALL "agregar producto" entry points (D3). Routes the call
   * to the correct sink so no other component has to re-implement the
   * mesa-vs-cart branch:
   *
   *   1. `isOpenTab()`  → `tableContext.addOrder([...])` (mesa tab) — returns
   *                       the underlying Observable so callers can chain their
   *                       own post-processing (e.g. reset local qty stepper).
   *   2. `isActive() && !isOpenTab()` → reserved enum values (`menu_only`,
   *                       `mark_occupied`) without a UI driver today; surface a
   *                       toast so the diner doesn't see a silent no-op and
   *                       return early.
   *   3. else           → legacy `addToCart` (auth-aware, dual storage).
   *
   * Signature mirrors `addToCart` so the 12 call sites migrate with a single
   * token rename. The mesa success/error toast is centralised here (was
   * previously duplicated in product-card / menus-showcase / menus-page via
   * the D5 ad-hoc branches).
   *
   * MULTITARIFA: la presentación de venta entra por la SOBRECARGA de objeto
   * (`addProduct(id, qty, { priceTierId, saleUnitInfo })`). La forma
   * posicional histórica sigue viva sin cambios, así que los ~13 call sites
   * existentes compilan intactos. No se añadió un 5º posicional porque
   * `addProduct(id, q, undefined, undefined, tier)` es ilegible.
   */
  addProduct(
    product_id: number,
    quantity?: number,
    product_variant_id?: number,
    variantInfo?: { name: string; sku: string; price: number },
  ): Observable<any> | void;
  addProduct(
    product_id: number,
    quantity: number,
    options: AddProductOptions,
  ): Observable<any> | void;
  addProduct(
    product_id: number,
    quantity: number = 1,
    variantOrOptions?: number | AddProductOptions,
    variantInfo?: { name: string; sku: string; price: number },
  ): Observable<any> | void {
    const options = this.toAddOptions(variantOrOptions, variantInfo);

    // Store closed: re-show the branded banner. The backend still hard-blocks
    // checkout; this reinforces the UX at the earliest customer action.
    if (this.store_availability.unavailable()) {
      this.store_availability.reopen();
    }

    // (1) QR dine-in — open_tab: dish belongs on the table tab, NOT the
    // ecommerce cart. Mirrors the D5 ad-hoc branches in product-card /
    // menus-showcase / menus-page that this method centralises.
    if (this.tableContext.isOpenTab()) {
      return this.tableContext
        .addOrder([
          {
            product_id,
            quantity,
            product_variant_id: options.variantId,
            ...(options.priceTierId
              ? { price_tier_id: options.priceTierId }
              : {}),
            // QUI-1277 — solo viaja con adiciones: sin ellas la línea va sin
            // el campo y un backend que aún no lo conoce (ventana de
            // despliegue) la acepta. El selector del QR exige los obligatorios.
            ...(options.optionSelection?.option_ids?.length
              ? { option_ids: options.optionSelection.option_ids }
              : {}),
          },
        ])
        .pipe(
          tap((res) => {
            if (res?.success) {
              const msg = this.tableContext.autoFire()
                ? `Agregado a la mesa ${this.tableContext.tableName()} — enviado a cocina`
                : `Agregado a la mesa ${this.tableContext.tableName()}`;
              this.toastService.success(msg);
            }
          }),
          catchError((err) => {
            const { userMessage, devMessage } = parseApiError(err);
            this.toastService.error(userMessage);
            if (devMessage) console.error('[table addOrder]', devMessage);
            // Return a null sentinel so the caller's `result.subscribe(cb)`
            // still fires its next handler (e.g. qty stepper reset) without
            // rethrowing — keeps the chokepoint signature compatible.
            return of(null);
          }),
        );
    }

    // (2) QR dine-in — table active but NOT in open_tab mode.
    // (Step 7) The purchase CTAs are now hidden at the surface level via
    // `tableContext.hideDineInPurchase()`, so this branch is unreachable
    // from the UI in `menu_only` / pre-session `mark_occupied` /
    // pre-session `require_staff`. Defensive guard retained: if a
    // programmatic caller reaches here (e.g. test, future surface that
    // forgets to gate), silently no-op rather than spilling the dish
    // into the regular cart while the diner is "occupying" the mesa.
    if (this.tableContext.isActive()) {
      return;
    }

    // (3) Standard ecommerce path — auth-aware (API vs localStorage).
    return this.addToCart(product_id, quantity, options);
  }

  /**
   * Puts a booked service (with its `pending_bookings` entry already saved) in the cart.
   * A booking is one unit: when the line of that product/variant is already in the cart
   * (re-booking from /book), it is left at quantity 1 instead of adding another unit —
   * only its `pending_bookings` entry changes (PR #1510 r4 P1-2).
   */
  addBookedService(
    product_id: number,
    product_variant_id?: number,
    variantInfo?: { name: string; sku: string; price: number },
  ): Observable<any> | void {
    const existing = this.cart()?.items?.find(
      (item) =>
        item.product_id === product_id &&
        (item.product_variant_id ?? null) === (product_variant_id ?? null),
    );
    if (!existing) {
      return this.addProduct(product_id, 1, product_variant_id, variantInfo);
    }
    if (existing.quantity === 1) return;
    return this.updateCartItem(
      {
        item_id: existing.id,
        product_id,
        product_variant_id,
      },
      1,
    );
  }

  /**
   * Actualiza la cantidad de un item en el carrito.
   * Para usuarios autenticados, requiere item_id de la DB.
   * Para guests, requiere product_id y product_variant_id.
   */
  updateCartItem(
    identifier: {
      item_id?: number;
      product_id?: number;
      product_variant_id?: number;
      /**
       * Tarifa de la línea. Sin ella el carrito invitado edita la PRIMERA
       * línea del producto, que con multitarifa puede ser otra presentación.
       */
      price_tier_id?: number;
      /** Adiciones de la línea: mismo motivo que la tarifa. */
      option_ids?: number[];
    },
    quantity: number,
  ): Observable<any> | void {
    if (this.is_authenticated && identifier.item_id) {
      return this.updateItem(identifier.item_id, quantity);
    } else if (!this.is_authenticated && identifier.product_id !== undefined) {
      this.updateLocalCartItem(
        identifier.product_id,
        quantity,
        identifier.product_variant_id,
        identifier.price_tier_id,
        identifier.option_ids,
      );
    }
  }

  /**
   * Actualiza la nota de una línea (máx. 200, trim, vacío => null).
   * Invitado: localStorage (la línea se identifica por su `cartLineKey`,
   * porque su `id` es `product_id`). Autenticado: PUT con la
   * cantidad actual. Recibe la línea completa, no sólo el id, para no
   * editar la presentación equivocada de un mismo producto.
   */
  updateItemNotes(
    item: CartItem,
    notes: string | null,
  ): Observable<any> | void {
    const clean = (notes ?? '').trim().slice(0, 200) || null;
    if (this.is_authenticated) {
      return this.updateItemNotesApi(item.id, item.quantity, clean);
    }
    const items = this.getLocalCart();
    const target = cartLineKey(
      item.product_id,
      item.product_variant_id ?? undefined,
      item.price_tier?.id,
      item.options?.option_ids,
    );
    const local = items.find((i) => this.localLineKey(i) === target);
    if (local) {
      local.notes = clean;
      this.saveLocalCart(items);
    }
  }

  /**
   * Remueve un item del carrito.
   */
  removeCartItem(identifier: {
    item_id?: number;
    product_id?: number;
    product_variant_id?: number;
    /** Ver `updateCartItem`: identifica la línea, no sólo el producto. */
    price_tier_id?: number;
    option_ids?: number[];
  }): Observable<any> | void {
    if (this.is_authenticated && identifier.item_id) {
      return this.removeItem(identifier.item_id);
    } else if (!this.is_authenticated && identifier.product_id !== undefined) {
      this.removeFromLocalCart(
        identifier.product_id,
        identifier.product_variant_id,
        identifier.price_tier_id,
        identifier.option_ids,
      );
    }
  }

  /**
   * Limpia todo el carrito.
   */
  clearAllCart(): Observable<any> | void {
    if (this.is_authenticated) {
      return this.clearCart();
    }
    this.clearLocalCart();
  }

  // QUI-1406: the checkout keeps the cart until Addi approves the purchase. The server
  // empties the one of a customer with an account; a guest's lives in this browser.

  /** Remembers which cart is being paid with Addi. */
  keepCartForAddi(order: string): void {
    if (this.is_authenticated) return;
    localStorage.setItem(ADDI_CART_KEY, JSON.stringify({ order, cart: this.localCartLines() }));
  }

  /** The guest's order that went to Addi, and whether the cart is still the same one. */
  guestOrderAtAddi(): { order: string; sameCart: boolean } | null {
    if (this.is_authenticated) return null;
    try {
      const kept = JSON.parse(localStorage.getItem(ADDI_CART_KEY) ?? 'null') as {
        order?: string;
        cart?: string;
      } | null;
      return kept?.order
        ? { order: kept.order, sameCart: kept.cart === this.localCartLines() }
        : null;
    } catch {
      return null;
    }
  }

  forgetGuestOrderAtAddi(): void {
    localStorage.removeItem(ADDI_CART_KEY);
  }

  /** Addi approved `order`: empties its cart, unless the customer changed it since. */
  clearCartPaidWithAddi(order: string): void {
    if (this.is_authenticated) {
      this.getCart().subscribe({ error: () => undefined });
      return;
    }
    try {
      const kept = JSON.parse(localStorage.getItem(ADDI_CART_KEY) ?? 'null') as {
        order?: string;
        cart?: string;
      } | null;
      if (kept?.order !== order) return;
      localStorage.removeItem(ADDI_CART_KEY);
      if (kept.cart === this.localCartLines()) this.clearLocalCart();
    } catch {
      localStorage.removeItem(ADDI_CART_KEY);
    }
  }

  private localCartLines(): string {
    return JSON.stringify(
      this.getLocalCart().map((line) => [
        line.product_id,
        line.product_variant_id ?? null,
        line.price_tier_id ?? null,
        line.options?.option_ids ?? [],
        line.quantity,
      ]),
    );
  }

  // ========== CART TYPE HELPERS ==========

  /** Returns true if the cart contains at least one physical product */
  hasPhysicalItems(): boolean {
    const cart = this.cart();
    if (!cart) return false;
    return cart.items.some((item) => item.product.product_type !== 'service');
  }

  /** Returns true if the cart contains only service items */
  hasOnlyServices(): boolean {
    const cart = this.cart();
    if (!cart || cart.items.length === 0) return false;
    return cart.items.every((item) => item.product.product_type === 'service');
  }

  /** Returns true if the cart contains at least one service item */
  hasServiceItems(): boolean {
    const cart = this.cart();
    if (!cart) return false;
    return cart.items.some((item) => item.product.product_type === 'service');
  }

  /** Returns true if the cart contains at least one item that requires booking */
  hasBookableServices(): boolean {
    const cart = this.cart();
    if (!cart?.items) return false;
    return cart.items.some(
      (item: CartItem) => item.product?.requires_booking === true,
    );
  }

  /** Returns the cart items that require booking */
  getBookableItems(): CartItem[] {
    const cart = this.cart();
    if (!cart?.items) return [];
    return cart.items.filter(
      (item: CartItem) => item.product?.requires_booking === true,
    );
  }

  // ========== SHIPPING ==========
  /**
   * `productsGross`: valor vigente de los productos, dicho por el servidor al
   * rechazar una compra. El carrito guarda el precio de cuando se agregó cada
   * producto; con él, el envío gratis y la compra mínima se cotizan igual que
   * se cobran. El cotizador solo usa la suma, así que va en la primera línea.
   */
  getShippingEstimates(
    address: {
      country_code: string;
      state_province?: string;
      city?: string;
      postal_code?: string;
      latitude?: number;
      longitude?: number;
    },
    productsGross?: number,
  ): Observable<any[]> {
    const cart = this.cart();
    if (!cart || cart.items.length === 0) {
      return new Observable((observer) => {
        observer.next([]);
        observer.complete();
      });
    }

    const items = cart.items.map((item: CartItem, index: number) => ({
      product_id: item.product_id,
      quantity: item.quantity,
      weight: (item.product.weight || 0) * item.quantity,
      price:
        productsGross == null
          ? item.total_price
          : index === 0
            ? productsGross
            : 0,
    }));

    const payload = {
      address: address,
      items: items,
    };

    const domainConfig = this.domain_service.getCurrentDomainConfig();
    const storeId = domainConfig?.store_id;

    let params: any = {};
    if (storeId !== undefined && storeId !== null) {
      params.store_id = storeId.toString();
    }

    // Use standard http call.
    // Note: The controller is @Public().
    // If we have an interceptor that adds token, it's fine.
    // We pass store_id as query param as implemented in controller.
    return this.http.post<any[]>(
      `${environment.apiUrl}/shipping/calculate`,
      payload,
      {
        headers: this.getHeaders(), // Keeps store-id in header too, just in case
        params: params,
      },
    );
  }
}
