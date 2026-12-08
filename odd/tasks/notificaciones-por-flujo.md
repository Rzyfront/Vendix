# Notificaciones por flujo: administrativas y a clientes (QUI-1196)

Objetivo: convertir Configuración general → Notificaciones en un módulo por flujo (administrativos y a clientes) con campana, sonido, correo con plantilla, destinatarios y WhatsApp, sin cambiar lo que recibe hoy ninguna tienda.
Rama: `feat/qui-1196-notificaciones` (worktree `Vendix-notif-modulo`). Entrega: commits locales por fase; push/PR los hace Perla al final.
Runner backend: `~/.openclaw/workspace/scripts/heavy-lock.sh run -- npm run test:path -w apps/backend -- src/<ruta>` (un archivo por invocación). Frontend: `heavy-lock.sh run -- npx tsc --noEmit -p apps/frontend/tsconfig.app.json` (no se permite `ng test`).

## User story

Como dueño o administrador de una tienda en el panel de Vendix (store admin web), quiero configurar flujo por flujo qué avisos recibimos mi equipo y yo y qué avisos reciben mis clientes, y por qué canal (campana con sonido propio, correo con plantilla, WhatsApp), para enterarme a tiempo de lo importante sin ruido y hablarle a mis clientes con mis propias plantillas.

**Pasos para probar (humanos, en pantalla):**
1. Inicia sesión como `owner@techsolutions.co` en `https://<tienda>.vendix.com/admin`.
2. Ve a Configuración → General → pestaña Notificaciones.
3. Verás dos secciones: «Notificaciones administrativas» y «Notificaciones a clientes». Arriba de cada una, buscador y filtros.
4. Escribe «cancel»: la lista se filtra en vivo, resalta la coincidencia y muestra solo cancelaciones. Limpia.
5. Abre el grupo «Ventas y órdenes», abre «Nueva orden», cambia el sonido, pulsa escuchar, guarda. Crea una venta en el POS en otra pestaña: suena ese sonido.
6. Apaga «Nueva orden»: una venta nueva ya no aparece en la campana ni manda correo.
7. En «Notificaciones a clientes», en «Confirmación del pedido», elige una plantilla de correo de la tienda, mira la vista previa, pulsa «Enviar prueba»: el correo llega a tu buzón.
8. Sin WhatsApp conectado, el canal WhatsApp se ve deshabilitado con «Conecta WhatsApp para usar este canal» y enlace a Integraciones → Canales.

**Criterios de aceptación:** los 16 del ticket, copiados verbatim en S1 y trazados en la Matriz (sección 8).

## Specs

### S1. Criterios de aceptación del ticket (verbatim)

- S1.1 La pestaña Notificaciones muestra dos secciones: administrativas y a clientes.
- S1.2 Cada aviso que Vendix emite hoy aparece como flujo configurable en la sección que le corresponde, agrupado por módulo y con su descripción. Ningún aviso queda fuera ni sale sin respetar su configuración.
- S1.3 En cada flujo administrativo se puede activar o desactivar el aviso en la aplicación, elegir y escuchar su sonido, activar el correo con la notificación por defecto o una plantilla, y elegir quién lo recibe.
- S1.4 Al dispararse un aviso administrativo suena **el sonido configurado para ese flujo**. Si está en «Sin sonido» o están silenciados los sonidos globales, no suena.
- S1.5 Un flujo desactivado no genera aviso en la campana ni correo.
- S1.6 En cada flujo a clientes se puede activar o desactivar el envío y elegir entre la notificación por defecto o una plantilla de correo.
- S1.7 Sin WhatsApp conectado, el canal WhatsApp aparece deshabilitado con el mensaje y el enlace para conectarlo.
- S1.8 Con WhatsApp conectado, no se puede activar WhatsApp en un flujo sin una plantilla aprobada y con todas sus variables asignadas.
- S1.9 Si una plantilla deja de estar aprobada, el flujo deja de enviar por WhatsApp, queda en «Requiere atención» y los administradores reciben el aviso. El correo sigue saliendo.
- S1.10 «Enviar prueba» entrega el correo o el WhatsApp de prueba al usuario que lo pide.
- S1.11 El buscador filtra en vivo por nombre, descripción y palabras clave. Los filtros por módulo, canal, estado y «Requiere atención» se pueden combinar.
- S1.12 Las acciones por grupo piden confirmación y solo afectan a ese grupo.
- S1.13 Los avisos críticos de cuenta y los transaccionales obligatorios no se pueden apagar y se muestran con candado.
- S1.14 Solo aparecen los flujos de los módulos e industrias activos de la tienda, salvo que se encienda «Mostrar también módulos no activos».
- S1.15 Tras el despliegue, una tienda existente recibe exactamente los mismos avisos que antes, sin tocar nada.
- S1.16 La configuración es por tienda. Cambiarla en una tienda no afecta a otra de la misma organización.

Reglas de producto adicionales del ticket que el plan respeta: §7.2 «Flujos nuevos para la tienda: administrativos **encendidos en la aplicación con sonido por defecto y correo apagado**. A clientes: **apagados**, salvo los que hoy ya se envían.» §7.3 «Si una tienda tenía un único sonido elegido, ese pasa a ser el "sonido por defecto" de todos los flujos.» Notas: «El SMS que hoy aparece en la vista se revisa: si no envía de verdad, se oculta o se marca "próximamente".» «Solo web (store admin). No tocar la app móvil.»

Riesgo (RDD): migración de esquema (aditiva), gate en el hub de notificaciones (todas las tiendas), WhatsApp a clientes, permisos y scoping por tienda. Ítems de alto riesgo 1, 2 y 3. Cada fase con gate o migración se marca para verificador independiente.

### S2. Estado actual (con evidencia)

Abreviaturas: `BE` = `apps/backend/src`, `FE` = `apps/frontend/src/app`, `L` = `BE/domains/store/notifications/notifications-events.listener.ts`, `N` = `BE/domains/store/notifications`, `SCH` = `apps/backend/prisma/schema.prisma`. Nombres de archivo sin ruta en las tablas de productores viven bajo `BE`.

#### S2.1 Pestaña Notificaciones (frontend)

- Página `FE/private/modules/store/settings/general/pages/notifications-settings.page.ts:38-40`: monta `app-notifications-settings-form` con `store.settings().notifications` y guarda por `store.onSectionChange('notifications', …)`; también monta `app-automatic-email-templates-settings` (correos automáticos al cliente, QUI-1131). Ruta en `general-settings.routes.ts:193`.
- Formulario `.../components/notifications-settings-form/notifications-settings-form.component.ts:248-274`: controles `email_enabled`, `sms_enabled`, `low_stock_alerts`, `new_order_alerts`, `low_stock_alerts_email/phone`, `new_order_alerts_email/phone`, `sound_muted`, `sound_id`, `sound_volume` (70), `ap_due_soon_days` (1), `task_due_soon_minutes` (60), `daily_digest_hour` (7).
- Preferencias por usuario en el mismo formulario: `subscriptions` con claves fijas (`.ts:206-215`), etiquetas a mano (`.ts:~100-132`), GET `store/notifications/subscriptions` (`.ts:423-446`, `FE/core/services/notifications.service.ts:41`) y PATCH por tipo (`.ts:459-470`); lista plana de `app-setting-toggle` (`.html:70-77`).
- El mismo formulario lo reutiliza `FE/private/modules/organization/stores/components/store-configuration-modal/store-configuration-modal.component.ts:237` (guarda con `saveSettingsNow`, `:543`).

#### S2.2 Settings de tienda que lo respaldan

- `BE/domains/store/settings/interfaces/store-settings.interface.ts:782-808` (`NotificationsSettings`), defaults `BE/domains/store/settings/defaults/default-store-settings.ts:122-142`, DTO `BE/domains/store/settings/dto/settings-schemas.dto.ts:229-329`.
- Lectura real en backend:
  - `email_enabled`: maestro del correo interno a personal, `N/notification-email.service.ts:44-47` (solo `false` explícito apaga).
  - `low_stock_alerts`: decide si se emite `stock.low`, `BE/domains/store/inventory/shared/services/stock-level-manager.service.ts:474`.
  - `ap_due_soon_days`: `BE/domains/store/accounts-payable/jobs/ap-due-notifications.job.ts:122`.
  - `task_due_soon_minutes`, `daily_digest_hour`: `N/reminders/reminder-settings.ts:61,66`.
  - `sound_id`: solo validación/limpieza (`BE/domains/store/settings/settings.service.ts:781`, `BE/domains/superadmin/notification-sounds/notification-sounds.service.ts:152`); `sound_volume`, `sound_muted` solo los usa el frontend.
  - **Nunca leídos** (campos muertos): `sms_enabled`, `new_order_alerts`, `low_stock_alerts_email`, `new_order_alerts_email`, `low_stock_alerts_phone`, `new_order_alerts_phone` (solo interface, default y DTO `settings-schemas.dto.ts:238,247,253,258,262-278`).
- Permisos de settings: `BE/domains/store/settings/settings.controller.ts:36` (`store:settings:read`), `:90-91` (`store:settings:update`).

#### S2.3 Notificaciones administrativas hoy

- Enum `notification_type_enum` en `SCH:5425-5565`: **97 valores**.
- Hub `N/notifications.service.ts`:
  - `createAndBroadcast` (`:45-86`): INSERT en `notifications` + SSE al sujeto de la tienda + web push. **No consulta ninguna configuración.** Nunca lanza.
  - `sendToUser`/`sendToUserDetailed` (`:106-149`): delegan en `NotificationDispatcher.notify` (`N/notification-dispatcher.service.ts:92`), que respeta preferencias por usuario (`notification_subscriptions`) para push y correo, maestro `email_enabled` (`:118-131,159`) y encola correo en `notification_deliveries` (`:239`), enviado por `N/notification-deliveries.job.ts:187` con `N/notification-email.service.ts` (plantilla fija `BE/email/templates/notification-email.template.ts`).
  - Destinatarios personales: `N/notification-recipients.service.ts` (personal activo de la tienda; clientes solo por `sendToUser`).
- Web push de broadcasts: `N/notifications-push.service.ts:63-95`, solo a usuarios con fila `notification_subscriptions.in_app = true` del tipo.
- Catálogo existente (por usuario, no por tienda): `N/notification-catalog.ts` (32 tipos, grupos `:31-79`, `resolveEffectiveChannels` `:322-343`), con spec `N/notification-catalog.spec.ts`. Vista y prueba por usuario: `N/my-notifications.service.ts:68-143`, `GET/POST store/notifications/preferences[/test]` (`N/notifications.controller.ts:89-117`, sin `@Permissions`).
- SSE: `N/notifications-sse.service.ts` (bus Redis entre procesos); payload `{id,type,title,body,data,created_at}` (`N/interfaces/notification-events.interface.ts:52-59`), sin dato de sonido.
- Campana/sonido en web: efecto `playSound$` en `FE/core/store/notifications/notifications.effects.ts:380-399`: lee `notifications` de settings de tienda, sale si `sound_muted` o `sound_id` nulo, reproduce el `sound_id` único con `sound_volume`. `FE/core/services/notification-sound-player.service.ts:10,34`: anti-spam de 30 s. Catálogo de sonidos `GET /notification-sounds` (`N/notification-sounds-catalog.controller.ts`, `N/notification-sounds-catalog.service.ts:14-31`), tabla `notification_sounds` (`SCH:1706`), archivos en S3. **Hoy, con `sound_id` nulo, no suena nada.**
- Inserciones directas fuera del hub: `BE/domains/support/pqr/pqr-notifications.listener.ts:157,258` (`createMany`) y `BE/jobs/accounting-entry-failures-alert.job.ts:228` (`notifications.create` reutilizando `weekly_report`).
- Correos al personal fuera del dispatcher: `BE/domains/store/reminders/user-reminder-due.job.ts:249` (sin gate), `BE/domains/store/workflows/engine/workflow-email.service.ts:71` (preferencia `:60`), `BE/domains/organization/settings/fiscal-scope-events.listener.ts:83`, `BE/domains/store/print-formats/listeners/cash-session-blind-close-email.listener.ts:115` (dueños, solo con `blind_close`), correos de suscripción a `organizations.email` (`BE/jobs/email-notifications.processor.ts:278,939`, `BE/jobs/payment-confirmed-email.job.ts:63`).

#### S2.4 Correos y WhatsApp a clientes hoy

- Correo: `BE/email/email.service.ts` (`sendEmail :209`, verificación `:275`, reset `:290`, bienvenida `:300`).
- Plantillas de la tienda: `email_templates` (`SCH:13227`; `kind='library'` diseñada en Marketing, `kind='event'` legado sin uso automático) y asignación por flujo `template_assignments` (`SCH:6281-6296`, scopes `SCH:6263-6269`: `product|order_event|campaign|workflow_node|automatic_email`, canal email/whatsapp, `enabled` default false).
  - Envío con plantilla: `BE/domains/store/template-flows/template-dispatch.service.ts:111` (`dispatchAutomaticEmail`: plantilla habilitada o correo fijo de siempre), `email-template.sender.ts:45`, `whatsapp-template.sender.ts:221`. Claves automáticas: `template-flows.types.ts:44-54`.
  - Render de variables `{{grupo.campo|fallback}}`: `BE/email/services/email-template-variables.ts:33,199,223`. Vista previa: `store/email-template-library` (`POST preview`, `:id/test-send`).
  - Frontend biblioteca: `FE/private/modules/store/marketing/email-templates/email-templates.routes.ts` (ruta `marketing` en `FE/routes/private/store_admin.routes.ts:751,784`).
- WhatsApp:
  - Conexión `social_channels` (`SCH:13333`, `status` default `disconnected`); conectado = `status==='connected'` (`BE/messaging/messaging.service.ts:320-325,348`; `BE/domains/store/integrations/channels/meta-whatsapp-embedded-signup.service.ts:799`; desconexión `:787` y `whatsapp-channel-disconnect.ts:31`). Pantalla `/admin/integrations/channels` (`store_admin.routes.ts:808`).
  - Plantillas `crm_message_templates` (`SCH:17329`), `status` texto `DRAFT|PENDING|APPROVED|REJECTED|PAUSED|DISABLED`, normalizado en `BE/domains/store/customers/crm/templates/whatsapp-templates.ts:63`; variables `variable_bindings` (`{{n}}` → token, catálogo `WA_TEMPLATE_TOKENS` `:130`, parámetros `buildWaTemplateSendParameters` `:1213`). Estado desde Meta: webhook `BE/domains/public/meta-whatsapp/inbound/meta-whatsapp-inbound.service.ts:169,459`; sync manual `whatsapp-templates.service.ts:325`. Frontend `store_admin.routes.ts:713`.
  - El sender exige `APPROVED` y sin bloqueos, teléfono, consentimiento y dedupe 24 h (`whatsapp-template.sender.ts:~80`); la conexión la valida el worker (`messaging.service.ts:151-156`).
