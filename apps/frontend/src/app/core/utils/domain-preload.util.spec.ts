import { HttpClient, provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { Router } from '@angular/router';
import { environment } from '../../../environments/environment';
import { AppConfigService } from '../services/app-config.service';
import { ThemeService } from '../services/theme.service';
import { takeDomainPreload } from './domain-preload.util';

/**
 * Como cliente, quiero que la tienda pida su configuración mientras baja el
 * código, para verla antes; y si eso falla, que abra igual que siempre.
 */
describe('configuración adelantada del dominio', () => {
  const HOST = window.location.hostname;
  const URL = `${environment.apiUrl}/public/domains/resolve/${HOST}`;
  const page = window as unknown as { __vendixDomain?: { url: string; body: Promise<unknown> } };
  const tick = () => new Promise((resolve) => setTimeout(resolve));
  const domain = (store_name: string) => ({ success: true, data: { app: 'STORE_LANDING', store_name, domain_type: 'STORE' } });
  let api: HttpTestingController;
  let config: AppConfigService;

  beforeEach(() => {
    TestBed.configureTestingModule({
      providers: [
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: Router, useValue: { navigate: async () => true } },
        { provide: ThemeService, useValue: { transformBrandingFromApi: () => ({}) } },
      ],
    });
    expect(TestBed.inject(HttpClient)).toBeTruthy();
    api = TestBed.inject(HttpTestingController);
    config = TestBed.inject(AppConfigService);
  });
  afterEach(() => {
    delete page.__vendixDomain;
    for (const key of ['vendix_app_config', 'vendix_domain_app_type']) localStorage.removeItem(key);
    api.verify();
  });

  it('usa la respuesta adelantada y no repite la consulta', async () => {
    page.__vendixDomain = { url: URL, body: Promise.resolve(domain('Adelantada')) };
    expect((await config.setupConfig()).domainConfig.store_name).toBe('Adelantada');
  });

  it('si no se adelantó, falló o es de otra dirección, la pide como siempre', async () => {
    for (const early of [
      undefined,
      { url: URL, body: Promise.resolve(null) },
      { url: `${URL}-otra`, body: Promise.resolve(domain('Otra')) },
    ]) {
      page.__vendixDomain = early;
      const pending = config.setupConfig();
      await tick();
      api.expectOne(URL).flush(domain('Normal'));
      expect((await pending).domainConfig.store_name).toBe('Normal');
    }
  });

  it('se usa una sola vez: al reintentar se consulta de nuevo', async () => {
    page.__vendixDomain = { url: URL, body: Promise.resolve(domain('Adelantada')) };
    expect(await takeDomainPreload(URL)).toEqual(domain('Adelantada'));
    expect(await takeDomainPreload(URL)).toBeNull();
  });
});
