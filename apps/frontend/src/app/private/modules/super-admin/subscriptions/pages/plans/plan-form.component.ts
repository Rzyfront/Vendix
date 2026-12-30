import { Component, DestroyRef, computed, inject, signal } from '@angular/core';
import { ActivatedRoute, Router } from '@angular/router';
import {
  FormBuilder,
  FormControl,
  FormGroup,
  Validators,
  ReactiveFormsModule,
} from '@angular/forms';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { SubscriptionAdminService } from '../../services/subscription-admin.service';
import {
  AIEntitlement,
  PlanPricing,
  PlanType,
  PlanState,
} from '../../interfaces/subscription-admin.interface';
import { extractApiErrorMessage } from '../../../../../../core/utils/api-error-handler';
import {
  ConfirmationModalComponent,
  InputComponent,
  TextareaComponent,
  ToggleComponent,
  SelectorComponent,
} from '../../../../../../shared/components';
import {
  StickyHeaderComponent,
  StickyHeaderActionButton,
  StickyHeaderTab,
} from '../../../../../../shared/components/sticky-header/sticky-header.component';
import {
  WORKFLOW_LIMIT_KEYS,
  WorkflowLimitKey,
  buildWorkflowLimits,
  invalidWorkflowLimitLines,
  workflowLimitsToForm,
} from './workflow-limits.util';
import {
  completeAIEntitlements,
  defaultNewPlanAIEntitlements,
} from '../../utils/ai-feature-flags.util';
import {
  PlanIncludedItem,
  isLegacyFeatureMatrix,
  normalizeIncludedItems,
} from '../../../../../../shared/utils/plan-features.util';
import {
  AIPlanMatrixComponent,
  AIPlanMatrixPlanOption,
} from '../../components/ai-plan-matrix/ai-plan-matrix.component';
import { PlanIncludesEditorComponent } from '../../components/plan-includes-editor.component';
import { PricingCycleEditorComponent } from '../../components/pricing-cycle-editor.component';
import { GraceThresholdEditorComponent } from '../../components/grace-threshold-editor.component';
import { MarkdownEditorComponent } from '../../../../../../shared/components/markdown-editor/markdown-editor.component';
import { ToastService } from '../../../../../../shared/components/toast/toast.service';

interface PlanFormControls {
  // Identity
  code: FormControl<string>;
  name: FormControl<string>;
  description: FormControl<string>;
  // Type / state
  plan_type: FormControl<PlanType>;
  state: FormControl<PlanState>;
  // Money
  setup_fee: FormControl<number | null>;
  is_free: FormControl<boolean>;
  // Grace + dunning
  grace_period_soft_days: FormControl<number>;
  grace_period_hard_days: FormControl<number>;
  suspension_day: FormControl<number>;
  cancellation_day: FormControl<number>;
  // Partner
  resellable: FormControl<boolean>;
  max_partner_margin_pct: FormControl<number | null>;
  // Promotional
  is_promotional: FormControl<boolean>;
  redemption_code: FormControl<string>;
  promo_priority: FormControl<number>;
  // Display
  is_popular: FormControl<boolean>;
  is_ai_plan: FormControl<boolean>;
  /** QUI-680b: tri-state selector, mapped to `electronic_emission_enabled`. */
  electronic_emission: FormControl<ElectronicEmissionOption>;
  /**
   * QUI-1092: plan switches, same pattern as the emission. The AI workflow
   * switch is NOT here: it is the existing «Incluye» item
   * `flujos-automatizados-impulsados-con-ia` of `feature_matrix`.
   */
  vex_editor_enabled: FormControl<boolean>;
  auto_accounting_enabled: FormControl<boolean>;
  auto_payment_validation_enabled: FormControl<boolean>;
  /** QUI-1093: empty = unlimited concurrent sessions. */
  max_concurrent_sessions: FormControl<number | null>;
  /** cuotas-ia-planes: AI tier + tokens per month (week/5 h derived). */
  ai_tier: FormControl<'esencial' | 'potenciada' | 'turbo'>;
  ai_monthly_tokens: FormControl<number>;
  /** Tax percentage on the plan price (0-100). 0 = exempt. */
  tax_rate_pct: FormControl<number>;
  /** Terms accepted at checkout; empty = no terms. */
  terms_text: FormControl<string>;
  /** API plan: no AI (zero AI tokens; saving it with AI on is rejected). */
  is_api_plan: FormControl<boolean>;
  sort_order: FormControl<number>;
  is_default: FormControl<boolean>;
}

/**
 * QUI-680b: the selector needs string values; `undefined` keeps NULL
 * («Sin definir»). A boolean toggle would load NULL as false and, on save,
 * block the emission of plans outside the matrix (acceso-exclusivo).
 */
type ElectronicEmissionOption = 'included' | 'not_included' | 'undefined';

function emissionOptionFor(value: boolean | null | undefined): ElectronicEmissionOption {
  return value === true ? 'included' : value === false ? 'not_included' : 'undefined';
}

function emissionValueFor(option: ElectronicEmissionOption): boolean | null {
  return option === 'included' ? true : option === 'not_included' ? false : null;
}

