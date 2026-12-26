---
name: vendix-dispatch-routes
description: >
  Planillas de despacho (rutas DSD con recaudo): agrupar remisiones en ruta con vehículo/conductor y
  paradas, captura móvil y cuadre de recaudo. Trigger: dispatch_routes, dispatch_route_stops,
  vehicles, liquidación de ruta, declared_cash, PDF de ruta.
license: Apache-2.0
metadata:
  author: rzyfront
  version: "1.7"
  scope: [root]
  auto_invoke:
    - "Editing dispatch_routes or dispatch_route_stops schema or service"
    - "Editing the route flow (dispatch, settle, release-stop, close, void)"
    - "Modifying cash_variance or declared_cash logic"
    - "Editing the route PDF builder (pdf-export.service.ts)"
    - "Adding new transitions to dispatch_route_status_enum"
    - "Working with withholding_breakdown per stop (retefuente/reteiva/reteica)"
    - "Modifying the planillas-rutas frontend module"
    - "Adding new fields to dispatch_route_stop_history audit log"
---

## Alcance

Planillas de despacho DSD con recaudo: agrupar remisiones en una ruta con vehículo/conductor/auxiliares, liquidar paradas en ruta y cuadrar el recaudo al cerrar. Código: `apps/backend/src/domains/store/dispatch-routes/` y `apps/frontend/src/app/private/modules/store/planillas-rutas/`.

Detalle bajo demanda: columnas en `references/data-model.md`; endpoints, liquidación, cierre contra caja, tracking, permisos y UI en `references/flows.md`.

## Regla central: orquestar, no duplicar

La planilla es un agregador. Al liquidar emite eventos que ya manejan los listeners existentes; no crear pipelines paralelos de contabilidad, caja, cartera o notificaciones.

| Evento | Efecto |
|---|---|
| `payment.received` (`source_type='dispatch_route'`, con el `payment_id` ya registrado en la orden) | Asiento (si el gate fiscal `payments` está activo), comisiones, notificaciones |
| `dispatch_route.closed` | `onDispatchRouteClosed` asienta solo `cash_variance` (gate `cash_register`) |
| `credit_sale.created` | La ruta ya NO lo emite |

Sin asientos con el gate fiscal inactivo es comportamiento correcto (activación fiscal opt-in), no bug.

## Estados

- Ruta: `draft → dispatched → in_transit` (auto al iniciar la primera parada) `→ closed`; `voided` desde draft/dispatched/in_transit. No existe `settling`: `close()` solo desde `dispatched` o `in_transit`; `closed` es inmutable.
- Parada: `pending → in_progress → delivered | partial | rejected`; `released` desde cualquier no terminal (única forma de liberar la remisión). Solo hacia adelante. Cada transición se audita en `dispatch_route_stop_history`.

## Invariantes

