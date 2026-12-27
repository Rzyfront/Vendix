import {
  Component,
  OnInit,
  computed,
  inject,
  signal,
  viewChild,
} from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { ActivatedRoute, Router, RouterModule } from '@angular/router';

import { FiscalActivationWizardService } from '../../../core/services/fiscal-activation-wizard.service';
import {
  FISCAL_AREAS,
  FISCAL_AREA_LABELS,
  FISCAL_STEP_LABELS,
  FiscalArea,
  FiscalWizardStepId,
} from '../../../core/models/fiscal-status.model';
import { StickyHeaderComponent } from '../sticky-header/sticky-header.component';
import { AlertBannerComponent } from '../alert-banner/alert-banner.component';
import { ApiMissingListComponent } from '../api-missing-list/api-missing-list.component';
import {
  StepsLineComponent,
  StepsLineItem,
} from '../steps-line/steps-line.component';
import { FiscalWizardStepHost } from './wizard-step.contract';
import { FiscalAreaSelectionStepComponent } from './steps/fiscal-area-selection-step.component';
import { FiscalLegalDataStepComponent } from './steps/fiscal-legal-data-step.component';
import { FiscalDianConfigStepComponent } from './steps/fiscal-dian-config-step.component';
import { FiscalPucStepComponent } from './steps/fiscal-puc-step.component';
import { FiscalAccountingPeriodStepComponent } from './steps/fiscal-accounting-period-step.component';
import { FiscalDefaultTaxesStepComponent } from './steps/fiscal-default-taxes-step.component';
import { FiscalAccountingMappingsStepComponent } from './steps/fiscal-accounting-mappings-step.component';
import { FiscalInitialInventoryStepComponent } from './steps/fiscal-initial-inventory-step.component';
import { FiscalPayrollConfigStepComponent } from './steps/fiscal-payroll-config-step.component';
import { FiscalValidationStepComponent } from './steps/fiscal-validation-step.component';
import { PanelHistoryService } from '../../services/panel-history.service';