@Component({
  selector: 'app-plan-form',
  standalone: true,
  imports: [
    ReactiveFormsModule,
    InputComponent,
    TextareaComponent,
    ToggleComponent,
    SelectorComponent,
    ConfirmationModalComponent,
    StickyHeaderComponent,
    AIPlanMatrixComponent,
    PlanIncludesEditorComponent,
    PricingCycleEditorComponent,
    GraceThresholdEditorComponent,
    MarkdownEditorComponent,
  ],
  template: `
    <div class="flex flex-col">
      <app-sticky-header
        [title]="isEdit() ? 'Editar plan' : 'Nuevo plan'"
        [subtitle]="
          isEdit()
            ? 'Modifica los parámetros del plan'
            : 'Crea un nuevo plan de suscripción'
        "
        [icon]="isEdit() ? 'credit-card' : 'plus-circle'"
        variant="glass"
        [showBackButton]="true"
        backRoute="/super-admin/subscriptions/plans"
        [actions]="headerActions()"
        [tabs]="tabs"
        [activeTab]="activeTab()"
        tabsAriaLabel="Secciones del plan"
        (actionClicked)="onHeaderAction($event)"
        (tabChanged)="activeTab.set($event)"
      ></app-sticky-header>

      <form [formGroup]="form" (ngSubmit)="onSubmit()" class="px-2 md:px-6 pb-6 space-y-6">
        @if (activeTab() === 'overview') {
          <!-- Información básica -->
          <div class="bg-surface rounded-card border border-border p-4 md:p-6 space-y-4">
            <h2 class="text-sm font-semibold text-text-primary uppercase tracking-wide">
              Información básica
            </h2>

            <div class="grid grid-cols-1 md:grid-cols-2 gap-4">
              <app-input
                label="Código (slug)"
                formControlName="code"
                [control]="form.get('code')"
                [required]="true"
                [readonly]="isEdit()"
                helperText="Identificador único del plan (no editable tras la creación)"
              ></app-input>

              <app-input
                label="Nombre"
                formControlName="name"
                [control]="form.get('name')"
                [required]="true"
              ></app-input>
            </div>

            <app-textarea
              label="Descripción"
              formControlName="description"
              [control]="form.get('description')"
              [rows]="3"
            ></app-textarea>

            <div class="grid grid-cols-1 md:grid-cols-2 gap-4">
              <app-selector
                label="Tipo de plan"
                formControlName="plan_type"
                [options]="planTypeOptions"
                [required]="true"
              ></app-selector>

              <app-selector
                label="Estado"
                formControlName="state"
                [options]="planStateOptions"
                [required]="true"
              ></app-selector>
            </div>
          </div>

          <!-- Detalles enriquecidos (markdown) -->
          <div class="bg-surface rounded-card border border-border p-4 md:p-6 space-y-4">
            <div class="space-y-1">
              <h2 class="text-sm font-semibold text-text-primary uppercase tracking-wide">
                Detalles del plan
              </h2>
              <p class="text-sm text-text-secondary">
                Contenido enriquecido en Markdown que se muestra en el checkout de la tienda, debajo
                de los detalles del plan. Ideal para describir beneficios, condiciones o comparativas.
              </p>
            </div>
            <app-markdown-editor
              [content]="detailsMd()"
              (contentChange)="onDetailsMdChange($event)"
            ></app-markdown-editor>
          </div>

          <!-- Partner -->
          <div class="bg-surface rounded-card border border-border p-4 md:p-6 space-y-4">
            <h2 class="text-sm font-semibold text-text-primary uppercase tracking-wide">
              Publicación y partners
            </h2>
            <p class="text-sm text-text-secondary">
              Este control decide si el plan aparece en el selector publico de planes y si puede
              recibir overrides de partners. Si queda apagado, el plan solo se puede asignar por
              código o por administración interna.
            </p>

            <div class="grid grid-cols-1 md:grid-cols-2 gap-4 items-end">
              <div class="flex items-center gap-2">
                <app-toggle formControlName="resellable"></app-toggle>
                <span class="text-sm text-text-primary">Visible para compra y reventa</span>
              </div>

              <app-input
                label="Margen máximo del partner (%)"
                type="number"
                [min]="0"
                [max]="100"
                formControlName="max_partner_margin_pct"
                [control]="form.get('max_partner_margin_pct')"
                helperText="Dejar vacío si no aplica"
              ></app-input>
            </div>
          </div>

          <!-- Promoción -->
          <div class="bg-surface rounded-card border border-border p-4 md:p-6 space-y-4">
            <h2 class="text-sm font-semibold text-text-primary uppercase tracking-wide">
              Promoción
            </h2>
            <p class="text-sm text-text-secondary">
              Una promoción cambia el tipo del plan a promocional y lo mantiene privado para
              compra normal, salvo que se aplique por código o administración. Al desactivarla,
              vuelve a base y recupera visibilidad para no quedar privado por configuración
              residual.
            </p>

            <div class="grid grid-cols-1 md:grid-cols-2 gap-4 items-end">
              <div class="flex items-center gap-2">
                <app-toggle formControlName="is_promotional"></app-toggle>
                <span class="text-sm text-text-primary">Plan promocional</span>
              </div>

              <app-input
                label="Código de redención"
                formControlName="redemption_code"
                [control]="form.get('redemption_code')"
                helperText="Opcional. Permite aplicar este plan por código aunque no se muestre públicamente."
              ></app-input>

              <app-input
                label="Prioridad promocional"
                type="number"
                [min]="0"
                formControlName="promo_priority"
                [control]="form.get('promo_priority')"
              ></app-input>
            </div>
          </div>

          <!-- Display -->
          <div class="bg-surface rounded-card border border-border p-4 md:p-6 space-y-4">
            <h2 class="text-sm font-semibold text-text-primary uppercase tracking-wide">
              Visualización
            </h2>

            <div class="grid grid-cols-1 md:grid-cols-4 gap-4 items-center">
              <div class="flex items-center gap-2">
                <app-toggle formControlName="is_popular"></app-toggle>
                <span class="text-sm text-text-primary">Marcar como popular</span>
              </div>

              <div
                class="flex items-center gap-2"
                title="Resalta la card con el brillo IA en el landing"
              >
                <app-toggle formControlName="is_ai_plan"></app-toggle>
                <span class="text-sm text-text-primary">Plan IA</span>
              </div>

              <div class="flex items-center gap-2">
                <app-toggle formControlName="is_default"></app-toggle>
                <span class="text-sm text-text-primary">Plan por defecto</span>
              </div>

              <app-input
                label="Orden"
                type="number"
                [min]="0"
                formControlName="sort_order"
                [control]="form.get('sort_order')"
              ></app-input>
            </div>
          </div>

          <!-- QUI-680b: emission is plan configuration -->
          <div class="bg-surface rounded-card border border-border p-4 md:p-6 space-y-4">
            <h2 class="text-sm font-semibold text-text-primary uppercase tracking-wide">
              Facturación electrónica
            </h2>
            <div class="grid grid-cols-1 md:grid-cols-2 gap-4">
              <app-selector
                label="Emisión de documentos electrónicos y nómina electrónica"
                formControlName="electronic_emission"
                [options]="electronicEmissionOptions"
                [required]="true"
                helpText="Decide solo si el plan puede EMITIR (facturas y nómina electrónica). La configuración fiscal y las pantallas de Facturación y Nómina quedan abiertas en todos los planes."
              ></app-selector>
            </div>
          </div>

          <!-- QUI-1092: plans differ only by switches; no plan hides a module -->
          <div class="bg-surface rounded-card border border-border p-4 md:p-6 space-y-4">
            <h2 class="text-sm font-semibold text-text-primary uppercase tracking-wide">
              Interruptores del plan
            </h2>
            <p class="text-xs text-text-secondary">
              Todos los planes ven todos los módulos. Con un interruptor apagado la función se ve,
              y al usarla aparece el aviso de mejorar el plan. Los flujos automatizados con IA
              (nodos de IA y Vex en el editor de flujos) se encienden con el ítem «Flujos
              Automatizados impulsados con IA» de la pestaña «Incluye»; Vex en el editor de
              flujos además necesita «Vex en los editores de diseño».
            </p>
            <div class="grid grid-cols-1 md:grid-cols-2 gap-4">
              <div class="flex items-start gap-2">
                <app-toggle
                  formControlName="vex_editor_enabled"
                  data-testid="plan-switch-vex-editor"
                ></app-toggle>
                <div class="flex flex-col">
                  <span class="text-sm text-text-primary">Vex en los editores de diseño</span>
                  <span class="text-xs text-text-secondary">
                    Diseñar apps, páginas y flujos conversando con Vex.
                  </span>
                </div>
              </div>
              <div class="flex items-start gap-2">
                <app-toggle
                  formControlName="auto_accounting_enabled"
                  data-testid="plan-switch-auto-accounting"
                ></app-toggle>
                <div class="flex flex-col">
                  <span class="text-sm text-text-primary">Contabilidad automática</span>
                  <span class="text-xs text-text-secondary">
                    Ventas, compras, pagos y producción generan su asiento solos. Apagado: no se
                    crean asientos automáticos; la contabilidad manual sigue disponible.
                  </span>
                </div>
              </div>
              <div class="flex items-start gap-2">
                <app-toggle
                  formControlName="auto_payment_validation_enabled"
                  data-testid="plan-switch-auto-payment-validation"
                ></app-toggle>
                <div class="flex flex-col">
                  <span class="text-sm text-text-primary">Validación automática de pagos con IA</span>
                  <span class="text-xs text-text-secondary">
                    Vendix valida automáticamente las transferencias, con la IA siempre encendida. Apagado:
                    las tiendas del plan solo ven el puntaje y una persona valida; si ya la usaban, queda en
                    pausa y conserva sus ajustes.
                  </span>
                </div>
              </div>
            </div>
          </div>

          <!-- Tax, terms and API plan -->
          <div class="bg-surface rounded-card border border-border p-4 md:p-6 space-y-4">
            <h2 class="text-sm font-semibold text-text-primary uppercase tracking-wide">
              Impuesto, términos y API
            </h2>
            <div class="grid grid-cols-1 md:grid-cols-2 gap-4 items-start">
              <app-input
                label="Impuesto (%)"
                type="number"
                [min]="0"
                [max]="100"
                formControlName="tax_rate_pct"
                [control]="form.get('tax_rate_pct')"
                data-testid="plan-tax-rate"
                helperText="Porcentaje de impuesto sobre el precio del plan. 0 = exento (valor actual de todos los planes)."
              ></app-input>
              <div class="flex items-start gap-2">
                <app-toggle
                  formControlName="is_api_plan"
                  data-testid="plan-switch-api-plan"
                ></app-toggle>
                <div class="flex flex-col">
                  <span class="text-sm text-text-primary">Plan de API</span>
                  <span class="text-xs text-text-secondary">
                    Plan para consumir Vendix por API. Este plan no incluye IA: al
                    guardarlo, el plan de IA y todas sus capacidades quedan apagados.
                  </span>
                </div>
              </div>
            </div>
            <app-textarea
              label="Términos y condiciones"
              formControlName="terms_text"
              [control]="form.get('terms_text')"
              [rows]="6"
              data-testid="plan-terms-text"
              helperText="Se muestran en el checkout y el cliente debe aceptarlos para contratar. Vacío = el plan no tiene términos. Cada cambio del texto crea una nueva versión."
            ></app-textarea>
            @if (isEdit() && termsVersion() > 0) {
              <p class="text-xs text-text-secondary" data-testid="plan-terms-version">
                Versión vigente de los términos: {{ termsVersion() }}
              </p>
            }
          </div>

          <!-- QUI-1093: concurrent store-administration sessions -->
          <div class="bg-surface rounded-card border border-border p-4 md:p-6 space-y-4">
            <h2 class="text-sm font-semibold text-text-primary uppercase tracking-wide">
              Acceso
            </h2>
            <div class="grid grid-cols-1 md:grid-cols-2 gap-4">
              <app-input
                label="Usuarios conectados a la vez"
                type="number"
                [min]="1"
                placeholder="Ilimitado"
                formControlName="max_concurrent_sessions"
                [control]="form.get('max_concurrent_sessions')"
                helperText="Cuántas sesiones del panel de la tienda pueden estar abiertas al mismo tiempo. Cada equipo cuenta como una sesión. Vacío = ilimitado. No cuentan los clientes del e-commerce ni Súper Admin/soporte. Un navegador cerrado sin cerrar sesión retiene su cupo hasta 90 minutos sin actividad; el dueño de la tienda puede liberarlo al entrar."
              ></app-input>
            </div>
          </div>

          <!-- cuotas-ia-planes: AI tier and tokens per month -->
          <div class="bg-surface rounded-card border border-border p-4 md:p-6 space-y-4">
            <h2 class="text-sm font-semibold text-text-primary uppercase tracking-wide">
              Cupo de IA
            </h2>
            <div class="grid grid-cols-1 md:grid-cols-2 gap-4">
              <app-selector
                label="Nivel de IA"
                formControlName="ai_tier"
                [options]="aiTierOptions"
                [required]="true"
                helpText="Insignia que ve la tienda en sus planes."
              ></app-selector>
              <app-input
                label="Tokens de IA al mes"
                type="number"
                [min]="0"
                formControlName="ai_monthly_tokens"
                [control]="form.get('ai_monthly_tokens')"
                helperText="La semana (45 %) y cada 5 horas (20 %) se calculan solas, redondeadas hacia abajo. 50.000.000 ≈ 250 mensajes. Texto, imágenes y voz gastan este mismo saldo. 0 = sin IA."
              ></app-input>
            </div>
          </div>
        }

        @if (activeTab() === 'incluye') {
          <div class="bg-surface rounded-card border border-border p-4 md:p-6">
            <app-plan-includes-editor
              [initialValue]="includedItems()"
              [legacy]="legacyMatrix()"
              (valueChange)="onIncludedItemsChange($event)"
            ></app-plan-includes-editor>
          </div>
        }

        @if (activeTab() === 'ai-matrix') {
          <div class="bg-surface rounded-card border border-border p-4 md:p-6">
            <app-ai-plan-matrix
              [(entitlements)]="aiEntitlements"
              [otherPlans]="otherPlans()"
              (copyFromPlan)="onCopyAIFromPlan($event)"
              [voiceTierCapSeconds]="voiceTierCapSeconds()"
              (sharedVoiceInvalidChange)="sharedVoiceInvalid.set($event)"
            ></app-ai-plan-matrix>
          </div>
        }

        @if (activeTab() === 'pricing') {
          <div class="bg-surface rounded-card border border-border p-4 md:p-6 space-y-4">
            <div class="rounded-lg border border-border bg-background p-4 space-y-3">
              <div class="flex flex-col md:flex-row md:items-start md:justify-between gap-3">
                <div class="space-y-1">
                  <h2 class="text-sm font-semibold text-text-primary uppercase tracking-wide">
                    Plan gratuito
                  </h2>
                  <p class="text-sm text-text-secondary">
                    Actívalo cuando el plan no debe generar cobros ni exigir checkout pagado. El
                    backend guardara is_free, forzara precio base cero y no enviará setup fee.
                  </p>
                </div>
                <div class="flex items-center gap-2 shrink-0">
                  <app-toggle formControlName="is_free"></app-toggle>
                  <span class="text-sm text-text-primary">Sin cargo</span>
                </div>
              </div>
            </div>

            <div class="space-y-2">
              <h2 class="text-sm font-semibold text-text-primary uppercase tracking-wide">
                Ciclos de precio
              </h2>
              <p class="text-sm text-text-secondary">
                El ciclo marcado con estrella define el precio canonico del plan para suscripciones,
                resumenes y checkout. En planes gratuitos se conserva el ciclo para periodicidad,
                pero el monto efectivo queda en cero.
              </p>
            </div>

            <app-pricing-cycle-editor
              [initialValue]="pricing()"
              [isFreePlan]="isFreePlan()"
              (valueChange)="onPricingChange($event)"
            ></app-pricing-cycle-editor>

            <div class="pt-4 border-t border-border">
              <app-input
                label="Cuota de configuración (setup fee)"
                type="number"
                [min]="0"
                formControlName="setup_fee"
                [control]="form.get('setup_fee')"
                [disabled]="isFreePlan()"
                helperText="Cobro único al activar el plan. Dejar vacío si no aplica."
              ></app-input>
            </div>
          </div>
        }

        @if (activeTab() === 'workflows') {
          <div
            class="bg-surface rounded-card border border-border p-4 md:p-6 space-y-4"
            [formGroup]="limitsForm"
            data-testid="workflow-limits-section"
          >
            <h2 class="text-sm font-semibold text-text-primary uppercase tracking-wide">
              Límites de Flujos
            </h2>
            <p class="text-sm text-text-secondary">
              Lo que este plan permite cada mes. Déjalo vacío para usar los valores de la
              plataforma (20.000 solicitudes, 50.000 llamadas HTTP y 10 GB), o marca «Sin
              límite». Los tokens de IA siguen el cupo de IA del plan.
            </p>
            @for (line of limitLines; track line.key) {
              <div class="grid grid-cols-1 md:grid-cols-[1fr_auto] gap-4 items-end" [formGroupName]="line.key">
                <app-input
                  [label]="line.label"
                  type="number"
                  [min]="0"
                  formControlName="value"
                  [control]="limitControl(line.key, 'value')"
                  [helperText]="line.help"
                ></app-input>
                <app-toggle formControlName="unlimited" label="Sin límite"></app-toggle>
              </div>
            }
          </div>
        }

        @if (activeTab() === 'grace') {
          <div class="bg-surface rounded-card border border-border p-4 md:p-6 space-y-6">
            <!-- Período de gracia -->
            <div class="space-y-4">
              <h2 class="text-sm font-semibold text-text-primary uppercase tracking-wide">
                Período de gracia
              </h2>
              <p class="text-sm text-text-secondary">
                La gracia suave mantiene la operación con avisos. La gracia dura se usa para
                estados de cobro más restrictivos y para decidir que funciones pueden bloquearse.
              </p>
              <app-grace-threshold-editor
                [initialValue]="graceDays()"
                (valueChange)="onGraceChange($event)"
              ></app-grace-threshold-editor>
              <app-input
                label="Gracia dura (días)"
                type="number"
                [min]="0"
                formControlName="grace_period_hard_days"
                [control]="form.get('grace_period_hard_days')"
                helperText="Días adicionales o umbral duro antes de suspensión/bloqueo total, según las reglas de cobro."
              ></app-input>
            </div>

            <!-- Cobranza -->
            <div class="space-y-4 pt-4 border-t border-border">
              <h2 class="text-sm font-semibold text-text-primary uppercase tracking-wide">
                Cobranza
              </h2>
              <p class="text-sm text-text-secondary">
                Estos días son umbrales operativos posteriores al vencimiento: suspensión limita la
                operación y cancelación marca el punto en que la suscripción puede cerrarse.
              </p>
              <div class="grid grid-cols-1 md:grid-cols-2 gap-4">
                <app-input
                  label="Día de suspensión"
                  type="number"
                  [min]="0"
                  formControlName="suspension_day"
                  [control]="form.get('suspension_day')"
                ></app-input>
                <app-input
                  label="Día de cancelación"
                  type="number"
                  [min]="0"
                  formControlName="cancellation_day"
                  [control]="form.get('cancellation_day')"
                ></app-input>
              </div>
            </div>
          </div>
        }
      </form>
    </div>

    @if (pendingTierVoiceChange(); as pending) {
      <app-confirmation-modal
        title="Actualizar tope mensual de voz"
        [message]="
          'El nivel «' +
          pending.tierLabel +
          '» incluye ' +
          pending.nextMinutes +
          ' min/mes de voz. Este plan tiene configurado ' +
          (pending.currentMinutes === null ? 'Sin límite' : pending.currentMinutes + ' min/mes') +
          '. ¿Quieres ajustarlo a ' +
          pending.nextMinutes +
          ' min/mes?'
        "
        confirmText="Actualizar tope"
        cancelText="Conservar actual"
        (confirm)="confirmTierVoiceCapChange()"
        (cancel)="dismissTierVoiceCapChange()"
        (isOpenChange)="onTierVoiceModalOpenChange($event)"
      ></app-confirmation-modal>
    }
  `,
})
export class PlanFormComponent {
  private route = inject(ActivatedRoute);
  private router = inject(Router);
  private fb = inject(FormBuilder);
  private service = inject(SubscriptionAdminService);
  private destroyRef = inject(DestroyRef);
  private toast = inject(ToastService);

