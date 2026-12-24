import { randomUUID } from 'crypto';
import { Inject, Injectable, Logger } from '@nestjs/common';
import type Redis from 'ioredis';
import { REDIS_CLIENT } from '@common/redis/redis.module';
import { ErrorCodes, VendixHttpException } from '@common/errors';
import type { BulkImageUploadResultDto } from './dto';

/** Si el servidor se cae a mitad de una parte, la sesión se libera en este tiempo. */
const LOCK_TTL_MS = 120_000;
const LOCK_RENEW_MS = 30_000;
/** Cuánto se recuerda una parte terminada, para quien perdió la respuesta. */
const RESULT_TTL_SECONDS = 24 * 60 * 60;

const COMPARE_AND_DELETE = `if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end`;
const COMPARE_AND_PEXPIRE = `if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('pexpire', KEYS[1], ARGV[2]) else return 0 end`;

/**
 * Memoria de la carga de imágenes por ZIP: qué partes terminaron y si hay una
 * en curso. Toda clave lleva la tienda.
 *
 * Si Redis no responde, la carga sigue: las fotos llevan la sesión en su ruta y
 * por eso tampoco se repiten (ver `ProductsBulkImageService.processSkuFolder`).
 */
@Injectable()
export class BulkImageSessionService {
  private readonly logger = new Logger(BulkImageSessionService.name);

  constructor(@Inject(REDIS_CLIENT) private readonly redis: Redis) {}

  private partKey(storeId: number, sessionId: string, part: string): string {
    return `bulk-images:part:${storeId}:${sessionId}:${part}`;
  }

  async findPart(
    storeId: number,
    sessionId: string,
    part: string,
  ): Promise<BulkImageUploadResultDto | null> {
    try {
      const raw = await this.redis.get(this.partKey(storeId, sessionId, part));
      return raw ? (JSON.parse(raw) as BulkImageUploadResultDto) : null;
    } catch (error) {
      this.logger.warn(`No se leyó la parte ${part} de ${sessionId}: ${String(error)}`);
      return null;
    }
  }

  /** `false` si no quedó guardada. */
  async savePart(
    storeId: number,
    sessionId: string,
    part: string,
    result: BulkImageUploadResultDto,
  ): Promise<boolean> {
    try {
      await this.redis.set(
        this.partKey(storeId, sessionId, part),
        JSON.stringify(result),
        'EX',
        RESULT_TTL_SECONDS,
      );
      return true;
    } catch (error) {
      this.logger.warn(`No se guardó la parte ${part} de ${sessionId}: ${String(error)}`);
      return false;
    }
  }

  /** Una sola ejecución por sesión; la segunda recibe `BULK_IMG_IN_PROGRESS`. */
  async exclusive<T>(
    storeId: number,
    sessionId: string,
    task: () => Promise<T>,
  ): Promise<T> {
    const key = `bulk-images:lock:${storeId}:${sessionId}`;
    const token = randomUUID();
    let locked: string | null;
    try {
      locked = await this.redis.set(key, token, 'PX', LOCK_TTL_MS, 'NX');
    } catch (error) {
      this.logger.warn(`Carga ${sessionId} sin candado: ${String(error)}`);
      return task();
    }
    if (locked !== 'OK') {
      throw new VendixHttpException(
        ErrorCodes.BULK_IMG_IN_PROGRESS,
        'Esta parte todavía se está cargando. Espera un momento y continúa.',
      );
    }
    const renewal = setInterval(() => {
      this.redis
        .eval(COMPARE_AND_PEXPIRE, 1, key, token, String(LOCK_TTL_MS))
        .catch((error) => this.logger.warn(`Candado sin renovar: ${String(error)}`));
    }, LOCK_RENEW_MS);
    renewal.unref();
    try {
      return await task();
    } finally {
      clearInterval(renewal);
      await this.redis
        .eval(COMPARE_AND_DELETE, 1, key, token)
        .catch((error) => this.logger.warn(`Candado sin soltar: ${String(error)}`));
    }
  }
}
