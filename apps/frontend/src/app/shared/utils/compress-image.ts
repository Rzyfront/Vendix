import { Observable, defer, switchMap } from 'rxjs';
import { canvasToBlob, decodeImage, isHeic } from './decode-image';

/** Uso de la imagen: define cuánto se reduce antes de subirla. */
export type ImageUse = 'photo' | 'banner' | 'logo';

const LIMITS: Readonly<
  Record<ImageUse, { width: number; height: number; quality: number }>
> = {
  photo: { width: 2000, height: 2000, quality: 0.82 },
  banner: { width: 1920, height: 1080, quality: 0.85 },
  // Los logos tienen bordes y letras: casi sin pérdida.
  logo: { width: 1600, height: 1600, quality: 0.92 },
};

/** Volver a comprimir quita calidad: solo vale la pena si ahorra al menos 10 %. */
const MIN_SAVING = 0.9;

/** SVG es vectorial y GIF puede tener movimiento: el canvas los arruinaría. */
const UNTOUCHED = /^image\/(svg\+xml|gif)$/i;

/**
 * Reduce y comprime una imagen antes de subirla. Conserva la transparencia y
 * nunca devuelve algo más pesado que el original.
 *
 * No falla: si este navegador no puede leer la imagen, devuelve el archivo tal
 * cual y la convierte el servidor.
 */
export async function compressImage(
  file: File,
  use: ImageUse = 'photo',
): Promise<File> {
  if (UNTOUCHED.test(file.type) || /\.(svg|gif)$/i.test(file.name)) return file;
  try {
    const decoded = await decodeImage(file);
    try {
      return await encode(file, decoded, LIMITS[use]);
    } finally {
      decoded.release();
    }
  } catch {
    return file;
  }
}

/** Aligera la imagen y luego la sube con `send`. */
export function uploadCompressed<T>(
  file: File,
  use: ImageUse,
  send: (light: File) => Observable<T>,
): Observable<T> {
  return defer(() => compressImage(file, use)).pipe(switchMap(send));
}

async function encode(
  file: File,
  { source, width, height }: { source: CanvasImageSource; width: number; height: number },
  limit: { width: number; height: number; quality: number },
): Promise<File> {
  if (!width || !height) return file;
  const scale = Math.min(1, limit.width / width, limit.height / height);
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(width * scale));
  canvas.height = Math.max(1, Math.round(height * scale));
  const ctx = canvas.getContext('2d');
  if (!ctx) return file;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(source, 0, 0, canvas.width, canvas.height);

  let blob = await canvasToBlob(canvas, 'image/webp', limit.quality);
  if (blob?.type !== 'image/webp') {
    // Safari no exporta WebP. JPEG no guarda transparencia: el fondo saldría negro.
    if (hasTransparency(ctx)) return file;
    blob = await canvasToBlob(canvas, 'image/jpeg', limit.quality);
  }
  if (!blob) return file;
  // Un HEIC siempre se cambia: es posible que el servidor no lo pueda leer.
  if (!isHeic(file) && blob.size > file.size * MIN_SAVING) return file;

  const extension = blob.type === 'image/webp' ? 'webp' : 'jpg';
  return new File([blob], `${file.name.replace(/\.[^.]*$/, '') || 'imagen'}.${extension}`, {
    type: blob.type,
  });
}

function hasTransparency(ctx: CanvasRenderingContext2D): boolean {
  const { data } = ctx.getImageData(0, 0, ctx.canvas.width, ctx.canvas.height);
  for (let i = 3; i < data.length; i += 4) {
    if (data[i] < 255) return true;
  }
  return false;
}
