# Configuración → Plantillas unificadas + Diseñar con Vex (QUI-1199)

Objetivo: un solo módulo **Configuración → Plantillas** (impresión, correo y WhatsApp) con editores profesionales, variables confiables, historial de versiones y «Diseñar con Vex», sin que ninguna tienda existente cambie lo que imprime o envía.
Rama: `feat/qui-1199-plantillas` (desde `origin/develop`). Entrega: un PR a `develop` al cerrar todas las fases (lo publica Sol). Runner: `npm run test:path -w apps/backend -- src/<ruta>` y el spec de frontend del archivo tocado, uno por invocación, siempre con `~/.openclaw/workspace/scripts/heavy-lock.sh run -- <comando>`.
Estado: P0 (este plan) cerrada. Por instrucción de Rafael el plan no espera aprobación: va dentro del mismo PR.

> Convención de evidencia: `BE` = `apps/backend`, `BE/src` = `apps/backend/src`, `FE` = `apps/frontend/src/app`, `PF` = `BE/src/domains/store/print-formats`, `WT` = `BE/src/domains/store/customers/crm/templates`, `FWT` = `FE/private/modules/store/customers/crm/whatsapp-templates`, `FPF` = `FE/private/modules/store/settings/print-formats`, `FET` = `FE/private/modules/store/marketing/email-templates`. Líneas tomadas sobre `13e1ef800`; pueden moverse ±20 con cada merge de develop.

---

## User story

Como dueño o administrador de una tienda en el panel de Vendix (`https://<tienda>.vendix.com/admin`), quiero un único módulo **Plantillas** dentro de Configuración donde cree, edite, previsualice y gestione mis plantillas de impresión, de correo y de WhatsApp, con editores pulidos, sin errores al guardar y con ayuda de Vex para diseñar, para dejar mis documentos y comunicaciones perfectos sin buscarlos por toda la aplicación.

**Pasos para probar (humanos, en pantalla):**
1. Inicia sesión como `owner@techsolutions.co` (seed `BE/prisma/seeds/users.seed.ts`) en `https://<tienda>.vendix.com/admin`.
2. Abre el menú **Configuración → Plantillas**. Verás un encabezado fijo con tres pestañas en este orden: **Formatos de impresión**, **Correo**, **WhatsApp**. Baja con el scroll: el encabezado y las pestañas siguen visibles.
3. En **Formatos de impresión** busca «ticket», abre **Ticket de venta POS** y pulsa **Editar**. El editor abre sin errores, con la vista previa al tamaño real del papel (80 mm) a la derecha.
4. Oculta el bloque **Datos fiscales del cliente**, arrastra el bloque **QR** arriba de **Totales**, cambia la tipografía a 11 pt e inserta la variable **Número de mesa** desde el panel de variables con un clic. La vista previa cambia al instante.
5. Escribe a mano `{{orden.numero_malo}}` en un texto: queda marcado en rojo con «La variable `orden.numero_malo` no existe para este formato» y **Guardar** queda deshabilitado hasta corregirlo.
6. Corrige, pulsa **Guardar**: ves «Plantilla guardada» y en **Historial** aparece una versión nueva con tu nombre y la hora.
7. Pulsa **Prueba de impresión**: el ticket que sale del navegador es idéntico a la vista previa. Pulsa **Descargar PDF**: el PDF tiene el mismo contenido y el ancho del rollo.
8. Abre **Diseñar con Vex**, escribe «hazme un ticket minimalista con el logo centrado y el QR más grande». Ves el saldo de IA disponible, la propuesta aparece en la vista previa con **Aplicar** y **Descartar**. Pulsa **Aplicar**: queda como versión nueva en el historial; **Restaurar** la versión anterior la deshace. El saldo de IA baja.
9. En **Historial** pulsa **Restaurar de fábrica**, confirma: el ticket vuelve al formato estándar de Vendix (y queda una versión con lo que tenías antes).
10. Ve a la pestaña **Correo**, abre una plantilla, alterna **Escritorio / Celular**, edita asunto y prevista, pulsa **Enviar prueba**: llega a tu correo con el prefijo «[Prueba]».
11. Ve a la pestaña **WhatsApp**, filtra por idioma «Español» y estado «Aprobada», abre una: ves la burbuja de chat con encabezado, cuerpo, pie y botones y la insignia **Aprobada**; una rechazada muestra el motivo de Meta.
12. Abre `https://<tienda>.vendix.com/admin/settings/print-formats`, `/admin/marketing/email-templates` y `/admin/customers/whatsapp-templates`: cada una te lleva a la pestaña correspondiente del nuevo módulo.
13. Ve a **Configuración → Notificaciones**, en un correo automático pulsa **Editar plantilla**: te lleva al editor de esa plantilla dentro de **Plantillas**.
14. Con una tienda sin saldo de IA, abre **Diseñar con Vex**: ves «No tienes saldo de IA disponible» con **Mejorar plan** y **Recargar**, y el editor manual sigue funcionando.

**Criterios de aceptación (observables):**
- [ ] Configuración → Plantillas existe con las tres pestañas en encabezado fijo, en ese orden.
- [ ] Todas las plantillas existentes aparecen en el nuevo módulo; las rutas viejas redirigen.
- [ ] Editar y guardar el ticket de POS funciona; la impresión coincide con la vista previa.
- [ ] Cada plantilla existente fue verificada (crear, editar, guardar, variables, previsualizar, imprimir o enviar) y su lista queda en el PR.
- [ ] El panel de variables inserta variables y marca las inválidas antes de guardar.
- [ ] Vista previa en vivo: papel real en impresión, escritorio y celular en correo, chat en WhatsApp.
- [ ] Historial de versiones y restaurar de fábrica funcionan.
- [ ] Vex diseña y rediseña un ticket de venta por chat; la propuesta se aplica o descarta y descuenta del saldo de IA del plan.
- [ ] Notificaciones, campañas y flujos siguen usando sus plantillas sin cambios para las tiendas actuales.
- [ ] UI con el sistema de iconos de Vendix (sin emojis), estados vacíos, carga y error, adaptada a celular.

---

## Specs

**Context:** las plantillas viven en cuatro lugares (Configuración, Marketing, CRM, Documentos), con tres motores de variables distintos y errores reales al editar e insertar variables en impresión. QUI-1132 ya dejó WhatsApp completo y un «Diseñar con Vex» reutilizable; correo ya tiene biblioteca, vista previa, envío de prueba y Vex. Lo que falta es el módulo único, un catálogo de variables validado igual en frontend y backend, versiones, restaurar de fábrica, Vex en impresión y corregir los errores uno por uno.

**Riesgo (alto, marcar para RDD):** migración (tabla nueva, columnas nuevas, inserción de permisos a roles), permisos y acceso, consumo de saldo de IA, y la **regla de oro**: tras el despliegue cada tienda imprime, envía correos y WhatsApp exactamente igual que antes. Skills obligatorias por fase en `## Tasks`.

### S1 · Inventario de ubicación (estado actual, verificado)

#### S1.1 Formatos de impresión

