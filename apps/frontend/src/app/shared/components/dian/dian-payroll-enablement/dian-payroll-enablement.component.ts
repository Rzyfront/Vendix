import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  OnInit,
  computed,
  inject,
  input,
  output,
  signal,
} from '@angular/core';
import { takeUntilDestroyed, toSignal } from '@angular/core/rxjs-interop';
import {
  AbstractControl,
  FormControl,
  FormGroup,
  ReactiveFormsModule,
  ValidationErrors,
  Validators,
} from '@angular/forms';
import { Observable, Subscription, timer } from 'rxjs';

import { extractApiErrorMessage } from '../../../../core/utils/api-error-handler';
import {
  DianConfigApiService,
  type PayrollTestSetDocument,
  type PayrollTestSetView,
} from '../../../services/dian';
import { formatPanelDateTime } from '../../../utils/date.util';
import { AlertBannerComponent } from '../../alert-banner/alert-banner.component';
import { BadgeComponent, type BadgeVariant } from '../../badge/badge.component';
import { ButtonComponent } from '../../button/button.component';
import { CardComponent } from '../../card/card.component';
import { ConfirmationModalComponent } from '../../confirmation-modal/confirmation-modal.component';
import { IconComponent } from '../../icon/icon.component';
import { InputComponent } from '../../input/input.component';
import {
  StepsLineComponent,
  type StepsLineItem,
} from '../../steps-line/steps-line.component';
import { ToastService } from '../../toast/toast.service';
import { DianCertificatePanelComponent } from '../dian-certificate-panel/dian-certificate-panel.component';
import { DianEnablementInheritancePanelComponent } from '../dian-enablement-inheritance-panel/dian-enablement-inheritance-panel.component';
import type { DianCertificateState } from '../fiscal-readiness.interface';

/** Cada cuánto se relee el avance mientras Vendix envía o consulta. */
const POLL_INTERVAL_MS = 4000;

/** Lo que esta pantalla lee de la fila de configuración DIAN. */
type PayrollDianConfig = DianCertificateState & {
  id: number;
  store_id?: number | null;
  configuration_type?: string | null;
  nit?: string | null;
  software_id?: string | null;
  test_set_id?: string | null;
};

const DOCUMENT_STATUS: Readonly<
  Record<PayrollTestSetDocument['status'], { label: string; variant: BadgeVariant }>
> = {
  sending: { label: 'Enviando', variant: 'info' },
  pending: { label: 'En la DIAN', variant: 'warning' },
  accepted: { label: 'Aceptado', variant: 'success' },
  rejected: { label: 'Rechazado', variant: 'error' },
  send_error: { label: 'No llegó', variant: 'error' },
};

const CONFIRM_TEXTS = {
  portal: {
    title: 'Confirmar habilitación',
    message:
      'Confirma solo si en el portal de la DIAN tu nómina electrónica aparece «Habilitado». Vendix la activa y tus nóminas reales se envían a la DIAN.',
    button: 'Sí, está habilitada',
  },
  reopen: {
    title: 'Reabrir el set de pruebas',
    message:
      'La nómina electrónica se desactiva y podrás enviar las pruebas que falten. Si aprobaste nóminas mientras estuvo activa, revierte su aprobación y apruébalas de nuevo para que se registre su asiento.',
    button: 'Reabrir',
  },
} as const;

const HEIRS_WARNING =
  ' Atención: otra configuración con este mismo NIT heredó esta habilitación y seguirá activa. Escribe a soporte para desactivarla también.';

/** Prefijos de la nómina real (`NE` es el usual de otros programas). */
const REAL_PREFIXES = ['NEVS', 'NA', 'NEA', 'NE'];

function testPrefix(control: AbstractControl): ValidationErrors | null {
  const value = normalizePrefix(control.value);
  if (!/^[A-Z]{1,6}$/.test(value)) return { prefix: true };
  return REAL_PREFIXES.includes(value) ? { realPrefix: true } : null;
}

