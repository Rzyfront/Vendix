import { ChangeDetectionStrategy, Component, computed, inject, input } from '@angular/core';
import { toObservable, toSignal } from '@angular/core/rxjs-interop';
import { Observable, of } from 'rxjs';
import { catchError, startWith, switchMap } from 'rxjs/operators';
import { CurrencyFormatService } from '../../../../../shared/pipes/currency/currency.pipe';
import { PurchaseNoticeSource, PurchaseWithholdingNotice } from '../interfaces/withholding.interface';
import { WithholdingTaxService } from '../services/withholding-tax.service';

/** Dónde se practica la retención de una compra: lo dicen Confirmación y «Pagar». */
export const PURCHASE_WITHHOLDING_WHERE =
  'Se practica al emitir el «Documento soporte» de la compra. Si el proveedor te da factura, Vendix no la registra: revísala con tu contador.';

const UNKNOWN: PurchaseWithholdingNotice = {
  status: 'unknown',
  amount: 0,
  paid_on_document: 0,
  paid_on_order: 0,
  purchase_balance: 0,
  has_adjustments: false,
  only_withholding_left: false,
  payment_deductions: [],
};

const round2 = (value: number): number => Math.round(value * 100) / 100;

export type PurchaseNoticeLoader = (
  source: PurchaseNoticeSource,
  sourceId: number,
) => Observable<PurchaseWithholdingNotice>;

/**
 * QUI-1422 — aviso de retención al pagar una compra, desde la orden o desde
 * Cuentas por Pagar (tienda u organización). Solo informa: no cambia el valor propuesto ni el pago.
 */