| Pieza | Dónde | Evidencia |
|---|---|---|
| Plantillas base y de biblioteca | `print_templates` (`organization_id` opcional, `format_type` enum de 17 valores, `definition` Json, `is_system`, `is_shared`; sin `@@unique`) | `BE/prisma/schema.prisma:13286-13306`, enum `:13261` |
| Configuración por tienda | `store_print_format_configs` (`is_active`, `gateway_enabled`, `template_id` FK SetNull, `overrides` Json), único `[store_id, format_type]` | `schema.prisma:13308` |
| Regla sistema ↔ organización | CHECK `print_templates_system_org_chk` (NOT VALID) | `BE/prisma/migrations/20260827120001_add_print_constraint` |
| Plantillas de fábrica (17) | Seed upsert por `format_type`; en prod por migraciones SQL | `BE/prisma/seeds/print-templates.seed.ts:742`; `migrations/20260831180000_seed_master_system_print_templates`; ticket POS reescrito en `migrations/20260924235927_update_pos_ticket_fe_parity` |
| Geometría de papel | `geometry-data.ts` copiado a backend y frontend (`npm run sync:geometry`); `resolvePrintGeometry` | `libs/print-formats/schemas/geometry-data.ts`; `PF/lib/print-geometry.ts`; `FE/core/lib/geometry-data.ts` |
| API tienda `store/print-formats` | `GET /` (`settings:read`/`invoicing:read`), `GET /:formatType`, `PUT /:formatType` y `DELETE` (`settings:update`), `POST /:formatType/preview`, `activate`/`deactivate`, `POST /render`, `POST /resolve-for-document`, `GET /:formatType/documents` | `PF/controllers/print-formats.controller.ts:61,83,99,123,138,165,181,197,236,288` |
| API biblioteca `store/print-formats/library` | `GET`, `POST` (crea de organización), `POST :id/clone`, `PUT :id/share`; **no hay editar ni borrar** | `PF/controllers/print-templates-library.controller.ts:34,52,72,92` |
| Guardado | `normalizeDefinition` → `validatePrintFormatDefinition` (AJV) → regiones del adapter → validación fiscal sobre fusión **superficial** | `PF/services/print-formats.service.ts:294-330` |
| Plantilla efectiva | `resolveEffectiveConfig`: perfil de factura congelado → `store_config.template.definition` → plantilla de sistema → `mergeDefinition(overrides)`; auto-siembra con `ensureStorePrintConfig` | `PF/services/print-gateway.service.ts:137,524,598,807` |
| Motor de render | `PrintLayoutComposerService.compose` + `PrintTemplateCompilerService`; **preview e impresión usan el mismo `compose`** (solo cambia el origen de datos: `getSampleData` o documento real vs `fetchDocumentData`) | `PF/services/print-layout-composer.service.ts:111`; `print-gateway.service.ts:~370,~690` |
| Esquema | `definition-v2.schema.json` estricto (`sections[].order` entero, `tokens[].token` regex); validaciones extra suma de columnas = 100, llaves balanceadas, ancho imprimible | `PF/schemas/definition-v2.schema.json:185-210`; `PF/schemas/ajv-instance.ts:136,193` |
| Variables | Cada provider expone `getAvailableTokens()` (3 a 14 por formato) con `token` y `path` distintos; el compilador resuelve `{{ruta}}` sin espacios | `PF/providers/pos-sale-ticket.provider.ts:962`; `PF/services/print-template-compiler.service.ts:176,215,226,257` |
| Frontend | Ruta `/admin/settings/print-formats` (sin guard) → `PrintFormatsHubComponent`; editor de 981 líneas con canvas, secciones, estilos, columnas, catálogo de variables, selector de muestra y vista previa en vivo (debounce 300 ms, HTML del backend) | `FE/routes/private/store_admin.routes.ts:906`; `FPF/components/*`; `FPF/services/print-formats.facade.ts:~240` |
| Menú | Configuración → «Formatos de Impresión», sin `panelUiKey` (se resuelve por label → `settings_print_formats`) | `FE/private/layouts/store-admin/store-admin-menu-items.ts:881-884`; `FE/core/services/menu-filter.service.ts:493-497` |
| Segunda fuente de preferencias | `receipts.printing.<documento>` en settings de tienda (formato, margen, copias) leída por `DocumentPrintService.resolveConfig` | `FE/.../document-print.service.ts:328`; `BE/src/domains/store/settings/dto/settings-schemas.dto.ts:841` |
| Impresión física | HTML del backend en iframe oculto + diálogo del navegador (no hay ESC/POS); PDF de backend (pdfkit) solo para `fiscal_electronic_invoice`, `fiscal_credit_note`, `dispatch_note` | `FE/.../document-print.service.ts:750`; `BE/package.json:109` |

**Consumidores de impresión (quién usa la plantilla y cómo la resuelve):**

| Documento | Consumo | Evidencia |
|---|---|---|
| Ticket POS / orden | `resolveAndPrint` → `resolve-for-document` → `render` | `pos-ticket.service.ts:493,1176,1342`; `order-print.service.ts:25` |
| Factura electrónica (FE POS y fiscal) | `printViaGateway`; el gate fiscal decide ticket o FE | `invoice-detail.component.ts:2552`; `order-details-page.component.ts:9357`; `print-fiscal-gate.service.ts:106-179` |
| Cotización | gateway | `quotation-print.service.ts:18` |
| Orden de compra | gateway | `purchase-order-print.service.ts:20` |
| Remisión | gateway y lote; PDF de backend aparte | `dispatch-note-print.service.ts:44,77`; `dispatch-notes.controller.ts:532` |
| Tiquete de despacho | gateway | `dispatch-ticket-print.service.ts:244` |
| Comanda de cocina | gateway | `kitchen-ticket-print.service.ts:78` |
| Cierre de caja | gateway y correo del backend | `cash-session-report-print.service.ts:75`; `cash-session-blind-close-email.listener.ts:99` |
| `sales_order_invoice`, `credit_note`, `transfer_note` | sin consumidor en el frontend | — |
| `dispatch_route`, `withholding_*` | la salida real no usa la plantilla (pdfkit y render local) | `withholding-certificate-print.service.ts:124` |

#### S1.2 Correo

| Pieza | Dónde | Evidencia |
|---|---|---|
| Modelo | `email_templates` (`store_id?`, `event_type`, `kind` `event`/`library`, `name`, `design_json`, `subject`, `body_html`, `body_text`, `variables`, `is_active`), único `[store_id, event_type]`; biblioteca usa `event_type = library_<hex>` | `schema.prisma:13227-13254` |
| Plantillas de sistema | **No existen** (sin seed ni INSERT); los correos de auth, suscripción, pago y membresías son fijos en código | `BE/src/domains/.../email/templates/email-templates.ts:29,241,427,1074`; `subscription-emails.ts`; `jobs/payment-confirmed-email.job.ts:65` |
| API activa (biblioteca) `store/email-template-library` | `GET variables`, `POST preview`, `GET`, `GET :id` (`store:email_templates:read`); `POST`, `PATCH :id`, `POST :id/test-send`, `POST :id/duplicate`, `DELETE :id` (`store:email_templates:write`) | `BE/src/domains/store/settings/email-template-library/email-template-library.controller.ts:38-107` |
| API legacy `store/email-templates` (kind `event`) | sin consumidor de envío ni de frontend: **código muerto** | `settings/email-templates.controller.ts:30,57,69,127,145`; `email/services/email-template.service.ts:13,42` |
| Variables | `{{grupo.campo|fallback}}`, regex propio, 8 grupos (customer, order, booking, stay, product, promotion, store, extra); desconocida = vacío en silencio | `email/services/email-template-variables.ts:46-173,203-217,232-240` |
| Vista previa y prueba | `preview` con muestra o cliente real; `test-send` al correo del usuario con «[Prueba]», 10/h | `email-template-library.service.ts:224,248-286,288-300` |
| Resolución en el envío | Por asignación (`template_assignments`): ámbitos `product`, `order_event`, `campaign`, `workflow_node`, `automatic_email`; solo activa, de la tienda y `kind='library'`; si no hay, el correo fijo de siempre | `template-flows/template-assignments.service.ts:128-166,197-207`; `template-flows.types.ts:17-23` |
| Consumidores | `TemplateDispatchService` + `EmailTemplateSender`: cliente actualizado, pedido programado, cuota de crédito, recordatorio de servicio, hotel, disparadores de pedido y reserva, nodos de Flujos, campañas CRM | `template-dispatch.service.ts:55,93,111`; `email-template.sender.ts:72`; `customer-email.listener.ts:33`; `reminder-email.listener.ts:18`; `credit-installment-reminder-email.listener.ts:19`; `service-reminders.service.ts:95`; `guest-messages.job.ts:98`; `booking-engine.service.ts:183`; `template-flow-triggers.listener.ts:44`; `template-flow-booking.listener.ts:28`; `connectors.actions.ts:153,261`; `crm-campaign-email.service.ts:51,89,157` |
| Vex de correo | `email-vex-design.controller.ts` (`store:email_templates:write` + `AiAccessGuard`); panel `vex-email-chat-panel.component.ts` | `BE/src/domains/store/email-vex-design/email-vex-design.controller.ts:52-65,144,227,242`; `FET/vex/vex-email-chat-panel.component.ts` |
| Frontend | Marketing → «Plantillas de correo» `/admin/marketing/email-templates` (`''`, `new`, `:id` con `canDeactivate`); editor por bloques | `store-admin-menu-items.ts:551-555`; `store_admin.routes.ts:784`; `FET/email-templates.routes.ts:11-37`; `FET/utils/email-template-blocks.spec.ts` |

#### S1.3 WhatsApp

| Pieza | Dónde | Evidencia |
|---|---|---|
| Modelo | `crm_message_templates` (`social_channel_id`, `name`, `language`, `category`, `status` texto `DRAFT/PENDING/APPROVED/REJECTED/PAUSED/DISABLED`, `components` Json Meta, `meta_template_id`, `rejection_reason`, `variable_bindings`, `header_media`), único `[social_channel_id, name, language]`; **sin `is_active`** | `schema.prisma:17329-17358`; `WT/whatsapp-templates.ts:19-31,56,63` |
| API `store/customers/crm/whatsapp-templates` | `GET /`, `GET /:id` (`social_sales:read` o `crm_campaigns:send`); `sync`, `media`, `POST`, `PATCH`, `duplicate`, `submit`, `DELETE` (`social_sales:manage`) | `WT/whatsapp-templates.controller.ts:44-119` |
| Meta | Graph client (create, edit, list, uploadMedia; sin delete); webhook de estado | `WT/whatsapp-templates-graph.client.ts`; `BE/src/domains/public/meta-whatsapp/inbound/meta-whatsapp-inbound.service.ts:459-540` |
| Variables | `WA_TEMPLATE_TOKENS` (68 tokens, mismos 8 grupos, con `label`, `sample`, `fallback`), tres copias idénticas vigiladas por spec; alcance por envío `WA_TEMPLATE_SCOPE_GROUPS` | `WT/whatsapp-templates.ts:130,226`; `libs/shared-types/whatsapp-templates.ts`; `FE/shared/constants/whatsapp-templates.ts`; `WT/whatsapp-templates.spec.ts` |
| Solo aprobadas se envían | sender, asignaciones, campañas | `template-flows/whatsapp-template.sender.ts:72-90`; `template-assignments.service.ts:211-221`; `crm-campaign.dispatcher.ts:560-592`; `crm-campaigns.service.ts:975-995` |
| Vex de WhatsApp | agente `vex` con herramientas restringidas por turno; borrador efímero en Redis; `apply` valida contra Meta y catálogo; deshacer 20 | `WT/vex-design/wa-template-design.controller.ts:78-170,175,265,284`; `WT/vex-design/wa-template-design.service.ts:181,352,467`; `BE/src/ai-engine/tools/domains/vex-wa-template-design.tools.ts:111-213` |
| Frontend | CRM → «Plantillas WhatsApp» `/admin/customers/whatsapp-templates` (`panelUiKey: customers_segments`); lista con stats, búsqueda y filtro de estado en cliente; editor modal de 1355 líneas con vista previa tipo chat y Vex | `store_admin.routes.ts:713`; `store-admin-menu-items.ts:499-503`; `FWT/whatsapp-templates.component.ts`; `FWT/whatsapp-template-editor-modal.component.ts:600-615,1003,1262` |

