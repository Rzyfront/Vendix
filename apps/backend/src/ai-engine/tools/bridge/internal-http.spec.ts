import { RequestContextService } from '@common/context/request-context.service';
import {
  AgentDeadline,
  agentDeadlineContext,
} from '../../tasks/agent-deadline';
import { internalApiText, internalAuthHeaders, runAsAgentTool } from './internal-http';
import { AIToolRegistry } from '../ai-tool-registry';
import { createApiBridgeTools } from './api-bridge.tools';

describe('D2 guarded bridge cancellation', () => {
  const fetcher = jest.fn();
  const originalFetch = global.fetch;
  let deadline: AgentDeadline;
  const context = {
    user_id: 8,
    store_id: 3,
    organization_id: 2,
    is_owner: false,
    is_super_admin: false,
    access_token: 'synthetic-test-only',
    permissions: ['read', 'write'],
  };
  beforeEach(() => {
    jest.useFakeTimers();
    global.fetch = fetcher;
    deadline = new AgentDeadline({
      wallDeadlineMs: Date.now() + 100,
      activeBudgetMs: 100,
      reserveMs: 0,
    });
  });
  afterEach(() => {
    deadline.dispose();
    global.fetch = originalFetch;
    fetcher.mockReset();
    jest.restoreAllMocks();
    jest.useRealTimers();
  });
  const run = <T>(work: () => T): T =>
    RequestContextService.runIsolated(context, () =>
      agentDeadlineContext.run(deadline, work),
    );

  it('preserves the legacy fetch request with no cancellation context', async () => {
    const response = { text: jest.fn().mockResolvedValue('legacy') };
    fetcher.mockResolvedValue(response);
    const init = { method: 'GET' };
    await expect(
      internalApiText('http://127.0.0.1/api/store/products', init),
    ).resolves.toEqual({ response, body: 'legacy' });
    expect(fetcher).toHaveBeenCalledWith(
      'http://127.0.0.1/api/store/products',
      init,
    );
    expect(init).not.toHaveProperty('signal');
  });

  it('carries the caller bearer and cooperative signal through the same guarded fetch', async () => {
    fetcher.mockResolvedValue({ text: jest.fn().mockResolvedValue('body') });
    await run(() =>
      internalApiText('http://127.0.0.1/api/store/products', {
        method: 'GET',
        headers: internalAuthHeaders(),
      }),
    );
    expect(fetcher.mock.calls[0][1]).toMatchObject({
      headers: { Authorization: 'Bearer synthetic-test-only' },
      signal: expect.any(AbortSignal),
    });
  });

  it('covers body consumption, not only response headers, and fences a late body', async () => {
    let body!: (value: string) => void;
    const text = jest.fn(
      () =>
        new Promise<string>((resolve) => {
          body = resolve;
        }),
    );
    fetcher.mockResolvedValue({ text });
    const result = run(() =>
      internalApiText('http://127.0.0.1/api/store/products', { method: 'GET' }),
    );
    const assertion = expect(result).rejects.toMatchObject({
      code: 'AGENT_DEADLINE_EXCEEDED',
    });
    await jest.advanceTimersByTimeAsync(100);
    await assertion;
    expect(fetcher.mock.calls[0][1].signal.aborted).toBe(true);
    body('late');
    await jest.advanceTimersByTimeAsync(0);
  });

  it('does not use the static last tenant when D2 request ALS is missing', () => {
    jest
      .spyOn(RequestContextService, 'getContext')
      .mockReturnValue({ ...context, access_token: 'wrong-principal' });
    agentDeadlineContext.run(deadline, () =>
      expect(internalAuthHeaders().Authorization).toBe('Bearer '),
    );
  });

  it('preserves write uncertainty by throwing cancellation instead of applied:false', async () => {
    fetcher.mockImplementation(() => new Promise(() => undefined));
    const entry = {
      path: 'store/things',
      method: 'POST',
      domain: 'things',
      requiredPermissions: ['write'],
    };
    const tools = createApiBridgeTools({
      catalog: { find: () => entry } as any,
      attachments: {} as any,
    });
    const result = run(() =>
      tools.find((tool) => tool.name === 'write_endpoint')!.handler!(
        { path: 'store/things', method: 'POST', body: {} },
        {},
      ),
    );
    const assertion = expect(result).rejects.toMatchObject({
      code: 'AGENT_DEADLINE_EXCEEDED',
    });
    await jest.advanceTimersByTimeAsync(100);
    await assertion;
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('does not turn an expired preview read into a confirmation proposal', async () => {
    fetcher.mockImplementation(() => new Promise(() => undefined));
    const tools = createApiBridgeTools({
      catalog: {
        find: () => ({
          path: 'store/things/4',
          method: 'GET',
          domain: 'things',
          requiredPermissions: ['write'],
        }),
      } as any,
      attachments: {} as any,
    });
    const write = tools.find((tool) => tool.name === 'write_endpoint')!;
    const result = run(() =>
      write.preview!(
        { path: 'store/things/4', method: 'PATCH', body: { name: 'new' } },
        {},
      ),
    );
    const assertion = expect(result).rejects.toMatchObject({
      code: 'AGENT_DEADLINE_EXCEEDED',
    });
    await jest.advanceTimersByTimeAsync(100);
    await assertion;
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
});

describe('u5-12a: el puente dice qué asistente llama', () => {
  const context = { user_id: 8, store_id: 3, access_token: 'synthetic-test-only', request_id: 'req-1', permissions: [], is_owner: false, is_super_admin: false };
  const asPerson = <T>(work: () => T): T => RequestContextService.runIsolated(context as any, work) as T;

  it('conserva los encabezados previos y siempre agrega X-Vendix-Agent', () => {
    expect(asPerson(() => internalAuthHeaders({ 'Content-Type': 'application/json' }))).toEqual({
      Authorization: 'Bearer synthetic-test-only',
      Accept: 'application/json',
      'X-Request-Id': 'req-1',
      'Content-Type': 'application/json',
      'X-Vendix-Agent': 'agent',
    });
    expect(
      asPerson(() => runAsAgentTool({ agent_key: 'vexi', conversation_id: 77 }, () => internalAuthHeaders())),
    ).toMatchObject({ 'X-Vendix-Agent': 'vexi', 'X-Vendix-Conversation': '77' });
  });

  it('una herramienta no puede hacerse pasar por la pantalla ni por otra conversación', () => {
    const forged = { 'x-vendix-agent': '', 'X-Vendix-Agent': 'x', 'x-vendix-conversation': '1' };
    const sent = new Headers(asPerson(() => runAsAgentTool({ agent_key: 'vex\r\nX-Evil: 1', conversation_id: 77 }, () => internalAuthHeaders(forged))));
    expect([sent.get('x-vendix-agent'), sent.get('x-vendix-conversation')]).toEqual(['vexX-Evil1', '77']);
  });

  it('el registro pasa el agente y la conversación a la vista previa y a la ejecución, también anidadas', async () => {
    const seen: Record<string, string>[] = [];
    const registry = new AIToolRegistry({ issue: jest.fn(async () => 't'), redeem: jest.fn(async () => 'ok') } as any);
    const base = { version: '1', domain: 'x', access: 'public' as const, accessReason: 'spec', description: 'd', parameters: { type: 'object', properties: {} } };
    registry.registerMany([
      { ...base, name: 'inner_tool', readOnly: true, handler: async () => { seen.push(internalAuthHeaders()); return '{}'; } },
      {
        ...base, name: 'outer_tool', requiresConfirmation: true,
        preview: async (_args, ctx) => {
          expect([ctx?.agent_key, ctx?.conversation_id]).toEqual(['vex', 77]);
          seen.push(internalAuthHeaders());
          return { status: 'ok', target: 't', changes: [] };
        },
        handler: async () => { await registry.executeTool('inner_tool', {}); return '{}'; },
      },
    ]);
    const options = { invokingAgentKey: 'vex', conversationId: 77 };
    await asPerson(async () => {
      await registry.executeTool('outer_tool', {}, options).catch(() => undefined);
      await registry.executeTool('outer_tool', {}, { ...options, confirmationToken: 't' });
      await registry.executeTool('inner_tool', {});
    });
    expect(seen.map((h) => [h['X-Vendix-Agent'], h['X-Vendix-Conversation']])).toEqual([['vex', '77'], ['vex', '77'], ['agent', undefined]]);
  });
});
