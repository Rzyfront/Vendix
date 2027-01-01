import { Component, DestroyRef, Injector, computed, effect, inject, input, output, signal, untracked } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { FormControl, ReactiveFormsModule } from '@angular/forms';
import { Subscription, map, tap } from 'rxjs';
import { ButtonComponent } from '../../../../../../shared/components/button/button.component';
import { finishInBackground } from '../../../../../../core/utils/finish-in-background.util';
import { InputComponent } from '../../../../../../shared/components/input/input.component';
import { ModalComponent } from '../../../../../../shared/components/modal/modal.component';
import {
  SelectorComponent,
  SelectorOption,
} from '../../../../../../shared/components/selector/selector.component';
import { SpinnerComponent } from '../../../../../../shared/components/spinner/spinner.component';
import { ToastService } from '../../../../../../shared/components/toast/toast.service';
import { CurrencyFormatService, CurrencyPipe } from '../../../../../../shared/pipes/currency/currency.pipe';
import { CreditSurplusOptions, CreditSurplusResult } from '../../interfaces/order.interface';
import { StoreOrdersService } from '../../services/store-orders.service';
import { CarteraService } from '../../../accounting/services/cartera.service';
import { SaleTicketAutoPrintService } from '../../../pos/services/sale-ticket-auto-print.service';

const RECEIVABLE = 'ar:';

/**
 * QUI-1360 — Como cajero, quiero devolverle al cliente lo que pagó de más en
 * línea, o abonarlo a lo que me debe. Dos pasos: elegir y confirmar.
 */
@Component({
  selector: 'app-credit-surplus-modal',
  standalone: true,
  imports: [ButtonComponent, InputComponent, ModalComponent, SelectorComponent, SpinnerComponent, CurrencyPipe, ReactiveFormsModule],
  template: `
    <app-modal
      [isOpen]="paymentId() !== null"
      (cancel)="closed.emit()"
      [canClose]="canClose"
      title="Dinero por conciliar"
      subtitle="Lo que el cliente pagó de más en línea"
      size="sm"
    >
      @if (options(); as data) {
        @if (data.pending_amount <= 0) {
          <p class="text-sm text-text-secondary">Este pago ya no tiene dinero por conciliar.</p>
        } @else if (confirming()) {
          <p class="text-sm text-text-primary" role="status" data-testid="surplus-confirmation">
            {{ confirmation() }}
          </p>
        } @else if (choices().length === 0) {
          <p class="text-sm text-text-secondary">El cliente no tiene ventas a crédito por pagar.</p>
        } @else {
          <div class="space-y-4">
            <div class="flex justify-between text-sm">
              <span class="text-text-secondary">Por conciliar</span>
              <span class="font-semibold text-text-primary">{{ data.pending_amount | currency }}</span>
            </div>
            <app-selector
              label="¿Qué vas a hacer con este dinero?"
              placeholder="Elige una opción"
              [options]="choices()"
              [value]="choice()"
              (valueChange)="choice.set($event === null ? null : '' + $event)"
            />
            @if (choice() === 'bank_transfer') {
              <app-input
                label="Referencia de la transferencia (opcional)"
                [maxlength]="100"
                [formControl]="reference"
              />
            }
          </div>
        }
      } @else if (loadError(); as message) {
        <p class="text-sm text-text-secondary" role="status">{{ message }}</p>
      } @else {
        <div class="flex justify-center py-6"><app-spinner size="md" /></div>
      }

      <div slot="footer" class="flex items-center justify-end gap-3">
        @if (confirming()) {
          <app-button variant="outline" [disabled]="saving()" (clicked)="confirming.set(false)">Volver</app-button>
          <app-button variant="primary" [loading]="saving()" [disabled]="saving()" (clicked)="submit()">
            {{ target() ? 'Sí, abonar' : 'Sí, devolver' }}
          </app-button>
        } @else {
          <app-button variant="outline" (clicked)="closed.emit()">Cancelar</app-button>
          <app-button variant="primary" [disabled]="amount() <= 0" (clicked)="confirming.set(true)">Continuar</app-button>
        }
      </div>
    </app-modal>
  `,
})
export class CreditSurplusModalComponent {
  private readonly ordersService = inject(StoreOrdersService);
  private readonly saleTicket = inject(SaleTicketAutoPrintService);
  private readonly injector = inject(Injector);
  private readonly currencyService = inject(CurrencyFormatService);
  private readonly toastService = inject(ToastService);
  private readonly destroyRef = inject(DestroyRef);

  /** Pago con dinero por conciliar; `null` = cerrado. */
  readonly paymentId = input<number | null>(null);
  /** Permisos de quien mira: solo se ofrece lo que puede hacer. */
  readonly canReturn = input.required<boolean>();
  readonly canApply = input.required<boolean>();
  readonly closed = output<void>();
  /** El dinero se movió, o los datos en pantalla ya no eran los reales. */
  readonly resolved = output<void>();

  readonly options = signal<CreditSurplusOptions | null>(null);
  readonly loadError = signal<string | null>(null);
  /** `cash`, `bank_transfer` o `ar:<cuenta por cobrar>`. */
  readonly choice = signal<string | null>(null);
  readonly reference = new FormControl('', { nonNullable: true });
  readonly confirming = signal(false);
  readonly saving = signal(false);
  protected readonly canClose = () => !this.saving();
  private loading?: Subscription;

