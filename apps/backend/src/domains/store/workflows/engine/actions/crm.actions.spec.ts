// The real services pull in the whole CRM graph; only the class tokens matter
// here (the handlers receive hand-made doubles).
jest.mock('../../../customers/crm/profile/customer-crm.service', () => ({ CustomerCrmService: class {} }));
jest.mock('../../../customers/crm/pipeline/crm-pipeline.service', () => ({ CrmPipelineService: class {} }));
jest.mock('../../../customers/crm/segments/crm-segment-members.service', () => ({
  CrmSegmentMembersService: class {},
}));

import { RequestContextService } from '@common/context/request-context.service';
import { WorkflowInstanceRow } from '../workflow-engine.types';
import { WorkflowCrmActions } from './crm.actions';
import { WorkflowActionContext, WorkflowActionInputError } from './workflow-action.types';

describe('WorkflowCrmActions (QUI-1225 F3)', () => {
  let seen: Array<{ user_id?: number; is_owner?: boolean } | undefined>;
  const snapshot = () => {
    seen.push(RequestContextService.getContext() as { user_id?: number; is_owner?: boolean });
  };
  const profile = { createNote: jest.fn(), updateProfile: jest.fn() };
  const pipeline = { create: jest.fn(), move: jest.fn() };
  const segmentMembers = { add: jest.fn() };
  let actions: WorkflowCrmActions;

  const ctx = (map: Record<string, unknown>): WorkflowActionContext => ({
    instance: { id: 9, store_id: 1, organization_id: 2, reference: 'FLU-000001' } as unknown as WorkflowInstanceRow,
    map,
    actingUserId: 5,
    permissions: ['store:customers:update'],
    asPublisher: (fn) =>
      RequestContextService.runIsolated(
        {
          store_id: 1,
          organization_id: 2,
          user_id: 5,
          is_super_admin: false,
          is_owner: false,
          permissions: ['store:customers:update'],
        },
        fn,
      ),
  });
  const run = (action: keyof WorkflowCrmActions['handlers'], map: Record<string, unknown>) =>
    actions.handlers[action]!(ctx(map));

  beforeEach(() => {
    seen = [];
    jest.resetAllMocks();
    actions = new WorkflowCrmActions(profile as never, pipeline as never, segmentMembers as never);
  });

  describe('vendix.customer.add_note', () => {
    it('creates the note as the publisher and returns its id', async () => {
      profile.createNote.mockImplementation(async () => {
        snapshot();
        return { id: 70 };
      });
      const res = await run('vendix.customer.add_note', { customer_id: '4', body: ' Llamó ', kind: 'call' });
      expect(res).toEqual({ record_id: 70 });
      expect(profile.createNote).toHaveBeenCalledWith(4, expect.objectContaining({ body: 'Llamó', kind: 'call' }));
      expect(seen[0]).toMatchObject({ user_id: 5, is_owner: false });
    });

    it('defaults the kind to the service default', async () => {
      profile.createNote.mockResolvedValue({ id: 71 });
      await run('vendix.customer.add_note', { customer_id: '4', body: 'Hola' });
      expect(profile.createNote.mock.calls[0][1].kind).toBeUndefined();
    });

    it('rejects an unknown kind and an empty body without calling the service', async () => {
      await expect(
        run('vendix.customer.add_note', { customer_id: '4', body: 'x', kind: 'sms' }),
      ).rejects.toBeInstanceOf(WorkflowActionInputError);
      await expect(
        run('vendix.customer.add_note', { customer_id: '4', body: '  ' }),
      ).rejects.toBeInstanceOf(WorkflowActionInputError);
      expect(profile.createNote).not.toHaveBeenCalled();
    });
  });

  describe('vendix.customer.assign_owner', () => {
    it('updates the owner as the publisher and returns the customer id', async () => {
      profile.updateProfile.mockImplementation(async () => {
        snapshot();
        return {};
      });
      const res = await run('vendix.customer.assign_owner', { customer_id: '4', owner_user_id: '8' });
      expect(res).toEqual({ record_id: 4 });
      expect(profile.updateProfile).toHaveBeenCalledWith(4, expect.objectContaining({ owner_user_id: 8 }));
      expect(seen[0]).toMatchObject({ user_id: 5 });
    });

    it('surfaces the domain error (publisher without can_see_all / not staff)', async () => {
      profile.updateProfile.mockRejectedValue(new Error('CRM_PROFILE_001'));
      await expect(
        run('vendix.customer.assign_owner', { customer_id: '4', owner_user_id: '8' }),
      ).rejects.toThrow('CRM_PROFILE_001');
    });

    it('rejects a non numeric owner', async () => {
      await expect(
        run('vendix.customer.assign_owner', { customer_id: '4', owner_user_id: 'ana' }),
      ).rejects.toBeInstanceOf(WorkflowActionInputError);
      expect(profile.updateProfile).not.toHaveBeenCalled();
    });
  });

  describe('vendix.crm_opportunity.create', () => {
    it('creates with the declared fields and returns the opportunity id', async () => {
      pipeline.create.mockImplementation(async () => {
        snapshot();
        return { id: 31 };
      });
      const res = await run('vendix.crm_opportunity.create', {
        customer_id: '4',
        title: 'Renovación',
        amount: '1500.5',
        pipeline_id: '2',
        stage_id: '6',
        owner_user_id: '8',
        expected_close_date: '2026-12-31',
      });
      expect(res).toEqual({ record_id: 31 });
      expect(pipeline.create).toHaveBeenCalledWith(
        expect.objectContaining({
          customer_id: 4,
          title: 'Renovación',
          amount: 1500.5,
          pipeline_id: 2,
          stage_id: 6,
          owner_user_id: 8,
          expected_close_date: '2026-12-31',
        }),
      );
      expect(seen[0]).toMatchObject({ user_id: 5 });
    });

    it('sends only the required fields when the rest is empty (service defaults apply)', async () => {
      pipeline.create.mockResolvedValue({ id: 32 });
      await run('vendix.crm_opportunity.create', { customer_id: '4', title: 'Nueva' });
      const dto = pipeline.create.mock.calls[0][0];
      expect(dto.pipeline_id).toBeUndefined();
      expect(dto.owner_user_id).toBeUndefined();
    });

    it('rejects a bad date and a missing title', async () => {
      await expect(
        run('vendix.crm_opportunity.create', { customer_id: '4', title: 'X', expected_close_date: '31/12/2026' }),
      ).rejects.toBeInstanceOf(WorkflowActionInputError);
      await expect(
        run('vendix.crm_opportunity.create', { customer_id: '4', title: '' }),
      ).rejects.toBeInstanceOf(WorkflowActionInputError);
      expect(pipeline.create).not.toHaveBeenCalled();
    });

    it('fails when the service returns no id', async () => {
      pipeline.create.mockResolvedValue({});
      await expect(
        run('vendix.crm_opportunity.create', { customer_id: '4', title: 'X' }),
      ).rejects.toThrow('returned no id');
    });
  });

  describe('vendix.crm_opportunity.move', () => {
    it('moves the stage as the publisher and returns the opportunity id', async () => {
      pipeline.move.mockImplementation(async () => {
        snapshot();
        return {};
      });
      const res = await run('vendix.crm_opportunity.move', {
        opportunity_id: '31',
        stage_id: '9',
        lost_reason: 'Precio',
      });
      expect(res).toEqual({ record_id: 31 });
      expect(pipeline.move).toHaveBeenCalledWith(31, expect.objectContaining({ stage_id: 9, lost_reason: 'Precio' }));
      expect(seen[0]).toMatchObject({ user_id: 5 });
    });

    it('omits the lost reason when empty and rejects a bad stage', async () => {
      pipeline.move.mockResolvedValue({});
      await run('vendix.crm_opportunity.move', { opportunity_id: '31', stage_id: '9' });
      expect(pipeline.move.mock.calls[0][1].lost_reason).toBeUndefined();
      await expect(
        run('vendix.crm_opportunity.move', { opportunity_id: '31', stage_id: '0' }),
      ).rejects.toBeInstanceOf(WorkflowActionInputError);
    });
  });

  describe('vendix.segment.add_member', () => {
    it('adds (customer, segment) in the service order as the publisher; record_id is the customer', async () => {
      segmentMembers.add.mockImplementation(async () => {
        snapshot();
        return [];
      });
      const res = await run('vendix.segment.add_member', { segment_id: '12', customer_id: '4' });
      expect(res).toEqual({ record_id: 4 });
      expect(segmentMembers.add).toHaveBeenCalledWith(4, 12);
      expect(seen[0]).toMatchObject({ user_id: 5 });
    });

    it('surfaces the domain error of an unknown segment', async () => {
      segmentMembers.add.mockRejectedValue(new Error('CRM_SEGMENT_002'));
      await expect(
        run('vendix.segment.add_member', { segment_id: '12', customer_id: '4' }),
      ).rejects.toThrow('CRM_SEGMENT_002');
    });

    it('rejects a missing segment id', async () => {
      await expect(
        run('vendix.segment.add_member', { customer_id: '4' }),
      ).rejects.toBeInstanceOf(WorkflowActionInputError);
      expect(segmentMembers.add).not.toHaveBeenCalled();
    });
  });
});
