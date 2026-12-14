import { Injectable, Logger, Optional } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { StorePrismaService } from '../../../prisma/services/store-prisma.service';
import { S3Service } from '../../../common/services/s3.service';
import { RequestContextService } from '@common/context/request-context.service';
import { VendixHttpException, ErrorCodes } from '../../../common/errors';
import { S3PathHelper } from '../../../common/helpers/s3-path.helper';
import { isSafeS3Key } from '../../../common/helpers/s3-url.helper';
import { bytesMatchMime } from '../documents/file-signature';
import {
  IMPORT_LOAD_FAILURE_CODE,
  IMPORT_SOURCE_LOAD_EXIT_STATUSES,
  IMPORT_VEX_ATTACHMENT_ORIGIN_PREFIX,
  importChatAttachmentKeysValue,
} from '../imports/cleanup/import-cleanup.constants';
import { updateImportSourcesKeepingClock } from '../imports/cleanup/import-source-clock';
import {
  ATTACHABLE_ENTITY_TYPES,
  RECORD_READ_PERMISSION,
  XLSX_MIME,
} from '../documents/documents.constants';
import {
  AI_ATTACHMENT_LABEL,
  AI_ATTACHMENT_MAX_BYTES,
  resolveAttachmentType,
} from './ai-attachments';
import type { AttachmentContent } from './attachment-content.types';
import {
  AttachmentUnreadableError,
  extractAttachmentContent,
  spreadsheetLimitProblem,
} from './attachment-text-extractor';

const HANDLE_PREFIX = 'att_';

/** Listing pages (1000 versions each) read per key when purging an attachment. */
const ATTACHMENT_PURGE_MAX_PAGES = 5;

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Tenant whose S3 keys `purgeImportedAttachmentObjects` may delete. */
export interface ImportedAttachmentTenant {
  storeId: number;
  organizationId: number;
}

/** Who and which import the chat attachment of `deleteImportedAttachment` belongs to. */
export interface DeleteImportedAttachmentInput {
  storeId: number;
  organizationId: number;
  /** `ai_attachments.id` (the number of `att_<id>` / `vex_attachment:<id>`). */
  attachmentId: number;
  /** `import_runs.public_id` of the import that left `applying`. */
  runPublicId: string;
  /** Reference time of the keys' retry backoff (the caller's clock); now by default. */
  now?: Date;
}

/** Outcome of `deleteImportedAttachment` (SP22). */
export interface ImportedAttachmentDeletion {
  /**
   * `not_eligible`: the run has not left `applying` (yet), e.g. a `partial`
   * resumed to `queued` meanwhile — nothing is decided, the caller retries.
   * `not_found`: no such run, source or attachment for this tenant.
   */
  outcome: 'deleted' | 'kept_linked' | 'not_found' | 'not_eligible';
  /** Record the attachment is saved into (`kept_linked`); `stored_file` = only a document. */
  linked_entity_type: string | null;
  linked_entity_id: number | null;
  /** `deleted` whose S3 objects could not go yet: the import sweep retries them. */
  objects_pending: boolean;
}

/**
 * `organizations/<slug>-<org>/stores/<slug>-<store>/ai-attachments/`: the only
 * layout `upload` writes (`S3PathHelper.buildStorePath`). `null` = invalid tenant.
 */
function attachmentTenantKeyPattern(tenant: ImportedAttachmentTenant): RegExp | null {
  const ok = (n: unknown) => Number.isSafeInteger(n) && (n as number) > 0;
  if (!ok(tenant?.storeId) || !ok(tenant?.organizationId)) return null;
  return new RegExp(
    `^organizations/[^/]+-${tenant.organizationId}/stores/[^/]+-${tenant.storeId}/ai-attachments/`,
  );
}

const notFoundDeletion = (
  outcome: 'not_found' | 'not_eligible' = 'not_found',
): ImportedAttachmentDeletion => ({
  outcome,
  linked_entity_type: null,
  linked_entity_id: null,
  objects_pending: false,
});

/** Matches no row: the filter of a caller without a user in context. */
const NO_ROW = { id: -1 } as const;

