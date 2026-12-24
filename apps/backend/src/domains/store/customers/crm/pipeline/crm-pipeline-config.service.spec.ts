import { RequestContextService } from '@common/context/request-context.service';
import { VendixHttpException } from '../../../../../common/errors';
import { CrmPipelineConfigService } from './crm-pipeline-config.service';

const STORE = 10;
const OWNER = 1;
const SELLER = 2;

function as(user: 'owner' | 'seller') {
  jest.spyOn(RequestContextService, 'getContext').mockReturnValue({
    store_id: STORE,
    user_id: user === 'owner' ? OWNER : SELLER,
    is_super_admin: false,
    is_owner: false,
    permissions:
      user === 'owner'
        ? ['store:crm_pipeline:read', 'store:crm_pipeline:manage', 'store:crm_inbox:assign']
        : ['store:crm_pipeline:read', 'store:crm_pipeline:manage'],
  });
}

type Row = { id: number; name: string; is_default: boolean; is_archived: boolean; lost_reasons: unknown };

function setup(rows: Row[] = [
  { id: 1, name: 'Ventas', is_default: true, is_archived: false, lost_reasons: [] },
  { id: 2, name: 'Mayoristas', is_default: false, is_archived: false, lost_reasons: [] },
]) {
  const tx = {
    crm_pipelines: { updateMany: jest.fn(async (..._args: any[]) => ({ count: 1 })) },
    crm_pipeline_stages: { updateMany: jest.fn(async (..._args: any[]) => ({ count: 1 })) },
  };
  const prisma = {
    crm_pipelines: {
      findFirst: jest.fn(async ({ where }: any) =>
        where?.id ? (rows.find((row) => row.id === where.id) ?? null) : { sort_order: 4 },
      ),
      findMany: jest.fn(async (..._args: any[]) => rows.map(({ id }) => ({ id }))),
      updateMany: jest.fn(async (..._args: any[]) => ({ count: 1 })),
      create: jest.fn(async (..._args: any[]) => ({ id: 3 })),
    },
    crm_pipeline_stages: {
      findMany: jest.fn(async (..._args: any[]) => [{ id: 11 }, { id: 12 }, { id: 13 }]),
    },
    crm_opportunities: {
      count: jest.fn(async (..._args: any[]) => 0),
      groupBy: jest.fn(async (..._args: any[]) => [{ pipeline_id: 1, _count: { _all: 4 } }]),
    },
    crm_pipeline_user_prefs: {
      upsert: jest.fn(async (..._args: any[]) => ({ id: 1 })),
      deleteMany: jest.fn(async (..._args: any[]) => ({ count: 1 })),
    },
    $transaction: jest.fn(async (fn: (client: typeof tx) => Promise<unknown>) => fn(tx)),
  };
  const audit = { log: jest.fn(async (..._args: any[]) => undefined) };
  const pipelines = {
    listPipelines: jest.fn(async (..._args: any[]) =>
      [...rows, { id: 3, name: 'Copia', is_default: false, is_archived: false, lost_reasons: [] }].map(
        (row) => ({ ...row, sort_order: 0, stages: [] }),
      ),
    ),
    lostReasons: (value: unknown) => (Array.isArray(value) ? value : []),
  };
  const service = new CrmPipelineConfigService(prisma as any, audit as any, pipelines as any);
  return { service, prisma, tx, audit, pipelines };
}

async function codeOf(promise: Promise<unknown>) {
  const error = await promise.then(() => null, (caught: unknown) => caught);
  expect(error).toBeInstanceOf(VendixHttpException);
  return (error as VendixHttpException).errorCode;
}

afterEach(() => jest.restoreAllMocks());

