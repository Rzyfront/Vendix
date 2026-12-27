import { Inject, Injectable, Logger } from '@nestjs/common';
import type Redis from 'ioredis';
import { REDIS_CLIENT } from '@common/redis/redis.module';
import { GlobalPrismaService } from '../../../prisma/services/global-prisma.service';
import { ErrorCodes, VendixHttpException } from '../../../common/errors';
import { NOTIFICATION_FLOWS } from './flows/notification-flow-catalog';
import {
  NotificationFlowPolicyService,
  NotificationFlowRecipientsOverride,
} from './flows/notification-flow-policy.service';
import { NotificationChannelFlags } from './notification-catalog';
import {
  NotificationPreferenceGroup,
  NotificationPreferencesService,
} from './notification-preferences.service';
import { NotificationsPushService } from './notifications-push.service';
import { NotificationEmailService } from './notification-email.service';
import { NotificationRecipientsService } from './notification-recipients.service';
import { acquireNotificationTestSlot } from './notification-test-cooldown';

export { NOTIFICATION_TEST_COOLDOWN_MS } from './notification-test-cooldown';
export const MY_NOTIFICATIONS_ROUTE = '/admin/my-notifications';

export interface MyNotificationsView {
  groups: NotificationPreferenceGroup[];
  /** Maestro de tienda `notifications.email_enabled`. */
  store_email_enabled: boolean;
  /** Correo del usuario enmascarado (`j***@dominio.com`), o null si no tiene. */
  user_email: string | null;
}

export type NotificationTestEmailStatus =
  | 'sent'
  | 'off'
  | 'no_email'
  | 'store_disabled'
  | 'failed';

export interface NotificationTestResult {
  /** `enabled`: tiene al menos un aviso con Dispositivo encendido. */
  push: { enabled: boolean; devices: number };
  email: { status: NotificationTestEmailStatus; to: string | null };
}

/** Flows that emit each type; several variants may share one. */
const FLOW_KEYS_BY_TYPE = NOTIFICATION_FLOWS.reduce((byType, flow) => {
  if (flow.audience !== 'admin') return byType;
  for (const { type } of flow.match) {
    byType.set(type, (byType.get(type) ?? new Set<string>()).add(flow.key));
  }
  return byType;
}, new Map<string, Set<string>>());

/** `juan@correo.com` → `j***@correo.com`. */
export function maskEmail(email: string | null | undefined): string | null {
  const value = email?.trim();
  if (!value) return null;
  const at = value.lastIndexOf('@');
  if (at < 1) return '***';
  return `${value[0]}***${value.slice(at)}`;
}

/**
 * Pantalla "Mis notificaciones" (plan §3.2): lo que ve y prueba cada persona
 * del personal en SU tienda. No requiere permisos de configuración: solo
 * usuario y tienda en contexto.
 */
@Injectable()
export class MyNotificationsService {
  private readonly logger = new Logger(MyNotificationsService.name);
  /** Respaldo en memoria del freno de la prueba cuando Redis no responde. */
  private readonly lastTest = new Map<string, number>();

  constructor(
    private readonly global_prisma: GlobalPrismaService,
    private readonly preferences: NotificationPreferencesService,
    private readonly push_service: NotificationsPushService,
    private readonly email_service: NotificationEmailService,
    private readonly recipients: NotificationRecipientsService,
    private readonly flow_policy: NotificationFlowPolicyService,
    @Inject(REDIS_CLIENT) private readonly redis: Redis,
  ) {}

  async getView(store_id: number, user_id: number): Promise<MyNotificationsView> {
    const [groups, user, store_email_enabled] = await Promise.all([
      this.groupsGivenByStore(store_id, user_id),
      this.global_prisma.users.findUnique({
        where: { id: user_id },
        select: { email: true },
      }),
      this.email_service.isStoreEmailEnabled(store_id).catch((error: unknown) => {
        this.logger.warn(
          `Store ${store_id} email master unreadable: ${(error as Error)?.message}`,
        );
        return true;
      }),
    ]);
    return { groups, store_email_enabled, user_email: maskEmail(user?.email) };
  }

