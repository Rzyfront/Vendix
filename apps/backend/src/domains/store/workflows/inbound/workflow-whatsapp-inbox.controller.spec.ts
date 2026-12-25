import { RequestContextService } from '@common/context/request-context.service';
import { WorkflowWhatsappInboxController } from './workflow-whatsapp-inbox.controller';

const STORE = 1;

function setup(conversation: Record<string, unknown> | null = { id: 5 }) {
  // One row per open call; the request 41 holds two.
  const db = {
    $queryRaw: jest.fn(async () => [
      { conversation_id: 5, instance_id: 41, call_key: 'a' },
      { conversation_id: 5, instance_id: 40, call_key: 'b' },
      { conversation_id: 5, instance_id: 41, call_key: 'c' },
    ]),
  };
  const prisma = {
    crm_conversations: { findFirst: jest.fn(async () => conversation) },
    withoutScope: () => db,
  };
  const call = (instance: number, at: string) => ({
    call_key: `k${instance}`,
    instance_id: instance,
    requested_at: new Date(at),
    can_decide: true,
  });
  const toolCalls = {
    listPending: jest.fn(async (id: number) =>
      id === 40 ? [call(40, '2026-12-14T10:05:00Z')] : [call(41, '2026-12-14T10:01:00Z')],
    ),
    confirmPending: jest.fn(async () => ({ status: 'done', record_id: 9 })),
    rejectPending: jest.fn(async () => ({ status: 'rejected', call_key: 'k40' })),
  };
  const response = { success: jest.fn((data: unknown) => ({ data })) };
  const controller = new WorkflowWhatsappInboxController(prisma as any, toolCalls as any, response as any);
  return { controller, prisma, db, toolCalls };
}

function as(permissions: string[], user = 3, extra: Record<string, unknown> = {}) {
  jest.spyOn(RequestContextService, 'getContext').mockReturnValue({
    store_id: STORE,
    user_id: user,
    permissions,
    is_owner: false,
    is_super_admin: false,
    ...extra,
  } as never);
}

describe('QUI-1215 · approvals of the AI from the WhatsApp inbox (P1 A)', () => {
  afterEach(() => jest.restoreAllMocks());

  it('lists the pending calls of every request of the chat holding one (active or recently completed), oldest first', async () => {
    const { controller, db, toolCalls } = setup();
    as(['store:crm_inbox:read', 'store:crm_inbox:assign']);
    const res: any = await controller.pending(5);
    expect(res.data.map((c: any) => c.instance_id)).toEqual([41, 40]);
    // Review r1 H5: the requests come from the open calls of the chat (any
    // number of messages), scoped to the store and the chat; each one once.
    const sql = (db.$queryRaw.mock.calls[0] as unknown as [{ sql: string; values: unknown[] }])[0];
    expect(sql.sql).toContain("p.type = 'ai_tool_call_pending'");
    expect(sql.values).toContain(STORE);
    expect(sql.values).toContainEqual(['5']);
    expect(toolCalls.listPending).toHaveBeenCalledTimes(2);
    expect(toolCalls.listPending).toHaveBeenCalledWith(40, {
      userId: 3,
      permissions: ['store:crm_inbox:read', 'store:crm_inbox:assign'],
      isOwner: false,
    });
  });

  it('a seller only reaches the chats assigned to them (404 otherwise)', async () => {
    const { controller, prisma, toolCalls } = setup(null);
    as(['store:crm_inbox:read']);
    await expect(controller.pending(5)).rejects.toMatchObject({ errorCode: 'CRM_INBOX_001' });
    expect(prisma.crm_conversations.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 5, store_id: STORE, assigned_user_id: 3 } }),
    );
    expect(toolCalls.listPending).not.toHaveBeenCalled();
  });

  it('approves or rejects only calls of a request of this chat, as the person of the inbox', async () => {
    const { controller, toolCalls } = setup();
    as(['store:crm_inbox:manage', 'store:crm_inbox:assign'], 3, { is_owner: true });
    await controller.confirm(5, 40, 'k40');
    expect(toolCalls.confirmPending).toHaveBeenCalledWith(40, 'k40', expect.objectContaining({ userId: 3, isOwner: true }));
    await controller.reject(5, 41, 'k41', { reason: 'No aplica' } as any);
    expect(toolCalls.rejectPending).toHaveBeenCalledWith(41, 'k41', expect.any(Object), 'No aplica');
    await expect(controller.confirm(5, 99, 'k99')).rejects.toMatchObject({ errorCode: 'CRM_INBOX_001' });
    expect(toolCalls.confirmPending).toHaveBeenCalledTimes(1);
  });
});
