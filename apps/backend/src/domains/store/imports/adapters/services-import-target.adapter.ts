import { headerKey } from '@common/ai-ingest/sheets/column-mapper';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import type {
  BulkImportApplyOptions,
  BulkImportApplyRowResult,
  BulkImportDryRunContext,
  BulkImportHandlerDryRunOutput,
  BulkImportSessionRecord,
  BulkPreparedRow,
} from '../../bulk-import/bulk-import.types';
import {
  ServicesBulkImportHandler,
  VALID_DEPARTURE_MODES,
} from '../../bulk-import/handlers/services-bulk-import.handler';
import type {
  FieldSpec,
  ImportRowIssue,
  ImportStagingRow,
  MovementKind,
} from '../contracts/imports-contract';
import { BulkColumnMapperService } from '../../bulk-import/services/bulk-column-mapper.service';
import {
  BulkImportTargetAdapter,
  type BulkImportTargetAdapterConfig,
} from './bulk-import-target.adapter';
import {
  fieldsFromProfile,
  isEmptyValue,
  rowError,
  toNumberOrNull,
} from './import-adapter.helpers';

/** Movements of the service-plans target (§3.1). */
export const SERVICES_IMPORT_MOVEMENTS: readonly MovementKind[] = [
  'create',
  'update',
  'upsert',
];

/**
 * Service plans (`products` with `product_type='service'`) on the services
 * writer. Keys are the writer's canonical keys (`BULK_ENTITY_PROFILES.services`).
 * `record_kind` is absent on purpose: the target already says it is a plan.
 */
export const SERVICES_IMPORT_FIELDS: readonly FieldSpec[] = fieldsFromProfile(
  'services',
  [
    {
      key: 'name',
      label: 'Nombre',
      type: 'string',
      required: true,
      max_length: 255,
      examples: ['Tour Cocora full day'],
    },
    {
      key: 'sku',
      label: 'SKU',
      type: 'string',
      max_length: 100,
      examples: ['TOUR-001'],
    },
    {
      key: 'base_price',
      label: 'Precio',
      type: 'money',
      required: true,
      examples: ['180000'],
    },
    { key: 'description', label: 'Descripción', type: 'text' },
    {
      key: 'plan_duration_days',
      label: 'Duración en días',
      type: 'integer',
      examples: ['1'],
    },
    {
      key: 'plan_duration_nights',
      label: 'Duración en noches',
      type: 'integer',
      examples: ['0'],
    },
    {
      key: 'plan_departure_mode',
      label: 'Modo de salida',
      type: 'string',
      examples: ['fija', 'bajo demanda', 'ambas'],
      description: 'Fija, bajo demanda o ambas.',
    },
    { key: 'plan_min_pax', label: 'Mínimo de personas', type: 'integer' },
    { key: 'plan_max_pax', label: 'Máximo de personas', type: 'integer' },
    { key: 'plan_includes', label: 'Incluye', type: 'text' },
    { key: 'plan_excludes', label: 'No incluye', type: 'text' },
    { key: 'plan_recommendations', label: 'Recomendaciones', type: 'text' },
    {
      key: 'departure_date',
      label: 'Fecha de salida',
      type: 'date',
      description: 'Crea una salida programada del plan.',
    },
    { key: 'departure_capacity', label: 'Cupos de la salida', type: 'integer' },
  ],
);

/**
 * `products` columns the services writer may change on an update
 * (`ProductsService.update` with the row's DTO). `state` lets the undo of a
 * creation be checked like any other column.
 */
const SERVICES_TRACKED_COLUMNS: readonly string[] = [
  'name',
  'sku',
  'base_price',
  'description',
  'plan_duration_days',
  'plan_duration_nights',
  'plan_departure_mode',
  'plan_min_pax',
  'plan_max_pax',
  'plan_includes',
  'plan_excludes',
  'plan_recommendations',
  'state',
];

export const SERVICES_IMPORT_TARGET_CONFIG: BulkImportTargetAdapterConfig = {
  key: 'services',
  movements: SERVICES_IMPORT_MOVEMENTS,
  fields: SERVICES_IMPORT_FIELDS,
  relations: [],
  dependsOn: [],
  // Same order as the writer: SKU first, then name.
  matchKeys: [['sku'], ['name']],
  matchColumns: { sku: 'sku', name: 'name' },
  // The writer only matches non-archived services.
  matchWhere: { product_type: 'service', state: { not: 'archived' } },
  model: 'products',
  columns: SERVICES_TRACKED_COLUMNS,
  archive: () => ({ state: 'archived' }),
  // §9.2: a plan already sold, booked or scheduled is never archived. Its own
  // departures are not a use: the import created them with the plan.
  dependents: [
    { model: 'order_items', foreignKey: 'product_id', label: 'ventas' },
    {
      model: 'sales_order_items',
      foreignKey: 'product_id',
      label: 'órdenes de venta',
    },
    { model: 'bookings', foreignKey: 'product_id', label: 'reservas' },
    {
      model: 'booking_series',
      foreignKey: 'product_id',
      label: 'reservas recurrentes',
    },
  ],
};

