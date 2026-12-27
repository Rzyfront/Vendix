import { Injectable, Optional } from '@nestjs/common';
import { AuditService } from '@common/audit/audit.service';
import { ErrorCodes, VendixHttpException } from '@common/errors';
import { StorePrismaService } from '../../../../../prisma/services/store-prisma.service';
import type { BulkLineLookupClient } from '../../../orders/purchase-orders/purchase-order-bulk-lines.util';
import { tenantWhere } from '../../common/import-tenant-sql';
import { checkImportRunTransition } from '../../contracts/imports-contract';
import { ImportRunTransitionHooks } from '../../runs/import-run-hooks';
import type { HandwrittenTable } from '../../extract/document/reread-pages';
import { ImportRunAccessService } from '../../staging/import-run-access.service';
import { openFailedPages } from '../../staging/import-run-view.service';
import {
  STAGING_IGNORED_TABLE_STATUSES,
  STAGING_UNCONFIRMABLE_TABLE_STATUSES,
  isStagingTableReplaced,
  type StagingRunRecord,
} from '../../staging/staging.types';
import { canTakeDocumentLines } from './document-lines-delivery';
import {
  documentLineLabel,
  documentLineOf,
  matchDocumentLines,
  readDocumentLine,
  type DocumentLine,
  type DocumentLineUnmatched,
} from './document-lines.import-target';

/** `GET store/imports/:public_id/tables/:table_id/document-lines` */
export interface ImportDocumentLinesView {
  lines: DocumentLine[];
  unmatched: DocumentLineUnmatched[];
}

/** Staging rows read per query (a run has up to 50.000 rows, D6). */
export const DOCUMENT_LINES_PAGE_SIZE = 1_000;

/** `import_runs.close_reason` of a run whose lines an assistant took. */
export const DOCUMENT_LINES_CLOSE_REASON = 'handed_off' as const;

export const DOCUMENT_LINES_AUDIT_ACTION = 'import.handed_off';

const TABLE_ID = /^\d{1,18}$/;

interface DocumentLinesTable {
  id: bigint;
  run_id: number;
  status: string;
  target_key: string | null;
  decided_by: unknown;
}

const isHandedOff = (run: Pick<StagingRunRecord, 'status' | 'close_reason'>): boolean =>
  run.status === 'completed' && run.close_reason === DOCUMENT_LINES_CLOSE_REASON;

/**
 * The two ends of «Llevar al asistente» (u3-16, §5.3, §11.1):
 *
 * - `lines`: the rows of a `document_lines` table as the assistant of POP or
 *   Remisiones precharges them, matched with the logic of check-lines at
 *   read time (the catalog may have changed since the preview). Reads only.
 * - `handOff`: the assistant took them. The run goes `ready → completed`
 *   with `close_reason = 'handed_off'` and 0 writes; `import.run.finished`
 *   leaves (`sets_completion`), so the original is deleted from there (D5,
 *   u2-06). Idempotent: a second call answers the closed run.
 *
 * Who: the AUTHOR of the run with `store:imports:use` (the controller) and
 * the create permission of POP or Remisiones (here, 403). Another store,
 * another organization or a missing run → 404; someone else's run → 403
 * `IMPORT_RUN_AUTHOR_ONLY` (same rule as every author-only action).
 */
@Injectable()
export class ImportDocumentLinesService {
  constructor(
    private readonly prisma: StorePrismaService,
    private readonly access: ImportRunAccessService,
    @Optional() private readonly hooks?: ImportRunTransitionHooks,
    @Optional() private readonly audit?: AuditService,
  ) {}

  async lines(publicId: string, tableId: string): Promise<ImportDocumentLinesView> {
    const run = await this.access.authored(publicId);
    this.assertCanTake();
    if (run.status !== 'ready' && !isHandedOff(run)) {
      throw new VendixHttpException(
        ErrorCodes.IMPORT_RUN_STATE_CONFLICT,
        'Estas líneas todavía no están listas o la importación ya terminó.',
      );
    }
    const table = await this.documentTable(run, tableId);
    const db = this.prisma.withoutScope();
    const client = db as unknown as BulkLineLookupClient;
    const out: ImportDocumentLinesView = { lines: [], unmatched: [] };
    let after = -1;
    for (;;) {
      const rows = await db.import_staging_rows.findMany({
        where: tenantWhere(
          { store_id: run.store_id },
          { run_id: run.id, table_id: table.id, excluded: false, row_number: { gt: after } },
        ),
        select: { row_ref: true, row_number: true, data: true },
        orderBy: { row_number: 'asc' },
        take: DOCUMENT_LINES_PAGE_SIZE,
      });
      if (rows.length === 0) break;
      after = rows[rows.length - 1].row_number;
      const inputs = rows.map((row) => readDocumentLine(row.data as Record<string, unknown>));
      const matches = await matchDocumentLines(client, run.store_id, inputs);
      rows.forEach((row, index) => {
        const match = matches[index];
        if (match) out.lines.push(documentLineOf(inputs[index], match));
        else out.unmatched.push({ row_ref: row.row_ref, label: documentLineLabel(inputs[index], row.row_ref) });
      });
      if (rows.length < DOCUMENT_LINES_PAGE_SIZE) break;
    }
    return out;
  }

