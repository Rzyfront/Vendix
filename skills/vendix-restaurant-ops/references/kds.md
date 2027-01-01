# KDS: SSE, urgencia, modal, modo físico

## SSE y estados

- Subject `kitchen:{store_id}` (mismo patrón que `notifications:{store_id}`). `KdsSseService` frontend envuelve `EventSource` con backoff 1 s → 30 s, recibe `snapshot` al conectar (últimos `windowMinutes`) y mezcla eventos en un signal.
- Estados ticket/ítem: `pending → in_preparation → ready → delivered` (+ `cancelled`). Eventos `ticket.created|started|ready|delivered|cancelled`, emitidos por el servidor tras commit.
- Plato por plato (QUI-1327): `POST ticket-items/:id/ready` y `/undo-ready`. En un ticket `pending` lo inicia con `startPreparation`; con el último plato vivo llama a `markReady`; desmarcar en un ticket `ready` lo devuelve a `in_preparation` (`ticket.reverted`). Las líneas `is_delivery_only` también cuentan, pero no inician el ticket (`pending → ready`). En un ticket `ready` solo se desmarca desde el detalle, con confirmación. Cancelar el ticket no dispone los insumos de platos ya `delivered`; cancelar desde la orden el último plato sin terminar deja el ticket listo (`emitTicketUpdatedEvent`). Orden de locks: ticket → ítem. Regla de UI: `kds/utils/kds-item-progress.util.ts`.
- Entrega por KDS (QUI-1366): la línea `is_delivery_only` nace `pending`; la estación la marca `ready` (evento `item_ready` del historial) y solo entonces se puede entregar. Con mesa o atención abierta (`order.served_in_place`) la entrega el mesero; sin mesa, o `is_takeaway`, puede cerrarla la estación (es el valor por defecto; ver QUI-1505). `served_in_place` viaja en el ticket: toda vía que cierre la mesa o la atención llama tras el commit a `emitOpenDeliveryTicketsOfOrder`. No toca inventario: se descuenta al cobrar o entregar. Regla de UI: `awaitsStation` y `canStationDeliver`.
- Qué entrega la cocina (QUI-1505): `restaurant.kds_deliverable_types` (`table`, `counter`, `takeaway`, `home_delivery`, `scheduled`; ausente = todo menos mesa). Regla única `kds-deliverable-types.ts`, tres copias byte a byte. Solo decide lo que muestra o dice la cocina (tarjeta, detalle, voz, Vexi); permisos y servidor no cambian. Con mesa o atención abierta, `markDelivered` entrega cada línea por `deliverOrderItem`, el camino del mesero. No es `kds_delivery_mode` (qué productos sin preparación llegan al KDS) ni `auto_delivery` (entregar solo al marcar «Listo»). Historial: `item_delivered.from` y `kitchen_delivered`.
- Productos que no se preparan, dos opciones sin relación (QUI-1518). Pantalla: `restaurant.kds_delivery_mode` + `products.kds_delivery`, en Virtual e Híbrida; crea filas `is_delivery_only`. Papel: `restaurant.paper_delivery_mode` + `products.paper_delivery`, en Física e Híbrida; no crea filas, queda en `kitchen_fired.payload.paper_items` (`kitchen-paper.util.ts`). Las dos nacen en `off`. En Híbrida la comanda nunca lista filas `is_delivery_only`: sale solo lo elegido para el papel, en la comanda de su estación o, si no imprime, en otra que sí.
- Estaciones: módulo `apps/backend/src/domains/store/kds/`; cascada `skip_kds` → `products.kds_id` → KDS por defecto de la tienda.
- Board: `apps/frontend/src/app/private/modules/store/restaurant-ops/kds/` (4 columnas; reusar `app-sticky-header`, `app-stats`, `app-card`, `app-button`, `app-badge`, `app-icon`, `app-toast`, `app-spinner`).

## Urgencia de tarjeta

`preparation_time_minutes` (producto o variante, vía `KITCHEN_TICKET_INCLUDE`). Se usa el MENOR del ticket; faltante/0/negativo = 10 min.
- Warning: `elapsed >= prep * 60 s`. Danger: `elapsed >= (prep + 5) * 60 s`. Solo en `pending`/`in_preparation`: el conteo se detiene en `ready`.
- Clase legacy `--urgent` = alias de `--warning`; no borrar sin auditar.
- Un solo reloj para todo el board: `KdsClockService` (hora del servidor). Lo lee `app-kds-elapsed`; la tarjeta solo minutos y solo mientras se cocina. No volver a pasar `now` como input: rehace todas las tarjetas cada segundo.

## Tiempos y memoria del tablero (QUI-1329)

