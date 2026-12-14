# Flujos · disparadores en la paleta y en el lienzo + disparo real (QUI-1252)

Objetivo: que quien arma un flujo vea, busque, agregue, configure y quite sus disparadores desde la biblioteca y el lienzo, y que esté probado que un flujo publicado se dispara con WhatsApp y con una venta.
Rama: `feat/flujos-disparadores-paleta` (desde `origin/develop` 8927187c42). Entrega: un PR (lo abre el encadenador). Runner: jest backend (`scripts/buildcheck.sh --test <spec>`), Karma `ng test --include` frontend, ambos dentro de `heavy-lock.sh`.

## Historia de usuario

Como dueño o administrador de una tienda en el editor de Flujos (escritorio o celular), quiero ver los disparadores en la biblioteca de nodos, agregarlos al flujo con un clic o arrastrándolos, verlos en el lienzo como el inicio del flujo y configurarlos al seleccionarlos, para saber y decidir qué inicia cada flujo; y quiero que un flujo publicado de verdad arranque cuando me escribe un cliente por WhatsApp o cuando se hace una venta.

Pasos en pantalla:
1. Flujos → abrir un flujo → pestaña «Lienzo» → abrir «Biblioteca de nodos».
2. La primera categoría, «Disparadores», lista los disparadores agrupados (Generales, WhatsApp, Ventas, Clientes, Inventario, Reservas, Facturación, Compras y proveedores, Caja, Gastos, Contabilidad, Personas y nómina, Documentos). Buscar «venta» o «whatsapp» los filtra.
3. Clic (o arrastrar al lienzo) en «Mensaje de WhatsApp recibido»: aparece un nodo disparador a la izquierda de la etapa inicial, unido a ella con una flecha, y queda seleccionado; el panel de propiedades muestra su configuración (filtros de chat, silencio, llenado de campos). El mismo disparador en la paleta queda «Ya está en el flujo».
4. «Quitar disparador» lo saca del flujo y del lienzo. El panel «Disparadores» de abajo refleja lo mismo.
5. Con «Diseñar con Vex» abierto, los disparadores siguen en el lienzo y al tocar uno su configuración se abre debajo del lienzo.

## Specs

- S1 · Paleta: categoría «Disparadores» primera, con nodos reales (no un texto), buscables, arrastrables o con clic, agrupados por área con nombres en español: Manual, Formulario público, Horario/programado, Webhook, Correo, Fecha de un registro, WhatsApp (mensaje recibido), Ventas (venta creada, venta pagada, cambio de estado), Clientes (cliente nuevo, PQR), Inventario (stock bajo, ajuste, traslado), Reservas, Facturación, Compras, Caja, Gastos, Contabilidad, Personas y nómina, Documentos; construidos desde `WORKFLOW_EVENT_CATALOG` y los tipos de `WorkflowTriggerDef`. Respeta permisos y plan como el resto de la biblioteca (`libraryItemState`).
- S2 · Agregar: un disparador se guarda en `triggers[]` (mismo modelo, sin cambio de esquema). Duplicados sin sentido no se permiten (los mismos que rechaza el validador: un formulario público, un webhook, un correo, un disparador por evento, hasta `WORKFLOW_LIMITS.maxSchedules` horarios); el ítem queda deshabilitado con el motivo. «Inicio manual» siempre está y no se quita (igual que hoy en el panel).
- S3 · Lienzo: los disparadores se ven como nodos de inicio a la izquierda de la etapa inicial, conectados a ella. Al seleccionar uno se abre su configuración (la misma de hoy: `map`, filtros de WhatsApp, horario, webhook, correo, fecha de registro). Se puede quitar.
- S4 · Panel de abajo sincronizado (mismo store) y disparadores visibles y editables con Vex abierto.
- S5 · Cada evento del catálogo tiene emisor real (spec que lo garantiza). Si falta, se emite aditivo o se oculta, y se anota.
- S6 · Disparo real con specs: `whatsapp.message_received` → outbox → despachador → instancia; venta POS `order.created` y `order.paid` → instancia; el evento de la tienda A no dispara flujos de la tienda B.
- S7 · Sin regresiones: las definiciones existentes abren, validan y disparan igual. Multi-tenant intacto. Nunca `apps/mobile`.

