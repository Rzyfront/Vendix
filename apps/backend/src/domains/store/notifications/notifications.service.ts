import { Injectable, Logger, NotFoundException, Optional } from '@nestjs/common';
import { notification_type_enum, notifications, Prisma } from '@prisma/client';
import { StorePrismaService } from '../../../prisma/services/store-prisma.service';
import { GlobalPrismaService } from '../../../prisma/services/global-prisma.service';
import { RequestContextService } from '@common/context/request-context.service';
import { kitchenPanelSettings, type KitchenPanelSettings } from '../kitchen-fire/kitchen-mode.util';
import { NotificationsSseService } from './notifications-sse.service';
import { NotificationsPushService } from './notifications-push.service';
import {
  NotificationDispatcher,
  NotifyRecipientResult,
} from './notification-dispatcher.service';
import {
  getNotificationCatalogEntry,
  resolveEffectiveChannels,
} from './notification-catalog';
import { NotificationRecipientsService } from './notification-recipients.service';
import { getNotificationFlow } from './flows/notification-flow-catalog';
import {
  EffectiveNotificationFlow,
  NotificationFlowPolicyService,
  liveSoundPayload,
} from './flows/notification-flow-policy.service';
import { VendixWhatsappOutboxService } from './vendix-whatsapp/vendix-whatsapp-outbox.service';
import { NotificationQueryDto, UpdateSubscriptionDto } from './dto';

/**
 * Notices the tables floor plan also reads from the store stream (waiter call
 * flash, table payment state). See `ecommerce-tables.service.ts`.
 */
export const FLOOR_PLAN_SIGNAL_TYPES: ReadonlySet<string> = new Set([
  'table_call_waiter',
  'table_payment_pending',
  'table_payment_confirmed',
]);

/** Payload of a notice (`notifications.data`), the shape the dispatcher takes. */
type NotificationData = Record<string, unknown> | null;

