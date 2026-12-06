import { ERROR_MESSAGES } from '../../../../../core/utils/error-messages';
import {
  RECEIVED_DOWNLOAD_FALLBACK_MESSAGE,
  describeReceivedDownloadFailure,
} from './received-documents-download-error.util';

function blobError(status: number, body: unknown) {
  return {
    status,
    error: new Blob([JSON.stringify(body)], { type: 'application/json' }),
  };
}

describe('describeReceivedDownloadFailure (FQ2 · D-08)', () => {
  it('un 409 con Blob JSON muestra el mensaje real del código', async () => {
    const failure = await describeReceivedDownloadFailure(
      blobError(409, { error_code: 'API_V1_XML_NOT_AVAILABLE', message: 'x' }),
    );
    expect(failure.message).toBe(ERROR_MESSAGES['API_V1_XML_NOT_AVAILABLE']);
    expect(failure.requestId).toBeUndefined();
  });

  it('un 404 con mensaje en español del servidor lo muestra tal cual', async () => {
    const failure = await describeReceivedDownloadFailure(
      blobError(404, { message: 'El archivo original ya no está disponible.' }),
    );
    expect(failure.message).toBe('El archivo original ya no está disponible.');
  });

  it('un Blob que no es JSON cae al texto fijo', async () => {
    const failure = await describeReceivedDownloadFailure({
      status: 404,
      error: new Blob(['<html>'], { type: 'text/html' }),
    });
    expect(failure.message).toBe(RECEIVED_DOWNLOAD_FALLBACK_MESSAGE);
  });

  it('un 500 trae el número de soporte', async () => {
    const failure = await describeReceivedDownloadFailure(
      blobError(500, { error_code: 'SYS_INTERNAL_001', request_id: 'req-9' }),
    );
    expect(failure.message).toBe(ERROR_MESSAGES['SYS_INTERNAL_001']);
    expect(failure.requestId).toBe('req-9');
  });

  it('sin conexión dice que no hay conexión', async () => {
    const failure = await describeReceivedDownloadFailure({ status: 0, error: new ProgressEvent('error') });
    expect(failure.message).toContain('Revisa tu conexión');
  });
});
