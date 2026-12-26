import {
  Component,
  ElementRef,
  afterNextRender,
  DestroyRef,
  computed,
  effect,
  inject,
  input,
  linkedSignal,
  output,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { interval } from 'rxjs';
import type { IconName } from '../../../../../../../shared/components/icon/icons.registry';
import { IconComponent } from '../../../../../../../shared/components/icon/icon.component';
import { ButtonComponent } from '../../../../../../../shared/components/button/button.component';
import {
  SelectorComponent,
  type SelectorOption,
} from '../../../../../../../shared/components/selector/selector.component';
import { ToastService } from '../../../../../../../shared/components/toast/toast.service';
import { CurrencyFormatService } from '../../../../../../../shared/pipes/currency/currency.pipe';
import { STORE_TIMEZONE } from '../../../../../../../shared/services/store-timezone.token';
import { AuthFacade } from '../../../../../../../core/store/auth/auth.facade';
import { Table, TablePosition, TableStatus } from '../../interfaces';
import { FloorViewSnapshot, TablesService } from '../../services/tables.service';
import type { TableActionsRequest } from '../../utils/table-actions.util';
import { AdminTablesSseService, type AdminTablesLivePayload } from '../../services/admin-tables-sse.service';
import {
  AUTO_COLS,
  STEP_X,
  STEP_Y,
  TABLE_H,
  alignTables,
  invadesSpace,
  nearestFreeSpot,
  snapToNeighbors,
  type DragGuides,
  type XY,
} from '../../utils/floor-layout.util';
import { isoToStoreLocalInput } from '../../../../reservations/components/service-stations/station-clock.util';
import { nextBookingOf } from '../../utils/next-booking.util';
import type { FloorSearchItem } from '../../utils/table-search.util';
import { normalizeText } from '../../../../../../../shared/utils/highlight-parts';
import { type FloorFocusRequest, TableFloorSearchComponent } from './table-floor-search.component';
import { FloorPageLift, isKeyboardOpen } from './floor-map-lift.util';
import { type FloorArea, focusSpot, searchListRoom } from './floor-map-spot.util';
import { FloorTravel, type FloorView, sameView } from './floor-map-travel.util';
import {
  type FloorTone,
  occupiedCardOf,
  occupiedElapsedShort,
  occupiedHeadlineOf,
  type OccupiedTableCard,
  OCCUPIED_STATUS_META,
} from '../../utils/occupied-tables.util';
import {
  clampPan,
  easePan,
  FLOOR_CARD,
  FLOOR_DRAW_SCALE,
  FLOOR_FIT,
  FLOOR_MOTION,
  FloorBounds,
  FloorDetail,
  floorDetailOf,
  PanSample,
  releaseVelocity,
  wheelZoomFactor,
} from './floor-map-motion.util';
import { focusFloorPart, frameZoom, type FloorStep } from './floor-map-focus.util';
import { type FloorLabel, floorIdentityOf, floorLabelOf } from './floor-map-label.util';
import { FLOOR_ARROWS, floorOwnsKey } from './floor-map-keyboard.util';
import { prefersReducedMotion } from '../../../../../../../shared/utils/panel-reading.util';

/** Lo que dice una cuenta sin cliente ni alias. */
const NO_CUSTOMER = 'Consumidor final';

/** El buscador encuentra lo que se lee en la mesa, también «Consumidor final» y «mesero Ana». */
function haystackOf(card: OccupiedTableCard): string {
  return normalizeText([card.haystack, card.waiter && 'mesero', !card.customer && NO_CUSTOMER].filter(Boolean).join(' '));
}

/** Lo que se lee en la mesa; no depende de su posición. */
interface TableCellInfo {
  displayStatus: TableStatus;
  /** Familia de color (`data-tone`). */
  tone: FloorTone;
  icon: IconName;
  /** Estado de la mesa o de su cuenta, con lo que falta atender. */
  status: string;
  /** El mismo estado como sale en la mesa, en una o dos líneas. */
  statusLead: string;
  statusRest: string;
  /** Lo más visible: lo que debe, la hora de la reserva o cómo está la mesa. */
  headline: string | null;
  headlineKind: 'amount' | 'word';
  /** Lo que va bajo `headline`; de lejos no sale. */
  notes: string[];
  /** Apertura de la cuenta (ms). */
  openedAt: number | null;
  /** Cliente o alias de la cuenta. */
  customer: string | null;
  /** Nombre corto del mesero; `null` si nadie la abrió. */
  waiter: string | null;
  people: string | null;
  /** Lo que hace un toque en la mesa, dicho en ella. */
  action: 'Abrir' | 'Sentar' | null;
  isPaid: boolean;
  ariaLabel: string;
  /** Conteos en vivo de la sesión abierta; `null` sin sesión. */
  live: AdminTablesLivePayload | null;
  /** Lo que usa el buscador del plano. */
  search: Pick<FloorSearchItem, 'customer' | 'waiter' | 'due' | 'haystack'>;
}

interface TableCell extends TableCellInfo {
  /** Lo que va en grande en la franja de color. */
  label: FloorLabel;
  /** Nombre completo o zona, si la franja no basta para saber qué mesa es. */
  nameLine: string | null;
  table: Table;
  /**
   * True mientras dura el destello dorado del llamado al mesero
   * (expira 4s después de recibirse `callingTableId`).
   */
  isCalling: boolean;
  /** Posición lógica, en las unidades en que se guarda. */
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
const ZOOM_MIN = FLOOR_FIT.minZoom;
const ZOOM_MAX = 2.5;
const ZOOM_STEP = 0.15;
/** Con menos de este alto a la vista no cabe ni una mesa pequeña bajo el buscador. */
const MIN_VISIBLE_HEIGHT = 96;
/** Mesa sin cuenta: lo que se lee en grande y su ícono. */
const EMPTY_HEADLINE: Record<TableStatus, string> = {
  available: 'Libre',
  occupied: 'Sin cuenta',
  reserved: 'Sin hora',
  cleaning: 'Por limpiar',
};
const EMPTY_ICON: Record<TableStatus, IconName> = {
  available: 'check',
  occupied: 'users',
  reserved: 'calendar',
  cleaning: 'sparkle',
};
/** Desde este valor por persona se redondea a la centena. */
const PER_PERSON_ROUND_FROM = 10_000;

/** «3/4», como se lee en la mesa; el nombre accesible sí dice «personas». */
const shortPeople = (people: string | null): string | null => people?.replace(/(\/\d+) personas$/, '$1') ?? null;

/** «3/4 personas»; sin personas registradas, los puestos de la mesa. */
function peopleOf(guests: number | null, capacity: number | null): string | null {
  if (guests == null) return capacity == null ? null : `${capacity} ${capacity === 1 ? 'puesto' : 'puestos'}`;
  if (capacity != null) return `${guests}/${capacity} personas`;
  return `${guests} ${guests === 1 ? 'persona' : 'personas'}`;
}
/** Diferencia de tamaño (barra de desplazamiento) con la que aún sirve la vista guardada. */
const RESTORE_SIZE_TOLERANCE = 24;

/**
 * Lienzo tipo Canva con todas las mesas del restaurante.
 *
 * Arquitectura:
 *  - Un viewport con `overflow:hidden` recorta el lienzo.
 *  - Una capa interna se transforma con
 *    `translate(panX, panY) scale(zoom)` y `transform-origin: 0 0`.
 *  - Cada mesa se posiciona en ABSOLUTO (`left/top` en px) según
 *    `pos_x`/`pos_y` por `FLOOR_DRAW_SCALE`. Las mesas sin coordenadas se auto-distribuyen
 *    en una grilla inicial.
 *
 * Interacción (pointer events nativos, NO cdk DragDrop porque el
 * `scale` del viewport rompe las coordenadas de cdk):
 *  - Pan: arrastrar el fondo mueve `panX`/`panY`.
 *  - Drag de mesa (solo `editable()`): arrastrar una mesa actualiza su
 *    posición dividiendo el delta del puntero por `zoom` y la escala. Cada mesa
 *    tiene un espacio propio: al soltar queda ahí o en el hueco más cercano, y
 *    emite `tablesRepositioned` con enteros.
 *  - «Alinear mesas» (solo `editable()`): muestra el resultado antes de
 *    guardar; el cálculo vive en `utils/floor-layout.util.ts`.
 *  - Pinch (dos punteros táctiles) y rueda del mouse: zoom centrado en
 *    el cursor (ajustando pan para mantener el punto bajo el cursor).
 *
 *  - Teclado: las flechas enfocan esa parte de las mesas y Escape vuelve al
 *    plano completo (`focusFloorPart`), solo con el plano a la vista.
 *
 * Detalle: según el acercamiento la mesa muestra más o menos datos
 * (`FLOOR_DETAIL`). Al soltar el mapa sigue un poco por impulso; todo lo
 * ajustable del movimiento está en `FLOOR_MOTION`.
 *
 * Viajes: `travelTo` lleva el mapa a una vista (buscador, «Encuadrar»). Mientras
 * viaja solo cambia el `transform` de la capa; las señales ya guardan el destino
 * y, si la persona lo detiene, toman lo que se está viendo.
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
    TableFloorSearchComponent,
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
  private readonly currency = inject(CurrencyFormatService);
  private readonly storeTimezone = inject(STORE_TIMEZONE);
  private readonly destroyRef = inject(DestroyRef);
  readonly drawScale = FLOOR_DRAW_SCALE;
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
  /** Mesas con «⋯» (QUI-1389): las que tienen alguna acción permitida. */
  readonly actionTableIds = input<ReadonlySet<number>>(new Set<number>());
  /** Mesa cuyo menú está abierto. */
  readonly openActionsTableId = input<number | null>(null);
  readonly tableActions = output<TableActionsRequest>();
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
  private readonly layer = viewChild<ElementRef<HTMLElement>>('layer');
  private readonly controls = viewChild.required<ElementRef<HTMLElement>>('controls');
  private readonly searchPanel = viewChild(TableFloorSearchComponent);

  /** Transform del lienzo. Durante un viaje ya guardan el destino. */
  readonly panX = signal(0);
  readonly panY = signal(0);
  readonly zoom = signal(1);
  readonly zoomPercent = computed(() => Math.round(this.zoom() * 100));
  /** Cuánto detalle muestran las mesas; solo cambia al cruzar un límite. */
  readonly detail = linkedSignal<number, FloorDetail>({
    source: this.zoom,
    computation: (zoom, previous) => floorDetailOf(zoom, previous?.value),
  });
  /** El mapa se está moviendo: el navegador lo desliza como una sola imagen. */
  readonly isMoving = signal(false);

  private readonly now = signal(Date.now());
  /** Reloj de la tienda por minuto (`YYYY-MM-DDTHH:mm`), para la próxima reserva. */
  private readonly storeClock = computed(() =>
    isoToStoreLocalInput(new Date(this.now()).toISOString(), this.storeTimezone()),
  );

  /**
   * Posiciones locales sobrescribiendo `pos_x`/`pos_y` durante un drag.
   * Se llenan en cada move; persisten hasta que llega un `tables` nuevo.
   */
  readonly localPositions = signal<Map<number, { x: number; y: number }>>(
    new Map(),
  );

  // ── Alinear mesas (QUI-1387) ─────────────────────────────────────

  /** Tamaño visible de la mesa, para el hueco donde quedará. */
  readonly cardSize = FLOOR_CARD;
  /** La mesa se ve un poco más alta que su medida lógica: centra la guía. */
  readonly rowGuideOffset = (FLOOR_CARD.height - TABLE_H * FLOOR_DRAW_SCALE) / 2;
  readonly SCOPE_PICKED = SCOPE_PICKED;
  private readonly requestedScope = signal<string>(SCOPE_ALL);
  /** Mesas tocadas cuando se alinean solo algunas. */
  private readonly pickedIds = signal<ReadonlySet<number>>(new Set());
  /** Resultado de alinear, visible pero sin guardar. */
  private readonly alignPreview = signal<Map<number, XY> | null>(null);
  readonly isPreviewing = computed(() => this.alignPreview() != null);
  /** Acercamiento y lugar de la vista antes de mostrar el resultado. */
  private viewBeforeAlign: FloorView | null = null;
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
  /** El toque solo detuvo el mapa: al soltar no abre la mesa que quedó debajo. */
  private suppressClick = false;
  /** El toque ya abrió la mesa: su clic no debe caer en lo que se abrió encima. */
  private swallowTap = false;
  /** Últimos puntos del arrastre del mapa, para medir el impulso al soltar. */
  private panSamples: PanSample[] = [];
  private glideFrame: number | null = null;
  private readonly travel = new FloorTravel();
  private travelFrame: number | null = null;
  /** Última flecha; solo cuenta si la vista sigue donde ella la dejó. */
  private lastArrow: FloorStep | null = null;
  private wheelTimer: ReturnType<typeof setTimeout> | null = null;
  /** Estado del pinch (distancia base + zoom base). */
  private pinchBaseDistance = 0;
  private pinchBaseZoom = 1;

  /** Mesa elegida en el buscador: queda resaltada y las demás, en segundo plano. */
  private readonly focusRequestId = signal<number | null>(null);
  /** `null` también si la mesa ya no está en el plano («Mis mesas»). */
  readonly focusedId = computed(() => {
    const id = this.focusRequestId();
    return id !== null && this.tables().some((table) => table.id === id) ? id : null;
  });
  /** Vista a la que se vuelve al cerrar el buscador. */
  private viewBeforeSearch: FloorView | null = null;
  /** La mesa enfocada sigue centrada (p. ej. al abrir el teclado) hasta que alguien mueva el mapa. */
  private followsFocus = false;
  /** Límites de las mesas al enfocar: si no cambian, la vista tampoco se corrige. */
  private focusBounds: FloorBounds | null = null;
  /** Parte del plano a la vista; el teclado del celular la reduce. */
  private area: FloorArea = { width: 0, top: 0, bottom: 0 };
  /** Con el teclado abierto, sube el plano dentro de la página. */
  private readonly pageLift = new FloorPageLift();
  /** Alto máximo (px) de la lista de resultados. */
  readonly listRoom = signal(0);

  /** Evita reencuadrar repetidamente: solo en el primer set con datos. */
  private hasInitialFit = false;

  /**
   * Scheduled fit (used by `frame` retries). Holds the rAF id so we
   * can cancel a pending retry when the container finally gets a size.
   */
  private pendingFitFrame: number | null = null;
  /**
   * Retry attempts for `frame` when the viewport has no size yet.
   * Stops after `MAX_FIT_ATTEMPTS` to avoid hammering rAF on a hidden
   * container that will never get dimensions.
   */
  private fitRetries = 0;
  /** Vista guardada que se aplica en cuanto el plano tenga tamaño. */
  private viewToRestore: FloorViewSnapshot | null = null;
  private static readonly MAX_FIT_ATTEMPTS = 5;
  /**
   * Última vista con todas las mesas; `null` si aún no hubo qué encuadrar.
   * Mientras el mapa siga en ella, nadie lo ha movido.
   */
  private wholeView: FloorView | null = null;
  /** Quien edita ya acomodó mesas: el mapa no se mueve solo por eso. */
  private layoutEdited = false;

  constructor() {
    interval(1000)
      .pipe(takeUntilDestroyed())
      .subscribe(() => this.now.set(Date.now()));

    // El transform se escribe directo en la capa: mover el mapa no vuelve a
    // revisar la plantilla de cada mesa.
    effect(() => {
      const layer = this.layer()?.nativeElement;
      const view = this.view();
      // En pleno viaje lo pinta cada cuadro, no la plantilla.
      if (layer) this.paint(layer, this.travel.active ? this.travel.current() : view);
    });

    afterNextRender(() => {
      const onResize = (): void => this.onVisibleAreaChange();
      // El teclado del celular solo encoge o desliza `visualViewport`.
      const screen = window.visualViewport;
      window.addEventListener('resize', onResize);
      screen?.addEventListener('resize', onResize);
      screen?.addEventListener('scroll', onResize);
      // El buscador cerrado mide lo mismo que el control de acercamiento, que
      // cambia con el tamaño de la interfaz y en pantallas táctiles.
      const controls = this.controls().nativeElement;
      const controlsSize = new ResizeObserver(([entry]) => {
        const { inlineSize, blockSize } = entry.borderBoxSize[0];
        // Oculto (otra pestaña de la página) no tiene medida.
        if (blockSize === 0) return;
        const wrapper = controls.parentElement!;
        wrapper.style.setProperty('--floor-control-width', `${inlineSize}px`);
        wrapper.style.setProperty('--floor-control-height', `${blockSize}px`);
      });
      controlsSize.observe(controls);
      // También cambia de tamaño sin la ventana: menú lateral, pestañas, paneles.
      const viewportSize = new ResizeObserver(([entry]) => {
        if (entry.contentRect.width > 0) this.keepWholeFloor();
      });
      viewportSize.observe(this.viewport()!.nativeElement);
      this.destroyRef.onDestroy(() => {
        controlsSize.disconnect();
        viewportSize.disconnect();
        window.removeEventListener('resize', onResize);
        screen?.removeEventListener('resize', onResize);
        screen?.removeEventListener('scroll', onResize);
      });
    });

    // Directo y no en la plantilla: escribir en otra parte de la pantalla no
    // vuelve a revisar las mesas.
    const onKeydown = (ev: KeyboardEvent): void => this.onKeydown(ev);
    document.addEventListener('keydown', onKeydown);

    this.destroyRef.onDestroy(() => {
      document.removeEventListener('keydown', onKeydown);
      this.pageLift.release();
      this.stopMotion();
      if (this.callingTimer != null) clearTimeout(this.callingTimer);
      if (this.pendingFitFrame != null) cancelAnimationFrame(this.pendingFitFrame);
    });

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
          this.openView();
        } else if (list.length > 0 && this.pointers.size === 0 && this.focusedId() === null && !this.holdsSearchView()) {
          if (!this.layoutEdited && this.keepWholeFloor()) return;
          // Al pasar a «Mis mesas» la vista no se queda en un lugar vacío.
          const view = this.clampView(this.view());
          if (!sameView(view, this.view())) {
            // En pleno viaje cambia de rumbo en vez de saltar.
            if (this.travel.active) this.travelTo(view);
            else this.setView(view);
          }
        }
      });
    });

    // El viewChild puede no existir al primer effect; garantizamos el
    // encuadre inicial tras el primer render si ya hay mesas (incluso
    // si el viewport todavía no tiene dimensiones, `frame` lo
    // reintenta vía rAF).
    afterNextRender(() => {
      if (!this.hasInitialFit && this.cells().length > 0) {
        this.hasInitialFit = true;
        this.openView();
      }
    });

    // El «⋯» sale cuando la mesa queda libre. Si tenía el foco, pasa a la mesa:
    // Enter la abre y el teclado no se pierde.
    effect(() => {
      const ids = this.actionTableIds();
      const focused = document.activeElement;
      if (!focused?.matches('.cell-actions')) return;
      const layer = untracked(this.layer)?.nativeElement;
      const cell = focused.closest<HTMLElement>('.table-cell');
      if (!cell || !layer?.contains(cell) || ids.has(Number(cell.dataset['tableId']))) return;
      cell.focus({ preventScroll: true });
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

  /** Datos de cada mesa, en el orden de `tables`. Arrastrar no los recalcula. */
  private readonly cellInfos = computed<Array<TableCellInfo & Pick<TableCell, 'label' | 'nameLine'>>>(() => {
    const liveMap = this.liveCounts();
    const paidSessionIds = this.adminTablesSse.paidSessionIds();
    const list = this.tables() ?? [];
    const identities = list.map((table) => normalizeText(floorIdentityOf(table.name)));
    const uses = new Map<string, number>();
    for (const identity of identities) uses.set(identity, (uses.get(identity) ?? 0) + 1);
    return list.map((table, index) => {
      const info = this.describe(table, liveMap, paidSessionIds);
      const label = floorLabelOf(table.name);
      // Dos mesas que se llaman igual se distinguen por su zona, si no la dicen ya.
      const zone = (uses.get(identities[index]) ?? 0) > 1 ? table.zone?.trim() : null;
      const extra = zone && !info.notes.includes(zone) ? zone : null;
      return {
        ...info,
        label,
        nameLine: [label.name, extra].filter(Boolean).join(' · ') || null,
        ariaLabel: extra ? `${info.ariaLabel} - Zona: ${extra}` : info.ariaLabel,
      };
    });
  });

  readonly cells = computed<TableCell[]>(() => {
    const list = this.tables() ?? [];
    const overrides = this.alignPreview() ?? this.localPositions();
    const infos = this.cellInfos();
    const callingId = this.callingVisibleId();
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
    return list.map((t, index) => {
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
      return {
        ...infos[index],
        table: t,
        isCalling: callingId != null && callingId === t.id,
        x,
        y,
      };
    });
  });

  /** Lo que recorre el buscador: los mismos datos que se leen en cada mesa. */
  readonly searchItems = computed<FloorSearchItem[]>(() => {
    const infos = this.cellInfos();
    return this.tables().map((table, index) => ({
      id: table.id,
      name: table.name,
      tone: infos[index].tone,
      status: infos[index].status,
      ...infos[index].search,
    }));
  });

  /** Bordes visibles del conjunto de mesas, sin acercamiento. */
  private readonly bounds = computed<FloorBounds | null>(() => {
    const cells = this.cells();
    if (cells.length === 0) return null;
    const xs = cells.map((c) => c.x * FLOOR_DRAW_SCALE);
    const ys = cells.map((c) => c.y * FLOOR_DRAW_SCALE);
    return {
      left: Math.min(...xs),
      top: Math.min(...ys),
      right: Math.max(...xs) + FLOOR_CARD.width,
      bottom: Math.max(...ys) + FLOOR_CARD.height,
    };
  });

  /** Mismos datos, textos y cálculos que «Ocupadas» (`occupied-tables.util`). */
  private describe(
    table: Table,
    liveMap: Map<number, AdminTablesLivePayload> | null,
    paidSessionIds: ReadonlySet<number>,
  ): TableCellInfo {
    const displayStatus = table.effective_status ?? table.status;
    const card = displayStatus === 'occupied' ? occupiedCardOf(table, paidSessionIds) : null;
    if (!card) return this.describeEmpty(table, displayStatus);
    return this.editable()
      ? this.describeAccountForLayout(card)
      : this.describeAccount(card, liveMap?.get(card.sessionId) ?? null);
  }

  /**
   * Al editar el plano nadie relee las cuentas: se dice que la mesa está ocupada
   * y por quién, sin saldo, avance ni tiempo que puedan ser viejos.
   */
  private describeAccountForLayout(card: OccupiedTableCard): TableCellInfo {
    const status = TablesService.statusLabel('occupied');
    const people = peopleOf(card.guestCount, card.table.capacity);
    return {
      displayStatus: 'occupied',
      tone: 'occupied',
      icon: EMPTY_ICON.occupied,
      status,
      statusLead: status,
      statusRest: '',
      headline: 'Con cuenta',
      headlineKind: 'word',
      notes: card.zone ? [card.zone] : [],
      openedAt: null,
      customer: card.customer ?? NO_CUSTOMER,
      waiter: card.waiter?.split(' ')[0] ?? null,
      people: shortPeople(people),
      action: null,
      isPaid: false,
      ariaLabel: [
        `Mesa ${card.name}`,
        status,
        card.customer && `Cuenta: ${card.customer}`,
        card.waiter && `Mesero: ${card.waiter}`,
        people,
      ]
        .filter(Boolean)
        .join(' - '),
      live: null,
      search: { customer: card.customer ?? NO_CUSTOMER, waiter: card.waiter, due: null, haystack: haystackOf(card) },
    };
  }

  /** Mesa con cuenta abierta. */
  private describeAccount(
    card: OccupiedTableCard,
    live: AdminTablesLivePayload | null,
  ): TableCellInfo {
    const meta = OCCUPIED_STATUS_META[card.status];
    const { lead, sep, rest } = occupiedHeadlineOf(card);
    const status = lead + sep + rest;
    const delivers = card.status === 'to_deliver';
    const money = this.describeMoney(card);
    const products =
      card.itemCount === null ? null : `${card.itemCount} ${card.itemCount === 1 ? 'producto' : 'productos'}`;
    const people = peopleOf(card.guestCount, card.table.capacity);
    return {
      displayStatus: 'occupied',
      tone: meta.tone,
      icon: meta.icon,
      status,
      statusLead: delivers ? `${card.toDeliver} por entregar` : lead,
      statusRest: delivers ? '' : rest,
      // Sin permiso para ver montos, el espacio del dinero lo usan los productos.
      headline: money?.amount ?? products,
      headlineKind: money ? 'amount' : 'word',
      notes: money?.notes ?? [],
      openedAt: card.openedAt,
      customer: card.customer ?? NO_CUSTOMER,
      waiter: card.waiter?.split(' ')[0] ?? null,
      people: shortPeople(people),
      action: null,
      isPaid: card.status === 'paid',
      ariaLabel: [
        `Mesa ${card.name}`,
        status,
        money && [money.label, money.amount, ...money.notes].join(' '),
        card.customer && `Cuenta: ${card.customer}`,
        card.waiter && `Mesero: ${card.waiter}`,
        people,
        products,
      ]
        .filter(Boolean)
        .join(' - '),
      live,
      search: {
        customer: card.customer ?? NO_CUSTOMER,
        waiter: card.waiter,
        due:
          money && (card.status === 'paid' || card.status === 'credit') ? meta.label : (money?.amount ?? null),
        haystack: haystackOf(card),
      },
    };
  }

  /** Mesa sin cuenta: libre, reservada, en limpieza u ocupada a mano. */
  private describeEmpty(table: Table, displayStatus: TableStatus): TableCellInfo {
    const { capacity } = table;
    const zone = table.zone?.trim() || null;
    const seats = capacity == null ? null : `${capacity} ${capacity === 1 ? 'puesto' : 'puestos'}`;
    const booking =
      displayStatus === 'reserved' ? nextBookingOf(table.pending_bookings, this.storeClock()) : null;
    const more = booking ? (table.pending_bookings?.length ?? 1) - 1 : 0;
    const lead = TablesService.statusLabel(displayStatus);
    const rest = booking?.day ?? '';
    const sep = rest && ' · ';
    const status = lead + sep + rest;
    const headline = booking?.time ?? EMPTY_HEADLINE[displayStatus];
    const notes = [
      booking ? booking.customer : zone,
      seats,
      more > 0 ? `+${more} ${more === 1 ? 'reserva' : 'reservas'}` : null,
    ].filter((note): note is string => !!note);
    return {
      displayStatus,
      tone: displayStatus,
      icon: EMPTY_ICON[displayStatus],
      status,
      statusLead: lead,
      statusRest: rest,
      headline,
      headlineKind: 'word',
      notes,
      openedAt: null,
      customer: null,
      waiter: null,
      people: null,
      action: this.actionOf(table, displayStatus),
      isPaid: false,
      ariaLabel: [`Mesa ${table.name}`, status, booking && `Próxima reserva: ${booking.time}`, ...notes]
        .filter(Boolean)
        .join(' - '),
      live: null,
      search: {
        customer: booking?.customer ?? null,
        waiter: null,
        due: null,
        haystack: normalizeText([table.name, zone, booking?.customer].filter(Boolean).join(' ')),
      },
    };
  }

  /**
   * Los mismos montos de «Ocupadas»; `null` si el usuario no los puede ver. En
   * grande, lo que falta por pagar; a crédito, el total que quedó debiendo.
   */
  private describeMoney(card: OccupiedTableCard): { label: string; amount: string; notes: string[] } | null {
    if (!card.money) return null;
    const total = Number(card.money.grand_total);
    const balance = Number(card.money.balance_due);
    const share = card.guestCount && total > 0 ? total / card.guestCount : null;
    const onCredit = card.status === 'credit';
    return {
      label: onCredit ? 'A crédito' : 'Por pagar',
      amount: this.currency.format(onCredit ? total : balance),
      notes: [
        `Consumo ${this.currency.format(total)}`,
        ...(share === null
          ? []
          : [`${this.currency.format(share >= PER_PERSON_ROUND_FROM ? Math.round(share / 100) * 100 : share)} c/u`]),
      ],
    };
  }

  /**
   * El toque en la mesa ya lo resuelve la página (abrir cuenta o sentar la
   * reserva); aquí solo se dice. Al editar el plano, el toque abre el formulario.
   */
  private actionOf(table: Table, status: TableStatus): TableCellInfo['action'] {
    if (this.editable()) return null;
    if (status === 'reserved') return table.pending_bookings?.length ? 'Sentar' : null;
    const opens = status === 'available' || (status === 'occupied' && table.status === 'occupied');
    return opens && !table.active_session ? 'Abrir' : null;
  }

  /** Tiempo abierta, con el mismo cálculo de «Ocupadas». */
  elapsed(openedAt: number): string {
    return occupiedElapsedShort(openedAt, this.now());
  }

  // ----------------------------------------------------------------
  // Pointer handling
  // ----------------------------------------------------------------

  /** Pointerdown sobre el FONDO del lienzo → inicia pan. */
  onCanvasPointerDown(ev: PointerEvent): void {
    // Solo botón principal / touch / pen.
    if (ev.button !== 0) return;
    this.holdMap();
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
    this.holdMap();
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

  /** Enter o Espacio en la mesa enfocada hacen lo mismo que tocarla. */
  onTableKey(ev: Event, cell: TableCell): void {
    if (this.editable() || ev.target !== ev.currentTarget) return;
    ev.preventDefault();
    if (!(ev as KeyboardEvent).repeat) this.tableClicked.emit(cell.table);
  }

  /** En la edición del plano no hay menú. */
  showsActions(cell: TableCell): boolean {
    return !this.editable() && this.actionTableIds().has(cell.table.id);
  }

  /** El «⋯» no arrastra el plano; si iba deslizándose, lo detiene. */
  onActionsPointerDown(ev: PointerEvent): void {
    ev.stopPropagation();
    this.holdMap();
  }

  openActions(ev: MouseEvent, cell: TableCell): void {
    ev.stopPropagation();
    // El toque solo detuvo el mapa. Con teclado (`detail` 0) siempre abre.
    if (this.suppressClick && ev.detail > 0) return;
    this.tableActions.emit({ table: cell.table, anchor: ev.currentTarget as HTMLElement });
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
    if (!this.isCleaningActionable(cell)) return;
    ev.stopPropagation();
    this.holdMap();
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
    // Ese toque solo detuvo el mapa en movimiento.
    if (this.suppressClick && ev.type === 'click') return;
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
      this.isMoving.set(true);
      this.updatePinch();
      this.gestureMoved = true;
      this.panSamples = [];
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

    const z = this.zoom() * FLOOR_DRAW_SCALE;

    if (this.draggingId != null && this.dragTableOrigin && this.editable()) {
      // Hasta superar el umbral es un toque: la mesa no se mueve.
      if (!this.gestureMoved) return;
      if (!this.dragRestore) this.beginTableDrag(this.draggingId);
      // Drag de mesa (solo editable): delta de puntero a medidas lógicas.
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
      this.isMoving.set(true);
      this.movePan(this.panX() + dx, this.panY() + dy);
      this.samplePan(ev);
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
    if (this.pointers.size === 0 && wasDragging != null && !moved && !this.suppressClick) {
      const cell = this.cells().find((c) => c.table.id === wasDragging);
      if (cell && this.isPicking()) {
        this.togglePicked(wasDragging);
      } else if (cell) {
        this.swallowTap = ev.pointerType !== 'mouse';
        this.tableClicked.emit(cell.table);
      }
    }

    if (this.pointers.size === 0) {
      this.draggingId = null;
      this.dragTableOrigin = null;
      this.gestureMoved = false;
      this.pinchBaseDistance = 0;
      const velocity = moved ? releaseVelocity(this.panSamples, ev.timeStamp) : null;
      this.panSamples = [];
      if (velocity && !this.prefersReducedMotion()) this.glide(velocity);
      else this.isMoving.set(false);
    }
    ev.preventDefault();
  }

  /**
   * Con el dedo, el clic llega después de abrir la mesa y a lo que haya en ese
   * punto: presionaría la ventana recién abierta. «⋯» y «Dejar libre» sí usan
   * su clic y no pasan por aquí.
   */
  onTouchEnd(ev: TouchEvent): void {
    if (!this.swallowTap) return;
    this.swallowTap = false;
    if (ev.cancelable) ev.preventDefault();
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
      this.panSamples = [];
      this.isMoving.set(false);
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
    this.layoutEdited = true;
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
    this.viewBeforeAlign = this.isWholeView(this.view()) ? null : this.view();
    this.alignPreview.set(next);
    this.resetView();
  }

  cancelAlign(): void {
    this.alignPreview.set(null);
    const view = this.viewBeforeAlign;
    if (!view) {
      // Nadie había movido el mapa: otra vez todas las mesas.
      this.frame();
      return;
    }
    this.stopMotion();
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
    this.layoutEdited = true;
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

  /** Rueda del mouse o panel táctil → zoom centrado en el cursor. */
  onWheel(ev: WheelEvent): void {
    ev.preventDefault();
    const rect = this.viewport()?.nativeElement.getBoundingClientRect();
    if (!rect) return;
    const cursorX = ev.clientX - rect.left;
    const cursorY = ev.clientY - rect.top;
    // Desplazarse de lado en el panel táctil no acerca ni aleja.
    if (ev.deltaY === 0) return;
    this.followsFocus = false;
    this.stopMotion();
    this.isMoving.set(true);
    this.applyZoomAtPoint(this.zoom() * wheelZoomFactor(ev, rect.height), cursorX, cursorY);
    this.wheelTimer = setTimeout(() => {
      this.wheelTimer = null;
      if (this.pointers.size === 0) this.isMoving.set(false);
    }, FLOOR_MOTION.wheelIdleMs);
  }

  // ----------------------------------------------------------------
  // Impulso al soltar
  // ----------------------------------------------------------------

  /** Un toque detiene el mapa; si iba en movimiento, no cuenta como clic. */
  private holdMap(): void {
    this.swallowTap = false;
    // Con otro dedo ya apoyado manda lo que decidió el primero.
    if (this.pointers.size === 0) this.suppressClick = this.glideFrame != null || this.travel.active;
    this.panSamples = [];
    this.followsFocus = false;
    this.stopMotion();
    this.releaseOutsideFocus();
  }

  /**
   * El plano cancela el toque y el navegador no quita el foco de lo que se usó
   * antes (una pestaña, un campo): se suelta aquí para que las flechas lleguen.
   */
  private releaseOutsideFocus(): void {
    // Soltar el buscador del celular cierra su teclado y movería la página a mitad del arrastre.
    if (isKeyboardOpen()) return;
    const focused = document.activeElement;
    if (!(focused instanceof HTMLElement) || focused === document.body) return;
    if (!this.viewport()?.nativeElement.contains(focused)) focused.blur();
  }

  /** Detiene impulso y viaje; el mapa se queda exactamente donde va. */
  private stopMotion(): void {
    if (this.glideFrame != null) cancelAnimationFrame(this.glideFrame);
    this.glideFrame = null;
    if (this.travelFrame != null) cancelAnimationFrame(this.travelFrame);
    this.travelFrame = null;
    if (this.travel.active) {
      // Interrumpido: lo que sigue parte de lo que se está viendo.
      const seen = this.travel.current();
      this.travel.stop();
      this.setView(seen);
    }
    if (this.wheelTimer != null) clearTimeout(this.wheelTimer);
    this.wheelTimer = null;
    this.isMoving.set(false);
  }

  private samplePan(ev: PointerEvent): void {
    this.panSamples.push({ x: ev.clientX, y: ev.clientY, t: ev.timeStamp });
    const oldest = ev.timeStamp - FLOOR_MOTION.releaseWindowMs;
    while (this.panSamples[0].t < oldest) this.panSamples.shift();
  }

  /** Sigue en la dirección del arrastre y frena con suavidad. */
  private glide(velocity: { x: number; y: number }): void {
    let { x, y } = velocity;
    let last = performance.now();
    const step = (time: number): void => {
      // Una pestaña en pausa no da un salto al volver.
      const dt = Math.min(Math.max(time - last, 0), FLOOR_MOTION.maxGlideFrameMs);
      last = time;
      const decay = Math.exp(-dt / FLOOR_MOTION.glideDecayMs);
      const travel = FLOOR_MOTION.glideDecayMs * (1 - decay);
      const moved = this.movePan(this.panX() + x * travel, this.panY() + y * travel);
      x *= decay;
      y *= decay;
      if (dt > 0 && !moved) this.stopMotion();
      else if (Math.hypot(x, y) > FLOOR_MOTION.stopGlideSpeed) {
        this.glideFrame = requestAnimationFrame(step);
      } else {
        this.stopMotion();
      }
    };
    this.isMoving.set(true);
    this.glideFrame = requestAnimationFrame(step);
  }

  // ----------------------------------------------------------------
  // Viajes
  // ----------------------------------------------------------------

  /**
   * Lleva el mapa a `to`: un solo gesto corto que mueve y acerca a la vez. Si ya
   * iba en viaje, cambia de rumbo desde donde va. Es el único movimiento de
   * enfoque del plano.
   *
   * Las señales toman el destino al salir, así las mesas se revisan una sola
   * vez; los cuadros intermedios solo escriben el `transform`.
   */
  private travelTo(to: FloorView): void {
    if (!this.travel.active) this.stopMotion();
    this.absorbScroll();
    const from = this.view();
    if (sameView(from, to)) return;
    if (this.prefersReducedMotion()) {
      this.stopMotion();
      this.setView(to);
      return;
    }
    this.travel.start(from, to);
    this.setView(to);
    this.isMoving.set(true);
    if (this.travelFrame != null) return;
    let last = performance.now();
    const step = (time: number): void => {
      const view = this.travel.advance(Math.min(Math.max(time - last, 0), FLOOR_MOTION.maxGlideFrameMs));
      last = time;
      const layer = this.layer()?.nativeElement;
      if (layer) this.paint(layer, view);
      if (this.travel.active) this.travelFrame = requestAnimationFrame(step);
      else {
        this.travelFrame = null;
        this.isMoving.set(false);
      }
    };
    this.travelFrame = requestAnimationFrame(step);
  }

  /**
   * Al recorrer las mesas con Tab el navegador desplaza el recuadro para mostrar
   * la enfocada. Se pasa a la vista, para partir de lo que de verdad se ve.
   */
  private absorbScroll(): void {
    const el = this.viewport()?.nativeElement;
    if (!el || (el.scrollLeft === 0 && el.scrollTop === 0) || this.travel.active) return;
    this.setView({ x: this.panX() - el.scrollLeft, y: this.panY() - el.scrollTop, zoom: this.zoom() });
    el.scrollTo({ left: 0, top: 0, behavior: 'instant' });
    const layer = this.layer()?.nativeElement;
    if (layer) this.paint(layer, this.view());
  }

  private view(): FloorView {
    return { x: this.panX(), y: this.panY(), zoom: this.zoom() };
  }

  private setView(view: FloorView): void {
    this.panX.set(view.x);
    this.panY.set(view.y);
    this.zoom.set(view.zoom);
  }

  private paint(layer: HTMLElement, view: FloorView): void {
    layer.style.transform = `translate(${view.x}px, ${view.y}px) scale(${view.zoom})`;
  }

  // ----------------------------------------------------------------
  // Buscador (QUI-1390)
  // ----------------------------------------------------------------

  /** Lleva el mapa a la mesa y la resalta. */
  onFocusTable({ id, keyboard }: FloorFocusRequest): void {
    this.absorbScroll();
    this.viewBeforeSearch ??= this.view();
    this.focusRequestId.set(id);
    this.followsFocus = true;
    this.measureArea();
    this.centerFocused();
    // Con el teclado el foco pasa a la mesa: otro Enter la abre.
    if (keyboard && !this.editable()) {
      this.layer()?.nativeElement.querySelector<HTMLElement>(`[data-table-id="${id}"]`)?.focus({ preventScroll: true });
    }
  }

  /** La mesa enfocada ya no coincide con lo escrito: el mapa no se mueve. */
  onFocusLost(): void {
    this.focusRequestId.set(null);
    this.followsFocus = false;
    this.measureArea();
  }

  /** Todo vuelve a la vista que había antes de buscar. */
  onSearchClosed(): void {
    this.onFocusLost();
    const view = this.viewBeforeSearch;
    this.viewBeforeSearch = null;
    if (!view) return;
    if (this.isWholeView(view)) this.resetView();
    else this.travelTo(this.clampView(view));
  }

  /** Mide lo que se ve del plano; el buscador lo pide al abrirse y al escribir. */
  measureArea(): void {
    const el = this.viewport()?.nativeElement;
    if (el?.parentElement && this.searchPanel()?.opened()) this.pageLift.raise(el.parentElement);
    const rect = el?.getBoundingClientRect();
    if (!rect || rect.width === 0) return;
    const screen = window.visualViewport;
    const screenTop = screen?.offsetTop ?? 0;
    const top = Math.max(0, Math.max(screenTop, this.pageLift.coveredTop()) - rect.top);
    const bottom = Math.min(rect.height, screenTop + (screen?.height ?? window.innerHeight) - rect.top);
    this.area =
      bottom - top >= MIN_VISIBLE_HEIGHT
        ? { width: rect.width, top, bottom }
        : { width: rect.width, top: 0, bottom: rect.height };
    const panel = this.searchPanel()?.frame();
    if (panel) this.listRoom.set(searchListRoom(this.area, panel, this.focusedId() !== null));
  }

  private onVisibleAreaChange(): void {
    if (!isKeyboardOpen()) this.pageLift.release();
    if (!this.searchPanel()?.active()) return;
    this.measureArea();
    if (this.followsFocus) this.centerFocused();
  }

  private centerFocused(): void {
    const id = this.focusedId();
    const cell = this.cells().find((c) => c.table.id === id);
    const panel = this.searchPanel()?.frame();
    const area = this.area;
    if (!cell || !panel || area.width === 0) return;
    const bottom = panel.listTop + Math.min(panel.listHeight, this.listRoom());
    const spot = focusSpot(area, { right: panel.right, bottom });
    const target: FloorView = {
      x: spot.x - (cell.x * FLOOR_DRAW_SCALE + FLOOR_CARD.width / 2) * spot.zoom,
      y: spot.y - (cell.y * FLOOR_DRAW_SCALE + FLOOR_CARD.height / 2) * spot.zoom,
      zoom: spot.zoom,
    };
    this.focusBounds = this.bounds();
    // Sin `clampView`: la mesa ya queda a la vista, y el límite la metería bajo la lista.
    this.travelTo(target);
  }

  /** Se sigue buscando sobre las mismas mesas: el mapa se queda donde lo dejó el enfoque. */
  private holdsSearchView(): boolean {
    const [a, b] = [this.focusBounds, this.bounds()];
    return (
      this.viewBeforeSearch !== null && !!a && !!b &&
      a.left === b.left && a.top === b.top && a.right === b.right && a.bottom === b.bottom
    );
  }

  /** La misma vista, sin que las mesas se pierdan. */
  private clampView({ x, y, zoom }: FloorView): FloorView {
    const el = this.viewport()?.nativeElement;
    const bounds = this.bounds();
    if (!el || !bounds || el.clientWidth === 0 || el.clientHeight === 0) return { x, y, zoom };
    return {
      x: clampPan(x, bounds.left * zoom, bounds.right * zoom, el.clientWidth),
      y: clampPan(y, bounds.top * zoom, bounds.bottom * zoom, el.clientHeight),
      zoom,
    };
  }

  /** Mueve el mapa sin que las mesas se pierdan de vista. `false` si ya no avanza. */
  private movePan(x: number, y: number, zoom = this.zoom()): boolean {
    const from = this.view();
    const inside = this.clampView(from);
    const limited = this.clampView({ x, y, zoom });
    const view: FloorView = {
      x: easePan(x, limited.x, from.x - inside.x),
      y: easePan(y, limited.y, from.y - inside.y),
      zoom,
    };
    if (view.x === from.x && view.y === from.y && zoom === from.zoom) return false;
    this.setView(view);
    return true;
  }

  /** Flechas: enfocan esa parte de las mesas. Escape: el plano completo. */
  private onKeydown(ev: KeyboardEvent): void {
    const direction = FLOOR_ARROWS[ev.key];
    if (!direction && ev.key !== 'Escape') return;
    const el = this.viewport()?.nativeElement;
    // Con una búsqueda en curso, Escape la cierra y devuelve la vista de antes.
    if (!direction && this.searchPanel()?.active()) return;
    if (!el || this.cells().length === 0 || !floorOwnsKey(ev, el)) return;
    if (direction) ev.preventDefault();
    // Una tecla sostenida no encadena viajes, y con el mapa en la mano manda el dedo.
    if (ev.repeat || this.pointers.size > 0) return;
    if (!direction) {
      this.resetView();
      return;
    }
    this.followsFocus = false;
    this.absorbScroll();
    const { width, height } = el.getBoundingClientRect();
    const tables = this.cells().map((cell) => ({
      x: cell.x * FLOOR_DRAW_SCALE + FLOOR_CARD.width / 2,
      y: cell.y * FLOOR_DRAW_SCALE + FLOOR_CARD.height / 2,
    }));
    const from = this.view();
    const to = focusFloorPart(tables, from, { width, height }, direction, this.lastArrow);
    if (!to) return;
    this.lastArrow = { direction, from, to };
    this.travelTo(to);
  }

  private prefersReducedMotion(): boolean {
    return prefersReducedMotion();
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

  /** Guarda el acercamiento y la posición para volver al mismo sitio. */
  rememberView(): void {
    const rect = this.viewport()?.nativeElement.getBoundingClientRect();
    if (!rect || rect.width === 0) return;
    this.tablesService.floorViewToRestore = {
      zoom: this.zoom(),
      panX: this.panX(),
      panY: this.panY(),
      width: rect.width,
      height: rect.height,
    };
  }

  /** Botón «Encuadrar»: todas las mesas a la vista. */
  resetView(): void {
    this.followsFocus = false;
    this.frame(true);
  }

  /**
   * Vista al abrir: la misma de «Encuadrar», sin viaje. Al volver de «Ver
   * orden» queda donde estaba (QUI-1389).
   */
  private openView(): void {
    if (!this.editable()) {
      this.viewToRestore = this.tablesService.floorViewToRestore ?? null;
      this.tablesService.floorViewToRestore = null;
    }
    this.frame();
  }

  private isWholeView(view: FloorView): boolean {
    return !this.wholeView || sameView(view, this.wholeView);
  }

  /**
   * Si nadie ha movido el mapa, sigue mostrando todas las mesas aunque cambien
   * el tamaño o la lista. `false` si la vista es de la persona y no se toca.
   */
  private keepWholeFloor(): boolean {
    if (this.cells().length === 0 || this.pointers.size > 0 || this.focusedId() !== null) return false;
    if (!this.isWholeView(this.view())) return false;
    this.fitRetries = 0;
    this.frame(this.travel.active);
    return true;
  }

  /**
   * Encuadra todas las mesas en el viewport. Con `smooth` el mapa viaja; al
   * abrir la pantalla aparece ya encuadrado.
   *
   * Si el contenedor todavía no tiene dimensiones (display:none
   * todavía, layout aún no midió), agenda un reintento vía rAF en lugar
   * de fallar silenciosamente. Tras `MAX_FIT_ATTEMPTS` intentos sin
   * éxito, abandona — el lienzo permanecerá en su estado actual y la
   * siguiente interacción (o un `refit()` explícito) lo reagenda.
   */
  private frame(smooth = false): void {
    if (!smooth) this.stopMotion();
    const rect = this.viewport()?.nativeElement.getBoundingClientRect();
    const bounds = this.bounds();
    if (!rect || !bounds) {
      this.stopMotion();
      this.wholeView = null;
      this.setView({ x: 0, y: 0, zoom: 1 });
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
          this.frame(smooth);
        });
      }
      return;
    }
    this.fitRetries = 0;

    const spanX = bounds.right - bounds.left;
    const spanY = bounds.bottom - bounds.top;
    const roomX = rect.width - FLOOR_FIT.paddingX * 2;
    const roomY = rect.height - FLOOR_FIT.paddingTop - FLOOR_FIT.paddingBottom;
    const zoom = this.clampZoom(frameZoom({ width: spanX, height: spanY }, rect, ZOOM_MIN));
    // Lo que cabe va centrado; lo que no, empieza por el borde.
    const spareY = rect.height - spanY * zoom - FLOOR_FIT.paddingBottom;
    // Si caben justas, suben un poco antes que cortar la última fila.
    const top = spareY > 0 ? Math.min(FLOOR_FIT.paddingTop, spareY) : FLOOR_FIT.paddingTop;
    const view: FloorView = {
      x: (spanX * zoom <= roomX + 1 ? (rect.width - spanX * zoom) / 2 : FLOOR_FIT.paddingX) - bounds.left * zoom,
      y: top + Math.max(0, (roomY - spanY * zoom) / 2) - bounds.top * zoom,
      zoom,
    };
    this.wholeView = view;

    const saved = this.viewToRestore;
    this.viewToRestore = null;
    if (
      saved &&
      Math.abs(saved.width - rect.width) <= RESTORE_SIZE_TOLERANCE &&
      Math.abs(saved.height - rect.height) <= RESTORE_SIZE_TOLERANCE
    ) {
      this.setView(this.clampView({ x: saved.panX, y: saved.panY, zoom: this.clampZoom(saved.zoom) }));
      return;
    }

    if (smooth) this.travelTo(view);
    else this.setView(view);
  }

  /**
   * Imperative fit: borra `hasInitialFit` y reencuadra en el siguiente
   * ciclo de render. Usado por:
   *  - el effect que observa `autoReset()` (cuando el padre alterna a
   *    la vista de plano), y
   *  - el padre directo via `[ref]` o `viewChild` cuando necesita
   *    forzar un reencuadre sin esperar al effect.
   *
   * Con el plano ya a la vista encuadra enseguida, sin que se alcance a ver
   * la vista anterior; si aún no tiene tamaño, espera al siguiente cuadro.
   */
  refit(): void {
    this.hasInitialFit = false;
    this.fitRetries = 0;
    if (this.pendingFitFrame != null) {
      cancelAnimationFrame(this.pendingFitFrame);
      this.pendingFitFrame = null;
    }
    if (this.viewport()?.nativeElement.clientWidth) {
      this.hasInitialFit = true;
      untracked(() => this.openView());
      return;
    }
    queueMicrotask(() => {
      requestAnimationFrame(() => {
        this.hasInitialFit = true;
        this.openView();
      });
    });
  }

  private zoomAtCenter(target: number): void {
    this.followsFocus = false;
    this.stopMotion();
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
    this.movePan(viewportX - canvasX * newZoom, viewportY - canvasY * newZoom, newZoom);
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
