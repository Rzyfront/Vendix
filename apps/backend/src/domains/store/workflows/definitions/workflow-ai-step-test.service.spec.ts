import { RequestContextService } from '@common/context/request-context.service';
import { WorkflowDefinitionV1, workflowCapability } from '@common/workflows/contract';
import { agentInstructions, agentNowText } from '../engine/workflow-agent-step.logic';
import { PERMISSIONS_KEY } from '../../../auth/decorators/permissions.decorator';
import { WorkflowAiStepTestDto } from '../dto/workflow-ai-step-test.dto';
import { WorkflowAiService } from '../ai/workflow-ai.service';
import { WorkflowAiStepTestService } from './workflow-ai-step-test.service';
import { WorkflowDefinitionsService } from './workflow-definitions.service';
import { WorkflowDefinitionsController } from './workflow-definitions.controller';

const NOT_FOUND = Object.assign(new Error('not found'), { errorCode: 'WORKFLOW_DEFINITION_NOT_FOUND' });

const definition = {
  schema: 'vendix.workflow/v1',
  key: 'pqr',
  name: 'PQR',
  fields: [
    { key: 'detalle', type: 'textarea', label: 'Detalle' },
    {
      key: 'tipo',
      type: 'select',
      label: 'Tipo',
      options: [
        { value: 'peticion', label: 'Petición' },
        { value: 'queja', label: 'Queja' },
      ],
    },
  ],
  stages: [
    {
      key: 'inicio', name: 'Inicio', type: 'form', start: true,
      assignee: { kind: 'initiator' }, form: { fields: ['detalle'] },
      transitions: [{ to: 'ia', on: 'submit' }],
    },
    {
      key: 'ia', name: 'Clasificar', type: 'ai',
      ai: { task: 'classify', instructions: 'Clasifica.', inputs: ['detalle'], outputs: ['tipo'] },
      transitions: [{ to: 'fin', on: 'auto' }],
    },
    { key: 'fin', name: 'Fin', type: 'end', outcome: 'completed' },
  ],
} as unknown as WorkflowDefinitionV1;

const defs = { getDraft: jest.fn(), export: jest.fn() };
const gateway = { run: jest.fn() };
const stores = { findFirst: jest.fn() };
const prisma = {
  withoutScope: () => ({ stores }),
  store_settings: { findFirst: jest.fn().mockResolvedValue({ settings: {}, stores: { timezone: 'America/Bogota' } }) },
};
const service = new WorkflowAiStepTestService(
  defs as unknown as WorkflowDefinitionsService,
  gateway as unknown as WorkflowAiService,
  prisma as never,
);
const dto = (stage_key: string, data?: Record<string, unknown>) =>
  ({ stage_key, data }) as WorkflowAiStepTestDto;
const ok = (values: Record<string, unknown>) => ({
  status: 'success',
  content: '{}',
  json: { values, confidence: 0.8, reason: 'Parece una queja.' },
  model: 'modelo-x',
  tokens: { prompt: 20, completion: 10, total: 30 },
});

