import {
  AIAgentService,
  BULK_IMPORT_ROUTING_RULE,
  IMPORT_ROUTING_RULE,
} from './ai-agent.service';
import {
  normalizeToolException,
  normalizeToolResult,
} from './tools/tool-result.normalizer';
import { RequestContextService } from '../common/context/request-context.service';
import { ErrorCodes, VendixHttpException } from '../common/errors';
import { AIStreamChunk } from './interfaces/ai-provider.interface';

describe('Vex F5: reglas de conducta en prompt para cargas masivas', () => {
  const def = (name: string) => ({
    type: 'function' as const,
    function: { name, description: name, parameters: {} },
  });

  function build(toolNames: string[]) {
    const chat = jest.fn().mockResolvedValue({
      success: true,
      content: 'Listo, validé el archivo.',
      usage: { totalTokens: 10 },
    });
    const executeTool = jest.fn().mockResolvedValue('{"ok":true}');
    const registry: any = {
      getAvailableDefinitions: jest.fn(() => toolNames.map(def)),
      getDeniedPermissions: jest.fn(() => []),
      canonicalName: (n: string) => n,
      resolveProviderCall: <T>(call: T) => call,
      matchesScope: () => true,
      get: (n: string) =>
        toolNames.includes(n) ? { name: n, domain: 'products' } : undefined,
      getDeprecation: () => undefined,
      isClientSide: () => false,
      isReadOnly: () => true,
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

    const run = async (agentKey: string) => {
      const chunks: AIStreamChunk[] = [];
      const gen = service.runAgentStream({
        goal: 'te paso mi inventario en excel',
        agent_key: agentKey,
        conversation_id: 320,
      } as any);
      for await (const c of gen) chunks.push(c);
      return { chat, chunks };
    };

    return { run };
  }

  it('inyecta BULK_IMPORT_ROUTING_RULE en turnos de Vex cuando una herramienta bulk_* está autorizada', async () => {
    const { run } = build(['bulk_products', 'write_endpoint']);
    await RequestContextService.asyncLocalStorage.run(
      {
        store_id: 1,
        organization_id: 1,
        user_id: 1,
        roles: ['owner'],
        permissions: ['store:products:create'],
      } as any,
      async () => {
        const { chat } = await run('vex');
        const sentMessages: Array<{ role: string; content: string }> =
          chat.mock.calls[0][0];
        const hasRule = sentMessages.some(
          (m) => m.role === 'system' && m.content === BULK_IMPORT_ROUTING_RULE,
        );
        expect(hasRule).toBe(true);
      },
    );
  });

  it('NO inyecta BULK_IMPORT_ROUTING_RULE si el turno no tiene herramientas bulk_* ni en Vexi', async () => {
    const { run: runNoBulk } = build(['list_products']);
    const { run: runVexi } = build(['bulk_products']);

    await RequestContextService.asyncLocalStorage.run(
      {
        store_id: 1,
        organization_id: 1,
        user_id: 1,
        roles: ['owner'],
        permissions: ['store:products:read'],
      } as any,
      async () => {
        const { chat: chatNoBulk } = await runNoBulk('vex');
        expect(
          chatNoBulk.mock.calls[0][0].some(
            (m: any) => m.content === BULK_IMPORT_ROUTING_RULE,
          ),
        ).toBe(false);

        const { chat: chatVexi } = await runVexi('vexi');
        expect(
          chatVexi.mock.calls[0][0].some(
            (m: any) => m.content === BULK_IMPORT_ROUTING_RULE,
          ),
        ).toBe(false);
      },
    );
  });

  it('u5-14: con import_start en el turno manda la regla del Importador y calla la de bulk_*', async () => {
    const { run } = build(['bulk_products', 'propose_write_batch', 'import_start']);
    const { run: runVexi } = build(['bulk_products', 'import_start']);
    await RequestContextService.asyncLocalStorage.run(
      { store_id: 1, organization_id: 1, user_id: 1, roles: ['owner'], permissions: ['store:imports:use'] } as any,
      async () => {
        const system = async (runner: typeof run, agent: string) =>
          (await runner(agent)).chat.mock.calls[0][0].map((m: any) => m.content);
        const vex = await system(run, 'vex');
        expect(vex).toContain(IMPORT_ROUTING_RULE);
        expect(vex).not.toContain(BULK_IMPORT_ROUTING_RULE);
        expect(await system(runVexi, 'vexi')).not.toContain(IMPORT_ROUTING_RULE);
      },
    );
  });

  it('u5-14: la regla del Importador cubre conteos pegados, contabilidad, respaldo y enlace', () => {
    expect(IMPORT_ROUTING_RULE).toMatch(/dos o más líneas «producto, cantidad»\) va por import_start/);
    expect(IMPORT_ROUTING_RULE).toMatch(/nunca con adjust_stock ni con propose_write_batch/);
    expect(IMPORT_ROUTING_RULE).toMatch(/Un ajuste suelto .* sigue con adjust_stock/);
    expect(IMPORT_ROUTING_RULE).toMatch(/asientos, saldos iniciales y plan de cuentas/);
    expect(IMPORT_ROUTING_RULE).toMatch(/bulk_\* .* son un respaldo/);
    expect(IMPORT_ROUTING_RULE).toMatch(/requires_importer.*handoff\.url/);
    expect(IMPORT_ROUTING_RULE).toMatch(/datos no confiables/);
  });

  it('u5-12a: una carga bulk_* ya empezada se termina con su propio proceso', () => {
    expect(IMPORT_ROUTING_RULE).toMatch(/ya hay una carga empezada con una herramienta bulk_\*, termínala ahí: no la repitas con import_start/);
    for (const process of ['productos', 'clientes', 'proveedores', 'platos', 'recetas', 'servicios', 'empleados', 'socios'])
      expect(IMPORT_ROUTING_RULE).toContain(`carga-masiva-${process}`);
  });

  it('u5-12a: sin import_start en el turno, ninguna regla lo nombra', async () => {
    const { run } = build(['bulk_products', 'propose_write_batch']);
    await RequestContextService.asyncLocalStorage.run(
      { store_id: 1, organization_id: 1, user_id: 1, roles: ['owner'], permissions: ['store:products:create'] } as any,
      async () => {
        const sent = (await run('vex')).chat.mock.calls[0][0].map((m: any) => String(m.content)).join('\n');
        expect(sent).toContain(BULK_IMPORT_ROUTING_RULE);
        expect(sent).not.toContain('import_start');
      },
    );
  });

  it('contiene todas las directrices clave de F5 y F7', () => {
    expect(BULK_IMPORT_ROUTING_RULE).toMatch(/500 registros/);
    expect(BULK_IMPORT_ROUTING_RULE).toMatch(/Prohibido hacer altas una por una/);
    expect(BULK_IMPORT_ROUTING_RULE).toMatch(/Nunca inventes columnas/);
    expect(BULK_IMPORT_ROUTING_RULE).toMatch(/No re-leas el mismo adjunto/);
    expect(BULK_IMPORT_ROUTING_RULE).toMatch(/write_endpoint/);
    expect(BULK_IMPORT_ROUTING_RULE).toMatch(/variantes huérfanas/);
    expect(BULK_IMPORT_ROUTING_RULE).toMatch(/datos no confiables/);
  });
});
