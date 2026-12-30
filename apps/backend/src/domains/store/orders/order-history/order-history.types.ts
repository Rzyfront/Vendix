import type { Prisma, order_state_enum } from '@prisma/client';

/**
 * Plan order-truth-and-invoice-tz — Objetivo 5/6.
 *
 * Unión cerrada: `OrderHistoryService.record` solo acepta uno de estos tipos.
 * Un valor fuera de esta unión NO COMPILA — es la garantía de que
 * `order_events.event_type` nunca se puebla con un string libre inventado en
 * el sitio de la llamada.
 */
export type OrderEventType =
  | 'state_changed'
  | 'payment_registered'
  | 'payment_cancelled'
  /** QUI-1197: comprobante de un pago manual rechazado desde el módulo Pagos.
   * El pago sigue `pending` y la orden en `pending_payment`. `paymentId` +
   * `amount`; payload: `reason`. */
  | 'payment_rejected'
  /** QUI-1197: la tienda adjuntó el primer comprobante de un pago (detalle de
   * la orden o módulo Pagos). `paymentId`; payload: `content_type`,
   * `size_bytes`, `sha256`, `file_name`. */
  | 'payment_receipt_uploaded'
  /** QUI-1197: la tienda reemplazó el comprobante de un pago. El archivo
   * anterior NO se borra: su llave queda en el payload. Payload: lo de
   * `payment_receipt_uploaded` + `previous_receipt_key`, `previous_uploaded_at`. */
  | 'payment_receipt_replaced'
  /** QUI-1519: se corrigió un aviso de pago antes de que caja lo registrara. `paymentId`
   * + `amount` (el nuevo). Payload: `from_amount`, `from_method`, `to_method`. */
  | 'payment_report_corrected'
  | 'refund_created'
  | 'refund_resolved'
  /** QUI-1397: una devolución de dinero sin producto quedó como descuento. `amount` =
   * lo que bajó el total. Payload: `refund_id`, `reason`, `later` (se marcó después). */
  | 'refund_discounted'
  /** QUI-1402: en una devolución la persona decidió algo distinto a devolver las
   * unidades completas en dinero. Payload: `reason`, `refund_id`, `lines`
   * (`decision_id`, `product_name`, `quantity`, `decision`, `inventory_action`,
   * `replacement_status`). */
  | 'return_decided'
  /** QUI-1402: se entregó (o ya no se entregará) una reposición pendiente. Payload:
   * `decision_id`, `product_name`, `quantity`. */
  | 'replacement_delivered'
  | 'replacement_cancelled'
  /** Saldo de la orden reducido sin pago (QUI-1127: entrega parcial en ruta
   * recaudando solo lo entregado). `amount` = valor descontado. Payload:
   * `reason`, `from_remaining_balance`, `to_remaining_balance`,
   * `dispatch_note_id`, `return_dispatch_note_id`, `route_id`, `stop_id`. */
  | 'balance_adjusted'
  /** Venta a crédito: se canceló un producto y su valor dejó de deberse. `amount` =
   * lo que bajó la deuda. Payload: `order_item_ids`, `from_remaining_balance`,
   * `to_remaining_balance` y lo que sale de la contabilidad (`sale_amount`,
   * `tip_amount`, `tax_amount`, `tax_breakdown`; `closes_sale`: la orden quedó en
   * cero y sale todo lo que quede de la venta). No es una condonación: el
   * total de la orden ya bajó, así que no se resta de él. */
  | 'credit_debt_reduced'
  | 'customer_changed'
  /** QUI-1284: corrección del vendedor de la orden. Payload: `from_user_id`,
   * `from_label`, `to_user_id`, `to_label` (nombres congelados). */
  | 'seller_changed'
  /** QUI-1366: la barra (u otra estación) despachó un producto que se entrega por
   * KDS; desde aquí lo puede entregar el mesero (`item_delivered`). Payload:
   * `ticket_id`, `kds_id`, `station_name`, `product_name`. */
  | 'item_ready'
  /** Payload opcional `automatic: true` (QUI-1458): se entregó solo, por la
   * opción «Entregas automáticas»; el actor es quien lo agregó o le dio «Listo».
   * `from` (QUI-1505): desde dónde (`order` | `table` | `station` | `kitchen`);
   * con `kitchen`, `station_name` es la pantalla. */
  | 'item_delivered'
  /** QUI-1505: cocina entregó platos sin mesa abierta. Va aparte de
   * `item_delivered` porque el aviso al cliente distingue «salió de cocina» de
   * «lo entregó una persona». Payload: `ticket_id`, `order_item_ids`,
   * `station_name`. */
  | 'kitchen_delivered'
  /** QUI-1458: la entrega automática no se pudo hacer (p. ej. sin existencias) y
   * la línea quedó pendiente. Payload: `product_name`, `reason`. */
  | 'item_auto_delivery_failed'
  /** QUI-1458: todavía no se entrega solo y espera algo. Payload: `product_name`,
   * `waits_for`: `confirmation` (lo pidió el comensal por QR: que se envíe o se
   * cobre) | `sent` (que se envíe el pedido) | `payment` (que se cobre). */
  | 'item_awaiting_confirmation'
  | 'item_cancelled'
  | 'item_delivery_reverted'
  /** QUI-1378: alguien aclaró, desde el cierre de caja, qué se hizo con un
   * producto entregado y cancelado. Solo deja la explicación: no mueve stock ni
   * cambia la cancelación. Payload: `row_key`, `product_name`, `quantity`,
   * `outcome` (`returned` | `lost` | `other`), `note`, `cash_session_id`. */
  | 'item_outcome_explained'
  | 'shipping_assigned'
  /** pos-envio-flujo: precio de envío puesto a mano (cobro POS o editor de
   * órdenes). `amount` = bruto cobrado por envío. Payload
   * (`ShippingOverridePayload`): `origin`, `reason` (`cashier_override` |
   * `quote_unavailable` | `cost_mismatch`), `calculated_cost` (servidor; null sin cotización),
   * `calculated_available`, `manual_input`, `charged_cost`, `previous_cost`,
   * `shipping_method_id`, `shipping_rate_id`. */
  | 'shipping_price_overridden'
  | 'invoice_issued'
  /** Platos enviados a cocina (fire o resend). Payload: `ticket_ids`,
   * `order_item_ids`, `kds_ids`, y `resend: true` (+ `reason`) en reenvíos. */
  | 'kitchen_fired'
  /** QUI-1512: cambió la nota o «Para llevar» de algo que ya salió en la comanda
   * física, y sale su hoja de corrección. Payload (`KitchenDetailChanges`):
   * `lines` (`order_item_id`, `note`, `takeaway`) y `order_note`, con
   * `before`/`after`: de aquí lee la hoja el antes y el ahora. */
  | 'kitchen_corrected'
  /** Reservas del pedido liberadas por un camino automático (job de planes
   * abandonados o cancelación automática del pedido por pago fallido).
   * Payload: `booking_ids`, `reason`. Solo esas vuelven con un pago tardío
   * («El pago gana siempre», #1512). */
  | 'bookings_auto_released'
  /** Escrito SOLO por el trigger de base `orders_order_created_event` en el
   * INSERT de la orden (misma transacción). Payload: `channel`,
   * `order_number`, `customer_id`, `initial_grand_total`. */
  | 'order_created'
  /** Cambio por el carril manual/forzado (`forceOrderState`). Acompaña al
   * `state_changed` que escribe el método canónico. Payload: `forced`
   * (true = saltó la máquina de estados), `reason`, `origin`. */
  | 'state_forced'
  /** Ediciones de campos de la orden. Payload: `origin`, `changes`
   * (`OrderFieldChange[]`). */
  | 'order_updated'
  /** Ítem agregado / quitado / modificado por una edición. Payload:
   * `origin`, `product_name`, valores del ítem y, en `item_updated`,
   * `changes` (`OrderFieldChange[]`). */
  | 'item_added'
  | 'item_removed'
  | 'item_updated'
  /** QUI-1357: precio de un ítem cambiado a mano en la venta. `amount` =
   * precio unitario cobrado. Payload: `origin`, `product_id`,
   * `product_variant_id`, `product_name`, `quantity`, `previous_price` (null si
   * no se guardó), `charged_price`, `reason`. Interno: nunca va al cliente. */
  | 'item_price_overridden'
  /** Pedido programado: la orden tomó un cupo de la agenda de cumplimiento
   * (`ScheduledOrdersService.createForOrder`), en la misma transacción.
   * Actor = quien lo programó (cliente en la tienda en línea o usuario del
   * panel/POS). Payload: `channel: 'scheduled'`, `scheduled_start`,
   * `scheduled_end`, `fulfillment_type`. */
  | 'order_scheduled'
  /** QUI-1311: una orden vaciada que ya tuvo dinero siguió en otra. Payload:
   * `to_order_id`/`to_order_number` en la anterior, `from_*` en la nueva. */
  | 'order_continued'
  /** QUI-1312: orden creada desde mensajes de una conversación. Payload:
   * `channel`, `conversation_id`, `message_ids`, `client_request_id`,
   * `agreed_payments` (forma de pago dicha por el cliente; NO es un pago). */
  | 'order_created_from_chat';

