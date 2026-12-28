import { Component, OnInit, computed, inject, signal } from '@angular/core';
import { CommonModule } from '@angular/common';

import { FiscalActivationWizardService } from '../../../../core/services/fiscal-activation-wizard.service';
import {
  FISCAL_STEP_LABELS,
  FISCAL_STEP_ORDER,
  FiscalArea,
  FiscalWizardStepId,
  REQUIRED_STEPS_BY_AREA,
} from '../../../../core/models/fiscal-status.model';
import { FiscalWizardStepHost } from '../wizard-step.contract';
import {
  AREA_PENDING_FAMILIES,
  pendingHeading,
} from '../../../../core/models/fiscal-pending.model';
import { IconComponent } from '../../icon/icon.component';
import { parseApiError } from '../../../../core/utils/parse-api-error';
import { FiscalPendingService } from '../../../../core/services/fiscal-pending.service';
import { FiscalPendingListComponent } from '../../fiscal-pending-list/fiscal-pending-list.component';

interface ValidationRow {
  step: FiscalWizardStepId;
  label: string;
  completed: boolean;
  summary: string;
  /** Specific, human-readable reason a pending step is incomplete. */
  reason: string;
  /** Server-side confirmation (FISCAL_STATUS_INCOMPLETE) that this step is missing. */
  serverFlagged: boolean;
}

