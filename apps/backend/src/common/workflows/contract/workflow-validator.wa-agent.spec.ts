import {
  WORKFLOW_SCHEMA_V1,
  validateWorkflowDefinition,
  workflowCapability,
} from './index';

/** WhatsApp trigger → task stage → end, with the trigger under test. */
const flow = (trigger: Record<string, unknown>, onEnter?: unknown[]): any => ({
  schema: WORKFLOW_SCHEMA_V1,
  key: 'atencion_wa',
  name: 'Atención por WhatsApp',
  fields: [{ key: 'texto', type: 'text', label: 'Texto' }],
  triggers: [{ kind: 'event', event: 'whatsapp.message_received', ...trigger }],
  stages: [
    {
      key: 'inicio',
      name: 'Inicio',
      type: 'automatic',
      start: true,
      ...(onEnter ? { on_enter: onEnter } : {}),
      transitions: [{ to: 'fin', on: 'auto' }],
    },
    { key: 'fin', name: 'Fin', type: 'end', outcome: 'completed' },
  ],
});
const errors = (trigger: Record<string, unknown>, onEnter?: unknown[]) =>
  validateWorkflowDefinition(flow(trigger, onEnter)).errors.map((e) => `${e.code} ${e.path}`);

describe('QUI-1215 validator — WhatsApp trigger filters and silence', () => {
  it('accepts a trigger without filters and one with every filter', () => {
    expect(errors({})).toEqual([]);
    expect(
      errors({
        map: { texto: '{{event.text}}' },
        whatsapp: {
          only_unassigned: true,
          tags_any: [1, 2],
          tags_all: [3],
          segments_any: [4],
          keywords: ['precio', 'envío'],
          first_message_only: false,
          hours: { mode: 'outside', days: [1, 2, 3, 4, 5], from: '08:00', to: '18:00' },
          include_opt_out: false,
          debounce_seconds: 15,
          silence: {
            after_human_reply: 'minutes',
            after_human_minutes: 120,
            when_assigned: true,
            keywords: ['asesor'],
          },
        },
      }),
    ).toEqual([]);
  });

  it('rejects the WhatsApp block on any other event', () => {
    const r = validateWorkflowDefinition({
      ...flow({}),
      triggers: [{ kind: 'event', event: 'order.created', whatsapp: { only_unassigned: true } }],
    } as any);
    expect(r.errors.map((e) => e.path)).toContain('triggers[0].whatsapp');
  });

  it('rejects malformed filters (shape only)', () => {
    expect(errors({ whatsapp: 'x' }).join()).toContain('triggers[0].whatsapp');
    expect(errors({ whatsapp: { nope: true } }).join()).toContain('triggers[0].whatsapp.nope');
    expect(errors({ whatsapp: { only_unassigned: 'yes' } }).join()).toContain('only_unassigned');
    expect(errors({ whatsapp: { tags_any: [0] } }).join()).toContain('tags_any');
    expect(errors({ whatsapp: { tags_all: ['vip'] } }).join()).toContain('tags_all');
    expect(errors({ whatsapp: { segments_any: 3 } }).join()).toContain('segments_any');
    expect(errors({ whatsapp: { keywords: [''] } }).join()).toContain('keywords');
    expect(errors({ whatsapp: { keywords: ['x'.repeat(61)] } }).join()).toContain('keywords');
    expect(
      errors({ whatsapp: { only_unassigned: true, assigned_to_user_ids: [7] } }).join(),
    ).toContain('assigned_to_user_ids');
    expect(errors({ whatsapp: { debounce_seconds: 121 } }).join()).toContain('debounce_seconds');
    expect(errors({ whatsapp: { debounce_seconds: 1.5 } }).join()).toContain('debounce_seconds');
  });

  it('rejects malformed business hours', () => {
    const hours = (h: unknown) => errors({ whatsapp: { hours: h } }).join();
    expect(hours({ mode: 'always', days: [1], from: '08:00', to: '18:00' })).toContain('hours');
    expect(hours({ mode: 'inside', days: [], from: '08:00', to: '18:00' })).toContain('hours');
    expect(hours({ mode: 'inside', days: [7], from: '08:00', to: '18:00' })).toContain('hours');
    expect(hours({ mode: 'inside', days: [1], from: '8:00', to: '18:00' })).toContain('hours');
    expect(hours({ mode: 'inside', days: [1], from: '24:00', to: '18:00' })).toContain('hours');
    expect(hours({ mode: 'inside', days: [1], from: '08:00', to: '08:00' })).toContain('hours');
    // Crossing midnight is allowed.
    expect(hours({ mode: 'inside', days: [5, 6], from: '22:00', to: '02:00' })).toBe('');
  });

  it('rejects a malformed silence', () => {
    const silence = (s: unknown) => errors({ whatsapp: { silence: s } }).join();
    expect(silence({ after_human_reply: 'forever' })).toContain('after_human_reply');
    expect(silence({ after_human_minutes: 0 })).toContain('after_human_minutes');
    expect(silence({ after_human_minutes: 10081 })).toContain('after_human_minutes');
    expect(silence({ when_assigned: 1 })).toContain('when_assigned');
    expect(silence({ keywords: 'asesor' })).toContain('silence.keywords');
    expect(silence({ other: 1 })).toContain('silence.other');
    expect(silence({ after_human_reply: 'until_resumed' })).toBe('');
    expect(silence({ after_human_reply: 'off' })).toBe('');
  });
});

describe('QUI-1215 catalog — hand off and end turn (node + AI tool)', () => {
  it('registers both as WhatsApp capabilities usable by the AI', () => {
    const handoff = workflowCapability('vendix.whatsapp.handoff');
    const endTurn = workflowCapability('vendix.whatsapp.end_turn');
    expect(handoff).toMatchObject({
      category: 'communication',
      kind: 'write',
      permission: 'store:crm_inbox:assign',
      idempotency: 'at_most_once',
      ai: { enabled: true, tool_name: 'whatsapp__handoff' },
    });
    expect(endTurn).toMatchObject({
      category: 'communication',
      permission: 'store:crm_inbox:manage',
      idempotency: 'replay_safe',
      ai: { enabled: true, tool_name: 'whatsapp__end_turn' },
    });
  });

  it('accepts them as stage actions with their inputs', () => {
    expect(
      errors({}, [
        {
          action: 'vendix.whatsapp.handoff',
          map: {
            to: { kind: 'role', role_key: 'admin' },
            summary_mode: 'auto',
            customer_message: 'Te atiende una persona del equipo.',
          },
        },
        { action: 'vendix.whatsapp.end_turn', map: { mode: 'silence_minutes', minutes: 30 } },
      ]),
    ).toEqual([]);
  });

  it('rejects an unknown end-turn mode', () => {
    expect(
      errors({}, [{ action: 'vendix.whatsapp.end_turn', map: { mode: 'forever' } }]).join(),
    ).toContain('mode');
  });
});
