# Canal oficial de WhatsApp de Vendix (QUI-1380)

Un número de WhatsApp de Vendix, distinto del de cada tienda, para que las
personas que trabajan en una tienda reciban sus avisos (entrega 1), pregunten
por su negocio (entrega 2) y aprueben cambios (entrega 3).

Rutas cortas: `BE` = `apps/backend/src`, `ST` = `BE/domains/store`, `MW` =
`BE/domains/public/meta-whatsapp`, `SCH` = `apps/backend/prisma/schema.prisma`.

## Decisiones de negocio (mandan sobre el resto)

1. **Número.** El canal usa un número propio que el súper administrador escribe
   en la configuración; sin él, el canal queda apagado. El número del CRM de
   Vendix no se toca. Nunca se conecta por la pantalla de canales de una tienda.
2. **Paga Vendix, con tope mensual por tienda**, configurable por el súper
   administrador y visible para la tienda. Al llegar al tope siguen correo y
   campana, y se avisa una sola vez.
3. **Preguntan** dueños y administradores (entrega 2).
4. **Responde Vex**; lo común sale sin IA (entrega 2).
5. **El cierre lleva todo el detalle, lo mismo que el tiquete**, solo a quien
   puede verlo: resumen y PDF adjunto en el mismo mensaje. Reemplaza S12 ahí.
6. **Por chat se aprueba todo**, con confirmación; dinero y facturas llevan un
   segundo paso (entrega 3). Reemplaza la restricción de S21 a cambios pequeños.
7. **Todas las tiendas que lo activen.** Apagado por defecto.

Nombre visible propuesto: «Vex de Vendix».

## Historias de usuario

### H1 · Vincular mi celular (entrega 1)

**Como** empleado de una tienda, **quiero** conectar mi WhatsApp a mi usuario **para** recibir lo que me corresponde. Cubre R5, R6, K2.

1. Entro a **Mis notificaciones** y toco **Conectar WhatsApp**.
2. Leo qué recibiré, acepto y confirmo mi contraseña.
3. En el celular toco **Abrir WhatsApp**; en el computador escaneo el código QR.
4. WhatsApp abre el chat de Vendix con el código escrito. Toco **Enviar**.
5. Vendix muestra «Celular terminado en 4567». Toco **Sí, es mío**.
6. El chat responde: «Listo, Laura. Quedaste conectada a Tienda Centro».

**Se acepta si:** un código usado o vencido no conecta; nadie queda conectado sin el paso 5; la persona recibe un correo cuando se conecta o cambia un celular.

### H2 · Recibir el cierre de caja (entrega 1)

**Como** dueño, **quiero** que el cierre me llegue al WhatsApp **para** saber cómo terminó el día sin entrar a Vendix. Cubre R6, R7, K4 y QUI-1379.

1. En la configuración del cierre elijo a la persona y el canal **WhatsApp de Vendix**.
2. El cajero cierra la caja.
3. Recibo: «Cierre de caja · Tienda Centro. Caja 1, cerró Laura a las 9:04 p. m. Ventas $1.250.000. Contado $1.248.000. Diferencia −$2.000».
4. Toco **Ver detalle**, inicio sesión si hace falta y veo el cierre.

**Se acepta si:** llega una sola vez; coincide con el reporte; quien no puede ver montos no recibe el cierre; en un cierre ciego solo llega a administradores (decisión 5).

### H3 · Elegir qué recibo y cuándo (entrega 1)

**Como** empleado, **quiero** elegir avisos y horario **para** que no me molesten. Cubre K4, K6.

1. En **Mis notificaciones** marco **WhatsApp** en los avisos que quiero.
2. Elijo un horario sin mensajes. Puedo marcar algunos como **Enviar siempre**.
3. Si escribo **BAJA**, recibo una confirmación y no llegan más avisos.

**Se acepta si:** solo veo avisos que mi tienda activó; los del horario de silencio llegan juntos al terminar; tras la baja sigo recibiendo correo y campana.

