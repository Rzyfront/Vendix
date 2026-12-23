import { Component, DestroyRef, computed, effect, inject, signal, untracked } from '@angular/core';
import { ActivatedRoute, RouterLink } from '@angular/router';
import { of } from 'rxjs';
import { catchError, switchMap } from 'rxjs/operators';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';

import {
  AlertBannerComponent,
  CardComponent,
  EmptyStateComponent,
  IconComponent,
  StatsComponent,
} from '../../../../../../shared/components/index';
import { ApiErrorService } from '../../../../../../core/services/api-error.service';
import {
  AccountMappingRow,
  OrgAccountingService,
} from '../../services/org-accounting.service';
import {
  MAPPING_GROUP_DEFINITIONS,
  MappingGroupDefinition,
  mappingGroupFor,
} from '../../../../store/accounting/components/shared/mapping-groups';
import {
  MappingCriteria,
  countsAsProblem,
  followsLineText,
  hasMappingCriteria,
  mappingMatches,
  mappingPlanName,
  mappingRowState,
  mappingRowTone,
  mappingStatusLine,
  MappingStatusLine,
  readSessionFilters,
  writeSessionFilters,
} from '../../../../store/accounting/components/shared/accounting-finder';
import { MappingFinderBarComponent } from '../../../../store/accounting/components/shared/mapping-finder-bar.component';

interface OrgMappingGroup extends MappingGroupDefinition {
  rows: AccountMappingRow[];
  total: number;
  problems: number;
}

const CRITERIA_MEMORY_KEY = 'mappings:organization';

/**
 * Organization view of the account mappings (read-only): concepts grouped by
 * flow, with search, filters and every row whose account is missing, inactive
 * or a grouping account flagged up front.
 */
