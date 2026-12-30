import { randomUUID } from 'node:crypto';
import type { Readable } from 'node:stream';
import { Injectable, Logger, Optional } from '@nestjs/common';
import { ErrorCodes, VendixHttpException } from '@common/errors';
import { PlatformAlertService } from '@common/platform-alerts/platform-alert.service';
import { S3Service, isS3NotFoundError } from '@common/services/s3.service';
import { importRunArchivePrefix, purgeImportArchiveKey } from '../../cleanup/import-archive-key';
import { purgeS3Versions } from '../../cleanup/import-s3-purge';
import { tellStoreFilesLeft } from '../../cleanup/import-store-purge';
import { importBackupMessage, isImportBackupName } from '../../common/import-scope';
import { IMPORT_LIMITS } from '../../contracts/import-decisions';
import { IMPORT_PERMISSIONS, IMPORTS_S3_PREFIX } from '../../contracts/imports-contract';
import { ImportExtractError } from '../../extract/tabular/tabular-limits';
import { IMPORT_UPLOAD_URL_TTL_SECONDS } from '../../ingest/import-ingest.service';
import { ImportRunAccessService } from '../../staging/import-run-access.service';
import type { ImportAttachmentsUploadDto, QueryImportAttachmentsDto } from '../dto/import-archive-attachments.dto';
import { ImportArchiveStoreLock } from '../erasure/import-archive-store-lock';
import { IMPORT_ARCHIVE_AUDIT_ACTIONS, ImportArchiveQueryService, type ImportArchiveSet } from '../import-archive-query.service';
import { ImportArchiveAttachmentsRepository, type AttachmentRow, type AttachmentsOwner } from './import-archive-attachments.repository';
import { attachmentFigure, attachmentNumberKeys, linkAttachment } from './import-attachment-names';
import { readAttachmentsZip, type AttachmentFile, type AttachmentsZip } from './import-attachments-zip';

const ZIP_MIME = 'application/zip';
const MAX_ZIP_BYTES = IMPORT_LIMITS.maxBytesByFormat.zip;
const MB = 1024 * 1024;
/** Files sent to S3 at once: each one is in memory while it goes. */
const PUTS = 4;
const DELETES = 200;

const ONLY_ZIP_TEXT = 'Sube los documentos en un solo archivo ZIP, con los PDF y las imágenes adentro.';
const TOO_LARGE_TEXT = `El ZIP pesa más de ${MAX_ZIP_BYTES / MB} MB. Repártelo en varios.`;
const NOT_UPLOADED_TEXT = 'El ZIP no terminó de subir. Súbelo de nuevo.';
const NOTHING_TEXT = 'El ZIP no trae ningún PDF ni imagen.';
const NOT_WHOLE_TEXT = 'Todavía estamos guardando estos datos. Cuando terminen puedes agregar sus documentos.';
const NO_READ_TEXT = 'Para agregar documentos también necesitas permiso para consultar los datos del sistema anterior.';
const CUT_TEXT = 'No pudimos guardar todos los documentos. Sube el mismo ZIP otra vez en un momento: los que ya quedaron no se repiten.';
const LOST_TEXT = 'No encontramos ese documento. Ya avisamos a soporte.';
const NOT_FOUND_TEXT = 'No encontramos ese documento.';

export interface ImportAttachmentView {
  id: number;
  file_name: string;
  /** `null`: «Documentos sin vincular». */
  document_number: string | null;
  mime: string;
  size_bytes: number;
  created_at: string;
}

export interface ImportAttachmentsSaved {
  saved: number;
  linked: number;
  unlinked: number;
  /** The same file was already there. */
  repeated: number;
  skipped: AttachmentsZip['skipped'];
}

/** Where the ZIP waits to be looked at: the rule of 4 days takes what nobody finished. */
export const importAttachmentsUploadPrefix = (owner: { organization_id: number; store_id: number }): string =>
  `${IMPORTS_S3_PREFIX}${owner.organization_id}/${owner.store_id}/archive-attachments/`;