### H4 · Trabajar en varias tiendas (entregas 1 y 2)

**Como** administrador de dos tiendas, **quiero** saber de cuál me hablan **para** no confundirme. Cubre R5, K3.

1. Cada aviso empieza con el nombre de la tienda.
2. Desde la entrega 2, escribo **TIENDA** y elijo de una lista.
3. El asistente responde: «Ahora consultas Tienda Norte».

**Se acepta si:** solo aparecen mis tiendas activas; un botón de un aviso siempre usa la tienda de ese aviso.

### H5 · Preguntar por mi negocio (entrega 2)

**Como** dueño, **quiero** preguntar por WhatsApp **para** tener el dato en el momento. Cubre R1, R5, K5.

1. Escribo «¿cuánto vendí hoy?».
2. Recibo tienda, fecha, hora de corte y total.
3. Escribo «¿qué se está acabando?» y recibo hasta diez productos.
4. Escribo **AYUDA** y puedo pasar a una persona de soporte.

**Se acepta si:** las cifras coinciden con Vendix; sin permiso, no hay dato; una pregunta general se rechaza con amabilidad.

### H6 · Aprobar un cambio (entrega 3)

**Como** administrador, **quiero** revisar y aprobar un cambio **para** resolverlo sin abrir el computador. Cubre K5.

1. Pido el cambio.
2. Recibo un resumen: tienda, qué cambia, antes y después.
3. Toco **Aprobar** o **Cancelar**.
4. Recibo el resultado.

**Se acepta si:** nada cambia antes de aprobar; tocar dos veces no lo repite; si vence, cambian los datos o pierdo el permiso, no se ejecuta.

## Specs

### Entrega 1 · Vinculación y avisos

| # | Regla | Cubre |
|---|---|---|
| S1 | Hay un número oficial de Vendix, administrado solo por el súper administrador. Nunca se usa el número de una tienda como reemplazo, ni al revés. | R7, K1 |
| S2 | El canal tiene entrada, cola, registros y llaves propios. Nunca crea clientes ni conversaciones del CRM. | R7, K1, E |
| S3 | El código sale de una sesión abierta, dura 10 minutos, sirve una vez y se guarda solo su huella, no el código. Hay límite de intentos. | R5, K2, E |
| S4 | La vinculación exige enviar el código desde el celular **y** confirmar en Vendix. | R5, K2, E |
| S5 | Un usuario tiene un solo celular activo y un celular pertenece a un solo usuario. Vincular otro cierra el anterior y avisa por correo. | K2, E |
| S6 | Se desvincula desde Vendix, por un administrador de la tienda o escribiendo **DESVINCULAR**. Desactivar el usuario también corta el acceso. | K2, K6, E |
| S7 | El campo «teléfono» del perfil nunca prueba identidad. | R6, K2 |
| S8 | Cada aviso exige tienda activa, aviso activado, persona activa, permiso, vinculación y preferencia. Se revisa otra vez al enviar. | R6, K4, K6 |
| S9 | Avisos iniciales: cierre, diferencia, poco inventario, pago por confirmar y pedido nuevo. Asistencia entra cuando exista su aviso en Vendix. | K4 |
| S10 | El cierre usa los destinatarios, la cola y el detalle de QUI-1379; este canal es otra salida. | R7, K4, E |
| S11 | Los montos respetan permisos y cierre ciego. | K5, E |
| S12 | Los botones son **Ver detalle** y **Configurar avisos**. El detalle exige sesión en Vendix. | E |
| S13 | El silencio usa la hora de la tienda y empieza apagado, para no retener el cierre de la noche sin que la persona lo sepa. | K6 |
| S14 | **BAJA** corta todos los avisos; **ALTA** los reactiva si la vinculación sigue vigente. Se guarda la prueba. | K6, E |
| S15 | Repetir un evento no repite el mensaje. Si WhatsApp falla, siguen el correo y la campana que la persona tenga activos. | R6, R7 |

