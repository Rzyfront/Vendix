# Bandeja con todos los correos enviados a clientes (QUI-1198)

Objetivo: que todo correo que Vendix envía a un cliente de la tienda (notificación, mensaje directo, campaña, flujo, reenvío) quede registrado en la conversación de correo de la Bandeja, con su estado de entrega, vista previa, adjuntos, reenvío, filtros, vista plana con Excel e historial en la ficha del cliente, sin cambiar nada del envío.
Rama: `feat/qui-1198-bandeja-correos` (worktree `Vendix-bandeja-correos`). Entrega: commits locales por fase; push/PR los hace Luna al final. Estado de fases: `~/.openclaw/tmp/encargos/bandeja-correos/ESTADO.md`.
Runner backend: `~/.openclaw/workspace/scripts/heavy-lock.sh run -- npm run test:path -w apps/backend -- src/<ruta>` (un archivo por invocación). Typecheck: `heavy-lock.sh run -- npx tsc --noEmit -p apps/backend/tsconfig.json` y `heavy-lock.sh run -- npx tsc --noEmit -p apps/frontend/tsconfig.app.json` (sin `ng test`, sin servidores).

## User story

Como dueño o asesor de una tienda en el panel de Vendix (store admin web y celular), quiero ver en la Bandeja de clientes todos los correos que la tienda les envía a sus clientes, aunque los envíe Vendix automáticamente, para saber exactamente qué recibió cada cliente, cuándo y si le llegó.

**Pasos para probar (humanos, en pantalla):**
1. Inicia sesión como `owner@techsolutions.co` en `https://<tienda>.vendix.com/admin`.
2. En Marketing → Plantillas de correo, asigna una plantilla al evento «Pedido creado» (hoy el correo de confirmación de orden solo sale con plantilla asignada, ver S2.4).
3. En la tienda en línea, compra como cliente invitado con un correo nuevo.
4. Ve a Clientes → Bandeja, filtra por canal «Correo»: aparece la conversación de ese correo con el mensaje «Pedido creado», insignia «Automático» con icono del sistema, origen «Notificación», plantilla, estado «Enviado» (o «Entregado» cuando llegue el evento del proveedor).
5. Ábrelo: ves asunto, fecha y hora, origen, plantilla, estado, la vista previa con el diseño tal cual la recibió el cliente y el botón «Reenviar».
6. Emite y envía una factura electrónica a un cliente: en su conversación aparece el correo con el adjunto (ZIP con PDF y XML) descargable por enlace temporal; pulsa «Reenviar», confirma y aparece un mensaje nuevo con origen «Reenvío» enlazado al original.
7. Envía un mensaje directo desde la Bandeja y lanza una campaña por correo: cada uno aparece con origen «Mensaje directo» y «Campaña · <nombre>».
8. Con un correo rebotado (dirección inexistente en staging con eventos de SES activos), el mensaje se ve como fallido con el motivo «La dirección de correo no existe»; el filtro «Fallidos o rebotados» lo encuentra.
9. En Bandeja → pestaña «Correos enviados» ves la lista plana, filtras por origen, estado, fechas y texto, y exportas a Excel.
10. En la ficha del cliente, sección «Correos recibidos», ves su historial con enlace a la conversación en la Bandeja.
11. Pide «Olvidé mi contraseña» como personal de la tienda e invita a un usuario: ninguno de esos correos aparece en la Bandeja. Tampoco los correos de suscripción de Vendix a la tienda.
12. En celular (ancho 375 px) todas las vistas se leen sin desbordes, con estados de carga, vacío y error.

**Criterios de aceptación (ticket, verbatim):**
- [ ] Una compra en la tienda en línea deja visible en la Bandeja del cliente el correo de confirmación de orden, marcado como Notificación con su estado.
- [ ] Una factura enviada por correo aparece con su PDF adjunto y se puede reenviar.
- [ ] Un mensaje directo y una campaña por correo aparecen con su origen correcto.
- [ ] Un correo rebotado se ve como fallido con el motivo, y el filtro «fallidos o rebotados» lo encuentra.
- [ ] La vista «Correos enviados» lista, filtra y exporta.
- [ ] Los correos internos del equipo y los de suscripción no aparecen.
- [ ] Si el registro falla, el envío no se interrumpe.
- [ ] UI con el sistema de iconos de Vendix (sin emojis), estados vacíos, carga y error, adaptada a celular.

## Specs

Abreviaturas: `BE` = `apps/backend/src`, `FE` = `apps/frontend/src/app`, `SCH` = `apps/backend/prisma/schema.prisma`, `CONV` = `BE/domains/store/customers/crm/conversations`, `INBOX` = `FE/private/modules/store/customers/crm/inbox`, `ES` = `BE/email/email.service.ts`.

Riesgo (RDD): migración de esquema (aditiva) sobre `crm_messages` y enums; capa de envío de correo usada por todas las tiendas (regla de oro); endpoint de eventos del proveedor; multi-tenant en vista previa, adjuntos, reenvío y exportación; datos personales. Ítems de alto riesgo 1, 2 y 3. Las fases P1, P2, P5, P6 y P8 se marcan para verificador independiente.

### S1. Comportamiento esperado del ticket (verbatim)

- S1.1 **Todo correo que salga hacia un cliente de la tienda queda registrado** en su conversación de correo de la Bandeja, sin importar quién lo origine: notificación automática, mensaje directo de un asesor, campaña o flujo automatizado.
- S1.2 Cada correo en la Bandeja muestra: asunto, fecha y hora, **origen** (Notificación · Mensaje directo · Campaña · Flujo) con el nombre del flujo o de la campaña, plantilla usada, estado de entrega (en cola, enviado, entregado, rebotado, fallido, abierto cuando se pueda saber) y, si falló, el motivo en lenguaje simple.
- S1.3 Al abrir un correo se ve su **vista previa tal cual la recibió el cliente** (con su diseño) y sus adjuntos (por ejemplo, la factura en PDF), con opción de **reenviarlo** al mismo cliente.
- S1.4 Los correos automáticos aparecen como mensajes **salientes del sistema**, distinguibles visualmente de los que escribe un asesor (insignia «Automático» con icono del sistema, sin emojis).
- S1.5 Si el cliente responde a uno de esos correos y la tienda tiene la recepción de correo activa, la respuesta cae en la misma conversación.
- S1.6 **Filtros nuevos en la Bandeja**: canal correo; origen (notificación, directo, campaña, flujo); estado de entrega (incluido «fallidos o rebotados»); rango de fechas; búsqueda por asunto o destinatario.
- S1.7 **Vista «Correos enviados»** (lista plana, además de la vista por conversación) con todos los correos salientes de la tienda, sus filtros y exportación a Excel, para auditar envíos masivos.
- S1.8 En la ficha del cliente se ve el historial de correos que recibió, enlazado a la Bandeja.
- S1.9 Los correos enviados a contactos que todavía no son clientes (por ejemplo, un invitado de la tienda en línea) se agrupan por su dirección y se vinculan al cliente cuando se registre.
- S1.10 No se registran en la Bandeja de la tienda los correos internos del equipo (avisos administrativos, recuperar contraseña del personal) ni los de Vendix a la tienda (suscripción).
- S1.11 Ese registro no cambia nada del envío: si el registro falla, el correo sale igual.
- S1.12 Retención y privacidad: el contenido se guarda según la política de datos actual de la Bandeja; los adjuntos se muestran con enlaces temporales seguros.

Notas del ticket: «Se complementa con QUI-1196 (configuración de notificaciones por flujo): cada aviso a cliente configurado allí debe quedar registrado aquí.» «Antes de programar: inventario de todos los puntos desde donde Vendix envía correo a clientes de la tienda, para no dejar ninguno por fuera.»

### S2. Estado actual (con evidencia)

#### S2.1 Modelo de la Bandeja

- `crm_conversations` (`SCH:16918-16949`): una conversación por tienda, canal y dirección, `@@unique([store_id, channel, contact_address])` (`SCH:16945`). `customer_id Int?` nulo mientras no se vincula (`SCH:16921-16922`), relación a `users` con `onDelete: SetNull` (`SCH:16937`). `contact_address VarChar(160)` normalizado (`SCH:16925-16926`). `status` `open|pending|snoozed|closed` (`SCH:16816-16821`), `assigned_user_id`, `last_message_at`, `last_inbound_at`, `unread_count`. Índices `[store_id,status,last_message_at desc]`, `[store_id,assigned_user_id,status]`, `[customer_id]` (`SCH:16946-16948`).
- `crm_messages` (`SCH:16951-16992`): `direction` `inbound|outbound` (`SCH:16823`), `channel` `whatsapp|sms|email|internal_note` (`SCH:16839`), `status` `queued|sending|sent|delivered|read|failed|received` (`SCH:16828-16837`), `body Text`, `subject VarChar(200)` (`SCH:16960-16961`), `template_name/language/variables`, `media Json` (`[{type,url,mime,s3_key}]`, `SCH:16965-16966`), `provider VarChar(30)` (`meta_cloud|sns_sms|ses_email|internal`, `SCH:16967-16968`), `provider_message_id` (`SCH:16969`), `error_code`, `error_message`, `sent_by_user_id`, `campaign_id`, `sent_at/delivered_at/read_at/failed_at`. `@@unique([provider, provider_message_id])` (`SCH:16988`), índices `[conversation_id,created_at]`, `[store_id,created_at]`, `[campaign_id]`.
- **No existe** columna de tipo de remitente, origen, plantilla de correo, HTML, adjuntos de correo, historial de estados ni motivo traducido. El remitente se deduce de `direction` + `sent_by_user_id`.
- Consentimiento por canal: `store_users.email_consent` (`SCH:389-391`); es la única «supresión».

#### S2.2 Envío por correo del CRM hoy

- `MessagingService.send` (`BE/messaging/messaging.service.ts:109-173`): ventana de WhatsApp (`:118`), opt-out de marketing (`:129`), dry-run fuera de producción (`:179-184`); `sendEmail` (`:261`) revisa `email_consent=opted_out` y exige canal `social_channels(channel_type=email, provider=ses_email, status=connected)` (`:315-346`).
- `SesEmailMessagingProvider.send` (`BE/messaging/providers/ses-email.provider.ts:28-87`) llama `EmailService.sendEmail` con `from {name, email: reply_to}` (`:59-67`) y devuelve `provider_message_id: result.messageId` (`:73`).
- **Mensaje directo** (`CONV/crm-conversations.service.ts`): `send` inserta `crm_messages` `queued` con `sent_by_user_id` (`:196-214`) y encola `crm-outbound`; el worker (`BE/messaging/queue/crm-outbound.processor.ts`) reclama `sending` (`:125-134`), envía bajo `RequestContextService.runIsolated` (`:142-145`), guarda `sent` + `provider_message_id` + `sent_at` (`:147-159`), reintenta a `queued` (`:171`) o marca `failed` con `error_code/error_message` (`:184`). `SendCrmMessageDto` no tiene asunto (`CONV/dto/crm-conversations.dto.ts:103`). No hay endpoint para iniciar conversación nueva.
- **Campañas** (`BE/domains/store/customers/crm/campaigns/crm-campaign.dispatcher.ts`): cron por minuto (`:113`); `messageFor` hace `upsert` de la conversación en `closed` para no inundar la Bandeja (`:396-413`) y crea `crm_messages` `queued` con `subject` y `campaign_id` (`:446-466`); el HTML de la plantilla se renderiza en el worker (`crm-outbound.processor.ts:105-123`, `queue/campaign-email-renderer.registry.ts`). Pixel de apertura solo campañas: `crm-open-tracking.controller.ts:16-52` (`read_at`, `status='read'`).
- **Flujos / template-flows**: `BE/domains/store/template-flows/email-template.sender.ts:45-53` llama `EmailService.sendEmail` directo y **no escribe** `crm_messages` (solo devuelve el id en memoria); su par de WhatsApp sí persiste (`whatsapp-template.sender.ts:178-232`). `template-dispatch.service.ts:111` (`dispatchAutomaticEmail`) solo hace log.
- Acción de Flujos `vendix.email.send` (`BE/domains/store/workflows/engine/actions/connectors.actions.ts:97`) y `vendix.email.send_template` (`:72-73`, va a `email-template.sender.ts`): sin registro.

#### S2.3 EmailService y proveedores

- `ES:209` `sendEmail(to, subject, html, text?, from?)` y `ES:237` `sendEmailWithAttachments(to, subject, html, attachments, text?, from?)`; helpers `sendVerificationEmail` (`ES:275`), `sendPasswordResetEmail` (`ES:290`), `sendWelcomeEmail` (`ES:300`), `sendOnboardingEmail` (`ES:309`), `sendInvitationEmail` (`ES:318`), `testConnection` (`ES:357`). Nunca lanza: captura y devuelve `{success:false, error}` (`ES:228-234`, `ES:266-272`). Solo escribe `Logger`; **no persiste nada por envío**.
- Proveedor por `EMAIL_PROVIDER` (`ES:41-42`, `:62-63`): `resend|ses|sendgrid|console` (`BE/email/providers/*.provider.ts`); el `.env.example` del backend usa `ses` (`apps/backend/.env.example:21`). SES va por **SMTP con nodemailer** (`BE/email/providers/ses.provider.ts:34-44`, envío `:82-96`) y devuelve `info.messageId` (`:96`), que es el `Message-ID` generado por nodemailer, no el id de SES; el id de SES viaja en `info.response` (`250 Ok <id>`).
- Interfaz `EmailProvider` y `EmailResult {success, messageId?, error?}` (`BE/email/interfaces/email.interface.ts:8`, `:65-67`), `EmailAttachment {filename, content: Buffer, contentType, cid?}` (`:89`). `from.email` viaja como `Reply-To` saneado (`BE/email/utils/sender.util.ts`); el `From` es siempre la plataforma.
- Registros parciales existentes por dominio: `invoice_delivery_events` (`SCH:9849`, factura), `service_session_email_deliveries` (enlace de servicio), `notification_deliveries` (`SCH:5685`, personal).

#### S2.4 Eventos de entrega, supresión y respuestas

- **No existe** receptor de eventos de SES (SNS), Resend ni SendGrid; tampoco lista de supresión. Un correo queda en `sent` para siempre (salvo el pixel de campañas).
- WhatsApp sí: `BE/domains/public/meta-whatsapp/meta-whatsapp-webhook.controller.ts:23-40` y transiciones `STATUS_PREDECESSORS`/`STATUS_TIMESTAMP` en `inbound/meta-whatsapp-inbound.service.ts:28,34,766-821` (patrón a copiar).
- Bajas de marketing: `crm-unsubscribe.service.ts:138-154` (`email_consent='opted_out'`).
- **Recepción de correo**: `BE/domains/received-documents/services/document-email-sqs-consumer.service.ts` — SES → S3 (`raw/`) → SNS → SQS con long-poll (`:65-72`); interruptor `EMAIL_RECEPTION_ENABLED` por defecto `'false'` (`:386`), variables `EMAIL_RECEPTION_*` (`:364-373`), solo en procesos `worker|all` (`:52-53`). Los destinatarios `flujos-<32hex>@<dominio>` (regex `:166`) van a buzones de Flujos (`:164-182`, `workflow_mailboxes` `SCH:18513`); el resto, al pipeline de documentos recibidos. **Ningún correo entrante llega hoy a `crm_conversations`**; hoy el cliente responde al `Reply-To` (correo de la tienda), fuera de Vendix.
- Orden de compra: el correo de confirmación al cliente **solo sale si la tienda asignó plantilla** al evento `order.created` (`BE/domains/store/template-flows/triggers/template-flow-triggers.listener.ts:48`, `template_assignments` `SCH:6281-6296`).

#### S2.5 API y UI de la Bandeja

