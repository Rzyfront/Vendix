import {
  Component,
  ElementRef,
  input,
  output,
  inject,
  effect,
  DestroyRef,
  signal,
  computed } from '@angular/core';
import { NgClass, NgTemplateOutlet } from '@angular/common';
import { takeUntilDestroyed, toSignal } from '@angular/core/rxjs-interop';
import {
  FormsModule,
  FormBuilder,
  FormGroup,
  Validators,
  ReactiveFormsModule } from '@angular/forms';
import { Subject, Subscription, catchError, map, of, switchMap, take } from 'rxjs';


import {
  ButtonComponent,
  ModalComponent,
  InputComponent,
  SelectorComponent,
  IconComponent,
  InputsearchComponent,
  ToggleComponent,
  ToastService,
  DialogService,
  AlertBannerComponent,
  SettingToggleComponent,
  type AddressPayload } from '../../../../../shared/components';
import {
  DOCUMENT_TYPES,
  findDocumentType,
  DocumentTypeOption,
} from '../../../../../shared/constants/document-types';
import {
  MARKETING_CONSENT_COPY,
  MARKETING_CONSENT_DEFAULT,
} from '../../../../../shared/constants/marketing-consent.constants';
import { computeNitDv } from '../../../../../shared/utils/nit.util';
import {
  buildCustomerEstablishmentRows,
  customerFromEstablishmentRow,
  CustomerEstablishmentRow,
  establishmentSummary,
  EstablishmentLike,
} from '../../../../../shared/utils/customer-establishment-rows.util';
import { DocumentPrintService } from '../../../../../shared/services/print';
import { PosCustomerService } from '../services/pos-customer.service';
import { PosQueueService, QueueEntry } from '../services/pos-queue.service';
import {
  PosCustomer,
  PosCustomerAddress,
  CreatePosCustomerRequest,
  PaginatedCustomersResponse } from '../models/customer.model';
import { StoreContextService } from '../../../../../core/services/store-context.service';
import { StoreSettingsFacade } from '../../../../../core/store/store-settings/store-settings.facade';
import {
  customerDocumentHint,
  customerDocumentRequirement,
  electronicInvoiceWarning,
} from '../utils/customer-document-requirement.util';
import { CustomerModalComponent } from '../../customers/components/customer-modal/customer-modal.component';
import { translateCustomerError } from '../../customers/utils/customer-error.translator';
import {
  DuplicateCustomerField,
  resolveCustomerSaveError,
} from '../utils/customer-save-error.util';
import { CustomersService } from '../../customers/services/customers.service';
import {
  CreateCustomerRequest,
  ExternalCustomerLookupResult,
} from '../../customers/models/customer.model';
import {
  RuesIdentityCardComponent,
  ruesIdentityToPrefill,
} from '../../customers/components/rues-identity-card/rues-identity-card.component';

/** Documento genérico DIAN de consumidor final (sin datos tributarios). */
const CONSUMIDOR_FINAL_DOCUMENT = '222222222222';

