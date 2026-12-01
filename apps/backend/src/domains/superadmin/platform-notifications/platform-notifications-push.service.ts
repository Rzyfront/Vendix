import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { GlobalPrismaService } from '../../../prisma/services/global-prisma.service';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const webpush = require('web-push');

interface VapidDetails {
  subject: string;
  publicKey: string;
  privateKey: string;
}

/**
 * QUI-658 — Web Push for the super-admin platform feed.
 *
 * Subscriptions live in `platform_push_subscriptions` (keyed by user, no
 * store). VAPID keys are the same env vars as the store push
 * (`VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, `VAPID_SUBJECT`), read in
 * `onModuleInit` (after Secrets Manager filled `process.env`) and passed per
 * call as `vapidDetails`, so this service does not depend on the store
 * notifications module having configured `web-push` globally.
 */
@Injectable()
export class PlatformNotificationsPushService implements OnModuleInit {
  private readonly logger = new Logger(PlatformNotificationsPushService.name);
  private vapid: VapidDetails | null = null;

  constructor(private readonly global_prisma: GlobalPrismaService) {}

  onModuleInit(): void {
    const publicKey = (process.env.VAPID_PUBLIC_KEY || '')
      .replace(/\s/g, '')
      .replace(/=+$/, '');
    const privateKey = (process.env.VAPID_PRIVATE_KEY || '')
      .replace(/\s/g, '')
      .replace(/=+$/, '');
    const subject = (
      process.env.VAPID_SUBJECT || 'mailto:support@vendix.online'
    ).trim();

    if (publicKey && privateKey) {
      this.vapid = { subject, publicKey, privateKey };
    } else {
      this.logger.warn('VAPID keys not configured — platform web push disabled');
    }
  }

  getPublicKey(): string {
    return this.vapid?.publicKey ?? '';
  }

  /**
   * Push to every device of one super-admin. Fire-and-forget — never throws.
   * Expired endpoints (404/410) are removed.
   */
  async sendToUser(
    user_id: number,
    type: string,
    title: string,
    body: string,
    data?: Record<string, unknown>,
  ): Promise<void> {
    if (!this.vapid) return;
    const vapidDetails = this.vapid;

    try {
      const subs = await this.global_prisma.platform_push_subscriptions.findMany(
        { where: { user_id } },
      );
      if (subs.length === 0) return;

      const payload = JSON.stringify({
        title,
        body,
        data: { ...(data ?? {}), type },
      });

      await Promise.allSettled(
        subs.map(async (sub) => {
          try {
            await webpush.sendNotification(
              {
                endpoint: sub.endpoint,
                keys: { p256dh: sub.p256dh, auth: sub.auth },
              },
              payload,
              { vapidDetails },
            );
          } catch (err: any) {
            if (err?.statusCode === 410 || err?.statusCode === 404) {
              await this.global_prisma.platform_push_subscriptions
                .delete({ where: { id: sub.id } })
                .catch(() => undefined);
            } else {
              this.logger.warn(
                `Platform push failed for subscription #${sub.id}: ${err?.message}`,
              );
            }
          }
        }),
      );
    } catch (err: any) {
      this.logger.error(`[sendToUser] Failed: ${err?.message}`);
    }
  }

  async saveSubscription(
    user_id: number,
    subscription: { endpoint: string; keys: { p256dh: string; auth: string } },
    raw_user_agent?: string,
  ) {
    // Column is VARCHAR(512): truncate instead of failing the subscribe.
    const user_agent = raw_user_agent?.slice(0, 512);
    return this.global_prisma.platform_push_subscriptions.upsert({
      where: {
        user_id_endpoint: { user_id, endpoint: subscription.endpoint },
      },
      update: {
        p256dh: subscription.keys.p256dh,
        auth: subscription.keys.auth,
        user_agent,
        updated_at: new Date(),
      },
      create: {
        user_id,
        endpoint: subscription.endpoint,
        p256dh: subscription.keys.p256dh,
        auth: subscription.keys.auth,
        user_agent,
      },
    });
  }

  async removeSubscription(user_id: number, endpoint: string) {
    return this.global_prisma.platform_push_subscriptions.deleteMany({
      where: { user_id, endpoint },
    });
  }
}