#### S1.4 Plantillas de documentos (`document_templates`)

Documentos PDF de Flujos (contratos, constancias) con borrador → publicación inmutable → archivo; motor de tokens propio (`store|instance|fields|subject|user|now|row` con filtros); emitidos solo dentro de una instancia de flujo; editables con `store:workflows:design`; visibles solo en la industria `administration`. Evidencia: `schema.prisma:18719`; `BE/src/domains/store/documents/templates/document-templates.controller.ts:43`; `template-tokens.ts:7-8`; `issued-documents.service.ts:92-117`; `BE/src/common/access/module-industries.ts:265`; menú Documentos → «Plantillas» `store-admin-menu-items.ts:310-314`.

#### S1.5 Selectores de plantilla que deben enlazar al módulo

`<app-template-assignment>` (`FE/shared/components/template-assignment/template-assignment.service.ts:55-100`, `manageRoute` en `:67,86`, enlace en `template-assignment.component.ts:88`) usado en Configuración → Notificaciones (`settings/general/pages/notifications-settings.page.ts:47-51`), Configuración → Ventas (`sales-settings.page.ts:128,146`), asistente de campaña (`campaign-wizard-modal.component.ts:161,289`) y nodos de Flujos. Otros enlaces viejos: `breadcrumb.service.ts:1171,1250,2135`; `store-module-catalog.constant.ts:107,222`; `invoice-section-formato.component.ts:90,99`; `receipts-settings-form.component.html:221`; `email-templates.component.ts:250,254`; `email-template-editor-page.component.ts:658,709`.

### S2 · Decisiones tomadas

| # | Decisión | Por qué |
|---|---|---|
| D1 | **`document_templates` NO entra al módulo.** Se queda en Documentos; su menú se renombra a «Plantillas de documentos» para no chocar con el nuevo. En la pestaña de impresión, si la tienda ve `documents_templates`, una nota enlaza «¿Buscas plantillas de documentos de Flujos?». | Ciclo de vida distinto (publicación inmutable), motor de tokens distinto, permiso `workflows:design`, gate por industria y datos de una instancia de flujo (S1.4). El ticket fija exactamente tres pestañas. Meterlos rompe el gate de industria y obliga a un cuarto motor. |
| D2 | Se conservan los tres almacenes (`print_templates`/`store_print_format_configs`, `email_templates`, `crm_message_templates`). El módulo agrega una **API fachada** `store/templates` (listado, uso, variables, versiones, fábrica) que delega en los servicios actuales. | Cero migración de datos de negocio; los consumidores (S1) no cambian. |
| D3 | **Permisos nuevos** `store:templates:read` («Ver plantillas») y `store:templates:manage` («Gestionar plantillas»). Se otorgan por **migración aditiva** (solo `INSERT … ON CONFLICT DO NOTHING`, patrón de `migrations/20261204090000_platform_crm_links/migration.sql:125-146`) a todo rol que hoy tenga `store:settings:read`, `store:email_templates:read` o `store:social_sales:read` (→ ver) y `store:settings:update`, `store:email_templates:write` o `store:social_sales:manage` (→ gestionar); y en el seed a owner/admin/manager/supervisor. Los endpoints viejos **aceptan el permiso viejo o el nuevo** (OR), así nadie pierde acceso y POS/facturación/campañas siguen igual. | Regla «que nadie pierda acceso»; roles custom solo se cubren por migración. |
| D4 | **panel_ui:** clave nueva `settings_templates`, opt-out (en `DEFAULT_ON_PANEL_KEYS`, `menu-filter.service.ts:94-123`) y en `PANEL_UI_FALLBACK` (`BE/src/common/services/default-panel-ui.service.ts:159,288`). Si una tienda ocultó explícitamente las tres claves viejas, el módulo también se oculta (hereda); con que una esté visible, se ve y solo muestra las pestañas visibles. | Conservador: no aparece nada que la tienda escondió a propósito. |
| D5 | **Plantillas nuevas de impresión son de la tienda:** columna aditiva `print_templates.store_id` (nullable). Las de biblioteca de organización existentes se muestran como «De la organización» (usar, duplicar a la tienda; editar solo si la creó la misma tienda o son de la org y el usuario tiene permiso de organización, como hoy). | Regla «configuración por tienda». |
| D6 | **Predeterminada:** impresión = la plantilla que usa la tienda para ese `format_type` (`store_print_format_configs.template_id`/`overrides`); correo y WhatsApp = asignación existente (`template_assignments`) a un uso. «Marcar como predeterminada» abre el selector de uso y llama al `PUT template-assignments` existente. | Reusa la resolución actual; no hay un segundo mecanismo. |
| D7 | **«En uso»:** impresión = activa en `store_print_format_configs` o referenciada por un perfil de factura; correo/WhatsApp = filas habilitadas de `template_assignments` (todos los ámbitos) + campañas `draft/scheduled/running` que la referencian. **Eliminar algo en uso se bloquea** con la lista de usos y enlaces; se ofrece desactivar o reasignar. | Conservador: nunca dejar un flujo cayendo al correo fijo sin aviso (hoy pasa, ver E-C3). |
| D8 | **Activar/desactivar en WhatsApp:** columna aditiva `crm_message_templates.is_active boolean default true`; inactiva no resuelve en asignaciones ni campañas. Valor por defecto `true` deja todo igual. | El ticket pide la acción en las tres pestañas. |
| D9 | **Versiones:** tabla nueva `template_versions` (polimórfica por canal). Se crea una versión en cada guardar, aplicar Vex, restaurar y restaurar de fábrica. La primera vez que se edita una plantilla existente se captura antes una versión «Original» con lo vigente. **Sin backfill masivo** (no se tocan filas existentes). Sin poda automática. | Regla de oro y «nunca borrar datos». |
| D10 | **Restaurar de fábrica:** impresión = plantilla de sistema del `format_type` (equivale al `DELETE /:formatType` actual, `print-formats.controller.ts:123`); correo y WhatsApp = la plantilla de partida de Vendix desde la que se creó (`origin_key`) o, si se creó en blanco, su primera versión. Siempre con confirmación y versión previa. | Correo/WhatsApp no tienen filas de sistema (S1.2). |
| D11 | **Variables:** el backend es la única fuente; catálogo por canal y uso expuesto en `GET store/templates/variables`. Grupos visibles: Tienda, Cliente, Orden, Productos, Pago, Factura (más Reserva/Estadía/Promoción solo donde aplican). Validación al guardar en backend (422 `TEMPLATE_VARIABLE_INVALID_001` con la lista) y en frontend con el mismo catálogo. Las plantillas ya guardadas con variables inválidas **no se bloquean al enviar/imprimir** (se renderizan como hoy); solo se marcan y se exigen corregir al volver a guardar. | Regla de oro. |
| D12 | **Sintaxis de variables en impresión:** se acepta `{{ ruta }}` con o sin espacios (compilador y validador fiscal); el editor inserta sin espacios. Los nombres visibles del catálogo de impresión se unifican: `token` = `path` real del modelo. | Causa raíz de E-P1/E-P7. |
| D13 | **PDF:** no hay HTML→PDF en el backend (solo pdfkit, `BE/package.json:109`) y no se agregan dependencias. «Descargar PDF» usa el mismo HTML del render con `@page` al tamaño exacto del papel y el diálogo del navegador (destino PDF), igual que la prueba de impresión. Documentos con PDF de backend (FE fiscal, remisión) ofrecen además su PDF de backend. | Mismo motor = lo impreso coincide con la vista previa. |
| D14 | **Vex aplica a la versión, no al envío:** «Aplicar» guarda la propuesta como versión nueva (fuente `vex`) y la deja en el editor; en impresión y correo eso es guardar; en WhatsApp queda como borrador local y, si la plantilla está `APPROVED`, se crea una **copia en borrador** (la aprobada sigue enviando) con aviso de re-aprobación de Meta. | Regla de oro y reglas de Meta (estados editables `WT/whatsapp-templates.ts:56`). |
| D15 | **Cobro de Vex:** turno del agente `vex` con herramientas restringidas (patrón WhatsApp), que ya descuenta del pool por `assertTurnAiPool` + `consumeAiPool`; sin app de IA nueva. Saldo con `ai-pool-meter`. | Mecanismo existente (S4.9). |
| D16 | Rutas viejas redirigen (no se borran). La API legacy de correo `kind='event'` se deja sin tocar y oculta (no se lista); su limpieza queda fuera de alcance. | Regla «rutas viejas redirigen»; código muerto sin riesgo. |
| D17 | Certificados de retención y planilla de ruta, cuya salida no usa la plantilla, se listan con la insignia «No editable aquí» y enlace a su módulo; `sales_order_invoice`, `credit_note`, `transfer_note` (sin consumidor) se listan con «Sin uso actual». | Transparencia sin inventar funcionalidad. |
| D18 | Coordinación QUI-1196: solo se toca `manageRoute` del servicio compartido `template-assignment` y el enlace «Editar plantilla»; nada del módulo de notificaciones de Perla. | Reglas del encargo. |
| D19 | **Runner backend real:** `cd apps/backend && npx jest -c jest.isolated.config.js --runInBand src/<spec>` (con el cerrojo). `npm run test:path` agota el heap (>4 GB) al tipar el cliente Prisma por archivo; `jest.isolated.config.js` existe para eso y los tipos los cubre `tsc --noEmit`. | Medido en P1: `print-template-compiler.service.spec.ts` murió por OOM con `test:path`. |
| D20 | **Runner frontend:** `ng test --watch=false --browsers=ChromeHeadlessNoSandbox --include=<spec> --ts-config=<relativa a un tsconfig temporal en mktemp -d>` que extiende `tsconfig.spec.json` e incluye solo los specs del módulo. El `node_modules` del repo principal no tiene `grapesjs` y el programa completo no compila; no se instalan dependencias (reglas del encargo). | Entorno, no código. |
| D21 | **E-P6 (columnas ≠ 100 %):** el editor **bloquea Guardar con explicación** (banner y toast) y ofrece el botón existente «Balancear anchos automáticamente»; no se reequilibra solo al teclear (movería columnas que la persona no tocó). La suma usa la misma regla del backend (`enabled !== false`). | Conservador y predecible. |
| D22 | **E-P8 (leyenda no fiscal):** se mantiene la regla CP-853. En el ticket POS estructurado, un cambio que oculta la leyenda o su pie **se revierte** con aviso; en plantilla personalizada se bloquea al guardar con la variable a incluir. | No impedir escribir; nunca guardar un ticket sin leyenda. |
| D23 | **E-P14:** la pertenencia de `template_id` se valida solo cuando cambia respecto a la fila guardada; reenviar el vigente nunca bloquea guardar. | Regla de oro: ninguna tienda pierde la posibilidad de guardar por datos previos. |
| D24 | **E-P13:** pipe propio `ParsePrintFormatTypePipe` con 404 `PRINT_FORMAT_NOT_FOUND_001` en español (no `ParseEnumPipe`, que da 400 genérico en inglés). Aplica a `:formatType` y al filtro opcional de biblioteca. | Sistema de errores del repo. |
| D25 | **`PrintCanvasComponent` no está montado en ninguna pantalla** (solo lo usa un spec): E-P3 era latente. Se corrigió igual (órdenes enteros, variable compacta, respaldo `text/plain` sin llaves anidadas); P9 decide si el editor nuevo lo reutiliza o lo retira. | Evidencia: ningún template usa `<app-print-canvas>`. |
| D26 | Los 422 de definición (`PRINT_CONFIG_VALIDATION_001`) dicen en español qué corregir (`schemas/describe-definition-errors.ts`); el detalle AJV sigue en `details.errors`. | Antes «schema validation failed for …». |
| D27+ | (espacio para decisiones de fases siguientes) | |