/**
 * Who may read a chat attachment by its handle (B2). A handle is a sequential
 * id the model or the client hands over, so it is never trusted on its own:
 * the row must belong to the caller (`user_id`), or already be saved into a
 * record whose read permission the caller holds (`RECORD_READ_PERMISSION`,
 * the same one its own `GET :id` asks). Store isolation stays with
 * `StorePrismaService`; this adds the per-user boundary inside the store.
 */
export function attachmentAccessWhere(): Record<string, unknown> {
  const context = RequestContextService.getContext();
  const userId = context?.user_id;
  if (!userId) return NO_ROW;
  const granted = context?.permissions?.length
    ? context.permissions
    : (context?.roles ?? []);
  const readableRecords = ATTACHABLE_ENTITY_TYPES.filter((type) =>
    granted.includes(RECORD_READ_PERMISSION[type]),
  );
  if (!readableRecords.length) return { user_id: userId };
  return {
    OR: [
      { user_id: userId },
      { linked_entity_type: { in: [...readableRecords] } },
    ],
  };
}

/** Mutations by handle only touch the caller's own rows. */
function ownerWhere(): Record<string, unknown> {
  const userId = RequestContextService.getContext()?.user_id;
  return userId ? { user_id: userId } : NO_ROW;
}

export interface StoredAttachment {
  attachment_id: string;
  original_name: string;
  mime_type: string;
  size_bytes: number;
}

export interface AttachmentPayload {
  buffer: Buffer;
  mime_type: string;
  original_name: string;
  record: { id: number; s3_key: string };
}

/** What the document tools (T44) need to save a chat attachment into a record. */
export interface AgentAttachmentRow {
  id: number;
  s3_key: string;
  mime_type: string;
  size_bytes: number;
  original_name: string;
  /** Set once the attachment was promoted to the document module. */
  stored_file_id: number | null;
}

export interface MarkSavedToRecordInput {
  attachmentId: number;
  entityType: string;
  entityId: number;
  storedFileId: number;
}

/**
 * The document channel between the person and Vexi's vision tools.
 *
 * Two things make this more than an upload helper:
 *
 *  1. **The model never holds the bytes.** It receives an opaque handle
 *     (`att_41`) and passes it to a tool; the tool resolves the handle here and
 *     runs the document through the specialised vision application. Nothing
 *     binary ever enters the orchestrating conversation, which is what keeps the
 *     context window and the cost bounded no matter how many pages are scanned.
 *  2. **The attachment ends up owned by the record it created.** `linkTo()` is
 *     called after a write applies, so the question "which invoice produced this
 *     purchase order" has an answer. Without it the file would be an orphan in a
 *     bucket and the agent would be unauditable.
 *
 * Reads go through `StorePrismaService`, so a handle from another tenant simply
 * does not resolve — the isolation is the scoped delegate, not a check written
 * here that a later refactor could drop.
 */
