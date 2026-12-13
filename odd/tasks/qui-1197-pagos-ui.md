# QUI-1197 · Fase 2 — módulo Pagos usable en la web (UI + «Revertir validación»)

Objetivo: dejar el módulo Pagos del PR1 (API) usable en el admin de la tienda para una demo con el equipo. Rama `feat/qui-1197-pagos-ui` apilada sobre `feat/qui-1197-pagos-base` (PR1); se rebasa sobre `origin/develop` cuando el PR1 se mergee. Entrega `single-pr`. Runners: Jest backend (`jest.isolated.config.js`, una ruta) y Karma/Jasmine frontend (un spec), siempre con `heavy-lock.sh`.

## Historia de usuario

Como dueño o administrador de una tienda en el admin de Vendix (`https://<tienda>.vendix.com/admin`), quiero una entrada **Pagos** en el menú donde vea todos los pagos de mis clientes, valide o rechace las transferencias pendientes, revise los avisos que llegan de mi banco y revierta una validación equivocada, para confirmar transferencias rápido sin abrir orden por orden.

Pasos en pantalla:
1. En el menú, grupo **Órdenes**, pulsa **Pagos**. Ve las pestañas **Pagos**, **Por validar**, **Bandeja de avisos** y **Asistente de validación**.
2. Pestaña **Pagos**: ve cuatro tarjetas (total recibido en el periodo, pendientes por validar con cantidad y valor, validados hoy, rechazados), un buscador, filtros (fechas, estado, estado de validación, método, cuenta de destino, origen, canal, con/sin comprobante, rango de valor), orden por fecha o valor, paginación y el botón **Exportar** que baja un Excel con los filtros aplicados.
3. Pulsa un pago: se abre su **detalle** con datos, cliente, origen enlazado (botón para ir a la orden o a la solicitud), el comprobante en grande con zoom, el historial y, si el asistente está activo, los avisos candidatos con puntaje, banda (Verificado / Revisar / Sin coincidencia / Alerta) y explicación en una línea.
4. En el detalle pulsa **Validar** (con un aviso candidato o sin aviso): el pago queda validado y la orden avanza. Pulsa **Rechazar**, escribe el motivo (obligatorio) y confirma: el pago queda rechazado y el historial muestra el motivo.
5. Si es administrador y el pago de una orden ya estaba validado desde Pagos, ve **Revertir validación**; escribe el motivo y confirma: el pago queda anulado, la orden vuelve a «creada» sin pago y el aviso del banco queda libre para enlazarse al pago correcto.
6. Pestaña **Por validar**: ve primero los pagos más antiguos, con su mejor candidato si el asistente está activo, y valida o rechaza desde la fila sin abrir el detalle.
7. Pestaña **Bandeja de avisos**: ve cada aviso (banco, valor, fecha y hora, cuenta destino, pagador, estado: asignado, sin asignar, no confiable, descartado; formato no reconocido como «Revisar»). En un aviso sin asignar pulsa **Enlazar a un pago**, elige un pago pendiente y confirma. Si el aviso ya se usó, ve con qué pago (enlace al detalle). Puede descartar un aviso con motivo.
8. Pestaña **Asistente de validación**: en esta fase muestra un estado vacío que explica que la configuración llega en la siguiente fase (F3 la reemplaza).
9. En el celular todo se ve en tarjetas, sin desbordes; iconos del sistema, sin emojis; estados de carga, vacío y error.

## Specs

Citas literales del brief de F2/F3 (`BRIEF-F2F3.md`) y del ticket (`ticket-pagos.md`).

