import {
  Component,
  ChangeDetectionStrategy,
  DestroyRef,
  inject,
  input,
  output,
  effect,
  signal,
  computed,
  untracked,
  viewChild,
} from '@angular/core';
import {
  toSignal,
  toObservable,
  takeUntilDestroyed,
} from '@angular/core/rxjs-interop';
import {
  FormBuilder,
  FormGroup,
  Validators,
  type AbstractControl,
  type ValidationErrors,
  ReactiveFormsModule,
  TouchedChangeEvent,
} from '@angular/forms';
import {
  ModalComponent,
  ButtonComponent,
  InputComponent,
  SelectorComponent,
  ToggleComponent,
  AddressFormFieldsComponent,
  IconComponent,
  AlertBannerComponent,
  SettingToggleComponent,
  type AddressPayload,
} from '../../../../../../shared/components';
import {
  MARKETING_CONSENT_COPY,
  MARKETING_CONSENT_DEFAULT,
} from '../../../../../../shared/constants/marketing-consent.constants';
import {
  DOCUMENT_TYPES,
  findDocumentType,
  DocumentTypeOption,
} from '../../../../../../shared/constants/document-types';
import { TAX_REGIMES } from '../../../../../../shared/constants/tax-regime.constants';
import {
  FISCAL_RESPONSIBILITIES,
  FISCAL_RESPONSIBILITY_LABELS,
  FiscalResponsibility,
} from '../../../../../../shared/constants/fiscal-responsibilities.constants';
import { nitDvGroupValidator } from '../../../../../../shared/utils/nit.util';
import {
  normalizeWhatsappUsername,
  WHATSAPP_USERNAME_MESSAGE,
  whatsappUsernameValidator,
} from '../../../../../../shared/utils/whatsapp-username.util';
import {
  VexiFillFormResult,
  vexiCollectValidationErrors,
} from '../../../../../../core/services/vexi-ui-host.registry';
import { Customer, CreateCustomerRequest } from '../../models/customer.model';
import {
  CustomersService,
  type CustomerAddressPayload,
  type PendingCustomerAddressEdit,
} from '../../services/customers.service';
export type { PendingCustomerAddressEdit } from '../../services/customers.service';
import { ToastService } from '../../../../../../shared/components/toast/toast.service';
import { Observable, of } from 'rxjs';
import { finalize, switchMap } from 'rxjs/operators';
import { PriceTierCacheService } from '../../../price-tiers/services';
import { electronicInvoiceWarning } from '../../../pos/utils/customer-document-requirement.util';
import {
  customerPriceTierOptions,
  toCustomerPriceTierId,
} from '../../../price-tiers/utils/price-tier-rule.util';

/**
 * Validador NIT ↔ DV atado a los nombres de control de ESTE formulario. El
 * espejo backend es `@NitDvMatches()` en `CreateCustomerDto`, que rechaza con
 * 400 cualquier par incoherente — incluidos clientes ya guardados con un DV
 * inconsistente de antes de que esa validación existiera.
 */
const CUSTOMER_NIT_DV_VALIDATOR = nitDvGroupValidator(
  'document_number',
  'verification_digit',
);

/** Como `Validators.required`, pero solo espacios cuenta como vacío (QUI-1336). */
function requiredText(control: AbstractControl): ValidationErrors | null {
  return String(control.value ?? '').trim() ? null : { required: true };
}

/**
 * Controles que viven en «Más datos» (modo completo). Si alguno queda
 * inválido y tocado, la sección se despliega sola: un error plegado es un
 * error que nadie encuentra (mismo criterio que Nueva factura).
 */
const MORE_DATA_FIELDS = [
  'phone',
  'whatsapp_username',
  'tax_regime',
  'fiscal_responsibilities',
  'ciiu_code',
  'is_withholding_agent',
] as const;

/** Field names `ui_fill_form` understands on this form (G1). */
export const CUSTOMER_MODAL_FILLABLE_FIELDS = [
  'email',
  'first_name',
  'last_name',
  'legal_name',
  'phone',
  'whatsapp_username',
  'document_type',
  'document_number',
  'document',
  'verification_digit',
  'ciiu_code',
  'tax_regime',
  'person_type',
] as const;

// Re-export del traductor centralizado para compatibilidad con consumidores
// que importaban `translateCustomerError` desde este archivo.
export { translateCustomerError } from '../../utils/customer-error.translator';

/**
 * Dirección de envío tal como la devuelve el backend (tabla `addresses`).
 * El modelo `Customer` del frontend no incluye `addresses`, pero el servicio
 * backend (`customers.service.ts#findOne`) las retorna con `type='shipping'`.
 */
interface CustomerAddress {
  id: number;
  address_line1: string | null;
  address_line2: string | null;
  city: string | null;
  state_province: string | null;
  country_code: string | null;
  postal_code: string | null;
  phone_number: string | null;
  latitude: number | null;
  longitude: number | null;
  /** Código DANE del municipio; NULL en toda dirección anterior a su captura. */
  municipality_code?: string | null;
  type?: string;
  is_primary?: boolean;
}

function normalizeAddressText(value: string | null | undefined): string {
  return (value ?? '').trim();
}

function normalizeAddressCountry(value: string | null | undefined): string {
  return (value ?? '').trim().toUpperCase();
}

function normalizeAddressCoord(
  lat: number | null | undefined,
  lng: number | null | undefined,
): { lat: number; lng: number } | null {
  if (
    lat == null ||
    lng == null ||
    !Number.isFinite(lat) ||
    !Number.isFinite(lng) ||
    lat < -90 ||
    lat > 90 ||
    lng < -180 ||
    lng > 180
  ) {
    return null;
  }
  return { lat, lng };
}

function areAddressCoordsEqual(
  a: AddressPayload | null,
  b: AddressPayload | null,
): boolean {
  const ca = a ? normalizeAddressCoord(a.latitude, a.longitude) : null;
  const cb = b ? normalizeAddressCoord(b.latitude, b.longitude) : null;
  if (ca === null && cb === null) return true;
  if (ca === null || cb === null) return false;
  return Math.abs(ca.lat - cb.lat) < 1e-6 && Math.abs(ca.lng - cb.lng) < 1e-6;
}

function areAddressPayloadsEqual(
  initial: AddressPayload,
  current: AddressPayload,
): boolean {
  if (
    normalizeAddressText(initial.address_line1) !==
    normalizeAddressText(current.address_line1)
  ) {
    return false;
  }
  if (
    normalizeAddressText(initial.address_line2) !==
    normalizeAddressText(current.address_line2)
  ) {
    return false;
  }
  if (
    normalizeAddressText(initial.city) !== normalizeAddressText(current.city)
  ) {
    return false;
  }
  if (
    normalizeAddressText(initial.state_province) !==
    normalizeAddressText(current.state_province)
  ) {
    return false;
  }
  const initialCountry = normalizeAddressCountry(initial.country_code) || 'CO';
  const currentCountry = normalizeAddressCountry(current.country_code) || 'CO';
  if (initialCountry !== currentCountry) {
    return false;
  }
  if (
    normalizeAddressText(initial.postal_code) !==
    normalizeAddressText(current.postal_code)
  ) {
    return false;
  }
  if (
    normalizeAddressText(initial.municipality_code) !==
    normalizeAddressText(current.municipality_code)
  ) {
    return false;
  }
  return areAddressCoordsEqual(initial, current);
}

