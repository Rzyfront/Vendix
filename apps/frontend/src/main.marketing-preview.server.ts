import { registerLocaleData } from '@angular/common';
import localeEsCO from '@angular/common/locales/es-CO';
import localeEsCOExtra from '@angular/common/locales/extra/es-CO';
import { ApplicationConfig, inject, provideAppInitializer, TransferState } from '@angular/core';
import { bootstrapApplication, provideClientHydration, withEventReplay } from '@angular/platform-browser';
import { provideRouter } from '@angular/router';
import { provideServerRendering, RenderMode, withRoutes } from '@angular/ssr';
import { of } from 'rxjs';
import { baseAppProviders } from './app/app.config';
import { MarketingRootComponent } from './app/public/landing/marketing-root.component';
import { MARKETING_PLANS_KEY } from './app/public/landing/marketing-plans-state';
import { VENDIX_JSONLD_IN_SERVER_RENDER } from './app/public/landing/vendix-landing/vendix-landing-structured-data';
import { PublicPlansService } from './app/public/pricing/services/public-plans.service';
import { environment } from './environments/environment';
import { loadMarketingPreviewPlans } from './marketing-preview-plans';

registerLocaleData(localeEsCO, 'es-CO', localeEsCOExtra);

// Build-only entry. Never used by main.server.ts or the shared neutral shell.
// SEO-TECH-11: renderiza la misma raíz que arranca el navegador en vendix.online/
// (MarketingRootComponent), para que el cliente hidrate este HTML.

export default async (context?: { platformRef?: unknown }) => {
  // Reject before Angular starts; serialization hooks deliberately swallow exceptions.
  const plans = await loadMarketingPreviewPlans(environment.apiUrl);
  // Mismos proveedores base y la misma hidratación que el arranque comercial del
  // navegador (marketing-client.config.ts), sin el APP_INITIALIZER de dominio.
  const config: ApplicationConfig = {
    providers: [
      ...baseAppProviders,
      provideClientHydration(withEventReplay()),
      provideRouter([{ path: '', pathMatch: 'full', children: [] }]),
      provideServerRendering(withRoutes([{ path: '', renderMode: RenderMode.Prerender }])),
      { provide: PublicPlansService, useValue: { list$: of(plans) } },
      // SEO-TECH-11: los mismos planes viajan en el ng-state para el primer render del cliente.
      provideAppInitializer(() => inject(TransferState).set(MARKETING_PLANS_KEY, plans)),
      // Solo esta entrada: el HTML de la portada (vendix.online/) lleva el JSON-LD en estático.
      { provide: VENDIX_JSONLD_IN_SERVER_RENDER, useValue: true },
    ],
  };
  return bootstrapApplication(
    MarketingRootComponent,
    config,
    context as Parameters<typeof bootstrapApplication>[2],
  );
};
