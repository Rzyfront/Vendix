import { ActivatedRouteSnapshot } from '@angular/router';
import { vendixLandingPublicRoutes } from '../../routes/public/vendix_landing.public.routes';
import { isMarketingSurface } from './marketing-surface.util';

const at = (routeConfig: unknown) =>
  ({ firstChild: { routeConfig } }) as unknown as ActivatedRouteSnapshot;

/** QUI-1340: la página comercial de Vendix queda fuera del rediseño. */
describe('isMarketingSurface (QUI-1340)', () => {
  it('reconoce una página comercial', () => {
    const home = vendixLandingPublicRoutes.find((route) => !!route.loadComponent);
    expect(home).toBeDefined();
    expect(isMarketingSurface(at({ ...home }))).toBeTrue();
  });

  it('no marca un panel ni una ruta vacía', () => {
    expect(isMarketingSurface(at({ path: 'admin', loadComponent: () => null }))).toBeFalse();
    expect(isMarketingSurface({ firstChild: null } as unknown as ActivatedRouteSnapshot)).toBeFalse();
  });
});
