import {
  RECEIPT_EMPTY_ERROR,
  RECEIPT_MAX_BYTES,
  RECEIPT_SIZE_ERROR,
  RECEIPT_TYPE_ERROR,
  sniffReceiptBytes,
  validateReceiptFile,
} from './receipt-file.util';

const bytes = (...parts: Array<number[] | string>) =>
  new Uint8Array(parts.flatMap((p) => (typeof p === 'string' ? [...p].map((c) => c.charCodeAt(0)) : p)));

const PNG = bytes([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 'rest');
const JPEG = bytes([0xff, 0xd8, 0xff, 0xe0], 'jfif');
const WEBP = bytes('RIFF', [0, 0, 0, 0], 'WEBPVP8 ');
const PDF = bytes('%PDF-1.7\n');
const HEIC = bytes([0, 0, 0, 0x18], 'ftypheic', [0, 0, 0, 0], 'mif1heic');
const HEIC_GENERIC = bytes([0, 0, 0, 0x18], 'ftypmif1', [0, 0, 0, 0], 'mif1heic');
const AVIF = bytes([0, 0, 0, 0x18], 'ftypavif', [0, 0, 0, 0], 'mif1avif');
const EXE = bytes('MZ', [0x90, 0], 'binary');

describe('receipt-file.util (QUI-1197)', () => {
  it('reconoce PNG, JPEG, WEBP, PDF y HEIC por su firma', () => {
    expect(sniffReceiptBytes(PNG)).toBe('image/png');
    expect(sniffReceiptBytes(JPEG)).toBe('image/jpeg');
    expect(sniffReceiptBytes(WEBP)).toBe('image/webp');
    expect(sniffReceiptBytes(PDF)).toBe('application/pdf');
    expect(sniffReceiptBytes(HEIC)).toBe('image/heic');
    expect(sniffReceiptBytes(HEIC_GENERIC)).toBe('image/heic');
  });

  it('rechaza un ejecutable o un AVIF aunque se llamen .jpg', () => {
    expect(sniffReceiptBytes(EXE)).toBeNull();
    expect(sniffReceiptBytes(AVIF)).toBeNull();
  });

  it('validateReceiptFile: tipo real, no el nombre ni el type del navegador', async () => {
    expect(await validateReceiptFile(new File([EXE], 'comprobante.jpg', { type: 'image/jpeg' }))).toBe(RECEIPT_TYPE_ERROR);
    expect(await validateReceiptFile(new File([PDF], 'sin-extension', { type: '' }))).toBeNull();
    expect(await validateReceiptFile(new File([HEIC], 'IMG_0001.HEIC', { type: '' }))).toBeNull();
  });

  it('validateReceiptFile: más de 10 MB o vacío', async () => {
    const big = new File([PNG, new Uint8Array(RECEIPT_MAX_BYTES)], 'grande.png', { type: 'image/png' });
    expect(await validateReceiptFile(big)).toBe(RECEIPT_SIZE_ERROR);
    expect(await validateReceiptFile(new File([], 'vacio.png'))).toBe(RECEIPT_EMPTY_ERROR);
  });
});
