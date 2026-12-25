import {
  Component,
  computed,
  DestroyRef,
  effect,
  inject,
  input,
  output,
  signal,
  untracked,
} from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import {
  ButtonComponent,
  IconComponent,
  InputsearchComponent,
  ModalComponent,
  SpinnerComponent,
  ToastService,
} from '../../../../../../../shared/components/index';
import { CurrencyPipe } from '../../../../../../../shared/pipes/currency/currency.pipe';
import {
  AssignOrderToTableResult,
  OrderTableAssignmentPreview,
  Table,
  TableSession,
  TableStatus,
  TransferResult,
} from '../../interfaces';
import { TablesService } from '../../services/tables.service';

/**
 * Modal de destino para "Cambiar de mesa" (PLAN-cambio-mesa-swap · paso 6).
 *
 * Patrón de `quick-status-modal` / `seat-booking-modal`: visibilidad por
 * `isOpen` / `isOpenChange`, mesa origen en `table`, lista completa en
 * `tables`. El footer Confirmar (habilitado solo con destino válido)
 * llama `TablesService.transferSession` para una cuenta abierta, o
 * `reassignOrderToTable` para devolver a mesa una orden cerrada elegible.
 * Emite `confirmed` o `reassigned` según el modo y se cierra al éxito.
 *
 * Reglas de selección:
 *  - el origen se lista marcado con "Origen" y no es elegible;
 *  - en transfer, `reserved` se deshabilita y `occupied` anticipa swap;
 *  - en reassign, solo `available` se habilita, `occupied` se excluye,
 *    y `reserved`/`cleaning` se marcan sin poder seleccionarse;
 *  - el mensaje previo anticipa swap (destino ocupado) o traslado.
 *
 * Modo `assign` (hotfix «asignar mesa desde el detalle de la orden»): la
 * orden puede venir de cualquier canal y no tener mesa (`table` = mesa
 * actual o null). Mismas reglas de selección que `reassign`, con buscador,
 * y el resumen de dinero que devuelve el backend (quitar envío / no cambia
 * el total / bloqueo) antes de confirmar. Emite `assigned`.
 */
@Component({
  selector: 'app-transfer-table-modal',
  standalone: true,
  imports: [
    CommonModule,
    ModalComponent,
    ButtonComponent,
    IconComponent,
    SpinnerComponent,
    InputsearchComponent,
    FormsModule,
    CurrencyPipe,
  ],
  templateUrl: './transfer-table-modal.component.html',
  styleUrl: './transfer-table-modal.component.scss',
})
export class TransferTableModalComponent {
  private readonly tablesService = inject(TablesService);
  private readonly toastService = inject(ToastService);
  private readonly destroyRef = inject(DestroyRef);

  readonly isOpen = input(false);
  readonly table = input<Table | null>(null);
  readonly tables = input<Table[]>([]);
  readonly mode = input<'transfer' | 'reassign' | 'assign'>('transfer');
  readonly orderId = input<number | null>(null);

  readonly isOpenChange = output<boolean>();
  readonly confirmed = output<TransferResult>();
  readonly reassigned = output<TableSession>();
  readonly assigned = output<AssignOrderToTableResult>();

  /** Modo `assign`: filtro del buscador (nombre o zona). */
  readonly search = signal('');
  /** Modo `assign`: decisión de dinero del backend para la confirmación. */
  readonly assignPreview = signal<OrderTableAssignmentPreview | null>(null);
  readonly isLoadingPreview = signal(false);
  readonly previewError = signal<string | null>(null);

  readonly selectedId = signal<number | null>(null);
  readonly isConfirming = signal(false);
  readonly isLoadingTables = signal(false);
  /** Mensaje del último floor-map fallido; se limpia en cada apertura. */
  readonly loadError = signal<string | null>(null);
  private readonly fetchedTables = signal<Table[]>([]);
  /**
   * Memoriza que ya se intentó el GET en ESTA apertura. Es la guarda que
   * corta el bucle: sin ella, la rama de error volvía a dejar todas las
   * condiciones en verde y el modal repetía la petición sin tope.
   */
  private readonly hasFetched = signal(false);

