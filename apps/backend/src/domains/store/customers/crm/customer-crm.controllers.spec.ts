import { PERMISSIONS_KEY } from '../../../auth/decorators/permissions.decorator';
import { CustomerCrmController } from './profile/customer-crm.controller';
import { CrmTagsController } from './tags/crm-tags.controller';
import { CrmTasksController } from './tasks/crm-tasks.controller';
import { CrmPipelineController } from './pipeline/crm-pipeline.controller';
import { CrmSegmentsController } from './segments/crm-segments.controller';
import { CrmMembershipsController } from './segments/crm-memberships.controller';
import { CrmCampaignsController } from './campaigns/crm-campaigns.controller';
import { CrmUnsubscribeController } from './campaigns/crm-unsubscribe.controller';
import { CrmAdsController } from './ads/crm-ads.controller';
import { IS_PUBLIC_KEY } from '../../../../common/decorators/public.decorator';
import { EmailTemplateLibraryController } from '../../settings/email-template-library/email-template-library.controller';

/**
 * Permission per endpoint (PLAN-CRM §4.1). Visibility of a seller (only their
 * own tasks and opportunities) is enforced inside the services.
 */
describe('CRM 360, tareas y pipeline · permisos', () => {
  const permissionsOf = (controller: { prototype: object }, handler: string) =>
    Reflect.getMetadata(
      PERMISSIONS_KEY,
      (controller.prototype as Record<string, unknown>)[handler] as object,
    );

  it.each([
    [CustomerCrmController, 'profile', 'store:customers:read'],
    [CustomerCrmController, 'updateProfile', 'store:customers:update'],
    [CustomerCrmController, 'timeline', 'store:customers:read'],
    [CustomerCrmController, 'openConversation', 'store:crm_inbox:manage'],
    [CustomerCrmController, 'sendEmail', 'store:crm_inbox:manage'],
    [CustomerCrmController, 'setTags', 'store:customers:update'],
    [CustomerCrmController, 'notes', 'store:customers:read'],
    [CustomerCrmController, 'createNote', 'store:customers:update'],
    [CustomerCrmController, 'updateNote', 'store:customers:update'],
    [CustomerCrmController, 'segments', 'store:customers:read'],
    [CustomerCrmController, 'addSegment', 'store:customers:update'],
    [CustomerCrmController, 'removeSegment', 'store:customers:update'],
    [CrmMembershipsController, 'list', 'store:customers:read'],
    [CrmTagsController, 'list', 'store:customers:read'],
    [CrmTagsController, 'create', 'store:crm_segments:manage'],
    [CrmTagsController, 'update', 'store:crm_segments:manage'],
    [CrmTagsController, 'remove', 'store:crm_segments:manage'],
    [CrmTasksController, 'list', 'store:crm_tasks:manage'],
    [CrmTasksController, 'today', 'store:crm_tasks:manage'],
    [CrmTasksController, 'stats', 'store:crm_tasks:manage'],
    [CrmTasksController, 'create', 'store:crm_tasks:manage'],
    [CrmTasksController, 'update', 'store:crm_tasks:manage'],
    [CrmTasksController, 'complete', 'store:crm_tasks:manage'],
    [CrmTasksController, 'reopen', 'store:crm_tasks:manage'],
    [CrmPipelineController, 'pipelines', 'store:crm_pipeline:read'],
    [CrmPipelineController, 'board', 'store:crm_pipeline:read'],
    [CrmPipelineController, 'findOne', 'store:crm_pipeline:read'],
    [CrmPipelineController, 'createStage', 'store:crm_pipeline:manage'],
    [CrmPipelineController, 'updateStage', 'store:crm_pipeline:manage'],
    [CrmPipelineController, 'create', 'store:crm_pipeline:manage'],
    [CrmPipelineController, 'update', 'store:crm_pipeline:manage'],
    [CrmPipelineController, 'move', 'store:crm_pipeline:manage'],
    [CrmPipelineController, 'win', 'store:crm_pipeline:manage'],
    [CrmPipelineController, 'lose', 'store:crm_pipeline:manage'],
    [CrmPipelineController, 'managePipelines', 'store:crm_pipeline:read'],
    [CrmPipelineController, 'pinPipeline', 'store:crm_pipeline:read'],
    [CrmPipelineController, 'reorderPipelines', 'store:crm_pipeline:manage'],
    [CrmPipelineController, 'updatePipeline', 'store:crm_pipeline:manage'],
    [CrmPipelineController, 'duplicatePipeline', 'store:crm_pipeline:manage'],
    [CrmPipelineController, 'reorderStages', 'store:crm_pipeline:manage'],
    [CrmPipelineController, 'listAttachments', 'store:crm_pipeline:read'],
    [CrmPipelineController, 'uploadAttachment', 'store:crm_pipeline:manage'],
    [CrmPipelineController, 'removeAttachment', 'store:crm_pipeline:manage'],
    [CrmSegmentsController, 'list', 'store:customers:read'],
    [CrmSegmentsController, 'get', 'store:customers:read'],
    [CrmSegmentsController, 'preview', 'store:customers:read'],
    [CrmSegmentsController, 'customers', 'store:customers:read'],
    [CrmSegmentsController, 'create', 'store:crm_segments:manage'],
    [CrmSegmentsController, 'update', 'store:crm_segments:manage'],
    [CrmSegmentsController, 'remove', 'store:crm_segments:manage'],
    [CrmSegmentsController, 'addMembers', 'store:crm_segments:manage'],
    [CrmSegmentsController, 'removeMembers', 'store:crm_segments:manage'],
    [CrmSegmentsController, 'importMembers', 'store:crm_segments:manage'],
    [CrmSegmentsController, 'freeze', 'store:crm_segments:manage'],
  ] as const)('%p.%s exige %s', (controller, handler, permission) => {
    expect(permissionsOf(controller, handler)).toEqual([permission]);
  });

  it.each(['send', 'reschedule', 'cancel'] as const)(
    'QUI-1482: %s a campaign answers with who sent it and its cost, as the detail does',
    async (action) => {
      const service = { [action]: jest.fn().mockResolvedValue({ id: 30 }) };
      const detail = { id: 30, sent_by: { id: 9, name: 'Laura Mesa' }, cost: 0.02 };
      const history = { get: jest.fn().mockResolvedValue(detail) };
      const response = { success: (data: unknown) => data };
      const controller = new CrmCampaignsController(
        service as never, {} as never, response as never, history as never, {} as never,
      );
      await expect(controller[action](30, { confirm_estimated_cost: 0.02 } as never)).resolves.toEqual(detail);
      expect(service[action]).toHaveBeenCalledTimes(1);
    },
  );

  it('every campaign endpoint requires store:crm_campaigns:send', () => {
    expect(Reflect.getMetadata(PERMISSIONS_KEY, CrmCampaignsController)).toEqual([
      'store:crm_campaigns:send',
    ]);
    for (const handler of ['estimate', 'list', 'create', 'get', 'estimateSaved', 'send', 'cancel', 'recipients', 'listHistory', 'listForCustomer', 'export', 'estimateRetry', 'retry', 'createFollowUp']) {
      expect(
        Reflect.getMetadata(
          PERMISSIONS_KEY,
          (CrmCampaignsController.prototype as unknown as Record<string, object>)[handler],
        ),
      ).toBeUndefined();
    }
  });

  it.each([
    ['report', ['store:analytics:read', 'store:crm_campaigns:send']],
    ['list', ['store:customers:read', 'store:crm_segments:manage', 'store:analytics:read', 'store:crm_campaigns:send']],
    ['campaigns', ['store:customers:read', 'store:crm_segments:manage', 'store:analytics:read', 'store:crm_campaigns:send']],
    ['update', ['store:crm_campaigns:send']],
    ['createCampaign', ['store:crm_campaigns:send']],
    ['updateCampaign', ['store:crm_campaigns:send']],
    ['deleteCampaign', ['store:crm_campaigns:send']],
  ] as const)('QUI-1216 · CrmAdsController.%s exige alguno de %p', (handler, permissions) => {
    expect(permissionsOf(CrmAdsController, handler)).toEqual(permissions);
  });

  // QUI-1219 r2 H2: «Correo» of the customer profile lists the active library
  // templates and previews them with the same permission it sends with.
  it.each(['findAll', 'previewSaved'])(
    'EmailTemplateLibraryController.%s also accepts store:crm_inbox:manage',
    (handler) => {
      expect(permissionsOf(EmailTemplateLibraryController, handler)).toEqual([
        'store:email_templates:read',
        'store:email_templates:write',
        'store:templates:read',
        'store:templates:manage',
        'store:crm_inbox:manage',
      ]);
    },
  );

  it.each(['preview', 'findOne', 'getVariables', 'create', 'update', 'testSend', 'duplicate', 'remove'])(
    'EmailTemplateLibraryController.%s stays out of reach of store:crm_inbox:manage',
    (handler) => {
      expect(permissionsOf(EmailTemplateLibraryController, handler)).not.toContain(
        'store:crm_inbox:manage',
      );
    },
  );

  it('the unsubscribe link is the only public CRM route', () => {
    for (const handler of ['open', 'confirm']) {
      expect(
        Reflect.getMetadata(
          IS_PUBLIC_KEY,
          (CrmUnsubscribeController.prototype as unknown as Record<string, object>)[handler],
        ),
      ).toBe(true);
    }
  });
});
