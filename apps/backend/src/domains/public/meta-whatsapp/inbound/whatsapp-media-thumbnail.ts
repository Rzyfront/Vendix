const sharp: typeof import('sharp').default = require('sharp'); // eslint-disable-line @typescript-eslint/no-require-imports, @typescript-eslint/no-unsafe-assignment -- sharp 0.35 types are ESM-only (export default) but CJS runtime exports the function

export const THUMBNAIL_MIME = 'image/webp';
export const THUMBNAIL_MAX_BYTES = 50 * 1024;
/** Decoding bomb guard (pixels of the source image). */
const MAX_INPUT_PIXELS = 40_000_000;
/** The first attempt fits almost every photo; the others are for noisy ones. */
const ATTEMPTS = [
  { edge: 320, quality: 70 },
  { edge: 320, quality: 45 },
  { edge: 240, quality: 40 },
];

/**
 * Small WebP of an incoming WhatsApp photo or sticker for the chat bubble
 * (QUI-1524). Keeps the EXIF orientation and the transparency. An animated
 * sticker gives its first frame: the original is the one that moves.
 */
export async function whatsappMediaThumbnail(file: Buffer): Promise<Buffer> {
  for (const { edge, quality } of ATTEMPTS) {
    const thumbnail = await sharp(file, { limitInputPixels: MAX_INPUT_PIXELS })
      .rotate()
      .resize(edge, edge, { fit: 'inside', withoutEnlargement: true })
      .webp({ quality })
      .toBuffer();
    if (thumbnail.length < THUMBNAIL_MAX_BYTES) return thumbnail;
  }
  throw new Error(`thumbnail does not fit in ${THUMBNAIL_MAX_BYTES} bytes`);
}