### S3 · Inventario de errores con su causa

Leyenda: **C** confirmado por lectura de código y verificado por el orquestador; **CP** confirmado por el explorador con evidencia; **P** probable (la fase P1/P2 lo reproduce con spec RED antes de corregir). Cada fila obtiene un spec RED→GREEN.

| ID | Plantilla | Operación | ¿Falla? | Causa | Corrección | Spec que lo cubre |
|---|---|---|---|---|---|---|
| E-P1 | Todas las de impresión (incl. ticket POS) | Insertar variable desde panel o arrastre | Sí (C) | El editor escribe `{{ ${path} }}` con espacios (`FPF/components/print-properties-panel/custom-template-panel.component.ts:158`, `FPF/components/print-canvas/print-canvas.component.ts:461`, `FPF/components/print-token-catalog/print-token-catalog.component.ts:198`) y el compilador solo reconoce `\{\{([@a-zA-Z0-9_.]+)\}\}` sin espacios (`PF/services/print-template-compiler.service.ts:257`, también `:176,215,226`): el ticket imprime la variable literal | Regex tolerante `\{\{\s*…\s*\}\}` en compilador; editor inserta sin espacios | `PF/services/print-template-compiler.service.spec.ts` (caso con espacios, por cada forma: simple, helper, triple, `#if`) |
| E-P2 | Ticket POS | Guardar con leyenda insertada desde el editor | Sí (C) | El validador exige exactamente `{{document.non_fiscal_disclaimer}}` (`PF/services/print-fiscal-validator.service.ts:142`); con espacios responde `PRINT_TICKET_DISCLAIMER_REQUIRED_001` aunque la leyenda esté | Misma regex tolerante | `PF/services/print-fiscal-validator.service.spec.ts` |
| E-P3 | Todas | Arrastrar variable al lienzo y guardar | Sí (C) | `appendDroppedSection` asigna `order = ancla + 0.5` (`FPF/components/print-canvas/print-canvas.component.ts:458-459`); el esquema exige entero (`PF/schemas/definition-v2.schema.json:208-210`) → 400 «schema validation failed for store format overrides» en inglés | Renumerar `order` enteros al soltar; mensaje legible | `FPF/components/print-canvas/print-canvas.component.spec.ts` |
| E-P4 | Todas | Escribir `{{` y elegir variable | Sí (CP) | `insertToken` no reemplaza el `{{` ya escrito (`custom-template-panel.component.ts:153`) → `{{{{ x }}` desbalanceado; preview falla en silencio (la facade solo muestra `PRINT_CONFIG_VALIDATION_001`, `FPF/services/print-formats.facade.ts:~268`) y guardar da 400 (`PF/schemas/ajv-instance.ts:193`) | Reemplazar el prefijo; mostrar error de sintaxis en la vista previa | `custom-template-panel.component.spec.ts` (nuevo); `print-formats.facade.spec.ts` |
| E-P5 | Todas | Clic en una variable del catálogo | Sí (C) | `<app-print-token-catalog>` se usa sin `(tokenSelected)` (`FPF/components/print-format-editor/print-format-editor.component.ts:207`): el clic no hace nada | Se sustituye por el panel de variables nuevo (P8) con inserción por clic | `template-variables-panel.component.spec.ts` (P8) |
| E-P6 | Formatos con columnas (ticket, factura, cotización, remisión, OC) | Cambiar ancho de columna y guardar | Sí (CP) | `updateWidth` no reequilibra (`FPF/components/print-columns-editor/print-columns-editor.component.ts:241`); el backend rechaza suma ≠ 100 (`PF/schemas/ajv-instance.ts:136`) con mensaje genérico | Reequilibrar o bloquear Guardar con mensaje claro | `print-columns-editor.component.spec.ts` |
| E-P7 | Todas | Usar variable mostrada en catálogo dentro de plantilla personalizada | Sí (CP) | Providers publican `token: '{{order.order_number}}'` con `path: 'document.number'` (`PF/providers/pos-sale-ticket.provider.ts:962`); en `custom_template` solo sirve `path`; copiar el nombre visible da vacío | Catálogo unificado (D11/D12): `token` = `path` | `PF/providers/__tests__/tokens-contract.spec.ts` (nuevo, por formato) |
| E-P8 | Ticket POS | Ocultar pie o la leyenda y guardar | Sí, regla intencional CP-853 (CP) | `print-fiscal-validator.service.ts:139-163` exige pie activo con `f_disclaimer`; la UI no explica por qué no deja guardar; la facade solo repara si hay pie activo (`FPF/.../section-field-catalog.ts:189`) | Mantener regla; el editor bloquea ocultar el campo con explicación y repara automáticamente | `print-fiscal-validator.service.spec.ts`; `print-formats.facade.spec.ts` |
| E-P9 | Ticket POS (y todos) | Abrir editor y guardar: «sale un error y no deja editar» | Sí (P: combinación de E-P1/E-P2/E-P3/E-P8 y mensaje en inglés) | Por lectura no hay una única excepción al abrir; la causa reportada más probable es E-P2 (leyenda insertada con espacios → no deja guardar) más mensajes genéricos. P1 lo reproduce primero con spec del flujo completo del ticket POS (abrir detalle → editar → preview → guardar) y registra la causa exacta en `## Log` | Según reproducción | `PF/__tests__/pos-ticket-edit-flow.spec.ts` (nuevo) |
| E-P10 | Todas | Guardar | Probable divergencia (C) | La validación fiscal funde en superficial `{...definition, ...overrides}` (`PF/services/print-formats.service.ts:328`) mientras el render usa `mergeDefinition` (`print-gateway.service.ts:807`): puede aceptar o rechazar distinto de lo que se imprime | Usar `mergeDefinition` también al validar | `print-formats.service.spec.ts` |
| E-P11 | Todas | Guardar | Sí, efecto colateral (CP) | Se guarda la definición completa como override (`print-formats.facade.ts:~365`); secciones de sistema no se pueden quitar por override (merge solo reemplaza/agrega por `id`, `print-gateway.service.ts:~820`) | Ocultar = `enabled:false` (no borrar); documentado en el editor | `print-gateway.merge.spec.ts` |
| E-P12 | Biblioteca | Crear con nombre largo | Sí (CP) | `CreatePrintTemplateDto` sin `@MaxLength` (`PF/dto/print-template.dto.ts`) → P2000 500 | `@MaxLength(120/255)` | `PF/dto/print-template.dto.spec.ts` (nuevo) |
| E-P13 | Todas | `/:formatType` inválido | Sí (CP) | Sin `ParseEnumPipe` → 500 | `ParseEnumPipe` | `print-formats.controller.spec.ts` |
| E-P14 | Todas | Asignar `template_id` | P (seguridad) | `updateStoreFormat` no verifica pertenencia de `template_id` (`PF/services/print-formats.service.ts:343,357`) y el detalle incluye `template` | Validar sistema o misma organización/tienda | `print-formats.service.spec.ts` |
| E-P15 | Preferencias de impresión (`receipts.printing`) | Guardar ancho imprimible | P | `PrintDocumentConfigDto` no declara `printable_width_mm` (`settings-schemas.dto.ts:841`) y el frontend lo tipa (`store-settings.interface.ts:991`) con `forbidNonWhitelisted` (`BE/src/main.ts:312`) | Declarar el campo opcional validado | `settings-schemas.dto.spec.ts` |
| E-P16 | Biblioteca | Editar/renombrar/borrar | Sí, carencia (C) | No existen endpoints (`PF/controllers/print-templates-library.controller.ts`) | API en P5 | `print-templates-library.controller.spec.ts` |
| E-C1 | Correo | Guardar con variable mal escrita | Sí, silencioso (CP) | Se guarda sin aviso y sale vacía (`email-template-variables.ts:203-217`; `email-template-library.service.ts:371`) | Validar con catálogo (D11) | `email-template-library.service.spec.ts` |
| E-C2 | Correo | Activar/desactivar | Sí (CP) | API acepta `is_active`, la UI nunca lo envía; inactiva cae al correo fijo sin aviso (`template-assignments.service.ts:145-146`) | Toggle en listado + aviso si está asignada | `email-template-library.service.spec.ts`; spec de listado (P7) |
| E-C3 | Correo | Eliminar plantilla asignada | Sí (CP) | `remove` no revisa asignaciones ni campañas (`email-template-library.service.ts:218-221`) | D7 | `templates-usage.service.spec.ts` (P5) |
| E-C4 | Correo | Variables de campaña en vista previa | P | `customer.segment` y `promotion.*` solo se llenan en campaña (`crm-campaign-email.service.ts:123-131`) | Marcar en el catálogo qué variables dependen del uso | `template-variables-catalog.spec.ts` (P3) |
| E-C5 | Correo legacy `kind='event'` | Guardar/ver | Código muerto (CP) | Sin consumidores (`email-template.service.ts:13,42`) | D16: no se lista | — |
| E-C6 | Preferencia de asignación | Guardar selección | P | `PUT template-assignments` rechaza `scope_ref` inválido con `TEMPLATE_ASSIGNMENT_INVALID` (`template-assignments.service.ts:81`) | P2 reproduce desde Notificaciones y Ventas | `template-assignments.controller.spec.ts` |
| E-W1 | WhatsApp carrusel | Crear campaña | Sí (CP) | `waTemplateCampaignBlocker` sin `cardMediaFiles` (`crm-campaigns.service.ts:987-989`; `WT/whatsapp-templates.ts:1147`) → «tarjetas sin archivo» siempre | Pasar `waTemplateStoredFiles(header_media)` como el despachador (`crm-campaign.dispatcher.ts:590`) | `crm-campaigns.service.spec.ts` |
| E-W2 | WhatsApp en campañas | Variables de cliente extra | Sí, silencioso (CP) | `renderPlaceholders` solo resuelve nombre/email/teléfono (`crm-campaign-audience.ts:37,178-198`); el resto cae al fallback | Resolver por destinatario con `TemplateTokenResolver` | `crm-campaign-audience.spec.ts` |
| E-W3 | WhatsApp editada no reenviada | Sync | Sí (CP) | `sync` pisa `components` locales (`WT/whatsapp-templates.service.ts:372-380`) | No pisar si editable y `updated_at > synced_at` | `whatsapp-templates.service.spec.ts` |
| E-W4 | WhatsApp | Guardar con más de 10 variables | Sí (CP) | Editor permite 50, DTO y servicio 10 (`WT/dto/whatsapp-templates.dto.ts:13-14`; `whatsapp-templates.service.ts:~641`) con mensaje genérico | Tope único (límite de Meta) en editor y mensaje claro | `whatsapp-templates.service.spec.ts`; `whatsapp-template-editor-modal.component.spec.ts` |
| E-W5 | Vex (los tres) | Sin saldo | Sí, UX (CP) | `vex-design-chat-panel.component.ts:417-425` no maneja `AI_POOL_001` (solo texto) | Estado «sin saldo» con Mejorar plan/Recargar | `vex-design-chat-panel.component.spec.ts` |
| E-W6 | WhatsApp | Eliminar enviada a Meta | Limitación (CP) | `remove` solo borra borradores nunca enviados (`whatsapp-templates.service.ts:492-499`); Graph sin delete | Fuera de alcance: se explica en el diálogo y se ofrece desactivar (D8) | `whatsapp-templates.service.spec.ts` |

