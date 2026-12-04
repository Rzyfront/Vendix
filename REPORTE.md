# REPORTE · Las notas siempre se ven (KDS, Producción, Planta, programados)

Rama `feat/notas-siempre-visibles` (desde `origin/develop`). Tres commits:
- `816072bb9`: backend de Producción y programados, más tests por canal.
- `bd4e3edd5`: endpoint de Planta y consumo en frontend.
- `ab8f597e4`: vistas de frontend.

## Historia de usuario
Como cocinero o persona de producción en una tienda Vendix (restaurante o manufactura), quiero ver siempre la nota de la orden y la nota de cada producto en el KDS, en Producción, en Planta y en la lista de pedidos programados, para preparar el pedido como lo pidió el cliente, sin importar si entró por POS, e-commerce, mesa o agenda.

### Criterios de aceptación (lo que se ve)
1. **KDS** (`/admin/restaurant-ops/kds`):
   - La tarjeta muestra «Nota de la orden» y la «Nota» de cada plato.
   - El detalle muestra la nota de la orden dentro del bloque «Orden» y la nota de cada plato en su línea.
2. **Detalle de orden de Producción**: el bloque «Pedido de venta» muestra «Nota de la orden» y «Nota:» en cada línea.
3. **Detalle de orden de Planta**: igual que Producción, también en una tienda que solo tiene manufactura.
4. **Lista del día de Producción y Planta**: cada tarjeta de venta muestra «Nota de la orden».
5. **Pedidos programados → Lista de producción**: cada pedido muestra «Nota de la orden», además de la nota de cada producto que ya salía.
6. Sin nota no aparece ningún bloque vacío.

### Cómo probarlo (una orden por canal)
1. **POS**: en una tienda de restaurante, vende un plato preparado con la nota de orden «Para llevar, sin cubiertos» y la nota de producto «Sin cebolla», y cóbralo. Abre el KDS: ambas notas aparecen en la tarjeta y en el detalle, la de la orden dentro de «Orden».
2. **E-commerce**: compra desde la tienda online con la observación «Alergia al maní» y la nota de producto «Sin queso». En el admin, envía el pedido a cocina y verifica el KDS. Si el producto es de producción (torta), abre Producción → detalle: «Pedido de venta» muestra ambas notas.
3. **Mesa / mesa QR**: agrega un plato a la mesa con la nota «Término medio» y dispáralo a cocina. El KDS muestra la nota del plato.
4. **Programado**: crea un pedido programado (POS o checkout) con nota de orden y nota de producto. Ve a Pedidos programados → Lista de producción y confirma que aparecen ambas. Pulsa «Enviar a cocina»: el KDS muestra las dos notas. En Producción → Lista del día, la tarjeta muestra la nota de la orden.
5. **Planta**: en una tienda de manufactura, abre una orden de Planta que nació de una venta con notas. El detalle → «Pedido de venta» muestra la nota de la orden y las líneas con su nota.

## Qué se cambió, por capa

### Backend
- **Canales:** ya persistían ambas notas.
  - POS: `orders.notes` y `order_items.notes`.
  - E-commerce y WhatsApp: `notes` y la nota por ítem.
  - Mesa / QR: la nota por ítem.
  - Programado: hereda las notas del POS o del checkout.
  - El disparo a cocina (`fireOrderItemsInTx`) copia `order_items.notes` a `kitchen_ticket_items.notes`. El KDS lee `order.notes` por include en todas sus lecturas y eventos SSE.
  - No hizo falta corregir ningún canal: solo se agregaron tests que fijan este comportamiento.
- **`ProductionOrdersService.getDetail`:** `sale_order.notes`. Es el detalle de Producción y el de Planta en tiendas de restaurante.
- **`ProductionOrdersService.findDay`:** `order_notes` por tarjeta (lista del día de Producción y Planta).
- **`ScheduledOrderProductionService.productionList`:** `order_notes` por pedido.
- **Nuevo `GET store/manufacturing/orders/:id/sale-detail`:**
  - Usa el permiso `store:manufacturing:orders:read` y el guard `manufacturing_orders`.
  - Reutiliza `getDetail`, que filtra por `store_id`, y devuelve solo `sale_order` y `order_lines`, sin costos.
  - Antes, una tienda solo de manufactura veía el pedido de venta sin nota y sin líneas.

