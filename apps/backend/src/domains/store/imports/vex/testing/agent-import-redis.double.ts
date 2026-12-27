/**
 * The two atomic scripts of `AgentImportCounterService` over a map: like in
 * Redis, each call runs whole before the next one. The scripts themselves are
 * checked against a real Redis (see the report of u5-12a).
 */
export class MemoryAgentImportRedis {
  readonly values = new Map<string, number>();
  readonly ttl = new Map<string, number>();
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
      return this.put(key, before + amount);
    }
    const total = (before ?? 0) + amount;
    if (total > Number(args[1])) return [0, before ?? 0];
    if (before === undefined) this.ttl.set(key, Number(args[2]));
    return [1, this.put(key, total)];
  }

  private put(key: string, value: number): number {
    if (value > 0) {
      this.values.set(key, value);
      return value;
    }
    this.values.delete(key);
    this.ttl.delete(key);
    return 0;
  }
}
