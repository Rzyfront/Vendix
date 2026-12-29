import {
  Component,
  ChangeDetectionStrategy,
  computed,
  DestroyRef,
  effect,
  input,
  output,
  signal,
  inject,
} from '@angular/core';
import { CommonModule } from '@angular/common';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { ButtonComponent } from '../../../../../../../shared/components/button/button.component';
import { IconComponent } from '../../../../../../../shared/components/icon/icon.component';
import { BadgeComponent, type BadgeVariant } from '../../../../../../../shared/components/badge/badge.component';
import { kitchenStatusVariant } from '../../../../../../../shared/utils/status-tone.util';
import { ToastService } from '../../../../../../../shared/components/toast/toast.service';
import { ModalComponent } from '../../../../../../../shared/components/modal/modal.component';
import { TableNotePillComponent } from '../../../../../../../shared/components/table-note-pill/table-note-pill.component';
import {
  itemHasActiveRecipe,
  itemInactiveRecipeId,
  KitchenTicket,
  KitchenTicketAddon,
  KitchenTicketItem,
} from '../../interfaces';
import { KitchenTicketsService } from '../../services/kitchen-tickets.service';
import { RecipesService } from '../../../recipes/services/recipes.service';
import { Recipe } from '../../../recipes/interfaces';
import {
  AddonRecipeScale,
  addonRecipeScale,
  formatAddonQuantity,
  scaleRecipeComponentQty,
} from '../../utils/kds-addon.util';
import {
  byDeliveryTurn,
  canStationDeliver,
  canToggleDish,
  ACTION_BUTTON_CLASSES,
  DELIVERY_BUTTON_CLASSES,
  deliveryTurn,
  dishProgress,
  isDeliveryOnlyTicket,
  isDishDone,
} from '../../utils/kds-item-progress.util';
import { closedTimes, formatDuration } from '../../utils/kds-ticket-times.util';
import { KdsElapsedComponent } from '../kds-elapsed/kds-elapsed.component';
import { AuthFacade } from '../../../../../../../core/store/auth/auth.facade';
import {
  ProductProfileModalComponent,
  ProductProfileProduct,
  ProductProfileRecipe,
} from '../../../../../../../shared/components/product-profile/index';
import { AppImageDirective } from '../../../../../../../shared/directives/app-image.directive';

interface RecipeLoadState {
  status: 'idle' | 'loading' | 'ok' | 'missing' | 'error';
  recipe?: Recipe;
  errorCode?: string;
}

/**
 * KdsTicketDetailModal (Restaurant Suite — Fase K Gap 4)
 *
 * Opens on click of a KDS card and shows:
 *  - the order header (number, table, status, fired_at, elapsed).
 *  - the ticket items with their quantities, names, notes, and
 *    preparation time.
 *  - the active recipe for each item (via `RecipesService.getByProduct`),
 *    with graceful degradation to "Receta no disponible" on 403/404
 *    (we never block the modal on a missing recipe).
 *  - replica of the KDS board actions (Start / Ready / Deliver /
 *    Cancel) that re-emit to the parent handlers so the SSE stream
 *    keeps the source of truth consistent.
 *
 * The modal is "live": it consumes the SAME `ticket` input as the
 * card, so any SSE event on the board updates the modal in real
 * time (the parent's `selectedTicket()` is a `computed` over
 * `tickets()` by id).
 */
