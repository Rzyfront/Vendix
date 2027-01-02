import { ForbiddenException, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { RequestContextService } from '@common/context/request-context.service';
import { VendixHttpException } from '@common/errors/vendix-http.exception';
import type {
  BulkImportApplyOptions,
  BulkImportApplyRowResult,
  BulkImportDryRunContext,
  BulkImportHandlerDryRunOutput,
  BulkImportMode,
  BulkImportSessionRecord,
  BulkPreparedRow,
} from '../../../bulk-import/bulk-import.types';
import type { MembershipsApplyRowResult } from '../../../bulk-import/handlers/memberships-bulk-import.handler';
import type { CommitPlanDto } from '../../../memberships/dto/scan-roster.dto';
import { writeChosenRows } from '../../apply/import-chosen-rows';
import type {
  ImportApplyPageCtx,
  ImportApplyRowEffect,
  ImportApplyRowItem,
  ImportApplyRowResult,
} from '../../apply/import-apply.types';
import {
  importScopedQueryRaw,
  importScopedSql,
  tenantSql,
} from '../../common/import-tenant-sql';
import type {
  ApplyCtx,
  ImportTargetHandler,
  ImportValidateScope,
  RevertCtx,
} from '../../contracts/import-target-handler.types';
import type { RevertItemReference } from '../../revert/posterior-activity.probe';
import type {
  FieldSpec,
  ImportRowIssue,
  ImportRowValidation,
  ImportRunEffect,
  ImportRunItem,
  ImportStagingRow,
  ImportTargetKey,
  LaterActivity,
  MovementKind,
  RelationSpec,
  RevertOutcome,
} from '../../contracts/imports-contract';
import { nameKey, phoneKey } from '../../match/import-existing.core';
import { customerNames, type ExistingRawClient } from '../../match/import-existing.reader';
import type { ImportFileRepeatHooks, ImportFileScope } from '../../match/import-file-repeats';
import {
  createdDuring,
  createdInWindow,
  isWhole,
  pageAttempts,
  type AdoptedRows,
  type ImportAdoptionHook,
  type ImportOriginals,
  type ImportUpdateAdoptionHook,
  type InterruptedRows,
  type InterruptedUpdates,
} from '../../match/import-interrupted';
import type { ImportChoiceHooks, ImportChosenRow, ImportChosenScope, ImportExistingPlan } from '../../match/import-existing-choice';
import { IMPORT_MATCHED_OTHER_STORE, type ImportExistingHooks, type ImportHomonym, type ImportMatchRow, type ImportTogetherScope } from '../../match/import-existing.types';
import { computeImportAfterHash } from '../bulk-import-target.adapter';
import { CONSENT_KINDS } from '../../../customers/consent/customer-consent';
import { CONSENT_COLUMNS, CONSENT_SELECT, CustomersExistingWriter, consentCells, linkedCustomerItem, type CustomersChoiceService } from './customers-existing.writer';
import {
  addressPlace,
  bringsAnotherAddress,
  CUSTOMER_DOCUMENT,
  CUSTOMER_TRACKED_COLUMNS,
  customerDocumentKey,
  rowDocument,
  type CustomersImportTargetAdapter,
  withCustomerPerson,
} from './customers-import-target.adapter';
import {
  canonicalPartyDocument,
  isEmptyValue,
  withCanonicalDocument,
} from './import-party-document';
import {
  MEMBER_PROFILE_TABLE,
  type MembershipsImportTargetAdapter,
  membershipCollateralItems,
} from './memberships-import-target.adapter';
import { ADDRESS_TABLE, CUSTOMER_ADDRESS, hasIncompleteAddress, SUPPLIER_ADDRESS, withoutIncompleteAddress } from './party-existing-address';
import type { PartyImportTargetAdapter } from './party-import-target.adapter';
import {
  cellText,
  customerAddressOf,
  type CustomerStart,
  customerStarts,
  CustomerTraces,
  moveSupplier,
  startOf,
  startsToOriginals,
  supplierAddressOf,
  supplierAddressTooLong,
  suppliersToMove,
  type WrittenAddress,
} from './party-written-address';
import { SuppliersExistingWriter } from './suppliers-existing.writer';
import { SUPPLIER_DOCUMENT, supplierDocument, type SuppliersImportTargetAdapter } from './suppliers-import-target.adapter';

/**
 * Item the runner of u6-25 stores as is (same shape as the products adapter).
 * Only the plans carry it: no registered target reads their `after`.
 */
export interface PartyRunItem {
  entity: string;
  entity_id: number;
  action: 'created';
  before: null;
  after: Record<string, unknown>;
  after_hash: string;
}

export type PartyApplyRowResult = ImportApplyRowResult;

/** The row changed in the store between «Revisar» and the load. */
export const PARTY_CHANGED_SINCE_PREVIEW_CODE = 'changed_since_preview';

/** The page ran out of time before the writer reached this row. */
export const PARTY_PAGE_TIME_CODE = 'page_time_exhausted';

/** Rows per call of the legacy writer; the page time is checked between calls. */
const WRITER_CHUNK = 10;

/**
 * Time the writer may use of the page transaction (15 s,
 * `IMPORT_LIMITS.tx.applyPage`). A new customer costs one bcrypt hash (about
 * 0.3 s): a page of 100 does not fit. Past the window the runner would lose
 * the items of customers the writer already committed.
 */
const WRITER_BUDGET_MS = 8_000;

/**
 * Customers and members create a user with a password hash per row, which
 * takes almost all their time. Measured over Postgres on a laptop (u6-qa1): a
 * page of 25 new customers took 6.6 s, and 9.4 s with the machine busy, over
 * the 8 s of the writer. One batch of {@link WRITER_CHUNK} takes under 4 s
 * there, and a server that needs 0.7 s per row still loads them all.
 */
const PERSON_ROWS_PER_PAGE = WRITER_CHUNK;

type RowResults = Map<number, PartyApplyRowResult[]>;

type PageOptions = Pick<ImportValidateScope, 'decisions'> & {
  movement: MovementKind | null;
};

type RawClient = { $queryRaw<T>(query: Prisma.Sql): Promise<T> };

const rowError = (
  row: ImportStagingRow,
  code: string,
  message: string,
  field?: string,
): PartyApplyRowResult => ({
  row_id: BigInt(row.id),
  status: 'error',
  error: { code, message, ...(field ? { field } : {}) },
});

/**
 * v2 handler of the party targets (§3.5, §18.4) over the adapter that knows
 * the target (preview, probe and undo) and, through it, the legacy writer
 * (untouched, D4). Same pattern as `ProductsImportTargetAdapter`.
 *
 * - `atomicity: 'page'`, `undo: 'best_effort'`: the writers
 *   (`uploadCustomers`, `SuppliersService`, `commitRoster`) do not take
 *   `ctx.tx` and commit on their own connection; a load cut in the middle is
 *   reconciled by u6-26. The page runs in READ COMMITTED (the default), so
 *   `ctx.tx` reads back what the writer committed.
 * - Every row gets its own result: a rejected row, or a writer that throws,
 *   never fails the page. Only an error of `ctx.tx` propagates (it already
 *   aborted the page transaction).
 * - A row that points to an inactive record never reaches the writer (it
 *   would create a duplicate): it is reactivated in `ctx.tx`
 *   (`applyReactivations`) and only `state` enters its `before`/`after`.
 */
export abstract class PartyImportTarget<
  A extends PartyImportTargetAdapter = PartyImportTargetAdapter,
> implements ImportTargetHandler {
  readonly key: ImportTargetKey;
  readonly movements: readonly MovementKind[];
  readonly fields: readonly FieldSpec[];
  readonly relations: readonly RelationSpec[];
  readonly dependsOn: readonly ImportTargetKey[];
  readonly matchKeys: readonly (readonly string[])[];
  readonly requiredPermission: Readonly<
    Partial<Record<MovementKind, readonly string[]>>
  >;
  readonly revertPermission: readonly string[] | null;
  readonly atomicity = 'page' as const;
  readonly undo = 'best_effort' as const;
  readonly maxRowsPerPage?: number;
  protected readonly logger: Logger;
  protected readonly writerBudgetMs: number = WRITER_BUDGET_MS;

  /** Records each page reactivated, by its context (the handler is shared). */
  private readonly reactivated = new WeakMap<ApplyCtx, ReadonlySet<number>>();

  /** When each page started (`Date.now()`), by its context. */
  private readonly startedAt = new WeakMap<ApplyCtx, number>();

  constructor(protected readonly adapter: A) {
    this.key = adapter.key;
    this.movements = adapter.movements;
    this.fields = adapter.fields;
    this.relations = adapter.relations;
    this.dependsOn = adapter.dependsOn;
    this.matchKeys = adapter.matchKeys;
    this.requiredPermission = adapter.movementPermissions;
    this.revertPermission = adapter.revertPermission;
    this.logger = new Logger(`ImportTarget:${adapter.key}`);
  }

  /** D13: only stock and accounting are high impact. */
  impact(): 'low' {
    return 'low';
  }

  // ── Preview (§4.2) ─────────────────────────────────────────────────────────

  validateRows(
    rows: ImportStagingRow[],
    scope: ImportValidateScope,
  ): Promise<ImportRowValidation[]> {
    return this.adapter.validateRows(rows, scope);
  }

  // ── Load ───────────────────────────────────────────────────────────────────

  async applyPage(
    rows: ImportStagingRow[],
    ctx: ApplyCtx,
  ): Promise<PartyApplyRowResult[]> {
    this.assertTenant(ctx);
    this.startedAt.set(ctx, Date.now());
    const results: RowResults = new Map();
    const loadable: ImportStagingRow[] = [];
    for (const row of rows) {
      if (row.action === 'skip' || row.status === 'excluded') {
        results.set(row.id, [{ row_id: BigInt(row.id), status: 'skipped' }]);
      } else if (row.action === 'error' || row.status === 'error') {
        results.set(row.id, [
          rowError(row, 'invalid_row', 'La fila tiene errores; corrígela en Revisar.'),
        ]);
      } else {
        loadable.push(row);
      }
    }
    const options = pageOptions(ctx);
    const pending = await this.reactivate(loadable, options, ctx, results);
    if (pending.length > 0) await this.write(pending, options, ctx, results);
    return rows.flatMap(
      (row) =>
        results.get(row.id) ?? [
          rowError(row, 'no_result', 'La carga no respondió por esta fila.'),
        ],
    );
  }

  /** Hands `rows` to the legacy writer and sets the results of each one. */
  protected abstract write(
    rows: ImportStagingRow[],
    options: PageOptions,
    ctx: ApplyCtx,
    results: RowResults,
  ): Promise<void>;

  /**
   * Resolves the rows that point to an inactive record and returns the rest:
   * reactivated when an import undo archived it or the person chose
   * «Reactivar»; an error when someone deactivated it after the preview.
   */
  private async reactivate(
    rows: ImportStagingRow[],
    options: PageOptions,
    ctx: ApplyCtx,
    results: RowResults,
  ): Promise<ImportStagingRow[]> {
    const ids = rows.flatMap((row) => (row.existing_id ? [row.existing_id] : []));
    const { reactivate, rejected } = await this.adapter.resolveInactive(
      ids,
      { movement: options.movement ?? undefined, decisions: options.decisions },
      ctx,
    );
    const written = await this.adapter.applyReactivations([...reactivate], ctx);
    this.reactivated.set(ctx, new Set(Object.keys(written).map(Number)));
    return rows.filter((row) => {
      const id = row.existing_id;
      if (!id || (!reactivate.has(id) && !rejected.has(id))) return true;
      results.set(row.id, [
        written[id]
          ? {
              row_id: BigInt(row.id),
              status: 'updated',
              entity_id: id,
              ...(written[id].linked ? { items: [linkedCustomerItem(id, String(written[id].before.state))] } : {}),
            }
          : rowError(
              row,
              PARTY_CHANGED_SINCE_PREVIEW_CODE,
              'Este registro se desactivó después de la revisión. Vuelve a Revisar para reactivarlo u omitir la fila.',
            ),
      ]);
      return false;
    });
  }

  /**
   * Rows prepared by the writer's own dry run (same mapping and rules as the
   * legacy path). Row numbers are positional: `row_number` of staging repeats
   * across the sources of a run. A row the dry run rejects gets its error.
   */
  protected async prepare(
    rows: ImportStagingRow[],
    options: PageOptions,
    ctx: ApplyCtx,
    results: RowResults,
    { recognising = false }: { recognising?: boolean } = {},
  ): Promise<{
    ready: { row: ImportStagingRow; prepared: BulkPreparedRow }[];
    output: BulkImportHandlerDryRunOutput | null;
  }> {
    const mode: BulkImportMode =
      options.movement === 'create' || options.movement === 'update'
        ? options.movement
        : 'upsert';
    const output = await this.callWriter(rows, results, () =>
      this.adapter.dryRun({
        store_id: ctx.snapshot.store_id,
        organization_id: ctx.snapshot.organization_id,
        user_id: ctx.snapshot.user_id,
        permissions: ctx.snapshot.permissions,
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
        } as BulkImportDryRunContext['input'],
      }),
      recognising,
    );
    if (!output) return { ready: [], output: null };
    const byNumber = new Map(output.rows.map((row) => [row.row_number, row]));
    const ready: { row: ImportStagingRow; prepared: BulkPreparedRow }[] = [];
    rows.forEach((row, index) => {
      const prepared = byNumber.get(index + 1);
      if (!prepared) return;
      if (prepared.action === 'skip') {
        results.set(row.id, [{ row_id: BigInt(row.id), status: 'skipped' }]);
      } else if (prepared.action === 'error') {
        const issue = prepared.issues.find((i) => i.severity === 'error');
        results.set(row.id, [
          rowError(
            row,
            issue?.code ?? 'invalid_row',
            issue?.message ?? 'La fila tiene errores; corrígela en Revisar.',
            issue?.field,
          ),
        ]);
      } else {
        ready.push({ row, prepared });
      }
    });
    return { ready, output };
  }

  /**
   * Legacy writer over prepared rows, in chunks of {@link WRITER_CHUNK}; the
   * rows of a chunk that threw are already answered and are not in the map.
   * Stops when the page has used `writerBudgetMs`: the rows left get a
   * retryable error and nothing of them is written. `handlerMeta` builds the
   * session data of each chunk from what the previous ones returned.
   */
  protected async callApply(
    ready: { row: ImportStagingRow; prepared: BulkPreparedRow }[],
    ctx: ApplyCtx,
    results: RowResults,
    handlerMeta: (
      written: ReadonlyMap<number, BulkImportApplyRowResult>,
    ) => Record<string, unknown> = () => ({}),
  ): Promise<Map<number, BulkImportApplyRowResult>> {
    const written = new Map<number, BulkImportApplyRowResult>();
    for (let from = 0; from < ready.length; from += WRITER_CHUNK) {
      if (from > 0 && this.outOfTime(ctx)) {
        this.leaveForRetry(ready.slice(from).map(({ row }) => row), results);
        break;
      }
      const chunk = ready.slice(from, from + WRITER_CHUNK);
      const session = {
        session_id: ctx.run_public_id,
        store_id: ctx.snapshot.store_id,
        organization_id: ctx.snapshot.organization_id,
        user_id: ctx.snapshot.user_id,
        entity: this.adapter.entity,
        file_name: 'importador',
        file_hash: ctx.run_public_id,
        handler_meta: handlerMeta(written),
      } as unknown as BulkImportSessionRecord;
      const options: BulkImportApplyOptions = {
        offset: 0,
        limit: chunk.length,
        idempotency_key: ctx.run_public_id,
        skip_invalid: true,
      };
      const out = await this.callWriter(
        chunk.map(({ row }) => row),
        results,
        () =>
          this.adapter.applyPage(
            session,
            chunk.map(({ prepared }) => prepared),
            options,
          ),
      );
      for (const result of out ?? []) written.set(result.row, result);
    }
    return written;
  }

  /** The page has used the time of the writer (`writerBudgetMs`). */
  protected outOfTime(ctx: ApplyCtx): boolean {
    return Date.now() - (this.startedAt.get(ctx) ?? Date.now()) >= this.writerBudgetMs;
  }

  /** Rows the page had no time for: nothing of them is written. */
  protected leaveForRetry(rows: readonly ImportStagingRow[], results: RowResults): void {
    for (const row of rows) {
      results.set(row.id, [rowError(row, PARTY_PAGE_TIME_CODE, 'Esta fila no se alcanzó a cargar. Reintenta las filas con error.')]);
    }
  }

  /**
   * Runs `call` on the writer's own connection. A throw becomes the error of
   * its rows: outside `undo: 'exact'` the runner does not retry a page, and
   * rethrowing would drop the items of what the page already wrote.
   *
   * `recognising`: nothing is being written, only read to tell what a cut page
   * left. There a failure that is not a business one says nothing about the
   * rows, so it goes up: the caller undoes its transaction and tries later.
   */
  private async callWriter<T>(
    rows: ImportStagingRow[],
    results: RowResults,
    call: () => Promise<T>,
    recognising = false,
  ): Promise<T | null> {
    try {
      return await call();
    } catch (error) {
      if (recognising && !(error instanceof VendixHttpException)) throw error;
      this.logger.warn(
        `writer of "${this.key}" failed for ${rows.length} rows: ${(error as Error)?.message ?? String(error)}`,
      );
      // Only business errors carry a message meant for the person.
      const message =
        error instanceof VendixHttpException
          ? error.message
          : 'No se pudo cargar esta fila. Inténtalo de nuevo.';
      for (const row of rows) {
        results.set(row.id, [rowError(row, 'writer_failed', message)]);
      }
      return null;
    }
  }

  // ── Records the writer created ─────────────────────────────────────────────

  /**
   * Highest ids of the tenant before the writer runs: a customer or a link
   * above them was created while the page was being written.
   */
  protected async watermark(
    ctx: ApplyCtx,
  ): Promise<{ user_id: number; link_id: number; profile_id: number }> {
    const store = { store_id: ctx.snapshot.store_id };
    const [found] = await importScopedQueryRaw<
      { user_id: number; link_id: number; profile_id: number }[]
    >(
      ctx.tx as unknown as RawClient,
      importScopedSql`
        SELECT
          (SELECT COALESCE(MAX(u."id"), 0) FROM "users" u
            WHERE ${tenantSql({ organization_id: ctx.snapshot.organization_id }, 'u')})::int AS user_id,
          (SELECT COALESCE(MAX(su."id"), 0) FROM "store_users" su
            WHERE ${tenantSql(store, 'su')})::int AS link_id,
          (SELECT COALESCE(MAX(p."id"), 0) FROM "membership_profiles" p
            WHERE ${tenantSql(store, 'p')})::int AS profile_id`,
    );
    return found;
  }

  /** Customers among `ids` linked to the run's store after `linkId`. */
  protected async linkedSince(
    ids: number[],
    linkId: number,
    ctx: ApplyCtx,
  ): Promise<Set<number>> {
    if (ids.length === 0) return new Set();
    const rows = await importScopedQueryRaw<{ user_id: number }[]>(
      ctx.tx as unknown as RawClient,
      importScopedSql`
        SELECT su."user_id"::int AS user_id FROM "store_users" su
        WHERE su."user_id" = ANY(${[...new Set(ids)]}::int[])
          AND su."id" > ${linkId}
          AND ${tenantSql({ store_id: ctx.snapshot.store_id }, 'su')}`,
    );
    return new Set(rows.map((row) => Number(row.user_id)));
  }

  /**
   * Customer the writer created for a row it did not report as created (its
   * address or its membership failed afterwards): same document or email, in
   * this store, above the watermark. Without it that customer would stay
   * outside the run and its undo.
   */
  protected async customerCreatedFor(
    row: ImportStagingRow,
    userId: number,
    ctx: ApplyCtx,
  ): Promise<number | null> {
    const doc = canonicalPartyDocument(row.data, CUSTOMER_DOCUMENT, 'by_person_type');
    const email = isEmptyValue(row.data.email)
      ? null
      : String(row.data.email).trim().toLowerCase();
    if (!doc.number && !email) return null;
    const [found] = await importScopedQueryRaw<{ id: number }[]>(
      ctx.tx as unknown as RawClient,
      importScopedSql`
        SELECT u."id"::int AS id FROM "users" u
        JOIN "store_users" su ON su."user_id" = u."id"
          AND ${tenantSql({ store_id: ctx.snapshot.store_id }, 'su')}
        WHERE ${tenantSql({ organization_id: ctx.snapshot.organization_id }, 'u')}
          AND u."id" > ${userId}
          AND ((${doc.number}::text IS NOT NULL AND UPPER(u."document_number") = UPPER(${doc.number}::text))
            OR (${email}::text IS NOT NULL AND LOWER(u."email") = ${email}::text))
        ORDER BY u."id" LIMIT 1`,
    );
    return found ? Number(found.id) : null;
  }

  // ── Capture (contract) ─────────────────────────────────────────────────────

  /**
   * Columns the undo restores, whatever staging fields the runner asks for. Of
   * an inactive record only `state`: its row can only reactivate it, and the
   * undo compares `after_hash` over the columns of `before`.
   */
  async snapshotBefore(
    ids: number[],
    _fields: string[],
    ctx: ApplyCtx,
  ): Promise<Record<number, object>> {
    const inactive = await this.adapter.inactiveStates(ids, ctx);
    const result: Record<number, object> = await this.adapter.snapshotBefore(
      ids.filter((id) => !inactive.has(id)),
      [...this.adapter.trackedColumns],
      ctx,
    );
    for (const [id, state] of inactive) result[id] = { state };
    return result;
  }

  async captureAfter(
    ids: number[],
    _fields: string[],
    ctx: ApplyCtx,
  ): Promise<Record<number, object>> {
    const reactivated = this.reactivated.get(ctx) ?? new Set<number>();
    const whole = await this.adapter.captureAfter(
      ids.filter((id) => !reactivated.has(id)),
      [...this.adapter.trackedColumns],
      ctx,
    );
    const onlyState = await this.adapter.captureAfter(
      ids.filter((id) => reactivated.has(id)),
      ['state'],
      ctx,
    );
    return { ...whole, ...onlyState };
  }

  // ── Undo (§9.3, §9.4) ──────────────────────────────────────────────────────

  laterActivity(items: ImportRunItem[], ctx: RevertCtx): Promise<LaterActivity[]> {
    return this.adapter.laterActivity(items, ctx);
  }

  revert(
    items: ImportRunItem[],
    effects: ImportRunEffect[],
    ctx: RevertCtx,
  ): Promise<RevertOutcome[]> {
    return this.adapter.revertItems(items, effects, ctx);
  }

  /** The writers take the tenant from the request context: it must be the run's. */
  protected assertTenant(ctx: ApplyCtx): void {
    const context = RequestContextService.asyncLocalStorage.getStore();
    if (
      context?.store_id !== ctx.snapshot.store_id ||
      context?.organization_id !== ctx.snapshot.organization_id
    ) {
      throw new ForbiddenException(
        `Load of "${this.key}" outside the run's store context`,
      );
    }
  }
}

