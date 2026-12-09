# Notificaciones al cliente por los estados de su reserva

Objetivo: que el cliente pueda recibir (correo y WhatsApp) un aviso por cada estado relevante de su reserva, configurable en Configuración → Notificaciones → Clientes como los demás eventos y visible solo en tiendas cuya industria tiene reservas.
Rama `feat/notif-reservas-cliente` desde `origin/develop` (dbdd3faa22). PR a `develop`. Entrega en un solo PR.
Runner: `cd apps/backend && jest -c <config aislada con stub de nodemailer> --runInBand <spec>`, un spec por invocación con `heavy-lock.sh`.

## Historia de usuario

Como dueño de una tienda de servicios en el panel de Vendix, quiero activar avisos al cliente cuando su reserva se crea, se confirma, se cancela, se reagenda, empieza, se paga su anticipo, termina o no asiste, para que el cliente sepa en todo momento en qué va su cita sin que el equipo le escriba a mano.

Pasos en pantalla:
1. Entrar como `owner@techsolutions.co` a una tienda con industria «Servicios».
2. Configuración → Notificaciones → pestaña Clientes → grupo «Reservas y citas».
3. Ver los flujos «Reserva recibida», «Reserva confirmada», «Reserva cancelada», «Reserva reprogramada», «Atención iniciada», «Anticipo de la reserva recibido», «Reserva finalizada», «No asistió a la reserva» y «Recordatorio de la reserva»; todos los nuevos aparecen apagados.
4. Encender «Atención iniciada» con correo. En la agenda, iniciar una reserva de un cliente con correo → el cliente recibe «Comenzó tu atención» con número, servicio y hora.
5. Encender «Anticipo de la reserva recibido». Registrar un anticipo de $40.000 a una reserva → el cliente recibe «Recibimos tu anticipo» con el valor.
6. En una tienda sin industria de servicios (solo retail), el grupo «Reservas y citas» no aparece (salvo «Mostrar también módulos no activos»).

Criterios de aceptación observables:
- Cada estado tiene su flujo de cliente en «Reservas y citas», apagado por defecto (los avisos nuevos nacen apagados, §7.2 de QUI-1196).
- Una reserva que nace pendiente recibe «Reserva recibida»; una que nace confirmada recibe solo «Reserva confirmada» (nunca los dos al nacer).
- Ningún aviso se repite para el mismo caso (una vez por reserva y estado; el anticipo una vez por anticipo).
- Los avisos al equipo de reservas no cambian.

## Specs

- S1 «Debe haberlas, como mínimo: reserva creada, confirmada, cancelada, reagendada, iniciada y anticipo pagado, y los demás estados relevantes del ciclo de vida si aplican (no asistió, finalizada/completada, recordatorio, solicitud de confirmación, cancelación automática, etc.)».
- S2 «Deben verse y configurarse en el módulo de Notificaciones como los demás eventos y respetar la industria activa de la tienda».
- S3 Conexión con los eventos reales, «sin duplicar envíos existentes y respetando la configuración del cliente (correo/WhatsApp, consentimiento)».
- S4 Tests: catálogo (existen, audiencia cliente, grupo, filtrado por industria), envío en cada evento (incluidos iniciada y anticipo pagado), sin doble envío y no regresión de los flujos admin.

