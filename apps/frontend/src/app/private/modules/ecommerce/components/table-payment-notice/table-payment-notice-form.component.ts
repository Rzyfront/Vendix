import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
  untracked,
} from '@angular/core';
import { takeUntilDestroyed, toSignal } from '@angular/core/rxjs-interop';
import { FormControl, ReactiveFormsModule } from '@angular/forms';
import { Observable, map } from 'rxjs';

import { parseApiError } from '../../../../../core/utils/parse-api-error';
import { ButtonComponent } from '../../../../../shared/components/button/button.component';
import { InputComponent } from '../../../../../shared/components/input/input.component';
import { ReceiptFilePickerComponent } from '../../../../../shared/components/receipt-file-picker/receipt-file-picker.component';
import { CurrencyPipe } from '../../../../../shared/pipes/currency';
import { randomUuid } from '../../../../../shared/utils/random-uuid.util';
import { type DinerPendingPayment, TableContextService, methodNeedsReceipt } from '../../services/table-context.service';

/** El mismo tope de los comprobantes de la tienda en línea. */
const MAX_MB = 5;
const cents = (value: number | null | undefined): number => Math.round((Number(value) || 0) * 100);

/**
 * QUI-1519 — el comensal avisa cómo pagó, cuánto y sube el comprobante, o
 * corrige lo que ya avisó. Avisar no cobra: caja lo confirma.
 */
@Component({
  selector: 'app-table-payment-notice-form',
  standalone: true,
  imports: [ButtonComponent, CurrencyPipe, InputComponent, ReactiveFormsModule, ReceiptFilePickerComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'block' },
  template: `
    <div class="space-y-4">
      <p class="flex items-baseline justify-between gap-2 text-sm text-text-secondary">
        <span>Falta por pagar</span>
        <strong class="text-lg tabular-nums text-text-primary">{{ limit() | currency }}</strong>
      </p>
      <div role="group" aria-labelledby="notice-method">
        <p id="notice-method" class="mb-2 text-sm font-medium text-text-primary">¿Cómo pagaste?</p>
        <div class="grid grid-cols-2 gap-2">
          @for (option of methods(); track option.id) {
            <button
              type="button"
              class="min-h-11 rounded-xl border px-3 py-2 text-sm font-medium transition-colors"
              [class]="
                option.id === methodId()
                  ? 'border-primary/25 bg-primary/10 text-primary-on-tint'
                  : 'border-border bg-surface text-text-primary'
              "
              [attr.aria-pressed]="option.id === methodId()"
              [disabled]="saving()"
              (click)="methodId.set(option.id)"
            >
              {{ option.name }}
            </button>
          }
        </div>
      </div>
      <app-input
        label="¿Cuánto pagaste?"
        [currency]="true"
        [formControl]="amountControl"
        [error]="amountError() ?? undefined"
      />
      @if (receiptRequired()) {
        <app-input
          label="Referencia (opcional)"
          placeholder="Número de la transferencia"
          [maxlength]="100"
          [formControl]="referenceControl"
        />
        <div>
          <p class="mb-2 text-sm font-medium text-text-primary">
            Comprobante{{ keepsReceipt() ? '' : ' (obligatorio)' }}
          </p>
          @if (keepsReceipt() && !file()) {
            <p class="mb-2 text-xs text-text-secondary">Ya enviaste uno. Súbelo de nuevo solo si cambió.</p>
          }
          <app-receipt-file-picker [(file)]="file" [maxMb]="maxMb" [compress]="true" [disabled]="saving()" />
        </div>
      } @else {
        <p class="text-sm text-text-secondary">Le avisamos al equipo para que pase a cobrarte.</p>
      }
      @if (failure(); as message) {
        <p class="text-sm font-medium text-error" role="alert">{{ message }}</p>
      }
      <div>
        @if (missing(); as hint) {
          <p class="mb-2 text-center text-xs text-text-secondary" role="status">{{ hint }}</p>
        }
        <div class="flex gap-2">
          <app-button class="flex-1" variant="outline" size="md" [fullWidth]="true" [disabled]="saving()" (clicked)="cancelled.emit()">
            Volver
          </app-button>
          <app-button
            class="flex-1"
            variant="primary"
            size="md"
            [fullWidth]="true"
            [loading]="saving()"
            [disabled]="saving() || missing() !== null"
            (clicked)="send()"
          >
            {{ payment() ? 'Guardar' : 'Avisar pago' }}
          </app-button>
        </div>
      </div>
    </div>
  `,
})
export class TablePaymentNoticeFormComponent {
  /** Método tocado en la lista; al corregir, el del aviso. */
  readonly initialMethodId = input<number | null>(null);
  /** Aviso que se corrige; `null` = uno nuevo. */
  readonly payment = input<DinerPendingPayment | null>(null);
  readonly sent = output<void>();
  readonly cancelled = output<void>();

