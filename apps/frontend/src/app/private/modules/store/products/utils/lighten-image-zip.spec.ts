import { strToU8, unzipSync, zipSync } from 'fflate';
import { photoFile } from '../../../../../shared/utils/testing-photo';
import { lightenImageZip } from './lighten-image-zip';

const bytes = async (file: File) => new Uint8Array(await file.arrayBuffer());

describe('lightenImageZip', () => {
  it('reduce las fotos y conserva carpetas, orden y lo que no es foto', async () => {
    const photo = await bytes(await photoFile(1200, 800));
    const zip = new File(
      [zipSync({ 'SKU-1/a.jpg': photo, 'SKU-1/a.png': photo, 'SKU-ñ/b.JPG': photo, 'SKU-1/leeme.txt': strToU8('hola'), 'VACIA/': new Uint8Array() })],
      'fotos.zip',
    );
    const progress: string[] = [];
    const { file, source_hash } = await lightenImageZip(zip, (done, total) => progress.push(`${done}/${total}`));

    expect(file.name).toBe('fotos.zip');
    expect(file.size).toBeLessThan(zip.size);
    expect(source_hash).toMatch(/^[a-f0-9]{64}$/);
    expect(Object.keys(unzipSync(await bytes(file)))).toEqual([
      'SKU-1/a.jpg.webp', 'SKU-1/a.png.webp', 'SKU-ñ/b.JPG.webp', 'SKU-1/leeme.txt', 'VACIA/',
    ]);
    expect(progress.at(-1)).toBe('3/3');
  });

  it('un ZIP dañado o sin ahorro se envía tal cual', async () => {
    const broken = new File(['no es un zip'], 'x.zip');
    expect(await lightenImageZip(broken, () => undefined)).toEqual({ file: broken });
    const plain = new File([zipSync({ 'SKU/leeme.txt': strToU8('hola') })], 'y.zip');
    expect((await lightenImageZip(plain, () => undefined)).file).toBe(plain);
  });
});
