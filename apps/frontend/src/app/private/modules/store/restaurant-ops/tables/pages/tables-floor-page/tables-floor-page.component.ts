import {
  afterNextRender,
  Component,
  computed,
  DestroyRef,
  effect,
  inject,
  Injector,
  input,
  OnInit,
  Signal,
  signal,
  untracked,
  viewChild,
  viewChildren,
} from '@angular/core';
import { CommonModule } from '@angular/common';
import { Router } from '@angular/router';
import { takeUntilDestroyed, toObservable } from '@angular/core/rxjs-interop';
import {
  auditTime,
  catchError,
  concatMap,
  EMPTY,
  filter,
  finalize,
  forkJoin,
  from,
  interval,
  map,
  merge,
  Observable,
  of,
  share,
  skip,
  Subject,
  Subscription,
  switchMap,
  tap,
  toArray,
} from 'rxjs';
import {
  ButtonComponent,
  CardComponent,
  IconComponent,
  ScrollableTabsComponent,
  SpinnerComponent,
  StatsComponent,
  StickyHeaderActionButton,
  StickyHeaderComponent,
  StickyHeaderTab,
  ToastService,
  DialogService,
} from '../../../../../../../shared/components/index';
import {
  Table,
  TableStatus,
  OpenTableSessionDto,
  TableSession,
} from '../../interfaces';
import { TablesService } from '../../services/tables.service';
import {
  AdminTablesLivePayload,
  AdminTablesSseService,
} from '../../services/admin-tables-sse.service';
import { TableFloorMapComponent } from '../../components/table-floor-map/table-floor-map.component';
import { OpenTableModalComponent } from '../../components/open-table-modal/open-table-modal.component';
import { SeatBookingModalComponent } from '../../components/seat-booking-modal/seat-booking-modal.component';
import { QuickStatusModalComponent } from '../../components/quick-status-modal/quick-status-modal.component';
import { AuthFacade } from '../../../../../../../core/store/auth/auth.facade';
import { TableActionsMenuComponent } from '../../components/table-actions-menu/table-actions-menu.component';
import { TableQuickActionsComponent } from '../../components/table-quick-actions/table-quick-actions.component';
import { OccupiedTablesBoardComponent } from '../../components/occupied-tables-board/occupied-tables-board.component';
import { buildOccupiedCards } from '../../utils/occupied-tables.util';
import { FloorChanges, touchedTableIds } from '../../utils/floor-changes.util';
import { tablesOpenedBy } from '../../utils/my-tables.util';
import {
  buildTableStateActions,
  hasOpenAccount,
  permissionCheck,
  TableActionsRequest,
  TableStateActionId,
  tablesWithActions,
} from '../../utils/table-actions.util';
import {
  buildDeliveryGroups,
  DeliveryGroup,
  DeliveryLine,
  elapsedLabel,
} from '../../utils/my-deliveries.util';
import { kitchenMutationErrorText } from '../../../kds/utils/kitchen-mutation-error.util';
import { KdsSseService } from '../../../kds/services/kds-sse.service';
import { KdsEvent } from '../../../kds/interfaces';
import { KitchenTicketPrintService } from '../../../kds/services/kitchen-ticket-print.service';

type FloorView = 'all' | 'mine' | 'deliveries' | 'occupied';

/** Pestañas que se recuerdan; cualquier otro valor guardado es «Todas». */
function toFloorView(value: string | null): FloorView {
  return value === 'mine' || value === 'deliveries' || value === 'occupied' ? value : 'all';
}

const FLOOR_VIEW_STORAGE_KEY = 'vendix:tables-floor-view/v1';

/**
 * Ventana de la recarga en vivo de «Mis entregas»: el primer evento la abre y
 * al cerrarse se relee una vez. Con eventos seguidos se relee cada ventana, no
 * se espera a que haya silencio (en hora pico podría no haberlo).
 */
export const DELIVERIES_LIVE_WINDOW_MS = 1_000;

/** Qué muestra «Mis entregas»: la lista, o su carga, error o vacío. */
type DeliveriesView = 'list' | 'loading' | 'error' | 'empty';

/** Lee un id numérico de un payload en vivo; `null` si no viene. */
function liveId(data: unknown, key: string): number | null {
  if (data == null || typeof data !== 'object') return null;
  const value = (data as Record<string, unknown>)[key];
  if (value == null || value === '') return null;
  const id = Number(value);
  return Number.isInteger(id) ? id : null;
}

/** Campos con los que un evento de mesas nombra la cuenta que tocó. */
const LIVE_SESSION_KEYS = [
  'session_id',
  'table_session_id',
  'source_session_id',
  'target_session_id',
] as const;

/**
 * Eventos del stream de mesas que pueden cambiar lo entregable de mis mesas:
 * líneas nuevas, cocina, y mesas que se abren, cierran o cambian de lugar.
 */
const DELIVERIES_TABLE_EVENTS = new Set<string>([
  'item_added',
  'session_opened',
  'session_closed',
  'session_moved',
]);

/**
 * Respaldo de «Ocupadas» y del plano en su ruta normal cuando no hay stream: se
 * releen en silencio a este intervalo. Es también cada cuánto se mira si ya toca
 * la lectura completa de respaldo.
 */