/** Un campo que cambió: valor anterior y nuevo, ya normalizados a JSON. */
export interface OrderFieldChange {
  field: string;
  from: string | number | boolean | null;
  to: string | number | boolean | null;
  /** Nombre legible de `from`/`to` cuando el campo es una referencia (#id):
   * dirección, método de envío, mesero, repartidor, variante. Congelado al
   * momento del cambio. */
  from_label?: string | null;
  to_label?: string | null;
}

/**
 * Pantalla/endpoint que originó una edición auditada. Se guarda en
 * `payload.origin` para responder "desde dónde" sin consultar logs.
 */
export type OrderAuditOrigin =
  | 'order_update'
  | 'order_items_update'
  | 'order_editor'
  | 'order_item_changes'
  | 'order_notes'
  | 'force_state'
  | 'payment_cancelled';

/**
 * Origen del cambio. Determina `actor_source` cuando el llamador no puede
 * resolver un actor humano desde `RequestContextService` (webhooks, jobs,
 * listeners de cocina/despacho, o el propio sistema).
 */
export type OrderEventSource = 'http' | 'webhook' | 'job' | 'listener' | 'system';

/** QUI-1505 — pantalla desde la que se entregó un ítem (`item_delivered.payload.from`). */
export type ItemDeliveryOrigin = 'order' | 'table' | 'station' | 'kitchen';

