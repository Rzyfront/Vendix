import { Injectable } from '@nestjs/common';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { S3Service } from '@common/services/s3.service';
import { RequestContextService } from '@common/context/request-context.service';
import { VendixHttpException, ErrorCodes } from 'src/common/errors';
import { sniffBinaryMime } from '@common/utils/file-signature.util';
import { AppMediaService, PreparedAppImage } from '../../apps/media/app-media.service';
import { FormatAdapterRegistryService } from './format-adapter-registry.service';
import {
  PRINT_IMAGE_MAX_BYTES,
  PRINT_IMAGE_MAX_INPUT_PIXELS,
  PRINT_IMAGE_MAX_SIDE_PX,
  PRINT_IMAGE_MIMES,
  PrintImageMime,
  collectPrintImageMediaIds,
} from '../lib/print-image';

// sharp 0.35 types are ESM-only (export default); the CJS runtime exports the function (same as S3Service).
const sharp: typeof import('sharp').default = require('sharp'); // eslint-disable-line @typescript-eslint/no-require-imports

/** A print format or a store template whose definition places the image. */
export interface PrintImageUse {
  kind: 'print_format' | 'print_template';
  ref: string;
  label: string;
}

export interface PrintImageItem {
  id: number;
  alt: string | null;
  mime_type: string;
  size_bytes: number;
  width: number | null;
  height: number | null;
  created_at: Date;
  /** Signed for 24 h, only for the editor: definitions store `media_id` (D4). */
  url: string | null;
  thumb_url: string | null;
  in_use: PrintImageUse[];
}

interface GalleryRow {
  id: number;
  s3_key: string;
  thumb_key: string | null;
  mime_type: string;
  size_bytes: number;
  width: number | null;
  height: number | null;
  alt: string | null;
  created_at: Date;
}

const GALLERY_SELECT = {
  id: true,
  s3_key: true,
  thumb_key: true,
  mime_type: true,
  size_bytes: true,
  width: true,
  height: true,
  alt: true,
  created_at: true,
} as const;

/**
 * QUI-1200 (S4, D3, D4, D7) — image library of the print formats.
 *
 * The images are the store gallery (`store_app_media`, scoped to the store of
 * the request) shared with Apps; this service only adds what printing needs:
 * strict type/signature checks, a format-preserving normalization, and the
 * «in use» guard before a logical delete. Another store's image is never
 * found (the scoped client filters `store_id`), so it answers 404.
 */
@Injectable()
export class PrintImagesService {
  constructor(
    private readonly prisma: StorePrismaService,
    private readonly s3: S3Service,
    private readonly appMedia: AppMediaService,
    private readonly adapters: FormatAdapterRegistryService,
  ) {}

