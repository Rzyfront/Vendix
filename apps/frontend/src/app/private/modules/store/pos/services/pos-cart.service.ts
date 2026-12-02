import { providerDisplayName } from '../../../../../shared/utils/provider-display-name';
import { Injectable, signal, computed, inject, DestroyRef, effect, untracked } from '@angular/core';
import { AsyncSubject, Observable, defer, of, throwError, forkJoin } from 'rxjs';
import {
  catchError,
  delay,
  map,
  tap,
  debounceTime,
  distinctUntilChanged,
  finalize,
  retry,
  switchMap,
} from 'rxjs/operators';
import { toObservable, takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { AuthFacade } from '../../../../../core/store/auth/auth.facade';
import { StoreSettingsFacade } from '../../../../../core/store/store-settings/store-settings.facade';
import {
  CartItem,
  CartItemBooking,
  CartSummary,
  CartState,
  CartDiscount,
  AddToCartRequest,
  AddCustomItemRequest,
  UpdateCartItemRequest,
  UpdateCartItemPriceRequest,
  ApplyDiscountRequest,
  CartValidationError,
  PendingBooking,
  ShippingContext,
  FulfillmentChoice,
  isProducibleProduct,
} from '../models/cart.model';

// Re-export types for component usage
export type {
  AddToCartRequest,
  AddCustomItemRequest,
  CartItem,
  CartState,
  PendingBooking,
  UpdateCartItemPriceRequest,
} from '../models/cart.model';
import { PosCustomer } from '../models/customer.model';
import { PosProductService, Product, PosProductVariant } from './pos-product.service';
import {
  PosStationBookingService,
  createdOrderId,
} from './pos-station-booking.service';
import { PriceResolverService } from '../../../../../shared/services/pricing';
import {
  OptionDeltaParts,
  optionUnitDelta,
  sumOptionDeltaParts,
} from '../../../../../shared/utils/option-pricing.util';
import {
  PriceTier,
  ProductPriceTierOverride,
} from '../../price-tiers/interfaces';
import { PriceTierCacheService } from '../../price-tiers/services/price-tier-cache.service';
import { PosSaleUnitService } from './pos-sale-unit.service';
import { PosApiService } from './pos-api.service';
import {
  resolveLineUnits,
  resolvePromotionTierQuantity,
  WeighedAs,
} from '../utils/line-units.util';
import { buildWithholdingPreviewItems } from '../utils/pos-withholding-preview.util';
import { WithholdingTaxService } from '../../withholding-tax/services/withholding-tax.service';
import { WithholdingPreviewResult } from '../../withholding-tax/interfaces/withholding.interface';
import { CurrencyFormatService } from '../../../../../shared/pipes/currency';
import {
  catalogInclusiveDefault,
  estimateNetBase,
  estimatePriceWithTax,
} from '../../products/utils/product-tax-inclusive.util';
// F-222/F-225 (ADR-16): kernel único de aritmética de dinero compartido con
// el backend — ver `apps/frontend/tsconfig.app.json` (`paths`) para el
// mapeo de `@money-kernel`. Reemplaza `Math.abs(a - b) >= 0.01`, que compara
// en punto flotante y el mismo centavo de diferencia cruza o no el umbral
// según la magnitud de `a`/`b` (payments.service.ts ya migró el espejo
// backend de este mismo gate).
import { differsByAtLeastCents } from '@money-kernel/money-compare';

/**
 * Presentational "faltan N und para el siguiente tramo" hint for an auto-apply
 * quantity_tiered promotion. Derived from cart state + active promotions;
 * carries no money/discount calculation.
 */
/**
 * N2 (PR #1003): un pedido ya guardado (borrador adoptado o editor) se
 * persiste con `PUT /items` / `PUT /editor`, que no venden adiciones. Mismo
 * texto que `OPT_DRAFT_ADD_LOCKED` del servidor.
 */
export const OPTIONS_ON_SAVED_ORDER_MESSAGE =
  'Este pedido ya está guardado: no se le pueden agregar productos con adiciones. Cóbralo o cancélalo y registra las adiciones en un pedido nuevo.';

export interface PromotionTierProgress {
  promotion_id: number;
  name: string;
  /** Units still needed to reach the next tier for the promo's scope. */
  remaining_quantity: number;
  /** Benefit of the next tier ("-X%" / "-$Y"). */
  next_benefit_label: string;
}

@Injectable({
  providedIn: 'root',
})
export class PosCartService {
  private static readonly STORAGE_PREFIX = 'vendix_pos_cart_';
  private static readonly TTL_MS = 4 * 60 * 60 * 1000; // 4 horas

  readonly cartState = signal<CartState>(this.getInitialState());
  readonly loading = signal<boolean>(false);

  private destroyRef = inject(DestroyRef);
  private withholdingService = inject(WithholdingTaxService);
  private currencyFormat = inject(CurrencyFormatService);
  private saleUnitService = inject(PosSaleUnitService);
  private priceTierCache = inject(PriceTierCacheService);
  private authFacade = inject(AuthFacade);
  private storeSettingsFacade = inject(StoreSettingsFacade);
  private stationBookings = inject(PosStationBookingService);

  /** Only an explicit store opt-in permits negative sellable stock. */
  readonly allowNegativeStock = computed(
    () => this.storeSettingsFacade.settings()?.inventory?.allow_negative_stock === true,
  );

  constructor(
    private productService: PosProductService,
    private priceResolver: PriceResolverService,
    private posApi: PosApiService,
  ) {
    this.initWithholdingPreview();
    this.initPersistence();
  }

  private initPersistence(): void {
    // QUI-806 — la hidratación se dispara SOLO cuando cambia la tienda
    // activa. Antes este effect leía `cartState().items.length` en el cuerpo
    // de la condición, lo que hacía que Angular lo re-registrara como
    // dependencia y se re-evaluara con cada add/remove. La secuencia
    // problemática era:
    //   1. Usuario elimina el último producto.
    //   2. `cartState.set({items: []})` re-evalúa el effect SINCRONAMENTE.
    //   3. `items.length === 0` → entra a la rama de hidratación.
    //   4. `loadFromStorage()` lee el valor PREVIO de localStorage
    //      (el debounce de 250ms del save aún no disparó).
    //   5. `cartState.set(saved)` restaura el item eliminado.
    //   6. 250ms después, `saveToStorage` persiste el item restaurado.
    // Resultado: toast "producto eliminado" pero el carrito no se vacía.
    //
    // Fix: la verificación `items.length === 0` queda como GUARD dentro del
    // effect (envuelta en `untracked` para no registrar la dependencia),
    // pero el ÚNICO disparador es el cambio de tienda. El cart vacío
    // del usuario ya no re-hidrata.
    effect(() => {
      const store = this.authFacade.userStore();
      untracked(() => {
        if (!store?.id) return;
        if (this.cartState().items.length > 0) return; // No pisar carrito activo
        const saved = this.loadFromStorage();
        if (saved?.items && saved.items.length > 0) {
          this.cartState.set(saved);
        }
      });
    });

    // Guardar automáticamente cambios en el carrito
    toObservable(this.cartState)
      .pipe(
        debounceTime(250),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe((state) => {
        this.saveToStorage(state);
      });
  }

  private getStorageKey(): string | null {
    const storeId = this.authFacade.userStore()?.id;
    if (!storeId) return null;
    return `${PosCartService.STORAGE_PREFIX}${storeId}`;
  }

  private saveToStorage(state: CartState): void {
    if (typeof localStorage === 'undefined') return;
    const key = this.getStorageKey();
    if (!key) return;

    if (!state.items || state.items.length === 0) {
      localStorage.removeItem(key);
      return;
    }

    try {
      const payload = {
        state,
        savedAt: Date.now(),
        storeId: this.authFacade.userStore()?.id,
      };
      localStorage.setItem(key, JSON.stringify(payload));
    } catch {
      // Ignorar fallos de cuota o serialización
    }
  }

  private loadFromStorage(): CartState | null {
    if (typeof localStorage === 'undefined') return null;
    const key = this.getStorageKey();
    if (!key) return null;

    try {
      const raw = localStorage.getItem(key);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (!parsed || !parsed.state || !parsed.savedAt) return null;

      // Validar TTL de expiración
      if (Date.now() - parsed.savedAt > PosCartService.TTL_MS) {
        localStorage.removeItem(key);
        return null;
      }

      // Validar coincidencia de tienda
      const currentStoreId = this.authFacade.userStore()?.id;
      if (currentStoreId && parsed.storeId && parsed.storeId !== currentStoreId) {
        return null;
      }

      let loadedCustomer = parsed.state.customer;
      if (loadedCustomer) {
        const full = [loadedCustomer.first_name, loadedCustomer.last_name].filter(Boolean).join(' ').trim();
        loadedCustomer = {
          ...loadedCustomer,
          name:
            loadedCustomer.name?.trim() ||
            full ||
            loadedCustomer.legal_name?.trim() ||
            loadedCustomer.business_name?.trim() ||
            loadedCustomer.email?.trim() ||
            'Cliente',
        };
      }

      return {
        ...parsed.state,
        customer: loadedCustomer,
        createdAt: parsed.state.createdAt ? new Date(parsed.state.createdAt) : new Date(),
        updatedAt: parsed.state.updatedAt ? new Date(parsed.state.updatedAt) : new Date(),
      };
    } catch {
      return null;
    }
  }

  public clearStorage(): void {
    if (typeof localStorage === 'undefined') return;
    const key = this.getStorageKey();
    if (key) {
      localStorage.removeItem(key);
    }
  }

  /**
   * Reactive withholding preview (role='suffered' — the CUSTOMER retains us on
   * a sale). Listens to the cart and fires the backend preview ONLY when the
   * withholding inputs actually change (customer, base subtotal, IVA), with a
   * debounce + switchMap to avoid spamming the endpoint and to cancel stale
   * in-flight requests. The backend is the single source of truth; we just
   * store the resolved `total_withholding` on the summary. Never throws — a
   * failed preview leaves the cart total untouched (withholding 0).
   */
  private initWithholdingPreview(): void {
    toObservable(this.cartState)
      .pipe(
        map((state) => {
          const customerId = Number(state.customer?.id ?? 0) || 0;
          const base = Number(state.summary.subtotal ?? 0) || 0;
          const ivaAmount = Number(state.summary.taxAmount ?? 0) || 0;
          // QUI-576 — ver la limitación con promociones por producto/categoría
          // documentada en `buildWithholdingPreviewItems`.
          const items = buildWithholdingPreviewItems(state.items, ivaAmount);
          return { customerId, base, ivaAmount, items };
        }),
        distinctUntilChanged(
          (a, b) =>
            a.customerId === b.customerId &&
            a.base === b.base &&
            a.ivaAmount === b.ivaAmount &&
            JSON.stringify(a.items) === JSON.stringify(b.items),
        ),
        debounceTime(300),
        switchMap(({ customerId, base, ivaAmount, items }) => {
          // No counterparty or no base → no call, reset to 0.
          if (customerId <= 0 || base <= 0) {
            return of({ lines: [], total_withholding: 0 });
          }
          return this.withholdingService.previewWithholding({
            role: 'suffered',
            customer_id: customerId,
            base,
            ivaAmount,
            // QUI-576 — bienes y servicios aparte, igual que el cobro: el
            // POS cobra el neto (total − esta retención).
            ...(items.length > 0 ? { items } : {}),
          });
        }),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe((result) => this.applyWithholdingToSummary(result));
  }

  /** Patch the current summary with the backend-resolved withholding. */
  private applyWithholdingToSummary(result: WithholdingPreviewResult): void {
    const current = this.cartState();
    const amount = Number(result?.total_withholding ?? 0) || 0;
    const lines = result?.lines ?? [];
    // QUI-audit-round-1 — compare by `total_withholding` only (not by line
    // count). Counting lines is a proxy that gets out of sync when the
    // backend de-duplicates, drops zero-amount lines, or returns the same
    // total split differently. The amount is the only canonical signal.
    if ((current.summary.withholdingAmount ?? 0) === amount) {
      return; // No-op: avoids a redundant signal write / re-render loop.
    }
    this.cartState.set({
      ...current,
      summary: {
        ...current.summary,
        withholdingAmount: amount,
        withholdingLines: lines,
      },
    });
  }

  // Observable getters — historical shape kept for NgRx bridge consumers
  // that already subscribe. Internally we drive everything off `computed`
  // signals so cart mutations don't re-fire every effect (toObservable re-
  // emits on every signal write, including unrelated tax recalcs). The
  // public observable getters are now thin `.subscribe()` wrappers around
  // the signals, exposing the same `Observable<T>` shape for compatibility.
  get cartState$(): Observable<CartState> {
    return toObservable(this.cartState);
  }

  get items(): Observable<CartItem[]> {
    return toObservable(this.cartItems);
  }

  get customer(): Observable<PosCustomer | null> {
    return toObservable(this.cartCustomer);
  }

  get summary(): Observable<CartSummary> {
    return toObservable(this.cartSummary);
  }

  get loading$(): Observable<boolean> {
    return toObservable(this.loading);
  }

  get isEmpty(): Observable<boolean> {
    return toObservable(this.cartIsEmpty);
  }

  // ── Projected signals (read-only, exposed for template consumers) ──
  // Qui-audit-round-1 — these are the primary signal-based projections of
  // cart state. They derive from `cartState` but only re-emit when the
  // specific projection changes, so unrelated cart mutations (e.g. a new
  // withholding total) don't fire unrelated consumers.
  readonly cartItems = computed<CartItem[]>(() => this.cartState().items);
  readonly cartCustomer = computed<PosCustomer | null>(
    () => this.cartState().customer,
  );
  readonly cartSubtotal = computed<number>(
    () => this.cartState().summary.subtotal,
  );
  readonly cartTax = computed<number>(
    () => this.cartState().summary.taxAmount,
  );
  readonly cartSummary = computed<CartSummary>(() => this.cartState().summary);
  readonly cartIsEmpty = computed<boolean>(
    () => this.cartState().items.length === 0,
  );

  /**
   * Add product to cart
   *
   * QUI-649 — bifurcación por modo:
   *   - Si el carrito está ADOPTADO (`linkedOrderId` presente), los items se
   *     persisten inmediatamente vía `PUT /store/orders/:id/items` y el
   *     state local se re-sincroniza desde la respuesta del backend. El
   *     carrito deja de ser un espejo cliente: el servidor es la fuente de
   *     verdad.
   *   - Si el carrito es local (`linkedOrderId` null), mantiene el flujo
   *     legacy: mutación in-memory + `applyScannedPresentation` si la línea
   *     vino de un escaneo con tarifa.
   */
  addToCart(request: AddToCartRequest): Observable<CartState> {
    return this.addToCartTracked(request);
  }

  /**
   * `addToCart` that reports, for an adopted order, when its `PUT /items`
   * was sent and when it was saved (QUI-649 r4 P2-1).
   */
  private addToCartTracked(
    request: AddToCartRequest,
    track?: AdoptedPutTracker,
  ): Observable<CartState> {
    // N2 (PR #1003): el pedido guardado no puede llevar adiciones nuevas; sin
    // este corte la línea se guardaba sin ellas, a precio de catálogo.
    if (
      this.cartState().linkedOrderId != null &&
      (request.option_ids?.length ?? 0) > 0
    ) {
      return throwError(() => new Error(OPTIONS_ON_SAVED_ORDER_MESSAGE));
    }

    // Validate request FIRST. Hotfix post-PR-576: el carrito adoptado se
    // saltaba la validación por un early-return mal puesto, así que un
    // cajero podía meter líneas con SKU inválido o stock insuficiente en
    // una orden ya persistida en backend.
    const validationErrors = this.validateAddToCartRequest(request);
    if (validationErrors.length > 0) {
      return throwError(
        () => new Error(validationErrors.map((e) => e.message).join(', ')),
      );
    }

    const adoptedId = this.cartState().linkedOrderId;
    if (adoptedId != null) {
      return this.addItemToAdoptedOrder(request, adoptedId, track);
    }

    return of(request).pipe(
      map((req) => this.processAddToCart(req)),
      tap((newState) => this.cartState.set(newState)),
      switchMap((newState) =>
        request.scannedPriceTierId != null
          ? this.applyScannedPresentation(newState, request)
          : of(newState),
      ),
    );
  }

  /**
   * QUI-648 — el código pistoleado pertenece a una presentación del producto,
   * así que la línea entra con esa presentación ya puesta. El cajero no la
   * elige: el código de barras vino justo a resolver en qué unidad se vende.
   *
   * Si la tarifa no se puede resolver (catálogo caído, tarifa desactivada), la
   * línea queda con la tarifa por defecto en vez de romper la venta: pistolear
   * nunca puede terminar en un carrito vacío.
   */
  private applyScannedPresentation(
    state: CartState,
    request: AddToCartRequest,
  ): Observable<CartState> {
    const tierId = Number(request.scannedPriceTierId);
    const productId = Number(request.product.id);
    const target = state.items.find(
      (item) =>
        String(item.product.id) === String(request.product.id) &&
        item.applied_price_tier_id == null,
    );
    if (!Number.isFinite(tierId) || !Number.isFinite(productId) || !target) {
      return of(state);
    }

    // Matriz de permisos POS→price-tiers (paso 1 plan POS-stitch; backend:
    // price-tiers.controller.ts @Controller('store/price-tiers'), vía
    // PriceTierCacheService → PriceTiersService). El POS solo lee:
    // - getActiveTiers → GET /store/price-tiers → 'store:price-tiers:read'
    // - getProductOverrides → GET /store/price-tiers/products/:id/overrides
    //   → 'store:price-tiers:read'
    // (Mismos 2 endpoints consumen pos-cart.component.ts y
    // pos-cart-modal.component.ts vía el mismo caché.)
    return forkJoin({
      tiers: this.priceTierCache.getActiveTiers(),
      overrides: this.priceTierCache.getProductOverrides(productId),
    }).pipe(
      switchMap(({ tiers, overrides }) => {
        const tier = tiers.find((candidate) => candidate.id === tierId) ?? null;
        if (!tier) return of(this.cartState());
        return this.applyTierToCartItem(
          target.id,
          tier,
          (overrides ?? []).filter(
            (override) => override.price_tier_id === tierId,
          ),
        );
      }),
      catchError(() => of(this.cartState())),
    );
  }

  /**
   * Add a billable custom item to the cart.
   */
  addCustomItem(request: AddCustomItemRequest): Observable<CartState> {
    return of(request).pipe(
      map((req) => this.processAddCustomItem(req)),
      tap((newState) => this.cartState.set(newState)),
    );
  }

  /**
   * Update cart item quantity
   */
  updateCartItem(request: UpdateCartItemRequest): Observable<CartState> {
    return of(request).pipe(
      map((req) => this.processUpdateCartItem(req)),
      tap((newState) => this.cartState.set(newState)),
    );
  }

  /**
   * QUI-999 — records the cashier's "Del stock / A producción" choice on a
   * cart line. Sent per item as `fulfillment_destination` at payment.
   */
  setFulfillmentChoice(
    itemId: string,
    choice: FulfillmentChoice,
  ): Observable<CartState> {
    return of({ itemId, choice }).pipe(
      map(({ itemId: id, choice: value }) => {
        const currentState = this.cartState();
        return {
          ...currentState,
          items: currentState.items.map((item) =>
            item.id === id ? { ...item, fulfillmentChoice: value } : item,
          ),
          updatedAt: new Date(),
        };
      }),
      tap((newState) => this.cartState.set(newState)),
    );
  }

  /**
   * Apply (or clear, with `tier === null`) a price tier on a specific cart
   * item. Recomputes `unitPrice`, `finalPrice`, `totalPrice` and tax via
   * `PriceResolverService.resolveWithTier`.
   *
   * @param itemId         Cart item id.
   * @param tier           Selected tier, or null to revert to default cascade.
   * @param tierOverrides  Override rows for the product that match `tier.id`
   *                       (caller pre-filters; pass [] if none).
   */
  applyTierToCartItem(
    itemId: string,
    tier: PriceTier | null,
    tierOverrides: ProductPriceTierOverride[] = [],
  ): Observable<CartState> {
    return of({ itemId, tier, tierOverrides }).pipe(
      map((args) => this.processApplyTierToCartItem(args)),
      tap((newState) => this.cartState.set(newState)),
    );
  }

  /**
   * Aplica (o quita, con `tier === null`) una tarifa en varias líneas a la vez:
   * la tarifa preferencial del cliente. Carga una vez los overrides de cada
   * producto y reutiliza `processApplyTierToCartItem`, el mismo cálculo del
   * selector por línea. Las líneas que ya no están en el carrito se ignoran.
   */
  applyTierToCartItems(
    itemIds: string[],
    tier: PriceTier | null,
  ): Observable<CartState> {
    const items = this.cartState().items.filter((item) =>
      itemIds.includes(item.id),
    );
    const productIds = [
      ...new Set(
        items
          .map((item) => Number(item.product.id))
          .filter((id) => Number.isFinite(id) && id > 0),
      ),
    ];
    const overrides$ =
      tier && productIds.length > 0
        ? forkJoin(
            productIds.map((id) => this.priceTierCache.getProductOverrides(id)),
          ).pipe(
            map((rows) =>
              rows
                .flat()
                .filter((override) => override.price_tier_id === tier.id),
            ),
          )
        : of([] as ProductPriceTierOverride[]);

    return overrides$.pipe(
      map((overrides) => {
        for (const item of items) {
          if (!this.cartState().items.some((line) => line.id === item.id)) {
            continue;
          }
          const productId = Number(item.product.id);
          this.cartState.set(
            this.processApplyTierToCartItem({
              itemId: item.id,
              tier,
              tierOverrides: overrides.filter(
                (override) => override.product_id === productId,
              ),
            }),
          );
        }
        return this.cartState();
      }),
    );
  }

  updateCartItemPrice(
    request: UpdateCartItemPriceRequest,
  ): Observable<CartState> {
    return of(request).pipe(
      map((req) => this.processUpdateCartItemPrice(req)),
      tap((newState) => this.cartState.set(newState)),
    );
  }

  /**
   * Remove item from cart
   *
   * QUI-649 — bifurcación por modo (paridad con `addToCart`): con carrito
   * adoptado el servidor es la fuente de verdad y la línea debe borrarse vía
   * `PUT /store/orders/:id/items`; el mutar-solo-local mostraba toast de éxito
   * pero la línea sobrevivía en el backend y reaparecía al resincronizar.
   */
  removeFromCart(itemId: string): Observable<CartState> {
    // QUI-970 — a station line scheduled here already holds an orderless
    // booking; dropping the line must release it (see releaseStationBookings).
    const orphanIds = this.stationBookings.posCreatedBookingIds(
      this.cartState().items.filter((item) => item.id === itemId),
    );
    const adoptedId = this.cartState().linkedOrderId;
    if (adoptedId != null) {
      // QUI-649 (P3-1) — the PUT /items without the line already cancels its
      // booking server-side; a second cancel only fails (cancelled →
      // cancelled), so just stop tracking it. The last line goes through
      // clearCart (no PUT): there the booking is still cancelled here.
      const viaPut = this.cartState().items.some((item) => item.id !== itemId);
      return this.removeItemFromAdoptedOrder(itemId, adoptedId).pipe(
        tap(() =>
          viaPut
            ? this.stationBookings.forget(orphanIds)
            : this.releaseStationBookings(orphanIds),
        ),
      );
    }
    return of(itemId).pipe(
      map((id) => this.processRemoveFromCart(id)),
      tap((newState) => this.cartState.set(newState)),
      tap(() => this.releaseStationBookings(orphanIds)),
    );
  }

  /**
   * QUI-970 — the cashier empties the cart without charging ("Vaciar").
   * Cancels the orderless station bookings this POS created for its lines,
   * then runs the regular `clearCart()`. Not used by the flows that hand
   * the cart elsewhere (table, station account, kitchen), which call
   * `clearCart()` directly.
   */
  abandonCart(): Observable<CartState> {
    const orphanIds = this.stationBookings.posCreatedBookingIds(
      this.cartState().items,
    );
    // The cancel runs on its own subscription (not tied to the caller), as
    // before; its result is only read to warn the cashier.
    const failed$ = new AsyncSubject<number[]>();
    this.stationBookings.cancelOrphanBookings(orphanIds).subscribe(failed$);
    return forkJoin([failed$, this.clearCart()]).pipe(
      switchMap(([notCancelled, state]) =>
        // QUI-649 (r3 P3-3): the cart is emptied, but a booking stayed alive.
        notCancelled.length > 0
          ? throwError(
              () =>
                new StationBookingCartError(
                  'Carrito vaciado, pero la reserva no se pudo cancelar y sigue ocupando la estación: cancélala desde Reservas.',
                ),
            )
          : of(state),
      ),
    );
  }

  /**
   * QUI-970 — cancels the given POS-created station bookings and drops
   * them from `pendingBookings`, so neither the agenda keeps a ghost
   * appointment nor the pay guard counts them for another line.
   */
  private releaseStationBookings(ids: ReadonlyArray<number>): void {
    if (ids.length === 0) return;
    const current = this.cartState();
    this.cartState.set({
      ...current,
      pendingBookings: current.pendingBookings.filter((b) => !ids.includes(b.id)),
      updatedAt: new Date(),
    });
    this.stationBookings.cancelOrphanBookings(ids).subscribe();
  }

  /**
   * Clear entire cart
   *
   * QUI-649 — si el carrito está adoptado, primero intentamos liberar la
   * orden del backend (releaseAdoptedOrder); luego reseteamos el state local
   * al estado inicial. Si está libre, el comportamiento es idéntico al
   * legacy.
   */
  clearCart(): Observable<CartState> {
    const adoptedId = this.cartState().linkedOrderId;
    const adoptedNumber = this.cartState().linkedOrderNumber;
    const reset$ = this.resetCartState();

    if (adoptedId == null) {
      return reset$;
    }

    return this.releaseAdoptedOrder(adoptedId, adoptedNumber).pipe(
      switchMap(() => reset$),
    );
  }

  /**
   * A successful charge has already finalized the adopted order. Clear only
   * local cart state: `clearCart()` is the abandonment action and would call
   * `flow/cancel` against the newly paid order.
   */
  clearCartAfterCompletedSale(): Observable<CartState> {
    return this.resetCartState();
  }

  private resetCartState(): Observable<CartState> {
    return of(null).pipe(
      map(() => this.getInitialState()),
      tap((newState) => {
        this.cartState.set(newState);
        this.clearStorage();
        // QUI-970 — once the cart resets, its station bookings are either
        // charged (linked to the order) or already cancelled.
        this.stationBookings.forgetAll();
      }),
    );
  }

  /**
   * Cuenta los cambios de cliente hechos por el cajero (`setCustomer`). La
   * hidratación desde localStorage y la carga de una orden fijan el cliente
   * sin pasar por aquí, así el POS distingue "eligió otro cliente" de "se
   * restauró el carrito" (aviso de tarifa preferencial, S6).
   */
  readonly customerSelectionCount = signal(0);

  /**
   * Set customer for cart
   */
  setCustomer(customer: PosCustomer | null): Observable<CartState> {
    return of(customer).pipe(
      map((cust) => {
        let normalizedCust = cust;
        if (cust) {
          const full = [cust.first_name, cust.last_name].filter(Boolean).join(' ').trim();
          normalizedCust = {
            ...cust,
            name:
              cust.name?.trim() ||
              full ||
              (cust as any).legal_name?.trim() ||
              (cust as any).business_name?.trim() ||
              cust.email?.trim() ||
              'Cliente',
          };
        }
        const currentState = this.cartState();
        return {
          ...currentState,
          customer: normalizedCust,
          updatedAt: new Date(),
        };
      }),
      tap((newState) => {
        this.customerSelectionCount.update((count) => count + 1);
        this.cartState.set(newState);
      }),
    );
  }

  /**
   * Update cart notes
   */
  updateNotes(notes: string): Observable<CartState> {
    return of(notes).pipe(
      map((note) => {
        const currentState = this.cartState();
        return {
          ...currentState,
          notes: note.trim(),
          updatedAt: new Date(),
        };
      }),
      tap((newState) => this.cartState.set(newState)),
    );
  }

  /**
   * Apply discount to cart
   */
  applyDiscount(request: ApplyDiscountRequest): Observable<CartState> {
    // Validate discount
    const validationErrors = this.validateDiscountRequest(request);
    if (validationErrors.length > 0) {
      return throwError(
        () => new Error(validationErrors.map((e) => e.message).join(', ')),
      );
    }

    return of(request).pipe(
      map((req) => this.processApplyDiscount(req)),
      tap((newState) => this.cartState.set(newState)),
    );
  }

  /**
   * Remove discount from cart
   */
  removeDiscount(discountId: string): Observable<CartState> {
    return of(discountId).pipe(
      map((id) => this.processRemoveDiscount(id)),
      tap((newState) => this.cartState.set(newState)),
    );
  }

  /**
   * Load items from an existing order into the cart for editing
   *
   * Phase D.1 / CP-POS-CREAR-EDITAR-COBRAR-001:
   *  - Use the embedded `order.order_items[].products` (and `product_variants`)
   *    returned by `GET /store/orders/:id` FIRST. The response is already
   *    authoritative for the editor: variant, SKU, price tier, image, taxes.
   *  - Only fetch a missing product via `productService.getProductById` as a
   *    FALLBACK when the embedded snapshot is absent (legacy payloads, custom
   *    items, or a stale cache).
   *  - If a fetch fails AND the embedded snapshot is also missing, surface a
   *    TYPED error (`errorCode: 'POS_PRODUCT_HYDRATION_FAILED'`) so the cashier
   *    sees a real reason rather than a silent stub.
   *  - Restore `linkedOrderId` / `linkedOrderNumber` from the order metadata.
   *  - Restore `notes` (public) and `internal_notes` (staff-only).
   *  - Restore `appliedDiscounts` from `order.order_promotions`.
   *  - Restore `appliedCoupon` from `order.coupons` / `order.coupon_code`.
   *  - Restore `customer` from `order.users` (NOT from cartState default).
   *  - F-FLETE: restore `shippingContext` (delivery_type + ids + costo). Ver
   *    {@link buildShippingContextFromOrder}.
   */
  loadFromOrder(order: any): Observable<CartState> {
    return this.hydrateOrderState(order, true);
  }

  /**
   * Body of `loadFromOrder`. `commit: false` builds the state without
   * touching `cartState` (QUI-649: the station-booking adoption keeps the
   * local cart live until the order holds every line).
   */
  private hydrateOrderState(order: any, commit: boolean): Observable<CartState> {
    if (!order?.order_items || order.order_items.length === 0) {
      // Even on an empty order, persist the linked order metadata so the editor
      // can navigate back / stay in edit mode without losing context.
      // Round 3 MAJOR #2 — also restore `internal_notes` (staff-only). The
      // main branch already does it via `buildLoadedCartState`; the empty
      // branch used to drop it, which meant editing an empty/zero-item order
      // silently reset the staff note.
      // Round 8 — empty-order branch was also missing the cartState.set; the
      // signal never picked up the linked metadata. Same fix as the embedded
      // fast-path: push the value to the signal before returning.
      const linkedState = this.getInitialState();
      const built = {
        ...linkedState,
        linkedOrderId: order?.id ?? null,
        linkedOrderNumber: order?.order_number ?? null,
        notes: order?.notes ?? '',
        internalNotes: order?.internal_notes ?? '',
        appliedDiscounts: this.mapOrderPromotionsToDiscounts(order),
        appliedCoupon: this.mapOrderCouponsToAppliedCoupon(order),
        customer: this.mapOrderUsersToCustomer(order),
        summary: this.calculateSummary([], this.mapOrderPromotionsToDiscounts(order)),
        // F-FLETE — la rama vacía también repone el envío: editar una orden
        // sin líneas no puede ser la puerta trasera que borra el flete.
        shippingContext: this.buildShippingContextFromOrder(order),
        updatedAt: new Date(),
      };
      if (commit) this.cartState.set(built);
      return of(built);
    }

    // Phase D.1: prefer the embedded product snapshot from the order response.
    // The order was already loaded with its include set; a per-line GET now
    // would be N+1 and unnecessary. Only fall back when the embedded snapshot
    // is missing — the response shape varies between backends, so accept any of
    // the well-known embedded keys.
    const missingProductIds: string[] = [];
    const initialItems: Array<{ item: any; product: Product | null }> =
      order.order_items.map((item: any) => {
        const embedded = this.extractEmbeddedProduct(item);
        return { item, product: embedded };
      });

    for (const { item, product } of initialItems) {
      if (!product && item.product_id && !String(item.product_id).startsWith('custom-')) {
        missingProductIds.push(String(item.product_id));
      }
    }

    if (missingProductIds.length === 0) {
      // Round 8 — embedded fast-path used to return the loaded state without
      // pushing it to the cartState signal, which left it stale and the
      // editor's cart empty. Mirror the fallback-path tap so the signal picks
      // up the value before the observable completes.
      const built = this.buildLoadedCartState(order, initialItems);
      if (commit) this.cartState.set(built);
      return of(built);
    }

    // Fallback: fetch only the genuinely missing products. Deduplicate so the
    // same id is only requested once (still one call per unique missing id —
    // the realistic case is one or two, not the full cart).
    const uniqueMissing = Array.from(new Set(missingProductIds));
    const fallbackRequests: Observable<{ id: string; product: Product | null }>[] =
      uniqueMissing.map((id) =>
        this.productService.getProductById(id).pipe(
          map((product: Product | null) => ({ id, product })),
          catchError(() => of({ id, product: null as Product | null })),
        ),
      );

    return forkJoin(fallbackRequests).pipe(
      map((fetched) => {
        const byId = new Map<string, Product | null>();
        for (const { id, product } of fetched) byId.set(id, product);

        const stillMissing: string[] = [];
        const resolved: Array<{ item: any; product: Product | null }> =
          initialItems.map(({ item, product }) => {
            if (product) return { item, product };
            const id = item.product_id ? String(item.product_id) : null;
            if (!id || id.startsWith('custom-')) return { item, product: null };
            const fetchedProduct = byId.get(id) ?? null;
            if (!fetchedProduct) stillMissing.push(id);
            return { item, product: fetchedProduct };
          });

        if (stillMissing.length > 0) {
          // Typed surface: do not silently stub. The POS shows a real reason.
          throw this.buildHydrationError(stillMissing);
        }

        return this.buildLoadedCartState(order, resolved);
      }),
      tap((newState) => {
        if (commit) this.cartState.set(newState);
      }),
      catchError((err) => {
        if (err && (err as any).errorCode) {
          return throwError(() => err);
        }
        // Defensive: wrap any unexpected throw with the typed code.
        return throwError(() =>
          this.buildHydrationError(missingProductIds),
        );
      }),
    );
  }

  /**
   * Pull the product snapshot embedded in an order item.
   *
   * The Prisma include shape varies (`products`, `product`, `item.product`),
   * and the backend may also stash `product_variants` under the same key. We
   * accept any of those so the loader is resilient to response-shape changes.
   */
  private extractEmbeddedProduct(item: any): Product | null {
    if (!item) return null;
    const candidates = [item.products, item.product, item.item_product];
    for (const c of candidates) {
      if (c && typeof c === 'object' && (c.id || c.sku || c.name)) {
        // GET /orders/:id embeds Prisma's product row (`stock_quantity`),
        // while the POS cart consumes its own normalized `stock` field. A
        // bare cast made every adopted draft look like stock=0, producing a
        // false oversell warning even when the grid showed availability.
        const stock = Number(c.stock ?? c.available_stock ?? c.stock_quantity ?? 0);
        return {
          ...c,
          id: String(c.id),
          stock,
          available_stock: Number(c.available_stock ?? c.stock_quantity ?? stock),
          product_variants: Array.isArray(c.product_variants)
            ? c.product_variants.map((variant: any) => ({
                ...variant,
                stock: Number(variant.stock ?? variant.available_stock ?? variant.stock_quantity ?? 0),
              }))
            : [],
        } as Product;
      }
    }
    return null;
  }

  /**
   * Build a typed error for product hydration failure. Mirrors the
   * `POS_*_001` family so the cashier sees a real reason, not a silent stub.
   */
  private buildHydrationError(missingIds: string[]): Error {
    const wrapped = new Error(
      `No se pudieron cargar ${missingIds.length} producto(s) de la orden. Revisa la conexión e inténtalo de nuevo.`,
    ) as Error & { errorCode: string; details: { missing_product_ids: string[] } };
    wrapped.errorCode = 'POS_PRODUCT_HYDRATION_FAILED';
    wrapped.details = { missing_product_ids: missingIds };
    return wrapped;
  }

  /**
   * Construct the loaded CartState from resolved items + order metadata.
   * Centralized so the empty-order branch and the populated branch stay
   * byte-identical for the metadata fields.
   */
  private buildLoadedCartState(
    order: any,
    resolved: Array<{ item: any; product: Product | null }>,
  ): CartState {
    const discounts = this.mapOrderPromotionsToDiscounts(order);
    // QUI-649 (r3 P1-1) — `order.bookings` also lists cancelled bookings
    // (a line removed by PUT /items keeps its cancelled booking on the
    // order). Only live ones may reach a line or the payment ids: the PUT
    // rejects any other `booking_id` (SERVICE_BOOKING_001).
    const bookingRows = (Array.isArray(order?.bookings) ? order.bookings : []).filter(
      isLiveOrderBooking,
    );
    const pendingBookings = bookingRows.map((b: any) => ({
      id: Number(b.id || 0),
      booking_number: b.booking_number || '',
      product_id: Number(b.product_id || 0),
      product_name: b.product?.name || b.product_name || '',
      product_variant_id: b.product_variant_id ? Number(b.product_variant_id) : undefined,
      customer_id: Number(b.customer_id || 0),
      date: (b.date ? String(b.date) : '').slice(0, 10),
      start_time: b.start_time || '',
      end_time: b.end_time || '',
      provider_name:
        providerDisplayName(b.provider) || undefined,
      service_location_type: b.service_location_type || 'shop',
      notes: b.notes || '',
      cart_item_id: b.cart_item_id || undefined,
    }));

    // QUI-649 (P1-2) — `order_items` carries no booking id; the order's
    // `bookings` are assigned to its lines, each booking at most once, so
    // two lines of the same station service keep two different bookings.
    const lineBookings = assignOrderBookingsToLines(
      resolved.map(({ item }) => item),
      bookingRows,
    );
    const cartItems: CartItem[] = resolved.map(({ item, product }, index) => {
      const cartItem = this.mapOrderItemToCartItem(item, product);
      let matchedBooking = lineBookings[index];

      if (!matchedBooking && (item.notes || item.description)) {
        const text = String(item.notes || item.description || '');
        const match = text.match(/\[BOOKING:(\{.*?\})\]/);
        if (match && match[1]) {
          try {
            const parsed = JSON.parse(match[1]);
            matchedBooking = {
              ...parsed,
              product_id: Number(item.product_id ?? parsed.product_id),
              product_variant_id: item.product_variant_id ?? parsed.product_variant_id ?? null,
            };
          } catch (e) {
            // ignore malformed JSON
          }
        }
      }

      if (matchedBooking) {
        cartItem.booking = {
          booking_id: matchedBooking.id ?? matchedBooking.booking_id ?? 0,
          provider_id: matchedBooking.provider_id,
          provider_name:
            providerDisplayName(matchedBooking.provider) ||
            matchedBooking.provider_name ||
            undefined,
          date: (matchedBooking.date ? String(matchedBooking.date) : '').slice(0, 10),
          start_time: matchedBooking.start_time || '',
          end_time: matchedBooking.end_time || '',
          notes: matchedBooking.notes || '',
          service_location_type: matchedBooking.service_location_type || 'shop',
          // QUI-649 (P1-1): keep the station when the row carries it.
          ...(matchedBooking.station_id != null
            ? { station_id: Number(matchedBooking.station_id) }
            : {}),
        };

        if (
          !pendingBookings.some(
            (pb: any) =>
              pb.product_id === Number(item.product_id) &&
              pb.date === cartItem.booking?.date &&
              pb.start_time === cartItem.booking?.start_time,
          )
        ) {
          pendingBookings.push({
            id: Number(cartItem.booking.booking_id || 0),
            booking_number: matchedBooking.booking_number || '',
            product_id: Number(item.product_id || 0),
            product_name: product?.name || item.product_name || '',
            product_variant_id: item.product_variant_id
              ? Number(item.product_variant_id)
              : undefined,
            customer_id: Number(order.customer_id || 0),
            date: cartItem.booking.date,
            start_time: cartItem.booking.start_time,
            end_time: cartItem.booking.end_time,
            provider_name: cartItem.booking.provider_name,
            service_location_type: cartItem.booking.service_location_type,
            notes: cartItem.booking.notes,
            cart_item_id: `cart-${item.id}`,
          });
        }
      }
      return cartItem;
    });

    return {
      items: cartItems,
      customer: this.mapOrderUsersToCustomer(order),
      notes: order?.notes ?? '',
      internalNotes: order?.internal_notes ?? '',
      appliedDiscounts: discounts,
      appliedCoupon: this.mapOrderCouponsToAppliedCoupon(order),
      pendingBookings,
      summary: this.calculateSummary(cartItems, discounts),
      createdAt: new Date(),
      updatedAt: new Date(),
      // Phase D.1 — preserve the linked-order context across the load. This
      // makes the cart "in flight" against an existing order until the cashier
      // explicitly clears it; the editor uses this for re-load + save.
      linkedOrderId: order?.id ?? null,
      linkedOrderNumber: order?.order_number ?? null,
      // F-FLETE — snapshot de fulfillment. Sin él el carril vivo de edición
      // no tiene contra qué comparar y rearma el envío desde cero.
      shippingContext: this.buildShippingContextFromOrder(order),
    };
  }

  /**
   * F-FLETE — snapshot de fulfillment de la orden que se está editando.
   *
   * `GET /store/orders/:id` ya trae los seis campos; el POS los descartaba y
   * el shell terminaba mandando `delivery_type: 'pickup'` con el envío
   * ausente. El editor del backend lee `shipping_cost` ausente como CERO
   * (`orders.service.ts:1931` → `:3071`) y ese cero ENTRA al `grand_total`
   * (`:2292`): reabrir un borrador con flete le borraba el flete y el cajero
   * leía "Orden actualizada correctamente".
   *
   * Normalización:
   *  - Ids: sólo enteros positivos; cualquier otra cosa es `null`. El DTO los
   *    valida con `@IsInt() @Min(1)`, así que un 0 o un `NaN` sería un 400.
   *  - Costo: Prisma serializa `Decimal` como STRING (`"12500.50"`). Se
   *    convierte a número conservando los centavos. `null`/`''` se quedan en
   *    `null` — ausencia NO es cero: un `shipping_cost: 0` explícito borraría
   *    el flete, mientras que la clave ausente significa "sin cambio".
   */
  private buildShippingContextFromOrder(order: any): ShippingContext {
    const toId = (value: any): number | null => {
      if (value == null || value === '') return null;
      const n = Number(value);
      return Number.isFinite(n) && n >= 1 ? Math.trunc(n) : null;
    };
    const toMoney = (value: any): number | null => {
      if (value == null || value === '') return null;
      const n = Number(value);
      return Number.isFinite(n) ? n : null;
    };

    const addressId = toId(order?.shipping_address_id);
    // Never fall back to the customer's primary address: it may not be the
    // destination persisted on this order.
    const address = order?.addresses_orders_shipping_address_idToaddresses
      ?? order?.users?.addresses?.find((a: { id: number }) => Number(a.id) === addressId)
      ?? null;
    const method = order?.shipping_method;
    return {
      orderId: toId(order?.id),
      customerId: toId(order?.customer_id ?? order?.users?.id),
      shippingAddress: address ? {
        address_line1: address.address_line1 ?? null,
        address_line2: address.address_line2 ?? null,
        city: address.city ?? null,
        state_province: address.state_province ?? null,
        country_code: address.country_code ?? null,
        postal_code: address.postal_code ?? null,
        phone_number: address.phone_number ?? order?.users?.phone ?? null,
        latitude: toMoney(address.latitude),
        longitude: toMoney(address.longitude),
        municipality_code: address.municipality_code ?? null,
      } : null,
      shippingMethod: method ? {
        id: Number(method.id), name: method.name, type: method.type,
        is_active: method.is_active !== false,
      } : null,
      deliveryType: order?.delivery_type ?? null,
      shippingAddressId: toId(order?.shipping_address_id),
      billingAddressId: toId(order?.billing_address_id),
      shippingMethodId: toId(order?.shipping_method_id),
      shippingRateId: toId(order?.shipping_rate_id),
      shippingCost: toMoney(order?.shipping_cost),
    };
  }

  /**
   * Map an `order.order_promotions[]` row to a CartDiscount. We keep the same
   * shape the rest of the cart already consumes (so the coupon/promo UI works
   * without further conversion on save).
   */
  private mapOrderPromotionsToDiscounts(order: any): CartDiscount[] {
    const rows = Array.isArray(order?.order_promotions) ? order.order_promotions : [];
    return rows
      .filter((row: any) => row && (row.promotion_id || row.id))
      .map((row: any) => ({
        id: 'ORDER_PROMO_' + (row.promotion_id ?? row.id),
        type:
          row.discount_type === 'percentage' || row.type === 'percentage'
            ? 'percentage'
            : 'fixed',
        value: Number(row.discount_percentage ?? row.value ?? 0),
        description:
          row.promotion?.name ??
          row.promotion_name ??
          row.name ??
          `Promoción #${row.promotion_id ?? row.id}`,
        amount: Number(row.discount_amount ?? 0),
        promotion_id: row.promotion_id ?? row.id ?? null,
        is_auto_applied: row.is_auto_applied === true,
      }));
  }

  /**
   * Map the order's coupon use to the cart's `appliedCoupon` shape. We accept
   * either the new `order.coupons[]` join (preferred) or the legacy
   * `order.coupon_code` flat field as fallback.
   */
  private mapOrderCouponsToAppliedCoupon(order: any):
    | {
        id: number;
        code: string;
        discount_type: string;
        discount_value: number;
      }
    | undefined {
    const fromJoin = Array.isArray(order?.coupon_uses)
      ? order.coupon_uses[0]
      : null;
    const couponRow = fromJoin ?? order?.coupon ?? null;
    if (couponRow) {
      return {
        id: Number(couponRow.coupon_id ?? couponRow.id ?? 0) || 0,
        code:
          couponRow.coupon?.code ??
          couponRow.coupon_code ??
          couponRow.code ??
          order?.coupon_code ??
          '',
        discount_type:
          couponRow.coupon?.discount_type ??
          couponRow.discount_type ??
          'FIXED',
        discount_value: Number(
          couponRow.coupon?.discount_value ??
            couponRow.discount_value ??
            0,
        ),
      };
    }
    if (order?.coupon_code) {
      return {
        id: Number(order.coupon_id ?? 0) || 0,
        code: order.coupon_code,
        discount_type: order.coupon_discount_type ?? 'FIXED',
        discount_value: Number(order.coupon_discount_value ?? 0),
      };
    }
    return undefined;
  }

  /**
   * Map `order.users` (the embedded customer) to a PosCustomer. Returns null
   * when the order is anonymous (cashier will be forced to pick one in the
   * editor if `checkout.require_customer_data` is true).
   */
  private mapOrderUsersToCustomer(order: any): PosCustomer | null {
    const u = order?.users ?? order?.customer ?? null;
    if (!u || (!u.id && !u.user_id)) return null;
    const id = Number(u.id ?? u.user_id ?? 0) || 0;
    if (!id) return null;
    const full = [u.first_name, u.last_name].filter(Boolean).join(' ').trim();
    return {
      id,
      name:
        u.name?.trim() ||
        full ||
        u.legal_name?.trim() ||
        u.business_name?.trim() ||
        u.email ||
        'Cliente',
      first_name: u.first_name ?? '',
      last_name: u.last_name ?? '',
      email: u.email ?? '',
      phone: u.phone ?? '',
      document_number: u.document_number ?? '',
      created_at: u.created_at ? new Date(u.created_at) : new Date(),
      updated_at: u.updated_at ? new Date(u.updated_at) : new Date(),
    } as PosCustomer;
  }

  /**
   * Convert one `order.order_items[]` row to a CartItem. The embedded product
   * is preferred; if absent (custom item or stale snapshot), the row's own
   * denormalized fields seed a synthetic Product stub the cart already
   * understands.
   */
  private mapOrderItemToCartItem(item: any, product: Product | null): CartItem {
    const unitPrice = Number(item.unit_price ?? 0);
    const quantity = Number(item.quantity ?? 0);
    const totalPrice = Number(item.total_price ?? unitPrice * quantity);
    const taxAmount = Number(item.tax_amount_item ?? 0) * quantity;

    const cartProduct: Product =
      product ??
      ({
        id:
          item.product_id?.toString() ||
          this.generateCustomProductId(),
        name: item.product_name ?? '',
        sku: item.variant_sku ?? '',
        price: unitPrice,
        final_price: Number(item.final_unit_price ?? unitPrice),
        category: '',
        stock: 9999,
        track_inventory: false,
        minStock: 0,
        isActive: true,
        createdAt: new Date(),
        updatedAt: new Date(),
        has_variants: false,
        product_variants: [],
      } as Product);

    const finalUnitPrice = Number(
      item.final_unit_price ?? totalPrice / Math.max(quantity, 1),
    );

    return {
      id: this.generateItemId(),
      product: cartProduct,
      quantity,
      unitPrice,
      finalPrice: finalUnitPrice,
      totalPrice: finalUnitPrice * quantity,
      taxAmount,
      addedAt: new Date(),
      itemType:
        item.item_type === 'custom' || !item.product_id ? 'custom' : 'product',
      description: item.description || undefined,
      variant_id: item.product_variant_id ?? undefined,
      variant_sku: item.variant_sku ?? undefined,
      variant_attributes: item.variant_attributes ?? undefined,
      variant_display_name: item.variant_display_name ?? undefined,
      variant_image_url: item.variant_image_url ?? undefined,
      isPriceOverridden: item.is_price_overridden === true,
      priceOverrideReason: item.price_override_reason || undefined,
      originalFinalPrice: Number(
        item.catalog_final_price ?? item.final_unit_price ?? finalUnitPrice,
      ),
      // QUI-999 — an edited order keeps the destination the cashier chose; the
      // server honors the client's choice over the persisted one, so a line
      // saved "A producción" must not come back as the default "Del stock".
      ...(item.fulfillment_destination === 'stock' ||
      item.fulfillment_destination === 'production'
        ? { fulfillmentChoice: item.fulfillment_destination }
        : {}),
      ...this.mapOrderItemOptions(item, quantity),
    } as CartItem;
  }

  /**
   * Adiciones guardadas en la línea (borrador): se reponen para que el cobro
   * exija el pedido programado. El precio persistido ya incluye el delta.
   */
  private mapOrderItemOptions(item: any, quantity: number): Partial<CartItem> {
    const rows: any[] = Array.isArray(item.order_item_options) ? item.order_item_options : [];
    if (rows.length === 0) return {};
    const parts: OptionDeltaParts = sumOptionDeltaParts(rows);
    const delta = optionUnitDelta(parts, quantity);
    return {
      option_ids: rows.map((r) => Number(r.option_id)).filter((id) => Number.isFinite(id) && id > 0),
      option_labels: rows.map((r) => String(r.option_name ?? '')),
      option_notes: rows
        .filter((r) => typeof r.note === 'string' && r.note.trim() && Number(r.option_id) > 0)
        .map((r) => ({ option_id: Number(r.option_id), note: String(r.note).trim() })),
      option_delta: delta > 0 ? delta : undefined,
      option_delta_parts: parts,
    };
  }

  /**
   * QUI-649 — Adopt a server-side order as the cart's "current order".
   *
   * Called from `onBookingCreated` when the reservation response includes
   * `booking.order`. The POS replaces its local cart with the server's view
   * of that order: items, summary, customer. From this moment on, mutations
   * to the cart go through `addItemToAdoptedOrder` and eventually
   * `processSaleWithPayment` charges THIS order, not a new one.
   *
   * The cart UI should display the `linkedOrderNumber` so the operator sees
   * they are working against an existing order, not a draft cart.
   */
  adoptOrder(orderId: number): Observable<CartState> {
    this.loading.set(true);
    return this.fetchOrderState(orderId).pipe(
      // Keep the cart in "adopted" mode even if the order has no number yet.
      map((state) => ({
        ...state,
        linkedOrderId: state.linkedOrderId ?? orderId,
        updatedAt: new Date(),
      })),
      tap((newState) => {
        this.cartState.set(newState);
        this.loading.set(false);
      }),
      catchError((err) => {
        this.loading.set(false);
        return throwError(() => err);
      }),
    );
  }

  /**
   * QUI-649 — Push a new item into an adopted order via
   * `PUT /store/orders/:id/items`, then re-sync the local cart from the
   * server's response. The server is the source of truth once an order is
   * adopted; we never mutate the local view optimistically.
   */
  private addItemToAdoptedOrder(
    request: AddToCartRequest,
    orderId: number,
    track?: AdoptedPutTracker,
  ): Observable<CartState> {
    // Build the merged item list (existing items + new line) and push it to
    // the backend. processAddToCart produces the in-memory merged state; we
    // just need its `items` serialized in the shape the backend expects.
    return this.replaceAdoptedOrderItems(
      orderId,
      this.processAddToCart(request).items,
      track,
    );
  }

  /**
   * QUI-649 — replaces the full line list of an adopted order via
   * `PUT /store/orders/:id/items` and re-syncs the cart from the server
   * (the source of truth once an order is adopted). Shared by add, remove
   * and the station-booking adoption.
   */
  private replaceAdoptedOrderItems(
    orderId: number,
    items: CartItem[],
    track?: AdoptedPutTracker,
  ): Observable<CartState> {
    this.loading.set(true);
    const payloadItems = this.serializeItemsForAdoptedOrder(items);
    const pendingBefore = this.cartState().pendingBookings;

    return defer(() => {
      track?.sent();
      return this.posApi.updateOrderItems(orderId, payloadItems);
    }).pipe(
      // QUI-649 (r4 P2-1) — from here the order already holds the new list:
      // a failure below is a failed reload, not a failed save.
      tap(() => track?.applied()),
      switchMap((response: any) => {
        const order = response?.data ?? response;
        if (!order) {
          return throwError(
            () => new Error('Respuesta vacía al actualizar la orden adoptada'),
          );
        }
        // PUT /items returns its transactional snapshot without signed S3
        // URLs. Hydrating from that response strips every existing product
        // image from the cart after adding a line. GET /:id signs the images
        // and is the same authoritative read used when opening the editor.
        return defer(() => this.posApi.getOrderById(String(orderId))).pipe(
          switchMap((freshResponse: any) => {
            const freshOrder = freshResponse?.data ?? freshResponse;
            if (!freshOrder) {
              return throwError(() => new Error('No se pudo recargar la orden editada'));
            }
            return this.loadFromOrder(freshOrder);
          }),
          // QUI-649 (r4 P2-1) — the PUT is already saved: a transient
          // failure of the reload is retried before giving up.
          retry(1),
        );
      }),
      // QUI-649 (P1-3) — the order does not store the schedule of services
      // without station (they are booked after payment): keep it.
      map((fresh) =>
        keepStationOfBookings(
          keepLocalOnlyBookings(fresh, items, pendingBefore),
          items.map((item) => item.booking),
        ),
      ),
      tap((newState) => {
        this.cartState.set(newState);
        this.loading.set(false);
      }),
      catchError((err) => {
        this.loading.set(false);
        return throwError(() => err);
      }),
    );
  }

  /**
   * QUI-649 (P2-2) — persists the booking of a station line and puts it in
   * the cart, compensating on failure. Single entry point for the POS grid
   * and the cart modal:
   *  - Free cart, new booking: the backend creates the booking with its own
   *    order and the POS adopts it, carrying the local cart over
   *    (`adopted`). If the adoption fails the booking is cancelled, and the
   *    backend cancels the order born with it; the local cart stays as is.
   *  - Adopted cart, new line (`line`): the booking is created without an
   *    order and the line goes in by `PUT /items`, which links it
   *    (`added`). If the PUT fails only the booking is cancelled: the
   *    cashier's order is never touched.
   *  - Anything else (rescheduling, or an existing line of an adopted cart):
   *    the booking is saved and the caller attaches it to its line
   *    (`attached`).
   */
  scheduleStationBooking(request: {
    block: Record<string, any>;
    fallbackCustomerId?: number | null;
    /** New line to add when the cart already has an adopted order. */
    line?: AddToCartRequest;
    /** Local line being scheduled: the order's service line replaces it. */
    replacesItemId?: string;
  }): Observable<StationBookingScheduled> {
    const adoptedOrderId = this.cartState().linkedOrderId ?? null;
    const isNew = !(
      Number(request.block['booking_id'] ?? request.block['id'] ?? 0) > 0
    );
    const addsLine = adoptedOrderId != null && isNew && request.line != null;
    // QUI-649 (r3 P3-4) — a saved booking (with id) scheduled from the grid
    // on a free cart still needs its line: it is added locally, as
    // `addScheduledServiceToCart` did before.
    const addsSavedLine = adoptedOrderId == null && !isNew && request.line != null;
    const link =
      adoptedOrderId == null
        ? {}
        : addsLine
          ? { orderless: true }
          : { orderId: adoptedOrderId };

    // QUI-649 (r3 P2-2) — booking created here that has neither reached the
    // cart nor been cancelled yet. If the caller unsubscribes in between
    // (the POS route is left while "Agendando"), `finalize` cancels it: the
    // compensation must not depend on the component's lifecycle.
    let unsettledBookingId = 0;
    // QUI-649 (r4 P2-1) — progress of the `PUT /items` that links a new
    // line's booking to the cashier's order (`addsLine`).
    const put = { sent: false, applied: false };
    const track: AdoptedPutTracker = {
      sent: () => (put.sent = true),
      applied: () => (put.applied = true),
    };
    // QUI-649 (r4 P1-1) — the cart had lines when scheduling started: if
    // the cashier empties it during the adoption, the adoption is aborted.
    const startedWithLines = this.cartState().items.length > 0;
    return defer(() =>
      this.stationBookings.persistScheduledStationBooking(
        request.block,
        request.fallbackCustomerId ?? null,
        link,
      ),
    ).pipe(
        switchMap((booking: any) => {
          const bookingId = Number(booking?.id ?? booking?.booking_id ?? 0);
          if (isNew) unsettledBookingId = bookingId;
          const result = (
            outcome: StationBookingScheduled['outcome'],
            state: CartState,
            warnings: string[] = [],
          ): StationBookingScheduled => ({
            outcome,
            booking,
            bookingId,
            state,
            warnings,
          });

          if (addsLine) {
            const line = request.line!;
            // defer: addToCart can throw before returning its Observable,
            // and that error must reach the compensation too.
            return defer(() =>
              this.addToCartTracked(
                {
                  ...line,
                  booking: { ...(line.booking ?? {}), booking_id: bookingId },
                } as AddToCartRequest,
                track,
              ),
            ).pipe(
              map((state) => result('added', state)),
              catchError((err) =>
                this.releaseAddedLineBooking(adoptedOrderId!, bookingId, put, err),
              ),
            );
          }
          if (addsSavedLine) {
            const line = request.line!;
            return defer(() =>
              this.addToCart({
                ...line,
                booking: { ...(line.booking ?? {}), booking_id: bookingId },
              } as AddToCartRequest),
            ).pipe(map((state) => result('added', state)));
          }
          if (adoptedOrderId != null || !isNew) {
            return of(result('attached', this.cartState()));
          }
          const orderId = createdOrderId(booking);
          if (orderId == null) {
            return this.discardScheduledBooking(
              bookingId,
              new Error('La reserva no quedó con su orden. Intenta agendar de nuevo.'),
            );
          }
          return this.adoptStationBookingOrder(orderId, {
            bookingId,
            replacesItemId: request.replacesItemId,
            abortIfEmptied: startedWithLines,
            station: {
              booking_id: bookingId,
              station_id: nullableId(request.block['station_id']),
              station_name: request.block['station_name'],
            },
          }).pipe(
            map(({ state, warnings }) => result('adopted', state, warnings)),
            catchError((err) => this.discardScheduledBooking(bookingId, err)),
          );
        }),
        // In the cart, or its cancel already ran (discardScheduledBooking).
        tap({
          next: () => (unsettledBookingId = 0),
          error: () => (unsettledBookingId = 0),
        }),
        finalize(() => {
          if (unsettledBookingId > 0) {
            const orphan = unsettledBookingId;
            unsettledBookingId = 0;
            if (addsLine && put.sent) {
              // The PUT may have linked it to the cashier's order already.
              this.settleAddedLineBooking(adoptedOrderId!, orphan, put).subscribe({
                error: () => undefined,
              });
            } else {
              this.stationBookings.cancelOrphanBookings([orphan]).subscribe();
            }
          }
        }),
      );
  }

  /**
   * QUI-649 (r4 P2-1) — compensation for a new line of an adopted order
   * whose `PUT /items` did not end well. Never cancels the cashier's order:
   *  - PUT saved (the reload failed even after its retry): the booking is
   *    in the order; nothing is cancelled and the cashier reopens the order.
   *  - PUT never sent, or rejected by the server (4xx): the booking has no
   *    order, so cancelling it touches nothing else.
   *  - Anything else (network, timeout, 5xx): see
   *    `settleAddedLineBooking`.
   */
  private releaseAddedLineBooking(
    orderId: number,
    bookingId: number,
    put: { sent: boolean; applied: boolean },
    err: any,
  ): Observable<never> {
    if (put.applied) {
      this.stationBookings.forget([bookingId]);
      const number = this.cartState().linkedOrderNumber ?? orderId;
      return throwError(
        () =>
          new StationBookingCartError(
            `El servicio quedó agendado en la orden #${number}, pero no se pudo recargar el carrito. Vuelve a abrir la orden antes de cobrar.`,
            err,
          ),
      );
    }
    const status = Number(err?.status ?? 0);
    if (!put.sent || (status >= 400 && status < 500)) {
      return this.discardScheduledBooking(bookingId, err);
    }
    const message =
      err?.error?.message ||
      err?.message ||
      'No se pudo agregar la reserva al carrito. Intenta agendar de nuevo.';
    return this.settleAddedLineBooking(orderId, bookingId, put).pipe(
      catchError(() =>
        of(
          ' No se pudo confirmar si la reserva quedó en la orden: revísala en Reservas y vuelve a abrir la orden.',
        ),
      ),
      switchMap((note) =>
        throwError(() => new StationBookingCartError(`${message}${note}`, err)),
      ),
    );
  }

  /**
   * QUI-649 (r4 P2-1) — the `PUT /items` that carried a new booking was
   * sent but its outcome is unknown (error without a server answer, or the
   * caller left mid-request). Reads the booking first:
   *  - already in the cashier's order: its line is removed by `PUT /items`,
   *    which cancels the booking inside the server transaction and leaves
   *    the rest of the order alone;
   *  - without order: it is cancelled, which touches no order.
   * Emits the note for the cashier ('' when settled cleanly). Errors of the
   * read propagate: an unknown state never cancels anything.
   */
  private settleAddedLineBooking(
    orderId: number,
    bookingId: number,
    put: { applied: boolean },
  ): Observable<string> {
    if (put.applied) {
      this.stationBookings.forget([bookingId]);
      return of('');
    }
    return this.stationBookings.bookingOrderId(bookingId).pipe(
      switchMap((linkedTo) => {
        if (linkedTo === orderId) {
          return this.fetchOrderState(orderId).pipe(
            switchMap((order) =>
              this.posApi.updateOrderItems(
                orderId,
                this.serializeItemsForAdoptedOrder(
                  order.items.filter((line) => lineBookingId(line) !== bookingId),
                ),
              ),
            ),
            tap(() => this.stationBookings.forget([bookingId])),
            map(() => ''),
          );
        }
        if (linkedTo != null) {
          // In another order: not ours to touch.
          this.stationBookings.forget([bookingId]);
          return of(' La reserva quedó en otra orden: revísala en Reservas.');
        }
        return this.stationBookings
          .cancelOrphanBookings([bookingId])
          .pipe(
            map((notCancelled) =>
              notCancelled.includes(bookingId)
                ? ' La reserva no se pudo cancelar y sigue ocupando la estación: cancélala desde Reservas.'
                : '',
            ),
          );
      }),
    );
  }

  /**
   * Cancels a booking that could not reach the cart and rethrows. With an
   * own order, the backend cancels that order with the booking
   * (`releaseBookingOrder`); an orderless booking touches no order.
   */
  private discardScheduledBooking(bookingId: number, err: any): Observable<never> {
    const cancel$: Observable<number[]> =
      bookingId > 0
        ? this.stationBookings.cancelOrphanBookings([bookingId])
        : of([]);
    const message =
      err?.error?.message ||
      err?.message ||
      'No se pudo agregar la reserva al carrito. Intenta agendar de nuevo.';
    return cancel$.pipe(
      switchMap((notCancelled) => {
        // QUI-649 (P3-1): the booking (and its order) stayed alive.
        const full = notCancelled.includes(bookingId)
          ? `${message} La reserva no se pudo cancelar y sigue ocupando la estación: cancélala desde Reservas.`
          : message;
        return throwError(() => new StationBookingCartError(full, err));
      }),
    );
  }

  /**
   * QUI-649 (option B) — a station booking scheduled on a free cart is born
   * with its own order (state `created`, holding the service line). The POS
   * adopts that order and carries over the local cart:
   *  - the lines are read right before the `PUT /items` and, if the cart
   *    changed while it ran, the PUT is repeated with the latest lines
   *    (P2-3);
   *  - the replaced line's price goes to the order's service line;
   *  - schedules of services without station stay on their lines (P1-3).
   * What the order cannot keep (discounts, coupon, cart note, a price the
   * server did not accept) comes back as `warnings` for the cashier.
   * `cartState` is only replaced once everything succeeded: on failure the
   * local cart is untouched and the caller discards the booking.
   */
  adoptStationBookingOrder(
    orderId: number,
    options: {
      bookingId?: number;
      replacesItemId?: string;
      /**
       * The cart had lines when scheduling started: if it is found empty
       * during the adoption (the cashier emptied it), the adoption aborts
       * so the caller cancels the booking and the order born with it.
       */
      abortIfEmptied?: boolean;
      /** Station of the new booking: the order rows do not carry it. */
      station?: Pick<CartItemBooking, 'booking_id' | 'station_id' | 'station_name'>;
    } = {},
  ): Observable<{ state: CartState; warnings: string[] }> {
    this.loading.set(true);
    return this.fetchOrderState(orderId).pipe(
      switchMap((base) => this.carryLocalCartInto(orderId, base, options, 0)),
      map(({ fresh, local, outdated }) => {
        const carried = local.items.filter((item) => item.id !== options.replacesItemId);
        const merged = keepStationOfBookings(
          keepLocalOnlyBookings(fresh, carried, local.pendingBookings),
          [...local.items.map((item) => item.booking), options.station],
        );
        const state: CartState = {
          ...merged,
          customer: merged.customer ?? local.customer,
          linkedOrderId: fresh.linkedOrderId ?? orderId,
          linkedOrderNumber: fresh.linkedOrderNumber ?? null,
          updatedAt: new Date(),
        };
        const warnings = adoptionWarnings(local, state, options);
        if (outdated) {
          // QUI-649 (P2-1): the cart kept changing during the retries.
          warnings.push(
            `El carrito cambió mientras se guardaba en la orden #${state.linkedOrderNumber ?? state.linkedOrderId}: los últimos cambios pueden no haber pasado. Revisa las líneas antes de cobrar.`,
          );
        }
        return { state, warnings };
      }),
      tap(({ state }) => {
        this.cartState.set(state);
        this.loading.set(false);
      }),
      catchError((err) => {
        this.loading.set(false);
        return throwError(() => err);
      }),
    );
  }

  private fetchOrderState(orderId: number): Observable<CartState> {
    return this.posApi.getOrderById(String(orderId)).pipe(
      switchMap((response: any) => {
        const order = response?.data ?? response;
        if (!order) {
          return throwError(() => new Error(`Orden ${orderId} no encontrada`));
        }
        return this.hydrateOrderState(order, false);
      }),
    );
  }

  /**
   * PUTs the order's own lines plus the local cart (read now, not before
   * the GET) and reloads the order. Retries up to twice if the local cart
   * changed during the round trip, so a line added meanwhile is not lost.
   * `outdated` tells that it still changed after the last retry (P2-1).
   */
  private carryLocalCartInto(
    orderId: number,
    base: CartState,
    options: { bookingId?: number; replacesItemId?: string; abortIfEmptied?: boolean },
    attempt: number,
  ): Observable<{ fresh: CartState; local: CartState; outdated: boolean }> {
    const local = this.cartState();
    // QUI-649 (r4 P1-1) — emptied during the adoption: abort and let the
    // caller compensate, instead of leaving lines the cashier dropped.
    const emptied = (state: CartState) =>
      options.abortIfEmptied === true && state.items.length === 0;
    if (emptied(local)) return throwError(() => cartEmptiedDuringAdoption());
    const carry = local.items.filter((item) => item.id !== options.replacesItemId);
    const replaced = options.replacesItemId
      ? local.items.find((item) => item.id === options.replacesItemId)
      : undefined;
    const orderLines = base.items.map((line) =>
      replaced && options.bookingId && lineBookingId(line) === options.bookingId
        ? withPriceOf(line, replaced)
        : line,
    );
    const priceMoved = orderLines.some((line, i) => line !== base.items[i]);
    // A retry always PUTs, even with nothing left to carry: the previous
    // PUT may have saved lines the cashier removed since (r4 P1-1).
    if (attempt === 0 && carry.length === 0 && !priceMoved) {
      return of({ fresh: base, local, outdated: false });
    }

    // QUI-649 (r3 P2-1) — "changed" means the lines sent changed, not any
    // `cartState.set` (promotions refresh, rates, customer hydration).
    const carryOf = (state: CartState) =>
      JSON.stringify(
        this.serializeItemsForAdoptedOrder(
          state.items.filter((item) => item.id !== options.replacesItemId),
        ),
      );
    const sent = carryOf(local);

    return this.posApi
      .updateOrderItems(
        orderId,
        this.serializeItemsForAdoptedOrder([...orderLines, ...carry]),
      )
      .pipe(
        switchMap(() => this.fetchOrderState(orderId)),
        switchMap((fresh) => {
          const latest = this.cartState();
          if (emptied(latest)) return throwError(() => cartEmptiedDuringAdoption());
          const changed = carryOf(latest) !== sent;
          if (changed && attempt < 2) {
            return this.carryLocalCartInto(orderId, base, options, attempt + 1);
          }
          return of({ fresh, local: changed ? local : latest, outdated: changed });
        }),
      );
  }

  /**
   * QUI-649 — reason why a station booking cannot be scheduled on the
   * current cart, or null. Scheduling on a free cart turns it into a saved
   * order, and a saved order cannot take lines with add-ons (N2, PR #1003):
   * they would be saved without them, at catalog price.
   */
  stationBookingOrderBlocker(excludeItemId?: string): string | null {
    const state = this.cartState();
    if (state.linkedOrderId != null) return null;
    const withOptions = state.items.some(
      (item) => item.id !== excludeItemId && (item.option_ids?.length ?? 0) > 0,
    );
    return withOptions
      ? 'Para agendar un servicio con estación el pedido se guarda, y un pedido guardado no admite productos con adiciones. Cobra primero esos productos o agenda el servicio en un pedido nuevo.'
      : null;
  }

  /**
   * Serializa líneas del carrito al shape que acepta
   * `PUT /store/orders/:id/items` (reemplazo total de la lista). Fuente única
   * para add y remove en modo adoptado: ambos envían la lista completa.
   */
  private serializeItemsForAdoptedOrder(items: CartItem[]): any[] {
    return items.map((it) => {
      const unitPrice = Number((it.unitPrice ?? 0).toFixed(2));
      // F-002 (C.8, blocker — revisión 2026-09-14): el multiplicador de línea
      // NUNCA es `quantity` a secas (ver encabezado de `line-units.util.ts`).
      // Con producto de PESO (`quantity=1`, el peso es el multiplicador) o
      // con escala de precio (`price_unit_quantity ≠ 1`), `unitPrice ×
      // quantity` desincroniza `total_price`/`tax_amount_item` contra
      // `unit_price`, el mismo defecto que F-012/F-037 ya corrigieron
      // server-side (`orders.service.ts:2177-2198`) para el editor.
      // `resolveLineUnits` es el mismo multiplicador que ya usa este
      // servicio para el subtotal del carrito (`:2587`).
      const lineUnits = resolveLineUnits(it);
      return {
        item_type: it.itemType === 'custom' ? 'custom' : 'product',
        product_id:
          it.itemType === 'custom' || !it.product?.id
            ? null
            : Number(it.product.id),
        product_name: it.product?.name ?? '',
        quantity: it.quantity,
        unit_price: unitPrice,
        final_unit_price: Number((it.finalPrice ?? it.unitPrice ?? 0).toFixed(2)),
        // F-002 (C.8, blocker): antes mandaba `it.totalPrice`, que
        // `mapOrderItemToCartItem` define como `finalUnitPrice × quantity`
        // (BRUTO) mientras `unit_price` de arriba es `it.unitPrice` (BASE,
        // tras el fix del monto) — dos magnitudes distintas en la misma
        // fila. `total_price` ahora queda en la MISMA magnitud que
        // `unit_price` (DB-01: `total_price = unit_price × price_units`,
        // donde `price_units = resolveLineUnits`, no `quantity`).
        // `tax_amount_item` viaja explícito (antes no se mandaba) para que
        // el backend no calcule `tax_amount = 0` por omisión. Este endpoint
        // (`PUT /store/orders/:id/items`) suma `tax_amount_item` VERBATIM
        // por línea sin multiplicador (`orders.service.ts:1396-1398`), así
        // que aquí el campo viaja como total DE LÍNEA — a diferencia del
        // editor (`pos.component.ts#buildEditorRequest`), que lo divide
        // porque el servidor sí multiplica por su propio multiplicador.
        total_price: Number((unitPrice * lineUnits).toFixed(2)),
        tax_amount_item: Number(
          (
            (Number(it.finalPrice ?? it.unitPrice ?? 0) - unitPrice) *
            lineUnits
          ).toFixed(2),
        ),
        product_variant_id: it.variant_id ?? null,
        variant_sku: it.variant_sku ?? null,
        variant_attributes: it.variant_attributes ?? null,
        description: it.description ?? it.notes ?? null,
        // QUI-649 — PUT /items replaces the whole list: a station line must
        // carry its booking or the server rejects it (and a retained line
        // without it would cancel its booking).
        booking_id: lineBookingId(it),
        // CP-POS-MODAL-SCOPE-001 / Phase F.4 — `skip_kds` belongs to the
        // flow/pay pipeline (POS-vs-KDS modal on charge), NOT to the items-edit
        // endpoint. Backend's `UpdateOrderItemsDto` does not declare it and
        // `forbidNonWhitelisted` rejects with 400 SYS_VALIDATION_001. The flag
        // continues to flow on `cartState.customer` and `processSaleWithPayment`.
      };
    });
  }

  /**
   * QUI-649 — borra una línea de una orden adoptada vía
   * `PUT /store/orders/:id/items` con la lista restante y resincroniza desde
   * la respuesta (el servidor es la fuente de verdad). Si no quedan líneas,
   * delega en `clearCart()`, que libera la orden (release) y resetea el state.
   */
  private removeItemFromAdoptedOrder(
    itemId: string,
    orderId: number,
  ): Observable<CartState> {
    const remaining = this.cartState().items.filter(
      (item) => item.id !== itemId,
    );
    if (remaining.length === 0) {
      return this.clearCart();
    }
    return this.replaceAdoptedOrderItems(orderId, remaining);
  }

  /**
   * QUI-649 — Release an adopted order that the cashier abandoned (no
   * payment, no further edits). Today this is a no-op on the backend: we
   * leave the order in `state: 'created'` so another operator (or the same
   * one) can pick it up, edit it, or cancel it from the orders module.
   *
   * QUI-audit-round-1 — adopted orders no longer vanish in `state: 'created'`
   * when the cashier clicks "Vaciar". We now call `POST /store/orders/:id/cancel`
   * so the backend takes the order out of the active set. The reason is
   * forwarded so the orders module shows a coherent trail. Failure is
   * swallowed: the local cart still resets so the POS doesn't block, and
   * the orphan order is recoverable from the orders module where the
   * operator can re-cancel it.
   */
  private releaseAdoptedOrder(
    orderId: number,
    orderNumber: string | null,
  ): Observable<void> {
    const reason = `Liberada desde el POS al vaciar el carrito (orden ${orderNumber ?? orderId})`;
    if (!orderId || !Number.isFinite(Number(orderId))) {
      return of(undefined);
    }
    return this.posApi.cancelOrder(String(orderId), reason).pipe(
      map(() => undefined),
      catchError((err) => {
        // Log only — never block the cashier on a backend release failure.
        // The order can be re-cancelled from the orders module.
        // eslint-disable-next-line no-console
        console.warn('[pos-cart][releaseAdoptedOrder] cancel failed', {
          orderId,
          orderNumber,
          error: err?.message ?? err,
        });
        return of(undefined);
      }),
    );
  }

  /**
   * Update weight for a weight-based cart item.
   *
   * QUI-978 — `newWeight` llega en la unidad del precio (la principal) y
   * `unitCode` la nombra; lo digitado en otra unidad se convierte antes de
   * llamar. Sin `unitCode`, se conserva la unidad actual (histórico: kg).
   */
  updateCartItemWeight(
    itemId: string,
    newWeight: number,
    unitCode?: string,
    weighedAs: WeighedAs | null = null,
  ): Observable<CartState> {
    const currentState = this.cartState();
    const itemIndex = currentState.items.findIndex(item => item.id === itemId);

    if (itemIndex === -1) {
      return throwError(() => new Error('Item not found in cart'));
    }

    const item = currentState.items[itemIndex];
    if (!item.is_weight_product) {
      return throwError(() => new Error('Item is not a weight product'));
    }

    const updatedItems = [...currentState.items];
    const totalPrice = item.finalPrice * newWeight;
    const taxMultiplier = newWeight;

    // El factor a stock se calculó para la unidad del alta. Si el repesado
    // cambia de unidad se recalcula para la nueva (abajo); mientras llega,
    // la línea no conserva un factor que ya no corresponde.
    const unitChanged =
      unitCode !== undefined && unitCode !== (item.weight_unit ?? undefined);

    updatedItems[itemIndex] = {
      ...item,
      weight: newWeight,
      ...(unitCode !== undefined ? { weight_unit: unitCode } : {}),
      ...(unitChanged ? { stock_units_per_weight_unit: null } : {}),
      // Repesar reemplaza la unidad elegida: sin ella, el tiquete usa el peso.
      weighed_as: weighedAs,
      totalPrice,
      taxAmount: this.calculateItemTaxWithBase(item.product, item.unitPrice, taxMultiplier),
    };

    const newState: CartState = {
      ...currentState,
      items: updatedItems,
      summary: this.calculateSummary(updatedItems, currentState.appliedDiscounts),
      updatedAt: new Date(),
    };

    this.cartState.set(newState);
    if (unitChanged && unitCode) {
      void this.refreshWeightStockFactor(itemId, unitCode);
    }
    return of(newState);
  }

  /**
   * Repesado con cambio de unidad: recalcula unidades de stock por unidad
   * pesada para la NUEVA unidad (g con stock en g ⇒ 1; kg ⇒ 1000), en vez de
   * dejar la línea sin factor. Solo escribe si la línea sigue en esa unidad.
   */
  private async refreshWeightStockFactor(itemId: string, unitCode: string): Promise<void> {
    const line = this.cartState().items.find((i) => i.id === itemId);
    if (!line) return;
    let factor: number | null = null;
    try {
      factor = await this.saleUnitService.stockUnitsPerUnit(line.product, unitCode);
    } catch {
      factor = null;
    }
    const state = this.cartState();
    const index = state.items.findIndex(
      (i) => i.id === itemId && i.weight_unit === unitCode,
    );
    if (index === -1) return;
    const items = [...state.items];
    items[index] = { ...items[index], stock_units_per_weight_unit: factor };
    this.cartState.set({ ...state, items, updatedAt: new Date() });
  }

  /**
   * Apply eligible promotions to the cart.
   *
   * Phase 3b / Section 6: when a promotion has
   * `rule_type === 'quantity_tiered'`, a SINGLE tier is resolved from the
   * AGGREGATED scope quantity (`scopedQty` = sum of `line.quantity` across
   * every in-scope item) and then applied to each line. Tier selection order
   * matches the backend engine byte-for-byte (see
   * `computeTierDiscountForResolvedTier` in
   * `apps/backend/src/domains/store/promotions/promotion-engine/promotion-engine.service.ts`):
   *
   *   1. Sort tiers by `(min_quantity ASC, sort_order ASC, id ASC)`.
   *   2. Pick the first tier where `min_quantity <= scopedQty` and
   *      (`max_quantity` is null OR `>= scopedQty`) — resolved ONCE, not per line.
   *   3. `percentage`: per line `lineTotal * tier.value / 100` (summed).
   *      `fixed_amount`: a FLAT `tier.value` applied ONCE over the scope
   *      subtotal (`applicableTotal`), never `tier.value × units`.
   *   4. Cap each line discount at its line total (never-negative line).
   *   5. Sum across lines, cap by `max_discount_amount`, then by
   *      `applicableTotal` (scoped total ceiling).
   *   6. Scale per-line discounts proportionally so their sum equals the
   *      final aggregate (persisted snapshot must match per-item breakdown).
   *
   * Flat-rule behaviour remains untouched: same flat branch as before.
   */
  applyPromotions(activePromotions: any[]): Observable<CartState> {
    return of(activePromotions).pipe(
      map((promotions) => {
        const currentState = this.cartState();

        // Remove previously auto-applied promotion discounts
        const manualDiscounts = currentState.appliedDiscounts.filter(d => !d.is_auto_applied);

        // Calculate cart total for order-level eligibility
        const subtotal = this.calculateSubtotal(currentState.items);

        // Discounts evaluated this pass — only the single winner (highest
        // priority, lowest id on ties) ends up in `promoDiscounts`. All
        // other candidates are discarded. See the comment block below.
        const promoDiscounts: CartDiscount[] = [];

        // ---------------------------------------------------------------
        // WINNER-TAKES-ALL: an order has at most ONE active promotion.
        // Mirrors the backend engine rule (PromotionEngineService.
        // quoteDiscounts): the highest-priority candidate wins, ties broken
        // by lowest promotion_id. All other candidates are discarded even
        // if they apply to non-overlapping products. See skills/vendix-
        // date-timezone and the engine fix in commit ac12eda13 for the
        // canonical algorithm.
        //
        // The preview math (per-line shares, tier resolution, cap, etc.) is
        // unchanged — only the selection step changes. The "winner" is
        // recomputed in the backend at charge time; this just makes the
        // cashier preview match the authoritative backend value.
        // ---------------------------------------------------------------
        let winner: {
          discount: CartDiscount;
          priority: number;
          id: number;
        } | null = null;

        for (const promo of promotions) {
          if (!promo.is_auto_apply) continue;

          // Check min purchase
          if (promo.min_purchase_amount && subtotal < Number(promo.min_purchase_amount)) continue;

          const applicableTotal = this.calculatePromotionApplicableTotal(
            promo,
            currentState.items,
          );
          if (applicableTotal <= 0) continue;

          // -----------------------------------------------------------------
          // quantity_tiered branch — mirror backend engine math above.
          // -----------------------------------------------------------------
          if (promo.rule_type === 'quantity_tiered') {
            const sortedTiers = (promo.promotion_quantity_tiers ?? [])
              .slice()
              .sort((a: any, b: any) => {
                if (a.min_quantity !== b.min_quantity)
                  return a.min_quantity - b.min_quantity;
                if (a.sort_order !== b.sort_order)
                  return a.sort_order - b.sort_order;
                return Number(a.id) - Number(b.id);
              });

            if (sortedTiers.length === 0) continue;

            const applicableItems = this.getPromotionApplicableItems(
              promo,
              currentState.items,
            );

            // Tier is resolved ONCE from the AGGREGATED scope quantity, then
            // fixed for every line in scope — mirror of the backend engine.
            const scopedQty = applicableItems.reduce(
              (sum, item) => sum + this.getEffectiveItemQuantity(item),
              0,
            );
            const matchedTier = sortedTiers.find(
              (t: any) =>
                t.min_quantity <= scopedQty &&
                (t.max_quantity === null ||
                  t.max_quantity === undefined ||
                  t.max_quantity >= scopedQty),
            );
            if (!matchedTier) continue;

            // Discount priced with the SINGLE resolved tier.
            //  - percentage: per line (lineTotal × tier.value / 100), summed.
            //  - fixed_amount: a FLAT tier.value applied ONCE over the scope
            //    subtotal (applicableTotal), NOT tier.value × units. This
            //    mirrors the authoritative backend semantics so the cashier
            //    preview equals the amount actually charged at payment.
            const perLineDiscount: Array<{ item: CartItem; discount: number }> =
              [];
            let rawTotal = 0;
            if (matchedTier.type === 'percentage') {
              for (const item of applicableItems) {
                const lineDiscount = this.computeTierDiscountForResolvedTier(
                  Number(item.finalPrice),
                  Number(item.quantity),
                  matchedTier,
                );
                perLineDiscount.push({ item, discount: lineDiscount });
                rawTotal = this.roundMoney(rawTotal + lineDiscount);
              }
            } else {
              const tierValue = Number(matchedTier.value);
              rawTotal =
                Number.isFinite(tierValue) && tierValue > 0
                  ? this.roundMoney(Math.min(tierValue, applicableTotal))
                  : 0;
            }

            if (rawTotal <= 0) continue;

            // Apply the global `max_discount_amount` cap on top of the summed
            // line discounts; never exceed the applicable scoped total either.
            let discountAmount = rawTotal;
            const maxDiscountAmount = this.toOptionalNumber(promo.max_discount_amount);
            if (maxDiscountAmount !== null && maxDiscountAmount > 0) {
              discountAmount = Math.min(discountAmount, maxDiscountAmount);
            }
            discountAmount = Math.min(discountAmount, applicableTotal);
            discountAmount = this.roundMoney(discountAmount);
            if (discountAmount <= 0) continue;

            // Proportionally scale per-line discounts to match the capped
            // total so the persisted snapshot matches the per-item breakdown.
            // We only feed the AGGREGATE `discount_amount` into
            // `CartDiscount.amount` — that's what `calculateSummary` reads
            // to subtract from the cart total. Per-line persistence is the
            // backend's job; we mirror math, not state.
            //
            // The iteration is kept (instead of just `discountAmount`) so the
            // rounding-and-last-share remainder logic stays in lockstep with
            // the engine — any future drift here would silently mis-preview.
            const scale = rawTotal > 0 ? discountAmount / rawTotal : 0;
            let assigned = 0;
            perLineDiscount.forEach(({ item: _item }, i) => {
              const isLast = i === perLineDiscount.length - 1;
              const rawShare = perLineDiscount[i].discount;
              const proportionalShare = this.roundMoney(rawShare * scale);
              const share = isLast
                ? this.roundMoney(discountAmount - assigned)
                : proportionalShare;
              assigned = this.roundMoney(assigned + share);
              // `share` is bounded above by `discountAmount`, which itself
              // was capped at `applicableTotal` and `max_discount_amount`;
              // so it cannot exceed a single line total here. No mutation.
            });

            const candidateDiscount: CartDiscount = {
              id: 'PROMO_' + promo.id,
              type: promo.type === 'percentage' ? 'percentage' : 'fixed',
              value: Number(promo.value),
              description: promo.name,
              amount: discountAmount,
              promotion_id: promo.id,
              is_auto_applied: true,
              // Presentation-only tier label (mirrors backend "Desde N und: -X%").
              badge_label: this.buildTierBadgeLabel(matchedTier),
              // Affected products for tiered promos that scope to a subset of
              // the cart (e.g. `quantity_tiered` on a specific product). For
              // `scope: 'order'` this is empty and the UI hides the suffix.
              affected_products: this.collectAffectedProducts(
                promo,
                applicableItems,
              ),
            };
            if (
              winner === null ||
              Number(promo.priority ?? 0) < winner.priority ||
              (Number(promo.priority ?? 0) === winner.priority &&
                Number(promo.id) < winner.id)
            ) {
              winner = {
                discount: candidateDiscount,
                priority: Number(promo.priority ?? 0),
                id: Number(promo.id),
              };
            }
            continue;
          }

          // Flat branch (untouched) — preserved bit-for-bit with prior logic.
          // Calculate discount
          let discountAmount = 0;
          if (promo.type === 'percentage') {
            discountAmount = applicableTotal * (Number(promo.value) / 100);
          } else {
            discountAmount = Math.min(Number(promo.value), applicableTotal);
          }

          const maxDiscountAmount = this.toOptionalNumber(promo.max_discount_amount);
          if (maxDiscountAmount !== null && maxDiscountAmount > 0) {
            discountAmount = Math.min(discountAmount, maxDiscountAmount);
          }

          // Un candidato que no descuenta nada NO compite. Sin esta guarda,
          // una promo flat con `value = 0` entra a la comparación de abajo y,
          // si su prioridad es más alta, GANA — y como el modelo es
          // winner-takes-all, suprime al descuento real que sí aplicaba.
          //
          // El motor del backend ya descarta estos candidatos
          // (`promotion-engine.service.ts`: `if (discountAmount <= 0) continue`)
          // y la rama tiered de acá también. La flat era la única sin la
          // guarda, así que el mismo carrito daba un precio en el POS y otro
          // en el carrito online — y el POS persiste su propio
          // `discount_amount` (`pos-order.service.ts`), el backend no
          // recalcula. `value = 0` es guardable porque el DTO es `@Min(0)`.
          if (discountAmount <= 0) continue;

          // For scope: 'order' the affected list is empty (whole order). The
          // POS UI hides the suffix in that case so the operator sees a clean
          // discount line for order-wide promos.
          const flatApplicableItems = this.getPromotionApplicableItems(
            promo,
            currentState.items,
          );
          const candidateDiscount: CartDiscount = {
            id: 'PROMO_' + promo.id,
            type: promo.type === 'percentage' ? 'percentage' : 'fixed',
            value: Number(promo.value),
            description: promo.name,
            amount: Math.round(discountAmount * 100) / 100,
            promotion_id: promo.id,
            is_auto_applied: true,
            affected_products: this.collectAffectedProducts(
              promo,
              flatApplicableItems,
            ),
          };
          if (
            winner === null ||
            Number(promo.priority ?? 0) < winner.priority ||
            (Number(promo.priority ?? 0) === winner.priority &&
              Number(promo.id) < winner.id)
          ) {
            winner = {
              discount: candidateDiscount,
              priority: Number(promo.priority ?? 0),
              id: Number(promo.id),
            };
          }
        }

        // Push ONLY the winner to the final discounts list. All other
        // evaluated candidates are discarded by the "highest priority wins"
        // rule. If no candidate passed the guards, `winner` is null and
        // `promoDiscounts` remains empty.
        if (winner) {
          promoDiscounts.push(winner.discount);
        }

        const updatedDiscounts = [...manualDiscounts, ...promoDiscounts];

        return {
          ...currentState,
          appliedDiscounts: updatedDiscounts,
          summary: this.calculateSummary(currentState.items, updatedDiscounts),
          updatedAt: new Date(),
        } as CartState;
      }),
      tap((newState) => this.cartState.set(newState)),
    );
  }

  /**
   * Pick the items that fall inside the promotion's scope (product, category,
   * or order-wide). Used by the quantity_tiered branch — pure mirror of the
   * existing `calculatePromotionApplicableTotal` filter, but returns the
   * items themselves instead of summing them. Scope semantics are NOT
   * changed; this is just a non-mutating read.
   */
  private getPromotionApplicableItems(promo: any, items: CartItem[]): CartItem[] {
    if (promo.scope === 'product') {
      const promoProductIds = (promo.promotion_products || [])
        .map((pp: any) => Number(pp.product_id))
        .filter((id: number) => Number.isFinite(id));
      return items.filter((item) =>
        promoProductIds.includes(Number(item.product.id)),
      );
    }

    if (promo.scope === 'category') {
      const promoCategoryIds = (promo.promotion_categories || [])
        .map((pc: any) => Number(pc.category_id))
        .filter((id: number) => Number.isFinite(id));
      return items.filter((item) =>
        this.getItemCategoryIds(item).some((categoryId) =>
          promoCategoryIds.includes(categoryId),
        ),
      );
    }

    return items;
  }

  /**
   * Build a deduplicated list of product names affected by the promotion.
   * Returns `undefined` (not an empty array) when the promo is order-wide so
   * the template can use a single `@if (disc.affected_products?.length)` to
   * distinguish "no scope restriction" from "restriction with zero matches".
   *
   * Mirrors the ecommerce `applicable_descriptions` array but the POS only
   * renders product names (categories are a softer signal that the operator
   * can derive from the line items below).
   */
  private collectAffectedProducts(
    promo: any,
    applicableItems: CartItem[],
  ): string[] | undefined {
    if (promo.scope === 'order') return undefined;
    const seen = new Set<string>();
    const names: string[] = [];
    for (const item of applicableItems) {
      const name = item.product?.name?.trim();
      if (!name || seen.has(name)) continue;
      seen.add(name);
      names.push(name);
    }
    return names;
  }

  /**
   * Compute per-line discount for a `quantity_tiered` promotion once the winning
   * tier is ALREADY resolved from the aggregated scope quantity (scopedQty) by
   * the caller. The tier is fixed for every line in scope, so this helper never
   * does a `find`. MIRROR of `computeTierDiscountForResolvedTier` in the backend
   * engine — KEEP percentage math byte-identical.
   *  - percentage: lineTotal × tier.value / 100
   *  - fixed_amount: NOT priced here — it is a FLAT amount resolved ONCE over
   *    the scope subtotal by the caller; this defensive fallback only caps the
   *    flat value to the line total and never multiplies by quantity.
   */
  private computeTierDiscountForResolvedTier(
    unitPrice: number,
    quantity: number,
    tier: any,
  ): number {
    const qty = Number(quantity);
    const price = Number(unitPrice);
    if (!Number.isFinite(qty) || qty <= 0) return 0;
    if (!Number.isFinite(price) || price <= 0) return 0;

    const tierValue = Number(tier.value);
    if (!Number.isFinite(tierValue) || tierValue <= 0) return 0;

    const lineTotal = price * qty;
    let discount = 0;
    if (tier.type === 'percentage') {
      discount = (lineTotal * tierValue) / 100;
    } else {
      // fixed_amount is a FLAT amount (resolved once over the scope subtotal by
      // the caller); never tier.value × units. Defensive per-line cap only.
      discount = Math.min(tierValue, lineTotal);
    }

    discount = Math.max(0, Math.min(discount, lineTotal));
    return this.roundMoney(discount);
  }

  /**
   * Format only the BENEFIT of a tier ("-X%" for percentage, "-$Y" for
   * fixed_amount). Returns `undefined` when the value is missing/invalid.
   * Presentation only — no discount math.
   */
  private formatTierBenefit(tier: {
    type?: string | null;
    value?: number | string | null;
  }): string | undefined {
    const value = Number(tier?.value ?? 0);
    if (!Number.isFinite(value) || value <= 0) return undefined;
    return tier?.type === 'percentage'
      ? `-${value}%`
      : `-${this.currencyFormat.format(value)}`;
  }

  /**
   * Build a human tier/benefit label for a matched `quantity_tiered` tier,
   * mirroring the backend enrichment ("Desde N und: -X%" for percentage,
   * "Desde N und: -$Y" for fixed_amount). Presentation only — the discount
   * amount is resolved by the caller. Returns `undefined` when the tier data
   * is incomplete so the UI can simply skip the tramo badge.
   */
  private buildTierBadgeLabel(tier: {
    min_quantity?: number | string | null;
    type?: string | null;
    value?: number | string | null;
  }): string | undefined {
    const min = Number(tier?.min_quantity ?? 0);
    if (!Number.isFinite(min) || min <= 0) return undefined;
    const benefit = this.formatTierBenefit(tier);
    if (!benefit) return undefined;
    return `Desde ${min} und: ${benefit}`;
  }

  /**
   * Best-effort "faltan N und para el siguiente tramo" hint for auto-apply
   * `quantity_tiered` promotions. Pure READ over the current cart plus the
   * active promotions the caller already fetched: reuses the same scope
   * resolution (`getPromotionApplicableItems`) and tier ordering as
   * `applyPromotions`, and performs NO money/discount calculation. Returns one
   * entry per promo that already has items in scope AND a next tier reachable
   * above the current scoped quantity; empty otherwise.
   */
  getPromotionTierProgress(
    activePromotions: any[],
  ): PromotionTierProgress[] {
    const items = this.cartState().items;
    const progress: PromotionTierProgress[] = [];

    for (const promo of activePromotions ?? []) {
      if (!promo?.is_auto_apply) continue;
      if (promo.rule_type !== 'quantity_tiered') continue;

      const sortedTiers = (promo.promotion_quantity_tiers ?? [])
        .slice()
        .sort((a: any, b: any) => {
          if (a.min_quantity !== b.min_quantity)
            return a.min_quantity - b.min_quantity;
          if (a.sort_order !== b.sort_order) return a.sort_order - b.sort_order;
          return Number(a.id) - Number(b.id);
        });
      if (sortedTiers.length === 0) continue;

      const applicableItems = this.getPromotionApplicableItems(promo, items);
      const scopedQty = applicableItems.reduce(
        (sum, item) => sum + this.getEffectiveItemQuantity(item),
        0,
      );
      // Only nudge when the customer already has in-scope items in the cart.
      if (scopedQty <= 0) continue;

      // Next tier = first tier whose threshold is still ABOVE the current qty.
      const nextTier = sortedTiers.find(
        (t: any) => Number(t.min_quantity) > scopedQty,
      );
      if (!nextTier) continue;

      const remaining = Number(nextTier.min_quantity) - scopedQty;
      if (!Number.isFinite(remaining) || remaining <= 0) continue;

      const benefit = this.formatTierBenefit(nextTier);
      if (!benefit) continue;

      progress.push({
        promotion_id: Number(promo.id),
        name: String(promo.name ?? ''),
        remaining_quantity: remaining,
        next_benefit_label: benefit,
      });
    }

    return progress;
  }

  /**
   * Cantidad con la que un item acumula tramos de promoción: la misma que
   * cuenta el backend (ver `resolvePromotionTierQuantity`). Una línea con
   * unidad de venta ya trae `quantity` en unidad mínima: no se multiplica.
   */
  private getEffectiveItemQuantity(item: CartItem): number {
    return item ? resolvePromotionTierQuantity(item) : 0;
  }

  /**
   * Apply a coupon code as a discount (new coupon system)
   */
  applyCouponDiscount(couponValidation: any): Observable<CartState> {
    const currentState = this.cartState();

    // Remove any previously applied coupon / promotion code
    const withoutCoupon = currentState.appliedDiscounts.filter(d => !this.isCodeDiscount(d));

    // La casilla de código acepta cupones y códigos de promoción (cupón
    // primero, lo decide el backend). Una promoción por código ocupa el lugar
    // del cupón y viaja al cobro como `coupon_code`.
    const isPromotionCode = couponValidation.kind === 'promotion';
    const code = couponValidation.coupon_code ?? couponValidation.code;
    const newDiscount: CartDiscount = {
      id: isPromotionCode
        ? 'PROMO_CODE_' + couponValidation.promotion_id
        : 'COUPON_' + couponValidation.coupon_id,
      type: couponValidation.discount_type === 'PERCENTAGE' ? 'percentage' : 'fixed',
      value: Number(couponValidation.discount_value),
      description: isPromotionCode
        ? `Promoción ${couponValidation.name ?? code}`
        : `Cupón ${code}`,
      amount: Number(couponValidation.discount_amount),
      ...(isPromotionCode
        ? { code_promotion_id: Number(couponValidation.promotion_id) }
        : { coupon_id: couponValidation.coupon_id }),
      coupon_code: code,
    };

    const updatedDiscounts = [...withoutCoupon, newDiscount];

    const newState: CartState = {
      ...currentState,
      appliedDiscounts: updatedDiscounts,
      appliedCoupon: {
        id: isPromotionCode ? 0 : couponValidation.coupon_id,
        code,
        discount_type: couponValidation.discount_type,
        discount_value: Number(couponValidation.discount_value),
        kind: isPromotionCode ? 'promotion' : 'coupon',
      },
      summary: this.calculateSummary(currentState.items, updatedDiscounts),
      updatedAt: new Date(),
    };

    this.cartState.set(newState);
    return of(newState);
  }

  /**
   * Remove the applied coupon
   */
  removeCoupon(): Observable<CartState> {
    const currentState = this.cartState();
    const withoutCoupon = currentState.appliedDiscounts.filter(d => !this.isCodeDiscount(d));

    const newState: CartState = {
      ...currentState,
      appliedDiscounts: withoutCoupon,
      appliedCoupon: undefined,
      summary: this.calculateSummary(currentState.items, withoutCoupon),
      updatedAt: new Date(),
    };

    this.cartState.set(newState);
    return of(newState);
  }

  /** Descuento puesto desde la casilla de código (cupón o promoción por código). */
  isCodeDiscount(d: CartDiscount): boolean {
    return !!d.coupon_id || !!d.code_promotion_id;
  }

  /**
   * Get promotion IDs from applied discounts (for sending to backend)
   */
  getAppliedPromotionIds(): number[] {
    return this.cartState().appliedDiscounts
      .filter(d => d.promotion_id && !d.coupon_id)
      .map(d => d.promotion_id!);
  }

  /**
   * Get the applied coupon data (for sending to backend)
   */
  getAppliedCoupon(): { coupon_id: number; coupon_code: string } | null {
    const state = this.cartState();
    return state.appliedCoupon
      ? { coupon_id: state.appliedCoupon.id, coupon_code: state.appliedCoupon.code }
      : null;
  }

  addPendingBooking(booking: PendingBooking): Observable<CartState> {
    const current = this.cartState();
    const exists = current.pendingBookings.some(b => b.id === booking.id);
    if (exists) return of(current);

    const newState: CartState = {
      ...current,
      pendingBookings: [...current.pendingBookings, booking],
      updatedAt: new Date(),
    };
    this.cartState.set(newState);
    return of(newState);
  }

  removePendingBooking(bookingId: number): Observable<CartState> {
    const current = this.cartState();
    const newState: CartState = {
      ...current,
      pendingBookings: current.pendingBookings.filter(b => b.id !== bookingId),
      updatedAt: new Date(),
    };
    this.cartState.set(newState);
    return of(newState);
  }

  getPendingBookingIds(): number[] {
    return this.cartState().pendingBookings.map(b => b.id);
  }

  /**
   * Get current cart state value
   */
  getCurrentState(): CartState {
    return this.cartState();
  }

  /**
   * Get item by ID
   */
  getItemById(itemId: string): CartItem | null {
    return (
      this.cartState().items.find((item) => item.id === itemId) || null
    );
  }

  /**
   * Check if product is in cart
   */
  isProductInCart(productId: string): boolean {
    return this.cartState().items.some(
      (item) => item.product.id === productId,
    );
  }

  /**
   * Get item quantity for product
   */
  getProductQuantity(productId: string): number {
    const item = this.cartState().items.find(
      (item) => item.product.id === productId,
    );
    return item ? item.quantity : 0;
  }

  private processAddCustomItem(request: AddCustomItemRequest): CartState {
    const currentState = this.cartState();
    const quantity = Number(request.quantity || 1);
    const finalPrice = Number(request.finalPrice || 0);

    if (!request.name?.trim()) {
      throw new Error('El ítem personalizado requiere una descripción.');
    }
    if (quantity <= 0) {
      throw new Error('La cantidad debe ser mayor a 0.');
    }
    if (finalPrice < 0) {
      throw new Error('El precio no puede ser negativo.');
    }

    const taxRate = this.calculateTaxCategoryRate(request.taxCategory);
    const unitPrice = taxRate > 0 ? finalPrice / (1 + taxRate) : finalPrice;
    const taxAmount = (finalPrice - unitPrice) * quantity;
    const customProduct: Product = {
      id: this.generateCustomProductId(),
      name: request.name.trim(),
      sku: '',
      price: unitPrice,
      final_price: finalPrice,
      cost: 0,
      category: 'Personalizado',
      stock: 999999,
      track_inventory: false,
      minStock: 0,
      image: '',
      image_url: '',
      description: request.description || '',
      isActive: true,
      createdAt: new Date(),
      updatedAt: new Date(),
      tax_assignments: request.taxCategory
        ? [
            {
              product_id: 0,
              tax_category_id: request.taxCategory.id,
              tax_categories: request.taxCategory as any,
            },
          ]
        : [],
      has_variants: false,
      product_variants: [],
      pricing_type: 'unit',
    };

    const customItem: CartItem = {
      id: this.generateItemId(),
      itemType: 'custom',
      product: customProduct,
      quantity,
      unitPrice: this.roundMoney(unitPrice),
      finalPrice: this.roundMoney(finalPrice),
      totalPrice: this.roundMoney(finalPrice * quantity),
      taxAmount: this.roundMoney(taxAmount),
      taxCategoryId: request.taxCategory?.id ?? null,
      taxRate,
      description: request.description?.trim() || undefined,
      addedAt: new Date(),
    };

    const updatedItems = [customItem, ...currentState.items];
    return {
      ...currentState,
      items: updatedItems,
      summary: this.calculateSummary(
        updatedItems,
        currentState.appliedDiscounts,
      ),
      updatedAt: new Date(),
    };
  }

  private processApplyTierToCartItem(args: {
    itemId: string;
    tier: PriceTier | null;
    tierOverrides: ProductPriceTierOverride[];
  }): CartState {
    const { itemId, tier, tierOverrides } = args;
    const currentState = this.cartState();
    const itemIndex = currentState.items.findIndex(
      (item) => item.id === itemId,
    );
    if (itemIndex === -1) {
      throw new Error('Item not found in cart');
    }

    const item = currentState.items[itemIndex];
    if (item.itemType === 'custom') {
      // Custom items never resolve via tier — they carry a free-form price.
      return currentState;
    }

    const product = item.product;
    const variant = product.product_variants?.find(
      (v) => v.id === item.variant_id,
    );
    if (tier && !this.isTierEnabledForProduct(product, tier.id)) {
      throw new Error('Esta tarifa no está habilitada para el producto');
    }

    const taxRate = this.calculateRateSum(product);
    const { inclusiveRate, additionalRate } = this.calculateInclusiveRateSplit(product);
    const resolution = this.priceResolver.resolveWithTier(
      {
        id: product.id,
        base_price: product.price,
        is_on_sale: product.is_on_sale ?? false,
        sale_price: product.sale_price ?? null,
        track_inventory: product.track_inventory ?? true,
        // Packaging is tier-owned now; the product only carries the flag.
        has_multiple_price_tiers: product.has_multiple_price_tiers === true,
      },
      variant
        ? {
            id: variant.id.toString(),
            price_override: variant.price_override ?? null,
            is_on_sale: variant.is_on_sale ?? false,
            sale_price: variant.sale_price ?? null,
            track_inventory_override: variant.track_inventory_override ?? null,
          }
        : undefined,
      tier
        ? {
            id: tier.id,
            name: tier.name,
            discount_percentage: tier.discount_percentage ?? 0,
            adjustment_type: tier.adjustment_type ?? null,
            adjustment_value: tier.adjustment_value ?? null,
            amount_scope: tier.amount_scope ?? null,
            is_package_unit: !!tier.is_package_unit,
            // Packaging cascade source — pack size lives on the tier.
            units_per_package: tier.units_per_package ?? null,
          }
        : null,
      tierOverrides
        .filter((o) => !tier || o.price_tier_id === tier.id)
        .map((o) => ({
          variant_id: o.variant_id ?? null,
          override_price:
            o.override_price != null ? Number(o.override_price) : null,
          // Per-product/per-variant packaging override (cascade).
          override_units_per_package: o.override_units_per_package ?? null,
        })),
      // F-215 (C.8, tercera boca — 2026-09-14): SIEMPRE 0, nunca `taxRate`.
      // `resolveWithTier` multiplica ciegamente `unitPrice*(1+taxRate)`
      // (mismo defecto en su espejo backend,
      // `products/services/price-resolver.service.ts:398`), sin mirar
      // `is_inclusive`: con INC 8% incluido y una tarifa fijando 15.000,
      // devolvía `unitPrice` 15.000 y `unitPriceWithTax` 16.200 — los dos mal
      // (el neto real es 13.888,89, el bruto ya es 15.000, no crece). Pasar 0
      // acá dejar `resolution.unitPrice` como el precio YA resuelto por la
      // tarifa SIN impuesto aplicado — que es exactamente lo que
      // `payments.service.ts:2693-2733` hace del lado del servidor (mismo
      // truco, mismo motivo) antes de despejarlo con el kernel real
      // (`calculateProductTaxes`/`resolveInclusiveClearing`,
      // `dian-money.util.ts`). El reparto neto/bruto ahora vive abajo, fuera
      // de este archivo compartido con `pos-product.service.ts` y
      // `quotation-form-modal.component.ts` — no se le cambia la semántica a
      // `resolveWithTier` para no arrastrar el mismo defecto (o un cambio no
      // pedido) a esos otros dos llamadores.
      0,
    );

    // `resolution.unitPrice` es el precio que la tarifa fija ANTES de
    // impuesto — con IVA/INC exclusivo eso YA es la base neta (sin cambios,
    // caso histórico). Con impuesto INCLUIDO, ese mismo número es el precio
    // FINAL ya resuelto (F-011, `tax-inclusive-math.util.ts`: "el input
    // finalPrice es el precio FINAL ya resuelto (sale/tier/override). Nunca
    // se despeja sobre base_price crudo"): la tarifa fija un precio de
    // góndola, no una base gravable. `estimateNetBase`/`estimatePriceWithTax`
    // (`product-tax-inclusive.util.ts`) son la misma fórmula que ya usa el
    // formulario de producto para el signo neto/bruto; acá se reutilizan
    // para el PRECIO, no sólo para mostrar, así que el redondeo a centavos
    // ocurre UNA sola vez, abajo, sobre el resultado final — nunca sobre un
    // intermedio. Cuando `additionalRate` es 0 (caso de producción real: INC
    // 8% inclusivo sin impuesto adicional, tienda 105), `finalUnitPrice`
    // queda IGUAL a `resolution.unitPrice` sin ninguna operación de punto
    // flotante de por medio (suma de 0), o sea cero deriva contra el bruto
    // que el backend compara para decidir si hubo override
    // (`payments.service.ts:2834-2849`, tolerancia `>= 0.01`). Con impuesto
    // adicional agregado mezclado (hoy sin casos reales — QUI-832: 0 filas
    // cruzan tarifa aplicada + impuesto inclusivo), la deriva queda acotada a
    // una fracción de centavo (un redondeo de la base neta multiplicado por
    // una tasa < 1), muy por debajo de esa misma tolerancia.
    const unitPrice = this.roundMoney(
      estimateNetBase(resolution.unitPrice, inclusiveRate),
    );
    const finalUnitPrice = this.roundMoney(
      estimatePriceWithTax(resolution.unitPrice, [
        { rateFraction: inclusiveRate, inclusive: true },
        { rateFraction: additionalRate, inclusive: false },
      ]),
    );
    const maxQuantity = this.getMaxSellableQuantity(
      product,
      variant,
      !!resolution.isPackageUnit,
      resolution.unitsPerPackage ?? null,
    );
    // QUI-648. Con PRESENTACIÓN aplicada, `quantity` cuenta PAQUETES y el
    // precio es el del paquete completo: la escala del producto sale de la
    // ecuación (el backend excluye estas líneas por la misma razón). Al quitar
    // la presentación, la línea vuelve a su escala y a su unidad de venta.
    //
    // Una TARIFA DE CLIENTE ("Mayorista") no es una presentación: cambia el
    // número del precio, que sigue expresado por unidad de precio. La línea
    // conserva su escala y su unidad de venta, igual que sin tarifa. Por eso
    // todo lo de abajo decide por el EMPAQUE y no por `appliedTierId != null`
    // — ver el encabezado de `line-units.util.ts`.
    const appliedTierId = resolution.appliedPriceTierId ?? null;
    const saleUnit = this.saleUnitService.configFor(product);

    // Una línea capturada en unidad de venta guarda milímetros o gramos, no
    // paquetes: al ponerle una presentación hay que convertir la magnitud, o
    // "3 m" se convertirían en "3 rollos". La conversión se limita a esas
    // líneas —las que estrena esta feature— para no cambiarle la cantidad a
    // ninguna línea del catálogo por pieza que ya funciona así.
    const capturedInSaleUnit = Number(item.stock_units_per_sale_unit ?? 1) > 1;
    const nextPackSize = resolution.isPackageUnit
      ? Number(resolution.unitsPerPackage ?? 1) || 1
      : 1;
    /** La tarifa que se está aplicando es una presentación (empaque > 1). */
    const appliesPresentation = nextPackSize > 1;
    const previousPackSize = item.is_package_unit
      ? Number(item.units_per_package ?? 1) || 1
      : 1;
    let desiredQuantity = item.quantity;
    if (capturedInSaleUnit && appliesPresentation) {
      // Unidades mínimas → paquetes.
      desiredQuantity = Math.max(1, Math.round(item.quantity / nextPackSize));
    } else if (
      !appliesPresentation &&
      previousPackSize > 1 &&
      saleUnit.unitsPerCapture > 1
    ) {
      // Paquetes → unidades mínimas, al salir de la presentación. Vale tanto al
      // volver a la tarifa por defecto como al pasar a una tarifa de cliente:
      // en los dos casos la línea recupera su escala, y dejar la cantidad en
      // paquetes leería "3 rollos" como "3 mm".
      desiredQuantity = item.quantity * previousPackSize;
    }

    const quantity =
      this.doesLineTrackInventory(product, variant) && !item.is_weight_product
        ? Math.min(desiredQuantity, maxQuantity)
        : desiredQuantity;
    if (!item.is_weight_product && quantity <= 0) {
      throw new Error('Stock insuficiente para aplicar esta tarifa');
    }
    // Solo la presentación borra la escala: con tarifa de cliente el precio
    // sigue publicado "por metro", así que la línea conserva su
    // `price_unit_quantity` y su unidad de venta (el cajero sigue viendo "3 m",
    // no 3.000 mm).
    const nextPriceUnitQuantity = appliesPresentation
      ? null
      : saleUnit.priceUnitQuantity > 1
        ? saleUnit.priceUnitQuantity
        : null;
    const restoresSaleUnit =
      !appliesPresentation &&
      !item.is_weight_product &&
      saleUnit.unitsPerCapture > 1;
    const nextSaleUnitCode = restoresSaleUnit
      ? (saleUnit.captureUnit?.code ?? null)
      : null;
    const nextStockUnitsPerSaleUnit = restoresSaleUnit
      ? saleUnit.unitsPerCapture
      : null;

    // El spread arrastra el empaque ANTERIOR de la línea; el multiplicador tiene
    // que leer el NUEVO, o al pasar de "Rollo 20 m" a "Mayorista" seguiría
    // creyendo que la línea cuenta paquetes.
    const multiplier = resolveLineUnits({
      ...item,
      quantity,
      applied_price_tier_id: appliedTierId,
      is_package_unit: !!resolution.isPackageUnit,
      units_per_package: resolution.unitsPerPackage ?? null,
      price_unit_quantity: nextPriceUnitQuantity,
    });
    const taxAmount = this.roundMoney(
      (finalUnitPrice - unitPrice) * multiplier,
    );

    const updatedItems = [...currentState.items];
    updatedItems[itemIndex] = {
      ...item,
      quantity,
      sale_unit_code: nextSaleUnitCode,
      stock_units_per_sale_unit: nextStockUnitsPerSaleUnit,
      price_unit_quantity: nextPriceUnitQuantity,
      unitPrice,
      finalPrice: finalUnitPrice,
      originalFinalPrice: finalUnitPrice,
      totalPrice: this.roundMoney(finalUnitPrice * multiplier),
      taxAmount,
      taxRate,
      applied_price_tier_id: resolution.appliedPriceTierId ?? null,
      applied_price_tier_name: resolution.appliedPriceTierName ?? null,
      is_package_unit: !!resolution.isPackageUnit,
      units_per_package: resolution.unitsPerPackage ?? null,
      // Clear manual price-override flags — a tier change is system-driven.
      isPriceOverridden: false,
      priceOverrideReason: undefined,
    };

    return {
      ...currentState,
      items: updatedItems,
      summary: this.calculateSummary(updatedItems, currentState.appliedDiscounts),
      updatedAt: new Date(),
    };
  }

  private processUpdateCartItemPrice(
    request: UpdateCartItemPriceRequest,
  ): CartState {
    const currentState = this.cartState();
    const itemIndex = currentState.items.findIndex(
      (item) => item.id === request.itemId,
    );

    if (itemIndex === -1) {
      throw new Error('Item not found in cart');
    }
    if (request.finalPrice < 0) {
      throw new Error('El precio no puede ser negativo.');
    }

    const item = currentState.items[itemIndex];
    const taxRate = item.taxRate ?? this.calculateRateSum(item.product);
    const finalPrice = this.roundMoney(Number(request.finalPrice || 0));
    const unitPrice = taxRate > 0 ? finalPrice / (1 + taxRate) : finalPrice;
    const multiplier = resolveLineUnits(item);
    const taxAmount = (finalPrice - unitPrice) * multiplier;

    const updatedItems = [...currentState.items];
    updatedItems[itemIndex] = {
      ...item,
      unitPrice: this.roundMoney(unitPrice),
      finalPrice,
      totalPrice: this.roundMoney(finalPrice * multiplier),
      taxAmount: this.roundMoney(taxAmount),
      originalFinalPrice: item.originalFinalPrice ?? item.finalPrice,
      isPriceOverridden:
        item.itemType === 'custom'
          ? false
          // F-225: `>= 0.01` original rechazaba DESDE 1 centavo — traducción
          // fiel es el umbral por defecto (1) de `differsByAtLeastCents`, no
          // un umbral inventado.
          : differsByAtLeastCents(
              finalPrice,
              item.originalFinalPrice ?? item.finalPrice,
            ),
      priceOverrideReason: request.reason?.trim() || item.priceOverrideReason,
    };

    return {
      ...currentState,
      items: updatedItems,
      summary: this.calculateSummary(
        updatedItems,
        currentState.appliedDiscounts,
      ),
      updatedAt: new Date(),
    };
  }

  /**
   * Process add to cart
   */
  private processAddToCart(request: AddToCartRequest): CartState {
    const currentState = this.cartState();

    // Check if this is a weight product
    const isWeightProduct = !!request.weight && request.weight > 0;

    // For weight products, we don't combine with existing items (different weights)
    // Identity: product.id + variant_id + weight (for weight products)
    // PLUS the cashier's stock-vs-KDS choice (skipKds). Bug 1 (Fase K):
    // two lines of the same product with different skipKds decisions
    // must NOT collapse into a single cart line, otherwise we lose the
    // decision when filtering `skipKds` for the fire-to-kitchen call.
    // QUI-653: `isTakeaway` tiene la MISMA propiedad y por eso entra en la
    // misma clave. Dos líneas del mismo plato, una para llevar y otra para
    // consumo en la mesa, son líneas distintas: fusionarlas perdería una de las
    // dos decisiones en silencio — exactamente el Bug 1 con otro flag.
    // QUI-431: serialized lines carry per-unit serial selections, so they must
    // NOT collapse into an existing cart line (merging would lose the mapping
    // between units and serials). A request with serials always starts a new line.
    // QUI-648: una línea pesada en balanza tampoco se fusiona. Cada pesada es
    // una pieza distinta (dos bandejas de 2,35 kg y 1,80 kg no son "una línea
    // de 4,15 kg" para el cajero, que necesita poder corregir la que se
    // equivocó volviendo a pesarla).
    // QUI-999: a producible product never goes to the KDS (stock or
    // production, decided by the server), so its line is flagged `skipKds`
    // to keep the cart's fire-to-kitchen filter coherent.
    const effectiveSkipKds =
      request.skipKds === true || isProducibleProduct(request.product);
    const hasSerials =
      (request.serial_ids?.length ?? 0) > 0 ||
      (request.serial_numbers?.length ?? 0) > 0;
    const isServiceOrBooking =
      request.product.product_type === 'service' ||
      request.product.requires_booking === true ||
      !!request.booking;
    const existingItemIndex =
      isWeightProduct || hasSerials || isServiceOrBooking || request.capturedByScale === true
        ? -1 // Don't combine weight items / serialized lines / booked services
        : currentState.items.findIndex(
            (item) =>
              item.product.id === request.product.id &&
              (item.variant_id || null) === (request.variant?.id || null) &&
              (item.skipKds ?? false) === effectiveSkipKds &&
              // QUI-999: a new add (default 'stock') never merges into a line
              // the cashier already sent to production.
              (item.fulfillmentChoice ?? 'stock') === 'stock' &&
              (item.isTakeaway ?? false) === (request.isTakeaway === true) &&
              // Adiciones: otro conjunto de opciones es otra línea.
              this.optionKey(item.option_ids) === this.optionKey(request.option_ids) &&
              // Otra nota en una adición es otra línea (producción la recibe tal cual).
              this.optionNotesKey(item.option_notes) === this.optionNotesKey(request.option_notes) &&
              !(item.serial_ids?.length || item.serial_numbers?.length) &&
              !item.booking,
          );

    // Variant-aware pricing (+ adiciones: vista previa del delta por unidad;
    // el servidor recalcula el precio real a partir de `option_ids`). Con las
    // partes per_unit/per_line el delta depende de la cantidad de la línea,
    // igual que en el servidor (per_line ÷ cantidad, al centavo hacia arriba).
    const optionParts = request.option_delta_parts;
    const optionDeltaFor = (qty: number): number =>
      optionParts ? optionUnitDelta(optionParts, qty) : (request.option_delta ?? 0);
    const catalogUnitPrice = this.resolveUnitPrice(request.product, request.variant);
    // QUI-648: cómo se mide el producto. Sin unidad de stock declarada esto es
    // la configuración por pieza y toda la aritmética de abajo colapsa a la
    // histórica (`precio × cantidad`).
    const saleUnit = this.saleUnitService.configFor(request.product);
    const priceUnitQuantity =
      saleUnit.priceUnitQuantity > 1 ? saleUnit.priceUnitQuantity : null;
    let updatedItems: CartItem[];

    if (existingItemIndex >= 0) {
      // Update existing item
      const existingItem = currentState.items[existingItemIndex];
      const newQuantity = existingItem.quantity + request.quantity;
      const optionDelta = optionDeltaFor(newQuantity);
      const basePrice = catalogUnitPrice + optionDelta;
      const finalUnitPrice =
        this.resolveCatalogFinalUnitPrice(
          request.product,
          request.variant,
          catalogUnitPrice,
        ) + optionDelta;
      const mergedUnits = resolveLineUnits({
        ...existingItem,
        quantity: newQuantity,
      });

      updatedItems = [...currentState.items];
      updatedItems[existingItemIndex] = {
        ...existingItem,
        quantity: newQuantity,
        taxAmount: this.calculateItemTaxWithBase(request.product, basePrice, mergedUnits),
        finalPrice: finalUnitPrice,
        totalPrice: mergedUnits * finalUnitPrice,
        notes: request.notes || existingItem.notes,
        ...(existingItem.option_ids?.length
          ? { unitPrice: basePrice, option_delta: optionDelta > 0 ? optionDelta : undefined }
          : {}),
      };
    } else {
      // Add new item
      // Calculate total price for weight products
      const weight = request.weight || 1;
      const quantity = isWeightProduct ? 1 : request.quantity;
      const optionDelta = optionDeltaFor(quantity);
      const basePrice = catalogUnitPrice + optionDelta;
      const finalUnitPrice =
        this.resolveCatalogFinalUnitPrice(
          request.product,
          request.variant,
          catalogUnitPrice,
        ) + optionDelta;
      // Multiplicador monetario único: peso capturado (legado), o cantidad
      // dividida por la escala del precio cuando el producto publica "$X por N
      // unidades". Con escala 1 es la cantidad, como siempre.
      //
      // Una línea recién agregada nunca es una presentación: el empaque solo lo
      // resuelve `processApplyTierToCartItem`, que vuelve a correr después
      // cuando el código pistoleado traía una (`applyScannedPresentation`).
      const lineUnits = resolveLineUnits({
        quantity,
        weight,
        is_weight_product: isWeightProduct,
        is_package_unit: false,
        units_per_package: null,
        price_unit_quantity: priceUnitQuantity,
      });
      const itemTotalPrice = finalUnitPrice * lineUnits;
      // PR #1062 ronda 2 — se anota la unidad cuando hay conversión real: la
      // automática del config, o la que ELIGIÓ el cajero aunque la automática
      // sea la de stock (principal g, pesado en lb → "1 lb", no "453,59 g").
      const chosenUnits = request.sale_unit_override?.stock_units_per_sale_unit;
      const annotateSaleUnit =
        !isWeightProduct &&
        (saleUnit.unitsPerCapture > 1 ||
          (chosenUnits != null && chosenUnits > 0 && chosenUnits !== 1));

      // For weight products, tax is calculated on the total (price * weight), not just price * quantity
      const taxMultiplier = lineUnits;
      const newItem: CartItem = {
        id: this.generateItemId(),
        itemType: 'product',
        product: request.product,
        quantity: quantity,
        unitPrice: basePrice,
        taxAmount: this.calculateItemTaxWithBase(request.product, basePrice, taxMultiplier),
        finalPrice: finalUnitPrice,
        originalFinalPrice: finalUnitPrice,
        totalPrice: itemTotalPrice,
        addedAt: new Date(),
        notes: request.notes,
        variant_id: request.variant?.id,
        variant_sku: request.variant?.sku ?? undefined,
        variant_attributes: request.variant?.attributes
          ?.map(a => `${a.attribute_name}: ${a.attribute_value}`).join(', '),
        variant_display_name: request.variant?.attributes
          ?.map(a => a.attribute_value).join(' / '),
        // Capture the variant's own image so the cart renders the right
        // thumbnail for colored/sized variants. Falls back to the product
        // image in the template when this is undefined.
        variant_image_url: request.variant?.image_url,
        // Weight product fields
        weight: isWeightProduct ? weight : undefined,
        weight_unit: isWeightProduct ? (request.weight_unit || 'kg') : undefined,
        weighed_as: isWeightProduct ? (request.weighed_as ?? null) : undefined,
        stock_units_per_weight_unit: isWeightProduct
          ? (request.stock_units_per_weight_unit ?? null)
          : undefined,
        is_weight_product: isWeightProduct,
        // QUI-648 — la escala en la que el cajero capturó y en la que se muestra
        // la línea. `quantity` sigue viviendo en la unidad mínima. Solo se
        // anota cuando hay conversión real: si la unidad de venta YA es la
        // mínima, la línea se lee como siempre.
        // QUI-978 — la unidad ELEGIDA (g con captura automática kg) gana
        // sobre la automática: el ticket y la reedición hablan de lo que el
        // cajero pesó, no de lo que el sistema habría supuesto.
        sale_unit_code: annotateSaleUnit
          ? (request.sale_unit_override?.code ??
            saleUnit.captureUnit?.code ??
            null)
          : null,
        stock_units_per_sale_unit: annotateSaleUnit
          ? (request.sale_unit_override?.stock_units_per_sale_unit ??
            saleUnit.unitsPerCapture)
          : null,
        // QUI-978 — unidad del precio publicado (ver el modelo).
        price_unit_code: annotateSaleUnit
          ? (request.sale_unit_override?.price_unit_code ??
            saleUnit.captureUnit?.code ??
            null)
          : null,
        price_unit_quantity: isWeightProduct ? null : priceUnitQuantity,
        captured_by_scale: request.capturedByScale === true,
        // Restaurant Suite — Fase K Gap 1: persist the cashier's
        // "usar stock" choice on the cart item. Filtered out of the
        // kitchen-fire call by the POS component.
        skipKds: effectiveSkipKds,
        // QUI-653 — se persiste en la línea porque viaja a
        // `order_items.is_takeaway`: el ticket de cocina y el tiquete impreso lo
        // necesitan después del cobro, a diferencia de `skipKds`, que es
        // cart-local.
        isTakeaway: request.isTakeaway === true,
        // QUI-431: serials chosen for this serialized line (pool ids +
        // free-text). Threaded onto the order payload at checkout.
        serial_ids: request.serial_ids?.length ? request.serial_ids : undefined,
        serial_numbers: request.serial_numbers?.length
          ? request.serial_numbers
          : undefined,
        // CP-POS-SVC-BOOKING-001 — Scheduled appointment details for service lines.
        booking: request.booking,
        option_ids: request.option_ids?.length ? request.option_ids : undefined,
        option_labels: request.option_labels?.length
          ? request.option_labels
          : undefined,
        option_notes: request.option_notes?.length ? request.option_notes : undefined,
        option_delta: optionDelta > 0 ? optionDelta : undefined,
        option_delta_parts: request.option_ids?.length ? optionParts : undefined,
      };
      updatedItems = [newItem, ...currentState.items];
    }

    return {
      ...currentState,
      items: updatedItems,
      summary: this.calculateSummary(
        updatedItems,
        currentState.appliedDiscounts,
      ),
      updatedAt: new Date(),
    };
  }

  /**
   * Process update cart item
   */
  private processUpdateCartItem(request: UpdateCartItemRequest): CartState {
    const currentState = this.cartState();
    const itemIndex = currentState.items.findIndex(
      (item) => item.id === request.itemId,
    );

    if (itemIndex === -1) {
      throw new Error('Item not found in cart');
    }

    const item = currentState.items[itemIndex];

    if (request.quantity <= 0) {
      return this.processRemoveFromCart(request.itemId);
    }

    const variant = item.variant_id
      ? item.product.product_variants?.find((v) => v.id === item.variant_id)
      : undefined;
    if (
      !this.allowNegativeStock() &&
      !item.is_weight_product &&
      this.doesLineTrackInventory(item.product, variant)
    ) {
      const maxQuantity = this.getMaxSellableQuantity(
        item.product,
        variant,
        !!item.is_package_unit,
        item.units_per_package ?? null,
      );
      if (request.quantity > maxQuantity) {
        const unitsHint =
          item.is_package_unit && item.units_per_package
            ? ` (${item.units_per_package} unidades por empaque)`
            : '';
        throw new Error(
          `Stock insuficiente de ${item.product.name}. Máximo permitido: ${maxQuantity}${unitsHint}`,
        );
      }
    }

    const updatedItems = [...currentState.items];
    // Adiciones por línea: el delta por unidad cambia con la cantidad (mismo
    // reparto que el servidor), así que precio unitario y final se ajustan.
    const oldOptionDelta = item.option_delta ?? 0;
    const newOptionDelta = item.option_delta_parts
      ? optionUnitDelta(item.option_delta_parts, request.quantity)
      : oldOptionDelta;
    const finalUnitPrice = item.finalPrice - oldOptionDelta + newOptionDelta;
    const unitPrice = item.unitPrice - oldOptionDelta + newOptionDelta;

    // Peso legado, presentación o escala de precio: un solo multiplicador.
    const lineUnits = resolveLineUnits({ ...item, quantity: request.quantity });
    const newTotalPrice = lineUnits * finalUnitPrice;
    const taxMultiplier = lineUnits;

    updatedItems[itemIndex] = {
      ...item,
      quantity: request.quantity,
      unitPrice,
      ...(item.option_delta_parts
        ? { option_delta: newOptionDelta > 0 ? newOptionDelta : undefined }
        : {}),
      taxAmount: this.calculateItemTaxWithBase(item.product, unitPrice, taxMultiplier),
      finalPrice: finalUnitPrice,
      totalPrice: newTotalPrice,
      // PSVERSION0001 paso 5 — `request.notes || item.notes` hacía imposible
      // BORRAR una nota (undefined/'' caían al valor viejo): el "Quitar nota"
      // de QUI-787 mostraba éxito pero la nota sobrevivía. La presencia de la
      // clave distingue intención: ambos editores de nota la pasan siempre,
      // los cambios solo-cantidad la omiten y preservan.
      notes: 'notes' in request ? request.notes : item.notes,
      // QUI-978 — misma regla para la unidad de venta: reeditar en otra
      // unidad la anota; los cambios solo-cantidad la preservan.
      ...('sale_unit_code' in request
        ? { sale_unit_code: request.sale_unit_code ?? null }
        : {}),
      ...('stock_units_per_sale_unit' in request
        ? { stock_units_per_sale_unit: request.stock_units_per_sale_unit ?? null }
        : {}),
      ...('price_unit_code' in request
        ? { price_unit_code: request.price_unit_code ?? null }
        : {}),
    };

    return {
      ...currentState,
      items: updatedItems,
      summary: this.calculateSummary(
        updatedItems,
        currentState.appliedDiscounts,
      ),
      updatedAt: new Date(),
    };
  }

  /**
   * Process remove from cart
   */
  private processRemoveFromCart(itemId: string): CartState {
    const currentState = this.cartState();
    const updatedItems = currentState.items.filter(
      (item) => item.id !== itemId,
    );

    return {
      ...currentState,
      items: updatedItems,
      summary: this.calculateSummary(
        updatedItems,
        currentState.appliedDiscounts,
      ),
      updatedAt: new Date(),
    };
  }

  /**
   * Process apply discount
   */
  private processApplyDiscount(request: ApplyDiscountRequest): CartState {
    const currentState = this.cartState();
    // Para descuentos, usamos el subtotal BRUTO (con IVA) tal como está en el carrito
    const subtotal = this.calculateSubtotal(currentState.items);

    let discountAmount = 0;
    if (request.type === 'percentage') {
      discountAmount = subtotal * (request.value / 100);
    } else {
      discountAmount = Math.min(request.value, subtotal);
    }

    const newDiscount: CartDiscount = {
      id: this.generateDiscountId(),
      type: request.type,
      value: request.value,
      description: request.description,
      amount: discountAmount,
      promotion_id: request.promotion_id,
    };

    const updatedDiscounts = [...currentState.appliedDiscounts, newDiscount];

    return {
      ...currentState,
      appliedDiscounts: updatedDiscounts,
      summary: this.calculateSummary(currentState.items, updatedDiscounts),
      updatedAt: new Date(),
    };
  }

  /**
   * Process remove discount
   */
  private processRemoveDiscount(discountId: string): CartState {
    const currentState = this.cartState();
    const updatedDiscounts = currentState.appliedDiscounts.filter(
      (discount) => discount.id !== discountId,
    );

    return {
      ...currentState,
      appliedDiscounts: updatedDiscounts,
      summary: this.calculateSummary(currentState.items, updatedDiscounts),
      updatedAt: new Date(),
    };
  }

  /**
   * Calculate cart summary
   */
  private calculateSummary(
    items: CartItem[],
    discounts: CartDiscount[],
  ): CartSummary {
    const grossTotal = this.calculateSubtotal(items); // Gross Total (with tax)
    const grossDiscount = Math.min(
      grossTotal,
      Math.max(
        0,
        discounts.reduce((total, discount) => total + discount.amount, 0),
      ),
    );
    const preDiscountTax = items.reduce((sum, item) => sum + item.taxAmount, 0);

    // C.6 (R-4) — el subtotal es la base NETA recibida (`unitPrice` neto ×
    // `lineUnits`), nunca `grossTotal − taxAmount`: con truncado DIAN la
    // resta no es exacta y deja un residuo huérfano entre Subtotal e IVA.
    const subtotal = this.roundMoney(
      items.reduce((sum, item) => sum + item.unitPrice * resolveLineUnits(item), 0),
    );

    // Regla del dueño (2026-09-28): el cupón/promoción descuenta sobre la base
    // SIN impuesto y el impuesto se recalcula sobre esa base. Reducir el bruto
    // en la fracción f equivale a reducir la base y el impuesto en esa misma
    // f (bruto = base × (1 + tarifa)), así que el descuento en bruto que
    // producen promos/cupón se convierte a base-only y el impuesto sale
    // post-descuento. Cupón 100% => impuesto 0 y total 0.
    const fraction = grossTotal > 0 ? grossDiscount / grossTotal : 0;
    const discountAmount = this.roundMoney(subtotal * fraction);
    const taxAmount = this.roundMoney(preDiscountTax * (1 - fraction));

    // Total = bruto − descuento en bruto (== subtotal − descuento base + impuesto).
    const total = this.roundMoney(grossTotal - grossDiscount);
    const itemCount = items.length;
    const totalItems = items.reduce((sum, item) => sum + item.quantity, 0);

    // Preserve the last backend-resolved withholding so the line does not flash
    // to 0 between an item change and the debounced preview recompute. The
    // reactive preview re-fires whenever subtotal/IVA/customer change.
    const previousSummary = this.cartState().summary;

    return {
      subtotal,
      taxAmount,
      discountAmount,
      total,
      itemCount,
      totalItems,
      withholdingAmount: previousSummary?.withholdingAmount ?? 0,
      withholdingLines: previousSummary?.withholdingLines,
    };
  }

  /**
   * Calculate subtotal
   */
  private calculateSubtotal(items: CartItem[]): number {
    return items.reduce((sum, item) => sum + item.totalPrice, 0);
  }

  private calculatePromotionApplicableTotal(promo: any, items: CartItem[]): number {
    if (promo.scope === 'product') {
      const promoProductIds = (promo.promotion_products || [])
        .map((pp: any) => Number(pp.product_id))
        .filter((id: number) => Number.isFinite(id));

      return items
        .filter((item) => promoProductIds.includes(Number(item.product.id)))
        .reduce((sum, item) => sum + item.totalPrice, 0);
    }

    if (promo.scope === 'category') {
      const promoCategoryIds = (promo.promotion_categories || [])
        .map((pc: any) => Number(pc.category_id))
        .filter((id: number) => Number.isFinite(id));

      return items
        .filter((item) =>
          this.getItemCategoryIds(item).some((categoryId) =>
            promoCategoryIds.includes(categoryId),
          ),
        )
        .reduce((sum, item) => sum + item.totalPrice, 0);
    }

    return this.calculateSubtotal(items);
  }

  private getItemCategoryIds(item: CartItem): number[] {
    const product = item.product as any;
    const categoryIds = Array.isArray(product.category_ids)
      ? product.category_ids
      : product.category_id
        ? [product.category_id]
        : [];

    return categoryIds
      .map((categoryId: string | number) => Number(categoryId))
      .filter((categoryId: number) => Number.isFinite(categoryId));
  }

  private toOptionalNumber(value: unknown): number | null {
    if (value === null || value === undefined || value === '') return null;
    const numericValue = Number(value);
    return Number.isFinite(numericValue) ? numericValue : null;
  }

  /**
   * Calculate tax for a single item
   */
  private calculateItemTax(product: any, quantity: number): number {
    const rateSum = this.calculateRateSum(product);
    return product.price * quantity * rateSum;
  }

  /**
   * Calculate final price for a single item (unit)
   */
  private calculateItemFinalPrice(product: any): number {
    if (product.final_price) return product.final_price;
    const rateSum = this.calculateRateSum(product);
    return product.price * (1 + rateSum);
  }

  /**
   * Calculate tax with a specific base price (for variants)
   */
  private calculateItemTaxWithBase(product: any, basePrice: number, quantity: number): number {
    const rateSum = this.calculateRateSum(product);
    return basePrice * quantity * rateSum;
  }

  /**
   * Precio final de catalogo de la linea: el que YA resolvio el servidor.
   *
   * `products.final_price` y `product_variants.final_price` salen de
   * `resolveLineTotals` en el backend, que respeta `is_inclusive` con la
   * precedencia asignacion > categoria > tasa y trunca a centavos igual que la
   * DIAN. Es exactamente el numero que `payments.service.ts` reconstruye al
   * cobrar para decidir si hubo override de precio.
   *
   * Recalcularlo aca con `calculateRateSum` —que suma las tasas SIN mirar
   * `is_inclusive`— volvia a sumar el impuesto que ya venia dentro del precio
   * publicado: con INC 8 % incluido, 18.500 pasaba a 19.980. El backend
   * reconstruia 18.500, veia 1.480 de diferencia, marcaba override y, con
   * `allow_pos_price_override = false`, rechazaba el cobro con
   * POS_PRICE_OVERRIDE_NOT_ALLOWED_001.
   *
   * La aritmetica local queda solo como respaldo para payloads sin
   * `final_price`. Con variante se cae al calculo sobre `basePrice` —que ya es
   * variant-aware— y nunca a `product.final_price`, que seria el precio del
   * padre y pisaria el `price_override` de la variante.
   */
  private resolveCatalogFinalUnitPrice(
    product: Product,
    variant: PosProductVariant | undefined,
    basePrice: number,
  ): number {
    const serverFinal = variant ? variant.final_price : product.final_price;
    if (serverFinal != null && Number(serverFinal) > 0) return Number(serverFinal);
    return this.calculateItemFinalPriceWithBase(product, basePrice);
  }

  /**
   * Calculate final price with a specific base price (for variants)
   */
  private calculateItemFinalPriceWithBase(product: any, basePrice: number): number {
    const rateSum = this.calculateRateSum(product);
    return basePrice * (1 + rateSum);
  }

  /**
   * Helper to calculate sum of tax rates.
   * Tax rates are stored as decimals in DB (e.g., 0.19 for 19%) — do NOT divide by 100.
   */
  private calculateRateSum(product: any): number {
    return (
      product.tax_assignments?.reduce((rateSum: number, assignment: any) => {
        const assignmentRate =
          assignment.tax_categories?.tax_rates?.reduce(
            (sum: number, tr: any) => sum + parseFloat(tr.rate || '0'),
            0,
          ) || 0;
        return rateSum + assignmentRate;
      }, 0) || 0
    );
  }

  /**
   * F-215 (C.8, tercera boca — 2026-09-14): reparto inclusivo/adicional de
   * `product.tax_assignments`, mismo dato de `calculateRateSum` pero sin
   * cegarse a `is_inclusive`. Precedencia asignación > categoría > tasa —
   * dueño único del criterio en `product-tax-inclusive.util.ts`
   * (`catalogInclusiveDefault`), reutilizado tal cual y no reescrito: es el
   * mismo fallback (`categoria.is_inclusive ?? categoria.tax_rates[0]
   * .is_inclusive ?? false`) que ya rige el formulario de producto (F-007/
   * F-022/F-024). `assignment.is_inclusive`/`tax_categories.is_inclusive`
   * llegan en el payload del backend (`products.service.ts` los trae con
   * `include`, no `select`, así que ningún escalar se recorta) aunque
   * `ProductTaxAssignment`/`TaxCategory` (pos-product.service.ts) no los
   * declaren — misma lectura a la defensiva que ya usa
   * `pos-custom-item-modal.component.ts:readIsInclusive`, no se amplía una
   * interfaz de otro dueño.
   */
  private calculateInclusiveRateSplit(product: any): {
    inclusiveRate: number;
    additionalRate: number;
  } {
    let inclusiveRate = 0;
    let additionalRate = 0;
    for (const assignment of product.tax_assignments ?? []) {
      const rates = assignment?.tax_categories?.tax_rates ?? [];
      const assignmentRate = rates.reduce(
        (sum: number, tr: any) => sum + parseFloat(tr?.rate || '0'),
        0,
      );
      if (assignmentRate === 0) continue;
      const isInclusive =
        assignment?.is_inclusive ??
        catalogInclusiveDefault(assignment?.tax_categories);
      if (isInclusive) {
        inclusiveRate += assignmentRate;
      } else {
        additionalRate += assignmentRate;
      }
    }
    return { inclusiveRate, additionalRate };
  }

  private calculateTaxCategoryRate(
    taxCategory?: { tax_rates?: Array<{ rate: string | number }> } | null,
  ): number {
    return (
      taxCategory?.tax_rates?.reduce(
        (sum, rate) => sum + Number(rate.rate || 0),
        0,
      ) || 0
    );
  }

  private roundMoney(value: number): number {
    return Math.round((Number(value || 0) + Number.EPSILON) * 100) / 100;
  }

  /**
   * Validate add to cart request
   */
  private validateAddToCartRequest(
    request: AddToCartRequest,
  ): CartValidationError[] {
    const errors: CartValidationError[] = [];

    if (!request.product) {
      errors.push({ field: 'product', message: 'Producto es requerido' });
    }

    if (!request.quantity || request.quantity <= 0) {
      errors.push({
        field: 'quantity',
        message: 'Cantidad debe ser mayor a 0',
      });
    }

    if (request.product && request.product.price <= 0) {
      errors.push({
        field: 'price',
        message: 'El producto debe tener un precio mayor a 0',
      });
    }

    // Only validate stock when the line effectively tracks inventory
    if (
      !this.allowNegativeStock() &&
      this.doesLineTrackInventory(request.product, request.variant)
    ) {
      const availableStock = this.getAvailableStock(
        request.product,
        request.variant,
      );

      // Check current cart quantity for this product+variant combo
      const currentState = this.cartState();
      const existingItem = currentState.items.find(
        (item) =>
          item.product.id === request.product.id &&
          (item.variant_id || null) === (request.variant?.id || null),
      );
      const currentCartQuantity = existingItem ? existingItem.quantity : 0;
      const totalRequestedQuantity = currentCartQuantity + request.quantity;
      const requiredPerUnit = existingItem
        ? this.getRequiredStockPerUnit(
            existingItem.product,
            !!existingItem.is_package_unit,
            existingItem.units_per_package ?? null,
          )
        : 1;
      const totalRequiredStock = totalRequestedQuantity * requiredPerUnit;

      if (totalRequiredStock > availableStock) {
        const packageHint =
          requiredPerUnit > 1 ? ` (${requiredPerUnit} unidades por empaque)` : '';
        const visibleAvailable = Math.max(0, availableStock);
        const stockAdvice = 'Actualiza el inventario o pide habilitar «Permitir sobreventa» en Configuración → Logística.';
        errors.push({
          field: 'quantity',
          message: currentCartQuantity > 0
            ? `No puedes agregar ${request.product.name}: ya tienes ${currentCartQuantity} en el carrito${packageHint} y solo hay ${visibleAvailable} unidades disponibles. ${stockAdvice}`
            : `No puedes agregar ${request.product.name}: solo hay ${visibleAvailable} unidades disponibles. ${stockAdvice}`,
        });
      }
    }

    return errors;
  }

  private doesLineTrackInventory(
    product: Product,
    variant?: PosProductVariant,
  ): boolean {
    return variant?.track_inventory_override ?? product.track_inventory ?? true;
  }

  private isTierEnabledForProduct(product: Product, tierId: number): boolean {
    const enabledIds = product.enabled_price_tier_ids ?? [];
    return enabledIds.map(Number).includes(Number(tierId));
  }

  private getAvailableStock(
    product: Product,
    variant?: PosProductVariant,
  ): number {
    if (variant) return Number(variant.stock ?? 0);
    return Number(product.stock ?? 0);
  }

  /** Cashier-facing warning; never substitutes the backend's authoritative stock check. */
  getOversellWarningForItem(item: CartItem): string | null {
    if (!this.allowNegativeStock() || item.itemType === 'custom') return null;
    const variant = item.variant_id
      ? item.product.product_variants?.find((candidate) =>
          Number(candidate.id) === Number(item.variant_id),
        )
      : undefined;
    if (!this.doesLineTrackInventory(item.product, variant)) return null;
    const available = this.getAvailableStock(item.product, variant);
    const requested = this.cartState().items
      .filter((candidate) =>
        candidate.product.id === item.product.id &&
        Number(candidate.variant_id ?? 0) === Number(item.variant_id ?? 0),
      )
      .reduce((sum, candidate) =>
        sum + candidate.quantity * this.getRequiredStockPerUnit(
          candidate.product,
          !!candidate.is_package_unit,
          candidate.units_per_package ?? null,
        ), 0);
    if (requested <= available) return null;
    return `Sobreventa de ${item.product.name}: ${requested} unidades solicitadas, ${available} disponibles. Actualiza el inventario.`;
  }

  /**
   * Stock units consumed per cart line unit. Packaging is now TIER-OWNED:
   * when the applied tier resolves a pack size > 1, each cart `quantity`
   * counts a PACKAGE and consumes `units_per_package` stock units.
   */
  private getRequiredStockPerUnit(
    _product: Product,
    isPackageUnit: boolean,
    unitsPerPackage?: number | null,
  ): number {
    if (!isPackageUnit) {
      return 1;
    }
    const units = Number(unitsPerPackage ?? 1);
    return Number.isFinite(units) && units > 1 ? units : 1;
  }

  private getMaxSellableQuantity(
    product: Product,
    variant: PosProductVariant | undefined,
    isPackageUnit: boolean,
    unitsPerPackage?: number | null,
  ): number {
    if (!this.doesLineTrackInventory(product, variant)) return 999;
    if (this.allowNegativeStock()) return Number.POSITIVE_INFINITY;
    const availableStock = this.getAvailableStock(product, variant);
    const requiredStockPerUnit = this.getRequiredStockPerUnit(
      product,
      isPackageUnit,
      unitsPerPackage,
    );
    return Math.max(0, Math.floor(availableStock / requiredStockPerUnit));
  }

  private resolveUnitPrice(product: Product, variant?: PosProductVariant): number {
    const resolution = this.priceResolver.resolve(
      {
        id: product.id,
        base_price: product.price,
        is_on_sale: product.is_on_sale ?? false,
        sale_price: product.sale_price ?? null,
        track_inventory: product.track_inventory ?? true,
      },
      variant
        ? {
            id: variant.id.toString(),
            price_override: variant.price_override ?? null,
            is_on_sale: variant.is_on_sale ?? false,
            sale_price: variant.sale_price ?? null,
            track_inventory_override: variant.track_inventory_override ?? null,
          }
        : undefined,
    );
    return resolution.unitPrice;
  }

  /**
   * Validate discount request
   */
  private validateDiscountRequest(
    request: ApplyDiscountRequest,
  ): CartValidationError[] {
    const errors: CartValidationError[] = [];
    const currentState = this.cartState();
    const subtotal = this.calculateSubtotal(currentState.items);

    if (subtotal <= 0) {
      errors.push({
        field: 'discount',
        message: 'No se puede aplicar descuento a carrito vacío',
      });
    }

    if (
      request.type === 'percentage' &&
      (request.value <= 0 || request.value > 100)
    ) {
      errors.push({
        field: 'value',
        message: 'Porcentaje debe estar entre 0 y 100',
      });
    }

    if (request.type === 'fixed' && request.value <= 0) {
      errors.push({
        field: 'value',
        message: 'Monto de descuento debe ser mayor a 0',
      });
    }

    if (request.type === 'fixed' && request.value > subtotal) {
      errors.push({
        field: 'value',
        message: 'Descuento no puede ser mayor al subtotal',
      });
    }

    return errors;
  }

  /**
   * Get initial cart state
   */
  private getInitialState(): CartState {
    return {
      items: [],
      customer: null,
      notes: '',
      internalNotes: '',
      appliedDiscounts: [],
      pendingBookings: [],
      summary: {
        subtotal: 0,
        taxAmount: 0,
        discountAmount: 0,
        total: 0,
        itemCount: 0,
        totalItems: 0,
      },
      createdAt: new Date(),
      updatedAt: new Date(),
      // QUI-649 — carrito no adoptado. La adopción se setea cuando llega
      // `booking.order` en la respuesta de la reserva (ver step 4).
      linkedOrderId: null,
      linkedOrderNumber: null,
    };
  }

  /**
   * Generate unique item ID
   */
  /** Clave estable (ids ordenados) del conjunto de adiciones de una línea. */
  private optionKey(ids: number[] | undefined): string {
    return ids?.length ? [...ids].sort((a, b) => a - b).join(',') : '';
  }

  /** Clave estable de las notas por adición de una línea. */
  private optionNotesKey(notes: Array<{ option_id: number; note: string }> | undefined): string {
    return notes?.length
      ? [...notes]
          .sort((a, b) => a.option_id - b.option_id)
          .map((n) => `${n.option_id}:${n.note}`)
          .join('|')
      : '';
  }

  private generateItemId(): string {
    return 'ITEM_' + this.randomId();
  }

  private generateCustomProductId(): string {
    return 'custom-' + this.randomId();
  }

  /**
   * Generate unique discount ID
   */
  private generateDiscountId(): string {
    return 'DISC_' + this.randomId();
  }

  /**
   * Cryptographically unique ID. Uses `crypto.randomUUID()` when available
   * (modern browsers + Node 19+) and falls back to a `Date.now()` + random
   * suffix only in environments where the API is missing. Qui-audit-round-1
   * — `Date.now() + Math.random()` could collide when two lines were added
   * in the same millisecond with the same hash seed (Math.random is not
   * seeded with high entropy). `crypto.randomUUID` is RFC 4122 compliant.
   */
  private randomId(): string {
    const cryptoObj = (typeof globalThis !== 'undefined'
      ? (globalThis as { crypto?: Crypto }).crypto
      : undefined);
    if (cryptoObj && typeof cryptoObj.randomUUID === 'function') {
      return cryptoObj.randomUUID();
    }
    // Defensive fallback for very old environments. Still better than
    // `Date.now() + Math.random()` because it draws from a wider character
    // set and is explicit about the lack of crypto support.
    return (
      Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 14)
    );
  }
}

/** QUI-649 — persisted booking id of a cart line, or undefined (omitted from the payload). */
function lineBookingId(item: CartItem): number | undefined {
  const id = Number(item.booking?.booking_id ?? 0);
  return Number.isFinite(id) && id > 0 ? id : undefined;
}

/**
 * QUI-649 — the booking was saved but could not reach the cart; it was
 * already cancelled. Errors of the booking itself (no slot, no station)
 * come through untouched.
 */
/** QUI-649 (r4 P1-1) — the cashier emptied the cart during the adoption. */
function cartEmptiedDuringAdoption(): Error {
  return new Error(
    'Vaciaste el carrito mientras se agendaba el servicio: el agendado se deshizo.',
  );
}

/**
 * QUI-649 (r4 P2-1) — progress of a `PUT /store/orders/:id/items`: `sent`
 * once the request leaves, `applied` once the server answered OK.
 */
interface AdoptedPutTracker {
  sent(): void;
  applied(): void;
}

export class StationBookingCartError extends Error {
  constructor(
    message: string,
    readonly original?: unknown,
  ) {
    super(message);
    this.name = 'StationBookingCartError';
  }
}

/** QUI-649 (P2-2) — how `scheduleStationBooking` put the booking in the cart. */
export interface StationBookingScheduled {
  outcome: 'adopted' | 'added' | 'attached';
  booking: any;
  bookingId: number;
  state: CartState;
  /** Cart data the adopted order could not keep, to show the cashier. */
  warnings: string[];
}

const nullableId = (value: unknown): number | null =>
  value == null || value === '' ? null : Number(value);

/**
 * QUI-649 (r3 P1-1) — a booking the order can still hold: `pending` or
 * `confirmed`, the only states `PUT /items` accepts. A row without status
 * (older payloads) is kept.
 */
export function isLiveOrderBooking(row: { status?: string | null } | null | undefined): boolean {
  if (!row) return false;
  const status = row.status == null ? '' : String(row.status).toLowerCase();
  return status === '' || status === 'pending' || status === 'confirmed';
}

/**
 * QUI-649 (P1-2) — assigns the order's bookings to its lines, each booking
 * at most once: first by `cart_item_id`, then by product + variant, then by
 * product. Returns one entry per line (undefined = no booking).
 */
export function assignOrderBookingsToLines(
  orderItems: ReadonlyArray<any>,
  bookingRows: ReadonlyArray<any>,
): Array<any | undefined> {
  const unused = [...bookingRows];
  const assigned: Array<any | undefined> = orderItems.map(() => undefined);
  const take = (index: number, matches: (booking: any) => boolean) => {
    if (assigned[index]) return;
    const at = unused.findIndex(matches);
    if (at >= 0) assigned[index] = unused.splice(at, 1)[0];
  };
  orderItems.forEach((item, i) =>
    take(i, (b) => !!b?.cart_item_id && b.cart_item_id === `cart-${item?.id}`),
  );
  orderItems.forEach((item, i) => {
    const productId = Number(item?.product_id ?? 0);
    if (!(productId > 0)) return;
    const variantId = nullableId(item?.product_variant_id);
    take(
      i,
      (b) =>
        Number(b?.product_id) === productId &&
        nullableId(b?.product_variant_id) === variantId,
    );
  });
  orderItems.forEach((item, i) => {
    const productId = Number(item?.product_id ?? 0);
    if (productId > 0) take(i, (b) => Number(b?.product_id) === productId);
  });
  return assigned;
}

const sameProductLine = (a: CartItem, b: CartItem): boolean =>
  String(a.product?.id ?? '') === String(b.product?.id ?? '') &&
  (a.variant_id ?? null) === (b.variant_id ?? null);

/** A schedule that only lives in the cart (service without station). */
const hasLocalOnlyBooking = (item: CartItem): boolean =>
  !!item.booking &&
  !!(item.booking.date || item.booking.start_time) &&
  lineBookingId(item) === undefined;

const pendingKey = (b: PendingBooking): string =>
  `${b.product_id}|${b.date}|${b.start_time}`;

/**
 * QUI-649 (P1-3) — the order stores no schedule for services without
 * station (they are booked after payment from the cart). After the cart
 * is rebuilt from the server, puts each local-only schedule back on its
 * line (same product/variant, each used once) and keeps the matching
 * unsaved `pendingBookings` entries.
 */
export function keepLocalOnlyBookings(
  fresh: CartState,
  sentItems: ReadonlyArray<CartItem>,
  pendingBefore: ReadonlyArray<PendingBooking>,
): CartState {
  const sources = sentItems.filter(hasLocalOnlyBooking);
  if (sources.length === 0 && !pendingBefore.some((b) => !(b.id > 0))) {
    return fresh;
  }
  const items = fresh.items.map((line) => {
    if (line.booking) return line;
    const at = sources.findIndex((source) => sameProductLine(source, line));
    if (at < 0) return line;
    const [source] = sources.splice(at, 1);
    return { ...line, booking: source.booking };
  });
  const sentProducts = new Set(sentItems.map((item) => Number(item.product?.id)));
  const known = new Set(fresh.pendingBookings.map(pendingKey));
  const localOnly = pendingBefore.filter(
    (b) => !(b.id > 0) && sentProducts.has(Number(b.product_id)) && !known.has(pendingKey(b)),
  );
  return {
    ...fresh,
    items,
    pendingBookings: [...fresh.pendingBookings, ...localOnly],
  };
}

/**
 * QUI-649 (P1-1) — the order rows do not carry the station of a booking.
 * After the cart is rebuilt from the server, puts back the station each
 * saved booking had (`sources`, matched by `booking_id`), so the cart knows
 * that line is a saved station booking.
 */
export function keepStationOfBookings(
  fresh: CartState,
  sources: ReadonlyArray<
    Pick<CartItemBooking, 'booking_id' | 'station_id' | 'station_name'> | undefined
  >,
): CartState {
  const byBooking = new Map<number, Pick<CartItemBooking, 'station_id' | 'station_name'>>();
  for (const source of sources) {
    const id = Number(source?.booking_id ?? 0);
    if (id > 0 && source?.station_id != null) byBooking.set(id, source);
  }
  if (byBooking.size === 0) return fresh;
  let changed = false;
  const items = fresh.items.map((line) => {
    const id = lineBookingId(line);
    const source = id === undefined ? undefined : byBooking.get(id);
    if (!source || !line.booking || line.booking.station_id != null) return line;
    changed = true;
    return {
      ...line,
      booking: {
        ...line.booking,
        station_id: source.station_id,
        station_name: line.booking.station_name ?? source.station_name,
      },
    };
  });
  return changed ? { ...fresh, items } : fresh;
}

/** Moves the price of `source` onto `line` (QUI-649: replaced station line). */
function withPriceOf(line: CartItem, source: CartItem): CartItem {
  if (
    line.unitPrice === source.unitPrice &&
    line.finalPrice === source.finalPrice
  ) {
    return line;
  }
  return {
    ...line,
    unitPrice: source.unitPrice,
    finalPrice: source.finalPrice,
    totalPrice: source.totalPrice,
  };
}

/**
 * QUI-649 (P1-3) — what the adopted order could not keep from the local
 * cart. Charging an adopted order uses the order as saved: cart discounts,
 * coupon and note are not applied, and the server may reject a manual
 * price. The cashier must see it before charging.
 */
function adoptionWarnings(
  local: CartState,
  adopted: CartState,
  options: { bookingId?: number; replacesItemId?: string },
): string[] {
  const warnings: string[] = [];
  const orderLabel = `la orden #${adopted.linkedOrderNumber ?? adopted.linkedOrderId}`;
  const hadDiscounts =
    local.appliedDiscounts.length > 0 ||
    !!local.appliedCoupon ||
    local.items.some((item) => (item.discounts?.length ?? 0) > 0);
  const keptDiscounts = adopted.appliedDiscounts.length > 0 || !!adopted.appliedCoupon;
  if (hadDiscounts && !keptDiscounts) {
    warnings.push(
      `Los descuentos (del carrito o por línea) y el cupón no pasaron a ${orderLabel}: el cobro no los aplicará.`,
    );
  }
  const note = (local.notes ?? '').trim();
  if (note && note !== (adopted.notes ?? '').trim()) {
    warnings.push(`La nota del carrito no pasó a ${orderLabel}.`);
  }
  const repriced: string[] = [];
  const unmatched = [...adopted.items];
  const takeLine = (matches: (line: CartItem) => boolean) => {
    const at = unmatched.findIndex(matches);
    return at >= 0 ? unmatched.splice(at, 1)[0] : undefined;
  };
  const replaced = options.replacesItemId
    ? local.items.find((item) => item.id === options.replacesItemId)
    : undefined;
  const pairs: Array<[CartItem, CartItem | undefined]> = [];
  if (replaced && options.bookingId) {
    pairs.push([replaced, takeLine((line) => lineBookingId(line) === options.bookingId)]);
  }
  for (const item of local.items) {
    if (item === replaced) continue;
    pairs.push([item, takeLine((line) => sameProductLine(item, line))]);
  }
  for (const [before, after] of pairs) {
    if (after && differsByAtLeastCents(after.finalPrice, before.finalPrice)) {
      repriced.push(`«${before.product?.name ?? 'Producto'}»`);
    }
  }
  if (repriced.length > 0) {
    warnings.push(
      `${repriced.join(', ')} quedó con el precio guardado en ${orderLabel}, no con el del carrito. Revísalo antes de cobrar.`,
    );
  }
  return warnings;
}
