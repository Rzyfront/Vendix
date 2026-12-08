# Estaciones · PR-B — entrega y cocina como en mesa (QUI-1192) + UI ordenada (QUI-1191)

Objective: items of a station attention are pending delivery until «Entregar», kitchen items follow the table fire → KDS → ready → deliver flow, and the stations UI is ordered and clean. Branch `fix/estaciones-ui-entrega` from `origin/develop` 8fa1a1b59 (PR-A #1786 merged). Delivery: single PR to develop. Test runner: backend jest isolated config, frontend `ng test` one spec, each through `~/.openclaw/workspace/scripts/heavy-lock.sh run --`.

## Specs

User stories and acceptance criteria are quoted from `TICKETS.md` (Rafael, 7-dic). Technical notes follow each spec.

### S1 · QUI-1192 — delivery and kitchen flow like the table
Como personal que atiende una **estación de servicio**, quiero que, igual que en la **mesa**, los ítems que agrego queden **pendientes de entrega** hasta que yo los marque como entregados, y que los platos que van a cocina sigan el mismo flujo de **envío a cocina, preparación y entrega**, para saber siempre qué se pidió, qué se preparó y qué se entregó de verdad.

Pasos en pantalla: 1) abrir una atención en una estación; 2) agregar una gaseosa (producto sin cocina) y un plato preparado; 3) la gaseosa aparece «Por entregar» con botón «Entregar»; el plato aparece «Sin enviar» con «Enviar a cocina»; 4) enviar el plato: aparece en el KDS con el chip «Estación <nombre>»; 5) en el KDS: iniciar → listo; la atención muestra «Listo» y habilita «Entregar»; 6) entregar ambos: cada fila muestra «Entregado · hora · quién»; 7) el resumen arriba de la lista cuenta pendientes / en preparación / entregados.

- S1.1 «Agregar un ítem en la estación lo deja **pendiente de entrega**, no entregado.»
- S1.2 «El botón **"Entregar"** marca el ítem como entregado y deja registro.» (quién y cuándo)
- S1.3 «Un ítem de cocina/producción agregado en una estación llega al **KDS** y recorre envío → preparación → listo → entrega igual que desde una mesa.»
- S1.4 «Los ítems que no van a cocina saltan directo a "pendiente de entrega".»
- S1.5 «Se puede ver de un vistazo qué está pendiente, en preparación y entregado.»
- S1.6 «El cobro y el anticipo de la estación siguen funcionando igual (incluida la regla de recarga, ver QUI-1189).»
- S1.7 «Las mesas no cambian (prueba de no regresión).»

Notes (reuse, no duplication):
- Delivery fact: `order_items.delivered_at` / `delivered_by_user_id`, written only by `OrderFlowService.deliverOrderItem` (idempotent, kitchen gate, stock commit). New station shim `PATCH /store/service-sessions/:id/items/:itemId/deliver` mirrors `TableSessionsService.markItemDelivered` (session active + item belongs to the attention, then delegate).
- Kitchen: the station order line gets `skip_kds` / `fulfillment_destination` from the same matrix as the table (`resolveLineDestinations`, QUI-999). Fire uses the existing `POST /store/kitchen-fire` (+ preview) and `app-kitchen-confirm-modal`, like the table page.
- KDS origin: the ticket payload carries `order.service_session.station.name`; the KDS card, detail modal and printed comanda label it «Estación <nombre>» and treat it as a served ticket (no «PARA LLEVAR», delivered by staff like a table). The kitchen deliver guard that protects an open table session protects an open station attention too.
- Frontend: the pure item-state rules of the table page (kitchen status, can deliver, hints) move to a shared util used by both pages; table behavior unchanged.
- Rental / extension lines (`service_line_kind`) are time, not items: no delivery state.

### S2 · QUI-1191 — stations UI ordered and clean
Como personal que atiende una **estación de servicio**, quiero que la pantalla de la estación muestre los datos **ordenados, alineados y completos**, para atender sin confundirme ni perder información.

Pasos en pantalla: abrir `/admin/services/stations` en escritorio y en celular; revisar tarjetas de estación (nombre, cliente, tiempo, montos); abrir una atención (`/admin/services/stations/session/:id`) y revisar cabecera, ítems, anticipo, saldo y acciones.

