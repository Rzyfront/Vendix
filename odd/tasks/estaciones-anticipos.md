# Estaciones · PR-A — bugs de anticipo (QUI-1189, QUI-1193, QUI-1194, QUI-1195 + QUI-1190)

Objective: station deposits behave the same from every origin (agenda, POS, station), are collected with the reusable payment modal, and live on the order. Branch `fix/estaciones-anticipos` from `origin/develop` (13e1ef800). Delivery: single PR to develop. Test runner: backend jest isolated config, frontend `ng test` JIT one spec, each through `~/.openclaw/workspace/scripts/heavy-lock.sh run --`.

## Specs

User stories and acceptance criteria are quoted from `TICKETS.md` (Rafael, 7-dic). Technical notes follow each spec.

### S1 · QUI-1189 — agenda booking + station in «recargar» mode
Como dueño de una tienda con una **estación que exige anticipo obligatorio**, quiero que, cuando se consuman ítems dentro de la estación y el anticipo se acabe, el sistema **obligue a recargar** el dinero antes de seguir pidiendo, **también cuando la estación se reservó desde la agenda**, para no entregar más de lo que el cliente ya pagó.

Pasos: 1) estación con anticipo y «al agotarse el anticipo: recargar»; 2) reserva desde la agenda de un servicio con esa estación, con anticipo; 3) iniciar la atención desde la reserva y agregar consumo hasta superar el anticipo; 4) esperado: bloquea al superar el anticipo y pide recargarlo.

- S1.1 «Una atención que nace de una reserva de agenda respeta la regla "recargar" de su estación: no deja pasar el consumo por encima del anticipo recibido y pide la recarga.»
- S1.2 «La recarga se puede hacer desde la propia reserva/atención y, después de recargar, se puede seguir.»
- S1.3 «Las estaciones con "cobrar la diferencia al final" siguen funcionando igual.»
- S1.4 «Prueba automática del caso reserva de agenda + estación en modo recarga.»
- S1.5 (UI) When the backend refuses an item for an exhausted deposit (`SERVICE_DEPOSIT_007`), the session page opens the recharge modal with the shortfall instead of only showing a toast.

Notes: root cause `service-sessions.service.ts` — a booking with a price is `chargesRental` (QUI-1166) and the session is created without `deposit_policy` / `deposit_exhausted_policy` (≈L605), so the check in `addItems` (≈L2506) and the budget write (≈L783) are skipped. Fix: copy the deposit rules for booking sessions too and count, as the deposit received, what the booking already prepaid (booking-order prepayment) plus received deposits.

### S2 · QUI-1193 — POS booking of a station with deposit
Como cajero en el **punto de venta (POS)**, quiero que, al vender un servicio y reservarle una **estación que exige anticipo**, el POS me **cobre ese anticipo** dentro del mismo flujo, para poder dejar la reserva hecha sin importar si el servicio es gratis o tiene costo.

Pasos: 1) estación con anticipo obligatorio; 2) POS: agregar un servicio que usa estación; 3) agendarlo y elegir esa estación; 4) esperado: el POS muestra el anticipo de la estación y lo cobra; la reserva queda hecha con el anticipo registrado.

- S2.1 «Servicio gratis + estación con anticipo: el POS cobra el anticipo y la reserva queda creada.»
- S2.2 «Servicio con costo + estación con anticipo: el POS cobra servicio y anticipo por separado y la reserva queda creada.»
- S2.3 «El anticipo aparece en la reserva y luego en la atención de la estación, y se descuenta al cobrar (ver QUI-1169).»
- S2.4 «Estaciones sin anticipo siguen igual.»
- S2.5 «Mensaje claro si falta el pago; nunca un bloqueo sin explicación.»
- S2.6 «Pruebas automáticas de los dos casos.»
- S2.7 «Si el cobro no se completa, la reserva no queda confirmada (...) nunca confirmada sin anticipo.»

Notes: today the backend refuses the sale (`order-line-bookings.service.ts` `assertCartStationCharge`: `STATION_BOOKING_023` free service, `STATION_BOOKING_021` priced service paid below the minimum) and the POS shows nothing beforehand. Contract: `items[].booking.deposit?: { amount, method, store_payment_method_id?, bank_account_id?, request_id }` on `POST /store/payments/pos`; the booking created by the sale receives it with the existing `ReservationDepositsService.startInTx` / `ServiceDepositsService.receiveInTx` in the same transaction (rolls back with the sale).

### S3 · QUI-1194 — deposits as payments of the order
Como cajero, quiero que los **anticipos** de una estación aparezcan también como **pagos en la orden de venta** a la que está atada la estación, para que el saldo, el cobro y la cuenta impresa sean **los mismos** desde la estación y desde la orden, como ya pasa en las mesas.

