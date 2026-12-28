import { createHash } from 'node:crypto';
import { HttpException, Injectable, Logger, Optional } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { detectImportFile } from '@common/ai-ingest/ingest-file.detector';
import { AuditService } from '@common/audit/audit.service';
import { ErrorCodes, VendixHttpException } from '@common/errors';
import { S3Service } from '@common/services/s3.service';
import { StorePrismaService } from '../../../../../prisma/services/store-prisma.service';
import { ReceivedDocumentsService } from '../../../../received-documents/received-documents.service';
import { ReceivedDocumentsContextService } from '../../../../received-documents/services/received-documents-context.service';
import { ImportSourceArchiveService } from '../../archive/import-source-archive.service';
import { LOAD_END_TX } from '../../apply/import-apply.repository';
import { tenantWhere } from '../../common/import-tenant-sql';
import { IMPORTS_S3_PREFIX, checkImportRunTransition } from '../../contracts/imports-contract';
import { ImportRunTransitionHooks } from '../../runs/import-run-hooks';
import { recordRegisteredRows, settleRowOutcomes, writeOutcomesOutsideTheLoad } from '../../outcomes/import-row-outcomes.store';
import { ImportRunAccessService, stagingEditLease } from '../../staging/import-run-access.service';
import {
  STAGING_IGNORED_TABLE_STATUSES,
  STAGING_UNCONFIRMABLE_TABLE_STATUSES,
  importPendingAnalysis,
  isStagingTableReplaced,
  type StagingRunRecord,
} from '../../staging/staging.types';
import { UBL_DERIVED_TARGET } from '../tabular/xml.extractor';
import { zipTabularEntries } from '../tabular/zip.extractor';
import { onlyReceivedXmlLeft } from './received-xml-close';
import { RECEIVED_XML_PERMISSION, receivedXmlDeliveryOf, receivedXmlRunAccepts } from './received-xml-delivery';
import { claimReceivedXml, saveReceivedXml } from './received-xml-delivery.store';

export const RECEIVED_XML_AUDIT_ACTION = 'import.received_document_registered';

const TABLE_ID = /^\d{1,18}$/;
const BUSY_TEXT = 'Ya estamos registrando este documento. Espera un momento.';
const RETRY_TEXT = 'No pudimos registrar el documento. Tu archivo sigue guardado: intenta de nuevo en un momento.';
const FILE_GONE_TEXT = 'El archivo de este documento ya no está disponible. Súbelo de nuevo.';
const NOT_UBL_TEXT = 'Este archivo no trae un documento electrónico (XML) para registrar.';

interface XmlTable {
  id: bigint;
  run_id: number;
  store_id: number;
  source_id: number;
  table_key: string;
  status: string;
  target_key: string | null;
  decided_by: unknown;
}

const TABLE_SELECT = {
  id: true,
  run_id: true,
  store_id: true,
  source_id: true,
  table_key: true,
  status: true,
  target_key: true,
  decided_by: true,
} as const;

/** What a client may read of a failure; `null` = ours (S3, database), told apart from a refusal. */
function refusalOf(error: unknown): string | null {
  if (!(error instanceof HttpException) || error.getStatus() >= 500) return null;
  const response = error.getResponse() as string | { message?: unknown };
  const message = typeof response === 'string' ? response : response?.message;
  if (Array.isArray(message)) return message.join('; ');
  return typeof message === 'string' ? message : error.message;
}

/**
 * «Registrar en Documentos recibidos» (odd/tasks/importador-universal.md
 * §5.3.3 «XML UBL (E12)», §11.3 point 1; unit u3-18). Fiscal: the importer
 * writes no document and undoes none; it hands the file of the run to
 * `ReceivedDocumentsService.importXml`, the service of `POST
 * invoicing/received-documents/import/xml` (D4), and keeps the document id in
 * its table. 0 items, 0 effects.
 *
 * The original: nothing here deletes a file. The run stays in review until
 * every document it brought is registered, and only then goes `ready →
 * completed` (`handed_off`), whose `import.run.finished` deletes the working
 * copy (D5) after `archive.secure` kept the original (D21). With an error the
 * table says why, the run does not move and the file stays until the draft
 * expires. In a mixed run loaded first, the document is read from the kept
 * original.
 *
 * Who: the AUTHOR with `store:imports:use` (the controller) and
 * `invoicing:received:import` (here, 403). Another store → 404.
 */
