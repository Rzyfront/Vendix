import {
  Component,
  computed,
  DestroyRef,
  effect,
  ElementRef,
  inject,
  input,
  OnInit,
  output,
  signal,
  viewChild,
} from '@angular/core';
import { takeUntilDestroyed, toSignal } from '@angular/core/rxjs-interop';
import { CommonModule } from '@angular/common';
import {
  FormControl,
  FormGroup,
  ReactiveFormsModule,
  Validators,
} from '@angular/forms';

import { InputComponent } from '../../input/input.component';
import {
  SelectorComponent,
  SelectorOption,
} from '../../selector/selector.component';
import { ToggleComponent } from '../../toggle/toggle.component';
import { TooltipComponent } from '../../tooltip/tooltip.component';
import { AlertBannerComponent } from '../../alert-banner/alert-banner.component';
import { IconComponent } from '../../icon/icon.component';
import { SameNitNoticeComponent } from '../../same-nit-notice/same-nit-notice.component';
import type { SameNitContext } from '../../same-nit-notice/same-nit.model';
import { computeNitDv, nitDvValidator } from '../../../utils/nit.util';
import {
  CountryService,
  Department,
  City,
} from '../../../../services/country.service';
import {
  FiscalResponsibilitiesCatalog,
  FiscalResponsibilityCatalogEntry,
  FiscalVatPeriodicity,
} from '../../../../private/modules/fiscal-operations/interfaces/fiscal-operations.interface';
import {
  FISCAL_RESPONSIBILITIES,
  getFiscalResponsibilityLabel,
  normalizeFiscalResponsibilityCode,
} from '../../../constants/fiscal-responsibilities.constants';

export type PersonType = 'NATURAL' | 'JURIDICA';
export type TaxRegime = 'COMUN' | 'SIMPLIFICADO' | 'GRAN_CONTRIBUYENTE';
export type NitType = 'NIT' | 'CC' | 'CE' | 'TI' | 'PP' | 'NIT_EXTRANJERIA';

export interface LegalDataValue {
  nit: string;
  nit_dv: string;
  nit_type: NitType;
  legal_name: string;
  person_type: PersonType;
  tax_regime: TaxRegime;
  ciiu: string;
  fiscal_address: string;
  country: string;
  department: string;
  city: string;
  tax_responsibilities: string[];
  tax_scheme: string;
  /**
   * Código DANE del municipio (Divipola 5 dígitos) — columna real
   * `stores.municipality_code` / `organizations.municipality_code`.
   */
  municipality_code: string;
  /** Código CIIU dedicado a la cascada store→org. */
  ciiu_code: string;
  /** Periodicidad de declaración de IVA (art. 600 ET). Solo si O-48. */
  vat_periodicity: FiscalVatPeriodicity | '';
  /** Marca de retenedor en la fuente. */
  is_withholding_agent: boolean;
  /** Marca de autorretenedor. */
  is_self_withholder: boolean;
}

interface LegalDataControls {
  nit: FormControl<string>;
  nit_dv: FormControl<string>;
  nit_type: FormControl<NitType>;
  legal_name: FormControl<string>;
  person_type: FormControl<PersonType>;
  tax_regime: FormControl<TaxRegime>;
  ciiu: FormControl<string>;
  fiscal_address: FormControl<string>;
  country: FormControl<string>;
  department: FormControl<string>;
  city: FormControl<string>;
  tax_responsibilities: FormControl<string[]>;
  tax_scheme: FormControl<string>;
  municipality_code: FormControl<string>;
  ciiu_code: FormControl<string>;
  vat_periodicity: FormControl<FiscalVatPeriodicity | ''>;
  is_withholding_agent: FormControl<boolean>;
  is_self_withholder: FormControl<boolean>;
}

/**
 * 8 responsabilidades DIAN más frecuentes para el Nivel 1 de la UI (ADR-02).
 * Toggles directos en el formulario principal.
 */
export const FREQUENT_RESPONSIBILITY_CODES: readonly string[] = [
  'O-05',
  'O-47',
  'O-48',
  'O-49',
  'O-13',
  'O-15',
  'O-23',
  'O-52',
] as const;

/**
 * Lista de respaldo (compatibilidad hacia atrás). Cuando el padre no inyecta
 * un catálogo fresco del backend, caemos a esta lista estática para no romper
 * consumidores existentes. R-99-PJ queda descontinuado (ADR-04).
 */
const TAX_RESPONSIBILITY_CODES: {
  code: string;
  label: string;
  description?: string;
}[] = [
  {
    code: 'O-05',
    label: 'O-05 - Impuesto sobre la renta - Régimen ordinario',
    description: 'Declaración anual de renta régimen ordinario',
  },
  {
    code: 'O-47',
    label: 'O-47 - Régimen simple de tributación',
    description: 'Modelo tributario unificado sustitutivo de renta',
  },
  {
    code: 'O-48',
    label: 'O-48 - Responsable de IVA',
    description: 'Obligado a declarar IVA bimestral o cuatrimestral',
  },
  {
    code: 'O-49',
    label: 'O-49 - No responsable de IVA',
    description: 'Exento de IVA según art. 437 ET',
  },
  {
    code: 'O-13',
    label: 'O-13 - Gran contribuyente',
    description: 'Calificación especial por resolución DIAN',
  },
  {
    code: 'O-15',
    label: 'O-15 - Autorretenedor',
    description: 'Autorizado para practicar autorretención en la fuente',
  },
  {
    code: 'O-23',
    label: 'O-23 - Agente retención IVA',
    description: 'Obligado a retener IVA en pagos a terceros',
  },
  {
    code: 'O-52',
    label: 'O-52 - Facturador electrónico',
    description: 'Habilitado para expedir factura electrónica',
  },
  {
    code: 'R-99-PN',
    label: 'R-99-PN - No aplica - Persona natural',
    description: 'Consumidor final sin responsabilidades comerciales',
  },
];

/** Código DIAN "Responsable de IVA" — habilita el selector de periodicidad. */
const VAT_RESPONSIBLE_CODE = 'O-48';
/** Código DIAN "No responsable de IVA" — excluyente con O-48 (aviso suave). */
const VAT_NOT_RESPONSIBLE_CODE = 'O-49';

/** Document types that carry a DIAN verification digit (DV). Only NIT does. */
const DV_DOCUMENT_TYPES: ReadonlySet<NitType> = new Set<NitType>(['NIT']);

/** Document types whose number can be alphanumeric (passport, foreign IDs). */
const ALPHANUMERIC_DOCUMENT_TYPES: ReadonlySet<NitType> = new Set<NitType>([
  'PP',
  'CE',
  'NIT_EXTRANJERIA',
]);

/** IVA is filed every two or every four months (art. 600 ET), never monthly. */
const VALID_VAT_PERIODICITIES: FiscalVatPeriodicity[] = [
  'bimonthly',
  'four_monthly',
];

/** Normalizes and de-duplicates saved responsibility codes, keeping order. */
function normalizeResponsibilityList(codes: readonly string[]): string[] {
  return Array.from(
    new Set(
      codes
        .map((c) => normalizeFiscalResponsibilityCode(c))
        .filter((c) => !!c),
    ),
  );
}