- SMS: envío real **solo CRM** (campañas e inbox) con AWS SNS (`BE/messaging/providers/sns-sms.provider.ts`, `messaging.service.ts:142,201`). El toggle `notifications.sms_enabled` **no envía nada** (ningún lector).

### S3. Inventario completo de avisos que Vendix emite hoy

Columna «Hoy configurable»: setting o preferencia que ya decide algo. «Pref. usuario» = fila `notification_subscriptions` (solo push del broadcast o push/correo del dispatcher). Destinatarios «tienda» = broadcast a todo el personal conectado.

#### S3.1 Administrativos con emisor (flujos del catálogo)

| # | Flow key (tipo enum[/variante]) | Módulo | Emisor (archivo:línea) | Productor del evento | Destinatarios | Canales hoy | Hoy configurable |
|---|---|---|---|---|---|---|---|
| 1 | new_order | Ventas y órdenes | L:155-163 | `checkout.service.ts:3194`, `orders.service.ts:1296` | tienda | campana, push | pref. usuario push (`new_order_alerts` no se lee) |
| 2 | order_status_change | Ventas y órdenes | L:170-187 | `order-flow.service.ts:1188` | tienda | campana, push | pref. usuario push |
| 3 | order_awaiting_carrier | Ventas y órdenes (domicilios) | L:331-390 | `dispatch-notes.service.ts:3460`, `carrier-delivery.service.ts:549` | rol carrier (L:377), si no tienda (L:388) | campana, push | pref. usuario (dispatcher) |
| 4 | payment_received | Pagos | L:434-438 | `payments.service.ts:8848`, `webhook-handler.service.ts:786` | tienda | campana, push | pref. usuario push |
| 5 | payment_received/receipt_submitted | Pagos | L:455-460, L:478-483 | `payment-requests-public.service.ts:178`, `booking-review-reminder.job.ts:92` | tienda | campana, push | no |
| 6 | payment_received/late_payment | Pagos | L:1169-1186, L:1202-1211, `BE/domains/store/reservations/reservation-deposits.service.ts:182`, `BE/domains/store/reservations/rental-prepay/rental-prepay.service.ts:234` | `late-payment-bookings.service.ts:110,139,162`; deposits `:689`; rental `:809,1026,1044` | tienda | campana, push | no |
| 7 | kitchen_ticket_ready | Restaurante | L:266-310 | `kitchen-fire.service.ts:3979` | tienda | campana, push | pref. usuario push |
| 8 | table_call_waiter | Restaurante | `BE/domains/ecommerce/tables/ecommerce-tables.service.ts:1221` | QR del comensal | tienda | campana, push | no |
| 9 | table_request_bill | Restaurante | ecommerce-tables.service.ts:1262 (helper `:2035`) | QR | meseros asignados (`:2070`), si no tienda (`:2060`) | campana, push | pref. usuario (dispatcher) |
| 10 | table_request_split | Restaurante | ecommerce-tables.service.ts:1314 | QR | igual que 9 | campana, push | pref. usuario |
| 11 | qr_table_scan | Restaurante | ecommerce-tables.service.ts:2104 | QR en `require_staff` | igual que 9 | campana, push | pref. usuario |
| 12 | table_payment_pending | Restaurante | ecommerce-tables.service.ts:1536 | Wompi de mesa | tienda | campana, push | no |
| 13 | table_payment_confirmed | Restaurante | ecommerce-tables.service.ts:1850; `BE/domains/store/tables/table-sessions.service.ts:3432` | Wompi / personal | tienda | campana, push | no |
| 14 | customer_queue_new | Cola de clientes | L:1443-1447 | `customer-queue.service.ts:103` | tienda | campana, push | no |
| 15 | customer_queue_selected | Cola de clientes | L:1458-1462 | `customer-queue.service.ts:145` | tienda | campana, push | no |
| 16 | customer_queue_consumed | Cola de clientes | L:1469-1473 | `customer-queue.service.ts:213` | tienda | campana, push | no |
| 17 | customer_queue_cancelled | Cola de clientes | L:1480-1484 | `customer-queue.service.ts:240` | tienda | campana, push | no |
| 18 | customer_queue_released | Cola de clientes | L:1491-1495 | `customer-queue.service.ts:173` | tienda | campana, push | no |
| 19 | low_stock | Inventario | L:534-562 | `stock-level-manager.service.ts:487` (gate `:474`) | tienda | campana, push | `notifications.low_stock_alerts` + pref. usuario |
| 20 | ap_installment_due_soon | Compras y proveedores | L:768-787 | `ap-due-notifications.job.ts:169` (días `:122`) | tienda | campana, push | `notifications.ap_due_soon_days` + pref. usuario |
| 21 | ap_installment_overdue | Compras y proveedores | L:804-821 | `ap-due-notifications.job.ts:166` | tienda | campana, push | pref. usuario |
| 22 | credit_installment_reminder | Cartera | L:1267-1288 | `credit-installment-reminders.job.ts:237` | tienda | campana, push | reglas `credit_reminders` + pref. usuario |
| 23 | installment_paid | Cartera | L:673-686 | `order-flow.service.ts:7870` | tienda | campana, push | no |
| 24 | layaway_completed/created | Apartados | L:577-595 | `layaway.service.ts:345` | tienda | campana, push | pref. usuario (comparte tipo) |
| 25 | layaway_payment_received | Apartados | L:602-613 | `layaway.service.ts:640` | tienda | campana, push | pref. usuario |
| 26 | layaway_completed | Apartados | L:620-630 | `layaway.service.ts:663` | tienda | campana, push | pref. usuario |
| 27 | layaway_cancelled | Apartados | L:637-648 | `layaway.service.ts:914` | tienda | campana, push | pref. usuario |
| 28 | layaway_overdue | Apartados | L:655-664 | `layaway-overdue.job.ts:85` | tienda | campana, push | pref. usuario |
| 29 | layaway_payment_reminder | Apartados | L:833-843 | `layaway-reminders.job.ts:56` | tienda | campana, push | pref. usuario |
| 30 | booking_created | Reservas y citas | L:1091-1104 | `reservations.service.ts:949`, `order-line-bookings.service.ts:803` | tienda | campana, push | no |
| 31 | booking_confirmed | Reservas y citas | L:1111-1123 | `reservations.service.ts:2218`, `booking-confirmation.service.ts:183` | tienda | campana, push | no |
| 32 | booking_cancelled | Reservas y citas | L:1130-1142 | `reservations.service.ts:2366` | tienda | campana, push | no |
| 33 | booking_no_show | Reservas y citas | L:1149-1161; reservation-deposits.service.ts:843 | `reservations.service.ts:2544` | tienda | campana, push | no |
| 34 | booking_reminder | Reservas y citas | L:1218-1233 | `booking-reminders.job.ts:153` | tienda | campana, push | no |
| 35 | booking_rescheduled | Reservas y citas | L:1299-1310 | `reservations.service.ts:2872,3080` | tienda | campana, push | no |
| 36 | booking_reschedule_requested | Reservas y citas | L:1890-1906 | `reservations.service.ts:2959` | tienda | campana, push | no |
| 37 | booking_attending/provider_turn | Reservas y citas | L:1333-1390 | `reservations.service.ts:2250` | profesional (L:1378), si no tienda (L:1388) | campana, push | pref. usuario (dispatcher) |
| 38 | booking_attending/double_booking | Reservas y citas | L:1815-1823 | `booking-confirmation.service.ts:197` | tienda | campana, push | no |
| 39 | booking_completed | Reservas y citas | L:1398-1410 | `reservations.service.ts:2515` | tienda | campana, push | no |
| 40 | booking_arrival | Reservas y citas | L:1639-1651 | `reservations.service.ts:3512` | tienda | campana, push | no |
| 41 | booking_confirmation_request | Reservas y citas | L:1666-1678 | `booking-confirmation.service.ts:69` | tienda | campana, push | no |
| 42 | booking_auto_cancelled | Reservas y citas | L:1685-1696 | `booking-confirmation.job.ts:52` | tienda | campana, push | no |
| 43 | appointment_upcoming | Reservas y citas | L:1709-1722 | `booking-proximity.job.ts:195` | tienda | campana, push | no |
| 44 | appointment_queued | Reservas y citas | `BE/domains/store/reservations/appointment-queue/appointment-queue.service.ts:385` | cola de citas | tienda | campana, push | no |
| 45 | scheduled_order_reminder | Ventas y órdenes | L:1241-1259 | `scheduled-order-reminders.job.ts:148` | tienda | campana, push | reglas `scheduled_orders` |
| 46 | service_reminder_due | Reservas y citas | `BE/domains/store/service-reminders/service-reminders.service.ts:458` | recordatorio de servicio | tienda | campana, push | no |
| 47 | membership_expiring | Membresías | `BE/jobs/membership-expiry-notifier.job.ts:125` | cron | tienda | campana, push | no |
| 48 | membership_expired | Membresías | `BE/jobs/membership-expiry-notifier.job.ts:189` | cron | tienda | campana, push | no |
| 49 | new_customer | Clientes y CRM | L:501-505 | `customers.service.ts:737`, `auth.service.ts:1343` | tienda | campana, push | pref. usuario push |
| 50 | crm_contact_request | Clientes y CRM | `BE/domains/store/crm/services/crm-public.service.ts:315` | landing pública | tienda | campana, push | no |
| 51 | new_review | Clientes y CRM | L:1419-1430 | `reviews.service.ts:70` | tienda | campana, push | pref. usuario push |
| 52 | pqr_new | Clientes y CRM | `BE/domains/support/pqr/pqr-notifications.listener.ts:157` (`createMany`) | `pqr.created` | admins tienda/org (`target_user_id`) | campana | no |
| 53 | pqr_update | Clientes y CRM | pqr-notifications.listener.ts:258 (`createMany`) | `pqr.response_sent` | usuarios destino | campana | no |
| 54 | data_collection_created | Clientes y CRM | L:1523-1534 | `submissions.service.ts:143` | tienda | campana, push | no |
| 55 | data_collection_submitted | Clientes y CRM | L:1608-1617 | `submissions.service.ts:365` | tienda | campana, push | no |
| 56 | data_collection_prediagnosis_ready | Clientes y CRM | L:1624-1632 | `submissions.service.ts:498` | tienda | campana, push | no |
| 57 | invoice_data_request_submitted | Clientes y CRM | L:1504-1508 | `invoice-data-requests.service.ts:955` | tienda | campana, push | no |
| 58 | crm_task_assigned | Flujos y tareas | `BE/domains/store/customers/crm/tasks/crm-tasks.service.ts:802,820`; `BE/domains/store/reservations/service-plans/service-plan-tasks.service.ts:461` | CRM / planes de servicio | responsable | campana, push, correo | pref. usuario push+correo |
| 59 | crm_task_reassigned | Flujos y tareas | crm-tasks.service.ts:838,863 | CRM | responsable anterior | campana, push, correo | pref. usuario |
| 60 | crm_task_closed | Flujos y tareas | crm-tasks.service.ts:881,899 | CRM | creador | campana, push, correo | pref. usuario |
| 61 | crm_task_due_soon | Flujos y tareas | `BE/domains/store/customers/crm/tasks/crm-task-reminders.source.ts:~100` vía `N/reminders/scheduled-reminders.job.ts:54,149` | cron cada minuto | responsable y apoyos | campana, push, correo | `task_due_soon_minutes` + pref. usuario |
| 62 | crm_task_due | Flujos y tareas | crm-task-reminders.source.ts:~135 | cron | responsable, escalamiento | campana, push, correo | pref. usuario |
| 63 | crm_task_digest | Flujos y tareas | crm-task-reminders.source.ts:~195 | cron diario | dueño de tareas | correo | `daily_digest_hour` + pref. correo |
| 64 | reminder_due | Flujos y tareas | `BE/domains/store/reminders/user-reminder-due.job.ts:127` (correo `:249`) | cron | dueño del recordatorio | campana, push, correo | pref. push; correo sin gate |
| 65 | workflow_task/notify_step | Flujos y tareas | `BE/domains/store/workflows/engine/workflow-outbox.dispatcher.ts:500` (+correo `workflow-email.service.ts:71`); `BE/domains/store/workflows/gates/approval-gate.processor.ts:405`; `BE/domains/store/workflows/export/workflow-export.service.ts:273,282` | motor de flujos | usuarios del paso / solicitante | campana, push, correo | pref. `workflow_task` |
| 66 | workflow_task/usage_alert | Flujos y tareas | `BE/domains/store/workflows/limits/workflow-limits.service.ts:221`; `BE/domains/store/workflows/ai/workflow-ai.service.ts:418`; `BE/domains/store/workflows/ai/workflow-insights.service.ts:293` | límites, cuota IA, insights | tienda | campana, push | no |
| 67 | workflow_task/document_expiry | Flujos y tareas | `BE/domains/store/documents/profiles/document-expiry.service.ts:146` | documentos por vencer | tienda | campana, push | no |
| 68 | dispatch_route_overdue | Rutas de despacho | `BE/domains/store/dispatch-routes/reminders/dispatch-route-reminders.source.ts:89` | cron horario | personal con permiso de rutas | campana, push, correo | pref. usuario |
| 69 | certificate_expiry_fiscal | Facturación y fiscal | `BE/jobs/fiscal-alerts.job.ts:461` | cron 8 am | tienda | campana, push | pref. usuario push |
| 70 | resolution_range_low_fiscal | Facturación y fiscal | fiscal-alerts.job.ts:461 | cron | tienda | campana, push | pref. usuario push |
| 71 | onboarding_stale_fiscal | Facturación y fiscal | fiscal-alerts.job.ts:461 | cron | tienda | campana, push | pref. usuario push |
| 72 | fiscal_scope_changed | Facturación y fiscal | `BE/domains/organization/settings/fiscal-scope-events.listener.ts:71` (+correo `:83`) | cambio de alcance | cada tienda de la org; correo a admins org | campana, push, correo | no |
| 73 | lodging_rnt_renewal | Hotelería | `BE/domains/store/hospitality/compliance/rnt-renewal.job.ts:81` | cron | tienda | campana, push | `settings.hospitality` (`:43-48`) + pref. |
| 74 | payroll_rules_update | Nómina | `BE/domains/superadmin/payroll-defaults/payroll-defaults-notifications.listener.ts:37` | publicación de reglas | todas las tiendas | campana, push | no |
| 75 | weekly_report | Cuenta Vendix y reportes | `BE/domains/store/weekly-report/weekly-report.service.ts:143` | solo desde super admin (`superadmin-weekly-report.controller.ts:58`) | tienda | campana, push | flag `sendNotification` |
| 76 | weekly_report/accounting_entry_failures | Contabilidad | `BE/jobs/accounting-entry-failures-alert.job.ts:228` (`create` directo) | cron | tienda | campana | no |
| 77 | subscription_payment_reminder_soft | Cuenta Vendix (crítico) | `BE/domains/superadmin/subscriptions/services/dunning.service.ts:193` | super admin manual | tienda | campana, push | no |
| 78 | subscription_payment_reminder_hard | Cuenta Vendix (crítico) | dunning.service.ts:193 | super admin manual | tienda | campana, push | no |
| 79 | auto_renew_disabled_no_credential | Cuenta Vendix (crítico) | `BE/domains/store/subscriptions/listeners/subscription-payment-billing-warning.listener.ts:169` (+correo encolado) | `subscription.payment.no_credential` | tienda | campana, push, correo org | no |
| 80 | auto_renew_charge_failed | Cuenta Vendix (crítico) | `BE/jobs/billing-warning.processor.ts:339` | cola de avisos de cobro | tienda | campana, push | no |
| 81 | subscription_reactivated | Cuenta Vendix (crítico) | subscription-payment-billing-warning.listener.ts:276 | `subscription.auto_renew.rearmed` | tienda | campana, push | no |
| 82 | crm_sms_spend_limit_reached | Cuenta Vendix y reportes | L:516-522 | `BE/messaging/spend/sms-spend.service.ts:268` | tienda | campana, push | no |
| 83 | vexi_task_completed | Cuenta Vendix y reportes (IA) | `BE/domains/store/vexi/vexi-task.service.ts:311` | `vexi.task.finished` | solicitante | campana, push | pref. usuario |
| 84 | vexi_task_failed | Cuenta Vendix y reportes (IA) | vexi-task.service.ts:311 | igual | solicitante | campana, push | pref. usuario |
| 85 | service_session_email_failed | Reservas y citas | `BE/jobs/service-session-email-reconciliation.job.ts:44` | cron de conciliación | tienda | campana, push | no |
| 86 | cash_blind_close_email (sin tipo enum, solo correo) | Caja | `BE/domains/store/print-formats/listeners/cash-session-blind-close-email.listener.ts:115` | `cash_register.closed` con `blind_close` | dueños de la org | correo | `cash_register.blind_close` |
| 87 | notification_flow_attention (NUEVO, exigido por S1.9) | Integraciones | a crear en P5 | degradación de WhatsApp | administradores | campana, push | — |

