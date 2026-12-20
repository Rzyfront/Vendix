import { Prisma } from '@prisma/client';
import { RequestContextService } from '@common/context/request-context.service';
import {
  closeTwoStoreHarness,
  describeTwoStores,
  withTwoStores,
  type HarnessRun,
  type HarnessStore,
  type HarnessValue,
  type TwoStoreHarness,
} from '../../../../../test/imports/two-store.harness';
import type { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { ServicesBulkImportHandler } from '../../bulk-import/handlers/services-bulk-import.handler';
import type {
  BulkImportDryRunContext,
  BulkImportSessionRecord,
  BulkPreparedRow,
} from '../../bulk-import/bulk-import.types';
import type {
  ApplyCtx,
  RevertCtx,
} from '../contracts/import-target-handler.types';
import type {
  ImportRunItem as ImportRunItemV2,
  ImportStagingRow,
} from '../contracts/imports-contract';
import type { ImportRunItemF0 as ImportRunItem } from '../contracts/imports-f0-legacy.types';
import { BulkColumnMapperService } from '../../bulk-import/services/bulk-column-mapper.service';
import { computeImportAfterHash } from './bulk-import-target.adapter';
import {
  SERVICES_IMPORT_TARGET_CONFIG,
  ServicesImportTargetAdapter,
  type ServicesImportApplyRowResult,
} from './services-import-target.adapter';
import { ServiceStationsImportTargetAdapter } from './service-stations-import-target.adapter';

/**
 * T0.4 · S4, S7 (odd/tasks/importador-universal.md §2.2, §3.1, §9.2).
 *
 * Como dueño de una agencia de turismo o de un negocio con estaciones
 * (canchas, sillas de barbería) que importa su oferta en el Importador, quiero
 * que mis planes de servicio y mis estaciones se carguen cada uno con su
 * permiso y se reconozcan por SKU o nombre, para no duplicarlos y poder
 * deshacer la carga sin tocar lo que ya tiene reservas o ventas.
 *
 * Pasos en pantalla (cuando F1 conecte el adaptador): subir un Excel de planes
 * → en Revisar, «Modo de salida: semanal» se marca inválido; al deshacer, un
 * plan ya reservado se lee «Ya se usó en reservas; no se archiva.».
 *
 * u3-07 · S12 · D2: deshacer también retira la salida que creó la fila (plan
 * creado o actualizado con «Fecha de salida»), salvo que ya tenga reservas o
 * cupos vendidos: entonces la fila queda «Ya se usó» y no se toca nada.
 * Pasos: importar «Tour Cocora» existente con fecha de salida 01/03/2027 →
 * deshacer → la salida ya no aparece en la agenda del plan y el plan vuelve a
 * su nombre y precio anteriores.
 *
 * Unidad: el writer (ServicesBulkImportHandler) y Prisma son falsos.
 * Postgres: harness de dos tiendas (u3-01), siempre con rollback.
 */

type Delegate = {
  findMany: jest.Mock;
  updateMany: jest.Mock;
  count: jest.Mock;
};

const delegate = (): Delegate => ({
  findMany: jest.fn().mockResolvedValue([]),
  updateMany: jest.fn().mockResolvedValue({ count: 1 }),
  count: jest.fn().mockResolvedValue(0),
});

function setup() {
  const handler = {
    entity: 'services',
    defaultUploadType: 'services',
    defaultApplyEndpoint: 'store/bulk-import/services/apply',
    requiredPermission: 'store:products:create',
    dryRun: jest.fn().mockResolvedValue({ rows: [], issues: [] }),
    applyPage: jest
      .fn()
      .mockResolvedValue([{ row: 2, status: 'created', id: 7 }]),
  };
  const prisma = {
    products: delegate(),
    service_stations: delegate(),
    order_items: delegate(),
    sales_order_items: delegate(),
    bookings: delegate(),
    booking_series: delegate(),
    service_allocations: delegate(),
    service_sessions: delegate(),
    invoice_items: delegate(),
    quotation_items: delegate(),
    cart_items: delegate(),
    service_plan_departures: {
      findMany: jest.fn().mockResolvedValue([]),
      deleteMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    import_staging_rows: delegate(),
    $transaction: jest.fn(),
    // `import_run_effects` of the item (the undo reads them back).
    $queryRaw: jest.fn().mockResolvedValue([]),
    withoutScope: () => ({ $queryRaw: jest.fn().mockResolvedValue([]) }),
  };
  prisma.$transaction.mockImplementation((fn: (tx: typeof prisma) => unknown) =>
    fn(prisma),
  );

  const plans = new ServicesImportTargetAdapter(
    handler as unknown as ServicesBulkImportHandler,
    prisma as unknown as StorePrismaService,
    new BulkColumnMapperService(),
  );
  const stations = new ServiceStationsImportTargetAdapter(
    handler as unknown as ServicesBulkImportHandler,
    prisma as unknown as StorePrismaService,
  );
  return { plans, stations, handler, prisma };
}

const row = (id: number, data: Record<string, unknown>): ImportStagingRow => ({
  id,
  table_id: '1',
  row_ref: `Hoja1!${id}`,
  row_number: id,
  data,
  action: 'create',
  status: 'valid',
  existing_id: null,
  issues: [],
});

const item = (extra: Partial<ImportRunItem>): ImportRunItem => ({
  id: 1,
  run_id: 1,
  store_id: 1,
  entity: 'services',
  entity_id: 7,
  action: 'created',
  before: null,
  after_hash: null,
  receipt: null,
  reverted_at: null,
  ...extra,
});

const codes = (issues: { code: string }[]) => issues.map((i) => i.code);
const ctx = {
  input: { service_kind: 'auto', mode: 'create' },
} as unknown as BulkImportDryRunContext;
const session = {
  handler_meta: { service_kind: 'auto' },
  upload_type: 'services',
  apply_endpoint: 'store/bulk-import/services/apply',
} as unknown as BulkImportSessionRecord;

describe('ServicesImportTargetAdapter (service plans)', () => {
  it('describes the target: plan fields, keys and the products permission', () => {
    const { plans } = setup();
    expect(plans.key).toBe('services');
    expect(plans.requiredPermission).toBe('store:products:create');
    expect(plans.defaultApplyEndpoint).toBe('store/bulk-import/services/apply');
    expect(plans.movements).toEqual(['create', 'update']);
    expect(plans.matchKeys).toEqual([['sku'], ['name']]);
    expect(plans.dependsOn).toEqual([]);
    const keys = plans.fields.map((f) => f.key);
    expect(keys).toEqual(
      expect.arrayContaining([
        'name',
        'base_price',
        'plan_departure_mode',
        'departure_date',
      ]),
    );
    expect(keys).not.toContain('record_kind');
    expect(keys).not.toContain('station_type');
    // Synonyms come from the legacy mapper profile.
    expect(
      plans.fields.find((f) => f.key === 'plan_min_pax')!.synonyms,
    ).toContain('min pax');
  });

  it('always drives the shared writer as plans', async () => {
    const { plans, handler } = setup();
    await plans.dryRun(ctx);
    expect(handler.dryRun.mock.calls[0][0].input.service_kind).toBe('plan');
    await plans.applyPage(
      { ...session, handler_meta: { service_kind: 'station' } },
      [],
      {} as never,
    );
    expect(handler.applyPage.mock.calls[0][0].handler_meta.service_kind).toBe(
      'plan',
    );
  });

  it('reads the departure date like the writer (dd/mm/aaaa, out of range)', async () => {
    const { plans } = setup();
    const [future, past, outOfRange, garbage] = await plans.validateRows(
      [
        row(1, { name: 'A', base_price: '1', departure_date: '2099-03-05' }),
        // dd/mm/aaaa is read as the writer reads it (Date.parse ignored it).
        row(2, { name: 'B', base_price: '1', departure_date: '31/12/2001' }),
        // Date.parse takes it; the writer rejects it (year over 2100).
        row(3, { name: 'C', base_price: '1', departure_date: '2150-01-01' }),
        row(4, { name: 'D', base_price: '1', departure_date: 'mañana' }),
      ],
      { table_id: '1', movement: 'create' },
    );
    expect(codes(future.issues)).toEqual([]);
    expect(codes(past.issues)).toContain('departure_in_past');
    expect(codes(outOfRange.issues)).toEqual(['invalid_departure_date']);
    expect(outOfRange.status).toBe('error');
    // No date at all: only the base type error, never a second one.
    expect(codes(garbage.issues)).toEqual(['invalid_type']);
  });

  it('revalidates a plan row with the writer rules', async () => {
    const { plans } = setup();
    const [bad, good] = await plans.validateRows(
      [
        row(1, {
          name: 'Tour',
          base_price: '-5',
          plan_departure_mode: 'semanal',
          plan_min_pax: '6',
          plan_max_pax: '2',
          plan_duration_days: '0',
          departure_date: '2001-01-01',
          departure_capacity: '0',
        }),
        row(2, {
          name: 'Tour 2',
          base_price: '1000',
          plan_departure_mode: 'Bajo demanda',
          departure_date: '2099-01-01',
        }),
      ],
      { table_id: '1', movement: 'create' },
    );
    expect(codes(bad.issues)).toEqual(
      expect.arrayContaining([
        'invalid_price',
        'invalid_departure_mode',
        'min_pax_over_max',
        'invalid_duration_days',
        'departure_in_past',
        'invalid_departure_capacity',
      ]),
    );
    expect(bad.status).toBe('error');
    expect(good).toMatchObject({
      status: 'valid',
      action: 'create',
      issues: [],
    });
  });

  it('finds an existing plan by SKU or name among non-archived services', async () => {
    const { plans, prisma } = setup();
    prisma.products.findMany.mockResolvedValue([
      { id: 40, sku: null, name: 'Tour Cocora' },
    ]);
    const [result] = await plans.validateRows(
      [row(1, { name: 'tour cocora', base_price: '10' })],
      { table_id: '1', movement: 'update' },
    );
    expect(result).toMatchObject({ action: 'update', existing_id: 40 });
    const where = prisma.products.findMany.mock.calls[0][0].where;
    expect(where.AND[0]).toEqual({
      product_type: 'service',
      state: { not: 'archived' },
    });
  });

  it('archives a created plan, unless it was already booked', async () => {
    const { plans, prisma } = setup();
    prisma.products.findMany.mockResolvedValue([{ id: 7 }]);
    await expect(plans.revert(item({}))).resolves.toEqual({
      status: 'reverted',
    });
    expect(prisma.products.updateMany).toHaveBeenCalledWith({
      where: { id: 7 },
      data: { state: 'archived' },
    });

    prisma.products.updateMany.mockClear();
    prisma.bookings.count.mockResolvedValue(2);
    await expect(plans.revert(item({}))).resolves.toMatchObject({
      status: 'blocked',
      reason: 'used_downstream',
      message: 'Ya se usó en reservas; no se archiva.',
    });
    expect(prisma.products.updateMany).not.toHaveBeenCalled();
  });

  it('tracks only the plan columns the writer changes, never stock or cost', () => {
    const { plans } = setup();
    expect(plans.trackedColumns).toEqual(
      expect.arrayContaining(['name', 'base_price', 'plan_includes', 'state']),
    );
    expect(plans.trackedColumns).not.toContain('stock_quantity');
    expect(plans.trackedColumns).not.toContain('cost_price');
    expect(
      SERVICES_IMPORT_TARGET_CONFIG.dependents.map((d) => d.model),
    ).not.toContain('service_plan_departures');
  });

  it('reports the departure each plan row created as a relation_link effect', async () => {
    const { plans, handler } = setup();
    handler.applyPage.mockResolvedValue([
      { row: 2, status: 'created', id: 7, collateral: { departure_id: 55 } },
      { row: 3, status: 'updated', id: 8, collateral: { departure_id: 56 } },
      { row: 4, status: 'updated', id: 9 },
      { row: 5, status: 'failed', message: 'x' },
    ]);
    const results = await plans.applyPage(session, [], {} as never);
    const link = (ref_id: number) => [
      { kind: 'relation_link', ref_table: 'service_plan_departures', ref_id },
    ];
    expect(results.map((r) => r.effects ?? null)).toEqual([
      link(55),
      link(56),
      null,
      null,
    ]);
    // `before` stays the column snapshot of an updated plan (contract).
    expect(results.every((r) => !('before' in r))).toBe(true);
  });

  it('the shared writer returns collateral only for a plan row that created a departure', async () => {
    const productsService = {
      create: jest.fn(async () => ({ id: 7 })),
      update: jest.fn(async () => ({})),
    };
    const servicePlansService = {
      createDeparture: jest.fn(async () => ({ id: 55 })),
    };
    const serviceStationsService = {
      create: jest.fn(async () => ({ id: 30 })),
      update: jest.fn(async () => ({ id: 31 })),
    };
    const writer = new ServicesBulkImportHandler(
      {} as never,
      productsService as never,
      servicePlansService as never,
      serviceStationsService as never,
      new BulkColumnMapperService(),
    );
    const prepared = (
      row: number,
      data: Record<string, unknown>,
    ): BulkPreparedRow => ({ row_number: row, action: 'create', data, issues: [] });
    const planResults = await writer.applyPage(
      { handler_meta: { service_kind: 'plan' } } as never,
      [
        prepared(1, {
          name: 'Tour',
          departure: { departure_date: '2027-03-01', capacity: 10 },
        }),
        prepared(2, { name: 'Tour sin salida' }),
      ],
      {} as never,
    );
    expect(planResults).toEqual([
      {
        row: 1,
        status: 'created',
        id: 7,
        label: 'Tour',
        collateral: { departure_id: 55 },
      },
      { row: 2, status: 'created', id: 7, label: 'Tour sin salida' },
    ]);
    const stationResults = await writer.applyPage(
      { handler_meta: { service_kind: 'station' } } as never,
      [prepared(1, { name: 'Cancha 1' })],
      {} as never,
    );
    expect(stationResults).toEqual([
      { row: 1, status: 'created', id: 30, label: 'Cancha 1' },
    ]);
    expect(servicePlansService.createDeparture).toHaveBeenCalledTimes(1);
  });

  /** `relation_link` rows of `import_run_effects` as the undo reads them. */
  const departures = (...ids: number[]) =>
    ids.map((ref_id) => ({
      item_id: '1',
      ref_table: 'service_plan_departures',
      ref_id,
    }));

  it('undo of an updated plan restores its columns and deletes the departure it created', async () => {
    const { plans, prisma } = setup();
    prisma.products.findMany.mockResolvedValue([{ id: 8, name: 'Tour VIP' }]);
    prisma.$queryRaw.mockResolvedValue(departures(56));
    prisma.service_plan_departures.findMany.mockResolvedValue([
      { id: 56, seats_sold: 0 },
    ]);
    const outcome = await plans.revert(
      item({
        entity_id: 8,
        action: 'updated',
        before: { name: 'Tour' },
        after_hash: computeImportAfterHash({ name: 'Tour VIP' }, ['name']),
      }),
    );
    expect(outcome).toEqual({ status: 'reverted' });
    expect(prisma.products.updateMany).toHaveBeenCalledWith({
      where: { id: 8 },
      data: { name: 'Tour' },
    });
    expect(prisma.service_plan_departures.deleteMany).toHaveBeenCalledWith({
      where: { id: { in: [56] }, store_id: 1, product_id: 8, seats_sold: 0 },
    });
    // The effects are read for this item of this run, store explicit.
    const query = prisma.$queryRaw.mock.calls[0][0] as Prisma.Sql;
    expect(query.sql).toContain('FROM "import_run_effects" f');
    expect(query.sql).toContain('"f"."store_id" = ');
    expect(query.values).toEqual(
      expect.arrayContaining([
        1,
        'relation_link',
        ['service_plan_departures'],
        ['1'],
      ]),
    );
  });

  it('two departures merged on one plan item: both are checked and deleted', async () => {
    const { plans, prisma } = setup();
    prisma.products.findMany.mockResolvedValue([{ id: 7 }]);
    prisma.$queryRaw.mockResolvedValue(departures(55, 57));
    prisma.service_plan_departures.findMany.mockResolvedValue([
      { id: 55, seats_sold: 0 },
      { id: 57, seats_sold: 0 },
    ]);
    await expect(plans.revert(item({}))).resolves.toMatchObject({
      status: 'reverted',
    });
    expect(prisma.bookings.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { departure_id: { in: [55, 57] }, store_id: 1 },
      }),
    );
    expect(prisma.service_plan_departures.deleteMany).toHaveBeenCalledWith({
      where: {
        id: { in: [55, 57] },
        store_id: 1,
        product_id: 7,
        seats_sold: 0,
      },
    });
  });

  it('a departure already booked blocks the whole item and nothing is touched', async () => {
    const { plans, prisma } = setup();
    prisma.products.findMany.mockResolvedValue([{ id: 8, name: 'Tour VIP' }]);
    prisma.$queryRaw.mockResolvedValue(departures(56));
    prisma.service_plan_departures.findMany.mockResolvedValue([
      { id: 56, seats_sold: 0 },
    ]);
    prisma.bookings.findMany.mockResolvedValue([{ id: 900 }]);
    await expect(
      plans.revert(
        item({
          entity_id: 8,
          action: 'updated',
          before: { name: 'Tour' },
          after_hash: computeImportAfterHash({ name: 'Tour VIP' }, ['name']),
        }),
      ),
    ).resolves.toMatchObject({ status: 'blocked', reason: 'used_downstream' });
    expect(prisma.products.updateMany).not.toHaveBeenCalled();
    expect(prisma.service_plan_departures.deleteMany).not.toHaveBeenCalled();

    // Sold seats without a booking row block too.
    prisma.bookings.findMany.mockResolvedValue([]);
    prisma.service_plan_departures.findMany.mockResolvedValue([
      { id: 56, seats_sold: 2 },
    ]);
    await expect(
      plans.revert(item({ action: 'created' })),
    ).resolves.toMatchObject({ status: 'blocked', reason: 'used_downstream' });
    expect(prisma.products.updateMany).not.toHaveBeenCalled();
  });

  it('keeps the departure when the plan itself is not undone (changed after the import)', async () => {
    const { plans, prisma } = setup();
    prisma.products.findMany.mockResolvedValue([{ id: 8, name: 'Editado' }]);
    prisma.$queryRaw.mockResolvedValue(departures(56));
    prisma.service_plan_departures.findMany.mockResolvedValue([
      { id: 56, seats_sold: 0 },
    ]);
    await expect(
      plans.revert(
        item({
          entity_id: 8,
          action: 'updated',
          before: { name: 'Tour' },
          after_hash: computeImportAfterHash({ name: 'Tour VIP' }, ['name']),
        }),
      ),
    ).resolves.toMatchObject({
      status: 'skipped',
      reason: 'changed_after_import',
    });
    expect(prisma.service_plan_departures.deleteMany).not.toHaveBeenCalled();
  });
});

