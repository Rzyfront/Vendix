import { saleLane } from '../../orders/shared/sale-lane.util';
import {
  OrderCreator,
  OrderPerson,
  orderSeller,
  paymentCollector,
} from '../../sellers/order-people.util';
import { readSellerCodePolicy } from '../../sellers/pos-seller.util';

/**
 * QUI-1284 · «Vendedor» y «Cajero» en los documentos impresos.
 *
 * - Vendedor: quien vendió (`orderSeller`), o `undefined` si la orden no lo tiene.
 * - Cajero: quien COBRÓ, no quien registró la orden. Nombres distintos de los
 *   cobradores de los pagos recibidos, unidos por coma. Solo se calcula con la
 *   función «código de vendedor» encendida: apagada, cada documento conserva lo
 *   que imprimía antes.
 */
export interface PrintPeopleOrder {
  /** Tienda de la orden: solo cuentan los roles del creador en ella. */
  store_id: number;
  channel?: string | null;
  created_by_user_id?: number | null;
  users_orders_seller?: OrderPerson | null;
  users_orders_created_by?: OrderCreator | null;
  payments?: Array<Parameters<typeof paymentCollector>[0]> | null;
  stores?: { store_settings?: { settings?: unknown } | null } | null;
}

export function resolvePrintSellerName(order: PrintPeopleOrder): string | undefined {
  return orderSeller(order)?.name || undefined;
}

export function isSellerFeatureOn(settings: unknown): boolean {
  return readSellerCodePolicy(settings).enabled;
}

/** Cajeros (quienes cobraron) o `undefined` si la función está apagada o nadie cobró. */
export function resolvePrintCashierNames(
  order: PrintPeopleOrder,
  settings: unknown,
): string | undefined {
  if (!isSellerFeatureOn(settings)) return undefined;
  const names: string[] = [];
  for (const payment of order.payments ?? []) {
    const collector = paymentCollector(
      payment,
      saleLane({ channel: order.channel, created_by_user_id: order.created_by_user_id }),
    );
    if (collector?.kind === 'user' && collector.name && !names.includes(collector.name)) {
      names.push(collector.name);
    }
  }
  return names.length > 0 ? names.join(', ') : undefined;
}
