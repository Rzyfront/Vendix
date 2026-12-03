import { ParseIntPipe } from '@nestjs/common';
import { ErrorCodes, VendixHttpException } from '../../../common/errors';
import type { ApiKeyPrincipal } from '../../store/integrations/api-keys/api-key-auth.service';

/** The principal `ApiKeyGuard` attached. The store ALWAYS comes from the key. */
export function principalOf(req: { apiKey?: ApiKeyPrincipal }): ApiKeyPrincipal {
  if (!req?.apiKey) throw new VendixHttpException(ErrorCodes.API_KEY_INVALID);
  return req.apiKey;
}

/** Result of sending a just-created document to the DIAN, without internals. */
export interface V1Emission {
  attempted: boolean;
  success: boolean;
  /** Step that failed: `validate` or `send` (null on success). */
  phase: string | null;
  error_code: string | null;
  /** Human message of the failure (DIAN rejection, missing data…). */
  message: string | null;
}

export function toV1Emission(e: Record<string, any> | null | undefined): V1Emission {
  return {
    attempted: !!e?.attempted,
    success: !!e?.success,
    phase: e?.phase ?? null,
    error_code: e?.error_code ?? null,
    message: e?.message ?? null,
  };
}

/** Same reading of an error the store panel shows (code + message). */
export function describeEmissionError(
  error: unknown,
  phase: 'validate' | 'send',
): V1Emission {
  const response =
    error instanceof VendixHttpException ||
    typeof (error as any)?.getResponse === 'function'
      ? ((error as any).getResponse() as Record<string, any>)
      : null;
  const message =
    (typeof response?.message === 'string' && response.message) ||
    (Array.isArray(response?.message) && response.message.join('; ')) ||
    (error as Error)?.message ||
    'No se pudo enviar el documento a la DIAN.';
  return {
    attempted: true,
    success: false,
    phase,
    error_code: response?.error_code ?? null,
    message,
  };
}

/** Fields `/v1` controls itself: they can never come in the body. */
export function rejectReservedFields(
  body: Record<string, unknown>,
  reserved: readonly string[],
): Record<string, string[]> {
  const fields: Record<string, string[]> = {};
  for (const f of reserved) {
    if (body && Object.prototype.hasOwnProperty.call(body, f)) {
      fields[f] = [`${f} no se envía en /v1: lo controla la API.`];
    }
  }
  return fields;
}

/**
 * `:id` of a live key: exactly the 400 `ParseIntPipe` gave before simulated
 * `test_` ids existed (a live key never gets a simulation).
 */
export function parseLiveId(raw: string): Promise<number> {
  return new ParseIntPipe().transform(raw, {
    type: 'param',
    data: 'id',
    metatype: Number,
  });
}
