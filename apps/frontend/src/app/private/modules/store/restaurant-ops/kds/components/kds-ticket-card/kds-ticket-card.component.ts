import {
  ChangeDetectionStrategy,
  Component,
  computed,
  inject,
  input,
  output,
} from '@angular/core';
import { CommonModule } from '@angular/common';
import { ButtonComponent } from '../../../../../../../shared/components/button/button.component';
import { BadgeComponent, type BadgeVariant } from '../../../../../../../shared/components/badge/badge.component';
import { kitchenStatusVariant } from '../../../../../../../shared/utils/status-tone.util';
import { IconComponent } from '../../../../../../../shared/components/icon/icon.component';
import { AlertBannerComponent } from '../../../../../../../shared/components/alert-banner/alert-banner.component';
import { TableNotePillComponent } from '../../../../../../../shared/components/table-note-pill/table-note-pill.component';
import { KdsElapsedComponent } from '../kds-elapsed/kds-elapsed.component';
import { AuthFacade } from '../../../../../../../core/store/auth/auth.facade';
import { KitchenTicketsService } from '../../services/kitchen-tickets.service';
import { KdsClockService } from '../../services/kds-clock.service';
import { isCounting, secondsBetween } from '../../utils/kds-ticket-times.util';
import { smallestPrepMinutes } from '../../utils/kds-urgency.util';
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
  ticketDeliveryRank,
} from '../../utils/kds-item-progress.util';
import {
  itemHasActiveRecipe,
  itemInactiveRecipeId,
  KitchenTicket,
  KitchenTicketItem,
} from '../../interfaces';
import { AppImageDirective } from '../../../../../../../shared/directives/app-image.directive';

/**
 * Single KDS ticket card — shows the order id, optional table id,
 * a countdown since `fired_at`, the items list with notes, and the
 * state-aware action buttons (Start / Ready / Delivered / Cancel).
 *
 * Action buttons emit events to the parent; the page owns the actual
 * service call so the SSE stream can race-free update the cache on
 * completion. The card itself only mutates its own `isMutating` signal
 * to disable buttons while the parent is processing.
 *
 * QUI-1329 — the ticking number lives in `KdsElapsedComponent`; the card only
 * reads whole minutes of the shared `KdsClockService`, and only while the
 * ticket is being cooked. A ready/closed card never re-renders by itself.
 */
@Component({
  selector: 'app-kds-ticket-card',
  standalone: true,
  imports: [
    AppImageDirective,
    CommonModule,
    ButtonComponent,
    BadgeComponent,
    IconComponent,
    AlertBannerComponent,
    TableNotePillComponent,
    KdsElapsedComponent,
  ],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './kds-ticket-card.component.html',
  styleUrl: './kds-ticket-card.component.scss',
})
export class KdsTicketCardComponent {
  private readonly clock = inject(KdsClockService);
  readonly ticket = input.required<KitchenTicket>();
  readonly deliveryBadgeLabel = computed(() => {
    switch (this.ticket().order?.delivery_type) {
      case 'home_delivery':
        return 'DOMICILIO';
      case 'direct_delivery':
        return 'PARA LLEVAR';
      default:
        return null;
    }
  });

  /**
   * Determina si el ticket pertenece a una mesa de salón (table_id != null, table != null o dine_in).
   */
  readonly isTableTicket = computed<boolean>(() => {
    const t = this.ticket();
    return (
      t.table_id != null ||
      t.table != null ||
      t.order?.delivery_type === 'dine_in' ||
      // QUI-1192: a station attention is served in place, like a table.
      t.order?.service_session != null
    );
  });

  /** QUI-1192 — "Estación <nombre>" when the order belongs to a station attention. */
  readonly stationLabel = computed<string | null>(() => {
    const name = this.ticket().order?.service_session?.station?.name;
    return name ? `Estación ${name}` : null;
  });

  /**
   * Rótulo de empaque por plato individual:
   * - 'DOMICILIO' para domicilio.
   * - En mesas de salón, SOLO 'PARA LLEVAR' si el plato fue expresamente marcado (order_item.is_takeaway = true).
   * - 'PARA LLEVAR' para pedidos de mostrador (direct_delivery) sin mesa.
   * - null para consumo regular en mesa.
   */
  itemDeliveryBadge(item: KitchenTicketItem): string | null {
    if (this.ticket().order?.delivery_type === 'home_delivery') {
      return 'DOMICILIO';
    }
    if (this.isTableTicket()) {
      return item.order_item?.is_takeaway === true ? 'PARA LLEVAR' : null;
    }
    if (
      this.ticket().order?.delivery_type === 'direct_delivery' ||
      item.order_item?.is_takeaway === true
    ) {
      return 'PARA LLEVAR';
    }
    return null;
  }