@Component({
  selector: 'app-customer-modal',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    ReactiveFormsModule,
    ModalComponent,
    ButtonComponent,
    InputComponent,
    SelectorComponent,
    ToggleComponent,
    AddressFormFieldsComponent,
    IconComponent,
    AlertBannerComponent,
    SettingToggleComponent,
  ],
  template: `
    <app-modal
      [isOpen]="isOpen()"
      (isOpenChange)="isOpenChange.emit($event)"
      (cancel)="onCancel()"
      [size]="mode() === 'advanced' ? 'lg' : 'md'"
      [title]="modalTitle()"
      [subtitle]="modalSubtitle()"
    >
      <form [formGroup]="form" class="space-y-4">
        <!-- ============================================================ -->
        <!-- QUICK MODE: solo datos básicos del cliente                    -->
        <!-- ============================================================ -->
        @if (mode() === 'quick') {
          <!-- Tipo persona + Nombres/Apellidos o Razón social -->
          <app-selector
            formControlName="person_type"
            label="Tipo de persona"
            placeholder="Selecciona un tipo"
            [options]="personTypeOptions"
          ></app-selector>

          @if (person_type() !== 'JURIDICA') {
            <div class="grid grid-cols-1 md:grid-cols-2 gap-4">
              <app-input
                formControlName="first_name"
                label="Nombre"
                placeholder="Ej. María"
                [required]="true"
                [error]="getFieldError('first_name')"
                (blur)="onFieldBlur('first_name')"
                customWrapperClass="mt-0"
              ></app-input>

              <app-input
                formControlName="last_name"
                label="Apellido"
                placeholder="Ej. Rodríguez"
                [required]="!nameOnlyRequired()"
                [error]="getFieldError('last_name')"
                (blur)="onFieldBlur('last_name')"
                customWrapperClass="mt-0"
              ></app-input>
            </div>
          } @else {
            <app-input
              formControlName="legal_name"
              label="Razón social"
              placeholder="Ej. Acme S.A.S"
              [required]="true"
              [error]="getFieldError('legal_name')"
              (blur)="onFieldBlur('legal_name')"
              customWrapperClass="mt-0"
            ></app-input>
          }

          <!-- Email + Teléfono en 2 cols -->
          <div class="grid grid-cols-1 md:grid-cols-2 gap-4">
            <app-input
              formControlName="email"
              label="Correo electrónico"
              placeholder="cliente@ejemplo.com"
              type="email"
              [required]="keepsSavedEmail()"
              [error]="getFieldError('email')"
              (blur)="onFieldBlur('email')"
              customWrapperClass="mt-0"
            ></app-input>

            <app-input
              formControlName="phone"
              label="Teléfono"
              type="tel"
              placeholder="+57 300 000 0000"
              [required]="!hasWhatsappUsername() && !nameOnlyRequired()"
              [error]="getFieldError('phone')"
              (blur)="onFieldBlur('phone')"
              customWrapperClass="mt-0"
            ></app-input>

            <app-input
              class="md:col-span-2"
              formControlName="whatsapp_username"
              label="Usuario de WhatsApp"
              type="text"
              placeholder="@usuario"
              [helperText]="nameOnlyRequired() ? 'Opcional.' : 'Opcional. Si lo tienes, puedes guardar al cliente sin teléfono.'"
              [error]="getFieldError('whatsapp_username')"
              (blur)="onFieldBlur('whatsapp_username')"
              customWrapperClass="mt-0"
              data-testid="customer-whatsapp-username"
            ></app-input>
          </div>

          <!-- Info check place: activa creación completa DIAN -->
          <label class="flex items-start gap-3 p-4 mt-2 rounded-lg border border-[var(--color-border)] bg-[var(--color-bg-secondary)] cursor-pointer hover:border-[var(--color-primary)] transition-colors">
            <input
              type="checkbox"
              class="mt-1"
              [checked]="needsInvoicing()"
              (change)="onInvoicingToggle($event)"
            />
            <div class="flex-1">
              <div class="flex items-center gap-2">
                <app-icon name="info" [size]="16"></app-icon>
                <h4 class="text-sm font-semibold text-[var(--color-text-primary)]">
                  ¿Este cliente va a facturar electrónicamente?
                </h4>
              </div>
              <p class="text-xs text-[var(--color-text-secondary)] mt-1 leading-relaxed">
                Activa esta opción para capturar la información DIAN completa:
                dígito de verificación (NIT y CC), régimen tributario,
                responsabilidades fiscales del RUT, código CIIU y dirección.
              </p>
            </div>
          </label>
        }

        @if (showPriceTier() && priceTierOptions().length > 1) {
          <div class="mt-3">
            <app-selector
              formControlName="price_tier_id"
              label="Tarifa preferencial"
              [options]="priceTierOptions()"
              helpText="Al venderle, el POS y el detalle de la orden preguntan si aplicarla."
            ></app-selector>
          </div>
        }

        <!-- ============================================================ -->
        <!-- ADVANCED MODE («Configuración completa»)                       -->
        <!-- Arriba: lo que la DIAN exige para facturar (siempre visible).   -->
        <!-- Abajo: «Más datos» plegado (teléfono, régimen, RUT, CIIU...).   -->
        <!-- ============================================================ -->
        @if (mode() === 'advanced') {
          <!-- Link para volver al modo rápido -->
          <button
            type="button"
            class="flex items-center gap-1 text-xs text-[var(--color-text-secondary)] hover:text-[var(--color-text-primary)] transition-colors"
            (click)="switchToQuick()"
          >
            <app-icon name="arrow-left" [size]="14"></app-icon>
            Volver al modo rápido
          </button>

          <!-- Bloque obligatorio: datos para facturar -->
          <section class="space-y-4" aria-labelledby="customer-modal-billing-title">
            <div>
              <h3
                id="customer-modal-billing-title"
                class="text-sm font-semibold text-[var(--color-text-primary)]"
              >
                Datos para facturar
              </h3>
              <p class="mt-0.5 text-xs text-[var(--color-text-secondary)]">
                Lo que la DIAN exige para facturarle electrónicamente.
              </p>
            </div>

            <div class="grid grid-cols-1 md:grid-cols-2 gap-4">
              <app-selector
                formControlName="person_type"
                label="Tipo de persona"
                placeholder="Selecciona un tipo"
                [options]="personTypeOptions"
              ></app-selector>

              <app-input
                formControlName="email"
                label="Correo electrónico"
                placeholder="cliente@ejemplo.com"
                type="email"
                [required]="!nameOnlyRequired() || keepsSavedEmail()"
                [error]="getFieldError('email')"
                (blur)="onFieldBlur('email')"
                customWrapperClass="mt-0"
              ></app-input>

              @if (person_type() !== 'JURIDICA') {
                <app-input
                  formControlName="first_name"
                  label="Nombre"
                  placeholder="Ej. María"
                  [required]="true"
                  [error]="getFieldError('first_name')"
                  (blur)="onFieldBlur('first_name')"
                  customWrapperClass="mt-0"
                ></app-input>

                <app-input
                  formControlName="last_name"
                  label="Apellido"
                  placeholder="Ej. Rodríguez"
                  [required]="!nameOnlyRequired()"
                  [error]="getFieldError('last_name')"
                  (blur)="onFieldBlur('last_name')"
                  customWrapperClass="mt-0"
                ></app-input>
              } @else {
                <div class="md:col-span-2">
                  <app-input
                    formControlName="legal_name"
                    label="Razón social"
                    placeholder="Ej. Acme S.A.S"
                    [required]="true"
                    [error]="getFieldError('legal_name')"
                    (blur)="onFieldBlur('legal_name')"
                    customWrapperClass="mt-0"
                  ></app-input>
                </div>
              }

              <div
                class="md:col-span-2 grid grid-cols-1 gap-4"
                [class.sm:grid-cols-3]="document_type() === 'NIT'"
                [class.sm:grid-cols-2]="document_type() !== 'NIT'"
              >
                <app-selector
                  formControlName="document_type"
                  label="Tipo de documento"
                  [required]="!nameOnlyRequired()"
                  placeholder="Tipo"
                  [errorText]="getFieldError('document_type')"
                  [options]="documentTypeOptions"
                ></app-selector>

                <app-input
                  formControlName="document_number"
                  label="Número de documento"
                  [required]="!nameOnlyRequired()"
                  [placeholder]="documentNumberPlaceholder()"
                  [error]="getFieldError('document_number')"
                  (blur)="onFieldBlur('document_number')"
                  customWrapperClass="mt-0"
                ></app-input>

                @if (document_type() === 'NIT') {
                  <app-input
                    formControlName="verification_digit"
                    label="DV"
                    placeholder="3"
                    type="text"
                    [maxlength]="1"
                    [error]="getFieldError('verification_digit') || getGroupNitDvError()"
                    (blur)="onFieldBlur('verification_digit')"
                    customWrapperClass="mt-0"
                  ></app-input>
                }
              </div>
            </div>

            @if (person_type() === 'JURIDICA' && !legalPersonDocumentTypeWarning()) {
              <!-- QUI-1266 — el tipo queda bloqueado en NIT: decir por qué y cómo cambiarlo. -->
              <p class="text-xs text-[var(--color-text-secondary)]" data-testid="legal-person-nit-hint">
                Una persona jurídica solo puede usar NIT. Para elegir otro tipo de
                documento, cambia «Tipo de persona» a Persona natural.
              </p>
            }
            @if (legalPersonDocumentTypeWarning()) {
              <!--
                P2 — el candado JURIDICA→NIT normalmente fuerza y bloquea
                este campo, pero esta ficha ya existía como JURIDICA con un
                tipo de documento distinto de NIT (dato guardado antes de
                esa regla, o corregido a mano). Se respeta lo guardado en
                vez de reescribirlo en silencio: el campo queda editable y
                el backend rechazará el guardado si la combinación sigue
                siendo incoherente.
              -->
              <app-alert-banner
                variant="warning"
                icon="alert-triangle"
                tone="token"
                heading="Persona jurídica debe usar NIT"
              >
                Esta ficha es persona jurídica pero su tipo de documento no
                es NIT. Corrige el tipo de documento antes de guardar; de lo
                contrario el guardado será rechazado.
              </app-alert-banner>
            }

            @if (invoiceWarning(); as warning) {
              <!-- QUI-1320 — no bloquea: con datos incompletos la venta sale a CF. -->
              <app-alert-banner
                variant="warning"
                icon="alert-triangle"
                tone="token"
                heading="Datos para factura electrónica"
                data-testid="customer-modal-invoice-warning"
              >
                {{ warning }}
              </app-alert-banner>
            }

            <!--
              Dirección fiscal + municipio DIAN: obligatoria en modo completo
              (sin municipio la emisión cae en CITY_CODE_REQUIRED), salvo con
              nameOnlyRequired, donde es opcional. Siempre
              renderizada aquí; en compacto oculta línea 2, país, postal y el
              mapa hasta que el geocode resuelva.
            -->
            <div class="space-y-2">
              <div class="flex items-center justify-between gap-2">
                <h4 class="text-xs font-semibold text-[var(--color-text-secondary)]">
                  Dirección fiscal{{ nameOnlyRequired() ? ' (recomendada)' : ' *' }}
                </h4>
                <!-- El departamento elegido no se puede quitar desde su lista. -->
                @if (canClearAddress()) {
                  <button
                    type="button"
                    class="text-xs font-semibold text-[var(--color-text-secondary)] hover:text-text-primary"
                    data-testid="customer-modal-clear-address"
                    (click)="clearAddress()"
                  >
                    Vaciar dirección
                  </button>
                }
              </div>
              <app-address-form-fields
                [initialAddress]="existingAddress()"
                [compact]="true"
                [showPhone]="false"
                [showErrors]="addressShowErrors()"
                [optional]="nameOnlyRequired() && !addressStarted()"
                (addressChange)="onAddressChange($event)"
                (validChange)="onAddressValid($event)"
                (locatingChange)="addressLocating.set($event)"
              ></app-address-form-fields>
            </div>
          </section>

          <!-- Más datos: opcionales con default en backend/emisión. -->
          <div class="mt-3 border-t border-border pt-2">
            <button
              type="button"
              class="inline-flex items-center gap-1 text-xs font-semibold text-[var(--color-text-secondary)] hover:text-text-primary"
              [attr.aria-expanded]="showMoreData()"
              aria-controls="customer-modal-more-data"
              (click)="moreDataOpen.set(!showMoreData())"
            >
              <app-icon
                [name]="showMoreData() ? 'chevron-up' : 'chevron-down'"
                [size]="14"
              ></app-icon>
              Más datos
              <span class="font-normal">
                (teléfono, usuario de WhatsApp, régimen, responsabilidades, CIIU y retención)
              </span>
            </button>

            <!-- hidden y no un bloque condicional: plegar no destruye controles. -->
            <div
              id="customer-modal-more-data"
              class="mt-3 space-y-4"
              [hidden]="!showMoreData()"
            >
              <div class="grid grid-cols-1 md:grid-cols-2 gap-4">
                <app-input
                  formControlName="phone"
                  label="Teléfono"
                  type="tel"
                  placeholder="+57 300 000 0000"
                  [error]="getFieldError('phone')"
                  (blur)="onFieldBlur('phone')"
                  customWrapperClass="mt-0"
                ></app-input>

                <app-input
                  formControlName="whatsapp_username"
                  label="Usuario de WhatsApp"
                  type="text"
                  placeholder="@usuario"
                  [error]="getFieldError('whatsapp_username')"
                  (blur)="onFieldBlur('whatsapp_username')"
                  customWrapperClass="mt-0"
                ></app-input>

                <app-selector
                  formControlName="tax_regime"
                  label="Régimen tributario"
                  placeholder="Sin declarar"
                  [options]="taxRegimeOptions"
                ></app-selector>

                <app-input
                  formControlName="ciiu_code"
                  label="Código CIIU"
                  placeholder="4711"
                  type="text"
                  [maxlength]="10"
                  hint="4 dígitos"
                  [error]="getFieldError('ciiu_code')"
                  (blur)="onFieldBlur('ciiu_code')"
                  customWrapperClass="mt-0"
                ></app-input>

                <div class="flex items-center md:pt-6">
                  <app-toggle
                    formControlName="is_withholding_agent"
                    label="¿Es agente retenedor?"
                  ></app-toggle>
                </div>
              </div>

              <div class="space-y-2">
                <div>
                  <h4 class="text-xs font-semibold text-[var(--color-text-secondary)]">
                    Responsabilidades fiscales
                  </h4>
                  <p class="text-xs text-[var(--color-text-secondary)]">
                    Una o más del RUT. Si no las conoces, se usa el valor por defecto.
                  </p>
                </div>
                <div class="grid grid-cols-1 md:grid-cols-2 gap-1.5">
                  @for (resp of FISCAL_RESPONSIBILITIES; track resp) {
                    <label class="flex items-start gap-2 px-2 py-1.5 rounded border border-[var(--color-border)] cursor-pointer hover:bg-[var(--color-bg-secondary)]">
                      <input
                        type="checkbox"
                        class="mt-0.5"
                        [checked]="fiscalResponsibilitiesValue().includes(resp)"
                        (change)="toggleFiscalResponsibility(resp)"
                      />
                      <span class="text-xs text-[var(--color-text-primary)] leading-tight">{{ FISCAL_RESPONSIBILITY_LABELS[resp] }}</span>
                    </label>
                  }
                </div>
                @if (getFieldError('fiscal_responsibilities')) {
                  <p class="text-xs text-[var(--color-error)] mt-1">
                    {{ getFieldError('fiscal_responsibilities') }}
                  </p>
                }
              </div>
            </div>
          </div>
        }

        <!-- Permisos de comunicación (QUI-1217): modo rápido y completo. -->
        <div class="space-y-2">
          <h4 class="text-xs font-semibold text-[var(--color-text-secondary)]">
            Permisos
          </h4>
          <app-setting-toggle
            formControlName="contact_consent"
            [label]="consentCopy.contact.label"
            [description]="consentCopy.contact.staffDescription"
          ></app-setting-toggle>
          <app-setting-toggle
            formControlName="smart_ads_consent"
            [label]="consentCopy.smartAds.label"
            [description]="consentCopy.smartAds.staffDescription"
          ></app-setting-toggle>
        </div>
      </form>

      <!--
        Footer. En modo completo el botón no se deshabilita por faltantes: el
        intento de guardar es lo que pinta en rojo lo que falta (incluida la
        dirección) y despliega «Más datos» si el error vive ahí.
      -->
      <div slot="footer" class="flex justify-end gap-3">
        <app-button variant="ghost" (clicked)="onCancel()">Cancelar</app-button>
        <app-button
          variant="primary"
          [disabled]="(mode() === 'quick' && quickFormInvalid()) || loading()"
          [loading]="loading()"
          (clicked)="onSubmit()"
        >
          {{ submitLabel() }}
        </app-button>
      </div>
    </app-modal>
  `,
})
export class CustomerModalComponent {
  private fb = inject(FormBuilder);
  readonly consentCopy = MARKETING_CONSENT_COPY;
  private customersService = inject(CustomersService);
  private toast = inject(ToastService);
  private destroyRef = inject(DestroyRef);

