import {
  Component,
  ChangeDetectionStrategy,
  signal,
  computed,
  inject,
  DestroyRef,
  model,
  output,
  viewChild,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { Actions, ofType } from '@ngrx/effects';
import { firstValueFrom, race, timer, take } from 'rxjs';
import * as AuthActions from '../../../core/store/auth/auth.actions';

import {
  FormsModule,
  ReactiveFormsModule,
  FormBuilder,
  FormGroup,
  Validators,
} from '@angular/forms';
import { ModalComponent } from '../modal/modal.component';
import { ButtonComponent } from '../button/button.component';
import { IconComponent } from '../icon/icon.component';
import { WelcomeStepComponent } from './steps/welcome-step.component';
import { EmailVerificationStepComponent } from './steps/email-verification-step.component';
import { UserSetupStepComponent } from './steps/user-setup-step.component';
import { OrganizationSetupStepComponent } from './steps/organization-setup-step.component';
import { StoreSetupStepComponent } from './steps/store-setup-step.component';
import { AppConfigStepComponent } from './steps/app-config-step.component';
import { CompletionStepComponent } from './steps/completion-step.component';
import { TermsStepComponent } from './steps/terms-step.component';
import { PlanStepComponent } from './steps/plan-step.component';
import { PartnerCompanyStepComponent } from './steps/partner-company-step.component';
import {
  OnboardingWizardService,
  OnboardingFiscalData,
} from '../../../core/services/onboarding-wizard.service';
import { AuthFacade } from '../../../core/store/auth/auth.facade';
import { ToastService } from '../toast/toast.service';
import { EnvironmentSwitchService } from '../../../core/services/environment-switch.service';
import { PlanIntentRedirectService } from '../../../core/services/plan-intent-redirect.service';
import { PlanIntentService } from '../../../core/services/plan-intent.service';
import { isApiPlan, resolveIntendedPlan } from '../../../core/services/plan-intent.util';
import { PublicPlan, PublicPlansService } from '../../../public/pricing/services/public-plans.service';
import { parseApiError } from '../../../core/utils/parse-api-error';
import { OnboardingFiscalValue } from './components/onboarding-fiscal-section/onboarding-fiscal-section.component';
import { VENDIX_BRAND_COLORS } from '../../../core/constants/vendix-brand-colors';

interface WizardStep {
  id: number;
  title: string;
  description: string;
  icon: string;
}

@Component({
  selector: 'app-onboarding-modal',
  standalone: true,
  imports: [
    FormsModule,
    ReactiveFormsModule,
    ModalComponent,
    ButtonComponent,
    IconComponent,
    WelcomeStepComponent,
    EmailVerificationStepComponent,
    UserSetupStepComponent,
    OrganizationSetupStepComponent,
    StoreSetupStepComponent,
    AppConfigStepComponent,
    CompletionStepComponent,
    TermsStepComponent,
    PlanStepComponent,
    PartnerCompanyStepComponent,
],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <app-modal
      [(isOpen)]="isOpen"
      [title]="currentStepInfo()?.title || ''"
      [subtitle]="currentStepInfo()?.description || ''"
      size="xl-mid"
      [showCloseButton]="false"
      [closeOnBackdrop]="false"
      (closed)="onClosed()"
      >
      <!-- Progress Bar -->
      @if (businessType() || isPartnerMode()) {
        <div class="mb-6">
          <div class="flex justify-between items-center mb-2">
            <span class="text-sm text-[var(--color-text-secondary)]"
              >Paso {{ stepPosition() }} de {{ steps().length }}</span
              >
              <span class="text-sm text-[var(--color-text-secondary)]"
                >{{ Math.round(progress()) }}%</span
                >
              </div>
              <div class="w-full bg-[var(--color-background)] rounded-full h-2">
                <div
                  class="bg-[var(--color-primary)] h-2 rounded-full transition-all duration-300 ease-out"
                  [style.width.%]="progress()"
                ></div>
              </div>
            </div>
          }
    
          <!-- Step Content -->
          <div class="min-h-[300px] sm:min-h-[400px]">
            <!-- Step 1: Welcome & App Type Selection (Obligatorio) -->
            @if (currentStep() === 1 && !isPartnerMode() && !detectingPartner()) {
              <app-welcome-step
                [userFirstName]="userName()"
                (businessTypeSelected)="onBusinessTypeSelected($event)"
                (selectionChanged)="onSelectionChanged()"
              ></app-welcome-step>
            }
    
            <!-- Step 2: Email Verification (Obligatorio) -->
            @if (currentStep() === 2 && (businessType() || isPartnerMode())) {
              <app-email-verification-step
                (nextStep)="nextStep()"
                (previousStep)="previousStep()"
              ></app-email-verification-step>
            }
    
            <!-- Step 3: User Setup with Address (Obligatorio) -->
            @if (currentStep() === 3 && (businessType() || isPartnerMode())) {
              <app-user-setup-step
                [formGroup]="userForm"
                (previousStep)="previousStep()"
              ></app-user-setup-step>
            }
    
            <!-- Modo aliado (plan Vendix Factura API): sin tienda ni prueba -->
            @if (isPartnerMode() && currentStep() === 4) {
              <app-partner-company-step
                [formGroup]="partnerForm"
                [planName]="apiPartnerPlan()?.name ?? null"
                [termsText]="partnerTermsText()"
              ></app-partner-company-step>
            }
            @if (isPartnerMode() && currentStep() === 5) {
              <app-terms-step
                (completed)="onTermsAccepted()"
                (back)="previousStep()"
              ></app-terms-step>
            }
            @if (isPartnerMode() && currentStep() === 6) {
              <app-plan-step (continued)="nextStepFromPlan()"></app-plan-step>
            }

            <!-- Store Flow (Steps 4-6) -->
            @if (businessType() === 'STORE' && currentStep() > 3) {
              <!-- Step 4: Store Setup -->
              @if (currentStep() === 4) {
                <app-store-setup-step
                  [formGroup]="storeForm"
                  [businessType]="businessType()"
                  [fiscalInitialValue]="storeFiscalInitialValue()"
                  (fiscalValueChange)="onStoreFiscalChange($event)"
                  (fiscalValidityChange)="storeFiscalValid.set($event)"
                  (previousStep)="previousStep()"
                ></app-store-setup-step>
              }
              <!-- Step 5: App Configuration -->
              @if (currentStep() === 5) {
                <app-app-config-step
                  [formGroup]="appConfigForm"
                  (previousStep)="previousStep()"
                ></app-app-config-step>
              }
              <!-- Step 6: Terms & Conditions -->
              @if (currentStep() === 6) {
                <app-terms-step
                  (completed)="onTermsAccepted()"
                  (back)="previousStep()"
                ></app-terms-step>
              }
              <!-- Step 7: Choose your plan (frontend only, S2) -->
              @if (currentStep() === 7) {
                <app-plan-step (continued)="nextStepFromPlan()"></app-plan-step>
              }
              <!-- Step 8: Completion -->
              @if (currentStep() === 8) {
                <app-completion-step
                  [wizardData]="wizardData()"
                  [isCompleting]="isSubmitting()"
                  (complete)="completeWizard()"
                  (goBack)="previousStep()"
                ></app-completion-step>
              }
            }
    
            <!-- Organization Flow (Steps 4-8) -->
            @if (businessType() === 'ORGANIZATION' && currentStep() > 3) {
              <!-- Step 4: Organization Setup -->
              @if (currentStep() === 4) {
                <app-organization-setup-step
                  [formGroup]="organizationForm"
                  [isAutoGenerated]="false"
                  [businessType]="businessType()"
                  [fiscalInitialValue]="orgFiscalInitialValue()"
                  (fiscalValueChange)="onOrgFiscalChange($event)"
                  (fiscalValidityChange)="orgFiscalValid.set($event)"
                  (previousStep)="previousStep()"
                ></app-organization-setup-step>
              }
              <!-- Step 5: Store Setup (Preloaded with organization data) -->
              @if (currentStep() === 5) {
                <app-store-setup-step
                  [formGroup]="storeForm"
                  [businessType]="businessType()"
                  (previousStep)="previousStep()"
                ></app-store-setup-step>
              }
              <!-- Step 6: App Configuration -->
              @if (currentStep() === 6) {
                <app-app-config-step
                  [formGroup]="appConfigForm"
                  (previousStep)="previousStep()"
                ></app-app-config-step>
              }
              <!-- Step 7: Terms & Conditions -->
              @if (currentStep() === 7) {
                <app-terms-step
                  (completed)="onTermsAccepted()"
                  (back)="previousStep()"
                ></app-terms-step>
              }
              <!-- Step 8: Choose your plan (frontend only, S2) -->
              @if (currentStep() === 8) {
                <app-plan-step (continued)="nextStepFromPlan()"></app-plan-step>
              }
              <!-- Step 9: Completion -->
              @if (currentStep() === 9) {
                <app-completion-step
                  [wizardData]="wizardData()"
                  [isCompleting]="isSubmitting()"
                  (complete)="completeWizard()"
                  (goBack)="previousStep()"
                ></app-completion-step>
              }
            }
          </div>
    
          <!-- Unified Footer Navigation - Always visible except on step 1 without business type -->
          @if (showFooter()) {
            <div class="onboarding-footer" slot="footer">
              <!-- Left side: Back button + Skip -->
              <div class="flex items-center gap-2">
                @if (canGoBack() && !isCompletionStep()) {
                  <app-button
                    variant="outline"
                    size="xsm"
                    (clicked)="previousStep()"
                    >
                    <app-icon name="arrow-left" size="14" slot="icon" ></app-icon>
                    @if (!isTermsStep()) {
                      Anterior
                    }
                  </app-button>
                }
              </div>
              <!-- Right side: Next/Complete/Terms Actions -->
              <div class="flex items-center gap-2">
                <!-- Terms step: Accept All button -->
                @if (isTermsStep() && termsStep()) {
                  <app-button
                    variant="outline"
                    size="xsm"
                    [disabled]="termsStep()!.submitting()"
                    (clicked)="termsStep()!.acceptAllAndSubmit()"
                    >
                    <app-icon name="check-check" size="14" slot="icon" ></app-icon>
                    Aceptar todo
                  </app-button>
                }
                <!-- Completion step: Go to store button -->
                @if (isCompletionStep()) {
                  <app-button
                    variant="primary"
                    size="xsm"
                    [disabled]="isSubmitting() || isProcessing()"
                    (clicked)="completeWizard()"
                    >
                    {{ isSubmitting() ? 'Finalizando...' : 'Ir a mi comercio' }}
                    @if (!isSubmitting()) {
                      <app-icon
                        name="arrow-right"
                        size="14"
                        slot="icon"
                      ></app-icon>
                    }
                    @if (isSubmitting()) {
                      <app-icon
                        name="loader-2"
                        size="14"
                        slot="icon"
                        [spin]="true"
                      ></app-icon>
                    }
                  </app-button>
                }
                <!-- Regular next button (not on completion or terms) -->
                @if (!isCompletionStep() && !isTermsStep() && !isPlanStep()) {
                  <app-button
                    variant="primary"
                    size="xsm"
                    (clicked)="nextStep()"
            [disabled]="
              isSubmitting() || isProcessing() || !canProceedFromCurrentStep()
            "
                    >
                    {{ nextButtonText() }}
                    @if (!isSubmitting()) {
                      <app-icon
                        name="arrow-right"
                        size="14"
                        slot="icon"
                      ></app-icon>
                    }
                    @if (isSubmitting()) {
                      <app-icon
                        name="loader-2"
                        size="14"
                        slot="icon"
                        [spin]="true"
                      ></app-icon>
                    }
                  </app-button>
                }
                <!-- Terms step: Accept selected button -->
                @if (isTermsStep() && termsStep()) {
                  <app-button
                    variant="primary"
                    size="xsm"
                    [disabled]="!termsStep()!.allAccepted || termsStep()!.submitting()"
                    (clicked)="termsStep()!.submitAcceptances()"
                    >
                    {{ termsStep()!.submitting() ? 'Procesando...' : 'Continuar' }}
                    @if (!termsStep()!.submitting()) {
                      <app-icon
                        name="arrow-right"
                        size="14"
                        slot="icon"
                      ></app-icon>
                    }
                    @if (termsStep()!.submitting()) {
                      <app-icon
                        name="loader-2"
                        size="14"
                        slot="icon"
                        [spin]="true"
                      ></app-icon>
                    }
                  </app-button>
                }
              </div>
            </div>
          }
        </app-modal>
    `,
  styleUrls: ['./onboarding-modal.component.scss'],
})
export class OnboardingModalComponent {
  // --- Two-way binding ---
  readonly isOpen = model<boolean>(false);

  // --- Outputs ---
  readonly completed = output<void>();

  // --- ViewChild as signals ---
  readonly termsStep = viewChild(TermsStepComponent);
  readonly emailVerificationStep = viewChild(EmailVerificationStepComponent);
  readonly welcomeStep = viewChild(WelcomeStepComponent);

  // --- Services ---
  private readonly destroyRef = inject(DestroyRef);
  private readonly fb = inject(FormBuilder);
  private readonly wizardService = inject(OnboardingWizardService);
  private readonly authFacade = inject(AuthFacade);
  private readonly actions$ = inject(Actions);
  private readonly toastService = inject(ToastService);
  private readonly envSwitchService = inject(EnvironmentSwitchService);
  private readonly planIntentRedirect = inject(PlanIntentRedirectService);
  private readonly planIntent = inject(PlanIntentService);
  private readonly publicPlans = inject(PublicPlansService);


  // --- State signals ---
  readonly isProcessing = signal(false);
  readonly currentStep = signal(1);
  readonly isSubmitting = signal(false);
  readonly wizardData = signal<any>({});
  readonly wizardStatus = signal<any>(null);
  readonly businessType = signal<'STORE' | 'ORGANIZATION' | null>(null);
  readonly userName = signal('');

  // --- Modo aliado (plan Vendix Factura API: S3, K8, D16, D17) ---
  /** Hay un plan recordado y aún se resuelve si es el de API (evita el parpadeo de «Tienda/Organización»). */
  readonly detectingPartner = signal(!!this.planIntent.read()?.plan);
  readonly isPartnerMode = signal(false);
  readonly apiPartnerPlan = signal<PublicPlan | null>(null);
  private readonly partnerTerms = signal<{ terms_text: string | null; terms_version: number } | null>(null);
  readonly partnerTermsText = computed(() => this.partnerTerms()?.terms_text ?? null);
  partnerForm: FormGroup = new FormGroup({});

  // --- Fiscal section state (optional, captured from the reusable component) ---
  readonly orgFiscalValue = signal<Partial<OnboardingFiscalValue> | null>(null);
  readonly orgFiscalValid = signal(true);
  readonly storeFiscalValue = signal<Partial<OnboardingFiscalValue> | null>(
    null,
  );
  readonly storeFiscalValid = signal(true);

  // Prefill the org fiscal section from the user's organization data, if any.
  readonly orgFiscalInitialValue = signal<Partial<OnboardingFiscalValue> | null>(
    null,
  );
  readonly storeFiscalInitialValue =
    signal<Partial<OnboardingFiscalValue> | null>(null);

  // Dynamic steps based on business type
  readonly steps = signal<WizardStep[]>([]);

  // Store-specific steps (6 steps total - Store first, organization auto-generated)
  storeSteps: WizardStep[] = [
    {
      id: 1,
      title: '¡Bienvenido a Vendix!',
      description: 'Vamos a configurar tu comercio',
      icon: 'sparkles',
    },
    {
      id: 2,
      title: 'Verifica tu email',
      description: 'Confirma tu identidad para continuar',
      icon: 'mail',
    },
    {
      id: 3,
      title: 'Tu información',
      description: 'Completa tu perfil y dirección',
      icon: 'user',
    },
    {
      id: 4,
      title: 'Configura tu comercio',
      description: 'Datos básicos de tu negocio',
      icon: 'store',
    },
    {
      id: 5,
      title: 'Personaliza tu app',
      description: 'Branding, colores y dominio',
      icon: 'palette',
    },
    {
      id: 6,
      title: 'Términos y Condiciones',
      description: 'Revisa y acepta los documentos legales',
      icon: 'file-text',
    },
    {
      id: 7,
      title: 'Elige tu plan',
      description: 'Empieza con la prueba gratis o activa un plan',
      icon: 'credit-card',
    },
    {
      id: 8,
      title: '¡Todo listo!',
      description: 'Tu comercio está configurado',
      icon: 'check-circle',
    },
  ];

  // Organization-specific steps (8 steps total - Organization first)
  organizationSteps: WizardStep[] = [
    {
      id: 1,
      title: '¡Bienvenido a Vendix!',
      description: 'Vamos a configurar tu organización',
      icon: 'sparkles',
    },
    {
      id: 2,
      title: 'Verifica tu email',
      description: 'Confirma tu identidad para continuar',
      icon: 'mail',
    },
    {
      id: 3,
      title: 'Tu información',
      description: 'Completa tu perfil y dirección',
      icon: 'user',
    },
    {
      id: 4,
      title: 'Configura tu organización',
      description: 'Datos de tu empresa',
      icon: 'building',
    },
    {
      id: 5,
      title: 'Configura tu comercio',
      description: 'Tu punto de venta principal',
      icon: 'store',
    },
    {
      id: 6,
      title: 'Personaliza tu app',
      description: 'Branding, colores y dominio',
      icon: 'palette',
    },
    {
      id: 7,
      title: 'Términos y Condiciones',
      description: 'Revisa y acepta los documentos legales',
      icon: 'file-text',
    },
    {
      id: 8,
      title: 'Elige tu plan',
      description: 'Empieza con la prueba gratis o activa un plan',
      icon: 'credit-card',
    },
    {
      id: 9,
      title: '¡Todo listo!',
      description: 'Tu organización está configurada',
      icon: 'check-circle',
    },
  ];

  /** Pasos del aliado (P9 = A): correo → tus datos → tu empresa → términos de plataforma → tu plan. */
  partnerSteps: WizardStep[] = [
    { id: 2, title: 'Verifica tu email', description: 'Confirma tu identidad para continuar', icon: 'mail' },
    { id: 3, title: 'Tu información', description: 'Completa tu perfil y dirección', icon: 'user' },
    { id: 4, title: 'Tu empresa', description: 'NIT y razón social de tu empresa aliada', icon: 'building' },
    { id: 5, title: 'Términos y Condiciones', description: 'Revisa y acepta los documentos legales', icon: 'file-text' },
    { id: 6, title: 'Tu plan', description: 'Agrega y paga tus comercios desde tu panel', icon: 'credit-card' },
  ];

  // Forms
  userForm: FormGroup = new FormGroup({});
  organizationForm: FormGroup = new FormGroup({});
  storeForm: FormGroup = new FormGroup({});
  appConfigForm: FormGroup = new FormGroup({});

  // Math utility for template
  readonly Math = Math;

  constructor() {
    this.initializeForms();
    this.loadUserData();
    this.subscribeToWizardData();
  }

  onBusinessTypeSelected(event: {
    type: 'STORE' | 'ORGANIZATION';
  }): void {
    if (this.isProcessing()) return;
    this.isProcessing.set(true);

    this.businessType.set(event.type);

    // Smart Check: Skip if already selected same type
    const currentAppType =
      this.wizardStatus()?.user_settings?.config?.selected_app_type;
    const currentFiscalScope =
      this.wizardStatus()?.user_settings?.config?.selected_fiscal_scope;
    const newAppType = event.type === 'STORE' ? 'STORE_ADMIN' : 'ORG_ADMIN';
    // Fiscal scope is derived from the business type only: STORE -> STORE,
    // ORGANIZATION -> consolidated ORGANIZATION. ORGANIZATION + STORE is no
    // longer offered in onboarding.
    const fiscalScope = event.type === 'STORE' ? 'STORE' : 'ORGANIZATION';

    if (currentAppType === newAppType && currentFiscalScope === fiscalScope) {
      this.steps.set(
        event.type === 'STORE' ? this.storeSteps : this.organizationSteps,
      );
      this.updateAppConfigForm();
      this.updateFormBasedOnBusinessType();
      this.wizardService.nextStep();
      this.isProcessing.set(false);
      return;
    }

    // Call backend to save app type selection
    this.wizardService
      .selectAppType({
        app_type: event.type === 'STORE' ? 'STORE_ADMIN' : 'ORG_ADMIN',
        fiscal_scope: fiscalScope,
        notes: `User selected ${event.type} approach`,
      })
      .subscribe({
        next: (response) => {
          this.toastService.success(
            'Tipo de negocio seleccionado correctamente',
          );

          // Update local state
          this.steps.set(
            event.type === 'STORE' ? this.storeSteps : this.organizationSteps,
          );
          this.updateAppConfigForm();
          this.updateFormBasedOnBusinessType();

          // Move to next step
          this.wizardService.nextStep();
          this.isProcessing.set(false);
        },
        error: (error) => {
          console.error('Error selecting app type:', error);
          this.toastService.error(
            error?.error?.message || 'Error al seleccionar tipo de negocio',
            'Error',
          );
          this.isProcessing.set(false);
        },
      });
  }

  onSelectionChanged(): void {
    // No-op: signals trigger CD automatically
  }

  onOrgFiscalChange(value: Partial<OnboardingFiscalValue>): void {
    this.orgFiscalValue.set(value);
  }

  onStoreFiscalChange(value: Partial<OnboardingFiscalValue>): void {
    this.storeFiscalValue.set(value);
  }

  /**
   * Build the optional `fiscal_data` payload from the captured fiscal value.
   * Returns `undefined` when the user left every field empty so we never send
   * an empty fiscal object to the backend.
   */
  private buildFiscalData(
    value: Partial<OnboardingFiscalValue> | null,
  ): OnboardingFiscalData | undefined {
    if (!value) return undefined;

    const fiscalData: OnboardingFiscalData = {};
    if (value.legal_name?.trim()) fiscalData.legal_name = value.legal_name.trim();
    if (value.nit?.trim()) fiscalData.nit = value.nit.trim();
    if (value.nit_dv?.trim()) fiscalData.nit_dv = value.nit_dv.trim();

    // Type and regime are only meaningful when an identifier was provided.
    if (fiscalData.nit) {
      if (value.nit_type) fiscalData.nit_type = value.nit_type;
      if (value.tax_regime) fiscalData.tax_regime = value.tax_regime;
    }

    return Object.keys(fiscalData).length > 0 ? fiscalData : undefined;
  }

  private updateAppConfigForm(): void {
    if (this.businessType() === 'STORE') {
      this.appConfigForm.patchValue({
        app_type: 'STORE_ADMIN',
      });
    } else {
      this.appConfigForm.patchValue({
        app_type: 'ORG_ADMIN',
      });
    }
  }

  private updateFormBasedOnBusinessType(): void {
    if (this.businessType() === 'STORE') {
      // For single store, organization is auto-generated in backend when store is created
      // No need to populate organization form since it won't be shown
    } else if (this.businessType() === 'ORGANIZATION') {
      // For organization first, preload store form with organization data
      this.organizationForm.valueChanges
        .pipe(takeUntilDestroyed(this.destroyRef))
        .subscribe((orgData) => {
          if (orgData.name) {
            // Extract base name without "Org" if exists
            const baseName = orgData.name.replace(/\s+Org$/i, '');
            this.storeForm.patchValue({
              name: baseName,
              description: `Comercio principal de ${orgData.name}`,
              phone: orgData.phone || '',
            });
          }
        });
    }
  }

  private initializeForms(): void {
    // User Form with Address
    this.userForm = this.fb.group({
      // Personal Information (all optional as shown in UI)
      first_name: [''],
      last_name: [''],
      phone: [''],

      // Address Information
      address_line1: [''],
      address_line2: [''],
      city: [''],
      state_province: [''],
      postal_code: [''],
      country_code: ['CO'],
    });

    // Organization Form
    this.organizationForm = this.fb.group({
      name: ['', Validators.required],
      description: [''],
      // Fiscal/legal data (legal_name, NIT, tax_regime…) is now captured by the
      // optional `app-onboarding-fiscal-section` and sent as `fiscal_data`.
      email: ['', [Validators.required, Validators.email]],
      phone: [''],
      website: [''],
    });

    // Store Form
    this.storeForm = this.fb.group({
      name: ['', Validators.required],
      description: [''],
      store_type: ['hybrid', Validators.required],
      // Multi-select industry picker (at least one required). Default
      // `['retail']` keeps the existing tenant behavior untouched; the
      // store-setup-step renders multi-toggle cards that mutate this
      // array in place. The backend DTO also enforces `@ArrayMinSize(1)`
      // as a server-side safety net.
      industries: [['retail'], Validators.required],
      timezone: ['America/Bogota', Validators.required],
      currency: ['COP', Validators.required],
      // Address fields are now optional as requested
      address_line1: [''],
      city: [''],
      state_province: [''],
      postal_code: [''],
      country_code: ['CO'],
    });

    // App Config Form
    this.appConfigForm = this.fb.group({
      app_type: ['ORG_ADMIN', Validators.required],
      primary_color: [VENDIX_BRAND_COLORS.primary, Validators.required],
      secondary_color: [VENDIX_BRAND_COLORS.secondary, Validators.required],
      accent_color: [VENDIX_BRAND_COLORS.accent], // Optional accent/tertiary color
      use_custom_domain: [false],
      custom_domain: [''],
      subdomain: [''],
    });

    // Aliado: razón social, NIT y casilla de los términos del plan
    this.partnerForm = this.fb.group({
      legal_name: ['', [Validators.required, Validators.minLength(2)]],
      tax_id: ['', [Validators.required, Validators.minLength(5)]],
      terms_accepted: [false],
    });

    // Setup data preloading
    this.setupDataPreloading();
  }

  private setupDataPreloading(): void {
    // User address → Store address preloading
    this.userForm.valueChanges
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((userData) => {
        if (
          userData.address_line1 ||
          userData.city ||
          userData.state_province ||
          userData.postal_code ||
          userData.country_code
        ) {
          this.storeForm.patchValue(
            {
              address_line1: userData.address_line1 || '',
              city: userData.city || '',
              state_province: userData.state_province || '',
              postal_code: userData.postal_code || '',
              country_code: userData.country_code || 'CO',
            },
            { emitEvent: false },
          );
        }
      });

    // User address → Organization address preloading
    this.userForm.valueChanges
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((userData) => {
        // For organization, we can preload phone if available
        if (userData.phone && !this.organizationForm.value.phone) {
          this.organizationForm.patchValue(
            {
              phone: userData.phone,
            },
            { emitEvent: false },
          );
        }
      });

    // Organization address → Store address preloading
    this.organizationForm.valueChanges
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((orgData) => {
        if (orgData.name) {
          // Extract base name without "Org" if exists
          const baseName = orgData.name.replace(/\s+Org$/i, '');
          this.storeForm.patchValue(
            {
              name: baseName,
              description: `Comercio principal de ${orgData.name}`,
              phone: orgData.phone || '',
            },
            { emitEvent: false },
          );
        }
      });
  }

  private loadUserData(): void {
    this.authFacade.user$
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((user) => {
        if (user) {
          // Set user name for welcome greeting
          this.userName.set(user.first_name || 'Usuario');

          // Pre-fill user form with personal information
          if (user.first_name)
            this.userForm.patchValue({ first_name: user.first_name });
          if (user.last_name)
            this.userForm.patchValue({ last_name: user.last_name });
          if (user.phone) this.userForm.patchValue({ phone: user.phone });

          // Pre-fill user address if available
          if (user.addresses && user.addresses.length > 0) {
            const primaryAddress =
              user.addresses.find((addr: any) => addr.is_primary) ||
              user.addresses[0];
            if (primaryAddress) {
              this.userForm.patchValue({
                address_line1: primaryAddress.address_line1 || '',
                address_line2: primaryAddress.address_line2 || '',
                city: primaryAddress.city || '',
                state_province: primaryAddress.state_province || '',
                postal_code: primaryAddress.postal_code || '',
                country_code: primaryAddress.country_code || 'CO',
              });
            }
          }

          // Pre-fill organization form
          if (user.organizations?.name) {
            this.organizationForm.patchValue({
              name: user.organizations.name,
              description: user.organizations.description || '',
              email: user.organizations.email || user.email,
              phone: user.organizations.phone || user.phone,
              website: user.organizations.website || '',
            });

            // Seed the optional fiscal section with any known legal data.
            const legalName = user.organizations.legal_name;
            if (legalName) {
              this.orgFiscalInitialValue.set({ legal_name: legalName });
            }
          }
        }
      });
  }

  private subscribeToWizardData(): void {
    this.wizardService.currentStep$
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((step) => {
        this.currentStep.set(step);
      });

    // Load wizard status from backend to sync current step - only once on init
    this.wizardService.getWizardStatus().subscribe({
      next: (response) => {
        if (response.success && response.data) {
          this.wizardStatus.set(response.data); // Save status for smart navigation
          // Set business type based on selected app type
          const userSettings = response.data.user_settings?.config;
          const selectedAppType = userSettings?.selected_app_type;

          if (selectedAppType) {
            const resolvedType: 'STORE' | 'ORGANIZATION' =
              selectedAppType === 'STORE_ADMIN' ? 'STORE' : 'ORGANIZATION';
            this.businessType.set(resolvedType);

            // Sync service state
            this.wizardService.setAppType(selectedAppType);

            this.steps.set(
              resolvedType === 'STORE' ? this.storeSteps : this.organizationSteps,
            );
            this.updateAppConfigForm();
            this.updateFormBasedOnBusinessType();

            // Pre-fill App Config form with previous data if exists
            if (response.data.onboarding_data) {
              this.appConfigForm.patchValue(response.data.onboarding_data, {
                emitEvent: false,
              });
            }
          }

          // Sync current step from backend
          if (response.data.current_step) {
            this.wizardService.goToStep(response.data.current_step);
          }
        }
        void this.detectPartnerMode();
      },
      error: (error) => {
        console.error('Error loading wizard status:', error);
        void this.detectPartnerMode();
      },
    });
  }

  /**
   * Si el plan recordado resuelve a un plan de API (`isApiPlan`), el modal entra
   * en modo aliado: sin «Tienda/Organización» ni pasos de tienda o de
   * configuración de app. Un registro normal no cambia.
   */
  private async detectPartnerMode(): Promise<void> {
    try {
      const intent = await this.planIntent.hydrateFromServer();
      if (!intent?.plan) return;
      const res = await firstValueFrom(this.publicPlans.list$);
      const rows = res?.success && Array.isArray(res.data) ? res.data : [];
      const row = resolveIntendedPlan(rows, intent);
      if (!row || !isApiPlan(row)) return;

      try {
        const terms = await firstValueFrom(this.publicPlans.terms$(row.id));
        if (terms?.success) this.partnerTerms.set(terms.data);
      } catch {
        // Sin texto de términos disponible: el backend vuelve a validar.
      }

      this.apiPartnerPlan.set(row);
      this.businessType.set(null);
      this.steps.set(this.partnerSteps);
      this.isPartnerMode.set(true);
      const step = this.wizardService.currentStep();
      if (step < 2) this.wizardService.goToStep(2);
      else if (step > 6) this.wizardService.goToStep(6);
    } catch {
      // Sin plan resoluble: sigue el registro normal.
    } finally {
      this.detectingPartner.set(false);
    }
  }

  readonly currentStepInfo = computed<WizardStep | undefined>(() =>
    this.steps().find((s) => s.id === this.currentStep()),
  );

  readonly progress = computed<number>(() => {
    // If no business type selected yet, show 0%
    if (!this.businessType()) return 0;
    return (this.currentStep() / this.steps().length) * 100;
  });

  /** Posición dentro de los pasos de este flujo (en el aliado los ids empiezan en 2). */
  readonly stepPosition = computed<number>(() => {
    const index = this.steps().findIndex((s) => s.id === this.currentStep());
    return index >= 0 ? index + 1 : this.currentStep();
  });

  readonly canGoBack = computed<boolean>(() =>
    this.isPartnerMode() ? this.currentStep() > 2 : this.currentStep() > 1,
  );

  readonly canGoNext = computed<boolean>(
    () => this.currentStep() < this.steps().length,
  );

  /**
   * Check if the user can proceed from the current step.
   * Step 1: Business type must be selected
   * Step 2: Email must be verified
   */
  readonly canProceedFromCurrentStep = computed<boolean>(() => {
    // Step 1 requires business type selection
    if (this.currentStep() === 1) {
      return !!this.welcomeStep()?.selectedType || !!this.businessType();
    }
    // Step 2 is email verification - require verified email
    if (this.currentStep() === 2) {
      return this.emailVerificationStep()?.isEmailVerified ?? false;
    }
    return true;
  });

  readonly isTermsStep = computed<boolean>(
    () =>
      (this.isPartnerMode() && this.currentStep() === 5) ||
      (this.businessType() === 'STORE' && this.currentStep() === 6) ||
      (this.businessType() === 'ORGANIZATION' && this.currentStep() === 7),
  );

  readonly isCompletionStep = computed<boolean>(
    () =>
      (this.businessType() === 'STORE' && this.currentStep() === 8) ||
      (this.businessType() === 'ORGANIZATION' && this.currentStep() === 9),
  );

  /** «Elige tu plan»: frontend-only step with its own CTAs (no footer «Siguiente»). */
  readonly isPlanStep = computed<boolean>(
    () =>
      (this.isPartnerMode() && this.currentStep() === 6) ||
      (this.businessType() === 'STORE' && this.currentStep() === 7) ||
      (this.businessType() === 'ORGANIZATION' && this.currentStep() === 8),
  );

  /**
   * Determines whether to show the unified footer navigation.
   * Hidden on step 1 (welcome step handles its own navigation via card selection).
   */
  readonly showFooter = computed<boolean>(() => this.currentStep() > 1);

  /**
   * Dynamic text for the next button based on current step.
   */
  readonly nextButtonText = computed<string>(() => {
    if (this.isSubmitting()) return 'Procesando...';
    if (this.currentStep() === 1) return 'Continuar';
    return 'Siguiente';
  });

  nextStep(): void {
    if (this.isPartnerMode()) {
      this.partnerNextStep();
      return;
    }
    if (!this.canGoNext() || this.isProcessing()) return;

    // Save current step draft before moving
    this.saveCurrentStepDraft();

    // Handle form submission based on current step
    switch (this.currentStep()) {
      case 1: { // Welcome - Business Type Selection
        const selectedType = this.welcomeStep()?.selectedType;
        if (selectedType) {
          this.onBusinessTypeSelected({ type: selectedType });
        } else {
          this.isProcessing.set(false);
        }
        break;
      }
      case 3: // User Setup
        this.isProcessing.set(true);
        this.submitUserSetup();
        break;
      case 4: // Store Setup or Organization Setup (conditional)
        this.isProcessing.set(true);
        if (this.businessType() === 'STORE') {
          this.submitStoreSetup();
        } else {
          this.submitOrganizationSetup();
        }
        break;
      case 5: // App Configuration (Store flow) or Store Setup (Org flow)
        this.isProcessing.set(true);
        if (this.businessType() === 'STORE') {
          this.submitAppConfig();
        } else {
          this.submitStoreSetup();
        }
        break;
      case 6: // App Configuration (Org flow) or Terms (Store flow)
        if (this.businessType() === 'STORE') {
          // Store flow: step 6 is Terms, handled by component
          this.isProcessing.set(false);
        } else {
          this.isProcessing.set(true);
          this.submitAppConfig();
        }
        break;
      case 7: // Terms (Org flow) or Plan (Store flow)
        if (this.businessType() === 'STORE') {
          // Store flow: step 7 is the plan step, handled by its own CTAs
          this.isProcessing.set(false);
        } else {
          // Org flow: step 7 is Terms, handled by component
          this.isProcessing.set(false);
        }
        break;
      default:
        // For steps without form submission, just move to next step
        this.isProcessing.set(true);
        this.wizardService.nextStep();
        this.isProcessing.set(false);
    }
  }

  /** Navegación del modo aliado: correo → tus datos → tu empresa (términos y plan tienen sus propios botones). */
  private partnerNextStep(): void {
    if (this.isProcessing()) return;
    switch (this.currentStep()) {
      case 2:
        this.wizardService.nextStep();
        break;
      case 3:
        this.isProcessing.set(true);
        this.submitUserSetup();
        break;
      case 4: {
        const form = this.partnerForm;
        if (form.invalid) {
          Object.keys(form.controls).forEach((key) => form.get(key)?.markAsTouched());
          this.toastService.warning('Ingresa la razón social y el NIT de tu empresa');
          return;
        }
        if (this.partnerTermsText() && form.value.terms_accepted !== true) {
          this.toastService.warning('Debes aceptar los términos y condiciones del plan');
          return;
        }
        this.wizardService.nextStep();
        break;
      }
      default:
        break;
    }
  }

  /**
   * Fin del modo aliado: crea la cuenta de aliado (sin tienda ni prueba) y abre
   * el panel de aliado, o avisa que está por llegar si aún no hay panel.
   */
  private async completePartnerOnboarding(): Promise<void> {
    const plan = this.apiPartnerPlan();
    if (!plan || this.isProcessing()) return;
    this.isProcessing.set(true);
    this.isSubmitting.set(true);
    const value = this.partnerForm.value;
    const terms = this.partnerTerms();
    try {
      const response = await firstValueFrom(
        this.wizardService.setupApiPartner({
          legal_name: String(value.legal_name ?? '').trim(),
          tax_id: String(value.tax_id ?? '').trim(),
          plan_id: Number(plan.id),
          ...(terms?.terms_text
            ? {
                terms_accepted: value.terms_accepted === true,
                terms_version: terms.terms_version,
              }
            : {}),
        }),
      );
      if (!response?.success) {
        this.toastService.error(
          response?.message || 'No se pudo completar la configuración',
          'Error',
        );
        return;
      }
      await this.refreshUserBeforeReload();
      this.toastService.success('¡Configuración completada! Bienvenido a Vendix', 'Éxito');
      void this.planIntentRedirect.openAfterOnboarding();
      this.completed.emit();
      this.isProcessing.set(false);
      this.close();
    } catch (error: any) {
      this.handleOnboardingError(error, 'Error al completar la configuración');
    } finally {
      this.isSubmitting.set(false);
      this.isProcessing.set(false);
    }
  }

  /**
   * Save current step draft to backend
   */
  private saveCurrentStepDraft(): void {
    const step = this.currentStep();
    const businessType = this.businessType();

    let stepName: string | null = null;
    let stepData: any = null;

    // Determine which step data to save based on current step
    if (step === 3) {
      stepName = 'user';
      stepData = this.userForm.value;
    } else if (step === 4) {
      if (businessType === 'ORGANIZATION') {
        stepName = 'organization';
        stepData = this.organizationForm.value;
      } else {
        stepName = 'store';
        stepData = this.storeForm.value;
      }
    } else if (step === 5) {
      if (businessType === 'ORGANIZATION') {
        stepName = 'store';
        stepData = this.storeForm.value;
      } else {
        stepName = 'app_config';
        stepData = this.appConfigForm.value;
      }
    } else if (step === 6) {
      if (businessType === 'ORGANIZATION') {
        stepName = 'app_config';
        stepData = this.appConfigForm.value;
      }
    }

    if (stepName && stepData) {
      // Fire and forget - don't wait for response
      this.wizardService.saveWizardDraft(stepName, stepData).subscribe({
        error: (err) => console.error('Error saving wizard draft:', err),
      });

      // Also update the step in backend
      this.wizardService.updateWizardStep(step).subscribe({
        error: (err) => console.error('Error updating wizard step:', err),
      });
    }
  }

  onTermsAccepted(): void {
    this.wizardService.nextStep();
  }

  /** The plan step recorded its choice: move on to the completion step. */
  nextStepFromPlan(): void {
    if (this.isPartnerMode()) {
      void this.completePartnerOnboarding();
      return;
    }
    this.wizardService.nextStep();
  }

  previousStep(): void {
    if (this.canGoBack() && !this.isProcessing()) {
      this.wizardService.previousStep();
    }
  }

  private submitUserSetup(): void {
    if (this.userForm.invalid) {
      // Mark form fields as touched to show validation errors
      Object.keys(this.userForm.controls).forEach((key) => {
        this.userForm.get(key)?.markAsTouched();
      });
      this.toastService.warning('Por favor completa los campos requeridos');
      this.isProcessing.set(false);
      return;
    }

    this.isSubmitting.set(true);
    const userData = this.userForm.value;

    // Smart Check: Skip if already done and form not modified
    if (
      this.wizardStatus()?.has_user_data &&
      this.wizardStatus()?.has_user_address &&
      this.userForm.pristine
    ) {
      this.isSubmitting.set(false);
      this.isProcessing.set(false);
      this.wizardService.nextStep();
      return;
    }

    this.wizardService.setupUser(userData).subscribe({
      next: (response) => {
        this.isSubmitting.set(false);
        this.isProcessing.set(false);
        if (response.success) {
          this.wizardData.update((d) => ({ ...d, user: userData }));
          this.toastService.success('Perfil actualizado correctamente');
          // The service already calls nextStep() automatically
        }
      },
      error: (error) =>
        this.handleOnboardingError(error, 'Error al configurar tu perfil'),
    });
  }

  private submitStoreSetup(): void {
    if (this.storeForm.invalid) {
      Object.keys(this.storeForm.controls).forEach((key) => {
        this.storeForm.get(key)?.markAsTouched();
      });
      this.toastService.warning(
        'Por favor completa los campos requeridos del comercio',
      );
      this.isProcessing.set(false);
      return;
    }

    // Fiscal data only applies to the single-store (STORE) flow.
    const isStoreFlow = this.businessType() === 'STORE';

    if (isStoreFlow && !this.storeFiscalValid()) {
      this.toastService.warning(
        'Revisa los datos fiscales: el dígito de verificación no coincide con el NIT.',
        'Información fiscal',
      );
      this.isProcessing.set(false);
      return;
    }

    this.isSubmitting.set(true);
    const fiscalData = isStoreFlow
      ? this.buildFiscalData(this.storeFiscalValue())
      : undefined;
    const storeData = {
      ...this.storeForm.value,
      ...(fiscalData ? { fiscal_data: fiscalData } : {}),
    };

    // Smart Check
    if (
      this.wizardStatus()?.has_store &&
      this.wizardStatus()?.has_store_address &&
      this.storeForm.pristine
    ) {
      this.isSubmitting.set(false);
      this.isProcessing.set(false);
      this.wizardService.nextStep();
      return;
    }

    this.wizardService.setupStore(storeData).subscribe({
      next: (response) => {
        this.isSubmitting.set(false);
        this.isProcessing.set(false);
        if (response.success) {
          this.wizardData.update((d) => ({ ...d, store: storeData }));
          this.toastService.success('Comercio configurado correctamente');
          // The service already calls nextStep() automatically
        }
      },
      error: (error) =>
        this.handleOnboardingError(error, 'Error al configurar el comercio'),
    });
  }

  private submitOrganizationSetup(): void {
    if (this.organizationForm.invalid) {
      Object.keys(this.organizationForm.controls).forEach((key) => {
        this.organizationForm.get(key)?.markAsTouched();
      });
      this.toastService.warning(
        'Por favor completa los campos requeridos de la organización',
      );
      this.isProcessing.set(false);
      return;
    }

    // Block submission only when the user actually typed an inconsistent NIT/DV.
    if (!this.orgFiscalValid()) {
      this.toastService.warning(
        'Revisa los datos fiscales: el dígito de verificación no coincide con el NIT.',
        'Información fiscal',
      );
      this.isProcessing.set(false);
      return;
    }

    this.isSubmitting.set(true);
    const fiscalData = this.buildFiscalData(this.orgFiscalValue());
    const organizationData = {
      ...this.organizationForm.value,
      ...(fiscalData ? { fiscal_data: fiscalData } : {}),
    };

    // Smart Check
    if (this.wizardStatus()?.has_organization && this.organizationForm.pristine) {
      this.isSubmitting.set(false);
      this.isProcessing.set(false);
      this.wizardService.nextStep();
      return;
    }

    this.wizardService.setupOrganization(organizationData).subscribe({
      next: (response) => {
        this.isSubmitting.set(false);
        this.isProcessing.set(false);
        if (response.success) {
          this.wizardData.update((d) => ({ ...d, organization: organizationData }));
          this.toastService.success('Organización creada correctamente');
          // The service already calls nextStep() automatically
        }
      },
      error: (error) =>
        this.handleOnboardingError(
          error,
          'Error al configurar la organización',
        ),
    });
  }

  private submitAppConfig(): void {
    if (this.appConfigForm.invalid) {
      Object.keys(this.appConfigForm.controls).forEach((key) => {
        this.appConfigForm.get(key)?.markAsTouched();
      });
      this.toastService.warning(
        'Por favor completa la configuración de la aplicación',
      );
      this.isProcessing.set(false);
      return;
    }

    this.isSubmitting.set(true);
    const formData = this.appConfigForm.value;

    // Smart Check
    if (
      this.wizardStatus()?.step_app_config_completed &&
      this.appConfigForm.pristine
    ) {
      this.isSubmitting.set(false);
      this.isProcessing.set(false);
      this.wizardService.nextStep();
      return;
    }

    // Sanitize payload: only send fields the backend expects
    const appConfigData: any = {
      app_type: formData.app_type,
      primary_color: formData.primary_color,
      secondary_color: formData.secondary_color,
      use_custom_domain: formData.use_custom_domain,
    };

    // Include accent_color if provided
    if (formData.accent_color) {
      appConfigData.accent_color = formData.accent_color;
    }

    // Only include subdomain if it has a value
    if (formData.subdomain && formData.subdomain.trim()) {
      appConfigData.subdomain = formData.subdomain.trim();
    }

    // Only include custom_domain if using custom domain and has a value
    if (
      formData.use_custom_domain &&
      formData.custom_domain &&
      formData.custom_domain.trim()
    ) {
      appConfigData.custom_domain = formData.custom_domain.trim();
    }

    this.wizardService.setupAppConfig(appConfigData).subscribe({
      next: (response) => {
        this.isSubmitting.set(false);
        this.isProcessing.set(false);
        if (response.success) {
          this.wizardData.update((d) => ({ ...d, appConfig: appConfigData }));
          this.toastService.success('Configuración guardada correctamente');
          // The service already calls nextStep() automatically
        }
      },
      error: (error) =>
        this.handleOnboardingError(error, 'Error al guardar la configuración'),
    });
  }

  async completeWizard(): Promise<void> {
    if (this.isProcessing()) return;
    this.isProcessing.set(true);
    this.isSubmitting.set(true);

    try {
      const response = await this.wizardService.completeWizard().toPromise();

      if (response?.success) {
        // Get app type from service or fallback to local state
        const app_type =
          this.wizardService.getAppType() ||
          (this.businessType() === 'STORE' ? 'STORE_ADMIN' : 'ORG_ADMIN');

        if (app_type === 'STORE_ADMIN') {
          const store_slug = this.wizardService.getCreatedStoreSlug();

          if (store_slug) {
            try {
              await this.envSwitchService.performEnvironmentSwitch(
                'STORE_ADMIN',
                store_slug,
              );
              // S2: «Pagar» was chosen in the plan step → open the checkout now
              // that the store context exists (not awaited: the modal closes).
              void this.planIntentRedirect.openAfterOnboarding();
            } catch (switchError) {
              console.error('Error switching environment:', switchError);
              this.toastService.error('Error al cambiar al entorno de comercio');
              // Refrescar el user (persiste onboarding=true en localStorage)
              // ANTES del reload para evitar rehidratar estado stale y el loop.
              await this.refreshUserBeforeReload();
              window.location.reload();
            }
          } else {
            // Si no hay slug, redirigir al dashboard general sin switch de entorno
            this.toastService.warning(
              'No se pudo identificar el comercio específico, redirigiendo al panel general',
            );
            // Refrescar el user (persiste onboarding=true en localStorage)
            // ANTES del reload para evitar rehidratar estado stale y el loop.
            await this.refreshUserBeforeReload();
            window.location.reload();
          }
        } else if (app_type === 'ORG_ADMIN') {
          // Para ORG_ADMIN, hacer switch a entorno de organización
          try {
            await this.envSwitchService.performEnvironmentSwitch('ORG_ADMIN');
            void this.planIntentRedirect.openAfterOnboarding();
          } catch (switchError) {
            console.error(
              'Error switching to organization environment:',
              switchError,
            );
            // Refrescar el user (persiste onboarding=true en localStorage)
            // ANTES del reload para evitar rehidratar estado stale y el loop.
            await this.refreshUserBeforeReload();
            window.location.reload();
          }
        } else {
          this.toastService.warning(
            'Tipo de aplicación no reconocido, redirigiendo al panel general',
          );
          // Refrescar el user (persiste onboarding=true en localStorage)
          // ANTES del reload para evitar rehidratar estado stale y el loop.
          await this.refreshUserBeforeReload();
          window.location.reload();
        }

        this.toastService.success(
          '¡Configuración completada! Bienvenido a Vendix',
          'Éxito',
        );
        this.completed.emit();
        this.close();
      } else {
        this.toastService.error(
          response?.message || 'No se pudo completar la configuración',
          'Error',
        );
      }
    } catch (error: any) {
      this.handleOnboardingError(error, 'Error al completar la configuración');
    } finally {
      this.isSubmitting.set(false);
      this.isProcessing.set(false);
    }
  }

  /**
   * Refresca el usuario desde `/auth/me` y ESPERA a que el efecto se resuelva
   * antes de devolver el control. `refreshUserSuccess` reemplaza el user en el
   * store y lo persiste en `localStorage` (`saveAuthState`), por lo que llamar
   * a esto ANTES de un `window.location.reload()` de fallback garantiza que la
   * rehidratación post-reload lea `organizations.onboarding=true` y no vuelva a
   * rebotar al wizard (loop de onboarding).
   *
   * `refreshUser()` es fire-and-forget (solo despacha la acción), así que
   * esperamos la acción de resolución (`refreshUserSuccess`/`refreshUserFailure`)
   * vía el stream de `Actions`. Incluye un timeout defensivo para no colgar el
   * reload si `/auth/me` no responde.
   */
  private async refreshUserBeforeReload(timeoutMs = 4000): Promise<void> {
    const settled = firstValueFrom(
      race(
        this.actions$.pipe(
          ofType(
            AuthActions.refreshUserSuccess,
            AuthActions.refreshUserFailure,
          ),
          take(1),
        ),
        timer(timeoutMs),
      ),
    ).catch(() => undefined);

    this.authFacade.refreshUser();
    await settled;
  }

  /**
   * Centralized error handler for onboarding operations
   * Translates technical errors (especially missing steps) into friendly Spanish messages
   */
  private handleOnboardingError(error: any, defaultMessage: string): void {
    console.error('Onboarding Error:', error);
    this.isSubmitting.set(false);
    this.isProcessing.set(false);

    // Check for "Missing steps" error specifically
    const errorMessage = error?.error?.message || error?.message || '';

    if (
      errorMessage.includes('Missing steps') ||
      errorMessage.includes('missing steps')
    ) {
      // Extract the missing steps list
      const match = errorMessage.match(/steps: (.+)/i);
      if (match && match[1]) {
        const rawSteps = match[1].split(',').map((s: string) => s.trim());
        const friendlySteps = rawSteps.map((step: string) => {
          switch (step) {
            case 'email_verification':
              return 'Verificación de Correo';
            case 'app_type_selection':
              return 'Selección de Tipo de Negocio';
            case 'organization_setup':
              return 'Configuración de Organización';
            case 'store_setup':
              return 'Configuración de Comercio';
            case 'app_configuration':
              return 'Configuración de Aplicación';
            default:
              return step;
          }
        });

        this.toastService.warning(
          `No se puede completar el proceso. Pasos pendientes: ${friendlySteps.join(', ')}`,
          'Pasos Incompletos',
          6000,
        );
        return;
      }
    }

    // Standardized parse: surfaces a safe UX message and known error codes.
    const parsed = parseApiError(error);

    // Fiscal validation errors: keep the user in the wizard with an actionable
    // toast instead of an opaque "configuration failed" message.
    const fiscalSignal = `${parsed.errorCode ?? ''} ${parsed.devMessage ?? ''}`.toLowerCase();
    if (
      fiscalSignal.includes('fiscal') ||
      fiscalSignal.includes('nit') ||
      fiscalSignal.includes('dian')
    ) {
      this.toastService.warning(
        'Revisa los datos fiscales (NIT, dígito de verificación o régimen) e inténtalo de nuevo. Recuerda que son opcionales y puedes dejarlos vacíos.',
        'Información fiscal',
        6000,
      );
      return;
    }

    // Handle generic errors with translation if possible
    let displayMessage = defaultMessage;

    if (error?.error?.message) {
      // Translate common backend errors if needed, or display as is if readable
      displayMessage = error.error.message;

      // Simple translation map for common auth/validation errors
      if (displayMessage.includes('Unique constraint failed')) {
        if (displayMessage.includes('hostname'))
          displayMessage = 'Este dominio ya está en uso. Por favor elige otro.';
        else if (displayMessage.includes('email'))
          displayMessage = 'Este correo electrónico ya está registrado.';
        else if (displayMessage.includes('slug'))
          displayMessage =
            'El identificador generado ya existe, intenta con otro nombre.';
        else displayMessage = 'Ya existe un registro con esta información.';
      }
    } else if (parsed.errorCode) {
      // No raw message but we have a mapped UX message from the error code.
      displayMessage = parsed.userMessage;
    }

    this.toastService.error(displayMessage, 'Error');
  }

  close(): void {
    if (!this.isProcessing()) {
      this.isOpen.set(false);
    }
  }

  onClosed(): void {
    // Optional: Handle any cleanup when modal closes
  }
}
