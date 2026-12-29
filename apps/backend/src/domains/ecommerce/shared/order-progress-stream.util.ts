import type { MessageEvent } from '@nestjs/common';
import { EMPTY, Observable, from, of } from 'rxjs';
import { catchError, debounceTime, filter, switchMap } from 'rxjs/operators';
import {
  RequestContext,
  RequestContextService,
} from '@common/context/request-context.service';
import type { StorePrismaService } from '../../../prisma/services/store-prisma.service';
import {
  CUSTOMER_ORDER_PROGRESS_SELECT,
  CustomerOrderProgress,
  customerOrderProgress,
} from '../../store/orders/utils/customer-order-progress.util';

/** Junta los avisos casi simultáneos de un mismo gesto del negocio. */
export const PROGRESS_DEBOUNCE_MS = 250;

/** Avisos de la orden que pueden mover el avance (o lo que muestra la página). */
const ORDER_EVENTS = new Set([
  'order.status_changed',
  'order.shipping_assigned',
  'order.payment_updated',
  'order.items.updated',
  'order.list_updated',
]);

export interface OrderProgressPayload {
  state: string;
  progress: CustomerOrderProgress;
}

/** ¿El aviso interno de la tienda es de ESTA orden? Todo lo demás se niega. */
export function isEventOfOrder(
  event: Record<string, unknown>,
  orderId: number,
): boolean {
  const type = typeof event?.type === 'string' ? event.type : '';
  if (type.startsWith('ticket.')) {
    return (event.ticket as { order_id?: number } | undefined)?.order_id === orderId;
  }
  if (!ORDER_EVENTS.has(type)) return false;
  return (event.data as { order_id?: number } | undefined)?.order_id === orderId;
}

/**
 * Estado y avance actuales de la orden. `customerId` restringe a su dueño; si
 * la orden no existe, es de otra tienda o de otra persona, devuelve `null`.
 */
export async function loadOrderProgress(
  prisma: StorePrismaService,
  scope: { orderId: number; storeId: number; customerId?: number },
): Promise<OrderProgressPayload | null> {
  const order = await prisma.orders.findFirst({
    where: {
      id: scope.orderId,
      store_id: scope.storeId,
      ...(scope.customerId != null ? { customer_id: scope.customerId } : {}),
    },
    select: CUSTOMER_ORDER_PROGRESS_SELECT,
  });
  if (!order) return null;
  return {
    state: order.state,
    progress: customerOrderProgress(order, order.stores?.industries),
  };
}

/**
 * Convierte los avisos internos de la tienda en `order.progress`: solo dice el
 * estado y el avance de esta orden, releídos de la base. El aviso original
 * nunca sale. El contexto se vuelve a montar porque el evento llega fuera del
 * request (ver la nota de ALS del stream del invitado).
 */
export function orderProgressEvents(
  events$: Observable<Record<string, unknown>>,
  orderId: number,
  context: RequestContext,
  load: () => Promise<OrderProgressPayload | null>,
): Observable<MessageEvent> {
  return events$.pipe(
    filter((event) => isEventOfOrder(event, orderId)),
    debounceTime(PROGRESS_DEBOUNCE_MS),
    switchMap(() =>
      // Un fallo de lectura no corta la conexión: la siguiente señal corrige.
      from(RequestContextService.runIsolated(context, load)).pipe(
        catchError(() => of(null)),
      ),
    ),
    switchMap((payload) =>
      payload
        ? of({
            data: JSON.stringify({
              type: 'order.progress',
              state: payload.state,
              progress: payload.progress,
              ts: Date.now(),
            }),
          } as MessageEvent)
        : EMPTY,
    ),
  );
}
