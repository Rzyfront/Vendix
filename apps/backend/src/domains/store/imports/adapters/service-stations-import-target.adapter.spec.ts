import { Prisma } from '@prisma/client';
import { RequestContextService } from '@common/context/request-context.service';
import {
  closeTwoStoreHarness,
  describeTwoStores,
  withTwoStores,
  type HarnessStore,
  type TwoStoreHarness,
} from '../../../../../test/imports/two-store.harness';
import type { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import {
  ServicesBulkImportHandler,
  VALID_DEPARTURE_MODES,
  VALID_DEPOSIT_POLICIES,
  VALID_DURATION_MODES,
  VALID_PREPAY_MODES,
  VALID_STATION_TYPES,
} from '../../bulk-import/handlers/services-bulk-import.handler';
import type {
  ApplyCtx,
  RevertCtx,
} from '../contracts/import-target-handler.types';
import type { ImportRunItem as ImportRunItemV2 } from '../contracts/imports-contract';
import { ImportTargetRegistry } from '../registry/import-target-registry';
import type {
  BulkImportDryRunContext,
  BulkImportSessionRecord,
} from '../../bulk-import/bulk-import.types';
import type { ImportStagingRow } from '../contracts/imports-contract';
import { ServiceStationsImportTarget } from './bulk-import-target.handler';
import type { BulkImportUndoItem as ImportRunItem } from './bulk-import-target.adapter';
import { BulkColumnMapperService } from '../../bulk-import/services/bulk-column-mapper.service';
import { ServicesImportTargetAdapter } from './services-import-target.adapter';
import { ServiceStationsImportTargetAdapter } from './service-stations-import-target.adapter';

/**
 * u3-07 · S7, S12 (odd/tasks/importador-universal.md §5.3.1, §9.2).
 *
 * Como dueño de un negocio con estaciones (canchas, sillas de barbería, lavado)
 * en el Importador, quiero cargar mis estaciones con el permiso de reservas,
 * reconocerlas por nombre y poder deshacer la carga, para no duplicarlas y que
 * el deshacer las desactive solo si nadie las reservó ni las atendió.
 *
 * Pasos en pantalla (cuando O5 encienda el importador): subir un Excel de
 * estaciones → en Revisar, «Tipo: nave» y «Cobro para reservar: todo» se
 * marcan inválidos → cargar → Historial → Deshacer: una estación sin uso queda
 * inactiva; una ya atendida se lee «Ya se usó en atenciones; no se archiva.».
 *
 * Unidad: el writer compartido (ServicesBulkImportHandler) y Prisma son falsos.
 * Postgres: la rama de estaciones del writer real sobre el harness de dos
 * tiendas (u3-01), siempre con rollback.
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
    booking_reschedule_requests: delegate(),
    service_providers: delegate(),
    import_staging_rows: delegate(),
    $transaction: jest.fn(),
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

describe('ServiceStationsImportTargetAdapter (service-stations/apply)', () => {
  it('uses the station route and its own permission, not the products one', () => {
    const { stations } = setup();
    expect(stations.key).toBe('service_stations');
    expect(stations.entity).toBe('service_stations');
    expect(stations.requiredPermission).toBe('store:reservations:update');
    expect(stations.defaultApplyEndpoint).toBe(
      'store/bulk-import/service-stations/apply',
    );
    expect(stations.defaultUploadType).toBe('service_stations');
    expect(stations.matchKeys).toEqual([['name']]);
    // Exactly the contract's movements (IMPORT_TARGET_MOVEMENTS).
    expect(stations.movements).toEqual(['create', 'update']);
    expect(stations.fields.map((f) => f.key)).not.toContain(
      'plan_departure_mode',
    );
  });

  it('always drives the shared writer as stations, on the station route', async () => {
    const { stations, handler } = setup();
    await stations.dryRun(ctx);
    expect(handler.dryRun.mock.calls[0][0].input.service_kind).toBe('station');
    await stations.applyPage(session, [], {} as never);
    expect(handler.applyPage.mock.calls[0][0]).toMatchObject({
      handler_meta: { service_kind: 'station' },
      apply_endpoint: 'store/bulk-import/service-stations/apply',
      upload_type: 'service_stations',
    });
  });

  it('revalidates a station row with the writer rules, accepting Spanish words', async () => {
    const { stations } = setup();
    const [good, bad] = await stations.validateRows(
      [
        row(1, {
          name: 'Silla 1',
          station_type: 'Salón belleza',
          deposit_policy: 'required',
          deposit_amount: '20000',
        }),
        row(2, {
          name: 'Nave',
          station_type: 'nave',
          rental_block_minutes: '60',
          deposit_policy: 'optional',
          booking_prepay_mode: 'todo',
          booking_duration_mode: 'libre',
        }),
      ],
      { table_id: '1', movement: 'create' },
    );
    expect(good).toMatchObject({ status: 'valid', issues: [] });
    expect(codes(bad.issues)).toEqual([
      'invalid_station_type',
      'rental_block_pair_required',
      'deposit_amount_required',
      'invalid_prepay_mode',
      'invalid_duration_mode',
    ]);
  });

  it('deactivates a created station, unless it was already attended', async () => {
    const { stations, prisma } = setup();
    prisma.service_stations.findMany.mockResolvedValue([{ id: 7 }]);
    await expect(
      stations.revert(item({ entity: 'service_stations' })),
    ).resolves.toEqual({ status: 'reverted' });
    expect(prisma.service_stations.updateMany).toHaveBeenCalledWith({
      where: { id: 7 },
      data: { status: 'inactive' },
    });

    prisma.service_sessions.count.mockResolvedValue(1);
    await expect(
      stations.revert(item({ entity: 'service_stations' })),
    ).resolves.toMatchObject({
      status: 'blocked',
      message: 'Ya se usó en atenciones; no se archiva.',
    });
  });

  it('keeps a created station a reschedule request or a provider points at', async () => {
    const { stations, prisma } = setup();
    prisma.service_stations.findMany.mockResolvedValue([{ id: 7 }]);
    prisma.booking_reschedule_requests.count.mockResolvedValue(1);
    await expect(
      stations.revert(item({ entity: 'service_stations' })),
    ).resolves.toMatchObject({
      status: 'blocked',
      message: 'Ya se usó en solicitudes de reprogramación; no se archiva.',
    });
    expect(prisma.booking_reschedule_requests.count).toHaveBeenCalledWith({
      where: { requested_station_id: 7 },
    });

    prisma.booking_reschedule_requests.count.mockResolvedValue(0);
    prisma.service_providers.count.mockResolvedValue(1);
    await expect(
      stations.revert(item({ entity: 'service_stations' })),
    ).resolves.toMatchObject({
      status: 'blocked',
      message: 'Ya se usó en profesionales; no se archiva.',
    });
    expect(prisma.service_providers.count).toHaveBeenCalledWith({
      where: { default_station_id: 7 },
    });
    expect(prisma.service_stations.updateMany).not.toHaveBeenCalled();
  });

  it('registers on the registry with the station permission for every movement', () => {
    const { stations } = setup();
    const registry = new ImportTargetRegistry();
    registry.register(new ServiceStationsImportTarget(stations));
    expect(registry.require('service_stations').requiredPermission).toEqual({
      create: ['store:reservations:update'],
      update: ['store:reservations:update'],
    });
    expect(stations.requiredPermission).toBe('store:reservations:update');
  });
});

/**
 * The adapter reuses the writer's validation sets, now exported from
 * `services-bulk-import.handler.ts` without changing them: same values, same
 * answers as before the export.
 */
describe('services-bulk-import.handler — exported station validations', () => {
  it('keep exactly the values the writer validated with', () => {
    expect([...VALID_STATION_TYPES]).toEqual([
      'carro',
      'moto',
      'peluqueria',
      'barberia',
      'salon_belleza',
      'general',
      'celular',
      'cava',
      'cancha',
      'sala',
      'finca',
    ]);
    expect([...VALID_DEPARTURE_MODES]).toEqual(['fixed', 'on_demand', 'both']);
    expect([...VALID_DEPOSIT_POLICIES]).toEqual([
      'none',
      'optional',
      'required',
    ]);
    expect([...VALID_PREPAY_MODES]).toEqual(['none', 'full', 'partial']);
    expect([...VALID_DURATION_MODES]).toEqual(['fixed', 'free']);
  });

  it('give the same answers to the station values', () => {
    expect(VALID_STATION_TYPES.has('cancha')).toBe(true);
    expect(VALID_STATION_TYPES.has('nave')).toBe(false);
    expect(VALID_DEPOSIT_POLICIES.has('required')).toBe(true);
    expect(VALID_DEPOSIT_POLICIES.has('todo')).toBe(false);
    expect(VALID_PREPAY_MODES.has('partial')).toBe(true);
    expect(VALID_DURATION_MODES.has('libre')).toBe(false);
    expect(VALID_DEPARTURE_MODES.has('on_demand')).toBe(true);
  });
});

// ─── Postgres: contrato con filas en la base (harness de dos tiendas) ────────

describeTwoStores(
  'ServiceStationsImportTargetAdapter · Postgres (two stores)',
  () => {
    jest.setTimeout(120_000);
    afterAll(() => closeTwoStoreHarness());

    /** The station branch of the real services writer over the harness. */
    function load(h: TwoStoreHarness, store: HarnessStore) {
      const tx = h.tx;
      const writer = new ServicesBulkImportHandler(
        {} as never,
        {} as never,
        {} as never,
        {
          create: (dto: { name: string; capacity?: number }) =>
            tx.service_stations.create({
              data: {
                store_id: store.store_id,
                name: dto.name,
                capacity: dto.capacity ?? 1,
              },
            }),
          update: async (
            id: number,
            dto: { name: string; capacity?: number },
          ) => {
            await tx.service_stations.updateMany({
              where: { id, store_id: store.store_id },
              data: { name: dto.name, capacity: dto.capacity ?? 1 },
            });
            return { id };
          },
        } as never,
        new BulkColumnMapperService(),
      );
      const adapter = new ServiceStationsImportTargetAdapter(
        writer,
        {} as unknown as StorePrismaService,
      );
      const applyCtx = {
        tx,
        snapshot: { store_id: store.store_id },
        run_public_id: '00000000-0000-0000-0000-000000000004',
      } as unknown as ApplyCtx;
      const as = <T>(fn: () => Promise<T>) =>
        RequestContextService.runIsolated(
          {
            organization_id: store.organization_id,
            store_id: store.store_id,
            user_id: store.user_id,
            is_super_admin: false,
            is_owner: true,
            permissions: ['store:reservations:update'],
          } as never,
          fn,
        );
      return { adapter, as, applyCtx };
    }

    let nextItemId = 1;
    const asItem = (
      store: HarnessStore,
      entityId: number,
      action: 'created' | 'updated',
      before: Record<string, unknown> | null,
      afterHash: string | null = null,
    ): ImportRunItemV2 =>
      ({
        id: nextItemId++,
        run_id: 1,
        store_id: store.store_id,
        table_id: '1',
        row_ref: `Hoja1!${nextItemId}`,
        entity: 'service_stations',
        entity_id: entityId,
        action,
        movement: action === 'created' ? 'create' : 'update',
        group_key: null,
        undo_mode: 'best_effort',
        normalized_row: null,
        before,
        after: null,
        after_hash: afterHash,
        receipt: null,
        applied_at: new Date().toISOString(),
        revert_status: 'pending',
        revert_reason: null,
        revert_message: null,
        revert_ref: null,
        revert_id: null,
        reverted_at: null,
      }) as unknown as ImportRunItemV2;

    const ctxOf = (h: TwoStoreHarness): RevertCtx => ({
      tx: h.tx,
      revert_public_id: '00000000-0000-0000-0000-000000000001',
      now: new Date(),
    });

    const count = async (h: TwoStoreHarness, sql: Prisma.Sql) =>
      Number((await h.tx.$queryRaw<{ n: bigint }[]>(sql))[0].n);

    const FIELDS = ['name', 'capacity'];

    /** Renames an existing station and creates another, as the runner would. */
    async function loadRows(h: TwoStoreHarness, store: HarnessStore) {
      const loaded = load(h, store);
      const { adapter, as, applyCtx } = loaded;
      const existing = (await h.insert('service_stations', {
        store_id: store.store_id,
        name: 'Cancha 1',
        capacity: 1,
      })) as number;
      const before = await as(() =>
        adapter.snapshotBefore([existing], FIELDS, applyCtx),
      );
      const results = await as(() =>
        adapter.applyPage(
          {} as never,
          [
            {
              row_number: 1,
              action: 'update',
              existing_id: existing,
              issues: [],
              data: { name: 'Cancha 1 techada', capacity: 4 },
            },
            {
              row_number: 2,
              action: 'create',
              issues: [],
              data: { name: 'Cancha 2', capacity: 2 },
            },
          ],
          {} as never,
        ),
      );
      expect(results.map((r) => r.status)).toEqual(['updated', 'created']);
      const created = results[1].id as number;
      const hashes = await as(() =>
        adapter.computeAfterHashes([existing], FIELDS, applyCtx),
      );
      const items = [
        asItem(store, existing, 'updated', before[existing], hashes[existing]),
        asItem(store, created, 'created', null),
      ];
      return { existing, created, items, loaded };
    }

    it('undo restores the updated station and deactivates the created one', async () => {
      await withTwoStores(async (h) => {
        const { existing, created, items, loaded } = await loadRows(h, h.a);
        const { adapter, as } = loaded;
        await expect(
          as(() => adapter.laterActivity(items, ctxOf(h))),
        ).resolves.toEqual([]);
        const outcomes = await as(() => adapter.revert(items, [], ctxOf(h)));
        expect(outcomes.map((o) => o.status)).toEqual(['reverted', 'reverted']);
        expect(
          await count(
            h,
            Prisma.sql`SELECT count(*) AS n FROM service_stations WHERE id = ${existing} AND name = 'Cancha 1' AND capacity = 1`,
          ),
        ).toBe(1);
        expect(
          await count(
            h,
            Prisma.sql`SELECT count(*) AS n FROM service_stations WHERE id = ${created} AND status = 'inactive'`,
          ),
        ).toBe(1);
      });
    });

    it('a created station already booked is not deactivated', async () => {
      await withTwoStores(async (h) => {
        const { created, items, loaded } = await loadRows(h, h.a);
        const { adapter, as } = loaded;
        await h.insert('service_allocations', {
          store_id: h.a.store_id,
          station_id: created,
          start_at: new Date(),
          end_at: new Date(Date.now() + 3_600_000),
        });
        await expect(
          as(() => adapter.laterActivity([items[1]], ctxOf(h))),
        ).resolves.toEqual([
          { item_id: items[1].id, reason: 'used_downstream' },
        ]);
        const [outcome] = await as(() =>
          adapter.revert([items[1]], [], ctxOf(h)),
        );
        expect(outcome).toMatchObject({
          status: 'blocked',
          reason: 'used_downstream',
        });
        expect(
          await count(
            h,
            Prisma.sql`SELECT count(*) AS n FROM service_stations WHERE id = ${created} AND status = 'active'`,
          ),
        ).toBe(1);
      });
    });

    it('two stores: items of store B are left untouched by the undo of store A', async () => {
      await withTwoStores(async (h) => {
        const { existing, created, items } = await loadRows(h, h.b);
        const a = load(h, h.a);
        // Faulty engine: B's items stamped as items of store A.
        const forged = items.map(
          (item) => ({ ...item, store_id: h.a.store_id }) as ImportRunItemV2,
        );
        await expect(
          a.as(() => a.adapter.laterActivity(forged, ctxOf(h))),
        ).resolves.toEqual(
          forged.map((item) => ({ item_id: item.id, reason: 'not_found' })),
        );
        const outcomes = await a.as(() =>
          a.adapter.revert(forged, [], ctxOf(h)),
        );
        expect(outcomes.map((o) => o.status)).toEqual([
          'not_applicable',
          'not_applicable',
        ]);
        expect(
          await count(
            h,
            Prisma.sql`SELECT count(*) AS n FROM service_stations WHERE id = ${existing} AND name = 'Cancha 1 techada'`,
          ),
        ).toBe(1);
        expect(
          await count(
            h,
            Prisma.sql`SELECT count(*) AS n FROM service_stations WHERE id = ${created} AND status = 'active'`,
          ),
        ).toBe(1);
      });
    });
  },
);