/** Movement and decisions the runner adds to the contract context. */
function pageOptions(ctx: ApplyCtx): PageOptions {
  const options = (ctx as Partial<ImportApplyPageCtx>).options;
  return {
    movement: options?.movement ?? null,
    decisions: options?.decisions as PageOptions['decisions'],
  };
}

/** Columns the writers fill from other cells of the row, or on their own. */
const WRITER_DERIVED_COLUMNS: ReadonlySet<string> = new Set([
  'first_name', 'last_name', 'legal_name', 'person_type', 'document_type', 'verification_digit',
]);

/**
 * Party target whose repeated rows are detected (§18.4.1): customers and
 * suppliers. The rule lives in the adapter; memberships have none.
 */
abstract class MatchedPartyImportTarget<
  A extends PartyImportTargetAdapter & ImportExistingHooks & ImportFileRepeatHooks,
> extends PartyImportTarget<A> implements ImportExistingHooks, ImportAdoptionHook, ImportUpdateAdoptionHook, ImportChoiceHooks, ImportFileRepeatHooks {
  readonly derivedFields: readonly string[] = this.adapter.derivedFields;
  readonly fileRepeatCodes: readonly string[] = this.adapter.fileRepeatCodes;
  readonly repeatsAcrossFiles?: boolean = this.adapter.repeatsAcrossFiles;

  deriveKeys(data: Record<string, unknown>) {
    return this.adapter.deriveKeys(data);
  }

  findExisting(rows: ImportMatchRow[], scope: ImportValidateScope) {
    return this.adapter.findExisting(rows, scope);
  }

  recheckExisting(rows: ImportMatchRow[], ctx: ApplyCtx) {
    return this.adapter.recheckExisting(rows, ctx);
  }

  rowsTogether(rows: ImportMatchRow[], scope: ImportTogetherScope) {
    return this.adapter.rowsTogether(rows, scope);
  }

  describeExisting(rows: Parameters<ImportExistingHooks['describeExisting']>[0], ctx: ApplyCtx) {
    return this.adapter.describeExisting(rows, ctx);
  }

  fileRepeats(scope: ImportFileScope) {
    return this.adapter.fileRepeats(scope);
  }

  // «Actualizar» and «Reemplazar» (§18.4.3): written in `ctx.tx`, not by the legacy writer.
  abstract planExisting(rows: ImportChosenRow[], scope: ImportChosenScope, ctx: ApplyCtx): Promise<Map<number, ImportExistingPlan>>;
  abstract applyExisting(rows: ImportChosenRow[], scope: ImportChosenScope, ctx: ApplyCtx): Promise<ImportApplyRowResult[]>;

  /** Records an interrupted page left whole (§13.4): the runner captures them like any created one. */
  async adoptCreated({ matched }: InterruptedRows, ctx: ApplyCtx): Promise<AdoptedRows> {
    const whole = await this.wholeRecords(matched, ctx);
    return new Map(
      matched.map(({ row, record_id }) => [
        row.id,
        whole.has(row.id) ? { row_id: BigInt(row.id), status: 'created' as const, entity_id: record_id } : null,
      ]),
    );
  }

  /**
   * Records an interrupted page changed (u6-34): whole when they have what the
   * row says and nothing the row does not bring changed since. The undo gives
   * back the originals.
   */
  async adoptUpdated(rows: InterruptedUpdates, originals: ImportOriginals, ctx: ApplyCtx): Promise<AdoptedRows> {
    this.assertTenant(ctx);
    const now = await this.adapter.captureAfter(rows.map(({ record_id }) => record_id), [...this.adapter.trackedColumns], ctx);
    const { whole, unsaved } = await this.updatedRecords(rows, ctx);
    const out: AdoptedRows = new Map();
    for (const { row, record_id } of rows) {
      const before = originals[this.key]?.[record_id];
      const saved = now[record_id];
      if (!before || !saved) {
        out.set(row.id, null);
        continue;
      }
      const columns = Object.keys(before);
      const changed = columns.filter((column) => computeImportAfterHash(before, [column]) !== computeImportAfterHash(saved, [column]));
      // Of an inactive record the page keeps, and changes, only its state.
      const reactivated = columns.length === 1 && columns[0] === 'state' && saved.state === 'active' && changed.length > 0;
      const brings = (column: string) => (column === 'state' ? this.bringsState(row.data) : !isEmptyValue(row.data[column]) || WRITER_DERIVED_COLUMNS.has(column));
      // Somebody turned the record off, or on, after the cut: not a change of the file.
      const foreign = changed.some((column) => !brings(column));
      const notice = unsaved.get(row.id);
      // The page stopped before it: the record is as it was, and the row is not loaded.
      if (notice && changed.length === 0) continue;
      if (reactivated || (whole.has(row.id) && !foreign)) {
        const after = Object.fromEntries(columns.map((column) => [column, saved[column] ?? null]));
        const item = { entity: this.key, entity_id: record_id, action: 'updated' as const, before, after, after_hash: computeImportAfterHash(after, columns) };
        const result: ImportApplyRowResult = { row_id: BigInt(row.id), status: 'updated', entity_id: record_id, items: [item], ...(notice && !reactivated ? { notices: [notice] } : {}) };
        out.set(row.id, result);
      } else if (changed.length > 0) out.set(row.id, null);
    }
    return out;
  }

  /**
   * Rows whose record a cut page changed whole, and what of a row it could
   * not get to save although the rest is there.
   */
  protected async updatedRecords(rows: InterruptedUpdates, ctx: ApplyCtx): Promise<{ whole: Set<number>; unsaved: Map<number, ImportRowIssue> }> {
    return { whole: await this.wholeRecords(rows, ctx), unsaved: new Map() };
  }

  /** The row says whether the record is active. */
  protected bringsState(_data: Record<string, unknown>): boolean {
    return false;
  }

  /** Rows whose record has everything the writer was given for them. */
  protected abstract wholeRecords(matched: InterruptedRows['matched'], ctx: ApplyCtx): Promise<Set<number>>;
}

