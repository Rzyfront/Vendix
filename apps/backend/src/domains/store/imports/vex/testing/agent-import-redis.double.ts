/**
 * The two atomic scripts of `AgentImportCounterService` over a map: like in
 * Redis, each call runs whole before the next one. The scripts themselves are
 * checked against a real Redis (see the report of u5-12a).
 */
export class MemoryAgentImportRedis {
  readonly values = new Map<string, number>();
  readonly ttl = new Map<string, number>();
  /** End of each window, by the clock of the test. */
  readonly ends = new Map<string, number>();
  down = false;

  async get(key: string): Promise<string | null> {
    if (this.down) throw new Error('ECONNREFUSED');
    const value = this.values.get(key);
    return value === undefined ? null : String(value);
  }

  async eval(script: string, _keys: number, key: string, ...args: string[]): Promise<unknown> {
    if (this.down) throw new Error('ECONNREFUSED');
    const amount = Number(args[0]);
    const before = this.values.get(key);
    if (!script.includes('EXPIRE')) {
      if (before === undefined) return 0;
      if (args[1] !== '' && this.left(key) > Number(args[1])) return before;
      return this.put(key, before + amount);
    }
    const total = (before ?? 0) + amount;
    if (total > Number(args[1])) return [0, before ?? 0];
    if (before === undefined) {
      this.ttl.set(key, Number(args[2]));
      this.ends.set(key, Date.now() + Number(args[2]) * 1000);
    }
    return [1, this.put(key, total), this.left(key)];
  }

  /** The window ends: what Redis does by itself. */
  expire(key: string): void {
    this.values.delete(key);
    this.ttl.delete(key);
    this.ends.delete(key);
  }

  /** `PTTL`; a window the test wrote by hand has none. */
  private left(key: string): number {
    const end = this.ends.get(key);
    return end === undefined ? -1 : end - Date.now();
  }

  private put(key: string, value: number): number {
    if (value > 0) {
      this.values.set(key, value);
      return value;
    }
    this.expire(key);
    return 0;
  }
}
