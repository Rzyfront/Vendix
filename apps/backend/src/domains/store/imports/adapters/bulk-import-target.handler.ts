import { ForbiddenException, Logger } from '@nestjs/common';
import { RequestContextService } from '@common/context/request-context.service';
import { VendixHttpException } from '@common/errors/vendix-http.exception';
import type {
  BulkImportApplyOptions,
  BulkImportApplyRowResult,
  BulkImportDryRunContext,
  BulkImportMode,
  BulkImportSessionRecord,
  BulkPreparedRow,
} from '../../bulk-import/bulk-import.types';
import type {
  ImportApplyPageCtx,
  ImportApplyRowEffect,
  ImportApplyRowResult,
} from '../apply/import-apply.types';
import { importScopedQueryRaw, importScopedSql, tenantSql } from '../common/import-tenant-sql';
import type {
  ApplyCtx,
  ApplyRowEffect,
  ImportTargetHandler,
  ImportValidateScope,
  RevertCtx,
  RowGroup,
} from '../contracts/import-target-handler.types';
import {
  IMPORT_TARGET_PERMISSIONS,
  type FieldSpec,
  type ImportRowIssue,
  type ImportRowValidation,
  type ImportRunEffect,
  type ImportRunItem,
  type ImportStagingRow,
  type ImportTargetKey,
  type LaterActivity,
  type MovementKind,
  type RelationSpec,
  type RevertOutcome,
} from '../contracts/imports-contract';
import {
  createdInWindow,
  pageAttempts,
  type AdoptedRows,
  type ImportAdoptionHook,
  type ImportOriginals,
  type InterruptedEntity,
  type InterruptedRows,
} from '../match/import-interrupted';
import type { ExistingRawClient } from '../match/import-existing.reader';
import type { ImportMatchRow } from '../match/import-existing.types';
import type { RevertItemReference } from '../revert/posterior-activity.probe';
import type { BulkImportTargetAdapter } from './bulk-import-target.adapter';
import { collateralEffect, keyValue, loadCollateralRefs, toNumberOrNull } from './import-adapter.helpers';
import {
  DISH_VISIBILITY,
  MENU_ITEM_EFFECT_TABLES,
  VISIBILITY_FLAGS,
  type DishVisibility,
  type MenuItemsImportTargetAdapter,
} from './menu-items-import-target.adapter';
import type { RecipesImportTargetAdapter } from './recipes-import-target.adapter';
import type { ServiceStationsImportTargetAdapter } from './service-stations-import-target.adapter';
import {
  DEPARTURE_EFFECT_TABLE,
  type ServicesImportTargetAdapter,
} from './services-import-target.adapter';

/** The record of the row changed in the store between «Revisar» and the load. */
export const BULK_CHANGED_SINCE_PREVIEW_CODE = 'changed_since_preview';

/** The page ran out of time before the writer reached this row. */
export const BULK_PAGE_TIME_CODE = 'page_time_exhausted';

/**
 * Time the writers may use of the page transaction (15 s,
 * `IMPORT_LIMITS.tx.applyPage`): past the window the runner would lose the
 * items of what the writer already committed.
 */
const WRITER_BUDGET_MS = 8_000;

const GENERIC_FAILURE = 'No se pudo cargar esta fila. Inténtalo de nuevo.';

/** Texts of the legacy writers that speak of their own parameters or permission keys. */
const PERSON_MESSAGES: Readonly<Record<string, { code: string; message: string }>> = {
  SERVICE_ALREADY_EXISTS: { code: 'exists_in_store', message: 'Ya existe un servicio con este SKU o este nombre en la tienda.' },
  STATION_ALREADY_EXISTS: { code: 'exists_in_store', message: 'Ya existe una estación con este nombre en la tienda.' },
  RECIPE_DUP_PRODUCT: { code: 'exists_in_store', message: 'Este producto ya tiene receta en la tienda.' },
  MENU_SECTION_ITEM_DUP: { code: 'exists_in_store', message: 'Este plato ya está en esa sección del menú.' },
  RECIPE_VARIANT_REQUIRED: { code: 'RECIPE_VARIANT_REQUIRED', message: 'El producto final tiene variantes: indica el SKU de la variante.' },
  RECIPE_VARIANT_MISMATCH: { code: 'RECIPE_VARIANT_MISMATCH', message: 'La variante no es de este producto final.' },
  MENU_CREATE_PERMISSION_REQUIRED: { code: 'MENU_CREATE_PERMISSION_REQUIRED', message: 'Este menú no existe y tu rol no puede crear menús.' },
  PRODUCT_CREATE_PERMISSION_REQUIRED: { code: 'PRODUCT_CREATE_PERMISSION_REQUIRED', message: 'Este plato no existe y tu rol no puede crear productos.' },
};

/** Rows of the file that make one record: one, or the lines of a recipe. */
type RecordRows = readonly ImportStagingRow[];

interface ReadyUnit {
  rows: RecordRows;
  prepared: BulkPreparedRow;
}

type RowResults = Map<number, ImportApplyRowResult[]>;

type WriterRowResult = BulkImportApplyRowResult & { effects?: ApplyRowEffect[] };

const errorOf = (row: ImportStagingRow, code: string, message: string, field?: string): ImportApplyRowResult => ({
  row_id: BigInt(row.id),
  status: 'error',
  error: { code, message, ...(field ? { field } : {}) },
});

/** Staging value as the legacy mapper hands it to the writers (text). */
function cellText(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'boolean') return value ? 'Sí' : 'No';
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
}

/** What a writer says of a row it could not save; a database error is not for the person. */
function writerMessage(message: unknown): string {
  const text = Array.isArray(message) ? message.join(' ') : typeof message === 'string' ? message : '';
  return text.trim() === '' || /prisma|invocation|\n/i.test(text) ? GENERIC_FAILURE : text;
}

