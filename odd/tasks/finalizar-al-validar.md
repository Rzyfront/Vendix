# Finalizar la orden cuando se valide su pago (QUI-1489)

**Historia.** Como dueño de una tienda en Vendix, quiero que una orden se finalice sola cuando su pago quede validado, para no tener que cerrar cada venta a mano.

## Specs

**Decisión de negocio** (T248)
- Interruptor por tienda en Pagos › Asistente de validación, apagado de fábrica. No depende de que el asistente esté encendido.
- Da igual quién valida (una persona, el asistente o Vex) y de dónde viene la venta. Efectivo, datáfono y pagos en línea no cambian.
- Solo se finaliza si no falta nada: pago completo, sin otra transferencia por verificar, cocina entregada, productos entregados y sin ruta abierta. Si falta algo, espera y la orden dice qué.
- La venta de mostrador se da por entregada al cobrarla, como ya hace la caja. En restaurante, lo que pasa por cocina o por una estación se marca entregado.
- Una venta a crédito cuenta igual: saldada con abonos de Cuentas por cobrar y entregada, se finaliza.
- Encenderlo no toca órdenes anteriores. Apagarlo suelta las que esperaban; no vuelven al encenderlo.

**Cómo**
- Validar solo anota la orden (`payment_order_finishes`) en su misma transacción, sin poder dañarla. Si está apagado, es una lectura al validar y nada en el cobro.
- Finalizar va después, por `OrderFlowService.confirmDelivery`: el mismo camino del botón, con sus reglas de saldo, cocina, seriales, existencias y factura.
- El aviso de «pago confirmado» y el de «entregada» la adelantan; `ValidatedOrderFinishJob` revisa cada minuto lo que quede, también tras un reinicio.
- Una sola vez: fila tomada con vencimiento y escritura de «Finalizada» condicionada en la base, que también cubre el cierre a mano y la tarea de entregadas.
- Lo que falta se decide en `auto-finish/order-finish-blocker.ts` y se vuelve a mirar dentro de la transacción que finaliza.
- Si una regla lo impide, la orden queda abierta y sale un solo aviso. Un fallo pasajero se reintenta hasta 12 veces.

**Datos** (solo aditivo): `payment_assistant_settings.auto_finish_orders` y tabla `payment_order_finishes`.

## Tasks
- [x] T1 Datos, anotar al validar y finalizar aparte
- [x] T2 Interruptor, motivo en la orden e historial
- [x] T3 Pruebas y PR

## Log
- 2026-12-29 · Backend, pantallas y pruebas listos. Las pruebas corrieron en GitHub (la Mac no dio turno), con 7 casos contra Postgres real. El CI crea el esquema desde Prisma: el SQL de la migración se revisó a mano. Faltan las capturas.
- 2026-12-29 · Corrección 1 de la revisión: crédito saldado desde Cuentas por cobrar, mostrador de restaurante sin cocina, motivo real en cuentas abiertas y 30 s de margen antes de la revisión de cada minuto.
- 2026-12-29 · La revisión 2 ejecutó la migración dos veces seguidas en un Postgres 15 desechable, sin errores.
- 2026-12-29 · Corrección 2 de la revisión: la entrega automática ya no devuelve a «Entregada» una orden recién finalizada, y un cambio de estado justo antes del cierre se vuelve a mirar en vez de darse por fallido.