- Preparación = `fired_at → ready_at`; entrega = `ready_at → delivered_at`; cancelado = `fired_at → cancelled_at`. Los escribe SOLO el servidor: todo cambio de `kitchen_tickets.status` pasa por `kitchenTicketStatusTimes` / `kitchenTicketRevertTimes` (`kitchen-ticket-times.util.ts`). Sin dato → «—»; nunca derivar de `updated_at`.
- `closedLimit` (stream y snapshot, opcional): el servidor manda todos los activos, los N cerrados más recientes por estación y estado, y `closed` = índice liviano de todos los cerrados del día. Sin el parámetro (móvil, versiones viejas) sigue llegando el día completo.
- `KdsSseService.tickets` nunca suelta `pending`/`in_preparation`/`ready` (`pruneClosed`). Contadores y «Ver más» salen de `closed`; el contenido, de `GET kitchen-fire/tickets/lookup?ids=` (máx. 50).
- `app-kds-ticket-list` monta solo las tarjetas a la vista y conserva la posición. La voz y la impresión leen `tickets()`, no el DOM.
- Pintura: sin `opacity` en columnas, sin `backdrop-blur` ni transiciones en tarjetas (capas enormes en tablets con poca memoria).

## Modal de detalle (`kds/components/kds-ticket-detail-modal/`)

Cabecera de orden, ítems (cantidad, nombre, notas, prep), receta activa por `RecipesService.getByProduct` cacheada por `product_id` en un `Map`; 403/404 → "Receta no disponible" (nunca bloquear ni tocar permisos). Acciones Start/Ready/Deliver/Cancel re-emiten al padre (SSE es la fuente de verdad). El modal se deriva de `tickets()` por id (vivo); footer con `$event.stopPropagation()`.

## Estado de cocina en el detalle de orden

`GET /api/store/orders/:id` incluye `kitchen_ticket_items` (desc por id) por `order_item`. Badge "Cocina: <estado>": pending→neutral, in_preparation→warning, ready→success, delivered→info, cancelled→error. `kitchenStateFor(item)` prefiere fila no terminal sobre la terminal más reciente.

## Modo físico vs virtual (`store_settings.settings.restaurant.kitchen_mode`)

`'virtual' | 'physical'`, excluyentes. Faltante/null/basura → `'virtual'` vía `normalizeKitchenMode` / `resolveKitchenMode` (`kitchen-fire/kitchen-mode.util.ts`), único lector backend. Nunca leer ad hoc ni defaultear a physical.

Físico (comandas en papel):
- Mismos tickets, estaciones e inventario/COGS en fire. Tickets e ítems nacen `in_preparation` (`fireOrderItemsInTx`, `resendOrderItems`); entrega permitida desde cualquier estado no terminal (`canDeliverItem`; `deliverOrderItem` / `syncKitchenOnOrderItemDelivered` saltan `ready`; `markDelivered` acepta `pending`); `auto_fire` efectivo del QR = `false` (`getQrSettings`) porque "el dispositivo que dispara imprime".
- Las compuertas de cierre (`hasPendingKitchenItems`, `kitchenHandoffBlocker`, auto-finish) NO se relajan: se cumplen marcando entregado.
- Frontend: `KitchenTicketPrintService` (`restaurant-ops/kds/services/`, `isPhysicalKitchen`) es el único lector. `printAfterFire(kitchen_ticket_ids)` tras cada fire (POS, checkout shell, mesa, detalle, reenvío): no-op en virtual, dedupe 30 s, respeta `is_active`/`auto_print` del formato `kitchen_ticket`. `printTickets` = "Imprimir comanda". Detalle: "Entregar todo" secuencial por `deliverOrderItem`. Ítem de menú "Comandas" (`restaurant_ops_kds`) oculto por `MenuFilterService.hiddenBySettings`.
- Una estación y una hoja por ronda:
  1. Fire/resend envían todo al KDS por defecto e ignoran `products.kds_id` (se conserva) → un `kitchen_tickets` por ronda.
  2. `print-formats/providers/kitchen-ticket.provider.ts`: con cualquier ticket id de la orden, una hoja con todos los `kitchen_ticket_items` no entregados/cancelados: orden #, comanda #, servicio (Domicilio / Mesa X / Para llevar), mesa, cliente, mesero; por ítem `packaging_label` (ENVÍO / PARA LLEVAR), exclusiones ("SIN x"), nota; nota de la orden; sin `kds_name`. `print-layout-composer.service.ts` habilita estas líneas solo si `document.is_kitchen_ticket === true` (plantillas guardadas no se migran).
  3. `kitchen-ticket-print.service.ts` colapsa ids a uno: un evento = una impresión.
  4. Formulario de producto: selector "Estación de preparación" oculto y payload sin `kds_id`.
  5. **Regla duplicada:** etiquetas de empaque/servicio en frontend (`kds-ticket-card.component.ts` `itemDeliveryBadge`) Y en el provider backend. Cambiar ambos.
- `window.print()` (un diálogo por comanda); impresión silenciosa con Chrome `--kiosk-printing`.
