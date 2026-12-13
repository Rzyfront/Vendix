# QUI-1095 · Reserva rápida de invitado: validar el horario antes de crear nada

Objetivo: que una reserva rápida sin sesión (`POST /ecommerce/bookings` y `POST /ecommerce/bookings/hold`) nunca deje un cliente invitado creado cuando el horario no está disponible, incluida la carrera entre dos invitados.
Rama: `fix/qui-1095-reserva-invitado` (desde `origin/develop`). Entrega: `single-pr`. Runner: jest vía `npm run test:path -w apps/backend -- <ruta>` con heavy-lock.

## Historia de usuario

Como cliente que reserva en la tienda en línea sin tener cuenta (invitado), quiero que el sistema confirme primero que el horario está libre, para no quedar con una reserva creada en un horario que no existe o ya está ocupado.

Pasos en pantalla:
1. Abrir la tienda en línea (switch "Permitir reservar sin cuenta" activo), elegir un servicio, fecha y horario.
2. En "Confirmar", escribir nombre, correo y teléfono y pulsar "Reservar y pagar" / "Confirmar Reserva".
3. Si el horario ya está tomado o queda fuera del horario de la tienda: ver el mensaje "El horario solicitado no está disponible. Elige otra hora." con el botón "Cambiar horario".
4. Pulsar "Cambiar horario", elegir otro horario y confirmar sin volver a escribir los datos.

## Specs

- S1 · "Reservar como invitado en un horario libre funciona igual que hoy."
- S2 · "Reservar como invitado en un horario ocupado o fuera del horario de la tienda no deja ningún invitado ni reserva creados."
- S3 · "El cliente puede escoger otro horario sin volver a llenar sus datos."
- S4 · Condición de carrera: "dos invitados al mismo horario" → una sola reserva; el otro recibe un 409 claro y no queda ningún invitado creado por su intento.
- S5 · "Debe ser permisivo: no agregar pasos ni bloqueos nuevos al flujo del cliente."

## Causa raíz y estado actual

- El orden original (crear invitado → validar) ya se corrigió en develop con #1721 (`013cc22f1`):
  - `apps/backend/src/domains/ecommerce/reservations/ecommerce-reservations.controller.ts:617` `guestBookingCustomer` solo busca (sin escribir) y entrega `createCustomer`.
  - `apps/backend/src/domains/store/reservations/reservations.service.ts:475-491` (`create`) y `:1804-1817` (`hold`) ejecutan `createCustomer` solo después de validar horario de la tienda, cruce y estación libre.
- Hueco que queda (S4): entre la validación previa (`reservations.service.ts:454`) y la re-verificación dentro de la transacción serializable (`:597` en adelante, `:1829` en `hold`) el invitado ya se creó (`createCustomerId`, `guest-booking.service.ts:52`). Si dos invitados nuevos piden el mismo horario a la vez, ambos pasan la validación previa, ambos crean su cliente, y el perdedor recibe 409 dentro de la transacción: su cliente invitado queda creado sin reserva.
- No se compensa borrando al cliente: su creación emite `customer.created` (workflows con `recordTriggerEvent`, notificaciones, embeddings, CRM) y la orden pre-creada lo referencia con `onDelete: Restrict`. Borrarlo sería destructivo y frágil.

## Flujo actual vs esperado

| Paso | Hoy (develop) | Esperado |
|---|---|---|
| Validar horario/tienda/estación | Antes de crear invitado | Igual |
| Dos invitados nuevos a la vez | Ambos crean cliente; el perdedor queda huérfano | Se atienden uno tras otro por tienda; el segundo ve el horario tomado en la validación previa y no crea nada |
| Reintento con otro horario | Datos conservados en signals | Igual, y el mensaje de error viejo se limpia al elegir otro horario |

## Decisiones

