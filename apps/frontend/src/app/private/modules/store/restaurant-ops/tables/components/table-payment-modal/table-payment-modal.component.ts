import { Component, computed, DestroyRef, effect, inject, input, output, signal, untracked, viewChild } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import {
  ModalComponent,
  ButtonComponent,
  IconComponent,
  PaymentModalComponent,
} from '../../../../../../../shared/components/index';
import type { PaymentSubmit } from '../../../../../../../shared/components/index';
import type { PaymentLeg } from '../../../../../../../shared/components/payment-collector/payment-collector.model';
import { CurrencyPipe } from '../../../../../../../shared/pipes/index';
import { isOnscreenKeypadEnabled } from '../../../../../../../core/utils/onscreen-keypad.util';
import { StoreSettingsFacade } from '../../../../../../../core/store/store-settings/store-settings.facade';
import { PaymentReceiptControlComponent } from '../../../../payment-center/components/payment-receipt-control/payment-receipt-control.component';
import { ReportedPaymentsNoteComponent } from '../../../../reported-payments/components/reported-payments-note.component';
import { presetsOf, reportedByLabel, type ReportedPayment } from '../../../../reported-payments/reported-payments.model';
import { ReportedPaymentsService } from '../../../../reported-payments/reported-payments.service';
import { PosSellerCodeService } from '../../../../pos/services/pos-seller-code.service';
import { PosSellerCodeFieldComponent } from '../../../../pos/components/pos-seller-code-field/pos-seller-code-field.component';
import {
  PaymentPendingView,
  TablePaymentLeg,
} from '../../interfaces/table.interface';
import { PanelDatePipe } from '../../../../../../../shared/pipes/panel-date.pipe';

/**
 * Restaurant Suite — table checkout / payment-confirmation modal.
 *
 * Two modes driven by the `mode` input:
 *
 *   - `'pos'`     (default): settles an open table's bill directly from the
 *                  session page when `restaurant.enable_table_checkout` is ON.
 *                  The collection UI (method picker, cash flow, reference, tip,
 *                  keypad) is delegated to the shared, capability-driven
 *                  `app-payment-modal` / `app-payment-collector`
 *                  (`context="table"`). Its normalized {@link PaymentSubmit}
 *                  is mapped here into {@link TablePaymentSubmit} and emitted
 *                  via `pay`; the page combines it with the order totals and
 *                  calls `TablesService.payTableSession` (`POST /store/payments/pos`).
 *
 *   - `'confirm'` (E2 — staff confirmation of diner-initiated payments):
 *                  the mesero reconciles a `pending` payment row created
 *                  by the comensal flow (cash / transfer). No method picker
 *                  (the row already carries the method), no cash flow, no
 *                  reference. Emits `confirm` with the payment id; the page
 *                  calls `TablesService.confirmPayment`. The session REMAINS
 *                  OPEN — staff can chain multiple confirms until the
 *                  order is fully paid.
 *
 * T1 — la propina del modo 'pos' la renderiza la tarjeta del
 * `app-payment-collector` (que ya trae toggle Monto/Porcentaje y
 * campo de mesero) y se emite dentro del propio `PaymentSubmit.tip`
 * / `tipType` / `tipValue` / `tipWaiterId`. El modo 'confirm' no
 * tiene sección de propina: la confirmación de un pago del comensal
 * es un acto administrativo (reconciliar el pendiente), no un
 * cobro nuevo con sus propios atributos monetarios. Si la
 * confirmación requiriera agregar propina, el camino canónico
 * sigue siendo el cobro POS normal.
 *
 * The modal does NOT call the backend itself in either mode; the page
 * owns the network call so it can refresh the pending list and surface
 * the SSE-driven live reflection.
 *
 * Zoneless + Signals: every template-read piece of state is a signal.
 */
export interface TablePaymentSubmit {
  /** QUI-1284 — código de vendedor, solo si la cuenta no traía vendedor. */
  seller_code?: string;
  store_payment_method_id: number;
  amount_received?: number;
  payment_reference?: string;
  /**
   * T1 — el collector emite los 4 campos de propina ya resueltos
   * (monto + tipo + valor + mesero) en camelCase. Este DTO los
   * traduce a snake_case (forma del DTO del backend
   * `create-pos-payment.dto.ts` y contrato externo que el page y
   * otros consumidores — ej. `table-session-page.component.ts` —
   * esperan). El nombre del campo externo es INMUTABLE: lo que
   * cambió en T1 es de DÓNDE sale el valor (la tarjeta del
   * collector), no la forma del payload.
   */
  tip_amount?: number;
  tip_type?: 'percentage' | 'fixed';
  tip_value?: number;
  tip_waiter_id?: number | null;
  /** QUI-728 (E.1) — cuenta bancaria elegida para transferencia. */
  bank_account_id?: number;
  /**
   * Cobro multimétodo: tramos en snake_case para `PayTableSessionDto`. Solo
   * presente con 2+ tramos; con uno, el payload escalar es el de siempre.
   */
  payments?: TablePaymentLeg[];
}

