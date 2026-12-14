import { WORKFLOW_SCHEMA_V1, WorkflowWhatsappTriggerDef } from '@common/workflows/contract';
import { defaultAgentState } from '../../customers/crm/agent/crm-agent-state.service';
import {
  WhatsappChatFacts,
  WhatsappTriggerCandidate,
  WorkflowWhatsappTriggerService,
  chatMatches,
  decide,
  hasKeyword,
  insideHours,
  silenceReason,
} from './workflow-whatsapp-trigger.service';

const NOW = new Date('2026-12-14T15:00:00Z'); // Monday 10:00 in Bogotá

const chat = (over: Partial<WhatsappChatFacts> = {}): WhatsappChatFacts => ({
  text: 'Hola, ¿tienen envío a Medellín?',
  is_first_message: false,
  is_opt_out: false,
  assigned_user_id: null,
  tag_ids: [1],
  segment_ids: [7],
  agent: defaultAgentState(10),
  now: NOW,
  time_zone: 'America/Bogota',
  ...over,
});

const candidate = (
  id: number,
  whatsapp: WorkflowWhatsappTriggerDef | undefined,
  trigger_priority: number | null = null,
): WhatsappTriggerCandidate => ({
  id,
  trigger_priority,
  definition: {
    schema: WORKFLOW_SCHEMA_V1,
    key: `f${id}`,
    name: `Flujo ${id}`,
    fields: [],
    stages: [],
    triggers: [{ kind: 'event', event: 'whatsapp.message_received', ...(whatsapp ? { whatsapp } : {}) }],
  },
});

describe('QUI-1215 · WhatsApp trigger — in which chats the flow acts', () => {
  it('without filters acts on any chat, but never on a STOP unless asked', () => {
    expect(chatMatches({}, chat())).toBe(true);
    expect(chatMatches({}, chat({ is_opt_out: true }))).toBe(false);
    expect(chatMatches({ include_opt_out: true }, chat({ is_opt_out: true }))).toBe(true);
  });

  it('unassigned, assigned to and first message', () => {
    expect(chatMatches({ only_unassigned: true }, chat({ assigned_user_id: 5 }))).toBe(false);
    expect(chatMatches({ only_unassigned: true }, chat())).toBe(true);
    expect(chatMatches({ assigned_to_user_ids: [5] }, chat({ assigned_user_id: 5 }))).toBe(true);
    expect(chatMatches({ assigned_to_user_ids: [5] }, chat({ assigned_user_id: 6 }))).toBe(false);
    expect(chatMatches({ assigned_to_user_ids: [5] }, chat())).toBe(false);
    expect(chatMatches({ first_message_only: true }, chat())).toBe(false);
    expect(chatMatches({ first_message_only: true }, chat({ is_first_message: true }))).toBe(true);
  });

  it('keywords ignore case and accents', () => {
    expect(hasKeyword('Quiero hablar con un ASESOR', ['asesór'])).toBe(true);
    expect(chatMatches({ keywords: ['envio'] }, chat())).toBe(true);
    expect(chatMatches({ keywords: ['precio', 'factura'] }, chat())).toBe(false);
  });

  it('keywords match whole words or phrases, never inside another word (review r1 H4)', () => {
    expect(hasKeyword('Mi nombre es Ana', ['no'])).toBe(false);
    expect(hasKeyword('El sistema falla', ['si'])).toBe(false);
    expect(hasKeyword('Soy trabajador', ['baja'])).toBe(false);
    expect(hasKeyword('No, gracias', ['no'])).toBe(true);
    expect(hasKeyword('¿Precio del envío?', ['precio del envio'])).toBe(true);
    expect(hasKeyword('precio-envio', ['precio envio'])).toBe(true);
    expect(hasKeyword('Quiero darme de BAJA.', ['baja'])).toBe(true);
    expect(hasKeyword('Necesito un asesor', ['  '])).toBe(false);
    // A silence keyword inside another word does not pause the chat.
    expect(
      decide([candidate(1, { silence: { keywords: ['no'] } })], chat({ text: 'Mi nombre es Ana' })),
    ).toMatchObject({ kind: 'start' });
  });

  it('tags (any / all) and segments of the linked customer; a chat without customer never matches them', () => {
    expect(chatMatches({ tags_any: [1, 2] }, chat())).toBe(true);
    expect(chatMatches({ tags_any: [2] }, chat())).toBe(false);
    expect(chatMatches({ tags_all: [1, 2] }, chat({ tag_ids: [1, 2, 3] }))).toBe(true);
    expect(chatMatches({ tags_all: [1, 2] }, chat())).toBe(false);
    expect(chatMatches({ segments_any: [7] }, chat())).toBe(true);
    expect(chatMatches({ segments_any: [8] }, chat())).toBe(false);
    const anonymous = chat({ tag_ids: null, segment_ids: null });
    expect(chatMatches({ tags_any: [1] }, anonymous)).toBe(false);
    expect(chatMatches({ segments_any: [7] }, anonymous)).toBe(false);
  });

  it('business hours in the store time zone, inside or outside, crossing midnight', () => {
    const weekdays = { days: [1, 2, 3, 4, 5], from: '08:00', to: '18:00' };
    expect(insideHours({ mode: 'inside', ...weekdays }, NOW, 'America/Bogota')).toBe(true);
    // 10:00 UTC would be inside; in Bogotá it is 05:00.
    const early = new Date('2026-12-14T10:00:00Z');
    expect(insideHours({ mode: 'inside', ...weekdays }, early, 'America/Bogota')).toBe(false);
    expect(chatMatches({ hours: { mode: 'outside', ...weekdays } }, chat())).toBe(false);
    expect(chatMatches({ hours: { mode: 'outside', ...weekdays } }, chat({ now: early }))).toBe(true);
    // Sunday (0) 23:30 → Monday 01:30 belongs to the night that started on Sunday.
    const night = { mode: 'inside' as const, days: [0], from: '22:00', to: '02:00' };
    expect(insideHours(night, new Date('2026-12-14T04:30:00Z'), 'America/Bogota')).toBe(true); // Sun 23:30
    expect(insideHours(night, new Date('2026-12-14T06:30:00Z'), 'America/Bogota')).toBe(true); // Mon 01:30
    expect(insideHours(night, new Date('2026-12-15T06:30:00Z'), 'America/Bogota')).toBe(false); // Tue 01:30
  });
});

