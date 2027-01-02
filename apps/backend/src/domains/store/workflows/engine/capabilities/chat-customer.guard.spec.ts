import { ErrorCodes } from '@common/errors';
import {
  WORKFLOW_AI_TOOL_CAPABILITIES,
  WorkflowChatGuard,
  WorkflowDefinitionV1,
  workflowCapability,
} from '@common/workflows/contract';
import {
  buildWorkflowKit,
  seedDefinition,
  seedPeople,
} from '../../../../../testing/workflows/workflow-test-kit';
import { offeredCapabilityTools } from './capability-tools';
import { CHAT_CUSTOMER_ERROR } from './chat-customer.guard';
import { AI_TOOL_EVENT, CHAT_APPROVAL_ERROR } from './workflow-capability-tools.service';

/**
 * Release #1900 · the AI of a WhatsApp chat only acts on the customer of that
 * chat. Two customers of the same store: Ana (the chat) and Beto.
 */

const ANA = 400;
const BETO = 500;
const CHAT = 31;

const TABLES: Partial<Record<WorkflowChatGuard, string>> = {
  booking: 'bookings',
  order: 'orders',
  invoice: 'invoices',
  quotation: 'quotations',
  receivable: 'accounts_receivable',
  opportunity: 'crm_opportunities',
};
const OWN = 7001;
const OTHER = 7002;
const OTHER_STORE = 7003;
const ORPHAN = 7004;
const MISSING = 7999;

const flow = {
  schema: 'vendix.workflow/v1',
  key: 'atencion',
  name: 'Atención',
  fields: [{ key: 'texto', type: 'text', label: 'Texto' }],
  stages: [
    {
      key: 'formulario',
      name: 'Formulario',
      type: 'form',
      start: true,
      assignee: { kind: 'user', user_id: 1 },
      form: { fields: ['texto'] },
      transitions: [{ to: 'responder', on: 'submit' }],
    },
    {
      key: 'responder',
      name: 'Responder con IA',
      type: 'ai_agent',
      agent: { rules: 'Atiende.', replies_cap: 3 },
      transitions: [{ to: 'fin', on: 'replied' }],
    },
    { key: 'fin', name: 'Fin', type: 'end', outcome: 'completed' },
  ],
} as unknown as WorkflowDefinitionV1;

