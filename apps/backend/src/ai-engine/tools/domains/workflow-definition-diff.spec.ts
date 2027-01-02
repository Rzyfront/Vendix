import { definitionChanges, FLOW_CHANGE_PREFIX } from './workflow-definition-diff';

const flow = {
  name: 'Atención',
  fields: [],
  triggers: [
    {
      kind: 'event',
      event: 'whatsapp.message_received',
      whatsapp: { only_unassigned: true, keywords: ['precio'], tags_any: [3] },
    },
  ],
  stages: [
    {
      key: 'responder',
      name: 'Responder con IA',
      type: 'ai_agent',
      agent: { rules: 'Saluda.\nNo prometas descuentos.', replies_cap: 10 },
    },
    { key: 'fin', name: 'Fin', type: 'end' },
  ],
};
const clone = () => JSON.parse(JSON.stringify(flow)) as typeof flow;

describe('definitionChanges', () => {
  it('nothing changes, even with the keys in another order (JSONB)', () => {
    const reordered = JSON.parse(
      JSON.stringify(flow, ['stages', 'triggers', 'fields', 'name', 'type', 'key', 'agent', 'replies_cap', 'rules', 'whatsapp', 'event', 'kind', 'tags_any', 'keywords', 'only_unassigned']),
    );
    expect(definitionChanges(flow, reordered)).toEqual([]);
  });

  it('shows each changed leaf with its path in Spanish and the rules text whole', () => {
    const next: any = clone();
    next.stages[0].agent.rules = 'Saluda y ofrece el catálogo.';
    next.triggers[0].whatsapp.keywords = ['precio', 'envío'];
    next.triggers[0].whatsapp.tags_any = [3, 4];
    delete next.triggers[0].whatsapp.only_unassigned;

    const changes = definitionChanges(flow, next, { tags: new Map([[3, 'VIP'], [4, 'Nuevo']]) });

    expect(changes.every((c) => c.field.startsWith(FLOW_CHANGE_PREFIX))).toBe(true);
    const byLabel = Object.fromEntries(changes.map((c) => [c.label, [c.from, c.to]]));
    expect(byLabel).toEqual({
      'Inicio «Mensaje de WhatsApp» › Filtros de WhatsApp › Con alguna de las etiquetas': ['VIP', 'VIP, Nuevo'],
      'Inicio «Mensaje de WhatsApp» › Filtros de WhatsApp › Palabras': ['precio', 'precio, envío'],
      'Inicio «Mensaje de WhatsApp» › Filtros de WhatsApp › Solo chats sin asignar': ['sí', null],
      'Etapa «Responder con IA» › Responder con IA › Reglas de la IA': [
        'Saluda.\nNo prometas descuentos.',
        'Saluda y ofrece el catálogo.',
      ],
    });
  });

  it('a new definition lists every value; a removed stage lists what it loses; order counts', () => {
    const all = definitionChanges(undefined, flow);
    expect(all.find((c) => c.label === 'Campos')?.to).toBe('ninguno');
    expect(all.find((c) => c.label.endsWith('Reglas de la IA'))?.to).toBe(flow.stages[0].agent!.rules);

    const removed = clone();
    removed.stages.pop();
    expect(
      definitionChanges(flow, removed).map((c) => [c.label, c.from, c.to]),
    ).toContainEqual(['Etapa «Fin» › Nombre', 'Fin', null]);

    const swapped = clone();
    swapped.stages.reverse();
    expect(definitionChanges(flow, swapped)).toEqual([
      {
        field: 'flow:stages#orden',
        label: 'Orden de etapa',
        from: 'Responder con IA, Fin',
        to: 'Fin, Responder con IA',
      },
    ]);
  });
});
