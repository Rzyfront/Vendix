import { Component, DestroyRef, computed, effect, inject, input, signal } from '@angular/core';
import { DatePipe } from '@angular/common';
import { ReactiveFormsModule, FormBuilder, Validators } from '@angular/forms';
import { takeUntilDestroyed, toSignal } from '@angular/core/rxjs-interop';
import { firstValueFrom } from 'rxjs';

import {
  AccountReceivable,
  CollectionActivity,
  CollectionChannel,
  CollectionDirection,
  CollectionResult,
  CustomerContactPolicy,
  LegalContactReason,
} from '../../interfaces/cartera.interface';
import { CarteraScope, CollectionActivitiesService } from '../../services/collection-activities.service';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { parseApiError } from '../../../../../../core/utils/parse-api-error';
import { CurrencyFormatService } from '../../../../../../shared/pipes/currency/currency.pipe';
import {
  ButtonComponent,
  IconComponent,
  InputComponent,
  SelectorComponent,
  TextareaComponent,
  ToastService,
} from '../../../../../../shared/components/index';
import { PanelDatePipe } from '../../../../../../shared/pipes/panel-date.pipe';

export const CHANNEL_LABELS: Record<CollectionChannel, string> = {
  phone_call: 'Llamada',
  whatsapp: 'WhatsApp',
  sms: 'SMS',
  email: 'Correo',
  visit: 'Visita',
  other: 'Otro',
};

export const RESULT_LABELS: Record<CollectionResult, string> = {
  contacted: 'Contactado',
  promise_to_pay: 'Promesa de pago',
  no_answer: 'No contestó',
  message_sent: 'Mensaje enviado',
  wrong_contact: 'Dato de contacto errado',
  refused: 'Se niega a pagar',
  other: 'Otro',
};

export const LEGAL_REASON_LABELS: Record<LegalContactReason, string> = {
  sunday: 'domingo',
  holiday: 'festivo',
  before_hours: 'antes del horario',
  after_hours: 'después del horario',
  already_contacted_today: 'segundo contacto del día',
  other_channel_this_week: 'otro canal en la misma semana',
};

const DOCUMENT_TYPE_LABELS: Record<string, string> = {
  CC: 'CC',
  NIT: 'NIT',
  CE: 'CE',
  TI: 'TI',
  PP: 'Pasaporte',
  PEP: 'PEP',
  PPT: 'PPT',
};

