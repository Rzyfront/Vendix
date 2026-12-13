import {
  IMPORT_CSV_DELIMITERS,
  IMPORT_DETECT_SAMPLE_BYTES,
  ImportCsvDelimiter,
  detectImportDelimiter,
} from '@common/ai-ingest/ingest-file.detector';
import type { ExtractorInput } from '../../contracts/import-target-handler.types';
import { ImportExtractError } from './tabular-limits';
import type { TabularExtractorDeps } from './tabular-extract.types';

/** Slice used to stream an in-memory buffer (same order as an S3 body). */
const BUFFER_SLICE_BYTES = 64 * 1024;
/** Bytes sniffed for encoding and delimiter (same sample as the detector). */
export const SNIFF_BYTES = IMPORT_DETECT_SAMPLE_BYTES;

/** Bytes of a source, slice by slice: never a second full copy. */
export async function* openByteSource(
  input: ExtractorInput,
  deps: TabularExtractorDeps,
  signal?: AbortSignal,
): AsyncGenerator<Buffer> {
  if (input.buffer) {
    for (let at = 0; at < input.buffer.length; at += BUFFER_SLICE_BYTES) {
      throwIfAborted(signal);
      yield input.buffer.subarray(at, at + BUFFER_SLICE_BYTES);
    }
    return;
  }
  if (input.s3_key && deps.openSource) {
    const stream = await deps.openSource(input.s3_key);
    try {
      for await (const piece of stream) {
        throwIfAborted(signal);
        yield Buffer.isBuffer(piece) ? piece : Buffer.from(piece as string);
      }
    } finally {
      stream.destroy();
    }
    return;
  }
  throw new ImportExtractError(
    'unreadable',
    'No encontramos el contenido del archivo. Vuelve a subirlo.',
  );
}

/** Whole source in memory, for formats that cannot stream (xlsx, docx, zip). */
export async function readWholeSource(
  input: ExtractorInput,
  deps: TabularExtractorDeps,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<Buffer> {
  if (input.buffer) return input.buffer;
  const parts: Buffer[] = [];
  let total = 0;
  for await (const piece of openByteSource(input, deps, signal)) {
    total += piece.length;
    if (total > maxBytes) {
      throw new ImportExtractError(
        'file_too_large',
        'El archivo es más grande de lo permitido para su tipo. Divídelo en archivos más pequeños.',
      );
    }
    parts.push(piece);
  }
  return Buffer.concat(parts, total);
}

export function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new ImportExtractError('cancelled', 'La importación se canceló.');
  }
}

// ─── Encoding ───────────────────────────────────────────────────────────────

export type TextEncodingName = 'utf-8' | 'utf-16le' | 'utf-16be' | 'windows-1252';

export interface SniffedEncoding {
  encoding: TextEncodingName;
  /** Bytes of BOM to skip. */
  bom: number;
}

/**
 * UTF-8 / UTF-16 by BOM; otherwise UTF-8 when the sample decodes strictly,
 * else Windows-1252 (Excel's «CSV» on Windows). The sample is only a first
 * guess: `decodeTextStream` and `decodeText` keep checking UTF-8 strictly
 * over the WHOLE source, like `SheetParserService` (which decodes the full
 * buffer with `fatal: true` and falls back to windows-1252).
 */
export function sniffEncoding(sample: Buffer): SniffedEncoding {
  if (sample[0] === 0xef && sample[1] === 0xbb && sample[2] === 0xbf) {
    return { encoding: 'utf-8', bom: 3 };
  }
  if (sample[0] === 0xff && sample[1] === 0xfe) {
    return { encoding: 'utf-16le', bom: 2 };
  }
  if (sample[0] === 0xfe && sample[1] === 0xff) {
    return { encoding: 'utf-16be', bom: 2 };
  }
  // A multi-byte sequence may be cut at the end of the sample.
  let end = sample.length;
  if (end >= SNIFF_BYTES) {
    let back = 0;
    while (back < 3 && end > 0 && (sample[end - 1] & 0xc0) === 0x80) {
      end--;
      back++;
    }
    if (end > 0 && sample[end - 1] >= 0xc0) end--;
  }
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(sample.subarray(0, end));
    return { encoding: 'utf-8', bom: 0 };
  } catch {
    return { encoding: 'windows-1252', bom: 0 };
  }
}

function isAscii(bytes: Buffer): boolean {
  for (let i = 0; i < bytes.length; i++) if (bytes[i] >= 0x80) return false;
  return true;
}

