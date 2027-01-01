import { WorkflowAiDef, workflowCapability } from '../../../../../../../../shared/workflows/contract/workflow-contract';
import {
  AI_TOOL_MODE_OPTIONS,
  addableToolOptions,
  aiToolRows,
  toolModeOptions,
  withAgentClose,
  withMaxToolCalls,
  withTool,
  withToolMode,
  withoutTool,
} from './stage-ai-tools.utils';
import { withTask } from './stage-ai-config.utils';

const BASE: WorkflowAiDef = { task: 'draft', instructions: 'Responde', inputs: ['asunto'], outputs: ['respuesta'] };
const all = () => true;
const none = () => false;

describe('stage-ai-tools.utils (QUI-1225)', () => {
  it('offers the three modes, «Pide permiso» first', () => {
    expect(AI_TOOL_MODE_OPTIONS.map((o) => o.label)).toEqual(['Pide permiso', 'La usa sola', 'No la usa']);
  });

  it('adds a catalog tool in «Pide permiso», once, and never a node-only one', () => {
    const one = withTool(BASE, 'vendix.expense.create');
    expect(one.tools).toEqual([{ capability: 'vendix.expense.create', mode: 'ask' }]);
    expect(withTool(one, 'vendix.expense.create')).toBe(one);
    expect(withTool(BASE, 'vendix.http.request')).toBe(BASE);
    expect(withTool(BASE, 'vendix.nope')).toBe(BASE);
  });

  it('changes the mode of one tool freely (la usa sola, without a role cap)', () => {
    const ai = withTool(withTool(BASE, 'vendix.expense.create'), 'vendix.crm_task.create');
    expect(withToolMode(ai, 'vendix.expense.create', 'auto').tools).toEqual([
      { capability: 'vendix.expense.create', mode: 'auto' },
      { capability: 'vendix.crm_task.create', mode: 'ask' },
    ]);
  });

  it('removing the last tool leaves a plain AI step (no tools nor cap)', () => {
    const ai = withMaxToolCalls(withTool(BASE, 'vendix.expense.create'), 3);
    expect(ai.max_tool_calls).toBe(3);
    expect(withoutTool(ai, 'vendix.expense.create')).toEqual(BASE);
  });

  it('bounds the call cap between 1 and 20 and clears it when empty', () => {
    expect(withMaxToolCalls(BASE, 0).max_tool_calls).toBe(1);
    expect(withMaxToolCalls(BASE, 50).max_tool_calls).toBe(20);
    expect(withMaxToolCalls<WorkflowAiDef>({ ...BASE, max_tool_calls: 4 }, undefined)).toEqual(BASE);
  });

  it('lists the added tools with their category and why the publisher could not use them', () => {
    const ai = withTool(BASE, 'vendix.expense.create');
    expect(aiToolRows(ai, all)[0]).toEqual(
      jasmine.objectContaining({ mode: 'ask', categoryLabel: 'Contabilidad', blockedReason: null }),
    );
    expect(aiToolRows(ai, none)[0].blockedReason).toContain('store:expenses:create');
  });

  it('H6 r2 · a saved tool that is no longer an AI tool says so', () => {
    const ai: WorkflowAiDef = { ...BASE, tools: [{ capability: 'vendix.whatsapp.send_template', mode: 'auto' }] };
    expect(aiToolRows(ai, all)[0].blockedReason).toBe('Ya no se puede usar como herramienta de la IA: quítala.');
  });

  it('offers to add only the AI tools not added yet, by category, with the missing permission', () => {
    const options = addableToolOptions(withTool(BASE, 'vendix.expense.create'), none);
    const values = options.map((o) => o.value);
    expect(values).not.toContain('vendix.expense.create');
    expect(values).not.toContain('vendix.http.request');
    expect(values).toContain('vendix.crm_task.create');
    expect(options.find((o) => o.value === 'vendix.crm_task.create')?.label).toBe('Clientes y CRM · Crear tarea CRM');
    expect(options.find((o) => o.value === 'vendix.crm_task.create')?.description).toContain('Requiere el permiso');
  });

  describe('H2 r1 · reads «del cliente del chat» only in «Responder con IA»', () => {
    const CHAT_READS = ['vendix.customer.orders_status', 'vendix.customer.bookings_status', 'vendix.customer.balance'];
    const conversation = { conversation: true };

    it('the AI step does not offer them nor adds them', () => {
      const values = addableToolOptions(BASE, all).map((o) => o.value);
      for (const key of CHAT_READS) {
        expect(values).not.toContain(key);
        expect(withTool(BASE, key)).toBe(BASE);
      }
    });

    it('the AI step keeps the customer-scoped writes (order, booking, customer)', () => {
      const values = addableToolOptions(BASE, all).map((o) => o.value);
      expect(values).toContain('vendix.order.create');
      expect(withTool(BASE, 'vendix.order.create').tools).toEqual([{ capability: 'vendix.order.create', mode: 'ask' }]);
    });

    it('«Responder con IA» offers and adds them', () => {
      const values = addableToolOptions(BASE, all, conversation).map((o) => o.value);
      for (const key of CHAT_READS) {
        expect(values).toContain(key);
        expect(withTool(BASE, key, conversation).tools?.length).toBe(1);
      }
    });

    it('a chat read saved in an AI step warns to remove it', () => {
      const ai: WorkflowAiDef = { ...BASE, tools: [{ capability: 'vendix.customer.balance', mode: 'ask' }] };
      expect(aiToolRows(ai, all)[0].blockedReason).toBe('Solo se puede usar en «Responder con IA»: quítala.');
      expect(aiToolRows(ai, all, conversation)[0].blockedReason).toBeNull();
    });
  });

  describe('release #1900 P1-4 · searches of anyone never in «Responder con IA»', () => {
    const conversation = { conversation: true };

    it('the actions on a booking, a sale or an invoice stay: the server ties them to the chat customer', () => {
      const offered = addableToolOptions(BASE, all, conversation).map((o) => o.value);
      for (const key of ['vendix.booking.cancel', 'vendix.order.change_status', 'vendix.credit_note.create']) {
        expect(offered).toContain(key);
      }
    });

    for (const key of [
      'vendix.customer.find',
      'vendix.supplier.find',
      'vendix.wompi.payment_status',
      'vendix.mercadopago.payment_status',
      'vendix.invoice.send_email',
      'vendix.employee.update',
    ]) {
      it(`${key}: not offered nor added there; the AI step keeps it`, () => {
        expect(addableToolOptions(BASE, all, conversation).map((o) => o.value)).not.toContain(key);
        expect(withTool(BASE, key, conversation)).toBe(BASE);
        expect(addableToolOptions(BASE, all).map((o) => o.value)).toContain(key);
      });

      it(`${key}: saved there, it warns to remove it`, () => {
        const ai: WorkflowAiDef = { ...BASE, tools: [{ capability: key, mode: 'auto' }] };
        expect(aiToolRows(ai, all, conversation)[0].blockedReason).toContain('datos de otras personas: quítala');
        expect(aiToolRows(ai, all)[0].blockedReason).toBeNull();
      });
    }
  });

  describe('H10 r1 · read tools in «Responder con IA» never ask permission', () => {
    const conversation = { conversation: true };
    const read = workflowCapability('vendix.catalog.search_products')!;
    const write = workflowCapability('vendix.expense.create')!;

    it('offers only «La usa sola» and «No la usa» for a read there', () => {
      expect(toolModeOptions(read, conversation).map((o) => o.label)).toEqual(['La usa sola', 'No la usa']);
      expect(toolModeOptions(write, conversation).map((o) => o.label)).toEqual(['Pide permiso', 'La usa sola', 'No la usa']);
    });

    it('the AI step keeps the three modes for reads (it waits for the approval)', () => {
      expect(toolModeOptions(read).map((o) => o.label)).toEqual(['Pide permiso', 'La usa sola', 'No la usa']);
      expect(withTool(BASE, 'vendix.catalog.search_products').tools).toEqual([
        { capability: 'vendix.catalog.search_products', mode: 'ask' },
      ]);
      const ai = withTool(BASE, 'vendix.catalog.search_products');
      expect(withToolMode(withToolMode(ai, 'vendix.catalog.search_products', 'auto'), 'vendix.catalog.search_products', 'ask').tools?.[0].mode).toBe('ask');
    });

    it('adds a read in «La usa sola» and refuses «Pide permiso» there', () => {
      const ai = withTool(BASE, 'vendix.catalog.search_products', conversation);
      expect(ai.tools).toEqual([{ capability: 'vendix.catalog.search_products', mode: 'auto' }]);
      expect(withToolMode(ai, 'vendix.catalog.search_products', 'ask', conversation)).toBe(ai);
      expect(withToolMode(ai, 'vendix.catalog.search_products', 'off', conversation).tools?.[0].mode).toBe('off');
    });

    it('a read saved in «Pide permiso» shows no mode there (the person picks one)', () => {
      const ai: WorkflowAiDef = { ...BASE, tools: [{ capability: 'vendix.catalog.search_products', mode: 'ask' }] };
      expect(aiToolRows(ai, all, conversation)[0].mode).toBeNull();
      expect(aiToolRows(ai, all)[0].mode).toBe('ask');
    });
  });

  it('switching to an audio task drops the tools', () => {
    const ai = withMaxToolCalls(withTool(BASE, 'vendix.expense.create'), 3);
    const audio = withTask(ai, 'transcribe', [
      { key: 'asunto', type: 'file', label: 'Audio' },
      { key: 'respuesta', type: 'textarea', label: 'Texto' },
    ]);
    expect(audio.tools).toBeUndefined();
    expect(audio.max_tool_calls).toBeUndefined();
  });

  describe('QUI-1547 · «Al terminar»', () => {
    const AGENT = { rules: 'Atiende', replies_cap: 10 };
    const mode = (agent: ReturnType<typeof withAgentClose>, capability: string) =>
      agent.tools?.find((t) => t.capability === capability)?.mode;

    it('turns on what each way of closing needs, always with the hand-off', () => {
      const order = withAgentClose(AGENT, 'order');
      expect(order.on_close).toBe('order');
      expect(order.tools?.map((t) => t.capability)).toEqual([
        'vendix.order.create',
        'vendix.whatsapp.handoff',
        'vendix.catalog.search_products',
      ]);
      expect(mode(withAgentClose(AGENT, 'booking'), 'vendix.customer.create')).toBe('auto');
      expect(withAgentClose(AGENT, 'handoff').tools).toEqual([{ capability: 'vendix.whatsapp.handoff', mode: 'auto' }]);
    });

    it('a way that creates something leaves calls to look up several products; a cap already written stays', () => {
      expect(withAgentClose(AGENT, 'order').max_tool_calls).toBe(10);
      expect(withAgentClose({ ...AGENT, max_tool_calls: 3 }, 'order').max_tool_calls).toBe(3);
      expect(withAgentClose(AGENT, 'handoff').max_tool_calls).toBeUndefined();
    });

    it('keeps «Pide permiso» where the person put it, except in the hand-off', () => {
      const agent = withAgentClose(
        {
          ...AGENT,
          tools: [
            { capability: 'vendix.order.create', mode: 'ask' },
            { capability: 'vendix.whatsapp.handoff', mode: 'ask' },
            { capability: 'vendix.catalog.search_products', mode: 'off' },
          ],
        },
        'order',
      );
      expect(mode(agent, 'vendix.order.create')).toBe('ask');
      expect(mode(agent, 'vendix.whatsapp.handoff')).toBe('auto');
      expect(mode(agent, 'vendix.catalog.search_products')).toBe('auto');
    });

    it('changing the way turns off what created something else', () => {
      const order = withAgentClose(AGENT, 'order');
      expect(mode(withAgentClose(order, 'handoff'), 'vendix.order.create')).toBe('off');
      const quotation = withAgentClose(order, 'quotation');
      expect(mode(quotation, 'vendix.order.create')).toBe('off');
      expect(mode(quotation, 'vendix.quotation.create')).toBe('auto');
      expect(mode(withAgentClose(quotation, 'order'), 'vendix.order.create')).toBe('auto');
    });

    it('«Según mis reglas» removes the setting and leaves the tools', () => {
      const back = withAgentClose(withAgentClose(AGENT, 'order'), undefined);
      expect('on_close' in back).toBeFalse();
      expect(back.tools?.length).toBe(3);
    });
  });
});
