import { randomUUID } from 'crypto';
import { Injectable, Logger, Optional } from '@nestjs/common';
import { notification_type_enum, notifications, Prisma } from '@prisma/client';
import { GlobalPrismaService } from '../../../prisma/services/global-prisma.service';
import { NotificationsSseService } from './notifications-sse.service';
import { NotificationsPushService } from './notifications-push.service';
import { NotificationPreferencesService } from './notification-preferences.service';
import {
  NotificationRecipient,
  NotificationRecipientsService,
} from './notification-recipients.service';
import { NotificationEmailService } from './notification-email.service';
import { getNotificationCatalogEntry } from './notification-catalog';
import {
  EffectiveNotificationFlow,
  NotificationFlowPolicyService,
  NotificationFlowRecipientsOverride,
  liveSoundPayload,
  offersNoSound,
} from './flows/notification-flow-policy.service';
import { getNotificationFlow } from './flows/notification-flow-catalog';
import { NoticeSilenceService } from './silence/notice-silence.service';
import { ReadyEmail } from './silence/notice-silence.util';
import { VendixWhatsappOutboxService } from './vendix-whatsapp/vendix-whatsapp-outbox.service';

/** How long the whole-staff list of a broadcast e-mail is reused. */
export const BROADCAST_TARGETS_TTL_MS = 10_000;
/** Recipients of one notice delivered at once. */
export const DELIVERIES_IN_PARALLEL = 10;

export interface NotifyInput {
  store_id: number;
  user_ids: number[];
  type: notification_type_enum | string;
  title: string;
  body: string;
  data?: Record<string, unknown> | null;
  /**
   * Idempotencia de las entregas por canal (hoy el correo): una sola fila por
   * (tienda, usuario, canal, dedupe_key). Sin clave se usa la fila de la
   * campana (`notification:<id>`), única por llamada.
   */
  dedupe_key?: string | null;
  /**
   * Solo el puente legado `sendToUser`: acepta clientes finales vinculados a
   * la tienda (campana + dispositivo, nunca correo). Por defecto, solo
   * personal activo de la tienda.
   */
  allow_store_customers?: boolean;
  /**
   * Internal: the flow the caller already resolved for this same emission,
   * so it is not read twice (QUI-1196). Omitted, it is resolved here.
   */
  flow?: EffectiveNotificationFlow;
}

/** Qué pasó con el correo de un destinatario. */
export type NotifyEmailOutcome =
  | 'queued'
  | 'duplicate'
  | 'off'
  | 'not_supported'
  | 'no_email'
  /** La tienda apagó el correo: maestro `email_enabled` o el correo del flujo. */
  | 'store_disabled'
  | 'failed';

export interface NotifyRecipientResult {
  user_id: number;
  status: 'delivered' | 'skipped' | 'failed';
  /**
   * Por qué no se entregó (status `skipped`/`failed`). `flow_disabled`: la
   * tienda apagó el flujo del aviso (QUI-1196).
   */
  reason?: 'not_store_member' | 'flow_disabled' | 'error';
  notification: notifications | null;
  push: boolean;
  email: NotifyEmailOutcome | null;
}

/** Contenido de la entrega tal como se mostró en la campana. */
export interface NotificationDeliveryPayload {
  title: string;
  body: string;
  url: string | null;
  /**
   * Flujo del aviso (QUI-1196): al enviar se vuelve a consultar su correo y
   * su plantilla. `null` en filas encoladas antes del módulo de flujos.
   */
  flow_key: string | null;
  /**
   * Datos del aviso, solo en filas sin campana (flujo con la campana apagada y
   * el correo encendido): sin fila en `notifications`, los jobs que no repiten
   * un aviso miran aquí qué ya salió (QUI-1196).
   */
  data?: Record<string, unknown> | null;
  /**
   * Correo ya armado que esperó el fin del silencio de la persona (QUI-1395):
   * sale tal cual, sin plantilla.
   */
  email?: ReadyEmail | null;
}

