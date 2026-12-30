import { randomUUID } from 'crypto';
import { createReadStream } from 'fs';
import { open, readFile } from 'fs/promises';
import { pipeline } from 'stream/promises';
import { Injectable, Logger } from '@nestjs/common';
const sharp: typeof import('sharp').default = require('sharp'); // eslint-disable-line @typescript-eslint/no-require-imports, @typescript-eslint/no-unsafe-assignment -- sharp 0.35 types are ESM-only
import { S3Service } from '../../../../../common/services/s3.service';
import { S3PathHelper } from '../../../../../common/helpers/s3-path.helper';
import { ErrorCodes, VendixHttpException } from '../../../../../common/errors';
import { StorePrismaService } from '../../../../../prisma/services/store-prisma.service';
import { sanitizeUploadFileName } from '../../../data-collection/utils/file-name.util';
import { S3MultipartWritable } from '../../../workflows/export/s3-multipart-writable';
import { CrmConversationsService } from './crm-conversations.service';
import { resolveInboxViewer } from './crm-inbox-viewer';
import {
  CRM_ATTACHMENT_MAX_BYTES,
  CRM_DOCUMENT_MIMES,
  CrmAttachmentType,
  attachmentDisplayName,
  documentMatchesExtension,
} from './crm-message-attachments';

const IMAGE_MAX_PX = 4096;
const HEAD_BYTES = 4096;

/** The file `FileInterceptor` left in the temporary folder. */
export interface CrmUploadedFile {
  path: string;
  originalname: string;
  mimetype: string;
  size: number;
}

/**
 * QUI-1524 · Stores a file a person is about to send from the inbox. It only
 * uploads: the message is created by `CrmConversationsService.send`, which
 * takes the returned `key`.
 */
@Injectable()
export class CrmAttachmentsService {
  private readonly logger = new Logger(CrmAttachmentsService.name);

  constructor(
    private readonly conversations: CrmConversationsService,
    private readonly prisma: StorePrismaService,
    private readonly s3: S3Service,
    private readonly paths: S3PathHelper,
  ) {}

  async upload(
    conversationId: number,
    type: CrmAttachmentType,
    file: CrmUploadedFile | undefined,
  ) {
    const viewer = resolveInboxViewer();
    // 404 when the conversation is not visible to this person.
    const conversation = await this.conversations.findOne(conversationId);
    if (conversation.channel !== 'whatsapp') {
      throw new VendixHttpException(
        ErrorCodes.CRM_INBOX_012,
        'Los archivos solo se envían por WhatsApp.',
      );
    }
    if (!conversation.window_open) {
      throw new VendixHttpException(ErrorCodes.CRM_WINDOW_CLOSED);
    }
    if (!file?.path || !file.size) throw new VendixHttpException(ErrorCodes.UPLOAD_FILE_001);
    if (file.size > CRM_ATTACHMENT_MAX_BYTES[type]) {
      throw new VendixHttpException(ErrorCodes.CRM_INBOX_013);
    }

    const original = attachmentDisplayName(utf8Name(file.originalname ?? ''));
    const folder = await this.folder(viewer.store_id, conversationId);
    const { mime, filename, body } =
      type === 'image'
        ? await this.prepareImage(file, original)
        : await this.checkDocument(file, original);
    const key = `${folder}/${randomUUID()}-${sanitizeUploadFileName(filename)}`;
    try {
      if (body) {
        await this.s3.uploadFile(body, key, mime);
      } else {
        await pipeline(
          createReadStream(file.path),
          new S3MultipartWritable(this.s3, key, mime),
        );
      }
    } catch (error) {
      this.logger.error(
        `Attachment upload for conversation ${conversationId} failed: ${(error as Error)?.message}`,
      );
      throw new VendixHttpException(ErrorCodes.UPLOAD_FAILED_001);
    }
    return {
      type,
      key,
      filename,
      mime,
      size_bytes: body?.length ?? file.size,
      url: (await this.s3.signUrl(key)) ?? null,
    };
  }

  /**
   * JPEG and PNG travel as they are. WebP is not a WhatsApp photo, so it
   * becomes JPEG; a JPEG with EXIF is turned upright and loses it (it may
   * carry the GPS position of whoever took it).
   */
  private async prepareImage(file: CrmUploadedFile, original: string) {
    const source = await readFile(file.path);
    const stem = original.replace(/\.[^.]*$/, '') || 'foto';
    let format: string | undefined;
    try {
      const metadata = await sharp(source).metadata();
      format = metadata.format;
      if (format === 'png') {
        return { mime: 'image/png', filename: `${stem}.png`, body: source };
      }
      if (format === 'jpeg' && !metadata.exif) {
        return { mime: 'image/jpeg', filename: `${stem}.jpg`, body: source };
      }
      if (format === 'jpeg' || format === 'webp') {
        for (const quality of [90, 75, 60]) {
          const body = await sharp(source)
            .rotate()
            .resize(IMAGE_MAX_PX, IMAGE_MAX_PX, { fit: 'inside', withoutEnlargement: true })
            .flatten({ background: '#ffffff' })
            .jpeg({ quality })
            .toBuffer();
          if (body.length <= CRM_ATTACHMENT_MAX_BYTES.image) {
            return { mime: 'image/jpeg', filename: `${stem}.jpg`, body };
          }
        }
      }
    } catch {
      throw new VendixHttpException(
        ErrorCodes.UPLOAD_IMAGE_UNREADABLE_001,
        'No pudimos leer esta foto. Guárdala como JPG o PNG y vuelve a intentarlo.',
      );
    }
    throw new VendixHttpException(
      format === 'jpeg' || format === 'webp'
        ? ErrorCodes.CRM_INBOX_013
        : ErrorCodes.CRM_INBOX_012,
    );
  }

  private async checkDocument(file: CrmUploadedFile, original: string) {
    const extension = original.includes('.') ? original.split('.').pop()!.toLowerCase() : '';
    const mime = Object.entries(CRM_DOCUMENT_MIMES).find(([ext]) => ext === extension)?.[1];
    if (!mime || !documentMatchesExtension(await this.head(file.path), extension)) {
      throw new VendixHttpException(ErrorCodes.CRM_INBOX_012);
    }
    return { mime, filename: original, body: null };
  }

  private async head(path: string): Promise<Buffer> {
    const handle = await open(path, 'r');
    try {
      const { buffer, bytesRead } = await handle.read(Buffer.alloc(HEAD_BYTES), 0, HEAD_BYTES, 0);
      return buffer.subarray(0, bytesRead);
    } finally {
      await handle.close();
    }
  }

  private async folder(storeId: number, conversationId: number): Promise<string> {
    const store = await this.prisma.withoutScope().stores.findUnique({
      where: { id: storeId },
      select: { id: true, slug: true, organizations: { select: { id: true, slug: true } } },
    });
    if (!store) throw new VendixHttpException(ErrorCodes.UPLOAD_STORE_001);
    return this.paths.buildCrmOutboundMediaPath(store.organizations, store, conversationId);
  }
}

/** Multer reads the name as latin1: without this «Cotización» arrives broken. */
function utf8Name(name: string): string {
  const decoded = Buffer.from(name, 'latin1').toString('utf8');
  return decoded.includes('\uFFFD') ? name : decoded;
}
