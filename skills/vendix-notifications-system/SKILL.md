---
name: vendix-notifications-system
description: >
  Store notifications system: database notifications, SSE stream, Web Push/VAPID, subscriptions, and frontend NgRx integration.
  Trigger: When adding notification types, modifying SSE/Web Push delivery, notification preferences, or notification UI.
license: MIT
metadata:
  author: rzyfront
  version: "1.2"
  scope: [root]
  auto_invoke:
    - "Adding or modifying notification types"
    - "Working with notifications SSE or Web Push"
    - "Updating notification subscriptions or notification preferences"
    - "Working on notifications dropdown or bell badge UI"
---

# Vendix Notifications System

## Purpose

Use this skill for full-stack store notifications: persisted notification rows, SSE live stream, Web Push browser notifications, and notification preferences.

## Current Architecture

`NotificationsService.createAndBroadcast(...)` is the hub:

1. Creates a row in `notifications` using `GlobalPrismaService`.
2. Broadcasts to connected store users through `NotificationsSseService`.
3. Sends Web Push through `NotificationsPushService`.
4. Catches/logs errors so notification failures do not break the business flow.

`NotificationsService.sendToUser(store_id, user_id, ...)` is the targeted variant: stores `data.target_user_id`, pushes only to that user's SSE subject and push subscriptions. List/unread return store-wide rows plus rows targeted at the caller.

Cross-process SSE (QUI-949): `NotificationsSseService.push/pushToUser` deliver to the subjects of the current process at once AND publish on `SseBusService` (`apps/backend/src/common/sse-bus/`, Redis pub/sub channel `vendix:sse:bus`), so events emitted by the worker (jobs, crons, BullMQ processors) or by the other API during blue/green reach the tabs connected to any API. Each message carries the publisher instance id and the echo is dropped (exactly once, also in `all`). Only `api`/`all` subscribe; Redis down never breaks local delivery nor throws to the emitter. `ProductionSseService` uses the same bus. A new SSE hub with emitters in the worker must `register` a channel and `publish` the same way.

## Per-Store Notification Flows (QUI-1196)