@Injectable()
export class NotificationsService {
  private readonly logger = new Logger(NotificationsService.name);

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly global_prisma: GlobalPrismaService,
    private readonly sse_service: NotificationsSseService,
    private readonly push_service: NotificationsPushService,
    private readonly dispatcher: NotificationDispatcher,
    private readonly flow_policy: NotificationFlowPolicyService,
    private readonly recipients: NotificationRecipientsService,
    // QUI-1380: optional so the hub works the same without the Vendix channel.
    @Optional() private readonly vendix_whatsapp?: VendixWhatsappOutboxService,
  ) {}

  private getContext() {
    const context = RequestContextService.getContext();
    if (!context) throw new Error('No request context found');
    return context;
  }

  /**
   * QUI-1484: ajustes de cocina de la tienda para un panel que se conecta. Nunca
   * lanza: un fallo aquí no puede cortar los avisos.
   */
  async kitchenSettings(store_id: number): Promise<KitchenPanelSettings | null> {
    try {
      const row = await this.global_prisma.store_settings.findUnique({
        where: { store_id },
        select: { settings: true },
      });
      return kitchenPanelSettings(row?.settings);
    } catch (error) {
      this.logger.warn(`Kitchen settings of store ${store_id}: ${(error as Error)?.message}`);
      return null;
    }
  }

  private get notificationsModel() {
    return (this.prisma as any).notifications;
  }

  private get subscriptionsModel() {
    return (this.prisma as any).notification_subscriptions;
  }

  /**
   * Create notification and broadcast via SSE.
   * Uses GlobalPrismaService to bypass request-context scoping,
   * since this method is called from event listeners that may run
   * in ecommerce/customer contexts (not store-admin context).
   *
   * QUI-1196: the store flow decides first (S6.2). Flow off = nothing. Bell
   * off = no row, SSE nor push. When the store chose recipients (roles or
   * people), the notice goes to them through the dispatcher instead of the
   * whole store; if they resolve to nobody, to its administrators (the whole
   * store only without any). When the store turned the flow email on, the dispatcher
   * queues it for the recipients (S6.4). Without configuration the notice
   * goes out exactly as before.
   *
   * `options.dedupe_key`: stable key of a notice that must not repeat (a job
   * that dedupes by the bell row). With the bell off there is no row, so the
   * key keeps the e-mail to one per person across runs (QUI-1196).
   *
   * `options.flow`: the flow the caller already resolved for this emission
   * (a job that checks it first), so it is not read again.
   *
   * `options.rethrow`: the failure is logged and thrown instead of returning
   * `null`, for a caller that must undo a claim when nothing went out.
   */
  async createAndBroadcast(
    store_id: number,
    type: string | notification_type_enum,
    title: string,
    body: string,
    data?: any,
    options: { dedupe_key?: string; flow?: EffectiveNotificationFlow; rethrow?: boolean } = {},
  ) {
    try {
      const flow = options.flow ?? (await this.flow_policy.resolveEmission(store_id, String(type), data));
      // The tables floor plan reads these from the store stream: they are
      // operational state, so they reach it whatever the flow says. Exactly
      // once: the store bell event already carries it, so the bare signal
      // only goes when no store bell event is pushed.
      const floor_signal = FLOOR_PLAN_SIGNAL_TYPES.has(String(type));
      const pushFloorSignalInstead = () => {
        if (floor_signal) this.pushFloorSignal(store_id, String(type), title, body, data);
      };
      // A type with a per-person e-mail switch (CRM tasks, routes) only mails
      // the person it targets, through the dispatcher: a store-wide emission
      // never mails the whole staff with it, as before the flows.
      const broadcast_email =
        flow.hub_email && !(getNotificationCatalogEntry(String(type))?.channels.email ?? false);
      // A flow without a bell (`email_only`) never writes one from the hub,
      // locked or not: its `in_app` only means "the emitter keeps its own row".
      const bell =
        flow.in_app &&
        !(flow.flow_key !== null && getNotificationFlow(flow.flow_key)?.delivery === 'email_only');
      if (!bell && !broadcast_email) {
        pushFloorSignalInstead();
        return null;
      }
      if (flow.recipients) {
        // A failed read of the chosen roles or of the administrators follows
        // the same chain as nobody to send to: never lost (r20 H3).
        let chosen: { delivered: boolean; notification: notifications | null } = {
          delivered: false,
          notification: null,
        };
        try {
          chosen = await this.sendToChosenRecipients(
            store_id,
            type,
            title,
            body,
            data,
            flow.recipients,
            options.dedupe_key,
            flow,
          );
        } catch (error) {
          this.logger.warn(
            `[${String(type)}] store ${store_id}: chosen recipients unresolved (${(error as Error)?.message}); sent to the administrators.`,
          );
        }
        if (chosen.delivered) {
          pushFloorSignalInstead();
          return chosen.notification;
        }
        // Nobody holds the chosen roles any more (or the people left the
        // store): the store limited who sees it, so it goes to its
        // administrators, and to the whole store only when there is none,
        // never lost (QUI-1196, D193).
        let admin_ids: number[] = [];
        try {
          admin_ids = await this.recipients.adminUserIds(store_id);
        } catch (error) {
          this.logger.warn(
            `[${String(type)}] store ${store_id}: administrators unresolved (${(error as Error)?.message}).`,
          );
        }
        const admins = await this.notifyPeople(
          store_id,
          admin_ids,
          type,
          title,
          body,
          data,
          options.dedupe_key,
          flow,
        );
        if (admins.delivered) {
          this.logger.warn(
            `[${String(type)}] store ${store_id}: the chosen recipients resolve to nobody; sent to the administrators.`,
          );
          pushFloorSignalInstead();
          return admins.notification;
        }
        this.logger.warn(
          `[${String(type)}] store ${store_id}: the chosen recipients and the administrators resolve to nobody; sent to the whole store.`,
        );
      }

      const email = { store_id, type, title, body, data, flow_key: flow.flow_key };
      // A job with a stable key finds its notice by the bell row on the next
      // run: the e-mail is queued first, so if it cannot be queued nothing is
      // written and the next run tries both again; the key keeps it to one
      // e-mail per person (S8.7).
      if (broadcast_email && options.dedupe_key) {
        await this.dispatcher.queueBroadcastEmail({
          ...email,
          notification: null,
          dedupe_key: options.dedupe_key,
        });
      }
      if (!bell) pushFloorSignalInstead();
      const notification = bell
        ? await this.broadcastToBell(store_id, type, title, body, data, flow.sound_id)
        : null;
      if (broadcast_email && !options.dedupe_key) {
        await this.dispatcher.queueBroadcastEmail({ ...email, notification });
      }
      // Last and on its own: it never throws nor holds the bell and the e-mail.
      void this.vendix_whatsapp?.enqueue({ store_id, type, data, flow_key: flow.flow_key });
      return notification;
    } catch (error) {
      // Log but don't throw - notifications should never break the main flow
      this.logger.error(`Failed to create notification: ${(error as Error)?.message}`, (error as Error)?.stack);
      // A job that claimed the notice first needs the failure to give the
      // claim back (`null` also means "bell off" and cannot tell them apart).
      if (options.rethrow) throw error;
      return null;
    }
  }

  /**
   * Floor plan state without a bell notice: no row, no sound, no push. The
   * staff bell stream drops it (`isStaffBellEvent`), the tables stream keeps it.
   */
  private pushFloorSignal(store_id: number, type: string, title: string, body: string, data: NotificationData) {
    this.sse_service.push(store_id, {
      id: 0,
      type,
      title,
      body,
      data,
      created_at: new Date().toISOString(),
      floor_signal: true,
    });
  }

  /**
   * Bell row for the whole store + SSE to its subject (with the flow sound,
   * S6.3) + web push.
   */
  private async broadcastToBell(
    store_id: number,
    type: string | notification_type_enum,
    title: string,
    body: string,
    data: NotificationData,
    sound_id: string | null | undefined,
  ) {
    const notification = await this.global_prisma.notifications.create({
      data: {
        store_id,
        type: type as notification_type_enum,
        title,
        body,
        data: (data ?? undefined) as Prisma.InputJsonValue | undefined,
      },
    });

    this.sse_service.push(store_id, {
      id: notification.id,
      type: notification.type,
      title: notification.title,
      body: notification.body,
      data: notification.data,
      created_at: notification.created_at.toISOString(),
      ...liveSoundPayload(sound_id),
    });

    // Fire-and-forget web push — non-blocking, non-throwing
    this.push_service
      .sendToStore(store_id, type, title, body, data)
      .catch(() => {});

    return notification;
  }

  /**
   * Broadcast of a flow whose recipients the store chose: one targeted notice
   * per active staff member holding one of the roles or picked by name.
   * `delivered`: it reached at least one person; `notification`: the first
   * bell row (callers only test for null).
   */
  private async sendToChosenRecipients(
    store_id: number,
    type: string | notification_type_enum,
    title: string,
    body: string,
    data: NotificationData,
    chosen: { role_ids: number[]; user_ids: number[] },
    dedupe_key: string | undefined,
    flow: EffectiveNotificationFlow,
  ) {
    const by_role = await this.recipients.userIdsByRoles(store_id, chosen.role_ids);
    return this.notifyPeople(store_id, [...by_role, ...chosen.user_ids], type, title, body, data, dedupe_key, flow);
  }

  private async notifyPeople(
    store_id: number,
    user_ids: number[],
    type: string | notification_type_enum,
    title: string,
    body: string,
    data: NotificationData | undefined,
    dedupe_key?: string,
    flow?: EffectiveNotificationFlow,
  ): Promise<{ delivered: boolean; notification: notifications | null }> {
    if (!user_ids.length) return { delivered: false, notification: null };
    const results = await this.dispatcher.notify({
      store_id,
      user_ids,
      type,
      title,
      body,
      data,
      ...(dedupe_key ? { dedupe_key } : {}),
      ...(flow ? { flow } : {}),
    });
    return {
      delivered: results.some((r) => r.status === 'delivered'),
      notification: results.find((r) => r.notification)?.notification ?? null,
    };
  }

  /**
   * A notice only an administrator can act on (QUI-1196): to the
   * active owners and administrators of the store, through the dispatcher
   * (so the flow switches and personal preferences apply). A store without
   * any administrator gets it as a store-wide notice, never lost.
   */
  async createForStoreAdmins(
    store_id: number,
    type: string | notification_type_enum,
    title: string,
    body: string,
    data?: NotificationData,
  ) {
    // Read once: the store-wide fallback reuses it.
    let flow: EffectiveNotificationFlow | undefined;
    try {
      flow = await this.flow_policy.resolveEmission(store_id, String(type), data);
      // Switched off by the store: nobody gets it, there is nothing to fall back to.
      if (!flow.enabled) return null;
      const admins = await this.recipients.adminUserIds(store_id);
      const sent = await this.notifyPeople(store_id, admins, type, title, body, data, undefined, flow);
      if (sent.delivered) return sent.notification;
      this.logger.warn(
        admins.length
          ? `[${String(type)}] store ${store_id}: no administrator could receive it; sent to the whole store.`
          : `[${String(type)}] store ${store_id}: no active administrator; sent to the whole store.`,
      );
    } catch (error) {
      this.logger.error(
        `[${String(type)}] store ${store_id}: administrators unresolved (${(error as Error)?.message}); sent to the whole store.`,
      );
    }
    return this.createAndBroadcast(store_id, type, title, body, data, flow ? { flow } : {});
  }

  /**
   * Create a notification and deliver it to ONE user (not the whole store).
   * The provider-turn alert reaches here as `booking_attending` (flow
   * `booking_provider_turn`) so the frontend can apply its own sound + route.
   *
   * Delegates to `NotificationDispatcher` (odd/tasks/recordatorios-notificaciones.md
   * §3.1a), so every targeted notice now honours the user's preferences: the
   * bell + SSE always, the web push only while their "Dispositivo" preference
   * is on, the e-mail only for catalog types whose "Correo" they turned on.
   * Without a saved row the catalog default applies (push on, e-mail off), so
   * nothing changes for anyone who never configured the type.
   *
   * The recipient must belong to THAT store: active staff, or — only through
   * this legacy entry point — one of its customers (order status, booking
   * reschedule…), who never gets e-mail from here. Anyone else gets nothing.
   *
   * Returns the bell row, or null when nothing was delivered (failure or a
   * recipient outside the store). Never throws.
   */
  async sendToUser(
    store_id: number,
    user_id: number,
    type: string | notification_type_enum,
    title: string,
    body: string,
    data?: any,
  ) {
    const result = await this.sendToUserDetailed(
      store_id,
      user_id,
      type,
      title,
      body,
      data,
    );
    return result?.notification ?? null;
  }

  /**
   * One notice addressed to several people (the carriers of a store, the
   * waiters of a table, the people of a workflow step). A single dispatcher
   * call, so the copies the store chose for the flow get it once per notice
   * and not once per addressee (S8.4). Same rules as `sendToUser` for each
   * person. Never throws.
   */
  async sendToUsers(
    store_id: number,
    user_ids: number[],
    type: string | notification_type_enum,
    title: string,
    body: string,
    data?: NotificationData,
  ): Promise<NotifyRecipientResult[]> {
    if (user_ids.length === 0) return [];
    return this.dispatcher.notify({
      store_id,
      user_ids,
      type,
      title,
      body,
      data,
      allow_store_customers: true,
    });
  }

  /**
   * Same as `sendToUser`, but answers the dispatcher outcome so a caller can
   * tell a recipient that was discarded (`skipped`: no longer active staff or
   * customer of the store, nothing to retry) from a failed send (`failed`).
   */
  async sendToUserDetailed(
    store_id: number,
    user_id: number,
    type: string | notification_type_enum,
    title: string,
    body: string,
    data?: any,
  ): Promise<NotifyRecipientResult | null> {
    const results = await this.dispatcher.notify({
      store_id,
      user_ids: [user_id],
      type,
      title,
      body,
      data,
      allow_store_customers: true,
    });
    // With copies (S8.4) the dispatcher also answers for them, in its own
    // order: the outcome is the addressee's, never a copy's.
    return results.find((result) => result.user_id === user_id) ?? null;
  }

  /**
   * Step 3 (QR-mesa) — bell filter. The bell shows every notification
   * that is EITHER a store-wide broadcast (no `data.target_user_id` set
   * or the `data` column itself is SQL NULL) OR directed at the caller
   * (`data.target_user_id === user_id`). Notifications targeted at
   * another user are filtered out so a mesero who is NOT assigned to a
   * table does not see the call-waiter bell.
   *
   * Filtering is done in SQL via the Prisma JSON-path `equals` operator
   * (`data->>'target_user_id' IS NULL` for the broadcast branch and
   * `data->>'target_user_id' = $userId` for the targeted branch) — no
   * in-memory filtering, no pagination regression.
   */
  /**
   * QUI-854 — fail-closed multi-tenant. Un consumidor sin `store_id` resuelto
   * (token de tienda roto o viejo) NO debe ver absolutamente nada, ni
   * broadcasts cross-store ni ítems ajenos. Devuelve un resultado vacío.
   */
  private isStaffContext(): boolean {
    const context = RequestContextService.getContext();
    // STORE_ADMIN / ORG_ADMIN / VENDIX_ADMIN son staff. Todo lo demás
    // (STORE_ECOMMERCE, CUSTOMER, etc.) es cliente: solo ve sus propias
    // notificaciones dirigidas, jamás broadcasts de la tienda.
    return (
      context?.app_type === 'STORE_ADMIN' ||
      context?.app_type === 'ORG_ADMIN' ||
      context?.app_type === 'VENDIX_ADMIN'
    );
  }

  /**
   * QUI-1439 — filas que ve la persona, para CONTARLAS. Es el mismo filtro de
   * `findAll` partido en dos ramas que no se cruzan (avisos de la tienda y avisos
   * dirigidos a ella): cada una usa su índice parcial de `notifications`. Con un
   * solo `OR` había que abrir todos los avisos de la tienda para contarlos.
   * El destinatario se compara como texto porque así está en el índice.
   */
  private visibleRowsSql(filters: string[], user_param: number): string {
    const rows = (audience: string) =>
      `SELECT n.is_read FROM notifications n WHERE ${[...filters, audience].join(' AND ')}`;
    const targeted = rows(
      `(n.data->>'target_user_id') = ($${user_param}::int)::text`,
    );
    return this.isStaffContext()
      ? `${rows(`(n.data->>'target_user_id') IS NULL`)} UNION ALL ${targeted}`
      : targeted;
  }

  async findAll(user_id: number, query_dto: NotificationQueryDto) {
    const { page = 1, limit = 20, type, is_read } = query_dto;
    const skip = (page - 1) * limit;
    const store_id = RequestContextService.getStoreId();

    // QUI-854 — fail-closed: sin store_id no se consulta nada.
    if (!store_id) {
      return {
        data: [],
        unread_count: 0,
        meta: { total: 0, page, limit, total_pages: 0 },
      };
    }

    // Prisma 7 Json path filter with `equals: null` is broken — use raw SQL.
    const filters: string[] = [`n.store_id = $${1}`];
    const params: any[] = [store_id];
    let idx = 2;

    if (type) {
      filters.push(`n.type = $${idx++}`);
      params.push(type);
    }
    if (is_read !== undefined) {
      filters.push(`n.is_read = $${idx++}`);
      params.push(is_read);
    }

    const user_param = idx++;
    params.push(user_id);
    // Staff: show broadcast OR self-targeted notifications.
    // Cliente: SOLO notificaciones dirigidas a él (/ecommerce uso legítimo:
    // booking reschedule, llamadas de mesa). Nunca broadcasts de la tienda.
    const audience = this.isStaffContext()
      ? `(
        n.data IS NULL
        OR n.data->>'target_user_id' IS NULL
        OR (n.data->>'target_user_id')::int = $${user_param}
      )`
      : `(n.data->>'target_user_id')::int = $${user_param}`;
    const where = `WHERE ${[...filters, audience].join(' AND ')}`;

    const [data, counts] = await Promise.all([
      this.prisma.$queryRawUnsafe<any>(
        `SELECT n.* FROM notifications n ${where} ORDER BY n.created_at DESC LIMIT $${idx++} OFFSET $${idx++}`,
        ...params,
        limit,
        skip,
      ),
      this.prisma.$queryRawUnsafe<any>(
        `SELECT COUNT(*)::int AS total, (COUNT(*) FILTER (WHERE NOT v.is_read))::int AS unread
         FROM (${this.visibleRowsSql(filters, user_param)}) v`,
        ...params,
      ),
    ]);

    const total = counts?.[0]?.total ?? 0;
    const unread_count = counts?.[0]?.unread ?? 0;

    return {
      data,
      unread_count,
      meta: {
        total,
        page,
        limit,
        total_pages: Math.ceil(total / limit),
      },
    };
  }

  /**
   * Step 3 (QR-mesa) — unread count applies the same per-user bell
   * filter as `findAll` so the bell badge doesn't inflate with
   * notifications targeted at other users.
   */
  async getUnreadCount(user_id: number) {
    const store_id = RequestContextService.getStoreId();
    // QUI-854 — fail-closed: sin store_id no se cuenta nada.
    if (!store_id) {
      return { count: 0 };
    }
    const filters = [`n.store_id = $${1}`, 'n.is_read = false'];
    const result = await this.prisma.$queryRawUnsafe<any>(
      `SELECT COUNT(*)::int AS total FROM (${this.visibleRowsSql(filters, 2)}) v`,
      store_id,
      user_id,
    );

    return { count: result?.[0]?.total ?? 0 };
  }

  async markRead(id: number) {
    const store_id = RequestContextService.getStoreId();
    const user_id = RequestContextService.getUserId();
    // QUI-854 — fail-closed y scoped: solo se puede marcar leída una
    // notificación de la propia tienda; un cliente solo la propia.
    // Prisma 7 JSON path filters están rotos con equals:null — raw SQL.
    const conditions: string[] = [`n.id = $${1}`, `n.store_id = $${2}`];
    const params: any[] = [id, store_id ?? -1];
    let next = 3;

    if (!this.isStaffContext()) {
      conditions.push(`(n.data->>'target_user_id')::int = $${next++}`);
      params.push(user_id);
    }

    const found = await this.prisma.$queryRawUnsafe<any>(
      `SELECT n.id FROM notifications n WHERE ${conditions.join(' AND ')}`,
      ...params,
    );
    if (found.length === 0) {
      throw new NotFoundException(`Notification #${id} not found`);
    }

    return this.notificationsModel.update({
      where: { id },
      data: { is_read: true, updated_at: new Date() },
    });
  }

  async markAllRead() {
    const store_id = RequestContextService.getStoreId();
    const user_id = RequestContextService.getUserId();
    // QUI-854 — mark-all siempre scoped por tienda; un cliente solo marca
    // sus propias notificaciones dirigidas, nunca broadcasts ni ítems ajenos.
    if (!store_id) {
      return { count: 0 };
    }
    const conditions: string[] = [`n.store_id = $${1}`];
    const params: any[] = [store_id];
    let next = 2;

    if (!this.isStaffContext()) {
      conditions.push(`(n.data->>'target_user_id')::int = $${next++}`);
      params.push(user_id);
    }

    const result = await this.prisma.$executeRawUnsafe(
      `UPDATE notifications n SET is_read = true, updated_at = NOW()
       WHERE ${conditions.join(' AND ')}`,
      ...params,
    );
    return { count: result ?? 0 };
  }

  async getSubscriptions(user_id: number) {
    return this.subscriptionsModel.findMany({
      where: { user_id },
    });
  }

  async updateSubscription(user_id: number, dto: UpdateSubscriptionDto) {
    const context = this.getContext();
    const store_id = context.store_id!;
    const defaults = resolveEffectiveChannels(dto.type);

    return this.subscriptionsModel.upsert({
      where: {
        store_id_user_id_type: {
          store_id,
          user_id,
          type: dto.type,
        },
      },
      update: {
        ...(dto.in_app !== undefined && { in_app: dto.in_app }),
        ...(dto.email !== undefined && { email: dto.email }),
      },
      // The channel the request does not send keeps the value the user had in
      // effect until now: the catalog default (D1: e-mail off).
      create: {
        store_id,
        user_id,
        type: dto.type,
        in_app: dto.in_app ?? defaults.push,
        email: dto.email ?? defaults.email,
      },
    });
  }

  async initDefaultSubscriptions(user_id: number) {
    const context = this.getContext();
    const store_id = context.store_id!;

    const types = [
      'new_order',
      'order_status_change',
      'low_stock',
      'new_customer',
      'payment_received',
      // QUI-1197 F4 — la IA del asistente de pagos avisa de un comprobante
      // sospechoso; sin la fila el web push lo filtraría.
      'payment_receipt_suspicious',
      // QUI-1449 — cada pago que el asistente valida solo.
      'payment_auto_validated',
      // QUI-1488 — una transferencia cobrada no aparece en el banco.
      'payment_not_seen',
      'layaway_payment_received',
      'layaway_payment_reminder',
      'layaway_overdue',
      'layaway_completed',
      'layaway_cancelled',
      'new_review',
      // QUI-647 — vencimientos de Cuentas por Pagar. El cron `ApDueNotificationsJob`
      // ya las emite; sin esta fila el web push las filtraba (sendToStore consulta
      // `notification_subscriptions.in_app`) y el toggle no existía en la UI.
      'ap_installment_due_soon',
      'ap_installment_overdue',
      // Recordatorio de cuota de venta a crédito (`CreditInstallmentRemindersJob`).
      'credit_installment_reminder',
      // Billing-warning detection — opt-in bell row for "no recurring credential
      // persisted" and "automatic charge failed" paths. The
      // `SubscriptionPaymentBillingWarningListener` emits both via
      // `notificationsService.createAndBroadcast` after stamping the
      // `billing_warning_logs` dedupe row.
      'auto_renew_disabled_no_credential',
      'auto_renew_charge_failed',
      // H4.3 — recordatorio de marzo para renovar el RNT del hotel; sin la
      // fila el web push lo filtraría. Se apaga en Configuración → Hotelería.
      'lodging_rnt_renewal',
      // QUI-1083 — alertas fiscales del `FiscalAlertsJob`.
      'certificate_expiry_fiscal',
      'resolution_range_low_fiscal',
      'onboarding_stale_fiscal',
    ];

    const existing = await this.subscriptionsModel.findMany({
      where: { user_id },
    });

    const existing_types = new Set(existing.map((s: any) => s.type));
    const missing = types.filter((t) => !existing_types.has(t));

    if (missing.length > 0) {
      await this.subscriptionsModel.createMany({
        data: missing.map((type) => ({
          store_id,
          user_id,
          type,
          in_app: true,
          email: false,
        })),
      });
    }

    return this.getSubscriptions(user_id);
  }
}
