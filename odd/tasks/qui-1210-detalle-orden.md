# QUI-1210 · Detalle de la orden: columna por industria y cancelar/reembolsar ítem antes del pago

Objective: the order-detail items column is labelled by industry, and every order line always has a way out (cancel or refund) under one server-enforced rule across table, station and order detail. Branch `fix/qui-1210-detalle-orden` from `origin/develop` (aacb25b0d6). Delivery: single PR to develop. Test runner: backend jest isolated config (one spec), frontend `ng test --include=<spec>` (one spec), each through `~/.openclaw/workspace/scripts/heavy-lock.sh run --`.

## Specs

Source: Linear QUI-1210 (story, expected behavior and Rafael's decisions of 13-dic, quoted verbatim).

### S1 · Column label by industry
Como encargado de una tienda en el detalle de la orden, quiero que la columna de estado de los ítems hable de cocina solo si mi tienda es un restaurante, para ver solo lo que aplica a mi negocio.

Pasos: 1) tienda sin la industria de restaurantes → abrir cualquier orden → mirar la cabecera de la tabla de ítems; 2) repetir en una tienda con la industria de restaurantes.

- S1.1 «Tienda sin industria de restaurantes: la columna dice «Estado».» (y «el texto de ayuda no habla de cocina ni KDS»).
- S1.2 «Tienda con industria de restaurantes: la columna dice «Cocina / Estado».»

Notes: `order-details-page.component.html` header + tooltip; `authFacade.isRestaurant()` (already exposed as `isRestaurant` in the page).

### S2 · Table and station only remove what was not sent, delivered or charged
Como mesero (mesa) o prestador de servicio (estación), quiero quitar solo lo que todavía no se ha enviado a cocina, entregado ni cobrado, y que la pantalla me diga dónde se hace lo demás, para no deshacer cosas que ya pasaron.

Pasos: 1) abrir una mesa, agregar un plato sin enviarlo → quitarlo (se puede); 2) enviar otro plato a cocina → el botón de quitar se ve deshabilitado con el aviso; 3) marcar un plato entregado → mismo aviso; 4) cobrar la cuenta (o registrar un pago) → ya no se ofrece quitar y se ve el aviso de cobrado; 5) repetir 1-4 en una atención de estación.

- S2.1 «Mesa: un plato no enviado se puede quitar; un plato enviado a cocina (pendiente, en preparación o listo) o entregado no se puede quitar y muestra el aviso.»
- S2.2 Aviso exacto: «Ya se envió a cocina / ya se entregó: cancélalo desde el detalle de la orden».
- S2.3 «Estación: se mantiene igual (ya cumple la regla) y el aviso es el mismo que en mesa.»
- S2.4 «Intentar cancelar desde mesa por fuera de la pantalla (directo al servidor) un ítem enviado devuelve error.»
- S2.5 «Mesa y estación: un ítem cobrado no muestra la opción de cancelar o quitar y avisa «Ya está cobrado: reembólsalo desde el detalle de la orden».»
- S2.6 «La regla se aplica en el servidor, no solo en pantalla.» (mesa y estación rechazan con el mismo texto).

Notes: server `table-sessions.service.ts#cancelOrderItem` (and any other table entry that cancels a line) checks fired/delivered/charged before delegating to the order seam; `service-sessions/utils/served-line.util.ts#removeBlockedReason` + `removeItem` messages; table view gains a non-monetary `has_settled_payment` flag. Frontend `table-session-page` (`canRemoveItem`, `removeDisabledReason`) and `session-items-panel`.

### S3 · Order detail: cancel before payment, never a dead end
Como administrador en el detalle de la orden, quiero cancelar lo que ya se envió a cocina y no se entregó, y cancelar ítems de una orden con abono mientras no esté pagada por completo, para corregir pedidos sin pasar por un reembolso.

Pasos: 1) orden sin pagos ni finalizar → menú del ítem → «Cancelar ítem» → motivo + reabastecer/dar de baja (o reaprovechar/desechar si es un plato en cocina); 2) orden con un abono menor que lo que queda tras quitar el ítem → «Cancelar ítem» funciona y el abono sigue aplicado al saldo; 3) orden con un abono que superaría el nuevo total → el servidor explica cómo seguir.

