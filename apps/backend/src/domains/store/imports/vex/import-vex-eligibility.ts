import { Injectable, Optional } from '@nestjs/common';
import { ErrorCodes, VendixHttpException } from '@common/errors';
import { parseImportVexRowReservation } from '../runs/import-run-events';
import type { FieldSpec } from '../contracts/imports-contract';
import { ImportSplitService } from '../split/import-split.service';
import { ImportRunAccessService } from '../staging/import-run-access.service';
import { ImportRunLifecycleService } from '../staging/import-run-lifecycle.service';
import { ImportRunViewService } from '../staging/import-run-view.service';
import { compileLayout, readColumnMap, readLayoutOps } from '../staging/staging-layout';
import type { StagingRunRecord, StagingTableRecord } from '../staging/staging.types';
import type { ImportAgentCaller } from './agent-caller';
import { AgentImportCounterService, agentImportRowsKey } from './agent-import-counter.service';
import { importHandoffRequired } from './agent-import.guard';
import {
  answerHandoffReason,
  answeredInChat,
  handoffMessageOf,
  handoffReasonOf,
  importTableLoads,
  importVexColumnKey,
  importVexRows,
  isImportVexHighImpact,
  rowsMessage,
  type ImportVexHandoffReason,
  type ImportVexLayoutGap,
  type ImportVexRunView,
} from './import-vex-rules';

export { VEX_CHAT_MAX_STOCK_STEPS } from './import-vex-rules';

export interface ImportVexVerdict {
  /** `null` = the chat can go on with it. */
  handoff: { reason: ImportVexHandoffReason; message: string } | null;
  /** Rows it would load. */
  rows: number;
  view: ImportVexRunView;
}

type ConfirmBody = Parameters<ImportRunLifecycleService['confirm']>[1];
type Confirmed = Awaited<ReturnType<ImportRunLifecycleService['confirm']>>;

/**
 * What an assistant may load from the chat (rule D7, §10.3): up to 500 rows
 * per conversation, without stock nor accounting, nothing read by AI, no
 * table left to arrange and no card that is answered in the Importer. It is
 * enforced here, on the server, whatever the tool or the model says.
 */
@Injectable()
export class ImportVexEligibility {
  constructor(
    private readonly access: ImportRunAccessService,
    private readonly views: ImportRunViewService,
    private readonly lifecycle: ImportRunLifecycleService,
    private readonly counter: AgentImportCounterService,
    @Optional() private readonly split?: ImportSplitService,
  ) {}

  async evaluate(run: StagingRunRecord, conversationId?: number | null): Promise<ImportVexVerdict> {
    const [view, counted] = await Promise.all([this.views.view(run), this.counter.used(run.store_id, conversationId)]);
    const reviewing = view.status === 'ready' || view.status === 'needs_input';
    const gaps = reviewing ? this.gapsOf(await this.views.tables(run.id), view) : undefined;
    const blank = reviewing ? await this.blankColumns(run, view) : undefined;
    // A load that stopped before writing left its own rows set aside: they are not counted against it.
    const own = reviewing && conversationId ? parseImportVexRowReservation(run.vex_row_reservation) : null;
    const mine = own?.key === agentImportRowsKey(run.store_id, conversationId as number) ? own.reserved : 0;
    const rule = { view, gaps, blank, used: Math.max(0, counted - mine) };
    const reason = handoffReasonOf(rule);
    return { view, rows: importVexRows(view), handoff: reason && { reason, message: handoffMessageOf(reason, rule) } };
  }

