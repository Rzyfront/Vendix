import type { SectorGuide } from './sector-guides.content';
import {
  VENDIX_ORGANIZATION_ID,
  VENDIX_ORIGIN,
} from '../vendix-landing/vendix-landing-structured-data';

/** Id del bloque JSON-LD de la guía en el <head> (uno por página). */
export const GUIDE_JSON_LD_ID = 'vendix-guide-jsonld';

/**
 * JSON-LD de una guía publicada: solo Article. Autor y editor son la organización que declara
 * la portada, con su mismo `@id` fijo (también en vendix.com) y con nombre, porque la guía no
 * trae la ficha completa. El video no se declara: la guía muestra una miniatura que abre
 * YouTube, y Google pide que el video declarado se pueda ver en la propia página.
 * Solo se publica en el host comercial (`origin` de marketingOrigin); en tiendas no hay JSON-LD.
 */
export function buildGuideJsonLd(
  guide: SectorGuide,
  guideKey: string,
  origin: string,
): Record<string, unknown> {
  const url = `${origin}/guias/${guideKey}`;
  const organization = {
    '@type': 'Organization',
    '@id': VENDIX_ORGANIZATION_ID,
    name: 'Vendix',
    url: `${VENDIX_ORIGIN}/`,
  };
  return {
    '@context': 'https://schema.org',
    '@type': 'Article',
    '@id': `${url}#article`,
    headline: guide.title,
    description: guide.description,
    inLanguage: 'es-CO',
    // La misma imagen de marca del og:image; la Prueba de resultados enriquecidos la marca como faltante.
    image: `${VENDIX_ORIGIN}/og-image.png`,
    url,
    mainEntityOfPage: url,
    author: organization,
    publisher: organization,
  };
}