@Component({
  selector: 'app-legal-data-form',
  standalone: true,
  imports: [
    CommonModule,
    ReactiveFormsModule,
    InputComponent,
    SelectorComponent,
    ToggleComponent,
    TooltipComponent,
    AlertBannerComponent,
    IconComponent,
    SameNitNoticeComponent,
  ],
  template: `
    <form [formGroup]="form" class="space-y-4">
      @if (sectioned()) {
        <div class="legal-section-heading flex items-start gap-2.5 border-t border-border pt-4 first:border-t-0 first:pt-0" id="legal-section-identification" data-testid="legal-section-identification">
          <span class="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-[var(--color-primary-light)] text-[var(--color-primary)]">
            <app-icon name="fingerprint" [size]="16"></app-icon>
          </span>
          <div class="min-w-0">
            <h3 class="text-sm font-semibold text-text-primary">Datos de identificación</h3>
            <p class="text-xs text-text-secondary">Tal como aparecen en tu RUT: nombre, documento, tipo de persona y régimen.</p>
          </div>
        </div>
      }
      <!--
        Razón social FIRST: it is the primary legal-identity field and heads
        the form. (annotation A3 — input de razón social como primer input)
      -->
      <app-input
        label="Razón social"
        formControlName="legal_name"
        [required]="true"
        placeholder="Ej: Comercializadora ABC S.A.S."
      ></app-input>

      <!--
        Document identity. Type FIRST (it governs whether a DV applies and
        whether the number must be numeric), then the number, then the DV
        which only shows for NIT. (annotations A3/A4)
      -->
      <div class="grid grid-cols-1 md:grid-cols-3 gap-4">
        <app-selector
          label="Tipo de documento"
          formControlName="nit_type"
          [options]="nitTypeOptions"
          [required]="true"
          placeholder="Seleccione tipo"
        ></app-selector>
        <div [ngClass]="requiresDv() ? '' : 'md:col-span-2'">
          <app-input
            #nitInput
            [label]="documentNumberLabel()"
            formControlName="nit"
            [required]="true"
            [placeholder]="documentNumberPlaceholder()"
            (inputChange)="onNitChange($event)"
          ></app-input>
        </div>
        @if (requiresDv()) {
          <app-input
            label="Dígito de verificación"
            formControlName="nit_dv"
            [required]="true"
            [suffixIcon]="true"
            placeholder="DV"
            [helperText]="dvHint()"
          ></app-input>
        }
      </div>

      @if (requiresDv() && form.errors?.['nitDv']) {
        <p class="text-xs text-[var(--color-destructive)] -mt-2">
          El dígito de verificación no coincide con el NIT.
        </p>
      }

      <!-- QUI-1451: aquí, junto al NIT, para avisar antes de llenar el resto. -->
      <app-same-nit-notice
        [nit]="currentNit()"
        [context]="sameNitContext()"
        (correct)="focusNit()"
      ></app-same-nit-notice>

      <div class="grid grid-cols-1 md:grid-cols-2 gap-4">
        <app-selector
          label="Tipo de persona"
          formControlName="person_type"
          [options]="personTypeOptions"
          [required]="true"
          placeholder="Seleccione tipo"
        ></app-selector>
        <app-selector
          label="Régimen tributario"
          formControlName="tax_regime"
          [options]="taxRegimeOptions"
          [required]="true"
          placeholder="Seleccione régimen"
        ></app-selector>
      </div>

      <!--
        A5: the "principal responsibility" is the single TaxLevelCode that
        DIAN reads from THIS issuer on every invoice. It is distinct from the
        full RUT list below — help text spells the difference out so the two
        controls no longer read as duplicates. (annotations A5/A6)
      -->
      @if (!sectioned()) {
        <app-selector
          label="Responsabilidad principal del emisor (DIAN)"
          formControlName="tax_scheme"
          [options]="taxSchemeOptions"
          placeholder="Seleccione la principal"
          helpText="Código TaxLevelCode que viaja en TUS facturas como emisor. Debe ser una de las responsabilidades marcadas más abajo."
        ></app-selector>
      }

      @if (sectioned()) {
        <div class="legal-section-heading flex items-start gap-2.5 border-t border-border pt-4 first:border-t-0 first:pt-0" id="legal-section-activity" data-testid="legal-section-activity">
          <span class="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-[var(--color-primary-light)] text-[var(--color-primary)]">
            <app-icon name="briefcase" [size]="16"></app-icon>
          </span>
          <div class="min-w-0">
            <h3 class="text-sm font-semibold text-text-primary">Actividad económica</h3>
            <p class="text-xs text-text-secondary">Código CIIU de tu actividad principal (casilla 46 del RUT).</p>
          </div>
        </div>
      }

      <!--
        Identidad fiscal (sectioned) shows ONE CIIU field: this one. It also
        feeds ciiu_code (the column ICA reads), see getValue(). The wizards
        keep both fields as before.
      -->
      <app-input
        [label]="sectioned() ? 'Código CIIU' : 'Código CIIU (Actividad económica)'"
        formControlName="ciiu"
        [control]="ciiuTooLong() ? form.controls.ciiu : null"
        placeholder="Ej: 4711"
        [maxlength]="sectioned() ? ciiuCodeMaxLength : null"
        [helperText]="
          sectioned()
            ? '4 dígitos; con él se calcula la tarifa de ICA.'
            : 'Clasificación Industrial Internacional Uniforme'
        "
      ></app-input>
      @if (sectioned() && ciiuConflict(); as conflict) {
        <p
          class="-mt-2 flex items-start gap-1.5 text-xs text-text-primary"
          role="status"
          data-testid="ciiu-conflict-notice"
        >
          <app-icon name="alert-triangle" [size]="14" class="mt-px shrink-0 text-warning"></app-icon>
          <span>
            Tu RUT tenía el CIIU {{ conflict.rut }} y el ICA usaba {{ conflict.ica }}.
            Al guardar, los dos quedarán con el código de este campo.
          </span>
        </p>
      }

      @if (sectioned()) {
        <div class="legal-section-heading flex items-start gap-2.5 border-t border-border pt-4 first:border-t-0 first:pt-0" id="legal-section-location" data-testid="legal-section-location">
          <span class="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-[var(--color-primary-light)] text-[var(--color-primary)]">
            <app-icon name="map-pin" [size]="16"></app-icon>
          </span>
          <div class="min-w-0">
            <h3 class="text-sm font-semibold text-text-primary">Ubicación fiscal</h3>
            <p class="text-xs text-text-secondary">Dirección y municipio registrados ante la DIAN.</p>
          </div>
        </div>
      }

      <app-input
        label="Dirección fiscal"
        formControlName="fiscal_address"
        [required]="true"
        placeholder="Ej: Calle 100 # 15 - 20"
      ></app-input>

      <!--
        A7: country -> department -> city catalog. For Colombia the
        department/city selectors are fed from the api-colombia catalog via
        CountryService; other countries fall back to free text.
      -->
      <div class="grid grid-cols-1 md:grid-cols-3 gap-4">
        <app-selector
          label="País"
          formControlName="country"
          [options]="countryOptions"
          [required]="true"
          placeholder="Seleccione país"
        ></app-selector>

        @if (isColombia()) {
          <app-selector
            label="Departamento"
            formControlName="department"
            [options]="departmentOptions()"
            [required]="true"
            [placeholder]="
              loadingDepartments() ? 'Cargando...' : 'Seleccione departamento'
            "
          ></app-selector>
          <app-selector
            label="Ciudad / Municipio"
            formControlName="city"
            [options]="cityOptions()"
            [required]="true"
            [placeholder]="cityPlaceholder()"
          ></app-selector>
        } @else {
          <app-input
            label="Departamento / Estado"
            formControlName="department"
            [required]="true"
            placeholder="Ej: Cundinamarca"
          ></app-input>
          <app-input
            label="Ciudad / Municipio"
            formControlName="city"
            [required]="true"
            placeholder="Ej: Bogotá"
          ></app-input>
        }
      </div>

      <!--
        "Ubicación DIAN": código DANE del municipio (Divipola 5 dígitos) y, solo
        en modo compacto (asistentes), el CIIU dedicado. En modo por secciones
        (Identidad fiscal) ciiu_code viaja desde el campo de «Actividad
        económica» (ver getValue()). El backend persiste estos valores en
        columnas reales (stores.municipality_code, stores.ciiu_code) que
        consume calculateIca al generar declaraciones. El catálogo api-colombia
        es solo referencia (devuelve IDs no-DANE; el código oficial lo captura
        el usuario).
      -->
      @if (showLocationHelpers()) {
        <fieldset
          class="space-y-3 rounded-lg border border-border p-3 md:p-4 bg-[var(--color-surface-secondary)]"
        >
          <legend class="text-sm font-medium text-text-primary px-1">
            Ubicación DIAN
          </legend>
          <p class="text-xs text-text-secondary -mt-1">
            @if (sectioned()) {
              Código oficial de tu municipio: viaja en tus documentos
              electrónicos y determina la tarifa de ICA.
            } @else {
              Códigos oficiales que viajan en tus documentos electrónicos y
              determinan la tarifa de ICA.
            }
          </p>

          <!-- Sectioned mode has a single field here: one column, no empty half. -->
          <div
            class="grid grid-cols-1 gap-4"
            [class.md:grid-cols-2]="!sectioned()"
            data-testid="dian-location-grid"
          >
            <div>
              <app-input
                label="Código DANE del municipio"
                formControlName="municipality_code"
                placeholder="Ej: 11001 (Bogotá)"
                [maxlength]="10"
                [required]="requireMunicipalityCode()"
                helperText="Código Divipola de 5 dígitos de tu municipio (ej. 11001 Bogotá)."
              ></app-input>
            </div>
            @if (!sectioned()) {
              <div>
                <app-input
                  label="Código CIIU (DIAN)"
                  formControlName="ciiu_code"
                  placeholder="Ej: 4711 (Comercio al por menor)"
                  [maxlength]="10"
                  helperText="4 dígitos; con él se calcula la tarifa de ICA."
                ></app-input>
              </div>
            }
          </div>

          <!--
            Sectioned mode (Identidad fiscal): the department/city selectors
            right above already write these same controls, so the auxiliary
            reference pair is not repeated there.
          -->
          @if (!sectioned()) {
            <div>
              <div
                class="flex items-center gap-1.5 text-sm font-medium text-text-primary mb-2"
              >
                <span>Referencia geográfica (api-colombia)</span>
                <app-tooltip
                  content="Selector auxiliar para confirmar departamento/municipio antes de capturar el código DANE."
                  position="bottom"
                  size="sm"
                >
                  <span
                    class="inline-flex h-4 w-4 cursor-help items-center justify-center text-text-secondary hover:text-text-primary"
                    tabindex="0"
                    role="img"
                    aria-label="Más información"
                  >
                    <app-icon name="help-circle" [size]="12"></app-icon>
                  </span>
                </app-tooltip>
              </div>
              <div class="grid grid-cols-1 md:grid-cols-2 gap-3">
                <app-selector
                  [options]="departmentOptions()"
                  [value]="referenceDepartment()"
                  [disabled]="disabled()"
                  [placeholder]="
                    loadingDepartments() ? 'Cargando...' : 'Departamento'
                  "
                  (valueChange)="onReferenceDepartmentChange($event)"
                ></app-selector>
                <app-selector
                  [options]="cityOptions()"
                  [value]="referenceCity()"
                  [disabled]="disabled()"
                  [placeholder]="cityPlaceholder()"
                  (valueChange)="onReferenceCityChange($event)"
                ></app-selector>
              </div>
              <p class="text-[11px] text-text-secondary mt-2">
                La api-colombia devuelve IDs no-DANE; usa los selectores como
                referencia y captura el código DANE manualmente arriba.
              </p>
            </div>
          }
        </fieldset>
      }

      <!--
        Responsabilidades fiscales (casilla 53 del RUT). Cada toggle se
        renderiza desde el catálogo que el padre inyecta o, en su defecto,
        desde la lista de respaldo. Cuando O-48 está activo, aparece el
        selector de periodicidad de IVA debajo del toggle.
      -->
      @if (showResponsibilities()) {
        @if (sectioned()) {
          <div class="legal-section-heading flex items-start gap-2.5 border-t border-border pt-4 first:border-t-0 first:pt-0" id="legal-section-responsibilities" data-testid="legal-section-responsibilities">
            <span class="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-[var(--color-primary-light)] text-[var(--color-primary)]">
              <app-icon name="list-checks" [size]="16"></app-icon>
            </span>
            <div class="min-w-0">
              <h3 class="text-sm font-semibold text-text-primary">Responsabilidades y tributos</h3>
              <p class="text-xs text-text-secondary">Casilla 53 del RUT: lo que declaras y cómo facturas.</p>
            </div>
          </div>
        }
        <fieldset
          class="space-y-3 rounded-lg border border-border p-3 md:p-4"
        >
          <legend class="text-sm font-medium text-text-primary px-1">
            Responsabilidades tributarias (RUT)
            <span
              class="ml-1 rounded-full bg-[var(--color-primary-light)] px-2 py-0.5 text-[11px] font-semibold text-[var(--color-primary)]"
              data-testid="responsibilities-count"
            >
              {{ checkedCount() }} {{ checkedCount() === 1 ? 'marcada' : 'marcadas' }}
            </span>
          </legend>
          @if (sectioned()) {
            <app-selector
              label="Responsabilidad principal del emisor (DIAN)"
              formControlName="tax_scheme"
              [options]="taxSchemeOptions"
              placeholder="Seleccione la principal"
              helpText="Es la que viaja en tus facturas electrónicas; debe estar marcada abajo."
            ></app-selector>
          }
          <p class="text-xs text-text-secondary -mt-1">
            Marca todas las responsabilidades registradas en tu RUT. La
            principal (la de arriba) debe estar entre las marcadas.
          </p>

          @if (vatConflict()) {
            <app-alert-banner variant="warning" icon="alert-triangle">
              «Responsable de IVA» (O-48) y «No responsable de IVA» (O-49)
              son excluyentes. Revisa cuál aplica según tu RUT.
            </app-alert-banner>
          }

          <div class="space-y-2">
            @for (entry of frequentResponsibilityEntries(); track entry.code) {
              <div
                class="flex flex-col gap-1 rounded border border-border px-3 py-2 hover:bg-[var(--color-surface-secondary)]"
              >
                <div class="flex items-start justify-between gap-3">
                  <div class="min-w-0 flex-1">
                    <div
                      class="flex items-center gap-1.5 text-sm font-medium text-text-primary"
                    >
                      <span>{{ entry.label }}</span>
                      <span
                        class="text-[11px] font-semibold text-[var(--color-primary)] bg-[var(--color-primary-light)] rounded px-1.5 py-0.5"
                      >
                        {{ entry.code }}
                      </span>
                      @if (entryTooltip(entry)) {
                        <app-tooltip
                          [content]="entryTooltip(entry)"
                          position="bottom"
                          size="sm"
                        >
                          <span
                            class="inline-flex h-4 w-4 cursor-help items-center justify-center text-text-secondary hover:text-text-primary"
                            tabindex="0"
                            role="img"
                            aria-label="Más información"
                          >
                            <app-icon name="help-circle" [size]="12"></app-icon>
                          </span>
                        </app-tooltip>
                      }
                    </div>
                    @if (entryDescription(entry)) {
                      <p class="text-xs text-text-secondary mt-0.5 leading-5">
                        {{ entryDescription(entry) }}
                      </p>
                    }
                  </div>
                  <app-toggle
                    [checked]="isResponsibilityChecked(entry.code)"
                    [disabled]="disabled()"
                    [ariaLabel]="entry.label"
                    (toggled)="onResponsibilityToggle(entry.code, $event)"
                  ></app-toggle>
                </div>

                @if (
                  showVatPeriodicity() &&
                  entry.code === vatResponsibleCode &&
                  isResponsibilityChecked(entry.code)
                ) {
                  <div
                    class="mt-1 ml-1 rounded-lg border border-border bg-[var(--color-surface)] p-3 md:max-w-md"
                  >
                    <div
                      class="flex items-center gap-1.5 text-sm font-medium text-text-primary mb-2"
                    >
                      <span>¿Cada cuánto declaras IVA?</span>
                      <app-tooltip
                        content="La DIAN la asigna según tus ingresos; la mayoría declara de forma bimestral."
                        position="bottom"
                        size="sm"
                      >
                        <span
                          class="inline-flex h-4 w-4 cursor-help items-center justify-center text-text-secondary hover:text-text-primary"
                          tabindex="0"
                          role="img"
                          aria-label="Más información"
                        >
                          <app-icon name="help-circle" [size]="12"></app-icon>
                        </span>
                      </app-tooltip>
                    </div>
                    <app-selector
                      [formControl]="vatPeriodicityControlProxy"
                      [options]="vatPeriodicityOptions"
                      placeholder="Selecciona la periodicidad"
                    ></app-selector>
                    @if (showLegacyMonthlyNotice()) {
                      <p class="legacy-monthly-notice mt-2 text-xs text-[var(--color-warning)]">
                        Tu periodicidad era mensual; elige bimestral o cuatrimestral.
                      </p>
                    }
                  </div>
                }
              </div>
            }
          </div>

          <!-- Nivel 2: Otras responsabilidades (Casilla 53 del RUT) -->
          <div class="mt-4 pt-4 border-t border-border space-y-3">
            <div>
              <h4 class="text-sm font-medium text-text-primary">
                Otras responsabilidades (Casilla 53 del RUT)
              </h4>
              <p class="text-xs text-text-secondary">
                Agrega cualquier otra responsabilidad adicional marcada en tu RUT.
              </p>
            </div>

            <div class="max-w-md">
              <app-selector
                [formControl]="secondarySelectorControl"
                [options]="availableSecondaryOptions()"
                [searchable]="true"
                [disabled]="disabled()"
                placeholder="Buscar y agregar responsabilidad adicional..."
                (valueChange)="onSecondarySelect($event)"
              ></app-selector>
            </div>

            @if (selectedSecondaryCodes().length > 0) {
              <!-- Compact cards: the whole description is always visible
                   (touch screens have no hover, so nothing is clipped). -->
              <ul class="grid grid-cols-1 gap-2 pt-1 sm:grid-cols-2">
                @for (code of selectedSecondaryCodes(); track code) {
                  <li
                    data-testid="secondary-responsibility-chip"
                    [attr.data-code]="code"
                    class="flex min-w-0 items-start gap-2 rounded-lg border border-border bg-[var(--color-surface-secondary)] px-2.5 py-1.5 text-xs text-text-primary"
                  >
                    <span class="min-w-0 flex-1">
                      <span class="block leading-5">
                        <span class="font-semibold text-[var(--color-primary)]">{{ code }}</span>
                        <span class="ml-1">{{ getResponsibilityLabel(code) }}</span>
                      </span>
                      @if (getResponsibilityDescription(code); as description) {
                        <span
                          class="mt-0.5 block text-[11px] leading-snug text-text-secondary"
                          data-testid="secondary-responsibility-description"
                        >
                          {{ description }}
                        </span>
                      }
                    </span>
                    <button
                      type="button"
                      class="-my-1 -mr-1 inline-flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded-full text-text-secondary transition-colors hover:text-[var(--color-destructive)]"
                      [disabled]="disabled()"
                      (click)="removeSecondaryResponsibility(code)"
                      [attr.aria-label]="'Quitar ' + code"
                    >
                      <app-icon name="x" [size]="14"></app-icon>
                    </button>
                  </li>
                }
              </ul>
            }
          </div>
        </fieldset>
      }

      <!--
        Retención en la fuente: dos toggles que la DIAN declara en el RUT.
        El primero activa el rol de agente retenedor; el segundo activa el
        régimen de autorretenedor. Son excluyentes solo a nivel conceptual —
        el panel "Identidad" los renderiza sin bloqueo, igual que acá.
      -->
      @if (sectioned()) {
        <div class="legal-section-heading flex items-start gap-2.5 border-t border-border pt-4 first:border-t-0 first:pt-0" id="legal-section-withholding" data-testid="legal-section-withholding">
          <span class="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-[var(--color-primary-light)] text-[var(--color-primary)]">
            <app-icon name="hand-coins" [size]="16"></app-icon>
          </span>
          <div class="min-w-0">
            <h3 class="text-sm font-semibold text-text-primary">Retenciones</h3>
            <p class="text-xs text-text-secondary">Si practicas retención en la fuente o eres autorretenedor.</p>
          </div>
        </div>
      }
      <fieldset class="space-y-3 rounded-lg border border-border p-3 md:p-4">
        <legend class="text-sm font-medium text-text-primary px-1">
          Retención en la fuente
        </legend>
        <p class="text-xs text-text-secondary -mt-1">
          Configura tu rol ante la DIAN para autorretenciones y retenciones
          que aplican a tus documentos.
        </p>

        <div
          class="flex flex-col gap-1 rounded border border-border px-3 py-2 hover:bg-[var(--color-surface-secondary)]"
        >
          <div class="flex items-start justify-between gap-3">
            <div class="min-w-0 flex-1">
              <div
                class="flex items-center gap-1.5 text-sm font-medium text-text-primary"
              >
                <span>¿Eres agente de retención en la fuente?</span>
                <app-tooltip
                  content="Activa el rol de retenedor. Tus facturas deben practicar retenciones en la fuente a tus clientes cuando aplique."
                  position="bottom"
                  size="sm"
                >
                  <span
                    class="inline-flex h-4 w-4 cursor-help items-center justify-center text-text-secondary hover:text-text-primary"
                    tabindex="0"
                    role="img"
                    aria-label="Más información"
                  >
                    <app-icon name="help-circle" [size]="12"></app-icon>
                  </span>
                </app-tooltip>
              </div>
              <p class="text-xs text-text-secondary mt-0.5 leading-5">
                Define si tu NIT está registrado como retenedor. Aparece en
                el RUT (casilla 54).
              </p>
            </div>
            <app-toggle
              [checked]="isWithholdingAgentChecked()"
              [disabled]="disabled()"
              ariaLabel="Agente de retención en la fuente"
              (toggled)="onWithholdingAgentToggle($event)"
            ></app-toggle>
          </div>
        </div>

        <div
          class="flex flex-col gap-1 rounded border border-border px-3 py-2 hover:bg-[var(--color-surface-secondary)]"
        >
          <div class="flex items-start justify-between gap-3">
            <div class="min-w-0 flex-1">
              <div
                class="flex items-center gap-1.5 text-sm font-medium text-text-primary"
              >
                <span>¿Eres autorretenedor?</span>
                <app-tooltip
                  content="Régimen de autorretención. Tus facturas liquidan autorretenciones sobre tu propia actividad económica."
                  position="bottom"
                  size="sm"
                >
                  <span
                    class="inline-flex h-4 w-4 cursor-help items-center justify-center text-text-secondary hover:text-text-primary"
                    tabindex="0"
                    role="img"
                    aria-label="Más información"
                  >
                    <app-icon name="help-circle" [size]="12"></app-icon>
                  </span>
                </app-tooltip>
              </div>
              <p class="text-xs text-text-secondary mt-0.5 leading-5">
                Define si tu NIT practica autorretenciones. Aparece en el RUT
                (casilla 55).
              </p>
            </div>
            <app-toggle
              [checked]="isSelfWithholderChecked()"
              [disabled]="disabled()"
              ariaLabel="Autorretenedor"
              (toggled)="onSelfWithholderToggle($event)"
            ></app-toggle>
          </div>
        </div>
      </fieldset>
    </form>
  `,
})
export class LegalDataFormComponent implements OnInit {
  // ── Inputs / Outputs ──────────────────────────────────────
  readonly initialValue = input<Partial<LegalDataValue> | null>(null);
  readonly disabled = input<boolean>(false);
  /**
   * Permite ocultar el fieldset de responsabilidades (casilla 53) cuando el
   * contenedor las gestiona con su propia UI (p. ej. el tab "Identidad" del
   * Centro Fiscal, que las renderiza como toggles desde el catálogo DIAN).
   * Default `true` para no alterar el wizard de activación.
   */
  readonly showResponsibilities = input<boolean>(true);