/**
 * Streaming decoder of a source without BOM guessed as UTF-8: it decodes
 * strictly and, at the first invalid byte, switches to Windows-1252 for the
 * rest when everything decoded before was ASCII (identical in both, so the
 * text already handed out stays right: a cp1252 «Ñ» after 64 KB of ASCII is
 * «Ñ», never «�»). A genuinely mixed file (valid UTF-8 accents, then an
 * invalid byte) keeps UTF-8 with U+FFFD for the bad bytes.
 */
class StrictUtf8Decoder {
  private decoder: TextDecoder = new TextDecoder('utf-8', { fatal: true });
  private asciiSoFar = true;
  private strict = true;
  /** Incomplete UTF-8 sequence the strict decoder holds from the last piece. */
  private carry: Buffer = Buffer.alloc(0);

  decode(bytes: Buffer, stream: boolean): string {
    if (!this.strict) return this.decoder.decode(bytes, { stream });
    try {
      const text = this.decoder.decode(bytes, { stream });
      if (this.asciiSoFar) this.asciiSoFar = isAscii(bytes);
      this.carry = stream
        ? incompleteUtf8Tail(Buffer.concat([this.carry, bytes]).subarray(-4))
        : Buffer.alloc(0);
      return text;
    } catch {
      this.strict = false;
      this.decoder = this.asciiSoFar
        ? new TextDecoder('windows-1252')
        : new TextDecoder('utf-8');
      // The new decoder never saw the pending bytes of the previous piece:
      // hand them over so a character split across pieces is not lost.
      const pending = this.asciiSoFar ? Buffer.alloc(0) : this.carry;
      this.carry = Buffer.alloc(0);
      return this.decoder.decode(Buffer.concat([pending, bytes]), { stream });
    }
  }
}

/** The trailing bytes of `b` that start a UTF-8 sequence not yet complete. */
function incompleteUtf8Tail(b: Buffer): Buffer {
  for (let i = 1; i <= Math.min(3, b.length); i++) {
    const byte = b[b.length - i];
    if ((byte & 0xc0) === 0x80) continue; // continuation byte
    if (byte < 0xc0) return Buffer.alloc(0);
    const need = byte >= 0xf0 ? 4 : byte >= 0xe0 ? 3 : 2;
    return need > i ? Buffer.from(b.subarray(b.length - i)) : Buffer.alloc(0);
  }
  return Buffer.alloc(0);
}

function decoderFor(encoding: TextEncodingName, bom: number): {
  decode(bytes: Buffer, stream: boolean): string;
} {
  if (encoding === 'utf-8' && bom === 0) return new StrictUtf8Decoder();
  const decoder = new TextDecoder(encoding);
  return { decode: (bytes, stream) => decoder.decode(bytes, { stream }) };
}

/** Decodes a byte stream to text pieces, streaming (multi-byte safe). */
export async function* decodeTextStream(
  bytes: AsyncIterable<Buffer>,
): AsyncGenerator<string> {
  let decoder: ReturnType<typeof decoderFor> | null = null;
  let pending: Buffer | null = Buffer.alloc(0);
  for await (const piece of bytes) {
    if (!decoder) {
      pending = Buffer.concat([pending!, piece]);
      if (pending.length < SNIFF_BYTES) continue;
      const { encoding, bom } = sniffEncoding(pending);
      decoder = decoderFor(encoding, bom);
      const text = decoder.decode(pending.subarray(bom), true);
      pending = null;
      if (text) yield text;
      continue;
    }
    const text = decoder.decode(piece, true);
    if (text) yield text;
  }
  if (!decoder) {
    if (!pending || pending.length === 0) return;
    const { encoding, bom } = sniffEncoding(pending);
    const text = decoderFor(encoding, bom).decode(pending.subarray(bom), false);
    if (text) yield text;
    return;
  }
  const tail = decoder.decode(Buffer.alloc(0), false);
  if (tail) yield tail;
}

/** Decodes a whole (bounded) buffer with the same rule. */
export function decodeText(buffer: Buffer): string {
  const { encoding, bom } = sniffEncoding(buffer.subarray(0, SNIFF_BYTES));
  return decoderFor(encoding, bom).decode(buffer.subarray(bom), false);
}

// ─── Delimiters ─────────────────────────────────────────────────────────────

/** One rule for the detector and the extractors (ingest-file.detector.ts). */
export const CSV_DELIMITERS = IMPORT_CSV_DELIMITERS;
export type CsvDelimiter = ImportCsvDelimiter;
export const detectDelimiter = detectImportDelimiter;
