import { canvasToBlob, decodeImage, type Decoded } from './decode-image';

/** Longest side (px) allowed before the image is scaled down. */
const MAX_RECEIPT_DIMENSION_PX = 2000;

/** Primary export quality (WebP/JPEG) for receipt images. */
const RECEIPT_QUALITY = 0.6;

/** Fallback quality used when the first export is still too heavy. */
const RECEIPT_FALLBACK_QUALITY = 0.45;

/** Size (bytes) above which the export is retried with the fallback quality. */
const RECEIPT_RETRY_THRESHOLD_BYTES = 4.5 * 1024 * 1024;

/** Backend upload limit (bytes) for the original to be kept as-is. */
const RECEIPT_ORIGINAL_MAX_BYTES = 5 * 1024 * 1024;

/** MIME types the backend already accepts as images. */
const BACKEND_IMAGE_MIME_TYPES = ['image/jpeg', 'image/png', 'image/webp'];

function isPdf(file: File): boolean {
  return (
    file.type === 'application/pdf' || file.name.toLowerCase().endsWith('.pdf')
  );
}

async function exportCanvas(
  canvas: HTMLCanvasElement,
  quality: number,
): Promise<Blob | null> {
  const webp = await canvasToBlob(canvas, 'image/webp', quality);
  if (webp && webp.type === 'image/webp') return webp;
  return canvasToBlob(canvas, 'image/jpeg', quality);
}

function baseName(name: string): string {
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(0, dot) : name || 'comprobante';
}

/**
 * Optimizes a payment receipt before upload: PDFs pass through untouched;
 * images (including HEIC/HEIF) are decoded, scaled down to at most
 * MAX_RECEIPT_DIMENSION_PX on the longest side and re-encoded as WebP (JPEG
 * fallback). Throws `Error('RECEIPT_DECODE_FAILED')` when it cannot decode.
 */
export async function compressReceiptImage(file: File): Promise<File> {
  if (isPdf(file)) return file;

  let decoded: Decoded;
  try {
    decoded = await decodeImage(file);
  } catch {
    throw new Error('RECEIPT_DECODE_FAILED');
  }

  try {
    const { source, width, height } = decoded;
    if (!width || !height) throw new Error('RECEIPT_DECODE_FAILED');

    const scale = Math.min(1, MAX_RECEIPT_DIMENSION_PX / Math.max(width, height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(width * scale));
    canvas.height = Math.max(1, Math.round(height * scale));
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('RECEIPT_DECODE_FAILED');
    // Flatten transparency onto white: JPEG fallback has no alpha channel.
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(source, 0, 0, canvas.width, canvas.height);

    let blob = await exportCanvas(canvas, RECEIPT_QUALITY);
    if (blob && blob.size > RECEIPT_RETRY_THRESHOLD_BYTES) {
      blob = (await exportCanvas(canvas, RECEIPT_FALLBACK_QUALITY)) ?? blob;
    }
    if (!blob) throw new Error('RECEIPT_DECODE_FAILED');

    if (
      blob.size > file.size &&
      BACKEND_IMAGE_MIME_TYPES.includes(file.type) &&
      file.size <= RECEIPT_ORIGINAL_MAX_BYTES
    ) {
      return file;
    }

    const ext = blob.type === 'image/webp' ? 'webp' : 'jpg';
    return new File([blob], `${baseName(file.name)}.${ext}`, {
      type: blob.type,
      lastModified: Date.now(),
    });
  } catch (e) {
    throw e instanceof Error && e.message === 'RECEIPT_DECODE_FAILED'
      ? e
      : new Error('RECEIPT_DECODE_FAILED');
  } finally {
    decoded.release();
  }
}
