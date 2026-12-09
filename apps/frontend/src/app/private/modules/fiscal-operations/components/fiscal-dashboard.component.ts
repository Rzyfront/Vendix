import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  TemplateRef,
  computed,
  effect,
  inject,
  input,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import { NgTemplateOutlet } from '@angular/common';
import { Router } from '@angular/router';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import {
  AlertBannerComponent,
  ButtonComponent,
  CardComponent,
  IconComponent,
  ItemListCardConfig,
  ResponsiveDataViewComponent,
  StatsComponent,
  TableColumn,
  TooltipComponent,
} from '../../../../shared/components/index';
import { CurrencyFormatService } from '../../../../shared/pipes/currency/currency.pipe';
import { formatDateOnlyUTC } from '../../../../shared/utils/date.util';
import {
  FiscalApiScope,
  FiscalConfigChecklist,
  FiscalConfigChecklistItem,
  FiscalOverview,
} from '../interfaces/fiscal-operations.interface';
import { FiscalOperationsService } from '../services/fiscal-operations.service';
import { AuthFacade } from '../../../../core/store/auth/auth.facade';
import { FiscalPendingService } from '../../../../core/services/fiscal-pending.service';
import { pendingHeading } from '../../../../core/models/fiscal-pending.model';
import { fiscalChecklistRoute } from '../utils/fiscal-checklist-route.util';
import { FiscalPendingListComponent } from '../../../../shared/components/fiscal-pending-list/fiscal-pending-list.component';

/**
 * Operación fiscal — dashboard.
 *
 * Priority order (Rafael, 2026-12-08): first what is missing in the fiscal
 * setup (every detail the one-line banner of the home dashboard summarizes)
 * next to the upcoming obligations, both visible without scrolling on
 * desktop; then the summary stats and the operational risk. Fiscal modules
 * are visible and configurable on every plan; only emission is plan-gated
 * (nothing here is locked by plan).
 */
