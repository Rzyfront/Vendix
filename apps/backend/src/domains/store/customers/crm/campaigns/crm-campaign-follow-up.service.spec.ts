import { Logger } from '@nestjs/common';
import { RequestContextService } from '@common/context/request-context.service';
import { CrmCampaignFollowUpService } from './crm-campaign-follow-up.service';
import type { CrmCampaignFollowUpDto } from './dto/crm-campaigns.dto';

const ALL = ['store:crm_segments:manage', 'store:crm_tasks:manage', 'store:crm_pipeline:manage'];

function setup(customers: number[]) {
  const deps = {
    campaigns: {
      findOrFail: jest.fn().mockResolvedValue({ id: 30, name: 'Navidad', channel: 'whatsapp' }),
      customersWith: jest.fn().mockResolvedValue(customers),
    },
    segments: {
      create: jest.fn().mockResolvedValue({ id: 8, name: 'No leyeron' }),
      remove: jest.fn().mockResolvedValue(undefined),
    },
    members: { addMany: jest.fn(async (_id: number, ids: number[]) => ({ added: ids.length })) },
    tasks: { create: jest.fn().mockResolvedValue({ id: 1 }) },
    pipeline: { create: jest.fn().mockResolvedValue({ id: 1 }) },
    dispatcher: { notify: jest.fn().mockResolvedValue([]) },
    audit: { log: jest.fn().mockResolvedValue(undefined) },
  };
  const taken = new Set<string>();
  const redis = {
    set: jest.fn(async (key: string) => (taken.has(key) ? null : (taken.add(key), 'OK'))),
    del: jest.fn(async (key: string) => (taken.delete(key) ? 1 : 0)),
  };
  const service = new CrmCampaignFollowUpService(
    deps.campaigns as never, deps.segments as never, deps.members as never, deps.tasks as never,
    deps.pipeline as never, deps.dispatcher as never, deps.audit as never, redis as never,
  );
  const create = (dto: Partial<CrmCampaignFollowUpDto>, permissions = ALL) =>
    RequestContextService.runIsolated(
      { store_id: 1, user_id: 9, is_super_admin: false, is_owner: false, permissions },
      () =>
        service.create(30, {
          group: 'unread', action: 'segment', name: 'No leyeron', confirm_customers: customers.length, ...dto,
        }),
    );
  return { ...deps, create };
}

describe('CrmCampaignFollowUpService (QUI-1482)', () => {
  beforeEach(() => jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined));
  afterEach(() => jest.restoreAllMocks());

  it('creates a manual segment with every customer of the group, in batches', async () => {
    const customers = Array.from({ length: 1201 }, (_, i) => i + 1);
    const { create, segments, members } = setup(customers);
    await expect(create({})).resolves.toEqual({ created: 1201, failed: 0, segment: { id: 8, name: 'No leyeron' } });
    expect(segments.create).toHaveBeenCalledWith(expect.objectContaining({ is_dynamic: false }));
    expect(members.addMany.mock.calls.map(([, ids]) => ids.length)).toEqual([500, 500, 201]);
  });

  it('half a segment is not left behind when a batch fails', async () => {
    const { create, segments, members } = setup([1, 2]);
    members.addMany.mockRejectedValueOnce(new Error('db'));
    await expect(create({})).rejects.toThrow('db');
    expect(segments.remove).toHaveBeenCalledWith(8);
  });

  it('one task per customer, and a single notice to who takes them', async () => {
    const { create, tasks, dispatcher } = setup([1, 2, 3]);
    tasks.create.mockRejectedValueOnce(new Error('archived'));
    const result = await create({ action: 'task', name: 'Llamar', assigned_user_id: 12 });
    expect(result).toEqual({ created: 2, failed: 1, segment: null });
    expect(tasks.create).toHaveBeenLastCalledWith(
      expect.objectContaining({ title: 'Llamar', customer_id: 3, assigned_user_id: 12 }),
      { notifyAssignee: false },
    );
    expect(dispatcher.notify).toHaveBeenCalledTimes(1);
    expect(dispatcher.notify).toHaveBeenCalledWith(
      expect.objectContaining({ user_ids: [12], title: '2 tareas a tu cargo' }),
    );
  });

  it('one opportunity per customer', async () => {
    const { create, pipeline, dispatcher } = setup([1, 2]);
    await expect(create({ action: 'opportunity', name: 'Navidad' })).resolves.toMatchObject({ created: 2 });
    expect(pipeline.create).toHaveBeenCalledWith({ title: 'Navidad', customer_id: 1 }, { notifyOwner: false });
    expect(dispatcher.notify).not.toHaveBeenCalled();
  });

  it('asks again when the group changed while the person decided', async () => {
    const { create, segments } = setup([1, 2]);
    await expect(create({ confirm_customers: 3 })).rejects.toMatchObject({ errorCode: 'CRM_CAMPAIGN_012' });
    expect(segments.create).not.toHaveBeenCalled();
  });

  it('more than 100 customers go in a segment, not one by one', async () => {
    const { create, tasks } = setup(Array.from({ length: 101 }, (_, i) => i + 1));
    await expect(create({ action: 'task' })).rejects.toMatchObject({ errorCode: 'CRM_CAMPAIGN_013' });
    expect(tasks.create).not.toHaveBeenCalled();
  });

  it('a double tap creates it once; after a failure it can be tried again', async () => {
    const { create, segments } = setup([1]);
    segments.create.mockRejectedValueOnce(new Error('name taken'));
    await expect(create({})).rejects.toThrow('name taken');
    await create({});
    await expect(create({})).rejects.toMatchObject({ errorCode: 'CRM_CAMPAIGN_014' });
    expect(segments.create).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['segment', 'store:crm_segments:manage'],
    ['task', 'store:crm_tasks:manage'],
    ['opportunity', 'store:crm_pipeline:manage'],
  ] as const)('creating a %s needs %s', async (action, permission) => {
    const { create, campaigns } = setup([1]);
    const others = ALL.filter((name) => name !== permission);
    await expect(create({ action }, others)).rejects.toMatchObject({ errorCode: 'AUTH_PERM_001' });
    expect(campaigns.customersWith).not.toHaveBeenCalled();
  });
});