/** Next to the rows of its import: whoever deletes that prefix deletes both. */
const attachmentKey = (set: ImportArchiveSet): string => `${importRunArchivePrefix(set.run)}attachments/${set.id}/${randomUUID()}`;

export const attachmentsOwner = (set: ImportArchiveSet): AttachmentsOwner => ({
  archive_id: set.id,
  store_id: set.run.store_id,
  organization_id: set.run.organization_id,
});

/**
 * PDFs and images of the previous system next to its data (§18.2, u6-14; D21).
 *
 * Como dueño de un negocio que se cambió a Vendix, quiero subir en un ZIP los
 * PDF de mis facturas viejas y encontrar cada uno en su venta, para mostrarle
 * la factura a un cliente sin volver a pagar el otro programa.
 *
 * The content is never opened nor run: only the first bytes are looked at, to
 * know that it is what it says, and it leaves only as a download.
 */
@Injectable()
export class ImportArchiveAttachmentsService {
  private readonly logger = new Logger(ImportArchiveAttachmentsService.name);

  constructor(
    private readonly repo: ImportArchiveAttachmentsRepository,
    private readonly archive: ImportArchiveQueryService,
    private readonly access: ImportRunAccessService,
    private readonly s3: S3Service,
    private readonly lock: ImportArchiveStoreLock,
    @Optional() private readonly alerts?: PlatformAlertService,
  ) {}

  // ─── Adding them ────────────────────────────────────────────────────────

  /** Where the browser sends the ZIP: straight to S3, as the big files of an import. */
  async upload(archiveId: string, dto: ImportAttachmentsUploadDto) {
    const set = await this.openToAdd(archiveId);
    if (isImportBackupName(dto.file_name)) throw refused(importBackupMessage(dto.file_name));
    if (!/\.zip$/i.test(dto.file_name.trim())) throw refused(ONLY_ZIP_TEXT);
    if (dto.size_bytes > MAX_ZIP_BYTES) throw new VendixHttpException(ErrorCodes.DOCUMENT_TOO_LARGE, TOO_LARGE_TEXT);
    const upload_id = randomUUID();
    const { url, headers } = await this.s3.getPresignedPutUrl(this.uploadKey(set.run, upload_id), {
      contentType: ZIP_MIME,
      contentLength: dto.size_bytes,
      expiresIn: IMPORT_UPLOAD_URL_TTL_SECONDS,
    });
    return { upload_id, upload_url: url, headers };
  }

  /**
   * Looks at the whole ZIP, and only then keeps its files. Repeated after a
   * cut it goes on where it was: a file that is already there is not kept twice.
   */
  async save(archiveId: string, uploadId: string): Promise<ImportAttachmentsSaved> {
    const { run } = await this.openToAdd(archiveId);
    const key = this.uploadKey(run, uploadId);
    try {
      return await this.lock.hold(run.store_id, () => this.keepAll(archiveId, key));
    } finally {
      // It is not needed any more, whatever happened, also when somebody else had the turn: nobody waits for the rule of S3.
      await purgeS3Versions(this.s3, key, { exactKey: true }).catch((error: unknown) => {
        this.logger.warn(`Uploaded ZIP ${key} not deleted (S3 expires it): ${(error as Error)?.message}`);
      });
    }
  }

