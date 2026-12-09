/**
 * QUI-1197 — comprobante que sube la tienda: mismas reglas que el backend
 * (`PaymentReceiptUploadService`). El tipo se prueba por la firma de los
 * primeros bytes, no por la extensión ni por el `type` que reporta el navegador.
 */
export const RECEIPT_MAX_BYTES = 10 * 1024 * 1024;

/** `accept` del selector de archivos (la cámara usa `image/*`). */
export const RECEIPT_ACCEPT =
  'image/jpeg,image/png,image/webp,image/heic,image/heif,application/pdf,.jpg,.jpeg,.png,.webp,.heic,.heif,.pdf';

export type ReceiptMime = 'application/pdf' | 'image/png' | 'image/jpeg' | 'image/webp' | 'image/heic';

export const RECEIPT_TYPE_ERROR = 'El archivo no es una imagen (JPG, PNG, WEBP, HEIC) ni un PDF.';
export const RECEIPT_SIZE_ERROR = 'El comprobante supera los 10 MB. Comprime la imagen o el PDF e inténtalo de nuevo.';
export const RECEIPT_EMPTY_ERROR = 'El archivo está vacío. Elige otro.';

const HEIC_BRANDS = new Set(['heic', 'heix', 'hevc', 'hevx', 'heim', 'heis']);
const HEIF_GENERIC_BRANDS = new Set(['mif1', 'msf1']);

function ascii(bytes: Uint8Array, start: number, end: number): string {
  return String.fromCharCode(...bytes.subarray(start, end));
}

/** Tipo probado por la firma (magic bytes), o null si no es imagen/PDF admitido. */
export function sniffReceiptBytes(bytes: Uint8Array): ReceiptMime | null {
  if (bytes.length >= 5 && ascii(bytes, 0, 5) === '%PDF-') return 'application/pdf';
  const png = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (bytes.length >= 8 && png.every((b, i) => bytes[i] === b)) return 'image/png';
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes.length >= 12 && ascii(bytes, 0, 4) === 'RIFF' && ascii(bytes, 8, 12) === 'WEBP') return 'image/webp';
  if (bytes.length >= 12 && ascii(bytes, 4, 8) === 'ftyp') {
    const major = ascii(bytes, 8, 12);
    if (HEIC_BRANDS.has(major)) return 'image/heic';
    if (HEIF_GENERIC_BRANDS.has(major)) {
      const boxSize = Math.min(((bytes[0] << 24) | (bytes[1] << 16) | (bytes[2] << 8) | bytes[3]) >>> 0, bytes.length);
      for (let offset = 16; offset + 4 <= boxSize; offset += 4) {
        if (HEIC_BRANDS.has(ascii(bytes, offset, offset + 4))) return 'image/heic';
      }
    }
  }
  return null;
}

/** Mensaje de error para la persona, o null si el archivo es válido. */
export async function validateReceiptFile(file: File): Promise<string | null> {
  if (!file.size) return RECEIPT_EMPTY_ERROR;
  if (file.size > RECEIPT_MAX_BYTES) return RECEIPT_SIZE_ERROR;
  const head = new Uint8Array(await file.slice(0, 64).arrayBuffer());
  return sniffReceiptBytes(head) ? null : RECEIPT_TYPE_ERROR;
}
