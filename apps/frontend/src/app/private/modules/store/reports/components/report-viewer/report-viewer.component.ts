import { Component, input, output, computed, signal, effect, inject } from '@angular/core';
import { Router, RouterLink } from '@angular/router';
import { ReportColumn, ReportDefinition } from '../../interfaces/report.interface';
import { PEOPLE_FILTER_ERROR } from '../../../shared/utils/payments-filters.util';
import { aggregateStat } from './aggregate-stat';
import { ReportDataAdapterService } from '../../services/report-data-adapter.service';
import { NestedReportComponent } from '../nested-report/nested-report.component';
import { PaginationComponent } from '../../../../../../shared/components/pagination/pagination.component';
import { CardComponent } from '../../../../../../shared/components/card/card.component';
import {
  OptionsDropdownComponent,
} from '../../../../../../shared/components/options-dropdown/options-dropdown.component';
import { DateRangeFilterComponent } from '../../../../../../shared/components/date-range-filter/date-range-filter.component';
import {
  DropdownAction,
  FilterConfig,
  FilterValues,
} from '../../../../../../shared/components/options-dropdown/options-dropdown.interfaces';
import { buildAlphabeticalOrderFilter } from '../../../../../../shared/components/options-dropdown/order-filter.preset';
import type { SelectorOption } from '../../../../../../shared/components/selector/selector.component';
import { DateRangeFilter } from '../../../../../../shared/interfaces/date-range-filter.interface';
import {
  ResponsiveDataViewComponent,
  IconComponent,
  StatsComponent,
  EmptyStateComponent,
  TableColumn,
  ItemListCardConfig,
} from '../../../../../../shared/components';
import type { TableAction } from '../../../../../../shared/components/table/table.component';
import { ExportButtonComponent } from '../../../analytics/components/export-button/export-button.component';
import { reportPeriodNote, reportRange, reportUsesTime } from '../../utils/report-period.util';
import { formatDateOnlyUTC } from '../../../../../../shared/utils/date.util';

interface StatCard {
  title: string;
  value: string | number;
  iconName: string;
  iconBgColor: string;
  iconColor: string;
}

const TYPE_ICONS: Record<string, { icon: string; bg: string; color: string }> = {
  currency: { icon: 'dollar-sign', bg: 'bg-green-100', color: 'text-green-600' },
  number: { icon: 'hash', bg: 'bg-blue-100', color: 'text-blue-600' },
  percentage: { icon: 'percent', bg: 'bg-amber-100', color: 'text-amber-600' },
  text: { icon: 'file-text', bg: 'bg-purple-100', color: 'text-purple-600' },
  date: { icon: 'calendar', bg: 'bg-indigo-100', color: 'text-indigo-600' },
};

/**
 * Formatea una celda según el TIPO que el registro ya declara para su columna.
 *
 * Las definiciones de reporte siempre trajeron `type: 'currency' | 'percentage'
 * | ...`, pero la tabla sólo copiaba `key`, `label` y `align` y tiraba el tipo,
 * así que un valor monetario salía crudo — `1798354493.8632998` donde la tarjeta
 * de arriba, alimentada por el mismo dato, mostraba `$1.798.896.865`. Dos
 * lecturas distintas del mismo número en la misma pantalla.
 *
 * Un valor no numérico se devuelve tal cual: una columna mal tipada muestra su
 * texto, no un `0` inventado.
 */
function formatCellValue(value: any, type?: string, key?: string): string {
  if (value === null || value === undefined || value === '') return '';
  if (key === 'status' || key === 'state' || key === 'status_label') {
    const statusMap: Record<string, string> = {
      open: 'Abierta',
      partial: 'Parcial',
      paid: 'Pagada',
      written_off: 'Castigada',
      active: 'Activo',
      completed: 'Completado',
      pending: 'Pendiente',
      cancelled: 'Cancelado',
    };
    return statusMap[String(value).toLowerCase()] || String(value);
  }
  if (type === 'date') {
    const d = new Date(value);
    return isNaN(d.getTime()) ? String(value) : formatDateOnlyUTC(value);
  }
  if (type !== 'currency' && type !== 'percentage' && type !== 'number') {
    return String(value);
  }
  const num = Number(value);
  if (isNaN(num)) return String(value);
  if (type === 'currency') {
    return (
      '$' +
      num.toLocaleString('es-CO', {
        minimumFractionDigits: 0,
        maximumFractionDigits: 0,
      })
    );
  }
  if (type === 'percentage') {
    return (
      num.toLocaleString('es-CO', {
        minimumFractionDigits: 1,
        maximumFractionDigits: 1,
      }) + '%'
    );
  }
  return num.toLocaleString('es-CO');
}

