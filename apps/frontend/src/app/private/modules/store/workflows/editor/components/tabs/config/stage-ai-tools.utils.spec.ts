import { WorkflowAiDef } from '../../../../../../../../shared/workflows/contract/workflow-contract';
import {
  AI_TOOL_MODE_OPTIONS,
  addableToolOptions,
  aiToolRows,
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

  it('switching to an audio task drops the tools', () => {
    const ai = withMaxToolCalls(withTool(BASE, 'vendix.expense.create'), 3);
    const audio = withTask(ai, 'transcribe', [
      { key: 'asunto', type: 'file', label: 'Audio' },
      { key: 'respuesta', type: 'textarea', label: 'Texto' },
    ]);
    expect(audio.tools).toBeUndefined();
    expect(audio.max_tool_calls).toBeUndefined();
  });
});
