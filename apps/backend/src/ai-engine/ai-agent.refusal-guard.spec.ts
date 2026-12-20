import {
  AIAgentService,
  REFUSAL_SEARCH_NUDGE,
  REFUSAL_SETTINGS_NUDGE,
  isVexCapabilityRefusal,
} from './ai-agent.service';
import { AgentTraceService } from './observability/agent-trace.service';
import { AIToolRegistry } from './tools/ai-tool-registry';
import { createDiscoveryTools } from './tools/domains/discovery.tools';
import { RequestContextService } from '../common/context/request-context.service';

describe('QUI-1294 · Vex refusal guard (never say "no puedo" without searching tools)', () => {
  describe('isVexCapabilityRefusal', () => {
    it('detects capability refusals and store-color unawareness in Spanish', () => {
      expect(isVexCapabilityRefusal('No puedo crear recetas por aquí.')).toBe(true);
      expect(isVexCapabilityRefusal('Eso se sale de lo que puedo hacer.')).toBe(true);
      expect(isVexCapabilityRefusal('No tengo herramientas para eso.')).toBe(true);
      expect(isVexCapabilityRefusal('No cuento con acceso a plantillas de WhatsApp.')).toBe(true);
      expect(isVexCapabilityRefusal('No conozco los colores de tu tienda.')).toBe(true);
      expect(isVexCapabilityRefusal('No sé cuáles son los colores de la tienda.')).toBe(true);
    });

    it('does NOT flag role-permission explanations, screen-navigation disclaimers, missing-data prompts, or credentials/personal-email refusals', () => {
      expect(
        isVexCapabilityRefusal(
          'Tu rol no permite acceder a nómina; pídeselo al dueño de la tienda.',
        ),
      ).toBe(false);
      expect(
        isVexCapabilityRefusal(
          'No tienes permiso para emitir facturas; pídeselo al administrador.',
        ),
      ).toBe(false);
      expect(
        isVexCapabilityRefusal('Para crear la receta necesito el peso de cada insumo.'),
      ).toBe(false);
      // 30-day review: screen navigation disclaimer must NOT trigger retry.
      expect(
        isVexCapabilityRefusal(
          'No puedo mover tu pantalla, pero puedes abrir Plantillas desde el menú de Clientes.',
        ),
      ).toBe(false);
      // 30-day review: asking for missing data with "no puedo ... sin ..." must NOT trigger retry.
      expect(
        isVexCapabilityRefusal(
          'No puedo crear la receta sin saber los ingredientes y sus cantidades. ¿Me los indicas?',
        ),
      ).toBe(false);
      // 30-day review: refusing credentials or personal email access is legitimate.
      expect(
        isVexCapabilityRefusal(
          'No puedo recibir ni guardar tus contraseñas ni credenciales de acceso.',
        ),
      ).toBe(false);
      expect(
        isVexCapabilityRefusal(
          'No puedo entrar a tu correo personal ni revisar tu bandeja de entrada.',
        ),
      ).toBe(false);
    });
  });

  function buildAgent(responses: Array<{ content?: string; tool_calls?: any[] }>) {
    const registry = new AIToolRegistry({} as any);
    registry.registerMany(createDiscoveryTools());
    registry.register({
      name: 'list_capabilities',
      access: 'public',
      accessReason: 'test',
      domain: 'capabilities',
      readOnly: true,
      description: 'Lista capacidades.',
      parameters: { type: 'object', properties: {} },
      handler: async () => JSON.stringify({ areas: [{ domain: 'recipes' }] }),
    });

    let callIndex = 0;
    const chatCalls: any[] = [];
    const chat = jest.fn(async (messages: any[]) => {
      chatCalls.push(messages.map((m) => ({ role: m.role, content: m.content })));
      const next = responses[callIndex++] ?? { content: 'Listo.' };
      return {
        success: true,
        content: next.content ?? '',
        tool_calls: next.tool_calls,
        usage: { totalTokens: 20 },
      };
    });

    const recordedSpans: Array<{ name: string; attrs?: Record<string, unknown> }> = [];
    const upserts: any[] = [];
    const trace = new AgentTraceService({
      ai_agent_trace_spans: {
        upsert: jest.fn(async (arg: any) => {
          upserts.push(arg);
          return undefined;
        }),
      },
    } as any);
    const origEndSpan = trace.endSpan.bind(trace);
    jest.spyOn(trace, 'endSpan').mockImplementation((handle: any, end?: any) => {
      if (handle?.kind) {
        recordedSpans.push({
          name: handle.kind,
          attrs: end?.attributes,
        });
      }
      return origEndSpan(handle, end);
    });

    const service = new AIAgentService(
      { chat } as any,
      {} as any,
      registry,
      { emit: jest.fn() } as any,
      {} as any,
      {
        canUseAIFeature: async () => ({ allowed: true }),
        getAIFeatureConfig: async () => ({ tools_allowed: ['*'] }),
        checkExtraQuota: async () => ({ exceeded: false }),
        consumeExtraQuota: jest.fn(),
        consumeAIQuota: jest.fn(),
      } as any,
    );
    (service as any).trace = trace;

    const run = (goal: string) =>
      RequestContextService.run(
        {
          store_id: 1,
          organization_id: 1,
          user_id: 9,
          roles: ['owner'],
          permissions: ['*'],
        } as any,
        async () => {
          const gen = service.runAgentStream({
            goal,
            agent_key: 'vex',
            max_iterations: 6,
          });
          let step = await gen.next();
          while (!step.done) step = await gen.next();
          return step.value;
        },
      );

    return { run, chat, chatCalls, recordedSpans };
  }

  it('retries ONCE asking Vex to search tools when it says "no puedo" without searching', async () => {
    const h = buildAgent([
      { content: 'No puedo crear recetas desde aquí.' },
      {
        tool_calls: [
          {
            id: 'c1',
            type: 'function',
            function: { name: 'list_capabilities', arguments: '{}' },
          },
        ],
      },
      { content: 'Sí puedo ayudarte con la receta. Dime los ingredientes y cantidades.' },
    ]);

    const result = await h.run('Crea la receta de la hamburguesa');
    expect(result.content).toContain('Sí puedo ayudarte con la receta');
    expect(h.chat).toHaveBeenCalledTimes(3);
    // Second call received the refusal-search nudge.
    expect(
      h.chatCalls[1].some(
        (m: any) => m.role === 'system' && m.content === REFUSAL_SEARCH_NUDGE,
      ),
    ).toBe(true);
  });

  it('stops after ONE retry if Vex still refuses and records refusal audit in trace', async () => {
    const h = buildAgent([
      { content: 'No puedo hacer eso.' },
      { content: 'No puedo hacer eso todavía.' },
    ]);

    const result = await h.run('Haz una tarea imposible');
    expect(result.content).toBe('No puedo hacer eso todavía.');
    // Only 2 calls: initial refusal + 1 retry (never infinite loop).
    expect(h.chat).toHaveBeenCalledTimes(2);
    const audit = h.recordedSpans.find((s) => s.name === 'agent_refusal_audit');
    expect(audit).toBeDefined();
    expect(audit?.attrs).toEqual(
      expect.objectContaining({
        refusal_detected: true,
        searched_before_refusal: false,
        refusal_retry_triggered: true,
      }),
    );
  });

  it('records searched_before_refusal=true in trace when Vex searches first and then genuinely refuses', async () => {
    const h = buildAgent([
      {
        tool_calls: [
          {
            id: 'c1',
            type: 'function',
            function: { name: 'list_capabilities', arguments: '{}' },
          },
        ],
      },
      {
        content:
          'Revisé tus capacidades disponibles y no puedo conectar esa impresora externa porque no existe esa integración; como alternativa puedes exportar el PDF.',
      },
    ]);

    const result = await h.run('Conecta una impresora satelital');
    expect(result.content).toContain('Revisé tus capacidades');
    expect(h.chat).toHaveBeenCalledTimes(2);
    const audit = h.recordedSpans.find((s) => s.name === 'agent_refusal_audit');
    expect(audit).toBeDefined();
    expect(audit?.attrs).toEqual(
      expect.objectContaining({
        refusal_detected: true,
        searched_before_refusal: true,
        discovery_tool_count: 1,
        refusal_retry_triggered: false,
      }),
    );
  });

  it('does NOT trigger refusal retry when Vex gives the real role-permission reason', async () => {
    const h = buildAgent([
      {
        content:
          'Tu rol no permite acceder a nómina; pídeselo al dueño o administrador de la tienda.',
      },
    ]);

    const result = await h.run('Liquida la nómina de este mes');
    expect(result.content).toContain('Tu rol no permite');
    expect(h.chat).toHaveBeenCalledTimes(1);
    expect(h.recordedSpans.find((s) => s.name === 'agent_refusal_audit')).toBeUndefined();
  });

  it('does NOT trigger refusal retry for screen-navigation disclaimers, missing-data prompts, or credentials/personal-email refusals', async () => {
    for (const reply of [
      'No puedo mover tu pantalla, pero puedes ir a Marketing > Plantillas.',
      'No puedo registrar el recordatorio porque falta la fecha y hora. ¿Cuándo lo programo?',
      'No puedo guardar contraseñas ni entrar a tu correo personal.',
    ]) {
      const h = buildAgent([{ content: reply }]);
      const result = await h.run('Consulta de prueba');
      expect(result.content).toBe(reply);
      expect(h.chat).toHaveBeenCalledTimes(1);
    }
  });

  it('instructs Vex to mention screen-navigation limit ONLY when the user asks to navigate', async () => {
    const h = buildAgent([{ content: 'Tus ventas de hoy son $120.000.' }]);
    await h.run('¿Cuánto vendí hoy?');
    const sysPrompt = h.chatCalls[0]
      .filter((m: any) => m.role === 'system')
      .map((m: any) => m.content)
      .join('\n');
    expect(sysPrompt).toContain('SOLO si la persona pide explícitamente navegar');
  });

  it('in design/email surfaces (closed toolset with get_store_settings), retries ONCE nudging get_store_settings if Vex says it does not know store colors', async () => {
    const registry = new AIToolRegistry({} as any);
    registry.register({
      name: 'get_store_settings',
      access: 'public',
      accessReason: 'test',
      domain: 'settings-admin',
      readOnly: true,
      description: 'Lee la configuración de la tienda (branding, general).',
      parameters: { type: 'object', properties: {} },
      handler: async () =>
        JSON.stringify({
          settings: {
            branding: { primary_color: '#112233', secondary_color: '#445566' },
          },
        }),
    });

    const responses = [
      { content: 'No conozco los colores de tu tienda para aplicarlo al diseño.' },
      {
        tool_calls: [
          {
            id: 'c1',
            type: 'function',
            function: { name: 'get_store_settings', arguments: '{}' },
          },
        ],
      },
      { content: 'Apliqué los colores de tu tienda (#112233 y #445566) al diseño.' },
    ];
    let idx = 0;
    const chatCalls: any[] = [];
    const chat = jest.fn(async (messages: any[]) => {
      chatCalls.push(messages.map((m) => ({ role: m.role, content: m.content })));
      const next = responses[idx++] ?? { content: 'Listo.' };
      return {
        success: true,
        content: next.content ?? '',
        tool_calls: next.tool_calls,
        usage: { totalTokens: 20 },
      };
    });

    const service = new AIAgentService(
      { chat } as any,
      {} as any,
      registry,
      { emit: jest.fn() } as any,
      {} as any,
      {
        canUseAIFeature: async () => ({ allowed: true }),
        getAIFeatureConfig: async () => ({ tools_allowed: ['*'] }),
        checkExtraQuota: async () => ({ exceeded: false }),
        consumeExtraQuota: jest.fn(),
        consumeAIQuota: jest.fn(),
      } as any,
    );

    const result = await RequestContextService.run(
      {
        store_id: 1,
        organization_id: 1,
        user_id: 9,
        roles: ['owner'],
        permissions: ['*'],
      } as any,
      async () => {
        const gen = service.runAgentStream({
          goal: 'Usa los colores de mi tienda en el correo',
          agent_key: 'vex',
          tools: ['get_store_settings'],
          agent_allowed_tools: ['get_store_settings'],
          max_iterations: 6,
        });
        let step = await gen.next();
        while (!step.done) step = await gen.next();
        return step.value;
      },
    );

    expect(result.content).toContain('#112233');
    expect(chat).toHaveBeenCalledTimes(3);
    expect(
      chatCalls[1].some(
        (m: any) => m.role === 'system' && m.content === REFUSAL_SETTINGS_NUDGE,
      ),
    ).toBe(true);
  });
});