/** `YYYY-MM-DDTHH:mm` en la hora local del navegador (valor de un datetime-local). */
function localDateTimeValue(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/**
 * QUI-1113 (FQ8) — Panel de cobranza dentro del detalle de una cuenta por
 * cobrar: datos completos del deudor, estado de contacto según la Ley 2300,
 * formulario para registrar una gestión y su historial.
 *
 * Se usa en la tienda y en la organización (`scope` + `storeId`).
 */
@Component({
  selector: 'vendix-ar-collection-panel',
  standalone: true,
  imports: [
    PanelDatePipe,
    DatePipe,
    ReactiveFormsModule,
    ButtonComponent,
    IconComponent,
    InputComponent,
    SelectorComponent,
    TextareaComponent,
  ],
  template: `
    @if (receivable(); as ar) {
      <!-- Datos del deudor -->
      <div class="grid grid-cols-1 md:grid-cols-2 gap-4">
        <div>
          <p class="text-xs text-text-secondary">Documento</p>
          <p class="text-sm">{{ documentLabel() || '—' }}</p>
        </div>
        <div>
          <p class="text-xs text-text-secondary">Dirección</p>
          <p class="text-sm">{{ addressLabel() || '—' }}</p>
        </div>
      </div>

      <!-- Gestiones de cobro -->
      <div class="mt-6 space-y-3">
        <h4 class="text-sm font-semibold flex items-center gap-2">
          <app-icon name="phone" [size]="16"></app-icon>
          Gestiones de cobro
        </h4>

        @if (policy(); as p) {
          <div
            class="flex items-start gap-2 p-3 rounded-lg text-sm"
            [class]="canContactNow() ? 'bg-success-light text-success' : 'bg-warning-light text-warning'"
          >
            <app-icon [name]="canContactNow() ? 'clock' : 'alert-triangle'" [size]="16"></app-icon>
            <div class="space-y-1">
              @if (!p.window.allowed) {
                <p>
                  Fuera del horario permitido por la Ley 2300 ({{ reasonLabel(p.window.reason) }}).
                  Próximo horario: {{ p.window.next_allowed_at | panelDate: 'EEEE d/MM h:mm a' : undefined : 'es-CO' }}.
                </p>
              } @else if (p.contacted_today) {
                <p>Este cliente ya fue contactado hoy. La Ley 2300 permite un contacto por día.</p>
              } @else {
                <p>Puedes contactar al cliente ahora (lunes a viernes 7:00 a. m. - 7:00 p. m., sábados 8:00 a. m. - 3:00 p. m.).</p>
              }
              @if (p.week_channels.length) {
                <p class="text-xs">
                  Esta semana ya se contactó por: {{ weekChannelsLabel() }}. No uses otro canal hasta la próxima semana.
                </p>
              }
            </div>
          </div>
        }

        @if (canRegister()) {
          <form [formGroup]="form" class="grid grid-cols-1 md:grid-cols-3 gap-3 p-3 border border-border rounded-lg">
            <app-selector
              label="Canal"
              formControlName="channel"
              [options]="channelOptions"
              [required]="true"
              (valueChange)="form.controls.channel.setValue($any($event))"
            ></app-selector>
            <app-selector
              label="Quién contactó"
              formControlName="direction"
              [options]="directionOptions"
              (valueChange)="form.controls.direction.setValue($any($event))"
            ></app-selector>
            <app-selector
              label="Resultado"
              formControlName="result"
              [options]="resultOptions"
              [required]="true"
              (valueChange)="form.controls.result.setValue($any($event))"
            ></app-selector>
            <app-input
              label="Fecha y hora del contacto"
              type="datetime-local"
              formControlName="contacted_at"
              [control]="form.controls.contacted_at"
              [required]="true"
            ></app-input>
            @if (isPromise()) {
              <app-input
                label="Fecha prometida de pago"
                type="date"
                formControlName="promise_date"
                [control]="form.controls.promise_date"
                [required]="true"
              ></app-input>
              <app-input
                label="Valor prometido"
                formControlName="promise_amount"
                [control]="form.controls.promise_amount"
                [currency]="true"
                placeholder="0"
              ></app-input>
            }
            <div class="md:col-span-3">
              <app-textarea
                label="Nota"
                formControlName="notes"
                [control]="form.controls.notes"
                placeholder="Qué se habló, acuerdos, próximos pasos..."
                [rows]="2"
              ></app-textarea>
            </div>
            <div class="md:col-span-3 flex justify-end">
              <app-button
                variant="primary"
                size="sm"
                (clicked)="submit()"
                [loading]="isSaving()"
                [disabled]="form.invalid || (isPromise() && !form.controls.promise_date.value) || isSaving()"
              >
                Registrar gestión
              </app-button>
            </div>
          </form>
        }

        @if (isLoading()) {
          <p class="text-sm text-text-secondary">Cargando gestiones...</p>
        } @else if (activities().length === 0) {
          <p class="text-sm text-text-secondary">Aún no hay gestiones de cobro registradas para esta cuenta.</p>
        } @else {
          <ul class="divide-y divide-border border border-border rounded-lg">
            @for (a of activities(); track a.id) {
              <li class="p-3 text-sm space-y-1">
                <div class="flex flex-wrap items-center gap-2">
                  <span class="font-medium">{{ channelLabel(a.channel) }}</span>
                  <span class="text-text-secondary">·</span>
                  <span>{{ resultLabel(a.result) }}</span>
                  @if (a.direction === 'inbound') {
                    <span class="text-[10px] px-2 py-0.5 rounded-full bg-[var(--color-surface-secondary)] text-text-secondary">
                      El cliente se comunicó
                    </span>
                  }
                  @if (a.outside_legal_window) {
                    <span class="text-[10px] px-2 py-0.5 rounded-full bg-warning-light text-warning">
                      Fuera de la Ley 2300: {{ reasonLabel(a.legal_window_reason ?? null) }}
                    </span>
                  }
                </div>
                <p class="text-xs text-text-secondary">
                  {{ a.contacted_at | panelDate: 'dd/MM/yyyy h:mm a' }} · {{ a.created_by?.name || 'Usuario' }}
                </p>
                @if (a.result === 'promise_to_pay' && a.promise_date) {
                  <p class="text-xs">
                    Promete pagar el {{ a.promise_date | date: 'dd/MM/yyyy' : 'UTC' }}
                    @if (a.promise_amount) {
                      por {{ formatCurrency(a.promise_amount) }}
                    }
                  </p>
                }
                @if (a.notes) {
                  <p class="text-xs whitespace-pre-line">{{ a.notes }}</p>
                }
              </li>
            }
          </ul>
        }
      </div>
    }
  `,
})
export class ArCollectionPanelComponent {
  private readonly destroyRef = inject(DestroyRef);
  private readonly service = inject(CollectionActivitiesService);
  private readonly auth = inject(AuthFacade);
  private readonly toast = inject(ToastService);
  private readonly currency = inject(CurrencyFormatService);
  private readonly fb = inject(FormBuilder);

  readonly receivable = input<AccountReceivable | null>(null);
  readonly scope = input<CarteraScope>('store');
  readonly storeId = input<string | null>(null);

  readonly activities = signal<CollectionActivity[]>([]);
  readonly policy = signal<CustomerContactPolicy | null>(null);
  readonly isLoading = signal(false);
  readonly isSaving = signal(false);

  readonly channelOptions = Object.entries(CHANNEL_LABELS).map(([value, label]) => ({ value, label }));
  readonly resultOptions = Object.entries(RESULT_LABELS).map(([value, label]) => ({ value, label }));
  readonly directionOptions = [
    { value: 'outbound', label: 'La tienda contactó al cliente' },
    { value: 'inbound', label: 'El cliente se comunicó' },
  ];

  readonly form = this.fb.nonNullable.group({
    channel: ['phone_call' as CollectionChannel, Validators.required],
    direction: ['outbound' as CollectionDirection],
    result: ['contacted' as CollectionResult, Validators.required],
    contacted_at: [localDateTimeValue(new Date()), Validators.required],
    promise_date: [''],
    promise_amount: [null as number | null],
    notes: [''],
  });

  private readonly resultValue = toSignal(this.form.controls.result.valueChanges, {
    initialValue: this.form.controls.result.value,
  });
  readonly isPromise = computed(() => this.resultValue() === 'promise_to_pay');

  readonly canRegister = computed(() =>
    this.auth.hasPermission(
      this.scope() === 'organization'
        ? 'organization:accounts_receivable:collection'
        : 'store:accounts_receivable:collection',
    ),
  );

  readonly canContactNow = computed(() => {
    const p = this.policy();
    return !!p && p.window.allowed && !p.contacted_today;
  });

  readonly documentLabel = computed(() => {
    const c = this.receivable()?.customer;
    if (!c?.document_number) return '';
    const type = c.document_type ? (DOCUMENT_TYPE_LABELS[c.document_type] ?? c.document_type) : '';
    const dv = c.document_type === 'NIT' && c.verification_digit ? `-${c.verification_digit}` : '';
    return `${type} ${c.document_number}${dv}`.trim();
  });

  readonly addressLabel = computed(() => {
    const a = this.receivable()?.customer?.address;
    if (!a) return '';
    return [a.line, a.city, a.state_province].filter((p) => !!p?.trim()).join(', ');
  });

  readonly weekChannelsLabel = computed(() =>
    (this.policy()?.week_channels ?? []).map((c) => CHANNEL_LABELS[c] ?? c).join(', '),
  );

  constructor() {
    effect(() => {
      const ar = this.receivable();
      if (ar?.id) void this.load(ar.id);
    });
  }

  async load(id: number): Promise<void> {
    this.isLoading.set(true);
    try {
      const res = await firstValueFrom(this.service.list(this.scope(), id, this.storeId()));
      this.activities.set(res.data.activities);
      this.policy.set(res.data.contact_policy);
    } catch {
      this.activities.set([]);
      this.policy.set(null);
    } finally {
      this.isLoading.set(false);
    }
  }

  submit(): void {
    const ar = this.receivable();
    if (!ar || this.form.invalid) return;
    const v = this.form.getRawValue();
    this.isSaving.set(true);
    this.service
      .create(
        this.scope(),
        ar.id,
        {
          channel: v.channel,
          direction: v.direction,
          result: v.result,
          contacted_at: new Date(v.contacted_at).toISOString(),
          notes: v.notes?.trim() || undefined,
          promise_date: v.result === 'promise_to_pay' ? v.promise_date || undefined : undefined,
          promise_amount:
            v.result === 'promise_to_pay' && v.promise_amount ? Number(v.promise_amount) : undefined,
        },
        this.storeId(),
      )
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) => {
          this.isSaving.set(false);
          if (res.data.outside_legal_window) {
            this.toast.warning(
              `Gestión registrada, pero quedó fuera de la Ley 2300 (${this.reasonLabel(res.data.legal_window_reason ?? null)}).`,
            );
          } else {
            this.toast.success('Gestión de cobro registrada');
          }
          this.form.reset({
            channel: v.channel,
            direction: 'outbound',
            result: 'contacted',
            contacted_at: localDateTimeValue(new Date()),
            promise_date: '',
            promise_amount: null,
            notes: '',
          });
          void this.load(ar.id);
        },
        error: (error) => {
          this.isSaving.set(false);
          const { errorCode, userMessage } = parseApiError(error);
          this.toast.error(errorCode ? userMessage : 'No se pudo registrar la gestión de cobro');
        },
      });
  }

  channelLabel(c: CollectionChannel): string {
    return CHANNEL_LABELS[c] ?? c;
  }

  resultLabel(r: CollectionResult): string {
    return RESULT_LABELS[r] ?? r;
  }

  reasonLabel(r: LegalContactReason | null): string {
    return r ? (LEGAL_REASON_LABELS[r] ?? r) : '';
  }

  formatCurrency(value: number | string): string {
    return this.currency.format(Number(value) || 0);
  }
}
