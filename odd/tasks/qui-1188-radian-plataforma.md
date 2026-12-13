# QUI-1188 · Eventos RADIAN en facturas de plataforma

Objetivo: que el super-admin vea el estado de aceptación RADIAN de una factura de plataforma (consultado en la DIAN) y pueda registrar la aceptación tácita (034) cuando la ley lo permite.
Rama: `feat/qui-1188-radian-plataforma` (desde `origin/develop`). Entrega: `single-pr` (la orquestadora abre el PR). Tests: `heavy-lock.sh run -- npm run test:path -w apps/backend -- <ruta>` de a uno; frontend sin Karma (chequeo estático + `tsc`/`ngc` acotado).

## Historia de usuario

Como super-admin en Fiscal → Facturación de plataforma → Facturas, quiero ver la tarjeta «Aceptación RADIAN» de una factura de plataforma aceptada por la DIAN (estado + historial), actualizarla desde la DIAN y, cuando corresponda, registrar la aceptación tácita, para saber y dejar constancia de si el comercio aceptó la factura.

Pasos en pantalla:
1. Abrir una factura de plataforma aceptada (con CUFE), desde el modal de detalle o la página de detalle.
2. Ver la tarjeta «Aceptación RADIAN» con su estado (Sin acuse / Acuse / Recibido / Reclamada / Aceptada / Aceptada tácitamente) y el historial de eventos.
3. Pulsar «Actualizar desde la DIAN»: el historial muestra los eventos que el comercio registró (código, fecha, CUDE).
4. Si pasaron 3 días hábiles desde el recibo del bien (032) sin reclamo, aparece «Registrar aceptación tácita»; al confirmar, el evento 034 aparece en el historial con su estado DIAN y CUDE.

Criterios de aceptación observables:
- En una factura aceptada con CUFE la tarjeta muestra estado e historial sin error.
- En una nota crédito/débito, documento soporte o factura no aceptada, no aparece la tarjeta ni los botones RADIAN; la API responde error claro.
- Nunca se ofrecen 030–033 como acción (los registra el comercio).
- Las facturas de tienda se comportan igual que antes.

## Specs

