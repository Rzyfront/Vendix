# Flujos: liquidación, cierre, tracking, UI y permisos

## Endpoints (`route-flow.controller.ts`)

`POST /store/dispatch-routes/:id/{dispatch,close,void,pdf}`, `GET /:id/close-options`, `POST /:id/stops/:stopId/{start,settle,release}`, tracking `POST /:id/tracking/positions`, `GET /:id/tracking`, SSE `GET /:id/tracking/stream?token=`; espejo app Repartos `POST /store/carrier/route/tracking/positions`. Escáner de hojas: `route-sheet-scanner.service.ts`.

## Liquidar parada (`cash-settlement.service.ts`)

Desde 2026-10-14 el recaudo en ruta NO exige caja: `settleStop` no escribe `cash_register_movements` ni llama `assertSessionForSales` (`recordCashMovement` está `@deprecated`). Orden:
1. `RouteFlowService.registerAndAnnounceCollection` si `collected_amount + anticipo_amount > 0` y no prepagada: registra el pago con `OrderFlowService.applyDispatchCodPayment` (llave `dispatch_route_stop:{stop}`; con recaudo combinado, `…:{medio}` desde el segundo) y luego `emitPaymentReceived`: `payment.received` con `source_type='dispatch_route'`, `source_id=route_id`, `stop_id`, `order_id: null`, el `payment_id` real, `order_number`, `withholding_breakdown` `[{code, amount}]` y la venta repartida en base, impuesto, envío y descuento (`resolveDispatchPaymentSale`). El asiento y la comisión se atan a `payment_id` y usan lo que saldó la orden. Al liquidar, el saldo se revisa otra vez con la orden bloqueada: si alguien pagó antes → `DISPATCH_ROUTE_COLLECTION_MISMATCH`.
2. Si el registro falla, el evento sale con `payment_id: null` y `PaymentFromDispatchRouteListener` lo reintenta (idempotente por la misma llave).
3. `change_amount` (vueltas) es informativo: lo recaudado ya viene neto. No crea `refunds` ni emite `refund.completed`.
4. `emitWithholding` guarda la retención con su `order_id`, sobre lo entregado.

## Cerrar contra caja

- `GET /:id/close-options` → `{ cash_required, sessions[] }` (`cash_required` = `pos.cash_register.enabled`, misma lectura que `assertSessionForSales`).
- `POST /:id/close` con `declared_cash` y `cash_register_session_id?`. Errores: sin sesión requerida → 400 `DISPATCH_ROUTE_CASH_SESSION_REQUIRED`; sesión no `open` o de otra tienda → 409 `DISPATCH_ROUTE_CASH_SESSION_INVALID`; ya cerrada (bajo `FOR UPDATE`) → 409 `DISPATCH_ROUTE_ALREADY_CLOSED`; parada no terminal → 400 "Hay N parada(s) sin liquidar".
- `CashSettlementService.recordRouteCloseMovements`: UN movimiento `sale` por método (`reference = dispatch_route:{id}:close:{method}`, `user_id = session.opened_by`), excluye paradas con movimiento legado `dispatch_route:{id}:stop:{stopId}`; persiste `settlement_cash_*`.
- NO emite `cash_register.movement` (el listener solo entiende `cash_in`/`cash_out` y trataría `sale` como retiro). El recaudo se asienta por `payment.received`.
- Calcula totales y `cash_variance`, emite `dispatch_route.closed` → `AutoEntryService.onDispatchRouteClosed` asienta SOLO la diferencia de caja (gate fiscal `cash_register`); no re-contabiliza recaudo ni retenciones.

## Cierre rápido (QUI-1376)

Toda la ruta entregada y cobrada en una confirmación. Orquesta el camino detallado, no tiene reglas propias de dinero ni de stock.
- `POST /:id/quick-close/preview` `{ stops? }` (solo lee): filas, resumen y `token`. La pantalla no calcula recaudo; una parada que no viene en `stops` va entregada completa y en efectivo. Un problema de una remisión sale en su fila (`error`).
- `POST /:id/quick-close` `{ stops, preview_token, received_total, difference_reason?, cash_register_session_id? }`: recalcula y compara el token. Distinto → 409 `DISPATCH_ROUTE_QUICK_CLOSE_STALE` y no escribe. Una remisión que falla → 409 `_FAILED` con su número. Diferencia sin motivo o mayor que el efectivo → 400 `_DIFFERENCE`. Ruta ya cerrada → 200 `already_closed: true`.
- Todo va en UNA transacción: `applySettleInTx`/`applyReleaseInTx` por parada, un solo refresco de totales y `closeRouteInTx`. Los efectos salen después, en orden y esperados (`awaitListeners`): pago → stock de cada parada, luego el cierre. `defer_order_reconcile` evita que la orden avance antes de que salga el stock de todas sus remisiones.
- Permisos: `close`, más `settle` (y `release_stop` si se saca alguna), también en la vista previa.
- Lo quitado de una fila = `partial` con `delivered_only` y `restock`; prepagada o a crédito → `full`.
- `refund_due` (solo avisa) se calcula por ORDEN en `assignReturnedMoney`: lo que volvió menos lo que la orden aún debe, sin importar la forma de pago; incluye lo registrado antes por el detallado. A crédito, lo que volvió y sigue en la deuda va en `credit_undiscounted`.
- La diferencia es de efectivo: `declared_cash = expected_cash + (received − expected)`; el motivo queda en las notas de la ruta.
- Datáfono pendiente con devolución: `card_due_amount` es lo que hay que cobrar por lo entregado y `card_undiscounted`, lo que volvió y el pago pendiente de la orden todavía incluye. Solo avisa: ese pago no se modifica.
- Al cambiar `prepareSettle`/`applySettleInTx`/`close`, corre `quick-close.postgres.integration.spec.ts`: exige filas y eventos iguales por los dos caminos.
- UI: `planilla-quick-close` (botón «Cierre rápido» del detalle).