Total administrativos: **86 flujos con emisor hoy + 1 nuevo exigido** (87).

#### S3.2 Valores del enum sin emisor de personal hoy

Verificado con `grep -rn <tipo> apps/backend/src` (sin specs ni catálogo): no tienen productor ni `createAndBroadcast`/`sendToUser`:
`review_moderated`, `scheduled_order_rescheduled`, `booking_started`, `booking_check_in` (solo comentarios `N/notifications.service.ts:89`, `N/notifications.controller.ts:208`), `booking_pending_attention`, `appointment_no_show`, `subscription_suspended`, `subscription_blocked`, `subscription_promo_applied`, `subscription_renewal_upcoming`, `partner_commission_available`, `checkout_reconciliation_required`.
Con listener pero sin productor del evento: `installment_reminder` (L:713), `installment_overdue` (L:737), `credit_completed` (L:697), `appointment_checked_in` (L:1737).
Solo al cliente (in-app): `booking_reschedule_approved`, `booking_reschedule_rejected`, `booking_reschedule_cancelled` (ver S3.3).
Total: 16 sin emisor + 3 de cliente + 78 tipos usados por los flujos de S3.1 = 97.

**Decisión:** estos 16 tipos quedan en el catálogo en una lista `NO_EMITTER_TYPES` con su motivo, **no se muestran** en la UI (un interruptor que no hace nada engaña) y no se inventan emisores. Cuando alguien añada un emisor, el test de cobertura (S4.3) lo obliga a moverlo al catálogo visible.

Ítems del catálogo mínimo del ticket sin emisor hoy (fuera de alcance, «sin emisor aún»): orden cancelada y devolución como aviso administrativo propio (hoy van dentro de `order_status_change`, que sí se muestra con esa descripción), pago rechazado o fallido, reprogramación de orden programada, producto agotado (separado de stock bajo), lote por vencer, traslado recibido, mercancía de OC recibida, OC creada/pendiente de aprobación, cuota de cliente por vencer/vencida y crédito pagado (listener sin productor), reseña moderada, factura rechazada por la DIAN, apertura/cierre de caja y descuadre (solo existe el correo de cierre ciego), nómina pendiente por liquidar, tarea por vencer de Flujos (existe la de CRM), renovación próxima, suspensión, bloqueo, promoción aplicada, comisión de partner, saldo de IA bajo/agotado (existe la alerta de cuota de IA de Flujos, fila 66), check-in/cita iniciada/pendiente de atención/no asistió de citas (tipos sin emisor).

#### S3.3 A clientes con emisor (flujos del catálogo)

| # | Flow key | Módulo | Emisor (archivo:línea) | Productor | Canales hoy | Hoy configurable | Obligatorio |
|---|---|---|---|---|---|---|---|
| C1 | account_welcome | Cuenta | `BE/domains/auth/auth.service.ts:1392` | registro de cliente | correo | no | no |
| C2 | account_email_verification | Cuenta | auth.service.ts:1073, 2892 | registro / reenvío | correo | no | sí (candado) |
| C3 | account_password_reset | Cuenta | auth.service.ts:3206 | olvidé mi contraseña | correo | no | sí (candado) |
| C4 | customer_updated | Cuenta | `BE/domains/store/customers/customer-email.listener.ts:81` | `customer.updated` | correo (fijo o plantilla) | `template_assignments automatic_email:customer_updated` | no |
| C5 | order_created | Órdenes y pagos | `BE/domains/store/template-flows/triggers/template-flow-triggers.listener.ts:48` | `order.created` | correo/WhatsApp solo con plantilla | `template_assignments order_event` | no |
| C6 | order_paid | Órdenes y pagos | template-flow-triggers.listener.ts:64 | `payment.received` | correo/WhatsApp con plantilla | ídem | no |
| C7 | order_shipped | Órdenes y pagos | template-flow-triggers.listener.ts:58 | cambio de estado | ídem | ídem | no |
| C8 | order_delivered | Órdenes y pagos | template-flow-triggers.listener.ts:58 | cambio de estado | ídem | ídem | no |
| C9 | order_cancelled | Órdenes y pagos | template-flow-triggers.listener.ts:72 | cancelación | ídem | ídem | no |
| C10 | order_refunded | Órdenes y pagos | template-flow-triggers.listener.ts:77 | reembolso | ídem | ídem | no |
| C11 | order_status_in_app | Órdenes y pagos | L:217-236 (`sendToUser` al comprador) | `order.status_changed` | campana del cliente | no | no |
| C12 | invoice_delivery | Órdenes y pagos | `BE/domains/store/invoicing/delivery/invoice-delivery.service.ts:637,645` (desde L:937) | `invoice.pdf.generated` | correo con adjunto | no | sí (candado: entrega legal al adquiriente) |
| C13 | scheduled_order_reminder | Órdenes y pagos | `BE/domains/store/scheduled-orders/listeners/reminder-email.listener.ts:40` | `scheduled-order-reminders.job.ts:148` | correo (fijo o plantilla) | `scheduled_orders.enabled` + `rule.notify_customer` + plantilla | no |
| C14 | credit_installment_reminder | Créditos y cartera | `BE/domains/store/accounts-receivable/listeners/credit-installment-reminder-email.listener.ts:41` | `credit-installment-reminders.job.ts:237` | correo (fijo o plantilla) | `credit_reminders.enabled` + regla + plantilla | no |
| C15 | service_reminder | Reservas y citas | `BE/domains/store/service-reminders/service-reminders.service.ts:609` | acción manual (`service-reminders.controller.ts:102`) | correo (fijo o plantilla) | plantilla | sí (envío manual: siempre sale al pulsar) |
| C16 | booking_reschedule_approved | Reservas y citas | L:1936 (campana), L:1982 (correo) | `reservations.service.ts:3089` | correo, campana | no | no |
| C17 | booking_reschedule_rejected | Reservas y citas | L:2011, L:2054 | `reservations.service.ts:3146` | correo, campana | no | no |
| C18 | booking_reschedule_cancelled | Reservas y citas | L:2082 | `reservations.service.ts:3193` | campana | no | no |
| C19 | lodging_booking_confirmation | Hotelería | `BE/domains/store/hospitality/reservations/booking-engine/booking-engine.service.ts:1223` | motor de reservas | correo (fijo o plantilla) | plantilla | no |
| C20 | lodging_receipt_rejected | Hotelería | booking-engine.service.ts:1145 | comprobante rechazado | correo (fijo o plantilla) | plantilla | no |
| C21 | lodging_guest_confirmation | Hotelería | `BE/domains/store/hospitality/reservations/guest-messages/guest-messages.job.ts:354` | cron | correo | `hospitality.confirmation` (`:224`) | no |
| C22 | lodging_guest_pre_arrival | Hotelería | guest-messages.job.ts:354 | cron | correo | `hospitality.pre_arrival` (`:231`) | no |
| C23 | lodging_guest_post_stay | Hotelería | guest-messages.job.ts:354 | cron | correo | `hospitality.post_stay` (`:245`) | no |
| C24 | data_collection_form | Atención y CRM | L:1568 | `data_collection.submission_created` | correo | no | no |
| C25 | pqr_received | Atención y CRM | `BE/domains/support/pqr/pqr-email.service.ts:246` | `pqr.created` | correo | no | sí (candado: acuse legal de PQR) |
| C26 | pqr_response | Atención y CRM | pqr-email.service.ts:304 | `pqr.response_sent` | correo | no | sí (candado) |
| C27 | pqr_status | Atención y CRM | pqr-email.service.ts:379 | `pqr.status_changed` (RESOLVED/CLOSED) | correo | no | no |
| C28 | membership_access_credentials | Membresías | `BE/domains/store/membership-access/membership-access.service.ts:773,797,807` | alta de credencial | correo | no | sí (candado: acceso) |
| C29 | service_session_link | Reservas y citas | `BE/domains/store/service-sessions/service-sessions.service.ts:1204` | emisión de acceso | correo | no | sí (candado: acceso) |

Total a clientes: **29 flujos**.

Fuera del módulo (se configuran donde viven y se listan para que no se pierdan): campañas CRM (`crm-campaign-email.service.ts:168`, `crm-campaign.dispatcher.ts:329`), acciones de Flujos (`connectors.actions.ts:97,211`), plantilla por producto (`template-flow-triggers.listener.ts:105-132`, `template-flow-booking.listener.ts:32`), envíos manuales (cotización `quotations.service.ts:1640`, firma `signature-delivery.service.ts:98,116,136`), inbox (`crm-conversations.service.ts:185,232`), correos de suscripción a la organización (`email-notifications.processor.ts`). Plataforma (súper admin) también fuera: la configuración es por tienda.

Ítems del catálogo mínimo del ticket a clientes sin emisor hoy (fuera de alcance): pago rechazado, «en preparación» y «listo para recoger» (no existen como `order_event`), confirmación/solicitud de confirmación/recordatorio/cancelación/autocancelación de reserva al cliente (`booking-reminders.job.ts:153` arma `customer_email` pero nadie envía), cita reprogramada sin solicitud, cuota vencida/pago recibido/crédito pagado, apartados (todos), membresía por vencer/vencida al cliente, turno de cola, solicitud de datos para factura, solicitud de reseña, orden programada reprogramada.

### S4. Catálogo único

S4.1 **Dónde:** `BE/domains/store/notifications/flows/notification-flow-catalog.ts` (nuevo), que **absorbe** `N/notification-catalog.ts`: este último pasa a derivar sus exports actuales (`NOTIFICATION_CATALOG`, `CONFIGURABLE_NOTIFICATION_TYPES`, `resolveEffectiveChannels`) del nuevo catálogo para no romper preferencias por usuario ni su spec. El frontend nunca duplica el catálogo: lo recibe por `GET /store/notification-flows`.

S4.2 **Estructura de cada entrada** (`NotificationFlowDefinition`):

| Campo | Tipo | Uso |
|---|---|---|
| `key` | string estable (snake_case) | id del flujo y de la fila de override |
| `audience` | `'admin' \| 'customer'` | sección |
| `module` | `NotificationFlowModule` (ventas, pagos, restaurante, cola, inventario, compras, cartera, apartados, reservas, membresias, clientes_crm, fiscal, caja, contabilidad, nomina, flujos_tareas, rutas, hoteleria, cuenta_vendix, integraciones, cuenta) | grupo y orden |
| `name` | string | nombre claro |
| `description` | string | «cuándo se dispara» |
| `keywords` | string[] | búsqueda («cancel», «proveedor», «mesa»…) |
| `match` | `{ type: notification_type_enum; data_kind?: string }[]` | qué emisiones gobierna (tipo + variante en `data.flow_variant`) |
| `channels` | `{ in_app: boolean; email: boolean; whatsapp: boolean }` | canales soportados |
| `delivery` | `'broadcast' \| 'targeted' \| 'email_only'` | define si «Quién lo recibe» es editable (solo broadcast) o informativo |
| `lock` | `null \| { kind: 'critical' \| 'mandatory'; reason: string }` | candado (S1.13): el interruptor general y campana (admin) o envío (cliente) no se apagan; sonido y correo/plantilla sí |
| `params` | `{ key, label, type: 'int' \| 'hour' \| 'bool', min, max, default, binding?: string }[]` | parámetros propios; `binding` apunta al setting legado que ya es fuente (p. ej. `notifications.ap_due_soon_days`) |
| `enabled_binding` | string opcional | setting legado que ya decide si se emite (p. ej. `notifications.low_stock_alerts`, `hospitality.pre_arrival.enabled`) |
| `template_binding` | `{ scope: template_assignment_scope_enum; scope_ref: string }` opcional | dónde vive hoy la plantilla (reusa `template_assignments`) |
| `requires` | `{ module_keys?: string[]; industries?: string[] }` | visibilidad por módulo/industria (S1.14) |
| `default_recipients` | `'all_staff' \| 'flow_owner'` | por defecto, los mismos de hoy |
| `variables` | `{ token: string; label: string; sample: string }[]` | tokens para plantillas; reutiliza `WA_TEMPLATE_TOKENS` y `email-template-variables.ts` |
| `defaults` | `{ enabled, in_app, email, whatsapp }` | default efectivo sin override, que reproduce hoy (S5.3) |

S4.3 **Garantía de que un aviso nuevo aparece solo** (spec `notification-flow-catalog.spec.ts`):
- Recorre `Object.values(notification_type_enum)` (cliente Prisma) y falla si un valor no está en algún `match` ni en `NO_EMITTER_TYPES`/`CUSTOMER_IN_APP_TYPES`.
- Falla si una clave de `AUTOMATIC_EMAIL_KEYS` (`template-flows.types.ts:44`) o de `order_event` no tiene flujo de cliente.
- Falla si un tipo de `NO_EMITTER_TYPES` aparece en un `createAndBroadcast`/`sendToUser` (lectura del árbol `src` en el spec con `fs`, igual que otros specs de auditoría del repo).
- Falla si dos flujos comparten `key` o si un `match` se repite.
- El gate (S6) registra `warn` una vez por proceso si llega un tipo/variante sin flujo y lo trata con el default administrativo (encendido, campana, sonido por defecto, sin correo), así nunca se pierde un aviso.

