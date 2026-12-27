import { DEFAULT_ERROR_MESSAGE, ERROR_MESSAGES } from './error-messages';
import { extractApiErrorMessage, NETWORK_ERROR_MESSAGE } from './api-error-handler';
import {
  isDomainErrorStatus,
  isUnclassifiedDataError,
  parseApiError,
  parseApiErrorAsync,
  readApiErrorRequestId,
  readApiMissing,
  readApiSuggestedAction,
  withApiErrorReference,
} from './parse-api-error';

describe('parseApiError (FQ2)', () => {
  it('un mensaje en inglés sin código cae al genérico en español con tilde', () => {
    const parsed = parseApiError({
      error: { statusCode: 400, message: 'At least one fiscal area is required' },
    });
    expect(parsed.userMessage).toBe(DEFAULT_ERROR_MESSAGE);
    expect(DEFAULT_ERROR_MESSAGE).toContain('Ocurrió');
  });

  it('un mensaje en español sin código se muestra tal cual', () => {
    const parsed = parseApiError({
      error: { message: 'Elige al menos un área fiscal para continuar.' },
    });
    expect(parsed.userMessage).toBe('Elige al menos un área fiscal para continuar.');
  });

  it('un código con texto curado conserva ese texto (no regresión)', () => {
    expect(
      parseApiError({ error: { error_code: 'SYS_BUSY_001' } }).userMessage,
    ).toBe(ERROR_MESSAGES['SYS_BUSY_001']);
    expect(
      parseApiError({ error: { error_code: 'SYS_NOT_FOUND_001', message: 'Not found' } })
        .userMessage,
    ).toBe('El recurso solicitado no fue encontrado.');
  });

  it('expone suggestedAction y field cuando vienen, y solo entonces', () => {
    const parsed = parseApiError({
      error: {
        error_code: 'TAX_CATEGORY_IN_USE_001',
        details: {
          suggested_action: { label: 'Ver productos', route: '/admin/products' },
          field: 'Impuesto',
        },
      },
    });
    expect(parsed.suggestedAction).toEqual({ label: 'Ver productos', route: '/admin/products' });
    expect(parsed.field).toBe('Impuesto');

    // QUI-1451: una acción de otro panel no se ofrece como enlace.
    const otherPanel = parseApiError({
      error: {
        error_code: 'FISCAL_NIT_DUPLICATE',
        details: {
          suggested_action: {
            label: 'Mis tiendas usan el mismo NIT',
            route: '/admin/settings/fiscal-scope',
            environment: 'ORG_ADMIN',
          },
        },
      },
    });
    expect('suggestedAction' in otherPanel).toBeFalse();

    const bare = parseApiError({ error: { error_code: 'TAX_CATEGORY_IN_USE_001' } });
    expect('suggestedAction' in bare).toBeFalse();
    expect('missing' in bare).toBeFalse();
  });

  it('FISCAL_PROCESS_NOT_READY expone la lista missing', () => {
    const parsed = parseApiError({
      error: {
        statusCode: 422,
        error_code: 'FISCAL_PROCESS_NOT_READY',
        details: {
          missing: [
            { code: 'NIT', message: 'Falta el NIT.', action_route: '/admin/settings/fiscal' },
            { code: 'X' },
            'basura',
          ],
        },
      },
    });
    expect(parsed.userMessage).toBe(ERROR_MESSAGES['FISCAL_PROCESS_NOT_READY']);
    expect(parsed.missing).toEqual([
      { code: 'NIT', message: 'Falta el NIT.', actionRoute: '/admin/settings/fiscal' },
    ]);
  });

  it('los lectores toleran formas raras sin lanzar', () => {
    expect(readApiMissing(null)).toEqual([]);
    expect(readApiMissing({ missing: 'x' })).toEqual([]);
    expect(readApiSuggestedAction({ suggested_action: { label: 'a' } })).toBeNull();
    expect(readApiSuggestedAction(undefined)).toBeNull();
  });
});

describe('parseApiErrorAsync (FQ2)', () => {
  it('lee un Blob con JSON y entrega el mensaje real', async () => {
    const blob = new Blob(
      [JSON.stringify({ error_code: 'API_V1_XML_NOT_AVAILABLE', message: 'x' })],
      { type: 'application/json' },
    );
    const parsed = await parseApiErrorAsync({ status: 409, error: blob });
    expect(parsed.errorCode).toBe('API_V1_XML_NOT_AVAILABLE');
    expect(parsed.userMessage).toBe(ERROR_MESSAGES['API_V1_XML_NOT_AVAILABLE']);
  });

  it('un Blob que no es JSON da el genérico en español, sin lanzar', async () => {
    const parsed = await parseApiErrorAsync({
      status: 404,
      error: new Blob(['<html>'], { type: 'text/html' }),
    });
    expect(parsed.userMessage).toBe(DEFAULT_ERROR_MESSAGE);
  });

  it('un error que no es Blob se comporta como parseApiError', async () => {
    const error = { error: { error_code: 'SYS_BUSY_001' } };
    expect(await parseApiErrorAsync(error)).toEqual(parseApiError(error));
  });
});