@Component({
  selector: 'vendix-org-account-mappings',
  standalone: true,
  imports: [
    AlertBannerComponent,
    CardComponent,
    EmptyStateComponent,
    IconComponent,
    MappingFinderBarComponent,
    RouterLink,
    StatsComponent,
  ],
  template: `
    <div class="w-full overflow-x-hidden">
      <div class="stats-container sticky top-0 z-20 bg-background md:static md:bg-transparent">
        <app-stats
          title="Mapeos"
          [value]="rows().length"
          smallText="Eventos contables"
          iconName="link"
          iconBgColor="bg-blue-100"
          iconColor="text-blue-500"
          [loading]="loading()"
        />
        <app-stats
          title="Configurados"
          [value]="configuredCount()"
          smallText="Con cuenta asociada"
          iconName="check-circle"
          iconBgColor="bg-emerald-100"
          iconColor="text-emerald-500"
          [loading]="loading()"
        />
        <app-stats
          title="Personalizados"
          [value]="customCount()"
          smallText="Org o tienda"
          iconName="settings"
          iconBgColor="bg-purple-100"
          iconColor="text-purple-500"
          [loading]="loading()"
        />
        <app-stats
          title="Por defecto"
          [value]="defaultCount()"
          smallText="Plantilla PUC"
          iconName="database"
          iconBgColor="bg-amber-100"
          iconColor="text-amber-500"
          [loading]="loading()"
        />
      </div>

      @if (errorMessage(); as msg) {
        <app-alert-banner variant="danger" heading="No se pudo cargar el mapeo de cuentas">
          {{ msg }}
        </app-alert-banner>
      }

      @if (invalidCount() + unassignedCount() > 0) {
        <app-alert-banner variant="info" heading="Estas cuentas se corrigen en el asistente fiscal">
          Esta pantalla solo muestra los mapeos. Para cambiar una cuenta, ve al
          paso «Mapeos contables» del
          <a routerLink="/admin/fiscal/wizard" class="font-medium underline">asistente de configuración fiscal</a>.
          Si el mapeo es de una tienda, se corrige en Contabilidad → Mapeos de esa tienda.
        </app-alert-banner>
      }

      <app-card [responsive]="true" [padding]="false">
        <div class="px-2 pt-1.5 md:px-6 md:pt-4 md:pb-1">
          <h2 class="text-[13px] font-bold text-gray-600 tracking-wide md:text-lg md:font-semibold md:text-text-primary">
            Mapeo de cuentas ({{ shownCount() }})
          </h2>
          <p class="hidden text-sm text-text-secondary md:block">
            Vinculación entre eventos fiscales y cuentas del PUC.
          </p>
        </div>

        <div class="px-2 pb-2 md:px-6 md:pt-2">
          <vendix-mapping-finder-bar
            [(criteria)]="criteria"
            [groups]="groupOptions()"
            [loading]="loading()"
            [invalidCount]="invalidCount()"
            [unassignedCount]="unassignedCount()"
            [resultCount]="shownCount()"
            [totalCount]="listedRows().length"
            (expandAll)="collapsed.set(emptySet())"
            (collapseAll)="collapseAll()"
          />
        </div>

        <div class="relative px-2 pb-2 pt-1 md:px-6 md:pb-4">
          @if (loading()) {
            <div class="flex items-center justify-center py-12">
              <div class="animate-spin rounded-full h-8 w-8 border-b-2 border-[var(--color-primary)]"></div>
            </div>
          } @else if (groups().length === 0) {
            <app-empty-state
              [icon]="hasCriteria() ? 'search' : 'link'"
              [title]="hasCriteria() ? 'Sin resultados' : 'Sin mapeos'"
              [description]="
                hasCriteria()
                  ? 'Ningún concepto coincide con la búsqueda o los filtros.'
                  : 'No hay mapeos contables para el alcance fiscal seleccionado.'
              "
              [showActionButton]="false"
              [showRefreshButton]="false"
              [showClearFilters]="hasCriteria()"
              (clearFiltersClick)="criteria.set({})"
            />
          } @else {
            @for (group of groups(); track group.key) {
              <div class="mb-3 last:mb-0">
                <button
                  type="button"
                  class="flex w-full items-center gap-2 rounded-lg bg-[var(--color-surface-secondary)] px-2 py-2 text-left md:px-4 md:py-3"
                  [attr.aria-expanded]="!collapsed().has(group.key)"
                  (click)="toggleGroup(group.key)"
                >
                  <app-icon
                    [name]="collapsed().has(group.key) ? 'chevron-right' : 'chevron-down'"
                    [size]="14"
                    class="text-text-secondary"
                  />
                  <app-icon [name]="group.icon" [size]="16" class="text-text-secondary" />
                  <h3 class="text-xs font-semibold uppercase tracking-wider text-text-secondary">
                    {{ group.label }}
                  </h3>
                  <span class="rounded-full bg-[var(--color-surface)] px-1.5 py-0.5 text-[10px] font-semibold text-text-secondary">
                    {{ group.rows.length === group.total ? group.total : group.rows.length + ' de ' + group.total }}
                  </span>
                  @if (group.problems > 0) {
                    <span class="inline-flex items-center gap-1 rounded bg-error-light px-1.5 py-0.5 text-[10px] font-medium text-error">
                      <app-icon name="alert-triangle" [size]="10" />
                      {{ group.problems }}
                    </span>
                  }
                </button>

                @if (!collapsed().has(group.key)) {
                  <div class="mt-1 divide-y divide-border/50">
                    @for (row of group.rows; track row.mapping_key) {
                      <div
                        class="grid grid-cols-1 gap-1 px-3 py-2.5 md:grid-cols-12 md:items-center md:gap-2 md:px-4"
                        [class.border-l-4]="rowState(row) !== 'ok'"
                        [class.border-l-error]="rowTone(row) === 'error'"
                        [class.border-l-warning]="rowTone(row) === 'warning'"
                      >
                        <div class="md:col-span-5">
                          <p class="text-sm font-medium text-text-primary">{{ conceptLabel(row) }}</p>
                          @if (eventLabel(row); as event) {
                            <p class="text-[11px] text-text-secondary">{{ event }}</p>
                          }
                        </div>
                        <div class="text-xs text-text-secondary md:col-span-5">
                          @if (row.account_status === 'equivalent' && row.effective_account_code) {
                            <span class="font-mono">{{ row.effective_account_code }}</span>
                            {{ row.effective_account_name || '' }}
                          } @else {
                            <span class="font-mono">{{ row.account_code || '—' }}</span>
                            {{ planName(row) }}
                          }
                          @if (followsLine(row); as follows) {
                            <p class="mt-0.5 flex items-start gap-1 text-text-secondary">
                              <app-icon name="link" [size]="12" />
                              <span>{{ follows }}</span>
                            </p>
                          }
                          @if (statusLine(row); as line) {
                            <p
                              class="mt-0.5 flex items-start gap-1 font-medium"
                              [class.text-success]="line.tone === 'success'"
                              [class.text-error]="line.tone === 'error'"
                              [class.text-warning]="line.tone === 'warning'"
                              [style.color]="line.tone === 'info' ? 'var(--color-info)' : null"
                            >
                              <app-icon
                                [name]="line.tone === 'success' || line.tone === 'info' ? 'check-circle' : 'alert-triangle'"
                                [size]="12"
                              />
                              <span>{{ line.text }}</span>
                            </p>
                          }
                        </div>
                        <div class="md:col-span-2 md:text-center">
                          <span
                            class="rounded-full px-2 py-0.5 text-[11px] font-medium"
                            [class]="sourceClass(row.source)"
                          >
                            {{ sourceLabel(row.source || '') }}
                          </span>
                        </div>
                      </div>
                    }
                  </div>
                }
              </div>
            }
          }
        </div>
      </app-card>
    </div>
  `,
})
export class OrgAccountMappingsComponent {
  private readonly service = inject(OrgAccountingService);
  private readonly errors = inject(ApiErrorService);
  private readonly route = inject(ActivatedRoute);
  private readonly destroyRef = inject(DestroyRef);

