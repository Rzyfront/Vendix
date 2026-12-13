/** Binary types a public upload can prove from its first bytes. */
export type SniffedBinaryMime = 'application/pdf' | 'image/png' | 'image/jpeg' | 'image/webp';

/**
 * Content type proven by the file signature (magic bytes), or null when the bytes
 * are none of PDF, PNG, JPEG or WebP. The multipart `mimetype` comes from the
 * client's file name, so an upload must be judged by this instead.
 */
export function sniffBinaryMime(buffer: Buffer | null | undefined): SniffedBinaryMime | null {
  if (!buffer) return null;
  if (buffer.length >= 5 && buffer.subarray(0, 5).toString('ascii') === '%PDF-') {
    return 'application/pdf';
  }
  if (
    buffer.length >= 8 &&
    buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
  ) {
    return 'image/png';
  }
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return 'image/jpeg';
  }
  if (
    buffer.length >= 12 &&
    buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buffer.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return 'image/webp';
  }
  return null;
}

/** HEIF brands that hold an HEVC image (iPhone/Android camera photos). */
const HEIC_BRANDS = new Set(['heic', 'heix', 'hevc', 'hevx', 'heim', 'heis']);
/** Generic HEIF brands: HEIC only when a compatible brand says so (AVIF also uses them). */
const HEIF_GENERIC_BRANDS = new Set(['mif1', 'msf1']);

/**
 * `image/heic` when the bytes are an ISO-BMFF `ftyp` box whose major or
 * compatible brand is HEIC; null otherwise. Separate from `sniffBinaryMime`
 * so the public uploads that call it keep rejecting HEIC.
 */
export function sniffHeicMime(buffer: Buffer | null | undefined): 'image/heic' | null {
  if (!buffer || buffer.length < 12) return null;
  if (buffer.subarray(4, 8).toString('ascii') !== 'ftyp') return null;
  const major = buffer.subarray(8, 12).toString('ascii');
  if (HEIC_BRANDS.has(major)) return 'image/heic';
  if (!HEIF_GENERIC_BRANDS.has(major)) return null;
  const boxSize = Math.min(buffer.readUInt32BE(0), buffer.length);
  for (let offset = 16; offset + 4 <= boxSize; offset += 4) {
    if (HEIC_BRANDS.has(buffer.subarray(offset, offset + 4).toString('ascii'))) return 'image/heic';
  }
  return null;
}
