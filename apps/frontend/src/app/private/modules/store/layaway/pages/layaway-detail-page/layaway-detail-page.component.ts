import { Component, inject, signal, computed, DestroyRef } from '@angular/core';
import { DatePipe, NgClass } from '@angular/common';
import { ActivatedRoute, RouterModule } from '@angular/router';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { IconComponent } from '../../../../../../shared/components/icon/icon.component';
import { StatsComponent } from '../../../../../../shared/components/stats/stats.component';
import { LayawayApiService } from '../../services/layaway.service';
import { LayawayPlan, LayawayInstallment, LayawayRefundMethod } from '../../interfaces/layaway.interface';
import { FormsModule } from '@angular/forms';
import { ModalComponent } from '../../../../../../shared/components/modal/modal.component';
import { StickyHeaderComponent } from '../../../../../../shared/components/sticky-header/sticky-header.component';
import { CardComponent } from '../../../../../../shared/components/card/card.component';
import { BadgeComponent, BadgeVariant } from '../../../../../../shared/components/badge/badge.component';
import { ToastService } from '../../../../../../shared/components/toast/toast.service';
import { PaymentMethodsService } from '../../../settings/payments/services/payment-methods.service';
import { CurrencyFormatService, CurrencyPipe } from '../../../../../../shared/pipes/currency/currency.pipe';
import { toLocalDateString } from '../../../../../../shared/utils/date.util';
import { TableColumn, TableComponent } from '../../../../../../shared/components/table/table.component';
import { extractApiErrorMessage } from '../../../../../../core/utils/api-error-handler';
import { randomUuid } from '../../../../../../shared/utils/random-uuid.util';
import type { DepositMethodChoice } from '../../../reservations/components/service-stations/open-session-deposit/deposit-payment-methods.util';
import {
  LAYAWAY_METHODS_QUERY,
  isLayawayAlreadySaved,
  toLayawayMethodChoices,
} from '../../utils/layaway-payment.util';
import { PanelDatePipe } from '../../../../../../shared/pipes/panel-date.pipe';

@Component({
  selector: 'app-layaway-detail-page',
  standalone: true,
  imports: [PanelDatePipe, RouterModule, IconComponent, FormsModule, ModalComponent, StatsComponent, StickyHeaderComponent, CardComponent, BadgeComponent, CurrencyPipe, TableComponent,
    DatePipe,
    NgClass,
  ],
  templateUrl: './layaway-detail-page.component.html',
  styleUrls: ['./layaway-detail-page.component.scss'],
})
export class LayawayDetailPageComponent {
  private route = inject(ActivatedRoute);
  private layaway_service = inject(LayawayApiService);
  private toast = inject(ToastService);
  private payment_methods_service = inject(PaymentMethodsService);
  private currencyFormat = inject(CurrencyFormatService);
  private destroyRef = inject(DestroyRef);

  plan = signal<LayawayPlan | null>(null);
  loading = signal(true);

  // Products table columns
  productColumns: TableColumn[] = [
    { key: 'product_name', label: 'Producto', align: 'left' },
    { key: 'sku', label: 'SKU', align: 'left', width: '80px', defaultValue: '—' },
    { key: 'quantity', label: 'Cant.', align: 'center', width: '60px' },
    { key: 'unit_price', label: 'Precio', align: 'right', width: '120px', transform: (v: number) => this.currencyFormat.format(v) },
    { key: 'subtotal', label: 'Subtotal', align: 'right', width: '120px', transform: (v: number) => this.currencyFormat.format(v) },
  ];

  // Header
  headerSubtitle = computed(() => {
    const p = this.plan();
    if (!p) return '';
    const customer = p.customer ? `${p.customer.first_name} ${p.customer.last_name}` : '';
    return customer ? `Cliente: ${customer}` : '';
  });

  // Payment modal
  showPaymentModal = signal(false);
  selectedInstallment = signal<LayawayInstallment | null>(null);
  paymentAmount = signal(0);
  paymentMethodId = signal<number | null>(null);
  paymentReference = signal('');
  paymentNotes = signal('');
  isProcessingPayment = signal(false);
  paymentMethods = signal<DepositMethodChoice[]>([]);
  paymentMethodsStatus = signal<'loading' | 'ready' | 'error'>('loading');
  /** Clave del abono en curso: se conserva hasta saber que se guardó. */
  private paymentRequestId: string | null = null;
  canSubmitPayment = computed(
    () =>
      !this.isProcessingPayment() &&
      this.paymentAmount() > 0 &&
      this.paymentMethodId() !== null,
  );