/** Output for the `'confirm'` mode — staff confirms a diner's payment. */
export interface TablePaymentConfirmSubmit {
  payment_id: number;
  /**
   * T1 — el page (`table-session-page`) propaga `tip_amount` y
   * metadatos del `TablePaymentSubmit` original para que el
   * backend pueda anexar/registrar la propina en modo confirm
   * cuando el operador la suma al conciliar el pendiente.
   */
  tip_amount?: number;
  tip_type?: 'percentage' | 'fixed';
  tip_value?: number;
  tip_waiter_id?: number | null;
}

/**
 * Cobro multimétodo de contado: traduce los tramos del collector al DTO del
 * backend (`PaymentLegDto`). Claves snake_case EXACTAS; `leg.method` es eco
 * de UI y NUNCA viaja.
 */
function toTablePaymentLegs(legs: PaymentLeg[]): TablePaymentLeg[] {
  return legs.map((leg) => ({
    store_payment_method_id: leg.storePaymentMethodId,
    amount: leg.amount,
    ...(leg.amountReceived != null
      ? { amount_received: leg.amountReceived }
      : {}),
    ...(leg.reference ? { payment_reference: leg.reference } : {}),
    ...(leg.bankAccountId != null
      ? { bank_account_id: leg.bankAccountId }
      : {}),
  }));
}

export type TablePaymentMode = 'pos' | 'confirm';

@Component({
  selector: 'app-table-payment-modal',
  standalone: true,
  imports: [
    PanelDatePipe,
    ModalComponent,
    ButtonComponent,
    IconComponent,
    CurrencyPipe,
    PaymentModalComponent,
    PosSellerCodeFieldComponent,
    PaymentReceiptControlComponent,
    ReportedPaymentsNoteComponent,
  ],
  templateUrl: './table-payment-modal.component.html',
  styleUrl: './table-payment-modal.component.scss',
})
export class TablePaymentModalComponent {
  // ── Inputs ──────────────────────────────────────────────────────────
  readonly isOpen = input<boolean>(false);
  /**
   * Operation mode:
   *  - 'pos'     → POS-style bill settlement (default).
   *  - 'confirm' → staff reconciles a pending diner payment (E2).
   */
  readonly mode = input<TablePaymentMode>('pos');
  /** Bill total (order grand_total). Used as the collector's base amount. */
  readonly total = input<number>(0);
  /**
   * Base bruta de productos para la propina (subtotal + IVA de la orden, la
   * misma base que usa el backend). `null` → el collector usa su fallback.
   */
  readonly tipBase = input<number | null>(null);
  /** QUI-1362 — propina de un cobro anulado, incluida en `total`. */
  readonly replaceableTip = input<number>(0);
  private readonly settingsFacade = inject(StoreSettingsFacade);
  /** Política de propina configurada; el `allowTip` del contexto es el techo. */
  protected readonly tipPolicy = this.settingsFacade.tipPolicy;
  /** «Teclado táctil» de la tienda: la misma regla en todos los cobros. */
  protected readonly showOnscreenKeypad = computed(() =>
    isOnscreenKeypadEnabled(this.settingsFacade.pos()),
  );
  readonly tableName = input<string>('');
  /** Orden de la mesa: muestra su vendedor o pide el código si no tiene. */
  readonly orderId = input<number | null>(null);
  private readonly sellerCode = inject(PosSellerCodeService);
  private readonly sellerCodeField = viewChild(PosSellerCodeFieldComponent);
  /** Driven by the parent while the POS payment request is in flight. */
  readonly isProcessing = input<boolean>(false);
  /**
   * Pending payment row to reconcile (only meaningful in 'confirm' mode).
   * Renders the method/amount and is the target of the `confirm` emit.
   */
  readonly pendingPayment = input<PaymentPendingView | null>(null);

  // ── Outputs ─────────────────────────────────────────────────────────
  readonly isOpenChange = output<boolean>();
  readonly closed = output<void>();
  readonly pay = output<TablePaymentSubmit>();
  /** Fires only in 'confirm' mode when the mesero confirms a payment. */
  readonly confirmPayment = output<TablePaymentConfirmSubmit>();
  /** QUI-1351 — se adjuntó un comprobante al pago que se va a confirmar. */
  readonly receiptChanged = output<void>();
  /** Con una subida en curso no se confirma: al cerrar se perdería el archivo. */
  readonly isUploadingReceipt = signal(false);

  /** Title bound to the modal — varies by mode. */
  readonly modalTitle = computed(() =>
    this.mode() === 'confirm' ? 'Confirmar pago' : 'Cobrar mesa',
  );

  /** Payment amount in 'confirm' mode (the row's amount as a number). */
  readonly pendingPaymentAmount = computed(() => {
    const p = this.pendingPayment();
    if (!p) return 0;
    return Number(p.amount) || 0;
  });

