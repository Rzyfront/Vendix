import { Injectable } from '@nestjs/common';
import { computeImportAfterHash } from '../adapters/bulk-import-target.adapter';
import { EMPLOYEE_UNDO_NOTICES } from '../adapters/employees.import-target';
import { ImportApplyRepository, type ImportApplyDb, type ImportApplyTableRow } from '../apply/import-apply.repository';
import {
  IMPORT_APPLY_INTERRUPTED,
  IMPORT_STOCK_NOT_LOADED,
  importAfterColumns,
  importItemActionOf,
  importFoldedRecord,
  importResultRecord,
  isApplyCapableHandler,
  type ImportApplyHandler,
  type ImportApplyPageCtx,
  type ImportApplyRowResult,
} from '../apply/import-apply.types';
import { importScopedExecuteRaw, importScopedQueryRaw, importScopedSql, tenantSql } from '../common/import-tenant-sql';
import { IMPORT_LIMITS } from '../contracts/import-decisions';
import { importSourceModule, type ImportStagingRow } from '../contracts/imports-contract';
import type { ImportJobSnapshot } from '../contracts/import-target-handler.types';
import { markedIds, reconcileInterrupted, reconcileUpdated, remainingMark, type ImportPageMark } from '../match/import-interrupted';
import type { ImportMatchRow } from '../match/import-existing.types';
import { saveLoadedRows, settleRowOutcomes } from '../outcomes/import-row-outcomes.store';
import type { ImportLoadedRow } from '../outcomes/import-row-outcomes.types';
import { ImportTargetRegistry } from '../registry/import-target-registry';

/**
 * Records a page cut in the middle left without an item (§13.4, u6-26), seen
 * from the undo (u3-13).
 *
 * Como dueño de una tienda, quiero que «Deshacer» una importación que se
 * interrumpió también se lleve lo que alcanzó a crearse, para no quedarme con
 * registros que nadie me explicó.
 *
 * The undo works from `import_run_items`, so before planning it recognises
 * those records with the SAME function «Continuar» uses
 * (`reconcileInterrupted`) and gives them their item. It never writes a row
 * of the file that was not in the store. The close of a run nobody continued
 * uses it too (`ImportRunControlService.closePartial`, u6-32).
 */
export interface ImportRevertAdoption {
  /** Records of the cut page that now have their item. */
  adopted: number;
  /** Rows whose record is there but cannot be told apart, is not whole or changed. */
  unrecognised: number;
  /** Marked rows that are not in the file any more: nothing says what they left, «Continuar» neither. */
  gone: number;
  /** What the undo will do with the account of a row, that nobody could tell for sure. */
  notices?: ImportRevertAdoptionNotice[];
}

export interface ImportRevertAdoptionNotice {
  table_id: string;
  row_ref: string;
  message: string;
}

export abstract class ImportRevertInterruptedPages {
  /** `true` while a table keeps the mark of a page that never committed. */
  abstract pending(db: ImportApplyDb, storeId: number, runId: number): Promise<boolean>;
  /**
   * Rows of a cut page whose table ended as `failed`: their error already asks
   * to check them by hand, and the undo cannot recognise their records.
   */
  abstract toCheck(db: ImportApplyDb, storeId: number, runId: number): Promise<number>;
  /**
   * Gives an item to every record of the cut pages it recognises. `db` must
   * be a transaction. With `settle` it also leaves the result of each row, so
   * a later «Continuar» does not write them again; without it (the preview,
   * which rolls back) only the items are written.
   */
  abstract adopt(
    db: ImportApplyDb,
    snapshot: ImportJobSnapshot,
    options: { settle: boolean; now: Date },
  ): Promise<ImportRevertAdoption>;
}

/** A `failed` table already left its marked rows as errors to check (`IMPORT_APPLY_INTERRUPTED`). */
const isCut = (table: ImportApplyTableRow): table is ImportApplyTableRow & { page_mark: ImportPageMark } =>
  table.page_mark !== null && table.status !== 'failed' && markedIds(table.page_mark).length > 0;

@Injectable()
export class PrismaImportRevertInterruptedPages extends ImportRevertInterruptedPages {
  constructor(
    private readonly repo: ImportApplyRepository,
    private readonly registry: ImportTargetRegistry,
  ) {
    super();
  }

  async pending(db: ImportApplyDb, storeId: number, runId: number): Promise<boolean> {
    return (await this.repo.loadTables(db, storeId, runId)).some(isCut);
  }

  async toCheck(db: ImportApplyDb, storeId: number, runId: number): Promise<number> {
    return (await this.repo.loadTables(db, storeId, runId))
      .filter((table) => table.status === 'failed' && table.page_mark !== null)
      .reduce((sum, table) => sum + markedIds(table.page_mark as ImportPageMark).length, 0);
  }