describe('extractApiErrorMessage (FQ2 · siempre por parseApiError)', () => {
  const http = (status: number, error: unknown) => ({ name: 'HttpErrorResponse', status, error });

  it('estado 0 conserva el mensaje de red', () => {
    expect(extractApiErrorMessage(http(0, new ProgressEvent('error')))).toBe(NETWORK_ERROR_MESSAGE);
  });

  it('un mensaje en inglés de un 400 ya no llega al usuario', () => {
    expect(
      extractApiErrorMessage(http(400, { message: 'At least one fiscal area is required' })),
    ).toBe('Solicitud inválida');
  });

  it('un código conocido da su texto', () => {
    expect(extractApiErrorMessage(http(409, { error_code: 'SYS_DUPLICATE_001' }))).toBe(
      ERROR_MESSAGES['SYS_DUPLICATE_001'],
    );
  });

  it('un mensaje en español presentable se conserva', () => {
    expect(
      extractApiErrorMessage(http(400, { message: 'El correo ya está registrado en otra cuenta.' })),
    ).toBe('El correo ya está registrado en otra cuenta.');
  });
});

describe('isUnclassifiedDataError / isDomainErrorStatus (FQ2 · P1-1)', () => {
  const http = (status: number, error_code?: string) => ({
    status,
    error: { statusCode: status, ...(error_code ? { error_code } : {}), message: 'x' },
  });

  it('reconoce los tres códigos de la red de seguridad de datos', () => {
    expect(isUnclassifiedDataError(http(409, 'SYS_DUPLICATE_001'))).toBeTrue();
    expect(isUnclassifiedDataError(http(409, 'SYS_IN_USE_001'))).toBeTrue();
    expect(isUnclassifiedDataError(http(404, 'SYS_RECORD_MISSING_001'))).toBeTrue();
  });

  it('un 409/404 de negocio, sin código o con SYS_NOT_FOUND_001, no es red de seguridad', () => {
    expect(isUnclassifiedDataError(http(409))).toBeFalse();
    expect(isUnclassifiedDataError(http(409, 'SYS_CONFLICT_001'))).toBeFalse();
    expect(isUnclassifiedDataError(http(404, 'SYS_NOT_FOUND_001'))).toBeFalse();
    expect(isUnclassifiedDataError(null)).toBeFalse();
  });

  it('lee el código de errores ya normalizados por un servicio', () => {
    expect(isUnclassifiedDataError({ status: 409, code: 'SYS_IN_USE_001' })).toBeTrue();
    expect(isUnclassifiedDataError({ errorCode: 'SYS_DUPLICATE_001' })).toBeTrue();
    expect(
      isUnclassifiedDataError({ original: { status: 404, error: { error_code: 'SYS_RECORD_MISSING_001' } } }),
    ).toBeTrue();
  });

  it('isDomainErrorStatus: el status cuenta solo si el error es de negocio', () => {
    expect(isDomainErrorStatus(http(409), 409)).toBeTrue();
    expect(isDomainErrorStatus(http(409, 'RECEIVED_DOC_VERSION_001'), 409)).toBeTrue();
    expect(isDomainErrorStatus(http(409, 'SYS_DUPLICATE_001'), 409)).toBeFalse();
    expect(isDomainErrorStatus(http(404, 'SYS_RECORD_MISSING_001'), 404)).toBeFalse();
    expect(isDomainErrorStatus(http(404, 'SYS_NOT_FOUND_001'), 404)).toBeTrue();
    expect(isDomainErrorStatus(http(500), 409)).toBeFalse();
    expect(isDomainErrorStatus({ original: { status: 404 } }, 404)).toBeTrue();
  });
});

describe('500 con el cuerpo real del filtro (FQ2 · P2-1 r2)', () => {
  // Cuerpo que hoy devuelve `AllExceptionsFilter` para un error no controlado:
  // el número de soporte viaja solo en `request_id`.
  const body = {
    statusCode: 500,
    error_code: 'SYS_INTERNAL_001',
    message: 'Ocurrió un error inesperado. Si se repite, comunícate con soporte.',
    request_id: 'req-abc-123',
    timestamp: '2026-12-03T00:00:00.000Z',
    path: '/api/store/taxes',
  };

  it('el texto del toast lleva el número de soporte una sola vez', () => {
    const httpError = { status: 500, error: body };
    const text = withApiErrorReference(
      parseApiError(httpError).userMessage,
      readApiErrorRequestId(httpError),
    );

    expect(text).toBe(
      'Ocurrió un error inesperado. Si se repite, comunícate con soporte. · Código de referencia: req-abc-123',
    );
    expect(text.split('req-abc-123').length).toBe(2);
  });
});
