import { Component, DestroyRef, Injector, effect, inject, signal, untracked } from '@angular/core';
import { ActivatedRoute } from '@angular/router';
import { Store } from '@ngrx/store';
import { toSignal } from '@angular/core/rxjs-interop';
import { HttpClient } from '@angular/common/http';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { ReportViewerComponent } from '../../components/report-viewer/report-viewer.component';
import { ReportsActions } from '../../state/reports.actions';
import { ReportsDataService } from '../../services/reports-data.service';
import { ToastService } from '../../../../../../shared/components/toast/toast.service';
import { DateRangeSyncService } from '../../../shared/services/date-range-sync.service';
import { getDefaultDateRange } from '../../state/reports.state';
import { StoreUserLookupService } from '../../../../../../shared/services/store-user-lookup.service';
import { environment } from '../../../../../../../environments/environment';
import type { SelectorOption } from '../../../../../../shared/components/selector/selector.component';
import { StoreSettingsFacade } from '../../../../../../core/store/store-settings/store-settings.facade';
import { formatStoreDateTime } from '../../../../../../shared/utils/date.util';

/** QUI-1288 — sesión de caja tal como la devuelve `sales/cash-session-options`. */
export interface CashSessionOptionRow {
  id: number;
  cash_register_id: number;
  register_name: string | null;
  status: string;
  opened_at: string;
  closed_at: string | null;
  opened_by_name: string | null;
}

/** «Caja 1 · #42 · 17/12/2026 08:00 · Ana» (abierta si aún no cierra). */
export function cashSessionOptionLabel(s: CashSessionOptionRow, tz: string): string {
  const parts = [
    s.register_name || 'Caja',
    `#${s.id}`,
    formatStoreDateTime(s.opened_at, tz),
  ];
  if (s.opened_by_name) parts.push(s.opened_by_name);
  if (s.status === 'open') parts.push('abierta');
  return parts.join(' · ');
}
import {
  VexiUiHost,
  VexiUiHostRegistry,
  vexiWhenReady,
} from '../../../../../../core/services/vexi-ui-host.registry';
import {
  selectSelectedReport,
  selectReportData,
  selectSummaryData,
  selectLoading,
  selectExporting,
  selectIsForbidden,
  selectCurrentPage,
  selectTotalPages,
  selectTotalItems,
  selectItemsPerPage,
  selectDateRange,
  selectDataFilters,
} from '../../state/reports.selectors';

@Component({
  selector: 'app-generic-report-page',
  standalone: true,
  imports: [ReportViewerComponent],
  template: `
    <app-report-viewer
      [report]="report() ?? null"
      [data]="data() ?? null"
      [summaryData]="summaryData() ?? null"
      [loading]="loading()"
      [isForbidden]="isForbidden()"
      [currentPage]="currentPage()"
      [totalPages]="totalPages()"
      [totalItems]="totalItems()"
      [itemsPerPage]="itemsPerPage()"
      [dateRange]="dateRange()"
      (dateRangeChange)="onDateRangeChange($event)"
      (pageChange)="onPageChange($event)"
      (exportClick)="onExport()"
      (exportPdfClick)="onExportPdf()"
      [exportLoading]="exporting()"
      [enableRefresh]="true"
      (refreshClick)="onRefresh()"
      [categoryOptions]="categoryOptions()"
      [plantOptions]="plantOptions()"
      [staffOptions]="staffOptions()"
      [staffOptionsFailed]="staffOptionsFailed()"
      [cashRegisterOptions]="cashRegisterOptions()"
      [cashSessionOptions]="cashSessionOptions()"
      [activeDataFilters]="activeDataFilters()"
      (dataFiltersChange)="onDataFiltersChange($event)"
    />
  `,
})
export class GenericReportPageComponent {
  private store = inject(Store);
  private route = inject(ActivatedRoute);
  private reportsDataService = inject(ReportsDataService);
  private toast = inject(ToastService);
  private dateRangeSync = inject(DateRangeSyncService);