// ─── Postgres: contrato con filas en la base (harness de dos tiendas) ────────

describeTwoStores('ServicesImportTargetAdapter · Postgres (two stores)', () => {
  jest.setTimeout(120_000);
  afterAll(() => closeTwoStoreHarness());

  const PLAN_PERMS = ['store:products:create', 'store:products:update'];

  /**
   * The real services writer over the harness: its services write what the
   * native ones do (`ProductsService.create/update` of a plan,
   * `ServicePlansService.createDeparture`).
   */
  function load(h: TwoStoreHarness, store: HarnessStore) {
    const tx = h.tx;
    const writer = new ServicesBulkImportHandler(
      {} as never,
      {
        create: async (dto: { name: string; base_price: number }) => ({
          id: await h.insert('products', {
            store_id: store.store_id,
            name: dto.name,
            base_price: dto.base_price,
            product_type: 'service',
            state: 'active',
          }),
        }),
        update: (id: number, dto: { name: string; base_price: number }) =>
          tx.products.updateMany({
            where: { id, store_id: store.store_id },
            data: { name: dto.name, base_price: dto.base_price },
          }),
      } as never,
      {
        createDeparture: (
          productId: number,
          dto: { departure_date: string; capacity: number },
        ) =>
          tx.service_plan_departures.create({
            data: {
              store_id: store.store_id,
              product_id: productId,
              departure_date: new Date(`${dto.departure_date}T00:00:00.000Z`),
              capacity: dto.capacity,
            },
          }),
      } as never,
      {} as never,
      new BulkColumnMapperService(),
    );
    const adapter = new ServicesImportTargetAdapter(
      writer,
      {} as unknown as StorePrismaService,
      new BulkColumnMapperService(),
    );
    const applyCtx = {
      tx,
      snapshot: { store_id: store.store_id },
      run_public_id: '00000000-0000-0000-0000-000000000002',
    } as unknown as ApplyCtx;
    const as = <T>(fn: () => Promise<T>) =>
      RequestContextService.runIsolated(
        {
          organization_id: store.organization_id,
          store_id: store.store_id,
          user_id: store.user_id,
          is_super_admin: false,
          is_owner: true,
          permissions: PLAN_PERMS,
        } as never,
        fn,
      );
    return { adapter, as, applyCtx };
  }

  const planRow = (
    row: number,
    data: Record<string, unknown>,
    existingId?: number,
  ): BulkPreparedRow => ({
    row_number: row,
    action: existingId ? 'update' : 'create',
    ...(existingId ? { existing_id: existingId } : {}),
    issues: [],
    data: {
      departure: { departure_date: '2027-03-01', capacity: 10 },
      ...data,
    },
  });

  /**
   * What the runner does with a row result (§4.6): one `import_run_items`
   * row (with the column snapshot of an updated plan) and its `effects` in
   * `import_run_effects`. The undo reads them back from the base.
   */
  let seq = 0;
  const persist = async (
    h: TwoStoreHarness,
    run: HarnessRun,
    result: ServicesImportApplyRowResult,
    action: 'created' | 'updated',
    before: Record<string, unknown> | null = null,
    afterHash: string | null = null,
  ): Promise<ImportRunItemV2> => {
    seq += 1;
    const appliedAt = new Date();
    const values: Record<string, HarnessValue> = {
      run_id: run.id,
      store_id: run.store_id,
      organization_id: run.organization_id,
      table_id: run.table_id,
      row_ref: `s1:r${seq}`,
      entity: 'services',
      entity_id: result.id!,
      action,
      movement: action === 'created' ? 'create' : 'update',
      applied_at: appliedAt,
      ...(before ? { before } : {}),
      ...(afterHash ? { after_hash: afterHash } : {}),
    };
    const id = (await h.insert('import_run_items', values)) as number;
    for (const effect of result.effects ?? []) {
      await h.insert('import_run_effects', {
        run_id: run.id,
        store_id: run.store_id,
        organization_id: run.organization_id,
        item_id: id,
        kind: effect.kind,
        ref_table: effect.ref_table,
        ref_id: effect.ref_id,
      });
    }
    return {
      id,
      run_id: run.id,
      store_id: run.store_id,
      table_id: String(run.table_id),
      row_ref: `s1:r${seq}`,
      entity: 'services',
      entity_id: result.id!,
      action,
      movement: action === 'created' ? 'create' : 'update',
      group_key: null,
      undo_mode: 'exact',
      normalized_row: null,
      before,
      after: null,
      after_hash: afterHash,
      receipt: null,
      applied_at: appliedAt.toISOString(),
      revert_status: 'pending',
      revert_reason: null,
      revert_message: null,
      revert_ref: null,
      revert_id: null,
      reverted_at: null,
    } as unknown as ImportRunItemV2;
  };

  /** Departure the row result links (`relation_link` effect). */
  const departureOf = (result: ServicesImportApplyRowResult): number => {
    const ref = result.effects?.find(
      (e) => e.ref_table === 'service_plan_departures',
    )?.ref_id;
    if (!ref) throw new Error('no departure effect');
    return ref;
  };

  const ctxOf = (h: TwoStoreHarness): RevertCtx => ({
    tx: h.tx,
    revert_public_id: '00000000-0000-0000-0000-000000000001',
    now: new Date(),
  });

  const count = async (h: TwoStoreHarness, sql: Prisma.Sql) =>
    Number((await h.tx.$queryRaw<{ n: bigint }[]>(sql))[0].n);

  const FIELDS = ['name', 'base_price'];

  /** Updates an existing plan with a departure, as the runner would. */
  async function loadUpdate(
    h: TwoStoreHarness,
    store: HarnessStore,
  ): Promise<{
    planId: number;
    item: ImportRunItemV2;
    result: ServicesImportApplyRowResult;
    loaded: ReturnType<typeof load>;
    run: HarnessRun;
  }> {
    const loaded = load(h, store);
    const planId = (await h.insert('products', {
      store_id: store.store_id,
      name: 'Tour Cocora',
      base_price: 100000,
      product_type: 'service',
      state: 'active',
    })) as number;
    const { adapter, as, applyCtx } = loaded;
    const before = await as(() =>
      adapter.snapshotBefore([planId], FIELDS, applyCtx),
    );
    const [result] = await as(() =>
      adapter.applyPage(
        { handler_meta: {} } as never,
        [planRow(1, { name: 'Tour Cocora VIP', base_price: 150000 }, planId)],
        {} as never,
      ),
    );
    const hashes = await as(() =>
      adapter.computeAfterHashes([planId], FIELDS, applyCtx),
    );
    const run = await h.createRun(store);
    const item = await persist(
      h,
      run,
      result,
      'updated',
      before[planId] as Record<string, unknown>,
      hashes[planId],
    );
    return { planId, item, result, loaded, run };
  }

  it('undo of a created and an updated plan withdraws the departures they created and restores the plan', async () => {
    await withTwoStores(async (h) => {
      const { planId, item, result, loaded, run } = await loadUpdate(h, h.a);
      const { adapter, as } = loaded;
      expect(result.status).toBe('updated');
      const updatedDeparture = departureOf(result);

      const [created] = await as(() =>
        adapter.applyPage(
          { handler_meta: {} } as never,
          [planRow(2, { name: 'Tour Salento', base_price: 90000 })],
          {} as never,
        ),
      );
      expect(created.status).toBe('created');
      const createdDeparture = departureOf(created);
      const createdItem = await persist(h, run, created, 'created');

      await expect(
        as(() => adapter.laterActivity([item, createdItem], ctxOf(h))),
      ).resolves.toEqual([]);
      const outcomes = await as(() =>
        adapter.revert([createdItem, item], [], ctxOf(h)),
      );
      expect(outcomes.map((o) => o.status)).toEqual(['reverted', 'reverted']);

      expect(
        await count(
          h,
          Prisma.sql`SELECT count(*) AS n FROM service_plan_departures WHERE id IN (${updatedDeparture}, ${createdDeparture})`,
        ),
      ).toBe(0);
      expect(
        await count(
          h,
          Prisma.sql`SELECT count(*) AS n FROM products WHERE id = ${planId} AND name = 'Tour Cocora' AND base_price = 100000`,
        ),
      ).toBe(1);
      expect(
        await count(
          h,
          Prisma.sql`SELECT count(*) AS n FROM products WHERE id = ${created.id} AND state = 'archived'`,
        ),
      ).toBe(1);
    });
  });

  it('a booking on the departure the row created blocks the undo and nothing changes', async () => {
    await withTwoStores(async (h) => {
      const { planId, item, result, loaded } = await loadUpdate(h, h.a);
      const { adapter, as } = loaded;
      const departureId = departureOf(result);
      const bookingId = (await h.insert('bookings', {
        store_id: h.a.store_id,
        product_id: planId,
        departure_id: departureId,
      })) as number;

      await expect(
        as(() => adapter.laterActivity([item], ctxOf(h))),
      ).resolves.toEqual([
        {
          item_id: item.id,
          reason: 'used_downstream',
          ref: { ref_table: 'bookings', ref_id: bookingId },
        },
      ]);
      const [outcome] = await as(() => adapter.revert([item], [], ctxOf(h)));
      expect(outcome).toMatchObject({
        status: 'blocked',
        reason: 'used_downstream',
      });
      expect(
        await count(
          h,
          Prisma.sql`SELECT count(*) AS n FROM service_plan_departures WHERE id = ${departureId}`,
        ),
      ).toBe(1);
      expect(
        await count(
          h,
          Prisma.sql`SELECT count(*) AS n FROM products WHERE id = ${planId} AND name = 'Tour Cocora VIP'`,
        ),
      ).toBe(1);
    });
  });

  it('two stores: an item of store B is left untouched by the undo of store A', async () => {
    await withTwoStores(async (h) => {
      const { planId, item, result } = await loadUpdate(h, h.b);
      const departureId = departureOf(result);
      const a = load(h, h.a);
      // Faulty engine: B's item stamped as an item of store A.
      const forged = { ...item, store_id: h.a.store_id } as ImportRunItemV2;
      await expect(
        a.as(() => a.adapter.laterActivity([forged], ctxOf(h))),
      ).resolves.toEqual([{ item_id: forged.id, reason: 'not_found' }]);
      const [outcome] = await a.as(() =>
        a.adapter.revert([forged], [], ctxOf(h)),
      );
      expect(outcome).toMatchObject({
        status: 'not_applicable',
        reason: 'not_found',
      });
      expect(
        await count(
          h,
          Prisma.sql`SELECT count(*) AS n FROM service_plan_departures WHERE id = ${departureId}`,
        ),
      ).toBe(1);
      expect(
        await count(
          h,
          Prisma.sql`SELECT count(*) AS n FROM products WHERE id = ${planId} AND name = 'Tour Cocora VIP'`,
        ),
      ).toBe(1);
    });
  });
});
