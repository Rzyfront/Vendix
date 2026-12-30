import { Injectable, Logger } from '@nestjs/common';
import { ErrorCodes, VendixHttpException } from '@common/errors';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { assertImportTargetOn } from '../common/import-scope';
import { IMPORT_PERMISSIONS, isImportDeferredKind, type ImportRunStatus } from '../contracts/imports-contract';
import { ImportDuplicateFileCheck } from '../ingest/duplicate-file.check';
import { ImportRunsService } from '../runs/import-runs.service';
import { ImportSplitService } from '../split/import-split.service';
import { ImportRunAccessService } from '../staging/import-run-access.service';
import { ImportRunLifecycleService } from '../staging/import-run-lifecycle.service';
import { STAGING_IGNORED_TABLE_STATUSES } from '../staging/staging.types';
import { ImportArchiveQueryService, importArchiveLabel, type ImportArchiveSet } from './import-archive-query.service';
import { ImportSourceArchiveService } from './import-source-archive.service';

const NOT_ALLOWED_TEXT = 'No tienes permiso para importar datos del sistema anterior.';
const NOT_IMPORTABLE_TEXT = 'Estos datos quedaron solo para consulta: Vendix no los importa desde aquí.';
const DELETED_TEXT = 'El archivo original ya se eliminó. Para importar estos datos, súbelo de nuevo.';
const NOT_KEPT_TEXT = 'Esta importación no tiene un archivo original guardado. Para importar estos datos, súbelo de nuevo.';

export interface ImportFromArchiveView {
  public_id: string;
  /** `uploaded`: over the row limit; its own screen offers what to do. */
  status: Extract<ImportRunStatus, 'uploaded' | 'analyzing'>;
}

/**
 * «Importar ahora» (§18.2, u6-16; D21, S25).
 *
 * Como dueño que en enero importó un libro cuando Vendix aún no cargaba
 * empleados, quiero importar su hoja de Empleados sin volver a buscar ni subir
 * el archivo, y revisarla antes de que cambie algo.
 *
 * It makes a new import of the kept original, analyzed as any other: with its
 * preview and its confirmation, so nothing is loaded here and what the store
 * already has comes out as «Ya existe». The import it came from does not change.
 */
@Injectable()
export class ImportFromArchiveService {
  private readonly logger = new Logger(ImportFromArchiveService.name);

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly sets: ImportArchiveQueryService,
    private readonly access: ImportRunAccessService,
    private readonly originals: ImportSourceArchiveService,
    private readonly duplicates: ImportDuplicateFileCheck,
    private readonly runs: ImportRunsService,
    private readonly lifecycle: ImportRunLifecycleService,
    private readonly split: ImportSplitService,
  ) {}

  async start(archiveId: string, again: boolean): Promise<ImportFromArchiveView> {
    this.assertAllowed();
    const set = await this.sets.open(archiveId);
    if (!(await this.sets.leftOut([set])).has(set.id)) throw conflict(NOT_IMPORTABLE_TEXT, { reason: 'not_importable' });
    // A type that arrives in a later phase says so; one that is only to consult never loads.
    if (isImportDeferredKind(set.kind)) assertImportTargetOn(set.kind);
    if (!this.sets.isLoadable(set.kind)) throw conflict(NOT_IMPORTABLE_TEXT, { reason: 'not_importable' });

    const original = await this.originalOf(set);
    if (!again) await this.assertNotImported(set);
    // Before the import exists: a refusal leaves nothing behind.
    await this.duplicates.assertNotOpenElsewhere(
      { id: 0, split_group_id: null, parent_run_id: null, confirmed_at: null },
      original.sha256,
    );

    const { public_id } = await this.runs.create({ origin: 'ui' });
    try {
      await this.lifecycle.attachArchived(public_id, original);
      try {
        await this.split.assertAnalyzeRowLimit(public_id);
      } catch (error) {
        // Its screen says how many rows it has and offers to divide it.
        if ((error as VendixHttpException)?.errorCode === ErrorCodes.IMPORT_RUN_ROW_LIMIT.code) return { public_id, status: 'uploaded' };
        throw error;
      }
      const { revision } = await this.access.authored(public_id);
      await this.lifecycle.analyze(public_id, { revision });
      return { public_id, status: 'analyzing' };
    } catch (error) {
      // Left open it would hold the file, and the next «Importar ahora» would be refused.
      await this.runs.cancel(public_id).catch((failure: unknown) => {
        this.logger.warn(`Import run ${public_id} not discarded: ${(failure as Error)?.message}`);
      });
      throw error;
    }
  }

  /** The decorator admits any of its permissions, and this asks for both. */
  private assertAllowed(): void {
    const { is_super_admin, permissions = [] } = this.access.context();
    const needed = [IMPORT_PERMISSIONS.use, IMPORT_PERMISSIONS.archive_read];
    const missing = is_super_admin ? [] : needed.filter((permission) => !permissions.includes(permission));
    if (missing.length) {
      throw new VendixHttpException(ErrorCodes.SYS_FORBIDDEN_001, NOT_ALLOWED_TEXT, {
        missing_permissions: missing.map((permission) => ({ permission })),
      });
    }
  }

  /** The kept file. Its preview shows every sheet, so it asks for what seeing it whole does. */
  private async originalOf(set: ImportArchiveSet) {
    const run = await this.access.visible(set.run.public_id);
    await this.originals.assertMayShow(run, set.source_id);
    const source = await this.prisma.import_sources.findFirst({
      where: { id: set.source_id, run_id: run.id, store_id: run.store_id },
      select: { id: true, archive_key: true, archived_at: true, archive_deleted_at: true, sha256: true, file_name: true, mime: true },
    });
    if (source?.archive_deleted_at) throw new VendixHttpException(ErrorCodes.IMPORT_SOURCE_NOT_FOUND, DELETED_TEXT);
    if (!source?.archive_key || !source.archived_at) throw new VendixHttpException(ErrorCodes.IMPORT_SOURCE_NOT_FOUND, NOT_KEPT_TEXT);
    return { source_id: source.id, archive_key: source.archive_key, sha256: source.sha256, file_name: source.file_name, mime: source.mime ?? '' };
  }

  /** 409 when an import of this same file already loaded this table; the person may do it again. */
  private async assertNotImported(set: ImportArchiveSet): Promise<void> {
    const loaded = await this.prisma.import_tables.findMany({
      where: {
        store_id: set.run.store_id,
        run_id: { not: set.run.id },
        table_key: set.table_key,
        target_key: set.kind,
        status: { notIn: [...STAGING_IGNORED_TABLE_STATUSES] },
        source: { is: { sha256: set.source.sha256 } },
        run: { is: { status: { in: ['completed', 'partial', 'partially_reverted'] } } },
      },
      orderBy: { id: 'desc' },
      select: { run: { select: { public_id: true, number: true, user_id: true } } },
    });
    if (loaded.length === 0) return;
    const seen = loaded.find(({ run }) => this.access.canOpen(run))?.run;
    const label = importArchiveLabel(set.kind);
    throw conflict(
      `«${label}» de este archivo ya se importó${seen ? ` en la importación #${seen.number}` : ''}. Si lo importas otra vez, lo que ya tienes saldrá como «Ya existe».`,
      { reason: 'already_imported', ...(seen ? { run_public_id: seen.public_id, run_number: seen.number } : {}) },
    );
  }
}

const conflict = (message: string, details: Record<string, unknown>): VendixHttpException =>
  new VendixHttpException(ErrorCodes.IMPORT_RUN_STATE_CONFLICT, message, details);
