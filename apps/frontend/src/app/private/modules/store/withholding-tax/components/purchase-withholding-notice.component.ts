import { ChangeDetectionStrategy, Component, computed, inject, input } from '@angular/core';
import { toObservable, toSignal } from '@angular/core/rxjs-interop';
import { of } from 'rxjs';
import { catchError, startWith, switchMap } from 'rxjs/operators';
import { CurrencyFormatService } from '../../../../../shared/pipes/currency/currency.pipe';
import { PurchaseWithholdingNotice } from '../interfaces/withholding.interface';
import { WithholdingTaxService } from '../services/withholding-tax.service';

/** Dónde se practica la retención de una compra: lo dicen Confirmación y «Pagar». */
export const PURCHASE_WITHHOLDING_WHERE =
  'Se practica al emitir el «Documento soporte» de la compra. Si el proveedor te da factura, Vendix no la registra: revísala con tu contador.';

const UNKNOWN: PurchaseWithholdingNotice = {
  status: 'unknown',
  amount: 0,
  paid_on_document: 0,
  has_adjustments: false,
};

/**
 * QUI-1422 — aviso de retención al pagar una compra, desde la orden o desde
 * Cuentas por Pagar. Solo informa: no cambia el valor propuesto ni el pago.
 */
@Component({
  selector: 'app-purchase-withholding-notice',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @if (text(); as message) {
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

  readonly purchaseOrderId = input<number | null>(null);
  /** Saldo que propone la ventana; no trae descontada la retención. */
  readonly balance = input<number | string>(0);

  private readonly notice = toSignal(
    toObservable(this.purchaseOrderId).pipe(
      switchMap((id) =>
        id
          ? this.withholdingService.getPurchaseNotice(id).pipe(
              catchError(() => of(UNKNOWN)),
              startWith(null),
            )
          : of(null),
      ),
    ),
    { initialValue: null },
  );

  readonly text = computed<string | null>(() => {
    const notice = this.notice();
    if (!notice) return null;
    const money = (value: number) => this.currencyService.format(value);
    switch (notice.status) {
      case 'estimated':
        return `Retención estimada de toda la compra: ${money(notice.amount)}. El valor propuesto no la descuenta. ${PURCHASE_WITHHOLDING_WHERE}`;
      case 'practiced':
        return this.practicedText(notice, money);
      case 'unknown':
        return 'No pudimos confirmar la retención de esta compra. Revísala antes de pagar.';
      default:
        return null;
    }
  });

  private practicedText(
    notice: PurchaseWithholdingNotice,
    money: (value: number) => string,
  ): string {
    const parts = [
      `En esta compra ya se practicó una retención de ${money(notice.amount)}. El valor propuesto no la descuenta.`,
    ];
    if (notice.paid_on_document > 0) {
      parts.push(
        `Además, ya se pagaron ${money(notice.paid_on_document)} en la cuenta del documento soporte.`,
      );
    }
    if (notice.has_adjustments) {
      parts.push('Tiene notas de ajuste: confirma con tu contador cuánto falta pagarle al proveedor.');
    } else {
      const left =
        Math.round(
          ((Number(this.balance()) || 0) - notice.amount - notice.paid_on_document) * 100,
        ) / 100;
      parts.push(
        left > 0
          ? `De este saldo, págale ${money(left)} al proveedor.`
          : 'De este saldo ya no le debes nada al proveedor.',
      );
    }
    return parts.join(' ');
  }
}
