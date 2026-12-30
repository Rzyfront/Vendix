# Crear orden desde el chat: reservas y todos los datos (QUI-1516)

Objetivo: la ventana «Crear orden desde el chat» también propone reservas y precarga cada dato escrito en los mensajes.
Rama `todo/chat-orden-reservas` → `develop` · un solo PR · pruebas del cambio en GitHub (Jest y Karma por archivo).

## Specs

Como vendedor que atiende un chat, quiero que «Crear orden desde el chat» detecte también reservas y todos los datos que vienen en los mensajes (teléfono, dirección, forma de pago, envío o recogida) y me deje corregirlos, para armar el pedido o la reserva sin salir del chat.

- S1. «Desde un chat que pide una mesa para el viernes a las 8:00 p. m. para 4 personas: la ventana propone la reserva con esos datos, deja corregirlos y la crea.»
- S2. «Un mensaje con “llámame al 300…” o “pago con Nequi”: el teléfono y el método de pago quedan precargados en la orden.»
- S3. «Si la IA entendió mal la fecha, la hora o un producto, se corrige en la ventana y se crea con lo corregido.»
- S4. «Si el mensaje tiene parte de pedido y parte de reserva, se pueden crear las dos o elegir cuál.»
- S5. Cada dato muestra la frase del mensaje de la que salió. «Nada se crea hasta confirmar.»
- S6. «Lo mismo se ve desde el chat de WhatsApp y desde la Bandeja.» (es la misma ventana)
- S7. «No cambia los datos de la reserva: usa la configuración de reservas de la tienda.» Se crea con `ReservationsService.create`, sin saltar la disponibilidad.

Notas técnicas: la reserva necesita un servicio reservable y un cliente registrado; las personas van en la nota, salvo en paquetes de grupo; una fecha, hora o cantidad que nadie escribió queda vacía y se avisa.

## Tasks

- T1 (S1, S2, S5) Lectura: instrucción de la IA, comprobación contra los mensajes y propuesta. Inline.
- T2 (S1, S4, S7) `POST …/conversations/:id/bookings` por la agenda, sin duplicar en un reintento. Inline.
- T3 (S1-S6) Ventana: «Qué crear», sección Reserva, teléfono de contacto, alias y frases. Inline.

## Log

- L1. Pedido: QUI-1516, siguiente release después de QUI-1513.
- Decisión: primero se crea la reserva y luego la orden; si la orden falla, la reserva no se repite.
- Risk: item 1 (la migración agrega un bloque a `ai_engine_applications.system_prompt`; una fila, idempotente).
- L2. Corrección 1 de la revisión: una reserva parecida (mismo cliente, servicio, día y hora, o ya creada desde la conversación después de esos mensajes) se avisa y la persona decide; solo la misma petición devuelve la que ya existe.
- Decisión por confirmar con Rafael: la mesa del mensaje solo queda elegida si la reserva es para hoy; para otro día va en la nota, porque la agenda la marca reservada desde ya.
- L3. Corrección 2 de la revisión: si el servicio tiene profesionales y ninguno está libre a esa hora, la reserva del chat se rechaza (ventana y servidor). El rechazo es una opción que solo pide el chat (`requireFreeProvider`): el POS, la agenda y la tienda en línea siguen como estaban.
- En «Reserva» la dirección del mensaje queda en la nota y siempre se avisa que la reserva genera su orden; se reconocen fechas con nombre («nochebuena») y «8 personas» no cuenta como hora.