  readonly planId = signal<string | null>(null);
  readonly isEdit = signal(false);
  /** Current terms version of the loaded plan (server-owned, read-only). */
  readonly termsVersion = signal(0);
  readonly submitting = signal(false);
  readonly activeTab = signal('overview');
  readonly isFreePlan = signal(false);
  /** The complete list of AI capability rows (catalog order); sent on every save. */
  readonly aiEntitlements = signal<AIEntitlement[]>(defaultNewPlanAIEntitlements());
  /** true cuando el campo «Minutos de voz al mes» quedó vacío o menor a 1. */
  readonly sharedVoiceInvalid = signal(false);
  /** Propuesta al cambiar `ai_tier` en edición cuando el tope de voz era personalizado. */
  readonly pendingTierVoiceChange = signal<{
    tier: 'esencial' | 'potenciada' | 'turbo';
    tierLabel: string;
    nextMinutes: number;
    currentMinutes: number | null;
  } | null>(null);
  private readonly lastAiTier = signal<'esencial' | 'potenciada' | 'turbo'>('esencial');
  /** QUI-1297: tope de voz del nivel elegido; la matriz lo usa al encender la voz. */
  readonly voiceTierCapSeconds = computed(
    () => PlanFormComponent.VOICE_CAP_BY_TIER[this.lastAiTier()] ?? 1800,
  );
  /** Other plans offered by «Copiar de otro plan». */
  readonly otherPlans = signal<AIPlanMatrixPlanOption[]>([]);
  readonly pricing = signal<PlanPricing[] | undefined>(undefined);
  readonly detailsMd = signal<string>('');
  /** Lista de «ítems que incluye» del plan; se envía siempre, aunque esté vacía. */
  readonly includedItems = signal<PlanIncludedItem[]>([]);
  /** true si el plan llegó con el `feature_matrix` legado en forma de objeto. */
  readonly legacyMatrix = signal(false);
  readonly graceDays = signal<number | undefined>(undefined);
  private readonly paidPricingBeforeFree = signal<PlanPricing[] | undefined>(undefined);
  private setupFeeBeforeFree: number | null = null;

