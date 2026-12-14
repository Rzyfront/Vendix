import type { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import type { ServicesBulkImportHandler } from '../../bulk-import/handlers/services-bulk-import.handler';
import type {
  BulkImportDryRunContext,
  BulkImportSessionRecord,
} from '../../bulk-import/bulk-import.types';
import type { ImportStagingRow } from '../contracts/imports-contract';
import type { ImportRunItemF0 as ImportRunItem } from '../contracts/imports-f0-legacy.types';
import { BulkColumnMapperService } from '../../bulk-import/services/bulk-column-mapper.service';
import {
  SERVICES_IMPORT_TARGET_CONFIG,
  ServicesImportTargetAdapter,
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
 * El writer (ServicesBulkImportHandler) y Prisma son falsos.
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

describe('ServicesImportTargetAdapter (service plans)', () => {
  it('describes the target: plan fields, keys and the products permission', () => {
    const { plans } = setup();
    expect(plans.key).toBe('services');
    expect(plans.requiredPermission).toBe('store:products:create');
    expect(plans.defaultApplyEndpoint).toBe('store/bulk-import/services/apply');
    expect(plans.movements).toEqual(['create', 'update', 'upsert']);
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
      { table_id: '1', movement: 'upsert' },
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
});