@Component({
  selector: 'app-purchase-withholding-notice',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @if (loading()) {
      <p class="text-xs text-text-secondary mb-3" role="status">Consultando la retención…</p>
    } @else if (text(); as message) {
      <p
        class="text-xs text-text-primary mb-3 p-2 rounded-md border border-warning/30 bg-warning-light"
        role="status"
        data-testid="purchase-withholding-notice"
      >
        {{ message }}
      </p>
    }
  `,
})
export class PurchaseWithholdingNoticeComponent {
  private readonly withholdingService = inject(WithholdingTaxService);
  private readonly currencyService = inject(CurrencyFormatService);

  /** `source_type` de la cuenta; los que no son de una compra no llevan aviso. */
  readonly source = input<string>('purchase_order');
  /** La orden de compra o, en su cuenta, el documento soporte. */
  readonly sourceId = input<number | null>(null);
  /** De dónde se consulta. La organización usa su propia ruta. */
  readonly load = input<PurchaseNoticeLoader>((source, id) =>
    this.withholdingService.getPurchaseNotice(source, id),
  );
  /** Saldo que propone la ventana; no trae descontada la retención. */
  readonly balance = input<number | string>(0);
  /** El abono de «Configurar plan»: el servidor no le descuenta ninguna retención. */
  readonly advance = input(false);

  private readonly request = computed(() => {
    const id = this.sourceId();
    const source = this.source();
    if (!id || (source !== 'purchase_order' && source !== 'support_document')) return null;
    return { id, source: source as PurchaseNoticeSource, load: this.load() };
  });

  private readonly notice = toSignal(
    toObservable(this.request).pipe(
      switchMap((request) =>
        request
          ? request.load(request.source, request.id).pipe(
              catchError(() => of(UNKNOWN)),
              startWith(null),
            )
          : of(null),
      ),
    ),
    { initialValue: null },
  );

  /** El pago ya se puede registrar: se dice que el aviso todavía no llega. */
  readonly loading = computed(() => this.request() !== null && this.notice() === null);

  readonly text = computed<string | null>(() => {
    const notice = this.notice();
    if (!notice) return null;
    const money = (value: number) => this.currencyService.format(value);
    switch (notice.status) {
      case 'estimated':
        if (notice.only_withholding_left) {
          return `Retención estimada de toda la compra: ${money(notice.amount)}. De esta compra, lo que queda corresponde a esa retención, no al proveedor. ${PURCHASE_WITHHOLDING_WHERE}${this.settledDeferredText(notice, money)}`;
        }
        return `Retención estimada de toda la compra: ${money(notice.amount)}. ${this.payingLabel()} no la descuenta. ${PURCHASE_WITHHOLDING_WHERE}${this.deferredText(notice, this.proposed(), money)}`;
      case 'practiced':
        return this.practicedText(notice, money);
      case 'late':
        return this.source() === 'support_document'
          ? this.lateOnDocumentText(notice, money)
          : this.lateText(notice, money);
      case 'paid_on_order':
        return `Por esta misma compra ya se pagaron ${money(notice.amount)} en la orden de compra. Esta cuenta no los descuenta: réstalos para no pagarle dos veces al proveedor.`;
      case 'paid_on_document':
        return `Por esta misma compra ya se pagaron ${money(notice.amount)} en la cuenta del documento soporte. Este saldo no los descuenta: réstalos para no pagarle dos veces al proveedor.${this.deferredText(notice, this.proposed(), money)}`;
      case 'unknown':
        if (this.source() === 'support_document') {
          return 'No pudimos confirmar si esta compra ya se pagó en la orden de compra. Revísala antes de pagar.';
        }
        return `No pudimos confirmar la retención de esta compra. Revísala antes de pagar.${this.deferredText(notice, this.proposed(), money)}`;
      default:
        // Sin nada propio por avisar, el pago igual descuenta las aplazadas.
        return this.deferredText(notice, this.proposed(), money).trim() || null;
    }
  });

  /** La tardía la descuenta el pago solo, entera o nada: el pago debe cubrirla. */
  private lateText(
    notice: PurchaseWithholdingNotice,
    money: (value: number) => string,
  ): string {
    const { amount, paid_on_document } = notice;
    const deferred = this.deferredText(notice, this.proposed(), money);
    const paid =
      paid_on_document > 0
        ? ` Además, ya se pagaron ${money(paid_on_document)} en la cuenta del documento soporte y este saldo no los descuenta: réstalos para no pagarle dos veces al proveedor.`
        : '';
    if (this.advance()) {
      const pending =
        amount > 0
          ? `una retención pendiente de ${money(amount)}. Este abono no la descuenta: entrégale al proveedor el mismo valor que registres. Se descuenta en un pago posterior que la cubra`
          : 'una retención pendiente que todavía no se puede calcular porque falta la UVT del año. Este abono no la descuenta: confirma con tu contador antes de pagar';
      return `Esta compra tiene ${pending}.${deferred}${paid}`;
    }
    if (amount <= 0) {
      return `Esta compra tiene una retención pendiente que todavía no se puede calcular porque falta la UVT del año. Este pago no la descuenta: confirma con tu contador antes de pagar.${deferred}${paid}`;
    }
    if (this.proposed() < amount) {
      return `Esta compra tiene una retención pendiente de ${money(amount)}, mayor que el saldo. Este pago no la descuenta: confirma con tu contador antes de pagar.${deferred}${paid}`;
    }
    if (deferred) {
      const own = this.deductionOf(notice, this.proposed()).own;
      return own
        ? `Al registrar el pago se descuenta sola la retención pendiente de esta compra: ${money(amount)}.${deferred}${paid}`
        : `Esta compra tiene una retención pendiente de ${money(amount)} que este pago no alcanza a descontar: confirma con tu contador antes de pagar.${deferred}${paid}`;
    }
    return `Al registrar el pago se descuenta sola la retención pendiente de esta compra: ${money(amount)}. Entrégale al proveedor el monto del pago menos ese valor. Si pagas menos de ${money(amount)}, no se descuenta.${paid}`;
  }

  private payingLabel(): string {
    return this.advance() ? 'Este abono' : 'El valor propuesto';
  }

  private proposed(): number {
    return Number(this.balance()) || 0;
  }

  /** Lo que descuenta un pago de `payment`: mismo orden y tope que el servidor. */
  private deductionOf(
    { payment_deductions }: PurchaseWithholdingNotice,
    payment: number,
  ): { total: number; own: boolean } {
    let available = round2(payment);
    let own = false;
    for (const deduction of payment_deductions) {
      if (deduction.amount > available + 0.005) continue;
      available = round2(available - deduction.amount);
      own ||= deduction.own;
    }
    return { total: round2(payment - available), own };
  }

  /**
   * El pago descuenta también las aplazadas de otras compras del proveedor: sin
   * decirlo, se entregaría más de lo que el sistema registra que salió.
   */
  private deferredText(
    notice: PurchaseWithholdingNotice,
    payment: number,
    money: (value: number) => string,
  ): string {
    if (this.advance()) {
      return notice.payment_deductions.some((d) => !d.own)
        ? ' Este proveedor tiene retenciones aplazadas de otras compras. Este abono no las descuenta: entrégale al proveedor el mismo valor que registres.'
        : '';
    }
    // Una que no cabe en el pago tampoco cabe en uno menor.
    if (!notice.payment_deductions.some((d) => !d.own && d.amount <= payment + 0.005)) return '';
    const { total } = this.deductionOf(notice, payment);
    return ` Este proveedor tiene retenciones aplazadas de otras compras que el pago también descuenta: si registras ${money(payment)}, se descuentan ${money(total)} en total y salen ${money(round2(payment - total))}. Con otro monto puede cambiar.`;
  }

  /** Al proveedor ya no se le debe: el abono no descuenta nada y no hay qué entregar. */
  private settledDeferredText(
    notice: PurchaseWithholdingNotice,
    money: (value: number) => string,
  ): string {
    return this.advance() ? '' : this.deferredText(notice, this.proposed(), money);
  }

  /** El pago del documento soporte nunca descuenta la tardía; el de la orden sí. */
  private lateOnDocumentText(
    { amount, paid_on_order }: PurchaseWithholdingNotice,
    money: (value: number) => string,
  ): string {
    const pending =
      amount > 0
        ? `una retención pendiente de ${money(amount)}`
        : 'una retención pendiente que todavía no se puede calcular porque falta la UVT del año';
    const paid =
      paid_on_order > 0
        ? ` Además, ya se pagaron ${money(paid_on_order)} en la orden de compra y esta cuenta no los descuenta: réstalos para no pagarle dos veces al proveedor.`
        : '';
    return `Esta compra tiene ${pending}. El pago de esta cuenta no la descuenta: confirma con tu contador antes de pagar.${paid}`;
  }

  private practicedText(
    notice: PurchaseWithholdingNotice,
    money: (value: number) => string,
  ): string {
    const parts = [
      `En esta compra ya se practicó una retención de ${money(notice.amount)}. ${this.payingLabel()} no la descuenta.`,
    ];
    if (notice.paid_on_document > 0) {
      parts.push(
        `Además, ya se pagaron ${money(notice.paid_on_document)} en la cuenta del documento soporte.`,
      );
    }
    if (notice.has_adjustments) {
      parts.push('Tiene notas de ajuste: confirma con tu contador cuánto falta pagarle al proveedor.');
      parts.push(this.deferredText(notice, this.proposed(), money).trim());
    } else {
      // Con recepción parcial la cuenta trae solo lo recibido y la retención es
      // de toda la compra: se dice lo que falta de la compra, no de este saldo.
      const balance = this.proposed();
      const partial = balance < notice.purchase_balance;
      const left = round2(
        (partial ? notice.purchase_balance : balance) - notice.amount - notice.paid_on_document,
      );
      if (left <= 0) {
        parts.push(
          'De este saldo ya no le debes nada al proveedor.',
          this.settledDeferredText(notice, money).trim(),
        );
      } else if (partial) {
        parts.push(
          `La retención es de toda la compra y este saldo es solo de una parte: por la compra completa faltan ${money(left)} para el proveedor.`,
          this.deferredText(notice, Math.min(balance, left), money).trim(),
        );
      } else {
        const deferred = this.deferredText(notice, left, money).trim();
        parts.push(
          deferred && !this.advance()
            ? `Del saldo completo, registra un pago de ${money(left)}. ${deferred}`
            : `Del saldo completo, págale ${money(left)} al proveedor. ${deferred}`.trim(),
        );
      }
    }
    return parts.filter(Boolean).join(' ');
  }
}
