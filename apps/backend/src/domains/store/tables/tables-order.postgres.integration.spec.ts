import { RequestContextService } from '@common/context/request-context.service';
import { StorePrismaService } from '../../../prisma/services/store-prisma.service';
import {
  assertDisposableDatabase,
  describeDestructiveE2E,
} from '../../../testing/destructive-e2e.guard';
import { TablesService } from './tables.service';

/**
 * QUI-1386 — como administrador de un restaurante, quiero crear y ordenar mesas
 * al tiempo que otra persona, sin nombres repetidos ni grupos a medias.
 *
 * Aquí corren de verdad el bloqueo por tienda y el guardado del orden.
 */
describeDestructiveE2E('Orden de las mesas contra Postgres real (QUI-1386)', () => {
  jest.setTimeout(60_000);
  const prisma = new StorePrismaService();
  const db = prisma.withoutScope();
  const service = new TablesService(prisma, {} as any);
  const run = Date.now();
  let organizationId: number;
  let sequence = 0;

  const newStore = async (): Promise<number> => {
    const slug = `orden-${run}-${++sequence}`;
    const store = await db.stores.create({
      data: { name: slug, slug, organization_id: organizationId },
    });
    return store.id;
  };

  const inStore = <T>(storeId: number, fn: () => Promise<T>): Promise<T> =>
    RequestContextService.runIsolated(
      {
        store_id: storeId,
        organization_id: organizationId,
        user_id: 1,
        is_super_admin: false,
        is_owner: true,
        permissions: [],
      } as never,
      fn,
    );
  const listed = (storeId: number) =>
    inStore(storeId, async () => (await service.floorMap()).map((t) => t.name));
  const range = (from: number, to: number) =>
    Array.from({ length: to - from + 1 }, (_, i) => `Mesa ${from + i}`);

  beforeAll(async () => {
    assertDisposableDatabase();
    const slug = `orden-${run}`;
    const org = await db.organizations.create({
      data: { name: slug, slug, email: `${slug}@example.com` },
    });
    organizationId = org.id;
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  it('dos personas crean a la vez: nombres seguidos, sin repetir y en orden', async () => {
    const storeId = await newStore();
    const other = await newStore();
    await inStore(other, () => service.bulkCreate({ quantity: 3 }));

    await Promise.all([
      inStore(storeId, () => service.bulkCreate({ quantity: 50, pos_x: 0, pos_y: 0 })),
      inStore(storeId, () => service.bulkCreate({ quantity: 10, pos_x: 0, pos_y: 0 })),
    ]);

    expect(await listed(storeId)).toEqual(range(1, 60));
    expect(await listed(other)).toEqual(range(1, 3));
    const placed = await db.tables.findMany({ where: { store_id: storeId } });
    expect(new Set(placed.map((t: any) => `${t.pos_x},${t.pos_y}`)).size).toBe(60);
  });

  it('la misma solicitud enviada dos veces crea un solo grupo', async () => {
    const storeId = await newStore();
    const create = () =>
      inStore(storeId, () =>
        service.bulkCreate({ quantity: 5, expected_first_name: 'Mesa 1' }),
      );
    const results = await Promise.allSettled([create(), create()]);
    expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(await listed(storeId)).toEqual(range(1, 5));
  });

  it('reordenar guarda solo el orden; las nuevas entran en su lugar y «por número» lo quita', async () => {
    const storeId = await newStore();
    const { tables } = await inStore(storeId, () => service.bulkCreate({ quantity: 12 }));
    const [m1, m2, m3, ...rest] = tables.map((t) => t.id);
    const facts = async () =>
      (await db.tables.findMany({ where: { store_id: storeId }, orderBy: { id: 'asc' } })).map(
        ({ sort_order, ...table }: any) => table,
      );
    const before = await facts();

    await inStore(storeId, () => service.reorder({ table_ids: [m3, m1, m2, ...rest] }));
    expect(await facts()).toEqual(before);
    expect(await listed(storeId)).toEqual(['Mesa 3', 'Mesa 1', 'Mesa 2', ...range(4, 12)]);

    await inStore(storeId, () => service.bulkCreate({ quantity: 2 }));
    expect(await listed(storeId)).toEqual(['Mesa 3', 'Mesa 1', 'Mesa 2', ...range(4, 14)]);

    const [zone] = await inStore(storeId, () => service.getOrder());
    await inStore(storeId, () => service.reorder({ table_ids: zone.by_number }));
    expect(await listed(storeId)).toEqual(range(1, 14));
    expect(
      await db.tables.count({ where: { store_id: storeId, sort_order: { not: null } } }),
    ).toBe(0);
  });

  it('una tienda no reordena las mesas de otra', async () => {
    const mine = await newStore();
    const other = await newStore();
    const { tables } = await inStore(other, () => service.bulkCreate({ quantity: 2 }));
    await inStore(mine, () => service.bulkCreate({ quantity: 1 }));
    await expect(
      inStore(mine, () => service.reorder({ table_ids: tables.map((t) => t.id).reverse() })),
    ).rejects.toMatchObject({ errorCode: 'TABLES_CHANGED_001' });
    expect(await listed(other)).toEqual(range(1, 2));
  });
});