  private async keepAll(archiveId: string, key: string): Promise<ImportAttachmentsSaved> {
    // Again: whoever had the turn before may have deleted it.
    const set = await this.openToAdd(archiveId);
    const { files, skipped } = await this.read(key);
    if (files.length === 0) throw refused(NOTHING_TEXT);
    const isSales = set.kind === 'historical_sales';
    const owner = attachmentsOwner(set);
    // What a deletion left half-way: the same file may be coming back.
    await this.purgeCondemned(owner);
    const known = await this.repo.numbers(owner, [...new Set(files.flatMap((file) => attachmentNumberKeys(file.file_name, isSales)))], isSales ? [...new Set(files.flatMap((file) => attachmentFigure(file.file_name)?.figure ?? []))] : []);
    const done: ImportAttachmentsSaved = { saved: 0, linked: 0, unlinked: 0, repeated: 0, skipped };
    // The same file in two folders is one.
    const left = [...new Map(files.map((file) => [`${file.sha256}/${file.file_name}`, file])).values()];
    done.repeated = files.length - left.length;
    const keeper = async (): Promise<void> => {
      for (let file = left.shift(); file; file = left.shift()) {
        const number = linkAttachment(file.file_name, known, isSales);
        if (await this.keep(set, file, number)) {
          done.saved += 1;
          if (number === null) done.unlinked += 1;
          else done.linked += 1;
        } else done.repeated += 1;
      }
    };
    const keepers = await Promise.allSettled(Array.from({ length: PUTS }, keeper));
    const failed = keepers.find((result): result is PromiseRejectedResult => result.status === 'rejected');
    if (failed) throw failed.reason;
    const { saved, linked, unlinked, repeated } = done;
    await this.archive.record(set, IMPORT_ARCHIVE_AUDIT_ACTIONS.attachments_added, { saved, linked, unlinked, repeated, skipped: skipped.length });
    return done;
  }

  private async read(key: string): Promise<AttachmentsZip> {
    try {
      const head = await this.s3.headObjectMeta(key);
      if (!head) throw new VendixHttpException(ErrorCodes.IMPORT_SOURCE_NOT_FOUND, NOT_UPLOADED_TEXT);
      if ((head.contentLength ?? 0) > MAX_ZIP_BYTES) throw new VendixHttpException(ErrorCodes.DOCUMENT_TOO_LARGE, TOO_LARGE_TEXT);
      return await readAttachmentsZip(await this.s3.downloadFile(key));
    } catch (error) {
      if (error instanceof VendixHttpException) throw error;
      if (error instanceof ImportExtractError) throw refused(error.message, error.reason);
      throw this.unavailable('read a ZIP of attachments', error, CUT_TEXT);
    }
  }

  /** `false`: that same file was already there. The row goes first, so nothing is left in S3 without one that names it. */
  private async keep(set: ImportArchiveSet, file: AttachmentFile, number: string | null): Promise<boolean> {
    const owner = attachmentsOwner(set);
    const { file_name, mime, size, sha256 } = file;
    const row = await this.repo.claim(owner, {
      file_name, mime, sha256, size_bytes: size, document_number: number, s3_key: attachmentKey(set), created_by: this.access.context().user_id ?? null,
    });
    if (row.stored) return false;
    try {
      await this.s3.putObjectEncrypted(row.s3_key, await file.read(), mime);
    } catch (error) {
      throw this.unavailable('keep an attachment', error, CUT_TEXT);
    }
    if (await this.repo.markStored(owner, row.id, number)) return true;
    // Its store was deleted, and its files with it, before this one arrived.
    try {
      await purgeImportArchiveKey(this.s3, set.run, row.s3_key);
    } catch (error) {
      tellStoreFilesLeft({ id: owner.store_id, organization_id: owner.organization_id }, row.s3_key, error, this.alerts);
    }
    throw new VendixHttpException(ErrorCodes.IMPORT_SOURCE_NOT_FOUND);
  }

  // ─── Looking at them ────────────────────────────────────────────────────

  async list(archiveId: string, query: QueryImportAttachmentsDto) {
    const set = await this.archive.open(archiveId);
    const owner = attachmentsOwner(set);
    const limit = query.limit ?? 50;
    const counts = await this.repo.counts(owner);
    const number = query.row === undefined ? null : await this.repo.numberOf(owner, query.row);
    // A row without a number has none: the ones without a link are not of anybody.
    if (query.row !== undefined && number === null) return { data: [], next_cursor: null, ...counts };
    const filter = number !== null ? { document_number: number } : query.unlinked ? { document_number: null } : {};
    const rows = await this.repo.page(owner, filter, query.cursor ?? 0, limit + 1);
    const shown = rows.slice(0, limit);
    return { data: shown.map(viewOf), next_cursor: rows.length > limit ? shown[shown.length - 1].id : null, ...counts };
  }

