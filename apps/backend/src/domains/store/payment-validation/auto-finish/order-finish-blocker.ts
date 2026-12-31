import { storeIsRestaurant } from '@common/helpers/industry-capabilities.helper';
import { kitchenHandoffBlocker, type KitchenHandoffLine } from '../../orders/order-flow/order-action-policy.util';
import { areAllActiveItemsDelivered } from '../../orders/order-flow/order-delivery-sync.util';
import { isEmptiedOrder } from '../../orders/shared/emptied-order.util';

/** Lo que todavía le falta a una orden con su pago validado (QUI-1489). */
export type FinishBlocker =
  /** Finalizada, cancelada, reembolsada o sin productos: ya no hay nada que finalizar. */
  | 'closed'
  | 'payment'
  | 'verification'
  | 'not_arrived'
  /** El cobro todavía está cerrando sus pasos. */
  | 'settling'
  /** Una cuenta que todavía recibe consumos (mesa, huésped). */
  | 'open_account'
  | 'kitchen'
  | 'dispatch'
  | 'delivery'
  | 'serials';

export interface FinishFacts {
  state: string;
  /** Quién la atiende (`saleLane`), no de dónde vino. */
  lane: string | null;
  delivery_type: string | null;
  industries: unknown;
  /** Venta a crédito: ya saldada, puede seguir en `created` o `pending_payment`. */
  on_credit: boolean;
  /** Un cobro dejó pendiente su propio cierre (`orders.finish_pending_at`). */
  closing_pending: boolean;
  settled: boolean;
  /** Estados de verificación de las transferencias de la orden, de la fuente única de Pagos. */
  transfers: ReadonlyArray<'pending' | 'rejected'>;
  /** Un pedido programado que todavía no se entrega. */
  scheduled: boolean;
  /** Una ruta abierta todavía lleva algo de esta orden. */
  on_open_route: boolean;
  lines: ReadonlyArray<
    KitchenHandoffLine & {
      delivered_at: Date | null;
      cancelled_at: Date | null;
      quantity: unknown;
      refunded_qty: unknown;
      fulfillment_destination: string | null;
      service_line_kind: string | null;
    }
  >;
}

const CLOSED = ['finished', 'cancelled', 'refunded'];

/**
 * ¿Qué falta para finalizar? `null` = nada. Solo mira: nunca entrega ni cobra. Las
 * demás reglas (existencias, seriales, saldo) las aplica «Finalizar», que es el mismo
 * camino del botón.
 */
export function finishBlocker(facts: FinishFacts): FinishBlocker | null {
  if (CLOSED.includes(facts.state) || isEmptiedOrder({ state: facts.state, order_items: facts.lines } as never)) {
    return 'closed';
  }
  if (!facts.settled) return 'payment';
  if (facts.transfers.includes('pending')) return 'verification';
  if (facts.transfers.includes('rejected')) return 'not_arrived';
  if (facts.closing_pending) return 'settling';

  const restaurant = storeIsRestaurant(facts.industries as string[] | null | undefined);
  if (kitchenHandoffBlocker(facts.lines, { isRestaurant: restaurant })) return 'kitchen';
  if (facts.state === 'shipped') return 'delivery';
  if (facts.on_open_route || facts.state === 'pending_delivery') return 'dispatch';
  if (facts.state === 'delivered') return null;
  if (facts.state === 'draft') return 'open_account';
  // Un abono de Cuentas por cobrar salda el crédito sin mover el estado de la orden.
  const settledCredit = facts.on_credit && ['created', 'pending_payment'].includes(facts.state);
  if (facts.state !== 'processing' && !settledCredit) return 'settling';
  if (facts.delivery_type === 'home_delivery') return 'dispatch';
  if (areAllActiveItemsDelivered([...facts.lines]) && !facts.scheduled) return null;
  return handedOverAtCounter(facts, restaurant) ? null : 'delivery';
}

/**
 * La venta de mostrador se entrega al cobrarla: es la misma regla con la que la caja la
 * finaliza cuando no espera al banco. En un restaurante, lo que pasa por cocina o por una
 * estación se marca entregado.
 */
function handedOverAtCounter(facts: FinishFacts, restaurant: boolean): boolean {
  return (
    !(restaurant && facts.lines.some(goesThroughKitchen)) &&
    !facts.scheduled &&
    facts.lane === 'pos' &&
    (facts.delivery_type === 'direct_delivery' || facts.delivery_type === 'other') &&
    !facts.lines.some(
      (line) => !line.cancelled_at && (line.service_line_kind != null || line.fulfillment_destination === 'production'),
    )
  );
}

function goesThroughKitchen(line: FinishFacts['lines'][number]): boolean {
  return (
    !line.cancelled_at &&
    ((line.kitchen_ticket_items?.length ?? 0) > 0 ||
      (line.products?.product_type === 'prepared' && line.skip_kds !== true))
  );
}

const MISSING: Record<Exclude<FinishBlocker, 'closed'>, string> = {
  payment: 'Pago validado · Falta completar el pago',
  verification: 'Falta verificar una transferencia',
  not_arrived: 'Una transferencia no llegó al banco',
  settling: 'Pago validado · Terminando el cobro',
  open_account: 'Pago validado · La cuenta sigue abierta',
  kitchen: 'Pago validado · Falta terminar en cocina',
  dispatch: 'Pago validado · Falta despachar y entregar',
  delivery: 'Pago validado · Falta entregar',
  serials: 'Pago validado · Falta elegir el serial',
};

/** Por qué la orden sigue abierta, como lo lee la persona. */
export function finishBlockerText(blocker: FinishBlocker | null): string {
  if (blocker === 'closed') return '';
  return blocker ? MISSING[blocker] : 'Pago validado · Se finaliza en un momento';
}