/**
 * v2 handler (§3.5) over a {@link BulkImportTargetAdapter}, which knows the
 * target (preview, probe and undo) and wraps the legacy writer, untouched
 * (D4). Same pattern as `PartyImportTarget`.
 *
 * - `atomicity: 'page'`, `undo: 'best_effort'`: the writers do not take
 *   `ctx.tx` and commit on their own connection. A load cut in the middle is
 *   recognised by `adoptCreated` (§13.4).
 * - Every row gets its own result: a rejected row, or a writer that throws,
 *   never fails the page. Only an error of `ctx.tx` propagates.
 * - The writer resolves the record again: when it is not the one of the
 *   preview, the row goes back to «Revisar» (D2) and nothing is written.
 */
export abstract class BulkImportTarget<A extends BulkImportTargetAdapter = BulkImportTargetAdapter>
  implements ImportTargetHandler, ImportAdoptionHook
{
  readonly key: ImportTargetKey;
  readonly movements: readonly MovementKind[];
  readonly fields: readonly FieldSpec[];
  readonly relations: readonly RelationSpec[];
  readonly dependsOn: readonly ImportTargetKey[];
  readonly matchKeys: readonly (readonly string[])[];
  readonly requiredPermission: Readonly<Partial<Record<MovementKind, readonly string[]>>>;
  readonly revertPermission: readonly string[] | null;
  readonly atomicity = 'page' as const;
  readonly undo = 'best_effort' as const;
  /** The writers save row by row, each in its own transaction. */
  readonly maxRowsPerPage: number = 25;
  /** Records per call of the writer; the time of the page is checked between calls. */
  protected readonly writerChunk: number = 10;
  protected readonly writerBudgetMs: number = WRITER_BUDGET_MS;
  protected readonly logger: Logger;

  constructor(protected readonly adapter: A) {
    this.key = adapter.key;
    this.movements = adapter.movements;
    this.fields = adapter.fields;
    this.relations = adapter.relations;
    this.dependsOn = adapter.dependsOn;
    this.matchKeys = adapter.matchKeys;
    const { load, revert } = IMPORT_TARGET_PERMISSIONS[adapter.key];
    this.requiredPermission = Object.fromEntries(adapter.movements.map((movement) => [movement, load[movement] ?? []]));
    this.revertPermission = revert;
    this.logger = new Logger(`ImportTarget:${adapter.key}`);
  }

  /** D13: only stock and accounting are high impact. */
  impact(): 'low' {
    return 'low';
  }

  validateRows(rows: ImportStagingRow[], scope: ImportValidateScope): Promise<ImportRowValidation[]> {
    return this.adapter.validateRows(rows, scope);
  }

  // ── Load ───────────────────────────────────────────────────────────────────

  async applyPage(rows: ImportStagingRow[], ctx: ApplyCtx): Promise<ImportApplyRowResult[]> {
    this.assertTenant(ctx);
    const started = Date.now();
    const results: RowResults = new Map();
    const loadable: ImportStagingRow[] = [];
    for (const row of rows) {
      if (row.action === 'skip' || row.status === 'excluded') {
        results.set(row.id, [{ row_id: BigInt(row.id), status: 'skipped' }]);
      } else if (row.action === 'error' || row.status === 'error') {
        results.set(row.id, [errorOf(row, 'invalid_row', 'La fila tiene errores; corrígela en Revisar.')]);
      } else {
        loadable.push(row);
      }
    }
    if (loadable.length > 0) await this.write(loadable, started, ctx, results);
    return rows.flatMap((row) => results.get(row.id) ?? [errorOf(row, 'no_result', 'La carga no respondió por esta fila.')]);
  }

  private async write(rows: ImportStagingRow[], started: number, ctx: ApplyCtx, results: RowResults): Promise<void> {
    const units = await this.recordsOf(rows, ctx, results);
    const prepared = await this.prepare(units, ctx, results);
    const ready = await this.beforeWriter(prepared, ctx);
    if (ready.length === 0) return;
    const since = await this.lastRecordId(ctx);
    const written = new Map<number, WriterRowResult>();
    for (let from = 0; from < ready.length; from += this.writerChunk) {
      if (from > 0 && Date.now() - started >= this.writerBudgetMs) {
        for (const { rows: left } of ready.slice(from)) {
          for (const row of left) results.set(row.id, [errorOf(row, BULK_PAGE_TIME_CODE, 'Esta fila no se alcanzó a cargar. Reintenta las filas con error.')]);
        }
        break;
      }
      const chunk = ready.slice(from, from + this.writerChunk);
      for (const result of (await this.callWriter(chunk, results, () => this.save(chunk, ctx))) ?? []) written.set(result.row, result);
    }
    for (const unit of ready) {
      const result = written.get(unit.prepared.row_number);
      if (result) await this.collect(unit, result, since, ctx, results);
    }
    await this.afterWriter(ready, ctx, results);
  }

  /** Rows of each record; the base: one per row. */
  protected recordsOf(rows: ImportStagingRow[], _ctx: ApplyCtx, _results: RowResults): Promise<RecordRows[]> {
    return Promise.resolve(rows.map((row) => [row]));
  }

  /** Last change to what the writer gets; the base changes nothing. */
  protected beforeWriter(ready: ReadyUnit[], _ctx: ApplyCtx): Promise<ReadyUnit[]> {
    return Promise.resolve(ready);
  }

  /** After the results of the page; the base adds nothing. */
  protected afterWriter(_ready: readonly ReadyUnit[], _ctx: ApplyCtx, _results: RowResults): Promise<void> {
    return Promise.resolve();
  }

  /** Options of the writer's dry run that only this target uses. */
  protected dryRunInput(): Partial<BulkImportDryRunContext['input']> {
    return {};
  }

  /** What the writer left of a record it could not finish, created after `since`; the base saves in one go. */
  protected unfinishedRecord(_unit: ReadyUnit, _since: number, _ctx: ApplyCtx): Promise<number | null> {
    return Promise.resolve(null);
  }

  /** Text of a row whose record was created but not finished. */
  protected unfinishedMessage(reason: string): string {
    return reason;
  }

  /**
   * Records prepared by the writer's own dry run (same mapping and rules as
   * the legacy path). Row numbers are positional: `row_number` of staging
   * repeats across the sources of a run. The writer answers with the number of
   * the first row of each record.
   */
  private async prepare(units: RecordRows[], ctx: ApplyCtx, results: RowResults): Promise<ReadyUnit[]> {
    const rows = units.flat();
    if (rows.length === 0) return [];
    const options = pageOptions(ctx);
    const mode: BulkImportMode = options.movement === 'create' || options.movement === 'update' ? options.movement : 'upsert';
    const granted = options.granted;
    const output = await this.callWriter(
      units.map((unit) => ({ rows: unit })),
      results,
      () =>
        this.adapter.dryRun({
          store_id: ctx.snapshot.store_id,
          organization_id: ctx.snapshot.organization_id,
          user_id: ctx.snapshot.user_id,
          permissions: Array.isArray(granted) ? [...granted] : ctx.snapshot.permissions,
          raw_rows: rows.map((row, index) => {
            const mapped = Object.fromEntries(
              Object.entries(row.data)
                .map(([field, value]) => [field, cellText(value)])
                .filter(([, value]) => value.trim() !== ''),
            ) as Record<string, string>;
            return { row_number: index + 1, raw: mapped, mapped };
          }),
          headers: [],
          mapped_columns: [],
          unmapped_with_data: [],
          missing_required: [],
          untrusted_warnings: [],
          input: {
            entity: this.adapter.entity,
            mode,
            row_offset: 0,
            row_limit: rows.length,
            uniqueness_rule: 'reject',
            orphan_variant_policy: 'ask',
            ...this.dryRunInput(),
          } as BulkImportDryRunContext['input'],
        }),
    );
    if (!output) return [];
    const byNumber = new Map(output.rows.map((row) => [row.row_number, row]));
    const ready: ReadyUnit[] = [];
    let first = 1;
    for (const unit of units) {
      const numbers = unit.map((_row, index) => first + index);
      first += unit.length;
      const prepared = byNumber.get(numbers[0]);
      // The writer sees one record where the file seems to have two, or the opposite.
      if (!prepared || numbers.slice(1).some((number) => byNumber.has(number))) {
        this.fail(unit, results, 'ambiguous_record', 'Estas filas nombran el mismo registro de formas distintas. Usa el mismo SKU o el mismo nombre en todas.');
        continue;
      }
      if (prepared.action === 'skip') {
        for (const row of unit) results.set(row.id, [{ row_id: BigInt(row.id), status: 'skipped' }]);
        continue;
      }
      if (prepared.action === 'error') {
        this.reject(unit, numbers, prepared, results);
        continue;
      }
      const same = unit.every(
        (row) =>
          (row.action === 'update') === (prepared.action === 'update') &&
          (prepared.action !== 'update' || (row.existing_id ?? null) === (prepared.existing_id ?? null)),
      );
      if (same) ready.push({ rows: unit, prepared });
      else this.fail(unit, results, BULK_CHANGED_SINCE_PREVIEW_CODE, 'Este registro cambió después de la revisión. Vuelve a Revisar esta fila.');
    }
    return ready;
  }

  private fail(rows: RecordRows, results: RowResults, code: string, message: string): void {
    for (const row of rows) results.set(row.id, [errorOf(row, code, message)]);
  }

  /** Each row says its own error; the others of its record, that one of them has it. */
  private reject(rows: RecordRows, numbers: readonly number[], prepared: BulkPreparedRow, results: RowResults): void {
    const errors = prepared.issues.filter((issue) => issue.severity === 'error');
    rows.forEach((row, index) => {
      const issue = errors.find((candidate) => candidate.row === numbers[index]);
      if (!issue) {
        results.set(row.id, [errorOf(row, 'sibling_row_error', 'No se cargó porque otra fila del mismo registro tiene un error.')]);
        return;
      }
      const { code, message } = PERSON_MESSAGES[issue.code] ?? issue;
      results.set(row.id, [errorOf(row, code, message, issue.field)]);
    });
  }

  protected save(chunk: readonly ReadyUnit[], ctx: ApplyCtx): Promise<WriterRowResult[]> {
    const session = {
      session_id: ctx.run_public_id,
      store_id: ctx.snapshot.store_id,
      organization_id: ctx.snapshot.organization_id,
      user_id: ctx.snapshot.user_id,
      entity: this.adapter.entity,
      file_name: 'importador',
      file_hash: ctx.run_public_id,
      handler_meta: {},
    } as unknown as BulkImportSessionRecord;
    const options: BulkImportApplyOptions = {
      offset: 0,
      limit: chunk.length,
      idempotency_key: ctx.run_public_id,
      skip_invalid: true,
    };
    return this.adapter.applyPage(session, chunk.map(({ prepared }) => prepared), options);
  }

  /**
   * Runs `call` on the writer's own connection. A throw becomes the error of
   * its rows: rethrowing would drop the items of what the page already wrote.
   */
  private async callWriter<T>(units: readonly { rows: RecordRows }[], results: RowResults, call: () => Promise<T>): Promise<T | null> {
    try {
      return await call();
    } catch (error) {
      const rows = units.flatMap((unit) => unit.rows);
      this.logger.warn(`writer of "${this.key}" failed for ${rows.length} rows: ${(error as Error)?.message ?? String(error)}`);
      // Only business errors carry a message meant for the person.
      this.fail(rows, results, 'writer_failed', error instanceof VendixHttpException ? error.message : GENERIC_FAILURE);
      return null;
    }
  }

  private async collect(unit: ReadyUnit, result: WriterRowResult, since: number, ctx: ApplyCtx, results: RowResults): Promise<void> {
    if ((result.status === 'created' || result.status === 'updated') && result.id) {
      const { id, status } = result;
      unit.rows.forEach((row, index) => {
        const effects = index === 0 ? result.effects : undefined;
        results.set(row.id, [{ row_id: BigInt(row.id), status, entity_id: id, ...(effects?.length ? { effects } : {}) }]);
      });
      return;
    }
    const known = result.code ? PERSON_MESSAGES[result.code] : undefined;
    const message = known?.message ?? writerMessage(result.message);
    const left = unit.prepared.action === 'create' ? await this.unfinishedRecord(unit, since, ctx) : null;
    this.fail(unit.rows, results, known?.code ?? result.code ?? 'writer_rejected', left === null ? message : this.unfinishedMessage(message));
    // The record exists: with its item, undoing the import withdraws it.
    if (left !== null) results.get(unit.rows[0].id)?.unshift({ row_id: BigInt(unit.rows[0].id), status: 'created', entity_id: left });
  }

  /** Highest id of the target's table in this store before the writer runs. */
  private async lastRecordId(ctx: ApplyCtx): Promise<number> {
    const found = await this.recordIds({}, ctx, 1);
    return found[0] ?? 0;
  }

  /** Ids of the target's records of the run's store, newest first. */
  protected abstract recordIds(where: object, ctx: ApplyCtx, take?: number): Promise<number[]>;

  // ── Interrupted pages (§13.4) ──────────────────────────────────────────────

  adoptCreated({ unmatched, createdByPage, attempts, evidence }: InterruptedRows, ctx: ApplyCtx): Promise<AdoptedRows> {
    this.assertTenant(ctx);
    return unmatched.length === 0 ? Promise.resolve(new Map()) : this.recognise(unmatched, createdByPage, ctx, { attempts, evidence });
  }

  /** The answer of every row whose record an interrupted attempt created. */
  protected abstract recognise(
    rows: readonly ImportMatchRow[],
    createdByPage: InterruptedRows['createdByPage'],
    ctx: ApplyCtx,
    page: Pick<InterruptedRows, 'attempts' | 'evidence'>,
  ): Promise<AdoptedRows>;

  // ── Capture and undo ───────────────────────────────────────────────────────

  /** Columns the undo restores, whatever staging fields the runner asks for. */
  snapshotBefore(ids: number[], _fields: string[], ctx: ApplyCtx): Promise<Record<number, object>> {
    return this.adapter.snapshotBefore(ids, [...this.adapter.trackedColumns], ctx);
  }

  captureAfter(ids: number[], _fields: string[], ctx: ApplyCtx): Promise<Record<number, object>> {
    return this.adapter.captureAfter(ids, [...this.adapter.trackedColumns], ctx);
  }

  laterActivity(items: ImportRunItem[], ctx: RevertCtx): Promise<LaterActivity[]> {
    return this.adapter.laterActivity(items, ctx);
  }

  revert(items: ImportRunItem[], effects: ImportRunEffect[], ctx: RevertCtx): Promise<RevertOutcome[]> {
    return this.adapter.revert(items, effects, ctx);
  }

  /** The writers take the tenant from the request context: it must be the run's. */
  private assertTenant(ctx: ApplyCtx): void {
    const context = RequestContextService.asyncLocalStorage.getStore();
    if (context?.store_id !== ctx.snapshot.store_id || context?.organization_id !== ctx.snapshot.organization_id) {
      throw new ForbiddenException(`Load of "${this.key}" outside the run's store context`);
    }
  }
}