  readonly isOpen = input(false);
  /**
   * Muestra la "Tarifa preferencial". Solo la ficha de clientes la activa: los
   * demás usos del modal envían el payload a endpoints (p. ej. `resolve`) que
   * no aceptan el campo.
   */
  readonly showPriceTier = input(false);
  private priceTierCache = inject(PriceTierCacheService);

  /** Tarifas activas, pedidas solo cuando el selector se muestra. */
  private readonly activeTiers = toSignal(
    toObservable(this.showPriceTier).pipe(
      switchMap((show) => (show ? this.priceTierCache.getActiveTiers() : of([]))),
    ),
    { initialValue: [] },
  );
  readonly priceTierOptions = computed(() =>
    customerPriceTierOptions(
      this.activeTiers(),
      this.customer()?.price_tier_id ?? null,
    ),
  );
  readonly customer = input<Customer | null>(null);
  /**
   * QUI-1320 — POS, detalle de la orden y, desde QUI-1336, todo el módulo
   * Clientes (alta, edición y Bandeja): solo el nombre (o la razón social)
   * es obligatorio, también en «Configuración completa»; correo, apellido,
   * teléfono, documento y dirección son recomendados (se validan si se
   * escriben) y un aviso explica que sin ellos la factura sale a Consumidor
   * final. Por defecto `false`: membresías, mesas y facturas conservan sus
   * reglas.
   */
  readonly nameOnlyRequired = input(false);
  /**
   * QUI-1336 — un correo ya guardado se cambia, no se vacía: el backend toma
   * '' como «sin cambio» y se diría «actualizado» sin haberlo quitado (misma
   * regla que la edición rápida del POS).
   */
  protected readonly keepsSavedEmail = computed(
    () => this.nameOnlyRequired() && !!this.customer()?.email?.trim(),
  );
  /**
   * Prellenado para el modo alta (ej. identidad RUES, documento digitado).
   * Sólo se aplica al abrir con `customer === null`; nunca en edición.
   */
  readonly initialValues = input<Partial<CreateCustomerRequest> | null>(null);
  readonly loadingInput = input(false, { alias: 'loading' });
  /**
   * Cuando es `true`, en modo editar el modal NO persiste la dirección antes
   * de emitir `save`; emite `addressEdit` (o `null` si no cambió) para que el
   * padre guarde primero el cliente y después la dirección.
   */
  readonly deferAddressSave = input(false);
  private readonly internalLoading = signal(false);
  readonly loading = computed(() => this.loadingInput() || this.internalLoading());
  readonly isOpenChange = output<boolean>();
  readonly closed = output<void>();
  readonly save = output<CreateCustomerRequest>();

  /**
   * Emite la dirección capturada en crear-mode para que el consumidor padre
   * la persista vía `CustomersService.createCustomerAddress` tras crear el
   * cliente (el modal no conoce el nuevo `customer_id` hasta que el padre
   * recibe la respuesta de `createCustomer`).
   */
  readonly addressData = output<AddressPayload>();

  /**
   * En modo editar con `deferAddressSave=true`, emite el cambio de dirección
   * pendiente justo antes de `save` (`null` si la dirección no cambió).
   */
  readonly addressEdit = output<PendingCustomerAddressEdit | null>();

  private readonly addressFormRef = viewChild(AddressFormFieldsComponent);

