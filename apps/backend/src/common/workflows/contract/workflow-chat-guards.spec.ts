import {
  WORKFLOW_ACTION_CATALOG,
  WORKFLOW_AI_TOOL_CAPABILITIES,
  WORKFLOW_CHAT_GUARDS,
  WORKFLOW_CHAT_INPUT_GUARDS,
  WorkflowActionInputSpec,
  WorkflowActionSpec,
  WorkflowVendixActionName,
  inputsWithoutChatGuard,
  validateWorkflowDefinition,
  workflowCapability,
} from './index';

/** Actions the catalog means to offer in «Responder con IA» (before the fail-closed rule). */
const declaredForChat = WORKFLOW_AI_TOOL_CAPABILITIES.filter(
  (c) => (WORKFLOW_ACTION_CATALOG[c.key] as WorkflowActionSpec).ai?.conversation !== false,
);

/** Taken out of the chat: what they touch cannot be tied to the chat customer. */
const NEVER_IN_CHAT = [
  'vendix.wompi.payment_status',
  'vendix.mercadopago.payment_status',
  'vendix.invoice.send_email',
  'vendix.customer.find',
  'vendix.supplier.find',
  'vendix.supplier.create',
  'vendix.supplier.update',
  'vendix.employee.create',
  'vendix.employee.update',
  'vendix.expense.approve',
  'vendix.expense.pay',
  'vendix.purchase_order.create_draft',
  'vendix.purchase_order.approve',
  'vendix.purchase_order.cancel',
  'vendix.purchase_order.receive',
  'vendix.purchase_order.register_payment',
  'vendix.payable.register_payment',
  'vendix.inventory.adjust',
  'vendix.inventory.transfer',
  'vendix.telegram.send_message',
  'vendix.alegra.create_invoice',
];

/**
 * Inputs named like an identifier and declared `free`: each one is only
 * written down or handed to a carrier, never used to find a record.
 */
const FREE_IDENTIFIERS = [
  'vendix.envia.create_guide.destination_email',
  'vendix.envia.create_guide.destination_phone',
  'vendix.envia.create_guide.origin_phone',
  'vendix.envia.quote.destination_email',
  'vendix.envia.quote.destination_phone',
  'vendix.envia.quote.origin_phone',
  'vendix.document.request_signature.signer_document',
  'vendix.order.register_payment.reference',
  'vendix.receivable.register_payment.reference',
];

describe('release #1900 · every action of «Responder con IA» declares how it is kept to the chat customer', () => {
  it.each(declaredForChat.map((c) => [c.key] as const))('%s: no input that can identify something is undeclared', (key) => {
    const cap = workflowCapability(key)!;
    // A failure here: declare the input in WORKFLOW_CHAT_INPUT_GUARDS, or `ai.conversation: false`.
    expect(inputsWithoutChatGuard(cap.inputs, WORKFLOW_CHAT_INPUT_GUARDS[key] ?? {}, cap.scope_input)).toEqual([]);
    expect(cap.ai.conversation).toBe(true);
  });

  it('the rule catches a new action that receives an identifier without declaring it', () => {
    const inputs: Record<string, WorkflowActionInputSpec> = {
      layaway_id: { label: 'Plan separe', type: 'id', required: true },
      code: { label: 'Código', type: 'text' },
      number: { label: 'Número', type: 'int' },
      on: { label: 'Fecha', type: 'date' },
      customer_id: { label: 'Cliente', type: 'id' },
    };
    expect(inputsWithoutChatGuard(inputs, {}, 'customer_id')).toEqual(['layaway_id', 'code', 'number']);
    // Without a customer scope the customer is one more identifier.
    expect(inputsWithoutChatGuard(inputs, {}, null)).toContain('customer_id');
    // An id can never be waved through as plain text.
    expect(
      inputsWithoutChatGuard(inputs, { layaway_id: 'free', code: 'store', number: 'free' }, 'customer_id'),
    ).toEqual(['layaway_id']);
  });

  it('an action whose guards are missing is not offered in the chat (fails closed)', () => {
    const table = WORKFLOW_CHAT_INPUT_GUARDS as Record<string, unknown>;
    const saved = table['vendix.booking.cancel'];
    delete table['vendix.booking.cancel'];
    try {
      expect(workflowCapability('vendix.booking.cancel')!.ai.conversation).toBe(false);
    } finally {
      table['vendix.booking.cancel'] = saved;
    }
  });

  it('guards name real inputs with a known guard', () => {
    for (const [key, guards] of Object.entries(WORKFLOW_CHAT_INPUT_GUARDS)) {
      const inputs = Object.keys(WORKFLOW_ACTION_CATALOG[key as WorkflowVendixActionName].inputs);
      for (const [input, guard] of Object.entries(guards!)) {
        expect(inputs).toContain(input);
        expect(WORKFLOW_CHAT_GUARDS).toContain(guard);
      }
    }
  });

  it('an input named like an identifier is only `free` when it is listed here with its reason', () => {
    const named = /(^|_)(id|email|phone|document|number|identification|reference|to)$/;
    const free = declaredForChat.flatMap((c) =>
      Object.entries(c.ai.chat_guards)
        .filter(([input, guard]) => guard === 'free' && named.test(input))
        .map(([input]) => `${c.key}.${input}`),
    );
    expect(free.sort()).toEqual([...FREE_IDENTIFIERS].sort());
  });

  it.each(NEVER_IN_CHAT)('%s: refused in «Responder con IA», kept in the internal AI step and as a node', (capability) => {
    const cap = workflowCapability(capability)!;
    expect(cap.ai).toMatchObject({ enabled: true, conversation: false });
    expect(cap.node).toBe(true);
    const flow = (stage: Record<string, unknown>): any => ({
      schema: 'vendix.workflow/v1',
      key: 'atencion',
      name: 'Atención',
      fields: [{ key: 'texto', type: 'text', label: 'Texto' }],
      triggers: [{ kind: 'event', event: 'whatsapp.message_received' }],
      stages: [
        { key: 'ia', name: 'IA', start: true, ...stage },
        { key: 'fin', name: 'Fin', type: 'end', outcome: 'completed' },
      ],
    });
    const errorsOf = (def: any) => validateWorkflowDefinition(def).errors.map((e) => `${e.code} ${e.path}`);
    for (const mode of ['ask', 'auto', 'off']) {
      const errors = errorsOf(
        flow({
          type: 'ai_agent',
          agent: { rules: 'Atiende.', replies_cap: 3, tools: [{ capability, mode }] },
          transitions: [{ to: 'fin', on: 'replied' }],
        }),
      );
      expect(errors).toContain('AI_STEP_INVALID stages[0].agent.tools[0].capability');
    }
    const step = errorsOf(
      flow({
        type: 'ai',
        ai: { task: 'draft', instructions: 'Haz.', inputs: ['texto'], outputs: ['texto'], tools: [{ capability, mode: 'ask' }] },
        transitions: [{ to: 'fin', on: 'auto' }],
      }),
    );
    expect(step.filter((e) => e.includes('tools'))).toEqual([]);
  });

  it('the actions out of the chat are exactly these', () => {
    const out = WORKFLOW_AI_TOOL_CAPABILITIES.filter((c) => !c.ai.conversation).map((c) => c.key);
    expect([...out].sort()).toEqual([...NEVER_IN_CHAT].sort());
  });
});
