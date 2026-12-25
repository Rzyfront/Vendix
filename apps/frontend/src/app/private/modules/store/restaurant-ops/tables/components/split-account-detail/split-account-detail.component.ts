import { Component, computed, inject, input, model, output } from '@angular/core';
import {
  BadgeComponent,
  ButtonComponent,
  ModalComponent,
} from '../../../../../../../shared/components';
import { PAYMENT_CONFIRM_BY_CASHIER } from '../../../../../../../core/utils/payment-confirm-permission.util';
import { PaymentReceiptControlComponent } from '../../../../payment-center/components/payment-receipt-control/payment-receipt-control.component';
import { CurrencyFormatService, CurrencyPipe } from '../../../../../../../shared/pipes';
import { formatStoreDateTime } from '../../../../../../../shared/utils/date.util';
import type {
  SplitAccountLine,
  SplitAccountPayment,
  SplitFinancialAccount,
  SplitResultMode,
} from '../../interfaces';
import {
  TableItemLineComponent,
  TableItemLineView,
} from '../table-item-line/table-item-line.component';
import {
  STATUS_BADGE,
  STATUS_LABEL,
  accountStatus,
  invoiceStatusLabel,
  money,
  paymentNextUrl,
  paymentStateLabel,
  primaryAction,
  type SplitPrimaryAction,
} from './split-account-view.util';

/** Detalle de solo lectura de una cuenta independiente; la acción la ejecuta el panel. */
@Component({
  selector: 'app-split-account-detail',
  standalone: true,
  imports: [ModalComponent, BadgeComponent, ButtonComponent, CurrencyPipe, PaymentReceiptControlComponent, TableItemLineComponent],
  templateUrl: './split-account-detail.component.html',
})
export class SplitAccountDetailComponent {
  private readonly currencyFormat = inject(CurrencyFormatService);

  readonly isOpen = model(false);
  readonly account = input.required<SplitFinancialAccount>();
  readonly mode = input<SplitResultMode | null>(null);
  readonly currency = input('');
  readonly canPay = input(false);
  readonly canConfirm = input(false);
  readonly canInvoice = input(false);
  readonly electronicInvoicingLive = input(false);
  readonly timezone = input('America/Bogota');
  readonly busy = input(false);
  /** Foto por producto de la cuenta original (`order_item_id`). */
  readonly images = input<ReadonlyMap<number, string>>(new Map<number, string>());
  readonly orderId = input<number | null>(null);
  readonly actionRequested = output<SplitPrimaryAction>();
  /** QUI-1351 — llegó un comprobante: el panel recarga la división. */
  readonly receiptChanged = output<void>();
  protected readonly confirmedByCashier = PAYMENT_CONFIRM_BY_CASHIER;

  readonly money = money;
  readonly status = computed(() => accountStatus(this.account()));
  readonly statusLabel = computed(() => STATUS_LABEL[this.status()]);
  readonly statusVariant = computed(() => STATUS_BADGE[this.status()]);
  readonly balance = computed(() => money(this.account().remaining_balance));
  readonly total = computed(() => money(this.account().grand_total));
  readonly payAmount = computed(() => money(this.account().available_to_pay));
  readonly isItemsMode = computed(() => this.mode() === 'items');
  readonly title = computed(() =>
    this.account().role === 'paid_original'
      ? 'Pagos hechos antes de dividir'
      : this.account().label,
  );
  readonly customerName = computed(() => {
    const a = this.account();
    return a.customer_name || a.customer_alias || 'Consumidor final';
  });
  readonly action = computed(() =>
    primaryAction(this.account(), {
      canPay: this.canPay(),
      canConfirm: this.canConfirm(),
      canInvoice: this.canInvoice(),
      electronicInvoicingLive: this.electronicInvoicingLive(),
    }),
  );
  readonly invoiceHint = computed(() => {
    const a = this.account();
    if (a.invoice) return '';
    return this.status() === 'paid'
      ? 'La cuenta está cobrada y lista para facturar.'
      : 'Cobra la cuenta para poder facturarla.';
  });
  readonly invoiceStatus = computed(() => invoiceStatusLabel(this.account().invoice));
  readonly breakdown = computed(() => {
    const a = this.account();
    return [
      { label: 'Base', value: money(a.subtotal_amount), negative: false },
      { label: 'Descuento', value: money(a.discount_amount), negative: true },
      { label: 'Impuestos', value: money(a.tax_amount), negative: false },
      { label: 'Envío', value: money(a.shipping_cost), negative: false },
      { label: 'Propina', value: money(a.tip_amount), negative: false },
    ];
  });
  readonly shares = computed<{ id: number; view: TableItemLineView }[]>(() =>
    this.account().lines.map((line) => ({
      id: line.id,
      view: {
        lead: '',
        image: this.imageOf(line),
        name: line.product_name,
        variant: line.variant_name,
        detail: `${Math.round(Number(line.share_ratio) * 10000) / 100} % del producto`,
        total: money(line.total),
      },
    })),
  );
  readonly itemLines = computed<{ id: number; view: TableItemLineView }[]>(() =>
    this.account().lines.map((line) => {
      const qty = Number(line.original_quantity ?? 0);
      const tax = money(line.tax);
      return {
        id: line.id,
        view: {
          lead: `${qty}×`,
          image: this.imageOf(line),
          name: line.product_name,
          variant: line.variant_name,
          detail: `Precio ${this.currencyFormat.format(qty > 0 ? money(line.subtotal) / qty : money(line.subtotal))} · Impuesto ${this.currencyFormat.format(tax)}`,
          total: money(line.total),
        },
      };
    }),
  );
  readonly payments = computed(() =>
    this.account().payments.map((p: SplitAccountPayment) => ({
      id: p.id,
      method: p.payment_method_name || 'Medio de pago',
      date: p.created_at
        ? formatStoreDateTime(p.created_at, this.timezone())
        : '',
      amount: money(p.amount),
      state: paymentStateLabel(p.state),
      continueUrl: paymentNextUrl(p),
      canConfirm: !!p.can_confirm && this.canConfirm(),
      byCashier: !!p.can_confirm && !this.canConfirm(),
      takesReceipt: !['failed', 'cancelled', 'canceled'].includes(p.state),
      hasReceipt: !!p.has_receipt,
      receiptAt: p.receipt_uploaded_at ?? null,
      receiptBy: p.receipt_uploaded_by ?? null,
      paymentId: p.id,
    })),
  );

  private imageOf(line: SplitAccountLine): string | null {
    return (line.order_item_id != null && this.images().get(line.order_item_id)) || null;
  }

  confirmPayment(paymentId: number): void {
    this.actionRequested.emit({ kind: 'confirm', label: 'Confirmar recibido', paymentId });
  }
  runAction(): void {
    const action = this.action();
    if (action) this.actionRequested.emit(action);
  }
}