Decisiones (conservadoras, anotadas):
- D1 Los flujos de cliente de reservas siguen en el grupo existente `bookings` («Reservas y citas»), que la pestaña Clientes ya muestra separado del equipo; no se crea `customer_bookings`. Mover los 4 existentes cambiaría su grupo sin beneficio (las acciones de grupo y los filtros ya separan por audiencia).
- D2 Industria: el grupo `bookings` se ve con `orders_reservations`, que `MODULE_INDUSTRIES` reserva a `service` (misma fuente que la agenda). Sin cambio en frontend.
- D3 «Reserva recibida» solo para reservas que nacen `pending`; las que nacen confirmadas ya reciben «Reserva confirmada» (misma clave que `booking.confirmed`).
- D4 Anticipo pagado: se escucha `service_deposit.received` (un evento por anticipo completado, tras el commit, en panel, POS y pasarela) y no `booking.deposit_paid` (solo sale al cobrar un anticipo pendiente de pasarela o transferencia con el cupo aún retenido). Un anticipo de sesión de estación sin reserva no avisa.
- D5 Cancelación automática: ya sale como «Reserva cancelada» (misma clave que la manual): se documenta, no se crea flujo aparte.
- D6 Solicitud de confirmación: **no se agrega**. `sendConfirmationRequest` genera los tokens y dice «enviada al cliente», pero ningún canal se los envía y no existe página pública para el enlace (solo el endpoint JSON `GET store/reservations/confirm/:token`). Enviar ese enlace mostraría JSON al cliente. Queda como hallazgo para un ticket aparte (página pública + flujo).
- D8 Estaciones: abrir una sesión de estación pasa la reserva a `in_progress` sin emitir `booking.started` (`service-sessions.service.ts:810`), así que ahí no sale «Atención iniciada». No se emite el evento desde la sesión porque también dispara el aviso «Tu turno» al prestador (cambio de comportamiento del equipo fuera de alcance); queda como hallazgo. Igual pasa al cerrar la sesión (`service-sessions.service.ts:1703`): la reserva pasa a `completed`/`no_show`/`cancelled` con `updateMany` y sin evento `booking.*`, así que en estaciones tampoco salen «Reserva finalizada», «No asistió» ni «Reserva cancelada» (tampoco el aviso al equipo; ya pasaba antes). Ticket aparte recomendado: que la sesión emita los eventos de la reserva.
- D9 El anticipo usa la moneda de la tienda (`formatMoney` + `settings.general.currency`, igual que las plantillas) y solo dice «Te esperamos…» si la reserva aún no empezó.
- D10 Reclasificación de prepago: al cancelar tarde o marcar «no asistió» una reserva prepagada con saldo a favor/retención, el pago del pedido se vuelve a registrar como anticipo (`cancel-prepay:*`) y emite `service_deposit.received`. Ahora ese evento lleva `origin: 'prepay_reclassification'` (campo opcional, aditivo; contabilidad no cambia) y el aviso al cliente lo ignora. Toca `reservation-deposits.service.ts` (2 líneas) y el tipo del evento en `service-deposits.service.ts`: zona del hotfix C, cambio mínimo para merge limpio.
- D11 El anticipo en línea que confirma una reserva pendiente (`booking.deposit_paid`, sin `booking.confirmed`) ahora envía «Reserva confirmada» con la misma clave de las demás confirmaciones, para cumplir el «Te avisaremos cuando quede confirmada» de «Reserva recibida».
- D12 Anticipo cobrado dentro de una venta del POS: si la tienda enciende «Anticipo de la reserva recibido» y además tiene plantilla en «Pago del pedido recibido», el cliente recibe ambos (son hechos distintos: anticipo de la reserva y pago del pedido). Los dos son opcionales; se documenta.
- D7 Todos los flujos nuevos: correo y WhatsApp (con plantilla), apagados, sin campana al cliente (igual que los 4 de reservas existentes).

Archivos: BE `domains/store/notifications/flows/notification-flow-catalog.ts`, `domains/store/template-flows/customer-notices.listener.ts` y sus specs. Se reutiliza `CustomerNoticesListener.bookingNotice` (gate de flujo, claim Redis, destinatario) y `CustomerNoticeEmailService.notify` (plantillas, WhatsApp, correo por defecto).

## Tasks

| ID | Specs | Ruta | Estado |
|----|-------|------|--------|
| T1 | S1, S2 | inline | Hecho: 5 flujos `customer(...)` nuevos en el catálogo |
| T2 | S1, S3 | inline | Hecho: handlers `booking.created` (pendiente), `booking.started`, `booking.completed`, `booking.no_show`, `service_deposit.received` |
| T3 | S4 | inline | Hecho: specs de catálogo y listener |

## Log

- L1 (2026-12-09, Rafael, punto 4): «En el módulo nuevo de Notificaciones (QUI-1196) NO existen notificaciones al CLIENTE por los estados de su reserva. Debe haberlas, como mínimo: reserva creada, confirmada, cancelada, reagendada, iniciada y anticipo pagado, y los demás estados relevantes del ciclo de vida si aplican (no asistió, finalizada/completada, recordatorio, solicitud de confirmación, cancelación automática, etc.). Deben verse y configurarse en el módulo de Notificaciones como los demás eventos y respetar la industria activa de la tienda (misma regla que las acciones de la agenda: solo lo que aplica a las industrias activas).»
- L2 Diagnóstico: todos los eventos existen (`booking.created/confirmed/cancelled/auto_cancelled/rescheduled/reminder/started/completed/no_show`, `service_deposit.received`). Ya existían 4 flujos de cliente (confirmada, recordatorio, reprogramada, cancelada) + 3 de solicitudes de reprogramación. Faltaban flujos y handlers para creada (pendiente), iniciada, anticipo, finalizada y no asistió.
- L3 Verificación: `customer-notices.listener.spec.ts` 62/62 (ronda 1), `notification-flow-catalog.spec.ts` 66/66, `notification-flows.service.spec.ts` 108/108, `notification-flow-policy.service.spec.ts` 187/187.
- L4 Revisión ciega ronda 1 (Opus): 90/100, sin BLOCKER/MAJOR. Corregidos MINOR de moneda y «Te esperamos» con la atención iniciada; documentado D8. Listener 64/64.
- L5 Revisión ciega ronda 2 (Opus): 84/100, MAJOR = anticipo falso al reclasificar el prepago. Corregido (D10) + D11, título «No pudimos atenderte», muestra `$40.000`. Listener 68/68, reservation-deposits 95/95, catálogo 66/66.
- L6 Revisión ciega ronda 3 (Opus): 90/100, APRUEBA sin BLOCKER/MAJOR. Agregados test de `origin` en el camino de no asistió (`takePrepayForDecision`) y de `deposit.amount` en el editor; D8 ampliado con los cierres de sesión. reservation-deposits 95/95, listener 68/68, catálogo 66/66.