const savedCustomerSelect = (store_id: number) =>
  ({
    id: true,
    first_name: true,
    last_name: true,
    legal_name: true,
    person_type: true,
    verification_digit: true,
    addresses: {
      where: { store_id },
      select: { address_line1: true, address_line2: true, city: true, state_province: true, municipality_code: true, label: true },
    },
    store_users: { where: { store_id }, select: CONSENT_SELECT },
  }) satisfies Prisma.usersSelect;

type SavedCustomer = Prisma.usersGetPayload<{ select: ReturnType<typeof savedCustomerSelect> }>;

/** The permissions of the row are the ones of the customer in this store. */
function savedConsents(data: Record<string, unknown>, record: SavedCustomer): boolean {
  const asked = consentCells(data);
  const [link] = record.store_users;
  return CONSENT_KINDS.every((kind) => asked[kind] === undefined || link?.[CONSENT_COLUMNS[kind]] === asked[kind]);
}

/** `place`: street and city, what tells an address from another. `whole`: with everything the row says of it. */
function savedAddress(data: Record<string, unknown>, saved: SavedCustomer['addresses'][number], how: 'place' | 'whole'): boolean {
  if (nameKey(saved.address_line1) !== nameKey(data.address_line_1) || nameKey(saved.city) !== nameKey(data.city)) return false;
  if (how === 'place') return true;
  const rest = [
    [data.address_line_2, saved.address_line2],
    [data.state, saved.state_province],
    [data.municipality_code, saved.municipality_code],
    [data.location_name, saved.label],
  ];
  return rest.every(([cell, value]) => isEmptyValue(cell) || nameKey(cell) === nameKey(value));
}