- **S1** «Registrar y listar eventos funciona sobre facturas de plataforma (hoy fallan: `platform-dian-events.service.ts:132/:373` buscan en `invoices`).»
- **S2** «El evento queda ligado a la transmisión (`fiscal_transmissions`), no a `invoices`.» → tabla nueva `platform_dian_events` con FK `fiscal_transmission_id`, migración aditiva e idempotente.
- **S3** «Solo facturas aceptadas con CUFE; documentos soporte y notas no permiten eventos.»
- **S4** «Las facturas de tienda no cambian.» → `dian_document_events`, `DianEventsService` y sus endpoints intactos.
- **S5** Decisión de Aurora: «NO ofrecer 030-033 como acciones del emisor.» Vendix solo (a) CONSULTA en la DIAN los eventos del comercio y los guarda, y (b) registra el 034 «aceptación tácita» «pasados los días hábiles legales desde el recibo sin reclamo».
- **S6** UI: «tarjeta «Aceptación RADIAN» con estado e historial (consultado/sincronizado desde la DIAN y guardado en la tabla nueva de plataforma ligada a fiscal_transmissions), botón «Actualizar desde la DIAN», y «Registrar aceptación tácita» solo si se cumplen las condiciones.» En el modal y en la página de detalle (lo quitado en QUI-913, PR #1748). Estados vacío, carga, error y vista en celular; iconos del sistema, cero emojis.
- **S7** «Nunca enviar nada real a la DIAN durante el desarrollo (solo pruebas con mocks).»

## Decisiones (tomadas con la opción recomendada)

- D1 Tabla nueva `platform_dian_events` (no se toca `dian_document_events` ni se vuelve opcional `invoice_id`). `@@unique([fiscal_transmission_id, event_code])`: cada evento de la familia de recepción ocurre una vez por factura; la sincronización hace upsert. FK a `fiscal_transmissions` y `organizations` con `ON DELETE RESTRICT` (datos fiscales).
- D2 Columna `source`: `dian_sync` (leído de la DIAN, lo registró el comercio) o `vendix` (lo emitió Vendix: 034). Columna `event_date` = fecha efectiva informada por la DIAN.
- D3 Consulta: se reutiliza `DianSoapClient.getStatusEvent` (ya existe y está probado, sin uso) a través de un método nuevo y aditivo `DianDirectProvider.queryDocumentEvents(cufe)`. El parser es tolerante: decodifica `XmlBase64Bytes` y extrae cada `cac:DocumentResponse` con `cbc:ResponseCode` 030–051, `cbc:EffectiveDate`/`IssueDate`, `cbc:Description` y el `UUID` del evento. Supuesto: forma de la respuesta según Anexo técnico RADIAN; si la DIAN responde sin eventos o con otro formato, la tarjeta queda con lo guardado y se muestra el mensaje DIAN (no rompe).
- D4 034: condiciones validadas en backend: factura aceptada con CUFE; existe 032 con fecha; no hay 031 ni 033; no hay 034 aceptado; pasaron 3 días hábiles (art. 773 C.Co., Decreto 1154 de 2020, art. 2.2.2.53.4 del DUR 1074 de 2015) desde el 032, contando lunes–viernes sin festivos colombianos (se reutiliza `colombianHolidays` de fiscal-operations). Se transmite con `sendDocumentEvent` existente (`generated_by: 'issuer'`, receptor = snapshot del adquirente). Fila `pending` antes de transmitir; un reintento reutiliza la fila (consecutivo estable).
- D5 `POST sales-invoices/:id/events` solo acepta `034`; otros códigos → error nuevo `DIAN_EVENT_007` («los registra el comercio»). 034 sin condiciones → `DIAN_EVENT_006`.
- D6 `GET sales-invoices/:id/events` mantiene su forma (array) para no romper el servicio frontend; se añaden `GET sales-invoices/:id/radian` (resumen: estado, eventos, elegibilidad del 034) y `POST sales-invoices/:id/radian/sync`.
- D8 (r2) Veredicto DIAN del 034: solo un sobre SOAP con `StatusCode` real cuenta como respuesta; `unknown`/`PARSE_ERROR`/`TIMEOUT`/`NETWORK_ERROR`/`DIAN_UNAVAILABLE` o un SOAP fault → `error` (resultado desconocido). «Actualizar desde la DIAN» exige `StatusCode 00`, igual que el 034. Se guardan solo los eventos 030–034 (ciclo de aceptación; los repetibles no aplican a facturas de plataforma). El body del 034 se valida con `RegisterPlatformDianEventDto`.
- D9 (r2) Pendiente antes de producción, no ejecutable en desarrollo (no se envía nada real a la DIAN): capturar en habilitación una respuesta real de `GetStatusEvent` (con y sin eventos) como fixture del parser, anotar el `StatusCode` de éxito observado y confirmar en el Anexo el `ReceiverParty` del 034. Dry-run `migrate deploy` sobre una copia con datos antes del PR (Docker apagado en esta máquina).
- D7 Notas y documentos soporte del riel plataforma → `FISCAL_DOCUMENT_UNSUPPORTED` con mensaje claro; id inexistente → `INVOICING_FIND_001`.

## Tasks

| ID | Specs | Ruta | Estado | Commit |
| --- | --- | --- | --- | --- |
| P1 · Migración + modelo `platform_dian_events` | S2, S4 | inline | hecho | dbe0789b56 |
| P2 · Parser GetStatusEvent + `DianDirectProvider.queryDocumentEvents` | S5, S7 | inline | hecho | fff81bb142 |
| P3 · `PlatformDianEventsService` sobre `fiscal_transmissions` (resumen, sync, 034) + controlador + errores + specs | S1, S3, S5, S7 | inline | hecho | dfc7ecfe87 |
| P4 · UI: tarjeta, historial, «Actualizar desde la DIAN», «Registrar aceptación tácita» (modal y página) | S6, S3 | inline | hecho | 361809d030 |
| P5 · Verificación final por criterio + `tsc` acotado | S1–S7 | inline | hecho | b4835bcc7b |

Ruta: todo inline (tareas dependientes en cadena; ninguna dispara el Writer trigger). Risk: item 1 (migración aditiva) — sin mutación de filas.

## Log

- L1 (2026-12-08) Encargo: «Desarrollo: encargo qui-1188 — Eventos RADIAN en facturas de plataforma (Vendix)» + TICKET.md + decisión de alcance de Aurora (ver S5).
- L2 Inventario: `platform-dian-events.service.ts` busca en `invoices` (falla siempre); `DianEventsService` (tienda) no valida 034; `DianSoapClient.getStatusEvent` existe sin uso; `colombianHolidays` existe; UI quitada en `ac7125f2e` (#1748), métodos frontend `listPlatformDianEvents`/`registerPlatformDianEvent` conservados; adquirente en `fiscal_evidences` `platform_acquirer_snapshot`.
- L3 Tests (todos con heavy-lock, uno a uno, `jest --config jest.isolated.config.js`: el config por defecto revienta el heap con los tipos de Prisma, como documenta el propio repo): dian-status-event.parser 6/6, provider.query-events 3/3, platform-radian.rules 16/16, platform-dian-events.service 25/25. No-regresión: dian-direct.provider 19/19, dian-soap.client 19/19, dian-events.service (tienda) 18/18. Todas las llamadas DIAN son mocks.
- L4 Compilación acotada: `tsc` sobre los archivos backend tocados y `ngc -p tsconfig.buildcheck.json` del frontend sin errores propios. Fallas ambientales ajenas: `nodemailer` y `grapesjs` no instalados en el node_modules local (también impiden cargar `platform-invoicing.controller.spec.ts`).
- L5 Cliente Prisma generado solo en este worktree (overlay local de node_modules) para no pisar el compartido. Dry-run SQL de la migración pendiente: Docker apagado; la migración es solo CREATE TABLE/INDEX/FK idempotente, sin mutación de filas.
- L6 Verificación por criterio: S1/S2 (servicio lee fiscal_transmissions y escribe platform_dian_events, spec), S3 (DIAN_EVENT_001 sin aceptación/CUFE; FISCAL_DOCUMENT_UNSUPPORTED en notas crédito/débito y documento soporte; la UI solo monta la tarjeta con aceptada+CUFE y se oculta ante esos códigos), S4 (`git diff` del riel tienda: 0 líneas borradas, solo un método aditivo del proveedor; dian-events.service.spec tienda 18/18), S5 (030-033 → DIAN_EVENT_007; 034 solo con 032 + 3 días hábiles sin 031/033, reconfirmado en la DIAN), S6 (tarjeta en modal y página), S7 (mocks).

- L7 (2026-12-08) Corrección tras revisión ciega r1 (86/100). H1 034 con `cbc:Note` juramentada (builder bc2ed41f4e + servicio 551b492b9f); H2 reconfirmación solo con `StatusCode 00`; H3 fallo sin veredicto DIAN → `error`; H4 P2002 y reclamo condicional del reintento → 409 `DIAN_EVENT_003` (pending abandonado > 5 min se puede retomar); H7 `document_type` del snapshot (551b492b9f), `app-button` en Reintentar y «bien o servicio» (112840727a); H5 permisos de los 4 endpoints RADIAN (cf06143939). Tests (heavy-lock, uno a uno): ubl-application-response.builder 15/15, platform-dian-events.service 32/32, platform-invoicing.controller 15/15 (con mock virtual de `nodemailer`, ausente del node_modules local). H6 dry-run sigue pendiente: Docker (colima) apagado.

- L8 (2026-12-08) Corrección tras revisión ciega r2 (85/100). H1 034 sin veredicto (forma real del timeout: `status_code 'unknown'`, `response_xml ''`; y SOAP fault) → `error` (e92e983065); H2 sync con `StatusCode` ≠ 00 → fallo con mensaje DIAN (b4b3f55757); H4 `last_synced_at` de la consulta sin eventos y texto de la tarjeta (cb749ef1d4); H5 DTO (66dfef02a8); H6 solo 030–034 (ba3a8b41cb). H3 y H7 → D9. Tests (heavy-lock, uno a uno): platform-dian-events.service 37/37, platform-dian-event.dto 8/8, platform-invoicing.controller 15/15 (mock virtual temporal de `nodemailer`/`grapesjs` fuera del repo).
