import { Routes } from '@angular/router';
import { pricingRoutes } from '../../public/pricing/pricing.routes';
import {
  PUBLISHED_SECTOR_GUIDES,
  ROUTED_SECTOR_GUIDES,
} from '../../public/landing/guides/sector-guides.config';
import { SECTOR_PAGES_ENABLED, SECTOR_PAGE_PATHS } from '../../public/sectors/sector-pages.config';
import { IMPLEMENTATION_PAGE_ENABLED } from '../../public/implementation/implementation-page.config';
import {
  COMPARISON_PAGE_ENABLED,
  COMPARISON_PAGE_PATH,
} from '../../public/comparisons/comparison-page.config';
import {
  MARGIN_CALCULATOR_ENABLED,
  MARGIN_CALCULATOR_PATH,
} from '../../public/tools/margin-calculator/margin-calculator-page.config';

// SEO-OPS-36: en producción solo las guías publicadas (PUBLISHED_SECTOR_GUIDES); en
// vista previa, las siete. /guias ya es prefijo de la app en la función de CloudFront.
const sectorGuideRoutes: Routes = ROUTED_SECTOR_GUIDES.map((guideKey) => ({
  path: `guias/${guideKey}`,
  loadComponent: () =>
    import('../../public/landing/guides/sector-guide.component').then(
      (c) => c.SectorGuideComponent,
    ),
  data: { guideKey },
}));

// SEO-OPS-17 / SEO-TECH-08: páginas de sector desde la plantilla. Solo existen con el
// interruptor encendido (encendido en producción desde el 17-nov-2026). Al publicar una, agregarla a MARKETING_PAGES
// de infra/cloudfront/spa-rewrite.js, al sitemap del backend y al smoke SEO.
const sectorPageRoutes: Routes = SECTOR_PAGES_ENABLED
  ? SECTOR_PAGE_PATHS.map((path) => ({
      path,
      loadComponent: () =>
        import('../../public/sectors/sector-page.component').then((c) => c.SectorPageComponent),
      data: { sectorPath: path },
    }))
  : [];

// SEO-OPS-19: la ruta solo existe con el interruptor encendido (encendido en producción desde el 17-nov-2026).
const implementationRoutes: Routes = IMPLEMENTATION_PAGE_ENABLED
  ? [
      {
        path: 'implementacion',
        loadComponent: () =>
          import('../../public/implementation/implementation-page.component').then(
            (c) => c.ImplementationPageComponent,
          ),
      },
    ]
  : [];

// SEO-OPS-30: comparativa de POS; apagada en producción hasta la revisión legal y la firma.
const comparisonRoutes: Routes = COMPARISON_PAGE_ENABLED
  ? [
      {
        path: COMPARISON_PAGE_PATH,
        loadComponent: () =>
          import('../../public/comparisons/comparison-page.component').then(
            (c) => c.ComparisonPageComponent,
          ),
      },
    ]
  : [];

// SEO-TECH-19: calculadora de margen; apagada en producción hasta la revisión del contador.
const marginCalculatorRoutes: Routes = MARGIN_CALCULATOR_ENABLED
  ? [
      {
        path: MARGIN_CALCULATOR_PATH,
        loadComponent: () =>
          import('../../public/tools/margin-calculator/margin-calculator-page.component').then(
            (c) => c.MarginCalculatorPageComponent,
          ),
      },
    ]
  : [];

// SEO-OPS-33: página piloto de talleres (sin indexar). CloudFront la sirve con la shell noindex.
const workshopPilotRoutes: Routes = [
  {
    path: 'sectores/talleres-mecanicos',
    loadComponent: () =>
      import('../../public/workshop-pilot/workshop-pilot-page.component').then(
        (c) => c.WorkshopPilotPageComponent,
      ),
  },
];