@Component({
  selector: 'app-fiscal-activation-wizard',
  standalone: true,
  imports: [
    CommonModule,
    FormsModule,
    RouterModule,
    StickyHeaderComponent,
    AlertBannerComponent,
    ApiMissingListComponent,
    StepsLineComponent,
    FiscalAreaSelectionStepComponent,
    FiscalLegalDataStepComponent,
    FiscalDianConfigStepComponent,
    FiscalPucStepComponent,
    FiscalAccountingPeriodStepComponent,
    FiscalDefaultTaxesStepComponent,
    FiscalAccountingMappingsStepComponent,
    FiscalInitialInventoryStepComponent,
    FiscalPayrollConfigStepComponent,
    FiscalValidationStepComponent,
  ],
  template: `
    <section class="wizard-page">
      <app-sticky-header
        title="Manejo fiscal"
        [subtitle]="areasLabel()"
        [showBackButton]="true"
        backRoute="/admin/fiscal"
        [badgeText]="service.progressLabel()"
        badgeColor="blue"
        variant="glass"
      ></app-sticky-header>

      <div class="wizard-content">
        @if (showStoreSwitcher()) {
          <div class="store-switcher">
            <label class="store-switcher__label" for="fiscal-wizard-store-select">Tienda fiscal</label>
            <select
              id="fiscal-wizard-store-select"
              class="store-switcher__select"
              [ngModel]="service.targetStoreId()"
              (ngModelChange)="selectStore($event)"
              aria-label="Tienda fiscal"
            >
              @for (store of storeStatuses(); track store.store_id) {
                <option [ngValue]="store.store_id">{{ store.store_name }}</option>
              }
            </select>
          </div>
        }

        @if (service.error()) {
          <div class="error-banner" role="alert" aria-live="assertive">
            {{ service.error() }}
            <app-api-missing-list [items]="service.errorMissing()" />
          </div>
        }

        <app-alert-banner variant="info" icon="landmark" class="wizard-banner">
          @if (service.fiscalDataOwner() === 'organization') {
            El manejo fiscal habilita facturación, contabilidad e impuestos para
            tu negocio. La configuración fiscal es <strong>única para toda la
            organización</strong>: el NIT, las cuentas y la habilitación DIAN se
            comparten en todas tus tiendas.
          } @else {
            El manejo fiscal habilita facturación, contabilidad e impuestos para
            tu negocio. La configuración fiscal se define
            <strong>por cada tienda</strong>, con su propio NIT, cuentas y
            habilitación DIAN.
          }
        </app-alert-banner>

        <div class="wizard-shell">
          <app-steps-line
            class="step-stepper"
            aria-label="Pasos de activación fiscal"
            [steps]="wizardSteps()"
            [currentStep]="service.currentStepIndex()"
            orientation="horizontal"
            size="md"
            [clickable]="true"
            (stepClicked)="goToStep($event)"
          ></app-steps-line>

          <article class="step-card">
            <div class="step-heading">
              <p>
                Paso {{ service.currentStepIndex() + 1 }} de
                {{ service.stepSequence().length }}
              </p>
              <h1>{{ currentTitle() }}</h1>
              <span>{{ currentDescription() }}</span>
            </div>

            @if (stepWarnings().length) {
              <!-- F5-R12: aviso, no bloqueo. El paso se guarda y se avanza igual. -->
              <app-alert-banner
                variant="warning"
                icon="alert-triangle"
                class="wizard-banner"
                data-testid="fiscal-wizard-step-warnings"
              >
                {{ warningsText() }}
              </app-alert-banner>
            }

            @switch (service.currentStep()) {
              @case ('area_selection') {
                <app-fiscal-area-selection-step #step />
              }
              @case ('legal_data') {
                <app-alert-banner
                  variant="info"
                  icon="scan-line"
                  class="wizard-banner"
                >
                  Acelera esta configuración escaneando tu RUT: leemos el
                  documento y completamos automáticamente NIT, razón social,
                  régimen y responsabilidades fiscales por ti.
                </app-alert-banner>
                <app-fiscal-legal-data-step #step />
              }
              @case ('dian_config') {
                <app-fiscal-dian-config-step #step />
              }
              @case ('puc') {
                <app-fiscal-puc-step #step />
              }
              @case ('accounting_period') {
                <app-fiscal-accounting-period-step #step />
              }
              @case ('default_taxes') {
                <app-fiscal-default-taxes-step #step />
              }
              @case ('accounting_mappings') {
                <app-fiscal-accounting-mappings-step #step />
              }
              @case ('initial_inventory') {
                <app-fiscal-initial-inventory-step #step />
              }
              @case ('payroll_config') {
                <app-fiscal-payroll-config-step #step />
              }
              @case ('validation') {
                <app-fiscal-validation-step #step />
              }
            }

            <footer class="wizard-actions">
              <button
                class="secondary-btn"
                type="button"
                (click)="back()"
                [disabled]="
                  service.currentStepIndex() === 0 ||
                  service.submitting() ||
                  step()?.submitting()
                "
              >
                Atrás
              </button>
              @if (isLastStep()) {
                <button
                  class="primary-btn"
                  type="button"
                  (click)="finish()"
                  [disabled]="actionDisabled()"
                >
                  Finalizar activación
                </button>
              } @else {
                <button
                  class="primary-btn"
                  type="button"
                  (click)="onNext()"
                  [disabled]="actionDisabled()"
                >
                  Continuar
                </button>
              }
            </footer>
          </article>
        </div>
      </div>
    </section>
  `,
  styles: [
    `
      .wizard-page {
        width: 100%;
        min-height: 100%;
      }

      .wizard-content {
        width: min(1120px, 100%);
        margin: 0 auto;
        padding: 1rem 0 2rem;
      }

      .store-switcher {
        display: flex;
        align-items: center;
        gap: 0.6rem;
        margin-bottom: 1rem;
      }

      .store-switcher__label {
        color: var(--color-text-secondary);
        font-size: 0.78rem;
        font-weight: 700;
        text-transform: uppercase;
      }

      .store-switcher__select {
        min-height: 2.25rem;
        border: 1px solid var(--color-border);
        border-radius: 0.45rem;
        background: var(--color-surface);
        color: var(--color-text-primary);
        padding: 0.45rem 0.7rem;
        font: inherit;
        font-size: 0.84rem;
      }

      /* Single-column shell: the step stepper sits on top, the step card
         below. The aside sidebar was replaced by a horizontal icon stepper
         so the same nav serves mobile and desktop. */
      .wizard-shell {
        display: flex;
        flex-direction: column;
        gap: 1rem;
      }

      /* Contextual explainer banners (scope + RUT scan). Block so the shared
         <app-alert-banner> spans the column; spacing separates it from the
         stepper / step content that follows. */
      .wizard-banner {
        display: block;
        margin-bottom: 1rem;
      }

      /* The step stepper is the shared <app-steps-line> connector component;
         it owns its own internal layout. We only frame it with a divider so
         it reads as the wizard's progress header. */
      .step-stepper {
        display: block;
        border-bottom: 1px solid var(--color-border);
        padding-bottom: 0.25rem;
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
        font-size: 0.72rem;
        font-weight: 800;
      }

      .step-card {
        min-height: 28rem;
        border: 1px solid var(--color-border);
        border-radius: 0.5rem;
        background: var(--color-surface);
        padding: 1rem;
        display: flex;
        flex-direction: column;
        gap: 1rem;
      }

      .step-heading {
        display: grid;
        gap: 0.3rem;
      }

      .step-heading p,
      .step-heading h1,
      .step-heading span {
        margin: 0;
      }

      .step-heading p {
        color: var(--color-text-secondary);
        font-size: 0.78rem;
        font-weight: 800;
        text-transform: uppercase;
      }

      .step-heading h1 {
        color: var(--color-text-primary);
        font-size: 1.25rem;
      }

      .step-heading span,
      .canonical-step span,
      .validation-row small {
        color: var(--color-text-secondary);
        font-size: 0.9rem;
        line-height: 1.4rem;
      }

      .area-options,
      .validation-list {
        display: grid;
        gap: 0.75rem;
      }

      .area-option,
      .validation-row,
      .canonical-step {
        border: 1px solid var(--color-border);
        border-radius: 0.5rem;
        background: var(--color-surface);
      }

      .area-option {
        display: flex;
        align-items: flex-start;
        gap: 0.7rem;
        padding: 0.85rem;
      }

      .area-option input {
        margin-top: 0.2rem;
      }

      .area-option span,
      .validation-row div,
      .canonical-step div {
        display: flex;
        flex-direction: column;
        gap: 0.2rem;
      }

      .area-option small {
        color: var(--color-text-secondary);
        line-height: 1.25rem;
      }

      .validation-row {
        display: flex;
        align-items: flex-start;
        gap: 0.7rem;
        padding: 0.85rem;
      }

      .validation-row--missing .validation-state {
        background: color-mix(
          in srgb,
          var(--color-warning) 14%,
          var(--dark-paper, #ffffff)
        );
        color: var(--color-warning);
      }

      .canonical-step {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 1rem;
        padding: 1rem;
      }

      .dedicated-link,
      .primary-btn,
      .secondary-btn {
        min-height: 2.5rem;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        gap: 0.4rem;
        border-radius: 0.45rem;
        padding: 0.5rem 0.8rem;
        font-size: 0.84rem;
        font-weight: 750;
        text-decoration: none;
        cursor: pointer;
        white-space: nowrap;
      }

      .dedicated-link,
      .secondary-btn {
        border: 1px solid var(--color-border);
        background: var(--color-surface);
        color: var(--color-text-primary);
      }

      .primary-btn {
        border: 1px solid var(--color-primary);
        background: var(--color-primary);
        color: var(--color-text-on-primary);
      }

      .primary-btn:disabled,
      .secondary-btn:disabled {
        opacity: 0.55;
        cursor: default;
      }

      .wizard-actions {
        margin-top: auto;
        display: flex;
        justify-content: flex-end;
        gap: 0.75rem;
      }

      .error-banner {
        margin-bottom: 1rem;
        border: 1px solid var(--color-error-200, #fecaca);
        border-radius: 0.5rem;
        background: var(--color-error-50, #fef2f2);
        color: var(--dark-ink-error, #991b1b);
        padding: 0.75rem 1rem;
        font-size: 0.87rem;
      }

      @media (max-width: 640px) {
        .store-switcher {
          align-items: stretch;
          flex-direction: column;
        }
      }

      @media (max-width: 720px) {
        .wizard-content {
          padding-inline: 0.75rem;
        }

        .canonical-step,
        .wizard-actions {
          align-items: stretch;
          flex-direction: column;
        }

        .dedicated-link,
        .primary-btn,
        .secondary-btn {
          width: 100%;
        }
      }

      @media (min-width: 768px) {
        .wizard-content {
          padding: 1.25rem 0 2rem;
        }
      }
    `,
  ],
})
export class FiscalActivationWizardComponent implements OnInit {
  readonly service = inject(FiscalActivationWizardService);
  private readonly route = inject(ActivatedRoute);
  private readonly router = inject(Router);
  private readonly panelHistory = inject(PanelHistoryService);