- Controlador `CONV/crm-conversations.controller.ts` (`store/customers/crm/conversations`, `PermissionsGuard` `:47-48`): `GET /` (`store:crm_inbox:read`, `:55`), `GET stats` (`:62`), SSE `stream` (`:73`), `GET :id` (`:90`), `GET :id/messages` (`:96`), `POST :id/messages` (`store:crm_inbox:manage`, `:106`), notas, leer, cerrar, reabrir, asignar (`store:crm_inbox:assign`, `:149`). Permisos sembrados en `apps/backend/prisma/seeds/permissions-roles.seed.ts:1555-1567`.
- Filtros reales: `status`, `channel`, `assigned`, `q` (dirección, nombre, apellido) (`CONV/crm-conversations.service.ts:401-426`); lista `skip/take` límite 20 por `last_message_at desc` (`:93-100`); mensajes por cursor `before_id` (`:164-186`, DTO `CONV/dto/crm-conversations.dto.ts:68-81`). Sin `crm_inbox:assign` solo se ven conversaciones asignadas (visibilidad, 404 para el resto). `toMessage` (`:564-595`) **no expone** `subject` ni `provider`.
- Ficha del cliente: `BE/domains/store/customers/crm/profile/customer-crm.controller.ts` (`store/customers/:customerId/crm`, `GET timeline` `:72`), timeline en `BE/domains/store/customers/history/customer-history.service.ts:8-16,370-411` (lee `crm_messages` por `conversation.customer_id`, sin asunto).
- Frontend: ruta `customers/inbox` (`FE/routes/private/store_admin.routes.ts:678-683`), `INBOX/inbox.component.ts` (sticky header `:76`, stats `:84-119`), `INBOX/components/conversation-list.component.ts`, `INBOX/components/conversation-thread.component.ts` (burbujas en línea, salientes `:241-246`, autor `:299`, icono de estado `:303-310`, notas `:217-235`), `INBOX/crm-inbox.service.ts:32`, `INBOX/crm-inbox-stream.service.ts`, `INBOX/crm-inbox.utils.ts:136-153`, `INBOX/crm-inbox.interface.ts`. Estado con signals en el componente. Filtros UI solo `all|unassigned|mine|open|closed` + búsqueda.
- Ficha del cliente web: `FE/private/modules/store/customers/details/customer-details.component.ts:103` monta `app-customer-crm-panel` (`FE/private/modules/store/customers/crm/profile/customer-crm-panel.component.ts:597-608`, servicio `FE/private/modules/store/customers/crm/shared/crm.service.ts:76-86`).
- Módulo estándar a copiar para la vista plana: **Reseñas** `FE/private/modules/store/customers/reviews/reviews.component.ts:53-109` (sticky header + stats + `app-responsive-data-view`). Excel: backend `BE/common/reports/report-builder.ts` (ExcelJS, `buildReportBuffer`; uso en `BE/domains/store/customers/customers-bulk.service.ts:19`), frontend `FE/shared/utils/download-blob.util.ts` (uso `FE/private/modules/organization/accounting/fiscal/exogenous/exogenous.component.ts:481`).
- Iconos disponibles en `FE/shared/components/icon/icons.registry.ts`: `bot` (`:657`), `mail` (`:494`), `mail-check` (`:427`), `alert-triangle` (`:426`), `paperclip` (`:637`), `repeat` (`:615`), `refresh-cw` (`:505`), `eye` (`:428`), `download` (`:519`), `file-spreadsheet` (`:663`), `inbox` (`:705`), `send` (`:566`).

#### S2.6 Retención

No hay purga ni ajuste de retención de `crm_messages`/`crm_conversations`; FKs `onDelete: Restrict` hacia `stores` y conversación (`SCH:16935`, `SCH:16982-16983`). Único cron del CRM: `crm-campaign.dispatcher.ts:113`.

#### S2.7 Almacenamiento

- `S3Service` (`BE/common/services/s3.service.ts`): `uploadFile` (`:301`), `downloadFile` (`:328`), `getPresignedUrl(key, ttl, opts)` (`:455`, uso con 3600 s en `BE/domains/organization/api-partner/documents/documents.service.ts:121`), `deleteFile` (`:485`).
- La factura ya guarda su PDF en S3: `invoices.pdf_url` (`SCH:8580`); `invoice-delivery.service.ts:425-427` lo descarga para armar el ZIP.

### S3. Inventario completo de envíos de correo (backend)

**Cómo se buscó (repetible desde `apps/backend/src`):**
```
# 1. Todas las llamadas a métodos de envío de EmailService (y wrappers con el mismo nombre)
grep -rnE "\.(sendEmail|sendEmailWithAttachments|sendVerificationEmail|sendPasswordResetEmail|sendWelcomeEmail|sendOnboardingEmail|sendInvitationEmail)\(" . --include='*.ts' | grep -v "\.spec\.ts"
#    -> 96 líneas: 20 internas de los proveedores (email/providers/*), 8 internas de EmailService (email/email.service.ts:217,246,282,297,306,315,326,359),
#       5 wrappers propios que llaman a su método privado sendEmail (reminders/user-reminder-due.job.ts:158, service-reminders.controller.ts:103,
#       workflows/engine/actions/connectors.actions.ts:72, workflows/tracking/workflow-tracking-links.service.ts:64,136), y 63 líneas de envío real (tabla).
# 2. Clientes directos de proveedores (cierre: solo debe salir email/providers/ses.provider.ts)
grep -rln "nodemailer\|SESClient\|SendEmailCommand\|SendRawEmailCommand\|@sendgrid\|new Resend" . --include='*.ts'
# 3. Quién inyecta EmailService o sus wrappers (cierre de exhaustividad: 36 clases + NotificationEmailService + WorkflowEmailService)
grep -rn ": EmailService\|<EmailService>\|NotificationEmailService,\|WorkflowEmailService,\|inject(EmailService" . --include='*.ts' | grep -v "spec.ts\|testkit"
# 4. Plantillas y mensajería que terminan en EmailService
grep -rn "dispatchAutomaticEmail\|messaging\.send\|MessagingService" . --include='*.ts' | grep -v spec.ts
```
Colas: la cola BullMQ `email-notifications` (suscripciones) envía en `BE/jobs/email-notifications.processor.ts:939`; `notification_deliveries` en `notification-deliveries.job.ts:187` vía `NotificationEmailService`; `crm-outbound` vía `MessagingService`. No hay otro cliente SMTP/SES/HTTP de correo.

**Decisión:** R = se registra (cliente de la tienda), E = se excluye. Destinatario: C = cliente de la tienda (o contacto externo de la tienda), P = personal de la tienda, V = la tienda como cliente de Vendix, O = otro (Vendix, súper admin, dueño en registro).

| # | Archivo:línea (BE) | Módulo | Correo | Dest. | Adjuntos | Plantilla / método | Decisión y motivo | Origen · clave |
|---|---|---|---|---|---|---|---|---|
| 1 | `domains/store/invoicing/delivery/invoice-delivery.service.ts:637` | Facturación | Factura electrónica DIAN (envío y reenvío manual) | C | ZIP con PDF, XML y AttachedDocument (≤ 2 MB) | `sendEmailWithAttachments`, `email/templates/invoice-email.template.ts` | R: entrega legal al cliente | Notificación · `invoice_delivery` (ref `invoice`) |
| 2 | `…/invoice-delivery.service.ts:645` | Facturación | Factura sin adjunto (degradado si falta PDF/XML) | C | no | `sendEmail` | R | Notificación · `invoice_delivery` |
| 3 | `domains/store/quotations/quotations.service.ts:1640` | Cotizaciones | Cotización | C | no | `email/templates/quotation-email.template.ts` | R | Mensaje directo · `quotation` (ref `quotation`) |
| 4 | `domains/store/notifications/notifications-events.listener.ts:1568` | Formularios | Formulario de preconsulta | C | no | HTML en línea | R | Notificación · `data_collection_form` |
| 5 | `…/notifications-events.listener.ts:1982` | Reservas | Reagenda aprobada | C | no | HTML en línea | R | Notificación · `booking_reschedule_approved` (ref `booking`) |
| 6 | `…/notifications-events.listener.ts:2054` | Reservas | Reagenda rechazada | C | no | HTML en línea | R | Notificación · `booking_reschedule_rejected` |
| 7 | `domains/store/customers/customer-email.listener.ts:81` | Clientes | «Actualizamos tus datos» (fijo) | C | no | `sendEmail` | R | Notificación · `customer_updated` |
| 8 | `domains/store/template-flows/email-template.sender.ts:45` | Plantillas | Correo con plantilla de la biblioteca: `order_created/paid/shipped/delivered/cancelled/refunded`, plantilla por producto y reserva, `customer_updated`, `lodging_*`, `credit_installment_reminder`, `scheduled_order_reminder`, `service_reminder` y nodo de Flujos `vendix.email.send_template` | C | no | `email_templates` + `renderEmailTemplate` | R: **punto central**; el contexto lo pone quien llama (P3) | Notificación o Flujo · clave del evento |
| 9 | `domains/store/accounts-receivable/listeners/credit-installment-reminder-email.listener.ts:41` | Cartera | Recordatorio de cuota (fijo) | C | no | `sendEmail` | R | Notificación · `credit_installment_reminder` (ref `order`) |
| 10 | `domains/store/scheduled-orders/listeners/reminder-email.listener.ts:40` | Pedidos programados | Recordatorio de pedido (fijo) | C | no | `sendEmail` | R | Notificación · `scheduled_order_reminder` (ref `order`) |
| 11 | `domains/store/service-reminders/service-reminders.service.ts:609` | Recordatorios de servicio | Recordatorio de servicio (manual) | C | no | `sendEmail` | R | Mensaje directo · `service_reminder` |
| 12 | `domains/store/service-sessions/service-sessions.service.ts:1204` | Sesiones de servicio | Enlace de seguimiento | C | no | `sendEmail` | R (sigue escribiendo `service_session_email_deliveries`) | Notificación · `service_session_link` |
| 13 | `domains/store/hospitality/reservations/guest-messages/guest-messages.job.ts:354` | Hotelería | Confirmación, pre-llegada, post-estadía | C | no | `guestMessageEmail` | R | Notificación · `lodging_guest_*` (ref `booking`) |
| 14 | `domains/store/hospitality/reservations/booking-engine/booking-engine.service.ts:1145` | Hotelería | Comprobante rechazado | C | no | `receiptRejectedEmail` | R | Notificación · `lodging_receipt_rejected` |
| 15 | `…/booking-engine.service.ts:1223` | Hotelería | Confirmación de reserva | C | no | `bookingConfirmationEmail` | R | Notificación · `lodging_booking_confirmation` |
| 16 | `domains/store/membership-access/membership-access.service.ts:773` | Membresías | Credencial QR | C | PNG en línea (`cid`) | `MembershipAccessEmailTemplates.credentialQrCreated` | R, **contenido protegido** (credencial) | Notificación · `membership_access_credentials` |
| 17 | `…/membership-access.service.ts:797` | Membresías | PIN de acceso | C | no | `credentialPinCreated` | R, **contenido protegido** (PIN) | Notificación · `membership_access_credentials` |
| 18 | `…/membership-access.service.ts:807` | Membresías | Huella enrolada | C | no | `credentialFingerprintEnrolled` | R | Notificación · `membership_access_credentials` |
| 19 | `domains/store/documents/signatures/signature-delivery.service.ts:98` | Documentos | Enlace para firmar | C (firmante de la tienda) | no | `sendEmail` | R, **contenido protegido** (enlace de firma) | Notificación · `signature_link` (ref `document`) |
| 20 | `…/signature-delivery.service.ts:116` | Documentos | OTP de firma | C | no | `sendEmail` | R, **contenido protegido** (OTP) | Notificación · `signature_otp` |
| 21 | `domains/store/workflows/tracking/workflow-tracking-links.service.ts:149` | Flujos | Enlace de seguimiento de solicitud | C (`contact_email`) | no | `sendEmail` | R | Flujo · nombre del flujo |
| 22 | `domains/store/workflows/engine/actions/connectors.actions.ts:97` | Flujos | Acción `vendix.email.send` | C u otro (`to` del flujo) | no | `buildEmailHtml` | R si el destinatario no es personal activo de la tienda; E si es personal (regla en P3) | Flujo · nombre del flujo |
| 23 | `messaging/providers/ses-email.provider.ts:59` (desde `messaging/messaging.service.ts:143`) | CRM | Mensaje directo y campaña | C | no | texto o HTML de campaña | R: ya existe la fila; la captura **enlaza**, no duplica | Mensaje directo / Campaña · nombre |
| 24 | `domains/support/pqr/pqr-email.service.ts:246` | PQR | Acuse al solicitante | C (con `store_id`) / O (sin tienda) | no | `sendEmail` | R solo con `ticket.store_id`; E sin tienda (lead de Vendix) | Notificación · `pqr_received` |
| 25 | `…/pqr-email.service.ts:304` | PQR | Respuesta a la PQR | C / O | no | `sendEmail` | R con `store_id` | Notificación · `pqr_response` |
| 26 | `…/pqr-email.service.ts:379` | PQR | Cambio de estado | C / O | no | `sendEmail` | R con `store_id` | Notificación · `pqr_status` |
| 27 | `domains/auth/auth.service.ts:1392` | Auth tienda en línea | Bienvenida de cliente | C | no | `sendWelcomeEmail` (`userType:'customer'`) | R | Notificación · `account_welcome` |
| 28 | `domains/auth/auth.service.ts:3206` (flujo `forgotPasswordCustomer`) | Auth tienda en línea | Recuperar contraseña de cliente | C | no | `sendPasswordResetEmail` con branding | R, **contenido protegido** (token) | Notificación · `account_password_reset` |
| 29 | `domains/auth/auth.service.ts:3206` (flujo `forgotPassword`) | Auth | Recuperar contraseña de personal | P | no | `sendPasswordResetEmail` | E: interno (S1.10) | — |
| 30 | `domains/auth/auth.service.ts:2892` | Auth | Verificación de correo (reenvío) | O / C | no | `sendVerificationEmail` | E: verificación de cuenta Vendix, sin contexto de tienda | — |
| 31 | `domains/auth/auth.service.ts:2900` | Auth | Bienvenida tras verificar | O | no | `sendWelcomeEmail` | E | — |
| 32 | `domains/auth/auth.service.ts:1073` | Auth | Verificación del dueño al registrarse | O | no | `sendVerificationEmail` | E: Vendix → tienda | — |
| 33 | `domains/auth/auth.service.ts:1712` | Auth | Bienvenida de personal | P | no | `sendWelcomeEmail` (`staff`) | E | — |
| 34 | `domains/organization/users/users.service.ts:338` | Usuarios | Verificación al crear usuario | P | no | `sendVerificationEmail` | E | — |
| 35 | `domains/organization/users/users.service.ts:1052` | Usuarios | Invitación de usuario | P | no | `sendInvitationEmail` | E (S1.10) | — |
| 36 | `domains/organization/onboarding/onboarding-wizard.service.ts:2650` | Onboarding | Verificación de correo | O | no | `sendVerificationEmail` | E: Vendix → tienda | — |
| 37 | `domains/organization/settings/fiscal-scope-events.listener.ts:83` | Organización | Cambio de alcance fiscal | P (admins org) | no | `sendEmail` | E | — |
| 38 | `domains/store/workflows/engine/workflow-email.service.ts:71` | Flujos | Aviso de etapa a usuario | P | no | `sendEmail` | E | — |
| 39 | `domains/store/notifications/notification-email.service.ts:85` | Notificaciones | Aviso interno / digest | P | no | `buildNotificationEmail` | E (S1.10) | — |
| 40 | `domains/store/reminders/user-reminder-due.job.ts:249` | Recordatorios | Recordatorio personal | P | no | `reminder-due-email.template` | E | — |
| 41 | `domains/store/print-formats/listeners/cash-session-blind-close-email.listener.ts:115` | Caja | Cierre ciego a dueños | P | no | `sendEmail` | E | — |
| 42 | `domains/store/customers/crm/campaigns/crm-campaign-email.service.ts:168` | CRM | Prueba de campaña | P | no | `sendEmail` | E: prueba | — |
| 43 | `domains/store/settings/email-template-library/email-template-library.service.ts:276` | Plantillas | Prueba de plantilla | P | no | `sendEmail` | E: prueba | — |
| 44 | `domains/store/workflows/connectors/connectors.service.ts:413` | Flujos | Prueba del conector | P | no | `sendEmail` | E: prueba | — |
| 45 | `domains/support/pqr/pqr-email.service.ts:184` | PQR | Aviso de PQR al administrador | P / O | no | `sendEmail` | E | — |
| 46-50 | `domains/support/notifications/support-notifications.service.ts:64,150,218,285,351` | Soporte Vendix | Ticket creado, asignado, estado, cerrado, urgente | P / O | no | HTML en línea | E: soporte Vendix ↔ tienda | — |
| 51 | `domains/superadmin/subscriptions/fiscal/platform-delivery.service.ts:235` | Súper admin | Factura DIAN de Vendix a la tienda | V | ZIP PDF+XML | `sendEmailWithAttachments` | E: Vendix → tienda (S1.10) | — |
| 52 | `…/platform-delivery.service.ts:243` | Súper admin | Ídem sin adjunto | V | no | `sendEmail` | E | — |
| 53 | `jobs/email-notifications.processor.ts:939` | Suscripciones | ~17 correos de suscripción (cola `email-notifications`) | V | no | `SubscriptionEmailTemplates.*` | E (S1.10) | — |
| 54 | `jobs/payment-confirmed-email.job.ts:82` | Suscripciones | Pago de suscripción confirmado | V | no | `EmailTemplates.getPaymentConfirmedTemplate` | E | — |
| 55 | `domains/superadmin/workflows-ops/workflows-ops-alerts.service.ts:233` | Súper admin | Alertas operativas | O | no | `sendEmail` | E | — |
| 56 | `common/incidents/platform-incident.service.ts:277` | Plataforma | Incidentes | O | no | `sendEmail` | E | — |
| 57-60 | `email/email.controller.ts:67,75,82,85` | Diagnóstico | Prueba de plantillas del sistema | O | no | `send*Email` | E: diagnóstico | — |
| 61-63 | `test/test.controller.ts:49,106,191` | Diagnóstico | Endpoints de prueba | O | no | `sendEmail`, `sendVerificationEmail` | E: diagnóstico | — |
| — | `email/email.service.ts:359` (`testConnection`) | Diagnóstico | Correo de prueba de conexión | O | no | `sendEmail` | E | — |