function toTableColumns(columns: ReportColumn[]): TableColumn[] {
  return columns.map((col) => ({
    key: col.key,
    label: col.header,
    align: col.align,
    defaultValue: '—',
    badge: col.badge,
    badgeConfig: col.badgeConfig,
    transform: col.transform
      ? col.transform
      : (value: any) => formatCellValue(value, col.type, col.key),
  }));
}

function formatStatValue(value: any, type: string): string | number {
  if (value == null || value === undefined) return 0;
  const num = Number(value);
  if (isNaN(num)) return 0;
  if (type === 'currency') {
    return '$' + num.toLocaleString('es-CO', { minimumFractionDigits: 0, maximumFractionDigits: 0 });
  }
  if (type === 'percentage') {
    return num.toLocaleString('es-CO', { minimumFractionDigits: 1, maximumFractionDigits: 1 }) + '%';
  }
  if (type === 'number') {
    return num.toLocaleString('es-CO');
  }
  return String(value);
}

/**
 * Visor genérico de reportes (LIST / SUMMARY / NESTED).
 *
 * Layout canónico (alineado con `inventory-low-stock-by-supplier`):
 *   1. `<div class="space-y-6 w-full max-w-[1600px] mx-auto py-4">` — wrapper.
 *      Con `isForbidden()` (403) el primer hijo es el aviso «Acceso restringido»
 *      y se omiten stats, banners y cuerpo, que dependen de datos (QUI-699).
 *   2. `<div class="stats-container sticky top-0 z-20 bg-background md:static md:bg-transparent">`
 *      — strip de stats pegajoso en móvil, transparente en desktop.
 *   3. Banner de warning (cobertura de costo) — sibling del stats-container,
 *      nunca dentro de él, sin padding propio.
 *   4. `<app-card shadow="none" [padding]="false" overflow="visible" customClasses="md:min-h-[400px]" [showHeader]="true">`
 *      con slot="header" (icono + título a la izquierda, controles a la derecha)
 *      y la paginación DENTRO de la card.
 *
 * El shell `<main class="shell-content">` ya impone 16/24px de padding; el
 * `:host` lo cancela para que el contenido se extienda al borde del sidebar.
 * Ver `report-viewer.component.scss`.
 */
