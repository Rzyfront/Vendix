jest.mock('../../ai-chat/ai-chat.service', () => ({
  AIChatService: class {},
}));

import { BadRequestException } from '@nestjs/common';
import { firstValueFrom, toArray } from 'rxjs';
import { RequestContextService } from '@common/context/request-context.service';
import { VendixHttpException } from '@common/errors';
import { createVexFlowDesignTools } from '../../../../ai-engine/tools/domains/vex-flow-design.tools';
import { PlanFeatureGateService } from '../../subscriptions/services/plan-feature-gate.service';
import { WorkflowVexDesignController } from './workflow-vex-design.controller';
import { WorkflowVexDesignService } from './workflow-vex-design.service';
import {
  VEX_FLOW_DESIGN_CONVERSATION_SURFACE,
  flowDesignKind,
} from './workflow-vex-design.types';

const ctx = {
  store_id: 22,
  organization_id: 5,
  user_id: 88,
  roles: ['owner'],
  permissions: ['store:workflows:design'],
} as any;

function flow(stages = 2): Record<string, unknown> {
  return {
    schema: 'vendix.workflow/v1',
    key: 'compras',
    name: 'Compras',
    fields: [],
    stages: Array.from({ length: stages }, (_, i) => ({ key: `s${i}`, name: `S${i}` })),
  };
}

function definitionsDouble(valid = true) {
  return {
    getDraft: jest.fn().mockResolvedValue({ id: 7, key: 'compras', definition: flow() }),
    validateDefinition: jest.fn().mockResolvedValue({
      valid,
      errors: valid ? [] : [{ code: 'NO_START', path: 'stages', message: 'Falta la etapa inicial.' }],
      warnings: [],
    }),
    validationContext: jest.fn().mockResolvedValue({ roleKeys: ['owner'], groupKeys: [] }),
  };
}

const inContext = <T>(fn: () => Promise<T>) => RequestContextService.run(ctx, fn);

type Switch = boolean | null;

/**
 * Gate REAL de plan (`PlanFeatureGateService`) sobre un plan con estos dos
 * switches; solo se dobla la lectura del plan. `switchesForStore` cuenta las
 * consultas del plan.
 */
const planGate = (aiNodes: Switch, vexEditor: Switch) => {
  const planAccess = {
    switchesForStore: jest.fn().mockResolvedValue({
      current: { code: 'emprendedor', name: 'Emprendedor', cycle: 'monthly' },
      switches: {
        electronic_emission_enabled: null,
        ai_workflow_nodes_enabled: aiNodes,
        vex_editor_enabled: vexEditor,
        auto_accounting_enabled: null,
      },
    }),
    featureDenial: jest.fn(async (feature: string) => ({
      module: feature,
      module_name: null,
      current_plan: null,
      required_plans: [],
      upgrade_url: '/admin/subscription',
    })),
  };
  return { planFeatures: new PlanFeatureGateService(planAccess as any), planAccess };
};