export const OCCUPIED_REFRESH_MS = 15_000;

/**
 * QUI-1396 — con el stream conectado cada aviso relee solo su mesa. Por si uno
 * se pierde, el plano completo se relee cada tanto: más seguido en las vistas
 * que muestran cuentas y de vez en cuando en «Mis entregas».
 */
export const OCCUPIED_FULL_READ_MS = 60_000;
export const FLOOR_FULL_READ_MS = 5 * 60_000;

/**
 * Eventos que cambian una cuenta y con los que `AdminTablesSseService` no relee
 * el plano por su cuenta (abrir, cerrar y los cambios de mesa ya lo hacen).
 */
const OCCUPIED_TABLE_EVENTS = new Set<string>([
  'item_added',
  'guest_count_changed',
  'session_moved',
  'session_paid',
  'payment.pending',
  'payment.confirmed',
  'table_payment_pending',
  'table_payment_confirmed',
  'order.list_updated',
  'order.items.updated',
]);

interface TablesStats {
  total: number;
  available: number;
  occupied: number;
  reserved: number;
  cleaning: number;
}

/**
 * Floor-map page.
 *
 * Renders the entire floor (every `tables` row) and lets the operator
 * open an available table or jump into an existing session. State is
 * pulled from the `floor-map` endpoint, which returns the live
 * `effective_status` (occupied if a session is open).
 */
@Component({
  selector: 'app-tables-floor-page',
  standalone: true,
  imports: [
    CommonModule,
    ButtonComponent,
    StickyHeaderComponent,
    StatsComponent,
    CardComponent,
    IconComponent,
    ScrollableTabsComponent,
    SpinnerComponent,
    TableFloorMapComponent,
    OccupiedTablesBoardComponent,
    OpenTableModalComponent,
    SeatBookingModalComponent,
    QuickStatusModalComponent,
    TableActionsMenuComponent,
    TableQuickActionsComponent,
  ],
  templateUrl: './tables-floor-page.component.html',
  styleUrl: './tables-floor-page.component.scss',
})
export class TablesFloorPageComponent implements OnInit {
  private readonly tablesService = inject(TablesService);
  private readonly adminTablesSseService = inject(AdminTablesSseService);
  private readonly router = inject(Router);
  private readonly toastService = inject(ToastService);
  private readonly destroyRef = inject(DestroyRef);
  private readonly injector = inject(Injector);
  private readonly authFacade = inject(AuthFacade);
  private readonly dialogService = inject(DialogService);
  private readonly kdsSse = inject(KdsSseService);
  /** Misma fuente del modo de cocina que la pantalla de la mesa. */
  private readonly kitchenTicketPrint = inject(KitchenTicketPrintService);

  /**
   * QUI-1328 — dentro de otra vista («Mi restaurante»): sin cabecera ni
   * tarjetas de totales, con las pestañas en una línea y scroll propio.
   */
  readonly embedded = input(false);

  private readonly floorMap = viewChild(TableFloorMapComponent);

  readonly tables = this.tablesService.floorTables;

  /** Pestaña elegida. Se recuerda en este equipo, por usuario. */
  readonly view = signal<FloorView>(this.readView());
  /** Mesas con cuenta abierta por el usuario que tiene la sesión. */
  readonly myTables = computed(() =>
    tablesOpenedBy(this.tables(), this.authFacade.user()?.id),
  );
  /** Mesas tocadas por los avisos, pendientes de releer en el plano. */
  private readonly floorChanges = new FloorChanges();
  /** Lo mismo para las cuentas de «Mis entregas». */
  private readonly deliveryChanges = new FloorChanges();
  /** Último aviso visto de cada stream, para notar si se saltó alguno. */
  private readonly lastSeq = new WeakMap<object, number>();
  /** Se notó un aviso perdido: hay que releer aunque el visible no lo pida. */
  private readonly missedEvent$ = new Subject<void>();
  private fullFloorReadAt = Date.now();
  /** Relectura inmediata del plano al entrar a una vista que muestra cuentas. */
  private readonly refreshOccupied$ = new Subject<void>();
  /** QUI-1326 — mesas con cuenta abierta, de cualquier mesero. */
  readonly occupiedCount = computed(() => buildOccupiedCards(this.tables()).length);
  readonly visibleTables = computed(() =>
    this.view() === 'mine' ? this.myTables() : this.tables(),
  );
  readonly headerTabs = computed<StickyHeaderTab[]>(() => [
    { id: 'all', label: 'Todas', icon: 'table' },
    { id: 'mine', label: `Mis mesas (${this.myTables().length})`, icon: 'user' },
    {
      id: 'deliveries',
      // Sin cargar todavía no hay cifra que mostrar (un «0» mentiría).
      label: this.deliveriesLoaded()
        ? `Mis entregas (${this.deliveryCount()})`
        : 'Mis entregas',
      icon: 'package',
    },
    { id: 'occupied', label: `Ocupadas (${this.occupiedCount()})`, icon: 'users' },
  ]);