- D1 · Cerrar la carrera con un lock consultivo por tienda `(KEY, store_id)` (mismo patrón que `org-payroll.service.ts:486`; desde r1 en su forma no bloqueante, ver D7) solo cuando la reserva va a crear un invitado NUEVO. Sesiones y clientes existentes no esperan nada (S5). Llave por tienda (no por fecha): cubre reservas de varios días que se cruzan entre fechas; los invitados nuevos simultáneos en una misma tienda son raros y solo esperan unos cientos de ms.
- D2 · (Reemplazada en r1 por D7.) Si no se obtiene el lock: 409 `SERVICE_BOOKING_CONCURRENCY_001` con el texto "Estamos procesando otras reservas en este momento: vuelve a intentar en unos segundos." (el lock es por tienda, no por horario), nunca 500 y sin crear nada.
- D3 · Si la reserva se completó pero el cierre de la transacción del lock falla, se devuelve la reserva (ya está escrita en su propia conexión).
- D4 · Riesgo residual aceptado y documentado: un invitado nuevo que compite en el mismo milisegundo con una reserva del panel/POS o de un cliente con sesión (que no toman el lock) puede quedar creado sin reserva. Si reintenta con otro horario se reutiliza el mismo cliente (búsqueda por correo), sin duplicados.
- D6 · La regla de "fuera del horario" es la que ya aplica `BookingRequestValidator.resolveProviderAndSlot` (agenda del profesional / horario de la tienda vía `isSlotAvailable`), y corre antes de crear al invitado. Los modos que hoy no validan hora en ningún canal (reserva libre sin cupos, sin profesionales configurados) no cambian aquí: es regla de QUI-966, no del orden de creación.
- D7 · (r1, H1) El lock no se espera con una conexión tomada: cada intento es una transacción corta con `pg_try_advisory_xact_lock`; si está ocupado se cierra al instante y se reintenta tras una pausa sin conexión (8 intentos, backoff 100→800 ms con jitter, unos 4 s). Cola acotada en proceso: máximo 4 invitados nuevos en curso por tienda (el que tiene el lock y 3 esperando); el resto recibe el 409 al instante. Sin conexión libre en 2 s (`P2028`, solo por código): el mismo 409.
- D5 · Frontend: al elegir otro horario/fecha se limpia el mensaje de error anterior. Sin pasos nuevos.
- Seguimientos (r1, no se cambian aquí; para abrir en Linear por Rafael/orquestadora, relacionados con QUI-966):
  - H2 · Un invitado nuevo puede quedar creado sin reserva si la reserva falla después de crearlo por causas ajenas a la carrera entre invitados: carrera contra panel/POS/cliente con sesión (D4), reintentos serializables agotados, fallo de anticipo, cotización, estación u orden pre-creada. Arreglo de fondo: crear el cliente dentro de la transacción serializable de `ReservationsService.create`/`hold` (flujo compartido con panel y POS, fuera del alcance de este ticket). No se compensa archivando al invitado: `customer.created` ya se emitió (workflows, CRM, embeddings) y el siguiente intento con el mismo correo no lo encontraría (`findCustomerId` excluye archivados) y crearía otro.
  - H3 · Los modos sin verificación de horario (reserva libre sin cupos, sin profesionales configurados, reserva abierta) no validan el horario de la tienda en ningún canal; es una regla de negocio vigente ("A free service without seats keeps skipping the check", `booking-request-validator.ts:143-146`). Cambiarla afecta a clientes registrados, panel y POS: corresponde a QUI-966.
  - H6 · Prueba del lock contra Postgres real (dos `curl` paralelos de invitados nuevos al mismo horario + `docker logs`): no se ejecutó porque las reglas del encargo prohíben levantar servidores; queda para la QA de la orquestadora.
- Fuera de alcance: checkout del carrito (otro flujo), apps/mobile, estaciones, pagos, notificaciones.

## Tasks

- [x] T1 · S2, S4, S5 · inline · lock por tienda para invitados nuevos en `GuestBookingService` + uso en `createBooking`/`holdBooking` · `6ab887f40`, `1d5f5f71d` · RED 4/27 fallando (el perdedor creaba un 2.º invitado) → GREEN 29/29.
- [x] T2 · S3 · inline · `booking.component.ts`: limpiar `errorMessage` al cambiar fecha/profesional/horario · `0bea7a329` · RED 2/32 → GREEN 32/32.
- [x] T3 · S1-S5 · inline · verificación final (ver L4).
- [x] T4 · S4 (r1 H4) · inline · mensaje propio del 409 del lock · `f29fae315` · RED 1/29 → GREEN 29/29.
- [x] T5 · S4, S5 (r1 H1, H5) · inline · lock no bloqueante con reintentos sin conexión, cola acotada por tienda, P2028 solo por código · `4b71f1422` · RED 16/32 (servicio anterior) → GREEN 32/32 (dos corridas).

## Log

- L1 (2026-12-08) · Pedido: ver `TICKET.md` de QUI-1095 (historia, comportamiento esperado y criterios citados en Specs) y encargo: "horario libre funciona igual que hoy; horario ocupado o fuera del horario de la tienda NO deja invitado ni reserva creados (validar ANTES de crear, o todo en una transacción con rollback); el cliente puede escoger otro horario sin volver a llenar sus datos; condición de carrera (dos invitados al mismo horario) cubierta."
- L2 · Exploración: #1721 ya validaba antes de crear; queda la carrera (S4). Decisiones D1-D5.
- L3 · Entorno: jest con ts-jest tipado agota 2–4 GB (OOM) y el `node_modules` compartido no tiene `nodemailer` ni `grapesjs`; los specs se corrieron con config temporal fuera del repo (`isolatedModules` + stub de `nodemailer`) y `ng test` acotado con stubs de `grapesjs` en /tmp, siempre con heavy-lock.
- L4 · Verificación: `guest-booking.spec.ts` 29/29 (S2, S4, S5), `reservations.guest-customer.spec.ts` 10/10 (S1, S2: horario ocupado/estación sin cupo → 409 sin crear invitado; horario libre → crea tras validar), `booking.component.spec.ts` 32/32 (S3). `tsc` backend (6 GB): 0 errores en archivos del cambio; 250 ajenos (cliente Prisma del `node_modules` compartido generado con otro schema, dependencias ausentes). `ngc` frontend: 0 errores del cambio; 3 ajenos (`grapesjs` no instalado). El test de P2028 se escribió junto con su arreglo (sin RED observado).
- Risk: item 4 (concurrencia: lock consultivo que serializa por tienda las reservas de invitados nuevos). Verificador independiente: la compuerta de revisión ciega del encargo.
- L5 (2026-12-08) · Revisión ciega r1 (84/100): H1 MAJOR (el lock retenía conexiones del pool global hasta 10 s desde un endpoint público) → D7; H4 → mensaje propio; H5 → solo `P2028` por código (con el try-lock ya no existe el `55P03`); H2, H3, H6 → seguimientos documentados (ver Decisiones). Tests nuevos: cola acotada con 10 invitados a la vez (4 reservan, 6 reciben 409 sin pedir conexión, pico de conexiones ≤ 4), cola por tienda, sin conexión abierta durante la pausa entre intentos, espera total ≤ 6 s, y un error con "lock timeout" en el texto ya no se convierte en 409.
- Risk: item 4 (concurrencia: lock consultivo por tienda y contador en proceso). Verificador independiente: la compuerta de revisión ciega del encargo.