**Conteo:** 63 líneas de envío real (más `testConnection`) → **28 se registran** (filas 1-28; de ellas 5 con contenido protegido: 16, 17, 19, 20 y 28; la 22 y las 24-26 con regla condicional) y **35 se excluyen** (filas 29-63) más `testConnection`. Los envíos de la fila 8 y la 23 concentran a su vez muchos correos de negocio (eventos de orden, campañas, mensajes directos).

**Alineación con QUI-1196** (`../Vendix-notif-modulo/odd/tasks/notificaciones-por-flujo.md`, S3.3): las claves de origen de esta tabla **son** sus `flow_key` de cliente C1-C29 (`account_welcome`, `account_password_reset`, `customer_updated`, `order_created`…`order_refunded`, `invoice_delivery`, `scheduled_order_reminder`, `credit_installment_reminder`, `service_reminder`, `booking_reschedule_*`, `lodging_*`, `data_collection_form`, `pqr_*`, `membership_access_credentials`, `service_session_link`). Claves nuevas que QUI-1196 no tiene (no son avisos configurables): `quotation`, `signature_link`, `signature_otp`, `crm_direct`, `crm_campaign`, `workflow_email`, `resend`. Si QUI-1196 cambia un nombre de clave, solo cambia la etiqueta guardada; nada del registro depende del catálogo de QUI-1196.

### S4. Diseño de la captura (punto único en la capa de envío)

S4.1 **Dónde:** `EmailService` (`ES:209`, `ES:237`) es el único paso común de los 63 envíos. Se añade un último parámetro opcional `options?: EmailSendOptions` a `sendEmail` y `sendEmailWithAttachments`, y un campo opcional `outbound_log` en `WelcomeEmailOptions`/`PasswordResetEmailOptions` (`BE/email/interfaces/branding.interface.ts:20,32`). Cambio aditivo: ninguna llamada existente cambia de firma ni de resultado.

```
interface OutboundEmailLogContext {
  store_id: number;                 // obligatorio: sin tienda no se registra
  origin: 'notification' | 'direct' | 'campaign' | 'flow' | 'resend';
  origin_key: string;               // clave estable (S3, columna "Origen · clave")
  origin_name?: string;             // nombre de la campaña o del flujo
  template_key?: string;            // clave o nombre de la plantilla usada
  email_template_id?: number;       // plantilla de la biblioteca, si aplica
  customer_id?: number;             // si se conoce; si no, se resuelve por dirección (S8)
  business_ref?: { type: 'order' | 'invoice' | 'quotation' | 'booking' | 'document' | 'pqr' | 'credit' | 'workflow_instance'; id: number };
  sent_by_user_id?: number;         // asesor que lo disparó (mensaje directo, recordatorio manual, reenvío)
  crm_message_id?: number;          // el mensaje ya existe (CRM): enlazar, no crear
  resent_from_message_id?: number;  // reenvío
  protected_content?: boolean;      // OTP, PIN, token, credencial: no se guarda el cuerpo
}
interface EmailSendOptions { outbound_log?: OutboundEmailLogContext }
```

S4.2 **Contexto implícito (compatibilidad con QUI-1196 y QUI-1199):** `OutboundEmailContext` (`BE/email/outbound-log/outbound-email-context.ts`, `AsyncLocalStorage`) con `run(ctx, fn)`. Si el envío no trae `options.outbound_log`, la captura toma el del contexto activo. Así `CustomerFlowSender.send(...)` de QUI-1196 o `TemplateDispatchService` pueden envolver un envío sin tocar cada emisor. El explícito siempre gana.

S4.3 **Clasificación por defecto:** sin `store_id` en el contexto (explícito o implícito) **no se registra** (excluido). Los 35 envíos excluidos no se tocan: quedan fuera por no traer contexto. Spec de auditoría `BE/email/outbound-log/email-send-sites.audit.spec.ts` (lee el árbol con `fs`, como `notification-flow-catalog.spec.ts` de QUI-1196): recorre las llamadas del grep 1 de S3 y falla si una línea no está en la lista `REGISTERED_SEND_SITES` (archivo + método emisor, que debe contener `outbound_log` u `OutboundEmailContext.run`) ni en `EXCLUDED_SEND_SITES` (archivo + motivo). Un envío nuevo sin clasificar rompe el spec.

S4.4 **Orden de operaciones (regla de oro, S1.11):**
1. `EmailService` resuelve el contexto (lectura en memoria, sin I/O).
2. Llama al proveedor **exactamente igual que hoy** (mismos argumentos; no se añaden cabeceras ni se cambia el HTML).
3. Con el resultado ya en mano, llama `OutboundEmailRecorder.capture(snapshot, result)` **sin `await`**: `void this.recorder.capture(...).catch(log)`. `capture` es `async` y envuelve todo en `try/catch`; además `EmailService` lo invoca dentro de un `try/catch` síncrono para errores de serialización del snapshot. Devuelve al emisor el mismo `EmailResult` que hoy.
4. El snapshot (copia de `to`, `subject`, `html`, `text`, `from`, metadatos de adjuntos y referencias a los `Buffer`) se toma antes del envío; nada del registro corre antes del proveedor salvo esa copia en memoria.
5. `capture`: (a) resuelve o crea la conversación de correo con `GlobalPrismaService` y `store_id` explícito (corre sin request context: jobs, listeners); (b) crea o actualiza la fila `crm_messages`; (c) sube HTML y adjuntos a S3; (d) escribe el evento inicial en `crm_message_events`. Cada paso en su propio `try/catch`; **sin transacción compartida con el emisor** (el emisor puede estar dentro de `$transaction` y el registro nunca la usa). Un fallo en S3 deja la fila con `storage_status='failed'`; un fallo en BD solo deja `logger.error` con `store_id`, `origin_key` y dirección enmascarada.
6. Límite de tiempo: `capture` aborta a los 10 s (no bloquea porque no se espera).

S4.5 **Mensajes del CRM (fila 23):** el contexto trae `crm_message_id`; `capture` no crea fila, solo completa `html_s3_key`, `provider_message_id_alt` y el evento. El worker `crm-outbound.processor.ts` sigue siendo dueño de `status/sent_at/failed_at` como hoy (`:147-184`). `SesEmailMessagingProvider` (`ses-email.provider.ts:59`) pasa `{ outbound_log: { store_id, crm_message_id, origin } }` desde el `outbound` que ya conoce.

S4.6 **Factura (fila 1):** sigue escribiendo `invoice_delivery_events`; el registro de la Bandeja es adicional (otra tabla, otra responsabilidad).

S4.7 **Specs de la regla de oro** (`BE/email/email.service.spec.ts`, `BE/email/outbound-log/outbound-email-recorder.service.spec.ts`):
- Recorder que lanza síncrono, rechaza la promesa, BD caída (`prisma.create` rechaza), S3 caído, snapshot no serializable (objeto circular), y recorder colgado (promesa que nunca resuelve): en todos, el proveedor se llamó una vez con los mismos argumentos que sin registro y `sendEmail` devuelve el mismo `EmailResult`, en el mismo tiempo (el test no espera al recorder).
- Igualdad de argumentos del proveedor con y sin `outbound_log` (diferencial).
- Sin `store_id`: `capture` no toca la BD.
- `sendEmail` dentro de un `$transaction` simulado que hace rollback: la fila del registro no depende de él (usa otro cliente).

### S5. Modelo de datos y migración

S5.1 **Decisión:** reutilizar `crm_conversations` (canal `email`) y `crm_messages` (dirección `outbound`) con columnas nuevas nulas, más dos tablas hijas. Rechazado: una tabla `outbound_emails` aparte, porque duplicaría la Bandeja, la ficha y la visibilidad.

S5.2 **Esquema** (migración aditiva `apps/backend/prisma/migrations/20270304090000_crm_outbound_email_log/` para enums con `ADD VALUE IF NOT EXISTS` y `20270304090100_crm_outbound_email_tables/` para columnas y tablas; prefijos posteriores a los de QUI-1196 `20270303090000/090100`; sin `DATA IMPACT` porque no muta filas):

```
enum crm_message_status_enum { ... + bounced }           // ALTER TYPE ADD VALUE IF NOT EXISTS 'bounced'
enum crm_message_origin_enum { notification direct campaign flow resend }

model crm_messages {                                       // columnas nuevas, todas opcionales
  origin                  crm_message_origin_enum?
  origin_key              String?   @db.VarChar(80)
  origin_name             String?   @db.VarChar(160)
  template_key            String?   @db.VarChar(120)
  email_template_id       Int?
  is_automatic            Boolean   @default(false)       // saliente del sistema (S1.4)
  to_address              String?   @db.VarChar(254)      // destinatario tal cual se envió
  html_s3_key             String?   @db.Text              // HTML renderizado (gzip) en S3
  storage_status          String?   @db.VarChar(20)       // stored | failed | protected
  content_protected       Boolean   @default(false)
  provider_message_id_alt String?   @db.VarChar(255)      // Message-ID RFC (nodemailer) para respuestas
  bounced_at              DateTime? @db.Timestamp(6)
  status_reason_code      String?   @db.VarChar(60)       // código normalizado (S6.3); error_message guarda el texto simple
  business_ref_type       String?   @db.VarChar(40)
  business_ref_id         Int?
  resent_from_message_id  Int?
  resent_from             crm_messages?  @relation("crm_messages_resent", fields: [resent_from_message_id], references: [id], onDelete: SetNull)
  resends                 crm_messages[] @relation("crm_messages_resent")
  @@index([store_id, channel, direction, created_at(sort: Desc)])
  @@index([store_id, status, created_at(sort: Desc)])
  @@index([store_id, origin, created_at(sort: Desc)])
  @@index([provider_message_id_alt])
  @@index([resent_from_message_id])
  @@index([store_id, business_ref_type, business_ref_id])
}

model crm_message_events {                                 // historial de estados (S6)
  id                Int      @id @default(autoincrement())
  store_id          Int
  message_id        Int
  event_type        String   @db.VarChar(30)   // queued sent delivered bounced failed complained opened resent
  provider          String   @db.VarChar(30)
  provider_event_id String?  @db.VarChar(160) // id de la notificación SNS/SQS: idempotencia
  reason_code       String?  @db.VarChar(60)
  reason_text       String?  @db.VarChar(300)
  raw               Json?                       // extracto acotado (tipo, subtipo, diagnosticCode recortado a 500)
  occurred_at       DateTime @db.Timestamp(6)
  created_at        DateTime @default(now()) @db.Timestamp(6)
  store   stores       @relation(fields: [store_id], references: [id], onDelete: Restrict)
  message crm_messages @relation(fields: [message_id], references: [id], onDelete: Restrict)
  @@unique([provider, provider_event_id])
  @@index([message_id, occurred_at])
}

model crm_message_attachments {
  id           Int      @id @default(autoincrement())
  store_id     Int
  message_id   Int
  filename     String   @db.VarChar(255)
  content_type String   @db.VarChar(120)
  size_bytes   Int
  content_id   String?  @db.VarChar(160)    // cid de imagen en línea
  s3_key       String?  @db.Text            // nulo si la subida falló o es protegido
  created_at   DateTime @default(now()) @db.Timestamp(6)
  store   stores       @relation(fields: [store_id], references: [id], onDelete: Restrict)
  message crm_messages @relation(fields: [message_id], references: [id], onDelete: Restrict)
  @@index([message_id])
}
```
Registrar `crm_message_events` y `crm_message_attachments` en el scope de tienda (`BE/prisma/services/store-prisma.service.ts`) y en `global-prisma.service.ts` (`vendix-prisma-scopes`). Añadir las columnas escritas en rutas críticas a `REQUIRED_COLUMNS` de `apps/backend/prisma/assert-schema-columns.js`. Tiendas existentes: sin backfill, sin cambio de comportamiento; filas viejas quedan con `origin` nulo (la UI las muestra como hoy).

S5.3 **HTML y adjuntos, costo medido:** las plantillas de cliente pesan 4-15 KB de fuente (`wc -c BE/email/templates/*.ts`: `notification-email.template.ts` 4 358 B, `invoice-email.template.ts` 10 643 B, `quotation-email.template.ts` 14 659 B); con branding el HTML renderizado queda en ~10-30 KB, ~3-8 KB en gzip. 1 millón de correos ≈ 5-8 GB en S3 (≈ 0,15 USD/mes en Standard) más 1 millón de PUT ≈ 5 USD; en PostgreSQL serían 10-30 GB en la base primaria con respaldos. ZIP de factura ≤ 2 MB (típico 100-200 KB): 3 000 facturas/mes ≈ 0,5 GB/mes. **Decisión:** HTML a S3 en gzip (`stores/{store_id}/outbound-email/{yyyy}/{mm}/{message_id}/body.html.gz`) y `body` en la BD con un resumen de texto plano de 500 caracteres (búsqueda y lista); adjuntos **copiados** a S3 (`.../{message_id}/att-{n}-{filename}`) con tope de 10 MB por correo (por encima, solo metadatos y `s3_key` nulo). Rechazado: referencia regenerable (p. ej. `invoices.pdf_url`), porque el ZIP enviado no existe como objeto y regenerarlo no garantiza «tal cual lo recibió».
S5.4 **Contenido protegido** (filas 16, 17, 19, 20, 28): no se sube HTML ni adjuntos; `body` = «Contenido protegido: este correo contiene un código o enlace de acceso.»; `storage_status='protected'`; no se puede reenviar (S7).

### S6. Estados de entrega

S6.1 **Mapa de estados** (`crm_message_status_enum`): en cola = `queued`/`sending` (solo CRM, que ya encola); enviado = `sent` (el proveedor aceptó); entregado = `delivered`; rebotado = `bounced` (nuevo); fallido = `failed` (el proveedor rechazó o falló antes de aceptar); abierto = `read`. Envíos automáticos se registran directo en `sent` o `failed` según `EmailResult.success` (no hay cola propia en esos emisores; los que van por cola BullMQ se registran al enviar).

