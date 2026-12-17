import { Inject, Injectable, Logger } from '@nestjs/common';
import * as bcrypt from 'bcrypt';
import Redis from 'ioredis';
import { REDIS_CLIENT } from '@common/redis/redis.module';
import {
  LOGIN_COUNT_TTL_MS,
  LOGIN_LOCK_MAX_ATTEMPTS,
  LOGIN_LOCK_MS,
  LoginSurface,
  loginAccountBucketKey,
  loginLockoutKeys,
} from '@common/utils/login-lockout.util';
import { describeLoginDevice } from '../helpers/login-device.util';

export interface LoginClientInfo {
  ip_address?: string;
  user_agent?: string;
}

/** Intento fallido tal como se muestra en el correo; `null` = no se conoce. */
export interface FailedLoginAttempt {
  at: Date;
  ip: string | null;
  device: string | null;
}

/** Intento admitido por la compuerta. */
export interface LoginAttempt {
  surface: LoginSurface;
  email: string;
  startedAt: number;
  /** Redis no respondió: el bloqueo se decide con las columnas de `users`. */
  degraded: boolean;
}

export interface LoginFailure {
  count: number;
  /** Este intento es el que bloqueó: solo uno por bloqueo lo recibe. */
  justLocked: boolean;
  lockedUntil: Date | null;
  attempts: FailedLoginAttempt[];
}

/** Hash de una clave aleatoria descartada: nunca coincide con nada. */
const UNMATCHABLE_HASH =
  '$2b$12$s24BZMnm3MhfoU.AqB2IoOlblpjdYYPcq60XHOUgrG116r2e22.xy';

/**
 * QUI-1264 — conteo de intentos fallidos y bloqueo del ingreso.
 *
 * Se decide por el correo escrito, no por la cuenta, así que un correo sin
 * cuenta recorre exactamente el mismo camino que uno registrado. Vive en
 * Redis y todo lo que escribe vence.
 *
 * Cada intento se cuenta ANTES de comparar la contraseña (`begin`): una ráfaga
 * en paralelo no puede probar más de `LOGIN_LOCK_MAX_ATTEMPTS` contraseñas.
 */
@Injectable()
export class LoginLockoutService {
  private readonly logger = new Logger(LoginLockoutService.name);

  /** Tiempo mínimo de una respuesta de credenciales incorrectas. */
  protected readonly failureFloorMs: number = 600;

  constructor(@Inject(REDIS_CLIENT) private readonly redis: Redis) {}

  /** Admite el intento, o responde `null` si el ingreso está bloqueado. */
  async begin(
    surface: LoginSurface,
    email: string,
  ): Promise<LoginAttempt | null> {
    const attempt = { surface, email, startedAt: Date.now() };
    const keys = loginLockoutKeys(surface, email);
    try {
      // Una sola transacción: la clave nace con vencimiento, y sumar antes de
      // mirar el bloqueo impide colarse entre la lectura y el bloqueo de otro.
      const [, count, locked] = await this.run([
        ['set', keys.count, '0', 'PX', LOGIN_COUNT_TTL_MS, 'NX'],
        ['incr', keys.count],
        ['exists', keys.locked],
      ]);
      if (locked) return null;
      if (Number(count) > LOGIN_LOCK_MAX_ATTEMPTS) {
        // Rechazado sin bloqueo (ráfaga): no deja sumado un intento que no hubo.
        await this.release({ ...attempt, degraded: false });
        return null;
      }
      return { ...attempt, degraded: false };
    } catch (error) {
      this.warn('begin', error);
      return { ...attempt, degraded: true };
    }
  }

