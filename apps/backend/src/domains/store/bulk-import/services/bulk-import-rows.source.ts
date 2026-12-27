import { Injectable, OnModuleInit } from '@nestjs/common';
import { RequestContextService } from '@common/context/request-context.service';
import { ApiCatalogService } from '../../../../ai-engine/tools/bridge/api-catalog.service';
import { newImportHandoff, toImporter } from '../../../../ai-engine/tools/domains/import.tools';
import type { ToolExecutionContext, ToolPreview } from '../../../../ai-engine/tools/interfaces/tool.interface';
import type { ImportTargetKey } from '../../imports/contracts/imports-contract';
import { VEX_CHAT_CONFIRM_MAX_ROWS } from '../../imports/contracts/import-decisions';
import { AgentImportCounterService } from '../../imports/vex/agent-import-counter.service';
import { AgentImportRowsSource, type AgentImportRowsBody } from '../../imports/vex/agent-import-rows.interceptor';
import { importHandoffMessage, rowsMessage } from '../../imports/vex/import-vex-rules';
import { BULK_IMPORT_MAX_RECORDS, type BulkImportSessionRecord } from '../bulk-import.types';
import { BulkImportSessionService } from './bulk-import-session.service';

/**
 * Rows a page of a session is about to write, for the cap of the assistants
 * (importer, rule D7): the ones already applied, skipped or refused by the
 * validation do not count, so asking again for a page costs nothing.
 */
@Injectable()
export class BulkImportRowsSource extends AgentImportRowsSource implements OnModuleInit {
  constructor(
    private readonly sessions: BulkImportSessionService,
    private readonly counter: AgentImportCounterService,
    private readonly catalog: ApiCatalogService,
  ) {
    super();
  }

  onModuleInit(): void {
    this.catalog.registerAgentImportCheck('rows', ({ body }, context) => this.refusal(body, context));
  }

  async requestedRows(body: AgentImportRowsBody): Promise<number> {
    return this.pending(await this.sessions.getOrThrow(String(body.session_id ?? '')), body);
  }

  private pending(session: BulkImportSessionRecord, body: AgentImportRowsBody): number {
    // The page `BulkImportService.apply` cuts; a limit over its maximum is counted as asked, and refused.
    const offset = Math.max(0, body.offset ?? 0);
    const limit = Math.max(1, body.limit ?? BULK_IMPORT_MAX_RECORDS);
    const applied = new Set(session.applied_row_numbers);
    const orphans = (body.orphan_variant_policy ?? session.orphan_variant_policy) === 'create_standalone';
    return session.rows.slice(offset, offset + limit).filter((row) => {
      if (applied.has(row.row_number) || row.action === 'skip') return false;
      return row.action !== 'error' || (orphans && row.issues.some((issue) => issue.code === 'ORPHAN_VARIANT'));
    }).length;
  }

  /** Said before the card: a page that will not fit is not worth an approval. */
  private async refusal(body: AgentImportRowsBody, context: ToolExecutionContext): Promise<ToolPreview | null> {
    const session = await this.sessions.getOrThrow(String(body.session_id ?? '')).catch(() => null);
    // Expired or foreign: the route says so, as always.
    if (!session) return null;
    const target = targetOf(session);
    const label = 'Cargar los datos validados';
    if (body.initial_load_ack || session.initial_load_requires_ack) {
      return toImporter(label, newImportHandoff('stock', importHandoffMessage('stock'), target, context));
    }
    const rows = this.pending(session, body);
    const used = await this.counter.used(RequestContextService.getStoreId() ?? session.store_id, context.conversation_id);
    if (rows === 0 || rows + used <= VEX_CHAT_CONFIRM_MAX_ROWS) return null;
    return toImporter(label, newImportHandoff('rows', rowsMessage(rows, used), target, context));
  }
}

/** Module of the importer the session goes to; stations share the session of the services. */
function targetOf(session: BulkImportSessionRecord): ImportTargetKey | undefined {
  if (session.apply_endpoint === 'store/bulk-import/service-stations/apply') return 'service_stations';
  return session.entity === 'journal_entries' ? undefined : session.entity;
}