  /**
   * La página ya trae la lista enriquecida (con `active_session` y
   * `effective_status` cruzados del floor-map en `load()`); solo si el
   * padre la pasa vacía se carga `getFloorMap()` aquí (paso 6: el modal
   * carga el floor-map).
   */
  readonly allTables = computed<Table[]>(() =>
    this.tables().length > 0 ? this.tables() : this.fetchedTables(),
  );

  /** Reassignment never swaps accounts: occupied destinations are omitted. */
  readonly visibleTables = computed<Table[]>(() => {
    if (this.mode() === 'transfer') return this.allTables();
    const free = this.allTables().filter(
      (t) => !t.active_session && this.statusOf(t) !== 'occupied',
    );
    if (this.mode() !== 'assign') return free;
    const q = this.normalize(this.search());
    if (!q) return free;
    return free.filter((t) =>
      this.normalize(`${t.name} ${t.zone ?? ''}`).includes(q),
    );
  });

  /** Modo `assign`: plan permitido (null mientras carga o si se bloquea). */
  readonly assignPlan = computed(() => {
    const plan = this.assignPreview()?.plan;
    return plan && plan.allowed ? plan : null;
  });

  /** Modo `assign`: mensaje de bloqueo del backend (dinero, despacho o permiso). */
  readonly assignBlockMessage = computed(() => {
    const plan = this.assignPreview()?.plan;
    return plan && !plan.allowed ? plan.message : null;
  });

  readonly source = computed(() => this.table());

  /** Cada relectura de la cuenta trae otro objeto: la misma mesa no reinicia. */
  private readonly sourceId = computed(() => this.table()?.id ?? null);

  readonly target = computed<Table | null>(() => {
    const id = this.selectedId();
    if (id == null) return null;
    return this.allTables().find((t) => t.id === id) ?? null;
  });

  readonly targetOccupied = computed(() => {
    const t = this.target();
    if (!t) return false;
    return t.active_session != null || this.statusOf(t) === 'occupied';
  });

  readonly isTargetValid = computed(() => {
    const s = this.source();
    const t = this.target();
    if (!t) return false;
    if (this.mode() === 'assign') {
      return this.orderId() != null && this.assignPlan() != null && this.isSelectable(t);
    }
    if (!s) return false;
    if (this.mode() === 'reassign' && this.orderId() == null) return false;
    return this.isSelectable(t);
  });

  readonly canConfirm = computed(
    () =>
      this.isTargetValid() &&
      !this.isConfirming() &&
      !this.isLoadingTables() &&
      !this.isLoadingPreview(),
  );

  readonly previewMessage = computed(() => {
    const s = this.source();
    const t = this.target();
    if (this.mode() === 'assign') {
      if (!t || !this.isTargetValid()) return '';
      return s
        ? `La orden pasará de ${s.name} a ${t.name}; ${s.name} queda en limpieza.`
        : `La orden quedará en ${t.name} como consumo en el local.`;
    }
    if (!s || !t || !this.isTargetValid()) return '';
    if (this.mode() === 'reassign') {
      return `La orden volverá a ${t.name} con una sesión nueva; el cierre anterior se conserva.`;
    }
    return this.targetOccupied()
      ? `${s.name} ↔ ${t.name} intercambian cuentas`
      : `${s.name} → ${t.name}; ${s.name} queda Disponible`;
  });

  readonly title = computed(() => {
    const s = this.source();
    if (this.mode() === 'assign') {
      return s ? `Cambiar mesa — ${s.name}` : 'Asignar mesa';
    }
    if (this.mode() === 'reassign') {
      return s ? `Devolver orden a una mesa — ${s.name}` : 'Devolver orden a una mesa';
    }
    return s ? `Cambiar de mesa — ${s.name}` : 'Cambiar de mesa';
  });

  readonly subtitle = computed(() => {
    if (this.mode() === 'assign') {
      return 'La orden pasa a consumo en el local en la mesa que elijas. Solo se listan mesas sin cuenta abierta.';
    }
    return this.mode() === 'reassign'
      ? 'Elige una mesa disponible. Las reservadas y las que están en limpieza no se pueden usar.'
      : 'Elige la mesa destino. Si está ocupada, ambas cuentas se intercambian.';
  });