  /** Última dirección emitida por el formulario hijo. */
  readonly addressPayload = signal<AddressPayload | null>(null);
  /** Validez del formulario hijo. */
  readonly addressValid = signal(false);
  /** El formulario hijo aún busca en el mapa la dirección recién escrita. */
  readonly addressLocating = signal(false);
  /**
   * Si la dirección estaba tocada al pasar a modo rápido, donde el formulario
   * hijo deja de existir; `null` si nunca se pasó.
   */
  private addressTouchedOnQuick: boolean | null = null;
  /**
   * `true` tras el primer intento de guardar. Junto con el prefill enciende
   * `showErrors` en la dirección para que los obligatorios vacíos salgan en
   * rojo sin esperar a que el operador toque cada campo.
   */
  readonly submitAttempted = signal(false);
  /** Apertura manual de «Más datos» (modo completo). */
  readonly moreDataOpen = signal(false);
  /** ID de la dirección existente (editar-mode); null si no hay. */
  readonly existingAddressId = signal<number | null>(null);
  /** Dirección existente mapeada a AddressPayload para prefill el hijo. */
  readonly existingAddress = computed<AddressPayload | null>(() => {
    const c = this.customer() as (Customer & { addresses?: CustomerAddress[] }) | null;
    if (!c?.addresses?.length) return null;
    const addr =
      c.addresses.find((a) => a.type === 'shipping' && a.is_primary) ??
      c.addresses[0];
    if (!addr) return null;
    // latitude/longitude vienen como Decimal (string|number) desde el backend;
    // normalizamos a number para el form del hijo.
    const lat = addr.latitude != null ? Number(addr.latitude) : null;
    const lng = addr.longitude != null ? Number(addr.longitude) : null;
    return {
      address_line1: addr.address_line1 ?? null,
      address_line2: addr.address_line2 ?? null,
      city: addr.city ?? null,
      state_province: addr.state_province ?? null,
      country_code: addr.country_code ?? null,
      postal_code: addr.postal_code ?? null,
      phone_number: addr.phone_number ?? null,
      latitude: lat,
      longitude: lng,
      // Sin `?? null`: `undefined` (la ficha no trae el dato) no es «sin código».
      municipality_code: addr.municipality_code,
    };
  });

  form: FormGroup;

  /** Opciones (catalog -> SelectorOption shape: value/label). */
  readonly documentTypeOptions = DOCUMENT_TYPES.map((opt) => ({
    value: opt.code,
    label: opt.label,
  }));

  /** Acceso al catálogo completo si se necesita (placeholder, regex, etc). */
  readonly documentTypes: ReadonlyArray<DocumentTypeOption> = DOCUMENT_TYPES;

  /** Opciones de régimen tributario (clasificación fiscal del cliente, Anexo 19). */
  readonly taxRegimeOptions = TAX_REGIMES.map((opt) => ({
    value: opt.value,
    label: opt.label,
  }));

  /** Catálogo de responsabilidades fiscales (RUT). */
  readonly FISCAL_RESPONSIBILITIES = FISCAL_RESPONSIBILITIES;
  readonly FISCAL_RESPONSIBILITY_LABELS = FISCAL_RESPONSIBILITY_LABELS;

  /** Modo del modal: 'quick' (md) o 'advanced' (xl, 3-col DIAN). */
  readonly mode = signal<'quick' | 'advanced'>('quick');

  /** Toggle del info check place. */
  readonly needsInvoicing = signal(false);

  /** Bridge del FormControl `person_type` a signal. */
  readonly person_type = signal<string>('');
  readonly document_type = signal<string>('');
  /**
   * `true` cuando la ficha cargada es JURIDICA con un `document_type`
   * distinto de NIT (dato guardado antes del candado, o corregido a mano).
   * El candado JURIDICA→NIT normalmente fuerza el valor a NIT y bloquea el
   * campo; en este caso NO lo hace — ver el efecto que lo escribe, más
   * abajo — para no reescribir en silencio una ficha real. La plantilla usa
   * esta señal para mostrar la advertencia visible.
   */
  readonly legalPersonDocumentTypeWarning = signal(false);
  /** Bridge del FormControl `fiscal_responsibilities` (array) a signal. */
  readonly fiscalResponsibilitiesValue = signal<string[]>([]);

  /** Opciones de tipo de persona. */
  readonly personTypeOptions = [
    { value: 'NATURAL', label: 'Persona natural' },
    { value: 'JURIDICA', label: 'Persona jurídica' },
  ];

  /** Tipo de documento seleccionado (reactivo a cambios del FormControl). */
  readonly selectedDocumentType = signal<DocumentTypeOption | undefined>(undefined);

  /** Placeholder dinámico para el input de número de documento. */
  readonly documentNumberPlaceholder = computed(() => {
    const type = this.selectedDocumentType();
    return type?.placeholder ?? 'Selecciona primero el tipo';
  });

  /** Título del modal según modo crear/editar + nivel de detalle. */
  readonly isEditMode = computed(() => this.customer() !== null);
  readonly modalTitle = computed(() => {
    const base = this.isEditMode() ? 'Editar cliente' : 'Crear cliente';
    const suffix = this.mode() === 'advanced' ? ' — Configuración completa' : '';
    return base + suffix;
  });
  readonly modalSubtitle = computed(() =>
    this.mode() === 'advanced'
      ? 'Solo lo que la DIAN exige para facturar; el resto en «Más datos».'
      : 'Datos esenciales para crear el cliente',
  );
  readonly submitLabel = computed(() =>
    this.isEditMode() ? 'Guardar cambios' : 'Crear cliente',
  );

  /**
   * Bridge `form.statusChanges` a un signal para que `quickFormInvalid` pueda
   * re-evaluarse cuando cualquier control del form cambia de validez. Sin este
   * puente, el computed original cacheaba el resultado y nunca reflejaba el
   * cambio de `first_name/last_name/email/phone` porque esas propiedades no
   * son signals. Se inicializa en `INVALID` (cualquier form inicial cae en
   * este estado mientras el usuario no llene nada) y se actualiza vía
   * subscription a `form.statusChanges` en el constructor.
   */
  private readonly formStatus = signal<string>('INVALID');
  /**
   * `markAsTouched`/`markAllAsTouched` no emiten `statusChanges`: este tic
   * (alimentado por `form.events`) es la dependencia reactiva de «tocado».
   */
  private readonly touchedTick = signal(0);

  /**
   * El modal arranca con datos (edición, o alta con RUES/escáner). Con
   * prefill, los obligatorios vacíos se pintan en rojo desde el inicio.
   */
  readonly hasPrefill = computed(() => {
    if (this.customer() !== null) return true;
    const initial = this.initialValues();
    return !!initial && Object.values(initial).some(
      (v) => v !== null && v !== undefined && v !== '',
    );
  });

  /**
   * La persona empezó a escribir la dirección. En una nueva, borrar lo escrito
   * la deja otra vez vacía; una ya guardada no se quita desde aquí, así que
   * cualquier cambio cuenta.
   */
  readonly addressStarted = computed(() => {
    this.addressPayload(); // dependencia: el hijo la emite en cada cambio
    const form = this.addressFormRef()?.form;
    if (!form?.dirty) return false;
    if (this.existingAddressId() !== null) return true;
    return ['address_line1', 'state_province', 'city'].some(
      (field) => !!String(form.get(field)?.value ?? '').trim(),
    );
  });

  /** «Vaciar dirección»: solo para una dirección opcional, nueva y empezada. */
  protected readonly canClearAddress = computed(
    () =>
      this.nameOnlyRequired() &&
      this.existingAddressId() === null &&
      this.addressStarted(),
  );

  /**
   * `showErrors` del formulario de dirección (modo completo). Si es opcional,
   * solo cuando quedó a medias y se intentó guardar.
   */
  readonly addressShowErrors = computed(() =>
    this.nameOnlyRequired()
      ? this.submitAttempted() && this.addressStarted()
      : this.submitAttempted() || this.hasPrefill(),
  );

  /**
   * «Más datos» visible: abierto a mano, o con algún control propio inválido
   * y tocado (p. ej. tras un intento de guardar, que marca todo como tocado).
   */
  readonly showMoreData = computed<boolean>(() => {
    if (this.moreDataOpen()) return true;
    this.formStatus();
    this.touchedTick();
    return MORE_DATA_FIELDS.some((field) => {
      const control = this.form.controls[field];
      return !!control && control.invalid && control.touched;
    });
  });

  /** Foto del formulario (getRawValue) como señal: los computed no leen el form. */
  private readonly formValues = signal<Record<string, unknown>>({});

  /** QUI-1320 — aviso de factura electrónica en «Configuración completa». */
  readonly invoiceWarning = computed(() => {
    if (!this.nameOnlyRequired() || this.mode() !== 'advanced') return null;
    const v = this.formValues();
    const text = (key: string) => String(v[key] ?? '').trim();
    return electronicInvoiceWarning({
      personType: text('person_type'),
      firstName: text('first_name'),
      lastName: text('last_name'),
      legalName: text('legal_name'),
      documentType: text('document_type'),
      documentNumber: text('document_number'),
    });
  });

  /** QUI-1257: con usuario de WhatsApp el teléfono deja de ser obligatorio. */
  protected readonly hasWhatsappUsername = signal(false);

  /** En modo quick, sólo validamos los campos básicos (no fiscales avanzados). */
  quickFormInvalid(): boolean {
    this.formStatus(); // dependencia: re-evalúa en cada cambio de validez
    const emailCtrl = this.form.controls['email'];
    if (emailCtrl.invalid) return true;
    if (this.person_type() === 'JURIDICA') {
      if (this.form.controls['legal_name'].invalid) return true;
    } else {
      if (this.form.controls['first_name'].invalid) return true;
      if (this.form.controls['last_name'].invalid) return true;
    }
    if (this.form.controls['phone'].invalid) return true;
    if (this.form.controls['whatsapp_username'].invalid) return true;
    // Cubre "si hay número de documento, el tipo es obligatorio": el modo
    // rápido no muestra los campos de documento, pero un número puede llegar
    // arrastrado desde modo avanzado (botón "Volver al modo rápido").
    // Un control DISABLED nunca es `.invalid` (su status es DISABLED, no
    // INVALID), así que esto no bloquea el caso jurídica-NIT bloqueado.
    if (this.form.controls['document_type'].invalid) return true;
    return false;
  }

