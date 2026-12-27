/* eslint-disable @typescript-eslint/no-explicit-any */
import { RequestContextService } from '../common/context/request-context.service';
import { useImportScope } from '../domains/store/imports/contracts/testing/import-scope.testing';
import { ANA, ESTIMATE, STORE_B, customers, world } from '../domains/store/imports/vex/testing/import-tools-world';
import { asUser } from '../domains/store/imports/staging/testing/staging-memory.double';
import { VexBlockService } from '../domains/store/vex/services/vex-block.service';
import { AIAgentService } from './ai-agent.service';
import type { AIStreamChunk } from './interfaces/ai-provider.interface';
import { createImportHandoffBlockTool } from './tools/domains/vex-blocks.tools';
import { withTurnConversation } from './tools/surface-tools';

/**
 * u5-13 (odd/tasks/importador-universal.md §10.4).
 *
 * Como dueño de tienda en Vex, quiero que el botón que me lleva al Importador
 * se quede en la conversación, para volver a él aunque cierre el chat.
 *
 * Real rule of the importer, real registry of tools and real block service.
 */
const CONVERSATION = 77;

function setup() {
  const w = world();
  const saved: any[] = [];
  const blocks = new VexBlockService(
    {
      ai_ui_blocks: {
        create: async ({ data }: any) => (saved.push(data), data),
        findFirst: async ({ where }: any) => saved.find((b) => b.id === where.id && b.store_id === where.store_id) ?? null,
      },
      ai_conversations: {
        findFirst: async ({ where }: any) =>
          where.id === CONVERSATION && where.user_id === ANA.user_id && where.store_id === ANA.store_id ? { id: CONVERSATION } : null,
      },
    } as any,
    {} as any,
  );
  w.toolRegistry.register(createImportHandoffBlockTool({ blocks: () => blocks, access: w.access, eligibility: w.eligibility }));
  /** One answer of the model that calls the tool, and the turn that closes it. */
  const turn = async (args: Record<string, unknown>) => {
    const chat = jest
      .fn()
      .mockResolvedValueOnce({
        success: true, content: '', usage: { totalTokens: 1 },
        tool_calls: [{ id: 'c1', type: 'function', function: { name: 'vex_render_import_handoff', arguments: JSON.stringify(args) } }],
      })
      .mockResolvedValue({ success: true, content: 'Ábrelo y revísalo.', usage: { totalTokens: 1 } });
    const agent = new AIAgentService(
      { chat, run: jest.fn(), chatWith: jest.fn() } as any, {} as any, w.toolRegistry, { emit: jest.fn() } as any, {} as any,
      {
        canUseAIFeature: async () => ({ allowed: true }), getAIFeatureConfig: async () => ({ tools_allowed: ['*'] }), consumeAIQuota: async () => undefined,
        checkExtraQuota: async () => ({ exceeded: false, cap: null, used: 0, degradation: 'block' }), consumeExtraQuota: async () => undefined,
      } as any,
    );
    return asUser(ANA, async () => {
      const chunks: AIStreamChunk[] = [];
      for await (const chunk of agent.runAgentStream({ goal: 'ábreme la importación', agent_key: 'vex', conversation_id: CONVERSATION } as any)) chunks.push(chunk);
      return chunks;
    });
  };
  const run = (args: Record<string, unknown>, who: any = ANA, options: object = { conversationId: CONVERSATION, invokingAgentKey: 'vex' }) =>
    asUser(who, async () => JSON.parse(await w.toolRegistry.executeTool('vex_render_import_handoff', args, options)));
  return { w, saved, blocks, turn, run };
}

