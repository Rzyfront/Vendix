import {
  Component,
  computed,
  effect,
  inject,
  signal,
  viewChild,
} from '@angular/core';
import { CommonModule } from '@angular/common';
import { HttpClient } from '@angular/common/http';
import { firstValueFrom } from 'rxjs';

import { environment } from '../../../../../environments/environment';
import { invalidatesAccountMappings } from '../../../utils/account-mapping-cache';
import { FiscalActivationWizardService } from '../../../../core/services/fiscal-activation-wizard.service';
import { FiscalWizardStepId } from '../../../../core/models/fiscal-status.model';
import { FiscalWizardStepHost } from '../wizard-step.contract';
import {
  AccountMappingsFormComponent,
  AccountMappingsValue,
  MappingKeyDef,
  MappingRowNote,
} from '../../forms/account-mappings-form/account-mappings-form.component';
import { parseApiError } from '../../../../core/utils/parse-api-error';
import { ToastService } from '../../toast/toast.service';
import { ButtonComponent } from '../../button/button.component';
import { DialogService } from '../../dialog/dialog.service';
import {
  followsLineText,
  isBlockingMappingStatus,
  MappingLike,
  mappingStatusLine,
  suspenseDestinationText,
} from '../../../../private/modules/store/accounting/components/shared/accounting-finder';
import {
  changedMappingRows,
  mappingsStepConfirmation,
  proposalSource,
  REQUIRES_CHOICE_LABEL,
  suggestionFromPayload,
  suggestionPatch,
  SuggestionRequiresChoice,
} from '../utils/account-mapping-suggestion.util';

/** C3 — `GET …/mappings/suggestions`: proposal for the store's industry. */
export interface AccountMappingSuggestion {
  industry: string;
  industry_label: string;
  /**
   * Present when the proposal fell back to the general accounts, when the
   * chart has none of the proposed auxiliaries, or when it failed to load.
   */
  notice?: string;
  items: Array<{
    mapping_key: string;
    account_code: string;
    account_id: number;
    account_name: string;
    differs_from_default: boolean;
    equivalent_of?: string;
  }>;
  /** Concepts whose system account means something else in the plan: never applied. */
  requires_choice?: SuggestionRequiresChoice[];
}

/** One row of `GET …/mappings/keys` (the backend catalog is the only source). */
interface MappingKeyPayload {
  key: string;
  label?: string;
  description?: string;
  allowed_prefixes?: string[];
}

/** Items of an API payload, wrapped in `data`/`items` or bare. */
function listFrom<T>(payload: unknown): T[] {
  const body = (payload as { data?: unknown } | null)?.data ?? payload;
  if (Array.isArray(body)) return body as T[];
  const items = (body as { items?: unknown } | null)?.items;
  return Array.isArray(items) ? (items as T[]) : [];
}

const KEYS_LOAD_ERROR =
  'No se pudo cargar el catálogo de conceptos contables. Revisa tu conexión e inténtalo de nuevo.';