function pageOptions(ctx: ApplyCtx): Pick<ImportApplyPageCtx['options'], 'movement' | 'granted'> {
  const options = (ctx as Partial<ImportApplyPageCtx>).options;
  return { movement: options?.movement ?? null, granted: options?.granted };
}

const created = (row: { id: number }, entity_id: number, effects: ImportApplyRowEffect[] = []): ImportApplyRowResult => ({
  row_id: BigInt(row.id),
  status: 'created',
  entity_id,
  ...(effects.length > 0 ? { effects } : {}),
});

const insensitive = (value: unknown) => ({ equals: String(value).trim(), mode: 'insensitive' as const });

// ─── Service plans ──────────────────────────────────────────────────────────

/** Service plans (writer `ProductsService` + `ServicePlansService.createDeparture`). */
export class ServicesImportTarget extends BulkImportTarget<ServicesImportTargetAdapter> {
  revertReferences(items: ImportRunItem[], ctx: Pick<RevertCtx, 'tx'>): Promise<RevertItemReference[]> {
    return this.adapter.revertReferences(items, ctx);
  }

  protected async recordIds(where: object, ctx: ApplyCtx, take?: number): Promise<number[]> {
    const found = await ctx.tx.products.findMany({
      where: { ...where, store_id: ctx.snapshot.store_id, product_type: 'service', state: { not: 'archived' } },
      select: { id: true },
      orderBy: { id: 'desc' },
      ...(take ? { take } : {}),
    });
    return found.map(({ id }) => id);
  }

