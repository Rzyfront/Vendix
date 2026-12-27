import { headerKey } from '@common/ai-ingest/sheets/column-mapper';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import type {
  BulkImportApplyOptions,
  BulkImportDryRunContext,
  BulkImportHandlerDryRunOutput,
  BulkImportSessionRecord,
  BulkPreparedRow,
} from '../../bulk-import/bulk-import.types';
import {
  ServicesBulkImportHandler,
  VALID_DEPARTURE_MODES,
  type ServicesApplyRowResult,
} from '../../bulk-import/handlers/services-bulk-import.handler';
import type {
  ApplyRowEffect,
  RevertCtx,
} from '../contracts/import-target-handler.types';
import {
  IMPORT_TARGET_MOVEMENTS,
  type FieldSpec,
  type ImportRowIssue,
  type ImportRunItem as ImportRunItemV2,
  type ImportStagingRow,
  type LaterActivity,
  type MovementKind,
} from '../contracts/imports-contract';
import { BulkColumnMapperService } from '../../bulk-import/services/bulk-column-mapper.service';
import {
  BulkImportTargetAdapter,
  type BulkImportUndoItem,
  type BulkImportUndoOutcome,
  type BulkImportTargetAdapterConfig,
} from './bulk-import-target.adapter';
import {
  collateralEffect,
  contextStoreId,
  declareReferences,
  fieldsFromProfile,
  loadCollateralRefs,
  isEmptyValue,
  rowError,
  toNumberOrNull,
} from './import-adapter.helpers';
import { importScopedSql, tenantSql } from '../common/import-tenant-sql';
import type { RevertItemReference } from '../revert/posterior-activity.probe';

/** Movements of the service-plans target (§3.1, `IMPORT_TARGET_MOVEMENTS`). */
export const SERVICES_IMPORT_MOVEMENTS: readonly MovementKind[] =
  IMPORT_TARGET_MOVEMENTS.services;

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
    { model: 'invoice_items', foreignKey: 'product_id', label: 'facturas' },
    {
      model: 'quotation_items',
      foreignKey: 'product_id',
      label: 'cotizaciones',
    },
    { model: 'cart_items', foreignKey: 'product_id', label: 'carritos' },
  ],
};

/**
 * `ref_table` of the `relation_link` effect with the departure a row created
 * (created or updated plan). The runner persists it in `import_run_effects`
 * with the item (§4.6, ids only); when two rows of the run land on the same
 * plan item, both departures stay attached to it.
 */
export const DEPARTURE_EFFECT_TABLE = 'service_plan_departures';

/** Row result of the target: the writer's, plus the effect of its departure. */
export interface ServicesImportApplyRowResult extends ServicesApplyRowResult {
  effects?: ApplyRowEffect[];
}

