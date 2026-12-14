import { Component, DestroyRef, inject, signal } from '@angular/core';
import { ActivatedRoute, Router } from '@angular/router';
import { toSignal, takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { switchMap } from 'rxjs/operators';
import { map } from 'rxjs';

import {
  AlertBannerComponent,
  ButtonComponent,
  CardComponent,
  ItemListCardConfig,
  ResponsiveDataViewComponent,
  TableAction,
  StatsComponent,
  TableColumn,
} from '../../../../../../shared/components/index';
import { ApiErrorService } from '../../../../../../core/services/api-error.service';
import { CurrencyFormatService } from '../../../../../../shared/pipes/currency/currency.pipe';
import { extractApiError } from '../../../../../../shared/utils/http-error.util';
import { downloadBlob } from '../../../../../../shared/utils/download-blob.util';
import {
  EXOGENOUS_BLOCKED_NOTICE,
  EXOGENOUS_DRAFT_NOTICE_FALLBACK,
  ExogenousDraftNotice,
  ExogenousReport,
  ExogenousStats,
  ExogenousSuggestedAction,
  isExogenousFormatBlocked,
} from '../../../../store/exogenous/interfaces/exogenous.interface';
import { OrgExogenousService } from './services/org-exogenous.service';
import { parseExogenousYear } from '../../../../store/exogenous/exogenous.component';
import { ExogenousPreviewComponent } from '../../../../store/exogenous/preview/exogenous-preview.component';
import { ExogenousConfigEditorComponent } from '../../../../store/exogenous/config/exogenous-config-editor.component';

interface ExogenousFormat {
  readonly code: string;
  readonly label: string;
}

/**
 * Organization-scoped exógena (información exógena DIAN) view.
 *
 * Mirrors the store exógena UX (stats + generate/validate controls + reports
 * table) but reads the shell-synced `?store_id` from the URL and fetches via
 * the org service so reports can be consolidated or scoped to a single store.
 */
@Component({
  selector: 'vendix-org-exogenous',
  standalone: true,
  imports: [
    AlertBannerComponent,
    ButtonComponent,
    CardComponent,
    ResponsiveDataViewComponent,
    StatsComponent,
    ExogenousPreviewComponent,
    ExogenousConfigEditorComponent,
  ],
  template: `
    <div class="w-full overflow-x-hidden">
      <div class="stats-container sticky top-0 z-20 bg-background md:static md:bg-transparent">
        <app-stats
          title="Total Generados"
          [value]="stats()?.total_reports ?? reports().length"
          smallText="Reportes generados"
          iconName="file-text"
          iconBgColor="bg-blue-100"
          iconColor="text-blue-500"
          [loading]="loading()"
        />
        <app-stats
          title="Pendientes"
          [value]="stats()?.by_status?.['generated'] || 0"
          smallText="Por enviar"
          iconName="clock"
          iconBgColor="bg-amber-100"
          iconColor="text-amber-500"
          [loading]="loading()"
        />
        <app-stats
          title="Enviados"
          [value]="stats()?.by_status?.['submitted'] || 0"
          smallText="Presentados a la DIAN"
          iconName="check-circle"
          iconBgColor="bg-emerald-100"
          iconColor="text-emerald-500"
          [loading]="loading()"
        />
        <app-stats
          title="Rechazados"
          [value]="stats()?.by_status?.['rejected'] || 0"
          smallText="Requieren corrección"
          iconName="x-circle"
          iconBgColor="bg-red-100"
          iconColor="text-red-500"
          [loading]="loading()"
        />
      </div>

      <app-alert-banner variant="warning" [heading]="draftNotice().label">
        {{ draftNotice().reason }}
      </app-alert-banner>

      @if (actionError(); as msg) {
        <app-alert-banner variant="danger" heading="No se pudo completar la acción">
          {{ msg }}
          @if (suggestedAction(); as action) {
            <app-button bannerActions variant="secondary" size="sm" (clicked)="goToSuggested(action)">
              {{ action.label }}
            </app-button>
          }
        </app-alert-banner>
      }

      @if (errorMessage(); as msg) {
        <app-alert-banner variant="danger" heading="No se pudo cargar la información exógena">
          {{ msg }}
        </app-alert-banner>
      }

      @if (feedback(); as msg) {
        <app-alert-banner [variant]="feedbackVariant()" heading="Validación de datos">
          {{ msg }}
        </app-alert-banner>
      }

      <app-card [responsive]="true" class="mt-3 block">
        <h2 class="text-base font-semibold text-text-primary md:text-lg">Generar Reporte</h2>
        <div class="mt-4 flex flex-col gap-4 md:flex-row md:items-end">
          <div>
            <label class="mb-1 block text-sm font-medium text-text-secondary">Año Fiscal</label>
            <input
              type="number"
              [value]="selectedYear()"
              (input)="onYearInput($event)"
              class="block w-32 rounded-md border border-border bg-background px-3 py-2 text-sm text-text-primary focus:border-primary focus:ring-primary"
            />
          </div>
          <div>
            <label class="mb-1 block text-sm font-medium text-text-secondary">Formato</label>
            <select
              [value]="selectedFormat()"
              (change)="onFormatChange($event)"
              class="block w-64 rounded-md border border-border bg-background px-3 py-2 text-sm text-text-primary focus:border-primary focus:ring-primary"
            >
              @for (format of formats; track format.code) {
                <option [value]="format.code" [disabled]="isBlocked(format.code)">
                  {{ format.code }} - {{ format.label }}{{ isBlocked(format.code) ? ' (bloqueado)' : '' }}
                </option>
              }
            </select>
          </div>
          <app-button variant="primary" [loading]="generating()" [disabled]="isBlocked(selectedFormat())" (clicked)="generate()">
            Generar
          </app-button>
          <app-button variant="secondary" [loading]="validating()" (clicked)="validate()">
            Validar Datos
          </app-button>
          <app-button variant="secondary" [loading]="downloadingAux()" (clicked)="downloadAuxiliary()">
            Descargar auxiliar por tercero (Excel)
          </app-button>
        </div>
        <p class="mt-3 text-sm text-text-secondary">
          Generar 1005, 1006, 1008 y 1009 está bloqueado (los reportes ya generados se pueden descargar): {{ blockedNotice }}
        </p>
      </app-card>

      <!-- FF2 (RF3.1): vista previa del motor nuevo desde el libro -->
      <!-- FF3 (QUI-1110): configurador por año -->
      <app-exogenous-config-editor scope="organization" [storeId]="storeId()"
        (changed)="onConfigChanged()" />

      <app-exogenous-preview scope="organization" [storeId]="storeId()" [reloadToken]="configChanges()" />

      <app-card [responsive]="true" [padding]="false" class="mt-3 block">
        <div
          class="sticky top-[99px] z-10 bg-background px-2 py-1.5 -mt-[5px] md:mt-0 md:static md:bg-transparent md:px-6 md:py-4 md:border-b md:border-border"
        >
          <div class="flex flex-col gap-2 md:flex-row md:items-center md:justify-between md:gap-4">
            <div>
              <h2 class="text-[13px] font-bold text-gray-600 tracking-wide md:text-lg md:font-semibold md:text-text-primary">
                Reportes Generados ({{ reports().length }})
              </h2>
              <p class="hidden text-sm text-text-secondary md:block">
                Reportes de información exógena del alcance fiscal seleccionado.
              </p>
            </div>
          </div>
        </div>

        <div class="px-2 pb-2 pt-3 md:p-4">
          <app-responsive-data-view
            [data]="reports()"
            [columns]="tableColumns"
            [cardConfig]="cardConfig"
            [actions]="actions"
            [loading]="loading()"
            [sortable]="true"
            emptyTitle="Sin reportes"
            emptyMessage="Sin reportes"
            emptyDescription="No hay reportes de exógena para el alcance fiscal seleccionado."
            emptyIcon="file-text"
            [showEmptyAction]="false"
          />
        </div>
      </app-card>
    </div>
  `,
})
export class OrgExogenousComponent {
  /** FF3: sube cuando el configurador guarda; la vista previa recarga sus formatos. */
  readonly configChanges = signal(0);

  onConfigChanged(): void {
    this.configChanges.update((n) => n + 1);
  }
  private readonly service = inject(OrgExogenousService);
  private readonly errors = inject(ApiErrorService);
  private readonly currencyService = inject(CurrencyFormatService);
  private readonly route = inject(ActivatedRoute);
  private readonly router = inject(Router);
  private readonly destroyRef = inject(DestroyRef);

  protected readonly storeId = toSignal(
    this.route.queryParamMap.pipe(map((params) => params.get('store_id'))),
    { initialValue: this.route.snapshot.queryParamMap.get('store_id') },
  );

  readonly loading = signal(true);
  readonly generating = signal(false);
  readonly validating = signal(false);
  readonly reports = signal<ExogenousReport[]>([]);
  readonly stats = signal<ExogenousStats | null>(null);
  readonly errorMessage = signal<string | null>(null);
  readonly actionError = signal<string | null>(null);
  readonly suggestedAction = signal<ExogenousSuggestedAction | null>(null);
  readonly downloadingAux = signal(false);
  readonly draftNotice = signal<ExogenousDraftNotice>(EXOGENOUS_DRAFT_NOTICE_FALLBACK);
  readonly blockedNotice = EXOGENOUS_BLOCKED_NOTICE;
  readonly feedback = signal<string | null>(null);
  readonly feedbackVariant = signal<'success' | 'warning'>('success');

  // C2 (Parte C) — `?year=AAAA` fija el año inicial; si falta o es inválido, año actual.
  readonly selectedYear = signal(
    parseExogenousYear(this.route.snapshot.queryParamMap.get('year')) ?? new Date().getFullYear(),
  );
  readonly selectedFormat = signal('1007');

  readonly formats: ExogenousFormat[] = [
    { code: '1001', label: 'Retenciones practicadas' },
    { code: '1005', label: 'IVA descontable y generado' },
    { code: '1006', label: 'IVA generado' },
    { code: '1007', label: 'Ingresos recibidos' },
    { code: '1008', label: 'Saldos cuentas por cobrar' },
    { code: '1009', label: 'Saldos cuentas por pagar' },
  ];

  private readonly statusLabels: Record<string, string> = {
    draft: 'Borrador',
    generating: 'Generando',
    generated: 'Generado',
    validated: 'Validado',
    submitted: 'Enviado',
    rejected: 'Rechazado',
  };

  readonly actions: TableAction[] = [
    {
      label: 'Descargar TXT',
      icon: 'download',
      variant: 'primary',
      action: (report: ExogenousReport) => this.download(report),
      // QUI-1139: an existing report always downloads, even for blocked formats.
      show: (report: ExogenousReport) =>
        ['generated', 'validated', 'submitted'].includes(report.status),
    },
    {
      label: 'Marcar enviado',
      icon: 'send',
      variant: 'success',
      action: (report: ExogenousReport) => this.submit(report),
      show: (report: ExogenousReport) =>
        ['generated', 'validated'].includes(report.status) &&
        !isExogenousFormatBlocked(report.format_code),
    },
  ];

  readonly tableColumns: TableColumn[] = [
    {
      key: 'format_code',
      label: 'Formato',
      priority: 1,
      cellClass: () => 'font-mono',
      transform: (value, row) => (row?.format_name ? `${value} - ${row.format_name}` : String(value)),
    },
    { key: 'fiscal_year', label: 'Año', sortable: true, priority: 1 },
    {
      key: 'status',
      label: 'Estado',
      align: 'center',
      priority: 1,
      badgeConfig: {
        type: 'status',
        colorMap: {
          generated: 'info',
          validated: 'success',
          submitted: 'success',
          rejected: 'danger',
          draft: 'default',
          generating: 'warning',
        },
      },
      transform: (value) => this.statusLabel(String(value || '')),
    },
    { key: 'total_records', label: 'Registros', align: 'right', sortable: true, priority: 2 },
    {
      key: 'total_amount',
      label: 'Monto Total',
      align: 'right',
      priority: 2,
      transform: (value) => this.formatCurrency(Number(value) || 0),
    },
    {
      key: 'generated_at',
      label: 'Generado',
      priority: 3,
      transform: (value) => this.formatDate(value as string | null),
    },
  ];

  readonly cardConfig: ItemListCardConfig = {
    titleKey: 'format_code',
    titleTransform: (item) => `${item.format_code}${item.format_name ? ' - ' + item.format_name : ''}`,
    subtitleTransform: (item) => `Año ${item.fiscal_year}`,
    avatarFallbackIcon: 'file-text',
    avatarShape: 'square',
    badgeKey: 'status',
    badgeConfig: { type: 'status' },
    badgeTransform: (value) => this.statusLabel(String(value || '')),
    detailKeys: [
      { key: 'total_records', label: 'Registros', icon: 'list', transform: (value) => String(value ?? 0) },
      { key: 'total_amount', label: 'Monto', icon: 'dollar-sign', transform: (value) => this.formatCurrency(Number(value) || 0) },
      { key: 'generated_at', label: 'Generado', icon: 'calendar', transform: (value) => this.formatDate(value as string | null) },
    ],
  };

  constructor() {
    this.route.queryParamMap
      .pipe(
        switchMap((params) => {
          this.loading.set(true);
          this.errorMessage.set(null);
          const storeId = params.get('store_id');
          this.loadStats();
          return this.service.getReports(storeId ? { store_id: storeId } : undefined);
        }),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe({
        next: (res) => {
          this.reports.set(res?.data ?? []);
          this.loading.set(false);
        },
        error: (err) => {
          this.errorMessage.set(
            this.errors.humanize(err, 'No se pudieron cargar los reportes de exógena.'),
          );
          this.reports.set([]);
          this.loading.set(false);
        },
      });
  }

  private scopeQuery(extra?: Record<string, any>): Record<string, any> | undefined {
    const storeId = this.storeId();
    const query = { ...(storeId ? { store_id: storeId } : {}), ...(extra ?? {}) };
    return Object.keys(query).length ? query : undefined;
  }

  private loadStats(): void {
    this.service
      .getStats(this.selectedYear(), this.scopeQuery())
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) => this.stats.set(res?.data ?? null),
        error: () => this.stats.set(null),
      });
  }

  private reloadReports(): void {
    this.loading.set(true);
    this.service
      .getReports(this.scopeQuery())
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) => {
          this.reports.set(res?.data ?? []);
          this.loading.set(false);
        },
        error: (err) => {
          this.errorMessage.set(
            this.errors.humanize(err, 'No se pudieron cargar los reportes de exógena.'),
          );
          this.loading.set(false);
        },
      });
  }

  onYearInput(event: Event): void {
    const value = Number((event.target as HTMLInputElement).value);
    if (!Number.isNaN(value) && value > 0) {
      this.selectedYear.set(value);
    }
  }

  onFormatChange(event: Event): void {
    this.selectedFormat.set((event.target as HTMLSelectElement).value);
  }

  isBlocked(code: string): boolean {
    return isExogenousFormatBlocked(code);
  }

  private fail(err: unknown, fallback: string): void {
    const info = extractApiError(err);
    this.actionError.set(info.message || fallback);
    const action = (err as any)?.error?.details?.suggested_action;
    this.suggestedAction.set(
      info.status === 409 && action?.route && action?.label ? action : null,
    );
  }

  private clearError(): void {
    this.actionError.set(null);
    this.suggestedAction.set(null);
  }

  goToSuggested(action: ExogenousSuggestedAction): void {
    this.router.navigateByUrl(action.route);
  }

  download(report: ExogenousReport): void {
    this.clearError();
    this.service
      .downloadReport(report.id, this.scopeQuery())
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) => {
          const url = res?.data?.download_url;
          if (url) {
            const legacy = res?.data?.legacy_format_notice;
            if (legacy) this.draftNotice.set(legacy);
            window.open(url, '_blank');
          } else {
            this.actionError.set('No se pudo obtener el enlace de descarga.');
          }
        },
        error: (err) => this.fail(err, 'No se pudo descargar el archivo.'),
      });
  }

  submit(report: ExogenousReport): void {
    this.clearError();
    this.service
      .submitReport(report.id, this.scopeQuery())
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          this.loadStats();
          this.reloadReports();
        },
        error: (err) => this.fail(err, 'No se pudo marcar el reporte como enviado.'),
      });
  }

  downloadAuxiliary(): void {
    this.clearError();
    this.downloadingAux.set(true);
    this.service
      .downloadAuxiliary(this.selectedYear(), this.scopeQuery())
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (blob) => {
          this.downloadingAux.set(false);
          downloadBlob(blob, `auxiliar-por-tercero-${this.selectedYear()}.xlsx`);
        },
        error: (err) => {
          this.downloadingAux.set(false);
          this.fail(err, 'No se pudo descargar el auxiliar por tercero.');
        },
      });
  }

  generate(): void {
    this.clearError();
    this.generating.set(true);
    this.feedback.set(null);
    this.service
      .generateReport(
        { fiscal_year: this.selectedYear(), format_code: this.selectedFormat() },
        this.scopeQuery(),
      )
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) => {
          this.generating.set(false);
          const notice = (res?.data as any)?.draft_notice;
          if (notice) this.draftNotice.set(notice);
          this.loadStats();
          this.reloadReports();
        },
        error: (err) => {
          this.generating.set(false);
          this.fail(err, 'No se pudo generar el reporte.');
        },
      });
  }

  validate(): void {
    this.validating.set(true);
    this.feedback.set(null);
    this.service
      .validateYear(this.selectedYear(), this.scopeQuery())
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) => {
          this.validating.set(false);
          const data = res?.data;
          if (data?.is_complete) {
            this.feedbackVariant.set('success');
            this.feedback.set('Datos completos. No se encontraron errores.');
          } else {
            this.feedbackVariant.set('warning');
            this.feedback.set(
              `Se encontraron ${data?.error_count ?? 0} errores de completitud. Revise los NITs faltantes.`,
            );
          }
        },
        error: (err) => {
          this.validating.set(false);
          this.errorMessage.set(this.errors.humanize(err, 'No se pudieron validar los datos.'));
        },
      });
  }

  statusLabel(status: string): string {
    return this.statusLabels[status] || status || '—';
  }

  formatCurrency(value: number): string {
    return this.currencyService.format(Number(value) || 0, 0);
  }

  formatDate(value: string | null): string {
    if (!value) return '—';
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return '—';
    return date.toLocaleDateString('es-CO', { day: '2-digit', month: '2-digit', year: 'numeric' });
  }
}