/** Correo de un aviso difundido a toda la tienda (sin destinatarios elegidos). */
export interface QueueBroadcastEmailInput {
  store_id: number;
  type: notification_type_enum | string;
  title: string;
  body: string;
  data?: Record<string, unknown> | null;
  flow_key: string | null;
  /** Fila de la campana, si el flujo la tiene encendida. */
  notification: notifications | null;
  /**
   * Clave estable del emisor para un aviso que no debe repetirse (membresía y
   * fin de periodo, año del RNT…). Con ella el correo sale una sola vez por
   * persona aunque el job vuelva a correr con la campana apagada. Sin ella,
   * la fila de la campana o una clave única por llamada.
   */
  dedupe_key?: string | null;
  /**
   * Personas que el emisor ya eligió (administradores de una PQR). Sin la
   * lista, todo el personal activo de la tienda. Igual se descarta a quien no
   * sea personal activo de la tienda.
   */
  user_ids?: number[];
}

/**
 * Única puerta de los avisos personales (odd/tasks/recordatorios-notificaciones.md
 * §3.1a). Antes de todo consulta el flujo de la tienda (QUI-1196, S6.2): flujo
 * apagado = nada para nadie; campana apagada = sin fila, SSE ni push; correo
 * del flujo apagado = sin correo. Lo que la tienda permite se combina con la
 * preferencia de cada persona (tienda Y persona). Por cada destinatario:
 *
 * 1. Lo descarta si no es personal activo de ESA tienda (o cliente de la
 *    tienda, solo con `allow_store_customers`). Nunca avisa a otra tienda.
 * 2. Campana: fila en `notifications` con `data.target_user_id` + SSE a su
 *    subject (con el sonido del flujo), siempre que el flujo tenga la campana
 *    encendida: es el historial.
 * 3. Dispositivo: web push a sus `push_subscriptions` de esa tienda, solo si
 *    su preferencia efectiva de Dispositivo está encendida y no está en su
 *    horario sin molestar ni en pausa (QUI-1395).
 * 4. Correo: fila en `notification_deliveries` (idempotente por dedupe_key)
 *    solo si su preferencia efectiva de Correo está encendida, tiene correo y
 *    el maestro de tienda no lo apagó. La entrega real la hace
 *    `NotificationDeliveriesJob` con reintentos.
 *
 * Nunca lanza: un aviso jamás rompe el flujo de negocio que lo origina.
 */
@Injectable()
export class NotificationDispatcher {
  private readonly logger = new Logger(NotificationDispatcher.name);
  /** Whole-staff broadcast targets per store, for a short burst. */
  private readonly broadcastTargets = new Map<
    number,
    { at: number; targets: NotificationRecipient[] }
  >();
  private readonly emailMasters = new Map<number, { at: number; enabled: boolean }>();

  constructor(
    private readonly global_prisma: GlobalPrismaService,
    private readonly sse_service: NotificationsSseService,
    private readonly push_service: NotificationsPushService,
    private readonly preferences: NotificationPreferencesService,
    private readonly recipients: NotificationRecipientsService,
    private readonly email_service: NotificationEmailService,
    private readonly flow_policy: NotificationFlowPolicyService,
    private readonly silence: NoticeSilenceService,
    // QUI-1380: optional so the dispatcher works the same without the Vendix channel.
    @Optional() private readonly vendix_whatsapp?: VendixWhatsappOutboxService,
  ) {}