@Component({
  selector: 'app-pos-customer-modal',
  standalone: true,
  imports: [
    RuesIdentityCardComponent,
    FormsModule,
    NgClass,
    NgTemplateOutlet,
    ReactiveFormsModule,
    ButtonComponent,
    ModalComponent,
    InputComponent,
    SelectorComponent,
    IconComponent,
    InputsearchComponent,
    ToggleComponent,
    SettingToggleComponent,
    AlertBannerComponent,
    CustomerModalComponent
],
  template: `
    <app-modal
      [isOpen]="isOpen()"
      (isOpenChange)="isOpenChange.emit($event)"
      (cancel)="onCancel()"
      [title]="modalTitle()"
      [subtitle]="modalSubtitle()"
      [size]="'md'"
      [dialog]="true"
      class="cm-aa-scope"
      >
      <!-- Tab Navigation -->
      <!-- full-bleed calibrado al padding del body de app-modal (px-3 py-2.5 md:px-5 md:py-4): evita scroll horizontal -->
      @if (!customer()) {
        <div class="flex border-b border-[var(--color-border)] -mx-3 -mt-2.5 px-3 md:-mx-5 md:-mt-4 md:px-5 mb-6" role="tablist" aria-label="Modo de cliente">
          <button
            type="button"
            role="tab"
            (click)="switchToSearchMode()"
            [attr.aria-selected]="currentStep() === 'search'"
            class="flex-1 px-4 py-3 min-h-[44px] text-sm font-medium transition-colors focus:outline-none focus-visible:ring-[3px] focus-visible:ring-[var(--color-primary)] focus-visible:ring-inset"
            [class.text-[var(--color-primary)]]="currentStep() === 'search'"
            [class.border-b-2]="currentStep() === 'search'"
            [class.border-[var(--color-primary)]]="currentStep() === 'search'"
            [class.text-[var(--color-neutral-600)]]="currentStep() !== 'search'"
            >
            Buscar
          </button>
          <button
            type="button"
            role="tab"
            (click)="switchToCreateMode()"
            [attr.aria-selected]="currentStep() === 'create'"
            class="flex-1 px-4 py-3 min-h-[44px] text-sm font-medium transition-colors focus:outline-none focus-visible:ring-[3px] focus-visible:ring-[var(--color-primary)] focus-visible:ring-inset"
            [class.text-[var(--color-primary)]]="currentStep() === 'create'"
            [class.border-b-2]="currentStep() === 'create'"
            [class.border-[var(--color-primary)]]="currentStep() === 'create'"
            [class.text-[var(--color-neutral-600)]]="currentStep() !== 'create'"
            >
            Crear
          </button>
          @if (queueEnabled()) {
            <button
              type="button"
              role="tab"
              (click)="switchToQueueMode()"
              [attr.aria-selected]="currentStep() === 'queue'"
              class="flex-1 px-4 py-3 min-h-[44px] text-sm font-medium transition-colors relative focus:outline-none focus-visible:ring-[3px] focus-visible:ring-[var(--color-primary)] focus-visible:ring-inset"
              [class.text-[var(--color-primary)]]="currentStep() === 'queue'"
              [class.border-b-2]="currentStep() === 'queue'"
              [class.border-[var(--color-primary)]]="currentStep() === 'queue'"
              [class.text-[var(--color-neutral-600)]]="currentStep() !== 'queue'"
              >
              Cola
              @if (queueEntries().length > 0) {
                <span class="ml-1 inline-flex items-center justify-center w-5 h-5 text-xs font-bold text-[color:var(--vx-on-success,#fff)] bg-[var(--color-success-700)] rounded-full">
                  {{ queueEntries().length }}
                </span>
              }
            </button>
          }
        </div>
      }
    
      <!-- Modal Content -->
        <!-- Search Step -->
        <!-- isOpen(): el contenido proyectado no se destruye al cerrar app-modal; así el
             buscador nace limpio en cada apertura y su debounce pendiente muere al cerrar. -->
        @if (isOpen() && currentStep() === 'search') {
          <div class="space-y-4">
            @if (loyaltyCard()) {
              <app-button variant="outline" size="lg" [fullWidth]="true" (clicked)="loyaltyCardRequested.emit()">
                <app-icon slot="icon" name="qr-code" [size]="16"></app-icon>
                Tarjeta de fidelidad
              </app-button>
            }
            <app-inputsearch
              placeholder="Buscar por nombre, email o documento..."
              (search)="onSearch($event)"
              [debounceTime]="300"
            ></app-inputsearch>
            @if (searching()) {
              <div role="status" class="flex items-center justify-center gap-2 text-sm text-[var(--color-neutral-600)]">
                <app-icon name="loader-2" [size]="16" class="animate-spin"></app-icon>
                Buscando clientes…
              </div>
            }
            <!-- Search Results -->
            @if (searchResults().length > 0) {
              <div class="space-y-2">
                <h3 class="text-sm font-medium text-[var(--color-neutral-600)]">
                  Resultados de búsqueda:
                </h3>
                <div class="max-h-48 overflow-y-auto space-y-2">
                  @for (row of searchRows(); track row.key) {
                    @let customer = row.customer;
                    <button
                      type="button"
                      (click)="selectRow(row)"
                      [attr.aria-label]="'Seleccionar ' + displayName(customer) + (row.establishment ? ', establecimiento ' + establishmentText(row.establishment) : '')"
                      class="w-full min-h-[44px] p-3 border border-[var(--color-border)] rounded-lg text-left cursor-pointer hover:border-[var(--color-primary)] hover:bg-[var(--color-primary-light)] transition-colors focus:outline-none focus-visible:ring-[3px] focus-visible:ring-[var(--color-primary)]"
                      >
                      <div class="flex items-center justify-between gap-3">
                        <div class="min-w-0">
                          <p class="font-medium text-[var(--color-text-primary)] truncate">
                            {{ displayName(customer) }}
                          </p>
                          <p class="text-sm text-[var(--color-neutral-600)] truncate">
                            {{ customer.email }}
                          </p>
                          @if (documentLine(customer)) {
                            <p class="text-xs text-[var(--color-neutral-600)]">
                              {{ documentLine(customer) }}
                            </p>
                          }
                          @if (row.establishment; as establishment) {
                            <!-- Una línea por establecimiento del cliente -->
                            <p class="flex items-center gap-1 text-xs text-text-primary min-w-0">
                              <app-icon name="map-pin" [size]="12" color="var(--color-primary)"></app-icon>
                              <span class="truncate">{{ establishmentText(establishment) }}</span>
                              @if (establishment.is_primary) {
                                <span class="shrink-0 rounded-full border border-primary/25 bg-primary/10 px-2 text-primary-on-tint font-semibold">Principal</span>
                              }
                            </p>
                          }
                        </div>
                        <app-icon
                          [name]="customer.person_type === 'JURIDICA' ? 'building' : 'chevron'"
                          [size]="16"
                          color="var(--color-neutral-600)"
                        ></app-icon>
                      </div>
                    </button>
                  }
                </div>
              </div>
            }
            <!-- No Results -->
            @if (searchPerformed() && searchResults().length === 0 && !searching()) {
              <div
                class="text-center py-8"
                >
                <app-icon
                  name="user"
                  [size]="48"
                  color="var(--color-neutral-600)"
                  class="mx-auto mb-4"
                ></app-icon>
                <p class="text-[var(--color-neutral-600)] mb-4">
                  No se encontraron clientes con esos criterios
                </p>
                <app-button
                  variant="primary"
                  size="sm"
                  (clicked)="switchToCreateMode()"
                  >
                  <app-icon name="plus" [size]="16" slot="icon" ></app-icon>
                  Crear cliente nuevo
                </app-button>
              </div>
            }
            <!-- Quick Create Option -->
            @if (!searchPerformed() && !lookupPerformed()) {
              <div
                class="text-center py-4 border-t border-[var(--color-border)]"
                >
                <p class="text-sm text-[var(--color-neutral-600)] mb-2">
                  ¿No quieres buscar?
                </p>
                <app-button
                  variant="outline"
                  size="sm"
                  customClasses="min-h-[44px]"
                  (clicked)="switchToCreateMode()"
                  >
                  <app-icon name="plus" [size]="16" slot="icon" ></app-icon>
                  Crear cliente nuevo
                </app-button>
              </div>
            }
            <!-- Búsqueda avanzada: lookup por documento (debajo de crear) -->
            <div class="mb-4 p-4 bg-[var(--color-primary-light)]/30 rounded-lg border border-[var(--color-primary)]/20">
              <label class="block text-sm font-medium text-[var(--color-text-primary)] mb-2">
                Búsqueda avanzada
              </label>
              <div class="flex gap-2">
                <div class="flex-1">
                  <app-input
                    [ngModel]="lookupQuery()"
                    (ngModelChange)="onLookupQueryChange($event)"
                    placeholder="Ingrese cédula o NIT..."
                    type="text"
                    [size]="'md'"
                    (keydown.enter)="onDocumentLookup()"
                  ></app-input>
                </div>
                <app-button
                  variant="primary"
                  size="md"
                  (clicked)="onDocumentLookup()"
                  [loading]="lookupLoading()"
                  [disabled]="!lookupQuery() || lookupQuery().trim().length < 5"
                  >
                  <app-icon name="search" [size]="16" slot="icon" ></app-icon>
                  Buscar
                </app-button>
              </div>
              <!-- Lookup Result: Found -->
              @if (lookupPerformed() && lookupResult(); as lr) {
                <div class="mt-3 p-3 bg-[var(--color-surface)] rounded-lg border border-[var(--color-border)]">
                  <div class="flex items-center justify-between gap-3">
                    <div class="min-w-0">
                      <p class="font-medium text-[var(--color-text-primary)] truncate">
                        {{ displayName(lr) }}
                      </p>
                      <p class="text-sm text-[var(--color-neutral-600)] truncate">{{ lr.email }}</p>
                      @if (documentLine(lr)) {
                        <p class="text-xs text-[var(--color-neutral-600)]">{{ documentLine(lr) }}</p>
                      }
                    </div>
                    <app-button variant="primary" size="sm" customClasses="min-h-[44px] shrink-0" (clicked)="selectCustomer(lr)">
                      Seleccionar
                    </app-button>
                  </div>
                </div>
              }
              <!-- Lookup Result: Not Found -->
              @if (lookupPerformed() && !lookupResult() && !lookupLoading()) {
                @if (externalLoading()) {
                  <div class="mt-3 flex items-center justify-center gap-2 text-sm text-[var(--color-neutral-600)]">
                    <app-icon name="loader-2" [size]="16" class="animate-spin"></app-icon>
                    Consultando fuentes públicas…
                  </div>
                } @else if (externalResult()?.found && externalResult()?.identity) {
                  <app-rues-identity-card
                    [identity]="externalResult()!.identity!"
                    (createWithData)="createFromExternal()"
                    (createManual)="createFromLookup()"
                  ></app-rues-identity-card>
                } @else {
                  <div class="mt-3 text-center">
                    <p class="text-sm text-[var(--color-neutral-600)] mb-2">
                      No se encontró cliente con este documento
                    </p>
                    @if (externalResult()?.unavailable) {
                      <p class="text-xs text-[var(--color-neutral-500)] mb-2">
                        Fuentes públicas no disponibles en este momento
                      </p>
                    } @else if (externalResult()) {
                      <p class="text-xs text-[var(--color-neutral-500)] mb-2">
                        Tampoco aparece en fuentes públicas
                      </p>
                    }
                    <app-button variant="outline" size="sm" customClasses="min-h-[44px]" (clicked)="createFromLookup()">
                      <app-icon name="plus" [size]="16" slot="icon" ></app-icon>
                      Crear con este documento
                    </app-button>
                  </div>
                }
              }
            </div>
          </div>
        }
    
        <!-- Create Step -->
        @if (currentStep() === 'create') {
          <div class="space-y-4">
            @if (!customer()) {
              <div class="mb-4 p-4 bg-[var(--color-primary-light)]/30 rounded-lg border border-[var(--color-primary)]/20">
                <div class="flex items-center justify-between gap-3">
                  <div class="min-w-0">
                    <p class="text-sm font-medium text-[var(--color-text-primary)]">
                      ¿Necesitas facturar? Usa la creación completa
                    </p>
                    <p class="text-xs text-[var(--color-neutral-600)]">
                      Incluye razón social y datos fiscales DIAN (NATURAL/JURIDICA).
                    </p>
                  </div>
                  <app-button variant="outline" size="sm" customClasses="min-h-[44px] shrink-0" (clicked)="showFullCreate.set(true)">
                    <app-icon name="building" [size]="16" slot="icon" ></app-icon>
                    Creación completa
                  </app-button>
                </div>
              </div>
            }
            <!-- QUI-1085: no «Volver a buscar» while editing. From search the
                 cashier could reach «Crear cliente nuevo» and the save would
                 PATCH the edited record with another person's data. -->
            <form [formGroup]="customerForm" class="space-y-4">
              <!-- QUI-1320 — solo el nombre (o la razón social) es obligatorio;
                   lo demás es recomendado y se valida si se escribe. -->
              <!-- Email -->
              <app-input
                formControlName="email"
                label="Email"
                placeholder="cliente@ejemplo.com"
                type="email"
                [size]="'md'"
                helperText="Recomendado: ahí le llega la factura electrónica."
                [error]="getFieldError('email')"
                (blur)="onFieldBlur('email')"
                >
              </app-input>
              @if (existingCustomerMatch()?.field === 'email') {
                <ng-container [ngTemplateOutlet]="useExistingCustomerNotice"></ng-container>
              }
              <!-- Name / Razón social (según tipo de persona) -->
              @if (personTypeValue() !== 'JURIDICA') {
                <div class="grid grid-cols-2 gap-4">
                  <app-input
                    formControlName="firstName"
                    label="Nombre"
                    placeholder="Juan"
                    type="text"
                    [size]="'md'"
                    [required]="true"
                    [error]="getFieldError('firstName')"
                    (blur)="onFieldBlur('firstName')"
                    >
                  </app-input>
                  <app-input
                    formControlName="lastName"
                    label="Apellido"
                    placeholder="Pérez"
                    type="text"
                    [size]="'md'"
                    [error]="getFieldError('lastName')"
                    (blur)="onFieldBlur('lastName')"
                    >
                  </app-input>
                </div>
              } @else {
                <app-input
                  formControlName="legalName"
                  label="Razón social"
                  placeholder="Acme S.A.S"
                  type="text"
                  [size]="'md'"
                  [required]="true"
                  [error]="getFieldError('legalName')"
                  (blur)="onFieldBlur('legalName')"
                  >
                </app-input>
              }
              <!-- Phone -->
              <app-input
                formControlName="phone"
                label="Teléfono"
                placeholder="+54 9 11 1234-5678"
                type="tel"
                [size]="'md'"
                helperText="Opcional. Si lo escribes, 10 dígitos (sin prefijo de país)."
                [error]="getFieldError('phone')"
                (blur)="onFieldBlur('phone')"
                >
              </app-input>
              <!-- Document Type and Number -->
              <div class="grid grid-cols-2 gap-4">
                <app-selector
                  formControlName="documentType"
                  label="Tipo Doc."
                  [options]="documentTypeOptions"
                  [size]="'md'"
                  [required]="documentRequirement().typeRequired"
                  [placeholder]="'Seleccionar'"
                  [errorText]="getFieldError('documentType') ?? ''"
                  >
                </app-selector>
                <app-input
                  formControlName="documentNumber"
                  label="Número"
                  [placeholder]="documentNumberPlaceholder()"
                  type="text"
                  [size]="'md'"
                  [helperText]="documentNumberHint()"
                  [error]="getFieldError('documentNumber')"
                  (blur)="onFieldBlur('documentNumber')"
                  customWrapperClass="mt-0"
                  >
                </app-input>
              </div>
              @if (personTypeValue() === 'JURIDICA' && !legalPersonDocumentTypeWarning()) {
                <!-- QUI-1266 — el tipo queda bloqueado en NIT: decir por qué y cómo cambiarlo. -->
                <p class="text-xs text-[var(--color-text-secondary)]" data-testid="legal-person-nit-hint">
                  Una persona jurídica solo puede usar NIT. Para elegir otro tipo de
                  documento, cambia «Tipo de persona» a Persona natural.
                </p>
              }
              @if (existingCustomerMatch()?.field === 'documentNumber') {
                <ng-container [ngTemplateOutlet]="useExistingCustomerNotice"></ng-container>
              }
              @if (selectedDocumentType()?.code === 'NIT') {
                <!-- A.8 — el DV nunca viaja tecleado: se deriva del NIT con
                     módulo 11 (misma regla de invoice-create-page) y sólo se
                     muestra como referencia; el valor enviado se recalcula
                     fresco al guardar. -->
                <p class="text-xs text-[var(--color-text-secondary)] -mt-2">
                  Dígito de verificación: <strong>{{ computedVerificationDigit() ?? '—' }}</strong> (calculado automáticamente)
                </p>
              }
              @if (legalPersonDocumentTypeWarning()) {
                <!--
                  P2 — el candado JURIDICA→NIT normalmente fuerza y bloquea
                  el tipo de documento, pero esta ficha ya existía como
                  JURIDICA con un tipo distinto de NIT (dato guardado antes
                  de esa regla, o corregido a mano). Se respeta lo guardado en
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
                  data-testid="pos-customer-invoice-warning"
                >
                  {{ warning }}
                </app-alert-banner>
              }
              <!-- Información fiscal -->
              <div class="pt-2 border-t border-[var(--color-border)]">
                <h3 class="text-sm font-semibold text-[var(--color-text-primary)] mb-3">
                  Información fiscal
                </h3>
                <div class="grid grid-cols-2 gap-4">
                  <app-selector
                    formControlName="taxRegime"
                    label="Régimen tributario"
                    [options]="taxRegimeOptions"
                    [size]="'md'"
                    [required]="taxDataRequired()"
                    [placeholder]="'Seleccionar'"
                    [errorText]="getFieldError('taxRegime') ?? ''"
                    >
                  </app-selector>
                  <app-selector
                    formControlName="personType"
                    label="Tipo de persona"
                    [options]="personTypeOptions"
                    [size]="'md'"
                    [required]="taxDataRequired()"
                    [placeholder]="'Seleccionar'"
                    [errorText]="getFieldError('personType') ?? ''"
                    >
                  </app-selector>
                </div>
                <div class="flex items-center gap-3 mt-4">
                  <app-toggle
                    formControlName="isWithholdingAgent"
                    label="¿Es agente retenedor?"
                  ></app-toggle>
                </div>
              </div>
              <!-- QUI-1217 — permisos de comunicación y publicidad inteligente. -->
              <div class="pt-1">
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
            <!-- QUI-461b — atajo desde el 409: usar el cliente que ya existe. -->
            <ng-template #useExistingCustomerNotice>
              <div
                data-testid="use-existing-customer"
                role="status"
                aria-live="polite"
                class="-mt-2 p-3 rounded-lg border border-[var(--color-primary)]/20 bg-[var(--color-primary-light)] flex items-center justify-between gap-3"
              >
                @if (existingCustomerMatch()?.otherStore) {
                  <p class="text-sm text-[var(--color-text-primary)] min-w-0">
                    {{ otherStoreNotice }}
                  </p>
                  @if (existingCustomerMatch()?.field === 'email') {
                    <app-button
                      variant="outline"
                      size="sm"
                      customClasses="min-h-[44px] shrink-0"
                      [loading]="useExistingLoading()"
                      (clicked)="addExistingToStore()"
                    >
                      <app-icon name="plus" [size]="16" slot="icon"></app-icon>
                      Agregar a esta tienda
                    </app-button>
                  }
                } @else {
                  <!-- The name already shows in the field error: keep this short. -->
                  <p class="text-sm text-[var(--color-text-primary)] min-w-0">
                    ¿Es este cliente?
                  </p>
                  <app-button
                    variant="outline"
                    size="sm"
                    customClasses="min-h-[44px] shrink-0"
                    [loading]="useExistingLoading()"
                    (clicked)="useExistingCustomer()"
                  >
                    <app-icon name="user-check" [size]="16" slot="icon"></app-icon>
                    Usar este cliente
                  </app-button>
                }
              </div>
            </ng-template>
          </div>
        }
    
        <!-- Queue Step -->
        @if (currentStep() === 'queue') {
          <div class="space-y-4">
            @if (queueLoading()) {
              <div class="flex justify-center py-8">
                <div class="animate-spin rounded-full h-8 w-8 border-b-2 border-[var(--color-primary)]"></div>
              </div>
            }
            @if (!queueLoading() && queueEntries().length === 0) {
              <div class="text-center py-8">
                <app-icon name="users" [size]="48" color="var(--color-neutral-400)" class="mx-auto mb-4"></app-icon>
                <p class="text-[var(--color-text-primary)] font-medium mb-4">No hay clientes en la cola</p>
                @if (queueQrData(); as qr) {
                  <div class="mt-4">
                    <p class="text-sm text-[var(--color-neutral-600)] mb-2">Comparte este QR para que los clientes se registren:</p>
                    <img [src]="qr.qr_data_url" alt="QR Cola" class="mx-auto w-40 h-40">
                    <p class="text-xs text-[var(--color-neutral-600)] mt-2">{{ qr.url }}</p>
                    <app-button variant="outline" size="md" (clicked)="printQueueQr()" class="mt-3">
                      <app-icon name="printer" [size]="16" slot="icon" ></app-icon>
                      Imprimir QR
                    </app-button>
                  </div>
                }
              </div>
            }
            @if (!queueLoading() && queueEntries().length > 0) {
              <div class="space-y-2 max-h-64 overflow-y-auto">
                @for (entry of queueEntries(); track entry; let i = $index) {
                  <div
                    class="p-3 border border-[var(--color-border)] rounded-lg transition-colors"
                    [ngClass]="entry.status === 'selected' ? 'bg-[var(--color-warning-light)] border-[var(--color-warning)]' : ''"
                    >
                    <div class="flex items-center justify-between">
                      <div class="flex items-center gap-3">
                        <span class="flex items-center justify-center w-8 h-8 rounded-full bg-[var(--color-primary-light)] text-[var(--color-primary)] text-sm font-bold">
                          {{ i + 1 }}
                        </span>
                        <div>
                          <p class="font-medium text-[var(--color-text-primary)]">
                            {{ entry.first_name }} {{ entry.last_name }}
                          </p>
                          <p class="text-xs text-[var(--color-neutral-600)]">
                            {{ entry.document_type }}: {{ entry.document_number }}
                          </p>
                          @if (entry.status === 'selected') {
                            <span class="inline-flex items-center px-2 py-0.5 text-xs font-bold text-[color:var(--vx-on-success,#fff)] bg-[var(--color-success-700)] rounded-full">
                              Seleccionado
                            </span>
                          }
                        </div>
                      </div>
                      <div class="flex gap-2">
                        @if (entry.status === 'waiting') {
                          <app-button
                            variant="primary"
                            size="md"
                            (clicked)="onSelectFromQueue(entry)"
                            >
                            Seleccionar
                          </app-button>
                        }
                        @if (entry.status === 'selected') {
                          <app-button
                            variant="outline"
                            size="md"
                            (clicked)="onReleaseFromQueue(entry)"
                            >
                            Liberar
                          </app-button>
                        }
                      </div>
                    </div>
                  </div>
                }
              </div>
            }
            <!-- QR Code section when queue has entries -->
            @if (!queueLoading() && queueEntries().length > 0 && queueQrData(); as qr2) {
              <div class="pt-4 border-t border-[var(--color-border)]">
                <details class="text-center">
                  <summary class="inline-flex items-center justify-center min-h-[44px] px-4 rounded-lg text-sm font-medium text-[var(--color-neutral-600)] cursor-pointer focus:outline-none focus-visible:ring-[3px] focus-visible:ring-[var(--color-primary)]">Mostrar QR de registro</summary>
                  <img [src]="qr2.qr_data_url" alt="QR Cola" class="mx-auto w-32 h-32 mt-2">
                  <p class="text-xs text-[var(--color-neutral-600)] mt-1">{{ qr2.url }}</p>
                  <app-button variant="outline" size="md" (clicked)="printQueueQr()" class="mt-2">
                    <app-icon name="printer" [size]="16" slot="icon" ></app-icon>
                    Imprimir QR
                  </app-button>
                </details>
              </div>
            }
          </div>
        }
    
      <!-- QUI-1320 — acciones en el pie fijo de app-modal: siempre visibles
           (celular y computador) aunque el formulario haga scroll. -->
      <div
        slot="footer"
        class="flex flex-wrap items-center justify-end gap-3"
        data-testid="pos-customer-modal-footer"
      >
        @if (currentStep() === 'search' && canUseFinalConsumer() && !customer()) {
          <app-button
            variant="outline-secondary"
            customClasses="sm:mr-auto"
            ariaLabel="Quitar el cliente y dejar la orden a nombre de Consumidor final"
            (clicked)="onUseFinalConsumer()"
            data-testid="pos-customer-modal-final-consumer"
          >
            <app-icon name="user-x" [size]="16" slot="icon"></app-icon>
            Cambiar a consumidor final
          </app-button>
        }
        @if (currentStep() === 'create') {
          <app-button variant="secondary" size="md" (clicked)="onCancel()">
            Cancelar
          </app-button>
          <app-button
            variant="primary"
            size="md"
            (clicked)="onSave()"
            [loading]="loading()"
            [disabled]="loading()"
            data-testid="pos-customer-modal-submit"
            >
            <app-icon name="save" [size]="16" slot="icon" ></app-icon>
            <!-- QUI-1255 (adenda 18:30): editar no puede decir «Crear»: el cajero duda si duplica la ficha. -->
            {{ customer() ? 'Guardar cambios' : 'Crear cliente' }}
          </app-button>
        }
      </div>
    </app-modal>

    <!-- Creación completa (canónica): razón social + datos fiscales DIAN -->
    <!-- QUI-1320 — mismas facilidades que el alta rápida: solo el nombre es obligatorio. -->
    <app-customer-modal
      [isOpen]="showFullCreate()"
      [customer]="null"
      [nameOnlyRequired]="true"
      [loading]="fullCreateLoading()"
      (closed)="onFullCreateClosed()"
      (save)="onFullCreateSave($event)"
      (addressData)="pendingFullCreateAddress.set($event)"
    ></app-customer-modal>
    `,
  styles: [`
    /* Stitch 11b (1)(2) — scope a11y del modal (shared/ fuera de alcance, se
       remapean vars heredadas en vez de tocar app-button/app-input): primary
       #2ecc71 -> success-700 (blanco encima pasa de 2.1 a ~5.0; tabs activos,
       outline y focus rings heredan el verde oscuro), text-secondary ->
       neutral-600 y text-muted -> neutral-500 (helpers/labels/placeholders de
       2.56 a >=4.8). Solo afecta a este subárbol. */
    .cm-aa-scope {
      --color-primary: var(--color-success-700);
      --color-text-secondary: var(--color-neutral-600);
      --color-text-muted: var(--color-neutral-500);
    }
  `] })