### S4 · Arquitectura del módulo

#### S4.1 Rutas (STORE_ADMIN)

Padre `settings/templates` en `FE/routes/private/store_admin.routes.ts` (junto a `:906`), con `ModuleTabsShellComponent` (`FE/shared/components/module-tabs-shell/module-tabs-shell.component.ts:34-49`) y `canActivateChild: [moduleTabPermissionGuard]` (modelo: `invoicing.routes.ts:~118-160`), `moduleBackRoute: '/admin/settings'` (el shell trae `/admin/fiscal` por defecto). Rutas hijas en `FE/private/modules/store/settings/templates/templates.routes.ts` (nuevo):

| Ruta | Pantalla |
|---|---|
| `''` → `print` | redirección |
| `print` | listado de impresión |
| `print/:formatType` | editor del formato de la tienda |
| `print/library/:id` | editor de plantilla de biblioteca/tienda |
| `email`, `email/new`, `email/:id` | listado y editor de correo (`canDeactivate`) |
| `whatsapp`, `whatsapp/new`, `whatsapp/:id` | listado y editor de WhatsApp (pasa de modal a página, `canDeactivate`) |
| `**` → `print` | |

Pestañas (en este orden): Formatos de impresión (`printer`), Correo (`mail`), WhatsApp (`message-circle`), con `permission` por pestaña (ver `store:templates:read` OR permiso viejo del canal).

**Redirecciones** (función tipo `agendaTabRedirect`, `FE/private/modules/store/scheduling/scheduling-tabs.ts`, conservando `:id` y query): `/admin/settings/print-formats` → `/admin/settings/templates/print`; `/admin/marketing/email-templates[/new|/:id]` → `/admin/settings/templates/email[/new|/:id]`; `/admin/customers/whatsapp-templates` → `/admin/settings/templates/whatsapp`.

**Menú:** nueva hoja Configuración → «Plantillas» (`file-text`) con `panelUiKey: 'settings_templates'`; se retiran «Formatos de Impresión» (`store-admin-menu-items.ts:881-884`), «Plantillas de correo» (`:551-555`) y «Plantillas WhatsApp» (`:499-503`). Documentos → «Plantillas» pasa a «Plantillas de documentos» (D1). Se registra la clave en `app-modules.constant.ts`, `store-module-catalog.constant.ts` (con alias de rutas viejas en `MODULE_ROUTE_ALIASES` `:247`), `module-industries.ts` (FE y BE, `'all'`, spec de paridad), `role-panel-defaults.util.ts`, `PANEL_UI_FALLBACK`, `DEFAULT_ON_PANEL_KEYS`, whitelist del DTO de panel_ui y `breadcrumb.service.ts` (parent «Configuración»).

**Enlaces desde selectores:** `manageRoute` de correo y WhatsApp en `template-assignment.service.ts:67,86` apunta al módulo; el componente agrega «Editar plantilla» junto a la elegida (`/admin/settings/templates/<canal>/<id>`). Igual en `campaign-wizard-modal.component.ts:161,289`, `invoice-section-formato.component.ts:90,99`, `receipts-settings-form.component.html:221`, `sales-settings.page.ts:146`.

#### S4.2 Permisos

D3. Backend: `@Permissions('store:templates:read', '<viejo>')` (OR) en lecturas y `('store:templates:manage', '<viejo>')` en escrituras de los tres controladores y de la fachada; seed `BE/prisma/seeds/permissions-roles.seed.ts` (filas nuevas + roles en `:5350,5384,5432,5589,~5680`); migración de inserción para roles custom. Frontend: `permissionAnyOf` del menú y `permission` por pestaña; botones de escritura ocultos sin `manage`.

