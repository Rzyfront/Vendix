# item-cancellation-modal

Modal compartido "Destino del plato" (D.4, CP-pos-order-flows-remediation).
Un solo modal para los dos carriles: detalle de orden y sesión de mesa.

## Uso

```html
<app-item-cancellation-modal
  [isOpen]="cancellationModalOpen()"
  (isOpenChange)="!$event && closeItemCancellationModal()"
  [itemName]="cancellationTarget()?.product_name || ''"
  [showDestination]="preparedFired()"
  [canReuse]="preparedFired()"
  [inFlight]="removingItemId() !== null"
  [serverError]="cancellationError()"
  [currentTotal]="currentTotal()"
  [preview]="cancellationPreview()"
  (confirmed)="submitItemCancellation($event)"
/>
```

- `isOpen` es `model<boolean>` (canal único; no duplicar `isOpenChange`).
- `(confirmed)` emite `{ reason, destination, quantity }` ya validado (3–500 chars).
- QUI-1333 — `[maxQuantity]` (de `partialCancelMaxUnits(item)`, en
  `item-cancellation-units.ts`): con más de 1 muestra el selector de unidades
  (`app-quantity-control`) y «Cancelar todas»; `[(quantity)]` expone lo elegido
  para el preview (`previewItemCancellation(..., cancelUnits)`). El body suma
  `partialCancelFields(item.quantity, quantity)` (`quantity` + `expected_quantity`).
  `[title]` cambia el título para productos que no son platos.
  El padre ejecuta la mutación y reporta errores de red vía `serverError`
  sin cerrar el modal.
- `preview`: `ItemCancellationPreview | null` de
  `previewItemCancellation()` (mismo archivo). `null` = carril sin datos
  por línea: se muestra la nota de total actual en vez del preview.
- QUI-1440 — un producto ya entregado no usa este modal directamente: usa
  `app-delivered-item-cancellation` (`orders/components`), que lo envuelve con
  `[delivered]`, envía la cancelación y pregunta por el sobrante en el contenido
  proyectado `cancellationExtra`.

## Preview (espejo D.4)

`item-cancellation-totals.ts` replica literalmente el recálculo del backend
(`OrderFlowService.cancelOrderItem` / `cancelDeliveredOrderItem`): base viva
sobre líneas activas excluyendo la objetivo, impuesto solo desde
`order_item_taxes[].tax_amount` (nunca `tax_amount_item`), propina
porcentual re-derivada con `Math.round((raw + EPSILON) * 100) / 100`, total
con `max(0, …)`. Módulo puro sin Angular: importable desde specs sin TestBed.