  readonly step = viewChild<FiscalWizardStepHost>('step');

  readonly areas = FISCAL_AREAS;
  readonly areaLabels = FISCAL_AREA_LABELS;
  readonly stepLabels = FISCAL_STEP_LABELS;

  /**
   * Steps fed to the shared <app-steps-line> connector stepper.
   *
   * Data steps carry an explicit `completed` flag driven strictly by the
   * backend's `prefill.satisfied_steps` (via `realSatisfiedDataSteps`), never
   * the optimistic union — so the stepper's ✓ never contradicts the real
   * validation. Non-data steps (`area_selection`, `validation`) omit the flag
   * and keep the stepper's cursor-driven ✓.
   */
  readonly wizardSteps = computed<StepsLineItem[]>(() => {
    const realSatisfied = this.service.realSatisfiedDataSteps();
    const completedByUser = new Set(this.service.completedSteps());
    const warnings = this.service.stepWarnings();
    const cursor = this.service.currentStepIndex();
    return this.service.stepSequence().map((step, index) => {
      const item: StepsLineItem = { label: this.stepLabels[step] };
      if (this.service.isDataStep(step)) {
        item.completed = realSatisfied.has(step);
        // F5-R12: «Con pendientes», nunca «Hecho»: guardado con avisos, o
        // saltado sin datos reales detrás.
        const savedWithWarnings = (warnings[step]?.length ?? 0) > 0;
        const skipped =
          index < cursor && !item.completed && !completedByUser.has(step);
        if (savedWithWarnings || skipped) {
          item.completed = false;
          item.pending = true;
        }
      }
      return item;
    });
  });

