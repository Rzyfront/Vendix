import { Inject, Injectable, Logger } from '@nestjs/common';
import { randomUUID } from 'crypto';
import type Redis from 'ioredis';
import { REDIS_CLIENT } from '@common/redis/redis.module';
import { type ErrorCodeEntry, ErrorCodes, VendixHttpException } from '../../../../common/errors';

const HOLD_MS = 20_000;
const WAIT_MS = 10_000;
const RETRY_MS = 100;
/** Solo suelta el turno quien lo tiene. */
const RELEASE = `if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) end return 0`;

/**
 * Dos activaciones del mismo celular a la vez pasan de a una: la segunda ya
 * encuentra al cliente que creó la primera. Sin Redis se sigue: la base impide
 * dos tarjetas con el mismo celular.
 */
@Injectable()
export class LoyaltyTurnService {
  private readonly logger = new Logger(LoyaltyTurnService.name);

  constructor(@Inject(REDIS_CLIENT) private readonly redis: Redis) {}

  /** `busy`: lo que se responde si el turno no llega a tiempo. */
  async run<T>(
    name: string,
    work: () => Promise<T>,
    busy: ErrorCodeEntry = ErrorCodes.LOYALTY_ENROLL_BUSY,
  ): Promise<T> {
    const key = `loyalty:turn:${name}`;
    const owner = randomUUID();
    const taken = await this.take(key, owner, busy);
    try {
      return await work();
    } finally {
      if (taken) {
        await this.redis
          .eval(RELEASE, 1, key, owner)
          .catch((error: Error) => this.logger.warn(`Turno sin soltar: ${error.message}`));
      }
    }
  }

  /** `true` la primera vez en ese plazo. Sin Redis, siempre. */
  async first(name: string, within_ms: number): Promise<boolean> {
    try {
      return (await this.redis.set(`loyalty:first:${name}`, '1', 'PX', within_ms, 'NX')) === 'OK';
    } catch (error) {
      this.logger.warn(`Sin plazo por Redis: ${(error as Error).message}`);
      return true;
    }
  }

  private async take(key: string, owner: string, busy: ErrorCodeEntry): Promise<boolean> {
    const deadline = Date.now() + WAIT_MS;
    for (;;) {
      let answer: string | null;
      try {
        answer = await this.redis.set(key, owner, 'PX', HOLD_MS, 'NX');
      } catch (error) {
        this.logger.warn(`Sin turno por Redis: ${(error as Error).message}`);
        return false;
      }
      if (answer === 'OK') return true;
      if (Date.now() >= deadline) {
        throw new VendixHttpException(busy);
      }
      await new Promise((resolve) => setTimeout(resolve, RETRY_MS));
    }
  }
}