export class PosCustomerModalComponent {
  private destroyRef = inject(DestroyRef);
  readonly isOpen = input<boolean>(false);
  readonly customer = input<PosCustomer | null>(null);
  readonly openInQueueMode = input<boolean>(false);
  readonly queueEnabled = input<boolean>(false);
  /**
   * QUI-1320 — detalle de la orden: ofrece «Cambiar a consumidor final» en el
   * paso de búsqueda (la orden ya tiene un cliente). El POS no lo usa.
   */
  readonly canUseFinalConsumer = input<boolean>(false);
  /** Emitido al pulsar «Cambiar a consumidor final». */
  readonly useFinalConsumer = output<void>();
  /** QUI-1492 — ofrecer escanear o dar la tarjeta de fidelidad. */
  readonly loyaltyCard = input<boolean>(false);
  readonly loyaltyCardRequested = output<void>();
  readonly isOpenChange = output<boolean>();
  readonly closed = output<void>();
  readonly customerSelected = output<PosCustomer>();
  readonly customerCreated = output<PosCustomer>();
  readonly customerUpdated = output<PosCustomer>();

  readonly consentCopy = MARKETING_CONSENT_COPY;
  customerForm: FormGroup;
  readonly loading = signal(false);
  /** Name of the existing customer behind a `duplicate` field error. */
  private readonly duplicateOwnerName = signal<string | null>(null);
  /**
   * QUI-461b — existing customer a quick-create 409 pointed to. Cleared when
   * the cashier edits the flagged field or the modal closes/resets.
   */
  readonly existingCustomerMatch = signal<{
    id: number;
    field: DuplicateCustomerField;
    /** Registered in another store: by email it can be added to this one. */
    otherStore: boolean;
  } | null>(null);
  readonly useExistingLoading = signal(false);
  readonly otherStoreNotice =
    'Este cliente está registrado en otra tienda de la organización.';
  /** In-flight store lookup behind «Usar este cliente»; cancelled on reset. */
  private useExistingSub: Subscription | null = null;
  readonly currentStep = signal<'search' | 'create' | 'queue'>('search');
  readonly searchResults = signal<PosCustomer[]>([]);
  /** Última consulta enviada (filtra las líneas de sede cuando la búsqueda es por sede). */
  private readonly searchQuery = signal('');
  /** Resultados expandidos: una línea por establecimiento si el cliente tiene 2+. */
  readonly searchRows = computed(() =>
    buildCustomerEstablishmentRows(this.searchResults(), this.searchQuery()),
  );
  readonly searchPerformed = signal(false);
  readonly searching = signal(false);

