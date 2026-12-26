import { NotFoundException } from '@nestjs/common';
import type {
  RegisteredTool,
  ToolExecutionContext,
} from './interfaces/tool.interface';
import {
  READ_MANY,
  isReadManyCall,
  isReadManyResult,
  withReadMany,
} from './read-many';
import { isWholeListRead } from './surface-tools';
import { validateToolArgs } from './tool-args.validator';
import { normalizeToolResult } from './tool-result.normalizer';
import { collectToolCatalog } from './tool-catalog.test-helper';

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
const ctx = (patch: Partial<ToolExecutionContext> = {}) =>
  ({
    organization_id: 1,
    store_id: 10,
    user_id: 5,
    ...patch,
  }) as ToolExecutionContext;

type Handler = NonNullable<RegisteredTool['handler']>;
const orderTool = (handler: Handler, name = 'get_order'): RegisteredTool =>
  withReadMany([
    {
      name,
      domain: 'orders',
      description: 'Una orden.',
      readOnly: true,
      requiredPermissions: ['store:orders:read'],
      parameters: {
        type: 'object',
        properties: { order_id: { type: 'number' }, full: { type: 'boolean' } },
        required: ['order_id'],
      },
      handler,
    },
  ])[0];
const run = async (
  tool: RegisteredTool,
  args: Record<string, unknown>,
  context = ctx(),
) => JSON.parse(await tool.handler!(args, context));