  /**
   * Catálogo fresco que el padre (panel Identidad) trae del backend. Cuando
   * se inyecta, el fieldset renderiza entradas desde acá (con descripción y
   * tooltip de efectos) en vez de la lista de respaldo. Si se omite, se usa
   * `TAX_RESPONSIBILITY_CODES` para no romper consumidores existentes.
   */
  readonly catalog = input<FiscalResponsibilitiesCatalog | null>(null);

  /**
   * Cuando es `true` y el toggle O-48 está encendido, se muestra el selector
   * de periodicidad de IVA. El Centro Fiscal lo controla desde fuera; el
   * wizard lo deja activo por defecto.
   */
  readonly showVatPeriodicity = input<boolean>(true);

  /**
   * Cuando es `true` se renderiza la tarjeta "Ubicación DIAN" con los
   * inputs de municipality_code y ciiu_code. El panel ya tiene su propia
   * tarjeta ICA; el wizard lo deja activo por defecto.
   */
  readonly showLocationHelpers = input<boolean>(true);
  /**
   * Renders titled sections (identification, activity, location,
   * responsibilities, withholding) and moves the principal responsibility
   * into the responsibilities section. Used by Identidad fiscal; the
   * activation wizards keep the compact layout.
   */
  readonly sectioned = input<boolean>(false);
  /**
   * CIIU pair stored on the server. A re-seed that is not saved (a RUT scan)
   * unifies the field, but the stored conflict is still there until a save.
   */
  readonly savedCiiu = input<{ ciiu?: string | null; ciiu_code?: string | null } | null>(null);

