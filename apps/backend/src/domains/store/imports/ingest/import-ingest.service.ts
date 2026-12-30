import { Injectable, Logger } from '@nestjs/common';
import { S3Service, isS3NotFoundError } from '../../../../common/services/s3.service';
import { RequestContextService } from '@common/context/request-context.service';
import { ErrorCodes, VendixHttpException } from '../../../../common/errors';
import { VexiAttachmentsService } from '../../vexi/vexi-attachments.service';
import { sha256Hex } from '../../bulk-uploads/bulk-file-fingerprint.util';
import { importStoreArchivePrefix } from '../cleanup/import-archive-key';
import { assertDeclaredFormat, assertFileFormat } from '../common/import-scope';
import { IMPORT_LIMITS } from '../contracts/import-decisions';
import type {
  ImportUploadUrlRequest,
  ImportUploadUrlResponse,
} from '../contracts/imports-contract';
import { importLargeOn, importMaxBytesFor, importWholeMaxBytes } from '../extract/tabular/tabular-limits';

/** §11.2 · Validity of a presigned PUT: 10 minutes. */
export const IMPORT_UPLOAD_URL_TTL_SECONDS = 600;

/** §11.2 · The `<sha256>` segment of a source key, checked before signing. */
export const IMPORT_SHA256_PATTERN = /^[a-f0-9]{64}$/;

/** The only encryption a source may be stored with (§11.2). */
export const IMPORT_SOURCE_ENCRYPTION = 'AES256' as const;

