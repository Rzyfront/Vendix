import {
  Component,
  input,
  output,
} from '@angular/core';

import { FormsModule, ReactiveFormsModule } from '@angular/forms';
import { IconComponent } from '../../icon/icon.component';
import { InputComponent } from '../../input/input.component';
import { TextareaComponent } from '../../textarea/textarea.component';
import { ExpandableCardComponent } from '../../expandable-card/expandable-card.component';
import {
  OnboardingFiscalSectionComponent,
  OnboardingFiscalValue,
} from '../components/onboarding-fiscal-section/onboarding-fiscal-section.component';

@Component({
  selector: 'app-organization-setup-step',
  standalone: true,
  imports: [
    FormsModule,
    ReactiveFormsModule,
    IconComponent,
    InputComponent,
    TextareaComponent,
    ExpandableCardComponent,
    OnboardingFiscalSectionComponent
],
  styles: [
    `
      /* ============================================
         MOBILE-FIRST ORGANIZATION SETUP STEP
         Inspired by modern mobile onboarding patterns
         ============================================ */

      :host {
        display: block;
        height: 100%;
      }

      .organization-step {
        display: flex;
        flex-direction: column;
        height: 100%;
        max-height: 70vh;
        overflow: hidden;
      }

      /* Scrollable content area */
      .organization-content {
        flex: 1;
        overflow-y: auto;
        padding: 0 0.5rem;
        -webkit-overflow-scrolling: touch;
      }

      /* Custom scrollbar for webkit browsers */
      .organization-content::-webkit-scrollbar {
        width: 4px;
      }

      .organization-content::-webkit-scrollbar-thumb {
        background: var(--color-border);
        border-radius: 10px;
      }

      /* ============================================
         HEADER SECTION
         ============================================ */

      .organization-header {
        text-align: center;
        padding: 0.75rem 0;
      }

      .org-icon-wrapper {
        margin-bottom: 0.5rem;
      }

      .org-icon-bg {
        width: 48px;
        height: 48px;
        background: linear-gradient(135deg, var(--color-success) 0%, #16a34a 100%);
        border-radius: 50%;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        box-shadow: var(--shadow-md);
        animation: orgPop 0.6s ease-out;
      }

      @keyframes orgPop {
        0% {
          transform: scale(0);
          opacity: 0;
        }
        50% {
          transform: scale(1.1);
        }
        100% {
          transform: scale(1);
          opacity: 1;
        }
      }

      .org-icon {
        color: var(--color-text-on-primary);
      }

      .org-title {
        font-size: 1.25rem;
        font-weight: 700;
        color: var(--color-text-primary);
        margin: 0 0 0.25rem 0;
      }

      .org-subtitle {
        font-size: 0.75rem;
        color: var(--color-text-muted);
        line-height: 1.5;
        margin: 0;
        padding: 0 0.5rem;
      }

      /* ============================================
         PREFILLED BADGE
         ============================================ */

      .prefilled-badge {
        display: flex;
        align-items: flex-start;
        gap: 0.5rem;
        background: var(--color-warning-light);
        border: 1px solid rgba(251, 146, 60, 0.3);
        border-radius: 0.75rem;
        padding: 0.625rem 0.75rem;
        margin: 0.75rem 0;
      }

      .prefilled-icon {
        color: var(--color-warning);
        flex-shrink: 0;
        margin-top: 1px;
      }

      .prefilled-text {
        color: var(--color-warning);
        font-size: 0.6875rem;
        font-weight: 500;
        line-height: 1.4;
      }

      /* ============================================
         FORM SECTIONS
         ============================================ */

      .organization-form {
        display: flex;
        flex-direction: column;
        gap: 0.875rem;
      }

      .form-section {
        background: var(--color-surface);
        padding: 0.875rem;
        border-radius: 0.875rem;
        border: 1px solid var(--color-border);
      }

      .section-header {
        display: flex;
        align-items: center;
        gap: 0.5rem;
        margin-bottom: 0.75rem;
        padding-bottom: 0.625rem;
        border-bottom: 1px solid var(--color-border);
      }

      .section-icon {
        width: 28px;
        height: 28px;
        background: var(--color-success-light);
        border-radius: 0.375rem;
        display: flex;
        align-items: center;
        justify-content: center;
        flex-shrink: 0;
      }

      .section-icon-element {
        color: var(--color-success);
      }

      .section-title {
        font-size: 0.875rem;
        font-weight: 600;
        color: var(--color-text-primary);
        margin: 0;
      }

      /* ============================================
         FORM GRID - MOBILE FIRST
         ============================================ */

      .form-grid {
        display: flex;
        flex-direction: column;
        gap: 0.75rem;
      }

      .form-field {
        display: flex;
        flex-direction: column;
      }

      .field-label {
        display: flex;
        align-items: center;
        gap: 0.25rem;
        font-size: 0.6875rem;
        font-weight: 500;
        color: var(--color-text-secondary);
        margin-bottom: 0.375rem;
      }

      .field-required {
        color: var(--color-error);
        font-size: 0.6875rem;
        font-weight: 700;
      }

      .field-optional {
        color: var(--color-text-muted);
        font-size: 0.625rem;
        font-style: italic;
      }

      /* Input fields with compact sizing */
      .field-input {
        height: 40px;
        min-height: 40px;
        padding: 0.625rem 0.75rem;
        border: 1px solid var(--color-border);
        border-radius: 0.75rem;
        font-size: var(--fs-sm);
        transition: all 0.2s ease;
        background: var(--color-surface);
        color: var(--color-text-primary);
        width: 100%;
      }

      .field-input:focus {
        outline: none;
        border-color: var(--color-success);
        box-shadow: 0 0 0 3px rgba(34, 197, 94, 0.15);
      }

      .field-input::placeholder {
        color: var(--color-text-muted);
        font-size: 0.8125rem;
      }

      /* Textarea with compact sizing */
      .field-textarea {
        min-height: 72px;
        padding: 0.625rem 0.75rem;
        border: 1px solid var(--color-border);
        border-radius: 0.75rem;
        font-size: var(--fs-sm);
        transition: all 0.2s ease;
        background: var(--color-surface);
        color: var(--color-text-primary);
        resize: vertical;
        font-family: inherit;
        line-height: 1.5;
        width: 100%;
      }

      .field-textarea:focus {
        outline: none;
        border-color: var(--color-success);
        box-shadow: 0 0 0 3px rgba(34, 197, 94, 0.15);
      }

      .field-textarea::placeholder {
        color: var(--color-text-muted);
        font-size: 0.8125rem;
      }

      .field-hint {
        display: flex;
        align-items: center;
        gap: 0.25rem;
        margin-top: 0.375rem;
      }

      .hint-icon {
        color: var(--color-text-muted);
        flex-shrink: 0;
      }

      .hint-text {
        color: var(--color-text-muted);
        font-size: 0.625rem;
        line-height: 1.4;
      }

      /* ============================================
         FISCAL CARD (expandable, optional)
         ============================================ */

      .fiscal-card {
        display: block;
      }

      .fiscal-card-header {
        display: flex;
        align-items: center;
        gap: 0.5rem;
      }

      .fiscal-card-titles {
        display: flex;
        align-items: baseline;
        gap: 0.375rem;
        min-width: 0;
      }

      /* ============================================
         DESKTOP RESPONSIVE ADJUSTMENTS
         ============================================ */

      @media (min-width: 768px) {
        .organization-step {
          max-height: none;
        }

        .organization-content {
          padding: 0 1rem;
        }

        .organization-header {
          padding: 1rem 0;
        }

        .org-icon-bg {
          width: 56px;
          height: 56px;
        }

        .org-title {
          font-size: 1.5rem;
        }

        .org-subtitle {
          font-size: 0.875rem;
          max-width: 400px;
          margin: 0 auto;
          padding: 0;
        }

        .prefilled-badge {
          max-width: 500px;
          margin: 1rem auto;
          padding: 0.75rem 1rem;
        }

        .prefilled-text {
          font-size: 0.75rem;
        }

        .organization-form {
          max-width: 600px;
          margin: 0 auto;
          gap: 1rem;
        }

        .form-section {
          padding: 1rem 1.25rem;
        }

        .section-header {
          margin-bottom: 1rem;
          padding-bottom: 0.75rem;
        }

        .section-title {
          font-size: 1rem;
        }

        /* Grid layout for desktop */
        .form-grid {
          display: grid;
          grid-template-columns: repeat(2, 1fr);
          gap: 1rem;
        }

        .field-label {
          font-size: 0.75rem;
        }

        .field-optional {
          font-size: 0.6875rem;
        }

        .field-input {
          height: 40px;
          min-height: 40px;
          padding: 0.5rem 0.75rem;
          font-size: var(--fs-sm);
        }

        .field-textarea {
          min-height: 72px;
          padding: 0.5rem 0.75rem;
        }

        .hint-text {
          font-size: 0.6875rem;
        }

      }
    `,
  ],
  template: `
    <div class="organization-step">
      <!-- Scrollable Content -->
      <div class="organization-content">
        <!-- Header -->
        <div class="organization-header">
          <div class="org-icon-wrapper">
            <div class="org-icon-bg">
              <app-icon name="building" size="28" class="org-icon"></app-icon>
            </div>
          </div>
          <h2 class="org-title">Configura tu organización</h2>
          <p class="org-subtitle">
            Cuéntanos sobre tu empresa para personalizar tu experiencia
          </p>
        </div>
    
        <!-- Pre-filled Badge -->
        @if (isAutoGenerated()) {
          <div class="prefilled-badge">
            <app-icon name="sparkles" size="16" class="prefilled-icon"></app-icon>
            <span class="prefilled-text">
              Organización autogenerada desde "{{ storeName() }}". Puedes editarla si lo deseas.
            </span>
          </div>
        }
    
        @if (!isAutoGenerated()) {
          <div class="prefilled-badge">
            <app-icon name="info" size="16" class="prefilled-icon"></app-icon>
            <span class="prefilled-text">
              Algunos campos están precargados con tu información
            </span>
          </div>
        }
    
        <!-- Organization Form -->
        <form class="organization-form" [formGroup]="formGroup()">
          <!-- Basic Information Section -->
          <div class="form-section">
            <div class="section-header">
              <div class="section-icon">
                <app-icon
                  name="building-2"
                  size="18"
                  class="section-icon-element"
                ></app-icon>
              </div>
              <h3 class="section-title">Información básica</h3>
            </div>
    
            <div class="form-grid">
              <div class="form-field">
                <app-input
                  label="Nombre de la empresa"
                  styleVariant="modern"
                  formControlName="name"
                  placeholder="Mi Empresa S.A. de C.V."
                  [required]="true"
                ></app-input>
              </div>
    
              <div class="form-field">
                <app-input
                  label="Email de contacto"
                  type="email"
                  styleVariant="modern"
                  formControlName="email"
                  placeholder="contacto@miempresa.com"
                  [required]="true"
                ></app-input>
              </div>
    
              <div class="form-field">
                <app-input
                  label="Teléfono (opcional)"
                  type="tel"
                  styleVariant="modern"
                  formControlName="phone"
                  placeholder="+57 123 456 7890"
                ></app-input>
              </div>
    
              <div class="form-field">
                <app-input
                  label="Sitio web (opcional)"
                  type="url"
                  styleVariant="modern"
                  formControlName="website"
                  placeholder="https://miempresa.com"
                ></app-input>
              </div>
            </div>
          </div>
    
          <!-- Fiscal Information Section (optional, collapsed by default).
               ORGANIZATION-exclusive: guarded so it never renders in another flow. -->
          @if (businessType() === 'ORGANIZATION') {
            <app-expandable-card class="fiscal-card">
              <div slot="header" class="fiscal-card-header">
                <div class="section-icon">
                  <app-icon
                    name="file-text"
                    size="18"
                    class="section-icon-element"
                  ></app-icon>
                </div>
                <div class="fiscal-card-titles">
                  <h3 class="section-title">Información fiscal</h3>
                  <span class="field-optional">opcional</span>
                </div>
              </div>
              <app-onboarding-fiscal-section
                [initialValue]="fiscalInitialValue()"
                (valueChange)="fiscalValueChange.emit($event)"
                (validityChange)="fiscalValidityChange.emit($event)"
              ></app-onboarding-fiscal-section>
            </app-expandable-card>
          }

          <!-- Description Section -->
          <div class="form-section">
            <div class="section-header">
              <div class="section-icon">
                <app-icon
                  name="align-left"
                  size="18"
                  class="section-icon-element"
                ></app-icon>
              </div>
              <h3 class="section-title">Descripción</h3>
            </div>
    
            <div class="form-field">
              <app-textarea
                label="¿Qué hace tu empresa? (opcional)"
                styleVariant="modern"
                formControlName="description"
                placeholder="Describe brevemente qué hace tu empresa, tus productos o servicios..."
                [rows]="3"
                helperText="Esto nos ayudará a personalizar mejor tu experiencia"
              ></app-textarea>
            </div>
          </div>
        </form>
      </div>
    </div>
    `,
})
export class OrganizationSetupStepComponent {
  readonly formGroup = input<any>(null);
  readonly isAutoGenerated = input<boolean>(false);
  readonly storeName = input<string>('');
  // Path chosen in the welcome step. This component is ORGANIZATION-exclusive,
  // but the fiscal section is conditioned on it defensively so the section can
  // never leak if the component is ever reused in another flow.
  readonly businessType = input<'STORE' | 'ORGANIZATION' | null>(null);
  /** Prefill value for the collapsible fiscal section. */
  readonly fiscalInitialValue = input<Partial<OnboardingFiscalValue> | null>(
    null,
  );
  readonly nextStep = output<void>();
  readonly skipStep = output<void>();
  readonly previousStep = output<void>();
  /** Emits the fiscal section value on every change so the modal can build the payload. */
  readonly fiscalValueChange = output<Partial<OnboardingFiscalValue>>();
  readonly fiscalValidityChange = output<boolean>();
}