### Entrega 2 · Consultas

| # | Regla | Cubre |
|---|---|---|
| S16 | En cada mensaje se buscan de nuevo persona, tienda y permisos. | R5, K5 |
| S17 | Con varias tiendas, la persona elige la activa con **TIENDA**. Si pierde acceso a ella, debe elegir otra. | R5, K3 |
| S18 | Consultas iniciales: ventas de hoy, productos por agotarse, cajas abiertas, pagos por confirmar y pedidos nuevos. | R1, K4, K5 |
| S19 | Solo se consultan datos; esta entrega no tiene herramientas que cambien nada. | K5, E |
| S20 | El asistente trata solo del negocio y de Vendix, y ofrece una persona de soporte. | R1, K5, E |

### Entrega 3 · Cambios con aprobación

| # | Regla | Cubre |
|---|---|---|
| S21 | Todo cambio muestra tienda, efecto y datos antes de pedir aprobación. | K5, E |
| S22 | La aprobación vence, sirve una vez y queda ligada a persona, celular, tienda y datos exactos. | K5, E |
| S23 | Al aprobar se revisan de nuevo permisos y datos. Desvincular el celular cancela lo pendiente. | K5, E |
| S24 | Queda registro de quién pidió, quién aprobó, cuándo y el resultado. | K5, E |

### Fuera de alcance

- Mensajes a los clientes de las tiendas, publicidad, cobranza, grupos y llamadas.
- Personas sin usuario de Vendix: siguen en QUI-1379, por el canal de la tienda.
- Una persona con usuarios distintos en empresas distintas: al inicio podrá conectar su celular a uno solo.
- App móvil de Vendix y tarjetas nuevas en el panel principal.

## Diseño

### Separación

