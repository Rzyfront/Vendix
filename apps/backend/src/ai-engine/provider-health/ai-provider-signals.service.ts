import { Inject, Injectable, Logger } from '@nestjs/common';
import type Redis from 'ioredis';
import { REDIS_CLIENT } from '../../common/redis/redis.module';
import {
  isProviderRefusal,
  type AIFailureCause,
} from '../providers/provider-failure';

const REFUSAL_KEY = 'ai:provider-health:refusal:';
const SUCCESS_KEY = 'ai:provider-health:success:';
const TTL_SECONDS = 7 * 24 * 60 * 60;
const SUCCESS_WRITE_EVERY_MS = 60_000;
/** Without a new refusal for this long, a later success closes the episode. */
export const REFUSAL_QUIET_MS = 10 * 60_000;

export interface ProviderRefusal {
  code: string;
  status?: number;
  /** First refusal of the current streak. */
  first_at: number;
  /** Last one. */
  at: number;
}

export interface ProviderSignals {
  refusal: ProviderRefusal | null;
  success_at: number | null;
}

/** The refusal streak ended: a call succeeded later and none was refused since. */
export function isRefusalOver(
  refusal: ProviderRefusal,
  successAt: number | null,
  now: number,
): boolean {
  return (
    successAt !== null &&
    successAt > refusal.at &&
    now - refusal.at >= REFUSAL_QUIET_MS
  );
}

/**
 * QUI-1478: what real traffic says about each AI configuration, shared by the
 * API and the worker through Redis. Only a closed code, a status and times.
 * Best effort: it never delays or breaks an AI call.
 */
@Injectable()
export class AiProviderSignalsService {
  private readonly logger = new Logger(AiProviderSignalsService.name);
  private readonly lastSuccessWrite = new Map<number, number>();

  constructor(@Inject(REDIS_CLIENT) private readonly redis: Redis) {}

  async note(
    configId: number | null | undefined,
    status: 'success' | 'error',
    failure?: AIFailureCause,
    now = Date.now(),
  ): Promise<void> {
    if (!configId) return;
    try {
      if (status === 'success') {
        if (
          now - (this.lastSuccessWrite.get(configId) ?? 0) <
          SUCCESS_WRITE_EVERY_MS
        )
          return;
        this.lastSuccessWrite.set(configId, now);
        await this.redis.set(
          `${SUCCESS_KEY}${configId}`,
          String(now),
          'EX',
          TTL_SECONDS,
        );
        return;
      }
      if (!failure || !isProviderRefusal(failure.code)) return;
      // The next success must be written at once: it is the recovery.
      this.lastSuccessWrite.delete(configId);
      const previous = await this.read(configId);
      const continues =
        previous.refusal !== null &&
        previous.refusal.code === failure.code &&
        !isRefusalOver(previous.refusal, previous.success_at, now);
      const refusal: ProviderRefusal = {
        code: failure.code,
        ...(failure.status !== undefined && { status: failure.status }),
        first_at: continues ? previous.refusal!.first_at : now,
        at: now,
      };
      await this.redis.set(
        `${REFUSAL_KEY}${configId}`,
        JSON.stringify(refusal),
        'EX',
        TTL_SECONDS,
      );
    } catch (error) {
      this.logger.warn(
        `Provider signal not stored: ${(error as Error)?.message}`,
      );
    }
  }

  async read(configId: number): Promise<ProviderSignals> {
    const [refusal, success] = await Promise.all([
      this.redis.get(`${REFUSAL_KEY}${configId}`),
      this.redis.get(`${SUCCESS_KEY}${configId}`),
    ]);
    return {
      refusal: refusal ? (JSON.parse(refusal) as ProviderRefusal) : null,
      success_at: success ? Number(success) : null,
    };
  }

  /** The key changed: neither what worked nor what was refused applies. */
  async forget(configIds: number[]): Promise<void> {
    if (configIds.length === 0) return;
    await this.redis.del(
      ...configIds.flatMap((id) => [
        `${REFUSAL_KEY}${id}`,
        `${SUCCESS_KEY}${id}`,
      ]),
    );
  }

  /** The key was proven good: older refusals no longer apply. */
  async forgetRefusals(configIds: number[]): Promise<void> {
    if (configIds.length === 0) return;
    await this.redis.del(...configIds.map((id) => `${REFUSAL_KEY}${id}`));
  }
}
