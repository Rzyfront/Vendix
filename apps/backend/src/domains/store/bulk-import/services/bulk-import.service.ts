import { Injectable, Logger } from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import { RequestContextService } from '@common/context/request-context.service';
import { ErrorCodes, VendixHttpException } from '@common/errors';
import { detectIngestFile } from '@common/ai-ingest/ingest-file.detector';
import { SheetParserService } from '@common/ai-ingest/sheets/sheet-parser.service';
import { VexiAttachmentsService } from '../../vexi/vexi-attachments.service';
import { BulkUploadLogsService } from '../../bulk-uploads/bulk-upload-logs.service';
import {
  BULK_IMPORT_APPLY_PERMISSIONS,
  BULK_IMPORT_MAX_RECORDS,
  BulkImportApplyOptions,
  BulkImportApplyResult,
  BulkImportApplyRowResult,
  BulkImportColumnMapResult,
  BulkImportDryRunInput,
  BulkImportEntity,
  BulkImportEntityHandler,
  BulkImportRowIssue,
  BulkImportSessionRecord,
  BulkImportSessionSummary,
  RivalColumns,
  BulkPreparedRow,
  BulkVariantStockSummary,
} from '../bulk-import.types';
import { BulkApplySessionDto, BulkDryRunDto, BulkMapColumnsDto } from '../dto/bulk-import.dto';
import { BulkColumnMapperService } from './bulk-column-mapper.service';
import {
  BULK_IMPORT_APPLY_LOCK_TTL_MS,
  BulkImportSessionService,
} from './bulk-import-session.service';
import { failedApplyResults } from './bulk-import-apply-failure';
import { hasBulkImportPermission } from './bulk-import-permissions';

interface ParsedSourceData {
  fileName: string;
  fileHash: string;
  sheetName: string;
  headers: string[];
  totalFileRows: number;
  windowStart: number;
  windowEnd: number;
  hasMoreRows: boolean;
  rows: Array<{ row_number: number; raw: Record<string, string> }>;
  buffer?: Buffer;
  /** Rows the sheet parser skipped and its file-level warnings, as warnings. */
  parserIssues: BulkImportRowIssue[];
}

/**
 * Adds up variant stock outcomes (products only): from row results of one
 * page, or from page summaries of the whole session. Undefined when no row
 * declared variant stock, so other entities keep their shape.
 */
function sumVariantStock(
  rows: BulkImportApplyRowResult[],
  pages: Array<BulkVariantStockSummary | undefined> = [],
): BulkVariantStockSummary | undefined {
  const total: BulkVariantStockSummary = {
    loaded_variants: 0,
    loaded_units: 0,
    not_loaded_variants: 0,
    not_loaded_by_reason: {},
  };
  let seen = false;
  for (const row of rows) {
    if (!row.variant_stock) continue;
    seen = true;
    for (const loaded of row.variant_stock.loaded) {
      total.loaded_variants++;
      total.loaded_units += loaded.quantity;
    }
    for (const skipped of row.variant_stock.not_loaded) {
      total.not_loaded_variants++;
      total.not_loaded_by_reason[skipped.code] =
        (total.not_loaded_by_reason[skipped.code] ?? 0) + 1;
    }
  }
  for (const page of pages) {
    if (!page) continue;
    seen = true;
    total.loaded_variants += page.loaded_variants;
    total.loaded_units += page.loaded_units;
    total.not_loaded_variants += page.not_loaded_variants;
    for (const [code, count] of Object.entries(page.not_loaded_by_reason)) {
      total.not_loaded_by_reason[code] =
        (total.not_loaded_by_reason[code] ?? 0) + count;
    }
  }
  return seen ? total : undefined;
}

/** FV0 · TV0.8: options of a dry run requested from the chat (Vex). */
export interface BulkDryRunOptions {
  /**
   * Hard cap of rows in the WHOLE file (not a window). Above it the dry run
   * refuses with a clear message and stages nothing.
   */
  maxTotalRows?: number;
}

/** «Este archivo tiene 600 filas; desde Vex puedes importar hasta 500. …» */
export function chatImportCapMessage(total: number, cap: number): string {
  return `Este archivo tiene ${total} filas; desde Vex puedes importar hasta ${cap}. Usa la pantalla de importación.`;
}

function assertWithinChatImportCap(total: number, cap: number): void {
  if (total > cap) {
    throw new VendixHttpException(
      ErrorCodes.SYS_VALIDATION_001,
      chatImportCapMessage(total, cap),
    );
  }
}

