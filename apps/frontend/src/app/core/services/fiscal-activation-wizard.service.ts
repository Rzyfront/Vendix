import { Injectable, computed, inject, signal } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { firstValueFrom } from 'rxjs';

import { environment } from '../../../environments/environment';
import { AuthFacade } from '../store/auth/auth.facade';
import {
  buildFiscalWizardSequence,
  FiscalArea,
  FiscalStatusBlock,
  FiscalStatusReadResult,
  FiscalWizardStepId,
  FiscalStatusScope,
  fiscalAreaHasPendingSignal,
  fiscalStatusScopeFor,
} from '../models/fiscal-status.model';
import { FiscalPendingService } from './fiscal-pending.service';
import { PendingItem } from '../models/fiscal-pending.model';
import { WizardPrefill } from '../models/wizard-prefill.model';
import { DEFAULT_ERROR_MESSAGE } from '../utils/error-messages';
import { NETWORK_ERROR_MESSAGE } from '../utils/api-error-handler';
import { parseApiError, type ApiMissingItem } from '../utils/parse-api-error';

/**
 * Server-side confirmation, per area, of which wizard steps the backend
 * considers still missing when `finalize()` rejects with
 * `FISCAL_STATUS_INCOMPLETE`. Mirrors `details.missing_steps`
 * (`Record<FiscalArea, FiscalWizardStepId[]>`).
 */
export type FinalizeMissingSteps = Partial<
  Record<FiscalArea, FiscalWizardStepId[]>
>;

/** Legal-data draft keys, scoped to user + organization + store. */
const FISCAL_WIZARD_DRAFT_PREFIX = 'vendix:fiscal-wizard-draft:v2:';
/** Pre-v2 keys carried no tenant identity; they are purged, never read. */
const LEGACY_FISCAL_WIZARD_DRAFT_PREFIX = 'vendix:fiscal-wizard-draft:';

/** W-05 · DT-83: terminar el asistente sin elegir ninguna área. */
export const FISCAL_AREAS_REQUIRED_MESSAGE =
  'Elige al menos un área fiscal (por ejemplo facturación electrónica) para continuar.';

@Injectable({
  providedIn: 'root',
})
export class FiscalActivationWizardService {
  private readonly http = inject(HttpClient);
  private readonly authFacade = inject(AuthFacade);
  private readonly pendingService = inject(FiscalPendingService);

  readonly selectedAreas = signal<FiscalArea[]>([]);
  readonly currentStepIndex = signal(0);
  readonly lastStatus = signal<FiscalStatusReadResult | null>(null);
  readonly targetStoreId = signal<number | null>(null);
  readonly loading = signal(false);
  readonly submitting = signal(false);
  readonly error = signal<string | null>(null);
  private readonly missingOfError = signal<ApiMissingItem[]>([]);
  /**
   * «Qué falta y cómo completarlo» del último error (`FISCAL_PROCESS_NOT_READY`).
   * Vacío cuando no hay error o el error no trae lista.
   */
  readonly errorMissing = computed(() =>
    this.error() ? this.missingOfError() : [],
  );
  /**
   * Aggregated read-only snapshot of every existing tenant source the wizard
   * would otherwise ask the user to re-enter. Populated by {@link loadPrefill}
   * (single GET to `/wizard-prefill`) and consumed by step components to seed
   * their initial form values without re-hitting the canonical endpoints.
   *
   * `null` until the first call — components must guard reads with
   * `?.<field>`. Step components no longer fire their own N+1 GETs; they
   * subscribe to this signal and to {@link effectiveSatisfiedSteps} instead.
   */
  readonly prefill = signal<WizardPrefill | null>(null);
  readonly prefillLoading = signal(false);

  /**
   * Populated only when the last `finalize()` failed with
   * `FISCAL_STATUS_INCOMPLETE`. Lets the validation step highlight the exact
   * rows the backend still rejects (server-side confirmation, layered on top
   * of the prefill/satisfied-driven rows). Reset to `{}` on every finalize
   * attempt so stale highlights never linger.
   */
  readonly finalizeMissingSteps = signal<FinalizeMissingSteps>({});

  /**
   * F5-R12: avisos («Así no va a funcionar la emisión») que cada paso dejó al
   * guardarse con datos incompletos o inválidos. El stepper marca el paso
   * «Con pendientes» mientras haya avisos; nunca «Hecho».
   */
  readonly stepWarnings = signal<Partial<Record<FiscalWizardStepId, string[]>>>({});

