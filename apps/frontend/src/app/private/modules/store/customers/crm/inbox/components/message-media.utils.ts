import { downloadBlob } from '../../../../../../../shared/utils/download-blob.util';
import type { CrmMessage, CrmMessageMedia } from '../crm-inbox.interface';

/** How the inbox shows a file (QUI-1524). */
export type MediaKind = 'image' | 'sticker' | 'video' | 'audio' | 'pdf' | 'document';

/** What the full-screen viewer opens. */
export interface MediaView {
  kind: 'image' | 'video' | 'pdf';
  url: string;
  name: string;
  poster: string | null;
}

const KIND_BY_TYPE: Record<string, MediaKind> = {
  image: 'image',
  sticker: 'sticker',
  video: 'video',
  audio: 'audio',
  voice: 'audio',
};

const KIND_LABELS: Record<MediaKind, string> = {
  image: 'Foto',
  sticker: 'Sticker',
  video: 'Video',
  audio: 'Audio',
  pdf: 'Documento',
  document: 'Documento',
};

const UNAVAILABLE_LABELS: Record<MediaKind, string> = {
  image: 'Foto no disponible',
  sticker: 'Sticker no disponible',
  video: 'Video no disponible',
  audio: 'Audio no disponible',
  pdf: 'Documento no disponible',
  document: 'Archivo no disponible',
};

const SPREADSHEETS = ['XLS', 'XLSX', 'CSV', 'ODS'];

export const mediaUnavailableLabel = (kind: MediaKind): string => UNAVAILABLE_LABELS[kind];

function extensionOf(name: string): string {
  return /\.([a-z0-9]{1,5})$/i.exec(name)?.[1].toLowerCase() ?? '';
}

/** Extension of the stored file; `bin` is what an unknown type is saved as. */
function storedExtension(url: string | null): string {
  const extension = extensionOf((url ?? '').split(/[?#]/)[0]);
  return extension === 'bin' ? '' : extension;
}

export function mediaKind(media: CrmMessageMedia): MediaKind {
  const byType = KIND_BY_TYPE[media.type ?? ''];
  if (byType) return byType;
  const mime = (media.mime ?? '').toLowerCase();
  if (!media.type) {
    const family = KIND_BY_TYPE[mime.split('/')[0]];
    if (family) return family;
  }
  const isPdf = mime ? mime.startsWith('application/pdf') : extensionOf(media.filename ?? '') === 'pdf';
  return isPdf ? 'pdf' : 'document';
}

/** Name on screen and of the downloaded file: «Foto.jpg» when it came without one. */
export function mediaName(media: CrmMessageMedia): string {
  if (media.filename) return media.filename;
  const extension = storedExtension(media.url);
  const label = KIND_LABELS[mediaKind(media)];
  return extension ? `${label}.${extension}` : label;
}

/** «PDF», «XLSX»…; empty when nothing tells the type. */
export function documentType(media: CrmMessageMedia): string {
  if (mediaKind(media) === 'pdf') return 'PDF';
  return (extensionOf(media.filename ?? '') || storedExtension(media.url)).toUpperCase();
}

export function documentIcon(media: CrmMessageMedia): string {
  const type = documentType(media);
  if (SPREADSHEETS.includes(type)) return 'file-spreadsheet';
  return ['PDF', 'DOC', 'DOCX', 'TXT', 'ODT'].includes(type) ? 'file-text' : 'file';
}

/** A sticker goes without a bubble, unless the message says something else. */
export function isStickerOnly(message: CrmMessage): boolean {
  return (
    !message.body &&
    !message.template_name &&
    !message.campaign &&
    message.media.length > 0 &&
    message.media.every((media) => media.type === 'sticker' && !!media.url && !media.error)
  );
}

/**
 * The API signs the URL again on every read. While it is the same file the
 * first URL stays, so a refresh of the chat neither reloads the photo nor
 * cuts the audio that is playing.
 */
export function keepSignedUrl(
  next: string | null,
  previous: string | null | undefined,
): string | null {
  const path = (url: string) => url.split('?')[0];
  return next && previous && path(next) === path(previous) ? previous : next;
}

/** `75.4` → `1:15`; unknown lengths (a stream) give `--:--`. */
export function clock(seconds: number | null): string {
  if (seconds === null || !Number.isFinite(seconds)) return '--:--';
  const total = Math.max(0, Math.floor(seconds));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
}

export type DownloadResult = 'saved' | 'opened' | 'blocked';

/**
 * Saves the file with its name. The storage is another origin, so the browser
 * ignores `download` on a link: the file is read first. When it cannot be read
 * it opens in a new window, to be saved from there.
 */
export async function downloadMedia(url: string, name: string): Promise<DownloadResult> {
  try {
    // `no-store`: the copy an <img> left in the cache has no CORS headers.
    const response = await fetch(url, { cache: 'no-store' });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    downloadBlob(await response.blob(), name);
    return 'saved';
  } catch {
    const opened = window.open(url, '_blank');
    if (!opened) return 'blocked';
    opened.opener = null;
    return 'opened';
  }
}

export const DOWNLOAD_NOTICES: Record<DownloadResult, string> = {
  saved: '',
  opened: 'El archivo se abrió en otra ventana: guárdalo desde ahí.',
  blocked: 'No se pudo descargar el archivo. Inténtalo de nuevo.',
};

let playing: HTMLAudioElement | null = null;

/** Only one audio sounds at a time, like in WhatsApp; `null` silences it. */
export function soundOnly(audio: HTMLAudioElement | null): void {
  if (playing && playing !== audio) playing.pause();
  playing = audio;
}