/** Nothing is written until the person says which of the columns it is. */
const rivalDecision = ({ field, columns }: RivalColumns): string =>
  `Las columnas ${columns.map((column) => `«${column}»`).join(', ')} dicen lo mismo (${field}) y solo se usa una. Pregunta a la persona cuál y vuelve a validar con column_mapping, por ejemplo ${JSON.stringify({ [columns[0]]: field })}.`;

@Injectable()
export class BulkImportService {
  private readonly logger = new Logger(BulkImportService.name);
  private readonly sheetParser = new SheetParserService();
  private readonly handlers = new Map<BulkImportEntity, BulkImportEntityHandler>();

  constructor(
    private readonly mapper: BulkColumnMapperService,
    private readonly sessions: BulkImportSessionService,
    private readonly attachments: VexiAttachmentsService,
    private readonly bulkUploadLogs: BulkUploadLogsService,
  ) {}

  registerHandler(handler: BulkImportEntityHandler): void {
    this.handlers.set(handler.entity, handler);
  }

  getHandler(entity: BulkImportEntity): BulkImportEntityHandler {
    const handler = this.handlers.get(entity);
    if (!handler) {
      throw new VendixHttpException(
        ErrorCodes.SYS_VALIDATION_001,
        `No hay un manejador de carga masiva registrado para "${entity}".`,
      );
    }
    return handler;
  }

  /**
   * Read-only header & content mapping preview (F4).
   * Parses the attachment or inline rows, detects columns via synonyms + content,
   * flags untrusted instructions, and detects key duplicates.
   */
  async mapColumns(dto: BulkMapColumnsDto): Promise<BulkImportColumnMapResult> {
    const rowOffset = Math.max(0, dto.row_offset ?? 0);
    const rowLimit = Math.min(
      BULK_IMPORT_MAX_RECORDS,
      Math.max(1, dto.row_limit ?? BULK_IMPORT_MAX_RECORDS),
    );
    const parsed = await this.loadSourceData({
      attachment_id: dto.attachment_id,
      rows: dto.rows,
      sheet: dto.sheet,
      rowOffset,
      rowLimit,
    });

    const rawRows = parsed.rows.map((r) => r.raw);
    const { mapped, headerToField, unmapped_with_data, missing_required, rivals } =
      this.mapper.mapHeaders(dto.entity, parsed.headers, rawRows);

    const untrustedWarnings = this.mapper.scanUntrustedContent(
      parsed.headers,
      parsed.rows,
    );

    const profile = this.mapper.getProfile(dto.entity);
    let detectedDuplicates = [] as BulkImportColumnMapResult['detected_duplicates'];
    if (profile.primaryUniqueField) {
      const keyItems: Array<{ row_number: number; value: string }> = [];
      for (const r of parsed.rows) {
        const mappedRow = this.mapper.applyMappingToRow(r.raw, headerToField);
        const keyVal = mappedRow[profile.primaryUniqueField];
        if (keyVal) {
          keyItems.push({ row_number: r.row_number, value: keyVal });
        }
      }
      detectedDuplicates = this.mapper.resolveDuplicates(
        keyItems,
        profile.primaryUniqueField,
        'reject',
      ).groups;
    }

    return {
      entity: dto.entity,
      file_name: parsed.fileName,
      sheet_name: parsed.sheetName,
      total_file_rows: parsed.totalFileRows,
      window_start: parsed.windowStart,
      window_end: parsed.windowEnd,
      has_more_rows: parsed.hasMoreRows,
      headers: parsed.headers,
      mapped,
      unmapped_with_data,
      missing_required,
      rivals,
      sample_rows: parsed.rows.slice(0, 5).map((r) => r.raw),
      untrusted_warnings: untrustedWarnings,
      suggested_uniqueness_rule:
        detectedDuplicates.length > 0 ? 'suffix' : undefined,
      detected_duplicates: detectedDuplicates,
    };
  }