  // ── Mis entregas (QUI-1304) ─────────────────────────────────────────
  // Se arma con las sesiones de MIS mesas (el mismo contrato y permisos de la
  // pantalla de la mesa) y se entrega por línea de la cuenta: el endpoint del
  // KDS exige ser dueño de la estación y una mesera no lo es.
  /** Sesiones abiertas de mis mesas, leídas con `getSession`. */
  readonly deliverySessions = signal<TableSession[]>([]);
  readonly deliveriesLoading = signal(false);
  readonly deliveriesError = signal<string | null>(null);
  readonly deliveriesLoaded = signal(false);
  /** Entrega en curso: `all`, `g:<grupo>` o `i:<línea>`. Bloquea las demás. */
  readonly deliveriesBusy = signal<string | null>(null);
  /** Reloj del tiempo transcurrido (se refresca cada 30 s y en cada carga). */
  readonly deliveriesNow = signal(Date.now());
  private deliveriesRequest: Subscription | null = null;
  private readonly mySessionIds = computed<Set<number>>(() => {
    const ids = new Set<number>();
    for (const t of this.myTables()) {
      if (t.active_session?.id != null) ids.add(t.active_session.id);
    }
    return ids;
  });
  /** Solo lo entregable de mis mesas, lo más antiguo primero. */
  readonly deliveryGroups = computed<DeliveryGroup[]>(() => {
    const mine = this.mySessionIds();
    return buildDeliveryGroups(
      this.deliverySessions().filter((s) => mine.has(s.id)),
      { physicalKitchen: this.kitchenTicketPrint.isPhysicalKitchen() },
    );
  });
  readonly deliveryCount = computed(() =>
    this.deliveryGroups().reduce((n, g) => n + g.lines.length, 0),
  );
  /** Órdenes de mis mesas: así se reconoce un ticket del KDS como mío. */
  private readonly myOrderIds = computed<Set<number>>(() => {
    const ids = new Set<number>();
    for (const t of this.myTables()) {
      if (t.active_session?.order_id != null) ids.add(t.active_session.order_id);
    }
    return ids;
  });
  readonly isLoading = signal(false);
  /** El plano no cargó: sin él no se sabe cuáles son mis mesas. */
  readonly floorFailed = signal(false);
  /**
   * Hasta tener el plano y las cuentas de mis mesas no hay vacío que afirmar:
   * mientras cargan se ve la carga, y si el plano falla, el error con
   * «Reintentar» (no «No tienes nada listo»).
   */
  readonly deliveriesView = computed<DeliveriesView>(() => {
    if (this.deliveryGroups().length > 0) return 'list';
    if (this.deliveriesLoading() || this.isLoading()) return 'loading';
    if (this.floorFailed() || this.deliveriesError()) return 'error';
    return this.deliveriesLoaded() ? 'empty' : 'loading';
  });
  readonly deliveriesErrorText = computed(() =>
    this.floorFailed()
      ? 'No se pudo cargar el mapa de mesas.'
      : this.deliveriesError(),
  );
  readonly selectedTable = signal<Table | null>(null);
  readonly isOpenModalOpen = signal(false);
  readonly isOpeningSession = signal(false);
  readonly isSeatModalOpen = signal(false);
  readonly seatTable = signal<Table | null>(null);
  readonly isQuickStatusOpen = signal(false);
  readonly quickStatusTable = signal<Table | null>(null);

  // ── Menú «⋯» de cada mesa (QUI-1389) ────────────────────────────────
  private readonly can = computed(() =>
    permissionCheck(this.authFacade.userPermissions(), this.authFacade.userRoles()),
  );
  /** Mesas donde la persona tiene algo que hacer: solo esas muestran «⋯». */
  readonly actionTableIds = computed(() => tablesWithActions(this.tables(), this.can()));
  /** Menú abierto de una mesa sin cuenta (reservada o en limpieza). */
  readonly stateMenu = signal<TableActionsRequest | null>(null);
  readonly stateActions = computed(() => {
    const open = this.stateMenu();
    return open ? buildTableStateActions(this.freshTable(open.table), this.can()) : [];
  });
  /**
   * Mesas con cuenta sobre las que se está actuando. Casi siempre una: la
   * anterior solo se conserva si aún tiene algo en curso (un envío a cocina).
   */
  readonly accountMenus = signal<(TableActionsRequest & { key: number })[]>([]);
  private readonly accountMenuRefs = viewChildren<TableQuickActionsComponent>('accountMenu');
  private lastMenuKey = 0;
  readonly openActionsTableId = computed(
    () =>
      this.stateMenu()?.table.id ??
      this.accountMenuRefs().find((menu) => menu.menuOpen())?.table().id ??
      null,
  );
  /** Sentar desde «⋯» no sale del plano; tocar la mesa sí entra a la cuenta. */
  readonly stayOnFloor = signal(false);
  private readonly refreshFloor$ = new Subject<void>();

  /**
   * Live counts de mesas con sesión abierta, alimentados por el SSE
   * staff. Se renderizan como badges sobre la celda correspondiente.
   * Vacío hasta que llegue el primer `snapshot` o un `item_added` con
   * `session_id` conocido.
   */
  readonly liveCounts = computed<Map<number, AdminTablesLivePayload>>(
    () => this.adminTablesSseService.tablesLive(),
  );
  readonly paidSessionIds = this.adminTablesSseService.paidSessionIds;
  readonly sseConnectionState = computed(
    () => this.adminTablesSseService.connectionState(),
  );
  readonly sseMode = computed(() => this.adminTablesSseService.mode());
  /**
   * Mesa que llamó al mesero (`table_call_waiter`). Alimenta el destello
   * dorado de 1s en `TableFloorMapComponent` vía `[callingTableId]`.
   */
  readonly callingTableId = computed(
    () => this.adminTablesSseService.waiterCall()?.table_id ?? null,
  );