  readonly report = toSignal(this.store.select(selectSelectedReport));
  readonly data = toSignal(this.store.select(selectReportData));
  readonly summaryData = toSignal(this.store.select(selectSummaryData));
  readonly loading = toSignal(this.store.select(selectLoading), { initialValue: false });
  readonly exporting = toSignal(this.store.select(selectExporting), { initialValue: false });
  readonly isForbidden = toSignal(this.store.select(selectIsForbidden), { initialValue: false });
  readonly currentPage = toSignal(this.store.select(selectCurrentPage), { initialValue: 1 });
  readonly totalPages = toSignal(this.store.select(selectTotalPages), { initialValue: 0 });
  readonly totalItems = toSignal(this.store.select(selectTotalItems), { initialValue: 0 });
  readonly itemsPerPage = toSignal(this.store.select(selectItemsPerPage), { initialValue: 10 });
  readonly dateRange = toSignal(this.store.select(selectDateRange), { initialValue: getDefaultDateRange() });

  private readonly vexiHosts = inject(VexiUiHostRegistry);
  private readonly destroyRef = inject(DestroyRef);
  private readonly http = inject(HttpClient);
  private readonly userLookup = inject(StoreUserLookupService);

  /** Opciones del filtro de categoría (solo se cargan si el reporte lo declara). */
  readonly categoryOptions = signal<SelectorOption[]>([]);
  /** Opciones del filtro de planta (solo se cargan si el reporte lo declara). */
  readonly plantOptions = signal<SelectorOption[]>([]);
  /** Opciones de personal (vendedor, cobrador); solo se cargan si el reporte las declara. */
  readonly staffOptions = signal<SelectorOption[]>([]);
  /** QUI-1288 — cajas y sesiones de caja (solo si el reporte las declara). */
  readonly cashRegisterOptions = signal<SelectorOption[]>([]);
  readonly cashSessionOptions = signal<SelectorOption[]>([]);
  /** Se resuelve solo al cargar sesiones: los demás reportes no lo necesitan. */
  private readonly injector = inject(Injector);
  /** La lista de personal no cargó: el filtro lo dice en vez de verse vacío. */
  readonly staffOptionsFailed = signal(false);
  /** Filtros vigentes en el store: el viewer los adopta al nacer o volver. */
  readonly activeDataFilters = toSignal(this.store.select(selectDataFilters), {
    initialValue: {} as Record<string, string | null>,
  });

  constructor() {
    this.vexiHosts.register(this.vexiHostAdapter);
    this.destroyRef.onDestroy(() =>
      this.vexiHosts.unregister(this.vexiHostAdapter),
    );

    const reportId = this.route.snapshot.data['reportId'];
    if (reportId) {
      this.store.dispatch(ReportsActions.selectReport({ reportId }));
    }

    effect(() => {
      const needsCategories = (this.report()?.dataFilters ?? []).some(
        (f) => f.optionsSource === 'categories',
      );
      if (needsCategories) {
        this.loadCategoryOptions();
      } else if (this.categoryOptions().length > 0) {
        this.categoryOptions.set([]);
      }

      const needsPlants = (this.report()?.dataFilters ?? []).some(
        (f) => f.optionsSource === 'plants',
      );
      if (needsPlants) {
        this.loadPlantOptions();
      } else if (this.plantOptions().length > 0) {
        this.plantOptions.set([]);
      }

      const needsStaff = (this.report()?.dataFilters ?? []).some(
        (f) => f.optionsSource === 'staff',
      );
      if (needsStaff) {
        this.loadStaffOptions();
      } else if (this.staffOptions().length > 0) {
        this.staffOptions.set([]);
      }
    });

    // QUI-1288 — las sesiones dependen del período y de la caja elegida.
    effect(() => {
      const needsCash = (this.report()?.dataFilters ?? []).some(
        (f) => f.optionsSource === 'cash_registers' || f.optionsSource === 'cash_sessions',
      );
      if (!needsCash) {
        untracked(() => {
          if (this.cashRegisterOptions().length) this.cashRegisterOptions.set([]);
          if (this.cashSessionOptions().length) this.cashSessionOptions.set([]);
        });
        return;
      }
      const range = this.dateRange() as { start_date?: string; end_date?: string } | undefined;
      const registerId = this.activeDataFilters()?.['cash_register_id'] ?? null;
      untracked(() => this.loadCashSessionOptions(range, registerId));
    });
  }

