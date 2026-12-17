import type Redis from 'ioredis';
import { LoginLockoutService } from '../domains/auth/services/login-lockout.service';

/**
 * Redis en memoria con la superficie que usa `LoginLockoutService`, incluidos
 * los vencimientos (leen `Date.now()`, así que siguen el reloj falso de jest).
 */
export class FakeLockoutRedis {
  private readonly data = new Map<
    string,
    { value: string | string[]; expiresAt: number | null }
  >();
  down = false;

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

  private add(key: string, delta: number): number {
    const entry = this.read(key) ?? { value: '0', expiresAt: null };
    const next = Number(entry.value) + delta;
    this.data.set(key, { ...entry, value: String(next) });
    return next;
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
      case 'incr':
        return this.add(key, 1);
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
        this.assertUp();
        return commands.map((command) => [null, this.exec(command)]);
      },
    };
  }

  async decr(key: string): Promise<number> {
    this.assertUp();
    return this.add(key, -1);
  }

  async exists(key: string): Promise<number> {
    this.assertUp();
    return this.read(key) ? 1 : 0;
  }

  async del(...keys: string[]): Promise<number> {
    this.assertUp();
    return keys.filter((key) => this.data.delete(key)).length;
  }
}

/** Servicio real sobre Redis en memoria, sin la espera mínima del ingreso fallido. */
export class TestLoginLockoutService extends LoginLockoutService {
  protected override readonly failureFloorMs = 0;

  constructor(readonly fakeRedis = new FakeLockoutRedis()) {
    super(fakeRedis as unknown as Redis);
  }
}