### S5 · Listados

Una página por pestaña con el estándar de módulo (`skills/vendix-frontend-standard-module`): stats, barra de búsqueda (`list-search-bar`), filtros y `app-responsive-data-view` en modo tarjetas por defecto.

- **Impresión:** una tarjeta por `format_type` de la tienda + plantillas de biblioteca/tienda. Filtros: uso (Ventas, Facturación, Cocina, Logística, Caja, Compras), estado (Activa/Inactiva), origen (Fábrica, Personalizada, Organización). Miniatura: render real reducido (HTML del preview en `iframe` escalado, cacheado).
- **Correo:** filtros uso (asignada a: notificación, orden, campaña, flujo, sin asignar), estado (Activa/Inactiva). Miniatura: HTML del preview escalado.
- **WhatsApp:** filtros categoría, estado Meta (Borrador, En revisión, Aprobada, Rechazada, Pausada, Deshabilitada), idioma, activa. Miniatura: burbuja `app-wa-template-preview` compacta.
- **Acciones** (menú de tarjeta): crear, editar, duplicar, previsualizar (modal), activar/desactivar, marcar como predeterminada (D6), eliminar con `confirmation-modal` y lista de usos (D7). Detección de uso: `GET store/templates/:channel/:id/usage` (P5).
- Estados vacío (con CTA crear o explorar plantillas de partida), carga (skeleton de tarjetas) y error (reintentar) en cada pestaña.

### S6 · Editores

Diseño común: página completa con `app-sticky-header` (título, estado, Guardar, menú Más: Historial, Restaurar de fábrica, Duplicar), columna izquierda de edición, vista previa a la derecha (lado a lado ≥ 1024 px; en celular pestañas Editar/Vista previa), panel lateral conmutable Variables / Diseñar con Vex. Selector de **datos de ejemplo**: documento/orden/cliente/productos reales de la tienda (reusa `print-sample-picker` y la búsqueda de cliente del preview de correo) o «Demostración». Guard de cambios sin guardar (`canDeactivate` + `beforeunload`).

- **Impresión** (reusa y reorganiza `FPF/components/*`): vista previa al tamaño real (mm → px con `resolvePrintGeometry`), zoom 50–200 %, márgenes visibles, regla; bloques (encabezado, logo, datos de la tienda, datos fiscales, cliente, mesa, ítems, totales, pagos, pie, QR/CUFE) arrastrables con `@angular/cdk` drag-drop, visibles u ocultos, tipografía, alineación y tamaño por bloque; **mismo motor**: la vista previa es el HTML de `POST /:formatType/preview` y la prueba de impresión/PDF usan ese mismo HTML (D13); la prueba de que coinciden es un spec que compara el HTML de preview y el de render para el mismo documento.
- **Correo** (reusa el editor por bloques de `FET`): vista Escritorio (600 px) y Celular (375 px), asunto y prevista del asunto (preheader; se guarda en `design_json.preheader` y se inyecta como texto oculto), envío de prueba (`POST :id/test-send`, guarda antes si hay cambios), bloques con la marca de la tienda (logo, colores del tema de la tienda).
- **WhatsApp** (reusa formulario y `app-wa-template-preview` del modal de `FWT`, movidos a página): apariencia de chat, encabezado/cuerpo/pie/botones, carrusel y oferta; insignia de estado Meta con motivo de rechazo; aviso fijo «Solo las aprobadas se pueden usar en envíos».

### S7 · Variables (tokens)

- Servicio backend `TemplateVariablesCatalogService` (nuevo, `BE/src/domains/store/templates/variables/`), fuente única:
  - impresión: catálogo por `format_type` construido desde los providers con `token = path` real (D12), agrupado en Tienda, Cliente, Orden, Productos, Pago, Factura;
  - correo: `email-template-variables.ts` (grupos mapeados a los visibles);
  - WhatsApp: `WA_TEMPLATE_TOKENS` + `WA_TEMPLATE_SCOPE_GROUPS`.
  Cada variable: `key`, `label`, `description`, `group`, `sample`, `requires_context?` (E-C4).
- API `GET store/templates/variables?channel=&format_type=&scope=`; `POST store/templates/variables/validate` (texto/definición → inválidas con posición).
- Validación en backend al guardar en los tres servicios (D11); en frontend el mismo catálogo descargado marca inválidas en el editor (subrayado + lista en el panel) y deshabilita Guardar.
- Panel lateral compartido `TemplateVariablesPanelComponent` (buscador, grupos colapsables, descripción y ejemplo, clic = insertar en el cursor del campo activo).
- **Spec por variable:** un spec parametrizado por canal recorre todo el catálogo y para cada variable: valida OK, renderiza sin excepción con datos de ejemplo y con datos vacíos (fallback), y en impresión pasa AJV y validación fiscal al guardar.

### S8 · Guardado confiable y datos

Tabla nueva (migración aditiva, sin tocar filas existentes):

```prisma
model template_versions {
  id            Int      @id @default(autoincrement())
  store_id      Int
  channel       String   @db.VarChar(16)   // print | email | whatsapp
  template_ref  String   @db.VarChar(80)   // print: format_type o "lib:<id>"; email/whatsapp: id
  version       Int
  snapshot      Json                        // definición completa (print overrides/definition, email subject/body/design, wa components/bindings/media)
  source        String   @db.VarChar(16)   // original | manual | vex | restore | factory
  label         String?  @db.VarChar(120)
  created_by    Int?
  created_at    DateTime @default(now()) @db.Timestamp(6)
  store         stores   @relation(fields: [store_id], references: [id], onDelete: Restrict)
  @@unique([store_id, channel, template_ref, version])
  @@index([store_id, channel, template_ref, created_at])
}
```

Columnas aditivas: `print_templates.store_id Int?` (D5, FK `ON DELETE SET NULL`), `crm_message_templates.is_active Boolean @default(true)` (D8), `email_templates.origin_key String? @db.VarChar(80)` y `crm_message_templates.origin_key` (D10). Registrar `template_versions` en el scope de tienda (`store-prisma.service.ts`). Migración de permisos (D3) con cabecera `-- DATA IMPACT:` (solo `INSERT … ON CONFLICT DO NOTHING` en `permissions` y `role_permissions`). Backfill: ninguno de datos de negocio; la versión «Original» se captura al primer guardado (D9). Dry-run sobre una copia local con datos.

### S9 · Diseñar con Vex

- **Backend impresión (nuevo, patrón WhatsApp):** `BE/src/domains/store/print-formats/vex-design/` con controller `store/templates/print/design-chat` (`POST :formatType/stream-intent`, `GET :formatType/stream` SSE, `discard`, `reset`), `AiAccessGuard`, `@RequireAIFeature('streaming_chat')`, `planFeatures.assertIncludes('vex_editor')`, permiso `store:templates:manage`; herramientas `vex_print_template_read/apply/discard` registradas como las de `vex-wa-template-design.tools.ts`; `apply` valida con AJV, regiones del adapter, validación fiscal y catálogo de variables y devuelve los problemas a Vex sin aplicar; `buildPromptContext` con catálogo, bloques, papel y reglas fiscales.
- **Correo y WhatsApp:** se reutilizan `email-vex-design` y `wa-template-design` existentes; se agrega la validación de variables contra el catálogo único en el `apply` de correo.
- **Frontend:** un solo `<app-vex-design-chat-panel>` (`FE/private/modules/store/apps/page-builder/vex-design-chat-panel.component.ts`) con transporte por canal (`VexDesignChatHttpTransport`); la propuesta (`design_draft`) se pinta en la misma vista previa con barra **Aplicar / Descartar** (D14); ejemplos de prompt del ticket como sugerencias.
- **Saldo:** `ai-pool-meter` en la cabecera del panel (`GET store/subscriptions/usage`, `subscription-access.service.ts:994`); sin saldo (`AI_POOL_001`, 429) → estado del panel con «Mejorar plan» (paywall `plan-paywall.service.ts:83`) y «Recargar» (top-up); plan sin `vex_editor` → paywall existente. El editor manual nunca se bloquea.
- **WhatsApp:** Vex respeta límites (validados en `validateWaTemplate`) y el panel avisa «Esta plantilla deberá pasar de nuevo por la aprobación de Meta».
- Visibilidad: Vex activo en la tienda (`StoreSettingsFacade.vexEnabled`) y permiso `store:templates:manage` (hoy WhatsApp exige owner/admin, `FWT/whatsapp-template-editor-modal.component.ts:667`; se reemplaza por el permiso).

### Reusable assets

`ModuleTabsShellComponent` + `moduleTabPermissionGuard`; `app-sticky-header`; `list-search-bar`, `responsive-data-view`, `empty-state`, `confirmation-modal`, `card`, `badge`; `template-assignment`; `VexDesignChatPanelComponent` + `VexDesignChatHttpTransport`; `ai-pool-meter`; `PlanPaywallService`; editor de impresión (`FPF/components/*`); editor de correo por bloques (`FET`); formulario y preview de WhatsApp (`FWT`); `PrintGatewayService`, `PrintLayoutComposerService`; `TemplateTokenResolver`; `WA_TEMPLATE_TOKENS`; `email-template-variables.ts`; `syncRolePermissions`; iconos en `FE/shared/components/icon/icons.registry.ts`.

