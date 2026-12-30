/**
 * QUI-1524 · WhatsApp only takes MP4 videos with H.264 picture and AAC sound
 * (one audio track or none). There is no converter in the API, so the codecs
 * are read from the file and another format is explained before it is stored.
 */
const H264 = ['avc1', 'avc3'];
const AAC = 'mp4a';
const QUICKTIME_BRAND = 'qt  ';

interface Mp4Box {
  type: string;
  start: number;
  end: number;
}

/** Boxes found between two positions; a broken size ends the list. */
function boxes(file: Buffer, start: number, end: number): Mp4Box[] {
  const found: Mp4Box[] = [];
  let at = start;
  while (at + 8 <= end) {
    let size = file.readUInt32BE(at);
    let header = 8;
    if (size === 1) {
      if (at + 16 > end) break;
      size = Number(file.readBigUInt64BE(at + 8));
      header = 16;
    } else if (size === 0) {
      size = end - at;
    }
    if (size < header || at + size > end) break;
    found.push({
      type: file.toString('latin1', at + 4, at + 8),
      start: at + header,
      end: at + size,
    });
    at += size;
  }
  return found;
}

/** Follows a path of boxes, for example `mdia/minf/stbl`. */
function descend(file: Buffer, from: Mp4Box, path: string[]): Mp4Box | undefined {
  return path.reduce<Mp4Box | undefined>(
    (box, type) => box && boxes(file, box.start, box.end).find((child) => child.type === type),
    from,
  );
}

/** Codec of each picture and sound track, or null when it is not an MP4. */
function trackCodecs(file: Buffer): { vide: string[]; soun: string[] } | null {
  const root = boxes(file, 0, file.length);
  const ftyp = root[0];
  const moov = root.find((box) => box.type === 'moov');
  if (ftyp?.type !== 'ftyp' || !moov) return null;
  if (file.toString('latin1', ftyp.start, ftyp.start + 4) === QUICKTIME_BRAND) return null;

  const codecs = { vide: [] as string[], soun: [] as string[] };
  for (const trak of boxes(file, moov.start, moov.end).filter((box) => box.type === 'trak')) {
    const hdlr = descend(file, trak, ['mdia', 'hdlr']);
    const stsd = descend(file, trak, ['mdia', 'minf', 'stbl', 'stsd']);
    if (!hdlr) continue;
    // Version and flags (4) and a reserved field (4) go before the kind of track.
    const kind = file.toString('latin1', hdlr.start + 8, hdlr.start + 12);
    if (kind !== 'vide' && kind !== 'soun') continue;
    // Version and flags (4) and the count (4) go before the entries.
    const codec = stsd && boxes(file, stsd.start + 8, stsd.end)[0]?.type;
    codecs[kind].push(codec ?? '');
  }
  return codecs;
}

export function isWhatsappVideo(file: Buffer): boolean {
  const codecs = trackCodecs(file);
  return (
    codecs !== null &&
    codecs.vide.length > 0 &&
    codecs.vide.every((codec) => H264.includes(codec)) &&
    codecs.soun.length <= 1 &&
    codecs.soun.every((codec) => codec === AAC)
  );
}

/** An M4A: one AAC track and no picture. */
export function isMp4Audio(file: Buffer): boolean {
  const codecs = trackCodecs(file);
  return codecs !== null && !codecs.vide.length && codecs.soun.length === 1 && codecs.soun[0] === AAC;
}