@Component({
  selector: 'app-kds-ticket-detail-modal',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    AppImageDirective,
    CommonModule,
    ModalComponent,
    ButtonComponent,
    IconComponent,
    BadgeComponent,
    ProductProfileModalComponent,
    TableNotePillComponent,
    KdsElapsedComponent,
  ],
  templateUrl: './kds-ticket-detail-modal.component.html',
  styleUrl: './kds-ticket-detail-modal.component.scss',
})
export class KdsTicketDetailModalComponent {
  readonly isOpen = input<boolean>(false);
  readonly ticket = input<KitchenTicket | null>(null);
  readonly isMutating = input<boolean>(false);
  /** QUI-1327 — platos con una marca en vuelo: solo se bloquea ese plato. */
  readonly mutatingItemIds = input<ReadonlySet<number>>(new Set<number>());
  /** Líneas cuyo «Listo» aún no se confirma: «Entregar» espera. */
  readonly deliverLockedItemIds = input<ReadonlySet<number>>(new Set<number>());
  /**
   * Determina si el ticket pertenece a una mesa de salón (table_id != null, table != null o dine_in).
   */
  readonly isTableTicket = computed<boolean>(() => {
    const t = this.ticketDisplay();
    return (
      t?.table_id != null ||
      t?.table != null ||
      t?.order?.delivery_type === 'dine_in' ||
      // QUI-1192: a station attention is served in place, like a table.
      t?.order?.service_session != null
    );
  });

  /** QUI-1192 — name of the station attention that owns the order. */
  readonly stationName = computed<string | null>(
    () => this.ticketDisplay()?.order?.service_session?.station?.name ?? null,
  );

  /** Ver `KdsTicketCardComponent.allTakeaway`: "Entregar" se habilita solo
   *  para tickets todo-para-llevar; el resto lo registra mesero/cajero. */
  readonly allTakeaway = computed(() => {
    const ticket = this.ticketDisplay();
    // Cocina entrega mostrador (direct_delivery) y domicilio (home_delivery).
    // Los de mesa (dine_in) los sirve el mesero: siguen bloqueados.
    const dt = ticket?.order?.delivery_type;
    if (!this.isTableTicket() && (dt === 'direct_delivery' || dt === 'home_delivery')) {
      return true;
    }
    const items = ticket?.items ?? [];
    return (
      items.length > 0 &&
      items.every((it) => it.order_item?.is_takeaway === true)
    );
  });
  /** Match the card: no disabled hint when the takeaway action is enabled. */
  readonly deliverDisabledReason = computed(() =>
    this.allTakeaway()
      ? null
      : 'Este ticket incluye platos de mesa: entrégalos por ítem desde la mesa. Cocina solo entrega tickets 100% para llevar.',
  );
  /**
   * Réplica del gating de la tarjeta: gestión avanzada de tickets =
   * admin/encargado. Sin `store:kitchen_fire:cancel`, Cancelar queda visible
   * pero deshabilitado con motivo, nunca un 403 por sorpresa.
   */
  private readonly authFacade = inject(AuthFacade);
  readonly canCancelTicket = computed(() =>
    this.hasNamedPermission('store:kitchen_fire:cancel'),
  );
  readonly cancelDisabledReason =
    'Solo un encargado puede cancelar tickets de cocina';

  /** Re-emit actions back to the board so the SSE pipeline stays in charge. */
  readonly startClicked = output<KitchenTicket>();
  readonly readyClicked = output<KitchenTicket>();
  readonly deliverClicked = output<KitchenTicket>();
  /** QUI-1278 — «Entregar» de UNA línea «Por entregar». */
  readonly deliverItemClicked = output<KitchenTicketItem>();
  /** QUI-1327 — toque en un plato: marcarlo listo o desmarcarlo. */
  readonly toggleItemClicked = output<KitchenTicketItem>();
  readonly cancelClicked = output<KitchenTicket>();
  /**
   * Reversa al paso anterior — disponible SOLO en este modal (nunca en
   * las cards del board). El board pide confirmación y delega en
   * `KitchenTicketsService.revert`.
   */
  readonly revertClicked = output<KitchenTicket>();
  /** QUI-1458 — «Entregas automáticas» encendida. */
  readonly autoDelivery = input<boolean>(false);
  /**
   * QUI-1301 — «Reimprimir comanda» (cocina híbrida o física). Manual: siempre
   * imprime en este equipo, sin tocar la marca de impresión automática.
   */
  readonly canReprint = input<boolean>(false);
  readonly reprintClicked = output<KitchenTicket>();
  /**
   * "Crear receta" para un plato sin receta — re-emitido al board, que
   * deep-linkea a `recipes/new?product_id=…`. Mismo CTA que la card.
   */
  readonly createRecipeClicked = output<KitchenTicketItem>();
  /**
   * Paso 4 recetas-kds: "Ver receta / Reactivarla" para un plato cuya receta
   * existe pero está inactiva. Mismo CTA que la card (`viewRecipeClicked`).
   */
  readonly viewRecipeClicked = output<KitchenTicketItem>();
  /** Cierre del modal (X / backdrop / Escape) propagado al board. */
  readonly closed = output<void>();

