import { compressImage } from '../../../../../shared/utils/compress-image';

/** Fotos que vale la pena aligerar; el resto del ZIP se copia igual. */
const PHOTO = /\.(jpe?g|png|webp|bmp|avif|heic|heif)$/i;
/** Carpetas propias de macOS: no son fotos de nadie. */
const MAC_JUNK = /(^|\/)(__MACOSX\/|\._)/;

export interface LightZip {
  file: File;
  /** SHA-256 del ZIP elegido: así se reconoce si ya se cargó antes. */
  source_hash?: string;
}

/**
 * Reduce las fotos de un ZIP en el navegador, de a una, antes de enviarlo.
 * Conserva carpetas (SKU) y el orden de las fotos. Si algo no se puede hacer,
 * devuelve el ZIP original.
 */
export async function lightenImageZip(
  zip: File,
  onProgress: (done: number, total: number) => void,
): Promise<LightZip> {
  try {
    const { unzipSync, Zip, ZipPassThrough } = await import('fflate');
    const data = new Uint8Array(await zip.arrayBuffer());
    const names: string[] = [];
    unzipSync(data, {
      filter: ({ name }) => {
        names.push(name);
        return false;
      },
    });

    const parts: BlobPart[] = [];
    let failure: Error | null = null;
    const out = new Zip((error, chunk) => {
      if (error) failure = error;
      else parts.push(chunk as Uint8Array<ArrayBuffer>);
    });
    const add = (name: string, content: Uint8Array) => {
      const entry = new ZipPassThrough(name);
      out.add(entry);
      entry.push(content, true);
    };

    const total = names.filter(isPhoto).length;
    let done = 0;
    for (const name of names) {
      const content = unzipSync(data, { filter: (item) => item.name === name })[name];
      if (!isPhoto(name)) {
        add(readableName(name), content);
        continue;
      }
      onProgress(done, total);
      const photo = new File([content as Uint8Array<ArrayBuffer>], name);
      const light = await compressImage(photo);
      // `a.jpg` pasa a `a.jpg.webp`: no choca con un `a.png` de la misma carpeta.
      if (light === photo) add(readableName(name), content);
      else {
        add(
          `${readableName(name)}.${light.name.split('.').pop()}`,
          new Uint8Array(await light.arrayBuffer()),
        );
      }
      onProgress(++done, total);
    }
    out.end();
    if (failure) throw failure;

    const file = new File(parts, zip.name, { type: 'application/zip' });
    if (file.size >= zip.size) return { file: zip };
    return { file, source_hash: await sha256(data) };
  } catch {
    return { file: zip };
  }
}

function isPhoto(name: string): boolean {
  return PHOTO.test(name) && !MAC_JUNK.test(name);
}

/**
 * macOS guarda los nombres en UTF-8 sin declararlo y fflate los lee letra por
 * letra («Ã±» en vez de «ñ»). El servidor los lee como UTF-8: aquí igual.
 */
function readableName(name: string): string {
  if (!/[\u0080-\u00ff]/.test(name) || /[^\u0000-\u00ff]/.test(name)) return name;
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(
      Uint8Array.from(name, (letter) => letter.charCodeAt(0)),
    );
  } catch {
    return name;
  }
}

async function sha256(data: Uint8Array<ArrayBuffer>): Promise<string> {
  const hash = await crypto.subtle.digest('SHA-256', data);
  return [...new Uint8Array(hash)]
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('');
}
