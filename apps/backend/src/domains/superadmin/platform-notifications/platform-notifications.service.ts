import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { notification_severity_enum, Prisma } from '@prisma/client';
import { GlobalPrismaService } from '../../../prisma/services/global-prisma.service';
import {
  isPlatformNotificationType,
  PLATFORM_SUPER_ADMIN_ROLE_NAMES,
  PlatformNotificationType,
} from './platform-notification-catalog';
import { PlatformNotificationsSseService } from './platform-notifications-sse.service';
import { PlatformNotificationsPushService } from './platform-notifications-push.service';

export interface NotifyPlatformInput {
  type: PlatformNotificationType;
  title: string;
  body: string;
  data?: Record<string, unknown>;
  severity?: notification_severity_enum;
}

export interface PlatformNotificationQuery {
  page?: number;
  limit?: number;
  type?: string;
  is_read?: boolean;
}

/**
 * QUI-658 — the super-admin platform notification feed.
 *
 * Writes and reads only `notifications.scope = 'platform'` rows. The emitter
 * never chooses scope or store: `notifyPlatform` always writes
 * `scope: 'platform'` + `store_id: null` (and the DB CHECK
 * `notifications_scope_store_consistency_chk` rejects any other mix), so a
 * platform fact can never land in a store bell and vice versa.
 *
 * Visibility for a super-admin: every platform row that is either untargeted
 * (`data` NULL or without `target_user_id`) or targeted at them. It never
 * depends on any other key of the `data` JSON.
 */
@Injectable()
export class PlatformNotificationsService {
  private readonly logger = new Logger(PlatformNotificationsService.name);

  constructor(
    private readonly prisma: GlobalPrismaService,
    private readonly sse_service: PlatformNotificationsSseService,
    private readonly push_service: PlatformNotificationsPushService,
  ) {}

  /**
   * Fan out one platform fact to every active super-admin: one row per person
   * (independent `is_read`), live SSE and Web Push. Never throws —
   * notifications must not break the emitter's main flow. Returns how many
   * rows were written.
   */
  async notifyPlatform(input: NotifyPlatformInput): Promise<number> {
    try {
      if (!isPlatformNotificationType(input?.type)) {
        this.logger.warn(
          `notifyPlatform: rejected type "${String(input?.type)}" (not in the platform catalog)`,
        );
        return 0;
      }

      const superAdmins = await this.prisma.users.findMany({
        where: {
          state: 'active',
          user_roles: {
            some: { roles: { name: { in: PLATFORM_SUPER_ADMIN_ROLE_NAMES } } },
          },
        },
        select: { id: true },
      });

      if (superAdmins.length === 0) {
        this.logger.warn(`notifyPlatform(${input.type}): no super-admin user found`);
        return 0;
      }

      const rows = await this.prisma.notifications.createManyAndReturn({
        data: superAdmins.map((u) => ({
          scope: 'platform' as const,
          store_id: null,
          type: input.type,
          severity: input.severity ?? 'info',
          title: input.title,
          body: input.body,
          data: {
            ...(input.data ?? {}),
            target_user_id: u.id,
          } as Prisma.InputJsonValue,
        })),
      });

      for (const row of rows) {
        const target = (row.data as { target_user_id?: number } | null)
          ?.target_user_id;
        if (typeof target !== 'number') continue;

        this.sse_service.pushToUser(target, {
          id: row.id,
          type: row.type,
          title: row.title,
          body: row.body,
          data: row.data,
          created_at: row.created_at.toISOString(),
        });

        void this.push_service
          .sendToUser(target, row.type, row.title, row.body, {
            ...(input.data ?? {}),
            notification_id: row.id,
          })
          .catch(() => undefined);
      }

      return rows.length;
    } catch (err) {
      this.logger.error(
        `notifyPlatform: failed to dispatch — ${
          err instanceof Error ? err.stack : String(err)
        }`,
      );
      return 0;
    }
  }

  /** `scope = 'platform'` + visible to `user_id` (see class doc). */
  private visibleTo(user_id: number): Prisma.Sql {
    return Prisma.sql`n.scope = 'platform'
      AND (
        n.data IS NULL
        OR n.data->>'target_user_id' IS NULL
        OR n.data->>'target_user_id' = ${String(user_id)}
      )`;
  }

  async findAll(user_id: number, query: PlatformNotificationQuery = {}) {
    const page = Math.max(1, Number(query.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(query.limit) || 20));
    const skip = (page - 1) * limit;

    const filters: Prisma.Sql[] = [this.visibleTo(user_id)];
    if (query.type) filters.push(Prisma.sql`n.type::text = ${query.type}`);
    if (query.is_read !== undefined) {
      filters.push(Prisma.sql`n.is_read = ${query.is_read}`);
    }
    const where = Prisma.join(filters, ' AND ');

    // ORDER BY created_at DESC is served by notifications_scope_created_at_idx.
    const [data, totalResult, unread] = await Promise.all([
      this.prisma.$queryRaw<any[]>(
        Prisma.sql`SELECT n.* FROM notifications n WHERE ${where}
          ORDER BY n.created_at DESC LIMIT ${limit} OFFSET ${skip}`,
      ),
      this.prisma.$queryRaw<{ total: number }[]>(
        Prisma.sql`SELECT COUNT(*)::int AS total FROM notifications n WHERE ${where}`,
      ),
      this.getUnreadCount(user_id),
    ]);

    const total = totalResult?.[0]?.total ?? 0;
    return {
      data,
      unread_count: unread.count,
      meta: {
        total,
        page,
        limit,
        total_pages: Math.ceil(total / limit),
      },
    };
  }

  async getUnreadCount(user_id: number): Promise<{ count: number }> {
    const result = await this.prisma.$queryRaw<{ total: number }[]>(
      Prisma.sql`SELECT COUNT(*)::int AS total FROM notifications n
        WHERE n.is_read = false AND ${this.visibleTo(user_id)}`,
    );
    return { count: result?.[0]?.total ?? 0 };
  }

  /** Only a platform row visible to the caller can be marked; store rows 404. */
  async markRead(id: number, user_id: number) {
    const found = await this.prisma.$queryRaw<{ id: number }[]>(
      Prisma.sql`SELECT n.id FROM notifications n
        WHERE n.id = ${id} AND ${this.visibleTo(user_id)}`,
    );
    if (!found?.length) {
      throw new NotFoundException(`Notification #${id} not found`);
    }
    return this.prisma.notifications.update({
      where: { id },
      data: { is_read: true, updated_at: new Date() },
    });
  }

  async markAllRead(user_id: number): Promise<{ count: number }> {
    const count = await this.prisma.$executeRaw(
      Prisma.sql`UPDATE notifications n SET is_read = true, updated_at = NOW()
        WHERE n.is_read = false AND ${this.visibleTo(user_id)}`,
    );
    return { count: count ?? 0 };
  }
}
