# KDS — Kitchen Display System (restaurant-ops)

Tablero de cocina en tiempo real (SSE) y gestión de estaciones/turnos de QUI-651.

- **Board:** `pages/kds-board-page/` — tablero de 5 columnas (pendientes, en
  preparación, listos, entregados, cancelados) alimentado por SSE + snapshot.
- **Configuración:** `pages/kds-manage-page/` — estaciones de preparación,
  historial de turnos, detalle de movimientos y resumen de consumo.
- **Servicios:** `services/` — `KdsSseService`, `KitchenTicketsService`,
  `KdsStationsService` (estaciones + turnos + consumo).
- **Rendimiento (QUI-1329):** `components/kds-ticket-list/` monta solo lo que se
  ve; `KdsClockService` es el único reloj; `KdsSseService` guarda completos los
  activos y los cerrados recientes, y el resto del día como índice (`closed`).
- **Confirmar cada cambio de estado (QUI-1457, QUI-1504):** `components/kds-status-confirm-modal/`.
  Ajuste de la tienda `restaurant.kds_confirm_status_change` (ausente = encendido), que
  llega en la foto y en `settings.updated`. Al confirmar se cierran la ventana y el
  detalle sin esperar al servidor; lo que no se guarda queda avisado en el tablero con
  «Reintentar» (`unsavedChanges`). `kitchen-confirm-modal` es otra cosa: enviar
  a cocina desde el POS, la mesa o la estación.
- **«Qué se entrega desde cocina» (QUI-1505):** `restaurant.kds_deliverable_types`, un
  interruptor por tipo (ausente = lo de siempre: todo menos mesa). La regla vive solo en
  `utils/kds-deliverable-types.ts` (tres copias idénticas, vigiladas por el spec del
  backend) y se aplica en `utils/kds-item-progress.util.ts`: tarjeta, detalle, orden y voz.
  Es solo de la pantalla: no cambia permisos y el servidor no rechaza por ella.
- **Tipos:** `interfaces/kds-station.interface.ts`, `kitchen-ticket.interface.ts`,
  `fire-preview.interface.ts`.

## Invariante de producto — ADR-10: el KDS nunca muestra dinero

> **Regla (usuario, 2026-08-29):** "el KDS nunca muestra dinero (ADR-10) — en
> cocina solo cantidades de insumos; no reintroducir precios/costos/gastos/ganancias
> en esta superficie por ningún PR."

Consecuencias que ya están aplicadas (C.6):

- El resumen de consumo por turno y el historial de movimientos son **solo
  cantidades por insumo**. No transportan `total_cost`/`unit_cost` ni ningún otro
  campo monetario.
- El payload backend de `consumption-summary` / `consumption-history` **no envía**
  dinero (tampoco el snapshot `summary` de los turnos cerrados servido por
  `GET /store/kds-sessions`).
- Las superficies de cocina (board + detalle de turno) nunca pintan una cifra en
  pesos. El costo de insumos por turno se retiró **sin sustituto** de esta
  superficie: la regla dura del usuario es más fuerte que el interés de un
  supervisor de ver costos desde cocina. Donde sí puede consultarse es en la capa
  de analítica/reportes (bajo un permiso que cocina no tiene).

**No reintroducir** `total_cost`/`unit_cost` (ni precios, costos, márgenes,
gastos o ganancias) en el render ni en el payload de ninguna superficie KDS. Si
un PR futuro agrega dinero al KDS, está violando ADR-10.
