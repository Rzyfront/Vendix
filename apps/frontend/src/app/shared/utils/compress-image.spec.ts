import { compressImage } from './compress-image';
import { compressReceiptImage } from './compress-receipt-image';
import { photoFile } from './testing-photo';

async function pixels(file: File) {
  const bitmap = await createImageBitmap(file);
  const canvas = document.createElement('canvas');
  canvas.width = bitmap.width;
  canvas.height = bitmap.height;
  const ctx = canvas.getContext('2d') as CanvasRenderingContext2D;
  ctx.drawImage(bitmap, 0, 0);
  return { width: bitmap.width, height: bitmap.height, corner: ctx.getImageData(2, 2, 1, 1).data };
}

describe('compressImage', () => {
  it('reduce una foto de celular a 2000 px y pesa menos', async () => {
    const original = await photoFile(2400, 1800);
    const light = await compressImage(original);
    expect(light.size).toBeLessThan(original.size);
    expect(light.type).toBe('image/webp');
    expect(light.name).toBe('foto.webp');
    expect(await pixels(light)).toEqual(jasmine.objectContaining({ width: 2000, height: 1500 }));
  });

  it('un banner cabe en 1920×1080', async () => {
    const light = await compressImage(await photoFile(2250, 1800), 'banner');
    const { width, height } = await pixels(light);
    expect([width, height]).toEqual([1350, 1080]);
  });

  it('un logo conserva el fondo transparente', async () => {
    const light = await compressImage(await photoFile(600, 300, 'image/png', 'logo.png', true), 'logo');
    expect(light.type).toBe('image/webp');
    expect((await pixels(light)).corner[3]).toBe(0);
  });

  it('sin WebP (Safari): JPEG si es opaca; con transparencia, el original', async () => {
    const real = HTMLCanvasElement.prototype.toBlob;
    const opaque = await photoFile(1200, 800);
    const logo = await photoFile(600, 300, 'image/png', 'logo.png', true);
    spyOn(HTMLCanvasElement.prototype, 'toBlob').and.callFake(function (
      this: HTMLCanvasElement, done: BlobCallback, type?: string, quality?: number,
    ) {
      real.call(this, done, type === 'image/webp' ? 'image/png' : type, quality);
    });
    expect((await compressImage(opaque)).type).toBe('image/jpeg');
    expect(await compressImage(logo, 'logo')).toBe(logo);
  });

  it('no toca SVG, GIF, archivos que no puede leer ni fotos ya livianas', async () => {
    const svg = new File(['<svg/>'], 'logo.svg', { type: 'image/svg+xml' });
    const gif = new File(['GIF89a'], 'a.gif', { type: 'image/gif' });
    const broken = new File(['no es una foto'], 'foto.jpg', { type: 'image/jpeg' });
    const light = await compressImage(await photoFile(400, 300));
    for (const file of [svg, gif, broken, light]) expect(await compressImage(file)).toBe(file);
  });

  it('los comprobantes se siguen comprimiendo igual y avisan si no se leen', async () => {
    const receipt = await compressReceiptImage(await photoFile(2400, 1200, 'image/jpeg', 'pago.jpg'));
    expect(receipt.name).toBe('pago.webp');
    expect((await pixels(receipt)).width).toBe(2000);
    const pdf = new File(['%PDF'], 'pago.pdf', { type: 'application/pdf' });
    expect(await compressReceiptImage(pdf)).toBe(pdf);
    await expectAsync(
      compressReceiptImage(new File(['x'], 'x.jpg', { type: 'image/jpeg' })),
    ).toBeRejectedWithError('RECEIPT_DECODE_FAILED');
  });
});