- S3.1 «Orden sin pagos, sin finalizar: «Cancelar ítem» aparece y funciona, con motivo y elección reabastecer / dar de baja.»
- S3.2 «Detalle de la orden: el administrador puede cancelar ítems enviados a cocina y no entregados, con la elección de destino.» (already supported; regression-pinned).
- S3.3 «Orden con un abono o pago parcial, sin entregar ni finalizar: el ítem se puede cancelar o reembolsar; nunca quedan ambas bloqueadas.»
- S3.4 «Lo enviado o entregado se cancela desde el detalle de la orden, con motivo y eligiendo reabastecer o dar de baja.» (entregado: existing `cancel-delivered` reverse, unpaid orders).

Notes (decision, see Log L3): with a partial payment, cancel is allowed only from the order detail and only while the settled amount stays ≤ the order total after removing the line (the deposit stays applied, `remaining_balance = grand_total − settled`). If the deposit would exceed the new total the server refuses with a message that points to «cobra el saldo y luego reembolsa el ítem» — an exit always exists. Table and station keep refusing any charged line (S2.5). Policy `canCancelItem` mirrors the same rule for `available_actions`.

### S4 · Order detail: refund a charged line before delivery
Como administrador en el detalle de la orden, quiero reembolsar un ítem cobrado aunque la orden todavía no esté entregada ni finalizada, para que un ítem cobrado nunca quede sin salida.

Pasos: 1) orden pagada por completo, en preparación (no entregada) → menú del ítem → «Procesar reembolso» → elegir el ítem, motivo y destino → confirmar; 2) ver que el ítem queda cancelado (no se entrega ni se cobra de nuevo) y el dinero sale por el método elegido; 3) orden finalizada o pagada y entregada → reembolso como hoy.

- S4.1 «Si el ítem o la orden ya está cobrado, no se cancela ni en mesa ni en estación. La única vía es el reembolso desde el detalle de la orden.»
- S4.2 «Ese reembolso debe estar disponible aunque la orden todavía no esté entregada ni finalizada.»
- S4.3 «Detalle de la orden: un ítem cobrado de una orden no entregada se puede reembolsar.»
- S4.4 «Orden finalizada o pagada por completo: el ítem se reembolsa, como hoy.»
- S4.5 «Todo validado en el servidor, no solo en la pantalla.»