export const vendixLandingPublicRoutes: Routes = [
  ...sectorGuideRoutes,
  ...sectorPageRoutes,
  ...implementationRoutes,
  ...comparisonRoutes,
  ...marginCalculatorRoutes,
  ...workshopPilotRoutes,
  {
    path: '',
    loadComponent: () =>
      import(
        '../../public/landing/vendix-landing/vendix-landing.component'
      ).then((c) => c.VendixLandingComponent),
  },
  // Help Center — public entry point for unauthenticated visitors
  // who need help. The CTA inside links to /pqr which opens the
  // public PQRS submission form. The /pqr routes are mounted
  // further down in this same file.
  {
    path: 'ayuda',
    loadComponent: () =>
      import(
        '../../public/landing/help-center/help-center.component'
      ).then((c) => c.HelpCenterComponent),
  },
  // PQR (Peticiones, Quejas y Reclamos) — canal público centralizado
  // para atención al cliente. El link en el footer del landing apunta
  // a /pqr; las rutas thank-you y track también son públicas (sin
  // auth) para que el cliente pueda consultar el estado con su número
  // de ticket. Reutilizamos los componentes del ecommerces porque
  // son standalone y la lógica es idéntica (form + redirect).
  {
    path: 'pqr',
    loadComponent: () =>
      import(
        '../../public/ecommerce/pages/pqr/pqr-submit.component'
      ).then((c) => c.PqrSubmitComponent),
  },
  {
    path: 'pqr/gracias/:ticket_number',
    loadComponent: () =>
      import(
        '../../public/ecommerce/pages/pqr/pqr-thank-you.component'
      ).then((c) => c.PqrThankYouComponent),
  },
  {
    path: 'pqr/consultar',
    loadComponent: () =>
      import(
        '../../public/ecommerce/pages/pqr/pqr-track.component'
      ).then((c) => c.PqrTrackComponent),
  },
  {
    path: 'pqr/consultar/:ticket_number',
    loadComponent: () =>
      import(
        '../../public/ecommerce/pages/pqr/pqr-track.component'
      ).then((c) => c.PqrTrackComponent),
  },
  // Páginas legales públicas enlazadas desde el footer del landing.
  // Un único visor genérico renderiza la versión activa del documento según
  // data.documentType. El checkout linkea a /legal/terminos#pagos-y-reembolsos.
  {
    path: 'legal/terminos',
    loadComponent: () =>
      import(
        '../../public/legal/document-viewer/legal-document-viewer.component'
      ).then((m) => m.LegalDocumentViewerComponent),
    data: { documentType: 'TERMS_OF_SERVICE' },
  },
  {
    path: 'legal/privacidad',
    loadComponent: () =>
      import(
        '../../public/legal/document-viewer/legal-document-viewer.component'
      ).then((m) => m.LegalDocumentViewerComponent),
    data: { documentType: 'PRIVACY_POLICY' },
  },
  {
    path: 'legal/cookies',
    loadComponent: () =>
      import(
        '../../public/legal/document-viewer/legal-document-viewer.component'
      ).then((m) => m.LegalDocumentViewerComponent),
    data: { documentType: 'COOKIES_POLICY' },
  },
  ...pricingRoutes,
];

/**
 * SEO-TECH-02: páginas comerciales que el build marketing-preview prerenderiza además de
 * la portada (apps/frontend/prerender-routes.marketing.txt). CloudFront las sirve desde
 * marketing/<ruta>/index.html solo en vendix.online (infra/cloudfront/spa-rewrite.js).
 */
export const MARKETING_PRERENDERED_PATHS: readonly string[] = [
  'pricing',
  'soluciones/software-pos',
  'sectores/restaurantes',
  'implementacion',
  'migracion',
  // SEO-TECH-04 (resto, 23-dic-2026): la comparativa y las guías publicadas también salen
  // prerenderizadas. Las guías no se repiten a mano: salen de PUBLISHED_SECTOR_GUIDES.
  'comparativas/software-pos-colombia',
  ...PUBLISHED_SECTOR_GUIDES.map((key) => `guias/${key}`),
  // SEO-TECH-19: calculadora de margen publicada (= MARGIN_CALCULATOR_PATH; literal para el test de sincronía).
  'herramientas/calculadora-de-margen',
];

/** Las mismas rutas de la app para esas páginas (componentes reales y sus interruptores). */
export const marketingPrerenderedRoutes: Routes = vendixLandingPublicRoutes.filter(
  (route) => typeof route.path === 'string' && MARKETING_PRERENDERED_PATHS.includes(route.path),
);

