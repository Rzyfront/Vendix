import { Component, DestroyRef, inject, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { FormsModule } from '@angular/forms';
import { ActivatedRoute, Router } from '@angular/router';
import { ExogenousService } from './services/exogenous.service';
import {
  EXOGENOUS_BLOCKED_NOTICE,
  EXOGENOUS_DRAFT_NOTICE_FALLBACK,
  ExogenousDownloadResult,
  ExogenousDraftNotice,
  ExogenousReport,
  ExogenousSuggestedAction,
  isExogenousFormatBlocked,
  ExogenousStats,
  ExogenousValidationResult,
} from './interfaces/exogenous.interface';
import { StatsComponent } from '../../../../shared/components/stats/stats.component';
import {
  AlertBannerComponent,
  ResponsiveDataViewComponent,
  ToastService,
  TableColumn,
  TableAction,
  ItemListCardConfig,
} from '../../../../shared/components/index';
import { CurrencyFormatService } from '../../../../shared/pipes/currency/currency.pipe';
import { extractApiError } from '../../../../shared/utils/http-error.util';
import { downloadBlob } from '../../../../shared/utils/download-blob.util';
import { ExogenousValidationPanelComponent } from './components/exogenous-validation-panel.component';
import { ExogenousPreviewComponent } from './preview/exogenous-preview.component';
import { ExogenousConfigEditorComponent } from './config/exogenous-config-editor.component';
import { panelHour } from '../../../../shared/utils/panel-reading.util';

/** C2 (Parte C): año válido de 4 dígitos o null. */
export function parseExogenousYear(raw: string | null): number | null {
  return raw && /^\d{4}$/.test(raw.trim()) ? Number(raw.trim()) : null;
}

@Component({
  selector: 'app-exogenous',
  standalone: true,
  imports: [
    FormsModule,
    AlertBannerComponent,
    StatsComponent,
    ResponsiveDataViewComponent,
    ExogenousValidationPanelComponent,
    ExogenousPreviewComponent,
    ExogenousConfigEditorComponent,
  ],
  template: `
    <div class="w-full">
      <app-alert-banner variant="warning" [heading]="draftNotice().label">
        {{ draftNotice().reason }}
      </app-alert-banner>

      @if (errorMessage(); as msg) {
        <app-alert-banner variant="danger" heading="No se pudo completar la acción">
          {{ msg }}
          @if (suggestedAction(); as action) {
            <button bannerActions type="button" (click)="goToSuggested(action)"
              class="px-3 py-1.5 bg-[var(--color-surface-secondary)] text-text-primary rounded-md text-sm font-medium">
              {{ action.label }}
            </button>
          }
        </app-alert-banner>
      }

      <!-- Stats -->
      <div class="sticky top-0 z-20 bg-background pb-2 md:static md:z-auto">
        <div class="flex gap-3 overflow-x-auto pb-2 md:grid md:grid-cols-4 md:overflow-visible">
          <app-stats title="Total Generados" [value]="stats()?.total_reports || 0" icon="file-text" color="blue"></app-stats>
          <app-stats title="Pendientes" [value]="stats()?.by_status?.['generated'] || 0" icon="clock" color="orange"></app-stats>
          <app-stats title="Enviados" [value]="stats()?.by_status?.['submitted'] || 0" icon="check-circle" color="green"></app-stats>
          <app-stats title="Rechazados" [value]="stats()?.by_status?.['rejected'] || 0" icon="x-circle" color="red"></app-stats>
        </div>
      </div>

      <!-- Generate Section -->
      <div class="bg-[var(--color-surface)] rounded-lg shadow mt-4 p-4">
        <h2 class="text-lg font-semibold text-text-primary mb-4">Generar Reporte</h2>
        <div class="flex flex-col md:flex-row gap-4 items-end">
          <div>
            <label class="block text-sm font-medium text-text-primary mb-1">Año Fiscal</label>
            <input type="number" [(ngModel)]="selectedYear" class="block w-32 rounded-md border border-border bg-[var(--color-surface)] text-text-primary shadow-sm focus:border-[var(--color-primary)] focus:ring-[var(--color-primary)] sm:text-sm px-3 py-2" />
          </div>
          <div>
            <label class="block text-sm font-medium text-text-primary mb-1">Formato</label>
            <select [(ngModel)]="selectedFormat" class="block w-64 rounded-md border border-border bg-[var(--color-surface)] text-text-primary shadow-sm focus:border-[var(--color-primary)] focus:ring-[var(--color-primary)] sm:text-sm px-3 py-2">
              <option value="1001">1001 - Retenciones practicadas</option>
              <option value="1005" disabled>1005 - IVA descontable y generado (bloqueado)</option>
              <option value="1006" disabled>1006 - IVA generado (bloqueado)</option>
              <option value="1007">1007 - Ingresos recibidos</option>
              <option value="1008" disabled>1008 - Saldos cuentas por cobrar (bloqueado)</option>
              <option value="1009" disabled>1009 - Saldos cuentas por pagar (bloqueado)</option>
              <option value="2276">Formato 2276 — Rentas de trabajo (nómina)</option>
            </select>
          </div>
          <button (click)="generate()" [disabled]="generating() || isBlocked(selectedFormat)"
            class="px-4 py-2 bg-[var(--color-primary)] text-[var(--color-text-on-primary)] rounded-md hover:opacity-90 disabled:opacity-50 text-sm font-medium">
            {{ generating() ? 'Generando...' : 'Generar' }}
          </button>
          <button (click)="validate()" [disabled]="validating()"
            class="px-4 py-2 bg-[var(--color-surface-secondary)] text-text-primary rounded-md hover:opacity-90 text-sm font-medium disabled:opacity-50">
            {{ validating() ? 'Validando...' : 'Validar Datos' }}
          </button>
          <button (click)="downloadAuxiliary()" [disabled]="downloadingAux()"
            class="px-4 py-2 bg-[var(--color-surface-secondary)] text-text-primary rounded-md hover:opacity-90 text-sm font-medium disabled:opacity-50">
            {{ downloadingAux() ? 'Descargando...' : 'Descargar auxiliar por tercero (Excel)' }}
          </button>
        </div>
        <p class="mt-3 text-sm text-text-secondary">
          Generar 1005, 1006, 1008 y 1009 está bloqueado (los reportes ya generados se pueden descargar): {{ blockedNotice }}
        </p>
      </div>

      <!-- Validation Panel -->
      <app-exogenous-validation-panel [validation]="validation()"></app-exogenous-validation-panel>

      <!-- FF2 (RF3.1): vista previa del motor nuevo desde el libro -->
      <!-- FF3 (QUI-1110): configurador por año -->
      <app-exogenous-config-editor scope="store" (changed)="onConfigChanged()" />

      <app-exogenous-preview scope="store" [reloadToken]="configChanges()" />

      <!-- Reports List -->
      <div class="bg-[var(--color-surface)] rounded-lg shadow mt-4">
        <div class="p-4 border-b border-border">
          <h2 class="text-lg font-semibold text-text-primary">Reportes Generados</h2>
        </div>
        <div class="p-2 md:p-4">
          <app-responsive-data-view
            [data]="reports()"
            [columns]="columns"
            [cardConfig]="cardConfig"
            [actions]="actions"
            emptyMessage="No hay reportes generados"
          />
        </div>
      </div>
    </div>
  `,
})
export class ExogenousComponent {
  /** FF3: sube cuando el configurador guarda; la vista previa recarga sus formatos. */
  readonly configChanges = signal(0);

  onConfigChanged(): void {
    this.configChanges.update((n) => n + 1);
  }
  private service = inject(ExogenousService);
  private currencyService = inject(CurrencyFormatService);
  private toastService = inject(ToastService);
  private destroyRef = inject(DestroyRef);
  private router = inject(Router);
  private route = inject(ActivatedRoute);

  // Pagination exception: bounded reference data — one report per formato DIAN
  // (1001-1009, 2276) por año fiscal; the backend list stays in the tens of rows.
  reports = signal<ExogenousReport[]>([]);
  stats = signal<ExogenousStats | null>(null);
  generating = signal(false);
  validating = signal(false);
  downloadingAux = signal(false);
  errorMessage = signal<string | null>(null);
  suggestedAction = signal<ExogenousSuggestedAction | null>(null);
  draftNotice = signal<ExogenousDraftNotice>(EXOGENOUS_DRAFT_NOTICE_FALLBACK);
  readonly blockedNotice = EXOGENOUS_BLOCKED_NOTICE;
  validation = signal<ExogenousValidationResult | null>(null);
  // C2 (Parte C) — `?year=AAAA` (enlace desde Operación fiscal) fija el año; si falta o es inválido, año actual.
  selectedYear = parseExogenousYear(this.route.snapshot.queryParamMap.get('year')) ?? new Date().getFullYear();
  selectedFormat = '1007';

  private readonly statusLabels: Record<string, string> = {
    draft: 'Borrador', generating: 'Generando', generated: 'Generado',
    validated: 'Validado', submitted: 'Enviado', rejected: 'Rechazado',
  };

  private readonly downloadableStatuses = ['generated', 'validated', 'submitted'];

  // ── Table / cards config ─────────────────────────────────────────
  columns: TableColumn[] = [
    {
      key: 'format_code',
      label: 'Formato',
      priority: 1,
      transform: (val: any, item: any) =>
        item?.format_name ? `${val} - ${item.format_name}` : String(val ?? '-'),
    },
    { key: 'fiscal_year', label: 'Año', priority: 1 },
    {
      key: 'status',
      label: 'Estado',
      align: 'center',
      priority: 1,
      badge: true,
      badgeConfig: {
        type: 'custom',
        colorMap: {
          draft: '#9ca3af',
          generating: '#eab308',
          generated: '#3b82f6',
          validated: '#22c55e',
          submitted: '#16a34a',
          rejected: '#ef4444',
        },
      },
      transform: (val: any) => this.statusLabels[val] || val,
    },
    { key: 'total_records', label: 'Registros', align: 'right', priority: 2 },
    {
      key: 'total_amount',
      label: 'Monto Total',
      align: 'right',
      priority: 2,
      transform: (val: any) => this.formatCurrency(val),
    },
    {
      key: 'generated_at',
      label: 'Generado',
      priority: 3,
      transform: (val: any) => (val ? new Date(val).toLocaleString(undefined, panelHour()) : '-'),
    },
  ];

  cardConfig: ItemListCardConfig = {
    titleKey: 'format_code',
    titleTransform: (item: ExogenousReport) =>
      item.format_name ? `${item.format_code} - ${item.format_name}` : item.format_code,
    subtitleKey: 'fiscal_year',
    subtitleTransform: (item: ExogenousReport) => `Año fiscal ${item.fiscal_year}`,
    badgeKey: 'status',
    badgeConfig: {
      type: 'custom',
      size: 'sm',
      colorMap: {
        draft: '#9ca3af',
        generating: '#eab308',
        generated: '#3b82f6',
        validated: '#22c55e',
        submitted: '#16a34a',
        rejected: '#ef4444',
      },
    },
    badgeTransform: (val: any) => this.statusLabels[val] || String(val),
    detailKeys: [
      { key: 'total_records', label: 'Registros', icon: 'list' },
      {
        key: 'generated_at',
        label: 'Generado',
        icon: 'calendar',
        transform: (val: any) => (val ? new Date(val).toLocaleString(undefined, panelHour()) : '-'),
      },
    ],
    footerKey: 'total_amount',
    footerLabel: 'Monto Total',
    footerStyle: 'prominent',
    footerTransform: (val: any) => this.formatCurrency(val),
  };

  actions: TableAction[] = [
    {
      label: 'Descargar TXT',
      icon: 'download',
      variant: 'primary',
      action: (report: ExogenousReport) => this.download(report),
      // QUI-1139: an existing report always downloads, even for blocked formats.
      show: (report: ExogenousReport) => this.downloadableStatuses.includes(report.status),
    },
    {
      label: 'Marcar enviado',
      icon: 'send',
      variant: 'success',
      action: (report: ExogenousReport) => this.submit(report),
      show: (report: ExogenousReport) =>
        ['generated', 'validated'].includes(report.status) && !isExogenousFormatBlocked(report.format_code),
    },
  ];

  constructor() {
    this.loadData();
  }

  loadData() {
    this.service.getReports()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((res: any) => {
        this.reports.set(res.data || []);
      });
    this.service.getStats(this.selectedYear)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((res: any) => {
        this.stats.set(res.data || null);
      });
  }

  isBlocked(code: string): boolean {
    return isExogenousFormatBlocked(code);
  }

  private fail(err: unknown, fallback: string): void {
    const info = extractApiError(err);
    this.errorMessage.set(info.message || fallback);
    const action = (err as any)?.error?.details?.suggested_action;
    this.suggestedAction.set(
      info.status === 409 && action?.route && action?.label ? action : null,
    );
  }

  private clearError(): void {
    this.errorMessage.set(null);
    this.suggestedAction.set(null);
  }

  goToSuggested(action: ExogenousSuggestedAction): void {
    this.router.navigateByUrl(action.route);
  }

  downloadAuxiliary() {
    this.clearError();
    this.downloadingAux.set(true);
    this.service.downloadAuxiliary(this.selectedYear)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (blob) => {
          this.downloadingAux.set(false);
          downloadBlob(blob, `auxiliar-por-tercero-${this.selectedYear}.xlsx`);
        },
        error: (err) => {
          this.downloadingAux.set(false);
          this.fail(err, 'No se pudo descargar el auxiliar por tercero');
        },
      });
  }

  generate() {
    this.clearError();
    this.generating.set(true);
    this.service.generateReport({ fiscal_year: this.selectedYear, format_code: this.selectedFormat })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res: any) => {
          this.generating.set(false);
          if (res?.data?.draft_notice) this.draftNotice.set(res.data.draft_notice);
          this.loadData();
        },
        error: (err) => {
          this.generating.set(false);
          this.fail(err, 'Error generando el reporte');
        },
      });
  }

  validate() {
    this.validating.set(true);
    this.service.validateYear(this.selectedYear)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res: any) => {
          this.validation.set(res.data || null);
          this.validating.set(false);
        },
        error: () => {
          this.validating.set(false);
          this.toastService.show({ variant: 'error', description: 'Error validando los datos' });
        },
      });
  }

  download(report: ExogenousReport) {
    this.service.downloadReport(report.id)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res: any) => {
          const data: ExogenousDownloadResult | null = res.data || null;
          if (data?.download_url) {
            if (data.legacy_format_notice) this.draftNotice.set(data.legacy_format_notice);
            window.open(data.download_url, '_blank');
          } else {
            this.toastService.show({ variant: 'error', description: 'No se pudo obtener el enlace de descarga' });
          }
        },
        error: () => {
          this.toastService.show({ variant: 'error', description: 'Error descargando el archivo' });
        },
      });
  }

  submit(report: ExogenousReport) {
    this.service.submitReport(report.id)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          this.toastService.show({ variant: 'success', description: 'Reporte marcado como enviado' });
          this.loadData();
        },
        error: () => {
          this.toastService.show({ variant: 'error', description: 'Error marcando el reporte como enviado' });
        },
      });
  }

  formatCurrency(value: number): string {
    return this.currencyService.format(Number(value) || 0, 0);
  }
}