/** Rows of a page in calls to the writer: each more address of a customer goes in the next one. */
function customerBatches(rows: readonly ImportStagingRow[]): ImportStagingRow[][] {
  const batches: ImportStagingRow[][] = [];
  const seen = new Map<string, ImportStagingRow[]>();
  for (const row of rows) {
    const document = customerDocumentKey(row.data);
    const before = (document && seen.get(document)) || [];
    const turn = before.length > 0 && before.every((other) => bringsAnotherAddress(row.data, other.data)) ? before.length : 0;
    if (document) seen.set(document, [...before, row]);
    (batches[turn] ??= []).push(row);
  }
  // A row that repeats another one takes no turn of its own.
  return batches.filter((batch) => batch !== undefined);
}

/** What a page of customers knows of the ones that were there before it. */
interface CustomersPage {
  /** The customer before the first attempt of the page. */
  startOf(id: number): CustomerStart;
  /** The mark of the page kept it: it was there before the first attempt. */
  known(id: number): boolean;
  /** Last user of the organization: a higher one is of the page. */
  user_id: number;
  /** When each attempt of the page started. */
  attempts: readonly string[];
  /** An earlier attempt was cut: what it saved is there, without an item. */
  retried: boolean;
  /** Start of the customers the page touched that were there before it. */
  starts: Map<number, CustomerStart>;
  /** Customers whose link already has its item. */
  linked: Set<number>;
  /** What the rows already answered added. */
  effects: ImportApplyRowEffect[];
}

const CONSENTS_NOT_SAVED: ImportRowIssue = {
  field: 'contact_consent',
  code: 'interrupted_consent',
  message: 'La carga se interrumpió y los permisos de contacto de la fila no coinciden con los del cliente. Revísalos en su ficha.',
  severity: 'warning',
};

/** The writer saves the permissions after the address: they may fail on their own. */
const CONSENTS_FAILED: ImportRowIssue = {
  field: 'contact_consent',
  code: 'consent_not_saved',
  message: 'Los permisos de contacto de la fila no se pudieron guardar. Revísalos en la ficha del cliente.',
  severity: 'warning',
};

/** Customers (writer `CustomersBulkService.uploadCustomers`). */
export class CustomersImportTarget extends MatchedPartyImportTarget<CustomersImportTargetAdapter> {
  override readonly maxRowsPerPage = PERSON_ROWS_PER_PAGE;

  /** Customers whose name, phone or email changed, or that joined the store, by run: announced once the page is saved. */
  private readonly changedContacts = new Map<string, Set<number>>();

  /** Customers a cut page created and «Continuar» recognised, by load: their item is saved with the page. */
  private readonly recognised = new WeakMap<ApplyCtx['snapshot'], Set<number>>();

  private readonly existing: CustomersExistingWriter;

  constructor(
    adapter: CustomersImportTargetAdapter,
    private readonly customers?: CustomersChoiceService,
  ) {
    super(adapter);
    this.existing = new CustomersExistingWriter(
      {
        document: CUSTOMER_DOCUMENT,
        tracked: adapter.trackedColumns,
        rowDocument,
        withPerson: withCustomerPerson,
        otherStoreCustomer: (row, ctx) => adapter.otherStoreCustomer(row, ctx),
      },
      customers,
    );
  }

  homonymOf(data: Record<string, unknown>): ImportHomonym {
    return this.adapter.homonymOf(data);
  }

  /** Another address: the writer adds it to the customer the first row creates. */
  repeatedAdds(data: Record<string, unknown>): { record: string; adds: string } | null {
    const [record, adds] = [customerDocumentKey(data), addressPlace(data)];
    return record !== null && adds !== null ? { record, adds } : null;
  }

  planExisting(rows: ImportChosenRow[], scope: ImportChosenScope, ctx: ApplyCtx) {
    return this.existing.plan(rows, scope, ctx);
  }

  async applyExisting(rows: ImportChosenRow[], scope: ImportChosenScope, ctx: ApplyCtx): Promise<ImportApplyRowResult[]> {
    this.assertTenant(ctx);
    const away = rows.filter((row) => row.matched_by === IMPORT_MATCHED_OTHER_STORE);
    const own = rows.filter((row) => row.matched_by !== IMPORT_MATCHED_OTHER_STORE);
    const results = await writeChosenRows(own.map((row) => [row]), ctx, this.existing.writer(scope, ctx));
    for (const row of away) results.push(await this.existing.link(row, ctx));
    const changed = results.flatMap((result) => (result.status === 'updated' && result.entity_id ? [result.entity_id] : []));
    if (changed.length > 0) {
      const pending = this.changedContacts.get(ctx.run_public_id) ?? new Set<number>();
      changed.forEach((id) => pending.add(id));
      this.changedContacts.set(ctx.run_public_id, pending);
    }
    return results;
  }

  /** The conversations of the store learn the new name or phone, as when a person edits the customer. */
  async afterCommit(runPublicId: string, snapshot: { store_id: number }): Promise<void> {
    const changed = this.changedContacts.get(runPublicId);
    this.changedContacts.delete(runPublicId);
    for (const id of changed ?? []) this.customers?.announceContactChange(snapshot.store_id, id);
  }

  /**
   * The writer splits and capitalises the names, drops the ones that are not
   * of the person type and saves the address and the permissions after the
   * customer: the names count as one and everything else of the row has to be
   * there. The type of document goes with its number, which is compared with
   * it. A row with only a document has no name to compare.
   */
  protected async wholeRecords(matched: InterruptedRows['matched'], ctx: ApplyCtx): Promise<Set<number>> {
    if (matched.length === 0) return new Set();
    const details = await this.adapter.describeExisting(
      matched.map(({ row, record_id }) => ({ id: row.id, existing_id: record_id, data: row.data })),
      ctx,
    );
    const records = await this.savedCustomers(matched.map(({ record_id }) => record_id), ctx);
    return new Set(
      matched.flatMap(({ row, record_id }) => {
        const record = records.get(record_id);
        const changes = details.get(row.id)?.changes;
        if (!record || !changes || !isWhole(changes, ['first_name', 'last_name', 'full_name', 'legal_name', 'document_type'])) return [];
        const [names, stored] = [customerNames(row.data), customerNames(record)];
        if (names.length > 0 && !names.some((name) => stored.includes(name))) return [];
        const document = canonicalPartyDocument(row.data, CUSTOMER_DOCUMENT, 'by_person_type');
        if (document.type === 'NIT' && document.expectedDv !== record.verification_digit) return [];
        // As the writer saved it: «Persona jurídica» is `JURIDICA`, and so is a NIT without a type.
        const person = nameKey(withCustomerPerson(row).data.person_type);
        if (person && person !== nameKey(record.person_type)) return [];
        if (!savedConsents(row.data, record)) return [];
        // Half an address was never saved: it is not something missing.
        return isEmptyValue(row.data.address_line_1) || hasIncompleteAddress(row.data, CUSTOMER_ADDRESS) || record.addresses.some((address) => savedAddress(row.data, address, 'whole')) ? [row.id] : [];
      }),
    );
  }

  /**
   * Besides the customers the page created, the rows that only add another
   * address to a customer this run had already created: their record is not of
   * the page, so without this they would come out as «Ya existe» (u6-26).
   */
  override async adoptCreated(interrupted: InterruptedRows, ctx: ApplyCtx): Promise<AdoptedRows> {
    const out = await super.adoptCreated(interrupted, ctx);
    const created = this.recognised.get(ctx.snapshot) ?? new Set<number>();
    for (const answer of out.values()) if (answer?.entity_id) created.add(answer.entity_id);
    this.recognised.set(ctx.snapshot, created);
    const rows = interrupted.unmatched.filter((row) => !isEmptyValue(row.data.address_line_1) && !hasIncompleteAddress(row.data, CUSTOMER_ADDRESS));
    if (rows.length === 0) return out;
    const owners = await this.adapter.customersOfRun(rows, interrupted.matched.map(({ record_id }) => record_id), ctx);
    const records = await this.savedCustomers([...owners.values()], ctx);
    const repeated = await this.adapter.addressesBefore(rows, ctx);
    for (const row of rows) {
      const record = records.get(owners.get(row.id) ?? 0);
      // The address of an earlier row was already there: the writer says so.
      if (!record || repeated.has(row.id) || !record.addresses.some((address) => savedAddress(row.data, address, 'place'))) continue;
      const whole = savedConsents(row.data, record) && record.addresses.some((address) => savedAddress(row.data, address, 'whole'));
      out.set(row.id, whole ? { row_id: BigInt(row.id), status: 'updated', entity_id: record.id } : null);
    }
    return out;
  }