  /** The plan goes before its departure, in another transaction. */
  protected override async unfinishedRecord({ prepared }: ReadyUnit, since: number, ctx: ApplyCtx): Promise<number | null> {
    const data = prepared.data as { name?: unknown; departure?: unknown };
    if (!data.departure || !data.name) return null;
    return (await this.recordIds({ id: { gt: since }, name: insensitive(data.name) }, ctx, 1))[0] ?? null;
  }

  protected override unfinishedMessage(reason: string): string {
    return `El servicio se creó, pero no su salida: ${reason}`;
  }

  /**
   * An update cut after its departure is written again on «Continuar»: the
   * departure that attempt left is the one of the row, not another.
   */
  protected override async beforeWriter(ready: ReadyUnit[], ctx: ApplyCtx): Promise<ReadyUnit[]> {
    this.recovered.delete(ctx);
    const updates = ready.filter(({ prepared }) => prepared.action === 'update' && (prepared.data as { departure?: object }).departure);
    if (updates.length === 0) return ready;
    const attempts = await pageAttempts(updates[0].rows[0].table_id, ctx);
    if (attempts.length < 2) return ready;
    const departures = await this.departuresOf(updates.map(({ prepared }) => prepared.existing_id as number), ctx);
    const own = await createdInWindow(ctx.tx as unknown as ExistingRawClient, ctx, 'service_plan_departures', departures.map(({ id }) => id), attempts);
    const recovered = new Map<number, number>();
    this.recovered.set(ctx, recovered);
    return ready.map((unit) => {
      if (!updates.includes(unit)) return unit;
      const { departure, ...rest } = unit.prepared.data as { departure: { departure_date: string } };
      const left = departures.find((d) => own.has(d.id) && d.product_id === unit.prepared.existing_id && d.date === departure.departure_date);
      if (!left) return unit;
      own.delete(left.id);
      recovered.set(unit.rows[0].id, left.id);
      return { ...unit, prepared: { ...unit.prepared, data: rest } };
    });
  }

