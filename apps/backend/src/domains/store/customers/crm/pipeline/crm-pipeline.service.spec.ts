import { Prisma } from '@prisma/client';
import { RequestContextService } from '@common/context/request-context.service';
import { VendixHttpException } from '../../../../../common/errors';
import { CrmPipelineService } from './crm-pipeline.service';
import { CrmQuotationListener } from './crm-quotation.listener';

const STORE = 10;
const OWNER = 1;
const SELLER = 2;
const STAFF = 3;
const CUSTOMER = 4;
/** QUI-1220: a seller sees what they own or help with. */
const SELLER_VISIBLE = {
  OR: [{ owner_user_id: SELLER }, { assignees: { some: { user_id: SELLER } } }],
};

const STAGES = [
  { id: 101, pipeline_id: 1, name: 'Nuevo', kind: 'open', probability: 10, color: null, sort_order: 0, is_active: true },
  { id: 102, pipeline_id: 1, name: 'Cotizado', kind: 'open', probability: 60, color: null, sort_order: 2, is_active: true },
  { id: 103, pipeline_id: 1, name: 'Ganado', kind: 'won', probability: 100, color: null, sort_order: 3, is_active: true },
  { id: 104, pipeline_id: 1, name: 'Perdido', kind: 'lost', probability: 0, color: null, sort_order: 4, is_active: true },
  { id: 201, pipeline_id: 2, name: 'Otro', kind: 'open', probability: null, color: null, sort_order: 0, is_active: true },
];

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

function opportunity(overrides: Record<string, unknown> = {}) {
  const base = {
    id: 500,
    store_id: STORE,
    customer_id: CUSTOMER,
    pipeline_id: 1,
    stage_id: 101,
    title: 'Dotación oficina',
    amount: new Prisma.Decimal('1500000'),
    currency: 'COP',
    status: 'open',
    owner_user_id: SELLER,
    quotation_id: null,
    order_id: null,
    expected_close_date: new Date('2026-11-15T00:00:00Z'),
    won_at: null,
    lost_at: null,
    lost_reason: null,
    sort_order: 0,
    created_at: new Date(),
    updated_at: new Date(),
    customer: { id: CUSTOMER, first_name: 'Laura', last_name: 'Pérez', person_type: null },
    owner: { id: SELLER, first_name: 'Sam', last_name: null },
    quotation: null,
    person_type: null,
    probability: null,
    source: null,
    stage_entered_at: null,
    assignees: [],
    products: [],
    _count: { attachments: 0 },
    ...overrides,
  };
  return { ...base, stage: STAGES.find((s) => s.id === base.stage_id) };
}

function setup(options: { staff?: boolean } = {}) {
  let current: any = opportunity();
  const prisma = {
    store_users: {
      findFirst: jest.fn(async (..._args: any[]) => (options.staff === false ? null : { id: 8 })),
      updateMany: jest.fn(async (..._args: any[]) => ({ count: 1 })),
    },
    quotations: { findFirst: jest.fn(async (..._args: any[]) => ({ customer_id: CUSTOMER })) },
    crm_pipelines: {
      findMany: jest.fn(async (..._args: any[]) => [
        { id: 1, name: 'Ventas', is_default: true, stages: STAGES.filter((s) => s.pipeline_id === 1) },
        { id: 2, name: 'Mayoristas', is_default: false, stages: STAGES.filter((s) => s.pipeline_id === 2) },
      ]),
      findFirst: jest.fn(async (..._args: any[]) => ({ id: 1 })),
    },
    crm_pipeline_stages: {
      findFirst: jest.fn(async ({ where, orderBy }: any) => {
        if (where.id) return STAGES.find((s) => s.id === where.id) ?? null;
        if (orderBy) {
          return (
            STAGES.find(
              (s) =>
                s.pipeline_id === where.pipeline_id &&
                (!where.kind || s.kind === where.kind) &&
                (where.is_active === undefined || s.is_active === where.is_active),
            ) ?? null
          );
        }
        return null;
      }),
      updateMany: jest.fn(async (..._args: any[]) => ({ count: 1 })),
      create: jest.fn(async ({ data }: any) => ({ id: 300, ...data })),
    },
    crm_opportunities: {
      count: jest.fn(async (..._args: any[]) => 0),
      findMany: jest.fn(async (..._args: any[]) => [current]),
      findFirst: jest.fn(async ({ where }: any) => {
        if (where?.stage_id !== undefined) return { sort_order: 4 };
        return current;
      }),
      create: jest.fn(async ({ data }: any) => {
        current = opportunity({ ...data, id: 501 });
        return current;
      }),
      updateMany: jest.fn(async ({ data }: any) => {
        current = opportunity({ ...current, ...data });
        return { count: 1 };
      }),
    },
    crm_segments: { count: jest.fn(async (..._args: any[]) => 1) },
    crm_tasks: { findMany: jest.fn(async (..._args: any[]) => []) },
    crm_opportunity_assignees: {
      deleteMany: jest.fn(async (..._args: any[]) => ({ count: 0 })),
      createMany: jest.fn(async (..._args: any[]) => ({ count: 0 })),
    },
    crm_opportunity_attachments: {
      findMany: jest.fn(async (..._args: any[]) => []),
    },
    crm_opportunity_products: {
      deleteMany: jest.fn(async (..._args: any[]) => ({ count: 0 })),
      createMany: jest.fn(async (..._args: any[]) => ({ count: 0 })),
    },
    crm_pipeline_user_prefs: { findFirst: jest.fn(async (..._args: any[]) => null) },
    products: { count: jest.fn(async ({ where }: any) => where.id.in.length) },
  } as Record<string, any>;
  prisma.withoutScope = () => prisma;
  const audit = { log: jest.fn(async (..._args: any[]) => undefined) };
  const bootstrap = { ensureDefaultCrmPipeline: jest.fn(async (..._args: any[]) => ({ id: 1 })) };
  const segmentMembers = {
    applyStageRule: jest.fn(async (..._args: any[]) => ({ added: null, removed: null })),
  };
  const dispatcher = { notify: jest.fn(async (..._args: any[]) => []) };
  const s3 = { deleteFile: jest.fn(async (..._args: any[]) => undefined) };
  const service = new CrmPipelineService(
    prisma as any,
    audit as any,
    bootstrap as any,
    segmentMembers as any,
    dispatcher as any,
    s3 as any,
  );
  return { service, prisma, audit, bootstrap, segmentMembers, dispatcher, s3 };
}

