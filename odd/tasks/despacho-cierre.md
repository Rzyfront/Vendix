# Cierre detallado de rutas (QUI-1376, parte 1)

## Specs

Como encargado de despacho, quiero registrar cada parada y cerrar la ruta para que la orden, la bodega, la caja y la contabilidad queden iguales a lo que se entregó y se cobró.

Pasos: Órdenes → Rutas → abrir una ruta en la calle → **Liquidar** cada parada (o **Liberar**) → **Cerrar planilla** → escribir el efectivo recibido.

- S1. Lo rechazado o liberado no cobra, no descuenta bodega y puede salir en otra ruta.
- S2. En una entrega parcial, «solo lo entregado» cobra el valor con descuento e impuesto de lo que se quedó el cliente. Lo que vuelve entra a bodega al cerrar: cajas en sus unidades, combos en sus componentes y los seriales que se eligieron.
- S3. Se puede cobrar con varios medios en una parada. Cada medio queda como un pago; solo el efectivo cuenta para el cuadre del conductor.
- S4. La retención del cliente también salda la orden.
- S5. Cada recaudo deja un pago, un asiento y una comisión. La venta se separa en base, impuesto, envío y descuento.
- S6. Dos toques, dos equipos o una anulación simultánea dejan un solo resultado.
- S7. Una diferencia de efectivo pide motivo para cerrar.
- S8. Una remisión ya pagada con ítems devueltos avisa cuánto hay por devolver al cliente.
- S10. Si se factura después de cobrar «solo lo entregado», la factura sale por lo entregado y no deja deuda.
- S11. Reembolsar en la orden lo que ya volvió por la ruta devuelve el dinero sin mover la bodega otra vez.
- S9. No hay crédito en ruta. La planilla usa los servicios y eventos que ya existen.

Archivos críticos: `dispatch-routes/route-flow/{route-flow,cash-settlement}.service.ts`, `dispatch-routes/utils/route-stop-calc.ts`, `dispatch-notes/listeners/dispatch-note-events.listener.ts`, `dispatch-notes/dispatch-notes.service.ts`, `orders/order-flow/order-flow.service.ts` (`applyDispatchCodPayment`), `accounting/auto-entries/auto-entry.service.ts`, `planillas-rutas/components/*`.

Migración: `20270502101500_dispatch_route_stop_payment_breakdown` (una columna nueva que admite nulos; no toca filas).

El cierre rápido (parte 2) va en otra rama.

## Tasks

- [x] T1. Matriz contra Postgres real con el código anterior.
- [x] T2. Dinero: pago, retención, descuento, asiento y comisión por parada.
- [x] T3. Inventario: cajas, combos y seriales que vuelven.
- [x] T4. Dos equipos a la vez: liquidar, liberar, cerrar y anular.
- [x] T5. Recaudo combinado.
- [x] T6. Pantalla: liquidar, parcial, liberar y cerrar.
- [x] T7. Repetir la matriz, pruebas permanentes y skill.

## Matriz

Aplicación completa contra Postgres 15 desechable, con datos creados para la prueba. Producto de 100 + 19 de IVA y costo 40; 5 unidades = 595, salvo donde se indica. En cada caso se comparó orden, remisión, devolución, reserva, existencias, pagos, caja, comisión (10 %), asientos y avisos con error. «Antes» es develop sin estos cambios; «—» son casos que se agregaron después de esa corrida.

