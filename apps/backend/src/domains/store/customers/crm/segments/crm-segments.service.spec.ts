import { Prisma } from '@prisma/client';
import { RequestContextService } from '@common/context/request-context.service';
import { VendixHttpException } from '../../../../../common/errors';
import { CrmSegmentQueryService } from './crm-segment-query.service';
import { CrmSegmentsService } from './crm-segments.service';

const STORE = 1;
const FILTER = { op: 'and', rules: [{ field: 'tag', cmp: 'eq', value: 4 }] };

function setup() {
  const prisma = {
    crm_tags: { findMany: jest.fn().mockResolvedValue([{ id: 4 }]) },
    crm_pipeline_stages: { findMany: jest.fn().mockResolvedValue([]) },
    crm_pipelines: { findMany: jest.fn().mockResolvedValue([]) },
    entity_metadata_fields: { findMany: jest.fn().mockResolvedValue([]) },
    store_settings: { findFirst: jest.fn().mockResolvedValue({ settings: {}, stores: { timezone: 'America/Bogota' } }) },
    crm_segments: {
      findMany: jest.fn().mockResolvedValue([]),
      findFirst: jest.fn().mockResolvedValue({ id: 3, name: 'VIP', filter: FILTER, is_dynamic: true }),
      create: jest.fn().mockImplementation(({ data }) => Promise.resolve({ id: 3, ...data })),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      deleteMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    crm_segment_members: { createMany: jest.fn().mockResolvedValue({ count: 0 }) },
    $queryRaw: jest.fn(),
    $transaction: jest.fn(),
  };
  prisma.$transaction.mockImplementation(async (fn: (tx: unknown) => Promise<unknown>) => fn(prisma));
  const raw = jest.fn((sql: Prisma.Sql): Promise<unknown[]> =>
    Promise.resolve(
      sql.text.includes('AS "count"')
        ? [{ count: 2 }]
        : [
            { id: 11, first_name: 'Ana', last_name: 'Gil', email: 'ana@shop.co', phone: '+573001234567', orders_count: 2, total_spent: '500', last_order_at: null },
          ],
    ),
  );
  const scoped = { ...prisma, withoutScope: () => ({ $queryRaw: raw }) };
  const customers = { getSegmentPopulationForAgent: jest.fn().mockResolvedValue([]) };
  const query = new CrmSegmentQueryService(scoped as never, customers as never);
  const audit = { log: jest.fn().mockResolvedValue(undefined) };
  const service = new CrmSegmentsService(scoped as never, query, audit as never);
  return { service, prisma, raw, audit, query, customers };
}

const as = <T>(fn: () => Promise<T>, extra: Record<string, unknown> = {}) =>
  RequestContextService.runIsolated(
    { store_id: STORE, user_id: 9, is_super_admin: false, is_owner: false, permissions: [], ...extra },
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

describe('CrmSegmentQueryService.cities', () => {
  it('reads the addresses of the store or without a store', async () => {
    const { query, raw } = setup();
    await as(() => query.cities());
    const sql = raw.mock.calls[0][0];
    const [, param] = /\(a\."store_id" = \$(\d+)(?:::int)? OR a\."store_id" IS NULL\)/.exec(sql.text) ?? [];
    expect(sql.values[Number(param) - 1]).toBe(STORE);
  });
});

describe('CrmSegmentQueryService.ruleMembersOf', () => {
  it('loads tags, stages, fields and timezone once for many segments; a broken one maps to its error', async () => {
    const { query, prisma, raw } = setup();
    const result = await as(() =>
      query.ruleMembersOf(
        [
          { id: 1, filter: FILTER },
          { id: 2, filter: { op: 'or', rules: [{ field: 'tag', cmp: 'eq', value: 4 }] } },
          { id: 3, filter: { op: 'and', rules: [{ field: 'tag', cmp: 'eq', value: 8 }] } },
        ],
        [11, 12],
      ),
    );

    expect(prisma.crm_tags.findMany).toHaveBeenCalledTimes(1);
    expect(prisma.crm_tags.findMany.mock.calls[0][0].where.id.in).toEqual([4, 8]);
    expect(prisma.store_settings.findFirst).toHaveBeenCalledTimes(1);
    expect(result.get(1)).toEqual([11]);
    expect(result.get(2)).toEqual([11]);
    expect((result.get(3) as VendixHttpException).errorCode).toBe('CRM_SEGMENT_001');
    // Only the two compilable segments query, each scoped to the store and the page ids.
    expect(raw).toHaveBeenCalledTimes(2);
    for (const [sql] of raw.mock.calls) {
      expect(sql.values).toContain(STORE);
      expect(sql.values).toEqual(expect.arrayContaining([11, 12]));
    }
  });
});

describe('CrmSegmentsService', () => {
  it('previews count and a sample scoped to the store, masking contact without contact:read', async () => {
    const { service, raw } = setup();
    const preview = await as(() => service.preview(FILTER));
    expect(preview.count).toBe(2);
    expect(preview.sample[0]).toMatchObject({ email: 'a***@shop.co', phone: '+57********67' });
    for (const [sql] of raw.mock.calls) {
      expect(sql.text).toContain('su."store_id" = $');
      expect(sql.values).toContain(STORE);
    }
  });

  it('shows full contact data with store:customers:contact:read', async () => {
    const { service } = setup();
    const preview = await as(() => service.preview(FILTER), { permissions: ['store:customers:contact:read'] });
    expect(preview.sample[0]).toMatchObject({ email: 'ana@shop.co', phone: '+573001234567' });
  });

  it('rejects a filter outside the catalog with a 400 and the path', async () => {
    const { service, raw } = setup();
    let error: VendixHttpException | undefined;
    try {
      await as(() => service.preview({ op: 'and', rules: [{ field: 'password', cmp: 'eq', value: 'x' }] }));
    } catch (caught) {
      error = caught as VendixHttpException;
    }
    expect(error?.errorCode).toBe('CRM_SEGMENT_001');
    expect(error?.getStatus()).toBe(400);
    expect(raw).not.toHaveBeenCalled();
  });

  it('rejects a tag of another store (the scoped lookup does not find it)', async () => {
    const { service, prisma, raw } = setup();
    prisma.crm_tags.findMany.mockResolvedValue([]);
    await expect(code(as(() => service.preview(FILTER)))).resolves.toBe('CRM_SEGMENT_001');
    expect(raw).not.toHaveBeenCalled();
  });

  it('QUI-1480: rejects a pipeline of another store, accepts one of its own', async () => {
    const { service, prisma, raw } = setup();
    const filter = { op: 'and', rules: [{ field: 'pipeline', cmp: 'in', value: [6] }] };
    await expect(code(as(() => service.preview(filter)))).resolves.toBe('CRM_SEGMENT_001');
    expect(raw).not.toHaveBeenCalled();
    prisma.crm_pipelines.findMany.mockResolvedValue([{ id: 6 }]);
    await expect(as(() => service.preview(filter))).resolves.toMatchObject({ count: 2, filter });
  });

  it('saves the normalized filter with the count seen in the preview', async () => {
    const { service, prisma } = setup();
    await as(() => service.create({ name: ' VIP ', filter: FILTER }));
    expect(prisma.crm_segments.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          store_id: STORE,
          name: 'VIP',
          filter: FILTER,
          filter_version: 1,
          last_count: 2,
          created_by_user_id: 9,
        }),
      }),
    );
  });

  it('maps a duplicated name to 409', async () => {
    const { service, prisma } = setup();
    prisma.crm_segments.create.mockRejectedValue(
      new Prisma.PrismaClientKnownRequestError('dup', { code: 'P2002', clientVersion: 'x' }),
    );
    await expect(code(as(() => service.create({ name: 'VIP', filter: FILTER })))).resolves.toBe('CRM_SEGMENT_003');
  });

  it('re-evaluates a saved segment when listing its customers', async () => {
    const { service, prisma } = setup();
    const result = await as(() => service.customers(3, { page: 1, limit: 10 }));
    expect(result.meta).toEqual({ total: 2, segment_total: 2, page: 1, limit: 10, totalPages: 1 });
    expect(prisma.crm_segments.updateMany).toHaveBeenCalledWith({
      where: { id: 3 },
      data: { last_count: 2, last_counted_at: expect.any(Date) },
    });
  });

  it('a saved segment is its rules or its manual members, both scoped to the store', async () => {
    const { service, raw } = setup();
    await as(() => service.customers(3, { page: 1, limit: 10 }));
    const [sql] = raw.mock.calls[0];
    expect(sql.text).toContain('"crm_segment_members" sm');
    expect(sql.text).toMatch(/\) OR EXISTS \(/);
    expect(sql.text).toContain('sm."store_id" = $');
    expect(sql.values).toEqual(expect.arrayContaining([3, STORE]));
  });

  it('QUI-1481: a search keeps the segment size apart, stays in the store and looks outside only when nobody matches', async () => {
    const { service, raw, prisma } = setup();
    let matches = 1;
    raw.mockImplementation((sql: Prisma.Sql) =>
      Promise.resolve(
        !sql.text.includes('AS "count"')
          ? [{ id: 11, email: 'ana@shop.co', phone: '+573001234567' }]
          : [{ count: sql.values.includes('%ana%') ? matches : 5000 }],
      ),
    );

    const found = await as(() => service.customers(3, { search: ' ana ' }));
    expect(found.meta).toMatchObject({ total: 1, segment_total: 5000 });
    expect(found.data[0].email).toBe('a***@shop.co');
    expect(found.outside).toBeUndefined();
    // The saved size is not touched by a search.
    expect(prisma.crm_segments.updateMany).not.toHaveBeenCalled();

    matches = 0;
    raw.mockClear();
    const missing = await as(() => service.customers(3, { search: 'ana' }));
    expect(missing.outside).toMatchObject({ total: 0, customers: [{ email: 'a***@shop.co' }] });
    for (const [sql] of raw.mock.calls) {
      expect(sql.text).toContain('su."store_id" = $');
      expect(sql.values).toContain(STORE);
    }
  });

  it('QUI-1481: a blank search lists the whole segment', async () => {
    const { service, raw } = setup();
    const result = await as(() => service.customers(3, { search: '   ' }));
    expect(result.meta).toMatchObject({ total: 2, segment_total: 2 });
    expect(raw).toHaveBeenCalledTimes(2);
  });

  it('a manual segment saves no rules and starts empty', async () => {
    const { service, prisma, raw } = setup();
    await as(() => service.create({ name: 'Mayoristas', is_dynamic: false }));
    expect(prisma.crm_segments.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          name: 'Mayoristas',
          filter: { op: 'and', rules: [] },
          is_dynamic: false,
          last_count: 0,
        }),
      }),
    );
    expect(raw).not.toHaveBeenCalled();
  });

  it('a manual segment lists only its members', async () => {
    const { service, prisma, raw } = setup();
    prisma.crm_segments.findFirst.mockResolvedValue({
      id: 5,
      name: 'Mayoristas',
      filter: { op: 'and', rules: [] },
      is_dynamic: false,
    });
    await as(() => service.customers(5, {}));
    const [sql] = raw.mock.calls[0];
    expect(sql.text).toContain('"crm_segment_members" sm');
    expect(sql.text).not.toMatch(/\) OR EXISTS \(/);
    expect(prisma.crm_tags.findMany).not.toHaveBeenCalled();
  });

  it('answers 404 for a segment of another store', async () => {
    const { service, prisma } = setup();
    prisma.crm_segments.findFirst.mockResolvedValue(null);
    await expect(code(as(() => service.get(3)))).resolves.toBe('CRM_SEGMENT_002');
    await expect(code(as(() => service.customers(3, {})))).resolves.toBe('CRM_SEGMENT_002');
    await expect(code(as(() => service.remove(3)))).resolves.toBe('CRM_SEGMENT_002');
    expect(prisma.crm_segments.deleteMany).not.toHaveBeenCalled();
  });

  it('audits deletions', async () => {
    const { service, audit } = setup();
    await as(() => service.remove(3));
    expect(audit.log).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'DELETE', resource: 'crm_segments', resourceId: 3, storeId: STORE }),
    );
  });
});