async function codeOf(promise: Promise<unknown>) {
  const error = await promise.then(() => null, (caught: unknown) => caught);
  expect(error).toBeInstanceOf(VendixHttpException);
  return (error as VendixHttpException).errorCode;
}

afterEach(() => jest.restoreAllMocks());

describe('CrmPipelineService', () => {
  it('creates the default pipeline when the store has none', async () => {
    as('owner');
    const { service, prisma, bootstrap } = setup();
    prisma.crm_pipelines.findMany.mockResolvedValueOnce([]);
    await service.listPipelines();
    expect(bootstrap.ensureDefaultCrmPipeline).toHaveBeenCalledWith({ store_id: STORE });
  });

  it('board groups cards by stage with count, total and stage probability', async () => {
    as('owner');
    const { service } = setup();
    const board = await service.board({});

    expect(board.pipeline).toMatchObject({ id: 1, name: 'Ventas', is_default: true, lost_reasons: [] });
    expect(board.stages.map((stage) => [stage.id, stage.count])).toEqual([
      [101, 1],
      [102, 0],
      [103, 0],
      [104, 0],
    ]);
    expect(board.stages[0].total_amount).toBe('1500000.00');
    expect(board.stages[0].opportunities[0]).toMatchObject({
      id: 500,
      amount: '1500000',
      probability: 10,
      expected_close_date: '2026-11-15',
      owner: { id: SELLER },
    });
  });

  it('a seller only sees the opportunities they own or help with (QUI-1220)', async () => {
    as('seller');
    const { service, prisma } = setup();
    await service.board({});
    expect(prisma.crm_opportunities.findMany.mock.calls[0][0].where.AND).toEqual([
      { pipeline_id: 1 },
      { OR: [{ owner_user_id: SELLER }, { assignees: { some: { user_id: SELLER } } }] },
    ]);
  });

  it('creates in the first open stage, owned by its creator', async () => {
    as('seller');
    const { service, prisma } = setup();
    const created = await service.create({
      customer_id: CUSTOMER,
      title: ' Uniformes ',
      amount: 800000,
      expected_close_date: '2026-12-01',
    });
    expect(prisma.crm_opportunities.create.mock.calls[0][0].data).toMatchObject({
      store_id: STORE,
      customer_id: CUSTOMER,
      pipeline_id: 1,
      stage_id: 101,
      title: 'Uniformes',
      amount: 800000,
      owner_user_id: SELLER,
      status: 'open',
      sort_order: 5,
      expected_close_date: new Date('2026-12-01T00:00:00.000Z'),
    });
    expect(created.id).toBe(501);
  });

  it('placing a customer on the board moves their profile stage too', async () => {
    as('seller');
    const { service, prisma } = setup();
    await service.create({ customer_id: CUSTOMER, title: 'Uniformes', stage_id: 102 });
    expect(prisma.store_users.updateMany).toHaveBeenLastCalledWith({
      where: { user_id: CUSTOMER },
      data: { crm_stage_id: 102 },
    });

    await service.move(501, { stage_id: 103 });
    expect(prisma.store_users.updateMany).toHaveBeenLastCalledWith({
      where: { user_id: CUSTOMER },
      data: { crm_stage_id: 103 },
    });
  });

  it('a rejected move leaves the profile stage alone', async () => {
    as('seller');
    const { service, prisma } = setup();
    await codeOf(service.move(500, { stage_id: 104 }));
    expect(prisma.store_users.updateMany).not.toHaveBeenCalled();
  });

  it('a seller cannot give an opportunity to someone else', async () => {
    as('seller');
    const { service, prisma } = setup();
    expect(
      await codeOf(
        service.create({ customer_id: CUSTOMER, title: 'X', owner_user_id: STAFF }),
      ),
    ).toBe('CRM_ASSIGN_001');
    expect(prisma.crm_opportunities.create).not.toHaveBeenCalled();
  });

  it('rejects a quotation of another customer', async () => {
    as('owner');
    const { service, prisma } = setup();
    prisma.quotations.findFirst.mockResolvedValueOnce({ customer_id: 999 });
    expect(
      await codeOf(service.create({ customer_id: CUSTOMER, title: 'X', quotation_id: 7 })),
    ).toBe('CRM_OPPORTUNITY_002');
  });

  it('moving into a won stage wins it and stamps won_at', async () => {
    as('seller');
    const { service, prisma, audit } = setup();
    const moved = await service.move(500, { stage_id: 103 });
    expect(prisma.crm_opportunities.updateMany.mock.calls[0][0].data).toMatchObject({
      stage_id: 103,
      status: 'won',
      won_at: expect.any(Date),
      lost_at: null,
      lost_reason: null,
    });
    expect(moved.status).toBe('won');
    expect(audit.log).toHaveBeenCalledWith(
      expect.objectContaining({
        resource: 'crm_opportunities',
        oldValues: { status: 'open', stage_id: 101 },
      }),
    );
  });

  it('moving into a lost stage needs a reason', async () => {
    as('seller');
    const { service, prisma } = setup();
    expect(await codeOf(service.move(500, { stage_id: 104 }))).toBe('CRM_PIPELINE_003');
    expect(prisma.crm_opportunities.updateMany).not.toHaveBeenCalled();

    const lost = await service.lose(500, 'Precio');
    expect(lost).toMatchObject({ status: 'lost', lost_reason: 'Precio', stage_id: 104 });
  });

  it('moving back to an open stage reopens and clears the close data', async () => {
    as('seller');
    const { service, prisma } = setup();
    prisma.crm_opportunities.findFirst.mockResolvedValueOnce(
      opportunity({ stage_id: 104, status: 'lost', lost_reason: 'Precio', lost_at: new Date() }),
    );
    await service.move(500, { stage_id: 102, sort_order: 0 });
    expect(prisma.crm_opportunities.updateMany.mock.calls[0][0].data).toEqual({
      stage_id: 102,
      sort_order: 0,
      // QUI-1220: a stage change restarts days in stage and the own probability.
      stage_entered_at: expect.any(Date),
      probability: null,
      status: 'open',
      won_at: null,
      lost_at: null,
      lost_reason: null,
    });
  });

  it('rejects a stage of another pipeline', async () => {
    as('owner');
    const { service } = setup();
    expect(await codeOf(service.move(500, { stage_id: 201 }))).toBe('CRM_PIPELINE_002');
  });

  it('an opportunity the seller does not own answers 404', async () => {
    as('seller');
    const { service, prisma } = setup();
    prisma.crm_opportunities.findFirst.mockResolvedValueOnce(null);
    expect(await codeOf(service.win(600))).toBe('CRM_OPPORTUNITY_001');
  });

  describe('remove (QUI-1043 H2)', () => {
    it('deletes the opportunity, audits its snapshot and the customer follows its latest remaining one', async () => {
      as('owner');
      const { service, prisma, audit } = setup();
      prisma.crm_opportunities.deleteMany = jest.fn(async (..._args: any[]) => ({ count: 1 }));
      prisma.crm_opportunities.findFirst
        .mockResolvedValueOnce(opportunity())
        .mockResolvedValueOnce({ stage_id: 102 });

      await expect(service.remove(500)).resolves.toEqual({ id: 500 });

      expect(prisma.crm_opportunities.deleteMany).toHaveBeenCalledWith({ where: { id: 500 } });
      expect(audit.log).toHaveBeenCalledWith(
        expect.objectContaining({
          userId: OWNER,
          storeId: STORE,
          action: 'DELETE',
          resource: 'crm_opportunities',
          resourceId: 500,
          oldValues: expect.objectContaining({
            id: 500,
            title: 'Dotación oficina',
            amount: '1500000',
            stage_id: 101,
            customer: expect.objectContaining({ id: CUSTOMER }),
          }),
        }),
      );
      expect(prisma.crm_opportunities.findFirst).toHaveBeenLastCalledWith(
        expect.objectContaining({ where: { customer_id: CUSTOMER } }),
      );
      expect(prisma.store_users.updateMany).toHaveBeenCalledWith({
        where: { user_id: CUSTOMER },
        data: { crm_stage_id: 102 },
      });
    });

    it('with no opportunity left the customer keeps the stage it reached', async () => {
      as('owner');
      const { service, prisma } = setup();
      prisma.crm_opportunities.deleteMany = jest.fn(async (..._args: any[]) => ({ count: 1 }));
      prisma.crm_opportunities.findFirst
        .mockResolvedValueOnce(opportunity())
        .mockResolvedValueOnce(null);

      await service.remove(500);

      expect(prisma.store_users.updateMany).not.toHaveBeenCalled();
    });

    it('an opportunity the seller cannot see answers 404 and nothing is deleted or audited', async () => {
      as('seller');
      const { service, prisma, audit } = setup();
      prisma.crm_opportunities.deleteMany = jest.fn(async (..._args: any[]) => ({ count: 1 }));
      prisma.crm_opportunities.findFirst.mockResolvedValueOnce(null);

      expect(await codeOf(service.remove(600))).toBe('CRM_OPPORTUNITY_001');
      expect(prisma.crm_opportunities.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { AND: [{ id: 600 }, SELLER_VISIBLE] },
        }),
      );
      expect(prisma.crm_opportunities.deleteMany).not.toHaveBeenCalled();
      expect(audit.log).not.toHaveBeenCalled();
    });
  });

  it('only see-all edits stages, and an active stage with open cards cannot be deactivated', async () => {
    as('seller');
    const seller = setup();
    expect(await codeOf(seller.service.updateStage(101, { is_active: false }))).toBe(
      'CRM_PIPELINE_007',
    );

    jest.restoreAllMocks();
    as('owner');
    const owner = setup();
    owner.prisma.crm_opportunities.count.mockResolvedValueOnce(2);
    expect(await codeOf(owner.service.updateStage(101, { is_active: false }))).toBe(
      'CRM_PIPELINE_006',
    );
    expect(owner.prisma.crm_pipeline_stages.updateMany).not.toHaveBeenCalled();
  });

  describe('tasks that move the opportunity', () => {
    it('lists the open opportunities of a customer with board, stage and active stages, seller only theirs', async () => {
      as('seller');
      const { service, prisma } = setup();
      prisma.crm_opportunities.findMany.mockResolvedValueOnce([
        {
          id: 500,
          title: 'Dotación oficina',
          stage: STAGES[0],
          pipeline: { id: 1, name: 'Ventas', stages: STAGES.slice(0, 4) },
        },
      ]);

      const rows = await service.openForCustomer({ customer_id: CUSTOMER });

      const args = prisma.crm_opportunities.findMany.mock.calls[0][0];
      expect(args.where).toEqual({
        AND: [{ customer_id: CUSTOMER, status: 'open' }, SELLER_VISIBLE],
      });
      expect(args.select.pipeline.select.stages.where).toEqual({ is_active: true });
      expect(rows).toEqual([
        {
          id: 500,
          title: 'Dotación oficina',
          pipeline: { id: 1, name: 'Ventas' },
          stage: STAGES[0],
          stages: STAGES.slice(0, 4),
        },
      ]);
    });

    it('adds the opportunity of the task being edited when it is not in the first page', async () => {
      as('seller');
      const { service, prisma } = setup();
      const row = (id: number) => ({
        id,
        title: `Oportunidad ${id}`,
        stage: STAGES[0],
        pipeline: { id: 1, name: 'Ventas', stages: STAGES.slice(0, 4) },
      });
      const open = [{ customer_id: CUSTOMER, status: 'open' }, SELLER_VISIBLE];

      prisma.crm_opportunities.findMany.mockResolvedValueOnce([row(500), row(501)]);
      prisma.crm_opportunities.findFirst.mockResolvedValueOnce(row(900));
      const rows = await service.openForCustomer({ customer_id: CUSTOMER, include_id: 900 });
      expect(rows.map((item) => item.id)).toEqual([500, 501, 900]);
      expect(prisma.crm_opportunities.findFirst.mock.calls[0][0].where).toEqual({
        AND: [{ id: 900 }, ...open],
      });

      // Already in the page: no second read. Closed or not visible: not added.
      prisma.crm_opportunities.findFirst.mockClear();
      prisma.crm_opportunities.findMany.mockResolvedValueOnce([row(500)]);
      await service.openForCustomer({ customer_id: CUSTOMER, include_id: 500 });
      expect(prisma.crm_opportunities.findFirst).not.toHaveBeenCalled();

      prisma.crm_opportunities.findMany.mockResolvedValueOnce([row(500)]);
      prisma.crm_opportunities.findFirst.mockResolvedValueOnce(null);
      const without = await service.openForCustomer({ customer_id: CUSTOMER, include_id: 901 });
      expect(without.map((item) => item.id)).toEqual([500]);
    });

    it('a target stage must be an active, non-lost stage of the opportunity board', async () => {
      as('seller');
      const { service, prisma } = setup();
      await expect(service.assertTaskTargetStage(500, 102)).resolves.toBeUndefined();
      await expect(service.assertTaskTargetStage(500, 103)).resolves.toBeUndefined();
      expect(await codeOf(service.assertTaskTargetStage(500, 104))).toBe('CRM_TASK_002');
      expect(await codeOf(service.assertTaskTargetStage(500, 201))).toBe('CRM_TASK_002');
      expect(await codeOf(service.assertTaskTargetStage(500, 999))).toBe('CRM_TASK_002');
      prisma.crm_pipeline_stages.findFirst.mockResolvedValueOnce({ ...STAGES[1], is_active: false });
      expect(await codeOf(service.assertTaskTargetStage(500, 102))).toBe('CRM_TASK_002');
    });

    it('completing the task moves the opportunity like the board, even for someone who does not own it', async () => {
      as('owner');
      const { service, prisma, audit } = setup();
      jest.spyOn(RequestContextService, 'getContext').mockReturnValue({
        store_id: STORE,
        user_id: STAFF,
        is_super_admin: false,
        is_owner: false,
        permissions: ['store:crm_tasks:manage'],
      });

      const move = await service.moveForTask(500, 102);

      expect(move).toEqual({
        moved: true,
        reason: null,
        stage: { id: 102, name: 'Cotizado', kind: 'open' },
      });
      expect(prisma.crm_opportunities.findFirst.mock.calls[0][0].where).toEqual({ id: 500 });
      expect(prisma.crm_opportunities.updateMany.mock.calls[0][0]).toMatchObject({
        where: { id: 500 },
        data: { stage_id: 102, status: 'open', sort_order: 5 },
      });
      expect(prisma.store_users.updateMany).toHaveBeenCalledWith({
        where: { user_id: CUSTOMER },
        data: { crm_stage_id: 102 },
      });
      expect(audit.log).not.toHaveBeenCalled();
    });

    it('a won target stage wins the opportunity', async () => {
      as('seller');
      const { service, prisma, audit } = setup();
      const move = await service.moveForTask(500, 103);
      expect(move.moved).toBe(true);
      expect(prisma.crm_opportunities.updateMany.mock.calls[0][0].data).toMatchObject({
        stage_id: 103,
        status: 'won',
        won_at: expect.any(Date),
      });
      expect(audit.log).toHaveBeenCalledWith(
        expect.objectContaining({ metadata: { reason: 'crm_opportunity_status' } }),
      );
    });

    it('nothing moves when the opportunity is closed, gone, already there or the stage is no longer valid', async () => {
      as('owner');
      const { service, prisma } = setup();

      prisma.crm_opportunities.findFirst.mockResolvedValueOnce(opportunity({ status: 'won', stage_id: 103 }));
      expect(await service.moveForTask(500, 102)).toEqual({
        moved: false,
        reason: 'opportunity_closed',
        stage: { id: 102, name: 'Cotizado', kind: 'open' },
      });

      prisma.crm_opportunities.findFirst.mockResolvedValueOnce(null);
      expect((await service.moveForTask(500, 102)).reason).toBe('opportunity_missing');

      expect((await service.moveForTask(500, 101)).reason).toBe('already_in_stage');
      expect((await service.moveForTask(500, 104)).reason).toBe('stage_unavailable');
      expect((await service.moveForTask(500, 201)).reason).toBe('stage_unavailable');

      expect(prisma.crm_opportunities.updateMany).not.toHaveBeenCalled();
    });

    it('the board still only lets a seller move what they own', async () => {
      as('seller');
      const { service, prisma } = setup();
      prisma.crm_opportunities.findFirst.mockResolvedValueOnce(null);
      expect(await codeOf(service.move(500, { stage_id: 102 }))).toBe('CRM_OPPORTUNITY_001');
      expect(prisma.crm_opportunities.findFirst.mock.calls[0][0].where).toEqual({
        AND: [{ id: 500 }, SELLER_VISIBLE],
      });
      expect(prisma.crm_opportunities.updateMany).not.toHaveBeenCalled();
    });
  });

  it('winByQuotation wins only open opportunities of the store and links the order', async () => {
    as('owner');
    const { service, prisma } = setup();
    prisma.crm_opportunities.findMany.mockResolvedValueOnce([
      { id: 500, pipeline_id: 1, customer_id: 42 },
    ]);
    const won = await service.winByQuotation(STORE, 7, 88);
    expect(won).toBe(1);
    expect(prisma.crm_opportunities.findMany.mock.calls[0][0].where).toEqual({
      store_id: STORE,
      quotation_id: 7,
      status: 'open',
    });
    expect(prisma.crm_opportunities.updateMany.mock.calls[0][0]).toEqual({
      where: { id: 500, status: 'open' },
      data: expect.objectContaining({
        stage_id: 103,
        status: 'won',
        won_at: expect.any(Date),
        order_id: 88,
      }),
    });
    // The profile stage follows the won stage, in the store of the event.
    expect(prisma.store_users.updateMany).toHaveBeenLastCalledWith({
      where: { store_id: STORE, user_id: 42 },
      data: { crm_stage_id: 103 },
    });
  });
});