1. **Número y cuenta de WhatsApp nuevos**, dentro del portafolio verificado de Vendix si Meta lo permite.
2. **Aplicación de Meta propia para este canal**, con secreto y dirección de entrada distintos. Así tampoco se mezclan los avisos sobre plantillas y cuenta.
3. **Alternativa:** la aplicación actual con [dirección propia para el número](https://developers.facebook.com/documentation/business-messaging/whatsapp/webhooks/override). Los eventos de plantillas y cuenta llegarían a la entrada común, y habría que separarlos antes de buscar una tienda.
4. **Protección en ambos casos:** la entrada de las tiendas rechaza el número de Vendix, y ninguna tienda puede conectarlo.

### Datos nuevos (migraciones que solo agregan)

| Tabla propuesta | Contenido |
|---|---|
| `platform_whatsapp_links` | Usuario, celular, identificador de Meta si llega, fechas, estado, tienda activa y silencio |
| `platform_whatsapp_link_codes` | Huella del código, usuario, vencimiento, uso e intentos |
| `platform_whatsapp_consents` | Texto y versión, aceptación, baja, fecha y medio |
| `platform_whatsapp_messages` | Dirección, identificador de Meta único, tipo, estado y costo; sin guardar secretos |
| Valor nuevo de canal en las colas | WhatsApp de Vendix, distinto del WhatsApp de la tienda |

La configuración cifrada reutiliza `platform_settings` con una clave distinta.

### Situaciones difíciles

| Situación | Respuesta |
|---|---|
| Celular perdido | Entro a Vendix y desvinculo, o lo hace un administrador. Se cancela lo pendiente. |
| Cambio de número | Vinculo el nuevo; el anterior se cierra. |
| Número reasignado a otra persona | **No soy yo** corta los avisos. Tras 180 días sin uso, Vendix pide confirmar otra vez (plazo propuesto). |
| Alguien ve mi código | No basta: falta mi confirmación del celular en Vendix. |
| Me envían un código ajeno | El chat explica a qué cuenta se conectaría, con el nombre parcial, y cómo cancelar. |
| Celular desbloqueado en otras manos | Puede leer mensajes ya recibidos. Por eso se limita el contenido y los cambios sensibles van a Vendix. |

### Lo que nunca va por WhatsApp

- Contraseñas, códigos de acceso, llaves o certificados.
- Números completos de tarjeta, cuenta bancaria o identificación.
- Salarios, nómina, salud, incapacidades o motivos médicos.
- Listas de clientes o sus datos de contacto.
- Enlaces abiertos o permanentes a reportes.
- Datos de una tienda a la que la persona no tiene acceso.

## Tasks

Alto riesgo: migraciones, accesos, separación entre tiendas y dinero.

### Entrega 0 · Comprobación en Meta (sin código)

- [ ] T0.1 Cuenta, número, medio de pago y plantillas en Meta (los hace el dueño del producto).
- [ ] T0.2 Confirmar que la cuenta propia envía y recibe con la aplicación separada; si no, usar la alternativa.
- [ ] T0.3 Aprobar las plantillas como «utility».

### Entrega 1

- [x] T1.1 Migraciones y configuración cifrada (S1, S2). Skill `vendix-prisma-migrations`.
- [x] T1.2 Entrada, cola y protección del número (S1, S2). Prueba: un mensaje al canal no crea nada en el CRM.
- [x] T1.3 Vincular, confirmar, cambiar y desvincular (S3 a S7). Skill `vendix-backend-auth`.
- [x] T1.4 Botones de respuesta en plantillas y envío con el canal de Vendix (S12).
- [x] T1.5 Avisos, preferencias, silencio, baja y reintentos (S8, S9, S13 a S15). Skill `vendix-notifications-system`.
- [x] T1.6 Salida para el cierre sobre lo publicado por QUI-1379 (S10, S11).
- [x] T1.7 Pantallas: Mis notificaciones, destinatarios y súper administrador. Skill `vendix-zoneless-signals`.
- [x] T1.8 Medir mensajes y costo por tienda, con interruptores general y por tienda.
- [ ] T1.9 Piloto con tiendas elegidas y revisión de H1 a H4.

### Entrega 2

- [x] T2.1 Extraer el cálculo de permisos para usarlo por usuario y tienda, sin duplicarlo (S16).
- [x] T2.2 Menú, cambio de tienda, ayuda y mensajes con botones o listas (S17, S20).
- [x] T2.3 Consultas fijas que reutilizan los reportes de Vendix (S18, S19). Skill `vendix-analytics-metrics`.
- [x] T2.4 Vex en modo consulta: sin herramientas de cambio y con su consumo de IA (S19, S20).
- [x] T2.5 Probar permisos revocados, varias tiendas y temas fuera del negocio.

### Entrega 3

- [x] T3.1 Permiso interno corto y limitado para las herramientas que hoy piden sesión. Requiere revisión de seguridad.
- [x] T3.2 Resumen, botones y aprobación de un solo uso con las piezas de Vex (S21 a S24).
- [x] T3.3 Lista cerrada de cambios permitidos.
- [x] T3.4 Probar doble toque, vencimiento, datos cambiados, permiso retirado y celular desvinculado.

**Archivos críticos:** `MW/*`, `BE/messaging/*`, `ST/notifications/*`, `ST/cash-registers/sessions/*`, `BE/domains/auth/strategies/jwt.strategy.ts`, `ST/vex/*`, `SCH` y las pantallas de Mis notificaciones y Meta del súper administrador.

**Verificación:** pruebas solo de cada cambio, con una ruta por ejecución; API con usuarios de prueba; pantallas por el dominio local. El primer envío real requiere autorización expresa.

## Riesgos, costos y marcha atrás

| Riesgo | Cómo se reduce |
|---|---|
| Un dato llega a otra tienda o persona | Canal separado y permisos revisados al enviar; prueba obligatoria |
| Meta considera que la IA es lo principal | Empezar con avisos, limitar los temas y poder apagar solo el asistente |
| Una sanción a la cuenta de Vendix afecta la conexión de las tiendas | Posible, pero no confirmado. Aplicación separada, pocos avisos y piloto; revisar la salud de la cuenta en T0.2 |
| Meta cobra un aviso como publicidad | Textos concretos y alerta cuando cambie la categoría |
| El gasto crece | Tope mensual, avisos agrupados y consultas sin IA |
| QUI-1379 cambia antes de publicarse | Empezar desde su versión final |
| Meta cambia reglas o precios | Revisarlos antes de cada entrega; ya hay un alza el 1-ene-2027 |
| Falta sustento legal | Texto de permiso y política de datos revisados por un abogado antes del piloto |

**Costos:** Meta según la sección 2.3; IA solo si se aprueba; un número nuevo y su recarga. No encontré cobro de Meta por registrar un número. No estimé honorarios legales.

**Marcha atrás**

1. Apagar el canal general, una tienda o solo el asistente. No requiere publicar código.
2. Correo, campana y el WhatsApp de cada tienda siguen funcionando.
3. Los mensajes pendientes se cancelan; no se envían tarde al reactivar.
4. Las tablas nuevas se conservan. No hay que deshacer datos existentes.

## Costo de referencia (Colombia)

Aviso «utility»: US$0,002 por mensaje desde el 1-ene-2027 (US$0,0008 antes).
50 personas con 3 avisos al día: unos US$9 al mes. Si Meta reclasifica un aviso
como publicidad cuesta US$0,0125; por eso se guarda la categoría y solo se
envían plantillas aprobadas como «utility».

## Log

- 24-dic-2026 · Análisis, plan y respuestas de negocio.
- 24-dic-2026 · Servidor de la entrega 1 (T1.1 a T1.5 y T1.8). Las preferencias por persona van en `platform_whatsapp_preferences` y no en `notification_subscriptions`: una fila ahí habría encendido también los avisos del navegador.
- 24-dic-2026 · Solo los avisos gastan el tope; las respuestas del chat se miden aparte. Si un envío queda sin confirmar no se repite. El tope por defecto es de 1.000 mensajes al mes.
- 24-dic-2026 · Probado contra Postgres real (25 casos) y con la aplicación completa arrancada. Sin mensajes reales ni llamadas a Meta.
- 24-dic-2026 · T1.6 lista sobre #2135: `VendixWhatsappNoticeChannel` es otra salida de la cola de QUI-1379 (sin cola nueva). El PDF se sube a Meta y viaja en el mismo mensaje. La diferencia de caja no se manda aparte a quien ya recibe el cierre, salvo «Enviar siempre» en su horario sin mensajes.
- 24-dic-2026 · Revisión 1: «Pedidos nuevos» ya no avisa las ventas de mostrador, CANCELAR desconecta hasta 24 horas después de conectar, un envío interrumpido queda sin confirmar y no como enviado, y un fallo pasajero que Meta informa después se reintenta en el cierre.
- 24-dic-2026 · T1.7: «Mi WhatsApp» en Mi perfil › Notificaciones; «Le llega por» en los destinatarios del cierre; «Avisos por WhatsApp» en Configuración › Notificaciones › Preferencias (consumo, tope y celulares conectados), también en el buscador; y Súper administrador › Integraciones › WhatsApp de Vendix (número, plantillas, interruptores y topes). Mientras Vendix no ofrece el canal, la tienda no ve nada de esto. También m1 a m6 de la revisión de wa-1.
- 24-dic-2026 · Entrega 2 (T2.1 a T2.5), servidor. Preguntan dueños y administradores (`owner`, `admin`) de tiendas con las consultas encendidas; el resto recibe la guía de siempre. Dos interruptores nuevos, ambos apagados: general (`assistant_enabled` en la configuración del canal) y por tienda (`PATCH store/vendix-whatsapp/store/assistant`). Falta ponerlos en las pantallas de T1.7.
- 24-dic-2026 · Las cinco consultas fijas usan los servicios de los reportes, no la IA. Todo lo demás va a Vex con una lista cerrada de 19 herramientas de lectura (`consult-tools.ts`), sin aprobación de planes ni tareas durables: no tiene cómo cambiar un dato. Gasta la bolsa de IA de la tienda.
- 24-dic-2026 · Las preguntas van en su propia cola para no demorar BAJA. El texto se borra de la cola al terminar y no entra al registro de mensajes; la conversación con Vex se guarda como la de la web, sin aparecer en su lista.
- 24-dic-2026 · El permiso que la persona acepta ahora cubre también las respuestas a lo que pregunte (versión `2026-12-24.2`). El canal sigue apagado y nadie lo había aceptado.
- 24-dic-2026 · Entrega 3 (T3.1 a T3.4), servidor. **T3.1 sin sesión ni llave:** el cambio guardado en `platform_whatsapp_approvals` es el permiso (10 minutos, un uso, atado a persona, celular, tienda y datos). Las herramientas que piden sesión (`write_endpoint`, `call_endpoint`) quedan fuera: el proceso que atiende el chat no tiene servidor web por donde llamarlas.
- 24-dic-2026 · Lista cerrada en `approval-changes.ts`, comparada en una prueba con las herramientas reales de Vex. Confirmar una transferencia es propio del canal; rechazarla sigue en Vendix.
- 24-dic-2026 · Dos interruptores más, apagados: `approvals_enabled` general y por tienda (`PATCH store/vendix-whatsapp/store/approvals`). Con #2149 unido, los cuatro interruptores (preguntar y aprobar, general y por tienda) quedaron en WhatsApp de Vendix y en Configuración › Avisos por WhatsApp. Permiso de la persona, versión `2026-12-24.3`.
- 24-dic-2026 · Entrega 3, revisión 1. El resumen ya no depende solo de lo que muestre cada herramienta: `approval-details.ts` dice dónde ve la persona cada dato que se va a ejecutar (medio de pago con su nombre, precio y total de los renglones, precio de venta nuevo, factura del proveedor), y un dato que no esté ahí impide aprobar. Los abonos y pagos a proveedores exigen el medio, y «efectivo» llega como `cash` para que entre a la caja. Al recibir se escribe el valor de lo recibido y al cancelar, lo pagado. CANCELAR sobre un cambio vencido no desconecta el celular y responder a un cambio no gasta el límite por hora.
- 24-dic-2026 · Entrega 3, revisión 2. «Ya pagado» y el valor que se escribe al cancelar salen de los pagos recibidos y los abonos, menos lo devuelto (`retainedMoney`), no de `orders.total_paid`. `create_pos_payment` sale de la lista: vende sin impuestos y no llega a contabilidad; se vende con `create_order` y se cobra con `pay_order`. Un medio de pago que no se reconoce o que puede ser efectivo («caja», «plata») se pregunta. Si una compra se aprueba y no se recibe, el chat lo dice.
- 24-dic-2026 · Entrega 3, revisión 3. El valor y los impuestos de cada renglón, y el total, salen de `OrdersService.quoteLines`: el mismo cálculo con que se guarda la orden. Un renglón sin producto del catálogo y con impuesto no se deja aprobar, porque la orden quedaría sin él. Al crear o cambiar una orden se dice su número y total; si Vex propone varios cambios, se avisa que va uno; un valor escrito tarde responde que venció; la transferencia muestra concepto y cliente.
- 25-dic-2026 · Entrega 3, revisión 4. Una orden con descuento, propina, productos por peso o con tarifa no cambia sus renglones por el chat: reemplazarlos borraría esos datos y el cliente quedaría cobrado por otro valor. Tampoco se despacha con un envío que cambie el total. Pagar una compra con retención pendiente dice cuánto se retiene y cuánto sale (`LateWithholdingService.previewOnPayment`, solo lectura). Al convertir una cotización se dice la orden creada y su total.