  /**
   * Read-only dry-run validation & session staging (F1).
   * Writes NOTHING to business tables; saves the validated session in Redis
   * bound to `(store_id, user_id)`.
   */
  async dryRun(
    entity: BulkImportEntity,
    dto: BulkDryRunDto,
    opts: BulkDryRunOptions = {},
  ): Promise<BulkImportSessionRecord> {
    const handler = this.getHandler(entity);
    const storeId = RequestContextService.getStoreId();
    const userId = RequestContextService.getUserId();
    const organizationId = RequestContextService.getOrganizationId() ?? null;
    const permissions = RequestContextService.getContext()?.permissions ?? [];

    if (!storeId || !userId) {
      throw new VendixHttpException(
        ErrorCodes.AUTH_CONTEXT_001,
        'Contexto de tienda y usuario requerido para validar la carga masiva.',
      );
    }

    // With a whole-file cap (chat import) windows are ignored: the file is
    // analysed from its first row up to the cap, or refused.
    const rowOffset = opts.maxTotalRows ? 0 : Math.max(0, dto.row_offset ?? 0);
    const rowLimit = opts.maxTotalRows
      ? Math.min(BULK_IMPORT_MAX_RECORDS, opts.maxTotalRows)
      : Math.min(
          BULK_IMPORT_MAX_RECORDS,
          Math.max(1, dto.row_limit ?? BULK_IMPORT_MAX_RECORDS),
        );

    // FV0 · TV0.8 (R6 · RV0.8): a fiscal import from the chat is analysed
    // whole or not at all — never in windows — and above the cap it is
    // refused before any session exists.
    if (opts.maxTotalRows && Array.isArray(dto.rows)) {
      assertWithinChatImportCap(dto.rows.length, opts.maxTotalRows);
    }

    const parsed = await this.loadSourceData({
      attachment_id: dto.attachment_id,
      rows: dto.rows,
      sheet: dto.sheet,
      rowOffset,
      rowLimit,
    });

    if (opts.maxTotalRows) {
      assertWithinChatImportCap(parsed.totalFileRows, opts.maxTotalRows);
    }

    const rawRows = parsed.rows.map((r) => r.raw);
    const { mapped, headerToField, unmapped_with_data, missing_required, rivals } =
      this.mapper.mapHeaders(entity, parsed.headers, rawRows, dto.column_mapping);

    const untrustedWarnings = this.mapper.scanUntrustedContent(
      parsed.headers,
      parsed.rows,
    );

    const rawRowsWithMapped = parsed.rows.map((r) => ({
      row_number: r.row_number,
      raw: r.raw,
      mapped: this.mapper.applyMappingToRow(r.raw, headerToField),
    }));

    const input: BulkImportDryRunInput = {
      entity,
      mode: dto.mode ?? 'create',
      attachment_id: dto.attachment_id,
      rows: dto.rows,
      sheet: dto.sheet,
      row_offset: rowOffset,
      row_limit: rowLimit,
      column_mapping: dto.column_mapping,
      uniqueness_rule: dto.uniqueness_rule ?? 'reject',
      orphan_variant_policy: dto.orphan_variant_policy ?? 'ask',
      service_kind: dto.service_kind ?? 'auto',
      default_menu_name: dto.default_menu_name,
      default_section_name: dto.default_section_name,
      create_missing_dishes: dto.create_missing_dishes ?? false,
      opening_balance_date: dto.opening_balance_date,
    };

    const handlerResult = await handler.dryRun({
      store_id: storeId,
      organization_id: organizationId,
      user_id: userId,
      permissions,
      raw_rows: rawRowsWithMapped,
      headers: parsed.headers,
      mapped_columns: mapped,
      unmapped_with_data,
      missing_required,
      untrusted_warnings: untrustedWarnings,
      input,
    });

    const uploadType = handlerResult.upload_type ?? handler.defaultUploadType;
    const applyEndpoint =
      handlerResult.apply_endpoint ?? handler.defaultApplyEndpoint;

    let duplicateFileWarning: BulkImportSessionRecord['duplicate_file_warning'] =
      null;
    if (parsed.buffer) {
      try {
        const described = await this.bulkUploadLogs.describeFile(
          uploadType,
          parsed.buffer,
          parsed.fileName,
        );
        if (described.duplicate_of) {
          duplicateFileWarning = {
            id: described.duplicate_of.id,
            created_at:
              described.duplicate_of.created_at instanceof Date
                ? described.duplicate_of.created_at.toISOString()
                : String(described.duplicate_of.created_at),
            file_name: described.duplicate_of.file_name,
            status: described.duplicate_of.status,
          };
        }
      } catch (err: any) {
        this.logger.warn(
          `Could not check duplicate file log (${uploadType}): ${err?.message}`,
        );
      }
    }

    const summary = this.computeSummary(handlerResult.rows);
    const pendingDecisions = [...rivals.map(rivalDecision), ...handlerResult.pending_decisions];
    const status =
      pendingDecisions.length > 0
        ? 'needs_decision'
        : summary.valid_rows > 0
          ? 'ready'
          : 'failed';

    const now = new Date().toISOString();
    const session: BulkImportSessionRecord = {
      session_id: `bi_${randomUUID().replace(/-/g, '').slice(0, 20)}`,
      store_id: storeId,
      organization_id: organizationId,
      user_id: userId,
      entity,
      upload_type: uploadType,
      apply_endpoint: applyEndpoint,
      mode: input.mode,
      attachment_id: dto.attachment_id,
      file_name: parsed.fileName,
      file_hash: parsed.fileHash,
      sheet_name: parsed.sheetName,
      total_file_rows: parsed.totalFileRows,
      window_start: parsed.windowStart,
      window_end: parsed.windowEnd,
      has_more_rows: parsed.hasMoreRows,
      column_mapping: mapped,
      unmapped_with_data,
      missing_required,
      uniqueness_rule: input.uniqueness_rule,
      orphan_variant_policy: input.orphan_variant_policy,
      initial_load_requires_ack: handlerResult.initial_load_requires_ack,
      orphan_decision: handlerResult.orphan_decision,
      summary,
      rows: handlerResult.rows,
      issues: [...parsed.parserIssues, ...handlerResult.issues],
      duplicates: handlerResult.duplicates,
      untrusted_warnings: untrustedWarnings,
      variants_summary: handlerResult.variants_summary,
      duplicate_file_warning: duplicateFileWarning,
      handler_meta: handlerResult.handler_meta,
      status,
      pending_decisions: pendingDecisions,
      applied_pages: [],
      applied_row_numbers: [],
      created_at: now,
      updated_at: now,
    };

    await this.sessions.save(session);
    return session;
  }