  /** `true` when THIS call closed the run; `false` when it was already handed off. */
  async handOff(publicId: string, tableId: string): Promise<{ run: StagingRunRecord; moved: boolean }> {
    const run = await this.access.authored(publicId);
    this.assertCanTake();
    const table = await this.documentTable(run, tableId);
    if (isHandedOff(run)) return { run, moved: false };
    if (run.status !== 'ready') {
      throw new VendixHttpException(
        ErrorCodes.IMPORT_RUN_STATE_CONFLICT,
        'Esta importación ya no se puede llevar al asistente.',
      );
    }
    this.access.assertNoEditInFlight(run);
    if (STAGING_UNCONFIRMABLE_TABLE_STATUSES.includes(table.status)) {
      throw new VendixHttpException(ErrorCodes.IMPORT_RUN_STATE_CONFLICT, 'Todavía se está leyendo esta tabla.');
    }
    await this.assertNothingLeftBehind(run);

    const now = new Date();
    const check = checkImportRunTransition(
      { status: 'ready' },
      { status: 'completed' },
      { pages_done: 0, completed_at: null, close_reason: DOCUMENT_LINES_CLOSE_REASON },
    );
    if (!check.ok) throw new VendixHttpException(ErrorCodes.IMPORT_RUN_STATE_CONFLICT);
    const moved = await this.prisma.withoutScope().import_runs.updateMany({
      where: tenantWhere({ store_id: run.store_id }, { id: run.id, status: 'ready' }),
      data: {
        status: 'completed',
        close_reason: DOCUMENT_LINES_CLOSE_REASON,
        // Handed-off runs write 0 items and have no undo (§5.3), so
        // `undo_until` stays null (no fake undo window in the history UI).
        ...(check.sets_completion ? { completed_at: now } : {}),
      },
    });
    if (moved.count === 0) {
      // Another request won the race: answer its result, or the new status.
      const current = await this.access.reload(run);
      if (isHandedOff(current)) return { run: current, moved: false };
      throw new VendixHttpException(
        ErrorCodes.IMPORT_RUN_STATE_CONFLICT,
        'Esta importación ya no se puede llevar al asistente.',
      );
    }
    // Same seam as every move: `import.run.finished` → D5 (u2-06) and Vex's counter.
    await this.hooks?.afterMove({
      run_id: run.id,
      store_id: run.store_id,
      from: { status: 'ready' },
      to: { status: 'completed' },
      sets_completion: check.sets_completion,
    });
    await this.audit
      ?.log({
        userId: run.user_id,
        storeId: run.store_id,
        organizationId: run.organization_id,
        action: DOCUMENT_LINES_AUDIT_ACTION,
        resource: 'import_run',
        resourceId: run.id,
        metadata: { public_id: run.public_id, table_id: table.id.toString() },
      })
      .catch(() => undefined);
    return { run: await this.access.reload(run), moved: true };
  }

  /** POP or Remisiones (§5.5 `load_any_of`); `store:imports:use` is the guard's. */
  private assertCanTake(): void {
    const ctx = this.access.context();
    if (ctx.is_super_admin || canTakeDocumentLines(ctx.permissions ?? [])) return;
    throw new VendixHttpException(
      ErrorCodes.AUTH_PERM_001,
      'Necesitas permiso para crear órdenes de compra o remisiones.',
    );
  }

  /** The `document_lines` table of the run (not replaced nor ignored); 404 otherwise. */
  private async documentTable(run: StagingRunRecord, tableId: string): Promise<DocumentLinesTable> {
    const notFound = () => new VendixHttpException(ErrorCodes.IMPORT_RUN_NOT_FOUND);
    if (typeof tableId !== 'string' || !TABLE_ID.test(tableId)) throw notFound();
    const table = (await this.prisma.withoutScope().import_tables.findFirst({
      where: tenantWhere({ store_id: run.store_id }, { id: BigInt(tableId), run_id: run.id }),
      select: { id: true, run_id: true, status: true, target_key: true, decided_by: true },
    })) as DocumentLinesTable | null;
    if (
      !table ||
      table.target_key !== 'document_lines' ||
      isStagingTableReplaced(table) ||
      STAGING_IGNORED_TABLE_STATUSES.includes(table.status)
    ) {
      throw notFound();
    }
    return table;
  }

  /**
   * «Llevar al asistente» is the primary only when every table that would
   * load goes to an assistant (§14.4): closing a run with other tables would
   * drop them without loading. A page nobody could read, or read by half, holds it too: its
   * lines would stay out and the run would already be closed.
   */
  private async assertNothingLeftBehind(run: StagingRunRecord): Promise<void> {
    const db = this.prisma.withoutScope();
    const where = tenantWhere({ store_id: run.store_id }, { run_id: run.id });
    const [allTables, sources] = await Promise.all([
      db.import_tables.findMany({
        where,
        select: {
          status: true,
          target_key: true,
          decided_by: true,
          source_id: true,
          table_key: true,
          locator: true,
          is_manual: true,
        },
      }) as Promise<(HandwrittenTable & { target_key: string | null; decided_by: unknown })[]>,
      db.import_sources.findMany({ where, select: { id: true, pages_failed_ai: true, pages_pending: true, ai_batches: true } }),
    ]);
    const tables = allTables.filter((t) => !isStagingTableReplaced(t));
    const other = tables.some(
      (t) =>
        !!t.target_key &&
        t.target_key !== 'document_lines' &&
        !STAGING_IGNORED_TABLE_STATUSES.includes(t.status),
    );
    if (other) {
      throw new VendixHttpException(
        ErrorCodes.IMPORT_RUN_STATE_CONFLICT,
        'Esta importación tiene otras tablas por cargar; cárgalas desde el Importador.',
      );
    }
    if (sources.some((source) => openFailedPages(source, tables, true).length > 0)) {
      throw new VendixHttpException(
        ErrorCodes.IMPORT_RUN_STATE_CONFLICT,
        'Hay páginas que no se pudieron leer. Vuelve a intentarlas, escríbelas a mano o exclúyelas en el Importador antes de llevar las líneas.',
      );
    }
  }
}