  async adopt(
    db: ImportApplyDb,
    snapshot: ImportJobSnapshot,
    options: { settle: boolean; now: Date },
  ): Promise<ImportRevertAdoption> {
    const total = { adopted: 0, unrecognised: 0, gone: 0, notices: [] as ImportRevertAdoptionNotice[] };
    for (const table of (await this.repo.loadTables(db, snapshot.store_id, snapshot.run_id)).filter(isCut)) {
      const part = await this.adoptTable(db, table, snapshot, options);
      total.adopted += part.adopted;
      total.unrecognised += part.unrecognised;
      total.gone += part.gone;
      total.notices.push(...(part.notices ?? []));
    }
    if (options.settle && total.adopted + total.unrecognised > 0) {
      await settleRowOutcomes(db, { id: snapshot.run_id, store_id: snapshot.store_id });
    }
    return total;
  }

  private async adoptTable(
    tx: ImportApplyDb,
    table: ImportApplyTableRow & { page_mark: ImportPageMark },
    snapshot: ImportJobSnapshot,
    { settle, now }: { settle: boolean; now: Date },
  ): Promise<ImportRevertAdoption> {
    const { store_id, run_id } = snapshot;
    const run = { id: run_id, store_id, organization_id: snapshot.organization_id };
    const { rows, gone } = await this.markedRows(tx, table, snapshot);
    if (rows.length === 0) {
      if (settle && gone.length > 0) await this.forget(tx, run, table, gone);
      return { adopted: 0, unrecognised: 0, gone: gone.length };
    }
    const target = table.target_key;
    const found = target && this.registry.has(target) ? this.registry.get(target) : null;
    const handler: ImportApplyHandler | null = isApplyCapableHandler(found) ? found : null;
    const ctx: ImportApplyPageCtx = {
      tx,
      snapshot,
      run_public_id: snapshot.public_id,
      source_module: importSourceModule(snapshot.public_id),
      options: {
        approval: false,
        movement: table.movement,
        decisions: await this.repo.tableDecisions(tx, store_id, run_id, table.id),
      },
    };
    const created = await reconcileInterrupted(handler, rows, table.page_mark, ctx);
    const updated = await reconcileUpdated(handler, rows, table.page_mark, ctx);
    const adopted = new Map([...created.adopted, ...updated.adopted]);
    const rejected = new Set([...created.rejected, ...updated.rejected]);
    const results = [...adopted.values()] as ImportApplyRowResult[];
    if (handler && results.length > 0) await this.saveItems(tx, run, table, handler, rows, results, ctx, now);
    if (settle) await this.settleRows(tx, run, table, handler, rows, results, [...rejected], gone);
    const refs = new Map(rows.map((row) => [String(row.id), row.row_ref]));
    const notices = results.flatMap((result) =>
      (result.notices ?? []).flatMap(({ code, message }) =>
        EMPLOYEE_UNDO_NOTICES.has(code) ? [{ table_id: String(table.id), row_ref: refs.get(String(result.row_id)) ?? '', message }] : [],
      ),
    );
    return { adopted: adopted.size, unrecognised: rejected.size, gone: gone.length, notices };
  }

  /** The undo already says how many there are (`gone`): the mark does not keep the run waiting for them. */
  private async forget(
    tx: ImportApplyDb,
    run: { id: number; store_id: number },
    table: ImportApplyTableRow & { page_mark: ImportPageMark },
    done: readonly number[],
  ): Promise<void> {
    const page_mark = remainingMark(table.page_mark, done.map((id) => ({ id })));
    await this.repo.saveTable(tx, run.store_id, run.id, table.id, { page_mark });
  }

  /**
   * Rows of the mark still to load (a row with its result or its error is
   * already explained), and the ids no row answers for any more.
   */
  private async markedRows(
    tx: ImportApplyDb,
    { id, page_mark: mark }: ImportApplyTableRow & { page_mark: ImportPageMark },
    { store_id, run_id }: ImportJobSnapshot,
  ): Promise<{ rows: ImportMatchRow[]; gone: number[] }> {
    const ids = new Set(markedIds(mark));
    const last = Math.max(...ids);
    const out: ImportStagingRow[] = [];
    let after = mark.last_row_id;
    for (;;) {
      const page = await this.repo.pageRows(tx, store_id, run_id, id, after, IMPORT_LIMITS.validatePageSize);
      out.push(...page.filter((row) => ids.has(row.id) && row.action !== 'skip'));
      const end = page[page.length - 1]?.id;
      if (page.length < IMPORT_LIMITS.validatePageSize || end >= last) break;
      after = String(end);
    }
    const there = await importScopedQueryRaw<{ id: unknown }[]>(
      tx,
      importScopedSql`SELECT s."id" FROM "import_staging_rows" s
        WHERE s."run_id" = ${run_id} AND s."table_id" = ${id} AND ${tenantSql({ store_id }, 's')}
          AND s."id" = ANY(${[...ids].map(BigInt)}::bigint[])`,
    );
    const found = new Set(there.map((row) => Number(row.id)));
    return { rows: out as ImportMatchRow[], gone: [...ids].filter((rowId) => !found.has(rowId)) };
  }