### Verification (end-to-end)

Pasos humanos de la historia (sección User story) en el vhost con Playwright cuando haya entorno; en este encargo: specs de cada fase con heavy-lock, `tsc --noEmit` de backend y frontend con heavy-lock al cerrar cada fase que toque TS, y la lista de plantillas verificadas (P14) en el PR.

### Knowledge gaps

No hay skill para «shell de módulo con pestañas por permiso + redirecciones de módulos viejos»; sugerirlo al cerrar. `vendix-panel-ui` nombra `industry-modules.constant.ts` pero el archivo real es `module-industries.ts`.

---

## Tasks

Cada fase: route inline salvo indicación; commit propio; Risk line en el Log. Runner backend: `~/.openclaw/workspace/scripts/heavy-lock.sh run -- npm run test:path -w apps/backend -- src/<ruta>`. Frontend: el spec del archivo, con heavy-lock.

- [x] **P1 · Correcciones de impresión** (E-P1..E-P4, E-P6, E-P8..E-P10, E-P12, E-P13, E-P14, E-P15) · Skills: vendix-print-geometry, vendix-backend, vendix-zoneless-signals, vendix-error-handling, vendix-validation · Files: `PF/services/print-template-compiler.service.ts`, `PF/services/print-fiscal-validator.service.ts`, `PF/services/print-formats.service.ts`, `PF/dto/print-template.dto.ts`, `PF/controllers/print-formats.controller.ts`, `BE/src/domains/store/settings/dto/settings-schemas.dto.ts`, `FPF/components/print-canvas/print-canvas.component.ts`, `FPF/components/print-properties-panel/custom-template-panel.component.ts`, `FPF/components/print-token-catalog/print-token-catalog.component.ts`, `FPF/components/print-columns-editor/print-columns-editor.component.ts`, `FPF/services/print-formats.facade.ts` · Specs: los de S3 para esas filas, empezando por `PF/__tests__/pos-ticket-edit-flow.spec.ts` (RED que reproduce E-P9) · Cierre: cada spec RED→GREEN, causa exacta de E-P9 en el Log.
- [ ] **P2 · Correcciones de correo y WhatsApp** (E-C1, E-C2 backend, E-C6, E-W1..E-W4) · Skills: vendix-contactar-clientes, vendix-notifications-system, vendix-backend · Files: `email-template-library.service.ts`, `template-assignments.service.ts`/controller, `crm-campaigns.service.ts`, `crm-campaign-audience.ts`, `WT/whatsapp-templates.service.ts`, `WT/dto/whatsapp-templates.dto.ts` · Specs: los de S3 · Cierre: GREEN por fila. (E-C1 depende del catálogo: se deja la validación conectada en P3.)
- [ ] **P3 · Catálogo único de variables** (S7 backend) · Skills: vendix-backend, vendix-validation, vendix-print-geometry · Files: `BE/src/domains/store/templates/variables/*` (nuevo), providers de `PF/providers/*` (`token = path`), `email-template-library.service.ts` (validar), `PF/services/print-formats.service.ts` (validar), `WT/whatsapp-templates.service.ts` (usa catálogo) · Specs: `template-variables-catalog.spec.ts`, `template-variables.per-variable.spec.ts` (parametrizado), `PF/providers/__tests__/tokens-contract.spec.ts` · Cierre: todas las variables válidas guardan y renderizan; inválidas dan 422 con lista.
- [ ] **P4 · Modelo de datos y migración** (S8, D3, D5, D8, D10) · Skills: vendix-prisma, vendix-prisma-migrations, vendix-permissions, vendix-prisma-seed, vendix-prisma-scopes · Files: `BE/prisma/schema.prisma`, `BE/prisma/migrations/<ts>_templates_unified/migration.sql`, `BE/prisma/seeds/permissions-roles.seed.ts`, `BE/src/prisma/services/store-prisma.service.ts` · Verify: SQL idempotente revisado contra la skill, `DATA IMPACT`, sin DELETE/UPDATE/CASCADE; spec de seed de permisos; dry-run documentado o pendiente explícito · Cierre: commit con alerta de migración.
- [ ] **P5 · API de plantillas** (fachada `store/templates`: listado agregado, uso/en-uso, versiones, restaurar, fábrica, duplicar, predeterminada; endpoints de biblioteca de impresión E-P16; `is_active` WhatsApp en resolución; permisos OR) · Skills: vendix-backend, vendix-multi-tenant-context, vendix-permissions, vendix-error-handling · Files: `BE/src/domains/store/templates/*` (nuevo módulo), `PF/controllers/print-templates-library.controller.ts`, `template-assignments.service.ts`, `crm-campaign.dispatcher.ts`, los tres controladores (permisos) · Specs: `templates-usage.service.spec.ts`, `template-versions.service.spec.ts`, `templates.controller.spec.ts`, `print-templates-library.controller.spec.ts`; `npm run prisma-singleton:audit` tras tocar `*.module.ts` · Cierre: regla de oro probada (asignaciones y resolución sin cambios con datos existentes).
- [ ] **P6 · Shell del módulo, rutas, redirecciones, menú, panel_ui, permisos FE** (S4) · Skills: vendix-frontend-routing, vendix-panel-ui, vendix-frontend-sticky-header, vendix-frontend-icons, vendix-zoneless-signals · Files: `store_admin.routes.ts`, `settings/templates/templates.routes.ts` (nuevo), `store-admin-menu-items.ts`, `menu-filter.service.ts`, `app-modules.constant.ts`, `store-module-catalog.constant.ts`, `module-industries.ts` (FE y BE), `default-panel-ui.service.ts`, `role-panel-defaults.util.ts`, DTO whitelist panel_ui, `breadcrumb.service.ts`, `template-assignment.service.ts`, enlaces de S1.5 · Specs: `templates.routes.spec.ts` (redirecciones con `:id`), `module-industries.parity.spec.ts`, `menu-filter.service.spec.ts`, `template-assignment.service.spec.ts` · Cierre: tres pestañas en orden, sticky, rutas viejas redirigen.
- [ ] **P7 · Listados de las tres pestañas** (S5) · Skills: vendix-frontend-standard-module, vendix-frontend-data-display, vendix-smart-search, vendix-frontend-modal, vendix-ui-ux · Files: `settings/templates/print/print-templates-list.page.ts`, `email/email-templates-list.page.ts`, `whatsapp/whatsapp-templates-list.page.ts`, `shared/template-card.component.ts`, `shared/templates-api.service.ts` · Specs: spec por página (búsqueda, filtros, acciones, eliminar en uso bloqueado, estados vacío/carga/error).
- [ ] **P8 · Piezas comunes del editor** (panel de variables, historial con restaurar y fábrica, selector de datos de ejemplo, guard de cambios, layout lado a lado) · Skills: vendix-zoneless-signals, vendix-angular-forms, vendix-frontend-modal · Files: `settings/templates/shared/template-variables-panel.component.ts`, `template-history-drawer.component.ts`, `template-sample-data-picker.component.ts`, `template-editor-layout.component.ts`, `unsaved-changes.guard.ts` · Specs: uno por componente (inserta con un clic, marca inválidas, restaura versión, confirma fábrica).
- [ ] **P9 · Editor de impresión** (S6 impresión, D12, D13) · Skills: vendix-print-geometry, vendix-zoneless-signals, vendix-ui-ux · Files: `settings/templates/print/print-template-editor.page.ts` + reubicación de `FPF/components/*` (sin duplicar), `PF/services/print-gateway.service.ts` (preview = render) · Specs: `print-template-editor.page.spec.ts`, `PF/__tests__/preview-render-parity.spec.ts` (mismo HTML para preview y render del mismo documento, por formato) · Cierre: ticket POS edita, guarda, imprime igual que la vista previa.
- [ ] **P10 · Editor de correo** (S6 correo) · Skills: vendix-zoneless-signals, vendix-frontend-theme · Files: `settings/templates/email/email-template-editor.page.ts` (desde `FET/...editor-page`), `email-template-library.service.ts` (preheader) · Specs: editor (escritorio/celular, asunto/prevista, prueba), `email-template-library.service.spec.ts` (preheader).
- [ ] **P11 · Editor de WhatsApp** (S6 WhatsApp, D8) · Skills: vendix-contactar-clientes, vendix-zoneless-signals · Files: `settings/templates/whatsapp/whatsapp-template-editor.page.ts` (desde el modal de `FWT`), `FWT/*` · Specs: editor (estado Meta y motivo, solo aprobadas usables, tope de variables).
- [ ] **P12 · Vex de impresión (backend)** (S9 backend) · Skills: vendix-vex-agent, vendix-ai-agent-tools, vendix-ai-streaming, vendix-ai-platform-core, vendix-redis-quota, vendix-subscription-gate · Files: `PF/vex-design/*` (nuevo), `BE/src/ai-engine/tools/domains/vex-print-template-design.tools.ts` (nuevo), registro en el módulo · Specs: `print-template-design.service.spec.ts` (rechaza variables inválidas y definiciones que no pasan AJV/fiscal), `vex-print-template-design.tools.spec.ts`, cobro verificado por spec que `createDesignStreamIntent` pasa por `assertTurnAiPool`.
- [ ] **P13 · Diseñar con Vex en los tres editores + saldo** (S9 frontend, D14, D15, E-W5) · Skills: vendix-ai-chat, vendix-ai-style, vendix-subscription-gate, vendix-zoneless-signals · Files: `vex-design-chat-panel.component.ts` (estado sin saldo), transportes por canal, integración en P9–P11 · Specs: `vex-design-chat-panel.component.spec.ts` (sin saldo, aplicar crea versión, descartar), un spec por editor.
- [ ] **P14 · Verificación plantilla por plantilla** (criterio C.13) · Skills: how-to-test, qa-report · Files: `odd/tasks/plantillas-unificadas.md` (tabla de verificación) · Verify: por cada uno de los 17 formatos, cada plantilla de correo de partida y WhatsApp por categoría/formato: crear, editar, guardar, variables, previsualizar, imprimir/enviar, con spec o evidencia; la lista va al PR.
- [ ] **P15 · Pulido UI** (estados vacío/carga/error, celular, accesibilidad, iconos registrados, sin emojis, textos) · Skills: vendix-ui-ux, vendix-frontend-icons, vendix-zoneless-signals · Verify: specs de estados por página, `tsc --noEmit` frontend con heavy-lock, revisión de iconos contra `icons.registry.ts`.

