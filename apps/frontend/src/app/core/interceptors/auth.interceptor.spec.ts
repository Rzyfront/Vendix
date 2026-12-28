import { TestBed } from '@angular/core/testing';
import {
  HttpTestingController,
  provideHttpClientTesting,
} from '@angular/common/http/testing';
import {
  HttpClient,
  HttpErrorResponse,
  provideHttpClient,
  withInterceptors,
} from '@angular/common/http';
import { type Action, Store } from '@ngrx/store';
import { of, throwError as rxjsThrowError } from 'rxjs';
import {
  __resetAuthInterceptorForTests,
  authInterceptorFn,
} from './auth.interceptor';
import { AuthService } from '../services/auth.service';
import { SessionService } from '../services/session.service';
import { authReducer, initialAuthState } from '../store/auth/auth.reducer';
import { environment } from '../../../environments/environment';
import { PLATFORM_ID, signal } from '@angular/core';
import { IN_BUILDER_PREVIEW_FRAME } from '../utils/builder-preview-frame.util';

/**
 * Base URL the interceptor's URL guard checks against. All API specs
 * build their request URLs from this constant so they match the guard;
 * the one non-API spec uses a URL that does NOT start with it on
 * purpose (the guard must skip it).
 */
const API = environment.apiUrl;

describe('authInterceptorFn', () => {
  let httpMock: HttpTestingController;
  let httpClient: HttpClient;
  let authServiceSpy: jasmine.SpyObj<AuthService>;
  /** QUI-1091: whether the interceptor runs inside a builder preview frame. */
  let inPreviewFrame = false;
  const authState = signal(initialAuthState);
  let sessionServiceSpy: jasmine.SpyObj<SessionService> & {
    isTerminating: ReturnType<typeof signal<boolean>>;
  };

  beforeEach(() => {
    const authSpy = jasmine.createSpyObj('AuthService', [
      'getToken',
      'refreshToken',
      'logout',
    ]);
    const sessionSpy = jasmine.createSpyObj('SessionService', [
      'terminateSession',
    ]);
    // isTerminating is a signal in SessionService — mock as such.
    (sessionSpy as any).isTerminating = signal(false);

    TestBed.configureTestingModule({
      providers: [
        provideHttpClient(withInterceptors([authInterceptorFn])),
        provideHttpClientTesting(),
        { provide: AuthService, useValue: authSpy },
        { provide: SessionService, useValue: sessionSpy },
        { provide: PLATFORM_ID, useValue: 'browser' },
        {
          provide: Store,
          useValue: {
            selectSignal: () => () => authState().store_settings,
            dispatch: (action: Action) => authState.update((state) => authReducer(state, action)),
          },
        },
        { provide: IN_BUILDER_PREVIEW_FRAME, useValue: () => inPreviewFrame },
      ],
    });

    httpMock = TestBed.inject(HttpTestingController);
    httpClient = TestBed.inject(HttpClient);
    authServiceSpy = TestBed.inject(AuthService) as jasmine.SpyObj<AuthService>;
    sessionServiceSpy = TestBed.inject(
      SessionService,
    ) as jasmine.SpyObj<SessionService> & {
      isTerminating: ReturnType<typeof signal<boolean>>;
    };
  });

  afterEach(() => {
    // Clear the seeded refresh token and drain the interceptor's
    // module-scoped refresh state so the next test starts fresh.
    localStorage.removeItem('vendix_auth_state');
    __resetAuthInterceptorForTests();
    inPreviewFrame = false;
    authState.set(initialAuthState);
    httpMock.verify();
  });

  describe('token attachment', () => {
    it('should add Authorization header for API requests when token exists', () => {
      authServiceSpy.getToken.and.returnValue('test-token');

      httpClient.get(`${API}/test`).subscribe();

      const req = httpMock.expectOne(`${API}/test`);
      expect(req.request.headers.get('Authorization')).toBe(
        'Bearer test-token',
      );
    });

    it('should not add Authorization header for non-API requests', () => {
      authServiceSpy.getToken.and.returnValue('test-token');

      // CDN-style URL must not start with environment.apiUrl so the
      // interceptor's URL guard correctly skips the token attachment.
      httpClient.get('https://cdn.example.com/test').subscribe();

      const req = httpMock.expectOne('https://cdn.example.com/test');
      expect(req.request.headers.get('Authorization')).toBeNull();
    });

    it('should not add Authorization header when no token exists', () => {
      authServiceSpy.getToken.and.returnValue(null);

      httpClient.get(`${API}/test`).subscribe();

      const req = httpMock.expectOne(`${API}/test`);
      expect(req.request.headers.get('Authorization')).toBeNull();
    });
  });

  describe('401 error handling', () => {
    beforeEach(() => {
      authServiceSpy.getToken.and.returnValue('test-token');
      // Seed the refresh token the interceptor reads from localStorage.
      // Without it, getRefreshToken() returns null and the interceptor
      // terminates the session instead of retrying.
      localStorage.setItem(
        'vendix_auth_state',
        JSON.stringify({
          tokens: {
            access_token: 'test-token',
            refresh_token: 'test-refresh',
          },
        }),
      );
    });

    it('should handle 401 errors for API requests', () => {
      authServiceSpy.refreshToken.and.returnValue(
        of({
          data: { access_token: 'new-token' },
        }) as any,
      );

      httpClient.get(`${API}/test`).subscribe();

      const req = httpMock.expectOne(`${API}/test`);
      req.flush({}, { status: 401, statusText: 'Unauthorized' });

      // Should attempt token refresh
      expect(authServiceSpy.refreshToken).toHaveBeenCalled();

      // Drain the retry request the interceptor creates — without
      // this, httpMock.verify() in afterEach trips on the dangling
      // request.
      httpMock.expectOne(`${API}/test`).flush({});
    });

    it('should not handle 401 errors for non-API requests', () => {
      httpClient.get('https://cdn.example.com/test').subscribe(
        () => fail('Should have thrown error'),
        (error) => {
          expect(error.status).toBe(401);
        },
      );

      const req = httpMock.expectOne('https://cdn.example.com/test');
      req.flush({}, { status: 401, statusText: 'Unauthorized' });

      // Should not attempt token refresh
      expect(authServiceSpy.refreshToken).not.toHaveBeenCalled();
    });

    it('should retry request with new token after successful refresh', () => {
      authServiceSpy.refreshToken.and.returnValue(
        of({
          data: { access_token: 'new-token' },
        }) as any,
      );

      httpClient.get(`${API}/test`).subscribe();

      // First request fails with 401
      const firstReq = httpMock.expectOne(`${API}/test`);
      firstReq.flush({}, { status: 401, statusText: 'Unauthorized' });

      // Second request should have new token
      const secondReq = httpMock.expectOne(`${API}/test`);
      expect(secondReq.request.headers.get('Authorization')).toBe(
        'Bearer new-token',
      );
      secondReq.flush({ data: 'success' });
    });

    it('la renovación trae la voz gratis de la tienda y conserva los tokens nuevos (QUI-1466)', () => {
      authState.set({
        ...initialAuthState,
        user: { id: 1 } as any,
        tokens: { access_token: 'test-token', refresh_token: 'test-refresh' },
        store_settings: { voice: { default_mode: 'vendix' } } as any,
      });
      authServiceSpy.refreshToken.and.returnValue(
        of({
          data: { access_token: 'new-token', refresh_token: 'new-refresh', voice_mode: 'device' },
        }) as any,
      );

      httpClient.get(`${API}/test`).subscribe();
      httpMock
        .expectOne(`${API}/test`)
        .flush({}, { status: 401, statusText: 'Unauthorized' });
      httpMock.expectOne(`${API}/test`).flush({});

      expect(authState().store_settings?.voice?.default_mode).toBe('device');
      // Recargar el equipo conserva la voz y la sesión recién renovada.
      const saved = JSON.parse(localStorage.getItem('vendix_auth_state')!);
      expect(saved.store_settings.voice.default_mode).toBe('device');
      expect(saved.tokens).toEqual({ access_token: 'new-token', refresh_token: 'new-refresh' });
    });

    it('should terminate session when refresh fails', () => {
      authServiceSpy.refreshToken.and.returnValue(
        rxjsThrowError(() => new Error('Refresh failed')) as any,
      );

      let captured: unknown = null;
      httpClient.get(`${API}/test`).subscribe({
        next: () => {
          // EMPTY completes without next — this branch is fine.
        },
        error: (err: unknown) => (captured = err),
      });

      const req = httpMock.expectOne(`${API}/test`);
      req.flush({}, { status: 401, statusText: 'Unauthorized' });

      // The interceptor surfaces the error via terminateSession +
      // EMPTY — verify both.
      expect(captured).toBeNull(); // EMPTY swallows the upstream error
      expect(sessionServiceSpy.terminateSession).toHaveBeenCalledWith(
        'token_refresh_failed',
      );
    });

    // QUI-1093 — tope de usuarios conectados a la vez del plan.
    it('sale al login con el motivo cuando el owner cerró esta sesión', () => {
      authServiceSpy.refreshToken.and.returnValue(
        rxjsThrowError(
          () =>
            new HttpErrorResponse({
              status: 401,
              error: { error_code: 'AUTH_SESSION_CLOSED_001' },
            }),
        ) as any,
      );

      httpClient.get(`${API}/test`).subscribe({ error: () => undefined });
      httpMock
        .expectOne(`${API}/test`)
        .flush({}, { status: 401, statusText: 'Unauthorized' });

      expect(sessionServiceSpy.terminateSession).toHaveBeenCalledWith(
        'session_closed_by_owner',
      );
    });

    it('sale al login con el motivo cuando la tienda alcanzó el tope al renovar', () => {
      authServiceSpy.refreshToken.and.returnValue(
        rxjsThrowError(
          () =>
            new HttpErrorResponse({
              status: 403,
              error: { error_code: 'AUTH_SESSION_LIMIT_001' },
            }),
        ) as any,
      );

      httpClient.get(`${API}/test`).subscribe({ error: () => undefined });
      httpMock
        .expectOne(`${API}/test`)
        .flush({}, { status: 401, statusText: 'Unauthorized' });

      expect(sessionServiceSpy.terminateSession).toHaveBeenCalledWith(
        'session_limit_reached',
      );
    });

    /**
     * QUI-1093 r1 — forma real: el refresh viaja por HTTP (y por este mismo
     * interceptor) y el backend responde con el status del código y el cuerpo
     * de `AllExceptionsFilter` (`error_code`, `message`).
     */
    function refreshOverHttp(status: number, error_code: string): void {
      authServiceSpy.getToken.and.returnValue('old-token');
      authServiceSpy.refreshToken.and.callFake(
        () => httpClient.post(`${API}/auth/refresh`, { refresh_token: 'rt' }) as any,
      );

      httpClient.get(`${API}/test`).subscribe({ error: () => undefined });
      httpMock
        .expectOne(`${API}/test`)
        .flush({}, { status: 401, statusText: 'Unauthorized' });
      httpMock.expectOne(`${API}/auth/refresh`).flush(
        {
          statusCode: status,
          error_code,
          message: 'motivo',
          timestamp: '2026-12-02T10:00:00.000Z',
          path: '/api/auth/refresh',
        },
        { status, statusText: 'Error' },
      );
    }

    it('refresh real 401 AUTH_SESSION_CLOSED_001: avisa que el dueño cerró la sesión sin volver a refrescar', () => {
      refreshOverHttp(401, 'AUTH_SESSION_CLOSED_001');

      expect(authServiceSpy.refreshToken).toHaveBeenCalledTimes(1);
      expect(sessionServiceSpy.terminateSession).toHaveBeenCalledOnceWith(
        'session_closed_by_owner',
      );
    });

    it('refresh real 401 AUTH_SESSION_CLOSED_002: avisa que la cerraron desde Seguridad', () => {
      refreshOverHttp(401, 'AUTH_SESSION_CLOSED_002');

      expect(authServiceSpy.refreshToken).toHaveBeenCalledTimes(1);
      expect(sessionServiceSpy.terminateSession).toHaveBeenCalledOnceWith(
        'session_closed_from_security',
      );
    });

    it('refresh real 403 AUTH_SESSION_LIMIT_001: avisa el tope del plan', () => {
      refreshOverHttp(403, 'AUTH_SESSION_LIMIT_001');

      expect(sessionServiceSpy.terminateSession).toHaveBeenCalledOnceWith(
        'session_limit_reached',
      );
    });

    it('refresh real 403 AUTH_STORE_INACTIVE_001: avisa que la tienda está inactiva', () => {
      refreshOverHttp(403, 'AUTH_STORE_INACTIVE_001');

      expect(sessionServiceSpy.terminateSession).toHaveBeenCalledOnceWith(
        'store_inactive',
      );
    });

    it('propaga el error del reintento (5xx) sin cerrar la sesión', () => {
      authServiceSpy.refreshToken.and.returnValue(
        of({ data: { access_token: 'new-token' } }) as any,
      );

      let captured: unknown = null;
      let completed = false;
      httpClient.post(`${API}/test`, {}).subscribe({
        error: (err: unknown) => (captured = err),
        complete: () => (completed = true),
      });

      httpMock
        .expectOne(`${API}/test`)
        .flush({}, { status: 401, statusText: 'Unauthorized' });

      const retry = httpMock.expectOne(`${API}/test`);
      expect(retry.request.headers.get('Authorization')).toBe(
        'Bearer new-token',
      );
      retry.flush({}, { status: 504, statusText: 'Gateway Timeout' });

      expect(completed).toBeFalse();
      expect(captured instanceof HttpErrorResponse).toBeTrue();
      expect((captured as HttpErrorResponse).status).toBe(504);
      expect(sessionServiceSpy.terminateSession).not.toHaveBeenCalled();
    });

    // Review #1482 r7 P3-3: un 4xx de negocio en el reintento (p. ej. 409 de
    // conflicto en cualquier pantalla) llega al llamante y no cierra la sesión.
    it('propaga el error del reintento (4xx de negocio) sin cerrar la sesión', () => {
      authServiceSpy.refreshToken.and.returnValue(
        of({ data: { access_token: 'new-token' } }) as any,
      );

      let captured: unknown = null;
      httpClient.patch(`${API}/test`, {}).subscribe({
        error: (err: unknown) => (captured = err),
      });

      httpMock
        .expectOne(`${API}/test`)
        .flush({}, { status: 401, statusText: 'Unauthorized' });
      httpMock
        .expectOne(`${API}/test`)
        .flush(
          { message: 'Conflicto' },
          { status: 409, statusText: 'Conflict' },
        );

      expect(captured instanceof HttpErrorResponse).toBeTrue();
      expect((captured as HttpErrorResponse).status).toBe(409);
      expect(sessionServiceSpy.terminateSession).not.toHaveBeenCalled();
      httpMock.expectNone(`${API}/test`);
    });

    it('reintento con 401 cierra la sesión', () => {
      authServiceSpy.refreshToken.and.returnValue(
        of({ data: { access_token: 'new-token' } }) as any,
      );

      let captured: unknown = null;
      let completed = false;
      httpClient.post(`${API}/test`, {}).subscribe({
        error: (err: unknown) => (captured = err),
        complete: () => (completed = true),
      });

      httpMock
        .expectOne(`${API}/test`)
        .flush({}, { status: 401, statusText: 'Unauthorized' });
      const retry = httpMock.expectOne(`${API}/test`);
      expect(retry.request.headers.get('Authorization')).toBe(
        'Bearer new-token',
      );
      retry.flush({}, { status: 401, statusText: 'Unauthorized' });

      // Comportamiento anterior: sesión terminada y EMPTY (sin error al llamante).
      expect(captured).toBeNull();
      expect(completed).toBeTrue();
      expect(sessionServiceSpy.terminateSession).toHaveBeenCalledWith(
        'token_refresh_failed',
      );
      httpMock.expectNone(`${API}/test`);
    });

    it('propaga el error de red del reintento sin cerrar la sesión', () => {
      authServiceSpy.refreshToken.and.returnValue(
        of({ data: { access_token: 'new-token' } }) as any,
      );

      let captured: unknown = null;
      httpClient.get(`${API}/test`).subscribe({
        error: (err: unknown) => (captured = err),
      });

      httpMock
        .expectOne(`${API}/test`)
        .flush({}, { status: 401, statusText: 'Unauthorized' });
      httpMock
        .expectOne(`${API}/test`)
        .error(new ProgressEvent('error'), { status: 0 });

      expect(captured instanceof HttpErrorResponse).toBeTrue();
      expect((captured as HttpErrorResponse).status).toBe(0);
      expect(sessionServiceSpy.terminateSession).not.toHaveBeenCalled();
    });

    // Un 429 en el reintento (no en `auth/refresh`) es un límite de la ruta
    // pedida: se propaga, no cierra la sesión y no activa el enfriamiento del
    // refresco, así que el siguiente 401 vuelve a renovar.
    it('propaga un 429 del reintento sin cerrar la sesión ni bloquear el refresco', async () => {
      authServiceSpy.refreshToken.and.returnValue(
        of({ data: { access_token: 'new-token' } }) as any,
      );

      let captured: unknown = null;
      httpClient.get(`${API}/test`).subscribe({
        error: (err: unknown) => (captured = err),
      });
      httpMock
        .expectOne(`${API}/test`)
        .flush({}, { status: 401, statusText: 'Unauthorized' });
      httpMock
        .expectOne(`${API}/test`)
        .flush(
          { retryAfter: 300 },
          { status: 429, statusText: 'Too Many Requests' },
        );

      expect(captured instanceof HttpErrorResponse).toBeTrue();
      expect((captured as HttpErrorResponse).status).toBe(429);
      expect(sessionServiceSpy.terminateSession).not.toHaveBeenCalled();

      await Promise.resolve();

      httpClient.get(`${API}/next`).subscribe({ error: () => undefined });
      httpMock
        .expectOne(`${API}/next`)
        .flush({}, { status: 401, statusText: 'Unauthorized' });
      const retry = httpMock.expectOne(`${API}/next`);
      retry.flush({ data: 'ok' });

      expect(authServiceSpy.refreshToken).toHaveBeenCalledTimes(2);
    });

    it('does NOT terminate the session when the refresh is rate limited', () => {
      // La cadena que este caso protege: sin `trust proxy` el backend
      // compartía una sola cubeta de rate limit entre todos los usuarios, así
      // que renovaciones perfectamente legítimas recibían 429. Tratarlo como
      // un refresh token inválido expulsaba a la plataforma entera de golpe.
      authServiceSpy.refreshToken.and.returnValue(
        rxjsThrowError(
          () =>
            new HttpErrorResponse({
              status: 429,
              statusText: 'Too Many Requests',
              error: { retryAfter: 300 },
            }),
        ) as any,
      );

      let captured: any = null;
      httpClient.get(`${API}/test`).subscribe({
        next: () => {
          /* no llega */
        },
        error: (err: unknown) => (captured = err),
      });

      const req = httpMock.expectOne(`${API}/test`);
      req.flush({}, { status: 401, statusText: 'Unauthorized' });

      expect(sessionServiceSpy.terminateSession).not.toHaveBeenCalled();
      // El 429 se propaga al llamante en vez de tragarse con EMPTY: quien pidió
      // el dato debe poder reaccionar, y la sesión sigue viva.
      expect(captured instanceof HttpErrorResponse).toBeTrue();
      expect(captured.status).toBe(429);
    });

    it('no reintenta el refresco mientras dura el enfriamiento del 429', () => {
      authServiceSpy.refreshToken.and.returnValue(
        rxjsThrowError(
          () =>
            new HttpErrorResponse({
              status: 429,
              statusText: 'Too Many Requests',
              error: { retryAfter: 300 },
            }),
        ) as any,
      );

      httpClient.get(`${API}/first`).subscribe({
        next: () => undefined,
        error: () => undefined,
      });
      httpMock
        .expectOne(`${API}/first`)
        .flush({}, { status: 401, statusText: 'Unauthorized' });
      expect(authServiceSpy.refreshToken).toHaveBeenCalledTimes(1);

      // Segundo 401 dentro de la ventana: la compuerta debe cortarlo antes de
      // pedir otro refresco. Insistir sólo engordaría la cubeta agotada.
      let captured: any = null;
      httpClient.get(`${API}/second`).subscribe({
        next: () => undefined,
        error: (err: unknown) => (captured = err),
      });
      httpMock
        .expectOne(`${API}/second`)
        .flush({}, { status: 401, statusText: 'Unauthorized' });

      expect(authServiceSpy.refreshToken).toHaveBeenCalledTimes(1);
      expect(sessionServiceSpy.terminateSession).not.toHaveBeenCalled();
      // Durante el enfriamiento se devuelve el 401 original, no el 429.
      expect(captured.status).toBe(401);
    });

    it('should handle concurrent 401 requests correctly', () => {
      authServiceSpy.refreshToken.and.returnValue(
        of({
          data: { access_token: 'new-token' },
        }) as any,
      );

      // Make two concurrent requests
      httpClient.get(`${API}/test1`).subscribe();
      httpClient.get(`${API}/test2`).subscribe();

      // Both should fail with 401
      const req1 = httpMock.expectOne(`${API}/test1`);
      const req2 = httpMock.expectOne(`${API}/test2`);
      req1.flush({}, { status: 401, statusText: 'Unauthorized' });
      req2.flush({}, { status: 401, statusText: 'Unauthorized' });

      // Should only call refresh once
      expect(authServiceSpy.refreshToken).toHaveBeenCalledTimes(1);

      // Both should retry with new token
      const retryReq1 = httpMock.expectOne(`${API}/test1`);
      const retryReq2 = httpMock.expectOne(`${API}/test2`);
      expect(retryReq1.request.headers.get('Authorization')).toBe(
        'Bearer new-token',
      );
      expect(retryReq2.request.headers.get('Authorization')).toBe(
        'Bearer new-token',
      );

      retryReq1.flush({ data: 'success1' });
      retryReq2.flush({ data: 'success2' });
    });

    it('triggers a fresh refresh after the previous one completes (cache cleared)', async () => {
      // Regression for the shareReplay-based dedup: the cached refresh
      // Observable is cleared via finalize() when refCount drops to 0.
      // A subsequent 401 (after the retry completed) must trigger a new
      // refresh call, not serve a stale cached value.
      authServiceSpy.refreshToken.and.returnValue(
        of({ data: { access_token: 'first-token' } }) as any,
      );

      // First cycle: 401 + retry succeeds.
      httpClient.get(`${API}/test1`).subscribe();
      const firstReq = httpMock.expectOne(`${API}/test1`);
      firstReq.flush({}, { status: 401, statusText: 'Unauthorized' });
      const firstRetry = httpMock.expectOne(`${API}/test1`);
      firstRetry.flush({ data: 'ok' });
      expect(authServiceSpy.refreshToken).toHaveBeenCalledTimes(1);

      // Wait for queueMicrotask in finalize to clear activeRefresh$
      await Promise.resolve();

      // Second cycle: refreshToken now returns a different value. The
      // shareReplay cache should have cleared when both subscribers
      // detached, so a fresh refresh() call must happen.
      authServiceSpy.refreshToken.and.returnValue(
        of({ data: { access_token: 'second-token' } }) as any,
      );
      httpClient.get(`${API}/test2`).subscribe();
      const secondReq = httpMock.expectOne(`${API}/test2`);
      secondReq.flush({}, { status: 401, statusText: 'Unauthorized' });
      const secondRetry = httpMock.expectOne(`${API}/test2`);
      expect(secondRetry.request.headers.get('Authorization')).toBe(
        'Bearer second-token',
      );
      secondRetry.flush({ data: 'ok' });

      expect(authServiceSpy.refreshToken).toHaveBeenCalledTimes(2);
    });
  });

  describe('token refresh with rotation', () => {
    beforeEach(() => {
      // Seed both tokens so the rotation path can persist the new
      // refresh_token back to localStorage.
      localStorage.setItem(
        'vendix_auth_state',
        JSON.stringify({
          tokens: {
            access_token: 'test-token',
            refresh_token: 'test-refresh',
          },
        }),
      );
    });

    it('should update both access and refresh tokens when provided', () => {
      authServiceSpy.getToken.and.returnValue('test-token');
      authServiceSpy.refreshToken.and.returnValue(
        of({
          data: {
            access_token: 'new-access-token',
            refresh_token: 'new-refresh-token',
          },
        }) as any,
      );

      httpClient.get(`${API}/test`).subscribe();

      const req = httpMock.expectOne(`${API}/test`);
      req.flush({}, { status: 401, statusText: 'Unauthorized' });

      // Should retry with new access token
      const retryReq = httpMock.expectOne(`${API}/test`);
      expect(retryReq.request.headers.get('Authorization')).toBe(
        'Bearer new-access-token',
      );
      retryReq.flush({ data: 'success' });
    });
  });
  describe('dentro del marco de vista previa del constructor (QUI-1091)', () => {
    beforeEach(() => {
      inPreviewFrame = true;
      authServiceSpy.getToken.and.returnValue('test-token');
      localStorage.setItem(
        'vendix_auth_state',
        JSON.stringify({ tokens: { access_token: 'test-token', refresh_token: 'test-refresh' } }),
      );
    });

    it('un 401 no renueva ni cierra la sesión: devuelve el error y avisa al editor', () => {
      const posted: unknown[] = [];
      spyOn(window.parent, 'postMessage').and.callFake((message: unknown, targetOrigin?: unknown) => {
        posted.push({ message, targetOrigin });
      });

      let captured: HttpErrorResponse | null = null;
      httpClient.get(`${API}/store/settings`).subscribe({
        error: (err: HttpErrorResponse) => (captured = err),
      });

      const req = httpMock.expectOne(`${API}/store/settings`);
      expect(req.request.headers.get('Authorization')).toBe('Bearer test-token');
      req.flush({}, { status: 401, statusText: 'Unauthorized' });

      expect(captured!.status).toBe(401);
      expect(authServiceSpy.refreshToken).not.toHaveBeenCalled();
      expect(sessionServiceSpy.terminateSession).not.toHaveBeenCalled();
      expect(posted).toEqual([
        {
          message: { channel: 'vendix-page-builder-preview', type: 'session-expired' },
          targetOrigin: window.location.origin,
        },
      ]);
      expect(JSON.parse(localStorage.getItem('vendix_auth_state')!).tokens.refresh_token).toBe('test-refresh');
    });

    it('sin refresh token tampoco cierra la sesión del editor', () => {
      spyOn(window.parent, 'postMessage');
      localStorage.removeItem('vendix_auth_state');

      httpClient.get(`${API}/test`).subscribe({ error: () => undefined });
      httpMock.expectOne(`${API}/test`).flush({}, { status: 401, statusText: 'Unauthorized' });

      expect(sessionServiceSpy.terminateSession).not.toHaveBeenCalled();
      expect(authServiceSpy.refreshToken).not.toHaveBeenCalled();
    });

    it('la API pública de la tienda va sin token', () => {
      httpClient.get(`${API}/ecommerce/catalog`).subscribe();
      const req = httpMock.expectOne(`${API}/ecommerce/catalog`);
      expect(req.request.headers.get('Authorization')).toBeNull();
      req.flush({});
    });
  });
});
