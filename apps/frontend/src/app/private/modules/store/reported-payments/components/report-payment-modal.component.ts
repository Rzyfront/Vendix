import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  computed,
  effect,
  inject,
  input,
  model,
  output,
  signal,
  untracked,
} from '@angular/core';
import { takeUntilDestroyed, toSignal } from '@angular/core/rxjs-interop';
import { FormControl, ReactiveFormsModule } from '@angular/forms';
import { Observable, map } from 'rxjs';

import { extractApiErrorMessage } from '../../../../../core/utils/api-error-handler';
import { ButtonComponent } from '../../../../../shared/components/button/button.component';
import { DialogService } from '../../../../../shared/components/dialog/dialog.service';
import { IconComponent } from '../../../../../shared/components/icon/icon.component';
import { InputComponent } from '../../../../../shared/components/input/input.component';
import { ModalComponent } from '../../../../../shared/components/modal/modal.component';
import { ReceiptFilePickerComponent } from '../../../../../shared/components/receipt-file-picker/receipt-file-picker.component';
import { ToastService } from '../../../../../shared/components/toast/toast.service';
import { CurrencyPipe } from '../../../../../shared/pipes/currency';
import { randomUuid } from '../../../../../shared/utils/random-uuid.util';
import { type OrderReportedPayments, type ReportedPayment, reportedByLabel } from '../reported-payments.model';
import { ReportedPaymentsService } from '../reported-payments.service';

const cents = (value: number | string | null | undefined): number => Math.round((Number(value) || 0) * 100);

/**
 * QUI-1519 — «Avisar pago»: cómo pagó el cliente, cuánto y su comprobante. No
 * cobra ni mueve la caja: caja lo recibe con todo puesto y lo registra. Para un
 * pago mixto se avisa uno por método; la ventana sigue abierta mientras falte.
 */