@Component({
  selector: 'app-fiscal-dashboard',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    AlertBannerComponent,
    ButtonComponent,
    CardComponent,
    FiscalPendingListComponent,
    IconComponent,
    NgTemplateOutlet,
    ResponsiveDataViewComponent,
    StatsComponent,
    TooltipComponent,
  ],
  template: `
    <div class="space-y-4">
      <div class="grid gap-4 lg:grid-cols-2 lg:items-start">
        <!-- ================= Configuración fiscal ================= -->
        <app-card [responsive]="true" class="min-w-0" data-testid="fiscal-setup-section">
          <div class="flex items-center gap-2">
            <h2 class="text-sm font-semibold text-text-primary md:text-base">
              Configuración fiscal
            </h2>
            <app-tooltip
              content="Piezas necesarias para facturar, declarar y contabilizar; toca un pendiente para configurarlo."
              position="bottom"
              size="sm"
            >
              <span
                class="inline-flex h-5 w-5 cursor-help items-center justify-center rounded-full text-text-secondary hover:text-text-primary"
                tabindex="0"
                role="img"
                aria-label="Más información"
              >
                <app-icon name="help-circle" [size]="15" />
              </span>
            </app-tooltip>
            @if (checklist(); as cl) {
              <span
                class="ml-auto text-sm font-semibold text-text-primary"
                data-testid="fiscal-setup-pct"
              >
                {{ cl.completion_pct }}% completo
              </span>
            }
          </div>

          @if (checklistError()) {
            <div
              class="mt-4 flex flex-col items-center gap-3 rounded-lg border border-dashed border-border p-6 text-center"
            >
              <app-icon name="alert-circle" [size]="24" class="text-error" />
              <p class="text-sm text-text-secondary">{{ checklistError() }}</p>
              <app-button variant="outline" size="sm" (clicked)="loadChecklist()">
                Reintentar
              </app-button>
            </div>
          } @else if (checklistLoading() && !checklist()) {
            <span class="sr-only" role="status">Cargando la configuración fiscal…</span>
            <div class="mt-4 space-y-3" aria-hidden="true">
              <div class="h-2 w-full animate-pulse rounded-full bg-[var(--color-surface-secondary)]"></div>
              @for (i of [1, 2, 3, 4]; track i) {
                <div
                  class="h-14 animate-pulse rounded-lg border border-border bg-[var(--color-surface-secondary)]"
                ></div>
              }
            </div>
          } @else if (checklist(); as cl) {
            <div class="mt-3 h-2 w-full overflow-hidden rounded-full bg-[var(--color-surface-secondary)]">
              <!-- The tone lives on the bar; the percentage stays in readable text color. -->
              <div
                class="h-full rounded-full transition-all"
                [class]="pctBarClass()"
                [style.width.%]="cl.completion_pct"
                data-testid="fiscal-setup-bar"
              ></div>
            </div>
            <p class="mt-2 text-xs text-text-secondary" data-testid="fiscal-setup-summary">
              {{ setupSummary() }}
            </p>

            @if (missingItems().length) {
              <!-- Everything the home-dashboard banner summarizes, in detail. -->
              <ul class="mt-3 flex flex-col gap-2" data-testid="fiscal-setup-missing">
                @for (item of missingItems(); track item.key) {
                  <li class="min-w-0">
                    <!-- Only a piece with a destination is a button (platform has some without). -->
                    @if (checklistRoute(item)) {
                      <button
                        type="button"
                        [class]="checklistItemClass(true)"
                        (click)="goToChecklistItem(item)"
                      >
                        <ng-container *ngTemplateOutlet="missingItemBody; context: { $implicit: item }" />
                        <span class="inline-flex shrink-0 items-center gap-0.5 text-[11px] font-semibold text-[var(--color-primary)]">
                          Configurar
                          <app-icon name="chevron-right" [size]="14" />
                        </span>
                      </button>
                    } @else {
                      <div [class]="checklistItemClass(false)">
                        <ng-container *ngTemplateOutlet="missingItemBody; context: { $implicit: item }" />
                      </div>
                    }
                  </li>
                }
                <ng-template #missingItemBody let-item>
                  <app-icon name="alert-circle" [size]="18" class="shrink-0 text-warning" />
                  <span class="min-w-0 flex-1">
                    <span class="block text-xs font-semibold text-text-primary">
                      <span class="sr-only">Pendiente: </span>
                      {{ item.label }}
                    </span>
                    <span class="mt-0.5 block text-[11px] leading-snug text-text-secondary">
                      {{ item.detail }}
                    </span>
                  </span>
                </ng-template>
              </ul>
            } @else {
              <div
                class="mt-3 flex items-center gap-2 rounded-lg bg-success-light px-3 py-2 text-xs text-text-primary"
                data-testid="fiscal-setup-complete"
              >
                <app-icon name="check-circle" [size]="16" class="text-success" />
                Tu configuración fiscal está completa.
              </div>
            }

            @if (doneItems().length) {
              <div class="mt-3 flex flex-wrap gap-1.5" data-testid="fiscal-setup-done">
                @for (item of doneItems(); track item.key) {
                  <button
                    type="button"
                    class="inline-flex items-center gap-1 rounded-full border border-border bg-[var(--color-surface)] px-2 py-1 text-[11px] text-text-secondary hover:border-primary"
                    [attr.aria-label]="item.label + ': completo'"
                    (click)="goToChecklistItem(item)"
                  >
                    <app-icon name="check" [size]="12" class="text-success" />
                    {{ item.label }}
                  </button>
                }
              </div>
            }

            @if (pendingItems().length) {
              <!-- F5-R16: la misma lista de pendientes del asistente (una sola
                   fuente: FiscalPendingService, lo que manda el backend). -->
              <div class="mt-5 flex flex-col gap-2" data-testid="fiscal-ops-pending">
                <h3 class="text-sm font-semibold text-text-primary">
                  {{ pendingTitle() }}
                </h3>
                <app-fiscal-pending-list [items]="pendingItems()" />
              </div>
            }
          }
        </app-card>

        <!-- ================= Próximas obligaciones ================= -->
        <app-card
          class="min-w-0"
          [responsive]="true"
          [padding]="false"
          [overflow]="'auto'"
          data-testid="fiscal-next-obligations"
        >
          <!-- Wraps on narrow phones: the counter drops whole to a second line. -->
          <div class="flex flex-wrap items-center gap-x-2 gap-y-1 px-4 py-3 md:px-6 md:py-4 md:border-b md:border-border">
            <app-icon name="calendar-clock" [size]="18" class="text-[var(--color-primary)]" />
            <h2 class="text-sm font-semibold text-text-primary md:text-base">
              Próximas obligaciones
            </h2>
            @if (overviewError() ? null : overview(); as ov) {
              <span class="ml-auto whitespace-nowrap text-xs text-text-secondary" data-testid="obligations-count">
                {{ ov.stats.upcoming || 0 }} por vencer
                @if (ov.stats.overdue) {
                  · <strong class="text-error-700">{{ ov.stats.overdue }} vencidas</strong>
                }
              </span>
            }
          </div>
          @if (overviewError()) {
            <div class="p-4">
              <app-alert-banner variant="danger" heading="Resumen fiscal">
                {{ overviewError() }}
              </app-alert-banner>
              <div class="mt-3 flex justify-center">
                <app-button variant="outline" size="sm" (clicked)="loadOverview()">
                  Reintentar
                </app-button>
              </div>
            </div>
          } @else {
            <div class="px-2 pb-2 pt-3 md:p-4">
              <app-responsive-data-view
                [data]="overview()?.next_obligations || []"
                [columns]="dashboardObligationColumns()"
                [cardConfig]="obligationCardConfig"
                [loading]="overviewLoading()"
                emptyTitle="Sin obligaciones próximas"
                emptyDescription="Cuando se acerque una fecha para declarar o pagar, aparecerá aquí."
                emptyIcon="calendar-clock"
                [showEmptyAction]="false"
              />
            </div>
          }
        </app-card>
      </div>

      <!-- ================= Resumen fiscal ================= -->
      <div class="stats-container">
        <app-stats
          title="Próximos vencimientos"
          [value]="stat(overview()?.stats?.upcoming)"
          smallText="obligaciones por vencer"
          iconName="calendar-clock"
          iconBgColor="bg-blue-100"
          iconColor="text-blue-500"
          [loading]="overviewLoading()"
        />
        <app-stats
          title="Pendientes críticos"
          [value]="stat(overview()?.stats?.overdue)"
          smallText="vencidas"
          iconName="alert-triangle"
          iconBgColor="bg-red-100"
          iconColor="text-red-500"
          [loading]="overviewLoading()"
        />
        <app-stats
          title="Declaraciones listas"
          [value]="stat(overview()?.stats?.declarations_ready)"
          smallText="listas para revisar"
          iconName="file-check"
          iconBgColor="bg-emerald-100"
          iconColor="text-emerald-500"
          [loading]="overviewLoading()"
        />
        <app-stats
          title="Estimado a pagar"
          [value]="statMoney(overview()?.stats?.estimated_amount)"
          smallText="según obligaciones"
          iconName="dollar-sign"
          iconBgColor="bg-purple-100"
          iconColor="text-purple-500"
          [loading]="overviewLoading()"
        />
      </div>

      <!-- ================= Riesgo operativo ================= -->
      <app-card [responsive]="true" data-testid="fiscal-operational-risk">
        <h2 class="text-sm font-semibold text-text-primary">Riesgo operativo</h2>
        @if (overviewLoading() && !overview()) {
          <span class="sr-only" role="status">Cargando el riesgo operativo…</span>
          <div
            class="mt-4 grid gap-3 sm:grid-cols-3"
            aria-hidden="true"
            data-testid="fiscal-operational-risk-loading"
          >
            @for (i of [1, 2, 3]; track i) {
              <div class="h-5 animate-pulse rounded bg-[var(--color-surface-secondary)]"></div>
            }
          </div>
        } @else {
          <div class="mt-4 grid gap-3 text-sm sm:grid-cols-3">
            <div class="flex items-center justify-between gap-3">
              <span class="text-text-secondary">Documentos rechazados</span>
              <strong class="text-error-700">{{ stat(overview()?.stats?.rejected_documents) }}</strong>
            </div>
            <div class="flex items-center justify-between gap-3">
              <span class="text-text-secondary">Cierres abiertos</span>
              <strong class="text-warning-700">{{ stat(overview()?.stats?.open_close_sessions) }}</strong>
            </div>
            <div class="flex items-center justify-between gap-3">
              <span class="text-text-secondary">Valor final aprobado</span>
              <strong class="text-text-primary">{{ statMoney(overview()?.stats?.final_amount) }}</strong>
            </div>
          </div>
        }
      </app-card>
    </div>

    <!--
      Half-width card: type on top, period and entity stacked below. Both
      wrap (no truncate): in an auto-layout table nowrap text widens the
      column instead of cutting it, and a cut entity could not be read.
    -->
    <ng-template #obligationCell let-item>
      <div class="min-w-0" data-testid="obligation-cell">
        <span class="block whitespace-normal break-words font-medium text-text-primary" data-testid="obligation-type">
          {{ typeLabel(item.type) }}
        </span>
        <span class="block whitespace-normal break-words text-xs text-text-secondary" data-testid="obligation-meta">
          {{ obligationPeriodLabel(item) }} · {{ entityLabel(item) }}
        </span>
      </div>
    </ng-template>
  `,
})
export class FiscalDashboardComponent {
  private readonly service = inject(FiscalOperationsService);
  private readonly router = inject(Router);
  private readonly authFacade = inject(AuthFacade);
  private readonly destroyRef = inject(DestroyRef);
  private readonly currency = inject(CurrencyFormatService);
  private readonly pending = inject(FiscalPendingService);

