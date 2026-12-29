import type { order_channel_enum } from '@prisma/client';

export interface OrderCreatedEvent {
  store_id: number;
  order_id: number;
  order_number: string;
  customer_name?: string;
  grand_total: number;
  currency: string;
  /** Sales channel of the order (QUI-1196: picks the «Nueva orden» flow of that channel). */
  channel?: order_channel_enum | null;
  /** La creó Vexi, aunque su canal guardado sea el de mostrador. */
  created_by_agent?: boolean;
}

export interface OrderStatusChangedEvent {
  store_id: number;
  order_id: number;
  order_number: string;
  old_state: string;
  new_state: string;
  /**
   * T9 — paso 3: marca el origen del cambio. Solo `kitchen_bridge`
   * (puente KDS → orden desde `markKitchenOrderDelivered`) se silencia
   * en el listener — entregado no es una alerta para el operador. Si
   * el campo falta, se asume un cambio normal y se notifica igual que
   * antes. Mantener opcional preserva TODOS los emisores existentes
   * sin tocar su código.
   */
  source?: 'kitchen_bridge' | string;
  /**
   * QUI-1458: la entregó «Entregas automáticas», no una persona. `ready` =
   * cocina dio «Listo»; `sent` = se envió a cocina; `added` = se agregó o cobró.
   */
  auto_delivery?: 'added' | 'sent' | 'ready';
}

export interface PaymentReceivedEvent {
  store_id: number;
  order_id: number;
  order_number: string;
  amount: number;
  /** What really entered, when `amount` only carries the part that is booked. */
  received_amount?: number;
  currency: string;
  payment_method: string;
  /** `dispatch_route`: collected on a delivery route stop. */
  source_type?: string;
  payment_id?: number | null;
  /** Sent again after a restart: the notice may be out already. */
  replayed?: boolean;
  /** Confirmed from Pagos: it was already checked against the bank (QUI-1488). */
  bank_verified?: boolean;
}

export interface NewCustomerEvent {
  store_id: number;
  customer_id: number;
  first_name: string;
  last_name: string;
  email: string;
}

export interface LowStockEvent {
  store_id: number;
  product_id: number;
  product_name: string;
  quantity: number;
  threshold: number;
}

/** Sound the browser plays for a notice (QUI-1196, S6.3). */
export interface SseNotificationSound {
  /** `notification_sounds.id` of the flow; `null` = the flow is silent. */
  id: string | null;
}

export interface SseNotificationPayload {
  id: number;
  type: string;
  title: string;
  body: string;
  data?: any;
  created_at: string;
  /**
   * Effective sound of the notice flow. Live event only (never stored in the
   * bell row). Absent in events of other emitters: the browser then plays the
   * store default sound, as before.
   */
  sound?: SseNotificationSound;
  /**
   * QUI-1196: operational state for the tables floor plan (waiter call,
   * table payment) sent when the notice flow does not reach the store bell
   * (flow off, bell off or chosen recipients). Never a bell notice.
   */
  floor_signal?: true;
}