describe('WorkflowAiStepTestService', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    defs.getDraft.mockResolvedValue({ id: 5, key: 'pqr', definition });
  });

  it('hace una llamada real con propósito ai_step_test y devuelve lo que escribiría el paso', async () => {
    gateway.run.mockResolvedValue(ok({ tipo: 'queja' }));
    const r = await service.test(5, dto('ia', { detalle: 'Me cobraron dos veces' }));
    expect(r).toEqual({
      status: 'success',
      values: { tipo: 'queja' },
      confidence: 0.8,
      reason: 'Parece una queja.',
      model: 'modelo-x',
      tokens: 30,
    });
    expect(gateway.run).toHaveBeenCalledTimes(1);
    const call = gateway.run.mock.calls[0][0];
    expect(call).toMatchObject({ appKey: 'workflow_ai_step', purpose: 'ai_step_test', definitionId: 5, stageKey: 'ia' });
    expect(JSON.parse(call.messages[0].content).inputs.detalle.value).toBe('Me cobraron dos veces');
  });

  it('sin borrador usa la versión publicada', async () => {
    defs.getDraft.mockResolvedValue({ id: 5, key: 'pqr', definition: null });
    defs.export.mockResolvedValue({ source: 'published', version: 2, definition });
    gateway.run.mockResolvedValue(ok({ tipo: 'peticion' }));
    const r = await service.test(5, dto('ia', {}));
    expect(r.status).toBe('success');
  });

  it('un id ajeno es 404 y no llama a la IA', async () => {
    defs.getDraft.mockRejectedValue(NOT_FOUND);
    await expect(service.test(99, dto('ia', {}))).rejects.toBe(NOT_FOUND);
    expect(gateway.run).not.toHaveBeenCalled();
  });

  it('una etapa que no es de IA (o no existe) es WORKFLOW_AI_STAGE_INVALID', async () => {
    for (const key of ['inicio', 'nope']) {
      await expect(service.test(5, dto(key, {}))).rejects.toMatchObject({ errorCode: 'WORKFLOW_AI_STAGE_INVALID' });
    }
    defs.getDraft.mockResolvedValue({ id: 5, key: 'pqr', definition: null });
    defs.export.mockResolvedValue({ source: 'draft', version: null, definition: null });
    await expect(service.test(5, dto('ia', {}))).rejects.toMatchObject({ errorCode: 'WORKFLOW_AI_STAGE_INVALID' });
    expect(gateway.run).not.toHaveBeenCalled();
  });

  it('datos inválidos (clave no declarada, valor no escalar, demasiado grande) son WORKFLOW_AI_TEST_INVALID', async () => {
    for (const data of [
      { otro: 'x' },
      { detalle: { a: 1 } },
      { detalle: 'x'.repeat(20_001) },
    ]) {
      await expect(service.test(5, dto('ia', data))).rejects.toMatchObject({ errorCode: 'WORKFLOW_AI_TEST_INVALID' });
    }
    expect(gateway.run).not.toHaveBeenCalled();
  });

  it('sin cupo: skipped_quota con mensaje en español', async () => {
    gateway.run.mockResolvedValue({ status: 'skipped_quota', quota: { state: 'blocked' } });
    expect(await service.test(5, dto('ia', {}))).toEqual({
      status: 'skipped_quota',
      message: 'La IA no se ejecutó: el plan no tiene cupo de IA',
    });
  });

  it('falla del proveedor: failed con mensaje', async () => {
    gateway.run.mockResolvedValue({ status: 'failed', error: 'timeout', code: null, retryable: true });
    expect(await service.test(5, dto('ia', {}))).toEqual({
      status: 'failed',
      message: 'La IA no respondió tras varios intentos',
    });
  });

  it('respuesta fuera de las opciones: invalid_output con los tokens gastados', async () => {
    gateway.run.mockResolvedValue(ok({ tipo: 'sugerencia' }));
    expect(await service.test(5, dto('ia', {}))).toEqual({
      status: 'invalid_output',
      message: 'La respuesta de la IA no fue válida',
      tokens: 30,
    });
  });

  it('una etapa de IA sin datos de ejemplo es WORKFLOW_AI_TEST_INVALID', async () => {
    await expect(service.test(5, dto('ia'))).rejects.toMatchObject({ errorCode: 'WORKFLOW_AI_TEST_INVALID' });
    expect(gateway.run).not.toHaveBeenCalled();
  });

  it('la ruta exige store:workflows:design', () => {
    const handler = WorkflowDefinitionsController.prototype.testAiStep;
    expect(Reflect.getMetadata(PERMISSIONS_KEY, handler)).toEqual(['store:workflows:design']);
  });
});

