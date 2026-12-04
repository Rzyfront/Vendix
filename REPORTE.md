# REPORTE — La nota informal de la mesa llega a cocina

Rama `feat/notas-mesa-a-cocina` (desde `origin/develop`). Decisión de Rafael del 4-dic, opción A.

## Historia de usuario

**Como** mesero de un restaurante en Vendix, **quiero** que la nota informal que escribo en la mesa
(«Notas de la mesa», QUI-898) llegue a cocina **para que** quien prepara vea el contexto de la mesa
(cumpleaños, sin afán, cliente en silla de ruedas…) sin que esa nota se cobre ni salga en la factura.

### Pasos para probarlo en pantalla

1. Abre una mesa en **Mesas**, agrega un plato preparado y escribe en «Notas de la mesa»:
   `Cumpleaños: sacar el postre con una vela`. Guarda.
2. Pulsa **Enviar a cocina**.
3. **KDS**: la tarjeta del ticket muestra, junto a la mesa, una píldora `Mesa: Cumpleaños: sacar el…`.
   Al pasar el mouse (o tocarla en pantalla táctil) aparece el tooltip con la nota completa.
   Tocar la píldora no abre el detalle. Abre el detalle del ticket: la píldora está en el bloque «Mesa».
4. **Comanda impresa** (Imprimir ticket de cocina): en el bloque de notas aparece
   «Nota de la mesa» con el texto, con el mismo formato que «Nota de la orden».
5. **Producción / Planta**: si el plato genera una orden de producción ligada a esa venta, la tarjeta del
   día y el bloque «Pedido de venta» del detalle (Producción y Planta) muestran la misma píldora.
6. Edita la nota de la mesa: el KDS muestra el texto nuevo en el siguiente refresco del ticket.
7. Cobra la mesa: la factura y el recibo POS **no** muestran la nota de la mesa; el total no cambia.

### Criterios de aceptación

- Una mesa con nota informal muestra la píldora en: tarjeta KDS, detalle KDS, tarjeta del día de
  Producción, detalle de Producción y detalle de Planta; la comanda impresa trae «Nota de la mesa».
- Una mesa sin nota (o solo espacios) no muestra píldora ni bloque vacío.
- La nota no aparece en factura, recibo POS ni afecta totales, inventario o precios (QUI-898 intacto).
- La tarjeta de la mesa ya no dice «ni van a cocina»: ahora dice «No se cobran; cocina las ve con el pedido».

## Qué cambia (notas técnicas)

- **Sin copiar datos.** `kitchen_tickets` no tiene columna `notes` (agregarla exige migración) y
  `orders.notes` se imprime en la factura y el recibo POS del cliente. Por eso la nota se **lee** de la
  última sesión de mesa de la orden (`orders → table_sessions`, `opened_at desc`, `take 1`), igual que
  el KDS lee hoy `orders.notes` en vivo. Sin migración y sin tocar el alta de la orden (la orden de mesa
  nace sin `notes`, así que no hay duplicado).
- Backend:
  - `kitchen-fire/kitchen-table-note.util.ts` (nuevo): select compartido y `tableNoteFrom`.
  - `KITCHEN_TICKET_INCLUDE` trae la sesión; `signTicketPayload` la aplana a `order.table_note`
    (snapshot, REST y todos los SSE pasan por ahí).
  - Comanda impresa: `document.table_note`; el compositor la pinta como bloque «Nota de la mesa»
    solo si `is_kitchen_ticket`.
  - Producción: `getDetail().sale_order.table_note` (también lo usa Planta) y `findDay().cards[].table_note`.
- Frontend: componente compartido `app-table-note-pill` (icono `notebook-pen`, ≤24 caracteres +
  tooltip `app-tooltip`), usado en tarjeta KDS, detalle KDS, `production-sale-lines` (Producción y Planta)
  y lista del día.

## Verificación

Backend (jest isolated, una ruta por vez, con heavy-lock):

| Spec | Resultado |
| --- | --- |
| `kitchen-fire/kitchen-table-note.util.spec.ts` (nuevo) | 4/4 |
| `kitchen-fire/kitchen-fire-table-note.spec.ts` (nuevo; RED observado sin la proyección) | 1/1 |
| `print-formats/providers/__tests__/kitchen-ticket.provider.spec.ts` (+4) | 13/14 — el fallo es **preexistente** en develop (`DEAD_ITEM_STATES` ahora incluye `expired`, el test espera 2 estados) |
| `production/production-orders-table-note.spec.ts` (nuevo) | 1/1 |
| `production/production-orders.service.spec.ts` | 89/89 |
| `production/production-orders-day.spec.ts` | 27/27 |
| `kitchen-fire/kitchen-fire.service.spec.ts` | 126/126 |
| `kitchen-fire/kitchen-fire-addons.spec.ts` | 24/24 |

Frontend (`ng test` JIT, una ruta por vez; JIT no tipa plantillas, lo cubre CI):

| Spec | Resultado |
| --- | --- |
| `shared/components/table-note-pill/table-note-pill.component.spec.ts` | 4/4 |
| `kds-ticket-card.table-note.spec.ts` | 2/2 |
| `kds-ticket-detail-modal.table-note.spec.ts` | 2/2 |
| `production-sale-lines.table-note.spec.ts` | 2/2 |
| `production-day-list.table-note.spec.ts` | 2/2 |

Sin servidor dev, Docker, E2E ni móvil (por instrucción).

## Coordinación con #1619 (`feat/notas-siempre-visibles`)

#1619 se mergeó a develop antes que esta rama; aquí se rebasó sobre él. Conflictos resueltos conservando
ambos lados: `production-orders.service.ts` y su spec (`sale_order.notes` + `sale_order.table_note`;
`order_notes` + `table_note` en la tarjeta del día) y `production-order.interface.ts`. Tras el rebase se
volvieron a correr los specs de backend y frontend de ambas ramas en esas vistas: verdes
(`production-orders.service.spec` 89/89, `production-orders-day.spec` 28/28, `kitchen-fire.service.spec`
128/128, `*.table-note.spec` y los `*.notes.spec` de #1619 en día y detalle KDS).

Risk: none (solo campos opcionales nuevos en payloads de lectura; sin migración ni datos mutados; la
sesión se lee por la FK `order_id` de una orden ya filtrada por tienda).