  /**
   * Of an active customer the writer changes no column, so the mark keeps what
   * tells what the page adds to it: the last ids there were before it.
   */
  async originalsOf(rows: ImportStagingRow[], ctx: ApplyCtx): Promise<ImportOriginals> {
    const ids = rows.flatMap((row) => (row.existing_id ? [Number(row.existing_id)] : []));
    const before = (await this.snapshotBefore(ids, [], ctx)) as Record<number, Record<string, unknown>>;
    return { [this.key]: before, ...startsToOriginals(await customerStarts(ids, ctx)) };
  }

  /**
   * The writer saves the link with the store and the address together, and the
   * permissions afterwards. What the page added since its mark gives the item
   * its effects, as when it is written in one go; nothing added = not written.
   */
  override async adoptUpdated(rows: InterruptedUpdates, originals: ImportOriginals, ctx: ApplyCtx): Promise<AdoptedRows> {
    this.assertTenant(ctx);
    // Of an inactive customer the page only changes its state.
    const inactive = (id: number) => originals[this.key]?.[id] !== undefined;
    const out = await super.adoptUpdated(rows.filter(({ record_id }) => inactive(record_id)), originals, ctx);
    const own = rows.filter(({ record_id }) => !inactive(record_id));
    const starts = new Map<number, CustomerStart>();
    for (const { row, record_id } of own) {
      const start = startOf(originals, record_id);
      if (start) starts.set(record_id, start);
      else out.set(row.id, null);
    }
    const records = await this.savedCustomers([...starts.keys()], ctx);
    const traces = await CustomerTraces.read(starts, ctx);
    const linked = new Set<number>();
    /** Rows whose address is nowhere: not written, or moved by somebody to another street or city. */
    const missing: typeof own = [];
    for (const { row, record_id } of own) {
      const start = starts.get(record_id);
      if (!start) continue;
      const record = records.get(record_id);
      if (!record) {
        // It was not here before the page either: nothing was written.
        if (start.linked) out.set(row.id, null);
        continue;
      }
      const { effects, address } = traces.take(record_id, row.data);
      const links = !start.linked && !linked.has(record_id);
      const nowhere = address === 'none' && !record.addresses.some((saved) => savedAddress(row.data, saved, 'place'));
      if (nowhere && customerAddressOf(row.data)) missing.push({ row, record_id });
      // Linked without the address of the row, nor one it already had: somebody else brought it.
      const alone = links && nowhere;
      if (address === 'changed' || alone) out.set(row.id, null);
      else if (links || effects.length > 0) {
        if (links) linked.add(record_id);
        const result: ImportApplyRowResult = {
          row_id: BigInt(row.id),
          status: 'updated',
          entity_id: record_id,
          ...(links ? { item_action: 'linked' as const } : {}),
          effects,
          ...(savedConsents(row.data, record) ? {} : { notices: [CONSENTS_NOT_SAVED] }),
        };
        out.set(row.id, result);
      }
    }
    for (const { row, record_id } of missing) if (traces.left(record_id).length > 0) out.set(row.id, null);
    return out;
  }

  /**
   * Of `ids`, the customers this run created: what else it gives them goes
   * with their own item. One a cut attempt of this page created has none yet.
   */
  private async createdByRun(ids: readonly number[], page: CustomersPage, ctx: ApplyCtx): Promise<Set<number>> {
    if (ids.length === 0) return new Set();
    const { run_id, store_id } = ctx.snapshot;
    const found = await ctx.tx.import_run_items.findMany({
      where: { run_id, store_id, entity: this.key, action: 'created', entity_id: { in: [...ids] } },
      select: { entity_id: true },
    });
    const unknown = page.retried ? ids.filter((id) => !page.known(id)) : [];
    const cut = await createdInWindow(ctx.tx as unknown as ExistingRawClient, ctx, 'customers', unknown, page.attempts);
    return new Set([...found.flatMap(({ entity_id }) => entity_id ?? []), ...cut]);
  }

  private async savedCustomers(ids: readonly number[], ctx: ApplyCtx): Promise<Map<number, SavedCustomer>> {
    if (ids.length === 0) return new Map();
    const { store_id, organization_id } = ctx.snapshot;
    const records = await ctx.tx.users.findMany({
      where: { id: { in: [...new Set(ids)] }, organization_id, store_users: { some: { store_id } } },
      select: savedCustomerSelect(store_id),
    });
    return new Map((records as unknown as SavedCustomer[]).map((record) => [record.id, record]));
  }

  /**
   * Rows that bring another address of a customer of the same page go after
   * it: the dry run rejects a document it sees twice in one call.
   */
  protected async write(
    rows: ImportStagingRow[],
    options: PageOptions,
    ctx: ApplyCtx,
    results: RowResults,
  ): Promise<void> {
    const asSaved = rows.map((row) => withoutIncompleteAddress(row, CUSTOMER_ADDRESS));
    const page = await this.openPage(asSaved, ctx);
    for (const [index, batch] of customerBatches(asSaved).entries()) {
      if (index > 0 && this.outOfTime(ctx)) this.leaveForRetry(batch, results);
      else await this.writeBatch(batch, options, ctx, results, page);
    }
    if (page.retried) await this.claimMoved(rows, ctx, results, page);
  }

  /**
   * Somebody moved to another street or city the address a cut attempt had
   * added, so the writer has just added it again. The first one goes with the
   * row too: the undo finds it changed and leaves the customer as it is.
   */
  private async claimMoved(rows: readonly ImportStagingRow[], ctx: ApplyCtx, results: RowResults, page: CustomersPage): Promise<void> {
    const traces = await CustomerTraces.read(page.starts, ctx, page.effects);
    const done = new Set<number>();
    for (const result of rows.flatMap((row) => results.get(row.id) ?? [])) {
      const id = result.entity_id;
      if (!id || done.has(id) || !result.effects?.some((effect) => effect.ref_table === ADDRESS_TABLE)) continue;
      done.add(id);
      result.effects = [...result.effects, ...traces.left(id)];
    }
  }

  /** How the customers of `rows` were before the first attempt of the page. */
  private async openPage(rows: readonly ImportStagingRow[], ctx: ApplyCtx): Promise<CustomersPage> {
    const originals = (ctx as Partial<ImportApplyPageCtx>).options?.originals;
    const now = await customerStarts([...rows.flatMap((row) => (row.existing_id ? [Number(row.existing_id)] : [])), 0], ctx);
    const { user_id } = await this.watermark(ctx);
    const attempts = await pageAttempts(rows[0].table_id, ctx);
    return {
      startOf: (id) => startOf(originals, id) ?? now.get(id) ?? { ...(now.get(0) as CustomerStart), linked: true },
      known: (id) => startOf(originals, id) !== null,
      user_id,
      attempts,
      retried: attempts.length > 1,
      starts: new Map(),
      linked: new Set(),
      effects: [],
    };
  }

  private async writeBatch(
    rows: ImportStagingRow[],
    options: PageOptions,
    ctx: ApplyCtx,
    results: RowResults,
    page: CustomersPage,
  ): Promise<void> {
    // Canonical document: the form customers are stored in and matched by.
    const { ready } = await this.prepare(
      rows.map((row) => withCustomerPerson(withCanonicalDocument(row, CUSTOMER_DOCUMENT, 'by_person_type'))),
      options,
      ctx,
      results,
    );
    if (ready.length === 0) return;
    // The legacy dry run does not map the contact permissions the writer takes,
    // and takes every NIT for a company, also the one of a natural person.
    for (const { row, prepared } of ready) {
      if (row.data.person_type === 'NATURAL') prepared.data.person_type = 'NATURAL';
      for (const field of ['contact_consent', 'smart_ads_consent']) {
        if (!isEmptyValue(row.data[field])) {
          prepared.data[field] = cellText(row.data[field]);
        }
      }
    }
    const before = await this.watermark(ctx);
    const written = await this.callApply(ready, ctx, results);
    /** Customers the writer did not name, by row: already there before the page, and found by their document. */
    const unnamed = new Map<number, number>();
    for (const { row, prepared } of ready) {
      const result = written.get(prepared.row_number);
      if (result?.status !== 'skipped' || result.id || row.existing_id) continue;
      const id = await this.adapter.customerOfDocument(row, ctx);
      if (id !== null && id <= page.user_id) unnamed.set(row.id, id);
    }
    const customerOf = (row: ImportStagingRow, result: BulkImportApplyRowResult | undefined): number | null =>
      result?.id ?? row.existing_id ?? unnamed.get(row.id) ?? null;
    const linked = await this.linkedSince(
      ready.flatMap(({ row, prepared }) => {
        const id = customerOf(row, written.get(prepared.row_number));
        return id ? [id] : [];
      }),
      before.link_id,
      ctx,
    );
    const touched = ready.flatMap(({ row, prepared }) => {
      const result = written.get(prepared.row_number);
      const id = result && result.status !== 'failed' && result.status !== 'created' ? customerOf(row, result) : null;
      return id && id <= page.user_id ? [Number(id)] : [];
    });
    const ofRun = await this.createdByRun(touched, page, ctx);
    const starts = new Map(touched.filter((id) => !ofRun.has(id)).map((id) => [id, page.startOf(id)]));
    starts.forEach((start, id) => page.starts.set(id, start));
    const traces = await CustomerTraces.read(starts, ctx, page.effects);
    const withoutConsents = await this.consentsNotSaved(
      ready.flatMap(({ row, prepared }) => {
        const result = written.get(prepared.row_number);
        const id = result?.status === 'skipped' ? (row.existing_id ?? unnamed.get(row.id)) : undefined;
        return id ? [{ row, customer_id: Number(id) }] : [];
      }),
      ctx,
    );
    const reported = new Set<number>();
    for (const { row, prepared } of ready) {
      const result = written.get(prepared.row_number);
      if (!result) continue;
      const row_id = BigInt(row.id);
      if (result.status === 'failed') {
        results.set(row.id, [
          rowError(row, result.code ?? 'writer_rejected', result.message ?? 'No se pudo guardar el cliente.'),
        ]);
        continue;
      }
      // `skipped` also covers «created, but its address failed».
      const created =
        result.status === 'created'
          ? (result.id ?? null)
          : result.status === 'skipped'
            ? await this.customerCreatedFor(row, before.user_id, ctx)
            : null;
      if (created !== null) {
        reported.add(created);
        results.set(row.id, [
          {
            row_id,
            status: 'created',
            entity_id: created,
            ...(result.status === 'skipped' && result.message
              ? { warnings: [result.message] }
              : {}),
          },
        ]);
        continue;
      }
      const id = customerOf(row, result);
      const out: PartyApplyRowResult[] = [];
      const start = id === null ? undefined : starts.get(id);
      // The address and the permissions are not columns of the customer: without
      // their effects the undo would leave them there (u6-35).
      const { effects } = id !== null && start ? traces.take(id, row.data) : { effects: [] };
      page.effects.push(...effects);
      const added = effects.length > 0 ? { effects } : {};
      // The link of a customer this page created goes with its own item. One a
      // cut attempt made is not seen after it: the start of the page tells it.
      const links = id !== null && !reported.has(id) && (linked.has(id) || (page.retried && start?.linked === false && !page.linked.has(id)));
      if (id !== null && links) {
        reported.add(id);
        page.linked.add(id);
        out.push({ row_id, status: 'updated', entity_id: id, item_action: 'linked', ...added });
      }
      const said = {
        ...(result.status === 'skipped' && result.message ? { warnings: [result.message] } : {}),
        ...(withoutConsents.has(row.id) ? { notices: [CONSENTS_FAILED] } : {}),
      };
      // Another row of a customer the cut attempt created and «Continuar»
      // recognised: what was adopted is saved before this answer (u5-32), and its item is the one of the creation.
      const creation = id !== null && this.recognised.get(ctx.snapshot)?.has(id) ? { item_action: 'created' as const } : {};
      out.push(
        id !== null && (result.status === 'updated' || (effects.length > 0 && !links))
          ? { row_id, status: 'updated', entity_id: id, ...creation, ...(links ? {} : added), ...said }
          : { row_id, status: 'skipped', ...said },
      );
      results.set(row.id, out);
    }
  }

