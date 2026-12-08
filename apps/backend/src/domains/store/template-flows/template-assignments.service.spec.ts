import { RequestContextService } from '@common/context/request-context.service';
import { TemplateAssignmentsService } from './template-assignments.service';

describe('TemplateAssignmentsService (QUI-1131)', () => {
  let storePrisma: { template_assignments: Record<string, jest.Mock> };
  let globalPrisma: {
    template_assignments: Record<string, jest.Mock>;
    email_templates: { findFirst: jest.Mock };
    crm_message_templates: { findFirst: jest.Mock };
  };
  let service: TemplateAssignmentsService;

  beforeEach(() => {
    storePrisma = {
      template_assignments: {
        findMany: jest.fn().mockResolvedValue([]),
        findFirst: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockImplementation(({ data }) => Promise.resolve({ id: 1, ...data })),
        update: jest.fn().mockImplementation(({ data }) => Promise.resolve({ id: 1, ...data })),
        delete: jest.fn().mockResolvedValue({}),
      },
    };
    globalPrisma = {
      template_assignments: {
        findFirst: jest.fn().mockResolvedValue(null),
        findMany: jest.fn().mockResolvedValue([]),
      },
      email_templates: { findFirst: jest.fn().mockResolvedValue({ id: 9 }) },
      crm_message_templates: { findFirst: jest.fn().mockResolvedValue(null) },
    };
    jest
      .spyOn(RequestContextService, 'getContext')
      .mockReturnValue({ store_id: 2, organization_id: 1 } as never);
    service = new TemplateAssignmentsService(storePrisma as never, globalPrisma as never);
  });

  afterEach(() => jest.restoreAllMocks());

  it('creates an assignment switched OFF by default', async () => {
    const row = await service.upsert({
      scope: 'product',
      scope_ref: '15',
      channel: 'email',
      template_id: 9,
    });
    expect(storePrisma.template_assignments.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        store_id: 2,
        scope: 'product',
        scope_ref: '15',
        channel: 'email',
        template_id: 9,
        enabled: false,
      }),
    });
    expect(row?.enabled).toBe(false);
  });

  it('only accepts a library template of the same store', async () => {
    globalPrisma.email_templates.findFirst.mockResolvedValue(null);
    await expect(
      service.upsert({ scope: 'product', scope_ref: '15', channel: 'email', template_id: 99 }),
    ).rejects.toBeDefined();
    expect(globalPrisma.email_templates.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: 99, store_id: 2, kind: 'library' }),
      }),
    );
    expect(storePrisma.template_assignments.create).not.toHaveBeenCalled();
  });

  it('keeps the switch when only the template changes and removes it with template_id null', async () => {
    storePrisma.template_assignments.findFirst.mockResolvedValue({ id: 4, enabled: true });
    await service.upsert({ scope: 'order_event', scope_ref: 'paid', channel: 'email', template_id: 9 });
    expect(storePrisma.template_assignments.update).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 4 }, data: expect.objectContaining({ enabled: true }) }),
    );

    await service.upsert({ scope: 'order_event', scope_ref: 'paid', channel: 'email', template_id: null });
    expect(storePrisma.template_assignments.delete).toHaveBeenCalledWith({ where: { id: 4 } });
  });

  it.each([
    ['product', 'abc'],
    ['order_event', 'teleported'],
    ['automatic_email', 'unknown_email'],
    ['workflow_node', 'n_1'],
  ] as const)('rejects a malformed scope_ref for %s (%s)', async (scope, scope_ref) => {
    await expect(
      service.upsert({ scope, scope_ref, channel: 'email', template_id: 9 }),
    ).rejects.toBeDefined();
    expect(storePrisma.template_assignments.create).not.toHaveBeenCalled();
  });

  it.each([
    ['automatic_email', 'scheduled_order_reminder'],
    ['workflow_node', '31:n_ab12'],
  ] as const)('accepts %s with a valid scope_ref', async (scope, scope_ref) => {
    await service.upsert({ scope, scope_ref, channel: 'email', template_id: 9, enabled: true });
    expect(storePrisma.template_assignments.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ scope, scope_ref, enabled: true }),
    });
  });

  it('a double save (unique index race) updates the winning row instead of failing', async () => {
    storePrisma.template_assignments.create.mockRejectedValueOnce({ code: 'P2002' });
    storePrisma.template_assignments.findFirst
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ id: 7, enabled: false });
    await service.upsert({ scope: 'product', scope_ref: '15', channel: 'email', template_id: 9, enabled: true });
    expect(storePrisma.template_assignments.update).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 7 }, data: expect.objectContaining({ enabled: true }) }),
    );
  });

  // QUI-1196 r1 H6: the notice flows save the assignment inside their transaction.
  it('inside a caller transaction writes through it and lets a race abort the whole save', async () => {
    const tx = {
      template_assignments: {
        findFirst: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockRejectedValueOnce({ code: 'P2002' }),
        update: jest.fn(),
        delete: jest.fn(),
      },
    };
    await expect(
      service.upsert(
        { scope: 'notification_flow', scope_ref: 'new_order', channel: 'email', template_id: 9, enabled: true },
        tx as never,
      ),
    ).rejects.toEqual({ code: 'P2002' });
    expect(tx.template_assignments.create).toHaveBeenCalledTimes(1);
    expect(storePrisma.template_assignments.create).not.toHaveBeenCalled();
    expect(storePrisma.template_assignments.update).not.toHaveBeenCalled();
  });

  it('rejects an empty scope_ref', async () => {
    await expect(
      service.upsert({ scope: 'product', scope_ref: '  ', channel: 'email', template_id: 9 }),
    ).rejects.toBeDefined();
  });

  it('QUI-1196 · accepts `notification_flow` only for flows that keep their template there', async () => {
    await service.upsert({ scope: 'notification_flow', scope_ref: 'new_order', channel: 'email', template_id: 9 });
    await service.upsert({ scope: 'notification_flow', scope_ref: 'account_welcome', channel: 'email', template_id: 9 });
    expect(storePrisma.template_assignments.create).toHaveBeenCalledTimes(2);

    // Unknown flow, a customer flow whose template lives under `order_event`,
    // and a staff notice whose emitter writes its own email.
    for (const scope_ref of ['no_existe', 'order_created', 'reminder_due']) {
      await expect(
        service.upsert({ scope: 'notification_flow', scope_ref, channel: 'email', template_id: 9 }),
      ).rejects.toMatchObject({ errorCode: 'TEMPLATE_ASSIGNMENT_INVALID' });
    }
    expect(storePrisma.template_assignments.create).toHaveBeenCalledTimes(2);
  });

  describe('resolve', () => {
    it('returns null when there is no enabled assignment (flow behaves as today)', async () => {
      await expect(service.resolve(2, 'product', 15, 'email')).resolves.toBeNull();
      expect(globalPrisma.template_assignments.findFirst).toHaveBeenCalledWith({
        where: { store_id: 2, scope: 'product', scope_ref: '15', channel: 'email', enabled: true },
      });
    });

    it('returns null when the template was deleted or deactivated', async () => {
      globalPrisma.template_assignments.findFirst.mockResolvedValue({
        id: 1, store_id: 2, channel: 'email', template_id: 9, enabled: true,
      });
      globalPrisma.email_templates.findFirst.mockResolvedValue(null);
      await expect(service.resolve(2, 'product', 15, 'email')).resolves.toBeNull();
      expect(globalPrisma.email_templates.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ id: 9, store_id: 2, is_active: true }),
        }),
      );
    });

    it('returns the active assignment', async () => {
      const row = { id: 1, store_id: 2, channel: 'email', template_id: 9, enabled: true };
      globalPrisma.template_assignments.findFirst.mockResolvedValue(row);
      await expect(service.resolve(2, 'product', '15', 'email')).resolves.toBe(row);
    });

    it('QUI-1132 · resolves WhatsApp only with an approved template of the store that Vendix can send', async () => {
      globalPrisma.template_assignments.findMany.mockResolvedValue([
        { id: 1, store_id: 2, channel: 'whatsapp', template_id: 3, enabled: true },
        { id: 2, store_id: 2, channel: 'email', template_id: 9, enabled: true },
      ]);
      // Missing (or of another store): only email goes out.
      expect((await service.resolveAll(2, 'order_event', 'paid')).map((r) => r.channel)).toEqual(['email']);
      expect(globalPrisma.crm_message_templates.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: 3, store_id: 2 } }),
      );

      globalPrisma.crm_message_templates.findFirst.mockResolvedValue({
        status: 'PENDING',
        components: [{ type: 'BODY', text: 'Hola' }],
        header_media: null,
      });
      expect((await service.resolveAll(2, 'order_event', 'paid')).map((r) => r.channel)).toEqual(['email']);

      globalPrisma.crm_message_templates.findFirst.mockResolvedValue({
        status: 'APPROVED',
        components: [{ type: 'BODY', text: 'Hola' }],
        header_media: null,
      });
      expect((await service.resolveAll(2, 'order_event', 'paid')).map((r) => r.channel)).toEqual([
        'whatsapp',
        'email',
      ]);
    });
  });
});
