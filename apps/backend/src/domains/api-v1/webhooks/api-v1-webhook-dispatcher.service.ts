import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { Prisma } from '@prisma/client';
import { EncryptionService } from '../../../common/services/encryption.service';
import { StorePrismaService } from '../../../prisma/services/store-prisma.service';
import { buildSignatureHeader } from '../../store/workflows/webhooks/webhook-signature';
import {
  WebhookTransport,
  httpsWebhookTransport,
} from '../../store/workflows/webhooks/webhook-transport';
import {
  WebhookUrlError,
  assertWebhookUrl,
} from '../../store/workflows/webhooks/webhook-url-policy';
import {
  API_V1_WEBHOOK_ATTEMPT_LOG_MAX,
  API_V1_WEBHOOK_BACKOFF_MINUTES,
  API_V1_WEBHOOK_BATCH,
  API_V1_WEBHOOK_CYCLE_BUDGET_MS,
  API_V1_WEBHOOK_HEADERS,
  API_V1_WEBHOOK_LOCK_MS,
  API_V1_WEBHOOK_MAX_ATTEMPTS,
  API_V1_WEBHOOK_STORED_TEXT_MAX,
} from './api-v1-webhook.constants';

/** One entry of `attempt_log`. */
export interface WebhookAttemptLogEntry {
  attempt: number;
  at: string;
  status_code: number | null;
  error: string | null;
  duration_ms: number;
}

export type DeliveryOutcome = 'delivered' | 'failed' | 'dead' | 'skipped';

function clip(text: string): string {
  return text.length > API_V1_WEBHOOK_STORED_TEXT_MAX
    ? `${text.slice(0, API_V1_WEBHOOK_STORED_TEXT_MAX)}…`
    : text;
}

/** Delay after the failed attempt number `attempts` (1-based). */
export function backoffMinutes(attempts: number): number {
  const i = Math.min(Math.max(attempts, 1), API_V1_WEBHOOK_BACKOFF_MINUTES.length) - 1;
  return API_V1_WEBHOOK_BACKOFF_MINUTES[i];
}

/**
 * Delivers `/v1` webhooks. Every 30 s (worker only: `main.ts` unmounts crons
 * elsewhere) it claims due deliveries with `FOR UPDATE SKIP LOCKED`, so two
 * workers never send the same one, and POSTs each to its subscription:
 *  - body = the stored payload, byte for byte on every retry;
 *  - `X-Vendix-Signature: t=<unix>,v1=hex(hmac_sha256(secret, "<t>.<body>"))`,
 *    `X-Vendix-Event-Id` (stable), `X-Vendix-Event`, `X-Vendix-Delivery` and
 *    `X-Vendix-Test: true` on simulated events;
 *  - 2xx = delivered; anything else retries after 1m, 5m, 30m, 2h, 12h and
 *    is `dead` after the sixth attempt. A disabled or deleted subscription, a
 *    URL the policy refuses or an undecryptable secret is `dead` at once.
 * Each attempt is prepended to `attempt_log` (last 10 kept).
 */
@Injectable()
export class ApiV1WebhookDispatcher {
  private readonly logger = new Logger(ApiV1WebhookDispatcher.name);
  private running = false;

