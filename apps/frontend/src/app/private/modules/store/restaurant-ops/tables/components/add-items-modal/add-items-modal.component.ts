import {
  afterNextRender,
  Component,
  computed,
  DestroyRef,
  ElementRef,
  effect,
  inject,
  Injector,
  input,
  output,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import {
  TableItemLineComponent,
  TableItemLineRemove,
  TableItemLineView,
} from '../table-item-line/table-item-line.component';
import { FormsModule } from '@angular/forms';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { timeout } from 'rxjs';
import {
  ModalComponent,
  ButtonComponent,
  InputsearchComponent,
  QuantityControlComponent,
  IconComponent,
  SpinnerComponent,
  EmptyStateComponent,
  ToastService,
} from '../../../../../../../shared/components/index';
import { CurrencyPipe } from '../../../../../../../shared/pipes/index';
import { ProductsService } from '../../../../products/services/products.service';
import { CategoriesService } from '../../../../products/services/categories.service';
import { ProductState, VariantsPrice } from '../../../../products/interfaces/product.interface';
import { TablesService } from '../../services/tables.service';
import { PosOptionSelectorComponent } from '../../../../pos/components/pos-option-selector/pos-option-selector.component';
import {
  OrderDetailSheetComponent,
  OrderDetailSheetLine,
  orderDetailItemCount,
} from '../../../../../ecommerce/components/order-detail-sheet/order-detail-sheet.component';
import {
  OPTION_GROUPS_LOAD_FAILED_MESSAGE,
  PosOptionSelection,
  PosProductOptionGroup,
  PosProductOptionsService,
} from '../../../../pos/services/pos-product-options.service';
import { optionUnitDelta } from '../../../../../../../shared/utils/option-pricing.util';
import {
  TableSessionAddItem,
  SellableProductOption,
} from '../../interfaces';
import { AppImageDirective } from '../../../../../../../shared/directives/app-image.directive';

/**
 * CP-POLLO-ARABE-727 C.4 (QUI-736) — producto del picker con la variante.
 * `GET /store/products` con `include_variants: true` devuelve `product_variants`
 * en el JSON (el backend lo mapea con `parseVariantAttributes` a
 * `[{attribute_name, attribute_value}]`). `SellableProductOption` no lo declara,
 * así que se extiende localmente para que el template pueda leerlo sin `as any`.
 */
interface AddItemsVariant {
  id: number;
  name?: string | null;
  sku?: string | null;
  attributes?:
    | Array<{ attribute_name: string; attribute_value: string }>
    | Record<string, unknown>
    | null;
  effective_track_inventory?: boolean;
  stock_quantity?: number;
  is_available?: boolean;
  /**
   * Precios de la variante (contrato global-final-prices, backend en
   * paralelo). Todo opcional: el display usa
   * `final_price ?? price_override ?? final del producto ?? base`.
   */
  price_override?: number | string | null;
  sale_price?: number | string | null;
  is_on_sale?: boolean;
  final_price?: number | string | null;
}

/**
 * Promoción automática vigente que el listado de productos ya resuelve con el
 * MISMO motor que cotiza la cuenta (`findActiveAutoPromotionsForProducts`,
 * backend `products.service.ts` → `resolveActivePromotionsForListing`).
 * `promotional_price` es el precio final (con impuesto) de UNA unidad sola.
 *
 * `max_discount_amount` y `min_purchase_amount` son reglas del TOTAL del
 * alcance: `null` = la promo no las tiene; ausentes (`undefined`) = el backend
 * no las informó y el modal no puede estimar con fidelidad (no pinta promo).
 */
export interface AddItemsActivePromotion {
  id: number;
  name?: string | null;
  type?: 'percentage' | 'fixed_amount' | string;
  discount_percentage?: number | string | null;
  discount_amount?: number | string | null;
  promotional_price: number | string;
  badge_label?: string | null;
  max_discount_amount?: number | string | null;
  min_purchase_amount?: number | string | null;
  is_quantity_tiered?: boolean;
}

interface AddItemsProductOption extends SellableProductOption {
  product_variants?: AddItemsVariant[];
  active_promotion?: AddItemsActivePromotion | null;
  /** QUI-1535 — precio de la variante más barata; `from`: las hay más caras. */
  variants_price?: VariantsPrice | null;
}

/**
 * QUI-1321 — fila de la lista de categorías del modal («Buscar productos por
 * categorías»). Sale de `GET /store/categories` (categorías con al menos un
 * producto no archivado, con `product_count`).
 */
export interface AddItemsCategory {
  id: number;
  name: string;
  product_count?: number;
}

/**
 * QUI-1277 — una combinación (variante + adiciones) de un producto: viaja como
 * su propia línea, así dos pizzas con ingredientes distintos, o una hamburguesa
 * sencilla y una doble, no se mezclan.
 */
export interface AddItemsOptionLine {
  key: string;
  quantity: number;
  selection: PosOptionSelection;
  /** Variante de la línea; ausente/`null` en productos sin variantes. */
  variantId?: number | null;
}

/** Unidades tocadas de un producto mientras se consulta si pide adiciones. */
interface PendingAdd {
  product: AddItemsProductOption;
  units: number;
  onAdded?: () => void;
}

/** Quién espera los grupos de adiciones de un producto. */
interface OptionGroupsWaiter {
  done: (groups: PosProductOptionGroup[]) => void;
  failed?: () => void;
  /** `false` cuando ya nadie espera (ventana cerrada): el error no se anuncia. */
  wanted: () => boolean;
}

/** Con mala señal, una consulta colgada no deja los toques en espera. */
const OPTION_GROUPS_TIMEOUT_MS = 15_000;

/** Tipo de producto como lo lee el mesero. */
const PRODUCT_TYPE_LABELS: Readonly<Record<string, string>> = {
  physical: 'Producto',
  prepared: 'Preparado',
  service: 'Servicio',
  manufactured: 'Fabricado',
  semi_finished: 'Semielaborado',
};

/** Línea de una variante sin adiciones. */
const NO_OPTIONS: PosOptionSelection = {
  option_ids: [],
  labels: [],
  delta: 0,
  delta_parts: { per_unit: 0, per_line: 0 },
};

/** Clave de una combinación: la misma variante con las mismas adiciones suma. */
function optionLineKey(
  variantId: number | null,
  selection: PosOptionSelection,
): string {
  return JSON.stringify([
    variantId,
    [...selection.option_ids].sort((a, b) => a - b),
    [...(selection.option_notes ?? [])].sort((a, b) => a.option_id - b.option_id),
  ]);
}

/** Separador de la clave de una línea del cajón: `<producto>:<combinación>`. */
const DETAIL_KEY_SEPARATOR = ':';

/** Línea de la selección para estimar: `gross` = precio final × cantidad. */
export interface PromoEstimateLine {
  key: number;
  gross: number;
  promo?: AddItemsActivePromotion | null;
}

/**
 * Línea viva que YA está en la cuenta de la mesa. El motor cotiza la cuenta
 * completa, así que cuenta para la compra mínima y puede haber consumido ya
 * el monto fijo o el tope de una promo.
 */
export interface AddItemsAccountLine {
  product_id: number | null;
  /** Total de lista con impuesto (antes del descuento). */
  list_total: number;
  has_discount: boolean;
}

const roundMoney = (value: number): number =>
  Math.round((value + Number.EPSILON) * 100) / 100;

interface FlatPromoRule {
  id: number;
  percentage: boolean;
  value: number;
  cap: number | null;
  min: number | null;
}

const positiveOrNull = (value: unknown): number | null => {
  const amount = Number(value);
  return Number.isFinite(amount) && amount > 0 ? amount : null;
};

/**
 * Regla plana estimable de una promo, o `null` si el modal no puede calcularla
 * igual que el motor (por cantidad, tipo desconocido o sin tope/compra mínima
 * informados): mejor no mostrar que mostrar mal.
 */
function flatRuleOf(
  promo: AddItemsActivePromotion | null | undefined,
): FlatPromoRule | null {
  if (!promo || promo.is_quantity_tiered) return null;
  if (
    promo.max_discount_amount === undefined ||
    promo.min_purchase_amount === undefined
  ) {
    return null;
  }
  const percentage = promo.type === 'percentage';
  if (!percentage && promo.type !== 'fixed_amount') return null;
  const value = positiveOrNull(
    percentage ? promo.discount_percentage : promo.discount_amount,
  );
  if (value == null) return null;
  return {
    id: promo.id,
    percentage,
    value,
    cap: positiveOrNull(promo.max_discount_amount),
    min: positiveOrNull(promo.min_purchase_amount),
  };
}

/**
 * Misma regla que `PromotionEngineService.computeDiscountAmount`: el
 * descuento se calcula UNA vez sobre el total del alcance.
 */
function discountOverScope(rule: FlatPromoRule, scopeTotal: number): number {
  if (!(scopeTotal > 0)) return 0;
  let discount = rule.percentage
    ? scopeTotal * (rule.value / 100)
    : Math.min(rule.value, scopeTotal);
  if (rule.cap != null) discount = Math.min(discount, rule.cap);
  return roundMoney(Math.min(discount, scopeTotal));
}

/**
 * Descuento estimado por línea de la selección (`Map<key, descuento>`), con la
 * semántica del motor (`quoteDiscounts`):
 *
 *  - porcentaje → `min(total_alcance × pct/100, tope)`; monto fijo →
 *    `min(valor, total_alcance)`; una sola vez por promo sobre la suma de sus
 *    líneas, repartido en proporción (no por unidad).
 *  - compra mínima contra el subtotal de la cuenta (lo que ya hay + lo nuevo).
 *  - lo que ya está en la cuenta pudo consumir el monto fijo o el tope: solo se
 *    estima el descuento ADICIONAL. Si hay líneas con descuento de productos
 *    que el modal no conoce, una promo de monto fijo o con tope no se estima.
 *
 * Nunca anuncia más descuento del que puede justificar; ante la duda, cero.
 */
/**
 * QUI-1170 — dónde se usa el modal. `table` (default) es la cuenta de la mesa,
 * sin ningún cambio; `station` es la cuenta de la sesión de una estación de
 * servicio: mismos búsqueda, cantidades, variantes y notas, sin "Para llevar".
 */
export type AddItemsModalContext = 'table' | 'station';

/** Filtro opcional del dueño sobre las filas que trae el catálogo. */
export type AddItemsProductFilter = (row: SellableProductOption) => boolean;

/** QUI-1318 — lo que se lee del `visualViewport` para medir el teclado. */
export type AddItemsViewportMetrics = Pick<
  VisualViewport,
  'height' | 'offsetTop' | 'scale'
>;

/**
 * QUI-1318 — alto (px) del viewport de layout que queda debajo de lo que se
 * ve: el teclado en pantalla. iOS Safari (y Chrome en Android) no achican el
 * `position: fixed` del modal al abrir el teclado; solo achican el
 * `visualViewport`, así que el pie quedaba debajo del teclado mientras el
 * mesero buscaba un plato. Con zoom (`scale` distinto de 1) la diferencia es
 * el zoom y no un teclado: se ignora para no inflar el pie.
 */
export function keyboardInsetPx(
  layoutHeight: number,
  viewport: AddItemsViewportMetrics,
): number {
  if (Math.abs(viewport.scale - 1) > 0.01) return 0;
  const covered = layoutHeight - viewport.height - viewport.offsetTop;
  return covered > 1 ? Math.round(covered) : 0;
}

export function estimatePromotionDiscounts(
  lines: PromoEstimateLine[],
  accountLines: AddItemsAccountLine[] = [],
  promoOfProduct: (
    productId: number,
  ) => AddItemsActivePromotion | null | undefined = () => undefined,
): Map<number, number> {
  const result = new Map<number, number>();
  const subtotal =
    accountLines.reduce((sum, line) => sum + (line.list_total || 0), 0) +
    lines.reduce((sum, line) => sum + (line.gross > 0 ? line.gross : 0), 0);

  const groups = new Map<
    number,
    { rule: FlatPromoRule; lines: PromoEstimateLine[] }
  >();
  for (const line of lines) {
    if (!(line.gross > 0)) continue;
    const rule = flatRuleOf(line.promo);
    if (!rule) continue;
    const group = groups.get(rule.id) ?? { rule, lines: [] };
    group.lines.push(line);
    groups.set(rule.id, group);
  }

  for (const { rule, lines: scoped } of groups.values()) {
    if (rule.min != null && subtotal < rule.min) continue;
    const newTotal = scoped.reduce((sum, line) => sum + line.gross, 0);

    let alreadyInAccount = 0;
    if (!rule.percentage || rule.cap != null) {
      let unknownDiscounted = false;
      for (const line of accountLines) {
        const known =
          line.product_id != null ? promoOfProduct(line.product_id) : undefined;
        if (known === undefined) {
          if (line.has_discount) unknownDiscounted = true;
        } else if (known?.id === rule.id) {
          alreadyInAccount += line.list_total || 0;
        }
      }
      if (unknownDiscounted) continue;
    }

    const discount = roundMoney(
      discountOverScope(rule, alreadyInAccount + newTotal) -
        discountOverScope(rule, alreadyInAccount),
    );
    if (!(discount > 0)) continue;

    let assigned = 0;
    scoped.forEach((line, index) => {
      const share =
        index === scoped.length - 1
          ? roundMoney(discount - assigned)
          : roundMoney((line.gross / newTotal) * discount);
      assigned = roundMoney(assigned + share);
      if (share > 0) result.set(line.key, share);
    });
  }
  return result;
}

/**
 * Modal to append lines to an open table session (cuenta abierta).
 *
 * Single source of truth for selection survives batch changes and modal
 * reopen: a `selectedQty` Map<product_id, qty> drives everything
 * (subtotal, decrement validation, submit payload). The server-side
 * product list loads in incremental batches via scroll (no numbered
 * pagination) and is reset (along with the search term and selection)
 * whenever the modal transitions from closed to open.
 */
@Component({
  selector: 'app-add-items-modal',
  standalone: true,
  imports: [
    AppImageDirective,
    FormsModule,
    ModalComponent,
    ButtonComponent,
    InputsearchComponent,
    QuantityControlComponent,
    IconComponent,
    SpinnerComponent,
    EmptyStateComponent,
    CurrencyPipe,
    PosOptionSelectorComponent,
    OrderDetailSheetComponent,
    TableItemLineComponent,
  ],
  templateUrl: './add-items-modal.component.html',
  styleUrl: './add-items-modal.component.scss',
  host: {
    '(document:keydown.escape)': 'onEscape()',
  },
})
export class AddItemsModalComponent {
  private readonly productsService = inject(ProductsService);
  private readonly categoriesService = inject(CategoriesService);
  private readonly tablesService = inject(TablesService);
  private readonly toastService = inject(ToastService);
  private readonly destroyRef = inject(DestroyRef);
  private readonly injector = inject(Injector);
  private readonly hostRef = inject<ElementRef<HTMLElement>>(ElementRef);

  readonly isOpen = input(false);
  readonly loadingInput = input(false, { alias: 'loading' });

  /**
   * QUI-1321 — «Buscar productos por categorías» (ajuste de la tienda
   * `restaurant.table_search_by_categories`). Default `false`: el modal busca y
   * lista productos como siempre. Encendido, al abrir (sin texto en el
   * buscador) se ve la lista de categorías de la tienda; tocar una lista sus
   * productos y al agregar uno se sigue en los productos de esa categoría
   * (la flecha atrás de la cabecera vuelve a la lista de categorías).
   */
  readonly searchByCategories = input(false);
  /** QUI-1224 (36A): con el POS en tabla, los productos van en filas con código y sin fotos. */
  readonly tableLayout = input(false);
  readonly internalLoading = signal(false);
  readonly loading = computed(() => this.loadingInput() || this.internalLoading());

  /**
   * Líneas vivas que ya están en la cuenta. El motor cotiza la cuenta entera:
   * cuentan para la compra mínima y pueden haber agotado un monto fijo o tope.
   */
  readonly accountLines = input<AddItemsAccountLine[]>([]);

  /** QUI-1170 — `table` por defecto: la mesa no cambia. */
  readonly context = input<AddItemsModalContext>('table');
  /** QUI-1170 — la estación limita los servicios a los suyos. Null = sin filtro. */
  readonly productFilter = input<AddItemsProductFilter | null>(null);
  readonly isStation = computed(() => this.context() === 'station');
  readonly subtitleText = computed(() =>
    this.isStation()
      ? 'Selecciona los productos o servicios para esta atención'
      : 'Selecciona los productos y cantidades para esta mesa',
  );
  readonly searchPlaceholder = computed(() =>
    this.isStation() ? 'Buscar producto o servicio…' : 'Buscar plato…',
  );
  readonly notePlaceholder = computed(() =>
    this.isStation()
      ? 'Nota de la línea (ej. sin cera, lavar a mano). Opcional.'
      : 'Nota para cocina (ej. sin cebolla, termino medio). Opcional.',
  );

  readonly isOpenChange = output<boolean>();
  readonly addItems = output<TableSessionAddItem[]>();

  // --- Incremental product list state (scroll infinito, sin paginado) ----
  readonly currentProducts = signal<AddItemsProductOption[]>([]);
  /** Filas que pinta la lista: el lote cargado con el filtro del dueño, si hay. */
  readonly visibleProducts = computed<AddItemsProductOption[]>(() => {
    const filter = this.productFilter();
    const rows = this.currentProducts();
    return filter ? rows.filter((row) => filter(row)) : rows;
  });
  readonly isLoading = signal(false);
  readonly limit = signal(30);
  /**
   * Derivado de la paginación que devuelve el backend en cada respuesta
   * (`pagination.hasNext`, o `page < totalPages` si `hasNext` no viniera).
   * `loadMore()` es el único lugar que lo consulta para decidir si pedir
   * el siguiente lote.
   */
  readonly hasMore = signal(true);
  /** Página del próximo lote a pedir. No es UI — no hay control de páginas. */
  private page = 1;

  // --- Selection state (survives batch change and reopen) -----------------
  readonly selectedQty = signal<Map<number, number>>(new Map());
  readonly productById = signal<Map<number, AddItemsProductOption>>(
    new Map(),
  );
  readonly searchTerm = signal('');

  // --- QUI-1321 — «Buscar productos por categorías» -------------------------
  /** Categorías de la tienda con al menos un producto no archivado. */
  readonly categories = signal<AddItemsCategory[]>([]);
  readonly categoriesLoading = signal(false);
  readonly categoriesError = signal(false);
  /** Categoría abierta (lista de sus productos) o `null` en la raíz. */
  readonly selectedCategory = signal<AddItemsCategory | null>(null);

  // --- QUI-1277 — adiciones -----------------------------------------------
  /**
   * Combinaciones (variante + adiciones) elegidas por producto. La suma de sus
   * cantidades es la cantidad del producto en `selectedQty`. Un producto simple
   * (sin variantes ni adiciones) no tiene entrada.
   */
  readonly optionLinesByProduct = signal<Map<number, AddItemsOptionLine[]>>(new Map());
  /**
   * Producto cuyo selector de adiciones está abierto, con la variante ya
   * elegida (si tiene), la cantidad con la que abre y el precio de referencia.
   */
  readonly optionSelector = signal<{
    product: AddItemsProductOption;
    groups: PosProductOptionGroup[];
    variantId: number | null;
    quantity: number;
    basePrice: number;
  } | null>(null);
  /** Grupos ya consultados en esta apertura; evita repetir la consulta. */
  private readonly optionGroups = new Map<number, PosProductOptionGroup[]>();
  /**
   * Productos con su consulta de grupos en curso y quién espera la respuesta:
   * un segundo pedido se encola en vez de perderse en silencio.
   */
  private readonly loadingOptionGroups = new Map<number, OptionGroupsWaiter[]>();
  /**
   * Toques que aún no entran a la selección: esperan saber si el producto pide
   * adiciones, o a que se cierre el selector de otro. Se ven en la fila, pero no
   * suman al total ni se envían hasta resolverse.
   */
  private readonly pendingAdds = signal<ReadonlyMap<number, PendingAdd>>(new Map());
  readonly hasPendingAdds = computed(() => this.pendingAdds().size > 0);
  /** Productos que ya se sabe que tienen adiciones (rótulo accesible de la fila). */
  readonly productsWithOptions = signal<ReadonlySet<number>>(new Set());
  /**
   * Producto cuyos grupos de adiciones se consultan tras «Agregar» en el
   * selector de variante: el selector sigue abierto con el botón cargando y
   * el «+» de la fila no lo reabre hasta tener respuesta.
   */
  readonly confirmingVariantFor = signal<number | null>(null);
  /**
   * Cada apertura, cierre o confirmación del selector de variante lo avanza;
   * una respuesta de grupos que llega para una confirmación vieja se ignora.
   */
  private variantConfirmSeq = 0;
  /** Botón que abrió el selector de variante: recibe el foco al cerrarlo. */
  private variantModalOpener: HTMLElement | null = null;
  private readonly variantDialog = viewChild<ElementRef<HTMLElement>>('variantDialog');

  // --- C3 — nota libre del mesero por línea ("sin cebolla", "término medio").
  // Persiste aunque el toggle se cierre para no perder lo escrito. Se envia en
  // TableSessionAddItem.notes solo si trae texto no-vacio (el default del
  // backend es null). El DTO backend TableSessionAddItemDto todavia no declara
  // `notes` — pendiente de ventana corta para table-sessions.service.ts /
  // table-session.dto.ts (verificacion documentada a nancy).
  readonly notesByProduct = signal<Map<number, string>>(new Map());
  /** Productos cuyo campo de nota esta desplegado (toggle del UI). */
  readonly showNotesByProduct = signal<Set<number>>(new Set());

  // --- Scroll infinito: sentinel al final de `.product-list` -------------
  private readonly scrollSentinel =
    viewChild<ElementRef<HTMLElement>>('scrollSentinel');
  private sentinelObserver: IntersectionObserver | null = null;

  // --- Derived UI signals ------------------------------------------------
  /**
   * QUI-1321 — el flag manda solo mientras no hay texto en el buscador: con
   * texto se busca por nombre de producto como siempre.
   */
  readonly categorySearchActive = computed(
    () => this.searchByCategories() && !this.searchTerm().trim(),
  );
  /** Vista raíz de categorías (flag encendido, sin búsqueda, sin categoría abierta). */
  readonly showCategories = computed(
    () => this.categorySearchActive() && this.selectedCategory() === null,
  );
  /** Lista de productos de una categoría (muestra la flecha atrás en la cabecera). */
  readonly showCategoryBack = computed(
    () => this.categorySearchActive() && this.selectedCategory() !== null,
  );
  /** Subtítulo de la cabecera: el nombre de la categoría abierta, o el de siempre. */
  readonly headerSubtitle = computed(() => {
    const category = this.selectedCategory();
    return this.categorySearchActive() && category
      ? category.name
      : this.subtitleText();
  });

  readonly selectedCount = computed(
    () =>
      Array.from(this.selectedQty().values()).filter((q) => q > 0).length,
  );

  readonly hasItems = computed(() => this.selectedCount() > 0);

  /**
   * «Tu pedido (N productos)» cuenta unidades, como en la tienda en línea
   * (misma regla compartida: `orderDetailItemCount`).
   */
  readonly detailItemCount = computed(() =>
    orderDetailItemCount(this.detailSheetLines()),
  );

  /**
   * CP-POLLO-ARABE-727 C.4 (QUI-736) — ¿algún producto VARIANTIZADO en la
   * selección quedó sin variante? Bloquea el submit: agregar la línea sobre la
   * base descontaría inventario en la fila equivocada (base XOR variante).
   */
  readonly hasMissingVariant = computed(() => {
    for (const [productId, qty] of this.selectedQty()) {
      if (qty <= 0) continue;
      const p = this.productById().get(productId);
      if (p?.product_variants?.length && this.unitsWithVariant(productId) < qty) {
        return true;
      }
    }
    return false;
  });

  /**
   * Lo que la cuenta cobrará por la selección: precio de lista menos el
   * descuento estimado con la regla del motor (sobre el total del alcance, no
   * `precio promocional × cantidad`).
   */
  readonly totalPreview = computed(() => {
    const lines = this.selectionLines();
    const discounts = this.estimateDiscounts(lines);
    let sum = 0;
    for (const line of lines) sum += line.gross - (discounts.get(line.key) ?? 0);
    return roundMoney(sum);
  });

  constructor() {
    // Reset state and reload every time the modal transitions false → true.
    // Wrapped in untracked() so the effect doesn't trigger on its own writes.
    effect(() => {
      const open = this.isOpen();
      untracked(() => {
        // Cerrada mientras consultaba: la respuesta no agrega ni abre nada.
        if (open) this.resetAndLoad();
        else this.pendingAdds.set(new Map());
      });
    });

    // El sentinel entra/sale del DOM según el `@if`/`@else` de la lista
    // (vacío, cargando, con productos). Este effect (re)conecta el
    // IntersectionObserver cada vez que `viewChild` resuelve un nodo nuevo.
    effect(() => {
      const ref = this.scrollSentinel();
      untracked(() => this.attachSentinelObserver(ref?.nativeElement ?? null));
    });

    // QUI-1318 — mientras el modal está abierto, el pie sigue al teclado.
    effect((onCleanup) => {
      if (!this.isOpen()) return;
      const viewport = untracked(() => this.readVisualViewport());
      if (!viewport) return;
      const update = (): void => {
        const inset = keyboardInsetPx(window.innerHeight, viewport);
        const grew = inset > this.keyboardInset();
        this.keyboardInset.set(inset);
        if (grew) this.revealFocusedField();
      };
      viewport.addEventListener('resize', update);
      viewport.addEventListener('scroll', update);
      untracked(update);
      onCleanup(() => {
        viewport.removeEventListener('resize', update);
        viewport.removeEventListener('scroll', update);
        this.keyboardInset.set(0);
      });
    });

    // Sin productos el cajón del detalle se cierra (no reaparece solo al
    // volver a elegir algo).
    effect(() => {
      if (this.detailsLines().length === 0) untracked(() => this.detailsOpen.set(false));
    });

    this.destroyRef.onDestroy(() => this.sentinelObserver?.disconnect());
  }

  /**
   * QUI-1318 — el pie crece con el teclado y el cuerpo se acorta desde abajo:
   * el campo enfocado (p. ej. la nota de un plato al final de la lista) puede
   * quedar detrás del pie. Ya pintado el nuevo relleno, se trae a la vista.
   */
  private revealFocusedField(): void {
    const host = this.hostRef.nativeElement;
    afterNextRender(
      () => {
        const focused = host.ownerDocument.activeElement;
        if (!(focused instanceof HTMLElement) || !host.contains(focused)) return;
        if (focused.closest('.order-summary')) return;
        focused.scrollIntoView({ block: 'nearest' });
      },
      { injector: this.injector },
    );
  }

  /**
   * QUI-1318 — «Ver detalle». Con el teclado abierto el detalle no se muestra
   * (no cabe en un iPhone chico): pedirlo cierra el teclado para que aparezca.
   */
  toggleDetails(): void {
    const open = !this.detailsVisible();
    this.detailsOpen.set(open);
    if (!open || this.keyboardInset() === 0) return;
    const host = this.hostRef.nativeElement;
    const focused = host.ownerDocument.activeElement;
    if (focused instanceof HTMLElement && host.contains(focused)) focused.blur();
  }

  /** QUI-1318 — punto único de lectura del viewport (el spec lo sustituye). */
  protected readVisualViewport(): VisualViewport | null {
    return typeof window !== 'undefined' ? (window.visualViewport ?? null) : null;
  }

  onOpenChange(open: boolean): void {
    this.isOpenChange.emit(open);
  }

  onCancel(): void {
    this.onOpenChange(false);
  }

  /**
   * `(searchChange)` de `app-inputsearch` ya llega debounced (300ms por
   * defecto) y sin duplicados (`distinctUntilChanged` interno). Un término
   * nuevo empieza un lote nuevo: la búsqueda anterior no se mezcla con la
   * nueva en el scroll infinito.
   */
  onSearchChange(term: string): void {
    this.searchTerm.set(term);
    if (!this.searchByCategories()) {
      this.resetBatch();
      this.loadProducts();
      return;
    }
    // QUI-1321 — con el flag encendido: mientras hay texto se busca por nombre
    // de producto como hoy (en toda la tienda, sin importar la categoría); al
    // limpiar se vuelve a la lista de categorías.
    this.selectedCategory.set(null);
    this.resetBatch();
    if (term.trim()) this.loadProducts();
    else this.loadCategories();
  }

  /** QUI-1321 — tocar una categoría abre sus productos. */
  selectCategory(category: AddItemsCategory): void {
    this.selectedCategory.set(category);
    this.searchTerm.set('');
    this.resetBatch();
    this.loadProducts();
  }

  /** QUI-1321 — flecha atrás de la cabecera: vuelve a la lista de categorías. */
  backToCategories(): void {
    this.selectedCategory.set(null);
    this.searchTerm.set('');
    this.resetBatch();
    this.loadCategories();
  }

  /**
   * QUI-1321 — categorías de la tienda (con conteo de productos) para la vista
   * inicial del modal cuando el flag está encendido. Solo categorías con
   * productos: una categoría vacía no sirve para armar la cuenta.
   */
  loadCategories(): void {
    this.categoriesLoading.set(true);
    this.categoriesError.set(false);
    this.categoriesService
      .getAllCategories()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (categories) => {
          const rows: AddItemsCategory[] = (categories ?? [])
            .map((category) => ({
              id: category.id,
              name: category.name,
              product_count: category.product_count,
            }))
            .filter((category) => (category.product_count ?? 0) > 0);
          this.categories.set(rows);
          this.categoriesLoading.set(false);
        },
        error: () => {
          this.categories.set([]);
          this.categoriesLoading.set(false);
          this.categoriesError.set(true);
        },
      });
  }

  trackById(_i: number, row: SellableProductOption): number {
    return row.id;
  }

  quantityOf(productId: number): number {
    return this.selectedQty().get(productId) ?? 0;
  }

  /** Cantidad que se ve en la fila: la elegida más los toques en espera. */
  shownQuantityOf(productId: number): number {
    return this.quantityOf(productId) + (this.pendingAdds().get(productId)?.units ?? 0);
  }

  productTypeLabel(type: string): string {
    return PRODUCT_TYPE_LABELS[type] ?? 'Producto';
  }

  /**
   * QUI-653 — productos marcados "para llevar" en esta tanda.
   *
   * Se lleva en un Set aparte y NO dentro de `selectedQty`, porque son dos
   * dimensiones independientes: la cantidad decide si la línea existe, el flag
   * decide cómo se entrega. Mezclarlos obligaría a un Map de objetos y a
   * reconstruirlo en cada `applyQty`.
   *
   * El flag aplica a TODA la línea. Marcar solo algunas unidades de una línea
   * con cantidad > 1 exigiría partir la línea, que es el eje de QUI-655 y no de
   * este ticket.
   */
  readonly takeawayIds = signal<Set<number>>(new Set());

  /**
   * QUI-655 — "sin papas" capturado AL PEDIR, por producto.
   *
   * Es la INTENCION del cliente, no el consumo: el KDS la muestra tachada y el
   * cocinero decide al confirmar. Se guarda por `product_id` porque en este punto
   * la linea de pedido todavia no existe.
   */
  readonly excludedByProduct = signal<Map<number, Set<number>>>(new Map());
  /** Receta cargada del producto cuyo picker esta abierto. */
  readonly recipeProductId = signal<number | null>(null);
  readonly recipeItems = signal<
    Array<{ component_product_id: number; name: string; quantity: string | number }>
  >([]);
  readonly loadingRecipe = signal(false);
  /** QA pop: product id that just got +1 via row-body click (cleared after ~400ms). */
  readonly justAddedId = signal<number | null>(null);
  private justAddedTimer: number | null = null;

  // ── QUI-1305: barra de resumen con «Ver detalle» ────────────────────
  readonly detailsOpen = signal(false);
  /**
   * Una entrada por línea que viajará a la cuenta: cada combinación de
   * variante + adiciones es la suya (como en el carrito de la tienda). Clave
   * `<producto>` para un producto simple y `<producto>:<combinación>` para una
   * combinación. El total de la línea incluye sus adiciones; la promo se
   * descuenta en el «Subtotal estimado».
   */
  readonly detailsLines = computed(() => {
    const out: Array<{
      key: string;
      productId: number;
      name: string;
      qty: number;
      unitPrice: number;
      total: number;
      variant: string | null;
      addOns: string[];
    }> = [];
    for (const [productId, qty] of this.selectedQty()) {
      if (qty <= 0) continue;
      const product = this.productById().get(productId);
      if (!product) continue;
      let covered = 0;
      for (const line of this.optionLinesOf(productId)) {
        covered += line.quantity;
        const unitPrice =
          this.unitPriceOf(product, line.variantId ?? null) +
          optionUnitDelta(line.selection.delta_parts, line.quantity);
        out.push({
          key: `${productId}${DETAIL_KEY_SEPARATOR}${line.key}`,
          productId,
          name: product.name,
          qty: line.quantity,
          unitPrice,
          total: unitPrice * line.quantity,
          variant: this.variantLabelOf(product, line.variantId ?? null),
          addOns: line.selection.labels,
        });
      }
      const rest = qty - covered;
      if (rest > 0) {
        const unitPrice = this.rowDisplayPrice(product);
        out.push({
          key: String(productId),
          productId,
          name: product.name,
          qty: rest,
          unitPrice,
          total: unitPrice * rest,
          variant: null,
          addOns: [],
        });
      }
    }
    return out;
  });

  /**
   * «Ver detalle» con el mismo cajón «Tu pedido» de la tienda en línea
   * (`app-order-detail-sheet`): miniatura, variante, adiciones, nota y «Para
   * llevar» como etiqueta. Montos y cantidades salen de `detailsLines`.
   */
  readonly detailSheetLines = computed<OrderDetailSheetLine[]>(() =>
    this.detailsLines().map((line) => {
      const product = this.productById().get(line.productId);
      const badges =
        !this.isStation() && this.isTakeaway(line.productId) ? ['Para llevar'] : [];
      return {
        key: line.key,
        view: {
          image: product?.image_url ?? null,
          title: line.name,
          variantLabel: line.variant,
          unitPrice: line.unitPrice,
          quantity: line.qty,
          lineTotal: line.total,
          note: this.notesFor(line.productId).trim() || null,
          badges,
          addOns: line.addOns,
        },
      };
    }),
  );

  /**
   * −/+ del cajón. Como en la tienda, el «+» de una línea suma esa misma
   * combinación (variante y adiciones) sin volver a abrir el selector; un
   * producto simple sigue la regla del control de cantidad de la fila.
   */
  onDetailQuantity(change: { key: string; quantity: number }): void {
    const [productKey, ...rest] = change.key.split(DETAIL_KEY_SEPARATOR);
    const product = this.productById().get(Number(productKey));
    if (!product) return;
    if (rest.length === 0) {
      this.setQty(product, change.quantity);
      return;
    }
    this.setOptionLineQty(product, rest.join(DETAIL_KEY_SEPARATOR), change.quantity);
  }

  /** Eliminar del cajón: quita esa línea (o el producto simple completo). */
  onDetailRemove(key: string): void {
    this.onDetailQuantity({ key, quantity: 0 });
  }

  /**
   * Escape cierra solo lo que está encima (selector de adiciones, de variante
   * o el cajón), como en la tienda; el modal de la mesa no se cierra mientras
   * haya algo encima (`modalEscapeSuspended`, solo para este modal).
   */
  onEscape(): void {
    if (this.optionSelector()) {
      this.onOptionSelectorClosed();
      return;
    }
    if (this.variantModal()) {
      this.closeVariantModal();
      return;
    }
    if (this.detailsVisible()) this.closeDetails();
  }

  readonly modalEscapeSuspended = computed(
    () => this.detailsVisible() || this.variantModal() !== null || this.optionSelector() !== null,
  );

  closeDetails(): void {
    this.detailsOpen.set(false);
  }

  /** Botón principal del cajón: lo cierra y agrega a la cuenta. */
  submitFromDetails(): void {
    this.detailsOpen.set(false);
    this.onSubmit();
  }

  // ── QUI-1318: pie con el aspecto del carrito del POS y la tienda ─────
  /** Alto que tapa el teclado; el pie lo suma como relleno inferior. */
  readonly keyboardInset = signal(0);
  readonly keyboardInsetCss = computed(() => `${this.keyboardInset()}px`);
  /**
   * El detalle se ve solo si se pidió, hay algo que listar y el teclado está
   * cerrado: con el teclado abierto, detalle + resumen dejaban sin alto al
   * cuerpo (y al buscador) en un iPhone chico.
   */
  readonly detailsVisible = computed(
    () =>
      this.detailsOpen() &&
      this.detailsLines().length > 0 &&
      this.keyboardInset() === 0,
  );
  /** Cuántos productos distintos lleva la selección, en palabras. */
  readonly itemsLabel = computed(() => {
    const count = this.selectedCount();
    if (count === 0) return 'Elige productos de la lista';
    return count === 1 ? '1 producto' : `${count} productos`;
  });
  /** La estación conserva su rótulo corto; la mesa dice adónde van. */
  readonly submitLabel = computed(() =>
    this.isStation() ? 'Agregar' : 'Agregar a la mesa',
  );

  // ── QUI-1306: selector de variantes como modal flotante ─────────────
  /**
   * Selector abierto: producto, variante marcada y cantidad de esa variante.
   * Se abre con el «+» (o tocando la fila) de un producto con variantes y al
   * confirmar agrega la línea de esa variante.
   */
  readonly variantModal = signal<{
    product: AddItemsProductOption;
    variantId: number | null;
    quantity: number;
  } | null>(null);

  /** Variantes ya en la selección del producto («Sencilla, Doble»). */
  selectedVariantLabel(product: AddItemsProductOption): string {
    const labels: string[] = [];
    for (const line of this.optionLinesOf(product.id)) {
      const label = this.variantLabelOf(product, line.variantId ?? null);
      if (label && !labels.includes(label)) labels.push(label);
    }
    return labels.join(', ');
  }

  openVariantModal(product: AddItemsProductOption, quantity = 1): void {
    const variants = product.product_variants ?? [];
    const active = this.hostRef.nativeElement.ownerDocument.activeElement;
    this.variantModalOpener = active instanceof HTMLElement ? active : null;
    // Una confirmación pendiente queda vieja: su respuesta ya no limpia nada.
    this.variantConfirmSeq++;
    this.confirmingVariantFor.set(null);
    this.variantModal.set({
      product,
      // Con una sola variante ya queda marcada: solo falta la cantidad.
      variantId: variants.length === 1 ? variants[0].id : null,
      quantity: Math.max(1, quantity),
    });
    // Foco al primer control del diálogo (está fuera del panel de `app-modal`).
    afterNextRender(
      () => this.focusables(this.variantDialog()?.nativeElement)[0]?.focus(),
      { injector: this.injector },
    );
  }

  closeVariantModal(openNext = true): void {
    this.variantConfirmSeq++;
    this.variantModal.set(null);
    this.confirmingVariantFor.set(null);
    const opener = this.variantModalOpener;
    this.variantModalOpener = null;
    if (opener?.isConnected) opener.focus();
    if (openNext) this.openNextSelector();
  }

  /**
   * Tab dentro del selector de variante: el foco gira entre sus controles. Se
   * detiene la propagación solo del Tab para que el trap de `app-modal` (que
   * escucha en `document` y no conoce este overlay) no lo devuelva al panel;
   * Escape sigue llegando a `onEscape`.
   */
  onVariantDialogKeydown(event: KeyboardEvent): void {
    if (event.key !== 'Tab') return;
    event.stopPropagation();
    const items = this.focusables(this.variantDialog()?.nativeElement);
    if (items.length === 0) {
      event.preventDefault();
      return;
    }
    const first = items[0];
    const last = items[items.length - 1];
    const active = this.hostRef.nativeElement.ownerDocument.activeElement;
    if (event.shiftKey ? active === first : active === last) {
      event.preventDefault();
      (event.shiftKey ? last : first).focus();
    }
  }

  private focusables(root: HTMLElement | undefined): HTMLElement[] {
    if (!root) return [];
    return Array.from(
      root.querySelectorAll<HTMLElement>(
        'button:not([disabled]), input:not([disabled]), [tabindex]:not([tabindex="-1"])',
      ),
    );
  }

  /** Marca la variante en el selector (todavía no agrega nada). */
  chooseVariant(variantId: number): void {
    // Mientras «Agregar» carga, la elección queda fija (opciones deshabilitadas).
    if (this.confirmingVariantFor() !== null) return;
    this.variantModal.update((modal) => (modal ? { ...modal, variantId } : modal));
  }

  setVariantModalQty(quantity: number): void {
    if (this.confirmingVariantFor() !== null) return;
    this.variantModal.update((modal) =>
      modal ? { ...modal, quantity: Math.max(1, quantity) } : modal,
    );
  }

  /**
   * «Agregar» del selector de variante: con adiciones abre su selector (con la
   * misma cantidad); sin ellas agrega la línea de la variante.
   */
  confirmVariant(): void {
    const modal = this.variantModal();
    if (!modal || modal.variantId == null || this.confirmingVariantFor() !== null) return;
    const { product } = modal;
    // El selector sigue abierto (botón cargando, opciones y cantidad fijas)
    // hasta tener los grupos: si la consulta falla, el toast avisa y la
    // elección queda intacta para reintentar. Un solo toque basta: si ya había
    // una consulta en curso, este pedido se encola y responde al llegar.
    const seq = ++this.variantConfirmSeq;
    this.confirmingVariantFor.set(product.id);
    this.withOptionGroups(
      product,
      (groups) => {
        // Cerrado (X, fondo, Escape) o reabierto mientras cargaba: cancelado.
        if (seq !== this.variantConfirmSeq) return;
        this.confirmingVariantFor.set(null);
        const current = this.variantModal();
        if (!current || current.product.id !== product.id || current.variantId == null) return;
        const { variantId, quantity } = current;
        this.closeVariantModal(false);
        if (groups.length > 0) {
          this.openOptionSelector(product, groups, variantId, quantity);
          return;
        }
        this.addOptionLine(product, variantId, NO_OPTIONS, quantity);
        this.openNextSelector();
      },
      () => {
        if (seq === this.variantConfirmSeq) this.confirmingVariantFor.set(null);
      },
      () => seq === this.variantConfirmSeq,
    );
  }

  /** Rótulo accesible de la fila según lo que hace al tocarla. */
  rowAriaLabel(row: AddItemsProductOption): string {
    if (this.hasVariants(row)) return 'Elegir variante de ' + row.name;
    if (this.productsWithOptions().has(row.id)) return 'Elegir adiciones de ' + row.name;
    return 'Agregar uno de ' + row.name;
  }

  /**
   * Abre el picker de insumos de un plato. Se carga la receta on-demand y no al
   * listar: pedir la receta de cada producto del catalogo seria N llamadas para una
   * captura que la mayoria de las veces nadie usa.
   */
  openRecipePicker(product: SellableProductOption): void {
    if (this.recipeProductId() === product.id) {
      this.recipeProductId.set(null);
      return;
    }
    this.recipeProductId.set(product.id);
    this.recipeItems.set([]);
    this.loadingRecipe.set(true);
    this.tablesService
      .getRecipeByProduct(product.id)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (items) => {
          this.recipeItems.set(items);
          this.loadingRecipe.set(false);
        },
        error: () => {
          // Sin receta activa no hay nada que excluir: se cierra en silencio en vez
          // de mostrar un error por algo que es un caso normal.
          this.loadingRecipe.set(false);
          this.recipeProductId.set(null);
        },
      });
  }

  isComponentExcluded(productId: number, componentId: number): boolean {
    return this.excludedByProduct().get(productId)?.has(componentId) === true;
  }

  toggleComponent(productId: number, componentId: number): void {
    this.excludedByProduct.update((prev) => {
      const next = new Map(prev);
      const set = new Set(next.get(productId) ?? []);
      if (set.has(componentId)) set.delete(componentId);
      else set.add(componentId);
      if (set.size === 0) next.delete(productId);
      else next.set(productId, set);
      return next;
    });
  }

  excludedCountFor(productId: number): number {
    return this.excludedByProduct().get(productId)?.size ?? 0;
  }

  isTakeaway(productId: number): boolean {
    return this.takeawayIds().has(productId);
  }

  toggleTakeaway(product: SellableProductOption): void {
    this.takeawayIds.update((prev) => {
      const next = new Set(prev);
      if (next.has(product.id)) next.delete(product.id);
      else next.add(product.id);
      return next;
    });
  }

  // --- C3 — notas por línea ----------------------------------------------
  notesFor(productId: number): string {
    return this.notesByProduct().get(productId) ?? '';
  }

  isNotesOpen(productId: number): boolean {
    return this.showNotesByProduct().has(productId);
  }

  /**
   * Toggle del campo de nota. Si el producto ya tiene texto y el toggle se
   * reabre, mostramos el texto previo en vez de un textarea vacio.
   */
  toggleNotes(productId: number): void {
    this.showNotesByProduct.update((prev) => {
      const next = new Set(prev);
      if (next.has(productId)) next.delete(productId);
      else next.add(productId);
      return next;
    });
  }

  setNotes(productId: number, value: string): void {
    this.notesByProduct.update((prev) => {
      const next = new Map(prev);
      if (value.trim()) next.set(productId, value);
      else next.delete(productId);
      return next;
    });
  }

  // --- CP-POLLO-ARABE-727 C.4 (QUI-736): variant picker -------------------
  /**
   * Variante de la fila para su precio: la única variante que lleva el producto
   * en la selección, o `null` si no lleva ninguna o lleva varias.
   */
  selectedVariantOf(productId: number): number | null {
    const ids = this.selectedVariantIds(productId);
    return ids.length === 1 ? ids[0] : null;
  }

  /** Variantes distintas del producto en la selección. */
  private selectedVariantIds(productId: number): number[] {
    return [
      ...new Set(
        this.optionLinesOf(productId)
          .map((line) => line.variantId ?? null)
          .filter((id): id is number => id != null),
      ),
    ];
  }

  /** Unidades del producto que ya tienen variante elegida. */
  private unitsWithVariant(productId: number): number {
    return this.optionLinesOf(productId).reduce(
      (sum, line) => sum + (line.variantId != null ? line.quantity : 0),
      0,
    );
  }

  /** Precio unitario de lista: el de la variante o, sin ella, el del producto. */
  private unitPriceOf(product: AddItemsProductOption, variantId: number | null): number {
    const variant =
      variantId != null
        ? product.product_variants?.find((v) => v.id === variantId)
        : undefined;
    return variant
      ? this.variantFinalPrice(variant, product)
      : Number(product.final_price ?? product.base_price ?? 0);
  }

  /** Etiqueta de la variante de una línea, o `null` sin variante. */
  private variantLabelOf(
    product: AddItemsProductOption,
    variantId: number | null,
  ): string | null {
    if (variantId == null) return null;
    const variant = product.product_variants?.find((v) => v.id === variantId);
    return variant ? this.variantLabel(variant) : null;
  }

  /** Texto de una combinación en la fila: «Doble · Tocineta» o «Sin adiciones». */
  optionLineLabel(product: AddItemsProductOption, line: AddItemsOptionLine): string {
    const parts = [
      this.variantLabelOf(product, line.variantId ?? null),
      line.selection.labels.join(', '),
    ].filter((part): part is string => !!part);
    return parts.join(' · ') || 'Sin adiciones';
  }

  /** QUI-1346 — la combinación, con la misma línea que se verá en la cuenta. */
  readonly optionLineViews = computed(() => {
    const out = new Map<number, { key: string; view: TableItemLineView; remove: TableItemLineRemove }[]>();
    for (const [productId, lines] of this.optionLinesByProduct()) {
      const product = this.productById().get(productId);
      if (!product) continue;
      out.set(
        productId,
        lines.map((line) => ({
          key: line.key,
          view: {
            lead: `${line.quantity}×`,
            name: this.variantLabelOf(product, line.variantId ?? null) || product.name,
            addons: line.selection.labels,
          },
          remove: {
            ariaLabel: `Quitar uno de ${product.name} (${this.optionLineLabel(product, line)})`,
            icon: 'x',
          },
        })),
      );
    }
    return out;
  });

  /** ¿Este producto exige elegir variante? */
  hasVariants(product: AddItemsProductOption): boolean {
    return (product.product_variants?.length ?? 0) > 0;
  }

  /**
   * Precio final (con impuesto) de una variante para DISPLAY.
   * `final_price` del backend ?? override ?? final del producto ?? base.
   * Nunca toca el payload: `onSubmit` solo envía ids/cantidades/flags.
   */
  variantFinalPrice(
    variant: AddItemsVariant,
    product: AddItemsProductOption,
  ): number {
    return Number(
      variant.final_price ??
        variant.price_override ??
        product.final_price ??
        product.base_price ??
        0,
    );
  }

  /**
   * Precio de la fila del producto para DISPLAY: final de la variante
   * seleccionada ?? `final_price` del producto ?? base.
   */
  rowDisplayPrice(row: AddItemsProductOption): number {
    return this.unitPriceOf(row, this.selectedVariantOf(row.id));
  }

  /** Promo vigente de la fila (solo si baja el precio). */
  rowPromotion(row: AddItemsProductOption): AddItemsActivePromotion | null {
    return this.rowPromoPrice(row) != null ? (row.active_promotion ?? null) : null;
  }

  /** Etiqueta corta de la promo: badge del backend o su nombre. */
  promotionLabel(row: AddItemsProductOption): string {
    const promo = row.active_promotion;
    return promo?.name?.trim() || promo?.badge_label?.trim() || 'Promoción';
  }

  /** Precio unitario efectivo de la fila con la promo; `null` sin promo. */
  rowPromoPrice(row: AddItemsProductOption): number | null {
    return this.effectiveUnitPrice(row, this.rowDisplayPrice(row));
  }

  /**
   * Precio que muestra la fila del listado (solo display, no entra en totales):
   * con varias variantes distintas en la selección es el menor de ellas y la
   * fila lo presenta como «desde». Sin elegir, el de la variante más barata,
   * por el que viene ordenada la lista (QUI-1535).
   */
  rowListPrice(row: AddItemsProductOption): number {
    const ids = this.selectedVariantIds(row.id);
    if (!ids.length && row.variants_price) return row.variants_price.regular_price;
    if (ids.length < 2) return this.rowDisplayPrice(row);
    return Math.min(...ids.map((id) => this.unitPriceOf(row, id)));
  }

  /** ¿El precio de la fila es el menor de varios? */
  rowPriceIsFrom(row: AddItemsProductOption): boolean {
    const selected = this.selectedVariantIds(row.id).length;
    return selected ? selected > 1 : !!row.variants_price?.from;
  }

  /** `rowListPrice` con la promo del producto; `null` sin promo. */
  rowListPromoPrice(row: AddItemsProductOption): number | null {
    return this.effectiveUnitPrice(row, this.rowListPrice(row));
  }

  /** Precio de una variante con la promo del producto; `null` sin promo. */
  variantPromoPrice(
    variant: AddItemsVariant,
    product: AddItemsProductOption,
  ): number | null {
    return this.effectiveUnitPrice(
      product,
      this.variantFinalPrice(variant, product),
    );
  }

  /** Lo que la cuenta cobrará por unidad: con promo si aplica. */
  rowChargedPrice(row: AddItemsProductOption): number {
    return this.rowPromoPrice(row) ?? this.rowDisplayPrice(row);
  }

  optionLinesOf(productId: number): AddItemsOptionLine[] {
    return this.optionLinesByProduct().get(productId) ?? [];
  }

  /**
   * Precio de lista de todas las unidades del producto: cada combinación con el
   * precio de su variante más sus adiciones; las unidades sin combinación
   * (producto simple) al precio de la fila.
   */
  private grossOf(product: AddItemsProductOption, qty: number): number {
    let covered = 0;
    let sum = 0;
    for (const line of this.optionLinesOf(product.id)) {
      covered += line.quantity;
      sum +=
        (this.unitPriceOf(product, line.variantId ?? null) +
          optionUnitDelta(line.selection.delta_parts, line.quantity)) *
        line.quantity;
    }
    return sum + Math.max(0, qty - covered) * this.rowDisplayPrice(product);
  }

  /** Selección actual como líneas a estimar (precio final × cantidad). */
  private selectionLines(): PromoEstimateLine[] {
    const byId = this.productById();
    const lines: PromoEstimateLine[] = [];
    for (const [id, qty] of this.selectedQty()) {
      const product = byId.get(id);
      if (!product || !(qty > 0)) continue;
      lines.push({
        key: id,
        gross: this.grossOf(product, qty),
        promo: product.active_promotion,
      });
    }
    return lines;
  }

  private estimateDiscounts(lines: PromoEstimateLine[]): Map<number, number> {
    const byId = this.productById();
    return estimatePromotionDiscounts(lines, this.accountLines(), (id) => {
      const product = byId.get(id);
      return product ? (product.active_promotion ?? null) : undefined;
    });
  }

  /**
   * Precio por unidad que resulta de cotizar la fila DENTRO de la selección
   * (con su cantidad actual, o 1 si aún no se agregó) a `unitPrice`. Así el
   * precio de la fila y el total cuentan la misma historia: un monto fijo de
   * 5.000 en 2 unidades de 30.000 se ve como 27.500 c/u, no 25.000.
   */
  private effectiveUnitPrice(
    row: AddItemsProductOption,
    unitPrice: number,
  ): number | null {
    if (!(unitPrice > 0)) return null;
    const qty = Math.max(1, this.quantityOf(row.id));
    const gross = unitPrice * qty;
    const lines = this.selectionLines().filter((line) => line.key !== row.id);
    lines.push({ key: row.id, gross, promo: row.active_promotion });
    const discount = this.estimateDiscounts(lines).get(row.id) ?? 0;
    if (!(discount > 0)) return null;
    const price = roundMoney((gross - discount) / qty);
    return price < unitPrice ? price : null;
  }

  /** Etiqueta legible de la variante (atributos → name → sku). */
  variantLabel(variant: AddItemsVariant): string {
    const attrs = variant.attributes;
    if (Array.isArray(attrs) && attrs.length > 0) {
      return attrs.map((a) => a.attribute_value).join(' / ');
    }
    return variant.name || variant.sku || `Variante #${variant.id}`;
  }

  increment(product: SellableProductOption): void {
    this.bumpQty(product, 1);
  }

  /**
   * QA pop: tocar el cuerpo de la fila es lo mismo que su «+»: un producto
   * simple suma una unidad (con el destello); con variantes o adiciones abre
   * su selector.
   */
  onRowBodyClick(product: AddItemsProductOption): void {
    this.setQty(product, this.shownQuantityOf(product.id) + 1, () => {
      this.justAddedId.set(product.id);
      if (this.justAddedTimer !== null) window.clearTimeout(this.justAddedTimer);
      this.justAddedTimer = window.setTimeout(() => this.justAddedId.set(null), 400);
    });
  }

  /**
   * −/+ de la fila. Si la cantidad se aceptó, el control ya la muestra: traerlo
   * atrás haría que un segundo toque antes de repintar contara desde el valor
   * viejo. Solo vuelve cuando el toque abrió un selector en vez de sumar.
   */
  onRowQuantity(
    product: AddItemsProductOption,
    quantity: number,
    control: QuantityControlComponent,
  ): void {
    this.setQty(product, quantity);
    if (this.shownQuantityOf(product.id) !== quantity) control.syncToValue();
  }

  decrement(product: SellableProductOption): void {
    this.bumpQty(product, -1);
  }

  /**
   * Fija la cantidad EXACTA de un producto. Usado por `app-quantity-control`
   * ((valueChange) emite el valor final, ya sea por +/- o por edición
   * directa del input). Bajar quita las últimas combinaciones. Subir:
   *  - con variantes abre el selector de variante (variante + cantidad);
   *  - con adiciones abre su selector (adiciones + cantidad);
   *  - un producto simple suma directo.
   * En los dos selectores la cantidad arranca en lo que se quiso sumar.
   *
   * Mientras se consulta si el producto pide adiciones, cada toque cambia lo que
   * está en espera (`pendingAdds`) y todo entra junto al llegar la respuesta.
   */
  setQty(product: SellableProductOption, next: number, onAdded?: () => void): void {
    const target = Math.max(0, next);
    const current = this.quantityOf(product.id);
    if (target <= current) this.dropPending(product.id);
    if (target < current) {
      this.trimOptionLines(product.id, current - target);
      this.applyQty(product, target);
      return;
    }
    if (target === current) return;
    const row = product as AddItemsProductOption;
    if (this.hasVariants(row)) {
      // Mientras se consultan sus adiciones, otro «+» no reabre el selector.
      if (this.loadingOptionGroups.has(product.id)) return;
      this.openVariantModal(row, target - current);
      return;
    }
    this.pendingAdds.update((prev) =>
      new Map(prev).set(product.id, { product: row, units: target - current, onAdded }),
    );
    // Consulta en curso: su respuesta toma lo que haya en espera al llegar.
    if (this.loadingOptionGroups.has(product.id)) return;
    this.withOptionGroups(
      product,
      (groups) => this.resolvePending(product.id, groups),
      () => this.dropPending(product.id),
      () => this.pendingAdds().has(product.id),
    );
  }

  private dropPending(productId: number): void {
    if (!this.pendingAdds().has(productId)) return;
    this.pendingAdds.update((prev) => {
      const next = new Map(prev);
      next.delete(productId);
      return next;
    });
  }

  /** Ya se sabe si pide adiciones: entra directo o espera su selector. */
  private resolvePending(productId: number, groups: PosProductOptionGroup[]): void {
    const pending = this.pendingAdds().get(productId);
    if (!pending) return;
    if (groups.length > 0) {
      this.openNextSelector();
      return;
    }
    this.dropPending(productId);
    this.applyQty(pending.product, this.quantityOf(productId) + pending.units);
    pending.onAdded?.();
  }

  /** Un selector a la vez: el del siguiente producto sale al cerrar el actual. */
  private openNextSelector(): void {
    if (this.optionSelector() || this.variantModal()) return;
    for (const { product, units } of this.pendingAdds().values()) {
      const groups = this.optionGroups.get(product.id);
      if (!groups?.length) continue;
      this.dropPending(product.id);
      this.openOptionSelector(product, groups, null, units);
      return;
    }
  }

  private openOptionSelector(
    product: AddItemsProductOption,
    groups: PosProductOptionGroup[],
    variantId: number | null,
    quantity: number,
  ): void {
    this.optionSelector.set({
      product,
      groups,
      variantId,
      quantity: Math.max(1, quantity),
      basePrice: this.unitPriceOf(product, variantId),
    });
  }

  onOptionSelectorClosed(): void {
    this.optionSelector.set(null);
    this.openNextSelector();
  }

  /** Agrega las unidades elegidas con sus adiciones; la misma combinación suma. */
  onOptionsConfirmed(selection: PosOptionSelection): void {
    const pending = this.optionSelector();
    this.optionSelector.set(null);
    if (!pending) return;
    const { quantity, ...chosen } = selection;
    this.addOptionLine(pending.product, pending.variantId, chosen, quantity ?? 1);
    this.openNextSelector();
  }

  /** Suma `quantity` unidades de una combinación (variante + adiciones). */
  private addOptionLine(
    product: AddItemsProductOption,
    variantId: number | null,
    selection: PosOptionSelection,
    quantity: number,
  ): void {
    const units = Math.max(1, Math.floor(quantity));
    const key = optionLineKey(variantId, selection);
    const lines = this.optionLinesOf(product.id);
    const next = lines.some((line) => line.key === key)
      ? lines.map((line) =>
          line.key === key ? { ...line, quantity: line.quantity + units } : line,
        )
      : [...lines, { key, quantity: units, selection, variantId }];
    this.setOptionLines(product.id, next);
    this.applyQty(product, this.quantityOf(product.id) + units);
  }

  /** Cantidad exacta de una combinación (el −/+ de su línea en el cajón). */
  private setOptionLineQty(
    product: AddItemsProductOption,
    key: string,
    quantity: number,
  ): void {
    const lines = this.optionLinesOf(product.id);
    const line = lines.find((item) => item.key === key);
    if (!line) return;
    const target = Math.max(0, quantity);
    this.setOptionLines(
      product.id,
      target > 0
        ? lines.map((item) => (item.key === key ? { ...item, quantity: target } : item))
        : lines.filter((item) => item.key !== key),
    );
    this.applyQty(product, Math.max(0, this.quantityOf(product.id) + target - line.quantity));
  }

  /** Quita una unidad de una combinación concreta. */
  removeOptionLine(product: SellableProductOption, key: string): void {
    const lines = this.optionLinesOf(product.id);
    if (!lines.some((line) => line.key === key)) return;
    this.setOptionLines(
      product.id,
      lines
        .map((line) => (line.key === key ? { ...line, quantity: line.quantity - 1 } : line))
        .filter((line) => line.quantity > 0),
    );
    this.applyQty(product, Math.max(0, this.quantityOf(product.id) - 1));
  }

  /** Al bajar la cantidad salen primero las últimas combinaciones agregadas. */
  private trimOptionLines(productId: number, units: number): void {
    const lines = [...this.optionLinesOf(productId)];
    let left = units;
    while (left > 0 && lines.length > 0) {
      const last = lines[lines.length - 1];
      const taken = Math.min(left, last.quantity);
      left -= taken;
      if (taken === last.quantity) lines.pop();
      else lines[lines.length - 1] = { ...last, quantity: last.quantity - taken };
    }
    this.setOptionLines(productId, lines);
  }

  private setOptionLines(productId: number, lines: AddItemsOptionLine[]): void {
    this.optionLinesByProduct.update((prev) => {
      const next = new Map(prev);
      if (lines.length > 0) next.set(productId, lines);
      else next.delete(productId);
      return next;
    });
  }

  /**
   * Grupos de adiciones del producto (una consulta por apertura). La cuenta de
   * una estación de servicio no ofrece adiciones.
   */
  private withOptionGroups(
    product: SellableProductOption,
    done: OptionGroupsWaiter['done'],
    failed: OptionGroupsWaiter['failed'],
    wanted: OptionGroupsWaiter['wanted'],
  ): void {
    if (this.isStation()) return done([]);
    const cached = this.optionGroups.get(product.id);
    if (cached) return done(cached);
    const waiting = this.loadingOptionGroups.get(product.id);
    if (waiting) {
      waiting.push({ done, failed, wanted });
      return;
    }
    this.loadingOptionGroups.set(product.id, [{ done, failed, wanted }]);
    const settle = (): OptionGroupsWaiter[] => {
      const queued = this.loadingOptionGroups.get(product.id) ?? [];
      this.loadingOptionGroups.delete(product.id);
      return queued;
    };
    this.injector
      .get(PosProductOptionsService)
      .getGroupsForProduct(product.id)
      .pipe(timeout(OPTION_GROUPS_TIMEOUT_MS), takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (groups) => {
          this.optionGroups.set(product.id, groups);
          if (groups.length > 0) {
            this.productsWithOptions.update((ids) => new Set(ids).add(product.id));
          }
          for (const waiter of settle()) waiter.done(groups);
        },
        // QUI-1277: sin los grupos no se agrega el producto. No se cachea: el
        // siguiente toque reintenta.
        error: () => {
          const waiters = settle();
          if (waiters.some((waiter) => waiter.wanted())) {
            this.toastService.error(OPTION_GROUPS_LOAD_FAILED_MESSAGE);
          }
          for (const waiter of waiters) waiter.failed?.();
        },
      });
  }

  onSubmit(): void {
    // Toques aún sin resolver: enviar ahora los dejaría por fuera en silencio.
    if (this.hasPendingAdds()) return;
    const items: TableSessionAddItem[] = [];
    for (const [productId, qty] of this.selectedQty()) {
      if (qty <= 0) continue;
      const product = this.productById().get(productId);
      // CP-POLLO-ARABE-727 C.4 (QUI-736) — una línea de producto variantizado
      // sin variante se rechaza: vender la base descontaría inventario en la
      // fila equivocada (base XOR variante). El botón también se deshabilita.
      if (product?.product_variants?.length && this.unitsWithVariant(productId) < qty) {
        this.toastService.error(
          `Selecciona una variante para "${product.name}"`,
        );
        return;
      }
      const line: TableSessionAddItem = {
        product_id: productId,
        quantity: qty,
        // Solo se envía cuando está marcado: el backend ya tiene default
        // false, y mandar `false` explícito en cada línea ensucia el payload
        // sin cambiar nada.
        ...(this.isTakeaway(productId) && { is_takeaway: true }),
        // Solo se manda cuando hay algo excluido: el backend trata la ausencia
        // como "receta completa".
        ...(this.excludedCountFor(productId) > 0 && {
          excluded_component_ids: [...this.excludedByProduct().get(productId)!],
        }),
        // C3 — nota del mesero. Solo viaja si trae texto no-vacio para no
        // ensuciar el payload. El backend la persiste en order_items.notes.
        ...(this.notesFor(productId).trim() && {
          notes: this.notesFor(productId).trim(),
        }),
      };
      // QUI-1277 — una línea por combinación (variante + adiciones); el
      // servidor valida las reglas y calcula el precio. La variante elegida
      // viaja en su línea (CP-POLLO-ARABE-727 C.4, QUI-736).
      // QUI-1362 — la mesa manda `option_ids` siempre, vacío si no se eligió
      // nada: así el servidor exige los grupos obligatorios aunque esta pantalla
      // no los haya podido leer. La estación no ofrece adiciones y no lo manda.
      const optionLines = this.optionLinesOf(productId);
      if (optionLines.length === 0) {
        items.push(this.isStation() ? line : { ...line, option_ids: [] });
        continue;
      }
      for (const { quantity, selection, variantId } of optionLines) {
        items.push({
          ...line,
          quantity,
          ...(variantId != null && { product_variant_id: variantId }),
          ...(this.isStation() ? {} : { option_ids: selection.option_ids }),
          ...(selection.option_notes?.length && { option_notes: selection.option_notes }),
        });
      }
    }
    if (items.length === 0) {
      this.toastService.error('Agrega al menos un producto con cantidad > 0');
      return;
    }
    this.addItems.emit(items);
  }

  /**
   * Hide the broken <img> and let the parent .product-thumb show the
   * default icon. Mirrors the POS pattern (see
   * pos-product-selection.component.ts:onImageError).
   */
  onThumbError(event: Event): void {
    const target = event.target as HTMLImageElement;
    if (target) target.style.display = 'none';
  }

  /**
   * Scroll infinito: pide el siguiente lote. Idempotente — no dispara si ya
   * hay una carga en curso o si el backend ya dijo que no hay más páginas.
   */
  loadMore(): void {
    if (this.isLoading() || !this.hasMore()) return;
    this.page += 1;
    this.loadProducts(true);
  }

  // --- Private helpers ---------------------------------------------------
  private resetAndLoad(): void {
    this.selectedQty.set(new Map());
    this.pendingAdds.set(new Map());
    // QUI-653 — sin esto un "para llevar" de la tanda anterior sobrevive al
    // cierre y se filtra a la siguiente, marcando un plato que nadie pidió así.
    this.takeawayIds.set(new Set());
    // CP-POLLO-ARABE-727 C.4 (QUI-736) — la variante vive en las combinaciones
    // (`optionLinesByProduct`), que se limpian abajo.
    this.variantModal.set(null);
    // Una consulta de adiciones tras «Agregar» que sigue en curso no deja la
    // próxima apertura con el selector bloqueado en «cargando».
    this.variantConfirmSeq++;
    this.confirmingVariantFor.set(null);
    // Sin esto una exclusion de la tanda anterior se filtra y se captura un "sin
    // papas" que nadie pidio en ESTE pedido.
    this.excludedByProduct.set(new Map());
    // C3 — sin esto una nota de la tanda anterior se filtra y aparece en el
    // pedido siguiente sin que nadie la pidiera.
    this.notesByProduct.set(new Map());
    this.showNotesByProduct.set(new Set());
    this.optionLinesByProduct.set(new Map());
    this.optionSelector.set(null);
    this.optionGroups.clear();
    this.recipeProductId.set(null);
    this.searchTerm.set('');
    // QUI-1321 — cada apertura arranca en la raíz (sin categoría abierta).
    this.selectedCategory.set(null);
    this.categoriesError.set(false);
    this.resetBatch();
    if (this.searchByCategories()) {
      this.loadCategories();
      return;
    }
    this.loadProducts();
  }

  /** Reinicia el lote de scroll infinito (no toca la selección). */
  private resetBatch(): void {
    this.page = 1;
    this.currentProducts.set([]);
    this.hasMore.set(true);
  }

  private bumpQty(product: SellableProductOption, delta: number): void {
    this.setQty(product, this.shownQuantityOf(product.id) + delta);
  }

  /**
   * Único lugar que escribe `selectedQty`. Al caer a 0 limpia takeaway,
   * variante, exclusiones y nota de la línea (una línea nueva no debe
   * arrastrar el estado de la anterior). Usado por `bumpQty` (click +/-,
   * click en el cuerpo de la fila) y por `setQty` (app-quantity-control).
   */
  private applyQty(product: SellableProductOption, next: number): void {
    const map = new Map(this.selectedQty());
    if (next === 0) {
      map.delete(product.id);
      // QUI-653 — al sacar el producto de la selección se limpia su flag. Si no,
      // volver a agregarlo lo traeria marcado "para llevar" sin que nadie lo
      // pidiera: la linea seria nueva pero el flag viejo.
      this.takeawayIds.update((prev) => {
        if (!prev.has(product.id)) return prev;
        const cleaned = new Set(prev);
        cleaned.delete(product.id);
        return cleaned;
      });
      this.excludedByProduct.update((prev) => {
        if (!prev.has(product.id)) return prev;
        const cleaned = new Map(prev);
        cleaned.delete(product.id);
        return cleaned;
      });
      // C3 — si el mesero escribio una nota y luego saca el producto de la
      // seleccion, limpiamos la nota. Igual que takeaway: una linea nueva
      // no debe arrastrar la nota de la anterior.
      this.notesByProduct.update((prev) => {
        if (!prev.has(product.id)) return prev;
        const cleaned = new Map(prev);
        cleaned.delete(product.id);
        return cleaned;
      });
      this.showNotesByProduct.update((prev) => {
        if (!prev.has(product.id)) return prev;
        const cleaned = new Set(prev);
        cleaned.delete(product.id);
        return cleaned;
      });
    } else {
      map.set(product.id, next);
    }
    this.selectedQty.set(map);

    // Cache metadata (name, price, image) for products in the selection
    // so subtotal keeps working when the user scrolls away. El producto viene
    // tipado como `SellableProductOption` pero en runtime arrastra
    // `product_variants` (el picker lo exige); por eso el cast.
    const byId = new Map(this.productById());
    byId.set(product.id, product as AddItemsProductOption);
    this.productById.set(byId);
  }

  /**
   * `append=true` agrega el lote al final de `currentProducts` (scroll
   * infinito vía `loadMore()`); `append=false` (default) reemplaza la lista
   * — primera carga del modal o cambio de término de búsqueda.
   */
  private loadProducts(append = false): void {
    this.isLoading.set(true);
    this.productsService
      .getProducts({
        limit: this.limit(),
        page: this.page,
        is_sellable: true,
        // Solo activos: sin `state` el backend devuelve todo salvo archivados
        // e incluiría productos inactivos, que no deben poder agregarse a mesa.
        state: ProductState.ACTIVE,
        search: this.searchTerm().trim() || undefined,
        // CP-POLLO-ARABE-727 C.4 (QUI-736) — para el picker de variante de
        // platos `prepared`. Sin esto el backend no incluye `product_variants`
        // y el picker no tiene nada que mostrar.
        include_variants: true,
        // QUI-1321 — dentro de una categoría (flag encendido, sin texto en el
        // buscador) solo los productos de esa categoría. El backend filtra
        // por `category_id` (cualquiera de las categorías del producto).
        ...(this.categorySearchActive() && this.selectedCategory()
          ? { category_id: this.selectedCategory()!.id }
          : {}),
        // QUI-1535 — de menor a mayor precio, también al buscar o dentro de
        // una categoría.
        sort_by: 'price_asc',
      })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) => {
          const list = (res.data ?? []) as unknown as AddItemsProductOption[];
          this.currentProducts.update((prev) => (append ? [...prev, ...list] : list));

          const p = res.pagination;
          if (p) {
            this.limit.set(p.limit ?? this.limit());
            this.hasMore.set(p.hasNext ?? this.page < (p.totalPages ?? 1));
          } else {
            this.hasMore.set(false);
          }

          // Keep the byId cache warm for anything on screen so subtotal
          // works without the user re-clicking a row after a search.
          if (list.length > 0) {
            const byId = new Map(this.productById());
            for (const item of list) byId.set(item.id, item);
            this.productById.set(byId);
          }
          this.isLoading.set(false);
        },
        error: () => {
          this.isLoading.set(false);
        },
      });
  }

  private attachSentinelObserver(el: HTMLElement | null): void {
    this.sentinelObserver?.disconnect();
    this.sentinelObserver = null;
    if (!el) return;
    this.sentinelObserver = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (entry.isIntersecting) this.loadMore();
        }
      },
      { root: null, rootMargin: '150px', threshold: 0.1 },
    );
    this.sentinelObserver.observe(el);
  }
}