  async notify(input: NotifyInput): Promise<NotifyRecipientResult[]> {
    const type = String(input.type);
    let user_ids = [...new Set(input.user_ids)];
    try {
      const flow =
        input.flow ?? (await this.flow_policy.resolveEmission(input.store_id, type, input.data));
      if (!flow.enabled) {
        return user_ids.map((user_id) => ({
          user_id,
          status: 'skipped',
          reason: 'flow_disabled',
          notification: null,
          push: false,
          email: null,
        }));
      }

      const own = new Set(user_ids);
      if (flow.copies) user_ids = await this.withCopies(input.store_id, user_ids, flow.copies, type);

      // One read for the notice's own people and its copies. Only the own
      // people may be store customers (`allow_store_customers`, the buyer of
      // an order): a copy reaches active staff only, the same rule as
      // `copyRecipients`, so a chosen person who is now just a customer of the
      // store never gets the bell row, the live event nor the push.
      const classified = await this.recipients.classify(input.store_id, user_ids, {
        allow_store_customers: input.allow_store_customers,
      });
      const eligible = new Map(
        [...classified].filter(([user_id, recipient]) => own.has(user_id) || recipient.kind === 'staff'),
      );
      const skipped: NotifyRecipientResult[] = user_ids
        .filter((id) => !eligible.has(id))
        .map((user_id) => ({
          user_id,
          status: 'skipped',
          reason: 'not_store_member',
          notification: null,
          push: false,
          email: null,
        }));
      if (skipped.length > 0) {
        this.logger.debug(
          `[${type}] store ${input.store_id}: skipped users ${skipped
            .map((s) => s.user_id)
            .join(',')} (not active members of the store)`,
        );
      }
      if (eligible.size === 0) return skipped;

      const prefs = await this.preferences.resolveForUsers(
        input.store_id,
        [...eligible.keys()],
        type,
      );
      // Tipo con interruptor de Correo por persona (tareas, rutas): tienda Y
      // persona. Sin ese interruptor (avisos difundidos, dirigidos de mesa o
      // reparto) el correo existe solo si la tienda lo encendió en el flujo, y
      // entonces le llega a cada destinatario del personal (QUI-1196, S6.4).
      const personalEmail = getNotificationCatalogEntry(type)?.channels.email ?? false;
      const emailCapable = personalEmail || flow.hub_email;
      const wantsEmail = (user_id: number) =>
        personalEmail ? prefs.get(user_id)?.email ?? false : flow.hub_email;
      // Correo del flujo apagado por la tienda = igual que el maestro apagado.
      const storeEmail = flow.hub_email
        ? await this.storeEmailEnabled(
            input.store_id,
            emailCapable && [...eligible.values()].some(
              (r) => r.kind === 'staff' && wantsEmail(r.user_id),
            ),
          )
        : false;

      // A staff bell without sound (`bell_sound: false`) is one its emitter
      // always wrote as a bare row, without stream nor push: chosen
      // recipients keep that same channel (QUI-1196).
      const definition = flow.flow_key ? getNotificationFlow(flow.flow_key) : undefined;
      const rowOnly = definition !== undefined && offersNoSound(definition);

      // Quiet hours and pause of each staff member: the bell keeps the notice,
      // the device stays quiet and the e-mail waits in its job (QUI-1395). A
      // customer's notice is never held.
      const silent =
        flow.in_app && !rowOnly
          ? await this.silence.silentPeople(
              input.store_id,
              [...eligible.values()].filter((r) => r.kind === 'staff').map((r) => r.user_id),
              type,
              'device',
            )
          : new Map<number, Date>();

      // A few people at a time (each delivery never throws): a notice to many
      // chosen recipients does not write its rows one after another.
      const delivered: NotifyRecipientResult[] = [];
      const people = [...eligible.values()];
      for (let i = 0; i < people.length; i += DELIVERIES_IN_PARALLEL) {
        delivered.push(
          ...(await Promise.all(
            people.slice(i, i + DELIVERIES_IN_PARALLEL).map((recipient) =>
              this.deliverTo(input, type, flow.flow_key, recipient, {
                in_app: flow.in_app,
                row_only: rowOnly,
                sound_id: flow.sound_id,
                push:
                  !rowOnly &&
                  !silent.has(recipient.user_id) &&
                  (prefs.get(recipient.user_id)?.push ?? true),
                email: wantsEmail(recipient.user_id),
                emailCapable,
                storeEmail,
              }),
            ),
          )),
        );
      }
      // Staff only (checked again by the outbox); never throws nor delays the rest.
      void this.vendix_whatsapp?.enqueue({
        store_id: input.store_id,
        type,
        data: input.data,
        flow_key: flow.flow_key,
        user_ids: delivered.filter((r) => r.status === 'delivered').map((r) => r.user_id),
      });
      return [...skipped, ...delivered];
    } catch (error) {
      this.logger.error(
        `[${type}] notify failed for store ${input.store_id}: ${(error as Error)?.message}`,
      );
      return user_ids.map((user_id) => ({
        user_id,
        status: 'failed',
        reason: 'error',
        notification: null,
        push: false,
        email: null,
      }));
    }
  }

