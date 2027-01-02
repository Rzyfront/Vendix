import {Component, input, output, inject, effect, signal, DestroyRef} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { CommonModule } from '@angular/common';

import { CarteraService } from '../../services/cartera.service';
import { carteraOriginLabel } from '../shared/cartera-origin.label';
import { installmentDue, installmentRemaining } from '../../utils/cartera-response.util';
import {
  AccountPayable,
  ApPayment,
  ApPaymentSchedule,
} from '../../interfaces/cartera.interface';
import { CurrencyFormatService } from '../../../../../../shared/pipes/currency/currency.pipe';
import {
  ModalComponent,
  ButtonComponent,
  IconComponent,
  ToastService,
} from '../../../../../../shared/components/index';

@Component({
  selector: 'vendix-payable-detail-modal',
  standalone: true,
  imports: [CommonModule, ModalComponent, ButtonComponent, IconComponent],
  template: `
    <app-modal
      [isOpen]="isOpen()"
      (isOpenChange)="isOpenChange.emit($event)"
      (cancel)="onClose()"
      [title]="payable()?.document_number || 'Detalle Cuenta por Pagar'"
      size="xl"
    >
      @if (detail(); as d) {
        <div class="p-4 space-y-6 max-h-[70vh] overflow-y-auto">
          <!-- Supplier Info -->
          <div class="grid grid-cols-2 md:grid-cols-4 gap-4">
            <div>
              <p class="text-xs text-text-secondary">Proveedor</p>
              <p class="text-sm font-semibold">
                {{ d.supplier?.name || 'Sin proveedor registrado' }}
              </p>
            </div>
            <div>
              <p class="text-xs text-text-secondary">Email</p>
              <p class="text-sm">{{ d.supplier?.email || '—' }}</p>
            </div>
            <div>
              <p class="text-xs text-text-secondary">Teléfono</p>
              <p class="text-sm">{{ d.supplier?.phone || '—' }}</p>
            </div>
            <div>
              <p class="text-xs text-text-secondary">Origen</p>
              <p class="text-sm">
                {{ originLabel(d) }}
              </p>
            </div>
          </div>

          <!-- Status + Priority -->
          <div class="flex items-center gap-3">
            <span
              class="text-[10px] font-bold uppercase px-2 py-0.5 rounded-full"
              [class]="getStatusClass(d.status)"
            >
              {{ getStatusLabel(d.status) }}
            </span>
            <span
              class="text-[10px] font-bold uppercase px-2 py-0.5 rounded-full"
              [class]="getPriorityClass(d.priority)"
            >
              {{ getPriorityLabel(d.priority) }}
            </span>
            @if (d.days_overdue > 0) {
              <span class="text-xs text-error font-medium">
                {{ d.days_overdue }} días vencido
              </span>
            }
          </div>

          <!-- Financial Summary -->
          <div
            class="grid grid-cols-2 md:grid-cols-4 gap-4 p-4 bg-[var(--color-surface-secondary)] rounded-lg"
          >
            <div>
              <p class="text-xs text-text-secondary">Monto Original</p>
              <p class="text-sm font-semibold font-mono">
                {{ formatCurrency(d.original_amount) }}
              </p>
            </div>
            <div>
              <p class="text-xs text-text-secondary">Pagado</p>
              <p class="text-sm font-semibold font-mono text-success">
                {{ formatCurrency(d.paid_amount) }}
              </p>
            </div>
            <div>
              <p class="text-xs text-text-secondary">Saldo</p>
              <p class="text-sm font-bold font-mono text-[var(--color-primary)]">
                {{ formatCurrency(d.balance) }}
              </p>
            </div>
            <div>
              <p class="text-xs text-text-secondary">Vencimiento</p>
              <p class="text-sm font-medium">
                {{ d.due_date | date: 'dd/MM/yyyy':'UTC' }}
              </p>
            </div>
          </div>

          <!-- Dates -->
          <div class="grid grid-cols-2 md:grid-cols-4 gap-4">
            <div>
              <p class="text-xs text-text-secondary">Fecha Emisión</p>
              <p class="text-sm">
                {{ d.issue_date | date: 'dd/MM/yyyy':'UTC' }}
              </p>
            </div>
            <div>
              <p class="text-xs text-text-secondary">Último Pago</p>
              <p class="text-sm">
                {{
                  d.last_payment_date
                    ? (d.last_payment_date | date: 'dd/MM/yyyy':'UTC')
                    : '—'
                }}
              </p>
            </div>
            @if (d.notes) {
              <div class="col-span-2">
                <p class="text-xs text-text-secondary">Notas</p>
                <p class="text-sm">{{ d.notes }}</p>
              </div>
            }
          </div>

          <!-- Payment History -->
          <div>
            <h4
              class="text-sm font-semibold text-text-primary mb-3 flex items-center gap-2"
            >
              <app-icon name="history" [size]="16"></app-icon>
              Historial de Pagos
            </h4>
            @if (d.ap_payments && d.ap_payments.length > 0) {
              <div class="space-y-2">
                @for (payment of d.ap_payments; track payment.id) {
                  <div
                    class="flex items-center justify-between p-3 bg-[var(--color-surface-secondary)] rounded-lg"
                  >
                    <div class="flex items-center gap-3 min-w-0">
                      <div
                        class="w-8 h-8 rounded-full bg-success-light flex items-center justify-center shrink-0"
                      >
                        <app-icon
                          name="banknote"
                          [size]="14"
                          class="text-success"
                        ></app-icon>
                      </div>
                      <div class="min-w-0">
                        <p class="text-sm font-medium">
                          {{ formatCurrency(payment.amount) }}
                        </p>
                        <p class="text-xs text-text-secondary">
                          {{ payment.payment_date | date: 'dd/MM/yyyy':'UTC' }}
                          @if (payment.payment_method) {
                            ·
                            {{ getPaymentMethodLabel(payment.payment_method) }}
                          }
                          @if (payment.reference) {
                            · Ref: {{ payment.reference }}
                          }
                        </p>
                      </div>
                    </div>
                    @if (payment.bank_export_ref) {
                      <span class="text-xs text-text-secondary font-mono">
                        {{ payment.bank_export_ref }}
                      </span>
                    }
                  </div>
                }
              </div>
            } @else {
              <p class="text-sm text-text-secondary text-center py-4">
                No hay pagos registrados
              </p>
            }
          </div>

          <!-- Payment Schedules -->
          <div>
            <h4
              class="text-sm font-semibold text-text-primary mb-3 flex items-center gap-2"
            >
              <app-icon name="calendar-clock" [size]="16"></app-icon>
              Programación de Pagos
            </h4>
            @if (
              d.ap_payment_schedules &&
              d.ap_payment_schedules.length > 0
            ) {
              <div class="space-y-2">
                @for (
                  schedule of d.ap_payment_schedules;
                  track schedule.id
                ) {
                  <div
                    class="flex items-center justify-between p-3 bg-[var(--color-surface-secondary)] rounded-lg"
                  >
                    <div class="flex items-center gap-3">
                      <div
                        class="w-8 h-8 rounded-full flex items-center justify-center shrink-0"
                        [class]="getScheduleIconClass(schedule.status)"
                      >
                        <app-icon
                          [name]="getScheduleIcon(schedule.status)"
                          [size]="14"
                        ></app-icon>
                      </div>
                      <div>
                        <p class="text-sm font-medium">
                          {{ formatCurrency(schedule.amount) }}
                        </p>
                        <p class="text-xs text-text-secondary">
                          Programado:
                          {{ schedule.scheduled_date | date: 'dd/MM/yyyy':'UTC' }}
                          @if (schedule.processed_at) {
                            · Procesado:
                            {{ schedule.processed_at | date: 'dd/MM/yyyy' }}
                          }
                          @if (schedulePaid(schedule) > 0 && schedule.status === 'scheduled') {
                            · Abonado:
                            {{ formatCurrency(schedulePaid(schedule)) }}
                          }
                          @let remaining = installmentRemaining(schedule);
                          @if (remaining !== null) {
                            · Por pagar: {{ formatCurrency(remaining) }}
                          }
                        </p>
                      </div>
                    </div>
                    <div class="flex shrink-0 flex-wrap items-center justify-end gap-2">
                      @let due = installmentDue(schedule);
                      @if (due) {
                        <span
                          class="text-[10px] font-bold uppercase px-2 py-0.5 rounded-full"
                          [class]="due === 'overdue' ? 'bg-error-light text-error' : 'bg-success-light text-success'"
                          >{{ due === 'overdue' ? 'Vencida' : 'Al día' }}</span
                        >
                      }
                      <span
                        class="text-[10px] font-bold uppercase px-2 py-0.5 rounded-full"
                        [class]="getScheduleStatusClass(schedule.status)"
                      >
                        {{ getScheduleStatusLabel(schedule.status) }}
                      </span>
                    </div>
                  </div>
                }
              </div>
            } @else {
              <p class="text-sm text-text-secondary text-center py-4">
                No hay pagos programados
              </p>
            }
          </div>

          <!-- Actions -->
          @if (
            d.status !== 'paid' && d.status !== 'written_off' && d.status !== 'cancelled'
          ) {
            <div class="flex justify-end gap-3 pt-4 border-t border-border">
              <app-button
                variant="outline"
                size="sm"
                (clicked)="writeOffRequested.emit(d)"
              >
                <app-icon name="x-circle" [size]="14" slot="icon" ></app-icon>
                Castigar
              </app-button>
              <app-button
                variant="primary"
                size="sm"
                (clicked)="paymentRequested.emit(d)"
              >
                <app-icon name="banknote" [size]="14" slot="icon" ></app-icon>
                Registrar Pago
              </app-button>
            </div>
          }
        </div>
      } @else {
        <div class="p-8 text-center text-text-secondary">
          <div
            class="inline-block animate-spin rounded-full h-8 w-8 border-b-2 border-[var(--color-primary)]"
          ></div>
          <p class="mt-2">Cargando detalle...</p>
        </div>
      }
    </app-modal>
  `,
})
export class PayableDetailModalComponent {
  /** QUI-1112: origen en lenguaje de negocio, sin ids internos. */
  readonly originLabel = carteraOriginLabel;
  readonly installmentRemaining = installmentRemaining;
  readonly installmentDue = installmentDue;

