import {
  ChangeDetectionStrategy,
  Component,
  computed,
  effect,
  inject,
  input,
  model,
  output,
  signal,
  untracked,
} from '@angular/core';
import { takeUntilDestroyed, toObservable } from '@angular/core/rxjs-interop';
import { FormsModule } from '@angular/forms';
import { Subject, merge, of } from 'rxjs';
import {
  catchError,
  debounceTime,
  map,
  switchMap,
  tap,
} from 'rxjs/operators';

import {
  ButtonComponent,
  IconComponent,
  InputsearchComponent,
  ModalComponent,
  ToastService,
} from '../../../../../../shared/components';
import { isEmptiedOrder } from '../../utils/emptied-order.util';
import { bookingNoteText } from '../../../../../../shared/utils/booking-note.util';
import type { IconName } from '../../../../../../shared/components/icon/icons.registry';
import { CurrencyPipe } from '../../../../../../shared/pipes/currency';
import { ReasonChipsComponent } from '../../../../../../shared/components/reason-chips/reason-chips.component';
import {
  applyReason,
  CANCEL_REASON_PRESETS,
  OTHER_REASON_HINT,
  reasonNeedsDetail,
} from '../../../../../../shared/constants/cancel-reasons.constant';
import { extractApiErrorMessage } from '../../../../../../core/utils/api-error-handler';
import { parseApiError } from '../../../../../../core/utils/parse-api-error';
import { formatStockWarningSummary } from '../../../../../../core/utils/stock-shortage.util';
import {
  KitchenTicketPrintService,
  kitchenPrintFailureText,
} from '../../../restaurant-ops/kds/services/kitchen-ticket-print.service';
import {
  ItemCancellationType,
  ItemChangesDto,
  ItemChangesPreview,
  ItemChangesPreviewLine,
  ItemChangesTotals,
  ItemChangesApplyResult,
  Order,
  OrderItem,
} from '../../interfaces/order.interface';
import { StoreOrdersService } from '../../services/store-orders.service';
import { ProductsService } from '../../../products/services/products.service';
import {
  Product,
  ProductState,
  ProductVariant,
} from '../../../products/interfaces/product.interface';
import { AppImageDirective } from '../../../../../../shared/directives/app-image.directive';

/** Línea del borrador local. `existing` es la fila persistida (null si es nueva). */
export interface OrderItemDraftLine {
  key: string;
  existing: OrderItem | null;
  product_id: number | null;
  product_variant_id: number | null;
  product_name: string;
  variant_sku: string | null;
  variant_label: string;
  /** Miniatura: imagen de la variante o, si no tiene, la del producto. */
  image_url: string | null;
  /** Precio unitario mostrado (existente: final con impuesto; nueva: base sin impuesto). */
  display_price: number;
  /** Precio base de una línea nueva. */
  base_price: number;
  quantity: number;
  /** Cantidad persistida (solo líneas existentes). */
  original_quantity: number;
  /** Producto por peso: la cantidad no se edita, solo se quita. */
  weighted: boolean;
  /** Línea existente marcada para quitar (se cancela al guardar). */
  removed: boolean;
  /** Ya se entregó al cliente: no se puede quitar ni bajar. */
  delivered: boolean;
  /** Ya está en cocina: no se reduce; quitar cancela su comanda. */
  in_kitchen: boolean;
  kitchen_ticket_number: number | null;
  kitchen_status_label: string;
  /** Línea nueva creada con "+" sobre una línea que ya estaba en cocina/entregada. */
  from_locked: boolean;
  /** Nota de la línea, tal como la escribe la persona. */
  note: string;
  original_note: string;
  /** Se empaca para llevar. */
  takeaway: boolean;
  original_takeaway: boolean;
}

export interface ChipView {
  icon: IconName;
  text: string;
}

export interface TotalsRow {
  label: string;
  before: number;
  after: number;
  changed: boolean;
  strong: boolean;
}

const KDS_STATUS_ES: Record<string, string> = {
  pending: 'pendiente',
  in_preparation: 'en preparación',
  ready: 'lista',
  delivered: 'entregada',
  cancelled: 'cancelada',
  expired: 'vencida',
};

const PREVIEW_DEBOUNCE_MS = 400;
export const VERSION_CONFLICT_CODE = 'ORD_EDIT_INVALID_STATE_001';
export const VERSION_CONFLICT_MESSAGE =
  'La orden cambió mientras editabas. Se recargó su estado actual; vuelve a aplicar tus cambios.';
export const UNKNOWN_OUTCOME_MESSAGE =
  'No pudimos confirmar si se guardó. Recargamos la orden para que veas su estado real.';
export const RELOAD_FAILED_MESSAGE =
  'No pudimos recargar la orden. Cierra esta ventana y vuelve a abrir el detalle antes de reintentar.';

