import { setTimeout as sleep } from 'timers/promises';
import { Inject, Injectable } from '@nestjs/common';
import type Redis from 'ioredis';
import { REDIS_CLIENT } from '@common/redis/redis.module';
import { PassPlatformError } from '../pass-platform';

/** Google admite 20 por segundo. A 110 ms, el viaje por la red no junta más de 10. */
export const GOOGLE_WALLET_SPACING_MS = 110;
const MAX_WAIT_MS = 5_000;
const KEY = 'loyalty:google:next-slot';

/** Reparte turnos separados con el reloj de Redis: el mismo para todos los servidores. */
const TAKE_SLOT = `
local t = redis.call('time')
local now = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
local slot = math.max(now, tonumber(redis.call('get', KEYS[1]) or '0'))
local wait = slot - now
if wait > tonumber(ARGV[2]) then return -1 end
redis.call('set', KEYS[1], string.format('%.0f', slot + tonumber(ARGV[1])), 'PX', wait + 1000)
return wait`;

/**
 * QUI-1492 §10.4 — máximo 10 peticiones por segundo a Google entre todos los
 * servidores. Sin Redis no se puede cumplir: el pase se queda en la cola.
 */
@Injectable()
export class GoogleWalletLimiter {
  constructor(@Inject(REDIS_CLIENT) private readonly redis: Redis) {}

  async wait(signal: AbortSignal): Promise<void> {
    let ms: number;
    try {
      ms = Number(await this.redis.eval(TAKE_SLOT, 1, KEY, GOOGLE_WALLET_SPACING_MS, MAX_WAIT_MS));
    } catch {
      throw new PassPlatformError('No se pudo controlar la velocidad de envío a Google');
    }
    if (ms < 0) throw new PassPlatformError('Hay muchas tarjetas en espera de Google');
    if (ms > 0) await sleep(ms, undefined, { signal });
  }
}