  /** Pendientes que respondió el último `finalize` (F5-R3, R13). */
  readonly finalizePending = signal<PendingItem[]>([]);

  /**
   * Scope of the **logged-in user**, used to decide which API surface to hit
   * (`/store/*` vs `/organization/*`). This is intentionally distinct from
   * `lastStatus()?.fiscal_scope`, which describes where the *organization*
   * keeps its fiscal data (STORE vs ORGANIZATION) — that value must NOT be
   * used to route HTTP calls, otherwise a STORE_ADMIN can end up hitting
   * `/organization/*` and being rejected by the DomainScopeGuard with 403.
   *
   * Lowercase to plug directly into URL segments.
   */
  readonly userScope = computed<FiscalStatusScope>(() =>
    fiscalStatusScopeFor(this.authFacade.selectedAppType()),
  );

  readonly stepSequence = computed(() =>
    buildFiscalWizardSequence(this.selectedAreas()),
  );
  readonly currentStep = computed<FiscalWizardStepId | null>(
    () => this.stepSequence()[this.currentStepIndex()] ?? null,
  );
  readonly fiscalDataOwner = computed<'organization' | 'store'>(() =>
    this.lastStatus()?.fiscal_scope === 'ORGANIZATION'
      ? 'organization'
      : 'store',
  );
  readonly isInheritedOrganizationConfig = computed(
    () => this.userScope() === 'store' && this.fiscalDataOwner() === 'organization',
  );
  readonly requiresTargetStore = computed(
    () => this.userScope() === 'organization' && this.fiscalDataOwner() === 'store',
  );
  readonly effectiveFiscalStatus = computed<FiscalStatusBlock | null>(() => {
    const last = this.lastStatus();
    const storeStatuses = last?.store_statuses || [];
    if (storeStatuses.length > 0) {
      const targetId =
        this.targetStoreId() ?? storeStatuses[0]?.store_id ?? null;
      return (
        storeStatuses.find((store) => store.store_id === targetId)
          ?.fiscal_status || null
      );
    }
    return this.authFacade.fiscalStatus();
  });
  readonly activeWizard = computed(() => {
    const status = this.effectiveFiscalStatus();
    if (!status) return null;

    const selected = this.selectedAreas();
    const activeArea =
      selected.find((area) => status[area]?.state === 'WIP') ??
      selected[0] ??
      (Object.keys(status) as FiscalArea[]).find(
        (area) => status[area]?.state === 'WIP',
      ) ??
      null;

    return activeArea ? (status[activeArea]?.wizard ?? null) : null;
  });
  readonly completedSteps = computed(
    () => this.activeWizard()?.completed_steps ?? [],
  );
  readonly stepRefs = computed<Record<string, unknown>>(
    () => this.activeWizard()?.step_refs ?? {},
  );
  readonly fiscalContextKey = computed(
    () =>
      `${this.userScope()}:${this.lastStatus()?.fiscal_scope ?? 'STORE'}:${this.targetStoreId() ?? 'none'}`,
  );
  readonly progressLabel = computed(
    () =>
      `${Math.min(this.currentStepIndex() + 1, this.stepSequence().length)}/${this.stepSequence().length}`,
  );

  /**
   * Union of three sources of "this step is already covered":
   *
   * 1. `prefill.satisfied_steps` — backend preflight detected existing data
   *    (legal_data row, dian_config, puc accounts, fiscal_period, taxes,
   *    mappings, initial inventory transactions, payroll config flag).
   * 2. `completedSteps()` — steps the user already marked completed inside an
   *    in-progress wizard (fiscal_status wizard.completed_steps).
   * 3. `fiscalAreaHasPendingSignal()` — detector signals for the current area
   *    set, so a step that the detector already validates is treated as
   *    satisfied even before the user touches it.
   *
   * Consumed by `restoreWizardFromCurrentStatus()` to position the cursor on
   * the first unsatisfied step instead of always starting at the beginning.
   */
  readonly effectiveSatisfiedSteps = computed<FiscalWizardStepId[]>(() => {
    const acc = new Set<FiscalWizardStepId>();
    this.prefill()?.satisfied_steps?.forEach((step) => acc.add(step));
    this.completedSteps().forEach((step) => acc.add(step));

    const status = this.effectiveFiscalStatus();
    if (status) {
      const areas =
        this.selectedAreas().length > 0
          ? this.selectedAreas()
          : (Object.keys(status) as FiscalArea[]);
      for (const area of areas) {
        if (fiscalAreaHasPendingSignal(area, status[area])) {
          // Area-pending signals are coarse ("the org hits the threshold");
          // treat the lightweight legal/identity anchors as satisfied so the
          // wizard doesn't ask the user to retype what the detector already
          // validated.
          acc.add('legal_data');
          if (area !== 'payroll') {
            acc.add('dian_config');
            acc.add('default_taxes');
          }
        }
      }
    }
    return Array.from(acc);
  });

