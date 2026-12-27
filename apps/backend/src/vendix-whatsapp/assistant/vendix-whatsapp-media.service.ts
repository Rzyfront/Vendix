import { Injectable } from '@nestjs/common';
import { MessagingService } from '../../messaging/messaging.service';
import { VendixWhatsappConfigService } from '../config/vendix-whatsapp-config.service';

const TIMEOUT_MS = 15_000;
/** Los archivos de WhatsApp solo viven en estos dominios de Meta. */
const META_HOSTS = ['fbsbx.com', 'fbcdn.net', 'whatsapp.net', 'facebook.com'];

export type AudioDownload =
  | { status: 'ok'; content: Buffer; mimetype: string }
  | { status: 'too_large' }
  | { status: 'unavailable' };

/** Audio que envió la persona. Se lee en memoria y nunca se guarda. */
@Injectable()
export class VendixWhatsappMediaService {
  constructor(
    private readonly config: VendixWhatsappConfigService,
    private readonly messaging: MessagingService,
  ) {}

  async downloadAudio(media_id: string, max_bytes: number): Promise<AudioDownload> {
    const { access_token, graph_version } = await this.config.runtime();
    // Fuera de producción no se habla con Meta.
    if (this.messaging.isDryRun() || !access_token || !/^\d{1,40}$/.test(media_id)) {
      return { status: 'unavailable' };
    }
    const get = (url: string) =>
      fetch(url, {
        headers: { Authorization: `Bearer ${access_token}` },
        signal: AbortSignal.timeout(TIMEOUT_MS),
        redirect: 'error',
      });
    try {
      const info = await get(`https://graph.facebook.com/${graph_version}/${media_id}`);
      if (!info.ok) return { status: 'unavailable' };
      const media = (await info.json()) as { url?: string; mime_type?: string; file_size?: number | string };
      if (Number(media.file_size ?? 0) > max_bytes) return { status: 'too_large' };
      if (!media.url || !isMetaUrl(media.url)) return { status: 'unavailable' };
      const file = await get(media.url);
      if (!file.ok) return { status: 'unavailable' };
      if (Number(file.headers.get('content-length') ?? 0) > max_bytes) return { status: 'too_large' };
      const content = Buffer.from(await file.arrayBuffer());
      if (content.length > max_bytes) return { status: 'too_large' };
      const mimetype = (media.mime_type ?? 'audio/ogg').split(';')[0].trim();
      return { status: 'ok', content, mimetype };
    } catch {
      return { status: 'unavailable' };
    }
  }
}

export function isMetaUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return (
      url.protocol === 'https:' &&
      META_HOSTS.some((host) => url.hostname === host || url.hostname.endsWith(`.${host}`))
    );
  } catch {
    return false;
  }
}
