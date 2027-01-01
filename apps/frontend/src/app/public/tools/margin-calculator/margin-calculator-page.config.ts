import { environment } from '../../../../environments/environment';

/**
 * SEO-TECH-19: interruptor de la ruta /herramientas/calculadora-de-margen.
 * Encendida e indexable tras validar los 10 casos de la hoja de revisión. La ruta está en
 * MARKETING_PAGES y MARKETING_PRERENDERED de infra/cloudfront/spa-rewrite.js (y sus casos de
 * apply-spa-rewrite.sh), en el sitemap del backend, en el prerender y en el smoke SEO.
 */
export const MARGIN_CALCULATOR_ENABLED = environment.marginCalculatorEnabled;

/** Con false la página es noindex y muestra el rótulo de borrador. */
export const MARGIN_CALCULATOR_INDEXABLE = true;

export const MARGIN_CALCULATOR_PATH = 'herramientas/calculadora-de-margen';
