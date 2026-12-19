import {
  afterNextRender,
  Component,
  computed,
  DestroyRef,
  inject,
  Injector,
  OnInit,
  signal,
  viewChild,
} from '@angular/core';
import { CommonModule } from '@angular/common';
import { Router } from '@angular/router';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import {
  CardComponent,
  IconComponent,
  SpinnerComponent,
  StatsComponent,
  StickyHeaderActionButton,
  StickyHeaderComponent,
  StickyHeaderTab,
  ToastService,
  DialogService,
} from '../../../../../../../shared/components/index';
import { Table, TableStatus, OpenTableSessionDto } from '../../interfaces';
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
import { tablesOpenedBy } from '../../utils/my-tables.util';
import { KitchenTicketsService } from '../../../kds/services/kitchen-tickets.service';
import { KitchenTicket } from '../../../kds/interfaces/kitchen-ticket.interface';

type FloorView = 'all' | 'mine' | 'deliveries';

const FLOOR_VIEW_STORAGE_KEY = 'vendix:tables-floor-view/v1';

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
    StickyHeaderComponent,
    StatsComponent,
    CardComponent,
    IconComponent,
    SpinnerComponent,
    TableFloorMapComponent,
    OpenTableModalComponent,
    SeatBookingModalComponent,
    QuickStatusModalComponent,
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
  private readonly kitchenTicketsService = inject(KitchenTicketsService);
  private readonly dialogService = inject(DialogService);

  private readonly floorMap = viewChild(TableFloorMapComponent);

  readonly tables = this.tablesService.floorTables;

  /** «Todas» o «Mis mesas». Se recuerda en este equipo, por usuario. */
  readonly view = signal<FloorView>(this.readView());
  /** Mesas con cuenta abierta por el usuario que tiene la sesión. */
  readonly myTables = computed(() =>
    tablesOpenedBy(this.tables(), this.authFacade.user()?.id),
  );
  readonly visibleTables = computed(() =>
    this.view() === 'mine' ? this.myTables() : this.tables(),
  );
  readonly headerTabs = computed<StickyHeaderTab[]>(() => [
    { id: 'all', label: 'Todas', icon: 'table' },
    { id: 'mine', label: `Mis mesas (${this.myTables().length})`, icon: 'user' },
    { id: 'deliveries', label: `Mis entregas (${this.deliveries().length})`, icon: 'package' },
  ]);

  // ── Mis entregas (QUI-1304) ─────────────────────────────────────────
  readonly kdsTickets = signal<KitchenTicket[]>([]);
  readonly deliveriesLoading = signal(false);
  readonly deliveriesBusy = signal<number | null>(null);
  private readonly myTableIds = computed<Set<number>>(
    () => new Set(this.myTables().map((t) => t.id)),
  );
  private readonly myOrderIds = computed<Set<number>>(() => {
    const ids = new Set<number>();
    for (const t of this.myTables()) {
      const oid = (t.active_session as any)?.order_id;
      if (oid != null) ids.add(Number(oid));
    }
    return ids;
  });
  /** Tickets de cocina/entrega pendientes de mis mesas, el más antiguo primero. */
  readonly deliveries = computed<KitchenTicket[]>(() => {
    const tables = this.myTableIds();
    const orders = this.myOrderIds();
    return this.kdsTickets()
      .filter((t) => {
        if (!(t.status === 'pending' || t.status === 'in_preparation' || t.status === 'ready')) return false;
        const tId = t.table_id ?? t.table?.id ?? null;
        const oId = (t as any).order_id ?? (t as any).order?.id ?? null;
        return (tId != null && tables.has(Number(tId))) || (oId != null && orders.has(Number(oId)));
      })
      .sort((a, b) => new Date(a.fired_at).getTime() - new Date(b.fired_at).getTime());
  });
  readonly isLoading = signal(false);
  readonly selectedTable = signal<Table | null>(null);
  readonly isOpenModalOpen = signal(false);
  readonly isOpeningSession = signal(false);
  readonly isSeatModalOpen = signal(false);
  readonly seatTable = signal<Table | null>(null);
  readonly isQuickStatusOpen = signal(false);
  readonly quickStatusTable = signal<Table | null>(null);

  /**
   * Live counts de mesas con sesión abierta, alimentados por el SSE
   * staff. Se renderizan como badges sobre la celda correspondiente.
   * Vacío hasta que llegue el primer `snapshot` o un `item_added` con
   * `session_id` conocido.
   */
  readonly liveCounts = computed<Map<number, AdminTablesLivePayload>>(
    () => this.adminTablesSseService.tablesLive(),
  );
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
        disabled: this.deliveries().length === 0 || this.deliveriesBusy() != null,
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

  ngOnInit(): void {
    this.loadFloor();
    if (this.view() === 'deliveries') this.loadDeliveries();
    // Conectar el SSE staff al entrar a la página. La desconexión
    // ocurre en `DestroyRef.onDestroy` (zoneless-safe; equivalente a
    // ngOnDestroy sin la sobrecarga del ciclo de vida Angular clásico).
    this.adminTablesSseService.connect();
    this.destroyRef.onDestroy(() => {
      this.adminTablesSseService.disconnect();
    });
  }

  loadFloor(): void {
    this.isLoading.set(true);
    this.tablesService
      .getFloorMap()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          this.isLoading.set(false);
        },
        error: (err: unknown) => {
          this.isLoading.set(false);
          this.toastService.error(
            typeof err === 'string' ? err : 'Error al cargar el mapa de mesas',
          );
        },
      });
  }

  onHeaderAction(id: string): void {
    if (id === 'manage') {
      this.router.navigate(['/admin/restaurant-ops/tables/manage']);
    } else if (id === 'refresh') {
      this.loadFloor();
      if (this.view() === 'deliveries') this.loadDeliveries();
    } else if (id === 'deliver-all') {
      void this.deliverAll();
    }
  }

  // ── Mis entregas: carga y entrega ────────────────────────────────────
  loadDeliveries(): void {
    this.deliveriesLoading.set(true);
    this.kitchenTicketsService
      .getSnapshot(720)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (snap) => {
          this.kdsTickets.set(snap.tickets ?? []);
          this.deliveriesLoading.set(false);
        },
        error: () => {
          this.kdsTickets.set([]);
          this.deliveriesLoading.set(false);
        },
      });
  }

  elapsedLabel(t: KitchenTicket): string {
    const from = new Date(t.fired_at).getTime();
    if (Number.isNaN(from)) return '';
    const mins = Math.max(0, Math.floor((Date.now() - from) / 60000));
    if (mins < 60) return `${mins} min`;
    const h = Math.floor(mins / 60);
    return `${h} h ${mins % 60} min`;
  }

  ticketOrderLabel(t: KitchenTicket): string {
    const anyT = t as unknown as { order_id?: number | null };
    if (t.order?.order_number) return t.order.order_number;
    return anyT.order_id != null ? `#${anyT.order_id}` : '';
  }

  deliveryItemsLabel(t: KitchenTicket): string {
    const items = t.items ?? [];
    if (items.length === 0) return 'Sin ítems';
    const parts = items.slice(0, 3).map((it: any) => {
      const name = it.product?.name ?? it.name ?? `#${it.product_id}`;
      const variant = it.variant_label ? ` (${it.variant_label})` : '';
      return `${it.quantity ?? 1}× ${name}${variant}`;
    });
    if (items.length > 3) parts.push(`+${items.length - 3} más`);
    return parts.join(', ');
  }

  deliverOne(t: KitchenTicket): void {
    if (this.deliveriesBusy() != null) return;
    this.deliveriesBusy.set(t.id);
    this.kitchenTicketsService.markDelivered(t.id).subscribe({
      next: () => {
        this.deliveriesBusy.set(null);
        this.kdsTickets.update((list) => list.map((x) => (x.id === t.id ? { ...x, status: 'delivered' as any } : x)));
        this.toastService.success('Entrega registrada');
        this.loadDeliveries();
      },
      error: () => {
        this.deliveriesBusy.set(null);
        this.toastService.error('No se pudo marcar la entrega');
      },
    });
  }

  async deliverAll(): Promise<void> {
    const list = this.deliveries();
    if (list.length === 0 || this.deliveriesBusy() != null) return;
    const ok = await this.dialogService.confirm({
      title: 'Entregar todo',
      message: `¿Marcar como entregados los ${list.length} tickets pendientes?`,
      confirmText: 'Entregar todo',
      cancelText: 'Cancelar',
      confirmVariant: 'primary',
    });
    if (!ok) return;
    for (const t of list) {
      this.deliveriesBusy.set(t.id);
      await new Promise<void>((resolve) => {
        this.kitchenTicketsService.markDelivered(t.id).subscribe({
          next: () => { this.kdsTickets.update((xs) => xs.map((x) => (x.id === t.id ? { ...x, status: 'delivered' as any } : x))); resolve(); },
          error: () => resolve(),
        });
      });
    }
    this.deliveriesBusy.set(null);
    this.toastService.success('Entregas registradas');
    this.loadDeliveries();
  }

  onTabChanged(id: string): void {
    const view: FloorView = id === 'mine' ? 'mine' : id === 'deliveries' ? 'deliveries' : 'all';
    if (view === this.view()) return;
    this.view.set(view);
    if (view === 'deliveries') {
      this.loadDeliveries();
    }
    try {
      localStorage.setItem(this.viewStorageKey(), view);
    } catch {
      // Storage lleno o bloqueado: la elección vale hasta salir de la pantalla.
    }
    // El plano conserva su encuadre al cambiar la lista: se centra en lo visible.
    afterNextRender(() => this.floorMap()?.refit(), {
      injector: this.injector,
    });
  }

  private viewStorageKey(): string {
    return `${FLOOR_VIEW_STORAGE_KEY}:${this.authFacade.user()?.id ?? 'anon'}`;
  }

  private readView(): FloorView {
    try {
      const v = localStorage.getItem(this.viewStorageKey());
      return v === 'mine' || v === 'deliveries' ? v : 'all';
    } catch {
      return 'all';
    }
  }

  onTableClick(t: Table): void {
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
    // Modal already closed itself; reload the floor map to reflect the
    // new status on every cell.
    this.closeQuickStatus();
    this.loadFloor();
  }

  closeSeatModal(): void {
    this.isSeatModalOpen.set(false);
    this.seatTable.set(null);
  }

  onBookingSeated(): void {
    this.loadFloor();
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