  /** F5-R12: avisos del paso visible (los publica el propio paso). */
  readonly stepWarnings = computed<string[]>(() => this.step()?.warnings?.() ?? []);

  readonly warningsText = computed(
    () => `Así no va a funcionar la emisión: ${this.stepWarnings().join(', ')}`,
  );

  /**
   * F5-R12: «Continuar» y «Finalizar» solo se deshabilitan mientras guarda; la
   * única otra excepción es no haber elegido ninguna área (A1).
   */
  readonly actionDisabled = computed(
    () =>
      this.service.selectedAreas().length === 0 ||
      this.service.submitting() ||
      !!this.step()?.submitting(),
  );

  readonly currentTitle = computed(() => {
    const step = this.service.currentStep();
    return step ? this.stepLabels[step] : 'Activación fiscal';
  });

  readonly areasLabel = computed(() => {
    const labels = this.service
      .selectedAreas()
      .map((area) => this.areaLabels[area]);
    return labels.length ? labels.join(' · ') : 'Selecciona áreas fiscales';
  });

  readonly storeStatuses = computed(
    () => this.service.lastStatus()?.store_statuses ?? [],
  );

  /**
   * Show the store switcher in the wizard header only when the logged-in
   * user is ORG_ADMIN and the org has more than one store. With a single
   * store there is no choice to make and the service auto-pins `targetStoreId`
   * from `loadStatus()`.
   */
  readonly showStoreSwitcher = computed(
    () =>
      this.service.userScope() === 'organization' &&
      this.service.fiscalDataOwner() === 'store' &&
      this.storeStatuses().length > 1,
  );

  ngOnInit(): void {
    // `?area=invoicing,accounting` (banda de configuración, F5-R15) o `?areas=`.
    const areasParam =
      this.route.snapshot.queryParamMap.get('area') ??
      this.route.snapshot.queryParamMap.get('areas');
    const areas = (areasParam || '')
      .split(',')
      .filter((area): area is FiscalArea =>
        FISCAL_AREAS.includes(area as FiscalArea),
      );
    const storeId = Number(this.route.snapshot.queryParamMap.get('store_id'));
    if (Number.isFinite(storeId) && storeId > 0) {
      this.service.targetStoreId.set(storeId);
    }
    this.service.selectedAreas.set(areas.length ? areas : ['invoicing']);
    this.service.currentStepIndex.set(0);

    // Order matters: loadStatus populates fiscal_status + scope context,
    // loadPrefill fetches the single aggregated snapshot used to position the
    // cursor on the first unsatisfied step, then restoreWizardFromCurrentStatus
    // computes the actual currentStepIndex from the union of those signals.
    void this.initializeWizard();
  }