describe('QUI-1215 · WhatsApp trigger — when the AI keeps quiet', () => {
  const agent = (over: Partial<ReturnType<typeof defaultAgentState>>) => ({ ...defaultAgentState(10), ...over });

  it('a paused, handed-off or silenced chat is quiet for every flow', () => {
    expect(silenceReason({}, chat({ agent: agent({ status: 'paused' }) }))).toBe('paused');
    expect(silenceReason({}, chat({ agent: agent({ status: 'handed_off' }) }))).toBe('handed_off');
    expect(
      silenceReason({}, chat({ agent: agent({ silenced_until: new Date(NOW.getTime() + 60_000) }) })),
    ).toBe('silenced');
    expect(
      silenceReason({}, chat({ agent: agent({ silenced_until: new Date(NOW.getTime() - 60_000) }) })),
    ).toBeNull();
  });

  it('after a person writes: 120 minutes by default, configurable, off or until resumed', () => {
    const replied = (minutesAgo: number) =>
      agent({ human_replied_at: new Date(NOW.getTime() - minutesAgo * 60_000) });
    expect(silenceReason({}, chat({ agent: replied(30) }))).toBe('human_replied');
    expect(silenceReason({}, chat({ agent: replied(130) }))).toBeNull();
    const tenMinutes = { silence: { after_human_reply: 'minutes' as const, after_human_minutes: 10 } };
    expect(silenceReason(tenMinutes, chat({ agent: replied(30) }))).toBeNull();
    expect(silenceReason({ silence: { after_human_reply: 'off' } }, chat({ agent: replied(1) }))).toBeNull();
    const untilResumed = { silence: { after_human_reply: 'until_resumed' as const } };
    expect(silenceReason(untilResumed, chat({ agent: replied(5000) }))).toBe('human_replied');
    expect(
      silenceReason(
        untilResumed,
        chat({ agent: { ...replied(5000), resumed_at: new Date(NOW.getTime() - 60_000) } }),
      ),
    ).toBeNull();
  });

  it('keeps quiet while the chat is assigned, when the flow asks', () => {
    expect(silenceReason({ silence: { when_assigned: true } }, chat({ assigned_user_id: 5 }))).toBe('assigned');
    expect(silenceReason({}, chat({ assigned_user_id: 5 }))).toBeNull();
  });
});