  readonly loading = signal(true);
  readonly rows = signal<AccountMappingRow[]>([]);
  readonly errorMessage = signal<string | null>(null);
  /** `mapping_key` → «Evento · Cuenta», from the backend catalog. */
  readonly conceptLabels = signal<Record<string, string>>({});
  readonly criteria = signal<MappingCriteria>(
    readSessionFilters<MappingCriteria>(CRITERIA_MEMORY_KEY, {}),
  );
  readonly collapsed = signal<Set<string>>(new Set());

  readonly configuredCount = computed(() => this.rows().filter((row) => !!row.account_id || !!row.account_code).length);
  readonly defaultCount = computed(() => this.rows().filter((row) => row.source === 'default').length);
  readonly customCount = computed(() => this.rows().filter((row) => row.source === 'organization' || row.source === 'store').length);
  /** Concepts that belong to a flow: the only ones the screen lists. */
  readonly listedRows = computed(() =>
    this.rows().filter((row) => mappingGroupFor(row.mapping_key) !== null),
  );
  readonly invalidCount = computed(() => this.listedRows().filter((row) => countsAsProblem(row) && mappingRowState(row) === 'invalid').length);
  readonly unassignedCount = computed(() => this.listedRows().filter((row) => countsAsProblem(row) && mappingRowState(row) === 'unassigned').length);
  readonly hasCriteria = computed(() => hasMappingCriteria(this.criteria()));

  readonly groupOptions = computed(() => {
    const present = new Set(this.listedRows().map((row) => mappingGroupFor(row.mapping_key)!.key));
    return MAPPING_GROUP_DEFINITIONS
      .filter((def) => present.has(def.key))
      .map((def) => ({ key: def.key, label: def.label }));
  });

