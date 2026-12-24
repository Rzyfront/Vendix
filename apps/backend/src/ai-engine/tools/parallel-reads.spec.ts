import { AIToolRegistry } from './ai-tool-registry';
import type { RegisteredTool } from './interfaces/tool.interface';
import {
  PARALLEL_READS,
  SERIAL_READS,
  auditedScheduling,
  parallelReadsCap,
  readInOrder,
} from './parallel-reads';
import { collectToolCatalog } from './tool-catalog.test-helper';

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

describe('parallel reads · audited list', () => {
  const catalog = new Map(
    collectToolCatalog().map(({ tool }) => [tool.name, tool]),
  );
  const serial = SERIAL_READS.flatMap(({ tools }) => tools);

  it('every read of the catalog is classified exactly once', () => {
    const reads = [...catalog.values()].filter((tool) => tool.readOnly);
    const unclassified = reads
      .map((tool) => tool.name)
      .filter(
        (name) =>
          !PARALLEL_READS.has(name) &&
          !serial.includes(name) &&
          // Its own factory declares the contract.
          name !== 'get_product',
      );
    expect(unclassified).toEqual([]);
    expect(new Set(serial).size).toBe(serial.length);
    expect(serial.filter((name) => PARALLEL_READS.has(name))).toEqual([]);
    expect(SERIAL_READS.every(({ reason }) => reason.trim())).toBe(true);
  });

  it('lists only existing server reads, never a write, a UI command or a proposal', () => {
    const wrong = [...PARALLEL_READS].filter((name) => {
      const tool = catalog.get(name);
      return (
        !tool?.readOnly ||
        !tool.handler ||
        tool.requiresConfirmation ||
        tool.clientSide
      );
    });
    expect(wrong).toEqual([]);
    expect(serial.filter((name) => !catalog.has(name))).toEqual([]);
  });

  it('nothing that exports, downloads or renders can run in parallel', () => {
    expect(
      [...PARALLEL_READS].filter((name) =>
        /^(export_|download_|bulk_|ai_|vex_|ui_|run_|storefront_)|flatfile/.test(
          name,
        ),
      ),
    ).toEqual([]);
  });

  it('the registry stamps the contract by name, and only on a read', () => {
    const registry = new AIToolRegistry({} as never);
    const tool = (patch: Partial<RegisteredTool>): RegisteredTool => ({
      name: 'list_orders',
      domain: 'orders',
      description: 'x',
      parameters: { type: 'object', properties: {} },
      requiredPermissions: ['store:orders:read'],
      readOnly: true,
      handler: async () => '{}',
      ...patch,
    });
    registry.register(tool({}));
    registry.register(tool({ name: 'get_balance_sheet' }));
    expect(registry.get('list_orders')?.scheduling).toMatchObject({
      parallelSafe: true,
      idempotent_read: true,
      resource_keys: [],
    });
    expect(registry.get('get_balance_sheet')?.scheduling).toBeUndefined();
    expect(auditedScheduling(tool({ readOnly: undefined }))).toBeUndefined();
    expect(
      auditedScheduling(tool({ requiresConfirmation: true })),
    ).toBeUndefined();
    const own = { ...auditedScheduling(tool({}))!, max_result_bytes: 10 };
    registry.register(tool({ scheduling: own }));
    expect(registry.get('list_orders')?.scheduling).toBe(own);
  });
});

describe('readInOrder', () => {
  const pool = process.env.DATABASE_POOL_MAX;
  beforeEach(() => {
    delete process.env.DATABASE_POOL_MAX;
  });
  afterEach(() => {
    delete process.env.AI_PARALLEL_READS_OBJECTIVE_CAP;
    if (pool === undefined) delete process.env.DATABASE_POOL_MAX;
    else process.env.DATABASE_POOL_MAX = pool;
  });
  const collect = async <T>(source: AsyncGenerator<T>) => {
    const out: T[] = [];
    for await (const item of source) out.push(item);
    return out;
  };

  it('reads three at a time and answers in the order of the list', async () => {
    let active = 0;
    let peak = 0;
    const out = await collect(
      readInOrder([5, 1, 3, 2, 4, 0, 6], async (item, index) => {
        peak = Math.max(peak, ++active);
        for (let i = 0; i < item; i++) await tick();
        active--;
        return `${index}:${item}`;
      }),
    );
    expect(out).toEqual(['0:5', '1:1', '2:3', '3:2', '4:4', '5:0', '6:6']);
    expect(peak).toBe(3);
  });

  it('throws the first failure of the list, not the first to arrive', async () => {
    const read = jest.fn(async (item: number) => {
      if (item === 1) {
        await tick();
        throw new Error('first of the list');
      }
      if (item === 2) throw new Error('first to arrive');
      return item;
    });
    await expect(collect(readInOrder([0, 1, 2, 3, 4], read))).rejects.toThrow(
      'first of the list',
    );
    expect(read).toHaveBeenCalledTimes(3);
  });

  it('a consumer that stops leaves the rest unread', async () => {
    const read = jest.fn(async (item: number) => item);
    for await (const item of readInOrder([0, 1, 2, 3, 4, 5], read))
      if (item === 1) break;
    expect(read).toHaveBeenCalledTimes(3);
  });

  it.each([
    ['1', 1, 1],
    ['4', 2, 3],
    ['20', 3, 6],
    ['x', 3, 6],
  ])(
    'a database pool of %s lowers the caps to %i and %i',
    (max, objective, global) => {
      process.env.DATABASE_POOL_MAX = max;
      expect(parallelReadsCap('OBJECTIVE')).toBe(objective);
      expect(parallelReadsCap('GLOBAL')).toBe(global);
    },
  );

  it('the cap only goes down; 1 is one at a time', async () => {
    process.env.AI_PARALLEL_READS_OBJECTIVE_CAP = '50';
    expect(parallelReadsCap('OBJECTIVE')).toBe(3);
    process.env.AI_PARALLEL_READS_OBJECTIVE_CAP = 'x';
    expect(parallelReadsCap('OBJECTIVE')).toBe(3);
    process.env.AI_PARALLEL_READS_OBJECTIVE_CAP = '1';
    let active = 0;
    let peak = 0;
    await collect(
      readInOrder([1, 2, 3], async () => {
        peak = Math.max(peak, ++active);
        await tick();
        active--;
      }),
    );
    expect(peak).toBe(1);
  });
});