S6.2 **Cómo llegan los eventos (mínimo de infraestructura):** proveedor en uso SES por SMTP. Se usa el patrón ya existente de recepción por SQS (no un endpoint público): `SesEmailEventsSqsConsumer` (`BE/email/outbound-log/ses-email-events-sqs-consumer.service.ts`) con long-poll igual a `document-email-sqs-consumer.service.ts:65-72`, solo en procesos `worker|all`, apagado salvo `EMAIL_EVENTS_ENABLED=true` y `EMAIL_EVENTS_SQS_QUEUE_URL`. Correlación: `provider_message_id` = id de SES, extraído de `info.response` (`250 Ok <id>`) en `ses.provider.ts` (se añade `providerMessageId` a `EmailResult` sin cambiar `messageId`); el evento de SES trae `mail.messageId`. Respaldo: `mail.commonHeaders.messageId` contra `provider_message_id_alt`. Resend y SendGrid: fuera de alcance (no están en uso); el consumidor normaliza a `EmailDeliveryEvent` para añadirlos después.
**Paso de despliegue (AWS, documentado, sin código extra):** crear Configuration Set `vendix-outbound-events` con destino SNS para `Send, Delivery, Bounce, Complaint, Reject, RenderingFailure` (sin Open/Click tracking, que reescribiría el HTML); fijarlo como **configuration set por defecto de la identidad** remitente (así no se añade cabecera `X-SES-CONFIGURATION-SET` ni cambia el envío); tema SNS → cola SQS `vendix-email-events` (+ DLQ); permiso `sqs:ReceiveMessage/DeleteMessage` al rol del worker; variables `EMAIL_EVENTS_ENABLED=true`, `EMAIL_EVENTS_SQS_QUEUE_URL`, `EMAIL_EVENTS_AWS_REGION`. Sin esto, los correos quedan en «Enviado» (sin regresión).

**Checklist de despliegue (r1 H7, va en la descripción del PR y se valida en staging antes de cerrar QUI-1198):**
1. Configuration Set `vendix-outbound-events` con destino SNS (`Send, Delivery, Bounce, Complaint, Reject, RenderingFailure`), sin Open/Click tracking.
2. Fijado como configuration set por defecto de la identidad remitente.
3. Tema SNS suscrito a la cola SQS `vendix-email-events`, con DLQ y `maxReceiveCount` >= 4 (los eventos que llegan antes que la fila se reintentan 2 minutos, D70).
4. Permisos `sqs:ReceiveMessage` y `sqs:DeleteMessage` al rol del worker.
5. Variables `EMAIL_EVENTS_ENABLED=true`, `EMAIL_EVENTS_SQS_QUEUE_URL`, `EMAIL_EVENTS_AWS_REGION` (y opcional `EMAIL_EVENTS_SNS_TOPIC_ARN`) en el worker.
6. Prueba en staging: enviar un correo a `bounce@simulator.amazonses.com` y otro a `success@simulator.amazonses.com` desde una tienda; en la Bandeja se ven «Rebotado» con su motivo y «Entregado», y el filtro «Fallidos o rebotados» encuentra el primero.
7. (r2 H5) La descripción del PR lleva este checklist bajo una **alerta de despliegue**, igual que las migraciones: sin los pasos 1-5, los rebotes reales no llegan y los correos quedan en «Enviado» (solo se ven los fallos al momento del envío). QUI-1198 no se cierra hasta el paso 6 en staging.
8. (r2 H5) Ticket de infraestructura enlazado al PR (lo crea quien publica el PR; borrador): «Como responsable de la plataforma Vendix, quiero que SES publique los eventos de entrega de los correos salientes en la cola `vendix-email-events` para que la Bandeja de cada tienda muestre "Entregado" y "Rebotado" con su motivo. Pasos: 1-5 de este checklist. Aceptación: paso 6 en staging.»
9. (r2) Migraciones nuevas de esta ronda: `20270304090300_crm_email_reply_sender_verified` (1 columna nula) y `20270304090310_users_email_index` (`CREATE INDEX CONCURRENTLY` sobre `users`; si queda INVALID por una interrupción, revisar según `vendix-prisma-migrations` Rule 8).
10. (r3) Migración nueva: `20270304090400_crm_messages_subject_length` (amplía `crm_messages.subject` a `VARCHAR(998)`; sin reescritura ni cambios de filas, `lock_timeout` de 5 s). Los eventos de correos que no se registran (personal, Vendix a la tienda, pruebas) se reintentan hasta 2 minutos y luego se borran (D90): con `maxReceiveCount` >= 4 nunca llegan a la DLQ.
S6.3 **Motivos en lenguaje simple** (`BE/email/outbound-log/delivery-reason.ts`, tabla con spec):

| Evento SES | `reason_code` | Texto que ve la tienda |
|---|---|---|
| Bounce Permanent / General | `bounce_permanent` | La dirección de correo no acepta mensajes o no existe. |
| Bounce Permanent / NoEmail | `bounce_no_email` | La dirección de correo no existe. |
| Bounce Permanent / Suppressed, OnAccountSuppressionList | `bounce_suppressed` | No se envió porque esta dirección rebotó antes y está bloqueada. |
| Bounce Transient / MailboxFull | `bounce_mailbox_full` | El buzón del cliente está lleno. |
| Bounce Transient / MessageTooLarge | `bounce_too_large` | El correo es demasiado grande para el buzón del cliente. |
| Bounce Transient / ContentRejected, AttachmentRejected | `bounce_content_rejected` | El servidor del cliente rechazó el contenido o el adjunto. |
| Bounce Transient / General, Undetermined | `bounce_temporary` | El servidor del cliente no aceptó el correo por un problema temporal. |
| Complaint | `complaint` | El cliente marcó el correo como correo no deseado. |
| Reject | `rejected` | El proveedor de correo bloqueó el envío por seguridad. |
| RenderingFailure | `rendering_failure` | No se pudo armar el correo con la plantilla. |
| `EmailResult.success=false` | `provider_error` | No se pudo enviar: el proveedor de correo no respondió. |
| Destinatario inválido al enviar | `invalid_address` | La dirección de correo no es válida. |

S6.4 **Idempotencia y orden:** `crm_message_events @@unique([provider, provider_event_id])` (id de la notificación SNS); un duplicado se ignora (P2002) y el mensaje SQS se borra. Transiciones con predecesores como WhatsApp (`meta-whatsapp-inbound.service.ts:28,34`): `sent → delivered → read`; `bounced`/`failed` desde `queued|sending|sent`; un `Delivery` tardío no pisa `bounced`; `Complaint` deja `delivered` y solo agrega evento. Un evento sin mensaje que case se borra de SQS y se cuenta en log (correos excluidos o anteriores). Tras actualizar, se publica el cambio por SSE de la Bandeja (`CrmInboxEventsService`).
S6.5 Abierto: solo campañas (pixel existente `crm-open-tracking.controller.ts`). No se activa el seguimiento de apertura de SES (cambiaría el HTML, S1.11).

### S7. Reenviar

- `POST store/customers/crm/conversations/messages/:messageId/resend` (`store:crm_inbox:manage` + visibilidad de la conversación). Reenvía al `to_address` original (no se puede cambiar el destinatario), con el mismo asunto, el mismo HTML (descargado de S3) y los mismos adjuntos (de S3), por `EmailService` con `outbound_log { origin: 'resend', origin_key: <origin_key original>, resent_from_message_id, sent_by_user_id, store_id, customer_id }`; queda como mensaje nuevo enlazado al original.
- Reglas: solo `channel=email`, `direction=outbound`, de la tienda del contexto; rechaza `content_protected`, `storage_status != 'stored'` y adjuntos faltantes (error `CRM_EMAIL_RESEND_UNAVAILABLE`); campaña (marketing) con `email_consent=opted_out` → rechazo `CRM_EMAIL_RESEND_OPTED_OUT`; transaccionales se permiten. Una dirección con rebote permanente (`bounce_permanent`, `bounce_no_email`, `bounce_suppressed`) sin una entrega posterior en la misma conversación → `CRM_EMAIL_RESEND_BOUNCED`; una queja (`complained`) en la conversación → `CRM_EMAIL_RESEND_COMPLAINED` (D93).
- Anti-abuso (Redis, como `my-notifications.service.ts:159`): 1 reenvío por mensaje cada 60 s, 3 por mensaje original en 24 h, 30 por usuario y tienda por hora → `CRM_EMAIL_RESEND_RATE_LIMITED`. Errores nuevos en `BE/common/errors/error-codes.ts`.
- UI: botón «Reenviar» con `app-confirmation-modal` («Se enviará de nuevo este correo a <dirección>»).

### S8. Contactos sin cliente y vinculación

- Dirección normalizada (minúsculas, sin espacios) en `contact_address`; la conversación se busca o crea por `@@unique([store_id, channel, contact_address])` (`SCH:16945`). Si no viene `customer_id`, `capture` lo resuelve por correo entre los clientes de la tienda (`users` + `store_users` de esa tienda); si no hay, queda nulo (agrupado por dirección).
- Conversación nueva creada por un automático: `status='closed'`, sin asignar, `unread_count` sin cambio (como campañas, `crm-campaign.dispatcher.ts:396-413`); se actualiza `last_message_at`. Un automático nunca reabre ni marca no leída una conversación.
- Vinculación: listener de `customer.created` (emitido en `BE/domains/store/customers/customers.service.ts:737,1422,1926` y `BE/domains/auth/auth.service.ts:1343`, payload `{store_id, customer_id, email}`) → `updateMany crm_conversations WHERE store_id AND channel='email' AND contact_address = <email normalizado> AND customer_id IS NULL SET customer_id`. Idempotente; nunca reasigna una conversación ya vinculada.

### S9. Respuestas del cliente (S1.5)

- Hoy no existe recepción hacia el CRM (S2.4): el cliente responde al `Reply-To` (correo de la tienda) y la respuesta llega al buzón de la tienda, fuera de Vendix.
- **Decisión (alcance mínimo correcto, conservador):** se implementa la ruta de entrada y el casamiento, apagados por defecto, sin cambiar el `Reply-To` de ninguna tienda existente:
  - Ajuste por tienda `crm.email_replies_to_inbox` (default `false`, `store_settings`, `vendix-settings-system`). Solo con el ajuste encendido **y** `EMAIL_RECEPTION_ENABLED=true`, los correos registrados salen con `Reply-To: bandeja-<token de tienda>@<EMAIL_RECEPTION_DOMAIN>` (token de 32 hex en `stores` o tabla de buzón; mismo patrón que `flujos-<hex>`).
  - `document-email-sqs-consumer.service.ts:164-182` enruta el prefijo `bandeja-` a `CrmEmailReplyReceiver` (nuevo, `BE/domains/store/customers/crm/inbound/crm-email-reply-receiver.service.ts`): resuelve la tienda por token, casa por `In-Reply-To`/`References` contra `provider_message_id`/`provider_message_id_alt`, si no por dirección del remitente; crea `crm_messages` `inbound`, `status='received'`, actualiza `last_inbound_at`, `unread_count`, reabre la conversación (`open`) y publica SSE. Remitente desconocido: conversación nueva por dirección (S8).
  - Encender el ajuste es decisión de la tienda; en UI, interruptor en la configuración del canal de correo de la Bandeja con texto claro: «Las respuestas de tus clientes llegarán a la Bandeja en lugar de tu correo».
- Rechazado: cambiar el `Reply-To` para todas las tiendas (cambia el envío y desvía respuestas que hoy reciben en su buzón).

### S10. API

Controlador nuevo `CONV/crm-emails.controller.ts` (ruta `store/customers/crm/emails`, `PermissionsGuard`, `ResponseService`, `VendixHttpException`), servicio `CONV/crm-emails.service.ts`; todo con `store_id` del contexto (`StorePrismaService`) y la misma regla de visibilidad que la Bandeja (sin `crm_inbox:assign`, solo conversaciones asignadas).

| Método | Ruta | Permiso | Entrada / salida |
|---|---|---|---|
| GET | `/` | `store:crm_inbox:read` | `CrmEmailsQueryDto`: `origin?` (enum), `status?` (`queued,sent,delivered,read,bounced,failed,failed_or_bounced`), `date_from?`, `date_to?` (ISO, día de negocio en TZ de la tienda, `vendix-date-timezone`), `q?` (asunto o destinatario, `@MaxLength(120)`), `customer_id?`, `page` (≥1), `limit` (1-100, default 25). Lista plana de salientes `channel=email`, orden `created_at desc`, un solo `findMany` con `select` (sin N+1) + `count`. |
| GET | `/stats` | `store:crm_inbox:read` | conteos por estado en el rango (enviados, entregados, fallidos o rebotados, abiertos) con `groupBy`. |
| GET | `/export` | `store:crm_inbox:read` | mismos filtros; XLSX con `BE/common/reports/report-builder.ts` (`vendix-report-xlsx`), tope 10 000 filas (si excede, error claro `CRM_EMAIL_EXPORT_TOO_LARGE`), fechas en TZ de la tienda. |
| GET | `/:messageId` | `store:crm_inbox:read` | detalle: asunto, `sent_at`, origen, nombre, plantilla, estado, motivo, historial de eventos, adjuntos (nombre, tamaño), `can_resend`, `resent_from`, conversación. |
| GET | `/:messageId/preview` | `store:crm_inbox:read` | `{ html }` desde S3 (gunzip), con `cid:` reescritos a URL firmadas; cabeceras `Content-Security-Policy: sandbox` y `X-Content-Type-Options: nosniff`. Protegido → 409 con texto. |
| GET | `/:messageId/attachments/:attachmentId/url` | `store:crm_inbox:read` | URL firmada de S3 de 300 s (`S3Service.getPresignedUrl`), verificando que el adjunto pertenece al mensaje y a la tienda. |
| POST | `/:messageId/resend` | `store:crm_inbox:manage` | S7. |

Cambios en lo existente: `CrmConversationsQueryDto` (`CONV/dto/crm-conversations.dto.ts:32-65`) gana `origin?`, `message_status?` (con `failed_or_bounced`), `date_from?`, `date_to?`; `q` también busca en `crm_messages.subject` y `to_address` (subconsulta `some` acotada a la tienda). `toMessage` (`CONV/crm-conversations.service.ts:564-595`) expone `subject`, `origin`, `origin_name`, `template_key`, `is_automatic`, `status_reason` (texto), `has_attachments`. Timeline del cliente (`customer-history.service.ts:370-411`) trae `subject` y `origin`. Endpoint de ficha: `GET store/customers/:customerId/crm/emails` reutiliza `CrmEmailsService.list({customer_id})`.
Validación con `class-validator` (`vendix-validation`), errores en `error-codes.ts` (`vendix-error-handling`). Sin permisos nuevos (decisión D6).

### S11. UI

Estándar copiado: Bandeja actual (`INBOX/inbox.component.ts`) para la vista por conversación y **Reseñas** (`FE/private/modules/store/customers/reviews/reviews.component.ts:53-109`) para la lista plana (sticky header + stats + `app-responsive-data-view`, `vendix-frontend-standard-module`, `vendix-frontend-data-display`). Señales e `input()/output()` (`vendix-zoneless-signals`), solo `app-icon` registrados (`vendix-frontend-icons`), sin emojis.

