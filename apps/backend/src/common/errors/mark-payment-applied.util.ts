import { HttpException } from '@nestjs/common';

/**
 * Marca un error lanzado DESPUÉS de que el dinero ya se cobró, para que la
 * pantalla saque el ticket (`details.payment_applied`). No cambia status,
 * código ni mensaje. Devuelve el mismo error para relanzarlo.
 * `orderId`: la orden cobrada, para quien no la conoce por la ruta (el asistente).
 */
export function markPaymentApplied<T>(error: T, orderId?: number | null): T {
  const mark = { payment_applied: true, ...(orderId && { order_id: orderId }) };
  if (!error || typeof error !== 'object') return error;
  if (error instanceof HttpException) {
    const body = error.getResponse();
    if (body && typeof body === 'object') {
      const { details } = body as { details?: Record<string, unknown> };
      Object.assign(body, { details: { ...details, ...mark } });
      return error;
    }
  }
  // Prisma, Error común o HttpException con body string: la lee AllExceptionsFilter.
  Object.assign(error, { payment_applied: true, ...(orderId && { payment_applied_order_id: orderId }) });
  return error;
}

export function hasPaymentAppliedMark(error: unknown): boolean {
  return (
    !!error &&
    typeof error === 'object' &&
    (error as { payment_applied?: unknown }).payment_applied === true
  );
}

/** Lo que la respuesta de un error marcado agrega a `details`. */
export function paymentAppliedDetails(error: unknown): { payment_applied: true; order_id?: number } {
  const orderId = (error as { payment_applied_order_id?: number }).payment_applied_order_id;
  return { payment_applied: true, ...(orderId && { order_id: orderId }) };
}
