import { Inject, Injectable, Logger } from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';
import type Redis from 'ioredis';
import { REDIS_CLIENT } from '../../common/redis/redis.module';
import {
  PROVIDER_HOLD_KEY,
  PROVIDER_HOLD_QUEUE,
} from '../../common/queue/provider-hold';

export interface EmbeddingQueueHold {
  code: string;
  /** When the wait began. */
  since: number;
  /** Last time the provider refused, or the check confirmed it still does. */
  at: number;
}

/**
 * QUI-1478: keeps the indexing work waiting while the provider refuses every
 * call, instead of burning its retries. Only a pause made here is undone here:
 * a queue someone paused by hand stays paused.
 */
@Injectable()
export class EmbeddingQueueHoldService {
  private readonly logger = new Logger(EmbeddingQueueHoldService.name);

  constructor(
    @InjectQueue(PROVIDER_HOLD_QUEUE) private readonly queue: Queue,
    @Inject(REDIS_CLIENT) private readonly redis: Redis,
  ) {}

  async current(): Promise<EmbeddingQueueHold | null> {
    const raw = await this.redis.get(PROVIDER_HOLD_KEY);
    return raw ? (JSON.parse(raw) as EmbeddingQueueHold) : null;
  }

  async hold(code: string, now = Date.now()): Promise<void> {
    const current = await this.current();
    if (!current && (await this.queue.isPaused())) return; // Paused by hand.
    const next: EmbeddingQueueHold = {
      code,
      since: current?.since ?? now,
      at: now,
    };
    await this.redis.set(PROVIDER_HOLD_KEY, JSON.stringify(next));
    await this.queue.pause();
    if (!current)
      this.logger.warn(`Indexing on hold: the AI provider refuses (${code})`);
  }

  async release(): Promise<void> {
    if (!(await this.current())) return;
    // Resume first: if the process dies in between, the next check retries.
    await this.queue.resume();
    await this.redis.del(PROVIDER_HOLD_KEY);
    this.logger.log('Indexing resumed');
  }

  async waiting(): Promise<number> {
    const counts = await this.queue.getJobCounts('wait', 'paused', 'delayed');
    return Object.values(counts).reduce((sum, n) => sum + n, 0);
  }
}