  /**
   * Idempotent apply for a previously validated session (F1).
   * Always called through the permission-gated HTTP apply endpoint (and from Vex
   * exclusively via `write_endpoint` after human approval).
   *
   * `applyEndpoint` is the route being executed. It must be the session's own
   * `apply_endpoint`, and the caller must hold that route's permission: two
   * routes can share an entity (`services/apply` and `service-stations/apply`)
   * while requiring different permissions.
   */
  async apply(
    expectedEntity: BulkImportEntity,
    applyEndpoint: string,
    dto: BulkApplySessionDto,
    user?: unknown,
  ): Promise<BulkImportApplyResult> {
    let session = await this.sessions.getOrThrow(dto.session_id);
    if (session.entity !== expectedEntity) {
      throw new VendixHttpException(
        ErrorCodes.SYS_VALIDATION_001,
        `La sesión pertenece a "${session.entity}", no a "${expectedEntity}".`,
      );
    }
    if (session.apply_endpoint !== applyEndpoint) {
      throw new VendixHttpException(
        ErrorCodes.SYS_FORBIDDEN_001,
        `Esta sesión solo se puede aplicar por "${session.apply_endpoint}", no por "${applyEndpoint}".`,
      );
    }
    const requiredPermission = BULK_IMPORT_APPLY_PERMISSIONS[applyEndpoint];
    if (!requiredPermission || !hasBulkImportPermission(requiredPermission)) {
      throw new VendixHttpException(
        ErrorCodes.SYS_FORBIDDEN_001,
        `Aplicar esta carga exige el permiso "${requiredPermission ?? applyEndpoint}" y tu rol no lo tiene.`,
      );
    }

    // An open decision blocks every write. The orphan-variant question is the
    // only one an apply can answer, through `orphan_variant_policy`.
    const effectiveOrphanPolicy =
      dto.orphan_variant_policy ?? session.orphan_variant_policy;
    const openDecisions = session.pending_decisions.filter(
      (decision) =>
        !(
          effectiveOrphanPolicy !== 'ask' &&
          decision === session.orphan_decision
        ),
    );
    if (openDecisions.length > 0) {
      throw new VendixHttpException(
        ErrorCodes.SYS_CONFLICT_001,
        `La sesión tiene decisiones pendientes y no se aplica nada hasta resolverlas: ${openDecisions.join(' | ')}`,
      );
    }

    const offset = Math.max(0, dto.offset ?? 0);
    const limit = Math.min(
      BULK_IMPORT_MAX_RECORDS,
      Math.max(1, dto.limit ?? BULK_IMPORT_MAX_RECORDS),
    );
    const idempotencyKey =
      dto.idempotency_key?.trim() || `${session.session_id}:${offset}:${limit}`;

    const cached = await this.sessions.getCachedIdempotencyResult(
      session.store_id,
      session.session_id,
      idempotencyKey,
    );
    if (cached) {
      return { ...cached, replayed: true };
    }

    if (session.initial_load_requires_ack && dto.initial_load_ack !== true) {
      throw new VendixHttpException(
        ErrorCodes.PROD_BULK_INITIAL_LOAD_ACK_001,
        'Esta carga registra stock inicial en la ubicación por defecto. Confirma initial_load_ack=true antes de aplicar.',
      );
    }

    // One apply per session at a time, whatever its page or idempotency key.
    const storeId = session.store_id;
    const sessionId = session.session_id;
    const lockToken = await this.sessions.acquireApplyLock(storeId, sessionId);
    if (!lockToken) {
      throw new VendixHttpException(
        ErrorCodes.SYS_CONFLICT_001,
        'Esta sesión de carga masiva ya se está aplicando en otra solicitud. Espera a que termine y consulta el estado antes de reintentar.',
      );
    }
    const lockHeartbeat = setInterval(() => {
      this.sessions
        .renewApplyLock(storeId, sessionId, lockToken)
        .catch((err: unknown) =>
          this.logger.warn(
            `Could not renew bulk-import apply lock ${sessionId}: ${err instanceof Error ? err.message : String(err)}`,
          ),
        );
    }, BULK_IMPORT_APPLY_LOCK_TTL_MS / 4);
    lockHeartbeat.unref?.();

    try {
      // A previous apply may have finished while this one waited: read the
      // cached result and the applied rows again under the lock.
      const replay = await this.sessions.getCachedIdempotencyResult(
        storeId,
        sessionId,
        idempotencyKey,
      );
      if (replay) {
        return { ...replay, replayed: true };
      }
      session = await this.sessions.getOrThrow(dto.session_id);
      if (session.orphan_decision && effectiveOrphanPolicy !== 'ask') {
        // Saved with the page result, so later pages keep the same answer.
        session.orphan_variant_policy = effectiveOrphanPolicy;
        session.pending_decisions = session.pending_decisions.filter(
          (decision) => decision !== session.orphan_decision,
        );
      }

      const handler = this.getHandler(expectedEntity);
      const skipInvalid = dto.skip_invalid !== false;
      const alreadyApplied = new Set(session.applied_row_numbers);

      const pageSlice = session.rows.slice(offset, offset + limit);
      const candidates: BulkPreparedRow[] = [];
      const preSkippedResults: BulkImportApplyResult['results'] = [];

      for (const row of pageSlice) {
        if (alreadyApplied.has(row.row_number)) {
          preSkippedResults.push({
            row: row.row_number,
            status: 'skipped',
            code: 'ALREADY_APPLIED',
            message: 'Fila ya aplicada anteriormente en esta sesión.',
          });
          continue;
        }
        if (
          row.action === 'error' &&
          effectiveOrphanPolicy !== 'ask' &&
          this.isPendingOrphanRow(row)
        ) {
          // The orphan question was answered at apply time: never drop the
          // row silently.
          if (effectiveOrphanPolicy === 'discard') {
            preSkippedResults.push({
              row: row.row_number,
              status: 'skipped',
              code: 'ORPHAN_VARIANT_DISCARDED',
              message:
                'Variante sin producto padre descartada por orphan_variant_policy="discard"; no se creó nada.',
            });
            continue;
          }
          candidates.push({
            ...row,
            action: row.existing_id ? 'update' : 'create',
            issues: row.issues.map((issue) =>
              issue.code === 'ORPHAN_VARIANT'
                ? {
                    ...issue,
                    code: 'ORPHAN_VARIANT_STANDALONE',
                    severity: 'warning' as const,
                    message:
                      'Variante sin producto padre creada como producto independiente por orphan_variant_policy="create_standalone".',
                  }
                : issue,
            ),
          });
          continue;
        }
        if (row.action === 'error') {
          if (skipInvalid) {
            preSkippedResults.push({
              row: row.row_number,
              status: 'skipped',
              code: row.issues[0]?.code ?? 'ROW_INVALID',
              message:
                row.issues[0]?.message ?? 'Fila rechazada durante la validación.',
            });
            continue;
          }
          throw new VendixHttpException(
            ErrorCodes.SYS_VALIDATION_001,
            `La fila ${row.row_number} tiene errores de validación y skip_invalid=false.`,
          );
        }
        if (row.action === 'skip') {
          preSkippedResults.push({
            row: row.row_number,
            status: 'skipped',
            code: row.issues[0]?.code ?? 'ROW_SKIPPED',
            message: row.issues[0]?.message ?? 'Fila omitida según la regla configurada.',
          });
          continue;
        }
        candidates.push(row);
      }

      const options: BulkImportApplyOptions = {
        offset,
        limit,
        idempotency_key: idempotencyKey,
        skip_invalid: skipInvalid,
        orphan_variant_policy: effectiveOrphanPolicy,
        initial_load_ack: dto.initial_load_ack,
        user,
      };

      let handlerResults: BulkImportApplyResult['results'] = [];
      let pageFailed = false;
      if (candidates.length > 0) {
        try {
          handlerResults = await handler.applyPage(session, candidates, options);
        } catch (err: unknown) {
          this.logger.error(
            `Bulk-import page failed (${session.entity} ${session.session_id} offset ${offset}): ${err instanceof Error ? err.message : String(err)}`,
          );
          handlerResults = failedApplyResults(
            candidates,
            err,
            'APPLY_PAGE_FAILED',
          );
        }
        // A row the handler never answered was not confirmed either.
        const answered = new Set(handlerResults.map((result) => result.row));
        const unanswered = candidates.filter(
          (row) => !answered.has(row.row_number),
        );
        if (unanswered.length > 0) {
          handlerResults = [
            ...handlerResults,
            ...failedApplyResults(
              unanswered,
              new Error('el servicio no devolvió resultado para la fila'),
              'APPLY_PAGE_FAILED',
            ),
          ];
        }
        pageFailed = handlerResults.some(
          (result) =>
            result.code === 'APPLY_PAGE_FAILED' ||
            result.code === 'APPLY_BATCH_FAILED',
        );
      }

      const allResults = [...preSkippedResults, ...handlerResults].sort(
        (a, b) => a.row - b.row,
      );

      let created = 0;
      let updated = 0;
      let failed = 0;
      let skipped = 0;
      for (const item of allResults) {
        if (item.status === 'created') {
          created++;
          alreadyApplied.add(item.row);
        } else if (item.status === 'updated') {
          updated++;
          alreadyApplied.add(item.row);
        } else if (item.status === 'failed') {
          failed++;
        } else {
          skipped++;
        }
      }

      const successful = created + updated;
      const variantStock = sumVariantStock(allResults);
      const nextOffsetCandidate = offset + pageSlice.length;
      const done = nextOffsetCandidate >= session.rows.length;
      const remainingRows = Math.max(0, session.rows.length - nextOffsetCandidate);

      const pageStatus: BulkImportApplyResult['status'] =
        failed === 0
          ? 'completed'
          : successful > 0
            ? 'partial'
            : 'failed';

      session.applied_row_numbers = Array.from(alreadyApplied);
      session.applied_pages.push({
        offset,
        limit,
        idempotency_key: idempotencyKey,
        applied_at: new Date().toISOString(),
        successful,
        created,
        updated,
        failed,
        skipped,
        ...(variantStock ? { variant_stock: variantStock } : {}),
      });
      session.status = done
        ? failed === 0
          ? 'completed'
          : successful > 0
            ? 'partial'
            : 'failed'
        : 'applying';
      session.updated_at = new Date().toISOString();
      await this.sessions.save(session);

      // Best-effort log to store/bulk-uploads (QUI-1004)
      await this.bulkUploadLogs.trackSessionPage(
        session.upload_type,
        session.session_id,
        { file_name: session.file_name, file_hash: session.file_hash },
        {
          total: session.rows.length,
          successful,
          created,
          failed,
          skipped,
        },
      );

      const applyResult: BulkImportApplyResult = {
        session_id: session.session_id,
        entity: session.entity,
        idempotency_key: idempotencyKey,
        replayed: false,
        status: pageStatus,
        total_session_rows: session.rows.length,
        processed_in_page: pageSlice.length,
        successful,
        created,
        updated,
        failed,
        skipped,
        remaining_rows: remainingRows,
        next_offset: done ? null : nextOffsetCandidate,
        done,
        results: allResults,
        ...(variantStock ? { variant_stock: variantStock } : {}),
      };

      // A failed batch is not cached: retrying the same key processes only
      // the rows that were not confirmed (the rest are ALREADY_APPLIED).
      if (!pageFailed) {
        await this.sessions.saveIdempotencyResult(
          session.store_id,
          session.session_id,
          idempotencyKey,
          applyResult,
        );
      }

      return applyResult;
    } finally {
      clearInterval(lockHeartbeat);
      await this.sessions.releaseApplyLock(storeId, sessionId, lockToken);
    }
  }