  /** Departures of an interrupted attempt that are of a row of this page, by row. */
  private readonly recovered = new WeakMap<ApplyCtx, Map<number, number>>();

  protected override afterWriter(_ready: readonly ReadyUnit[], ctx: ApplyCtx, results: RowResults): Promise<void> {
    for (const [rowId, departureId] of this.recovered.get(ctx) ?? []) {
      const result = results.get(rowId)?.[0];
      if (result?.status === 'updated') result.effects = [...(result.effects ?? []), collateralEffect(DEPARTURE_EFFECT_TABLE, departureId)];
    }
    return Promise.resolve();
  }

  private async departuresOf(productIds: number[], ctx: ApplyCtx): Promise<{ id: number; product_id: number; date: string }[]> {
    const found = await ctx.tx.service_plan_departures.findMany({
      where: { store_id: ctx.snapshot.store_id, product_id: { in: productIds } },
      select: { id: true, product_id: true, departure_date: true },
      orderBy: { id: 'asc' },
    });
    return found.map(({ id, product_id, departure_date }) => ({ id, product_id, date: departure_date.toISOString().slice(0, 10) }));
  }

  /** By SKU, then by name, as the writer; without the departure the row asks for it is not whole. */
  protected async recognise(rows: readonly ImportMatchRow[], createdByPage: InterruptedRows['createdByPage'], ctx: ApplyCtx): Promise<AdoptedRows> {
    const keys = rows.flatMap(({ data }) => [
      ...(keyValue(data.sku) ? [{ sku: insensitive(data.sku) }] : []),
      ...(keyValue(data.name) ? [{ name: insensitive(data.name) }] : []),
    ]);
    if (keys.length === 0) return new Map();
    const found = await ctx.tx.products.findMany({
      where: { store_id: ctx.snapshot.store_id, product_type: 'service', state: { not: 'archived' }, OR: keys },
      select: { id: true, sku: true, name: true },
      orderBy: { id: 'asc' },
    });
    const own = await createdByPage('services', found.map(({ id }) => id));
    const departures = await this.departuresOf([...own], ctx);
    const ownDepartures = await createdByPage('service_plan_departures', departures.map(({ id }) => id));
    const out: AdoptedRows = new Map();
    for (const row of rows) {
      const [sku, name] = [keyValue(row.data.sku), keyValue(row.data.name)];
      const record = (sku && found.find((p) => keyValue(p.sku) === sku)) || (name && found.find((p) => keyValue(p.name) === name)) || null;
      if (!record || !own.delete(record.id)) continue;
      const date = this.adapter.departureDate(row.data);
      const departure = departures.find((d) => d.product_id === record.id && d.date === date && ownDepartures.has(d.id));
      if (date && !departure) out.set(row.id, null);
      else out.set(row.id, created(row, record.id, departure ? [collateralEffect(DEPARTURE_EFFECT_TABLE, departure.id)] : []));
    }
    return out;
  }
}

// ─── Service stations ───────────────────────────────────────────────────────

/** Service stations (writer `ServiceStationsService`): one insert per station, always whole. */
export class ServiceStationsImportTarget extends BulkImportTarget<ServiceStationsImportTargetAdapter> {
  protected async recordIds(where: object, ctx: ApplyCtx, take?: number): Promise<number[]> {
    const found = await ctx.tx.service_stations.findMany({
      where: { ...where, store_id: ctx.snapshot.store_id },
      select: { id: true },
      orderBy: { id: 'desc' },
      ...(take ? { take } : {}),
    });
    return found.map(({ id }) => id);
  }

  protected async recognise(rows: readonly ImportMatchRow[], createdByPage: InterruptedRows['createdByPage'], ctx: ApplyCtx): Promise<AdoptedRows> {
    const names = rows.flatMap(({ data }) => (keyValue(data.name) ? [{ name: insensitive(data.name) }] : []));
    if (names.length === 0) return new Map();
    const found = await ctx.tx.service_stations.findMany({
      where: { store_id: ctx.snapshot.store_id, OR: names },
      select: { id: true, name: true },
    });
    const own = await createdByPage('service_stations', found.map(({ id }) => id));
    const out: AdoptedRows = new Map();
    for (const row of rows) {
      const station = found.find(({ id, name }) => own.has(id) && keyValue(name) === keyValue(row.data.name));
      if (station && own.delete(station.id)) out.set(row.id, created(row, station.id));
    }
    return out;
  }
}

// ─── Recipes ────────────────────────────────────────────────────────────────

/** Recipes (writer `RecipesService`): the lines of a recipe are one record. */
export class RecipesImportTarget extends BulkImportTarget<RecipesImportTargetAdapter> {
  /** A page carries whole recipes; one with more lines travels alone. */
  override readonly maxRowsPerPage = 50;

  previewTree(rows: ImportStagingRow[]): Promise<readonly RowGroup[]> {
    return this.adapter.previewTree(rows);
  }

  revertReferences(items: ImportRunItem[], ctx: Pick<RevertCtx, 'tx'>): Promise<RevertItemReference[]> {
    return this.adapter.revertReferences(items, ctx);
  }

  protected async recordIds(where: object, ctx: ApplyCtx, take?: number): Promise<number[]> {
    const found = await ctx.tx.recipes.findMany({
      where: { ...where, store_id: ctx.snapshot.store_id },
      select: { id: true },
      orderBy: { id: 'desc' },
      ...(take ? { take } : {}),
    });
    return found.map(({ id }) => id);
  }