/** Productos por lote, con o sin texto; «Ver más» trae el siguiente. */
const RESULTS_PAGE_SIZE = 20;
const SEARCH_DEBOUNCE_MS = 300;

const round2 = (value: number): number => Math.round((Number(value) + Number.EPSILON) * 100) / 100;

/** Precio base (sin impuesto) efectivo de un producto/variante. */
export function resolveBaseUnitPrice(product: Product, variant?: ProductVariant | null): number {
  if (variant) {
    if (variant.is_on_sale && Number(variant.sale_price) > 0) return Number(variant.sale_price);
    if (Number(variant.price_override) > 0) return Number(variant.price_override);
  }
  if (product.is_on_sale && Number(product.sale_price) > 0) return Number(product.sale_price);
  return Number(product.base_price) || 0;
}

function variantLabelOf(raw: unknown): string {
  if (raw == null || raw === '') return '';
  let value: unknown = raw;
  if (typeof raw === 'string') {
    try {
      value = JSON.parse(raw);
    } catch {
      return raw;
    }
  }
  if (value && typeof value === 'object') {
    return Object.values(value as Record<string, unknown>)
      .filter((v) => v != null && v !== '')
      .join(' / ');
  }
  return String(value);
}

/**
 * QUI-650 — edición de productos de la orden en el mismo detalle (sin ir al POS).
 * Trabaja por DIFERENCIAS: solo viajan las líneas tocadas
 * (`POST .../flow/items/changes[/preview]`); el preview explica las
 * consecuencias (cocina, stock, totales) antes de guardar.
 */
@Component({
  selector: 'app-order-items-edit-modal',
  standalone: true,
  imports: [
    AppImageDirective,
    FormsModule,
    ModalComponent,
    ButtonComponent,
    IconComponent,
    InputsearchComponent,
    CurrencyPipe,
    ReasonChipsComponent,
  ],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './order-items-edit-modal.component.html',
})
export class OrderItemsEditModalComponent {
  private readonly ordersService = inject(StoreOrdersService);
  private readonly productsService = inject(ProductsService);
  private readonly toastService = inject(ToastService);
  private readonly kitchenTicketPrint = inject(KitchenTicketPrintService);

  readonly isOpen = model<boolean>(false);
  readonly order = input.required<Order>();
  /** QUI-1512 — «Para llevar» solo tiene sentido en un restaurante. */
  readonly restaurant = input(false);
  readonly saved = output<Order>();
  /** La orden se recargó (o no se pudo recargar: `null`) y la página debería refrescarse. */
  readonly orderReloaded = output<Order | null>();

  readonly draft = signal<OrderItemDraftLine[]>([]);
  readonly saving = signal(false);
  readonly searchTerm = signal('');
  readonly searching = signal(false);
  readonly searchResults = signal<Product[]>([]);
  readonly loadingMore = signal(false);
  /** Lo último que llegó: de ahí sigue «Ver más». */
  private readonly loadedPage = signal({ term: '', page: 1, hasMore: false });
  readonly hasMoreResults = computed(
    () => this.loadedPage().hasMore && this.loadedPage().term === this.searchTerm().trim(),
  );
  readonly expandedProductId = signal<number | null>(null);
  readonly reason = signal('');
  readonly itemNoteMaxLength = 200;
  readonly orderNoteMaxLength = 500;
  /** Nota general de la orden en edición. */
  readonly orderNote = signal('');
  readonly cancellationTypes = signal<Record<number, ItemCancellationType>>({});
  readonly conflictMessage = signal<string | null>(null);
  /** Tras un resultado desconocido y una recarga fallida no se permite reintentar (evita duplicar líneas). */
  readonly reloadFailed = signal(false);
  /** Recargando la orden tras un error de apply: no se editan ni se cierra para no perder cambios. */
  readonly reloading = signal(false);
  /** Guardando o recargando: la edición queda deshabilitada. */
  readonly busy = computed(() => this.saving() || this.reloading());
  /** Orden fresca traída tras un conflicto; solo vale mientras el input `order` sea el mismo. */
  private readonly reloaded = signal<{ base: Order; order: Order } | null>(null);
  private readonly currentOrder = computed(() => {
    const base = this.order();
    const r = this.reloaded();
    return r && r.base === base ? r.order : base;
  });
  private readonly previewResult = signal<{
    key: string;
    preview: ItemChangesPreview | null;
    error: string | null;
  } | null>(null);

  private readonly search$ = new Subject<{ term: string; page: number }>();
  private readonly refreshPreview$ = new Subject<void>();
  private newKeySeq = 0;

  /** La que había al abrir: si la orden se refresca detrás, no cuenta como cambio. */
  private readonly originalOrderNote = signal('');
  /** Una orden sin ítems activos sigue en otra: su nota no se cambia desde aquí. */
  readonly canEditOrderNote = computed(() => !isEmptiedOrder(this.currentOrder()));

