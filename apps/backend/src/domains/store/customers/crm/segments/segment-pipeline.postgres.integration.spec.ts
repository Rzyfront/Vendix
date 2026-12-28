import { RequestContextService } from '@common/context/request-context.service';
import { GlobalPrismaService } from '../../../../../prisma/services/global-prisma.service';
import { StorePrismaService } from '../../../../../prisma/services/store-prisma.service';
import {
  assertDisposableDatabase,
  describeDestructiveE2E,
} from '../../../../../testing/destructive-e2e.guard';
import { CrmSegmentQueryService } from './crm-segment-query.service';

/**
 * QUI-1480. Como dueño de una tienda con varios pipelines, quiero segmentar a
 * todos los clientes de un pipeline completo, para hablarles sin escoger etapa
 * por etapa, y que los segmentos que ya tengo por etapa no pierdan a nadie.
 *
 * Corre SOLO con `VENDIX_DESTRUCTIVE_E2E=1` contra una base desechable.
 */
describeDestructiveE2E('segmentos por pipeline contra Postgres real', () => {
  jest.setTimeout(120_000);

  const global = new GlobalPrismaService();
  const db = global.withoutScope();
  const query = new CrmSegmentQueryService(new StorePrismaService(), {} as never);
  const run = Date.now();
  /** Customers of the size check: big enough for a bad plan to show. */
  const MANY = 5_000;

  interface Stage {
    id: number;
    pipeline_id: number;
  }
  let organizationId: number;
  let roleId: number;
  let store: number;
  let otherStore: number;
  let ventas: { id: number; nuevo: Stage; cierre: Stage; ganado: Stage; perdido: Stage };
  let postventa: { id: number; nuevo: Stage };
  let ajeno: { id: number; nuevo: Stage };
  const people: Record<string, number> = {};

  const inStore = <T>(storeId: number, fn: () => Promise<T>) =>
    RequestContextService.runIsolated(
      { store_id: storeId, organization_id: organizationId, is_owner: true } as never,
      fn,
    );
  const rule = (field: string, cmp: string, value: unknown, statuses?: string[]) => ({
    op: 'and',
    rules: [{ field, cmp, value, ...(statuses ? { statuses } : {}) }],
  });
  const names = async (filter: unknown, storeId = store) => {
    const ids = await inStore(storeId, async () => query.memberIds(await query.resolve(filter)));
    return ids
      .map((id) => Object.keys(people).find((name) => people[name] === id) ?? String(id))
      .sort();
  };

  async function createStore(label: string): Promise<number> {
    const created = await db.stores.create({
      data: {
        name: `Tienda ${label} ${run}`,
        slug: `seg-pipeline-${label}-${run}`,
        organization_id: organizationId,
        industries: ['administration'],
      },
      select: { id: true },
    });
    return created.id;
  }

  async function createStage(
    storeId: number,
    pipelineId: number,
    name: string,
    sort: number,
    kind = 'open',
  ): Promise<Stage> {
    return db.crm_pipeline_stages.create({
      data: { store_id: storeId, pipeline_id: pipelineId, name, sort_order: sort, kind },
      select: { id: true, pipeline_id: true },
    });
  }

  async function createPipeline(storeId: number, name: string) {
    const { id } = await db.crm_pipelines.create({
      data: { store_id: storeId, name },
      select: { id: true },
    });
    return { id, nuevo: await createStage(storeId, id, 'Nuevo', 1) };
  }

  /** A customer of the stores; `profileStage` is the one shown on their profile. */
  async function createCustomer(name: string, stores: number[], profileStage?: Stage) {
    const user = await db.users.create({
      data: {
        username: `seg-${name}-${run}`,
        password: 'x',
        first_name: name,
        last_name: 'Prueba',
        organization_id: organizationId,
        state: 'active',
      },
      select: { id: true },
    });
    await db.user_roles.create({ data: { user_id: user.id, role_id: roleId } });
    for (const store_id of stores) {
      await db.store_users.create({
        data: {
          store_id,
          user_id: user.id,
          crm_stage_id: store_id === store ? (profileStage?.id ?? null) : null,
        },
      });
    }
    people[name] = user.id;
  }

  async function createOpportunity(
    name: string,
    stage: Stage,
    status: 'open' | 'won' | 'lost' = 'open',
    storeId = store,
  ): Promise<number> {
    const created = await db.crm_opportunities.create({
      data: {
        store_id: storeId,
        customer_id: people[name],
        pipeline_id: stage.pipeline_id,
        stage_id: stage.id,
        title: `Oportunidad de ${name}`,
        status,
      },
      select: { id: true },
    });
    return created.id;
  }

  beforeAll(async () => {
    assertDisposableDatabase();
    const org = await db.organizations.create({
      data: {
        name: `Seg pipeline ${run}`,
        slug: `seg-pipeline-${run}`,
        email: `seg-pipeline-${run}@example.com`,
        tax_id: `SEG${run}`,
        state: 'active',
      },
      select: { id: true },
    });
    organizationId = org.id;
    const role =
      (await db.roles.findFirst({
        where: { name: 'customer', organization_id: null, store_id: null },
        select: { id: true },
      })) ??
      (await db.roles.create({
        data: { name: 'customer', is_system_role: true },
        select: { id: true },
      }));
    roleId = role.id;
    store = await createStore('a');
    otherStore = await createStore('b');

    const v = await createPipeline(store, 'Ventas');
    ventas = {
      ...v,
      cierre: await createStage(store, v.id, 'Cierre', 2),
      ganado: await createStage(store, v.id, 'Ganado', 3, 'won'),
      perdido: await createStage(store, v.id, 'Perdido', 4, 'lost'),
    };
    postventa = await createPipeline(store, 'Postventa');
    ajeno = await createPipeline(otherStore, 'Ventas');

    // In two pipelines; the profile only remembers the last move (Postventa).
    await createCustomer('Dos', [store], postventa.nuevo);
    await createOpportunity('Dos', ventas.nuevo);
    await createOpportunity('Dos', postventa.nuevo);
    // Two opportunities of the same pipeline: counts once.
    await createCustomer('Repetido', [store], ventas.cierre);
    await createOpportunity('Repetido', ventas.nuevo);
    await createOpportunity('Repetido', ventas.cierre);
    await createCustomer('Ganado', [store], ventas.ganado);
    await createOpportunity('Ganado', ventas.ganado, 'won');
    await createCustomer('Perdido', [store], ventas.perdido);
    await createOpportunity('Perdido', ventas.perdido, 'lost');
    // Stage set by hand on the profile, no opportunity.
    await createCustomer('SoloPerfil', [store], ventas.nuevo);
    await createCustomer('SinNada', [store]);
    // Customer of both stores with an opportunity only in the other one.
    await createCustomer('Compartido', [store, otherStore]);
    await createOpportunity('Compartido', ajeno.nuevo, 'open', otherStore);
  });

  afterAll(async () => {
    await global.$disconnect();
  });

  it('un pipeline reúne a sus clientes con oportunidad abierta, sin repetir', async () => {
    const filter = rule('pipeline', 'in', [ventas.id]);
    expect(await names(filter)).toEqual(['Dos', 'Repetido']);
    const open = await db.crm_opportunities.findMany({
      where: { store_id: store, pipeline_id: ventas.id, status: 'open' },
      distinct: ['customer_id'],
      select: { customer_id: true },
    });
    const count = await inStore(store, async () => query.count(await query.resolve(filter)));
    expect(count).toBe(open.length);
  });

  it('quien está en dos pipelines aparece en los dos, también por etapa', async () => {
    expect(await names(rule('pipeline', 'in', [postventa.id]))).toEqual(['Dos']);
    expect(await names(rule('stage', 'in', [ventas.nuevo.id]))).toEqual(['Dos', 'Repetido', 'SoloPerfil']);
    expect(await names(rule('stage', 'in', [postventa.nuevo.id]))).toEqual(['Dos']);
  });

  it('cuenta ganadas o perdidas solo si se pide', async () => {
    expect(await names(rule('pipeline', 'in', [ventas.id], ['open', 'won']))).toEqual(['Dos', 'Ganado', 'Repetido']);
    expect(await names(rule('pipeline', 'in', [ventas.id], ['lost']))).toEqual(['Perdido']);
  });

  it('«no es ninguno de estos» es exactamente el resto', async () => {
    expect(await names(rule('pipeline', 'not_in', [ventas.id, postventa.id]))).toEqual([
      'Compartido', 'Ganado', 'Perdido', 'SinNada', 'SoloPerfil',
    ]);
    expect(await names(rule('stage', 'not_in', [ventas.nuevo.id]))).toEqual([
      'Compartido', 'Ganado', 'Perdido', 'SinNada',
    ]);
  });

  it('los segmentos guardados por etapa no pierden a nadie', async () => {
    // Like a landing lead: an opportunity, but no stage on the profile.
    const lead = await createOpportunity('SinNada', ventas.nuevo);
    const stages = [
      ventas.nuevo, ventas.cierre, ventas.ganado, ventas.perdido, postventa.nuevo,
    ];
    const profiles = await db.store_users.findMany({
      where: { store_id: store },
      select: { user_id: true, crm_stage_id: true },
    });
    const nameOf = (id: number) => Object.keys(people).find((name) => people[name] === id);
    // What the rule returned before QUI-1480: only the stage of the profile.
    const before = (keep: (stage: number | null) => boolean) =>
      profiles.filter((row) => keep(row.crm_stage_id)).map((row) => nameOf(row.user_id));
    for (const { id } of stages) {
      for (const [cmp, value, keep] of [
        ['eq', id, (stage: number | null) => stage === id],
        ['in', [id], (stage: number | null) => stage === id],
        ['neq', id, (stage: number | null) => stage !== id],
      ] as const) {
        const now = await names(rule('stage', cmp, value));
        expect(now).toEqual(expect.arrayContaining(before(keep)));
      }
    }
    for (const has of [true, false]) {
      expect(await names(rule('stage', 'exists', has))).toEqual(
        before((stage) => (stage !== null) === has).sort(),
      );
    }
    await db.crm_opportunities.delete({ where: { id: lead } });
  });

  it('una etapa nueva entra sola, y el cliente sale al cerrar su oportunidad', async () => {
    const filter = rule('pipeline', 'in', [postventa.id]);
    const nueva = await createStage(store, postventa.id, 'Seguimiento', 2);
    const id = await createOpportunity('SinNada', nueva);
    expect(await names(filter)).toEqual(['Dos', 'SinNada']);
    await db.crm_opportunities.update({ where: { id }, data: { status: 'won' } });
    expect(await names(filter)).toEqual(['Dos']);
    await db.crm_opportunities.delete({ where: { id } });
  });

  it('nunca lee pipelines ni oportunidades de otra tienda', async () => {
    await expect(names(rule('pipeline', 'in', [ajeno.id]))).rejects.toMatchObject({
      errorCode: 'CRM_SEGMENT_001',
    });
    expect(await names(rule('pipeline', 'exists', true))).not.toContain('Compartido');
    expect(await names(rule('pipeline', 'in', [ajeno.id]), otherStore)).toEqual(['Compartido']);
  });

  it(`responde rápido con ${MANY} clientes y dos oportunidades cada uno`, async () => {
    const big = await createStore('grande');
    const one = await createPipeline(big, 'Uno');
    const two = await createPipeline(big, 'Dos');
    const third = await createPipeline(big, 'Tres');
    await db.$executeRaw`
      WITH people AS (
        INSERT INTO users (username, password, first_name, last_name, organization_id, state, updated_at)
        SELECT 'seg-big-' || ${run}::text || '-' || n, 'x', 'Cliente', n::text, ${organizationId}::int, 'active', NOW()
        FROM generate_series(1, ${MANY}::int) n
        RETURNING id
      ), roles AS (
        INSERT INTO user_roles (user_id, role_id) SELECT id, ${roleId}::int FROM people
      ), members AS (
        INSERT INTO store_users (store_id, user_id) SELECT ${big}::int, id FROM people
      )
      INSERT INTO crm_opportunities (store_id, customer_id, pipeline_id, stage_id, title, updated_at)
      SELECT ${big}::int, p.id, s.pipeline_id, s.stage_id, 'Oportunidad', NOW()
      FROM people p
      CROSS JOIN (VALUES (${one.id}::int, ${one.nuevo.id}::int), (${two.id}::int, ${two.nuevo.id}::int)) s(pipeline_id, stage_id)`;
    await db.$executeRaw`ANALYZE crm_opportunities, store_users, users, user_roles`;

    for (const [filter, expected] of [
      [rule('pipeline', 'in', [one.id]), MANY],
      [rule('pipeline', 'not_in', [one.id]), 0],
      [rule('pipeline', 'in', [third.id]), 0],
      [rule('stage', 'in', [two.nuevo.id]), MANY],
      [rule('stage', 'not_in', [third.nuevo.id]), MANY],
    ] as const) {
      const started = Date.now();
      const count = await inStore(big, async () => query.count(await query.resolve(filter)));
      const ms = Date.now() - started;
      console.info(`[QUI-1480] ${JSON.stringify(filter.rules[0])}: ${count} clientes en ${ms} ms`);
      expect(count).toBe(expected);
      expect(ms).toBeLessThan(2_000);
    }
  });
});