describe('CrmPipelineConfigService (QUI-1220)', () => {
  it('lists every pipeline with its open opportunities', async () => {
    as('owner');
    const { service, pipelines } = setup();
    const list = await service.list();
    expect(pipelines.listPipelines).toHaveBeenCalledWith({ includeArchived: true });
    expect(list.map((row) => [row.id, row.open_count])).toEqual([
      [1, 4],
      [2, 0],
      [3, 0],
    ]);
  });

  it('only see-all configures pipelines', async () => {
    as('seller');
    const { service, prisma } = setup();
    expect(await codeOf(service.update(2, { name: 'X' }))).toBe('CRM_PIPELINE_007');
    expect(prisma.crm_pipelines.updateMany).not.toHaveBeenCalled();
  });

  it('marking a default unsets the previous one in the same transaction', async () => {
    as('owner');
    const { service, tx } = setup();
    await service.update(2, { is_default: true });
    expect(tx.crm_pipelines.updateMany.mock.calls).toEqual([
      [{ where: { store_id: STORE, is_default: true }, data: { is_default: false } }],
      [{ where: { id: 2, store_id: STORE }, data: { is_default: true } }],
    ]);
  });

  it('the default pipeline cannot be archived', async () => {
    as('owner');
    const { service, prisma } = setup();
    expect(await codeOf(service.update(1, { is_archived: true }))).toBe('CRM_PIPELINE_010');
    expect(prisma.crm_pipelines.updateMany).not.toHaveBeenCalled();
  });

  it('a pipeline with open opportunities cannot be archived', async () => {
    as('owner');
    const { service, prisma, audit } = setup();
    prisma.crm_pipelines.updateMany.mockResolvedValueOnce({ count: 0 });
    expect(await codeOf(service.update(2, { is_archived: true }))).toBe('CRM_PIPELINE_011');
    // Check and write are one statement: no open opportunity can slip in between.
    expect(prisma.crm_pipelines.updateMany).toHaveBeenCalledWith({
      where: { id: 2, opportunities: { none: { status: 'open' } } },
      data: { is_archived: true },
    });
    expect(audit.log).not.toHaveBeenCalled();
  });

  it('archives a pipeline without open opportunities', async () => {
    as('owner');
    const { service, prisma, audit } = setup();
    await service.update(2, { is_archived: true });
    expect(prisma.crm_pipelines.updateMany).toHaveBeenCalledWith({
      where: { id: 2, opportunities: { none: { status: 'open' } } },
      data: { is_archived: true },
    });
    expect(audit.log).toHaveBeenCalled();
  });

  it('an archived pipeline cannot become the default', async () => {
    as('owner');
    const { service } = setup([
      { id: 1, name: 'Ventas', is_default: true, is_archived: false, lost_reasons: [] },
      { id: 2, name: 'Viejo', is_default: false, is_archived: true, lost_reasons: [] },
    ]);
    expect(await codeOf(service.update(2, { is_default: true }))).toBe('CRM_PIPELINE_012');
  });

  it('saves lost reasons trimmed and without repeats', async () => {
    as('owner');
    const { service, prisma } = setup();
    await service.update(2, { lost_reasons: [' Precio ', 'Precio', 'Plazo'] });
    expect(prisma.crm_pipelines.updateMany).toHaveBeenCalledWith({
      where: { id: 2 },
      data: { lost_reasons: ['Precio', 'Plazo'] },
    });
  });

  it('reorder needs exactly the current ids', async () => {
    as('owner');
    const { service, tx } = setup();
    expect(await codeOf(service.reorder([2]))).toBe('CRM_PIPELINE_013');
    expect(await codeOf(service.reorder([2, 2]))).toBe('CRM_PIPELINE_013');
    await service.reorder([2, 1]);
    expect(tx.crm_pipelines.updateMany.mock.calls).toEqual([
      [{ where: { id: 2, store_id: STORE }, data: { sort_order: 0 } }],
      [{ where: { id: 1, store_id: STORE }, data: { sort_order: 1 } }],
    ]);
  });

  it('reorders every stage of a pipeline', async () => {
    as('owner');
    const { service, tx } = setup();
    expect(await codeOf(service.reorderStages(1, [13, 11]))).toBe('CRM_PIPELINE_013');
    await service.reorderStages(1, [13, 11, 12]);
    expect(tx.crm_pipeline_stages.updateMany.mock.calls.map((call: any[]) => call[0])).toEqual([
      { where: { id: 13, pipeline_id: 1, store_id: STORE }, data: { sort_order: 0 } },
      { where: { id: 11, pipeline_id: 1, store_id: STORE }, data: { sort_order: 1 } },
      { where: { id: 12, pipeline_id: 1, store_id: STORE }, data: { sort_order: 2 } },
    ]);
  });

  it('duplicates the active stages with their rules, never as default', async () => {
    as('owner');
    const { service, prisma } = setup();
    prisma.crm_pipelines.findFirst.mockResolvedValueOnce({
      id: 1,
      lost_reasons: ['Precio'],
      stages: [
        { name: 'Nuevo', kind: 'open', color: null, probability: 10, on_enter_add_segment_id: 7, on_enter_remove_segment_id: null, stale_after_days: 5 },
      ],
    } as any);
    await service.duplicate(1, { name: ' Copia ' });
    expect(prisma.crm_pipelines.create.mock.calls[0][0].data).toEqual({
      store_id: STORE,
      name: 'Copia',
      is_default: false,
      sort_order: 5,
      lost_reasons: ['Precio'],
      stages: {
        create: [
          {
            name: 'Nuevo',
            kind: 'open',
            color: null,
            probability: 10,
            on_enter_add_segment_id: 7,
            on_enter_remove_segment_id: null,
            stale_after_days: 5,
            store_id: STORE,
            sort_order: 0,
          },
        ],
      },
    });
  });

  it('any reader pins a pipeline for themselves; null unpins', async () => {
    as('seller');
    const { service, prisma } = setup();
    expect(await service.pin(2)).toEqual({ pipeline_id: 2 });
    // One atomic upsert on (store, user): two quick clicks never collide.
    expect(prisma.crm_pipeline_user_prefs.upsert).toHaveBeenCalledWith({
      where: { store_id_user_id: { store_id: STORE, user_id: SELLER } },
      create: { store_id: STORE, user_id: SELLER, pipeline_id: 2 },
      update: { pipeline_id: 2 },
    });
    expect(await service.pin(null)).toEqual({ pipeline_id: null });
    expect(prisma.crm_pipeline_user_prefs.deleteMany).toHaveBeenCalledWith({
      where: { user_id: SELLER },
    });
  });

  it('an archived pipeline cannot be pinned', async () => {
    as('seller');
    const { service } = setup([
      { id: 1, name: 'Ventas', is_default: true, is_archived: false, lost_reasons: [] },
      { id: 2, name: 'Viejo', is_default: false, is_archived: true, lost_reasons: [] },
    ]);
    expect(await codeOf(service.pin(2))).toBe('CRM_PIPELINE_001');
  });
});
