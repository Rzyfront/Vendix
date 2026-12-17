import type Redis from 'ioredis';
import { LoginLockoutService } from '../domains/auth/services/login-lockout.service';

/**
 * Redis en memoria con la superficie que usa `LoginLockoutService`, incluidos
 * los vencimientos (leen `Date.now()`, así que siguen el reloj falso de jest).
 */
export class FakeLockoutRedis {
  private readonly data = new Map<
    string,
    { value: string | string[] | Map<string, number>; expiresAt: number | null }
  >();
  down = false;
  /** Órdenes recibidas, también las que no se respondieron. */
  calls = 0;
  /** Conectado pero sin responder nunca. */
  hangs = false;

  keys(): string[] {
    return [...this.data.keys()].filter((key) => this.read(key));
  }

  expiry(key: string): number | null {
    return this.read(key)?.expiresAt ?? null;
  }

  private read(key: string) {
    const entry = this.data.get(key);
    if (entry?.expiresAt != null && entry.expiresAt <= Date.now()) {
      this.data.delete(key);
      return undefined;
    }
    return entry;
  }

  private exec(command: Array<string | number>): unknown {
    const [name, key, ...args] = command.map(String);
    const entry = this.read(key);
    switch (name) {
      case 'set':
        if (args.includes('NX') && entry) return null;
        this.data.set(key, {
          value: args[0],
          expiresAt: Date.now() + Number(args[2]),
        });
        return 'OK';
      case 'zadd': {
        const set = new Map((entry?.value as Map<string, number>) ?? []);
        set.set(args[1], Number(args[0]));
        this.data.set(key, { value: set, expiresAt: entry?.expiresAt ?? null });
        return 1;
      }
      case 'zrem':
      case 'zremrangebyscore': {
        const set = entry?.value as Map<string, number> | undefined;
        if (!set) return 0;
        const gone = [...set].filter(([member, score]) =>
          name === 'zrem' ? member === args[0] : score <= Number(args[1]),
        );
        gone.forEach(([member]) => set.delete(member));
        if (!set.size) this.data.delete(key);
        return gone.length;
      }
      case 'zcard':
        return (entry?.value as Map<string, number> | undefined)?.size ?? 0;
      case 'llen':
        return ((entry?.value as string[]) ?? []).length;
      case 'exists':
        return [key, ...args].filter((k) => this.read(k)).length;
      case 'del':
        [key, ...args].forEach((k) => this.data.delete(k));
        return 1;
      case 'rpush': {
        const list = [...((entry?.value as string[]) ?? []), args[0]];
        this.data.set(key, { value: list, expiresAt: entry?.expiresAt ?? null });
        return list.length;
      }
      case 'lrange':
        return ((entry?.value as string[]) ?? []).slice(
          Number(args[0]),
          Number(args[1]) + 1,
        );
      case 'pexpire':
        if (entry) entry.expiresAt = Date.now() + Number(args[0]);
        return entry ? 1 : 0;
      default:
        throw new Error(`FakeLockoutRedis: ${name} not supported`);
    }
  }

  private assertUp(): void {
    if (this.down) throw new Error('redis down');
  }

  multi(commands: Array<Array<string | number>>) {
    return {
      exec: async () => {
        this.calls++;
        if (this.hangs) return new Promise<never>(() => undefined);
        this.assertUp();
        return commands.map((command) => [null, this.exec(command)]);
      },
    };
  }

  async exists(key: string): Promise<number> {
    this.assertUp();
    return this.read(key) ? 1 : 0;
  }
}

/** Servicio real sobre Redis en memoria, sin la espera mínima del ingreso fallido. */
export class TestLoginLockoutService extends LoginLockoutService {
  protected override readonly failureFloorMs: number = 0;
  protected override readonly commandTimeoutMs: number = 50;

  constructor(readonly fakeRedis = new FakeLockoutRedis()) {
    super(fakeRedis as unknown as Redis);
  }
}