describe('CrmSegmentsService.freeze', () => {
  it('copies the members of a rule segment right now into a new manual segment', async () => {
    const { service, prisma, raw } = setup();
    raw.mockImplementation((sql: Prisma.Sql) =>
      Promise.resolve(sql.text.includes('AS "count"') ? [{ count: 2 }] : [{ id: 11 }, { id: 12 }]),
    );
    const createMany = prisma.crm_segment_members.createMany;
    prisma.crm_segments.create.mockImplementationOnce(({ data }) =>
      Promise.resolve({ id: 30, ...data }),
    );

    const result = await as(() => service.freeze(3, { name: ' VIP · diciembre ' }));

    expect(prisma.crm_segments.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          store_id: STORE,
          name: 'VIP · diciembre',
          is_dynamic: false,
          filter: { op: 'and', rules: [] },
          last_count: 2,
          created_by_user_id: 9,
        }),
      }),
    );
    expect(createMany).toHaveBeenCalledWith({
      data: [
        { store_id: STORE, segment_id: 30, customer_id: 11, created_by_user_id: 9 },
        { store_id: STORE, segment_id: 30, customer_id: 12, created_by_user_id: 9 },
      ],
      skipDuplicates: true,
    });
    expect(result).toMatchObject({ id: 30, is_dynamic: false, last_count: 2 });
    // Large segments copy many chunks: the 5 s interactive default is too short.
    expect(prisma.$transaction).toHaveBeenCalledWith(expect.any(Function), {
      maxWait: 10_000,
      timeout: 60_000,
    });
  });

  it('a segment of another store answers 404 and creates nothing', async () => {
    const { service, prisma } = setup();
    prisma.crm_segments.findFirst.mockResolvedValueOnce(null);
    await expect(code(as(() => service.freeze(99, { name: 'Copia' })))).resolves.toBe(
      'CRM_SEGMENT_002',
    );
    expect(prisma.crm_segments.create).not.toHaveBeenCalled();
  });
});