  /** Líneas anuladas: solo lectura, no bloquean el guardado. */
  readonly cancelledLines = computed(() =>
    (this.currentOrder().order_items ?? []).filter((i) => !!i.cancelled_at),
  );
  readonly activeDraft = computed(() => this.draft().filter((l) => !l.removed));
  readonly isEmpty = computed(() => this.activeDraft().length === 0);

  /** Llave `add:<i>` de cada línea nueva, por su key local. */
  private readonly addKeys = computed(() => {
    const map = new Map<string, string>();
    this.draft()
      .filter((l) => !l.existing)
      .forEach((l, i) => map.set(l.key, `add:${i}`));
    return map;
  });

  /** Change-set: solo diferencias. Las líneas no tocadas no viajan. */
  readonly changeSet = computed<ItemChangesDto>(() => {
    const lines = this.draft();
    const types = this.cancellationTypes();
    const update = lines
      .filter(
        (l) =>
          l.existing &&
          !l.removed &&
          !l.weighted &&
          !l.in_kitchen &&
          !l.delivered &&
          l.quantity !== l.original_quantity,
      )
      .map((l) => ({ order_item_id: l.existing!.id, quantity: l.quantity }));
    const remove = lines
      .filter((l) => l.existing && l.removed)
      .map((l) => {
        const type = types[l.existing!.id];
        return type
          ? { order_item_id: l.existing!.id, cancellation_type: type }
          : { order_item_id: l.existing!.id };
      });
    const add = lines
      .filter((l) => !l.existing)
      .map((l) => ({
        product_id: l.product_id as number,
        ...(l.product_variant_id != null ? { product_variant_id: l.product_variant_id } : {}),
        quantity: l.quantity,
        ...(l.note.trim() ? { notes: l.note.trim() } : {}),
        ...(l.takeaway ? { is_takeaway: true } : {}),
      }));
    const details = lines
      .filter((l) => l.existing && !l.removed)
      .map((l) => ({
        order_item_id: l.existing!.id,
        ...(l.note.trim() !== l.original_note ? { notes: l.note.trim() || null } : {}),
        ...(l.takeaway !== l.original_takeaway ? { is_takeaway: l.takeaway } : {}),
      }))
      .filter((d) => 'notes' in d || 'is_takeaway' in d);
    const orderNote = this.orderNote().trim();
    const dto: ItemChangesDto = {};
    if (add.length) dto.add = add;
    if (update.length) dto.update = update;
    if (remove.length) dto.remove = remove;
    if (details.length) dto.details = details;
    if (this.canEditOrderNote() && orderNote !== this.originalOrderNote()) {
      dto.order_notes = orderNote || null;
    }
    return dto;
  });
  private readonly changeKey = computed(() => JSON.stringify(this.changeSet()));
  readonly hasChanges = computed(() => {
    const c = this.changeSet();
    return !!(
      c.add?.length ||
      c.update?.length ||
      c.remove?.length ||
      c.details?.length ||
      c.order_notes !== undefined
    );
  });
  readonly hasRemovals = computed(() => !!this.changeSet().remove?.length);

  // ── Preview ─────────────────────────────────────────────────────────────
  readonly preview = computed(() => this.previewResult()?.preview ?? null);
  private readonly previewIsCurrent = computed(
    () => this.previewResult()?.key === this.changeKey(),
  );
  /** Hay cambios cuyo preview aún no llega (debounce o request en vuelo). */
  readonly previewPending = computed(
    () => this.hasChanges() && !this.previewIsCurrent(),
  );
  readonly previewError = computed(() =>
    this.previewIsCurrent() ? (this.previewResult()?.error ?? null) : null,
  );
  private readonly previewByKey = computed(() => {
    const map = new Map<string, ItemChangesPreviewLine>();
    for (const l of this.preview()?.lines ?? []) map.set(l.key, l);
    return map;
  });
  readonly totalsRows = computed<TotalsRow[]>(() => {
    const t = this.preview()?.totals;
    if (!t) return [];
    const defs: Array<[string, keyof ItemChangesTotals, boolean]> = [
      ['Subtotal', 'subtotal', false],
      ['Descuento', 'discount', false],
      ['Impuesto', 'tax', false],
      ['Propina', 'tip', false],
      ['Envío', 'shipping', false],
      ['Total', 'grand_total', true],
    ];
    return defs
      .map(([label, k, strong]) => {
        const before = Number(t.before?.[k]) || 0;
        const after = Number(t.after?.[k]) || 0;
        return { label, before, after, changed: round2(before) !== round2(after), strong };
      })
      .filter((r) => r.strong || r.label === 'Subtotal' || r.before !== 0 || r.after !== 0);
  });

