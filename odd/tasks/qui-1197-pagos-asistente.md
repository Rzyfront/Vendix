# QUI-1197 · Fase 3 — Asistente de validación (configuración, sin IA)

Objetivo: la pestaña **Asistente** del módulo Pagos deja configurar el asistente de punta a punta para la demo. Rama `feat/qui-1197-pagos-asistente` (desde la punta de F2). Entrega: un PR a `develop` después de F2. Runner: jest aislado (backend) y karma JIT/AOT (frontend), siempre con heavy-lock.

## Historia de usuario

Como administrador de una tienda Vendix, en el panel web (Pagos → Asistente), quiero activar el asistente, obtener una dirección de correo única, seguir una guía corta para que Bancolombia y mi correo le reenvíen los avisos, y probar en vivo que llegan, para que Vendix me sugiera qué aviso del banco corresponde a cada transferencia por validar.

Pasos en pantalla:
1. Entrar a **Pagos → Asistente**. Con el asistente apagado (por defecto) se ve el interruptor general, qué hace y el texto de privacidad.
2. Encender **Asistente de validación** y luego **Correo de avisos bancarios**: aparece la dirección única con los botones **Copiar** y **Cambiar dirección**.
3. Leer la guía: pestaña **Bancolombia** (qué activar en la app), luego **Gmail** (reenvío y filtro; el código de confirmación aparece en pantalla cuando llega) y **Outlook** (reenvío y aviso de Microsoft 365).
4. Elegir las **cuentas de destino**, escribir el **remitente autorizado**, ajustar la **ventana** y la **tolerancia** y guardar.
5. Pulsar **Probar**: la pantalla queda esperando y muestra «Recibimos tu aviso de Bancolombia (fecha)», o el mensaje de correo ilegible, o el de correo descartado.
6. Ver el **estado de la conexión**, los **bancos admitidos** (Bancolombia activo; BBVA y Davivienda «próximamente»), el modo **Automático** deshabilitado con «disponible pronto» y **Mejorar precisión con IA** deshabilitado con «próximamente».

Criterios observables:
- Con el asistente apagado la tienda funciona igual (validación manual) y la pantalla lo dice.
- La dirección no lleva el nombre ni el NIT; copiar muestra un aviso de copiado; cambiarla pide confirmación y la anterior deja de recibir.
- El código de Gmail se ve solo mientras está vigente.
- «Probar» confirma en vivo sin recargar la página y se detiene solo a los 10 minutos con un mensaje claro.
- Sin emojis, con iconos del sistema, estados de carga y error, y usable en el celular.

## Specs (citas del brief, verbatim)

- **S1** «Interruptor general (apagado por defecto)».
- **S2** «dirección única y opaca con botón copiar y rotar».
- **S3** «**guía corta por banco dentro de la pantalla** (Bancolombia primero: qué activar en la app del banco para recibir alertas de transferencias por correo; luego pestañas Gmail y Outlook: cómo crear el reenvío automático, código de confirmación de Gmail mostrado en pantalla)».
- **S4** «bancos admitidos (Bancolombia activo; BBVA, Davivienda «próximamente»)».
- **S5** «cuentas de destino (de las cuentas existentes), remitente autorizado, ventana, tolerancia, modo, umbral, tope, texto de privacidad».
- **S6** «**Botón «Probar»**: deja la pantalla esperando y confirma en vivo (sondeo corto o el mecanismo de tiempo real que ya use el frontend) cuando llega el primer aviso a esa dirección: «Recibimos tu aviso de Bancolombia (fecha)», o si llegó algo ilegible, «Llegó un correo pero no lo pudimos leer; quedó guardado para revisión». Estado de la conexión (ticket 18).»
- **S7** «**Modo automático** (ticket 23–24): … si te parece demasiado riesgo para hoy, déjalo deshabilitado con «disponible pronto» y anótalo como decisión.»
- **S8** «La IA (ticket 25–28) NO va: el interruptor aparece deshabilitado con «próximamente».»
- **S9** «En la descripción del PR de F3 escribe un **paso a paso corto para la demo**».
- Ticket 17: «Aviso para Microsoft 365 de que el administrador puede tener bloqueado el reenvío externo.» Ticket 30: texto de privacidad (qué se lee, qué se guarda y por cuánto, sin claves ni saldos, responsabilidad del modo automático, descarte de lo que no es aviso, original máximo 90 días).

## Decisiones tomadas

