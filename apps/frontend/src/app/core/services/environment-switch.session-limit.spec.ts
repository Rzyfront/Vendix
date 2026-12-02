import { TestBed } from '@angular/core/testing';
import { HttpClient, HttpErrorResponse } from '@angular/common/http';
import { Router } from '@angular/router';
import { Location } from '@angular/common';
import { of, throwError } from 'rxjs';

import { EnvironmentSwitchService } from './environment-switch.service';
import { AuthFacade } from '../store/auth/auth.facade';
import { AuthService } from './auth.service';
import { AppConfigService } from './app-config.service';
import { RouteManagerService } from './route-manager.service';
import { SessionLimitPromptService } from './session-limit-prompt.service';
import { ToastService } from '../../shared/components/toast/toast.service';

/**
 * QUI-1093 — el owner que está en la app de organización y cambia a una
 * tienda con el cupo de sesiones lleno ve el aviso, elige la sesión a cerrar
 * y entra; quien no es owner ve el mensaje del límite y se queda donde está.
 */
describe('EnvironmentSwitchService — tope de sesiones del plan (QUI-1093)', () => {
  let service: EnvironmentSwitchService;
  let post: jasmine.Spy;
  let choose: jasmine.Spy;
  let toastError: jasmine.Spy;

  const sessions = [
    {
      id: 5,
      user_id: 2,
      user_name: 'Ana Caja',
      user_email: 'ana@tienda.co',
      device: 'Chrome · Windows',
      ip_address: null,
      last_activity: '2026-12-02T10:00:00Z',
    },
  ];

  const ownerError = new HttpErrorResponse({
    status: 409,
    error: {
      error_code: 'AUTH_SESSION_LIMIT_OWNER_001',
      message: 'Ya hay una sesión activa y el límite de tu plan es 1. ¿Quieres cerrarla para entrar?',
      details: { limit: 1, active_count: 1, sessions_to_close: 1, sessions },
    },
  });

  beforeEach(() => {
    post = jasmine.createSpy('post');
    choose = jasmine.createSpy('chooseSessionsToClose');
    toastError = jasmine.createSpy('error');

    TestBed.configureTestingModule({
      providers: [
        EnvironmentSwitchService,
        { provide: HttpClient, useValue: { post } },
        { provide: Location, useValue: {} },
        { provide: Router, useValue: {} },
        { provide: AuthFacade, useValue: {} },
        { provide: AuthService, useValue: { getToken: () => 'org-token' } },
        { provide: AppConfigService, useValue: {} },
        { provide: RouteManagerService, useValue: {} },
        { provide: SessionLimitPromptService, useValue: { chooseSessionsToClose: choose } },
        { provide: ToastService, useValue: { error: toastError } },
      ],
    });
    service = TestBed.inject(EnvironmentSwitchService);
  });

  it('el owner elige la sesión a cerrar y el cambio se repite cerrándola', async () => {
    post.and.returnValues(throwError(() => ownerError), of({ success: true, data: {} }));
    choose.and.resolveTo([5]);

    const result = await new Promise((resolve) =>
      service.switchToStore('impulsa').subscribe(resolve),
    );

    expect(choose).toHaveBeenCalledWith(
      jasmine.objectContaining({ sessionsToClose: 1, sessions }),
    );
    expect(post.calls.count()).toBe(2);
    expect(post.calls.argsFor(0)[1]).toEqual({
      target_environment: 'STORE_ADMIN',
      store_slug: 'impulsa',
    });
    expect(post.calls.argsFor(1)[1]).toEqual({
      target_environment: 'STORE_ADMIN',
      store_slug: 'impulsa',
      close_session_ids: [5],
    });
    expect(result).toEqual({ success: true, data: {} });
  });

  it('si el owner cancela, se queda en la organización sin error', async () => {
    post.and.returnValue(throwError(() => ownerError));
    choose.and.resolveTo(null);

    const switched = await service.performEnvironmentSwitch('STORE_ADMIN', 'impulsa');

    expect(switched).toBeFalse();
    expect(post.calls.count()).toBe(1);
    expect(toastError).not.toHaveBeenCalled();
  });

  it('quien no es owner ve el mensaje del límite y no puede cerrar sesiones', async () => {
    const message =
      'Ya hay 1 sesión activa en esta tienda y el límite de tu plan es 1. Pide al dueño de la tienda que cierre una sesión o intenta más tarde.';
    post.and.returnValue(
      throwError(
        () =>
          new HttpErrorResponse({
            status: 403,
            error: { error_code: 'AUTH_SESSION_LIMIT_001', message },
          }),
      ),
    );

    const switched = await service.performEnvironmentSwitch('STORE_ADMIN', 'impulsa');

    expect(switched).toBeFalse();
    expect(choose).not.toHaveBeenCalled();
    expect(toastError).toHaveBeenCalledWith(message, 'Límite de sesiones');
  });
});