  /**
   * Registra la contraseña incorrecta. `null` si Redis no respondió: el
   * llamador usa las columnas de `users`.
   */
  async fail(
    attempt: LoginAttempt,
    client?: LoginClientInfo,
  ): Promise<LoginFailure | null> {
    if (attempt.degraded) return null;
    const keys = loginLockoutKeys(attempt.surface, attempt.email);
    try {
      const [pushed] = await this.run([
        [
          'rpush',
          keys.failures,
          JSON.stringify(this.describeAttempt(client)),
        ],
        ['pexpire', keys.failures, LOGIN_COUNT_TTL_MS],
        ['pexpire', keys.count, LOGIN_COUNT_TTL_MS],
      ]);
      const count = Number(pushed);
      if (count < LOGIN_LOCK_MAX_ATTEMPTS) {
        return { count, justLocked: false, lockedUntil: null, attempts: [] };
      }

      // El conteo vence junto con el bloqueo: después hay 5 intentos de nuevo.
      const lockedUntil = new Date(Date.now() + LOGIN_LOCK_MS);
      const [created, entries] = await this.run([
        ['set', keys.locked, '1', 'PX', LOGIN_LOCK_MS, 'NX'],
        ['lrange', keys.failures, 0, LOGIN_LOCK_MAX_ATTEMPTS - 1],
        ['pexpire', keys.failures, LOGIN_LOCK_MS],
        ['pexpire', keys.count, LOGIN_LOCK_MS],
      ]);
      return {
        count,
        justLocked: created === 'OK',
        lockedUntil,
        attempts: (entries as string[]).map((entry) =>
          this.parseAttempt(entry),
        ),
      };
    } catch (error) {
      this.warn('fail', error);
      return null;
    }
  }

  /** El intento no terminó en contraseña incorrecta: no cuenta. */
  async release(attempt: LoginAttempt): Promise<void> {
    if (attempt.degraded) return;
    const { count } = loginLockoutKeys(attempt.surface, attempt.email);
    try {
      if ((await this.redis.decr(count)) <= 0) await this.redis.del(count);
    } catch (error) {
      this.warn('release', error);
    }
  }

  /** Ingreso correcto: el conteo vuelve a cero. */
  async clear(surface: LoginSurface, email: string): Promise<void> {
    try {
      await this.redis.del(...Object.values(loginLockoutKeys(surface, email)));
    } catch (error) {
      this.warn('clear', error);
    }
  }

  /**
   * Desbloquea una cuenta en el panel y en la tienda en línea de su
   * organización, y vacía su cubeta del rate limit de ingreso para que pueda
   * entrar enseguida. El límite por IP no se toca. Responde si había un
   * bloqueo vigente.
   */
  async clearAccount(account: {
    email: string | null;
    organization_id: number;
  }): Promise<boolean> {
    if (!account.email) return false;
    const panel = loginLockoutKeys('panel', account.email);
    const customer = loginLockoutKeys(
      `customer:${account.organization_id}`,
      account.email,
    );
    try {
      const [locked] = await this.run([
        ['exists', panel.locked, customer.locked],
        [
          'del',
          ...Object.values(panel),
          ...Object.values(customer),
          loginAccountBucketKey(account.email),
        ],
      ]);
      return Number(locked) > 0;
    } catch (error) {
      this.warn('clearAccount', error);
      return false;
    }
  }

  /** Mismo costo que comparar una contraseña real; nunca coincide. */
  async compareWithoutAccount(password: string): Promise<false> {
    await bcrypt.compare(password, UNMATCHABLE_HASH);
    return false;
  }

  /** Espera hasta el tiempo mínimo de un ingreso fallido. */
  async settle(attempt: LoginAttempt): Promise<void> {
    const pending = this.failureFloorMs - (Date.now() - attempt.startedAt);
    if (pending > 0) await new Promise((done) => setTimeout(done, pending));
  }

  describeAttempt(client?: LoginClientInfo): FailedLoginAttempt {
    return {
      at: new Date(),
      ip: client?.ip_address?.slice(0, 45) || null,
      device: describeLoginDevice(client?.user_agent),
    };
  }

  private parseAttempt(entry: string): FailedLoginAttempt {
    const raw = JSON.parse(entry) as FailedLoginAttempt;
    return { ...raw, at: new Date(raw.at) };
  }

  /** MULTI/EXEC: devuelve los resultados o lanza el primer error. */
  private async run(commands: Array<Array<string | number>>) {
    const results = await this.redis.multi(commands).exec();
    if (!results) throw new Error('transaction aborted');
    return results.map(([error, value]) => {
      if (error) throw error;
      return value;
    });
  }

  private warn(step: string, error: unknown): void {
    this.logger.warn(
      `Login lockout ${step} failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}