function normalizePrefix(value: unknown): string {
  return String(value ?? '').trim().toUpperCase();
}

function quantity(min: number, max: number) {
  return [
    Validators.required,
    Validators.pattern(/^\d+$/),
    Validators.min(min),
    Validators.max(max),
  ];
}

/**
 * Guía de la nómina electrónica: datos y certificado, set de pruebas y
 * activación. La montan la tienda, la organización, la consola de tenants y la
 * plataforma; a cuál le habla lo decide `DIAN_API_CONTEXT`.
 *
 * No pide resolución: la nómina lleva su propio consecutivo, y el de las
 * pruebas es otro distinto.
 */
@Component({
  selector: 'app-dian-payroll-enablement',
  standalone: true,
  imports: [
    ReactiveFormsModule,
    AlertBannerComponent,
    BadgeComponent,
    ButtonComponent,
    CardComponent,
    ConfirmationModalComponent,
    DianCertificatePanelComponent,
    DianEnablementInheritancePanelComponent,
    IconComponent,
    InputComponent,
    StepsLineComponent,
  ],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="flex flex-col gap-3 sm:gap-4">
      @if (loading()) {
        <p class="py-10 text-center text-sm text-[var(--color-text-secondary)]">
          Cargando la nómina electrónica…
        </p>
      } @else if (loadError(); as message) {
        <app-card>
          <div class="flex flex-col items-start gap-3">
            <p class="text-sm text-[var(--color-error)]">{{ message }}</p>
            <app-button size="sm" variant="outline" (clicked)="load()">
              Reintentar
            </app-button>
          </div>
        </app-card>
      } @else {
        <app-card>
          <app-steps-line [steps]="steps()" [currentStep]="currentStep()" size="sm" />
        </app-card>

        <!-- 1 · Datos y certificado -->
        <app-card>
          <form
            class="flex flex-col gap-4"
            data-testid="payroll-dian-data"
            [formGroup]="dataForm"
            (ngSubmit)="saveData()"
          >
            <div>
              <h2 class="text-sm font-semibold text-[var(--color-text-primary)]">
                1. Datos de la DIAN
              </h2>
              <p class="mt-0.5 text-xs text-[var(--color-text-secondary)]">
                Cópialos del portal de la DIAN, en la habilitación de nómina
                electrónica. No necesitas resolución de numeración.
              </p>
            </div>

            @if (passed()) {
              <p class="text-xs text-[var(--color-text-secondary)]">
                La DIAN ya aprobó la nómina electrónica con estos datos.
              </p>
            } @else {
              <div class="grid grid-cols-1 gap-3 md:grid-cols-2">
                @if (asksNit()) {
                  <app-input
                    label="NIT de la empresa, sin dígito de verificación"
                    inputMode="numeric"
                    formControlName="nit"
                    [error]="nitError()"
                  />
                }
                <app-input
                  label="ID del software"
                  placeholder="El que muestra el portal"
                  formControlName="software_id"
                />
                <app-input
                  type="password"
                  label="PIN del software"
                  [placeholder]="config() ? 'Déjalo vacío para conservar el actual' : 'El que definiste en el portal'"
                  formControlName="software_pin"
                />
                <app-input
                  label="TestSetId"
                  placeholder="El del set de pruebas de nómina"
                  helperText="Si reinicias el set en el portal, copia aquí el nuevo."
                  formControlName="test_set_id"
                />
              </div>
              @if (dataError(); as message) {
                <p class="text-xs text-[var(--color-error)]">{{ message }}</p>
              }
              @if (canWrite()) {
                <div>
                  <app-button
                    type="submit"
                    size="sm"
                    customClasses="w-full sm:w-auto"
                    [loading]="savingData()"
                    [disabled]="busy()"
                  >
                    Guardar datos
                  </app-button>
                </div>
              }
            }
          </form>
        </app-card>

        @if (config(); as row) {
          <app-dian-certificate-panel
            [certificate]="row"
            [configId]="row.id"
            [expectedNit]="row.nit ?? null"
            (uploaded)="onConfigChanged()"
          />
          <!-- Sólo aparece si otro software del mismo NIT ya está habilitado. -->
          @if (offersInheritance() && !passed() && !view()?.running) {
            <app-dian-enablement-inheritance-panel
              [configId]="row.id"
              (inherited)="onConfigChanged()"
            />
          }
        }

        <!-- 2 · Set de pruebas -->
        @if (view(); as v) {
          <app-card>
            <div class="flex flex-col gap-4" data-testid="payroll-test-set">
              <div class="flex items-start justify-between gap-3">
                <div class="min-w-0">
                  <h2 class="text-sm font-semibold text-[var(--color-text-primary)]">
                    2. Set de pruebas
                  </h2>
                  <p class="mt-0.5 text-xs text-[var(--color-text-secondary)]">
                    Vendix envía nóminas y notas de ajuste con empleados
                    ficticios. No crea nóminas, pagos ni asientos, y no toca la
                    numeración real.
                  </p>
                </div>
                @if (passed()) {
                  <app-badge variant="success" size="xs">Aprobado</app-badge>
                }
              </div>

              @if (v.run; as run) {
                @if (run.outdated) {
                  <app-alert-banner variant="info" icon="info">
                    Cambiaste el TestSetId: estos resultados son del set
                    anterior. El próximo envío empieza de cero.
                  </app-alert-banner>
                }
                <dl class="grid grid-cols-2 gap-2 md:grid-cols-4" data-testid="payroll-test-counts">
                  <div class="rounded-lg border border-[var(--color-border)] p-3">
                    <dt class="text-xs text-[var(--color-text-secondary)]">Nóminas aceptadas</dt>
                    <dd class="text-base font-semibold tabular-nums text-[var(--color-text-primary)]">
                      {{ run.accepted_payrolls }} de {{ run.required_payrolls }}
                    </dd>
                  </div>
                  <div class="rounded-lg border border-[var(--color-border)] p-3">
                    <dt class="text-xs text-[var(--color-text-secondary)]">Ajustes aceptados</dt>
                    <dd class="text-base font-semibold tabular-nums text-[var(--color-text-primary)]">
                      {{ run.accepted_adjustments }} de {{ run.required_adjustments }}
                    </dd>
                  </div>
                  <div class="rounded-lg border border-[var(--color-border)] p-3">
                    <dt class="text-xs text-[var(--color-text-secondary)]">Rechazados</dt>
                    <dd class="text-base font-semibold tabular-nums text-[var(--color-text-primary)]">
                      {{ run.rejected }}
                    </dd>
                  </div>
                  <div class="rounded-lg border border-[var(--color-border)] p-3">
                    <dt class="text-xs text-[var(--color-text-secondary)]">Sin respuesta</dt>
                    <dd class="text-base font-semibold tabular-nums text-[var(--color-text-primary)]">
                      {{ run.pending }}
                    </dd>
                  </div>
                </dl>
                @if (!passed() && !v.running && run.stop_reason) {
                  <app-alert-banner
                    [variant]="run.awaiting_portal ? 'info' : 'warning'"
                    [icon]="run.awaiting_portal ? 'info' : 'alert-triangle'"
                  >
                    {{ run.stop_reason }}
                  </app-alert-banner>
                }
                @if (run.awaiting_portal && !v.running && canActivate()) {
                  <div>
                    <app-button
                      size="sm"
                      customClasses="w-full sm:w-auto"
                      data-testid="payroll-confirm-portal"
                      [disabled]="busy()"
                      (clicked)="confirming.set('portal')"
                    >
                      El portal ya muestra «Habilitado»
                    </app-button>
                  </div>
                }
              }

              @if (v.running) {
                <p class="text-xs text-[var(--color-text-secondary)]" role="status">
                  Enviando y consultando a la DIAN. Puedes salir de esta pantalla:
                  el envío sigue solo.
                </p>
              } @else if (v.run?.waiting) {
                <p class="text-xs text-[var(--color-text-secondary)]" role="status">
                  La DIAN todavía no responde. Vendix vuelve a preguntar cada diez
                  minutos y envía lo que falte.
                </p>
              }

              @if (!passed()) {
                @if (v.requirements.length) {
                  <div class="flex flex-col gap-1.5" data-testid="payroll-test-missing">
                    <p class="text-xs font-medium text-[var(--color-text-primary)]">
                      Para enviar las pruebas falta:
                    </p>
                    <ul class="list-disc pl-5 text-xs text-[var(--color-text-secondary)]">
                      @for (item of v.requirements; track item.key) {
                        <li>
                          {{ item.label }}
                          @if (item.detail) {
                            ({{ item.detail }})
                          }
                        </li>
                      }
                    </ul>
                  </div>
                } @else if (canSend()) {
                  <form
                    class="flex flex-col gap-3 border-t border-[var(--color-border)] pt-4"
                    [formGroup]="settingsForm"
                    (ngSubmit)="askSend()"
                  >
                    <p class="text-xs text-[var(--color-text-secondary)]">
                      Escribe las cantidades que muestra el portal de la DIAN para
                      tu empresa. Las iniciales son las de su guía para software
                      propio.
                    </p>
                    <div class="grid grid-cols-1 gap-3 sm:grid-cols-2">
                      <app-input
                        label="Nóminas que pide el portal"
                        inputMode="numeric"
                        formControlName="required_payrolls"
                        [error]="settingsErrors().required_payrolls"
                      />
                      <app-input
                        label="Notas de ajuste que pide el portal"
                        inputMode="numeric"
                        formControlName="required_adjustments"
                        [error]="settingsErrors().required_adjustments"
                      />
                      <app-input
                        label="Prefijo de prueba para nóminas"
                        formControlName="payroll_prefix"
                        [error]="settingsErrors().payroll_prefix"
                      />
                      <app-input
                        label="Prefijo de prueba para ajustes"
                        formControlName="adjustment_prefix"
                        [error]="settingsErrors().adjustment_prefix"
                      />
                      <app-input
                        label="Primer número de prueba"
                        inputMode="numeric"
                        helperText="Solo para pruebas. Un número ya usado no se repite."
                        formControlName="start_number"
                        [error]="settingsErrors().start_number"
                      />
                    </div>
                    <div class="flex flex-col gap-2 sm:flex-row">
                      <app-button
                        type="submit"
                        size="sm"
                        customClasses="w-full sm:w-auto"
                        [loading]="sending() || v.running"
                        [disabled]="busy() || !settingsValid()"
                      >
                        {{ v.run && !v.run.outdated ? 'Enviar lo que falta' : 'Enviar set de pruebas' }}
                      </app-button>
                      @if (v.run && !v.run.outdated && v.run.pending > 0) {
                        <app-button
                          size="sm"
                          variant="outline"
                          customClasses="w-full sm:w-auto"
                          [disabled]="busy() || v.running"
                          (clicked)="check()"
                        >
                          Consultar a la DIAN
                        </app-button>
                      }
                    </div>
                  </form>
                }
              }

              @if (v.run?.documents?.length) {
                <ul
                  class="flex flex-col divide-y divide-[var(--color-border)] border-t border-[var(--color-border)]"
                  data-testid="payroll-test-documents"
                >
                  @for (row of v.run!.documents; track row.number) {
                    <li class="flex flex-col gap-1 py-2.5">
                      <div class="flex flex-wrap items-center justify-between gap-2">
                        <span class="text-xs text-[var(--color-text-primary)]">
                          <span class="font-semibold tabular-nums">{{ row.number }}</span>
                          · {{ documentLabel(row) }}
                        </span>
                        <app-badge [variant]="documentStatus[row.status].variant" size="xs">
                          {{ documentStatus[row.status].label }}
                        </app-badge>
                      </div>
                      @if (row.sent_at) {
                        <span class="text-xs text-[var(--color-text-secondary)]">
                          {{ sentAt(row.sent_at) }}
                        </span>
                      }
                      @for (message of row.messages; track $index) {
                        <span
                          class="break-words text-xs"
                          [class]="
                            row.status === 'accepted'
                              ? 'text-[var(--color-text-secondary)]'
                              : 'text-[var(--color-error)]'
                          "
                          >{{ message }}</span
                        >
                      }
                    </li>
                  }
                </ul>
              }
            </div>
          </app-card>

          <!-- 3 · Activación -->
          <app-card>
            <div class="flex flex-col gap-3" data-testid="payroll-activation">
              <h2 class="text-sm font-semibold text-[var(--color-text-primary)]">
                3. Activación
              </h2>
              @if (v.activation.enabled) {
                <p class="flex items-start gap-1.5 text-xs text-[var(--color-success)]">
                  <app-icon name="check-circle" [size]="14" class="mt-0.5 shrink-0" />
                  <span>
                    La nómina electrónica está activa. Las nóminas aprobadas ya se
                    pueden enviar a la DIAN con su propio consecutivo.
                  </span>
                </p>
              } @else if (v.activation.passed) {
                @if (v.activation.missing.length) {
                  <p class="text-xs text-[var(--color-text-primary)]">
                    La DIAN aprobó las pruebas. Para activar falta:
                  </p>
                  <ul class="list-disc pl-5 text-xs text-[var(--color-text-secondary)]">
                    @for (item of v.activation.missing; track item.key) {
                      <li>{{ item.label }}</li>
                    }
                  </ul>
                } @else {
                  <p class="text-xs text-[var(--color-text-secondary)]">
                    La DIAN aprobó las pruebas. Actívala para enviar tus nóminas
                    reales.
                  </p>
                }
                @if (canActivate()) {
                  <div>
                    <app-button
                      size="sm"
                      customClasses="w-full sm:w-auto"
                      [loading]="activating()"
                      [disabled]="busy() || v.activation.missing.length > 0"
                      (clicked)="activate()"
                    >
                      Activar nómina electrónica
                    </app-button>
                  </div>
                }
              } @else {
                <p class="text-xs text-[var(--color-text-secondary)]">
                  Se activa cuando la DIAN apruebe el set de pruebas.
                </p>
              }
              @if (v.activation.confirmed_by_person && canActivate()) {
                <div>
                  <app-button
                    size="sm"
                    variant="outline"
                    customClasses="w-full sm:w-auto"
                    data-testid="payroll-reopen"
                    [disabled]="busy()"
                    (clicked)="confirming.set('reopen')"
                  >
                    Reabrir el set de pruebas
                  </app-button>
                </div>
              }
            </div>
          </app-card>
        }
      }
    </div>

    @if (confirmingSend()) {
      <app-confirmation-modal
        [isOpen]="true"
        title="Enviar set de pruebas"
        [message]="sendMessage()"
        confirmText="Enviar"
        cancelText="Cancelar"
        (confirm)="send()"
        (cancel)="confirmingSend.set(false)"
      />
    }
    @if (confirming(); as action) {
      <app-confirmation-modal
        [isOpen]="true"
        [title]="confirmTexts[action].title"
        [message]="confirmMessage(action)"
        [confirmText]="confirmTexts[action].button"
        cancelText="Cancelar"
        (confirm)="runConfirmed(action)"
        (cancel)="confirming.set(null)"
      />
    }
  `,
})
export class DianPayrollEnablementComponent implements OnInit {
  private readonly api = inject(DianConfigApiService);
  private readonly toast = inject(ToastService);
  private readonly destroyRef = inject(DestroyRef);

  /** En organización: la fila propia, no la de una de sus tiendas. */
  readonly orgOwned = input(false);
  /** Quien la monta decide si esta persona puede heredar la habilitación. */
  readonly offersInheritance = input(true);
  /** Cambió la configuración o el estado: quien la monta relee lo suyo. */
  readonly changed = output<void>();

  protected readonly documentStatus = DOCUMENT_STATUS;
  protected readonly confirmTexts = CONFIRM_TEXTS;

  protected readonly loading = signal(true);
  protected readonly loadError = signal<string | null>(null);
  protected readonly config = signal<PayrollDianConfig | null>(null);
  protected readonly view = signal<PayrollTestSetView | null>(null);
  /** El NIT ya registrado en otra habilitación del mismo dueño. */
  private readonly knownNit = signal<string | null>(null);

  protected readonly savingData = signal(false);
  protected readonly dataError = signal<string | null>(null);
  protected readonly sending = signal(false);
  protected readonly activating = signal(false);
  protected readonly confirmingSend = signal(false);
  protected readonly confirming = signal<'portal' | 'reopen' | null>(null);
  private readonly submittedData = signal(false);

  protected readonly dataForm = new FormGroup({
    nit: new FormControl('', { nonNullable: true }),
    software_id: new FormControl('', { nonNullable: true }),
    software_pin: new FormControl('', { nonNullable: true }),
    test_set_id: new FormControl('', { nonNullable: true }),
  });

  protected readonly settingsForm = new FormGroup({
    required_payrolls: new FormControl<string | number>('', {
      nonNullable: true,
      validators: quantity(1, 100),
    }),
    required_adjustments: new FormControl<string | number>('', {
      nonNullable: true,
      validators: quantity(0, 100),
    }),
    payroll_prefix: new FormControl('', { nonNullable: true, validators: testPrefix }),
    adjustment_prefix: new FormControl('', { nonNullable: true, validators: testPrefix }),
    start_number: new FormControl<string | number>('', {
      nonNullable: true,
      validators: quantity(1, 90_000_000),
    }),
  });

  private readonly settingsValue = toSignal(this.settingsForm.valueChanges, {
    initialValue: this.settingsForm.value,
  });
  private readonly dataValue = toSignal(this.dataForm.valueChanges, {
    initialValue: this.dataForm.value,
  });

  protected readonly passed = computed(() => this.view()?.activation.passed ?? false);
  protected readonly busy = computed(
    () => this.savingData() || this.sending() || this.activating(),
  );
  protected readonly canWrite = computed(() => this.api.capabilities().writeConfig);
  protected readonly canSend = computed(() => this.api.capabilities().runTestSet);
  protected readonly canActivate = computed(
    () => this.api.capabilities().promoteToProduction,
  );
  /** Sólo se pregunta cuando ninguna otra habilitación lo tiene. */
  protected readonly asksNit = computed(
    () => !this.api.issuerManaged && !this.config() && !this.knownNit(),
  );
  protected readonly nitError = computed(() => {
    const nit = (this.dataValue().nit ?? '').trim();
    if (!nit) return this.submittedData() ? 'Escribe el NIT' : undefined;
    return /^\d+$/.test(nit) ? undefined : 'Solo números, sin puntos ni guion';
  });

  protected readonly currentStep = computed(() => {
    const view = this.view();
    if (view?.activation.passed) return 2;
    return view && !view.requirements.length ? 1 : 0;
  });
  protected readonly steps = computed<StepsLineItem[]>(() => {
    const step = this.currentStep();
    return [
      { label: 'Datos y certificado', completed: step > 0 },
      { label: 'Set de pruebas', completed: step > 1 },
      { label: 'Activación', completed: this.view()?.activation.enabled ?? false },
    ];
  });

  protected readonly settingsErrors = computed(() => {
    const value = this.settingsValue();
    const controls = this.settingsForm.controls;
    const prefix = (control: AbstractControl): string | undefined => {
      if (control.hasError('realPrefix')) return 'Ese prefijo es de la nómina real';
      return control.invalid ? 'Entre 1 y 6 letras, sin números' : undefined;
    };
    const repeated =
      normalizePrefix(value.payroll_prefix) === normalizePrefix(value.adjustment_prefix);
    return {
      required_payrolls: controls.required_payrolls.invalid
        ? 'Un número entre 1 y 100'
        : undefined,
      required_adjustments: controls.required_adjustments.invalid
        ? 'Un número entre 0 y 100'
        : undefined,
      payroll_prefix: prefix(controls.payroll_prefix),
      adjustment_prefix:
        prefix(controls.adjustment_prefix) ??
        (repeated ? 'Usa uno distinto al de las nóminas' : undefined),
      start_number: controls.start_number.invalid
        ? 'Un número mayor que cero'
        : undefined,
    };
  });
  protected readonly settingsValid = computed(() =>
    Object.values(this.settingsErrors()).every((error) => !error),
  );

  protected readonly sendMessage = computed(() => {
    const { required_payrolls, required_adjustments } = this.settingsValue();
    return `Vendix enviará a la DIAN los documentos ficticios que falten para completar ${required_payrolls} nóminas y ${required_adjustments} notas de ajuste. Si la DIAN rechaza alguno, el envío se detiene para que lo corrijas.`;
  });

  private polling: Subscription | null = null;

  ngOnInit(): void {
    this.load();
  }

  protected load(): void {
    this.loading.set(true);
    this.loadError.set(null);
    this.api
      .getDianConfigs()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (response: { data?: PayrollDianConfig[] }) => {
          const rows = (response?.data ?? []).filter(
            (row) => !this.orgOwned() || (row.store_id ?? null) === null,
          );
          const config =
            rows.find((row) => row.configuration_type === 'payroll') ?? null;
          this.knownNit.set(rows.find((row) => row.nit)?.nit ?? null);
          this.config.set(config);
          this.dataForm.setValue({
            nit: config?.nit ?? this.knownNit() ?? '',
            software_id: config?.software_id ?? '',
            software_pin: '',
            test_set_id: config?.test_set_id ?? '',
          });
          if (!config) {
            this.view.set(null);
            this.loading.set(false);
            return;
          }
          this.loadView(config.id, true);
        },
        error: (error: unknown) => this.failLoad(error),
      });
  }

  protected saveData(): void {
    if (this.busy() || !this.canWrite()) return;
    this.submittedData.set(true);
    if (this.asksNit() && this.nitError()) return;

    const value = this.dataForm.getRawValue();
    const pin = value.software_pin.trim();
    const data = {
      software_id: value.software_id.trim(),
      test_set_id: value.test_set_id.trim(),
      ...(pin && { software_pin: pin }),
    };
    const config = this.config();
    const request$: Observable<unknown> = config
      ? this.api.updateDianConfig(config.id, data)
      : this.api.createPayrollDianConfig(value.nit.trim(), data);

    this.savingData.set(true);
    this.dataError.set(null);
    request$.pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
      next: () => {
        this.savingData.set(false);
        this.toast.success('Datos guardados');
        this.changed.emit();
        this.load();
      },
      error: (error: unknown) => {
        this.savingData.set(false);
        this.dataError.set(
          extractApiErrorMessage(error) || 'No se pudieron guardar los datos.',
        );
      },
    });
  }

  protected onConfigChanged(): void {
    this.changed.emit();
    this.load();
  }

  protected askSend(): void {
    if (this.busy() || !this.settingsValid()) return;
    this.confirmingSend.set(true);
  }

  protected send(): void {
    this.confirmingSend.set(false);
    const config = this.config();
    if (!config || this.busy() || !this.settingsValid()) return;
    const value = this.settingsForm.getRawValue();
    this.request(
      this.api.sendPayrollTestSet(config.id, {
        required_payrolls: Number(value.required_payrolls),
        required_adjustments: Number(value.required_adjustments),
        payroll_prefix: normalizePrefix(value.payroll_prefix),
        adjustment_prefix: normalizePrefix(value.adjustment_prefix),
        start_number: Number(value.start_number),
      }),
      'No se pudo enviar el set de pruebas.',
    );
  }

  protected check(): void {
    const config = this.config();
    if (!config || this.busy()) return;
    this.request(
      this.api.checkPayrollTestSet(config.id),
      'No se pudo consultar a la DIAN.',
    );
  }

  protected confirmMessage(action: 'portal' | 'reopen'): string {
    const { message } = CONFIRM_TEXTS[action];
    return action === 'reopen' && this.view()?.activation.inherited_by_others
      ? message + HEIRS_WARNING
      : message;
  }

  protected runConfirmed(action: 'portal' | 'reopen'): void {
    this.confirming.set(null);
    const config = this.config();
    if (!config || this.busy()) return;
    this.request(
      action === 'portal'
        ? this.api.confirmPayrollTestSet(config.id)
        : this.api.reopenPayrollTestSet(config.id),
      action === 'portal'
        ? 'No se pudo confirmar la habilitación.'
        : 'No se pudo reabrir el set de pruebas.',
      () => this.changed.emit(),
    );
  }

  protected activate(): void {
    const config = this.config();
    if (!config || this.busy()) return;
    this.activating.set(true);
    this.api
      .promoteDianToProduction(config.id)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          this.activating.set(false);
          this.toast.success('Nómina electrónica activada');
          this.changed.emit();
          this.loadView(config.id);
        },
        error: (error: unknown) => {
          this.activating.set(false);
          this.toast.error(
            extractApiErrorMessage(error) || 'No se pudo activar la nómina electrónica.',
          );
          this.loadView(config.id);
        },
      });
  }

  protected documentLabel(row: PayrollTestSetDocument): string {
    if (row.kind === 'payroll') return 'Nómina';
    const action = row.adjustment === 'delete' ? 'elimina' : 'reemplaza';
    return `Nota de ajuste: ${action} ${row.predecessor ?? ''}`.trim();
  }

  protected sentAt(value: string): string {
    return formatPanelDateTime(value, 'America/Bogota');
  }

  private request(
    request$: Observable<{ data: PayrollTestSetView }>,
    fallback: string,
    done?: () => void,
  ): void {
    this.sending.set(true);
    request$.pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
      next: (response) => {
        this.sending.set(false);
        this.applyView(response.data);
        done?.();
      },
      error: (error: unknown) => {
        this.sending.set(false);
        this.toast.error(extractApiErrorMessage(error) || fallback);
      },
    });
  }

  private loadView(config_id: number, first = false): void {
    this.api
      .getPayrollTestSet(config_id)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (response) => {
          if (first) this.fillSettings(response.data);
          this.applyView(response.data);
          this.loading.set(false);
        },
        error: (error: unknown) => {
          // Una relectura fallida deja lo que ya se veía y se reintenta.
          if (first) this.failLoad(error);
          else if (this.view()?.running) this.schedulePoll(config_id);
        },
      });
  }

  private applyView(view: PayrollTestSetView): void {
    const before = this.view();
    this.view.set(view);
    if (view.running) {
      this.schedulePoll(view.dian_configuration_id);
      return;
    }
    this.polling?.unsubscribe();
    if (before?.running) {
      this.fillSettings(view);
      if (view.enablement_status !== before.enablement_status) this.changed.emit();
    }
  }

  private schedulePoll(config_id: number): void {
    this.polling?.unsubscribe();
    this.polling = timer(POLL_INTERVAL_MS)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe(() => this.loadView(config_id));
  }

  private fillSettings({ run, defaults }: PayrollTestSetView): void {
    const source = run ?? defaults;
    this.settingsForm.setValue({
      required_payrolls: source.required_payrolls,
      required_adjustments: source.required_adjustments,
      payroll_prefix: source.payroll_prefix,
      adjustment_prefix: source.adjustment_prefix,
      start_number: run?.next_number ?? defaults.start_number,
    });
  }

  private failLoad(error: unknown): void {
    this.loadError.set(
      extractApiErrorMessage(error) || 'No se pudo leer la nómina electrónica.',
    );
    this.loading.set(false);
  }
}
