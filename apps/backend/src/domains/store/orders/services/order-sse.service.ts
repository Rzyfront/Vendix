import { Injectable, Logger } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { REFUND_DISCOUNTED_EVENT } from '../shared/refund-discounted.event';
import { NotificationsSseService } from '../../notifications/notifications-sse.service';
import { SseNotificationPayload } from '../../notifications/interfaces/notification-events.interface';
import {
  PRODUCTION_ORDER_UPDATED_EVENT,
  type ProductionOrderUpdatedPayload,
} from '../../production/production-order-events';

/**
 * Carril B - B3: hub tipado para empujar eventos del dominio `orders` al SSE
 * compartido por tienda (`NotificationsSseService`).
 *
 * El hub es broadcast por `store_id`; el cliente del detalle de orden
 * (`order-detail-sse.service.ts` en frontend) discrimina por
 * `data.order_id`. NO discriminamos en backend porque el subject es
 * compartido con notificaciones y otros consumidores que quieren ver el
 * broadcast.
 *
 * Eventos que esta clase empuja hoy (alineados con los que ya emite
 * `OrdersService` por `EventEmitter2`):
 *   - `order.created`         — tambien lo emite `payments.service.ts:1413`
 *   - `order.items.updated`   — emitido directo por `updateOrderFromEditor`
 *   - `order.status_changed`  — emitido por `notifications-events.listener`
 *   - `order.shipping_assigned` — emitido por `OrdersService:3094`
 *   - `order.payment_updated`   — emitido por `OrderFlowService.confirmPayment`
 *   - `order.production_status_changed` — reenvía `production_order.updated`
 *     (crear, iniciar, completar, cancelar, reiniciar o editar una orden de
 *     producción ligada a una venta) para que el chip del detalle se refresque
 *   - `order.list_updated`      — cambió el saldo (pago, abono o devolución), el despacho o
 *     los productos de la orden (total) sin cambiar su estado: el listado relee
 *     sus filtros «Sin pagar» y «Para enviar», y Mesas sus cuentas ocupadas.
 *     Solo ids y motivo, sin montos. Es un tipo propio y no
 *     `order.payment_updated` porque ese llega al comensal/invitado.
 *
 * Eventos futuros (encargados a otros carriles, no se agregan aquí):
 *   - `order.paid`            — vivirá en `payments.service.ts` (carril lina)
 *   - `data.order_id` dentro del payload de mesa — vivirá en `tables.service.ts`
 *     (carril lina). El SSE actual se diseña para tolerar que NO lleguen.
 */
export type OrderSseKind =
  | 'order.created'
  | 'order.items.updated'
  | 'order.status_changed'
  | 'order.shipping_assigned'
  | 'order.payment_updated'
  | 'order.production_status_changed'
  | 'order.list_updated';

/**
 * QUI-1328 — `orders.dispatch_fulfillment` se recalculó (remisión confirmada,
 * entregada, anulada o facturada). Evento interno: aquí se reenvía al SSE.
 */
export const ORDER_DISPATCH_UPDATED_EVENT = 'order.dispatch_updated';

/**
 * QUI-1328 — se agregaron o quitaron productos de una orden y su total ya está
 * guardado. Evento interno post-commit: aquí se reenvía al SSE.
 */
export const ORDER_ITEMS_CHANGED_EVENT = 'order.items_changed';

/**
 * QUI-1328 — bajó el saldo de una orden por un recaudo de despacho que no emite
 * `payment.received` (ese asiento ya lo cubre la caja). Evento interno
 * post-commit: aquí se reenvía al SSE.
 */
export const ORDER_BALANCE_CHANGED_EVENT = 'order.balance_changed';

/**
 * QUI-1351 — cambió la lista de pagos de una orden (nació uno pendiente, se
 * confirmó o llegó su comprobante). Evento interno post-commit: aquí se reenvía
 * al SSE para que la mesa y el detalle de la orden se actualicen solos.
 */
export const ORDER_PAYMENTS_CHANGED_EVENT = 'order.payments_changed';

/** Lo mínimo que traen los eventos internos que mueven una fila del listado. */
interface OrderListUpdatePayload {
  store_id?: number | null;
  order_id?: number | null;
}