  /**
   * Wizard steps backed by a concrete tenant datum. Their stepper ✓ must track
   * the backend's real `prefill.satisfied_steps` — never the optimistic union
   * in {@link effectiveSatisfiedSteps} — so a data step never reads as complete
   * while the backend still reports it missing. Non-data steps
   * (`area_selection`, `validation`) are intentionally excluded and keep the
   * stepper's cursor-driven ✓.
   */
  private readonly dataSteps: ReadonlySet<FiscalWizardStepId> =
    new Set<FiscalWizardStepId>([
      'legal_data',
      'dian_config',
      'puc',
      'accounting_period',
      'default_taxes',
      'accounting_mappings',
      'initial_inventory',
      'payroll_config',
    ]);

  /** Registra (o limpia, con `[]`) los avisos con que quedó un paso. */
  setStepWarnings(step: FiscalWizardStepId, warnings: readonly string[]): void {
    this.stepWarnings.update((current) => {
      const next = { ...current };
      if (warnings.length) next[step] = [...warnings];
      else delete next[step];
      return next;
    });
  }

  /** Avanza un paso sin guardar (el paso quedó incompleto: sigue «Con pendientes»). */
  skipStep(): void {
    this.currentStepIndex.update((index) =>
      Math.min(index + 1, this.stepSequence().length - 1),
    );
  }

  /** True when the step is backed by a concrete datum (see {@link dataSteps}). */
  isDataStep(step: FiscalWizardStepId): boolean {
    return this.dataSteps.has(step);
  }

  /**
   * Data steps the backend confirms as satisfied via `prefill.satisfied_steps`
   * (source of truth), with the optimistic union deliberately excluded. Feeds
   * the stepper's explicit ✓ and the restore cursor so genuinely-missing data
   * steps are never marked complete or skipped.
   */
  readonly realSatisfiedDataSteps = computed<ReadonlySet<FiscalWizardStepId>>(
    () => {
      const satisfied = this.prefill()?.satisfied_steps ?? [];
      return new Set(satisfied.filter((step) => this.dataSteps.has(step)));
    },
  );

  async loadStatus(): Promise<FiscalStatusReadResult> {
    this.loading.set(true);
    this.error.set(null);
    try {
      const result = await firstValueFrom(this.http.get(`${this.baseUrl()}`));
      const data = this.unwrap<FiscalStatusReadResult>(result);
      this.lastStatus.set(data);
      if (data.store_statuses?.length && this.targetStoreId() === null) {
        this.targetStoreId.set(data.store_statuses[0].store_id);
      }
      this.authFacade.patchFiscalStatus(data.fiscal_status);
      return data;
    } catch (error: any) {
      this.setError(error);
      throw error;
    } finally {
      this.loading.set(false);
    }
  }

  /**
   * Single GET to `wizard-prefill` replaces the previous N+1 pattern (one
   * per step component). Idempotent: if a prefill is already loaded for the
   * current `targetStoreId` the cached value is returned without an HTTP
   * roundtrip, so multiple consumers (step components reacting to the same
   * effect) never duplicate the call.
   */
  async loadPrefill(force = false): Promise<WizardPrefill> {
    const current = this.prefill();
    if (current && !force) {
      // Already loaded for the current store context — short-circuit.
      return current;
    }
    this.prefillLoading.set(true);
    try {
      const query = this.storeQuery();
      const result = await firstValueFrom(
        this.http.get(`${this.baseUrl()}/wizard-prefill${query}`),
      );
      const data = this.unwrap<WizardPrefill>(result);
      this.prefill.set(data);
      return data;
    } catch (error: any) {
      this.setError(error);
      // Surface the error but keep the wizard usable (empty prefill is
      // non-fatal — steps just fall back to their default empty forms).
      throw error;
    } finally {
      this.prefillLoading.set(false);
    }
  }