  /** Hide actions when the card itself wouldn't expose them either. */
  readonly showDelivered = input<boolean>(true);

  private readonly recipesService = inject(RecipesService);
  private readonly ticketsService = inject(KitchenTicketsService);
  private readonly toast = inject(ToastService);
  // Captured in the injection context (field initializer) so `loadRecipe`
  // — invoked from inside the constructor `effect`, OUTSIDE the injection
  // context — can tie its subscription to THIS component's lifecycle.
  // Calling `takeUntilDestroyed()` with no arg outside an injection context
  // resolves the wrong destroy scope and cuts the HTTP stream before it can
  // emit `next`/`error`, leaving every dish WITH a recipe stuck on
  // "Cargando receta…" forever (no-arg form was the lone outlier vs the
  // 1400+ `takeUntilDestroyed(this.destroyRef)` call sites in the repo).
  private readonly destroyRef = inject(DestroyRef);

  /**
   * Paso 4 recetas-kds: cache de recetas por PAR `(product_id, variant_id)`
   * (`"<product_id>"` o `"<product_id>:<variant_id>"`). La clave por solo
   * `product_id` mentía en platos variantizados: la base y la variante
   * comparten producto pero tienen recetas distintas.
   */
  private readonly recipeCache = new Map<string, RecipeLoadState>();
  readonly recipeStates = signal<Record<string, RecipeLoadState>>({});

  /**
   * QUI-1000 — recetas de las preparaciones de las adiciones, por id de receta
   * (el backend ya resolvió la receta activa de cada adición). Mismo estado de
   * carga que el plato: así el ticket muestra lo que Producción muestra.
   */
  private readonly addonRecipeCache = new Map<number, RecipeLoadState>();
  readonly addonRecipeStates = signal<Record<number, RecipeLoadState>>({});

  /**
   * Ficha del plato abierta desde el ticket (pedido de Rafael, 2026-10-29).
   * Se arma con el producto del ticket y la receta YA cacheada, así abrir la
   * ficha no dispara ningún fetch nuevo ni saca al cocinero del tablero.
   */
  readonly profileItem = signal<KitchenTicketItem | null>(null);
  readonly isProfileOpen = signal(false);

  readonly profileProduct = computed<ProductProfileProduct | null>(() => {
    const item = this.profileItem();
    if (!item) return null;
    const product = item.product;
    return {
      id: product?.id ?? item.product_id,
      name: product?.name ?? `Producto #${item.product_id}`,
      sku: product?.sku ?? null,
      description: product?.description ?? null,
      stock_unit: product?.stock_unit ?? null,
      preparation_time_minutes: product?.preparation_time_minutes ?? null,
      product_images: product?.product_images ?? [],
    };
  });

  readonly profileRecipe = computed<ProductProfileRecipe | null>(() => {
    const item = this.profileItem();
    if (!item) return null;
    const state = this.recipeStateFor(item);
    if (state.status !== 'ok' || !state.recipe) return null;
    const recipe = state.recipe;
    return {
      id: recipe.id,
      yield_quantity: recipe.yield_quantity,
      yield_unit: recipe.yield_unit,
      waste_percent: recipe.waste_percent,
      preparation_notes: recipe.preparation_notes ?? null,
      is_active: recipe.is_active,
      items: (recipe.items ?? []).map((ri) => ({
        id: ri.id,
        name:
          ri.component_product?.name ?? `Producto #${ri.component_product_id}`,
        sku: ri.component_product?.sku ?? null,
        quantity: ri.quantity,
        stock_unit: ri.component_product?.stock_unit ?? null,
        waste_percent: ri.waste_percent,
        notes: ri.notes ?? null,
        product_images: ri.component_product?.product_images ?? [],
      })),
    };
  });

