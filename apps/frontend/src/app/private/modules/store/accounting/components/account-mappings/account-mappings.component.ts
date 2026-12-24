import {
  Component,
  computed,
  inject,
  signal,
  effect,
  untracked,
  DestroyRef,
  Injector,
} from '@angular/core';
import { NgClass } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { HttpClient } from '@angular/common/http';
import { Actions, ofType } from '@ngrx/effects';
import { Store } from '@ngrx/store';

import { toSignal, takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { of, catchError, firstValueFrom } from 'rxjs';

import { ToastService } from '../../../../../../shared/components/toast/toast.service';
import { environment } from '../../../../../../../environments/environment';
import { TenantFacade } from '../../../../../../core/store/tenant/tenant.facade';
import { AppType } from '../../../../../../core/models/environment.enum';
import { PlanPaywallService } from '../../../../../../core/services/plan-paywall.service';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { DialogService } from '../../../../../../shared/components/dialog/dialog.service';

import { registerEmbeddedDraft } from '../../../settings/center/settings-embedded-draft';
import { AccountMapping } from '../../interfaces/accounting.interface';
import {
  selectAccountMappings,
  selectAccountMappingsLoading,
} from '../../state/selectors/accounting.selectors';
import {
  loadAccountMappings,
  saveAccountMappings,
  saveAccountMappingsFailure,
  saveAccountMappingsSuccess,
  resetAccountMappings,
} from '../../state/actions/accounting.actions';
import {
  AccountSelectComponent,
  ButtonComponent,
  CardComponent,
  EmptyStateComponent,
  IconComponent,
} from '../../../../../../shared/components/index';
import {
  MAPPING_GROUP_DEFINITIONS,
  MappingGroupDefinition,
  mappingGroupFor,
} from '../shared/mapping-groups';
import {
  MappingCriteria,
  MappingRowState,
  followsLineText,
  hasMappingCriteria,
  mappingMatches,
  countsAsProblem,
  mappingPlanName,
  mappingRowState,
  mappingRowTone,
  mappingStatusLine,
  MappingStatusLine,
  readSessionFilters,
  UNSAVED_MAPPING_LINE,
  writeSessionFilters,
} from '../shared/accounting-finder';
import { MappingFinderBarComponent } from '../shared/mapping-finder-bar.component';

interface MappingGroup extends MappingGroupDefinition {
  mappings: AccountMapping[];
  /** Concepts in the flow before filtering. */
  total: number;
  /** Concepts in the flow whose account is invalid or missing. */
  problems: number;
}

const CRITERIA_MEMORY_KEY = 'mappings:store';

/**
 * One row of `GET /store/accounting/account-mappings/keys`.
 *
 * Mirrors `MappingKeyCatalogEntry` in
 * `apps/backend/src/domains/store/accounting/account-mappings/account-mapping.service.ts`,
 * which is the single source of truth for the mapping-key catalog. It is
 * re-declared here (and nowhere else) only because the frontend cannot import
 * from the backend package; the *values* are never re-declared — they are read
 * off the wire, precisely so the two sides cannot drift again.
 */
interface MappingKeyCatalogEntry {
  key: string;
  label: string;
  /** Event half of the key (`invoice.validated`). */
  event: string;
  /** Account role half of the key (`accounts_receivable`). */
  role: string;
  /** PUC code the default cascade falls back to. */
  default_code: string;
  /** Raw account description from the backend default mappings. */
  description: string;
  /** PUC classes an account of this key may belong to (empty = any). */
  allowed_prefixes?: string[];
}

const NO_PREFIXES: readonly string[] = [];

const GROUP_FLOW_MAP: Record<string, string> = {
  invoicing: 'invoicing',
  payments: 'payments',
  service_deposits: 'payments',
  expenses: 'expenses',
  payroll: 'payroll',
  credit_sales: 'credit_sales',
  inventory: 'inventory',
  layaway: 'layaway',
  fixed_assets: 'fixed_assets',
  withholding: 'withholding',
  settlements: 'settlements',
  wallet: 'wallet',
  accounts_payable: 'ar_ap',
  accounts_receivable: 'ar_ap',
  installments: 'installments',
  stock_transfers: 'stock_transfers',
  commissions: 'commissions',
  cash_register: 'cash_register',
};

@Component({
  selector: 'vendix-account-mappings',
  standalone: true,
  imports: [
    AccountSelectComponent,
    ButtonComponent,
    CardComponent,
    IconComponent,
    EmptyStateComponent,
    FormsModule,
    MappingFinderBarComponent,
    NgClass,
  ],
  templateUrl: './account-mappings.component.html',
  styleUrls: ['./account-mappings.component.scss'],
})
export class AccountMappingsComponent {
  private destroyRef = inject(DestroyRef);
  private store = inject(Store);
  private http = inject(HttpClient);
  private toast = inject(ToastService);
  private tenantFacade = inject(TenantFacade);
  private planPaywall = inject(PlanPaywallService);
  private dialog = inject(DialogService);
  private authFacade = inject(AuthFacade);

  /**
   * H9 — con `fiscal_scope=ORGANIZATION` guardar o volver al sistema escribe
   * las filas de la organización: la tienda solo las ve (igual que el asistente).
   */
  readonly readOnlyOrganization = computed(
    () => this.authFacade.fiscalScope() === 'ORGANIZATION',
  );
  // State signals
  readonly loading = toSignal(this.store.select(selectAccountMappingsLoading), {
    initialValue: false,
  });
  // `leaf_accounts` is gone: each row's `app-account-select` searches the chart
  // of accounts server-side. The old markup rendered the whole leaf list as
  // <option>s inside every one of the ~230 mapping rows.

  // Local state
  /** r8 H16: «Cambio sin guardar» shows a clock, not a check (not resolved yet). */
  readonly unsavedLine = UNSAVED_MAPPING_LINE;
  /** `mapping_key` → short account label, from the backend key catalog. */
  readonly mapping_labels = signal<Record<string, string>>({});
  /** `mapping_key` → full concept label («Factura validada · Ingresos»). */
  readonly concept_labels = signal<Record<string, string>>({});
  /** `mapping_key` → PUC classes the picker offers (accounting type of the key). */
  readonly key_prefixes = signal<Record<string, readonly string[]>>({});
  readonly all_mappings = signal<AccountMapping[]>([]);
  readonly criteria = signal<MappingCriteria>(
    readSessionFilters<MappingCriteria>(CRITERIA_MEMORY_KEY, {}),
  );
  readonly collapsed_groups = signal<Set<string>>(new Set());

  /** Concepts that belong to a flow: the only ones the screen lists. */
  readonly listed_mappings = computed(() =>
    this.all_mappings().filter((m) => mappingGroupFor(m.mapping_key) !== null),
  );

  readonly group_options = computed(() => {
    const present = new Set(
      this.listed_mappings().map((m) => mappingGroupFor(m.mapping_key)!.key),
    );
    return MAPPING_GROUP_DEFINITIONS
      .filter((def) => present.has(def.key))
      .map((def) => ({ key: def.key, label: def.label }));
  });

  readonly mapping_groups = computed<MappingGroup[]>(() => {
    const criteria = this.criteria();
    const by_group = new Map<string, MappingGroup>();
    for (const def of MAPPING_GROUP_DEFINITIONS) {
      by_group.set(def.key, { ...def, mappings: [], total: 0, problems: 0 });
    }
    for (const mapping of this.listed_mappings()) {
      const group = by_group.get(mappingGroupFor(mapping.mapping_key)!.key)!;
      group.total++;
      if (countsAsProblem(mapping) && this.rowState(mapping) !== 'ok') group.problems++;
      const matches = mappingMatches(mapping, criteria, {
        concept: this.getConceptLabel(mapping.mapping_key),
        group_label: group.label,
        group_key: group.key,
      });
      if (matches) group.mappings.push(mapping);
    }
    return [...by_group.values()].filter((g) => g.mappings.length > 0);
  });

  readonly has_criteria = computed(() => hasMappingCriteria(this.criteria()));
  readonly shown_count = computed(() =>
    this.mapping_groups().reduce((n, g) => n + g.mappings.length, 0),
  );
  readonly invalid_count = computed(
    () =>
      this.listed_mappings().filter((m) => countsAsProblem(m) && this.rowState(m) === 'invalid')
        .length,
  );
  readonly unassigned_count = computed(
    () =>
      this.listed_mappings().filter((m) => countsAsProblem(m) && this.rowState(m) === 'unassigned')
        .length,
  );
  readonly changed_mappings = signal<Map<string, number>>(new Map());
  readonly has_changes = signal(false);
  readonly has_custom_mappings = signal(false);
  readonly flow_toggles = signal<Record<string, boolean>>({});
  readonly flows_loaded = signal(false);

  private readonly injector = inject(Injector);
  /** The choices of the last save: the reloaded list already has them. */
  private sentMappings: ReadonlyMap<string, number> | null = null;
  /** Only for the common bar of Configuración: the list has its own loading. */
  private readonly savingDraft = signal(false);
  /** In Configuración the common bar saves; here, the button of the card. */
  protected readonly embedded = registerEmbeddedDraft({
    dirty: this.has_changes,
    saving: this.savingDraft,
    save: () => this.saveDraft(),
    discard: () => {
      this.changed_mappings.set(new Map());
      this.has_changes.set(false);
    },
  });

  constructor() {
    this.store.dispatch(loadAccountMappings({}));
    // No `loadAccounts()` here any more — this screen no longer needs the whole
    // chart in memory. (The accounting shell still dispatches it for the other
    // tabs that read `selectLeafAccounts`.)
    this.loadMappingKeyCatalog();

    this.store
      .select(selectAccountMappings)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((mappings) => {
        this.all_mappings.set(mappings);
        // r3 H10: only the person's own choices enable «Volver a las cuentas
        // del sistema» (its dialog says it erases the accounts you chose);
        // rows stored by the wizard proposal or the backfill are the system's.
        this.has_custom_mappings.set(mappings.some((m) => m.origin === 'user'));
        this.keepUnsent();
      });

    // Filters are remembered for the session, and a new search reopens every
    // flow so no match stays hidden inside a collapsed group.
    effect(() => {
      const criteria = this.criteria();
      writeSessionFilters(CRITERIA_MEMORY_KEY, criteria);
      untracked(() => this.collapsed_groups.set(new Set()));
    });

    // Reacciona al signal currentEnvironment. Guardado con flows_loaded
    // leído en untracked para evitar re-ejecutar cuando nosotros mismos
    // lo seteamos en true.
    effect(() => {
      const env = this.tenantFacade.currentEnvironment() as AppType | null;
      if (!env) return;
      if (untracked(() => this.flows_loaded())) return;

      const endpoint = this.getSettingsEndpoint(env);
      if (!endpoint) {
        this.flows_loaded.set(true);
        return;
      }

      this.http
        .get<any>(`${environment.apiUrl}${endpoint}`)
        .pipe(
          catchError(() => of(null)),
          takeUntilDestroyed(this.destroyRef),
        )
        .subscribe((res) => {
          if (res) {
            const settings = res?.data?.settings || res?.data || res;
            this.flow_toggles.set(
              settings?.module_flows?.accounting ||
                settings?.accounting_flows ||
                {},
            );
          }
          this.flows_loaded.set(true);
        });
    });
  }

  private getSettingsEndpoint(env: AppType): string | null {
    switch (env) {
      case AppType.STORE_ADMIN:
        return '/store/settings';
      case AppType.ORG_ADMIN:
        return '/organization/settings'; // domain-isolation-ok: AppType branch routes ORG_ADMIN context to /organization/* explicitly
      default:
        return null;
    }
  }
  /**
   * Pulls the canonical mapping-key catalog once. Failure is non-fatal: rows
   * fall back to showing the raw `mapping_key`, which is still usable, so a
   * flaky catalog request never blocks editing the mappings themselves.
   */
  private loadMappingKeyCatalog(): void {
    this.http
      .get<{ data?: MappingKeyCatalogEntry[] }>(
        `${environment.apiUrl}/store/accounting/account-mappings/keys`,
      )
      .pipe(
        catchError(() => of(null)),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe((res) => {
        const entries = res?.data ?? [];
        if (entries.length === 0) return;
        this.mapping_labels.set(
          Object.fromEntries(
            entries.map((e) => [e.key, e.description || e.label || e.key]),
          ),
        );
        this.concept_labels.set(
          Object.fromEntries(
            entries.map((e) => [e.key, e.label || e.description || e.key]),
          ),
        );
        this.key_prefixes.set(
          Object.fromEntries(
            entries.map((e) => [e.key, e.allowed_prefixes ?? NO_PREFIXES]),
          ),
        );
      });
  }

  /** Classes of the accounting type the key expects (stable reference per key). */
  getAllowedPrefixes(mapping_key: string): readonly string[] {
    return this.key_prefixes()[mapping_key] ?? NO_PREFIXES;
  }

  getLabel(mapping_key: string): string {
    return this.mapping_labels()[mapping_key] || mapping_key;
  }

  /** Event half of the concept («Factura validada»), shown under the label. */
  getEventLabel(mapping_key: string): string {
    const full = this.concept_labels()[mapping_key] ?? '';
    const [event] = full.split(' · ');
    return event && event !== full ? event : '';
  }

  getConceptLabel(mapping_key: string): string {
    return this.concept_labels()[mapping_key] || this.getLabel(mapping_key);
  }

  // The row state is always the server's decision (the same one the posting
  // engine applies): after saving, the list is reloaded, never assumed `ok`.
  rowState(mapping: AccountMapping): MappingRowState {
    return mappingRowState(mapping);
  }

  rowTone(mapping: AccountMapping): 'error' | 'warning' | null {
    return mappingRowTone(mapping);
  }

  /** The one line under the row: what the engine does with this concept. */
  statusLine(mapping: AccountMapping): MappingStatusLine | null {
    return mappingStatusLine(
      mapping,
      this.changed_mappings().get(mapping.mapping_key),
      // r14 H8: consolidated organization = view-only, texts never ask to choose here.
      { readOnly: this.readOnlyOrganization() },
    );
  }

  isGroupCollapsed(group_key: string): boolean {
    return this.collapsed_groups().has(group_key);
  }

  toggleGroup(group_key: string): void {
    this.collapsed_groups.update((current) => {
      const next = new Set(current);
      if (next.has(group_key)) next.delete(group_key);
      else next.add(group_key);
      return next;
    });
  }

  expandAllGroups(): void {
    this.collapsed_groups.set(new Set());
  }

  collapseAllGroups(): void {
    this.collapsed_groups.set(new Set(this.mapping_groups().map((g) => g.key)));
  }

  getSourceLabel(source: string): string {
    const labels: Record<string, string> = {
      default: 'Sistema',
      organization: 'Organización',
      store: 'Tienda',
    };
    return labels[source] || source;
  }

  getSelectedAccountId(mapping: AccountMapping): number | null {
    const changedMappings = this.changed_mappings();
    if (changedMappings.has(mapping.mapping_key)) {
      return changedMappings.get(mapping.mapping_key)!;
    }
    return this.usesEquivalent(mapping)
      ? mapping.effective_account_id!
      : (mapping.account_id ?? null);
  }

  /** `equivalent`: the engine posts to another account, and that is what the row shows. */
  private usesEquivalent(mapping: AccountMapping): boolean {
    return (
      mapping.account_status === 'equivalent' &&
      mapping.effective_account_id != null
    );
  }

  /** Account code the row reports: the effective one for an equivalent. */
  shownAccountCode(mapping: AccountMapping): string {
    return this.usesEquivalent(mapping) && mapping.effective_account_code
      ? mapping.effective_account_code
      : mapping.account_code;
  }

  shownAccountName(mapping: AccountMapping): string {
    return this.usesEquivalent(mapping) && mapping.effective_account_name
      ? mapping.effective_account_name
      : mappingPlanName(mapping);
  }

  /** CxC/CxP members use the canonical key's account: no selector, only a note. */
  followsLine(mapping: AccountMapping): string | null {
    return followsLineText(mapping);
  }

  /**
   * `app-account-select` is a CVA, so it emits the account id directly instead
   * of a DOM `Event` the way the old native `<select>` did.
   */
  onAccountSelected(mapping_key: string, account_id: number | null): void {
    const updatedMap = new Map(this.changed_mappings());
    if (account_id != null) {
      updatedMap.set(mapping_key, Number(account_id));
    } else {
      updatedMap.delete(mapping_key);
    }
    this.changed_mappings.set(updatedMap);
    this.has_changes.set(updatedMap.size > 0);
  }

  saveMappings(): void {
    if (!this.has_changes() || this.readOnlyOrganization()) return;
    const mappings = Array.from(this.changed_mappings().entries()).map(
      ([mapping_key, account_id]) => ({
        mapping_key,
        account_id,
        // Picking an account in this selector is an explicit choice.
        origin: 'user' as const,
      }),
    );
    this.sentMappings = this.changed_mappings();
    this.store.dispatch(saveAccountMappings({ mappings }));
  }

  /** What was chosen while it was saving is still unsaved. */
  private keepUnsent(): void {
    const sent = this.sentMappings;
    const pending = new Map(
      [...this.changed_mappings()].filter(([key, account_id]) => sent && sent.get(key) !== account_id),
    );
    this.changed_mappings.set(pending);
    this.has_changes.set(pending.size > 0);
  }

  /** The same save, waiting for the answer. */
  private async saveDraft(): Promise<boolean> {
    if (this.readOnlyOrganization()) return false;
    this.savingDraft.set(true);
    try {
      const answer = firstValueFrom(
        this.injector
          .get(Actions)
          .pipe(ofType(saveAccountMappingsSuccess, saveAccountMappingsFailure)),
      );
      this.saveMappings();
      const saved = (await answer).type === saveAccountMappingsSuccess.type;
      if (!saved) return false;
      // The rows keep the choice on screen until the list comes back.
      const sent = this.sentMappings;
      this.has_changes.set([...this.changed_mappings()].some(([key, id]) => sent?.get(key) !== id));
      return !this.has_changes();
    } finally {
      this.savingDraft.set(false);
    }
  }

  async resetMappings(): Promise<void> {
    if (this.readOnlyOrganization()) return;
    const confirmed = await this.dialog.confirm({
      title: 'Volver a las cuentas del sistema',
      message:
        'Esto borra las cuentas que elegiste y deja las cuentas del sistema en todos los conceptos. Los asientos ya contabilizados no cambian. ¿Quieres continuar?',
      confirmText: 'Volver a las del sistema',
      cancelText: 'Cancelar',
      confirmVariant: 'danger',
    });
    if (confirmed) {
      this.sentMappings = null;
      this.store.dispatch(resetAccountMappings({}));
    }
  }

  isFlowEnabled(group_key: string): boolean {
    const flow_key = GROUP_FLOW_MAP[group_key];
    if (!flow_key) return true;
    return this.flow_toggles()[flow_key] !== false;
  }

  toggleFlow(group_key: string): void {
    const flow_key = GROUP_FLOW_MAP[group_key];
    if (!flow_key) return;
    const env = this.tenantFacade.currentEnvironment();
    const endpoint = env ? this.getSettingsEndpoint(env) : null;
    if (!endpoint) {
      this.toast.error(
        'No se puede actualizar la configuración en este contexto',
      );
      return;
    }
    const new_value = !this.isFlowEnabled(group_key);
    // QUI-1092: turning a flow on needs automatic accounting in the plan;
    // otherwise the upgrade paywall opens. Turning it off is always allowed.
    if (new_value && !this.planPaywall.requireFeature('auto_accounting')) {
      return;
    }
    const updatedToggles = { ...this.flow_toggles(), [flow_key]: new_value };
    this.flow_toggles.set(updatedToggles);
    this.http
      .patch(`${environment.apiUrl}${endpoint}`, {
        module_flows: { accounting: { [flow_key]: new_value } },
      })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          const group = MAPPING_GROUP_DEFINITIONS.find((g) => g.key === group_key);
          this.toast.success(
            `Flujo "${group?.label || group_key}" ${
              new_value ? 'activado' : 'desactivado'
            }`,
          );
        },
        error: () => {
          const revertedToggles = {
            ...this.flow_toggles(),
            [flow_key]: !new_value,
          };
          this.flow_toggles.set(revertedToggles);
          this.toast.error('Error al actualizar la configuración del flujo');
        },
      });
  }
}