  readonly headerActions = computed<StickyHeaderActionButton[]>(() => {
    const actions: StickyHeaderActionButton[] = [];
    if (this.view() === 'deliveries') {
      actions.push({
        id: 'deliver-all',
        label: 'Entregar todo',
        variant: 'primary',
        icon: 'check',
        disabled: this.deliveryCount() === 0 || this.deliveriesBusy() != null,
      });
    }
    actions.push(
    {
      id: 'manage',
      label: 'Gestionar mesas',
      variant: 'outline',
      icon: 'settings',
    },
    {
      id: 'refresh',
      label: 'Refrescar',
      variant: 'ghost',
      icon: 'refresh-cw',
    },
    );
    return actions;
  });

  readonly stats = computed<TablesStats>(() => {
    const list = this.tables();
    return {
      total: list.length,
      available: list.filter((t) => (t.effective_status ?? t.status) === 'available').length,
      occupied: list.filter((t) => (t.effective_status ?? t.status) === 'occupied').length,
      reserved: list.filter((t) => (t.effective_status ?? t.status) === 'reserved').length,
      cleaning: list.filter((t) => (t.effective_status ?? t.status) === 'cleaning').length,
    };
  });

  /** QUI-1328 — totales en una línea para la vista que la incrusta. */
  readonly statsLabel = computed(() => {
    const { available, occupied, reserved, cleaning } = this.stats();
    const blocked = reserved + cleaning;
    return (
      `${available} disponibles · ${occupied} ocupadas` +
      (blocked > 0 ? ` · ${blocked} reservadas o en limpieza` : '')
    );
  });

  constructor() {
    // La mesa cambió con el menú abierto y ya no hay nada que ofrecer.
    effect(() => {
      const menu = this.stateMenu();
      if (!menu || this.stateActions().length > 0) return;
      untracked(() => {
        this.stateMenu.set(null);
        menu.anchor.focus({ preventScroll: true });
        this.warnTableChanged(menu.table);
      });
    });

    const tableEvents$ = this.liveEvents(this.adminTablesSseService.lastEvent);
    const kitchenEvents$ = this.liveEvents(this.kdsSse.lastEvent);

    // «Mis entregas» en vivo: mientras es la vista activa, los eventos de
    // mesas y del KDS (plato listo, entregado, línea nueva…) de MIS mesas
    // releen la lista en silencio; los de mesas ajenas no. La ventana junta las
    // ráfagas (un envío a cocina trae varios) sin esperar a que haya silencio.
    merge(
      tableEvents$.pipe(
        filter(
          (e) =>
            (e.type.startsWith('kitchen.') || DELIVERIES_TABLE_EVENTS.has(e.type)) &&
            this.tableEventTouchesMine(e.type, e.data),
        ),
        tap((e) => this.deliveryChanges.add(e.data)),
      ),
      kitchenEvents$.pipe(
        filter((e) => e.type.startsWith('ticket.') && this.ticketTouchesMine(e)),
        tap((e) => this.deliveryChanges.add('ticket' in e ? e.ticket : null)),
      ),
      this.missedEvent$,
    )
      .pipe(
        filter(() => this.view() === 'deliveries'),
        auditTime(DELIVERIES_LIVE_WINDOW_MS),
        // Una entrega en curso ya trae la cuenta actualizada; releer a la vez
        // podría pintar una foto anterior a esa entrega.
        filter(() => this.view() === 'deliveries' && this.deliveriesBusy() == null),
        takeUntilDestroyed(),
      )
      .subscribe(() => this.loadDeliveries({ silent: true, onlyChanged: true }));

    // «Ocupadas» y el plano en vivo: productos, cocina y pagos releen sus mesas
    // en silencio (sin «Cargando»; si falla, queda lo que ya estaba en pantalla).
    const occupiedLive$ = merge(
      tableEvents$.pipe(
        filter(
          (e) => e.type.startsWith('kitchen.') || OCCUPIED_TABLE_EVENTS.has(e.type),
        ),
        tap((e) => this.floorChanges.add(e.data)),
      ),
      kitchenEvents$.pipe(
        filter((e) => e.type.startsWith('ticket.')),
        tap((e) => this.floorChanges.add('ticket' in e ? e.ticket : null)),
      ),
      this.missedEvent$,
    ).pipe(
      filter(() => this.showsAccounts()),
      auditTime(DELIVERIES_LIVE_WINDOW_MS),
    );
    // Respaldo: si un aviso se pierde, el plano se corrige solo.
    const backup$ = interval(OCCUPIED_REFRESH_MS).pipe(
      filter(() => !document.hidden && this.isFullReadDue()),
      tap(() => this.floorChanges.addAll()),
    );
    // Al reconectar se recupera lo que pasó en el corte, en cualquier pestaña:
    // estados del plano, conteos y cuentas.
    const snapshotsBefore = this.adminTablesSseService.snapshotCount();
    const reconnected$ = toObservable(this.adminTablesSseService.snapshotCount).pipe(
      filter((count) => count > snapshotsBefore + 1),
      tap(() => this.floorChanges.addAll()),
    );
    merge(
      merge(occupiedLive$, this.refreshOccupied$).pipe(
        filter(() => this.showsAccounts()),
      ),
      reconnected$,
      backup$,
      this.refreshFloor$,
    )
      .pipe(
        filter(() => !this.isLoading()),
        switchMap(() => this.readTouchedTables()),
        takeUntilDestroyed(),
      )
      .subscribe(() => {
        // Solo se llega aquí en «Mis entregas» tras una reconexión, el respaldo o una acción.
        if (this.view() === 'deliveries' && this.deliveriesBusy() == null) {
          this.loadDeliveries({ silent: true });
        }
      });
  }