  /**
   * Todo el personal de la tienda (sin clientes), con las personas inactivas
   * porque conservan su historial.
   */
  private loadStaffOptions(): void {
    this.userLookup
      .reportPeople()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (users) => {
          this.staffOptionsFailed.set(false);
          this.staffOptions.set(users.map((u) => ({ value: String(u.id), label: u.name })));
        },
        error: () => this.staffOptionsFailed.set(true),
      });
  }

  private cashOptionsKey: string | null = null;

  private loadCashSessionOptions(
    range: { start_date?: string; end_date?: string } | undefined,
    registerId: string | null,
  ): void {
    const key = `${range?.start_date ?? ''}|${range?.end_date ?? ''}|${registerId ?? ''}`;
    if (key === this.cashOptionsKey) return;
    this.cashOptionsKey = key;
    const params: Record<string, string> = {};
    if (range?.start_date) params['date_from'] = range.start_date;
    if (range?.end_date) params['date_to'] = range.end_date;
    if (registerId) params['cash_register_id'] = registerId;
    this.http
      .get<{
        data?: {
          registers: Array<{ id: number; name: string }>;
          sessions: CashSessionOptionRow[];
        };
      }>(`${environment.apiUrl}/store/analytics/sales/cash-session-options`, { params })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) => {
          const tz = this.injector.get(StoreSettingsFacade).timezone();
          this.cashRegisterOptions.set(
            (res?.data?.registers ?? []).map((r) => ({ value: String(r.id), label: r.name })),
          );
          this.cashSessionOptions.set(
            (res?.data?.sessions ?? []).map((s) => ({
              value: String(s.id),
              label: cashSessionOptionLabel(s, tz),
            })),
          );
        },
        error: () => {
          this.cashOptionsKey = null;
          this.cashRegisterOptions.set([]);
          this.cashSessionOptions.set([]);
        },
      });
  }

  private loadPlantOptions(): void {
    this.http
      .get<{ data?: Array<{ id: number; name: string }> }>(
        `${environment.apiUrl}/store/manufacturing/plants`,
        { params: { include_inactive: 'true' } },
      )
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) => {
          this.plantOptions.set(
            (res?.data ?? []).map((p) => ({ value: String(p.id), label: p.name })),
          );
        },
        error: () => this.plantOptions.set([]),
      });
  }

  private loadCategoryOptions(): void {
    this.http
      .get<{ data?: Array<{ id: number; name: string }> }>(
        `${environment.apiUrl}/store/categories`,
        { params: { limit: '200' } as any },
      )
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) => {
          this.categoryOptions.set(
            (res?.data ?? []).map((c) => ({
              value: String(c.id),
              label: c.name,
            })),
          );
        },
        error: () => this.categoryOptions.set([]),
      });
  }

  // ── Host de Vexi (G8) ─────────────────────────────────────────────────
  //
  // Adapter over the page's own handlers (`onDateRangeChange`, `onPageChange`,
  // `onExport`, `onRefresh`). This is the screen `ui_export` dispatches
  // against: the `export` action here is the same button the person clicks.
  private readonly vexiHostAdapter: VexiUiHost = {
    vexiModuleKey: 'reports',
    readScreen: () => {
      const report = this.report();
      return {
        module_key: 'reports',
        title: report?.title ?? 'Reporte',
        visible_count: Array.isArray(this.data()) ? (this.data() as unknown[]).length : undefined,
        filters: {
          date_from: (this.dateRange() as { start_date?: string } | undefined)?.start_date,
          date_to: (this.dateRange() as { end_date?: string } | undefined)?.end_date,
        },
        page: this.currentPage(),
        limit: this.itemsPerPage(),
        total: this.totalItems(),
        total_pages: this.totalPages() || 1,
        notes: this.loading()
          ? 'El reporte todavía está cargando.'
          : this.isForbidden()
            ? 'Esta cuenta no tiene acceso a este reporte.'
            : `${report?.title ?? 'El reporte'} tiene ${this.totalItems()} fila(s) en total.`,
      };
    },
    listActions: () => [
      { id: 'export', label: 'Descargar este reporte en XLSX' },
    ],
    runAction: async (id) => {
      if (id === 'export') {
        const report = this.report();
        if (!report) {
          return {
            status: 'error' as const,
            message: 'No hay ningún reporte abierto para exportar.',
          };
        }
        this.onExport();
        return {
          status: 'ok' as const,
          message: `Disparé la descarga de "${report.title}".`,
          detail: { filename: `${report.id}.xlsx` },
        };
      }
      return {
        status: 'not_found' as const,
        message: `La pantalla de Reportes no tiene una acción "${id}".`,
      };
    },
    setFilter: async (values) => {
      const applied: string[] = [];
      const ignored: string[] = [];
      let note: string | undefined;

      if (values['date_from'] !== undefined || values['date_to'] !== undefined) {
        // Si solo llega un extremo, el otro se queda como está.
        const current = this.dateRange();
        this.onDateRangeChange({
          start_date: String(values['date_from'] ?? current.start_date),
          end_date: String(values['date_to'] ?? current.end_date),
          preset: 'custom',
        });
        applied.push('rango de fechas');
      }

      if (values['page'] !== undefined) {
        const totalPages = this.totalPages() || 1;
        let page = Math.floor(Number(values['page']));
        if (!Number.isFinite(page)) {
          ignored.push('page');
        } else {
          if (page < 1) page = 1;
          if (page > totalPages) {
            note = `Pediste la página ${page} pero solo hay ${totalPages}; te dejé en la última.`;
            page = totalPages;
          }
          this.onPageChange(page);
          applied.push(`página ${page}`);
        }
      }

      for (const key of Object.keys(values)) {
        if (!['date_from', 'date_to', 'page'].includes(key)) {
          ignored.push(key);
        }
      }

      if (!applied.length) {
        return {
          status: 'not_found' as const,
          message:
            'El reporte filtra por rango de fechas (date_from/date_to) y página con page.',
        };
      }

      return {
        status: 'ok' as const,
        message:
          `Apliqué ${applied.join(', ')} en el reporte. Se está recargando; si necesitas el conteo, léelo de la pantalla después.` +
          (note ? ` ${note}` : '') +
          (ignored.length
            ? ` No apliqué ${ignored.join(', ')} porque este reporte no lo soporta.`
            : ''),
        detail: note ? { note } : undefined,
      };
    },
    refresh: () => {
      this.onRefresh();
      return { status: 'ok' as const, message: 'Recargué el reporte.' };
    },
    whenReady: () => vexiWhenReady(() => this.loading() ?? false),
  };

  onDateRangeChange(dateRange: any): void {
    this.dateRangeSync.setDateRange(dateRange);
    this.store.dispatch(ReportsActions.setDateRange({ dateRange }));
    this.store.dispatch(ReportsActions.loadReportData());
  }

  onDataFiltersChange(filters: Record<string, string | null>): void {
    this.store.dispatch(ReportsActions.setDataFilters({ filters }));
    this.store.dispatch(ReportsActions.loadReportData());
  }

  onPageChange(page: number): void {
    this.store.dispatch(ReportsActions.setPage({ page }));
  }

  onExport(): void {
    this.store.dispatch(ReportsActions.exportReport());
  }

  onExportPdf(): void {
    this.store.dispatch(ReportsActions.exportReportPdf());
  }

  onRefresh(): void {
    if (this.staffOptionsFailed()) this.loadStaffOptions();
    const reportId = this.route.snapshot.data['reportId'];
    if (reportId) {
      this.reportsDataService.clearCache(reportId);
    } else {
      this.reportsDataService.clearCache();
    }
    this.store.dispatch(ReportsActions.loadReportData());
    this.toast.success('Datos del reporte actualizados');
  }
}