  readonly tabs: StickyHeaderTab[] = [
    { id: 'overview', label: 'Resumen', icon: 'file-text' },
    { id: 'incluye', label: 'Incluye', icon: 'list-checks' },
    { id: 'ai-matrix', label: 'Capacidades de IA', icon: 'bot' },
    { id: 'pricing', label: 'Precios', icon: 'credit-card' },
    { id: 'workflows', label: 'Límites de Flujos', icon: 'gauge' },
    { id: 'grace', label: 'Gracia y cobranza', icon: 'clock' },
  ];

  readonly headerActions = computed<StickyHeaderActionButton[]>(() => [
    {
      id: 'cancel',
      label: 'Cancelar',
      variant: 'outline',
      icon: 'x',
      disabled: this.submitting(),
    },
    {
      id: 'save',
      label: this.isEdit() ? 'Actualizar plan' : 'Crear plan',
      variant: 'primary',
      icon: 'save',
      loading: this.submitting(),
      disabled: this.submitting(),
    },
  ]);

  readonly planTypeOptions = [
    { value: 'base', label: 'Base' },
    { value: 'partner_custom', label: 'Custom de partner' },
    { value: 'promotional', label: 'Promocional' },
  ];

  readonly electronicEmissionOptions = [
    { value: 'included', label: 'Incluida' },
    { value: 'not_included', label: 'No incluida' },
    { value: 'undefined', label: 'Sin definir — no restringe' },
  ];

