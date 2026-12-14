import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import type { BulkUploadType } from '../../bulk-uploads/bulk-upload-log.types';
import {
  BULK_IMPORT_APPLY_PERMISSIONS,
  type BulkImportApplyOptions,
  type BulkImportDryRunContext,
  type BulkImportHandlerDryRunOutput,
  type BulkImportSessionRecord,
  type BulkPreparedRow,
} from '../../bulk-import/bulk-import.types';
import {
  ServicesBulkImportHandler,
  type ServicesApplyRowResult,
  VALID_DEPOSIT_POLICIES,
  VALID_DURATION_MODES,
  VALID_PREPAY_MODES,
  VALID_STATION_TYPES,
} from '../../bulk-import/handlers/services-bulk-import.handler';
import {
  IMPORT_TARGET_MOVEMENTS,
  type FieldSpec,
  type ImportRowIssue,
  type ImportStagingRow,
  type MovementKind,
} from '../contracts/imports-contract';
import {
  BulkImportTargetAdapter,
  type BulkImportTargetAdapterConfig,
} from './bulk-import-target.adapter';
import {
  fieldsFromProfile,
  isEmptyValue,
  normalizeCode,
  rowError,
  toNumberOrNull,
} from './import-adapter.helpers';

/** Apply route of stations (`bulk-import.controller.ts` `service-stations/apply`). */
export const SERVICE_STATIONS_APPLY_ENDPOINT =
  'store/bulk-import/service-stations/apply';

/** Permission of that route: stations are reservations config, not products. */
export const SERVICE_STATIONS_REQUIRED_PERMISSION =
  BULK_IMPORT_APPLY_PERMISSIONS[SERVICE_STATIONS_APPLY_ENDPOINT];

/** Movements of the service-stations target (§3.1, `IMPORT_TARGET_MOVEMENTS`). */
export const SERVICE_STATIONS_IMPORT_MOVEMENTS: readonly MovementKind[] =
  IMPORT_TARGET_MOVEMENTS.service_stations;

/**
 * Station fields of the services writer (`BULK_ENTITY_PROFILES.services`).
 * Codes are typed as strings: the writer accepts Spanish words and accents
 * («Salón belleza») and normalizes them, so `validateRowData` checks the
 * normalized value against the writer's own sets.
 */
export const SERVICE_STATIONS_IMPORT_FIELDS: readonly FieldSpec[] =
  fieldsFromProfile('services', [
    {
      key: 'name',
      label: 'Nombre',
      type: 'string',
      required: true,
      max_length: 120,
      examples: ['Cancha 1'],
    },
    {
      key: 'station_type',
      label: 'Tipo de estación',
      type: 'string',
      examples: ['cancha', 'peluqueria'],
      description: `Uno de: ${[...VALID_STATION_TYPES].join(', ')}. Vacío: general.`,
    },
    {
      key: 'intake_template_name',
      label: 'Plantilla de recepción',
      type: 'reference',
      description:
        'Nombre de la plantilla de recepción. Si la tienda tiene una sola, se usa esa.',
    },
    {
      key: 'intake_template_id',
      label: 'ID de plantilla de recepción',
      type: 'integer',
    },
    {
      key: 'status',
      label: 'Estado',
      type: 'string',
      examples: ['activo', 'inactivo'],
    },
    { key: 'track_time', label: 'Controla tiempo', type: 'boolean' },
    { key: 'target_minutes', label: 'Minutos objetivo', type: 'integer' },
    {
      key: 'rental_block_minutes',
      label: 'Minutos del bloque de alquiler',
      type: 'integer',
    },
    {
      key: 'rental_block_price',
      label: 'Precio del bloque de alquiler',
      type: 'money',
    },
    {
      key: 'deposit_policy',
      label: 'Política de anticipo',
      type: 'string',
      examples: ['none', 'optional', 'required'],
    },
    { key: 'deposit_amount', label: 'Monto del anticipo', type: 'money' },
    {
      key: 'booking_prepay_mode',
      label: 'Cobro para reservar',
      type: 'string',
      examples: ['none', 'full', 'partial'],
    },
    {
      key: 'booking_duration_mode',
      label: 'Duración de la reserva',
      type: 'string',
      examples: ['fixed', 'free'],
    },
  ]);

/**
 * `service_stations` columns the writer sets on an update
 * (`ServiceStationsService.update` with the row's DTO). `capacity` is always
 * sent (1) by the writer.
 */
const SERVICE_STATIONS_TRACKED_COLUMNS: readonly string[] = [
  'name',
  'station_type',
  'capacity',
  'intake_template_id',
  'status',
  'track_time',
  'target_minutes',
  'rental_block_minutes',
  'rental_block_price',
  'deposit_policy',
  'deposit_amount',
  'booking_prepay_mode',
  'booking_duration_mode',
];