  // Queue
  readonly queueEntries = signal<QueueEntry[]>([]);
  readonly queueLoading = signal(false);
  readonly queueQrData = signal<{ qr_data_url: string; url: string } | null>(null);

  /** Opciones del selector derivadas del catálogo compartido (single source of truth). */
  readonly documentTypeOptions = DOCUMENT_TYPES.map((opt) => ({
    value: opt.code,
    label: opt.label,
  }));

  /** Opciones de régimen tributario (clasificación fiscal del cliente). */
  readonly taxRegimeOptions = [
    { value: 'COMUN', label: 'Régimen común' },
    { value: 'SIMPLIFICADO', label: 'Régimen simplificado' },
    { value: 'GRAN_CONTRIBUYENTE', label: 'Gran contribuyente' },
  ];

  /** Opciones de tipo de persona. */
  readonly personTypeOptions = [
    { value: 'NATURAL', label: 'Persona natural' },
    { value: 'JURIDICA', label: 'Persona jurídica' },
  ];

  /** Tipo de documento seleccionado (reactivo a cambios del FormControl). */
  readonly selectedDocumentType = signal<DocumentTypeOption | undefined>(undefined);

  /** Tipo de persona (reactivo), para togglear nombre/apellido vs razón social. */
  readonly personTypeValue = signal<string>('');

  /**
   * `true` cuando la ficha cargada es JURIDICA con un `document_type`
   * distinto de NIT (dato guardado antes del candado, o corregido a mano).
   * El candado JURIDICA→NIT normalmente fuerza el valor a NIT y bloquea el
   * campo; en ese caso NO lo hace (ver el efecto que lo escribe, en el
   * constructor) para no reescribir en silencio una ficha real. La plantilla
   * usa esta señal para mostrar la advertencia visible.
   */
  readonly legalPersonDocumentTypeWarning = signal(false);

  /** Número de documento (reactivo), para derivar el DV automáticamente. */
  readonly documentNumberValue = signal<string>('');

  /**
   * DV derivado del NIT con módulo 11 (mismo criterio que
   * `invoice-create-page.component.ts`: "el DV nunca viaja tecleado, se
   * deriva del NIT"). Sólo aplica cuando el tipo elegido es NIT.
   */
  readonly computedVerificationDigit = computed(() => {
    if (this.selectedDocumentType()?.code !== 'NIT') return null;
    return computeNitDv(this.documentNumberValue());
  });

  /** Placeholder dinámico para el input de número de documento. */
  readonly documentNumberPlaceholder = computed(() => {
    const type = this.selectedDocumentType();
    return type?.placeholder ?? '12345678';
  });

  /**
   * QUI-724 — helper text para el campo de número de documento.
   * Muestra el rango esperado del tipo seleccionado (p. ej. "CC: 6-10 dígitos")
   * y un contador en vivo "X / Y" para que el cashier sepa cuándo está completo.
   * Si no hay tipo seleccionado, muestra un texto genérico.
   */
  readonly documentNumberMin = signal<number | null>(null);
  readonly documentNumberMax = signal<number | null>(null);
  readonly documentNumberIsAlphanumeric = signal<boolean>(false);
  readonly documentNumberLength = signal<number>(0);
  readonly documentNumberHint = computed(() => {
    const type = this.selectedDocumentType();
    if (!type) {
      return this.documentHint() ?? 'Opcional';
    }
    const min = this.documentNumberMin() ?? 0;
    const max = this.documentNumberMax() ?? 0;
    const len = this.documentNumberLength();
    const remaining = Math.max(0, min - len);
    const isAlphanumeric = this.documentNumberIsAlphanumeric();

    if (min === max) {
      return `${type.label}: exactamente ${min} caracteres${isAlphanumeric ? ' alfanuméricos' : ' (solo dígitos)'} (${len} / ${min})`;
    }

    if (min > 0 && len < min) {
      const charWord = isAlphanumeric ? 'caracteres alfanuméricos' : 'dígitos';
      const verb = remaining === 1 ? 'falta' : 'faltan';
      return `${type.label}: ${verb} ${remaining} ${charWord} (llevas ${len} / ${min}–${max})`;
    }

    if (min > 0) {
      return `${type.label}: ${len} caracteres en el rango válido (${min}–${max})`;
    }

    return `${type.label}: hasta ${max} caracteres (${len} digitados)`;
  });

  // Document lookup
  readonly lookupQuery = signal('');
  readonly lookupResult = signal<PosCustomer | null>(null);
  readonly lookupPerformed = signal(false);
  readonly lookupLoading = signal(false);
  /** Consulta en fuentes públicas (RUES, SECOP, RNT; sólo tras un no-encontrado local). */
  readonly externalResult = signal<ExternalCustomerLookupResult | null>(null);
  readonly externalLoading = signal(false);
  /** Consultas en vuelo de la búsqueda avanzada; se cortan al cambiar el número. */
  private lookupSub = new Subscription();

