import {
  WORKFLOW_ACTION_CATALOG,
  WORKFLOW_AI_TOOL_CAPABILITIES,
  WORKFLOW_AI_TOOL_DEFAULT_MODE,
  WORKFLOW_CAPABILITIES,
  WORKFLOW_CAPABILITY_CATEGORIES,
  WORKFLOW_EVENT_CATALOG,
  WORKFLOW_EVENT_TOKENS,
  WORKFLOW_SCHEMA_V1,
  WORKFLOW_VENDIX_ACTIONS,
  WorkflowDefinitionV1,
  capabilityFormFields,
  capabilityOfToolName,
  capabilityToolName,
  validateWorkflowDefinition,
  workflowCapability,
} from './index';

const CATEGORY_KEYS = WORKFLOW_CAPABILITY_CATEGORIES.map((c) => c.key) as string[];

describe('QUI-1225 — unique capability catalog (node + AI tool)', () => {
  it('resolves every registry entry into one capability with permission, category, icon and description', () => {
    expect(WORKFLOW_CAPABILITIES.map((c) => c.key)).toEqual([...WORKFLOW_VENDIX_ACTIONS]);
    for (const cap of WORKFLOW_CAPABILITIES) {
      expect({ key: cap.key, permission: cap.permission.trim().length > 0 }).toEqual({
        key: cap.key,
        permission: true,
      });
      expect(CATEGORY_KEYS).toContain(cap.category);
      expect(cap.icon).toMatch(/^[a-z0-9-]+$/);
      expect(cap.description.length).toBeGreaterThan(0);
      expect(['read', 'write']).toContain(cap.kind);
      expect(cap.inputs).toBe(WORKFLOW_ACTION_CATALOG[cap.key].inputs);
    }
  });

  it('keeps the cash register out of the library categories and of the AI tools (decision 25)', () => {
    expect(CATEGORY_KEYS).not.toContain('cash');
    expect(WORKFLOW_CAPABILITY_CATEGORIES.map((c) => c.label)).not.toContain('Caja');
    for (const cap of WORKFLOW_AI_TOOL_CAPABILITIES) {
      expect(cap.permission).not.toMatch(/cash/i);
      expect(cap.module).not.toMatch(/caja/i);
    }
  });

  it('gives every AI tool a unique provider-safe name that maps back to its capability', () => {
    const names = WORKFLOW_AI_TOOL_CAPABILITIES.map((c) => c.ai.tool_name);
    expect(new Set(names).size).toBe(names.length);
    for (const cap of WORKFLOW_AI_TOOL_CAPABILITIES) {
      expect(cap.ai.tool_name).toMatch(/^[a-zA-Z0-9_]{1,64}$/);
      expect(capabilityOfToolName(cap.ai.tool_name)?.key).toBe(cap.key);
    }
    expect(capabilityToolName('vendix.expense.create')).toBe('expense__create');
    expect(capabilityOfToolName('nope')).toBeNull();
  });

  it('offers every write action as an AI tool except the generic HTTP call and the node-bound templates', () => {
    expect(workflowCapability('vendix.expense.create')?.ai.enabled).toBe(true);
    expect(workflowCapability('vendix.crm_task.create')?.ai.enabled).toBe(true);
    expect(workflowCapability('vendix.http.request')?.ai.enabled).toBe(false);
    expect(capabilityOfToolName('http__request')).toBeNull();
    // H3 (review r1): a template is resolved by a canvas node the AI cannot know.
    expect(workflowCapability('vendix.email.send_template')?.ai.enabled).toBe(false);
    expect(workflowCapability('vendix.whatsapp.send_template')?.ai.enabled).toBe(false);
    expect(capabilityOfToolName('email__send_template')).toBeNull();
    expect(workflowCapability('vendix.email.send')?.ai.enabled).toBe(true);
    expect(workflowCapability('vendix.nope')).toBeNull();
    expect(workflowCapability('toString')).toBeNull();
  });

  it('marks whom a capability narrows to: the store or the conversation customer (D3)', () => {
    const update = workflowCapability('vendix.customer.update');
    expect(update?.scope).toBe('conversation_customer');
    expect(update?.scope_input).toBe('customer_id');
    expect(workflowCapability('vendix.customer.add_tag')?.scope).toBe('conversation_customer');
    const expense = workflowCapability('vendix.expense.create');
    expect(expense?.scope).toBe('store');
    expect(expense?.scope_input).toBeNull();
  });

  it('F1: sells, collects receivables, receives purchases and books as nodes and AI tools (decision 25)', () => {
    const expected = {
      'vendix.order.create': ['sales', 'store:orders:create'],
      'vendix.receivable.register_payment': ['receivables', 'store:accounts_receivable:payment'],
      'vendix.purchase_order.receive': ['purchasing', 'store:orders:purchase_orders:receive'],
      'vendix.booking.create': ['bookings', 'store:reservations:create'],
    } as const;
    for (const [key, [category, permission]] of Object.entries(expected)) {
      const capability = workflowCapability(key);
      expect({ key, category: capability?.category, permission: capability?.permission }).toEqual({
        key,
        category,
        permission,
      });
      expect(capability?.kind).toBe('write');
      expect(capability?.idempotency).toBe('at_most_once');
      expect(capability?.ai.enabled).toBe(true);
      expect(capabilityOfToolName(capability!.ai.tool_name)?.key).toBe(key);
    }
    expect(workflowCapability('vendix.order.create')?.scope).toBe('conversation_customer');
    expect(workflowCapability('vendix.booking.create')?.scope).toBe('conversation_customer');
  });

  it('P4 A: generates the step form fields from the capability inputs', () => {
    expect(capabilityFormFields('vendix.order.create')).toEqual([
      { key: 'product_id', type: 'number', label: 'Producto', required: true, help: 'Número (id) del registro en Vendix.' },
      { key: 'quantity', type: 'number', label: 'Cantidad', required: true },
      { key: 'product_variant_id', type: 'number', label: 'Variante', help: 'Número (id) del registro en Vendix.' },
      { key: 'unit_price', type: 'money', label: 'Precio unitario (vacío: el de la tienda)' },
      { key: 'customer_id', type: 'number', label: 'Cliente', help: 'Número (id) del registro en Vendix.' },
      { key: 'notes', type: 'text', label: 'Notas' },
    ]);
    const adjust = capabilityFormFields('vendix.inventory.adjust');
    expect(adjust.find((f) => f.key === 'adjustment_type')).toMatchObject({
      type: 'select',
      required: true,
      options: expect.arrayContaining([{ value: 'damage', label: 'damage' }]),
    });
    // An assignee input is configured on the action, never asked in the form.
    expect(capabilityFormFields('vendix.crm_task.create').map((f) => f.key)).toEqual([
      'title',
      'description',
      'due_in_days',
    ]);
    expect(capabilityFormFields('vendix.nope')).toEqual([]);
  });

  it('adds tools in "ask" mode by default (Rafael P5 B)', () => {
    expect(WORKFLOW_AI_TOOL_DEFAULT_MODE).toBe('ask');
  });

  it('declares the WhatsApp message received trigger with its variables', () => {
    expect(WORKFLOW_EVENT_CATALOG['whatsapp.message_received'].label).toBe('Mensaje de WhatsApp recibido');
    expect(WORKFLOW_EVENT_TOKENS['whatsapp.message_received']).toEqual([
      'message_id',
      'conversation_id',
      'customer_id',
      'text',
      'contact_phone',
      'is_first_message',
      'is_opt_out',
      'received_at',
    ]);
  });
});