  openProfile(item: KitchenTicketItem): void {
    this.profileItem.set(item);
    this.isProfileOpen.set(true);
  }

  /** Clave de cache para un item: par exacto que bloquea (o no) el ticket. */
  recipeKeyFor(item: Pick<KitchenTicketItem, 'product_id' | 'product_variant_id'>): string {
    const variantId = item.product_variant_id ?? null;
    return variantId != null ? `${item.product_id}:${variantId}` : `${item.product_id}`;
  }

  readonly ticketDisplay = computed(() => this.ticket());

  readonly deliveryBadgeLabel = computed(() => {
    if (this.isTableTicket()) {
      return null;
    }
    switch (this.ticketDisplay()?.order?.delivery_type) {
      case 'home_delivery':
        return 'DOMICILIO';
      case 'direct_delivery':
        return 'PARA LLEVAR';
      default:
        return null;
    }
  });

  itemDeliveryBadge(item: KitchenTicketItem): string | null {
    if (this.ticketDisplay()?.order?.delivery_type === 'home_delivery') {
      return 'DOMICILIO';
    }
    if (this.isTableTicket()) {
      return item.order_item?.is_takeaway === true ? 'PARA LLEVAR' : null;
    }
    if (
      this.ticketDisplay()?.order?.delivery_type === 'direct_delivery' ||
      item.order_item?.is_takeaway === true
    ) {
      return 'PARA LLEVAR';
    }
    return null;
  }

  readonly statusLabel = computed(() => {
    const t = this.ticketDisplay();
    return t ? KitchenTicketsService.statusLabel(t.status) : '';
  });

  /** QUI-1014: one color per state, shared with the order detail, agenda and Production. */
  readonly statusVariant = computed<BadgeVariant>(() =>
    kitchenStatusVariant(this.ticketDisplay()?.status),
  );

  readonly isTerminal = computed(() => {
    const s = this.ticketDisplay()?.status;
    return s === 'delivered' || s === 'cancelled' || s === 'expired';
  });

  /**
   * Mismo bloqueo que la card: el ticket solo es iniciable si TODOS los
   * platos tienen receta activa (espejo del guard backend
   * `KITCHEN_TICKET_NO_RECIPE`). El modal deshabilita "Iniciar" en
   * consecuencia.
   */
  readonly canStart = computed(() =>
    (this.ticketDisplay()?.items ?? []).every(
      (it) => it.is_delivery_only === true || itemHasActiveRecipe(it),
    ),
  );

  /** QUI-1278 — ticket de puras líneas «Por entregar»: sin Iniciar. */
  readonly isDeliveryOnlyTicket = computed(() => isDeliveryOnlyTicket(this.ticketDisplay()));

  canDeliverItem(item: KitchenTicketItem): boolean {
    return canStationDeliver(this.ticketDisplay(), item);
  }

  /** R48 — mismo orden y énfasis que la tarjeta. */
  readonly orderedItems = computed(() => {
    const ticket = this.ticketDisplay();
    return ticket ? byDeliveryTurn(ticket) : [];
  });
  readonly deliveryButtonClasses = DELIVERY_BUTTON_CLASSES;
  readonly actionButtonClasses = ACTION_BUTTON_CLASSES;

  deliveryTurn(item: KitchenTicketItem): 'act' | 'wait' | null {
    return deliveryTurn(this.ticketDisplay(), item);
  }