- **S1 · Menú y acceso.** «Entrada **Pagos** en el menú del admin de tienda, todas las industrias, permisos `store:payments:view` / `store:payments:validate` (D13), clave de panel UI `payments` (D14, con la copia byte a byte y la spec de paridad).»
- **S2 · Pestaña Pagos.** «**Pagos** (listado unificado, tarjetas de resumen, filtros, búsqueda, orden, paginación, export a Excel si el backend lo permite o con lo que ya exista en el frontend)». Ticket 4-6: columnas «fecha y hora, cliente, origen (orden, anticipo, separe, reserva) con su número, método de pago, cuenta de destino, valor, estado, estado de validación (con su indicador de confianza si el asistente está activo) y si tiene comprobante»; tarjetas «total recibido en el periodo, pendientes por validar (cantidad y valor), validados hoy, rechazados»; «Exportar a Excel con los filtros aplicados».
- **S3 · Por validar.** «**Por validar** (cola, más antiguos primero, validar/rechazar rápido)».
- **S4 · Bandeja de avisos.** «**Bandeja de avisos** (estado de cada aviso incluido «sin leer / revisar» y «no confiable», enlace manual a un pago pendiente, bloqueo de doble uso mostrando con qué pago se usó)».
- **S5 · Pestaña Asistente.** «**Asistente de validación** (la llena F3; en F2 deja la pestaña con un estado vacío decente o escóndela hasta F3)».
- **S6 · Detalle.** «**Detalle del pago**: datos, cliente, origen enlazado con acceso directo, comprobante grande con zoom, historial, candidatos del banco con puntaje, banda (Verificado / Revisar / Sin coincidencia / Alerta) y explicación en una línea. Acciones Validar, Rechazar (motivo obligatorio)».
- **S7 · Revertir validación.** «**Revertir validación** (solo administradores, con motivo; si el backend no lo tiene, impleméntalo en el backend con la misma disciplina del PR1: confirmador/servicios existentes, auditoría, tests).»
- **S8 · Solicitudes de pago.** ««Solicitudes de pago» queda como un origen más del listado, sin quitar sus pantallas actuales.»
- **S9 · Calidad.** «componentes y estilos del sistema de diseño de Vendix, iconos del sistema, CERO emojis, estados vacío/carga/error, celular cuidado, montos con formato de moneda uniforme.»

## Decisiones tomadas

- **E1 · Ubicación en el menú.** Grupo **Órdenes**, después de «Ordenes de Venta», icono `wallet`, ruta `/admin/payments`. Es donde el diagnóstico la recomendó y donde ya vive «Solicitudes de pago».
- **E2 · Panel UI `payments`.** `default_visible_for_privileged_users = true` (útil para toda tienda; el permiso sigue mandando), `show_new_badge = yes`. Industrias `'all'`. Se agrega a `PANEL_UI_FALLBACK`, `APP_MODULES` (hijo de Órdenes), catálogo de rutas, `moduleKeyMap` y a los defaults del rol `manager` (D13 le da los permisos); supervisor y cajero no.
- **E3 · Rutas.** `/admin/payments` con hijos `list` | `queue` | `notices` | `assistant` (pestañas de `app-sticky-header` que navegan) y `/admin/payments/detail/:ref` como página de detalle (cabe el comprobante grande y permite enlazar desde un aviso usado). El guard del panel resuelve la clave por prefijo de ruta.
- **E4 · Exportar.** El backend no tiene export del centro de pagos: se exporta en el navegador con la librería `xlsx` que ya usa el frontend, recorriendo las páginas del listado con los filtros aplicados (máximo 5.000 filas; se avisa si se corta).
- **E5 · Candidatos del detalle.** La API devuelve `notice_id` + puntaje; la UI pide cada aviso (`notices/:id`) para mostrar banco, valor, fecha y pagador. Sin cambio de backend (el PR1 sigue en revisión en otra rama).
- **E6 · Revertir validación = anular el pago con el servicio existente.** Solo pagos de **orden** validados desde Pagos (registro `validated`). Reusa `OrderFlowService.cancelPayment` (el «Anular pago» de administradores: anula, revierte contabilidad con `payment.voided`, compensa caja, bloquea órdenes finalizadas o facturadas). Se exige que la transferencia sea el único pago activo de la orden (si no, 409 y se anula desde la orden). Después se libera el aviso (vuelve a su confianza original), el registro queda `rejected` con el motivo, se registra el evento `validation_reverted` y la auditoría. Anticipos: 409 `PAYVAL_REVERT_UNSUPPORTED` (no existe des-confirmación de anticipos; la UI no muestra el botón). Sin migración: no se agrega estado «revertido» al enum; el historial distingue la reversión.
- **E7 · Solo administradores.** El endpoint usa `RolesGuard` con owner/admin (igual que `cancel-payment`) además de `store:payments:validate`; la UI muestra el botón solo a owner/admin.
- **E8 · Pestaña Asistente en F2.** Visible con un estado vacío que explica qué hará y que la configuración llega en la siguiente versión; F3 la reemplaza.
- **E9 · Filtro de valor.** Rangos predefinidos en un select (hasta 100 mil, 100 mil a 500 mil, 500 mil a 2 millones, más de 2 millones) que se traducen a `amount_min`/`amount_max`; el desplegable de filtros no tiene campo numérico libre.
- **E10 · Filtro por cuenta destino.** Endpoint propio de solo lectura `GET store/payment-center/bank-accounts` con `store:payments:view`, que devuelve nombre, banco y últimos 4 dígitos (nunca el número completo). El endpoint contable exige permisos de contabilidad que un cajero o administrador de pagos puede no tener.

