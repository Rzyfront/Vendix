import { TemplateAssignmentsController } from './template-assignments.controller';

// QUI-1131 · A campaign's template and switch are saved with the campaign:
// the generic endpoint never changes them (a queued templated email could
// otherwise leave as plain text).
describe('TemplateAssignmentsController (QUI-1131)', () => {
  const assignments = { upsert: jest.fn().mockResolvedValue({ id: 1 }), list: jest.fn() };
  const response = { success: jest.fn((data: unknown) => ({ data })) };
  const controller = new TemplateAssignmentsController(assignments as never, response as never);

  beforeEach(() => jest.clearAllMocks());

  it('refuses the campaign scope', async () => {
    await expect(
      controller.upsert({ scope: 'campaign', scope_ref: '30', channel: 'email', template_id: 8, enabled: false }),
    ).rejects.toMatchObject({ status: 400 });
    expect(assignments.upsert).not.toHaveBeenCalled();
  });

  it('refuses the template of a notice flow: it is chosen in Notificaciones (r5 H2)', async () => {
    for (const dto of [
      { scope: 'order_event', scope_ref: 'paid', channel: 'whatsapp' },
      { scope: 'automatic_email', scope_ref: 'customer_updated', channel: 'email' },
      { scope: 'notification_flow', scope_ref: 'account_welcome', channel: 'email' },
    ] as const) {
      await expect(controller.upsert({ ...dto, template_id: 8, enabled: true })).rejects.toMatchObject({
        message: expect.stringContaining('Notificaciones'),
      });
    }
    expect(assignments.upsert).not.toHaveBeenCalled();
  });

  it('a product keeps its templates in its sheet (r5 H1)', async () => {
    await controller.upsert({ scope: 'product', scope_ref: '11', channel: 'whatsapp', template_id: 8, enabled: true });
    expect(assignments.upsert).toHaveBeenCalledWith(expect.objectContaining({ scope: 'product', scope_ref: '11' }));
  });

  it('saves the other scopes', async () => {
    await controller.upsert({ scope: 'workflow_node', scope_ref: '31:n_ab12', channel: 'email', template_id: 8, enabled: true });
    expect(assignments.upsert).toHaveBeenCalledWith(
      expect.objectContaining({ scope: 'workflow_node', scope_ref: '31:n_ab12' }),
    );
  });
});