  /** F5-R16: pendientes de emisión del backend (tienda u organización). */
  readonly pendingItems = this.pending.items;
  /** Fix P3-1: el encabezado alarmante solo cuando algo bloquea la emisión. */
  readonly pendingTitle = computed(() => pendingHeading(this.pendingItems()));

  readonly scope = input.required<FiscalApiScope>();
  /** El padre lo incrementa cuando el usuario pide "refrescar" desde el header. */
  readonly reloadToken = input(0);

  readonly checklist = signal<FiscalConfigChecklist | null>(null);
  readonly checklistLoading = signal(false);
  readonly checklistError = signal<string | null>(null);

  readonly overview = signal<FiscalOverview | null>(null);
  readonly overviewLoading = signal(false);
  readonly overviewError = signal<string | null>(null);

  /** Missing pieces first, with their full detail. */
  readonly missingItems = computed<FiscalConfigChecklistItem[]>(
    () => this.checklist()?.items.filter((item) => !item.complete) ?? [],
  );
  readonly doneItems = computed<FiscalConfigChecklistItem[]>(
    () => this.checklist()?.items.filter((item) => item.complete) ?? [],
  );
  readonly setupSummary = computed(() => {
    const total = this.checklist()?.items.length ?? 0;
    const missing = this.missingItems().length;
    if (!missing) return `${total} de ${total} piezas listas.`;
    return `${total - missing} de ${total} piezas listas · ${
      missing === 1 ? 'falta 1' : `faltan ${missing}`
    }.`;
  });