describe('WorkflowAiStepTestService · «Responder con IA» (QUI-1215 T13)', () => {
  const SEARCH = workflowCapability('vendix.catalog.search_products')!;
  const HANDOFF = workflowCapability('vendix.whatsapp.handoff')!;
  const agent = {
    rules: 'Saluda y ayuda con productos.',
    resources: 'Horario: 8 a 6.',
    replies_cap: 5,
    tools: [
      { capability: SEARCH.key, mode: 'auto' },
      { capability: HANDOFF.key, mode: 'ask' },
      { capability: 'vendix.whatsapp.end_turn', mode: 'off' },
    ],
  };
  const agentDefinition = {
    schema: 'vendix.workflow/v1',
    key: 'wa',
    name: 'WhatsApp',
    fields: [],
    stages: [
      {
        key: 'responder', name: 'Responder con IA', type: 'ai_agent', start: true, agent,
        transitions: [{ on: 'replied', to: 'fin' }],
      },
      { key: 'fin', name: 'Fin', type: 'end', outcome: 'completed' },
    ],
  } as unknown as WorkflowDefinitionV1;
  const NOW = new Date('2026-12-14T15:00:00.000Z');
  const agentDto = (body: Partial<WorkflowAiStepTestDto>) =>
    ({ stage_key: 'responder', ...body }) as WorkflowAiStepTestDto;
  /** The tester holds products:read but not crm_inbox:assign. */
  const asTester = <T>(fn: () => Promise<T>) =>
    RequestContextService.run(
      { store_id: 1, user_id: 7, permissions: [SEARCH.permission], is_super_admin: false, is_owner: false },
      fn,
    );

  beforeEach(() => {
    jest.clearAllMocks();
    jest.useFakeTimers({ now: NOW, doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
    defs.getDraft.mockResolvedValue({ id: 8, key: 'wa', definition: agentDefinition });
    stores.findFirst.mockResolvedValue({ name: 'Tienda Uno' });
  });
  afterEach(() => jest.useRealTimers());

  it('sin run_model no llama a la IA: muestra las instrucciones del motor y las herramientas ofrecidas', async () => {
    const r = await asTester(() => service.test(8, agentDto({ message: 'Hola, ¿tienen arroz?' })));
    expect(gateway.run).not.toHaveBeenCalled();
    expect(r).toEqual({
      status: 'preview',
      kind: 'agent',
      instructions: agentInstructions(agent as never, {
        storeName: 'Tienda Uno',
        customerName: null,
        customerIdentified: false,
        now: agentNowText(NOW, 'America/Bogota'),
      }),
      tools: [{ name: SEARCH.ai.tool_name, label: SEARCH.label, mode: 'auto', kind: 'read' }],
      tools_without_permission: [{ name: HANDOFF.ai.tool_name, label: HANDOFF.label }],
    });
  });

  it('con run_model hace UNA llamada medida y no ejecuta ni envía nada: devuelve las herramientas que llamaría', async () => {
    gateway.run.mockResolvedValue({
      status: 'success',
      content: '',
      json: null,
      model: 'modelo-x',
      tokens: { prompt: 50, completion: 12, total: 62 },
      toolCalls: [
        { id: 'c1', type: 'function', function: { name: SEARCH.ai.tool_name, arguments: '{"query":"arroz"}' } },
        { id: 'c2', type: 'function', function: { name: 'desconocida', arguments: 'no-json' } },
      ],
    });
    const r = await asTester(() =>
      service.test(8, agentDto({ message: 'Hola, ¿tienen arroz?', run_model: true })),
    );
    expect(gateway.run).toHaveBeenCalledTimes(1);
    const call = gateway.run.mock.calls[0][0];
    expect(call).toMatchObject({
      appKey: 'workflow_wa_agent',
      purpose: 'ai_step_test',
      definitionId: 8,
      stageKey: 'responder',
      allowEmpty: true,
      toolChoice: 'auto',
    });
    expect(call.tools.map((t: { function: { name: string } }) => t.function.name)).toEqual([SEARCH.ai.tool_name]);
    expect(call.messages).toEqual([
      { role: 'system', content: expect.stringContaining('Saluda y ayuda con productos.') },
      { role: 'user', content: 'Hola, ¿tienen arroz?' },
    ]);
    expect(r).toMatchObject({
      status: 'success',
      kind: 'agent',
      reply: '',
      model: 'modelo-x',
      tokens: 62,
      tool_calls: [
        { name: SEARCH.ai.tool_name, label: SEARCH.label, mode: 'auto', args: { query: 'arroz' } },
        { name: 'desconocida', label: 'desconocida', mode: null, args: 'no-json' },
      ],
    });
    // Nothing else is touched: only the store name was read.
    expect(stores.findFirst).toHaveBeenCalledTimes(1);
  });

  it('con run_model devuelve el texto que respondería, recortado', async () => {
    gateway.run.mockResolvedValue({
      status: 'success', content: '  Sí, tenemos arroz.  ', json: null, model: 'm', tokens: { prompt: 1, completion: 1, total: 2 },
    });
    const r = await asTester(() => service.test(8, agentDto({ message: 'Hola', run_model: true })));
    expect(r).toMatchObject({ status: 'success', reply: 'Sí, tenemos arroz.', tool_calls: [], tokens: 2 });
  });

  it('sin cupo o con falla devuelve el mensaje y sigue mostrando lo que recibe la IA', async () => {
    gateway.run.mockResolvedValue({ status: 'skipped_quota', quota: { state: 'blocked' } });
    const quota = await asTester(() => service.test(8, agentDto({ message: 'Hola', run_model: true })));
    expect(quota).toMatchObject({
      status: 'skipped_quota',
      kind: 'agent',
      message: 'La IA no se ejecutó: el plan no tiene cupo de IA',
      instructions: expect.stringContaining('Tienda Uno'),
    });
    gateway.run.mockResolvedValue({ status: 'failed', error: 'timeout', code: null, retryable: true });
    const failed = await asTester(() => service.test(8, agentDto({ message: 'Hola', run_model: true })));
    expect(failed).toMatchObject({ status: 'failed', message: 'La IA no respondió tras varios intentos' });
  });

  it('sin mensaje de ejemplo (o en blanco) es WORKFLOW_AI_TEST_INVALID y no llama a la IA', async () => {
    for (const message of [undefined, '   ']) {
      await expect(
        asTester(() => service.test(8, agentDto({ message, run_model: true }))),
      ).rejects.toMatchObject({ errorCode: 'WORKFLOW_AI_TEST_INVALID' });
    }
    expect(gateway.run).not.toHaveBeenCalled();
  });
});
