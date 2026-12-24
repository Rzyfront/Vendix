import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { toolFailure } from '../tool-error-guide';

/**
 * Write-tool helpers shared by `writes.tools.ts` and the CRM family
 * (QUI-1042). Kept in a dependency-light module on purpose: importing them
 * from `writes.tools.ts` would drag the products/orders/inventory service
 * graph into every consumer (and into its specs).
 */

/**
 * Valida un DTO ya construido como lo haría el `ValidationPipe` global del
 * HTTP (`whitelist` + `forbidNonWhitelisted`): las tools llaman a los
 * servicios directo, sin pasar por el pipe, así que sin esto un payload
 * inválido llegaba hasta Prisma y volvía como un error opaco post-aprobación.
 * Devuelve la instancia transformada —la misma que recibiría el servicio por
 * HTTP— o el mensaje en español para el `{error, next_step}`.
 */
export function toValidatedDto<T extends object>(
  DtoClass: new () => T,
  plain: Record<string, unknown>,
): { ok: true; dto: T } | { ok: false; message: string } {
  const dto = plainToInstance(DtoClass, plain, {
    enableImplicitConversion: true,
  });
  const errors = validateSync(dto, {
    whitelist: true,
    forbidNonWhitelisted: true,
  });
  if (!errors.length) return { ok: true, dto };
  const details = errors
    .flatMap((entry) => Object.values(entry.constraints ?? {}))
    .join('; ');
  return {
    ok: false,
    message: `Los datos no pasaron la validación: ${details || 'revisa los campos enviados'}.`,
  };
}

/** Spanish text and code of a domain exception, from the shared error guide. */
export { describeToolError as describeError } from '../tool-error-guide';

/**
 * Same rule as the charge itself (`assertSessionForSales`), read before the
 * card: a store that asks for an open register gets the question about opening
 * it instead of an approval that is going to be refused. A failure to read it
 * blocks nothing; the charge checks it again.
 */
export async function findCashSessionBlock(
  sessions: { assertSessionForSales(userId?: number): Promise<void> },
  userId?: number,
): Promise<{ message: string; errorCode: string } | null> {
  try {
    await sessions.assertSessionForSales(userId);
    return null;
  } catch (error) {
    const failure = toolFailure(error, 'cash-register');
    return failure.error_code
      ? { message: failure.error, errorCode: failure.error_code }
      : null;
  }
}

export function toPositiveInt(value: unknown): number | null {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) return null;
  return parsed;
}

/** Texto limpio o `undefined`. Nunca cadena vacía: eso confunde a los DTOs. */
export function cleanString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length ? trimmed : undefined;
}
