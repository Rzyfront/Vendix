import { createHash } from 'crypto';
import type { PublicImageKind } from './public-image-policy';
// eslint-disable-next-line @typescript-eslint/no-require-imports, @typescript-eslint/no-unsafe-assignment -- sharp 0.35 types are ESM-only (export default) but CJS runtime exports the function
const sharp: typeof import('sharp').default = require('sharp');

/**
 * Receta de los tamaños. Si cambian anchos o calidad, sube la versión: los
 * enlaces cambian y el proceso por lotes vuelve a crear los tamaños.
 */
export const IMAGE_SIZES_RECIPE = 'v1';

const WIDTHS: Record<PublicImageKind, readonly number[]> = {
  photo: [160, 320, 480, 800, 1200],
  banner: [160, 320, 480, 800, 1200, 1600],
  logo: [160, 320, 480, 800],
};

/**
 * 65 para fotos: decisión de Rafael, entre equilibrada y bien comprimida. Los
 * banners llevan texto y los logos bordes nítidos: se comprimen menos.
 */
const QUALITY: Record<PublicImageKind, number> = { photo: 65, banner: 78, logo: 90 };

export interface ImageSizeFile {
  width: number;
  buffer: Buffer;
}

export interface BuiltImageSizes {
  /** Medidas de la imagen ya derecha (orientación EXIF aplicada). */
  width: number;
  height: number;
  /** Huella: cambia si cambia el contenido, la ruta o la receta. */
  hash: string;
  /** De menor a mayor. Nunca se agranda la original. */
  files: ImageSizeFile[];
}

/** La imagen no se puede convertir (dañada, animada…): se queda como está. */
export class UnsupportedPublicImageError extends Error {}

/** Falla del servidor, no de la foto: hay que reintentar, no darla por dañada. */
const isPassingError = (error: unknown): boolean =>
  /memory|ENOMEM|EMFILE|ENOSPC|EAGAIN|resource temporarily|timeout|thread/i.test(
    (error as Error)?.message ?? '',
  );

/**
 * El archivo original ya es WebP, está derecho y no trae datos ocultos: se puede
 * publicar tal cual. (`exif` y `xmp` pueden llevar la ubicación GPS.)
 */
const isCleanWebp = (meta: import('sharp').Metadata): boolean =>
  meta.format === 'webp' &&
  !meta.exif &&
  !meta.xmp &&
  !meta.iptc &&
  (meta.orientation ?? 1) === 1;

/** Anchos a crear: los de la receta por debajo de la original, y la original. */
export function pickWidths(kind: PublicImageKind, original: number): number[] {
  const max = WIDTHS[kind][WIDTHS[kind].length - 1];
  const largest = Math.min(original, max);
  // Un tamaño casi igual al mayor solo ocupa espacio.
  return [...WIDTHS[kind].filter((w) => w < largest * 0.9), largest];
}

export function imageFingerprint(source_key: string, source: Buffer): string {
  return createHash('sha256')
    .update(`${IMAGE_SIZES_RECIPE}\0${source_key}\0`)
    .update(source)
    .digest('hex')
    .slice(0, 32);
}

/**
 * Crea los tamaños WebP de una imagen. `rotate()` endereza las fotos de celular
 * y sharp descarta los metadatos (también la ubicación GPS) al no pedirlos.
 *
 * Volver a comprimir una imagen que ya venía liviana puede dejarla más pesada:
 * ningún tamaño publicado pesa más que el original si este se puede publicar.
 */
export async function buildImageSizes(
  source_key: string,
  source: Buffer,
  kind: PublicImageKind,
): Promise<BuiltImageSizes> {
  let meta: import('sharp').Metadata;
  try {
    meta = await sharp(source).metadata();
  } catch (error) {
    if (isPassingError(error)) throw error;
    throw new UnsupportedPublicImageError('No se puede leer la imagen');
  }
  if (!meta.width || !meta.height) {
    throw new UnsupportedPublicImageError('La imagen no tiene medidas');
  }
  // Convertir una animación dejaría solo el primer cuadro.
  if ((meta.pages ?? 1) > 1) {
    throw new UnsupportedPublicImageError('Imagen animada');
  }
  const turned = (meta.orientation ?? 1) >= 5;
  const width = turned ? meta.height : meta.width;
  const height = turned ? meta.width : meta.height;

  const files: ImageSizeFile[] = [];
  try {
    for (const target of pickWidths(kind, width)) {
      const buffer = await sharp(source)
        .rotate()
        .resize({ width: target, withoutEnlargement: true })
        .webp({
          quality: QUALITY[kind],
          alphaQuality: 100,
          // Bordes de color limpios en letras sobre fondos planos.
          smartSubsample: kind !== 'photo',
        })
        .toBuffer();
      files.push({ width: target, buffer });
    }
  } catch (error) {
    if (isPassingError(error)) throw error;
    // Archivo cortado: la cabecera se lee, pero la foto no.
    throw new UnsupportedPublicImageError('La imagen está dañada');
  }
  const hash = imageFingerprint(source_key, source);
  if (!isCleanWebp(meta)) return { width, height, hash, files };

  const lighter = files.filter((file) => file.buffer.length < source.length);
  if (lighter[lighter.length - 1]?.width !== files[files.length - 1].width) {
    lighter.push({ width, buffer: source });
  }
  return { width, height, hash, files: lighter };
}