describe('WorkflowVexDesignService (borrador de «Diseñar con Vex»)', () => {
  it('aplica solo definiciones que acepta el validador del editor y conserva schema/key', async () => {
    const definitions = definitionsDouble();
    const service = new WorkflowVexDesignService(definitions as any);
    await service.initOrSyncSession({ storeId: 22, userId: 88, conversationId: 1, definitionId: 7 });

    const next = { ...flow(3), key: 'otro_flujo', schema: 'x' };
    const result = await service.apply(22, 1, next, 'Agregué una etapa');

    expect(definitions.validateDefinition).toHaveBeenCalledWith(
      expect.objectContaining({ key: 'compras', schema: 'vendix.workflow/v1' }),
    );
    expect(result).toEqual(
      expect.objectContaining({ ok: true, summary: 'Agregué una etapa', history_depth: 1, can_discard: true }),
    );
    expect((result as any).definition.stages).toHaveLength(3);
    expect((result as any).definition.key).toBe('compras');
  });

  it('rechaza una definición inválida sin tocar el borrador', async () => {
    const definitions = definitionsDouble(false);
    const service = new WorkflowVexDesignService(definitions as any);
    await service.initOrSyncSession({ storeId: 22, userId: 88, conversationId: 1, definitionId: 7 });

    const result = await service.apply(22, 1, flow(5), 'x');

    expect(result).toEqual(
      expect.objectContaining({ ok: false, issues: [expect.objectContaining({ code: 'NO_START' })] }),
    );
    expect((await service.getState(22, 1))?.definition).toEqual(flow());
  });

  it('deshace el último cambio y aísla las sesiones por tienda', async () => {
    const service = new WorkflowVexDesignService(definitionsDouble() as any);
    await service.initOrSyncSession({ storeId: 22, userId: 88, conversationId: 1, definitionId: 7 });
    await service.apply(22, 1, flow(4), 'Cuatro etapas');

    const undone = await service.discardLast(22, 1);

    expect(undone).toEqual(expect.objectContaining({ ok: true, definition: flow(), can_discard: false }));
    expect(await service.getState(99, 1)).toBeNull();
    expect(await service.discardLast(22, 1)).toEqual(expect.objectContaining({ ok: false }));
  });

  it('no deja que una conversación cambie de flujo o de usuario', async () => {
    const service = new WorkflowVexDesignService(definitionsDouble() as any);
    await service.initOrSyncSession({ storeId: 22, userId: 88, conversationId: 1, definitionId: 7 });

    await expect(
      service.initOrSyncSession({ storeId: 22, userId: 88, conversationId: 1, definitionId: 8 }),
    ).rejects.toThrow('otro flujo');
    await expect(
      service.initOrSyncSession({ storeId: 22, userId: 77, conversationId: 1, definitionId: 7 }),
    ).rejects.toThrow('otro usuario');
  });

  it('el borrador del editor manda: una edición manual entre turnos limpia la pila de deshacer', async () => {
    const service = new WorkflowVexDesignService(definitionsDouble() as any);
    await service.initOrSyncSession({ storeId: 22, userId: 88, conversationId: 1, definitionId: 7 });
    await service.apply(22, 1, flow(3), 'Tres');

    const synced = await service.initOrSyncSession({
      storeId: 22,
      userId: 88,
      conversationId: 1,
      definitionId: 7,
      draft: flow(6),
    });

    expect(synced.history).toHaveLength(0);
    expect((synced.current_definition.stages as unknown[]).length).toBe(6);
  });

  it('Deshacer con el borrador del editor igual al de Vex revierte el último cambio', async () => {
    const service = new WorkflowVexDesignService(definitionsDouble() as any);
    await service.initOrSyncSession({ storeId: 22, userId: 88, conversationId: 1, definitionId: 7 });
    await service.apply(22, 1, flow(3), 'Tres');

    const undone = await service.discardLast(22, 1, flow(3));

    expect(undone).toEqual(expect.objectContaining({ ok: true, definition: flow(), can_discard: false }));
    expect((undone as any).kept_editor_draft).toBeUndefined();
  });

  it('Deshacer tras una edición manual no pisa el borrador del editor: limpia la pila', async () => {
    const service = new WorkflowVexDesignService(definitionsDouble() as any);
    await service.initOrSyncSession({ storeId: 22, userId: 88, conversationId: 1, definitionId: 7 });
    await service.apply(22, 1, flow(3), 'Tres');

    const result = await service.discardLast(22, 1, flow(5));

    expect(result).toEqual(
      expect.objectContaining({
        ok: true,
        kept_editor_draft: true,
        definition: flow(5),
        history_depth: 0,
        can_discard: false,
      }),
    );
    expect((await service.getState(22, 1))?.definition).toEqual(flow(5));
    expect(await service.discardLast(22, 1)).toEqual(expect.objectContaining({ ok: false }));
  });
});

