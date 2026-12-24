import type { CreditTerms } from '../../../../../shared/components/payment-collector/payment-collector.model';
import type { Order } from '../../orders/interfaces/order.interface';
import {
  canReplaceEmptiedCredit,
  customerCreditMoney,
  retainedOrderMoney,
} from '../../orders/utils/emptied-order.util';

/** Condiciones de crédito que la venta nueva trae ya puestas; la persona puede cambiarlas. */
export type CreditTermsSeed = Pick<CreditTerms, 'type'> &
  Partial<Pick<CreditTerms, 'numInstallments' | 'frequency' | 'interestRate' | 'interestType'>>;

/** Venta a crédito sin productos que la venta en curso va a reemplazar. */
export interface CreditSaleReplacement {
  id: number;
  order_number: string;
  customer_id: number;
  /** Abonos que se le devuelven al cliente al cancelarla. */
  refund: number;
  /** Lo que pagó de más en línea: no se devuelve, sigue a su favor. */
  customer_credit: number;
  terms: CreditTermsSeed;
}

export const REPLACE_ORDER_PARAM = 'replaceOrder';

/** La orden no guarda la frecuencia: se lee del tiempo entre las dos primeras cuotas. */
function frequencyOf(due_dates: string[]): CreditTerms['frequency'] | undefined {
  if (due_dates.length < 2) return undefined;
  const [first, second] = due_dates.map((date) => new Date(date).getTime());
  const days = (second - first) / 86_400_000;
  if (!Number.isFinite(days) || days <= 0) return undefined;
  if (days <= 10) return 'weekly';
  return days <= 21 ? 'biweekly' : 'monthly';
}

function creditTermsOf(order: Order): CreditTermsSeed {
  const installments = [...(order.order_installments ?? [])].sort(
    (a, b) => a.installment_number - b.installment_number,
  );
  if (order.credit_type === 'free' || installments.length === 0) return { type: 'free' };
  const frequency = frequencyOf(installments.map((i) => i.due_date));
  // Se guarda como fracción (0,24) y se digita en porcentaje (24).
  const rate = Number(order.interest_rate ?? 0);
  const percent = Math.round(rate * 1_000_000) / 10_000;
  return {
    type: 'installments',
    numInstallments: installments.length,
    ...(frequency ? { frequency } : {}),
    // El servidor lee hasta 1 como fracción: una tasa menor al 1 % va tal cual.
    interestRate: percent > 1 ? percent : rate,
    interestType: order.interest_type === 'compound' ? 'compound' : 'simple',
  };
}

/** `null` si el servidor ya no ofrece reemplazarla. */
export function toCreditSaleReplacement(order: Order): CreditSaleReplacement | null {
  if (!canReplaceEmptiedCredit(order) || order.customer_id == null) return null;
  return {
    id: Number(order.id),
    order_number: order.order_number,
    customer_id: Number(order.customer_id),
    refund: retainedOrderMoney(order),
    customer_credit: customerCreditMoney(order),
    terms: creditTermsOf(order),
  };
}