  /**
   * Hace que `municipality_code` sea obligatorio (aparece como `required` en
   * el input y entra al reporte de `describeProblems()`). Default `true`.
   */
  readonly requireMunicipalityCode = input<boolean>(true);

  /** Dónde revisar si otra tienda ya usa el NIT; `null` = no se revisa. */
  readonly sameNitContext = input<SameNitContext | null>(null);

  readonly valueChange = output<LegalDataValue>();
  readonly validityChange = output<boolean>();

  // ── Services ──────────────────────────────────────────────
  private readonly countryService = inject(CountryService);
  private readonly destroyRef = inject(DestroyRef);

  // ── State ─────────────────────────────────────────────────
  readonly valid = signal(false);
  readonly dvHint = signal<string>('');

  private readonly nitInput = viewChild('nitInput', { read: ElementRef });
  /** Espejo del NIT (el control no es una señal); lo escribe `emitCurrent`. */
  readonly currentNit = signal('');

  /** Mirrors of form controls that drive reactive template branches. */
  private readonly selectedNitType = signal<NitType>('NIT');
  private readonly selectedCountry = signal<string>('CO');
  private readonly selectedDepartment = signal<string>('');
  private readonly selectedCity = signal<string>('');

  /** Colombia catalog state (api-colombia via CountryService). */
  private readonly departments = signal<Department[]>([]);
  private readonly cities = signal<City[]>([]);
  readonly loadingDepartments = signal(false);
  readonly loadingCities = signal(false);

