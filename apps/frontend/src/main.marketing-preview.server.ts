import { registerLocaleData } from '@angular/common';
import localeEsCO from '@angular/common/locales/es-CO';
import localeEsCOExtra from '@angular/common/locales/extra/es-CO';
import { ApplicationConfig, inject, PlatformRef, provideAppInitializer, TransferState } from '@angular/core';
import { bootstrapApplication, provideClientHydration, withEventReplay } from '@angular/platform-browser';
import { provideRouter } from '@angular/router';
import { INITIAL_CONFIG } from '@angular/platform-server';
import { provideServerRendering, RenderMode, withRoutes } from '@angular/ssr';
import { of } from 'rxjs';
import { baseAppProviders } from './app/app.config';
import { MarketingRootComponent } from './app/public/landing/marketing-root.component';
import { MarketingPagesRootComponent } from './app/public/landing/marketing-pages-root.component';
import { marketingPrerenderedRoutes } from './app/routes/public/vendix_landing.public.routes';
import { MARKETING_PLANS_KEY } from './app/public/landing/marketing-plans-state';
import { VENDIX_JSONLD_IN_SERVER_RENDER } from './app/public/landing/vendix-landing/vendix-landing-structured-data';
import { PublicPlansService } from './app/public/pricing/services/public-plans.service';
import { environment } from './environments/environment';
import { loadMarketingPreviewPlans } from './marketing-preview-plans';

registerLocaleData(localeEsCO, 'es-CO', localeEsCOExtra);

// Build-only entry. Never used by main.server.ts or the shared neutral shell.
// SEO-TECH-11: renderiza la misma raíz que arranca el navegador en vendix.online/
// (MarketingRootComponent), para que el cliente hidrate este HTML.

/**
 * SEO-TECH-02: ruta que se está prerenderizando. La portada (`/`) usa la raíz que el
 * navegador hidrata (TECH-11); las demás páginas comerciales usan una raíz con router.
 */
function prerenderPath(context?: { platformRef?: unknown }): string {
  try {
    const platform = context?.platformRef as PlatformRef | undefined;
    const url = platform?.injector.get(INITIAL_CONFIG, null)?.url;
    return url ? new URL(url, 'http://localhost').pathname : '/';
  } catch {
    return '/';
  }
}

export default async (context?: { platformRef?: unknown }) => {
  // Reject before Angular starts; serialization hooks deliberately swallow exceptions.
  const plans = await loadMarketingPreviewPlans(environment.apiUrl);
  // Mismos proveedores base y la misma hidratación que el arranque comercial del
  // navegador (marketing-client.config.ts), sin el APP_INITIALIZER de dominio.
  const config: ApplicationConfig = {
    providers: [
      ...baseAppProviders,
      provideClientHydration(withEventReplay()),
      provideRouter([
        { path: '', pathMatch: 'full', children: [] },
        // Sin comodín: solo se prerenderizan las rutas de prerender-routes.marketing.txt, y el
        // router del servidor debe tener par en withRoutes para cada ruta (revisión r1 de #1924).
        ...marketingPrerenderedRoutes,
      ]),
      provideServerRendering(
        withRoutes([
          { path: '', renderMode: RenderMode.Prerender },
          ...marketingPrerenderedRoutes.map((route) => ({
            path: route.path as string,
            renderMode: RenderMode.Prerender as const,
          })),
        ]),
      ),
      { provide: PublicPlansService, useValue: { list$: of(plans) } },
      // SEO-TECH-11: los mismos planes viajan en el ng-state para el primer render del cliente.
      provideAppInitializer(() => inject(TransferState).set(MARKETING_PLANS_KEY, plans)),
      // Solo esta entrada: el HTML de la portada (vendix.online/) lleva el JSON-LD en estático.
      { provide: VENDIX_JSONLD_IN_SERVER_RENDER, useValue: true },
    ],
  };
  const root = prerenderPath(context) === '/' ? MarketingRootComponent : MarketingPagesRootComponent;
  return bootstrapApplication(
    root,
    config,
    context as Parameters<typeof bootstrapApplication>[2],
  );
};