  /** cuotas-ia-planes: badge texts approved by Rafael (R6), no emojis (R25). */
  readonly aiTierOptions = [
    { value: 'esencial', label: 'IA Esencial' },
    { value: 'potenciada', label: 'IA x5 Potenciada' },
    { value: 'turbo', label: 'IA x10 Turbo' },
  ];

  readonly planStateOptions = [
    { value: 'draft', label: 'Borrador' },
    { value: 'active', label: 'Activo' },
    { value: 'archived', label: 'Archivado' },
  ];

  /** P7.1 — "Límites de Flujos": a number (storage in GB) and a "Sin límite" toggle per line. */
  readonly limitLines: { key: WorkflowLimitKey; label: string; help: string }[] = [
    { key: 'monthly_instances', label: 'Solicitudes por mes', help: 'Vacío = valor de la plataforma.' },
    { key: 'monthly_http_calls', label: 'Llamadas HTTP por mes', help: 'Vacío = valor de la plataforma.' },
    { key: 'storage_bytes', label: 'Almacenamiento (GB)', help: 'Vacío = valor de la plataforma.' },
  ];

  readonly limitsForm = new FormGroup(
    Object.fromEntries(
      WORKFLOW_LIMIT_KEYS.map((key) => [
        key,
        new FormGroup({
          value: new FormControl<number | string | null>(null),
          unlimited: new FormControl(false, { nonNullable: true }),
        }),
      ]),
    ) as Record<
      WorkflowLimitKey,
      FormGroup<{ value: FormControl<number | string | null>; unlimited: FormControl<boolean> }>
    >,
  );

  limitControl(key: WorkflowLimitKey, part: 'value' | 'unlimited') {
    return this.limitsForm.controls[key].controls[part];
  }