describe('QUI-1215 · WhatsApp trigger — only one flow acts (P4 A)', () => {
  it('the first by the owner order whose filters hold; unset priority goes last, then the oldest', () => {
    const flows = [
      candidate(3, { keywords: ['envio'] }, null),
      candidate(2, { keywords: ['envio'] }, 2),
      candidate(1, { keywords: ['factura'] }, 1),
      candidate(4, {}, null),
    ];
    expect(decide(flows, chat())).toEqual({ kind: 'start', definition_id: 2, debounce_seconds: 0, silence: {} });
    expect(decide([candidate(9, {}), candidate(4, {})], chat())).toMatchObject({ definition_id: 4 });
  });

  it('carries the debounce of the chosen flow and skips when nothing matches', () => {
    expect(decide([candidate(1, { debounce_seconds: 20 })], chat())).toEqual({
      kind: 'start',
      definition_id: 1,
      debounce_seconds: 20,
      silence: {},
    });
    expect(decide([candidate(1, { only_unassigned: true })], chat({ assigned_user_id: 5 }))).toEqual({
      kind: 'skip',
      reason: 'no_flow_matches',
    });
  });

  it('a silence keyword pauses the chat; the silence of the chosen flow keeps the others quiet', () => {
    expect(
      decide([candidate(1, { silence: { keywords: ['asesor'] } })], chat({ text: 'Quiero un asesor' })),
    ).toEqual({ kind: 'pause', reason: 'keyword', definition_id: 1 });
    const flows = [candidate(1, { silence: { when_assigned: true } }, 1), candidate(2, {}, 2)];
    expect(decide(flows, chat({ assigned_user_id: 5 }))).toEqual({ kind: 'skip', reason: 'assigned' });
  });
});

