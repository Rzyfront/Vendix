import { Injectable, Logger } from '@nestjs/common';
import { ErrorCodes, VendixHttpException } from '@common/errors';
import { S3Service } from '@common/services/s3.service';
import { purgeS3Versions } from '../../cleanup/import-s3-purge';
import { ImportArchiveAttachmentsRepository } from '../attachments/import-archive-attachments.repository';
import { ImportArchiveAttachmentsService, attachmentsOwner } from '../attachments/import-archive-attachments.service';
import type { ImportArchiveSetDeleteDto } from '../dto/import-archive-erasure.dto';
import { ImportArchiveExportService } from '../import-archive-export.service';
import { IMPORT_ARCHIVE_AUDIT_ACTIONS, ImportArchiveQueryService, type ImportArchiveSet } from '../import-archive-query.service';
import { IMPORT_ORIGINAL_DELETE_WORD, ImportSourceArchiveService } from '../import-source-archive.service';
import { importArchiveSetPrefix } from './import-archive-content';
import { ImportArchiveErasureRepository } from './import-archive-erasure.repository';
import { ImportArchiveStoreLock } from './import-archive-store-lock';

const NOT_WHOLE_TEXT = 'Todavía estamos guardando los datos de esta importación. Cuando terminen puedes eliminarlos.';
const UNAVAILABLE_TEXT = 'No pudimos terminar de eliminar estos datos. Intenta de nuevo en un momento.';

/**
 * «Eliminar conjunto completo» (§18.2, u6-14): its rows, its documents and
 * every version of both, for good. What was loaded in Vendix does not change.
 *
 * Como dueño de una tienda, quiero eliminar por completo los datos de un
 * archivo que ya no necesito, para no guardar información de más.
 */
@Injectable()
export class ImportArchiveSetErasureService {
  private readonly logger = new Logger(ImportArchiveSetErasureService.name);

  constructor(
    private readonly repo: ImportArchiveErasureRepository,
    private readonly files: ImportArchiveAttachmentsRepository,
    private readonly attachments: ImportArchiveAttachmentsService,
    private readonly archive: ImportArchiveQueryService,
    private readonly originals: ImportSourceArchiveService,
    private readonly downloads: ImportArchiveExportService,
    private readonly lock: ImportArchiveStoreLock,
    private readonly s3: S3Service,
  ) {}

  async remove(archiveId: string, dto: ImportArchiveSetDeleteDto): Promise<{ archive_id: number; rows: number; attachments: number; original_deleted: boolean }> {
    const set = await this.archive.open(archiveId);
    if (dto.typed_confirmation.trim().toUpperCase() !== IMPORT_ORIGINAL_DELETE_WORD) {
      throw new VendixHttpException(ErrorCodes.SYS_VALIDATION_001, `Escribe ${IMPORT_ORIGINAL_DELETE_WORD} para confirmar.`);
    }
    return this.lock.hold(set.run.store_id, () => this.drop(set, dto));
  }

  private async drop(set: ImportArchiveSet, dto: ImportArchiveSetDeleteDto) {
    await this.assertWhole(set);
    const { archived_at, archive_deleted_at } = set.source;
    // It says why when it cannot, and then nothing was deleted.
    const original = dto.with_original === true && archived_at !== null && archive_deleted_at === null;
    if (original) await this.originals.remove(set.run.public_id, String(set.source_id), dto.typed_confirmation);
    const owner = attachmentsOwner(set);
    try {
      // Before, so that a cut leaves no Excel of a set that nobody can delete again; after, for one asked meanwhile.
      await this.downloads.forgetStore(owner);
      await this.files.condemnAll(owner);
      const attachments = await this.attachments.purgeCondemned(owner);
      const { complete } = await purgeS3Versions(this.s3, importArchiveSetPrefix(set));
      if (!complete) throw new Error('versions of the rows left');
      const rows = await this.repo.dropSet(set);
      await this.archive.record(set, IMPORT_ARCHIVE_AUDIT_ACTIONS.set_deleted, { rows, attachments, original_deleted: original });
      await this.downloads.forgetStore(owner);
      return { archive_id: set.id, rows, attachments, original_deleted: original };
    } catch (error) {
      if (error instanceof VendixHttpException) throw error;
      this.logger.error(`Archive ${set.id} not deleted: ${(error as Error)?.message ?? error}`);
      throw new VendixHttpException(ErrorCodes.IMPORT_INFRA_UNAVAILABLE, UNAVAILABLE_TEXT);
    }
  }

  /** Whoever is still writing it would leave rows that no index names. */
  private async assertWhole(set: ImportArchiveSet): Promise<void> {
    const { archive_status } = await this.repo.run(set);
    const kept = set.source.archived_at !== null && set.source.archive_deleted_at === null;
    const writing = archive_status === 'pending' || archive_status === 'writing';
    // With an original that will be read again, it would be made again.
    const again = kept && [set, ...(await this.repo.siblings(set))].some(({ status }) => status !== 'complete');
    if (writing || again) throw new VendixHttpException(ErrorCodes.IMPORT_RUN_STATE_CONFLICT, NOT_WHOLE_TEXT, { reason: 'archive_not_complete' });
  }
}