  /** Salto a creación completa (app-customer-modal canónico). */
  readonly showFullCreate = signal(false);
  readonly fullCreateLoading = signal(false);
  readonly pendingFullCreateAddress = signal<AddressPayload | null>(null);

  readonly modalTitle = computed(() =>
    this.customer()
      ? 'Editar Cliente'
      : this.currentStep() === 'search'
        ? 'Buscar Cliente'
        : this.currentStep() === 'queue'
          ? 'Cola de Clientes'
          : 'Crear Cliente Rápido',
  );
  readonly modalSubtitle = computed(() =>
    this.customer()
      ? 'Edita la información del cliente seleccionado'
      : this.currentStep() === 'search'
        ? 'Busca un cliente existente o crea uno nuevo'
        : this.currentStep() === 'queue'
          ? 'Selecciona un cliente de la cola de espera'
          : 'Agrega un nuevo cliente para la venta actual',
  );
private searchSubject$ = new Subject<string>(); // LEGÍTIMO — switchMap search stream
  private hostRef = inject(ElementRef);
  private dialogService = inject(DialogService);
  private fb = inject(FormBuilder);
  private customerService = inject(PosCustomerService);
  private customersService = inject(CustomersService);
  private toastService = inject(ToastService);
  private storeContextService = inject(StoreContextService);
  private queueService = inject(PosQueueService);
  private documentPrint = inject(DocumentPrintService);
  private settingsFacade = inject(StoreSettingsFacade);

  /** Tipo de documento elegido (señal espejo del FormControl). */
  private readonly documentTypeCode = signal<string>('');
  /**
   * cod-auto-invoicing S4 — el documento nunca es obligatorio por sí solo:
   * un número exige su tipo. QUI-1320: el número ya no se exige al elegir el
   * tipo (el selector no vuelve a vacío y el cajero quedaba atrapado); un tipo
   * sin número no viaja (ver onSave) y el aviso de factura lo señala.
   */
  readonly documentRequirement = computed(() =>
    customerDocumentRequirement(this.documentTypeCode(), this.documentNumberValue()),
  );
  /**
   * QUI-997 — régimen tributario y tipo de persona sólo se exigen cuando el
   * cliente trae un documento propio. Sin documento (o con el genérico
   * 222222222222) es un consumidor final y no lleva datos tributarios; el
   * backend ya los trata como opcionales.
   */
  readonly taxDataRequired = computed(() => {
    const number = this.documentNumberValue().trim();
    return number !== '' && number !== CONSUMIDOR_FINAL_DOCUMENT;
  });
  /** Emisión automática de factura electrónica en el POS. */
  private readonly autoEmit = computed(() =>
    Boolean(this.settingsFacade.settings()?.invoicing?.pos?.auto_emit ?? false),
  );
  /** Con emisión automática encendida se avisa que sin documento sale a Consumidor final. */
  readonly documentHint = computed(() => customerDocumentHint(this.autoEmit()));

  /** Foto del formulario (getRawValue) como señal: los computed no leen el form. */
  private readonly formSnapshot = signal<Record<string, unknown>>({});

  /**
   * QUI-1320 — aviso de factura electrónica. Aplica cuando la tienda emite
   * sola en el POS o cuando el cajero empezó a llenar datos fiscales
   * (documento, tipo de persona o régimen); si faltan datos, dice cuáles y
   * que la venta sale a Consumidor final. Nunca bloquea el guardado.
   */
  readonly invoiceWarning = computed(() => {
    const v = this.formSnapshot();
    const text = (key: string) => String(v[key] ?? '').trim();
    const applies =
      this.autoEmit() ||
      !!text('documentNumber') ||
      !!text('documentType') ||
      !!text('personType') ||
      !!text('taxRegime');
    if (!applies) return null;
    return electronicInvoiceWarning({
      personType: text('personType'),
      firstName: text('firstName'),
      lastName: text('lastName'),
      legalName: text('legalName'),
      documentType: text('documentType'),
      documentNumber: text('documentNumber'),
    });
  });