  /**
   * Lines of each recipe. One with a line in error is not loaded at all: the
   * page only gets the good lines, and the recipe would miss an ingredient
   * without saying it.
   */
  protected override async recordsOf(rows: ImportStagingRow[], ctx: ApplyCtx, results: RowResults): Promise<RecordRows[]> {
    const incomplete = await this.groupsWithErrors(rows, ctx);
    const complete = rows.filter((row) => {
      const group = groupKeyOf(row);
      if (!group || !incomplete.has(group)) return true;
      results.set(row.id, [
        errorOf(row, 'recipe_incomplete', 'Otra línea de esta receta tiene un error. Corrígela u omítela en Revisar: la receta se carga completa.'),
      ]);
      return false;
    });
    const recipes = new Map<string, ImportStagingRow[]>();
    const finals = await this.adapter.finalProducts(complete.map((row) => row.data), ctx);
    complete.forEach((row, index) => {
      const key = finals[index]?.key ?? groupKeyOf(row) ?? `row:${row.id}`;
      recipes.set(key, [...(recipes.get(key) ?? []), row]);
    });
    return [...recipes.values()];
  }

  /** `group_key`s of the page with a line in error in its table. */
  private async groupsWithErrors(rows: readonly ImportStagingRow[], ctx: ApplyCtx): Promise<Set<string>> {
    const groups = [...new Set(rows.flatMap((row) => groupKeyOf(row) ?? []))];
    const [first] = rows;
    if (groups.length === 0 || !first || !/^\d+$/.test(first.table_id)) return new Set();
    const found = await importScopedQueryRaw<{ group_key: string }[]>(
      ctx.tx as unknown as ExistingRawClient,
      importScopedSql`SELECT DISTINCT s."group_key" FROM "import_staging_rows" s
        WHERE s."table_id" = ${BigInt(first.table_id)} AND ${tenantSql({ store_id: ctx.snapshot.store_id }, 's')}
          AND s."status" = 'error' AND s."group_key" = ANY(${groups}::text[])`,
    );
    return new Set(found.map((row) => row.group_key));
  }

  /** The recipe is created inactive, then gets its ingredients and is activated. */
  protected override async unfinishedRecord({ prepared }: ReadyUnit, since: number, ctx: ApplyCtx): Promise<number | null> {
    const data = prepared.data as { product_id?: number; product_variant_id?: number };
    if (!data.product_id) return null;
    const where = { id: { gt: since }, product_id: data.product_id, product_variant_id: data.product_variant_id ?? null };
    return (await this.recordIds(where, ctx, 1))[0] ?? null;
  }

  protected override unfinishedMessage(reason: string): string {
    return `La receta quedó inactiva y sin todos sus insumos: ${reason}`;
  }

  /** Whole when it is active and has every ingredient of its lines; every line answers with the recipe. */
  protected async recognise(rows: readonly ImportMatchRow[], createdByPage: InterruptedRows['createdByPage'], ctx: ApplyCtx): Promise<AdoptedRows> {
    const finals = await this.adapter.finalProducts(rows.map((row) => row.data), ctx);
    const productIds = [...new Set(finals.flatMap((final) => (final ? [final.product_id] : [])))];
    if (productIds.length === 0) return new Map();
    const recipes = await ctx.tx.recipes.findMany({
      where: { store_id: ctx.snapshot.store_id, product_id: { in: productIds } },
      select: {
        id: true,
        product_id: true,
        product_variant_id: true,
        is_active: true,
        items: { select: { quantity: true, component_product: { select: { sku: true, name: true } } } },
      },
    });
    const own = await createdByPage('recipes', recipes.map(({ id }) => id));
    const out: AdoptedRows = new Map();
    for (const recipe of recipes) {
      if (!own.has(recipe.id)) continue;
      const lines = rows.filter((_row, index) => {
        const final = finals[index];
        return final?.product_id === recipe.product_id && final.variant_id === (recipe.product_variant_id ?? null);
      });
      const whole =
        recipe.is_active &&
        recipe.items.length >= lines.length &&
        lines.every(({ data }) =>
          recipe.items.some(({ quantity, component_product }) => {
            const [sku, name] = [keyValue(data.component_sku), keyValue(data.component_name)];
            const same = (sku !== null && keyValue(component_product.sku) === sku) || (name !== null && keyValue(component_product.name) === name);
            const asked = toNumberOrNull(data.quantity);
            return same && (asked === null || Math.abs(Number(quantity) - asked) < 0.0001);
          }),
        );
      for (const line of lines) out.set(line.id, whole ? created(line, recipe.id) : null);
    }
    return out;
  }
}

const groupKeyOf = (row: ImportStagingRow): string | null => row.group_key ?? null;

// ─── Menu items ─────────────────────────────────────────────────────────────

/** Dishes of a menu (writer `MenusService` / `MenuSectionsService.addItem`). */
export class MenuItemsImportTarget extends BulkImportTarget<MenuItemsImportTargetAdapter> {
  /** A new dish also creates its product: the page has to fit in the time of the writer. */
  override readonly maxRowsPerPage = 20;
  /**
   * Few dishes per call, so a slow page stops between two of them with time to
   * spare. A row finds in the store the menu and the section of an earlier call.
   */
  protected override readonly writerChunk = 4;
  /** What the failed rows of a page created and no row of their call took, for its first created dish. */
  private readonly orphans = new WeakMap<ApplyCtx, ApplyRowEffect[]>();
  /** How the dishes the store already had were before the page and right before this attempt, by product. */
  private readonly visibility = new WeakMap<ApplyCtx, { before: ImportOriginals[string]; now: ImportOriginals[string] }>();

  revertReferences(items: ImportRunItem[], ctx: Pick<RevertCtx, 'tx'>): Promise<RevertItemReference[]> {
    return this.adapter.revertReferences(items, ctx);
  }

  /** A dish the store does not have is created with the price of its row; the preview says so. */
  protected override dryRunInput(): Partial<BulkImportDryRunContext['input']> {
    return { create_missing_dishes: true };
  }

  protected async recordIds(where: object, ctx: ApplyCtx, take?: number): Promise<number[]> {
    const found = await ctx.tx.menu_section_items.findMany({
      where: { ...where, menu_section: { store_id: ctx.snapshot.store_id } },
      select: { id: true },
      orderBy: { id: 'desc' },
      ...(take ? { take } : {}),
    });
    return found.map(({ id }) => id);
  }

