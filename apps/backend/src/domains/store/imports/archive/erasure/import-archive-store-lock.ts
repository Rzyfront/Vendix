import { randomUUID } from 'node:crypto';
import { Inject, Injectable, Logger } from '@nestjs/common';
import type Redis from 'ioredis';
import { ErrorCodes, VendixHttpException } from '@common/errors';
import { REDIS_CLIENT } from '@common/redis/redis.module';

/** A dead process lets go by itself; a live one renews it, however long it takes. */
const TTL_SECONDS = 15 * 60;
const RELEASE = `if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end`;
const RENEW = `if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('expire', KEYS[1], ARGV[2]) else return 0 end`;
const BUSY_TEXT = 'Ya hay un cambio en curso en los datos del sistema anterior de esta tienda. Espera a que termine e intenta de nuevo.';

/**
 * One change at a time in the archive of a store (u6-14): attachments that
 * arrive, a set that is deleted and a person who is erased. Otherwise a PDF
 * could arrive for a row that is being erased and stay.
 */
@Injectable()
export class ImportArchiveStoreLock {
  private readonly logger = new Logger(ImportArchiveStoreLock.name);

  constructor(@Inject(REDIS_CLIENT) private readonly redis: Pick<Redis, 'set' | 'eval'>) {}

  async hold<T>(storeId: number, work: () => Promise<T>): Promise<T> {
    const key = `import:archive-change:${storeId}`;
    const token = randomUUID();
    if ((await this.redis.set(key, token, 'EX', TTL_SECONDS, 'NX')) !== 'OK') {
      throw new VendixHttpException(ErrorCodes.IMPORT_RUN_STATE_CONFLICT, BUSY_TEXT, { reason: 'archive_busy' });
    }
    const renewal = setInterval(() => {
      this.redis.eval(RENEW, 1, key, token, TTL_SECONDS).catch((error: unknown) => this.logger.warn(`Lock ${key} not renewed: ${(error as Error)?.message}`));
    }, (TTL_SECONDS * 1000) / 3);
    renewal.unref?.();
    try {
      return await work();
    } finally {
      clearInterval(renewal);
      await this.redis.eval(RELEASE, 1, key, token).catch((error: unknown) => {
        this.logger.warn(`Lock ${key} not released (it expires): ${(error as Error)?.message}`);
      });
    }
  }
}