  constructor() {
    this.form = this.fb.group({
      email: ['', [Validators.email]],
      first_name: ['', [requiredText, Validators.minLength(2)]],
      last_name: ['', [Validators.required, Validators.minLength(2)]],
      legal_name: ['', [Validators.maxLength(255)]],
      phone: ['', [Validators.required, Validators.minLength(7)]],
      whatsapp_username: ['', [whatsappUsernameValidator]],
      // Sin default 'CC': un tipo de documento pre-marcado se enviaba aunque
      // el usuario nunca lo tocara (incidente Óptica Panorama SAS — NIT
      // facturado como cédula). El tipo se vuelve obligatorio sólo cuando hay
      // número (ver efecto más abajo), y en modo rápido se omite del payload
      // si no hay número (ver onSubmit).
      document_type: [''],
      document_number: [''],
      verification_digit: ['', [Validators.maxLength(1), Validators.pattern(/^\d?$/)]],
      ciiu_code: ['', [Validators.maxLength(10), Validators.pattern(/^\d{2,4}$/)]],
      tax_regime: [''],
      person_type: [''],
      is_withholding_agent: [false],
      fiscal_responsibilities: this.fb.control<string[]>([]),
      price_tier_id: this.fb.control<number | ''>(''),
      contact_consent: [MARKETING_CONSENT_DEFAULT],
      smart_ads_consent: [MARKETING_CONSENT_DEFAULT],
    });

    // Sin tracking: el valor también cambia dentro de los efectos que cargan
    // o limpian la ficha, y el modo no debe volver a dispararlos.
    this.form.controls['whatsapp_username'].valueChanges
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((value: unknown) =>
        untracked(() => {
          const has = normalizeWhatsappUsername(value) !== null;
          if (has === this.hasWhatsappUsername()) return;
          this.hasWhatsappUsername.set(has);
          this.applyPhoneValidators(this.mode());
        }),
      );

    // Bridge document_type valueChanges -> signal (Zoneless-safe reactive read).
    const documentTypeControl = this.form.controls['document_type'];
    const documentTypeValue = toSignal(documentTypeControl.valueChanges, {
      initialValue: documentTypeControl.value as string | null,
    });

    // Bridge person_type valueChanges -> signal (para swap jurídica/natural).
    const personTypeControl = this.form.controls['person_type'];
    const personTypeValue = toSignal(personTypeControl.valueChanges, {
      initialValue: personTypeControl.value as string | null,
    });

    // Bridge fiscal_responsibilities valueChanges -> signal.
    const fiscalRespControl = this.form.controls['fiscal_responsibilities'];
    const fiscalRespValue = toSignal(fiscalRespControl.valueChanges, {
      initialValue: (fiscalRespControl.value ?? []) as string[],
    });

    // Bridge document_number valueChanges -> signal (regla: si hay número,
    // el tipo de documento se vuelve obligatorio — ver efecto más abajo).
    const documentNumberControl = this.form.controls['document_number'];
    const documentNumberValue = toSignal(documentNumberControl.valueChanges, {
      initialValue: documentNumberControl.value as string | null,
    });

    // getRawValue: incluye los controles deshabilitados (tipo NIT bloqueado).
    this.formValues.set(this.form.getRawValue());
    this.form.valueChanges
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe(() => this.formValues.set(this.form.getRawValue()));

    // Bridge form.statusChanges -> signal (re-evalúa computed/methods cuando
    // cualquier control cambia de validez).
    this.form.statusChanges
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((status) => this.formStatus.set(status));
    this.form.events
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((event) => {
        if (event instanceof TouchedChangeEvent) {
          this.touchedTick.update((n) => n + 1);
        }
      });

    // Mantener `selectedDocumentType` sincronizado con el FormControl.
    effect(() => {
      const code = documentTypeValue();
      this.selectedDocumentType.set(findDocumentType(code));
      this.document_type.set(code ?? '');
      if (code !== 'NIT') {
        const dvCtrl = this.form.controls['verification_digit'];
        if (dvCtrl && dvCtrl.value) {
          dvCtrl.setValue('', { emitEvent: false });
        }
      } else {
        // NIT sugiere persona jurídica (regla dueño: la mayoría de NIT son
        // jurídicos), pero es una sugerencia, no un candado: si el usuario
        // la revierte a NATURAL explícitamente después, ese cambio no se
        // vuelve a pisar (este efecto sólo reacciona a document_type, no a
        // person_type).
        //
        // Se omite cuando este NIT es EXACTAMENTE el que trae la ficha
        // cargada (`customer()?.document_type`): eso es el `patchValue` de
        // datos ya guardados, no una elección en vivo del usuario, y no debe
        // re-etiquetar a jurídica a un NATURAL con NIT (autónomo/profesional
        // con RUT) que la ficha real ya tenía correctamente clasificado.
        //
        // Comparación DETERMINISTA contra el valor cargado — reemplaza el
        // flag `isPatchingFromCustomer` + `queueMicrotask` que dependía de
        // qué efecto Angular agendara primero para correr (P2: la ventana de
        // carrera podía cerrarse antes o después de que este efecto leyera
        // el flag).
        const isLoadedValue = this.customer()?.document_type === code;
        if (!isLoadedValue) {
          const personTypeCtrl = this.form.controls['person_type'];
          if (personTypeCtrl.value !== 'JURIDICA') {
            personTypeCtrl.setValue('JURIDICA');
          }
        }
      }
    });

    // Sincronizar signals derivados + candado jurídica -> NIT.
    effect(() => {
      const isJuridica = personTypeValue() === 'JURIDICA';
      this.person_type.set(personTypeValue() ?? '');
      this.applyPersonTypeValidators();

      // Persona jurídica en Colombia sólo tiene NIT (nunca CC): se fija y se
      // bloquea el selector. Natural sí puede conservar un NIT si el usuario
      // lo dejó así explícitamente (autónomos con RUT), así que sólo se
      // libera el candado, nunca se cambia el valor en ese sentido.
      const docTypeCtrl = this.form.controls['document_type'];
      const loadedCustomer = this.customer();
      // P2 — Óptica Panorama SAS al revés: una ficha JURIDICA vieja pudo
      // quedar guardada con CC (dato de antes de este candado, o corregido a
      // mano). Si el estado actual coincide EXACTO con lo que la ficha ya
      // traía guardado, no es una elección en vivo — es el patch de carga —
      // y forzar NIT aquí la reescribiría en silencio. Se respeta el dato,
      // se avisa, y el campo queda editable para que el usuario lo corrija
      // (el backend rechaza la combinación incoherente si se toca).
      const isLoadedInconsistentJuridica =
        isJuridica &&
        docTypeCtrl.value !== 'NIT' &&
        loadedCustomer?.person_type === 'JURIDICA' &&
        // Sin documento guardado no hay incoherencia que avisar (QUI-1336).
        !!loadedCustomer.document_type &&
        loadedCustomer.document_type === docTypeCtrl.value;

      this.legalPersonDocumentTypeWarning.set(isLoadedInconsistentJuridica);

      if (isJuridica) {
        if (isLoadedInconsistentJuridica) {
          if (docTypeCtrl.disabled) {
            docTypeCtrl.enable({ emitEvent: false });
          }
        } else {
          if (docTypeCtrl.value !== 'NIT') {
            docTypeCtrl.setValue('NIT');
          }
          if (docTypeCtrl.enabled) {
            docTypeCtrl.disable({ emitEvent: false });
          }
        }
      } else if (docTypeCtrl.disabled) {
        docTypeCtrl.enable({ emitEvent: false });
      }
    });

    effect(() => {
      this.fiscalResponsibilitiesValue.set(fiscalRespValue() ?? []);
    });

    // Validadores dinámicos del número de documento según el tipo elegido.
    effect(() => {
      const ctrl = this.form.controls['document_number'];
      const type = this.selectedDocumentType();
      // Modo completo: el número es obligatorio (la DIAN identifica al
      // adquiriente por tipo + número). En rápido sigue opcional.
      // QUI-1320 — con `nameOnlyRequired` el número nunca es obligatorio: el
      // tipo no se puede devolver a vacío, y un tipo sin número no viaja
      // (ver onSubmit). El formato se valida siempre que se escriba.
      const required = this.mode() === 'advanced' && !this.nameOnlyRequired();
      if (type) {
        ctrl.setValidators([
          ...(required ? [Validators.required] : []),
          Validators.pattern(type.regex),
          Validators.maxLength(type.maxLength),
        ]);
        if (ctrl.disabled) {
          ctrl.enable({ emitEvent: false });
        }
      } else {
        ctrl.clearValidators();
        if (!ctrl.disabled) {
          ctrl.disable({ emitEvent: false });
        }
      }
      ctrl.updateValueAndValidity({ emitEvent: false });
    });

    // Regla dueño: si hay número de documento, el tipo es obligatorio. Antes
    // el tipo llegaba precargado en 'CC' así que esto nunca se notaba; ahora
    // que no hay default, un número sin tipo debe bloquear el guardado en
    // vez de viajar al backend con `document_type` vacío/adivinado.
    effect(() => {
      // En modo completo el tipo es obligatorio siempre, haya número o no.
      const hasNumber = !!(documentNumberValue() ?? '').toString().trim();
      const docTypeCtrl = this.form.controls['document_type'];
      // QUI-1320 — con `nameOnlyRequired` el tipo sólo se exige con número.
      const required =
        hasNumber || (this.mode() === 'advanced' && !this.nameOnlyRequired());
      docTypeCtrl.setValidators(required ? [Validators.required] : []);
      docTypeCtrl.updateValueAndValidity({ emitEvent: false });
      this.formStatus.set(this.form.status);
    });

    // Group-level validator: solo aplica cuando document_type='NIT'.
    // Los nombres de control se pasan explícitos porque este formulario usa
    // `document_number`/`verification_digit`, no el `nit`/`nit_dv` de los
    // formularios fiscales; con los nombres por defecto el validador queda
    // como un no-op silencioso y el usuario sólo se entera por el 400 del
    // backend (`NitDvMatches`), sin saber qué campo corregir.
    effect(() => {
      const type = this.document_type();
      this.form.setValidators(type === 'NIT' ? [CUSTOMER_NIT_DV_VALIDATOR] : []);
      this.form.updateValueAndValidity({ emitEvent: false });
    });

    // Reemplaza ngOnChanges para customer y isOpen.
    effect(() => {
      const customer = this.customer();
      if (customer) {
        // La sugerencia NIT→JURIDICA y el candado JURIDICA→NIT se suprimen
        // para ESTE patch comparando de forma determinista contra
        // `this.customer()` dentro de cada efecto (ver el comentario en el
        // efecto de `documentTypeValue` y en el de `personTypeValue`) — no
        // hace falta un flag ni un `queueMicrotask` aquí.
        this.form.patchValue({
          email: customer.email,
          first_name: customer.first_name,
          last_name: customer.last_name,
          legal_name: customer.legal_name ?? null,
          phone: customer.phone,
          whatsapp_username: customer.whatsapp_username ?? '',
          document_type: customer.document_type,
          document_number: customer.document_number,
          verification_digit: customer.verification_digit ?? null,
          ciiu_code: customer.ciiu_code ?? null,
          // B1 — antes se usaba `?? ''`: el backend valida estos dos con
          // `@IsEnum` y '' no es un valor DIAN válido, así que cada edición
          // de un cliente sin régimen/tipo clasificado devolvía 400. `null`
          // sí es aceptado por `@IsOptional()` (y el DTO ahora normaliza ''
          // a null como defensa adicional).
          tax_regime: customer.tax_regime ?? null,
          person_type: customer.person_type ?? null,
          is_withholding_agent: customer.is_withholding_agent ?? false,
          fiscal_responsibilities: customer.fiscal_responsibilities ?? [],
          price_tier_id: customer.price_tier_id ?? '',
          contact_consent: customer.contact_consent ?? MARKETING_CONSENT_DEFAULT,
          smart_ads_consent:
            customer.smart_ads_consent ?? MARKETING_CONSENT_DEFAULT,
        });
        // patchValue no ensucia los controles: solo lo que la persona cambie
        // se enviará como respuesta explícita.
        this.form.controls['contact_consent'].markAsPristine();
        this.form.controls['smart_ads_consent'].markAsPristine();

        // Cargar la dirección de envío existente (si la hay) para el hijo.
        const c = customer as Customer & { addresses?: CustomerAddress[] };
        const addr =
          c.addresses?.find((a) => a.type === 'shipping' && a.is_primary) ??
          c.addresses?.[0] ??
          null;
        this.existingAddressId.set(addr?.id ?? null);
        // Resetear estado del hijo; se rellenará vía `initialAddress` + emit
        // cuando el hijo aplique el effect de prefill.
        this.addressPayload.set(null);
        this.addressValid.set(false);
        this.addressLocating.set(false);
        // Editar: arrancar en advanced para mostrar todos los campos DIAN.
        this.mode.set('advanced');
        this.needsInvoicing.set(true);
        // Sin tracking: estos helpers leen señales (modo, tipo de persona)
        // que no deben volver a disparar el patch de la ficha.
        untracked(() => {
          this.applyModeValidators('advanced');
          // Una ficha guardada sin correo (u otro obligatorio) se ve en rojo
          // apenas abre, no recién al pulsar Guardar.
          this.markRequiredInvalidAsTouched();
        });
      }
    });

    effect(() => {
      const isOpen = this.isOpen();
      if (isOpen) {
        // Cada apertura (crear o editar) arranca con «Más datos» plegado y
        // sin intento de envío previo.
        this.moreDataOpen.set(false);
        this.submitAttempted.set(false);
      }
      if (isOpen && !this.customer()) {
        // `reset()` sin argumento pone TODOS los controles en `null`, ignorando
        // el default `[false]` del FormBuilder. `is_withholding_agent` es un
        // Boolean no-nullable en backend, así que un `null` emitido rompe el
        // alta (500). Reseteamos preservando ese booleano; `document_type`
        // se deja en `null` a propósito — sin default, el usuario debe
        // elegirlo explícitamente si va a capturar un número de documento.
        this.form.reset({
          is_withholding_agent: false,
          fiscal_responsibilities: [],
          price_tier_id: '',
          contact_consent: MARKETING_CONSENT_DEFAULT,
          smart_ads_consent: MARKETING_CONSENT_DEFAULT,
        });
        // Prellenado opcional (sin tracking: cambiar `initialValues` con el
        // modal abierto no debe pisar lo que el operador ya digitó).
        const initial = untracked(() => this.initialValues());
        if (initial) {
          this.form.patchValue(initial);
        }
        // Reset de estado de dirección en alta.
        this.existingAddressId.set(null);
        this.addressPayload.set(null);
        this.addressValid.set(false);
        // Crear: arrancar en modo rápido.
        this.mode.set('quick');
        this.needsInvoicing.set(false);
        untracked(() => this.applyModeValidators('quick'));
      }
    });
  }

