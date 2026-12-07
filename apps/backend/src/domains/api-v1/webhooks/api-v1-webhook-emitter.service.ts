import { Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { StorePrismaService } from '../../../prisma/services/store-prisma.service';
import type { ApiKeyEnvironment } from '../../store/integrations/api-keys/api-key.constants';
import type { V1Document } from '../fiscal/api-v1-documents.service';
import {
  ApiV1WebhookBody,
  ApiV1WebhookEvent,
  V1RadianEvent,
  webhookEventId,
} from './api-v1-webhook.constants';

export interface PublishArgs {
  store_id: number;
  environment: ApiKeyEnvironment;
  type: ApiV1WebhookEvent;
  document: V1Document;
  radian_event?: V1RadianEvent;
}

/**
 * Enqueues one delivery per active subscription of the SAME store and
 * environment subscribed to the event. Only enqueues: the HTTP call, the
 * signature and the retries belong to `ApiV1WebhookDispatcher`.
 *
 * Runs from event listeners (no request context) and from `/v1` simulations,
 * so it uses the unscoped client with an explicit `store_id` + `environment`
 * filter on every query: that filter IS the isolation between stores.
 *
 * Never throws: a webhook problem must never fail an emission.
 */
@Injectable()
export class ApiV1WebhookEmitter {
  private readonly logger = new Logger(ApiV1WebhookEmitter.name);

  constructor(private readonly prisma: StorePrismaService) {}

  /**
   * Whether the store has at least one active subscription of `environment`
   * to any of `types`. Lets callers skip building the payload (re-reading the
   * document) for the many stores that never subscribed to anything.
   */
  async hasSubscribers(
    store_id: number,
    environment: ApiKeyEnvironment,
    types: ApiV1WebhookEvent[],
  ): Promise<boolean> {
    const hit = await this.prisma
      .withoutScope()
      .api_webhook_subscriptions.findFirst({
        where: {
          store_id,
          environment,
          is_active: true,
          deleted_at: null,
          event_types: { hasSome: types },
        },
        select: { id: true },
      });
    return !!hit;
  }

  async publish(args: PublishArgs, now = new Date()): Promise<number> {
    try {
      const db = this.prisma.withoutScope();
      const subscriptions: Array<{ id: number }> =
        await db.api_webhook_subscriptions.findMany({
          where: {
            store_id: args.store_id,
            environment: args.environment,
            is_active: true,
            deleted_at: null,
            event_types: { has: args.type },
          },
          select: { id: true },
        });
      if (subscriptions.length === 0) return 0;
      const body: ApiV1WebhookBody = {
        id: webhookEventId({
          environment: args.environment,
          store_id: args.store_id,
          type: args.type,
          document_id: args.document.id,
          extra: args.radian_event?.id,
        }),
        type: args.type,
        api_version: 'v1',
        created_at: now.toISOString(),
        environment: args.environment,
        test: args.environment === 'test',
        data: {
          document: args.document,
          ...(args.radian_event ? { radian_event: args.radian_event } : {}),
        },
      };
      // skipDuplicates + unique (subscription_id, event_id): an event already
      // enqueued for a subscription is never enqueued again.
      const result = await db.api_webhook_deliveries.createMany({
        data: subscriptions.map((s) => ({
          store_id: args.store_id,
          subscription_id: s.id,
          event_id: body.id,
          event_type: body.type,
          payload: body as unknown as Prisma.InputJsonValue,
          status: 'pending',
          next_attempt_at: now,
        })),
        skipDuplicates: true,
      });
      return result.count;
    } catch (e) {
      this.logger.error(
        `Could not enqueue webhook ${args.type} for store ${args.store_id}: ${(e as Error)?.message}`,
      );
      return 0;
    }
  }

  /**
   * Events of a `/v1` simulation (test key): the simulated document is always
   * accepted, so it is issued and accepted at once. Same `test_` id for the
   * same Idempotency-Key and body, so a replay enqueues nothing new.
   */
  async publishSimulation(
    store_id: number,
    document: V1Document & { emission?: unknown },
  ): Promise<void> {
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    const { emission, ...doc } = document;
    for (const type of ['document.issued', 'document.accepted'] as const) {
      await this.publish({ store_id, environment: 'test', type, document: doc });
    }
  }
}
