import { environment } from '../../../environments/environment';

/**
 * SEO-OPS-30: interruptor de la ruta /comparativas/software-pos-colombia.
 * Publicada: revisión legal y aprobación de Adel Toro el 3-dic-2026 (Ley 256 de 1996,
 * art. 13; Ley 1480 de 2011, arts. 29-30). La ruta está en MARKETING_PAGES de
 * infra/cloudfront/spa-rewrite.js, en el sitemap del backend y en el smoke SEO.
 * Mantenimiento: revalidar los precios en las webs oficiales cada vez que se toque la tabla
 * y actualizar COMPARISON_PRICES_CHECKED_AT.
 */
export const COMPARISON_PAGE_ENABLED = environment.comparisonPageEnabled;

/** Aprobada el 3-dic-2026: indexable, con canonical propio y sin rótulo de borrador. */
export const COMPARISON_PAGE_INDEXABLE = true;

export const COMPARISON_PAGE_PATH = 'comparativas/software-pos-colombia';

/** Fecha de la última revalidación en las webs oficiales (evidencias/OPS-30-revalidacion-precios-2026-12-03.md). */
export const COMPARISON_PRICES_CHECKED_AT = '2026-12-03';