  /** QUI-1327 — «N de M listos». */
  readonly dishProgress = computed(() => dishProgress(this.ticketDisplay()));
  readonly isDishDone = isDishDone;

  itemStatusLabel(item: KitchenTicketItem): string {
    return KitchenTicketsService.statusLabel(item.status);
  }

  canToggleItem(item: KitchenTicketItem): boolean {
    return canToggleDish(this.ticketDisplay(), item, this.autoDelivery());
  }

  isItemBusy(item: KitchenTicketItem): boolean {
    return this.isMutating() || this.mutatingItemIds().has(item.id);
  }

  onToggleItem(item: KitchenTicketItem): void {
    if (this.isItemBusy(item) || !this.canToggleItem(item)) return;
    this.toggleItemClicked.emit(item);
  }

  isDeliverLocked(item: KitchenTicketItem): boolean {
    return this.isItemBusy(item) || this.deliverLockedItemIds().has(item.id);
  }

  onDeliverItem(item: KitchenTicketItem): void {
    if (this.isDeliverLocked(item) || !this.canDeliverItem(item)) return;
    this.deliverItemClicked.emit(item);
  }

  /** Per-dish recipe presence — drives the "Crear receta" CTA in the modal. */
  itemHasRecipe(item: KitchenTicketItem): boolean {
    return item.is_delivery_only === true || itemHasActiveRecipe(item);
  }

  /** Id de la receta inactiva del par exacto — CTA "Ver receta". */
  inactiveRecipeIdFor(item: KitchenTicketItem): number | null {
    return itemInactiveRecipeId(item);
  }

  /** QUI-1329 — tiempos guardados (preparación, entrega) cuando ya no cuenta. */
  readonly closedTimes = computed(() => {
    const t = this.ticketDisplay();
    return t
      ? closedTimes(t).map((time) => ({ ...time, value: formatDuration(time.seconds) }))
      : [];
  });

  /**
   * Un ticket es reversible desde cualquier estado distinto de
   * `pending` (que es el estado inicial y no tiene paso anterior).
   * Es decir: in_preparation / ready / delivered / cancelled SÍ;
   * pending, expired (QUI-761: terminal sin acciones) y sin-ticket NO.
   */
  readonly canRevert = computed(() => {
    const s = this.ticketDisplay()?.status;
    return s != null && s !== 'pending' && s !== 'expired';
  });

  /**
   * Etiqueta legible del estado DESTINO al revertir (paso anterior).
   *  - in_preparation → 'Pendiente'
   *  - ready          → 'En preparación' ('Pendiente' si no hay nada que preparar)
   *  - delivered      → 'Listo' (con «Entregas automáticas», como `ready`)
   *  - cancelled      → 'Listo'
   */
  readonly previousStateLabel = computed(() => {
    const s = this.ticketDisplay()?.status;
    switch (s) {
      case 'in_preparation':
        return 'Pendiente';
      case 'ready':
        return this.isDeliveryOnlyTicket() ? 'Pendiente' : 'En preparación';
      case 'delivered':
        // QUI-1458: en «Listo» se volvería a entregar solo; vuelve a prepararse.
        if (!this.autoDelivery()) return 'Listo';
        return this.isDeliveryOnlyTicket() ? 'Pendiente' : 'En preparación';
      case 'cancelled':
        return 'Listo';
      default:
        return '';
    }
  });

