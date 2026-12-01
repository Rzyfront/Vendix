import { translateCustomerError } from '../../customers/utils/customer-error.translator';
import {
  CustomerNameLike,
  customerDisplayName,
} from '../../../../../shared/utils/customer-display-name.util';

/** Form control (POS quick-create) that the backend reports as duplicated. */
export type DuplicateCustomerField = 'email' | 'documentNumber';

export interface CustomerSaveError {
  /** Message ready for a toast; never empty. */
  message: string;
  /** Control to flag with the `duplicate` error, when the 409 names one. */
  duplicateField: DuplicateCustomerField | null;
  /** Display name of the existing customer, informational only. */
  existingCustomerName: string | null;
  /** Id of the existing customer the 409 points to (positive integer). */
  existingCustomerId: number | null;
  /** Raw public snapshot from the 409, only when its `id` matches. */
  existingCustomer: Record<string, unknown> | null;
}

export const CUSTOMER_SAVE_FALLBACK_MESSAGE =
  'No se pudo crear el cliente. Revisa los datos e intenta de nuevo.';

interface ApiErrorBody {
  error_code?: unknown;
  code?: unknown;
  message?: unknown;
  details?: unknown;
  error?: { code?: unknown; message?: unknown; details?: unknown };
}

function asPositiveInt(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value > 0
    ? value
    : null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object'
    ? (value as Record<string, unknown>)
    : null;
}

/**
 * Resolves what the POS must show when creating or updating a customer fails.
 *
 * A 409 `SYS_CONFLICT_001` keeps the backend `message` verbatim (the shared
 * translator maps every conflict to the document copy, even when the clash is
 * the email) and, when `details.kind` is `email` or `document`, names the form
 * control to flag. Any other failure goes through `translateCustomerError`.
 */
export function resolveCustomerSaveError(
  err: unknown,
  fallback: string = CUSTOMER_SAVE_FALLBACK_MESSAGE,
): CustomerSaveError {
  const e = asRecord(err);
  const body = asRecord(e?.['error']) as ApiErrorBody | null;
  const status = typeof e?.['status'] === 'number' ? e['status'] : undefined;
  const code = body?.error_code ?? body?.code ?? body?.error?.code;
  const apiMessage = body?.message ?? body?.error?.message;
  const details = asRecord(body?.details ?? body?.error?.details);

  if (status === 409 && code === 'SYS_CONFLICT_001') {
    const kind = details?.['kind'];
    const duplicateField: DuplicateCustomerField | null =
      kind === 'email' ? 'email' : kind === 'document' ? 'documentNumber' : null;
    const existing = asRecord(details?.['existing_customer']);
    const existingName = existing
      ? customerDisplayName(existing as CustomerNameLike, '')
      : '';
    const existingCustomerId =
      asPositiveInt(details?.['existing_customer_id']) ??
      asPositiveInt(existing?.['id']);
    const existingCustomer =
      existing && existingCustomerId !== null && existing['id'] === existingCustomerId
        ? existing
        : null;
    const message =
      typeof apiMessage === 'string' && apiMessage.trim()
        ? apiMessage.trim()
        : translateCustomerError(err, fallback);
    return {
      message,
      duplicateField,
      existingCustomerName: existingName || null,
      existingCustomerId,
      existingCustomer,
    };
  }

  // The translator already falls back to a human backend `message`.
  return {
    message: translateCustomerError(err, fallback),
    duplicateField: null,
    existingCustomerName: null,
    existingCustomerId: null,
    existingCustomer: null,
  };
}