### Matriz de trazabilidad

| Criterio de aceptación | Fase | Spec / evidencia |
|---|---|---|
| Módulo con tres pestañas sticky en orden | P6, P15 | `templates.routes.spec.ts`; spec del shell (orden y sticky) |
| Todas las plantillas aparecen; rutas viejas redirigen | P5, P6, P7 | `templates.controller.spec.ts` (listado agregado incluye biblioteca, correo `library`, WhatsApp); `templates.routes.spec.ts` |
| Editar y guardar ticket POS; impresión = vista previa | P1, P9 | `pos-ticket-edit-flow.spec.ts`; `preview-render-parity.spec.ts` |
| Cada plantilla verificada y lista en PR | P14 | tabla P14 en este documento + PR |
| Panel de variables inserta y marca inválidas | P3, P8 | `template-variables-panel.component.spec.ts`; `template-variables.per-variable.spec.ts` |
| Vista previa en vivo (papel, escritorio/celular, chat) | P9, P10, P11 | specs de los tres editores |
| Historial y restaurar de fábrica | P4, P5, P8 | `template-versions.service.spec.ts`; `template-history-drawer.component.spec.ts` |
| Vex diseña/rediseña ticket; aplicar/descartar; descuenta saldo | P12, P13 | `print-template-design.service.spec.ts`; `vex-design-chat-panel.component.spec.ts`; spec de cobro |
| Notificaciones, campañas y flujos sin cambios | P2, P5, P6 | `template-assignments.service.spec.ts`, `crm-campaign.dispatcher.spec.ts`, `template-dispatch.service.spec.ts` sin regresión |
| Iconos Vendix, sin emojis, estados, celular | P7–P11, P15 | specs de estados; revisión de registro de iconos |

### Riesgos

- **Regla de oro:** cualquier cambio en resolución (`resolveEffectiveConfig`, `template_assignments.resolve`, despachador) puede cambiar lo que se envía. Mitigación: defaults que preservan (D8, D9, D11), specs de no regresión por consumidor en P2/P5.
- **Migración y permisos:** inserción a roles custom (alto riesgo por regla 6). Mitigación: solo INSERT idempotente, `DATA IMPACT`, dry-run, sin tocar filas existentes.
- **Tolerar espacios en el compilador** podría cambiar plantillas personalizadas que hoy imprimen `{{ x }}` literal: pasarían a mostrar el valor. Es la corrección deseada (el literal es el bug), queda anotado.
- **WhatsApp a página:** romper el modal usado desde otros lugares (campañas). Mitigación: mantener el modal como envoltorio del nuevo editor hasta que nada lo use.
- **Coordinación QUI-1196:** conflictos en `template-assignment`. Mitigación: cambio mínimo (`manageRoute` y enlace), `git merge origin/develop` al inicio de cada corrida.
- **Costo de IA:** turnos de diseño largos. Mitigación: mismo pool y guardas existentes, contexto de prompt acotado (catálogo del formato, no todo).
- **Tamaño:** muchas fases; el PR es grande. Mitigación: commits por fase y tabla de verificación.

---

## Log

- L1 (2026-12-08) — Pedido original: ticket QUI-1199 (`/Users/rzy/.openclaw/tmp/encargos/qui-1199/TICKET.md`) y reglas del encargo (`REGLAS.md`, `REGLAS-RAFAEL.md`): «Como dueño o administrador de una tienda en Vendix, quiero un único módulo **Plantillas** dentro de Configuración donde cree, edite, previsualice y gestione todas mis plantillas —de impresión, de correo y de WhatsApp—, con editores pulidos, sin errores al guardar y con ayuda de Vex para diseñar, para dejar mis documentos y comunicaciones perfectos sin buscarlos por toda la aplicación.»
- 2026-12-08 — P0: inventario con cuatro exploradores de solo lectura (impresión; correo y documentos; WhatsApp, Vex y saldo de IA; shell, permisos y planes previos) y verificación del orquestador de E-P1, E-P2, E-P3, E-P5 y del regex del compilador. Descartado: la sección `table_info` del ticket POS no rompe el guardado (`sections[].type` es texto libre, `definition-v2.schema.json:193-197`; `sectionTypeToRegionKind` devuelve `null` y se omite, `PF/lib/format-adapter.ts:184-207`). No existe `odd/tasks/whatsapp-templates.md` (QUI-1132) en el repo. Plan escrito. Siguiente: P1.
- 2026-12-08 — P1 (inline, sin delegación: unidades pequeñas y dependientes). Causa exacta de **E-P9**: al insertar la «Leyenda No Fiscal» desde el editor se escribía `{{ document.non_fiscal_disclaimer }}` con espacios; el validador exigía la forma compacta y respondía `PRINT_TICKET_DISCLAIMER_REQUIRED_001` aunque la leyenda estaba (E-P2), y el compilador la imprimía literal (E-P1). Agravantes: el guardado validaba una fusión superficial sobre los overrides viejos (E-P10) y los 422 decían «schema validation failed…» en inglés. Hallazgos extra: el autocompletado de la plantilla personalizada y el selector de columna leían `definition.available_tokens` (inexistente) y nunca mostraban variables — ahora reciben `detail.available_tokens` por input; `PrintCanvasComponent` no está montado (D25). Correcciones: E-P1 regex tolerantes en compilador e inserción compacta en panel, catálogo y lienzo; E-P2 regex tolerante del validador; E-P3 órdenes enteros al soltar; E-P4 reemplazo del `{{` escrito y error de sintaxis visible en vista previa; E-P6/E-P8 bloqueos de guardado con explicación (`draft-save-blockers.ts`, D21/D22); E-P10 `resolveBaseDefinition` + `mergeDefinition` del render; E-P12 `@MaxLength` 120/255; E-P13 `ParsePrintFormatTypePipe` (D24); E-P14 `isTemplateAssignable` (D23); E-P15 `printable_width_mm` en `PrintDocumentConfigDto`; mensajes 422 en español (D26). Specs (todos GREEN, uno por invocación con el cerrojo): backend `print-template-compiler.service.spec.ts` 13, `print-fiscal-validator.service.spec.ts` 15, `print-formats.service.spec.ts` 15, `print-template.dto.spec.ts` 4, `parse-print-format-type.pipe.spec.ts` 19, `printing-settings.dto.spec.ts` 6, `describe-definition-errors.spec.ts` 4, `__tests__/pos-ticket-edit-flow.spec.ts` 4; frontend `draft-save-blockers.spec.ts` 5, `print-formats.facade.spec.ts` 5, `custom-template-panel.component.spec.ts` 4, `print-canvas-drop.spec.ts` 3, `print-properties-panel.component.spec.ts` 7 (estaba en rojo en la base por falta de proveedor de `DocumentPrintService`; corregido). Nombres de spec que cambian respecto a S3: E-P3 → `print-canvas/__tests__/print-canvas-drop.spec.ts`; E-P4 → `print-properties-panel/__tests__/custom-template-panel.component.spec.ts`; E-P6 → `services/__tests__/draft-save-blockers.spec.ts` + `print-formats.facade.spec.ts`; E-P13 → `lib/parse-print-format-type.pipe.spec.ts`; E-P15 → `settings/dto/printing-settings.dto.spec.ts`; E-P10/E-P14 → `print-formats.service.spec.ts`. Typecheck: backend `tsc -p tsconfig.build.json --noEmit` (8 GB) y frontend `ngc -p tsconfig.buildcheck.json` sin errores en archivos tocados; solo fallan módulos no instalados en el `node_modules` del repo principal (`mailparser`, `@aws-sdk/client-sqs|sns`, `nodemailer`, `grapesjs`). Regla de oro: la impresión no cambia para tiendas existentes (las regex nuevas aceptan un superconjunto y la forma compacta produce el mismo HTML, spec «la forma compacta sigue produciendo exactamente lo mismo»; los cambios de validación solo actúan al guardar). Risk: item 2 (pertenencia de plantilla, E-P14) e item 3 (mensajes del 422 y 404 de `:formatType` cambian el contrato de error). Siguiente: P2.