  /**
   * Toggle de validación required entre `first_name/last_name` y `legal_name`
   * según el `person_type` actual. Aplica el efecto de swap jurídica↔natural.
   */
  private applyPersonTypeValidators(): void {
    const isJuridica = this.person_type() === 'JURIDICA';
    const first = this.form.controls['first_name'];
    const last = this.form.controls['last_name'];
    const legal = this.form.controls['legal_name'];

    if (isJuridica) {
      first.clearValidators();
      last.clearValidators();
      first.setValue(null, { emitEvent: false });
      last.setValue(null, { emitEvent: false });
      legal.setValidators([requiredText, Validators.maxLength(255)]);
    } else {
      legal.clearValidators();
      legal.setValue(null, { emitEvent: false });
      first.setValidators([requiredText, Validators.minLength(2)]);
      // QUI-1320 — con `nameOnlyRequired` el apellido es recomendado.
      last.setValidators(
        untracked(() => this.nameOnlyRequired())
          ? [Validators.minLength(2)]
          : [Validators.required, Validators.minLength(2)],
      );
    }

    first.updateValueAndValidity({ emitEvent: false });
    last.updateValueAndValidity({ emitEvent: false });
    legal.updateValueAndValidity({ emitEvent: false });
  }

  /** Toggle handler para el multi-checkbox de responsabilidades fiscales. */
  toggleFiscalResponsibility(code: FiscalResponsibility): void {
    const current = this.fiscalResponsibilitiesValue();
    const next = current.includes(code)
      ? current.filter((c) => c !== code)
      : [...current, code];
    this.form.controls['fiscal_responsibilities'].setValue(next);
    this.form.controls['fiscal_responsibilities'].markAsTouched();
  }

  /** Mensaje de error a nivel de grupo (nitDvValidator). */
  getGroupNitDvError(): string {
    const errors = this.form.errors;
    if (!errors || !errors['nitDv']) return '';
    const expected = (errors['nitDv'] as { expected?: string | null })?.expected;
    return expected
      ? `El dígito de verificación no corresponde al NIT (debería ser ${expected})`
      : 'El dígito de verificación no corresponde al NIT';
  }

  onClose() {
    this.closed.emit();
  }

  onCancel() {
    this.closed.emit();
    this.isOpenChange.emit(false);
  }

  /**
   * Validadores que dependen del modo. Regla de Rafael: en «Configuración
   * completa» el correo es OBLIGATORIO en todos los contextos (Clientes, POS,
   * cambio de titular, membresías, mesas, Nueva factura) porque es a donde
   * viaja la factura electrónica; el teléfono pasa a opcional y vive en «Más
   * datos». En modo rápido el correo es opcional y el teléfono requerido, salvo
   * que el cliente tenga usuario de WhatsApp (QUI-1257). Con
   * `nameOnlyRequired` ninguno de los dos es obligatorio.
   */
  private applyModeValidators(mode: 'quick' | 'advanced'): void {
    const email = this.form.controls['email'];
    if (
      this.keepsSavedEmail() ||
      (mode === 'advanced' && !this.nameOnlyRequired())
    ) {
      email.setValidators([Validators.required, Validators.email]);
    } else {
      email.setValidators([Validators.email]);
    }
    email.updateValueAndValidity();
    this.applyPhoneValidators(mode);
  }

