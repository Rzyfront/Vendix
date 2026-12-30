# Transferencias por verificar (QUI-1488)

**Historia.** Como dueño de una tienda en Vendix, quiero que toda transferencia quede «Por verificar» hasta que su dinero aparezca en el banco, sin importar dónde se cobró, para saber qué plata llegó de verdad sin frenar la caja.

## Specs

**Decisión de negocio** (T245, T245.1, T154, T196)
- `payments.state` sigue siendo el estado del dinero. La verificación es un dato aparte: verificar o marcar «No llegó» no crea asiento, movimiento de caja, factura ni mueve existencias.
- Ajuste por tienda en Configuración › Pagos: «Cerrar la venta y verificar después» (de fábrica) o «Esperar la confirmación» (usa el pago pendiente que ya existe). La tienda en línea sigue esperando siempre.
- La IA sola nunca verifica. La automática conserva todas sus barreras; solo cambia qué ventas mira.
- A los 10 minutos (configurable) sin aviso del banco: una sola alerta. Solo en tiendas con avisos conectados.
- Nada anterior a la publicación cambia de estado ni genera alertas.

**Una sola fuente**: `payment-validation/services/payment-source.sql.ts`. La usan la lista y la cola de Pagos, el cruce con el banco, la validación automática, la alerta, Plata protegida y el cierre de caja.
- `collected = true`: dinero ya cobrado que falta comparar con el banco (transferencia, posterior a `transfer_verification_rollout.started_at`, que no sea un anticipo aplicado de nuevo).
- Estado derivado: `validated` › `rejected` («No llegó») › `pending` («Por verificar»).
- Orígenes: órdenes, solicitudes de pago, separados, reservas de hotel, anticipos, cartera y remisiones sin orden cobradas en ruta.

**Datos** (solo aditivo): `payment_validation_records.collected`, `payment_validation_records.alerted_at`, tabla `transfer_verification_rollout`, tipo de aviso `payment_not_seen`, índice de `payments.created_at`.

**«Esperar la confirmación»** aplica al cobrar una venta en caja, en mesa o con «Registrar pago». Lo que ya se entregó, abonos, crédito, cuentas divididas, separados, cartera, reservas y rutas se registra y se verifica después.

## Tasks
- [x] T1 Datos y fuente única
- [x] T2 Verificar, «No llegó», revertir y validación automática
- [x] T3 Alerta, voz y ajuste por tienda
- [x] T4 «Esperar la confirmación» en caja y en «Registrar pago»
- [x] T5 Cierre de caja y Plata protegida
- [x] T6 Pantallas
- [x] T7 Pruebas y PR

## Log
- 2026-12-29 · Backend y pantallas listos. Una venta que espera la confirmación sigue el mismo camino de `confirmPayment` cuando Pagos la verifica.
- 2026-12-29 · «Esperar» no aplica a abonos, crédito, retenciones, ventas que reemplazan otra, contra entrega ni órdenes ya entregadas: se cobran y se verifican después. Con dos transferencias en un cobro se pide cobrar una sola (`PAY_AWAIT_ONE_TRANSFER_001`).
- 2026-12-29 · La alerta se marca en `payment_validation_records.alerted_at` con candado, así que dos servidores o un reinicio no la repiten. Solo mira las últimas 24 horas.
- 2026-12-29 · Fuera de alcance: recargas de billetera (el método solo queda en un texto) y la voz de separados iniciales y paradas de ruta.
- 2026-12-29 · Pruebas en GitHub, incluida una contra Postgres real: un aviso verifica una sola venta, verificar no mueve el dinero y la alerta sale una vez. Faltan las capturas (la Mac no tuvo turno).
- 2026-12-29 · Corrección 1 (revisión r1). Hotel: lo que recepción cobra por transferencia en el folio también se verifica; lo aplicado de un anticipo o de un pago en línea, no. Mesa con «Esperar»: con una transferencia por verificar no se cobra, divide ni carga a la habitación, y la pantalla lo dice en vez de ofrecer cerrar. Si Pagos la rechaza, la venta se puede volver a cobrar y la rechazada queda anulada. Si el comensal ya había dejado un pago por confirmar, cobrar la mesa lo reemplaza y no espera.
- 2026-12-29 · Límites conocidos: con «Esperar», un producto con serial para llevar se cobra con otro medio. Los separados, abonos de Cartera y anticipos de hotel por transferencia se verifican en Pagos, pero no salen en el resumen del cierre: hoy no dejan movimiento de caja que los una a un turno.
- 2026-12-29 · Corrección 2 (revisión r2). La cancelación automática de las 2 horas ya no toca una venta con una transferencia en espera (mesa abierta por QR, WhatsApp), tampoco si Pagos la rechazó: decide una persona. La alerta también cubre esas ventas. Si un segundo intento con propina no entra, el total vuelve a como estaba. Un abono de Cartera devuelto por completo sale de «Por verificar».
- 2026-12-29 · Declarado: con «Esperar», al verificar una venta de mostrador la orden queda «Procesando» y descuenta existencias al finalizarla (finalizarla sola es QUI-1489). No esperan: cuentas divididas, recepción del hotel, estaciones y «Procesar orden completa».
- 2026-12-29 · Recargas de saldo a favor (QUI-1499): la recarga guarda su medio en `wallet_transactions.metadata` y entra a la fuente única como `wallet_topup`. Las anteriores no lo guardaron: no se verifican.
