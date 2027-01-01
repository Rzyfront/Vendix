import { RequestContextService } from '@common/context/request-context.service';
import { defaultAgentState } from '../../customers/crm/agent/crm-agent-state.service';
import { systemIdempotencyKey } from '../engine/workflow-idempotency';
import { agentResultEs } from './workflow-whatsapp-diagnosis.texts';
import { WorkflowWhatsappDiagnosisService } from './workflow-whatsapp-diagnosis.service';

const flow = (whatsapp: object) => ({
  triggers: [{ kind: 'event', event: 'whatsapp.message_received', whatsapp }],
  stages: [],
});
const definitionRow = (id: number, name: string, extra: object = {}) => ({
  id,
  name,
  status: 'active',
  is_enabled: true,
  trigger_priority: id,
  published_version_id: id * 10,
  draft_definition: null,
  ...extra,
});

function build(options: { agent?: object; outbox?: any[] } = {}) {
  const writes = jest.fn();
  const prisma: any = {
    workflow_definitions: {
      findMany: jest.fn().mockResolvedValue([
        definitionRow(1, 'Ventas', {}),
        definitionRow(2, 'Soporte'),
        definitionRow(3, 'Pausado', { is_enabled: false }),
      ]),
    },
    workflow_versions: {
      findMany: jest.fn().mockResolvedValue([
        { id: 10, definition: flow({ keywords: ['comprar'], only_unassigned: true }) },
        { id: 20, definition: flow({}) },
        { id: 30, definition: flow({}) },
      ]),
    },
    crm_conversations: {
      findFirst: jest.fn().mockResolvedValue({ id: 7, customer_id: null, assigned_user_id: 99 }),
      findMany: jest.fn().mockResolvedValue([{ id: 7 }]),
    },
    crm_messages: {
      findMany: jest.fn().mockResolvedValue([
        { id: 100, conversation_id: 7, body: 'hola, mi número es 3001234567', created_at: new Date('2026-12-30T15:00:00Z') },
      ]),
      findFirst: jest.fn().mockResolvedValue(null),
    },
    workflow_outbox: {
      findMany: jest.fn().mockImplementation(async ({ where }) =>
        where.kind === 'start_instance' ? (options.outbox ?? []) : [],
      ),
    },
    workflow_instance_events: {
      findFirst: jest.fn().mockImplementation(async ({ where }) =>
        where.idempotency_key
          ? where.idempotency_key === systemIdempotencyKey('abc')
            ? { instance_id: 55 }
            : null
          : { payload: { outcome: 'limit', reason: 'no_tokens' } },
      ),
    },
    workflow_instances: { findFirst: jest.fn().mockResolvedValue({ id: 55, reference: 'FLU-000055', status: 'active' }) },
    crm_customer_tags: { findMany: jest.fn().mockResolvedValue([]) },
    withoutScope: () => ({ stores: { findFirst: jest.fn().mockResolvedValue({ timezone: 'America/Bogota' }) } }),
    $transaction: writes,
  };
  const agentState: any = {
    get: jest.fn().mockResolvedValue({ ...defaultAgentState(7), ...options.agent }),
    pause: writes,
  };
  const access: any = { visibleDefinitionsWhere: jest.fn().mockResolvedValue(null) };
  return { prisma, writes, service: new WorkflowWhatsappDiagnosisService(prisma, agentState, access) };
}

const as = <T>(permissions: string[], run: () => Promise<T>) =>
  RequestContextService.run(
    { store_id: 1, organization_id: 1, user_id: 5, permissions, is_owner: false, is_super_admin: false } as any,
    run,
  );
const ALL = ['store:crm_inbox:read', 'store:crm_inbox:assign'];

