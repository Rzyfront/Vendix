import { TestBed } from '@angular/core/testing';
import { HttpClient } from '@angular/common/http';
import { Router } from '@angular/router';
import { Location } from '@angular/common';
import { of } from 'rxjs';

import { EnvironmentSwitchService } from './environment-switch.service';
import { AuthFacade } from '../store/auth/auth.facade';
import { AuthService } from './auth.service';
import { AppConfigService } from './app-config.service';
import { RouteManagerService } from './route-manager.service';
import { registerStoreSwitchReset } from '../utils/store-scoped-cache';

/**
 * QUI-981: el cambio de entorno no debe volver a montar el <router-outlet>
 * mientras el árbol de rutas activo sigue siendo el del entorno anterior. Si lo
 * hace, el layout/página de organización se re-crea con el token de tienda y
 * llama /organization/* (403), y viceversa.
 */
describe('EnvironmentSwitchService (QUI-981)', () => {
  let service: EnvironmentSwitchService;
  let log: string[];
  let restoreAuthState: jasmine.Spy;
  let navigateResult: boolean;

  const storeConfig = { routes: [{ path: 'admin' }] } as any;

  beforeEach(() => {
    log = [];
    navigateResult = true;
    restoreAuthState = jasmine
      .createSpy('restoreAuthState')
      .and.callFake(() => log.push('restoreAuthState'));
    spyOn(localStorage, 'setItem');

    TestBed.configureTestingModule({
      providers: [
        EnvironmentSwitchService,
        { provide: HttpClient, useValue: {} },
        { provide: Location, useValue: {} },
        {
          provide: AuthFacade,
          useValue: { restoreAuthState, isAuthenticated: () => true },
        },
        { provide: AuthService, useValue: { getToken: () => 'org-token' } },
        {
          provide: AppConfigService,
          useValue: {
            setupConfig: async () => ({}),
            updateEnvironmentForUser: (_: unknown, env: string) => {
              log.push(`config:${env}`);
              return storeConfig;
            },
          },
        },
        {
          provide: RouteManagerService,
          useValue: {
            suspendOutlet: () => log.push('suspendOutlet'),
            replaceRoutes: (config: unknown) =>
              log.push(config === storeConfig ? 'replaceRoutes' : 'replaceRoutes:?'),
            resumeOutlet: () => log.push('resumeOutlet'),
            configureDynamicRoutes: () => log.push('configureDynamicRoutes'),
          },
        },
        {
          provide: Router,
          useValue: {
            navigate: async (commands: string[]) => {
              log.push(`navigate:${commands.join('/')}`);
              return navigateResult;
            },
          },
        },
      ],
    });
    service = TestBed.inject(EnvironmentSwitchService);
  });

  it('pide al servidor solo las tiendas a las que la persona puede entrar', () => {
    const get = jasmine.createSpy('get').and.returnValue(of({ data: [{ slug: 'norte', name: 'Norte' }] }));
    Object.assign(TestBed.inject(HttpClient), { get });
    let stores: unknown;
    service.listEnterableStores().subscribe((value) => (stores = value));
    expect(get.calls.mostRecent().args[0]).toMatch(/\/auth\/switch-environment\/stores$/);
    expect(stores).toEqual([{ slug: 'norte', name: 'Norte' }]);
  });

  function switchResponds(response: unknown): void {
    spyOn(service, 'switchToStore').and.returnValue(of(response as any));
  }

  const okResponse = {
    success: true,
    data: {
      user: { id: 1 },
      access_token: 'store-token',
      refresh_token: 'refresh',
      permissions: [],
      roles: [],
      updated_environment: 'STORE_ADMIN',
    },
  };

  it('keeps the outlet unmounted until the router is on the new environment routes', async () => {
    switchResponds(okResponse);

    await expectAsync(
      service.performEnvironmentSwitch('STORE_ADMIN', 'tienda-demo'),
    ).toBeResolvedTo(true);

    expect(log).toEqual([
      'suspendOutlet',
      'restoreAuthState',
      'config:STORE_ADMIN',
      'replaceRoutes',
      'navigate:/admin/dashboard',
      'resumeOutlet',
    ]);
  });

  // QUI-1021: module-level caches of the previous store are emptied once the
  // new session is in place, before the new environment's pages mount.
  it('empties the store-scoped caches right after installing the new session', async () => {
    const unregister = registerStoreSwitchReset(() => log.push('resetStoreCaches'));
    switchResponds(okResponse);

    try {
      await expectAsync(
        service.performEnvironmentSwitch('STORE_ADMIN', 'tienda-demo'),
      ).toBeResolvedTo(true);
    } finally {
      unregister();
    }

    expect(log).toEqual([
      'suspendOutlet',
      'restoreAuthState',
      'resetStoreCaches',
      'config:STORE_ADMIN',
      'replaceRoutes',
      'navigate:/admin/dashboard',
      'resumeOutlet',
    ]);
  });

  // K11: «Entrar al panel de aliado» must leave the session in the partner
  // app, so the reload boots with it and not with the sign-up ORG_ADMIN.
  it('switches to the partner app, stores it as the boot environment and opens its merchants', async () => {
    const http = TestBed.inject(HttpClient) as unknown as { post: jasmine.Spy };
    http.post = jasmine.createSpy('post').and.returnValue(
      of({
        success: true,
        data: { ...okResponse.data, updated_environment: 'API_PARTNER_ADMIN' },
      }),
    );

    await expectAsync(
      service.performEnvironmentSwitch('API_PARTNER_ADMIN'),
    ).toBeResolvedTo(true);

    expect(http.post).toHaveBeenCalledWith(
      jasmine.stringMatching(/\/auth\/switch-environment$/),
      { target_environment: 'API_PARTNER_ADMIN' },
    );
    expect(localStorage.setItem).toHaveBeenCalledWith(
      'vendix_user_environment',
      'API_PARTNER_ADMIN',
    );
    expect(log).toEqual([
      'suspendOutlet',
      'restoreAuthState',
      'config:API_PARTNER_ADMIN',
      'replaceRoutes',
      'navigate:/admin/merchants',
      'resumeOutlet',
    ]);
  });

  it('QUI-1395: entering a store opens the home screen the person chose', async () => {
    const state = { user_settings: { config: { start_menu: { STORE_ADMIN: { home: '/admin/pos' } } } } };
    spyOn(localStorage, 'getItem').and.returnValue(JSON.stringify(state));
    switchResponds(okResponse);

    await service.performEnvironmentSwitch('STORE_ADMIN', 'tienda-demo');
    expect(log).toContain('navigate:/admin');

    // A requested screen still wins.
    await service.performEnvironmentSwitch('STORE_ADMIN', 'tienda-demo', '/admin/fiscal');
    expect(log).toContain('navigate:/admin/fiscal');
  });

  it('keeps the organization switch as it was (same request, dashboard)', async () => {
    const http = TestBed.inject(HttpClient) as unknown as { post: jasmine.Spy };
    http.post = jasmine.createSpy('post').and.returnValue(
      of({
        success: true,
        data: { ...okResponse.data, updated_environment: 'ORG_ADMIN' },
      }),
    );

    await expectAsync(
      service.performEnvironmentSwitch('ORG_ADMIN'),
    ).toBeResolvedTo(true);

    expect(http.post).toHaveBeenCalledWith(
      jasmine.stringMatching(/\/auth\/switch-environment$/),
      { target_environment: 'ORG_ADMIN' },
    );
    expect(localStorage.setItem).toHaveBeenCalledWith(
      'vendix_user_environment',
      'ORG_ADMIN',
    );
    expect(log).toContain('config:ORG_ADMIN');
    expect(log).toContain('navigate:/admin/dashboard');
  });

  it('remounts the outlet when the switch fails after it was suspended', async () => {
    switchResponds(okResponse);
    restoreAuthState.and.throwError('boom');

    await expectAsync(
      service.performEnvironmentSwitch('STORE_ADMIN', 'tienda-demo'),
    ).toBeRejected();

    expect(log).toEqual(['suspendOutlet', 'resumeOutlet']);
  });

  it('does not touch the outlet or the session when the backend rejects the switch', async () => {
    switchResponds({ success: false, message: 'Forbidden' });

    await expectAsync(
      service.performEnvironmentSwitch('STORE_ADMIN', 'tienda-demo'),
    ).toBeRejected();

    expect(log).toEqual([]);
    expect(restoreAuthState).not.toHaveBeenCalled();
  });

  it('keeps the store-scoped caches when the backend rejects the switch', async () => {
    const reset = jasmine.createSpy('reset');
    const unregister = registerStoreSwitchReset(reset);
    switchResponds({ success: false, message: 'Forbidden' });

    try {
      await expectAsync(
        service.performEnvironmentSwitch('STORE_ADMIN', 'tienda-demo'),
      ).toBeRejected();
    } finally {
      unregister();
    }

    expect(reset).not.toHaveBeenCalled();
  });
});