/** start (form) → ai stage under test → fin. */
const flow = (ai: Record<string, unknown>): any => ({
  schema: WORKFLOW_SCHEMA_V1,
  key: 'pqr',
  name: 'PQR',
  fields: [
    { key: 'asunto', type: 'text', label: 'Asunto' },
    { key: 'respuesta', type: 'textarea', label: 'Respuesta' },
    { key: 'audio', type: 'file', label: 'Audio' },
  ],
  stages: [
    {
      key: 'inicio',
      name: 'Inicio',
      type: 'form',
      start: true,
      assignee: { kind: 'role', role_key: 'admin' },
      form: { fields: ['asunto', 'audio'] },
      transitions: [{ to: 'ia', on: 'submit' }],
    },
    {
      key: 'ia',
      name: 'Responder',
      type: 'ai',
      ai: { task: 'draft', instructions: 'Responde.', inputs: ['asunto'], outputs: ['respuesta'], ...ai },
      transitions: [{ to: 'fin', on: 'auto' }],
    },
    { key: 'fin', name: 'Fin', type: 'end', outcome: 'completed' },
  ],
});
const errors = (ai: Record<string, unknown>) =>
  validateWorkflowDefinition(flow(ai)).errors.map((e) => `${e.code} ${e.path}`);

describe('QUI-1225 validator — tools of the AI step', () => {
  it('accepts catalog tools with a mode per tool and a call cap', () => {
    expect(
      errors({
        tools: [
          { capability: 'vendix.expense.create', mode: 'ask' },
          { capability: 'vendix.crm_task.create', mode: 'auto' },
          { capability: 'vendix.customer.add_tag', mode: 'off' },
        ],
        max_tool_calls: 8,
      }),
    ).toEqual([]);
    expect(errors({ tools: [] })).toEqual([]);
  });

  it('rejects unknown, non-AI and repeated tools and a wrong mode', () => {
    expect(errors({ tools: [{ capability: 'vendix.nope', mode: 'ask' }] }).join()).toContain(
      'tools[0].capability',
    );
    expect(errors({ tools: [{ capability: 'vendix.http.request', mode: 'auto' }] }).join()).toContain(
      'tools[0].capability',
    );
    expect(
      errors({
        tools: [
          { capability: 'vendix.expense.create', mode: 'ask' },
          { capability: 'vendix.expense.create', mode: 'auto' },
        ],
      }).join(),
    ).toContain('tools[1].capability');
    expect(errors({ tools: [{ capability: 'vendix.expense.create', mode: 'always' }] }).join()).toContain(
      'tools[0].mode',
    );
    expect(errors({ tools: [{ capability: 'vendix.expense.create' }] }).join()).toContain('tools[0].mode');
    expect(errors({ tools: 'vendix.expense.create' }).join()).toContain('AI_STEP_INVALID');
  });

  it('QUI-1215 r1 H2: the reads of the chat customer only belong to «Responder con IA»; writes keep working', () => {
    for (const key of ['vendix.customer.orders_status', 'vendix.customer.bookings_status', 'vendix.customer.balance']) {
      expect(errors({ tools: [{ capability: key, mode: 'auto' }] })).toEqual([
        'AI_STEP_INVALID stages[1].ai.tools[0].capability',
      ]);
    }
    // Customer-scoped writes of QUI-1225 and store reads (also «pide permiso») stay valid here.
    expect(
      errors({
        tools: [
          { capability: 'vendix.order.create', mode: 'ask' },
          { capability: 'vendix.customer.add_tag', mode: 'auto' },
          { capability: 'vendix.catalog.search_products', mode: 'ask' },
        ],
      }),
    ).toEqual([]);
  });

  it('bounds the call cap', () => {
    expect(errors({ max_tool_calls: 0 }).join()).toContain('max_tool_calls');
    expect(errors({ max_tool_calls: 21 }).join()).toContain('max_tool_calls');
    expect(errors({ max_tool_calls: 2.5 }).join()).toContain('max_tool_calls');
    expect(errors({ max_tool_calls: 20 })).toEqual([]);
  });

  it('gives no tools to the audio tasks', () => {
    const d = flow({
      task: 'transcribe',
      instructions: '',
      inputs: ['audio'],
      outputs: ['respuesta'],
      tools: [{ capability: 'vendix.expense.create', mode: 'ask' }],
    });
    expect(validateWorkflowDefinition(d).errors.map((e) => e.path).join()).toContain('stages[1].ai.tools');
  });

  it('QUI-1547: «Buscar productos» says it sees every active product, online or not (owner and AI)', () => {
    const cap = workflowCapability('vendix.catalog.search_products')!;
    expect(cap.description).toMatch(/activos/);
    expect(cap.ai.description).toMatch(/productos y servicios activos/);
  });

  describe('QUI-1547: «Al terminar» of «Responder con IA»', () => {
    const agentFlow = (agent: Record<string, unknown>) =>
      ({
        schema: 'vendix.workflow/v1',
        key: 'wa',
        name: 'WA',
        fields: [],
        triggers: [{ kind: 'event', event: 'whatsapp.message_received' }],
        stages: [
          {
            key: 'responder',
            name: 'Responder',
            type: 'ai_agent',
            start: true,
            agent: { rules: 'Atiende.', ...agent },
            transitions: [{ to: 'fin', on: 'replied' }],
          },
          { key: 'fin', name: 'Fin', type: 'end', outcome: 'completed' },
        ],
      }) as unknown as WorkflowDefinitionV1;
    const closeErrors = (agent: Record<string, unknown>) =>
      validateWorkflowDefinition(agentFlow(agent))
        .errors.filter((e) => e.path.includes('on_close'))
        .map((e) => e.message);
    const auto = (...keys: string[]) => keys.map((capability) => ({ capability, mode: 'auto' }));

    it('is optional, and each way needs its tool and the hand-off on', () => {
      expect(closeErrors({})).toEqual([]);
      expect(closeErrors({ on_close: 'handoff', tools: auto('vendix.whatsapp.handoff') })).toEqual([]);
      expect(closeErrors({ on_close: 'order', tools: auto('vendix.order.create', 'vendix.whatsapp.handoff') })).toEqual([]);
      expect(closeErrors({ on_close: 'order', tools: auto('vendix.order.create') })).toHaveLength(1);
      expect(closeErrors({ on_close: 'booking', tools: [] })).toHaveLength(2);
      expect(closeErrors({ on_close: 'otra', tools: [] })).toHaveLength(1);
    });

    it('what creates something else must be off', () => {
      const left = (mode: string) => [
        ...auto('vendix.whatsapp.handoff'),
        { capability: 'vendix.order.create', mode },
      ];
      expect(closeErrors({ on_close: 'handoff', tools: left('auto') })).toEqual([expect.stringContaining('«Vender»')]);
      expect(closeErrors({ on_close: 'handoff', tools: left('off') })).toEqual([]);
      expect(closeErrors({ tools: left('auto') })).toEqual([]);
    });

    it('the hand-off cannot wait for a person: it is the way out when nothing could be created', () => {
      const tools = [
        { capability: 'vendix.quotation.create', mode: 'ask' },
        { capability: 'vendix.whatsapp.handoff', mode: 'ask' },
      ];
      expect(closeErrors({ on_close: 'quotation', tools })).toEqual([expect.stringContaining('sin pedir permiso')]);
    });
  });
});
