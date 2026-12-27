import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { GlobalPrismaService } from '../../prisma/services/global-prisma.service';
import { extractS3KeyFromUrl } from '../helpers/s3-url.helper';
import { originalImageKey } from '../helpers/s3-path.helper';
import { S3Service, isS3NotFoundError } from '../services/s3.service';
import {
  IMAGE_SIZES_RECIPE,
  UnsupportedPublicImageError,
  buildImageSizes,
  imageFingerprint,
} from './image-sizes';
import { PUBLIC_IMAGE_PREFIX, classifyPublicImage } from './public-image-policy';
import { PublicImagesConfig, readPublicImagesConfig } from './public-images.config';

/** Lo que recibe la pantalla: el enlace de cada tamaño es `base + ancho + .webp`. */
export interface PublicImageSizes {
  base: string;
  widths: number[];
  width: number;
  height: number;
}

export type GenerateResult =
  /** Tamaños creados. */
  | { status: 'created'; source_bytes: number; sizes: { width: number; bytes: number }[] }
  /** Ya estaban creados con la receta actual. */
  | { status: 'ready' }
  /** Fuera de la lista permitida, sin archivo o imposible de convertir. */
  | { status: 'skipped'; reason: string };

/** Clave de un borrado pendiente: la carpeta pública, que nunca es una original. */
const pendingRemovalKey = (hash: string) => `${PUBLIC_IMAGE_PREFIX}${hash}/`;

/**
 * Copias públicas de las imágenes de la tienda: varios anchos en WebP, con la
 * huella del contenido en el enlace. La imagen original no se toca y sigue
 * privada; si no hay copia, la pantalla usa el enlace firmado de siempre.
 */
@Injectable()
export class PublicImagesService {
  private readonly logger = new Logger(PublicImagesService.name);
  readonly config: PublicImagesConfig;

  constructor(
    private readonly prisma: GlobalPrismaService,
    private readonly s3: S3Service,
    config: ConfigService,
  ) {
    this.config = readPublicImagesConfig((name) => config.get<string>(name));
  }

  /** Ruta de S3 de un enlace a nuestro bucket; `null` si es de otro sitio. */
  keyOf(url: string): string | null {
    const key = extractS3KeyFromUrl(url, this.s3.getBucketName());
    return key && key !== url ? key : null;
  }

  /** Tamaños disponibles por ruta de S3. Solo incluye las que tienen copia. */
  async describe(keys: Iterable<string>): Promise<Map<string, PublicImageSizes>> {
    const found = new Map<string, PublicImageSizes>();
    const { base_url } = this.config;
    if (!base_url) return found;
    const wanted = [...new Set(keys)].filter((key) => {
      const image = classifyPublicImage(key, { usedByProduct: true });
      return image && this.config.allows(image.store_id);
    });
    if (wanted.length === 0) return found;
    const rows = await this.prisma.public_image_sizes.findMany({
      where: { source_key: { in: wanted } },
      select: { source_key: true, hash: true, width: true, height: true, widths: true },
    });
    for (const row of rows) {
      // Sin anchos = imagen que no se puede convertir: se ve como hoy.
      if (row.widths.length === 0) continue;
      found.set(row.source_key, {
        // CloudFront antepone `/public`: su origen no alcanza otra carpeta.
        base: `${base_url}/img/${row.hash}/`,
        widths: row.widths,
        width: row.width,
        height: row.height,
      });
    }
    return found;
  }

  /**
   * Ruta de S3 de cada foto de página pública (`/public/apps/media/:token`).
   * Solo imágenes, como el enlace mismo.
   */
  async appMediaKeys(tokens: string[]): Promise<Map<string, string>> {
    const rows = await this.prisma.store_app_media.findMany({
      where: { public_token: { in: tokens }, kind: 'image' },
      select: { public_token: true, s3_key: true },
    });
    return new Map(rows.map((row) => [row.public_token, row.s3_key]));
  }

