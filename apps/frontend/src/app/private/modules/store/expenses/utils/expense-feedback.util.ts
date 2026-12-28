import {
  isPresentableApiMessage,
  parseApiError,
} from '../../../../../core/utils/parse-api-error';
import type { ToastService } from '../../../../../shared/components/toast/toast.service';
import type { Expense } from '../interfaces/expense.interface';

export type ExpenseTargetState = 'pending' | 'approved' | 'paid';

/** Tiempo para leer el aviso completo de un gasto guardado. */
export const EXPENSE_SAVED_TOAST_MS = 5000;

/**
 * Motivo por el que no se guardó (o no avanzó) un gasto, para mostrar en
 * pantalla. `parseApiError` no lee `details.validationErrors`; aquí sí, porque
 * los mensajes del DTO de gastos están escritos para la persona.
 */
export function describeExpenseError(error: unknown): string {
  const { details, userMessage } = parseApiError(error);
  const raw: unknown = details?.validationErrors;
  if (!Array.isArray(raw)) return userMessage;

  const messages = raw
    .filter((m): m is string => typeof m === 'string')
    .map((m) => {
      // Los errores de un ítem llegan como «items.0.quantity: mensaje».
      const item = /^items\.(\d+)\.\w+: (.+)$/.exec(m);
      return item
        ? { prefix: `Ítem ${Number(item[1]) + 1}: `, text: item[2] }
        : { prefix: '', text: m };
    })
    .filter(({ text }) => isPresentableApiMessage(text))
    .map(({ prefix, text }) => prefix + text);

  return messages.length ? [...new Set(messages)].join(' ') : userMessage;
}

/** El asiento del gasto quedó pendiente (mes cerrado). `true` si hubo aviso. */
export function warnPendingEntry(
  toast: Pick<ToastService, 'warning'>,
  expense: Pick<Expense, 'accounting_warnings'> | undefined,
): boolean {
  const warnings = expense?.accounting_warnings ?? [];
  for (const warning of warnings) {
    toast.warning(warning, 'Revisa la contabilidad', 12000);
  }
  return warnings.length > 0;
}

/** No se paga: ya pagado no se podría cancelar, que es una de las salidas del aviso. */
export const EXPENSE_NOT_PAID_PENDING_ENTRY =
  'Gasto registrado y aprobado. No se marcó como pagado porque su mes está cerrado en Contabilidad.';

/** Aviso único cuando el gasto se guardó pero no quedó aprobado. */
export function expenseNotApprovedMessage(error: unknown): string {
  return parseApiError(error).errorCode === 'WORKFLOW_APPROVAL_PENDING'
    ? 'Gasto registrado. Quedó pendiente de su solicitud de aprobación.'
    : 'Gasto registrado, pero no se pudo aprobar: ' + describeExpenseError(error);
}

/** Aviso de éxito: dice en qué estado quedó el gasto y si ya suma. */
export function expenseSavedMessage(state: ExpenseTargetState): string {
  switch (state) {
    case 'paid':
      return 'Gasto registrado, aprobado y pagado';
    case 'approved':
      return 'Gasto registrado y aprobado';
    default:
      return 'Gasto registrado. Quedó pendiente: se sumará en «Total Gastos» cuando se apruebe.';
  }
}