  /**
   * FV8 · TV8: the staged session of the caller (same store and user), as
   * reviewed, so a confirmation preview shows exactly what would be applied.
   * Reads Redis only.
   */
  async getSessionRecord(sessionId: string): Promise<BulkImportSessionRecord> {
    return this.sessions.getOrThrow(sessionId);
  }

  /** Returns compact session progress without leaking raw payloads. */
  async getSessionStatus(sessionId: string) {
    const session = await this.sessions.getOrThrow(sessionId);
    const totalApplied = session.applied_pages.reduce(
      (acc, p) => acc + p.successful,
      0,
    );
    const totalFailed = session.applied_pages.reduce(
      (acc, p) => acc + p.failed,
      0,
    );
    const totalSkipped = session.applied_pages.reduce(
      (acc, p) => acc + p.skipped,
      0,
    );
    const processedRows = session.applied_pages.reduce(
      (acc, p) => acc + p.successful + p.failed + p.skipped,
      0,
    );

    return {
      session_id: session.session_id,
      entity: session.entity,
      mode: session.mode,
      status: session.status,
      file_name: session.file_name,
      sheet_name: session.sheet_name,
      apply_endpoint: session.apply_endpoint,
      total_file_rows: session.total_file_rows,
      window_start: session.window_start,
      window_end: session.window_end,
      has_more_rows: session.has_more_rows,
      summary: session.summary,
      pending_decisions: session.pending_decisions,
      applied_pages_count: session.applied_pages.length,
      applied_successful: totalApplied,
      applied_failed: totalFailed,
      applied_skipped: totalSkipped,
      remaining_rows: Math.max(0, session.rows.length - processedRows),
      variants_summary: session.variants_summary,
      variant_stock: sumVariantStock(
        [],
        session.applied_pages.map((p) => p.variant_stock),
      ),
      updated_at: session.updated_at,
    };
  }

