import { HttpException } from '@nestjs/common';

/**
 * Marca un error lanzado DESPUÉS de que el dinero ya se cobró, para que la
 * pantalla saque el ticket (`details.payment_applied`). No cambia status,
 * código ni mensaje. Devuelve el mismo error para relanzarlo.
 * `orderId`: la orden cobrada, para quien no la conoce por la ruta (el asistente).
 * `shippedNow`: la misma petición alcanzó a despacharla; falta su tiquete de despacho.
 */
export function markPaymentApplied<T>(error: T, orderId?: number | null, shippedNow = false): T {
  const mark = {
    payment_applied: true,
    ...(orderId && { order_id: orderId }),
    ...(shippedNow && { shipped_now: true }),
  };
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
  Object.assign(error, {
    payment_applied: true,
    ...(orderId && { payment_applied_order_id: orderId }),
    ...(shippedNow && { payment_applied_shipped_now: true }),
  });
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
export function paymentAppliedDetails(
  error: unknown,
): { payment_applied: true; order_id?: number; shipped_now?: true } {
  const { payment_applied_order_id: orderId, payment_applied_shipped_now: shippedNow } = error as {
    payment_applied_order_id?: number;
    payment_applied_shipped_now?: boolean;
  };
  return {
    payment_applied: true,
    ...(orderId && { order_id: orderId }),
    ...(shippedNow && { shipped_now: true as const }),
  };
}