@Injectable()
export class ImportReceivedXmlService {
  private readonly logger = new Logger(ImportReceivedXmlService.name);

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly access: ImportRunAccessService,
    private readonly s3: S3Service,
    private readonly archive: ImportSourceArchiveService,
    private readonly documents: ReceivedDocumentsService,
    private readonly contexts: ReceivedDocumentsContextService,
    @Optional() private readonly hooks?: ImportRunTransitionHooks,
    @Optional() private readonly audit?: AuditService,
  ) {}

  /** Registers the document of the table once; asking again answers the same document. */
  async register(publicId: string, tableId: string): Promise<{ run: StagingRunRecord; document_id: number }> {
    const run = await this.access.authored(publicId);
    this.assertCanRegister();
    const table = await this.xmlTable(run, tableId);
    const known = receivedXmlDeliveryOf(table);
    if (known?.status === 'registered') {
      return { run: await this.closeWhenDone(run), document_id: known.document_id };
    }
    this.assertRegistrable(run, table);

    const db = this.prisma.withoutScope();
    if (!(await claimReceivedXml(db, table, new Date()))) {
      throw new VendixHttpException(ErrorCodes.IMPORT_RUN_STATE_CONFLICT, BUSY_TEXT);
    }
    let documentId: number;
    try {
      const file = await this.xmlOf(run, table);
      const result = await this.documents.importXml(await this.contexts.resolveStore(), file);
      if (!('id' in result)) {
        // Another store of the organization has it: nothing was created here.
        throw new VendixHttpException(ErrorCodes.IMPORT_RUN_STATE_CONFLICT, result.message);
      }
      documentId = result.id;
    } catch (error) {
      const message = refusalOf(error);
      if (message === null) this.logger.error(`Received XML of import run ${run.public_id} not registered: ${(error as Error)?.message}`);
      await saveReceivedXml(db, table, { status: 'failed', at: new Date().toISOString(), message: message ?? RETRY_TEXT });
      throw message === null ? new VendixHttpException(ErrorCodes.IMPORT_INFRA_UNAVAILABLE, RETRY_TEXT) : error;
    }
    // The document exists: failing to note it here is not failing to register it. The
    // claim expires and the same action finds that document again.
    await saveReceivedXml(db, table, { status: 'registered', at: new Date().toISOString(), document_id: documentId }).catch((error: unknown) =>
      this.logger.error(`Received XML of import run ${run.public_id} registered but not noted: ${(error as Error)?.message}`),
    );
    // Loaded before: its row already had a result, and now it says where the document went.
    await recordRegisteredRows(db, table).catch((error: unknown) =>
      this.logger.warn(`Result of the received XML of import run ${run.public_id} not updated: ${(error as Error)?.message}`),
    );
    await this.audit
      ?.log({
        userId: run.user_id,
        storeId: run.store_id,
        organizationId: run.organization_id,
        action: RECEIVED_XML_AUDIT_ACTION,
        resource: 'import_run',
        resourceId: run.id,
        metadata: { public_id: run.public_id, table_id: table.id.toString(), received_document_id: documentId },
      })
      .catch(() => undefined);
    return { run: await this.closeWhenDone(run), document_id: documentId };
  }

  // ─── Rules ────────────────────────────────────────────────────────────────

  private assertCanRegister(): void {
    const ctx = this.access.context();
    if (ctx.is_super_admin || (ctx.permissions ?? []).includes(RECEIVED_XML_PERMISSION)) return;
    throw new VendixHttpException(ErrorCodes.AUTH_PERM_001, 'Necesitas permiso para importar documentos recibidos.');
  }

  /** The XML table of the run (not replaced nor ignored); 404 otherwise. */
  private async xmlTable(run: StagingRunRecord, tableId: string): Promise<XmlTable> {
    const table =
      typeof tableId === 'string' && TABLE_ID.test(tableId)
        ? ((await this.prisma.withoutScope().import_tables.findFirst({
            where: tenantWhere({ store_id: run.store_id }, { id: BigInt(tableId), run_id: run.id }),
            select: TABLE_SELECT,
          })) as XmlTable | null)
        : null;
    if (
      !table ||
      table.target_key !== 'received_documents_xml' ||
      isStagingTableReplaced(table) ||
      STAGING_IGNORED_TABLE_STATUSES.includes(table.status)
    ) {
      throw new VendixHttpException(ErrorCodes.IMPORT_RUN_NOT_FOUND);
    }
    return table;
  }

  private assertRegistrable(run: StagingRunRecord, table: XmlTable): void {
    if (!receivedXmlRunAccepts(run.status)) {
      throw new VendixHttpException(
        ErrorCodes.IMPORT_RUN_STATE_CONFLICT,
        'Este documento todavía no se puede registrar o la importación ya terminó sin cargarse.',
      );
    }
    if (run.status !== 'ready') return;
    this.access.assertNoEditInFlight(run);
    // A corrected file may be about to replace this one.
    if (importPendingAnalysis(run).length > 0 || STAGING_UNCONFIRMABLE_TABLE_STATUSES.includes(table.status)) {
      throw new VendixHttpException(ErrorCodes.IMPORT_RUN_STATE_CONFLICT, 'Hay archivos sin analizar. Analízalos antes de registrar el documento.');
    }
  }

  // ─── The file ─────────────────────────────────────────────────────────────

  /** The XML of the table as an upload of today's route: the source itself, or its entry of the ZIP. */
  private async xmlOf(run: StagingRunRecord, table: XmlTable): Promise<Express.Multer.File> {
    const source = await this.prisma.withoutScope().import_sources.findFirst({
      where: tenantWhere({ store_id: run.store_id }, { id: table.source_id, run_id: run.id }),
      select: { id: true, s3_key: true, sha256: true, storage_status: true, file_name: true },
    });
    if (!source) throw new VendixHttpException(ErrorCodes.IMPORT_SOURCE_NOT_FOUND, FILE_GONE_TEXT);
    const bytes = await this.originalOf(run, source);
    const entry = /^z(\d+)-/.exec(table.table_key);
    let xml: { name: string; data: Buffer } | null = null;
    if (!entry) {
      xml = { name: source.file_name, data: bytes };
    } else {
      // Same walk and numbering as the extractor that named the table.
      let index = 0;
      for await (const item of zipTabularEntries(bytes, undefined)) {
        if (++index !== Number(entry[1])) continue;
        xml = { name: item.name.split('/').pop() || item.name, data: item.data };
        break;
      }
    }
    if (!xml || detectImportFile({ buffer: xml.data, originalName: xml.name })?.derived_target !== UBL_DERIVED_TARGET) {
      throw new VendixHttpException(ErrorCodes.IMPORT_ROW_INVALID, NOT_UBL_TEXT);
    }
    return {
      fieldname: 'file',
      originalname: xml.name,
      encoding: '7bit',
      mimetype: 'application/xml',
      size: xml.data.length,
      buffer: xml.data,
    } as Express.Multer.File;
  }

  /** The working copy while it exists; once the load deleted it, the kept original (D21). */
  private async originalOf(
    run: StagingRunRecord,
    source: { id: number; s3_key: string | null; sha256: string; storage_status: string },
  ): Promise<Buffer> {
    if (source.storage_status !== 'stored' || !source.s3_key) {
      // Read by the server for its own step: not a download of the person.
      return this.archive.readForServer(run.public_id, String(source.id));
    }
    // The key comes from the row; it is only read under the tenant's prefix.
    if (!source.s3_key.startsWith(`${IMPORTS_S3_PREFIX}${run.organization_id}/${run.store_id}/`)) {
      throw new VendixHttpException(ErrorCodes.IMPORT_SOURCE_NOT_FOUND, FILE_GONE_TEXT);
    }
    const body = await this.s3.downloadFile(source.s3_key);
    if (createHash('sha256').update(body).digest('hex') !== source.sha256.toLowerCase()) {
      throw new VendixHttpException(ErrorCodes.IMPORT_SOURCE_HASH_INVALID);
    }
    return body;
  }

  // ─── The end of the run ───────────────────────────────────────────────────

  /**
   * Closes the run when the registered documents were all it had. Anything
   * else to load, answer, read or register keeps it in review, with its files. The
   * document is registered whatever happens here: a failure only leaves the
   * run open, and the same action (or the expiry) closes it.
   */
  private async closeWhenDone(before: StagingRunRecord): Promise<StagingRunRecord> {
    try {
      return await this.close(before);
    } catch (error) {
      this.logger.warn(`Import run ${before.public_id} not closed after registering its document: ${(error as Error)?.message}`);
      return this.access.reload(before).catch(() => before);
    }
  }

  private async close(before: StagingRunRecord): Promise<StagingRunRecord> {
    const run = await this.access.reload(before);
    if (run.status !== 'ready' || stagingEditLease(run) || importPendingAnalysis(run).length > 0) return run;
    const db = this.prisma.withoutScope();
    const mine = { run_id: run.id };
    const [tables, sources, cards] = await Promise.all([
      db.import_tables.findMany({
        where: tenantWhere({ store_id: run.store_id }, mine),
        select: { id: true, source_id: true, table_key: true, locator: true, is_manual: true, status: true, target_key: true, decided_by: true },
      }),
      db.import_sources.findMany({
        where: tenantWhere({ store_id: run.store_id }, mine),
        select: { id: true, pages_failed_ai: true, pages_pending: true },
      }),
      db.import_decisions.findMany({
        where: tenantWhere({ store_id: run.store_id }, { ...mine, status: 'open' }),
        select: { table_id: true },
      }),
    ]);
    if (!onlyReceivedXmlLeft(tables, sources, cards)) return run;
    const check = checkImportRunTransition(
      { status: 'ready' },
      { status: 'completed' },
      { pages_done: 0, completed_at: run.completed_at, close_reason: 'handed_off' },
    );
    if (!check.ok) return run;
    try {
      await this.archive.secure(run);
    } catch (error) {
      this.logger.warn(`Import run ${run.public_id} stays open, its original could not be kept: ${(error as Error)?.message}`);
      return run;
    }
    let moved: number;
    try {
      // Its rows get their result with the move, like in any load: registered (§18.1).
      await writeOutcomesOutsideTheLoad(db as unknown as Prisma.TransactionClient, run);
      moved = await db.$transaction(async (tx: Prisma.TransactionClient) => {
        // The revision too: a file added meanwhile is not lost with the run.
        const { count } = await tx.import_runs.updateMany({
          where: tenantWhere({ store_id: run.store_id }, { id: run.id, status: 'ready', revision: run.revision }),
          // No `undo_until`: there is nothing to undo.
          // Its original was kept: its historical archive is due, like after a load (§18.2, u6-02).
          data: { status: 'completed', close_reason: 'handed_off', archive_status: 'pending', ...(check.sets_completion ? { completed_at: new Date() } : {}) },
        });
        if (count > 0) await settleRowOutcomes(tx, run);
        return count;
        // The same time as the end of a load: a big sheet left out is counted here too.
      }, LOAD_END_TX);
    } catch (error) {
      this.logger.warn(`Import run ${run.public_id} stays open, its result could not be written: ${(error as Error)?.message}`);
      return run;
    }
    if (moved === 0) {
      await this.archive.discardIfEnded(run);
      return this.access.reload(run);
    }
    await this.hooks?.afterMove({
      run_id: run.id,
      store_id: run.store_id,
      from: { status: 'ready' },
      to: { status: 'completed' },
      sets_completion: check.sets_completion,
    });
    return this.access.reload(run);
  }
}