Archivos críticos: `editor/components/library/*`, `editor/components/canvas/*`, `editor/components/triggers-panel.component.ts`, `editor/workflow-editor.store.ts`, `editor/workflow-editor-page.component.ts`; backend `engine/workflow-trigger.*`, `payments.service.ts` (solo payload), `orders.service.ts` (solo payload).
Se reutiliza: `WORKFLOW_EVENT_CATALOG`, `libraryItemState`, `TriggersPanelComponent` (vista enfocada), `TriggerWhatsappConfigComponent`, kit `workflow-test-kit`, `WorkflowTriggerFanout`, `WorkflowOutboxDispatcher`, `WorkflowWhatsappTriggerService`.

## Tasks

| ID | S# | Ruta | Estado | Commit |
| --- | --- | --- | --- | --- |
| T1 | S5, S6 | inline | hecha | f8531d84d4 |
| T2 | S1, S2 | inline | hecha | 3094f8bb7e |
| T3 | S1, S2 | inline | hecha | 3094f8bb7e |
| T4 | S2, S3, S4 | inline | hecha | 3094f8bb7e, 3bcb2788b3 |
| T5 | S7 | inline | hecha | f8531d84d4, 3bcb2788b3 |

- T1 backend: spec de emisores por evento, spec de disparo real (WhatsApp con el servicio real de selección, venta POS created/paid, aislamiento), `channel` en el `order.created` del POS y del panel.
- T2 modelo puro de disparadores (`trigger-library.utils.ts`) + spec.
- T3 biblioteca: ítems de disparador agrupados, estado «Ya está en el flujo», búsqueda por área + specs.
- T4 lienzo, selección, propiedades del disparador, vista enfocada del panel, modo Vex + specs.
- T5 lista `--include` de Karma en CI con los specs nuevos.

Ruta: todo inline. Motivo: unidades dependientes (T3/T4 usan T2) y el backend es corto; no hay escritores paralelos con valor.

## Log

- L1 (2026-12-14, Rafael vía Aurora, encargo QUI-1252): «en la colección de nodos no aparece ningún disparador; hoy ningún flujo lo dispara nada». Ver `TICKET.md` / `LINEAR.md` del encargo.
- L2: Mapa. Los 30 eventos del catálogo tienen `recordTriggerEvent` en algún servicio. El POS (`processPosPayment`) emite `order.created` (sin `channel`) y `order.paid` (no en abonos). `order.paid` solo existe en el POS: el pago posterior de una orden (panel, Wompi, contra entrega, cartera) no lo emite; esos caminos sí emiten `order.status_changed` vía `updateOrderState`. Decisión: no se amplía `order.paid` a esos caminos en este PR (dominio de dinero, muchos caminos); la paleta lo dice y queda en PARA RAFAEL.
- L3 (evidencia T1): `payments.service.spec -t 'QUI-1252'` RED (faltaba `channel`) → GREEN 17 passed; `workflow-trigger.real-fire.spec` 10/10; `workflow-trigger.emitters.spec` 3/3.
- L4 (evidencia T2–T5): Karma de los 8 specs del cambio (trigger-library.utils, node-library.utils, workflow-node-library.component, canvas.utils, workflow-canvas.triggers, triggers-panel, trigger-properties, workflow-editor.store): 110 casos, 1 fallo del propio test (la palabra «Cuando» también está en «Cuándo calla la IA») → aserción por etiqueta del selector → triggers-panel 5/5.
- L5 (decisiones): manual siempre visible y no removible; nodos disparador en columna derivada (sin `ui`, sin cambio de esquema); duplicados → se selecciona el existente («En el flujo»); horarios bloqueados al máximo; «Fecha de un registro» abre su sección (`record_date:new`); panel de abajo intacto y sincronizado por el mismo store; con Vex la configuración va debajo del lienzo. Detalle en REPORTE.md del encargo.