  /**
   * Roles y personas que la tienda eligió para recibir también una copia de
   * este aviso dirigido (QUI-1196, S8.4). Solo candidatos: `notify` y
   * `copyRecipients` dejan únicamente al personal activo. Si los roles
   * no se pueden leer, el aviso sale igual a su persona y a las personas
   * elegidas.
   */
  private async withCopies(
    store_id: number,
    user_ids: number[],
    copies: NotificationFlowRecipientsOverride,
    type: string,
  ): Promise<number[]> {
    let by_role: number[] = [];
    if (copies.role_ids.length > 0) {
      try {
        by_role = await this.recipients.userIdsByRoles(store_id, copies.role_ids);
      } catch (error) {
        this.logger.warn(
          `[${type}] store ${store_id}: copy roles unresolved, the notice goes to its own people: ${(error as Error)?.message}`,
        );
      }
    }
    return [...new Set([...user_ids, ...by_role, ...copies.user_ids])];
  }

  /**
   * People who get a copy of a targeted notice that an emitter writes on its
   * own (PQR to the store administrators): the roles and people the store
   * chose, kept only if they are still active staff of the store (S8.4).
   * Never throws: on a failure the notice goes to its own people only.
   */
  async copyRecipients(
    store_id: number,
    flow: Pick<EffectiveNotificationFlow, 'copies'>,
    type: string,
  ): Promise<number[]> {
    if (!flow.copies) return [];
    try {
      const ids = await this.withCopies(store_id, [], flow.copies, type);
      if (ids.length === 0) return [];
      const eligible = await this.recipients.classify(store_id, ids);
      return ids.filter((id) => eligible.get(id)?.kind === 'staff');
    } catch (error) {
      this.logger.warn(
        `[${type}] store ${store_id}: copies unresolved, the notice goes to its own people: ${(error as Error)?.message}`,
      );
      return [];
    }
  }

  /**
   * Correo de un aviso difundido cuyo flujo tiene el correo encendido y sin
   * destinatarios elegidos (QUI-1196, S6.2): una fila en
   * `notification_deliveries` por cada persona del personal activo de la
   * tienda con correo (o de las que el emisor ya eligió, `user_ids`), si el
   * maestro de tienda no lo apagó. Los difundidos no
   * tienen interruptor de Correo por persona: decide la tienda. Devuelve
   * cuántas filas nuevas se encolaron.
   *
   * Sin `dedupe_key` nunca lanza. Con `dedupe_key` el emisor es un job que
   * vuelve a intentarlo en su siguiente corrida: si el correo no se pudo
   * encolar (ni leer el maestro), lanza para que no lo dé por enviado; la
   * clave impide que el reintento lo duplique (S8.7).
   */
  async queueBroadcastEmail(input: QueueBroadcastEmailInput): Promise<number> {
    const type = String(input.type);
    try {
      const targets = await this.broadcastEmailTargets(input.store_id, input.user_ids);
      if (targets.length === 0) return 0;
      const master = input.dedupe_key
        ? await this.emailMaster(input.store_id)
        : await this.storeEmailEnabled(input.store_id, true);
      if (!master) return 0;

      const dedupe_key = (
        input.dedupe_key ||
        (input.notification ? `notification:${input.notification.id}` : `notice:${randomUUID()}`)
      ).slice(0, 191);
      const { count } = await this.global_prisma.notification_deliveries.createMany({
        data: targets.map((recipient) => ({
          store_id: input.store_id,
          notification_id: input.notification?.id ?? null,
          user_id: recipient.user_id,
          channel: 'email' as const,
          type: type as notification_type_enum,
          dedupe_key,
          payload: deliveryPayload(
            input,
            input.flow_key,
            !input.notification,
          ) as unknown as Prisma.InputJsonValue,
        })),
        skipDuplicates: true,
      });
      return count;
    } catch (error) {
      this.logger.error(
        `[${type}] broadcast e-mail not queued for store ${input.store_id}: ${(error as Error)?.message}`,
      );
      if (input.dedupe_key) throw error;
      return 0;
    }
  }

