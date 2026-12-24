import type { SectorGuide } from './sector-guides.content';

/** Id del bloque JSON-LD de la guía en el <head> (uno por página). */
export const GUIDE_JSON_LD_ID = 'vendix-guide-jsonld';

/**
 * JSON-LD de una guía publicada: Article (autor y editor = la organización Vendix, la misma
 * `@id` que declara la portada) y, si la guía trae video, su VideoObject. Solo se publica en
 * el host comercial (`origin` de marketingOrigin); en tiendas y dominios propios no hay JSON-LD.
 */
export function buildGuideJsonLd(
  guide: SectorGuide,
  guideKey: string,
  origin: string,
): Record<string, unknown> {
  const url = `${origin}/guias/${guideKey}`;
  const organization = { '@id': `${origin}/#organization` };
  const article: Record<string, unknown> = {
    '@type': 'Article',
    '@id': `${url}#article`,
    headline: guide.title,
    description: guide.description,
    inLanguage: 'es-CO',
    url,
    mainEntityOfPage: url,
    author: organization,
    publisher: organization,
  };
  const graph: Record<string, unknown>[] = [article];
  if (guide.video) {
    const { youtubeId, title, caption, uploadDate, durationSeconds } = guide.video;
    const videoId = `${url}#video`;
    article['video'] = { '@id': videoId };
    graph.push({
      '@type': 'VideoObject',
      '@id': videoId,
      name: title,
      description: caption,
      thumbnailUrl: `https://i.ytimg.com/vi/${youtubeId}/hqdefault.jpg`,
      uploadDate,
      duration: `PT${Math.floor(durationSeconds / 60)}M${durationSeconds % 60}S`,
      embedUrl: `https://www.youtube.com/embed/${youtubeId}`,
      contentUrl: `https://www.youtube.com/watch?v=${youtubeId}`,
      inLanguage: 'es-CO',
      publisher: organization,
    });
  }
  return { '@context': 'https://schema.org', '@graph': graph };
}