describe('CrmPipelineService · QUI-1220 board and opportunity data', () => {
  const DAY = 24 * 60 * 60 * 1000;

  it('opens the pinned pipeline when no pipeline is asked, else the default', async () => {
    as('owner');
    const ctx = setup();
    ctx.prisma.crm_pipeline_user_prefs.findFirst.mockResolvedValueOnce({ pipeline_id: 2 });
    const pinned = await ctx.service.board({});
    expect(pinned.pipeline.id).toBe(2);
    expect(pinned.pinned_pipeline_id).toBe(2);

    const fallback = await ctx.service.board({});
    expect(fallback.pipeline.id).toBe(1);
    expect(fallback.pinned_pipeline_id).toBeNull();
  });

  it('archived pipelines leave the selector and are never opened by default', async () => {
    as('owner');
    const ctx = setup();
    ctx.prisma.crm_pipelines.findMany.mockResolvedValue([
      { id: 1, name: 'Ventas', is_default: true, is_archived: false, lost_reasons: ['Precio'], stages: STAGES.filter((s) => s.pipeline_id === 1) },
      { id: 2, name: 'Viejo', is_default: false, is_archived: true, lost_reasons: [], stages: STAGES.filter((s) => s.pipeline_id === 2) },
    ]);
    ctx.prisma.crm_pipeline_user_prefs.findFirst.mockResolvedValueOnce({ pipeline_id: 2 });
    const board = await ctx.service.board({});
    expect(board.pipeline.id).toBe(1);
    expect(board.pipeline.lost_reasons).toEqual(['Precio']);
    expect(board.pipelines.map((p: { id: number }) => p.id)).toEqual([1]);
    expect((await ctx.service.listPipelines()).map((p) => p.id)).toEqual([1]);
    expect((await ctx.service.listPipelines({ includeArchived: true })).map((p) => p.id)).toEqual([1, 2]);
  });

  it('column and pipeline carry the weighted value; own probability wins over the stage', async () => {
    as('owner');
    const ctx = setup();
    ctx.prisma.crm_opportunities.findMany.mockResolvedValueOnce([
      opportunity({ id: 1, amount: new Prisma.Decimal('1000'), probability: null }),
      opportunity({ id: 2, amount: new Prisma.Decimal('2000'), probability: 50 }),
    ]);
    const board = await ctx.service.board({});
    const column = board.stages.find((s: { id: number }) => s.id === 101)!;
    expect(column.total_amount).toBe('3000.00');
    // 1000 × 10 % (stage) + 2000 × 50 % (own)
    expect(column.weighted_amount).toBe('1100.00');
    expect(board.totals).toEqual({ open_count: 2, open_amount: '3000.00', weighted_amount: '1100.00' });
    const own = column.opportunities.find((o: { id: number }) => o.id === 2)!;
    expect(own).toMatchObject({ probability: 50, own_probability: 50, weighted_amount: 1000 });
  });

  it('days in stage and the stale alert follow the stage threshold; stale=true filters', async () => {
    as('owner');
    const ctx = setup();
    const stale = { ...STAGES[0], stale_after_days: 5 };
    const rows = () =>
      [
        opportunity({ id: 1, stage_entered_at: new Date(Date.now() - 6 * DAY) }),
        opportunity({ id: 2, stage_entered_at: new Date(Date.now() - 2 * DAY) }),
      ].map((row) => ({ ...row, stage: stale }));
    ctx.prisma.crm_opportunities.findMany.mockResolvedValueOnce(rows());
    const all = await ctx.service.board({});
    const cards = all.stages[0].opportunities;
    expect(cards.map((c: { id: number; days_in_stage: number; is_stale: boolean }) => [c.id, c.days_in_stage, c.is_stale])).toEqual([
      [2, 2, false],
      [1, 6, true],
    ]);
    expect(all.stages[0].stale_count).toBe(1);

    ctx.prisma.crm_opportunities.findMany.mockResolvedValueOnce(rows());
    const only = await ctx.service.board({ stale: 'true' });
    expect(only.stages[0].opportunities.map((c: { id: number }) => c.id)).toEqual([1]);
  });

  it('cards carry pending tasks (own or of the customer), the next one and the last activity', async () => {
    as('owner');
    const ctx = setup();
    const later = new Date(Date.now() + DAY);
    const touched = new Date(Date.now() + 1000);
    ctx.prisma.crm_tasks.findMany
      .mockResolvedValueOnce([
        { id: 9, title: 'Llamar', due_at: later, opportunity_id: 500, customer_id: CUSTOMER },
        { id: 10, title: 'Enviar catálogo', due_at: null, opportunity_id: null, customer_id: CUSTOMER },
        { id: 11, title: 'Otra', due_at: null, opportunity_id: 999, customer_id: CUSTOMER },
      ])
      .mockResolvedValueOnce([{ opportunity_id: 500, updated_at: touched }]);
    const board = await ctx.service.board({});
    expect(board.stages[0].opportunities[0]).toMatchObject({
      pending_tasks: 2,
      next_task: { id: 9, title: 'Llamar', due_at: later },
      last_activity_at: touched,
    });
  });

  it('the next task of a seller only reads loose customer tasks they can see', async () => {
    as('seller');
    const ctx = setup();
    await ctx.service.board({});
    const where = ctx.prisma.crm_tasks.findMany.mock.calls[0][0].where;
    expect(where).toEqual({
      status: 'pending',
      OR: [
        { opportunity_id: { in: expect.any(Array) } },
        {
          AND: [
            { opportunity_id: null, customer_id: { in: [CUSTOMER] } },
            {
              OR: [
                { assigned_user_id: SELLER },
                { created_by_user_id: SELLER },
                { supporters: { some: { user_id: SELLER } } },
              ],
            },
          ],
        },
      ],
    });
  });

  it('whoever sees all the tasks reads every loose customer task for the next task', async () => {
    as('owner');
    const ctx = setup();
    await ctx.service.board({});
    const loose = ctx.prisma.crm_tasks.findMany.mock.calls[0][0].where.OR[1];
    expect(loose).toEqual({ AND: [{ opportunity_id: null, customer_id: { in: [CUSTOMER] } }, {}] });
  });

  it('filters by tag, source and close date range', async () => {
    as('owner');
    const ctx = setup();
    await ctx.service.board({ tag_id: 7, source: 'whatsapp', close_from: '2026-12-01', close_to: '2026-12-31' });
    const and = ctx.prisma.crm_opportunities.findMany.mock.calls[0][0].where.AND;
    expect(and).toEqual(
      expect.arrayContaining([
        { source: 'whatsapp' },
        { customer: { crm_customer_tags: { some: { tag_id: 7, store_id: STORE } } } },
        {
          expected_close_date: {
            gte: new Date('2026-12-01T00:00:00.000Z'),
            lte: new Date('2026-12-31T00:00:00.000Z'),
          },
        },
      ]),
    );
  });

  it('owner=me includes the opportunities where I am an auxiliary', async () => {
    as('owner');
    const ctx = setup();
    await ctx.service.board({ owner: 'me' });
    expect(ctx.prisma.crm_opportunities.findMany.mock.calls[0][0].where.AND).toContainEqual({
      OR: [{ owner_user_id: OWNER }, { assignees: { some: { user_id: OWNER } } }],
    });
  });

  it('creates with person type, probability, source, auxiliaries and products, and notifies the new people', async () => {
    as('owner');
    const ctx = setup();
    await ctx.service.create({
      customer_id: CUSTOMER,
      title: 'Dotación',
      person_type: 'juridica',
      probability: 40,
      source: 'referral',
      assignee_ids: [STAFF, OWNER, STAFF],
      product_ids: [31, 32],
    });
    expect(ctx.prisma.crm_opportunities.create.mock.calls[0][0].data).toMatchObject({
      person_type: 'juridica',
      probability: 40,
      source: 'referral',
      owner_user_id: OWNER,
      stage_entered_at: expect.any(Date),
    });
    // The main owner is never an auxiliary; duplicates collapse.
    expect(ctx.prisma.crm_opportunity_assignees.createMany.mock.calls[0][0].data).toEqual([
      { store_id: STORE, opportunity_id: 501, user_id: STAFF },
    ]);
    expect(ctx.prisma.crm_opportunity_products.createMany.mock.calls[0][0].data).toEqual([
      { store_id: STORE, opportunity_id: 501, product_id: 31 },
      { store_id: STORE, opportunity_id: 501, product_id: 32 },
    ]);
    expect(ctx.dispatcher.notify).toHaveBeenCalledWith(
      expect.objectContaining({ user_ids: [STAFF], type: 'crm_opportunity_assigned' }),
    );
  });

  it('without an explicit source it takes the customer origin, else manual', async () => {
    as('owner');
    const ctx = setup();
    ctx.prisma.store_users.findFirst
      .mockResolvedValueOnce({ id: 8 }) // isStoreCustomer
      .mockResolvedValueOnce({ crm_source: 'meta_ad' });
    await ctx.service.create({ customer_id: CUSTOMER, title: 'A' });
    expect(ctx.prisma.crm_opportunities.create.mock.calls[0][0].data.source).toBe('meta_ad');
  });

  it('rejects products of another store', async () => {
    as('owner');
    const ctx = setup();
    ctx.prisma.products.count.mockResolvedValueOnce(1);
    expect(
      await codeOf(ctx.service.create({ customer_id: CUSTOMER, title: 'A', product_ids: [1, 2] })),
    ).toBe('CRM_OPPORTUNITY_003');
    expect(ctx.prisma.crm_opportunities.create).not.toHaveBeenCalled();
  });

  it('a seller cannot add someone else as auxiliary', async () => {
    as('seller');
    const ctx = setup();
    expect(
      await codeOf(ctx.service.update(500, { assignee_ids: [STAFF] })),
    ).toBe('CRM_ASSIGN_001');
    expect(ctx.prisma.crm_opportunity_assignees.createMany).not.toHaveBeenCalled();
  });

  describe('auxiliary owner (QUI-1220 H1)', () => {
    /** STAFF owns it; the seller only helps. */
    const helped = (assignees: number[] = [SELLER]) =>
      opportunity({
        owner_user_id: STAFF,
        owner: { id: STAFF, first_name: 'Ana', last_name: null },
        assignees: assignees.map((id) => ({ user: { id, first_name: `U${id}`, last_name: null } })),
      });

    it('cannot take the opportunity from its main owner', async () => {
      as('seller');
      const ctx = setup();
      ctx.prisma.crm_opportunities.findFirst.mockResolvedValue(helped());
      expect(await codeOf(ctx.service.update(500, { owner_user_id: SELLER }))).toBe(
        'CRM_ASSIGN_001',
      );
      expect(ctx.prisma.crm_opportunities.updateMany).not.toHaveBeenCalled();
      expect(ctx.prisma.crm_opportunity_assignees.deleteMany).not.toHaveBeenCalled();
    });

    it('cannot delete it', async () => {
      as('seller');
      const ctx = setup();
      ctx.prisma.crm_opportunities.deleteMany = jest.fn(async (..._args: any[]) => ({ count: 1 }));
      ctx.prisma.crm_opportunities.findFirst.mockResolvedValue(helped());
      expect(await codeOf(ctx.service.remove(500))).toBe('CRM_ASSIGN_001');
      expect(ctx.prisma.crm_opportunities.deleteMany).not.toHaveBeenCalled();
      expect(ctx.audit.log).not.toHaveBeenCalled();
    });

    it('cannot remove another auxiliary', async () => {
      as('seller');
      const ctx = setup();
      ctx.prisma.crm_opportunities.findFirst.mockResolvedValue(helped([SELLER, 7]));
      expect(await codeOf(ctx.service.update(500, { assignee_ids: [SELLER] }))).toBe(
        'CRM_ASSIGN_001',
      );
      expect(ctx.prisma.crm_opportunity_assignees.deleteMany).not.toHaveBeenCalled();
    });

    it('can leave the opportunity (remove only themselves)', async () => {
      as('seller');
      const ctx = setup();
      ctx.prisma.crm_opportunities.findFirst.mockResolvedValue(helped([SELLER, 7]));
      await ctx.service.update(500, { assignee_ids: [7] });
      expect(ctx.prisma.crm_opportunity_assignees.deleteMany).toHaveBeenCalled();
      expect(ctx.prisma.crm_opportunity_assignees.createMany.mock.calls[0][0].data).toEqual([
        expect.objectContaining({ user_id: 7 }),
      ]);
    });

    it('the main owner seller still deletes their own opportunity', async () => {
      as('seller');
      const ctx = setup();
      ctx.prisma.crm_opportunities.deleteMany = jest.fn(async (..._args: any[]) => ({ count: 1 }));
      ctx.prisma.crm_opportunities.findFirst
        .mockResolvedValueOnce(opportunity())
        .mockResolvedValueOnce(null);
      await expect(ctx.service.remove(500)).resolves.toEqual({ id: 500 });
      expect(ctx.prisma.crm_opportunities.deleteMany).toHaveBeenCalledWith({ where: { id: 500 } });
    });
  });

  it('deleting an opportunity deletes its attachment files and audits them (H12)', async () => {
    as('owner');
    const ctx = setup();
    ctx.prisma.crm_opportunities.deleteMany = jest.fn(async (..._args: any[]) => ({ count: 1 }));
    ctx.prisma.crm_opportunities.findFirst
      .mockResolvedValueOnce(opportunity())
      .mockResolvedValueOnce(null);
    const files = [
      { id: 1, file_key: 'stores/x/a.pdf', file_name: 'a.pdf' },
      { id: 2, file_key: 'stores/x/b.docx', file_name: 'b.docx' },
    ];
    ctx.prisma.crm_opportunity_attachments.findMany.mockResolvedValueOnce(files);
    ctx.s3.deleteFile.mockRejectedValueOnce(new Error('S3 down'));

    await expect(ctx.service.remove(500)).resolves.toEqual({ id: 500 });

    expect(ctx.s3.deleteFile.mock.calls.map((call) => call[0])).toEqual([
      'stores/x/a.pdf',
      'stores/x/b.docx',
    ]);
    expect(ctx.audit.log).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'DELETE',
        oldValues: expect.objectContaining({ attachments: files }),
      }),
    );
  });

  it('editing a row from before QUI-1220 keeps its days in stage (H12)', async () => {
    as('owner');
    const ctx = setup();
    const before = new Date('2026-12-01T10:00:00Z');
    ctx.prisma.crm_opportunities.findFirst.mockResolvedValue(
      opportunity({ stage_entered_at: null, updated_at: before }),
    );
    await ctx.service.update(500, { title: 'Nuevo título' });
    expect(ctx.prisma.crm_opportunities.updateMany.mock.calls[0][0].data).toEqual({
      title: 'Nuevo título',
      stage_entered_at: before,
    });
  });

  it('touch (attachment activity) pins the stage date of an old row (H12)', async () => {
    const ctx = setup();
    const before = new Date('2026-12-01T10:00:00Z');
    ctx.prisma.crm_opportunities.findFirst.mockResolvedValueOnce({
      stage_entered_at: null,
      updated_at: before,
    });
    await ctx.service.touch(500);
    expect(ctx.prisma.crm_opportunities.updateMany).toHaveBeenCalledWith({
      where: { id: 500 },
      data: { updated_at: expect.any(Date), stage_entered_at: before },
    });
  });

  it('changing stage restarts days in stage and drops the own probability', async () => {
    as('owner');
    const ctx = setup();
    await ctx.service.move(500, { stage_id: 102 });
    expect(ctx.prisma.crm_opportunities.updateMany.mock.calls[0][0].data).toMatchObject({
      stage_id: 102,
      stage_entered_at: expect.any(Date),
      probability: null,
    });
  });

  it('reordering inside the same stage keeps days in stage', async () => {
    as('owner');
    const ctx = setup();
    await ctx.service.move(500, { stage_id: 101, sort_order: 0 });
    expect(ctx.prisma.crm_opportunities.updateMany.mock.calls[0][0].data).not.toHaveProperty(
      'stage_entered_at',
    );
  });
});