  /** `null` = no hizo falta mirarlo (nadie pidió correo). */
  /**
   * Active staff with e-mail a broadcast mails. The whole-staff list is kept
   * per store for {@link BROADCAST_TARGETS_TTL_MS}, so an emitter that loops
   * (low stock per product) reads it once per burst, not once per notice
   *. People named by the emitter are always classified again.
   */
  private async broadcastEmailTargets(
    store_id: number,
    user_ids: number[] | undefined,
  ): Promise<NotificationRecipient[]> {
    const now = Date.now();
    if (!user_ids) {
      const kept = this.broadcastTargets.get(store_id);
      if (kept && now - kept.at < BROADCAST_TARGETS_TTL_MS) return kept.targets;
    }
    const staff = await this.recipients.classify(
      store_id,
      user_ids ?? (await this.recipients.staffUserIds(store_id)),
    );
    const targets = [...staff.values()].filter((r) => r.kind === 'staff' && !!r.email);
    if (!user_ids) {
      for (const [id, kept] of this.broadcastTargets) {
        if (now - kept.at >= BROADCAST_TARGETS_TTL_MS) this.broadcastTargets.delete(id);
      }
      this.broadcastTargets.set(store_id, { at: now, targets });
    }
    return targets;
  }

  /**
   * Store e-mail master, kept per store for {@link BROADCAST_TARGETS_TTL_MS}
   * like the staff list: an emitter that loops (low stock per product) reads
   * it once per burst (S8.7). The e-mail job reads it again before sending,
   * so a master switched off meanwhile still stops the e-mail. A failed read
   * is not kept and throws.
   */
  private async emailMaster(store_id: number): Promise<boolean> {
    const now = Date.now();
    const kept = this.emailMasters.get(store_id);
    if (kept && now - kept.at < BROADCAST_TARGETS_TTL_MS) return kept.enabled;
    const enabled = await this.email_service.isStoreEmailEnabled(store_id);
    for (const [id, old] of this.emailMasters) {
      if (now - old.at >= BROADCAST_TARGETS_TTL_MS) this.emailMasters.delete(id);
    }
    this.emailMasters.set(store_id, { at: now, enabled });
    return enabled;
  }

  private async storeEmailEnabled(
    store_id: number,
    needed: boolean,
  ): Promise<boolean | null> {
    if (!needed) return null;
    try {
      return await this.emailMaster(store_id);
    } catch (error) {
      // Sin poder leer el maestro no se encola: mejor un correo menos que uno
      // que el dueño apagó.
      this.logger.warn(
        `Store ${store_id} email master unreadable; e-mail not queued: ${(error as Error)?.message}`,
      );
      return false;
    }
  }