- Catalog: `flows/notification-flow-catalog.ts` is the single list of every notice (staff `admin` and `customer`), with module, channels, lock, params, template scope and defaults. `notification-flow-catalog.spec.ts` fails if an enum type is emitted without a flow (literal or constant), if a `type/variant` pair is never written by its emitter, or if a direct `EmailService.send*` caller anywhere in the backend neither asks its flow nor is listed in `EMAIL_SENDERS_OUTSIDE_FLOWS` with its reason.
- Gate: `NotificationFlowPolicyService.resolveEmission/resolveFlow` decides every emission (hub, dispatcher, direct inserts, staff emails). Without a `store_notification_flows` row the defaults reproduce the pre-QUI-1196 behavior; a locked flow is never switched off.
- Customer messages go out only through `CustomerFlowSenderService.send` (gate, store template or default email, WhatsApp with its requirements). A send a person asks for right now passes `manual: true`: the email goes out even with the flow or its email off (WhatsApp still needs the flow on).
- Staff email of a flow: the hub queues it only for store-wide emissions of types without a per-person email switch; a direct emitter (PQR, accounting alert) that writes its own bell rows must also queue the flow email with `NotificationDispatcher.queueBroadcastEmail` (`user_ids` restricts it to the people it already chose). Otherwise the screen offers an email that never goes out.
- Settings API `store/notification-flows` (`flows/notification-flows.controller.ts`): `GET ?audience=admin|customer` (`store:settings:read`), `PATCH /:flow_key`, `POST /bulk`, `POST /:flow_key/test`, `PATCH /:flow_key/whatsapp-variables` (variables of the assigned WhatsApp template; the binding lives in the template, shared by flows using it) (`store:settings:update`). Values bound to an existing setting (`enabled_binding`, `params[].binding`) are written to that setting, not to the row. Every change drops the gate cache (`policy.invalidate`). The view exposes those setting paths (`enabled_setting`, `params[].setting`).
- A job that must not repeat a notice (once per membership and period, per year, per day) cannot rely only on finding its bell row: with the bell off and the email on there is none. Pass a stable `createAndBroadcast(..., { dedupe_key })` (it becomes the `notification_deliveries.dedupe_key`, unique per person), or, for a repeat window, also read the `notification_deliveries` rows without `notification_id` (their `payload.data` keeps the notice data). Examples: `MembershipExpiryNotifierJob`, `LodgingRntRenewalJob`, `FiscalAlertsJob.recentStoreAlerts`.
- The gate caches the settings it reads for 60 s; `SettingsService`, the organization and store `StoresService`, the super admin store edit and `SettingsSyncService` emit `STORE_SETTINGS_UPDATED_EVENT` on every save and the gate drops that store's copy. A new writer of `store_settings` the gate reads must emit it too. `invalidate` deletes twice (now and 2 s later) and a failed read falls back to the last good snapshot of that store, never to the defaults.
- The per-store SSE subject also carries non-bell events. The staff bell stream keeps only notices (`isStaffBellEvent`; frontend `isBellNotificationEvent`): add a new telemetry or diner echo type there, or it rings the bell outside the flow gate. Floor plan signals (`table_call_waiter`, `table_payment_*`) still reach the store subject when their flow skips the bell, flagged `floor_signal: true`; the bell filters drop them.
- WhatsApp attention: an approved template that stops being approved, a disconnection or a channel token error (`MessagingService.markChannelError`) emits `NOTIFICATION_FLOW_WHATSAPP_DEGRADED`; it marks switched-off flows too, and enabling a flow with WhatsApp not ready marks it. A send without an approved template skips silently. A send with unassigned template variables skips and asks for attention only when the store switched WhatsApp on from the screen (`EffectiveNotificationFlow.whatsapp_switch === true`); legacy assignments (`null`) send as before. Re-approval or reconnection emits `NOTIFICATION_FLOW_WHATSAPP_RESTORED`; the listener re-checks channel, template and variables (`waFlowProblem`) and switches to the pending reason instead of clearing. The attention notice is locked and goes to store admins (`NotificationsService.createForStoreAdmins`).
- Coverage guards (`notification-flow-catalog.spec.ts`) also require: every producer of the `email-notifications` queue listed in `VENDIX_ACCOUNT_EMAIL_QUEUERS` (Vendix account mail to the organization), every direct `notifications.create*` writer asking its flow, every `NotificationsSseService.push` with a non-zero `id` and a literal `type` being a flow type, a diner echo or a documented `STORE_STREAM_NOTICES_OUTSIDE_FLOWS` entry, every `sendTemplate` caller gated or listed, and every written `flow_variant` existing in the catalog. A push with `id: 0` never reaches the bell.
- Emails a store cannot configure carry `email_note` (shown in the detail): Vendix mail to the organization (`vendix_email: true`, no hub email channel) and mandatory emails without template. Content only the emitter knows (an access link, a form link) goes as `required_variables` in `context.extra`, so the flow can still take a store template.
- «Probar correo» works on every flow with email: a store template is tested as is; otherwise (customer default email, staff email its emitter writes) it sends the Vendix default layout with the flow name, description and variable samples (`defaultEmailSampleBody`).
- Group actions send `flow_keys` with the flows of active modules; flows of inactive modules keep their configuration.
- Recipients and sound: a locked flow rejects chosen recipients; chosen recipients that resolve to nobody fall back to the whole store with a `warn`. «Sound» is offered only where the emitter delivers through the stream (`bell_sound` in the catalog, `takes_sound` in the view); emitters that insert bell rows directly set `bell_sound: false`.
- WhatsApp variables (`PATCH :flow_key/whatsapp-variables`) also need `store:social_sales:manage` (checked in the service; the guard ORs permissions), refuse unassigned variables while WhatsApp is on, and refuse a change that leaves another switched-on flow sharing the template with unassigned variables (`NOTIFICATION_FLOW_WHATSAPP_VARIABLES_SHARED`).
- Flow params (days of anticipation, thresholds, hours): the setting stays the single source and the emitter reads it with `notificationFlowParamValue(settings, PARAM)` (invalid or missing value = catalog default), the same value the screen shows; never hardcode the window in the job. A new param needs its key in the settings DTO, defaults and interface (the screen resends the whole section). Example: `MEMBERSHIP_EXPIRING_DAYS_PARAM` read by `MembershipExpiryNotifierJob`.
- Screen: Configuración → General → Notificaciones (`apps/frontend/.../settings/general/components/notification-flows/`). Never duplicate the catalog in the frontend; it comes from the GET. A flow change that writes a bound setting must also call `GeneralSettingsStore.syncPersistedSetting(path, value)`, otherwise «Guardar Cambios» (which resends the whole section) restores the old value. Search/filter/group logic is pure (`notification-flow-finder.ts`); module visibility reuses `MenuFilterService.canSeeKey` without the person's layer.

## External Recipients Of A Notice (QUI-1379)

