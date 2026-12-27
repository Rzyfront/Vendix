import {Component, input, output, model, OnChanges, SimpleChanges, computed, inject, signal, DestroyRef} from '@angular/core';
import { takeUntilDestroyed, toSignal } from '@angular/core/rxjs-interop';

import { ReactiveFormsModule, FormBuilder, Validators } from '@angular/forms';
import { firstValueFrom } from 'rxjs';

import { CarteraService } from '../../services/cartera.service';
import { parseApiError } from '../../../../../../core/utils/parse-api-error';
import { AccountReceivable } from '../../interfaces/cartera.interface';
import { CurrencyFormatService } from '../../../../../../shared/pipes/currency/currency.pipe';
import {
  ModalComponent,
  ButtonComponent,
  InputComponent,
  SelectorComponent,
  TextareaComponent,
  ToastService,
} from '../../../../../../shared/components/index';

@Component({
  selector: 'vendix-receivable-payment-modal',
  standalone: true,
  imports: [
    ReactiveFormsModule,
    ModalComponent,
    ButtonComponent,
    InputComponent,
    SelectorComponent,
    TextareaComponent,
  ],
  template: `
    <app-modal
      [isOpen]="isOpen()"
      (isOpenChange)="isOpenChange.emit($event)"
      (cancel)="onClose()"
      title="Registrar Cobro"
      size="md"
    >
      @if (receivable(); as receivableData) {
        <div class="p-4 space-y-4">
          <!-- Account Info -->
          <div class="p-3 bg-[var(--color-surface-secondary)] rounded-lg space-y-1">
            <div class="flex justify-between text-sm">
              <span class="text-text-secondary">Cliente</span>
              <span class="font-medium">{{
                receivableData.customer?.name || 'Sin cliente registrado'
              }}</span>
            </div>
            <div class="flex justify-between text-sm">
              <span class="text-text-secondary">Documento</span>
              <span class="font-mono">{{
                receivableData.document_number || '—'
              }}</span>
            </div>
            <div class="flex justify-between text-sm">
              <span class="text-text-secondary">Saldo Pendiente</span>
              <span class="font-semibold text-[var(--color-primary)] font-mono">{{
                formatted_balance
              }}</span>
            </div>
          </div>

          <form [formGroup]="form" class="space-y-4">
            <!-- Amount -->
            <app-input
              label="Monto del Cobro"
              formControlName="amount"
              [control]="form.get('amount')"
              [required]="true"
              [currency]="true"
              placeholder="0"
            ></app-input>

            <!-- Payment Method -->
            <app-selector
              label="Método de Pago"
              formControlName="payment_method"
              [options]="payment_method_options"
              [required]="true"
              placeholder="Seleccionar método"
              [helpText]="payment_method_missing() ? 'Elige el método de pago para registrar el cobro.' : ''"
            ></app-selector>

            <!-- Reference -->
            <app-input
              label="Referencia"
              formControlName="reference"
              [control]="form.get('reference')"
              placeholder="Número de transacción, recibo, etc."
            ></app-input>

            <!-- Notes -->
            <app-textarea
              label="Notas"
              formControlName="notes"
              [control]="form.get('notes')"
              placeholder="Notas adicionales del cobro..."
              [rows]="3"
            ></app-textarea>
          </form>

          <!-- Actions -->
          <div class="flex justify-end gap-3 pt-2 border-t border-border">
            <app-button variant="outline" (clicked)="onClose()">
              Cancelar
            </app-button>
            <app-button
              variant="primary"
              (clicked)="onSubmit()"
              [loading]="is_submitting()"
              [disabled]="form.invalid || is_submitting()"
            >
              Registrar Cobro
            </app-button>
          </div>
        </div>
      }
    </app-modal>
  `,
})
export class ReceivablePaymentModalComponent implements OnChanges {
  private destroyRef = inject(DestroyRef);
  readonly isOpen = model<boolean>(false);
  readonly isOpenChange = output<boolean>();
  readonly receivable = model<AccountReceivable | null>(null);
  readonly saved = output<void>();

  private fb = inject(FormBuilder);
  private carteraService = inject(CarteraService);
  private currencyService = inject(CurrencyFormatService);
  private toastService = inject(ToastService);

  readonly is_submitting = signal(false);

  payment_method_options = [
    { value: 'cash', label: 'Efectivo' },
    { value: 'bank_transfer', label: 'Transferencia Bancaria' },
    { value: 'check', label: 'Cheque' },
  ];

  form = this.fb.group({
    amount: [null as number | null, [Validators.required, Validators.min(1)]],
    // Sin medio, el asiento no sabe si el dinero entró a Caja o a Bancos.
    payment_method: ['', [Validators.required]],
    reference: [''],
    notes: [''],
  });

  private readonly payment_method_value = toSignal(
    this.form.controls.payment_method.valueChanges,
    { initialValue: this.form.controls.payment_method.value },
  );
  readonly payment_method_missing = computed(() => !this.payment_method_value());

  get formatted_balance(): string {
    const rec = this.receivable();
    return this.currencyService.format(rec?.balance || 0);
  }

  ngOnChanges(changes: SimpleChanges): void {
    const currentRec = this.receivable();
    if (changes['isOpen'] && this.isOpen() && currentRec) {
      this.form.reset();
      this.form.patchValue({ amount: currentRec.balance });
    }
  }

  async onSubmit(): Promise<void> {
    const currentRec = this.receivable();
    if (this.form.invalid || !currentRec) return;

    const val = this.form.value;
    this.is_submitting.set(true);

    try {
      await firstValueFrom(
        this.carteraService.registerArPayment(currentRec.id, {
          amount: Number(val.amount),
          payment_method: val.payment_method || undefined,
          reference: val.reference || undefined,
          notes: val.notes || undefined,
        }),
      );
      this.is_submitting.set(false);
      this.toastService.success('Cobro registrado exitosamente');
      this.saved.emit();
      this.onClose();
    } catch (error) {
      this.is_submitting.set(false);
      // QUI-893: show the real reason (e.g. the operator's cash session is
      // closed) instead of a generic failure.
      const { errorCode, userMessage } = parseApiError(error);
      this.toastService.error(
        errorCode ? userMessage : 'Error al registrar el cobro',
      );
    }
  }

  onClose(): void {
    this.isOpenChange.emit(false);
  }
}