  // --- ResponsiveDataView: próximas obligaciones ----

  private readonly statusBadge = {
    type: 'custom' as const,
    size: 'sm' as const,
    colorFn: (value: unknown) => this.statusColor(String(value ?? '')),
  };

  private readonly obligationCell = viewChild<TemplateRef<unknown>>('obligationCell');

  /**
   * Three columns so the table fits the half-width card (lg+): period and
   * entity are stacked under the type. Phones get the card list.
   */
  readonly dashboardObligationColumns = computed<TableColumn[]>(() => [
    {
      key: 'type',
      label: 'Obligación',
      priority: 1,
      template: this.obligationCell(),
      transform: (_v, r) => `${this.typeLabel(r.type)} · ${this.obligationPeriodLabel(r)} · ${this.entityLabel(r)}`,
    },
    { key: 'due_date', label: 'Vence', priority: 1, transform: (v) => this.formatDate(v) },
    { key: 'status', label: 'Estado', align: 'center', priority: 1, badgeConfig: this.statusBadge, transform: (v) => this.obligationStatusLabel(String(v ?? '')) },
  ]);

  readonly obligationCardConfig: ItemListCardConfig = {
    titleKey: 'type',
    titleTransform: (i) => this.typeLabel(i.type),
    subtitleTransform: (i) => this.obligationPeriodLabel(i),
    avatarFallbackIcon: 'calendar-days',
    avatarShape: 'square',
    badgeKey: 'status',
    badgeConfig: this.statusBadge,
    badgeTransform: (v) => this.obligationStatusLabel(String(v ?? '')),
    detailKeys: [
      { key: 'accounting_entity', label: 'Entidad', icon: 'building-2', transform: (_v, i) => this.entityLabel(i) },
      { key: 'due_date', label: 'Vence', icon: 'calendar-clock', transform: (v) => this.formatDate(v) },
    ],
    footerKey: 'final_amount',
    footerLabel: 'Monto',
    footerStyle: 'prominent',
    footerTransform: (_v, i) => this.money(i.final_amount || i.estimated_amount),
  };

