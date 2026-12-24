import { Injectable, computed, inject, signal } from '@angular/core';

import { ERROR_MESSAGES } from '../../../../../core/utils/error-messages';
import { ToastService } from '../../../../../shared/components/toast/toast.service';
import type { CartState } from '../models/cart.model';
import type { CreditSaleReplacement } from '../utils/credit-sale-replacement.util';

/** Lo que responde el cobro sobre la venta que reemplazó. */
export interface ReplacedOrderResult {
  id: number;
  order_number: string;
  cancelled: boolean;
  warnings?: string[];
  /** Por qué no se pudo cancelar. */
  reason_code?: string;
}

type ReplacingCart = Pick<CartState, 'customer' | 'linkedOrderId' | 'replacesOrderId'>;

export const REPLACED_SALE_UNREAD_MESSAGE =
  'Esta venta reemplaza una venta a crédito que aún no se ha podido cargar. En el aviso del Punto de Venta usa «Reintentar», o «Quitar» para vender sin reemplazarla.';

export const replacedSaleCustomerMessage = (orderNumber: string): string =>
  `Elige en esta venta al cliente de la orden ${orderNumber} y toca «Reintentar», o «Quitar» para vender sin reemplazarla.`;

/**
 * QUI-1341 · Venta a crédito sin productos que la venta en curso reemplaza. Un
 * solo estado para el POS: lo muestran el aviso y el paso Cobro, y lo lee el
 * envío al servidor, que es quien cancela la anterior al confirmar la nueva.
 */
@Injectable({ providedIn: 'root' })
export class PosSaleReplacementService {
  private readonly toast = inject(ToastService);

  private readonly current = signal<CreditSaleReplacement | null>(null);
  readonly active = this.current.asReadonly();
  readonly creditTerms = computed(() => this.current()?.terms ?? null);

  /** Se está leyendo la venta que el carrito recuerda o la que pide la entrada al POS. */
  readonly reading = signal(false);

  /**
   * Venta por reemplazar con la que se entró al POS, mientras no se haya podido
   * leer. No depende del carrito: vaciarlo o cambiarlo no la suelta.
   */
  readonly requested = signal<number | null>(null);

  /**
   * Número de la venta que sí cargó pero espera que se elija a su cliente: el
   * carrito tiene productos y ninguno elegido. `null` = lo que falta es cargarla.
   */
  readonly customerPendingOf = signal<string | null>(null);

  /**
   * Hay una venta por reemplazar (la recuerda el carrito o se entró con ella) que
   * aún no se ha leído: cobrar así la soltaría en silencio y el cliente quedaría
   * con las dos deudas.
   */
  isUnread(cart: ReplacingCart | null | undefined): boolean {
    return (
      this.current() === null &&
      (this.requested() ?? cart?.replacesOrderId) != null &&
      cart?.linkedOrderId == null
    );
  }

  /** Igual que {@link isUnread}, y le dice a la persona cómo seguir. */
  blocksUnread(cart: ReplacingCart | null | undefined): boolean {
    if (!this.isUnread(cart)) return false;
    const pending = this.customerPendingOf();
    this.toast.warning(pending ? replacedSaleCustomerMessage(pending) : REPLACED_SALE_UNREAD_MESSAGE);
    return true;
  }

  start(replacement: CreditSaleReplacement): void {
    this.requested.set(null);
    this.customerPendingOf.set(null);
    this.current.set(replacement);
  }

  clear(): void {
    this.requested.set(null);
    this.customerPendingOf.set(null);
    this.current.set(null);
  }

  /** Solo vale para una venta nueva de ese mismo cliente. */
  matches(cart: Pick<CartState, 'customer' | 'linkedOrderId'> | null | undefined): boolean {
    const replacement = this.current();
    return (
      replacement !== null &&
      cart?.linkedOrderId == null &&
      Number(cart?.customer?.id) === replacement.customer_id
    );
  }

  /** Orden que este carrito reemplaza: de ella sale el vendedor que se muestra y se conserva. */
  replacedIdFor(cart: Pick<CartState, 'customer' | 'linkedOrderId'> | null | undefined): number | null {
    return this.matches(cart) ? this.current()!.id : null;
  }

  /** Lo que viaja con la venta; vacío si no reemplaza a ninguna. */
  payload(
    cart: Pick<CartState, 'customer' | 'linkedOrderId'>,
  ): { replaces_order_id?: number } {
    const id = this.replacedIdFor(cart);
    return id == null ? {} : { replaces_order_id: id };
  }

  /**
   * Un borrador, una comanda o un cargo a la habitación no confirman la venta que
   * cancela la anterior: avisa y devuelve `true` para no soltar el reemplazo en silencio.
   */
  blocksUnconfirmed(cart: ReplacingCart | null | undefined): boolean {
    if (this.blocksUnread(cart)) return true;
    if (!this.matches(cart)) return false;
    this.toast.warning(ERROR_MESSAGES['ORD_REPLACE_SALE_001']);
    return true;
  }

  /** Con la venta nueva guardada: cuenta qué pasó con la anterior. */
  finish(result: ReplacedOrderResult | null | undefined): void {
    if (!result) return;
    this.clear();
    if (!result.cancelled) {
      const reason = ERROR_MESSAGES[result.reason_code ?? ''];
      this.toast.warning(
        `La venta quedó guardada, pero la orden ${result.order_number} no se pudo cancelar.${reason ? ` ${reason}` : ''} Ábrela y usa «Cancelar Orden» para anular su deuda.`,
        undefined,
        12_000,
      );
      return;
    }
    this.toast.success(`Orden ${result.order_number} cancelada`, undefined, 4_000);
    for (const warning of result.warnings ?? []) {
      this.toast.warning(warning, undefined, 12_000);
    }
  }
}