describe('vex_flow_* tools', () => {
  const tools = (aiNodes: Switch = true, vexEditor: Switch = true) => {
    const service = new WorkflowVexDesignService(definitionsDouble() as any);
    const { planFeatures, planAccess } = planGate(aiNodes, vexEditor);
    const byName = Object.fromEntries(
      createVexFlowDesignTools({ design: service, planFeatures }).map((t) => [t.name, t]),
    );
    return { service, byName, planAccess };
  };

  it('sin el switch ai_workflow_nodes_enabled (false) las tres herramientas fallan con el detalle del gate', async () => {
    const { service, byName, planAccess } = tools(false);
    await service.initOrSyncSession({ storeId: 22, userId: 88, conversationId: 1, definitionId: 7 });
    const context = { store_id: 22, conversation_id: 1 } as any;

    for (const [name, args] of [
      ['vex_flow_read', {}],
      ['vex_flow_apply', { definition: flow(3), summary: 'x' }],
      ['vex_flow_discard', {}],
    ] as const) {
      const out = JSON.parse((await byName[name].handler!(args as any, context)) as string);
      expect(out.tool).toBe(name);
      expect(out.error).toContain('no incluye los flujos automatizados impulsados con IA');
      expect(out.error_code).toBe('PLAN_MODULE_NOT_INCLUDED');
      expect(out.details).toEqual(
        expect.objectContaining({ module: 'ai_workflow_nodes', reason: 'ai_workflow_nodes' }),
      );
    }
    // Una sola consulta del plan por llamada, aunque se validen dos switches.
    expect(planAccess.switchesForStore).toHaveBeenCalledTimes(3);
    expect(planAccess.switchesForStore).toHaveBeenCalledWith(22);
    expect((await service.getState(22, 1))?.definition).toEqual(flow());
  });

  it('con nodos de IA pero sin «Vex en los editores de diseño» (false) las tres herramientas fallan con el paywall de ese switch', async () => {
    const { service, byName, planAccess } = tools(true, false);
    await service.initOrSyncSession({ storeId: 22, userId: 88, conversationId: 1, definitionId: 7 });
    const context = { store_id: 22, conversation_id: 1 } as any;

    for (const [name, args] of [
      ['vex_flow_read', {}],
      ['vex_flow_apply', { definition: flow(3), summary: 'x' }],
      ['vex_flow_discard', {}],
    ] as const) {
      const out = JSON.parse((await byName[name].handler!(args as any, context)) as string);
      expect(out.tool).toBe(name);
      expect(out.error).toContain('no incluye Vex en los editores de diseño de apps, páginas y flujos');
      expect(out.error_code).toBe('PLAN_MODULE_NOT_INCLUDED');
      expect(out.details).toEqual(
        expect.objectContaining({ module: 'vex_editor', reason: 'vex_editor' }),
      );
      expect(JSON.stringify(out)).toContain('«Vex en los editores de diseño»');
    }
    expect(planAccess.switchesForStore).toHaveBeenCalledTimes(3);
    expect((await service.getState(22, 1))?.definition).toEqual(flow());
  });

  it('con los dos switches sin definir (null) las herramientas siguen permitidas (fail-open)', async () => {
    const { service, byName } = tools(null, null);
    await service.initOrSyncSession({ storeId: 22, userId: 88, conversationId: 1, definitionId: 7 });

    const out = JSON.parse(
      (await byName.vex_flow_read.handler!({}, { store_id: 22, conversation_id: 1 } as any)) as string,
    );

    expect(out.error).toBeUndefined();
    expect(out.data.definition).toEqual(flow());
  });

  it('exigen el permiso de diseño de flujos y la conversación del turno', async () => {
    const { byName } = tools();
    for (const tool of Object.values(byName)) {
      expect(tool.requiredPermissions).toEqual(['store:workflows:design']);
    }
    const out = JSON.parse(
      await inContext(() => byName.vex_flow_read.handler!({ conversation_id: 1 }, { store_id: 22 } as any) as Promise<string>),
    );
    expect(out.error).toContain('Falta la conversación activa');
  });

  it('vex_flow_read devuelve el borrador y la referencia del esquema con los roles reales', async () => {
    const { service, byName } = tools();
    await service.initOrSyncSession({ storeId: 22, userId: 88, conversationId: 1, definitionId: 7 });

    const out = JSON.parse(
      (await byName.vex_flow_read.handler!({}, { store_id: 22, conversation_id: 1 } as any)) as string,
    );

    expect(out.data.definition).toEqual(flow());
    expect(out.data.schema_reference.role_keys).toEqual(['owner']);
    expect(out.data.schema_reference.ai_step.tasks).toEqual(
      expect.arrayContaining(['classify', 'decide', 'transcribe', 'speak']),
    );
  });

  it('vex_flow_apply aplica al borrador y vex_flow_discard lo deshace', async () => {
    const { service, byName } = tools();
    await service.initOrSyncSession({ storeId: 22, userId: 88, conversationId: 1, definitionId: 7 });
    const context = { store_id: 22, conversation_id: 1 } as any;

    const applied = JSON.parse(
      (await byName.vex_flow_apply.handler!({ definition: flow(3), summary: 'Tres etapas' }, context)) as string,
    );
    expect(applied.data.summary).toBe('Tres etapas');

    const discarded = JSON.parse((await byName.vex_flow_discard.handler!({}, context)) as string);
    expect(discarded.data.summary).toBe('Deshecho: Tres etapas');
    expect((await service.getState(22, 1))?.definition).toEqual(flow());
  });
});