  private applyPhoneValidators(mode: 'quick' | 'advanced'): void {
    const phone = this.form.controls['phone'];
    const required =
      mode === 'quick' && !this.hasWhatsappUsername() && !this.nameOnlyRequired();
    phone.setValidators([
      ...(required ? [Validators.required] : []),
      Validators.minLength(7),
    ]);
    phone.updateValueAndValidity();
    // `formStatus` alimenta `quickFormInvalid`/`showMoreData`; se sincroniza
    // aquí por si el cambio de validadores no alteró el estado agregado.
    this.formStatus.set(this.form.status);
  }

  /**
   * Marca como tocados los obligatorios del bloque «Datos para facturar» que
   * estén vacíos o inválidos, para que salgan en rojo. Lee el valor del
   * control (no la señal `person_type`) porque puede correr justo después de
   * un `patchValue`, antes de que los efectos puente se actualicen.
   */
  private markRequiredInvalidAsTouched(): void {
    const isJuridica = this.form.controls['person_type'].value === 'JURIDICA';
    const fields = [
      'email',
      ...(isJuridica ? ['legal_name'] : ['first_name', 'last_name']),
      'document_type',
      'document_number',
      'verification_digit',
    ];
    for (const field of fields) {
      const control = this.form.controls[field];
      if (!control) continue;
      const value = control.value;
      const empty = value === null || value === undefined || String(value).trim() === '';
      // QUI-1320 — con `nameOnlyRequired` un vacío opcional no se pinta en rojo.
      if (control.invalid || (empty && !this.nameOnlyRequired())) control.markAsTouched();
    }
  }

  /** Cambia del modal rápido (md) al modal completo (DIAN). */
  switchToAdvanced(): void {
    if (this.mode() === 'quick') this.addressLocating.set(false);
    this.mode.set('advanced');
    this.needsInvoicing.set(true);
    this.applyModeValidators('advanced');
    // Con datos ya cargados (ficha o RUES/escáner), lo que falta se ve ya.
    if (this.hasPrefill()) {
      this.markRequiredInvalidAsTouched();
    }
  }

  /** Vuelve del modal completo al modal rápido. */
  switchToQuick(): void {
    this.addressTouchedOnQuick = this.addressFormRef()?.form.dirty ?? null;
    this.mode.set('quick');
    this.needsInvoicing.set(false);
    this.applyModeValidators('quick');
  }

  /** Handler del info checkbox: alterna entre quick y advanced. */
  onInvoicingToggle(event: Event): void {
    const checked = (event.target as HTMLInputElement).checked;
    if (checked) {
      this.switchToAdvanced();
    } else {
      this.switchToQuick();
    }
  }

  /** Deja la dirección nueva como si no se hubiera empezado. */
  clearAddress(): void {
    const address = this.addressFormRef();
    if (!address) return;
    address.onDepartmentChange(null); // también quita ciudad, código y punto
    address.form.controls['address_line1'].setValue(null);
    address.form.markAsPristine();
  }

  /** Handler del hijo: actualiza la última dirección emitida. */
  onAddressChange(payload: AddressPayload): void {
    this.addressPayload.set(payload);
  }

  /** Handler del hijo: actualiza la validez del formulario de dirección. */
  onAddressValid(valid: boolean): void {
    this.addressValid.set(valid);
  }

  /**
   * Mapea `AddressPayload` (claves del schema Prisma: address_line1,
   * state_province, country_code) al DTO del backend (`address_line_1`,
   * `state`, `country` con guion bajo y nombres cortos). Verifica
   * `apps/backend/src/domains/store/addresses/dto/index.ts`.
   *
   * En actualización (`isUpdate = true`) se omiten `type` e `is_primary` para
   * no sobreescribir una dirección existente de otro tipo (p. ej. `billing`)
   * ni alterar su marca de principal.
   */
  private mapAddressToDto(
    p: AddressPayload,
    customerId?: number,
    isUpdate = false,
  ): CustomerAddressPayload {
    const dto: CustomerAddressPayload = {
      address_line_1: p.address_line1 ?? '',
      city: p.city ?? '',
      state: p.state_province ?? '',
      country: p.country_code ?? '',
    };
    if (!isUpdate) {
      dto.type = 'shipping';
      dto.is_primary = true;
    }
    if (isUpdate) {
      if (p.address_line2 != null) dto.address_line_2 = p.address_line2;
    } else if (p.address_line2) {
      dto.address_line_2 = p.address_line2;
    }
    if (p.postal_code) dto.postal_code = p.postal_code;
    if (p.latitude != null) dto.latitude = String(p.latitude);
    else if (isUpdate) dto.latitude = null; // dirección nueva sin ubicar: no conservar el punto viejo
    if (p.longitude != null) dto.longitude = String(p.longitude);
    else if (isUpdate) dto.longitude = null;
    if (p.municipality_code) dto.municipality_code = p.municipality_code;
    if (!isUpdate && customerId != null) dto.customer_id = customerId;
    return dto;
  }

  /**
   * Determina si la dirección actual difiere de la guardada en el cliente.
   * Cuando la ficha ya tiene dirección y el usuario no la tocó (ni movió el
   * pin), devuelve `false` para no disparar peticiones ni avisos innecesarios.
   */
  private hasAddressChanged(): boolean {
    const payload = this.addressPayload();
    if (!this.addressValid() || !payload) {
      return false;
    }
    const existingId = this.existingAddressId();
    const initial = this.existingAddress();
    if (existingId == null || !initial) {
      return true;
    }
    const coordsChanged = !areAddressCoordsEqual(initial, payload);
    const touched =
      this.addressFormRef()?.form.dirty ?? this.addressTouchedOnQuick;
    if (
      touched === false &&
      !(payload.pin_confirmed === true && coordsChanged)
    ) {
      return false;
    }
    return !areAddressPayloadsEqual(initial, payload);
  }

  /** Construye el cambio de dirección pendiente en editar-mode, o `null`. */
  private buildPendingAddressEdit(
    customerId: number,
  ): PendingCustomerAddressEdit | null {
    const payload = this.addressPayload();
    if (!payload) return null;
    if (!this.hasAddressChanged()) {
      return this.buildMissingMunicipalityCodeEdit(payload);
    }
    // Mientras el mapa busca la dirección nueva, las coordenadas del
    // formulario son de la anterior: no se guardan con el texto nuevo.
    const current = this.addressLocating()
      ? { ...payload, latitude: null, longitude: null }
      : payload;
    const existingAddressId = this.existingAddressId();
    if (existingAddressId == null) {
      return {
        existingAddressId: null,
        dto: this.mapAddressToDto(current, customerId),
      };
    }
    return {
      existingAddressId,
      dto: this.mapAddressToDto(current, customerId, true),
    };
  }

  /**
   * Dirección antigua guardada sin código DANE y sin tocar: completa solo ese
   * código con el municipio que el formulario resolvió por nombre. Sin él la
   * factura electrónica se bloquea con `CITY_CODE_REQUIRED`.
   */
  private buildMissingMunicipalityCodeEdit(
    payload: AddressPayload,
  ): PendingCustomerAddressEdit | null {
    const existingAddressId = this.existingAddressId();
    const savedCode = this.existingAddress()?.municipality_code;
    const resolvedCode = normalizeAddressText(payload.municipality_code);
    if (
      existingAddressId == null ||
      !this.addressValid() ||
      savedCode === undefined ||
      normalizeAddressText(savedCode) ||
      !resolvedCode
    ) {
      return null;
    }
    return {
      existingAddressId,
      dto: { municipality_code: resolvedCode },
      municipalityCodeOnly: true,
    };
  }

  /**
   * Persiste una edición de dirección (ruta legacy para consumidores en modo
   * editar que no activan `deferAddressSave`).
   */
  private persistAddressEdit(
    edit: PendingCustomerAddressEdit,
  ): Observable<unknown> {
    return edit.existingAddressId != null
      ? this.customersService.updateCustomerAddress(
          edit.existingAddressId,
          edit.dto,
        )
      : this.customersService.createCustomerAddress(edit.dto);
  }