1. **Entrega parcial por parada (QUI-1127).** `settleStop` y `settleStopsAtomically` (escáner IA) comparten `prepareSettle`/`applySettleInTx`/`emitSettleSideEffects`: ambos caminos se comportan igual. En lote, cada parada se valida con el saldo que dejan las anteriores de su orden (`withOrderBalance` / `balanceAfterSettle`, igual que el cierre rápido); la revisión de la planilla con IA hace el mismo reparto en pantalla (`pendingFor`). `result='partial'` exige `partial_items[]` (`dispatch_note_item_id`, `undelivered_quantity` ≤ despachada, `reason`, `disposition` restock|discard, `disposition_reason` obligatorio si discard); no todo sin entregar (eso es `rejected`), al menos una unidad; ítems de la remisión de la parada, sin duplicados; `partial_items` con otro resultado → 400. Todo 400 es `DISPATCH_ROUTE_PARTIAL_INVALID`. `delivered` sigue exigiendo recaudo + anticipo + retención == pendiente (`DISPATCH_ROUTE_COLLECTION_MISMATCH`); `rejected` y `released` no cobran: enviar dinero o retención → 400 (QUI-1376). La IA nunca deduce `partial`: lo elige el operador.
2. **Ruta parcial sí.** Cerrar con mezcla de `delivered`/`partial`/`rejected`/`released` es normal; solo bloquea una parada `pending`/`in_progress`.
3. **Sin crédito en ruta:** nunca crear `accounts_receivable` ni escribir `credit_amount`/`total_credit` (siempre 0; enviarlo → 400).
4. **Recaudo en parcial: dos modos** (`partial_collection_mode`, obligatorio si no es prepagada; prepagada → `full` y recaudo 0). `full` espera el pendiente completo; `delivered_only` espera `max(0, pendiente − undelivered_amount)` (`undelivered_amount` = Σ `total_price × no_entregado / despachado`, redondeado a centavos por línea). Mismas reglas de exactitud, excepción de cuotas y guard de agente retenedor que `delivered`. El cuadre (`buildRouteReconciliation`, `aggregateRouteTotals`, vía `deriveExpectedCollection` en `utils/route-stop-calc.ts`) espera `grand_total − undelivered_amount` solo en `partial`+`delivered_only`; paradas `partial` históricas (modo NULL, `undelivered_amount` 0) no cambian. Una parada `partial` cobrada en ruta no se re-deriva como prepagada (`deriveStopIsPrepaid`).
   - **Devolución automática:** en la MISMA transacción se crea una remisión `customer_return` (inbound, `confirmed`, `related_dispatch_id` = remisión original) solo con las líneas no entregadas (precio/descuento/impuesto prorrateados; motivo de cabecera: `defective` si alguna `damaged`, `wrong_item` si alguna, si no `cancellation`). Reusa `buildCustomerReturnNoteData` (`dispatch-notes/utils/customer-return-note.builder.ts`, el mismo mapeo de `createReturn`) y `DispatchNumberGenerator.generateNextNumber(store, tx)`. Cada línea guarda `return_reason`, `return_reason_note`, `return_disposition`, `disposition_reason`; la parada guarda `return_dispatch_note_id`. La remisión original se marca `delivered` (el stock sale completo). Cada línea lleva `sales_order_item_id` y `lot_serial`. **Seriales:** si vuelve solo una parte de una línea con seriales (`sales_document_serials`), `partial_items[].serial_number_ids` es obligatorio; esos vínculos pasan a la línea de la devolución.
   - **Saldo de la orden en `delivered_only`:** en la misma transacción, `OrderFlowService.writeOffUndeliveredBalanceInTx` baja `orders.remaining_balance` por `undelivered_amount` (tope: saldo vivo; no toca `total_paid` ni `grand_total`) y registra `order_events` `balance_adjusted`. Así el pago de la ruta salda el resto y la orden llega a `finished` al cerrar. Ventas a crédito (`payment_form '2'`) no se ajustan (la deuda vive en cartera).
   - **Factura y reembolso después de una parcial (QUI-1376):** `utils/route-returned-units.util.ts` es la única lectura. Lo de `delivered_only` sale de la factura (`keepUnrefundedOrderUnits`) y del saldo por facturar (`computeOrderUnpaidBalance`): quien los llame debe cargar `dispatch_notes: ORDER_ROUTE_RETURNS`. Un reembolso no mueve bodega ni seriales por lo que ya volvió en la ruta (`unitsBackByRoute`), salvo que la devolución tenga reposición.
   - **El abono supera lo entregado (QUI-1376):** lo que volvió ya estaba pagado (`paidReturns`: lo cobrado de la orden pasa de lo entregado). Un reembolso por unidades cubre primero esas unidades: factura (`mergeReturnedRows`), bodega (`unitsBackByRoute`) y nota crédito (`assertRefundBilledInInvoice`) las cuentan una sola vez.
   - **Parcial de una orden ya facturada (QUI-1383):** al cerrar (rápido o detallado) la ruta y la orden muestran `app-undelivered-returns`; cerrar nunca depende de esa decisión. `loadUndeliveredReturns` (`invoicing/credit-notes/undelivered-return.util.ts`) es la única lectura de qué falta descontar. Tabla `dispatch_return_resolutions`: sin fila = por decidir; `replacement` = se repone después; con `credit_note_id` = nota. Una nota sin anular bloquea la reposición sin cobro y al revés; ambas y la decisión bloquean antes la fila de la devolución (`SELECT … FOR UPDATE`). La nota se crea con `return_dispatch_note_id` (el servidor pone las líneas) y nace en borrador. Una nota viva de otro camino (reembolso o manual), aunque sea borrador, ya cuenta (`other_note`): no se propone otra, y al guardar se comprueba de nuevo con la orden bloqueada. La manual con justo esas líneas se liga sola a la devolución (`matchingReturn`). No mueve inventario: ya volvió al cerrar. La deuda de la venta a crédito baja una vez, cuando la DIAN acepta la nota (`OrderFlowService.applyReturnCreditNote`, `debt_applied_amount`). Lo ya reembolsado de esas unidades no la baja otra vez, y lo que la nota bajó no se devuelve en dinero: `undelivered-return-money.util.ts` (`refundsByReturn`, `refundableAfterNotes`) es la única regla para la deuda, la tarjeta, el reembolso y la reposición. Con un reembolso en trámite la deuda espera a que termine (`refund.completed` o `refund.failed`). Todas respetan `refund_items.route_returned_quantity` (`routeUnitsOf`): lo que la persona dijo que tenía el cliente no es de la devolución.
   - **Recepción al cerrar la ruta:** la devolución queda `confirmed` mientras la mercancía va en el vehículo; `close()` llama post-commit a `DispatchNoteFlowService.receive` por cada parada `partial` con devolución `confirmed` (aislado: si falla, se recibe desde Remisiones). El listener `dispatch_note.received` repone stock salvo líneas `discard`, todo o nada: cajas en sus unidades, combos en sus componentes (`resolveStockMoves`) y seriales a `in_stock`. Si falla, re-lanza y la devolución sigue `confirmed`.
   - El PDF de la planilla rotula la parada `partial` («Parcial · no entr. $X») bajo el Valor.
   - **Reposición de la entrega parcial (fase 2):** `ReturnReplacementService` (`dispatch-notes/return-replacement.service.ts`, reglas puras en `utils/return-replacement.util.ts`). `POST /store/dispatch-notes/:id/replacement` (`:id` = devolución u original) con `{ destination }` (Rafael, 7-dic). La UI («Enviar reposición») abre `ReplacementDestinationModalComponent` con 3 destinos y el 1 por defecto:
     1. `original_order` (por defecto): remisión `customer_delivery`/`replacement_shipment` en **borrador** a $0, `related_dispatch_id` = devolución **y** `order_id` = orden de la remisión original. Sale en «Despacho / Remisiones» del detalle de la orden con la píldora «Reposición sin cobro». No toca totales, pagos, estado de pago, estado de la orden ni factura. Sin orden original → bloqueado con `no_original_order`.
     2. `new_order`: `OrdersService.create` (resuelto con `ModuleRef`, perezoso: `OrdersModule` importa `DispatchNotesModule`) con los productos devueltos para el mismo cliente. Con recaudo `full`/prepagada, las líneas van a $0 (`is_price_overridden` + motivo con la devolución). Con `delivered_only`, van al precio de la venta original y se cobran como venta normal. Este es el único destino posible en ese caso. El vínculo es el marcador `[reposicion-devolucion:<id>]` en `orders.internal_notes`, que da la unicidad. Exige también `store:orders:create` (`userMayCreateOrders`).
     3. `standalone`: la misma remisión a $0 sin `order_id`.

     Reglas: una sola reposición activa por devolución (remisión no anulada u orden de venta no cancelada/reembolsada). Se evalúa de nuevo en la tx con la devolución en `FOR UPDATE`. La devolución tiene que venir de una parada `partial` y estar en estado `confirmed`/`received`. **Reposición anexada = standalone para la orden:** `ANNEXED_REPLACEMENT_WHERE` / `isAnnexedReplacementNote` la detectan: `replacement_shipment` + relacionada a una `customer_return` + ninguna línea con `sales_order_item_id`. Así, una remisión desde orden con ese motivo conserva sus efectos. Dónde se trata como standalone:
     - el listener (`detachAnnexedReplacement`): reserva propia al confirmar, descuento y COGS propios al entregar, sin sello de líneas, cocina, reconciliación ni cobro COD al facturar, y anulación sin liberar líneas de la orden;
     - `reconcileOrderFromDispatch` (`NOT_ANNEXED_REPLACEMENT_WHERE`), el rollup de `dispatch_fulfillment`, el pool de despacho, la limpieza del pool al asignar ruta, `resolveCodPendingCollection` («Cobrar y cerrar» = 0), la caja de `invoice()` y, en ruta, la reconciliación al despachar o cerrar y el castigo de `delivered_only`.

     El PATCH de la reposición no puede cambiar `reason`/`subtype`/`related_dispatch_id`/`order_id` ni poner precio ≠ 0 (400). En ruta, una parada sin nada pendiente se trata como prepagada (`stopOwesNothing`; el modal usa `alreadyPaid`). `GET /:id` devuelve `return_replacement`: rol, cadena original → devolución → reposición, `original_order`, `replacement_order` (orden anexada o nueva), `destinations` por destino (`available`, `free_of_charge`, `message`), `can_create` y `message`. Devuelve `null` si no aplica (devoluciones manuales incluidas).
   - Pendiente: ligar la devolución a la orden (`order_id`) sin romper el conteo de `reconcileOrderFromDispatch`.