  /** Catálogo de responsabilidades expuesto al template (respaldo o inyectado). */
  private readonly fallbackResponsibilities = TAX_RESPONSIBILITY_CODES;
  readonly responsibilityEntries = computed<
    FiscalResponsibilityCatalogEntry[]
  >(() => {
    const cat = this.catalog();
    if (cat?.responsibilities?.length) return cat.responsibilities;
    // Adaptamos la lista de respaldo al shape del catálogo para que el
    // template sea uniforme. Mantenemos la descripción vacía y sin efectos
    // cuando no hay catálogo fresco.
    return this.fallbackResponsibilities.map((r) => ({
      code: r.code,
      label: r.label,
      description: '',
      effects: [],
    }));
  });

  /**
   * Entradas para el Nivel 1 (Responsabilidades Frecuentes): siempre contiene
   * las 8 responsabilidades principales en orden predecible.
   */
  readonly frequentResponsibilityEntries = computed<
    FiscalResponsibilityCatalogEntry[]
  >(() => {
    const all = this.responsibilityEntries();
    const map = new Map(all.map((e) => [e.code, e]));

    return FREQUENT_RESPONSIBILITY_CODES.map((code) => {
      const found = map.get(code);
      if (found) return found;
      return {
        code,
        label: getFiscalResponsibilityLabel(code),
        description: '',
        effects: [],
      };
    });
  });

  /** Control proxy para el selector de responsabilidades secundarias. */
  readonly secondarySelectorControl = new FormControl<string>('', {
    nonNullable: true,
  });

  /** Opciones del catálogo extendido disponibles para agregar en Nivel 2. */
  readonly availableSecondaryOptions = computed<SelectorOption[]>(() => {
    const current = (this.taxResponsibilitiesValue() ?? []).map((c) =>
      normalizeFiscalResponsibilityCode(c),
    );
    const entries = this.responsibilityEntries();
    const existingCodes = new Set(entries.map((e) => e.code));

    const allEntries: { code: string; label: string }[] = entries.map((e) => ({
      code: e.code,
      label: e.label,
    }));

    for (const code of FISCAL_RESPONSIBILITIES) {
      if (!existingCodes.has(code)) {
        allEntries.push({
          code,
          label: getFiscalResponsibilityLabel(code),
        });
      }
    }

    return allEntries
      .filter(
        (e) =>
          !FREQUENT_RESPONSIBILITY_CODES.includes(e.code) &&
          !current.includes(e.code),
      )
      .sort((a, b) => a.code.localeCompare(b.code))
      .map((e) => ({
        value: e.code,
        label: `${e.code} - ${e.label}`,
      }));
  });

  /** Códigos marcados que corresponden al catálogo secundario (chips Nivel 2). */
  readonly selectedSecondaryCodes = computed<string[]>(() => {
    const current = (this.taxResponsibilitiesValue() ?? []).map((c) =>
      normalizeFiscalResponsibilityCode(c),
    );
    return current.filter(
      (code) => !FREQUENT_RESPONSIBILITY_CODES.includes(code),
    );
  });

  readonly vatResponsibleCode = VAT_RESPONSIBLE_CODE;
  readonly vatNotResponsibleCode = VAT_NOT_RESPONSIBLE_CODE;

  /** True cuando O-48 y O-49 están marcadas a la vez (aviso suave). */
  readonly vatConflict = computed(() => {
    // Lee del signal mirror para que el `computed` reaccione a cada toggle.
    const selected = this.taxResponsibilitiesValue() ?? [];
    return (
      selected.includes(VAT_RESPONSIBLE_CODE) &&
      selected.includes(VAT_NOT_RESPONSIBLE_CODE)
    );
  });

  readonly vatPeriodicityOptions: SelectorOption[] = [
    // IVA is never monthly (art. 600 ET): only bimonthly or four-monthly.
    { value: 'bimonthly', label: 'Bimestral' },
    { value: 'four_monthly', label: 'Cuatrimestral' },
  ];

  readonly requiresDv = computed(() => DV_DOCUMENT_TYPES.has(this.selectedNitType()));
  readonly isColombia = computed(() => this.selectedCountry() === 'CO');
  readonly documentNumberLabel = computed(() =>
    this.selectedNitType() === 'NIT' ? 'NIT' : 'Número de documento',
  );
  readonly documentNumberPlaceholder = computed(() =>
    this.selectedNitType() === 'NIT' ? 'Ej: 900123456' : 'Ej: 1020304050',
  );

  readonly countryOptions: SelectorOption[] = this.countryService
    .getCountries()
    .map((c) => ({ value: c.code, label: c.name }));

  readonly departmentOptions = computed<SelectorOption[]>(() =>
    this.departments().map((d) => ({ value: d.name, label: d.name })),
  );
  readonly cityOptions = computed<SelectorOption[]>(() =>
    this.cities().map((c) => ({ value: c.name, label: c.name })),
  );
  readonly cityPlaceholder = computed(() => {
    if (this.loadingCities()) return 'Cargando...';
    if (!this.selectedDepartment()) return 'Seleccione departamento primero';
    return 'Seleccione ciudad';
  });

  /** Selectores de referencia (api-colombia): siempre reflejan el valor de los
   *  controles department/city del formulario (par A). */
  readonly referenceDepartment = computed(() => this.selectedDepartment());
  readonly referenceCity = computed(() => this.selectedCity());

