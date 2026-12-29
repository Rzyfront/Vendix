import {
  ChangeDetectionStrategy,
  Component,
  computed,
  DestroyRef,
  effect,
  ElementRef,
  inject,
  linkedSignal,
  OnDestroy,
  OnInit,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import { CommonModule } from '@angular/common';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { ActivatedRoute, NavigationEnd, Router } from '@angular/router';
import { catchError, concatMap, filter, finalize, tap } from 'rxjs/operators';
import { defer, EMPTY, forkJoin, from, Observable, of, throwError } from 'rxjs';
import {
  DialogService,
  StickyHeaderComponent,
  ToastService,
} from '../../../../../../../shared/components/index';
import { IconComponent } from '../../../../../../../shared/components/icon/icon.component';
import { BadgeComponent } from '../../../../../../../shared/components/badge/badge.component';

import {
  itemHasActiveRecipe,
  itemInactiveRecipeId,
  KdsClosedTicketRef,
  KdsColumn,
  KitchenTicket,
  KitchenTicketItem,
} from '../../interfaces';
import { AuthFacade } from '../../../../../../../core/store/auth/auth.facade';
import { RecipesService } from '../../../recipes/services/recipes.service';
import type {
  KdsConsumptionSummary,
  KdsConsumptionHistoryRow,
  KdsUnattributedConsumption,
} from '../../interfaces';
import { KdsStatusConfirmModalComponent } from '../../components/kds-status-confirm-modal/kds-status-confirm-modal.component';
import { KdsVoiceBarComponent } from '../../components/kds-voice-bar/kds-voice-bar.component';
import { KdsSessionStatusBarComponent } from '../../components/kds-session-status-bar/kds-session-status-bar.component';
import {
  KdsClockService,
  KdsConnectionState,
  KdsDisplayService,
  KdsSseService,
  KdsStationsService,
  KdsVoiceService,
  KitchenMutationError,
  KitchenTicketsService,
} from '../../services';
import { ModalComponent } from '../../../../../../../shared/components/modal/modal.component';
import { ButtonComponent } from '../../../../../../../shared/components/button/button.component';
import { ReasonChipsComponent } from '../../../../../../../shared/components/reason-chips/reason-chips.component';
import {
  applyReason,
  CANCEL_REASON_PRESETS,
  OTHER_REASON_HINT,
  reasonNeedsDetail,
} from '../../../../../../../shared/constants/cancel-reasons.constant';
import { StoreSettingsFacade } from '../../../../../../../core/store/store-settings/store-settings.facade';
import {
  parseApiError,
  withApiErrorReference,
  readApiErrorRequestId,
} from '../../../../../../../core/utils/parse-api-error';
import { KitchenTicketPrintService } from '../../services/kitchen-ticket-print.service';
import { KdsTicketCardComponent } from '../../components/kds-ticket-card/kds-ticket-card.component';
import { KdsTicketListComponent } from '../../components/kds-ticket-list/kds-ticket-list.component';
import {
  KDS_CLOSED_PAGE,
  KDS_CLOSED_RECENT,
  newestFirst,
  toTime,
} from '../../utils/kds-closed-tickets.util';
import { isDeliveryOnlyTicket, ticketDeliveryRank } from '../../utils/kds-item-progress.util';
import { resolveKdsDeliverableTypes } from '../../utils/kds-deliverable-types';
import { applyTouch, KdsPendingTouch, KdsTouch } from '../../utils/kds-touch.util';
import {
  awaitsStatusChange,
  completesTicket,
  confirmTargetStatus,
  isSettled,
  KdsConfirmAction,
  KdsConfirmSend,
  KdsItemChange,
  KdsStatusConfirmation,
  ticketDestination,
} from '../../utils/kds-status-confirm.util';
import { KdsTicketDetailModalComponent } from '../../components/kds-ticket-detail-modal/kds-ticket-detail-modal.component';
import { UpdateNoticeComponent } from '../../../../../../../shared/components/update-notice/update-notice.component';
import { PanelDatePipe } from '../../../../../../../shared/pipes/panel-date.pipe';

/**
 * KDS Board — real-time kitchen display.
 *
 * Renders five columns (Pending, In Preparation, Ready, Delivered,
 * Cancelled) and subscribes to the SSE stream via `KdsSseService`.
 * Delivered (green) and Cancelled (red) are kept as separate columns so
 * the kitchen never confuses an order that left with one that was
 * voided. The page:
 *  - groups tickets by status (computed signals) so the template can
 *    render a column per state without re-iterating the array;
 *  - delegates the action buttons on each card to its own methods
 *    (`startTicket`, `markTicketReady`, `markTicketDelivered`,
 *    `cancelTicket`) which call the HTTP service and let the SSE
 *    stream reconcile the final state. «Iniciar», «Listo» y marcar un plato se
 *    ven al tocar (`pendingTouches`): se dibujan encima del ticket confirmado,
 *    que nunca se altera, y se olvidan cuando el servidor responde (QUI-1396);
 *  - starts/stops the SINGLE 1s clock (`KdsClockService`); only the cards
 *    being cooked read it, the board template never does;
 *  - mounts only the cards on screen (`KdsTicketListComponent`) and keeps in
 *    memory only the recent closed tickets (QUI-1329);
 *  - shows a connecting loader before the first snapshot, surfaces a
 *    connection indicator + reconnect counter, and toasts when the
 *    stream recovers from a failure.
 */
/** QUI-1278 — filtro de vista del tablero. */
export type KdsViewFilter = 'all' | 'prepare' | 'deliver';
export const KDS_VIEW_FILTERS: ReadonlyArray<{ id: KdsViewFilter; label: string }> = [
  { id: 'all', label: 'Todo' },
  { id: 'prepare', label: 'Por preparar' },
  { id: 'deliver', label: 'Por entregar' },
];

interface TapPoint {
  x: number;
  y: number;
  at: number;
}

/** La ventana abierta: qué ticket, qué cambio y, si es de una sola línea, cuál. */
interface KdsStatusConfirm {
  ticket: KitchenTicket;
  action: KdsConfirmAction;
  itemId?: number;
  /** Platos que ya salen marcados. */
  marks?: readonly KdsItemChange[];
}

const CONFIRM_ACTION_NAMES: Record<KdsConfirmAction, string> = {
  start: 'Iniciar',
  ready: 'Listo',
  deliver: 'Entregar',
  revert: 'Volver al paso anterior',
};

@Component({
  selector: 'app-kds-board-page',
  standalone: true,
  imports: [
    PanelDatePipe,
    CommonModule,
    StickyHeaderComponent,
    IconComponent,
    BadgeComponent,
    KdsTicketCardComponent,
    KdsTicketListComponent,
    KdsTicketDetailModalComponent,
    ModalComponent,
    ButtonComponent,
    ReasonChipsComponent,
    KdsStatusConfirmModalComponent,
    KdsSessionStatusBarComponent,
    KdsVoiceBarComponent,
    UpdateNoticeComponent,
  ],
  templateUrl: './kds-board-page.component.html',
  styleUrl: './kds-board-page.component.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class KdsBoardPageComponent implements OnInit, OnDestroy {
  private readonly kdsSse = inject(KdsSseService);
  private readonly ticketsService = inject(KitchenTicketsService);
  /**
   * QUI-651 — el board es de UNA estacion. `selectedStationId` alimenta el filtro
   * de `visibleTickets`, y `canManageTickets` decide si la primera accion de
   * gestion tiene que pedir apertura de turno.
   */
  readonly stationsService = inject(KdsStationsService);
  /**
   * QUI-651 — aviso de turno. El tablero se LEE sin turno; gestionar un ticket
   * exige turno abierto. Cuando no lo hay, este signal levanta un aviso que
   * REMITE al botón "Iniciar turno" de la barra — no abre nada por su cuenta.
   *
   * Antes este mismo signal levantaba un modal con un botón "Abrir turno" que
   * abría la sesión y reintentaba la acción: la apertura colgaba del gesto de
   * tocar un ticket. De la sesión cuelga el consumo firmado del fire con su
   * costo, así que la apertura pasó a ser un acto propio del operador y tiene
   * un único origen, el botón de la barra. Por eso ya no hay ticket pendiente
   * que recordar ni reintento que hacer.
   */
  readonly sessionGateOpen = signal(false);
  readonly openingSession = signal(false);
  private readonly toastService = inject(ToastService);
  private readonly voice = inject(KdsVoiceService);
  private readonly dialogService = inject(DialogService);
  private readonly recipesService = inject(RecipesService);
  private readonly destroyRef = inject(DestroyRef);
  private readonly storeSettings = inject(StoreSettingsFacade);
  /** QUI-1301 — comandas impresas de la cocina híbrida (y física). */
  protected readonly kitchenTicketPrint = inject(KitchenTicketPrintService);
  private readonly router = inject(Router);
  private readonly authFacade = inject(AuthFacade);
  private readonly route = inject(ActivatedRoute);
  private readonly clock = inject(KdsClockService);

  /**
   * QA display: columnas visibles según la config (kds-manage-page →
   * `KdsDisplayService`). Al ocultar Entregados/Cancelados las que quedan
   * se reparten el ancho vía `flex-grow` en el SCSS.
   */
  readonly display = inject(KdsDisplayService);
  readonly visibleColumns = computed(() => {
    const columns = this.display.visibleColumns();
    // QUI-1366 — una barra que ocultó Pendientes (antes todo le llegaba en
    // Listos) la recupera mientras tenga algo por despachar: nada se pierde.
    return !columns.includes('pending') && this.pendingTickets().some(isDeliveryOnlyTicket)
      ? (['pending', ...columns] as KdsColumn[])
      : columns;
  });
  /**
   * Tickets en memoria (sin filtrar por día): todos los activos y los cerrados
   * recientes. Los demás cerrados solo están en `kdsSse.closed`.
   */
  readonly tickets = this.kdsSse.tickets;
  readonly connectionState = this.kdsSse.connectionState;
  readonly lastReconnect = this.kdsSse.lastReconnect;
  readonly lastError = this.kdsSse.lastError;
  readonly mode = this.kdsSse.mode;
  readonly consecutiveFailures = this.kdsSse.consecutiveFailures;
  /** True once a snapshot (REST eager o evento SSE) ya pobló el board. */
  readonly hasSnapshot = this.kdsSse.hasSnapshot;

  /**
   * Restaurant Suite — business-day clearing of the KDS board.
   *
   * The board must show only the CURRENT business day's tickets and
   * reset when the clock crosses the store's `ticket_closing_hour`
   * (e.g. 3 AM). We mirror the backend's `getBusinessDate` logic EXACTLY
   * (Intl date formatting on a `now - closingHour` shifted instant, NO
   * timezone-instant math) so FE and BE agree on the same YYYY-MM-DD
   * boundary without offset drift.
   */
  private readonly closingHour = computed<number>(() => {
    const value = this.storeSettings.settings()?.operations?.ticket_closing_hour;
    return typeof value === 'number' && value >= 0 && value <= 23 ? value : 3;
  });

  private readonly timezone = computed<string>(
    () => this.storeSettings.settings()?.general?.timezone || 'America/Bogota',
  );

  private readonly minute = computed(() => Math.floor(this.clock.now() / 60_000));

  /**
   * Current business date as 'YYYY-MM-DD'. Recomputed once per minute (the
   * cutoff is a whole hour), so it flips when the clock crosses `closingHour`.
   * Formula matches backend `getBusinessDate`: shift the instant back by
   * `closingHour` hours, then format the wall-clock date in the store tz.
   */
  readonly currentBusinessDate = computed<string>(() => {
    const closingHour = this.closingHour();
    const tz = this.timezone();
    const shifted = new Date(this.minute() * 60_000 - closingHour * 3_600_000);
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: tz,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(shifted);
  });

  /**
   * Tickets visible on the board: only those whose `business_date`
   * matches `currentBusinessDate`. Legacy tickets without a
   * `business_date` (null/absent) are KEPT so behavior is unchanged for
   * pre-migration data. Derived from the raw `tickets()` signal — the
   * source is never mutated.
   */
  readonly visibleTickets = computed<KitchenTicket[]>(() => {
    const isShown = this.shownHere();
    // QUI-651 — el tablero es DE UNA ESTACION. Sin este filtro, un restaurante
    // con barra + cocina caliente + postres muestra los tres flujos mezclados en
    // cada pantalla y el personal filtra a mano, que es justo el problema que el
    // ticket resuelve.
    //
    // El filtro es cliente-side sobre el stream por tienda en vez de un endpoint
    // SSE por estacion: el backend ya empuja `ticket.created` de CADA estacion
    // (los N tickets del fire), asi que cada tablero recibe todo y descarta lo
    // ajeno. Cuesta ancho de banda y no correccion; partir el canal por estacion
    // es una optimizacion posterior que no cambia lo que ve el operador.
    return this.tickets().filter(isShown);
  });

  /** ¿Este ticket (o su índice) es de la estación elegida y del día de negocio? */
  private readonly shownHere = computed(() => {
    const businessDate = this.currentBusinessDate();
    const stationId = this.stationsService.selectedStationId();
    return ({ kds_id, business_date }: Pick<KitchenTicket, 'kds_id' | 'business_date'>) => {
      if (stationId != null && kds_id != null && kds_id !== stationId) return false;
      if (business_date == null) return true; // legacy fallback: keep
      const day =
        business_date instanceof Date ? business_date.toISOString() : String(business_date);
      return day.slice(0, 10) === businessDate;
    };
  });

  // ─── QUI-1278 — filtro Todo / Por preparar / Por entregar ───────────
  readonly viewFilter = signal<KdsViewFilter>('all');
  readonly viewFilters = KDS_VIEW_FILTERS;
  /** El filtro solo aparece si hay líneas «Por entregar»: con el modo «No» no cambia nada. */
  readonly hasDeliveryItems = computed(() =>
    this.visibleTickets().some((t) =>
      (t.items ?? []).some((it) => it.is_delivery_only === true),
    ) || this.closedRefs().some((ref) => ref.has_deliveries),
  );

  /** Toques ya dibujados que el servidor aún no confirma (QUI-1396). */
  private readonly pendingTouches = signal<readonly KdsPendingTouch[]>([]);

  /** Líneas con un toque en camino: aún no se pueden entregar. */
  readonly unconfirmedItemIds = computed<ReadonlySet<number>>(
    () =>
      new Set(
        this.pendingTouches().flatMap(({ touch }) =>
          touch.kind === 'item' ? [touch.itemId] : [],
        ),
      ),
  );

  /** QUI-1458 — «Entregas automáticas» encendida en la tienda. */
  readonly autoDelivery = computed(
    () => this.storeSettings.settings()?.restaurant?.auto_delivery === true,
  );

  /** QUI-1505 — qué pedidos entrega la cocina; cambia en vivo, sin recargar. */
  readonly deliverableTypes = computed(
    () =>
      this.kdsSse.deliverableTypes() ??
      resolveKdsDeliverableTypes(
        this.storeSettings.settings()?.restaurant?.kds_deliverable_types,
      ),
  );

  /** Tickets que se acaban de entregar solos y siguen unos segundos en «Listos». */
  readonly autoDeliveredIds = this.kdsSse.autoDelivered;

  /** El ticket como se dibuja: el confirmado más los toques que van en camino. */
  private withTouches(ticket: KitchenTicket): KitchenTicket {
    return this.pendingTouches()
      .filter((pending) => pending.ticketId === ticket.id)
      .reduce(applyTouch, ticket);
  }

  /**
   * `visibleTickets` + toques en camino + filtro de vista. La voz sigue leyendo
   * `visibleTickets` completo: anuncia solo lo confirmado.
   */
  readonly boardTickets = computed<KitchenTicket[]>(() => {
    const mode = this.viewFilter();
    const autoDelivered = this.autoDeliveredIds();
    const all = this.visibleTickets().map((t) =>
      autoDelivered.has(t.id) && t.status === 'delivered'
        ? { ...t, status: 'ready' as const }
        : this.withTouches(t),
    );
    if (mode === 'all') return all;
    if (mode === 'prepare') {
      return all.filter((t) => (t.items ?? []).some((it) => !it.is_delivery_only));
    }
    return all.filter((t) =>
      (t.items ?? []).some(
        (it) =>
          it.is_delivery_only === true &&
          (it.status === 'pending' || it.status === 'in_preparation' || it.status === 'ready'),
      ),
    );
  });

  setViewFilter(filter: KdsViewFilter): void {
    this.viewFilter.set(filter);
  }

  /**
   * Tickets por columna. `sameTickets` evita rehacer una columna cuando el
   * evento fue de otra: solo se redibuja la que cambió.
   */
  readonly pendingTickets = this.activeColumn('pending');
  readonly inPreparationTickets = this.activeColumn('in_preparation');
  readonly readyTickets = this.activeColumn('ready');
  /** Only delivered tickets — kept separate from cancelled (green column). */
  readonly deliveredTickets = this.closedColumn('delivered');
  /** Only cancelled/voided tickets (red column). */
  readonly cancelledTickets = this.closedColumn('cancelled');

  /**
   * Los activos, en orden de envío: el más viejo arriba. R48: antes, lo que la
   * estación ya puede entregar; al final, lo que espera al mesero.
   */
  private activeColumn(status: 'pending' | 'in_preparation' | 'ready') {
    return computed(
      () => {
        const types = this.deliverableTypes();
        return this.boardTickets()
          .filter((t) => t.status === status)
          .sort(
            (a, b) =>
              ticketDeliveryRank(a, types) - ticketDeliveryRank(b, types) ||
              (toTime(a.fired_at) || 0) - (toTime(b.fired_at) || 0) ||
              a.id - b.id,
          );
      },
      { equal: sameTickets },
    );
  }

  /** Los cerrados, del más reciente al más viejo: abajo sigue «Ver más». */
  private closedColumn(status: KdsClosedTicketRef['status']) {
    return computed(
      () =>
        this.boardTickets()
          .filter((t) => t.status === status)
          .sort(newestFirst),
      { equal: sameTickets },
    );
  }

  /** Índice de los cerrados del día en esta estación, del más reciente al más viejo. */
  private readonly closedRefs = computed(() =>
    [...this.kdsSse.closed().values()].filter(this.shownHere()).sort(newestFirst),
  );

  /** Los que faltan por traer en Entregados y Cancelados, según el filtro de vista. */
  private readonly closedNotLoaded = computed(() => {
    const mode = this.viewFilter();
    const loaded = new Set(this.tickets().map((t) => t.id));
    const missing: Record<KdsClosedTicketRef['status'], number[]> = {
      delivered: [],
      cancelled: [],
    };
    for (const ref of this.closedRefs()) {
      // «Por entregar» solo muestra líneas que esperan: un cerrado no tiene.
      if (mode === 'deliver' || (mode === 'prepare' && !ref.has_dishes)) continue;
      if (!loaded.has(ref.id)) missing[ref.status].push(ref.id);
    }
    return missing;
  });

  /** Total REAL por columna: los cerrados cuentan aunque no estén en memoria. */
  readonly columnCounts = computed<Record<KdsColumn, number>>(() => ({
    pending: this.pendingTickets().length,
    in_preparation: this.inPreparationTickets().length,
    ready: this.readyTickets().length,
    delivered: this.deliveredTickets().length + this.closedNotLoaded().delivered.length,
    cancelled: this.cancelledTickets().length + this.closedNotLoaded().cancelled.length,
  }));

  readonly loadingMore = signal<KdsColumn | null>(null);

  /** Cuántos cerrados quedan por traer en esa columna (0 en las activas). */
  remainingIn(column: KdsColumn): number {
    return column === 'delivered' || column === 'cancelled'
      ? this.closedNotLoaded()[column].length
      : 0;
  }

  canShowLess(column: KdsColumn): boolean {
    return (
      (column === 'delivered' || column === 'cancelled') &&
      this.ticketsForColumn(column).length > KDS_CLOSED_RECENT
    );
  }

  /** «Ver más»: pide al servidor los siguientes cerrados del día. */
  async showMore(column: KdsColumn): Promise<void> {
    if ((column !== 'delivered' && column !== 'cancelled') || this.loadingMore()) return;
    this.loadingMore.set(column);
    try {
      await this.kdsSse.loadClosed(this.closedNotLoaded()[column].slice(0, KDS_CLOSED_PAGE));
    } catch {
      this.toastService.error('No se pudieron traer más tickets. Inténtalo de nuevo.');
    } finally {
      this.loadingMore.set(null);
    }
  }

  showLess(column: KdsColumn): void {
    if (column === 'delivered' || column === 'cancelled') this.kdsSse.collapseClosed(column);
  }

  /** Track which ticket ids are mid-mutation so cards can disable buttons. */
  readonly mutatingIds = signal<Set<number>>(new Set());
  /** QUI-1327 — platos con una marca en vuelo (no bloquean a sus hermanos). */
  readonly mutatingItemIds = signal<ReadonlySet<number>>(new Set<number>());

  /**
   * Baseline por ticket capturado al iniciar la mutación. El spinner se
   * mantiene hasta que el board recibe el evento SSE de ese ticket (su
   * `status`/`updated_at` cambia respecto al baseline) o hasta que vence
   * el fallback por timeout. Ver `runMutation` y el effect reconciliador.
   */
  private readonly mutationBaselines = new Map<
    number,
    { status: KitchenTicket['status']; updatedAt: string | null }
  >();
  /** Handles de los timeouts de seguridad por ticket (fallback SSE). */
  private readonly mutationTimeouts = new Map<
    number,
    ReturnType<typeof setTimeout>
  >();
  /** Tiempo máximo que el spinner espera al SSE antes de auto-liberarse. */
  private static readonly MUTATION_SSE_TIMEOUT_MS = 5_000;
  /** Dos toques tan seguidos en lo mismo son un doble toque: solo cuenta el primero. */
  private static readonly DOUBLE_TAP_MS = 700;
  /**
   * QUI-1504 — tras confirmar, insistir en el mismo punto no toca lo que quedó debajo.
   * Solo aplica con la confirmación encendida; un toque en otro lugar lo termina.
   */
  private static readonly REPEATED_TAP_MS = 5_000;
  /** El último «Iniciar», «Listo» o plato tocado. */
  private lastTap: { ticketId: number; itemId?: number; at: number } | null = null;
  /** Dónde fue el clic en curso, y dónde el último que envió un cambio. */
  private currentPoint: TapPoint | null = null;
  private sentPoint: (TapPoint & { ms: number }) | null = null;

  // ─── Restaurant Suite — Fase K Gap 4: detail modal state ───────
  /** id of the ticket currently shown in the detail modal (null = closed). */
  private readonly selectedTicketId = signal<number | null>(null);
  readonly detailModal = viewChild(KdsTicketDetailModalComponent);
  /**
   * Deep-link target (`?ticket=<kitchen_ticket_id>`) desde el detalle de
   * orden. El ticket puede no estar aún en `tickets()` al cargar (snapshot
   * en vuelo), así que guardamos el id y un effect abre el modal cuando ese
   * ticket aparece. Se limpia tras abrir.
   */
  private readonly pendingDeepLinkTicketId = signal<number | null>(null);
  readonly detailOpen = computed(() => this.selectedTicketId() != null);
  /** El ticket tal como se abrió: un enlace directo puede traer uno que no está en memoria. */
  private readonly openedTicket = signal<KitchenTicket | null>(null);
  /**
   * Live ticket from the SSE-fed `tickets()` signal. Re-evaluates on
   * every ticket.* event so the modal updates in real time without
   * subscribing to the stream itself. Si el ticket sale de memoria con el
   * detalle abierto (cerrado viejo), queda lo último que se vio.
   */
  readonly detailTicket = linkedSignal<
    { id: number | null; live: KitchenTicket | null },
    KitchenTicket | null
  >({
    source: () => {
      const id = this.selectedTicketId();
      const ticket = this.tickets().find((t) => t.id === id);
      return { id, live: ticket ? this.withTouches(ticket) : null };
    },
    computation: ({ id, live }, previous) => {
      if (id == null || live) return live;
      const last = previous?.value;
      if (last?.id === id) return last;
      const opened = untracked(this.openedTicket);
      return opened?.id === id ? opened : null;
    },
  });
  /** Whether the modal's selected ticket is mid-mutation. */
  readonly detailMutating = computed(() => {
    const id = this.selectedTicketId();
    return id != null && this.isMutating(id);
  });

  /** Open the detail modal for a given ticket. */
  openDetail(ticket: KitchenTicket): void {
    this.detailModal()?.invalidateRecipeCache();
    this.openedTicket.set(ticket);
    this.selectedTicketId.set(ticket.id);
  }

  private openFromServer(ticketId: number): void {
    this.ticketsService
      .getTicketsByIds([ticketId])
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: ([ticket]) => {
          if (ticket) this.openDetail(ticket);
        },
        error: () => this.toastService.error('No se pudo abrir el ticket. Inténtalo de nuevo.'),
      });
  }

  /** Close the detail modal. */
  closeDetail(): void {
    this.selectedTicketId.set(null);
    this.openedTicket.set(null);
  }

  /**
   * Deep-link a la creación de receta del plato exacto que bloquea el
   * ticket (`recipes/new?product_id=…&product_variant_id=…`). Emitido por la
   * card y por el modal de detalle cuando el operador pulsa "Crear receta"
   * en un item sin receta.
   *
   * Recetas-por-variante: la línea que bloquea el ticket puede ser una
   * VARIANTE («Pollo Picante»), no el producto base. Sin propagar
   * `product_variant_id`, el formulario abría preseleccionando el producto y,
   * si ese producto ya tenía receta BASE, el guardado chocaba contra el
   * índice parcial `recipes_product_base_uq` y el usuario recibía un error de
   * duplicado en vez de crear la receta de la variante que le falta.
   *
   * El parámetro SÓLO viaja cuando la línea trae variante: el plato sin
   * variantes navega con el mismo query param de siempre, sin cambio alguno.
   */
  onCreateRecipe(item: KitchenTicketItem): void {
    const variantId = item.product_variant_id ?? null;
    this.stashPendingRecipeReturn(item);
    void this.router.navigate(['/admin/restaurant-ops/recipes/new'], {
      queryParams:
        variantId != null
          ? { product_id: item.product_id, product_variant_id: variantId }
          : { product_id: item.product_id },
    });
  }

  /**
   * Restaurant Suite — paso 4 recetas-kds: "Ver receta / Reactivarla".
   *
   * El snapshot del ticket ya trae el id de la receta INACTIVA del par exacto
   * (ver `itemInactiveRecipeId`), así que el deep-link va al formulario de
   * EDICIÓN (`recipes/:id/edit`) donde el operador la reactiva — no a `new`,
   * que chocaría contra el 409 fantasma. Si el snapshot no revela inactiva
   * (caso borde: el include no viajó), se cae a la lista de recetas.
   */
  onViewRecipe(item: KitchenTicketItem): void {
    this.stashPendingRecipeReturn(item);
    const inactiveId = itemInactiveRecipeId(item);
    if (inactiveId != null) {
      // Con permiso de edición entra directo al formulario (`?mode=edit`) para
      // reactivar; sin él, abre la ficha de lectura: mandar a cocina/mesero a
      // `:id/edit` solo les daría un 403 al guardar.
      if (this.authFacade.hasPermission('store:recipes:update')) {
        void this.router.navigate(
          ['/admin/restaurant-ops/recipes', inactiveId, 'edit'],
          { queryParams: { mode: 'edit' } },
        );
        return;
      }
      void this.router.navigate(['/admin/restaurant-ops/recipes', inactiveId]);
      return;
    }
    void this.router.navigate(['/admin/restaurant-ops/recipes']);
  }

  /**
   * Paso 4 recetas-kds: recuerda a QUÉ ticket volver tras el formulario de
   * receta. `sessionStorage` (no un signal) porque navegar al formulario
   * DESTRUYE este componente — el signal moriría con él y el retorno llegaría
   * a una instancia nueva vía `ngOnInit` → `consumePendingRecipeReturn`.
   */
  private static readonly PENDING_RECIPE_KEY = 'kds:pending-recipe-ticket';

  private stashPendingRecipeReturn(item: KitchenTicketItem): void {
    try {
      const ticketId = this.findTicketIdForItem(item);
      sessionStorage.setItem(
        KdsBoardPageComponent.PENDING_RECIPE_KEY,
        JSON.stringify({
          ticketId,
          productId: item.product_id,
          variantId: item.product_variant_id ?? null,
        }),
      );
    } catch {
      // sessionStorage no disponible (SSR/prerender): el snapshot de
      // `ngOnInit` ya cubre el retorno; el re-resolve es best-effort.
    }
  }

  /** Lee y limpia el retorno pendiente (one-shot). `null` = nada pendiente. */
  private consumePendingRecipeReturn(): {
    ticketId: number | null;
    productId?: number;
    variantId?: number | null;
  } | null {
    try {
      const raw = sessionStorage.getItem(
        KdsBoardPageComponent.PENDING_RECIPE_KEY,
      );
      if (!raw) return null;
      sessionStorage.removeItem(KdsBoardPageComponent.PENDING_RECIPE_KEY);
      const parsed = JSON.parse(raw) as {
        ticketId?: unknown;
        productId?: unknown;
        variantId?: unknown;
      };
      return {
        ticketId:
          typeof parsed?.ticketId === 'number' ? parsed.ticketId : null,
        productId:
          typeof parsed?.productId === 'number' ? parsed.productId : undefined,
        variantId:
          typeof parsed?.variantId === 'number' ? parsed.variantId : null,
      };
    } catch {
      return null;
    }
  }

  private findTicketIdForItem(item: KitchenTicketItem): number | null {
    const found = this.tickets().find((t) =>
      (t.items ?? []).some((it) => it.id === item.id),
    );
    return found?.id ?? null;
  }

  /**
   * Paso 4 recetas-kds: re-resuelve las recetas de UN ticket contra el
   * backend fresco (`GET by-product` con `variant_id`) y parcha el snapshot
   * en memoria para que la card deje de pintar "sin receta".
   *
   * El board congela el snapshot al fire y la creación/restauración de la
   * receta NO emite ningún evento `ticket.*` por SSE — sin este re-fetch el
   * badge mentiría hasta el próximo cambio de estado. Si se especifica
   * `ticketId`, se refrescan todos los items de ese ticket (para reflejar
   * cambios a recetas existentes); si `ticketId` es null, solo se consulta por
   * los items que todavía se ven sin receta activa.
   */
  refreshTicketRecipes(ticketId: number | null): void {
    const ticket =
      ticketId != null
        ? this.tickets().find((t) => t.id === ticketId) ?? null
        : null;
    const targetTickets =
      ticketId != null ? (ticket ? [ticket] : []) : this.tickets();
    const candidates = targetTickets
      .flatMap((t) => t.items ?? [])
      // QUI-1278 — una línea «Por entregar» no tiene receta que refrescar.
      .filter((item) => !item.is_delivery_only)
      .filter((item) => ticketId != null || !itemHasActiveRecipe(item));
    if (candidates.length === 0) return;

    forkJoin(
      candidates.map((item) =>
        this.recipesService
          .getByProduct(item.product_id, item.product_variant_id ?? null)
          .pipe(catchError(() => of(null))),
      ),
    )
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((recipes) => {
        const resolvedByPair = new Map<string, { id: number; product_variant_id: number | null }>();
        for (const recipe of recipes) {
          if (recipe?.id == null) continue;
          const key =
            recipe.product_variant_id != null
              ? `${recipe.product_id}:${recipe.product_variant_id}`
              : `${recipe.product_id}`;
          resolvedByPair.set(key, {
            id: recipe.id,
            product_variant_id: recipe.product_variant_id ?? null,
          });
        }
        if (resolvedByPair.size === 0) return;

        let patched = 0;
        this.kdsSse.tickets.update((list) =>
          list.map((t) => {
            if (ticketId != null && t.id !== ticketId) return t;
            let changed = false;
            const items = (t.items ?? []).map((it) => {
              if (itemHasActiveRecipe(it)) return it;
              const key =
                it.product_variant_id != null
                  ? `${it.product_id}:${it.product_variant_id}`
                  : `${it.product_id}`;
              const resolved = resolvedByPair.get(key);
              if (!resolved) return it;
              changed = true;
              patched += 1;
              return {
                ...it,
                product: {
                  ...it.product,
                  id: it.product?.id ?? it.product_id,
                  name: it.product?.name ?? `Producto #${it.product_id}`,
                  recipes: [
                    ...(it.product?.recipes ?? []),
                    {
                      id: resolved.id,
                      is_active: true,
                      product_variant_id: resolved.product_variant_id,
                    },
                  ],
                },
              };
            });
            return changed ? { ...t, items } : t;
          }),
        );
        if (patched > 0) {
          this.toastService.success(
            'Receta sincronizada — el plato ya muestra su receta',
          );
        }
      });
  }

  /** La voz revisa los demorados cada 5 s; los cambios de estado, al instante. */
  private readonly voiceNow = computed(() => Math.floor(this.clock.now() / 5_000) * 5_000);

  /**
   * Previous connection state, used by the reconnection effect to detect
   * the failure → open transition without firing on the initial connect.
   */
  private readonly prevState = signal<KdsConnectionState>('idle');

  /**
   * Previous business date, used by the rollover effect to detect the
   * day boundary crossing without firing on the very first run. `null`
   * means "not yet seeded".
   */
  private readonly prevBusinessDate = signal<string | null>(null);

  /** Connection indicator label + color for the header chip. */
  readonly connectionLabel = computed(() => {
    switch (this.connectionState()) {
      case 'idle':
        return 'Inactivo';
      case 'connecting':
        return 'Conectando…';
      case 'open':
        return 'En vivo';
      case 'reconnecting':
        return 'Reconectando…';
      case 'error':
        return 'Sin conexión';
      case 'closed':
        return 'Sin conexión';
    }
  });

  readonly connectionVariant = computed<'success' | 'warning' | 'error' | 'neutral'>(() => {
    switch (this.connectionState()) {
      case 'open':
        return 'success';
      case 'connecting':
      case 'reconnecting':
        return 'warning';
      case 'error':
      case 'closed':
        return 'error';
      default:
        return 'neutral';
    }
  });

  /**
   * True while we are establishing the very first connection and have no
   * tickets yet — used to show a "Conectando a cocina…" loader instead of
   * a blank board with empty columns.
   */
  readonly isManualMode = computed(() => this.mode() === 'manual');

  /** QUI-1368 — «En vivo» solo si de verdad está conectado. */
  readonly modeLabel = computed(() => this.isManualMode() ? 'Manual' : this.connectionLabel());

  readonly modeIcon = computed(() => this.isManualMode() ? 'wifi-off' : 'radio');

  readonly showInitialLoading = computed(() => {
    const s = this.connectionState();
    // Una vez que cualquier snapshot (REST eager o SSE) llegó, dejamos de
    // mostrar el loader aunque el resultado sea 0 tickets — si no, un board
    // legítimamente vacío con el SSE caído quedaría en "Conectando…" para
    // siempre. `hasSnapshot` es la señal definitiva de "ya sé qué mostrar".
    return (
      (s === 'idle' || s === 'connecting') &&
      this.tickets().length === 0 &&
      !this.hasSnapshot()
    );
  });

  constructor() {
    this.watchFullscreenChanges();
    this.ignoreRepeatedTaps();

    // QUI-1272 — la voz mira lo MISMO que se ve: los tickets de la estación y
    // del día que muestra el tablero. Los cambios los deduce `KdsVoiceService`;
    // aquí solo se le pasa el estado vigente.
    this.voice.enter(this.kdsSse.snapshotVersion());
    effect(() => {
      const view = {
        stationId: this.stationsService.selectedStationId(),
        snapshotVersion: this.kdsSse.snapshotVersion(),
        tickets: this.visibleTickets(),
        closed: this.kdsSse.closed(),
        businessDate: this.currentBusinessDate(),
        now: this.voiceNow(),
        available: this.voice.available(),
        autoDelivery: this.autoDelivery(),
        deliverableTypes: this.deliverableTypes(),
      };
      untracked(() => this.voice.observe(view));
    });

    // Toast when the stream recovers from a failure. We track the previous
    // state in a signal and only fire on (error|reconnecting) → open, never
    // on the initial idle/connecting → open handshake.
    effect(() => {
      const current = this.connectionState();
      // Read + write prevState OUTSIDE tracking so this effect only
      // re-runs when connectionState changes — never because of its own
      // write (which would otherwise loop).
      const previous = untracked(this.prevState);
      if (
        current === 'open' &&
        (previous === 'error' || previous === 'reconnecting')
      ) {
        this.toastService.success('Conexión restablecida', 'Cocina en vivo');
      }
      untracked(() => this.prevState.set(current));
    });

    // Reconciliador de mutaciones: observa `tickets()` y libera el
    // spinner de cada id pendiente cuando ese ticket cambia respecto al
    // baseline capturado en `beginMutation` (es decir, cuando llegó el
    // evento SSE). El fallback por timeout en `beginMutation` cubre el
    // caso de que el SSE nunca llegue. Resuelve la condición de carrera
    // del antiguo `next` optimista.
    effect(() => {
      const list = this.tickets();
      if (this.mutationBaselines.size === 0) return;
      untracked(() => {
        for (const [id, baseline] of this.mutationBaselines) {
          const ticket = list.find((t) => t.id === id);
          if (!ticket) continue; // aún no reconciliado
          const changed =
            ticket.status !== baseline.status ||
            this.normalizeTs(ticket.updated_at) !== baseline.updatedAt;
          if (changed) {
            this.finishMutation(id);
          }
          // El servidor ya dijo cómo quedó el ticket: manda eso y no el toque.
          if (ticket.status !== baseline.status) {
            this.pendingTouches.update((list) =>
              list.filter((p) => p.ticketId !== id || p.touch.kind === 'item'),
            );
          }
        }
      });
    });

    // QUI-1504 — el ticket ya quedó como se confirmó, aunque la respuesta se haya
    // perdido: no hay nada que avisar ni que esperar.
    effect(() => {
      const list = this.tickets();
      const settled = this.confirmSends().filter((send) => {
        const ticket = list.find((t) => t.id === send.ticketId);
        return !!ticket && isSettled(ticket, send);
      });
      untracked(() => settled.forEach((send) => this.forgetSend(send.id)));
    });

    // Day rollover: when `currentBusinessDate` flips (the clock crossed
    // the store's `ticket_closing_hour`), drop the previous day's
    // SSE-held tickets by re-snapshotting from the backend, which now
    // returns only the current business day. We DON'T fire on the very
    // first run (seeding `prevBusinessDate`), only on an actual change.
    effect(() => {
      const today = this.currentBusinessDate();
      const previous = untracked(this.prevBusinessDate);
      untracked(() => this.prevBusinessDate.set(today));
      if (previous === null) return; // skip initial seed
      if (previous === today) return; // no boundary crossed
      // Rebuild the in-memory set from the backend for the new day.
      this.kdsSse.refreshSnapshot(120).catch(() => {
        // Silencioso: el SSE/polling reconciliará en el siguiente evento.
      });
    });

    // Deep-link desde el detalle de orden (`?ticket=<id>`): abre el modal de
    // ese ticket en cuanto aparece en `tickets()` (cubre la carrera con el
    // snapshot en vuelo). Se limpia el target tras abrir para no reabrir.
    effect(() => {
      const targetId = this.pendingDeepLinkTicketId();
      if (targetId == null) return;
      const found = this.tickets().find((t) => t.id === targetId);
      // Un cerrado viejo de hoy no está en memoria: se pide al servidor.
      if (!found && !this.kdsSse.closed().has(targetId)) return;
      untracked(() => {
        this.pendingDeepLinkTicketId.set(null);
        if (found) this.openDetail(found);
        else this.openFromServer(targetId);
      });
    });

    // QUI-XXX — HEARTBEAT.
    //
    // El board envía un heartbeat POST /kds-sessions/:id/heartbeat cada 60s
    // mientras hay una sesión abierta QUE ES NUESTRA. El servidor refresca
    // `last_seen_at` mientras esté fresca; cuando expira (>5min sin
    // actividad), el guard de mutación cierra la sesión silenciosamente y
    // libera la estación.
    //
    // NO envía heartbeat cuando la sesión la abrió otro operador: el caller
    // no es dueño y el backend rechazaría con KDS_STATION_LOCKED. En ese
    // estado el board queda en modo SOLO LECTURA y lo refleja la barra
    // con el badge "Reclamada por".
    //
    // `onCleanup` limpia el timer cuando la sesión cambia (cierre manual,
    // lazy-expiry, cambio de estación) y también al salir del tablero.
    effect((onCleanup) => {
      const session = this.stationsService.openSession();
      const mine = this.stationsService.sessionOpenedByMe();
      const kdsId = this.stationsService.selectedStationId();

      if (session == null || mine !== true || kdsId == null) return;

      const sessionId = session.id;
      const heartbeatHandle = setInterval(() => {
        this.stationsService
          .heartbeat(sessionId)
          .pipe(takeUntilDestroyed(this.destroyRef))
          .subscribe({
            error: () => {
              // El heartbeat falla cuando la sesión se cerró entre un ciclo
              // y el siguiente (lazy expiry o cierre remoto). El próximo
              // `refreshOpenSession` desde el padre la verá null y la UI
              // bajará al estado "sin turno". No hace falta reintentar: el
              // error ya es señal de cierre.
            },
          });
      }, 60_000);
      onCleanup(() => clearInterval(heartbeatHandle));
    });
  }

  ngOnInit(): void {
    // Pintura inicial inmediata vía REST `/snapshot` (la ruta que SÍ
    // funciona aunque el handshake del SSE falle): el board no debe quedar
    // vacío en "Conectando…" esperando el evento `snapshot` del stream. El
    // `connect()` abre el SSE en paralelo y, cuando llega su propio
    // snapshot/eventos, reconcilia por id. Catch silencioso: si el REST
    // falla, el SSE (o el botón Refrescar) cubre la carga.
    //
    // Paso 4 recetas-kds: tras el snapshot se consume el retorno pendiente
    // del formulario de receta (ver `stashPendingRecipeReturn`) — si el
    // operador viene de crear/reactivar, el ticket se re-resuelve contra el
    // backend fresco en vez de seguir pintando "sin receta".
    this.kdsSse
      .refreshSnapshot(120)
      .then(() => {
        const pending = this.consumePendingRecipeReturn();
        if (pending) {
          this.detailModal()?.invalidateRecipeCache(
            pending.productId,
            pending.variantId,
          );
          this.refreshTicketRecipes(pending.ticketId);
        }
      })
      .catch(() => {
        /* el SSE/polling reconciliará */
      });
    // Misma re-resolución cuando el board YA está montado y el router vuelve
    // a él (reuso de ruta sin ngOnInit): el retorno pendiente se atiende
    // contra el snapshot vigente sin refetch completo.
    this.router.events
      .pipe(
        filter((e): e is NavigationEnd => e instanceof NavigationEnd),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe((e) => {
        if (!e.urlAfterRedirects.startsWith('/admin/restaurant-ops/kds')) {
          return;
        }
        const pending = this.consumePendingRecipeReturn();
        if (!pending) return;
        this.detailModal()?.invalidateRecipeCache(
          pending.productId,
          pending.variantId,
        );
        if (pending.ticketId != null) {
          this.refreshTicketRecipes(pending.ticketId);
        } else {
          this.kdsSse
            .refreshSnapshot(120)
            .then(() => this.refreshTicketRecipes(null))
            .catch(() => {});
        }
      });
    this.kdsSse.connect(120);

    // QUI-651 — cargar estaciones y, si ya hay una elegida, su turno abierto.
    // `loadStations` autoselecciona cuando hay UNA sola activa, asi que el caso
    // comun entra directo al tablero sin pantalla intermedia.
    this.stationsService
      .loadStations()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          const id = this.stationsService.selectedStationId();
          if (id != null) this.refreshStationSession(id);
        },
        // Silencioso: sin estaciones el tablero sigue leyendose; lo que se cae es
        // la gestion, y de eso ya avisa el gate de turno con su propio mensaje.
        error: () => {},
      });

    this.clock.start();

    // Deep-link `?ticket=<kitchen_ticket_id>` desde el detalle de orden.
    const rawTicket = this.route.snapshot.queryParamMap.get('ticket');
    const ticketId = rawTicket ? Number(rawTicket) : NaN;
    if (Number.isFinite(ticketId)) {
      this.pendingDeepLinkTicketId.set(ticketId);
    }
  }

  ngOnDestroy(): void {
    this.kdsSse.disconnect();
    // Desconectado no se entera de cambios: al volver no puede mandar lo viejo.
    this.kdsSse.confirmStatusChange.set(null);
    this.kdsSse.deliverableTypes.set(null);
    this.voice.leave();
    this.clock.stop();
    // Limpia los timeouts de seguridad de mutaciones que quedaron en vuelo.
    for (const handle of this.mutationTimeouts.values()) {
      clearTimeout(handle);
    }
    this.mutationTimeouts.clear();
    this.mutationBaselines.clear();
  }

  /**
   * Refresca manualmente vía REST /snapshot sin tocar la conexión
   * SSE. Útil cuando mode==='manual' (no llega nada por SSE) o
   * cuando el operador quiere forzar sync.
   */
  forceRefresh(): void {
    this.kdsSse
      .refreshSnapshot(120)
      .then(() => {
        this.toastService.success('KDS sincronizado');
      })
      .catch((err: unknown) => {
        this.toastService.error(
          typeof err === 'string' ? err : 'Error al sincronizar el KDS',
        );
      });
  }

  refresh(): void {
    this.kdsSse.reset();
    this.kdsSse.connect(120);
  }

  /**
   * QUI-XXX — toma forzada del control de la estación cuando la sesión la
   * abrió otro operador y el caller es owner/admin/super_admin.
   *
   * Refleja la decisión de Nancy: la toma es EXPLÍCITA, nunca implícita en
   * una mutación de ticket. La razón es preservar el rastro de auditoría
   * (`force_taken_by_user_id` sobre la sesión cerrada): si la toma es
   * perezosa en `assertCanMutateStationTicket`, el caller la sufre sin ver
   * que está tomándole el turno a otro, y la sesión cerrada del dueño
   * anterior queda con la huella correcta — pero el comportamiento en la
   * UI queda raro. Hacerla explícita vía botón es más transparente.
   *
   * El backend cierra la sesión ajena y abre la nueva en una sola
   * transacción (`kds-sessions.service.forceTake`), el partial unique
   * `kds_sessions_one_open_per_kds` queda protegido. La señal
   * `openSession` queda apuntando a la sesión nueva vía el `tap` del
   * servicio.
   */
  onForceTake(): void {
    const stationId = this.stationsService.selectedStationId();
    if (stationId == null) return;

    this.stationsService
      .forceTake(stationId)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (session) => {
          this.toastService.success(
            `Control de ${session.kds?.name ?? 'la estación'} transferido a tu usuario.`,
          );
        },
        error: (err: unknown) =>
          this.toastService.error(
            typeof err === 'string' ? err : 'No se pudo tomar el control de la estación',
          ),
      });
  }

  onHeaderAction(id: string): void {
    // QUI-651 — acceso a la configuracion de estaciones y turnos. Sin esta
    // entrada la pantalla existe y nadie llega a ella.
    // QUI-651 — pantalla completa real: se oculta el layout entero (sidebar y
    // header incluidos) porque un KDS vive en una pantalla colgada en la cocina y
    // cada pixel de cromo administrativo es espacio que no muestra tickets.
    //
    // El detalle de COMO se hace vive en `toggleFullscreen`: el clic de este boton
    // es el gesto de usuario que la Fullscreen API exige, y por eso el toggle no
    // puede dispararse desde ningun otro lado (un efecto o un temporizador seria
    // rechazado por el navegador).
    if (id === 'fullscreen') {
      void this.toggleFullscreen();
      return;
    }
    // QUI-651 — cerrar el turno DESDE el tablero, que es donde esta el cocinero.
    // Obligarlo a navegar a configuracion para cerrar su propio turno seria absurdo,
    // y era el hueco que quedaba: la apertura estaba y el cierre no.
    if (id === 'close-session') {
      const session = this.stationsService.openSession();
      if (!session) return;
      this.stationsService
        .closeSession(session.id)
        .pipe(takeUntilDestroyed(this.destroyRef))
        .subscribe({
          next: () => this.toastService.success('Turno cerrado'),
          error: (err: unknown) =>
            this.toastService.error(
              typeof err === 'string' ? err : 'No se pudo cerrar el turno',
            ),
        });
      return;
    }
    if (id === 'refresh') {
      this.forceRefresh();
    } else if (id === 'reconnect') {
      // Reset duro: limpia el modo manual, resetea contadores y reconecta SSE.
      this.kdsSse.reset();
      this.kdsSse.connect(120);
    }
  }

  // ─── helpers for the template ──────────────────────────────────────

  ticketsForColumn(column: KdsColumn): KitchenTicket[] {
    switch (column) {
      case 'pending':
        return this.pendingTickets();
      case 'in_preparation':
        return this.inPreparationTickets();
      case 'ready':
        return this.readyTickets();
      case 'delivered':
        return this.deliveredTickets();
      case 'cancelled':
        return this.cancelledTickets();
    }
  }

  columnTitle(column: KdsColumn): string {
    switch (column) {
      case 'pending':
        return 'Pendientes';
      case 'in_preparation':
        return 'En preparación';
      case 'ready':
        return 'Listos';
      case 'delivered':
        return 'Entregados';
      case 'cancelled':
        return 'Cancelados';
    }
  }

  /**
   * Lucide icon per column/status — shown inside the solid header bar.
   * Pairs the status color with a semantic glyph so the kitchen reads the
   * column at a glance from across the line.
   */
  columnIcon(column: KdsColumn): string {
    switch (column) {
      case 'pending':
        return 'clock';
      case 'in_preparation':
        return 'flame';
      case 'ready':
        return 'circle-check';
      case 'delivered':
        return 'check-check';
      case 'cancelled':
        return 'circle-x';
    }
  }

  /** También mientras un toque en un plato ya movió el ticket de columna sin confirmar. */
  isMutating(id: number): boolean {
    if (this.mutatingIds().has(id)) return true;
    if (this.confirmSends().some((send) => send.ticketId === id && send.state === 'sending')) {
      return true;
    }
    if (!this.pendingTouches().some((pending) => pending.ticketId === id)) return false;
    const ticket = this.tickets().find((t) => t.id === id);
    return !!ticket && this.withTouches(ticket).status !== ticket.status;
  }

  isReconnecting(): boolean {
    const s = this.connectionState();
    return s === 'reconnecting' || s === 'connecting';
  }

  // ─── ticket mutations ──────────────────────────────────────────────

  /**
   * «Iniciar»: con la confirmación encendida abre la ventana (QUI-1457); apagada,
   * cambia de un toque. El servidor exige lo mismo en los dos casos.
   */
  startTicket(ticket: KitchenTicket): void {
    this.lastTap = { ticketId: ticket.id, at: Date.now() };
    if (this.confirmsStatusChange()) {
      this.openStatusConfirm(ticket, 'start');
      return;
    }
    this.runMutation(ticket.id, () => this.ticketsService.start(ticket.id), { kind: 'start' });
  }

  // ─── QUI-1457 / QUI-1504 — ventana para confirmar cada cambio de estado ──

  /** Ajuste de la tienda: encendido salvo que lo hayan apagado. */
  private readonly confirmsStatusChange = computed(
    () =>
      this.kdsSse.confirmStatusChange() ??
      this.storeSettings.settings()?.restaurant?.kds_confirm_status_change !== false,
  );
  readonly statusConfirm = signal<KdsStatusConfirm | null>(null);
  /** Aviso dentro de la ventana: el toque repetido no se tomó como confirmación. */
  readonly confirmNotice = signal<string | null>(null);
  /** Dónde se tocó para abrir la ventana. */
  private openedPoint: TapPoint | null = null;

  /** Cambios confirmados que van en camino o que no se guardaron. */
  private readonly confirmSends = signal<readonly KdsConfirmSend[]>([]);
  private lastSendId = 0;
  /** Los que no se guardaron: el tablero los avisa y deja reintentar. */
  readonly unsavedChanges = computed(() =>
    this.confirmSends()
      .filter((send) => send.state !== 'sending')
      .map((send) => ({ ...send, canRetry: this.canRetry(send) })),
  );

  /** El ticket de la ventana, en vivo. Si sale de memoria queda el último, ya cerrado. */
  readonly confirmTicket = linkedSignal<
    {
      id: number | null;
      live: KitchenTicket | null;
      opened?: KitchenTicket;
      closed?: KdsClosedTicketRef;
    },
    KitchenTicket | null
  >({
    source: () => {
      const open = this.statusConfirm();
      const id = open?.ticket.id ?? null;
      const ticket = this.tickets().find((t) => t.id === id);
      return {
        id,
        live: ticket ? this.withTouches(ticket) : null,
        opened: open?.ticket,
        closed: id == null ? undefined : this.kdsSse.closed().get(id),
      };
    },
    computation: ({ id, live, opened, closed }, previous) => {
      if (id == null || live) return live;
      // Un cerrado viejo se abre desde el detalle sin estar en memoria.
      const last = previous?.value?.id === id ? previous.value : (opened ?? null);
      return last && closed ? { ...last, status: closed.status } : last;
    },
  });

  private openStatusConfirm(
    ticket: KitchenTicket,
    action: KdsConfirmAction,
    options: { itemId?: number; marks?: readonly KdsItemChange[] } = {},
  ): void {
    if (!this.stationsService.canManageTickets()) {
      this.sessionGateOpen.set(true);
      return;
    }
    if (this.isMutating(ticket.id)) return;
    // El segundo toque de un doble toque no puede caer en la ventana recién abierta.
    this.guardPoint();
    this.openedPoint = this.currentPoint;
    this.confirmNotice.set(null);
    this.statusConfirm.set({ ticket, action, ...options });
  }

  closeStatusConfirm(): void {
    // Ni en la tarjeta que queda detrás.
    this.guardPoint();
    this.statusConfirm.set(null);
  }

  /**
   * QUI-1504 — al confirmar se cierran ya la ventana y el detalle, sin esperar al
   * servidor: ningún botón queda bajo el dedo. Lo confirmado se guarda aparte y, si no
   * llega, el tablero lo avisa con «Reintentar».
   */
  confirmStatusChange(confirmation: KdsStatusConfirmation): void {
    const open = this.statusConfirm();
    const ticket = this.confirmTicket();
    if (!open || !ticket) return;
    if (!this.stationsService.canManageTickets()) {
      this.sessionGateOpen.set(true);
      return;
    }
    const { action, itemId } = open;
    // Entregar no se deshace fácil: insistir en el punto que abrió la ventana no la confirma.
    const delivers = action === 'deliver' || (action === 'ready' && this.autoDelivery());
    if (delivers && this.repeatsOpeningTap()) {
      this.confirmNotice.set(
        'Ese toque cayó donde abriste la ventana y no se tomó. Para confirmar, toca otra parte del botón.',
      );
      return;
    }
    const changes =
      confirmation.kind === 'items'
        ? confirmation.changes
        : action === 'revert' && itemId !== undefined
          ? [{ itemId, ready: false }]
          : null;

    this.guardPoint(KdsBoardPageComponent.REPEATED_TAP_MS);
    this.lastTap = { ticketId: ticket.id, at: Date.now() };
    this.statusConfirm.set(null);
    if (this.selectedTicketId() === ticket.id) this.closeDetail();
    this.sendConfirmed({
      ticketId: ticket.id,
      action,
      itemId,
      from: ticket.status,
      target: confirmTargetStatus(ticket, action, this.autoDelivery()),
      changes,
      total: changes?.length ?? 1,
      label: confirmLabel(ticket, action, itemId),
    });
  }

  retryConfirm(send: KdsConfirmSend): void {
    if (!this.stationsService.canManageTickets()) {
      this.sessionGateOpen.set(true);
      return;
    }
    if (this.isMutating(send.ticketId)) return;
    this.guardPoint();
    this.sendConfirmed(send, true);
  }

  dismissUnsaved(send: KdsConfirmSend): void {
    this.guardPoint();
    this.forgetSend(send.id);
  }

  /**
   * Usa las mismas rutas que un toque. No se corta al salir del tablero: la respuesta
   * trae la comanda por imprimir.
   *
   * @param checkFirst al reintentar, lee antes el ticket: el envío anterior pudo llegar
   * sin que aquí se supiera, y repetirlo sería un segundo cambio.
   */
  private sendConfirmed(
    data: Omit<KdsConfirmSend, 'id' | 'state' | 'message'>,
    checkFirst = false,
  ): void {
    const { ticketId, action, itemId, changes } = data;
    const id = ++this.lastSendId;
    // Un envío nuevo del mismo ticket reemplaza el aviso del anterior.
    this.confirmSends.update((list) => [
      ...list.filter((send) => send.ticketId !== ticketId),
      { ...data, id, state: 'sending', message: '' },
    ]);
    const current = () => this.confirmSends().find((send) => send.id === id);

    const touches: KdsTouch[] = changes
      ? changes.map((change) => ({ kind: 'item' as const, ...change }))
      : action === 'start' || action === 'ready'
        ? [{ kind: action }]
        : [];
    const at = new Date(untracked(this.clock.now)).toISOString();
    const drawn: KdsPendingTouch[] = touches.map((touch) => ({ ticketId, touch, at }));
    this.pendingTouches.update((list) => [...list, ...drawn]);
    const forgetTouches = () =>
      this.pendingTouches.update((list) => list.filter((touch) => !drawn.includes(touch)));

    /** El ticket vuelve a como estaba y el aviso dice cuál fue. */
    const report = (state: 'unconfirmed' | 'failed', message: string) => {
      forgetTouches();
      this.confirmSends.update((list) =>
        list.map((send) => (send.id === id ? { ...send, state, message } : send)),
      );
      // Ya salió del tablero: el aviso va donde esté la persona.
      if (this.destroyRef.destroyed) {
        this.toastService.error(message, `No se guardó ${data.label}`);
      }
    };

    // Sin respuesta a tiempo se avisa. La petición no se corta: si llega, se aplica.
    let slow: ReturnType<typeof setTimeout> | undefined;
    const waitForServer = () => {
      clearTimeout(slow);
      slow = setTimeout(() => {
        if (current()?.state !== 'sending') return;
        report('unconfirmed', 'No hubo respuesta. Revisa la conexión.');
      }, KdsBoardPageComponent.MUTATION_SSE_TIMEOUT_MS);
    };

    const requests: Array<() => Observable<KitchenTicket>> = changes
      ? changes.map(
          ({ itemId: dishId, ready }) =>
            () => this.ticketsService.setItemReady(dishId, ready),
        )
      : [() => this.requestFor(action, ticketId, itemId)];
    const checked: Observable<unknown> = checkFirst
      ? defer(() => {
          waitForServer();
          return this.ticketsService.getTicketsByIds([ticketId]);
        }).pipe(tap(([ticket]) => ticket && this.kdsSse.reconcileConfirmedTicket(ticket)))
      : of(null);

    checked
      .pipe(
        concatMap(() => {
          const ticket = this.tickets().find((t) => t.id === ticketId);
          if (checkFirst && ticket && isSettled(ticket, data)) return EMPTY;
          if (checkFirst && ticket && !awaitsStatusChange(ticket, data)) {
            const now = KitchenTicketsService.statusLabel(ticket.status);
            return throwError(() => `El ticket ya cambió: ahora está en «${now}».`);
          }
          return from(requests);
        }),
        concatMap((send) => {
          // Avisado como «sin respuesta», lo que falta solo sale con «Reintentar».
          if (current()?.state !== 'sending') return EMPTY;
          waitForServer();
          return send();
        }),
        finalize(() => {
          clearTimeout(slow);
          forgetTouches();
        }),
      )
      .subscribe({
        next: (confirmedTicket) => {
          this.confirmSends.update((list) =>
            list.map((send) =>
              send.id === id ? { ...send, changes: send.changes?.slice(1) ?? null } : send,
            ),
          );
          if (confirmedTicket?.id !== ticketId) return;
          this.kdsSse.reconcileConfirmedTicket(confirmedTicket);
          this.printIfClaimed(confirmedTicket);
        },
        error: (err: unknown) => {
          const send = current();
          // Ya se reintentó, se descartó o el cambio sí llegó en vivo.
          if (!send) return;
          const ticket = this.tickets().find((t) => t.id === ticketId);
          if (ticket && isSettled(ticket, send)) {
            this.forgetSend(id);
            return;
          }
          // El diálogo de la receta vive fuera del tablero: en pantalla completa no se ve.
          if (this.isNoRecipeError(err) && !this.isFullscreen() && !this.destroyRef.destroyed) {
            this.forgetSend(id);
            this.showNoRecipeDialog();
            return;
          }
          report('failed', this.mutationErrorText(err));
        },
        complete: () => {
          // Con platos por guardar el aviso sigue: faltan esos.
          if (!current()?.changes?.length) this.forgetSend(id);
        },
      });
  }

  private requestFor(
    action: KdsConfirmAction,
    ticketId: number,
    itemId?: number,
  ): Observable<KitchenTicket> {
    switch (action) {
      case 'start':
        return this.ticketsService.start(ticketId);
      case 'ready':
        return this.ticketsService.markReady(ticketId);
      case 'deliver':
        return itemId === undefined
          ? this.ticketsService.markDelivered(ticketId)
          : this.ticketsService.deliverItem(itemId);
      case 'revert':
        return this.ticketsService.revert(ticketId);
    }
  }

  private forgetSend(id: number): void {
    this.confirmSends.update((list) => list.filter((send) => send.id !== id));
  }

  private canRetry(send: KdsConfirmSend): boolean {
    // Devolver dos veces retrocede dos pasos: sin respuesta aún, no se repite.
    if (send.action === 'revert' && send.state === 'unconfirmed') return false;
    const ticket = this.tickets().find((t) => t.id === send.ticketId);
    return !ticket || awaitsStatusChange(ticket, send);
  }

  /** Lo que se marcó y no se guardó, para volver a abrir la ventana sin perderlo. */
  private unsavedMarks(ticket: KitchenTicket): readonly KdsItemChange[] {
    const send = this.confirmSends().find(
      (other) => other.ticketId === ticket.id && other.action === 'ready',
    );
    if (!send) return [];
    return send.changes ?? (ticket.items ?? []).map(({ id }) => ({ itemId: id, ready: true }));
  }

  /** El toque en curso repite el punto que abrió la ventana. */
  private repeatsOpeningTap(): boolean {
    return (
      !!this.openedPoint &&
      !!this.currentPoint &&
      isSameTap(this.openedPoint, this.currentPoint, KdsBoardPageComponent.REPEATED_TAP_MS)
    );
  }

  /** Desde aquí se ignoran los toques que repitan el punto del toque en curso. */
  private guardPoint(ms: number = KdsBoardPageComponent.DOUBLE_TAP_MS): void {
    this.sentPoint = this.currentPoint && { ...this.currentPoint, ms };
  }

  /** Pestañas del sticky header. El tablero y su configuración son secciones del
   * mismo módulo, no destinos sueltos: como pestañas el operador ve que existe la
   * configuración sin tener que descubrir un botón. */
  readonly headerTabs = [
    { id: 'board', label: 'Comandas', icon: 'flame', route: '/admin/restaurant-ops/kds', exact: true },
    { id: 'config', label: 'Configuración', icon: 'chef-hat', route: '/admin/restaurant-ops/kds/configuracion' },
  ];

  // ------------------------------------------------------- pantalla completa
  /**
   * PANTALLA COMPLETA DEL KDS.
   *
   * Usa la Fullscreen API sobre el elemento del tablero, no una clase que colapse
   * el layout. Tres razones concretas:
   *
   *  1. El navegador promueve el elemento al TOP LAYER: queda por encima del
   *     documento entero e ignora por definicion el `overflow`, el `z-index` y los
   *     bloques contenedores de sus ancestros. La alternativa (`position: fixed`)
   *     funciona hoy solo porque ningun ancestro tiene `transform`, `filter` ni
   *     `contain`; el dia que alguien le ponga un `backdrop-filter` al layout, el
   *     `fixed` se ancla ahi y el tablero sale recortado SIN error de consola.
   *  2. NO mueve el DOM. Portar el tablero a un `<dialog>` via `ng-template` lo
   *     desmontaria y remontaria, y este tablero vive de un stream SSE: cada
   *     toggle reconectaria la cocina.
   *  3. Da el 100% de la PANTALLA, no del viewport — en una pantalla de cocina
   *     tambien desaparece la barra del navegador.
   *
   * Respaldo: si `requestFullscreen()` es rechazado (webview embebida, permiso
   * denegado por politica) se cae a `position: fixed`, que es lo mejor disponible
   * sin la API.
   */
  readonly isFullscreen = signal(false);
  /** Respaldo activo: la API fue rechazada y se posiciona con `fixed`. */
  readonly fixedFallback = signal(false);

  private readonly boardRoot =
    viewChild.required<ElementRef<HTMLElement>>('boardRoot');

  /**
   * Salida desde la barra de turno. Existe porque en pantalla completa el sticky
   * header no se dibuja, y con él desaparece el botón por el que se entró: la
   * barra pasa a ser el único control visible. El clic sigue siendo un gesto de
   * usuario, que es lo que la Fullscreen API exige.
   */
  exitFullscreen(): void {
    void this.toggleFullscreen();
  }

  private async toggleFullscreen(): Promise<void> {
    if (this.isFullscreen()) {
      // Salir por el mismo camino por el que se entro.
      if (document.fullscreenElement) {
        await document.exitFullscreen().catch(() => undefined);
      } else {
        this.fixedFallback.set(false);
        this.isFullscreen.set(false);
        this.applyBackdropLock(false);
      }
      return;
    }

    try {
      await this.boardRoot().nativeElement.requestFullscreen({
        navigationUI: 'hide',
      });
      // `isFullscreen` NO se setea aqui: lo hace el listener de
      // `fullscreenchange`, que es la unica fuente que tambien cubre el Esc.
    } catch {
      this.fixedFallback.set(true);
      this.isFullscreen.set(true);
      this.applyBackdropLock(true);
    }
  }

  /**
   * Solo para el respaldo `fixed`: sin esto el fondo sigue haciendo scroll detras
   * del tablero y el dock de Vexi tapa una columna de tickets. En modo top layer
   * no hace falta — el layout entero queda debajo de la capa superior.
   */
  private applyBackdropLock(on: boolean): void {
    document.body.classList.toggle('kds-fullscreen', on);
  }

  /**
   * El Esc del navegador sale de pantalla completa sin pasar por nuestro boton.
   * Sin escuchar `fullscreenchange` la señal se queda en `true` y el boton miente:
   * dice "Salir de pantalla completa" cuando ya se salio.
   */
  private watchFullscreenChanges(): void {
    const onChange = () => {
      const active = document.fullscreenElement === this.boardRoot().nativeElement;
      this.isFullscreen.set(active || this.fixedFallback());
    };
    document.addEventListener('fullscreenchange', onChange);
    this.destroyRef.onDestroy(() => {
      document.removeEventListener('fullscreenchange', onChange);
      // Salir del modulo con la clase puesta dejaria el resto del panel sin
      // scroll y sin Vexi.
      this.applyBackdropLock(false);
    });
  }

  /**
   * QUI-1396 — al tocar, la tarjeta sale de su columna y la del siguiente cliente
   * sube a su lugar: el segundo toque de un doble toque caería en ella. Se ignora
   * el clic que repite el MISMO punto; otra tarjeta u otro plato responden ya.
   * Escucha en el documento porque el detalle no vive dentro del tablero.
   */
  private ignoreRepeatedTaps(): void {
    const onClick = (event: MouseEvent) => {
      const { clientX: x, clientY: y, timeStamp: at } = event;
      const sent = this.sentPoint;
      if (sent && isSameTap(sent, { x, y, at }, sent.ms)) {
        event.preventDefault();
        event.stopPropagation();
        return;
      }
      // Pasado el doble toque, tocar otro lugar ya no es insistir en el mismo punto.
      if (sent && at - sent.at >= KdsBoardPageComponent.DOUBLE_TAP_MS) this.sentPoint = null;
      // Un clic sin puntero (teclado, lector de pantalla) puede venir en 0,0.
      this.currentPoint = x || y ? { x, y, at } : null;
    };
    document.addEventListener('click', onClick, { capture: true });
    this.destroyRef.onDestroy(() =>
      document.removeEventListener('click', onClick, { capture: true }),
    );
  }

  // ---------------------------------------------------- resumen del turno
  readonly sessionSummaryOpen = signal(false);
  readonly sessionSummary = signal<KdsConsumptionSummary | null>(null);
  readonly sessionHistory = signal<KdsConsumptionHistoryRow[]>([]);
  /**
   * Movimientos sin sesión atribuida (QUI-760). Antes del backfill crecían
   * silenciosamente y nadie se enteraba; ahora se imputan al abrir sesión, pero
   * las ocurrencias previas a la primera apertura siguen sin dueño. La UI las
   * muestra separadas del resumen del turno, no dentro: el turno del operador
   * es una cosa, los movimientos que nadie firmó son otra.
   */
  readonly unattributed = signal<KdsUnattributedConsumption | null>(null);
  readonly loadingUnattributed = signal(false);
  readonly loadingSessionSummary = signal(false);

  /**
   * Abre el resumen del turno ACTUAL en un modal.
   *
   * Antes mandaba a la pantalla de configuración: sacar al cocinero del tablero para
   * ver su propio turno es perder el contexto de la cocina justo cuando la está
   * operando.
   */
  openSessionSummary(): void {
    const session = this.stationsService.openSession();
    if (!session) return;

    this.sessionSummaryOpen.set(true);
    this.loadingSessionSummary.set(true);
    this.sessionSummary.set(null);
    this.sessionHistory.set([]);
    this.unattributed.set(null);
    this.loadingUnattributed.set(true);

    this.stationsService
      .getConsumptionSummary(session.id)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (sum) => {
          this.sessionSummary.set(sum);
          this.loadingSessionSummary.set(false);
        },
        error: () => this.loadingSessionSummary.set(false),
      });

    this.stationsService
      .getConsumptionHistory(session.id)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (rows) => this.sessionHistory.set(rows),
        error: () => {},
      });

    // QUI-760 — el reporte de movimientos sin sesión atribuida se muestra
    // junto al resumen del turno para que el cocinero vea si quedó consumo
    // "huérfano" (de fires ocurridos antes de abrir sesión).
    this.stationsService
      .getUnattributedConsumption()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (u) => {
          this.unattributed.set(u);
          this.loadingUnattributed.set(false);
        },
        error: () => this.loadingUnattributed.set(false),
      });
  }

  closeSessionSummary(): void {
    this.sessionSummaryOpen.set(false);
    // Limpia los signals: si el cocinero vuelve a abrir el modal en el
    // mismo turno, no debe ver datos del fetch anterior.
    this.sessionSummary.set(null);
    this.sessionHistory.set([]);
    this.unattributed.set(null);
    this.loadingSessionSummary.set(false);
    this.loadingUnattributed.set(false);
  }

  markTicketReady(ticket: KitchenTicket): void {
    // En el detalle, «Listo» aparece donde estaba «Iniciar». Tras marcar un plato sí responde ya.
    if (this.lastTap?.itemId === undefined && this.isDoubleTap(ticket.id)) return;
    this.lastTap = { ticketId: ticket.id, at: Date.now() };
    if (this.confirmsStatusChange()) {
      this.openStatusConfirm(ticket, 'ready', { marks: this.unsavedMarks(ticket) });
      return;
    }
    this.runMutation(ticket.id, () => this.ticketsService.markReady(ticket.id), { kind: 'ready' });
  }

  markTicketDelivered(ticket: KitchenTicket): void {
    if (this.isDoubleTap(ticket.id)) return;
    if (this.confirmsStatusChange()) {
      this.openStatusConfirm(ticket, 'deliver');
      return;
    }
    this.runMutation(ticket.id, () =>
      this.ticketsService.markDelivered(ticket.id),
    );
  }

  /** QUI-1278 — un toque: entrega UNA línea «Por entregar». */
  deliverTicketItem(item: KitchenTicketItem): void {
    // Su «Listo» aún no se confirma: entregarla descontaría inventario sin querer.
    const unconfirmed = this.unconfirmedItemIds().has(item.id);
    if (unconfirmed || this.isDoubleTap(item.kitchen_ticket_id, item.id)) return;
    const ticket = this.tickets().find((t) => t.id === item.kitchen_ticket_id);
    if (ticket && this.confirmsStatusChange()) {
      this.openStatusConfirm(ticket, 'deliver', { itemId: item.id });
      return;
    }
    this.runMutation(item.kitchen_ticket_id, () =>
      this.ticketsService.deliverItem(item.id),
    );
  }

  /**
   * Cada paso aparece donde estaba el anterior («Iniciar», «Listo», «Entregar»). Si el
   * servidor responde entre los dos toques de un doble toque, el segundo caería en el
   * paso siguiente: se ignora.
   */
  private isDoubleTap(ticketId: number, itemId?: number): boolean {
    const tap = this.lastTap;
    return (
      tap?.ticketId === ticketId &&
      (itemId === undefined || tap.itemId === undefined || tap.itemId === itemId) &&
      Date.now() - tap.at < KdsBoardPageComponent.DOUBLE_TAP_MS
    );
  }

  /** QUI-1327 — toca un plato: queda listo; si ya lo estaba, se desmarca. */
  toggleTicketItem(item: KitchenTicketItem): void {
    const ticketId = item.kitchen_ticket_id;
    const ticket = this.tickets().find((t) => t.id === ticketId);
    const status = ticket?.status;
    // QUI-1458: un plato ya entregado solo también se desmarca (vuelve a preparación).
    const ready = item.status !== 'ready' && item.status !== 'delivered';
    const request = () => this.ticketsService.setItemReady(item.id, ready);
    const touch: KdsTouch = { kind: 'item', itemId: item.id, ready };
    // El segundo toque de un doble toque no deshace el primero.
    if (this.lastTap?.itemId === item.id && this.isDoubleTap(ticketId, item.id)) return;
    const remember = () => (this.lastTap = { ticketId, itemId: item.id, at: Date.now() });
    // Desmarcar un ticket listo se recuerda al confirmar: cancelar no frena el toque siguiente.
    const asksFirst = !ready && status === 'ready';
    // QUI-1504 — el toque que cambia de estado el ticket entero pasa por la ventana.
    if (ticket && this.confirmsStatusChange()) {
      if (asksFirst) {
        this.openStatusConfirm(ticket, 'revert', { itemId: item.id });
        return;
      }
      if (ready && status !== 'ready' && completesTicket(this.withTouches(ticket), item.id)) {
        this.openStatusConfirm(ticket, 'ready', { marks: [{ itemId: item.id, ready: true }] });
        return;
      }
    }
    if (!asksFirst) remember();
    // El primer plato de un ticket pendiente también lo inicia: ahí se bloquea
    // el ticket entero para no iniciarlo dos veces.
    if (status === 'pending') {
      this.runMutation(ticketId, request, touch);
      return;
    }
    if (ready || status !== 'ready') {
      this.runItemMutation(item, request, touch);
      return;
    }
    this.dialogService
      .confirm({
        title: 'Desmarcar plato',
        message: `El ticket #${ticketId} ya está listo. Si desmarcas este plato, todo el ticket vuelve a ${isDeliveryOnlyTicket(ticket) ? 'pendientes' : 'preparación'}.`,
        confirmText: 'Desmarcar plato',
        cancelText: 'Volver',
        confirmVariant: 'primary',
      })
      .then((confirmed) => {
        if (!confirmed) return;
        remember();
        this.runItemMutation(item, request, touch);
      });
  }

  /** QUI-1327 — como `runMutation`, pero bloquea solo el plato tocado. */
  private runItemMutation(
    item: KitchenTicketItem,
    obsFactory: () => import('rxjs').Observable<KitchenTicket>,
    touch: KdsTouch,
  ): void {
    if (!this.stationsService.canManageTickets()) {
      this.sessionGateOpen.set(true);
      return;
    }
    if (this.mutatingItemIds().has(item.id)) return;
    this.guardPoint();
    this.mutatingItemIds.update((ids) => new Set(ids).add(item.id));
    const releaseItem = () =>
      this.mutatingItemIds.update((ids) => new Set([...ids].filter((id) => id !== item.id)));
    const forgetTouch = this.showTouch(item.kitchen_ticket_id, touch, releaseItem);
    obsFactory()
      .pipe(
        finalize(() => {
          forgetTouch();
          releaseItem();
        }),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe({
        next: (confirmedTicket) => {
          if (confirmedTicket?.id === item.kitchen_ticket_id) {
            this.kdsSse.reconcileConfirmedTicket(confirmedTicket);
            this.printIfClaimed(confirmedTicket);
          }
        },
        error: (err: unknown) => {
          // El plato vuelve a como estaba y el aviso dice cuál fue.
          forgetTouch();
          this.onMutationError(err, this.touchErrorTitle(item.kitchen_ticket_id, touch));
        },
      });
  }

  /**
   * Dibuja el toque ya; devuelve cómo olvidarlo (repetirlo no hace nada). Sin
   * respuesta a tiempo lo olvida solo, y avisa si el ticket sigue sin el cambio.
   */
  private showTouch(ticketId: number, touch: KdsTouch, onExpired?: () => void): () => void {
    const at = new Date(untracked(this.clock.now)).toISOString();
    const pending: KdsPendingTouch = { ticketId, touch, at };
    this.pendingTouches.update((list) => [...list, pending]);
    const forget = () => {
      clearTimeout(expiry);
      if (untracked(this.pendingTouches).includes(pending)) {
        this.pendingTouches.update((list) => list.filter((other) => other !== pending));
      }
    };
    const expiry = setTimeout(() => {
      const waiting = this.pendingTouches().includes(pending);
      const ticket = this.tickets().find((t) => t.id === ticketId);
      forget();
      onExpired?.();
      // Si el cambio ya llegó por el canal en vivo, no hay nada que avisar.
      if (waiting && ticket && applyTouch(ticket, pending) !== ticket) {
        this.toastService.warning(
          'Sin confirmar, revisa la conexión.',
          this.touchTitle('No hubo respuesta al cambio', ticketId, touch),
        );
      }
    }, KdsBoardPageComponent.MUTATION_SSE_TIMEOUT_MS);
    return forget;
  }

  private touchErrorTitle(ticketId: number, touch: KdsTouch): string {
    return this.touchTitle('No se guardó el cambio', ticketId, touch);
  }

  private touchTitle(what: string, ticketId: number, touch: KdsTouch): string {
    const ticket = this.tickets().find((t) => t.id === ticketId);
    const dish =
      touch.kind === 'item'
        ? ticket?.items?.find((it) => it.id === touch.itemId)?.product?.name
        : null;
    return dish
      ? `${what} de «${dish}»`
      : `${what} del ticket #${ticket?.daily_number ?? ticketId}`;
  }

  cancelTicket(ticket: KitchenTicket): void {
    if (ticket.status !== 'pending') {
      this.cancelReason.set('');
      this.cancelDispositionTicket.set(ticket);
      return;
    }
    this.dialogService
      .prompt({
        title: 'Cancelar ticket',
        message: `¿Cancelar el ticket #${ticket.id}? Aún está pendiente: los insumos se reintegrarán automáticamente al inventario.`,
        placeholder: 'Describe el motivo (mínimo 3 caracteres)',
        maxLength: 500,
        confirmText: 'Cancelar ticket',
        cancelText: 'Volver',
        confirmVariant: 'danger',
        suggestions: CANCEL_REASON_PRESETS,
      })
      .then((reasonInput) => {
        if (reasonInput === undefined) return;
        const reason = reasonInput.trim();
        if (reason.length < 3) {
          this.toastService.error('El motivo debe tener al menos 3 caracteres');
          return;
        }
        this.runMutation(ticket.id, () =>
          this.ticketsService.cancel(ticket.id, reason),
        );
      });
  }

  readonly cancelDispositionTicket = signal<KitchenTicket | null>(null);

  /** QUI-1349 — por qué se cancela, con la misma lista de la orden y la mesa. */
  readonly cancelReason = signal('');
  readonly cancelReasonNeedsDetail = computed(() => reasonNeedsDetail(this.cancelReason()));
  readonly cancelReasonReady = computed(
    () => this.cancelReason().trim().length >= 3 && !this.cancelReasonNeedsDetail(),
  );
  readonly otherReasonHint = OTHER_REASON_HINT;

  pickCancelReason(reason: string): void {
    this.cancelReason.update((text) => applyReason(text, reason, CANCEL_REASON_PRESETS));
  }

  closeCancelDisposition(): void {
    this.cancelDispositionTicket.set(null);
  }

  confirmCancelDisposition(disposition: 'reuse' | 'waste'): void {
    const ticket = this.cancelDispositionTicket();
    if (!ticket || !this.cancelReasonReady()) return;
    const reason = this.cancelReason().trim();
    this.cancelDispositionTicket.set(null);
    this.runMutation(ticket.id, () =>
      this.ticketsService.cancel(ticket.id, reason, disposition),
    );
  }

  /**
   * Revierte el ticket al paso anterior (solo se invoca desde el modal
   * de detalle). Pide confirmación, igual que `cancelTicket`, y delega
   * en `KitchenTicketsService.revert`. El estado destino lo resuelve el
   * backend y el board lo reconcilia vía el evento SSE `ticket.reverted`.
   */
  revertTicket(ticket: KitchenTicket): void {
    if (this.confirmsStatusChange()) {
      this.openStatusConfirm(ticket, 'revert');
      return;
    }
    this.dialogService
      .confirm({
        title: 'Volver al paso anterior',
        message: `¿Revertir el ticket #${ticket.id} al estado anterior?`,
        confirmText: 'Volver al paso anterior',
        cancelText: 'Cancelar',
        confirmVariant: 'primary',
      })
      .then((confirmed) => {
        if (!confirmed) return;
        this.runMutation(ticket.id, () =>
          this.ticketsService.revert(ticket.id),
        );
      });
  }

  /**
   * Ejecuta una mutación de ticket y mantiene el spinner activo hasta
   * que el servidor CONFIRME el cambio por SSE o por la respuesta del POST.
   *
   * Estrategia (ver `mutationBaselines` + el effect reconciliador del
   * constructor): antes de mutar capturamos un baseline del ticket
   * (`status` + `updated_at`). La respuesta exitosa del POST es estado
   * confirmado, no optimismo: se aplica al cache ANTES de liberar el
   * spinner, evitando que un evento SSE perdido deje la card vieja hasta
   * recargar. El effect observa SSE y el timeout cubre respuestas incompletas.
   * En `error` limpiamos el id + toast (como antes).
   */
  /**
   * Abre el turno de la estacion seleccionada. UNICO camino de apertura: lo
   * dispara el boton "Iniciar turno" de la barra de estado, nunca una accion
   * sobre un ticket.
   *
   * No reintenta ninguna accion: no hay ninguna pendiente, porque la apertura
   * ya no cuelga del clic en un ticket. Si el aviso de turno estaba levantado
   * se cierra aca, que es el unico caso en que abrir turno resuelve lo que el
   * operador queria hacer.
   */
  startSession(): void {
    const kdsId = this.stationsService.selectedStationId();
    if (kdsId == null) return;
    // Guarda de reentrada: dos clics seguidos mandarian dos POST y el segundo
    // volveria como KDS_SESSION_ALREADY_OPEN por el indice unico parcial,
    // culpando al operador de una carrera que provoco la UI.
    if (this.openingSession()) return;

    this.openingSession.set(true);
    this.stationsService
      .openSessionFor(kdsId)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          this.openingSession.set(false);
          this.sessionGateOpen.set(false);
          this.toastService.success('Turno abierto');
        },
        error: (err: unknown) => {
          this.openingSession.set(false);
          // KDS_SESSION_ALREADY_OPEN cuando otro operador reclamo la estacion
          // primero. El mensaje del backend ya lo dice; se muestra tal cual.
          this.toastService.error(
            typeof err === 'string' ? err : 'No se pudo abrir el turno',
          );
        },
      });
  }

  /**
   * Elegir estacion. Recarga el turno de la elegida: el gate depende de esa
   * lectura, y arrastrar el turno de la estacion anterior dejaria gestionar
   * tickets de una estacion con la sesion de otra.
   */
  selectStation(kdsId: number): void {
    this.stationsService.selectedStationId.set(kdsId);
    this.stationsService.openSession.set(null);
    this.refreshStationSession(kdsId);
  }

  private refreshStationSession(kdsId: number): void {
    this.stationsService
      .refreshOpenSession(kdsId)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({ error: () => {} });
  }

  /**
   * El control "Cambiar estación" se habilita solo con 2+ estaciones
   * activas Y sin turno abierto en esta. La señal vive aquí (no en el
   * servicio) porque es composición de dos hechos públicos.
   */
  readonly canChangeStation = computed<boolean>(
    () =>
      this.stationsService.needsStationChoice() &&
      this.stationsService.openSession() == null,
  );
  /**
   * Con 2+ estaciones pero turno abierto, el control sigue visible pero
   * deshabilitado y muestra el motivo. El cierre de turno es un acto
   * propio del operador porque de esa sesión cuelga el consumo firmado
   * del fire con su costo — el control de cambio de estación NUNCA cierra
   * el turno por su cuenta.
   */
  readonly changeBlockedReason = computed<string | null>(() => {
    if (
      this.stationsService.needsStationChoice() &&
      this.stationsService.openSession() != null
    ) {
      return 'Cierra el turno para cambiar de estación';
    }
    return null;
  });

  /**
   * QUI-739 — volver al selector de estación. Resetea `selectedStationId` a
   * null en el servicio para que el `@if (needsStationChoice() &&
   * selectedStationId() === null)` del template vuelva a cumplirse y el
   * picker reaparezca.
   *
   * Solo se invoca cuando el botón está habilitado, o sea con turno
   * cerrado. No cierra el turno (no hay turno abierto en este camino) y
   * no toca el servidor más allá del reset.
   *
   * Restricción sobre el SSE: el stream es de tienda (no de estación),
   * así que la suscripción NO se desmonta al pasar por null. `visibleTickets`
   * se re-evalúa cuando `selectedStationId` cambia y filtra por la nueva
   * estación al elegirla. Sin estación seleccionada se renderiza el
   * picker y no hay columnas de tickets en pantalla.
   */
  onChangeStation(): void {
    this.stationsService.clearStation();
  }

  /** Cierra el aviso de "sin turno". No abre ni cierra sesiones. */
  dismissSessionGate(): void {
    this.sessionGateOpen.set(false);
  }

  /**
   * QUI-1301 — cocina híbrida «Al pasar a preparación»: el backend entrega
   * `print_comanda` solo a la acción que inició el ticket y una sola vez, así
   * imprime ESTE KDS y no cada pantalla abierta. Se imprime después de aplicar
   * el cambio: una impresora caída nunca frena el tablero (solo avisa).
   */
  private printIfClaimed(ticket: KitchenTicket): void {
    if (ticket.print_comanda === true) {
      this.kitchenTicketPrint.printOnPreparation(ticket.id);
    }
  }

  /** QUI-1301 — «Reimprimir comanda» del detalle (física o híbrida). */
  reprintTicket(ticket: KitchenTicket): void {
    this.kitchenTicketPrint.printTickets([ticket.id]);
  }

  private runMutation(
    ticketId: number,
    obsFactory: () => import('rxjs').Observable<KitchenTicket>,
    /** QUI-1396 — lo que se ve al tocar; sin él, se espera al servidor como siempre. */
    touch?: KdsTouch,
  ): void {
    // ------------------------------------------------------------- QUI-651
    // GATE DE TURNO. Este es el embudo unico de TODAS las mutaciones de ticket
    // (start, ready, delivered, cancel), asi que la guarda va aca y no en cada
    // handler: poner el chequeo en los cinco handlers deja el hueco abierto en el
    // sexto que alguien agregue.
    //
    // Convencion de caja, que el ticket pide respetar: la sesion se exige AL
    // ACTUAR, no al entrar. El tablero se LEE sin turno abierto — leer no genera
    // dato que necesite dueno — pero gestionar un ticket consume inventario y
    // genera COGS, y eso necesita un responsable.
    //
    // Y no muta NADA hasta que el turno se abra. El aviso NO abre el turno:
    // remite al boton "Iniciar turno" de la barra. La apertura dejo de colgar
    // del clic en un ticket porque de la sesion cuelga el consumo firmado del
    // fire con su costo, y eso se abre a conciencia, no de rebote.
    if (!this.stationsService.canManageTickets()) {
      this.sessionGateOpen.set(true);
      return;
    }
    // Doble toque: la primera petición ya va en camino.
    if (this.mutatingIds().has(ticketId)) return;
    this.guardPoint();
    this.beginMutation(ticketId);
    const forgetTouch = touch ? this.showTouch(ticketId, touch) : () => undefined;
    obsFactory()
      .pipe(finalize(forgetTouch), takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (confirmedTicket) => {
          if (confirmedTicket?.id !== ticketId) return;
          this.kdsSse.reconcileConfirmedTicket(confirmedTicket);
          this.finishMutation(ticketId);
          this.printIfClaimed(confirmedTicket);
        },
        error: (err: unknown) => {
          forgetTouch();
          this.finishMutation(ticketId);
          this.onMutationError(err, touch && this.touchErrorTitle(ticketId, touch));
        },
      });
  }

  /**
   * Surfaces a failed ticket mutation. Most errors become a toast, but the
   * backend's `KITCHEN_TICKET_NO_RECIPE` (422) — raised when "Cocinarlo" is
   * pressed on a dish without an active recipe — gets an actionable dialog
   * (CTA a Recetas) instead of failing silently.
   *
   * Restaurant Suite — Fase K audit jun-2026: ALL other specific error
   * codes (NOT_READY, ALREADY_DELIVERED, ALREADY_CANCELLED,
   * ALREADY_IN_PREPARATION, ALREADY_READY) are mapped through
   * `parseApiError` → `ERROR_MESSAGES` so the operator sees an actionable
   * Spanish message ("Este plato ya fue marcado como entregado", "No se
   * puede marcar como entregado: el plato aún está pendiente…") instead of
   * the generic devMessage. Unknown errors fall back to a plain toast.
   */
  private onMutationError(err: unknown, title?: string): void {
    if (this.isNoRecipeError(err)) {
      this.showNoRecipeDialog();
      return;
    }
    this.toastService.error(this.mutationErrorText(err), title);
  }

  private isNoRecipeError(err: unknown): boolean {
    return (err as Partial<KitchenMutationError> | null)?.code === 'KITCHEN_TICKET_NO_RECIPE';
  }

  private mutationErrorText(err: unknown): string {
    const structured =
      typeof err === 'object' && err !== null
        ? (err as Partial<KitchenMutationError>)
        : null;
    const message = structured?.code
      ? parseApiError({ error: { error_code: structured.code } }).userMessage
      : typeof err === 'string'
        ? err
        : (structured?.message ?? 'Error al actualizar el ticket');
    return withApiErrorReference(message, readApiErrorRequestId(err));
  }

  /**
   * Diálogo para `KITCHEN_TICKET_NO_RECIPE`: explica por qué el plato no se
   * puede enviar a preparación y ofrece un CTA al módulo de Recetas para que
   * el operador adjunte una receta activa y reintente.
   */
  private showNoRecipeDialog(): void {
    this.dialogService
      .confirm({
        title: 'Falta la receta',
        message:
          'Este plato no tiene una receta activa, por eso no se puede enviar ' +
          'a preparación: la cocina no sabría qué preparar ni qué insumos ' +
          'descontar. Crea o activa una receta para el plato y vuelve a ' +
          'intentarlo.',
        confirmText: 'Ir a recetas',
        cancelText: 'Cerrar',
        confirmVariant: 'primary',
      })
      .then((confirmed) => {
        if (!confirmed) return;
        void this.router.navigate(['/admin/restaurant-ops/recipes']);
      });
  }

  /**
   * Marca el id como "pendiente de confirmación SSE": captura el
   * baseline, lo añade a `mutatingIds` y arma el timeout de seguridad.
   */
  private beginMutation(ticketId: number): void {
    const current = this.tickets().find((t) => t.id === ticketId);
    this.mutationBaselines.set(ticketId, {
      status: current?.status ?? 'pending',
      updatedAt: this.normalizeTs(current?.updated_at),
    });
    this.addMutating(ticketId);
    // Fallback: si el SSE nunca llega, liberamos el id igualmente.
    this.clearMutationTimeout(ticketId);
    this.mutationTimeouts.set(
      ticketId,
      setTimeout(
        () => this.finishMutation(ticketId),
        KdsBoardPageComponent.MUTATION_SSE_TIMEOUT_MS,
      ),
    );
  }

  /**
   * Libera el id (spinner off) y limpia su baseline + timeout. Es
   * idempotente: lo llaman tanto el effect reconciliador como el
   * timeout y el handler de error.
   */
  private finishMutation(ticketId: number): void {
    if (!this.mutationBaselines.has(ticketId) && !this.mutatingIds().has(ticketId)) {
      return;
    }
    this.clearMutationTimeout(ticketId);
    this.mutationBaselines.delete(ticketId);
    this.removeMutating(ticketId);
  }

  private clearMutationTimeout(ticketId: number): void {
    const handle = this.mutationTimeouts.get(ticketId);
    if (handle) {
      clearTimeout(handle);
      this.mutationTimeouts.delete(ticketId);
    }
  }

  /** Normaliza updated_at (Date | string | null) a un string comparable. */
  private normalizeTs(value: string | Date | null | undefined): string | null {
    if (value == null) return null;
    return value instanceof Date ? value.toISOString() : String(value);
  }

  private addMutating(id: number): void {
    this.mutatingIds.update((s) => {
      const next = new Set(s);
      next.add(id);
      return next;
    });
  }

  private removeMutating(id: number): void {
    this.mutatingIds.update((s) => {
      const next = new Set(s);
      next.delete(id);
      return next;
    });
  }
}

function sameTickets(a: readonly KitchenTicket[], b: readonly KitchenTicket[]): boolean {
  return a.length === b.length && a.every((ticket, i) => ticket === b[i]);
}

/** Cuánto se corre el dedo entre dos toques; menos que medio renglón de plato (48 px). */
const SAME_TAP_PX = 24;

function isSameTap(first: TapPoint, next: TapPoint, ms: number): boolean {
  return next.at - first.at < ms && Math.hypot(next.x - first.x, next.y - first.y) <= SAME_TAP_PX;
}

/** «Listo» del ticket #23 · Mesa 12 */
function confirmLabel(ticket: KitchenTicket, action: KdsConfirmAction, itemId?: number): string {
  const dish = ticket.items?.find((item) => item.id === itemId)?.product?.name;
  const place = ticketDestination(ticket);
  return [
    `«${CONFIRM_ACTION_NAMES[action]}»${dish ? ` de «${dish}»` : ''} del ticket #${ticket.daily_number ?? ticket.id}`,
    place.startsWith('Comanda') ? null : place,
  ]
    .filter(Boolean)
    .join(' · ');
}