  constructor() {
    /*
     * Un ÚNICO effect que depende solo de `isOpen`, del `id` de la mesa,
     * de `mode` y de `orderId`, y que hace todas sus escrituras dentro de `untracked`.
     *
     * Antes había dos: el segundo leía `fetchedTables` / `isLoadingTables`
     * en su guarda y las escribía en la respuesta. En la rama de error
     * (`catchError(() => of([]))`) volvía a dejar las tres condiciones en
     * verde, el effect se re-disparaba y el navegador martillaba
     * `GET floor-map` mientras el modal estuviera abierto. Leer y escribir
     * la misma señal dentro de un effect es exactamente lo que no se debe
     * hacer.
     */
    effect(() => {
      const open = this.isOpen();
      this.sourceId();
      this.mode();
      this.orderId();
      untracked(() => {
        // Reset de selección en cada apertura o cambio de origen (mismo
        // patrón que quick-status-modal con `selectedStatus`).
        this.selectedId.set(null);
        this.isConfirming.set(false);
        this.search.set('');
        this.assignPreview.set(null);
        this.previewError.set(null);
        if (!open) return;
        if (this.mode() === 'assign') this.loadAssignPreview();
        // Cada apertura invalida la lista cacheada: el modal vive montado
        // fuera de un `@if`, así que sin esto la primera carga quedaba
        // congelada de por vida y la vista previa prometía un traslado
        // donde el backend ya iba a hacer un swap (o ofrecía mesas que
        // entretanto pasaron a `reserved` y responden 409).
        this.fetchedTables.set([]);
        this.loadError.set(null);
        this.hasFetched.set(false);
        this.loadFloorMap();
      });
    });
  }