@Component({
  selector: 'app-fiscal-validation-step',
  standalone: true,
  imports: [CommonModule, IconComponent, FiscalPendingListComponent],
  template: `
    <div class="validation-step">
      <div class="validation-list">
        @for (row of rows(); track row.step) {
          <div
            class="validation-row"
            [class.validation-row--missing]="!row.completed"
            [class.validation-row--flagged]="row.serverFlagged"
          >
            <span class="validation-state">
              @if (row.completed) {
                <app-icon name="check" [size]="14"></app-icon>
              } @else {
                <app-icon name="alert-circle" [size]="14"></app-icon>
              }
            </span>
            <div class="validation-row__body">
              <strong>{{ row.label }}</strong>
              @if (row.completed) {
                <small>{{ row.summary }}</small>
              } @else {
                <small class="validation-row__reason">{{ row.reason }}</small>
              }
            </div>
            @if (!row.completed) {
              <button
                type="button"
                class="validation-row__cta"
                (click)="goTo(row.step)"
                [attr.aria-label]="'Volver a ' + row.label"
              >
                <app-icon name="arrow-left" [size]="14"></app-icon>
                <span>Volver a {{ row.label }}</span>
              </button>
            }
          </div>
        }
      </div>

      @if (pendingItems().length) {
        <!-- F5-R13: lo que falta para emitir, agrupado por área; cada ítem
             lleva a donde se resuelve. Es la misma lista de Operación fiscal. -->
        <section class="pending-block" data-testid="fiscal-validation-pending">
          <h2 class="pending-block__title">{{ pendingTitle() }}</h2>
          <app-fiscal-pending-list [items]="pendingItems()" />
        </section>
      }

      @if (hasPending()) {
        <div
          class="step-warning"
          role="status"
          aria-live="polite"
          data-testid="fiscal-validation-can-finish"
        >
          <app-icon name="info" [size]="16"></app-icon>
          <div class="step-warning__body">
            <strong>{{ canFinishText }}</strong>
          </div>
        </div>
      }

      @if (localError()) {
        <p class="step-error" role="alert" aria-live="assertive">
          {{ localError() }}
        </p>
      }
    </div>
  `,
  styles: [
    `
      .validation-step {
        display: flex;
        flex-direction: column;
        gap: 0.75rem;
      }
      .validation-list {
        display: grid;
        gap: 0.6rem;
      }
      .pending-block {
        display: flex;
        flex-direction: column;
        gap: 0.6rem;
      }
      .pending-block__title {
        margin: 0;
        color: var(--color-text-primary);
        font-size: 0.95rem;
        font-weight: 700;
      }
      .validation-row {
        display: flex;
        align-items: flex-start;
        gap: 0.7rem;
        padding: 0.85rem;
        border: 1px solid var(--color-border);
        border-radius: 0.5rem;
        background: var(--color-surface);
      }
      .validation-row__body {
        display: flex;
        flex-direction: column;
        gap: 0.2rem;
        flex: 1 1 auto;
        min-width: 0;
      }
      .validation-row__reason {
        color: var(--color-warning) !important;
        font-weight: 600;
      }
      .validation-row__cta {
        flex: 0 0 auto;
        min-height: 44px;
        display: inline-flex;
        align-items: center;
        gap: 0.35rem;
        padding: 0.45rem 0.7rem;
        border: 1px solid var(--color-border);
        border-radius: 0.45rem;
        background: var(--color-surface);
        color: var(--vx-primary-text, var(--color-primary));
        font: inherit;
        font-size: 0.82rem;
        font-weight: 700;
        cursor: pointer;
        white-space: nowrap;
      }
      .validation-row__cta:hover {
        background: color-mix(
          in srgb,
          var(--color-primary) 8%,
          var(--dark-paper, #ffffff)
        );
      }
      .validation-row__cta:focus-visible {
        outline: 2px solid var(--color-primary);
        outline-offset: 2px;
      }
      .validation-state {
        flex: 0 0 auto;
        display: grid;
        place-items: center;
        width: 1.45rem;
        height: 1.45rem;
        border-radius: 999px;
        background: color-mix(
          in srgb,
          var(--color-success) 14%,
          var(--dark-paper, #ffffff)
        );
        color: var(--color-success);
      }
      .validation-row--missing .validation-state {
        background: color-mix(
          in srgb,
          var(--color-warning) 14%,
          var(--dark-paper, #ffffff)
        );
        color: var(--color-warning);
      }
      .validation-row--flagged {
        border-color: var(--color-destructive);
        background: color-mix(
          in srgb,
          var(--color-destructive) 5%,
          var(--dark-paper, #ffffff)
        );
      }
      .validation-row strong {
        display: block;
        font-size: 0.95rem;
        color: var(--color-text-primary);
      }
      .validation-row small {
        color: var(--color-text-secondary);
        font-size: 0.85rem;
        line-height: 1.25rem;
      }
      .step-warning {
        display: flex;
        align-items: flex-start;
        gap: 0.6rem;
        padding: 0.85rem 1rem;
        margin: 0;
        border: 1px solid #fcd34d;
        border-radius: 0.5rem;
        background: var(--color-warning-50, #fffbeb);
        color: var(--color-warning);
      }
      .step-warning__body {
        display: flex;
        flex-direction: column;
        gap: 0.2rem;
      }
      .step-warning__body strong {
        display: block;
        font-size: 0.9rem;
        color: var(--color-warning);
      }
      .step-warning__body small {
        display: block;
        font-size: 0.8rem;
        line-height: 1.35;
        color: var(--dark-ink-warning, #78350f);
      }
      .step-warning app-icon {
        flex: 0 0 auto;
        color: var(--color-warning);
      }
      .step-error {
        margin: 0;
        font-size: 0.85rem;
        color: var(--color-destructive);
      }
      @media (max-width: 560px) {
        .validation-row {
          flex-wrap: wrap;
        }
        .validation-row__cta {
          width: 100%;
          justify-content: center;
        }
      }
    `,
  ],
})
export class FiscalValidationStepComponent
  implements FiscalWizardStepHost, OnInit
{
  private readonly service = inject(FiscalActivationWizardService);
  private readonly pending = inject(FiscalPendingService);

  readonly stepId: FiscalWizardStepId = 'validation';
  readonly submitting = signal(false);
  readonly localError = signal<string | null>(null);

  /** F5-R13: texto fijo de la spec. */
  readonly canFinishText =
    'Puedes terminar ahora. La emisión electrónica empieza a funcionar cuando completes lo pendiente.';

  /**
   * Pendientes de emisión que manda el backend (una sola fuente, DT-5), solo
   * de las áreas elegidas en este asistente (fix P3-2).
   */
  readonly pendingItems = computed(() => {
    const families = this.service
      .selectedAreas()
      .flatMap((area) => AREA_PENDING_FAMILIES[area] ?? []);
    return this.pending.itemsFor(families);
  });

  /** Fix P3-1: el encabezado alarmante solo cuando algo bloquea la emisión. */
  readonly pendingTitle = computed(() => pendingHeading(this.pendingItems()));

  /** True while the on-enter prefill refresh is in flight. */
  readonly refreshing = signal(false);

  private readonly stepLabels = FISCAL_STEP_LABELS;

  /**
   * The validation step is the wizard's final screen. Earlier steps mark
   * themselves complete optimistically (commitStep) but only some refresh the
   * read-only prefill snapshot, so on entry `prefill.satisfied_steps` can be
   * stale — which rendered already-completed modules as "missing" until a
   * manual page reload. Force a fresh prefill read on enter so the page mirrors
   * the real backend state (same effect as reloading) without the reload.
   */
  ngOnInit(): void {
    this.refreshing.set(true);
    void Promise.all([
      this.service.loadPrefill(true).catch(() => undefined),
      this.pending
        .refresh(this.service.userScope(), this.service.storeContext().store_id ?? null)
        .catch(() => undefined),
    ]).finally(() => this.refreshing.set(false));
  }

  readonly requiredSteps = computed<FiscalWizardStepId[]>(() => {
    const acc = new Set<FiscalWizardStepId>();
    this.service.selectedAreas().forEach((area) => {
      REQUIRED_STEPS_BY_AREA[area]
        .filter((s) => s !== 'validation' && s !== 'area_selection')
        .forEach((s) => acc.add(s));
    });

    // Union with any step the backend explicitly flagged as missing on the
    // last `finalize()` 409 (`details.missing_steps`). The frontend's
    // `REQUIRED_STEPS_BY_AREA` and the backend's `REQUIRED_STEPS_BY_FISCAL_AREA`
    // are two copies of the same contract; if they ever drift, a server-flagged
    // step that the frontend doesn't list would otherwise be swallowed — the
    // user would see the generic "faltan pasos" banner with no actionable row
    // to navigate to. Folding the flagged steps in here guarantees every 409
    // missing step renders as a navigable row, regardless of contract drift.
    const missingByArea = this.service.finalizeMissingSteps();
    (Object.keys(missingByArea) as FiscalArea[]).forEach((area) => {
      (missingByArea[area] ?? [])
        .filter((s) => s !== 'validation' && s !== 'area_selection')
        .forEach((s) => acc.add(s));
    });

    // Keep the rows in the canonical wizard order so the list reads top-to-bottom
    // the same way the stepper does, instead of selection/insertion order.
    return FISCAL_STEP_ORDER.filter((step) => acc.has(step));
  });

  /**
   * Source of truth for "this step is complete" in the validation view. We do
   * NOT trust the service-level `effectiveSatisfiedSteps()` here: that signal
   * mixes optimistic wizard state (completedSteps, detector signals) with
   * prefill data, and the optimistic half caused the user to see green
   * checkmarks for steps whose real backing data was missing — only to hit
   * `FISCAL_STATUS_INCOMPLETE` (409) on `finalize()`.
   *
   * Priority for the row state (highest precedence first):
   *  1. `finalizeMissingSteps` (server-side 409 confirmation) → always PENDING.
   *  2. `prefill.satisfied_steps` (backend read-only truth) → DONE if present.
   *  3. `wizard.completed_steps` (in-session optimistic) → DONE as a last
   *     resort, but only if the prefill snapshot is missing the relevant
   *     section (legacy callers / prefill not yet loaded). The reason copy
   *     still points at the prefill gap so the user knows to re-check.
   */
  readonly rows = computed<ValidationRow[]>(() => {
    const prefill = this.service.prefill();
    const prefillSatisfied = new Set(prefill?.satisfied_steps ?? []);
    const wizardCompleted = new Set(this.service.completedSteps());

    // Server-side 409 confirmation, flattened across selected areas. Once the
    // backend has explicitly said "this step is missing" we trust it over any
    // optimistic signal — period.
    const flagged = new Set<FiscalWizardStepId>();
    const missingByArea = this.service.finalizeMissingSteps();
    (Object.keys(missingByArea) as FiscalArea[]).forEach((area) => {
      (missingByArea[area] ?? []).forEach((s) => flagged.add(s));
    });

    const refs = this.service.stepRefs() as Record<
      string,
      Record<string, unknown> | undefined
    >;

    return this.requiredSteps().map((step) => {
      const ref = refs[step];
      const completedAt =
        ref && typeof ref['completed_at'] === 'string'
          ? (ref['completed_at'] as string).slice(0, 10)
          : null;

      // 1) Server-confirmed missing → always pending, regardless of any other
      //    optimistic signal. This is what the user complained about: the row
      //    looked green, finalize() rejected it, and there was no visible
      //    reason why.
      let isDone: boolean;
      if (flagged.has(step)) {
        isDone = false;
      } else if (prefillSatisfied.has(step)) {
        // 2) Prefill has the canonical read of the underlying tables — trust
        //    it.
        isDone = true;
      } else if (prefill === null) {
        // 3) Prefill not yet loaded (legacy flow / first load in flight):
        //    fall back to wizard-completed to avoid an empty screen.
        isDone = wizardCompleted.has(step);
      } else {
        // Prefill is loaded and the step is NOT in satisfied_steps → the
        // real data is genuinely missing. Do NOT mark it done just because
        // the user clicked "Continuar" inside the wizard.
        isDone = false;
      }

      return {
        step,
        label: this.stepLabels[step],
        completed: isDone,
        summary: isDone
          ? completedAt
            ? `Configurado el ${completedAt}`
            : 'Configurado'
          : 'Pendiente',
        reason: isDone ? '' : this.reasonFor(step),
        serverFlagged: !isDone && flagged.has(step),
      };
    });
  });

  readonly missingLabels = computed<string[]>(() =>
    this.rows()
      .filter((r) => !r.completed)
      .map((r) => r.label),
  );

  /**
   * F5-R13: «Terminar» nunca depende de lo pendiente (solo de elegir áreas,
   * que valida `submit`): el área queda activa y el resto se completa después.
   */
  readonly valid = signal(true);

  readonly hasPending = computed(
    () => this.pendingItems().length > 0 || this.missingLabels().length > 0,
  );

  /**
   * Derives a specific, user-facing reason a pending step is incomplete,
   * reading the read-only prefill snapshot. Falls back to a generic per-step
   * message when the prefill lacks the relevant section.
   */
  private reasonFor(step: FiscalWizardStepId): string {
    const prefill = this.service.prefill();
    const satisfied = new Set(this.service.effectiveSatisfiedSteps());

    switch (step) {
      case 'legal_data': {
        const legal = prefill?.legal_data;
        if (!legal?.nit) return 'Falta el NIT';
        if (!legal.nit_dv)
          return 'Falta el dígito de verificación (DV) del NIT';
        return 'Faltan los datos legales';
      }
      case 'dian_config': {
        const dian = prefill?.dian_config;
        if (!dian) return 'Falta configurar la conexión DIAN';
        if (dian.has_certificate === false)
          return 'Falta cargar el certificado digital';
        // Certificate present but the step is still not satisfied → the
        // hardened backend criterion rejected it (expired certificate).
        if (dian.has_certificate && !satisfied.has('dian_config'))
          return 'El certificado digital está vencido';
        return 'Falta configurar la conexión DIAN';
      }
      case 'puc':
        return 'Falta crear el plan de cuentas (PUC)';
      case 'accounting_period':
        return 'Falta abrir un período contable';
      case 'default_taxes':
        return 'Falta configurar los impuestos';
      case 'accounting_mappings':
        return 'Faltan los mapeos contables';
      case 'initial_inventory': {
        const inventory = prefill?.initial_inventory;
        if (inventory?.costing_method) {
          // The step considers itself complete (the backend agrees) — this
          // branch only fires when the user's wizard session believes the
          // step is done but the prefill snapshot disagrees (stale cache or
          // the data was reset out-of-band). Tell the user the truth:
          // "your settings don't actually have a costing method anymore".
          return 'El método de costeo no quedó guardado. Vuelve a elegirlo.';
        }
        return 'Falta elegir el método de costeo del inventario';
      }
      case 'payroll_config': {
        const payroll = prefill?.payroll_config;
        if (payroll?.has_minimal) {
          return 'La configuración mínima de nómina no quedó guardada. Vuelve a confirmar la frecuencia.';
        }
        return 'Falta configurar la frecuencia y parafiscales de la nómina';
      }
      default:
        return 'Pendiente';
    }
  }

  goTo(step: FiscalWizardStepId): void {
    this.service.goToStep(step);
  }

  async submit(): Promise<{ ref: Record<string, unknown> } | null> {
    if (this.service.selectedAreas().length === 0) {
      this.localError.set('Elige al menos un área para terminar el asistente.');
      return null;
    }

    this.submitting.set(true);
    this.localError.set(null);
    try {
      await this.service.finalize();
      return {
        ref: {
          finalized_at: new Date().toISOString(),
          areas: this.service.selectedAreas(),
        },
      };
    } catch (e) {
      // Solo bloquean las tres de A1 (sin áreas, NIT repetido, certificado de
      // otro NIT): el mensaje del backend se muestra tal cual.
      this.localError.set(parseApiError(e).userMessage);
      return null;
    } finally {
      this.submitting.set(false);
    }
  }
}