describe('withReadMany', () => {
  it('leaves every other tool untouched', () => {
    const tool = { name: 'list_orders' } as RegisteredTool;
    expect(withReadMany([tool])[0]).toBe(tool);
  });

  it('a single id answers exactly what the tool answered before', async () => {
    const handler = jest.fn(async () => '{"id":7,"raw":true}');
    const context = ctx();
    const out = await orderTool(handler).handler!({ order_id: 7 }, context);
    expect(out).toBe('{"id":7,"raw":true}');
    expect(handler).toHaveBeenCalledWith({ order_id: 7 }, context);
    await orderTool(handler).handler!({ order_id: 7, order_ids: [] }, context);
    expect(handler).toHaveBeenLastCalledWith({ order_id: 7 }, context);
  });

  it('a list answers each one in order, without repeats and with shared arguments', async () => {
    const handler = jest.fn(async (args: Record<string, unknown>) =>
      JSON.stringify({ id: args.order_id }),
    );
    const out = await run(orderTool(handler), {
      order_id: 9,
      order_ids: [3, 1, 3, 2],
      full: true,
    });
    expect(out).toEqual({
      read_many: true,
      requested: 4,
      found: 4,
      results: [9, 3, 1, 2].map((id) => ({ order_id: id, result: { id } })),
    });
    expect(handler.mock.calls[0][0]).toEqual({ order_id: 9, full: true });
  });

  it('an id of another store answers «no existe» next to the found ones', async () => {
    const own: Record<number, number[]> = { 10: [1, 2], 20: [3] };
    const handler: Handler = async (args, context) => {
      if (!own[context.store_id!].includes(args.order_id))
        throw new NotFoundException('Orden 3 de la tienda 20');
      return JSON.stringify({ id: args.order_id });
    };
    const out = await run(orderTool(handler), { order_ids: [1, 3, 2] });
    expect(out).toMatchObject({ requested: 3, found: 2, failed: 1 });
    expect(out.results[1]).toEqual({
      order_id: 3,
      error: 'No existe en esta tienda.',
    });
    expect(JSON.stringify(out)).not.toContain('tienda 20');
  });

  it('an unexpected failure is said, without leaking its message', async () => {
    const out = await run(
      orderTool(async (args) => {
        if (args.order_id === 2) throw new Error('connect 10.0.0.1:5432');
        return '{}';
      }),
      { order_ids: [1, 2] },
    );
    expect(out.failed).toBe(1);
    expect(out.note).toContain('no se leyeron');
    expect(JSON.stringify(out)).not.toContain('10.0.0.1');
  });

  it('when none could be read it is an error, not an empty success', async () => {
    const out = await run(
      orderTool(async () => '{"error":"No existe esa orden."}'),
      { order_ids: [1, 2] },
    );
    expect(out.error).toContain('No existe esa orden.');
    expect(out.read_many).toBeUndefined();
    expect(out.results).toHaveLength(2);
  });

  it('refuses no id, an empty list, too many and arguments of a single record', async () => {
    const handler = jest.fn(async () => '{}');
    const tool = orderTool(handler);
    for (const args of [
      {},
      { order_ids: [] },
      { order_ids: Array.from({ length: 21 }, (_, i) => i + 1) },
    ])
      expect((await run(tool, args)).error_code).toBe('INVALID_ARGS');
    const pricing = withReadMany([
      {
        ...orderTool(handler, 'other'),
        name: 'get_product_pricing',
        parameters: {
          type: 'object',
          properties: {
            product_id: { type: 'number' },
            product_variant_id: { type: 'number' },
          },
          required: ['product_id'],
        },
      },
    ])[0];
    const mixed = await run(pricing, {
      product_ids: [1, 2],
      product_variant_id: 4,
    });
    expect(mixed.error_code).toBe('INVALID_ARGS');
    expect(handler).not.toHaveBeenCalled();
  });

  /** The shape of a real `get_order`: about 1.3k characters with 3 products. */
  const order = (id: number, products: number) => ({
    orden: {
      order_id: id,
      numero: `POS-${id}`,
      estado: 'finished',
      x: 'o'.repeat(560),
    },
    items: Array.from({ length: products }, (_, i) => ({
      product_id: i,
      producto: 'p'.repeat(170),
    })),
  });
  /** What the agent loop measures: the answer inside its envelope. */
  const enveloped = (raw: string) =>
    JSON.stringify(normalizeToolResult(raw, { evidenceRef: 'tool_call:c1' }));

  it.each([
    ['15 orders of 3 products', 15, () => JSON.stringify(order(1, 3)), 2],
    ['20 orders of 3 products', 20, () => JSON.stringify(order(1, 3)), 2],
    ['20 orders of 6 products', 20, () => JSON.stringify(order(1, 6)), 3],
    ['20 customers', 20, () => JSON.stringify({ h: 'c'.repeat(2900) }), 5],
  ])(
    '%s: every answer reaches the model whole and none is lost',
    async (_name, count, body, maxCalls) => {
      const tool = orderTool(async () => body());
      let left = Array.from({ length: count }, (_, i) => i + 1);
      const seen: number[] = [];
      let calls = 0;
      while (left.length) {
        calls++;
        const raw = await tool.handler!({ order_ids: left }, ctx());
        expect(isWholeListRead('get_order', enveloped(raw))).toBe(true);
        const out = JSON.parse(raw);
        expect(out.truncated).toBeUndefined();
        expect(out.requested).toBe(left.length);
        seen.push(...out.results.map((r: { order_id: number }) => r.order_id));
        left = out.pending_order_ids ?? [];
        if (left.length) {
          expect(out.next_step).toContain('pending_order_ids');
          expect(out.next_step).toContain(`hasta ${out.results.length}`);
        }
      }
      expect(seen).toEqual(Array.from({ length: count }, (_, i) => i + 1));
      expect(calls).toBeLessThanOrEqual(maxCalls);
    },
  );

  it('stops reading when the answer is full', async () => {
    const handler = jest.fn(async () => JSON.stringify('x'.repeat(5000)));
    const out = await run(orderTool(handler), {
      order_ids: Array.from({ length: 20 }, (_, i) => i + 1),
    });
    expect(out.results).toHaveLength(2);
    expect(out.pending_order_ids).toHaveLength(18);
    expect(handler.mock.calls.length).toBeLessThanOrEqual(6);
  });

  it('one that does not fit even alone is left for its own call', async () => {
    const tool = orderTool(async (args) =>
      JSON.stringify('x'.repeat(args.order_id === 1 ? 20_000 : 10)),
    );
    const out = await run(tool, { order_ids: [1, 2, 3] });
    expect(out.found).toBe(2);
    expect(out.pending_order_ids).toEqual([1]);
    const alone = await run(tool, { order_ids: [1] });
    expect(alone.results[0].result).toHaveLength(20_000);
    expect(alone.pending_order_ids).toBeUndefined();
  });

  it('three at a time per list and six in the whole worker', async () => {
    let active = 0;
    let peak = 0;
    const tool = orderTool(async (args) => {
      peak = Math.max(peak, ++active);
      await tick();
      active--;
      return JSON.stringify({ id: args.order_id });
    });
    const list = { order_ids: Array.from({ length: 20 }, (_, i) => i + 1) };
    await run(tool, list);
    expect(peak).toBe(3);
    peak = 0;
    const all = await Promise.all(
      [10, 20, 30, 40, 50].map((store_id) =>
        run(tool, list, ctx({ store_id })),
      ),
    );
    expect(peak).toBe(6);
    expect(all.every((out) => out.found === 20)).toBe(true);
  });

  it('the cash reports go one at a time', async () => {
    let active = 0;
    let peak = 0;
    const [tool] = withReadMany([
      {
        ...orderTool(async () => '{}', 'other'),
        name: 'get_cash_session_close_report',
        parameters: {
          type: 'object',
          properties: { session_id: { type: 'number' } },
          required: ['session_id'],
        },
        handler: async () => {
          peak = Math.max(peak, ++active);
          await tick();
          active--;
          return '{}';
        },
      },
    ]);
    await run(tool, { session_ids: [1, 2, 3, 4] });
    expect(peak).toBe(1);
  });

  it('a cancelled turn does not start what is left', async () => {
    const abort = new AbortController();
    const handler = jest.fn(async () => {
      abort.abort();
      return '{}';
    });
    await expect(
      orderTool(handler).handler!(
        { order_ids: [1, 2, 3, 4, 5, 6] },
        ctx({ signal: abort.signal }),
      ),
    ).rejects.toBeDefined();
    expect(handler.mock.calls.length).toBeLessThanOrEqual(3);
  });

  it('one partial page makes the whole answer partial', async () => {
    const out = await run(
      orderTool(async (args) =>
        JSON.stringify({ truncated: args.order_id === 2 }),
      ),
      { order_ids: [1, 2] },
    );
    expect(out.truncated).toBe(true);
  });

  it('compares periods, each with its own dates', async () => {
    const handler = jest.fn(async (args: Record<string, unknown>) =>
      JSON.stringify(args),
    );
    const [tool] = withReadMany([
      {
        ...orderTool(handler, 'other'),
        name: 'get_sales_report',
        handler,
        parameters: {
          type: 'object',
          properties: {
            date_from: { type: 'string' },
            date_to: { type: 'string' },
            date_preset: { type: 'string', enum: ['today', 'thisMonth'] },
            channel: { type: 'string' },
          },
        },
      },
    ]);
    const args = {
      channel: 'pos',
      date_preset: 'today',
      periods: [
        { date_from: '2026-11-01', date_to: '2026-11-30' },
        { date_from: '2026-12-01', date_to: '2026-12-31' },
      ],
    };
    expect(validateToolArgs(tool.name, tool.parameters, args).ok).toBe(true);
    const out = await run(tool, args);
    expect(out.results.map((r: { result: unknown }) => r.result)).toEqual(
      args.periods.map((period) => ({ channel: 'pos', ...period })),
    );
  });
});

