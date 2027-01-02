import { WorkflowActionInputError, WorkflowNeedsPersonError } from '../actions/workflow-action.types';
import { WorkflowDefinitionV1, workflowCapability } from '@common/workflows/contract';
import { ErrorCodes, VendixHttpException } from '@common/errors';
import {
  buildWorkflowKit,
  seedDefinition,
  seedPeople,
} from '../../../../../testing/workflows/workflow-test-kit';
import {
  capabilityArgsToMap,
  capabilityToolParameters,
  maxToolCalls,
  offeredCapabilityTools,
  offeredInputs,
  toolCallKey,
} from './capability-tools';
import { AI_TOOL_EVENT, RECEIVABLE_METHOD_ERROR, SCOPE_MISSING_ERROR } from './workflow-capability-tools.service';
import { WorkflowNonRetryableError, WorkflowUnconfirmedEffectError } from '../workflow-engine.types';

const EXPENSE = workflowCapability('vendix.expense.create')!;
const TAG = workflowCapability('vendix.customer.add_tag')!;
const TASK = workflowCapability('vendix.crm_task.create')!;

describe('QUI-1225 · capability → AI tool (pure)', () => {
  it('builds the tool parameters from the same inputs the node maps', () => {
    expect(capabilityToolParameters(TAG)).toEqual({
      type: 'object',
      additionalProperties: false,
      properties: {
        customer_id: { description: 'Cliente', type: 'integer', minimum: 1 },
        tag_id: { description: 'Etiqueta', type: 'integer', minimum: 1 },
      },
      required: ['customer_id', 'tag_id'],
    });
    const params = capabilityToolParameters(TASK) as { properties: Record<string, unknown> };
    // An assignee is never offered to the AI.
    expect(Object.keys(params.properties)).toEqual(['title', 'description', 'due_in_days']);
  });

  it('offers only the configured tools that are not off and whose permission the publisher holds', () => {
    const ai = {
      tools: [
        { capability: 'vendix.expense.create', mode: 'auto' as const },
        { capability: 'vendix.customer.add_tag', mode: 'ask' as const },
        { capability: 'vendix.crm_task.create', mode: 'off' as const },
        { capability: 'vendix.http.request', mode: 'auto' as const },
        { capability: 'vendix.nope', mode: 'auto' as const },
      ],
    };
    const offered = offeredCapabilityTools(ai, [
      EXPENSE.permission,
      TASK.permission,
      'store:workflows:manage',
    ]);
    expect(offered.map((o) => [o.capability.key, o.mode, o.definition.function.name])).toEqual([
      ['vendix.expense.create', 'auto', 'expense__create'],
    ]);
    expect(offeredCapabilityTools(ai, [])).toEqual([]);
    expect(offeredCapabilityTools({}, [EXPENSE.permission])).toEqual([]);
  });

  it('caps the tool calls (default 5, at most 20)', () => {
    expect(maxToolCalls({})).toBe(5);
    expect(maxToolCalls({ max_tool_calls: 2 })).toBe(2);
    expect(maxToolCalls({ max_tool_calls: 99 })).toBe(20);
    expect(maxToolCalls({ max_tool_calls: 0 })).toBe(5);
  });

  it('keeps only declared scalar inputs of the arguments and rejects non-JSON', () => {
    expect(
      capabilityArgsToMap(
        TASK,
        JSON.stringify({ title: 'Llamar', due_in_days: 2, assignee: { kind: 'user' }, extra: 'x', description: null }),
      ),
    ).toEqual({ ok: true, map: { title: 'Llamar', due_in_days: 2 } });
    expect(capabilityArgsToMap(TASK, '').ok).toBe(true);
    expect(capabilityArgsToMap(TASK, '{nope').ok).toBe(false);
    expect(capabilityArgsToMap(TASK, '[1]').ok).toBe(false);
  });

  describe('QUI-1547: the order of a chat', () => {
    const ORDER = workflowCapability('vendix.order.create')!;
    const offer = (fixed?: Record<string, string>, conversation = true) =>
      offeredCapabilityTools(
        { tools: [{ capability: ORDER.key, mode: 'auto', ...(fixed && { inputs: fixed }) }] },
        [ORDER.permission],
        { conversation },
      )[0];
    const inputs = (tool: ReturnType<typeof offer>) => offeredInputs(tool.definition);

    it('takes a list of products, and never the price', () => {
      const names = inputs(offer());
      expect(names).toEqual(expect.arrayContaining(['items', 'contact_name', 'delivery_address', 'payment_method']));
      expect(names).not.toEqual(expect.arrayContaining(['product_id']));
      expect(names).not.toContain('unit_price');
      // Out of a chat the tool is the same as before.
      expect(inputs(offer(undefined, false))).not.toContain('items');
      expect(inputs(offer(undefined, false))).toContain('product_id');
    });

    it('drops what was not offered and reads the lines as numbers', () => {
      const read = capabilityArgsToMap(
        ORDER,
        JSON.stringify({ items: [{ product_id: '7', quantity: 2, notes: ' sin sal ', unit_price: 1 }], unit_price: 1, customer_id: 9 }),
        ['items', 'contact_name'],
      );
      expect(read).toEqual({ ok: true, map: { items: [{ product_id: 7, quantity: 2, notes: 'sin sal' }] } });
    });

    it.each([[[]], ['x'], [[{ product_id: 7 }]], [[{ product_id: 7, quantity: 1.5 }]], [[{ product_id: -1, quantity: 1 }]]])(
      'refuses lines it cannot read: %j',
      (items) => {
        expect(capabilityArgsToMap(ORDER, JSON.stringify({ items }), ['items']).ok).toBe(false);
      },
    );
  });

  it('keys a call by stage entry, capability and arguments (order of keys does not matter)', () => {
    const inst = { id: 9, stage_entry_seq: 2 };
    const a = toolCallKey(inst, EXPENSE.key, { amount: 10, expense_date: '2026-12-13' });
    const b = toolCallKey(inst, EXPENSE.key, { expense_date: '2026-12-13', amount: 10 });
    expect(a).toBe(b);
    expect(a).toMatch(/^ai_tool:9:2:[0-9a-f]{24}$/);
    expect(toolCallKey({ id: 9, stage_entry_seq: 3 }, EXPENSE.key, { amount: 10, expense_date: '2026-12-13' })).not.toBe(a);
    expect(toolCallKey(inst, EXPENSE.key, { amount: 11, expense_date: '2026-12-13' })).not.toBe(a);
  });
});

