import { RequestContextService } from '@common/context/request-context.service';
import { VendixHttpException } from '../../../../../common/errors';
import { CrmSegmentMembersService } from './crm-segment-members.service';

const STORE = 1;
const ANA = 11;
const LUIS = 12;
const TAG_RULE = { op: 'and', rules: [{ field: 'tag', cmp: 'eq', value: 4 }] };
const DELETED_TAG_RULE = { op: 'and', rules: [{ field: 'tag', cmp: 'eq', value: 8 }] };

function setup() {
  const prisma = {
    store_users: {
      findFirst: jest.fn().mockResolvedValue({ id: 50 }),
      findMany: jest.fn().mockResolvedValue([{ user_id: ANA }, { user_id: LUIS }]),
    },
    $queryRaw: jest.fn().mockResolvedValue([]),
    crm_segments: {
      findMany: jest.fn().mockResolvedValue([
        { id: 3, name: 'Frecuentes', filter: TAG_RULE, is_dynamic: true },
        { id: 5, name: 'Mayoristas', filter: { op: 'and', rules: [] }, is_dynamic: false },
        { id: 7, name: 'Roto', filter: DELETED_TAG_RULE, is_dynamic: true },
      ]),
      // Answers the segment asked for, as `findFirst({ where: { id } })` does.
      findFirst: jest.fn(async ({ where }: { where: { id: number } }) => ({
        id: where.id,
        name: where.id === 5 ? 'Mayoristas' : `Segmento ${where.id}`,
        filter: { op: 'and', rules: [] },
        is_dynamic: false,
      })) as jest.Mock,
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    crm_segment_members: {
      findMany: jest.fn().mockResolvedValue([
        { segment_id: 5, customer_id: ANA },
        { segment_id: 3, customer_id: LUIS },
      ]),
      createMany: jest.fn().mockResolvedValue({ count: 1 }),
      deleteMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    crm_segment_member_events: {
      create: jest.fn().mockResolvedValue({ id: 1 }),
      createMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    crm_opportunities: { findFirst: jest.fn().mockResolvedValue(null) },
    crm_tasks: { findFirst: jest.fn().mockResolvedValue(null) },
    crm_customer_tags: {
      findMany: jest.fn().mockResolvedValue([
        { customer_id: ANA, tag: { id: 4, name: 'VIP', color: null } },
      ]),
    },
  };
  const query = {
    ruleMembersOf: jest.fn(
      async (segments: Array<{ id: number; filter: unknown }>, _ids: number[], _now: Date) =>
        new Map<number, number[] | Error>(
          segments.map((segment) => [
            segment.id,
            segment.filter === DELETED_TAG_RULE
              ? new Error('La etiqueta 8 no existe en esta tienda')
              : [ANA, LUIS],
          ]),
        ),
    ),
    resolveSaved: jest.fn(async (saved: unknown) => ({ saved })),
    count: jest.fn().mockResolvedValue(3),
  };
  const scoped = { ...prisma, withoutScope: () => ({ $queryRaw: prisma.$queryRaw }) };
  const service = new CrmSegmentMembersService(scoped as never, query as never);
  return { service, prisma, query };
}

const as = <T>(fn: () => Promise<T>) =>
  RequestContextService.runIsolated(
    { store_id: STORE, user_id: 9, is_super_admin: false, is_owner: true, permissions: [] },
    fn,
  );

const code = async (promise: Promise<unknown>) => {
  try {
    await promise;
  } catch (error) {
    return (error as VendixHttpException).errorCode;
  }
  return null;
};

describe('CrmSegmentMembersService', () => {
  it('tells rule, manual and both memberships apart, with the tags of each customer', async () => {
    const { service, query } = setup();
    const result = await as(() => service.membershipsOf([ANA, LUIS, ANA]));

    // One batched call for every rule segment; the manual one is not compiled.
    expect(query.ruleMembersOf).toHaveBeenCalledTimes(1);
    expect(query.ruleMembersOf).toHaveBeenCalledWith(
      [
        expect.objectContaining({ id: 3, filter: TAG_RULE }),
        expect.objectContaining({ id: 7, filter: DELETED_TAG_RULE }),
      ],
      [ANA, LUIS],
      expect.any(Date),
    );
    expect(result).toEqual([
      {
        customer_id: ANA,
        tags: [{ id: 4, name: 'VIP', color: null }],
        segments: [
          { id: 3, name: 'Frecuentes', is_dynamic: true, via: 'rule' },
          { id: 5, name: 'Mayoristas', is_dynamic: false, via: 'manual' },
        ],
      },
      {
        customer_id: LUIS,
        tags: [],
        segments: [{ id: 3, name: 'Frecuentes', is_dynamic: true, via: 'both' }],
      },
    ]);
  });

  it('answers nothing without asking the database when there are no customers', async () => {
    const { service, prisma } = setup();
    await expect(as(() => service.membershipsOf([]))).resolves.toEqual([]);
    expect(prisma.crm_segments.findMany).not.toHaveBeenCalled();
  });

  it('adds by hand once, stamped with the store and the author', async () => {
    const { service, prisma } = setup();
    const result = await as(() => service.add(ANA, 5));
    expect(prisma.crm_segment_members.createMany).toHaveBeenCalledWith({
      data: [{ store_id: STORE, segment_id: 5, customer_id: ANA, created_by_user_id: 9 }],
      skipDuplicates: true,
    });
    expect(result.customer_id).toBe(ANA);
    // The segment list shows the new size right away.
    expect(prisma.crm_segments.updateMany).toHaveBeenCalledWith({
      where: { id: 5 },
      data: { last_count: 3, last_counted_at: expect.any(Date) },
    });
  });

  it('removing deletes only the manual row of that customer', async () => {
    const { service, prisma } = setup();
    await as(() => service.remove(LUIS, 3));
    expect(prisma.crm_segment_members.deleteMany).toHaveBeenCalledWith({
      where: { segment_id: 3, customer_id: LUIS },
    });
    expect(prisma.crm_segments.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 3 } }),
    );
  });

  it('a count that cannot be refreshed does not undo the membership change', async () => {
    const { service, prisma, query } = setup();
    query.count.mockRejectedValueOnce(new Error('regla rota'));
    const result = await as(() => service.add(ANA, 5));
    expect(prisma.crm_segment_members.createMany).toHaveBeenCalled();
    expect(prisma.crm_segments.updateMany).not.toHaveBeenCalled();
    expect(result.customer_id).toBe(ANA);
  });

  it('reading the segments of a customer of another store answers 404', async () => {
    const { service, prisma } = setup();
    prisma.store_users.findFirst.mockResolvedValueOnce(null);
    await expect(code(as(() => service.ofCustomer(ANA)))).resolves.toBe('CRM_CUSTOMER_001');
    expect(prisma.crm_segments.findMany).not.toHaveBeenCalled();
  });

  it('a customer or segment of another store answers 404 and writes nothing', async () => {
    const { service, prisma } = setup();
    prisma.store_users.findFirst.mockResolvedValueOnce(null);
    await expect(code(as(() => service.add(ANA, 5)))).resolves.toBe('CRM_CUSTOMER_001');

    prisma.crm_segments.findFirst.mockResolvedValueOnce(null);
    await expect(code(as(() => service.add(ANA, 99)))).resolves.toBe('CRM_SEGMENT_002');

    prisma.crm_segments.findFirst.mockResolvedValueOnce(null);
    await expect(code(as(() => service.remove(ANA, 99)))).resolves.toBe('CRM_SEGMENT_002');

    expect(prisma.crm_segment_members.createMany).not.toHaveBeenCalled();
    expect(prisma.crm_segment_members.deleteMany).not.toHaveBeenCalled();
    expect(prisma.crm_segments.updateMany).not.toHaveBeenCalled();
  });

  describe('history of segment changes (QUI-1135)', () => {
    it('a real add writes one history row with who, from where and the segment name', async () => {
      const { service, prisma } = setup();
      await as(() =>
        service.add(ANA, 5, {
          source: 'pipeline',
          source_label: 'Venta de uniformes',
          opportunity_id: 30,
          stage_id: 2,
        }),
      );
      expect(prisma.crm_segment_member_events.create).toHaveBeenCalledWith({
        data: {
          store_id: STORE,
          segment_id: 5,
          segment_name: 'Mayoristas',
          customer_id: ANA,
          action: 'added',
          source: 'pipeline',
          source_label: 'Venta de uniformes',
          opportunity_id: 30,
          task_id: null,
          stage_id: 2,
          created_by_user_id: 9,
        },
      });
    });

    it('without an origin the change is manual (the profile and Vex keep working)', async () => {
      const { service, prisma } = setup();
      await as(() => service.remove(ANA, 5));
      expect(prisma.crm_segment_member_events.create.mock.calls[0][0].data).toMatchObject({
        action: 'removed',
        source: 'manual',
        source_label: null,
      });
    });

    it('adding someone already in, or removing someone not in, writes no history', async () => {
      const { service, prisma } = setup();
      prisma.crm_segment_members.createMany.mockResolvedValue({ count: 0 });
      prisma.crm_segment_members.deleteMany.mockResolvedValue({ count: 0 });
      await as(() => service.add(ANA, 5));
      await as(() => service.remove(ANA, 5));
      expect(prisma.crm_segment_member_events.create).not.toHaveBeenCalled();
      expect(prisma.crm_segments.updateMany).not.toHaveBeenCalled();
    });

    it('the pipeline origin must be an opportunity of that customer and its title is read here', async () => {
      const { service, prisma } = setup();
      prisma.crm_opportunities.findFirst.mockResolvedValue({ id: 30, title: 'Uniformes', stage_id: 2 });
      const origin = await as(() =>
        service.resolveOrigin(ANA, { source: 'pipeline', opportunity_id: 30 }),
      );
      expect(prisma.crm_opportunities.findFirst).toHaveBeenCalledWith({
        where: { id: 30, customer_id: ANA },
        select: { id: true, title: true, stage_id: true },
      });
      expect(origin).toEqual({
        source: 'pipeline',
        source_label: 'Uniformes',
        opportunity_id: 30,
        stage_id: 2,
      });

      prisma.crm_opportunities.findFirst.mockResolvedValue(null);
      expect(
        await code(as(() => service.resolveOrigin(ANA, { source: 'pipeline', opportunity_id: 31 }))),
      ).toBe('CRM_OPPORTUNITY_001');
    });

    it('the task origin must be a task of that customer', async () => {
      const { service, prisma } = setup();
      prisma.crm_tasks.findFirst.mockResolvedValue({ id: 70, title: 'Llamar', opportunity_id: null });
      expect(await as(() => service.resolveOrigin(ANA, { source: 'task', task_id: 70 }))).toEqual({
        source: 'task',
        source_label: 'Llamar',
        task_id: 70,
        opportunity_id: null,
      });
      prisma.crm_tasks.findFirst.mockResolvedValue(null);
      expect(
        await code(as(() => service.resolveOrigin(ANA, { source: 'task', task_id: 71 }))),
      ).toBe('CRM_TASK_001');
      expect(await as(() => service.resolveOrigin(ANA, {}))).toEqual({ source: 'manual' });
    });

    it('a stage rule removes from one segment and adds to another, marked as automatic', async () => {
      const { service, prisma } = setup();
      prisma.crm_segments.findFirst.mockImplementation(async ({ where }: { where: { id: number } }) => ({
        id: where.id,
        name: where.id === 5 ? 'Mayoristas' : 'Prospectos',
        filter: { op: 'and', rules: [] },
        is_dynamic: false,
      }));
      const applied = await as(() =>
        service.applyStageRule(
          ANA,
          { id: 2, name: 'Negociación', on_enter_add_segment_id: 5, on_enter_remove_segment_id: 6 },
          30,
        ),
      );
      expect(applied).toEqual({ added: 5, removed: 6 });
      const rows = prisma.crm_segment_member_events.create.mock.calls.map((call: any) => call[0].data);
      expect(rows).toEqual([
        expect.objectContaining({ action: 'removed', segment_id: 6, source: 'stage_rule', source_label: 'Negociación', stage_id: 2, opportunity_id: 30 }),
        expect.objectContaining({ action: 'added', segment_id: 5, source: 'stage_rule', source_label: 'Negociación', stage_id: 2, opportunity_id: 30 }),
      ]);
    });

    it('a stage rule pointing to a deleted segment, or failing, never throws', async () => {
      const { service, prisma } = setup();
      // Remove (segment 6) fails in the database; add (segment 5) was deleted.
      prisma.crm_segments.findFirst
        .mockResolvedValueOnce({ id: 6, name: 'Prospectos', filter: { op: 'and', rules: [] }, is_dynamic: false })
        .mockResolvedValueOnce(null);
      prisma.crm_segment_members.deleteMany.mockRejectedValueOnce(new Error('db down'));
      const applied = await as(() =>
        service.applyStageRule(
          ANA,
          { id: 2, name: 'Negociación', on_enter_add_segment_id: 5, on_enter_remove_segment_id: 6 },
          30,
        ),
      );
      expect(applied).toEqual({ added: null, removed: null });
      expect(prisma.crm_segment_member_events.create).not.toHaveBeenCalled();
    });
  });

  describe('in bulk', () => {
    it('adds only the customers of this store, once, and reports the rest', async () => {
      const { service, prisma } = setup();
      prisma.crm_segment_members.findMany.mockResolvedValueOnce([{ customer_id: LUIS }]);
      const result = await as(() => service.addMany(5, [ANA, LUIS, 99, ANA]));

      expect(prisma.store_users.findMany).toHaveBeenCalledWith({
        where: { user_id: { in: [ANA, LUIS, 99] }, user: { state: { not: 'archived' } } },
        select: { user_id: true },
      });
      expect(prisma.crm_segment_members.createMany).toHaveBeenCalledWith({
        data: [{ store_id: STORE, segment_id: 5, customer_id: ANA, created_by_user_id: 9 }],
        skipDuplicates: true,
      });
      expect(prisma.crm_segment_member_events.createMany).toHaveBeenCalledWith({
        data: [
          {
            store_id: STORE,
            segment_id: 5,
            segment_name: 'Mayoristas',
            customer_id: ANA,
            action: 'added',
            source: 'manual',
            created_by_user_id: 9,
          },
        ],
      });
      expect(result).toEqual({ added: 1, already: 1, not_found: [99], total: 3 });
    });

    it('removes only the manual rows of the given customers', async () => {
      const { service, prisma } = setup();
      prisma.crm_segment_members.findMany.mockResolvedValueOnce([
        { customer_id: ANA },
        { customer_id: LUIS },
      ]);
      prisma.crm_segment_members.deleteMany.mockResolvedValueOnce({ count: 2 });
      const result = await as(() => service.removeMany(5, [ANA, LUIS, 99]));
      expect(prisma.crm_segment_members.deleteMany).toHaveBeenCalledWith({
        where: { segment_id: 5, customer_id: { in: [ANA, LUIS] } },
      });
      const events = prisma.crm_segment_member_events.createMany.mock.calls[0][0] as {
        data: Array<{ customer_id: number; action: string; source: string }>;
      };
      expect(events.data.map((e) => [e.customer_id, e.action, e.source])).toEqual([
        [ANA, 'removed', 'manual'],
        [LUIS, 'removed', 'manual'],
      ]);
      expect(result).toEqual({ removed: 2, total: 3 });
    });

    it('a segment of another store answers 404 and writes nothing', async () => {
      const { service, prisma } = setup();
      prisma.crm_segments.findFirst.mockResolvedValue(null);
      await expect(code(as(() => service.addMany(99, [ANA])))).resolves.toBe('CRM_SEGMENT_002');
      await expect(code(as(() => service.removeMany(99, [ANA])))).resolves.toBe('CRM_SEGMENT_002');
      await expect(code(as(() => service.importIdentifiers(99, ['ana@x.co'])))).resolves.toBe(
        'CRM_SEGMENT_002',
      );
      expect(prisma.crm_segment_members.createMany).not.toHaveBeenCalled();
      expect(prisma.crm_segment_members.deleteMany).not.toHaveBeenCalled();
    });

    it('imports by email, document or phone of this store and lists what did not match', async () => {
      const { service, prisma } = setup();
      prisma.$queryRaw.mockResolvedValueOnce([
        { id: ANA, email: 'ana@shop.co', document: '1020304050', phone: '3001234567' },
        { id: LUIS, email: null, document: '', phone: '3109876543' },
      ]);
      prisma.store_users.findMany.mockResolvedValueOnce([{ user_id: ANA }, { user_id: LUIS }]);
      prisma.crm_segment_members.findMany.mockResolvedValueOnce([]);
      prisma.crm_segment_members.createMany.mockResolvedValueOnce({ count: 2 });

      const result = await as(() =>
        service.importIdentifiers(5, [
          ' ANA@shop.co ',
          '1.020.304.050',
          '+57 310 987 6543',
          'nadie@x.co',
          '',
        ]),
      );

      const sql = prisma.$queryRaw.mock.calls[0][0] as { values: unknown[] };
      expect(sql.values).toContain(STORE);
      expect(result).toEqual({
        added: 2,
        already: 0,
        total: 3,
        matched: 2,
        not_found: ['nadie@x.co'],
      });
    });
  });
});