### S5. Modelo de datos y migración

S5.1 **Decisión: tabla propia `store_notification_flows` con overrides dispersos**, no JSON en `store_settings`.
- Costo medido: `default-store-settings.ts` ocupa 27 499 bytes de fuente; un JSON denso de 116 flujos × ~200 bytes ≈ 23 KB casi duplicaría el `settings` que se lee en cada arranque del panel y en jobs (`findFirst` de `store_settings`).
- El estado «Requiere atención» lo escribe el sistema (webhook de Meta, desconexión): en el JSON de settings una guardada de sección desde el navegador lo pisaría.
- El gate lee un flujo por emisión: índice `(store_id, flow_key)` y caché por tienda.
- Rechazado: JSON en `store_settings.notifications.flows` por tamaño, pisado concurrente y porque el PATCH de settings reescribe la sección entera.

S5.2 **Esquema** (migración aditiva, `vendix-prisma-migrations`, sin `DATA IMPACT` porque no muta filas):
```
model store_notification_flows {
  id                  Int       @id @default(autoincrement())
  store_id            Int
  flow_key            String    @db.VarChar(100)
  enabled             Boolean?          // null = default del catálogo / enabled_binding
  in_app              Boolean?
  sound               String?   @db.VarChar(64)  // null|'default' = sonido por defecto, 'none', o uuid de notification_sounds
  email_enabled       Boolean?
  whatsapp_enabled    Boolean?
  recipients          Json?             // { roles: string[], user_ids: number[] } solo flujos broadcast
  params              Json?             // solo params sin binding
  needs_attention     Boolean   @default(false)
  attention_reason    String?   @db.VarChar(60) // whatsapp_disconnected | template_not_approved | template_missing_variables
  attention_since     DateTime? @db.Timestamp(6)
  updated_by_user_id  Int?
  created_at          DateTime  @default(now()) @db.Timestamp(6)
  updated_at          DateTime  @default(now()) @updatedAt @db.Timestamp(6)
  stores              stores    @relation(fields: [store_id], references: [id], onDelete: Cascade)
  @@unique([store_id, flow_key])
  @@index([store_id, needs_attention])
}
```
Más `ALTER TYPE notification_type_enum ADD VALUE IF NOT EXISTS 'notification_flow_attention'` y `ALTER TYPE template_assignment_scope_enum ADD VALUE IF NOT EXISTS 'notification_flow'` (plantillas de flujos sin scope propio). `onDelete: Cascade` es sobre `stores` (tabla hija de configuración, sin datos de negocio), igual que `template_assignments`. Registrar el modelo en el scope de tienda (`vendix-prisma-scopes`).

S5.3 **Backfill: ninguno; reproducción exacta por defaults calculados.** Sin fila, el valor efectivo sale de:
1. `enabled`: `enabled_binding` si existe (`low_stock_alerts`, ajustes de hotelería, reglas de recordatorios), si no `defaults.enabled` = `true` para todo lo que hoy se emite (admin y cliente). Los flujos de cliente que hoy solo salen con plantilla (`order_event`) quedan `true` a nivel flujo y siguen gobernados por `template_assignments.enabled`, así que sin plantilla no sale nada, como hoy.
2. `in_app`: `true` (hoy todo va a la campana). Push sigue filtrado por la preferencia personal del usuario, igual que hoy.
3. `sound`: `'default'` → `store_settings.notifications.sound_id` (S1.4/§7.3). Si la tienda no eligió sonido (`sound_id` nulo) **no suena**, como hoy.
4. `email_enabled`: admin broadcast `false` (hoy no mandan correo); admin personal (CRM, rutas, `reminder_due`, `workflow_task/notify_step`) `true` = «permitido, cada persona decide en sus preferencias», como hoy; `cash_blind_close_email` y correo de `fiscal_scope_changed` `true`. Cliente: `true` donde hoy sale correo fijo; con plantilla sigue `template_assignments`.
5. `whatsapp_enabled`: lo dice `template_assignments(channel='whatsapp').enabled` (hoy solo `order_event`); el resto `false`.
6. Destinatarios: `default_recipients` (todo el personal o el dueño propio del flujo).
7. Parámetros con `binding` se leen y escriben en su setting actual (`ap_due_soon_days`, `task_due_soon_minutes`, `daily_digest_hour`); no se copian.
Flujos nuevos (aparecen después en el catálogo): admin `enabled=true, in_app=true, sound='default', email=false`; cliente `enabled=false` (§7.2).
Campos muertos (`sms_enabled`, `new_order_alerts`, `*_alerts_email`, `*_alerts_phone`): se dejan en el JSON (no se borra nada), se quitan de la UI y no se cablean (cablear `new_order_alerts=false` apagaría avisos que hoy sí llegan).

### S6. Punto único de decisión (gate)

S6.1 `NotificationFlowPolicyService` (`N/flows/notification-flow-policy.service.ts`): `resolve(store_id, type, data) → EffectiveFlowConfig` (flow_key, enabled, in_app, sound_id efectivo o null, email {enabled, template_id|null}, recipients, params, whatsapp {enabled, template_id, needs_attention}). Lee overrides con `GlobalPrismaService` (corre sin contexto), `store_settings` para bindings y sonido por defecto, y cachea por tienda (Redis `notif-flows:{store_id}`, TTL 60 s, invalidación al guardar). Si la lectura falla, devuelve el default del catálogo (nunca bloquea el flujo de negocio).

S6.2 **Cableado sin reescribir emisores:**
- `createAndBroadcast` (`N/notifications.service.ts:45`): antes del INSERT pregunta al gate. `enabled=false` → no hace nada (S1.5). `in_app=false` → sin fila, sin SSE, sin push. Con destinatarios por rol/usuario → en vez del sujeto de tienda usa `dispatcher.notify` a esos usuarios. `email_enabled` → encola en `notification_deliveries` a los destinatarios (reusa `notification-deliveries.job.ts`). Añade a `data` `flow_key` y `sound` para el cliente web.
- `NotificationDispatcher.notify` (`N/notification-dispatcher.service.ts:92`): mismo gate antes de clasificar; la preferencia personal sigue aplicando después (efectivo = tienda AND persona).
- Inserciones directas (`pqr-notifications.listener.ts:157,258`, `accounting-entry-failures-alert.job.ts:228`): pasan por un `NotificationsService.createManyForUsers` gateado, o consultan el gate antes de `createMany` (cambio mínimo).
- Variantes: los ~12 emisores que reutilizan un tipo (filas 5, 6, 24, 37, 38, 65-67, 76) añaden `data.flow_variant` (un campo, sin otro cambio).
- Correos al personal fuera del dispatcher (`user-reminder-due.job.ts:249`, `workflow-email.service.ts:71`, `fiscal-scope-events.listener.ts:83`, `cash-session-blind-close-email.listener.ts:115`): una línea `if (!(await policy.resolve(...)).email.enabled) return;`.
- Bindings legados: `stock-level-manager.service.ts:474` sigue leyendo `low_stock_alerts`; la UI del flujo escribe ese mismo setting. Igual hotelería y reglas de recordatorios.

S6.3 **Sonido por flujo hasta el navegador:** el backend pone en `data.sound = { id: uuid|null }` el sonido efectivo (null = sin sonido). `playSound$` (`notifications.effects.ts:380`) usa `payload.data.sound` si viene; si no (avisos antiguos o del bus de otra versión) cae al `sound_id` de la tienda. Respeta `sound_muted` y `sound_volume` globales de la tienda (Preferencias generales). El reproductor mantiene el anti-spam de 30 s y añade `preview(url, volume)` sin throttle para el botón de escuchar.

S6.4 **Correo con plantilla de la tienda:** administrativo: `email_template_id` vía `template_assignments(scope='notification_flow', scope_ref=flow_key, channel='email')`; se renderiza con `renderEmailTemplate` (`email-template-variables.ts:223`) con las variables del flujo (título, cuerpo, enlace, datos de `data`), si no hay plantilla se usa `notification-email.template.ts`. Cliente: cada emisor de cliente pasa por `CustomerFlowSender.send(flow_key, ctx, fixedEmailFn)` que generaliza `TemplateDispatchService.dispatchAutomaticEmail` (`template-dispatch.service.ts:111`): gate → plantilla habilitada o correo fijo de siempre → WhatsApp si procede. Los flujos con `template_binding` existente (`automatic_email`, `order_event`) siguen usando sus filas actuales: no se migran.

S6.5 **WhatsApp:** requisitos para activar (validados en API y de nuevo al enviar): canal `social_channels` conectado (`messaging.service.ts:320`), plantilla `crm_message_templates.status='APPROVED'` (`whatsapp-templates.ts:63`) y todas sus `{{n}}` con binding a un token de `variables` del flujo (`variable_bindings`). Degradación: en `handleTemplateStatusUpdate` (`meta-whatsapp-inbound.service.ts:459`) y en la desconexión (`meta-whatsapp-embedded-signup.service.ts:787`, `whatsapp-channel-disconnect.ts:31`) se emite `notification_flows.whatsapp_degraded`; un listener marca `needs_attention` en los flujos afectados y emite `notification_flow_attention` a administradores (deduplicado por flujo y motivo). El envío revalida y, si falla, omite WhatsApp, marca atención y deja el correo intacto. Al re-aprobarse o reconectarse no se reactiva solo: la persona lo revisa (conservador).

S6.6 **Enviar prueba:** `POST /store/notification-flows/:key/test { channel: 'email' | 'whatsapp' }` envía al usuario que pide (su correo; su teléfono de `users`) con datos de ejemplo (`variables[].sample`), plantilla elegida o default. Límite 1 cada 30 s por usuario/tienda con Redis, igual que `my-notifications.service.ts:159` (`NOTIFICATION_TEST_RATE_LIMITED`).

### S7. API y UI

S7.1 **API** (`N/flows/notification-flows.controller.ts`, ruta `store/notification-flows`, `ResponseService`, `VendixHttpException`):
| Método | Ruta | Permiso | DTO / respuesta |
|---|---|---|---|
| GET | `/` `?audience=admin\|customer` | `store:settings:read` | catálogo + efectivo + `locked`, `needs_attention`, `available_channels`, `whatsapp_connected` |
| PATCH | `/:flow_key` | `store:settings:update` | `UpdateNotificationFlowDto`: `enabled?`, `in_app?`, `sound?` (`'default'\|'none'\|UUID` activo), `email_enabled?`, `email_template_id?` (biblioteca de la tienda o null), `whatsapp_enabled?`, `whatsapp_template_id?`, `recipients?` (`roles` de la tienda, `user_ids` personal activo), `params?` (validados contra min/max del catálogo). Rechaza apagar un flujo con candado y activar WhatsApp sin requisitos (errores nuevos en `error-codes.ts`). |
| POST | `/bulk` | `store:settings:update` | `{ audience, module, patch }` con `patch` ⊂ `{enabled, in_app, sound, email_enabled}`; solo flujos de ese módulo y audiencia, omite candados |
| POST | `/:flow_key/test` | `store:settings:update` | `{ channel }` |
Todo con `store_id` del contexto (S1.16). Sonidos, plantillas, roles y conexión se leen de endpoints existentes (`/notification-sounds`, `store/email-template-library`, `store/whatsapp-templates`, `store/integrations/channels/whatsapp`, roles de tienda).

S7.2 **UI** (`FE/private/modules/store/settings/general/components/notification-flows/`), estándar copiado de **Mapeos contables de tienda** (`FE/private/modules/store/accounting/components/account-mappings/account-mappings.component.{ts,html}`, barra `.../shared/mapping-finder-bar.component.ts:30`, lógica `.../shared/accounting-finder.ts`):
- Página: dos pestañas internas «Notificaciones administrativas» / «Notificaciones a clientes» dentro de `app-settings-section`.
- Barra: `app-inputsearch` (filtrado en vivo por nombre, descripción y keywords, sin acentos) + `app-options-dropdown` combinables: módulo, canal activo (aplicación, correo, WhatsApp), estado (activos/inactivos), «Requiere atención»; botón limpiar; `app-empty-state` sin resultados.
- Resaltado: mover `highlightParts` (`accounting-finder.ts:18,24`) a `FE/shared/utils/highlight-parts.ts` y reusarlo en ambos.
- Grupos plegables por módulo con contador «Reservas y citas · 9 de 15 activas»; acciones por grupo (activar/desactivar, aplicar canal o sonido) con `app-confirmation-modal`.
- Fila: nombre, descripción, indicadores cortos (`app-icon` + `app-tooltip`) por canal activo, candado con explicación, badge «Requiere atención», `app-toggle` general. Detalle expandible: campana, sonido (`app-selector` + escuchar), correo (default / plantilla + vista previa + enlace a Marketing), destinatarios (roles y usuarios; informativo en flujos `targeted`), parámetros, WhatsApp (deshabilitado con «Conecta WhatsApp para usar este canal» y enlace a `/admin/integrations/channels`; plantillas aprobadas seleccionables, pendientes/rechazadas aparte deshabilitadas con estado; asignación de variables), «Enviar prueba».
- «Mostrar también módulos no activos»: visibilidad con la misma regla del menú (`FE/core/services/menu-filter.service.ts:206,547-601`, `industryAllowsKey` de `module-industries.ts`); con el interruptor, se ven deshabilitados.
- Preferencias generales (bloque en la sección administrativa): silenciar todos los sonidos, volumen general, sonido por defecto (el `sound_id` actual), notificaciones en este dispositivo y las preferencias personales actuales (sin cambio de comportamiento). SMS oculto (no envía).
- `app-automatic-email-templates-settings` se retira de la página cuando sus flujos estén en «Notificaciones a clientes» (sus datos son los mismos `template_assignments`). El modal de organización (`store-configuration-modal.component.ts:237`) mantiene el formulario de Preferencias generales.
- Solo iconos de `app-icon` registrados (`vendix-frontend-icons`), señales y `input()/output()` (`vendix-zoneless-signals`), sin emojis.

## Tasks

