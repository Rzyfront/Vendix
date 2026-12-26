import {
  normalizeToolException,
  normalizeToolResult,
} from './tools/tool-result.normalizer';
import {
  AIAgentService,
  NO_PROGRESS_CLOSING,
  NO_PROGRESS_NUDGE,
} from './ai-agent.service';
import { RequestContextService } from '../common/context/request-context.service';
import { AIStreamChunk } from './interfaces/ai-provider.interface';
import { VendixHttpException } from '../common/errors';

/**
 * E6 — a Vex turn stops when it goes in circles, not after 10 reads: a count
 * of 34 products needs its 34 answers. It never loops.
 */
describe('Vex E6: freno de «no avanza»', () => {
  const def = (name: string) => ({
    type: 'function' as const,
    function: { name, description: name, parameters: {} },
  });
  const call = (id: string, name: string, args: any = {}) => ({
    id,
    type: 'function' as const,
    function: { name, arguments: JSON.stringify(args) },
  });
  const ok = (over: any) => ({
    success: true,
    content: '',
    usage: { totalTokens: 10 },
    ...over,
  });

  function build(extra: string[] = []) {
    const names = ['list_products', 'propose_write_batch', ...extra];
    const chat = jest.fn();
    const executeTool = jest.fn();
    const registry: any = {
      getAvailableDefinitions: jest.fn(() => names.map(def)),
      getDeniedPermissions: jest.fn(() => []),
      canonicalName: (n: string) => n,
      resolveProviderCall: <T>(call: T) => call,
      matchesScope: () => true,
      get: (n: string) =>
        names.includes(n) ? { name: n, domain: 'products' } : undefined,
      getDeprecation: () => undefined,
      isClientSide: () => false,
      isReadOnly: (n: string) =>
        n.startsWith('list_') || n === 'propose_write_batch',
      executeTool,
      executeToolResult: async (name: string, args: any) => {
        try {
          return normalizeToolResult(await executeTool(name, args));
        } catch (error) {
          if (
            error instanceof VendixHttpException &&
            (error.getResponse() as any).error_code === 'AI_AGENT_005'
          )
            throw error;
          return normalizeToolException(error);
        }
      },
    };
    const service = new AIAgentService(
      { chat, run: jest.fn(), chatWith: jest.fn() } as any,
      {} as any,
      registry,
      { emit: jest.fn() } as any,
      { awaitResult: jest.fn() } as any,
      {
        canUseAIFeature: jest.fn(),
        getAIFeatureConfig: jest.fn(),
        consumeAIQuota: jest.fn().mockResolvedValue(undefined),
        checkExtraQuota: jest.fn().mockResolvedValue({
          exceeded: false,
          cap: null,
          used: 0,
          degradation: 'block',
        }),
        consumeExtraQuota: jest.fn().mockResolvedValue(undefined),
      } as any,
    );
    const drain = async (params: any) => {
      const chunks: AIStreamChunk[] = [];
      const gen = service.runAgentStream({
        goal: 'aplícale la tarifa Manaure a todos mis productos',
        ...params,
      });
      let next = await gen.next();
      while (!next.done) {
        chunks.push(next.value);
        next = await gen.next();
      }
      return { chunks, result: next.value };
    };
    return { chat, executeTool, drain };
  }

  const finalText = (chunks: AIStreamChunk[]) =>
    chunks
      .filter((c) => c.type === 'text')
      .map((c) => c.content)
      .join('');

  beforeEach(() => {
    jest.spyOn(RequestContextService, 'getContext').mockReturnValue({
      permissions: ['p'],
      roles: [],
    } as any);
  });
  afterEach(() => jest.restoreAllMocks());

  const page = (n: number) =>
    ok({ tool_calls: [call(`c${n}`, 'list_products', { page: n })] });

  /** The model never stops by itself; only the tool-free closing gets text. */
  const stubborn = (next: (n: number) => any) => {
    let n = 0;
    return async (messages: any[]) =>
      messages[messages.length - 1]?.content === NO_PROGRESS_CLOSING
        ? ok({ content: 'Me falta el id de la tarifa Manaure.' })
        : next(++n);
  };

  it('34 consultas distintas con datos nuevos no se frenan', async () => {
    const f = build();
    f.executeTool.mockImplementation(async (_: string, args: any) =>
      JSON.stringify({ data: [{ id: args.page }] }),
    );
    for (let n = 1; n <= 34; n++) f.chat.mockResolvedValueOnce(page(n));
    f.chat.mockResolvedValueOnce(ok({ content: 'Estos son los 34.' }));
    const { chunks } = await f.drain({ agent_key: 'vex', max_iterations: 40 });
    expect(f.executeTool).toHaveBeenCalledTimes(34);
    expect(finalText(chunks)).toBe('Estos son los 34.');
  });

  it('la misma consulta con la misma respuesta: avisa y luego cierra', async () => {
    const f = build();
    f.executeTool.mockResolvedValue('{"data":[{"id":1}]}');
    f.chat.mockImplementation(
      stubborn((n) =>
        ok({ tool_calls: [call(`c${n}`, 'list_products', { page: 1 })] }),
      ),
    );
    const { chunks, result } = await f.drain({
      agent_key: 'vex',
      max_iterations: 40,
      // An open task must not start another turn that would do the same.
      plan: { snapshot: async () => ({ steps: [], deliverables: [] }) },
    });
    // 1 useful + 3 repeated, then one closing.
    expect(f.executeTool).toHaveBeenCalledTimes(4);
    expect(f.chat).toHaveBeenCalledTimes(5);
    const seen = f.chat.mock.calls[4][0] as any[];
    expect(seen.filter((m) => m.content === NO_PROGRESS_NUDGE)).toHaveLength(1);
    expect(finalText(chunks)).toBe('Me falta el id de la tarifa Manaure.');
    expect(chunks.some((c) => c.type === 'plan_continue')).toBe(false);
    expect((result as any).success).toBe(true);
  });

  it('una respuesta grande que viaja resumida también cuenta como repetida', async () => {
    const f = build();
    f.executeTool.mockResolvedValue(
      JSON.stringify({ data: { text: 'x'.repeat(9000) } }),
    );
    f.chat.mockImplementation(
      stubborn((n) =>
        ok({ tool_calls: [call(`c${n}`, 'list_products', { page: 1 })] }),
      ),
    );
    let saved = 0;
    await f.drain({
      agent_key: 'vex',
      max_iterations: 40,
      conversation_id: 7,
      block_sink: { save: async () => `block-${++saved}` },
    });
    expect(saved).toBe(4);
    expect(f.executeTool).toHaveBeenCalledTimes(4);
  });

  it('consultas distintas que siempre responden lo mismo también cierran', async () => {
    const f = build();
    f.executeTool.mockResolvedValue('{"data":[]}');
    f.chat.mockImplementation(stubborn(page));
    await f.drain({ agent_key: 'vex', max_iterations: 40 });
    expect(f.executeTool).toHaveBeenCalledTimes(7);
  });

  it('un turno sin agente no tiene este freno (alcance: Vex)', async () => {
    const f = build();
    f.executeTool.mockResolvedValue('{"data":[]}');
    for (let n = 1; n <= 12; n++) f.chat.mockResolvedValueOnce(page(n));
    f.chat.mockResolvedValueOnce(ok({ content: 'Listo.' }));
    await f.drain({ max_iterations: 40 });
    expect(f.executeTool).toHaveBeenCalledTimes(12);
  });
});