  /** The items the load would have written for the adopted rows (`ImportApplyRunner.writePage`). */
  private async saveItems(
    tx: ImportApplyDb,
    run: { id: number; store_id: number; organization_id: number },
    table: ImportApplyTableRow,
    handler: ImportApplyHandler,
    rows: readonly ImportMatchRow[],
    results: readonly ImportApplyRowResult[],
    ctx: ImportApplyPageCtx,
    now: Date,
  ): Promise<void> {
    const byId = new Map(rows.map((row) => [String(row.id), row]));
    const captured = results.flatMap((r) => (!r.items && typeof r.entity_id === 'number' ? [r.entity_id] : []));
    const after = (
      captured.length > 0 ? await handler.captureAfter(captured, handler.fields.map((f) => f.key), ctx) : {}
    ) as Record<number, object>;
    for (const result of results) {
      const row = byId.get(String(result.row_id));
      const action = importItemActionOf(handler.key, result);
      if (!row || !action) continue;
      const origin = {
        table_id: table.id,
        row_ref: row.row_ref,
        movement: result.movement ?? table.movement ?? ('create' as const),
        group_key: result.group_key ?? row.group_key ?? null,
        undo_mode: handler.undo,
        normalized_row: [{ row_ref: row.row_ref, data: row.data }],
        receipt: result.receipt ?? null,
        applied_at: now,
      };
      let first: bigint | null = null;
      if (result.items) {
        for (const item of result.items) {
          const id = await this.repo.upsertItem(tx, run, { ...origin, ...item });
          first ??= id;
        }
      } else {
        const entityId = typeof result.entity_id === 'number' ? result.entity_id : null;
        const columns = entityId === null ? null : importAfterColumns(after[entityId]);
        first = await this.repo.upsertItem(tx, run, {
          ...origin,
          entity: result.entity ?? handler.key,
          entity_id: entityId,
          action,
          before: null,
          after: columns,
          after_hash: columns ? computeImportAfterHash(columns, Object.keys(columns)) : null,
        });
      }
      if (first !== null && result.effects?.length) await this.repo.insertEffects(tx, run, first, result.effects);
    }
  }

  /**
   * What each row says from now on. An adopted one is `created` or `updated`
   * (without its stock, which the cut page never loaded) and is not loaded
   * again; one that
   * cannot be recognised stays as an error to check by hand.
   */
  private async settleRows(
    tx: ImportApplyDb,
    run: { id: number; store_id: number },
    table: ImportApplyTableRow & { page_mark: ImportPageMark },
    handler: ImportApplyHandler | null,
    rows: ImportMatchRow[],
    results: ImportApplyRowResult[],
    rejected: readonly number[],
    gone: readonly number[],
  ): Promise<void> {
    const withoutStock = new Set(
      results.length > 0 && handler?.stockRows ? handler.stockRows(rows, results).map((row) => row.row_id) : [],
    );
    const loaded: ImportLoadedRow[] = results.map((result) => ({
      row_id: Number(result.row_id),
      outcome: result.status === 'created' ? 'created' : result.status === 'updated' ? 'updated' : 'unchanged',
      ...(result.status === 'skipped' ? importFoldedRecord(result, table.target_key) : importResultRecord(result, table.target_key)),
      ...(withoutStock.has(Number(result.row_id)) ? { failure_code: IMPORT_STOCK_NOT_LOADED } : {}),
    }));
    if (loaded.length > 0) {
      await importScopedExecuteRaw(
        tx,
        importScopedSql`UPDATE "import_staging_rows" AS s
          SET "action" = 'skip', "status" = 'warning', "updated_at" = now()
          WHERE s."id" = ANY(${loaded.map((row) => BigInt(row.row_id))}::bigint[])
            AND s."run_id" = ${run.id} AND ${tenantSql({ store_id: run.store_id }, 's')}`,
      );
      await this.repo.addStockNotices(
        tx,
        run.store_id,
        run.id,
        [...withoutStock].map((row_id) => ({
          row_id,
          reason: IMPORT_APPLY_INTERRUPTED.code,
          message: 'la carga se interrumpió antes de registrarlo',
        })),
      );
      await this.repo.addRowNotices(
        tx,
        run.store_id,
        run.id,
        results.flatMap((result) => (result.notices ?? []).map((issue) => ({ row_id: Number(result.row_id), issue }))),
      );
      await saveLoadedRows(tx, run, table.id, loaded);
    }
    await this.repo.markRowErrors(
      tx,
      run.store_id,
      run.id,
      rejected.map((id) => ({ row_id: BigInt(id), error: IMPORT_APPLY_INTERRUPTED })),
    );
    await this.repo.addCounters(tx, run.store_id, run.id, {
      created: loaded.filter((row) => row.outcome === 'created').length,
      updated: loaded.filter((row) => row.outcome === 'updated').length,
      skipped: loaded.filter((row) => row.outcome === 'unchanged').length,
      errors: rejected.length,
    });
    await this.forget(tx, run, table, [...loaded.map((row) => row.row_id), ...rejected, ...gone]);
  }
}