  /**
   * Avisos nuevos de un stream (el valor que la señal ya tenía no cuenta). Dos
   * avisos seguidos dejan ver solo el último: si el número salta, se relee todo.
   */
  private liveEvents<T extends { seq?: number }>(source: Signal<T | null>): Observable<T> {
    this.lastSeq.set(source, source()?.seq ?? 0);
    return toObservable(source).pipe(
      skip(1),
      filter((e): e is NonNullable<typeof e> => e != null),
      tap((e) => {
        if (e.seq == null) return;
        if (e.seq > (this.lastSeq.get(source) ?? 0) + 1) {
          this.floorChanges.addAll();
          this.deliveryChanges.addAll();
          this.missedEvent$.next();
        }
        this.lastSeq.set(source, e.seq);
      }),
      share(),
    );
  }

  /** ¿Ya toca releer el plano completo por si se perdió algún aviso? */
  private isFullReadDue(): boolean {
    const accounts = this.showsAccounts();
    const live = this.adminTablesSseService.connectionState() === 'open';
    if (accounts && !live && !this.embedded()) return true;
    const every = accounts ? OCCUPIED_FULL_READ_MS : FLOOR_FULL_READ_MS;
    // Se mira cada 15 s y la marca es de cuando llegó la respuesta: sin margen,
    // siempre faltaría un instante y se esperaría una vuelta más.
    return Date.now() - this.fullFloorReadAt >= every - OCCUPIED_REFRESH_MS / 2;
  }

  /** Relee en silencio las mesas tocadas; sin avisos pendientes, todo el plano. */
  private readTouchedTables(): Observable<unknown> {
    const touched = this.floorChanges.take();
    const ids = touchedTableIds(
      touched,
      this.tables(),
      this.tablesService.isReadingFloor(),
    );
    if (ids !== 'all' && ids.length === 0) return EMPTY;
    let done = false;
    return this.tablesService.getFloorMap(ids === 'all' ? null : ids).pipe(
      tap(() => {
        done = true;
        this.floorFailed.set(false);
        if (ids === 'all') this.fullFloorReadAt = Date.now();
      }),
      catchError(() => of(null)),
      finalize(() => {
        if (!done) this.floorChanges.restore(touched);
      }),
    );
  }

  ngOnInit(): void {
    this.loadFloor({ shared: true });
    // Todas las vistas muestran cómo va la cocina de cada mesa.
    this.connectKitchenStream();
    interval(30_000)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe(() => this.deliveriesNow.set(Date.now()));
    // Conectar el SSE staff al entrar a la página. La desconexión
    // ocurre en `DestroyRef.onDestroy` (zoneless-safe; equivalente a
    // ngOnDestroy sin la sobrecarga del ciclo de vida Angular clásico).
    this.adminTablesSseService.connect();
    this.destroyRef.onDestroy(() => {
      this.adminTablesSseService.disconnect();
      // En el Panel principal nadie más usa la cocina: al salir se cierra. La
      // pantalla de la mesa o el KDS la vuelven a abrir al entrar.
      if (this.embedded()) this.kdsSse.disconnect();
    });
  }