  constructor() {
    this.customerForm = this.createCustomerForm();
    this.setupSearchSubscription();

    // getRawValue: incluye el tipo de documento bloqueado (disabled) en NIT.
    this.formSnapshot.set(this.customerForm.getRawValue());
    this.customerForm.valueChanges
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe(() => this.formSnapshot.set(this.customerForm.getRawValue()));

    // Bridge document_type valueChanges -> signal (Zoneless-safe reactive read).
    const documentTypeControl = this.customerForm.controls['documentType'];
    const documentTypeValue = toSignal(documentTypeControl.valueChanges, {
      initialValue: documentTypeControl.value as string | null,
    });

    // Mantener `selectedDocumentType` sincronizado con el FormControl.
    effect(() => {
      const code = documentTypeValue();
      this.documentTypeCode.set(code ?? '');
      this.selectedDocumentType.set(findDocumentType(code));
    });

    // Tipo requerido sólo cuando hay número sin tipo (ver documentRequirement).
    effect(() => {
      const { typeRequired } = this.documentRequirement();
      const typeCtrl = this.customerForm.controls['documentType'];
      typeCtrl.setValidators(typeRequired ? [Validators.required] : []);
      typeCtrl.updateValueAndValidity({ emitEvent: false });
    });

    // Datos tributarios requeridos sólo con documento propio (consumidor final no).
    effect(() => {
      const required = this.taxDataRequired();
      for (const name of ['taxRegime', 'personType']) {
        const ctrl = this.customerForm.controls[name];
        ctrl.setValidators(required ? [Validators.required] : []);
        ctrl.updateValueAndValidity({ emitEvent: false });
      }
    });

    // Validadores dinámicos del número de documento según el tipo elegido.
    // QUI-1320: el número es opcional; el formato se valida si se escribe.
    effect(() => {
      const ctrl = this.customerForm.controls['documentNumber'];
      const type = this.selectedDocumentType();
      if (type) {
        ctrl.setValidators([
          Validators.pattern(type.regex),
          Validators.maxLength(type.maxLength),
        ]);
        // Mirror catalog min/max so the helper text can show "X / Y" live.
        const min = extractDocTypeMin(type.regex);
        this.documentNumberMin.set(min);
        this.documentNumberMax.set(type.maxLength);
        this.documentNumberIsAlphanumeric.set(isAlphanumericRegex(type.regex));
      } else {
        ctrl.setValidators([]);
        this.documentNumberMin.set(null);
        this.documentNumberMax.set(null);
        this.documentNumberIsAlphanumeric.set(false);
      }
      ctrl.updateValueAndValidity({ emitEvent: false });
    });

    // Live counter for the helper text — updates as the cashier types. Se
    // reutiliza para alimentar `documentNumberValue` (DV derivado en vivo).
    this.customerForm.controls['documentNumber'].valueChanges
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((v: string | null) => {
        this.documentNumberLength.set((v ?? '').length);
        this.documentNumberValue.set(v ?? '');
      });

    // Bridge person_type valueChanges -> signal (para swap jurídica/natural).
    const personTypeControl = this.customerForm.controls['personType'];
    const personTypeSignalValue = toSignal(personTypeControl.valueChanges, {
      initialValue: personTypeControl.value as string | null,
    });

    effect(() => {
      this.personTypeValue.set(personTypeSignalValue() ?? '');
      this.applyPersonTypeValidators();
    });

    // Persona jurídica en Colombia sólo tiene NIT (nunca CC): se fija y se
    // bloquea el selector (mismo criterio que
    // customer-modal.component.ts). Natural puede conservar un NIT si el
    // usuario lo dejó así explícitamente (autónomo con RUT), así que sólo se
    // libera el candado en esa dirección, nunca se cambia el valor.
    effect(() => {
      const isJuridica = this.personTypeValue() === 'JURIDICA';
      const docTypeCtrl = this.customerForm.controls['documentType'];
      const loadedCustomer = this.customer();
      // P2 — una ficha JURIDICA vieja pudo quedar guardada con CC (dato de
      // antes de este candado, o corregido a mano). Si el estado actual
      // coincide EXACTO con lo que la ficha ya traía guardado, no es una
      // elección en vivo — es el `patchValue` de `populateFormForEdit` — y
      // forzar NIT aquí la reescribiría en silencio. Se respeta el dato, se
      // avisa (`legalPersonDocumentTypeWarning`), y el campo queda editable
      // para que el usuario lo corrija (el backend rechaza la combinación
      // incoherente si se toca).
      const isLoadedInconsistentJuridica =
        isJuridica &&
        docTypeCtrl.value !== 'NIT' &&
        loadedCustomer?.person_type === 'JURIDICA' &&
        loadedCustomer?.document_type === docTypeCtrl.value;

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

    // If customer is provided, populate form for editing
    effect(() => {
      if (this.customer()) {
        this.populateFormForEdit();
        this.currentStep.set('create');
      }
    });

    effect(() => {
      if (this.openInQueueMode() && this.queueEnabled() && this.isOpen()) {
        this.switchToQueueMode();
      }
    });
  }

  /**
   * QUI-1320 — crear y editar comparten reglas: solo el nombre (o la razón
   * social) es obligatorio. Correo, apellido y teléfono son recomendados y se
   * validan sólo si se escriben (QUI-1085 ya lo hacía al editar). El backend
   * trata un correo vacío como «sin correo» al crear y «sin cambio» al editar.
   */
  private createCustomerForm(): FormGroup {
    return this.fb.group({
      email: ['', [Validators.email]],
      firstName: ['', [Validators.required, Validators.minLength(2)]],
      lastName: ['', [Validators.minLength(2)]],
      phone: ['', [Validators.pattern(/^\d{10}$/)]],
      documentType: [''],
      documentNumber: [''],
      // Requeridos sólo con documento propio: ver `taxDataRequired`.
      taxRegime: [''],
      personType: [''],
      // Razón social (JURIDICA). Validators reales los pone
      // `applyPersonTypeValidators()` según person_type — ver constructor.
      legalName: ['', [Validators.maxLength(255)]],
      isWithholdingAgent: [false],
      // QUI-1217 — nonNullable: reset() vuelve al valor por defecto (aceptado).
      contact_consent: this.fb.nonNullable.control(MARKETING_CONSENT_DEFAULT),
      smart_ads_consent: this.fb.nonNullable.control(MARKETING_CONSENT_DEFAULT) });
  }

  /**
   * Alterna requerido first_name/last_name <-> legal_name según person_type
   * (mismo criterio que el backend `JuridicaNameRule`: jurídica exige razón
   * social y prohíbe nombre/apellido; natural es al revés).
   */
  private applyPersonTypeValidators(): void {
    const isJuridica = this.personTypeValue() === 'JURIDICA';
    const first = this.customerForm.controls['firstName'];
    const last = this.customerForm.controls['lastName'];
    const legal = this.customerForm.controls['legalName'];

    if (isJuridica) {
      first.clearValidators();
      last.clearValidators();
      first.setValue(null, { emitEvent: false });
      last.setValue(null, { emitEvent: false });
      legal.setValidators([Validators.required, Validators.maxLength(255)]);
    } else {
      legal.clearValidators();
      legal.setValue(null, { emitEvent: false });
      first.setValidators([Validators.required, Validators.minLength(2)]);
      // QUI-1320 — el apellido es recomendado, nunca obligatorio.
      last.setValidators([Validators.minLength(2)]);
    }

    first.updateValueAndValidity({ emitEvent: false });
    last.updateValueAndValidity({ emitEvent: false });
    legal.updateValueAndValidity({ emitEvent: false });
  }

  /**
   * QUI-1266 — sin `distinctUntilChanged`: este stream sobrevive al cierre del
   * modal y, con él, volver a buscar el mismo número no consultaba hasta
   * refrescar la página. `app-inputsearch` ya aplica debounce y filtra repetidos
   * (se recrea en cada apertura, ver template); el `switchMap` descarta la
   * respuesta de la búsqueda anterior.
   */
  private setupSearchSubscription(): void {
    this.searchSubject$
      .pipe(
        switchMap((query) => {
          this.searchResults.set([]);
          this.searchQuery.set(query.trim());
          if (!query.trim()) return of(null);
          this.searching.set(true);
          return this.customerService
            .searchCustomers({ query, limit: 10 })
            .pipe(
              map((response) => response.data || []),
              catchError(() => of([] as PosCustomer[])),
            );
        }),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe((customers) => {
        this.searchResults.set(customers ?? []);
        this.searchPerformed.set(customers !== null);
        this.searching.set(false);
      });
  }

  onSearch(query: string): void {
    this.searchSubject$.next(query);
  }

  selectCustomer(customer: PosCustomer): void {
    this.customerSelected.emit(customer);
    this.onModalClosed();
  }

  /** Elige una línea del listado: el cliente viaja con su establecimiento si la línea lo tiene. */
  selectRow(row: CustomerEstablishmentRow<PosCustomer>): void {
    this.selectCustomer(customerFromEstablishmentRow(row));
  }

  establishmentText(establishment: EstablishmentLike | null): string {
    return establishmentSummary(establishment);
  }

  switchToCreateMode(): void {
    this.currentStep.set('create');
  }

  onDocumentLookup(): void {
    const doc = this.lookupQuery().trim();
    if (doc.length < 5 || this.lookupLoading()) return;

    this.clearLookup();
    this.lookupLoading.set(true);

    const lookup = this.customerService
      .lookupByDocument(doc)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (result) => {
          this.lookupResult.set(result);
          this.lookupPerformed.set(true);
          this.lookupLoading.set(false);
          if (!result) this.lookupExternal(doc);
        },
        error: () => {
          this.lookupResult.set(null);
          this.lookupPerformed.set(true);
          this.lookupLoading.set(false);
          this.lookupExternal(doc);
        } });
    this.lookupSub.add(lookup);
  }

  onLookupQueryChange(value: string): void {
    this.lookupQuery.set(value);
    this.clearLookup();
  }

  /** QUI-1266 — corta lo que esté en vuelo y borra el resultado anterior de la búsqueda avanzada. */
  private clearLookup(): void {
    this.lookupSub.unsubscribe();
    this.lookupSub = new Subscription();
    this.lookupResult.set(null);
    this.lookupPerformed.set(false);
    this.lookupLoading.set(false);
    this.externalResult.set(null);
    this.externalLoading.set(false);
  }

  /** Una sola consulta a fuentes públicas por búsqueda; el service nunca lanza. */
  private lookupExternal(doc: string): void {
    this.externalLoading.set(true);
    const external = this.customersService
      .lookupExternalByDocument(doc)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((res) => {
        this.externalResult.set(res);
        this.externalLoading.set(false);
      });
    this.lookupSub.add(external);
  }

  createFromExternal(): void {
    const identity = this.externalResult()?.identity;
    if (!identity) return;
    const prefill = ruesIdentityToPrefill(identity);
    const juridica = identity.person_type === 'JURIDICA';
    this.currentStep.set('create');
    this.customerForm.patchValue({
      documentType: prefill.document_type ?? '',
      documentNumber: prefill.document_number ?? '',
      personType: identity.person_type,
      legalName: juridica ? (prefill.legal_name ?? '') : '',
      firstName: juridica ? '' : (prefill.first_name ?? ''),
      lastName: juridica ? '' : (prefill.last_name ?? ''),
    });
  }

  createFromLookup(): void {
    this.currentStep.set('create');
    this.customerForm.patchValue({
      documentNumber: this.lookupQuery() });
  }

  private populateFormForEdit(): void {
    if (this.customer()) {
      this.customerForm.patchValue({
        email: this.customer()!.email,
        firstName: this.customer()!.first_name,
        lastName: this.customer()!.last_name,
        phone: this.customer()!.phone || '',
        documentType: this.customer()!.document_type || '',
        documentNumber: this.customer()!.document_number || '',
        taxRegime: this.customer()!.tax_regime || '',
        personType: this.customer()!.person_type || '',
        // Sin esto, editar un cliente JURIDICA lo degradaba a natural: el
        // patch nunca traía legal_name, así que el submit salía sin razón
        // social (root cause del incidente Óptica Panorama SAS).
        legalName: this.customer()!.legal_name || '',
        isWithholdingAgent: this.customer()!.is_withholding_agent ?? false,
        contact_consent:
          this.customer()!.contact_consent ?? MARKETING_CONSENT_DEFAULT,
        smart_ads_consent:
          this.customer()!.smart_ads_consent ?? MARKETING_CONSENT_DEFAULT });
    }
  }

  switchToSearchMode(): void {
    this.currentStep.set('search');
    this.customerForm.reset();
    this.searchSubject$.next('');
    this.lookupQuery.set('');
    this.clearLookup();
  }

  /** Plain methods (not computed): read the row fresh on each CD run. */
  displayName(customer: PosCustomer): string {
    if (customer.person_type === 'JURIDICA' && customer.legal_name?.trim()) {
      return customer.legal_name.trim();
    }
    const full = `${customer.first_name || ''} ${customer.last_name || ''}`.trim();
    return full || customer.legal_name?.trim() || customer.email || 'Sin nombre';
  }

  documentLine(customer: PosCustomer): string {
    const doc = [customer.document_type, customer.document_number]
      .filter((part) => !!part?.trim())
      .join(' ');
    return doc.trim();
  }

  getFieldError(fieldName: string): string | undefined {
    const field = this.customerForm.get(fieldName);
    if (field && field.errors && field.touched) {
      if (field.errors['required']) {
        switch (fieldName) {
          case 'phone':
            return 'El teléfono es requerido';
          case 'email':
            return 'El correo es requerido';
          case 'firstName':
            return 'El nombre es requerido';
          case 'lastName':
            return 'El apellido es requerido';
          case 'documentType':
            return 'Selecciona un tipo de documento';
          case 'documentNumber':
            return 'El número de documento es requerido';
          case 'taxRegime':
            return 'Selecciona un régimen tributario';
          case 'personType':
            return 'Selecciona un tipo de persona';
          case 'legalName':
            return 'La razón social es requerida';
          default:
            return 'Este campo es requerido';
        }
      }
      if (field.errors['duplicate']) {
        const owner = this.duplicateOwnerName();
        const base =
          fieldName === 'email'
            ? 'Este correo ya pertenece a otro cliente'
            : 'Este documento ya pertenece a otro cliente';
        return owner ? `${base} (${owner})` : base;
      }
      if (field.errors['email']) {
        return 'Email inválido';
      }
      if (field.errors['minlength']) {
        return `Mínimo ${field.errors['minlength'].requiredLength} caracteres`;
      }
      if (field.errors['pattern']) {
        switch (fieldName) {
          case 'phone':
            return 'El teléfono debe tener 10 dígitos';
          case 'documentNumber': {
            const format = this.selectedDocumentType()?.format;
            return `El formato del documento no es válido${format ? `: ${format}` : ''}`;
          }
          default:
            return 'Formato inválido';
        }
      }
    }
    return undefined;
  }

  onFieldBlur(fieldName: string): void {
    const field = this.customerForm.get(fieldName);
    if (field) {
      field.markAsTouched();
    }
  }

  onCancel(): void {
    this.customerForm.reset();
    this.onModalClosed();
    this.isOpenChange.emit(false);
  }

  /** QUI-1320 — detalle de la orden: devolverla a Consumidor final. */
  onUseFinalConsumer(): void {
    this.useFinalConsumer.emit();
    this.onModalClosed();
  }

  onSave(): void {
    if (!this.customerForm.valid) {
      this.markFormGroupTouched();
      this.focusFirstInvalidField();
      return;
    }

    this.loading.set(true);

    // getRawValue() (no .value): documentType puede estar disabled+locked en
    // NIT cuando person_type=JURIDICA (ver efecto de bloqueo en el
    // constructor); .value la omitiría y el payload perdería el tipo.
    const formData = this.customerForm.getRawValue();
    const isJuridica = formData.personType === 'JURIDICA';
    const documentType = formData.documentType || undefined;
    const documentNumber = formData.documentNumber || undefined;
    // A.8 — el DV nunca viaja tecleado: se recalcula fresco al guardar con
    // el mismo módulo 11 compartido (computeNitDv), sólo para NIT.
    const verificationDigit =
      documentType === 'NIT' && documentNumber
        ? (computeNitDv(documentNumber) ?? undefined)
        : undefined;

    const customerData: CreatePosCustomerRequest = {
      // QUI-1320 — vacío viaja ausente: el cliente se crea sin correo.
      email: String(formData.email ?? '').trim() || undefined,
      // Jurídica: first_name vacío satisface el tipado no-opcional Y la
      // regla backend JuridicaNameRule (exige legal_name, prohíbe
      // first/last_name). Ver apps/backend/.../juridica-name.validator.ts.
      first_name: isJuridica ? '' : formData.firstName,
      // QUI-1262: al editar, un apellido vaciado viaja como '' (lo borra); si
      // no viajara, el backend conservaría el anterior.
      last_name: isJuridica
        ? undefined
        : formData.lastName || (this.customer() ? '' : undefined),
      legal_name: isJuridica ? formData.legalName || undefined : undefined,
      phone: formData.phone || undefined,
      // QUI-1320 — un tipo sin número (p. ej. el NIT que pone solo la persona
      // jurídica) no viaja: sin número el cliente no tiene documento.
      document_type: documentNumber ? documentType : undefined,
      document_number: documentNumber,
      verification_digit: verificationDigit,
      // Mapeo camelCase (form) -> snake_case (request backend).
      tax_regime: formData.taxRegime || undefined,
      person_type: formData.personType || undefined,
      is_withholding_agent: formData.isWithholdingAgent ?? false };

    // QUI-1217 — solo viajan los permisos tocados, al crear y al editar: un
    // interruptor sin tocar deja el valor guardado o «sin dato» (decisión 7C).
    const consentControls = this.customerForm.controls;
    if (consentControls['contact_consent'].dirty) {
      customerData.contact_consent = !!formData.contact_consent;
    }
    if (consentControls['smart_ads_consent'].dirty) {
      customerData.smart_ads_consent = !!formData.smart_ads_consent;
    }
    if (
      customerData.contact_consent !== undefined ||
      customerData.smart_ads_consent !== undefined
    ) {
      customerData.consent_source = 'pos';
    }

    if (this.customer()) {
      // Update existing customer
      this.customerService
        .updateCustomer(this.customer()!.id, customerData, this.customer()!)
        .pipe(takeUntilDestroyed(this.destroyRef))
        .subscribe({
          next: (updatedCustomer) => {
            this.loading.set(false);
            this.customerUpdated.emit(updatedCustomer);
            this.onModalClosed();
          },
          error: (error: unknown) => {
            this.loading.set(false);
            this.toastService.error(
              translateCustomerError(
                error,
                'No se pudo actualizar el cliente. Revisa los datos e intenta de nuevo.',
              ),
            );
          } });
    } else {
      // Create new customer
      this.customerService
        .createCustomer(customerData)
        .pipe(takeUntilDestroyed(this.destroyRef))
        .subscribe({
          next: (newCustomer) => {
            this.loading.set(false);
            this.customerCreated.emit(newCustomer);
            this.onModalClosed();
          },
          error: (error: unknown) => {
            this.loading.set(false);
            this.showCreateError(error);
          } });
    }
  }

  /**
   * QUI-461 — a failed quick-create must never be silent: toast with the real
   * reason and, on a duplicate email/document 409, flag that field. Angular
   * clears the `duplicate` error as soon as the cashier edits the value.
   */
  private showCreateError(error: unknown): void {
    const resolved = resolveCustomerSaveError(error);
    this.toastService.error(resolved.message);
    if (!resolved.duplicateField) return;
    const control = this.customerForm.get(resolved.duplicateField);
    if (!control) return;
    this.duplicateOwnerName.set(resolved.existingCustomerName);
    control.setErrors({ ...(control.errors ?? {}), duplicate: true });
    control.markAsTouched();
    if (resolved.existingCustomerId !== null) {
      const field = resolved.duplicateField;
      this.cancelUseExisting();
      this.existingCustomerMatch.set({
        id: resolved.existingCustomerId,
        field,
        otherStore: resolved.inStore === false,
      });
      // Editing the flagged value drops the `duplicate` error: drop the offer too.
      control.valueChanges
        .pipe(take(1), takeUntilDestroyed(this.destroyRef))
        .subscribe(() => {
          if (this.existingCustomerMatch()?.field === field) {
            this.cancelUseExisting();
            this.existingCustomerMatch.set(null);
          }
        });
    }
  }

  /**
   * QUI-461b — select the customer the 409 pointed to, exactly as if the
   * cashier had searched and picked it. Only customers of this store can be
   * picked (`GET /store/customers/:id`): one of another store would fail later
   * at checkout or when editing the order, so the notice explains it instead.
   */
  useExistingCustomer(): void {
    const match = this.existingCustomerMatch();
    if (!match || match.otherStore || this.useExistingLoading()) return;
    this.useExistingLoading.set(true);
    this.useExistingSub = this.customerService
      .lookupCustomerById(match.id)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((result) => {
        this.useExistingLoading.set(false);
        this.useExistingSub = null;
        // Closed, reset or edited meanwhile: a late answer must not select.
        if (this.existingCustomerMatch() !== match) return;
        if (result.status === 'found') {
          this.selectCustomer(result.customer);
        } else if (result.status === 'not_found') {
          this.existingCustomerMatch.set({ ...match, otherStore: true });
        } else {
          this.toastService.error('No se pudo cargar el cliente. Intenta de nuevo.');
        }
      });
  }

  /**
   * QUI-1265 — the email belongs to a customer of another store: `resolve` links
   * that customer to this store (no duplicate) and it is selected for the sale.
   */
  addExistingToStore(): void {
    const match = this.existingCustomerMatch();
    const email = String(this.customerForm.get('email')?.value ?? '').trim();
    if (!match?.otherStore || match.field !== 'email' || !email) return;
    if (this.useExistingLoading()) return;
    this.useExistingLoading.set(true);
    this.useExistingSub = this.customerService
      .resolveCustomer({ email } as CreatePosCustomerRequest)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: ({ customer }) => {
          this.useExistingLoading.set(false);
          this.useExistingSub = null;
          if (this.existingCustomerMatch() !== match) return;
          this.selectCustomer(customer);
        },
        error: (error: unknown) => {
          this.useExistingLoading.set(false);
          this.useExistingSub = null;
          this.toastService.error(
            resolveCustomerSaveError(
              error,
              'No se pudo agregar el cliente a esta tienda. Intenta de nuevo.',
            ).message,
          );
        },
      });
  }

  private cancelUseExisting(): void {
    this.useExistingSub?.unsubscribe();
    this.useExistingSub = null;
    this.useExistingLoading.set(false);
  }

  private markFormGroupTouched(): void {
    Object.keys(this.customerForm.controls).forEach((key) => {
      const control = this.customerForm.get(key);
      if (control) {
        control.markAsTouched();
      }
    });
  }

  /**
   * Stitch paso 4 — business decision "errores por campo con foco al primer
   * error": tras marcar touched, mueve el foco al primer campo inválido del
   * formulario (DOM order = orden del form). Solo presentación/a11y: no cambia
   * validaciones ni el contrato del servicio.
   */
  private focusFirstInvalidField(): void {
    // Review PR #824: diferir un frame para que .ng-invalid se aplique en
    // el siguiente ciclo CD (Zoneless) antes de buscar el campo inválido.
    requestAnimationFrame(() => {
      const root = this.hostRef.nativeElement as HTMLElement;
      const invalidControl = root.querySelector(
        'app-input.ng-invalid, app-selector.ng-invalid',
      );
      const focusable = invalidControl?.querySelector(
        'input, select, textarea, button',
      ) as HTMLElement | null;
      focusable?.focus();
    });
  }

  // Queue methods

  switchToQueueMode(): void {
    this.currentStep.set('queue');
    this.loadQueueData();
  }

  private loadQueueData(): void {
    this.queueLoading.set(true);
    this.queueService.loadQueue().pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
      next: (entries) => {
        this.queueEntries.set(entries);
        this.queueLoading.set(false);
      },
      error: () => {
        this.queueEntries.set([]);
        this.queueLoading.set(false);
      } });

    if (!this.queueQrData()) {
      this.queueService.getQrCode().pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
        next: (data) => this.queueQrData.set(data),
        error: () => {} });
    }
  }

  onSelectFromQueue(entry: QueueEntry): void {
    this.queueService.selectEntry(entry.id).pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
      next: (selected) => {
        // Map queue entry to PosCustomer format and emit
        const customer: PosCustomer = {
          id: 0,
          email: entry.email || '',
          first_name: entry.first_name,
          last_name: entry.last_name,
          name: `${entry.first_name} ${entry.last_name}`,
          phone: entry.phone,
          document_type: entry.document_type,
          document_number: entry.document_number,
          created_at: new Date(),
          updated_at: new Date(),
          queueEntryId: entry.id,
          fromQueue: true };
        this.customerSelected.emit(customer);
        this.onModalClosed();
      },
      error: () => {} });
  }

  onReleaseFromQueue(entry: QueueEntry): void {
    this.queueService.releaseEntry(entry.id).pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
      next: () => this.loadQueueData(),
      error: () => {} });
  }

  printQueueQr(): void {
    const queueQrData = this.queueQrData();
    if (!queueQrData) return;
    const esc = (value: string): string =>
      value
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
    const body = `
      <div class="queue-qr">
        <h2>Registro en Cola Virtual</h2>
        <img src="${esc(queueQrData.qr_data_url)}" alt="QR Cola">
        <p>${esc(queueQrData.url)}</p>
      </div>
    `;
    void this.documentPrint
      .print({
        document: 'pos_ticket',
        body,
        title: 'QR Cola Virtual',
        styles: `
          .queue-qr { text-align: center; font-family: sans-serif; }
          .queue-qr h2 { font-size: 14px; margin: 0 0 8px; overflow-wrap: anywhere; }
          .queue-qr img { width: 100%; max-width: 100%; height: auto; }
          .queue-qr p { font-size: 10px; color: #000; margin: 6px 0 0; overflow-wrap: anywhere; word-break: break-all; }
        `,
        trigger: 'explicit',
      })
      .catch((error: unknown) => {
        console.error('Error printing queue QR:', error);
        this.toastService.error('Error al imprimir el QR');
      });
  }

  // queueEnabled is now an @Input from the parent POS component

  onFullCreateClosed(): void {
    this.showFullCreate.set(false);
    this.pendingFullCreateAddress.set(null);
  }

  /**
   * Guarda lo capturado en la creación completa: mismo endpoint que el
   * quick-create (`POST /store/customers`) con el DTO fiscal extendido →
   * emite `customerCreated` (mismo output que el quick-create) y cierra.
   * En error, toast + modal abierto para corregir.
   */
  onFullCreateSave(data: CreateCustomerRequest): void {
    this.fullCreateLoading.set(true);
    const request: CreatePosCustomerRequest = {
      email: data.email,
      first_name: data.first_name,
      last_name: data.last_name || undefined,
      phone: data.phone || undefined,
      document_type: data.document_type || undefined,
      document_number: data.document_number || undefined,
      legal_name: data.legal_name || undefined,
      verification_digit: data.verification_digit || undefined,
      ciiu_code: data.ciiu_code || undefined,
      fiscal_responsibilities: data.fiscal_responsibilities ?? undefined,
      tax_regime: data.tax_regime ?? undefined,
      person_type: data.person_type ?? undefined,
      is_withholding_agent: data.is_withholding_agent ?? false,
    };
    this.customerService
      .createCustomer(request)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (created) => {
          // Hotfix pos-direccion-cliente (H5): la dirección escrita en la
          // creación completa llega al pedido. El cliente se emite cuando la
          // dirección ya quedó guardada (con su id), nunca antes con
          // `addresses: []`.
          this.persistFullCreateAddress(created.id, (address) => {
            this.fullCreateLoading.set(false);
            this.showFullCreate.set(false);
            this.pendingFullCreateAddress.set(null);
            this.customerCreated.emit(address
              ? { ...created, addresses: [...(created.addresses ?? []), address] }
              : created);
            this.onModalClosed();
          });
        },
        error: (error: unknown) => {
          this.fullCreateLoading.set(false);
          const resolved = resolveCustomerSaveError(error);
          if (
            resolved.duplicateField === 'email' &&
            resolved.inStore === false &&
            request.email
          ) {
            void this.offerFullCreateAddToStore(
              request.email,
              resolved.existingCustomerName,
            );
            return;
          }
          this.toastService.error(resolved.message);
        },
      });
  }

  /**
   * QUI-1265 — creación completa con el correo de un cliente de otra tienda:
   * ofrece agregarlo a esta (sin duplicarlo) y lo selecciona para la venta, con
   * la dirección que el cajero escribió. Cancelar deja el formulario abierto.
   */
  private async offerFullCreateAddToStore(
    email: string,
    name: string | null,
  ): Promise<void> {
    const accepted = await this.dialogService.confirm({
      title: 'Este cliente ya existe',
      message: `El correo ${email} ya es de ${name ?? 'un cliente'} en otra tienda de la organización. Agrégalo a esta tienda para usarlo aquí: no se creará un cliente duplicado.`,
      confirmText: 'Agregar a esta tienda',
      cancelText: 'Cancelar',
    });
    if (!accepted || this.fullCreateLoading()) return;
    this.fullCreateLoading.set(true);
    this.customerService
      .resolveCustomer({ email } as CreatePosCustomerRequest)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: ({ customer }) =>
          this.persistFullCreateAddress(customer.id, (address) => {
            this.fullCreateLoading.set(false);
            this.selectCustomer(
              address
                ? { ...customer, addresses: [...(customer.addresses ?? []), address] }
                : customer,
            );
          }, 'Cliente agregado a esta tienda, pero no se pudo guardar la dirección.'),
        error: (error: unknown) => {
          this.fullCreateLoading.set(false);
          this.toastService.error(
            resolveCustomerSaveError(
              error,
              'No se pudo agregar el cliente a esta tienda. Intenta de nuevo.',
            ).message,
          );
        },
      });
  }

  /**
   * Persiste la dirección capturada en la creación completa
   * (`POST /store/addresses`). Best-effort: el cliente ya quedó creado; un
   * fallo aquí solo avisa por toast. `done` recibe la dirección guardada (o
   * `null` si no había o falló) para emitir el cliente con ella. Mismo mapeo
   * que `order-details-page.persistChangeCustomerAddress`.
   */
  private persistFullCreateAddress(
    customerId: number,
    done: (address: PosCustomerAddress | null) => void,
    failureMessage = 'Cliente creado, pero no se pudo guardar la dirección.',
  ): void {
    const addr = this.pendingFullCreateAddress();
    this.pendingFullCreateAddress.set(null);
    if (!addr?.address_line1 || !addr.city) {
      done(null);
      return;
    }
    this.customersService
      .createCustomerAddress({
        address_line_1: addr.address_line1,
        address_line_2: addr.address_line2 ?? undefined,
        city: addr.city,
        state: addr.state_province ?? '',
        country: addr.country_code ?? '',
        postal_code: addr.postal_code ?? undefined,
        municipality_code: addr.municipality_code ?? undefined,
        phone_number: addr.phone_number ?? undefined,
        type: 'shipping',
        is_primary: true,
        customer_id: customerId,
        ...(addr.latitude != null ? { latitude: String(addr.latitude) } : {}),
        ...(addr.longitude != null
          ? { longitude: String(addr.longitude) }
          : {}),
      })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (saved) => {
          done({
            id: Number(saved.id),
            address_line1: addr.address_line1 as string,
            address_line2: addr.address_line2 ?? undefined,
            city: addr.city as string,
            state_province: addr.state_province ?? undefined,
            postal_code: addr.postal_code ?? undefined,
            country_code: addr.country_code ?? 'CO',
            phone_number: addr.phone_number ?? undefined,
            latitude: addr.latitude ?? null,
            longitude: addr.longitude ?? null,
            type: 'shipping',
            is_primary: true,
          });
        },
        error: () => {
          this.toastService.warning(failureMessage);
          done(null);
        },
      });
  }

  onModalClosed(): void {
    this.cancelUseExisting();
    this.existingCustomerMatch.set(null);
    this.customerForm.reset();
    this.currentStep.set('search');
    this.searchSubject$.next('');
    this.lookupQuery.set('');
    this.clearLookup();
    this.queueEntries.set([]);
    this.queueQrData.set(null);
    this.showFullCreate.set(false);
    this.pendingFullCreateAddress.set(null);
    this.closed.emit();
  }
}

/**
 * QUI-724 — extrae el mínimo de caracteres de un regex de tipo de documento.
 * Soporta patrones como /^\d{6,10}$/, /^\d{8,10}-?\d?$/ y /^[A-Z0-9]{5,16}$/.
 * Devuelve 0 si no puede parsear (caso defensivo).
 */
function extractDocTypeMin(regex: RegExp): number {
  const match = regex.source.match(/\{(\d+)(?:,(\d*))?\}/);
  if (!match) return 0;
  return parseInt(match[1], 10);
}

/**
 * QUI-724 — devuelve true si el regex exige caracteres alfabéticos (alfanumérico).
 * Heurística: la fuente del regex contiene letras en una clase de caracteres.
 */
function isAlphanumericRegex(regex: RegExp): boolean {
  return /[A-Za-z]/.test(regex.source);
}