describe('WorkflowWhatsappDiagnosisService', () => {
  it('tells the endings of QUI-1547 in words, never with their code', () => {
    expect(agentResultEs({ outcome: 'replied', reason: 'template_sent' })?.text).toBe(
      'Respondió: se envió una plantilla aprobada.',
    );
    expect(agentResultEs({ outcome: 'handoff', reason: 'closing_failed' })?.text).toBe(
      'Pasó el chat a una persona: no se pudo crear lo que pidió el cliente.',
    );
  });

  it('says which filter did not hold, which flow would act, and changes nothing', async () => {
    const { service, writes, prisma } = build();
    const out: any = await as(ALL, () => service.diagnose());

    const [message] = out.messages;
    expect(message.flows[0].failed_filters).toEqual([
      'Solo actúa en chats sin asignar y este tiene responsable.',
      'El mensaje no tiene ninguna de las palabras: comprar.',
    ]);
    expect(message.flows[1].result).toMatch(/respondería/);
    expect(message.would_act).toBe(2);
    expect(message.flows[2]).toMatchObject({ name: 'Pausado', state: 'pausado' });
    expect(message.excerpt).toBe('hola, mi número es [número]');
    expect(JSON.stringify(out)).not.toContain('3001234567');
    expect(message.started).toBe(false);
    expect(writes).not.toHaveBeenCalled();
    for (const table of ['workflow_definitions', 'workflow_versions', 'crm_messages', 'workflow_outbox']) {
      const call = prisma[table].findMany.mock.calls[0][0];
      expect(call.where.store_id).toBe(1);
    }
  });

  it('explains a quiet chat and how the AI turn of the message ended', async () => {
    const { service } = build({
      agent: { status: 'paused' },
      outbox: [
        { status: 'done', last_error: null, payload: { definition_id: 2, idempotency_key: 'abc', event_context: { message_id: 100, conversation_id: 7 } } },
        { status: 'dead', last_error: 'boom', payload: { definition_id: 2, idempotency_key: 'zzz', event_context: { message_id: 100, conversation_id: 7 } } },
        { status: 'dead', last_error: 'otro mensaje', payload: { definition_id: 2, event_context: { message_id: 1 } } },
      ],
    });
    const out: any = await as(ALL, () => service.diagnose({ message_id: 100 }));

    const [message] = out.messages;
    expect(message.flows[1].result).toMatch(/calla: la IA está pausada/);
    expect(message.would_act).toBeNull();
    expect(message.executions).toHaveLength(2);
    expect(message.executions[0]).toMatchObject({
      reference: 'FLU-000055',
      ai_result: 'No respondió por un límite: no quedan créditos de IA.',
    });
    expect(message.executions[1].error).toBe('No arrancó: boom.');
  });

  it('without the inbox permission returns no messages and refuses the phone search (review r21 M9)', async () => {
    const { service, prisma } = build();
    const out: any = await as(['store:workflows:read'], () => service.diagnose());
    expect(out.messages).toEqual([]);
    expect(out.message_problem).toMatch(/permiso/);
    expect(prisma.crm_messages.findMany).not.toHaveBeenCalled();
    const refused: any = await as(['store:workflows:read'], () => service.diagnose({ phone: '3001234567' }));
    expect(refused.error).toMatch(/permiso/);
  });

  it('hides restricted workflow executions and other advisors conversations (review r21 M9)', async () => {
    const { service, prisma } = build({
      outbox: [
        { status: 'done', last_error: null, payload: { definition_id: 2, idempotency_key: 'abc', event_context: { message_id: 100, conversation_id: 7 } } },
        { status: 'dead', last_error: 'secret', payload: { definition_id: 99, idempotency_key: 'hidden', event_context: { message_id: 100, conversation_id: 7 } } },
      ],
    });
    // Restricted flow #99 is excluded from visibleDefinitionsWhere (notIn): never leaked in executions.
    (service as any).access.visibleDefinitionsWhere.mockResolvedValue({ id: { notIn: [99] } });
    const withAllInbox: any = await as(ALL, () => service.diagnose({ message_id: 100 }));
    expect(withAllInbox.messages[0].executions.map((e: any) => e.definition_id)).toEqual([2]);

    // Advisor (user 5) without store:crm_inbox:assign cannot see conversation 7 assigned to user 99.
    prisma.crm_conversations.findMany.mockResolvedValueOnce([]);
    const advisor: any = await as(['store:workflows:read', 'store:crm_inbox:read'], () =>
      service.diagnose({ conversation_id: 7 }),
    );
    expect(prisma.crm_conversations.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ store_id: 1, assigned_user_id: 5, id: 7 }),
      }),
    );
    expect(advisor.messages).toEqual([]);
  });
});