  /**
   * «Importar» asked by an assistant, by `import_confirm` or by the route. The
   * review of what the AI read is a person's (`ai_review_ack`), so it never
   * comes from here (D13).
   */
  async confirm(publicId: string, body: ConfirmBody, caller: ImportAgentCaller): Promise<Confirmed> {
    if (body.ai_review_ack) throw importHandoffRequired({ reason: 'ai_review', caller, public_id: publicId });
    // Part 2 of «Dividir»: resolving its relations again moves the revision.
    const revision = (await this.split?.assertConfirmOrder(publicId, body.revision)) ?? body.revision;
    const run = await this.access.authored(publicId);
    if (run.revision !== revision) {
      throw new VendixHttpException(ErrorCodes.IMPORT_RUN_REVISION_CONFLICT, undefined, { revision: run.revision });
    }
    const { handoff, rows } = await this.evaluate(run, caller.conversation_id);
    if (handoff) throw importHandoffRequired({ ...handoff, caller, public_id: publicId });
    // The rows were read at this revision, and the run only moves if it still has it.
    return this.lifecycle.confirm(publicId, { ...body, revision }, {
      take: async () => {
        const reserved = await this.counter.reserve(run.store_id, caller.conversation_id, rows);
        if (reserved.ok === false) {
          throw importHandoffRequired({ reason: 'rows', message: rowsMessage(rows, reserved.used), caller, public_id: publicId });
        }
        return reserved.reservation;
      },
      release: (reservation) => this.counter.settle(reservation, 0),
    });
  }

  /** An assistant answers only the cards of the chat (§10.2); the rest is 409 with the link. */
  async assertAnswer(publicId: string, decisionId: string, value: string, caller: ImportAgentCaller): Promise<void> {
    const view = await this.views.view(await this.access.authored(publicId));
    const card = view.decisions.find((d) => d.id === decisionId && d.status === 'open');
    // Unknown or already answered: the route says so itself.
    const reason = card ? answerHandoffReason(card, value, view.tables) : null;
    if (reason) throw importHandoffRequired({ reason, message: handoffMessageOf(reason, { view }), caller, public_id: publicId });
  }

  /** Columns of stock or accounting that came empty (a template with «Cantidad» unused) move nothing (§10.3). */
  private async blankColumns(run: StagingRunRecord, view: ImportVexRunView): Promise<ReadonlySet<string>> {
    const blank = new Set<string>();
    for (const table of view.tables.filter(importTableLoads)) {
      for (const { column, field, movement } of table.columns) {
        if (!field || !movement || !isImportVexHighImpact(movement)) continue;
        if (!(await this.views.fieldHasValues(run, table.table_id, field))) blank.add(importVexColumnKey(table.table_id, column));
      }
    }
    return blank;
  }

  /** Tables the chat cannot complete (§10.3): their layout and columns are arranged in the Importer. */
  private gapsOf(tables: readonly StagingTableRecord[], view: ImportVexRunView): ReadonlyMap<string, ImportVexLayoutGap> {
    const gaps = new Map<string, ImportVexLayoutGap>();
    for (const table of tables) {
      const id = table.id.toString();
      const seen = view.tables.find((t) => t.table_id === id);
      if (!seen || !importTableLoads(seen)) continue;
      // Without its columns every row is an error and the run would only save
      // the file: that is a table to arrange, unless no row is left in it.
      if (seen.counts.total - seen.counts.excluded - seen.counts.skip <= 0) continue;
      const cards = view.decisions.filter((d) => d.table_id === id && d.status === 'open' && answeredInChat(d));
      // The module may still change: its columns are not asked yet.
      if (cards.some((d) => d.kind === 'target')) continue;
      if (seen.layout === 'raw' && !compileLayout(readLayoutOps(table.layout_ops)).headerRowRef) {
        gaps.set(id, 'no_header');
        continue;
      }
      const mapped = new Set(readColumnMap(table.column_map).map((c) => c.field));
      const covered = this.views.headerCovered(table);
      const askable = new Set(cards.filter((d) => d.kind === 'column').flatMap((d) => d.options.map((o) => o.value)));
      const missing = (this.views.fieldsOf(table) as readonly FieldSpec[]).some(
        (f) => f.required && !mapped.has(f.key) && !covered.has(f.key) && !askable.has(f.key),
      );
      if (missing) gaps.set(id, 'missing_fields');
    }
    return gaps;
  }
}