  // ── Validaciones de guardado ────────────────────────────────────────────
  readonly reasonValid = computed(
    () =>
      !this.hasRemovals() ||
      (this.reason().trim().length >= 3 && !reasonNeedsDetail(this.reason())),
  );
  readonly reasonHint = computed(() =>
    reasonNeedsDetail(this.reason())
      ? OTHER_REASON_HINT
      : 'Elige o escribe un motivo de al menos 3 caracteres',
  );

  pickReason(reason: string): void {
    this.reason.set(applyReason(this.reason(), reason, CANCEL_REASON_PRESETS));
  }

  /** Líneas quitadas que exigen elegir qué hacer con los insumos y no lo tienen. */
  readonly missingCancellationType = computed(() => {
    const types = this.cancellationTypes();
    return this.draft().some((l) => {
      if (!l.existing || !l.removed) return false;
      const pl = this.previewByKey().get(`existing:${l.existing.id}`);
      return !!pl?.requires_cancellation_type && !types[l.existing.id];
    });
  });
  readonly canSave = computed(
    () =>
      this.hasChanges() &&
      !this.isEmpty() &&
      !this.busy() &&
      !this.reloadFailed() &&
      !this.previewPending() &&
      !this.previewError() &&
      this.preview()?.can_apply === true &&
      this.reasonValid() &&
      !this.missingCancellationType(),
  );

  /** Resumen de una línea bajo el botón Guardar. */
  readonly summaryParts = computed(() => {
    const p = this.preview();
    if (!p || this.previewPending()) return null;
    const cancelled = p.lines.filter((l) => l.kitchen_effect === 'cancel_ticket_item').length;
    const fired = p.lines
      .filter((l) => l.kitchen_effect === 'fire')
      .reduce((sum, l) => sum + (l.quantity_after - (l.quantity_before ?? 0)), 0);
    const texts: string[] = [];
    if (cancelled > 0) texts.push(`Se ${cancelled === 1 ? 'cancelará 1 comanda' : `cancelarán ${cancelled} comandas`}`);
    if (fired > 0) texts.push(`${fired} ${fired === 1 ? 'plato irá' : 'platos irán'} a cocina`);
    return {
      texts,
      before: Number(p.totals?.before?.grand_total) || 0,
      after: Number(p.totals?.after?.grand_total) || 0,
    };
  });

  constructor() {
    effect(() => {
      if (this.isOpen()) {
        untracked(() => this.resetDraft());
      }
    });

    // Mismo motor y filtros que el POS (`buildProductFilters`), con o sin
    // texto de menor a mayor precio (QUI-1535). Solo vendibles: nunca insumos
    // puros.
    this.search$
      .pipe(
        debounceTime(SEARCH_DEBOUNCE_MS),
        tap(({ page }) => {
          this.searching.set(page === 1);
          this.loadingMore.set(page > 1);
        }),
        switchMap(({ term, page }) =>
          this.productsService
            .getProducts({
              state: ProductState.ACTIVE,
              include_variants: true,
              is_sellable: true,
              sort_by: 'price_asc',
              page,
              limit: RESULTS_PAGE_SIZE,
              ...(term ? { search: term } : {}),
            })
            .pipe(
              map((response) => ({ term, page, response })),
              catchError(() => of({ term, page, response: null })),
            ),
        ),
        takeUntilDestroyed(),
      )
      .subscribe(({ term, page, response }) => {
        this.searching.set(false);
        this.loadingMore.set(false);
        if (!response) {
          if (page > 1) this.toastService.error('No se pudieron cargar más productos. Intenta de nuevo.');
          return;
        }
        const found = response.data ?? [];
        this.searchResults.update((shown) => {
          if (page === 1) return found;
          const ids = new Set(shown.map((product) => product.id));
          return [...shown, ...found.filter((product) => !ids.has(product.id))];
        });
        this.loadedPage.set({
          term,
          page,
          hasMore: page < (response.pagination?.totalPages ?? 1),
        });
      });

    // Preview dinámico: debounce ante cambios, switchMap cancela el request anterior.
    merge(
      toObservable(this.changeKey).pipe(debounceTime(PREVIEW_DEBOUNCE_MS)),
      this.refreshPreview$.pipe(map(() => untracked(() => this.changeKey()))),
    )
      .pipe(
        switchMap((key) => {
          if (!untracked(() => this.hasChanges())) {
            return of({ key, preview: null, error: null });
          }
          const dto = untracked(() => this.changeSet());
          return this.ordersService.previewItemChanges(untracked(() => this.currentOrder().id), dto).pipe(
            map((preview) => ({ key, preview, error: null as string | null })),
            catchError((err) =>
              of({ key, preview: null, error: extractApiErrorMessage(err) as string | null }),
            ),
          );
        }),
        takeUntilDestroyed(),
      )
      .subscribe((result) => {
        // Descarta resultados de una llave que ya no es la actual.
        if (result.key === untracked(() => this.changeKey())) this.previewResult.set(result);
      });
  }