const PUBLIC_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** RFC 7231 media type without parameters (it becomes a signed header). */
const MIME_PATTERN = /^[a-z0-9][a-z0-9!#$&^_.+-]{0,62}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,62}$/i;
const ATTACHMENT_HANDLE = /^(?:att_)?(\d{1,15})$/;
const MB = 1024 * 1024;

const HASH_MISMATCH_MESSAGE =
  'El archivo subido no coincide con el anunciado (su huella sha256 es distinta). Súbelo de nuevo.';

/** The run an object belongs to. `public_id` is the one of part 1 for split siblings. */
export interface ImportIngestTarget {
  organization_id: number;
  store_id: number;
  public_id: string;
}

/** What `import_sources` keeps of a stored object (§4, `s3_*`, `sha256`, `size_bytes`). */
export interface ImportStoredObject {
  s3_key: string;
  sha256: string;
  size_bytes: number;
  /** `null` on an unversioned bucket. */
  s3_version_id: string | null;
  server_side_encryption: typeof IMPORT_SOURCE_ENCRYPTION;
}

export interface ImportPresignedUpload
  extends Omit<ImportUploadUrlResponse, 'source_id'> {
  s3_key: string;
}

export interface ImportVerifiedSource extends ImportStoredObject {
  content_type: string | null;
}

/** An original kept by a previous import (`import_sources`, §18.2). */
export interface ImportArchivedOriginal {
  source_id: number;
  archive_key: string;
  sha256: string;
  file_name: string;
  mime: string;
}

const ARCHIVED_LOST_MESSAGE = 'No encontramos el archivo original guardado. Súbelo de nuevo para importarlo.';
const ARCHIVED_UNREADABLE_MESSAGE = 'No pudimos leer el archivo original guardado. Intenta de nuevo en un momento.';

export interface ImportCopiedAttachment extends ImportStoredObject {
  mime: string;
  /** Raw name of the chat attachment: the caller sanitizes and masks it (§4). */
  original_name: string;
  /** `import_sources.origin_ref`. */
  origin_ref: string;
}

/** Every object of a run lives under this prefix (and is deleted with it, §11.3). */
export function importRunPrefix(target: ImportIngestTarget): string {
  assertTarget(target);
  return `imports/${target.organization_id}/${target.store_id}/${target.public_id}/`;
}

/** §11.2 · Up to 5 MB the file travels multipart to the backend; above, presigned PUT. */
export function importUploadMethod(sizeBytes: number): 'multipart' | 'presigned_put' {
  return sizeBytes > IMPORT_LIMITS.presignedUploadAboveBytes
    ? 'presigned_put'
    : 'multipart';
}

function assertTarget(target: ImportIngestTarget): void {
  const ok =
    Number.isSafeInteger(target?.organization_id) &&
    target.organization_id > 0 &&
    Number.isSafeInteger(target.store_id) &&
    target.store_id > 0 &&
    typeof target.public_id === 'string' &&
    PUBLIC_ID_PATTERN.test(target.public_id);
  // A target is built by the server from a run row: a bad one is a bug.
  if (!ok) throw new Error('Invalid import ingest target');
}

/**
 * Cap of the class the declared name/type points to. Only bounds the signed
 * `Content-Length`: the class read from the bytes is checked again when the
 * source is verified (`assertImportSourceSize`, u1-04).
 */
function declaredMaxBytes(fileName: string | undefined, mime: string): number {
  const ext = (fileName ?? '').toLowerCase().split('.').pop() ?? '';
  const type = mime.toLowerCase();
  if (type === 'application/pdf' || ext === 'pdf') return importMaxBytesFor('pdf_text');
  if (type.startsWith('image/') || ['jpg', 'jpeg', 'png', 'webp', 'gif', 'heic', 'heif'].includes(ext)) {
    return importMaxBytesFor('image');
  }
  if (['application/zip', 'application/x-zip-compressed'].includes(type) || ext === 'zip') {
    return importMaxBytesFor('zip');
  }
  if (type === 'application/json' || ext === 'json') return importMaxBytesFor('json');
  // Over the analysis cap it can only be kept to be looked up, or shared out by periods (u6-12).
  if (importLargeOn()) return Math.max(importMaxBytesFor('sheet'), importWholeMaxBytes(fileName ?? ''));
  return importMaxBytesFor('sheet');
}

function toMb(bytes: number): string {
  const mb = bytes / MB;
  return Number.isInteger(mb) ? String(mb) : mb.toFixed(1);
}

/**
 * Stage 0 of the importer (§3.1, §11.2): stores the sources of a run in S3
 * under `imports/<org>/<store>/<public_id>/<sha256>`, encrypted with AES256.
 *
 * - Files up to 5 MB arrive multipart and are written by `storeSmallSource`.
 * - Larger files go straight to S3 with `presignUpload` (PUT signed with
 *   `Content-Type`, `Content-Length` and AES256, valid 10 minutes); the worker
 *   then calls `verifyStoredSource`, which re-reads the metadata and recomputes
 *   the sha256 in streaming with `S3Service.hashObject`.
 * - A Vex chat attachment is copied into the run prefix with
 *   `copyVexAttachment`, resolved only through `VexiAttachmentsService`
 *   (store, user and record access rules). Nothing goes through `ai-scans/`.
 *
 * There is no presigned GET of an original (D5): the original is only read by
 * the server and deleted when the load ends (u2-06). Every method requires the
 * request/job context to belong to the run's store and organization, so a
 * caller can never sign or read under another tenant's prefix.
 */
@Injectable()
export class ImportIngestService {
  private readonly logger = new Logger(ImportIngestService.name);

  constructor(
    private readonly s3: S3Service,
    private readonly attachments: VexiAttachmentsService,
  ) {}

  /** `imports/<org>/<store>/<public_id>/<sha256>`; 422 for a malformed sha256. */
  sourceKey(target: ImportIngestTarget, sha256: string): string {
    if (typeof sha256 !== 'string' || !IMPORT_SHA256_PATTERN.test(sha256)) {
      throw new VendixHttpException(
        ErrorCodes.IMPORT_SOURCE_HASH_INVALID,
        'La huella sha256 del archivo no es válida: deben ser 64 caracteres hexadecimales en minúscula.',
      );
    }
    return `${importRunPrefix(target)}${sha256}`;
  }

  /** §11.2 · Presigned PUT for a file above 5 MB. Nothing is signed if a check fails. */
  async presignUpload(
    target: ImportIngestTarget,
    request: ImportUploadUrlRequest,
  ): Promise<ImportPresignedUpload> {
    this.assertTargetInContext(target);
    const key = this.sourceKey(target, request.sha256);
    const mime = this.assertMime(request.mime);
    // Only its name so far: the analysis checks the bytes again (§16.1).
    assertDeclaredFormat(request.file_name, mime);
    this.assertSize(request.size_bytes, declaredMaxBytes(request.file_name, mime));

    const expiresAt = new Date(Date.now() + IMPORT_UPLOAD_URL_TTL_SECONDS * 1000);
    const signed = await this.s3.getPresignedPutUrl(key, {
      contentType: mime,
      contentLength: request.size_bytes,
      expiresIn: IMPORT_UPLOAD_URL_TTL_SECONDS,
    });
    return {
      s3_key: key,
      upload_url: signed.url,
      headers: signed.headers,
      expires_at: expiresAt.toISOString(),
    };
  }

  /**
   * §11.2 · Multipart path (≤ 5 MB): hashes the bytes, checks them against
   * the declared sha256 (when the client sent one) and stores them encrypted.
   */
  async storeSmallSource(
    target: ImportIngestTarget,
    input: { buffer: Buffer; mime: string; file_name?: string; sha256?: string },
  ): Promise<ImportStoredObject> {
    this.assertTargetInContext(target);
    const mime = this.assertMime(input.mime);
    if (input.buffer.length > IMPORT_LIMITS.presignedUploadAboveBytes) {
      throw new VendixHttpException(
        ErrorCodes.DOCUMENT_TOO_LARGE,
        `Los archivos de más de ${toMb(IMPORT_LIMITS.presignedUploadAboveBytes)} MB se suben por enlace directo, no en el formulario.`,
      );
    }
    this.assertSize(input.buffer.length, IMPORT_LIMITS.presignedUploadAboveBytes);
    assertDeclaredFormat(input.file_name, mime);
    assertFileFormat(input.buffer, input.file_name, mime);

    const sha256 = sha256Hex(input.buffer);
    if (input.sha256 !== undefined) {
      this.sourceKey(target, input.sha256); // malformed → 422 before comparing
      if (input.sha256 !== sha256) {
        throw new VendixHttpException(ErrorCodes.IMPORT_SOURCE_HASH_INVALID, HASH_MISMATCH_MESSAGE);
      }
    }
    const key = this.sourceKey(target, sha256);
    const { versionId } = await this.s3.putObjectEncrypted(key, input.buffer, mime);
    return {
      s3_key: key,
      sha256,
      size_bytes: input.buffer.length,
      s3_version_id: versionId,
      server_side_encryption: IMPORT_SOURCE_ENCRYPTION,
    };
  }

  /**
   * §3.1 etapa 0 · Verification of a stored source (the worker, u1-04): the
   * key must be the canonical one of this run and sha256, the object must
   * exist encrypted with AES256 and have the announced size, and its sha256
   * recomputed in streaming by `S3Service.hashObject` (on the exact version
   * the HEAD saw) must match. A mismatch is a 422 the UI shows on the file.
   */
  async verifyStoredSource(
    target: ImportIngestTarget,
    input: { s3_key: string; sha256: string; size_bytes?: number },
  ): Promise<ImportVerifiedSource> {
    this.assertTargetInContext(target);
    const key = this.sourceKey(target, input.sha256);
    if (input.s3_key !== key) {
      // Another store's, another run's or another hash's key: never read it.
      throw new VendixHttpException(ErrorCodes.IMPORT_SOURCE_NOT_FOUND);
    }

    const meta = await this.s3.headObjectMeta(key);
    if (!meta) {
      throw new VendixHttpException(
        ErrorCodes.IMPORT_SOURCE_NOT_FOUND,
        'El archivo no terminó de subir. Intenta de nuevo.',
      );
    }
    if (meta.serverSideEncryption !== IMPORT_SOURCE_ENCRYPTION) {
      throw new VendixHttpException(
        ErrorCodes.IMPORT_SOURCE_HASH_INVALID,
        'El archivo no quedó guardado cifrado. Súbelo de nuevo.',
      );
    }
    if (input.size_bytes !== undefined && meta.contentLength !== input.size_bytes) {
      throw new VendixHttpException(
        ErrorCodes.IMPORT_SOURCE_HASH_INVALID,
        'El archivo subido no tiene el tamaño anunciado. Súbelo de nuevo.',
      );
    }

    const hashed = await this.s3.hashObject(key, meta.versionId ?? undefined);
    if (hashed.sha256 !== input.sha256) {
      this.logger.warn(`Import source ${key} failed its sha256 check`);
      throw new VendixHttpException(ErrorCodes.IMPORT_SOURCE_HASH_INVALID, HASH_MISMATCH_MESSAGE);
    }
    return {
      s3_key: key,
      sha256: hashed.sha256,
      size_bytes: hashed.size,
      s3_version_id: meta.versionId,
      server_side_encryption: IMPORT_SOURCE_ENCRYPTION,
      content_type: meta.contentType,
    };
  }

  /**
   * §3.1 · Copies a Vex chat attachment into the run prefix (server-side copy,
   * AES256). The attachment is resolved ONLY by `VexiAttachmentsService`
   * (store-scoped delegate + per-user/record access): one of another store,
   * of another person or missing answers 404 `IMPORT_ATTACHMENT_NOT_FOUND`.
   * The chat attachment itself is not touched (its fate is u2-06, SP22).
   */
  async copyVexAttachment(
    target: ImportIngestTarget,
    attachmentId: string,
    /** Throws to refuse the file by its bytes, before anything is copied. */
    accept?: (sha256: string) => Promise<void> | undefined,
  ): Promise<ImportCopiedAttachment> {
    this.assertTargetInContext(target);
    const match = ATTACHMENT_HANDLE.exec(String(attachmentId ?? '').trim());
    const id = match ? Number(match[1]) : NaN;
    const row =
      Number.isSafeInteger(id) && id > 0
        ? await this.attachments.findAttachmentForAgent(id)
        : null;
    if (!row) throw new VendixHttpException(ErrorCodes.IMPORT_ATTACHMENT_NOT_FOUND);

    assertDeclaredFormat(row.original_name, row.mime_type);
    // Prose saved as text only shows in its bytes.
    if (row.mime_type.toLowerCase().startsWith('text/')) {
      assertFileFormat(await this.s3.downloadFile(row.s3_key), row.original_name, row.mime_type);
    }

    const { sha256, size } = await this.s3.hashObject(row.s3_key);
    await accept?.(sha256);
    const key = this.sourceKey(target, sha256);
    const { versionId } = await this.s3.copyObjectEncrypted(row.s3_key, key);
    return {
      s3_key: key,
      sha256,
      size_bytes: size,
      s3_version_id: versionId,
      server_side_encryption: IMPORT_SOURCE_ENCRYPTION,
      mime: row.mime_type,
      original_name: row.original_name,
      origin_ref: `vex_attachment:${row.id}`,
    };
  }

  /**
   * §18.2 · Copies a kept original (`imports-archive/`) into the prefix of a new
   * run («Importar ahora», u6-16): nobody uploads it again. Only a copy of the
   * same store, and only while its bytes are the ones that were kept. The kept
   * original is not touched.
   */
  async copyArchivedOriginal(
    target: ImportIngestTarget,
    original: ImportArchivedOriginal,
    accept?: (sha256: string) => Promise<void> | undefined,
  ): Promise<ImportCopiedAttachment> {
    this.assertTargetInContext(target);
    if (!original.archive_key.startsWith(importStoreArchivePrefix(target.organization_id, target.store_id))) {
      throw new VendixHttpException(ErrorCodes.IMPORT_SOURCE_NOT_FOUND);
    }
    assertDeclaredFormat(original.file_name, original.mime);
    const { sha256, size } = await this.archived(original, () => this.s3.hashObject(original.archive_key));
    if (sha256 !== original.sha256.toLowerCase()) {
      this.logger.error(`Kept original ${original.archive_key} does not match its sha256`);
      throw new VendixHttpException(ErrorCodes.IMPORT_INFRA_UNAVAILABLE, ARCHIVED_UNREADABLE_MESSAGE);
    }
    await accept?.(sha256);
    const key = this.sourceKey(target, sha256);
    const { versionId } = await this.archived(original, () => this.s3.copyObjectEncrypted(original.archive_key, key));
    return {
      s3_key: key,
      sha256,
      size_bytes: size,
      s3_version_id: versionId,
      server_side_encryption: IMPORT_SOURCE_ENCRYPTION,
      mime: original.mime,
      original_name: original.file_name,
      origin_ref: `archive_source:${original.source_id}`,
    };
  }

  // ── Internals ─────────────────────────────────────────────────────────────

  /** A kept original that is gone is not the same as one that cannot be read now. */
  private async archived<T>(original: ImportArchivedOriginal, read: () => Promise<T>): Promise<T> {
    try {
      return await read();
    } catch (error) {
      this.logger.error(`Kept original ${original.archive_key} not copied: ${(error as Error)?.message}`);
      throw isS3NotFoundError(error)
        ? new VendixHttpException(ErrorCodes.IMPORT_SOURCE_NOT_FOUND, ARCHIVED_LOST_MESSAGE)
        : new VendixHttpException(ErrorCodes.IMPORT_INFRA_UNAVAILABLE, ARCHIVED_UNREADABLE_MESSAGE);
    }
  }

  /**
   * The request (or job) context must be of the run's store and organization.
   * Fails closed: no context means no access. Answers like a missing run.
   */
  private assertTargetInContext(target: ImportIngestTarget): void {
    assertTarget(target);
    const context = RequestContextService.getContext();
    if (
      !context?.store_id ||
      context.store_id !== target.store_id ||
      context.organization_id !== target.organization_id
    ) {
      throw new VendixHttpException(ErrorCodes.IMPORT_RUN_NOT_FOUND);
    }
  }

  private assertMime(mime: string): string {
    if (typeof mime !== 'string' || mime.length > 127 || !MIME_PATTERN.test(mime)) {
      throw new VendixHttpException(
        ErrorCodes.SYS_VALIDATION_001,
        'El tipo del archivo no es válido.',
      );
    }
    return mime;
  }

  private assertSize(sizeBytes: number, maxBytes: number): void {
    if (!Number.isSafeInteger(sizeBytes) || sizeBytes <= 0) {
      throw new VendixHttpException(
        ErrorCodes.SYS_VALIDATION_001,
        'El archivo está vacío o su tamaño no es válido.',
      );
    }
    if (sizeBytes > maxBytes) {
      throw new VendixHttpException(
        ErrorCodes.DOCUMENT_TOO_LARGE,
        `El archivo pesa ${toMb(sizeBytes)} MB y el máximo para este tipo es ${toMb(maxBytes)} MB. Divídelo en archivos más pequeños.`,
      );
    }
  }
}