  /** Replaced in tests; production uses the vetted https transport. */
  transport: WebhookTransport = httpsWebhookTransport;

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly encryption: EncryptionService,
  ) {}

  @Cron(CronExpression.EVERY_30_SECONDS)
  async handle(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      const deadline = Date.now() + API_V1_WEBHOOK_CYCLE_BUDGET_MS;
      while (Date.now() < deadline) {
        const ids = await this.claim(API_V1_WEBHOOK_BATCH);
        if (ids.length === 0) break;
        for (const id of ids) {
          try {
            await this.deliver(id);
          } catch (e) {
            this.logger.error(
              `Webhook delivery ${id} crashed: ${(e as Error)?.message}`,
            );
          }
        }
      }
    } catch (e) {
      this.logger.error(`Webhook dispatch failed: ${(e as Error)?.message}`);
    } finally {
      this.running = false;
    }
  }

  /** Claims due deliveries (and ones a crashed worker left locked). */
  async claim(limit: number, now = new Date()): Promise<bigint[]> {
    const lockedUntil = new Date(now.getTime() + API_V1_WEBHOOK_LOCK_MS);
    const rows = await this.prisma.withoutScope().$queryRaw<
      Array<{ id: bigint }>
    >(Prisma.sql`
      UPDATE "api_webhook_deliveries"
         SET "status" = 'processing', "locked_until" = ${lockedUntil}
       WHERE "id" IN (
         SELECT "id" FROM "api_webhook_deliveries"
          WHERE ("status" IN ('pending', 'failed') AND "next_attempt_at" <= ${now})
             OR ("status" = 'processing' AND "locked_until" < ${now})
          ORDER BY "next_attempt_at" ASC, "id" ASC
          LIMIT ${limit}
          FOR UPDATE SKIP LOCKED)
      RETURNING "id"`);
    return rows.map((r) => r.id);
  }

  /** One attempt for one delivery. */
  async deliver(id: bigint, now = new Date()): Promise<DeliveryOutcome> {
    const db = this.prisma.withoutScope();
    const delivery = await db.api_webhook_deliveries.findFirst({ where: { id } });
    if (!delivery || delivery.status === 'delivered' || delivery.status === 'dead') {
      return 'skipped';
    }
    // Same store on both sides, always: a delivery never crosses stores.
    const subscription = await db.api_webhook_subscriptions.findFirst({
      where: { id: delivery.subscription_id, store_id: delivery.store_id },
    });
    const attempts = delivery.attempts + 1;
    const previous = Array.isArray(delivery.attempt_log)
      ? (delivery.attempt_log as unknown as WebhookAttemptLogEntry[])
      : [];
    const finish = async (
      outcome: Exclude<DeliveryOutcome, 'skipped'>,
      entry: Omit<WebhookAttemptLogEntry, 'attempt' | 'at'>,
    ): Promise<DeliveryOutcome> => {
      const log = [
        { attempt: attempts, at: now.toISOString(), ...entry },
        ...previous,
      ].slice(0, API_V1_WEBHOOK_ATTEMPT_LOG_MAX);
      await db.api_webhook_deliveries.updateMany({
        where: { id, store_id: delivery.store_id },
        data: {
          status: outcome,
          attempts,
          status_code: entry.status_code,
          last_error: entry.error,
          last_attempt_at: now,
          locked_until: null,
          delivered_at: outcome === 'delivered' ? now : null,
          next_attempt_at:
            outcome === 'failed'
              ? new Date(now.getTime() + backoffMinutes(attempts) * 60_000)
              : null,
          attempt_log: log as unknown as Prisma.InputJsonValue,
        },
      });
      return outcome;
    };
    const permanent = (error: string) =>
      finish('dead', { status_code: null, error: clip(error), duration_ms: 0 });

    if (!subscription || !subscription.is_active || subscription.deleted_at) {
      return permanent('Suscripción desactivada o eliminada');
    }
    try {
      assertWebhookUrl(subscription.url);
    } catch (e) {
      if (e instanceof WebhookUrlError) return permanent(e.message);
      throw e;
    }
    let secret: string;
    try {
      secret = this.encryption.decrypt(subscription.secret_enc);
    } catch {
      return permanent('No se pudo descifrar el secreto de firma; crea la suscripción de nuevo');
    }

    const body = JSON.stringify(delivery.payload);
    const timestamp = Math.floor(now.getTime() / 1000);
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      'User-Agent': 'Vendix-Webhooks/1.0',
      [API_V1_WEBHOOK_HEADERS.signature]: buildSignatureHeader(secret, timestamp, body),
      [API_V1_WEBHOOK_HEADERS.event]: delivery.event_type,
      [API_V1_WEBHOOK_HEADERS.eventId]: delivery.event_id,
      [API_V1_WEBHOOK_HEADERS.delivery]: String(delivery.id),
    };
    if (subscription.environment === 'test') {
      headers[API_V1_WEBHOOK_HEADERS.test] = 'true';
    }

    const started = Date.now();
    let status_code: number | null = null;
    let failure: string;
    try {
      const res = await this.transport({ url: subscription.url, headers, body });
      status_code = res.status;
      if (res.status >= 200 && res.status < 300) {
        return finish('delivered', {
          status_code,
          error: null,
          duration_ms: Date.now() - started,
        });
      }
      failure = `HTTP ${res.status}${res.body ? `: ${res.body.replace(/\s+/g, ' ')}` : ''}`;
    } catch (e) {
      failure = (e as Error)?.message ?? 'La solicitud falló';
    }
    return finish(attempts >= API_V1_WEBHOOK_MAX_ATTEMPTS ? 'dead' : 'failed', {
      status_code,
      error: clip(failure),
      duration_ms: Date.now() - started,
    });
  }
}