- **E11 · Indicador de confianza en el listado.** El listado (`payments`) adjunta la mejor sugerencia del asistente solo a las filas pendientes, con el mismo helper que la cola (`attachMatches`). La pestaña Pagos la muestra en la columna «Asistente».
- **E12 · Validar desde la fila de la cola.** Solo una sugerencia «Verificado» o «Revisar», sin ambigüedad, se usa con un clic, y la confirmación muestra su banda y su puntaje. «Alerta» y «Sin coincidencia» validan sin aviso o se deciden en el detalle.
- **E13 · Reversión idempotente.** Si el pago ya está anulado (un reintento tras la advertencia de contabilidad, o «Anular pago» desde la orden), «Revertir validación» no vuelve a anular: solo libera el aviso y cierra el registro. Riesgo residual aceptado (P3-1): la verificación de «único pago activo» corre fuera del candado de `cancelPayment`; para cerrarla habría que cambiar la anulación compartida de órdenes, fuera de alcance.
- **E14 · D18 del PR1 visible en la UI.** El PR1 sumó D18 (decisión de Rafael): los avisos leídos a medias (`unrecognized` o `partial`) se ven en la Bandeja como «Sin leer / revisar» (filtro `needs_review`), el original se descarga mientras exista y los candidatos no confiables llevan `trust_label`. La UI lo muestra: opción «Sin leer / revisar» en el filtro de estado (viaja como `needs_review`), motivo en la fila, acción «Descargar original» solo con permiso de validar y `raw.available`, la etiqueta de no confiable y la nota «Sin leer / revisar» en los candidatos del detalle. Un aviso `partial` (valor y fecha leídos) sigue enlazable a mano.

## Tasks

| ID | S# | Ruta | Estado | Commit / evidencia |
|---|---|---|---|---|
| T1 | S7 | delegado (escritor backend, paralelo con T2): servicio + endpoint de reversión, códigos de error, specs | hecho | `6ac5f5ed8` (+ correcciones de R1-R3); revert 19/19, controlador 3/3 |
| T1b | S3 | inline: endpoint de cuentas destino para el filtro (E10) | hecho | `6ac5f5ed8`; lookup 3/3 |
| T2 | S1-S6, S8, S9 | inline (orquestador): panel UI `payments`, rutas, menú, servicio HTTP, pestañas, detalle, bandeja, export | hecho | `a0841d40e`..`eeee92b42`; frontend AOT 55/55, query 19/19 |
| T3 | todos | revisión ciega ≥95 sin P0/P1 (proceso nuevo, Opus) | hecho | R1 82, R2 91, R3 95, R4 96, R5 95 PASS sobre `eeee92b42` |

Ruta: T1 y T2 son unidades independientes con superficies disjuntas (backend `payment-validation/` vs `apps/frontend` + config de panel), cada una de varios archivos y más de 100 líneas, lanzadas juntas (Writer trigger a).

## Log

- L1 (2026-12-08, pedido original): brief `QUI-1197 · Fases 2 y 3 — módulo Pagos USABLE en la web + asistente y configuración` (Rafael vía Aurora, 8-dic 12:48): «probarlo en una DEMO con el equipo y sus cuentas, así que tiene que quedar **usable en la web**». Fase 2 citada en las Specs.
- L2 (2026-12-08): exploración. API del PR1 en `store/payment-center` (listado, resumen, detalle, cola, avisos, candidatos, validar, rechazar, enlazar, descartar, configuración). No hay reversión ni export. `cancelPayment` (order-flow.service.ts:4488) es la anulación de administradores reutilizable. Paridad `module-industries.parity.spec.ts` ya existe.
- L3 (2026-12-08): T1 auditado por el orquestador (diff contra superficie, spec 13/13, spec de acciones 45/45). T1b agregado por E10. Playwright MCP no disponible (npx fuera del PATH): verificación de UI con specs karma JIT.
- L4 (2026-12-08): revisión ciega R1, 82/100 sin P0/P1. Se corrigen P2-1 a P2-6 y P3-2, P3-3, P3-5, P3-8 y P3-10. Quedan como notas: P3-1 (E13), P3-4 (la reversión cuenta como rechazo en la tarjeta, por E6 sin migración), P3-6 (el enlace «Ver pago» identifica el uso), P3-7 (`unclaimedStatus` vive en un archivo del PR1 que cierra otro agente), P3-9 (las etiquetas de rango son COP).
- L5 (2026-12-08): revisión ciega R2, 91/100 sin P0/P1. Se corrigen:
  - P2-1: con el asistente apagado se ocultan la columna «Asistente», la insignia y el lote, y se muestra «Asistente: Apagado».
  - P3-1: la reversión toma el registro con `updateMany` y estado `validated`, así que la segunda reversión concurrente es un no-op con 409.
  - P3-2: `captured` ya no se ofrece para revertir.
  - P3-3: el detalle cancela los candidatos en vuelo.
  - P3-4: la cola dice «Sin resultados» al buscar.
  - P3-5: el estado de error tiene botón «Volver».
  - P3-6: «Volver» regresa a la pestaña de origen.
  - P3-7: el export pide `include_match=false`.
  - P3-8: los rangos tienen el borde inferior exclusivo.
  - P3-10: specs de componentes de la cola, el listado y el detalle.
  - P3-11: se usa `validationColor`.

  P3-9 queda verificado sin cambios: owner y admin heredan `store:payments:*` por el prefijo `store:` del seed y por la migración del PR1.