@Component({
  selector: 'app-report-payment-modal',
  standalone: true,
  imports: [
    ButtonComponent,
    CurrencyPipe,
    IconComponent,
    InputComponent,
    ModalComponent,
    ReactiveFormsModule,
    ReceiptFilePickerComponent,
  ],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <app-modal
      [(isOpen)]="open"
      title="Avisar pago"
      subtitle="Caja lo recibe y lo registra. La cuenta sigue abierta hasta entonces."
      size="sm"
      [dialog]="true"
    >
      @let account = view();
      <div class="space-y-4">
        @if (account.reports.length) {
          <section aria-label="Pagos ya avisados">
            <h4 class="text-sm font-semibold text-text-primary">Ya avisado</h4>
            <ul class="mt-2 space-y-2">
              @for (report of account.reports; track report.payment_id) {
                <li
                  class="rounded-2xl border p-3"
                  [class]="editing()?.payment_id === report.payment_id ? 'border-primary/25 bg-primary/10' : 'border-border'"
                  data-testid="reported-row"
                >
                  <div class="flex items-center justify-between gap-2">
                    <span class="min-w-0 text-sm font-medium text-text-primary">{{ report.method_name }}</span>
                    <strong class="shrink-0 text-sm tabular-nums text-text-primary">{{ report.amount | currency }}</strong>
                  </div>
                  <p class="text-xs text-text-secondary">
                    Avisó {{ byLabel(report) }}{{ report.rejected ? '' : ' · Caja lo registra' }}
                  </p>
                  @if (report.rejected) {
                    <p class="mt-1 text-xs font-medium text-warning" role="status">
                      No llegó al banco: envía otro comprobante o corrígelo.
                    </p>
                  }
                  <div class="mt-1 flex gap-2">
                    <app-button variant="ghost" size="sm" [disabled]="saving()" (clicked)="edit(report)">
                      <app-icon slot="icon" name="pencil" [size]="14" />
                      Corregir
                    </app-button>
                    <app-button variant="ghost" size="sm" [disabled]="saving()" (clicked)="withdraw(report)">
                      <app-icon slot="icon" name="trash-2" [size]="14" />
                      Retirar
                    </app-button>
                  </div>
                </li>
              }
            </ul>
          </section>
        }

        @if (formVisible()) {
          <section class="space-y-4" [attr.aria-label]="editing() ? 'Corregir el aviso' : 'Nuevo aviso'">
            <p class="flex items-baseline justify-between gap-2 text-sm text-text-secondary">
              <span>{{ editing() ? 'Corrige el aviso, hasta' : account.reports.length ? 'Falta por avisar' : 'Saldo de la cuenta' }}</span>
              <strong class="text-lg tabular-nums text-text-primary">{{ limit() | currency }}</strong>
            </p>

            <div role="group" aria-labelledby="report-method">
              <p id="report-method" class="mb-2 text-sm font-medium text-text-primary">¿Cómo pagó?</p>
              @if (account.methods.length) {
                <div class="grid grid-cols-2 gap-2">
                  @for (method of account.methods; track method.id) {
                    <button
                      type="button"
                      class="min-h-11 rounded-xl border px-3 py-2 text-sm font-medium transition-colors"
                      [class]="
                        methodId() === method.id
                          ? 'border-primary/25 bg-primary/10 text-primary-on-tint'
                          : 'border-border bg-surface text-text-primary'
                      "
                      [attr.aria-pressed]="methodId() === method.id"
                      [disabled]="saving()"
                      (click)="methodId.set(method.id)"
                    >
                      {{ method.name }}
                    </button>
                  }
                </div>
              } @else {
                <p class="text-sm text-text-secondary">La tienda no tiene métodos que se puedan avisar.</p>
              }
            </div>

            <app-input
              label="¿Cuánto pagó?"
              [currency]="true"
              [formControl]="amountControl"
              [error]="amountError() ?? undefined"
            />
            <app-input
              label="Referencia (opcional)"
              placeholder="Número de la transferencia o del voucher"
              [maxlength]="100"
              [formControl]="referenceControl"
            />
            <div>
              <p class="mb-2 text-sm font-medium text-text-primary">
                Comprobante{{ keepsReceipt() ? '' : ' (obligatorio)' }}
              </p>
              @if (keepsReceipt() && !file()) {
                <p class="mb-2 text-xs text-text-secondary">Ya hay uno guardado. Súbelo de nuevo solo si cambió.</p>
              }
              <app-receipt-file-picker [(file)]="file" [disabled]="saving()" />
            </div>
            @if (failure(); as message) {
              <p class="text-sm font-medium text-error" role="alert">{{ message }}</p>
            }
          </section>
        } @else {
          <p class="flex items-center gap-2 text-sm text-text-secondary" role="status">
            <app-icon name="check-circle" [size]="16" class="shrink-0 text-success" />
            Ya avisaste toda la cuenta. Caja la registra.
          </p>
        }
      </div>

      <div slot="footer" class="flex w-full flex-col gap-2">
        @if (formVisible()) {
          @if (missing(); as hint) {
            <p class="text-center text-xs text-text-secondary" role="status" data-testid="report-missing">{{ hint }}</p>
          }
          <div class="flex gap-2">
            <app-button class="flex-1" variant="outline" size="lg" [fullWidth]="true" [disabled]="saving()" (clicked)="cancel()">
              {{ editing() ? 'Volver' : 'Cerrar' }}
            </app-button>
            <app-button
              class="flex-1"
              variant="primary"
              size="lg"
              [fullWidth]="true"
              [loading]="saving()"
              [disabled]="saving() || missing() !== null"
              (clicked)="send()"
            >
              {{ editing() ? 'Guardar' : 'Avisar pago' }}
            </app-button>
          </div>
        } @else {
          <app-button variant="outline" size="lg" [fullWidth]="true" (clicked)="open.set(false)">Cerrar</app-button>
        }
      </div>
    </app-modal>
  `,
})
export class ReportPaymentModalComponent {
  readonly open = model(false);
  readonly view = input.required<OrderReportedPayments>();
  /** La cuenta con sus avisos al día. */
  readonly changed = output<OrderReportedPayments>();
  /** No se pudo guardar: quien la muestra la vuelve a pedir. */
  readonly stale = output<void>();

  private readonly api = inject(ReportedPaymentsService);
  private readonly dialog = inject(DialogService);
  private readonly toast = inject(ToastService);
  private readonly destroyRef = inject(DestroyRef);

  protected readonly byLabel = reportedByLabel;
  readonly methodId = signal<number | null>(null);
  readonly file = signal<File | null>(null);
  readonly editing = signal<ReportedPayment | null>(null);
  readonly saving = signal(false);
  readonly failure = signal<string | null>(null);
  readonly amountControl = new FormControl<number | null>(null);
  readonly referenceControl = new FormControl('', { nonNullable: true });
  private readonly amount = toSignal(this.amountControl.valueChanges.pipe(map((value) => Number(value) || 0)), {
    initialValue: 0,
  });

  /** Lo que cabe en este aviso: el que no llegó al banco ya no aparta saldo. */
  protected readonly limit = computed(() => {
    const editing = this.editing();
    return (cents(this.view().available) + (editing?.rejected ? 0 : cents(editing?.amount))) / 100;
  });
  /** El comprobante guardado sirve; si no llegó al banco, hace falta otro. */
  protected readonly keepsReceipt = computed(() => !!this.editing()?.has_receipt && !this.editing()?.rejected);
  protected readonly formVisible = computed(() => this.editing() !== null || cents(this.view().available) > 0);
  protected readonly amountError = computed(() =>
    cents(this.amount()) > cents(this.limit()) ? 'Es más de lo que falta por avisar.' : null,
  );
  /** Lo que falta para poder avisar. */
  readonly missing = computed<string | null>(() => {
    if (this.methodId() === null) return 'Elige cómo pagó';
    if (cents(this.amount()) <= 0) return 'Escribe cuánto pagó';
    if (this.amountError()) return this.amountError();
    if (!this.file() && !this.keepsReceipt()) return 'Sube el comprobante para avisar';
    return null;
  });

  constructor() {
    effect(() => {
      if (this.open()) untracked(() => this.startNew(this.view()));
    });
  }

  edit(report: ReportedPayment): void {
    this.failure.set(null);
    this.editing.set(report);
    this.methodId.set(
      this.view().methods.some((method) => method.id === report.store_payment_method_id)
        ? report.store_payment_method_id
        : null,
    );
    this.amountControl.setValue(report.amount);
    this.referenceControl.setValue(report.reference ?? '');
    this.file.set(null);
  }

  cancel(): void {
    if (this.editing()) this.startNew(this.view());
    else this.open.set(false);
  }

  send(): void {
    const methodId = this.methodId();
    if (this.saving() || this.missing() !== null || methodId === null) return;
    const input = {
      store_payment_method_id: methodId,
      amount: this.amount(),
      payment_reference: this.referenceControl.value.trim() || undefined,
    };
    const editing = this.editing();
    const orderId = this.view().order_id;
    this.save(
      editing
        ? this.api.correct(orderId, editing.payment_id, input, this.file())
        : this.api.report(orderId, { ...input, idempotency_key: this.requestKey }, this.file()),
      editing ? 'Aviso corregido' : 'Listo: le avisamos a caja',
      // Con un pago mixto se sigue con el siguiente método.
      (view) => editing === null && cents(view.available) === 0,
    );
  }

  async withdraw(report: ReportedPayment): Promise<void> {
    const confirmed = await this.dialog.confirm({
      title: 'Retirar el aviso',
      message: `Caja dejará de ver el pago de ${report.method_name}. La cuenta no cambia.`,
      confirmText: 'Retirar',
      cancelText: 'Volver',
      confirmVariant: 'danger',
    });
    if (!confirmed || this.saving()) return;
    this.save(this.api.withdraw(this.view().order_id, report.payment_id), 'Aviso retirado', () => false);
  }

  private save(
    request: Observable<OrderReportedPayments>,
    done: string,
    closes: (view: OrderReportedPayments) => boolean,
  ): void {
    this.saving.set(true);
    this.failure.set(null);
    request.pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
      next: (view) => {
        this.saving.set(false);
        this.toast.success(done);
        this.changed.emit(view);
        this.startNew(view);
        if (closes(view)) this.open.set(false);
      },
      error: (error: unknown) => {
        this.saving.set(false);
        const message = extractApiErrorMessage(error) || 'No se pudo guardar el aviso. Inténtalo de nuevo.';
        this.failure.set(message);
        // Sin formulario a la vista el mensaje no se vería.
        if (!this.formVisible()) this.toast.error(message);
        this.stale.emit();
      },
    });
  }

  /** Una por aviso nuevo: reintentar el mismo no lo repite. */
  private requestKey = randomUuid();

  private startNew(view: OrderReportedPayments): void {
    this.requestKey = randomUuid();
    this.editing.set(null);
    this.failure.set(null);
    this.methodId.set(view.methods.length === 1 ? view.methods[0].id : null);
    this.amountControl.setValue(view.available > 0 ? view.available : null);
    this.referenceControl.setValue('');
    this.file.set(null);
  }
}