  // ── Borrador ────────────────────────────────────────────────────────────

  private resetDraft(): void {
    // QUI-1311 — sin ítems activos se empieza de cero: lo reembolsado no vuelve.
    const order = this.currentOrder();
    const items = isEmptiedOrder(order)
      ? []
      : (order.order_items ?? []).filter((i) => !i.cancelled_at);
    this.draft.set(items.map((item) => this.fromExisting(item)));
    this.reason.set('');
    const orderNote = (order.notes ?? '').trim();
    this.originalOrderNote.set(orderNote);
    this.orderNote.set(orderNote);
    this.cancellationTypes.set({});
    this.conflictMessage.set(null);
    this.reloadFailed.set(false);
    this.previewResult.set(null);
    this.searchTerm.set('');
    this.searchResults.set([]);
    this.expandedProductId.set(null);
    this.saving.set(false);
    this.loadedPage.set({ term: '', page: 1, hasMore: false });
    this.search$.next({ term: '', page: 1 });
  }

  private fromExisting(item: OrderItem): OrderItemDraftLine {
    const raw = item as OrderItem & { weight?: number | string | null };
    // Las filas KDS vienen ordenadas desc: la vigente es la primera.
    const last = item.kitchen_ticket_items?.[0];
    // QUI-761 — `expired` is terminal (off the board), not live in the kitchen.
    const liveKds =
      !!last && last.status !== 'delivered' && last.status !== 'cancelled' && last.status !== 'expired';
    const inKitchen = item.inventory_consumed_at_fire === true || liveKds;
    const quantity = Number(item.quantity) || 1;
    // La reserva guardada en la nota la conserva el servidor (QUI-1152).
    const note = (bookingNoteText(item.notes) ?? '').trim();
    const takeaway = item.is_takeaway === true;
    return {
      key: `e-${item.id}`,
      existing: item,
      product_id: item.product_id ?? null,
      product_variant_id: item.product_variant_id ?? null,
      product_name: item.product_name,
      variant_sku: item.variant_sku ?? null,
      variant_label: variantLabelOf(item.variant_attributes),
      image_url: item.variant_image_url || item.products?.image_url || null,
      display_price: Number(item.final_unit_price ?? item.unit_price) || 0,
      base_price: Number(item.unit_price) || 0,
      quantity,
      original_quantity: quantity,
      weighted: Number(raw.weight) > 0,
      removed: false,
      delivered: !!item.delivered_at,
      in_kitchen: inKitchen,
      kitchen_ticket_number: last?.kitchen_ticket?.daily_number ?? null,
      kitchen_status_label: last ? (KDS_STATUS_ES[last.status] ?? last.status) : 'enviado',
      from_locked: false,
      note,
      original_note: note,
      takeaway,
      original_takeaway: takeaway,
    };
  }

  /** La línea no admite cambiar su cantidad en sitio (cocina o entregada). */
  isLocked(line: OrderItemDraftLine): boolean {
    return !!line.existing && (line.in_kitchen || line.delivered);
  }

  increment(line: OrderItemDraftLine): void {
    if (line.removed) return;
    if (this.isLocked(line)) {
      // No se toca la línea existente: se crea/incrementa una nueva del mismo producto.
      this.addToNewLine(line);
      return;
    }
    this.patchLine(line.key, line.quantity + 1);
  }

  decrement(line: OrderItemDraftLine): void {
    if (line.removed || this.isLocked(line)) return;
    if (line.quantity > 1) this.patchLine(line.key, line.quantity - 1);
  }

  remove(line: OrderItemDraftLine): void {
    if (!line.existing) {
      this.draft.update((lines) => lines.filter((l) => l.key !== line.key));
      return;
    }
    if (line.delivered) return;
    this.draft.update((lines) => lines.map((l) => (l.key === line.key ? { ...l, removed: true } : l)));
  }

  restore(line: OrderItemDraftLine): void {
    this.draft.update((lines) => lines.map((l) => (l.key === line.key ? { ...l, removed: false } : l)));
    if (line.existing) {
      this.cancellationTypes.update((t) => {
        const { [line.existing!.id]: _drop, ...rest } = t;
        return rest;
      });
    }
  }

  /**
   * Línea nueva a la que se suma otra unidad del mismo producto. Una que ya tiene
   * nota o «Para llevar» no sirve: la unidad agregada heredaría lo que nadie pidió.
   */
  private plainNewLine(
    productId: number | null,
    variantId: number | null,
  ): OrderItemDraftLine | undefined {
    return this.draft().find(
      (l) =>
        !l.existing &&
        l.product_id === productId &&
        l.product_variant_id === variantId &&
        !l.note.trim() &&
        !l.takeaway,
    );
  }