| ID | Fase | S# | Ruta | Estado | Commit |
|---|---|---|---|---|---|
| P1 | Catálogo único + modelo + migración | S3, S4, S5 | inline | hecho | 3fe8e0fe3, 9db69138e |
| P2 | Gate en hub, dispatcher, inserciones directas y correos al personal | S6.1, S6.2, S1.5, S1.15 | inline | hecho | 4e5819777 |
| P3 | Correo administrativo con plantilla y destinatarios | S6.2, S6.4, S1.3 | inline | hecho | 7d26f8aba |
| P4 | Sonido por flujo (payload SSE + frontend) | S6.3, S1.4 | inline | hecho | 0bfff9258 |
| P5 | Flujos a clientes, WhatsApp y «Requiere atención» | S6.4, S6.5, S1.6-S1.9 | inline | hecho | 5bc26c4eb |
| P5b | Plantilla en avisos obligatorios a clientes (enlace como variable obligatoria) | S1.6, S1.13, ticket §4.5 | inline | hecho | ver ESTADO.md |
| P6 | API de flujos (lectura, edición, grupo, prueba) | S7.1, S6.6, S1.10, S1.12, S1.13, S1.16 | inline | hecho | d6c9ee8dc |
| P7 | UI del módulo | S7.2, S1.1, S1.11, S1.14 | inline | hecho | ver ESTADO.md |
| P8 | Pruebas de regresión y verificación final | S1 completo | verificador independiente (subagente) + inline | hecho | 4a9c42884, c3fa3246b, 6d2958310, 7974d2915 y siguientes (ver ESTADO.md) |
| P9 | Días de anticipación del aviso de membresía por vencer | ticket §2.6, S1.15, S1.16 | inline | hecho | c76d03b69 |
| P10 | Umbral de stock bajo como parámetro del aviso (verificación final de §2.6) | ticket §2.6, S1.15 | inline | hecho | bebe55118 |

**P1 · Catálogo único + modelo + migración.** Skills: `vendix-notifications-system`, `vendix-prisma`, `vendix-prisma-migrations`, `vendix-prisma-scopes`, `vendix-naming-conventions`. Archivos: `N/flows/notification-flow-catalog.ts` (nuevo, 116 flujos + `NO_EMITTER_TYPES` + `CUSTOMER_IN_APP_TYPES`), `N/flows/notification-flow.types.ts`, `N/notification-catalog.ts` (deriva del nuevo), `SCH` (modelo + 2 valores de enum), `apps/backend/prisma/migrations/<ts>_notification_flows/migration.sql` (idempotente), registro del modelo en el scope de tienda. Specs: `N/flows/notification-flow-catalog.spec.ts` (S4.3), `N/notification-catalog.spec.ts` (debe seguir verde sin cambios de expectativa). Cerrado: specs verdes, `prisma validate`, migración idempotente revisada.

**P2 · Gate.** Skills: `vendix-notifications-system`, `vendix-multi-tenant-context`, `vendix-redis-quota` (caché). Archivos: `N/flows/notification-flow-policy.service.ts`, `N/notifications.service.ts`, `N/notification-dispatcher.service.ts`, `N/notifications.module.ts`, `pqr-notifications.listener.ts`, `accounting-entry-failures-alert.job.ts`, emisores con `flow_variant` (S6.2), los 4 correos al personal. Specs: `N/flows/notification-flow-policy.service.spec.ts` (defaults = hoy, bindings, flujo nuevo, fallo de lectura → default), `N/notifications.service.spec.ts` (apagado = sin fila/SSE/push; campana off; destinatarios por rol), `N/notification-dispatcher.service.spec.ts`. Tras tocar el módulo: `npm run prisma-singleton:audit`. Cerrado: sin override, un spec por tipo representativo demuestra INSERT+SSE idénticos a hoy.

**P3 · Correo administrativo.** Skills: `vendix-notifications-system`, `vendix-settings-system`. Archivos: `N/notification-deliveries.job.ts`, `N/notification-email.service.ts`, `N/flows/notification-flow-policy.service.ts`. Specs: `N/notification-deliveries.job.spec.ts` (plantilla de la tienda renderizada con variables; default sin plantilla; maestro `email_enabled=false` sigue mandando). Cerrado: specs verdes.

**P4 · Sonido por flujo.** Skills: `vendix-notifications-system`, `vendix-zoneless-signals`, `vendix-frontend-state`. Archivos: `N/notifications.service.ts` (`data.sound`), `FE/core/store/notifications/notifications.effects.ts`, `FE/core/services/notification-sound-player.service.ts`. Specs: backend `N/notifications.service.spec.ts` (sonido efectivo en payload: flujo, default, `none`, default nulo). Frontend: `tsc --noEmit` con cerrojo + lectura (S1.4 se demuestra en P8 en pantalla). Cerrado: specs y tsc verdes.

**P5 · Flujos a clientes + WhatsApp + Requiere atención.** Skills: `vendix-notifications-system`, `vendix-backend`, `vendix-error-handling`. Archivos: `BE/domains/store/template-flows/customer-flow-sender.service.ts` (nuevo, generaliza `template-dispatch.service.ts:111`), emisores de S3.3 (C1-C29) envueltos, `meta-whatsapp-inbound.service.ts`, `meta-whatsapp-embedded-signup.service.ts`, `whatsapp-channel-disconnect.ts`, listener de degradación en `N/flows/`. Specs: `customer-flow-sender.service.spec.ts` (apagado no envía; plantilla vs fijo; WA requisitos; degradación conserva correo), `notification-flow-attention.listener.spec.ts` (marca atención y avisa una vez). Cerrado: specs verdes; candados de C2, C3, C12, C15, C25, C26, C28, C29 probados.

**P6 · API.** Skills: `vendix-backend`, `vendix-permissions`, `vendix-validation`, `vendix-error-handling`. Archivos: `N/flows/notification-flows.controller.ts`, `N/flows/notification-flows.service.ts`, `N/flows/dto/*.ts`, `BE/common/errors/error-codes.ts` (o el archivo de códigos vigente). Specs: `notification-flows.service.spec.ts` (lectura por audiencia, candado rechaza apagar, WA sin requisitos rechaza, grupo solo su módulo, tienda A no ve/edita B), `dto/update-notification-flow.dto.spec.ts`, prueba con rate limit. Cerrado: specs verdes; curl con usuario seed contra `vendix_backend` (`how-to-test`).

**P7 · UI.** Skills: `vendix-frontend`, `vendix-frontend-standard-module`, `vendix-frontend-icons`, `vendix-panel-ui`, `vendix-ui-ux`, `vendix-zoneless-signals`, `vendix-angular-forms`, `vendix-frontend-modal`, `vendix-smart-search`. Archivos: componentes nuevos en `.../general/components/notification-flows/`, servicio `notification-flows.service.ts` del módulo, `notifications-settings.page.ts`, `notifications-settings-form.component.*` (queda como Preferencias generales), `FE/shared/utils/highlight-parts.ts` y `accounting-finder.ts` (usa el util). Verificación: `tsc --noEmit` con cerrojo; auditoría zoneless del repo; sin emojis (`grep`). Cerrado: compila y cumple S7.2.

**P8 · Pruebas y verificación final.** Verificador independiente (alto riesgo: gate en todas las tiendas, migración, WhatsApp a clientes). Rerun de todos los specs de P1-P6 uno por uno con cerrojo; probe de regresión S1.15: tienda sin filas en `store_notification_flows` emite los mismos tipos, destinatarios y canales que la base (`git show <base>:` del hub vs rama, mismo input); recorrido humano de la User story en el vhost cuando Playwright esté disponible. Cerrado: veredicto por S1.x.

### Matriz de trazabilidad

| Criterio | Fase | Spec / prueba que lo demuestra |
|---|---|---|
| S1.1 dos secciones | P7, P8 | tsc + recorrido UI paso 3 |
| S1.2 todo aviso aparece, agrupado, con descripción | P1, P2 | `notification-flow-catalog.spec.ts` (cobertura del enum, claves automáticas, sin duplicados); gate con fallback a default |
| S1.3 campana, sonido, correo default/plantilla, destinatarios (admin) | P3, P4, P6, P7, P8 | `notification-flows.service.spec.ts` (PATCH), `notification-deliveries.job.spec.ts`, `notifications.service.spec.ts` (destinatarios), `pqr-notifications.listener.spec.ts` y `accounting-entry-failures-alert.job.spec.ts` (correo de los emisores directos) |
| S1.4 suena el sonido del flujo; sin sonido o silencio no suena | P4, P8 | `notifications.service.spec.ts` (payload `data.sound`); recorrido UI paso 5 |
| S1.5 flujo desactivado: sin campana ni correo | P2, P3 | `notifications.service.spec.ts`, `notification-dispatcher.service.spec.ts` |
| S1.6 cliente: activar/desactivar y default o plantilla | P5, P6 | `customer-flow-sender.service.spec.ts` |
| S1.7 sin WhatsApp: deshabilitado con mensaje y enlace | P6, P7 | `notification-flows.service.spec.ts` (`whatsapp_connected=false`); UI paso 8 |
| S1.8 no activar WA sin plantilla aprobada y variables | P6 | `notification-flows.service.spec.ts`, `update-notification-flow.dto.spec.ts` |
| S1.9 plantilla no aprobada: deja WA, requiere atención, aviso, correo sigue | P5 | `notification-flow-attention.listener.spec.ts`, `customer-flow-sender.service.spec.ts` |
| S1.10 enviar prueba | P6 | `notification-flows.service.spec.ts` (test: correo/WA al solicitante, rate limit) |
| S1.11 búsqueda en vivo + filtros combinables | P7, P8 | tsc + recorrido UI paso 4 |
| S1.12 acciones por grupo con confirmación, solo ese grupo | P6, P7 | `notification-flows.service.spec.ts` (bulk) + modal de confirmación |
| S1.13 candado en críticos y obligatorios | P1, P5b, P6, P7 | catálogo (`lock`), `notification-flows.service.spec.ts` (rechazo), UI |
| Ticket §4.5 obligatorios: se puede elegir la plantilla de correo | P5b, P6, P7 | `notification-flow-catalog.spec.ts` (`required_variables`), `customer-flow-sender.service.spec.ts` (plantilla sin el token no reemplaza), `auth.service.spec.ts`, `service-sessions.access-email.spec.ts`, `pqr-email.service.spec.ts` |
| S1.14 solo módulos/industrias activos salvo interruptor | P7 | reutiliza regla de `menu-filter.service.ts`; recorrido UI |
| S1.15 tienda existente recibe lo mismo | P1, P2, P8 | `notification-flow-policy.service.spec.ts` (defaults = hoy), `notifications.service.spec.ts` (ninguna emisión del catálogo encola correo sin configuración), `notification-flow-catalog.spec.ts` (§7.2), probe diferencial de P8 (base vs rama, 4100 entradas idénticas) |
| S1.16 configuración por tienda | P1, P6 | `@@unique([store_id, flow_key])`; `notification-flows.service.spec.ts` (aislamiento A/B) |
| Ticket §2.6 parámetros propios del flujo | P1, P6, P7, P9, P10 | días de CxP, minutos de tarea y hora del resumen (P1, enlazados); `membership-expiry-notifier.job.spec.ts` (días de membresía por tienda, default 3), `notification-flows.service.spec.ts` (rango, escritura en su ajuste, umbral de stock decimal), `notifications-settings.dto.spec.ts`, `notification-flow-params.spec.ts` (frontend). Días de cartera: D63 |

### Veredicto P8 (2026-12-08)

Verificador independiente (solo lectura, todo el documento, base `13e1ef800`) más prueba diferencial propia. Con historia de usuario: como dueño de una tienda existente que no toca nada, sigo recibiendo exactamente los mismos avisos; como administrador que configura un aviso, lo que la pantalla deja encender sale de verdad.

| Criterio | Veredicto | Evidencia |
|---|---|---|
| S1.1 | Cumple en código; recorrido en pantalla pendiente | `notifications-settings.page.ts` (dos secciones); tsc y `ngc strictTemplates` de P7 |
| S1.2 | Cumple | `notification-flow-catalog.spec.ts` (enum completo, claves automáticas, variantes escritas); B2 corregido |
| S1.3 | Cumple (tras B2) | PATCH y bulk; correo de PQR y alerta contable conectado (6d2958310) |
| S1.4 | Cumple en código; sonido en pantalla pendiente | `sound` en el SSE del hub y del despachador; `playSound$` con `sound_muted` |
| S1.5 | Cumple | hub, despachador, PQR, alerta contable y correos al personal |
| S1.6 | Cumple | `customer-flow-sender.service.spec.ts` |
| S1.7 | Cumple en código; pantalla pendiente | detalle del aviso: canal deshabilitado, mensaje y enlace |
| S1.8 | Cumple | `notification-flows.service.spec.ts`, `update-notification-flow.dto.spec.ts` |
| S1.9 | Cumple | `notification-flow-attention.listener.spec.ts`, `customer-flow-sender.service.spec.ts` |
| S1.10 | Cumple con el alcance de D43 | prueba al solicitante; sin prueba en flujos cuyo correo arma su emisor (D59) |
| S1.11 | Cumple en código; pantalla pendiente | `notification-flow-finder.spec.ts` |
| S1.12 | Cumple | bulk por audiencia y módulo; `app-confirmation-modal` |
| S1.13 | Cumple | gate, API y bulk respetan candados |
| S1.14 | Cumple en código; pantalla pendiente | `MenuFilterService.canSeeKey` |
| S1.15 | Cumple (tras F0 y B1) | probe diferencial base vs rama: 4100 entradas idénticas (fila, SSE salvo el campo `sound`, push, cola de correo, resultados) |
| S1.16 | Cumple | overrides por `(store_id, flow_key)`, API con `StorePrismaService`, validación de plantillas, roles y personas por tienda |

Bloqueantes encontrados y corregidos: F0 (prueba diferencial) correo a todo el personal en `createAndBroadcast` de tipos con correo por persona; B1 (verificador) «Enviar pre-check-in» no salía con el recordatorio automático apagado; B2 (verificador) el correo de `pqr_new`, `pqr_update` y `accounting_entry_failures` se guardaba pero no salía. No verificable sin entorno: recorrido humano en el vhost (Playwright MCP sin conexión y servidores de desarrollo prohibidos por el encargo) y `curl` con el usuario seed contra un backend con este código.

### Riesgos

- Gate en `createAndBroadcast`: un error de lógica silencia avisos en todas las tiendas. Mitigación: lectura fallida = default; spec de equivalencia; verificador en P8.
- Caché por tienda desfasada tras guardar (60 s máx.): invalidación explícita al PATCH/bulk.
- Variantes (`flow_variant`) mal etiquetadas caen al flujo base: aceptable (mismo comportamiento de hoy).
- Correo administrativo nuevo a destinatarios por rol puede multiplicar envíos: la cola existente deduplica por `dedupe_key`.
- Webhook de Meta con nombre/idioma en vez de id (`meta-whatsapp-inbound.service.ts:459`): la degradación busca flujos por `template_id` de la fila actualizada.
- `@vendix/shared-types` resuelve al repo principal: no tipar el contrato en `libs/shared-types`; el DTO de respuesta vive en backend y una interfaz local en el frontend.
- Anti-spam de 30 s del reproductor puede silenciar un segundo aviso cercano (comportamiento actual).
- Frontend sin runner permitido (`ng test` prohibido): la lógica pura (filtros, resaltado) queda en funciones sin Angular, revisadas por tsc y por el recorrido de P8.

### Decisiones tomadas

(Las fases siguientes registran aquí cada decisión nueva con fecha y fase.)

