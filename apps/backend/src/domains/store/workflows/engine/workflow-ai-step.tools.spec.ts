import {
  WORKFLOW_SCHEMA_V1,
  WorkflowDefinitionV1,
  WorkflowStageDef,
  workflowCapability,
} from '@common/workflows/contract';
import {
  buildWorkflowKit,
  seedDefinition,
  seedPeople,
} from '../../../../testing/workflows/workflow-test-kit';
import { AI_TOOLS_NOTE, AI_TOOLS_RESUME_NOTE, AiStepRow } from './workflow-ai-step.service';

const EXPENSE = workflowCapability('vendix.expense.create')!;
const TAG = workflowCapability('vendix.customer.add_tag')!;
const FIND_PRODUCT = workflowCapability('vendix.product.find')!;
const SELL = workflowCapability('vendix.order.create')!;

const aiStage = (ai: Record<string, unknown>): WorkflowStageDef =>
  ({
    key: 'ia',
    name: 'Vendedor',
    type: 'ai',
    ai: {
      task: 'draft',
      instructions: 'Registra el gasto que pide el cliente y responde.',
      inputs: ['asunto'],
      outputs: ['respuesta'],
      ...ai,
    },
    transitions: [{ to: 'fin', on: 'auto' }],
  }) as WorkflowStageDef;

const flow = (stage: WorkflowStageDef): WorkflowDefinitionV1 => ({
  schema: WORKFLOW_SCHEMA_V1,
  key: 'vendedor',
  name: 'Vendedor',
  fields: [
    { key: 'asunto', type: 'text', label: 'Asunto' },
    { key: 'respuesta', type: 'textarea', label: 'Respuesta' },
  ],
  stages: [
    {
      key: 'inicio',
      name: 'Inicio',
      type: 'form',
      start: true,
      assignee: { kind: 'user', user_id: 1 },
      form: { fields: ['asunto'] },
      transitions: [{ to: 'ia', on: 'submit' }],
    },
    stage,
    { key: 'fin', name: 'Fin', type: 'end', outcome: 'completed' },
  ],
});

const tokens = { prompt: 10, completion: 5, total: 15 };
const toolRequest = (...calls: Array<[string, string, Record<string, unknown>]>) => ({
  status: 'success' as const,
  content: '',
  json: null,
  model: 'modelo-x',
  tokens,
  toolCalls: calls.map(([id, name, args]) => ({
    id,
    type: 'function' as const,
    function: { name, arguments: JSON.stringify(args) },
  })),
});
const finalAnswer = {
  status: 'success' as const,
  content: '{}',
  json: { values: { respuesta: 'Listo, registré el gasto.' }, confidence: 0.8, reason: 'ok' },
  model: 'modelo-x',
  tokens,
};
const EXPENSE_ARGS = { amount: 50000, expense_date: '2026-12-13', description: 'Taxi' };

