import {Component, input, output, ChangeDetectionStrategy, OnInit, inject, DestroyRef, signal} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';

import { FormsModule, ReactiveFormsModule } from '@angular/forms';
import { IconComponent } from '../../icon/icon.component';
import { InputComponent } from '../../input/input.component';
import { SelectorComponent } from '../../selector/selector.component';
import { ExpandableCardComponent } from '../../expandable-card/expandable-card.component';
import {
  OnboardingFiscalSectionComponent,
  OnboardingFiscalValue,
} from '../components/onboarding-fiscal-section/onboarding-fiscal-section.component';
import {
  CountryService,
  Country,
  Timezone,
  Department,
  City,
} from '../../../../services/country.service';
import { CurrencyService } from '../../../../services/currency.service';
import { StoreIndustry, INDUSTRY_OPTIONS } from '../../../../shared/constants/industry-modules.constant';

@Component({
  selector: 'app-store-setup-step',
  standalone: true,
  imports: [
    FormsModule,
    ReactiveFormsModule,
    IconComponent,
    InputComponent,
    SelectorComponent,
    ExpandableCardComponent,
    OnboardingFiscalSectionComponent
],
  changeDetection: ChangeDetectionStrategy.OnPush,
  styles: [
    `
      /* ========================================
         MOBILE-FIRST STYLES (Base: < 640px)
         ======================================== */

      .store-step {
        padding: 0;
        background: transparent;
      }

      .store-container {
        max-width: 100%;
        margin: 0;
        padding: 0;
      }

      /* Header - Mobile First */
      .store-header {
        text-align: center;
        margin-bottom: 1.5rem;
        display: flex;
        flex-direction: column;
        align-items: center;
      }

      .store-icon-wrapper {
        margin-bottom: 1rem;
      }

      .store-icon-bg {
        width: 64px;
        height: 64px;
        background: var(--color-warning-light);
        border-radius: 1rem;
        display: flex;
        align-items: center;
        justify-content: center;
      }

      .store-icon {
        color: var(--color-warning);
      }

      .store-title {
        font-size: var(--fs-xl);
        font-weight: var(--fw-bold);
        color: var(--color-text-primary);
        margin-bottom: 0.5rem;
      }

      .store-subtitle {
        color: var(--color-text-secondary);
        font-size: var(--fs-sm);
        line-height: 1.5;
        max-width: 280px;
      }

      /* Form Sections - Mobile First */
      .store-form {
        background: transparent;
        padding: 0;
        border: none;
        box-shadow: none;
      }

      .form-section {
        margin-bottom: 1.5rem;
        background: var(--color-surface);
        padding: 1.25rem;
        border-radius: var(--radius-xl);
        border: 1px solid var(--color-border);
      }

      .form-section:last-child {
        margin-bottom: 0;
      }

      .section-header {
        display: flex;
        align-items: center;
        gap: 0.75rem;
        margin-bottom: 1.25rem;
        padding-bottom: 1rem;
        border-bottom: 1px solid var(--color-border);
      }

      .section-icon {
        width: 32px;
        height: 32px;
        background: var(--color-warning-light);
        border-radius: var(--radius-md);
        display: flex;
        align-items: center;
        justify-content: center;
        flex-shrink: 0;
      }

      .section-icon-element {
        color: var(--color-warning);
      }

      .section-title {
        font-size: var(--fs-base);
        font-weight: var(--fw-semibold);
        color: var(--color-text-primary);
        margin: 0;
      }

      /* Form Grid - Mobile First (1 column default) */
      .form-grid {
        display: grid;
        grid-template-columns: 1fr;
        gap: 1rem;
      }

      /* Location grid - Full width on mobile for better readability */
      .form-grid.location-grid {
        grid-template-columns: 1fr;
      }

      .form-field {
        display: flex;
        flex-direction: column;
      }

      .form-field.full-width {
        grid-column: 1 / -1;
      }

      .form-field.half-width {
        grid-column: 1 / -1;
      }

      /* Field Labels */
      .field-label {
        display: flex;
        align-items: center;
        flex-wrap: wrap;
        gap: 0.375rem;
        font-size: var(--fs-xs);
        font-weight: var(--fw-medium);
        color: var(--color-text-secondary);
        margin-bottom: 0.5rem;
      }

      .help-icon {
        color: var(--color-text-muted);
        cursor: help;
        position: relative;
        display: inline-flex;
      }

      .help-icon:hover {
        color: var(--vx-primary-text, var(--color-primary));
      }

      .field-required {
        color: var(--color-error);
        font-size: var(--fs-xs);
        font-weight: var(--fw-bold);
      }

      .field-optional {
        color: var(--color-text-muted);
        font-size: var(--fs-xs);
        font-style: italic;
      }

      /* Inputs - Compact touch targets */
      .field-input {
        padding: 0.625rem 0.75rem;
        border: 1px solid var(--color-border);
        border-radius: 0.75rem;
        font-size: var(--fs-sm);
        transition: all var(--transition-fast) ease;
        background: var(--color-surface);
        color: var(--color-text-primary);
        height: 40px;
        width: 100%;
        -webkit-appearance: none;
        appearance: none;
      }

      .field-input:focus {
        outline: none;
        border-color: var(--color-warning);
        box-shadow: 0 0 0 3px rgba(251, 146, 60, 0.15);
      }

      .field-input::placeholder {
        color: var(--color-text-muted);
      }

      /* Select arrow styling */
      select.field-input {
        background-image: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='16' height='16' viewBox='0 0 24 24' fill='none' stroke='%236b7280' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpolyline points='6 9 12 15 18 9'%3E%3C/polyline%3E%3C/svg%3E");
        background-repeat: no-repeat;
        background-position: right 0.75rem center;
        padding-right: 2.5rem;
      }

      /* ========================================
         STORE TYPE SELECTOR - Mobile First
         Horizontal list layout for touch
         ======================================== */

      .store-type-selector {
        display: flex;
        flex-direction: column;
        gap: 0.75rem;
      }

      .store-type-option {
        display: flex;
        flex-direction: row;
        align-items: center;
        gap: 1rem;
        padding: 1rem;
        border: 1px solid var(--color-border);
        border-radius: 0.75rem;
        cursor: pointer;
        transition: all var(--transition-fast) ease;
        background: var(--color-surface);
        position: relative;
      }

      .store-type-option:hover {
        border-color: var(--color-warning);
        background: var(--color-warning-light);
      }

      .store-type-option:active {
        transform: scale(0.98);
      }

      .store-type-option.active {
        border-width: 2px;
        border-color: var(--color-warning);
        background: var(--color-warning-light);
      }

      .store-type-icon {
        width: 40px;
        height: 40px;
        background: var(--color-surface);
        border-radius: 0.5rem;
        display: flex;
        align-items: center;
        justify-content: center;
        flex-shrink: 0;
        box-shadow: var(--shadow-sm);
      }

      .store-type-option.active .store-type-icon {
        background: var(--color-surface);
      }

      .type-icon-element {
        color: var(--color-warning);
      }

      .store-type-content {
        flex: 1;
        text-align: left;
        min-width: 0;
      }

      .store-type-title {
        font-size: var(--fs-sm);
        font-weight: var(--fw-bold);
        color: var(--color-text-primary);
        margin-bottom: 0.125rem;
      }

      .store-type-description {
        font-size: var(--fs-xs);
        color: var(--color-text-secondary);
        line-height: 1.4;
      }

      .store-type-check {
        flex-shrink: 0;
        display: flex;
        align-items: center;
        justify-content: center;
      }

      .check-icon {
        color: var(--color-warning);
      }

      /* Multi-toggle industries section — same visual contract as the
         store-type cards; only an extra help line is added between the
         section header and the card grid. */
      .industry-help {
        font-size: var(--fs-xs);
        color: var(--color-text-secondary);
        margin: 0 0 1rem;
        line-height: 1.4;
      }

      /* ========================================
         DESKTOP STYLES (≥ 640px)
         ======================================== */

      @media (min-width: 640px) {
        .store-subtitle {
          max-width: none;
        }

        .form-grid {
          grid-template-columns: repeat(2, 1fr);
        }

        .form-grid.location-grid {
          grid-template-columns: repeat(2, 1fr);
        }

        .form-field.half-width {
          grid-column: span 2;
        }

        .field-input {
          height: 40px;
          padding: 0.5rem 0.875rem;
        }

        /* Desktop: Grid layout for store types */
        .store-type-selector {
          flex-direction: row;
          gap: 1rem;
        }

        .store-type-option {
          flex-direction: column;
          flex: 1;
          text-align: center;
          gap: 0.75rem;
          padding: 1.25rem 1rem;
        }

        .store-type-content {
          text-align: center;
        }

        .store-type-check {
          position: absolute;
          top: 0.75rem;
          right: 0.75rem;
        }
      }

      /* ========================================
         LARGE DESKTOP STYLES (≥ 1024px)
         ======================================== */

      @media (min-width: 1024px) {
        .form-grid.location-grid {
          grid-template-columns: repeat(4, 1fr);
        }
      }

      /* ========================================
         FISCAL CARD (expandable, optional)
         ======================================== */

      .fiscal-card {
        display: block;
        margin-top: 1.5rem;
      }

      .fiscal-card-header {
        display: flex;
        align-items: center;
        gap: 0.75rem;
      }

      .fiscal-card-titles {
        display: flex;
        align-items: baseline;
        gap: 0.375rem;
        min-width: 0;
      }
    `,
  ],
  template: `
    <div class="step-content store-step">
      <div class="store-container">
        <!-- Header - Modern square icon style -->
        <div class="store-header">
          <div class="store-icon-wrapper">
            <div class="store-icon-bg">
              <app-icon name="store" size="36" class="store-icon"></app-icon>
            </div>
          </div>
          <div class="store-header-content">
            <h2 class="store-title">Configura tu comercio</h2>
            <p class="store-subtitle">
              Prepara tu punto de venta para empezar a vender
            </p>
          </div>
        </div>
    
        <!-- Store Form -->
        <form class="store-form" [formGroup]="formGroup()">
          <!-- Basic Information Section -->
          <div class="form-section">
            <div class="section-header">
              <div class="section-icon">
                <app-icon
                  name="shopping-bag"
                  size="20"
                  class="section-icon-element"
                ></app-icon>
              </div>
              <h3 class="section-title">Información básica</h3>
            </div>
    
            <div class="form-grid">
              <div class="form-field">
                <app-input
                  formControlName="name"
                  [label]="'Nombre del comercio'"
                  styleVariant="modern"
                  placeholder="Comercio Principal"
                  tooltipText="El nombre visible para tus clientes"
                  [required]="true"
                ></app-input>
              </div>
    
              <div class="form-field">
                <app-selector
                  formControlName="timezone"
                  [label]="'Zona horaria'"
                  styleVariant="modern"
                  placeholder="Selecciona una zona horaria"
                  tooltipText="Para reportes y horarios de atención"
                  [options]="timezoneOptions"
                ></app-selector>
              </div>
    
              <div class="form-field">
                <app-selector
                  formControlName="currency"
                  [label]="'Moneda'"
                  styleVariant="modern"
                  placeholder="Selecciona una moneda"
                  tooltipText="Moneda principal para precios y ventas"
                  [options]="currencyOptions"
                  [required]="true"
                ></app-selector>
              </div>
            </div>
          </div>
    
          <!-- Store Type Selection Section -->
          <div class="form-section">
            <div class="section-header">
              <div class="section-icon">
                <app-icon
                  name="layout"
                  size="20"
                  class="section-icon-element"
                ></app-icon>
              </div>
              <h3 class="section-title">Tipo de comercio</h3>
            </div>
    
            <div class="store-type-selector">
              <div
                class="store-type-option"
                [class.active]="formGroup()?.get('store_type')?.value === 'hybrid'"
                (click)="formGroup()?.get('store_type')?.setValue('hybrid')"
                >
                <div class="store-type-icon">
                  <app-icon
                    name="refresh-cw"
                    size="24"
                    class="type-icon-element"
                  ></app-icon>
                </div>
                <div class="store-type-content">
                  <h4 class="store-type-title">Comercio Híbrido</h4>
                  <p class="store-type-description">
                    Ventas en persona y online
                  </p>
                </div>
                <div class="store-type-check">
                  @if (formGroup()?.get('store_type')?.value === 'hybrid') {
                    <app-icon
                      name="check-circle"
                      size="22"
                      class="check-icon"
                    ></app-icon>
                  }
                </div>
              </div>
    
              <div
                class="store-type-option"
                [class.active]="formGroup()?.get('store_type')?.value === 'online'"
                (click)="formGroup()?.get('store_type')?.setValue('online')"
                >
                <div class="store-type-icon">
                  <app-icon
                    name="globe"
                    size="24"
                    class="type-icon-element"
                  ></app-icon>
                </div>
                <div class="store-type-content">
                  <h4 class="store-type-title">Comercio Online</h4>
                  <p class="store-type-description">
                    Ventas por internet y delivery
                  </p>
                </div>
                <div class="store-type-check">
                  @if (formGroup()?.get('store_type')?.value === 'online') {
                    <app-icon
                      name="check-circle"
                      size="22"
                      class="check-icon"
                    ></app-icon>
                  }
                </div>
              </div>
    
              <div
                class="store-type-option"
                [class.active]="formGroup()?.get('store_type')?.value === 'physical'"
                (click)="formGroup()?.get('store_type')?.setValue('physical')"
                >
                <div class="store-type-icon">
                  <app-icon
                    name="building"
                    size="24"
                    class="type-icon-element"
                  ></app-icon>
                </div>
                <div class="store-type-content">
                  <h4 class="store-type-title">Comercio Físico</h4>
                  <p class="store-type-description">
                    Ventas en persona con caja física
                  </p>
                </div>
                <div class="store-type-check">
                  @if (formGroup()?.get('store_type')?.value === 'physical') {
                    <app-icon
                      name="check-circle"
                      size="22"
                      class="check-icon"
                    ></app-icon>
                  }
                </div>
              </div>
            </div>
          </div>
    
          <!-- Industry Selection Section (multi-toggle, mirrors the store-type pattern) -->
          <div class="form-section">
            <div class="section-header">
              <div class="section-icon">
                <app-icon
                  name="briefcase"
                  size="20"
                  class="section-icon-element"
                ></app-icon>
              </div>
              <h3 class="section-title">Industria(s) del negocio</h3>
            </div>
            <p class="industry-help">
              Selecciona una o varias industrias — puedes marcar varias.
              Mínimo 1.
            </p>
    
            <div class="store-type-selector">
              @for (option of industryOptions; track option.value) {
                <div
                  class="store-type-option"
                  [class.active]="isIndustrySelected(option.value)"
                  (click)="toggleIndustry(option.value)"
                  >
                  <div class="store-type-icon">
                    <app-icon
                      [name]="option.icon"
                      size="24"
                      class="type-icon-element"
                    ></app-icon>
                  </div>
                  <div class="store-type-content">
                    <h4 class="store-type-title">{{ option.label }}</h4>
                    <p class="store-type-description">
                      {{ option.description }}
                    </p>
                  </div>
                  <div class="store-type-check">
                    @if (isIndustrySelected(option.value)) {
                      <app-icon
                        name="check-circle"
                        size="22"
                        class="check-icon"
                      ></app-icon>
                    }
                  </div>
                </div>
              }
            </div>
          </div>
    
          <!-- Location Section -->
          <div class="form-section">
            <div class="section-header">
              <div class="section-icon">
                <app-icon
                  name="map-pin"
                  size="20"
                  class="section-icon-element"
                ></app-icon>
              </div>
              <h3 class="section-title">Ubicación</h3>
            </div>
    
            <!-- Address line - full width -->
            <div class="form-grid" style="margin-bottom: 1rem;">
              <div class="form-field full-width">
                <app-input
                  formControlName="address_line1"
                  [label]="'Calle y número'"
                  styleVariant="modern"
                  placeholder="Calle Principal #123"
                  tooltipText="Dirección principal del comercio"
                ></app-input>
              </div>
            </div>
    
            <!-- Location fields - 2 cols on mobile, 4 cols on desktop -->
            <div class="form-grid location-grid">
              <div class="form-field">
                <app-selector
                  formControlName="country_code"
                  [label]="'País'"
                  styleVariant="modern"
                  placeholder="Selecciona"
                  [options]="countryOptions"
                ></app-selector>
              </div>

              <div class="form-field">
                <app-selector
                  formControlName="state_province"
                  [label]="'Departamento'"
                  styleVariant="modern"
                  placeholder="Selecciona"
                  [options]="departmentOptions"
                ></app-selector>
              </div>

              <div class="form-field">
                <app-selector
                  formControlName="city"
                  [label]="'Ciudad'"
                  styleVariant="modern"
                  placeholder="Selecciona"
                  [options]="cityOptions"
                ></app-selector>
              </div>

              <div class="form-field">
                <app-input
                  formControlName="postal_code"
                  [label]="'Código postal'"
                  styleVariant="modern"
                  placeholder="06000"
                ></app-input>
              </div>
            </div>

            <!-- Inventory Location Selection (Optional - for ORG_ADMIN) -->
            @if (locationOptions.length > 0) {
              <div class="form-grid" style="margin-top: 1rem;">
                <div class="form-field full-width">
                  <app-selector
                    formControlName="default_location_id"
                    [label]="'Ubicación de inventario default'"
                    styleVariant="modern"
                    placeholder="Selecciona una ubicación (opcional)"
                    [options]="locationOptions"
                    [required]="false"
                  ></app-selector>
                </div>
              </div>
            }
          </div>

          <!-- Fiscal Information Section (STORE flow only, optional, collapsed) -->
          @if (businessType() === 'STORE') {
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
        </form>
      </div>
    </div>
    `,
})
export class StoreSetupStepComponent implements OnInit {
  private destroyRef = inject(DestroyRef);
  readonly formGroup = input<any>(null);
  /** Drives whether the optional fiscal section is rendered (STORE flow only). */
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