  // ── Typed form ────────────────────────────────────────────
  readonly form: FormGroup<LegalDataControls> = new FormGroup<LegalDataControls>(
    {
      nit: new FormControl('', {
        nonNullable: true,
        validators: [Validators.required, Validators.pattern(/^\d+$/)],
      }),
      nit_dv: new FormControl('', {
        nonNullable: true,
        validators: [Validators.required, Validators.pattern(/^\d$/)],
      }),
      nit_type: new FormControl<NitType>('NIT', { nonNullable: true }),
      legal_name: new FormControl('', {
        nonNullable: true,
        validators: [Validators.required, Validators.minLength(2)],
      }),
      person_type: new FormControl<PersonType>('JURIDICA', { nonNullable: true }),
      tax_regime: new FormControl<TaxRegime>('COMUN', { nonNullable: true }),
      ciiu: new FormControl('', { nonNullable: true }),
      fiscal_address: new FormControl('', {
        nonNullable: true,
        validators: [Validators.required],
      }),
      country: new FormControl('CO', {
        nonNullable: true,
        validators: [Validators.required],
      }),
      department: new FormControl('', {
        nonNullable: true,
        validators: [Validators.required],
      }),
      city: new FormControl('', {
        nonNullable: true,
        validators: [Validators.required],
      }),
      tax_responsibilities: new FormControl<string[]>([], {
        nonNullable: true,
        // required SÍ invalida el arreglo vacío (minLength lo considera
        // "vacío = válido" y jamás dispara): contrato estricto post-F4.
        validators: [Validators.required, Validators.minLength(1)],
      }),
      tax_scheme: new FormControl('', { nonNullable: true }),
      municipality_code: new FormControl('', { nonNullable: true }),
      ciiu_code: new FormControl('', { nonNullable: true }),
      vat_periodicity: new FormControl<FiscalVatPeriodicity | ''>('', {
        nonNullable: true,
      }),
      is_withholding_agent: new FormControl(false, { nonNullable: true }),
      is_self_withholder: new FormControl(false, { nonNullable: true }),
    },
    { validators: nitDvValidator },
  );

  readonly personTypeOptions: SelectorOption[] = [
    { value: 'NATURAL', label: 'Persona Natural' },
    { value: 'JURIDICA', label: 'Persona Jurídica' },
  ];

  readonly nitTypeOptions: SelectorOption[] = [
    { value: 'NIT', label: 'NIT' },
    { value: 'CC', label: 'Cédula de ciudadanía' },
    { value: 'CE', label: 'Cédula de extranjería' },
    { value: 'TI', label: 'Tarjeta de identidad' },
    { value: 'PP', label: 'Pasaporte' },
    { value: 'NIT_EXTRANJERIA', label: 'NIT extranjería' },
  ];

  readonly taxRegimeOptions: SelectorOption[] = [
    { value: 'COMUN', label: 'Común' },
    { value: 'SIMPLIFICADO', label: 'Simplificado' },
    { value: 'GRAN_CONTRIBUYENTE', label: 'Gran Contribuyente' },
  ];

  readonly taxSchemeOptions: SelectorOption[] = this.fallbackResponsibilities.map(
    (r) => ({ value: r.code, label: r.label }),
  );

  /**
   * Sectioned mode saves the single CIIU in `ciiu_code` too, whose column
   * (and DTO `@MaxLength`) is 10 characters, while the RUT `ciiu` allows 16.
   */
  private static readonly CIIU_CODE_MAX_LENGTH = 10;

  /**
   * Etiquetas de los controles obligatorios, para poder nombrar en el error
   * exactamente lo que falta. Sin esto el usuario solo ve "hay campos
   * incompletos" sobre un formulario que a simple vista está lleno, y no tiene
   * forma de saber cuál falla — sobre todo con `department`/`city`, que son
   * selectores en cascada y quedan vacíos si el catálogo no cargó.
   */
  private static readonly REQUIRED_LABELS: Record<string, string> = {
    nit: 'Número de documento',
    nit_dv: 'Dígito de verificación',
    legal_name: 'Razón social',
    fiscal_address: 'Dirección fiscal',
    country: 'País',
    department: 'Departamento',
    city: 'Ciudad / Municipio',
  };

  /**
   * Lista legible de lo que impide guardar. Vacía cuando el formulario es
   * válido. Distingue campo faltante de campo inconsistente: un DV que no
   * corresponde al NIT no es un dato "incompleto" y decírselo así al usuario
   * lo manda a buscar un campo vacío que no existe.
   *
   * `municipality_code` solo se reporta cuando el flag
   * `requireMunicipalityCode` está activo (default `true`); el panel
   * "Identidad" lo desactiva porque ya tiene su propia tarjeta ICA.
   */
  describeProblems(): string[] {
    const problems: string[] = [];

    for (const [name, label] of Object.entries(
      LegalDataFormComponent.REQUIRED_LABELS,
    )) {
      const control = this.form.get(name);
      // Un control deshabilitado u oculto (DV cuando el documento no es NIT)
      // no participa en la validación y no debe reportarse.
      if (!control || control.disabled || control.valid) continue;
      problems.push(label);
    }

    if (this.requireMunicipalityCode()) {
      const muni = this.form.controls.municipality_code;
      if (muni && !muni.disabled && !muni.value.trim()) {
        problems.push('Código DANE del municipio');
      }
    }

    if (this.ciiuTooLong()) {
      problems.push(`Código CIIU (máximo ${LegalDataFormComponent.CIIU_CODE_MAX_LENGTH} caracteres)`);
    }

    if (this.form.errors?.['nitDv']) {
      problems.push(
        'el dígito de verificación no corresponde al número de documento',
      );
    }

    return problems;
  }

  /** Single in-flight departments fetch shared across init + prefill paths. */
  private departmentsPromise: Promise<void> | null = null;
  private selectedTaxRegime: TaxRegime = 'COMUN';

  ngOnInit(): void {
    // Default country is CO, so load its department catalog eagerly. The
    // prefill path reuses the same promise (no double fetch).
    if (this.form.controls.country.value === 'CO') {
      void this.ensureDepartments();
    }
  }

  /**
   * Adapter that lets the template bind `vat_periodicity` to the same
   * `FormControl` that lives on the typed group (`form.controls.vat_periodicity`)
   * while keeping the public `getValue()` synchronous. The template uses
   * `[formControl]="vatPeriodicityControlProxy"` to stay compatible with
   * `SelectorComponent`'s CVA contract.
   */
  get vatPeriodicityControlProxy(): FormControl<FiscalVatPeriodicity | ''> {
    return this.form.controls.vat_periodicity;
  }

  /** Mirror signal para el template (reaccionar al form sin re-renderizar). */
  private readonly vatPeriodicityValue = toSignal(
    this.form.controls.vat_periodicity.valueChanges,
    { initialValue: this.form.controls.vat_periodicity.value },
  );

  /**
   * Mirror signal of the checked responsibilities (the control value is not a
   * signal). Root cause of «las responsabilidades no cargan al abrir»: this
   * used to be `toSignal(valueChanges)`, but the prefill patches the form with
   * `emitEvent: false`, so the mirror stayed `[]` after loading a saved
   * identity — «Otras responsabilidades» showed no chips and the search still
   * offered the saved codes until the user touched another toggle. Now every
   * write updates it: `valueChanges` for user edits and `syncResponsibilities`
   * after each silent write (prefill, regime sync).
   */
  private readonly taxResponsibilitiesValue = signal<string[]>([
    ...this.form.controls.tax_responsibilities.value,
  ]);

  /** Normalized set of checked codes («13» and «O-13» are the same box). */
  private readonly checkedResponsibilities = computed(
    () =>
      new Set(
        this.taxResponsibilitiesValue().map(
          (c) => normalizeFiscalResponsibilityCode(c) || c,
        ),
      ),
  );

  /**
   * Sectioned mode edits one CIIU for both columns. When the saved RUT `ciiu`
   * and the ICA `ciiu_code` differ, the screen says so (and the parent counts
   * it as an unsaved change) instead of unifying them silently on the next save.
   * With `savedCiiu` the conflict follows what the server holds; otherwise it
   * follows the last seed.
   */
  private readonly seedCiiuConflict = signal<{ rut: string; ica: string } | null>(null);
  readonly ciiuConflict = computed(() => {
    const saved = this.savedCiiu();
    return saved
      ? this.ciiuConflictOf(saved.ciiu, saved.ciiu_code)
      : this.seedCiiuConflict();
  });
  protected readonly ciiuCodeMaxLength = LegalDataFormComponent.CIIU_CODE_MAX_LENGTH;

  /** The stored periodicity was the legacy «mensual», no longer valid. */
  readonly legacyMonthlyVatPeriodicity = signal(false);
  readonly showLegacyMonthlyNotice = computed(
    () => this.legacyMonthlyVatPeriodicity() && !this.vatPeriodicityValue(),
  );