  constructor() {
    this.recipesService.recipeChanged$
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((change) => {
        this.invalidateRecipeCache(change.productId, change.variantId);
        if (this.isOpen()) {
          this.refreshRecipes();
        }
      });

    // Whenever the ticket or open state changes, refetch the recipes for the
    // new (or newly-added) products. Cache by pair so re-firing the same dish
    // is instant.
    effect(() => {
      const open = this.isOpen();
      const t = this.ticket();
      if (!open || !t) return;
      for (const item of t.items ?? []) {
        if (item.is_delivery_only) continue;
        const pid = item.product_id;
        if (typeof pid !== 'number') continue;
        const key = this.recipeKeyFor(item);
        const cached = this.recipeCache.get(key);
        // Paso 4 recetas-kds: invalida el 'missing'/'error' rancio. Si el
        // snapshot fresco del ticket ya trae receta activa del par (el
        // operador la creó/reactivó y el SSE re-emitió el ticket), la entrada
        // vieja mentiría "Sin receta" para siempre — se recarga.
        if (cached != null) {
          if (
            (cached.status === 'missing' || cached.status === 'error') &&
            itemHasActiveRecipe(item)
          ) {
            this.recipeCache.delete(key);
          } else {
            continue;
          }
        }
        // Short-circuit: si el payload ya indica que el plato no tiene receta
        // activa —resolución por par `(product_id, product_variant_id)` sobre
        // `product.recipes[]` con caída a la base, ver `itemHasActiveRecipe`—
        // lo marcamos 'missing' sin pegar a la API: evita un fetch que de
        // todas formas degradaría a "no disponible".
        if (!itemHasActiveRecipe(item)) {
          this.recipeCache.set(key, { status: 'missing' });
          continue;
        }
        this.loadRecipe(pid, item.product_variant_id ?? null);
      }
      for (const item of t.items ?? []) {
        for (const addon of item.addons ?? []) {
          if (addon.recipe_id != null) this.loadAddonRecipe(addon.recipe_id);
        }
      }
      // Sync the local signal with the cache.
      this.publishCache();
    });
  }