const flow: WorkflowDefinitionV1 = {
  schema: 'vendix.workflow/v1',
  key: 'gasto',
  name: 'Gasto',
  fields: [{ key: 'asunto', type: 'text', label: 'Asunto' }],
  stages: [
    {
      key: 'inicio',
      name: 'Inicio',
      type: 'form',
      start: true,
      assignee: { kind: 'user', user_id: 1 },
      form: { fields: ['asunto'] },
      transitions: [{ to: 'fin', on: 'submit' }],
    },
    { key: 'fin', name: 'Fin', type: 'end', outcome: 'completed' },
  ],
} as WorkflowDefinitionV1;

describe('QUI-1225 · WorkflowCapabilityToolsService (ledger, modes, approval)', () => {
  let kit: ReturnType<typeof buildWorkflowKit>;
  const instance = () => kit.db.table('workflow_instances')[0] as any;
  const toolEvents = () =>
    kit.db.table('workflow_instance_events').filter((e) => String(e.type).startsWith('ai_tool'));
  const args = JSON.stringify({ amount: 50000, expense_date: '2026-12-13', description: 'Taxi' });
  const tool = (mode: 'auto' | 'ask') => offeredCapabilityTools(
    { tools: [{ capability: EXPENSE.key, mode }] },
    [EXPENSE.permission],
  )[0];
  const call = (mode: 'auto' | 'ask', rawArgs = args) =>
    kit.capabilityTools.call({ instance: instance(), stageKey: 'inicio', tool: tool(mode), rawArgs });
  const approver = (permissions: string[] = [EXPENSE.permission]) => ({ userId: 3, permissions });

  beforeEach(async () => {
    kit = buildWorkflowKit();
    seedPeople(kit.db);
    seedDefinition(kit.db, flow);
    kit.as({ user_id: 1, permissions: ['store:workflows:manage'] });
    await kit.engine.start({ definitionKey: 'gasto', idempotencyKey: 'k1' });
    kit.capabilityExecutor.runCapability.mockReset().mockResolvedValue({ record_id: 77 });
  });
  afterEach(() => jest.restoreAllMocks());

  it('auto: runs the capability as the node does and records the call in the history', async () => {
    await expect(call('auto')).resolves.toEqual({ status: 'done', record_id: 77 });
    expect(kit.capabilityExecutor.runCapability).toHaveBeenCalledWith(EXPENSE.key, expect.objectContaining({ id: instance().id }), {
      amount: 50000,
      expense_date: '2026-12-13',
      description: 'Taxi',
    });
    expect(toolEvents().map((e) => e.type)).toEqual([AI_TOOL_EVENT.started, AI_TOOL_EVENT.done]);
    expect(toolEvents()[1]).toMatchObject({
      actor_type: 'system',
      from_stage_key: 'inicio',
      payload: { capability: EXPENSE.key, mode: 'auto', record_id: 77 },
    });
  });

  it('QUI-1215 r1 H2: a read of the chat customer never runs without the customer the server injects', async () => {
    const orders = workflowCapability('vendix.customer.orders_status')!;
    const [readTool] = offeredCapabilityTools({ tools: [{ capability: orders.key, mode: 'auto' }] }, [orders.permission]);
    const raw = JSON.stringify({ customer_id: 999 });
    await expect(
      kit.capabilityTools.call({ instance: instance(), stageKey: 'inicio', tool: readTool, rawArgs: raw }),
    ).resolves.toEqual({ status: 'failed', error: SCOPE_MISSING_ERROR, refused: 'scope_missing' });
    expect(kit.capabilityExecutor.runCapability).not.toHaveBeenCalled();
    // H15: with the injection the server's customer wins over the AI's argument.
    kit.capabilityExecutor.runCapability.mockResolvedValue({ record_id: null });
    await kit.capabilityTools.call({
      instance: instance(),
      stageKey: 'inicio',
      tool: readTool,
      rawArgs: raw,
      inject: { customer_id: 400 },
    });
    expect(kit.capabilityExecutor.runCapability).toHaveBeenCalledWith(
      orders.key,
      expect.anything(),
      expect.objectContaining({ customer_id: 400 }),
    );
  });

  it('QUI-1215 r1 H2: customer-scoped writes of the AI step keep working without an injection (QUI-1225)', async () => {
    const [tagTool] = offeredCapabilityTools({ tools: [{ capability: TAG.key, mode: 'auto' }] }, [TAG.permission]);
    await expect(
      kit.capabilityTools.call({
        instance: instance(),
        stageKey: 'inicio',
        tool: tagTool,
        rawArgs: JSON.stringify({ customer_id: 7, tag_id: 3 }),
      }),
    ).resolves.toMatchObject({ status: 'done' });
    expect(kit.capabilityExecutor.runCapability).toHaveBeenCalledTimes(1);
  });

  it('QUI-1215 r1 H15: fixed inputs of the designer win over the AI arguments', async () => {
    const [fixedTool] = offeredCapabilityTools(
      { tools: [{ capability: EXPENSE.key, mode: 'auto', fixed: { description: 'Fijo' } }] },
      [EXPENSE.permission],
    );
    await kit.capabilityTools.call({ instance: instance(), stageKey: 'inicio', tool: fixedTool, rawArgs: args });
    expect(kit.capabilityExecutor.runCapability).toHaveBeenCalledWith(
      EXPENSE.key,
      expect.anything(),
      expect.objectContaining({ description: 'Fijo', amount: 50000 }),
    );
  });

  it('auto: the same call in a retried run reuses its result instead of repeating the effect', async () => {
    await call('auto');
    await expect(call('auto')).resolves.toEqual({ status: 'done', record_id: 77, repeated: true });
    expect(kit.capabilityExecutor.runCapability).toHaveBeenCalledTimes(1);
  });

  it('auto: a call interrupted after it started is not repeated', async () => {
    kit.capabilityExecutor.runCapability.mockImplementationOnce(() => {
      throw new Error('worker crash');
    });
    // Simulate a crash between the started mark and the failure record.
    const events = (kit.capabilityTools as any).events;
    const original = events.append.bind(events);
    const spy = jest.spyOn(events, 'append').mockImplementation(async (tx: any, input: any) => {
      if (input.type === AI_TOOL_EVENT.failed) throw new Error('crash before recording');
      return original(tx, input);
    });
    await expect(call('auto')).rejects.toThrow('crash before recording');
    spy.mockRestore();
    const second = await call('auto');
    expect(second.status).toBe('failed');
    expect(kit.capabilityExecutor.runCapability).toHaveBeenCalledTimes(1);
  });

  it('auto: if recording the result fails after the effect, a retry never runs it again', async () => {
    const events = (kit.capabilityTools as any).events;
    const original = events.append.bind(events);
    const spy = jest.spyOn(events, 'append').mockImplementation(async (tx: any, input: any) => {
      if (input.type === AI_TOOL_EVENT.done) {
        throw new VendixHttpException(ErrorCodes.WORKFLOW_STALE);
      }
      return original(tx, input);
    });
    await expect(call('auto')).rejects.toBeInstanceOf(VendixHttpException);
    spy.mockRestore();
    expect(toolEvents().map((e) => e.type)).toEqual([AI_TOOL_EVENT.started]);
    await expect(call('auto')).resolves.toMatchObject({ status: 'failed' });
    expect(kit.capabilityExecutor.runCapability).toHaveBeenCalledTimes(1);
  });

  it('auto: a failed effect is recorded, reported to the AI and may be tried again', async () => {
    kit.capabilityExecutor.runCapability.mockRejectedValueOnce(
      new WorkflowNonRetryableError('El publicador del flujo ya no tiene el permiso store:expenses:create necesario para crear gasto.'),
    );
    const first = await call('auto');
    expect(first).toEqual({
      status: 'failed',
      error: 'El publicador del flujo ya no tiene el permiso store:expenses:create necesario para crear gasto.',
    });
    expect(toolEvents().map((e) => e.type)).toEqual([AI_TOOL_EVENT.started, AI_TOOL_EVENT.failed]);
    await expect(call('auto')).resolves.toEqual({ status: 'done', record_id: 77 });
  });

  it('auto: an effect nobody could confirm is not repeated by the AI, also in a later run (release review P1-3)', async () => {
    const error = 'Envía no respondió en 10 segundos: no se pudo confirmar; revisa antes de repetir.';
    kit.capabilityExecutor.runCapability.mockRejectedValueOnce(new WorkflowUnconfirmedEffectError(error));
    await expect(call('auto')).resolves.toEqual({ status: 'failed', error });
    await expect(call('auto')).resolves.toEqual({ status: 'failed', error });
    expect(kit.capabilityExecutor.runCapability).toHaveBeenCalledTimes(1);
    expect(toolEvents().map((e) => e.type)).toEqual([AI_TOOL_EVENT.started, AI_TOOL_EVENT.failed]);
  });

  it('ask: after an unconfirmed effect only a person may run it again', async () => {
    await call('ask');
    const [{ call_key }] = await kit.capabilityTools.listPending(instance().id);
    kit.capabilityExecutor.runCapability.mockRejectedValueOnce(
      new WorkflowUnconfirmedEffectError('no se pudo confirmar; revisa antes de repetir.'),
    );
    await expect(kit.capabilityTools.confirmPending(instance().id, call_key, approver())).resolves.toMatchObject({
      status: 'failed',
      error: expect.stringContaining('revisa antes de repetir'),
    });
    await expect(call('ask')).resolves.toMatchObject({ status: 'pending_approval' });
    expect(kit.capabilityExecutor.runCapability).toHaveBeenCalledTimes(1);
    await expect(kit.capabilityTools.confirmPending(instance().id, call_key, approver())).resolves.toMatchObject({
      status: 'done',
    });
  });

  it('«Cobrar cartera» without a clear method is asked back: not run and not left for approval', async () => {
    const cap = workflowCapability('vendix.receivable.register_payment')!;
    const collect = (mode: 'auto' | 'ask', payment_method?: string) =>
      kit.capabilityTools.call({
        instance: instance(),
        stageKey: 'inicio',
        tool: offeredCapabilityTools({ tools: [{ capability: cap.key, mode }] }, [cap.permission])[0],
        rawArgs: JSON.stringify({ receivable_id: 31, amount: 50000, payment_method }),
      });
    for (const mode of ['auto', 'ask'] as const) {
      await expect(collect(mode)).resolves.toEqual({
        status: 'failed',
        error: RECEIVABLE_METHOD_ERROR,
        refused: 'invalid_args',
      });
    }
    expect(kit.capabilityExecutor.runCapability).not.toHaveBeenCalled();
    expect(toolEvents()).toHaveLength(0);
    await expect(collect('auto', 'transferencia')).resolves.toMatchObject({ status: 'done' });
  });

  it('auto: arguments that are not JSON never reach the capability', async () => {
    await expect(call('auto', '{oops')).resolves.toMatchObject({ status: 'failed' });
    expect(kit.capabilityExecutor.runCapability).not.toHaveBeenCalled();
  });

  it('ask: leaves the call pending (once), tells the owners and does not run it', async () => {
    const first = await call('ask');
    expect(first.status).toBe('pending_approval');
    await call('ask');
    expect(kit.capabilityExecutor.runCapability).not.toHaveBeenCalled();
    expect(toolEvents().map((e) => e.type)).toEqual([AI_TOOL_EVENT.pending]);
    expect(toolEvents()[0].payload).toMatchObject({
      capability: EXPENSE.key,
      mode: 'ask',
      args: { amount: 50000, expense_date: '2026-12-13', description: 'Taxi' },
    });
    const notices = kit.db.table('workflow_outbox').filter((o) => o.kind === 'notify');
    expect(notices.at(-1)?.payload.message).toContain(`pide permiso para "${EXPENSE.label}"`);
    const pending = await kit.capabilityTools.listPending(instance().id);
    expect(pending).toEqual([
      expect.objectContaining({
        call_key: (first as { call_key: string }).call_key,
        capability: EXPENSE.key,
        label: EXPENSE.label,
        permission: EXPENSE.permission,
        stage_key: 'inicio',
      }),
    ]);
  });

  it('ask → confirm: a person with the permission approves and it runs once, as the publisher', async () => {
    const pending = (await call('ask')) as { call_key: string };
    await expect(
      kit.capabilityTools.confirmPending(instance().id, pending.call_key, approver()),
    ).resolves.toEqual({ status: 'done', record_id: 77 });
    expect(kit.capabilityExecutor.runCapability).toHaveBeenCalledTimes(1);
    const done = toolEvents().find((e) => e.type === AI_TOOL_EVENT.done)!;
    expect(done).toMatchObject({ actor_type: 'user', actor_id: 3, payload: { mode: 'ask', record_id: 77 } });
    await expect(
      kit.capabilityTools.confirmPending(instance().id, pending.call_key, approver()),
    ).rejects.toMatchObject({ errorCode: ErrorCodes.WORKFLOW_TASK_CLOSED.code });
    expect(await kit.capabilityTools.listPending(instance().id)).toEqual([]);
    // The AI asking again in a retried run gets the result, not a new request.
    await expect(call('ask')).resolves.toMatchObject({ status: 'done', record_id: 77 });
  });

  it('approving a charge returns its ticket to that screen only: not to an automatic run nor to the history', async () => {
    kit.capabilityExecutor.runCapability.mockResolvedValue({ record_id: 77, ticket_cobro: { order_id: 40 } } as never);
    const pending = (await call('ask')) as { call_key: string };
    await expect(
      kit.capabilityTools.confirmPending(instance().id, pending.call_key, approver()),
    ).resolves.toEqual({ status: 'done', record_id: 77, ticket_cobro: { order_id: 40 } });
    expect(JSON.stringify(toolEvents())).not.toContain('ticket_cobro');
    await expect(call('ask')).resolves.not.toHaveProperty('ticket_cobro');
  });

  it('auto: a charge nobody approved carries no ticket', async () => {
    kit.capabilityExecutor.runCapability.mockResolvedValue({ record_id: 77, ticket_cobro: { order_id: 40 } } as never);
    await expect(call('auto')).resolves.toEqual({ status: 'done', record_id: 77 });
  });

  it('review r1 H4 · ask: an approved read asked again is looked up again, never a pending nobody can approve', async () => {
    const READ = workflowCapability('vendix.product.find')!;
    const readTool = offeredCapabilityTools(
      { tools: [{ capability: READ.key, mode: 'ask' }] },
      [READ.permission],
    )[0];
    const ask = () =>
      kit.capabilityTools.call({
        instance: instance(),
        stageKey: 'inicio',
        tool: readTool,
        rawArgs: JSON.stringify({ search: 'cafe' }),
      });
    kit.capabilityExecutor.runCapability.mockResolvedValue({ record_id: null, data: { count: 1 } } as never);
    const pending = (await ask()) as { status: string; call_key: string };
    expect(pending.status).toBe('pending_approval');
    expect(kit.capabilityExecutor.runCapability).not.toHaveBeenCalled();
    await kit.capabilityTools.confirmPending(instance().id, pending.call_key, approver([READ.permission]));
    await expect(ask()).resolves.toEqual({ status: 'done', record_id: null, data: { count: 1 } });
    expect(kit.capabilityExecutor.runCapability).toHaveBeenCalledTimes(2);
    expect(await kit.capabilityTools.listPending(instance().id)).toEqual([]);
  });

  it('QUI-1215 (review r1 H6): asking, approving and rejecting tell the WhatsApp inbox, once per change', async () => {
    const signal = { changed: jest.fn().mockResolvedValue(undefined) };
    (kit.capabilityTools as any).pendingSignal = signal;
    const first = (await call('ask')) as { call_key: string };
    await call('ask');
    expect(signal.changed).toHaveBeenCalledTimes(1);
    expect(signal.changed).toHaveBeenLastCalledWith(instance().store_id, instance().id);
    await kit.capabilityTools.confirmPending(instance().id, first.call_key, approver());
    expect(signal.changed).toHaveBeenCalledTimes(2);

    const other = (await call('ask', JSON.stringify({ amount: 1, expense_date: '2026-12-13', description: 'Otro' }))) as {
      call_key: string;
    };
    expect(signal.changed).toHaveBeenCalledTimes(3);
    await kit.capabilityTools.rejectPending(instance().id, other.call_key, approver(), 'No');
    expect(signal.changed).toHaveBeenCalledTimes(4);
    // An auto call never waits for a person: no signal.
    await call('auto', JSON.stringify({ amount: 2, expense_date: '2026-12-13', description: 'Auto' }));
    expect(signal.changed).toHaveBeenCalledTimes(4);
  });

  it('QUI-1547: wrong data may be corrected by the AI; what needs a person may not', async () => {
    const fail = (cause: Error) =>
      kit.capabilityExecutor.runCapability.mockRejectedValueOnce(Object.assign(new WorkflowNonRetryableError(cause.message), { cause }));
    fail(new WorkflowActionInputError('Falta elegir la variante.'));
    await expect(call('auto')).resolves.toMatchObject({ status: 'failed', fixable: true });
    fail(new WorkflowNeedsPersonError('Se vende por peso.'));
    await expect(call('auto')).resolves.toEqual({ status: 'failed', error: 'Se vende por peso.' });
  });

  it('QUI-1547: a template a person approves counts as a reply of the AI, once', async () => {
    const counted = jest.spyOn(kit.capabilityTools as any, 'countReply').mockResolvedValue(undefined);
    const TEMPLATE = workflowCapability('vendix.whatsapp.reply_template')!;
    const asked = (await kit.capabilityTools.call({
      instance: instance(),
      stageKey: 'inicio',
      tool: offeredCapabilityTools({ tools: [{ capability: TEMPLATE.key, mode: 'ask' }] }, [TEMPLATE.permission])[0],
      rawArgs: JSON.stringify({ template: 'saludo', language: 'es' }),
    })) as { call_key: string };
    expect(counted).not.toHaveBeenCalled();
    await kit.capabilityTools.confirmPending(instance().id, asked.call_key, approver([TEMPLATE.permission]));
    expect(counted).toHaveBeenCalledTimes(1);
    // Any other approval is not a reply.
    const other = (await call('ask')) as { call_key: string };
    await kit.capabilityTools.confirmPending(instance().id, other.call_key, approver());
    expect(counted).toHaveBeenCalledTimes(1);
  });

  it('ask → confirm needs the capability permission (the owner holds all)', async () => {
    const pending = (await call('ask')) as { call_key: string };
    const denied = kit.capabilityTools.confirmPending(instance().id, pending.call_key, approver([]));
    await expect(denied).rejects.toBeInstanceOf(VendixHttpException);
    await expect(denied).rejects.toMatchObject({ errorCode: ErrorCodes.WORKFLOW_TASK_FORBIDDEN.code });
    expect(kit.capabilityExecutor.runCapability).not.toHaveBeenCalled();
    await expect(
      kit.capabilityTools.confirmPending(instance().id, pending.call_key, { userId: 1, permissions: [], isOwner: true }),
    ).resolves.toMatchObject({ status: 'done' });
  });

  it('ask → reject: the call never runs and the AI learns it was rejected', async () => {
    const pending = (await call('ask')) as { call_key: string };
    await expect(
      kit.capabilityTools.rejectPending(instance().id, pending.call_key, approver(), 'No aplica'),
    ).resolves.toEqual({ status: 'rejected', call_key: pending.call_key });
    expect(toolEvents().find((e) => e.type === AI_TOOL_EVENT.rejected)?.payload).toMatchObject({ reason: 'No aplica' });
    await expect(call('ask')).resolves.toMatchObject({ status: 'rejected' });
    await expect(
      kit.capabilityTools.confirmPending(instance().id, pending.call_key, approver()),
    ).rejects.toMatchObject({ errorCode: ErrorCodes.WORKFLOW_TASK_CLOSED.code });
    expect(kit.capabilityExecutor.runCapability).not.toHaveBeenCalled();
  });

  it('a cancelled request cannot get its pending call approved', async () => {
    const pending = (await call('ask')) as { call_key: string };
    instance().status = 'cancelled';
    await expect(
      kit.capabilityTools.confirmPending(instance().id, pending.call_key, approver()),
    ).rejects.toMatchObject({ errorCode: ErrorCodes.WORKFLOW_INSTANCE_CLOSED.code });
    expect(kit.capabilityExecutor.runCapability).not.toHaveBeenCalled();
  });

  it('a call already running cannot be rejected', async () => {
    const pending = (await call('ask')) as { call_key: string };
    kit.capabilityExecutor.runCapability.mockImplementationOnce(async () => {
      await expect(
        kit.capabilityTools.rejectPending(instance().id, pending.call_key, approver()),
      ).rejects.toMatchObject({ errorCode: ErrorCodes.WORKFLOW_TASK_CLOSED.code });
      return { record_id: 5 };
    });
    await expect(
      kit.capabilityTools.confirmPending(instance().id, pending.call_key, approver()),
    ).resolves.toEqual({ status: 'done', record_id: 5 });
    expect(toolEvents().some((e) => e.type === AI_TOOL_EVENT.rejected)).toBe(false);
  });

  it('H4 · a rejection that read the call before an approval ran it never overwrites the approval', async () => {
    const pending = (await call('ask')) as { call_key: string };
    const svc = kit.capabilityTools as any;
    const open = svc.openPending.bind(svc);
    jest.spyOn(svc, 'openPending').mockImplementationOnce(async (...a: unknown[]) => {
      const stale = await open(...a);
      // The approval wins the race after the rejection already read the ledger.
      await kit.capabilityTools.confirmPending(instance().id, pending.call_key, approver());
      return stale;
    });
    await expect(
      kit.capabilityTools.rejectPending(instance().id, pending.call_key, approver()),
    ).rejects.toMatchObject({ errorCode: ErrorCodes.WORKFLOW_TASK_CLOSED.code });
    expect(kit.capabilityExecutor.runCapability).toHaveBeenCalledTimes(1);
    expect(toolEvents().some((e) => e.type === AI_TOOL_EVENT.rejected)).toBe(false);
  });

  it('H4 · an approval that read the call before a rejection was written does not run it', async () => {
    const pending = (await call('ask')) as { call_key: string };
    const svc = kit.capabilityTools as any;
    const open = svc.openPending.bind(svc);
    jest.spyOn(svc, 'openPending').mockImplementationOnce(async (...a: unknown[]) => {
      const stale = await open(...a);
      await kit.capabilityTools.rejectPending(instance().id, pending.call_key, approver(), 'No');
      return stale;
    });
    await expect(
      kit.capabilityTools.confirmPending(instance().id, pending.call_key, approver()),
    ).resolves.toEqual({ status: 'rejected', call_key: pending.call_key });
    expect(kit.capabilityExecutor.runCapability).not.toHaveBeenCalled();
    expect(toolEvents().map((e) => e.type)).toEqual([AI_TOOL_EVENT.pending, AI_TOOL_EVENT.rejected]);
  });

  it('H4 · two approvals of a replay-safe call run it once', async () => {
    const replaySafe = offeredCapabilityTools(
      { tools: [{ capability: TAG.key, mode: 'ask' }] },
      [TAG.permission],
    )[0];
    expect(TAG.idempotency).toBe('replay_safe');
    const pending = (await kit.capabilityTools.call({
      instance: instance(),
      stageKey: 'inicio',
      tool: replaySafe,
      rawArgs: JSON.stringify({ customer_id: 1, tag_id: 2 }),
    })) as { call_key: string };
    const taskApprover = { userId: 3, permissions: [TAG.permission] };
    kit.capabilityExecutor.runCapability.mockImplementationOnce(async () => {
      await expect(
        kit.capabilityTools.confirmPending(instance().id, pending.call_key, taskApprover),
      ).resolves.toMatchObject({ status: 'failed' });
      return { record_id: 8 };
    });
    await expect(
      kit.capabilityTools.confirmPending(instance().id, pending.call_key, taskApprover),
    ).resolves.toEqual({ status: 'done', record_id: 8 });
    expect(kit.capabilityExecutor.runCapability).toHaveBeenCalledTimes(1);
  });

  it('lists who may decide each pending call (capability permission or owner)', async () => {
    await call('ask');
    const id = instance().id;
    expect((await kit.capabilityTools.listPending(id, approver()))[0].can_decide).toBe(true);
    expect((await kit.capabilityTools.listPending(id, approver([])))[0].can_decide).toBe(false);
    expect((await kit.capabilityTools.listPending(id, { userId: 1, permissions: [], isOwner: true }))[0].can_decide).toBe(true);
    expect((await kit.capabilityTools.listPending(id))[0].can_decide).toBe(false);
  });

  it('an unknown or foreign call key is not found', async () => {
    await expect(
      kit.capabilityTools.confirmPending(instance().id, 'ai_tool:999:1:abc', approver()),
    ).rejects.toMatchObject({ errorCode: ErrorCodes.WORKFLOW_TASK_NOT_FOUND.code });
    await expect(
      kit.capabilityTools.confirmPending(instance().id, `ai_tool:${instance().id}:1:abc`, approver()),
    ).rejects.toMatchObject({ errorCode: ErrorCodes.WORKFLOW_TASK_NOT_FOUND.code });
  });
});