describe('CrmPipelineService · segment rule of a stage (QUI-1135)', () => {
  const RULED = { on_enter_add_segment_id: 7, on_enter_remove_segment_id: 8 };

  /** Stage 102 «Cotizado» carries the rule for the test. */
  function withRule(ctx: ReturnType<typeof setup>) {
    const find = ctx.prisma.crm_pipeline_stages.findFirst.getMockImplementation();
    ctx.prisma.crm_pipeline_stages.findFirst.mockImplementation(async (args: any) => {
      const stage = await find(args);
      return stage?.id === 102 ? { ...stage, ...RULED } : stage;
    });
  }

  it('moving an opportunity into a stage with a rule applies it to its customer', async () => {
    as('seller');
    const ctx = setup();
    withRule(ctx);
    await ctx.service.move(500, { stage_id: 102 });
    expect(ctx.segmentMembers.applyStageRule).toHaveBeenCalledTimes(1);
    expect(ctx.segmentMembers.applyStageRule).toHaveBeenCalledWith(
      CUSTOMER,
      expect.objectContaining({ id: 102, name: 'Cotizado', ...RULED }),
      500,
    );
  });

  it('with the rule off (default) moving changes no segment', async () => {
    as('seller');
    const ctx = setup();
    await ctx.service.move(500, { stage_id: 102 });
    expect(ctx.segmentMembers.applyStageRule).not.toHaveBeenCalled();
  });

  it('reordering inside the same stage does not apply the rule again', async () => {
    as('seller');
    const ctx = setup();
    withRule(ctx);
    await ctx.service.move(500, { stage_id: 102 });
    ctx.segmentMembers.applyStageRule.mockClear();
    await ctx.service.move(500, { stage_id: 102, sort_order: 0 });
    expect(ctx.segmentMembers.applyStageRule).not.toHaveBeenCalled();
  });

  it('completing a task that moves the opportunity into the stage applies the rule', async () => {
    as('seller');
    const ctx = setup();
    withRule(ctx);
    const moved = await ctx.service.moveForTask(500, 102);
    expect(moved.moved).toBe(true);
    expect(ctx.segmentMembers.applyStageRule).toHaveBeenCalledWith(
      CUSTOMER,
      expect.objectContaining({ id: 102 }),
      500,
    );
  });

  it('creating an opportunity directly in a stage with a rule applies it', async () => {
    as('owner');
    const ctx = setup();
    withRule(ctx);
    await ctx.service.create({ customer_id: CUSTOMER, title: 'Nueva', stage_id: 102 } as any);
    expect(ctx.segmentMembers.applyStageRule).toHaveBeenCalledWith(
      CUSTOMER,
      expect.objectContaining({ id: 102 }),
      501,
    );
  });

  it('configuring a stage saves the rule, null turns it off, and an unknown segment is rejected', async () => {
    as('owner');
    const ctx = setup();
    await ctx.service.updateStage(102, { on_enter_add_segment_id: 7, on_enter_remove_segment_id: null });
    expect(ctx.prisma.crm_segments.count).toHaveBeenCalledWith({ where: { id: { in: [7] } } });
    expect(ctx.prisma.crm_pipeline_stages.updateMany.mock.calls[0][0].data).toEqual({
      on_enter_add_segment_id: 7,
      on_enter_remove_segment_id: null,
    });

    ctx.prisma.crm_segments.count.mockResolvedValueOnce(0);
    expect(
      await codeOf(ctx.service.updateStage(102, { on_enter_add_segment_id: 999 })),
    ).toBe('CRM_SEGMENT_002');
    expect(ctx.prisma.crm_pipeline_stages.updateMany).toHaveBeenCalledTimes(1);
  });

  it('editing other stage fields leaves the rule untouched', async () => {
    as('owner');
    const ctx = setup();
    await ctx.service.updateStage(102, { name: 'Cotizado B' });
    expect(ctx.prisma.crm_segments.count).not.toHaveBeenCalled();
    expect(ctx.prisma.crm_pipeline_stages.updateMany.mock.calls[0][0].data).toEqual({
      name: 'Cotizado B',
    });
  });
});