- D12 (2026-12-08, P1) Claves únicas entre audiencias: la fila de override es única por `(store_id, flow_key)`, así que los flujos de cliente que comparten aviso con uno administrativo llevan prefijo: `customer_scheduled_order_reminder`, `customer_credit_installment_reminder`.
- D13 (2026-12-08, P1) Se añade el flujo de cliente `payment_received_in_app` («Recibimos tu pago», `notifications-events.listener.ts:444`, `notifyOrderCustomer`), que faltaba en S3.3. Total: 87 administrativos + 30 a clientes = 117. Los avisos en campana al cliente que reutilizan un tipo administrativo (`order_status_change`, `payment_received`) se distinguen por la variante `customer`, que P2 añade en `notifyOrderCustomer`.
- D14 (2026-12-08, P1) No se crea `CUSTOMER_IN_APP_TYPES`: los tres `booking_reschedule_*` son `match` de sus flujos de cliente y el spec de cobertura los cuenta ahí.
- D15 (2026-12-08, P1) `requires` queda en `module_keys` por grupo (`NOTIFICATION_FLOW_MODULES`), con override por flujo: la industria ya la resuelve `module-industries.ts` sobre esas claves, igual que el menú. Un campo `industries` sería un segundo criterio sin uso. El spec exige que toda clave exista en `MODULE_INDUSTRIES`.
- D16 (2026-12-08, P1) `enabled_binding` solo donde el setting decide únicamente ese aviso: `notifications.low_stock_alerts` y `hospitality.guest_email_confirmation|pre_arrival|post_stay`. `credit_reminders.enabled`, `scheduled_orders.enabled`, `cash_register.blind_close` y la configuración del RNT gobiernan la función entera (o el aviso al cliente y al personal a la vez): no se enlazan; el flujo es un interruptor adicional que se combina con ellos (AND), así nada cambia sin override.
- D17 (2026-12-08, P1) Las variables de plantilla se declaran por grupo (`variable_groups`) sobre el catálogo compartido `WA_TEMPLATE_TOKENS`, más el grupo `notification` (título, detalle, enlace y fecha del aviso) para avisos al personal. No se duplica la lista token/etiqueta/ejemplo.
- D18 (2026-12-08, P1) El spec de cobertura lee `notification_type_enum` de `prisma/schema.prisma` del worktree, no del cliente Prisma generado (vive en el repo principal y puede ir desfasado). Los tipos sin emisor se verifican así: ningún archivo emisor contiene el literal del tipo, o (si solo hay listener) nadie emite su evento.
- D19 (2026-12-08, P1) WhatsApp se ofrece en flujos de cliente sin candado con cliente identificado; los candados legales o de acceso son solo correo, salvo `service_reminder` (envío manual). Todo WhatsApp arranca apagado: donde existe, lo decide `template_assignments`.
- D20 (2026-12-08, P1) `notification_flow_attention` no lleva candado (no está en D8). El parámetro `daily_digest_hour` se muestra en el resumen diario de tareas y en rutas pendientes de cierre con la aclaración de que es compartido (un solo setting).
- D21 (2026-12-08, P1) Verificación en esta Mac: ts-jest con chequeo de tipos y `tsc` del backend completo se quedan sin memoria (también con specs ajenos al cambio). Los specs corren con una config temporal de jest fuera del worktree (`isolatedModules`, mismo `jest.setup.ts`) y el tipado con `tsc` acotado a los archivos tocados contra un cliente Prisma generado en un directorio temporal desde el esquema del worktree (el cliente del repo principal no se toca).
- D22 (2026-12-08, P2) Destinatarios por id de rol, no por nombre: `recipients = { role_ids: number[], user_ids: number[] }` (los nombres de rol se repiten entre organizaciones). Solo se ajustó el comentario del esquema (columna Json, sin migración). Se resuelven con `NotificationRecipientsService.userIdsByRoles` (rol asignado a la tienda o a toda su organización y vínculo con la tienda) y luego `classify` descarta a quien no sea personal activo.
- D23 (2026-12-08, P2) Un flujo sin campana configurable (`email_only`: resumen diario de tareas) conserva la fila de campana que su emisor escribe hoy (el despachador siempre la creaba); solo el interruptor general la apaga.
- D24 (2026-12-08, P2) El correo de `fiscal_scope_changed` va a los administradores de la organización: sale salvo que todas las tiendas activas de la organización lo hayan apagado; una organización sin tiendas activas lo sigue recibiendo.
- D25 (2026-12-08, P2) Inserciones directas: PQR (`pqr_new`, `pqr_update`, dirigidos) solo consultan la campana del flujo; la alerta contable (difundida) consulta la campana y, si la tienda eligió destinatarios, se entrega por el hub (`createAndBroadcast` → despachador). El feed de plataforma de PQR no es un flujo de tienda.
- D26 (2026-12-08, P2) En un flujo dirigido con la campana apagada, el correo permitido se encola sin fila de campana (`notification_id` nulo, clave `notice:<uuid>`). `user-reminder-due` reintenta solo ante `failed`; correo del flujo apagado se reporta como `store_disabled`.
- D27 (2026-12-08, P2) P2 no añade `flow_key` ni `sound` a `data`: la fila y el SSE quedan idénticos a hoy salvo `flow_variant` en los emisores que comparten tipo. El sonido en el payload es P4 y el correo de difundidos con `email_enabled` (y plantillas) es P3; P2 ya calcula ambos en el gate (`sound_id`, `email_enabled`).
- D28 (2026-12-08, P3) El catálogo declara quién envía el correo de cada flujo (`email_sender`): `hub` (cola `notification_deliveries`) o `emitter` (el emisor ya manda el suyo: `reminder_due`, `workflow_step_notice`, `fiscal_scope_changed`, `cash_blind_close_email` y todos los flujos de cliente). El gate expone `hub_email = email_enabled && email_sender === 'hub'`; así encender el correo de un flujo con emisor propio nunca lo duplica.
- D29 (2026-12-08, P3) Tipos con interruptor de Correo por persona (tareas CRM, resumen diario, rutas): tienda Y persona, como hoy. Los demás (difundidos y dirigidos de mesa, reparto, reservas) no tienen ese interruptor: si la tienda enciende el correo del flujo, llega a cada destinatario del personal (todo el personal activo o los elegidos). El maestro `notifications.email_enabled=false` sigue mandando sobre todo, al encolar y al enviar.
- D30 (2026-12-08, P3) Plantilla administrativa: `template_assignments(scope='notification_flow', scope_ref=flow_key, channel='email')`, renderizada con `EmailTemplateSender.render` y las variables `notification.title|body|url|date` (fecha en la zona horaria de la tienda) más `store.*`. Plantilla no usable (apagada, borrada, inactiva, de otra tienda) = correo por defecto, sin reintento; error del proveedor = reintento de la cola. La fila de entrega guarda `flow_key` y la cola revalida el flujo al enviar; filas antiguas sin `flow_key` se resuelven por su tipo.
- D31 (2026-12-08, P3) Specs con la config versionada `apps/backend/jest.isolated.config.js` (`isolatedModules`), node de nvm; `tsc` acotado a los archivos tocados contra un cliente Prisma generado en un temporal fuera del worktree (borrado al terminar).
- D32 (2026-12-08, P4) El sonido viaja como campo propio del evento SSE (`sound: { id }`, `SseNotificationPayload.sound`), no dentro de `data`: la fila de la campana queda idéntica a hoy y el historial cargado no lo necesita (solo suena lo que llega en vivo). Ajusta S6.3, que decía `data.sound`.
- D33 (2026-12-08, P4) Navegador: sonido del evento si viene; sin el campo (emisores que empujan SSE por su cuenta, como mesas) el de la tienda, igual que hoy. `sound_muted` y `sound_volume` de la tienda mandan; un sonido de flujo que ya no está en el catálogo cae al de la tienda. `preview()` del reproductor (botón «Escuchar») se añade en P7, donde se usa, para no dejar código sin uso.
- D34 (2026-12-08, P5) El catálogo declara `templates` (la tienda puede cambiar el mensaje por su plantilla). Personal: solo si el hub envía el correo (`email_sender='hub'`). Clientes: sí, salvo los candados cuyo contenido es un enlace de acceso, un texto legal o un adjunto (verificación, recuperación, factura, PQR recibida/respuesta, credenciales de membresía, sesión de servicio), que en esta fase conservan su correo de siempre; `service_reminder` (candado por envío manual) conserva sus plantillas. `data_collection_form` queda sin plantilla y sin WhatsApp: el enlace del formulario no es una variable. El ticket (§4.5) pide poder elegir plantilla también en los obligatorios: queda como P5b, con el enlace como variable obligatoria (`required_tokens`), así una plantilla sin el enlace nunca reemplaza el correo.
- D35 (2026-12-08, P5) `CustomerFlowSenderService.send` es la única salida de los mensajes a clientes y reemplaza `TemplateDispatchService.dispatchAutomaticEmail` (borrado). Las plantillas siguen en su scope de siempre (`automatic_email`, `order_event`); los flujos sin scope previo usan `notification_flow:<clave>`. El `source` del envío no cambia, así la deduplicación de WhatsApp de 24 h es la misma. Los candados sin plantilla (D34) no se envuelven: el gate los da siempre encendidos y su emisor no cambia.
- D36 (2026-12-08, P5) WhatsApp efectivo = flujo encendido, la tienda no lo apagó (`whatsapp_enabled=false`), sin «Requiere atención» y con su asignación de WhatsApp encendida (la fuente de hoy). Al enviar se revalida número conectado y plantilla `APPROVED`; la completitud de variables se valida al activar (P6), no al enviar: hoy una variable sin asignar sale con su ejemplo y bloquearla cambiaría tiendas existentes. Con el número desconectado el mensaje ya no se encola para fallar en el worker: se omite y se marca atención (el cliente no nota diferencia).
- D37 (2026-12-08, P5) Degradación (S1.9): la disparan el webhook de estado de plantilla (todo estado distinto de `APPROVED`), la sincronización manual (aprobada que deja de estarlo o se borra en Meta), la desconexión por `account_update`, la desconexión manual y el propio envío. El listener marca (`needs_attention`, motivo, desde) con un `updateMany` condicional, así el mismo flujo y motivo nunca avisa dos veces (y un `create` concurrente cae en el índice único); no marca flujos apagados ni con su WhatsApp apagado. Un solo aviso `notification_flow_attention` por evento lista los flujos nuevos («y N más») con ruta a Configuración, Notificaciones. Al re-aprobar o reconectar no se reactiva solo (D9): lo limpia la edición del flujo (P6).
- D38 (2026-12-08, P5) En los flujos de cliente con candado el gate fuerza también el correo (S1.13: el envío no se apaga). Los tickets PQR de plataforma (sin tienda) no tienen flujo y su correo sale como hoy. En los mensajes al huésped, flujo o correo apagado deja el registro del envío, así el cron no lo reintenta en cada vuelta.
- D39 (2026-12-08, P5b) Plantilla en los obligatorios (§4.5): el catálogo declara `required_variables` (token, etiqueta, ejemplo) con el dato que solo conoce el emisor y que toda plantilla del flujo debe usar; el emisor lo pasa en `context.extra` y `CustomerFlowSenderService` lo exige siempre (`required_tokens`), sumado a los que pida el emisor. Una plantilla sin el token no sale (`missing_required_token`) y sale el correo de siempre, así el candado nunca pierde su contenido. Cubiertos: recuperación de contraseña del cliente (`account.reset_url`), acceso a la sesión de servicio (`service_session.url`, la fila de entrega registra el envío de la plantilla), acuse de PQR (`pqr.ticket_number`) y respuesta a la PQR (`pqr.ticket_number`, `pqr.response`; tickets de plataforma sin tienda, igual que hoy). Conservan su correo sin plantilla: verificación de correo (Vendix la envía sin tienda: el reenvío público busca la cuenta por correo y un cliente puede comprar en varias tiendas; el registro de cliente no la envía), factura electrónica (adjuntos PDF/XML) y credenciales de membresía (imagen QR o PIN). Las variables obligatorias se listan con las del flujo para el editor (P6/P7); la validación al asignar una plantilla sin el token corresponde a P6. Sin asignación de plantilla todo sale igual que hoy.
- D40 (2026-12-08, P6) La API (`flows/notification-flows.{controller,service}.ts`) vive en `NotificationsModule` porque usa el correo y los destinatarios del hub; `NotificationFlowsModule` sigue siendo solo el gate liviano. Los valores enlazados a un setting (`enabled_binding`, `params[].binding`) se escriben en su ruta del JSON de `store_settings` (lectura, cambio de esa sola clave, escritura) y no por `SettingsService.updateSettings`, que reemplaza la sección entera y traería un ciclo de módulos. `sound: 'default'` se guarda como nulo (fila dispersa).
- D41 (2026-12-08, P6) WhatsApp de un flujo «encendido» = asignación de WhatsApp encendida, la tienda no lo apagó y sin «Requiere atención». Toda edición que toque WhatsApp (encender, apagar o cambiar plantilla) limpia la atención: la persona lo revisó (D9, D37). Encender revalida número conectado, plantilla `APPROVED` que Vendix puede enviar, todas sus variables asignadas a un dato del flujo (las mismas casillas que llena el emisor, `buildWaTemplateSendParameters`) y las variables obligatorias. La asignación de variables se edita en la plantilla (`variable_bindings`, D5) con su endpoint actual; la API solo valida. Al asignar una plantilla de correo se exige que sea de la biblioteca de la tienda y que use las variables obligatorias del flujo (D39).
- D42 (2026-12-08, P6) Acciones por grupo: cada campo se aplica solo donde el flujo lo admite; nunca apagan un flujo con candado ni su campana (queda en `skipped`), pero sí le aplican sonido o correo (ticket §2.7); el sonido solo va a flujos del personal con campana. La respuesta lista `updated` y `skipped`.
- D43 (2026-12-08, P6) «Enviar prueba» va al usuario que pide (su correo y `users.phone`) con los ejemplos de las variables del flujo, con la plantilla de la petición (elección aún sin guardar) o la guardada. Correo a clientes: exige plantilla, porque el correo por defecto lo arma cada emisor con datos reales. Correo al personal: solo flujos cuyo correo envía el hub; respeta el maestro `notifications.email_enabled` (`store_disabled`). La prueba de WhatsApp usa un `source` único para que el guardia de duplicados de 24 h no la trague. Freno de 30 s por persona y tienda con el helper compartido con «Mis notificaciones» (`notification-test-cooldown.ts`, clave propia).
- D44 (2026-12-08, P6) Destinatarios válidos: roles visibles para la tienda (`buildRoleVisibilityWhere`: sistema, organización y esta tienda) salvo `customer`, y personas que `classify` reconoce como personal activo de la tienda. Ambas listas vacías o `null` = los destinatarios de hoy. La verificación con `curl` contra `vendix_backend` no aplica en esta fase: el contenedor corre el código del repo principal y las reglas del encargo prohíben levantar servidores; queda para el recorrido de P8.
- D45 (2026-12-08, P7) Ajustes enlazados en la pantalla: la vista expone `enabled_setting` y `params[].setting` (ruta `<sección>.<campo>`; `binding` sigue oculto). Tras guardar un aviso, la pantalla copia esos valores en la sección local de `GeneralSettingsStore` (`syncPersistedSetting`, sin marcar cambios pendientes), porque «Guardar Cambios» reenvía la sección entera y si no devolvería el valor anterior. Por lo mismo, Preferencias generales emite la sección completa (lo guardado más los campos del formulario, `getRawValue`): las claves que ya no están en el formulario (SMS, alertas, días, `sound_id` silenciado) no se pierden.
- D46 (2026-12-08, P7) Preferencias generales conserva: avisos en este dispositivo, preferencias personales (sin cambio), silenciar, sonido por defecto, volumen y el maestro de correos al personal. Salen del formulario: SMS (no envía, D4), stock bajo y pedidos con correo y teléfono (campos muertos), días de CxP, minutos de tarea y hora del resumen (parámetros de su aviso) y el interruptor de stock bajo (lo decide el aviso por `enabled_binding`). El modal de configuración de tiendas de la organización usa el mismo formulario y deja de mostrarlos; se editan en la tienda (configuración por tienda).
- D47 (2026-12-08, P7) Módulos activos (S1.14): misma regla del menú, `MenuFilterService.canSeeKey` sobre los `module_keys` del aviso, sin la capa personal (cuenta lo que la tienda tiene activo: `panel_ui` de tienda e industria). Sin claves = siempre visible. Con «Mostrar también módulos no activos» se ven atenuados, con «Módulo no activo», sin abrir ni cambiar.
- D48 (2026-12-08, P7) Cada cambio de un aviso se guarda al instante (PATCH) con estado optimista y vuelta al anterior si el servidor lo rechaza (el mensaje del error sale en un aviso). Destinatarios y parámetros llevan su propio botón (varias pulsaciones son un cambio). Acciones por grupo: selector de acción y confirmación que dice cuántos avisos del módulo cambian (todos los del módulo, no solo los filtrados) y que los candados no se apagan; después se recarga la lista.
- D49 (2026-12-08, P7) WhatsApp en el detalle: solo plantillas aprobadas y enviables en el selector; las demás aparte, deshabilitadas, con su estado. Las variables se muestran con el dato del aviso que las llena (o una advertencia si la plantilla usa un dato que el aviso no tiene) y se asignan en la plantilla (D41), con enlace. Sin número conectado: canal deshabilitado, «Conecta WhatsApp para usar este canal» y enlace a `/admin/integrations/channels`.
- D50 (2026-12-08, P7) El aviso «Requiere atención» abre `/admin/settings/general/notificaciones?seccion=clientes`, que muestra directamente «Notificaciones a clientes».
- D51 (2026-12-08, P7) Se retira `app-automatic-email-templates-settings` de la página y del código: sus nueve correos son flujos de cliente con la misma asignación `automatic_email`. La vista previa del correo es la de la biblioteca de Marketing (datos de ejemplo). Verificación del frontend sin `ng test` (prohibido): la lógica pura (`notification-flow-finder.spec.ts`) corre con jest aislado en una config temporal y las plantillas con `ngc` (`strictTemplates`) acotado a las páginas tocadas.
- D52 (2026-12-08, P8) `createAndBroadcast` encola el correo del flujo solo para tipos sin interruptor de Correo por persona. Los tipos con ese interruptor (tareas CRM, rutas) tienen el correo «permitido» por defecto (D7) porque cada persona decide; mandarlo a todo el personal desde un aviso difundido nunca ocurría antes. Lo encontró la prueba diferencial (base vs rama).
- D53 (2026-12-08, P8) `CustomerFlowSenderService.send({ manual: true })`: un envío que una persona pide en el momento («Enviar pre-check-in») ignora los interruptores del flujo para el correo (plantilla o el de siempre), como antes. Con el flujo apagado por su ajuste, también sale el WhatsApp asignado (la base mandaba toda asignación habilitada de `automatic_email`), salvo que la tienda haya apagado el WhatsApp del flujo o este requiera atención. El interruptor del flujo gobierna los envíos automáticos.
- D54 (2026-12-08, P8) Emisores directos con correo del flujo: PQR (`pqr_new`, `pqr_update`) y la alerta contable encolan con `NotificationDispatcher.queueBroadcastEmail` solo si la tienda encendió el correo; `user_ids` limita el correo a las personas que el emisor ya eligió (los administradores de la PQR), siempre filtradas por personal activo de la tienda. La alerta contable cuenta también el último correo encolado del flujo en su antirruido (con la campana apagada no queda fila). `PqrModule` importa `NotificationsModule` (sin ciclo).
- D55 (2026-12-08, P8) La caché del gate (60 s) no se invalida al guardar Preferencias generales (sonido por defecto) ni ajustes enlazados desde otras pantallas: hasta 60 s con el valor anterior. La API de flujos sí invalida. Conectar `SettingsService` con el gate acoplaría módulos por un desfase acotado.
- D56 (2026-12-08, P8) Gate ilegible (base caída): defaults del catálogo con sonido nulo. Si la base no responde, la fila de la campana tampoco se escribe, así que no se agrega un camino especial.
- D57 (2026-12-08, P8) La alerta contable con destinatarios elegidos sale por el hub, que no lleva `severity`: esas filas quedan con la severidad por defecto. Solo pasa si la tienda elige destinatarios; sin configuración la fila es la de siempre (`warning`).
- D58 (2026-12-08, P8) §7.2 «flujos nuevos a clientes apagados»: el spec del catálogo congela la lista de flujos a clientes que ya se envían y exige `defaults.enabled=false` a cualquier otro.
- D59 (2026-12-08, P8) S1.10 cubre lo que D43 definió: sin «Enviar prueba» en flujos a clientes sin plantilla ni en correos al personal que arma su emisor (`reminder_due`, `workflow_step_notice`, `fiscal_scope_changed`, `cash_blind_close_email`), porque su contenido depende de datos reales.
- D60 (2026-12-08, P8) Verificación de P8 sin entorno: specs uno a uno con cerrojo y config temporal fuera del worktree (simula `nodemailer`, `mailparser`, `@aws-sdk/client-sns|sqs`), `tsc` acotado a los 91 archivos `.ts` del backend que toca la rama contra un cliente Prisma temporal, probe diferencial en un directorio temporal (no se commitea). El recorrido en pantalla y `curl` quedan para QA con entorno.
- D61 (2026-12-08, P9) Días de anticipación de «Membresía por vencer» (§2.6): ajuste `notifications.membership_expiring_days` (1-30, default 3 = la ventana fija anterior), parámetro «Anticipación del aviso» del aviso. Mínimo 1: para no avisar se apaga el aviso (un 0 sería un segundo interruptor). Valor ausente o inválido = 3 con `notificationFlowParamValue`, el mismo valor en pantalla y en el job. El job busca las tiendas con membresías activas dentro del máximo (30 días), lee sus ajustes una vez y consulta cada tienda con su propia ventana: el tope de 500 por corrida solo cuenta membresías que de verdad vencen, así una tienda con 30 días no desplaza a una con 3. El antirruido por membresía y `period_end` no cambia: cambiar los días no reenvía avisos; al ampliarlos, las que entran a la ventana avisan en la corrida siguiente.
- D62 (2026-12-08, P10) Umbral de stock bajo (§2.6, hallado en la verificación final tras P9): parámetro del aviso «Stock bajo» enlazado a `inventory.low_stock_threshold`, el ajuste que ya usan la notificación y los listados de Inventario para productos sin punto de reorden ni stock mínimo (default 10; no tenía edición en el panel de la tienda). Tipo de parámetro nuevo `decimal` porque el DTO de inventario admite decimales: la pantalla muestra el valor real. Tope 1 000 000 solo en esta pantalla y en la API (el DTO de inventario no tiene máximo y no se toca); un valor guardado por encima, posible solo desde el súper admin, se mostraría como 10. Una sola regla de valor válido: `isNotificationFlowParamValue` (vista, API, job) y `notificationFlowParamError` (frontend).
- D63 (2026-12-08, P10) Días de cuentas por cobrar (§2.6): sin parámetro nuevo. Los recordatorios de cuotas a crédito son una lista de reglas por tienda (`credit_reminders.reminders[].days_before`) que se edita en Configuración → Venta → Ventas a crédito, y el aviso «Cuota de crédito por vencer» lo dice en su descripción. Un parámetro entero único no representa la lista y le daría un segundo hogar.
- D64 (2026-12-08, r1 H1) Los ecos de mesa para el comensal (`item_added`, `guest_count_changed`, `bill.requested`, `payment.pending`, `payment.confirmed`) salen del stream de la campana del personal (backend `isStaffBellEvent`, frontend `isBellNotificationEvent`). Su lado del personal ya es un aviso gobernado (`table_request_bill`, `table_payment_pending`, `table_payment_confirmed`) o telemetría del plano; antes la campana mostraba el eco y sonaba con el sonido por defecto aunque el flujo estuviera apagado o sin sonido. Diferencia observable para una tienda sin configurar: deja de ver el eco duplicado junto al aviso real; el aviso real no cambia.
- D65 (2026-12-08, r1 H2) Deduplicación de jobs sin fila de campana: `createAndBroadcast(..., { dedupe_key })` usa una clave estable del emisor como `dedupe_key` de la cola de correo (única por persona): membresía y fin de periodo, año del RNT, comprobante y día del recordatorio de revisión. Las filas de correo sin campana guardan `payload.data` para que el job fiscal respete su ventana de repetición. Con la campana encendida nada cambia.
- D66 (2026-12-08, r1 H5) El gate suelta su caché cuando `SettingsService` guarda, restablece o aplica una plantilla (evento `store_settings.updated`). El ajuste enlazado que escribe la pantalla de flujos bloquea la fila de `store_settings` (`FOR UPDATE`) antes de fusionar. Queda fuera: el PATCH general sigue reescribiendo el JSON completo sin bloqueo (comportamiento previo de `SettingsService`); la pantalla lo cubre con `syncPersistedSetting`.
- D67 (2026-12-08, r1 H6) `update` y `bulk` escriben plantilla, ajuste y fila en una sola transacción; la fila se guarda con `upsert` por `(store_id, flow_key)`. `TemplateAssignmentsService.upsert` acepta la transacción del llamador; dentro de ella una carrera de doble clic aborta el guardado entero en vez de recuperarse.
- D68 (2026-12-08, r1 H4) «Enviar prueba» del correo por defecto con datos de ejemplo queda fuera: cada emisor arma ese correo con datos reales y no hay un render de muestra común. El detalle muestra «Probar correo» en todo aviso con correo y, si no se puede probar, el motivo. Pendiente de confirmación de producto.
- D69 (2026-12-08, r1 H3, H7) Sin cambio de código: las plantillas por producto se configuran en el producto, no son flujos del módulo, y el envío de WhatsApp ya descarta una plantilla no aprobada (`whatsapp-template.sender.ts:87`); los ítems del mínimo del ticket sin emisor quedan como trabajo futuro (S3.3). Ambos pendientes de aceptación explícita de producto.