- L6 (2026-12-08): revisión ciega R3, 95/100 PASS sin P0/P1/P2. Se corrigen P3 baratos antes de la R4: la reversión responde éxito a quien anuló aunque otra persona cerró el registro (P3-1); «Revertir validación» solo con orden en un estado que deja anular el pago, salvo pago ya anulado (P3-2, P3-3, `isRevertible`); el detalle cancela su petición anterior (P3-4). El PR1 sumó D18 (676ad970a); se agrega E14 y la rama se rebasa sobre la nueva punta del PR1. Quedan como notas: P3-5 (specs de modal y visor), P3-6 (los candidatos del modal ignoran la búsqueda: van primero a propósito), P3-7 (la ruta de detalle no tiene guard propio; la API exige el permiso).
- L7 (2026-12-08): rama rebasada sobre la nueva punta del PR1 (`d66d5d1c1`); único conflicto en `error-codes.ts` (bloques nuevos de ambos lados, se conservan). El PR1 ahora pide confirmación al enlazar un aviso fuera de la ventana o a una cuenta no configurada (`PAYVAL_NOTICE_OUT_OF_WINDOW_ACK_REQUIRED`, mismo `acknowledge_untrusted`): la UI muestra «Aviso fuera de lo esperado» y reintenta confirmado. Tests: backend 19 + 19 + 3, frontend `payment-center` con AOT 52/52. Punto de corte para el rebase a develop: `d66d5d1c1` (o la punta del PR1 que se mergee).
- L8 (2026-12-08): revisión ciega R4 sobre `9abe17a41`: 96/100 PASS sin P0/P1/P2. Gate de F2 cumplido. Quedan como notas para después del merge:
  - P3-1: el filtro «Sin leer / revisar» combina con los estados por intersección y puede listar avisos asignados.
  - P3-2: el error de «Descargar original» no lee el mensaje del backend porque llega como Blob.
  - P3-3: la confirmación de «fuera de lo esperado» no detalla `warnings`.
  - P3-4: el texto de «Revertir validación» no cambia cuando el pago ya está anulado.
- L9 (2026-12-08): el PR1 se mergeó a develop (#1788, punta `16d0e094`). La rama se rebasa con `--onto origin/develop d66d5d1c1` sin conflictos. El último commit del PR1 separa las confirmaciones: `acknowledge_untrusted` (no confiable o leído a medias) y `acknowledge_warnings` (fuera de ventana o cuenta no configurada), con la lista en `details.pending_acknowledgements`. La UI lo adopta: una sola confirmación que nombra cada riesgo pendiente y un reintento con las banderas que correspondan; si aparece un riesgo nuevo entre medio, pregunta de nuevo y conserva lo confirmado. Tests sobre develop: backend 19 + 19 + 3 + 3, frontend AOT 55/55. Como toca el flujo de validar tras el PASS, se pasa la R5.
- L10 (2026-12-08): revisión ciega R5 sobre develop (`eeee92b42`): 95/100 PASS sin P0/P1/P2. Se actualiza la tabla de tareas (P3-9). Quedan como notas para después del merge: P3-1 (error de descarga como Blob), P3-2 (filtro por intersección), P3-3 (insignia combinada no confiable + sin leer), P3-4 (`refLabel` usa el id del pago), P3-5 (texto de revertir con pago anulado), P3-6 (textos en inglés de `cancelPayment` en una carrera), P3-7 (URL firmada del comprobante vence), P3-8 (tercera confirmación sin texto propio).
