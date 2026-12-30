import { providerDisplayName } from '../../../../../shared/utils/provider-display-name';
import { bookingNoteText } from '../../../../../shared/utils/booking-note.util';
import { posProductNeedsSchedule } from '../utils/pos-service-schedule.util';
import { Injectable, InjectionToken, signal, computed, inject, DestroyRef, effect, untracked } from '@angular/core';
import { EMPTY, Observable, ReplaySubject, defer, of, throwError, forkJoin } from 'rxjs';
import { linesMissingStationCharge, stationLineAmount } from '../utils/pos-station-deposit.util';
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
  take,
  timeout,
} from 'rxjs/operators';
import { toObservable, takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { AuthFacade } from '../../../../../core/store/auth/auth.facade';
import { StoreSettingsFacade } from '../../../../../core/store/store-settings/store-settings.facade';
import {
  CartItem,
  CartItemBooking,
  CartSummary,
  CancelledCartLine,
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
  PromotionLineScope,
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
import { UnsavedWorkService } from '../../../../../core/app-update/unsaved-work.service';
import { PosCustomer } from '../models/customer.model';
import { PosRewardHoldService } from './pos-reward-hold.service';
import {
  PosProductService,
  PosProductVariant,
  PresentationOverride,
  PresentationTier,
  Product,
  ScannedPresentation,
} from './pos-product.service';
import {
  PosStationBookingService,
  newBookingBlock,
  stationBookingWithOptionsBlocker,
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
import {
  AutomaticPromotionsRequest,
  DiscountCodeRequest,
  PosApiService,
  ServerPromotion,
  ServerSaleTotals,
} from './pos-api.service';
import { formatOrderLineQuantity } from '../../orders/utils/order-line-quantity.util';
import {
  isLegacyWeightLine,
  isPresentationLine,
  scannedBarcodeOf,
  resolveLineUnits,
  resolvePriceUnitQuantity,
  resolvePromotionTierQuantity,
  resolveStockUnitsConsumed,
  WeighedAs,
  weightPayload,
} from '../utils/line-units.util';
import {
  cartDiscountDisplay,
  cartPromotionByLine,
  CartDiscountDisplay,
  CartDiscountRows,
  cartGrossTotal,
  cartLineGross,
  discountedCartTotals,
  grossBeforeDiscount,
  savedCouponAmount,
  savedOrderTipBase,
  lineTaxBeforeDiscount,
  promotionLineScope,
  promotionLineTotal,
  promotionUnitPrice,
  PromotionRules,
} from '../utils/pos-discount-tax.util';
import { buildWithholdingPreviewItems } from '../utils/pos-withholding-preview.util';
import { SavedSaleTotals, unsavedTotalDiffers } from '../utils/saved-sale-totals.util';
import { WithholdingTaxService } from '../../withholding-tax/services/withholding-tax.service';
import { WithholdingPreviewResult } from '../../withholding-tax/interfaces/withholding.interface';
import { CurrencyFormatService } from '../../../../../shared/pipes/currency';
import { planLineName, type PlanQuote } from '../../../../../shared/utils/plan-quote.util';
import {
  PLAN_PAX_LOCKED_MESSAGE,
  PLAN_PAX_MIN_MESSAGE,
  canStepPlanLinePax,
} from '../utils/plan-pax.util';
import { isFreeService } from '../../../../../shared/utils/free-service.util';
import { ToastService } from '../../../../../shared/components/toast/toast.service';
import { parseApiError, readApiErrorStatus } from '../../../../../core/utils/parse-api-error';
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

/**
 * QUI-1224 — unidades por paquete de una línea guardada con presentación, o 1.
 * Las líneas pesadas o con precio por N unidades también guardan
 * `stock_units_consumed`, pero no cuentan paquetes.
 */
function savedPackSize(row: {
  applied_price_tier_id?: unknown;
  stock_units_consumed?: unknown;
  quantity?: unknown;
  weight?: unknown;
  price_unit_quantity?: unknown;
}): number {
  if (row.applied_price_tier_id == null || Number(row.weight ?? 0) > 0) return 1;
  if (Number(row.price_unit_quantity ?? 1) > 1) return 1;
  const size = Number(row.stock_units_consumed ?? 0) / Number(row.quantity ?? 0);
  return Number.isInteger(size) && size > 1 ? size : 1;
}

/** La presentación leída con el código no cabe en las existencias. */
class PresentationStockError extends Error {
  constructor(
    message: string,
    /** Paquetes de esa presentación que sí caben. */
    readonly fits: number,
  ) {
    super(message);
  }
}

const PRESENTATION_UNREADABLE_MESSAGE =
  'No se pudo leer el precio de esta presentación. Inténtalo de nuevo.';
const PRESENTATION_FORBIDDEN_MESSAGE =
  'No tienes permiso para ver los precios de las presentaciones. Pídele a un administrador que lo habilite en tu rol.';
const COUPON_UNREACHABLE_MESSAGE =
  'No pudimos calcular el descuento del código. Revisa tu conexión e inténtalo de nuevo.';
const COUPON_SERVER_MESSAGE =
  'El sistema no pudo calcular el descuento del código. Inténtalo de nuevo en un momento.';
const COUPON_FORBIDDEN_MESSAGE =
  'Tu rol no tiene permiso para calcular cupones. Pídele a un administrador que lo habilite, o quita el cupón para seguir.';
/** Rechazos del código en sí: un error de red, de sesión o de permiso no lo es. */
const isCodeRejection = (error: unknown): boolean =>
  /^(CPN|PROMOTION|LOYALTY)_/.test(String(parseApiError(error).errorCode ?? ''));
/** Con respuesta del servidor la conexión sirve: el problema es otro. */
const couponFailureMessage = (error: unknown): string =>
  Number(readApiErrorStatus(error)) > 0 ? COUPON_SERVER_MESSAGE : COUPON_UNREACHABLE_MESSAGE;
const normalizedCode = (code: unknown): string => String(code ?? '').trim().toUpperCase();
const CATALOG_PRICE_UNREADABLE_MESSAGE =
  'No se pudo leer el precio de catálogo. La orden sigue igual. Inténtalo de nuevo.';

export interface PromotionTierProgress {
  promotion_id: number;
  name: string;
  /** Units still needed to reach the next tier for the promo's scope. */
  remaining_quantity: number;
  /** Benefit of the next tier ("-X%" / "-$Y"). */
  next_benefit_label: string;
}

/**
 * QUI-1312 — carrito aparte de la venta de la caja (orden armada desde un
 * chat). Con `true`, junto a un `PosCartService` propio del componente, calcula
 * igual pero no lee, escribe ni borra la venta en curso guardada en el equipo.
 */
export const POS_CART_ISOLATED = new InjectionToken<boolean>('POS_CART_ISOLATED');

@Injectable({
  providedIn: 'root',
})
export class PosCartService {
  private static readonly STORAGE_PREFIX = 'vendix_pos_cart_';
  private static readonly TTL_MS = 4 * 60 * 60 * 1000; // 4 horas
  /** QUI-1332 — cambios sin guardar de una orden en edición, solo para cruzar una recarga. */
  private static readonly EDIT_STASH_KEY = 'vendix_pos_edit_before_update';
  private static readonly EDIT_STASH_TTL_MS = 3 * 60 * 1000;
  /** Espera tras el último cambio antes de recalcular el cupón. */
  private static readonly COUPON_DEBOUNCE_MS = 300;
  private static readonly COUPON_TIMEOUT_MS = 15_000;

  readonly cartState = signal<CartState>(this.getInitialState());
  private readonly activePromotions = signal<any[]>([]);
  readonly loading = signal<boolean>(false);
  /** Listas de precios que esperan los precios del servidor (`applyTierToCartItems`). */
  private readonly pendingTiers = signal(0);
  readonly applyingTier = computed(() => this.pendingTiers() > 0);
  /** Líneas recién leídas que esperan el precio de su presentación (línea → presentación). */
  private readonly pendingPresentations = new Map<string, number>();

  /** Cambios de una orden guardada que esperan su turno (ver `inSaveOrder`). */
  private readonly saveQueue: Array<() => void> = [];
  private saving = false;
  private rejectedSaves = 0;
  /**
   * QUI-1164 — per-person package lines being re-quoted after + / −: line id → people
   * asked for. The cart shows that number and holds the stepper until the answer.
   */
  readonly planPaxPending = signal<ReadonlyMap<string, number>>(new Map());
  /** Latest people request per line: an older answer never overwrites a newer one. */
  private readonly planPaxRequest = new Map<string, number>();
  private planPaxSeq = 0;

  private readonly isolated = inject(POS_CART_ISOLATED, { optional: true }) === true;
  private destroyRef = inject(DestroyRef);
  private withholdingService = inject(WithholdingTaxService);
  private currencyFormat = inject(CurrencyFormatService);
  private saleUnitService = inject(PosSaleUnitService);
  private priceTierCache = inject(PriceTierCacheService);
  private authFacade = inject(AuthFacade);
  private storeSettingsFacade = inject(StoreSettingsFacade);
  private stationBookings = inject(PosStationBookingService);
  private toast = inject(ToastService);
  private readonly rewardHold = inject(PosRewardHoldService);

  /** Only an explicit store opt-in permits negative sellable stock. */
  readonly allowNegativeStock = computed(
    () => this.storeSettingsFacade.settings()?.inventory?.allow_negative_stock === true,
  );

  /** Promociones automáticas que calculó el servidor y la venta a la que pertenecen. */
  private readonly serverPromotions = signal<{ sale: string; list: ServerPromotion[] } | null>(null);
  /** Venta para la que el servidor no respondió: queda la cuenta de la caja y el cobro la compara. */
  private readonly promotionsFailedFor = signal<string | null>(null);
  /** Venta nueva sobre la que se calculan las automáticas. Una orden guardada conserva las suyas. */
  private readonly promotionSale = computed<string | null>(() => {
    const state = this.cartState();
    if (state.linkedOrderId != null || state.items.length === 0) return null;
    return JSON.stringify(this.automaticPromotionsRequest(state));
  });
  private readonly promotionsPending = computed(() => {
    const { linkedOrderId, items, customer } = this.cartState();
    if (linkedOrderId != null || items.length === 0) return false;
    if (!this.needsServerPromotions(items, customer != null)) return false;
    const sale = this.promotionSale();
    return sale !== this.serverPromotions()?.sale && sale !== this.promotionsFailedFor();
  });

  /** Venta para la que el servidor ya calculó el código puesto. */
  private readonly couponQuotedFor = signal<string | null>(null);
  /** Venta para la que no se pudo calcular (red caída o lenta). */
  private readonly couponFailedFor = signal<string | null>(null);
  /**
   * Venta sobre la que debe calcularse el código puesto; `null` si no hay nada
   * que calcular. Una orden guardada sin cambios conserva el monto del servidor.
   */
  private readonly couponSale = computed<string | null>(() => {
    const state = this.cartState();
    if (!state.appliedCoupon?.code || state.items.length === 0) return null;
    if (state.linkedOrderId != null && !state.hasUnsavedChanges) return null;
    return JSON.stringify(this.discountCodeRequest(state.appliedCoupon.code, state));
  });
  /** El código espera su monto. Primero van las promociones: cambian la compra que descuenta. */
  private readonly couponPending = computed(() => {
    const sale = this.couponSale();
    return (
      !this.promotionsPending() &&
      sale !== null &&
      sale !== this.couponQuotedFor() &&
      sale !== this.couponFailedFor()
    );
  });
  /** La venta cambió y sus descuentos todavía son los de antes: no se cobra. */
  readonly couponChecking = computed(
    () =>
      this.promotionsPending() ||
      this.couponPending() ||
      // QUI-1492 — «Usar premio» en curso. Una orden armada desde un chat no lo espera.
      (!this.isolated && this.rewardHold.pending()),
  );
  /** No se pudo recalcular: el descuento que se ve no es el de esta venta. */
  readonly couponOutdated = computed(() => {
    const sale = this.couponSale();
    return sale !== null && sale === this.couponFailedFor();
  });

  constructor(
    private productService: PosProductService,
    private priceResolver: PriceResolverService,
    private posApi: PosApiService,
  ) {
    this.initWithholdingPreview();
    this.initServerPromotions();
    this.initCouponRecalculation();
    if (this.isolated) return;
    this.initPersistence();
    this.destroyRef.onDestroy(
      inject(UnsavedWorkService).register({
        hasWork: () => this.cartState().items.length > 0,
        preserve: () => this.preserveForReload(),
        discard: () => this.discardEditStash(),
      }),
    );
  }

  /**
   * QUI-1332 — deja la venta a salvo antes de recargar la app. El carrito ya se guarda solo, con
   * 250 ms de espera: aquí se escribe de una vez y se comprueba. Una orden en edición se vuelve a
   * pedir al servidor al cargar, así que sus cambios sin guardar viajan aparte.
   */
  private preserveForReload(): string | null {
    const state = this.cartState();
    if (state.items.length === 0 && state.linkedOrderId == null) return null;
    const label = 'la venta en curso';
    const key = this.getStorageKey();
    try {
      if (!key) return label;
      this.saveToStorage(state);
      if (state.items.length > 0) {
        const saved = JSON.parse(localStorage.getItem(key) ?? 'null');
        if (saved?.state?.items?.length !== state.items.length) return label;
      }
      if (state.linkedOrderId != null) {
        sessionStorage.setItem(
          PosCartService.EDIT_STASH_KEY,
          JSON.stringify({ state, savedAt: Date.now(), storeId: this.authFacade.userStore()?.id }),
        );
      }
      return null;
    } catch {
      return label;
    }
  }

  private discardEditStash(): void {
    try {
      sessionStorage.removeItem(PosCartService.EDIT_STASH_KEY);
    } catch {
      // Sin almacenamiento tampoco hay copia.
    }
  }

  /**
   * QUI-1332 — tras actualizar la app, repone los cambios sin guardar de la orden que se estaba
   * editando encima de lo que devolvió el servidor. Se usa una sola vez.
   */
  restoreEditAfterUpdate(orderId: number): boolean {
    try {
      const raw = sessionStorage.getItem(PosCartService.EDIT_STASH_KEY);
      sessionStorage.removeItem(PosCartService.EDIT_STASH_KEY);
      const stash = JSON.parse(raw ?? 'null');
      if (
        !stash?.state ||
        stash.state.linkedOrderId !== orderId ||
        stash.storeId !== this.authFacade.userStore()?.id ||
        Date.now() - stash.savedAt > PosCartService.EDIT_STASH_TTL_MS
      ) {
        return false;
      }
      // La propina se cobra sobre lo que el servidor tiene guardado hoy.
      const { savedTipBase } = this.cartState();
      this.cartState.set({ ...this.reviveState(stash.state), savedTipBase });
      return true;
    } catch {
      return false;
    }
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
          // QUI-1341: la venta por reemplazar pudo pedirse antes de recuperar el carrito.
          const { replacesOrderId } = this.cartState();
          this.cartState.set(
            replacesOrderId != null && saved.linkedOrderId == null
              ? { ...saved, replacesOrderId }
              : saved,
          );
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
    if (this.isolated) return null;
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

      return this.reviveState(parsed.state);
    } catch {
      return null;
    }
  }

  /** Estado guardado como JSON → estado vivo (fechas y nombre del cliente). */
  private reviveState(state: any): CartState {
    let loadedCustomer = state.customer;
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
      ...state,
      customer: loadedCustomer,
      createdAt: state.createdAt ? new Date(state.createdAt) : new Date(),
      updatedAt: state.updatedAt ? new Date(state.updatedAt) : new Date(),
    };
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
          // QUI-1255 — el mismo cliente editado en la venta (agente de
          // retención, régimen) trae otro `updated_at`: la retención se
          // vuelve a pedir aunque el id no cambie.
          const customerStamp = state.customer?.updated_at
            ? new Date(state.customer.updated_at).getTime() || 0
            : 0;
          const base = Number(state.summary.subtotal ?? 0) || 0;
          const ivaAmount = Number(state.summary.taxAmount ?? 0) || 0;
          // QUI-576 — ver la limitación con promociones por producto/categoría
          // documentada en `buildWithholdingPreviewItems`.
          const items = buildWithholdingPreviewItems(state.items, ivaAmount);
          return { customerId, customerStamp, base, ivaAmount, items };
        }),
        distinctUntilChanged(
          (a, b) =>
            a.customerId === b.customerId &&
            a.customerStamp === b.customerStamp &&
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

  /**
   * QUI-1435 — lo que la caja no puede calcular sola: promociones que se
   * acumulan, el límite por cliente (solo el servidor sabe cuánto la usó) y el
   * tope de descuento de la tienda.
   */
  private needsServerPromotions(items: CartItem[], hasCustomer: boolean): boolean {
    const automatic = this.activePromotions().filter((promo) => promo.is_auto_apply);
    if (automatic.length === 0) return false;
    // Al acumular, el servidor cotiza una escala de toda la orden con su valor
    // general y no con el del tramo: ni siquiera sola la calcula igual la caja.
    const orderScale = automatic.some(
      (promo) => promo.rule_type === 'quantity_tiered' && !promotionLineScope(promo),
    );
    if (this.promotionRules().stacking && (automatic.length > 1 || orderScale)) return true;
    if (hasCustomer && automatic.some((promo) => Number(promo.per_customer_limit) > 0)) return true;
    // El servidor nunca pasa de 90 %.
    const cap = Math.min(
      90,
      Number(this.storeSettingsFacade.settings()?.promotions?.max_combined_discount_percentage ?? 0),
    );
    if (!(cap > 0)) return false;
    const subtotal = this.calculateSubtotal(items.filter((item) => item.itemType !== 'custom'));
    return automatic.some(
      (promo) => (this.quotePromotion(promo, items)?.amount ?? 0) > (subtotal * cap) / 100,
    );
  }

  private automaticPromotionsRequest(state: CartState): AutomaticPromotionsRequest {
    const customerId = Number(state.customer?.id) || undefined;
    return {
      ...(customerId ? { customer_id: customerId } : {}),
      items: this.quoteLines(state),
    };
  }

  /** Pide las automáticas cuando hacen falta y suelta las de una venta que ya cambió. */
  private initServerPromotions(): void {
    toObservable(
      computed(() => {
        if (this.promotionsPending()) return this.promotionSale();
        const server = this.serverPromotions();
        return server !== null && server.sale !== this.promotionSale() ? 'outdated' : null;
      }),
    )
      .pipe(
        switchMap((sale) => {
          if (sale === null) return EMPTY;
          if (sale === 'outdated') return of({ sale, list: null });
          return of(sale).pipe(
            delay(PosCartService.COUPON_DEBOUNCE_MS),
            switchMap(() =>
              defer(() =>
                this.posApi.quoteAutomaticPromotions(JSON.parse(sale) as AutomaticPromotionsRequest),
              ),
            ),
            timeout(PosCartService.COUPON_TIMEOUT_MS),
            map((response) => {
              const list = (response?.data ?? response)?.promotions;
              if (!Array.isArray(list)) throw new Error('El servidor no respondió las promociones');
              return { sale, list: list as ServerPromotion[] };
            }),
            catchError(() => of({ sale, list: null })),
          );
        }),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe(({ sale, list }) => {
        if (sale !== 'outdated' && this.promotionSale() !== sale) return;
        this.serverPromotions.set(list ? { sale, list } : null);
        if (!list && sale !== 'outdated') this.promotionsFailedFor.set(sale);
        if (this.promotionSale() !== null) {
          this.applyPromotions(this.activePromotions()).subscribe();
        }
      });
  }

  /** Las automáticas que calculó el servidor, como descuentos del carrito. */
  private serverDiscounts(list: ServerPromotion[], items: CartItem[]): CartDiscount[] {
    return list.map((promotion): CartDiscount => {
      const known = this.activePromotions().find(
        (promo) => Number(promo.id) === promotion.promotion_id,
      );
      const local = known ? this.quotePromotion(known, items) : null;
      const reached = items.filter((item) =>
        promotion.product_ids.includes(Number(item.product.id)),
      );
      return {
        id: 'PROMO_' + promotion.promotion_id,
        type: promotion.type === 'percentage' ? 'percentage' : 'fixed',
        value: Number(promotion.value),
        description: promotion.name,
        amount: Number(promotion.discount_amount),
        promotion_id: promotion.promotion_id,
        is_auto_applied: true,
        ...(local?.tier ? { badge_label: this.buildTierBadgeLabel(local.tier) } : {}),
        affected_products: this.collectAffectedProducts(promotion, reached),
        line_scope:
          promotion.scope === 'order'
            ? undefined
            : {
                ...local?.line_scope,
                category_ids: undefined,
                product_ids: promotion.product_ids,
                priority: promotion.priority,
              },
      };
    });
  }

  /**
   * QUI-1435 — el servidor rechazó el cobro porque para él la venta vale otra
   * cosa: la pantalla queda con sus montos. Una venta nueva se vuelve a cobrar;
   * una orden guardada queda «sin guardar» para que el cobro pida «Actualizar».
   * El bruto no cambia: es la base del cupón y moverlo lo volvería a calcular.
   */
  showServerTotals(sale: ServerSaleTotals): void {
    if (sale.order_id != null) {
      const current = this.cartState();
      if (Number(current.linkedOrderId) !== Number(sale.order_id)) return;
      this.cartState.set(
        this.withUnsavedChanges({
          ...current,
          appliedDiscounts: this.savedOrderDiscounts(current, sale),
          summary: this.serverSummary(current.summary, sale),
        }),
      );
      return;
    }
    const key = this.promotionSale();
    if (key === null) return;
    // Con un código de promoción, el servidor responde la que ganó, no las automáticas de base.
    if (this.cartState().appliedCoupon?.kind !== 'promotion') {
      this.serverPromotions.set({ sale: key, list: sale.promotions ?? [] });
      this.applyPromotions(this.activePromotions()).subscribe();
    }
    const state = this.cartState();
    this.cartState.set({ ...state, summary: this.serverSummary(state.summary, sale) });
  }

  private serverSummary(summary: CartSummary, sale: ServerSaleTotals): CartSummary {
    return {
      ...summary,
      subtotal: Number(sale.subtotal),
      taxAmount: Number(sale.tax_amount),
      discountAmount: Number(sale.discount_amount),
      total: Number(sale.total),
    };
  }

  /** Descuentos de una orden guardada sin las promociones que el servidor ya no aplica. */
  private savedOrderDiscounts(state: CartState, sale: ServerSaleTotals): CartDiscount[] {
    const automatic = sale.promotions ?? [];
    const applied = new Set(
      sale.applied_promotion_ids ?? automatic.map((promotion) => promotion.promotion_id),
    );
    const kept = state.appliedDiscounts
      .filter((d) => d.promotion_id == null || applied.has(Number(d.promotion_id)))
      .map((d) => {
        const served = automatic.find((p) => p.promotion_id === Number(d.promotion_id));
        return served ? { ...d, amount: Number(served.discount_amount) } : d;
      });
    const shown = new Set(kept.map((d) => Number(d.promotion_id)));
    return [
      ...kept,
      ...this.serverDiscounts(
        automatic.filter((promotion) => !shown.has(promotion.promotion_id)),
        state.items,
      ),
    ];
  }

  /** Vuelve a calcular el código puesto cada vez que cambia la venta. */
  private initCouponRecalculation(): void {
    toObservable(computed(() => (this.couponPending() ? this.couponSale() : null)))
      .pipe(
        // Sin espera al dejar de haber algo pendiente: cancela lo que iba en camino.
        switchMap((sale) =>
          sale === null
            ? EMPTY
            : of(sale).pipe(
                delay(PosCartService.COUPON_DEBOUNCE_MS),
                switchMap(() => this.quoteCode(JSON.parse(sale) as DiscountCodeRequest)),
                map((validation) => ({ sale, validation, error: null as unknown })),
                catchError((error: unknown) => of({ sale, validation: null, error })),
              ),
        ),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe(({ sale, validation, error }) => {
        // Entre la respuesta y ahora la venta pudo cambiar: ya hay otra en camino.
        if (this.couponSale() !== sale) return;
        if (validation) {
          this.applyCouponDiscount(validation);
          this.couponQuotedFor.set(this.couponSale());
          return;
        }
        // Quien espera para cobrar se detiene: el cajero revisa antes de seguir.
        this.rejectedSaves += 1;
        if (!isCodeRejection(error)) {
          this.couponFailedFor.set(sale);
          this.toast.error(
            readApiErrorStatus(error) === 403
              ? COUPON_FORBIDDEN_MESSAGE
              : couponFailureMessage(error),
          );
          return;
        }
        const code = this.cartState().appliedCoupon?.code;
        this.removeCoupon();
        this.toast.warning(parseApiError(error).userMessage, `Se quitó el código ${code}`);
      });
  }

  /** Pide el descuento de un código; falla si no aplica o si el servidor no responde. */
  private quoteCode(request: DiscountCodeRequest): Observable<any> {
    return defer(() => this.posApi.validateCoupon(request)).pipe(
      timeout(PosCartService.COUPON_TIMEOUT_MS),
      map((response) => {
        const validation = response?.data ?? response;
        if (!validation?.valid) throw new Error('El servidor no respondió el descuento');
        return validation;
      }),
    );
  }

  /** Líneas de la venta como las necesita el servidor para calcular descuentos igual que al cobrar. */
  private quoteLines(
    state: CartState,
    promotions: CartDiscount[] = [],
  ): DiscountCodeRequest['items'] {
    const discounts = promotions.length
      ? cartPromotionByLine(state.items, promotions, this.promotionRules())
      : [];
    const promotionOf = new Map(state.items.map((item, i) => [item, discounts[i] ?? 0]));
    return state.items
      .filter((item) => item.itemType !== 'custom' && Number.isFinite(Number(item.product.id)))
      .map((item) => {
        const stockUnits = isPresentationLine(item) ? resolveStockUnitsConsumed(item) : null;
        return {
          product_id: Number(item.product.id),
          variant_id: item.variant_id != null ? Number(item.variant_id) : null,
          category_ids: this.getItemCategoryIds(item),
          line_total: cartLineGross(item),
          ...(promotionOf.get(item)! > 0 ? { promotion_discount: promotionOf.get(item) } : {}),
          quantity: Number(item.quantity || 0),
          unit_price: promotionUnitPrice(item),
          ...(item.applied_price_tier_id != null
            ? { applied_price_tier_id: Number(item.applied_price_tier_id) }
            : {}),
          ...(stockUnits != null ? { stock_units_consumed: Number(stockUnits) } : {}),
          ...(isLegacyWeightLine(item) ? { weight: Number(item.weight) } : {}),
        };
      });
  }

  private discountCodeRequest(code: string, state: CartState): DiscountCodeRequest {
    const items = this.quoteLines(state, this.placedPromotions(state));
    const customerId = Number(state.customer?.id) || undefined;
    return {
      code,
      cart_subtotal: this.couponBase(state),
      ...(customerId ? { customer_id: customerId } : {}),
      product_ids: items.map((item) => item.product_id),
      category_ids: [...new Set(items.flatMap((item) => item.category_ids))],
      ...(state.linkedOrderId != null ? { order_id: Number(state.linkedOrderId) } : {}),
      items,
    };
  }

  /** El carrito trae otro descuento: lo calculado antes ya no dice nada de él. */
  private forgetCouponQuote(): void {
    this.couponQuotedFor.set(null);
    this.couponFailedFor.set(null);
  }

  /**
   * `true` si el descuento del código no es el de esta venta: no se cobra ni se
   * imprime. Si antes falló, lo vuelve a pedir.
   */
  couponBlocksCharge(): boolean {
    const failed = this.couponOutdated();
    if (failed) this.couponFailedFor.set(null);
    if (!failed && !this.couponChecking()) return false;
    this.toast.info('Estamos recalculando el descuento. Intenta de nuevo en un momento.');
    return true;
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
  /** QUI-1472 — IVA por línea y descuentos como se muestran: suman las cifras del resumen. */
  readonly discountDisplay = computed<CartDiscountDisplay>(() => {
    const { items, appliedDiscounts, summary } = this.cartState();
    return cartDiscountDisplay(items, appliedDiscounts, summary, this.promotionRules());
  });

  /** Las mismas cifras para la confirmación, que ya no tiene el carrito. */
  savedDiscountRows(): CartDiscountRows {
    const { amounts } = this.discountDisplay();
    const rows: CartDiscountRows = { promotions: {}, coupon: null };
    for (const discount of this.cartState().appliedDiscounts) {
      const promotionId = discount.promotion_id ?? discount.code_promotion_id;
      if (promotionId != null) rows.promotions[promotionId] = amounts[discount.id];
      else if (this.isCodeDiscount(discount)) rows.coupon = amounts[discount.id];
    }
    return rows;
  }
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
      return this.addItemToAdoptedOrder(request, adoptedId);
    }

    const read = this.scannedPresentationOf(request);
    if (read) {
      return defer(() => {
        const state = this.addPresentation(request, read);
        this.cartState.set(state);
        return of(state);
      });
    }

    return of(request).pipe(
      map((req) => {
        const before = this.cartState().items;
        const state = this.processAddToCart(req);
        return { state, line: state.items.find((item) => !before.includes(item)) };
      }),
      tap(({ state }) => this.cartState.set(state)),
      switchMap(({ state, line }) =>
        request.scannedPriceTierId != null && line
          ? this.applyScannedPresentation(state, request, line)
          : of(state),
      ),
    );
  }

  /**
   * QUI-648 — el código pistoleado pertenece a una presentación del producto,
   * así que la línea entra con esa presentación ya puesta. El cajero no la
   * elige: el código de barras vino justo a resolver en qué unidad se vende.
   *
   * Solo corre si el servidor no entregó la presentación junto con el producto
   * (`scannedPresentationOf`). Si no se puede leer su precio, o no hay
   * existencias para ella, se rechaza: dejarla como unidad suelta entregaría una
   * caja a precio de unidad.
   */
  private applyScannedPresentation(
    state: CartState,
    request: AddToCartRequest,
    target: CartItem,
  ): Observable<CartState> {
    const tierId = Number(request.scannedPriceTierId);
    const productId = Number(request.product.id);
    // Sumó a una línea que ya tiene su precio (el de la presentación o uno
    // escrito a mano) o que lo está esperando: no se vuelve a pedir.
    const settled =
      target.applied_price_tier_id != null ||
      target.isPriceOverridden === true ||
      this.pendingPresentations.has(target.id);
    if (!Number.isFinite(tierId) || !Number.isFinite(productId) || settled) {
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
    const applied$ = this.loadPresentation(productId, tierId).pipe(
      map(({ tier, tierOverrides }) => {
        const line = this.cartState().items.find(({ id }) => id === target.id);
        // Vale el precio que el cajero escribió mientras se consultaba.
        if (!line || this.repricedSince(target, line)) return this.cartState();
        const presentation = { itemId: target.id, tier, tierOverrides, scanned: true };
        try {
          this.cartState.set(this.processApplyTierToCartItem(presentation));
        } catch (error) {
          if (!(error instanceof PresentationStockError)) throw error;
          this.rejectedSaves += 1;
          // Otra lectura de la misma caja sumó aquí mientras cargaba: queda lo que cabe.
          const keeps = line.quantity > request.quantity && error.fits >= request.quantity;
          this.cartState.set(
            keeps
              ? this.processUpdateCartItem({ itemId: target.id, quantity: error.fits })
              : this.processRemoveFromCart(target.id),
          );
          if (keeps) this.cartState.set(this.processApplyTierToCartItem(presentation));
          throw error;
        }
        return this.cartState();
      }),
      catchError((error) => {
        if (error instanceof PresentationStockError) return throwError(() => error);
        const line = this.cartState().items.find(({ id }) => id === target.id);
        if (line && line.applied_price_tier_id == null) {
          this.cartState.set(this.processRemoveFromCart(line.id));
        }
        this.rejectedSaves += 1;
        return throwError(() => new Error(PRESENTATION_UNREADABLE_MESSAGE));
      }),
    );
    return defer(() => {
      this.pendingPresentations.set(target.id, tierId);
      this.pendingTiers.update((count) => count + 1);
      return applied$.pipe(
        finalize(() => {
          this.pendingPresentations.delete(target.id);
          this.pendingTiers.update((count) => count - 1);
        }),
      );
    });
  }

  /**
   * La presentación que el servidor entregó con el producto leído. `null` si el
   * código no era de una presentación o el servidor aún no la entrega. La que ya
   * no está activa la rechaza antes `validateAddToCartRequest`.
   */
  private scannedPresentationOf(request: AddToCartRequest): ScannedPresentation | null {
    return request.scannedPriceTierId != null
      ? (request.product.scanned_presentation ?? null)
      : null;
  }

  /**
   * El carrito con la presentación leída ya puesta. O entra completa, con su
   * precio y su empaque, o falla sin tocar el carrito.
   */
  private addPresentation(
    request: AddToCartRequest,
    read: Omit<ScannedPresentation, 'barcode'> & { barcode?: string },
  ): CartState {
    const mergesInto = this.findMergeTarget(request);
    const before = this.cartState().items;
    const added = this.processAddToCart(request);
    if (mergesInto) {
      return {
        ...added,
        items: added.items.map((item) =>
          item.id === mergesInto.id ? { ...item, scanned_barcode: read.barcode } : item,
        ),
      };
    }
    const line = added.items.find((item) => !before.includes(item))!;
    return this.processApplyTierToCartItem(
      {
        itemId: line.id,
        tier: read.tier,
        tierOverrides: read.overrides,
        scanned: true,
        barcode: read.barcode,
      },
      added,
    );
  }

  /**
   * La presentación y sus precios propios del producto, leídos de las listas. Si
   * no se pueden leer, o ya no está activa, falla: seguir sin ellos calcularía
   * la caja por la regla general.
   */
  private loadPresentation(
    productId: number,
    tierId: number,
  ): Observable<{ tier: PriceTier; tierOverrides: ProductPriceTierOverride[] }> {
    return forkJoin({
      tiers: this.priceTierCache.getActiveTiers(),
      overrides: this.priceTierCache.readProductOverrides(productId),
    }).pipe(
      map(({ tiers, overrides }) => {
        const tier = tiers.find((candidate) => candidate.id === tierId);
        if (!tier) {
          // Pudo activarse después de leer las listas: la próxima vez se vuelven a pedir.
          this.priceTierCache.invalidate();
          throw new Error(PRESENTATION_UNREADABLE_MESSAGE);
        }
        return {
          tier,
          tierOverrides: (overrides ?? []).filter(
            (override) => override.price_tier_id === tierId,
          ),
        };
      }),
    );
  }

  /**
   * Add a billable custom item to the cart.
   */
  addCustomItem(request: AddCustomItemRequest): Observable<CartState> {
    return of(request).pipe(
      map((req) => this.withUnsavedChanges(this.processAddCustomItem(req))),
      tap((newState) => this.cartState.set(newState)),
    );
  }

  /**
   * Update cart item quantity
   */
  updateCartItem(request: UpdateCartItemRequest): Observable<CartState> {
    const update = () =>
      of(request).pipe(
        map((req) => this.withUnsavedChanges(this.processUpdateCartItem(req))),
        tap((newState) => this.cartState.set(newState)),
        tap(() => this.requoteStationLine(request.itemId)),
      );
    // Con un guardado en curso, la recarga de la orden borraría la cantidad.
    return this.saving ? this.inSaveOrder(update) : update();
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
    const before = this.cartState().items.filter((item) => item.id === itemId);
    return this.withCatalogProducts(before, (products) => {
      const args = { itemId, tier, tierOverrides };
      const newState = this.withUnsavedChanges(
        this.processApplyTierToCartItem(args, this.withCatalogProduct(itemId, products)),
      );
      this.cartState.set(newState);
      return newState;
    });
  }

  /**
   * El producto de una orden guardada llega sin precio de catálogo, impuestos ni
   * variantes. Antes de recalcular esas líneas se leen; si alguna no se puede
   * leer no cambia ninguna, porque quedarían en $0. La lectura va en la fila de
   * guardados: otro guardado recarga la orden. Sin líneas así, `apply` corre ya.
   */
  private withCatalogProducts(
    items: CartItem[],
    apply: (products: ReadonlyMap<string, Product>) => CartState,
  ): Observable<CartState> {
    const unpriced = items.filter(
      (item) => item.itemType !== 'custom' && item.product.price == null,
    );
    if (unpriced.length === 0) return defer(() => of(apply(new Map())));

    const ids = [...new Set(unpriced.map((item) => String(item.product.id)))];
    const applied$ = this.inSaveOrder(() =>
      forkJoin(ids.map((id) => this.productService.getCatalogProductById(id))).pipe(
        map((found) => {
          const products = new Map<string, Product>();
          found.forEach((product, index) => {
            if (product) products.set(ids[index], product);
          });
          const current = this.cartState().items;
          const readable = unpriced.every((item) => {
            const product = products.get(String(item.product.id));
            return (
              !!product &&
              current.some(({ id }) => id === item.id) &&
              (item.variant_id == null ||
                product.product_variants?.some(({ id }) => id === item.variant_id) === true)
            );
          });
          if (!readable) throw new Error(CATALOG_PRICE_UNREADABLE_MESSAGE);
          return apply(products);
        }),
      ),
    );
    return defer(() => {
      this.pendingTiers.update((count) => count + 1);
      return applied$.pipe(finalize(() => this.pendingTiers.update((count) => count - 1)));
    });
  }

  /** El carrito con los datos de precio del catálogo en esa línea, si se leyeron. */
  private withCatalogProduct(
    itemId: string,
    products: ReadonlyMap<string, Product>,
  ): CartState {
    const state = this.cartState();
    if (products.size === 0) return state;
    return {
      ...state,
      items: state.items.map((item) => {
        const catalog = products.get(String(item.product.id));
        if (item.id !== itemId || !catalog || item.product.price != null) return item;
        return {
          ...item,
          product: {
            ...item.product,
            price: catalog.price,
            final_price: catalog.final_price,
            is_on_sale: catalog.is_on_sale,
            sale_price: catalog.sale_price,
            tax_assignments: catalog.tax_assignments,
            has_multiple_price_tiers: catalog.has_multiple_price_tiers,
            enabled_price_tier_ids: catalog.enabled_price_tier_ids,
            has_variants: catalog.has_variants,
            product_variants: catalog.product_variants,
          },
        };
      }),
    };
  }

  /**
   * Aplica (o quita, con `tier === null`) una tarifa en varias líneas a la vez:
   * la tarifa preferencial del cliente. Carga una vez los overrides de cada
   * producto y reutiliza `processApplyTierToCartItem`, el mismo cálculo del
   * selector por línea. Las líneas que ya no están en el carrito se ignoran, y
   * también las que cambiaron de precio o de tarifa mientras se consultaba: vale
   * lo último que hizo el cajero. `since` son las líneas de cuando la pidió, si
   * hubo otra consulta antes de llegar aquí.
   */
  applyTierToCartItems(
    itemIds: string[],
    tier: PriceTier | null,
    since: CartItem[] = this.cartState().items,
  ): Observable<CartState> {
    const items = since.filter((item) =>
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

    const applied$ = overrides$.pipe(
      switchMap((overrides) => this.withCatalogProducts(items, (products) => {
        for (const item of items) {
          const line = this.cartState().items.find(({ id }) => id === item.id);
          // La presentación leída con el código manda sobre la lista, aunque siga cargando.
          if (!line || this.pendingPresentations.has(item.id) || this.repricedSince(item, line)) continue;
          const productId = Number(item.product.id);
          this.cartState.set(
            this.withUnsavedChanges(
              this.processApplyTierToCartItem(
                {
                  itemId: item.id,
                  tier,
                  tierOverrides: overrides.filter(
                    (override) => override.product_id === productId,
                  ),
                },
                this.withCatalogProduct(item.id, products),
              ),
            ),
          );
        }
        return this.cartState();
      })),
    );
    return defer(() => {
      this.pendingTiers.update((count) => count + 1);
      return applied$.pipe(
        finalize(() => this.pendingTiers.update((count) => count - 1)),
      );
    });
  }

  /** El cajero escribió un precio o eligió otra tarifa en la línea desde `before`. */
  private repricedSince(before: CartItem, now: CartItem): boolean {
    const typedPrice =
      now.isPriceOverridden === true &&
      (before.isPriceOverridden !== true || now.finalPrice !== before.finalPrice);
    return (
      typedPrice ||
      (now.applied_price_tier_id ?? null) !== (before.applied_price_tier_id ?? null)
    );
  }

  updateCartItemPrice(
    request: UpdateCartItemPriceRequest,
  ): Observable<CartState> {
    const adoptedId = this.cartState().linkedOrderId;
    if (adoptedId != null) {
      return this.replaceAdoptedOrderItems(
        adoptedId,
        () => this.processUpdateCartItemPrice(request).items,
      ).pipe(tap(() => this.requoteStationLine(request.itemId)));
    }
    return of(request).pipe(
      map((req) => this.processUpdateCartItemPrice(req)),
      tap((newState) => this.cartState.set(newState)),
      tap(() => this.requoteStationLine(request.itemId)),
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
    const adoptedId = this.cartState().linkedOrderId;
    if (adoptedId != null) {
      return this.removeItemFromAdoptedOrder(itemId, adoptedId);
    }
    return of(itemId).pipe(
      map((id) => this.processRemoveFromCart(id)),
      tap((newState) => this.cartState.set(newState)),
    );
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
    if (adoptedId == null) return this.resetCartState();
    return this.inSaveOrder(() => this.clearAdoptedCart(adoptedId));
  }

  private clearAdoptedCart(orderId: number): Observable<CartState> {
    const { linkedOrderId, linkedOrderNumber } = this.cartState();
    // Mientras esperaba su turno, el carrito pasó a otra venta: no se toca.
    if (linkedOrderId !== orderId) return of(this.cartState());
    return this.releaseAdoptedOrder(orderId, linkedOrderNumber).pipe(
      switchMap(() => this.resetCartState()),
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
        const next = { ...currentState, customer: normalizedCust, updatedAt: new Date() };
        // Corregir los datos del mismo cliente no cambia la orden.
        const sameCustomer =
          (Number(currentState.customer?.id) || 0) === (Number(normalizedCust?.id) || 0);
        return sameCustomer ? next : this.withUnsavedChanges(next);
      }),
      tap((newState) => {
        this.customerSelectionCount.update((count) => count + 1);
        this.cartState.set(newState);
      }),
    );
  }

  /** QUI-1341 — la venta que este carrito reemplaza; `null` = ninguna. */
  setReplacedOrder(orderId: number | null): void {
    const { replacesOrderId, ...rest } = this.cartState();
    if ((replacesOrderId ?? null) === orderId) return;
    this.cartState.set(orderId == null ? rest : { ...rest, replacesOrderId: orderId });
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
      map((req) => this.withUnsavedChanges(this.processApplyDiscount(req))),
      tap((newState) => this.cartState.set(newState)),
    );
  }

  /**
   * Remove discount from cart
   */
  removeDiscount(discountId: string): Observable<CartState> {
    return of(discountId).pipe(
      map((id) => this.withUnsavedChanges(this.processRemoveDiscount(id))),
      tap((newState) => this.cartState.set(newState)),
    );
  }

  /**
   * QUI-1324 — el editor guardó la orden (`PUT /store/orders/:id/editor`): el
   * carrito espejo vuelve a coincidir con ella y «Imprimir ticket» imprime de
   * nuevo la orden guardada.
   */
  markSaved(order?: SavedSaleTotals & {
    subtotal_amount?: unknown;
    order_items?: ReadonlyArray<unknown> | null;
  }): void {
    this.discardEditStash();
    const current = this.cartState();
    const savedTipBase = savedOrderTipBase(order) ?? current.savedTipBase;
    const saved = this.withSavedCoupon(current, order);
    if (!current.hasUnsavedChanges && savedTipBase === current.savedTipBase && saved === current) {
      return;
    }
    this.cartState.set({ ...saved, hasUnsavedChanges: false, savedTipBase });
    // El servidor guardó otro total (sumó otra promoción, por ejemplo): se muestra
    // la orden como quedó, que es lo que se va a cobrar.
    if (order?.order_items?.length && unsavedTotalDiffers(this.cartState(), order)) {
      this.loadFromOrder(order).subscribe({ error: () => undefined });
    }
  }

  /**
   * QUI-1435 — al cobrar, la orden guardada no valía lo que muestra la pantalla.
   * Si otra persona la cambió, se carga de nuevo (`true`); si no, el cambio es de
   * esta caja y queda «sin guardar» para que el cobro pida «Actualizar».
   */
  syncWithSavedOrder(order: SavedSaleTotals & {
    id?: unknown;
    subtotal_amount?: unknown;
    order_items?: ReadonlyArray<unknown> | null;
  }): boolean {
    const current = this.cartState();
    if (Number(current.linkedOrderId) !== Number(order.id)) return false;
    const savedBase = savedOrderTipBase(order);
    if (
      savedBase != null &&
      current.savedTipBase != null &&
      differsByAtLeastCents(savedBase, current.savedTipBase, 1)
    ) {
      this.loadFromOrder(order).subscribe({ error: () => undefined });
      return true;
    }
    this.cartState.set(this.withUnsavedChanges(current));
    return false;
  }

  /** El código queda con lo que el servidor descontó al guardar: eso es lo que se cobra. */
  private withSavedCoupon(
    state: CartState,
    order?: { subtotal_amount?: unknown; discount_amount?: unknown; tax_amount?: unknown },
  ): CartState {
    const code = state.appliedDiscounts.find((d) => this.isCodeDiscount(d));
    const coupon = state.appliedCoupon;
    if (!code && !coupon?.id) return state;
    const others = state.appliedDiscounts.filter((d) => d !== code);
    const amount = savedCouponAmount(order, state.items, others);
    if (amount === undefined || !differsByAtLeastCents(amount, code?.amount ?? 0, 1)) return state;
    const appliedDiscounts = code
      ? state.appliedDiscounts.map((d) => (d === code ? { ...d, amount } : d))
      : [...others, this.savedCouponDiscount(coupon!, amount)];
    return {
      ...state,
      appliedDiscounts,
      summary: this.calculateSummary(state.items, appliedDiscounts),
    };
  }

  /** El cupón de una orden guardada como descuento del carrito. */
  private savedCouponDiscount(
    coupon: NonNullable<CartState['appliedCoupon']>,
    amount: number,
  ): CartDiscount {
    return {
      id: 'COUPON_' + coupon.id,
      type: coupon.discount_type === 'PERCENTAGE' ? 'percentage' : 'fixed',
      value: coupon.discount_value,
      description: `Cupón ${coupon.code}`,
      amount,
      coupon_id: coupon.id,
      coupon_code: coupon.code,
    };
  }

  /**
   * Guardar las líneas deja la orden sin descuento en el servidor. El código que
   * el cajero tiene puesto (o el que ya quitó) manda sobre el de la orden, y
   * queda sin guardar para que se recalcule sobre las líneas nuevas.
   */
  private withCurrentCoupon(fresh: CartState, current: CartState): CartState {
    const coupon = current.appliedCoupon;
    // Sin código no hay cómo recalcularlo: queda lo que respondió el servidor.
    if (coupon ? !coupon.code : !fresh.appliedCoupon) return fresh;
    const code = current.appliedDiscounts.filter((d) => this.isCodeDiscount(d));
    // La promoción por código ya guardada vuelve también como promoción de la orden.
    const repeated = new Set(code.map((d) => d.code_promotion_id).filter((id) => id != null));
    const appliedDiscounts = [
      ...fresh.appliedDiscounts.filter(
        (d) =>
          !this.isCodeDiscount(d) &&
          !(d.promotion_id != null && repeated.has(d.promotion_id)),
      ),
      ...code,
    ];
    return this.withUnsavedChanges({
      ...fresh,
      appliedCoupon: coupon,
      appliedDiscounts,
      summary: this.calculateSummary(fresh.items, appliedDiscounts),
    });
  }

  /**
   * QUI-1324 — marca como «sin guardar» el cambio local que el cajero hizo en
   * el carrito espejo de una orden. El carrito libre no lleva marca. Las
   * mutaciones que el servidor persiste al instante (agregar, quitar, precio)
   * se resincronizan con `loadFromOrder` y no la necesitan; las automáticas
   * (promociones, retención) tampoco la ponen.
   */
  private withUnsavedChanges(state: CartState): CartState {
    return state.linkedOrderId != null ? { ...state, hasUnsavedChanges: true } : state;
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
    return this.hydrateOrderState(order, true).pipe(tap(() => this.forgetCouponQuote()));
  }

  private hydrateOrderState(order: any, commit: boolean): Observable<CartState> {
    const sale = this.withoutCancelledLines(order);
    return this.restorablePresentations(sale).pipe(
      switchMap((tiers) => this.hydrateOrderLines(sale, commit, tiers)),
    );
  }

  /**
   * QUI-1501 — una línea cancelada no vuelve a la venta: sale de `order_items`
   * antes de armar el carrito, las promociones y las reservas, y queda aparte
   * solo para mostrarla.
   */
  private withoutCancelledLines(order: any): any {
    const rows: any[] = order?.order_items ?? [];
    const cancelled = rows.filter((row) => row.cancelled_at);
    if (cancelled.length === 0) return order;
    // Su cita tampoco pasa a otra línea del mismo servicio.
    const cancelledRefs = new Set(cancelled.flatMap((row) => [`cart-${row.id}`, `oi-${row.id}`]));
    return {
      ...order,
      ...(Array.isArray(order.bookings)
        ? { bookings: order.bookings.filter((b: any) => !cancelledRefs.has(b?.cart_item_id)) }
        : {}),
      order_items: rows.filter((row) => !row.cancelled_at),
      cancelled_items: cancelled.map((row): CancelledCartLine => {
        const line = this.mapOrderItemToCartItem(row, null, new Map());
        return {
          id: Number(row.id),
          name: [line.product.name, line.variant_display_name].filter(Boolean).join(' · '),
          quantity: formatOrderLineQuantity(row),
          total: this.roundMoney(line.totalPrice),
          reason: row.cancellation_reason || null,
        };
      }),
    };
  }

  /**
   * QUI-1224 — presentaciones y listas de precios guardadas en la orden que se
   * pueden volver a enviar. El servidor rechaza la orden completa si una línea trae una lista
   * desactivada o si quien edita no tiene permiso para aplicarla.
   */
  private restorablePresentations(order: any): Observable<ReadonlyMap<number, PriceTier>> {
    const none: ReadonlyMap<number, PriceTier> = new Map<number, PriceTier>();
    const rows: any[] = order?.order_items ?? [];
    if (!rows.some((row) => row.applied_price_tier_id != null)) return of(none);
    if (!this.can('store:products:apply_pricing_tier')) return of(none);
    return this.priceTierCache.getActiveTiers().pipe(
      take(1),
      map((tiers) => new Map(tiers.map((tier) => [Number(tier.id), tier]))),
    );
  }

  private can(permission: string): boolean {
    return (
      this.authFacade.hasPermission(permission) ||
      this.authFacade.isOwner() ||
      this.authFacade.hasAnyRole(['super_admin', 'SUPER_ADMIN'])
    );
  }

  /**
   * Body of `loadFromOrder`. `commit: false` builds the state without
   * touching `cartState` (QUI-649: the station-booking adoption keeps the
   * local cart live until the order holds every line).
   */
  private hydrateOrderLines(
    order: any,
    commit: boolean,
    restorableTiers: ReadonlyMap<number, PriceTier>,
  ): Observable<CartState> {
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
        cancelledItems: order?.cancelled_items,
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
      const built = this.buildLoadedCartState(order, initialItems, restorableTiers);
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

        return this.buildLoadedCartState(order, resolved, restorableTiers);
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
    restorableTiers: ReadonlyMap<number, PriceTier>,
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
      const cartItem = this.mapOrderItemToCartItem(item, product, restorableTiers);
      let matchedBooking = lineBookings[index];

      if (!matchedBooking && (item.notes || item.description)) {
        const text = String(item.notes || item.description || '');
        const match = text.match(/\[BOOKING:(\{.*?\})\]/);
        if (match && match[1]) {
          try {
            const parsed = JSON.parse(match[1]);
            // QUI-1089 r2 (P3-2): a legacy schedule without the id of its
            // booking is not hydrated: as `booking_id: 0` it would read as a
            // new schedule and the next PUT /items would create a booking.
            const legacyId = Number(parsed?.id ?? parsed?.booking_id ?? 0);
            if (Number.isFinite(legacyId) && legacyId > 0) {
              matchedBooking = {
                ...parsed,
                id: legacyId,
                product_id: Number(item.product_id ?? parsed.product_id),
                product_variant_id: item.product_variant_id ?? parsed.product_variant_id ?? null,
              };
            }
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
    this.markSavedCategoryPromotion(order, cartItems, discounts);
    const appliedCoupon = this.mapOrderCouponsToAppliedCoupon(order);
    // Un código de promoción ya viene entre las promociones de la orden.
    const couponAmount =
      appliedCoupon && appliedCoupon.kind !== 'promotion'
        ? savedCouponAmount(order, cartItems, discounts)
        : 0;
    if (appliedCoupon && couponAmount) {
      discounts.push(this.savedCouponDiscount(appliedCoupon, couponAmount));
    }

    return {
      items: cartItems,
      cancelledItems: order?.cancelled_items,
      customer: this.mapOrderUsersToCustomer(order),
      notes: order?.notes ?? '',
      internalNotes: order?.internal_notes ?? '',
      appliedDiscounts: discounts,
      appliedCoupon,
      pendingBookings,
      summary: this.calculateSummary(cartItems, discounts),
      createdAt: new Date(),
      updatedAt: new Date(),
      // Phase D.1 — preserve the linked-order context across the load. This
      // makes the cart "in flight" against an existing order until the cashier
      // explicitly clears it; the editor uses this for re-load + save.
      linkedOrderId: order?.id ?? null,
      linkedOrderNumber: order?.order_number ?? null,
      savedTipBase: savedOrderTipBase(order),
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
    const codeRow = this.savedCodePromotion(order);
    return rows
      .filter((row: any) => row && (row.promotion_id || row.id))
      .map((row: any) => (row === codeRow ? this.savedCodeDiscount(order, row) : {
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
        line_scope: this.savedPromotionScope(order, row),
      }));
  }

  /**
   * Promoción de la orden que se puso con un código. Al editarla, el servidor
   * no conserva `coupon_code`: ahí la delata tener código y no ser automática.
   */
  private savedCodePromotion(order: any): any | undefined {
    if (order?.coupon_id != null || (order?.coupon_uses?.length ?? 0) > 0) return undefined;
    const rows = Array.isArray(order?.order_promotions) ? order.order_promotions : [];
    const typed = normalizedCode(order?.coupon_code);
    return rows.find((row: any) => {
      const code = normalizedCode(row?.promotions?.code);
      if (!code || !row.promotion_id || row.promotions.is_auto_apply === true) return false;
      return typed ? code === typed : row.promotions.is_auto_apply === false;
    });
  }

  /** La promoción por código guardada, igual que recién escrita en la casilla. */
  private savedCodeDiscount(order: any, row: any): CartDiscount {
    const promo = row.promotions;
    return {
      id: 'PROMO_CODE_' + row.promotion_id,
      type: promo.type === 'percentage' ? 'percentage' : 'fixed',
      value: Number(promo.value ?? 0),
      description: `Promoción ${promo.name ?? promo.code}`,
      amount: Number(row.discount_amount ?? 0),
      code_promotion_id: Number(row.promotion_id),
      coupon_code: promo.code,
      line_scope: this.savedPromotionScope(order, row),
    };
  }

  /**
   * Orden guardada: los productos que quedaron con descuento son los de la
   * promoción. Con cupón todas las líneas lo tienen: la promoción vigente dice
   * cuáles son los suyos y, si no se sabe y es una sola, son los que bajaron más
   * que el resto.
   */
  private savedPromotionScope(order: any, row: any): PromotionLineScope | undefined {
    const scope = row.promotions?.scope;
    const hasCoupon =
      !this.savedCodePromotion(order) &&
      (order?.coupon_id != null || !!order?.coupon_code || (order?.coupon_uses?.length ?? 0) > 0);
    if (scope !== 'product' && scope !== 'category') return undefined;
    // Con varias promociones, la vigente dice cuáles de esos son los suyos. Los
    // productos de la orden no traen categorías: a la de categoría le quedan los
    // que no son de otra promoción de producto.
    const liveProductIds = (saved: any): number[] | undefined => {
      const promo = this.activePromotions().find((p) => Number(p.id) === Number(saved.promotion_id));
      return promo ? promotionLineScope(promo)?.product_ids : undefined;
    };
    const mine = liveProductIds(row);
    if (hasCoupon) {
      const inOrder = (order?.order_items ?? [])
        .map((item: any) => Number(item.product_id))
        .filter((id: number) => mine?.includes(id));
      if (inOrder.length > 0) return { product_ids: inOrder };
      // En una escala cada producto puede bajar distinto: ahí no se deduce.
      const deducible =
        order?.order_promotions?.length === 1 && row.promotions?.rule_type !== 'quantity_tiered';
      const deeper = deducible ? this.deeperDiscountedProducts(order) : [];
      return deeper.length > 0 ? { product_ids: deeper } : undefined;
    }
    const others = (order?.order_promotions ?? [])
      .filter((other: any) => Number(other.promotion_id) !== Number(row.promotion_id))
      .flatMap((other: any) => liveProductIds(other) ?? []);
    const productIds = (order?.order_items ?? [])
      .filter((item: any) => item.product_id != null && Number(item.discount_amount ?? 0) > 0)
      .map((item: any) => Number(item.product_id));
    if (productIds.length === 0) return undefined;
    const own = productIds.filter((id: number) => mine?.includes(id) ?? !others.includes(id));
    return { product_ids: own.length > 0 ? own : productIds };
  }

  /**
   * Productos que bajaron más que los demás. El cupón se reparte parejo entre
   * todas las líneas; lo que pase de esa parte es de la promoción. Vacío si todas
   * bajaron igual.
   */
  private deeperDiscountedProducts(order: any): number[] {
    const lines = (order?.order_items ?? [])
      .map((item: any) => ({
        id: item.product_id == null ? null : Number(item.product_id),
        base: Number(item.total_price ?? 0),
        discount: Number(item.discount_amount ?? 0),
      }))
      .filter((line: { base: number }) => line.base > 0);
    if (lines.length === 0) return [];
    const flattest = lines.reduce((min: any, line: any) =>
      line.discount / line.base < min.discount / min.base ? line : min,
    );
    return lines
      .filter((line: any) => {
        const ratio = line.base / flattest.base;
        // 2 ¢ de redondeo en cada una, llevados al tamaño de esta línea.
        return line.id != null && line.discount - flattest.discount * ratio > 0.02 * (1 + ratio);
      })
      .map((line: any) => line.id);
  }

  /**
   * Los productos de la orden no traen categorías: los que quedaron con el
   * descuento de su única promoción, si es de categoría, la recuerdan para
   * poder recalcularla al cambiar cantidades.
   */
  private markSavedCategoryPromotion(
    order: any,
    items: CartItem[],
    discounts: CartDiscount[],
  ): void {
    const rows = order?.order_promotions ?? [];
    if (rows.length !== 1 || rows[0].promotions?.scope !== 'category') return;
    const productIds = discounts[0]?.line_scope?.product_ids ?? [];
    for (const item of items) {
      if (productIds.includes(Number(item.product.id))) {
        item.saved_category_promotion_id = Number(rows[0].promotion_id);
      }
    }
  }

  /**
   * Map the order's coupon use to the cart's `appliedCoupon` shape. We accept
   * either the new `order.coupons[]` join (preferred) or the legacy
   * `order.coupon_code` flat field as fallback.
   */
  private mapOrderCouponsToAppliedCoupon(order: any): CartState['appliedCoupon'] {
    const codePromotion = this.savedCodePromotion(order)?.promotions;
    if (codePromotion) {
      return {
        id: 0,
        code: codePromotion.code,
        discount_type: codePromotion.type === 'percentage' ? 'PERCENTAGE' : 'FIXED_AMOUNT',
        discount_value: Number(codePromotion.value ?? 0),
        kind: 'promotion',
      };
    }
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
  private mapOrderItemToCartItem(
    item: any,
    product: Product | null,
    restorableTiers: ReadonlyMap<number, PriceTier>,
  ): CartItem {
    const unitPrice = Number(item.unit_price ?? 0);
    const quantity = Number(item.quantity ?? 0);
    const totalPrice = Number(item.total_price ?? unitPrice * quantity);
    // Vendida por peso o medida: el precio guardado es por kilo o por metro.
    const priceUnitQuantity = resolvePriceUnitQuantity(item.price_unit_quantity);
    // De balanza: `quantity` es 1 y lo que cobra es el peso guardado.
    const weight = Number(item.weight ?? 0) || 0;
    const weightLine =
      weight > 0
        ? { is_weight_product: true, weight, weight_unit: item.weight_unit || 'kg' }
        : {};
    const lineUnits = resolveLineUnits({
      quantity,
      price_unit_quantity: priceUnitQuantity,
      ...weightLine,
    });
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
      item.final_unit_price ?? totalPrice / (lineUnits || 1),
    );
    // Pesada: según dónde se creó, `tax_amount_item` es el impuesto de un kilo o el
    // de toda la línea. La diferencia entre los dos precios por kilo no se confunde.
    const taxAmount =
      weight > 0
        ? this.roundMoney((finalUnitPrice - unitPrice) * lineUnits)
        : Number(item.tax_amount_item ?? 0) * lineUnits;

    return {
      id: this.generateItemId(),
      product: cartProduct,
      quantity,
      unitPrice,
      finalPrice: finalUnitPrice,
      totalPrice: finalUnitPrice * lineUnits,
      taxAmount,
      ...(priceUnitQuantity > 1 ? { price_unit_quantity: priceUnitQuantity } : {}),
      ...weightLine,
      addedAt: new Date(),
      itemType:
        item.item_type === 'custom' || !item.product_id ? 'custom' : 'product',
      description: item.description || undefined,
      // Hotfix G — the line keeps its kitchen note in the cart (without the
      // internal schedule marker) so editing or clearing it is saved.
      notes: bookingNoteText(item.notes) ?? undefined,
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
      ...this.mapOrderItemPresentation(item, cartProduct, restorableTiers),
      ...this.mapOrderItemOptions(item, quantity),
    } as CartItem;
  }

  /**
   * QUI-1224 — la caja guardada vuelve como caja, para que una unidad suelta no
   * se le sume, y la lista de precios del cliente vuelve con su línea, para que
   * otra unidad conserve ese precio. Solo se repone si se puede volver a enviar.
   */
  private mapOrderItemPresentation(
    item: any,
    product: Product,
    restorableTiers: ReadonlyMap<number, PriceTier>,
  ): Partial<CartItem> {
    if (item.applied_price_tier_id == null) return {};
    const packSize = savedPackSize(item);
    const tierId = Number(item.applied_price_tier_id);
    const assigned: Array<{ price_tier_id: number }> | undefined = (
      product as { product_price_tier_assignments?: Array<{ price_tier_id: number }> }
    ).product_price_tier_assignments;
    const isAssigned =
      assigned == null || assigned.some((row) => Number(row.price_tier_id) === tierId);
    const canSend = restorableTiers.has(tierId) && isAssigned;
    const savedTier: { is_active?: boolean } | null | undefined = item.applied_price_tier;
    if (packSize <= 1) {
      // Un empaque cuyo tamaño no quedó guardado no se trata como lista de cliente.
      const isPackage = Number(restorableTiers.get(tierId)?.units_per_package ?? 1) > 1;
      return canSend && !isPackage
        ? {
            applied_price_tier_id: tierId,
            applied_price_tier_name: item.applied_price_tier_name_snapshot ?? null,
          }
        : {};
    }
    return {
      is_package_unit: true,
      units_per_package: packSize,
      applied_price_tier_name: item.applied_price_tier_name_snapshot ?? null,
      // La orden dice si la caja sigue activa: quien no puede ver las listas
      // también la conserva, y el servidor acepta la que ya estaba guardada.
      ...((savedTier ? savedTier.is_active === true && isAssigned : canSend)
        ? { applied_price_tier_id: tierId }
        : {}),
    };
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
   * Used after adding a line with options to an open table: the server already
   * holds the account and the cart is reloaded from it. The POS replaces its local cart with the server's view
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
        this.forgetCouponQuote();
        this.loading.set(false);
      }),
      catchError((err) => {
        this.rejectedSaves += 1;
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
  ): Observable<CartState> {
    // Build the merged item list (existing items + new line) and push it to
    // the backend. processAddToCart produces the in-memory merged state; we
    // just need its `items` serialized in the shape the backend expects.
    const read = this.scannedPresentationOf(request);
    return this.replaceAdoptedOrderItems(orderId, () => {
      if (read) return this.addPresentation(request, read).items;
      return request.scannedPriceTierId != null && !this.findMergeTarget(request)
        ? this.itemsWithPresentation(request)
        : this.processAddToCart(request).items;
    });
  }

  /**
   * Líneas de la orden guardada con la presentación recién leída, ya con su
   * precio y su empaque. Aquí se guarda al instante: sin ese precio no se
   * agrega nada, porque la caja quedaría guardada como unidad suelta.
   */
  private itemsWithPresentation(request: AddToCartRequest): Observable<CartItem[]> {
    if (!this.can('store:price-tiers:read')) {
      return throwError(() => new Error(PRESENTATION_FORBIDDEN_MESSAGE));
    }
    const tierId = Number(request.scannedPriceTierId);
    return this.loadPresentation(Number(request.product.id), tierId).pipe(
      catchError(() => throwError(() => new Error(PRESENTATION_UNREADABLE_MESSAGE))),
      map(
        ({ tier, tierOverrides }) =>
          this.addPresentation(request, { tier, overrides: tierOverrides }).items,
      ),
    );
  }

  /** Cuántos cambios de una orden guardada no se pudieron guardar. */
  rejectedSaveCount(): number {
    return this.rejectedSaves;
  }

  /**
   * QUI-1224 — los cambios de una orden guardada van de a uno. Cada guardado
   * manda la lista completa de líneas: si dos se cruzan, el segundo devuelve
   * el precio viejo del primero. `work` se ejecuta cuando terminó el anterior
   * y ahí lee el carrito. Un cambio ya pedido se guarda aunque la pantalla que
   * lo pidió se cierre.
   */
  private inSaveOrder<T>(work: () => Observable<T>): Observable<T> {
    return defer(() => {
      const result = new ReplaySubject<T>();
      this.saveQueue.push(() => {
        defer(work)
          .pipe(
            tap({ error: () => (this.rejectedSaves += 1) }),
            finalize(() => {
              this.saving = false;
              this.runNextSave();
            }),
          )
          .subscribe(result);
      });
      this.runNextSave();
      return result;
    });
  }

  /**
   * QUI-1224 — «Guardar» de una orden guardada: va en la misma fila que los
   * precios, para que ninguno de los dos pise al otro.
   */
  saveOrder<T>(work: () => Observable<T>): Observable<T> {
    return this.inSaveOrder(() => {
      this.loading.set(true);
      const done = () => this.loading.set(false);
      return defer(work).pipe(tap({ error: done, complete: done }));
    });
  }

  private runNextSave(): void {
    if (this.saving) return;
    const next = this.saveQueue.shift();
    if (!next) return;
    this.saving = true;
    next();
  }

  /**
   * QUI-649 — replaces the full line list of an adopted order via
   * `PUT /store/orders/:id/items` and re-syncs the cart from the server
   * (the source of truth once an order is adopted). Shared by add, remove
   * and the scheduling of a service line. A new scheduled line carries its
   * `booking` block, so the server creates the reservation in the same
   * transaction (QUI-1089); on failure the cart state is left untouched.
   * `buildItems` runs when its turn comes (`inSaveOrder`), over the cart the
   * previous save left.
   */
  private replaceAdoptedOrderItems(
    orderId: number,
    buildItems: () => CartItem[] | Observable<CartItem[]>,
  ): Observable<CartState> {
    const closed = () =>
      this.cartState().linkedOrderId !== orderId
        ? throwError(() => new Error('La orden ya no está abierta. El cambio no se guardó.'))
        : null;
    return this.inSaveOrder(() => {
      const items = closed() ?? buildItems();
      if (Array.isArray(items)) return this.putAdoptedOrderItems(orderId, items);
      this.loading.set(true);
      return items.pipe(
        // Mientras cargaba el precio, el cajero pudo pasar a otra venta.
        switchMap((loaded) => closed() ?? this.putAdoptedOrderItems(orderId, loaded)),
        tap({ error: () => this.loading.set(false) }),
      );
    });
  }

  private putAdoptedOrderItems(
    orderId: number,
    items: CartItem[],
  ): Observable<CartState> {
    this.loading.set(true);
    const payloadItems = this.serializeItemsForAdoptedOrder(items);

    return defer(() => this.posApi.updateOrderItems(orderId, payloadItems)).pipe(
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
            return this.hydrateOrderState(freshOrder, false);
          }),
          // QUI-649 (r4 P2-1) — the PUT is already saved: a transient
          // failure of the reload is retried before giving up.
          retry(1),
        );
      }),
      // The order rows do not carry the station of a booking: keep it.
      map((fresh) =>
        keepLineIds(
          keepStationOfBookings(
            fresh,
            items.map((item) => item.booking),
          ),
          items,
        ),
      ),
      map((fresh) => {
        const current = this.cartState();
        this.loading.set(false);
        // El cajero pasó a otra venta mientras se guardaba: no se le reemplaza.
        if (current.linkedOrderId !== orderId) return current;
        // El cliente y las notas del encabezado no viajan aquí: se conservan
        // los que eligió el cajero, y la orden sigue marcada «sin guardar».
        const customerPending =
          (Number(current.customer?.id) || 0) !== (Number(fresh.customer?.id) || 0);
        const next = {
          ...this.withCurrentCoupon(fresh, current),
          customer: current.customer,
          ...(customerPending ? { hasUnsavedChanges: true } : {}),
          notes: current.notes,
          internalNotes: current.internalNotes,
        };
        this.cartState.set(next);
        this.forgetCouponQuote();
        return next;
      }),
      catchError((err) => {
        this.loading.set(false);
        return throwError(() => err);
      }),
    );
  }

  /**
   * QUI-1089 — schedules a service line, with or without station. Nothing
   * that creates a booking or an order runs here: the schedule is only
   * stored on the cart line (`CartItem.booking`) and travels with the order
   * creation (`POST /store/payments/pos`, `items[].booking`) or, for an
   * adopted order, with `PUT /store/orders/:id/items` (`items[].booking`),
   * where the server creates the reservation in the same transaction.
   *  - Block with a saved booking id (reschedule): the existing booking is
   *    moved right away (`PATCH /store/reservations/:id/reschedule`) and
   *    the line takes the new schedule.
   *  - New booking + `line` (grid): the line is added with its schedule.
   *  - New booking + `replacesItemId`: the existing line takes the schedule
   *    (free cart: local; adopted cart: `PUT /items` carries the block).
   * The cart state only changes on success: a rejected request (slot taken,
   * validation) propagates untouched and the cart is not lost.
   */
  scheduleServiceLine(request: {
    block: Record<string, any>;
    /** New line to add (scheduling from the product grid). */
    line?: AddToCartRequest;
    /** Cart line being scheduled. */
    replacesItemId?: string;
  }): Observable<ServiceLineScheduled> {
    const existingId = nullableId(request.block['booking_id'] ?? request.block['id']) ?? 0;
    if (existingId > 0) {
      return this.stationBookings.rescheduleBooking(request.block).pipe(
        switchMap(() => {
          const booking = toLineBooking(request.block, existingId);
          return request.line
            ? this.addToCart({ ...request.line, booking })
            : this.setLineBooking(request.replacesItemId, booking);
        }),
        map((state) => ({ state, bookingId: existingId })),
      );
    }

    // QUI-1193: a new station schedule carries what the station asks to reserve it.
    return this.withStationCharge(request, toLineBooking(request.block)).pipe(
      switchMap((booking) => {
        if (request.line) {
          const knownIds = new Set(this.cartState().items.map((item) => item.id));
          return defer(() => this.addToCart({ ...request.line!, booking })).pipe(
            tap((state) =>
              state.items.filter((item) => !knownIds.has(item.id)).forEach((item) => this.requoteStationLine(item.id)),
            ),
            map((state) => ({ state, bookingId: 0 })),
          );
        }
        const adoptedId = this.cartState().linkedOrderId;
        if (adoptedId != null && request.replacesItemId) {
          return this.replaceAdoptedOrderItems(adoptedId, () =>
            this.cartState().items.map((item) =>
              item.id === request.replacesItemId ? { ...item, booking } : item,
            ),
          ).pipe(
            map((state) => ({ state, bookingId: 0 })),
          );
        }
        return this.setLineBooking(request.replacesItemId, booking).pipe(
          map((state) => ({ state, bookingId: 0 })),
        );
      }),
    );
  }

  /**
   * Re-reads the station deposit quote of the new station schedules that have none (the first
   * read failed). Emits how many lines still have no quote after the retry.
   */
  refreshMissingStationCharges(): Observable<number> {
    return defer(() => {
      const missing = linesMissingStationCharge(this.cartState());
      if (missing.length === 0) return of(0);
      return forkJoin(
        missing.map((item) =>
          this.stationBookings
            .stationCharge({
              stationId: Number(item.booking?.station_id ?? 0),
              productId: Number(item.product?.id ?? 0),
              variantId: item.variant_id != null ? Number(item.variant_id) : null,
              date: item.booking?.date ?? '',
              startTime: item.booking?.start_time ?? '',
              lineAmount: stationLineAmount(item),
            })
            .pipe(map((charge) => ({ id: item.id, charge }))),
        ),
      ).pipe(
        map((results) => {
          const found = new Map(
            results.filter((r) => !!r.charge).map((r) => [r.id, r.charge!] as const),
          );
          if (found.size > 0) {
            const current = this.cartState();
            this.cartState.set({
              ...current,
              items: current.items.map((item) =>
                found.has(item.id) && item.booking
                  ? { ...item, booking: { ...item.booking, station_charge: found.get(item.id)! } }
                  : item,
              ),
              updatedAt: new Date(),
            });
          }
          return missing.length - found.size;
        }),
      );
    });
  }

  /** Last quote request per line: only the latest one may write `station_charge` (last change wins). */
  private stationQuoteSeq = new Map<string, number>();

  /**
   * The deposit rule depends on the line amount (final unit price x quantity), so a quantity or
   * price change re-reads the station quote of a new station schedule. The answer is written only
   * if it is the latest request of the line and quantity and price did not change meanwhile.
   * No quote (`null`) clears the stored one: the server rule answers at payment.
   */
  private requoteStationLine(itemId: string): void {
    const item = this.cartState().items.find((line) => line.id === itemId);
    const booking = item?.booking;
    if (!item || !booking || !(Number(booking.station_id ?? 0) > 0) || Number(booking.booking_id ?? 0) > 0) {
      return;
    }
    const seq = (this.stationQuoteSeq.get(itemId) ?? 0) + 1;
    this.stationQuoteSeq.set(itemId, seq);
    const { quantity, finalPrice } = item;
    this.stationBookings
      .stationCharge({
        stationId: Number(booking.station_id),
        productId: Number(item.product?.id ?? 0),
        variantId: item.variant_id != null ? Number(item.variant_id) : null,
        date: booking.date ?? '',
        startTime: booking.start_time ?? '',
        lineAmount: stationLineAmount(item),
      })
      .subscribe((charge) => {
        if (this.stationQuoteSeq.get(itemId) !== seq) return;
        const current = this.cartState();
        const line = current.items.find((l) => l.id === itemId);
        if (!line?.booking || line.quantity !== quantity || line.finalPrice !== finalPrice) return;
        const { station_charge: _old, ...rest } = line.booking;
        this.cartState.set({
          ...current,
          items: current.items.map((l) =>
            l.id === itemId ? { ...l, booking: charge ? { ...rest, station_charge: charge } : rest } : l,
          ),
          updatedAt: new Date(),
        });
      });
  }

  /** The booking with the station deposit quote (`station_charge`); untouched without a station. */
  private withStationCharge(
    request: { block: Record<string, any>; line?: AddToCartRequest; replacesItemId?: string },
    booking: CartItemBooking,
  ): Observable<CartItemBooking> {
    const stationId = Number(booking.station_id ?? 0);
    if (!(stationId > 0)) return of(booking);
    const target = request.replacesItemId
      ? this.cartState().items.find((item) => item.id === request.replacesItemId)
      : undefined;
    const productId = Number(
      request.line?.product?.id ?? target?.product?.id ?? request.block['product_id'] ?? 0,
    );
    const variantId =
      request.line?.variant?.id ?? target?.variant_id ?? request.block['product_variant_id'] ?? null;
    return this.stationBookings
      .stationCharge({
        stationId,
        productId,
        variantId: variantId != null ? Number(variantId) : null,
        date: booking.date,
        startTime: booking.start_time,
        // A new line has no price yet (the cart resolves it on add): it is re-quoted right after.
        lineAmount: target ? stationLineAmount(target) : null,
      })
      .pipe(map((charge) => (charge ? { ...booking, station_charge: charge } : booking)));
  }

  /**
   * Group package (plan): the line price is the server quote total of the whole
   * group, quantity 1, and the name carries the people/price label. The server
   * recomputes both when the order is created, so this is only the preview.
   */
  private applyPlanQuote(item: CartItem): CartItem {
    const booking = item.booking;
    const quoted = Number(booking?.quoted_price);
    if (!booking || !Number.isFinite(quoted) || quoted < 0 || booking.pax_adults == null) {
      return item;
    }
    // The quote is the plan price BEFORE added taxes, exactly what the server
    // feeds to `calculateProductTaxes` (payments.service.ts, `planQuote`): an
    // inclusive tax is already inside it and an additional one goes on top.
    // Same net/gross split as the price-tier path, so cart total = order total.
    const { inclusiveRate, additionalRate } = this.calculateInclusiveRateSplit(item.product);
    const unitPrice = this.roundMoney(estimateNetBase(quoted, inclusiveRate));
    const finalPrice = this.roundMoney(
      estimatePriceWithTax(quoted, [
        { rateFraction: inclusiveRate, inclusive: true },
        { rateFraction: additionalRate, inclusive: false },
      ]),
    );
    const baseName = booking.plan_base_name ?? item.product.name;
    const label = this.planLabel(booking, baseName, booking.quoted_unit_price ?? quoted);
    return {
      ...item,
      quantity: 1,
      unitPrice,
      finalPrice,
      originalFinalPrice: finalPrice,
      totalPrice: finalPrice,
      taxAmount: this.roundMoney(finalPrice - unitPrice),
      isPriceOverridden: false,
      priceOverrideReason: undefined,
      product: { ...item.product, name: label },
      booking: { ...booking, plan_base_name: baseName },
    };
  }

  /** Name of a plan line: the package name plus its people (and per-person price). */
  private planLabel(booking: CartItemBooking, baseName: string, unitPrice: number): string {
    const totalPax = this.planTotalPax(booking);
    return planLineName(
      baseName,
      {
        priceMode: booking.plan_price_mode ?? 'per_group',
        totalPax,
        unitPrice,
        groupSized: booking.plan_group_sized,
      },
      (value) => this.currencyFormat.format(value),
    );
  }

  /**
   * QUI-1153: name of a plan line after the cashier edits its price. The line is the
   * whole group (quantity 1), so the per-person price follows the same ratio as the
   * edit; the server names the order line with the same rule. Not a plan line: null.
   */
  private planLabelAtPrice(item: CartItem, finalPrice: number): string | null {
    const unitPrice = this.planUnitPriceAtPrice(item, finalPrice);
    const booking = item.booking;
    if (unitPrice === null || !booking?.plan_base_name) return null;
    return this.planLabel(booking, booking.plan_base_name, unitPrice);
  }

  /** Unit (per-person) price a plan line shows when its total is edited to `finalPrice`. */
  private planUnitPriceAtPrice(item: CartItem, finalPrice: number): number | null {
    const booking = item.booking;
    const quotedUnit = Number(booking?.quoted_unit_price ?? booking?.quoted_price);
    if (!booking?.plan_base_name || booking.pax_adults == null || !Number.isFinite(quotedUnit)) {
      return null;
    }
    const original = Number(item.originalFinalPrice ?? item.finalPrice);
    const totalPax = this.planTotalPax(booking);
    const unitPrice =
      original > 0
        ? (quotedUnit * finalPrice) / original
        : totalPax > 0
          ? finalPrice / totalPax
          : quotedUnit;
    return this.roundMoney(unitPrice);
  }

  private planTotalPax(booking: CartItemBooking): number {
    return booking.quoted_total_pax ?? (booking.pax_adults ?? 0) + (booking.pax_children ?? 0);
  }

  /**
   * QUI-1158 pulido: texts of the «Editar precio de venta» dialog for a per-person package.
   * The line holds the whole group, so the field is labelled as the group total and the
   * helper previews the per-person price the line will show. Any other line: null (the
   * dialog keeps its usual texts).
   */
  planPriceEditHints(
    item: CartItem,
  ): { label: string; helperFor: (value: string) => string } | null {
    const booking = item.booking;
    if (booking?.plan_price_mode !== 'per_person' || this.planUnitPriceAtPrice(item, 0) === null) {
      return null;
    }
    const totalPax = this.planTotalPax(booking);
    const people = `${totalPax} ${totalPax === 1 ? 'persona' : 'personas'}`;
    return {
      label: `Precio total del grupo (${people})`,
      helperFor: (value: string) => {
        const text = String(value ?? '').trim();
        const price = Number(text);
        if (!text || !Number.isFinite(price) || price < 0) {
          return `Escribe el total del grupo de ${people}.`;
        }
        const unit = this.planUnitPriceAtPrice(item, price) ?? 0;
        return `Quedan ${people} × ${this.currencyFormat.format(unit)} por persona.`;
      },
    };
  }

  /** Immutable update of the schedule stored on one cart line. */
  private setLineBooking(
    itemId: string | undefined,
    booking: CartItemBooking,
  ): Observable<CartState> {
    return defer(() => {
      const current = this.cartState();
      if (!itemId || !current.items.some((item) => item.id === itemId)) {
        return throwError(
          () => new Error('El servicio ya no está en el carrito. Agrégalo de nuevo.'),
        );
      }
      const next: CartState = {
        ...current,
        items: current.items.map((item) =>
          item.id === itemId ? this.applyPlanQuote({ ...item, booking }) : item,
        ),
        updatedAt: new Date(),
      };
      this.cartState.set(next);
      return of(next);
    });
  }

  /**
   * QUI-1164 — + / − of a per-person package line. The cart shows the group size as
   * the line quantity; the change goes to the adults (the main type, never below one)
   * and children keep their count (they change from the service schedule). The server
   * quote re-prices the group and checks its limits and the event seats; the line stays
   * one unit (a plan line is one booking). A price the cashier edited keeps its
   * per-person value (QUI-1153). A rejected quote leaves the line untouched.
   */
  updatePlanLinePax(itemId: string, totalPax: number): Observable<CartState> {
    return defer(() => {
      const current = this.cartState();
      const item = current.items.find((candidate) => candidate.id === itemId);
      if (!item || !canStepPlanLinePax(item, current.linkedOrderId)) {
        return throwError(() => new Error(PLAN_PAX_LOCKED_MESSAGE));
      }
      const booking = item.booking!;
      const adults = Number(booking.pax_adults ?? 1);
      const children = Number(booking.pax_children ?? 0);
      const nextAdults = adults + (Math.floor(Number(totalPax)) - (adults + children));
      if (!Number.isFinite(nextAdults) || nextAdults < 1) {
        return throwError(() => new Error(PLAN_PAX_MIN_MESSAGE));
      }
      if (nextAdults === adults) return of(current);

      const seq = ++this.planPaxSeq;
      this.planPaxRequest.set(itemId, seq);
      this.setPlanPaxPending(itemId, nextAdults + children);
      const variantId = Number(item.variant_id ?? 0);
      return this.stationBookings
        .quotePlan(Number(item.product.id), {
          date: String(booking.date).slice(0, 10),
          ...(booking.departure_id != null ? { departure_id: booking.departure_id } : {}),
          pax_adults: nextAdults,
          pax_children: children,
          ...(variantId > 0 ? { product_variant_id: variantId } : {}),
        })
        .pipe(
          map((quote) => this.applyPlanPaxQuote(itemId, seq, nextAdults, quote)),
          // A rejection frees the line before the error reaches the cashier (the stepper
          // goes back to the real people with the message); finalize covers a cancel.
          catchError((err) => {
            if (this.planPaxRequest.get(itemId) === seq) this.clearPlanPaxRequest(itemId);
            return throwError(() => err);
          }),
          finalize(() => {
            if (this.planPaxRequest.get(itemId) === seq) this.clearPlanPaxRequest(itemId);
          }),
        );
    });
  }

  /** QUI-1164 — the line takes the people and the server quote of its latest request. */
  private applyPlanPaxQuote(
    itemId: string,
    seq: number,
    adults: number,
    quote: PlanQuote,
  ): CartState {
    const current = this.cartState();
    const index = current.items.findIndex((candidate) => candidate.id === itemId);
    if (index === -1 || this.planPaxRequest.get(itemId) !== seq) return current;
    this.clearPlanPaxRequest(itemId);

    const item = current.items[index];
    const booking: CartItemBooking = {
      ...item.booking!,
      pax_adults: adults,
      plan_price_mode: quote.price_mode,
      quoted_price: Number(quote.price),
      quoted_unit_price: Number(quote.unit_price),
      quoted_total_pax: Number(quote.total_pax),
      ...(typeof quote.group_sized === 'boolean' ? { plan_group_sized: quote.group_sized } : {}),
      return_date: quote.return_date ?? null,
    };
    // A cashier edit is a ratio of the quoted price: the per-person price stays the agreed one.
    const original = Number(item.originalFinalPrice ?? item.finalPrice);
    const edited = item.isPriceOverridden === true && original > 0;
    const requoted = this.applyPlanQuote({ ...item, booking });
    const items = [...current.items];
    items[index] = edited
      ? requoted
      : { ...requoted, isPriceOverridden: false, priceOverrideReason: undefined };
    const next: CartState = {
      ...current,
      items,
      summary: this.calculateSummary(items, current.appliedDiscounts),
      updatedAt: new Date(),
    };
    this.cartState.set(next);
    if (!edited) return next;

    const repriced = this.processUpdateCartItemPrice({
      itemId,
      finalPrice: this.roundMoney((requoted.finalPrice * Number(item.finalPrice)) / original),
      reason: item.priceOverrideReason,
    });
    this.cartState.set(repriced);
    return repriced;
  }

  private setPlanPaxPending(itemId: string, totalPax: number): void {
    const pending = new Map(this.planPaxPending());
    pending.set(itemId, totalPax);
    this.planPaxPending.set(pending);
  }

  private clearPlanPaxRequest(itemId: string): void {
    this.planPaxRequest.delete(itemId);
    if (!this.planPaxPending().has(itemId)) return;
    const pending = new Map(this.planPaxPending());
    pending.delete(itemId);
    this.planPaxPending.set(pending);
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
   * QUI-649 — reason why a station booking cannot be scheduled on the
   * current cart, or null. Business rule kept by Rafael in QUI-1089: a free
   * cart with add-on lines cannot schedule a station service (the pay and
   * draft paths apply the same rule, `findUnscheduledStationLine`).
   */
  stationBookingOrderBlocker(excludeItemId?: string): string | null {
    return stationBookingWithOptionsBlocker(this.cartState(), {
      scheduling: true,
      excludeItemId,
    });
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
        ...weightPayload(it),
        // QUI-1224 — sin esto el servidor guarda la caja como una unidad suelta
        // y la línea con lista de precios del cliente olvida su lista.
        ...(it.applied_price_tier_id != null
          ? { applied_price_tier_id: it.applied_price_tier_id }
          : {}),
        ...scannedBarcodeOf(it),
        variant_sku: it.variant_sku ?? null,
        variant_attributes: it.variant_attributes ?? null,
        // Hotfix G — the note travels in `notes`; it is no longer copied into
        // `description`, where it went stale once the note was edited.
        description: it.description ?? null,
        // Hotfix G — the KDS, comanda and production read `order_items.notes`.
        // Always sent: '' clears it (the server keeps the schedule marker).
        notes: (it.notes ?? '').trim(),
        // QUI-649 — PUT /items replaces the whole list: a station line must
        // carry its booking or the server rejects it (and a retained line
        // without it would cancel its booking).
        booking_id: lineBookingId(it),
        // QUI-1089 — a line scheduled in the cart carries its block: the
        // server creates the reservation inside the same transaction.
        ...(lineBookingId(it) === undefined && newBookingBlock(it)
          ? { booking: newBookingBlock(it) }
          : {}),
        // QUI-1158 — forward explicit price-override audit fields so adopted
        // orders (including scheduled packages/plans) persist edited prices.
        ...(it.isPriceOverridden === true
          ? {
              is_price_overridden: true,
              ...(it.priceOverrideReason
                ? { price_override_reason: it.priceOverrideReason }
                : {}),
              ...(it.originalFinalPrice != null
                ? { catalog_final_price: Number(it.originalFinalPrice.toFixed(2)) }
                : {}),
            }
          : {}),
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
    return this.inSaveOrder(() => {
      const current = this.cartState();
      if (current.linkedOrderId !== orderId) return of(current);
      const remaining = current.items.filter((item) => item.id !== itemId);
      return remaining.length === 0
        ? this.clearAdoptedCart(orderId)
        : this.putAdoptedOrderItems(orderId, remaining);
    });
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
      tap((response) => {
        // QUI-1089 r2 (P2-4): a booking with a deposit survives the
        // cancellation; the cashier is told to cancel it from Reservas.
        const warnings: unknown = response?.data?.warnings;
        if (Array.isArray(warnings)) {
          for (const warning of warnings) {
            if (typeof warning === 'string' && warning) this.toast.warning(warning, undefined, 6000);
          }
        }
      }),
      map(() => undefined),
      catchError((err) => {
        // Log only — never block the cashier on a backend release failure.
        // The order can be re-cancelled from the orders module.
        // QUI-1440 — it still has a delivered product and stays open: say who cancels it.
        const parsed = parseApiError(err);
        if (parsed.errorCode === 'ORD_ITEM_CANCEL_DELIVERED_PERM_001') {
          this.toast.warning(parsed.userMessage, `La orden ${orderNumber ?? orderId} sigue abierta`, 6000);
        }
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

    const newState: CartState = this.withUnsavedChanges({
      ...currentState,
      items: updatedItems,
      summary: this.calculateSummary(updatedItems, currentState.appliedDiscounts),
      updatedAt: new Date(),
    });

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
   * With `quantity_grouping: 'per_product'` each product resolves its own tier;
   * see `quotePromotion`.
   */
  applyPromotions(activePromotions: any[]): Observable<CartState> {
    this.setActivePromotions(activePromotions);
    return of(activePromotions).pipe(
      map((promotions) => {
        const currentState = this.cartState();

        // Remove previously auto-applied promotion discounts
        const manualDiscounts = currentState.appliedDiscounts.filter(d => !d.is_auto_applied);

        // Compra mínima: el motor no recibe los ítems libres.
        const subtotal = this.calculateSubtotal(
          currentState.items.filter((item) => item.itemType !== 'custom'),
        );
        const quotedIds = new Set<number>();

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

          // Un candidato que no descuenta nada NO compite: con más prioridad
          // le quitaría el lugar al descuento que sí aplica (igual que el motor).
          const quoted = this.quotePromotion(promo, currentState.items);
          if (!quoted) continue;

          const priority = Number(promo.priority ?? 0);
          const id = Number(promo.id);
          quotedIds.add(id);
          if (
            winner !== null &&
            (priority > winner.priority || (priority === winner.priority && id >= winner.id))
          ) {
            continue;
          }
          winner = {
            discount: {
              id: 'PROMO_' + promo.id,
              type: promo.type === 'percentage' ? 'percentage' : 'fixed',
              value: Number(promo.value),
              description: promo.name,
              amount: quoted.amount,
              promotion_id: promo.id,
              is_auto_applied: true,
              // Presentation-only tier label (mirrors backend "Desde N und: -X%").
              ...(quoted.tier ? { badge_label: this.buildTierBadgeLabel(quoted.tier) } : {}),
              // Empty for `scope: 'order'`: the UI hides the suffix.
              affected_products: this.collectAffectedProducts(promo, quoted.items),
              line_scope: quoted.line_scope,
            },
            priority,
            id,
          };
        }

        // Push ONLY the winner to the final discounts list. All other
        // evaluated candidates are discarded by the "highest priority wins"
        // rule. If no candidate passed the guards, `winner` is null and
        // `promoDiscounts` remains empty.
        const server = this.serverPromotions();
        if (server !== null && server.sale === this.promotionSale()) {
          promoDiscounts.push(...this.serverDiscounts(server.list, currentState.items));
        } else if (winner) {
          promoDiscounts.push(winner.discount);
        }

        // La orden sin tocar conserva los montos que guardó el servidor.
        const winnerId: number | null = promoDiscounts[0]?.promotion_id ?? null;
        const saved = manualDiscounts.filter((d) => this.isSavedPromotion(d));
        if (
          currentState.linkedOrderId != null &&
          !currentState.hasUnsavedChanges &&
          manualDiscounts.length === currentState.appliedDiscounts.length &&
          (manualDiscounts.some((d) => d.code_promotion_id != null) ||
            (saved.length > 0 &&
              (winnerId === null ||
                saved.some((d) => Number(d.promotion_id) === Number(winnerId)))))
        ) {
          return currentState;
        }

        const kept = manualDiscounts.filter(
          (d) =>
            !this.isSavedPromotion(d) ||
            this.keepsSavedPromotion(d, promotions, currentState.items, winnerId, quotedIds),
        );
        const updatedDiscounts = [...kept, ...promoDiscounts];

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

  /** Promoción que la orden abierta ya traía guardada. */
  private isSavedPromotion(discount: CartDiscount): boolean {
    return discount.id.startsWith('ORDER_PROMO_');
  }

  /**
   * Al recalcular, una automática vigente ya compitió con las demás: conservar
   * también la guardada la sumaría dos veces. Se queda si no está vigente, si se
   * puso a mano, si no se puede recalcular (categoría desconocida) o si la
   * tienda acumula y todavía aplica.
   */
  private keepsSavedPromotion(
    saved: CartDiscount,
    promotions: any[],
    items: CartItem[],
    winnerId: number | null,
    quotedIds: ReadonlySet<number>,
  ): boolean {
    const id = Number(saved.promotion_id);
    if (id === Number(winnerId)) return false;
    const promo = promotions.find((p) => Number(p.id) === id);
    if (!promo?.is_auto_apply) return true;
    if (quotedIds.has(id)) return this.promotionRules().stacking === true;
    return (
      promo.scope === 'category' &&
      !items.some((item) => item.saved_category_promotion_id === id) &&
      items.some(
        (item) => item.itemType !== 'custom' && this.getItemCategoryIds(item).length === 0,
      )
    );
  }

  /** Promociones vigentes de la tienda: dicen a qué líneas va la de un código. */
  setActivePromotions(promotions: any[]): void {
    const next = promotions ?? [];
    if (next === this.activePromotions()) return;
    this.activePromotions.set(next);
    // Cambió la lista: lo que respondió el servidor puede no valer ya.
    this.serverPromotions.set(null);
    this.promotionsFailedFor.set(null);
  }

  /**
   * Monto y alcance de UNA promoción sobre el carrito, como la evalúa el motor
   * del servidor; `null` si no descuenta. En una escala el tramo se decide con
   * la cantidad de todo el alcance o, si es «Por producto», con la de cada
   * producto: los que no llegan a un tramo no participan.
   */
  private quotePromotion(
    promo: any,
    items: CartItem[],
  ): { amount: number; items: CartItem[]; line_scope?: PromotionLineScope; tier?: any } | null {
    const totalOf = (list: CartItem[]) =>
      this.roundMoney(list.reduce((sum, item) => sum + promotionLineTotal(item), 0));
    let lines = this.getPromotionApplicableItems(promo, items);
    // Líneas de una orden guardada, sin categorías: el alcance son sus productos.
    const scope = lines.some((item) => item.saved_category_promotion_id === Number(promo.id))
      ? {
          product_ids: lines.map((item) => Number(item.product.id)),
          priority: Number(promo.priority ?? 0),
        }
      : promotionLineScope(promo);
    let raw = 0;
    let line_scope = scope;
    let tier: any;

    if (promo.rule_type === 'quantity_tiered') {
      const groups = this.matchedTiers(promo, lines);
      if (groups.length === 0) return null;
      for (const group of groups) {
        const value = Number(group.tier.value);
        const total = totalOf(group.items);
        const rate =
          group.tier.type === 'percentage'
            ? value / 100
            : total > 0
              ? Math.min(value, total) / total
              : 0;
        // El servidor redondea el descuento de cada línea.
        if (rate > 0) {
          raw += group.items.reduce(
            (sum, item) => sum + this.roundMoney(promotionLineTotal(item) * Math.min(1, rate)),
            0,
          );
        }
        if (!tier || value > Number(tier.value)) tier = group.tier;
      }
      lines = groups.flatMap((group) => group.items);
      if (scope && promo.quantity_grouping === 'per_product') {
        const idsOf = (list: CartItem[]) => [...new Set(list.map((item) => Number(item.product.id)))];
        line_scope = {
          product_ids: idsOf(lines),
          priority: scope.priority,
          product_tiers: groups.map((group) => ({
            product_ids: idsOf(group.items),
            type: group.tier.type === 'percentage' ? 'percentage' : 'fixed',
            value: Number(group.tier.value),
          })),
        };
      } else if (scope && tier.type === 'percentage') {
        line_scope = { ...scope, tier_percentage: Number(tier.value) };
      }
    } else {
      raw =
        promo.type === 'percentage'
          ? totalOf(lines) * (Number(promo.value) / 100)
          : Number(promo.value);
    }

    const max = this.toOptionalNumber(promo.max_discount_amount);
    const amount = this.roundMoney(
      Math.min(raw, totalOf(lines), max !== null && max > 0 ? max : Infinity),
    );
    return amount > 0 ? { amount, items: lines, line_scope, tier } : null;
  }

  /** Tramos de una escala que alcanza el carrito, cada uno con sus líneas. */
  private matchedTiers(promo: any, items: CartItem[]): Array<{ tier: any; items: CartItem[] }> {
    const tiers = [...(promo.promotion_quantity_tiers ?? [])].sort(
      (a: any, b: any) =>
        a.min_quantity - b.min_quantity ||
        (a.sort_order ?? 0) - (b.sort_order ?? 0) ||
        Number(a.id) - Number(b.id),
    );
    const byProduct = new Map<number, CartItem[]>();
    for (const item of items) {
      const key = promo.quantity_grouping === 'per_product' ? Number(item.product.id) : 0;
      byProduct.set(key, [...(byProduct.get(key) ?? []), item]);
    }
    const matched = new Map<any, CartItem[]>();
    for (const group of byProduct.values()) {
      const quantity = group.reduce((sum, item) => sum + this.getEffectiveItemQuantity(item), 0);
      const tier = tiers.find(
        (t: any) => t.min_quantity <= quantity && (t.max_quantity ?? Infinity) >= quantity,
      );
      if (tier) matched.set(tier, [...(matched.get(tier) ?? []), ...group]);
    }
    return [...matched].map(([tier, group]) => ({ tier, items: group }));
  }

  /** Reglas de promociones de la tienda, con los mismos valores por defecto del servidor. */
  private promotionRules(): PromotionRules {
    const settings = this.storeSettingsFacade.settings()?.promotions;
    return {
      stacking: settings?.evaluation_strategy === 'stacking_groups',
      allowOrderStacking: settings?.allow_order_promo_stacking !== false,
      excludeTierPricedLines: settings?.exclude_tier_priced_lines === true,
    };
  }

  /** Alcance y monto propio de la promoción de un código escrito en la casilla de cupón. */
  private codePromotion(promotionId: number): Pick<CartDiscount, 'line_scope' | 'full_amount'> {
    const promo = this.activePromotions().find((p) => Number(p.id) === promotionId);
    if (!promo) return {};
    const quoted = this.quotePromotion(promo, this.cartState().items);
    if (!quoted) return { line_scope: promotionLineScope(promo) };
    // Al acumular, el motor no usa el tramo en una escala de toda la orden: ahí
    // solo es confiable el monto que respondió al validar el código.
    if (promo.rule_type === 'quantity_tiered' && !quoted.line_scope) return {};
    return { line_scope: quoted.line_scope, full_amount: quoted.amount };
  }

  /**
   * Compra sobre la que el servidor calcula el cupón: el bruto antes del
   * descuento menos las promociones que ya están puestas.
   */
  couponBase(state: CartState = this.cartState()): number {
    const promotions = this.placedPromotions(state).reduce((sum, d) => sum + d.amount, 0);
    return Math.max(0, this.roundMoney(grossBeforeDiscount(state.summary) - promotions));
  }

  /** Promociones puestas en la venta, sin la que entró por la casilla de código. */
  private placedPromotions({ appliedDiscounts }: CartState): CartDiscount[] {
    return appliedDiscounts.filter((d) => d.promotion_id != null && !this.isCodeDiscount(d));
  }

  /**
   * Pick the items that fall inside the promotion's scope (product, category,
   * or order-wide). Como el motor: sin ítems libres y, si la tienda lo pide, sin
   * precio mayorista en las de producto o categoría.
   */
  private getPromotionApplicableItems(promo: any, allItems: CartItem[]): CartItem[] {
    const excludeTierPriced =
      promo.scope !== 'order' && this.promotionRules().excludeTierPricedLines === true;
    const items = allItems.filter(
      (item) =>
        item.itemType !== 'custom' &&
        !(excludeTierPriced && Number(item.applied_price_tier_id) > 0),
    );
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
      return items.filter(
        (item) =>
          item.saved_category_promotion_id === Number(promo.id) ||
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
      // «Por producto»: cada producto cuenta aparte, igual que `matchedTiers`.
      const quantities = new Map<number, number>();
      for (const item of applicableItems) {
        const key = promo.quantity_grouping === 'per_product' ? Number(item.product.id) : 0;
        quantities.set(key, (quantities.get(key) ?? 0) + this.getEffectiveItemQuantity(item));
      }

      // Next tier = first tier whose threshold is still ABOVE the current qty.
      // Only in-scope items already in the cart count; the closest one wins.
      let nextTier: any;
      let remaining = Infinity;
      for (const quantity of quantities.values()) {
        if (quantity <= 0) continue;
        const tier = sortedTiers.find((t: any) => Number(t.min_quantity) > quantity);
        const missing = tier ? Number(tier.min_quantity) - quantity : Infinity;
        if (missing < remaining) {
          nextTier = tier;
          remaining = missing;
        }
      }
      if (!nextTier) continue;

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
   * cuenta el backend (ver `resolvePromotionTierQuantity`).
   */
  private getEffectiveItemQuantity(item: CartItem): number {
    return item ? resolvePromotionTierQuantity(item) : 0;
  }

  /** Pone un código en la venta. El error trae un mensaje listo para el cajero. */
  applyCode(typed: string): Observable<CartState> {
    const request = this.discountCodeRequest(typed.trim().toUpperCase(), this.cartState());
    return this.quoteCode(request).pipe(
      catchError((error: unknown) =>
        throwError(
          () =>
            new Error(
              isCodeRejection(error) || readApiErrorStatus(error) === 403
                ? parseApiError(error).userMessage
                : couponFailureMessage(error),
            ),
        ),
      ),
      switchMap((validation) => this.applyCouponDiscount(validation)),
      tap((state) => {
        // Si la venta cambió mientras se validaba, se vuelve a calcular sola.
        const quoted = { ...request, code: state.appliedCoupon?.code };
        this.couponQuotedFor.set(JSON.stringify(quoted));
      }),
    );
  }

  /**
   * Apply a coupon code as a discount (new coupon system)
   */
  applyCouponDiscount(couponValidation: any): Observable<CartState> {
    const currentState = this.cartState();

    // La casilla de código acepta cupones y códigos de promoción (cupón
    // primero, lo decide el backend). Una promoción por código ocupa el lugar
    // del cupón y viaja al cobro como `coupon_code`.
    const isPromotionCode = couponValidation.kind === 'promotion';
    // Remove any previously applied coupon / promotion code. La misma promoción
    // guardada en la orden también sale: si no, se descuenta dos veces.
    const withoutCoupon = currentState.appliedDiscounts.filter(
      (d) =>
        !this.isCodeDiscount(d) &&
        !(
          isPromotionCode &&
          this.isSavedPromotion(d) &&
          Number(d.promotion_id) === Number(couponValidation.promotion_id)
        ),
    );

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
      // Tope del cobro: el cupón no descuenta más que lo que dejan las promociones.
      amount: isPromotionCode
        ? Number(couponValidation.discount_amount)
        : Math.min(Number(couponValidation.discount_amount), this.couponBase(currentState)),
      ...(isPromotionCode
        ? {
            code_promotion_id: Number(couponValidation.promotion_id),
            ...this.codePromotion(Number(couponValidation.promotion_id)),
          }
        : { coupon_id: couponValidation.coupon_id }),
      coupon_code: code,
    };

    const updatedDiscounts = [...withoutCoupon, newDiscount];

    const newState: CartState = this.withUnsavedChanges({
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
    });

    this.cartState.set(newState);
    return of(newState);
  }

  /**
   * Remove the applied coupon
   */
  removeCoupon(): Observable<CartState> {
    const currentState = this.cartState();
    const withoutCoupon = currentState.appliedDiscounts.filter(d => !this.isCodeDiscount(d));

    const newState: CartState = this.withUnsavedChanges({
      ...currentState,
      appliedDiscounts: withoutCoupon,
      appliedCoupon: undefined,
      summary: this.calculateSummary(currentState.items, withoutCoupon),
      updatedAt: new Date(),
    });

    this.cartState.set(newState);
    return of(newState);
  }

  /** Descuento puesto desde la casilla de código (cupón o promoción por código). */
  isCodeDiscount(d: CartDiscount): boolean {
    return !!d.coupon_id || !!d.coupon_code || !!d.code_promotion_id;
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

  private processApplyTierToCartItem(
    args: {
      itemId: string;
      tier: PresentationTier | null;
      tierOverrides: PresentationOverride[];
      /** La trajo el código de barras: si no cabe se rechaza, no se recorta. */
      scanned?: boolean;
      /** Ese código, para que el servidor lo compruebe al guardar y al cobrar. */
      barcode?: string;
    },
    currentState: CartState = this.cartState(),
  ): CartState {
    const { itemId, tier, tierOverrides } = args;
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
    if (tier && !args.scanned && !this.isTierEnabledForProduct(product, tier.id)) {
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
        has_multiple_price_tiers: args.scanned || product.has_multiple_price_tiers === true,
        // QUI-1090 (P1-4): servicio por hora = neto × horas, como el backend.
        product_type: product.product_type ?? null,
        service_pricing_type: product.service_pricing_type ?? null,
        service_duration_minutes: product.service_duration_minutes ?? null,
      },
      variant
        ? {
            id: variant.id.toString(),
            price_override: variant.price_override ?? null,
            is_on_sale: variant.is_on_sale ?? false,
            sale_price: variant.sale_price ?? null,
            track_inventory_override: variant.track_inventory_override ?? null,
            service_pricing_type: variant.service_pricing_type ?? null,
            service_duration_minutes: variant.service_duration_minutes ?? null,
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

    if (args.scanned) {
      this.assertPresentationFits(currentState, item, variant, desiredQuantity, nextPackSize);
    }

    // Las unidades de una orden guardada ya están apartadas y no figuran como
    // disponibles: si no se piden más, la cantidad no se recorta.
    const alreadyReserved =
      currentState.linkedOrderId != null &&
      desiredQuantity * nextPackSize <= item.quantity * previousPackSize;
    const quantity =
      this.doesLineTrackInventory(product, variant) && !item.is_weight_product && !alreadyReserved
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
    // Adiciones: igual que `processAddToCart`, el delta por unidad se suma al
    // precio resuelto por la tarifa (el servidor cobra tarifa + adición), con
    // la cantidad nueva de la línea para el reparto de las adiciones por línea.
    const optionDelta = item.option_delta_parts
      ? optionUnitDelta(item.option_delta_parts, quantity)
      : (item.option_delta ?? 0);
    const lineUnitPrice = this.roundMoney(unitPrice + optionDelta);
    const lineFinalUnitPrice = this.roundMoney(finalUnitPrice + optionDelta);

    const updatedItems = [...currentState.items];
    updatedItems[itemIndex] = {
      ...item,
      quantity,
      ...(item.option_delta_parts || item.option_delta
        ? { option_delta: optionDelta > 0 ? optionDelta : undefined }
        : {}),
      sale_unit_code: nextSaleUnitCode,
      stock_units_per_sale_unit: nextStockUnitsPerSaleUnit,
      sale_unit_dimension: restoresSaleUnit
        ? (saleUnit.stockUnit?.dimension ?? null)
        : null,
      price_unit_quantity: nextPriceUnitQuantity,
      unitPrice: lineUnitPrice,
      finalPrice: lineFinalUnitPrice,
      originalFinalPrice: lineFinalUnitPrice,
      totalPrice: this.roundMoney(lineFinalUnitPrice * multiplier),
      taxAmount,
      taxRate,
      applied_price_tier_id: resolution.appliedPriceTierId ?? null,
      applied_price_tier_name: resolution.appliedPriceTierName ?? null,
      scanned_barcode: args.scanned
        ? args.barcode
        : appliedTierId === (item.applied_price_tier_id ?? null)
          ? item.scanned_barcode
          : undefined,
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

  /**
   * La presentación leída debe caber junto con lo que ya lleva el carrito del
   * mismo producto. En una orden guardada lo demás puede estar ya apartado: ahí
   * solo se mira la caja nueva y el resto lo decide el servidor.
   */
  private assertPresentationFits(
    state: CartState,
    line: CartItem,
    variant: PosProductVariant | undefined,
    packs: number,
    packSize: number,
  ): void {
    if (this.allowNegativeStock() || !this.doesLineTrackInventory(line.product, variant)) return;
    const available = this.getAvailableStock(line.product, variant);
    const inOtherLines =
      state.linkedOrderId != null
        ? 0
        : state.items
            .filter(
              (item) =>
                item.id !== line.id &&
                item.product.id === line.product.id &&
                (item.variant_id || null) === (line.variant_id || null),
            )
            .reduce((sum, item) => sum + item.quantity * this.stockUnitsPerQuantity(item), 0);
    const fits = Math.max(0, Math.floor((available - inOtherLines) / packSize));
    if (packs <= fits) return;
    const inCart = inOtherLines > 0 ? `ya tienes ${inOtherLines} en el carrito, ` : '';
    throw new PresentationStockError(
      `No puedes agregar ${line.product.name}: ${inCart}esta presentación usa ${packSize} unidades y solo hay ${Math.max(0, available)} unidades disponibles. Actualiza el inventario o pide habilitar «Permitir sobreventa» en Configuración → Inventario y compras.`,
      fits,
    );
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

    const isPriceOverridden =
      item.itemType === 'custom'
        ? false
        // F-225: `>= 0.01` original rechazaba DESDE 1 centavo — traducción
        // fiel es el umbral por defecto (1) de `differsByAtLeastCents`, no
        // un umbral inventado.
        : differsByAtLeastCents(
            finalPrice,
            item.originalFinalPrice ?? item.finalPrice,
          );
    const planLabel = this.planLabelAtPrice(item, finalPrice);
    const updatedItems = [...currentState.items];
    updatedItems[itemIndex] = {
      ...item,
      ...(planLabel ? { product: { ...item.product, name: planLabel } } : {}),
      unitPrice: this.roundMoney(unitPrice),
      finalPrice,
      totalPrice: this.roundMoney(finalPrice * multiplier),
      taxAmount: this.roundMoney(taxAmount),
      originalFinalPrice: item.originalFinalPrice ?? item.finalPrice,
      isPriceOverridden,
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
   * QUI-1224 (T37.2) — repetir un producto con precio escrito a mano suma
   * cantidad y conserva ese precio. Solo el de catálogo, que sirve para
   * compararlo, sigue el reparto de las adiciones por línea.
   */
  private keepTypedPrice(
    item: CartItem,
    lineUnits: number,
    optionDelta: number,
  ): Partial<CartItem> {
    return {
      totalPrice: this.roundMoney(item.finalPrice * lineUnits),
      taxAmount: this.roundMoney((item.finalPrice - item.unitPrice) * lineUnits),
      ...(item.originalFinalPrice != null && item.option_ids?.length
        ? {
            originalFinalPrice: this.roundMoney(
              item.originalFinalPrice - (item.option_delta ?? 0) + optionDelta,
            ),
          }
        : {}),
    };
  }

  /**
   * Repetir un producto que ya tiene la presentación o la lista de precios de su
   * línea suma cantidad a ese precio, no al de catálogo. Las adiciones por línea
   * se reparten otra vez, igual que con los botones + y −.
   */
  private keepTierPrice(
    item: CartItem,
    lineUnits: number,
    optionDelta: number,
  ): Partial<CartItem> {
    const change = optionDelta - (item.option_delta ?? 0);
    const unitPrice = this.roundMoney(item.unitPrice + change);
    const finalPrice = this.roundMoney(item.finalPrice + change);
    return {
      unitPrice,
      finalPrice,
      originalFinalPrice: finalPrice,
      totalPrice: this.roundMoney(finalPrice * lineUnits),
      taxAmount: this.roundMoney((finalPrice - unitPrice) * lineUnits),
    };
  }

  /** Línea del carrito a la que suma lo que se agrega; sin ella, abre una nueva. */
  private findMergeTarget(request: AddToCartRequest): CartItem | undefined {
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
    // QUI-1162: only a line that is scheduled (bookable service, station rental
    // or a line carrying its booking) stays apart, one line per reservation. A
    // service that is not bookable is a normal item: repeating it adds quantity.
    const isServiceOrBooking =
      posProductNeedsSchedule(request.product) || !!request.booking;
    // QUI-1162: a service line with its own note or an edited price belongs to
    // one job; repeating the service opens a new line instead of merging into it.
    const keepsOwnServiceLine = (item: CartItem): boolean =>
      request.product.product_type === 'service' &&
      (item.isPriceOverridden === true || !!item.notes);
    const mergeableItems =
      isWeightProduct || hasSerials || isServiceOrBooking || request.capturedByScale === true
        ? [] // Don't combine weight items / serialized lines / booked services
        : currentState.items.filter(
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
              !item.booking &&
              !keepsOwnServiceLine(item),
          );
    // QUI-1224: cada presentación (caja, six-pack) es su propia línea. Leerla
    // otra vez suma ahí; la unidad suelta nunca suma a un paquete.
    const loose = (item: CartItem): boolean =>
      !this.pendingPresentations.has(item.id) &&
      !isPresentationLine(item) &&
      !(currentState.linkedOrderId != null && this.keepsSavedPrice(item, request));
    if (request.scannedPriceTierId == null) return mergeableItems.find(loose);
    const scannedTierId = Number(request.scannedPriceTierId);
    return mergeableItems.find(
      (item) =>
        (item.applied_price_tier_id ?? this.pendingPresentations.get(item.id)) === scannedTierId,
    );
  }

  /**
   * QUI-1224 — en una orden guardada, una línea que vale más que la unidad de
   * hoy puede ser una caja cuya presentación ya no está guardada: la unidad
   * suelta abre su propia línea. Si vale menos y su lista de precios no se pudo
   * reponer, también: sumarla ahí cambiaría el precio ya acordado. Con precio
   * escrito se compara el de catálogo.
   */
  private keepsSavedPrice(item: CartItem, request: AddToCartRequest): boolean {
    // Con su lista repuesta, otra unidad suma a ese precio (`keepTierPrice`).
    if (item.applied_price_tier_id != null) return false;
    const loosePrice = this.resolveCatalogFinalUnitPrice(
      request.product,
      request.variant,
      this.resolveUnitPrice(request.product, request.variant),
    );
    const linePrice =
      (item.isPriceOverridden === true
        ? (item.originalFinalPrice ?? item.finalPrice)
        : item.finalPrice) - (item.option_delta ?? 0);
    // Menos de $1 es redondeo de impuestos, no otra presentación.
    return (
      (linePrice > loosePrice || item.isPriceOverridden !== true) &&
      differsByAtLeastCents(linePrice, loosePrice, 100)
    );
  }

  /**
   * Process add to cart
   */
  private processAddToCart(request: AddToCartRequest): CartState {
    const currentState = this.cartState();

    const isWeightProduct = !!request.weight && request.weight > 0;
    const effectiveSkipKds =
      request.skipKds === true || isProducibleProduct(request.product);
    const mergeTarget = this.findMergeTarget(request);
    const existingItemIndex = mergeTarget ? currentState.items.indexOf(mergeTarget) : -1;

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
        ...(existingItem.isPriceOverridden === true
          ? this.keepTypedPrice(existingItem, mergedUnits, optionDelta)
          : existingItem.applied_price_tier_id != null
          ? this.keepTierPrice(existingItem, mergedUnits, optionDelta)
          : {
              taxAmount: this.calculateItemTaxWithBase(request.product, basePrice, mergedUnits),
              finalPrice: finalUnitPrice,
              totalPrice: mergedUnits * finalUnitPrice,
              originalFinalPrice: finalUnitPrice,
              isPriceOverridden: false,
              priceOverrideReason: undefined,
              ...(existingItem.option_ids?.length ? { unitPrice: basePrice } : {}),
            }),
        notes: request.notes || existingItem.notes,
        ...(existingItem.option_ids?.length
          ? { option_delta: optionDelta > 0 ? optionDelta : undefined }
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
        // QUI-1080 ronda 2 — la unidad elegida comparte dimensión con la de
        // stock (la conversión lo exige): decide si la línea es medible.
        sale_unit_dimension: annotateSaleUnit
          ? (saleUnit.stockUnit?.dimension ?? null)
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
      updatedItems = [this.applyPlanQuote(newItem), ...currentState.items];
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
        this.stockUnitsPerQuantity(item) > 1,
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
        ? {
            sale_unit_code: request.sale_unit_code ?? null,
            sale_unit_dimension: request.sale_unit_code
              ? (this.saleUnitService.configFor(item.product).stockUnit
                  ?.dimension ?? null)
              : null,
          }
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
    const preDiscountTax = items.reduce((sum, item) => sum + lineTaxBeforeDiscount(item), 0);

    // C.6 (R-4) — el subtotal es la base NETA recibida (`unitPrice` neto ×
    // `lineUnits`), nunca `grossTotal − taxAmount`: con truncado DIAN la
    // resta no es exacta y deja un residuo huérfano entre Subtotal e IVA.
    const subtotal = this.roundMoney(
      items.reduce((sum, item) => sum + item.unitPrice * resolveLineUnits(item), 0),
    );

    // Regla del dueño (2026-09-28): el cupón/promoción descuenta sobre la base
    // SIN impuesto y el impuesto se recalcula sobre esa base. Se calcula línea
    // por línea, como el servidor: la promoción de un producto no toca el
    // impuesto de los demás. Cupón 100% => impuesto 0 y total 0.
    const totals =
      grossDiscount > 0
        ? discountedCartTotals(items, discounts, this.promotionRules())
        : {
            subtotal,
            discountAmount: 0,
            taxAmount: this.roundMoney(preDiscountTax),
            grossBeforeDiscount: cartGrossTotal(items),
          };

    // Total = bruto − descuento en bruto (== subtotal − descuento base + impuesto).
    const total = this.roundMoney(grossTotal - grossDiscount);
    const itemCount = items.length;
    const totalItems = items.reduce((sum, item) => sum + item.quantity, 0);

    // Preserve the last backend-resolved withholding so the line does not flash
    // to 0 between an item change and the debounced preview recompute. The
    // reactive preview re-fires whenever subtotal/IVA/customer change.
    const previousSummary = this.cartState().summary;

    return {
      ...totals,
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

    const read = request.product?.scanned_presentation;
    if (
      request.scannedPriceTierId != null &&
      read !== undefined &&
      Number(read?.tier.id) !== Number(request.scannedPriceTierId)
    ) {
      errors.push({ field: 'presentation', message: PRESENTATION_UNREADABLE_MESSAGE });
    }

    // QUI-1160: un servicio «Sin costo» ($0) se vende; un producto no.
    if (
      request.product &&
      request.product.price <= 0 &&
      !isFreeService(request.product)
    ) {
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

      // Cajas y unidades sueltas van en líneas distintas: el inventario se suma.
      const unitsOf = (item: CartItem): number => this.stockUnitsPerQuantity(item);
      const inCart = this.cartState().items.filter(
        (item) =>
          item.product.id === request.product.id &&
          (item.variant_id || null) === (request.variant?.id || null),
      );
      const currentCartQuantity = inCart.reduce((sum, item) => sum + item.quantity, 0);
      const mergeTarget = this.findMergeTarget(request);
      const requiredPerUnit = Math.max(1, ...inCart.map(unitsOf));
      const totalRequiredStock =
        inCart.reduce((sum, item) => sum + item.quantity * unitsOf(item), 0) +
        request.quantity * (mergeTarget ? unitsOf(mergeTarget) : 1);

      if (totalRequiredStock > availableStock) {
        const packageHint =
          requiredPerUnit > 1 ? ` (${requiredPerUnit} unidades por empaque)` : '';
        const visibleAvailable = Math.max(0, availableStock);
        const stockAdvice = 'Actualiza el inventario o pide habilitar «Permitir sobreventa» en Configuración → Inventario y compras.';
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
    const shortage = this.getOversellShortage(item);
    if (!shortage) return null;
    return `Sobreventa de ${item.product.name}: ${shortage.requested} unidades solicitadas, ${shortage.available} disponibles. Actualiza el inventario.`;
  }

  /** QUI-1355 — same rule, short text for the tooltip of the «Sobreventa» tag. */
  getOversellDetailForItem(item: CartItem): string | null {
    const shortage = this.getOversellShortage(item);
    if (!shortage) return null;
    // Stock already oversold is negative; for the cashier there are simply 0 left.
    const available = Math.max(0, shortage.available);
    return `Pides ${shortage.requested} y hay ${available} ${available === 1 ? 'disponible' : 'disponibles'}. Actualiza el inventario.`;
  }

  private getOversellShortage(
    item: CartItem,
  ): { requested: number; available: number } | null {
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
        sum + candidate.quantity * this.stockUnitsPerQuantity(candidate), 0);
    if (requested <= available) return null;
    return { requested, available };
  }

  /**
   * Unidades de inventario por cada cantidad de la línea, para los avisos del
   * POS. En una orden guardada la caja ya tiene sus unidades apartadas y no
   * están en lo disponible: contarlas otra vez bloquearía ventas que sí caben.
   * Ahí decide el servidor, que descuenta lo apartado por la propia orden.
   */
  stockUnitsPerQuantity(item: CartItem): number {
    if (this.cartState().linkedOrderId != null) return 1;
    return this.getRequiredStockPerUnit(
      item.product,
      !!item.is_package_unit,
      item.units_per_package ?? null,
    );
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
        product_type: product.product_type ?? null,
        service_pricing_type: product.service_pricing_type ?? null,
        service_duration_minutes: product.service_duration_minutes ?? null,
      },
      variant
        ? {
            id: variant.id.toString(),
            price_override: variant.price_override ?? null,
            is_on_sale: variant.is_on_sale ?? false,
            sale_price: variant.sale_price ?? null,
            track_inventory_override: variant.track_inventory_override ?? null,
            service_pricing_type: variant.service_pricing_type ?? null,
            service_duration_minutes: variant.service_duration_minutes ?? null,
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

/** QUI-1089 — result of `scheduleServiceLine`. */
export interface ServiceLineScheduled {
  state: CartState;
  /** Saved booking id (reschedule); 0 while the booking is born with the order. */
  bookingId: number;
}

/** Schedule stored on a cart line from a scheduler block (no booking created). */
function toLineBooking(
  block: Record<string, any>,
  bookingId?: number,
): CartItemBooking {
  return {
    ...(bookingId && bookingId > 0 ? { booking_id: bookingId } : {}),
    provider_id: nullableId(block['provider_id']),
    provider_name: block['provider_name'] ?? undefined,
    station_id: nullableId(block['station_id']),
    station_name: block['station_name'] ?? undefined,
    date: block['date'],
    start_time: block['start_time'],
    end_time: block['end_time'],
    notes: block['notes'] ?? undefined,
    service_location_type: block['service_location_type'] ?? undefined,
    ...(block['pax_adults'] != null
      ? {
          pax_adults: Number(block['pax_adults']),
          pax_children: Number(block['pax_children'] ?? 0),
          departure_id: nullableId(block['departure_id']),
          plan_price_mode: block['plan_price_mode'] ?? undefined,
          quoted_price: block['quoted_price'] != null ? Number(block['quoted_price']) : undefined,
          quoted_unit_price:
            block['quoted_unit_price'] != null ? Number(block['quoted_unit_price']) : undefined,
          quoted_total_pax:
            block['quoted_total_pax'] != null ? Number(block['quoted_total_pax']) : undefined,
          return_date: block['return_date'] ?? null,
          plan_group_sized:
            typeof block['plan_group_sized'] === 'boolean' ? block['plan_group_sized'] : undefined,
          plan_base_name: block['plan_base_name'] ?? undefined,
        }
      : {}),
  };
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
    // `oi-`: cita creada al editar la orden (`PUT /editor`).
    take(i, (b) => [`cart-${item?.id}`, `oi-${item?.id}`].includes(b?.cart_item_id)),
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

/**
 * QUI-1224 — la orden recargada trae las mismas líneas con id nuevo. Cada una
 * conserva el que tenía en pantalla: así no se pierde lo que el cajero escribe
 * en otra celda ni el cambio que espera su turno. Entre líneas del mismo
 * producto se empareja primero la que coincide en cita, precio y cantidad.
 */
export function keepLineIds(fresh: CartState, sources: ReadonlyArray<CartItem>): CartState {
  const product = (item: CartItem) =>
    item.itemType === 'custom'
      ? `custom|${item.product.name}`
      : `${item.product.id}|${item.variant_id ?? ''}`;
  const slot = (item: CartItem) =>
    `${product(item)}|${(item.booking?.date ?? '').slice(0, 10)}|${item.booking?.start_time ?? ''}`;
  const exact = (item: CartItem) =>
    `${slot(item)}|${Number(item.finalPrice).toFixed(2)}|${item.quantity}|${(item.notes ?? '').trim()}`;

  const pending = [...sources];
  const ids = new Map<number, string>();
  for (const key of [exact, slot, product]) {
    fresh.items.forEach((line, index) => {
      if (ids.has(index)) return;
      const at = pending.findIndex((source) => key(source) === key(line));
      if (at >= 0) ids.set(index, pending.splice(at, 1)[0].id);
    });
  }
  return {
    ...fresh,
    items: fresh.items.map((line, index) => ({ ...line, id: ids.get(index) ?? line.id })),
  };
}

/**
 * QUI-649 (P1-1) — the order rows do not carry the station of a booking.
 * After the cart is rebuilt from the server, puts back the station each
 * booking had (`sources`): a saved one is matched by `booking_id`; one that
 * the `PUT /items` just created (QUI-1089, no id yet) by its date and times,
 * each source used once.
 */
export function keepStationOfBookings(
  fresh: CartState,
  sources: ReadonlyArray<
    | Partial<
        Pick<
          CartItemBooking,
          'booking_id' | 'station_id' | 'station_name' | 'date' | 'start_time' | 'end_time'
        >
      >
    | undefined
  >,
): CartState {
  type StationSource = Partial<Pick<CartItemBooking, 'station_id' | 'station_name'>>;
  const byBooking = new Map<number, StationSource>();
  const bySlot = new Map<string, StationSource[]>();
  const slotKey = (b: Partial<Pick<CartItemBooking, 'date' | 'start_time' | 'end_time'>>) =>
    `${String(b.date ?? '').slice(0, 10)}|${b.start_time ?? ''}|${b.end_time ?? ''}`;
  for (const source of sources) {
    if (source?.station_id == null) continue;
    const id = Number(source.booking_id ?? 0);
    if (id > 0) {
      byBooking.set(id, source);
    } else if (source.date && source.start_time) {
      const key = slotKey(source);
      bySlot.set(key, [...(bySlot.get(key) ?? []), source]);
    }
  }
  if (byBooking.size === 0 && bySlot.size === 0) return fresh;
  let changed = false;
  const items = fresh.items.map((line) => {
    if (!line.booking || line.booking.station_id != null) return line;
    const id = lineBookingId(line);
    const source =
      (id === undefined ? undefined : byBooking.get(id)) ??
      bySlot.get(slotKey(line.booking))?.shift();
    if (!source) return line;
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