- **Burbuja de correo** (nuevo `INBOX/components/email-message-card.component.ts`, usado por `conversation-thread.component.ts:241-310`): asunto, fecha y hora, insignia «Automático» con icono `bot` para `is_automatic`, chip de origen con nombre («Campaña · Black Friday»), plantilla, estado con icono y color (fallido y rebotado en rojo con `alert-triangle` y motivo), clip `paperclip` si hay adjuntos, acción «Ver correo». Los mensajes del asesor siguen como hoy.
- **Detalle del correo** (`INBOX/components/email-detail-modal.component.ts`, `app-modal`, `vendix-frontend-modal`; pantalla completa en celular): cabecera con asunto, para, fecha y hora, origen, plantilla, estado y motivo; historial de estados; **vista previa** en `<iframe sandbox="" [srcdoc]>` (sin `allow-scripts` ni `allow-same-origin`; el `srcdoc` se asigna con `DomSanitizer.bypassSecurityTrustHtml` solo para el atributo del iframe aislado, nunca `innerHTML` en la app); adjuntos con botón «Descargar» que pide la URL firmada; botón «Reenviar» con confirmación; protegido → aviso «Contenido protegido» sin vista previa ni reenvío.
- **Filtros de la Bandeja** (`INBOX/components/conversation-list.component.ts`, `INBOX/crm-inbox.utils.ts:136-153`): `app-options-dropdown` de canal (incluye «Correo»), origen, estado de entrega (incluye «Fallidos o rebotados») y rango de fechas (`app-date-range`/selector existente), búsqueda por asunto o destinatario; chip «Limpiar».
- **Vista «Correos enviados»**: pestaña dentro de la Bandeja, ruta hija `customers/inbox/emails` (`FE/routes/private/store_admin.routes.ts:678-683`), componente `FE/private/modules/store/customers/crm/sent-emails/sent-emails.component.ts`: stats (enviados, entregados, fallidos o rebotados, abiertos), barra de búsqueda y filtros, `app-responsive-data-view` (tabla en escritorio, tarjetas en celular) con destinatario, asunto, origen, estado, fecha; clic abre el detalle; botón «Exportar a Excel» (`file-spreadsheet`, `download-blob.util.ts`); enlace «Ver conversación».
- **Ficha del cliente**: sección «Correos recibidos» en `customer-crm-panel.component.ts` (lista corta con asunto, estado, fecha, enlace a `customers/inbox?conversation=<id>` y «Ver todos» a la vista plana filtrada por cliente).
- **Estados**: carga (skeleton existente), vacío (`app-empty-state` con texto por vista: «Aún no hay correos enviados»), error con reintento; vista previa que no carga → mensaje y reintento.
- Sin nueva entrada de menú ni clave `panel_ui` (vive dentro de la Bandeja).

### S12. Retención y privacidad

- Mismo criterio que la Bandeja hoy: sin purga (S2.6). El HTML y los adjuntos en S3 se conservan igual. Documentado como paso de despliegue opcional: regla de ciclo de vida S3 a Standard-IA a los 90 días para `stores/*/outbound-email/` (no borra).
- Adjuntos y vista previa solo vía endpoints autenticados por tienda; URL firmada de 300 s; nunca se expone `s3_key`.
- Contenido protegido no se guarda (S5.4). Logs del registro con dirección enmascarada.
- Exportación sin HTML ni adjuntos, solo metadatos.

## Tasks

Cada fase se cierra con sus specs corridos uno a uno con el cerrojo y `tsc --noEmit` del proyecto tocado. Antes de cada `tsc` de backend con cambios de esquema: `heavy-lock.sh run -- sh -c "cd apps/backend && npx prisma generate && cd ../.. && npx tsc --noEmit -p apps/backend/tsconfig.json"` (el cliente generado vive en `node_modules` compartido con el repo principal: ver COORDINACION).

- [x] **P1 · Modelo y migración** · S5 · Ruta: inline · Skills: `vendix-prisma`, `vendix-prisma-migrations`, `vendix-prisma-scopes` · Archivos: `apps/backend/prisma/schema.prisma`, `apps/backend/prisma/migrations/20270304090000_crm_outbound_email_log/migration.sql`, `apps/backend/prisma/migrations/20270304090100_crm_outbound_email_tables/migration.sql`, `BE/prisma/services/store-prisma.service.ts`, `BE/prisma/services/global-prisma.service.ts`, `apps/backend/prisma/assert-schema-columns.js` · Specs: `npx prisma validate`; spec `BE/prisma/migrations-additive.spec.ts` o verificación por `grep` de que los SQL no contienen `DROP|TRUNCATE|DELETE|UPDATE` · Cerrado: validate limpio, SQL idempotente (`IF NOT EXISTS`), tsc backend.
- [x] **P2 · Captura en la capa de envío** · S4, S5.3, S5.4, S6.1 · Skills: `vendix-backend`, `vendix-s3-storage`, `vendix-error-handling` · Archivos: `BE/email/email.service.ts`, `BE/email/interfaces/email.interface.ts`, `BE/email/interfaces/branding.interface.ts`, `BE/email/providers/ses.provider.ts` (`providerMessageId` desde `info.response`), `BE/email/email.module.ts`, nuevos `BE/email/outbound-log/{outbound-email-context.ts, outbound-email-recorder.service.ts, outbound-email-conversation.ts}` · Specs: `BE/email/email.service.spec.ts` (regla de oro, diferencial de argumentos), `BE/email/outbound-log/outbound-email-recorder.service.spec.ts` (crea conversación cerrada, no reabre, resuelve cliente, enlaza CRM sin duplicar, protegido sin HTML, S3 caído → `storage_status=failed`, sin `store_id` no escribe), `BE/email/providers/ses.provider.spec.ts` (extrae id de SES) · Cerrado: specs verdes; verificador independiente (alto riesgo: todas las tiendas).
- [x] **P3 · Contexto en cada emisor del inventario** · S3, S4.3, S8 · Skills: `vendix-backend`, `vendix-notifications-system` · Archivos: los 28 emisores R de S3 (filas 1-28) + `BE/messaging/providers/ses-email.provider.ts` + `BE/domains/store/template-flows/{email-template.sender.ts, template-dispatch.service.ts, triggers/template-flow-triggers.listener.ts, triggers/template-flow-booking.listener.ts}` + `BE/domains/store/workflows/engine/actions/connectors.actions.ts`; nuevo `BE/email/outbound-log/email-send-sites.audit.spec.ts`; listener de vinculación `BE/email/outbound-log/outbound-email-customer-link.listener.ts` · Specs: auditoría de sitios (R con contexto, E listados, nada sin clasificar), spec por emisor tocado que ya tenga spec (p. ej. `invoice-delivery.service.spec.ts`, `email-template.sender.spec.ts`, `connectors.actions.spec.ts`, `pqr-email.service.spec.ts`): asertan el `outbound_log` (origen, clave, ref) y que los E no lo llevan; `outbound-email-customer-link.listener.spec.ts` · Cerrado: auditoría verde y re-ejecución del grep 1 de S3 sin líneas nuevas.
- [x] **P4 · Estados de entrega** · S6 · Skills: `vendix-backend`, `vendix-error-handling` · Archivos: `BE/email/outbound-log/{delivery-reason.ts, ses-email-events-sqs-consumer.service.ts, outbound-email-status.service.ts}`, `BE/email/email.module.ts`, `apps/backend/.env.example` (variables nuevas comentadas), SSE `CrmInboxEventsService` · Specs: `delivery-reason.spec.ts` (tabla completa), `outbound-email-status.service.spec.ts` (transiciones, idempotencia por `provider_event_id`, evento tardío no pisa `bounced`, sin mensaje → ignora), `ses-email-events-sqs-consumer.service.spec.ts` (apagado por defecto, parseo SNS→SES, borra el mensaje SQS) · Cerrado: specs verdes; pasos AWS en el Log y en IMPL-DONE.
- [x] **P5 · Vista previa, adjuntos y reenvío (backend)** · S7, S10 (preview, attachments, resend), S12 · Skills: `vendix-backend`, `vendix-s3-storage`, `vendix-permissions`, `vendix-validation`, `vendix-error-handling`, `vendix-redis-quota` · Archivos: `CONV/crm-emails.controller.ts`, `CONV/crm-emails.service.ts` (detalle, preview, url, resend), `CONV/dto/crm-emails.dto.ts`, `BE/common/errors/error-codes.ts`, `CONV/crm-conversations.module.ts` (o el módulo vigente) · Specs: `crm-emails.service.spec.ts` (tienda A no ve/descarga/reenvía de B → 404; protegido 409; reenvío crea mensaje `resend` enlazado; límites; opt-out en campaña; preview reescribe `cid`) · Cerrado: specs verdes; `npm run prisma-singleton:audit` si se toca un `*.module.ts`; verificador independiente (multi-tenant).
- [x] **P6 · Respuestas del cliente y contactos sin cliente** · S8, S9 · Skills: `vendix-backend`, `vendix-settings-system`, `vendix-multi-tenant-context` · Archivos: `BE/domains/received-documents/services/document-email-sqs-consumer.service.ts` (ruta `bandeja-`), nuevo `BE/domains/store/customers/crm/inbound/crm-email-reply-receiver.service.ts`, ajuste `crm.email_replies_to_inbox` en `BE/domains/store/settings/{interfaces/store-settings.interface.ts, defaults/default-store-settings.ts, dto/settings-schemas.dto.ts}`, token de buzón (columna `stores.crm_reply_token` o tabla `crm_email_mailboxes`, migración aditiva `20270304090200_crm_email_reply_mailbox`), `Reply-To` condicionado en la captura · Specs: `crm-email-reply-receiver.service.spec.ts` (casa por `In-Reply-To`, por dirección, token de otra tienda no cruza, crea inbound y reabre), `document-email-sqs-consumer.service.spec.ts` (prefijo `bandeja-` enruta; el resto igual), `email.service.spec.ts` (ajuste apagado → `Reply-To` idéntico a hoy) · Cerrado: specs verdes; sin cambio de envío con el ajuste apagado (diferencial).
- [x] **P7 · API de lista, filtros, exportación y ficha** · S10 · Skills: `vendix-backend`, `vendix-validation`, `vendix-report-xlsx`, `vendix-date-timezone`, `vendix-permissions` · Archivos: `CONV/crm-emails.controller.ts` (list, stats, export), `CONV/crm-emails.service.ts`, `CONV/dto/crm-emails.dto.ts`, `CONV/dto/crm-conversations.dto.ts`, `CONV/crm-conversations.service.ts` (filtros, `toMessage`), `BE/domains/store/customers/history/customer-history.service.ts`, `BE/domains/store/customers/crm/profile/customer-crm.controller.ts` · Specs: `crm-emails.service.spec.ts` (filtros combinados, `failed_or_bounced`, fechas en TZ, visibilidad sin `assign`, paginación, export con tope), `crm-emails.dto.spec.ts`, `crm-conversations.service.spec.ts` (filtros nuevos; los existentes sin cambio) · Cerrado: specs verdes; curl con usuario seed cuando haya entorno.
- [x] **P8 · UI Bandeja (tarjeta, detalle, vista previa, filtros)** · S11 · Skills: `vendix-frontend`, `vendix-zoneless-signals`, `vendix-frontend-icons`, `vendix-frontend-modal`, `vendix-ui-ux`, `vendix-smart-search`, `vendix-date-timezone` · Archivos: `INBOX/crm-inbox.interface.ts`, `INBOX/crm-inbox.service.ts`, `INBOX/crm-inbox.utils.ts`, `INBOX/components/{conversation-thread.component.ts, conversation-list.component.ts}`, nuevos `INBOX/components/{email-message-card.component.ts, email-detail-modal.component.ts, email-preview-frame.component.ts}` · Verificación: tsc frontend con cerrojo; `grep` de emojis y de `innerHTML` en los archivos tocados (0); iframe con `sandbox=""` · Cerrado: compila; revisión de estados y celular por lectura de plantillas.
- [x] **P9 · Vista «Correos enviados» y Excel** · S11 · Skills: `vendix-frontend-standard-module`, `vendix-frontend-data-display`, `vendix-frontend-stats-cards`, `vendix-frontend-routing`, `vendix-zoneless-signals` · Archivos: `FE/private/modules/store/customers/crm/sent-emails/{sent-emails.component.ts, sent-emails.service.ts}`, `FE/routes/private/store_admin.routes.ts`, pestañas en `INBOX/inbox.component.ts` · Verificación: tsc frontend, grep de emojis · Cerrado: compila; lista, filtros, exportación cableados.
- [x] **P10 · Ficha del cliente** · S1.8, S11 · Skills: `vendix-frontend`, `vendix-zoneless-signals` · Archivos: `FE/private/modules/store/customers/crm/profile/customer-crm-panel.component.ts`, `FE/private/modules/store/customers/crm/shared/crm.service.ts` · Verificación: tsc frontend · Cerrado: sección con enlaces a Bandeja y vista plana.
- [x] **P11 · Pruebas finales y verificación** · todas · Verificador independiente: re-corre uno a uno los specs de P1-P7, repite los grep de S3 contra la lista de auditoría, probe diferencial de `EmailService` (base vs rama, mismos argumentos al proveedor), revisa la matriz y los criterios; recorrido humano en el vhost cuando Playwright esté disponible · Cerrado: veredicto por criterio; `IMPL-DONE`.

### Matriz de trazabilidad

| Requisito | Fase | Spec / prueba que lo demuestra |
|---|---|---|
| S1.1 todo correo a cliente se registra | P2, P3 | `email-send-sites.audit.spec.ts`; `outbound-email-recorder.service.spec.ts`; specs de emisores |
| S1.2 asunto, fecha, origen con nombre, plantilla, estado, motivo | P2, P4, P7, P8 | `outbound-email-recorder.service.spec.ts` (campos), `delivery-reason.spec.ts`, `crm-emails.service.spec.ts` (detalle), tsc + card |
| S1.3 vista previa, adjuntos, reenviar | P2, P5, P8 | `crm-emails.service.spec.ts` (preview, url firmada, resend), modal con iframe sandbox |
| S1.4 insignia «Automático» | P2, P8 | `is_automatic` en recorder spec; card con `bot` |
| S1.5 respuesta en la misma conversación | P6 | `crm-email-reply-receiver.service.spec.ts`, `document-email-sqs-consumer.service.spec.ts` |
| S1.6 filtros nuevos | P7, P8 | `crm-conversations.service.spec.ts`, `crm-emails.dto.spec.ts`; UI filtros |
| S1.7 vista plana + Excel | P7, P9 | `crm-emails.service.spec.ts` (list/export) |
| S1.8 ficha del cliente | P7, P10 | `crm-emails.service.spec.ts` (`customer_id`), panel |
| S1.9 contactos sin cliente y vinculación | P2, P6 (P3 listener) | recorder spec (por dirección), `outbound-email-customer-link.listener.spec.ts` |
| S1.10 internos y Vendix→tienda excluidos | P3 | `email-send-sites.audit.spec.ts` (lista E), recorder sin `store_id` no escribe |
| S1.11 registro no cambia el envío | P2, P6, P11 | `email.service.spec.ts` (fallos simulados, diferencial), Reply-To idéntico con ajuste apagado |
| S1.12 retención y enlaces temporales | P5 | `crm-emails.service.spec.ts` (URL firmada 300 s, pertenencia) |
| AC compra en línea → confirmación como Notificación con estado | P3, P8 | spec de `email-template.sender`/trigger con `origin_key=order_created`; paso 2-4 de la User story |
| AC factura con PDF y reenviable | P2, P3, P5 | `invoice-delivery.service.spec.ts` (contexto con ref), recorder (adjunto a S3), `crm-emails.service.spec.ts` (resend con adjuntos) |
| AC directo y campaña con origen correcto | P3 | `ses-email.provider` spec (`crm_message_id` + origen), recorder enlaza |
| AC rebotado = fallido con motivo; filtro lo encuentra | P4, P7 | `outbound-email-status.service.spec.ts`, `crm-emails.service.spec.ts` (`failed_or_bounced`) |
| AC «Correos enviados» lista, filtra, exporta | P7, P9 | `crm-emails.service.spec.ts`; tsc |
| AC internos y suscripción no aparecen | P3 | auditoría + spec de `notification-email.service`/`email-notifications.processor` sin contexto |
| AC si el registro falla, el envío no se interrumpe | P2 | `email.service.spec.ts` |
| AC iconos, sin emojis, estados, celular | P8, P9, P10, P11 | grep de emojis, revisión de plantillas, recorrido UI |

### Riesgos

