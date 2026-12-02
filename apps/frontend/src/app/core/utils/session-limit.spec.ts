import { TestBed } from '@angular/core/testing';
import {
  HttpTestingController,
  provideHttpClientTesting,
} from '@angular/common/http/testing';
import { HttpClient, provideHttpClient } from '@angular/common/http';
import { normalizeApiPayload } from './api-error-handler';
import {
  readOwnerSessionPrompt,
  sessionErrorCode,
  SESSION_LIMIT_CODE,
} from './session-limit';

/**
 * QUI-1093 r1 — el owner hace login directo a una tienda con el cupo lleno.
 *
 * Forma real de la respuesta: `POST /auth/login` relanza la excepción y el
 * `AllExceptionsFilter` del backend responde 409 con `error_code`, `message` y
 * `details.sessions`. El efecto de login la pasa por `normalizeApiPayload`
 * antes de dejarla en `authError()`, que es lo que lee la pantalla de login.
 */
describe('session-limit — respuesta real del login (QUI-1093)', () => {
  const URL = '/api/auth/login';
  let http: HttpClient;
  let httpMock: HttpTestingController;

  const sessions = [
    {
      id: 55,
      user_id: 9,
      user_name: 'Ana Caja',
      user_email: 'ana@tienda.co',
      device: 'Chrome · Windows',
      ip_address: '10.0.0.1',
      last_activity: '2026-12-02T10:00:00.000Z',
    },
  ];

  beforeEach(() => {
    TestBed.configureTestingModule({
      providers: [provideHttpClient(), provideHttpClientTesting()],
    });
    http = TestBed.inject(HttpClient);
    httpMock = TestBed.inject(HttpTestingController);
  });

  afterEach(() => httpMock.verify());

  /** Error tal como llega al `catchError` del efecto de login. */
  function loginError(status: number, body: object): unknown {
    let captured: unknown = null;
    http.post(URL, { email: 'x', password: 'y' }).subscribe({
      error: (error: unknown) => (captured = error),
    });
    httpMock.expectOne(URL).flush(body, { status, statusText: 'Error' });
    return normalizeApiPayload(captured);
  }

  it('owner 409 AUTH_SESSION_LIMIT_OWNER_001: abre el aviso con la lista de sesiones', () => {
    const error = loginError(409, {
      statusCode: 409,
      error_code: 'AUTH_SESSION_LIMIT_OWNER_001',
      message:
        'Ya hay una sesión activa y el límite de tu plan es 1. ¿Quieres cerrarla para entrar?',
      details: { limit: 1, active_count: 1, sessions_to_close: 1, sessions },
      timestamp: '2026-12-02T10:00:00.000Z',
      path: URL,
    });

    const prompt = readOwnerSessionPrompt(error);

    expect(prompt).toEqual({
      message:
        'Ya hay una sesión activa y el límite de tu plan es 1. ¿Quieres cerrarla para entrar?',
      limit: 1,
      sessionsToClose: 1,
      sessions,
    });
  });

  it('no owner 403 AUTH_SESSION_LIMIT_001: sin lista, sólo el mensaje del límite', () => {
    const error = loginError(403, {
      statusCode: 403,
      error_code: SESSION_LIMIT_CODE,
      message:
        'Ya hay 1 sesión activa en esta tienda y el límite de tu plan es 1.',
      details: { limit: 1, active_count: 1 },
      path: URL,
    });

    expect(readOwnerSessionPrompt(error)).toBeNull();
    expect(sessionErrorCode(error)).toBe(SESSION_LIMIT_CODE);
  });

  it('la respuesta antigua (200 success:false sin código) no abría el aviso', () => {
    // Regresión de la review r1: así respondía el controlador antes del fix.
    let captured: unknown = null;
    http.post<any>(URL, {}).subscribe((response) => (captured = response));
    httpMock.expectOne(URL).flush({
      success: false,
      message:
        'Ya hay una sesión activa y el límite de tu plan es 1. ¿Quieres cerrarla para entrar?',
    });

    expect(readOwnerSessionPrompt(normalizeApiPayload(captured))).toBeNull();
  });
});
