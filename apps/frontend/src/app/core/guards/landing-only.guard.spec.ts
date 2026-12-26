import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Router, RouterStateSnapshot, UrlTree, provideRouter } from '@angular/router';
import { firstValueFrom } from 'rxjs';
import { ConfigFacade } from '../store/config/config.facade';
import { PlanIntentRedirectService } from '../services/plan-intent-redirect.service';
import { LandingOnlyGuard } from './landing-only.guard';

describe('LandingOnlyGuard', () => {
  let environment: string | undefined;
  let resumeFromLink: jasmine.Spy;

  const canOpen = async (url = '/auth/login') => {
    const guard = TestBed.inject(LandingOnlyGuard);
    return firstValueFrom(
      guard.canActivate({} as never, { url } as RouterStateSnapshot),
    );
  };

  beforeEach(() => {
    resumeFromLink = jasmine.createSpy('resumeFromLink').and.returnValue(true);
    TestBed.configureTestingModule({
      providers: [
        { provide: PlanIntentRedirectService, useValue: { resumeFromLink } },
        provideZonelessChangeDetection(),
        provideRouter([]),
        {
          provide: ConfigFacade,
          useValue: {
            getCurrentConfig: () => ({ domainConfig: { environment } }),
          },
        },
      ],
    });
  });

  it('abre el login en el inicio de tienda (STORE_HOME, apps-module Fase 5)', async () => {
    environment = 'STORE_HOME';
    expect(await canOpen()).toBeTrue();
  });

  it('sigue abriendo el login en los contextos landing de hoy', async () => {
    for (const env of ['VENDIX_LANDING', 'ORG_LANDING', 'STORE_LANDING']) {
      environment = env;
      expect(await canOpen()).withContext(env).toBeTrue();
    }
  });

  it('sigue llevando a / desde el admin y la tienda en línea', async () => {
    const router = TestBed.inject(Router);
    for (const env of ['STORE_ADMIN', 'STORE_ECOMMERCE', 'STORE_PRODUCT_PAGE']) {
      environment = env;
      const result = await canOpen();
      expect(result instanceof UrlTree).withContext(env).toBeTrue();
      expect(router.serializeUrl(result as UrlTree)).withContext(env).toBe('/');
    }
  });

  it('conectar una IA abre también con la sesión del panel ya iniciada (QUI-1385)', async () => {
    environment = 'STORE_ADMIN';
    expect(await canOpen('/auth/conectar-ia/abc')).toBeTrue();
  });

  it('enlace del recordatorio con sesión de admin abierta: guarda el plan para abrir su compra', async () => {
    environment = 'STORE_ADMIN';
    const guard = TestBed.inject(LandingOnlyGuard);
    const params = new Map([
      ['plan', 'emprendedor'],
      ['cycle', 'annual'],
    ]);
    const queryParamMap = { get: (k: string) => params.get(k) ?? null };
    const result = await firstValueFrom(
      guard.canActivate(
        { queryParamMap } as never,
        { url: '/auth/login?plan=emprendedor&cycle=annual' } as RouterStateSnapshot,
      ),
    );
    expect(result instanceof UrlTree).toBeTrue();
    expect(resumeFromLink).toHaveBeenCalledWith(queryParamMap);
  });

  it('no toca el plan en otras rutas de auth ni en contextos landing', async () => {
    environment = 'STORE_ADMIN';
    await canOpen('/auth/register?plan=emprendedor');
    environment = 'VENDIX_LANDING';
    await canOpen('/auth/login?plan=emprendedor');
    expect(resumeFromLink).not.toHaveBeenCalled();
  });
});
