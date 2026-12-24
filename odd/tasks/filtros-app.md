# Filtros en las listas del panel (T6, segunda parte)
Objetivo: llevar el panel adaptable, los selectores con búsqueda y el calendario con hora a las listas de Vendix. Rama `todo/filtros-app`, un PR a `develop`. Tests: `npm run buildcheck:test -- src/<ruta>.spec.ts` y karma con `--include`, siempre con `heavy-lock.sh`.

## Specs
Historia: Como administrador de una tienda, quiero filtrar cualquier lista con un panel corto, selectores con búsqueda y un rango «Desde – Hasta» con hora, para encontrar justo los registros de ese momento.
- S1. «cuando son pocos, una columna; cuando son varios, dos o tres columnas en un viewport»: toda lista con filtros usa el panel adaptable; pantalla completa en celular.
- S2. «en los filtros rápidos tener selectores con búsqueda bien definidos»: los selectores con más de 8 opciones traen buscador.
- S3. «selección de rangos de fecha inicial y final [...] con hora inicial y hora final»: las listas con fecha usan el calendario de rango. Hora solo donde el dato tiene hora; si es una fecha sin hora, días completos.
- S4. «El servidor debe filtrar de verdad por hora donde aplique», en la zona de la tienda y con el último día incluido.
- S5. «Los filtros se conservan al volver (QUI-1331)».
- S6. «No agregues filtros que nadie pidió» y «CERO regresiones»: valores por defecto, filtros guardados y enlaces de antes siguen funcionando.

## Tasks
- [x] T1 (S1, S2) piezas comunes: barra de listas, posición en tableta, rangos con un solo extremo. Inline. `dfed4b00b9`
- [x] T2 (S4) ayuda común del servidor `localInstantFilter` y listas que comparaban en UTC. Inline. `0807583ddd`
- [x] T3 (S3) listas con fecha: calendario. Inline. `adb0fd2652`
- [x] T4 (S5) Compras, Pagos y Clientes conservan los filtros al volver del detalle (`ListUrlStateService`). Inline.
- [x] T5 pruebas y CI. Inline.
- [x] T6 (S3, S4) auditoría final: Compras por día aunque la orden no tenga hora; calendario en lotes, billetera, alta de clientes, anuncios, libro auxiliar, registro de Vex y súper admin. Inline.
- [x] T7 (S5) Cotizaciones, Remisiones, Rutas, Proveedores y Miembros conservan los filtros. Inline.
- [x] T8 (S3, S4, S5, S6) corrección 1 de la revisión: Movimientos de la organización filtra y pagina en el servidor; Cajas pagina; Avisos de pago, Bitácora de accesos, Experiencias de compra y «Cancelar» de membresía conservan los filtros. Inline.
- [x] T9 (S3, S4) corrección 2 de la revisión: el rango acepta sólo «Desde», sólo «Hasta» o ambos, con hora opcional; órdenes sin hora siempre en su día; hora en «Fecha de alta» de clientes. Inline.

## Log
- L1 (23-dic): encargo `filtros-app` (T6 de DECISIONES.md); las piezas compartidas vienen de #2095.
- L2: S5 ya se cumplía en Productos y Órdenes (URL) y en Facturas y Asientos (estado en memoria). Producción de planta queda igual: su prueba fija que solo la planta va en el enlace (QUI-1065).
- L3: no se probó en pantalla; el servidor de desarrollo está prohibido en este encargo.
- L4: `purchase_orders.order_date` mezcla instantes y fechas sin hora, igual que `invoices.issue_date`: las dos usan `mixedDateFilter`.
- L5 (23-dic, revisión 1, 84/100): la búsqueda del servidor de Movimientos de la organización usaba columnas que no existen y sumaba tienda y búsqueda en un mismo OR; ahora busca por producto, SKU, motivo y notas, y todo se cumple a la vez.
- L6: queda para Rafael el rango con un solo extremo («Caduca hasta») y si «conservar al volver» aplica a las listas que este PR no tocó.
- L7 (23-dic, T30 de DECISIONES.md, Rafael): «Sí, claro, debe tener ambas, para dar mayor configurabilidad al uso de los filtros. Y con hora de inicio y fin.» Resuelve el rango de L6.
- L8: un filtro opcional acepta un solo extremo; siguen cerrados (`requireBothEnds` o sin «Limpiar») panel principal, resumen de tiendas, disponibilidad de prestadores, asistente de remisiones, analíticas y reportes.
