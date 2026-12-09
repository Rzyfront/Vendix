import { sniffBinaryMime, sniffHeicMime } from './file-signature.util';

const ftyp = (major: string, ...compatible: string[]) => {
  const body = Buffer.concat([Buffer.from('ftyp'), Buffer.from(major), Buffer.from([0, 0, 0, 0]), ...compatible.map((b) => Buffer.from(b))]);
  const size = Buffer.alloc(4);
  size.writeUInt32BE(body.length + 4);
  return Buffer.concat([size, body, Buffer.from('mdat-payload')]);
};

describe('file-signature.util', () => {
  describe('sniffHeicMime (QUI-1197)', () => {
    it('HEIC de iPhone (major brand heic/heix)', () => {
      expect(sniffHeicMime(ftyp('heic', 'mif1', 'heic'))).toBe('image/heic');
      expect(sniffHeicMime(ftyp('heix', 'mif1'))).toBe('image/heic');
    });

    it('HEIF genérico solo si declara HEIC compatible (Android)', () => {
      expect(sniffHeicMime(ftyp('mif1', 'heic'))).toBe('image/heic');
      expect(sniffHeicMime(ftyp('mif1', 'avif'))).toBeNull();
    });

    it('AVIF, MP4, vacío y basura no son HEIC', () => {
      expect(sniffHeicMime(ftyp('avif', 'mif1'))).toBeNull();
      expect(sniffHeicMime(ftyp('isom', 'mp41'))).toBeNull();
      expect(sniffHeicMime(Buffer.alloc(0))).toBeNull();
      expect(sniffHeicMime(null)).toBeNull();
      expect(sniffHeicMime(Buffer.from('MZ not an image at all'))).toBeNull();
    });
  });

  it('sniffBinaryMime sigue sin aceptar HEIC (las subidas públicas no cambian)', () => {
    expect(sniffBinaryMime(ftyp('heic', 'mif1'))).toBeNull();
    expect(sniffBinaryMime(Buffer.from('%PDF-1.4'))).toBe('application/pdf');
  });
});
