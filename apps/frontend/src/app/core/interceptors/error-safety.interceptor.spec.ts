import { TestBed } from '@angular/core/testing';
import {
  HttpClient,
  HttpContext,
  HttpErrorResponse,
  provideHttpClient,
  withInterceptors,
} from '@angular/common/http';
import {
  HttpTestingController,
  provideHttpClientTesting,
} from '@angular/common/http/testing';

import {
  NORMALIZE_BLOB_ERROR,
  SKIP_ERROR_SAFETY,
  errorSafetyInterceptor,
} from './error-safety.interceptor';
import { parseApiError, parseApiErrorAsync } from '../utils/parse-api-error';
import { ToastService } from '../../shared/components/toast/toast.service';
import { NETWORK_ERROR_MESSAGE } from '../utils/api-error-handler';
import { DEFAULT_ERROR_MESSAGE, ERROR_MESSAGES } from '../utils/error-messages';

describe('errorSafetyInterceptor (FQ2 · RQ2.4)', () => {
  let http: HttpClient;
  let httpMock: HttpTestingController;
  let toast: ToastService;

  beforeEach(() => {
    TestBed.configureTestingModule({
      providers: [
        provideHttpClient(withInterceptors([errorSafetyInterceptor])),
        provideHttpClientTesting(),
      ],
    });
    http = TestBed.inject(HttpClient);
    httpMock = TestBed.inject(HttpTestingController);
    toast = TestBed.inject(ToastService);
  });

  afterEach(() => httpMock.verify());

  function failure(request: () => ReturnType<HttpClient['get']>): Promise<HttpErrorResponse> {
    return new Promise((resolve) => {
      request().subscribe({ error: (e) => resolve(e as HttpErrorResponse) });
    });
  }

  it('un 500 con HTML llega a parseApiError como SYS_INTERNAL_001 en español', async () => {
    const pending = failure(() => http.get('/api/x'));
    httpMock.expectOne('/api/x').flush('<html>Bad gateway</html>', {
      status: 500,
      statusText: 'Internal Server Error',
    });
    const err = await pending;

    expect(err.status).toBe(500);
    const parsed = parseApiError(err);
    expect(parsed.errorCode).toBe('SYS_INTERNAL_001');
    expect(parsed.userMessage).toBe(ERROR_MESSAGES['SYS_INTERNAL_001']);
  });

  it('estado 0 (sin conexión) llega con el mensaje de red en español', async () => {
    const pending = failure(() => http.get('/api/x'));
    httpMock.expectOne('/api/x').error(new ProgressEvent('error'));
    const err = await pending;

    expect(err.status).toBe(0);
    expect(parseApiError(err).devMessage).toBe(NETWORK_ERROR_MESSAGE);
  });

  it('un error que ya trae error_code (lo manejó otro interceptor) pasa intacto y sin toasts', async () => {
    const showSpy = spyOn(toast, 'show');
    const body = {
      statusCode: 500,
      error_code: 'SUBSCRIPTION_011',
      message: 'Plan retirado',
      request_id: 'req-1',
    };
    const pending = failure(() => http.get('/api/x'));
    httpMock.expectOne('/api/x').flush(body, { status: 500, statusText: 'Error' });
    const err = await pending;

    expect(err.error).toEqual(body);
    expect(showSpy).not.toHaveBeenCalled();
    expect(toast.toasts().length).toBe(0);
  });

  it('un 409 normal no se modifica', async () => {
    const body = { statusCode: 409, error_code: 'TAX_CATEGORY_IN_USE_001' };
    const pending = failure(() => http.get('/api/x'));
    httpMock.expectOne('/api/x').flush(body, { status: 409, statusText: 'Conflict' });
    expect((await pending).error).toEqual(body);
  });

  it('con SKIP_ERROR_SAFETY no toca el error', async () => {
    const ctx = new HttpContext().set(SKIP_ERROR_SAFETY, true);
    const pending = failure(() => http.get('/api/x', { context: ctx }));
    httpMock.expectOne('/api/x').flush('texto', { status: 500, statusText: 'Error' });
    expect((await pending).error).toBe('texto');
  });

  it('con NORMALIZE_BLOB_ERROR convierte un Blob JSON en el objeto del error', async () => {
    const ctx = new HttpContext().set(NORMALIZE_BLOB_ERROR, true);
    const pending = failure(() =>
      http.get('/api/x', { context: ctx, responseType: 'blob' }),
    );
    const blob = new Blob(
      [JSON.stringify({ error_code: 'API_V1_XML_NOT_AVAILABLE', message: 'x' })],
      { type: 'application/json' },
    );
    httpMock.expectOne('/api/x').flush(blob, { status: 409, statusText: 'Conflict' });
    const err = await pending;

    expect(err.status).toBe(409);
    expect(parseApiError(err).errorCode).toBe('API_V1_XML_NOT_AVAILABLE');
  });

  it('sin la marca, un Blob se deja como está y parseApiErrorAsync lo lee', async () => {
    const pending = failure(() => http.get('/api/x', { responseType: 'blob' }));
    const blob = new Blob([JSON.stringify({ error_code: 'API_V1_XML_NOT_AVAILABLE' })], {
      type: 'application/json',
    });
    httpMock.expectOne('/api/x').flush(blob, { status: 409, statusText: 'Conflict' });
    const err = await pending;

    expect(err.error instanceof Blob).toBeTrue();
    expect((await parseApiErrorAsync(err)).errorCode).toBe('API_V1_XML_NOT_AVAILABLE');
  });

  it('un Blob que no es JSON cae al genérico en español', async () => {
    const pending = failure(() => http.get('/api/x', { responseType: 'blob' }));
    httpMock.expectOne('/api/x').flush(new Blob(['<html>'], { type: 'text/html' }), {
      status: 404,
      statusText: 'Not Found',
    });
    expect((await parseApiErrorAsync(await pending)).userMessage).toBe(
      DEFAULT_ERROR_MESSAGE,
    );
  });
});