  /** Crea los tamaños de una imagen. Repetirlo no duplica ni toca la original. */
  async generate(
    key: string,
    options: { usedByProduct?: boolean; force?: boolean } = {},
  ): Promise<GenerateResult> {
    const image = classifyPublicImage(key, options);
    if (!image) return { status: 'skipped', reason: 'fuera de la lista permitida' };
    const previous = await this.prisma.public_image_sizes.findUnique({
      where: { source_key: key },
      select: { recipe: true, hash: true, widths: true },
    });
    if (!options.force && previous?.recipe === IMAGE_SIZES_RECIPE) return { status: 'ready' };

    let source: Buffer;
    try {
      // Si la foto tiene una copia privada de mejor calidad, se parte de ella.
      const original = originalImageKey(key);
      source = await this.s3.downloadFile((await this.s3.objectExists(original)) ? original : key);
    } catch (error) {
      if (isS3NotFoundError(error)) return { status: 'skipped', reason: 'el archivo ya no existe' };
      throw error;
    }

    try {
      const built = await buildImageSizes(key, source, image.kind);
      // Si esta misma foto tenía un borrado pendiente, ya no se debe borrar.
      await this.prisma.public_image_sizes.deleteMany({
        where: { source_key: pendingRemovalKey(built.hash) },
      });
      for (const file of built.files) {
        await this.s3.uploadPublicImage(
          `${PUBLIC_IMAGE_PREFIX}${built.hash}/${file.width}.webp`,
          file.buffer,
        );
      }
      // La fila va al final: solo se anuncia lo que ya está completo.
      const data = {
        store_id: image.store_id,
        recipe: IMAGE_SIZES_RECIPE,
        hash: built.hash,
        width: built.width,
        height: built.height,
        widths: built.files.map((file) => file.width),
      };
      await this.prisma.public_image_sizes.upsert({
        where: { source_key: key },
        create: { source_key: key, ...data },
        update: data,
      });
      // La foto reemplazada no debe seguir pública. Si solo cambió la receta, el
      // repaso nocturno la quita: puede haber páginas abiertas que aún la usan.
      if (previous && previous.hash !== data.hash) {
        if (previous.recipe === data.recipe) await this.deleteSizes(previous);
        else if (previous.widths.length > 0) await this.keepForRetry(previous);
      }
      return {
        status: 'created',
        source_bytes: source.length,
        sizes: built.files.map((file) => ({ width: file.width, bytes: file.buffer.length })),
      };
    } catch (error) {
      if (error instanceof UnsupportedPublicImageError) {
        await this.markUnsupported(key, image.store_id, source);
        // Si antes había otra foto en esta ruta, su copia ya no corresponde.
        if (previous) await this.deleteSizes(previous);
        return { status: 'skipped', reason: error.message };
      }
      throw error;
    }
  }

  /** Anota que no se puede convertir, para no descargarla otra vez cada noche. */
  private async markUnsupported(
    key: string,
    store_id: number | null,
    source: Buffer,
  ): Promise<void> {
    const data = {
      store_id,
      recipe: IMAGE_SIZES_RECIPE,
      hash: imageFingerprint(key, source),
      width: 0,
      height: 0,
      widths: [],
    };
    await this.prisma.public_image_sizes.upsert({
      where: { source_key: key },
      create: { source_key: key, ...data },
      update: data,
    });
  }

  /** Quita la copia pública cuando se borra la imagen original. */
  async remove(key: string): Promise<void> {
    const row = await this.prisma.public_image_sizes.findUnique({
      where: { source_key: key },
      select: { hash: true, widths: true },
    });
    if (!row) return;
    await this.prisma.public_image_sizes.deleteMany({ where: { source_key: key } });
    await this.deleteSizes(row);
  }

  /**
   * Anota una copia por borrar: la que S3 no dejó quitar o la de una receta
   * anterior. La anotación no es de ninguna foto
   * en uso, así que el repaso nocturno la toma como copia sin uso y reintenta.
   */
  private async keepForRetry(row: { hash: string; widths: number[] }): Promise<void> {
    const source_key = pendingRemovalKey(row.hash);
    const data = {
      recipe: IMAGE_SIZES_RECIPE,
      hash: row.hash,
      width: 0,
      height: 0,
      widths: row.widths,
    };
    await this.prisma.public_image_sizes.upsert({
      where: { source_key },
      create: { source_key, ...data },
      update: data,
    });
  }

  private async deleteSizes(row: { hash: string; widths: number[] }): Promise<void> {
    const results = await Promise.allSettled(
      row.widths.map((width) =>
        this.s3.deleteFile(`${PUBLIC_IMAGE_PREFIX}${row.hash}/${width}.webp`),
      ),
    );
    if (results.some((result) => result.status === 'rejected')) {
      this.logger.warn(`Quedaron tamaños públicos sin borrar en ${row.hash}`);
      await this.keepForRetry(row);
    }
  }
}