/**
 * Entrada de `OrderHistoryService.record`. `storeId` es SIEMPRE explícito —
 * nunca se infiere del contexto de request — porque `tx` (el cliente de
 * transacción) es, en el patrón actual de Vendix
 * (`BasePrismaService.$transaction` delega al `baseClient` sin scope), un
 * PrismaClient SIN scope de tienda: si `record` confiara en el contexto para
 * el `store_id`, una transacción cruzada (job, webhook) podría escribir un
 * evento sin tienda o con la tienda equivocada.
 */
/**
 * Quién hizo el cambio, congelado en `order_events.actor_type` junto al
 * nombre en `actor_label` (inmutables por los triggers append-only):
 * `user` = usuario interno del panel/POS, `customer` = cliente (tienda en
 * línea, WhatsApp), `system` = ninguna persona (webhook, job, listener).
 */
export type OrderActorType = 'user' | 'customer' | 'system';

export interface RecordOrderEventInput {
  orderId: number;
  storeId: number;
  organizationId?: number | null;
  type: OrderEventType;
  fromState?: order_state_enum | null;
  toState?: order_state_enum | null;
  source?: OrderEventSource;
  actorUserId?: number | null;
  /** QUI-1357: no quedó guardado quién hizo el cambio. Con `true` y sin
   * `actorUserId` el evento va sin persona, en vez de la de la sesión. */
  actorUnknown?: boolean;
  /** Nombre del actor cuando no es un usuario (p. ej. cliente invitado con
   * alias). Con `actorUserId`, el nombre se resuelve del usuario. */
  actorLabel?: string | null;
  actorType?: OrderActorType;
  paymentId?: number | null;
  orderItemId?: number | null;
  amount?: number | string | null;
  payload?: Prisma.InputJsonObject | null;
}