describe('WorkflowWhatsappTriggerService', () => {
  const setup = (
    over: {
      conversation?: Record<string, unknown> | null;
      tags?: number[];
      newer?: boolean;
      /** Message of the latest queued turn of the chat (default: the newer one, 99). */
      latestTurnMessage?: number | null;
    } = {},
  ) => {
    const db = {
      crm_conversations: {
        findFirst: jest.fn(async () =>
          over.conversation === null ? null : { id: 10, customer_id: 4, assigned_user_id: null, ...over.conversation },
        ),
      },
      crm_customer_tags: {
        findMany: jest.fn(async () => (over.tags ?? [1]).map((tag_id) => ({ tag_id }))),
      },
      crm_messages: { findFirst: jest.fn(async () => (over.newer ? { id: 99 } : null)) },
      stores: { findFirst: jest.fn(async () => ({ timezone: 'America/Bogota' })) },
      workflow_outbox: {
        findFirst: jest.fn(async () => {
          const id = over.latestTurnMessage === undefined ? 99 : over.latestTurnMessage;
          return id === null ? null : { payload: { event_context: { conversation_id: 10, message_id: id } } };
        }),
      },
    };
    const prisma = { withoutScope: () => db } as any;
    let state = defaultAgentState(10);
    const agentState = {
      get: jest.fn(async () => state),
      pause: jest.fn(async () => {
        state = { ...state, status: 'paused' };
        return state;
      }),
    };
    const segments = {
      membershipsOf: jest.fn(async () => [{ customer_id: 4, tags: [{ id: 1 }], segments: [{ id: 7 }] }]),
    };
    const service = new WorkflowWhatsappTriggerService(prisma, agentState as any, segments as any);
    return { service, db, agentState, segments, setState: (s: typeof state) => (state = s) };
  };
  const ctx = { message_id: 50, conversation_id: 10, customer_id: 4, text: 'precio', is_first_message: false, is_opt_out: false };

  it('reads tags of the linked customer only when a flow filters by them, and segments through the CRM rules', async () => {
    const { service, db, segments } = setup();
    expect(await service.select(1, ctx, [candidate(1, {})])).toMatchObject({ kind: 'start' });
    expect(db.crm_customer_tags.findMany).not.toHaveBeenCalled();
    expect(await service.select(1, ctx, [candidate(1, { tags_any: [1] })])).toMatchObject({ kind: 'start' });
    expect(db.crm_customer_tags.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { store_id: 1, customer_id: 4 } }),
    );
    expect(await service.select(1, ctx, [candidate(1, { segments_any: [7] })])).toMatchObject({ kind: 'start' });
    expect(segments.membershipsOf).toHaveBeenCalledWith([4]);
  });

  it('looks the chat up in the store of the event and skips a chat of another store', async () => {
    const { service, db } = setup({ conversation: null });
    expect(await service.select(1, ctx, [candidate(1, {})])).toEqual({ kind: 'skip', reason: 'conversation_not_found' });
    expect(db.crm_conversations.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 10, store_id: 1 } }),
    );
  });

  it('a silence keyword pauses the AI of the chat', async () => {
    const { service, agentState } = setup();
    const decision = await service.select(1, { ...ctx, text: 'Necesito un asesor' }, [
      candidate(1, { silence: { keywords: ['asesor'] } }),
    ]);
    expect(decision.kind).toBe('pause');
    expect(agentState.pause).toHaveBeenCalledWith(1, 10, { reason: 'keyword' });
  });

  it('right before the turn: not due if a person paused meanwhile or a newer message arrived (debounce)', async () => {
    const paused = setup();
    paused.setState({ ...defaultAgentState(10), status: 'paused' });
    expect(await paused.service.stillDue(1, ctx, false)).toEqual({ due: false, reason: 'paused' });

    const burst = setup({ newer: true });
    expect(await burst.service.stillDue(1, ctx, true)).toEqual({ due: false, reason: 'newer_message' });
    expect(burst.db.crm_messages.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { store_id: 1, conversation_id: 10, direction: 'inbound', id: { gt: 50 } },
      }),
    );
    // Without debounce a newer message does not cancel this turn.
    expect(await burst.service.stillDue(1, ctx, false)).toEqual({ due: true });
  });

  it('debounce: a newer message that started no turn does not leave the burst unanswered (review r2 H4)', async () => {
    // The newer message matched no flow: the latest queued turn is this one.
    const own = setup({ newer: true, latestTurnMessage: 50 });
    expect(await own.service.stillDue(1, ctx, true)).toEqual({ due: true });
    expect(own.db.workflow_outbox.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          store_id: 1,
          kind: 'start_instance',
          payload: { path: ['event_context', 'conversation_id'], equals: 10 },
        },
        orderBy: { id: 'desc' },
      }),
    );
    const none = setup({ newer: true, latestTurnMessage: null });
    expect(await none.service.stillDue(1, ctx, true)).toEqual({ due: true });
    // The newer message queued its own turn: this one yields.
    const yields = setup({ newer: true, latestTurnMessage: 99 });
    expect(await yields.service.stillDue(1, ctx, true)).toEqual({ due: false, reason: 'newer_message' });
  });

  it('right before the turn: a person who wrote or took the chat during the debounce keeps the AI quiet (review r1 H2)', async () => {
    const replied = setup();
    replied.setState({ ...defaultAgentState(10), human_replied_at: new Date(Date.now() - 30_000) });
    expect(await replied.service.stillDue(1, ctx, true, {})).toEqual({ due: false, reason: 'human_replied' });
    // The chosen flow said a person writing does not silence it.
    expect(await replied.service.stillDue(1, ctx, true, { after_human_reply: 'off' })).toEqual({ due: true });

    const taken = setup({ conversation: { assigned_user_id: 8 } });
    expect(await taken.service.stillDue(1, ctx, true, { when_assigned: true })).toEqual({
      due: false,
      reason: 'assigned',
    });
    expect(await taken.service.stillDue(1, ctx, true, {})).toEqual({ due: true });
    expect(taken.db.crm_conversations.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 10, store_id: 1 } }),
    );

    const gone = setup({ conversation: null });
    expect(await gone.service.stillDue(1, ctx, true, {})).toEqual({ due: false, reason: 'conversation_not_found' });
  });
});
