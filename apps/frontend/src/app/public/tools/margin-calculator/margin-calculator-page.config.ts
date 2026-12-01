import { environment } from '../../../../environments/environment';

/**
 * SEO-TECH-19: interruptor de la ruta /herramientas/calculadora-de-margen.
 * Apagado en producción. Antes de encenderlo:
 * 1. Revisión del contador: tarifas de TARIFAS_IMPUESTO, fórmulas y textos de la página.
 * 2. Pasar MARGIN_CALCULATOR_INDEXABLE a true y agregar la ruta a MARKETING_PAGES de
 *    infra/cloudfront/spa-rewrite.js, al sitemap del backend y al smoke SEO.
 */
export const MARGIN_CALCULATOR_ENABLED = environment.marginCalculatorEnabled;

/** Mientras no haya revisión del contador, la vista previa es noindex y muestra el rótulo de borrador. */
export const MARGIN_CALCULATOR_INDEXABLE = false;

export const MARGIN_CALCULATOR_PATH = 'herramientas/calculadora-de-margen';
