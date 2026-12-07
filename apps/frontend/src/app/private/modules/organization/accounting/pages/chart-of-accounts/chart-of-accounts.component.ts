import { Component, DestroyRef, computed, inject, signal } from '@angular/core';
import { ActivatedRoute } from '@angular/router';
import { switchMap } from 'rxjs/operators';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';

import {
  AlertBannerComponent,
  CardComponent,
  StatsComponent,
} from '../../../../../../shared/components/index';
import { ApiErrorService } from '../../../../../../core/services/api-error.service';
import {
  ChartAccountRow,
  OrgAccountingService,
} from '../../services/org-accounting.service';
import {
  PucTreeAccount,
  PucTreeComponent,
} from '../../../../store/accounting/components/shared/puc-tree.component';

@Component({
  selector: 'vendix-org-chart-of-accounts',
  standalone: true,
  imports: [AlertBannerComponent, CardComponent, PucTreeComponent, StatsComponent],
  template: `
    <div class="w-full overflow-x-hidden">
      <div class="stats-container sticky top-0 z-20 bg-background md:static md:bg-transparent">
        <app-stats
          title="Cuentas"
          [value]="rows().length"
          smallText="PUC del alcance fiscal"
          iconName="book-open"
          iconBgColor="bg-blue-100"
          iconColor="text-blue-500"
          [loading]="loading()"
        />
        <app-stats
          title="Auxiliares"
          [value]="acceptsEntriesCount()"
          smallText="Aceptan asientos"
          iconName="check-circle"
          iconBgColor="bg-emerald-100"
          iconColor="text-emerald-500"
          [loading]="loading()"
        />
        <app-stats
          title="Activas"
          [value]="activeCount()"
          smallText="Disponibles"
          iconName="activity"
          iconBgColor="bg-purple-100"
          iconColor="text-purple-500"
          [loading]="loading()"
        />
        <app-stats
          title="Tipos"
          [value]="accountTypesCount()"
          smallText="Clases contables"
          iconName="layers"
          iconBgColor="bg-amber-100"
          iconColor="text-amber-500"
          [loading]="loading()"
        />
      </div>

      @if (errorMessage(); as msg) {
        <app-alert-banner variant="danger" heading="No se pudo cargar el plan de cuentas">
          {{ msg }}
        </app-alert-banner>
      }

      <app-card [responsive]="true" [padding]="false">
        <div class="px-2 pt-1.5 md:px-6 md:pt-4 md:pb-1">
          <h2 class="text-[13px] font-bold text-gray-600 tracking-wide md:text-lg md:font-semibold md:text-text-primary">
            Plan de cuentas ({{ rows().length }})
          </h2>
          <p class="hidden text-sm text-text-secondary md:block">
            PUC fiscal real, consolidado o por tienda según el alcance seleccionado.
          </p>
        </div>

        <vendix-puc-tree
          memoryKey="puc:organization"
          [accounts]="treeRows()"
          [loading]="loading()"
          emptyDescription="No hay plan de cuentas para el alcance fiscal seleccionado."
        />
      </app-card>
    </div>
  `,
})
export class OrgChartOfAccountsComponent {
  private readonly service = inject(OrgAccountingService);
  private readonly errors = inject(ApiErrorService);
  private readonly route = inject(ActivatedRoute);
  private readonly destroyRef = inject(DestroyRef);

  readonly loading = signal(true);
  readonly rows = signal<ChartAccountRow[]>([]);
  readonly errorMessage = signal<string | null>(null);

  readonly activeCount = computed(() => this.rows().filter((row) => row.is_active !== false).length);
  readonly acceptsEntriesCount = computed(() => this.rows().filter((row) => row.accepts_entries).length);
  readonly accountTypesCount = computed(() => new Set(this.rows().map((row) => row.account_type).filter(Boolean)).size);

  /** Rows normalized for the shared PUC tree (legacy `account_*` aliases). */
  readonly treeRows = computed<PucTreeAccount[]>(() =>
    this.rows().map((row) => ({
      ...row,
      code: this.accountCode(row),
      name: this.accountName(row),
    })),
  );

  constructor() {
    this.route.queryParamMap
      .pipe(
        switchMap((params) => {
          this.loading.set(true);
          this.errorMessage.set(null);
          const storeId = params.get('store_id');
          return this.service.getChartOfAccounts({
            limit: 1000,
            with_movements: true,
            ...(storeId ? { store_id: storeId } : {}),
          });
        }),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe({
        next: (res) => {
          this.rows.set(res?.data ?? []);
          this.loading.set(false);
        },
        error: (err) => {
          this.errorMessage.set(
            this.errors.humanize(err, 'No se pudo cargar el plan de cuentas.'),
          );
          this.rows.set([]);
          this.loading.set(false);
        },
      });
  }

  accountCode(row: ChartAccountRow): string {
    return row.code || row.account_code || '—';
  }

  accountName(row: ChartAccountRow): string {
    return row.name || row.account_name || '—';
  }

  typeLabel(type: string): string {
    const labels: Record<string, string> = {
      asset: 'Activo',
      liability: 'Pasivo',
      equity: 'Patrimonio',
      income: 'Ingreso',
      revenue: 'Ingresos',
      expense: 'Gasto',
      cost: 'Costo',
    };
    return labels[type] || type || '—';
  }
}