- S3.1 «Tras registrar un anticipo, la orden asociada muestra el mismo pagado y saldo que la estación.»
- S3.2 «Cobrar desde la orden o desde la estación da el mismo monto, y el anticipo no se aplica dos veces.»
- S3.3 «Precuenta de la estación y cuenta de la orden muestran los mismos datos.» (anticipo con su método de pago)
- S3.4 «Recarga y devolución de anticipo se reflejan en ambos lados.»
- S3.5 «Caja y contabilidad sin duplicados (prueba con anticipo + recarga + cobro).»
- S3.6 «Mesas sin cambios (no regresión).»

Notes: develop (#1782, `deposit_on_order`) already moves new deposits to the order (`receiveInTx` → `attachToTargetOrderInTx` → `createAdvanceInTx`). Gaps closed here: the advance `payments` row does not carry the payment method nor the bank account (so order, pre-bill and reports cannot show them), and there is no end-to-end regression spec deposit + recharge + charge. Sessions opened before #1782 keep the previous flow (decided at open; no data migration).

### S4 · QUI-1195 — reusable payment modal for deposits
Como cajero que atiende una **estación de servicio**, quiero registrar el anticipo con el **mismo modal de cobro** que uso en el resto de Vendix, con el **método de pago** guardado y, si es transferencia, eligiendo la **cuenta bancaria**, para que el anticipo quede bien registrado y cuadre en caja.

- S4.1 «Abrir con anticipo, registrar anticipo y recargar anticipo usan el modal de cobro reutilizable; se retira el modal viejo.»
- S4.2 «El método de pago queda guardado en el anticipo.»
- S4.3 «Con transferencia se listan y se exige elegir la cuenta bancaria; queda guardada.»
- S4.4 «El anticipo aparece en la caja con su método correcto.»
- S4.5 «Iconos del sistema, cero emojis; funciona en escritorio y celular.»

Notes: one wrapper `app-deposit-payment-modal` over `shared/components/payment-collector/payment-modal.component.ts` (single tender). Backend: `bank_account_id` on `ServiceSessionDepositDto`, `RegisterBookingDepositDto`, booking `deposit` and POS `items[].booking.deposit`; persisted on `service_deposits.bank_account_id` (additive migration) and on the advance `payments` row; validated with the same rule as POS payments.

### S5 · QUI-1190 — «Ir a la estación» from an agenda booking
Como encargado de la tienda, quiero que al hacer clic en una reserva de la **agenda** cuyo servicio tiene una **estación asignada** y ya se está atendiendo, aparezca la opción **"Ir a la estación"**, para entrar directo a esa atención sin tener que buscarla en el módulo de estaciones.

- S5.1 «Si la reserva tiene una atención de estación abierta, el detalle de la reserva muestra el botón **"Ir a la estación"** y abre esa atención.»
- S5.2 «Si la reserva tiene estación pero todavía no se ha iniciado la atención, el botón no aparece (o, si aplica, se muestra la acción de iniciar atención que ya exista; no se duplica).»
- S5.3 «Si la atención ya se cerró o cobró, no lleva a una atención inexistente.»
- S5.4 «Respeta los permisos: solo lo ve quien puede entrar a estaciones.»
- S5.5 «Funciona en escritorio y celular (web).»

### Decisions taken (business doubts resolved with the recommended option)
- D1. The brief labels item 3 as QUI-1194 «modal de cobro reutilizable» and item 4 as QUI-1195 «Ir a la estación», but `TICKETS.md` says QUI-1194 = deposits on the order, QUI-1195 = reusable modal, QUI-1190 = «Ir a la estación». The brief asks for both the listed IDs and the described behaviors, so this PR covers QUI-1189, 1193, 1194, 1195 and QUI-1190.
- D2. S2.2 (priced service): QUI-1166 defined one rule for every channel — when the booking has a price, the station deposit is the MINIMUM prepayment of that price, paid on the sale's order. The POS keeps that rule (charging an extra consumable deposit on top would make the POS disagree with agenda and online store). «Por separado» is met by showing, on the cart line and in the payment step, «Anticipo de la estación: $X (incluido en el cobro)» and by validating before paying that the chosen payment covers it, with a clear message. Free service: the consumable deposit is a separate charge collected with the reusable modal, never a sale line.
- D3. The POS collects the deposit in person only (cash, card, transfer…). Payment links / gateway / cash-on-delivery do not settle a deposit (same as today's rule).
- D4. Bank account: required when the method is a transfer and the store's transfer method has accounts configured (same rule as the POS collector); validated server-side with the existing bank-account validation.
- D5 (revised in review round 2). QUI-1189 cap: for a booking session in «recargar» mode, what the attention owes is owed first. Booking order as the account: consumption is checked against the full account (rental + consumption) versus what was paid on it plus deposits. Separate rental order: only the excess of its payments over its own total counts, plus deposits and recharges. A prepayment that only covers the rental gives no room: consumption asks for a recharge first («no entregar más de lo que el cliente ya pagó»). The cap applies to a booking session exactly when it would apply to a walk-in of the same station: deposits received, or the station's deposit is `required` (review round 4).
- D7 (review round 5). A consumable deposit of a booking scheduled on a sale line (POS sale or order editor) never pays that sale: it stays in the deposit ledger and becomes a payment of the attention's account when the station session opens. The store payment method chosen for a deposit is the source of truth of its method type.
- D6. Multi-tender for a single deposit is out of scope (one deposit = one method); the modal opens with a single tender.

## Tasks

| ID | Specs | Route | Status | Commit |
| --- | --- | --- | --- | --- |
| T1 | S1 (backend), S5 backend exposure, bank_account_id pass-through in `service-sessions.service.ts` | delegated (writer A, parallel units) | done | 67f82f483 |
| T2 | S2 backend, S3, S4 backend (DTOs, migration, deposits service, POS booking deposit) | delegated (writer B, parallel units) | done | 191f6e7ea |
| T3 | S4 frontend modal + station/agenda replacements, S1.5, S5 frontend | delegated (writer C, parallel units) | done | 13e203dc0 |
| T4 | S2 frontend (POS) using `app-deposit-payment-modal` | delegated (writer D, parallel units) | done | 3929bbac3 |
| T5 | Integration: typecheck of the touched files, seam check, blind review gate, REPORTE.md, PR | inline | in progress | |

Route evidence: four independent units with disjoint edit surfaces, each several files / 100+ lines → Writer trigger (a). Money + migration → high risk items 1 and 3 → independent blind review is the gate.

## Log

- L1 (2026-12-08, Rafael via brief): «Estaciones · PR-A — bugs de anticipo (QUI-1189, 1193, 1194, 1195) … 1. QUI-1189 — Agenda: la reserva de un servicio con estación ignora la recarga obligatoria del anticipo. Debe pedir/comportar el anticipo igual que los demás orígenes. 2. QUI-1193 — POS: reservar una estación con anticipo bloquea la agenda y no pide el pago del anticipo. Debe no bloquear y pedir el anticipo; luego aparece en la reserva y en la atención, y se descuenta al cobrar (QUI-1169). 3. QUI-1194 — modal de cobro reutilizable (un solo componente para los cobros de estación/agenda/POS, sin duplicar). 4. QUI-1195 — «Ir a la estación» / flujo de acceso a la estación desde la reserva, según el ticket. 5. Tests de cada punto. Entrega: ODD + código + tests, PR a develop con puntaje pendiente. REPORTE.md. No mergees.»
- L2: exploration (3 read-only explorers) — root causes recorded in S1/S2/S3/S4 notes.
- L3 (2026-12-08): writers A-D done. Specs (one per run, heavy-lock): backend service-sessions 263/263, reservations 193/193, service-deposits 45/45, order-line-bookings 72/72, reservation-deposits 95/95, payments station-deposit 7/7, payments «servicio agendado» 11/11; frontend deposit-payment-modal 7/7, deposit-panel 3/3, booking-detail station-access 7/7, service-session-page 14/14, register-prepay 4/4, reservation-form-modal 56/56, booking-detail charge 6/6, session-summary 6/6, session-pre-bill 7/7, pos-payment.service 56/56, pos-station-booking 27/27, pos-station-deposit.util 7/7, pos-payment-step.station-deposit 8/8, pos-charge-station-modal 5/5, pos-cart.service 100/100, pos-cart 22/22, pos-cart-modal 4/4.
- L4: known environmental failures, reproduced identically on the base commit 13e1ef800 in a scratch worktree: `pos-payment-step.component.spec.ts` 11/22 failed, `pos.component.spec.ts` 2 failed + browser disconnect. Local environment lacks `nodemailer` and `grapesjs` (stubs used for local runs only). Scoped backend `tsc` over the changed sources and specs against a /tmp Prisma client: no errors besides those stubs. Frontend templates not AOT-checked locally (OOM); CI covers them.
- L5: POS delivery sale and draft with a free-service station line: originally no pre-check; since review round 7 the POS blocks them before submitting with a clear message (the deposit is collected in a counter sale or from Reservas).
- L6 (blind review round 1): 78/100, no P0/P1; 4 P2 + 4 P3 + refunds question. All fixed in 51628b684.
- L7 (blind review round 2): 68/100; P1-1 recognized advance voidable from Órdenes after advances carry a method; P1-2 cap counted the rental prepayment as consumption room → D5 revised; P2 advance method labelling after refunds, POS message on order-editor path; P3 inactive method, full account number in API, panel_ui visibility of «Ir a la estación», retry ordering. Fixed in 759be665b.
- L8 (blind review round 3): 72/100; P1-1 refunds blocked recognized advances forever; P2 settle coverage for rental+recharge, POS deposit asked before register/hours checks; P3 bank account lost on prepay-cancel replay, «Requerido» floor shown for rental sessions. All fixed (round-3 correction commit).
- L9 (blind review round 4): 84/100, no P0/P1; P2 POS reused a deposit the backend rejected, D5 gate differed from walk-in (unified); P3 cancel-payment specific message, quote failure in POS, advance labelling after recognition, transfer advances vs reconciliation. All fixed (round-4 correction commit).
- L10 (blind review round 5): 82/100, no P0/P1; P2 cancelling an order with a recognized cash advance documented a cash refund without drawer egress (advances routed as before); P3 guard comment, sale-line bookings (D7), «Ir a la estación» after charge, stale POS rental minimum (rental-quote accepts `line_amount`), method derived from the store payment method. All fixed (round-5 correction commit).
- L11 (blind review round 6): 72/100; P1 the deposit cap written at open/recharge for booking sessions was below the account and blocked «Cobrar» (cap = booked cost + deposits + excess, only when the gate is active, refreshed raise-only before charging); P3 D3 validated on the resolved method; transfer deposits post to the chosen bank's PUC account. All fixed (round-6 correction commit).
- L12 (blind review round 7): 86/100, no P0/P1; P2 transfer deposit refunds credited the generic bank (now the deposit's bank PUC account); P3 silent skip of the deposit entry (logged), duplicated advance/cart-anchor rules (shared utils), «Reembolsar» shown with a live advance (policy disabled with the guard reason), delivery/draft pre-check. All fixed (round-7 correction commit).
- L13 (blind review round 8): 88/100, no P0/P1/P2; P3 credit sale asked the deposit before register/hours checks, recharge retry read the live form, POS open-with-deposit without a quote, desk deposit routes accepted gateway methods by API (D3 now enforced on every desk route). All fixed (round-8 correction commit). Frontend templates are not AOT-compiled locally (OOM): CI covers them.
- L14 (blind review round 9): 89/100, no P0/P1/P2; P3 caller refund bank account unvalidated (now validated like a receipt), refund-guard read-side used exceptions as control flow (shared pure helpers), dead `digital_wallet` label removed, ON_DELIVERY store methods now rejected at the desk (D3) like the POS. Specs: service-deposits 63/63, deposit-advance-guard 7/7; scoped tsc clean.
- L15 (blind review round 10): 88/100, no P0/P1/P2; P3 unused `inPersonOnly` parameter removed (D3 always applies at the desk), not-in-person rejection now uses the domain code SERVICE_DEPOSIT_014 (POS already treats it as a rejected deposit), ModuleRef lookups that throw are handled like a missing provider. Specs: service-deposits 63/63, order-line-bookings 75/75, reservation-deposits 95/95; scoped tsc clean. CI green on 8db4634ed.
- L16 (blind review round 11): 74/100; P1 the transfer deposit required an account whenever the store had bank accounts, even when the chosen transfer method lists none or only legacy entries (the modal cannot offer one): now D4 follows the collector/credit rule (required only when the method lists usable accounts with id; legacy entry → no account). P2 precuenta «gastos de reserva» used the received figure inflated by the booking prepayment (now ledger-only, same as settlement). P3 misplaced JSDoc. Open question (not scored): POS sale by gateway with a station deposit — the deposit is in person and the booking confirmed; a later gateway rejection follows the existing order-failure path. Specs: service-deposits 64/64, service-sessions 276/276; scoped tsc clean.
- L17 (blind review round 12): 92/100, no P0/P1/P2; P3 agenda form kept a deposit registered for the previous station (cleared on station change), D3 rule duplicated with two codes (cart pre-check now uses SERVICE_DEPOSIT_014 and the shared message; the rule lives in receiveInTx). Scope −2 accepted by D1. Specs: reservation-form-modal 57/57, order-line-bookings 75/75, service-deposits 64/64; scoped tsc clean.
- L18 (blind review round 13): 97/100, no P0/P1/P2 — gate passed (≥95). P3 crossed doc comments in service-sessions moved to their functions (comment-only). Open question (not scored): a pending gateway POS sale with a station deposit that is later cancelled.