@Component({
  selector: 'app-report-viewer',
  standalone: true,
  imports: [
    StatsComponent,
    NestedReportComponent,
    PaginationComponent,
    CardComponent,
    ResponsiveDataViewComponent,
    IconComponent,
    EmptyStateComponent,
    RouterLink,
    OptionsDropdownComponent,
    DateRangeFilterComponent,
    ExportButtonComponent,
  ],
  template: `
    <div class="space-y-6 w-full max-w-[1600px] mx-auto py-4">
      <!--
        0. Sin permiso (403): el aviso es el primer bloque visible y no se
        pintan tarjetas, avisos ni tabla que dependan de datos (QUI-699).
      -->
      @if (isForbidden()) {
        <div
          class="rounded-lg border border-border bg-surface"
          role="alert"
          data-testid="report-forbidden"
        >
          <app-empty-state
            icon="shield-off"
            iconColor="warning"
            size="sm"
            title="Acceso restringido"
            description="No tienes permisos para ver este reporte. Pide a un administrador de la tienda que te dé acceso."
            [showActionButton]="false"
          />
        </div>
      }

      <!-- 1. Stats strip (sticky on mobile) -->
      @if (!isForbidden() && !hasLoadError() && statsCards().length > 0) {
        <div class="stats-container sticky top-0 z-20 bg-background md:static md:bg-transparent">
          @for (stat of statsCards(); track stat.title) {
            <app-stats
              [title]="stat.title"
              [value]="stat.value"
              [iconName]="stat.iconName"
              [iconBgColor]="stat.iconBgColor"
              [iconColor]="stat.iconColor"
              [loading]="loading()"
            />
          }
        </div>
      }

      @if (!isForbidden() && report()?.id === 'tax-summary') {
        <aside
          class="rounded-lg border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-950"
          role="note"
          aria-label="Alcance preliminar del resumen operativo de impuestos"
          data-testid="tax-summary-preliminary-note"
        >
          <p class="font-semibold">Resumen operativo preliminar; no determina el total a pagar a la DIAN.</p>
          <p class="mt-1">
            “Neto registrado” es el impuesto registrado o recaudado menos los reembolsos; no equivale al saldo de una declaración.
            La elegibilidad de documentos recibidos, anticipos, arrastres o saldos a favor y otras jurisdicciones tributarias
            no se resuelve en este reporte.
            <a routerLink="/admin/fiscal/declarations" class="font-semibold underline underline-offset-2">
              Revisa el módulo de declaraciones fiscales.
            </a>
          </p>
        </aside>
      }

      <!--
        2. Aviso de dato parcial — sibling del stats-container, NUNCA dentro de él.
        Sin padding propio: el wrapper space-y-6 ya separa bloques; los hijos
        cargan el "respiro" para que el icono y el texto no toquen los bordes.
      -->
      @if (!isForbidden() && coverageWarning(); as warning) {
        <div
          class="rounded-lg border border-amber-200 bg-amber-50 text-xs text-amber-800 flex items-start gap-2"
          role="alert"
          data-testid="coverage-warning"
        >
          <app-icon name="alert-circle" class="shrink-0 mt-0.5 p-1"></app-icon>
          <span class="flex-1 py-2 pr-3">{{ warning }}</span>
        </div>
      }

      <!-- 3. Data card — header con icono + título a la izquierda,
              controles (date-range + export) a la derecha. -->
      <app-card shadow="none" [padding]="false" overflow="visible" [customClasses]="isForbidden() ? '' : 'md:min-h-[400px]'" [showHeader]="true">
        <div slot="header" class="results-header flex items-center justify-between gap-3 flex-wrap">
          <!-- Left: icon + heading -->
          <div class="flex items-center gap-2 min-w-0">
            <app-icon
              [name]="reportIcon()"
              [size]="20"
              class="shrink-0 text-[var(--color-primary)]"
            ></app-icon>
            <span class="results-header__title text-base md:text-lg font-bold text-[var(--color-text-primary)] leading-tight whitespace-nowrap">
              {{ report()?.title || 'Reporte' }}
              <span class="results-header__count text-xs md:text-sm text-text-secondary font-normal ml-2">
                @if (computedTotalItems() > 0) {
                  ({{ computedTotalItems() }} registros)
                }
              </span>
            </span>
          </div>

          <!-- Right: el Período vive AFUERA como control suelto del header
               (preset + calendario lado a lado); el dropdown lleva sólo los
               filtros de datos y las acciones. -->
          <div class="flex items-end gap-2 flex-wrap shrink-0">
            @if (report()?.requiresDateRange) {
              <vendix-date-range-filter
                [value]="period()"
                [calendar]="true"
                [withTime]="usesTime()"
                [calendarNote]="periodNote()"
                (valueChange)="onHeaderDateRangeChange($event)"
              ></vendix-date-range-filter>
            }
            @if (report()?.exportEndpoint) {
              <vendix-export-button
                [loading]="exportLoading()"
                (export)="exportClick.emit()"
              ></vendix-export-button>
            }
            @if (exportActions().length > 0 || filterConfigs().length > 0) {
            <app-options-dropdown
              [adaptive]="true"
              [filters]="filterConfigs()"
              [filterValues]="dropdownFilterValues()"
              [actions]="exportActions()"
              [showActions]="exportActions().length > 0"
              title="Filtros"
              [triggerLabel]="filterConfigs().length > 0 ? 'Filtros' : 'Acciones'"
              [triggerIcon]="filterConfigs().length > 0 ? 'filter' : 'plus'"
              [isLoading]="exportLoading()"
              (filterChange)="onFiltersDropdownChange($event)"
              (clearAllFilters)="onFiltersDropdownClearAll()"
              (actionClick)="onActionsDropdownClick($event)"
            ></app-options-dropdown>
            }
          </div>
        </div>

        <!-- Body: data view (list / summary / nested). -->
        <div class="p-4 space-y-3">
          @if (isForbidden()) {
            <!-- Sin permiso no hay cuerpo: el aviso vive arriba (bloque 0). -->
          } @else if (hasLoadError()) {
            <!-- La carga falló: nunca «Sin datos». Banner con «Reintentar». -->
            <div data-testid="report-load-error" role="alert">
              <app-empty-state
                mode="error"
                (retry)="retryClick.emit()"
              />
            </div>
          } @else if (report()?.type === 'nested') {
            <app-nested-report
              [data]="data()!"
              [columns]="report()!.columns"
            />
          } @else {
            <app-responsive-data-view
              [data]="paginatedData()"
              [columns]="tableColumns()"
              [cardConfig]="cardConfig()"
              [loading]="loading()"
              [actions]="rowActions()"
              [striped]="true"
              tableSize="sm"
              emptyMessage="Sin datos disponibles para este reporte"
              emptyIcon="file-bar-chart"
            />
            <!-- QUI-543: footer del preview = totales del rango completo (misma
                 fuente que la fila TOTAL del XLSX), no la suma de la página. -->
            @if (!loading() && footerTotals().length > 0) {
              <div
                class="flex flex-wrap items-center gap-x-6 gap-y-2 rounded-lg border border-border bg-surface-secondary px-4 py-3 text-sm"
                data-testid="report-preview-footer"
              >
                <span class="font-semibold text-text-primary">Totales del rango</span>
                @for (total of footerTotals(); track total.key) {
                  <span class="text-text-secondary">
                    {{ total.header }}:
                    <span class="font-semibold text-text-primary">{{ total.formatted }}</span>
                  </span>
                }
              </div>
            }
          }
        </div>

        <!-- Pagination — inside the table card, after the data view. -->
        @if (!loading() && !isForbidden() && !hasLoadError() && computedTotalItems() > 0) {
          <div class="mt-4 flex justify-center">
            <app-pagination
              [currentPage]="currentPage()"
              [totalPages]="computedTotalPages()"
              [total]="computedTotalItems()"
              [limit]="itemsPerPage()"
              infoStyle="range"
              (pageChange)="pageChange.emit($event)"
            />
          </div>
        }
      </app-card>
    </div>
  `,
  styleUrls: ['./report-viewer.component.scss'],
})
export class ReportViewerComponent {
  private readonly adapter = inject(ReportDataAdapterService);
  private readonly router = inject(Router);