  form: FormGroup<PlanFormControls> = this.fb.group<PlanFormControls>({
    // Identity
    code: this.fb.nonNullable.control('', [Validators.required]),
    name: this.fb.nonNullable.control('', [Validators.required]),
    description: this.fb.nonNullable.control(''),
    // Type / state
    plan_type: this.fb.nonNullable.control<PlanType>('base', [Validators.required]),
    state: this.fb.nonNullable.control<PlanState>('draft', [Validators.required]),
    // Money
    setup_fee: this.fb.control<number | null>(null, [Validators.min(0)]),
    is_free: this.fb.nonNullable.control(false),
    // Grace + dunning
    grace_period_soft_days: this.fb.nonNullable.control(3, [Validators.min(0)]),
    grace_period_hard_days: this.fb.nonNullable.control(7, [Validators.min(0)]),
    suspension_day: this.fb.nonNullable.control(14, [Validators.min(0)]),
    cancellation_day: this.fb.nonNullable.control(30, [Validators.min(0)]),
    // Partner
    resellable: this.fb.nonNullable.control(true),
    max_partner_margin_pct: this.fb.control<number | null>(null, [Validators.min(0), Validators.max(100)]),
    // Promotional
    is_promotional: this.fb.nonNullable.control(false),
    redemption_code: this.fb.nonNullable.control('', [Validators.maxLength(64)]),
    promo_priority: this.fb.nonNullable.control(0, [Validators.min(0)]),
    // Display
    is_popular: this.fb.nonNullable.control(false),
    is_ai_plan: this.fb.nonNullable.control(false),
    // QUI-680b: a new plan starts «Sin definir» (NULL never restricts).
    electronic_emission: this.fb.nonNullable.control<ElectronicEmissionOption>('undefined'),
    // QUI-1092, QUI-1522: same defaults as the columns (only Vex starts on).
    vex_editor_enabled: this.fb.nonNullable.control(true),
    auto_accounting_enabled: this.fb.nonNullable.control(false),
    auto_payment_validation_enabled: this.fb.nonNullable.control(false),
    // QUI-1093: a new plan starts unlimited (empty = NULL).
    max_concurrent_sessions: this.fb.control<number | null>(null, [
      Validators.min(1),
      Validators.max(1000),
    ]),
    // cuotas-ia-planes: a new plan starts in IA Esencial (column defaults).
    ai_tier: this.fb.nonNullable.control<'esencial' | 'potenciada' | 'turbo'>('esencial'),
    ai_monthly_tokens: this.fb.nonNullable.control(50_000_000, [
      Validators.required,
      Validators.min(0),
      Validators.max(2_000_000_000),
    ]),
    // New plans start exempt (0 %), without terms and not as an API plan.
    tax_rate_pct: this.fb.nonNullable.control(0, [
      Validators.required,
      Validators.min(0),
      Validators.max(100),
    ]),
    terms_text: this.fb.nonNullable.control('', [Validators.maxLength(50000)]),
    is_api_plan: this.fb.nonNullable.control(false),
    sort_order: this.fb.nonNullable.control(0, [Validators.min(0)]),
    is_default: this.fb.nonNullable.control(false),
  });

  constructor() {
    const id = this.route.snapshot.paramMap.get('id');
    if (id) {
      this.planId.set(id);
      this.isEdit.set(true);
      // code es identificador inmutable post-creación
      this.form.controls.code.disable({ emitEvent: false });
      this.loadPlan(id);
    } else {
      // QUI-1297: todo plan nuevo arranca con el tope de voz de su nivel de IA.
      this.applyTierDefaultVoiceCap('esencial');
    }

    this.loadOtherPlans();
    this.bindFormRules();
  }

  private static readonly VOICE_CAP_BY_TIER: Record<'esencial' | 'potenciada' | 'turbo', number> = {
    esencial: 1800,
    potenciada: 9000,
    turbo: 18000,
  };

  private static readonly AI_TIER_LABELS: Record<'esencial' | 'potenciada' | 'turbo', string> = {
    esencial: 'IA Esencial',
    potenciada: 'IA Potenciada',
    turbo: 'IA Turbo',
  };

  private applyTierDefaultVoiceCap(tier: 'esencial' | 'potenciada' | 'turbo'): void {
    const nextCap = PlanFormComponent.VOICE_CAP_BY_TIER[tier] ?? 1800;
    this.sharedVoiceInvalid.set(false);
    this.aiEntitlements.set(
      completeAIEntitlements(this.aiEntitlements()).map((row) =>
        row.capability_key === 'voice_readout'
          ? { ...row, cap_value: nextCap, on_limit: 'block' }
          : row,
      ),
    );
  }

  private currentVoiceCapSeconds(): number | null | undefined {
    const enabledRows = completeAIEntitlements(this.aiEntitlements()).filter(
      (r) => r.capability_key === 'voice_readout' && r.enabled,
    );
    if (!enabledRows.length) return undefined;
    const finite = enabledRows
      .map((r) => r.cap_value)
      .filter((v): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0);
    return finite.length > 0 ? Math.min(...finite) : null;
  }

  confirmTierVoiceCapChange(): void {
    const pending = this.pendingTierVoiceChange();
    this.pendingTierVoiceChange.set(null);
    if (!pending) return;
    this.applyTierDefaultVoiceCap(pending.tier);
  }

  dismissTierVoiceCapChange(): void {
    this.pendingTierVoiceChange.set(null);
  }

  onTierVoiceModalOpenChange(open: boolean): void {
    if (!open) this.pendingTierVoiceChange.set(null);
  }

  private bindFormRules(): void {
    this.form.controls.is_promotional.valueChanges
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((isPromotional) => {
        this.applyPromotionalState(isPromotional);
      });

    this.form.controls.plan_type.valueChanges
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((type) => {
        const shouldBePromotional = type === 'promotional';
        const wasPromotional = this.form.controls.is_promotional.value;
        if (this.form.controls.is_promotional.value !== shouldBePromotional) {
          this.form.controls.is_promotional.setValue(shouldBePromotional, { emitEvent: false });
        }
        if (shouldBePromotional || wasPromotional) {
          this.applyPromotionalVisibility(shouldBePromotional);
        }
      });

    this.form.controls.is_free.valueChanges
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((isFree) => {
        this.applyFreePlanState(isFree);
      });

    this.form.controls.ai_tier.valueChanges
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((tier) => {
        const previousTier = this.lastAiTier();
        this.lastAiTier.set(tier);
        if (!this.isEdit()) {
          this.applyTierDefaultVoiceCap(tier);
          return;
        }
        if (tier === previousTier) return;
        const currentCap = this.currentVoiceCapSeconds();
        // Si la voz está apagada en este plan, mantenemos los rows coherentes con el nivel.
        if (currentCap === undefined) {
          this.applyTierDefaultVoiceCap(tier);
          return;
        }
        const prevDefault = PlanFormComponent.VOICE_CAP_BY_TIER[previousTier] ?? 1800;
        const nextDefault = PlanFormComponent.VOICE_CAP_BY_TIER[tier] ?? 1800;
        if (currentCap === nextDefault) return;
        if (currentCap === prevDefault) {
          this.applyTierDefaultVoiceCap(tier);
          return;
        }
        this.pendingTierVoiceChange.set({
          tier,
          tierLabel: PlanFormComponent.AI_TIER_LABELS[tier],
          nextMinutes: Math.round(nextDefault / 60),
          currentMinutes: currentCap === null ? null : Math.round((currentCap / 60) * 100) / 100,
        });
      });
  }