  private addToNewLine(source: OrderItemDraftLine): void {
    const same = this.plainNewLine(source.product_id, source.product_variant_id);
    if (same) {
      this.patchLine(same.key, same.quantity + 1);
      return;
    }
    const line: OrderItemDraftLine = {
      ...source,
      key: `n-${++this.newKeySeq}`,
      existing: null,
      quantity: 1,
      original_quantity: 0,
      weighted: false,
      removed: false,
      delivered: false,
      in_kitchen: false,
      kitchen_ticket_number: null,
      kitchen_status_label: '',
      from_locked: true,
      note: '',
      original_note: '',
      takeaway: false,
      original_takeaway: false,
    };
    this.draft.update((lines) => [...lines, line]);
  }

  private patchLine(key: string, quantity: number): void {
    this.draft.update((lines) => lines.map((l) => (l.key === key ? { ...l, quantity } : l)));
  }

  setNote(line: OrderItemDraftLine, note: string): void {
    this.draft.update((lines) => lines.map((l) => (l.key === line.key ? { ...l, note } : l)));
  }

  toggleTakeaway(line: OrderItemDraftLine): void {
    this.draft.update((lines) =>
      lines.map((l) => (l.key === line.key ? { ...l, takeaway: !l.takeaway } : l)),
    );
  }

  setCancellationType(line: OrderItemDraftLine, type: ItemCancellationType): void {
    if (!line.existing) return;
    const id = line.existing.id;
    this.cancellationTypes.update((t) => ({ ...t, [id]: type }));
  }

  // ── Búsqueda / agregar ──────────────────────────────────────────────────

  onSearchInput(term: string): void {
    this.searchTerm.set(term);
    this.expandedProductId.set(null);
    this.search$.next({ term: (term ?? '').trim(), page: 1 });
  }

  loadMoreResults(): void {
    if (!this.hasMoreResults() || this.loadingMore()) return;
    const { term, page } = this.loadedPage();
    this.search$.next({ term, page: page + 1 });
  }

  hasVariants(product: Product): boolean {
    return (product.product_variants?.length ?? 0) > 0;
  }

  isSellable(product: Product): boolean {
    return product.is_sellable !== false;
  }

  onProductClick(product: Product): void {
    if (!this.isSellable(product)) return;
    if (this.hasVariants(product)) {
      this.expandedProductId.update((id) => (id === product.id ? null : product.id));
      return;
    }
    this.addProduct(product, null);
  }

  /**
   * Precio de venta del resultado, con impuesto y promoción vigente: el mismo
   * por el que viene ordenada la lista (QUI-1535). Con variantes, la fila del
   * producto lleva el de la más barata.
   */
  priceOf(product: Product, variant: ProductVariant | null = null): number {
    if (!variant && product.variants_price) return product.variants_price.price;
    const price = this.finalUnitPrice(product, variant, resolveBaseUnitPrice(product, variant));
    const promo = product.active_promotion;
    if (!promo || promo.is_quantity_tiered) return price;
    if (!variant) return Math.min(price, Number(promo.promotional_price));
    const off =
      promo.type === 'percentage'
        ? (price * (Number(promo.discount_percentage) || 0)) / 100
        : Number(promo.discount_amount) || 0;
    const cap = Number(promo.max_discount_amount) || Infinity;
    return round2(Math.max(0, price - Math.min(off, cap)));
  }

  /**
   * Precio de la línea nueva: con promoción solo si es un porcentaje simple,
   * que vale igual con cualquier cantidad. Un monto fijo, un tope o una compra
   * mínima dependen del total, y ese lo calcula el servidor.
   */
  private linePrice(product: Product, variant: ProductVariant | null, basePrice: number): number {
    const promo = product.active_promotion;
    const plainPercentage =
      promo?.type === 'percentage' && !promo.max_discount_amount && !promo.min_purchase_amount;
    return plainPercentage
      ? this.priceOf(product, variant)
      : this.finalUnitPrice(product, variant, basePrice);
  }

  variantName(variant: ProductVariant): string {
    return variant.name || variantLabelOf(variant.attributes) || variant.sku;
  }

  /**
   * Precio unitario CON impuesto (como `final_unit_price` de las líneas existentes).
   * Producto simple: `final_price`. Variante: su precio final si el payload lo trae; si no,
   * se aplica al precio base de la variante el factor de impuesto del producto
   * (`final_price / precio base efectivo`). Solo visual: los totales vienen del backend.
   */
  private finalUnitPrice(product: Product, variant: ProductVariant | null, basePrice: number): number {
    const productFinal = Number(product.final_price) || 0;
    if (!variant) return productFinal > 0 ? productFinal : basePrice;
    const variantFinal = Number((variant as ProductVariant & { final_price?: number }).final_price) || 0;
    if (variantFinal > 0) return variantFinal;
    const productBase = resolveBaseUnitPrice(product, null);
    if (productFinal > 0 && productBase > 0) return round2(basePrice * (productFinal / productBase));
    return basePrice;
  }