## Log

- L1 (2026-12-08) Pedido original: «Fase P0 — Inventario y plan ODD de QUI-1196 (módulo de notificaciones por flujo)… Escribir y commitear el plan ODD `odd/tasks/notificaciones-por-flujo.md` … sin código de producto todavía.» Ticket fuente: `TICKET.md` del encargo.
- L2 (2026-12-08) P0: inventario con 4 exploradores read-only + verificación propia por `grep`. El plan previo `odd/tasks/recordatorios-notificaciones.md` no existe en el repo (purgado); su resultado vive en código (`notification-catalog.ts`, dispatcher, `notification_deliveries`, reminders) y se reutiliza.
- L3 (2026-12-08) Decisiones de P0 (conservadoras, sin cambio para tiendas existentes):
  - D1 Modelo: tabla `store_notification_flows` con overrides dispersos; sin backfill; defaults calculados reproducen hoy (S5).
  - D2 Los 16 tipos del enum sin emisor no se muestran ni se inventan emisores; solo se crea `notification_flow_attention` (S1.9).
  - D3 Settings con fuente actual (`low_stock_alerts`, `ap_due_soon_days`, `task_due_soon_minutes`, `daily_digest_hour`, hotelería, reglas de recordatorios) siguen siendo la fuente; el flujo los lee y escribe por `binding`.
  - D4 Campos muertos (`sms_enabled`, `new_order_alerts`, correos y teléfonos de alertas) se ocultan, no se borran ni se cablean. SMS oculto porque no envía.
  - D5 Plantillas de flujo reutilizan `template_assignments` (nuevo scope `notification_flow`); bindings de variables WA a nivel de plantilla (`variable_bindings`).
  - D6 Sonido «por defecto» = `notifications.sound_id` actual; nulo = sin sonido, como hoy.
  - D7 Correo de flujos personales (CRM, rutas, recordatorios, Flujos) queda «permitido» a nivel tienda y cada persona decide, como hoy; broadcasts con correo apagado.
  - D8 Candados: críticos de cuenta (filas 77-81) y obligatorios de cliente C2, C3, C12, C15, C25, C26, C28, C29.
  - D9 Al re-aprobarse una plantilla o reconectar WhatsApp, el flujo no se reactiva solo.
  - D10 Visibilidad por módulo/industria solo en UI con la regla del menú; el gate no bloquea emisiones por módulo.
  - D11 «Nueva orden separable por canal»: un flujo `new_order` con parámetro multiselección de canal de venta (default todos) en P2 si `data` trae el canal; si no, queda como un solo flujo y se registra.