`notifications/external/` sends a notice to people the store writes itself: staff, emails and WhatsApp numbers (`notice_recipients`), each with its filters. First user: «Enviar cada cierre» (`cash_close_report`, `cash-registers/close-notice/`).

- Add another one: a catalog flow with `external_recipients: true` + `new_notice: true`, an `ExternalNoticeProvider` registered in `NoticeProviderRegistry` (content, filters, who must not receive it) and one `NoticeDeliveriesService.enqueue(...)` from its event. The screen (`app-notice-recipients`), confirmation, unsubscribe, retries and links come for free.
- An address that is not active staff starts `pending` and only gets the confirmation until it accepts. Opted-out people must accept again. `GET` of a public link never changes anything; the button (`POST`) does.
- Outbox `notice_recipient_deliveries`: `dedupe_key` = source + channel + address; `NoticeDeliveriesJob` (worker) retries like `NotificationDeliveriesJob`. Everything is checked again when sending.
- WhatsApp goes through `NoticeWhatsappChannel` (today the number of the store, with approved templates) and never through `crm_messages`: the figures of the store must not show in the customer inbox. Its Meta status arrives by `applyNoticeWhatsappStatus`; a transient failure goes back to the outbox within the same attempts.
- WhatsApp of Vendix (QUI-1380) is another exit of the same outbox, only for staff with a linked phone (`channel: 'whatsapp'` + `address: user:<id>`). A provider offers it by declaring `vendix_whatsapp` (template, permission, path); `VendixWhatsappNoticeChannel` checks link, permission and quiet hours when sending. Never add a second queue for it. `enabled` (notices) and `assistant_enabled` (Vex by WhatsApp) of the store are independent switches; a person may connect a phone with either one.
- Show an address only through `visibleNoticeAddress`: without `store:settings:update` (the cashier reads settings and closes) it goes masked.

## Quiet Hours And Pause Of A Person (QUI-1395)

- `notifications/silence/`: `NoticeSilenceService` is the only place that decides whether a staff member is in quiet hours or paused. Saved in `user_settings.config.notice_silence`, written only by `auth/settings/notices` (`PUT auth/settings` keeps the stored key).
- Applied by each channel before sending: device (`NotificationDispatcher` for targeted notices, `NotificationsPushService.sendToStore` for broadcasts) is dropped; e-mail (`NotificationDeliveriesJob`) and WhatsApp of Vendix wait until the end (`HELD_BY_SILENCE`, no attempt spent). The bell row is always written; the live event reaches the panel with `sound: { id: null }`. A new channel must ask it too.
- An emitter that sends its own e-mail to staff (Flujos, personal reminders) calls `holdEmail` before `EmailService`: in silence the built e-mail waits in `notification_deliveries` (`payload.email`). Exempt on purpose: `cash_blind_close_email`, `cash_close_report`, `pqr_new` and `fiscal_scope_changed`, which go to the owners or addresses of the business; and the Vendix support ticket e-mails (`support-notifications.service.ts`), sent to whoever opened or handles the ticket.
- A held Flujos e-mail is checked with `NotificationRecipientsService.workflowEmail`, not `classify`: owners and admins of the organization get steps of stores they are not linked to, with no bell row there.
- A held e-mail about something to attend passes `subject` (`NoticeSubject`: the reminder and its due notice, or the Flujos tasks); at the end it is `skipped` if that was already done, moved or closed. Comments and alerts carry none and always go out.
- `ALWAYS_DELIVERED_NOTICE_TYPES` lists the notices never silenced; a flow with the `critical` lock must be there (spec). Codes and account security e-mails go straight through `EmailService`, outside the notices.
- Hours are in the time zone of the store of the notice; overnight hours belong to the day they start. Never applied to customers nor to recipients the store wrote (`external/`), except staff who get it on their own WhatsApp.
- `platform_whatsapp_links.quiet_*` is a mirror: it only counts (for WhatsApp alone) while the person has no schedule in `notice_silence`.
- Sound is per person and device (`NoticeSoundPreferenceService`, `localStorage`). The store wins: muted stays muted and a flow with its own tone keeps it.

## Delivery Channels

| Channel | Behavior |
| --- | --- |
| REST list/unread | Store-scoped persisted notifications |
| SSE | Staff (`STORE_ADMIN`/`ORG_ADMIN`/`VENDIX_ADMIN`) get the shared per-store subject merged with their per-user subject; customers get only their per-user subject, never store broadcasts. The bell stream filters out foreign events (`membership-access`, `order.*`) multiplexed on the store subject |
| Web Push | Browser push via VAPID and `push_subscriptions`; filtered by `notification_subscriptions.in_app` |
| Email/WhatsApp preferences | Stored in `notification_subscriptions`, not used by generic notification delivery |

