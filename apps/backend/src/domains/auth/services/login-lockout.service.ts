import { Inject, Injectable, Logger } from '@nestjs/common';
import * as bcrypt from 'bcrypt';
import { randomUUID } from 'crypto';
import Redis from 'ioredis';
import { REDIS_CLIENT } from '@common/redis/redis.module';
import {
  LOGIN_COUNT_TTL_MS,
  LOGIN_LOCK_MAX_ATTEMPTS,
  LOGIN_LOCK_MS,
  LOGIN_PENDING_MS,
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
  id: string;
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

/** Cada cuánto se vuelve a mirar si se liberó un cupo. */
const PENDING_POLL_MS = 150;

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
 * Cada intento ocupa un cupo ANTES de comparar la contraseña (`begin`): una
 * ráfaga en paralelo no puede probar más de `LOGIN_LOCK_MAX_ATTEMPTS`
 * contraseñas. Un intento interrumpido devuelve su cupo al vencer.
 */
@Injectable()
export class LoginLockoutService {
  private readonly logger = new Logger(LoginLockoutService.name);

  /** Tiempo mínimo de una respuesta de credenciales incorrectas. */
  protected readonly failureFloorMs: number = 600;

  /** Espera máxima por una respuesta de Redis. */
  protected readonly commandTimeoutMs: number = 1000;

  constructor(@Inject(REDIS_CLIENT) private readonly redis: Redis) {}

  /**
   * Admite el intento, o responde `null` si el ingreso está bloqueado.
   *
   * Los fallos y los intentos en curso ocupan cupo. Sin cupo y sin bloqueo se
   * espera a que los intentos en curso terminen: así solo se rechaza a alguien
   * cuando el bloqueo existe de verdad.
   */
  async begin(
    surface: LoginSurface,
    email: string,
  ): Promise<LoginAttempt | null> {
    const attempt: LoginAttempt = {
      id: randomUUID(),
      surface,
      email,
      startedAt: Date.now(),
      degraded: false,
    };
    const keys = loginLockoutKeys(surface, email);
    const deadline = attempt.startedAt + LOGIN_PENDING_MS + PENDING_POLL_MS;
    try {
      for (;;) {
        const now = Date.now();
        // Una sola transacción: ocupar el cupo antes de mirar el bloqueo
        // impide colarse entre la lectura y el bloqueo de otro.
        const [, , , pending, failures, locked] = await this.run([
          ['zremrangebyscore', keys.pending, '-inf', now - LOGIN_PENDING_MS],
          ['zadd', keys.pending, now, attempt.id],
          ['pexpire', keys.pending, LOGIN_PENDING_MS],
          ['zcard', keys.pending],
          ['llen', keys.failures],
          ['exists', keys.locked],
        ]);
        // `pending` incluye este intento. Si está solo, entra aunque ya haya 5
        // fallos: es que el proceso murió antes de crear el bloqueo, y este
        // intento, si falla, lo crea y dispara el aviso.
        if (
          !locked &&
          (Number(pending) === 1 ||
            Number(pending) + Number(failures) <= LOGIN_LOCK_MAX_ATTEMPTS)
        ) {
          return attempt;
        }
        await this.release(attempt);
        if (locked) {
          await this.restoreLoginBudget(attempt);
          return null;
        }
        if (Date.now() >= deadline) return null;
        await new Promise((done) => setTimeout(done, PENDING_POLL_MS));
      }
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
      ]);
      const count = Number(pushed);
      if (count < LOGIN_LOCK_MAX_ATTEMPTS) {
        await this.release(attempt);
        return { count, justLocked: false, lockedUntil: null, attempts: [] };
      }

      // El conteo vence junto con el bloqueo: después hay 5 intentos de nuevo.
      // El cupo se suelta al crear el bloqueo, nunca antes.
      const lockedUntil = new Date(Date.now() + LOGIN_LOCK_MS);
      const [entries, , created] = await this.run([
        ['lrange', keys.failures, 0, LOGIN_LOCK_MAX_ATTEMPTS - 1],
        ['pexpire', keys.failures, LOGIN_LOCK_MS],
        ['set', keys.locked, '1', 'PX', LOGIN_LOCK_MS, 'NX'],
        ['zrem', keys.pending, attempt.id],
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

  /** Libera el cupo del intento. */
  async release(attempt: LoginAttempt): Promise<void> {
    if (attempt.degraded) return;
    const { pending } = loginLockoutKeys(attempt.surface, attempt.email);
    try {
      await this.run([['zrem', pending, attempt.id]]);
    } catch (error) {
      this.warn('release', error);
    }
  }

  /** Ingreso correcto: el conteo vuelve a cero. */
  async clear(attempt: LoginAttempt): Promise<void> {
    // Sin Redis no hay conteo que limpiar, y esperarlo demoraría el ingreso.
    if (attempt.degraded) return;
    const keys = loginLockoutKeys(attempt.surface, attempt.email);
    try {
      await this.run([['del', ...Object.values(keys)]]);
    } catch (error) {
      this.warn('clear', error);
    }
  }

  /**
   * Durante el bloqueo no se compara ninguna contraseña, así que insistir no
   * gasta la cubeta por cuenta: al vencer, la persona recupera sus 5 intentos.
   * El límite por IP sigue contando.
   */
  private async restoreLoginBudget(attempt: LoginAttempt): Promise<void> {
    if (attempt.surface !== 'panel') return;
    await this.run([['del', loginAccountBucketKey(attempt.email)]]).catch(
      (error) => this.warn('restoreLoginBudget', error),
    );
  }

  /**
   * Desbloquea una cuenta en la tienda en línea de su organización y, salvo
   * `{ panel: false }`, también en el panel junto con su cubeta del rate limit
   * de ingreso, para que pueda entrar enseguida. El límite por IP no se toca.
   * Responde si había un bloqueo vigente en lo que se borró.
   *
   * Las claves del panel y la cubeta son globales por correo: solo se borran
   * cuando la cuenta es dueña de ese correo en el panel (enlace recibido en el
   * correo, o la única cuenta con rol del panel que tiene ese correo).
   */
  async clearAccount(
    account: { email: string | null; organization_id: number },
    scope: { panel: boolean } = { panel: true },
  ): Promise<boolean> {
    if (!account.email) return false;
    const customer = loginLockoutKeys(
      `customer:${account.organization_id}`,
      account.email,
    );
    const panel = scope.panel ? loginLockoutKeys('panel', account.email) : null;
    try {
      const [locked] = await this.run([
        ['exists', customer.locked, ...(panel ? [panel.locked] : [])],
        [
          'del',
          ...Object.values(customer),
          ...(panel
            ? [...Object.values(panel), loginAccountBucketKey(account.email)]
            : []),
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

  /**
   * MULTI/EXEC: devuelve los resultados o lanza el primer error. No espera los
   * reintentos de conexión: pasado `commandTimeoutMs` cuenta como Redis caído.
   */
  private async run(commands: Array<Array<string | number>>) {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error('redis timeout')),
        this.commandTimeoutMs,
      );
    });
    try {
      const results = await Promise.race([
        this.redis.multi(commands).exec(),
        timeout,
      ]);
      if (!results) throw new Error('transaction aborted');
      return results.map(([error, value]) => {
        if (error) throw error;
        return value;
      });
    } finally {
      clearTimeout(timer);
    }
  }

  private warn(step: string, error: unknown): void {
    this.logger.warn(
      `Login lockout ${step} failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}