- L4 (2026-12-08) P1 hecho: `notification-flow-catalog.spec.ts` 26/26 y `notification-catalog.spec.ts` 14/14 en verde; comparación diferencial del catálogo por persona contra la base (tipos, grupos, orden por grupo y `resolveEffectiveChannels`) idéntica; `prisma validate` y `migration-lock-audit` OK; `tsc` acotado a los archivos tocados sin errores. `my-notifications.service.spec.ts` no corre en esta Mac (`nodemailer` ausente del `node_modules` compartido). Decisiones D12-D21.
- L5 (2026-12-08) P2 hecho (4e5819777): gate `NotificationFlowPolicyService` cableado en `createAndBroadcast`, `NotificationDispatcher`, PQR, alerta contable y los 4 correos al personal; `flow_variant` en los emisores que comparten tipo. Specs uno a uno con cerrojo, en verde: `notification-flow-policy.service.spec.ts` (121), `notifications.service.spec.ts` (27), `notification-dispatcher.service.spec.ts` (19), `notification-recipients.service.spec.ts` (11), `notification-flow-catalog.spec.ts` (27, nueva garantía: toda variante tiene emisor), `notification-catalog.spec.ts` (14), `notifications-events.listener.spec.ts` (30), `pqr-notifications.listener.spec.ts` (8), `accounting-entry-failures-alert.job.spec.ts` (9), `cash-session-blind-close-email.listener.spec.ts` (13), `fiscal-scope-events.listener.spec.ts` (4, nuevo), `user-reminder-due.job.spec.ts` (14), `workflow-email.service.spec.ts` (5), `workflow-insights.service.spec.ts` (41), `workflow-limits.service.spec.ts` (24), `workflow-ai.service.spec.ts` (29), `document-expiry.service.spec.ts` (9), `reservation-deposits.service.spec.ts` (93), `rental-prepay.service.spec.ts` (76). Los que importan `EmailService` corrieron con un stub de `nodemailer` en una config temporal fuera del worktree (paquete ausente del `node_modules` compartido). `prisma-singleton:audit` OK. `tsc` acotado a los 34 archivos tocados contra un cliente Prisma temporal: 0 errores propios (solo `nodemailer` ausente). Decisiones D22-D27.
- L6 (2026-12-08) P3 hecho (7d26f8aba): correo administrativo por flujo (difundidos y destinatarios elegidos) con plantilla de la tienda o correo por defecto; la cola revalida flujo y maestro. Specs uno a uno con cerrojo, en verde: `notification-dispatcher.service.spec.ts` (26), `notification-deliveries.job.spec.ts` (14), `notification-email.service.spec.ts` (6, nuevo), `notifications.service.spec.ts` (31), `notification-flow-policy.service.spec.ts` (127), `notification-flow-catalog.spec.ts` (28), `notification-recipients.service.spec.ts` (12), `notification-catalog.spec.ts` (14). Garantía S1.15: sin override el hub solo encola correo de los tipos que ya lo enviaban por persona (spec del gate) y ningún representativo difundido encola correo (spec del hub). `tsc` acotado: 0 errores propios (solo `nodemailer` y `@aws-sdk/client-sns` ausentes del `node_modules` compartido). `prisma-singleton:audit` OK. Decisiones D28-D31.
- L7 (2026-12-08) P4 hecho (0bfff9258): sonido efectivo del flujo en el evento SSE difundido y dirigido; el efecto `playSound$` lo usa con caída al sonido de la tienda. Specs uno a uno con cerrojo, en verde: `notifications.service.spec.ts` (35: sin configuración el SSE lleva el sonido de la tienda; flujo propio, «Sin sonido», «Por defecto», tienda sin sonido; la fila no cambia), `notification-dispatcher.service.spec.ts` (28). `tsc --noEmit -p apps/frontend/tsconfig.app.json`: solo 3 errores de `grapesjs` ausente del `node_modules` compartido (archivo no tocado). `tsc` acotado del backend: 0 errores propios. S1.4 en pantalla queda para P8. Decisiones D32-D33.
- L8 (2026-12-08) P5 hecho (5bc26c4eb): `CustomerFlowSenderService` con gate, plantilla o correo de siempre y WhatsApp revalidado; emisores de clientes envueltos; «Requiere atención» con aviso a administradores desde webhook, sincronización, desconexiones y envío. Specs uno a uno con cerrojo, en verde: `customer-flow-sender.service.spec.ts` (27, nuevo: apagado no envía, plantilla vs fijo, WhatsApp con requisitos, degradación conserva correo, los 8 candados), `notification-flow-attention.listener.spec.ts` (9, nuevo: marca y avisa una vez), `notification-flow-policy.service.spec.ts` (141), `notification-flow-catalog.spec.ts` (33), `template-flow-triggers.listener.spec.ts` (9), `template-flow-triggers.whatsapp.spec.ts` (8), `automatic-emails.spec.ts` (10), `template-dispatch.service.spec.ts` (6), `guest-messages.job.spec.ts` (23), `service-reminders.service.spec.ts` (4), `booking-engine.service.spec.ts` (51), `notifications-events.listener.spec.ts` (34), `pqr-email.service.spec.ts` (3, nuevo), `meta-whatsapp-inbound.service.spec.ts` (58), `meta-whatsapp-embedded-signup.service.spec.ts` (33), `whatsapp-templates.service.spec.ts` (37), `auth.service.spec.ts` (114). `tsc` acotado a los 39 archivos tocados contra un cliente Prisma temporal: 0 errores propios (solo `nodemailer`, `mailparser`, `@aws-sdk/client-sns|sqs` ausentes del `node_modules` compartido). `prisma-singleton:audit` OK. Decisiones D34-D38.
- L9 (2026-12-08) P5b hecho: `required_variables` en el catálogo y en el emisor único; recuperación de contraseña, sesión de servicio y PQR (acuse y respuesta) envueltos con su plantilla y caída al correo de siempre. Specs uno a uno con cerrojo (`jest.isolated.config.js`; auth y sesiones con una config temporal fuera del worktree que simula `nodemailer`/`mailparser`/`@aws-sdk/*`, ausentes del `node_modules` compartido), en verde: `notification-flow-catalog.spec.ts` (35), `customer-flow-sender.service.spec.ts` (34), `pqr-email.service.spec.ts` (8), `auth.service.spec.ts` (117), `service-sessions.access-email.spec.ts` (5, nuevo), `service-sessions.service.spec.ts` (259), `notification-flow-policy.service.spec.ts` (141). `tsc` acotado a los 12 archivos tocados contra un cliente Prisma temporal: 0 errores propios. `prisma-singleton:audit` OK. Decisión D39.
- L10 (2026-12-08) P6 hecho (d6c9ee8dc): API `store/notification-flows` (GET por audiencia, PATCH por flujo, POST `/bulk`, POST `/:flow_key/test`) con DTOs, permisos `store:settings:read|update`, 12 códigos de error nuevos y validación multi-tenant de plantillas, sonidos, roles y personas. Specs uno a uno con cerrojo (config temporal fuera del worktree que simula `nodemailer`/`mailparser`/`@aws-sdk/*`), en verde: `notification-flows.service.spec.ts` (49, nuevo), `update-notification-flow.dto.spec.ts` (11, nuevo), `notification-flow-whatsapp.spec.ts` (5, nuevo), `notification-flow-catalog.spec.ts` (36), `template-assignments.service.spec.ts` (16), `notification-email.service.spec.ts` (9), `notification-flow-policy.service.spec.ts` (141), `customer-flow-sender.service.spec.ts` (34), `my-notifications.service.spec.ts` (15), `notification-deliveries.job.spec.ts` (14), `notification-flow-attention.listener.spec.ts` (9). `tsc` acotado a los 20 archivos tocados contra un cliente Prisma temporal: 0 errores propios (solo `nodemailer` y `@aws-sdk/client-sns` ausentes). `prisma-singleton:audit` OK. Skill `vendix-notifications-system` actualizada. Decisiones D40-D44.
- L11 (2026-12-08) P7 hecho: pestaña Notificaciones con dos secciones (administrativas y a clientes), buscador en vivo con resaltado, filtros combinables (módulo, canal activo, estado, «Requiere atención»), grupos plegables con contador, acciones por grupo con confirmación, fila con indicadores, candado y «Requiere atención», detalle por aviso (campana, sonido con «Escuchar», correo por defecto o plantilla con vista previa, destinatarios, parámetros, WhatsApp, «Enviar prueba») y Preferencias generales. Backend: `enabled_setting` y `params[].setting` en la vista; ruta del aviso de atención a la sección de clientes. Checks: `notification-flows.service.spec.ts` (49, RED antes del cambio), `notification-flow-attention.listener.spec.ts` (9), `notification-flow-finder.spec.ts` (6, nuevo, jest aislado), `accounting-finder.spec.ts` (resaltado en verde; 4 casos usan matchers de Jasmine y `sessionStorage`, no corren en jest); `tsc --noEmit -p apps/frontend/tsconfig.app.json`: solo los 3 errores conocidos de `grapesjs`; `ngc` con `strictTemplates` sobre la página, el modal de organización y el árbol PUC: 0 errores; `tsc` acotado del backend: solo `nodemailer` ausente; `zoneless-audit.sh`: los fallos son de archivos ajenos ya existentes, ningún archivo tocado entra en sus reglas. Decisiones D45-D51.
- L12 (2026-12-08) P8 hecho (4a9c42884, c3fa3246b, 6d2958310, 7974d2915): verificador independiente (B1, B2 y advertencias W1-W6) y prueba diferencial base vs rama (F0). Corregidos F0, B1 y B2; W1, W2, W5 y W3 registrados como D55, D56, D57 y D59; W6 cubierto por D58; W4 es el comportamiento pedido por S1.9. Specs uno a uno con cerrojo, en verde: `notification-flow-catalog.spec.ts` (37), `notification-catalog.spec.ts` (14), `notification-flow-policy.service.spec.ts` (141), `notifications.service.spec.ts` (38), `notification-dispatcher.service.spec.ts` (29), `notification-recipients.service.spec.ts` (12), `notification-deliveries.job.spec.ts` (14), `notification-email.service.spec.ts` (9), `notification-flows.service.spec.ts` (49), `update-notification-flow.dto.spec.ts` (11), `notification-flow-whatsapp.spec.ts` (5), `notification-flow-attention.listener.spec.ts` (9), `customer-flow-sender.service.spec.ts` (40), `guest-messages.job.spec.ts` (23), `pqr-notifications.listener.spec.ts` (11), `accounting-entry-failures-alert.job.spec.ts` (12), `notifications-events.listener.spec.ts` (34), `cash-session-blind-close-email.listener.spec.ts` (13), `fiscal-scope-events.listener.spec.ts` (4), `user-reminder-due.job.spec.ts` (14), `workflow-email.service.spec.ts` (5), `workflow-insights.service.spec.ts` (41), `workflow-limits.service.spec.ts` (24), `workflow-ai.service.spec.ts` (29), `document-expiry.service.spec.ts` (9), `template-flow-triggers.listener.spec.ts` (9), `template-flow-triggers.whatsapp.spec.ts` (8), `automatic-emails.spec.ts` (10), `template-dispatch.service.spec.ts` (6), `service-reminders.service.spec.ts` (4), `pqr-email.service.spec.ts` (8), `reservation-deposits.service.spec.ts` (93), `rental-prepay.service.spec.ts` (76), `booking-engine.service.spec.ts` (51), `meta-whatsapp-inbound.service.spec.ts` (58), `meta-whatsapp-embedded-signup.service.spec.ts` (33), `whatsapp-templates.service.spec.ts` (37), `template-assignments.service.spec.ts` (16), `my-notifications.service.spec.ts` (15), `service-sessions.access-email.spec.ts` (5), `auth.service.spec.ts` (117), `service-sessions.service.spec.ts` (259), frontend `notification-flow-finder.spec.ts` (6). Probe diferencial (scratch): 4100 entradas idénticas tras F0. `tsc` acotado (91 archivos): 0 errores propios (solo `nodemailer`, `mailparser`, `@aws-sdk/client-sns|sqs` ausentes). `prisma-singleton:audit` OK. Decisiones D52-D60.
- L13 (2026-12-08) Recheck acotado del verificador: F0, B1 y B2 resueltos, sin regresión. Su advertencia (el envío manual perdía el WhatsApp que la base mandaba) se corrigió en el mismo lote (D53): `customer-flow-sender.service.spec.ts` (40) y `guest-messages.job.spec.ts` (23) en verde; `tsc` acotado sin errores propios. Advertencia aceptada: el correo de PQR va a los administradores que son personal activo de la tienda (`classify`); un administrador de organización sin vínculo con la tienda recibe la campana, no el correo.
- L14 (2026-12-08) P9 hecho (c76d03b69): días de anticipación del aviso de membresía por vencer por tienda (D61). RED observado (4 de 12 casos del job fallaban con la ventana fija). Specs uno a uno con cerrojo, en verde: `membership-expiry-notifier.job.spec.ts` (12, nuevo), `notifications-settings.dto.spec.ts` (7), `notification-flows.service.spec.ts` (51), `notification-flow-catalog.spec.ts` (37), `notification-flow-policy.service.spec.ts` (141), `notification-catalog.spec.ts` (14). `tsc` acotado del backend: solo `nodemailer` ausente; `tsc --noEmit -p apps/frontend/tsconfig.app.json`: solo los 3 errores conocidos de `grapesjs`.
- L15 (2026-12-08) Verificación final contra §2.6 tras P9: faltaba el umbral de stock bajo como parámetro (P10, D62); días de cartera resueltos por D63. P10 hecho (bebe55118): RED observado (2 casos de la API y el spec del frontend sin módulo). Specs uno a uno con cerrojo, en verde: `notification-flows.service.spec.ts` (53), `notification-flow-catalog.spec.ts` (37), `notification-flow-policy.service.spec.ts` (141), `update-notification-flow.dto.spec.ts` (11), `membership-expiry-notifier.job.spec.ts` (12), frontend `notification-flow-params.spec.ts` (4, nuevo, jest aislado). `tsc` acotado del backend: solo `nodemailer` ausente; `tsc` del frontend: solo `grapesjs`. Skill `vendix-notifications-system` actualizada (lectura de parámetros). Matriz: fila nueva de §2.6.
- Siguiente: QA con entorno (recorrido de la User story en el vhost y `curl` con el usuario seed); push y PR los hace Perla.
- L16 (2026-12-08) Corrección de la revisión ciega r1 (83/100). H1 (a3426ff68), H2 (ceb9bcbcb, 7e79b36a5), H9 (96880fd0a), H5 (398b37eaf, 039d9f9e7), H6 (039d9f9e7), H8 (87569f9b0), H4 (c457aeddf); H3 y H7 registrados (D69). RED observado contra el código anterior en cada spec nuevo. Specs uno a uno con cerrojo (jest aislado fuera del worktree), en verde: `notification-bell-stream.filter.spec.ts` (8, nuevo), `notification-dispatcher.service.spec.ts` (31), `notifications.service.spec.ts` (40), `membership-expiry-notifier.job.spec.ts` (13), `rnt-renewal.job.spec.ts` (6), `fiscal-alerts.job.spec.ts` (22), `notification-deliveries.job.spec.ts` (14), `accounting-entry-failures-alert.job.spec.ts` (12), `notifications-events.listener.spec.ts` (34), `notification-flow-policy.service.spec.ts` (142), `notification-flows.service.spec.ts` (56), `template-assignments.service.spec.ts` (17), `settings.service.spec.ts` (49 de 52: los 3 de «interruptor maestro de vex» ya fallan en la base, archivo no tocado por la rama); frontend `notification-bell-event.spec.ts` (3, nuevo), `notification-flow-finder.spec.ts` (7), `notification-flow-test.spec.ts` (3, nuevo). `tsc` acotado del backend (13 archivos, cliente Prisma temporal): solo `nodemailer` ausente; `tsc --noEmit -p apps/frontend/tsconfig.app.json` y `ngc` estricto de las plantillas tocadas: solo `grapesjs`. Decisiones D64-D69.