  /** Rows whose permissions are not the ones of the customer after the writer answered with a warning. */
  private async consentsNotSaved(rows: readonly { row: ImportStagingRow; customer_id: number }[], ctx: ApplyCtx): Promise<Set<number>> {
    const asking = rows.filter(({ row }) => Object.values(consentCells(row.data)).some((value) => value !== undefined));
    const records = await this.savedCustomers(asking.map(({ customer_id }) => customer_id), ctx);
    return new Set(
      asking.flatMap(({ row, customer_id }) => {
        const record = records.get(customer_id);
        return record && !savedConsents(row.data, record) ? [row.id] : [];
      }),
    );
  }
}

/** Suppliers (writer `SuppliersService.create` / `update`). */
export class SuppliersImportTarget extends MatchedPartyImportTarget<SuppliersImportTargetAdapter> {
  private readonly existing = new SuppliersExistingWriter({
    document: SUPPLIER_DOCUMENT,
    tracked: this.adapter.trackedColumns,
    documentOf: supplierDocument,
    normalize: async (rows, ctx) => {
      if (rows.length === 0) return new Map();
      const { output } = await this.prepare([...rows], { movement: 'upsert' }, ctx, new Map());
      const byNumber = new Map(output?.rows.map(({ row_number, data }) => [row_number, data as Record<string, unknown>] as const));
      return new Map(rows.map((row, index) => [row.id, byNumber.get(index + 1) ?? {}]));
    },
  });

  planExisting(rows: ImportChosenRow[], scope: ImportChosenScope, ctx: ApplyCtx) {
    return this.existing.plan(rows, scope, ctx);
  }

  async applyExisting(rows: ImportChosenRow[], scope: ImportChosenScope, ctx: ApplyCtx): Promise<ImportApplyRowResult[]> {
    this.assertTenant(ctx);
    return writeChosenRows(rows.map((row) => [row]), ctx, await this.existing.writer(rows, scope, ctx));
  }

  protected override bringsState(data: Record<string, unknown>): boolean {
    return !isEmptyValue(data.state);
  }

  /** The code may come from the NIT, row by row: no column of its own is needed. */
  headerCoveredFields(): readonly string[] {
    return this.derivedFields;
  }

  /**
   * Compared with what the writer's own dry run makes of the row («5.0» days
   * are 5, «Bienes» is `goods`), not with its cells. The writer creates the
   * supplier and its address together.
   */
  protected async wholeRecords(matched: InterruptedRows['matched'], ctx: ApplyCtx): Promise<Set<number>> {
    const { whole, unsaved } = await this.updatedRecords(matched, ctx);
    return new Set([...whole].filter((id) => !unsaved.has(id)));
  }

  /** Of a supplier the store had, the address goes after the writer, in the page: a cut one never saved it. */
  protected override async updatedRecords(matched: InterruptedUpdates, ctx: ApplyCtx): Promise<{ whole: Set<number>; unsaved: Map<number, ImportRowIssue> }> {
    const whole = new Set<number>();
    const unsaved = new Map<number, ImportRowIssue>();
    if (matched.length === 0) return { whole, unsaved };
    const { store_id, organization_id } = ctx.snapshot;
    const { output } = await this.prepare(
      matched.map(({ row }) => withoutIncompleteAddress(row, SUPPLIER_ADDRESS)),
      { movement: 'create' },
      ctx,
      new Map(),
      { recognising: true },
    );
    const sent = new Map(output?.rows.map(({ row_number, data }) => [row_number, data] as const));
    const records = await ctx.tx.suppliers.findMany({
      where: { id: { in: matched.map(({ record_id }) => record_id) }, organization_id, OR: [{ store_id: null }, { store_id }] },
      include: { addresses: true },
    });
    const byId = new Map(records.map((record) => [record.id, record]));
    const has = (saved: object | null | undefined, values: object): boolean =>
      !!saved &&
      Object.entries(values).every(([key, value]) => value === undefined || nameKey((saved as Record<string, unknown>)[key]) === nameKey(value));
    for (const [index, { row, record_id }] of matched.entries()) {
      const data = sent.get(index + 1);
      if (!data) continue;
      const { address, ...fields } = data as { address?: object };
      const record = byId.get(record_id);
      if (has(record, fields)) whole.add(row.id);
      if (address && !has(record?.addresses, address)) unsaved.set(row.id, ADDRESS_NOT_SAVED);
    }
    return { whole, unsaved };
  }

  protected async write(
    rows: ImportStagingRow[],
    options: PageOptions,
    ctx: ApplyCtx,
    results: RowResults,
  ): Promise<void> {
    const { ready } = await this.prepare(
      rows.map((row) => withoutIncompleteAddress(row, SUPPLIER_ADDRESS)),
      options,
      ctx,
      results,
    );
    // The writer resolves the supplier again by code. When it is not the one
    // of the preview there is no `before` to restore: back to «Revisar» (D2).
    const same = ready.filter(({ row, prepared }) => {
      if ((prepared.existing_id ?? null) === (row.existing_id ?? null)) return true;
      results.set(row.id, [
        rowError(
          row,
          PARTY_CHANGED_SINCE_PREVIEW_CODE,
          'Este proveedor cambió después de la revisión. Vuelve a Revisar esta fila.',
          'code',
        ),
      ]);
      return false;
    });
    // The writer edits the address of a supplier where it is, and nothing would
    // give the previous one back: it only gets the address of the new ones.
    const addresses = new Map<number, WrittenAddress>();
    const writable = same.filter(({ row, prepared }) => {
      const address = prepared.existing_id ? supplierAddressOf(row.data) : null;
      if (!address) return true;
      const tooLong = supplierAddressTooLong(address);
      if (tooLong) {
        results.set(row.id, [rowError(row, 'writer_rejected', tooLong.message, tooLong.field)]);
        return false;
      }
      addresses.set(row.id, address);
      delete (prepared.data as { address?: unknown }).address;
      return true;
    });
    if (writable.length === 0) return;
    const written = await this.callApply(writable, ctx, results);
    // After the writer: it commits on its own and would wait for a supplier this page holds.
    const effects = await this.moveSuppliers(
      writable.flatMap(({ row, prepared }) => {
        const address = addresses.get(row.id);
        const result = written.get(prepared.row_number);
        return address && result?.status === 'updated' && result.id ? [{ row_id: row.id, supplier_id: Number(result.id), address }] : [];
      }),
      ctx,
    );
    for (const { row, prepared } of writable) {
      const result = written.get(prepared.row_number);
      if (!result) continue;
      const effect = effects.get(row.id);
      results.set(row.id, [
        (result.status === 'created' || result.status === 'updated') && result.id
          ? { row_id: BigInt(row.id), status: result.status, entity_id: result.id, ...(effect ? { effects: [effect] } : {}) }
          : rowError(row, result.code ?? 'writer_rejected', result.message ?? 'No se pudo guardar el proveedor.'),
      ]);
    }
  }

  /** Another address for each supplier whose row brings one it does not have, by row; of two rows of one supplier, the last. */
  private async moveSuppliers(wanted: readonly { row_id: number; supplier_id: number; address: WrittenAddress }[], ctx: ApplyCtx): Promise<Map<number, ImportApplyRowEffect>> {
    const out = new Map<number, ImportApplyRowEffect>();
    const last = new Map(wanted.map((move) => [move.supplier_id, move]));
    for (const { row_id, supplier_id, address } of await suppliersToMove([...last.values()], ctx)) out.set(row_id, await moveSupplier(supplier_id, address, ctx));
    return out;
  }
}

