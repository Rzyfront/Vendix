import { Injectable, Logger } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { notification_severity_enum, notification_type_enum } from '@prisma/client';
import { GlobalPrismaService } from '../../../prisma/services/global-prisma.service';
import { PlatformNotificationsService } from '../../superadmin/platform-notifications/platform-notifications.service';
import { PLATFORM_SUPER_ADMIN_ROLE_NAMES } from '../../superadmin/platform-notifications/platform-notification-catalog';
import {
  EffectiveNotificationFlow,
  NotificationFlowPolicyService,
} from '../../store/notifications/flows/notification-flow-policy.service';
import { NotificationDispatcher } from '../../store/notifications/notification-dispatcher.service';
import {
  PQR_SOURCE_CHANNELS,
  PqrCreatedEvent,
  PqrResponseSentEvent,
} from './pqr.service';

/**
 * In-app (bell) notifications for the PQR module.
 *
 * Listens for:
 *  - pqr.created        → store-directed PQR (store_id set, not `store_panel`):
 *                          the owning store's admins;
 *                          Vendix-directed PQR (`store_id` null OR `source_channel === 'store_panel'`):
 *                          every SUPER_ADMIN (platform feed)
 *  - pqr.response_sent  → PQR without store: every SUPER_ADMIN (platform feed);
 *                          `store_panel` PQR: notifies the opposite side of `payload.actor`
 *                          (`store` reply → SUPER_ADMIN, `platform` reply → store admins);
 *                          storefront PQR: the owning store's admins
 *
 * Email-side notifications are handled separately by
 * pqr-email.service.ts (which talks to the requester / platform
 * admin inbox). This service is strictly the in-app bell.
 *
 * Audiences (QUI-658):
 *  - store audience    → rows with `scope = 'store'` (column default) and
 *                         `store_id = <ticket store>`, one per admin with
 *                         `data.target_user_id`; read through
 *                         /store/notifications.
 *  - super-admin audience → delegated to
 *                         `PlatformNotificationsService.notifyPlatform`, which
 *                         writes `scope = 'platform'` + `store_id = NULL`
 *                         rows (one per super-admin), pushes SSE + Web Push,
 *                         and is read through /superadmin/notifications.
 *                         This listener never chooses scope or store for
 *                         platform rows.
 *
 * QUI-1196: the store rows respect the store flows `pqr_new` / `pqr_update`
 * (flow or its bell off = no row). The platform feed is not a store flow.
 */
/**
 * F-006 — roles destino canónicos, compartidos por los 3 sitios de este
 * listener. Postgres compara `=` case-sensitive y el canónico en seed +
 * `roles.service.ts` es minúsculas (`super_admin`): matchear solo el literal
 * en mayúsculas dejaba los avisos sin destinatarios. Misma forma que el fix
 * ya aplicado en `handlePqrCreated` (`name: { in: [...] }`).
 */
export const PQR_SUPER_ADMIN_ROLE_NAMES = PLATFORM_SUPER_ADMIN_ROLE_NAMES;
export const PQR_STORE_RESPONSE_ROLE_NAMES = [
  'owner',
  'admin',
  'manager',
  'ORG_ADMIN',
  'org_admin',
  'STORE_ADMIN',
  'store_admin',
];

@Injectable()
export class PqrNotificationsListener {
  private readonly logger = new Logger(PqrNotificationsListener.name);

  constructor(
    private readonly globalPrisma: GlobalPrismaService,
    private readonly platformNotifications: PlatformNotificationsService,
    private readonly flowPolicy: NotificationFlowPolicyService,
    private readonly dispatcher: NotificationDispatcher,
  ) {}

  /**
   * Store administrators plus the copies the store chose for the flow
   * (QUI-1196, S8.4), each person once.
   */
  private async withFlowCopies(
    store_id: number,
    flow: EffectiveNotificationFlow,
    type: 'pqr_new' | 'pqr_update',
    admin_ids: number[],
  ): Promise<number[]> {
    const copies = await this.dispatcher.copyRecipients(store_id, flow, type);
    return [...new Set([...admin_ids, ...copies])];
  }

  /**
   * E-mail of the store flow (QUI-1196, S1.3): only when the store turned it
   * on, to the same admins as the bell. Off by default, as before the flows.
   */
  private async queueFlowEmail(
    store_id: number,
    flow: EffectiveNotificationFlow,
    notice: { type: 'pqr_new' | 'pqr_update'; title: string; body: string },
    user_ids: number[],
  ): Promise<void> {
    if (!flow.hub_email) return;
    await this.dispatcher.queueBroadcastEmail({
      store_id,
      ...notice,
      data: null,
      flow_key: flow.flow_key,
      notification: null,
      user_ids,
    });
  }