  // Cancel modal
  showCancelModal = signal(false);
  cancelReason = signal('');
  isProcessingCancel = signal(false);
  /** Backend rejection shown inside the cancel modal (QUI-893); the modal stays open. */
  cancelError = signal<string | null>(null);
  // QUI-893 B2 — what was paid goes back through a method the cashier picks.
  readonly refundMethodOptions: { value: LayawayRefundMethod; label: string }[] = [
    { value: 'cash', label: 'Efectivo' },
    { value: 'bank_transfer', label: 'Transferencia' },
    { value: 'card', label: 'Tarjeta' },
    { value: 'wallet', label: 'Billetera del cliente' },
  ];
  cancelRefundMethod = signal<LayawayRefundMethod | null>(null);
  cancelRefundAmount = computed(() => Number(this.plan()?.paid_amount ?? 0));
  canSubmitCancel = computed(
    () =>
      !this.isProcessingCancel() &&
      !!this.cancelReason().trim() &&
      (this.cancelRefundAmount() <= 0 || this.cancelRefundMethod() !== null),
  );

  // Complete confirmation
  isProcessingComplete = signal(false);
  showCompleteModal = signal(false);

  // Modify installments modal
  showModifyModal = signal(false);
  modifiedInstallments = signal<{ amount: number; due_date: string }[]>([]);
  isProcessingModify = signal(false);

