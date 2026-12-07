import { Component, DestroyRef, OnInit, computed, inject, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { FormControl, FormGroup } from '@angular/forms';
import { HttpResponse } from '@angular/common/http';
import {
  CardComponent,
  DropdownAction,
  EmptyStateComponent,
  InputComponent,
  ItemListCardConfig,
  OptionsDropdownComponent,
  ResponsiveDataViewComponent,
  StatsComponent,
  TableColumn,
  ToastService,
  ToggleComponent,
} from '../../../../shared/components/index';
import { CurrencyFormatService } from '../../../../shared/pipes/currency/currency.pipe';
import { formatDateOnlyUTC } from '../../../../shared/utils/date.util';
import { PayrollSettlementAuditApiService } from './services/payroll-settlement-audit-api.service';
import {
  SettlementDifferenceRow,
  SettlementDifferencesQuery,
  SettlementDifferencesReport,
} from './interfaces/settlement-differences.interface';

/**
 * QUI-1126 · Read-only report of the differences in final settlements: what
 * was paid, what should have been paid with the four verified defects
 * corrected, and the difference. Only the Vendix team (super admin) sees it,
 * to review it with its accountant before any change to the calculation.
 */
@Component({
  selector: 'app-payroll-settlement-audit',
  standalone: true,
  imports: [
    CardComponent,
    EmptyStateComponent,
    InputComponent,
    OptionsDropdownComponent,
    ResponsiveDataViewComponent,
    StatsComponent,
    ToggleComponent,
  ],
  template: `
    <div class="flex flex-col gap-6">
      <div class="stats-container">
        <app-stats
          title="Liquidaciones revisadas"
          [value]="summary().settlements"
          [smallText]="summary().employees + ' empleados'"
          iconName="users"
          [loading]="isLoading()"
        ></app-stats>
        <app-stats
          title="A favor de empleados"
          [value]="money(summary().owed_total)"
          [smallText]="summary().owed_count + ' liquidaciones'"
          iconName="trending-up"
          iconBgColor="bg-amber-100"
          iconColor="text-amber-600"
          [loading]="isLoading()"
        ></app-stats>
        <app-stats
          title="Pagado de más"
          [value]="money(summary().overpaid_total)"
          [smallText]="summary().overpaid_count + ' liquidaciones'"
          iconName="trending-down"
          iconBgColor="bg-blue-100"
          iconColor="text-blue-600"
          [loading]="isLoading()"
        ></app-stats>
        <app-stats
          title="Diferencia neta"
          [value]="money(summary().net_difference)"
          [smallText]="'Pagado ' + money(summary().paid_total)"
          iconName="calculator"
          [loading]="isLoading()"
        ></app-stats>
      </div>

      <app-card [padding]="false" overflow="visible">
        <div class="p-2 md:px-6 md:py-4 border-b border-[var(--color-border)] flex flex-col gap-4">
          <div class="flex flex-col sm:flex-row gap-4 items-start sm:items-center justify-between">
            <div class="flex-1 min-w-0">
              <h3 class="text-lg font-semibold text-text-primary">
                Diferencias en liquidaciones definitivas
              </h3>
              <p class="hidden sm:block text-xs text-text-secondary mt-0.5">
                Solo lectura. Qué se pagó, qué correspondía con los cuatro defectos corregidos y la diferencia. No cambia ningún dato.
              </p>
            </div>
            <app-options-dropdown
              [actions]="dropdownActions"
              [isLoading]="isLoading() || isExporting()"
              (actionClick)="onActionClick($event)"
            ></app-options-dropdown>
          </div>
          <div class="grid grid-cols-1 md:grid-cols-12 gap-3 items-end">
            <div class="md:col-span-3">
              <app-input label="Retiro desde" type="date" size="sm" [control]="filters.controls.from" />
            </div>
            <div class="md:col-span-3">
              <app-input label="Retiro hasta" type="date" size="sm" [control]="filters.controls.to" />
            </div>
            <div class="md:col-span-6">
              <app-toggle
                label="Incluir liquidaciones sin aprobar"
                [checked]="includePending()"
                (changed)="onIncludePendingChange($event)"
              ></app-toggle>
            </div>
          </div>
          @if (summary().truncated) {
            <p class="text-xs text-text-secondary">
              El reporte muestra las primeras 10.000 liquidaciones. Acota las fechas para ver el resto.
            </p>
          }
        </div>

        <div class="relative min-h-[300px] p-2 md:p-4">
          @if (isLoading()) {
            <div class="absolute inset-0 bg-[color-mix(in_srgb,var(--color-surface)_50%,transparent)] z-10 flex items-center justify-center">
              <div class="animate-spin rounded-full h-8 w-8 border-b-2 border-primary"></div>
            </div>
          }

          @if (!isLoading() && rows().length === 0) {
            <div class="p-8 flex justify-center w-full">
              <app-empty-state
                icon="file-text"
                title="Sin liquidaciones"
                description="No hay liquidaciones definitivas para los filtros elegidos."
              ></app-empty-state>
            </div>
          }

          @if (rows().length > 0) {
            <app-responsive-data-view
              [columns]="tableColumns"
              [data]="rows()"
              [cardConfig]="cardConfig"
              [loading]="isLoading()"
            ></app-responsive-data-view>
          }
        </div>
      </app-card>
    </div>
  `,
})
export class PayrollSettlementAuditComponent implements OnInit {
  private readonly destroyRef = inject(DestroyRef);
  private readonly api = inject(PayrollSettlementAuditApiService);
  private readonly toast = inject(ToastService);
  private readonly currency = inject(CurrencyFormatService);

  readonly report = signal<SettlementDifferencesReport | null>(null);
  readonly isLoading = signal(false);
  readonly isExporting = signal(false);
  readonly includePending = signal(false);

  readonly rows = computed(() => this.report()?.rows ?? []);
  readonly summary = computed(
    () =>
      this.report()?.summary ?? {
        settlements: 0,
        employees: 0,
        with_difference: 0,
        owed_count: 0,
        owed_total: 0,
        overpaid_count: 0,
        overpaid_total: 0,
        paid_total: 0,
        expected_total: 0,
        net_difference: 0,
        truncated: false,
      },
  );

  readonly filters = new FormGroup({
    from: new FormControl('', { nonNullable: true }),
    to: new FormControl('', { nonNullable: true }),
  });

  readonly dropdownActions: DropdownAction[] = [
    { label: 'Consultar', icon: 'refresh-cw', action: 'refresh', variant: 'primary' },
    { label: 'Descargar Excel', icon: 'file-spreadsheet', action: 'xlsx' },
    { label: 'Descargar PDF', icon: 'file-text', action: 'pdf' },
  ];

  readonly tableColumns: TableColumn[] = [
    { key: 'organization_name', label: 'Organización', priority: 1 },
    { key: 'employee_name', label: 'Empleado', priority: 1 },
    { key: 'settlement_number', label: 'Liquidación', priority: 2 },
    {
      key: 'termination_date',
      label: 'Retiro',
      priority: 2,
      transform: (value: string) => formatDateOnlyUTC(value),
    },
    {
      key: 'paid',
      label: 'Pagado',
      align: 'right',
      priority: 2,
      transform: (_: unknown, row: SettlementDifferenceRow) => this.money(row.paid.total),
    },
    {
      key: 'expected',
      label: 'Correspondía',
      align: 'right',
      priority: 2,
      transform: (_: unknown, row: SettlementDifferenceRow) => this.money(row.expected.total),
    },
    {
      key: 'difference',
      label: 'Diferencia',
      align: 'right',
      priority: 1,
      transform: (_: unknown, row: SettlementDifferenceRow) => this.money(row.difference.total),
    },
    {
      key: 'direction_label',
      label: 'Resultado',
      priority: 1,
      badge: true,
      badgeConfig: {
        type: 'custom',
        colorMap: {
          'A favor del empleado': '#f59e0b',
          'Pagado de más': '#3b82f6',
          'Sin diferencia': '#22c55e',
        },
        size: 'sm',
      },
    },
    {
      key: 'defects_label',
      label: 'Causa',
      priority: 3,
      transform: (value: string) => value || '—',
    },
  ];

  readonly cardConfig: ItemListCardConfig = {
    titleKey: 'employee_name',
    subtitleKey: 'organization_name',
    badgeKey: 'direction_label',
    detailKeys: [
      { key: 'settlement_number', label: 'Liquidación' },
      {
        key: 'difference',
        label: 'Diferencia',
        transform: (value: SettlementDifferenceRow['difference']) => this.money(value?.total),
      },
      { key: 'defects_label', label: 'Causa' },
    ],
  };

  ngOnInit(): void {
    this.load();
  }

  money(value: number | null | undefined): string {
    return this.currency.format(value ?? 0, 0);
  }

  onIncludePendingChange(value: boolean): void {
    this.includePending.set(value);
    this.load();
  }

  onActionClick(action: string): void {
    if (action === 'refresh') this.load();
    if (action === 'xlsx' || action === 'pdf') this.download(action);
  }

  private query(): SettlementDifferencesQuery {
    const { from, to } = this.filters.getRawValue();
    return {
      date_from: from || undefined,
      date_to: to || undefined,
      include_pending: this.includePending(),
    };
  }

  private load(): void {
    this.isLoading.set(true);
    this.api
      .getDifferences(this.query())
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (response) => {
          this.report.set(response.data);
          this.isLoading.set(false);
        },
        error: () => {
          this.isLoading.set(false);
          this.toast.error('No se pudo cargar el reporte de diferencias.');
        },
      });
  }

  private download(format: 'xlsx' | 'pdf'): void {
    this.isExporting.set(true);
    this.api
      .exportFile(this.query(), format)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (response) => {
          this.saveBlob(response, format);
          this.isExporting.set(false);
        },
        error: () => {
          this.isExporting.set(false);
          this.toast.error('No se pudo descargar el archivo.');
        },
      });
  }

  private saveBlob(response: HttpResponse<Blob>, format: 'xlsx' | 'pdf'): void {
    if (!response.body) return;
    const disposition = response.headers.get('Content-Disposition') ?? '';
    const match = /filename="?([^"]+)"?/.exec(disposition);
    const filename = match?.[1] ?? `diferencias_liquidaciones.${format}`;
    const url = URL.createObjectURL(response.body);
    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    link.click();
    URL.revokeObjectURL(url);
  }
}