  private readonly countryService = inject(CountryService);
  private readonly currencyService = inject(CurrencyService);

  countries: Country[] = [];
  timezones: Timezone[] = [];
  // Async-loaded lists MUST be signals: they are populated after an `await`
  // in ngOnInit / valueChanges handlers, and under Zoneless change detection a
  // plain-field mutation post-await never re-renders the `[options]` bindings
  // (the select stays empty). `countries`/`timezones` above load synchronously
  // so they render on first CD and can stay plain fields.
  readonly departments = signal<Department[]>([]);
  readonly cities = signal<City[]>([]);
  readonly currencies = signal<{ value: string; label: string }[]>([]);
  locationOptions: { value: number; label: string }[] = [];

  /**
   * Industry options rendered as multi-toggle cards. Derived from the single
   * source of truth `INDUSTRY_OPTIONS` (built off `STORE_INDUSTRIES`, the mirror
   * of the backend `industry_enum`), so EVERY industry — including new ones —
   * appears automatically without editing this component. Previously this was a
   * hardcoded list that had drifted from the enum (e.g. `gym` was missing).
   */
  readonly industryOptions = INDUSTRY_OPTIONS;

  ngOnInit(): void {
    this.countries = this.countryService.getCountries();
    this.timezones = this.countryService.getTimezones();
    this.loadCurrencies();

    const fg = this.formGroup();
    if (!fg) return;

    const countryControl = fg.get('country_code');
    const depControl = fg.get('state_province');
    const cityControl = fg.get('city');

    // Cargar departamentos al cambiar país
    countryControl.valueChanges.pipe(takeUntilDestroyed(this.destroyRef)).subscribe((code: string) => {
      if (code === 'CO') {
        this.loadDepartments();
      } else {
        this.departments.set([]);
        this.cities.set([]);
        depControl.setValue(null);
        cityControl.setValue(null);
      }
    });

    // Cargar ciudades al cambiar departamento. El control guarda el NOMBRE del
    // departamento (ver `departmentOptions`), no su id de catálogo.
    depControl.valueChanges.pipe(takeUntilDestroyed(this.destroyRef)).subscribe((depName: any) => {
      if (depName) {
        const dep = this.findDepartment(depName);
        if (dep) {
          this.loadCities(dep.id);
        } else {
          this.cities.set([]);
        }
      } else {
        this.cities.set([]);
        cityControl.setValue(null);
      }
    });

    // Cargar datos iniciales si están presentes
    this.initializeFormData(countryControl, depControl, cityControl);
  }

