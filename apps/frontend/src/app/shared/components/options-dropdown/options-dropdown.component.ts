import {
  Component,
  DestroyRef,
  Injector,
  afterNextRender,
  computed,
  HostListener,
  ElementRef,
  effect,
  inject,
  input,
  output,
  signal,
  untracked,
  viewChild
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';

import { FormsModule } from '@angular/forms';
import { Subject, timer } from 'rxjs';
import { switchMap } from 'rxjs/operators';

import { IconComponent } from '../icon/icon.component';
import { IconName } from '../icon/icons.registry';
import { SelectorComponent } from '../selector/selector.component';
import { MultiSelectorComponent } from '../multi-selector/multi-selector.component';
import { DateRangeFilterComponent } from '../date-range-filter/date-range-filter.component';
import { CurrencyInputDirective } from '../../directives/currency-input.directive';
import { DateRangeFilter } from '../../interfaces/date-range-filter.interface';

import { LAST_24H_LABEL, describeOpenRange, shortDay } from '../../utils/date-range-presets.util';

import {
  ActiveFilterChip,
  FilterConfig,
  DropdownAction,
  FilterValues,
  HeaderPinConfig,
} from './options-dropdown.interfaces';

/**
 * Array vacío ESTABLE para multi-selects sin valor.
 *
 * `getMultiFilterValues()` se evalúa en CADA ciclo de detección de cambios y
 * su resultado alimenta `[ngModel]` → `writeValue` → `signal.set`, que en
 * Zoneless agenda un nuevo ciclo. Devolver un literal `[]` fresco por ciclo
 * encadena ciclos infinitos y congela la app al abrir el dropdown.
 * El multi-selector nunca muta el array in-place (toggle/remove crean uno
 * nuevo), así que compartir esta referencia es seguro.
 */
const EMPTY_MULTI_VALUES: string[] = [];
let optionsDropdownInstanceCounter = 0;

/** Con más opciones que estas, un `select` del panel `adaptive` trae búsqueda. */
const SEARCHABLE_FROM = 8;
/** Ancho del panel `adaptive` (rem) con una, dos y tres columnas. */
const ADAPTIVE_WIDTH_REM = [20, 36, 52];
const VIEWPORT_MARGIN = 8;

@Component({
  selector: 'app-options-dropdown',
  standalone: true,
  imports: [
    FormsModule,
    IconComponent,
    CurrencyInputDirective,
    SelectorComponent,
    MultiSelectorComponent,
    DateRangeFilterComponent,
],
  templateUrl: './options-dropdown.component.html',
  styleUrls: ['./options-dropdown.component.scss'],
})
export class OptionsDropdownComponent {
  private readonly filterIdPrefix = `options-filter-${++optionsDropdownInstanceCounter}`;

  /** Configuration for each filter in the dropdown */
  readonly filters = input<FilterConfig[]>([]);

  /** Actions to display in the dropdown */
  readonly actions = input<DropdownAction[]>([]);

  /** Whether to show the actions trigger button */
  readonly showActions = input<boolean>(true);

  /** Current filter values */
  readonly filterValues = input<FilterValues>({});

  /** Title shown in the dropdown header */
  readonly title = input<string>('Opciones');

  /** Label for the trigger button */
  readonly triggerLabel = input<string>('Opciones');

  /** Icon for the trigger button */
  readonly triggerIcon = input<IconName>('plus');

  /** Debounce time in milliseconds for filter changes */
  readonly debounceMs = input<number>(350);

  /** Whether the component is in a loading state */
  readonly isLoading = input<boolean>(false);

  /**
   * Pin opcional en el header del dropdown de filtros, junto a "Limpiar".
   * Escribe `headerPin.key` en `FilterValues` (`'true'` | `null`) por el mismo
   * path con debounce que el checkbox por filtro y NO cuenta como filtro
   * activo. `null` (default) = sin pin.
   */
  readonly headerPin = input<HeaderPinConfig | null>(null);

  /**
   * Opt-in: con exactamente una acción, mantiene el trigger "Acciones" y la
   * muestra dentro del menú en vez de como botón directo con su etiqueta.
   * `false` (default) conserva el modo botón de "Una sola acción".
   */
  readonly singleActionAsMenu = input<boolean>(false);

  /**
   * Opt-in (QUI-853): below 1024 px the panel opens anchored to the left edge
   * of the triggers. With `panelFit`, when it does not fit to the right inside
   * the viewport it anchors to the right edge instead, and its width is capped
   * to the space available. Desktop (>= 1024 px) is unchanged.
   * `false` (default) keeps the previous anchoring.
   */
  readonly panelFit = input<boolean>(false);

  /**
   * Opt-in (QUI-1328): icon-only square triggers at every width, as they already
   * are below 1024 px, for toolbars narrower than the window (split views). The
   * side comes from the `--options-trigger-size` CSS variable (2.25rem).
   * `false` (default) keeps the labels on desktop.
   */
  readonly iconOnly = input<boolean>(false);

  /**
   * Opt-in (QUI-1353): panel de filtros que se acomoda a su contenido. Una
   * columna con pocos filtros y dos o tres con varios, pantalla completa en
   * celular, filtros activos a la vista (se quitan uno a uno) y listas largas
   * con búsqueda. Vive en la capa superior del navegador: ningún contenedor
   * con `overflow` lo recorta. `false` (default) conserva el panel de siempre.
   */
  readonly adaptive = input<boolean>(false);

  /** Emits when filter values change (after debounce) */
  readonly filterChange = output<FilterValues>();

  /** Emits when an action is clicked */
  readonly actionClick = output<string>();

  /** Emits when "clear all" is clicked */
  readonly clearAllFilters = output<void>();

  readonly dropdownContainer = viewChild.required<ElementRef<HTMLElement>>('dropdownContainer');
  readonly actionsTriggerButton = viewChild.required<ElementRef<HTMLButtonElement>>('actionsTriggerButton');
  readonly filtersTriggerButton = viewChild.required<ElementRef<HTMLButtonElement>>('filtersTriggerButton');

  private readonly filtersPanel = viewChild<ElementRef<HTMLElement>>('filtersPanel');
  private readonly destroyRef = inject(DestroyRef);
  private readonly injector = inject(Injector);

  readonly isActionsOpen = signal(false);
  readonly isFiltersOpen = signal(false);
  /**
   * Filtros activos: se deriva de las opciones (`filters`) y de los valores
   * locales. Como `computed`, también se recalcula cuando las opciones llegan
   * después que los valores (carga asíncrona), no solo cuando cambian estos.
   */
  readonly activeFiltersCount = computed(() =>
    this.countActiveFilters(this.filters(), this.localFilterValues()),
  );

  /** `popover` saca el panel de los contenedores que recortan. */
  readonly popoverMode =
    typeof HTMLElement !== 'undefined' && 'showPopover' in HTMLElement.prototype
      ? 'manual'
      : null;

  /** `adaptive`: columnas según cuántos filtros haya. */
  readonly filterColumns = computed(() => {
    const count = this.filters().length;
    return count <= 3 ? 1 : count <= 6 ? 2 : 3;
  });

  /** `adaptive`: posición del panel; `null` = pantalla completa (celular). */
  readonly panelBox = signal<{
    top: number;
    left: number;
    width: number;
    maxHeight: number;
  } | null>(null);
  /** `adaptive`: los filtros no caben a lo alto y el cuerpo se desplaza. */
  readonly bodyScrolls = signal(false);

  readonly activeFilterChips = computed<ActiveFilterChip[]>(() => {
    const values = this.localFilterValues();
    return this.filters()
      .filter((filter) => this.countActiveFilters([filter], values) > 0)
      .map((filter) => ({
        key: filter.key,
        label: filter.label,
        value: this.describeFilterValue(filter, values),
        removable: this.isRemovable(filter, values),
      }));
  });

  private describeFilterValue(filter: FilterConfig, values: FilterValues): string {
    if (filter.type === 'date-range') {
      const { startKey, endKey, presetKey } = this.dateRangeKeys(filter);
      if (values[presetKey] === 'last24h') return LAST_24H_LABEL;
      return describeOpenRange(values[startKey], values[endKey]);
    }
    const labelOf = (value: string) =>
      filter.options?.find((o) => String(o.value) === value)?.label ?? value;
    const value = values[filter.key];
    if (Array.isArray(value)) {
      return value.length > 2 ? `${value.length} elegidos` : value.map(labelOf).join(', ');
    }
    if (!value) return '';
    if (filter.type === 'amount') return Number(value).toLocaleString('es-CO');
    return filter.type === 'date' ? shortDay(value) : labelOf(value);
  }

  /** Un filtro que siempre tiene valor no se ofrece para quitar. */
  private isRemovable(filter: FilterConfig, values: FilterValues): boolean {
    if (filter.disabled) return false;
    if (filter.type === 'date-range') return !!filter.emptyWhenUnset;
    return filter.defaultValue === undefined || String(values[filter.key]) !== String(filter.defaultValue);
  }

  canClearFilter(filter: FilterConfig): boolean {
    return (
      this.hasActiveFilter(filter.key) &&
      (!this.adaptive() || this.isRemovable(filter, this.localFilterValues()))
    );
  }

  /** Quita un filtro activo; si tiene valor por defecto, vuelve a él. */
  removeFilter(key: string): void {
    const filter = this.filters().find((f) => f.key === key);
    if (filter?.defaultValue === undefined) {
      this.onClearFilter(key);
      return;
    }
    const value = filter.defaultValue;
    this.localFilterValues.update((prev) => ({ ...prev, [key]: value }));
    this.emitFilterChange();
  }

  isSearchable(filter: FilterConfig): boolean {
    return (
      filter.searchable ??
      (this.adaptive() && (filter.options?.length ?? 0) > SEARCHABLE_FROM)
    );
  }

  filterControlId(key: string): string {
    return `${this.filterIdPrefix}-${key}`;
  }

  /** Position for mobile dropdown */
  readonly dropdownTop = signal<number | null>(null);
  readonly dropdownRight = signal<number | null>(null);

  /** `panelFit` result: anchor the open panel to the right edge of the triggers. */
  readonly panelAlignEnd = signal(false);
  /** `panelFit` result: max panel width in px, `null` = stylesheet default. */
  readonly panelMaxWidth = signal<number | null>(null);

  /** Check if we're on mobile/tablet */
  get isMobileOrTablet(): boolean {
    return typeof window !== 'undefined' && window.innerWidth < 1024;
  }

  /** Local state for filter values */
  readonly localFilterValues = signal<FilterValues>({});

  /** Emits debounce trigger — value is the debounce time to apply */
  private readonly debounceTrigger$ = new Subject<number>(); // LEGÍTIMO — debounce pipeline para filterChange

  constructor() {
    // Una sola acción se muestra como botón directo: si las acciones bajan a
    // una con el menú abierto, se cierra para no dejar el panel colgando.
    effect(() => {
      if (this.singleAction()) {
        untracked(() => this.isActionsOpen.set(false));
      }
    });

    // `adaptive`: al pintarse el panel se lleva a la capa superior y se ubica;
    // se reubica si la página se desplaza o cambia de tamaño.
    effect((onCleanup) => {
      const panel = this.filtersPanel()?.nativeElement;
      if (!panel || !this.adaptive()) return;
      this.filters();
      if (this.popoverMode && !panel.matches(':popover-open')) panel.showPopover();
      const place = () => this.placeAdaptivePanel(panel);
      untracked(place);
      document.addEventListener('scroll', place, { capture: true, passive: true });
      window.addEventListener('resize', place);
      onCleanup(() => {
        document.removeEventListener('scroll', place, { capture: true });
        window.removeEventListener('resize', place);
      });
    });

    // Sync filterValues input → local state.
    //
    // BUG FIX admin-orders-filters: antes leíamos `this.localFilterValues()`
    // directamente dentro del effect (vía `shallowEqual` y vía
    // el antiguo conteo imperativo de activos), lo que creaba una dependencia
    // reactiva entre el effect y `localFilterValues`. Resultado: cuando el
    // usuario seleccionaba un filtro, `onFilterChange()` escribía en
    // `localFilterValues` con el valor nuevo, el effect se re-disparaba
    // antes de que el debounce emitiera, leía el `filterValues` del
    // padre (que aún estaba vacío), lo copiaba sobre `localFilterValues`
    // y CANCELABA la selección del usuario antes de que llegara al
    // backend. Síntomas: filtrar por "Entregada" mostraba órdenes en
    // "Procesando"; filtrar por "Tienda Online" devolvía órdenes POS;
    // el usuario percibía "click afuera del modal pierde los filtros"
    // porque la cancelación ocurre en el mismo frame que la selección.
    //
    // La guarda de igualdad superficial importa: varios padres reconstruyen
    // el objeto `filterValues` en cada emisión (`this.filterValues = {...}`),
    // así que sin ella el effect corría en cada ciclo y podía pisar una
    // edición local todavía en debounce. Con `'date-range'` esto se agrava,
    // porque un solo filtro escribe TRES keys y el padre las devuelve
    // reconstruidas.
    //
    // El `untracked()` evita que el effect se suscriba a `localFilterValues`
    // y, por tanto, que se re-dispare cada vez que el usuario edita el
    // dropdown. La sincronía padre→local sigue siendo reactiva (sólo
    // depende de `this.filterValues()`).
    effect(() => {
      const incoming = this.filterValues();
      untracked(() => {
        const local = this.localFilterValues();
        if (this.shallowEqual(incoming, local)) {
          return;
        }
        this.localFilterValues.set({ ...incoming });
      });
    });

    // Single pipeline: switchMap re-crea la espera cuando llega un nuevo cambio,
    // así que sólo el último sobrevive.
    //
    // Antes esto era `of(null).pipe(debounceTime(ms))`, que NO esperaba nada:
    // `debounceTime` descarga su valor pendiente en cuanto la fuente completa, y
    // `of(null)` completa de inmediato. El resultado era una emisión síncrona
    // por cada tecla/selección — cuatro cambios de preset en 32 ms disparaban
    // cuatro peticiones. `timer(ms)` sí emite recién cumplido el plazo.
    this.debounceTrigger$
      .pipe(
        switchMap((ms) => timer(ms)),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe(() => this.emitFilterChange());
  }

  private shallowEqual(a: FilterValues, b: FilterValues): boolean {
    const aKeys = Object.keys(a);
    const bKeys = Object.keys(b);
    if (aKeys.length !== bKeys.length) return false;
    return aKeys.every((key) => {
      const av = a[key];
      const bv = b[key];
      if (Array.isArray(av) || Array.isArray(bv)) {
        if (!Array.isArray(av) || !Array.isArray(bv)) return false;
        return av.length === bv.length && av.every((v, i) => v === bv[i]);
      }
      return av === bv;
    });
  }

  // --- date-range: resolución de las 3 keys --------------------------------

  /**
   * Un filtro `'date-range'` no ocupa `filter.key` sino tres derivadas. Se
   * resuelven aquí en un solo lugar para que la plantilla, el conteo de activos
   * y el "limpiar" hablen exactamente de las mismas keys.
   */
  dateRangeKeys(filter: FilterConfig): {
    startKey: string;
    endKey: string;
    presetKey: string;
  } {
    return {
      startKey: filter.startKey ?? `${filter.key}_start`,
      endKey: filter.endKey ?? `${filter.key}_end`,
      presetKey: filter.presetKey ?? `${filter.key}_preset`,
    };
  }

  /** Reconstruye el `DateRangeFilter` que consume `<vendix-date-range-filter>`. */
  getDateRangeValue(filter: FilterConfig): DateRangeFilter | undefined {
    const { startKey, endKey, presetKey } = this.dateRangeKeys(filter);
    const values = this.localFilterValues();
    const start = values[startKey];
    const end = values[endKey];
    const preset = values[presetKey];

    const start_date = typeof start === 'string' ? start : '';
    const end_date = typeof end === 'string' ? end : '';
    // Un filtro opcional puede tener sólo «Desde» o sólo «Hasta».
    const openEnded = filter.calendar && filter.emptyWhenUnset && !filter.requireBothEnds;
    if (openEnded ? !start_date && !end_date : !start_date || !end_date) return undefined;
    return {
      start_date,
      end_date,
      preset: (typeof preset === 'string' && preset
        ? preset
        : undefined) as DateRangeFilter['preset'],
    };
  }

  onDateRangeChange(filter: FilterConfig, range: DateRangeFilter): void {
    const { startKey, endKey, presetKey } = this.dateRangeKeys(filter);
    this.localFilterValues.update((prev) => ({
      ...prev,
      [startKey]: range.start_date || null,
      [endKey]: range.end_date || null,
      [presetKey]: range.preset || null,
    }));
    this.debounceTrigger$.next(this.debounceMs());
  }

  private countActiveFilters(filters: FilterConfig[], values: FilterValues): number {
    let count = 0;
    for (const filter of filters) {
      // Controles que cambian la vista, no acotan datos (p. ej. Mes/Día en la Agenda móvil).
      if (filter.countsAsActive === false) continue;
      if (filter.type === 'multi-select') {
        const value = values[filter.key];
        if (Array.isArray(value) && value.length > 0) {
          count++;
        }
        continue;
      }
      if (filter.type === 'date-range') {
        // El rango cuenta como UN filtro activo aunque ocupe tres keys.
        const { startKey, endKey } = this.dateRangeKeys(filter);
        if (values[startKey] || values[endKey]) {
          count++;
        }
        continue;
      }
      const value = values[filter.key];
      if (value && value !== '') {
        count++;
      }
    }
    return count;
  }

  toggleActionsDropdown(): void {
    this.fitPanelToViewport();
    this.isActionsOpen.update((v) => !v);
    this.isFiltersOpen.set(false);
  }

  toggleFiltersDropdown(): void {
    this.fitPanelToViewport();
    this.isFiltersOpen.update((v) => !v);
    this.isActionsOpen.set(false);
  }

  /**
   * `panelFit`: measures the triggers against the viewport before opening and
   * decides the panel anchor and max width. Only below 1024 px, where the
   * panel is left-anchored with a 14rem minimum width (see the stylesheet).
   */
  private fitPanelToViewport(): void {
    const viewport = typeof window !== 'undefined' ? window.innerWidth : 0;
    if (!this.panelFit() || viewport === 0 || viewport >= 1024) {
      this.panelAlignEnd.set(false);
      this.panelMaxWidth.set(null);
      return;
    }

    const margin = 8;
    const rect = this.dropdownContainer().nativeElement.getBoundingClientRect();
    const rootFontSize =
      parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
    const panelWidth = Math.max(14 * rootFontSize, rect.width);
    const spaceRight = viewport - rect.left - margin;
    const alignEnd = spaceRight < panelWidth;
    // <= 640 px the stylesheet already anchors the panel to the right.
    const anchoredEnd = alignEnd || viewport <= 640;

    this.panelAlignEnd.set(alignEnd);
    this.panelMaxWidth.set(
      Math.max(0, Math.floor(anchoredEnd ? rect.right - margin : spaceRight)),
    );
  }

  /** Bajo el botón, alineado a su derecha y siempre dentro de la ventana. */
  private placeAdaptivePanel(panel: HTMLElement): void {
    const viewportWidth = document.documentElement.clientWidth;
    const viewportHeight = window.innerHeight;
    if (viewportWidth < 768) {
      this.panelBox.set(null);
      this.bodyScrolls.set(true);
      return;
    }
    const rem = parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
    const trigger = this.dropdownContainer().nativeElement.getBoundingClientRect();
    const width = Math.min(
      ADAPTIVE_WIDTH_REM[this.filterColumns() - 1] * rem,
      viewportWidth - 2 * VIEWPORT_MARGIN,
    );
    const left = Math.min(
      Math.max(trigger.right - width, VIEWPORT_MARGIN),
      viewportWidth - width - VIEWPORT_MARGIN,
    );
    const below = viewportHeight - trigger.bottom - 2 * VIEWPORT_MARGIN;
    const maxHeight = Math.max(below, Math.min(20 * rem, viewportHeight - 2 * VIEWPORT_MARGIN));
    const top = Math.max(
      VIEWPORT_MARGIN,
      Math.min(trigger.bottom + VIEWPORT_MARGIN, viewportHeight - maxHeight - VIEWPORT_MARGIN),
    );
    const previous = this.panelBox();
    if (
      previous?.top !== top ||
      previous.left !== left ||
      previous.width !== width ||
      previous.maxHeight !== maxHeight
    ) {
      this.panelBox.set({ top, left, width, maxHeight });
    }
    // Con el ancho ya aplicado se sabe si los filtros caben sin desplazarse.
    afterNextRender(
      () => {
        const sections = panel.querySelector<HTMLElement>('.filters-grid');
        const chrome = panel.offsetHeight - (sections?.parentElement?.offsetHeight ?? 0);
        this.bodyScrolls.set((sections?.offsetHeight ?? 0) + chrome > maxHeight);
      },
      { injector: this.injector },
    );
  }

  closeAllDropdowns(): void {
    this.isActionsOpen.set(false);
    this.isFiltersOpen.set(false);
  }

  closeDropdown(): void {
    this.closeAllDropdowns();
  }

  @HostListener('document:click', ['$event'])
  onDocumentClick(event: MouseEvent): void {
    const dropdownContainer = this.dropdownContainer();
    if (
      dropdownContainer &&
      !dropdownContainer.nativeElement.contains(event.target as Node)
    ) {
      this.closeAllDropdowns();
    }
  }

  @HostListener('keydown.escape')
  onEscapeKey(): void {
    const returnFocus = this.adaptive() && this.isFiltersOpen();
    this.closeDropdown();
    if (returnFocus) this.filtersTriggerButton().nativeElement.focus();
  }

  @HostListener('window:scroll')
  onWindowScroll(): void {
    // Position is handled purely by CSS — no action needed
  }

  onFilterChange(key: string, value: string | number | null): void {
    this.localFilterValues.update((prev) => ({ ...prev, [key]: value?.toString() || null }));
    this.debounceTrigger$.next(this.debounceMs());
  }

  onMultiFilterChange(key: string, values: (string | number)[]): void {
    this.localFilterValues.update((prev) => ({ ...prev, [key]: values.map((v) => v.toString()) }));
    this.debounceTrigger$.next(this.debounceMs());
  }

  private emitFilterChange(): void {
    this.filterChange.emit({ ...this.localFilterValues() });
  }

  onClearAllFilters(): void {
    // Emit clearAllFilters so the parent can reset to its own defaults
    // (e.g. thisMonth date range, default granularity).
    // We intentionally do NOT emit filterChange here to avoid dispatching
    // null/empty values before the parent sets the correct defaults.
    this.clearAllFilters.emit();
  }

  onClearFilter(key: string): void {
    const filter = this.filters().find((f) => f.key === key);
    if (filter) {
      if (filter.type === 'multi-select') {
        this.localFilterValues.update((prev) => ({ ...prev, [key]: [] }));
      } else if (filter.type === 'date-range') {
        const { startKey, endKey, presetKey } = this.dateRangeKeys(filter);
        this.localFilterValues.update((prev) => ({
          ...prev,
          [startKey]: null,
          [endKey]: null,
          [presetKey]: null,
        }));
      } else {
        this.localFilterValues.update((prev) => ({ ...prev, [key]: null }));
      }
        // Emit immediately for explicit clear action
      this.emitFilterChange();
    }
  }

  hasActiveFilter(key: string): boolean {
    const filter = this.filters().find((f) => f.key === key);
    if (filter?.type === 'date-range') {
      const { startKey, endKey } = this.dateRangeKeys(filter);
      const values = this.localFilterValues();
      return !!values[startKey] || !!values[endKey];
    }
    const value = this.localFilterValues()[key];
    if (Array.isArray(value)) {
      return value.length > 0;
    }
    return !!value && value !== '';
  }

  onActionClick(action: string): void {
    this.actionClick.emit(action);
    this.closeAllDropdowns();
  }

  get hasActions(): boolean {
    return this.showActions() && this.actions().length > 0;
  }

  /**
   * The only action when there is exactly one: rendered as a direct button, not a menu.
   * `null` when `singleActionAsMenu` is on, so the action stays inside the Acciones menu.
   */
  readonly singleAction = computed<DropdownAction | null>(() => {
    if (this.singleActionAsMenu()) return null;
    const actions = this.actions();
    return actions.length === 1 ? actions[0] : null;
  });

  get hasFilters(): boolean {
    return this.filters().length > 0;
  }

  /**
   * Get the current value for a single-select filter
   */
  getFilterValue(key: string): string {
    const value = this.localFilterValues()[key];
    if (typeof value === 'string') {
      return value;
    }
    return '';
  }

  /**
   * Get the current values for a multi-select filter
   */
  getMultiFilterValues(key: string): string[] {
    const value = this.localFilterValues()[key];
    if (Array.isArray(value)) {
      return value;
    }
    return EMPTY_MULTI_VALUES;
  }

  /**
   * Estado de un checkbox opcional de filtro. Se guarda como `'true'` en
   * `FilterValues` para mantener el contrato plano del dropdown.
   */
  getCheckboxValue(key: string): boolean {
    return this.localFilterValues()[key] === 'true';
  }

  onCheckboxChange(key: string, checked: boolean): void {
    this.onFilterChange(key, checked ? 'true' : null);
  }

  /**
   * Toggle del pin de header. Reutiliza el path del checkbox por filtro
   * (escritura `'true'|null` + debounce); no cuenta como filtro activo.
   */
  onHeaderPinChange(checked: boolean): void {
    const pin = this.headerPin();
    if (!pin) return;
    this.onCheckboxChange(pin.key, checked);
  }

  /** Estado del pin de header (misma lectura que el checkbox por filtro). */
  getHeaderPinValue(): boolean {
    const pin = this.headerPin();
    return pin ? this.getCheckboxValue(pin.key) : false;
  }
}