/**
 * Departure mode as the writer reads it (`ServicesBulkImportHandler.dryRunPlans`):
 * Spanish or English words → `fixed` | `on_demand` | `both`. Keep in sync.
 */
export function normalizeDepartureMode(value: unknown): string | null {
  if (isEmptyValue(value)) return null;
  const raw = headerKey(String(value));
  if (raw === 'fija' || raw === 'fixed') return 'fixed';
  if (raw.includes('demanda') || raw === 'on_demand') return 'on_demand';
  if (raw === 'ambas' || raw === 'both') return 'both';
  return raw;
}

const todayIso = (): string => new Date().toISOString().slice(0, 10);

/** Forces the plan branch of the shared services writer. */
function asPlanSession(
  session: BulkImportSessionRecord,
): BulkImportSessionRecord {
  return {
    ...session,
    handler_meta: { ...session.handler_meta, service_kind: 'plan' },
  };
}

/**
 * Service-plans target of the universal importer (T0.4 · S4, S7): wraps
 * `ServicesBulkImportHandler` (plan branch, `store/bulk-import/services/apply`)
 * without touching it.
 *
 * - The shared writer also loads stations; this target always drives it as
 *   `service_kind: 'plan'` (stations are `service_stations`).
 * - Existing plans by SKU or name among non-archived services.
 * - Undo: created → archived unless sold, booked or scheduled; updated → the
 *   plan columns are restored from `before`. A departure created by the row is
 *   not undone here (it belongs to the plan and has no record of its own in
 *   `import_run_items`).
 */
export class ServicesImportTargetAdapter extends BulkImportTargetAdapter {
  constructor(
    handler: ServicesBulkImportHandler,
    prisma: StorePrismaService,
    private readonly mapper: BulkColumnMapperService,
  ) {
    super(handler, prisma, SERVICES_IMPORT_TARGET_CONFIG);
  }

  override dryRun(
    ctx: BulkImportDryRunContext,
  ): Promise<BulkImportHandlerDryRunOutput> {
    return super.dryRun({
      ...ctx,
      input: { ...ctx.input, service_kind: 'plan' },
    });
  }

  override applyPage(
    session: BulkImportSessionRecord,
    rows: BulkPreparedRow[],
    options: BulkImportApplyOptions,
  ): Promise<BulkImportApplyRowResult[]> {
    return super.applyPage(asPlanSession(session), rows, options);
  }

  /** Same row rules as the writer's plan dry-run. */
  protected override validateRowData(row: ImportStagingRow): ImportRowIssue[] {
    const issues: ImportRowIssue[] = [];
    const data = row.data;

    const price = toNumberOrNull(data.base_price);
    if (price !== null && price < 0) {
      issues.push(
        rowError(
          'base_price',
          'invalid_price',
          'El precio del servicio debe ser mayor o igual a 0.',
        ),
      );
    }
    const days = toNumberOrNull(data.plan_duration_days);
    if (days !== null && days < 1) {
      issues.push(
        rowError(
          'plan_duration_days',
          'invalid_duration_days',
          'La duración en días debe ser al menos 1.',
        ),
      );
    }
    const mode = normalizeDepartureMode(data.plan_departure_mode);
    if (mode !== null && !VALID_DEPARTURE_MODES.has(mode)) {
      issues.push(
        rowError(
          'plan_departure_mode',
          'invalid_departure_mode',
          `Modo de salida inválido «${String(data.plan_departure_mode)}». Usa fija, bajo demanda o ambas.`,
        ),
      );
    }
    const minPax = toNumberOrNull(data.plan_min_pax);
    const maxPax = toNumberOrNull(data.plan_max_pax);
    if (minPax !== null && maxPax !== null && minPax > maxPax) {
      issues.push(
        rowError(
          'plan_min_pax',
          'min_pax_over_max',
          'El mínimo de personas no puede superar el máximo.',
        ),
      );
    }
    if (!isEmptyValue(data.departure_date)) {
      // Same parser and cut as the writer: ISO, dd/mm/aaaa or Excel serial.
      // Text that is no date at all already fails the base type check
      // (`invalid_type`); this only adds what the writer rejects on top.
      const iso = this.mapper.parseIsoDate(data.departure_date);
      if (!iso && Number.isFinite(Date.parse(String(data.departure_date)))) {
        issues.push(
          rowError(
            'departure_date',
            'invalid_departure_date',
            `Fecha de salida inválida «${String(data.departure_date)}». Usa AAAA-MM-DD o DD/MM/AAAA.`,
          ),
        );
      } else if (iso && iso < todayIso()) {
        issues.push(
          rowError(
            'departure_date',
            'departure_in_past',
            'La fecha de salida no puede estar en el pasado.',
          ),
        );
      }
      const capacity = toNumberOrNull(data.departure_capacity);
      if (capacity !== null && (capacity < 1 || capacity > 9999)) {
        issues.push(
          rowError(
            'departure_capacity',
            'invalid_departure_capacity',
            'El cupo de la salida debe estar entre 1 y 9999.',
          ),
        );
      }
    }
    return issues;
  }
}
