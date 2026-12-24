# QUI-1349 — Devoluciones y cancelaciones por venta

## Specs

**Historia.** Como dueño o administrador de un negocio, en Analíticas › Financiero, quiero partir de mis ventas y ver qué se canceló y qué se devolvió en un período (cuándo, cuánto, por qué y quién), para corregir errores de servicio y revisar a tiempo lo que se sale de lo normal.

**Decisión.** Un solo reporte, «Devoluciones y cancelaciones», con pestañas: Por venta, Cancelaciones, Cocina (solo restaurantes), Devoluciones y Para revisar. Sin migraciones: todo sale de lo que ya se guarda.

- S1. El período es el de la cancelación o la devolución (no el de la venta), igual que «Reembolsos»: mismas filas, misma fecha y mismos estados (`REFUND_RECOGNIZED_STATES` + `refunds.created_at`).
- S2. Cancelación = ítem cancelado + unidades canceladas en parte + lo que seguía vivo en una orden cancelada (con envío, propina y descuentos en su propia fila, para que cuadre con el total de la orden).
  Quitar un producto al editar una orden pide motivo y sale en el reporte como cancelación. Bajar la cantidad de un producto no: es corregir el pedido.
  Cargar una venta a la habitación (hotel) no cuenta como cancelación: la venta sí se hizo y pasa a la cuenta del huésped, aunque su orden de origen quede cancelada.
  Cambiar una reserva de hotel tampoco: las noches viejas se anulan y se cobran las nuevas. Las noches no dormidas por salida anticipada sí salen, como automáticas.
- S3. Una línea que salió de la orden por un reembolso cuenta como devolución y no como cancelación. Una venta pagada y cancelada muestra las dos cosas; los totales de cancelado y devuelto nunca se suman entre sí.
- S4. Persona: la que guarda el historial. Sin registro → «Sin registro». Lo que canceló el sistema → «Automático», aunque el historial traiga la persona de la sesión.
- S5. Motivos: lista de 8 con el componente de pastillas que ya existe. Se sigue guardando texto; el motivo elegido manda y el comentario no lo cambia; los textos libres se agrupan por parecido al leer. Cancelar desde el listado de órdenes y desde el tablero de cocina también pide motivo. La única API que cambia es la de cancelar un ticket de cocina, que ahora recibe un motivo opcional (sin él guarda «Cancelado en cocina», como antes).
- S6. Permiso `store:analytics:read`, el mismo de los reportes financieros. Vex lee los mismos endpoints con el token de la persona.
- S7. Se pueden excluir pruebas, masivas o de soporte y automáticas.

**Archivos críticos.** `analytics/sale-reversals.controller.ts`, `analytics/services/sale-reversals/*`, `analytics/utils/reversal-reason.util.ts`, `reporting.tools.ts`; en el frontend `analytics/pages/financial/sale-reversals.*`, `reason-chips`, `cancel-reasons.constant.ts` y los cuadros de cancelar y devolver.

## Tasks

- [x] T1 Lectura, agrupaciones, señales y Excel (backend) con pruebas.
- [x] T2 Pantalla con pestañas y filtros.
- [x] T3 Motivos con lista en cancelar y devolver.
- [x] T4 Vex y CI.

## Log

- 2026-12-23. Contra la base local (solo lectura, tienda de restaurante con datos de prueba): devoluciones iguales a «Reembolsos» (38 por $21.357.615) y las 133 órdenes canceladas del período; un año completo se lee en menos de medio segundo.
- 2026-12-23. El costo de un plato sale de los insumos que la receta descontó al enviarlo a cocina (`inventory_transactions`), porque la línea de venta casi nunca lo guarda. Sin dato dice «Sin registro», nunca $0.
- 2026-12-23. Cocina cuenta lo que pasa por cocina y lo que ya se había entregado; lo demás está en Cancelaciones.
- 2026-12-23. Revisión 1: al cancelar una venta pagada, su pago queda `cancelled`; el reporte lo lee si se recibió (`paid_at`) o si una devolución lo enlaza. «Masivas» usa una ventana móvil de 2 minutos. La API sigue aceptando «Otro» a secas: el detalle se exige en pantalla.
- 2026-12-23. Revisión 2: el tablero de cocina pide el motivo. Los textos que escribe el sistema (cocina, vaciar el carrito del POS, automáticas) no cuentan como motivo repetido. «Cancela mucho más que el resto» compara con todo el período aunque se filtre por persona o motivo; si solo una persona canceló, aparece cuando alguien más vendió o cobró en esas ventas. Vex no descarga los reportes contables: exigen elegir el período fiscal, así que envía al módulo de Reportes.
- 2026-12-23. Revisión 3: los cargos a habitación salen de las cancelaciones, también los antiguos. Una reserva de hotel cancelada conserva su motivo. El costo de cocina reparte todo lo enviado, aunque parte se cancelara antes del período. «Limpieza» solo marca soporte cuando habla de datos u órdenes. Pendiente aparte: cancelar una atención de estación y las compras en línea que fallan por inventario o cupo no dejan registro en el historial, así que salen «Sin registro».
- 2026-12-24. Revisión 4: las noches anuladas al cambiar una reserva salen del reporte. Un plato listo dentro de un ticket a medias cuenta como listo: el registro de la cancelación guarda `kitchen_ready` en su `payload` (sin eventos nuevos ni migración). Lo cancelado antes de este cambio no se puede recuperar. Tampoco lo guarda una línea «Por entregar» ya lista cuando se cancela la orden entera. El aviso de «Otro» queda bajo el motivo, en el cuadro de cancelar.