  constructor() {
    // Prefill from initial value: patch silently, then sync the derived
    // signals (DV visibility, country branch) and load the Colombia catalog
    // so the pre-existing department/city resolve to selectable options.
    this.form.controls.tax_responsibilities.valueChanges
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe(() => this.syncResponsibilities());

    effect(() => {
      const v = this.initialValue();
      if (!v) return;
      // Saved codes may come in legacy shapes («13», «o-5», «R-99-PJ»): show
      // them on the same toggle/chip the catalog uses.
      const responsibilities = v.tax_responsibilities
        ? normalizeResponsibilityList(v.tax_responsibilities)
        : undefined;
      let patchedRegime: TaxRegime = v.tax_regime ?? 'COMUN';
      if (
        responsibilities?.includes(VAT_NOT_RESPONSIBLE_CODE) &&
        !responsibilities?.includes(VAT_RESPONSIBLE_CODE)
      ) {
        patchedRegime = 'SIMPLIFICADO';
      }
      this.selectedTaxRegime = patchedRegime;
      this.legacyMonthlyVatPeriodicity.set(
        (v.vat_periodicity as string | null | undefined) === 'monthly',
      );
      // Sectioned mode shows one CIIU field: the dedicated ciiu_code (the one
      // ICA reads) wins, falling back to the RUT ciiu so nothing is lost.
      const rutCiiu = v.ciiu?.trim() || '';
      const icaCiiu = v.ciiu_code?.trim() || '';
      const unifiedCiiu = this.sectioned() ? icaCiiu || rutCiiu : '';
      this.seedCiiuConflict.set(this.ciiuConflictOf(rutCiiu, icaCiiu));
      this.syncCiiuValidators();
      this.form.patchValue(
        {
          ...v,
          ...(unifiedCiiu ? { ciiu: unifiedCiiu, ciiu_code: unifiedCiiu } : {}),
          ...(responsibilities ? { tax_responsibilities: responsibilities } : {}),
          tax_regime: patchedRegime,
          vat_periodicity: this.normalizeVatPeriodicity(v.vat_periodicity),
        },
        { emitEvent: false },
      );
      // A saved code longer than `ciiu_code` allows shows its error on the
      // field right away (maxlength only limits typing, not a loaded value).
      if (this.ciiuTooLong()) {
        this.form.controls.ciiu.markAsTouched();
      }
      // The patch is silent: refresh the mirror so the checked toggles, the
      // «Otras responsabilidades» chips and the search options match it.
      this.syncResponsibilities();

      const type = this.form.controls.nit_type.value;
      this.selectedNitType.set(type);
      this.applyDocumentTypeRules(type);

      const country = this.form.controls.country.value;
      this.selectedCountry.set(country);
      if (country === 'CO') {
        const dept = this.form.controls.department.value;
        this.selectedCity.set(this.form.controls.city.value);
        void this.ensureDepartments().then(() => {
          if (dept) {
            this.selectedDepartment.set(dept);
            void this.loadCities(dept);
          }
        });
      }
      this.emitCurrent();
    });

    effect(() => this.syncCiiuValidators());

    // Disabled state
    effect(() => {
      if (this.disabled()) this.form.disable({ emitEvent: false });
      else this.form.enable({ emitEvent: false });
    });

    // Limpia vat_periodicity cuando O-48 se desmarca: el backend lo ignora,
    // pero no queremos persistir basura ('') sobre una periodicidad que el
    // usuario no eligió. Leemos el array desde el signal mirror (no del
    // `.value` directo) para que el effect re-corra ante cada toggle.
    effect(() => {
      // The signal only re-runs the effect on toggles; the control holds the
      // truth, because the prefill patches it without emitting (otherwise a
      // prefilled O-48 would erase every periodicity the person picks).
      this.taxResponsibilitiesValue();
      const selected = this.form.controls.tax_responsibilities.value ?? [];
      const isVatResponsible = selected.includes(VAT_RESPONSIBLE_CODE);
      const current = this.vatPeriodicityValue();
      if (!isVatResponsible && current) {
        this.form.controls.vat_periodicity.setValue('', { emitEvent: false });
      }
    });

    // React to user edits: document type drives DV/number validators;
    // country drives the Colombia catalog; department drives the city list.
    this.form.valueChanges
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe(() => {
        const type = this.form.controls.nit_type.value;
        if (type !== this.selectedNitType()) {
          this.selectedNitType.set(type);
          this.applyDocumentTypeRules(type);
        }

        const country = this.form.controls.country.value;
        if (country !== this.selectedCountry()) {
          this.selectedCountry.set(country);
          // Country changed → previous department/city are stale.
          this.form.controls.department.setValue('', { emitEvent: false });
          this.form.controls.city.setValue('', { emitEvent: false });
          this.selectedDepartment.set('');
          this.selectedCity.set('');
          this.cities.set([]);
          if (country === 'CO') void this.ensureDepartments();
          else this.departments.set([]);
        }

        const dept = this.form.controls.department.value;
        if (this.selectedCountry() === 'CO' && dept !== this.selectedDepartment()) {
          this.selectedDepartment.set(dept);
          // Department changed → reset the city and reload its options.
          this.form.controls.city.setValue('', { emitEvent: false });
          this.selectedCity.set('');
          if (dept) void this.loadCities(dept);
          else this.cities.set([]);
        }

        const city = this.form.controls.city.value;
        if (city !== this.selectedCity()) {
          this.selectedCity.set(city);
        }

        const regime = this.form.controls.tax_regime.value;
        if (regime !== this.selectedTaxRegime) {
          this.selectedTaxRegime = regime;
          const currentResp = this.form.controls.tax_responsibilities.value;
          if (
            regime === 'SIMPLIFICADO' &&
            !currentResp.includes(VAT_NOT_RESPONSIBLE_CODE)
          ) {
            const next = [
              ...currentResp.filter((c) => c !== VAT_RESPONSIBLE_CODE),
              VAT_NOT_RESPONSIBLE_CODE,
            ];
            this.form.controls.tax_responsibilities.setValue(next, {
              emitEvent: false,
            });
            this.syncResponsibilities();
          } else if (
            regime === 'COMUN' &&
            !currentResp.includes(VAT_RESPONSIBLE_CODE)
          ) {
            const next = [
              ...currentResp.filter((c) => c !== VAT_NOT_RESPONSIBLE_CODE),
              VAT_RESPONSIBLE_CODE,
            ];
            this.form.controls.tax_responsibilities.setValue(next, {
              emitEvent: false,
            });
            this.syncResponsibilities();
          }
        }

        this.emitCurrent();
      });
  }

  // ── Public API for parent ─────────────────────────────────
  getValue(): LegalDataValue {
    const raw = this.form.getRawValue();
    return {
      ...raw,
      // Sectioned mode edits a single CIIU: it is saved in both fields.
      ...(this.sectioned() ? { ciiu_code: raw.ciiu } : {}),
      vat_periodicity: this.normalizeVatPeriodicity(raw.vat_periodicity),
    };
  }

  markAllTouched(): void {
    this.form.markAllAsTouched();
  }

  // ── Template helpers ──────────────────────────────────────
  /** «Esta tienda tiene otro NIT»: vuelve al campo, con el número seleccionado. */
  focusNit(): void {
    const host: HTMLElement | undefined = this.nitInput()?.nativeElement;
    const field = host?.querySelector('input');
    field?.focus();
    field?.select();
  }

  onNitChange(nit: string): void {
    if (this.selectedNitType() !== 'NIT') {
      this.dvHint.set('');
      return;
    }
    const expected = computeNitDv(nit);
    this.dvHint.set(expected ? `DV sugerido: ${expected}` : '');
  }

  /** Selectores de "Referencia geográfica (api-colombia)": escriben en los
   *  mismos controles que el par A (department/city), así quedan siempre
   *  sincronizados con el formulario y con la cascada de ciudades. */
  onReferenceDepartmentChange(value: string | number | null): void {
    const v = value == null ? '' : String(value);
    if (v !== this.form.controls.department.value) {
      this.form.controls.department.setValue(v);
    }
  }

  onReferenceCityChange(value: string | number | null): void {
    const v = value == null ? '' : String(value);
    if (v !== this.form.controls.city.value) {
      this.form.controls.city.setValue(v);
    }
  }

