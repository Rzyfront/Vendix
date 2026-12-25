import { DOCUMENT } from '@angular/common';
import {
  ApplicationConfig,
  inject,
  provideAppInitializer,
} from '@angular/core';
import {
  provideClientHydration,
  withEventReplay,
} from '@angular/platform-browser';
import {
  provideRouter,
  type CanActivateFn,
  type Routes,
} from '@angular/router';
import { baseAppProviders } from '../../app.config';
import { captureSignupAttribution } from '../../core/utils/signup-attribution';
import { provideMarketingPlansFromState } from './marketing-plans-state';

/**
 * SEO-TECH-11: cualquier enlace interno de la portada (`/pricing`,
 * `/auth/register`, una guía…) se abre con una carga completa. Así esa página
 * arranca con la entrada normal y su resolución de dominio, igual que si el
 * visitante hubiera entrado directo por esa URL.
 */
export const fullPageNavigation: CanActivateFn = (_route, state) => {
  inject(DOCUMENT).location.assign(state.url);
  return false;
};

export const marketingRoutes: Routes = [
  // El landing ya está en la plantilla raíz: `/` no monta nada más.
  { path: '', pathMatch: 'full', children: [] },
  { path: '**', canActivate: [fullPageNavigation], children: [] },
];

/**
 * SEO-TECH-11: arranque comercial del navegador para vendix.online/. Lo elige
 * `main.ts` solo cuando el HTML es el prerender de la portada. No espera la
 * resolución de dominio: el landing usa su marca por defecto, que es la misma
 * con la que se prerenderizó, y así el árbol coincide para hidratar.
 */
export const marketingClientConfig: ApplicationConfig = {
  providers: [
    ...baseAppProviders,
    provideRouter(marketingRoutes),
    provideClientHydration(withEventReplay()),
    provideMarketingPlansFromState(),
    // OPS-37: la fuente del alta (UTM y referrer) se guarda aquí también, porque
    // al pasar a /auth/register la URL ya no trae los UTM.
    provideAppInitializer(() => {
      const win = inject(DOCUMENT).defaultView;
      if (!win) return;
      try {
        captureSignupAttribution(win);
      } catch {
        /* la atribución es best-effort */
      }
    }),
  ],
};
