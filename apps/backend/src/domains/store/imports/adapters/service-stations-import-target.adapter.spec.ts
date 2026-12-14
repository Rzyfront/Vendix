import type { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import {
  VALID_DEPARTURE_MODES,
  VALID_DEPOSIT_POLICIES,
  VALID_DURATION_MODES,
  VALID_PREPAY_MODES,
  VALID_STATION_TYPES,
  type ServicesBulkImportHandler,
} from '../../bulk-import/handlers/services-bulk-import.handler';
import { ImportTargetRegistry } from '../registry/import-target-registry';
import type {
  BulkImportDryRunContext,
  BulkImportSessionRecord,
} from '../../bulk-import/bulk-import.types';
import type { ImportStagingRow } from '../contracts/imports-contract';
import type { ImportRunItemF0 as ImportRunItem } from '../contracts/imports-f0-legacy.types';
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
 * El writer compartido (ServicesBulkImportHandler) y Prisma son falsos.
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

  it('registers on the registry as a v0 adapter with the station permission', () => {
    const { stations } = setup();
    const registry = new ImportTargetRegistry();
    registry.registerF0(stations);
    expect(registry.require('service_stations')).toBe(stations);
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
