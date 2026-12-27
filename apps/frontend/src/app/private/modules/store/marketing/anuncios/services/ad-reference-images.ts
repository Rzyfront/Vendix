import { TimeoutError, firstValueFrom, timeout } from 'rxjs';
import { NETWORK_ERROR_MESSAGE } from '../../../../../../core/utils/api-error-handler';
import { ImageUploadService } from '../../../../../../shared/services/image-upload.service';
import { dataUrlToFile } from '../../../../../../shared/utils/data-url.util';
import { MarketingAdReferenceImageDto } from '../anuncios.interface';

/** Pasado este tiempo la foto se da por no subida: no deja el anuncio esperando. */
const UPLOAD_TIMEOUT_MS = 60_000;

/**
 * Imágenes de referencia listas para crear el anuncio. Las fotos que agregó la
 * persona suben antes, aligeradas, y viajan como clave; los QR van tal cual,
 * porque al aligerarlos podrían dejar de leerse.
 *
 * `uploaded` guarda la clave de cada foto: al reintentar no sube otra vez.
 */
export async function referenceImagesToSend(
  references: readonly MarketingAdReferenceImageDto[],
  uploader: ImageUploadService,
  uploaded: Map<string, string>,
): Promise<MarketingAdReferenceImageDto[]> {
  const ready: MarketingAdReferenceImageDto[] = [];
  for (const { image_url, image_base64, source_type, label } of references) {
    if (source_type !== 'uploaded' || !image_base64) {
      ready.push({ image_url, image_base64, source_type, label });
      continue;
    }
    const key = uploaded.get(image_base64) ?? (await upload(uploader, image_base64));
    uploaded.set(image_base64, key);
    ready.push({ image_url: key, source_type, label });
  }
  return ready;
}

async function upload(uploader: ImageUploadService, image: string): Promise<string> {
  try {
    const { key } = await firstValueFrom(
      uploader
        .uploadFile(dataUrlToFile(image, 'anuncio.jpg'), 'marketing_ads')
        .pipe(timeout(UPLOAD_TIMEOUT_MS)),
    );
    if (!key) throw new Error('No se pudo subir la foto. Inténtalo de nuevo.');
    return key;
  } catch (error) {
    throw error instanceof TimeoutError ? new Error(NETWORK_ERROR_MESSAGE) : error;
  }
}