  /** Carga fallida (y no es un 403, que tiene su propio aviso). */
  readonly hasLoadError = computed<boolean>(
    () => !!this.error() && !this.isForbidden() && !this.loading(),
  );

  /** «Ver nómina» y similares: una acción por fila hacia otra pantalla. */
  readonly rowActions = computed<TableAction[] | undefined>(() => {
    const rowAction = this.report()?.rowAction;
    if (!rowAction) return undefined;
    return [
      {
        label: rowAction.label,
        icon: rowAction.icon ?? 'eye',
        variant: 'ghost',
        show: (row) => row?.[rowAction.idKey] != null,
        opensDetail: true,
        action: (row) =>
          void this.router.navigate([rowAction.route], {
            queryParams: { [rowAction.queryParam]: row[rowAction.idKey] },
          }),
      },
    ];
  });

  readonly report = input<ReportDefinition | null>(null);
  readonly data = input<any[] | null>(null);
  readonly summaryData = input<Record<string, any> | null>(null);
  readonly loading = input<boolean>(false);
  readonly isForbidden = input<boolean>(false);
  /** Mensaje de la última carga fallida (store `error`); con valor se pinta el banner «Reintentar». */
  readonly error = input<string | null>(null);
  readonly currentPage = input<number>(1);
  readonly totalPages = input<number>(0);
  readonly totalItems = input<number>(0);
  readonly itemsPerPage = input<number>(10);

