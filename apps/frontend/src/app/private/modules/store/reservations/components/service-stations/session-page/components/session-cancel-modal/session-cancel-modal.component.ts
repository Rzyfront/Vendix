import { ChangeDetectionStrategy, Component, DestroyRef, computed, effect, inject, input, model, output, signal, untracked } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { FormsModule } from '@angular/forms';
import {
  ButtonComponent,
  InputComponent,
  ModalComponent,
  ReasonChipsComponent,
  SelectorComponent,
  SelectorOption,
  TextareaComponent,
  ToastService,
} from '../../../../../../../../../shared/components';
import { CurrencyPipe } from '../../../../../../../../../shared/pipes/currency/currency.pipe';
import { SERVICE_CANCEL_REASON_PRESETS } from '../../../../../../../../../shared/constants/cancel-reasons.constant';
import { extractApiErrorMessage } from '../../../../../../../../../core/utils/api-error-handler';
import { PaymentMethodsService } from '../../../../../../settings/payments/services/payment-methods.service';
import { PaymentMethodState } from '../../../../../../settings/payments/interfaces/payment-methods.interface';
import { CancelDepositAction, CancelSessionInput, ServiceStationsService } from '../../../service-stations.service';
import {
  DepositMethodChoice,
  defaultDepositMethod,
  newDepositRequestId,
  storePaymentMethodRows,
  toDepositMethodChoices,
  toDepositMethodOptions,
} from '../../../open-session-deposit/deposit-payment-methods.util';

