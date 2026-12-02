/** Resultado de leer el enlace de un bloque `video`. */
export type VideoEmbed =
  | { provider: 'youtube' | 'vimeo'; embedUrl: string }
  | { provider: 'link'; url: string };

const YOUTUBE_ID = /^[A-Za-z0-9_-]{6,20}$/;
const VIMEO_ID = /^\d{1,12}$/;

/**
 * Lee el enlace de un video: YouTube y Vimeo se incrustan (siempre desde los
 * dos hosts de incrustación fijos de abajo, nunca desde la URL recibida);
 * cualquier otro https queda como enlace; lo demás no se pinta (`null`).
 */
export function parseVideoEmbed(input: string | null | undefined): VideoEmbed | null {
  const raw = typeof input === 'string' ? input.trim() : '';
  if (!raw) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:') return null;
  const host = url.hostname.toLowerCase().replace(/^www\./, '');
  const parts = url.pathname.split('/').filter(Boolean);

  let youtubeId: string | null = null;
  if (host === 'youtube.com' || host === 'm.youtube.com' || host === 'youtube-nocookie.com') {
    if (parts[0] === 'watch') youtubeId = url.searchParams.get('v');
    else if (parts[0] === 'shorts' || parts[0] === 'embed') youtubeId = parts[1] ?? null;
  } else if (host === 'youtu.be') {
    youtubeId = parts[0] ?? null;
  }
  if (youtubeId && YOUTUBE_ID.test(youtubeId)) {
    return { provider: 'youtube', embedUrl: `https://www.youtube-nocookie.com/embed/${youtubeId}` };
  }

  let vimeoId: string | null = null;
  if (host === 'vimeo.com') vimeoId = parts[0] ?? null;
  else if (host === 'player.vimeo.com' && parts[0] === 'video') vimeoId = parts[1] ?? null;
  if (vimeoId && VIMEO_ID.test(vimeoId)) {
    return { provider: 'vimeo', embedUrl: `https://player.vimeo.com/video/${vimeoId}` };
  }

  return { provider: 'link', url: url.toString() };
}
