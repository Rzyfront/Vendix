import { SelectorOption } from '../../../../../../../shared/components';
import { StorePaymentMethod } from '../../../../settings/payments/interfaces/payment-methods.interface';
import { randomUuid } from '../../../../../../../shared/utils/random-uuid.util';

/** An enabled store payment method reduced to what the deposit requests need. */
export interface DepositMethodChoice {
  /** `store_payment_method_id` of the request. */
  id: number;
  /** Canonical method type sent as `method` (cash, card, bank_transfer...). */
  type: string;
  label: string;
}

/**
 * `PaymentMethodsService.getStorePaymentMethods` unwraps the envelope and emits the bare
 * array, although it is typed as a paginated object: accept both shapes.
 */
export function storePaymentMethodRows(res: unknown): StorePaymentMethod[] {
  if (Array.isArray(res)) return res as StorePaymentMethod[];
  const data = (res as { data?: unknown } | null)?.data;
  return Array.isArray(data) ? (data as StorePaymentMethod[]) : [];
}

export function toDepositMethodChoices(rows: StorePaymentMethod[] | null | undefined): DepositMethodChoice[] {
  const choices: DepositMethodChoice[] = [];
  for (const row of rows ?? []) {
    const id = Number(row.id);
    const type = row.system_payment_method?.type;
    if (!Number.isInteger(id) || id <= 0 || !type) continue;
    choices.push({ id, type, label: row.display_name || row.system_payment_method?.display_name || type });
  }
  return choices;
}

export function toDepositMethodOptions(choices: DepositMethodChoice[]): SelectorOption[] {
  return choices.map((c) => ({ value: c.id, label: c.label }));
}

/** Cash first: it is the usual way a deposit is received at the counter. */
export function defaultDepositMethod(choices: DepositMethodChoice[]): DepositMethodChoice | null {
  return choices.find((c) => c.type === 'cash') ?? choices[0] ?? null;
}

/** One idempotency key per deposit attempt (the backend dedupes on it). */
export function newDepositRequestId(): string {
  return randomUuid();
}

const DEPOSIT_METHOD_LABELS: Record<string, string> = {
  cash: 'Efectivo',
  card: 'Tarjeta',
  bank_transfer: 'Transferencia',
  voucher: 'Datáfono',
  paypal: 'PayPal',
  wallet: 'Billetera',
  wompi: 'Pago en línea',
  cash_on_delivery: 'Contra entrega',
};

/** Spanish name of a canonical method type for summaries; unknown types are shown as received. */
export function depositMethodLabel(type: string | null | undefined): string {
  if (!type) return '';
  return DEPOSIT_METHOD_LABELS[type] ?? type;
}