- **Capa común a todas las tiendas:** un error en `EmailService` rompería todos los correos. Mitigación: cambio aditivo, captura sin `await` y en `try/catch`, diferencial en spec, verificador independiente.
- **QUI-1196** (`Vendix-notif-modulo`) toca `notifications-events.listener.ts`, `template-dispatch.service.ts` (crea `customer-flow-sender.service.ts`) y los emisores C1-C29: choque de archivos en P3. Mitigación: el contexto implícito (S4.2) permite que su `CustomerFlowSender` registre envolviendo con `OutboundEmailContext.run`; nuestras ediciones en esos archivos son de una línea (`outbound_log`). Ambos tocan `schema.prisma`, `assert-schema-columns.js`, `store-prisma.service.ts`, `global-prisma.service.ts` (añadidos en zonas distintas). Anotado en COORDINACION.
- **QUI-1199** (plantillas unificadas) probablemente toca `email-template.sender.ts`, `email-template-variables.ts` y la biblioteca de plantillas: choque en P3 (fila 8).
- **QUI-1197** (pagos y validación por correo) puede añadir correos nuevos a clientes: deben pasar `outbound_log`; la auditoría de sitios de P3 lo detecta al rebasar.
- **Cliente Prisma compartido** (`node_modules` symlink al repo principal): `prisma generate` en este worktree reescribe el cliente del repo principal y de los demás worktrees. Mitigación: generar solo dentro del cerrojo junto con el `tsc`, cambios aditivos.
- **Volumen de almacenamiento:** S5.3 (≈ 8 KB por correo en S3, ≈ 0,15 USD/mes por millón). Riesgo de tiendas con campañas masivas: el HTML de campaña se guarda una vez por destinatario (personalizado); aceptable por costo; regla de ciclo de vida opcional.
- **Inundación de la Bandeja:** miles de conversaciones nuevas de automáticos. Mitigación: creadas cerradas, sin no leídos ni asignación.
- **Eventos sin configurar en AWS:** sin el paso de despliegue, nada pasa de «Enviado»; documentado.
- **Correlación SES:** depende de parsear `info.response`; si falla, respaldo por `Message-ID` (`commonHeaders.messageId`).
- **Datos personales:** contenido protegido no se guarda; logs enmascarados.

### Decisiones tomadas

- D1 (P0) Reutilizar `crm_conversations`/`crm_messages` con columnas nulas + `crm_message_events` + `crm_message_attachments`; enum nuevo `crm_message_origin_enum` y valor `bounced`. Sin backfill.
- D2 (P0) Captura en `EmailService` con `outbound_log` explícito y contexto implícito por `AsyncLocalStorage`; sin contexto de tienda = excluido. Auditoría por spec de todos los sitios de envío.
- D3 (P0) Registro después del envío y sin `await`; el envío es idéntico al actual (sin cabeceras nuevas, sin cambio de HTML ni de `Reply-To`).
- D4 (P0) HTML gzip y adjuntos copiados a S3 (tope 10 MB); `body` con resumen de 500 caracteres.
- D5 (P0) Contenido protegido (OTP, PIN, credenciales, enlace de firma, recuperación de contraseña de cliente): se registra el envío, no el contenido; no se reenvía.
- D6 (P0) Sin permisos nuevos: leer = `store:crm_inbox:read` con la visibilidad actual; reenviar = `store:crm_inbox:manage`.
- D7 (P0) Eventos de entrega solo SES por SNS→SQS con consumidor apagado por defecto; configuration set por defecto de la identidad; sin seguimiento de apertura de SES. Abierto solo en campañas.
- D8 (P0) Automáticos crean conversaciones cerradas, sin no leídos ni asignación; nunca reabren.
- D9 (P0) Respuestas a la Bandeja: implementadas pero apagadas por tienda (`crm.email_replies_to_inbox=false`) y por entorno (`EMAIL_RECEPTION_ENABLED`); el `Reply-To` actual no cambia salvo que la tienda lo active.
- D10 (P0) «Correos enviados» es una pestaña de la Bandeja (ruta hija), sin entrada de menú ni `panel_ui` nuevos.
- D11 (P0) Retención igual a la Bandeja (sin purga); ciclo de vida S3 a IA opcional en despliegue.
- D12 (P0) Acción de Flujos `vendix.email.send` a personal activo de la tienda se excluye; a cualquier otra dirección se registra con origen Flujo.
- D13 (P0) PQR se registra solo con `store_id`; sin tienda es un lead de Vendix (excluido).
- D14 (P0) Verificación de correo de cuentas (filas 30, 32, 34, 36) excluida: es de la cuenta Vendix, no de la tienda.
- D15 (P0) Cotización y recordatorio de servicio manual se registran con origen «Mensaje directo» (los dispara un asesor) y `sent_by_user_id`.
- D16 (P1) Los 6 índices nuevos de `crm_messages` van en migraciones `CREATE INDEX CONCURRENTLY` de una sentencia (`20270304090110`-`090160`) y la FK de reenvío se crea `NOT VALID` en `20270304090100` y se valida en `20270304090170` (vendix-prisma-migrations Rule 8): las campañas y la Bandeja escriben `crm_messages` y no deben quedar bloqueadas durante el despliegue. `SET LOCAL lock_timeout = '5s'` en la migración de columnas. Cabecera `DATA IMPACT` en todas (aunque no mutan filas), como en las migraciones previas del CRM.
- D17 (P1) `email_template_id` sin FK: copia del id de la plantilla; si la plantilla se borra el registro conserva `template_key`. Índice `store_id` en las dos tablas hijas (FK hacia `stores`).
- D18 (P1) Los specs que importan servicios de Prisma se corren con `npx jest -c jest.isolated.config.js --runInBand <ruta>` (desde `apps/backend`): `npm run test:path` agota el heap con el typecheck de ts-jest. `tsc` del backend con `NODE_OPTIONS=--max-old-space-size=8192`; su línea base tiene 48 errores ajenos (scripts/roku-demo, test/agentic, `nodemailer` y `@aws-sdk/client-sns` sin resolver en el `node_modules` compartido).
- D19 (P2) Varios destinatarios en un mismo `to`: un mensaje por dirección (cada uno en su conversación); el id de SES (`provider_message_id`, único por proveedor) solo en el primero y el `Message-ID` RFC en todos. P4 casa por id de SES y, si no, por `provider_message_id_alt` + destinatario.
- D20 (P2) `sendWelcomeEmail`/`sendPasswordResetEmail` renderizan dentro del proveedor: `EmailService` vuelve a renderizar después del envío con los mismos datos de plantilla para el registro; el proveedor recibe las opciones sin `outbound_log` (mismo objeto si no lo traen). Recuperar contraseña siempre se registra como contenido protegido.
- D21 (P2) `is_automatic` = origen `notification` o `flow`; `direct`, `campaign` y `resend` los dispara una persona.
- D22 (P2) Columna `provider` de los automáticos: `ses_email` (ses/smtp, igual que el CRM), `resend_email`, `sendgrid_email`, `console_email`.
- D23 (P2) `OutboundEmailRecorderService` es dependencia `@Optional()` de `EmailService` y `S3Service` del recorder también: sin ellos no se registra o el contenido queda `storage_status='failed'`; nunca falla el arranque ni el envío.
- D24 (P2) Adjuntos por encima del tope (10 MB): solo metadatos (`s3_key` nulo) y `storage_status='stored'` si el HTML subió; P5 rechaza el reenvío si algún adjunto no tiene `s3_key`. `delivery-reason.ts` nace en P2 con la tabla de textos completa; P4 añade el mapeo desde eventos de SES.
- D25 (P3) Los enlaces de acceso privados también son contenido protegido (no se guarda el HTML): seguimiento de sesión de servicio (fila 12) y enlace mágico de seguimiento de Flujos (fila 21). Cualquiera con acceso a la Bandeja vería el token; el envío queda registrado igual.
- D26 (P3) Los correos de hotelería (filas 13-15) van sin `business_ref`: la reserva de hotel es `lodging_reservations`, no `bookings`, y un enlace `booking` apuntaría a otro registro. El emisor de plantillas solo enlaza `order` o `booking` reales.
- D27 (P3) `outbound_log: null` en `EmailSendOptions` marca un correo interno: nunca se registra, ni dentro de un contexto implícito. Se usa en copias de Flujos al personal, PQR sin tienda y envíos de mensajería sin fila de la Bandeja. En `TemplateDispatchRequest` el equivalente es `outbound_log: false`.
- D28 (P3) `EmailTemplateSender` deriva el contexto del `source` de la solicitud (`order_event:<e>` → `order_<e>`, `automatic_email:<clave>` → `<clave>`, `product:<id>` → `product_template`, otro → `email_template`), con `email_template_id`, nombre de la plantilla, cliente y referencia; encima aplica el contexto implícito (envoltorio de QUI-1196) y luego `request.outbound_log`; la tienda siempre es la de la solicitud. Por eso `template-dispatch.service.ts` y los triggers no se tocaron. El recordatorio de servicio manual envuelve su despacho de plantilla en `OutboundEmailContext.run` como «Mensaje directo».
- D29 (P3) «Personal activo» para D12: usuarios `active` de la organización de la tienda con algún rol distinto de `customer`/`super_admin`. Si esa consulta falla, la copia no se registra (el envío sigue igual). Aplica a `vendix.email.send` y `vendix.email.send_template`.
- D30 (P3) Claves nuevas de origen: `workflow_email`, `workflow_tracking_link`, `product_template`, `email_template`, `crm_direct`, `crm_campaign`. La mensajería CRM recibe `crm_message_id` y `campaign_name` explícitos en `OutboundMessage` (el procesador ya los conoce). La auditoría clasifica por archivo + miembro con conteo exacto de envíos, lista los envoltorios y cierra con el grep 2 de S3.
- D31 (P3) Entorno: el `node_modules` compartido no trae `nodemailer` ni `@aws-sdk/client-sns`. Los specs tocados que solo necesitan el token de `EmailService` lo simulan con `jest.mock` (patrón ya usado en el repo); el resto se corrió con un `--setupFiles` temporal fuera del árbol que simula esos módulos (no se commitea).
- D32 (P4) `OutboundEmailStatusService` y `SesEmailEventsSqsConsumer` viven en `BE/email/outbound-log/` pero se registran en `MessagingModule`, no en `EmailModule`: necesitan `CrmInboxEventsService` (SSE) y `MessagingModule` ya importa `EmailModule` (importarlo al revés crearía un ciclo).
- D33 (P4) Casamiento del evento: por id de SES (`provider_message_id`) o por `Message-ID` RFC con y sin `<>` (`provider_message_id` de los mensajes del CRM, que guardan el id RFC, y `provider_message_id_alt`), siempre filtrado por `provider='ses_email'` y por destinatario (`crm_conversations.contact_address`): una notificación nunca toca el mensaje de otro destinatario ni de otra tienda.
- D34 (P4) Idempotencia: `provider_event_id = <MessageId de SNS>:<id del mensaje>` (una notificación puede cubrir varios destinatarios). Con entrega SQS sin envoltorio SNS, la clave es un sha256 determinista del evento. Evento y cambio de estado van en una transacción propia del consumidor; un duplicado (P2002) se ignora y se borra de la cola; un error de BD deja el mensaje en SQS para reintento (y su DLQ).
- D35 (P4) Eventos `Send`, `DeliveryDelay`, `Open`, `Click` y de suscripción SNS se ignoran (se borran sin cambio). Rebote transitorio = `bounced` con motivo temporal (SES solo lo publica cuando dejó de reintentar). Un rebote después de «Entregado» queda solo como evento (plan S6.4). `EMAIL_EVENTS_SNS_TOPIC_ARN` es opcional: si se define, se descartan notificaciones de otro tema.
- D36 (P4) `@aws-sdk/client-sqs` está declarado en `apps/backend/package.json` pero falta en el `node_modules` compartido (igual que D31): el spec del consumidor lo simula como módulo virtual y `tsc` suma 2 errores de ese tipo (50 = 48 de línea base + 2 de módulo no resuelto, ninguno de tipos propios).
- D37 (P5) Todo lo del correo vive en `CrmEmailsController` (`store/customers/crm/emails`): el reenvío es `POST /:messageId/resend` (S10), no la ruta bajo `conversations` de S7. Protegido responde `CRM_EMAIL_CONTENT_PROTECTED` (409, mismo texto en vista previa, adjunto y reenvío); contenido o adjunto sin guardar y dirección inválida, `CRM_EMAIL_RESEND_UNAVAILABLE`. Códigos nuevos: `CRM_EMAIL_NOT_FOUND` (404 para lo ajeno, oculto o que no es correo saliente), `CRM_EMAIL_CONTENT_UNAVAILABLE`, `CRM_EMAIL_ATTACHMENT_UNAVAILABLE`, `CRM_EMAIL_RESEND_OPTED_OUT` (409), `CRM_EMAIL_RESEND_RATE_LIMITED` (429), `CRM_EMAIL_RESEND_FAILED` (502; el registro deja el reenvío como fallido).
- D38 (P5) Destinatario del reenvío = `crm_conversations.contact_address` del mensaje (una dirección por mensaje, D19), no `to_address` (puede listar varios destinatarios del envío original). Remitente: nombre de la tienda con el correo de la organización como `Reply-To` (criterio de `EmailTemplateSender`); el `From` sigue siendo el de la plataforma. Sin parte de texto: `body` guarda solo un resumen.
- D39 (P5) Un reenvío de un reenvío se enlaza al correo original (cadena plana) y los límites (60 s, 3 en 24 h) cuentan por ese original; 30 por usuario y tienda por hora. Lua atómico: un intento rechazado no consume cupo; los rechazos por estado (protegido, sin contenido, opt-out) se validan antes y tampoco. El cupo se toma antes de leer S3 y no se devuelve si S3 o el proveedor fallan (conservador contra abuso). Redis caído: memoria del proceso con los mismos límites.
- D40 (P5) Vista previa: se quita el píxel de apertura de campañas (`/public/crm/open`, verlo desde la Bandeja no es una apertura del cliente), `<script>`, iframes/objects/embeds y meta refresh, como defensa adicional al iframe `sandbox`; HTML descomprimido con tope de 5 MB; cabeceras CSP `sandbox`, `nosniff` y `no-store`. El reenvío manda el HTML guardado sin el píxel (su token es del original): un reenvío de campaña no registra aperturas.
- D41 (P5) Marketing para el opt-out del reenvío = origen `campaign`, `campaign_id` o `origin_key='crm_campaign'` (cubre reenvíos de campañas); transaccionales se reenvían aunque el cliente esté dado de baja de marketing. `crm-emails.dto.ts` nace en P7 (lista y filtros): P5 solo recibe ids por ruta (`ParseIntPipe`). La regla de visibilidad de la Bandeja pasó a `CONV/crm-inbox-viewer.ts`, compartida con `CrmConversationsService` sin cambio de comportamiento. P7: `GET /stats` y `GET /export` deben declararse antes de `GET /:messageId`.
- D42 (P6) Buzón por tienda en tabla `crm_email_mailboxes` (token `bandeja-<32 hex>` aleatorio, generado por el servidor, nunca en un ajuste editable: una tienda no puede apuntar al buzón de otra). Se crea la primera vez que una tienda con el ajuste encendido envía un correo registrado. Columna nueva `crm_messages.from_address`: una respuesta que casa por `In-Reply-To`/`References` va a la conversación del correo respondido aunque llegue desde otra dirección, y el mensaje guarda el remitente real para que la tienda lo vea.
- D43 (P6) Reply-To solo en los envíos registrados por `sendEmail`/`sendEmailWithAttachments` (con contexto de tienda; los internos y `outbound_log: null` nunca). `OutboundEmailReplyToService`: sin I/O con `EMAIL_RECEPTION_ENABLED` distinto de `true`; con el entorno encendido consulta ajuste y buzón con caché de 60 s por tienda (15 s tras un error) y espera máxima de 250 ms antes del envío; si tarda o falla, el envío sale con el `from` de hoy y la respuesta tardía llena la caché. El nombre visible no cambia (sin `from` del emisor se usa el nombre de la plataforma). Dominio de recepción solo el aprobado del entorno (mismo criterio que `facturas-` y `flujos-`); un buzón de otro dominio no se usa.
- D44 (P6) Respuesta entrante: tienda por token (desconocido = ignorado, nada se escribe); ids del hilo buscados solo en correos salientes de esa tienda (`provider_message_id` o `provider_message_id_alt`, con y sin `<>`); si no casa, conversación por dirección del remitente, creada abierta y vinculada al cliente de la tienda con ese correo (S8). Mensaje `inbound` con `provider='ses_email_inbound'` e id `<id de SES>:<id del buzón>` (idempotencia por el único existente; un mismo correo dirigido a buzones de dos tiendas queda en cada una), texto hasta 20 000 caracteres, reabre, `unread_count+1`, `last_inbound_at`, `crm_last_contact_at` y SSE. Virus o spam marcado, MIME inválido o remitente inválido: se descarta con log (final); error de BD antes de guardar: se lanza y SQS reintenta. Adjuntos a S3 (`stores/{id}/inbound-email/...`, tope total 10 MB; S3 caído deja metadatos con `s3_key` nulo); la URL firmada de adjunto acepta también correos entrantes con la misma visibilidad; vista previa, detalle y reenvío siguen siendo solo de salientes. Sin parte de texto, el cuerpo es el texto que derive el parser (vacío si no deriva ninguno) y queda el asunto.
- D45 (P6) Cambiar `crm.email_replies_to_inbox` usa el permiso normal de ajustes de la tienda (como el resto de secciones). El interruptor de UI («Las respuestas de tus clientes llegarán a la Bandeja en lugar de tu correo») va en P8 con la configuración del canal de correo. Despliegue: la regla de recepción de SES del dominio debe aceptar `bandeja-*` (igual que `flujos-*`) hacia el mismo bucket/SNS/SQS de recepción.
- D47 (P6) Riesgos aceptados tras el verificador independiente (sin blockers): (a) el remitente no se autentica (SPF/DKIM/DMARC no llegan en los hechos de transporte): quien conozca el buzón `bandeja-` de una tienda puede dejar un mensaje en una conversación de esa misma tienda, nunca de otra; el mensaje muestra su `from_address` real. (b) Respuestas que superan el presupuesto del parser (256 KB de texto+HTML, típico al citar campañas pesadas) se descartan con log como MIME inválido. (c) Un fallo de BD después de guardar el mensaje solo deja log (no se reabre la conversación ni se reintenta, para no duplicar). (d) Los correos solo para `bandeja-` no reciben etiqueta en el bucket crudo, igual que `flujos-`: la regla de ciclo de vida del bucket de recepción no debe depender solo de etiquetas.
- D46 (P6) Entorno: el `node_modules` compartido no trae `mailparser` (además de D31/D36): el spec del receptor lo simula como módulo virtual; los casos nuevos de `thread_message_ids` en `document-email-mime.service.spec.ts` no pueden correr aquí y quedan para CI (la función se probó aparte con los mismos casos).
- D48 (P7) El endpoint de la ficha (`GET store/customers/:customerId/crm/emails`) es `CustomerCrmEmailsController`, en `crm-emails.controller.ts` dentro de `CrmInboxModule`, no en `customer-crm.controller.ts`: evita que `CustomerCrmModule` dependa del módulo de la Bandeja. Pide `store:crm_inbox:read` (son datos de la Bandeja, con su visibilidad), no `store:customers:read`; un cliente que no es de la tienda responde `CRM_CUSTOMER_001` (404).
- D49 (P7) Conteos de `GET /stats` con los mismos filtros de la lista salvo el estado (es lo que desglosan): `total`, `queued` (`queued`+`sending`), `sent` (todo lo que el proveedor aceptó: `sent`+`delivered`+`read`), `delivered` (`delivered`+`read`), `opened` (`read`) y `failed_or_bounced`. El filtro de estado `queued` incluye `sending`.
- D50 (P7) Fechas: `date_from` y `date_to` son días (`YYYY-MM-DD`) de la zona de la tienda (`resolveStoreTimezone` + `resolveLocalDateRange`), cada una opcional e independiente; la zona solo se lee si viene alguna. Rango invertido o día inexistente (`2026-02-30`) → `CRM_EMAIL_INVALID_DATE_RANGE` (400). La exportación con más de 10 000 filas se rechaza (`CRM_EMAIL_EXPORT_TOO_LARGE`, 422) en vez de entregar un archivo truncado; columnas sin HTML ni adjuntos, etiquetas en español, fecha y hora local.
- D51 (P7) Filtros de correo de la Bandeja (`origin`, `message_status`, `date_from`, `date_to`) aplican juntos al mismo correo saliente (`messages.some`); sin ellos la consulta queda idéntica a la anterior. `q` también busca en asunto y destinatario de los correos de la tienda. `toMessage` expone los metadatos de adjuntos (sin `s3_key`) de todo correo, también de las respuestas entrantes, para que P8 los descargue con `attachments/:id/url`, más `subject`, `from_address`, `origin`, `origin_name`, `template_key`, `is_automatic`, `content_protected`, `status_reason`, `has_attachments`, `resent_from_message_id` y `bounced_at`.
- D52 (P7) Timeline del cliente: un mensaje con asunto lo usa como resumen y lleva el campo nuevo opcional `origin`; el título no cambia.
- D53 (P7) Entorno: los specs que importan `MessagingService` se corren con `--setupFiles=<archivo temporal fuera del árbol>` que simula `@aws-sdk/client-sns`, `@aws-sdk/client-sqs`, `nodemailer` y `mailparser` (D31/D36/D46), puesto después de la ruta del spec (jest lo toma como lista).
- D54 (P8) Un mensaje de canal correo se pinta como tarjeta de correo cuando trae metadatos de QUI-1198 (asunto, origen o remitente); los correos anteriores sin metadatos siguen como la burbuja de hoy. La tarjeta muestra «Ver correo» solo en salientes (el detalle, la vista previa y el reenvío son de salientes, D44); las respuestas del cliente muestran remitente y adjuntos descargables.
- D55 (P8) Origen, estado de entrega y fechas solo existen en correos: con cualquiera de ellos el canal queda fijado en «Correo», en la consulta y en lo que muestra el desplegable (aviso «solo correos»). Un rango invertido se ordena en la UI antes de enviarlo.
- D56 (P8) El interruptor de respuestas (D45) vive en «Ajustes de correo» de la cabecera de la Bandeja, visible con `store:settings:update` u owner (el servidor vuelve a validar). Lee y escribe por `StoreSettingsService` (`getSettings({ forceRefresh: true })` y `saveSettingsNow({ crm })`, el mismo patrón de Vexi) para que la caché y el estado de la app queden al día; el guardado de Configuración → General solo envía sus secciones conocidas y no pisa `crm`. Tipo `CrmSettings` en `core/models/store-settings.interface.ts`.
- D57 (P8) Descarga de adjuntos: la URL firmada (300 s, `Content-Disposition: attachment`) se sigue con un enlace `rel="noopener"`, sin `window.open`. «Reenviar» solo se ofrece con `store:crm_inbox:manage` u owner y `can_resend`; el motivo de bloqueo se explica en texto llano (protegido ya se explica en la vista previa). Tras reenviar se cierra el detalle y se refresca el hilo.
- D58 (P8) Verificación del frontend: `tsc --noEmit` no valida plantillas y `ngc` se detiene antes de validarlas si hay errores TS (los 3 de línea base por `grapesjs` ausente en el `node_modules` compartido). Se corrió `ngc -p` con un tsconfig temporal fuera del árbol que extiende `tsconfig.buildcheck.json`, simula `grapesjs`/`grapesjs-mjml` y fija `typeRoots`: exit 0, con control negativo (un error deliberado en la tarjeta sí se detecta). El spec de utilidades corre con jest (config temporal fuera del árbol) en zona local y UTC, y se añadió a la lista `--include` de Karma en CI, donde no estaba.
- D59 (P9) Sin `sent-emails.service.ts` aparte: la lista, los conteos y el Excel se añaden al `CrmEmailsService` de la Bandeja (mismo recurso `/crm/emails`), para no duplicar el cliente HTTP. El nombre del archivo sale de `Content-Disposition` (expuesto por CORS) con respaldo `correos-enviados.xlsx`; un error de la descarga (p. ej. `CRM_EMAIL_EXPORT_TOO_LARGE`) se lee del Blob con `parseApiErrorAsync`.
- D60 (P9) Pestañas «Conversaciones» y «Correos enviados» en la cabecera (`StickyHeaderTab`, como Reseñas), con rutas absolutas `INBOX_ROUTE`/`SENT_EMAILS_ROUTE`; la ruta `inbox/emails` es hermana de `inbox` (misma guarda del padre). La altura de los paneles de la Bandeja sube de 12 a 14 rem para la fila de pestañas. «Ver conversación» abre `inbox?c=<id>` (el parámetro que ya lee la Bandeja), no `?conversation=`.
- D61 (P9) Conteos: «Enviados» es todo lo aceptado por el proveedor (`sent`, D49); solo «Fallidos o rebotados» y «Abiertos» son tarjetas clicables porque su filtro coincide exactamente con el conteo. La vista acepta `?customer=<id>` (entero positivo) para el «Ver todos» de la ficha (P10), con chip para quitarlo. «Exportar a Excel» se deshabilita sin resultados.
- D62 (P9) Verificación: spec de utilidades con jest (config temporal fuera del árbol) en `America/Bogota` y UTC, 30/30; `ngc -p` con el tsconfig temporal de D58: exit 0, y control negativo (`totalX()` en la plantilla nueva) detectado con exit 1; `zoneless-audit.sh` sin hallazgos en los archivos tocados.
- D63 (P10) La sección «Correos recibidos» de la ficha va entre «Seguimientos» y «Segmentos», con los últimos 5 correos (`GET store/customers/:id/crm/emails?limit=5`, nuevo `CrmService.customerEmails`) y solo con `store:crm_inbox:read` u owner (mismo permiso que el endpoint, D48); sin él no se pinta ni se pide nada. Cada correo enlaza a `inbox?c=<conversation_id>` (D60) y «Ver todos (N) en Correos enviados» a `inbox/emails?customer=<id>` (D61), solo si hay correos. Fallidos y rebotados muestran el motivo en rojo. Error con reintento propio; el resto del panel no depende de este bloque.
- D64 (P10) Verificación: `crm-inbox.utils.spec.ts` con jest (config temporal fuera del árbol) en `America/Bogota` y UTC, 32/32; `ngc -p` con tsconfig temporal que extiende `tsconfig.buildcheck.json` (simula `grapesjs`, fija `typeRoots`): exit 0, y control negativo (`emailsTotalX()` en la plantilla nueva) exit 1; el spec del panel (4 casos nuevos: lista y enlaces, vacío, error con reintento, sin permiso) compila con `tsc` y corre en Karma de CI (ya está en su `--include`); localmente no se corre por la regla de no usar `ng test`. Las pruebas existentes del panel se agrupan en `describe('Tablero: nueva oportunidad')` dentro de `describe('CustomerCrmPanelComponent')`.
- D65 (P11) Reenvío: el contenido (HTML y adjuntos en S3) se lee antes de tomar cupo del limitador; si falta en S3 responde `CRM_EMAIL_RESEND_UNAVAILABLE` sin gastar un reenvío del asesor (advertencia del verificador de P11, corregida en `39528309a`). El orden del resto no cambia: pertenencia, protegido, opt-out, contenido, cupo, envío.
- D66 (P11) Verificación final sin entorno levantado: specs backend de P1-P7 re-corridos uno a uno con `jest.isolated.config.js` (los que importan `nodemailer`, `@aws-sdk/client-sns`, `@aws-sdk/client-sqs` con módulos simulados en una config temporal fuera del árbol, porque faltan en el `node_modules` compartido); `tsc` backend completo con el cliente Prisma generado fuera del árbol: solo 7 TS2307 de esos módulos ausentes, ningún error de tipos; probe diferencial base vs rama de `EmailService` (8/8: mismos argumentos al proveedor sin contexto, con registro que lanza, rechaza, cuelga o funciona, y con fallo del Reply-To). Pendiente de entorno: recorrido en el vhost y revisión en celular (Playwright no disponible), `curl` con usuario seed, `document-email-mime.service.spec.ts` (sin `mailparser`) y Karma del panel en CI.