  /**
   * Broadcast a "new PQR" in-app notification to every super-admin.
   * Looks up the role via the `user_roles` table (a user can have
   * multiple roles) and writes one row per super-admin user so each
   * one has an independent is_read state.
   */
  @OnEvent('pqr.created')
  async handlePqrCreated(payload: PqrCreatedEvent) {
    try {
      const ticket = payload.ticket;
      // pqr_type lives on `payload.contact`, not on `ticket` (the
      // ticket row stores it as a category enum + a `pqr` tag).
      const pqrType = payload.contact.pqr_type;
      const typeLabel = {
        PETITION: 'Petición',
        COMPLAINT: 'Queja',
        CLAIM: 'Reclamo',
        SUGGESTION: 'Sugerencia',
      }[pqrType] ?? pqrType;

      const isStorePanelPqr =
        ticket.source_channel === PQR_SOURCE_CHANNELS.STORE_PANEL;

      if (ticket.store_id && !isStorePanelPqr) {
        const flow = await this.flowPolicy.resolveEmission(ticket.store_id, 'pqr_new');
        // The email of «Nueva PQR» goes to the store address from
        // `PqrEmailService`: here only the bell.
        if (!flow.in_app) return;
        // Store PQR: Notify store admins, owners, managers of this store
        const storeAdmins = await this.globalPrisma.users.findMany({
          where: {
            state: 'active',
            OR: [
              {
                store_users: { some: { store_id: ticket.store_id } },
                user_roles: {
                  some: {
                    roles: {
                      name: {
                        in: [
                          'owner',
                          'admin',
                          'manager',
                          'STORE_ADMIN',
                          'store_admin',
                          'ORG_ADMIN',
                          'org_admin',
                        ],
                      },
                    },
                  },
                },
              },
              {
                main_store_id: ticket.store_id,
                user_roles: {
                  some: {
                    roles: {
                      name: {
                        in: [
                          'owner',
                          'admin',
                          'manager',
                          'STORE_ADMIN',
                          'store_admin',
                        ],
                      },
                    },
                  },
                },
              },
              {
                organization_id: ticket.organization_id,
                user_roles: {
                  some: {
                    roles: {
                      name: {
                        in: [
                          'owner',
                          'admin',
                          'ORG_ADMIN',
                          'org_admin',
                        ],
                      },
                    },
                  },
                },
              },
            ],
          },
          select: { id: true },
        });

        const recipients = await this.withFlowCopies(
          ticket.store_id,
          flow,
          'pqr_new',
          storeAdmins.map((u) => u.id),
        );
        if (recipients.length === 0) {
          this.logger.warn(
            `pqr.created: no store-admin or org-admin user found for store_id=${ticket.store_id}`,
          );
          return;
        }

        const title = `Nueva ${typeLabel}: ${ticket.ticket_number}`;
        const body = `${ticket.title} — de ${payload.contact.name} (${payload.contact.email}).`;
        await this.globalPrisma.notifications.createMany({
          data: recipients.map((user_id) => ({
            store_id: ticket.store_id,
            type: notification_type_enum.pqr_new,
            severity: notification_severity_enum.info,
            title,
            body,
            data: {
              kind: 'pqr.created',
              ticket_id: ticket.id,
              ticket_number: ticket.ticket_number,
              organization_id: ticket.organization_id,
              store_id: ticket.store_id,
              pqr_type: pqrType,
              target_user_id: user_id,
            },
          })),
          skipDuplicates: false,
        });

        this.logger.log(
          `pqr.created: notified ${recipients.length} store/org admin(s) for store PQR ${ticket.ticket_number}`,
        );
        return;
      }

      // Platform PQR (no store) or store-panel PQR directed to Vendix →
      // super-admin platform feed (QUI-658 / QUI-1271).
      const notified = await this.platformNotifications.notifyPlatform({
        type: 'pqr_new',
        title: `Nueva ${typeLabel}: ${ticket.ticket_number}`,
        body: `${ticket.title} — pendiente de respuesta del equipo de soporte.`,
        data: {
          kind: 'pqr.created',
          ticket_id: ticket.id,
          ticket_number: ticket.ticket_number,
          organization_id: ticket.organization_id,
          store_id: ticket.store_id,
          pqr_type: pqrType,
          route: `/super-admin/support/pqrs/${ticket.id}`,
        },
      });

      this.logger.log(
        `pqr.created: notified ${notified} super-admin(s) about ${ticket.ticket_number}`,
      );
    } catch (err) {
      this.logger.error(
        `pqr.created: failed to dispatch in-app notifications — ${
          err instanceof Error ? err.stack : err
        }`,
      );
    }
  }