  /**
   * The writer shows the dishes it puts on a menu. How each one was is said
   * before touching any: if the page is cut, its undo still knows it.
   */
  protected override async beforeWriter(ready: ReadyUnit[], ctx: ApplyCtx): Promise<ReadyUnit[]> {
    const ids = [...new Set(ready.flatMap((unit) => dishOf(unit) ?? []))];
    if (ids.length > 0) this.visibility.set(ctx, await this.adapter.keepVisibility(ready[0].rows[0].table_id, ids, ctx));
    return ready;
  }

  /**
   * What the load turned on of a dish is said from how it was when the page
   * began: by the call of this row, a failed row of an earlier call may have
   * shown it already, and the undo would leave it visible.
   */
  protected override async save(chunk: readonly ReadyUnit[], ctx: ApplyCtx): Promise<WriterRowResult[]> {
    const results = await super.save(chunk, ctx);
    const now = this.visibility.get(ctx)?.now ?? {};
    const dishes = new Map(chunk.map((unit) => [unit.prepared.row_number, dishOf(unit)]));
    for (const result of results) {
      const product = dishes.get(result.row) ?? null;
      if (result.status !== 'created' || product === null) continue;
      const known = new Set((result.effects ?? []).map(effectKey));
      const missing = shownFlags(product, now[product]).filter((effect) => !known.has(effectKey(effect)));
      if (missing.length > 0) result.effects = [...(result.effects ?? []), ...missing];
    }
    const left = results.flatMap((result) => (result.status === 'created' ? [] : (result.effects ?? [])));
    if (left.length > 0) this.orphans.set(ctx, [...(this.orphans.get(ctx) ?? []), ...left]);
    return results;
  }

  /**
   * An attempt cut between a menu and its first dish leaves the menu, the
   * section or the dish product without an item: the first dish created now
   * carries them, so the undo reaches them. The same with what a failed row of
   * another call created.
   */
  protected override async afterWriter(ready: readonly ReadyUnit[], ctx: ApplyCtx, results: RowResults): Promise<void> {
    const rows = ready.flatMap((unit) => unit.rows);
    await this.hideUnplaced(ready, ctx, results);
    await this.sayShownBefore(ready, ctx, results);
    const owner = rows.map((row) => results.get(row.id)?.[0]).find((result) => result?.status === 'created');
    const orphans = this.orphans.get(ctx) ?? [];
    this.orphans.delete(ctx);
    if (!owner) {
      if (orphans.length > 0) this.logger.warn(`records of failed rows left without undo item (${orphans.map(effectKey).join(', ')})`);
      return;
    }
    const taken = new Set(rows.flatMap((row) => (results.get(row.id) ?? []).flatMap((result) => (result.effects ?? []).map(effectKey))));
    const free = orphans.filter((effect) => !taken.has(effectKey(effect)));
    if (free.length > 0) owner.effects = [...(owner.effects ?? []), ...free];
    const attempts = await pageAttempts(rows[0].table_id, ctx);
    if (attempts.length < 2) return;
    const recorded = new Set(rows.flatMap((row) => (results.get(row.id) ?? []).flatMap((result) => (result.effects ?? []).map(effectKey))));
    const left = await this.collateralOf(rows, (entity, ids) => createdInWindow(ctx.tx as unknown as ExistingRawClient, ctx, entity, ids, attempts), ctx);
    owner.effects = [...(owner.effects ?? []), ...left.effects.filter((effect) => !recorded.has(effectKey(effect)))];
  }

  /**
   * `addItem` shows the dish and then places it, not in one go: a row that
   * failed in between leaves nothing that could hide it again, so it is hidden
   * here. Only what this attempt turned on, and not if another row placed it.
   */
  private async hideUnplaced(ready: readonly ReadyUnit[], ctx: ApplyCtx, results: RowResults): Promise<void> {
    const now = this.visibility.get(ctx)?.now;
    if (!now) return;
    const resultOf = (unit: ReadyUnit) => results.get(unit.rows[0].id)?.[0];
    // A row there was no time for never reached the writer.
    const tried = (unit: ReadyUnit) => resultOf(unit)?.status === 'error' && resultOf(unit)?.error?.code !== BULK_PAGE_TIME_CODE;
    const placed = new Set(ready.flatMap((unit) => (resultOf(unit)?.status === 'created' ? (dishOf(unit) ?? []) : [])));
    const failed = new Set(ready.flatMap((unit) => (tried(unit) ? (dishOf(unit) ?? []) : [])));
    for (const product of failed) {
      const off = VISIBILITY_FLAGS.filter((flag) => now[product]?.[flag] === false);
      if (off.length > 0 && !placed.has(product)) await this.adapter.hideAgain(product, off, ctx);
    }
  }

  /**
   * A dish hidden before the page and visible when this attempt began. When
   * this import placed it on another menu, that row says so; otherwise the cut
   * attempt may have shown it, or the person did: nobody can tell, so the undo
   * leaves it visible and the row says so.
   */
  private async sayShownBefore(ready: readonly ReadyUnit[], ctx: ApplyCtx, results: RowResults): Promise<void> {
    const seen = this.visibility.get(ctx);
    if (!seen) return;
    const { before, now } = seen;
    const doubtful = ready.filter((unit) => {
      const product = dishOf(unit);
      return product !== null && VISIBILITY_FLAGS.some((flag) => before[product]?.[flag] === false && now[product]?.[flag] === true);
    });
    if (doubtful.length === 0) return;
    const { run_id, store_id } = ctx.snapshot;
    const products = [...new Set(doubtful.map((unit) => dishOf(unit) as number))];
    const recorded = await loadCollateralRefs(ctx.tx, {
      run_id,
      store_id,
      entity: this.key,
      ref_tables: VISIBILITY_FLAGS.map((flag) => MENU_ITEM_EFFECT_TABLES[flag]),
      ref_ids: products,
    });
    const mine = [...results.values()].flat().flatMap((result) => (result.status === 'created' && result.entity_id ? [result.entity_id] : []));
    const others = await ctx.tx.menu_section_items.findMany({
      where: { product_id: { in: products }, id: { notIn: mine }, menu_section: { store_id } },
      select: { id: true, product_id: true },
    });
    const attempts = await pageAttempts(ready[0].rows[0].table_id, ctx);
    const adopted = await createdInWindow(ctx.tx as unknown as ExistingRawClient, ctx, 'menu_items', others.map(({ id }) => id), attempts);
    const known = new Set([...recorded.map((ref) => ref.ref_id), ...others.flatMap(({ id, product_id }) => (adopted.has(id) ? [product_id] : []))]);
    for (const unit of doubtful) {
      const [result] = results.get(unit.rows[0].id) ?? [];
      if (!result || known.has(dishOf(unit) as number)) continue;
      const { product_name, sku } = unit.rows[0].data;
      result.notices = [
        ...(result.notices ?? []),
        visibilityUnknown(
          `«${cellText(product_name).trim() || cellText(sku).trim()}» estaba oculto cuando empezó la carga y ya estaba visible al continuarla: no se pudo comprobar si lo mostraste tú o la carga.`,
        ),
      ];
    }
  }