  loadFloor(opts: { shared?: boolean } = {}): void {
    this.isLoading.set(true);
    this.tablesService
      .getFloorMap(null, opts)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          this.isLoading.set(false);
          this.floorFailed.set(false);
          this.fullFloorReadAt = Date.now();
          // «Mis entregas» depende de cuáles son mis mesas: se carga después.
          if (this.view() === 'deliveries') this.loadDeliveries();
        },
        error: (err: unknown) => {
          this.isLoading.set(false);
          this.floorFailed.set(true);
          this.toastService.error(
            typeof err === 'string' ? err : 'Error al cargar el mapa de mesas',
          );
        },
      });
  }

  /**
   * Relee el plano sin desmontarlo: conserva el acercamiento y la posición.
   * `loadFloor` muestra «Cargando» y vuelve a encuadrar. Siempre completo: una
   * acción puede tocar varias mesas y los avisos pendientes ser de otras.
   */
  refreshFloor(): void {
    this.floorChanges.addAll();
    this.refreshFloor$.next();
  }

  onHeaderAction(id: string): void {
    if (id === 'manage') {
      this.router.navigate(['/admin/restaurant-ops/tables/manage']);
    } else if (id === 'refresh') {
      this.loadFloor();
    } else if (id === 'deliver-all') {
      void this.deliverAll();
    }
  }

  // ── Mis entregas: carga y entrega ────────────────────────────────────
  /**
   * Lee las cuentas de mis mesas. `silent` (recarga en vivo): no muestra
   * «Cargando», no avisa con toasts y, si una cuenta no se pudo leer, conserva
   * la que ya estaba en pantalla. `onlyChanged`: relee solo las cuentas que
   * tocaron los avisos y conserva las demás.
   */
  loadDeliveries(opts: { silent?: boolean; onlyChanged?: boolean } = {}): void {
    const silent = opts.silent === true;
    const ids = Array.from(this.mySessionIds());
    this.deliveriesNow.set(Date.now());
    this.deliveriesRequest?.unsubscribe();
    if (!opts.onlyChanged) this.deliveryChanges.addAll();
    const touched = this.deliveryChanges.take();
    if (ids.length === 0) {
      this.deliverySessions.set([]);
      this.deliveriesError.set(null);
      this.deliveriesLoading.set(false);
      this.deliveriesLoaded.set(true);
      return;
    }
    if (!silent) this.deliveriesLoading.set(true);
    const previous = new Map(this.deliverySessions().map((s) => [s.id, s]));
    const mine = this.myTables();
    const touchedTables = touchedTableIds(touched, mine);
    const changed =
      touchedTables === 'all'
        ? null
        : new Set(
            mine
              .filter((t) => touchedTables.includes(t.id))
              .map((t) => t.active_session?.id),
          );
    let done = false;
    this.deliveriesRequest = forkJoin(
      ids.map((id) => {
        const known = previous.get(id);
        return known && changed && !changed.has(id)
          ? of(known)
          : this.tablesService.getSession(id).pipe(catchError(() => of(null)));
      }),
    )
      .pipe(
        takeUntilDestroyed(this.destroyRef),
        finalize(() => {
          // Reemplazada a medias por otra carga: esta la hereda.
          if (!done) this.deliveryChanges.restore(touched);
        }),
      )
      .subscribe((sessions) => {
        done = sessions.every((s) => s != null);
        const loaded = sessions
          .map((s, i) => s ?? (silent ? previous.get(ids[i]) ?? null : null))
          .filter((s): s is TableSession => s != null);
        this.deliverySessions.set(loaded);
        // También cierra una carga visible que esta recarga haya reemplazado.
        this.deliveriesLoading.set(false);
        this.deliveriesLoaded.set(true);
        if (loaded.length === 0) {
          this.deliveriesError.set('No se pudieron cargar las entregas de tus mesas.');
        } else {
          this.deliveriesError.set(null);
          if (!silent && loaded.length < ids.length) {
            this.toastService.warning(
              'Algunas de tus mesas no se pudieron cargar. Toca «Actualizar» para reintentar.',
            );
          }
        }
      });
  }

  /** «Reintentar»: si falló el plano, se relee (y con él, las entregas). */
  retryDeliveries(): void {
    if (this.floorFailed()) this.loadFloor();
    else this.loadDeliveries();
  }

  /**
   * ¿Un evento de mesas puede cambiar mis entregas? Si nombra cuentas y
   * ninguna es mía, no. Una mesa recién abierta cuenta si la abrí yo. Sin ids,
   * por las dudas, sí.
   */
  private tableEventTouchesMine(type: string, data: unknown): boolean {
    if (type === 'session_opened') {
      const openedBy = liveId(data, 'opened_by');
      return openedBy == null || openedBy === Number(this.authFacade.user()?.id);
    }
    const ids = LIVE_SESSION_KEYS.map((key) => liveId(data, key)).filter(
      (id): id is number => id != null,
    );
    if (ids.length === 0) return true;
    const mine = this.mySessionIds();
    return ids.some((id) => mine.has(id));
  }

  /** ¿Un ticket del KDS es de una orden de mis mesas? Sin orden, por las dudas sí. */
  private ticketTouchesMine(event: KdsEvent): boolean {
    const orderId = 'ticket' in event ? liveId(event.ticket, 'order_id') : null;
    return orderId == null || this.myOrderIds().has(orderId);
  }

  elapsed(since: number): string {
    return elapsedLabel(since, this.deliveriesNow());
  }

  deliverLine(line: DeliveryLine): void {
    if (this.deliveriesBusy() != null) return;
    this.runDeliveries([line], `i:${line.orderItemId}`);
  }

  /** «Entregar» de un ticket completo: sus líneas listas, una por una. */
  deliverGroup(group: DeliveryGroup): void {
    if (this.deliveriesBusy() != null) return;
    this.runDeliveries(group.lines, `g:${group.key}`);
  }

  async deliverAll(): Promise<void> {
    const lines = this.deliveryGroups().flatMap((g) => g.lines);
    if (lines.length === 0 || this.deliveriesBusy() != null) return;
    const ok = await this.dialogService.confirm({
      title: 'Entregar todo',
      message:
        lines.length === 1
          ? '¿Marcar como entregado el ítem listo para entregar?'
          : `¿Marcar como entregados los ${lines.length} ítems listos para entregar?`,
      confirmText: 'Entregar todo',
      cancelText: 'Cancelar',
      confirmVariant: 'primary',
    });
    if (!ok) return;
    this.runDeliveries(lines, 'all');
  }

  /**
   * Entrega cada línea por la cuenta de su mesa (`markItemDelivered`), en
   * serie. El backend registra quién y cuándo, y es idempotente: lo que otro
   * ya entregó no se vuelve a marcar. Cada sesión devuelta reemplaza la local.
   */
  private runDeliveries(lines: DeliveryLine[], busyKey: string): void {
    this.deliveriesBusy.set(busyKey);
    from(lines)
      .pipe(
        concatMap((line) =>
          this.tablesService.markItemDelivered(line.sessionId, line.orderItemId).pipe(
            map((session): { session: TableSession | null; error: unknown } => ({
              session,
              error: null,
            })),
            catchError((error: unknown) => of({ session: null, error })),
          ),
        ),
        tap((r) => {
          if (r.session) this.applyDeliverySession(r.session);
        }),
        toArray(),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe((results) => {
        this.deliveriesBusy.set(null);
        const failed = results.filter((r) => r.session == null);
        const done = results.length - failed.length;
        if (done > 0) {
          this.toastService.success(
            done === 1 ? 'Entrega registrada' : `${done} entregas registradas`,
          );
        }
        if (failed.length > 0) {
          const reason = kitchenMutationErrorText(failed[0].error);
          this.toastService.error(
            results.length === 1
              ? reason
              : `No se pudieron entregar ${failed.length} ítems: ${reason}`,
          );
          // El estado real pudo cambiar (otro mesero, cocina): se relee.
          this.loadDeliveries();
        }
      });
  }

  private applyDeliverySession(session: TableSession): void {
    this.deliverySessions.update((list) =>
      list.map((s) => (s.id === session.id ? session : s)),
    );
  }

  /**
   * Con el plano a la vista, una pestaña elegida con el mouse suelta el foco para
   * que las flechas muevan el mapa. Con teclado (`detail` 0) lo conserva.
   */
  releaseTabFocus(ev: MouseEvent): void {
    if (ev.detail === 0 || (this.view() !== 'all' && this.view() !== 'mine')) return;
    if (ev.target instanceof Element) ev.target.closest<HTMLElement>('[data-tab-id]')?.blur();
  }

  onTabChanged(id: string): void {
    const view = toFloorView(id);
    const previous = this.view();
    if (view === previous) return;
    this.view.set(view);
    if (view === 'deliveries') this.loadDeliveries();
    // Entra con las cuentas al día, sin vaciar lo que ya se ve.
    // Desde «Mis entregas», el plano pudo quedar atrás: ahí no se relee solo.
    if (view === 'occupied' || (previous === 'deliveries' && this.showsAccounts())) {
      this.floorChanges.addAll();
      this.refreshOccupied$.next();
    }
    try {
      localStorage.setItem(this.viewStorageKey(), view);
    } catch {
      // Storage lleno o bloqueado: la elección vale hasta salir de la pantalla.
    }
    this.refitFloor();
  }

  /** El plano conserva su encuadre al cambiar la lista: se centra en lo visible. */
  refitFloor(): void {
    afterNextRender(() => this.floorMap()?.refit(), {
      injector: this.injector,
    });
  }

  /**
   * El «listo» de cocina viaja por el stream del KDS, no por el de mesas. Se
   * conecta como en la pantalla de la mesa (idempotente, servicio raíz
   * compartido con la mesa y las estaciones, que tampoco lo cierran).
   */
  private connectKitchenStream(): void {
    this.kdsSse.connect();
  }

  /** «Ocupadas» y el plano muestran el estado y el saldo de cada cuenta. */
  private showsAccounts(): boolean {
    return this.view() !== 'deliveries';
  }

  private viewStorageKey(): string {
    return `${FLOOR_VIEW_STORAGE_KEY}:${this.authFacade.user()?.id ?? 'anon'}`;
  }

  private readView(): FloorView {
    try {
      return toFloorView(localStorage.getItem(this.viewStorageKey()));
    } catch {
      return 'all';
    }
  }

  onTableClick(t: Table): void {
    this.stayOnFloor.set(false);
    const status = t.effective_status ?? t.status;
    // Shortcut 1: occupied + active session → navigate (current behavior).
    if (status === 'occupied' && t.active_session) {
      this.router.navigate([
        '/admin/restaurant-ops/tables/session',
        t.active_session.id,
      ]);
      return;
    }
    // Shortcut 2: reserved with pending bookings → seat modal.
    if (status === 'reserved' && (t.pending_bookings?.length ?? 0) > 0) {
      this.seatTable.set(t);
      this.isSeatModalOpen.set(true);
      return;
    }
    // Shortcut 3: available without an active session → open-table modal
    // (preserves the original UX for the happy path).
    if (status === 'available' && !t.active_session) {
      this.selectedTable.set(t);
      this.isOpenModalOpen.set(true);
      return;
    }
    // Shortcut 4: mesa marcada como `occupied` por un escaneo de QR-mesa
    // pero sin sesión POS abierta todavía. El operador adopta la mesa
    // abriendo una sesión sobre la misma fila (backend ya lo permite
    // en `openTableSessionPublic` / `openSession`; el form del modal
    // reusa el mismo flujo POS estándar).
    if (t.status === 'occupied' && !t.active_session) {
      this.selectedTable.set(t);
      this.isOpenModalOpen.set(true);
      return;
    }
    // Everything else (cleaning, reserved without bookings, etc.) opens
    // the quick-status modal so the operator can flip the mesa to another
    // state without leaving the floor page.
    this.openQuickStatus(t);
  }

  openQuickStatus(t: Table): void {
    this.quickStatusTable.set(t);
    this.isQuickStatusOpen.set(true);
  }

  closeQuickStatus(): void {
    this.isQuickStatusOpen.set(false);
    this.quickStatusTable.set(null);
  }

  onQuickStatusChanged(_status: TableStatus): void {
    // Modal already closed itself; re-read the floor to reflect the new
    // status, keeping the operator's zoom and position.
    this.closeQuickStatus();
    this.refreshFloor();
  }

  /** La mesa como está ahora en el plano, no como estaba al abrir el menú. */
  private freshTable(table: Table): Table {
    return this.tables().find((t) => t.id === table.id) ?? table;
  }

  /** «⋯» del plano y de «Ocupadas». */
  openTableActions({ table, anchor }: TableActionsRequest): void {
    const fresh = this.freshTable(table);
    if (!hasOpenAccount(fresh)) {
      this.stateMenu.set({ table: fresh, anchor });
      return;
    }
    const busy = new Set(
      this.accountMenuRefs()
        .filter((menu) => menu.busy())
        .map((menu) => menu.anchor()),
    );
    this.accountMenus.update((menus) => [
      ...menus.filter((menu) => busy.has(menu.anchor)),
      { table: fresh, anchor, key: ++this.lastMenuKey },
    ]);
  }

  /** Al volver, el plano queda con el mismo acercamiento y posición. */
  rememberFloorView(): void {
    this.floorMap()?.rememberView();
  }

  closeAccountMenu(key: number): void {
    this.accountMenus.update((menus) => menus.filter((menu) => menu.key !== key));
  }

  onStateAction(id: string): void {
    const menu = this.stateMenu();
    this.stateMenu.set(null);
    if (!menu) return;
    menu.anchor.focus({ preventScroll: true });
    const table = this.freshTable(menu.table);
    const action = buildTableStateActions(table, this.can()).find((a) => a.id === id);
    if (!action) {
      this.warnTableChanged(table);
      this.refreshFloor();
      return;
    }
    this.runStateAction(action.id, table);
  }

  private warnTableChanged(table: Table): void {
    this.toastService.warning(`${table.name} cambió en otro equipo. Revisa su estado.`);
  }

  private runStateAction(id: TableStateActionId, table: Table): void {
    switch (id) {
      case 'seat':
        this.stayOnFloor.set(true);
        this.seatTable.set(table);
        this.isSeatModalOpen.set(true);
        return;
      case 'release':
        this.releaseTable(table);
        return;
    }
  }

  /** «Dejar libre»: lo mismo que tocar la píldora «Limpieza». */
  private releaseTable(table: Table): void {
    this.tablesService
      .releaseTable(table.id, table.active_session?.id ?? null)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          this.toastService.success(`${table.name} disponible`);
          this.refreshFloor();
        },
        error: (err: unknown) => {
          this.toastService.error(
            typeof err === 'string' ? err : 'No se pudo marcar la mesa como disponible',
          );
          this.refreshFloor();
        },
      });
  }

  closeSeatModal(): void {
    this.isSeatModalOpen.set(false);
    this.seatTable.set(null);
  }

  onBookingSeated(): void {
    if (this.stayOnFloor()) this.refreshFloor();
    else this.loadFloor();
  }

  onOpenSession(dto: OpenTableSessionDto): void {
    // The modal emits the full `OpenTableSessionDto` (including the optional
    // `customer_id`); forward it verbatim so the chosen client reaches the
    // backend instead of being dropped by a narrower local type (Paso 10).
    this.isOpeningSession.set(true);
    this.tablesService
      .openSession(dto)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (session) => {
          this.isOpeningSession.set(false);
          this.isOpenModalOpen.set(false);
          this.selectedTable.set(null);
          this.toastService.success(`Mesa abierta — sesión #${session.id}`);
          this.router.navigate([
            '/admin/restaurant-ops/tables/session',
            session.id,
          ]);
          this.loadFloor();
        },
        error: (err: unknown) => {
          this.isOpeningSession.set(false);
          this.isOpenModalOpen.set(false);
          this.selectedTable.set(null);
          this.loadFloor();
          const msg = typeof err === 'string' ? err : 'Error al abrir la mesa';
          this.toastService.warning(
            msg.toLowerCase().includes('abierta') ||
              msg.toLowerCase().includes('open') ||
              msg.toLowerCase().includes('ocupad')
              ? 'Esta mesa ya fue abierta por otro mesero.'
              : msg,
          );
        },
      });
  }

  onCloseModal(): void {
    this.isOpenModalOpen.set(false);
    this.selectedTable.set(null);
  }
}