- **G1 · Modo automático deshabilitado («disponible pronto»).** El lector de Bancolombia aún no tiene muestras reales (D18 del PR1). Autovalidar dinero con un lector sin muestras reales es el riesgo que el brief permite evitar. El backend ya rechaza `mode=auto` (409 `PAYVAL_MODE_UNAVAILABLE`). La UI muestra la opción deshabilitada con su razón. El umbral y el tope se pueden configurar desde ya: quedan guardados para cuando el modo exista, y la pantalla lo dice.
- **G2 · «Probar» con sondeo corto a un endpoint nuevo de solo lectura.** `GET store/payment-center/assistant/test-result?since=<ISO>` devuelve el correo más reciente que llegó a la dirección después de `since`. Datos que devuelve: tipo (aviso, código de Gmail o descartado), banco, fecha, `parse_status` y el motivo del descarte. Se sondea cada 5 s durante 10 minutos máximo. No toca la recepción ni el lector (regla del brief): solo lee `bank_payment_notices` y `payment_assistant_settings.gmail_code_received_at` de la tienda.
- **G3 · Mensajes de «Probar».** El aviso leído muestra «Recibimos tu aviso de Bancolombia (fecha)». Un aviso no reconocido (`parse_status=unrecognized`) muestra «Llegó un correo pero no lo pudimos leer; quedó guardado para revisión». Si llega el código de Gmail, se ve el código. Un correo descartado (no es del banco, no es un aviso de pago, ilegible, virus o spam) muestra un mensaje que explica el motivo, sin guardar su contenido.
- **G4 · Guardado.** Los interruptores guardan al instante. Los campos numéricos y de texto se guardan con un botón **Guardar cambios**. Los rangos se validan en pantalla con los límites que devuelve la API (`limits`). La tolerancia porcentual se muestra en %.
- **G5 · Permisos.** Ver la pestaña exige `store:payments:view`. Cambiar la configuración, rotar la dirección y ver el código exigen `store:payments:validate`, igual que la API. Sin ese permiso, la pantalla queda en solo lectura.

## Tasks

| ID | S# | Ruta | Estado | Commit / evidencia |
|---|---|---|---|---|
| U1 | S6 | inline: endpoint `assistant/test-result` + spec | hecho | 2465ea896 · jest 10/10 |
| U2 | S1-S8 | inline: página Asistente (servicio, interfaz, componentes, specs) | hecho | b329af6d3, 77f8305c6 · karma página 14/14 |
| U3 | todos | revisión ciega ≥95 sin P0/P1 (proceso nuevo, Opus) | hecho | R1 89/100, R2 96/100 PASS sobre `37d41267c` |

## Log

- L1 (2026-12-08, pedido original): brief `QUI-1197 · Fases 2 y 3 — módulo Pagos USABLE en la web + asistente y configuración`, sección «Fase 3 — Asistente y configuración (sección C del ticket, sin IA)», citada en las Specs.
- L2 (2026-12-08): exploración de la API del PR1. `assistant/settings` GET/PATCH, `mailbox/rotate`, `gmail-code`, `status`. Hay 5 bancos en `SUPPORTED_BANKS`. La recepción guarda los descartes como `bank_payment_notices` con `status=discarded` y `status_reason`. Los avisos no reconocidos quedan con `parse_status=unrecognized`.
- L3 (2026-12-08): F3 rebasada sobre la punta de F2 tras la ronda 2 de F2 (9f4e864a2). Arreglo del spec: `Validators.email` rechaza un correo con espacios, el test usa 'Pagos@Tienda.co'. Specs de `payment-center` con `--aot` sobre la rama rebasada: 56/56. Siguiente: revisión ciega R1.
- L4 (2026-12-08): revisión ciega R1, 89/100 sin P0/P1. Se corrigen:
  - P2-1: «Probar» ya no usa el reloj del navegador. La primera consulta va sin `since`; el servidor arranca en su hora menos 30 s y devuelve el `since` que usó, que las consultas siguientes reenvían.
  - P2-2: las cuentas de destino se cargan también para quien solo puede ver, y las opciones unen las cuentas de la tienda con las configuradas.
  - P3-1: `trusted` sale del veredicto de recepción (`status_reason`), no del estado actual; texto del descarte `manual`.
  - P3-2: el texto de no confiable depende de la causa (`unsigned` o `forwarder_not_authorized`).
  - P3-3: «Probar» tolera fallos de red y muestra el error tras 3 seguidos.
  - P3-4: cada prueba lleva su propio estado (`since`, fallos, en vuelo).
  - P3-5: abrir la guía de Gmail busca el código; un código vencido se oculta.
  - P3-6: el tope por defecto se formatea con la moneda de la tienda.
  - P3-7: el modo es una lista informativa, sin roles de radio.
  - P3-8: `pristine` como signal alimentado por `form.events`.
  - P3-9: specs de la guía, del sondeo (error, apagar, destruir), de solo lectura y de los metadatos de permisos del controlador.
  - P3-10 (S9) queda para la descripción del PR.
- L5 (2026-12-08): revisión ciega R2: 96/100 PASS sin P0/P1/P2. Gate de F3 cumplido. Quedan como notas para después del merge:
  - P3-1: «Probar» informa el correo más reciente y no prioriza el aviso.
  - P3-2: el código de Gmail se pide al cargar y queda auditado como revelado aunque no se abra la guía.
  - P3-3: el código vencido no se oculta sin un nuevo cálculo de la vista.
  - P3-4: el test de `pristine` no cubre `discard()`.
  - P3-5: el % se muestra con punto; las etiquetas del modo son fijas.
  - P3-6 (S9) va en la descripción del PR.