  private async initializeFormData(
    countryControl: any,
    depControl: any,
    cityControl: any,
  ): Promise<void> {
    const countryValue = countryControl.value;
    const depValue = depControl.value;
    const cityValue = cityControl.value;

    // Si el país es Colombia, cargar departamentos
    if (countryValue === 'CO') {
      await this.loadDepartments();

      // Si hay un departamento guardado, cargar sus ciudades. El valor puede
      // venir como nombre (formato actual) o como id de catálogo (borradores
      // y tiendas creadas antes de este cambio).
      const dep = depValue ? this.findDepartment(depValue) : null;
      if (dep) {
        depControl.setValue(dep.name, { emitEvent: false });
        await this.loadCities(dep.id);

        // Si hay una ciudad guardada, establecerla — mismo criterio.
        const city = cityValue ? this.findCity(cityValue) : null;
        if (city) {
          cityControl.setValue(city.name, { emitEvent: false });
        }
      }
    }
  }

  /**
   * Resuelve un departamento aceptando su nombre o su id de catálogo.
   *
   * Los selectores exponen el NOMBRE como valor a propósito: ese es el dato que
   * termina en `addresses.state_province` y contra el que el backend compara
   * las zonas de envío. Cuando el valor era el id, se guardaban direcciones
   * como `state_province = "19"` que ninguna zona podía matchear.
   */
  private findDepartment(value: string | number): Department | undefined {
    const asNumber = Number(value);
    if (Number.isFinite(asNumber) && String(value).trim() !== '') {
      const byId = this.departments().find((d) => d.id === asNumber);
      if (byId) return byId;
    }
    return this.departments().find((d) => d.name === String(value));
  }