describe('release #1900 · «Responder con IA» only acts on the customer of its chat', () => {
  let kit: ReturnType<typeof buildWorkflowKit>;
  const instance = () => kit.db.table('workflow_instances')[0] as any;
  const events = () =>
    kit.db.table('workflow_instance_events').filter((e) => String(e.type).startsWith('ai_tool'));
  const chat = () => kit.db.table('crm_conversations')[0] as any;
  const ran = () => kit.capabilityExecutor.runCapability;

  const ask = (key: string, args: Record<string, unknown>, mode: 'auto' | 'ask' = 'auto', inject?: number) => {
    const cap = workflowCapability(key)!;
    const [tool] = offeredCapabilityTools({ tools: [{ capability: key, mode }] }, [cap.permission], {
      conversation: true,
    });
    return kit.capabilityTools.call({
      instance: instance(),
      stageKey: 'responder',
      tool,
      rawArgs: JSON.stringify(args),
      chat: { conversationId: CHAT },
      ...(cap.scope_input && { inject: { [cap.scope_input]: inject ?? ANA } }),
    });
  };
  const approve = (callKey: string) =>
    kit.capabilityTools.confirmPending(instance().id, callKey, { userId: 3, permissions: [], isOwner: true });

  // An error, so no screen says «Acción aprobada».
  const approvalRefused = {
    errorCode: ErrorCodes.WORKFLOW_TASK_FORBIDDEN.code,
    message: CHAT_APPROVAL_ERROR,
  };
  const refused = { status: 'failed', error: CHAT_CUSTOMER_ERROR, refused: 'not_chat_customer' };

  beforeEach(async () => {
    kit = buildWorkflowKit();
    seedPeople(kit.db);
    seedDefinition(kit.db, flow);
    kit.as({ user_id: 1, permissions: ['store:workflows:manage'] });
    await kit.engine.start({ definitionKey: 'atencion', idempotencyKey: 'k1' });
    const started = kit.db.table('workflow_instance_events').find((e) => e.type === 'started')!;
    started.payload = { ...(started.payload as object), conversation_id: CHAT };
    kit.db.insert('crm_conversations', {
      id: CHAT,
      store_id: 1,
      customer_id: ANA,
      contact_address: '+573001112233',
      customer: { email: 'Ana@Correo.co', document_number: '1010' },
    });
    for (const table of Object.values(TABLES)) {
      kit.db.insert(table!, { id: OWN, store_id: 1, customer_id: ANA });
      kit.db.insert(table!, { id: OTHER, store_id: 1, customer_id: BETO });
      kit.db.insert(table!, { id: OTHER_STORE, store_id: 2, customer_id: ANA });
      kit.db.insert(table!, { id: ORPHAN, store_id: 1, customer_id: null });
    }
    ran().mockReset().mockResolvedValue({ record_id: 77 });
  });
  afterEach(() => jest.restoreAllMocks());

  const recordInputs = WORKFLOW_AI_TOOL_CAPABILITIES.filter((c) => c.ai.conversation).flatMap((c) =>
    Object.entries(c.ai.chat_guards)
      .filter(([, guard]) => TABLES[guard])
      .map(([input]) => [c.key, input] as const),
  );

  it('covers the actions of the report', () => {
    expect(recordInputs.map(([key]) => key)).toEqual(
      expect.arrayContaining([
        'vendix.booking.cancel',
        'vendix.booking.reschedule',
        'vendix.booking.confirm',
        'vendix.order.change_status',
        'vendix.order.register_payment',
        'vendix.order.apply_coupon',
        'vendix.invoice.create_from_order',
        'vendix.invoice.emit_order',
        'vendix.credit_note.create',
        'vendix.quotation.convert_to_order',
        'vendix.receivable.register_payment',
        'vendix.crm_opportunity.move',
        'vendix.payment_link.create',
      ]),
    );
  });

  // «Cobrar cartera» never reaches the record without a clear payment method.
  const ownArgs = (key: string, input: string) => ({
    [input]: OWN,
    ...(key === 'vendix.receivable.register_payment' && { payment_method: 'efectivo' }),
  });

  describe.each(recordInputs)('%s (%s)', (key, input) => {
    it('runs on a record of the chat customer', async () => {
      await expect(ask(key, ownArgs(key, input))).resolves.toMatchObject({ status: 'done' });
      expect(ran()).toHaveBeenCalledWith(key, expect.anything(), expect.objectContaining({ [input]: OWN }));
    });

    it('another customer, another store, no owner and a missing record get the same refusal and never run', async () => {
      for (const id of [OTHER, OTHER_STORE, ORPHAN, MISSING, `${OTHER}`, ` ${OTHER} `, `0${OTHER}`, 'abc', -1]) {
        await expect(ask(key, { [input]: id })).resolves.toEqual(refused);
        await expect(ask(key, { [input]: id }, 'ask')).resolves.toEqual(refused);
      }
      expect(ran()).not.toHaveBeenCalled();
      // Nobody is asked to approve it either.
      expect(await kit.capabilityTools.listPending(instance().id)).toEqual([]);
    });

    it('a chat without customer is refused', async () => {
      chat().customer_id = null;
      await expect(ask(key, { [input]: OWN })).resolves.toEqual(refused);
      await expect(ask(key, { [input]: ORPHAN })).resolves.toEqual(refused);
      expect(ran()).not.toHaveBeenCalled();
    });

    it('approving or retrying checks the customer again', async () => {
      const pending = (await ask(key, ownArgs(key, input), 'ask')) as { call_key: string };
      // The chat is now with somebody else (relinked, or the record moved on a merge).
      chat().customer_id = BETO;
      await expect(approve(pending.call_key)).rejects.toMatchObject(approvalRefused);
      await expect(ask(key, { [input]: OWN }, 'ask')).resolves.toEqual(refused);
      expect(ran()).not.toHaveBeenCalled();
      expect(events().at(-1)).toMatchObject({
        type: AI_TOOL_EVENT.failed,
        payload: { capability: key, reason: 'not_chat_customer' },
      });
      chat().customer_id = ANA;
      await expect(approve(pending.call_key)).resolves.toMatchObject({ status: 'done' });
      expect(ran()).toHaveBeenCalledTimes(1);
    });
  });

  it('merged customers: the records that moved to the other one are out of reach of the old chat', async () => {
    (kit.db.table('bookings').find((b) => b.id === OWN) as any).customer_id = BETO;
    await expect(ask('vendix.booking.cancel', { booking_id: OWN })).resolves.toEqual(refused);
  });

  it('a chat linked to the shared «Consumidor final» reaches nobody’s records', async () => {
    chat().customer.document_number = '222222222222';
    await expect(ask('vendix.booking.cancel', { booking_id: OWN })).resolves.toEqual(refused);
    await expect(ask('vendix.customer.orders_status', {})).resolves.toEqual(refused);
  });

  it('a call left pending before this rule is refused when approved: another customer, and an action out of the chat', async () => {
    const pendingOf = async (key: string, args: Record<string, unknown>) => {
      // As it was saved before: no `chat` mark, no check.
      const cap = workflowCapability(key)!;
      const [tool] = offeredCapabilityTools({ tools: [{ capability: key, mode: 'ask' }] }, [cap.permission]);
      const out = await kit.capabilityTools.call({
        instance: instance(),
        stageKey: 'responder',
        tool,
        rawArgs: JSON.stringify(args),
      });
      return (out as { call_key: string }).call_key;
    };
    const booking = await pendingOf('vendix.booking.cancel', { booking_id: OTHER });
    const invoice = await pendingOf('vendix.invoice.send_email', { invoice_id: OWN, email: 'x@y.co' });
    for (const key of [booking, invoice]) {
      await expect(approve(key)).rejects.toMatchObject(approvalRefused);
    }
    expect(ran()).not.toHaveBeenCalled();
    // The person can still reject them.
    await expect(
      kit.capabilityTools.rejectPending(instance().id, booking, { userId: 3, permissions: [], isOwner: true }),
    ).resolves.toMatchObject({ status: 'rejected' });
  });

  it('an action on the chat customer needs the customer still linked to the chat', async () => {
    await expect(ask('vendix.customer.add_note', { body: 'x' })).resolves.toMatchObject({ status: 'done' });
    await expect(ask('vendix.customer.add_note', { body: 'y' }, 'auto', BETO)).resolves.toEqual(refused);
    const pending = (await ask('vendix.order.create', { items: [{ product_id: 1, quantity: 1 }] }, 'ask')) as {
      call_key: string;
    };
    chat().customer_id = BETO;
    await expect(approve(pending.call_key)).rejects.toMatchObject(approvalRefused);
    expect(ran()).toHaveBeenCalledTimes(1);
  });

  it('emails and WhatsApp only go to the customer of the chat', async () => {
    const mail = (to: string) => ask('vendix.email.send', { to, subject: 's', body: 'b' });
    await expect(mail('ana@correo.co')).resolves.toMatchObject({ status: 'done' });
    await expect(mail('beto@correo.co')).resolves.toEqual(refused);
    await expect(mail('ana@correo.co, beto@correo.co')).resolves.toEqual(refused);
    const wa = (to: string) => ask('vendix.whatsapp.send', { to, template: 't' });
    await expect(wa('57 300 111 2233')).resolves.toMatchObject({ status: 'done' });
    await expect(wa('573009998877')).resolves.toEqual(refused);
  });

  it('the reference of a Mercado Pago link is the one of the request, never one of the AI', async () => {
    const key = 'vendix.mercadopago.payment_link';
    const [tool] = offeredCapabilityTools(
      { tools: [{ capability: key, mode: 'auto' }] },
      [workflowCapability(key)!.permission],
      { conversation: true },
    );
    expect(Object.keys((tool.definition.function.parameters as any).properties)).not.toContain('reference');
    await ask(key, { title: 'Pago', amount: 1000, reference: 'OTRA-1' });
    expect(ran()).toHaveBeenCalledWith(key, expect.anything(), { title: 'Pago', amount: 1000 });
  });

  it('outside the chat nothing changes: the internal AI step acts and is approved as before', async () => {
    const [tool] = offeredCapabilityTools(
      { tools: [{ capability: 'vendix.booking.cancel', mode: 'ask' }] },
      ['store:reservations:update'],
    );
    const pending = (await kit.capabilityTools.call({
      instance: instance(),
      stageKey: 'formulario',
      tool,
      rawArgs: JSON.stringify({ booking_id: OTHER }),
    })) as { call_key: string };
    await expect(approve(pending.call_key)).resolves.toMatchObject({ status: 'done' });
    expect(ran()).toHaveBeenCalledWith('vendix.booking.cancel', expect.anything(), { booking_id: OTHER });
  });

  describe('QUI-1547: an order in a chat', () => {
    const ITEMS = { items: [{ product_id: 7, quantity: 2 }], contact_name: 'Carla' };
    const order = (mode: 'auto' | 'ask' = 'auto') => {
      const cap = workflowCapability('vendix.order.create')!;
      const [tool] = offeredCapabilityTools({ tools: [{ capability: cap.key, mode }] }, [cap.permission], { conversation: true });
      return kit.capabilityTools.call({
        instance: instance(),
        stageKey: 'responder',
        tool,
        rawArgs: JSON.stringify({ ...ITEMS, customer_id: BETO }),
        chat: { conversationId: CHAT },
      });
    };

    it('somebody the store does not know may order, and never in the name of another customer', async () => {
      chat().customer_id = null;
      await expect(order()).resolves.toMatchObject({ status: 'done' });
      expect((ran().mock.calls as unknown[][])[0][2]).toEqual(ITEMS);
    });

    it('asked before the store knew the customer, it is approved for the one linked since (review r4 m3)', async () => {
      chat().customer_id = null;
      const pending = (await order('ask')) as { call_key: string };
      chat().customer_id = ANA;
      await expect(approve(pending.call_key)).resolves.toMatchObject({ status: 'done' });
      expect((ran().mock.calls as unknown[][])[0][2]).toEqual({ ...ITEMS, customer_id: ANA });
    });

    it('the person who approves reads the products by name and the call runs with the same lines', async () => {
      chat().customer_id = null;
      kit.db.insert('products', { id: 7, store_id: 1, name: 'Hamburguesa', product_variants: [] });
      const pending = (await order('ask')) as { call_key: string };
      const [shown] = await kit.capabilityTools.listPending(instance().id);
      expect(shown.args.items).toEqual([{ product_id: 7, quantity: 2, name: 'Hamburguesa' }]);
      await expect(approve(pending.call_key)).resolves.toMatchObject({ status: 'done' });
      expect((ran().mock.calls as unknown[][])[0][2]).toEqual(ITEMS);
    });
  });
});