  protected async recognise(
    rows: readonly ImportMatchRow[],
    createdByPage: InterruptedRows['createdByPage'],
    ctx: ApplyCtx,
    { attempts, evidence }: Pick<InterruptedRows, 'attempts' | 'evidence'>,
  ): Promise<AdoptedRows> {
    const { placed, effects, dishes } = await this.collateralOf(rows, createdByPage, ctx);
    const own = await createdByPage('menu_items', [...placed.values()]);
    const before = evidence?.[DISH_VISIBILITY] ?? {};
    const made = new Set(effects.filter((effect) => effect.ref_table === MENU_ITEM_EFFECT_TABLES.product).map((effect) => effect.ref_id));
    const unsure = await this.adapter.maybeShown(
      [...dishes.values()].filter((id) => !made.has(id) && !before[id]),
      new Date(Math.min(...attempts.map((at) => Date.parse(at)))),
      ctx,
    );
    const out: AdoptedRows = new Map();
    for (const row of rows) {
      const id = placed.get(row.id);
      if (id === undefined || !own.delete(id)) continue;
      const product = dishes.get(row.id) as number;
      // The undo looks for these records by run, not by item: the first one carries them.
      const answer = created(row, id, [...(out.size === 0 ? effects : []), ...(made.has(product) ? [] : shownFlags(product, before[product]))]);
      const name = unsure.get(product);
      if (name !== undefined) {
        answer.notices = [visibilityUnknown(`«${name}» ya estaba en tus productos y la carga se interrumpió: no se pudo comprobar si estaba oculto.`)];
      }
      out.set(row.id, answer);
    }
    return out;
  }

  /** Where the dish of each row is, and what `createdByPage` says the page created around them. */
  private async collateralOf(
    rows: readonly ImportStagingRow[],
    createdByPage: (entity: InterruptedEntity, ids: readonly number[]) => Promise<Set<number>>,
    ctx: ApplyCtx,
  ): Promise<{ placed: Map<number, number>; effects: ApplyRowEffect[]; dishes: Map<number, number> }> {
    const store_id = ctx.snapshot.store_id;
    const names = (field: string) => [...new Map(rows.flatMap(({ data }) => (keyValue(data[field]) ? [[keyValue(data[field]), data[field]] as const] : []))).values()];
    const menus = await ctx.tx.menus.findMany({
      where: { store_id, OR: names('menu_name').map((name) => ({ name: insensitive(name) })) },
      select: { id: true, name: true, sections: { select: { id: true, name: true, items: { select: { id: true, product_id: true } } } } },
    });
    const products = await ctx.tx.products.findMany({
      where: {
        store_id,
        state: { not: 'archived' },
        OR: [...names('sku').map((sku) => ({ sku: insensitive(sku) })), ...names('product_name').map((name) => ({ name: insensitive(name) }))],
      },
      select: { id: true, sku: true, name: true },
    });
    const placed = new Map<number, number>();
    const sections = new Set<number>();
    const dishes = new Map<number, number>();
    for (const { id, data } of rows) {
      const [sku, name] = [keyValue(data.sku), keyValue(data.product_name)];
      const dish = (sku && products.find((p) => keyValue(p.sku) === sku)) || (name && products.find((p) => keyValue(p.name) === name)) || null;
      const menu = menus.find((m) => keyValue(m.name) === keyValue(data.menu_name));
      const section = menu?.sections.find((s) => keyValue(s.name) === keyValue(data.section_name));
      if (section) sections.add(section.id);
      if (dish) dishes.set(id, dish.id);
      const item = dish && section?.items.find((candidate) => candidate.product_id === dish.id);
      if (item) placed.set(id, item.id);
    }
    const effects: ApplyRowEffect[] = [];
    const sources: [string, InterruptedEntity, number[]][] = [
      [MENU_ITEM_EFFECT_TABLES.product, 'products', [...new Set(dishes.values())]],
      [MENU_ITEM_EFFECT_TABLES.section, 'menu_sections', [...sections]],
      [MENU_ITEM_EFFECT_TABLES.menu, 'menus', menus.map(({ id }) => id)],
    ];
    for (const [table, entity, ids] of sources) {
      for (const id of await createdByPage(entity, ids)) effects.push(collateralEffect(table, id));
    }
    return { placed, effects, dishes };
  }
}

const effectKey = (effect: ApplyRowEffect): string => `${effect.ref_table}#${effect.ref_id}`;

/** Nobody can say how the dish was: the undo does not touch its visibility. */
const visibilityUnknown = (why: string): ImportRowIssue => ({
  field: 'product_name',
  code: 'dish_visibility_unknown',
  message: `${why} Si deshaces la importación, sale del menú pero sigue visible en la tienda; si lo tenías oculto, ocúltalo en Productos.`,
  severity: 'warning',
});

/** Dish the store already had that the writer puts on the menu; `null` when it creates it. */
const dishOf = ({ prepared }: ReadyUnit): number | null => {
  const id = Number((prepared.data as { product_id?: unknown }).product_id);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
};

/** Flags of the dish the load turned on, from how it was before; none when nobody said it. */
const shownFlags = (productId: number, before: Partial<DishVisibility> | undefined): ApplyRowEffect[] =>
  VISIBILITY_FLAGS.filter((flag) => before?.[flag] === false).map((flag) => collateralEffect(MENU_ITEM_EFFECT_TABLES[flag], productId));