  onSubmit() {
    const isAdvanced = this.mode() === 'advanced';
    if (isAdvanced) {
      this.submitAttempted.set(true);
      this.markRequiredInvalidAsTouched();
    }
    if (this.form.invalid) {
      this.form.markAllAsTouched();
      // Un error de grupo (NIT ↔ DV) sólo se pinta junto al campo DV, dentro
      // de la sección fiscal; sin toast el botón parece no responder.
      this.toast.error(
        this.getGroupNitDvError() ||
          'Revisa los campos marcados antes de guardar.',
      );
      return;
    }

    // Modo completo: la dirección fiscal con municipio DIAN es obligatoria
    // (sin ella la emisión electrónica falla con CITY_CODE_REQUIRED). El
    // modo rápido no la muestra, así que no la exige.
    // QUI-1320 — con `nameOnlyRequired` la dirección es opcional: sólo frena
    // una dirección empezada y sin completar (vacía, se crea sin dirección).
    if (
      isAdvanced &&
      !this.addressValid() &&
      (!this.nameOnlyRequired() || this.addressStarted())
    ) {
      this.submitAttempted.set(true);
      this.form.markAllAsTouched();
      this.toast.error(
        this.nameOnlyRequired() && this.existingAddressId() === null
          ? 'Completa la dirección fiscal y el municipio DIAN, o déjala vacía.'
          : 'Completa la dirección fiscal y el municipio DIAN.',
      );
      return;
    }

    // `getRawValue()` para incluir controles deshabilitados (document_number
    // se deshabilita cuando no hay tipo seleccionado, pero igual queremos
    // emitir el valor actual del formulario).
    const raw = this.form.getRawValue();
    const data = raw as CreateCustomerRequest;
    if (this.showPriceTier()) {
      data.price_tier_id = toCustomerPriceTierId(raw.price_tier_id);
    } else {
      delete data.price_tier_id;
    }
    if (data.document_type !== 'NIT') {
      data.verification_digit = null;
    }
    // Modo rápido no expone los campos de documento en el template; si el
    // usuario nunca capturó un número (ni lo arrastró desde modo avanzado),
    // no hay que enviar un `document_type` sin número que lo respalde.
    // QUI-1320 — con `nameOnlyRequired` tampoco en modo completo: un tipo sin
    // número (p. ej. el NIT que pone solo la persona jurídica) no es documento.
    if (
      (this.mode() === 'quick' || this.nameOnlyRequired()) &&
      !data.document_number
    ) {
      data.document_type = null;
    }
    // Escrito y luego borrado queda '', que el backend rechaza por formato.
    if (!data.ciiu_code) data.ciiu_code = null;
    const customer = this.customer();

    // QUI-1257: solo viaja si cambió. Quien abre el modal con una ficha que no
    // trae el dato (POS, pedidos, mesas) no lo borra al guardar otra cosa.
    const whatsappUsername = normalizeWhatsappUsername(raw.whatsapp_username);
    if (whatsappUsername === (customer?.whatsapp_username ?? null)) {
      delete data.whatsapp_username;
    } else {
      data.whatsapp_username = whatsappUsername;
    }

    // Permisos: solo viaja el que la persona tocó, al crear y al editar. Un
    // interruptor sin tocar deja el valor guardado (o «sin dato», que decide
    // la decisión 7C en el backend) y no registra una respuesta falsa.
    const contactCtrl = this.form.controls['contact_consent'];
    const adsCtrl = this.form.controls['smart_ads_consent'];
    delete data.contact_consent;
    delete data.smart_ads_consent;
    if (contactCtrl.dirty) {
      data.contact_consent = !!contactCtrl.value;
      data.consent_source = 'customer_form';
    }
    if (adsCtrl.dirty) {
      data.smart_ads_consent = !!adsCtrl.value;
      data.consent_source = 'customer_form';
    }

    if (customer) {
      const pendingAddressEdit = this.buildPendingAddressEdit(customer.id);
      if (this.deferAddressSave()) {
        // EDITAR-MODE coordinado (Clientes y Perfil): emitir el cambio de
        // dirección (o `null`) antes que `save` para que el padre actualice
        // primero el cliente y solo después la dirección si cambió.
        this.addressEdit.emit(pendingAddressEdit);
        this.save.emit(data);
        return;
      }

      // EDITAR-MODE legacy (consumidores que no escuchan `addressEdit`):
      // solo guarda la dirección si realmente cambió y evita el toast extra.
      if (pendingAddressEdit) {
        this.internalLoading.set(true);
        this.persistAddressEdit(pendingAddressEdit)
          .pipe(
            takeUntilDestroyed(this.destroyRef),
            finalize(() => this.internalLoading.set(false)),
          )
          .subscribe({
            next: () => {
              this.save.emit(data);
            },
            error: (err: unknown) => {
              console.error('Error saving customer address:', err);
              if (!pendingAddressEdit.municipalityCodeOnly) {
                this.toast.warning(
                  'No se pudo guardar la dirección. Se intentarán guardar los datos del cliente.',
                );
              }
              this.save.emit(data);
            },
          });
      } else {
        this.save.emit(data);
      }
    } else {
      // CREAR-MODE: el modal no conoce el nuevo `customer_id` hasta que el
      // padre reciba la respuesta de `createCustomer`. Emitimos `addressData`
      // ANTES que `save`: todos los padres guardan la dirección como
      // pendiente y la leen en el callback del alta (Clientes, POS, cambio de
      // titular, membresías); emitirla primero evita que un `save` resuelto
      // de forma síncrona la lea vacía. Nueva factura la aplica en
      // `onCustomerAddressData` sobre los campos de dirección, que
      // `onCustomerCreated` no toca, así que el orden no le afecta.
      if (this.addressValid() && this.addressPayload()) {
        this.addressData.emit(this.addressPayload()!);
      }
      this.save.emit(data);
    }
  }

  getFieldError(field: string): string {
    const control = this.form.get(field);
    if (!control?.touched || !control?.errors) return '';

    const errors = control.errors;

    if (errors['required']) {
      switch (field) {
        case 'email':
          return this.keepsSavedEmail()
            ? 'El correo no se puede dejar vacío; escribe el nuevo.'
            : 'El correo es obligatorio para facturar electrónicamente';
        case 'first_name':
          return 'El nombre es obligatorio';
        case 'last_name':
          return 'El apellido es obligatorio';
        case 'legal_name':
          return 'La razón social es obligatoria';
        case 'phone':
          return 'Escribe el teléfono o el usuario de WhatsApp';
        case 'document_type':
          return 'Elige el tipo de documento';
        case 'document_number':
          return 'El número de documento es obligatorio para facturar';
        case 'fiscal_responsibilities':
          return 'Selecciona al menos una responsabilidad fiscal';
        default:
          return 'Este campo es obligatorio';
      }
    }

    if (errors['email']) {
      return 'Ingresa un correo válido';
    }

    if (errors['whatsappUsername']) {
      return WHATSAPP_USERNAME_MESSAGE;
    }

    if (errors['minlength']) {
      switch (field) {
        case 'first_name':
          return 'El nombre debe tener al menos 2 caracteres';
        case 'last_name':
          return 'El apellido debe tener al menos 2 caracteres';
        case 'phone':
          return 'El teléfono debe tener al menos 7 caracteres';
        default:
          return `Debe tener al menos ${errors['minlength'].requiredLength} caracteres`;
      }
    }

    const documentFormat = this.selectedDocumentType()?.format;
    if (field === 'document_number' && documentFormat && (errors['maxlength'] || errors['pattern'])) {
      return `Número de documento inválido para ${this.selectedDocumentType()?.label}: ${documentFormat}`;
    }

    if (errors['maxlength']) {
      const type = this.selectedDocumentType();
      if (field === 'document_number' && type) {
        return `Máximo ${type.maxLength} caracteres`;
      }
      return `Máximo ${errors['maxlength'].requiredLength} caracteres`;
    }

    if (errors['pattern'] && field === 'document_number') {
      const type = this.selectedDocumentType();
      return `Número de documento inválido para ${type?.label ?? 'el tipo seleccionado'}`;
    }

    if (errors['pattern'] && field === 'verification_digit') {
      return 'El DV debe ser un dígito (0-9)';
    }

    if (errors['pattern'] && field === 'ciiu_code') {
      return 'El código CIIU debe tener 2 a 4 dígitos';
    }

    if (errors['maxlength'] && field === 'legal_name') {
      return 'La razón social no puede superar 255 caracteres';
    }

    return '';
  }

  onFieldBlur(field: string) {
    this.form.get(field)?.markAsTouched();
  }

  // --- Vexi fillForm (G1) ---

  /**
   * Fills this form on Vexi's behalf. NEVER submits: the person reviews and
   * saves through the modal's own buttons.
   *
   * `document` is an alias for `document_number` (the model says "documento",
   * not "document_number"). Fiscal multi-selects (`fiscal_responsibilities`,
   * `is_withholding_agent`) are deliberately not fillable: they need a human
   * decision, not a guess.
   */
  vexiFillForm(values: Record<string, unknown>): VexiFillFormResult {
    const applied: string[] = [];
    const unknown: string[] = [];

    for (const [key, value] of Object.entries(values)) {
      if (value === undefined || value === null || value === '') continue;
      const target = key === 'document' ? 'document_number' : key;
      const control = this.form.get(target);
      if (!control) {
        unknown.push(key);
        continue;
      }
      control.setValue(String(value));
      control.markAsTouched();
      applied.push(key);
    }

    this.form.updateValueAndValidity();
    const validation_errors = vexiCollectValidationErrors(this.form, {
      email: 'El correo',
      first_name: 'El nombre',
      last_name: 'El apellido',
      legal_name: 'La razón social',
      phone: 'El teléfono',
      whatsapp_username: 'El usuario de WhatsApp',
      document_type: 'El tipo de documento',
      document_number: 'El número de documento',
      verification_digit: 'El dígito de verificación',
      ciiu_code: 'El código CIIU',
      tax_regime: 'El régimen fiscal',
      person_type: 'El tipo de persona',
    });

    // Group-level validators (NIT↔DV) live on the form, not on a control.
    const groupErrors = this.form.errors ?? {};
    for (const key of Object.keys(groupErrors)) {
      validation_errors.push({
        field: 'document_number',
        message: `El documento: ${key === 'nitDv' ? 'el dígito de verificación no coincide con el NIT' : 'es inválido'}`,
      });
    }

    // Modo completo: la dirección fiscal + municipio DIAN también es
    // obligatoria (la guarda el hijo, no este form), así que Vexi no puede
    // reportar «válido» sin ella.
    const addressMissing =
      this.mode() === 'advanced' && !this.addressValid() && !this.nameOnlyRequired();
    if (addressMissing) {
      validation_errors.push({
        field: 'address',
        message: 'La dirección fiscal y el municipio DIAN son obligatorios',
      });
    }

    return {
      applied,
      unknown,
      validation_errors,
      valid: this.form.valid && !addressMissing,
    };
  }
}