  /**
   * Boots the wizard: status → prefill → restore cursor. Wrapped in a single
   * async method so both `ngOnInit` and the store-switcher path share the
   * exact same initialization contract (and so a future re-init trigger can
   * call the same entry point).
   */
  private async initializeWizard(): Promise<void> {
    try {
      await this.service.loadStatus();
      // force=true: the service is a root singleton, so a prefill cached on a
      // previous visit would position the cursor and seed the forms with stale
      // data when the user leaves the wizard and comes back (QUI-414).
      await this.service.loadPrefill(true);
    } catch {
      // loadStatus / loadPrefill already surface the error to
      // service.error(); a partial init is non-fatal — restoreWizard will
      // fall back to the WIP wizard's current_step when prefill is missing.
    }
    this.service.restoreWizardFromCurrentStatus();
  }

  /** F5-R12: el stepper deja saltar a cualquier paso de la secuencia. */
  canNavigateToStep(index: number): boolean {
    return index >= 0 && index < this.service.stepSequence().length;
  }

  isStepDone(step: FiscalWizardStepId): boolean {
    // Steps satisfied by prefill (existing tenant data) must show the ✓, not
    // only steps the user explicitly completed inside the wizard.
    return this.service.effectiveSatisfiedSteps().includes(step);
  }

  isLastStep(): boolean {
    return (
      this.service.currentStepIndex() === this.service.stepSequence().length - 1
    );
  }

  goToStep(index: number): void {
    if (!this.canNavigateToStep(index)) return;
    this.service.currentStepIndex.set(index);
  }

  back(): void {
    this.service.currentStepIndex.update((index) => Math.max(index - 1, 0));
  }

  selectStore(storeId: number): void {
    this.service.targetStoreId.set(Number(storeId));
    // Store context changed → re-fetch the prefill (which is per-tenant) and
    // reposition the cursor on the first unsatisfied step for the new store.
    void this.reinitializeForStoreChange();
  }

  private async reinitializeForStoreChange(): Promise<void> {
    try {
      await this.service.loadStatus();
      // force=true: the previous prefill was for a different store_id and
      // must be discarded so the next read reflects the new tenant context.
      await this.service.loadPrefill(true);
    } catch {
      // Non-fatal — see initializeWizard comment.
    }
    this.service.restoreWizardFromCurrentStatus();
  }

  async onNext(): Promise<void> {
    const stepHost = this.step();
    if (!stepHost) return;
    const result = await stepHost.submit();
    // Steps that successfully persist via canonical endpoint return { ref };
    // they have already advanced via service.commitStep() (or startWizard for
    // area_selection). On null we stay on the same step with inline error...
    if (result !== null) return;
    // ...unless the step simply could not save because its data is incomplete
    // (no backend error): F5-R12 lets the user continue; the stepper then
    // shows the step «Con pendientes».
    if (
      stepHost.stepId !== 'area_selection' &&
      stepHost.stepId !== 'validation' &&
      stepHost.stepId !== 'legal_data' &&
      !stepHost.valid() &&
      !this.service.error()
    ) {
      this.service.skipStep();
    }
  }

  async finish(): Promise<void> {
    const stepHost = this.step();
    if (!stepHost) return;
    const result = await stepHost.submit();
    if (result === null) return;
    this.panelHistory.finish();
    await this.router.navigate(['/admin/fiscal']);
  }

  currentDescription(): string {
    const step = this.service.currentStep();
    const descriptions: Record<FiscalWizardStepId, string> = {
      area_selection: 'Elige las áreas que vas a activar en este flujo.',
      legal_data:
        'Confirma NIT, razón social, régimen y responsabilidades fiscales.',
      dian_config: 'Registra resolución, prefijo y datos de habilitación DIAN.',
      puc: 'Prepara el plan de cuentas que usará la operación.',
      accounting_period:
        'Define el periodo fiscal inicial y sus fechas de trabajo.',
      default_taxes:
        'Configura los impuestos de venta por defecto (IVA e INC).',
      accounting_mappings:
        'Conecta ventas, pagos, inventario y nómina con cuentas contables.',
      initial_inventory:
        'Valida saldos iniciales e inventario para entradas automáticas.',
      payroll_config: 'Define frecuencia, reglas y soportes base de nómina.',
      validation:
        'Revisa la configuración antes de activar las áreas seleccionadas.',
    };
    return step
      ? descriptions[step]
      : 'Selecciona las áreas que quieres activar.';
  }

}