  isResponsibilityChecked(code: string): boolean {
    const normalized = normalizeFiscalResponsibilityCode(code) || code;
    return this.checkedResponsibilities().has(normalized);
  }

  /** How many responsibilities are checked (legend badge). */
  readonly checkedCount = computed(() => this.checkedResponsibilities().size);

  private syncResponsibilities(): void {
    this.taxResponsibilitiesValue.set([
      ...(this.form.controls.tax_responsibilities.value ?? []),
    ]);
  }

  onResponsibilityToggle(code: string, enabled: boolean): void {
    const normalized = normalizeFiscalResponsibilityCode(code) || code;
    let current = this.form.controls.tax_responsibilities.value.map(
      (c) => normalizeFiscalResponsibilityCode(c) || c,
    );
    if (enabled) {
      if (normalized === VAT_NOT_RESPONSIBLE_CODE) {
        current = current.filter((c) => c !== VAT_RESPONSIBLE_CODE);
        this.form.controls.tax_regime.setValue('SIMPLIFICADO', {
          emitEvent: false,
        });
        this.selectedTaxRegime = 'SIMPLIFICADO';
      } else if (normalized === VAT_RESPONSIBLE_CODE) {
        current = current.filter((c) => c !== VAT_NOT_RESPONSIBLE_CODE);
        this.form.controls.tax_regime.setValue('COMUN', {
          emitEvent: false,
        });
        this.selectedTaxRegime = 'COMUN';
      }
    }
    const next = enabled
      ? Array.from(new Set([...current, normalized]))
      : current.filter((c) => c !== normalized);
    this.form.controls.tax_responsibilities.setValue(next);
    // Limpia vat_periodicity cuando O-48 se apaga.
    if (!enabled && normalized === VAT_RESPONSIBLE_CODE) {
      this.form.controls.vat_periodicity.setValue('', { emitEvent: false });
    }
  }

  getResponsibilityLabel(code: string): string {
    const normalized = normalizeFiscalResponsibilityCode(code) || code;
    const entry = this.responsibilityEntries().find(
      (e) => e.code === normalized || e.code === code,
    );
    const label = entry?.label || getFiscalResponsibilityLabel(normalized);
    // The fallback list labels some codes as «CODE - text»; the chip already
    // shows the code, so drop the repeated prefix.
    const prefix = `${normalized} - `;
    return label.startsWith(prefix) ? label.slice(prefix.length) : label;
  }

  /** Catalog description of a code (shown under its card), empty when unknown. */
  getResponsibilityDescription(code: string): string {
    const normalized = normalizeFiscalResponsibilityCode(code) || code;
    return (
      this.responsibilityEntries().find((e) => e.code === normalized)
        ?.description ?? ''
    );
  }

  onSecondarySelect(code: string | number | null): void {
    if (!code) return;
    const normalized = normalizeFiscalResponsibilityCode(String(code));
    if (!normalized) return;
    this.onResponsibilityToggle(normalized, true);
    this.secondarySelectorControl.setValue('', { emitEvent: false });
  }

  removeSecondaryResponsibility(code: string): void {
    this.onResponsibilityToggle(code, false);
  }

  /** True cuando el toggle de "agente de retención" está encendido. */
  isWithholdingAgentChecked(): boolean {
    return this.form.controls.is_withholding_agent.value;
  }

  onWithholdingAgentToggle(enabled: boolean): void {
    this.form.controls.is_withholding_agent.setValue(enabled);
  }

  /** True cuando el toggle de "autorretenedor" está encendido. */
  isSelfWithholderChecked(): boolean {
    return this.form.controls.is_self_withholder.value;
  }

  onSelfWithholderToggle(enabled: boolean): void {
    this.form.controls.is_self_withholder.setValue(enabled);
  }

  /** Tooltip de efectos cuando el catálogo los expone (cadena vacía = nada). */
  entryTooltip(entry: FiscalResponsibilityCatalogEntry): string {
    if (!entry.effects?.length) return '';
    return `Activa: ${entry.effects.join(' • ')}`;
  }

  /** Descripción legible para la responsabilidad; vacío = no mostramos nada. */
  entryDescription(entry: FiscalResponsibilityCatalogEntry): string {
    return entry.description ?? '';
  }

  // ── Internal ──────────────────────────────────────────────
  /**
   * Adjusts the number/DV validators for the chosen document type. Only NIT
   * carries a verification digit; passports / foreign IDs may be alphanumeric.
   */
  private applyDocumentTypeRules(type: NitType): void {
    const num = this.form.controls.nit;
    const dv = this.form.controls.nit_dv;

    num.setValidators(
      ALPHANUMERIC_DOCUMENT_TYPES.has(type)
        ? [Validators.required]
        : [Validators.required, Validators.pattern(/^\d+$/)],
    );
    num.updateValueAndValidity({ emitEvent: false });

    if (DV_DOCUMENT_TYPES.has(type)) {
      dv.setValidators([Validators.required, Validators.pattern(/^\d$/)]);
    } else {
      dv.clearValidators();
      dv.setValue('', { emitEvent: false });
      this.dvHint.set('');
    }
    dv.updateValueAndValidity({ emitEvent: false });
  }

  /**
   * Mantiene `vat_periodicity` en el set conocido por el backend
   * (`bimonthly | four_monthly`; el «mensual» heredado ya no es válido). Lo que no esté en el set se
   * serializa como '' para que el backend lo descarte silenciosamente.
   */
  private normalizeVatPeriodicity(
    value: FiscalVatPeriodicity | '' | null | undefined,
  ): FiscalVatPeriodicity | '' {
    return VALID_VAT_PERIODICITIES.includes(value as FiscalVatPeriodicity)
      ? (value as FiscalVatPeriodicity)
      : '';
  }

  private ensureDepartments(): Promise<void> {
    if (!this.departmentsPromise) {
      this.departmentsPromise = this.loadDepartments();
    }
    return this.departmentsPromise;
  }

  private async loadDepartments(): Promise<void> {
    this.loadingDepartments.set(true);
    try {
      const list = await this.countryService.getDepartments();
      this.departments.set(
        [...list].sort((a, b) => a.name.localeCompare(b.name)),
      );
    } finally {
      this.loadingDepartments.set(false);
    }
  }

  private async loadCities(departmentName: string): Promise<void> {
    const dept = this.departments().find((d) => d.name === departmentName);
    if (!dept) {
      this.cities.set([]);
      return;
    }
    this.loadingCities.set(true);
    try {
      const list = await this.countryService.getCitiesByDepartment(dept.id);
      this.cities.set([...list].sort((a, b) => a.name.localeCompare(b.name)));
    } finally {
      this.loadingCities.set(false);
    }
  }

  /**
   * The CIIU field only hands its control to `app-input` while it is too long,
   * so it shows that error (red border + message) without painting the green
   * «valid» state the sibling fields of this form never show.
   */
  ciiuTooLong(): boolean {
    return this.form.controls.ciiu.hasError('maxlength');
  }

  /** Sectioned mode only: both CIIU present and different. */
  private ciiuConflictOf(
    rut?: string | null,
    ica?: string | null,
  ): { rut: string; ica: string } | null {
    const rutCiiu = rut?.trim() || '';
    const icaCiiu = ica?.trim() || '';
    return this.sectioned() && rutCiiu && icaCiiu && rutCiiu !== icaCiiu
      ? { rut: rutCiiu, ica: icaCiiu }
      : null;
  }

  /** Only sectioned mode limits `ciiu`: there it is also saved as `ciiu_code`. */
  private syncCiiuValidators(): void {
    const control = this.form.controls.ciiu;
    control.setValidators(
      this.sectioned()
        ? [Validators.maxLength(LegalDataFormComponent.CIIU_CODE_MAX_LENGTH)]
        : null,
    );
    control.updateValueAndValidity({ emitEvent: false });
  }

  private emitCurrent(): void {
    this.currentNit.set(this.form.controls.nit.value);
    const isValid = this.form.valid;
    this.valid.set(isValid);
    this.validityChange.emit(isValid);
    this.valueChange.emit(this.getValue());
  }
}