@Injectable()
export class VexiAttachmentsService {
  private readonly logger = new Logger(VexiAttachmentsService.name);

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly s3: S3Service,
    // Plain class without dependencies; the fallback keeps this service
    // constructible by hand without registering a provider in AIEngineModule.
    @Optional() paths?: S3PathHelper,
  ) {
    this.paths = paths ?? new S3PathHelper();
  }

  private readonly paths: S3PathHelper;

  /**
   * Validates, uploads and registers a document.
   *
   * Validation happens here rather than in the controller so the realtime and
   * queue paths cannot skip it by calling the service directly.
   */
  async store(
    file: Express.Multer.File,
    conversationId?: number,
  ): Promise<StoredAttachment> {
    if (!file?.buffer?.length) {
      throw new VendixHttpException(ErrorCodes.INV_SCAN_NO_FILE);
    }

    const type = resolveAttachmentType(file.mimetype, file.originalname);
    if (!type) {
      throw new VendixHttpException(
        ErrorCodes.INV_SCAN_INVALID_FILE,
        `El tipo de archivo "${file.mimetype || file.originalname}" no se puede leer. Acepto: ${AI_ATTACHMENT_LABEL}.`,
      );
    }

    const size = file.size ?? file.buffer.length;
    if (size > AI_ATTACHMENT_MAX_BYTES) {
      throw new VendixHttpException(
        ErrorCodes.INV_SCAN_INVALID_FILE,
        `El archivo pesa ${Math.round(size / 1024 / 1024)} MB y el máximo son ${AI_ATTACHMENT_MAX_BYTES / 1024 / 1024} MB. Acepto: ${AI_ATTACHMENT_LABEL}.`,
      );
    }

    if (!bytesMatchMime(file.buffer, type.mime)) {
      throw new VendixHttpException(
        ErrorCodes.INV_SCAN_INVALID_FILE,
        `El contenido de "${this.safeName(file.originalname)}" no coincide con su extensión. Acepto: ${AI_ATTACHMENT_LABEL}.`,
      );
    }

    // B3: a workbook that would expand past the ceilings is refused here,
    // from its ZIP directory alone, before it is stored or parsed.
    if (type.mime === XLSX_MIME) {
      const problem = spreadsheetLimitProblem(file.buffer);
      if (problem) {
        throw new VendixHttpException(ErrorCodes.INV_SCAN_INVALID_FILE, problem);
      }
    }

    // B4: the content is extracted before anything is stored, in a bounded
    // worker; a file that cannot be read in time is refused with a message
    // instead of hanging the request (or the API for every store).
    const originalName = this.safeName(file.originalname);
    const content = await this.extractForUpload(
      file.buffer,
      type.mime,
      originalName,
    );

    const context = RequestContextService.getContext();
    const storeId = context?.store_id;
    const organizationId = context?.organization_id;
    const userId = context?.user_id;

    if (!storeId || !organizationId || !userId) {
      throw new VendixHttpException(
        ErrorCodes.AI_AGENT_004,
        'No hay contexto de tienda para guardar el documento.',
      );
    }

    const [store, organization] = await Promise.all([
      this.prisma.stores.findFirst({
        where: { id: storeId, organization_id: organizationId },
        select: { id: true, slug: true },
      }),
      this.prisma.organizations.findFirst({
        where: { id: organizationId },
        select: { id: true, slug: true },
      }),
    ]);
    if (!store || !organization) {
      throw new VendixHttpException(
        ErrorCodes.AI_AGENT_004,
        'No hay contexto de tienda para guardar el documento.',
      );
    }

    const basePath = `${this.paths.buildStorePath(organization, store)}/ai-attachments`;
    const id = randomUUID();
    const key = `${basePath}/${id}.${type.extensions[0]}`;

    await this.s3.uploadFile(file.buffer, key, type.mime);

    const derivedKey = await this.storeDerived(
      `${basePath}/derived/${id}.json`,
      content,
      originalName,
    );

    const row = await this.prisma.ai_attachments.create({
      data: {
        store_id: storeId,
        organization_id: organizationId,
        user_id: userId,
        conversation_id: conversationId ?? null,
        s3_key: key,
        mime_type: type.mime,
        size_bytes: size,
        original_name: originalName,
        derived_text_key: derivedKey,
      },
      select: {
        id: true,
        original_name: true,
        mime_type: true,
        size_bytes: true,
      },
    });

    this.logger.log(
      `Stored Vexi attachment ${HANDLE_PREFIX}${row.id} (${row.mime_type}, ${row.size_bytes} bytes) for store ${storeId}`,
    );

    return {
      attachment_id: `${HANDLE_PREFIX}${row.id}`,
      original_name: row.original_name,
      mime_type: row.mime_type,
      size_bytes: row.size_bytes,
    };
  }

  /**
   * Extracted content of a document (table / text / image marker), for the
   * `read_attachment` tool. Uses the derived JSON when present; legacy rows
   * (uploaded before T41) are extracted on the fly and nothing is written.
   */
  async readContent(handle: string): Promise<AttachmentContent> {
    const record = await this.requireRecord(handle);
    if (record.derived_text_key) {
      try {
        const raw = await this.s3.downloadFile(record.derived_text_key);
        return JSON.parse(raw.toString('utf8')) as AttachmentContent;
      } catch (error) {
        this.logger.warn(
          `Derived content of ${handle} unreadable, extracting from the original: ${(error as Error)?.message}`,
        );
      }
    }
    const buffer = await this.s3.downloadFile(record.s3_key);
    try {
      return await extractAttachmentContent(
        buffer,
        record.mime_type,
        record.original_name,
      );
    } catch (error) {
      if (error instanceof AttachmentUnreadableError) {
        throw new VendixHttpException(
          ErrorCodes.INV_SCAN_INVALID_FILE,
          error.message,
        );
      }
      throw error;
    }
  }

  /** The bytes behind a handle, for a vision tool or a multipart forward. */
  async read(handle: string): Promise<AttachmentPayload> {
    const record = await this.requireRecord(handle);
    const buffer = await this.s3.downloadFile(record.s3_key);

    return {
      buffer,
      mime_type: record.mime_type,
      original_name: record.original_name,
      record: { id: record.id, s3_key: record.s3_key },
    };
  }

  /**
   * The document as a `data:` URI, the shape every vision application in this
   * codebase already expects (`invoice-scanner.service.ts:70`).
   */
  async dataUri(handle: string): Promise<{
    dataUri: string;
    mimeType: string;
    originalName: string;
    id: number;
  }> {
    const payload = await this.read(handle);

    return {
      dataUri: `data:${payload.mime_type};base64,${payload.buffer.toString('base64')}`,
      mimeType: payload.mime_type,
      originalName: payload.original_name,
      id: payload.record.id,
    };
  }

  /**
   * Records which business record the document ended up justifying.
   *
   * Never throws: the write it describes already applied, so failing here would
   * turn a successful operation into an error the user cannot act on. A missing
   * link is a gap in the audit trail, logged as such.
   */
  async linkTo(
    handle: string,
    entityType: string,
    entityId: number | null,
  ): Promise<void> {
    const id = this.parseHandle(handle);
    if (!id) return;

    try {
      await this.prisma.ai_attachments.updateMany({
        where: { id, ...ownerWhere() },
        data: {
          linked_entity_type: entityType,
          linked_entity_id: entityId,
          linked_at: new Date(),
        },
      });
    } catch (error: any) {
      this.logger.warn(
        `Could not link attachment ${handle} to ${entityType}:${entityId} — ${error?.message}`,
      );
    }
  }

  /** Stamps which vision application consumed the document, for cost forensics. */
  async markConsumed(handle: string, appKey: string): Promise<void> {
    const id = this.parseHandle(handle);
    if (!id) return;

    try {
      await this.prisma.ai_attachments.updateMany({
        where: { id, ...ownerWhere() },
        data: { consumed_by_app_key: appKey },
      });
    } catch {
      // Telemetry only — never fail a scan over it.
    }
  }

  /**
   * The stored key, for a domain whose document contract is a text field.
   *
   * Most modules take their document as `multipart/form-data`, but a few persist a
   * key in a column instead — an expense keeps its receipt in `receipt_url`, and
   * `expense-scanner-modal.component.ts:913` fills it with the S3 key, not a signed
   * URL. Vexi has to write the same value those modules write, or the receipt shows
   * up on the record as a link that expires in fifteen minutes.
   *
   * Reads only the row, without pulling the object down from S3 — `read()` would
   * download megabytes to hand back a string.
   */
  async storageKey(
    handle: string,
  ): Promise<{ s3_key: string; original_name: string }> {
    const record = await this.requireRecord(handle);
    return { s3_key: record.s3_key, original_name: record.original_name };
  }

  /** Short-lived link so the panel can show the document back to the user. */
  async signedUrl(handle: string, expiresIn = 900): Promise<string> {
    const record = await this.requireRecord(handle);
    return this.s3.getPresignedUrl(record.s3_key, expiresIn);
  }

  /**
   * Metadata for the handles a turn declared, to render into the prompt.
   *
   * Silently drops handles that do not resolve instead of failing the turn: the
   * client controls this list, and a stale id must not cost the user their
   * message.
   */
  async describeMany(handles: string[]): Promise<
    Array<{
      attachment_id: string;
      original_name: string;
      mime_type: string;
      size_bytes: number;
      linked_entity_type: string | null;
    }>
  > {
    const ids = handles
      .map((handle) => this.parseHandle(handle))
      .filter((id): id is number => id !== null);

    if (!ids.length) return [];

    const rows = await this.prisma.ai_attachments.findMany({
      where: { AND: [{ id: { in: ids } }, attachmentAccessWhere()] },
      select: {
        id: true,
        original_name: true,
        mime_type: true,
        size_bytes: true,
        linked_entity_type: true,
      },
      orderBy: { id: 'asc' },
    });

    return rows.map((row) => ({
      attachment_id: `${HANDLE_PREFIX}${row.id}`,
      original_name: row.original_name,
      mime_type: row.mime_type,
      size_bytes: row.size_bytes,
      linked_entity_type: row.linked_entity_type,
    }));
  }

  /**
   * Adjuntos recientes para `list_attachments` (conversación y/o usuario
   * opcionales, 10 últimos). Mudada desde la tool en el paso 15: la tool ya
   * inyectaba este servicio, así que el cableado no cambia. Lectura pura,
   * scopeada por tienda.
   */
  async listRecentAttachments(params: {
    conversationId?: number | null;
    userId?: number | null;
    take?: number;
  }): Promise<any[]> {
    return this.prisma.ai_attachments.findMany({
      where: {
        ...(params.conversationId
          ? { conversation_id: params.conversationId }
          : {}),
        ...(params.userId ? { user_id: params.userId } : {}),
      },
      select: {
        id: true,
        original_name: true,
        mime_type: true,
        created_at: true,
        linked_entity_type: true,
        linked_entity_id: true,
      },
      orderBy: { id: 'desc' },
      take: params.take ?? 10,
    });
  }

  /**
   * The attachment row behind `att_<id>` for the document tools (T44), or null
   * when the caller cannot read it (`attachmentAccessWhere`): another store's
   * id, or another person's attachment that is not in a record they can read,
   * simply does not resolve.
   */
  async findAttachmentForAgent(id: number): Promise<AgentAttachmentRow | null> {
    const row = await this.prisma.ai_attachments.findFirst({
      where: { AND: [{ id }, attachmentAccessWhere()] },
      select: {
        id: true,
        s3_key: true,
        mime_type: true,
        size_bytes: true,
        original_name: true,
        stored_file_id: true,
      },
    });
    return (row ?? null) as AgentAttachmentRow | null;
  }

  /**
   * Stamps, inside the caller's transaction, the record a chat attachment was
   * saved into and its promoted stored file. The conversation purge keeps rows
   * with these columns set, so the stamp commits or rolls back with the rest.
   */
  async markSavedToRecordForAgent(
    tx: any,
    input: MarkSavedToRecordInput,
  ): Promise<void> {
    await tx.ai_attachments.updateMany({
      where: { id: input.attachmentId },
      data: {
        linked_entity_type: input.entityType,
        linked_entity_id: input.entityId,
        linked_at: new Date(),
        stored_file_id: input.storedFileId,
      },
    });
  }

  /**
   * Signed link of an attachment the caller can read, or `null` when it does
   * not exist anymore (deleted after an import, SP22), belongs to another
   * store or person, or vanished between the lookup and the signature. The
   * chip of the chat (`GET vex/attachments/:handle/url`) turns `null` into a
   * controlled 404 instead of a 500.
   */
  async availableSignedUrl(
    handle: string,
    expiresIn = 300,
  ): Promise<{ url: string; mime_type: string; original_name: string } | null> {
    const [meta] = await this.describeMany([handle]);
    if (!meta) return null;
    try {
      const url = await this.signedUrl(handle, expiresIn);
      return { url, mime_type: meta.mime_type, original_name: meta.original_name };
    } catch (error) {
      if (
        error instanceof VendixHttpException &&
        error.errorCode === ErrorCodes.AI_AGENT_003.code
      ) {
        return null;
      }
      throw error;
    }
  }

  /**
   * D5 / SP22 (importer u2-06): deletes the chat attachment an import was
   * started from, once that import LEFT `applying`, unless it already is the
   * support of a business record.
   *
   * Runs from the importer's post-move job or its hourly sweep, in the worker
   * that also serves `ai-scan` (which leaves a stale static context), so it
   * never reads the request context: the unscoped client with explicit
   * `store_id` / `organization_id` predicates on every statement.
   *
   * - One transaction: reads the row's keys and `deleteMany` it only while
   *   `linked_entity_type`, `linked_entity_id` and `stored_file_id` are all
   *   NULL (the predicate of the conversation purge). One row deleted →
   *   its keys go to `import_sources.chat_attachment_s3_keys` (with
   *   `chat_attachment_kept = 'deleted'`) in the same commit, so S3 being
   *   down never loses them. Zero rows and the row exists → `kept_linked`
   *   (it was saved into a record, maybe a moment ago): nothing is touched.
   * - After the commit: every version of the original and of
   *   `derived_text_key` is deleted and the saved keys are cleared. If S3
   *   fails the keys stay and the importer's sweep retries them
   *   (`purgeImportedAttachmentObjects`).
   *
   * Residual risk (§11.3): `linkTo` is an `updateMany` outside any
   * transaction that never throws; one arriving after this delete updates 0
   * rows and the record stays without its support.
   */
  async deleteImportedAttachment(
    input: DeleteImportedAttachmentInput,
  ): Promise<ImportedAttachmentDeletion> {
    const { storeId, organizationId, attachmentId, runPublicId } = input;
    const now = input.now ?? new Date();
    const valid = (n: unknown) => Number.isSafeInteger(n) && (n as number) > 0;
    if (
      !valid(storeId) ||
      !valid(organizationId) ||
      !valid(attachmentId) ||
      !UUID_PATTERN.test(String(runPublicId ?? ''))
    ) {
      return notFoundDeletion();
    }
    const tenant = { store_id: storeId, organization_id: organizationId };
    const originRef = `${IMPORT_VEX_ATTACHMENT_ORIGIN_PREFIX}${attachmentId}`;
    const db = this.prisma.withoutScope();

    const decided = await db.$transaction(async (tx: Prisma.TransactionClient) => {
      const run = await tx.import_runs.findFirst({
        where: { ...tenant, public_id: runPublicId.toLowerCase() },
        select: { id: true, status: true, failure_code: true },
      });
      if (!run) return { deletion: notFoundDeletion() };
      // Only once the import LEFT `applying` (SP22): a run still loading, a
      // draft that ended (cancelled, expired) or a failed analysis keeps the
      // chat attachment, whoever calls.
      const leftApplying =
        (IMPORT_SOURCE_LOAD_EXIT_STATUSES as readonly string[]).includes(run.status) ||
        (run.status === 'failed' && run.failure_code === IMPORT_LOAD_FAILURE_CODE);
      if (!leftApplying) return { deletion: notFoundDeletion('not_eligible') };
      // Only for an import that really came from this attachment: without
      // its source row the keys would have nowhere to wait for a retry.
      const source = await tx.import_sources.findFirst({
        where: { ...tenant, run_id: run.id, origin_ref: originRef },
        select: { id: true },
      });
      if (!source) return { deletion: notFoundDeletion() };
      const linkSelect = {
        s3_key: true,
        derived_text_key: true,
        linked_entity_type: true,
        linked_entity_id: true,
        stored_file_id: true,
      };
      const row = await tx.ai_attachments.findFirst({
        where: { ...tenant, id: attachmentId },
        select: linkSelect,
      });
      if (!row) return { deletion: notFoundDeletion() };

      const removed = await tx.ai_attachments.deleteMany({
        where: {
          ...tenant,
          id: attachmentId,
          linked_entity_type: null,
          linked_entity_id: null,
          stored_file_id: null,
        },
      });
      if (removed.count === 0) {
        // Linked meanwhile (or before): read the link as it is now.
        const current = await tx.ai_attachments.findFirst({
          where: { ...tenant, id: attachmentId },
          select: linkSelect,
        });
        if (!current) return { deletion: notFoundDeletion() };
        return {
          deletion: {
            outcome: 'kept_linked',
            linked_entity_type:
              current.linked_entity_type ??
              (current.stored_file_id != null ? 'stored_file' : null),
            linked_entity_id: current.linked_entity_id ?? null,
            objects_pending: false,
          } satisfies ImportedAttachmentDeletion,
        };
      }

      const keys = [
        ...new Set(
          [row.s3_key, row.derived_text_key].filter(
            (k): k is string => typeof k === 'string' && k.length > 0,
          ),
        ),
      ];
      // `updated_at` of the source is the original's clock (backoff,
      // grace): never moved here. The keys carry their own reference time,
      // so the sweep does not retry them while this call still purges them.
      await updateImportSourcesKeepingClock(
        tx,
        { ...tenant, run_id: run.id, origin_ref: originRef },
        {
          chat_attachment_kept: 'deleted',
          chat_attachment_s3_keys: importChatAttachmentKeysValue(keys, 0, now),
        },
      );
      return { deletion: null, keys, runId: run.id };
    });

    if (decided.deletion) return decided.deletion;

    let objectsPending = false;
    try {
      const purge = await this.purgeImportedAttachmentObjects(
        { storeId, organizationId },
        decided.keys ?? [],
      );
      if (purge.complete) {
        await updateImportSourcesKeepingClock(
          db,
          { ...tenant, run_id: decided.runId, origin_ref: originRef },
          { chat_attachment_s3_keys: Prisma.DbNull },
        );
      } else {
        objectsPending = true;
      }
    } catch (error) {
      objectsPending = true;
      this.logger.warn(
        `Imported attachment ${HANDLE_PREFIX}${attachmentId} deleted; its S3 objects are retried by the import sweep: ${(error as Error)?.message}`,
      );
    }
    if (objectsPending) {
      // The first failed purge counts as attempt 1 of the keys' own counter
      // (the sweep's backoff and alert read it, never `delete_attempts`),
      // with its own time; the source's `updated_at` does not move.
      await updateImportSourcesKeepingClock(
        db,
        { ...tenant, run_id: decided.runId, origin_ref: originRef },
        {
          chat_attachment_s3_keys: importChatAttachmentKeysValue(
            decided.keys ?? [],
            1,
            now,
          ),
        },
      )
        .catch((error: unknown) =>
          this.logger.warn(
            `Retry counter of imported attachment ${HANDLE_PREFIX}${attachmentId} not saved (the sweep retries anyway): ${(error as Error)?.message}`,
          ),
        );
    }
    return {
      outcome: 'deleted',
      linked_entity_type: null,
      linked_entity_id: null,
      objects_pending: objectsPending,
    };
  }

  /**
   * Deletes every version (and delete marker) of each key: the original and
   * the derived text of a deleted chat attachment. Throws on the first S3
   * error so the caller keeps the keys for a retry; a key already gone is a
   * no-op. Only keys of the tenant's own `ai-attachments/` are sent (unsafe
   * or foreign keys are skipped, never deleted, and returned in `skipped`).
   * `complete = false` when a key had more versions than one call lists or
   * was skipped: the caller keeps the keys (a skipped one is never counted
   * as purged, so it ends in the sweep's alert instead of an orphan object).
   */
  async purgeImportedAttachmentObjects(
    tenant: ImportedAttachmentTenant,
    keys: readonly string[],
  ): Promise<{ complete: boolean; skipped: string[] }> {
    const own = attachmentTenantKeyPattern(tenant);
    let complete = true;
    const skipped: string[] = [];
    for (const key of keys) {
      if (!own || !isSafeS3Key(key) || !own.test(key)) {
        this.logger.warn(`Imported attachment object skipped, key outside the store's attachments`);
        skipped.push(key);
        complete = false;
        continue;
      }
      let listedAll = false;
      let keyMarker: string | undefined;
      let versionIdMarker: string | undefined;
      for (let page = 0; page < ATTACHMENT_PURGE_MAX_PAGES; page++) {
        const listed = await this.s3.listObjectVersions(key, {
          keyMarker,
          versionIdMarker,
        });
        for (const v of listed.versions) {
          // The listing is by prefix: `a.pdf` must not take `a.pdf.json`.
          if (v.key === key) await this.s3.deleteFile(v.key, v.version_id);
        }
        if (!listed.next_key_marker) {
          listedAll = true;
          break;
        }
        keyMarker = listed.next_key_marker;
        versionIdMarker = listed.next_version_id_marker ?? undefined;
      }
      complete = complete && listedAll;
    }
    return { complete, skipped };
  }

  // ── Internals ───────────────────────────────────────────────────────────

  private async requireRecord(handle: string) {
    const id = this.parseHandle(handle);

    if (!id) {
      throw new VendixHttpException(
        ErrorCodes.AI_AGENT_003,
        `"${handle}" no es un documento válido de esta conversación.`,
      );
    }

    // B2: someone else's handle reads as "no longer available" — the same
    // answer as a missing one, so the id space cannot be probed.
    const record = await this.prisma.ai_attachments.findFirst({
      where: { AND: [{ id }, attachmentAccessWhere()] },
      select: {
        id: true,
        s3_key: true,
        mime_type: true,
        original_name: true,
        derived_text_key: true,
      },
    });

    if (!record) {
      throw new VendixHttpException(
        ErrorCodes.AI_AGENT_003,
        'Ese documento ya no está disponible. Pídele a la persona que lo vuelva a adjuntar.',
      );
    }

    return record;
  }

  /**
   * Accepts both `att_41` and a bare `41`.
   *
   * The handle is prefixed so the model cannot confuse a document with a
   * business id, but weaker models drop the prefix; rejecting those would cost a
   * turn for a difference that carries no information.
   */
  private parseHandle(handle: string): number | null {
    const raw = String(handle ?? '').trim();
    const digits = raw.startsWith(HANDLE_PREFIX)
      ? raw.slice(HANDLE_PREFIX.length)
      : raw;

    if (!/^\d+$/.test(digits)) return null;

    const id = Number(digits);
    return Number.isSafeInteger(id) && id > 0 ? id : null;
  }

  /**
   * Extracted content for a new upload. A file that cannot be read within its
   * limits (B4) is refused with the extractor's message; any other failure
   * yields null and the upload goes on without a derived JSON.
   */
  private async extractForUpload(
    buffer: Buffer,
    mime: string,
    originalName: string,
  ): Promise<AttachmentContent | null> {
    try {
      return await extractAttachmentContent(buffer, mime, originalName);
    } catch (error) {
      if (error instanceof AttachmentUnreadableError) {
        throw new VendixHttpException(
          ErrorCodes.INV_SCAN_INVALID_FILE,
          error.message,
        );
      }
      this.logger.warn(
        `Extraction failed for ${originalName}: ${(error as Error)?.message}`,
      );
      return null;
    }
  }

  /**
   * Uploads the derived JSON next to the original. Never throws: a missing
   * extraction or a failed upload leaves `derived_text_key` null and the
   * original untouched (readContent extracts on the fly).
   */
  private async storeDerived(
    key: string,
    content: AttachmentContent | null,
    originalName: string,
  ): Promise<string | null> {
    if (!content) return null;
    try {
      await this.s3.uploadFile(
        Buffer.from(JSON.stringify(content), 'utf8'),
        key,
        'application/json',
      );
      return key;
    } catch (error) {
      this.logger.warn(
        `Derived content not stored for ${originalName}: ${(error as Error)?.message}`,
      );
      return null;
    }
  }

  /** Keeps the name recognisable to the user without letting it shape a path. */
  private safeName(originalName?: string): string {
    const base = (originalName ?? 'documento')
      .replace(/[/\\]/g, '_')
      .replace(/[^\w.\- áéíóúñÁÉÍÓÚÑ]/g, '')
      .trim();

    return (base || 'documento').slice(0, 255);
  }
}