describe('several-records reads in the real catalog', () => {
  const catalog = new Map(
    collectToolCatalog().map(({ tool }) => [tool.name, tool]),
  );

  it.each(Object.entries(READ_MANY))(
    '%s takes its list and stays a permissioned read',
    (name, spec) => {
      const tool = catalog.get(name)!;
      expect(tool.readOnly).toBe(true);
      expect(tool.requiredPermissions?.length).toBeGreaterThan(0);
      expect(tool.parameters.properties[spec.list]).toMatchObject({
        type: 'array',
        maxItems: spec.max,
      });
      for (const key of spec.sets)
        expect(tool.parameters.properties[key]).toBeDefined();
      expect(tool.description).toContain(spec.list);
      const item =
        spec.items.type === 'object' ? { date_from: '2026-01-01' } : 1;
      const others = Object.fromEntries(
        ((tool.parameters.required ?? []) as string[]).map((key) => [
          key,
          tool.parameters.properties[key].enum?.[0] ?? 'x',
        ]),
      );
      expect(
        validateToolArgs(name, tool.parameters, {
          ...others,
          [spec.list]: [item],
        }).ok,
      ).toBe(true);
    },
  );

  it('recognizes its calls and its answers, and keeps the whole list for the model', () => {
    expect(isReadManyCall('get_order', { order_ids: [1] })).toBe(true);
    expect(isReadManyCall('get_order', { order_id: 1 })).toBe(false);
    expect(isReadManyCall('list_orders', { order_ids: [1] })).toBe(false);
    const answer = JSON.stringify({
      read_many: true,
      results: ['x'.repeat(9000)],
    });
    expect(isReadManyResult(answer)).toBe(true);
    expect(isReadManyResult('not json')).toBe(false);
    expect(isWholeListRead('get_order', answer)).toBe(true);
    expect(isWholeListRead('get_order', '{}')).toBe(false);
    expect(isWholeListRead('get_order', answer.padEnd(16001))).toBe(false);
  });
});
