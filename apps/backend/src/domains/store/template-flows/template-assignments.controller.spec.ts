import { TemplateAssignmentsController } from './template-assignments.controller';
import { PERMISSIONS_KEY } from '../../auth/decorators/permissions.decorator';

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

  it('saves the other scopes', async () => {
    await controller.upsert({ scope: 'workflow_node', scope_ref: '31:n_ab12', channel: 'email', template_id: 8, enabled: true });
    expect(assignments.upsert).toHaveBeenCalledWith(
      expect.objectContaining({ scope: 'workflow_node', scope_ref: '31:n_ab12' }),
    );
  });

  // QUI-1199 r8 H3 · «Marcar como predeterminada» from Configuración →
  // Plantillas works with the module permissions; the old ones keep working.
  it('accepts the module permissions in OR with the old ones of each channel', () => {
    const held = (method: 'list' | 'upsert') =>
      Reflect.getMetadata(PERMISSIONS_KEY, TemplateAssignmentsController.prototype[method]) as string[];

    expect(held('list')).toEqual([
      'store:email_templates:read',
      'store:social_sales:read',
      'store:crm_campaigns:send',
      'store:templates:read',
    ]);
    expect(held('upsert')).toEqual([
      'store:email_templates:write',
      'store:social_sales:manage',
      'store:templates:manage',
    ]);
  });
});
