import { ChangeDetectionStrategy, Component, computed, input, output } from '@angular/core';
import { FormsModule } from '@angular/forms';

import { CurrencyInputDirective, IconComponent } from '../../../../../../../shared/components';

export type ShippingQuoteFailure = 'unlocated' | 'no_rate' | 'error';

/**
 * pos-envio-flujo — aviso en «Cobro» cuando el envío no se pudo calcular.
 *
 * Presentacional: el shell decide cuándo se ve y qué hace cada botón.
 * - Con `failure`: dice por qué y ofrece «Corregir dirección» (vuelve a
 *   Pedido con el formulario abierto) o «Poner precio a mano»; si falló el
 *   servidor, además «Reintentar».
 * - Con `manual`: campo de dinero para el envío; Enter confirma el valor y no
 *   cobra (no burbujea al atajo de teclado del panel).
 */
@Component({
  selector: 'app-pos-shipping-quote-notice',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [FormsModule, IconComponent, CurrencyInputDirective],
  templateUrl: './pos-shipping-quote-notice.component.html',
  styleUrl: './pos-shipping-quote-notice.component.scss',
})
export class PosShippingQuoteNoticeComponent {
  readonly failure = input<ShippingQuoteFailure | null>(null);
  readonly methodName = input<string>('');
  /** Precio a mano activo (tarifa personalizada). */
  readonly manual = input<boolean>(false);
  readonly manualAmount = input<number>(0);
  /** El cajero intentó cobrar sin resolver el envío: resaltar el aviso. */
  readonly flash = input<boolean>(false);
  readonly fixAddressAllowed = input<boolean>(true);
  /** P2-2 — precio a mano abierto sin valor escrito: el cobro lo espera. */
  readonly awaitingValue = input<boolean>(false);
  /**
   * Hotfix pos-direccion-cliente (P2): el usuario puede poner el precio a mano
   * (`store:pos:shipping_price_override`). Sin él no se ofrece el botón.
   */
  readonly manualAllowed = input<boolean>(true);
  /** Motivo opcional del precio a mano. */
  readonly manualReason = input<string>('');

  readonly fixAddress = output<void>();
  readonly manualPrice = output<void>();
  /** P1-3 — vuelve a cotizar tras un fallo del servidor o de la red. */
  readonly retry = output<void>();
  readonly manualAmountChange = output<number>();
  readonly manualReasonChange = output<string>();

  readonly reason = computed<string>(() => {
    switch (this.failure()) {
      case 'unlocated':
        return 'dirección no reconocida en el mapa';
      case 'no_rate': {
        const name = this.methodName().trim();
        return name ? `sin cobertura para «${name}»` : 'sin cobertura para este método';
      }
      case 'error':
        return 'no hubo respuesta del servidor, intenta de nuevo';
      default:
        return '';
    }
  });

  onAmountInput(value: unknown): void {
    const amount = Number(value);
    this.manualAmountChange.emit(Number.isFinite(amount) ? amount : NaN);
  }

  onReasonInput(event: Event): void {
    this.manualReasonChange.emit((event.target as HTMLInputElement).value.slice(0, 255));
  }

  /**
   * Enter en el campo solo confirma el valor (ya viaja por `ngModelChange`):
   * nunca cobra la venta por detrás ni avanza el panel.
   */
  onAmountEnter(event: Event): void {
    event.preventDefault();
    event.stopPropagation();
    (event.target as HTMLElement | null)?.blur?.();
  }
}