  readonly choices = computed<SelectorOption[]>(() => [
    ...(this.canReturn()
      ? [
          { value: 'cash', label: 'Devolver en efectivo' },
          { value: 'bank_transfer', label: 'Devolver por transferencia' },
        ]
      : []),
    ...(this.canApply() ? (this.options()?.receivables ?? []) : []).map((row) => ({
      value: `${RECEIVABLE}${row.accounts_receivable_id}`,
      label: `Abonar a ${row.same_order ? 'esta venta' : `la venta ${row.order_number}`} (debe ${this.currencyService.format(row.balance)})`,
    })),
  ]);

  readonly target = computed(() =>
    this.options()?.receivables.find(
      (row) => `${RECEIVABLE}${row.accounts_receivable_id}` === this.choice(),
    ),
  );

  /** Devolver usa todo lo pendiente; abonar, hasta lo que deba la venta. */
  readonly amount = computed(() => {
    const pending = this.options()?.pending_amount ?? 0;
    if (!this.choice()) return 0;
    return Math.min(pending, this.target()?.balance ?? pending);
  });

  readonly confirmation = computed(() => {
    const amount = this.currencyService.format(this.amount());
    const target = this.target();
    if (!target) {
      return this.choice() === 'cash'
        ? `Vas a entregarle ${amount} en efectivo al cliente. Sale de tu caja abierta y no cambia lo que debe.`
        : `Vas a registrar que le transferiste ${amount} al cliente. Haz la transferencia desde tu banco: Vendix no la envía. No cambia lo que debe.`;
    }
    const rest = Math.round(((this.options()?.pending_amount ?? 0) - this.amount()) * 100) / 100;
    return (
      `Vas a abonar ${amount} a ${target.same_order ? 'esta venta' : `la venta ${target.order_number}`}. ` +
      `Quedará debiendo ${this.currencyService.format(Math.round((target.balance - this.amount()) * 100) / 100)}.` +
      (rest > 0 ? ` ${this.currencyService.format(rest)} seguirán por conciliar.` : '')
    );
  });

  constructor() {
    effect(() => {
      const paymentId = this.paymentId();
      untracked(() => this.load(paymentId));
    });
  }

  private load(paymentId: number | null): void {
    this.loading?.unsubscribe();
    this.options.set(null);
    this.loadError.set(null);
    this.choice.set(null);
    this.reference.setValue('');
    this.confirming.set(false);
    if (paymentId === null) return;
    this.loading = this.ordersService
      .getCreditSurplus(paymentId)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (options) => this.options.set(options),
        error: (error: { errorCode?: string | null; message?: string }) =>
          this.loadError.set(
            (error?.errorCode?.startsWith('PAY_SURPLUS_') && error.message) ||
              'No se pudo consultar el dinero por conciliar. Cierra e intenta de nuevo.',
          ),
      });
  }

  submit(): void {
    const paymentId = this.paymentId();
    const amount = this.amount();
    if (paymentId === null || amount <= 0 || this.saving()) return;
    const target = this.target();
    this.saving.set(true);
    const since = Date.now();
    const request$ = target
      ? this.ordersService.applyCreditSurplus(paymentId, {
          amount,
          accounts_receivable_id: target.accounts_receivable_id,
        })
      : this.ordersService.returnCreditSurplus(paymentId, {
          amount,
          method: this.choice() === 'cash' ? 'cash' : 'bank_transfer',
          ...(this.choice() === 'bank_transfer' && this.reference.value.trim()
            ? { reference: this.reference.value.trim() }
            : {}),
        });
    request$.pipe(
      // Un abono no factura: el ticket no espera la factura.
      tap({
        next: () => {
          if (target) void this.saleTicket.afterCharge(target.order_id, { invoice: false });
        },
        error: (error: unknown) => {
          if (!target) return;
          // El abono no queda entre los pagos de la orden: su fecha la dice la cuenta.
          const abono = () =>
            this.injector
              .get(CarteraService)
              .getReceivable(target.accounts_receivable_id)
              .pipe(map(({ data }) => ({ orderIds: [target.order_id], doneAt: data.last_payment_date })));
          void this.saleTicket.recoverCharge(error, abono, { invoice: false, since });
        },
      }),
      finishInBackground(),
      takeUntilDestroyed(this.destroyRef),
    ).subscribe({
      next: (result: CreditSurplusResult) => {
        this.saving.set(false);
        const money = this.currencyService.format(result.resolution.amount);
        this.toastService.success(
          target
            ? `Se abonaron ${money} a ${target.same_order ? 'esta venta' : `la venta ${target.order_number}`}.`
            : `Quedó registrada la devolución de ${money} al cliente.`,
        );
        this.resolved.emit();
        this.closed.emit();
      },
      error: (error: { errorCode?: string | null; message?: string }) => {
        this.saving.set(false);
        this.toastService.error(
          (error?.errorCode && error.message) || 'No se pudo completar. Actualiza la orden e intenta de nuevo.',
        );
        // Otra persona lo movió o cambió la deuda: se muestran los datos reales.
        if (error?.errorCode?.startsWith('PAY_SURPLUS_')) {
          this.resolved.emit();
          this.closed.emit();
        }
      },
    });
  }
}