  /**
   * Reposition the wizard cursor on the first step of the current
   * `stepSequence()` that is NOT covered by `effectiveSatisfiedSteps()`.
   *
   * Falls back to the WIP wizard's `current_step` if no prefill is
   * available yet, so legacy callers (e.g. fiscal-management-panel
   * store switcher) keep working without a prefill call.
   */
  restoreWizardFromCurrentStatus(): void {
    const status = this.effectiveFiscalStatus();
    if (!status) return;

    const wipArea = (Object.keys(status) as FiscalArea[]).find(
      (area) => status[area]?.state === 'WIP',
    );
    if (!wipArea) return;

    const wizard = status[wipArea].wizard;
    this.selectedAreas.set(
      wizard.selected_areas?.length ? wizard.selected_areas : [wipArea],
    );

    const sequence = this.stepSequence();
    if (sequence.length === 0) return;

    // Cursor satisfaction is split by step kind:
    //   • DATA steps trust the backend's real `prefill.satisfied_steps` so the
    //     cursor never skips a genuinely-missing datum (the root of the false
    //     ✓); a data step only counts as satisfied when the backend confirms
    //     it, not when the optimistic union merely infers it.
    //   • NON-DATA steps (area_selection) keep the optimistic union so the
    //     cursor doesn't get stuck re-asking an already-made choice.
    // With no prefill loaded yet, every step falls back to the optimistic
    // union — byte-for-byte the previous (legacy) restore behavior.
    const prefill = this.prefill();
    const optimistic = new Set(this.effectiveSatisfiedSteps());
    const realSatisfied = this.realSatisfiedDataSteps();
    const isSatisfiedForCursor = (step: FiscalWizardStepId): boolean =>
      prefill && this.dataSteps.has(step)
        ? realSatisfied.has(step)
        : optimistic.has(step);

    const firstUnsatisfied = sequence.find(
      (step) => !isSatisfiedForCursor(step),
    );

    if (firstUnsatisfied) {
      const targetIndex = sequence.indexOf(firstUnsatisfied);
      this.currentStepIndex.set(
        targetIndex >= 0
          ? targetIndex
          : sequence.length - 1,
      );
      return;
    }

    // Every step is already satisfied: park the cursor on the last step so
    // the user lands on the "Finalizar activación" CTA instead of a
    // confusing blank form. If we don't have a prefill yet (legacy flow),
    // fall back to the wizard's recorded current_step.
    if (!prefill) {
      const currentStep = wizard.current_step || wizard.step_sequence[0];
      const index = sequence.indexOf(currentStep);
      this.currentStepIndex.set(index >= 0 ? index : 0);
      return;
    }
    this.currentStepIndex.set(sequence.length - 1);
  }

  /**
   * Public cursor setter used by the validation step's "Volver a {paso}" CTA.
   * Resolves the step's position inside the current `stepSequence()` and only
   * moves the cursor when the step actually belongs to the sequence, so an
   * out-of-scope step id is a safe no-op.
   */
  goToStep(step: FiscalWizardStepId): void {
    const index = this.stepSequence().indexOf(step);
    if (index >= 0) {
      this.currentStepIndex.set(index);
    }
  }

  async startWizard(areas: FiscalArea[]): Promise<FiscalStatusReadResult> {
    const selected = Array.from(new Set(areas));
    if (selected.length === 0) {
      this.error.set(FISCAL_AREAS_REQUIRED_MESSAGE);
      throw new Error(FISCAL_AREAS_REQUIRED_MESSAGE);
    }
    this.selectedAreas.set(selected);
    this.currentStepIndex.set(1);
    this.submitting.set(true);
    this.error.set(null);
    try {
      const area = selected[0] ?? 'invoicing';
      const result = await firstValueFrom(
        this.http.post(`${this.baseUrl()}/${area}/start-wizard`, {
          selected_areas: selected,
          ...this.storeContext(),
        }),
      );
      const data = this.unwrap<FiscalStatusReadResult>(result);
      this.lastStatus.set(data);
      this.authFacade.patchFiscalStatus(data.fiscal_status);
      return data;
    } catch (error: any) {
      this.setError(error);
      throw error;
    } finally {
      this.submitting.set(false);
    }
  }

  async commitStep(
    step: FiscalWizardStepId,
    ref: Record<string, unknown> = {},
  ): Promise<void> {
    this.submitting.set(true);
    this.error.set(null);
    try {
      const area = this.selectedAreas()[0] ?? 'invoicing';
      const result = await firstValueFrom(
        this.http.post(`${this.baseUrl()}/${area}/mark-step-completed`, {
          step,
          ref,
          ...this.storeContext(),
        }),
      );
      const response = this.unwrap<FiscalStatusReadResult>(result);
      this.lastStatus.set(response);
      this.authFacade.patchFiscalStatus(response.fiscal_status);
      this.currentStepIndex.update((index) =>
        Math.min(index + 1, this.stepSequence().length - 1),
      );
    } catch (error: any) {
      this.setError(error);
      throw error;
    } finally {
      this.submitting.set(false);
    }
  }

