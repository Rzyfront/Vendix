import { Inject, Injectable } from '@nestjs/common';
import type Redis from 'ioredis';
import { REDIS_CLIENT } from '../../../../common/redis/redis.module';
import {
  MCP_KEY_PER_MINUTE,
  MCP_OAUTH_PER_MINUTE,
  MCP_STORE_PER_DAY,
  MCP_STORE_PER_MINUTE,
} from '../mcp.constants';

/**
 * Cupos por llave y por tienda. Si Redis no responde, lanza: sin poder contar
 * no se atiende (el que llama responde «no disponible»).
 */
@Injectable()
export class McpLimitsService {
  constructor(@Inject(REDIS_CLIENT) private readonly redis: Redis) {}

  /** Segundos que faltan para reintentar, o `null` si hay cupo. */
  async takeMinute(
    api_key_id: number,
    store_id: number,
    messages: number,
    now = Date.now(),
  ): Promise<number | null> {
    const minute = Math.floor(now / 60_000);
    const byKey = await this.add(`mcp:min:key:${api_key_id}:${minute}`, messages, 120);
    // Lo que una llave gasta de más no le quita cupo al resto de la tienda.
    const over =
      byKey > MCP_KEY_PER_MINUTE ||
      (await this.add(`mcp:min:store:${store_id}:${minute}`, messages, 120)) >
        MCP_STORE_PER_MINUTE;
    return over ? Math.max(1, Math.ceil(((minute + 1) * 60_000 - now) / 1000)) : null;
  }

  /** Lo mismo para el inicio de sesión, donde todavía no hay llave: por IP. */
  async takeOauth(
    step: keyof typeof MCP_OAUTH_PER_MINUTE,
    ip: string,
    now = Date.now(),
  ): Promise<number | null> {
    const minute = Math.floor(now / 60_000);
    const used = await this.add(`mcp:min:oauth:${step}:${ip}:${minute}`, 1, 120);
    return used > MCP_OAUTH_PER_MINUTE[step]
      ? Math.max(1, Math.ceil(((minute + 1) * 60_000 - now) / 1000))
      : null;
  }

  /** `false` cuando la tienda ya usó las consultas de su día. */
  async takeDay(store_id: number, day: string): Promise<boolean> {
    const used = await this.add(`mcp:day:store:${store_id}:${day}`, 1, 172_800);
    return used <= MCP_STORE_PER_DAY;
  }

  private async add(key: string, by: number, ttl: number): Promise<number> {
    const results = await this.redis
      .multi()
      .incrby(key, by)
      .expire(key, ttl)
      .exec();
    const [error, value] = results?.[0] ?? [new Error('sin respuesta'), null];
    if (error || typeof value !== 'number') {
      throw error ?? new Error('Redis no contó la petición');
    }
    return value;
  }
}