export const SERVICE_STATIONS_IMPORT_TARGET_CONFIG: BulkImportTargetAdapterConfig =
  {
    key: 'service_stations',
    // Stations have no writer of their own: the services writer's station branch.
    writerEntity: 'services',
    movements: SERVICE_STATIONS_IMPORT_MOVEMENTS,
    fields: SERVICE_STATIONS_IMPORT_FIELDS,
    // Intake templates are not an import lookup entity (IMPORT_LOOKUP_ENTITIES);
    // the writer resolves them by id or name and fails the row when missing.
    relations: [],
    dependsOn: [],
    // The writer matches stations by name, any status (unique per store).
    matchKeys: [['name']],
    matchColumns: { name: 'name' },
    model: 'service_stations',
    columns: SERVICE_STATIONS_TRACKED_COLUMNS,
    // Native soft path: `ServiceStationsService.deactivate`.
    archive: () => ({ status: 'inactive' }),
    // §9.2: a station already booked or attended is never deactivated by undo.
    dependents: [
      {
        model: 'service_allocations',
        foreignKey: 'station_id',
        label: 'reservas',
      },
      {
        model: 'service_sessions',
        foreignKey: 'station_id',
        label: 'atenciones',
      },
      {
        model: 'booking_series',
        foreignKey: 'station_id',
        label: 'reservas recurrentes',
      },
      // A reschedule request asking for the station, and a provider whose
      // default station it is, would point at an inactive station.
      {
        model: 'booking_reschedule_requests',
        foreignKey: 'requested_station_id',
        label: 'solicitudes de reprogramación',
      },
      {
        model: 'service_providers',
        foreignKey: 'default_station_id',
        label: 'profesionales',
      },
    ],
  };

/** Forces the station branch of the shared services writer. */
function asStationSession(
  session: BulkImportSessionRecord,
): BulkImportSessionRecord {
  return {
    ...session,
    upload_type: 'service_stations',
    apply_endpoint: SERVICE_STATIONS_APPLY_ENDPOINT,
    handler_meta: { ...session.handler_meta, service_kind: 'station' },
  };
}

/**
 * Service-stations target of the universal importer (T0.4 · S4, S7): the
 * apply of `store/bulk-import/service-stations/apply`, i.e. the station
 * branch of `ServicesBulkImportHandler`, untouched.
 *
 * - Always drives the writer as `service_kind: 'station'`, with the station
 *   route and its permission (`store:reservations:update`), never the plans'
 *   `store:products:create`.
 * - Existing stations by name.
 * - Undo: created → deactivated (`status: 'inactive'`, the native soft path)
 *   unless booked or attended; updated → the station columns are restored
 *   from `before`.
 */
export class ServiceStationsImportTargetAdapter extends BulkImportTargetAdapter {
  override readonly defaultUploadType: BulkUploadType = 'service_stations';
  override readonly defaultApplyEndpoint: string =
    SERVICE_STATIONS_APPLY_ENDPOINT;
  override readonly requiredPermission: string =
    SERVICE_STATIONS_REQUIRED_PERMISSION;

  constructor(handler: ServicesBulkImportHandler, prisma: StorePrismaService) {
    super(handler, prisma, SERVICE_STATIONS_IMPORT_TARGET_CONFIG);
  }

  override dryRun(
    ctx: BulkImportDryRunContext,
  ): Promise<BulkImportHandlerDryRunOutput> {
    return super.dryRun({
      ...ctx,
      input: { ...ctx.input, service_kind: 'station' },
    });
  }

  override applyPage(
    session: BulkImportSessionRecord,
    rows: BulkPreparedRow[],
    options: BulkImportApplyOptions,
  ): Promise<ServicesApplyRowResult[]> {
    // Stations never create departures: no `collateral`, no effects.
    return super.applyPage(asStationSession(session), rows, options);
  }

  /** Same row rules as the writer's station dry-run (intake template aside). */
  protected override validateRowData(row: ImportStagingRow): ImportRowIssue[] {
    const issues: ImportRowIssue[] = [];
    const data = row.data;

    if (
      !isEmptyValue(data.station_type) &&
      !VALID_STATION_TYPES.has(normalizeCode(data.station_type))
    ) {
      issues.push(
        rowError(
          'station_type',
          'invalid_station_type',
          `Tipo de estación inválido «${String(data.station_type)}». Permitidos: ${[...VALID_STATION_TYPES].join(', ')}.`,
        ),
      );
    }
    if (
      isEmptyValue(data.rental_block_minutes) !==
      isEmptyValue(data.rental_block_price)
    ) {
      issues.push(
        rowError(
          'rental_block_minutes',
          'rental_block_pair_required',
          'Los minutos y el precio del bloque de alquiler van juntos o ambos vacíos.',
        ),
      );
    }
    const deposit = isEmptyValue(data.deposit_policy)
      ? null
      : normalizeCode(data.deposit_policy);
    if (deposit !== null && !VALID_DEPOSIT_POLICIES.has(deposit)) {
      issues.push(
        rowError(
          'deposit_policy',
          'invalid_deposit_policy',
          'Política de anticipo inválida (none, optional o required).',
        ),
      );
    }
    const amount = toNumberOrNull(data.deposit_amount);
    if (
      deposit !== null &&
      deposit !== 'none' &&
      (amount === null || amount <= 0)
    ) {
      issues.push(
        rowError(
          'deposit_amount',
          'deposit_amount_required',
          'Con anticipo, indica un monto mayor que 0.',
        ),
      );
    }
    if (
      !isEmptyValue(data.booking_prepay_mode) &&
      !VALID_PREPAY_MODES.has(normalizeCode(data.booking_prepay_mode))
    ) {
      issues.push(
        rowError(
          'booking_prepay_mode',
          'invalid_prepay_mode',
          'Cobro para reservar inválido (none, full o partial).',
        ),
      );
    }
    if (
      !isEmptyValue(data.booking_duration_mode) &&
      !VALID_DURATION_MODES.has(normalizeCode(data.booking_duration_mode))
    ) {
      issues.push(
        rowError(
          'booking_duration_mode',
          'invalid_duration_mode',
          'Duración de la reserva inválida (fixed o free).',
        ),
      );
    }
    return issues;
  }
}
