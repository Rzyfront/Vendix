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
  CRM_STILL_STICKER_MAX_BYTES,
  CrmAttachmentType,
  attachmentDisplayName,
  documentMatchesExtension,
} from './crm-message-attachments';
import { detectAudioFormat } from './crm-audio-format';
import { isWhatsappVideo } from './crm-video-format';

const IMAGE_MAX_PX = 4096;
/** Decoding bomb guard, the same of the thumbnails of incoming photos. */
const IMAGE_MAX_INPUT_PIXELS = 40_000_000;
/** Side of a WhatsApp sticker. */
const STICKER_PX = 512;
/**
 * Fitting a sticker costs by its frames, not by its weight: each one is drawn
 * at 512 px. 300 are ten seconds at 30 per second.
 */
const STICKER_MAX_FRAMES = 300;
const STICKER_MAX_INPUT_PIXELS = STICKER_MAX_FRAMES * STICKER_PX * STICKER_PX;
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
        : type === 'video'
          ? await this.checkVideo(file, original)
          : type === 'audio'
            ? await this.checkAudio(file, original)
            : type === 'sticker'
              ? await this.prepareSticker(file, original)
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
   * An 8-bit RGB JPEG or PNG travels as it is. WebP is not a WhatsApp photo and
   * other colors (CMYK of a print shop, 16 bits) are rejected by it, so they
   * become JPEG; a JPEG with EXIF is turned upright and loses it (it may carry
   * the GPS position of whoever took it).
   */
  private async prepareImage(file: CrmUploadedFile, original: string) {
    const source = await readFile(file.path);
    const stem = fileStem(original) || 'foto';
    const metadata = await sharp(source).metadata().catch(unreadableImage);
    const { format } = metadata;
    if (format !== 'png' && format !== 'jpeg' && format !== 'webp') {
      throw new VendixHttpException(ErrorCodes.CRM_INBOX_012);
    }
    const standardColor = metadata.space === 'srgb' && metadata.depth === 'uchar';
    if (standardColor && format === 'png') {
      return { mime: 'image/png', filename: `${stem}.png`, body: source };
    }
    if (standardColor && format === 'jpeg' && !metadata.exif) {
      return { mime: 'image/jpeg', filename: `${stem}.jpg`, body: source };
    }
    if (metadata.width * metadata.height > IMAGE_MAX_INPUT_PIXELS) {
      throw new VendixHttpException(
        ErrorCodes.CRM_INBOX_013,
        'La foto tiene más de 40 megapíxeles. Reduce su tamaño y vuelve a intentarlo.',
      );
    }
    for (const quality of [90, 75, 60]) {
      const body = await sharp(source, { limitInputPixels: IMAGE_MAX_INPUT_PIXELS })
        .rotate()
        .resize(IMAGE_MAX_PX, IMAGE_MAX_PX, { fit: 'inside', withoutEnlargement: true })
        .flatten({ background: '#ffffff' })
        .toColourspace('srgb')
        .jpeg({ quality })
        .toBuffer()
        .catch(unreadableImage);
      if (body.length <= CRM_ATTACHMENT_MAX_BYTES.image) {
        return { mime: 'image/jpeg', filename: `${stem}.jpg`, body };
      }
    }
    throw new VendixHttpException(ErrorCodes.CRM_INBOX_013);
  }

  /**
   * WhatsApp stickers are WebP squares of 512 px. One that already is goes out
   * untouched; another is fitted on a transparent square, moving or not.
   */
  private async prepareSticker(file: CrmUploadedFile, original: string) {
    const source = await readFile(file.path);
    const filename = `${fileStem(original) || 'sticker'}.webp`;
    // `animated` reads every frame: without it only the first one is left. The
    // pixels are checked below, so each excess has its own explanation.
    const options = { animated: true, limitInputPixels: false };
    const metadata = await sharp(source, options)
      .metadata()
      .catch(unreadableSticker);
    if (metadata.format !== 'webp') return unreadableSticker();
    const frames = metadata.pages ?? 1;
    const moves = frames > 1;
    const maxBytes = moves ? CRM_ATTACHMENT_MAX_BYTES.sticker : CRM_STILL_STICKER_MAX_BYTES;
    const height = metadata.pageHeight ?? metadata.height;
    if (metadata.width === STICKER_PX && height === STICKER_PX && source.length <= maxBytes) {
      return { mime: 'image/webp', filename, body: source };
    }
    if (frames > STICKER_MAX_FRAMES) {
      throw new VendixHttpException(
        ErrorCodes.CRM_INBOX_013,
        `El sticker tiene demasiados cuadros (${frames}). Usa uno más corto, de hasta ${STICKER_MAX_FRAMES}.`,
      );
    }
    const framePixels = metadata.width * height;
    if (framePixels > IMAGE_MAX_INPUT_PIXELS || framePixels * frames > STICKER_MAX_INPUT_PIXELS) {
      throw new VendixHttpException(
        ErrorCodes.CRM_INBOX_013,
        `El sticker mide demasiado (${metadata.width} × ${height}). Redúcelo a 512 × 512 y vuelve a intentarlo.`,
      );
    }
    for (const quality of [90, 70, 50]) {
      const body = await sharp(source, options)
        .resize(STICKER_PX, STICKER_PX, {
          fit: 'contain',
          background: { r: 0, g: 0, b: 0, alpha: 0 },
        })
        // Moving: a third less time for nearly the same weight.
        .webp({ quality, effort: moves ? 2 : 4 })
        .toBuffer()
        .catch(unreadableSticker);
      if (body.length <= maxBytes) return { mime: 'image/webp', filename, body };
    }
    throw new VendixHttpException(
      ErrorCodes.CRM_INBOX_013,
      'El sticker es muy pesado para WhatsApp: hasta 100 KB si está quieto y 500 KB si se mueve.',
    );
  }

  /** The codecs are read from the file: a renamed or HEVC video never goes out. */
  private async checkVideo(file: CrmUploadedFile, original: string) {
    const body = await readFile(file.path);
    if (!isWhatsappVideo(body)) {
      throw new VendixHttpException(
        ErrorCodes.CRM_INBOX_012,
        'WhatsApp solo recibe videos MP4 con imagen H.264 y sonido AAC. Este usa otro formato: conviértelo y vuelve a intentarlo.',
      );
    }
    return { mime: 'video/mp4', filename: `${fileStem(original) || 'video'}.mp4`, body };
  }

  /** The inbox records in Ogg/Opus, so nothing is converted here. */
  private async checkAudio(file: CrmUploadedFile, original: string) {
    const body = await readFile(file.path);
    const format = detectAudioFormat(body);
    if (!format) {
      throw new VendixHttpException(
        ErrorCodes.CRM_INBOX_012,
        'WhatsApp no admite este audio. Envía una nota de voz o un audio MP3, M4A, AAC, AMR u OGG (Opus, mono).',
      );
    }
    return { mime: format.mime, filename: `${fileStem(original) || 'audio'}.${format.extension}`, body };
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

function fileStem(name: string): string {
  return name.replace(/\.[^.]*$/, '');
}

function unreadableImage(): never {
  throw new VendixHttpException(
    ErrorCodes.UPLOAD_IMAGE_UNREADABLE_001,
    'No pudimos leer esta foto. Guárdala como JPG o PNG y vuelve a intentarlo.',
  );
}

function unreadableSticker(): never {
  throw new VendixHttpException(
    ErrorCodes.CRM_INBOX_012,
    'No pudimos leer este sticker. WhatsApp solo recibe stickers WebP; una imagen JPG o PNG envíala como foto.',
  );
}

/** Multer reads the name as latin1: without this «Cotización» arrives broken. */
function utf8Name(name: string): string {
  const decoded = Buffer.from(name, 'latin1').toString('utf8');
  return decoded.includes('\uFFFD') ? name : decoded;
}