  readonly dateRangeChange = output<any>();
  readonly pageChange = output<number>();
  readonly exportClick = output<void>();
  readonly exportPdfClick = output<void>();
  /** «Reintentar» del banner de error de carga. */
  readonly retryClick = output<void>();
  readonly refreshClick = output<void>();
  /**
   * Filtros de datos declarados por el reporte (`ReportDefinition.dataFilters`:
   * orden, categoría...). Se resuelven en servidor vía NgRx; el padre los
   * escucha y recarga. Solo viajan las keys declaradas por el reporte actual.
   */
  readonly dataFiltersChange = output<Record<string, string | null>>();
  /** Opciones del select de categorías (las carga la página cuando el reporte las declara). */
  readonly categoryOptions = input<SelectorOption[]>([]);
  /** Opciones del select de plantas (las carga la página cuando el reporte las declara). */
  readonly plantOptions = input<SelectorOption[]>([]);
  /** Opciones del select de personal (vendedor, cobrador). */
  readonly staffOptions = input<SelectorOption[]>([]);
  /** QUI-1288 — opciones de los filtros Caja y Sesión de caja. */
  readonly cashRegisterOptions = input<SelectorOption[]>([]);
  readonly cashSessionOptions = input<SelectorOption[]>([]);
  /** `true` = la lista de personal no cargó; el filtro avisa en vez de verse vacío. */
  readonly staffOptionsFailed = input(false);
  /**
   * Filtros vigentes en el store (la página los pasa). Si el viewer nace o
   * vuelve con valores distintos a los locales (recreación, navegación),
   * se adoptan SIN re-emitir: el store ya los tiene.
   */
  readonly activeDataFilters = input<Record<string, string | null> | null>(null);
  /**
   * Muestra la acción "Actualizar" solo en consumidores que la conectan
   * (`(refreshClick)`). Evita un botón muerto en vistas que no la manejan.
   */
  readonly enableRefresh = input<boolean>(false);

  readonly exportLoading = input<boolean>(false);
  readonly dateRange = input<any>(undefined);

  /** Rango que el reporte aplica: sin hora si cuenta por días completos. */
  readonly period = computed<DateRangeFilter | undefined>(() => {
    const report = this.report();
    const range = this.dateRange() as DateRangeFilter | undefined;
    return report && range ? reportRange(report, range) : range;
  });
  readonly usesTime = computed(() => reportUsesTime(this.report()));
  readonly periodNote = computed(() => reportPeriodNote(this.report()));

  /**
   * Filtros del dropdown: SÓLO los filtros de datos que el reporte declara
   * (`dataFilters`: orden, categoría...). El período es un control suelto
   * del header, fuera del dropdown.
   * `key: 'order'` usa el preset alfabético compartido para que todas las
   * vistas con este componente ofrezcan A→Z/Z→A con la misma etiqueta.
   */
  readonly filterConfigs = computed<FilterConfig[]>(() => {
    const report = this.report();
    const configs: FilterConfig[] = [];
    for (const f of report?.dataFilters ?? []) {
      if (f.key === 'order') {
        configs.push(buildAlphabeticalOrderFilter(f.key, f.label));
      } else if (f.optionsSource === 'categories') {
        configs.push({
          key: f.key,
          label: f.label,
          type: 'select',
          placeholder: f.placeholder ?? 'Todas',
          options: this.categoryOptions(),
        });
      } else if (f.optionsSource === 'plants') {
        configs.push({
          key: f.key,
          label: f.label,
          type: 'select',
          placeholder: f.placeholder ?? 'Todas',
          options: this.plantOptions(),
        });
      } else if (f.optionsSource === 'cash_registers' || f.optionsSource === 'cash_sessions') {
        configs.push({
          key: f.key,
          label: f.label,
          type: 'select',
          placeholder: f.placeholder ?? 'Todas',
          options:
            f.optionsSource === 'cash_registers'
              ? this.cashRegisterOptions()
              : this.cashSessionOptions(),
        });
      } else if (f.optionsSource === 'staff') {
        configs.push({
          key: f.key,
          label: f.label,
          type: 'select',
          placeholder: f.placeholder ?? 'Todos',
          options: this.staffOptions(),
          helpText: this.staffOptionsFailed() ? PEOPLE_FILTER_ERROR : undefined,
        });
      }
    }
    return configs;
  });

  /** Valores actuales de los filtros de datos (orden, categoría...). */
  private readonly dataFilterValues = signal<Record<string, string | null>>({});

  readonly dropdownFilterValues = computed<FilterValues>(() => ({
    ...this.dataFilterValues(),
  }));