  /**
   * Takeaway-only KDS: "Entregar" se habilita cuando TODOS los items
   * visibles del ticket son para llevar o la orden completa es de mostrador (direct_delivery sin mesa).
   */
  readonly allTakeaway = computed(() => {
    const ticket = this.ticket();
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
  /** Only explain a disabled delivery; an enabled takeaway ticket has no block. */
  readonly deliverDisabledReason = computed(() =>
    this.allTakeaway()
      ? null
      : 'Este ticket incluye platos de mesa: entrégalos por ítem desde la mesa. Cocina solo entrega tickets 100% para llevar.',
  );
  /**
   * Gestión avanzada de tickets = admin/encargado: sin
   * `store:kitchen_fire:cancel` el botón Cancelar queda visible pero
   * deshabilitado con motivo (patrón `deliverDisabledReason`), nunca un 403
   * por sorpresa. Roles con permiso ven cero cambios.
   */
  private readonly authFacade = inject(AuthFacade);
  readonly canCancelTicket = computed(() =>
    this.hasNamedPermission('store:kitchen_fire:cancel'),
  );
  readonly cancelDisabledReason =
    'Solo un encargado puede cancelar tickets de cocina';
  readonly isMutating = input<boolean>(false);
  /** QUI-1327 — platos con una marca en vuelo: solo se bloquea ese plato. */
  readonly mutatingItemIds = input<ReadonlySet<number>>(new Set<number>());
  /** Líneas cuyo «Listo» aún no se confirma: «Entregar» espera. */
  readonly deliverLockedItemIds = input<ReadonlySet<number>>(new Set<number>());
  readonly showDelivered = input<boolean>(true);
  /** QUI-1458 — «Entregas automáticas» encendida. */
  readonly autoDelivery = input<boolean>(false);
  /** QUI-1458 — se acaba de entregar solo: unos segundos a la vista y sale. */
  readonly autoDelivered = input<boolean>(false);

  readonly startClicked = output<KitchenTicket>();
  readonly readyClicked = output<KitchenTicket>();
  readonly deliverClicked = output<KitchenTicket>();
  /** QUI-1278 — «Entregar» de UNA línea «Por entregar» (un toque). */
  readonly deliverItemClicked = output<KitchenTicketItem>();
  /** QUI-1327 — toque en un plato: marcarlo listo o desmarcarlo. */
  readonly toggleItemClicked = output<KitchenTicketItem>();
  readonly cancelClicked = output<KitchenTicket>();
  /**
   * Emitted from the per-dish "Crear receta" CTA shown on items without an
   * active recipe. The board deep-links to `recipes/new?product_id=…` so the
   * operator can attach a recipe to the exact dish that is blocking the
   * ticket. Stops propagation in the template so it never opens the modal.
   */
  readonly createRecipeClicked = output<KitchenTicketItem>();
  /**
   * Restaurant Suite — paso 4 recetas-kds: "Ver receta / Reactivarla" para
   * un plato cuya receta existe pero está INACTIVA (ver
   * `itemInactiveRecipeId`). El board deep-linkea a `recipes/:id/edit`
   * donde el operador la reactiva; distinto CTA que `createRecipeClicked`,
   * que va a `recipes/new` con el par de la línea.
   */
  readonly viewRecipeClicked = output<KitchenTicketItem>();
  /**
   * Restaurant Suite — Fase K Gap 4: emitted on click of the card
   * body (NOT the actions footer). The board opens the detail
   * modal in response. Action buttons stop propagation so they
   * never trigger the modal open.
   */
  readonly cardClicked = output<KitchenTicket>();

  /**
   * Minutos enteros en cocina; 0 cuando el conteo ya se detuvo. Los tiempos
   * objetivo son en minutos: con esto basta para las alertas y la tarjeta no
   * se recalcula cada segundo.
   */
  readonly elapsedMinutes = computed(() => {
    const { status, fired_at } = this.ticket();
    if (!isCounting(status)) return 0;
    return Math.floor((secondsBetween(fired_at, this.clock.now()) ?? 0) / 60);
  });

  /**
   * Restaurant Suite — Fase K Gap 5: smallest `preparation_time_minutes`
   * across the ticket's items. Items without a value contribute the
   * default of 10 minutes (per spec: "platos sin tiempo usan el
   * default 10 min"). A value of 0 or negative is treated as the
   * default too.
   */
  readonly smallestPrepMinutes = computed<number>(() =>
    smallestPrepMinutes(this.ticket()),
  );

  /**
   * QUI-1278 — ticket de puras líneas «Por entregar»: no se inicia, se marca
   * listo directo (QUI-1366), y no tiene tiempo de preparación que vigilar.
   */
  readonly isDeliveryOnlyTicket = computed(() => isDeliveryOnlyTicket(this.ticket()));

  /**
   * Alerta del ticket: `warning` al pasar el menor tiempo de preparación y
   * `danger` 5 minutos después. Solo mientras se cocina: listo ya no demora.
   */
  readonly tier = computed<'none' | 'warning' | 'danger'>(() => {
    if (!isCounting(this.ticket().status) || this.isDeliveryOnlyTicket()) return 'none';
    return this.tierFor(this.smallestPrepMinutes());
  });

  readonly statusLabel = computed(() =>
    KitchenTicketsService.statusLabel(this.ticket().status),
  );

  /**
   * QUI-756 — etiqueta humana que se muestra en el chip "Mesa …" del header.
   * Si el backend anidó `ticket.table` con su `name` (caso normal desde el fix),
   * se devuelve tal cual. Si no llega el include (snapshot legacy o ruta que se
   * nos escapó), cae a "Mesa #<table_id>" — señalización explícita de que falta
   * el join, debug-friendly sin abrir DevTools.
   *
   * El @if exterior del template protege contra `table_id` nulo, así que acá
   * asumimos que existe al menos un identificador para etiquetar.
   */
  readonly tableLabel = computed<string>(() => {
    const ticket = this.ticket();
    // Happy path: el backend anidó `table.name` (rótulo humano, ej. "Mesa 2").
    if (ticket.table?.name) return ticket.table.name;
    // Fallback defensivo: el include no llegó (snapshot legacy u otra ruta
    // que se nos escapó). El `#` señala explícitamente que es el FK crudo,
    // no un rótulo humano — debug-friendly sin abrir DevTools.
    if (ticket.table_id != null) return `Mesa #${ticket.table_id}`;
    // Sin información — el @if del template ya previene este caso en práctica,
    // pero devolvemos `''` por si la guarda cambia en el futuro.
    return '';
  });

  /**
   * Nombre del cliente junto a la mesa (también cuando el pedido NO es en
   * mesa). Prioridad: `customer_alias` trimmeado > "first_name last_name"
   * trimmeado > ''. Todo opcional/defensivo: si el backend aún no anida
   * el include, devuelve '' y el @if del template lo oculta sin romper.
   */
  readonly customerName = computed<string>(() => {
    const order = this.ticket()?.order;
    const alias = order?.customer_alias?.trim();
    if (alias) return alias;
    const first = order?.users?.first_name?.trim() ?? '';
    const last = order?.users?.last_name?.trim() ?? '';
    return `${first} ${last}`.trim();
  });

  /**
   * HOTFIX 18-dic — mesero que abrió la orden (usuario creador), para que la
   * cocina sepa quién está atendiendo la mesa.
   */
  readonly waiterName = computed<string>(() => {
    const creator = this.ticket()?.order?.users_orders_created_by;
    const first = creator?.first_name?.trim() ?? '';
    const last = creator?.last_name?.trim() ?? '';
    return `${first} ${last}`.trim();
  });

  /**
   * QUI-887 — nota global de la orden (`orders.notes`): alergias generales,
   * entrega, preparación. Trimmeada; `''` = sin nota y el @if del template
   * no renderiza nada (sin bloque residual ni espacio en blanco).
   * Complementa a las notas por plato (`items[].notes`), no las reemplaza.
   */
  readonly orderNote = computed<string>(
    () => this.ticket()?.order?.notes?.trim() ?? '',
  );

  /** QUI-1014: one color per state, shared with the order detail, agenda and Production. */
  readonly statusBadgeVariant = computed<BadgeVariant>(() =>
    kitchenStatusVariant(this.ticket().status),
  );

  /** True while the ticket is being cooked — used to emphasize the badge. */
  readonly isInPreparation = computed(
    () => this.ticket().status === 'in_preparation',
  );

  // ─── Restaurant Suite — recipe readiness (per dish, blocking) ──────
  /**
   * True when at least one dish on the ticket has no active recipe. The
   * backend `startPreparation` guard rejects the `in_preparation`
   * transition for such tickets (`KITCHEN_TICKET_NO_RECIPE`); we surface
   * the block proactively here instead of waiting for the failed click.
   */
  readonly hasRecipeLessItem = computed(() =>
    (this.ticket().items ?? []).some(
      (it) => !it.is_delivery_only && !itemHasActiveRecipe(it),
    ),
  );

  /** A ticket is startable only when every dish has an active recipe. */
  readonly canStart = computed(() => !this.hasRecipeLessItem());

  /** Per-dish recipe presence — drives the "Sin receta" badge + CTA. */
  itemHasRecipe(item: KitchenTicketItem): boolean {
    // QUI-1278 — una línea de entrega no lleva receta: nunca es «Sin receta».
    return item.is_delivery_only === true || itemHasActiveRecipe(item);
  }

  /**
   * Id de la receta inactiva que bloquea el plato (misma regla
   * exacta→base→null que `itemHasRecipe`, sobre inactivas). `null` = no hay
   * nada que reactivar, solo queda "Crear receta".
   */
  inactiveRecipeIdFor(item: KitchenTicketItem): number | null {
    return itemInactiveRecipeId(item);
  }

  // ─── Restaurant Suite — per-dish urgency ───────────────────────────
  /**
   * Per-dish preparation time in minutes (product-level; `variant_label` /
   * `product_variant_id` ya viajan en el item — C.4 QUI-736 — pero el tiempo de
   * preparación se sigue leyendo del PRODUCTO, no de la variante). Missing/0/
   * negative ⇒ default 10 min, matching the ticket-level `smallestPrepMinutes`
   * rule.
   */
  itemPrepMinutes(item: KitchenTicketItem): number {
    const DEFAULT_MIN = 10;
    const v = Number(item.product?.preparation_time_minutes ?? 0);
    return v > 0 ? v : DEFAULT_MIN;
  }

  /**
   * Per-dish urgency tier against the SHARED elapsed clock. All items are
   * fired at the same instant, so dishes with a shorter prep time cross the
   * threshold sooner — a 2-min dish alerts while a 10-min dish is still calm.
   * Suppressed once the ticket is ready or closed.
   */
  itemUrgency(item: KitchenTicketItem): 'none' | 'warning' | 'danger' {
    if (!isCounting(this.ticket().status) || item.is_delivery_only) return 'none';
    if (isDishDone(item)) return 'none';
    return this.tierFor(this.itemPrepMinutes(item));
  }

  private tierFor(prepMinutes: number): 'none' | 'warning' | 'danger' {
    const elapsed = this.elapsedMinutes();
    if (elapsed >= prepMinutes + 5) return 'danger';
    return elapsed >= prepMinutes ? 'warning' : 'none';
  }

  /** Una línea de entrega se puede entregar mientras espera («ready») en un ticket abierto. */
  canDeliverItem(item: KitchenTicketItem): boolean {
    return canStationDeliver(this.ticket(), item);
  }

  /** R48 — lo que la estación puede entregar va primero y resaltado. */
  readonly items = computed(() => byDeliveryTurn(this.ticket()));
  readonly canDispatch = computed(() => ticketDeliveryRank(this.ticket()) === 0);
  /** Ya listo y con mesa abierta: falta que el mesero lo lleve. Va atenuado. */
  readonly waitsForWaiter = computed(() => ticketDeliveryRank(this.ticket()) === 2);
  readonly deliveryButtonClasses = DELIVERY_BUTTON_CLASSES;
  readonly actionButtonClasses = ACTION_BUTTON_CLASSES;

  deliveryTurn(item: KitchenTicketItem): 'act' | 'wait' | null {
    return deliveryTurn(this.ticket(), item);
  }

  /** QUI-1327 — «N de M listos». */
  readonly dishProgress = computed(() => dishProgress(this.ticket()));
  readonly isDishDone = isDishDone;

  /**
   * En «Listo» la tarjeta no desmarca: devolvería todo el ticket a preparación.
   * Esa reversa vive solo en el modal de detalle, con confirmación.
   */
  canToggleItem(item: KitchenTicketItem): boolean {
    return (
      this.ticket().status !== 'ready' && canToggleDish(this.ticket(), item, this.autoDelivery())
    );
  }

  /** R48 — línea «Por entregar» sin despachar dentro de una comanda con platos. */
  canReadyDelivery(item: KitchenTicketItem): boolean {
    return (
      !this.isDeliveryOnlyTicket() &&
      !isDishDone(item) &&
      this.deliveryTurn(item) === 'act' &&
      this.canToggleItem(item)
    );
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

  onCreateRecipe(item: KitchenTicketItem): void {
    this.createRecipeClicked.emit(item);
  }

  onViewRecipe(item: KitchenTicketItem): void {
    this.viewRecipeClicked.emit(item);
  }

  onCardClick(): void {
    this.cardClicked.emit(this.ticket());
  }

  onStart(): void {
    if (this.isMutating()) return;
    this.startClicked.emit(this.ticket());
  }

  onReady(): void {
    if (this.isMutating()) return;
    this.readyClicked.emit(this.ticket());
  }

  onDeliver(): void {
    if (this.isMutating()) return;
    this.deliverClicked.emit(this.ticket());
  }

  onCancel(): void {
    if (this.isMutating() || !this.canCancelTicket()) return;
    this.cancelClicked.emit(this.ticket());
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

  trackByItemId(_index: number, item: { id: number }): number {
    return item.id;
  }
}