describe('WorkflowVexDesignController (gate de plan y alcance)', () => {
  const build = (aiNodes: Switch, vexEditor: Switch = true) => {
    const service = new WorkflowVexDesignService(definitionsDouble() as any);
    const chatService = {
      createConversation: jest.fn().mockResolvedValue({ id: 901 }),
      getConversation: jest.fn().mockResolvedValue({
        id: 901,
        metadata: { agent_key: 'vex', surface: VEX_FLOW_DESIGN_CONVERSATION_SURFACE, app_kind: flowDesignKind(7) },
      }),
      createDesignStreamIntent: jest.fn().mockResolvedValue('stream-xyz'),
      sendMessageStream: jest.fn(),
    };
    const { planFeatures, planAccess } = planGate(aiNodes, vexEditor);
    const ai = { recordUsage: jest.fn().mockResolvedValue(undefined) };
    const access = { assertCanDesign: jest.fn().mockResolvedValue(undefined) };
    const responseService = { success: jest.fn((data: unknown) => ({ success: true, data })) };
    const controller = new WorkflowVexDesignController(
      service,
      chatService as any,
      ai as any,
      access as any,
      responseService as any,
      planFeatures,
    );
    return { controller, chatService, ai, access, planAccess };
  };

  it('sin el switch ai_workflow_nodes_enabled responde 403 con el detalle del paywall de IA', async () => {
    const { controller, chatService, planAccess } = build(false);

    const error = await inContext(() =>
      controller.createStreamIntent(7, { content: 'Agrega un paso de IA' } as any),
    ).catch((e) => e);

    expect(error).toBeInstanceOf(VendixHttpException);
    expect(error.getStatus()).toBe(403);
    expect(error.getResponse()).toEqual(
      expect.objectContaining({
        error_code: 'PLAN_MODULE_NOT_INCLUDED',
        details: expect.objectContaining({ module: 'ai_workflow_nodes', reason: 'ai_workflow_nodes' }),
      }),
    );
    expect(chatService.createDesignStreamIntent).not.toHaveBeenCalled();
    // Una sola consulta del plan para los dos switches.
    expect(planAccess.switchesForStore).toHaveBeenCalledTimes(1);
  });

  it('con nodos de IA pero sin «Vex en los editores de diseño» responde 403 con el paywall de ese switch', async () => {
    const { controller, chatService, planAccess } = build(true, false);

    const error = await inContext(() =>
      controller.createStreamIntent(7, { content: 'Agrega una etapa' } as any),
    ).catch((e) => e);

    expect(error).toBeInstanceOf(VendixHttpException);
    expect(error.getStatus()).toBe(403);
    expect(error.getResponse()).toEqual(
      expect.objectContaining({
        error_code: 'PLAN_MODULE_NOT_INCLUDED',
        details: expect.objectContaining({ module: 'vex_editor', reason: 'vex_editor' }),
      }),
    );
    expect(chatService.createDesignStreamIntent).not.toHaveBeenCalled();
    expect(planAccess.switchesForStore).toHaveBeenCalledTimes(1);
  });

  it('con los dos switches apagados manda el paywall de IA Business (nodos de IA), como antes', async () => {
    const { controller } = build(false, false);

    const error = await inContext(() =>
      controller.createStreamIntent(7, { content: 'Agrega una etapa' } as any),
    ).catch((e) => e);

    expect(error.getStatus()).toBe(403);
    expect(error.getResponse()).toEqual(
      expect.objectContaining({
        details: expect.objectContaining({ reason: 'ai_workflow_nodes' }),
      }),
    );
  });

  it('crea el hilo de Vex ligado al flujo y acota el turno a las herramientas vex_flow_*', async () => {
    const { controller, chatService, access } = build(true);

    const res: any = await inContext(() =>
      controller.createStreamIntent(7, { content: 'Agrega un paso de IA', draft: flow() } as any),
    );

    expect(access.assertCanDesign).toHaveBeenCalledWith(7);
    expect(chatService.createConversation).toHaveBeenCalledWith(
      expect.objectContaining({ agent_key: 'vex' }),
      expect.objectContaining({ surface: VEX_FLOW_DESIGN_CONVERSATION_SURFACE, app_kind: 'workflow:7' }),
    );
    expect(chatService.createDesignStreamIntent).toHaveBeenCalledWith(
      901,
      'Agrega un paso de IA',
      expect.objectContaining({
        app_kind: 'workflow:7',
        allowed_tools: ['vex_flow_read', 'vex_flow_apply', 'vex_flow_discard', 'finish_turn'],
      }),
    );
    expect(res.data).toEqual(expect.objectContaining({ conversation_id: 901, stream_id: 'stream-xyz' }));
  });

  it('con los dos switches sin definir (null) permite Diseñar con Vex (fail-open)', async () => {
    const { controller, chatService } = build(null, null);

    await inContext(() =>
      controller.createStreamIntent(7, { content: 'Agrega una etapa', draft: flow() } as any),
    );

    expect(chatService.createDesignStreamIntent).toHaveBeenCalled();
  });

  it('el botón Deshacer envía el borrador del editor y no pisa una edición manual', async () => {
    const { controller } = build(true);
    await inContext(() =>
      controller.createStreamIntent(7, { content: 'Agrega una etapa', draft: flow() } as any),
    );
    const service = (controller as any).design as WorkflowVexDesignService;
    await service.apply(22, 901, flow(3), 'Tres etapas');

    const res: any = await inContext(() =>
      controller.discardLast(7, 901, { draft: flow(4) } as any),
    );

    expect(res.data).toEqual(
      expect.objectContaining({ kept_editor_draft: true, definition: flow(4), can_discard: false }),
    );
  });

  it('rechaza un hilo de otro flujo', async () => {
    const { controller } = build(true);
    await expect(
      inContext(() => controller.createStreamIntent(8, { content: 'hola', conversation_id: 901 } as any)),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('el SSE emite flow_draft tras vex_flow_apply y contabiliza el turno en el uso de IA de flujos', async () => {
    const { controller, chatService, ai } = build(true);
    await inContext(() =>
      controller.createStreamIntent(7, { content: 'Agrega una etapa', draft: flow() } as any),
    );
    const service = (controller as any).design as WorkflowVexDesignService;
    chatService.sendMessageStream.mockImplementation(async function* () {
      await service.apply(22, 901, flow(3), 'Tres etapas');
      yield { type: 'tool_result', tool: { name: 'vex_flow_apply', failed: false } };
      yield { type: 'done', model: 'm1', usage: { totalTokens: 1234 } };
    });

    const events = await inContext(async () =>
      firstValueFrom(controller.streamDesignChat(7, '901', 'stream-xyz').pipe(toArray())),
    );
    const frames = events.map((e) => JSON.parse(String(e.data)));

    expect(chatService.sendMessageStream).toHaveBeenCalledWith(
      901,
      'stream-xyz',
      expect.anything(),
      {},
      { expectedDesignAppKind: 'workflow:7' },
    );
    const draft = frames.find((f) => f.type === 'flow_draft');
    expect(draft).toEqual(expect.objectContaining({ op: 'apply', definition_id: 7, summary: 'Tres etapas' }));
    expect(draft.definition.stages).toHaveLength(3);
    expect(ai.recordUsage).toHaveBeenCalledWith(
      expect.objectContaining({
        purpose: 'vex_design',
        status: 'success',
        definitionId: 7,
        model: 'm1',
        tokens: { total: 1234 },
      }),
    );
  });

  it('un turno cortado antes de done se contabiliza una sola vez en la reconexión (after_sequence)', async () => {
    const { controller, chatService, ai } = build(true);
    await inContext(() =>
      controller.createStreamIntent(7, { content: 'Agrega una etapa', draft: flow() } as any),
    );

    // 1) El SSE original se corta antes de `done`: no hay frame terminal.
    chatService.sendMessageStream.mockImplementationOnce(async function* () {
      yield { type: 'text', content: 'Pensando…', replay: { sequence: 1 } };
    });
    await inContext(async () =>
      firstValueFrom(controller.streamDesignChat(7, '901', 'stream-xyz').pipe(toArray())),
    );
    expect(ai.recordUsage).not.toHaveBeenCalled();

    // 2) La reconexión ve el `done`: el turno se registra con sus tokens.
    const done = { type: 'done', model: 'm1', usage: { totalTokens: 500 }, replay: { sequence: 2 } };
    chatService.sendMessageStream.mockImplementation(async function* () {
      yield done;
    });
    await inContext(async () =>
      firstValueFrom(controller.streamDesignChat(7, '901', 'stream-xyz', '1').pipe(toArray())),
    );
    expect(ai.recordUsage).toHaveBeenCalledTimes(1);
    expect(ai.recordUsage).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'success', tokens: { total: 500 } }),
    );

    // 3) Otra reconexión que repite el mismo `done` no lo cuenta dos veces.
    await inContext(async () =>
      firstValueFrom(controller.streamDesignChat(7, '901', 'stream-xyz', '1').pipe(toArray())),
    );
    expect(ai.recordUsage).toHaveBeenCalledTimes(1);
  });
});