describe('CrmQuotationListener', () => {
  it('accepting or converting a linked quotation wins its opportunities', async () => {
    const pipeline = { winByQuotation: jest.fn(async (..._args: any[]) => 1) };
    const listener = new CrmQuotationListener(pipeline as any);
    await listener.handleAccepted({ store_id: STORE, quotation_id: 7 });
    await listener.handleConverted({ store_id: STORE, quotation_id: 7, order_id: 88 });
    expect(pipeline.winByQuotation.mock.calls).toEqual([
      [STORE, 7, null],
      [STORE, 7, 88],
    ]);
  });

  it('never throws back into the quotation flow', async () => {
    const pipeline = {
      winByQuotation: jest.fn(async (..._args: any[]) => {
        throw new Error('db down');
      }),
    };
    const listener = new CrmQuotationListener(pipeline as any);
    await expect(
      listener.handleAccepted({ store_id: STORE, quotation_id: 7 }),
    ).resolves.toBeUndefined();
  });

  it('ignores an event without store', async () => {
    const pipeline = { winByQuotation: jest.fn() };
    const listener = new CrmQuotationListener(pipeline as any);
    await listener.handleConverted({ quotation_id: 7 });
    expect(pipeline.winByQuotation).not.toHaveBeenCalled();
  });
});