### Frontend
- **`ProductionSaleLinesComponent`** (Producción, su modal y Planta): bloque «Nota de la orden».
- **KDS, detalle del ticket:** la nota de la orden pasa a estar dentro del bloque «Orden». La tarjeta ya mostraba ambas notas.
- **Tarjeta del día de Producción y lista de producción de programados:** «Nota de la orden».
- **Detalle de Planta:** en una tienda sin restaurante usa el nuevo `getSaleDetail`.

### Tests
- **Backend:** los specs se corrieron uno a uno con `jest.isolated.config.js` y un stub de `nodemailer` en `/tmp`.
  - `kitchen-fire.service.spec.ts`:
    - El disparo sin override copia la nota guardada del ítem al ticket. Es el camino común de POS, mesa, programado y envío manual de e-commerce.
    - El snapshot y la lista del KDS traen la nota de la orden y la de cada ítem.
  - `payments.service.spec.ts` (POS), `checkout.service.spec.ts` (e-commerce), `table-sessions.service.spec.ts` (mesa / QR) y `scheduled-order-production.service.spec.ts` (programado: envío sin pisar notas, más la lista de producción): cada canal persiste ambas notas.
  - `production-orders.service.spec.ts` (`getDetail`), `production-orders-day.spec.ts` (`findDay`) y `manufacturing-orders.controller.spec.ts` (`sale-detail`).
  - RED observado antes del cambio en `getDetail`, `findDay`, `productionList` y `sale-detail`.
- **Frontend:** un spec por vista, en Karma JIT:
  - `kds-ticket-card.notes.spec.ts`
  - `kds-ticket-detail-modal.notes.spec.ts`
  - `production-sale-lines.component.spec.ts`
  - `production-day-list.notes.spec.ts`
  - `production-list-page.notes.spec.ts`
  - `order-detail-page.component.spec.ts` (Planta)

## Verificación y pendientes
- Todos los specs tocados pasan, salvo la excepción de abajo.
- **Falla previa en `develop`, no corregida:** `manufacturing-orders.controller.spec.ts › GET stream forwards…` (`this.ordersService.streamFilter is not a function` en el stub del spec). Falla igual en `HEAD`.
- **`ng test --aot` se quedó sin memoria en esta Mac:** las plantillas no se verificaron con AOT localmente. Lo cubre CI.
- **Sin prueba manual en pantalla:** no hay Docker, vhost ni Playwright MCP (falló `npx`).
- **`zoneless-audit.sh`:** sigue fallando por archivos ajenos ya existentes. Ningún archivo tocado aparece marcado.
- **RDD assess:** riesgo `medium`, `review_due: false` (`under_budget`).

## Qué quedó fuera
- **Mesa de staff:** no existe una «nota de la orden» en el flujo de mesa (solo nota por plato). La nota del cierre por POS sí llega al KDS.
- **Nota del plato fijada al disparar:** si alguien edita `order_items.notes` después del disparo, el ticket no se actualiza. La excepción es la edición de nota en mesa, que sí sincroniza el ticket pendiente.
- **Impresión del ticket de cocina** (`kitchen-ticket-print.service.ts`): no imprime notas. No es una vista. Se sugiere como seguimiento.
- **Endpoint legacy `processPaymentWithOrder`** (`createOrderFromPaymentData`): no guarda notas, y su DTO tampoco las recibe. No es un canal de cocina.
- **Listas de Planta (`ORDER_INCLUDE`):** sin nota. Las vistas de detalle y del día sí la muestran.
- Sin migraciones.

Risk: none. Solo cambios aditivos en las respuestas y un endpoint de lectura nuevo que reutiliza el permiso y el guard de Planta, con filtro por `store_id`.