- S2.1 «Ningún dato se corta, se monta ni se sale de su contenedor en escritorio ni en celular.»
- S2.2 «La información sigue un orden claro y el mismo en todas las estaciones.»
- S2.3 «Montos alineados y con formato de moneda uniforme.»
- S2.4 «Usa los componentes y estilos del sistema de diseño (iconos del sistema, cero emojis).»
- S2.5 «Capturas de antes y después en escritorio y celular dentro del PR.»

Notes: design pass with Fable (authorized exception, one session) after S1 is committed; Fable touches only templates, styles and presentational components. Hierarchy: customer, time, items, balance/deposit first; secondary after.

### Decisions taken (business doubts resolved with the conservative option)
- D1. Kitchen flow only where the table has it: store with the restaurant industry (same `storeIsRestaurant` gate as the fire). Elsewhere a prepared product is delivered directly (same as `deliverOrderItem` today).
- D2. A line already sent to the kitchen or already delivered cannot be removed from the station account (the table cancels such lines with the reuse/waste modal; that flow is out of scope here). The button stays visible but disabled with the reason.
- D3. Charging does not require every item delivered (same as the table).
- D4. No migration: every needed column exists (`delivered_at`, `delivered_by_user_id`, `skip_kds`, `fulfillment_destination`, `kitchen_tickets.order_id`, `orders.service_session_id`).
- D5. Lines added before this change have no delivery stamp: they show as «Por entregar» (honest: nobody recorded the delivery).
- D7. Stock reservation at add time is unchanged (physical tracked products only); a stock/batch dish is committed at delivery by the shared `deliverOrderItem` seam, same as before at charge.
- D8. In the KDS, a station ticket is a served ticket (like a table): no «PARA LLEVAR» badge and the board cannot deliver it while the attention is active; the station staff delivers it.
- D6. Before/after captures: only if they can be produced without a heavy dev server; otherwise the PR describes the visual changes. Resolved in r1: produced without dev server (karma renders the real components with mocked data, Playwright + system Chrome shoots at 1440/390 px); saved in `odd/tasks/estaciones-ui-entrega-capturas/`.
- D9 (review r1). Cancelling or marking no-show an attention with a line already sent to the kitchen or delivered is refused (STATION_006): what was served is charged and the attention finalized. Checked before any deposit move («Cancelar atención») and again under the order lock. Same rule as removing a line (D2). It applies to every store, kitchen or not: a delivered product already committed its stock, and voiding the account would leave that on a cancelled order with no sale. Kept after review r2 as the conservative option; relaxing it (e.g. charging only what was served) is Rafael's call.
- D10 (review r1). The station uses `lineRequiresKitchen` (mirror of the backend `canDeliverItem` kitchen axis). The table page keeps its own `needsKitchen` (`item_type === 'prepared'`) to leave table behavior unchanged; aligning it is a separate change.
- D11 (captures r1). Station cards keep ONE QR access (header icon, same in every state); the duplicated footer QR button was removed. A long station name wraps to two lines instead of being cut with «…».

## Tasks

| ID | Specs | Route | Status | Commit |
| --- | --- | --- | --- | --- |
| T1 | S1 backend: line destination on add, deliver shim, remove guard, findOne item state + `kitchen_enabled`, KDS origin (include, deliver guard, print), tests | inline | done | (T1+T2 commit) |
| T2 | S1 frontend: shared item-state util (table delegates), station item list with delivery/kitchen state, fire modal, deliver, live KDS, summary, KDS card/detail origin label, tests | inline | done | (T1+T2 commit) |
| T3 | S2 design pass (Fable, one session) + review of its diff | Fable exception | done | (design commit) |
| T4 | Blind review gate ≥95 (Opus, new process each round), PR, CI, merge | inline | in progress (r1 80, r2 89 fixed) | 315cd0353, e7c7cc488, r2 commit |

## Log