- D67 (r1 H5, reemplaza la espera de 250 ms de D43) El Reply-To de la bandeja nunca se espera: `OutboundEmailReplyToService.resolve` es síncrono y solo lee la caché; si falta o venció, lanza una búsqueda en segundo plano (una por tienda) y el correo sale con el `from` de hoy (caché fría, una vez por proceso y tienda) o con el valor anterior mientras se refresca. Coste aceptado: el primer correo de una tienda tras arrancar el proceso lleva el Reply-To de siempre y, tras apagar el ajuste, un correo más puede salir con el buzón (hasta que termina el refresco). Spec: el proveedor se llama en el mismo tick aunque la base no responda.
- D68 (r1 H8) «Automático» = origen `notification`/`flow` y sin `sent_by_user_id`. La factura solo lleva `sent_by_user_id` cuando la envía el asesor con «Enviar factura» (`deliver(id, dto, { sent_by_staff: true })` desde el controlador); el envío tras emitirla (listener, flujos, API) sigue siendo automático aunque corra dentro de la petición de quien emitió.
- D69 (r1 H2) Mensajes directos y campañas guardan en `provider_message_id` el id de SES (`providerMessageId`) y la captura deja el Message-ID RFC en `provider_message_id_alt`; los eventos casan primero por `mail.messageId`. Proveedores sin id propio siguen con el Message-ID RFC.
- D70 (r1 H1) Un evento de SES sin fila que lo case y con menos de 2 minutos (`EARLY_EVENT_RETRY_WINDOW_MS`) se deja en la cola (SQS lo reentrega tras 60 s); si es más viejo, se descarta como antes. Los eventos de correos que nunca se registran (personal) también se reintentan esos 2 minutos: coste aceptado, sin log de advertencia (debug).
- D71 (r1 H3) Hilo de respuestas: un `In-Reply-To`/`References` `<id@…amazonses.com>` también busca su parte local en `provider_message_id`, siempre dentro de la tienda del buzón.
- D72 (r1 H4) Etiqueta del aviso fijo (`emailNoticeLabel`, backend, una sola tabla) según `origin_key`; la API la expone como `notice_label` (lista, detalle e hilo) y la UI y el Excel muestran «Aviso: …» cuando no hay `template_key`.
- D73 (r1 H6) Capturas: máximo 8 en vuelo y 200 en espera; pasado eso, se descarta con log de error. El límite de 10 s empieza al obtener el turno. El envío nunca espera ni se entera.
- D74 (r1 H9) La búsqueda de la lista solo mira asunto y destinatario de los correos con canal correo o sin canal y texto de 3 o más caracteres.
- D75 (r1 H10) Un `Delivery` posterior a un rebote temporal (`bounce_mailbox_full`, `bounce_too_large`, `bounce_content_rejected`, `bounce_temporary`) pasa el correo a «Entregado» y limpia el motivo; un rebote permanente sigue siendo terminal.
- D76 (r1 H11) Un reenvío que el proveedor rechaza devuelve el cupo del asesor (`CrmEmailResendLimiter.release`, atómico en Redis y también en memoria; nunca lanza).
- D77 (r1 H13, decisión explícita) Las conversaciones de correos automáticos nacen cerradas y sin asignar, como las de campañas; quien no tiene `store:crm_inbox:assign` (vendedor) solo ve las asignadas a él, así que no ve esos correos ni en la Bandeja ni en la ficha del cliente. Se mantiene: es la visibilidad vigente de la Bandeja y no se amplía el acceso de nadie sin decisión de producto.
- D78 (r2 H1) Respuestas entrantes: se descartan con DMARC FAIL o sin SPF ni DKIM en PASS (los veredictos vienen del recibo de SES, solo para la ruta `bandeja-`). El resto se guarda con `crm_messages.sender_verified`: true solo con DMARC y spam en PASS y remitente igual al `contact_address` de la conversación; si no, la tarjeta dice «Remitente no verificado». Se conserva el mensaje (no se descarta) para no perder respuestas legítimas de dominios sin DMARC.
- D79 (r2 H2) Los flujos registran sus copias con `customer_id: null`: el registro enlaza cada copia con el cliente de su propia dirección. La plantilla se sigue llenando con el cliente del nodo.
- D80 (r2 H3) Los flujos no leen nada para la Bandeja antes del envío: el nombre del flujo (`resolve_origin_name`) y la exclusión del personal (`exclude_recipient`) los ejecuta el registro después del envío. Consecuencia aceptada: con el ajuste opt-in de respuestas encendido, una copia de flujo al personal también sale con el remitente del buzón (antes no, porque el contexto era nulo); el registro la sigue excluyendo.
- D81 (r2 H6) Búsqueda del cliente por correo con igualdad exacta sobre la dirección normalizada (los correos de `users` se guardan en minúsculas) y nuevo índice `users_email_idx`. Elimina además los comodines `_`/`%` del ILIKE anterior.
- D82 (r2 H4) Una captura que pasa los 10 s se da por fallida, pero conserva su cupo hasta que su consulta termina, con un tope duro de 60 s.
- D83 (r2 H8) La copia del envío solo retiene los bytes de los adjuntos que se van a guardar (hasta 10 MB y sin contenido protegido).
- D84 (r2 H11) La vista previa bloquea por CSP las imágenes, CSS y fuentes remotas hasta que el asesor pulsa «Mostrar imágenes»; las imágenes en línea firmadas siempre cargan.
- D85 (r3 H1, H4, H10) Regla única de personal: `staffRecipientExcluder` (`BE/email/outbound-log/outbound-email-staff.ts`) para flujos, facturas y firmas. Es personal la dirección de un usuario de la organización con un rol que no sea `customer` ni `super_admin`, en cualquier estado (un empleado suspendido no pasa a ser cliente). Las firmas, que no conocen la organización, la resuelven por la tienda.
- D86 (r3 H1) La factura lleva el `customer_id` de la factura solo si va a una dirección del cliente (la de su cuenta o la `customer_email` de la factura, normalizadas). A otra dirección va con `customer_id: null` (el registro la resuelve por la dirección) y al personal no se registra.
- D87 (r3 H2, H8) `deliver(id, dto, { outbound_origin })` deja que quien llama fije el origen: el nodo de factura del flujo pasa «Flujo» con su nombre (`flowOutboundLog`, compartido con el nodo de correo); «Enviar factura» (`sent_by_staff`) es «Mensaje directo», como la cotización y el recordatorio manual; la entrega tras emitir y la API v1 (una integración de la tienda) siguen como «Notificación». La auditoría de envíos clasifica a cada llamador con su origen.
- D88 (r3 H3) Las capturas en espera retienen como máximo 64 MB de adjuntos entre todas (`MAX_QUEUED_ATTACHMENT_BYTES`); la que pasaría el tope espera solo con los metadatos (la Bandeja lista el adjunto sin descarga). El envío nunca cambia.
- D89 (r3 H9) «Abierto» sigue saliendo solo del píxel de campañas (S6.5, D7): el seguimiento de apertura de SES reescribe el HTML que recibe el cliente. El filtro dice «Abiertos (campañas)» y la tarjeta «Solo campañas».
- D90 (r3 H6) No se marca el correo registrado con una cabecera ni etiqueta SES: cambiaría el mensaje que sale (regla de oro) y el contrato de los cinco proveedores (`sendEmail`/`sendEmailWithAttachments` reciben hoy los mismos argumentos con o sin registro, probado por el diferencial de D66). Coste aceptado y medido: solo con `EMAIL_EVENTS_ENABLED=true`, cada evento sin fila de menos de 2 minutos vuelve 2-3 veces con 1-2 consultas indexadas (`provider_message_id`); `maxReceiveCount` >= 4 (checklist paso 3).
- D91 (r3 H11) `crm_messages.subject` pasa a `VARCHAR(998)` (largo de una línea de cabecera, RFC 5322) y el registro guarda el asunto completo: «Reenviar» manda el mismo asunto.
- D92 (r3 H12) El reenvío trata como posible marketing a los correos de flujo (`origin: flow` u `origin_key: workflow_email`, también sus reenvíos): un cliente dado de baja no lo vuelve a recibir. Los transaccionales siguen reenviándose.
- D93 (r4 H1) «Reenviar» se bloquea si la dirección de la conversación rebotó en firme (sin entrega posterior a la misma dirección) o si el cliente marcó como no deseado cualquier correo de esa conversación. Los rebotes firmes y las quejas dañan la reputación de la cuenta SES que comparten todas las tiendas. El detalle lo explica (`resend_blocked_reason`: `bounced_permanent` o `complained`). Los rebotes temporales no bloquean.
- D94 (r4 H2) Solo el `outbound_log` explícito registra un envío: `EmailService` ya no lee `OutboundEmailContext`. El contexto implícito queda como opción que lee solo `buildTemplateOutboundLog` (fijado por la auditoría). Así un aviso interno enviado dentro de un `run` nunca cae en la conversación de un cliente.
- D95 (r4 H3) El reenvío de una credencial de membresía y la reemisión del enlace de seguimiento de un flujo, hechos por una persona, quedan como «Mensaje directo» con su remitente. La credencial al crearla y el enlace al enviar la solicitud siguen como automáticos.
- D96 (r4 H5) Una clave técnica de plantilla (`snake_case`) se muestra con el nombre del aviso cuando existe; el nombre que la tienda dio a su plantilla se muestra tal cual. Tarjeta y detalle usan la misma regla.
- D97 (r4 H6) La política CSP de la vista previa va al inicio del documento (tras el doctype), no tras el primer `<head>`: un `<head>` en un comentario ya no la anula.
- D98 (r4 H7, H9) Si los conteos fallan, las tarjetas muestran «—» con «No se pudo cargar» y un aviso con «Reintentar». Las tarjetas clicables responden a Enter y Espacio. El filtro por cliente lee el nombre del cliente si la lista está vacía. Los colores de estado usan tokens del tema.
- D99 (r4 H10) Las filas de campaña guardan la plantilla de la biblioteca (`email_template_id`, `template_key`) al crearse y la captura ya no las sobrescribe con null. La bienvenida y la recuperación de contraseña no llevan el Reply-To del buzón: los proveedores las arman con su remitente propio, una respuesta a esos correos no es una conversación y añadirlo cambiaría el contrato de los cinco proveedores. Siguen registrándose. El reintento de eventos SES sin fila queda como D90.