  /**
   * Carga perezosa del floor-map: solo cuando el padre no pasó lista y
   * como MUCHO una vez por apertura. `hasFetched` se marca ANTES de
   * disparar la petición, de modo que ni el éxito ni el error pueden
   * reabrir el ciclo; para reintentar hay que cerrar y volver a abrir.
   */
  private loadFloorMap(): void {
    if (this.hasFetched() || this.isLoadingTables()) return;
    if (this.tables().length > 0) return;
    this.hasFetched.set(true);
    this.isLoadingTables.set(true);
    this.tablesService
      .getFloorMap()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (list) => {
          this.fetchedTables.set(list ?? []);
          this.isLoadingTables.set(false);
        },
        error: (err: unknown) => {
          this.isLoadingTables.set(false);
          // El error deja de disfrazarse de "lista vacía": se guarda y se
          // toastea para que el mesero sepa que falló la carga y no lea
          // "No hay mesas para elegir destino" como si el salón estuviera
          // sin mesas.
          const message =
            typeof err === 'string'
              ? err
              : 'No se pudieron cargar las mesas destino. Cierra y vuelve a abrir para reintentar.';
          this.loadError.set(message);
          this.toastService.error(message);
        },
      });
  }

  /**
   * Modo `assign`: pide al backend la decisión de dinero (una vez por
   * apertura). La escritura la re-evalúa bajo lock; si el envío cambió
   * entretanto, responde 409 gracias a `expected_shipping_cost` y
   * `expected_grand_total`.
   */
  private loadAssignPreview(): void {
    const orderId = this.orderId();
    if (orderId == null) return;
    this.isLoadingPreview.set(true);
    this.tablesService
      .previewOrderTableAssignment(orderId)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (preview) => {
          this.assignPreview.set(preview);
          this.isLoadingPreview.set(false);
        },
        error: (err: unknown) => {
          this.isLoadingPreview.set(false);
          this.previewError.set(
            typeof err === 'string'
              ? err
              : 'No se pudo revisar la orden. Cierra y vuelve a abrir para reintentar.',
          );
        },
      });
  }

  private normalize(value: string): string {
    return value
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()
      .trim();
  }

  close(): void {
    this.isOpenChange.emit(false);
  }

  /** Estado real: `effective_status` del floor-map, si no el persistido. */
  statusOf(t: Table): TableStatus {
    return t.effective_status ?? t.status;
  }

  statusLabel(s: TableStatus): string {
    return TablesService.statusLabel(s);
  }

  statusColor(s: TableStatus): string {
    return TablesService.statusColorVar(s);
  }

  isOrigin(t: Table): boolean {
    return this.source()?.id === t.id;
  }

  isReserved(t: Table): boolean {
    return this.statusOf(t) === 'reserved';
  }

  destinationHint(t: Table): string {
    if (this.mode() !== 'transfer') {
      if (this.statusOf(t) === 'reserved') return 'Reservada — elige una mesa disponible';
      if (this.statusOf(t) === 'cleaning') return 'En limpieza — márcala disponible primero';
    }
    return this.isReserved(t) ? 'Reservada — elige otra mesa' : '';
  }

  /** Transfer may swap with occupied; reassignment requires availability. */
  isSelectable(t: Table): boolean {
    if (this.mode() !== 'transfer') {
      return this.statusOf(t) === 'available' && !t.active_session;
    }
    return !this.isOrigin(t) && !this.isReserved(t);
  }

  isSelected(t: Table): boolean {
    return this.selectedId() === t.id;
  }

  select(t: Table): void {
    if (!this.isSelectable(t) || this.isConfirming()) return;
    this.selectedId.set(t.id);
  }

  /**
   * Línea de cuenta abierta: nº de sesión + nº de personas; total e
   * ítems solo cuando la proyección trae la orden enriquecida ("si
   * hay" — el floor-map trae solo el resumen de sesión).
   */
  accountLine(t: Table): string | null {
    const s = t.active_session;
    if (!s) return null;
    const parts = [`Sesión #${s.id}`];
    if (s.guest_count != null) parts.push(`${s.guest_count} pers.`);
    const order = (
      s as unknown as {
        order?: {
          grand_total?: number | string;
          order_items?: unknown[];
        };
      }
    ).order;
    if (order?.grand_total != null) parts.push(`Total ${order.grand_total}`);
    if (Array.isArray(order?.order_items) && order.order_items.length > 0) {
      parts.push(`${order.order_items.length} ítems`);
    }
    return parts.join(' · ');
  }

  confirm(): void {
    const s = this.source();
    const t = this.target();
    if (this.mode() === 'assign') {
      this.confirmAssign(t);
      return;
    }
    if (!s || !t || !this.isTargetValid() || this.isConfirming()) return;
    this.isConfirming.set(true);
    if (this.mode() === 'reassign') {
      const orderId = this.orderId();
      if (orderId == null) {
        this.isConfirming.set(false);
        return;
      }
      this.tablesService
        .reassignOrderToTable(orderId, t.id)
        .pipe(takeUntilDestroyed(this.destroyRef))
        .subscribe({
          next: (session) => {
            this.isConfirming.set(false);
            this.reassigned.emit(session);
            this.close();
          },
          error: (err: unknown) => {
            this.isConfirming.set(false);
            this.toastService.error(
              typeof err === 'string' ? err : 'No se pudo reasignar la orden a la mesa',
            );
          },
        });
      return;
    }
    this.tablesService
      .transferSession(s.id, t.id)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (result) => {
          this.isConfirming.set(false);
          this.confirmed.emit(result);
          this.close();
        },
        error: (err: unknown) => {
          this.isConfirming.set(false);
          this.toastService.error(
            typeof err === 'string' ? err : 'No se pudo cambiar la mesa',
          );
        },
      });
  }

  private confirmAssign(t: Table | null): void {
    const orderId = this.orderId();
    const plan = this.assignPlan();
    if (!t || orderId == null || !plan || !this.isTargetValid() || this.isConfirming()) {
      return;
    }
    this.isConfirming.set(true);
    this.tablesService
      .assignOrderToTable(orderId, t.id, {
        shipping_cost: plan.shipping_cost,
        grand_total: plan.new_grand_total,
      })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (result) => {
          this.isConfirming.set(false);
          this.assigned.emit(result);
          this.close();
        },
        error: (err: unknown) => {
          this.isConfirming.set(false);
          this.toastService.error(
            typeof err === 'string' ? err : 'No se pudo asignar la mesa a la orden',
          );
        },
      });
  }

  trackById(_i: number, t: Table): number {
    return t.id;
  }
}