describe('Paso de IA con herramientas del catálogo (QUI-1225)', () => {
  let kit: ReturnType<typeof buildWorkflowKit>;
  const instance = (id: number) => kit.db.table('workflow_instances').find((i) => i.id === id)!;
  const events = (id: number) => kit.db.table('workflow_instance_events').filter((e) => e.instance_id === id);
  const outbox = (kind: string) => kit.db.table('workflow_outbox').filter((r) => r.kind === kind);
  const aiRow = (): AiStepRow => {
    const r = outbox('ai_step')[0];
    return { id: r.id, store_id: r.store_id, instance_id: r.instance_id, payload: r.payload };
  };
  const gatewayInput = (n: number) => kit.aiGateway.run.mock.calls[n][0];

  async function toAiStage(def: WorkflowDefinitionV1) {
    seedDefinition(kit.db, def);
    kit.as({ user_id: 1 });
    const started = await kit.engine.start({ definitionKey: def.key });
    const task = kit.db
      .table('workflow_tasks')
      .find((t) => t.instance_id === started.instance.id && t.status === 'open')!;
    await kit.engine.completeTask({
      taskId: task.id,
      outcome: 'submit',
      values: { asunto: 'Registra un taxi de 50.000 de hoy' },
      expectedRowVersion: started.instance.row_version,
    });
    return started.instance.id as number;
  }

  beforeEach(() => {
    kit = buildWorkflowKit();
    seedPeople(kit.db);
    kit.capabilityExecutor.resolvePublisher.mockResolvedValue({
      actingUserId: 1,
      permissions: [EXPENSE.permission, TAG.permission],
    });
    kit.capabilityExecutor.runCapability.mockReset().mockResolvedValue({ record_id: 321 });
  });
  afterEach(() => jest.restoreAllMocks());

  it('«la usa sola»: the AI writes directly (no approval), sees the result and answers', async () => {
    const id = await toAiStage(flow(aiStage({ tools: [{ capability: EXPENSE.key, mode: 'auto' }] })));
    kit.aiGateway.run
      .mockResolvedValueOnce(toolRequest(['c1', 'expense__create', EXPENSE_ARGS]))
      .mockResolvedValueOnce(finalAnswer);
    await kit.aiStep.execute(aiRow());

    expect(gatewayInput(0)).toMatchObject({ toolChoice: 'auto' });
    expect(gatewayInput(0).tools.map((t: any) => t.function.name)).toEqual(['expense__create']);
    expect(gatewayInput(0).messages.at(-1)).toEqual({ role: 'user', content: AI_TOOLS_NOTE });
    expect(kit.capabilityExecutor.runCapability).toHaveBeenCalledWith(
      EXPENSE.key,
      expect.objectContaining({ id }),
      EXPENSE_ARGS,
    );
    const second = gatewayInput(1).messages;
    expect(second.at(-2)).toMatchObject({ role: 'assistant', tool_calls: [expect.objectContaining({ id: 'c1' })] });
    expect(second.at(-1)).toEqual({
      role: 'tool',
      tool_call_id: 'c1',
      content: JSON.stringify({ status: 'done', record_id: 321 }),
    });
    expect(instance(id).data).toMatchObject({ respuesta: 'Listo, registré el gasto.' });
    const types = events(id).map((e) => e.type);
    expect(types).toEqual(expect.arrayContaining(['ai_tool_call_started', 'ai_tool_called', 'ai_step_completed']));
    expect(events(id).find((e) => e.type === 'ai_step_completed')?.payload).toMatchObject({
      tool_calls: 1,
      tokens: 30,
    });
  });

  it('agente vendedor: searches products (reads the rows), then sells on its own without approval', async () => {
    kit.capabilityExecutor.resolvePublisher.mockResolvedValue({
      actingUserId: 1,
      permissions: [FIND_PRODUCT.permission, SELL.permission],
    });
    const rows = { count: 1, items: [{ id: 7, name: 'Café 500 g', price: 18000 }] };
    kit.capabilityExecutor.runCapability
      .mockReset()
      .mockResolvedValueOnce({ record_id: 7, data: rows })
      .mockResolvedValueOnce({ record_id: 7, data: rows })
      .mockResolvedValueOnce({ record_id: 900 });
    const id = await toAiStage(
      flow(
        aiStage({
          tools: [
            { capability: FIND_PRODUCT.key, mode: 'auto' },
            { capability: SELL.key, mode: 'auto' },
          ],
        }),
      ),
    );
    kit.aiGateway.run
      .mockResolvedValueOnce(toolRequest(['c1', 'product__find', { search: 'cafe' }]))
      .mockResolvedValueOnce(toolRequest(['c2', 'product__find', { search: 'cafe' }]))
      .mockResolvedValueOnce(toolRequest(['c3', 'order__create', { product_id: 7, quantity: 2 }]))
      .mockResolvedValueOnce(finalAnswer);
    await kit.aiStep.execute(aiRow());

    expect(JSON.parse(gatewayInput(1).messages.at(-1).content)).toEqual({
      status: 'done',
      record_id: 7,
      data: rows,
    });
    // A read is looked up again (its rows are never stored), never answered without data.
    expect(JSON.parse(gatewayInput(2).messages.at(-1).content)).toMatchObject({ data: rows });
    expect(JSON.parse(gatewayInput(3).messages.at(-1).content)).toEqual({ status: 'done', record_id: 900 });
    expect(kit.capabilityExecutor.runCapability).toHaveBeenCalledTimes(3);
    expect(kit.capabilityExecutor.runCapability).toHaveBeenLastCalledWith(
      SELL.key,
      expect.objectContaining({ id }),
      { product_id: 7, quantity: 2 },
    );
    expect(events(id).map((e) => e.type)).not.toContain('ai_tool_call_pending');
  });

  it('«pide permiso»: the call stays pending, nothing runs and the AI is told', async () => {
    const id = await toAiStage(flow(aiStage({ tools: [{ capability: EXPENSE.key, mode: 'ask' }] })));
    kit.aiGateway.run
      .mockResolvedValueOnce(toolRequest(['c1', 'expense__create', EXPENSE_ARGS]))
      .mockResolvedValueOnce(finalAnswer);
    await kit.aiStep.execute(aiRow());

    expect(kit.capabilityExecutor.runCapability).not.toHaveBeenCalled();
    expect(JSON.parse(gatewayInput(1).messages.at(-1).content)).toMatchObject({ status: 'pending_approval' });
    expect(events(id).map((e) => e.type)).toContain('ai_tool_call_pending');
    expect((await kit.capabilityTools.listPending(id)).map((p) => p.capability)).toEqual([EXPENSE.key]);
  });

  it('«no la usa» and tools the publisher cannot use are never offered', async () => {
    kit.capabilityExecutor.resolvePublisher.mockResolvedValue({ actingUserId: 1, permissions: [TAG.permission] });
    await toAiStage(
      flow(
        aiStage({
          tools: [
            { capability: EXPENSE.key, mode: 'auto' },
            { capability: TAG.key, mode: 'off' },
          ],
        }),
      ),
    );
    kit.aiGateway.run.mockResolvedValueOnce(finalAnswer);
    await kit.aiStep.execute(aiRow());
    expect(gatewayInput(0).tools).toBeUndefined();
    expect(gatewayInput(0).messages.some((m: any) => m.content === AI_TOOLS_NOTE)).toBe(false);
  });

  it('a tool name that was not offered is answered with an error, never run', async () => {
    await toAiStage(flow(aiStage({ tools: [{ capability: EXPENSE.key, mode: 'auto' }] })));
    kit.aiGateway.run
      .mockResolvedValueOnce(toolRequest(['c1', 'customer__add_tag', { customer_id: 1, tag_id: 2 }]))
      .mockResolvedValueOnce(finalAnswer);
    await kit.aiStep.execute(aiRow());
    expect(kit.capabilityExecutor.runCapability).not.toHaveBeenCalled();
    expect(JSON.parse(gatewayInput(1).messages.at(-1).content)).toMatchObject({ status: 'error' });
  });

  it('H1 r2 · a model that keeps asking for a tool that was not offered stops at the cap', async () => {
    const id = await toAiStage(
      flow(aiStage({ tools: [{ capability: EXPENSE.key, mode: 'auto' }], max_tool_calls: 3 })),
    );
    // It insists forever: without a limit the step would loop on paid calls.
    kit.aiGateway.run.mockImplementation(async (input: any) =>
      input.toolChoice === 'none' ? finalAnswer : toolRequest(['cx', 'search_products', { q: 'camisa' }]),
    );
    await kit.aiStep.execute(aiRow());

    expect(kit.aiGateway.run).toHaveBeenCalledTimes(4);
    expect(gatewayInput(3).toolChoice).toBe('none');
    expect(kit.capabilityExecutor.runCapability).not.toHaveBeenCalled();
    expect(instance(id).data).toMatchObject({ respuesta: 'Listo, registré el gasto.' });
    expect(events(id).find((e) => e.type === 'ai_step_completed')?.payload).toMatchObject({ tool_calls: 3 });
  });

  it('H2 r2 · calls that never ran are in the history with their reason', async () => {
    const id = await toAiStage(
      flow(aiStage({ tools: [{ capability: EXPENSE.key, mode: 'auto' }], max_tool_calls: 2 })),
    );
    kit.aiGateway.run
      .mockResolvedValueOnce({
        ...toolRequest(['c0', 'search_products', { q: 'camisa' }]),
        toolCalls: [
          { id: 'c0', type: 'function' as const, function: { name: 'search_products', arguments: '{}' } },
          { id: 'c1', type: 'function' as const, function: { name: 'expense__create', arguments: '{no es json' } },
          { id: 'c2', type: 'function' as const, function: { name: 'expense__create', arguments: '{}' } },
        ],
      })
      .mockResolvedValueOnce(finalAnswer);
    await kit.aiStep.execute(aiRow());

    expect(kit.capabilityExecutor.runCapability).not.toHaveBeenCalled();
    const refused = events(id).filter((e) => e.type === 'ai_tool_call_failed');
    expect(refused.map((e) => e.payload)).toEqual([
      expect.objectContaining({ reason: 'not_offered', tool_name: 'search_products', capability: null }),
      expect.objectContaining({ reason: 'invalid_args', tool_name: 'expense__create', capability: EXPENSE.key }),
      expect.objectContaining({ reason: 'cap_reached', tool_name: 'expense__create', capability: EXPENSE.key }),
    ]);
    // Outside the call ledger (`ai_tool:<instance>:`): never replayed as a
    // prior call nor listed for approval.
    for (const e of refused) expect(e.idempotency_key).toMatch(new RegExp(`^s:ai_tool_refused:${id}:`));
    expect(refused.every((e) => !('call_key' in (e.payload as object)))).toBe(true);
    expect(await kit.capabilityTools.listPending(id)).toEqual([]);
  });

  it('stops at the configured cap and forces the final answer', async () => {
    const id = await toAiStage(
      flow(aiStage({ tools: [{ capability: EXPENSE.key, mode: 'auto' }], max_tool_calls: 1 })),
    );
    kit.aiGateway.run
      .mockResolvedValueOnce(
        toolRequest(
          ['c1', 'expense__create', EXPENSE_ARGS],
          ['c2', 'expense__create', { ...EXPENSE_ARGS, amount: 1 }],
        ),
      )
      .mockResolvedValueOnce(finalAnswer);
    await kit.aiStep.execute(aiRow());

    expect(kit.capabilityExecutor.runCapability).toHaveBeenCalledTimes(1);
    const messages = gatewayInput(1).messages;
    expect(JSON.parse(messages.at(-1).content).message).toContain('tope de llamadas');
    expect(gatewayInput(1).toolChoice).toBe('none');
    expect(kit.aiGateway.run).toHaveBeenCalledTimes(2);
    expect(instance(id).data).toMatchObject({ respuesta: 'Listo, registré el gasto.' });
  });

  it('a retried run after a provider failure does not repeat the effect', async () => {
    await toAiStage(flow(aiStage({ tools: [{ capability: EXPENSE.key, mode: 'auto' }] })));
    kit.aiGateway.run
      .mockResolvedValueOnce(toolRequest(['c1', 'expense__create', EXPENSE_ARGS]))
      .mockResolvedValueOnce({ status: 'failed', error: 'timeout', code: null, retryable: true })
      .mockResolvedValueOnce(toolRequest(['c9', 'expense__create', EXPENSE_ARGS]))
      .mockResolvedValueOnce(finalAnswer);
    const row = aiRow();
    await expect(kit.aiStep.execute(row)).rejects.toThrow('timeout');
    await kit.aiStep.execute(row);
    expect(kit.capabilityExecutor.runCapability).toHaveBeenCalledTimes(1);
    expect(JSON.parse(gatewayInput(3).messages.at(-1).content)).toEqual({ status: 'done', record_id: 321 });
  });

  it('H1 · a retried run replays the earlier calls, so a model that would change the arguments does not repeat the effect', async () => {
    const id = await toAiStage(flow(aiStage({ tools: [{ capability: EXPENSE.key, mode: 'auto' }] })));
    let attempt = 0;
    kit.aiGateway.run.mockImplementation(async (input: any) => {
      attempt += 1;
      if (attempt === 2) return { status: 'failed', error: 'timeout', code: null, retryable: true };
      const knowsItIsDone = input.messages.some((m: any) => m.role === 'tool');
      if (knowsItIsDone) return finalAnswer;
      // A non-deterministic model: every fresh start words the expense differently.
      return toolRequest([`c${attempt}`, 'expense__create', { ...EXPENSE_ARGS, description: `Taxi ${attempt}` }]);
    });
    const row = aiRow();
    await expect(kit.aiStep.execute(row)).rejects.toThrow('timeout');
    await kit.aiStep.execute(row);

    expect(kit.capabilityExecutor.runCapability).toHaveBeenCalledTimes(1);
    const resumed = gatewayInput(2).messages;
    expect(resumed.slice(-3)).toEqual([
      {
        role: 'assistant',
        content: '',
        tool_calls: [
          {
            id: 'prior_1',
            type: 'function',
            function: { name: 'expense__create', arguments: JSON.stringify({ ...EXPENSE_ARGS, description: 'Taxi 1' }) },
          },
        ],
      },
      { role: 'tool', tool_call_id: 'prior_1', content: JSON.stringify({ status: 'done', record_id: 321 }) },
      { role: 'user', content: AI_TOOLS_RESUME_NOTE },
    ]);
    expect(instance(id).data).toMatchObject({ respuesta: 'Listo, registré el gasto.' });
    // The replayed call counts against the cap of this stage entry.
    expect(events(id).find((e) => e.type === 'ai_step_completed')?.payload).toMatchObject({ tool_calls: 1 });
  });

  it('H1 · replayed calls count against the cap: at the cap the resumed run must answer', async () => {
    await toAiStage(flow(aiStage({ tools: [{ capability: EXPENSE.key, mode: 'auto' }], max_tool_calls: 1 })));
    kit.aiGateway.run
      .mockResolvedValueOnce(toolRequest(['c1', 'expense__create', EXPENSE_ARGS]))
      .mockResolvedValueOnce({ status: 'failed', error: 'timeout', code: null, retryable: true })
      .mockResolvedValueOnce(finalAnswer);
    const row = aiRow();
    await expect(kit.aiStep.execute(row)).rejects.toThrow('timeout');
    await kit.aiStep.execute(row);
    expect(gatewayInput(2).toolChoice).toBe('none');
    expect(kit.capabilityExecutor.runCapability).toHaveBeenCalledTimes(1);
  });

  it('review r2 H4 · a resumed run does not replay reads (rows are not stored): the model searches again and gets rows', async () => {
    kit.capabilityExecutor.resolvePublisher.mockResolvedValue({
      actingUserId: 1,
      permissions: [FIND_PRODUCT.permission, EXPENSE.permission],
    });
    const rows = { count: 1, items: [{ id: 7, name: 'Café 500 g', price: 18000 }] };
    kit.capabilityExecutor.runCapability
      .mockReset()
      .mockResolvedValueOnce({ record_id: null, data: rows })
      .mockResolvedValueOnce({ record_id: 321 })
      .mockResolvedValueOnce({ record_id: null, data: rows });
    await toAiStage(
      flow(
        aiStage({
          tools: [
            { capability: FIND_PRODUCT.key, mode: 'auto' },
            { capability: EXPENSE.key, mode: 'auto' },
          ],
        }),
      ),
    );
    kit.aiGateway.run
      .mockResolvedValueOnce(toolRequest(['c1', FIND_PRODUCT.ai.tool_name, { search: 'café' }]))
      .mockResolvedValueOnce(toolRequest(['c2', 'expense__create', EXPENSE_ARGS]))
      .mockResolvedValueOnce({ status: 'failed', error: 'timeout', code: null, retryable: true })
      .mockResolvedValueOnce(toolRequest(['c3', FIND_PRODUCT.ai.tool_name, { search: 'café' }]))
      .mockResolvedValueOnce(finalAnswer);
    const row = aiRow();
    await expect(kit.aiStep.execute(row)).rejects.toThrow('timeout');
    await kit.aiStep.execute(row);

    const resumed = gatewayInput(3).messages;
    const replayed = resumed.find((m: any) => m.role === 'assistant' && m.tool_calls?.[0]?.id === 'prior_1');
    // Only the write is replayed; the search is not handed back without rows.
    expect(replayed.tool_calls.map((c: any) => c.function.name)).toEqual(['expense__create']);
    expect(resumed.at(-1)).toEqual({ role: 'user', content: AI_TOOLS_RESUME_NOTE });
    expect(AI_TOOLS_RESUME_NOTE).toContain('vuelve a pedirlas');
    // The search asked again runs and reaches the model with its rows.
    expect(JSON.parse(gatewayInput(4).messages.at(-1).content)).toEqual({ status: 'done', record_id: null, data: rows });
    expect(kit.capabilityExecutor.runCapability).toHaveBeenCalledTimes(3);
  });

  it('H1 · a first run has nothing to replay', async () => {
    await toAiStage(flow(aiStage({ tools: [{ capability: EXPENSE.key, mode: 'auto' }] })));
    kit.aiGateway.run.mockResolvedValueOnce(finalAnswer);
    await kit.aiStep.execute(aiRow());
    expect(gatewayInput(0).messages.some((m: any) => m.content === AI_TOOLS_RESUME_NOTE)).toBe(false);
  });

  it('a step without tools keeps the single call of always', async () => {
    await toAiStage(flow(aiStage({})));
    kit.aiGateway.run.mockResolvedValueOnce(finalAnswer);
    await kit.aiStep.execute(aiRow());
    expect(kit.aiGateway.run).toHaveBeenCalledTimes(1);
    expect(gatewayInput(0).tools).toBeUndefined();
    expect(kit.capabilityExecutor.resolvePublisher).not.toHaveBeenCalled();
  });
});