@Component({
  selector: 'app-fiscal-accounting-mappings-step',
  standalone: true,
  imports: [CommonModule, AccountMappingsFormComponent, ButtonComponent],
  template: `
    <div class="step-body">
      @if (suggestionChanges() > 0 || suggestionApplied()) {
        <div class="step-suggestion" role="note">
          <p>
            <strong>Propuesta para {{ suggestion()?.industry_label }}:</strong>
            @if (suggestionChanges() > 0) {
              {{ suggestionChanges() }} cuentas por ajustar (ingresos y costo
              de ventas de tu tipo de negocio, y conceptos en cuentas que no
              reciben asientos). Reemplaza las cuentas que apuntan a una agrupación
              o a otro tipo de cuenta; las demás que elegiste no se cambian.
            } @else {
              aplicada. Revisa las cuentas y continúa para guardarlas.
            }
          </p>
          <app-button
            variant="outline"
            size="sm"
            [disabled]="
              submitting() || readOnlyForStore() || suggestionChanges() === 0
            "
            (clicked)="onApplySuggestion()"
          >
            {{ suggestionChanges() > 0 ? 'Aplicar propuesta' : 'Propuesta aplicada' }}
          </app-button>
        </div>
      }
      @if (suggestion()?.notice; as notice) {
        <p class="step-hint">{{ notice }}</p>
      }
      @if (pendingChoiceCount() > 0) {
        <p class="step-hint" role="note">
          {{ pendingChoiceCount() }} concepto(s) requieren tu elección: elige su
          cuenta abajo. Mientras no la elijas, sus asientos
          {{ suspenseDestination() }}.
        </p>
      }
      <p class="step-hint">
        Elige subcuentas auxiliares que acepten movimientos:
        las cuentas de agrupación, como 1105 o 5195, solo suman a sus
        subcuentas. Mientras un concepto no tenga una cuenta usable, sus
        asientos {{ suspenseDestination() }}.
      </p>
      <app-account-mappings-form
        #form
        [initialValue]="initial()"
        [disabled]="submitting() || readOnlyForStore()"
        [mappingKeys]="formKeys()"
        [rowNotes]="rowNotes()"
        [scope]="lookupScope()"
        [storeId]="lookupStoreId()"
        (validityChange)="onValidity($event)"
        (valueChange)="currentMappings.set($event.mappings)"
        (applyDefaultsClicked)="onApplyDefaults()"
      ></app-account-mappings-form>

      @if (localError()) {
        <p class="step-error" role="alert">{{ localError() }}</p>
      }
    </div>
  `,
  styles: [
    `
      .step-body {
        display: flex;
        flex-direction: column;
        gap: 1rem;
      }
      .step-suggestion {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        justify-content: space-between;
        gap: 0.75rem;
        padding: 0.75rem 1rem;
        border: 1px solid var(--color-border);
        border-radius: 0.5rem;
        background: var(--color-surface-secondary);
        font-size: 0.85rem;
      }
      .step-suggestion p {
        margin: 0;
      }
      .step-hint {
        margin: 0;
        font-size: 0.8rem;
        color: var(--color-text-secondary);
      }
      .step-error {
        margin: 0;
        font-size: 0.85rem;
        color: var(--color-destructive, #b91c1c);
      }
    `,
  ],
})
export class FiscalAccountingMappingsStepComponent
  implements FiscalWizardStepHost
{
  private readonly service = inject(FiscalActivationWizardService);
  private readonly http = inject(HttpClient);
  private readonly toast = inject(ToastService);
  private readonly dialog = inject(DialogService);

  readonly stepId: FiscalWizardStepId = 'accounting_mappings';
  readonly valid = signal(true);
  readonly submitting = signal(false);
  readonly localError = signal<string | null>(null);
  readonly initial = signal<Partial<AccountMappingsValue> | null>(null);
  readonly mappingKeys = signal<MappingKeyDef[]>([]);
  /** Keys for the form: members of a balance group show a note, not a selector. */
  readonly formKeys = computed<MappingKeyDef[]>(() => {
    const follows = new Map(
      this.loadedRows().flatMap((row) => {
        const line = followsLineText(row);
        return line ? [[row.mapping_key, line] as const] : [];
      }),
    );
    return this.mappingKeys().map((def) => ({
      ...def,
      followsNote: follows.get(def.key) ?? null,
    }));
  });
  readonly existingCount = signal(0);
  /** C3 — accounts proposed for the store's type of business. */
  readonly suggestion = signal<AccountMappingSuggestion | null>(null);
  /** Where each loaded mapping comes from: store/organization row or default. */
  private readonly mappingSources = signal<Record<string, string>>({});
  /** Live form value, so the proposal is compared with what the form holds. */
  readonly currentMappings = signal<
    Record<string, number | string | null>
  >({});
  /**
   * H4 — what «Aplicar propuesta» writes: industry accounts only for keys
   * that still follow the system default, plus keys stuck on an account that
   * cannot take entries. Merchant customisations are never overwritten.
   */
  readonly suggestionToApply = computed(() =>
    suggestionPatch(
      this.suggestion()?.items ?? [],
      this.withUnusablePreload(this.currentMappings()),
      this.mappingSources(),
      this.unusableAccounts(),
      this.requiresChoice(),
    ),
  );
  /**
   * An empty selector on a row stuck on an unusable account counts as that
   * account for the proposal (it replaces it, as before the empty preload).
   */
  private withUnusablePreload(
    current: Record<string, number | string | null>,
  ): Record<string, number | string | null> {
    const patched = { ...current };
    for (const [key, id] of Object.entries(this.unusableAccounts())) {
      const v = patched[key];
      if (v === null || v === undefined || v === '') patched[key] = id;
    }
    return patched;
  }
  readonly suggestionChanges = computed(
    () => Object.keys(this.suggestionToApply()).length,
  );
  readonly suggestionApplied = signal(false);
  /** Accounts written by «Aplicar propuesta» (saved with origin `system` unless edited after). */
  private readonly appliedFromProposal = signal<Record<string, number>>({});
  /** Server rows as loaded: the state line of each concept comes from them. */
  private readonly loadedRows = signal<MappingLike[]>([]);
  /** r3 H10.5 — suspense account of this plan, or the pending tray if none. */
  readonly suspenseDestination = computed(() =>
    suspenseDestinationText(this.loadedRows()),
  );
  /** Concepts of the proposal that need the person's choice (never applied). */
  readonly requiresChoice = computed(
    () => this.suggestion()?.requires_choice ?? [],
  );
  /** Line under each row: server state, or «Requiere tu elección» + reason. */
  readonly rowNotes = computed<Record<string, MappingRowNote>>(() => {
    const notes: Record<string, MappingRowNote> = {};
    const loaded = this.initial()?.mappings ?? {};
    const current = this.currentMappings();
    for (const row of this.loadedRows()) {
      // r5 H7 — an account picked and not saved yet: «Cambio sin guardar».
      const line = row?.mapping_key
        ? mappingStatusLine(row, current[row.mapping_key], {
            readOnly: this.readOnlyForStore(),
          })
        : null;
      if (line) notes[row.mapping_key] = line;
    }
    const rows_by_key = new Map(
      this.loadedRows().map((row) => [row.mapping_key, row] as const),
    );
    for (const item of this.requiresChoice()) {
      // A concept the engine already posts to (`ok` / `equivalent`) is never
      // «requires choice», whatever the proposal says.
      const row = rows_by_key.get(item.mapping_key);
      if (row && !isBlockingMappingStatus(row.account_status)) continue;
      // Once the person picks an account, the row is theirs: drop the note.
      if (Number(current[item.mapping_key]) !== Number(loaded[item.mapping_key])) continue;
      notes[item.mapping_key] = {
        tone: 'warning',
        // r8 H7: the backend clause, closed as a sentence.
        text: `${REQUIRES_CHOICE_LABEL}: ${item.reason_text.replace(/[.\s]*$/, '')}.`,
      };
    }
    return notes;
  });
  readonly pendingChoiceCount = computed(
    () =>
      this.requiresChoice().filter(
        (item) => this.rowNotes()[item.mapping_key]?.text.startsWith(REQUIRES_CHOICE_LABEL),
      ).length,
  );
  /**
   * Rows loaded pointing to an account the engine cannot post to (grouping,
   * inactive, missing or of another meaning). The step does not advance while one of them keeps
   * that account: it would freeze a wrong account as «configured».
   */
  private readonly unusableInitial = signal<Record<string, number | null>>({});
  /** Unusable rows that do hold an account (the proposal can replace those). */
  private readonly unusableAccounts = computed(() =>
    Object.fromEntries(
      Object.entries(this.unusableInitial()).filter(
        (entry): entry is [string, number] => entry[1] !== null,
      ),
    ),
  );
  readonly readOnlyForStore = computed(
    () =>
      this.service.userScope() === 'store' &&
      this.service.lastStatus()?.fiscal_scope === 'ORGANIZATION',
  );

  /**
   * Lookup routing forwarded to every `app-account-select` inside the form.
   * Exposed as component signals because `service` is private and
   * `storeContext()` is a plain method (not reactive) — reading either
   * directly from the template would break template type-checking or
   * change detection.
   */
  readonly lookupScope = computed(() => this.service.userScope());
  readonly lookupStoreId = computed<number | null>(
    () => this.service.storeContext().store_id ?? null,
  );

  private readonly form =
    viewChild.required<AccountMappingsFormComponent>('form');
  private loadedContextKey: string | null = null;

  constructor() {
    effect(() => {
      const key = this.service.fiscalContextKey();
      if (key && key !== this.loadedContextKey) {
        this.loadedContextKey = key;
        void this.loadData();
      }
    });
  }

  private mappingsUrl(): string {
    // userScope routes the request, not org-level fiscal_scope.
    // Org uses `/mappings` while store uses `/account-mappings`.
    // TODO: surface read-only banner if STORE_ADMIN hits an org-owned config.
    return this.service.userScope() === 'organization'
      ? `${environment.apiUrl}/organization/accounting/mappings`
      : `${environment.apiUrl}/store/accounting/account-mappings`;
  }

  /** Canonical mapping-key catalog, served by the backend for either scope. */
  private mappingKeysUrl(): string {
    return `${this.mappingsUrl()}/keys`;
  }

  private async loadData(): Promise<void> {
    try {
      // Prefill gives us the already-mapped keys (no account_id though),
      // so we seed `existingCount` from there. We still need the canonical
      // GET for the full account_id mappings — that is not in the prefill
      // snapshot, so it is NOT redundant. Alongside it we pull the mapping-key
      // catalog. The chart of accounts is no longer fetched here: each row's
      // `app-account-select` searches it server-side, which is what replaced
      // the old `?limit=500` bulk read of half the PUC.
      const prefillMappings = this.service.prefill()?.accounting_mappings;
      this.existingCount.set(prefillMappings?.total ?? 0);

      // The mappings GET accepts `?store_id=` to narrow the org-level view when
      // a specific store is selected (operating_scope=STORE or per-store
      // overrides). For consolidated org reads (no targetStoreId) the query
      // is omitted and the backend returns org-wide rows. The key catalog is
      // static, so it takes no store query.
      const storeQuery = this.service.storeContext().store_id
        ? `store_id=${this.service.storeContext().store_id}`
        : '';
      const mappingsUrl = storeQuery
        ? `${this.mappingsUrl()}?${storeQuery}`
        : this.mappingsUrl();
      const suggestionsUrl = storeQuery
        ? `${this.mappingsUrl()}/suggestions?${storeQuery}`
        : `${this.mappingsUrl()}/suggestions`;
      const [mappingsRes, keysRes, suggestionsRes] = await Promise.all([
        firstValueFrom(this.http.get<unknown>(mappingsUrl)),
        firstValueFrom(this.http.get<unknown>(this.mappingKeysUrl())),
        // The proposal is a help, never a blocker: a failure is reported as a
        // notice and the merchant can still pick the accounts by hand.
        firstValueFrom(this.http.get<unknown>(suggestionsUrl)).catch(() => null),
      ]);
      this.suggestion.set(
        suggestionFromPayload<AccountMappingSuggestion>(suggestionsRes),
      );
      this.suggestionApplied.set(false);
      this.appliedFromProposal.set({});

      const keyItems = listFrom<MappingKeyPayload>(keysRes);
      if (keyItems.length === 0) {
        // No local copy of the catalog: without it the step cannot list concepts.
        this.mappingKeys.set([]);
        this.localError.set(KEYS_LOAD_ERROR);
        return;
      }
      this.mappingKeys.set(
        keyItems.map((k) => ({
          key: String(k.key),
          label: String(k.label ?? k.description ?? k.key),
          allowedPrefixes: Array.isArray(k.allowed_prefixes)
            ? k.allowed_prefixes.map(String)
            : [],
        })),
      );
      this.localError.set(null);

      const mappingItems = listFrom<MappingLike>(mappingsRes);
      const initialMap: Record<string, number | string | null> = {};
      const unusable: Record<string, number | null> = {};
      const sources: Record<string, string> = {};
      mappingItems.forEach((m) => {
        // r14 H4: on an `equivalent` row the engine posts to the effective
        // account, so that is the one the selector shows (and the baseline
        // `hasChanges`/`changedMappingRows` compare against), never the
        // system code, which may be another account or not exist.
        if (m?.mapping_key) {
          // L39: on `meaning_mismatch` / `missing` the engine posts to the
          // suspense account, so the selector starts empty (the status line
          // explains it) and that preload is never a change.
          initialMap[m.mapping_key] =
            m.account_status === 'equivalent' && m.effective_account_id != null
              ? m.effective_account_id
              : m.account_status === 'meaning_mismatch' || m.account_status === 'missing'
                ? null
                : (m.account_id ?? null);
        }
        if (m?.mapping_key) sources[m.mapping_key] = String(proposalSource(m));
        if (
          m?.mapping_key &&
          // H7 — only `account_status` decides, whether the row has an
          // account or not: the backend marks the step complete only when no
          // key falls to the suspense account (`mappingCoverage`). A row that
          // follows a canonical key is fixed there.
          !m.follows_key &&
          isBlockingMappingStatus(m.account_status)
        ) {
          unusable[m.mapping_key] = m.account_id != null ? Number(m.account_id) : null;
        }
      });
      this.loadedRows.set(mappingItems);
      this.unusableInitial.set(unusable);
      this.mappingSources.set(sources);
      this.currentMappings.set(initialMap);
      // Seed the form with the full cascade (incl. `source: 'default'`
      // suggestions resolved from DEFAULT_ACCOUNT_MAPPINGS) so the user sees
      // sensible pre-filled accounts. But `existingCount` must reflect ONLY
      // actually-persisted rows ('store'/'organization' sources). Counting the
      // default-cascade entries made `submit()` believe the step was "already
      // configured", skip the PUT, and never write rows — so the fiscal
      // validation step saw mapeos as permanently incomplete (even after a
      // reload), because the backend only counts real `is_active` rows.
      const persistedCount = mappingItems.filter(
        (m) =>
          (m?.source === 'store' || m?.source === 'organization') &&
          m.account_id != null,
      ).length;
      this.existingCount.set(persistedCount);
      this.initial.set({ mappings: initialMap });
    } catch (e) {
      // Never hide a load failure. If the mapping-key catalog or the mappings
      // GET fails (network, 403, 5xx) the form would silently render with zero
      // rows and the user could not tell why nothing works. Surface an inline,
      // actionable message instead of swallowing it.
      const parsed = parseApiError(e);
      this.localError.set(
        parsed.errorCode
          ? parsed.userMessage
          : 'No se pudieron cargar las claves de mapeo y los mapeos contables. Revisa tu conexión e inténtalo de nuevo.',
      );
    }
  }

  /**
   * Fills the form with the proposal (only `suggestionToApply`, never the
   * merchant's customised keys); the merchant reviews and saves it.
   */
  onApplySuggestion(): void {
    const patch = this.suggestionToApply();
    if (Object.keys(patch).length === 0 || this.readOnlyForStore()) return;
    this.form().applyDefaults(patch);
    this.appliedFromProposal.update((prev) => ({ ...prev, ...patch }));
    this.suggestionApplied.set(true);
  }

  /** Keys that still have no account the engine can post to (none, or an unusable one). */
  private stillUnusable(value: AccountMappingsValue): string[] {
    const unusable = this.unusableInitial();
    return Object.keys(unusable).filter((key) => {
      const current = value.mappings[key];
      const empty = current === null || current === undefined || current === '';
      // A row the engine cannot post to blocks while it has no account (the
      // selector starts empty on mismatch/missing) or keeps the unusable one.
      return empty || Number(current) === unusable[key];
    });
  }

  /** r5 H1 — «Continuar» without changes, from the backend's step rule. */
  private async confirmation(inherited: boolean) {
    // Fresh: the PUC or another tab may have changed the plan meanwhile.
    await this.service.loadPrefill(true).catch(() => undefined);
    const prefill = this.service.prefill()?.accounting_mappings;
    return mappingsStepConfirmation({
      complete: Boolean(prefill?.complete),
      inherited,
      suspense_count: prefill?.suspense_keys?.length ?? 0,
      suspense_destination: this.suspenseDestination(),
      scope: this.service.userScope() === 'organization' ? 'organization' : 'store',
    });
  }

  /** True when the form differs from what was loaded. */
  private hasChanges(value: AccountMappingsValue): boolean {
    const initial = this.initial()?.mappings ?? {};
    return Object.entries(value.mappings).some(
      ([key, v]) => (v ?? null) !== (initial[key] ?? null) &&
        Number(v) !== Number(initial[key]),
    );
  }

  onValidity(v: boolean): void {
    this.valid.set(v);
  }

  async onApplyDefaults(): Promise<void> {
    if (this.readOnlyForStore()) return;
    const confirmed = await this.dialog.confirm({
      title: 'Volver a las cuentas del sistema',
      message:
        'Esto borra las cuentas que elegiste y deja las cuentas del sistema en todos los conceptos. Los asientos ya contabilizados no cambian. ¿Quieres continuar?',
      confirmText: 'Volver a las del sistema',
      cancelText: 'Cancelar',
      confirmVariant: 'danger',
    });
    if (!confirmed) return;
    try {
      // Reset accepts `store_id` in the body via ResetAccountMappingDto.
      const body =
        this.service.userScope() === 'organization'
          ? { ...this.service.storeContext() }
          : {};
      await firstValueFrom(
        this.http
          .post(`${this.mappingsUrl()}/reset`, body)
          .pipe(invalidatesAccountMappings()),
      );
      await this.loadData();
    } catch (e) {
      this.localError.set(parseApiError(e).userMessage);
    }
  }

  async submit(): Promise<{ ref: Record<string, unknown> } | null> {
    const form = this.form();
    form.markAllTouched();
    if (!this.valid()) return null;
    if (this.mappingKeys().length === 0) {
      this.localError.set(KEYS_LOAD_ERROR);
      return null;
    }

    this.submitting.set(true);
    this.localError.set(null);
    if (this.readOnlyForStore()) {
      // r5 H1 — inherited view: it cannot save, so it advances only when the
      // backend says the step is complete (never by counting rows).
      const confirmation = await this.confirmation(true);
      if (confirmation.kind === 'blocked') {
        this.localError.set(confirmation.message);
        this.submitting.set(false);
        return null;
      }
      this.toast.info(confirmation.message);
      const ref = {
        count: this.existingCount(),
        inherited: true,
        completed_at: new Date().toISOString(),
      };
      await this.service.commitStep(this.stepId, ref);
      this.submitting.set(false);
      return { ref };
    }

    // C3: never freeze a grouping / inactive account as «configured».
    const pending = this.stillUnusable(form.getValue());
    if (pending.length > 0) {
      // r5 H7 — name the concepts, so the person knows which rows to fix.
      const labels = new Map(this.mappingKeys().map((k) => [k.key, k.label]));
      const names = pending.map((key) => labels.get(key) ?? key);
      const listed = names.slice(0, 5).join('; ');
      const more = names.length > 5 ? ` y ${names.length - 5} más` : '';
      this.localError.set(
        `Estos conceptos no tienen una cuenta que reciba asientos (sin cuenta, de agrupación, inactiva, inexistente o que no corresponde al concepto): ${listed}${more}. ` +
          'Elige una subcuenta auxiliar para cada uno (o aplica la propuesta) antes de continuar.',
      );
      this.submitting.set(false);
      return null;
    }

    // Non-readOnly path: detect "already configured" before re-PUTing.
    // The form may have been seeded from the prefill / loadData() so the
    // user clicks "Continuar" on data that is already persisted server-side.
    // In that case, skip the PUT, notify, and advance.
    const seeded = form.getValue();
    const seededCount = Object.values(seeded.mappings).filter(
      (v) => v !== null && v !== undefined,
    ).length;
    if (!this.hasChanges(seeded)) {
      // r5 H1 — the toast says what the backend decided, not «configured»
      // while some concept still goes to the suspense account.
      const confirmation = await this.confirmation(false);
      if (confirmation.kind === 'advance' && confirmation.variant === 'warning') {
        this.toast.warning(confirmation.message);
      } else {
        this.toast.info(confirmation.message);
      }
      const ref = {
        count: seededCount,
        completed_at: new Date().toISOString(),
      };
      try {
        await this.service.commitStep(this.stepId, ref);
      } finally {
        this.submitting.set(false);
      }
      return { ref };
    }

    try {
      const value = form.getValue();
      // B9: only the rows that changed versus the server, each with its
      // origin; never a PUT of every key.
      const mappings = changedMappingRows(
        value.mappings,
        this.initial()?.mappings ?? {},
        this.appliedFromProposal(),
      );

      if (mappings.length === 0) {
        // Nothing to save (e.g. a cleared row): the step is just confirmed.
        const ref = { count: seededCount, completed_at: new Date().toISOString() };
        await this.service.commitStep(this.stepId, ref);
        return { ref };
      }

      // Org PUT accepts `store_id` via UpsertAccountMappingDto.store_id;
      // when omitted, the backend defaults to org-level mappings.
      const body = {
        mappings,
        ...(this.service.userScope() === 'organization'
          ? this.service.storeContext()
          : {}),
      };
      await firstValueFrom(
        this.http
          .put(this.mappingsUrl(), body)
          .pipe(invalidatesAccountMappings()),
      );

      // Refresh the read-only prefill so `accounting_mappings` lands in
      // `satisfied_steps` immediately (mirrors the PUC step). Without this the
      // in-session prefill stays stale and downstream screens rely on a manual
      // reload to reflect the just-saved mappings.
      await this.service.loadPrefill(true).catch(() => undefined);

      const ref = {
        count: mappings.length,
        completed_at: new Date().toISOString(),
      };
      await this.service.commitStep(this.stepId, ref);
      return { ref };
    } catch (e) {
      // 409 / "ya existe" — the endpoint is idempotent or the row was
      // created out-of-band. Treat as "already configured" instead of
      // a hard error so the user can advance.
      const parsed = parseApiError(e);
      const isAlreadyExists =
        parsed.errorCode === 'CONFLICT' ||
        parsed.errorCode === 'ALREADY_EXISTS' ||
        (parsed.devMessage ?? '').toLowerCase().includes('ya existe') ||
        (parsed.devMessage ?? '').toLowerCase().includes('already exists');
      if (isAlreadyExists) {
        this.toast.info(
          'Este paso ya está configurado. Avanzando al siguiente paso.',
        );
        const ref = {
          count: this.existingCount() || seededCount,
          completed_at: new Date().toISOString(),
        };
        try {
          await this.service.commitStep(this.stepId, ref);
        } finally {
          this.submitting.set(false);
        }
        return { ref };
      }
      this.localError.set(parsed.userMessage);
      return null;
    } finally {
      this.submitting.set(false);
    }
  }
}
