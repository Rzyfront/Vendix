import { TestBed } from '@angular/core/testing';
import { HttpClient } from '@angular/common/http';
import { Router, Routes } from '@angular/router';
import { AppConfigService } from './app-config.service';
import { ThemeService } from './theme.service';
import { AppType } from '../models/environment.enum';
import { apiPartnerRoutes } from '../../routes/private/api_partner.routes';

/**
 * C1 (Vendix Factura API): a session stored in the partner app boots with its
 * own routes and lands on `/admin/merchants`; the organization and store
 * panels keep booting as before.
 */
describe('AppConfigService — admin environment routes', () => {
  let service: AppConfigService;

  const vendixDomain = {
    hostname: 'vendix.com',
    domainType: 'PRIMARY',
    environment: AppType.VENDIX_LANDING,
    customConfig: {},
    isVendixDomain: true,
    isMainVendixDomain: true,
  };

  function storeSession(env: string): void {
    localStorage.setItem('vendix_user_environment', env);
    localStorage.setItem(
      'vendix_auth_state',
      JSON.stringify({ user: { id: 1 }, tokens: { access_token: 'token' } }),
    );
  }

  beforeEach(() => {
    localStorage.removeItem('vendix_logged_out_recently');
    TestBed.configureTestingModule({
      providers: [
        AppConfigService,
        { provide: HttpClient, useValue: {} },
        { provide: Router, useValue: { navigate: async () => true } },
        {
          provide: ThemeService,
          useValue: { transformBrandingFromApi: () => ({}) },
        },
      ],
    });
    service = TestBed.inject(AppConfigService);
    spyOn(service as any, 'detectDomain').and.resolveTo({ ...vendixDomain });
  });

  afterEach(() => {
    localStorage.removeItem('vendix_user_environment');
    localStorage.removeItem('vendix_auth_state');
    localStorage.removeItem('vendix_app_config');
  });

  function rootRedirect(routes: Routes): string | undefined {
    const root = routes.find((r) => r.path === '' && r.redirectTo);
    const target = root?.redirectTo as string | (() => string) | undefined;
    return typeof target === 'function' ? target() : target;
  }

  async function lazyPrivate(routes: Routes): Promise<Routes> {
    const wrapper = routes.find((r) => r.path === '' && r.loadChildren);
    return (await (wrapper!.loadChildren as () => Promise<Routes>)()) as Routes;
  }

  it('boots the partner app with its own routes and lands on its merchants', async () => {
    storeSession('API_PARTNER_ADMIN');

    const config = await service.setupConfig();

    expect(config.environment).toBe(AppType.API_PARTNER_ADMIN);
    expect(rootRedirect(config.routes)).toBe('/admin/merchants');
    expect(await lazyPrivate(config.routes)).toBe(apiPartnerRoutes);
  });

  it('switching to the partner app rebuilds the routes for it', async () => {
    storeSession('ORG_ADMIN');
    const current = await service.setupConfig();

    const updated = service.updateEnvironmentForUser(current, 'API_PARTNER_ADMIN');

    expect(updated.environment).toBe(AppType.API_PARTNER_ADMIN);
    expect(rootRedirect(updated.routes)).toBe('/admin/merchants');
    expect(await lazyPrivate(updated.routes)).toBe(apiPartnerRoutes);
    expect(localStorage.getItem('vendix_user_environment')).toBe('API_PARTNER_ADMIN');
  });

  for (const env of ['ORG_ADMIN', 'STORE_ADMIN']) {
    it(`keeps booting ${env} on its dashboard`, async () => {
      storeSession(env);

      const config = await service.setupConfig();

      expect(config.environment).toBe(env as AppType);
      expect(rootRedirect(config.routes)).toBe('/admin/dashboard');
      expect(config.routes.some((r) => r.path === '' && r.loadChildren)).toBeTrue();
    });
  }

  it('QUI-1395: with a chosen home screen, the store root goes through /admin', async () => {
    storeSession('STORE_ADMIN');
    const { routes } = await service.setupConfig();
    const state = JSON.parse(localStorage.getItem('vendix_auth_state')!);
    state.user_settings = { config: { start_menu: { STORE_ADMIN: { home: '/admin/pos', favorites: [] } } } };
    localStorage.setItem('vendix_auth_state', JSON.stringify(state));

    // Chosen with the panel already open: no need to rebuild the routes.
    expect(rootRedirect(routes)).toBe('/admin');
  });

  it('ignores a stored partner app without a session', async () => {
    localStorage.setItem('vendix_user_environment', 'API_PARTNER_ADMIN');
    localStorage.removeItem('vendix_auth_state');

    const config = await service.setupConfig();

    expect(config.environment).toBe(AppType.VENDIX_LANDING);
  });
});
