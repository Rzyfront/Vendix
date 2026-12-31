import { HttpException } from '@nestjs/common';

/**
 * Marca un error lanzado DESPUÉS de que el dinero ya se cobró, para que la
 * pantalla saque el ticket (`details.payment_applied`). No cambia status,
 * código ni mensaje. Devuelve el mismo error para relanzarlo.
 */
export function markPaymentApplied<T>(error: T): T {
  if (!error || typeof error !== 'object') return error;
  if (error instanceof HttpException) {
    const body = error.getResponse();
    if (body && typeof body === 'object') {
      const { details } = body as { details?: Record<string, unknown> };
      Object.assign(body, { details: { ...details, payment_applied: true } });
      return error;
    }
  }
  // Prisma, Error común o HttpException con body string: la lee AllExceptionsFilter.
  Object.assign(error, { payment_applied: true });
  return error;
}

export function hasPaymentAppliedMark(error: unknown): boolean {
  return (
    !!error &&
    typeof error === 'object' &&
    (error as { payment_applied?: unknown }).payment_applied === true
  );
}
