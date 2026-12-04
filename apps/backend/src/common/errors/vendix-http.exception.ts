import { HttpException } from '@nestjs/common';
import { ErrorCodeEntry } from './error-codes';

/**
 * Public, client-safe metadata attached to a `VendixHttpException`.
 * Surfaced to API consumers under the `details` key — never include secrets,
 * stack traces, or internal IDs that aren't meant to be public.
 *
 * Use `devDetails` (server-side log only) for sensitive debugging info.
 */
export type VendixHttpExceptionDetails = Record<string, unknown>;

export class VendixHttpException extends HttpException {
  public readonly errorCode: string;

  constructor(
    entry: ErrorCodeEntry,
    detail?: string,
    details?: VendixHttpExceptionDetails,
  ) {
    // FQ2 (RQ2.1): `suggested_action`/`field` de la entrada se fusionan en
    // `details` sin pisar lo que pase el llamador.
    const entryDetails: VendixHttpExceptionDetails = {
      ...(entry.suggested_action && { suggested_action: entry.suggested_action }),
      ...(entry.field && { field: entry.field }),
    };
    const merged =
      Object.keys(entryDetails).length > 0
        ? { ...entryDetails, ...(details ?? {}) }
        : details;
    super(
      {
        error_code: entry.code,
        message: detail || entry.devMessage,
        ...(merged && { details: merged }),
      },
      entry.httpStatus,
    );
    this.errorCode = entry.code;
  }
}