| Caso | Antes | Ahora: cobrado · bodega · resultado |
|---|---|---|
| Completa, efectivo | Sin comisión; solo el primer recaudo de la tienda quedaba en libros, y todo como venta, sin separar el IVA | 595 · −5 · orden finalizada |
| Completa, efectivo, cierre inmediato | Sin comisión ni asiento | 595 · −5 · finalizada |
| Completa, transferencia | Sin comisión ni asiento; el medio no se reconocía | 595 · −5 · efectivo a entregar 0 |
| Completa, datáfono | Sin comisión ni asiento | 595 · −5 · efectivo a entregar 0 |
| Completa, combinado (300 efectivo + 295 transferencia) | No existía | 2 pagos y 2 entradas de caja · −5 · efectivo 300 |
| Completa, prepagada | Correcto | 0 · −5 · fuera del recaudo |
| Completa, con abono previo de 200 | «A cobrar» mostraba 595 | 395 · −5 · «A cobrar» 395 |
| Completa, retención 12,50 | La orden nunca terminaba | 582,50 + 12,50 retenido · −5 · finalizada |
| Completa, descuento 95 | La remisión decía 595 para una orden de 500 | 500 · −5 · descuento en el asiento |
| Completa, envío 80 | Sin comisión ni asiento | 675 · −5 · envío en su cuenta |
| Completa, impuesto incluido (3 × 100) | Sin comisión ni asiento | 300 · −3 |
| Completa, vueltas de 5 | Avisaba a contabilidad una devolución que no existió, y ese asiento fallaba | 595 · −5 · sin devolución |
| Completa, ya facturada | — | 595 · −5 · baja la cuenta por cobrar, no repite la venta |
| Completa, venta a crédito | — | 595 · −5 · cartera en 0 |
| Completa, transportador externo con envío | Sin comisión ni asiento | 675 · −5 |
| Completa, transportador con costo de 50 | — | 675 · −5 · cuenta del transportador de 50, pagada |
| Parcial 2 de 5, solo lo entregado | Sin comisión ni asiento | 357 · −3 · devolución de 238 |
| Parcial 2 de 5, cobra todo | Sin comisión ni asiento | 595 · −3 · devolución de 238 |
| Parcial, se desecha | Sin comisión ni asiento | 357 · −5 (no vuelve a bodega) |
| Parcial, combinado (200 efectivo + 157 tarjeta) | — | 357 · −3 |
| Parcial, prepagada | Correcto; sin aviso en pantalla | 0 · −3 · avisa 238 por devolver al cliente |
| Parcial, con abono previo de 200 | — | 157 · −3 · finalizada |
| Parcial, retención 7,50 | — | 349,50 + 7,50 · −3 · finalizada |
| Parcial, descuento 95 | Exigía 262 en vez de 300 | 300 · −3 · devolución de 200 |
| Parcial, envío 80 | Sin comisión ni asiento | 437 · −3 |
| Parcial, impuesto incluido | Sin comisión ni asiento | 200 · −2 |
| Parcial, caja de 50 unidades | Volvía 1 unidad en vez de 50 | 119 · −50 de 100 |
| Parcial, combo de 3 componentes | No volvía nada | 238 · −6 de 9 componentes |
| Parcial, variante | Sin comisión ni asiento | 238 · −2 de la variante |
| Parcial, lote | Sin comisión ni asiento | 238 · −2 |
| Parcial, seriales asignados | — | 238 · −2 · el elegido vuelve a bodega |
| Parcial, producto con serial sin asignar | Sin comisión ni asiento | 238 · −2 |
| Parcial, decimales + descuento + envío | — | 58,83 · −1 y −4 · devolución de 81,47 (el mismo valor que no se cobró) |
| Rechazada | «A cobrar» seguía en 595 | 0 · 0 · reserva intacta |
| Rechazada con dinero | Creaba un pago que la caja nunca recibía | Se rechaza y explica qué hacer |
| Rechazada y luego en otra ruta | — | 595 · −5 · finalizada |
| Rechazada y luego anulada la remisión | — | Orden vuelve a pendiente, sin movimiento de bodega |
| Liberada y luego en otra ruta | «A cobrar» incluía la liberada | 595 cada ruta · −5 cada producto |
| Dos toques al liquidar y al cerrar | Sin duplicados | 1 pago, 1 entrada de caja |
| Dos toques en una parcial | Sin duplicados | 1 devolución, 1 pago |
| Liquidar mientras se anula la ruta | Podía quedar el cobro en una ruta ya anulada | Gana uno; el otro recibe el aviso |

Límite conocido: si la orden ya tenía factura y se cobra solo lo entregado, la factura queda por el total. La nota crédito se hace a mano, como antes.

## Log

- 2026-12-24 · Matriz del código anterior: fallos de dinero, contabilidad e inventario de la columna «Antes».
- 2026-12-24 · Dinero: el recaudo se registra primero en la orden (`applyDispatchCodPayment`) y el aviso `payment.received` lleva ese pago. Sin pago, el segundo recaudo de la tienda se tomaba por repetido.
- 2026-12-24 · Las vueltas son informativas: el recaudo ya viene neto.
- 2026-12-24 · Pruebas permanentes: `detailed-close.postgres.integration.spec.ts` (7 casos). Con el código anterior fallan 6; el de dos toques ya pasaba. Las unitarias de cada arreglo también fallan con el código anterior.
- 2026-12-24 · Pantalla: 38 pruebas de los modales y del detalle, en verde. No se probó a mano en un navegador ni en un celular.
- 2026-12-24 · Corrección 1 de la revisión: factura y saldo por lo entregado (M1), reembolso sin doble bodega (M2), saldo revisado con la orden bloqueada (m1), centavos del descuento en la última remisión (m2), anular una devolución saca lo que entró (m3), el motivo se suma a las notas y se ve en el detalle y el PDF (m4), tarjeta en ruta = Datáfono (m5). La prueba de Postgres pasa de 7 a 12 casos.
- 2026-12-24: el cierre rápido cuenta por medio las paradas ya cobradas en partes; antes daba un faltante falso.
- Pendiente del cierre rápido: al sacar parte de una línea con seriales debe enviar `serial_number_ids`. Mientras tanto, el aviso nombra el producto y manda a liquidar la parada desde el detalle.
- 2026-12-24: al unir el cierre rápido (#2137), con entregas parciales su pago no guardaba el reparto de la venta. Leía las líneas sin `sales_order_item_id` y contaba devoluciones de paradas posteriores. Corregido; `quick-close.postgres.integration.spec.ts` 12 de 12.
- 2026-12-24 · Corrección 2 de la revisión: el cierre rápido también baja del saldo la retención de contado (con dos remisiones y abono cobraba de más y avisaba una devolución falsa). Una parada que solo debe la retención registra ese pago de $0 con lo retenido: salda la orden y sale el asiento, sin comisión ni aviso de pago.
