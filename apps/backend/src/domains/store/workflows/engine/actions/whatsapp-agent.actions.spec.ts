import { defaultAgentState } from '../../../customers/crm/agent/crm-agent-state.service';
import { WorkflowWhatsappAgentActions } from './whatsapp-agent.actions';
import { WorkflowActionContext, WorkflowActionInputError } from './workflow-action.types';

const STORE = 1;
const CONVERSATION = 5;

function setup(
  over: { conversationId?: number | null; candidates?: number[]; aiStatus?: string; noInbox?: number[] } = {},
) {
  const started =
    over.conversationId === null ? {} : { conversation_id: over.conversationId ?? CONVERSATION };
  const loads: Record<number, number> = { 7: 4, 8: 1 };
  const db = {
    workflow_instance_events: {
      findFirst: jest.fn(async () => ({ payload: { via: 'event', ...started } })),
    },
    crm_conversations: {
      count: jest.fn(async ({ where }: any) => loads[where.assigned_user_id] ?? 0),
    },
    store_users: {
      findMany: jest.fn(async ({ where }: any) =>
        (where.user_id.in as number[])
          .filter((id) => !(over.noInbox ?? []).includes(id))
          .map((user_id) => ({ user_id })),
      ),
    },
    users: { findFirst: jest.fn(async () => ({ first_name: 'Ana', last_name: 'Ruiz' })) },
    crm_messages: {
      findMany: jest.fn(async () => [
        { direction: 'outbound', body: '¿En qué te ayudo?' },
        { direction: 'inbound', body: 'Quiero hablar con un asesor' },
      ]),
    },
  };
  const prisma = { withoutScope: () => db } as any;
  const conversations = {
    assignAsSystem: jest.fn().mockResolvedValue(true),
    addSystemNote: jest.fn().mockResolvedValue(1),
    sendAutomatic: jest.fn().mockResolvedValue(9),
  };
  let state = defaultAgentState(CONVERSATION);
  const agentState = {
    get: jest.fn(async () => state),
    handOff: jest.fn(async (_s: number, _c: number, input: any) => {
      state = { ...state, status: 'handed_off', handoff_summary: input.summary };
      return state;
    }),
    recordTurn: jest.fn(async (_s: number, _c: number, input: any) => {
      state = { ...state, last_instance_id: input.instanceId };
    }),
    silence: jest.fn().mockResolvedValue(undefined),
    pause: jest.fn().mockResolvedValue(undefined),
  };
  const assignment = { resolveUserIds: jest.fn(async () => over.candidates ?? [7, 8]) };
  const ai = {
    run: jest.fn(async () =>
      over.aiStatus === 'skipped_quota'
        ? { status: 'skipped_quota' }
        : { status: 'success', content: ' Cliente pide un asesor. ' },
    ),
  };
  const notifications = { sendToUser: jest.fn().mockResolvedValue({ id: 1 }) };
  const actions = new WorkflowWhatsappAgentActions(
    prisma,
    conversations as any,
    agentState as any,
    assignment as any,
    ai as any,
    notifications as any,
  );
  const ctx = (map: Record<string, unknown>): WorkflowActionContext => ({
    instance: { id: 40, store_id: STORE, definition_id: 3, title: 'Atención WhatsApp' } as any,
    map,
    actingUserId: 2,
    permissions: [],
    asPublisher: (fn) => fn(),
  });
  return { actions, conversations, agentState, assignment, ai, db, ctx, notifications };
}