  private async deliverTo(
    input: NotifyInput,
    type: string,
    flow_key: string | null,
    recipient: NotificationRecipient,
    channels: {
      in_app: boolean;
      /** Solo la fila de la campana, sin SSE ni push (flujo sin sonido). */
      row_only?: boolean;
      /** Sonido efectivo del flujo (S6.3); `null` = sin sonido, `undefined` = el de la tienda, desconocido. */
      sound_id: string | null | undefined;
      push: boolean;
      email: boolean;
      emailCapable: boolean;
      storeEmail: boolean | null;
    },
  ): Promise<NotifyRecipientResult> {
    const { store_id } = input;
    const user_id = recipient.user_id;
    try {
      if (!channels.in_app) {
        // Campana del flujo apagada: ni fila, ni SSE, ni push; el correo sigue
        // su propia regla.
        const email = await this.queueEmail(input, type, flow_key, recipient, null, channels);
        return { user_id, status: 'delivered', notification: null, push: false, email };
      }

      const notification = await this.global_prisma.notifications.create({
        data: {
          store_id,
          type: type as notification_type_enum,
          title: input.title,
          body: input.body,
          data: { ...(input.data ?? {}), target_user_id: user_id } as Prisma.InputJsonValue,
        },
      });

      if (!channels.row_only) {
        this.sse_service.pushToUser(store_id, user_id, {
          id: notification.id,
          type: notification.type,
          title: notification.title,
          body: notification.body,
          data: notification.data,
          created_at: notification.created_at.toISOString(),
          // The flow sound is a staff setting: a store customer (the buyer of
          // an order) gets the event as before the module, without it.
          ...(recipient.kind === 'staff' ? liveSoundPayload(channels.sound_id) : {}),
        });
      }

      if (channels.push) {
        // Fire-and-forget, igual que antes: el push nunca bloquea ni lanza.
        this.push_service
          .sendToUser(store_id, user_id, type, input.title, input.body, input.data ?? undefined)
          .catch(() => {});
      }

      const email = await this.queueEmail(input, type, flow_key, recipient, notification, channels);
      return {
        user_id,
        status: 'delivered',
        notification,
        push: channels.push,
        email,
      };
    } catch (error) {
      this.logger.error(
        `[${type}] delivery to user ${user_id} (store ${store_id}) failed: ${(error as Error)?.message}`,
      );
      return {
        user_id,
        status: 'failed',
        reason: 'error',
        notification: null,
        push: false,
        email: null,
      };
    }
  }

  private async queueEmail(
    input: NotifyInput,
    type: string,
    flow_key: string | null,
    recipient: NotificationRecipient,
    notification: notifications | null,
    channels: { email: boolean; emailCapable: boolean; storeEmail: boolean | null },
  ): Promise<NotifyEmailOutcome> {
    if (!channels.emailCapable || recipient.kind !== 'staff') return 'not_supported';
    if (!channels.email) return 'off';
    if (!recipient.email) return 'no_email';
    if (channels.storeEmail === false) return 'store_disabled';

    const payload = deliveryPayload(input, flow_key, !notification);
    try {
      const { count } = await this.global_prisma.notification_deliveries.createMany({
        data: [
          {
            store_id: input.store_id,
            notification_id: notification?.id ?? null,
            user_id: recipient.user_id,
            channel: 'email',
            type: type as notification_type_enum,
            dedupe_key: (
              input.dedupe_key ||
              (notification ? `notification:${notification.id}` : `notice:${randomUUID()}`)
            ).slice(0, 191),
            payload: payload as unknown as Prisma.InputJsonValue,
          },
        ],
        skipDuplicates: true,
      });
      return count > 0 ? 'queued' : 'duplicate';
    } catch (error) {
      this.logger.error(
        `[${type}] e-mail delivery not queued for user ${recipient.user_id} (store ${input.store_id}): ${(error as Error)?.message}`,
      );
      return 'failed';
    }
  }
}

/** `without_bell`: the row is the only trace of the notice, so it keeps its data. */
function deliveryPayload(
  input: { title: string; body: string; data?: Record<string, unknown> | null },
  flow_key: string | null,
  without_bell: boolean,
): NotificationDeliveryPayload {
  const payload: NotificationDeliveryPayload = {
    title: input.title,
    body: input.body,
    url: extractUrl(input.data),
    flow_key,
  };
  if (without_bell && input.data) payload.data = input.data;
  return payload;
}

/** Ruta del aviso: `data.url` (CRM, bitácora, Flujos) o `data.route` (reparto). */
function extractUrl(data: NotifyInput['data']): string | null {
  const candidate = data?.url ?? data?.route;
  return typeof candidate === 'string' && candidate.trim() ? candidate.trim() : null;
}
