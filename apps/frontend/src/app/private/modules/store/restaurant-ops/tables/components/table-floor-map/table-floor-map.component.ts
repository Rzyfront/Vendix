import {
  Component,
  ElementRef,
  afterNextRender,
  DestroyRef,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { IconComponent } from '../../../../../../../shared/components/icon/icon.component';
import type { IconName } from '../../../../../../../shared/components/icon/icons.registry';
import { ButtonComponent } from '../../../../../../../shared/components/button/button.component';
import {
  SelectorComponent,
  type SelectorOption,
} from '../../../../../../../shared/components/selector/selector.component';
import { ToastService } from '../../../../../../../shared/components/toast/toast.service';
import { AuthFacade } from '../../../../../../../core/store/auth/auth.facade';
import { Table, TablePosition, TableStatus } from '../../interfaces';
import { TablesService } from '../../services/tables.service';
import { AdminTablesSseService, type AdminTablesLivePayload } from '../../services/admin-tables-sse.service';
import {
  AUTO_COLS,
  STEP_X,
  STEP_Y,
  TABLE_H,
  TABLE_W,
  alignTables,
  invadesSpace,
  nearestFreeSpot,
  snapToNeighbors,
  type DragGuides,
  type XY,
} from '../../utils/floor-layout.util';

interface TableCell {
  table: Table;
  displayStatus: TableStatus;
  statusLabel: string;
  statusColor: string;
  statusIcon: IconName;
  isOccupied: boolean;
  guestCount: number | null;
  /** QUI-1316 — alias o cliente de la cuenta abierta; `null` = consumidor final. */
  customerLabel: string | null;
  /** Pagada por snapshot persistido o por el evento específico session_paid. */
  isPaid: boolean;
  /**
   * Live counts del SSE staff (si la mesa tiene una sesión abierta).
   * Se hidrata desde `liveCounts()` (input opcional); ausente para
   * mesas sin sesión activa — el template lo trata como null.
   */
  live: AdminTablesLivePayload | null;
  /**
   * True mientras dura el destello dorado del llamado al mesero
   * (expira 4s después de recibirse `callingTableId`).
   */
  isCalling: boolean;
  /** Posición absoluta resuelta (px) usada por el lienzo. */
  x: number;
  y: number;
}

/** Mesas que cambiaron de lugar y deben guardarse juntas (QUI-1387). */
export interface TablesRepositionedEvent {
  positions: TablePosition[];
  source: 'drag' | 'align' | 'undo';
}

/** Ayudas visibles mientras se arrastra una mesa. */
interface DragVisual {
  id: number;
  guides: DragGuides;
  /** Hueco donde quedará, si donde está ahora no cabe. */
  landing: XY | null;
}

const SCOPE_ALL = 'all';
const SCOPE_PICKED = 'picked';
const SCOPE_ZONE = 'zone:';
/** Distancia en pantalla (px) a la que una guía atrae la mesa. */
const SNAP_DISTANCE = 8;

/** Estado interno del puntero activo durante un gesto. */
interface ActivePointer {
  id: number;
  startClientX: number;
  startClientY: number;
  lastClientX: number;
  lastClientY: number;
}

const MOVE_THRESHOLD = 5;
const ZOOM_MIN = 0.3;
const ZOOM_MAX = 2.5;
const ZOOM_STEP = 0.15;
const WHEEL_ZOOM_FACTOR = 0.0015;

/**
 * Lienzo tipo Canva con todas las mesas del restaurante.
 *
 * Arquitectura:
 *  - Un viewport con `overflow:hidden` recorta el lienzo.
 *  - Una capa interna se transforma con
 *    `translate(panX, panY) scale(zoom)` y `transform-origin: 0 0`.
 *  - Cada mesa se posiciona en ABSOLUTO (`left/top` en px) según
 *    `pos_x`/`pos_y`. Las mesas sin coordenadas se auto-distribuyen
 *    en una grilla inicial.
 *
 * Interacción (pointer events nativos, NO cdk DragDrop porque el
 * `scale` del viewport rompe las coordenadas de cdk):
 *  - Pan: arrastrar el fondo mueve `panX`/`panY`.
 *  - Drag de mesa (solo `editable()`): arrastrar una mesa actualiza su
 *    posición dividiendo el delta del puntero por `zoom`. Cada mesa tiene
 *    un espacio propio: al soltar queda ahí o en el hueco más cercano, y
 *    emite `tablesRepositioned` con enteros.
 *  - «Alinear mesas» (solo `editable()`): muestra el resultado antes de
 *    guardar; el cálculo vive en `utils/floor-layout.util.ts`.
 *  - Pinch (dos punteros táctiles) y rueda del mouse: zoom centrado en
 *    el cursor (ajustando pan para mantener el punto bajo el cursor).
 *
 * Click vs drag: un umbral de movimiento (`MOVE_THRESHOLD` px)
 * distingue un click real de un arrastre; tras un drag/pan NO se emite
 * `tableClicked`.
 *
 * El plano no guarda: el padre persiste lo que emite `tablesRepositioned`.
 * En solo lectura nada de lo anterior aplica.
 */
@Component({
  selector: 'app-table-floor-map',
  standalone: true,
  imports: [
    CommonModule,
    FormsModule,
    IconComponent,
    ButtonComponent,
    SelectorComponent,
  ],
  templateUrl: './table-floor-map.component.html',
  styleUrl: './table-floor-map.component.scss',
  host: { 'data-ui-dense': '', style: '--ui-scale: 1' },
})
export class TableFloorMapComponent {
  private readonly adminTablesSse = inject(AdminTablesSseService);
  private readonly tablesService = inject(TablesService);
  private readonly toastService = inject(ToastService);
  private readonly authFacade = inject(AuthFacade);
  private readonly destroyRef = inject(DestroyRef);
  readonly tables = input.required<Table[]>();
  readonly editable = input<boolean>(false);
  /**
   * When true, the component automatically re-fits the canvas to its
   * cells after each render cycle. Useful for parents that toggle
   * between list view and floor map (a single component instance can
   * be re-mounted or its initial-fit window can be long passed).
   *
   * Default `false` to preserve the original "fit once on first
   * non-empty render" behavior; the parent flips it to `true` when
   * the floor map becomes visible again (e.g. switching from table
   * view to floor view in the manage page).
   */
  readonly autoReset = input<boolean>(false);
  /**
   * Live counts por sesión (key=session_id), alimentados por
   * `AdminTablesSseService`. OPCIONAL — sin este input el componente
   * sigue funcionando como antes (no live, sólo estado de mesa).
   *
   * El componente resuelve internamente `table_id → session_id` porque
   * `tables.active_session` ya expone el id de la sesión abierta.
   */
  readonly liveCounts = input<Map<number, AdminTablesLivePayload> | null>(null);
  /**
   * Id de la mesa que llamó al mesero (`AdminTablesSseService.waiterCall`).
   * OPCIONAL — sin este input no hay destello. La expiración de 4s se
   * gestiona internamente con `setTimeout` (signals, sin NgZone).
   */
  readonly callingTableId = input<number | null>(null);
  readonly tableClicked = output<Table>();
  readonly tablesRepositioned = output<TablesRepositionedEvent>();
  /**
   * Hotfix «Limpieza → Disponible»: la mesa quedó disponible tras tocar su
   * píldora de limpieza. El padre recarga su fuente de mesas.
   */
  readonly tableReleased = output<Table>();

  /**
   * La píldora «Limpieza» es accionable solo con el mismo permiso que el
   * PATCH de estado (`store:tables:update`); sin él, el clic sigue igual.
   */
  readonly canMarkAvailable = computed(() =>
    this.authFacade.userPermissions().includes('store:tables:update'),
  );
  /** Mesa cuya liberación está en curso (evita el doble envío). */
  readonly releasingTableId = signal<number | null>(null);

  readonly viewport = viewChild<ElementRef<HTMLElement>>('viewport');

  /** Transform del lienzo. */
  readonly panX = signal(0);
  readonly panY = signal(0);
  readonly zoom = signal(1);
  readonly zoomPercent = computed(() => Math.round(this.zoom() * 100));

  /**
   * Posiciones locales sobrescribiendo `pos_x`/`pos_y` durante un drag.
   * Se llenan en cada move; persisten hasta que llega un `tables` nuevo.
   */
  readonly localPositions = signal<Map<number, { x: number; y: number }>>(
    new Map(),
  );

  // ── Alinear mesas (QUI-1387) ─────────────────────────────────────

  readonly tableSize = { width: TABLE_W, height: TABLE_H };
  readonly SCOPE_PICKED = SCOPE_PICKED;
  private readonly requestedScope = signal<string>(SCOPE_ALL);
  /** Mesas tocadas cuando se alinean solo algunas. */
  private readonly pickedIds = signal<ReadonlySet<number>>(new Set());
  /** Resultado de alinear, visible pero sin guardar. */
  private readonly alignPreview = signal<Map<number, XY> | null>(null);
  readonly isPreviewing = computed(() => this.alignPreview() != null);
  /** Acercamiento y lugar de la vista antes de mostrar el resultado. */
  private viewBeforeAlign: { zoom: number; x: number; y: number } | null = null;
  private readonly lastAlign = signal<{
    before: TablePosition[];
    after: TablePosition[];
  } | null>(null);
  readonly dragVisual = signal<DragVisual | null>(null);

  readonly canAlign = computed(
    () =>
      this.editable() &&
      this.canMarkAvailable() &&
      (this.tables() ?? []).length > 1,
  );

  readonly scopeOptions = computed<SelectorOption[]>(() => {
    const zones = [
      ...new Set((this.tables() ?? []).map((t) => t.zone?.trim() ?? '')),
    ].sort((a, b) => a.localeCompare(b, 'es', { numeric: true }));
    return [
      { value: SCOPE_ALL, label: 'Todo el plano' },
      ...(zones.length > 1
        ? zones.map((zone) => ({
            value: SCOPE_ZONE + zone,
            label: zone || 'Sin zona',
          }))
        : []),
      { value: SCOPE_PICKED, label: 'Elegir mesas' },
    ];
  });

  /** La zona elegida puede desaparecer al editar las mesas. */
  readonly scope = computed(() => {
    const requested = this.requestedScope();
    return this.scopeOptions().some((o) => o.value === requested)
      ? requested
      : SCOPE_ALL;
  });

  /** Mesas que se van a alinear. */
  private readonly scopedIds = computed<ReadonlySet<number>>(() => {
    const scope = this.scope();
    return new Set(
      (this.tables() ?? [])
        .filter((t) =>
          scope === SCOPE_ALL
            ? true
            : scope === SCOPE_PICKED
              ? this.pickedIds().has(t.id)
              : SCOPE_ZONE + (t.zone?.trim() ?? '') === scope,
        )
        .map((t) => t.id),
    );
  });
  readonly scopedCount = computed(() => this.scopedIds().size);
  /** Tocar una mesa la elige para alinear, en vez de abrirla. */
  readonly isPicking = computed(
    () => this.canAlign() && this.scope() === SCOPE_PICKED,
  );

  /** Solo mientras las mesas sigan donde las dejó la última alineación. */
  readonly canUndo = computed(() => {
    const last = this.lastAlign();
    if (!last) return false;
    const byId = new Map(this.cells().map((c) => [c.table.id, c]));
    return last.after.every((p) => {
      const cell = byId.get(p.id);
      return cell != null && cell.x === p.pos_x && cell.y === p.pos_y;
    });
  });

  /** Punteros activos (por id) para pan / drag / pinch. */
  private readonly pointers = new Map<number, ActivePointer>();

  /** Id de la mesa con destello visible (expira 1s tras el llamado). */
  private readonly callingVisibleId = signal<number | null>(null);
  private callingTimer: ReturnType<typeof setTimeout> | null = null;

  /** Id de la mesa en drag (null = se está paneando el fondo o nada). */
  private draggingId: number | null = null;
  /** Origen del drag de mesa (posición de mesa al iniciar, px lienzo). */
  private dragTableOrigin: { x: number; y: number } | null = null;
  /** Las demás mesas durante el arrastre y cómo volver si se interrumpe. */
  private dragObstacles: XY[] = [];
  private dragRestore: Map<number, XY> | null = null;
  /** True una vez que el gesto superó el umbral de movimiento. */
  private gestureMoved = false;
  /** Estado del pinch (distancia base + zoom base). */
  private pinchBaseDistance = 0;
  private pinchBaseZoom = 1;

  /** Evita reencuadrar repetidamente: solo en el primer set con datos. */
  private hasInitialFit = false;

  /**
   * Scheduled fit (used by `resetView` retries). Holds the rAF id so we
   * can cancel a pending retry when the container finally gets a size.
   */
  private pendingFitFrame: number | null = null;
  /**
   * Retry attempts for `resetView` when the viewport has no size yet.
   * Stops after `MAX_FIT_ATTEMPTS` to avoid hammering rAF on a hidden
   * container that will never get dimensions.
   */
  private fitRetries = 0;
  private static readonly MAX_FIT_ATTEMPTS = 5;

  constructor() {
    // Destello dorado del llamado al mesero: refleja `callingTableId`
    // en una señal interna que expira 4s después (signals + setTimeout,
    // sin NgZone). Un llamado nuevo reinicia el temporizador.
    effect(() => {
      const id = this.callingTableId();
      untracked(() => {
        if (this.callingTimer != null) {
          clearTimeout(this.callingTimer);
          this.callingTimer = null;
        }
        this.callingVisibleId.set(id);
        if (id != null) {
          this.callingTimer = setTimeout(() => {
            this.callingVisibleId.set(null);
            this.callingTimer = null;
          }, 4000);
        }
      });
    });

    // Al cambiar la lista de mesas, limpiar overrides locales obsoletos.
    // Reencuadra la vista la primera vez que llegan mesas.
    effect(() => {
      const list = this.tables();
      untracked(() => {
        this.localPositions.set(new Map());
        this.alignPreview.set(null);
        if (this.dragRestore) {
          // Llegaron mesas nuevas a mitad de un arrastre: se suelta el gesto.
          this.endTableDrag();
          this.draggingId = null;
          this.dragTableOrigin = null;
        }
        if (!this.hasInitialFit && list.length > 0 && this.viewport()) {
          this.hasInitialFit = true;
          this.resetView();
        }
      });
    });

    // El viewChild puede no existir al primer effect; garantizamos el
    // encuadre inicial tras el primer render si ya hay mesas (incluso
    // si el viewport todavía no tiene dimensiones, `resetView` lo
    // reintenta vía rAF).
    afterNextRender(() => {
      if (!this.hasInitialFit && this.cells().length > 0) {
        this.hasInitialFit = true;
        this.resetView();
      }
    });

    // Cuando el padre reactiva `autoReset` (p.ej. al alternar entre
    // vista de tabla y plano en la página de gestión), forzamos un
    // reencuadre ignorando `hasInitialFit`.
    effect(() => {
      const flag = this.autoReset();
      if (!flag) return;
      this.refit();
    });
  }

  readonly cells = computed<TableCell[]>(() => {
    const list = this.tables() ?? [];
    const overrides = this.alignPreview() ?? this.localPositions();
    const liveMap = this.liveCounts();
    const callingId = this.callingVisibleId();
    // Only session_paid certifies a settled check: payment.confirmed can be partial.
    const paidSessionIds = this.adminTablesSse.paidSessionIds();
    let autoIndex = 0;
    // Reserve all fixed positions before assigning grid slots, regardless of
    // their order in the input list. Drag overrides take precedence here too.
    const occupied = list.flatMap((table) => {
      const override = overrides.get(table.id);
      if (override) return [override];
      return table.pos_x != null && table.pos_y != null
        ? [{ x: table.pos_x, y: table.pos_y }]
        : [];
    });
    return list.map((t) => {
      const status = t.effective_status ?? t.status;
      const override = overrides.get(t.id);
      let x: number;
      let y: number;
      if (override) {
        x = override.x;
        y = override.y;
      } else if (t.pos_x != null && t.pos_y != null) {
        x = t.pos_x;
        y = t.pos_y;
      } else {
        // Find the first grid slot clear of both positioned and previously
        // auto-placed tables, leaving GRID_GAP around each cell.
        while (true) {
          const col = autoIndex % AUTO_COLS;
          const row = Math.floor(autoIndex / AUTO_COLS);
          x = col * STEP_X;
          y = row * STEP_Y;
          autoIndex++;
          if (!occupied.some((pos) => invadesSpace({ x, y }, pos))) break;
        }
        occupied.push({ x, y });
      }
      // Hidratar `live` resolviendo `table_id → session_id` por la sesión
      // activa de la mesa. Sin liveMap o sin sesión abierta → null.
      const sessionId = t.active_session?.id;
      const live = liveMap && sessionId != null ? liveMap.get(sessionId) ?? null : null;
      return {
        table: t,
        displayStatus: status,
        statusLabel: TablesService.statusLabel(status),
        statusColor: TablesService.statusColorVar(status),
        statusIcon: TablesService.statusIcon(status),
        isOccupied: status === 'occupied',
        guestCount: t.active_session?.guest_count ?? null,
        customerLabel: t.active_session?.customer_label?.trim() || null,
        isPaid: sessionId != null && (
          // QUI-1362 — `paid_at` puede ser de un cobro ya anulado: si la cuenta
          // debe algo y no tiene pagos vigentes, la mesa no está pagada. Una cuenta
          // de $0 nunca tiene fila de pago: ahí manda la marca.
          (!!t.active_session?.paid_at &&
            !(t.active_session.account?.money?.payment_state === 'unpaid' &&
              Number(t.active_session.account.money.grand_total) > 0)) ||
          paidSessionIds.has(sessionId)
        ),
        live,
        isCalling: callingId != null && callingId === t.id,
        x,
        y,
      };
    });
  });

  // ----------------------------------------------------------------
  // Pointer handling
  // ----------------------------------------------------------------

  /** Pointerdown sobre el FONDO del lienzo → inicia pan. */
  onCanvasPointerDown(ev: PointerEvent): void {
    // Solo botón principal / touch / pen.
    if (ev.button !== 0) return;
    this.registerPointer(ev);
    this.abortDrag();
    this.draggingId = null;
    this.gestureMoved = false;
    if (this.pointers.size === 2) {
      this.beginPinch();
    }
    (ev.target as HTMLElement).setPointerCapture?.(ev.pointerId);
    ev.preventDefault();
  }

  /** Pointerdown sobre una MESA → inicia drag (si editable) o prepara click. */
  onTablePointerDown(ev: PointerEvent, cell: TableCell): void {
    if (ev.button !== 0) return;
    ev.stopPropagation();
    this.registerPointer(ev);
    this.gestureMoved = false;
    if (this.pointers.size === 2) {
      // Dos dedos = pinch aunque el primero haya tocado una mesa.
      this.abortDrag();
      this.draggingId = null;
      this.beginPinch();
    } else if (this.isPreviewing()) {
      // Vista previa: se puede mover la vista, no las mesas.
      this.draggingId = null;
    } else if (this.editable()) {
      this.draggingId = cell.table.id;
      this.dragTableOrigin = { x: cell.x, y: cell.y };
    } else {
      // En solo-lectura no arrastramos: dejamos el id para resolver
      // el click en pointerup si no hubo movimiento.
      this.draggingId = cell.table.id;
      this.dragTableOrigin = null;
    }
    (ev.target as HTMLElement).setPointerCapture?.(ev.pointerId);
    ev.preventDefault();
  }

  /**
   * True si la píldora de estado de esta celda marca la mesa disponible. Al
   * elegir mesas o ver cómo quedarían, tocarla cuenta como tocar la mesa.
   */
  isCleaningActionable(cell: TableCell): boolean {
    return (
      cell.displayStatus === 'cleaning' &&
      this.canMarkAvailable() &&
      !this.isPicking() &&
      !this.isPreviewing()
    );
  }

  /**
   * Pointerdown sobre la píldora «Limpieza»: no inicia drag/pan ni el click
   * de la tarjeta, para que el click lo resuelva solo la píldora.
   */
  onStatusPointerDown(ev: PointerEvent, cell: TableCell): void {
    if (this.isCleaningActionable(cell)) ev.stopPropagation();
  }

  /**
   * Un toque (o Enter/Espacio) en la píldora «Limpieza» deja la mesa
   * disponible sin pasar por el modal de estado. Reutiliza
   * `TablesService.releaseTable`, que cierra antes la sesión activa si la hay.
   */
  markCleaningAvailable(ev: Event, cell: TableCell): void {
    if (!this.isCleaningActionable(cell)) return;
    ev.stopPropagation();
    ev.preventDefault();
    if (this.releasingTableId() != null) return;
    const t = cell.table;
    this.releasingTableId.set(t.id);
    this.tablesService
      .releaseTable(t.id, t.active_session?.id ?? null)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          this.releasingTableId.set(null);
          // `t.name` ya suele traer el prefijo «Mesa».
          this.toastService.success(`${t.name} disponible`);
          this.tableReleased.emit(t);
        },
        error: (err: unknown) => {
          this.releasingTableId.set(null);
          this.toastService.error(
            typeof err === 'string'
              ? err
              : 'No se pudo marcar la mesa como disponible',
          );
        },
      });
  }

  onPointerMove(ev: PointerEvent): void {
    const ptr = this.pointers.get(ev.pointerId);
    if (!ptr) return;

    const prevX = ptr.lastClientX;
    const prevY = ptr.lastClientY;
    ptr.lastClientX = ev.clientX;
    ptr.lastClientY = ev.clientY;

    // Pinch-zoom con dos punteros.
    if (this.pointers.size === 2) {
      this.updatePinch();
      this.gestureMoved = true;
      ev.preventDefault();
      return;
    }

    const totalDx = ev.clientX - ptr.startClientX;
    const totalDy = ev.clientY - ptr.startClientY;
    if (
      !this.gestureMoved &&
      Math.hypot(totalDx, totalDy) > MOVE_THRESHOLD
    ) {
      this.gestureMoved = true;
    }

    const z = this.zoom();

    if (this.draggingId != null && this.dragTableOrigin && this.editable()) {
      // Hasta superar el umbral es un toque: la mesa no se mueve.
      if (!this.gestureMoved) return;
      if (!this.dragRestore) this.beginTableDrag(this.draggingId);
      // Drag de mesa (solo editable): delta de puntero / zoom para precisión.
      const newX = Math.round(
        this.dragTableOrigin.x + totalDx / z,
      );
      const newY = Math.round(
        this.dragTableOrigin.y + totalDy / z,
      );
      const id = this.draggingId;
      const guides = snapToNeighbors(
        { x: Math.max(0, newX), y: Math.max(0, newY) },
        this.dragObstacles,
        SNAP_DISTANCE / z,
      );
      const position = { x: guides.x, y: guides.y };
      const spot = nearestFreeSpot(position, this.dragObstacles);
      const fits = spot.x === position.x && spot.y === position.y;
      this.dragVisual.set({ id, guides, landing: fits ? null : spot });
      this.localPositions.update((m) => new Map(m).set(id, position));
    } else {
      // Pan del fondo (o de una mesa en solo-lectura): delta crudo de
      // puntero — el lienzo ya está escalado, así que el pan es 1:1 en
      // píxeles de pantalla.
      const dx = ev.clientX - prevX;
      const dy = ev.clientY - prevY;
      this.panX.update((p) => p + dx);
      this.panY.update((p) => p + dy);
    }
    ev.preventDefault();
  }

  onPointerUp(ev: PointerEvent): void {
    const ptr = this.pointers.get(ev.pointerId);
    if (!ptr) return;
    this.pointers.delete(ev.pointerId);
    (ev.target as HTMLElement).releasePointerCapture?.(ev.pointerId);

    // Si soltó un dedo del pinch, no convertir el remanente en click/drag.
    if (this.pointers.size === 1) {
      this.gestureMoved = true;
      this.pinchBaseDistance = 0;
    }

    const wasDragging = this.draggingId;
    const moved = this.gestureMoved;

    // Persistir movimiento de mesa al soltar, en su lugar libre.
    if (this.pointers.size === 0 && wasDragging != null && this.dragRestore) {
      this.dropTable(wasDragging);
    }

    // Click real (sin movimiento) sobre una mesa. Aplica en ambos modos:
    // en solo-lectura abre la cuenta; en edición abre el formulario
    // (la página de gestión enlaza `tableClicked` a `openEdit`). Es
    // mutuamente excluyente con el drag-persist de arriba (que exige
    // `moved`).
    if (this.pointers.size === 0 && wasDragging != null && !moved) {
      const cell = this.cells().find((c) => c.table.id === wasDragging);
      if (cell && this.isPicking()) {
        this.togglePicked(wasDragging);
      } else if (cell) {
        this.tableClicked.emit(cell.table);
      }
    }

    if (this.pointers.size === 0) {
      this.draggingId = null;
      this.dragTableOrigin = null;
      this.gestureMoved = false;
      this.pinchBaseDistance = 0;
    }
    ev.preventDefault();
  }

  onPointerCancel(ev: PointerEvent): void {
    this.abortDrag();
    this.pointers.delete(ev.pointerId);
    (ev.target as HTMLElement).releasePointerCapture?.(ev.pointerId);
    if (this.pointers.size === 0) {
      this.draggingId = null;
      this.dragTableOrigin = null;
      this.gestureMoved = false;
      this.pinchBaseDistance = 0;
    }
  }

  // ----------------------------------------------------------------
  // Arrastre de mesa
  // ----------------------------------------------------------------

  /**
   * Fija el lugar de todas las mesas mientras dura el arrastre: las que aún no
   * tienen lugar guardado se reacomodarían solas al paso de la que se mueve.
   */
  private beginTableDrag(id: number): void {
    const cells = this.cells();
    this.dragRestore = this.localPositions();
    this.dragObstacles = cells
      .filter((c) => c.table.id !== id)
      .map(({ x, y }) => ({ x, y }));
    this.localPositions.set(
      new Map(cells.map((c) => [c.table.id, { x: c.x, y: c.y }])),
    );
  }

  private dropTable(id: number): void {
    const origin = this.dragTableOrigin;
    const position = this.localPositions().get(id);
    if (!origin || !position) {
      this.abortDrag();
      return;
    }
    const spot = nearestFreeSpot(position, this.dragObstacles);
    if (spot.x === origin.x && spot.y === origin.y) {
      this.abortDrag();
      return;
    }
    this.localPositions.update((m) => new Map(m).set(id, spot));
    this.endTableDrag();
    this.lastAlign.set(null);
    this.tablesRepositioned.emit({
      positions: this.unsavedPositions(),
      source: 'drag',
    });
  }

  /** Gesto interrumpido (segundo dedo, llamada…): la mesa vuelve a su lugar. */
  private abortDrag(): void {
    if (!this.dragRestore) return;
    this.localPositions.set(this.dragRestore);
    this.endTableDrag();
  }

  private endTableDrag(): void {
    this.dragRestore = null;
    this.dragObstacles = [];
    this.dragVisual.set(null);
  }

  /**
   * Mesas que se ven en un lugar distinto al guardado. Incluye las que el plano
   * ubicó solo: sin guardarlas se correrían al volver a cargar.
   */
  private unsavedPositions(): TablePosition[] {
    return this.cells()
      .filter((c) => c.table.pos_x !== c.x || c.table.pos_y !== c.y)
      .map((c) => ({ id: c.table.id, pos_x: c.x, pos_y: c.y }));
  }

  // ----------------------------------------------------------------
  // Alinear mesas
  // ----------------------------------------------------------------

  setScope(value: string | number | null): void {
    this.requestedScope.set(String(value ?? SCOPE_ALL));
    this.pickedIds.set(new Set());
  }

  private togglePicked(id: number): void {
    this.pickedIds.update((ids) => {
      const next = new Set(ids);
      if (!next.delete(id)) next.add(id);
      return next;
    });
  }

  /** La mesa entra en la alineación (se resalta si no es todo el plano). */
  isScoped(id: number): boolean {
    return (
      this.canAlign() && this.scope() !== SCOPE_ALL && this.scopedIds().has(id)
    );
  }

  /** Muestra cómo quedarían las mesas, sin guardar nada. */
  previewAlign(): void {
    const ids = this.scopedIds();
    if (ids.size === 0) return;
    const cells = this.cells();
    const aligned = alignTables(
      cells
        .filter((c) => ids.has(c.table.id))
        .map((c) => ({ id: c.table.id, x: c.x, y: c.y })),
      cells.filter((c) => !ids.has(c.table.id)),
    );
    if (!aligned) {
      this.toastService.warning(
        'No hay espacio para alinear estas mesas sin mover las demás. Incluye las mesas vecinas o alinea todo el plano.',
      );
      return;
    }
    const next = new Map<number, XY>(
      cells.map((c) => [c.table.id, { x: c.x, y: c.y }]),
    );
    let moved = false;
    for (const { id, x, y } of aligned) {
      const now = next.get(id)!;
      moved ||= now.x !== x || now.y !== y;
      next.set(id, { x, y });
    }
    if (!moved) {
      this.toastService.info(
        ids.size > 1
          ? 'Las mesas ya están alineadas'
          : 'Se necesitan al menos dos mesas para alinear',
      );
      return;
    }
    this.viewBeforeAlign = {
      zoom: this.zoom(),
      x: this.panX(),
      y: this.panY(),
    };
    this.alignPreview.set(next);
    this.resetView();
  }

  cancelAlign(): void {
    this.alignPreview.set(null);
    const view = this.viewBeforeAlign;
    if (!view) return;
    this.zoom.set(view.zoom);
    this.panX.set(view.x);
    this.panY.set(view.y);
  }

  saveAlign(): void {
    const preview = this.alignPreview();
    if (!preview) return;
    const after = this.unsavedPositions();
    this.alignPreview.set(null);
    const visible = new Map(this.cells().map((c) => [c.table.id, c]));
    const before = after.map(({ id }) => {
      const cell = visible.get(id)!;
      return { id, pos_x: cell.x, pos_y: cell.y };
    });
    this.localPositions.set(preview);
    this.lastAlign.set({ before, after });
    this.tablesRepositioned.emit({ positions: after, source: 'align' });
  }

  undoAlign(): void {
    const last = this.lastAlign();
    if (!last || !this.canUndo()) return;
    // `lastAlign` se conserva: si no se pudo guardar, las mesas vuelven a donde
    // las dejó la alineación y «Deshacer» aparece otra vez.
    this.localPositions.update((m) => {
      const next = new Map(m);
      for (const p of last.before) next.set(p.id, { x: p.pos_x, y: p.pos_y });
      return next;
    });
    this.tablesRepositioned.emit({ positions: last.before, source: 'undo' });
  }

  /** Rueda del mouse → zoom centrado en el cursor. */
  onWheel(ev: WheelEvent): void {
    ev.preventDefault();
    const rect = this.viewport()?.nativeElement.getBoundingClientRect();
    if (!rect) return;
    const cursorX = ev.clientX - rect.left;
    const cursorY = ev.clientY - rect.top;
    const factor = Math.exp(-ev.deltaY * WHEEL_ZOOM_FACTOR);
    this.applyZoomAtPoint(this.zoom() * factor, cursorX, cursorY);
  }

  // ----------------------------------------------------------------
  // Zoom controls
  // ----------------------------------------------------------------

  zoomIn(): void {
    this.zoomAtCenter(this.zoom() + ZOOM_STEP);
  }

  zoomOut(): void {
    this.zoomAtCenter(this.zoom() - ZOOM_STEP);
  }

  /**
   * Reset / fit: encuadra todas las mesas en el viewport.
   *
   * Si el contenedor todavía no tiene dimensiones (display:none
   * todavía, layout aún no midió), agenda un reintento vía rAF en lugar
   * de fallar silenciosamente. Tras `MAX_FIT_ATTEMPTS` intentos sin
   * éxito, abandona — el lienzo permanecerá en su estado actual y la
   * siguiente interacción (o un `refit()` explícito) lo reagenda.
   */
  resetView(): void {
    const rect = this.viewport()?.nativeElement.getBoundingClientRect();
    const cells = this.cells();
    if (!rect || cells.length === 0) {
      this.zoom.set(1);
      this.panX.set(0);
      this.panY.set(0);
      return;
    }

    // El contenedor aún no tiene tamaño: reintentar en el siguiente
    // frame. Esto cubre el caso del toggle "Tabla/Plano" en
    // `tables-manage-page`: el `<app-table-floor-map>` se desmonta del
    // DOM al cambiar a tabla y, al volver, su contenedor mide 0 hasta
    // el siguiente reflow.
    if (rect.width === 0 || rect.height === 0) {
      if (this.fitRetries < TableFloorMapComponent.MAX_FIT_ATTEMPTS) {
        if (this.pendingFitFrame != null) return;
        this.pendingFitFrame = requestAnimationFrame(() => {
          this.pendingFitFrame = null;
          this.fitRetries++;
          this.resetView();
        });
      }
      return;
    }
    this.fitRetries = 0;

    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const c of cells) {
      minX = Math.min(minX, c.x);
      minY = Math.min(minY, c.y);
      maxX = Math.max(maxX, c.x + TABLE_W);
      maxY = Math.max(maxY, c.y + TABLE_H);
    }

    const contentW = Math.max(maxX - minX, TABLE_W);
    const contentH = Math.max(maxY - minY, TABLE_H);
    const padding = 40;
    const scaleX = (rect.width - padding * 2) / contentW;
    const scaleY = (rect.height - padding * 2) / contentH;
    const fit = this.clampZoom(Math.min(scaleX, scaleY, 1));

    // Centrar el contenido en el viewport.
    const contentCenterX = (minX + maxX) / 2;
    const contentCenterY = (minY + maxY) / 2;
    this.zoom.set(fit);
    this.panX.set(rect.width / 2 - contentCenterX * fit);
    this.panY.set(rect.height / 2 - contentCenterY * fit);
  }

  /**
   * Imperative fit: borra `hasInitialFit` y reencuadra en el siguiente
   * ciclo de render. Usado por:
   *  - el effect que observa `autoReset()` (cuando el padre alterna a
   *    la vista de plano), y
   *  - el padre directo via `[ref]` o `viewChild` cuando necesita
   *    forzar un reencuadre sin esperar al effect.
   *
   * Hace queue en microtask + 1 frame de rAF para garantizar que el
   * navegador ya pintó el viewport con sus dimensiones reales.
   */
  refit(): void {
    this.hasInitialFit = false;
    this.fitRetries = 0;
    if (this.pendingFitFrame != null) {
      cancelAnimationFrame(this.pendingFitFrame);
      this.pendingFitFrame = null;
    }
    queueMicrotask(() => {
      requestAnimationFrame(() => {
        this.hasInitialFit = true;
        this.resetView();
      });
    });
  }

  private zoomAtCenter(target: number): void {
    const rect = this.viewport()?.nativeElement.getBoundingClientRect();
    if (!rect) {
      this.zoom.set(this.clampZoom(target));
      return;
    }
    this.applyZoomAtPoint(target, rect.width / 2, rect.height / 2);
  }

  /**
   * Aplica un nuevo zoom manteniendo el punto (viewportX, viewportY)
   * —relativo al viewport— fijo bajo el cursor.
   */
  private applyZoomAtPoint(
    target: number,
    viewportX: number,
    viewportY: number,
  ): void {
    const newZoom = this.clampZoom(target);
    const oldZoom = this.zoom();
    if (newZoom === oldZoom) return;
    const px = this.panX();
    const py = this.panY();
    // Punto del lienzo bajo el cursor antes del zoom.
    const canvasX = (viewportX - px) / oldZoom;
    const canvasY = (viewportY - py) / oldZoom;
    // Ajustar pan para que ese punto siga bajo el cursor.
    this.panX.set(viewportX - canvasX * newZoom);
    this.panY.set(viewportY - canvasY * newZoom);
    this.zoom.set(newZoom);
  }

  private clampZoom(z: number): number {
    return Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, z));
  }

  // ----------------------------------------------------------------
  // Pinch helpers
  // ----------------------------------------------------------------

  private beginPinch(): void {
    const pts = [...this.pointers.values()];
    if (pts.length < 2) return;
    this.pinchBaseDistance = this.distance(pts[0], pts[1]);
    this.pinchBaseZoom = this.zoom();
  }

  private updatePinch(): void {
    const pts = [...this.pointers.values()];
    if (pts.length < 2 || this.pinchBaseDistance === 0) return;
    const dist = this.distance(pts[0], pts[1]);
    const rect = this.viewport()?.nativeElement.getBoundingClientRect();
    if (!rect) return;
    const midX = (pts[0].lastClientX + pts[1].lastClientX) / 2 - rect.left;
    const midY = (pts[0].lastClientY + pts[1].lastClientY) / 2 - rect.top;
    const target = this.pinchBaseZoom * (dist / this.pinchBaseDistance);
    this.applyZoomAtPoint(target, midX, midY);
  }

  private distance(a: ActivePointer, b: ActivePointer): number {
    return Math.hypot(
      a.lastClientX - b.lastClientX,
      a.lastClientY - b.lastClientY,
    );
  }

  private registerPointer(ev: PointerEvent): void {
    this.pointers.set(ev.pointerId, {
      id: ev.pointerId,
      startClientX: ev.clientX,
      startClientY: ev.clientY,
      lastClientX: ev.clientX,
      lastClientY: ev.clientY,
    });
  }

  trackByTableId(_i: number, cell: TableCell): number {
    return cell.table.id;
  }
}