5. **Recaudo sin caja en ruta; se asienta al cerrar** contra la sesión elegida (`recordRouteCloseMovements`, un `sale` por método). No emitir `cash_register.movement` por ese `sale`.
6. **`cash_variance = declared_cash - cash_collected`** (solo efectivo; en un recaudo combinado, su parte `cash`). La pantalla exige motivo si es ≠ 0; prepagadas fuera de `total_to_collect` y del cuadre (`is_prepaid` derivado de `dispatch_note.invoice.payment_date`).
7. **UNIQUE parcial** de `dispatch_note_id` (`WHERE status != 'released'`); un UNIQUE simple bloquea la reasignación.
8. **Retenciones por parada** solo si el cliente es agente retenedor (`users.is_withholding_agent` del customer); `withholding_breakdown` debe sumar `withholding_amount`. La retención también salda la orden: en contado queda en `payments.withheld_amount`; a crédito, en la cartera. Aplica igual al detallado y al rápido (`nextOrderBalance`), también si el recaudo es 0 y solo falta la retención.
9. **Encargado:** con conductor interno principal, solo él despacha y publica tracking.
10. **Recaudo combinado (QUI-1376):** `payment_breakdown` `{cash?, transfer?, card?}` debe sumar `collected_amount`; la parada queda con `payment_method='mixed'`. Se crea un pago por medio y el cierre registra un `sale` por medio. Leer siempre con `stopPaymentLines` / `computeCashCollected`, nunca `payment_method` a secas. `card` es el «Datáfono» de la tienda (tipo `voucher`), no Stripe (tipo `card`).
11. **Bloqueo:** liquidar, liberar, cerrar y anular toman primero la fila de la planilla (`FOR UPDATE`). Una planilla `closed`/`voided` no recibe cobros.
12. **`total_to_collect`** es lo que el conductor debe traer (`deriveExpectedCollection`): 0 en rechazadas y liberadas, sin lo abonado antes de la ruta ni lo retenido. Varias paradas de una orden comparten su saldo (`deriveRouteExpected`), desde que se crea la ruta. Con la ruta abierta se lee con el saldo vivo (`withLiveRouteTotals`: lista, PDF e impresión), nunca la columna guardada.
13. Vehículos referenciados por rutas no anuladas se desactivan, no se borran.
14. **Datáfono pendiente:** lo que vuelve baja el pago `voucher` pendiente en la misma transacción (`discountPendingCardPaymentInTx`) y queda por parada en `payments.gateway_response.route_undelivered`. Todo cálculo de «pagado» o «por cobrar» lo resta con `routeUndeliveredAmount`. Una parada rechazada no lo baja: puede volver a salir.
15. **Faltante o sobrante en caja:** `recordRouteCloseMovements` lo registra como movimiento (`source_type='dispatch_route_variance'`); el cierre de la caja no lo vuelve a contar.
16. **Reembolso y ruta:** `refund_items.route_returned_quantity` dice cuántas de las unidades reembolsadas ya habían vuelto con la ruta; esas no reingresan a bodega.
17. **Seriales en el cierre rápido:** si vuelve parte de una línea con seriales, hay que elegir cuáles (`serial_ids`); sin eso no cierra.
18. **Seriales al salir:** una remisión en borrador con `requires_serial_numbers` no se confirma sola. `dispatch` (y `addStops` con la ruta en la calle) exige `item_serials`; si falta alguno responde `SERIAL_REQUIRED_001` con `details.serial_lines` y `details.available_serials` (lo que se puede elegir: el repartidor no tiene permiso para leer el módulo de seriales) y no cambia nada. `close` y `quick-close` hacen lo mismo con lo entregado sin serial (rutas que ya estaban en la calle). Única lectura: `utils/route-missing-serials.util.ts`; en pantalla, `app-route-serials`.
19. **Efectos retomables (`utils/route-effects.util.ts`, `route-effects.job.ts`):** liquidar y cerrar anotan en la MISMA transacción lo que falta hacer después (`dispatch_route_stop_history.metadata.effects`) y lo dan por hecho al terminar. Si el servidor se reinicia, el worker lo retoma (cada 10 min, tras 15 de gracia, 5 intentos) con `replayed: true` en los eventos. Un listener nuevo de `payment.received`, `installment_payment.received`, `dispatch_note.delivered` o `dispatch_route.settlement` debe reconocer lo que ya hizo cuando llega `replayed`. Un efecto nuevo de la liquidación va dentro de `emitSettleSideEffects` / `emitCloseSideEffects` y sus datos en `SettleEffectsInput` / `CloseEffectsInput`.

## Trampas

- `cash_register_sessions` usa `opened_by`, no `user_id`.
- `sales_orders` no tiene `payment_status`; prepago por `dispatch_notes.invoice.payment_date`.
- `refunds` exige `order_id`: sin `sales_order_id`, solo emitir el evento.
- Coordenadas de paradas y `unlocated[]`: `resolveStopCoordinates` (`vendix-address-geocoding`).

Verificación: tests del archivo tocado (p. ej. `npm run test:path -w apps/backend -- src/domains/store/dispatch-routes/route-flow/route-flow.service.spec.ts`) y `curl` con usuario seed; ver `how-to-test`.