  /** 'confirm' mode gate — the mesero just confirms the pending row. */
  readonly canProcess = computed(() => {
    if (this.isProcessing() || this.isUploadingReceipt()) return false;
    return !!this.pendingPayment();
  });

  constructor() {
    // T1 — el effect ya no resetea campos de propina: no existen
    // localmente. La propina vive en el collector y se reinicia
    // cuando el modal del collector se monta de nuevo (gate @if).
    effect(() => {
      if (this.isOpen()) {
        this.resetState();
      }
    });

    // QUI-1519 — el cobro abre con lo que avisaron el mesero o el cliente.
    effect(() => {
      const orderId = this.isOpen() && this.mode() === 'pos' ? this.orderId() : null;
      untracked(() => this.loadReports(orderId));
    });
  }

  // ── QUI-1519: pagos avisados ────────────────────────────────────────
  private readonly reportsApi = inject(ReportedPaymentsService);
  private readonly destroyRef = inject(DestroyRef);
  readonly reports = signal<readonly ReportedPayment[]>([]);
  protected readonly presetLegs = computed(() => presetsOf(this.reports()));
  /** Quién avisó el pago que se confirma. */
  protected readonly reportedBy = computed(() => {
    const mark = this.pendingPayment()?.reported;
    return mark ? reportedByLabel({ source: mark.source, reported_by: mark.by_name }) : null;
  });
  private reportsRequest = 0;

  private loadReports(orderId: number | null): void {
    const request = ++this.reportsRequest;
    this.reports.set([]);
    if (!orderId) return;
    this.reportsApi
      .forOrder(orderId)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (view) => {
          if (request === this.reportsRequest) this.reports.set(view?.reports ?? []);
        },
        // Sin los avisos se cobra como siempre.
        error: () => undefined,
      });
  }

  /**
   * Map the shared collector's normalized {@link PaymentSubmit} into the
   * table settlement DTO and emit `pay`. T1 — la propina (monto + tipo +
   * valor + mesero) viene del collector (ya resuelta: el % se calculó
   * contra el subtotal en `tipAmount()`). Este modal traduce camelCase
   * → snake_case para preservar el contrato externo que el page y los
   * consumidores (`table-session-page.component.ts`) esperan.
   */
  onCollectorSubmit(submit: PaymentSubmit): void {
    if (!this.sellerCode.ready()) {
      // Primero se muestra de quién es el código; se cobra al volver a pulsar.
      void this.sellerCode.confirm().then((found) => {
        if (!found) this.sellerCodeField()?.focus();
      });
      return;
    }
    // Multimétodo (modo 'pos'): con 2+ tramos se adjunta `payments[]` en
    // snake_case. El escalar se conserva (compat + `PayTableSessionDto` lo
    // exige); el backend prefiere `payments[]`.
    const multiLegs =
      submit.legs && submit.legs.length >= 2 ? submit.legs : null;
    const payload: TablePaymentSubmit = {
      store_payment_method_id: Number(submit.storePaymentMethodId),
      ...this.sellerCode.payload(),
      ...(submit.amountReceived != null
        ? { amount_received: submit.amountReceived }
        : {}),
      ...(submit.reference ? { payment_reference: submit.reference } : {}),
      ...(multiLegs ? { payments: toTablePaymentLegs(multiLegs) } : {}),
      // T1 — la tarjeta del collector emite los 4 metadatos ya
      // resueltos (`tip` es el monto, `tipValue` puede ser % o monto
      // crudo, `tipType` es 'percentage'|'fixed', `tipWaiterId` el id
      // del mesero si fue ligado). El page espera snake_case, así que
      // se traduce acá sin tocar el contrato del backend ni del page.
      ...(submit.tip && submit.tip > 0
        ? {
            tip_amount: submit.tip,
            tip_type: submit.tipType,
            tip_value: submit.tipValue ?? submit.tip,
            tip_waiter_id: submit.tipWaiterId ?? null,
          }
        : submit.removesPriorTip
          ? { tip_amount: 0 } // QUI-1362 — quita la propina del cobro anulado.
          : {}),
      // QUI-728 (E.1) — el selector de cuentas del collector emite bankAccountId.
      ...(submit.bankAccountId != null
        ? { bank_account_id: submit.bankAccountId }
        : {}),
    };
    this.pay.emit(payload);
  }

  /** 'confirm' mode submit — staff confirms a diner's pending payment. */
  submit(): void {
    const p = this.pendingPayment();
    if (!p || !this.canProcess()) return;
    this.confirmPayment.emit({ payment_id: p.id });
  }

  onIsOpenChange(value: boolean): void {
    this.isOpenChange.emit(value);
  }

  onModalClosed(): void {
    this.resetState();
    this.closed.emit();
  }

  private resetState(): void {
    // La propina vive en el collector; aquí solo se suelta el código de vendedor.
    this.sellerCode.clear();
    this.isUploadingReceipt.set(false);
  }
}