const ADDRESS_NOT_SAVED: ImportRowIssue = {
  field: SUPPLIER_ADDRESS.line,
  code: 'interrupted_address',
  message: 'La carga se interrumpió antes de guardar la dirección de la fila: el proveedor conserva la que tenía. Escríbela en su ficha si la necesitas.',
  severity: 'warning',
};

/** What the page made besides the memberships. */
interface MembershipCollaterals {
  plans: ReadonlySet<number>;
  customers: ReadonlySet<number>;
  /** Customers the store already had in another store and the page linked. */
  links: ReadonlySet<number>;
}

/** A membership made while the page ran. */
interface MembershipLeft {
  id: number;
  customer_id: number;
  plan_id: number;
  plan_name: string;
  period_start: string | null;
  period_end: string | null;
  first_name: string | null;
  last_name: string | null;
  legal_name: string | null;
  document_number: string | null;
  email: string | null;
  phone: string | null;
}

/** Email the writer makes up for a member without one (`commitRoster`). */
const MEMBER_WITHOUT_EMAIL = '@noemail.local';

const documentLetters = (value: unknown): string => String(value ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');

/** `true` when the membership is of the person of the row, by the data the writer looks for them. */
function isMemberOf(data: Record<string, unknown>, member: MembershipLeft): boolean {
  const document = documentLetters(data.document_number);
  const email = String(data.email ?? '').trim().toLowerCase();
  if (document && document === documentLetters(member.document_number)) return true;
  if (email) return email === String(member.email ?? '').toLowerCase();
  if (document || !member.email?.endsWith(MEMBER_WITHOUT_EMAIL)) return false;
  const names = customerNames(data);
  return phoneKey(member.phone) === phoneKey(data.phone) && customerNames(member).some((name) => names.includes(name));
}

/** A plan is of every member that has it: undoing one row must not take it (§9.5). */
const planGroup = (planId: number): string => `ref:membership_plans:${planId}`;

const hashed = (after: object | undefined): { after: Record<string, unknown> | null; after_hash: string | null } => ({
  after: (after as Record<string, unknown> | undefined) ?? null,
  after_hash: after ? computeImportAfterHash(after as Record<string, unknown>, Object.keys(after)) : null,
});

/** Day of a date cell (`YYYY-MM-DD`), or `null`. */
function cellDate(value: unknown): string | null {
  if (isEmptyValue(value)) return null;
  const found = /^\d{4}-\d{2}-\d{2}/.exec(value instanceof Date ? value.toISOString() : String(value).trim());
  return found ? found[0] : null;
}

/** `result` with the plan, the member and the link a cut page had already made for it. */
function withCollaterals(result: MembershipsApplyRowResult, customer: unknown, left: MembershipCollaterals): MembershipsApplyRowResult {
  const id = Number(customer);
  return {
    ...result,
    ...(result.plan_id && left.plans.has(result.plan_id) ? { plan_created: true } : {}),
    ...(left.customers.has(id)
      ? { customer_id: id, customer_created: true }
      : left.links.has(id)
        ? { customer_id: id, customer_linked: true }
        : {}),
  };
}

/** Members (writer `MemberBulkScannerService.commitRoster`). */
export class MembershipsImportTarget extends PartyImportTarget<MembershipsImportTargetAdapter> implements ImportAdoptionHook {
  override readonly maxRowsPerPage = PERSON_ROWS_PER_PAGE;

  /**
   * The undo engine asks THIS handler, the registered one: without the hook it
   * takes every membership of the run as a user of every plan and customer.
   */
  revertReferences(items: ImportRunItem[], ctx: Pick<RevertCtx, 'tx'>): Promise<RevertItemReference[]> {
    return this.adapter.revertReferences(items, ctx);
  }

  protected async write(
    rows: ImportStagingRow[],
    options: PageOptions,
    ctx: ApplyCtx,
    results: RowResults,
  ): Promise<void> {
    const { ready, output } = await this.prepare(rows, options, ctx, results);
    if (ready.length === 0) return;
    const plans = (output?.handler_meta?.commit_plans ?? []) as CommitPlanDto[];
    const codes = await this.planCodes(ctx);
    const before = await this.watermark(ctx);
    const left = await this.leftByCutPage(ready, plans, ctx);
    const planOf = ({ prepared }: { prepared: BulkPreparedRow }): number =>
      Number(prepared.data.plan_ref_index);
    // One call per plan: the writer creates the plans of a call all or
    // nothing, so a rejected plan would fail the rows of the other plans.
    for (const ref of [...new Set(ready.map(planOf))]) {
      const group = ready.filter((entry) => planOf(entry) === ref);
      const plan = plans.find((candidate) => candidate.ref_index === ref);
      const code = plan?.status === 'new' ? nextPlanCode(plan.name, codes) : undefined;
      const written = await this.callApply(group, ctx, results, (previous) => {
        if (!plan) return { commit_plans: [] };
        if (plan.status !== 'new') return { commit_plans: [plan] };
        // The first chunk created the plan: the next ones reuse it.
        const planId = [...(previous.values() as Iterable<MembershipsApplyRowResult>)].find(
          (result) => result.plan_id,
        )?.plan_id;
        return {
          commit_plans: [
            planId
              ? { ...plan, status: 'existing', plan_id: planId }
              : { ...plan, code },
          ],
        };
      });
      await this.collect(group, written, before, left, ctx, results);
    }
  }

  /**
   * Results of a group: per row, first what the writer created besides the
   * membership (plan, customer, link), then the membership, so the undo in
   * reverse order withdraws the membership first.
   */
  private async collect(
    group: { row: ImportStagingRow; prepared: BulkPreparedRow }[],
    written: ReadonlyMap<number, MembershipsApplyRowResult>,
    before: { user_id: number; profile_id: number },
    left: MembershipCollaterals,
    ctx: ApplyCtx,
    results: RowResults,
  ): Promise<void> {
    const outcomes: { row: ImportStagingRow; result: MembershipsApplyRowResult }[] = [];
    for (const { row, prepared } of group) {
      let result = written.get(prepared.row_number);
      if (!result) continue;
      if (result.status === 'failed' && prepared.data.existing_customer_id == null) {
        // The customer goes before the membership: it may exist without it.
        const id = await this.customerCreatedFor(row, before.user_id, ctx);
        if (id !== null) result = { ...result, customer_id: id, customer_created: true };
      }
      result = withCollaterals(result, prepared.data.existing_customer_id, left);
      outcomes.push({ row, result });
    }
    const planIds = outcomes.flatMap(({ result }) =>
      result.plan_created && result.plan_id ? [result.plan_id] : [],
    );
    const planAfter = await this.adapter.captureCollateralAfter(
      'membership_plans',
      planIds,
      ctx,
    );
    const profiles = await this.profilesSince(
      outcomes.flatMap(({ result }) => (result.customer_id ? [result.customer_id] : [])),
      before.profile_id,
      ctx,
    );
    const seen = new Set<string>();
    for (const { row, result } of outcomes) {
      const row_id = BigInt(row.id);
      const out: PartyApplyRowResult[] = [];
      for (const item of membershipCollateralItems(result)) {
        const key = `${item.entity}:${item.entity_id}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const after = item.entity === 'membership_plans' ? planAfter[item.entity_id] : undefined;
        out.push({
          row_id,
          status: item.action === 'created' ? 'created' : 'updated',
          entity: item.entity,
          entity_id: item.entity_id,
          item_action: item.action,
          // Shared by every member of the plan: undoing one row must not take
          // it, and with it the memberships of the others (§9.5).
          ...(item.entity === 'membership_plans' ? { group_key: planGroup(item.entity_id) } : {}),
          ...(after
            ? {
                items: [
                  {
                    entity: item.entity,
                    entity_id: item.entity_id,
                    action: 'created' as const,
                    before: null,
                    ...after,
                  },
                ],
              }
            : {}),
        });
      }
      if ((result.status === 'created' || result.status === 'updated') && result.id) {
        const profile = result.customer_id ? profiles.get(result.customer_id) : undefined;
        const effects: ImportApplyRowEffect[] =
          profile === undefined
            ? []
            : [{ kind: 'relation_link', ref_table: MEMBER_PROFILE_TABLE, ref_id: profile }];
        // The writer says `updated` when the member existed; the record of
        // this target, the membership, is always new.
        out.push({
          row_id,
          status: 'created',
          entity_id: result.id,
          ...(effects.length > 0 ? { effects } : {}),
        });
      } else if (result.status === 'skipped') {
        out.push({ row_id, status: 'skipped' });
      } else {
        out.push(
          rowError(row, result.code ?? 'writer_rejected', result.message ?? 'No se pudo registrar el socio.'),
        );
      }
      results.set(row.id, out);
    }
  }

  /**
   * Plans, customers and links an earlier attempt of the page made before it
   * was cut: the writer finds them there, and without this they would stay
   * out of the import and of its undo.
   */
  private async leftByCutPage(
    ready: readonly { row: ImportStagingRow; prepared: BulkPreparedRow }[],
    plans: readonly CommitPlanDto[],
    ctx: ApplyCtx,
  ): Promise<MembershipCollaterals> {
    const attempts = await pageAttempts(ready[0].row.table_id, ctx);
    if (attempts.length < 2) return { plans: new Set(), customers: new Set(), links: new Set() };
    return this.collateralsOf(
      plans.flatMap((plan) => (plan.status === 'existing' && plan.plan_id ? [plan.plan_id] : [])),
      ready.flatMap(({ prepared }) => (prepared.data.existing_customer_id == null ? [] : [Number(prepared.data.existing_customer_id)])),
      (entity, ids) => createdInWindow(ctx.tx as unknown as ExistingRawClient, ctx, entity, ids, attempts),
      ctx,
    );
  }

  /** Of `planIds` and `customerIds`, the ones the page made or brought to the store. */
  private async collateralsOf(
    planIds: readonly number[],
    customerIds: readonly number[],
    createdByPage: InterruptedRows['createdByPage'],
    ctx: ApplyCtx,
  ): Promise<MembershipCollaterals> {
    const links = customerIds.length
      ? await ctx.tx.store_users.findMany({
          where: { store_id: ctx.snapshot.store_id, user_id: { in: [...new Set(customerIds)] } },
          select: { id: true, user_id: true },
        })
      : [];
    const made = await createdByPage('store_users', links.map((link) => link.id));
    return {
      plans: await createdByPage('membership_plans', [...new Set(planIds)]),
      customers: await createdByPage('customers', [...new Set(customerIds)]),
      links: new Set(links.filter((link) => made.has(link.id)).map((link) => link.user_id)),
    };
  }

  /**
   * Memberships an interrupted page created (§13.4). One has no key of its
   * own, so it is told by its member (document, then email; without them, the
   * name and the phone of a member the page created), its plan and its dates.
   * The plan, the member and the link the page made go with it, as when it is
   * written in one go.
   */
  async adoptCreated({ unmatched, createdByPage, attempts }: InterruptedRows, ctx: ApplyCtx): Promise<AdoptedRows> {
    const out: AdoptedRows = new Map();
    if (unmatched.length === 0) return out;
    this.assertTenant(ctx);
    const found = await this.membershipsDuring(attempts, ctx);
    const own = await createdByPage('memberships', found.map((membership) => membership.id));
    const free = new Set(found.filter((membership) => own.has(membership.id)));
    const taken = new Map<number, MembershipLeft>();
    for (const row of unmatched) {
      const mine = [...free].filter((membership) => isMemberOf(row.data, membership));
      const membership = mine.find((m) => nameKey(m.plan_name) === nameKey(row.data.plan_name)) ?? mine[0];
      if (membership) {
        free.delete(membership);
        taken.set(row.id, membership);
      } else if (isEmptyValue(row.data.document_number) && isEmptyValue(row.data.email) && (await this.memberLeft(row, createdByPage, ctx))) {
        // The page made the member and not the membership, and nothing tells
        // the writer that the member is there: it would make another one.
        out.set(row.id, null);
      }
    }
    const members = [...taken.values()];
    if (members.length === 0) return out;
    const left = await this.collateralsOf(members.map((m) => m.plan_id), members.map((m) => m.customer_id), createdByPage, ctx);
    const planAfter = await this.adapter.captureCollateralAfter('membership_plans', [...left.plans], ctx);
    const tracked = await this.adapter.captureAfter(members.map((m) => m.id), [...this.adapter.trackedColumns], ctx);
    const profiles = await ctx.tx.membership_profiles.findMany({
      where: { store_id: ctx.snapshot.store_id, customer_id: { in: members.map((m) => m.customer_id) } },
      select: { id: true, customer_id: true, medical_notes: true },
    });
    const madeProfiles = await createdByPage('membership_profiles', profiles.map((profile) => profile.id));
    const people = await this.customersAfter([...left.customers, ...left.links], ctx);
    const seen = new Set<string>();
    for (const [rowId, membership] of taken) {
      const row = unmatched.find((candidate) => candidate.id === rowId) as ImportMatchRow;
      const profile = profiles.find((candidate) => candidate.customer_id === membership.customer_id);
      const [start, end] = [cellDate(row.data.start_date), cellDate(row.data.end_date)];
      const whole =
        nameKey(membership.plan_name) === nameKey(row.data.plan_name) &&
        (start === null || start === membership.period_start) &&
        (end === null || end === membership.period_end) &&
        // Without a profile the notes of the row were left unsaved.
        (isEmptyValue(row.data.notes) || profile !== undefined);
      if (!whole) {
        out.set(rowId, null);
        continue;
      }
      const result = withCollaterals({ row: row.row_number, status: 'created', id: membership.id, plan_id: membership.plan_id }, membership.customer_id, left);
      // The effects go with the first item, and the profile is of the membership.
      const items: (ImportApplyRowItem & { group_key?: string })[] = [
        { entity: this.key, entity_id: membership.id, action: 'created', before: null, ...hashed(tracked[membership.id]) },
      ];
      for (const { entity, entity_id, action } of membershipCollateralItems(result)) {
        const key = `${entity}:${entity_id}`;
        if (seen.has(key)) continue;
        seen.add(key);
        items.push(
          entity === 'membership_plans'
            ? { entity, entity_id, action, before: null, ...hashed(planAfter[entity_id]?.after), group_key: planGroup(entity_id) }
            : { entity, entity_id, action, before: null, ...hashed(people.get(entity_id)) },
        );
      }
      const adopted: ImportApplyRowResult = {
        row_id: BigInt(rowId),
        status: 'created',
        entity_id: membership.id,
        items,
        ...(profile && madeProfiles.has(profile.id)
          ? { effects: [{ kind: 'relation_link' as const, ref_table: MEMBER_PROFILE_TABLE, ref_id: profile.id }] }
          : {}),
      };
      out.set(rowId, adopted);
    }
    return out;
  }

  /** Memberships of the store made while the page ran, with who they are for. */
  private async membershipsDuring(attempts: readonly string[], ctx: ApplyCtx): Promise<MembershipLeft[]> {
    return importScopedQueryRaw<MembershipLeft[]>(
      ctx.tx as unknown as RawClient,
      importScopedSql`
        SELECT r."id"::int AS id, r."customer_id"::int AS customer_id, r."plan_id"::int AS plan_id, p."name" AS plan_name,
          to_char(r."period_start", 'YYYY-MM-DD') AS period_start, to_char(r."period_end", 'YYYY-MM-DD') AS period_end,
          u."first_name", u."last_name", u."legal_name", u."document_number", u."email", u."phone"
        FROM "memberships" r
        JOIN "membership_plans" p ON p."id" = r."plan_id"
        JOIN "users" u ON u."id" = r."customer_id"
        WHERE ${tenantSql({ store_id: ctx.snapshot.store_id }, 'r')} AND r."deleted_at" IS NULL AND ${createdDuring(attempts)}
        ORDER BY r."id"`,
    );
  }

  /** The columns the undo of a customer compares, as the load reads them. */
  private async customersAfter(ids: readonly number[], ctx: ApplyCtx): Promise<Map<number, Record<string, unknown>>> {
    if (ids.length === 0) return new Map();
    const found = await ctx.tx.users.findMany({
      where: { id: { in: [...ids] }, organization_id: ctx.snapshot.organization_id },
      select: { id: true, ...(Object.fromEntries(CUSTOMER_TRACKED_COLUMNS.map((column) => [column, true])) as Record<(typeof CUSTOMER_TRACKED_COLUMNS)[number], true>) },
    });
    return new Map(found.map(({ id, ...values }) => [id, values]));
  }

  /** The page made a member for a row that only brings a name, and stopped before the membership. */
  private async memberLeft(row: ImportMatchRow, createdByPage: InterruptedRows['createdByPage'], ctx: ApplyCtx): Promise<boolean> {
    const { store_id, organization_id } = ctx.snapshot;
    const names = customerNames(row.data);
    if (names.length === 0) return false;
    const people = await importScopedQueryRaw<Pick<MembershipLeft, 'id' | 'first_name' | 'last_name' | 'legal_name' | 'phone'>[]>(
      ctx.tx as unknown as RawClient,
      importScopedSql`
        SELECT u."id"::int AS id, u."first_name", u."last_name", u."legal_name", u."phone" FROM "users" u
        JOIN "store_users" su ON su."user_id" = u."id" AND ${tenantSql({ store_id }, 'su')}
        WHERE ${tenantSql({ organization_id }, 'u')} AND u."email" LIKE ${`%${MEMBER_WITHOUT_EMAIL}`}
          AND NOT EXISTS (SELECT 1 FROM "memberships" m WHERE m."customer_id" = u."id" AND ${tenantSql({ store_id }, 'm')})`,
    );
    const same = people.filter((person) => phoneKey(person.phone) === phoneKey(row.data.phone) && customerNames(person).some((name) => names.includes(name)));
    return (await createdByPage('customers', same.map((person) => person.id))).size > 0;
  }

  /** Codes of the store's plans, upper case (`UNIQUE (store_id, code)`). */
  private async planCodes(ctx: ApplyCtx): Promise<Set<string>> {
    const rows = await importScopedQueryRaw<{ code: string }[]>(
      ctx.tx as unknown as RawClient,
      importScopedSql`
        SELECT p."code" FROM "membership_plans" p
        WHERE ${tenantSql({ store_id: ctx.snapshot.store_id }, 'p')}`,
    );
    return new Set(rows.map((row) => row.code.toUpperCase()));
  }

  /** Profiles of `customerIds` created after `profileId`, by customer. */
  private async profilesSince(
    customerIds: number[],
    profileId: number,
    ctx: ApplyCtx,
  ): Promise<Map<number, number>> {
    if (customerIds.length === 0) return new Map();
    const rows = await importScopedQueryRaw<{ id: number; customer_id: number }[]>(
      ctx.tx as unknown as RawClient,
      importScopedSql`
        SELECT p."id"::int AS id, p."customer_id"::int AS customer_id
        FROM "membership_profiles" p
        WHERE p."customer_id" = ANY(${customerIds}::int[]) AND p."id" > ${profileId}
          AND ${tenantSql({ store_id: ctx.snapshot.store_id }, 'p')}`,
    );
    return new Map(rows.map((row) => [Number(row.customer_id), Number(row.id)]));
  }
}

/**
 * Code of a plan the load creates (the writer requires one and the file only
 * has the name): the name in capitals, with a suffix while it is taken.
 */
export function nextPlanCode(name: string | undefined, taken: Set<string>): string {
  const base =
    String(name ?? '')
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toUpperCase()
      .replace(/[^A-Z0-9]+/g, '-')
      .slice(0, 50)
      .replace(/^-+|-+$/g, '') || 'PLAN';
  let code = base;
  for (let n = 2; taken.has(code); n += 1) code = `${base}-${n}`;
  taken.add(code);
  return code;
}