  constructor() {
    this.currency.loadCurrency();

    effect(() => {
      this.scope();
      this.reloadToken();
      untracked(() => {
        this.loadChecklist();
        this.loadOverview();
      });
    });
  }

  // ---------------------------------------------------------------------------
  // Carga de datos
  // ---------------------------------------------------------------------------

  loadChecklist(): void {
    this.checklistLoading.set(true);
    this.checklistError.set(null);
    this.service
      .getConfigChecklist(this.scope())
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (response) => {
          this.checklist.set(response.data);
          if (this.scope() !== 'platform') {
            this.pending.setFromChecklist(response.data?.emission_pending);
          }
          this.checklistLoading.set(false);
        },
        error: () => {
          this.checklistError.set(
            'No se pudo cargar la configuración fiscal.',
          );
          this.checklistLoading.set(false);
        },
      });
  }

  loadOverview(): void {
    this.overviewLoading.set(true);
    this.overviewError.set(null);
    this.service
      .getOverview(this.scope())
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (response) => {
          this.overview.set(response.data);
          this.overviewLoading.set(false);
        },
        error: () => {
          this.overviewError.set('No se pudo cargar el resumen fiscal.');
          this.overviewLoading.set(false);
        },
      });
  }

  // ---------------------------------------------------------------------------
  // Navegación — cada pieza de configuración lleva a su módulo
  // ---------------------------------------------------------------------------

  /** link_hint semántico del backend → ruta real (null = sin destino navegable). */
  checklistRoute(item: FiscalConfigChecklistItem): string | null {
    const isPlatform = this.scope() === 'platform';
    if (isPlatform) {
      // La plataforma no tiene wizard (siempre opera) ni módulos de
      // tienda (ventas, nómina, retenciones con UVT). El centro fiscal
      // de plataforma reusa el módulo de facturación SaaS para DIAN +
      // resoluciones; lo demás queda en Contabilidad + identidad.
      const map: Record<string, string | null> = {
        'settings/fiscal': '/super-admin/fiscal/identity',
        'fiscal/dian': '/super-admin/fiscal/invoicing/dian-config',
        'accounting/chart-of-accounts':
          '/super-admin/fiscal/accounting/chart-of-accounts',
        'accounting/periods': null,
        taxes: null,
        'accounting/mappings':
          '/super-admin/fiscal/accounting/account-mappings',
        'fiscal/withholding': null,
        'invoicing/resolutions':
          '/super-admin/fiscal/invoicing/resolutions',
        'fiscal/uvt': null,
        'payroll/settings': null,
      };
      return map[item.link_hint] ?? null;
    }
    // Organización con fiscal_scope=STORE: no hay asistente único; la DIAN se
    // gestiona por tienda en la vista por tienda de la organización.
    const scope = this.scope() === 'store' ? 'store' : 'organization';
    return fiscalChecklistRoute(item.link_hint, {
      scope,
      orgDefersToStores:
        scope === 'organization' && this.authFacade.fiscalScope() === 'STORE',
    });
  }

  goToChecklistItem(item: FiscalConfigChecklistItem): void {
    const route = this.checklistRoute(item);
    if (route) this.router.navigateByUrl(route);
  }

  // ---------------------------------------------------------------------------
  // Presentación
  // ---------------------------------------------------------------------------

  pctBarClass(): string {
    const pct = this.checklist()?.completion_pct ?? 0;
    if (pct >= 100) return 'bg-success';
    if (pct >= 60) return 'bg-warning';
    return 'bg-error';
  }

  /** A missing piece: warning tone; only the navigable ones look clickable. */
  checklistItemClass(navigable: boolean): string {
    const base =
      'flex w-full items-center gap-2.5 rounded-lg border border-warning bg-warning-light p-3 text-left transition-colors';
    return navigable ? `${base} cursor-pointer hover:border-primary` : base;
  }

  // ---------------------------------------------------------------------------
  // Helpers de próximas obligaciones (mismos formatos que el módulo)
  // ---------------------------------------------------------------------------

  /** An overview figure; «—» when the overview failed, so an unknown is never read as 0. */
  stat(value?: number | null): string | number {
    return this.overviewError() ? '—' : value || 0;
  }

  /** Same as `stat` for amounts. */
  statMoney(value?: string | number | null): string {
    return this.overviewError() ? '—' : this.money(value);
  }

  money(value?: string | number | null): string {
    const amount = Number(value ?? 0);
    return this.currency.format(Number.isFinite(amount) ? amount : 0);
  }

  formatDate(value?: string | null): string {
    return value ? formatDateOnlyUTC(value) : '-';
  }

  obligationPeriodLabel(item: {
    period_year: number;
    period_month?: number | null;
    period_quarter?: number | null;
  }): string {
    if (item.period_month)
      return `${item.period_year}-${String(item.period_month).padStart(2, '0')}`;
    if (item.period_quarter)
      return `${item.period_year} T${item.period_quarter}`;
    return String(item.period_year);
  }

  entityLabel(item: {
    accounting_entity?: {
      legal_name?: string | null;
      business_name?: string | null;
      tax_id?: string | null;
    } | null;
    store?: { name?: string | null } | null;
  }): string {
    const entity = item.accounting_entity;
    const name = entity?.business_name || entity?.legal_name || entity?.tax_id;
    if (name && item.store?.name) return `${name} · ${item.store.name}`;
    return name || item.store?.name || 'Entidad fiscal';
  }

  typeLabel(type: string): string {
    const labels: Record<string, string> = {
      vat_return: 'IVA',
      withholding_return: 'Retención en la fuente',
      reteiva_return: 'ReteIVA',
      reteica_return: 'ReteICA',
      ica_return: 'ICA',
      exogenous_report: 'Información exógena',
      income_tax_precierre: 'Pre-cierre renta',
      electronic_invoice_review: 'Revisión factura electrónica',
      support_document_review: 'Documento soporte',
      payroll_electronic_review: 'Nómina electrónica',
      bank_reconciliation: 'Conciliación bancaria',
      inventory_valuation: 'Valoración inventario',
      monthly_close: 'Cierre mensual',
      annual_close: 'Cierre anual',
    };
    return labels[type] || type;
  }

  obligationStatusLabel(status: string): string {
    const labels: Record<string, string> = {
      pending: 'Pendiente',
      in_progress: 'En progreso',
      blocked: 'Bloqueada',
      ready: 'Lista',
      approved: 'Aprobada',
      submitted: 'Presentada',
      accepted: 'Aceptada',
      rejected: 'Rechazada',
      paid: 'Pagada',
      overdue: 'Vencida',
    };
    return labels[status] || status;
  }

  statusColor(status: string): string {
    const s = status.toLowerCase();
    if (
      ['accepted', 'approved', 'paid', 'passed', 'active', 'ready'].includes(s)
    ) {
      return '#16a34a';
    }
    if (['rejected', 'overdue', 'failed', 'blocked'].includes(s)) {
      return '#dc2626';
    }
    if (['warning', 'needs_review', 'submitted', 'checking'].includes(s)) {
      return '#d97706';
    }
    return '#6b7280';
  }
}
