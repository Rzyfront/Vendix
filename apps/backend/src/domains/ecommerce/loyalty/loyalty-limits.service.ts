import { Inject, Injectable, Logger } from '@nestjs/common';
import type Redis from 'ioredis';
import { REDIS_CLIENT } from '@common/redis/redis.module';
import { bucketHash } from '@common/utils/client-ip.util';
import { ErrorCodes, VendixHttpException } from '../../../common/errors';

export interface EnrollAttempt {
  store_id: number;
  /** El celular ya normalizado. */
  phone: string;
  ip: string;
  /** Identificador al azar que guarda el navegador. */
  device?: string;
}

const MINUTES_10 = 600;
const HOUR = 3_600;
/** Contar y poner el vencimiento van juntos: un contador sin vencimiento bloquearía para siempre. */
const COUNT = `
local count = redis.call('INCR', KEYS[1])
if redis.call('TTL', KEYS[1]) < 0 then redis.call('EXPIRE', KEYS[1], ARGV[1]) end
return count`;
const DEVICE = /^[A-Za-z0-9-]{16,64}$/;

/**
 * Un local comparte wifi: el tope corto es por teléfono y el de la red es amplio.
 * El identificador del teléfono se puede cambiar, así que la red, la tienda y el
 * celular escrito también tienen tope.
 */
@Injectable()
export class LoyaltyLimitsService {
  private readonly logger = new Logger(LoyaltyLimitsService.name);

  constructor(@Inject(REDIS_CLIENT) private readonly redis: Redis) {}

  async checkEnroll({ store_id, phone, ip, device }: EnrollAttempt): Promise<void> {
    const known = device && DEVICE.test(device) ? `device:${device}` : `no-device:${ip}`;
    const limits: Array<[string, number, number]> = [
      [known, 5, MINUTES_10],
      [`network:${ip}`, 60, MINUTES_10],
      [`phone:${phone}`, 10, HOUR],
      ['store', 600, HOUR],
    ];
    for (const [name, max, seconds] of limits) {
      if (!(await this.allows(`loyalty:enroll:${store_id}:${bucketHash(name)}`, max, seconds))) {
        throw new VendixHttpException(ErrorCodes.LOYALTY_ENROLL_BUSY);
      }
    }
  }

  /** Sin Redis no se bloquea a nadie: queda el tope general de la ruta. */
  private async allows(key: string, max: number, seconds: number): Promise<boolean> {
    try {
      return Number(await this.redis.eval(COUNT, 1, key, seconds)) <= max;
    } catch (error) {
      this.logger.warn(`Límite sin contar: ${(error as Error).message}`);
      return true;
    }
  }
}