  /**
   * Notify the appropriate bell audience when a public response is posted:
   *  - Platform PQR without store → super-admins.
   *  - `store_panel` PQR → opposite side of the actor who replied
   *    (`store` follow-up → super-admins; `platform` reply → store admins).
   *  - Storefront customer PQR → owning store's admins.
   */
  @OnEvent('pqr.response_sent')
  async handlePqrResponseSent(payload: PqrResponseSentEvent) {
    try {
      const ticket = await this.globalPrisma.support_tickets.findUnique({
        where: { id: payload.ticket_id },
        select: {
          id: true,
          ticket_number: true,
          title: true,
          store_id: true,
          organization_id: true,
          source_channel: true,
        },
      });
      if (!ticket) return;

      if (!ticket.store_id) {
        // Anonymous PQR (no owning store) → super-admin audience.
        await this.notifySuperAdminsOfResponse(ticket, 'platform');
        return;
      }

      // Store-panel PQR (directed to Vendix): when the store adds a public
      // follow-up comment, notify super-admins instead of echoing back to the store.
      if (
        ticket.source_channel === PQR_SOURCE_CHANNELS.STORE_PANEL &&
        payload.actor === 'store'
      ) {
        await this.notifySuperAdminsOfResponse(ticket, 'store_panel');
        return;
      }

      const flow = await this.flowPolicy.resolveEmission(ticket.store_id, 'pqr_update');
      if (!flow.in_app && !flow.hub_email) return;

      // Look up admins of the owning store. Owner/admin/manager (más
      // ambas cajas de STORE_ADMIN) son la audiencia, igual que en
      // `handlePqrCreated`: solo `STORE_ADMIN` dejaba fuera al resto.
      const storeAdmins = await this.globalPrisma.users.findMany({
        where: {
          state: 'active',
          store_users: {
            some: { store_id: ticket.store_id },
          },
          user_roles: {
            some: { roles: { name: { in: PQR_STORE_RESPONSE_ROLE_NAMES } } },
          },
        },
        select: { id: true },
      });

      const recipients = await this.withFlowCopies(
        ticket.store_id,
        flow,
        'pqr_update',
        storeAdmins.map((u) => u.id),
      );
      if (recipients.length === 0) {
        this.logger.warn(
          `pqr.response_sent: no store-admin for store_id=${ticket.store_id}`,
        );
        return;
      }

      const title = `Tu PQRS ${ticket.ticket_number} recibió respuesta`;
      const body = `El equipo de soporte respondió: ${ticket.title}.`;
      if (flow.in_app) {
        await this.globalPrisma.notifications.createMany({
          data: recipients.map((user_id) => ({
            store_id: ticket.store_id,
            type: notification_type_enum.pqr_update,
            severity: notification_severity_enum.info,
            title,
            body,
            data: {
              kind: 'pqr.response_sent',
              ticket_id: ticket.id,
              ticket_number: ticket.ticket_number,
              target_user_id: user_id,
            },
          })),
        });
      }
      await this.queueFlowEmail(
        ticket.store_id,
        flow,
        { type: 'pqr_update', title, body },
        recipients,
      );

      this.logger.log(
        `pqr.response_sent: notified ${recipients.length} store-admin(s) for ${ticket.ticket_number}`,
      );
    } catch (err) {
      this.logger.error(
        `pqr.response_sent: failed to dispatch in-app notifications — ${
          err instanceof Error ? err.stack : err
        }`,
      );
    }
  }

  private async notifySuperAdminsOfResponse(
    ticket: {
      id: number;
      ticket_number: string;
      title: string;
      store_id?: number | null;
    },
    origin: 'platform' | 'store_panel',
  ) {
    const title =
      origin === 'store_panel'
        ? `Nueva réplica en PQRS ${ticket.ticket_number}`
        : `PQRS ${ticket.ticket_number} respondió (sin tienda)`;
    // QUI-658 — platform feed; the service fans out one row per super-admin.
    await this.platformNotifications.notifyPlatform({
      type: 'pqr_update',
      title,
      body: ticket.title,
      data: {
        kind: 'pqr.response_sent',
        ticket_id: ticket.id,
        ticket_number: ticket.ticket_number,
        ...(ticket.store_id ? { store_id: ticket.store_id } : {}),
        route: `/super-admin/support/pqrs/${ticket.id}`,
      },
    });
  }
}