  private applyFreePlanState(isFree: boolean): void {
    this.isFreePlan.set(isFree);

    if (isFree) {
      const currentPricing = this.pricing();
      if (currentPricing?.some((item) => Number(item.price) > 0)) {
        this.paidPricingBeforeFree.set(currentPricing.map((item) => ({ ...item })));
      }
      this.setupFeeBeforeFree = this.form.controls.setup_fee.value;
      this.form.controls.setup_fee.setValue(null, { emitEvent: false });
      this.form.controls.setup_fee.disable({ emitEvent: false });
      this.pricing.update((items) =>
        (items?.length ? items : this.defaultPricing()).map((item) => ({
          ...item,
          price: 0,
        })),
      );
      return;
    }

    this.form.controls.setup_fee.enable({ emitEvent: false });
    this.form.controls.setup_fee.setValue(this.setupFeeBeforeFree, { emitEvent: false });

    const currentPricing = this.pricing() ?? [];
    const storedPaidPricing = this.paidPricingBeforeFree();
    if (storedPaidPricing?.length && currentPricing.every((item) => Number(item.price) === 0)) {
      this.pricing.set(storedPaidPricing.map((item) => ({ ...item })));
    }
  }

  private applyPromotionalState(isPromotional: boolean): void {
    const type = this.form.controls.plan_type.value;

    if (isPromotional && type !== 'promotional') {
      this.form.controls.plan_type.setValue('promotional', { emitEvent: false });
    }

    if (!isPromotional && type === 'promotional') {
      this.form.controls.plan_type.setValue('base', { emitEvent: false });
    }

    this.applyPromotionalVisibility(isPromotional);
  }

  private applyPromotionalVisibility(isPromotional: boolean): void {
    const nextResellable = !isPromotional;
    if (this.form.controls.resellable.value !== nextResellable) {
      this.form.controls.resellable.setValue(nextResellable, { emitEvent: false });
    }
  }

