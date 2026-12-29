import { PaymentMethodState } from '../../settings/payments/interfaces/payment-methods.interface';
import {
  DepositMethodChoice,
  storePaymentMethodRows,
  toDepositMethodChoices,
} from '../../reservations/components/service-stations/open-session-deposit/deposit-payment-methods.util';

/** No se reciben en el mostrador: se confirman o se descuentan en su propio flujo. */
const NOT_AT_THE_DESK = ['wompi', 'addi', 'wallet', 'cash_on_delivery'];

/** Consulta de los medios con que se recibe dinero de un separado. */
export const LAYAWAY_METHODS_QUERY = { state: PaymentMethodState.ENABLED, limit: 50 };

/** Medios encendidos que sirven para recibir dinero; la misma regla del servidor. */
export function toLayawayMethodChoices(res: unknown): DepositMethodChoice[] {
  const enabled = storePaymentMethodRows(res).filter(
    (row) => row.state === PaymentMethodState.ENABLED,
  );
  return toDepositMethodChoices(enabled).filter((c) => !NOT_AT_THE_DESK.includes(c.type));
}

/** El intento anterior sí se guardó y este trae otros datos: hay que revisarlo primero. */
export function isLayawayAlreadySaved(error: unknown): boolean {
  return (
    (error as { error?: { error_code?: unknown } } | null)?.error?.error_code ===
    'LAY_REQUEST_CHANGED_001'
  );
}