/** Delegates of the departure undo; `tx` has no store scope. */
interface DepartureClient {
  service_plan_departures: {
    findMany(
      args: Record<string, unknown>,
    ): Promise<{ id: number; seats_sold: number }[]>;
    deleteMany(args: Record<string, unknown>): Promise<{ count: number }>;
  };
  bookings: {
    findMany(args: Record<string, unknown>): Promise<{ id: number }[]>;
  };
}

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
 *   plan columns are restored from `before`. The departures the row created
 *   (created or updated plan; `relation_link` effects of the item, from the
 *   writer's `collateral`) are deleted with it, unless one already has
 *   bookings or sold seats: then the whole item is `used_downstream` and
 *   nothing is touched (D2). They have no history of their own (§9.1 regla 3).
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

  /**
   * Plan branch of the writer, plus the departure each row created as a
   * `relation_link` effect (contract `ApplyRowResult.effects`, §3.5): the
   * runner persists it in `import_run_effects`, apart from the column
   * snapshot (`before`) of an updated plan.
   */
  override async applyPage(
    session: BulkImportSessionRecord,
    rows: BulkPreparedRow[],
    options: BulkImportApplyOptions,
  ): Promise<ServicesImportApplyRowResult[]> {
    const results = (await super.applyPage(
      asPlanSession(session),
      rows,
      options,
    )) as ServicesApplyRowResult[];
    return results.map((result) => {
      const departureId = result.collateral?.departure_id;
      if (
        departureId === undefined ||
        (result.status !== 'created' && result.status !== 'updated')
      ) {
        return result;
      }
      return {
        ...result,
        effects: [collateralEffect(DEPARTURE_EFFECT_TABLE, departureId)],
      };
    });
  }

  /** Departure date of the row as the writer reads it (`AAAA-MM-DD`), or `null`. */
  departureDate(data: Record<string, unknown>): string | null {
    return isEmptyValue(data.departure_date) ? null : this.mapper.parseIsoDate(data.departure_date);
  }

  // ─── Undo (§9.2, §9.3) ────────────────────────────────────────────────────

  /** §9.5: a service uses the stations it is attended at. */
  revertReferences(
    items: ImportRunItemV2[],
    ctx: Pick<RevertCtx, 'tx'>,
  ): Promise<RevertItemReference[]> {
    return declareReferences(
      items,
      this.key,
      ['service_stations'],
      ctx,
      (ids, store) => importScopedSql`
        SELECT s."product_id" AS id, 'service_stations' AS entity, s."station_id" AS entity_id
        FROM "service_station_services" s
        WHERE s."product_id" = ANY(${ids}::int[]) AND ${tenantSql(store, 's')}`,
    );
  }

  /**
   * Base probe (the plan), plus the departures the row created: a booking or
   * a sold seat on one marks the item `used_downstream`. Never writes, never
   * throws.
   */
  override async laterActivity(
    items: ImportRunItemV2[],
    ctx: RevertCtx,
  ): Promise<LaterActivity[]> {
    const found = await super.laterActivity(items, ctx);
    try {
      const storeId = contextStoreId();
      if (storeId === null) return found;
      const flagged = new Set(found.map((f) => f.item_id));
      const client = ctx.tx as unknown as DepartureClient;
      const probed = items.filter(
        (item) =>
          !flagged.has(item.id) &&
          item.revert_status !== 'reverted' &&
          item.entity === this.key &&
          (item.action === 'created' || item.action === 'updated') &&
          item.store_id === storeId &&
          item.entity_id !== null,
      );
      const byRun = new Map<number, ImportRunItemV2[]>();
      for (const item of probed) {
        byRun.set(item.run_id, [...(byRun.get(item.run_id) ?? []), item]);
      }
      for (const [runId, runItems] of byRun) {
        const refs = await loadCollateralRefs(client, {
          run_id: runId,
          store_id: storeId,
          entity: this.key,
          ref_tables: [DEPARTURE_EFFECT_TABLE],
          item_ids: runItems.map((item) => item.id),
        });
        for (const item of runItems) {
          const use = await this.findDeparturesUse(
            client,
            refs.filter((ref) => ref.item_id === item.id).map((r) => r.ref_id),
            item.entity_id as number,
            storeId,
          );
          if (use) {
            found.push({
              item_id: item.id,
              reason: 'used_downstream',
              ref: use,
            });
          }
        }
      }
    } catch (error) {
      this.logger.warn(
        `laterActivity(services departures, ${items.length} items) could not probe: ${(error as Error)?.message ?? String(error)}`,
      );
    }
    return found;
  }

  /** Base archive, with the departure the row created (checked first). */
  protected override async revertCreated(
    item: BulkImportUndoItem,
    tx: Record<string, unknown>,
  ): Promise<BulkImportUndoOutcome> {
    return this.withDeparture(item, tx, () => super.revertCreated(item, tx));
  }

  /** Base column restore, with the departure the row created (checked first). */
  protected override async revertUpdated(
    item: BulkImportUndoItem,
    tx: Record<string, unknown>,
  ): Promise<BulkImportUndoOutcome> {
    return this.withDeparture(item, tx, () => super.revertUpdated(item, tx));
  }

  /**
   * All or nothing per item: a used departure blocks before anything is
   * written; otherwise the plan is undone first and, only when that reverted,
   * its departures are deleted (store, plan and zero sold seats explicit).
   * A plan that is not undone (changed after the import, already used) keeps
   * them: a blocked item touches nothing (§9.3).
   */
  private async withDeparture(
    item: BulkImportUndoItem,
    tx: Record<string, unknown>,
    revertPlan: () => Promise<BulkImportUndoOutcome>,
  ): Promise<BulkImportUndoOutcome> {
    if (item.id === undefined) return revertPlan();
    const client = tx as unknown as DepartureClient;
    const storeId = item.store_id;
    const departureIds = (
      await loadCollateralRefs(client, {
        run_id: item.run_id,
        store_id: storeId,
        entity: this.key,
        ref_tables: [DEPARTURE_EFFECT_TABLE],
        item_ids: [item.id],
      })
    ).map((ref) => ref.ref_id);
    if (departureIds.length === 0) return revertPlan();
    const use = await this.findDeparturesUse(
      client,
      departureIds,
      item.entity_id,
      storeId,
    );
    if (use) {
      return {
        status: 'blocked',
        reason: 'used_downstream',
        message:
          'La salida que creó la importación ya tiene reservas; no se deshace.',
      };
    }
    const outcome = await revertPlan();
    if (outcome.status !== 'reverted') return outcome;
    await client.service_plan_departures.deleteMany({
      where: {
        id: { in: departureIds },
        store_id: storeId,
        product_id: item.entity_id,
        seats_sold: 0,
      },
    });
    return outcome;
  }

  /**
   * First use among the store's departures `departureIds` of plan
   * `productId`: a booking on one, or sold seats (`ref` to the departure).
   * `null` when unused or gone.
   */
  private async findDeparturesUse(
    client: DepartureClient,
    departureIds: readonly number[],
    productId: number,
    storeId: number,
  ): Promise<{ ref_table: string; ref_id: number } | null> {
    if (departureIds.length === 0) return null;
    const departures = await client.service_plan_departures.findMany({
      where: {
        id: { in: [...departureIds] },
        store_id: storeId,
        product_id: productId,
      },
      select: { id: true, seats_sold: true },
    });
    if (departures.length === 0) return null;
    const [booking] = await client.bookings.findMany({
      where: {
        departure_id: { in: departures.map((d) => Number(d.id)) },
        store_id: storeId,
      },
      select: { id: true },
      take: 1,
    });
    if (booking) return { ref_table: 'bookings', ref_id: Number(booking.id) };
    const sold = departures.find((d) => d.seats_sold > 0);
    if (sold) {
      return { ref_table: 'service_plan_departures', ref_id: Number(sold.id) };
    }
    return null;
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