## Backend Files

- `apps/backend/src/domains/store/notifications/notifications.controller.ts`
- `apps/backend/src/domains/store/notifications/notifications.service.ts`
- `apps/backend/src/domains/store/notifications/notifications-sse.service.ts`
- `apps/backend/src/domains/store/notifications/notifications-push.service.ts`
- `apps/backend/src/domains/store/notifications/notifications-events.listener.ts`
- `apps/backend/src/domains/store/notifications/dto/update-subscription.dto.ts`
- `apps/backend/src/domains/store/notifications/dto/push-subscription.dto.ts`
- `apps/backend/src/domains/store/notifications/notification-sounds-catalog.controller.ts` (`GET /notification-sounds`, sound catalog)

## Frontend Files

- Each person's own notices: «Mi perfil» → Notificaciones (`apps/frontend/src/app/private/modules/store/my-notifications/*`, `/admin/mi-perfil/notificaciones`; `/admin/my-notifications` in e-mails redirects there)
- `apps/frontend/src/app/core/services/notifications.service.ts`
- `apps/frontend/src/app/core/services/push-subscription.service.ts`
- `apps/frontend/src/app/core/store/notifications/*`
- `apps/frontend/src/app/shared/components/notifications-dropdown/notifications-dropdown.component.ts`
- `apps/frontend/src/app/private/modules/store/settings/general/components/notifications-settings-form/notifications-settings-form.component.ts`
- `apps/frontend/public/push-sw.js`

## API Endpoints

| Method | Endpoint | Purpose |
| --- | --- | --- |
| GET | `/store/notifications` | List notifications |
| GET | `/store/notifications/unread-count` | Unread count |
| PATCH | `/store/notifications/:id/read` | Mark one read; skips subscription gate |
| PATCH | `/store/notifications/read-all` | Mark all read; skips subscription gate |
| GET | `/store/notifications/subscriptions` | Read/init notification preferences |
| PATCH | `/store/notifications/subscriptions` | Update notification preferences |
| GET | `/store/notifications/stream?token=JWT` | SSE stream; token in query because EventSource has no custom headers |
| GET | `/store/notifications/push/vapid-key` | Public VAPID key |
| PATCH | `/store/notifications/push/subscribe` | Save browser push subscription |
| PATCH | `/store/notifications/push/unsubscribe` | Remove browser push subscription |

## Prisma Reality

- `notifications` has `store_id`, `type`, `severity`, `title`, `body`, `data`, `is_read`; no `user_id` column (targeting lives in `data.target_user_id`).
- `notification_subscriptions` has `store_id`, `user_id`, `type`, `in_app`, `email`, `whatsapp`.
- `push_subscriptions` stores browser endpoints and keys per `store_id`, `user_id`, and endpoint.
- `notification_type_enum` is the source of valid types. Listener-emitted types must exist in this enum.

## Adding A Notification Type

1. Add the type to `notification_type_enum` through a safe Prisma migration.
2. Add its flow to `flows/notification-flow-catalog.ts` (defaults = what the store receives); the catalog spec fails otherwise.
3. Add or update event listener handling in `notifications-events.listener.ts`.
4. Ensure `createAndBroadcast(...)` receives a valid enum value.
5. Add default subscription/preferences if users should control the type.
6. Update frontend icon/label/rendering where needed.
7. Consider Web Push behavior; `in_app` preferences affect push delivery.

## Known Current Mismatches To Watch

- Listener-emitted types currently all exist in `notification_type_enum` (verified 2026-10-26); a new one missing from the enum fails silently inside `createAndBroadcast()`.
- `update-subscription.dto.ts` (`NOTIFICATION_TYPES` + `@IsIn`) and default subscription initialization cover only a subset of enum values; add new user-controllable types there.
- SSE ignores per-user preferences; Web Push enforces `notification_subscriptions.in_app`.
- There is a subscription effects SSE consumer for `subscription.updated`; confirm backend emits that type before relying on it.

## Zoneless Frontend Rule

Angular 20 frontend effects use native `EventSource` callbacks without `NgZone.run()`. Do not reintroduce Zone.js patterns; follow `vendix-zoneless-signals`.

## Related Skills

- `vendix-zoneless-signals` - EventSource/NgRx frontend behavior
- `vendix-multi-tenant-context` - Store context and scoped operations
- `vendix-subscription-gate` - Store write gating and `@SkipSubscriptionGate`
- `vendix-prisma-migrations` - Adding enum values safely