  private readonly table = inject(TableContextService);
  private readonly destroyRef = inject(DestroyRef);

  protected readonly maxMb = MAX_MB;
  protected readonly methods = computed(() => this.table.paymentMethods().filter((method) => method.type !== 'wompi'));
  readonly methodId = signal<number | null>(null);
  readonly file = signal<File | null>(null);
  protected readonly saving = this.table.paying_table;
  protected readonly failure = signal<string | null>(null);
  readonly amountControl = new FormControl<number | null>(null);
  readonly referenceControl = new FormControl('', { nonNullable: true });
  private readonly amount = toSignal(this.amountControl.valueChanges.pipe(map((value) => Number(value) || 0)), {
    initialValue: 0,
  });

  private readonly method = computed(() => this.methods().find((method) => method.id === this.methodId()) ?? null);
  protected readonly receiptRequired = computed(() => {
    const method = this.method();
    return !method || methodNeedsReceipt(method);
  });
  /** El comprobante enviado sirve; si no llegó al banco, hace falta otro. */
  protected readonly keepsReceipt = computed(() => !!this.payment()?.has_receipt && !this.payment()?.bank_rejected);
  /** Lo que falta por pagar; al corregir vuelve a caber lo que ese aviso tenía apartado. */
  protected readonly limit = computed(() => {
    const bill = this.table.bill();
    const payment = this.payment();
    const free = bill?.payable_amount ?? bill?.balance_due ?? bill?.grand_total ?? 0;
    return (cents(free) + (payment && this.keepsReceipt() ? cents(payment.amount) : 0)) / 100;
  });
  protected readonly amountError = computed(() =>
    cents(this.amount()) > cents(this.limit()) ? 'Es más de lo que falta por pagar.' : null,
  );
  readonly missing = computed<string | null>(() => {
    if (!this.method()) return 'Elige cómo pagaste';
    if (cents(this.amount()) <= 0) return 'Escribe cuánto pagaste';
    if (this.amountError()) return this.amountError();
    if (this.receiptRequired() && !this.file() && !this.keepsReceipt()) {
      return 'Sube el comprobante para avisar';
    }
    return null;
  });

  /** Una por formulario: reintentar el mismo aviso no lo repite. */
  private requestKey = randomUuid();

  constructor() {
    effect(() => {
      const payment = this.payment();
      const methodId = this.initialMethodId() ?? payment?.store_payment_method_id ?? null;
      untracked(() => {
        this.requestKey = randomUuid();
        this.methodId.set(methodId);
        this.amountControl.setValue(payment?.has_receipt ? payment.amount : this.limit() || null);
        this.referenceControl.setValue(payment?.reference ?? '');
        this.file.set(null);
        this.failure.set(null);
      });
    });
  }

  send(): void {
    const methodId = this.methodId();
    const token = this.table.tableToken();
    if (this.saving() || this.missing() !== null || methodId === null || !token) return;
    const receipt = this.receiptRequired() ? this.file() : null;
    const dto = {
      store_payment_method_id: methodId,
      amount: this.amount(),
      payment_reference: (this.receiptRequired() && this.referenceControl.value.trim()) || undefined,
    };
    const payment = this.payment();
    const request: Observable<unknown> = payment
      ? this.table.correctPayment(payment.payment_id, dto, receipt)
      : this.table.payTable(token, { ...dto, idempotency_key: this.requestKey }, receipt);
    this.failure.set(null);
    request.pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
      next: () => this.sent.emit(),
      error: (error: unknown) => this.failure.set(parseApiError(error).userMessage),
    });
  }
}