  async list(params: { search?: string; page?: number; limit?: number }): Promise<{
    data: PrintImageItem[];
    total: number;
    page: number;
    limit: number;
  }> {
    const storeId = this.requireStoreId();
    const page = Math.max(1, Math.floor(params.page ?? 1));
    const limit = Math.min(60, Math.max(1, Math.floor(params.limit ?? 24)));
    const search = params.search?.trim();
    const where = {
      kind: 'image' as const,
      deleted_at: null,
      ...(search ? { alt: { contains: search, mode: 'insensitive' as const } } : {}),
    };
    const [rows, total] = await Promise.all([
      this.prisma.store_app_media.findMany({
        where,
        select: GALLERY_SELECT,
        orderBy: { id: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
      }),
      this.prisma.store_app_media.count({ where }),
    ]);
    // The «in use» scan reads the store's print definitions: only when the
    // page has images, and only for them (r1 H10).
    const uses = rows.length > 0 ? await this.usesByMediaId(storeId, rows.map((row) => row.id)) : new Map();
    const data = await Promise.all(rows.map((row) => this.toItem(row, uses.get(row.id) ?? [])));
    return { data, total, page, limit };
  }

  async upload(file: Express.Multer.File | undefined): Promise<PrintImageItem> {
    const prepared = await this.prepare(file);
    const saved = await this.appMedia.uploadPreparedImage(prepared);
    return this.toItem(saved, []);
  }

  async updateAlt(id: number, alt: string | null): Promise<PrintImageItem> {
    const storeId = this.requireStoreId();
    await this.findActiveImage(id);
    const row = await this.appMedia.updateAlt(id, alt);
    const uses = await this.usesByMediaId(storeId, [id]);
    return this.toItem(row, uses.get(id) ?? []);
  }

  /** Logical delete (D4), refused while a format of the store places the image. */
  async remove(id: number): Promise<{ deleted: true }> {
    const storeId = this.requireStoreId();
    await this.findActiveImage(id);
    const uses = (await this.usesByMediaId(storeId, [id])).get(id) ?? [];
    if (uses.length) {
      throw new VendixHttpException(ErrorCodes.PRINT_IMAGE_IN_USE_001, undefined, { uses });
    }
    return this.appMedia.remove(id);
  }

  /**
   * Every print definition of the store that places a gallery image: the
   * store overrides of each format and the store's own templates. Library
   * templates of the organization never carry gallery images (D8).
   */
  async usesByMediaId(storeId: number, onlyIds?: readonly number[]): Promise<Map<number, PrintImageUse[]>> {
    const [configs, templates] = await Promise.all([
      this.prisma.store_print_format_configs.findMany({
        select: { format_type: true, overrides: true },
      }),
      // `print_templates` is not store-scoped: the predicate is the boundary.
      this.prisma.print_templates.findMany({
        where: { store_id: storeId },
        select: { id: true, name: true, format_type: true, definition: true },
      }),
    ]);
    const uses = new Map<number, PrintImageUse[]>();
    const wanted = onlyIds ? new Set(onlyIds) : null;
    const push = (ids: number[], use: PrintImageUse) =>
      ids
        .filter((id) => !wanted || wanted.has(id))
        .forEach((id) => uses.set(id, [...(uses.get(id) ?? []), use]));

    for (const config of configs) {
      push(collectPrintImageMediaIds(config.overrides), {
        kind: 'print_format',
        ref: String(config.format_type),
        label: `Formato «${this.formatLabel(config.format_type)}»`,
      });
    }
    for (const template of templates) {
      push(collectPrintImageMediaIds(template.definition), {
        kind: 'print_template',
        ref: String(template.id),
        label: `Plantilla «${template.name}» (${this.formatLabel(template.format_type)})`,
      });
    }
    return uses;
  }

  /**
   * D7: PNG, JPEG or WebP up to 5 MB whose bytes prove the declared type,
   * re-encoded in its own format (EXIF orientation applied, metadata dropped),
   * capped at 2000 px without enlarging, with a decoded-pixel ceiling.
   */
  private async prepare(file: Express.Multer.File | undefined): Promise<PreparedAppImage> {
    if (!file?.buffer?.length) {
      throw new VendixHttpException(ErrorCodes.PRINT_IMAGE_INVALID_001, 'Archivo vacío.');
    }
    if (file.size > PRINT_IMAGE_MAX_BYTES || file.buffer.length > PRINT_IMAGE_MAX_BYTES) {
      throw new VendixHttpException(ErrorCodes.PRINT_IMAGE_TOO_LARGE_001);
    }
    const declared = (file.mimetype ?? '').toLowerCase();
    if (!PRINT_IMAGE_MIMES.includes(declared as PrintImageMime)) {
      throw new VendixHttpException(ErrorCodes.PRINT_IMAGE_INVALID_001);
    }
    // The multipart type comes from the file name: the bytes decide.
    if (sniffBinaryMime(file.buffer) !== declared) {
      throw new VendixHttpException(
        ErrorCodes.PRINT_IMAGE_INVALID_001,
        'El contenido del archivo no corresponde a una imagen PNG, JPG o WebP.',
      );
    }
    const mime = declared as PrintImageMime;
    try {
      let pipeline = sharp(file.buffer, {
        limitInputPixels: PRINT_IMAGE_MAX_INPUT_PIXELS,
        failOn: 'error',
      })
        .rotate()
        .resize({
          width: PRINT_IMAGE_MAX_SIDE_PX,
          height: PRINT_IMAGE_MAX_SIDE_PX,
          fit: 'inside',
          withoutEnlargement: true,
        });
      pipeline =
        mime === 'image/png'
          ? pipeline.png({ compressionLevel: 9 })
          : mime === 'image/jpeg'
            ? pipeline.jpeg({ quality: 90 })
            : pipeline.webp({ quality: 90 });
      const { data, info } = await pipeline.toBuffer({ resolveWithObject: true });
      return {
        buffer: data,
        mime,
        width: info.width,
        height: info.height,
        originalName: file.originalname,
      };
    } catch {
      throw new VendixHttpException(
        ErrorCodes.PRINT_IMAGE_INVALID_001,
        'No pudimos leer la imagen. Prueba con otro archivo PNG, JPG o WebP.',
      );
    }
  }

  private async findActiveImage(id: number): Promise<void> {
    const found = await this.prisma.store_app_media.findFirst({
      where: { id, kind: 'image', deleted_at: null },
      select: { id: true },
    });
    if (!found) throw new VendixHttpException(ErrorCodes.PRINT_IMAGE_NOT_FOUND_001);
  }

  private async toItem(row: GalleryRow, uses: PrintImageUse[]): Promise<PrintImageItem> {
    const url = (await this.s3.signUrl(row.s3_key)) ?? null;
    const thumbUrl = row.thumb_key ? ((await this.s3.signUrl(row.thumb_key)) ?? url) : url;
    return {
      id: row.id,
      alt: row.alt,
      mime_type: row.mime_type,
      size_bytes: row.size_bytes,
      width: row.width,
      height: row.height,
      created_at: row.created_at,
      url,
      thumb_url: thumbUrl,
      in_use: uses,
    };
  }

  private formatLabel(formatType: string): string {
    return this.adapters.get(formatType)?.label ?? formatType;
  }

  private requireStoreId(): number {
    const storeId = RequestContextService.getStoreId();
    if (!storeId) throw new VendixHttpException(ErrorCodes.ROLE_SCOPE_003);
    return storeId;
  }
}