  addProduct(product: Product, variant: ProductVariant | null): void {
    if (!this.isSellable(product)) return;
    if (this.hasVariants(product) && !variant) return;

    const variantId = variant?.id ?? null;
    const same = this.plainNewLine(product.id, variantId);
    if (same) {
      this.patchLine(same.key, same.quantity + 1);
      return;
    }
    const price = resolveBaseUnitPrice(product, variant);
    const line: OrderItemDraftLine = {
      key: `n-${++this.newKeySeq}`,
      existing: null,
      product_id: product.id,
      product_variant_id: variantId,
      product_name: product.name,
      variant_sku: variant?.sku ?? null,
      variant_label: variant ? this.variantName(variant) : '',
      image_url: variant?.image_url || product.image_url || null,
      display_price: this.linePrice(product, variant, price),
      base_price: price,
      quantity: 1,
      original_quantity: 0,
      weighted: false,
      removed: false,
      delivered: false,
      in_kitchen: false,
      kitchen_ticket_number: null,
      kitchen_status_label: '',
      from_locked: false,
      note: '',
      original_note: '',
      takeaway: false,
      original_takeaway: false,
    };
    this.draft.update((lines) => [...lines, line]);
  }

  // ── Preview por línea (para el template) ────────────────────────────────

  previewFor(line: OrderItemDraftLine): ItemChangesPreviewLine | null {
    const key = line.existing ? `existing:${line.existing.id}` : this.addKeys().get(line.key);
    return (key && this.previewByKey().get(key)) || null;
  }

  /** Línea no tocada cuyo descuento se recalcula por promoción o cupón (solo informativo). */
  repriceChip(pl: ItemChangesPreviewLine): ChipView | null {
    return pl.action === 'reprice' ? { icon: 'refresh-cw', text: 'Descuento recalculado' } : null;
  }

  kitchenChip(pl: ItemChangesPreviewLine): ChipView | null {
    if (pl.kitchen_effect === 'fire') return { icon: 'chef-hat', text: 'Irá a cocina al guardar' };
    if (pl.kitchen_effect === 'cancel_ticket_item') {
      return {
        icon: 'ban',
        text: pl.kitchen_ticket_number
          ? `Se cancelará la comanda #${pl.kitchen_ticket_number}`
          : 'Se cancelará su comanda',
      };
    }
    return null;
  }

  stockChip(pl: ItemChangesPreviewLine): ChipView | null {
    switch (pl.stock_effect) {
      case 'reserve':
        return { icon: 'package', text: 'Se reservará stock' };
      case 'release':
        return { icon: 'package', text: 'Se liberará la reserva de stock' };
      case 'ingredients_reused':
        return { icon: 'package', text: 'Los insumos se reutilizan' };
      case 'ingredients_wasted':
        return { icon: 'package', text: 'Los insumos se desechan' };
      case 'ingredients_consumed':
        return { icon: 'package', text: 'Se descontarán los insumos' };
      default:
        return null;
    }
  }

  // ── Acciones ────────────────────────────────────────────────────────────

  save(): void {
    if (!this.canSave()) return;
    const order = this.currentOrder();
    const preview = this.preview()!;
    const dto: ItemChangesDto = {
      ...this.changeSet(),
      expected_version: preview.version,
      ...(this.hasRemovals() ? { reason: this.reason().trim() } : {}),
    };
    this.saving.set(true);
    this.conflictMessage.set(null);
    this.ordersService.applyItemChanges(order.id, dto).subscribe({
      next: (result) => {
        if (result?.reload_required) {
          this.finishSavedWithReload(result.new_order?.id ?? order.id, result);
          return;
        }
        this.saving.set(false);
        if (!result?.order) {
          this.toastService.error('No se pudo confirmar el guardado de los cambios');
          return;
        }
        if (result.already_continued) {
          // Doble guardado: la orden nueva ya existía y no se agregó nada más.
          this.toastService.info(
            `Esta orden ya continúa en la orden ${result.order.order_number}. Revisa allí los productos.`,
          );
        } else {
          this.toastService.success(this.savedMessage(result));
        }
        this.afterKitchenEffects(result);
        this.saved.emit(result.order);
        this.isOpen.set(false);
      },
      error: (err) => {
        this.saving.set(false);
        const code = (err as { errorCode?: string | null })?.errorCode ?? parseApiError(err).errorCode;
        if (code === VERSION_CONFLICT_CODE) {
          this.reloadOrder(VERSION_CONFLICT_MESSAGE);
          return;
        }
        if (this.isUnknownOutcome(err)) {
          // Sin respuesta o 5xx: pudo haber hecho commit. Se reconstruye desde la orden real.
          this.reloadOrder(UNKNOWN_OUTCOME_MESSAGE);
          return;
        }
        // Error de validación (4xx): se conserva el borrador y se relanza el preview.
        this.toastService.error(extractApiErrorMessage(err));
        this.previewResult.set(null);
        this.refreshPreview$.next();
      },
    });
  }