  /**
   * El store es la fuente de la verdad de los filtros (los recuerda por
   * reporte). Si lo vigente difiere de lo local (recreación, navegación de
   * vuelta), se adopta sin re-emitir para no recargar en bucle.
   */
  private readonly syncDataFiltersFromStore = effect(() => {
    const active = this.activeDataFilters() ?? {};
    const local = this.dataFilterValues();
    const keys = new Set([...Object.keys(active), ...Object.keys(local)]);
    let differs = false;
    for (const k of keys) {
      if ((active[k] ?? null) !== (local[k] ?? null)) {
        differs = true;
        break;
      }
    }
    if (differs) {
      this.dataFilterValues.set({ ...active });
    }
  });

  /**
   * Período del control suelto del header. El padre es el dueño del rango
   * (NgRx): se emite el cambio y el `[value]` que baja resincroniza el
   * control. La guarda evita re-emitir el eco del padre.
   */
  onHeaderDateRangeChange(range: DateRangeFilter): void {
    if (!range?.start_date || !range?.end_date) {
      return;
    }
    const current = this.period();
    if (
      current?.start_date === range.start_date &&
      current?.end_date === range.end_date &&
      current?.preset === range.preset
    ) {
      return;
    }
    this.dateRangeChange.emit(range);
  }

  onFiltersDropdownChange(values: FilterValues): void {
    // Filtros de datos del reporte (orden, categoría...): se quedan en el
    // viewer y se emiten al padre, que recarga en servidor.
    const dataKeys = (this.report()?.dataFilters ?? []).map((f) => f.key);
    if (dataKeys.length > 0) {
      const next: Record<string, string | null> = {};
      let changed = false;
      for (const k of dataKeys) {
        const raw = values[k];
        const norm =
          typeof raw === 'string' && raw ? raw : raw != null ? String(raw) : null;
        const normalized = norm || null;
        if ((this.dataFilterValues()[k] ?? null) !== normalized) changed = true;
        next[k] = normalized;
      }
      if (changed) {
        this.dataFilterValues.set(next);
        this.dataFiltersChange.emit(next);
      }
    }
  }

  onFiltersDropdownClearAll(): void {
    // El período es un control suelto del header (siempre tiene valor);
    // "limpiar" sólo resetea los filtros de datos.
    if (Object.keys(this.dataFilterValues()).length > 0) {
      // Se limpia el espejo local ANTES de emitir: si no, el input que baja
      // al dropdown seguiría mostrando la selección anterior y la restauraría.
      this.dataFilterValues.set({});
      this.dataFiltersChange.emit({});
    }
  }

  /**
   * Ícono del header de la data card. Toma `report().icon` (Lucide) y cae al
   * default `file-text` si el reporte no declara uno. Se pasa por
   * `<app-icon [name]>` que resuelve al `ICON_REGISTRY` y cae a default si
   * el nombre no existe — sin lanzar excepciones.
   */
  readonly reportIcon = computed<string>(() => {
    return this.report()?.icon || 'file-text';
  });

  /**
   * Acciones expuestas en el `<app-options-dropdown>` "Acciones" del header:
   * refrescar datos y exportar a PDF si el reporte lo soporta. El Excel tiene
   * su propio botón, siempre a la vista.
   */
  readonly exportActions = computed<DropdownAction[]>(() => {
    const actions: DropdownAction[] = [];
    if (this.enableRefresh()) {
      actions.push({
        action: 'refresh',
        label: 'Actualizar',
        icon: 'refresh-cw',
      });
    }
    if (this.report()?.pdfEndpoint) {
      actions.push({
        action: 'export-pdf',
        label: 'Exportar PDF',
        icon: 'file-text',
      });
    }
    return actions;
  });

  onActionsDropdownClick(action: string): void {
    if (action === 'refresh') {
      this.refreshClick.emit();
    } else if (action === 'export-pdf') {
      this.exportPdfClick.emit();
    }
  }

  /**
   * Texto del aviso de valuación parcial, o `null` si el informe no trae
   * cobertura o la cobertura es total. Se alimenta de `meta.cost_coverage`, el
   * mismo contrato que ya usan el panel principal y el resumen de analíticas.
   */
  readonly coverageWarning = computed<string | null>(() => {
    const coverage = this.summaryData()?.['cost_coverage'];
    if (!coverage) return null;

    const total = Number(coverage.units_total) || 0;
    const without = Number(coverage.units_without_cost) || 0;
    if (total <= 0 || without <= 0) return null;

    const pct = Math.round((Number(coverage.coverage_ratio) || 0) * 100);
    return (
      `Valuación PARCIAL: ${without.toLocaleString('es-CO')} de ` +
      `${total.toLocaleString('es-CO')} unidades no tienen costo registrado ` +
      `(cobertura ${pct} %). El valor mostrado está SUBESTIMADO hasta que se ` +
      `registre ese costo.`
    );
  });