## Log

- L1 (2026-12-08) Pedido original: «Fase P0: inventario y plan ODD de QUI-1198 (Bandeja con todos los correos enviados a clientes) … Escribir y commitear `odd/tasks/bandeja-correos-enviados.md` (formato ODD del repo, skill `how-to-plan`), sin código de producto todavía. Debe permitir que las fases siguientes lo implementen sin redescubrir nada.» Ticket fuente: `TICKET.md` del encargo.
- L2 (2026-12-08) P0: inventario con 2 exploradores read-only (envíos de correo; Bandeja y mensajería) + verificación propia: grep reproducible de S3 (96 líneas, 63 envíos reales), lectura de `crm_*` en `schema.prisma`, `email.service.ts:209-272`, `ses.provider.ts:34-96`, `crm-outbound.processor.ts:105-160`, payload de `customer.created`, registro de iconos y plan de QUI-1196 (S3.3, S4-S6).
- L3 (2026-12-08) Decisiones D1-D15 tomadas (conservadoras: nada cambia en el envío ni en tiendas existentes). Siguiente: P1.
- L4 (2026-12-08) P1 hecha: esquema (`bounced`, `crm_message_origin_enum`, 16 columnas en `crm_messages`, `crm_message_events`, `crm_message_attachments`), 9 migraciones aditivas e idempotentes (`20270304090000`-`090170`), scopes de tienda y global, `assert-schema-columns.js`. Verificación: `prisma validate` limpio, `migration-lock-audit.mjs` OK (9 archivos), specs `src/prisma/crm-outbound-email.migrations.spec.ts` (34) y `src/prisma/services/store-prisma.crm-inbox.spec.ts` (14) verdes, `tsc` backend sin errores nuevos. Sin dry-run contra Postgres (no hay base local levantada en esta corrida). Siguiente: P2.
- L5 (2026-12-08) P2 hecha (`e5a8fad70`): `outbound_log` opcional en `sendEmail`/`sendEmailWithAttachments` y en las opciones de bienvenida y recuperación, contexto implícito `OutboundEmailContext`, `OutboundEmailRecorderService` (conversación cerrada, cliente de la tienda por correo, enlace CRM sin duplicar, HTML gzip y adjuntos en S3, contenido protegido, tope de 10 s), `providerMessageId` de SES. Specs uno a uno con el cerrojo: `src/email/providers/ses.provider.spec.ts` (5), `src/email/email.service.spec.ts` (21), `src/email/outbound-log/outbound-email-recorder.service.spec.ts` (22) verdes; `tsc` backend 48 errores = línea base; `prisma-singleton:audit` OK. `nodemailer` falta en el `node_modules` compartido: los specs lo simulan como módulo virtual. Pendiente para P11: verificador independiente de la capa común (alto riesgo). Siguiente: P3.
- L6 (2026-12-08) P3 hecha: contexto `outbound_log` en los 28 emisores R (filas 1-28; 5 protegidos más los enlaces de D25), punto central en `EmailTemplateSender`, Flujos con exclusión del personal, mensajería CRM enlazada por `crm_message_id`, PQR solo con tienda, `outbound_log: null` para internos, listener `customer.created` que vincula conversaciones por dirección, auditoría `email-send-sites.audit.spec.ts` (63 envíos clasificados, cierre del grep 2). Specs uno a uno con el cerrojo, todos verdes (lista en ESTADO). `tsc` backend 48 errores = línea base; `prisma-singleton:audit` OK. Siguiente: P4.
- L7 (2026-12-08) P4 hecha (`8da71a533`): mapeo de rebotes SES a motivos (`sesBounceReason`), `OutboundEmailStatusService` (transiciones hacia adelante, evento por notificación y mensaje, SSE), `SesEmailEventsSqsConsumer` (SNS o crudo, apagado por defecto, solo `worker|all`), variables en `.env.example`. Specs uno a uno con el cerrojo: `src/email/outbound-log/delivery-reason.spec.ts` (14), `src/email/outbound-log/outbound-email-status.service.spec.ts` (11), `src/email/outbound-log/ses-email-events-sqs-consumer.service.spec.ts` (20), `src/email/outbound-log/email-send-sites.audit.spec.ts` (8) verdes; `tsc` backend 50 (48 base + 2 de `@aws-sdk/client-sqs` no instalado, D36); `prisma-singleton:audit` OK. Paso de despliegue AWS (S6.2): Configuration Set `vendix-outbound-events` con destino SNS para `Delivery, Bounce, Complaint, Reject, RenderingFailure` (sin Open/Click), fijado como configuration set por defecto de la identidad remitente; tema SNS suscrito a la cola SQS `vendix-email-events` (con DLQ, maxReceiveCount 5); permiso `sqs:ReceiveMessage` y `sqs:DeleteMessage` al rol del worker; variables `EMAIL_EVENTS_ENABLED=true`, `EMAIL_EVENTS_SQS_QUEUE_URL`, opcionales `EMAIL_EVENTS_AWS_REGION` y `EMAIL_EVENTS_SNS_TOPIC_ARN`. Siguiente: P5.
- L8 (2026-12-08) P5 hecha (`6633879e9`, corrección `6e25b9b06`): `CrmEmailsController`/`CrmEmailsService` (detalle con historial y adjuntos, vista previa, URL firmada de adjunto, reenvío), `CrmEmailResendLimiter`, `crm-inbox-viewer.ts`, códigos `CRM_EMAIL_*`, auditoría de envíos con el nuevo emisor `resend`. Verificador independiente: sin blockers de multi-tenant ni permisos; un blocker (la vista previa de campañas cargaba el píxel de apertura) corregido en `6e25b9b06` (D40). Specs uno a uno con el cerrojo: `crm-emails.service.spec.ts` (37), `crm-email-resend-limiter.spec.ts` (9), `crm-emails.controller.spec.ts` (6), `email-send-sites.audit.spec.ts` (8), `crm-conversations.service.spec.ts` (43) y `crm-conversations.controller.spec.ts` (12) verdes (los dos últimos con un `--setupFiles` temporal fuera del árbol que simula `@aws-sdk/client-sns`, D31); `tsc` backend 49 (todos de línea base, ninguno de archivos tocados); `prisma-singleton:audit` OK. Siguiente: P6.
- L9 (2026-12-08) P6 hecha (`afec6ac39`, corrección del verificador en el commit siguiente): ajuste `crm.email_replies_to_inbox` (apagado), `OutboundEmailReplyToService` (Reply-To al buzón `bandeja-` solo con ajuste y entorno encendidos; sin I/O con el entorno apagado; 250 ms máximo), migración `20270304090200_crm_email_reply_mailbox` (`crm_email_mailboxes`, `crm_messages.from_address`), ruta `bandeja-` en el consumidor de recepción, `CrmEmailReplyReceiverService`, `thread_message_ids` en el parser MIME, URL firmada de adjuntos de respuestas. S8 ya cubierto por P2/P3 (agrupación por dirección y listener `customer.created`); P6 añade la conversación por dirección para remitentes nuevos. Verificador independiente: sin blockers; advisory de idempotencia entre tiendas corregido (id `<SES>:<buzón>`), resto aceptado en D47. Specs uno a uno con el cerrojo: `outbound-email-reply-to.service.spec.ts` (14), `email.service.spec.ts` (28), `crm-email-reply-receiver.service.spec.ts` (17), `document-email-sqs-consumer.service.spec.ts` (51, con `--setupFiles` temporal fuera del árbol que simula `@aws-sdk/client-sqs` y `mailparser`), `crm-emails.service.spec.ts` (39), `crm-outbound-email.migrations.spec.ts` (38), `outbound-email-recorder.service.spec.ts` (22), `email-send-sites.audit.spec.ts` (8), `default-store-settings.spec.ts` (6), `settings.service.spec.ts` (49 de 52: los 3 que fallan son de `vex` por `floating_avatar` en sus valores por defecto, código que este cambio no toca); `document-email-mime.service.spec.ts` no corre aquí (D46). `tsc` backend 49 = línea base; `prisma-singleton:audit` y `migration-lock-audit` OK. Despliegue: regla de recepción SES para `bandeja-*` (D45). Siguiente: P7.
- L10 (2026-12-08) P7 hecha (`206082aae`): `GET store/customers/crm/emails` (lista, `stats`, `export`), `GET store/customers/:customerId/crm/emails`, filtros de correo en la lista de conversaciones, datos de correo en `toMessage`, asunto y origen en el timeline. Specs uno a uno con el cerrojo: `crm-emails.service.spec.ts` (50), `crm-emails.controller.spec.ts` (13), `dto/crm-emails.dto.spec.ts` (18), `crm-conversations.service.spec.ts` (50), `crm-conversations.controller.spec.ts` (12), `customer-history.crm-timeline.spec.ts` (8) verdes; `tsc` backend 49 = línea base; `prisma-singleton:audit` OK. Sin curl: no hay entorno levantado en esta corrida. Siguiente: P8.
- L11 (2026-12-08) P10 hecha (`dd696b03a`): sección «Correos recibidos» en la ficha del cliente (D63, D64). Siguiente: P11.
- L12 (2026-12-08) P11 hecha: verificador independiente sin blockers (veredicto CUMPLE en S1.1-S1.12 y en la matriz; UI en celular y recorrido en el vhost no verificables sin entorno); los 4 grep de S3 repetidos: 98 líneas en el grep 1 (96 base + 2 del reenvío, clasificado R), ningún envío a cliente sin contexto ni interno registrado; corrección menor del reenvío (D65). Feature cerrada.
- L13 (2026-12-08) Corrección de la revisión ciega r1 (91/100): H1-H6 y H8-H12 corregidos con spec (D67-D76), H7 como checklist de despliegue en S6.2, H13 como decisión D77. Reporte en `FIX-r1.md` del encargo.
- L14 (2026-12-08) Corrección de la revisión ciega r2 (88/100): H1-H4, H6-H8, H10 y H11 corregidos con spec (D78-D84); H9 confirmado como cuenta Vendix y fijado en el audit; H5 como pasos 7-9 del checklist de S6.2. Reporte en `FIX-r2.md` del encargo.
- L15 (2026-12-08) Corrección de la revisión ciega r3 (86/100): H1-H5, H8-H12 corregidos con spec (D85-D92); H6 como decisión D90; H7 ya en el checklist de S6.2 (paso 10 nuevo). Reporte en `FIX-r3.md` del encargo.
- L16 (2026-12-08) Corrección de la revisión ciega r4 (90/100): H1-H10 corregidos con spec (D93-D99); la parte de H10 sobre Reply-To de bienvenida y recuperación queda como decisión (D99) y el reintento de eventos SES sigue en D90. Reporte en `FIX-r4.md` del encargo.