  /**
   * El backend hizo commit pero no pudo releer la orden (`reload_required`): es un guardado
   * exitoso. Se imprime, se avisa y se recarga la orden por separado.
   */
  private finishSavedWithReload(orderId: number, result: ItemChangesApplyResult): void {
    this.toastService.success(this.savedMessage(result));
    this.afterKitchenEffects(result);
    this.ordersService.getOrderById(String(orderId)).subscribe({
      next: (fresh) => {
        this.saving.set(false);
        this.saved.emit(fresh);
        this.isOpen.set(false);
      },
      error: () => {
        this.saving.set(false);
        this.toastService.warning(
          'Se guardó, pero no pudimos recargar la orden; actualiza la página',
        );
        this.orderReloaded.emit(null);
        this.isOpen.set(false);
      },
    });
  }

  private savedMessage(result: ItemChangesApplyResult): string {
    return result.new_order
      ? `Se creó la orden ${result.new_order.order_number} con los productos nuevos`
      : 'Productos de la orden actualizados';
  }

  /** Comanda en papel y avisos de stock tras un apply exitoso (mismo trato que un fire manual). */
  private afterKitchenEffects(result: ItemChangesApplyResult): void {
    const ticketIds = result.kitchen?.kitchen_ticket_ids ?? [];
    if (ticketIds.length > 0) {
      let printFailureReported = false;
      // No-op en cocina virtual; en física imprime la comanda. Una falla es solo un aviso.
      this.kitchenTicketPrint.printAfterFire(ticketIds, (_ticketId, error) => {
        if (printFailureReported) return;
        printFailureReported = true;
        this.toastService.warning(
          kitchenPrintFailureText(
            error,
            'Los cambios se guardaron, pero no se pudo imprimir la comanda. Imprímela desde el detalle de la orden.',
          ),
        );
      }, result.new_order?.id ?? result.order?.id ?? this.currentOrder().id);
    }
    const corrections = result.kitchen?.correction_document_ids;
    if (corrections?.length) this.kitchenTicketPrint.printCorrection(corrections);
    const warnings = result.kitchen?.stock_warnings?.length
      ? result.kitchen.stock_warnings
      : (result.stock_warnings ?? []);
    if (warnings.length) {
      this.toastService.warning(formatStockWarningSummary(warnings));
    }
  }

  /** Status 0 (red) o 5xx: el resultado del guardado es desconocido. */
  private isUnknownOutcome(err: unknown): boolean {
    const raw = (err as { cause?: { status?: unknown }; status?: unknown }) ?? {};
    const status = typeof raw.cause?.status === 'number' ? raw.cause.status : raw.status;
    return typeof status === 'number' && (status === 0 || status >= 500);
  }

  /** Recarga la orden y reconstruye el borrador desde su estado real. */
  private reloadOrder(message: string): void {
    const base = this.order();
    const orderId = this.currentOrder().id;
    this.reloading.set(true);
    this.ordersService.getOrderById(String(orderId)).subscribe({
      next: (fresh) => {
        this.reloading.set(false);
        this.reloaded.set({ base, order: fresh });
        this.resetDraft();
        this.conflictMessage.set(message);
        this.toastService.error(message);
        this.orderReloaded.emit(fresh);
      },
      error: () => {
        this.reloading.set(false);
        this.reloadFailed.set(true);
        this.conflictMessage.set(RELOAD_FAILED_MESSAGE);
        this.toastService.error(RELOAD_FAILED_MESSAGE);
        // Que el padre recargue su detalle: el guardado pudo haber hecho commit.
        this.orderReloaded.emit(null);
      },
    });
  }

  /** `app-modal` consulta esto en la X y en Escape: mientras guarda no se puede cerrar. */
  readonly canCloseModal = (): boolean => !this.saving() && !this.reloading();

  close(): void {
    if (this.busy()) return;
    this.dismiss();
  }

  /** Cambio de visibilidad desde `app-modal` (X / Escape). */
  onOpenChange(open: boolean): void {
    if (open) {
      this.isOpen.set(true);
      return;
    }
    this.dismiss();
  }

  private dismiss(): void {
    // Si la recarga falló, el detalle puede estar desactualizado: que el padre lo refresque.
    if (this.reloadFailed()) this.orderReloaded.emit(null);
    this.isOpen.set(false);
  }
}