  /** Plans the AI capabilities can be copied from (the plan being edited is excluded). */
  private loadOtherPlans(): void {
    this.service
      .getPlans({ page: 1, limit: 100 })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) => {
          const currentId = this.planId();
          this.otherPlans.set(
            (res?.data ?? [])
              .filter((plan) => String(plan.id) !== currentId)
              .map((plan) => ({ id: String(plan.id), name: plan.name })),
          );
        },
        error: () => this.otherPlans.set([]),
      });
  }

  /** Loads the chosen plan and copies its AI rows into the form (nothing is saved yet). */
  onCopyAIFromPlan(planId: string): void {
    this.service
      .getPlanById(planId)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) => {
          if (!res.success) return;
          this.aiEntitlements.set(completeAIEntitlements(res.data.ai_entitlements));
        },
        error: (error) => {
          this.toast.error(extractApiErrorMessage(error), 'No se pudo copiar el plan');
        },
      });
  }

  private defaultPricing(): PlanPricing[] {
    return [
      {
        id: 'new-monthly',
        billing_cycle: 'monthly',
        price: 0,
        currency_code: 'COP',
        is_default: true,
      },
    ];
  }

  loadPlan(id: string): void {
    this.service.getPlanById(id).pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
      next: (res) => {
        if (!res.success) return;
        const plan = res.data;
        this.form.patchValue(
          {
            code: plan.code,
            name: plan.name,
            description: plan.description ?? '',
            plan_type: plan.plan_type,
            state: plan.state,
            setup_fee: plan.setup_fee,
            is_free: plan.is_free,
            grace_period_soft_days: plan.grace_period_soft_days ?? 0,
            grace_period_hard_days: plan.grace_period_hard_days ?? 0,
            suspension_day: plan.suspension_day ?? 0,
            cancellation_day: plan.cancellation_day ?? 0,
            resellable: plan.resellable,
            max_partner_margin_pct: plan.max_partner_margin_pct,
            is_promotional: plan.is_promotional,
            redemption_code: plan.redemption_code ?? '',
            promo_priority: plan.promo_priority ?? 0,
            is_popular: plan.is_popular,
            is_ai_plan: plan.is_ai_plan ?? false,
            electronic_emission: emissionOptionFor(plan.electronic_emission_enabled),
            vex_editor_enabled: plan.vex_editor_enabled !== false,
            auto_accounting_enabled: plan.auto_accounting_enabled === true,
            auto_payment_validation_enabled: plan.auto_payment_validation_enabled === true,
            max_concurrent_sessions: plan.max_concurrent_sessions ?? null,
            ai_tier: plan.ai_tier ?? 'esencial',
            ai_monthly_tokens: plan.ai_monthly_tokens ?? 50_000_000,
            tax_rate_pct: plan.tax_rate_pct ?? 0,
            terms_text: plan.terms_text ?? '',
            is_api_plan: plan.is_api_plan === true,
            sort_order: plan.sort_order ?? 0,
            is_default: plan.is_default,
          },
          { emitEvent: false },
        );
        this.lastAiTier.set((plan.ai_tier ?? 'esencial') as 'esencial' | 'potenciada' | 'turbo');
        this.sharedVoiceInvalid.set(false);
        this.pendingTierVoiceChange.set(null);
        this.aiEntitlements.set(completeAIEntitlements(plan.ai_entitlements));
        this.limitsForm.setValue(workflowLimitsToForm(plan.workflow_limits));
        this.isFreePlan.set(plan.is_free);
        this.termsVersion.set(plan.terms_version ?? 0);
        if (plan.is_free) {
          this.form.controls.setup_fee.disable({ emitEvent: false });
        } else {
          this.form.controls.setup_fee.enable({ emitEvent: false });
        }
        // Rehidratar TODOS los ciclos del grupo. El backend devuelve el grupo
        // completo en `plan.pricings`; usamos eso como fuente y caemos a
        // `plan.pricing` (legacy/derivado) solo si no llega el array.
        const rehydratedPricing = (plan.pricings?.length ? plan.pricings : plan.pricing) ?? [];
        this.pricing.set(
          plan.is_free
            ? rehydratedPricing.map((item) => ({ ...item, price: 0 }))
            : rehydratedPricing,
        );
        this.detailsMd.set(plan.details_md ?? '');
        // `feature_matrix` canónico es un arreglo; la forma de objeto legada se
        // normaliza al cargar y el aviso avisa que al guardar se convierte.
        this.legacyMatrix.set(isLegacyFeatureMatrix(plan.feature_matrix));
        this.includedItems.set(normalizeIncludedItems(plan.feature_matrix));
        this.graceDays.set(plan.grace_period_soft_days ?? plan.grace_threshold_days ?? 0);
      },
    });
  }

  onPricingChange(pricing: PlanPricing[]): void {
    this.pricing.set(pricing);
  }

  onDetailsMdChange(value: string): void {
    this.detailsMd.set(value ?? '');
  }

  onIncludedItemsChange(items: PlanIncludedItem[]): void {
    this.includedItems.set(items ?? []);
  }

  onGraceChange(days: number): void {
    this.graceDays.set(days);
    // Mantener consistencia con los controles del form
    this.form.patchValue({ grace_period_soft_days: days });
  }

  goBack(): void {
    this.router.navigate(['/super-admin/subscriptions/plans']);
  }

  onHeaderAction(id: string): void {
    if (id === 'cancel') this.goBack();
    if (id === 'save') this.onSubmit();
  }

  onSubmit(): void {
    if (this.form.invalid) {
      this.form.markAllAsTouched();
      return;
    }

    if (this.sharedVoiceInvalid()) {
      this.activeTab.set('ai-matrix');
      this.toast.error(
        'Revisa «Minutos de voz al mes»: ingresa al menos 1 minuto o activa «Sin límite».',
        'Capacidades de IA',
      );
      return;
    }

    // A line with a negative or out-of-range number would silently fall back to
    // the platform value: it is shown instead of saved.
    const badLimits = invalidWorkflowLimitLines(this.limitsForm.getRawValue());
    if (badLimits.length > 0) {
      const labels = this.limitLines
        .filter((line) => badLimits.includes(line.key))
        .map((line) => `«${line.label}»`)
        .join(', ');
      this.activeTab.set('workflows');
      this.toast.error(
        `Revisa ${labels}: usa un número desde 0 (las solicitudes y llamadas, hasta 2.147.483.647), «Sin límite» o déjalo vacío para usar el valor de la plataforma.`,
        'Límites de Flujos',
      );
      return;
    }

    // Defensa: garantizar al menos un item de pricing
    let pricing = this.pricing() ?? [];
    if (pricing.length === 0) {
      pricing = this.defaultPricing();
    }

    // Pricing default rige el base_price + billing_cycle + currency canónicos
    const pricingFirst = pricing.find((p) => p.is_default) ?? pricing[0];

    this.submitting.set(true);

    // getRawValue() incluye campos disabled (code en edit)
    const raw = this.form.getRawValue();
    const isFree = Boolean(raw.is_free);

    // Array completo de ciclos mapeado al contrato API
    // ({ billing_cycle, price, currency, is_default }). En planes gratuitos el
    // importe efectivo de cada ciclo se fuerza a 0.
    const pricings = pricing.map((p) => ({
      billing_cycle: p.billing_cycle,
      price: isFree ? 0 : Number(p.price ?? 0),
      currency: p.currency_code ?? 'COP',
      is_default: Boolean(p.is_default),
    }));

    const detailsMd = this.detailsMd().trim();

    // Los ítems «incluye» viajan SIEMPRE como arreglo (aunque vaya vacío): el
    // backend reemplaza el JSON completo, así que omitirlo dejaría el valor
    // anterior. Las filas sin etiqueta se descartan aquí porque el DTO las
    // rechaza con 400 y el usuario perdería el resto del formulario.
    const includedItems = this.includedItems().filter((item) => item.label.trim().length > 0);

    const { electronic_emission, ...formValues } = raw;
    const payload: Record<string, any> = {
      ...formValues,
      // QUI-680b: always sent with the value shown (NULL included), so saving
      // never turns «Sin definir» into «No incluida».
      electronic_emission_enabled: emissionValueFor(electronic_emission),
      // Campos canónicos derivados del ciclo default (back-compat)
      base_price: isFree ? 0 : Number(pricingFirst.price ?? 0),
      currency: pricingFirst.currency_code ?? 'COP',
      billing_cycle: pricingFirst.billing_cycle ?? 'monthly',
      // Array completo de ciclos (multi-cycle)
      pricings,
      details_md: detailsMd || null,
      setup_fee: isFree ? null : raw.setup_fee,
      is_free: isFree,
      redemption_code: raw.redemption_code.trim() || null,
      // The COMPLETE list (one row per catalog entry) so saving never drops a
      // capability. `ai_feature_flags` is no longer sent: the backend derives it.
      // PR A planes (3A): an API plan carries no AI, and the backend rejects
      // it with any AI on, so every AI switch is sent off.
      ai_entitlements: raw.is_api_plan
        ? completeAIEntitlements(this.aiEntitlements()).map((row) => ({
            ...row,
            enabled: false,
          }))
        : completeAIEntitlements(this.aiEntitlements()),
      ...(raw.is_api_plan && { is_ai_plan: false }),
      // Empty section = null: clears the limits so the platform defaults apply.
      workflow_limits: buildWorkflowLimits(this.limitsForm.getRawValue()),
      feature_matrix: includedItems,
    };

    // En modo edit no reenviamos code (es inmutable e identificador del recurso)
    if (this.isEdit()) {
      delete payload['code'];
    }

    const request = this.isEdit()
      ? this.service.updatePlan(this.planId()!, payload)
      : this.service.createPlan(payload as any);

    request.pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
      next: (res) => {
        if (res.success) {
          this.router.navigate(['/super-admin/subscriptions/plans']);
        }
        this.submitting.set(false);
      },
      error: (error) => {
        // F6 — el 400 por referencia rota (SUBSCRIPTION_VALIDATION) llega con
        // el detalle de qué key falta; se muestra tal cual en lugar de tragarlo.
        this.toast.error(extractApiErrorMessage(error), 'No se pudo guardar el plan');
        this.submitting.set(false);
      },
    });
  }
}