  /** Compact view of a dry-run session suitable for Vex tool results. */
  formatSessionForAgent(session: BulkImportSessionRecord) {
    const MAX_ISSUES = 30;
    const MAX_PREVIEW = 8;

    return {
      validated: true,
      session_id: session.session_id,
      entity: session.entity,
      mode: session.mode,
      status: session.status,
      apply_endpoint: session.apply_endpoint,
      file_name: session.file_name,
      sheet_name: session.sheet_name,
      total_file_rows: session.total_file_rows,
      window_start: session.window_start,
      window_end: session.window_end,
      has_more_rows: session.has_more_rows,
      column_mapping: session.column_mapping,
      unmapped_with_data: session.unmapped_with_data,
      missing_required: session.missing_required,
      uniqueness_rule: session.uniqueness_rule,
      summary: session.summary,
      pending_decisions: session.pending_decisions,
      duplicates: session.duplicates.slice(0, 20),
      duplicates_truncated: session.duplicates.length > 20,
      variants_summary: session.variants_summary,
      initial_load_requires_ack: session.initial_load_requires_ack ?? false,
      duplicate_file_warning: session.duplicate_file_warning,
      untrusted_warnings: session.untrusted_warnings,
      issues: session.issues.slice(0, MAX_ISSUES),
      issues_truncated: session.issues.length > MAX_ISSUES,
      preview_rows: session.rows.slice(0, MAX_PREVIEW).map((r) => ({
        row: r.row_number,
        action: r.action,
        data: r.data,
        issues: r.issues.map((i) => i.message),
      })),
    };
  }

