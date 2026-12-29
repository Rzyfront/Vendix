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
- [ ] T1 Datos y fuente única
- [ ] T2 Verificar, «No llegó», revertir y validación automática
- [ ] T3 Alerta, voz y ajuste por tienda
- [ ] T4 «Esperar la confirmación» en caja y en «Registrar pago»
- [ ] T5 Cierre de caja y Plata protegida
- [ ] T6 Pantallas
- [ ] T7 Pruebas y PR

## Log