Notes (decision, see Log L3): refundable states become `delivered`, `finished` (unchanged path) plus the pre-delivery states `created`, `pending_payment`, `processing`, `shipped`, `pending_delivery`. In a pre-delivery state the refund requires the order to be fully paid (net settled ≥ grand total) and each refunded line that is not delivered must be refunded for its whole quantity; inside the same transaction that line is cancelled through the shared cancel core (`cancelOrderItemInTx`: KDS, reservation release, dish disposition from the refund's restock→reuse / write_off→waste) and the order totals are recalculated once, so the line is never delivered nor committed afterwards. Delivered lines of a pre-delivery order follow today's refund path. `canRefund` / `getAvailableActions` and the web `openRefundModal` follow the same states.

## Tasks

| ID | Specs | Route | Status | Evidence |
| --- | --- | --- | --- | --- |
| T1 | S1 | inline | done | 17cd199a1a · RED TS2305 → GREEN 24/24 `order-item-row-summary.util.spec.ts` |
| T2 | S2 | delegated (Writer trigger a: parallel with T3, disjoint surfaces: tables, service-sessions, table/station frontend) | done | 462f175135 · table-sessions.service 128/128, service-sessions.service 290/290, served-line.util 10/10, table-session-page 62/62, session-items-panel 18/18 (writer did not observe RED; parent audit fixed deposit-advance counted as charged at the station) |
| T3 | S3 | inline | done | 617fdb60ba · policy RED 11 fails → GREEN 241/241; order-flow.service 406/406; order-details item-menu 61/61 |
| T4 | S4 | inline | done | 617fdb60ba · refund-flow.service 58/58, refund-dish 14/14, refund-lifecycle 28/28, refund-flow.history 15/15, orders.service 277/277, order-actions-parity 31/31, order-refund-availability.util RED → GREEN 12/12 |

Edit surfaces — T2: `apps/backend/src/domains/store/tables/**`, `apps/backend/src/domains/store/service-sessions/**`, frontend `restaurant-ops/tables/**`, `reservations/components/service-stations/**`. T1/T3/T4: `apps/backend/src/domains/store/orders/**`, `apps/backend/src/common/errors/error-codes.ts`, frontend `orders/**`, `shared/components/item-cancellation-modal/**`.

## Log

- L1 (2026-12-13, Rafael, verbatim request): «QUI-1210 · Detalle de la orden: columna por industria y cancelar ítem antes del pago … 1. La columna de estado de los ítems dice «Cocina / Estado» en todas las tiendas. Debe decir «Cocina / Estado» solo si la tienda tiene la industria de restaurantes; si no, «Estado». 2. Regla de cancelar y reembolsar: Mesa y estación solo pueden quitar ítems no enviados ni entregados. Lo enviado o entregado se cancela desde el detalle de la orden, con motivo y eligiendo reabastecer o dar de baja. Lo cobrado solo se reembolsa desde la orden, también si la orden no está entregada (hoy queda sin salida). Todo validado en el servidor, no solo en la pantalla.»
- L2 Root cause (code): `getOrderItemCancelBlock` refuses any settled payment (an abono included) while `REFUNDABLE_ORDER_STATES = ['delivered','finished']` refuses the refund of a non-delivered order → dead end. Table cancel delegates to the order seam, which allows fired dishes (reuse/waste) — contrary to the 13-dic rule.
- L3 Decisions taken without Rafael (recorded in REPORTE.md as business decisions to confirm): (a) partial payment → cancel allowed while settled ≤ new total; above it, pay the rest then refund; (b) refund before delivery requires a fully paid order and refunds undelivered lines whole, cancelling them in the same transaction; (c) `draft` stays non-refundable (open table/station accounts are charged through their own flows).
- L4 (2026-12-13) Verification: all specs above green, one spec per run under heavy-lock. Known failure already on `origin/develop`: `order-details-page.component.spec.ts` › «QUI-650 — Modificar Orden … executeAction('edit-order')» (`this.invoiceLocked is not a function`, the spec mock lacks it; untouched by this change). Engram mirror pending (Engram tools not available in this session).
- L5 (2026-12-13) Blind review round 1: 60/100. Fixed in 3a16b74898: committed stock lost on a pre-delivery refund (BLOCKER), gateway refund could fail after the line was cancelled (MAJOR, now direct methods only), invoiced order lines edited (MAJOR, `assertOrderNotInvoiceLocked`), table race (MINOR, in-tx re-check). Left as business decision: an abono larger than what remains blocks cancel until the balance is paid, then refund.
- L6 (2026-12-13) Blind review round 2: 58/100. Fixed: (1) refund ceiling counted a pre-delivery refund twice after its line left `grand_total` — `calculate` adds back what was refunded on cancelled lines; (2) header discount kept whole after removing a refunded line — the line's share (gross − refunded) comes off `discount_amount`; (3) `canRefund` advertised a pre-delivery refund on an invoiced or split order — new `invoiceLocked` snapshot field (`isOrderInvoiceLocked`, same rule as the server) and split lock, with the web message per reason; (4) «sin devolución» on an undelivered retail line now restocks; (6) server rejects the pre-delivery cancel on a split order (`SPLIT_ACCOUNT_LOCKED`); (7) stale pay-claim comment updated. (5) judged safe: the cancel core re-reads `delivered_at` in the tx. Residual: a percentage tip is re-derived after the cancel (small drift). Checks: refund-calculation 34/34, policy 245/245, refund-flow 64/64, order-flow.service 410/410, orders.service 277/277, parity 31/31, refund-dish 14/14, refund-lifecycle 28/28, promo-discount 8/8, order-refund-availability 14/14.