- L1 (2026-12-08, Rafael via brief): «Estaciones · PR-B — UI ordenada (QUI-1191) + entrega y cocina como en mesa (QUI-1192) … A. QUI-1192 — ítems pendientes de entrega y KDS igual que en mesa (backend + frontend web) … B. QUI-1191 — UI de estaciones ordenada y bonita (frontend web) … Primero deja funcionando A, después haz B … Pasada de diseño con Fable (EXCEPCIÓN autorizada por Rafael SOLO para esto) … Gate: revisión ciega ≥95/100 sin P0/P1, rondas SIN máximo … merge squash a develop.»
- L2: exploration (one read-only explorer): delivery and fire are order-level and generic; table page logic is inline in a 2350-line page; station lines never set `skip_kds`/`fulfillment_destination`; KDS origin only knows tables.
- L3: T1 backend written (line destination on add, `deliverItem` shim + `PATCH :id/items/:itemId/deliver`, remove guard, findOne `kitchen_enabled` + item service state, KDS include/guard, printed comanda). T2 frontend written: shared `kds/utils/order-item-service-state.util.ts` + `kitchen-mutation-error.util.ts` (table page delegates, behavior unchanged), `app-session-items-panel` (station lines, fire modal, deliver, live KDS, summary), KDS card/detail «Estación» origin.
- L4: specs (heavy-lock, one at a time): backend `service-sessions.delivery.spec.ts` 13/13.
- L5: specs (heavy-lock, one at a time): backend service-sessions.service 277/277, kitchen-fire.service 132/132, delivery 13/13; frontend order-item-service-state.util 8/8, session-items-panel 11/11, kds-ticket-card.station-origin 4/4, table-session-page 56/56 (no regression), service-session-page 17/17. Scoped backend tsc over the touched files: only environmental errors (shared Prisma client without PR-A's `service_deposits.bank_account_id`, missing `nodemailer`), none in the change. Frontend specs run in JIT with local stubs for `grapesjs` (missing locally); templates are AOT-checked by CI.
- L6: Fable design pass (one session, `claude-fable-5-2`): stations board cards with one header for every state (name/type truncated, status badge + QR), occupied card ordered customer → time → service → account, same structure for paused/free/inactive, status filter scrolls inside its container on 360 px, tokens instead of `red-*`/`emerald-*`/`amber-*`, `app-empty-state` for empty/filtered/error; attention page ordered customer/time → items → balance → deposit → secondary, own time block (start, planned end), rental rows with right-aligned amounts, deposit panel with «Disponible para consumo» first and right-aligned breakdown, items panel with a fixed amount column. Diff reviewed: only in-scope files, every `data-testid`, event and input binding kept (empty states through `app-empty-state` outputs). Checks: scoped AOT `ngc` over the touched components 0 errors (unused `DecimalPipe` imports removed); specs deposit-panel 3/3, session-items-panel 11/11, service-session-page 17/17.
- L7 (D6): before/after captures not produced: no dev server allowed and the Playwright MCP is unavailable in this session; the PR describes the visual changes (pending for Rafael).
- L8 (review r1, Opus blind, 80/100, NOT APPROVED): P2 cancel/no-show left KDS tickets alive and delivered stock on a cancelled order → D9; P2 «Entregar» error showed Angular's technical text → `kitchenMutationErrorText` handles raw `HttpErrorResponse` via `extractApiErrorMessage` (spec now throws a real 409); P2 no captures → D6/D11; P3 duplicated «Se entregó» on simultaneous deliveries and a failed log turning a delivery into an error → the entry is decided under the order lock from the events already written, best-effort with logger; P3 `needsKitchen` third copy → D10. Specs: delivery 19/19, service-sessions.service 277/277 (guard isolated where its own tests cover it), util 9/9, session-items-panel 11/11, table-session-page 56/56; scoped backend tsc clean in the touched files; scoped AOT `ngc` exit 0.
- D12 (review r2). Station data never cut with «…»: customer, specialist, service, subject, station type and payment method wrap (`break-words`); long codes/URLs use `break-all`. A line cancelled by the kitchen shows like the table: badge, «No se cobra · motivo», amount struck through, no fire/deliver, trash disabled with its reason (keeps the amount column aligned). The summary separates «Sin enviar» (only with kitchen) from «Por entregar».
- L9 (review r2, Opus blind, 89/100, NOT APPROVED): P2 board/attention texts cut with `truncate` → D12; P2 cancelled-in-kitchen line confusing and guards incoherent → D12 + backend `removeItem` refuses a cancelled line with its reason, remove and void guards share one predicate (any KDS row); P3 summary mixed phases → «Sin enviar»; P3 D9 scope → kept and justified; P3 printed comanda untested → provider spec «Estación X»; P3 KDS modal mixed sources → `ticketDisplay()`; P3 in-transaction void re-check untested → delivery spec test. Specs: delivery 21/21, kitchen-ticket.provider 15/15, service-sessions.service 277/277, session-items-panel 13/13, kds-ticket-card.station-origin 4/4, service-session-page 17/17; scoped AOT `ngc` exit 0. Captures regenerated (same data before/after: long names, a cancelled line): overflow 0 at 1440/390.

