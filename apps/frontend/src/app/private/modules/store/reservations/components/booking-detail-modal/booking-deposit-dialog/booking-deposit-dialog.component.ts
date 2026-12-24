import { ChangeDetectionStrategy, Component, DestroyRef, computed, inject, input, output, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { FormsModule } from '@angular/forms';
import { finalize } from 'rxjs';
import {
  ButtonComponent,
  IconComponent,
  InputComponent,
  ModalComponent,
  SelectorComponent,
  ToastService,
} from '../../../../../../../shared/components';
import { CurrencyPipe } from '../../../../../../../shared/pipes/currency/currency.pipe';
import { extractApiErrorMessage } from '../../../../../../../core/utils/api-error-handler';
import { ReservationsService } from '../../../services/reservations.service';
import {
  Booking,
  BookingDeposit,
  BookingPrepay,
  DepositDecisionAction,
  DepositDecisionInput,
  DepositRefundMethod,
} from '../../../interfaces/reservation.interface';

type DialogView = 'cancel' | 'decide';

interface DecisionOption {
  value: DepositDecisionAction;
  label: string;
  hint: string;
  icon: string;
}

/**
 * Deposit dialog of a booking (S17). `cancel` asks "¿Devolver o dejar saldo a favor?" before cancelling;
 * `decide` is the administrator's decision for a deposit that was paid (retain, reschedule, refund, credit).
 * Every money movement is an explicit choice here: nothing is charged or closed on its own (D4).
 */
@Component({
  selector: 'app-booking-deposit-dialog',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [FormsModule, ModalComponent, ButtonComponent, IconComponent, InputComponent, SelectorComponent, CurrencyPipe],
  template: `
    <app-modal
      [isOpen]="isOpen()"
      (isOpenChange)="$event ? null : closed.emit()"
      (opened)="onOpen()"
      [dialog]="true"
      [title]="view() === 'cancel' ? 'Cancelar reserva' : 'Decidir anticipo'"
      [subtitle]="'Reserva #' + (booking()?.booking_number ?? '')"
      size="md"
    >
      @if (deposit() || prepayPaid() > 0) {
        <div class="space-y-4">
          <div class="flex items-center justify-between gap-3 rounded-xl border border-[var(--color-border)] bg-[var(--color-surface)] p-3">
            <span class="text-sm text-[var(--color-text-secondary)]">{{ prepaySource() ? 'Pagado' : 'Anticipo disponible' }}</span>
            <strong class="text-base text-[var(--color-text-primary)]">{{ moneyOnBooking() | currency }}</strong>
          </div>

          @if (view() === 'cancel') {
            <p class="text-sm text-[var(--color-text-primary)]">
              {{ prepaySource() ? '¿Qué pasa con lo que pagó el cliente?' : '¿Devolver o dejar saldo a favor?' }}
            </p>
          }

          <div class="grid gap-2" role="radiogroup" aria-label="Qué pasa con el anticipo">
            @for (option of options(); track option.value) {
              <button
                type="button"
                role="radio"
                [attr.aria-checked]="action() === option.value"
                class="flex items-start gap-3 rounded-xl border p-3 text-left transition-colors"
                [class]="action() === option.value
                  ? 'border-[var(--color-primary)] bg-[var(--color-primary)]/5'
                  : 'border-[var(--color-border)] hover:border-[var(--color-primary)]/50'"
                (click)="action.set(option.value)"
              >
                <app-icon [name]="option.icon" [size]="18" class="mt-0.5 text-[var(--color-primary)]"></app-icon>
                <span class="flex flex-col">
                  <span class="text-sm font-semibold text-[var(--color-text-primary)]">{{ option.label }}</span>
                  <span class="text-xs text-[var(--color-text-secondary)]">{{ option.hint }}</span>
                </span>
              </button>
            }
          </div>

          @if (action() === 'refund') {
            @if (refundsByPaymentMethod()) {
              <p class="text-xs text-[var(--color-text-secondary)]">
                Se devuelve por el mismo medio con que pagó el cliente; el efectivo sale de tu caja si la caja está activa.
              </p>
            } @else {
              <app-selector
                label="Medio de devolución"
                [ngModel]="refundMethod()"
                (ngModelChange)="refundMethod.set($event)"
                [options]="refundMethodOptions"
              ></app-selector>
            }
          }

          @if (view() === 'decide' && action() === 'retain') {
            <app-input
              label="Monto a retener"
              [currency]="true"
              [ngModel]="retainAmount()"
              (ngModelChange)="retainAmount.set($event === '' || $event == null ? null : +$event)"
              [required]="true"
            ></app-input>
            @if (retainAmountInvalid()) {
              <p class="text-xs text-[var(--color-error)]" role="alert">
                El monto a retener debe ser mayor que cero y no superar {{ moneyOnBooking() | currency }}.
              </p>
            } @else {
              <p class="text-xs text-[var(--color-text-secondary)]">
                Retén todo o solo una parte: lo retenido se factura como "Gastos de reserva" y el resto queda como saldo a favor del cliente.
              </p>
            }
          }

          @if (action() === 'reschedule') {
            <div class="grid grid-cols-1 gap-3 sm:grid-cols-3">
              <app-input label="Nueva fecha" type="date" [ngModel]="newDate()" (ngModelChange)="newDate.set($event)" [required]="true"></app-input>
              <app-input label="Hora de inicio" type="time" [ngModel]="newStart()" (ngModelChange)="newStart.set($event)" [required]="true"></app-input>
              <app-input label="Hora de fin" type="time" [ngModel]="newEnd()" (ngModelChange)="newEnd.set($event)" [required]="true"></app-input>
            </div>
            <p class="text-xs text-[var(--color-text-secondary)]">El anticipo pasa con la reserva a la nueva fecha.</p>
          }

          @if (errorMessage(); as message) {
            <div class="flex items-start gap-2 rounded-xl border border-[var(--color-error)]/40 bg-[var(--color-error)]/5 p-3 text-sm text-[var(--color-text-primary)]" role="alert">
              <app-icon name="alert-triangle" [size]="16" class="mt-0.5 text-[var(--color-error)]"></app-icon>
              <span>{{ message }}</span>
            </div>
            @if (view() === 'cancel' && !prepaySource()) {
              <button type="button" class="text-sm font-medium text-[var(--color-primary)] underline" (click)="switchToDecision()">
                Decidir el anticipo en su lugar
              </button>
            }
          }
        </div>
      }

      <div slot="footer" class="flex items-center justify-end gap-2">
        <app-button variant="ghost" size="sm" (clicked)="closed.emit()">Volver</app-button>
        <app-button
          [variant]="view() === 'cancel' ? 'danger' : 'primary'"
          size="sm"
          [disabled]="!canSubmit()"
          [loading]="submitting()"
          (clicked)="submit()"
        >
          {{ view() === 'cancel' ? 'Cancelar reserva' : 'Confirmar decisión' }}
        </app-button>
      </div>
    </app-modal>
  `,
})
export class BookingDepositDialogComponent {
  private readonly destroyRef = inject(DestroyRef);
  private readonly reservationsService = inject(ReservationsService);
  private readonly toastService = inject(ToastService);

  readonly isOpen = input<boolean>(false);
  readonly booking = input<Booking | null>(null);
  readonly deposit = input<BookingDeposit | null>(null);
  /** Which question opens first: cancelling the booking or the no-show decision. */
  readonly mode = input<DialogView>('decide');
  /** "Cobro para reservar" block: when it holds the money (no deposit balance) cancelling asks about it. */
  readonly prepay = input<BookingPrepay | null>(null);

  readonly closed = output<void>();
  /** The booking was cancelled or its deposit decided: the parent reloads and closes. */
  readonly done = output<void>();

  readonly view = signal<DialogView>('decide');
  readonly action = signal<DepositDecisionAction>('credit');
  readonly refundMethod = signal<DepositRefundMethod>('cash');
  /** Part of the money retained on a no-show (decide → retain): prefilled with all of it, capped at it. */
  readonly retainAmount = signal<number | null>(null);
  readonly newDate = signal('');
  readonly newStart = signal('');
  readonly newEnd = signal('');
  readonly submitting = signal(false);
  readonly errorMessage = signal<string | null>(null);
  private requestId = '';

  readonly refundMethodOptions = [
    { value: 'cash', label: 'Efectivo' },
    { value: 'bank_transfer', label: 'Transferencia' },
    { value: 'card', label: 'Tarjeta' },
    { value: 'wompi', label: 'Wompi' },
  ];

  private readonly leftoverOptions: DecisionOption[] = [
    { value: 'credit', label: 'Dejar saldo a favor', hint: 'El anticipo queda en la cuenta del cliente para su próxima compra.', icon: 'wallet' },
    { value: 'refund', label: 'Devolver', hint: 'Se devuelve el dinero al cliente por el medio que elijas.', icon: 'banknote' },
  ];

  private readonly decisionOptions: DecisionOption[] = [
    { value: 'retain', label: 'Retener como gastos de reserva', hint: 'Todo o una parte se factura como "Gastos de reserva" y la reserva queda como no asistida.', icon: 'check-circle' },
    { value: 'reschedule', label: 'Reagendar', hint: 'Se mueve la reserva a otra fecha y el anticipo la acompaña.', icon: 'calendar-clock' },
    ...this.leftoverOptions.slice().reverse(),
  ];

  readonly prepayPaid = computed(() => this.prepay()?.paid_amount ?? 0);

  /** The money to decide on is the prepay (the booking has no deposit balance). */
  readonly prepaySource = computed(() => (this.deposit()?.balance ?? 0) <= 0 && this.prepayPaid() > 0);

  readonly moneyOnBooking = computed(() => (this.prepaySource() ? this.prepayPaid() : (this.deposit()?.balance ?? 0)));

  /** Cancelling a paid charge returns each payment by its own method: there is no method to choose. */
  readonly refundsByPaymentMethod = computed(() => this.view() === 'cancel' && this.prepaySource());

  private readonly prepayCancelOptions: DecisionOption[] = [
    { value: 'refund', label: 'Devolver', hint: 'Se cancela el cobro y se devuelve el dinero al cliente por el mismo medio con que pagó.', icon: 'banknote' },
    { value: 'credit', label: 'Dejar saldo a favor', hint: 'Lo pagado queda en la cuenta del cliente para su próxima compra.', icon: 'wallet' },
    { value: 'retain', label: 'Retener', hint: 'Se factura como "Gastos de reserva" y la reserva queda como no asistida. Solo aplica si la cancelación es tardía.', icon: 'check-circle' },
  ];

  readonly options = computed(() => {
    if (this.view() !== 'cancel') return this.decisionOptions;
    return this.prepaySource() ? this.prepayCancelOptions : this.leftoverOptions;
  });

  readonly retainAmountInvalid = computed(() => {
    if (this.view() !== 'decide' || this.action() !== 'retain') return false;
    const amount = Number(this.retainAmount());
    return !(amount > 0) || amount > this.moneyOnBooking();
  });

  readonly canSubmit = computed(() => {
    if (this.submitting() || !this.booking()) return false;
    if (this.retainAmountInvalid()) return false;
    if (this.view() === 'decide' && this.action() === 'reschedule') {
      return !!this.newDate() && !!this.newStart() && !!this.newEnd();
    }
    return true;
  });

  onOpen(): void {
    this.view.set(this.mode());
    this.action.set(this.mode() === 'cancel' ? (this.prepaySource() ? 'refund' : 'credit') : 'retain');
    this.refundMethod.set('cash');
    this.retainAmount.set(this.moneyOnBooking() > 0 ? this.moneyOnBooking() : null);
    this.newDate.set('');
    this.newStart.set('');
    this.newEnd.set('');
    this.errorMessage.set(null);
    this.submitting.set(false);
    // One key per open: a double click or a retry reaches the backend as the same decision.
    this.requestId = crypto.randomUUID();
  }

  switchToDecision(): void {
    this.view.set('decide');
    this.action.set('retain');
    this.errorMessage.set(null);
  }

  submit(): void {
    const booking = this.booking();
    if (!booking || !this.canSubmit()) return;
    this.submitting.set(true);
    this.errorMessage.set(null);
    const refund = this.action() === 'refund' && !this.refundsByPaymentMethod() ? this.refundMethod() : undefined;

    if (this.view() === 'cancel') {
      this.reservationsService
        .cancelReservation(booking.id, {
          leftover_action: this.action() === 'refund' || this.action() === 'retain' ? this.action() as 'refund' | 'retain' : 'credit',
          refund_method: refund,
          request_id: this.requestId,
        })
        .pipe(finalize(() => this.submitting.set(false)), takeUntilDestroyed(this.destroyRef))
        .subscribe({
          next: (booking) => this.finish('Reserva cancelada', booking?.warnings),
          error: (err) => this.errorMessage.set(extractApiErrorMessage(err)),
        });
      return;
    }

    const body: DepositDecisionInput = {
      action: this.action(),
      request_id: this.requestId,
      refund_method: refund,
      // Retaining all of it sends no amount (the backend retains the whole balance, as before).
      ...(this.action() === 'retain' && Number(this.retainAmount()) < this.moneyOnBooking()
        ? { retain_amount: Number(this.retainAmount()) }
        : {}),
      ...(this.action() === 'reschedule'
        ? { new_date: this.newDate(), new_start_time: this.newStart(), new_end_time: this.newEnd() }
        : {}),
    };
    this.reservationsService
      .decideDeposit(booking.id, body)
      .pipe(finalize(() => this.submitting.set(false)), takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (result) => this.finish('Decisión del anticipo registrada', result?.warnings),
        error: (err) => this.errorMessage.set(extractApiErrorMessage(err)),
      });
  }

  private finish(message: string, warnings: string[] = []): void {
    this.toastService.success(message);
    // P. ej. la pasarela no devolvió el pago de la orden de la reserva.
    for (const warning of warnings) this.toastService.warning(warning, undefined, 10000);
    this.done.emit();
  }
}