  private destroyRef = inject(DestroyRef);
  readonly isOpen = input(false);
  readonly isOpenChange = output<boolean>();
  readonly payable = input<AccountPayable | null>(null);
  readonly paymentRequested = output<AccountPayable>();
  readonly writeOffRequested = output<AccountPayable>();

  private carteraService = inject(CarteraService);
  private currencyService = inject(CurrencyFormatService);

  detail = signal<AccountPayable | null>(null);
  is_loading = signal(false);

  constructor() {
    effect(() => {
      if (this.isOpen() && this.payable()) {
        this.loadDetail();
      }
      if (this.isOpen() === false) {
        this.detail.set(null);
      }
    });
  }

  private loadDetail(): void {
    const pay = this.payable();
    if (!pay) return;
    this.is_loading.set(true);
    this.carteraService.getPayable(pay.id).pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
      next: (response) => {
        this.detail.set(response.data);
        this.is_loading.set(false);
      },
      error: () => {
        this.detail.set(pay);
        this.is_loading.set(false);
      },
    });
  }

  onClose(): void {
    this.isOpenChange.emit(false);
  }

  formatCurrency(value: number): string {
    return this.currencyService.format(value || 0);
  }

  /** QUI-714 — lo abonado a una cuota; con abono sigue programada. */
  schedulePaid(schedule: { paid_amount?: number | string | null }): number {
    return Number(schedule.paid_amount ?? 0) || 0;
  }

  getStatusLabel(status: string): string {
    const labels: Record<string, string> = {
      open: 'Abierta',
      partial: 'Parcial',
      overdue: 'Vencida',
      paid: 'Pagada',
      written_off: 'Castigada',
      cancelled: 'Cancelada',
    };
    return labels[status] || status;
  }

  getStatusClass(status: string): string {
    const classes: Record<string, string> = {
      open: 'bg-[var(--color-info-light)] text-[var(--color-info)]',
      partial: 'bg-warning-light text-warning',
      overdue: 'bg-error-light text-error',
      paid: 'bg-success-light text-success',
      written_off: 'bg-[var(--color-surface-secondary)] text-text-secondary',
      cancelled: 'bg-[var(--color-surface-secondary)] text-text-secondary',
    };
    return classes[status] || 'bg-[var(--color-surface-secondary)] text-text-secondary';
  }

  getPriorityLabel(priority: string): string {
    const labels: Record<string, string> = {
      urgent: 'Urgente',
      high: 'Alta',
      normal: 'Normal',
      low: 'Baja',
    };
    return labels[priority] || priority;
  }

  getPriorityClass(priority: string): string {
    const classes: Record<string, string> = {
      urgent: 'bg-error-light text-error',
      high: 'bg-warning-light text-warning',
      normal: 'bg-[var(--color-info-light)] text-[var(--color-info)]',
      low: 'bg-[var(--color-surface-secondary)] text-text-secondary',
    };
    return classes[priority] || 'bg-[var(--color-surface-secondary)] text-text-secondary';
  }

  getPaymentMethodLabel(method: string): string {
    const labels: Record<string, string> = {
      cash: 'Efectivo',
      bank_transfer: 'Transferencia',
      check: 'Cheque',
      // Descuentos del documento soporte: no sale dinero.
      withholding: 'Retención (sin salida de dinero)',
      adjustment_note: 'Nota de ajuste (sin salida de dinero)',
    };
    return labels[method] || method;
  }

  getScheduleStatusLabel(status: string): string {
    const labels: Record<string, string> = {
      scheduled: 'Programado',
      processed: 'Procesado',
      cancelled: 'Cancelado',
    };
    return labels[status] || status;
  }

  getScheduleStatusClass(status: string): string {
    const classes: Record<string, string> = {
      scheduled: 'bg-[var(--color-info-light)] text-[var(--color-info)]',
      processed: 'bg-success-light text-success',
      cancelled: 'bg-[var(--color-surface-secondary)] text-text-secondary',
    };
    return classes[status] || 'bg-[var(--color-surface-secondary)] text-text-secondary';
  }

  getScheduleIcon(status: string): string {
    const icons: Record<string, string> = {
      scheduled: 'clock',
      processed: 'check',
      cancelled: 'x',
    };
    return icons[status] || 'clock';
  }

  getScheduleIconClass(status: string): string {
    const classes: Record<string, string> = {
      scheduled: 'bg-[var(--color-info-light)] text-[var(--color-info)]',
      processed: 'bg-success-light text-success',
      cancelled: 'bg-[var(--color-surface-secondary)] text-text-secondary',
    };
    return classes[status] || 'bg-[var(--color-surface-secondary)] text-text-secondary';
  }
}