  readonly groups = computed<OrgMappingGroup[]>(() => {
    const criteria = this.criteria();
    const byGroup = new Map<string, OrgMappingGroup>();
    for (const def of MAPPING_GROUP_DEFINITIONS) {
      byGroup.set(def.key, { ...def, rows: [], total: 0, problems: 0 });
    }
    for (const row of this.listedRows()) {
      const group = byGroup.get(mappingGroupFor(row.mapping_key)!.key)!;
      group.total++;
      if (countsAsProblem(row) && mappingRowState(row) !== 'ok') group.problems++;
      const matches = mappingMatches(row, criteria, {
        concept: this.conceptSearchText(row),
        group_label: group.label,
        group_key: group.key,
      });
      if (matches) group.rows.push(row);
    }
    return [...byGroup.values()].filter((g) => g.rows.length > 0);
  });

  readonly shownCount = computed(() => this.groups().reduce((n, g) => n + g.rows.length, 0));

  constructor() {
    effect(() => {
      writeSessionFilters(CRITERIA_MEMORY_KEY, this.criteria());
      untracked(() => this.collapsed.set(new Set()));
    });

    this.service
      .getAccountMappingKeys()
      .pipe(
        catchError(() => of(null)),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe((res) => {
        const entries = res?.data ?? [];
        this.conceptLabels.set(
          Object.fromEntries(entries.map((e) => [e.key, e.label || e.description || e.key])),
        );
      });

    this.route.queryParamMap
      .pipe(
        switchMap((params) => {
          this.loading.set(true);
          this.errorMessage.set(null);
          const storeId = params.get('store_id');
          return this.service.getAccountMappings(
            storeId ? { store_id: storeId } : undefined,
          );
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
            this.errors.humanize(err, 'No se pudo cargar el mapeo.'),
          );
          this.rows.set([]);
          this.loading.set(false);
        },
      });
  }

  emptySet(): Set<string> {
    return new Set();
  }

  toggleGroup(key: string): void {
    this.collapsed.update((current) => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }

  collapseAll(): void {
    this.collapsed.set(new Set(this.groups().map((g) => g.key)));
  }

  /** r14 H7: the account's name in the plan, not the catalog's. */
  planName(row: AccountMappingRow): string {
    return mappingPlanName(row);
  }

  rowState(row: AccountMappingRow) {
    return mappingRowState(row);
  }

  rowTone(row: AccountMappingRow): 'error' | 'warning' | null {
    return mappingRowTone(row);
  }

  /** What the posting engine does with this concept (backend resolver decision). */
  statusLine(row: AccountMappingRow): MappingStatusLine | null {
    return mappingStatusLine(row, undefined, { readOnly: true });
  }

  /** CxC/CxP member: uses the canonical key's account, which is edited there. */
  followsLine(row: AccountMappingRow): string | null {
    return followsLineText(row);
  }

  /** Account role half of the concept («Ingresos»); never the internal key. */
  conceptLabel(row: AccountMappingRow): string {
    const full = this.conceptLabels()[row.mapping_key];
    if (!full) return row.description || 'Concepto contable';
    const parts = full.split(' · ');
    return parts.length > 1 ? parts.slice(1).join(' · ') : full;
  }

  /** Event half of the concept («Factura validada»). */
  eventLabel(row: AccountMappingRow): string {
    const full = this.conceptLabels()[row.mapping_key] ?? '';
    const parts = full.split(' · ');
    return parts.length > 1 ? parts[0] : '';
  }

  private conceptSearchText(row: AccountMappingRow): string {
    return this.conceptLabels()[row.mapping_key] || row.description || '';
  }

  sourceLabel(source: string): string {
    const labels: Record<string, string> = {
      store: 'Tienda',
      organization: 'Organización',
      default: 'Por defecto',
    };
    return labels[source] || source || '—';
  }

  sourceClass(source: string | undefined): string {
    if (source === 'store') return 'bg-[var(--color-info-light)] text-[var(--color-info)]';
    if (source === 'organization') return 'bg-success-light text-success';
    return 'bg-[var(--color-surface-secondary)] text-text-secondary';
  }
}