  /**
   * "Enviarme una prueba": un aviso al propio usuario por los canales que
   * tenga encendidos en al menos un tipo. El correo se envía en el acto (no
   * pasa por la cola) para que la persona vea si llegó o por qué no.
   */
  async sendTest(
    store_id: number,
    user_id: number,
    now: number = Date.now(),
  ): Promise<NotificationTestResult> {
    if (!(await this.acquireTestSlot(store_id, user_id, now))) {
      throw new VendixHttpException(ErrorCodes.NOTIFICATION_TEST_RATE_LIMITED);
    }

    const recipient = (await this.recipients.classify(store_id, [user_id])).get(user_id);
    if (!recipient || recipient.kind !== 'staff') {
      return { push: { enabled: false, devices: 0 }, email: { status: 'off', to: null } };
    }

    const types = (await this.groupsGivenByStore(store_id, user_id)).flatMap(
      (group) => group.types,
    );
    const pushOn = types.some((t) => t.channels.push && t.effective.push);
    const emailOn = types.some((t) => t.channels.email && t.effective.email);
    const title = 'Aviso de prueba';
    const body = 'Así te llegarán los avisos de Vendix.';

    let devices = 0;
    if (pushOn) {
      devices = await this.global_prisma.push_subscriptions.count({
        where: { store_id, user_id },
      });
      if (devices > 0) {
        await this.push_service.sendToUser(store_id, user_id, 'notification_test', title, body, {
          url: MY_NOTIFICATIONS_ROUTE,
        });
      }
    }

    const to = maskEmail(recipient.email);
    let status: NotificationTestEmailStatus;
    if (!emailOn) status = 'off';
    else if (!recipient.email) status = 'no_email';
    else if (!(await this.storeEmailEnabled(store_id))) status = 'store_disabled';
    else {
      const result = await this.email_service.send({
        store_id,
        to: recipient.email,
        first_name: recipient.first_name,
        title,
        body,
        url: MY_NOTIFICATIONS_ROUTE,
      });
      status = result.success ? 'sent' : 'failed';
      if (!result.success) {
        this.logger.warn(`Test e-mail to user ${user_id} (store ${store_id}) failed: ${result.error}`);
      }
    }
    return { push: { enabled: pushOn, devices }, email: { status, to } };
  }

  /**
   * QUI-1228 (P7): the store decides which notices exist and for whom; the
   * person adjusts only those. Leaves out the notices the store switched off
   * or sends to others, and the channels it closed. Only what is offered
   * changes: saved preferences stay, and they apply again if the store gives
   * the notice back.
   */
  private async groupsGivenByStore(
    store_id: number,
    user_id: number,
  ): Promise<NotificationPreferenceGroup[]> {
    const groups = await this.preferences.getGroupedForUser(store_id, user_id);
    const given = await Promise.all(
      groups.map(async (group) => {
        const types = await Promise.all(
          group.types.map(async (item) => {
            const open = await this.channelsGivenByStore(store_id, user_id, item.type);
            const channels = {
              push: item.channels.push && open.push,
              email: item.channels.email && open.email,
            };
            return channels.push || channels.email ? { ...item, channels } : null;
          }),
        );
        return { ...group, types: types.filter((item) => item !== null) };
      }),
    );
    return given.filter((group) => group.types.length > 0);
  }

  private async channelsGivenByStore(
    store_id: number,
    user_id: number,
    type: string,
  ): Promise<NotificationChannelFlags> {
    const flow_keys = FLOW_KEYS_BY_TYPE.get(type);
    // Without a flow the store has nothing to decide about it.
    if (!flow_keys) return { push: true, email: true };
    const given: NotificationChannelFlags = { push: false, email: false };
    for (const key of flow_keys) {
      const flow = await this.flow_policy.resolveFlow(store_id, key);
      if (!flow.enabled) continue;
      if (flow.recipients && !(await this.isRecipient(store_id, user_id, flow.recipients))) continue;
      given.push ||= flow.in_app;
      given.email ||= flow.email_enabled;
    }
    return given;
  }

  /**
   * QUI-1380: the store sends this flow and this person is among those who
   * get it. A flow without bell nor e-mail counts as switched off.
   */
  async receivesFlow(store_id: number, user_id: number, flow_key: string): Promise<boolean> {
    const flow = await this.flow_policy.resolveFlow(store_id, flow_key);
    if (!flow.enabled || !(flow.in_app || flow.email_enabled)) return false;
    return !flow.recipients || this.isRecipient(store_id, user_id, flow.recipients);
  }

  /**
   * Same rule as the send: chosen people and roles, or the administrators if they
   * resolve to nobody, or the whole store if it has no administrators.
   */
  private async isRecipient(
    store_id: number,
    user_id: number,
    chosen: NotificationFlowRecipientsOverride,
  ): Promise<boolean> {
    try {
      const by_role = await this.recipients.userIdsByRoles(store_id, chosen.role_ids);
      const staff = await this.activeStaff(store_id, [...chosen.user_ids, ...by_role]);
      if (staff.length > 0) return staff.includes(user_id);
      const admins = await this.activeStaff(store_id, await this.recipients.adminUserIds(store_id));
      return admins.length === 0 || admins.includes(user_id);
    } catch (error) {
      // Showing one notice too many is better than hiding one the person gets.
      this.logger.warn(`Store ${store_id} flow recipients unreadable: ${(error as Error)?.message}`);
      return true;
    }
  }

  private async activeStaff(store_id: number, user_ids: number[]): Promise<number[]> {
    const ids = [...new Set(user_ids)];
    const people = await this.recipients.classify(store_id, ids);
    return ids.filter((id) => people.get(id)?.kind === 'staff');
  }

  private async storeEmailEnabled(store_id: number): Promise<boolean> {
    try {
      return await this.email_service.isStoreEmailEnabled(store_id);
    } catch {
      return false;
    }
  }

  private acquireTestSlot(store_id: number, user_id: number, now: number): Promise<boolean> {
    return acquireNotificationTestSlot(
      this.redis,
      this.lastTest,
      this.logger,
      `notifications:test:${store_id}:${user_id}`,
      now,
    );
  }
}