/** "Cancelar atención" (S5): optional reason and, with a held deposit, what happens to it. */
@Component({
  selector: 'app-session-cancel-modal',
  standalone: true,
  imports: [FormsModule, CurrencyPipe, ButtonComponent, InputComponent, ModalComponent, ReasonChipsComponent, SelectorComponent, TextareaComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <app-modal
      [isOpen]="isOpen()"
      (isOpenChange)="isOpen.set($event)"
      title="Cancelar atención"
      [subtitle]="stationName()"
      size="md"
    >
      <div class="space-y-3">
        <p class="text-sm text-[var(--color-text-primary)]">
          La atención se cancela y no se cobra. Esta acción no se puede deshacer.
        </p>

        <app-reason-chips
          [reasons]="reasonPresets"
          [selected]="reason()"
          [disabled]="submitting()"
          (picked)="reason.set($event)"
        />
        <app-textarea
          label="Motivo (opcional)"
          [rows]="2"
          [ngModel]="reason()"
          (ngModelChange)="reason.set($event ?? '')"
          placeholder="Ej. el cliente no llegó"
        />

        @if (balance() > 0) {
          <div class="p-3 rounded-xl border border-[var(--color-border)] bg-[var(--color-background)] space-y-3">
            <p class="text-sm text-[var(--color-text-primary)]">
              El cliente tiene <strong class="font-mono">{{ balance() | currency }}</strong> de anticipo disponible.
            </p>
            <app-selector
              label="¿Qué pasa con el anticipo?"
              placeholder="Selecciona una opción"
              [options]="actionOptions"
              [ngModel]="action()"
              (ngModelChange)="onAction($event)"
            />
            @if (action() === 'refund') {
              <app-selector
                label="Medio de devolución"
                [options]="methodOptions()"
                [ngModel]="methodId()"
                (ngModelChange)="methodId.set(+$event || null)"
                [helpText]="loadingMethods() ? 'Cargando medios de pago…' : ''"
                placeholder="Selecciona el medio"
              />
            }
            @if (action() === 'retain') {
              <app-input
                label="Monto a retener"
                [currency]="true"
                [ngModel]="retainAmount()"
                (ngModelChange)="retainAmount.set($event === '' || $event == null ? null : +$event)"
              />
              <p class="text-xs text-[var(--color-text-secondary)]">
                Lo retenido se factura como Gastos de reserva; el resto queda como saldo a favor.
              </p>
            }
          </div>
        }
      </div>

      <div slot="footer" class="flex flex-wrap items-center justify-end gap-2.5">
        <app-button variant="outline" [disabled]="submitting()" (clicked)="isOpen.set(false)">Volver</app-button>
        <app-button variant="danger" [loading]="submitting()" (clicked)="submit()">Cancelar atención</app-button>
      </div>
    </app-modal>
  `,
})
export class SessionCancelModalComponent {
  private readonly api = inject(ServiceStationsService);
  private readonly paymentMethodsApi = inject(PaymentMethodsService);
  private readonly toast = inject(ToastService);
  private readonly destroyRef = inject(DestroyRef);

  readonly isOpen = model<boolean>(false);
  readonly sessionId = input.required<number>();
  readonly stationName = input('');
  /** Deposit balance still held by the session (0 when it has none or it was settled). */
  readonly depositBalance = input(0);
  /** Fires after the session was cancelled so the page can leave. */
  readonly cancelled = output<void>();

  /** QUI-1308 — motivos rápidos de una atención, no los de restaurante. */
  readonly reasonPresets = SERVICE_CANCEL_REASON_PRESETS;

  readonly actionOptions: SelectorOption[] = [
    { value: 'refund', label: 'Devolver' },
    { value: 'credit', label: 'Dejar como saldo a favor' },
    { value: 'retain', label: 'Retener' },
  ];

  readonly balance = computed(() => Math.max(0, Number(this.depositBalance()) || 0));
  readonly reason = signal('');
  readonly action = signal<CancelDepositAction | null>(null);
  readonly methodId = signal<number | null>(null);
  readonly retainAmount = signal<number | null>(null);
  readonly submitting = signal(false);
  readonly loadingMethods = signal(false);
  private readonly choices = signal<DepositMethodChoice[]>([]);
  readonly methodOptions = computed<SelectorOption[]>(() => toDepositMethodOptions(this.choices()));
  private requestId = newDepositRequestId();

  constructor() {
    // Every time the dialog opens it is a new attempt: clean fields and a new idempotency key.
    effect(() => {
      if (!this.isOpen()) return;
      untracked(() => {
        this.requestId = newDepositRequestId();
        this.reason.set('');
        this.action.set(null);
        this.methodId.set(null);
        this.retainAmount.set(this.balance() > 0 ? this.balance() : null);
      });
    });
  }

  onAction(raw: unknown): void {
    const action = raw === 'refund' || raw === 'credit' || raw === 'retain' ? raw : null;
    this.action.set(action);
    if (action === 'retain' && this.retainAmount() == null) this.retainAmount.set(this.balance());
    if (action === 'refund') this.loadMethods();
  }

  submit(): void {
    if (this.submitting()) return;
    const body: CancelSessionInput = { request_id: this.requestId };
    const text = this.reason().trim();
    if (text) body.public_text = text;

    if (this.balance() > 0) {
      const action = this.action();
      if (!action) {
        this.toast.error('Decide qué pasa con el anticipo antes de cancelar.');
        return;
      }
      body.deposit_action = action;
      if (action === 'refund') {
        const choice = this.choices().find((c) => c.id === this.methodId());
        if (!choice) {
          this.toast.error('Selecciona el medio con el que se devuelve el anticipo.');
          return;
        }
        body.refund_method = choice.type;
        body.store_payment_method_id = choice.id;
      }
      if (action === 'retain') {
        const amount = Number(this.retainAmount());
        if (!(amount > 0) || amount > this.balance()) {
          this.toast.error('El monto a retener debe ser mayor que cero y no superar el anticipo disponible.');
          return;
        }
        body.retain_amount = amount;
      }
    }

    this.submitting.set(true);
    this.api
      .cancelSession(this.sessionId(), body)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          this.submitting.set(false);
          this.isOpen.set(false);
          this.toast.success('Atención cancelada.');
          this.cancelled.emit();
        },
        error: (error: unknown) => {
          this.submitting.set(false);
          this.toast.error(extractApiErrorMessage(error) || 'No fue posible cancelar la atención.');
        },
      });
  }

  private loadMethods(): void {
    if (this.choices().length || this.loadingMethods()) return;
    this.loadingMethods.set(true);
    this.paymentMethodsApi
      .getStorePaymentMethods({ state: PaymentMethodState.ENABLED, limit: 50 })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) => {
          const choices = toDepositMethodChoices(storePaymentMethodRows(res));
          this.choices.set(choices);
          if (this.methodId() == null) this.methodId.set(defaultDepositMethod(choices)?.id ?? null);
          this.loadingMethods.set(false);
        },
        error: () => {
          this.choices.set([]);
          this.loadingMethods.set(false);
        },
      });
  }
}