  async download(archiveId: string, attachmentId: string): Promise<{ file_name: string; body: Readable; size: number | null }> {
    const set = await this.archive.open(archiveId);
    const id = /^\d{1,9}$/.test(attachmentId) ? Number(attachmentId) : 0;
    const row = id > 0 ? await this.repo.find(attachmentsOwner(set), id) : null;
    if (!row) throw new VendixHttpException(ErrorCodes.IMPORT_SOURCE_NOT_FOUND, NOT_FOUND_TEXT);
    let file: { body: Readable; size: number | null };
    try {
      file = await this.s3.downloadStream(row.s3_key);
    } catch (error) {
      if (!isS3NotFoundError(error)) throw this.unavailable('read an attachment', error);
      this.archive.unreadable(set, error, true);
      throw new VendixHttpException(ErrorCodes.IMPORT_SOURCE_NOT_FOUND, LOST_TEXT);
    }
    await this.archive.record(set, IMPORT_ARCHIVE_AUDIT_ACTIONS.attachment_downloaded, { attachment_id: row.id });
    return { file_name: row.file_name, ...file };
  }

  // ─── Deleting them ──────────────────────────────────────────────────────

  /** Ends the deletion of the ones somebody asked for: the object with all its versions, then its row. */
  async purgeCondemned(owner: AttachmentsOwner): Promise<number> {
    let deleted = 0;
    for (;;) {
      const rows = await this.repo.condemned(owner, DELETES);
      if (rows.length === 0) return deleted;
      for (let i = 0; i < rows.length; i += PUTS) {
        await Promise.all(
          rows.slice(i, i + PUTS).map(async ({ s3_key }) => {
            const { complete } = await purgeImportArchiveKey(this.s3, owner, s3_key);
            if (!complete) throw new Error(`versions of ${s3_key} left`);
          }),
        );
      }
      await this.repo.forget(owner, rows.map((row) => row.id));
      deleted += rows.length;
    }
  }

  // ─── ────────────────────────────────────────────────────────────────────

  /** The guard lets in whoever has ANY of the permissions of a route: here they are two. */
  private async openToAdd(archiveId: string): Promise<ImportArchiveSet> {
    const { is_super_admin, permissions = [] } = this.access.context();
    if (!is_super_admin && !permissions.includes(IMPORT_PERMISSIONS.archive_read)) {
      throw new VendixHttpException(ErrorCodes.SYS_FORBIDDEN_001, NO_READ_TEXT, { missing_permissions: [{ permission: IMPORT_PERMISSIONS.archive_read }] });
    }
    const set = await this.archive.open(archiveId);
    // Without all of its numbers, half of the files would be left without their row.
    if (set.status !== 'complete') throw new VendixHttpException(ErrorCodes.IMPORT_RUN_STATE_CONFLICT, NOT_WHOLE_TEXT);
    return set;
  }

  private uploadKey(run: ImportArchiveSet['run'], uploadId: string): string {
    return `${importAttachmentsUploadPrefix(run)}${uploadId.toLowerCase()}.zip`;
  }

  private unavailable(what: string, error: unknown, text = 'No pudimos completar esta acción. Intenta de nuevo en un momento.'): VendixHttpException {
    this.logger.error(`Could not ${what}: ${(error as Error)?.message ?? error}`);
    return new VendixHttpException(ErrorCodes.IMPORT_INFRA_UNAVAILABLE, text);
  }
}

const viewOf = ({ id, file_name, document_number, mime, size_bytes, created_at }: AttachmentRow): ImportAttachmentView => ({
  id, file_name, document_number, mime, size_bytes, created_at: created_at.toISOString(),
});

const refused = (message: string, reason?: string): VendixHttpException =>
  new VendixHttpException(ErrorCodes.DOCUMENT_TYPE_NOT_ALLOWED, message, reason ? { reason } : undefined);
