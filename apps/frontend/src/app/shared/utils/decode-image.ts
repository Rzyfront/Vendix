/** Decodificación de imágenes en el navegador, compartida por comprobantes y fotos. */

/** JPEG quality used when converting HEIC/HEIF with heic2any. */
const HEIC_CONVERSION_QUALITY = 0.92;

/** MIME types treated as HEIC/HEIF. */
const HEIC_MIME_TYPES = [
  'image/heic',
  'image/heif',
  'image/heic-sequence',
  'image/heif-sequence',
];

export function isHeic(file: File): boolean {
  return (
    HEIC_MIME_TYPES.includes(file.type.toLowerCase()) ||
    /\.(heic|heif)$/i.test(file.name)
  );
}

export type Decoded = {
  source: CanvasImageSource;
  width: number;
  height: number;
  release: () => void;
};

async function decodeBlob(blob: Blob): Promise<Decoded> {
  if (typeof createImageBitmap === 'function') {
    try {
      const bitmap = await createImageBitmap(blob);
      return {
        source: bitmap,
        width: bitmap.width,
        height: bitmap.height,
        release: () => bitmap.close?.(),
      };
    } catch {
      // fall through to the HTMLImageElement fallback
    }
  }
  const url = URL.createObjectURL(blob);
  try {
    const img = new Image();
    img.decoding = 'async';
    await new Promise<void>((resolve, reject) => {
      img.onload = () => resolve();
      img.onerror = () => reject(new Error('IMAGE_DECODE_FAILED'));
      img.src = url;
    });
    return {
      source: img,
      width: img.naturalWidth,
      height: img.naturalHeight,
      release: () => undefined,
    };
  } finally {
    URL.revokeObjectURL(url);
  }
}

async function decodeHeic(file: File): Promise<Decoded> {
  // Safari decodes HEIC natively.
  if (typeof createImageBitmap === 'function') {
    try {
      return await decodeBlobBitmapOnly(file);
    } catch {
      // not supported by this browser: convert with heic2any
    }
  }
  const { default: heic2any } = await import('heic2any');
  const converted = await heic2any({
    blob: file,
    toType: 'image/jpeg',
    quality: HEIC_CONVERSION_QUALITY,
  });
  const blob = Array.isArray(converted) ? converted[0] : converted;
  return decodeBlob(blob);
}

async function decodeBlobBitmapOnly(blob: Blob): Promise<Decoded> {
  const bitmap = await createImageBitmap(blob);
  return {
    source: bitmap,
    width: bitmap.width,
    height: bitmap.height,
    release: () => bitmap.close?.(),
  };
}

export function canvasToBlob(
  canvas: HTMLCanvasElement,
  type: string,
  quality: number,
): Promise<Blob | null> {
  return new Promise((resolve) => canvas.toBlob(resolve, type, quality));
}

/** Lee la foto (también HEIC/HEIF). Falla si este navegador no puede leerla. */
export function decodeImage(file: File): Promise<Decoded> {
  return isHeic(file) ? decodeHeic(file) : decodeBlob(file);
}