  /** A row whose only blocking issue is the unanswered orphan-variant question. */
  private isPendingOrphanRow(row: BulkPreparedRow): boolean {
    const errors = row.issues.filter((issue) => issue.severity === 'error');
    return (
      errors.length > 0 &&
      errors.every((issue) => issue.code === 'ORPHAN_VARIANT')
    );
  }

  private computeSummary(rows: BulkPreparedRow[]): BulkImportSessionSummary {
    let valid_rows = 0;
    let invalid_rows = 0;
    let warning_rows = 0;
    let will_create = 0;
    let will_update = 0;
    let will_skip = 0;

    for (const row of rows) {
      if (row.action === 'error') {
        invalid_rows++;
      } else if (row.action === 'skip') {
        will_skip++;
      } else {
        valid_rows++;
        if (row.action === 'create') will_create++;
        else if (row.action === 'update') will_update++;
      }
      if (row.issues.some((i) => i.severity === 'warning')) {
        warning_rows++;
      }
    }

    return {
      total_rows: rows.length,
      valid_rows,
      invalid_rows,
      warning_rows,
      will_create,
      will_update,
      will_skip,
    };
  }

  private async loadSourceData(params: {
    attachment_id?: string;
    rows?: Record<string, unknown>[];
    sheet?: string;
    rowOffset: number;
    rowLimit: number;
  }): Promise<ParsedSourceData> {
    if (params.attachment_id) {
      const payload = await this.attachments.read(params.attachment_id);
      const detected = detectIngestFile({
        buffer: payload.buffer,
        originalName: payload.original_name,
        mimeType: payload.mime_type,
      });
      if (!detected || detected.kind !== 'sheet' || !detected.sheetFormat) {
        throw new VendixHttpException(
          ErrorCodes.SYS_VALIDATION_001,
          `El adjunto "${payload.original_name}" no es una hoja de cálculo válida (XLSX, XLS o CSV).`,
        );
      }

      const parsed = this.sheetParser.parse(
        payload.buffer,
        detected.sheetFormat,
        {
          maxRows: 10000,
        },
      );
      if (!parsed.tables.length) {
        throw new VendixHttpException(
          ErrorCodes.SYS_VALIDATION_001,
          `El archivo "${payload.original_name}" no contiene tablas legibles.`,
        );
      }

      const table = params.sheet
        ? parsed.tables.find(
            (t) => t.sheet.toLowerCase() === params.sheet!.trim().toLowerCase(),
          )
        : parsed.tables[0];
      if (!table) {
        const available = parsed.tables.map((t) => `"${t.sheet}"`).join(', ');
        throw new VendixHttpException(
          ErrorCodes.BULK_IMPORT_SHEET_NOT_FOUND_001,
          `La hoja "${params.sheet}" no existe en "${payload.original_name}". Hojas disponibles: ${available}.`,
        );
      }

      // Single-sheet files tag no `sheet` on skipped rows; multi-sheet files
      // tag every one, so only the chosen sheet's rows are reported.
      const parserIssues: BulkImportRowIssue[] = [
        ...parsed.skipped
          .filter((s) => !s.sheet || s.sheet === table.sheet)
          .map((s) => ({
            row: s.row,
            code: 'SOURCE_ROW_SKIPPED',
            severity: 'warning' as const,
            message: s.row_end
              ? `Filas ${s.row} a ${s.row_end} no se leyeron: ${s.message}`
              : `Fila ${s.row} no se leyó: ${s.message}`,
          })),
        ...parsed.warnings.map((message) => ({
          row: 0,
          code: 'SOURCE_FILE_WARNING',
          severity: 'warning' as const,
          message,
        })),
      ];

      const totalFileRows = table.rows.length;
      const sliceRows = table.rows.slice(
        params.rowOffset,
        params.rowOffset + params.rowLimit,
      );
      const sliceRowNumbers = table.row_numbers.slice(
        params.rowOffset,
        params.rowOffset + params.rowLimit,
      );
      const fileHash = createHash('sha256').update(payload.buffer).digest('hex');

      return {
        fileName: payload.original_name,
        fileHash,
        sheetName: table.sheet,
        headers: table.headers,
        totalFileRows,
        windowStart: params.rowOffset,
        windowEnd: params.rowOffset + sliceRows.length,
        hasMoreRows: params.rowOffset + sliceRows.length < totalFileRows,
        rows: sliceRows.map((raw, idx) => ({
          row_number: sliceRowNumbers[idx] ?? params.rowOffset + idx + 2,
          raw,
        })),
        buffer: payload.buffer,
        parserIssues,
      };
    }

    if (Array.isArray(params.rows) && params.rows.length > 0) {
      if (params.rows.length > BULK_IMPORT_MAX_RECORDS) {
        throw new VendixHttpException(
          ErrorCodes.SYS_VALIDATION_001,
          `El máximo por operación es de ${BULK_IMPORT_MAX_RECORDS} registros.`,
        );
      }
      const headerSet = new Set<string>();
      for (const row of params.rows) {
        if (row && typeof row === 'object') {
          for (const k of Object.keys(row)) headerSet.add(k);
        }
      }
      const headers = Array.from(headerSet);
      const slice = params.rows.slice(
        params.rowOffset,
        params.rowOffset + params.rowLimit,
      );
      const canonical = JSON.stringify(params.rows);
      const fileHash = createHash('sha256').update(canonical).digest('hex');

      return {
        fileName: 'inline-rows.json',
        fileHash,
        sheetName: 'inline',
        headers,
        totalFileRows: params.rows.length,
        windowStart: params.rowOffset,
        windowEnd: params.rowOffset + slice.length,
        hasMoreRows: params.rowOffset + slice.length < params.rows.length,
        rows: slice.map((row, idx) => {
          const raw: Record<string, string> = {};
          for (const h of headers) {
            const val = row?.[h];
            raw[h] = val === null || val === undefined ? '' : String(val).trim();
          }
          return { row_number: params.rowOffset + idx + 1, raw };
        }),
        parserIssues: [],
      };
    }

    throw new VendixHttpException(
      ErrorCodes.SYS_VALIDATION_001,
      'Debes indicar attachment_id (archivo Excel/CSV adjunto) o rows (lista de registros).',
    );
  }
}