@Injectable()
export class OrderSseService {
  private readonly logger = new Logger(OrderSseService.name);
  // `SseNotificationPayload.id` exige un numero monotónico por proceso.
  // No se persiste ni se coordina con otras fuentes — solo evita colisiones
  // dentro del stream. Empezamos arriba de 0 para distinguir de payloads
  // legacy si los hubiera.
  private seq = 0;

  constructor(private readonly sse: NotificationsSseService) {}

  /**
   * Empuja un evento del dominio `orders` al bus SSE del store.
   * Si nadie esta suscrito, `NotificationsSseService.push` es no-op
   * (no crashea, no acumula). Emitir a un canal vacio es inofensivo.
   */
  pushOrderEvent(
    store_id: number,
    order_id: number,
    kind: OrderSseKind,
    extra: Record<string, unknown> = {},
  ): void {
    if (!store_id || !order_id) {
      // El subject se indexa por store_id; emitir con store_id=0
      // contaminaria un canal ajeno o se perderia. Cortamos antes.
      return;
    }
    const payload: SseNotificationPayload = {
      id: ++this.seq,
      type: kind,
      title: kind,
      body: kind,
      data: { order_id, kind, ...extra },
      created_at: new Date().toISOString(),
    };
    this.sse.push(store_id, payload);
  }

  @OnEvent('payment.received')
  @OnEvent('installment_payment.received')
  @OnEvent('order.paid')
  @OnEvent('refund.completed')
  @OnEvent(REFUND_DISCOUNTED_EVENT)
  @OnEvent('payment.voided')
  @OnEvent(ORDER_BALANCE_CHANGED_EVENT)
  @OnEvent(ORDER_PAYMENTS_CHANGED_EVENT)
  onOrderBalanceChanged(payload: OrderListUpdatePayload): void {
    this.pushListUpdated(payload, 'payment');
  }

  @OnEvent(ORDER_DISPATCH_UPDATED_EVENT)
  onOrderDispatchUpdated(payload: OrderListUpdatePayload): void {
    this.pushListUpdated(payload, 'dispatch');
  }

  @OnEvent(ORDER_ITEMS_CHANGED_EVENT)
  onOrderItemsChanged(payload: OrderListUpdatePayload): void {
    this.pushListUpdated(payload, 'items');
  }

  /** Best-effort: un fallo del bus nunca rompe la operación ya guardada. */
  private pushListUpdated(
    payload: OrderListUpdatePayload | null | undefined,
    reason: 'payment' | 'dispatch' | 'items',
  ): void {
    const storeId = Number(payload?.store_id);
    const orderId = Number(payload?.order_id);
    // Pagos sin orden (reservas, mensualidades) no mueven el listado.
    if (!storeId || !orderId) return;
    try {
      this.pushOrderEvent(storeId, orderId, 'order.list_updated', { reason });
    } catch (error) {
      this.logger.warn(
        `order.list_updated SSE failed for order #${orderId}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  /**
   * Chip de la orden de producción en el detalle de la venta: reenvía el
   * evento interno `production_order.updated` (emitido tras el commit por
   * producción y Planta) al canal de la tienda dueña de la orden de
   * producción, como `order.production_status_changed` con el `order_id` de
   * la venta. Las órdenes de producción sin venta (stock) no se publican aquí.
   * El aislamiento por tienda es el mismo de los demás eventos: el subject se
   * indexa por `store_id` del payload, que viene de la fila (no del request).
   */
  @OnEvent(PRODUCTION_ORDER_UPDATED_EVENT)
  onProductionOrderUpdated(payload: ProductionOrderUpdatedPayload): void {
    if (!payload || payload.order_id == null) return;
    try {
      this.pushOrderEvent(
        payload.store_id,
        payload.order_id,
        'order.production_status_changed',
        { production_order_id: payload.id, status: payload.status },
      );
    } catch (error) {
      // Post-commit y best-effort: un fallo del bus no rompe la operación.
      this.logger.warn(
        `order.production_status_changed SSE failed for production order #${payload.id}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }
}
