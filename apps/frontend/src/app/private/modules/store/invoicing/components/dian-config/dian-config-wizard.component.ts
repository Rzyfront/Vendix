import {
  Component,
  computed,
  DestroyRef,
  effect,
  inject,
  input,
  output,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import { takeUntilDestroyed, toSignal } from '@angular/core/rxjs-interop';
import { NgClass, DatePipe } from '@angular/common';
import { Router, RouterLink } from '@angular/router';
import {
  FormBuilder,
  FormControl,
  FormGroup,
  FormsModule,
  ReactiveFormsModule,
  Validators,
} from '@angular/forms';
import { map, startWith, switchMap, timer, type Subscription } from 'rxjs';
// Validadores compartidos por las cuatro puertas de entrada de configuración DIAN.
// Son el espejo del DTO del backend: lo que el DTO rechaza, se rechaza acá antes
// de gastar un viaje a la DIAN.
import {
  DIAN_VALIDATION_MESSAGES,
  dianSoftwarePinValidator,
  dianUuidValidator,
  nitFormatValidator,
} from '../../../../../../shared/utils/dian-validators';
import { nitDvValidator } from '../../../../../../shared/utils/nit.util';
import { formatStoreDateTime } from '../../../../../../shared/utils/date.util';
import { extractApiErrorMessage } from '../../../../../../core/utils/api-error-handler';
import { parseApiError } from '../../../../../../core/utils/parse-api-error';
import { pollAsyncJob } from '../../../../../../core/utils/async-job-poll.util';
import {
  DianAuditLog,
  DianConfig,
  DianProductionReadiness,
  DianTestResult,
  InvoiceResolution,
  toDianConfigurationType,
} from '../../interfaces/invoice.interface';
import { DianConfigApiService } from '../../../../../../shared/services/dian';
import { ButtonComponent } from '../../../../../../shared/components/button/button.component';
import { AlertBannerComponent } from '../../../../../../shared/components/alert-banner/alert-banner.component';
import { CardComponent } from '../../../../../../shared/components/card/card.component';
import { InputComponent } from '../../../../../../shared/components/input/input.component';
import { IconComponent } from '../../../../../../shared/components/icon/icon.component';
import { TooltipComponent } from '../../../../../../shared/components/tooltip/tooltip.component';
import {
  SelectorComponent,
  SelectorOption,
} from '../../../../../../shared/components/selector/selector.component';
import {
  StepsLineComponent,
  StepsLineItem,
} from '../../../../../../shared/components/steps-line/steps-line.component';
import { SameNitNoticeComponent } from '../../../../../../shared/components/same-nit-notice/same-nit-notice.component';
import type { SameNitContext } from '../../../../../../shared/components/same-nit-notice/same-nit.model';
import { ToastService } from '../../../../../../shared/components/toast/toast.service';
import type { FiscalDataEnvelope, FiscalDataSettings } from '../../../../fiscal-operations/interfaces/fiscal-operations.interface';
import { FiscalOperationsService } from '../../../../fiscal-operations/services/fiscal-operations.service';
import {
  PaginationComponent,
  ResponsiveDataViewComponent,
  type ItemListCardConfig,
  type TableColumn,
} from '../../../../../../shared/components/index';
import {
  DianTechnicalResponseComponent,
  DianTechnicalResponseData,
} from '../../../../../../shared/components/dian-technical-response/dian-technical-response.component';
import {
  DIAN_CONFIGURATION_TYPES,
  DIAN_CONFIGURATION_TYPE_LABELS,
  DianSupportTestSetPanelComponent,
  DianEnablementInheritancePanelComponent,
  INHERITANCE_CONFIGURATION_TYPES,
  defaultDocumentTypeFor,
  requirementsFor,
  testSetBlockedReason,
  testSetNumberingMissingMessage,
  testSetNumberings,
  type DianConfigurationType,
} from '../../../../../../shared/components/dian';

/**
 * Typed credentials form interface.
 * Kept strict per `vendix-angular-forms` skill.
 */
interface CredentialsForm {
  /**
   * Habilitación DIAN que se está creando.
   *
   * Sólo se manda en el alta: el backend acepta cambiarla en un PATCH, pero
   * mover una configuración de eje la separaría del set de pruebas y de la
   * numeración que la DIAN le aprobó bajo ese eje.
   */
  configuration_type: FormControl<DianConfigurationType>;
  name: FormControl<string>;
  nit_type: FormControl<string>;
  nit: FormControl<string>;
  nit_dv: FormControl<string>;
  software_id: FormControl<string>;
  software_pin: FormControl<string>;
  test_set_id: FormControl<string>;
}

interface CertificateForm {
  certificate_password: FormControl<string>;
}

/** Sentinel the API returns instead of a stored secret. */
const MASKED_SECRET = '****';

/** How often the UI re-asks DIAN for a verdict while a batch is queued. */
const POLL_INTERVAL_MS = 15_000;

/**
 * Automatic polls before the UI stops and invites the merchant to come back
 * later. 20 × 15 s ≈ 5 minutes — long enough for a fast DIAN response, short
 * enough that nobody sits watching a spinner. The ZipKey is persisted, so
 * "Consultar estado" resolves the verdict whenever they return.
 */
const MAX_AUTO_POLLS = 20;

/** How often the waiting card rotates its fiscal tip. */
const TIP_ROTATION_MS = 9_000;

/**
 * Shown while DIAN validates the batch. Real habilitación facts, so the wait
 * teaches something instead of just spinning.
 */
const DIAN_TIPS: ReadonlyArray<{ title: string; body: string }> = [
  {
    title: 'La DIAN define cuántos documentos exige tu set',
    body: 'Hoy son 50: 30 facturas de venta, 10 notas débito y 10 notas crédito. La cifra exacta la muestra el portal de habilitación en «Total de documentos requeridos» — es el único dato válido. La DIAN los valida en bloque: o aprueba el conjunto, o reporta los errores de cada documento.',
  },
  {
    title: 'La validación es asíncrona',
    body: 'La DIAN responde primero con un ZipKey (acuse de recibo) y valida después. Por eso el resultado puede tardar desde segundos hasta varias horas en horas pico.',
  },
  {
    title: 'No reenvíes el set mientras esté en validación',
    body: 'Un reenvío consume otros 50 números de tu resolución y la DIAN lo rechaza por duplicado. Usa "Consultar estado": no reenvía nada.',
  },
  {
    title: 'La clave técnica (ClTec) alimenta el CUFE',
    body: 'El CUFE se calcula con el NIT, los totales, la fecha y la clave técnica de la resolución. Si la ClTec está mal, todos los documentos fallan la firma.',
  },
  {
    title: 'La habilitación es automática',
    body: 'Cuando la DIAN aprueba el set, actualiza tu RUT con la responsabilidad 52 (facturador electrónico). No hay que radicar nada más.',
  },
  {
    title: 'El rango SETP no sirve para facturar',
    body: 'El rango de habilitación (prefijo SETP) es solo de pruebas. Para producción necesitas la Autorización de Numeración de Facturación que se solicita en Muisca.',
  },
  {
    title: 'Guarda el certificado vigente',
    body: 'La firma XAdES usa tu certificado digital. Si vence, la DIAN rechaza cada documento aunque el resto de la configuración esté perfecta.',
  },
];

interface DianAuditLogPageResponse {
  data?: DianAuditLog[] | null;
  meta?: { total?: number | null } | null;
}


/** Visual state of the test-set panel. */
type TestSetState = 'idle' | 'running' | 'pending' | 'passed' | 'rejected';

/** Per-document answer from DIAN about an already submitted batch. */
interface TestSetDiagnosisDocument {
  number: string;
  kind: string;
  cufe: string;
  registered: boolean;
  status_code: string;
  status_message: string;
}

interface TestSetDiagnosis {
  zip_key: string;
  total_documents: number;
  sampled: number;
  registered_count: number;
  verdict: 'not_registered' | 'partially_registered' | 'registered';
  documents: TestSetDiagnosisDocument[];
}

/** The persisted `last_test_result` JSON, as returned by GET :id/test-results. */
interface PersistedTestResult {
  executed_at?: string;
  rechecked_at?: string;
  total_documents?: number;
  invoices?: number;
  debit_notes?: number;
  credit_notes?: number;
  zip_key?: string | null;
  pending?: boolean;
  rejected?: boolean;
  tracking_id?: string;
  number_from?: number;
  number_to?: number;
  /** Resolución usada en ese envío; preselecciona el selector al volver. */
  resolution_id?: number | null;
  /** Nombre del ZIP entregado a la DIAN. Su longitud es parte del contrato del anexo. */
  zip_file_name?: string | null;
  operation_mode?: string | null;
  /** Evidencia por documento, incluido el nombre de archivo dentro del ZIP. */
  documents?: Array<{
    number?: string;
    kind?: string;
    cufe?: string;
    file_name?: string;
  }>;
  dian_response?: {
    success?: boolean;
    status_code?: string;
    status_message?: string;
    error_messages?: string[];
    /** Sobre SOAP crudo, recortado a 12 KB por el backend. */
    raw_response?: string;
  };
  poll_history?: Array<{
    attempt: number;
    status_code: string;
    status_message: string;
    success: boolean;
  }>;
  /**
   * Vía de validación sincrónica (`SendBillSync`), anidada porque no reemplaza al
   * lote. Es el veredicto que no admite interpretación: la DIAN respondió en la
   * misma llamada con `IsValid` y las reglas violadas.
   */
  validation?: {
    executed_at?: string | null;
    is_valid?: boolean;
    dian_response?: {
      status_code?: string;
      status_message?: string;
      error_messages?: string[];
      raw_response?: string;
    } | null;
  } | null;
}

/**
 * DIAN Configuration Wizard — 5-step standalone component.
 *
 * Steps:
 *  1. Credentials (NIT, software_id, pin, test_set_id)
 *  2. Certificate upload (.p12 + password) — uses existing S3 pattern (server persists only s3_key)
 *  3. Environment (test / production)
 *  4. Test connection / run test set
 *  5. Audit log
 *
 * Inputs:
 *  - initialConfig: DianConfig | null — existing config to edit, or null for new.
 *  - initialStep: number — 0-based step to start on (used when resuming).
 *
 * Outputs:
 *  - saved(DianConfig): emitted whenever the config is persisted (create/update/cert/env).
 *  - cancelled(): emitted when user closes/cancels.
 */
@Component({
  selector: 'vendix-dian-config-wizard',
  standalone: true,
  imports: [
    RouterLink,
    SameNitNoticeComponent,
    NgClass,
    DatePipe,
    ReactiveFormsModule,
    FormsModule,
    ButtonComponent,
    AlertBannerComponent,
    CardComponent,
    InputComponent,
    IconComponent,
    TooltipComponent,
    SelectorComponent,
    StepsLineComponent,
    DianTechnicalResponseComponent,
    DianSupportTestSetPanelComponent,
    DianEnablementInheritancePanelComponent,
    ResponsiveDataViewComponent,
    PaginationComponent,
  ],
  template: `
    <div class="space-y-4">
      <!-- Stepper Navigation -->
      <app-steps-line
        [steps]="visibleSteps()"
        [currentStep]="activeStep()"
        [clickable]="false"
        [size]="configurationTypeLocked() ? 'sm' : 'md'"
      ></app-steps-line>

      <!-- Visible en todos los pasos hasta heredar: guardar credenciales avanza solo. -->
      @if (inheritanceTarget(); as target) {
        <app-dian-enablement-inheritance-panel
          [configId]="target.id"
          [refreshKey]="target.key"
          [disabled]="mutating()"
          (inherited)="onInherited()"
        ></app-dian-enablement-inheritance-panel>
      }

      <!-- ═══ Step 1: Credentials ═══ -->
      @if (activeStep() === 0) {
        <div class="border border-border rounded-xl p-4 md:p-6 space-y-4 bg-[var(--color-surface)]">
          <div class="step-help-panel rounded-lg border border-border bg-[var(--color-surface-secondary)] p-3 flex items-start gap-2">
            <app-icon name="info" [size]="16" class="text-[var(--color-info)] shrink-0 mt-0.5"></app-icon>
            <p class="text-xs text-text-secondary">Completa los datos registrados en la DIAN para esta habilitación. El nombre es interno; el NIT y las credenciales deben coincidir con los datos del portal.</p>
            <app-tooltip content="Ten a mano el RUT y los datos del software registrados en la DIAN antes de guardar." position="top">
              <button type="button" class="inline-flex min-h-11 min-w-11 shrink-0 items-center justify-center rounded-md text-text-secondary hover:text-text-primary focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--color-ring)]" aria-label="Ayuda del paso de credenciales">
                <app-icon name="info" [size]="16"></app-icon>
              </button>
            </app-tooltip>
          </div>
          <div class="flex items-center gap-2 mb-2">
            <app-icon name="key" [size]="18" class="text-primary"></app-icon>
            <h2 class="text-base font-semibold text-text-primary">Credenciales DIAN</h2>
          </div>
          <p class="text-sm text-text-secondary mb-4">
            Ingrese los datos de su empresa y credenciales del software de facturación electrónica.
          </p>
          <form [formGroup]="credentialsForm" class="space-y-4">
            <!--
              QUÉ SE ESTÁ HABILITANDO. Va primero porque manda sobre todo lo
              demás: cada habilitación es independiente ante la DIAN, con su
              propio set de pruebas y su propio estado. Sin este campo el
              asistente sólo sabía crear facturacion electronica de venta, y el
              documento soporte, el documento equivalente POS y la nomina
              electronica solo se podian activar por curl.
            -->
            @if (configurationTypeLocked()) {
              <div class="rounded-lg border border-border bg-[var(--color-surface-secondary)] px-3 py-2 flex items-center gap-2">
                <span class="text-sm font-medium text-text-primary">Facturación electrónica de esta empresa</span>
                <app-tooltip content="Este asistente se abrió para configurar la facturación electrónica de esta empresa." position="top">
                  <button type="button" class="inline-flex min-h-11 min-w-11 shrink-0 items-center justify-center rounded-md text-text-secondary hover:text-text-primary focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--color-ring)]" aria-label="Ayuda sobre el tipo de configuración">
                    <app-icon name="info" [size]="16"></app-icon>
                  </button>
                </app-tooltip>
              </div>
            } @else if (isEditingConfig()) {
              <div
                class="rounded-lg border border-border bg-[var(--color-surface-secondary)] px-3 py-2 flex items-start gap-2"
              >
                <app-icon name="shield" [size]="14" class="text-primary shrink-0 mt-0.5"></app-icon>
                <div class="min-w-0">
                  <p class="text-xs font-medium text-text-primary">
                    {{ configurationTypeLabel() }}
                  </p>
                  <p class="text-[11px] text-text-secondary">
                    La habilitación no se cambia: mover una configuración de eje
                    la sacaria de la habilitación que la DIAN aprobo, junto con
                    su set de pruebas y su numeración.
                  </p>
                </div>
              </div>
            } @else {
              <app-selector size="lg"
                label="Que vas a habilitar"
                formControlName="configuration_type"
                [options]="configurationTypeOptions()"
                placeholder="Elige la habilitación DIAN"
                tooltipText="Cada tipo de documento tiene una habilitación independiente ante la DIAN."
              ></app-selector>
              <p class="text-[11px] text-text-secondary -mt-2">
                {{ configurationTypeHint() }}
              </p>
              @if (salesInvoiceRedirected()) {
                <app-alert-banner variant="info" heading="Activa la factura de venta en 6 pasos">
                  <app-button bannerActions size="sm" variant="outline" customClasses="min-h-11" (clicked)="goToActivation()">
                    Ir al asistente de activación
                  </app-button>
                </app-alert-banner>
              }
            }

            <div class="grid grid-cols-1 md:grid-cols-2 gap-4">
              <app-input size="lg"
                label="Nombre de la configuración"
                formControlName="name"
                [control]="nameControl"
                placeholder="Ej: Empresa SAS, Persona Natural"
                [required]="true"
                tooltipText="Nombre interno para reconocer esta configuración en Vendix."
              ></app-input>
              <app-selector size="lg"
                label="Tipo de documento"
                formControlName="nit_type"
                [options]="nitTypeOptions"
                placeholder="Seleccione tipo"
                tooltipText="Selecciona el tipo de documento que aparece en el RUT o documento fiscal."
              ></app-selector>
            </div>
            <!-- C7 (Parte C): NIT, DV y tipo salen de la Identidad fiscal y aqui solo se leen. -->
            @if (identityLoadError()) {
              <app-alert-banner variant="danger" heading="No pudimos leer tu Identidad fiscal" data-testid="dian-identity-load-error">
                Revisa tu conexión e inténtalo de nuevo. Sin la Identidad fiscal no se puede guardar la configuración DIAN.
                <app-button bannerActions size="sm" variant="outline" customClasses="min-h-11" (clicked)="retryIdentity()">
                  Reintentar
                </app-button>
              </app-alert-banner>
            } @else if (identityLoaded() && !identityHasNit()) {
              <app-alert-banner variant="warning" heading="Completa tu NIT en Identidad fiscal" data-testid="dian-identity-missing">
                Para guardar la configuración DIAN primero registra el NIT en Identidad fiscal.
                <a bannerActions routerLink="/admin/fiscal/identity" class="text-sm font-medium text-primary underline min-h-11 inline-flex items-center">Editar en Identidad fiscal</a>
              </app-alert-banner>
            } @else {
              <p class="text-xs text-text-secondary" data-testid="dian-identity-readonly">
                El NIT, el DV y el tipo se toman de tu Identidad fiscal y no se editan aquí.
                <a routerLink="/admin/fiscal/identity" class="font-medium text-primary underline">Editar en Identidad fiscal</a>
              </p>
            }
            <!-- QUI-1451: aqui tambien se crean documento soporte y nomina. -->
            <app-same-nit-notice
              [nit]="identity()?.nit?.toString()"
              [context]="sameNitContext()"
              [creating]="!selectedConfig()"
              (correct)="editIdentity()"
            ></app-same-nit-notice>
            <div class="grid grid-cols-1 md:grid-cols-2 gap-4">
              <app-input size="lg"
                label="NIT / Documento"
                formControlName="nit"
                [control]="nitControl"
                placeholder="Se toma de Identidad fiscal"
                tooltipText="El NIT viene de tu Identidad fiscal y se edita allí."
              ></app-input>
              <app-input size="lg"
                label="Dígito de Verificación (DV)"
                formControlName="nit_dv"
                [control]="nitDvControl"
                placeholder="Se toma de Identidad fiscal"
                tooltipText="Dígito de verificación asociado al NIT; se valida junto con el número."
              ></app-input>
            </div>
            <!--
              El error del DV es de GRUPO: compara nit con nit_dv, y ningun
              validador de control puede ver a su hermano. Por eso app-input no lo
              pinta y se muestra aca. Se exige touched en los dos para no gritarle
              al usuario mientras todavia esta escribiendo el NIT.
              (Sin acentos ni backticks: este comentario vive dentro del template
              literal del componente, y un backtick lo corta.)
            -->
            @if (
              credentialsForm.hasError('nitDv') &&
              nitControl.touched &&
              nitDvControl.touched
            ) {
              <p class="text-xs text-error font-medium">{{ nitDvMessage }}</p>
            }
            <app-input size="lg"
              label="Software ID"
              formControlName="software_id"
              [control]="softwareIdControl"
              placeholder="ID del software registrado en la DIAN"
              [required]="true"
              tooltipText="Identificador del software que registraste en el portal de la DIAN."
            ></app-input>
            <app-input size="lg"
              label="PIN del Software"
              type="password"
              formControlName="software_pin"
              [control]="softwarePinControl"
              [placeholder]="selectedConfig() ? 'PIN guardado — escribe uno nuevo solo si deseas cambiarlo' : 'PIN secreto del software'"
              [required]="!selectedConfig()"
              tooltipText="PIN técnico asociado al Software ID. Se mantiene oculto y no se muestra en pantalla."
            ></app-input>
            <app-input size="lg"
              label="Test Set ID"
              formControlName="test_set_id"
              [control]="testSetIdControl"
              placeholder="ID del set de pruebas (opcional)"
              tooltipText="Código del set de pruebas asignado por la DIAN para esta habilitación."
            ></app-input>
          </form>
          <div class="flex flex-col-reverse sm:flex-row items-center justify-between gap-3 pt-4 border-t border-border">
            <app-button class="w-full sm:w-auto" variant="outline" size="sm" [disabled]="mutating()" (clicked)="cancelled.emit()">
              Cancelar
            </app-button>
            <div class="flex flex-col sm:flex-row items-center gap-2 w-full sm:w-auto">
              <!-- Already-saved credentials must not force a pointless PATCH just
                   to move forward. -->
              @if (selectedConfig()) {
                <app-button class="w-full sm:w-auto" variant="outline" [disabled]="mutating()" (clicked)="activeStep.set(1)">
                  Continuar sin cambios
                  <app-icon slot="icon" name="arrow-right" [size]="14"></app-icon>
                </app-button>
              }
              <app-button class="w-full sm:w-auto"
                variant="primary"
                (clicked)="saveCredentials()"
                [disabled]="credentialsForm.invalid || !identityHasNit() || savingCredentials() || salesInvoiceRedirected()"
                [loading]="savingCredentials()"
              >
                {{ selectedConfig() ? 'Actualizar' : 'Guardar' }} Credenciales
              </app-button>
            </div>
          </div>
        </div>
      }

      <!-- ═══ Step 2: Certificate ═══ -->
      @if (activeStep() === 1) {
        <div class="border border-border rounded-xl p-4 md:p-6 space-y-4 bg-[var(--color-surface)]">
          <div class="step-help-panel rounded-lg border border-border bg-[var(--color-surface-secondary)] p-3 flex items-start gap-2">
            <app-icon name="info" [size]="16" class="text-[var(--color-info)] shrink-0 mt-0.5"></app-icon>
            <p class="text-xs text-text-secondary">Usa el certificado digital vigente de la empresa. Selecciona el archivo .p12 y escribe su contraseña para cargarlo.</p>
            <app-tooltip content="El certificado y su contraseña se usan para firmar los documentos electrónicos." position="top">
              <button type="button" class="inline-flex min-h-11 min-w-11 shrink-0 items-center justify-center rounded-md text-text-secondary hover:text-text-primary focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--color-ring)]" aria-label="Ayuda del paso de certificado">
                <app-icon name="info" [size]="16"></app-icon>
              </button>
            </app-tooltip>
          </div>
          <div class="flex items-center gap-2 mb-2">
            <app-icon name="upload" [size]="18" class="text-primary"></app-icon>
            <h2 class="text-base font-semibold text-text-primary">Certificado Digital</h2>
          </div>
          <p class="text-sm text-text-secondary mb-4">
            Suba su certificado digital (.p12) para firmar las facturas electronicas.
          </p>
          @if (!selectedConfig()) {
            <div class="p-3 rounded-lg bg-warning-light border border-warning text-warning text-sm">
              <div class="flex items-center gap-2">
                <app-icon name="alert-triangle" [size]="16"></app-icon>
                Primero debe guardar las credenciales en el Paso 1.
              </div>
            </div>
          }
          @if (selectedConfig()) {
            <div class="space-y-4">
              @if (selectedConfig()!.certificate_present ?? !!selectedConfig()!.certificate_s3_key) {
                <div class="p-3 rounded-lg bg-success-light border border-success text-success text-sm">
                  <div class="flex items-center gap-2">
                    <app-icon name="check-circle" [size]="16"></app-icon>
                    <span>Certificado cargado</span>
                  </div>
                  @if (selectedConfig()!.certificate_expiry) {
                    @if (isCertExpired()) {
                      <div class="mt-1 text-xs text-error font-medium">
                        Vencido el {{ selectedConfig()!.certificate_expiry | date:'dd/MM/yyyy':'UTC' }}
                      </div>
                    } @else {
                      <div class="mt-1 text-xs">
                        Expira: {{ selectedConfig()!.certificate_expiry | date:'dd/MM/yyyy':'UTC' }}
                      </div>
                    }
                  }
                </div>
              }
              <div class="space-y-3">
                <div class="flex items-center gap-2">
                  <label for="dian-certificate-file" class="block text-sm font-medium text-text-primary">Archivo del certificado (.p12)</label>
                  <app-tooltip content="Selecciona el archivo .p12 o .pfx vigente que DIAN usará para firmar documentos." position="top">
                    <button type="button" class="inline-flex min-h-11 min-w-11 items-center justify-center rounded-md text-text-secondary hover:text-text-primary focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--color-ring)]" aria-label="Ayuda sobre el archivo del certificado">
                      <app-icon name="info" [size]="16"></app-icon>
                    </button>
                  </app-tooltip>
                </div>
                <button
                  type="button"
                  aria-label="Seleccionar archivo del certificado"
                  class="w-full border-2 border-dashed border-border rounded-lg p-6 text-center cursor-pointer hover:border-primary transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--color-ring)]"
                  (click)="fileInput.click()"
                  (dragover)="onDragOver($event)"
                  (drop)="onDrop($event)"
                >
                  <app-icon name="upload-cloud" [size]="32" class="text-text-secondary mx-auto mb-2"></app-icon>
                  <p class="text-sm text-text-secondary">
                    @if (selectedFile()) {
                      <span class="break-all">{{ selectedFile()!.name }}</span>
                    } @else {
                      Haga clic o arrastre su archivo .p12 aquí
                    }
                  </p>
                  @if (!selectedFile()) {
                    <p class="text-xs text-text-secondary mt-1">Solo archivos .p12</p>
                  }
                </button>
                <input
                  #fileInput
                  id="dian-certificate-file"
                  type="file"
                  accept=".p12,.pfx"
                  (change)="onFileSelected($event)"
                  class="hidden"
                />
              </div>
              <form [formGroup]="certificateForm" class="space-y-4">
                <app-input size="lg"
                  label="Contraseña del certificado"
                  type="password"
                  formControlName="certificate_password"
                  [control]="certificatePasswordControl"
                  placeholder="Contraseña del archivo .p12"
                  [required]="!!selectedFile()"
                  [helperText]="selectedFile() ? 'Necesaria para abrir el archivo que acabas de seleccionar.' : 'Solo se pide cuando subes un archivo nuevo.'"
                  tooltipText="La contraseña permite abrir el certificado seleccionado. No se muestra en pantalla."
                ></app-input>
              </form>
              <div class="flex flex-col-reverse sm:flex-row items-center justify-between gap-3 pt-4 border-t border-border">
                <app-button class="w-full sm:w-auto" variant="outline" size="sm" [disabled]="mutating()" (clicked)="activeStep.set(0)">
                  <app-icon slot="icon" name="arrow-left" [size]="14"></app-icon>
                  Anterior
                </app-button>
                <div class="flex flex-col sm:flex-row items-center gap-2 w-full sm:w-auto">
                  <!-- A stored certificate is enough to keep going: forcing a
                       re-upload turned this step into a dead end. -->
                  @if (hasCertificate() && !selectedFile()) {
                    <app-button class="w-full sm:w-auto" variant="outline" [disabled]="mutating()" (clicked)="activeStep.set(2)">
                      Continuar
                      <app-icon slot="icon" name="arrow-right" [size]="14"></app-icon>
                    </app-button>
                  }
                  <app-button class="w-full sm:w-auto"
                    variant="primary"
                    (clicked)="uploadCertificate()"
                    [disabled]="!selectedFile() || certificateForm.invalid || uploadingCertificate()"
                    [loading]="uploadingCertificate()"
                  >
                    {{ hasCertificate() ? 'Reemplazar Certificado' : 'Subir Certificado' }}
                  </app-button>
                </div>
              </div>
            </div>
          }
        </div>
      }

      <!-- ═══ Step 3: Environment ═══ -->
      @if (activeStep() === 2) {
        <div class="border border-border rounded-xl p-4 md:p-6 space-y-4 bg-[var(--color-surface)]">
          <div class="step-help-panel rounded-lg border border-border bg-[var(--color-surface-secondary)] p-3 flex items-start gap-2">
            <app-icon name="info" [size]="16" class="text-[var(--color-info)] shrink-0 mt-0.5"></app-icon>
            <p class="text-xs text-text-secondary">El ambiente de pruebas sirve para completar la habilitación. Producción se habilita según el estado que informa la DIAN y los requisitos existentes.</p>
            <app-tooltip content="Revisa el ambiente antes de continuar: pruebas y producción tienen efectos distintos." position="top">
              <button type="button" class="inline-flex min-h-11 min-w-11 shrink-0 items-center justify-center rounded-md text-text-secondary hover:text-text-primary focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--color-ring)]" aria-label="Ayuda del paso de ambiente">
                <app-icon name="info" [size]="16"></app-icon>
              </button>
            </app-tooltip>
          </div>
          <div class="flex items-center gap-2 mb-2">
            <app-icon name="globe" [size]="18" class="text-primary"></app-icon>
            <h2 class="text-base font-semibold text-text-primary">Ambiente</h2>
          </div>
          <div class="flex items-center gap-2 text-sm text-text-secondary mb-4">
            <span>Seleccione el ambiente de facturación electrónica.</span>
            <app-tooltip content="Pruebas se usa durante la habilitación; producción envía documentos reales a la DIAN." position="top">
              <button type="button" class="inline-flex min-h-11 min-w-11 items-center justify-center rounded-md text-text-secondary hover:text-text-primary focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--color-ring)]" aria-label="Ayuda sobre el ambiente DIAN">
                <app-icon name="info" [size]="16"></app-icon>
              </button>
            </app-tooltip>
          </div>
          @if (!selectedConfig()) {
            <div class="p-3 rounded-lg bg-warning-light border border-warning text-warning text-sm">
              <div class="flex items-center gap-2">
                <app-icon name="alert-triangle" [size]="16"></app-icon>
                Primero debe guardar las credenciales en el Paso 1.
              </div>
            </div>
          }
          @if (selectedConfig()) {
            <div class="space-y-4">
              <div class="grid grid-cols-1 md:grid-cols-2 gap-4">
                <button
                  type="button"
                  (click)="setEnvironment('test')"
                  [disabled]="mutating()"
                  [attr.aria-pressed]="selectedEnvironment() === 'test'"
                  class="p-4 rounded-lg border-2 text-left transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--color-ring)]"
                  [ngClass]="{
                    'border-primary bg-[var(--color-primary-light)]': selectedEnvironment() === 'test',
                    'border-border hover:border-primary': selectedEnvironment() !== 'test'
                  }"
                >
                  <div class="flex items-center gap-2 mb-2">
                    <div class="w-4 h-4 rounded-full border-2 flex items-center justify-center"
                      [ngClass]="{
                        'border-primary': selectedEnvironment() === 'test',
                        'border-border': selectedEnvironment() !== 'test'
                      }"
                    >
                      @if (selectedEnvironment() === 'test') {
                        <div class="w-2 h-2 rounded-full bg-primary"></div>
                      }
                    </div>
                    <span class="text-sm font-medium text-text-primary">Pruebas (Habilitacion)</span>
                  </div>
                  <p class="text-xs text-text-secondary pl-6">
                    Envía {{ isSupportSet() ? 'documentos soporte' : 'facturas' }} al ambiente de pruebas de la DIAN. Use este modo durante la habilitación.
                  </p>
                </button>
                <button
                  type="button"
                  (click)="setEnvironment('production')"
                  [disabled]="!testSetPassed() || mutating()"
                  [attr.aria-pressed]="selectedEnvironment() === 'production'"
                  class="p-4 rounded-lg border-2 text-left transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--color-ring)]"
                  [ngClass]="{
                    'border-primary bg-[var(--color-primary-light)]': selectedEnvironment() === 'production',
                    'border-border hover:border-primary': selectedEnvironment() !== 'production' && testSetPassed(),
                    'border-border opacity-60 cursor-not-allowed': !testSetPassed()
                  }"
                >
                  <div class="flex items-center gap-2 mb-2">
                    <div class="w-4 h-4 rounded-full border-2 flex items-center justify-center"
                      [ngClass]="{
                        'border-primary': selectedEnvironment() === 'production',
                        'border-border': selectedEnvironment() !== 'production'
                      }"
                    >
                      @if (selectedEnvironment() === 'production') {
                        <div class="w-2 h-2 rounded-full bg-primary"></div>
                      }
                    </div>
                    <span class="text-sm font-medium text-text-primary">Producción</span>
                  </div>
                  <p class="text-xs text-text-secondary pl-6">
                    Envía {{ isSupportSet() ? 'documentos soporte reales' : 'facturas reales' }} a la DIAN. Solo active después de completar la habilitación.
                  </p>
                  @if (!testSetPassed()) {
                    <p class="text-xs text-warning pl-6 mt-2 flex items-start gap-1">
                      <app-icon name="lock" [size]="12" class="mt-0.5"></app-icon>
                      Disponible cuando la DIAN apruebe tu set de pruebas.
                    </p>
                  }
                </button>
              </div>
              <div class="p-3 rounded-lg bg-[var(--color-surface-secondary)] border border-border text-sm">
                <div class="flex items-center justify-between">
                  <span class="text-text-secondary">Estado de habilitación:</span>
                  <span class="px-2 py-0.5 rounded-full text-xs font-medium"
                    [ngClass]="getEnablementStatusClass(selectedConfig()!.enablement_status)"
                  >
                    {{ getEnablementStatusLabel(selectedConfig()!.enablement_status) }}
                  </span>
                </div>
                <div class="flex items-center justify-between mt-2">
                  <span class="text-text-secondary">Ambiente actual:</span>
                  <span class="text-text-primary font-medium">{{ selectedConfig()!.environment === 'test' ? 'Pruebas' : 'Producción' }}</span>
                </div>
              </div>
              <!-- ── Paso a producción ── -->
              @if (testSetPassed()) {
                <div class="p-4 rounded-lg border border-border space-y-3">
                  <div class="flex items-center justify-between gap-2">
                    <div class="flex items-center gap-2">
                      <app-icon name="shield-check" [size]="16" class="text-primary"></app-icon>
                      <span class="text-sm font-medium text-text-primary">
                        Paso a producción
                      </span>
                    </div>
                    <app-button
                      variant="outline"
                      size="sm"
                      (clicked)="loadReadiness()"
                      [loading]="loadingReadiness()"
                    >
                      <app-icon slot="icon" name="refresh-cw" [size]="14"></app-icon>
                      Verificar requisitos
                    </app-button>
                  </div>

                  @if (alreadyInProduction()) {
                    <div class="p-3 rounded-lg bg-success-light border border-success text-success text-sm flex items-start gap-2">
                      <app-icon name="check-circle" [size]="16" class="mt-0.5"></app-icon>
                      <span>
                        Esta configuración ya está emitiendo facturas electrónicas
                        reales ante la DIAN.
                      </span>
                    </div>
                  }

                  @if (readinessError()) {
                    <div role="alert" class="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-error/30 bg-error-light p-3 text-sm text-error">
                      <span>{{ readinessError() }}</span>
                      <app-button variant="outline" size="sm" (clicked)="loadReadiness()">Reintentar</app-button>
                    </div>
                  } @else if (loadingReadiness()) {
                    <p role="status" class="text-sm text-text-secondary">Consultando los requisitos de producción…</p>
                  } @else if (readiness()) {
                    <!--
                      Tres grupos, no una lista plana: lo que el comercio puede
                      hacer hoy, lo que solo la DIAN puede resolver, y las alertas
                      que todavía no bloquean. Mezclarlos hace que un veredicto
                      pendiente de la DIAN se lea como una tarea del comercio.
                    -->
                    @if (actionableBlockers().length) {
                      <div class="space-y-1.5">
                        <p class="text-[11px] font-semibold uppercase tracking-wide text-text-secondary">
                          Te falta hacer ({{ actionableBlockers().length }})
                        </p>
                        @for (check of actionableBlockers(); track check.key) {
                          <div class="flex items-start gap-2 text-xs">
                            <app-icon name="alert-circle" [size]="14" class="text-warning mt-0.5"></app-icon>
                            <div>
                              <span class="text-text-primary font-medium">{{ check.label }}</span>
                              <div class="text-text-secondary mt-0.5">
                                {{ check.action }}
                                @if (check.owner === 'platform') {
                                  <span class="ml-1 px-1.5 py-0.5 rounded-full bg-[var(--color-surface-secondary)] text-text-secondary">
                                    lo resuelve Vendix
                                  </span>
                                }
                              </div>
                            </div>
                          </div>
                        }
                      </div>
                    }

                    @if (dianPendingChecks().length) {
                      <div class="space-y-1.5">
                        <p class="text-[11px] font-semibold uppercase tracking-wide text-text-secondary">
                          Esperando a la DIAN ({{ dianPendingChecks().length }})
                        </p>
                        @for (check of dianPendingChecks(); track check.key) {
                          <div class="flex items-start gap-2 text-xs">
                            <app-icon name="clock" [size]="14" class="text-info mt-0.5"></app-icon>
                            <div>
                              <span class="text-text-primary font-medium">{{ check.label }}</span>
                              <div class="text-text-secondary mt-0.5">{{ check.action }}</div>
                            </div>
                          </div>
                        }
                      </div>
                    }

                    @if (readinessWarnings().length) {
                      <div class="space-y-1.5">
                        <p class="text-[11px] font-semibold uppercase tracking-wide text-warning">
                          Avisos ({{ readinessWarnings().length }})
                        </p>
                        @for (check of readinessWarnings(); track check.key) {
                          <div class="flex items-start gap-2 text-xs">
                            <app-icon name="alert-triangle" [size]="14" class="text-warning mt-0.5"></app-icon>
                            <div>
                              <span class="text-text-primary font-medium">{{ check.label }}</span>
                              <div class="text-text-secondary mt-0.5">{{ check.action }}</div>
                            </div>
                          </div>
                        }
                      </div>
                    }

                    @if (satisfiedChecks().length) {
                      <div class="space-y-1.5">
                        <p class="text-[11px] font-semibold uppercase tracking-wide text-text-secondary">
                          Listo ({{ satisfiedChecks().length }})
                        </p>
                        @for (check of satisfiedChecks(); track check.key) {
                          <div class="flex items-start gap-2 text-xs">
                            <app-icon name="check-circle" [size]="14" class="text-success mt-0.5"></app-icon>
                            <span class="text-text-secondary">{{ check.label }}</span>
                          </div>
                        }
                      </div>
                    }
                  } @else {
                    <div role="status" class="flex flex-wrap items-center justify-between gap-2 text-xs text-text-secondary">
                      <span>No hay un informe de preparación disponible.</span>
                      <app-button variant="outline" size="sm" (clicked)="loadReadiness()">Consultar requisitos</app-button>
                    </div>
                  }

                  @if (!alreadyInProduction()) {
                    <div class="flex justify-end pt-2">
                      <app-button
                        variant="primary"
                        size="sm"
                        (clicked)="promoteToProduction()"
                        [disabled]="mutating() || readiness()?.ready !== true"
                        [loading]="promoting()"
                      >
                        <app-icon slot="icon" name="shield-check" [size]="14"></app-icon>
                        Activar producción
                      </app-button>
                    </div>
                  }
                </div>
              }

              <div class="flex items-center justify-between gap-3 pt-4 border-t border-border">
                <app-button variant="outline" size="sm" [disabled]="mutating()" (clicked)="activeStep.set(1)">
                  <app-icon slot="icon" name="arrow-left" [size]="14"></app-icon>
                  Anterior
                </app-button>
                <app-button
                  variant="primary"
                  (clicked)="saveEnvironment()"
                  [disabled]="mutating()"
                  [loading]="savingEnvironment()"
                >
                  {{ selectedEnvironment() === selectedConfig()!.environment ? 'Continuar' : 'Guardar Ambiente' }}
                </app-button>
              </div>
            </div>
          }
        </div>
      }

      <!-- ═══ Step 4: Test Connection ═══ -->
      @if (activeStep() === 3) {
        <div class="border border-border rounded-xl p-4 md:p-6 space-y-4 bg-[var(--color-surface)]">
          <div class="step-help-panel rounded-lg border border-border bg-[var(--color-surface-secondary)] p-3 flex items-start gap-2">
            <app-icon name="info" [size]="16" class="text-[var(--color-info)] shrink-0 mt-0.5"></app-icon>
            <p class="text-xs text-text-secondary">La prueba de conexión verifica comunicación. El set de pruebas se envía a la DIAN y su estado puede tardar en actualizarse.</p>
            <app-tooltip content="La resolución seleccionada determina la numeración que se usa en el set de pruebas." position="top">
              <button type="button" class="inline-flex min-h-11 min-w-11 shrink-0 items-center justify-center rounded-md text-text-secondary hover:text-text-primary focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--color-ring)]" aria-label="Ayuda del paso de pruebas">
                <app-icon name="info" [size]="16"></app-icon>
              </button>
            </app-tooltip>
          </div>
          <div class="flex items-center gap-2 mb-2">
            <app-icon name="zap" [size]="18" class="text-primary"></app-icon>
            <h2 class="text-base font-semibold text-text-primary">Probar Conexión</h2>
          </div>
          <p class="text-sm text-text-secondary mb-4">
            Verifique la conexión con la DIAN y ejecute el set de pruebas de habilitación.
          </p>
          @if (!selectedConfig()) {
            <div class="p-3 rounded-lg bg-warning-light border border-warning text-warning text-sm">
              <div class="flex items-center gap-2">
                <app-icon name="alert-triangle" [size]="16"></app-icon>
                Primero debe completar los pasos anteriores.
              </div>
            </div>
          }
          @if (selectedConfig()) {
            <div class="space-y-4">
              <div class="space-y-3 mb-4" [class.hidden]="isSupportSet()">
                @if (testSetPassed()) {
                  <p role="status" class="text-sm text-text-secondary">La DIAN ya aprobó el set de pruebas de esta configuración: no hay que volver a enviarlo.</p>
                } @else if (testSetBlocked(); as reason) {
                  <app-alert-banner variant="info" icon="lock">{{ reason }}</app-alert-banner>
                } @else if (resolutionsError()) {
                  <div role="alert" class="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-error/30 bg-error-light p-3 text-sm text-error">
                    <span>{{ resolutionsError() }}</span>
                    <app-button variant="outline" size="sm" (clicked)="loadResolutions()">Reintentar</app-button>
                  </div>
                } @else if (resolutionsLoading()) {
                  <p role="status" class="text-sm text-text-secondary">Consultando resoluciones de facturación…</p>
                } @else if (!testNumberings().length) {
                  <div role="status" class="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-[var(--color-surface-secondary)] p-3 text-sm text-text-secondary">
                    <span>{{ missingTestNumbering() }}</span>
                    <app-button variant="outline" size="sm" (clicked)="loadResolutions()">Consultar resoluciones</app-button>
                  </div>
                } @else {
                  <app-selector size="lg"
                    label="Resolución para el set de pruebas"
                    [options]="resolutionOptions()"
                    [ngModel]="selectedResolutionId()"
                    (ngModelChange)="selectedResolutionId.set($event)"
                    placeholder="Seleccione una resolución"
                    tooltipText="Elige la resolución de habilitación asociada al set que vas a enviar."
                  ></app-selector>
                }
              </div>
              <div class="flex flex-wrap items-center gap-3">
                <app-button
                  variant="outline"
                  (clicked)="testConnection()"
                  [disabled]="mutating()"
                  [loading]="testingConnection()"
                >
                  <app-icon slot="icon" name="wifi" [size]="14"></app-icon>
                  Probar Conexión
                </app-button>
                <app-button
                  variant="primary"
                  [class.hidden]="isSupportSet()"
                  (clicked)="runTestSet()"
                  [disabled]="mutating() || testSetPassed() || !!testSetBlocked() || !testNumberingId() || resolutionsLoading() || !!resolutionsError() || testSetState() === 'pending' || testSetState() === 'passed'"
                  [loading]="runningTestSet()"
                >
                  <app-icon slot="icon" name="play" [size]="14"></app-icon>
                  {{ testSetState() === 'rejected' ? 'Reintentar Set de Pruebas' : 'Ejecutar Set de Pruebas' }}
                </app-button>
                <!-- Re-poll: resolves the verdict of the batch already sent. It
                     never re-transmits, so it is always safe to press. -->
                @if (testSetResult()?.zip_key || testSetState() === 'pending') {
                  <app-button
                    variant="outline"
                    (clicked)="checkTestSetStatus(false)"
                    [disabled]="mutating()"
                    [loading]="checkingStatus()"
                  >
                    <app-icon slot="icon" name="refresh-cw" [size]="14"></app-icon>
                    Consultar estado
                  </app-button>
                }
              </div>
              @if (testResult()) {
                <div class="p-4 rounded-lg border"
                  [ngClass]="{
                    'bg-success-light border-success': testResult()!.success,
                    'bg-error-light border-error': !testResult()!.success
                  }"
                >
                  <div class="flex items-center gap-2 mb-2">
                    <app-icon
                      [name]="testResult()!.success ? 'check-circle' : 'x-circle'"
                      [size]="18"
                      [class]="testResult()!.success ? 'text-success' : 'text-error'"
                    ></app-icon>
                    <span class="text-sm font-medium" [class]="testResult()!.success ? 'text-success' : 'text-error'">
                      {{ testResult()!.success ? 'Conexion exitosa' : 'Error de conexion' }}
                    </span>
                  </div>
                  <div class="text-xs space-y-1 pl-6" [class]="testResult()!.success ? 'text-success' : 'text-error'">
                    <div>{{ testResult()!.message }}</div>
                    <div>Ambiente: {{ testResult()!.environment === 'test' ? 'Pruebas' : 'Producción' }}</div>
                    <div>Tiempo de respuesta: {{ testResult()!.response_time_ms }}ms</div>
                    @if (testResult()!.dian_status) {
                      <div>Estado DIAN: {{ testResult()!.dian_status }}</div>
                    }
                  </div>
                </div>
              }
              @if (isSupportSet()) {
                <app-dian-support-test-set-panel
                  [configId]="selectedConfig()!.id"
                  (changed)="refreshConfig()"
                >
                  <app-button nextStep variant="outline" size="sm" (clicked)="goToProduction()">
                    Ir al paso de producción
                  </app-button>
                </app-dian-support-test-set-panel>
              }
              <!-- ══ Lote descartado ══
                   Sin esto, tras recargar no quedaba rastro del descarte y la
                   pantalla volvía a verse como si nunca se hubiera enviado nada.
                   El texto viene del backend (wait.reason) a propósito: la UI ya
                   inventó una explicación una vez —«se envió antes de que se
                   guardaran las claves de documento»— sobre un lote que sí tenía
                   sus 50 CUFE guardados.
                   OJO: sin comillas invertidas acá. La plantilla ES un template
                   literal de TypeScript, así que un backtick en un comentario
                   cierra el string y el resto se compila como código. -->
              @if (testSetWait()?.state === 'abandoned') {
                <div class="p-3 rounded-lg border border-border bg-[var(--color-surface)] flex items-start gap-2">
                  <app-icon name="trash-2" [size]="14" class="mt-0.5 shrink-0 text-text-secondary"></app-icon>
                  <p class="text-xs text-text-secondary">
                    {{ testSetWait()?.reason }}
                  </p>
                </div>
              }

              <!-- ══ Waiting state: DIAN acknowledged the batch, no verdict yet ══
                   El contenedor cambia de "informativo" a "advertencia" cuando el
                   backend declara el lote estancado: un spinner azul eterno es
                   exactamente lo que hace creer que el proceso está colgado. -->
              @if (testSetState() === 'running' || testSetState() === 'pending') {
                <div
                  class="p-4 rounded-lg border space-y-4"
                  [ngClass]="
                    testSetStalled()
                      ? 'border-warning bg-warning-light'
                      : 'border-[var(--color-info)] bg-[var(--color-info-light)]'
                  "
                >
                  <div class="flex items-start gap-3">
                    <div class="mt-0.5 shrink-0">
                      @if (testSetStalled()) {
                        <app-icon name="alert-triangle" [size]="20" class="text-warning"></app-icon>
                      } @else {
                        <div class="animate-spin rounded-full h-5 w-5 border-b-2 border-[var(--color-info)]"></div>
                      }
                    </div>
                    <div class="min-w-0">
                      <p
                        class="text-sm font-medium"
                        [class]="testSetStalled() ? 'text-warning' : 'text-[var(--color-info)]'"
                      >
                        {{ testSetState() === 'running'
                          ? 'Generando, firmando y enviando el set de habilitación…'
                          : testSetStalled()
                            ? 'La DIAN no está emitiendo veredicto para este lote'
                            : 'La DIAN está validando tu set de pruebas' }}
                      </p>
                      <p class="text-xs text-text-secondary mt-1">
                        {{ testSetState() === 'running'
                          ? 'No cierres esta ventana: el envío puede tardar hasta un minuto.'
                          : testSetStalled()
                            ? (testSetWait()?.reason ?? 'Seguir consultando no lo va a resolver: hay que diagnosticar o reenviar.')
                            : 'El envío ya se completó. Ahora esperamos el veredicto, que la DIAN entrega de forma asíncrona.' }}
                      </p>
                      @if (testSetState() === 'pending' && !testSetStalled() && waitingSinceLabel()) {
                        <!--
                          The status line must derive from the polling signals, never
                          assert activity on its own: a batch left three days in this
                          state showed "consultando cada 15 segundos" long after the
                          automatic window had closed.
                        -->
                        <p class="text-xs text-text-secondary mt-1">
                          Enviado {{ waitingSinceLabel() }}@if (polling()) {, consultando cada 15 segundos}@else {. El sondeo automático está detenido}.
                        </p>
                      }
                    </div>
                  </div>

                  <!--
                    Notas retenidas por el envio en dos fases.

                    Una nota solo puede referenciar una factura que la DIAN ya
                    tenga registrada, asi que el set manda primero las facturas y
                    espera. Si no las registra dentro del tope, las notas quedan
                    generadas y firmadas sin transmitir, con su consecutivo ya
                    reservado dentro del XML.

                    Esto era invisible: el backend lo guardaba, la proyeccion de
                    estado lo descartaba, y el operador veia un lote de 30 con una
                    etiqueta de 50 y ninguna explicacion.
                  -->
                  @if (hasDeferredNotes()) {
                    <div class="p-3 rounded-lg bg-warning-light border border-warning">
                      <div class="flex items-start gap-2">
                        <app-icon name="clock" [size]="16" class="text-warning mt-0.5 shrink-0"></app-icon>
                        <div class="min-w-0 space-y-1">
                          <p class="text-xs font-semibold text-warning">
                            {{ notePhase()!.deferred_count }} nota(s) quedaron sin transmitir
                          </p>
                          <!-- El texto viene del backend: es quien sabe cuantas
                               facturas registro la DIAN y en cuantas consultas. -->
                          <p class="text-xs text-text-secondary">{{ notePhase()!.reason }}</p>
                          @if (deferredConsecutivesLabel()) {
                            <p class="text-xs text-text-secondary">
                              Numeración reservada y sin usar: {{ deferredConsecutivesLabel() }}.
                              Se conservan firmadas, así que reenviarlas no exige regenerarlas.
                            </p>
                          }
                        </div>
                      </div>
                    </div>
                  }

                  <!-- Fiscal tips: turn dead wait time into something useful.
                       Se ocultan cuando el lote está estancado: ahí el usuario no
                       necesita entretenimiento, necesita decidir. -->
                  @if (!testSetStalled()) {
                    <div class="p-3 rounded-lg bg-[var(--color-surface)] border border-border">
                      <div class="flex items-start gap-2">
                        <app-icon name="lightbulb" [size]="16" class="text-primary mt-0.5 shrink-0"></app-icon>
                        <div class="min-w-0">
                          <p class="text-xs font-semibold text-text-primary">{{ currentTip().title }}</p>
                          <p class="text-xs text-text-secondary mt-0.5">{{ currentTip().body }}</p>
                        </div>
                      </div>
                    </div>
                  }

                  @if (testSetResult()?.zip_key) {
                    <div class="text-xs text-text-secondary">
                      ZipKey: <span class="font-mono break-all">{{ testSetResult()!.zip_key }}</span>
                    </div>
                  }

                  <!-- Long wait: stop the timer and tell them it is fine to leave.
                       No aplica a un lote estancado: ahí "seguir consultando" es
                       precisamente lo que ya se demostró inútil. -->
                  @if (pollExhausted() && !testSetStalled()) {
                    <div class="p-3 rounded-lg bg-warning-light border border-warning text-xs text-warning space-y-2">
                      <div class="flex items-start gap-2">
                        <app-icon name="clock" [size]="14" class="mt-0.5 shrink-0"></app-icon>
                        <span>
                          La DIAN se está tomando más de lo habitual. Puedes cerrar
                          esta ventana y volver más tarde: guardamos el ZipKey, así
                          que el resultado no se pierde.
                        </span>
                      </div>
                      <div class="flex justify-end">
                        <app-button
                          variant="outline"
                          size="sm"
                          (clicked)="resumePolling()"
                          [loading]="checkingStatus()"
                        >
                          <app-icon slot="icon" name="refresh-cw" [size]="14"></app-icon>
                          Seguir consultando
                        </app-button>
                      </div>
                    </div>
                  }

                  <!--
                    Escape hatch for a batch DIAN never judges. Re-polling the
                    ZipKey can only ever repeat "en proceso"; asking per document
                    tells us whether it reached DIAN's records at all, and if it
                    did not, the batch can be discarded and re-sent.
                  -->
                  @if (testSetState() === 'pending' && testSetResult()?.zip_key) {
                    @if (!canDiagnoseDocuments()) {
                      <p class="text-xs text-text-secondary">
                        Este lote se envió antes de que se guardaran las claves de
                        documento, así que no se puede consultar por CUFE. La única
                        salida es descartarlo y reenviar el set.
                      </p>
                    }
                    <div class="flex flex-wrap gap-2 justify-end">
                      @if (canDiagnoseDocuments()) {
                        <app-button
                          variant="outline"
                          size="sm"
                          (clicked)="diagnoseDocuments()"
                          [loading]="diagnosing()"
                        >
                          <app-icon slot="icon" name="stethoscope" [size]="14"></app-icon>
                          Diagnosticar documentos
                        </app-button>
                      }
                      <app-button
                        [variant]="testSetStalled() ? 'primary' : 'outline'"
                        size="sm"
                        (clicked)="abandonBatch()"
                        [loading]="abandoning()"
                      >
                        <app-icon slot="icon" name="trash-2" [size]="14"></app-icon>
                        Descartar lote y reenviar
                      </app-button>
                    </div>
                  }

                  @if (diagnosis(); as diag) {
                    <div
                      class="p-3 rounded-lg border text-xs space-y-2"
                      [ngClass]="{
                        'bg-error-light border-error': diag.verdict === 'not_registered',
                        'bg-warning-light border-warning': diag.verdict === 'partially_registered',
                        'bg-success-light border-success': diag.verdict === 'registered'
                      }"
                    >
                      <p class="font-semibold">
                        @switch (diag.verdict) {
                          @case ('not_registered') {
                            La DIAN no tiene registrado ninguno de los documentos consultados.
                            El lote nunca se clasificó: descártalo y vuelve a enviarlo.
                          }
                          @case ('partially_registered') {
                            La DIAN registró {{ diag.registered_count }} de {{ diag.sampled }} documentos consultados.
                          }
                          @default {
                            Los documentos sí llegaron a la DIAN; el lote está en su cola de validación.
                          }
                        }
                      </p>
                      <div class="space-y-1">
                        @for (doc of diag.documents; track doc.cufe) {
                          <div class="flex items-start gap-2">
                            <app-icon
                              [name]="doc.registered ? 'check-circle' : 'x-circle'"
                              [size]="12"
                              class="mt-0.5 shrink-0"
                            ></app-icon>
                            <span class="min-w-0">
                              <span class="font-mono">{{ doc.number }}</span>
                              — {{ doc.status_message || doc.status_code }}
                            </span>
                          </div>
                        }
                      </div>
                    </div>
                  }
                </div>
              }

              <!-- ══ Terminal states: approved / rejected ══ -->
              @if (testSetState() === 'passed' || testSetState() === 'rejected') {
                <div class="p-4 rounded-lg border"
                  [ngClass]="{
                    'bg-success-light border-success': testSetState() === 'passed',
                    'bg-error-light border-error': testSetState() === 'rejected'
                  }"
                >
                  <div class="flex items-center gap-2 mb-3">
                    <app-icon
                      [name]="testSetState() === 'passed' ? 'check-circle' : 'x-circle'"
                      [size]="18"
                      [class]="testSetState() === 'passed' ? 'text-success' : 'text-error'"
                    ></app-icon>
                    <span class="text-sm font-medium" [class]="testSetState() === 'passed' ? 'text-success' : 'text-error'">
                      {{ testSetResult()!.message }}
                    </span>
                  </div>

                  <div class="grid grid-cols-2 md:grid-cols-4 gap-3 text-xs">
                    <div class="p-2 bg-[var(--color-surface)] rounded border border-border text-center">
                      <div class="text-text-secondary">Total</div>
                      <div class="text-lg font-semibold text-text-primary">{{ testSetResult()!.total_documents }}</div>
                    </div>
                    <div class="p-2 bg-[var(--color-surface)] rounded border border-border text-center">
                      <div class="text-text-secondary">Facturas</div>
                      <div class="text-lg font-semibold text-text-primary">{{ testSetResult()!.invoices_count }}</div>
                    </div>
                    <div class="p-2 bg-[var(--color-surface)] rounded border border-border text-center">
                      <div class="text-text-secondary">Notas Débito</div>
                      <div class="text-lg font-semibold text-text-primary">{{ testSetResult()!.debit_notes_count }}</div>
                    </div>
                    <div class="p-2 bg-[var(--color-surface)] rounded border border-border text-center">
                      <div class="text-text-secondary">Notas Crédito</div>
                      <div class="text-lg font-semibold text-text-primary">{{ testSetResult()!.credit_notes_count }}</div>
                    </div>
                  </div>

                  <div class="mt-3 space-y-1 text-xs text-text-secondary">
                    @if (testSetResult()!.number_from && testSetResult()!.number_to) {
                      <div>
                        Numeración usada: {{ testSetResult()!.number_from }} — {{ testSetResult()!.number_to }}
                      </div>
                    }
                    @if (testSetResult()!.executed_at) {
                      <div>Enviado: {{ testSetResult()!.executed_at | date:'dd/MM/yy HH:mm' }}</div>
                    }
                    @if (testSetResult()!.rechecked_at) {
                      <div>Última consulta: {{ testSetResult()!.rechecked_at | date:'dd/MM/yy HH:mm' }}</div>
                    }
                    @if (testSetResult()!.zip_key) {
                      <div>ZipKey: <span class="font-mono break-all">{{ testSetResult()!.zip_key }}</span></div>
                    }
                    @if (testSetResult()!.dian_status) {
                      <div>Estado DIAN: <span class="font-mono">{{ testSetResult()!.dian_status }}</span></div>
                    }
                  </div>

                  <!-- Per-document DIAN errors: the only actionable output of a rejection. -->
                  @if (testSetResult()!.error_messages?.length) {
                    <div class="mt-3 p-3 rounded bg-[var(--color-surface)] border border-error/40 max-h-48 overflow-y-auto">
                      <p class="text-xs font-semibold text-error mb-1">
                        Errores reportados por la DIAN
                      </p>
                      <ul class="list-disc pl-4 space-y-0.5 text-xs text-text-secondary">
                        @for (msg of testSetResult()!.error_messages; track msg) {
                          <li>{{ msg }}</li>
                        }
                      </ul>
                    </div>
                  }

                  @if (testSetState() === 'passed') {
                    <div class="mt-3 p-3 rounded bg-[var(--color-surface)] border border-success/40 text-xs text-text-secondary">
                      <p class="font-semibold text-success mb-1">Siguiente paso</p>
                      La DIAN habilitó tu NIT como facturador electrónico. Solicita la
                      Autorización de Numeración de Facturación en Muisca, regístrala
                      como resolución y luego activa producción en el paso de Ambiente.
                      <div class="mt-2">
                        <app-button variant="outline" size="sm" (clicked)="goToProduction()">
                          <app-icon slot="icon" name="shield-check" [size]="14"></app-icon>
                          Ir al paso de producción
                        </app-button>
                      </div>
                    </div>
                  }
                </div>
              }

              <!-- Respuesta técnica: fuera de los bloques por estado a propósito.
                   Cuando la DIAN no emite veredicto, el estado es justamente el
                   que menos información da, y es cuando más se necesita el
                   StatusDescription crudo y los nombres de archivo enviados. -->
              @if (technicalResult()) {
                <app-dian-technical-response [result]="technicalResult()"></app-dian-technical-response>
              }

              <div class="flex items-center justify-between pt-4 border-t border-border">
                <app-button variant="outline" size="sm" [disabled]="mutating()" (clicked)="activeStep.set(2)">
                  <app-icon slot="icon" name="arrow-left" [size]="14"></app-icon>
                  Anterior
                </app-button>
                @if (showHistory()) {
                  <app-button variant="primary" size="sm" [disabled]="mutating()" (clicked)="activeStep.set(4)">
                    Registros
                    <app-icon slot="icon" name="arrow-right" [size]="14"></app-icon>
                  </app-button>
                } @else {
                  <app-button variant="primary" size="sm" [disabled]="mutating()" (clicked)="finish()">Finalizar</app-button>
                }
              </div>
            </div>
          }
        </div>
      }

      <!-- ═══ Step 5: Audit Logs ═══ -->
      @if (activeStep() === 4) {
        <div class="border border-border rounded-xl p-4 md:p-6 space-y-4 bg-[var(--color-surface)]">
          <div class="step-help-panel rounded-lg border border-border bg-[var(--color-surface-secondary)] p-3 flex items-start gap-2">
            <app-icon name="info" [size]="16" class="text-[var(--color-info)] shrink-0 mt-0.5"></app-icon>
            <p class="text-xs text-text-secondary">Consulta aquí las operaciones registradas para esta configuración. Este historial informa actividad; no representa por sí solo una aprobación de la DIAN.</p>
            <app-tooltip content="El historial resume eventos registrados por el sistema y no sustituye el estado oficial de la DIAN." position="top">
              <button type="button" class="inline-flex min-h-11 min-w-11 shrink-0 items-center justify-center rounded-md text-text-secondary hover:text-text-primary focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--color-ring)]" aria-label="Ayuda del paso de historial">
                <app-icon name="info" [size]="16"></app-icon>
              </button>
            </app-tooltip>
          </div>
          <div class="flex items-center gap-2 mb-2">
            <app-icon name="file-text" [size]="18" class="text-primary"></app-icon>
            <h2 class="text-base font-semibold text-text-primary">Registro de Operaciones</h2>
          </div>
          <p class="text-sm text-text-secondary mb-4">
            Historial de operaciones realizadas con esta configuración DIAN.
          </p>
          <div class="flex items-center justify-end mb-3">
            <app-button
              variant="outline"
              size="sm"
              (clicked)="loadAuditLogs()"
                  [loading]="loadingAuditLogs()"
            >
              <app-icon slot="icon" name="refresh-cw" [size]="14"></app-icon>
              Actualizar
            </app-button>
          </div>
          @if (auditLogsError()) {
            <div role="alert" class="flex items-start gap-2 p-3 rounded-lg border border-error/30 bg-error-light">
              <app-icon name="alert-circle" [size]="16" class="text-error shrink-0 mt-0.5"></app-icon>
              <p class="text-sm text-error">{{ auditLogsError() }}</p>
            </div>
          }
          <app-card [responsive]="true" [padding]="false">
            <div class="px-2 pb-2 pt-3 md:p-4">
              <app-responsive-data-view
                [data]="auditLogs()"
                [columns]="auditLogColumns"
                [cardConfig]="auditLogCardConfig"
                [loading]="loadingAuditLogs()"
                [sortable]="false"
                emptyIcon="file-text"
                [emptyTitle]="auditLogsError() ? 'No se pudo cargar el historial' : 'No hay registros de operaciones'"
                [emptyDescription]="auditLogsError() ? 'Actualiza para reintentar.' : 'Las operaciones realizadas con esta configuración aparecerán aquí.'"
                [showEmptyRefresh]="true"
                (emptyRefreshClick)="loadAuditLogs()"
              ></app-responsive-data-view>
              <app-pagination
                [currentPage]="auditLogPage()"
                [totalPages]="auditLogTotalPages()"
                [total]="auditLogTotalItems()"
                [limit]="auditLogFilters().limit"
                (pageChange)="onAuditPageChange($event)"
              ></app-pagination>
            </div>
          </app-card>
          <div class="flex items-center justify-end pt-4 border-t border-border">
            <app-button variant="primary" size="sm" [disabled]="mutating()" (clicked)="finish()">
              <app-icon slot="icon" name="check" [size]="14"></app-icon>
              Finalizar
            </app-button>
          </div>
        </div>
      }
    </div>
  `,
})
export class DianConfigWizardComponent {
  private readonly invoicingService = inject(DianConfigApiService);
  private readonly router = inject(Router);
  private readonly fiscalOps = inject(FiscalOperationsService);
  private readonly fb = inject(FormBuilder);
  private readonly toast = inject(ToastService);
  private readonly destroyRef = inject(DestroyRef);

  // ── Inputs / Outputs ──────────────────────────────────────
  readonly initialConfig = input<DianConfig | null>(null);
  readonly initialStep = input<number>(0);

  /**
   * Habilitación con la que arranca el alta. La pone el host que abrió el
   * asistente desde la tarjeta de un eje concreto.
   */
  readonly configurationType = input<DianConfigurationType | null>(null);
  /** Reception reuses the tenant's invoicing setup, never another document axis. */
  readonly configurationTypeLocked = input(false);
  /** Ámbito de la identidad fiscal de donde se leen NIT, DV y tipo. */
  readonly identityScope = input<'store' | 'organization'>('store');

  // C7 (Parte C) — Identidad fiscal: fuente única de NIT, DV y tipo.
  readonly identity = signal<FiscalDataSettings | null>(null);
  readonly identityLoaded = signal(false);
  /** La lectura de la identidad falló (red/servidor): no es lo mismo que «sin NIT». */
  readonly identityLoadError = signal(false);
  private identitySubscription: Subscription | null = null;
  /** QUI-1451: `redirectSalesInvoice` solo lo activa el panel de la tienda. */
  readonly sameNitContext = computed<SameNitContext | null>(() =>
    this.redirectSalesInvoice() && this.identityScope() === 'store' ? { scope: 'store' } : null,
  );
  readonly identityHasNit = computed(() => !!this.identity()?.nit?.toString().trim());

  /**
   * Ejes que YA tienen configuración. Se ofrecen deshabilitados en vez de
   * ocultarse: que el documento soporte aparezca «ya configurado» es
   * información; que desaparezca de la lista es lo que hizo que nadie supiera
   * que existía.
   */
  readonly takenConfigurationTypes = input<DianConfigurationType[]>([]);

  /**
   * Contexto tienda: la factura de venta ya no se habilita desde este modal sino
   * desde el asistente `/admin/invoicing/activation`. La consola de super admin
   * no lo activa y conserva el alta completa.
   */
  readonly redirectSalesInvoice = input<boolean>(false);
  /** El rail de organización no publica el historial de operaciones. */
  readonly showHistory = input<boolean>(true);

  readonly saved = output<DianConfig>();
  readonly cancelled = output<void>();

  // ── State (signals) ───────────────────────────────────────
  readonly selectedConfig = signal<DianConfig | null>(null);
  readonly activeStep = signal(0);

  // Step 1
  readonly savingCredentials = signal(false);

  // Step 2
  readonly selectedFile = signal<File | null>(null);
  readonly uploadingCertificate = signal(false);

  // Step 3
  readonly selectedEnvironment = signal<'test' | 'production'>('test');
  readonly savingEnvironment = signal(false);

  // Step 4
  readonly testingConnection = signal(false);
  readonly runningTestSet = signal(false);
  readonly testResult = signal<DianTestResult | null>(null);
  readonly resolutions = signal<InvoiceResolution[]>([]);
  readonly resolutionsLoading = signal(false);
  readonly resolutionsError = signal<string | null>(null);
  /** Por qué este tipo todavía no tiene set en Vendix; `null` si lo tiene. */
  readonly testSetBlocked = computed(() =>
    testSetBlockedReason(this.effectiveConfigurationType()),
  );
  /** El set de documento soporte tiene su propio panel. */
  readonly isSupportSet = computed(
    () => this.effectiveConfigurationType() === 'support_document',
  );
  /** Solo numeraciones de pruebas del documento de esta configuración. */
  readonly testNumberings = computed(() =>
    testSetNumberings(this.effectiveConfigurationType(), this.resolutions()),
  );
  readonly missingTestNumbering = computed(() =>
    testSetNumberingMissingMessage(this.effectiveConfigurationType()),
  );
  readonly resolutionOptions = computed<SelectorOption[]>(() =>
    this.testNumberings().map((resolution) => ({
      value: resolution.id,
      label: `${resolution.prefix} — Resolucion ${resolution.resolution_number} (${resolution.range_from} - ${resolution.range_to})`,
    })),
  );
  readonly selectedResolutionId = signal<number | null>(null);
  /** La elegida, solo si sigue siendo una numeración de pruebas de este tipo. */
  readonly testNumberingId = computed(() => {
    const id = this.selectedResolutionId();
    return this.testNumberings().some((row) => row.id === id) ? id : null;
  });
  readonly testSetResult = signal<DianTestResult | null>(null);
  /**
   * `last_test_result` sin mapear. `mapPersistedResult` produce el veredicto
   * LEGIBLE y deja fuera lo que solo sirve para diagnosticar: nombres de archivo,
   * modo de operación y el sobre SOAP crudo. Guardar el original evita ensanchar
   * `DianTestResult` con campos que ninguna pantalla lee.
   */
  private readonly persistedTestResult = signal<PersistedTestResult | null>(null);
  readonly loadingTestSet = signal(false);
  readonly checkingStatus = signal(false);
  readonly polling = signal(false);
  readonly pollAttempts = signal(0);
  readonly pollExhausted = signal(false);
  readonly diagnosing = signal(false);
  readonly abandoning = signal(false);
  /** Per-document answer from DIAN; null until the merchant asks for it. */
  readonly diagnosis = signal<TestSetDiagnosis | null>(null);
  readonly tipIndex = signal(0);

  // Step 3 (production transition)
  readonly readiness = signal<DianProductionReadiness | null>(null);
  readonly loadingReadiness = signal(false);
  readonly readinessError = signal<string | null>(null);
  readonly promoting = signal(false);
  readonly mutating = computed(() =>
    this.savingCredentials() || this.uploadingCertificate() || this.savingEnvironment() ||
    this.testingConnection() || this.runningTestSet() || this.checkingStatus() ||
    this.diagnosing() || this.abandoning() || this.promoting(),
  );

  // Step 5
  readonly auditLogs = signal<DianAuditLog[]>([]);
  readonly loadingAuditLogs = signal(false);
  readonly auditLogsError = signal<string | null>(null);
  readonly auditLogFilters = signal({ page: 1, limit: 20 });
  readonly auditLogTotalItems = signal(0);
  readonly auditLogTotalPages = computed(() =>
    Math.max(1, Math.ceil(this.auditLogTotalItems() / this.auditLogFilters().limit)),
  );
  readonly auditLogPage = computed(() => this.auditLogFilters().page);
  readonly auditLogTimezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  private auditLogsSubscription?: Subscription;

  // ── Typed Forms ───────────────────────────────────────────
  readonly credentialsForm: FormGroup<CredentialsForm> = this.fb.nonNullable.group({
    // VALIDADORES DE FORMATO, NO SOLO `required`.
    //
    // Este formulario tenía siete `required` pelados y ningún validador de forma,
    // mientras el riel de plataforma —un operador interno, una configuración—
    // tenía seis. La validación estaba invertida respecto al riesgo: acá un
    // `software_id` mal copiado no lo rechaza nadie, y si llega a la DIAN el
    // documento nunca clasifica, indistinguible de una cola atascada, con el
    // consecutivo del set ya gastado.
    //
    // Son el espejo del DTO del backend (`@IsUUID`, forma del NIT). Viven en
    // `shared/utils/dian-validators` para que las cuatro puertas de entrada
    // rechacen lo mismo.
    configuration_type: ['invoicing' as DianConfigurationType],
    name: ['', [Validators.required]],
    nit_type: ['NIT'],
    nit: ['', [Validators.required, nitFormatValidator]],
    nit_dv: [''],
    software_id: ['', [Validators.required, dianUuidValidator]],
    software_pin: ['', [Validators.required, dianSoftwarePinValidator]],
    test_set_id: ['', [dianUuidValidator]],
  }, {
    // `nitDvValidator` es de GRUPO, no de control: compara `nit` con `nit_dv`, y
    // un validador de control no puede ver a su hermano. Ya existía en
    // `shared/utils/nit.util.ts` y ninguna de las tres superficies lo usaba.
    //
    // Importa porque el DV no es decorativo: entra en el CUFE, así que un dígito
    // equivocado hace que la DIAN recompute un hash distinto y rechace cada
    // documento emitido, con su consecutivo ya gastado.
    validators: [nitDvValidator],
  });

  readonly certificateForm: FormGroup<CertificateForm> = this.fb.nonNullable.group({
    certificate_password: ['', [Validators.required]],
  });

  /**
   * Texto del desajuste NIT↔DV.
   *
   * Constante y no `computed`: el mensaje no depende del estado, solo su
   * visibilidad, y esa la decide el `@if` del template leyendo el formulario —el
   * mismo patrón que ya usa `[disabled]="credentialsForm.invalid"`, que funciona
   * porque la validez cambia por eventos del DOM y esos disparan detección.
   *
   * Se toma del mapa compartido para que este formulario no redacte su propia
   * versión del mismo rechazo.
   */
  readonly nitDvMessage = DIAN_VALIDATION_MESSAGES['nitDv'];

  // ── Typed getters (per vendix-angular-forms skill) ───────
  get configurationTypeControl(): FormControl<DianConfigurationType> {
    return this.credentialsForm.controls.configuration_type;
  }
  get nameControl(): FormControl<string> { return this.credentialsForm.controls.name; }
  get nitControl(): FormControl<string> { return this.credentialsForm.controls.nit; }
  get nitDvControl(): FormControl<string> { return this.credentialsForm.controls.nit_dv; }
  get softwareIdControl(): FormControl<string> { return this.credentialsForm.controls.software_id; }
  get softwarePinControl(): FormControl<string> { return this.credentialsForm.controls.software_pin; }
  get testSetIdControl(): FormControl<string> { return this.credentialsForm.controls.test_set_id; }
  get certificatePasswordControl(): FormControl<string> { return this.certificateForm.controls.certificate_password; }

  // ── Static configuration ──────────────────────────────────
  readonly stepsConfig: StepsLineItem[] = [
    { label: 'Credenciales' },
    { label: 'Certificado' },
    { label: 'Ambiente' },
    { label: 'Prueba' },
    { label: 'Registros' },
  ];

  readonly visibleSteps = computed(() =>
    this.showHistory() ? this.stepsConfig : this.stepsConfig.slice(0, 4),
  );

  readonly nitTypeOptions: SelectorOption[] = [
    { value: 'NIT', label: 'NIT' },
    { value: 'CC', label: 'Cédula de Ciudadanía (CC)' },
    { value: 'CE', label: 'Cédula de Extranjería (CE)' },
    { value: 'TI', label: 'Tarjeta de Identidad (TI)' },
    { value: 'PP', label: 'Pasaporte (PP)' },
    { value: 'NIT_EXTRANJERIA', label: 'NIT Extranjeria' },
  ];

  // ── Derived state ─────────────────────────────────────────
  /** True when a certificate is already stored, so re-upload is optional. */
  readonly hasCertificate = computed(
    () => {
      const config = this.selectedConfig();
      return config?.certificate_present ?? !!config?.certificate_s3_key;
    },
  );

  /**
   * Puente del control a señal.
   *
   * `form.value` es una PROPIEDAD, no una señal: leerla dentro de un `computed`
   * lo evalúa una vez con el estado inicial y no vuelve a recalcular, así que el
   * texto de ayuda se quedaría hablando de facturación de venta después de
   * elegir documento soporte.
   */
  private readonly configurationTypeValue = toSignal(
    this.configurationTypeControl.valueChanges.pipe(
      startWith(this.configurationTypeControl.value),
    ),
    { initialValue: this.configurationTypeControl.value },
  );

  readonly isEditingConfig = computed(() => this.selectedConfig() !== null);

  /** Alta de factura de venta en contexto tienda: se redirige al asistente. */
  readonly salesInvoiceRedirected = computed(
    () =>
      this.redirectSalesInvoice() &&
      !this.isEditingConfig() &&
      !this.configurationTypeLocked() &&
      this.effectiveConfigurationType() === 'invoicing',
  );

  goToActivation(): void {
    this.cancelled.emit();
    void this.router.navigate(['/admin/invoicing/activation']);
  }

  /** El eje real: el de la configuración editada, o el elegido en el alta. */
  readonly effectiveConfigurationType = computed<DianConfigurationType>(
    () =>
      toDianConfigurationType(this.selectedConfig()?.configuration_type) ??
      this.configurationTypeValue() ??
      'invoicing',
  );

  private readonly supportSetPanel = viewChild(DianSupportTestSetPanelComponent);

  /** Guardar solo el PIN no cambia NIT ni software: sin esto su error seguiría a la vista. */
  private readonly credentialsSaves = signal(0);

  /** Configuración guardada de documento soporte o nómina que aún puede heredar. */
  readonly inheritanceTarget = computed(() => {
    const cfg = this.selectedConfig();
    if (!cfg || this.testSetPassed()) return null;
    if (!INHERITANCE_CONFIGURATION_TYPES.includes(this.effectiveConfigurationType())) return null;
    return { id: cfg.id, key: `${cfg.nit}|${cfg.software_id}|${this.credentialsSaves()}` };
  });

  readonly configurationTypeLabel = computed(
    () =>
      DIAN_CONFIGURATION_TYPE_LABELS[this.effectiveConfigurationType()] ??
      'Facturación electrónica',
  );

  /**
   * Qué implica el eje elegido, dicho ANTES de pedir credenciales: cada
   * habilitación tiene su propio set de pruebas ante la DIAN y su propia clave
   * de documento (CUFE con ClTec sólo la factura de venta; el resto, CUDE/CUDS/
   * CUNE con el Software-PIN).
   */
  readonly configurationTypeHint = computed(() => {
    const requirements = requirementsFor(
      defaultDocumentTypeFor(this.effectiveConfigurationType()),
    );
    const numbering = requirements.requires_authorized_range
      ? 'Numera contra una Autorización de Numeración propia de la DIAN.'
      : 'No cuelga de una Autorización de Numeración: lleva consecutivo propio.';
    return `${requirements.label}. ${numbering} Su clave es un ${requirements.key_algorithm}. Es una habilitación independiente: tiene su propio set de pruebas y su propio estado ante la DIAN.`;
  });

  readonly configurationTypeOptions = computed<SelectorOption[]>(() => {
    const taken = this.takenConfigurationTypes();
    return DIAN_CONFIGURATION_TYPES.map((type) => {
      const alreadyConfigured = taken.includes(type);
      return {
        value: type,
        label: DIAN_CONFIGURATION_TYPE_LABELS[type],
        description: alreadyConfigured
          ? 'Ya configurada — ábrela desde su tarjeta para ajustarla'
          : requirementsFor(defaultDocumentTypeFor(type)).label,
        disabled: alreadyConfigured,
      };
    });
  });

  /**
   * Tri-state verdict of the test set. `pending` is the state the old UI could
   * not express: DIAN has the batch but has not judged it, which is neither
   * success nor failure and must NOT invite a re-send.
   */
  /**
   * Datos del panel técnico, atados al lote VIGENTE por su ZipKey.
   *
   * El snapshot trae nombres de archivo y sobre SOAP del lote que lo generó. Si el
   * veredicto en pantalla ya es de otro lote, mostrar ese snapshot al lado sería la
   * misma clase de mentira que se arregló esta semana —una pantalla afirmando cosas
   * de un lote que no es el vigente—. Ante desacuerdo, no se muestra nada.
   */
  readonly technicalResult = computed<DianTechnicalResponseData | null>(() => {
    const snapshot = this.persistedTestResult();
    if (!snapshot) return null;
    const live = this.testSetResult()?.zip_key ?? null;
    if (live && snapshot.zip_key && live !== snapshot.zip_key) return null;
    return snapshot as DianTechnicalResponseData;
  });

  readonly testSetState = computed<TestSetState>(() => {
    if (this.runningTestSet()) return 'running';
    const result = this.testSetResult();
    if (!result) return 'idle';

    // El backend es la autoridad sobre el estado del lote, igual que con
    // `stalled`. Antes esto se derivaba solo de los booleanos y el
    // `return 'pending'` de abajo convertía cualquier estado que no fuera
    // success/pending/rejected en «la DIAN está validando tu set de pruebas».
    // Un lote DESCARTADO cae justo ahí: la pantalla afirmaba que la DIAN estaba
    // validando un lote que el usuario acababa de descartar.
    if (this.testSetWait()?.state === 'abandoned') return 'idle';

    if (result.success) return 'passed';
    if (result.pending) return 'pending';
    if (result.rejected) return 'rejected';
    return 'pending';
  });

  readonly currentTip = computed(
    () => DIAN_TIPS[this.tipIndex() % DIAN_TIPS.length],
  );

  /**
   * Backend reading of the wait. The frontend must not re-derive "stalled" from
   * its own clock: the browser timer resets on every navigation, while the
   * backend measures from `executed_at`, which is the only stable origin.
   */
  readonly testSetWait = computed(() => this.testSetResult()?.wait ?? null);

  /** True once waiting has stopped being a strategy for this batch. */
  readonly testSetStalled = computed(
    () => this.testSetWait()?.stalled === true,
  );

  /**
   * Cuántos documentos lleva el lote, según lo que el backend realmente envió.
   * La copia decía "50 documentos" —la composición de 2019— cuando `own_software`
   * envía 4. El dato ya venía en el resultado (`total_documents`) y nadie lo
   * leía: un número escrito a mano en la UI envejece sin que nada lo delate.
   */
  readonly testSetDocumentsLabel = computed(() => {
    const result = this.testSetResult();
    // GENERADOS ≠ TRANSMITIDOS con el envío en dos fases: las notas solo salen
    // después de que la DIAN registre las facturas que referencian, y si no las
    // registra dentro del tope quedan retenidas. `total_documents` conserva el
    // significado de generados, así que decir «50 documentos» sobre un lote del
    // que salieron 30 era exacto y engañoso a la vez.
    const transmitted = result?.transmitted_documents ?? null;
    const generated = result?.generated_documents ?? result?.total_documents ?? null;

    if (transmitted !== null && generated !== null && transmitted !== generated) {
      return `${transmitted} de ${generated} documentos`;
    }
    const total = generated;
    if (!total) return 'los documentos de habilitación';
    return `${total} documento${total === 1 ? '' : 's'}`;
  });

  /** El rastro de la fase de notas, o `null` si no hubo dos fases. */
  readonly notePhase = computed(() => this.testSetResult()?.note_phase ?? null);

  /**
   * ¿Quedaron notas generadas y sin transmitir?
   *
   * Es el estado que la UI no sabía nombrar. Sin esto el operador veía un lote de
   * 30 con una etiqueta de 50 y ninguna explicación, y las 20 notas retenidas
   * —con su numeración autorizada ya reservada dentro de un XML firmado— eran
   * invisibles.
   */
  readonly hasDeferredNotes = computed(() => {
    const phase = this.notePhase();
    return !!phase && phase.sent === false && phase.deferred_count > 0;
  });

  /** Rango de consecutivos retenidos, para que se sepan CUÁLES, no solo cuántos. */
  readonly deferredConsecutivesLabel = computed(() => {
    const list = this.notePhase()?.deferred_consecutives ?? [];
    if (!list.length) return null;
    const from = Math.min(...list);
    const to = Math.max(...list);
    return from === to ? `${from}` : `${from} – ${to}`;
  });

  /**
   * Batches submitted before per-document keys were persisted cannot be asked
   * about by CUFE — offering the button would only produce a 412.
   */
  readonly canDiagnoseDocuments = computed(
    () => this.testSetWait()?.diagnosable !== false,
  );

  /**
   * Ticks while the UI is waiting, so the elapsed-time label stays live. A
   * `computed` reading `Date.now()` alone would never re-evaluate: the signal
   * graph has no idea the clock moved.
   */
  private readonly nowTick = signal(0);

  /** Human "hace X" label for how long DIAN has held the batch. */
  readonly waitingSinceLabel = computed(() => {
    this.nowTick();
    const started = this.testSetResult()?.executed_at;
    if (!started) return null;
    const elapsedMs = Date.now() - new Date(started).getTime();
    if (Number.isNaN(elapsedMs) || elapsedMs < 0) return null;
    const minutes = Math.floor(elapsedMs / 60_000);
    if (minutes < 1) return 'hace menos de un minuto';
    if (minutes < 60) return `hace ${minutes} minuto${minutes === 1 ? '' : 's'}`;
    const hours = Math.floor(minutes / 60);
    if (hours < 24) return `hace ${hours} hora${hours === 1 ? '' : 's'}`;
    const days = Math.floor(hours / 24);
    return `hace ${days} día${days === 1 ? '' : 's'}`;
  });

  /** The DIAN test set is the gate for production; nothing else unlocks it. */
  readonly testSetPassed = computed(() => {
    const status = this.selectedConfig()?.enablement_status;
    return status === 'test_set_passed' || status === 'enabled';
  });

  readonly alreadyInProduction = computed(
    () =>
      this.selectedConfig()?.environment === 'production' &&
      this.selectedConfig()?.enablement_status === 'enabled',
  );

  readonly readinessBlockers = computed(
    () => this.readiness()?.checks.filter((c) => !c.satisfied) ?? [],
  );

  /**
   * Los tres cortes del checklist. Se derivan de `checks` en vez de leer los
   * arrays `actionable` / `waiting_on_dian` / `warnings` del backend para que la
   * pantalla siga funcionando contra un backend que aún no los envía — el
   * criterio es exactamente el mismo (`severity` y `blocked_by`, con los mismos
   * valores por defecto).
   */
  private readonly unsatisfiedChecks = computed(
    () => this.readiness()?.checks.filter((c) => !c.satisfied) ?? [],
  );

  readonly readinessWarnings = computed(() =>
    this.unsatisfiedChecks().filter((c) => c.severity === 'warning'),
  );

  readonly actionableBlockers = computed(() =>
    this.unsatisfiedChecks().filter(
      (c) => c.severity !== 'warning' && (c.blocked_by ?? 'vendix') === 'vendix',
    ),
  );

  readonly dianPendingChecks = computed(() =>
    this.unsatisfiedChecks().filter(
      (c) => c.severity !== 'warning' && c.blocked_by === 'dian',
    ),
  );

  readonly satisfiedChecks = computed(
    () => this.readiness()?.checks.filter((c) => c.satisfied) ?? [],
  );

  /**
   * Temporizadores del asistente, como suscripciones RxJS y no como
   * `setInterval`.
   *
   * POR QUÉ IMPORTA: un `setInterval` sólo muere si alguien se acuerda de
   * llamar a `clearInterval`. Aquí lo hacía `destroyRef.onDestroy`, pero el
   * asistente pasó a montarse también desde la consola de super admin, donde el
   * injector de la ruta se CACHEA y no se destruye al cambiar de tenant: un
   * temporizador superviviente seguiría interrogando a la DIAN por el
   * contribuyente que el operador ya cerró. `takeUntilDestroyed(destroyRef)`
   * ata el flujo al componente y no depende de que nadie recuerde nada.
   */
  private pollSubscription: Subscription | null = null;
  private tipSubscription: Subscription | null = null;

  constructor() {
    // C7 (Parte C): NIT, DV y tipo nunca se escriben aquí; vienen de la identidad.
    this.credentialsForm.controls.nit.disable({ emitEvent: false });
    this.credentialsForm.controls.nit_dv.disable({ emitEvent: false });
    this.credentialsForm.controls.nit_type.disable({ emitEvent: false });
    // H20: el ámbito es un input; leerlo en el constructor siempre daba 'store'.
    // El effect lo lee ya enlazado y recarga si el host lo cambia.
    effect(() => {
      const scope = this.identityScope();
      untracked(() => this.loadIdentity(scope));
    });

    // Sync initial inputs → internal signals (react to changes from parent)
    effect(() => {
      const cfg = this.initialConfig();
      this.selectedConfig.set(cfg);
      if (cfg) {
        this.patchCredentialsForm(cfg);
        this.selectedEnvironment.set(cfg.environment);
        // Recover the real test-set state from the server instead of showing a
        // blank panel: a batch submitted in a previous session may still be
        // pending, or may already have been approved.
        this.loadTestResults(cfg.id);
      } else {
        this.resetForms();
      }
    });

    let previousAuditConfigId: number | null | undefined;
    effect(() => {
      const step = this.activeStep();
      const configId = this.selectedConfig()?.id ?? null;
      untracked(() => {
        if (configId !== previousAuditConfigId) {
          previousAuditConfigId = configId;
          this.auditLogsSubscription?.unsubscribe();
          this.auditLogs.set([]);
          this.auditLogFilters.set({ page: 1, limit: 20 });
          this.auditLogTotalItems.set(0);
          this.auditLogsError.set(null);
          this.loadingAuditLogs.set(false);
        } else if (step !== 4) {
          this.auditLogsSubscription?.unsubscribe();
          this.loadingAuditLogs.set(false);
        }
        if (step === 4 && configId !== null) this.loadAuditLogs();
      });
    });

    effect(() => {
      const step = this.initialStep();
      if (typeof step === 'number') this.activeStep.set(step);
    });

    // El eje con el que abrió el host. Sólo aplica al alta: en edición manda el
    // de la configuración, y pisarlo con el input movería la configuración de
    // habilitación sin que nadie lo pidiera.
    effect(() => {
      const preset = this.configurationType();
      if (!preset) return;
      if (this.initialConfig()) return;
      if (this.configurationTypeControl.value === preset) return;
      this.configurationTypeControl.setValue(preset);
    });

    // The certificate password only matters when a NEW file is being uploaded;
    // requiring it unconditionally blocked "Continuar" for tenants that already
    // have a certificate stored.
    effect(() => {
      const needsPassword = !!this.selectedFile();
      const control = this.certificatePasswordControl;
      if (needsPassword) control.setValidators([Validators.required]);
      else control.clearValidators();
      control.updateValueAndValidity({ emitEvent: false });
    });

    this.loadResolutions();
    this.destroyRef.onDestroy(() => {
      this.stopPolling();
      this.stopTips();
    });
  }

  // ── Helpers ───────────────────────────────────────────────
  isCertExpired(): boolean {
    const expiry = this.selectedConfig()?.certificate_expiry;
    if (!expiry) return false;
    const t = new Date(expiry).getTime();
    return !isNaN(t) && t < Date.now();
  }

  getEnablementStatusLabel(status: string): string {
    const labels: Record<string, string> = {
      not_started: 'No iniciado',
      testing: 'En pruebas',
      test_set_passed: 'Set de pruebas aprobado',
      enabled: 'Habilitado',
      suspended: 'Suspendido',
      expired: 'Vencido',
    };
    return labels[status] || status;
  }

  getEnablementStatusClass(status: string): string {
    const classes: Record<string, string> = {
      not_started: 'bg-[var(--color-surface-secondary)] text-text-secondary',
      testing: 'bg-warning-light text-warning',
      test_set_passed: 'bg-[var(--color-info-light)] text-[var(--color-info)]',
      enabled: 'bg-success-light text-success',
      suspended: 'bg-error-light text-error',
      expired: 'bg-error-light text-error',
    };
    return classes[status] || 'bg-[var(--color-surface-secondary)] text-text-secondary';
  }

  private resetForms(): void {
    this.credentialsForm.reset({
      // El eje preseleccionado por el host sobrevive al reset: se abrió el
      // asistente desde la tarjeta de ESA habilitación.
      configuration_type: this.configurationType() ?? 'invoicing',
      name: '',
      nit_type: 'NIT',
      nit: '',
      nit_dv: '',
      software_id: '',
      software_pin: '',
      test_set_id: '',
    });
    // Create mode requires a pin; restore validator (cleared on edit).
    this.softwarePinControl.setValidators([Validators.required]);
    this.softwarePinControl.updateValueAndValidity({ emitEvent: false });
    this.applyIdentityToForm();
    this.certificateForm.reset({ certificate_password: '' });
    this.selectedFile.set(null);
    this.selectedEnvironment.set('test');
    this.testResult.set(null);
    this.testSetResult.set(null);
    this.persistedTestResult.set(null);
    this.selectedResolutionId.set(null);
    this.auditLogsSubscription?.unsubscribe();
    this.auditLogs.set([]);
    this.auditLogFilters.set({ page: 1, limit: 20 });
    this.auditLogTotalItems.set(0);
    this.auditLogsError.set(null);
    this.loadingAuditLogs.set(false);
    // A fresh config has no batch in flight; drop any timer from the previous one.
    this.stopPolling();
    this.pollAttempts.set(0);
    this.pollExhausted.set(false);
    this.readiness.set(null);
    this.readinessError.set(null);
    this.loadingReadiness.set(false);
    this.resolutionsError.set(null);
    this.resolutionsLoading.set(false);
  }

  private patchCredentialsForm(cfg: DianConfig): void {
    this.credentialsForm.patchValue({
      configuration_type: toDianConfigurationType(cfg.configuration_type) ?? 'invoicing',
      name: cfg.name,
      nit_type: cfg.nit_type,
      nit: cfg.nit,
      nit_dv: cfg.nit_dv || '',
      software_id: cfg.software_id,
      // Prefill the masked sentinel so the merchant SEES the PIN is stored
      // (a blank field read as "it wasn't saved" and invited a re-type).
      // `saveCredentials()` strips the sentinel, so the real secret is never
      // overwritten unless a new value is typed.
      software_pin: cfg.software_pin_encrypted ? MASKED_SECRET : '',
      test_set_id: cfg.test_set_id || '',
    });
    this.softwarePinControl.clearValidators();
    this.softwarePinControl.updateValueAndValidity({ emitEvent: false });
    this.applyIdentityToForm();
  }

  /** C7 (Parte C): lee NIT, DV y tipo de la Identidad fiscal (solo lectura). */
  private loadIdentity(scope: 'store' | 'organization' = this.identityScope()): void {
    this.identitySubscription?.unsubscribe();
    this.identityLoadError.set(false);
    this.identitySubscription = this.fiscalOps
      .getFiscalDataSettings(scope)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (envelope: FiscalDataEnvelope) => {
          this.identity.set(this.unwrapIdentity(envelope));
          this.identityLoaded.set(true);
          this.applyIdentityToForm();
        },
        error: () => {
          this.identity.set(null);
          this.identityLoadError.set(true);
          this.identityLoaded.set(true);
          this.applyIdentityToForm();
        },
      });
  }

  /** «Esta tienda tiene otro NIT»: aquí el NIT es de solo lectura. */
  editIdentity(): void {
    void this.router.navigate(['/admin/fiscal/identity']);
  }

  /** Reintenta leer la Identidad fiscal tras un fallo de carga. */
  retryIdentity(): void {
    this.loadIdentity();
  }

  private unwrapIdentity(envelope: FiscalDataEnvelope): FiscalDataSettings | null {
    if (envelope && 'fiscal_data' in envelope) return envelope.fiscal_data ?? null;
    const wrapped = envelope as { data?: { fiscal_data?: FiscalDataSettings | null } } | null;
    return wrapped?.data?.fiscal_data ?? null;
  }

  private applyIdentityToForm(): void {
    const id = this.identity();
    this.credentialsForm.patchValue({
      nit: id?.nit?.toString().trim() ?? '',
      nit_dv: id?.nit_dv?.toString().trim() ?? '',
      nit_type: id?.nit_type || 'NIT',
    });
  }

  // ── Step 1: Save Credentials ──────────────────────────────
  saveCredentials(): void {
    if (this.credentialsForm.invalid || !this.identityHasNit()) {
      this.credentialsForm.markAllAsTouched();
      return;
    }

    this.savingCredentials.set(true);
    const v = this.credentialsForm.getRawValue();
    const payload: Record<string, unknown> = {
      name: v.name,
      nit: v.nit,
      nit_type: v.nit_type,
      nit_dv: v.nit_dv || null,
      software_id: v.software_id,
      test_set_id: v.test_set_id || null,
    };
    // Only send software_pin when user actually entered one. The masked
    // sentinel '****' is what the backend returns on GET — never a real value.
    if (v.software_pin && v.software_pin !== MASKED_SECRET) {
      payload['software_pin'] = v.software_pin;
    }

    const cfg = this.selectedConfig();

    // `configuration_type` viaja SÓLO en el alta. El backend acepta cambiarlo en
    // un PATCH, pero mover una configuración de eje la separaría del set de
    // pruebas y de la numeración que la DIAN le aprobó bajo el eje anterior.
    if (!cfg) {
      payload['configuration_type'] = v.configuration_type;
    }

    const request$ = cfg
      ? this.invoicingService.updateDianConfig(cfg.id, payload)
      : this.invoicingService.createDianConfig(payload);

    request$
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (response: any) => {
          const persisted: DianConfig = response?.data || response;
          this.selectedConfig.set(persisted);
          this.credentialsSaves.update((n) => n + 1);
          this.savingCredentials.set(false);
          this.toast.success(cfg ? 'Credenciales actualizadas' : 'Credenciales guardadas');
          this.saved.emit(persisted);
          this.activeStep.set(1);
        },
        error: (err: any) => {
          this.savingCredentials.set(false);
          this.toast.error(extractApiErrorMessage(err) || 'Error al guardar credenciales');
        },
      });
  }

  // ── Step 2: Certificate ───────────────────────────────────
  onFileSelected(event: Event): void {
    const inputEl = event.target as HTMLInputElement;
    if (inputEl.files && inputEl.files.length > 0) {
      this.selectedFile.set(inputEl.files[0]);
    }
  }

  onDragOver(event: DragEvent): void {
    event.preventDefault();
    event.stopPropagation();
  }

  onDrop(event: DragEvent): void {
    event.preventDefault();
    event.stopPropagation();
    const f = event.dataTransfer?.files?.[0];
    if (!f) return;
    if (f.name.endsWith('.p12') || f.name.endsWith('.pfx')) {
      this.selectedFile.set(f);
    } else {
      this.toast.error('Solo se permiten archivos .p12 o .pfx');
    }
  }

  uploadCertificate(): void {
    const file = this.selectedFile();
    const cfg = this.selectedConfig();
    if (!file || !cfg || this.certificateForm.invalid) return;

    this.uploadingCertificate.set(true);
    const password = this.certificateForm.controls.certificate_password.value;

    // The backend persists only the s3_key (see vendix-s3-storage skill).
    // We pass file + password; the response only exposes certificate_present /
    // certificate_uses_kms (the s3 key location never leaves the backend).
    this.invoicingService.uploadDianCertificate(cfg.id, file, password)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (response: any) => {
          const persisted: DianConfig = response?.data || response;
          this.selectedConfig.set(persisted);
          this.uploadingCertificate.set(false);
          this.selectedFile.set(null);
          this.certificateForm.reset({ certificate_password: '' });
          this.toast.success('Certificado subido correctamente');
          this.saved.emit(persisted);
          this.activeStep.set(2);
        },
        error: (err: any) => {
          this.uploadingCertificate.set(false);
          this.toast.error(extractApiErrorMessage(err) || 'Error al subir certificado');
        },
      });
  }

  // ── Step 3: Environment + production transition ───────────
  setEnvironment(env: 'test' | 'production'): void {
    if (this.mutating()) return;
    // Production is not a free choice: DIAN only authorizes real emission after
    // the test set passes. Selecting it earlier would produce a 412 on save, so
    // the option is refused up front with the reason.
    if (env === 'production' && !this.testSetPassed()) {
      this.toast.error(
        'Primero debes aprobar el set de pruebas de la DIAN para pasar a producción.',
      );
      return;
    }
    this.selectedEnvironment.set(env);
    if (env === 'production') this.loadReadiness();
  }

  saveEnvironment(): void {
    if (this.mutating()) return;
    const cfg = this.selectedConfig();
    if (!cfg) return;

    if (this.selectedEnvironment() === cfg.environment) {
      this.activeStep.set(3);
      return;
    }

    this.savingEnvironment.set(true);
    this.invoicingService
      .updateDianConfig(cfg.id, { environment: this.selectedEnvironment() })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (response: any) => {
          const persisted: DianConfig = response?.data || response;
          this.selectedConfig.set(persisted);
          this.savingEnvironment.set(false);
          this.toast.success('Ambiente actualizado');
          this.saved.emit(persisted);
          this.activeStep.set(3);
        },
        error: (err: any) => {
          this.savingEnvironment.set(false);
          this.toast.error(extractApiErrorMessage(err) || 'Error al cambiar ambiente');
        },
      });
  }

  /** Loads the production checklist so the merchant sees what is still missing. */
  loadReadiness(): void {
    const cfg = this.selectedConfig();
    if (!cfg) return;
    this.loadingReadiness.set(true);
    this.readinessError.set(null);
    this.invoicingService
      .getDianProductionReadiness(cfg.id)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (response: any) => {
          this.readiness.set(response?.data ?? response ?? null);
          this.readinessError.set(null);
          this.loadingReadiness.set(false);
        },
        error: () => {
          this.readiness.set(null);
          this.readinessError.set('No se pudieron consultar los requisitos de producción.');
          this.loadingReadiness.set(false);
        },
      });
  }

  /**
   * Switches the configuration to real emission. The backend re-checks every
   * prerequisite, so a stale checklist in the UI can never let this through.
   */
  promoteToProduction(): void {
    const cfg = this.selectedConfig();
    if (!cfg) return;
    this.promoting.set(true);
    this.invoicingService
      .promoteDianToProduction(cfg.id)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (response: any) => {
          const persisted: DianConfig = response?.data || response;
          this.selectedConfig.set(persisted);
          this.selectedEnvironment.set('production');
          this.promoting.set(false);
          this.toast.success(
            this.isSupportSet()
              ? 'Documento soporte activado en producción. Ya puedes emitir documentos soporte reales.'
              : 'Facturación electrónica activada en producción. Ya puedes emitir facturas reales.',
          );
          this.saved.emit(persisted);
          this.loadReadiness();
        },
        error: (err: any) => {
          this.promoting.set(false);
          this.toast.error(
            extractApiErrorMessage(err) ||
              'No se pudo pasar a producción: revisa los requisitos pendientes.',
          );
          // Refresh the checklist so the reason is visible, not just a toast.
          this.loadReadiness();
        },
      });
  }

  // ── Step 4: Test connection ───────────────────────────────
  loadResolutions(): void {
    this.resolutionsLoading.set(true);
    this.resolutionsError.set(null);
    this.invoicingService.getResolutions()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (response: any) => {
          const list: InvoiceResolution[] = response?.data || [];
          this.resolutions.set(list);
          this.resolutionsError.set(null);
          this.resolutionsLoading.set(false);
          this.reconcileSelectedResolution();
        },
        error: () => {
          this.resolutions.set([]);
          this.resolutionsError.set('No se pudieron consultar las resoluciones de facturación.');
          this.resolutionsLoading.set(false);
        },
      });
  }

  /**
   * Preselecciona la resolución del set de pruebas.
   *
   * POR QUÉ EXISTE: el selector arrancaba vacío salvo que hubiera exactamente una
   * resolución, así que con dos o más había que volver a elegirla en cada entrada
   * al wizard — y elegir mal quema un bloque de consecutivos autorizados que no se
   * recupera. La resolución del último envío ya está persistida en
   * `last_test_result.resolution_id`, así que la elección del usuario sobrevive
   * sin necesidad de columna nueva.
   *
   * Se llama desde las DOS cargas (resoluciones y resultados) porque son
   * asíncronas e independientes: cuál termina primero no debe cambiar el
   * resultado. Solo escribe si el selector está vacío, así que nunca pisa una
   * elección hecha a mano.
   */
  private reconcileSelectedResolution(): void {
    if (this.testNumberingId() !== null) return;

    const list = this.testNumberings();
    if (list.length === 0) return;

    const remembered = this.testSetResult()?.resolution_id ?? null;
    if (remembered !== null && list.some((res) => res.id === remembered)) {
      this.selectedResolutionId.set(remembered);
      return;
    }

    // Con una sola candidata no hay nada que elegir: dejar el selector vacío solo
    // deshabilitaba el botón de ejecutar sin motivo.
    if (list.length === 1) {
      this.selectedResolutionId.set(list[0].id);
    }
  }

  /**
   * Rehydrates the test-set panel from the persisted `last_test_result`. Without
   * this the UI forgot every submission on reload — which is how a perfectly
   * healthy pending batch looked like "nothing happened".
   */
  private loadTestResults(configId: number): void {
    // El panel de documento soporte lee y consulta su propio resultado.
    // `untracked`: un effect llama aquí y no debe depender del tipo elegido.
    if (untracked(() => this.isSupportSet())) {
      this.testSetResult.set(null);
      this.persistedTestResult.set(null);
      return;
    }
    this.loadingTestSet.set(true);
    this.invoicingService
      .getDianTestResults(configId)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (response: any) => {
          const payload = response?.data ?? response;
          const persisted: PersistedTestResult | null =
            payload?.last_result ?? null;
          this.loadingTestSet.set(false);
          if (!persisted || !persisted.executed_at) {
            this.testSetResult.set(null);
            this.persistedTestResult.set(null);
            return;
          }
          const mapped = this.mapPersistedResult(persisted, payload?.environment);
          this.testSetResult.set(mapped);
          this.persistedTestResult.set(persisted);
          // La resolución del último envío ya está en el resultado persistido:
          // reconciliar aquí es lo que evita tener que volver a elegirla.
          this.reconcileSelectedResolution();
          if (mapped.pending) {
            // Resolve the verdict right away; DIAN may have finished while the
            // merchant was away.
            this.checkTestSetStatus(true);
          }
        },
        error: () => {
          this.loadingTestSet.set(false);
        },
      });
  }

  private mapPersistedResult(
    persisted: PersistedTestResult,
    environment?: string,
  ): DianTestResult {
    const dian = persisted.dian_response ?? {};
    const success = dian.success === true;
    const pending = persisted.pending === true;
    const rejected = persisted.rejected === true;
    return {
      success,
      pending,
      rejected,
      environment: environment ?? this.selectedConfig()?.environment ?? 'test',
      response_time_ms: 0,
      message: success
        ? 'La DIAN validó el set de pruebas.'
        : pending
          ? 'La DIAN recibió el set y sigue validándolo.'
          : `La DIAN rechazó el set de pruebas: ${dian.status_message ?? 'sin detalle'}`,
      dian_status: dian.status_code,
      status_message: dian.status_message,
      error_messages: dian.error_messages ?? [],
      tracking_id: persisted.tracking_id ?? persisted.zip_key ?? undefined,
      zip_key: persisted.zip_key ?? null,
      total_documents: persisted.total_documents ?? 50,
      invoices_count: persisted.invoices ?? 30,
      debit_notes_count: persisted.debit_notes ?? 10,
      credit_notes_count: persisted.credit_notes ?? 10,
      executed_at: persisted.executed_at ?? null,
      rechecked_at: persisted.rechecked_at ?? null,
      number_from: persisted.number_from ?? null,
      number_to: persisted.number_to ?? null,
      resolution_id: persisted.resolution_id ?? null,
      poll_history: persisted.poll_history,
    };
  }

  /**
   * Asks DIAN for the verdict of the batch already submitted. NEVER re-sends
   * documents, so it is safe to call on a timer and from a button.
   *
   * @param silent when true (automatic poll) only terminal outcomes raise toasts.
   */
  checkTestSetStatus(silent = false): void {
    const cfg = this.selectedConfig();
    if (!cfg) return;
    if (this.checkingStatus()) return;

    this.checkingStatus.set(true);
    this.invoicingService
      .checkDianTestSetStatus(cfg.id)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (response: any) => {
          const result: DianTestResult = response?.data ?? response;
          this.checkingStatus.set(false);
          this.applyTestSetOutcome(
            {
              ...this.testSetResult(),
              ...result,
              // The re-poll response carries no counts when the batch predates
              // this feature; keep whatever we already had.
              total_documents:
                result.total_documents ??
                this.testSetResult()?.total_documents ??
                50,
              invoices_count:
                result.invoices_count ?? this.testSetResult()?.invoices_count ?? 30,
              debit_notes_count:
                result.debit_notes_count ??
                this.testSetResult()?.debit_notes_count ??
                10,
              credit_notes_count:
                result.credit_notes_count ??
                this.testSetResult()?.credit_notes_count ??
                10,
            } as DianTestResult,
            silent,
          );
        },
        error: (err: any) => {
          this.checkingStatus.set(false);
          if (!silent) {
            this.toast.error(
              extractApiErrorMessage(err) || 'No se pudo consultar el estado en la DIAN',
            );
          }
        },
      });
  }

  /**
   * Single place where a test-set outcome updates the UI: keeps the toast, the
   * polling lifecycle and the config refresh consistent no matter whether the
   * outcome came from a run, an automatic poll or a manual re-check.
   */
  private applyTestSetOutcome(result: DianTestResult, silent: boolean): void {
    this.testSetResult.set(result);
    // Un envío nuevo cambia el ZipKey, y `technicalResult` oculta el snapshot en
    // cuanto deja de coincidir. Se re-lee para que el panel técnico hable del lote
    // que se acaba de mandar, que es justo cuando hace falta.
    this.loadTechnicalSnapshot();

    if (result.success) {
      this.stopPolling();
      this.toast.success('La DIAN aprobó el set de pruebas. Habilitación completa.');
      this.refreshConfig();
      return;
    }

    if (result.rejected) {
      this.stopPolling();
      this.toast.error(
        result.error_messages?.length
          ? `La DIAN rechazó el set: ${result.error_messages[0]}`
          : result.message || 'La DIAN rechazó el set de pruebas.',
      );
      this.refreshConfig();
      return;
    }

    // Pending, but the backend already decided the wait is no longer productive.
    // Polling a stalled batch can only ever repeat "en proceso", so the browser
    // timer stops and the card switches to the decision it actually needs.
    if (result.wait?.stalled) {
      this.stopPolling();
      this.pollExhausted.set(true);
      if (!silent) {
        this.toast.warning(
          result.wait.reason ??
            'La DIAN no emite veredicto para este lote. Diagnostica los documentos o descártalo y reenvía.',
        );
      }
      return;
    }

    // Still pending.
    if (!silent) {
      this.toast.info(
        'La DIAN sigue validando el set. Te avisamos en cuanto responda.',
      );
    }
    this.startPolling();
  }

  /**
   * Re-lee `last_test_result` SIN efectos: no toca el veredicto, no arranca el
   * sondeo, no lanza toasts.
   *
   * Separado de `loadTestResults` a propósito: ese método dispara
   * `checkTestSetStatus` cuando el lote está pendiente, y llamarlo desde
   * `applyTestSetOutcome` —que es a quien `checkTestSetStatus` le responde— cerraría
   * un ciclo de consultas a la DIAN sin fin.
   */
  private loadTechnicalSnapshot(): void {
    const cfg = this.selectedConfig();
    if (!cfg) return;
    this.invoicingService
      .getDianTestResults(cfg.id)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (response: any) => {
          const payload = response?.data ?? response;
          this.persistedTestResult.set(
            (payload?.last_result as PersistedTestResult) ?? null,
          );
        },
      });
  }

  /** El panel del set guarda su propio estado: sin esto seguiría ofreciendo enviarlo. */
  onInherited(): void {
    this.refreshConfig();
    this.supportSetPanel()?.reload();
  }

  refreshConfig(): void {
    const cfg = this.selectedConfig();
    if (!cfg) return;
    this.invoicingService
      .getDianConfigById(cfg.id)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (response: any) => {
          const refreshed: DianConfig = response?.data || response;
          this.selectedConfig.set(refreshed);
          this.saved.emit(refreshed);
        },
      });
  }

  // ── Polling lifecycle ─────────────────────────────────────
  private startPolling(): void {
    this.startTips();
    if (this.pollSubscription || this.pollExhausted()) return;
    this.polling.set(true);
    this.pollSubscription = timer(POLL_INTERVAL_MS, POLL_INTERVAL_MS)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe(() => {
        if (this.pollAttempts() >= MAX_AUTO_POLLS) {
          // Stop pestering DIAN: the ZipKey is persisted, so the merchant can
          // come back whenever and resolve the verdict with one click.
          this.pollExhausted.set(true);
          this.stopPolling();
          return;
        }
        this.pollAttempts.update((n) => n + 1);
        this.checkTestSetStatus(true);
      });
  }

  private stopPolling(): void {
    this.pollSubscription?.unsubscribe();
    this.pollSubscription = null;
    this.polling.set(false);
    this.stopTips();
  }

  /** Jumps to the Ambiente step and pulls the production checklist. */
  goToProduction(): void {
    this.activeStep.set(2);
    this.loadReadiness();
  }

  /** Restarts polling after the automatic window was exhausted. */
  resumePolling(): void {
    this.pollExhausted.set(false);
    this.pollAttempts.set(0);
    this.checkTestSetStatus(false);
  }

  /**
   * Asks DIAN, document by document, whether the batch reached its records.
   * Re-polling the ZipKey can only repeat "en proceso" forever; this is the
   * question that distinguishes a queued batch from one never classified.
   */
  diagnoseDocuments(): void {
    const config = this.selectedConfig();
    if (!config?.id || this.diagnosing()) return;

    this.diagnosing.set(true);
    this.invoicingService
      .getDianTestSetDocuments(config.id)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (response: any) => {
          const data: TestSetDiagnosis = response?.data ?? response;
          this.diagnosis.set(data);
          this.diagnosing.set(false);
          if (data?.verdict === 'not_registered') {
            this.toast.error(
              'La DIAN no tiene registrado ninguno de los documentos: el lote nunca se clasificó.',
            );
          } else {
            this.toast.success(
              `La DIAN registró ${data?.registered_count} de ${data?.sampled} documentos consultados.`,
            );
          }
        },
        error: (err) => {
          this.diagnosing.set(false);
          this.toast.error(
            extractApiErrorMessage(err) ||
              'No se pudo diagnosticar el set de pruebas',
          );
        },
      });
  }

  /**
   * Discards a batch DIAN never judged so a new set can be sent. Without this
   * the re-send guard leaves the configuration stuck behind a dead ZipKey and
   * the only way out is editing the database by hand.
   */
  abandonBatch(): void {
    const config = this.selectedConfig();
    if (!config?.id || this.abandoning()) return;

    this.abandoning.set(true);
    this.invoicingService
      .abandonDianTestSet(config.id)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          this.abandoning.set(false);
          this.stopPolling();
          this.pollExhausted.set(false);
          this.pollAttempts.set(0);
          this.diagnosis.set(null);
          this.testSetResult.set(null);
          // El lote descartado deja de existir para la pantalla; su sobre SOAP y
          // sus nombres de archivo se van con él.
          this.persistedTestResult.set(null);
          this.toast.success(
            'Lote descartado. Ya puedes ejecutar un nuevo set de pruebas.',
          );
        },
        error: (err) => {
          this.abandoning.set(false);
          this.toast.error(
            extractApiErrorMessage(err) || 'No se pudo descartar el lote',
          );
        },
      });
  }

  private startTips(): void {
    if (this.tipSubscription) return;
    this.tipSubscription = timer(TIP_ROTATION_MS, TIP_ROTATION_MS)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe(() => {
        this.tipIndex.update((i) => i + 1);
        this.nowTick.update((n) => n + 1);
      });
  }

  private stopTips(): void {
    this.tipSubscription?.unsubscribe();
    this.tipSubscription = null;
  }

  testConnection(): void {
    const cfg = this.selectedConfig();
    if (!cfg) return;
    this.testingConnection.set(true);
    this.invoicingService.testDianConnection(cfg.id)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (response: any) => {
          const result: DianTestResult = response?.data || response;
          this.testResult.set(result);
          this.testingConnection.set(false);
          if (result?.success) {
            this.toast.success('Conexión exitosa con la DIAN');
          } else {
            this.toast.error('Falló la conexión con la DIAN');
          }
        },
        error: (err: any) => {
          this.testingConnection.set(false);
          this.testResult.set({
            success: false,
            environment: cfg.environment || 'test',
            response_time_ms: 0,
            message: extractApiErrorMessage(err) || 'Error al probar conexión',
          });
          this.toast.error('Error al probar conexión');
        },
      });
  }

  runTestSet(): void {
    const cfg = this.selectedConfig();
    const resId = this.testNumberingId();
    if (!cfg || !resId || this.testSetBlocked()) return;
    // Guard in the UI too: a pending batch must be polled, never re-sent.
    if (this.testSetResult()?.pending) {
      this.toast.warning(
        'Ya hay un set de pruebas en validación. Consulta su estado en lugar de reenviarlo.',
      );
      return;
    }

    this.runningTestSet.set(true);
    this.testSetResult.set(null);
    this.persistedTestResult.set(null);
    this.pollExhausted.set(false);
    this.pollAttempts.set(0);
    this.startTips();

    // El POST solo ENCOLA (202 + job_id) y el resultado se sondea. Antes era
    // sincrónico y tardaba ~107 s, así que nginx lo cortaba a los 60 s con un 504
    // mientras el backend lo terminaba bien: el `next` no corría, la pantalla se
    // quedaba con el estado previo al envío y el toast decía «Error al ejecutar
    // set de pruebas» sobre un lote que sí había salido y ya había quemado su
    // bloque de consecutivos autorizados.
    this.invoicingService.runDianTestSet(cfg.id, resId)
      .pipe(
        switchMap((response: any) => {
          const jobId = String(response?.data?.job_id ?? response?.job_id ?? '');
          return pollAsyncJob(
            () =>
              this.invoicingService
                .getDianTestSetJob(cfg.id, jobId)
                .pipe(map((res: any) => res?.data ?? res)),
            {
              onStall: () =>
                this.toast.warning(
                  'El servicio de fondo no responde; consulta el estado más tarde.',
                ),
            },
          );
        }),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe({
        next: (job: any) => {
          this.runningTestSet.set(false);
          if (job?.status === 'failed') {
            this.stopTips();
            this.toast.error(
              job?.error || 'El envío del set de pruebas falló',
            );
            this.checkTestSetStatus(true);
            return;
          }
          const result: DianTestResult = job?.result as DianTestResult;
          // A non-success response is NOT automatically an error: `pending`
          // means the batch is queued at DIAN. The old code showed no feedback
          // at all in that case, which is why a healthy submission looked silent.
          this.applyTestSetOutcome(result, false);
          if (result?.pending) {
            this.toast.info(
              `La DIAN recibió ${this.testSetDocumentsLabel()} y los está validando. Puedes esperar aquí o volver más tarde.`,
            );
          }
        },
        error: (err: any) => {
          this.runningTestSet.set(false);
          this.stopTips();
          // PR 6 — distinguir timeout (consumidor muerto / sin respuesta) del resto.
          if (err?.name === 'TimeoutError') {
            this.toast.error(
              'El envío excedió el tiempo de espera. Consulta el estado del set antes de reenviar.',
            );
            this.checkTestSetStatus(true);
            return;
          }
          // No salió ningún lote: se avisa y se repone el resultado guardado,
          // sin preguntarle nada a la DIAN.
          if (parseApiError(err).errorCode === 'DIAN_TEST_SET_ALREADY_APPROVED') {
            this.toast.warning(extractApiErrorMessage(err));
            this.loadTestResults(cfg.id);
            return;
          }
          // 409 = a batch is already in flight for this config. Surface the real
          // state instead of a dead-end error.
          if (err?.status === 409) {
            this.toast.warning(
              extractApiErrorMessage(err) ||
                'Ya hay un set de pruebas en validación en la DIAN.',
            );
            this.checkTestSetStatus(true);
            return;
          }
          // Nunca afirmar que no se ejecutó: si el worker ya arrancó, el lote
          // salió y quemó numeración que no se recupera. Se consulta el estado
          // real en vez de dejar a la vista creyendo que no pasó nada.
          this.toast.error(
            extractApiErrorMessage(err) ||
              'No se pudo confirmar el envío. El lote puede haber salido: revisa el estado antes de reenviar.',
          );
          this.checkTestSetStatus(true);
        },
      });
  }

  // ── Step 5: Audit logs ────────────────────────────────────
  readonly auditLogColumns: TableColumn[] = [
    { key: 'action', label: 'Acción', priority: 0, defaultValue: '—' },
    {
      key: 'id', label: 'Documento', priority: 1, defaultValue: '—',
      transform: (_value, item) => item?.document_type && item?.document_number
        ? `${item.document_type} ${item.document_number}` : '—',
    },
    {
      key: 'error_message', label: 'Detalle del error', priority: 2, defaultValue: '—',
    },
    {
      key: 'status', label: 'Estado', priority: 0, badge: true,
      badgeConfig: { type: 'custom', colorMap: {
        success: 'var(--color-success)', error: 'var(--color-error)', pending: 'var(--color-warning)',
      } },
      transform: (value) => this.auditStatusLabel(String(value ?? '')),
      badgeTransform: (value) => this.auditStatusLabel(String(value ?? '')),
    },
    {
      key: 'duration_ms', label: 'Duración', align: 'right', priority: 2, defaultValue: '—',
      transform: (value) => value == null ? '—' : `${value} ms`,
    },
    {
      key: 'created_at', label: 'Fecha y hora', align: 'right', priority: 1,
      transform: (value) => value ? formatStoreDateTime(String(value), this.auditLogTimezone) || '—' : '—',
    },
  ];

  readonly auditLogCardConfig: ItemListCardConfig = {
    titleKey: 'action',
    titleTransform: (item) => item?.action || '—',
    badgeKey: 'status',
    badgeConfig: { type: 'custom', colorMap: {
      success: 'var(--color-success)', error: 'var(--color-error)', pending: 'var(--color-warning)',
    } },
    badgeTransform: (value) => this.auditStatusLabel(String(value ?? '')),
    detailKeys: [
      {
        key: 'id', label: 'Documento', icon: 'file-text',
        transform: (_value, item) => item?.document_type && item?.document_number
          ? `${item.document_type} ${item.document_number}` : '—',
      },
      {
        key: 'error_message', label: 'Detalle del error', icon: 'alert-circle', defaultValue: '—',
        transform: (value) => value == null || value === '' ? '—' : String(value),
      },
      {
        key: 'duration_ms', label: 'Duración', icon: 'clock',
        transform: (value) => value == null ? '—' : `${value} ms`,
      },
      {
        key: 'created_at', label: 'Fecha y hora', icon: 'calendar',
        transform: (value) => value ? formatStoreDateTime(String(value), this.auditLogTimezone) || '—' : '—',
      },
    ],
  };

  auditStatusLabel(status: string): string {
    const labels: Record<string, string> = { success: 'Éxito', error: 'Error', pending: 'Pendiente' };
    return (labels[status] ?? status) || '—';
  }

  loadAuditLogs(): void {
    const configId = this.selectedConfig()?.id;
    if (this.activeStep() !== 4 || configId == null) return;
    this.auditLogsSubscription?.unsubscribe();
    this.loadingAuditLogs.set(true);
    this.auditLogsError.set(null);
    this.auditLogsSubscription = this.invoicingService
      .getDianAuditLogs(this.auditLogFilters().page, this.auditLogFilters().limit, configId)
      .pipe(
        map((response: unknown): DianAuditLogPageResponse => response as DianAuditLogPageResponse),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe({
        next: (response: DianAuditLogPageResponse) => {
          this.auditLogs.set(response?.data ?? []);
          this.auditLogTotalItems.set(response?.meta?.total ?? 0);
          if (this.auditLogFilters().page > this.auditLogTotalPages()) {
            this.auditLogFilters.update((current) => ({
              ...current,
              page: this.auditLogTotalPages(),
            }));
            this.loadAuditLogs();
            return;
          }
          this.loadingAuditLogs.set(false);
        },
        error: () => {
          this.auditLogsError.set('No se pudo cargar el historial de operaciones DIAN.');
          this.auditLogs.set([]);
          this.auditLogTotalItems.set(0);
          this.loadingAuditLogs.set(false);
        },
      });
  }

  onAuditPageChange(page: number): void {
    if (!Number.isInteger(page) || page < 1 || page > this.auditLogTotalPages()) return;
    this.auditLogFilters.update((current) => ({ ...current, page }));
    this.loadAuditLogs();
  }

  prevAuditPage(): void {
    this.onAuditPageChange(this.auditLogPage() - 1);
  }

  nextAuditPage(): void {
    this.onAuditPageChange(this.auditLogPage() + 1);
  }

  finish(): void {
    if (this.mutating()) return;
    const cfg = this.selectedConfig();
    if (cfg) this.saved.emit(cfg);
    this.cancelled.emit();
  }
}