  async finalize(): Promise<FiscalStatusReadResult> {
    return this.postFinalize(
      this.selectedAreas()[0] ?? 'invoicing',
      this.selectedAreas(),
    );
  }

  /**
   * Finaliza UNA sola área sin depender de `selectedAreas()`. Lo usa el
   * asistente de activación de facturación para cerrar `invoicing` cuando la
   * habilitación DIAN real ya está en producción (única fuente de verdad).
   */
  async finalizeArea(area: FiscalArea): Promise<FiscalStatusReadResult> {
    return this.postFinalize(area, [area]);
  }

  private async postFinalize(
    area: FiscalArea,
    selectedAreas: FiscalArea[],
  ): Promise<FiscalStatusReadResult> {
    this.submitting.set(true);
    this.error.set(null);
    this.finalizeMissingSteps.set({});
    try {
      const result = await firstValueFrom(
        this.http.post(`${this.baseUrl()}/${area}/finalize`, {
          selected_areas: selectedAreas,
          ...this.storeContext(),
        }),
      );
      const data = this.unwrap<FiscalStatusReadResult>(result);
      this.lastStatus.set(data);
      this.authFacade.patchFiscalStatus(data.fiscal_status);
      // F5: terminar ya no falla por pasos faltantes; la respuesta trae lo
      // que queda pendiente y es la misma lista que verá Operación fiscal.
      this.finalizePending.set(data.pending ?? []);
      this.pendingService.setFromFinalize(data.pending);
      // Activation succeeded: the legal-data draft is now committed server-side,
      // so the local UX draft is stale and must be dropped for this context.
      this.clearWizardDraft();
      return data;
    } catch (error: any) {
      // FISCAL_STATUS_INCOMPLETE carries `details.missing_steps` — capture it
      // so the validation step can surface server-side confirmation of the
      // exact pending steps, then set a clear, non-generic banner message.
      const parsed = parseApiError(error);
      if (parsed.errorCode === 'FISCAL_STATUS_INCOMPLETE') {
        const missing = parsed.details?.missing_steps;
        this.finalizeMissingSteps.set(
          missing && typeof missing === 'object'
            ? (missing as FinalizeMissingSteps)
            : {},
        );
        this.error.set(
          'No se puede activar: faltan pasos por completar.',
        );
        // Refresh the cached prefill in the background so the next time the
        // user re-enters the validation step the row state reflects the
        // current backend truth (e.g. a step they just persisted will now
        // show as DONE). Fire-and-forget — finalize()'s caller doesn't
        // block on this; the validation rows already trust the 409 details
        // for this turn.
        void this.loadPrefill(true).catch(() => undefined);
      } else {
        this.setError(error);
      }
      throw error;
    } finally {
      this.submitting.set(false);
    }
  }

  async deactivate(area: FiscalArea): Promise<FiscalStatusReadResult> {
    const result = await firstValueFrom(
      this.http.post(`${this.baseUrl()}/${area}/deactivate`, {
        ...this.storeContext(),
      }),
    );
    const data = this.unwrap<FiscalStatusReadResult>(result);
    this.lastStatus.set(data);
    this.authFacade.patchFiscalStatus(data.fiscal_status);
    // Deactivating the area resets the wizard — discard the local form draft so
    // a future re-activation starts from prefill, not from a stale draft.
    this.clearWizardDraft();
    return data;
  }

  async checkIrreversibility(area: FiscalArea): Promise<{
    locked: boolean;
    reasons: string[];
  }> {
    const query = this.storeQuery();
    const result = await firstValueFrom(
      this.http.get(`${this.baseUrl()}/${area}/irreversibility-check${query}`),
    );
    return this.unwrap(result);
  }

  private baseUrl(): string {
    return `${environment.apiUrl}/${this.userScope()}/settings/fiscal-status`;
  }

  /**
   * Returns `{ store_id }` when the logged-in user is ORG_ADMIN and a target
   * store has been selected. Generic name (no "Body" suffix) because step
   * components also spread this into POST/PATCH bodies for canonical
   * endpoints (e.g. dian-config, account-mappings) where the backend
   * requires `store_id` to resolve a concrete row on tables anchored to a
   * store.
   */
  storeContext(): { store_id?: number } {
    return this.requiresTargetStore() && this.targetStoreId() !== null
      ? { store_id: this.targetStoreId()! }
      : {};
  }