  /** Resuelve una ciudad aceptando su nombre o su id de catálogo. */
  private findCity(value: string | number): City | undefined {
    const asNumber = Number(value);
    if (Number.isFinite(asNumber) && String(value).trim() !== '') {
      const byId = this.cities().find((c) => c.id === asNumber);
      if (byId) return byId;
    }
    return this.cities().find((c) => c.name === String(value));
  }

  async loadDepartments(): Promise<void> {
    this.departments.set(await this.countryService.getDepartments());
  }

  async loadCities(depId: number): Promise<void> {
    this.cities.set(await this.countryService.getCitiesByDepartment(depId));
  }

  private async loadCurrencies(): Promise<void> {
    try {
      const active = await this.currencyService.getActiveCurrencies();
      // Fall back to the hardcoded list when the endpoint responds with an
      // empty set (getActiveCurrencies swallows HTTP errors and returns []),
      // otherwise MONEDA — a required field — would have no options and the
      // owner could never finish the store step of onboarding.
      if (active.length > 0) {
        this.currencies.set(
          active.map(c => ({ value: c.code, label: `${c.name} (${c.code})` })),
        );
      } else {
        this.currencies.set(this.fallbackCurrencies());
      }
    } catch {
      this.currencies.set(this.fallbackCurrencies());
    }
  }