  readonly statsCards = computed<StatCard[]>(() => {
    const report = this.report();
    const data = this.data();
    const summaryData = this.summaryData();
    if (!report || !report.stats) return [];

    const source = summaryData || {};
    const hasSourceData = Object.keys(source).length > 0;

    return report.stats.map((s) => {
      const ic = TYPE_ICONS[s.type] || TYPE_ICONS['number'];
      let value: string | number = '-';

      if (hasSourceData && source[s.key] != null) {
        value = formatStatValue(source[s.key], s.type);
      } else if (data && data.length > 0) {
        value = formatStatValue(aggregateStat(data, s), s.type);
      } else if (data) {
        // Dataset cargado pero vacío: el stat es 0, no '-'. `data`
        // undefined (cargando) conserva '-' para no mentir con un cero.
        value = formatStatValue(0, s.type);
      }

      return {
        title: s.label,
        value,
        iconName: s.icon || ic.icon,
        iconBgColor: ic.bg,
        iconColor: ic.color,
      };
    });
  });

  readonly paginatedData = computed(() => {
    const d = this.data();
    if (!d || d.length === 0) return [];
    if (this.totalItems() > d.length) {
      return d;
    }
    const start = (this.currentPage() - 1) * this.itemsPerPage();
    return d.slice(start, start + this.itemsPerPage());
  });

  readonly computedTotalItems = computed(() => {
    const d = this.data();
    return this.totalItems() || (d ? d.length : 0);
  });

  readonly computedTotalPages = computed(() => {
    const total = this.computedTotalItems();
    return total > 0 ? Math.max(1, Math.ceil(total / this.itemsPerPage())) : 1;
  });

  /**
   * QUI-543 — columnas de la tabla en pantalla: `previewColumns` del reporte
   * (subconjunto) o todas. El export no usa esto: lo arma el backend.
   */
  private readonly screenColumns = computed<ReportColumn[]>(() => {
    const report = this.report();
    return report ? this.adapter.previewColumns(report) : [];
  });

  /**
   * QUI-543 — footer del preview (solo reportes con `previewColumns`): las
   * columnas visibles con `footer`, con los totales del rango que envía el
   * backend. Los demás reportes no cambian.
   */
  readonly footerTotals = computed(() => {
    const report = this.report();
    if (!report?.previewColumns || !this.data()?.length) return [];
    return this.adapter
      .previewFooter(report, this.summaryData())
      .map((total) => ({
        ...total,
        formatted: formatCellValue(total.value, total.type, total.key),
      }));
  });

  readonly tableColumns = computed<TableColumn[]>(() => {
    const cols = this.screenColumns();
    if (cols && cols.length > 0) return toTableColumns(cols);

    // Auto-generate columns from data keys when none defined
    const d = this.data();
    if (!d || d.length === 0) return [];
    const keys = Object.keys(d[0]).filter(k => !k.startsWith('_'));
    return keys.map(k => ({ key: k, label: k.replace(/_/g, ' ').replace(/\b\w/g, c => c.toUpperCase()) }));
  });

  readonly cardConfig = computed<ItemListCardConfig>(() => {
    const cols = this.screenColumns();
    const titleCol = cols.find((c) => c.type === 'text');
    const subtitleCol = cols.find((c) => c.type === 'text' && c !== titleCol);
    const badgeCol = cols.find((c) => c.key === 'status' || c.key === 'state');
    const footerCol = cols.find((c) => c.type === 'currency');
    return {
      titleKey: titleCol?.key || cols[0]?.key || 'id',
      subtitleKey: subtitleCol?.key,
      badgeKey: badgeCol?.key,
      footerKey: footerCol?.key,
      footerLabel: footerCol?.header || '',
      footerStyle: footerCol ? 'prominent' : undefined,
      detailKeys: cols
        .filter((c) => c.type === 'number' || c.type === 'percentage')
        .slice(0, 2)
        .map((c) => ({ key: c.key, label: c.header })),
    };
  });
}