describe('QUI-1215 · WhatsApp agent actions', () => {
  describe('vendix.whatsapp.handoff', () => {
    it('assigns the least loaded member, leaves the AI summary as a note, tells the customer and stops the AI', async () => {
      const { actions, conversations, agentState, ai, ctx } = setup();
      const result = await actions.handlers['vendix.whatsapp.handoff']!(
        ctx({ to: { kind: 'role', role_key: 'admin' }, customer_message: 'Ya te atiende una persona.' }),
      );
      expect(result).toEqual({ record_id: CONVERSATION });
      expect(conversations.assignAsSystem).toHaveBeenCalledWith(CONVERSATION, 8, 2);
      expect(ai.run).toHaveBeenCalledWith(
        expect.objectContaining({ appKey: 'workflow_wa_agent', purpose: 'wa_agent', instanceId: 40, definitionId: 3 }),
      );
      expect(conversations.addSystemNote).toHaveBeenCalledWith(
        CONVERSATION,
        'La IA pasó el chat a Ana Ruiz. Resumen:\nCliente pide un asesor.',
      );
      expect(conversations.sendAutomatic).toHaveBeenCalledWith(CONVERSATION, 'Ya te atiende una persona.', {
        origin_name: 'Atención WhatsApp',
      });
      expect(agentState.handOff).toHaveBeenCalledWith(STORE, CONVERSATION, {
        summary: 'Cliente pide un asesor.',
        toUserId: 8,
      });
    });

    it('uses the summary written by the AI tool and spends no tokens; without destination it stays for the team', async () => {
      const { actions, conversations, ai, agentState, ctx } = setup();
      await actions.handlers['vendix.whatsapp.handoff']!(ctx({ summary: 'Quiere factura del pedido 12' }));
      expect(ai.run).not.toHaveBeenCalled();
      expect(conversations.assignAsSystem).not.toHaveBeenCalled();
      expect(conversations.addSystemNote).toHaveBeenCalledWith(
        CONVERSATION,
        'La IA pasó el chat al equipo. Resumen:\nQuiere factura del pedido 12',
      );
      expect(conversations.sendAutomatic).not.toHaveBeenCalled();
      expect(agentState.handOff).toHaveBeenCalledWith(STORE, CONVERSATION, {
        summary: 'Quiere factura del pedido 12',
        toUserId: null,
      });
    });

    it('without tokens or with summary off still hands the chat over, without summary', async () => {
      const noTokens = setup({ aiStatus: 'skipped_quota', candidates: [7] });
      await noTokens.actions.handlers['vendix.whatsapp.handoff']!(noTokens.ctx({ to: { kind: 'user', user_id: 7 } }));
      expect(noTokens.agentState.handOff).toHaveBeenCalledWith(STORE, CONVERSATION, { summary: null, toUserId: 7 });

      const off = setup({ candidates: [7] });
      await off.actions.handlers['vendix.whatsapp.handoff']!(off.ctx({ summary_mode: 'none', summary: 'x' }));
      expect(off.ai.run).not.toHaveBeenCalled();
      expect(off.agentState.handOff).toHaveBeenCalledWith(STORE, CONVERSATION, { summary: null, toUserId: null });
    });

    it('tells the assignee in the bell, with a link to the chat; nobody when it stays for the team (review r1 H8)', async () => {
      const toAna = setup({ candidates: [7] });
      await toAna.actions.handlers['vendix.whatsapp.handoff']!(toAna.ctx({ to: { kind: 'user', user_id: 7 }, summary: 'x' }));
      expect(toAna.notifications.sendToUser).toHaveBeenCalledWith(
        STORE,
        7,
        'workflow_task',
        'Te pasaron un chat de WhatsApp',
        expect.stringContaining('«Atención WhatsApp»'),
        { kind: 'workflow_whatsapp_handoff', conversation_id: CONVERSATION, url: '/admin/customers/inbox?c=5' },
      );

      const team = setup();
      await team.actions.handlers['vendix.whatsapp.handoff']!(team.ctx({ summary: 'x' }));
      expect(team.notifications.sendToUser).not.toHaveBeenCalled();

      // A failed notification never undoes the hand-off.
      const failing = setup({ candidates: [7] });
      failing.notifications.sendToUser.mockRejectedValueOnce(new Error('bell down'));
      await expect(
        failing.actions.handlers['vendix.whatsapp.handoff']!(failing.ctx({ to: { kind: 'user', user_id: 7 }, summary: 'x' })),
      ).resolves.toEqual({ record_id: CONVERSATION });
    });

    it('stops the AI before touching the chat; a failed notice to the customer does not fail the hand-off (review r1 H3)', async () => {
      const queueDown = setup({ candidates: [7] });
      queueDown.conversations.sendAutomatic.mockRejectedValueOnce(new Error('CRM_INBOX_004'));
      await expect(
        queueDown.actions.handlers['vendix.whatsapp.handoff']!(
          queueDown.ctx({ to: { kind: 'user', user_id: 7 }, summary: 'x', customer_message: 'Ya te atiende una persona.' }),
        ),
      ).resolves.toEqual({ record_id: CONVERSATION });
      expect(queueDown.agentState.handOff).toHaveBeenCalled();
      // QUI-1547: the person learns that the customer was not told.
      expect(queueDown.conversations.addSystemNote).toHaveBeenCalledTimes(2);
      expect(queueDown.conversations.addSystemNote).toHaveBeenLastCalledWith(CONVERSATION, expect.stringContaining('no se pudo enviar'));

      // The assignment fails (person no longer active): the AI is already quiet.
      const broken = setup({ candidates: [7] });
      broken.conversations.assignAsSystem.mockRejectedValueOnce(new Error('CRM_INBOX_002'));
      await expect(
        broken.actions.handlers['vendix.whatsapp.handoff']!(broken.ctx({ to: { kind: 'user', user_id: 7 }, summary: 'x' })),
      ).rejects.toThrow('CRM_INBOX_002');
      expect(broken.agentState.handOff).toHaveBeenCalledWith(STORE, CONVERSATION, { summary: 'x', toUserId: 7 });
      expect(broken.agentState.recordTurn).toHaveBeenCalledWith(STORE, CONVERSATION, { definitionId: 3, instanceId: 40 });
      expect(broken.agentState.handOff.mock.invocationCallOrder[0]).toBeLessThan(
        broken.conversations.assignAsSystem.mock.invocationCallOrder[0],
      );
    });

    it('a role with a member without inbox access hands the chat to the member who can open it (review r2 H1)', async () => {
      // 9 has no inbox access and no open chats; 8 has access and 1 open chat.
      const { actions, conversations, agentState, db, ctx } = setup({ candidates: [9, 8], noInbox: [9] });
      await actions.handlers['vendix.whatsapp.handoff']!(ctx({ to: { kind: 'role', role_key: 'ventas' }, summary: 'Pide asesor' }));
      expect(db.store_users.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ store_id: STORE, user_id: { in: [9, 8] } }),
        }),
      );
      expect(conversations.assignAsSystem).toHaveBeenCalledWith(CONVERSATION, 8, 2);
      expect(agentState.handOff).toHaveBeenCalledWith(STORE, CONVERSATION, { summary: 'Pide asesor', toUserId: 8 });
      expect(conversations.addSystemNote).toHaveBeenCalledWith(CONVERSATION, 'La IA pasó el chat a Ana Ruiz. Resumen:\nPide asesor');

      // Nobody in the role can open the inbox: the chat stays for the team, with the note.
      const none = setup({ candidates: [9], noInbox: [9] });
      await expect(
        none.actions.handlers['vendix.whatsapp.handoff']!(none.ctx({ to: { kind: 'role', role_key: 'ventas' }, summary: 'Pide asesor' })),
      ).resolves.toEqual({ record_id: CONVERSATION });
      expect(none.conversations.assignAsSystem).not.toHaveBeenCalled();
      expect(none.agentState.handOff).toHaveBeenCalledWith(STORE, CONVERSATION, { summary: 'Pide asesor', toUserId: null });
      expect(none.conversations.addSystemNote).toHaveBeenCalledWith(CONVERSATION, 'La IA pasó el chat al equipo. Resumen:\nPide asesor');
      expect(none.notifications.sendToUser).not.toHaveBeenCalled();
    });

    it('a repeated run of the same request does not assign nor note twice', async () => {
      const { actions, conversations, ctx } = setup();
      const handoff = actions.handlers['vendix.whatsapp.handoff']!;
      await handoff(ctx({ summary: 'Resumen' }));
      await handoff(ctx({ summary: 'Resumen' }));
      expect(conversations.addSystemNote).toHaveBeenCalledTimes(1);
    });

    it('fails without retry when the request did not start from a WhatsApp chat', async () => {
      const { actions, conversations, ctx } = setup({ conversationId: null });
      await expect(actions.handlers['vendix.whatsapp.handoff']!(ctx({}))).rejects.toBeInstanceOf(
        WorkflowActionInputError,
      );
      expect(conversations.addSystemNote).not.toHaveBeenCalled();
    });

    it('reads the chat from the request in its store, never from the inputs', async () => {
      const { actions, db, agentState, ctx } = setup();
      await actions.handlers['vendix.whatsapp.handoff']!(ctx({ conversation_id: 999, summary: 'x' }));
      expect(db.workflow_instance_events.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({ where: { store_id: STORE, instance_id: 40, type: 'started' } }),
      );
      expect(agentState.handOff.mock.calls[0][1]).toBe(CONVERSATION);
    });
  });

  describe('vendix.whatsapp.end_turn', () => {
    it('waits for the next message by default (state untouched)', async () => {
      const { actions, agentState, ctx } = setup();
      await actions.handlers['vendix.whatsapp.end_turn']!(ctx({}));
      expect(agentState.silence).not.toHaveBeenCalled();
      expect(agentState.pause).not.toHaveBeenCalled();
      expect(agentState.recordTurn).toHaveBeenCalledWith(STORE, CONVERSATION, { definitionId: 3, instanceId: 40 });
    });

    it('keeps quiet the given minutes or until a person resumes', async () => {
      const { actions, agentState, ctx } = setup();
      const before = Date.now();
      await actions.handlers['vendix.whatsapp.end_turn']!(ctx({ mode: 'silence_minutes', minutes: '30' }));
      const until = agentState.silence.mock.calls[0][2] as Date;
      expect(until.getTime()).toBeGreaterThanOrEqual(before + 30 * 60_000);
      expect(until.getTime()).toBeLessThan(before + 31 * 60_000);
      await actions.handlers['vendix.whatsapp.end_turn']!(ctx({ mode: 'until_resumed' }));
      expect(agentState.pause).toHaveBeenCalledWith(STORE, CONVERSATION, { reason: 'end_turn' });
    });

    it('rejects an unknown mode', async () => {
      const { actions, ctx } = setup();
      await expect(actions.handlers['vendix.whatsapp.end_turn']!(ctx({ mode: 'forever' }))).rejects.toBeInstanceOf(
        WorkflowActionInputError,
      );
    });
  });
});