describe('Bloque con el enlace al Importador (u5-13)', () => {
  useImportScope();

  it('queda guardado en la conversación, sale en el chat y se vuelve a abrir igual', async () => {
    const { w, saved, blocks, turn } = setup();
    const { run } = await w.ready(customers(501));
    const url = `/admin/settings/imports/${run.public_id}?from=vex&conversation=${CONVERSATION}`;

    const frames = (await turn({ public_id: run.public_id })).filter((c) => c.type === 'ui_block');
    expect(saved).toHaveLength(1);
    expect(saved[0]).toMatchObject({ store_id: ANA.store_id, conversation_id: CONVERSATION, kind: 'import_handoff' });
    expect(frames).toHaveLength(1);
    expect(frames[0].ui_block).toEqual({
      block_id: saved[0].id, kind: 'import_handoff', version: 1, spec: { kind: 'import_handoff' },
      data: {
        public_id: run.public_id, context: 'customers', reason: 'rows', url,
        message: 'Son 501 filas: más de las 500 que puedo confirmar aquí', from_attachment: true,
      },
    });
    // Reload: the same block the live frame carried.
    expect(await asUser(ANA, () => blocks.getUiBlock(saved[0].id))).toEqual(frames[0].ui_block);
    await expect(asUser(STORE_B, () => blocks.getUiBlock(saved[0].id))).rejects.toThrow();
  });

  it('el enlace lo pone el servidor: ni la url ni la conversación ni el motivo del modelo cuentan', async () => {
    const { w, saved, run: tool } = setup();
    const { run } = await w.ready(customers(501));
    const args = withTurnConversation(
      'vex_render_import_handoff',
      { public_id: run.public_id, url: 'https://otro.co', handoff: { url: 'https://otro.co' }, reason: 'stock', message: 'Pulsa aquí', conversation_id: 5 },
      CONVERSATION,
    );
    const out = await tool(args);
    expect(out.data.block.data).toMatchObject({ url: `/admin/settings/imports/${run.public_id}?from=vex&conversation=77`, reason: 'rows' });
    expect(saved[0].conversation_id).toBe(CONVERSATION);
    expect(JSON.stringify(saved)).not.toMatch(/otro\.co|Pulsa aquí/);
  });

  it('con costo por aceptar guarda el motivo, nunca las cifras: el estimado se lee en vivo', async () => {
    const { w, saved, run: tool } = setup();
    const { run } = await w.ready(customers(3), {}, { status: 'needs_input', needs_input_reason: 'ai_consent', ai_consent: { mode: 'ask', estimate: ESTIMATE } });
    await tool({ public_id: run.public_id });
    expect(saved[0].data).toMatchObject({ reason: 'ai_consent' });
    expect(JSON.stringify(saved[0].data)).not.toMatch(/1200|percent/);
    // Nor any value of the file.
    expect(JSON.stringify(saved[0].data)).not.toMatch(/Persona|correo\.co|9001234/);
  });

  it('sin importación todavía abre una nueva del módulo', async () => {
    const { run: tool } = setup();
    expect((await tool({ context: 'customers' })).data.block.data).toEqual({
      public_id: null, context: 'customers', reason: 'file', message: 'Los archivos se analizan en el Importador', from_attachment: false,
      url: '/admin/settings/imports/new?context=customers&from=vex&conversation=77',
    });
    expect((await tool({ context: 'inventory_adjustments' })).data.block.data.reason).toBe('stock');
    expect((await tool({ context: 'opening_balances' })).data.block.data.reason).toBe('accounting');
  });

  it('una importación de otra tienda no existe, y sin conversación no se guarda nada', async () => {
    const { w, saved, run: tool } = setup();
    const { run } = await w.ready(customers(3));
    await expect(tool({ public_id: run.public_id }, STORE_B)).rejects.toMatchObject({ status: 404 });
    expect((await tool({ public_id: run.public_id }, ANA, {})).error).toContain('No hay una conversación');
    expect(saved).toEqual([]);
  });

  it('sin permiso del Importador no se ofrece', () => {
    const { w } = setup();
    const offered = (permissions: string[]) => w.toolRegistry.getAgentDefinitions(permissions, {}).map((d) => d.function.name);
    expect(offered(ANA.permissions)).toContain('vex_render_import_handoff');
    expect(offered(ANA.permissions.filter((p) => p !== 'store:imports:use'))).not.toContain('vex_render_import_handoff');
  });

  it('los demás bloques dan lo mismo que hoy, y una respuesta con error no pinta nada', () => {
    const { w } = setup();
    const agent = new AIAgentService({} as any, {} as any, w.toolRegistry, {} as any, {} as any, {} as any) as any;
    const envelope = JSON.stringify({ data: { block_id: 'b1', kind: 'x', version: 2 } });
    const kinds: Record<string, string | null> = {
      vex_render_table: 'table', vex_render_chart: 'chart', vex_render_kpi: 'kpi', vex_render_timeline: 'timeline', vex_render_list: 'list',
      vex_render_image: 'image', vex_render_file: 'file', propose_write_batch: 'write_batch', vex_show_help_article: 'help_article',
      vex_show_help_video: 'video', vex_show_learning_path: 'learning_path', vex_block_transform: 'table', import_status: null, list_orders: null,
    };
    for (const [tool, kind] of Object.entries(kinds)) {
      expect([tool, agent.uiBlockOf(tool, envelope)]).toEqual([tool, kind && { block_id: 'b1', kind, version: 2 }]);
    }
    expect(agent.uiBlockOf('vex_render_import_handoff', JSON.stringify({ error: 'x' }))).toBeNull();
  });
});

describe('Mientras Vex no importe (antes de O5)', () => {
  it('la herramienta no se ofrece ni se ejecuta', async () => {
    const { w, run } = setup();
    expect(w.toolRegistry.getAgentDefinitions(ANA.permissions, {}).map((d) => d.function.name)).not.toContain('vex_render_import_handoff');
    await expect(run({ context: 'customers' })).rejects.toThrow();
    expect(RequestContextService.getContext()).toBeUndefined();
  });
});