## Contra entrega facturada fuera de ruta (QUI-893 B3)

Remisión suelta (sin parada activa: `dispatch_route_stops.status <> 'released'`) de una orden contra entrega con saldo:
- `DispatchNoteFlowService.invoice` llama `OrderFlowService.assertStandaloneCodInvoiceCashSession` ANTES de cambiar el estado → sin caja abierta de quien factura: 409 `CASH_SESSION_REQUIRED_001` y la remisión sigue entregada.
- `dispatch_note.invoiced` lleva `user_id` y `cod_cash_collection`; el listener pasa `cashUserId` a `applyDispatchCodPayment`, que escribe una `sale` en efectivo (con `order_id` y `payment_id`) en la sesión de ese usuario dentro de la tx del pago.
- Remisión en planilla, venta a crédito pura o caja apagada: igual que antes (la ruta recauda al cierre de planilla).
- UI: la acción se llama **«Cobrar y cerrar»** (no emite factura electrónica; esa sale de la orden) y el estado `invoiced` se muestra como **«Cerrada»** (solo texto; enum y filtros intactos). Solo aparece si `pending_collection_amount > 0`, proyección de solo lectura que `findAll`/`findOne` calculan con `utils/cod-pending-collection.util.ts` (mismas reglas que el gate). Entregada sin saldo es estado final válido; el endpoint no rechaza nada nuevo.

## Encargado y tracking

- Encargado = `driver_user_id` si `!is_primary_driver_external`; si existe, solo él despacha (403 `DISPATCH_ROUTE_NOT_RESPONSIBLE`); conductor externo ⇒ cualquiera con `dispatch`.
- Solo el encargado interno publica posiciones de una ruta `dispatched|in_transit`. Lectura: snapshot con trail ≤ 500 y SSE.
- Frontend: `RoutePositionPublisherService` (solo encargado; sobrevive al cambio de página; para con 403/404/409) y `RouteTrackingService` (SSE + polling 15 s). El espectador nunca usa geolocalización. Vista `/admin/orders/rutas/:id/recorrido` (`pages/planilla-route-view-page`).

## Escáner de planillas

Nunca deriva `partial` (el operador lo elige y envía `partial_items` + `partial_collection_mode`; mismo `prepareSettle` que el settle manual): hoja entregada con cobro menor al neto → `skipped[]` con `reason: 'short_payment_requires_decision'` (+ `collected_amount`, `net`) y no se liquida.

## Permisos `store:dispatch_routes:*`

`create`, `read` (lista + stats), `read:one`, `update`, `delete`, `dispatch`, `settle` (start/settle), `release_stop`, `close`, `void`, `print` (PDF). `admin`/`owner` los reciben vía el seed.

## Frontend (`apps/frontend/src/app/private/modules/store/planillas-rutas/`)

- Lista (`components/planillas-list`): cards en `<md`, tabla en `>=md`.
- Detalle (`pages/planilla-detail-page`): cards por parada (verde entregada, rojo liberada/rechazada; `partial` histórico verde), botones grandes Liquidar/Liberar.
- Wizard, modales settle/release/close (bottom-sheet móvil; el de cierre calcula la diferencia en vivo contra el efectivo y pide motivo si no cuadra), visor PDF (blob + `URL.createObjectURL`), mapa, monitor, stats.
- Sidebar ("Rutas") → `orders_dispatch_routes` en `menu-filter.service.ts`.

## Backend

`apps/backend/src/domains/store/dispatch-routes/` (`dispatch-routes.service.ts`, `vehicles.*`, `route-flow/{route-flow,cash-settlement,pdf-export,route-sheet-scanner}.service.ts`, `tracking/`, `utils/route-stop-calc.ts`).