  storeQuery(prefix: '?' | '&' = '?'): string {
    const context = this.storeContext();
    return context.store_id ? `${prefix}store_id=${context.store_id}` : '';
  }

  // ── Wizard form draft (localStorage) ──────────────────────
  /**
   * Per-context localStorage key for the in-progress legal-data form draft.
   * Keyed by {@link fiscalContextKey} so the draft for a STORE context never
   * leaks into an ORGANIZATION context (or another target store). The draft is
   * a best-effort UX convenience (survives an accidental reload / navigation),
   * NOT a source of truth — the canonical write path is still the fiscal-data
   * PATCH in the legal-data step.
   */
  private draftKey(): string | null {
    // The fiscal context alone (`store:STORE:none`) is identical for every
    // store admin, so the key must also carry the tenant and the user: without
    // them a draft typed in one tenant (e.g. the platform's own RUT) was
    // restored over another tenant's legal data in the same browser.
    const user_id = this.authFacade.userId();
    const organization_id = this.authFacade.userOrganization()?.id ?? null;
    const store_id = this.authFacade.userStore()?.id ?? null;
    if (!user_id || !organization_id) return null;
    return (
      `${FISCAL_WIZARD_DRAFT_PREFIX}u${user_id}:o${organization_id}:s${store_id ?? 'none'}:` +
      this.fiscalContextKey()
    );
  }

  /**
   * Drops drafts saved under the legacy tenant-less key format. Those entries
   * may hold another tenant's data, so they are never read back.
   */
  private purgeLegacyDrafts(): void {
    for (let i = localStorage.length - 1; i >= 0; i--) {
      const key = localStorage.key(i);
      if (
        key?.startsWith(LEGACY_FISCAL_WIZARD_DRAFT_PREFIX) &&
        !key.startsWith(FISCAL_WIZARD_DRAFT_PREFIX)
      ) {
        localStorage.removeItem(key);
      }
    }
  }

  /** Persist the current legal-data form value for the active fiscal context. */
  saveWizardDraft(value: Record<string, unknown>): void {
    if (typeof localStorage === 'undefined') return;
    const key = this.draftKey();
    if (!key) return;
    try {
      localStorage.setItem(key, JSON.stringify(value));
    } catch {
      // Quota / serialization failures are non-fatal: the draft is optional.
    }
  }

  /**
   * Read back a previously saved draft for the active fiscal context. Returns
   * `null` when there is no draft, when storage is unavailable, or when the
   * stored payload is corrupt (in which case the bad entry is cleared).
   */
  hydrateWizardDraft<T = Record<string, unknown>>(): T | null {
    if (typeof localStorage === 'undefined') return null;
    const key = this.draftKey();
    if (!key) return null;
    try {
      this.purgeLegacyDrafts();
      const raw = localStorage.getItem(key);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' ? (parsed as T) : null;
    } catch {
      this.clearWizardDraft();
      return null;
    }
  }

  /** Drop the saved draft for the active fiscal context. */
  clearWizardDraft(): void {
    if (typeof localStorage === 'undefined') return;
    const key = this.draftKey();
    if (!key) return;
    try {
      localStorage.removeItem(key);
    } catch {
      // Ignore: nothing actionable if removal fails.
    }
  }

  private unwrap<T>(response: unknown): T {
    const payload = response as any;
    return (payload?.data ?? payload) as T;
  }

  /**
   * Guarda el error del asistente: el mensaje en español del código (FQ2 ·
   * W-05) y, si trae, la lista de pendientes. Nunca el texto crudo de Nest en
   * inglés ni `Http failure response…`.
   */
  private setError(error: any): void {
    this.missingOfError.set(parseApiError(error).missing ?? []);
    this.error.set(this.messageFromError(error));
  }

  private messageFromError(error: any): string {
    if (error?.status === 0) return NETWORK_ERROR_MESSAGE;
    const parsed = parseApiError(error);
    if (
      parsed.errorCode === 'FISCAL_STATUS_WIZARD_STEP_INVALID' &&
      /fiscal area/i.test(parsed.devMessage ?? '')
    ) {
      return FISCAL_AREAS_REQUIRED_MESSAGE;
    }
    if (parsed.userMessage !== DEFAULT_ERROR_MESSAGE) {
      return parsed.userMessage;
    }
    return 'No fue posible actualizar el manejo fiscal.';
  }
}