  /** Minimal currency list used when the backend has none active / errors. */
  private fallbackCurrencies(): { value: string; label: string }[] {
    return [
      { value: 'COP', label: 'Peso Colombiano (COP)' },
      { value: 'USD', label: 'Dólar Americano (USD)' },
      { value: 'EUR', label: 'Euro (EUR)' },
    ];
  }

  /**
   * Toggle a single industry in the multi-select form control. Mirrors
   * the click-to-set pattern of the store-type cards: clicking a card
   * adds the value if absent, removes it if present. Empty selections
   * are blocked client-side — the DTO's `@ArrayMinSize(1)` is the
   * server-side safety net.
   */
  toggleIndustry(value: StoreIndustry): void {
    const control = this.formGroup()?.get('industries');
    if (!control) return;
    const current: StoreIndustry[] = Array.isArray(control.value)
      ? [...control.value]
      : [];
    const index = current.indexOf(value);
    if (index >= 0) {
      current.splice(index, 1);
    } else {
      current.push(value);
    }
    // Reject emptying the selection client-side; the parent step already
    // requires a non-empty array and we keep the contract consistent here.
    if (current.length === 0) {
      return;
    }
    control.setValue(current);
  }

  isIndustrySelected(value: StoreIndustry): boolean {
    const current = this.formGroup()?.get('industries')?.value;
    return Array.isArray(current) && current.includes(value);
  }

  get currencyOptions() {
    return this.currencies();
  }

  get timezoneOptions() {
    return this.timezones.map(tz => ({ value: tz.value, label: tz.label }));
  }

  get countryOptions() {
    return this.countries.map(c => ({ value: c.code, label: c.name }));
  }

  // El VALOR de estos selectores es el nombre, no el id del catálogo: es lo
  // que se persiste en `addresses` y lo único que el backend sabe comparar
  // contra las zonas de envío.
  get departmentOptions() {
    return this.departments().map(d => ({ value: d.name, label: d.name }));
  }

  get cityOptions() {
    return this.cities().map(c => ({ value: c.name, label: c.name }));
  }
}