  /**
   * Receta de una adición-preparación; una sola carga por id de receta. Un
   * error no se queda en caché: la siguiente apertura o snapshot lo reintenta
   * (QUI-1000 R4 — un corte breve dejaba «No se pudo cargar la receta» hasta
   * recargar la página).
   */
  private loadAddonRecipe(recipeId: number): void {
    const cached = this.addonRecipeCache.get(recipeId);
    if (cached && cached.status !== 'error') return;
    this.addonRecipeCache.set(recipeId, { status: 'loading' });
    this.recipesService
      .getById(recipeId)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (recipe) => {
          this.addonRecipeCache.set(recipeId, { status: 'ok', recipe });
          this.publishAddonRecipes();
        },
        error: () => {
          this.addonRecipeCache.set(recipeId, { status: 'error' });
          this.publishAddonRecipes();
        },
      });
  }

  private publishAddonRecipes(): void {
    this.addonRecipeStates.set(Object.fromEntries(this.addonRecipeCache));
  }

  /** Estado de la receta de una adición (idle si no es preparación). */
  addonRecipeStateFor(addon: KitchenTicketAddon): RecipeLoadState {
    if (addon.recipe_id == null) return { status: 'idle' };
    return this.addonRecipeStates()[addon.recipe_id] ?? { status: 'loading' };
  }

  /** QUI-1000 — «×250 g», «×0.5 kg», «×2»; nada cuando es 1 sin unidad (igual que el modal de verificación). */
  addonQuantityLabel(addon: KitchenTicketAddon): string | null {
    return formatAddonQuantity(addon.quantity, addon.uom);
  }

  /**
   * QUI-1000 — cómo escalar la receta de una adición a lo que se sirve. La
   * receta se guarda por su rendimiento (Ganache: 500 g de chocolate por
   * 1000 g) y la adición puede ser de 250 g: sin escalar el cocinero leía
   * «×500» donde el inventario baja 125 g. Si la adición y el rendimiento
   * están en unidades distintas se usa `addon.served_in_yield_unit`, que el
   * backend ya convirtió: el modal NO lee `GET /store/uom` (exige
   * `inventory:read`, que el rol kitchen no tiene → 403 y falso «unidades
   * distintas»). Al no depender de un catálogo cargado aparte, la conversión
   * tampoco depende de si la receta ya estaba en `addonRecipeCache` (QUI-1000
   * R2). Si no se puede, `unit_mismatch` y la receta completa con advertencia.
   */
  addonRecipeScaleFor(addon: KitchenTicketAddon): AddonRecipeScale {
    const state = this.addonRecipeStateFor(addon);
    const recipe = state.status === 'ok' ? state.recipe : null;
    if (!recipe) return { kind: 'raw' };
    return addonRecipeScale(
      addon.quantity,
      addon.uom,
      recipe.yield_quantity,
      recipe.yield_unit,
      addon.served_in_yield_unit,
    );
  }

  /**
   * Insumo de la receta de una adición, escalado a lo que de verdad se sirve
   * (`addon.quantity` ya trae `per_unit` × cantidad de la línea). Sin
   * rendimiento válido, o con unidades no convertibles, se muestra el valor
   * crudo (nunca se inventa una escala). Dos decimales, sin ceros de cola.
   */
  addonRecipeComponentQty(
    addon: KitchenTicketAddon,
    componentQuantity: number | string,
  ): number {
    return scaleRecipeComponentQty(componentQuantity, this.addonRecipeScaleFor(addon));
  }

  /** Advertencia cuando la receta no se pudo escalar por unidades distintas. */
  addonRecipeUnitWarning(addon: KitchenTicketAddon): string | null {
    const scale = this.addonRecipeScaleFor(addon);
    if (scale.kind !== 'unit_mismatch') return null;
    return `Receta completa (rinde en ${scale.yieldUnit}; la adición está en ${scale.addonUom}).`;
  }

  /**
   * Paso 4 recetas-kds: invalida la cache de recetas. Sin args limpia todo
   * (el board la llama al volver del formulario de receta o tras una
   * restauración); con par limpia solo esa entrada para forzar su recarga.
   */
  invalidateRecipeCache(productId?: number, variantId?: number | null): void {
    if (productId == null) {
      this.recipeCache.clear();
    } else {
      const key =
        variantId != null ? `${productId}:${variantId}` : `${productId}`;
      this.recipeCache.delete(key);
    }
    // Las recetas de adiciones van por id de receta (no por producto): una
    // receta editada pudo ser la de cualquier adición, se recargan todas.
    this.addonRecipeCache.clear();
    this.publishCache();
    this.publishAddonRecipes();
  }

  /**
   * Reintenta las entradas 'missing'/'error' contra el ticket ACTUAL (el
   * snapshot pudo refrescarse con la receta recién creada). Las 'ok' se
   * conservan; las que el payload ya marca activas se recargan.
   */
  refreshRecipes(): void {
    const t = this.ticket();
    for (const key of Array.from(this.recipeCache.keys())) {
      const state = this.recipeCache.get(key);
      if (state?.status === 'missing' || state?.status === 'error') {
        this.recipeCache.delete(key);
      }
    }
    if (t) {
      for (const item of t.items ?? []) {
        if (item.is_delivery_only) continue;
        if (typeof item.product_id !== 'number') continue;
        const key = this.recipeKeyFor(item);
        if (this.recipeCache.has(key)) continue;
        if (!itemHasActiveRecipe(item)) {
          this.recipeCache.set(key, { status: 'missing' });
          continue;
        }
        this.loadRecipe(item.product_id, item.product_variant_id ?? null);
      }
    }
    // QUI-1000 R4 — también las recetas de adiciones que fallaron.
    for (const [recipeId, state] of Array.from(this.addonRecipeCache.entries())) {
      if (state.status === 'error') this.addonRecipeCache.delete(recipeId);
    }
    if (t) {
      for (const item of t.items ?? []) {
        for (const addon of item.addons ?? []) {
          if (addon.recipe_id != null) this.loadAddonRecipe(addon.recipe_id);
        }
      }
    }
    this.publishCache();
    this.publishAddonRecipes();
  }

  private loadRecipe(productId: number, variantId?: number | null): void {
    const key =
      variantId != null ? `${productId}:${variantId}` : `${productId}`;
    this.recipeCache.set(key, { status: 'loading' });
    this.recipesService
      .getByProduct(productId, variantId)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (recipe) => {
          this.recipeCache.set(key, { status: 'ok', recipe });
          this.publishCache();
        },
        error: (err: any) => {
          // Alineado con `KitchenTicketsService.handleMutationError`: el
          // envelope de error de Vendix expone el código en
          // `error.error_code` (o `error.code`). El parseo anterior
          // (`err.error.error.code`, doble `.error`) nunca acertaba, así que
          // recetas reales caían a 'error'/'missing'. Ahora se lee bien.
          const code =
            err?.error?.error_code ?? err?.error?.code ?? err?.code;
          // 403/404 → graceful degradation ("receta no disponible")
          if (
            code === 'MENU_NOT_FOUND' ||
            code === 'RECIPE_NOT_FOUND' ||
            code === 'FORBIDDEN' ||
            err?.status === 403 ||
            err?.status === 404
          ) {
            this.recipeCache.set(key, { status: 'missing' });
          } else {
            this.recipeCache.set(key, {
              status: 'error',
              errorCode: code ?? 'UNKNOWN',
            });
            this.toast.warning(
              'No se pudo cargar la receta; mostrando detalles básicos.',
            );
          }
          this.publishCache();
        },
      });
  }

  private publishCache(): void {
    const keys = Array.from(this.recipeCache.keys());
    this.recipeStates.set(this.snapshotCache(keys));
  }

  private snapshotCache(keys: string[]): Record<string, RecipeLoadState> {
    const out: Record<string, RecipeLoadState> = {};
    for (const key of keys) {
      const state = this.recipeCache.get(key);
      if (state) out[key] = state;
    }
    return out;
  }

  /**
   * Estado de receta del PAR exacto del item (no solo del producto): la card
   * y el modal resuelven por `(product_id, product_variant_id)`, así que dos
   * variantes del mismo plato pueden mostrar estados distintos.
   */
  recipeStateFor(item: KitchenTicketItem | null | undefined): RecipeLoadState {
    if (!item || typeof item.product_id !== 'number') return { status: 'missing' };
    return this.recipeStates()[this.recipeKeyFor(item)] ?? { status: 'idle' };
  }

  onStart(): void {
    const t = this.ticketDisplay();
    if (t) this.startClicked.emit(t);
  }
  onReady(): void {
    const t = this.ticketDisplay();
    if (t) this.readyClicked.emit(t);
  }
  onDeliver(): void {
    const t = this.ticketDisplay();
    if (t) this.deliverClicked.emit(t);
  }
  onCancel(): void {
    const t = this.ticketDisplay();
    if (t && this.canCancelTicket()) this.cancelClicked.emit(t);
  }

  /** Patrón `hasPermission` de `pos-cart.component.ts` (con bypass super_admin). */
  private hasNamedPermission(permission: string): boolean {
    const permissions = this.authFacade.userPermissions();
    const roles = this.authFacade.userRoles();
    return (
      permissions.includes(permission) ||
      roles.includes('super_admin') ||
      roles.includes('SUPER_ADMIN')
    );
  }
  onReprint(): void {
    const t = this.ticketDisplay();
    if (t && this.canReprint()) this.reprintClicked.emit(t);
  }
  /** La comanda de un ticket cancelado o vencido no se reimprime. */
  readonly showReprint = computed(() => {
    const t = this.ticketDisplay();
    return this.canReprint() && !!t && t.status !== 'cancelled' && t.status !== 'expired';
  });
  onRevert(): void {
    const t = this.ticketDisplay();
    if (t) this.revertClicked.emit(t);
  }
  onCreateRecipe(item: KitchenTicketItem): void {
    this.createRecipeClicked.emit(item);
  }
  onViewRecipe(item: KitchenTicketItem): void {
    this.viewRecipeClicked.emit(item);
  }

  /** Emite el cierre al board para que resetee `selectedTicketId`. */
  onClose(): void {
    this.closed.emit();
  }
}