  constructor() {
    const id = Number(this.route.snapshot.paramMap.get('id'));
    this.loadPlan(id);
    this.payment_methods_service.getStorePaymentMethods(LAYAWAY_METHODS_QUERY)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (response) => {
          this.paymentMethods.set(toLayawayMethodChoices(response));
          this.paymentMethodsStatus.set('ready');
        },
        error: () => this.paymentMethodsStatus.set('error'),
      });
  }

  loadPlan(id: number) {
    this.loading.set(true);
    this.layaway_service.getById(id)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (response) => {
          this.plan.set(response.data);
          this.loading.set(false);
        },
        error: () => {
          this.loading.set(false);
        },
      });
  }

  getStateLabel(state: string): string {
    const labels: Record<string, string> = {
      active: 'Activo',
      completed: 'Completado',
      cancelled: 'Cancelado',
      overdue: 'Vencido',
      defaulted: 'Incumplido',
    };
    return labels[state] || state;
  }

  getStateColor(state: string): string {
    const colors: Record<string, string> = {
      active: 'blue',
      completed: 'green',
      cancelled: 'gray',
      overdue: 'red',
      defaulted: 'red',
    };
    return colors[state] || 'gray';
  }

  headerBadgeColor(): 'green' | 'blue' | 'yellow' | 'gray' | 'red' {
    const state = this.plan()?.state;
    const map: Record<string, 'green' | 'blue' | 'yellow' | 'gray' | 'red'> = {
      active: 'blue',
      completed: 'green',
      cancelled: 'gray',
      overdue: 'red',
      defaulted: 'red',
    };
    return map[state || ''] || 'gray';
  }

  getInstallmentStateLabel(state: string): string {
    const labels: Record<string, string> = {
      pending: 'Pendiente',
      paid: 'Pagada',
      overdue: 'Vencida',
      cancelled: 'Cancelada',
    };
    return labels[state] || state;
  }

  getInstallmentBadgeVariant(state: string): BadgeVariant {
    const variants: Record<string, BadgeVariant> = {
      pending: 'warning',
      paid: 'success',
      overdue: 'error',
      cancelled: 'neutral',
    };
    return variants[state] || 'neutral';
  }

  getStateBadgeVariant(state: string): BadgeVariant {
    const variants: Record<string, BadgeVariant> = {
      active: 'primary',
      completed: 'success',
      cancelled: 'neutral',
      overdue: 'error',
      defaulted: 'error',
    };
    return variants[state] || 'neutral';
  }

  getProgressPercentage(): number {
    const p = this.plan();
    if (!p || Number(p.total_amount) === 0) return 0;
    return Math.round((Number(p.paid_amount) / Number(p.total_amount)) * 100);
  }

  formatCurrency(value: number | string): string {
    return '$' + Number(value).toLocaleString('es-CO', { minimumFractionDigits: 0, maximumFractionDigits: 0 });
  }

  getPaidInstallmentsText(): string {
    const plan = this.plan();
    if (!plan?.layaway_installments) return '';
    const paid = plan.layaway_installments.filter(i => i.state === 'paid').length;
    return `${paid} de ${plan.num_installments} pagadas`;
  }

  canPerformActions(): boolean {
    const state = this.plan()?.state;
    return state === 'active' || state === 'overdue';
  }

  // Payment modal methods
  openPaymentModal(installment: LayawayInstallment): void {
    this.selectedInstallment.set(installment);
    this.paymentAmount.set(Number(installment.amount));
    this.paymentMethodId.set(null);
    this.paymentReference.set('');
    this.paymentNotes.set('');
    this.showPaymentModal.set(true);
  }

  closePaymentModal(): void {
    this.showPaymentModal.set(false);
    this.selectedInstallment.set(null);
  }

  submitPayment(): void {
    const installment = this.selectedInstallment();
    const plan = this.plan();
    const methodId = this.paymentMethodId();
    if (!installment || !plan || methodId === null || !this.canSubmitPayment()) return;

    this.isProcessingPayment.set(true);
    const requestId = (this.paymentRequestId ??= randomUuid());
    this.layaway_service.makePayment(plan.id, {
      installment_id: installment.id,
      amount: this.paymentAmount(),
      store_payment_method_id: methodId,
      transaction_id: this.paymentReference() || undefined,
      notes: this.paymentNotes() || undefined,
    }, requestId).subscribe({
      next: () => {
        this.paymentRequestId = null;
        this.isProcessingPayment.set(false);
        this.closePaymentModal();
        this.loadPlan(plan.id);
        this.toast.success('Pago registrado correctamente');
      },
      error: (err: unknown) => {
        this.isProcessingPayment.set(false);
        this.toast.error(extractApiErrorMessage(err));
        if (isLayawayAlreadySaved(err)) {
          // Se muestra el abono que ya quedó; el siguiente es otro abono.
          this.paymentRequestId = null;
          this.closePaymentModal();
          this.loadPlan(plan.id);
        }
      },
    });
  }

  // Cancel modal methods
  openCancelModal(): void {
    this.cancelReason.set('');
    this.cancelRefundMethod.set(null);
    this.cancelError.set(null);
    this.showCancelModal.set(true);
  }

  closeCancelModal(): void {
    this.showCancelModal.set(false);
  }

  submitCancel(): void {
    const plan = this.plan();
    if (!plan || !this.canSubmitCancel()) return;

    const refundMethod = this.cancelRefundMethod();
    this.isProcessingCancel.set(true);
    this.cancelError.set(null);
    this.layaway_service
      .cancel(plan.id, {
        cancellation_reason: this.cancelReason(),
        ...(this.cancelRefundAmount() > 0 && refundMethod ? { refund_method: refundMethod } : {}),
      })
      .subscribe({
        next: () => {
          this.isProcessingCancel.set(false);
          this.closeCancelModal();
          this.loadPlan(plan.id);
          this.toast.success('Plan cancelado');
        },
        // QUI-893: a blocked cancellation (no open cash session, missing
        // refund method, already cancelled…) keeps the modal open and shows
        // the backend reason; it never reports success.
        error: (err: unknown) => {
          const message = extractApiErrorMessage(err);
          this.isProcessingCancel.set(false);
          this.cancelError.set(message);
          this.toast.error(message);
        },
      });
  }

  // Complete modal methods
  openCompleteModal(): void {
    this.showCompleteModal.set(true);
  }

  closeCompleteModal(): void {
    this.showCompleteModal.set(false);
  }

  submitComplete(): void {
    const plan = this.plan();
    if (!plan) return;

    this.isProcessingComplete.set(true);
    this.layaway_service.complete(plan.id).subscribe({
      next: () => {
        this.isProcessingComplete.set(false);
        this.closeCompleteModal();
        this.loadPlan(plan.id);
        this.toast.success('Plan completado exitosamente');
      },
      error: (err: unknown) => {
        this.isProcessingComplete.set(false);
        this.toast.error(extractApiErrorMessage(err));
      },
    });
  }

  // Modify installments modal methods
  openModifyModal(): void {
    const plan = this.plan();
    if (!plan) return;
    this.modifiedInstallments.set(
      (plan.layaway_installments || [])
        .filter(i => i.state === 'pending' || i.state === 'overdue')
        .map(i => ({ amount: Number(i.amount), due_date: i.due_date.split('T')[0] }))
    );
    this.showModifyModal.set(true);
  }

  closeModifyModal(): void {
    this.showModifyModal.set(false);
  }

  addInstallment(): void {
    const list = this.modifiedInstallments();
    const last = list[list.length - 1];
    const next_date = last ? new Date(last.due_date) : new Date();
    next_date.setMonth(next_date.getMonth() + 1);
    this.modifiedInstallments.set([
      ...list,
      { amount: 0, due_date: toLocalDateString(next_date) },
    ]);
  }

  removeInstallment(index: number): void {
    this.modifiedInstallments.update(list => list.filter((_, i) => i !== index));
  }

  updateInstallmentAmount(index: number, amount: number): void {
    this.modifiedInstallments.update(list =>
      list.map((it, i) => i === index ? { ...it, amount } : it)
    );
  }

  updateInstallmentDueDate(index: number, date: string): void {
    this.modifiedInstallments.update(list =>
      list.map((it, i) => i === index ? { ...it, due_date: date } : it)
    );
  }

  getModifyTotal(): number {
    return this.modifiedInstallments().reduce((sum, i) => sum + (Number(i.amount) || 0), 0);
  }

  isModifyTotalValid(): boolean {
    const plan = this.plan();
    if (!plan) return false;
    return this.getModifyTotal().toFixed(2) === Number(plan.remaining_amount).toFixed(2);
  }

  submitModify(): void {
    const plan = this.plan();
    if (!plan) return;

    this.isProcessingModify.set(true);
    this.layaway_service.modifyInstallments(plan.id, {
      installments: this.modifiedInstallments(),
    }).subscribe({
      next: () => {
        this.isProcessingModify.set(false);
        this.closeModifyModal();
        this.loadPlan(plan.id);
        this.toast.success('Cuotas modificadas correctamente');
      },
      error: (err: unknown) => {
        this.isProcessingModify.set(false);
        this.toast.error(extractApiErrorMessage(err));
      },
    });
  }
}
